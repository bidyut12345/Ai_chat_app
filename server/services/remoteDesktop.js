/**
 * Remote Desktop & Screenshot service (Windows 11, unlocked desktop only).
 *
 * Uses a single persistent PowerShell STA worker (`remoteWorker.ps1`) with
 * compiled C# (GDI+ capture + Win32 SendInput + Per-Monitor DPI Awareness v2)
 * so frames capture quickly without spawning PowerShell per frame.
 *
 * Security & lock-screen boundary:
 * - Every capture and input command checks desktop lock state inside the C#
 *   worker right before accessing the screen or sending input (`OpenInputDesktop`,
 *   `LogonUI`, `WTSConnectState`).
 * - When locked, all frame, screenshot, and input calls fail closed with HTTP 423
 *   (`desktop_locked`).
 * - Never stores, accepts, or attempts to type Windows passwords/PINs into the
 *   Windows 11 Winlogon Secure Desktop. Instead, exposes read-only Windows RDP
 *   status and a credential-free `.rdp` launcher file for sanctioned remote unlock.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DB_PATH } from '../db.js';
import { AUTH_DISABLED } from './auth.js';
import {
  probeRemoteService,
  sendServiceCommand,
  stopRemoteServiceClient
} from './remoteServiceClient.js';

const IS_WINDOWS = process.platform === 'win32';
const WORKER_SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'remoteWorker.ps1');
const IDLE_STOP_MS = 60000;
const STATUS_CACHE_MS = 750;
const RDP_CACHE_MS = 30000;

export const SCREENSHOT_NAME_RE = /^screenshot-[a-zA-Z0-9._-]+\.(png|jpg)$/;

export class RemoteError extends Error {
  constructor(message, { status = 400, code = 'remote_error', details = null } = {}) {
    super(message);
    this.name = 'RemoteError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export function screenshotsDir() {
  const dir = path.join(path.dirname(DB_PATH), 'screenshots');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function lanAddresses() {
  const out = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const iface of list || []) {
      if (iface.family === 'IPv4' && !iface.internal) {
        out.push(iface.address);
      }
    }
  }
  return out;
}

// ── Test-only lock-state simulation helper (never set in production) ──
function simulatedLockState() {
  const raw = process.env.RISRIGPT_REMOTE_SIMULATE_LOCKED;
  if (raw !== '1' && raw !== 'true') return null;
  return {
    unlocked: false,
    locked: true,
    reason: 'Simulated lock state for verification (Windows lock screen active).',
    desktop: 'Winlogon',
    logon_ui: true,
    session_id: 1,
    connect_state: 0,
    uac_or_secure: true
  };
}

// ── Persistent worker lifecycle ──
let worker = null;
let workerRl = null;
let workerIdleTimer = null;
let nextReqId = 1;
let workerState = null;
let lastStatus = null;
let lastStatusAt = 0;
let rdpCache = null;
let rdpCacheAt = 0;
let workerStartedAt = 0;

function clearIdleTimer() {
  if (workerIdleTimer) {
    clearTimeout(workerIdleTimer);
    workerIdleTimer = null;
  }
}

function touchIdleTimer() {
  clearIdleTimer();
  workerIdleTimer = setTimeout(() => {
    stopRemoteWorker();
  }, IDLE_STOP_MS);
  workerIdleTimer.unref?.();
}

function rejectPendingMap(map, err) {
  for (const [, entry] of map) {
    clearTimeout(entry.timer);
    entry.reject(err);
  }
  map.clear();
}

export function stopRemoteWorker() {
  stopMjpegStream();
  stopRemoteServiceClient();
  clearIdleTimer();
  if (queuedMove) {
    const q = queuedMove;
    queuedMove = null;
    q.resolve({ ok: true, status: { unlocked: false }, dropped: true });
  }
  const proc = worker;
  const st = workerState;
  const rl = workerRl;
  worker = null;
  workerState = null;
  workerRl = null;
  workerStartedAt = 0;
  if (rl) {
    try { rl.close(); } catch {}
  }
  if (proc) {
    try {
      if (proc.stdin && !proc.stdin.destroyed) {
        proc.stdin.write('0\tquit\n');
        proc.stdin.end();
      }
    } catch {}
    try { proc.kill(); } catch {}
  }
  if (st) {
    rejectPendingMap(st.pending, new RemoteError('Remote desktop worker stopped.', { status: 503, code: 'worker_stopped' }));
  }
}

function ensureWorker() {
  if (!IS_WINDOWS) {
    throw new RemoteError('Remote desktop and screenshots are only supported on Windows.', {
      status: 501,
      code: 'unsupported_platform'
    });
  }
  if (worker && workerState && !worker.killed && worker.exitCode === null) {
    touchIdleTimer();
    return workerState;
  }
  clearIdleTimer();
  const proc = spawn(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-STA', '-ExecutionPolicy', 'Bypass', '-File', WORKER_SCRIPT],
    {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true
    }
  );
  const st = { proc, pending: new Map() };
  worker = proc;
  workerState = st;
  workerStartedAt = Date.now();
  let stderrBuf = '';

  const rl = readline.createInterface({ input: proc.stdout, crlfDelay: Infinity });
  workerRl = rl;
  rl.on('line', (line) => {
    const trimmed = String(line || '').trim();
    if (!trimmed) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      return;
    }
    const entry = st.pending.get(msg.id);
    if (!entry) return;
    st.pending.delete(msg.id);
    clearTimeout(entry.timer);
    entry.resolve(msg);
  });

  proc.stderr.on('data', (chunk) => {
    stderrBuf = (stderrBuf + String(chunk || '')).slice(-2000);
  });

  proc.on('error', (err) => {
    if (worker === proc) {
      worker = null;
      workerState = null;
      workerRl = null;
      workerStartedAt = 0;
    }
    rejectPendingMap(st.pending, new RemoteError(`Remote worker failed to start: ${err.message}`, {
      status: 500,
      code: 'worker_start_failed'
    }));
  });

  proc.on('exit', (code) => {
    if (worker === proc) {
      worker = null;
      workerState = null;
      workerRl = null;
      workerStartedAt = 0;
      clearIdleTimer();
    }
    const detail = stderrBuf.trim() ? `: ${stderrBuf.trim().slice(0, 260)}` : '';
    rejectPendingMap(st.pending, new RemoteError(`Remote worker exited (code ${code ?? 'unknown'})${detail}`, {
      status: 503,
      code: 'worker_exited'
    }));
  });

  touchIdleTimer();
  return st;
}

function encodeWorkerLine(id, payload) {
  const op = payload.op;
  if (op === 'status') return `${id}\tstatus`;
  if (op === 'lockcheck') return `${id}\tlockcheck`;
  if (op === 'windows') return `${id}\twindows`;
  if (op === 'focus') return `${id}\tfocus\t${payload.handle}`;
  if (op === 'ping') return `${id}\tping`;
  if (op === 'quit') return `${id}\tquit`;
  if (op === 'capture') {
    const mon = normalizeMonitor(payload.monitor);
    const fmt = payload.format === 'png' ? 'png' : 'jpeg';
    const q = Math.max(20, Math.min(95, Math.round(Number(payload.quality) || 65)));
    const mw = payload.maxWidth === 0 ? 0 : Math.max(320, Math.min(3840, Math.round(Number(payload.maxWidth) || 1280)));
    const cur = payload.cursor ? '1' : '0';
    return `${id}\tcapture\t${mon}\t${fmt}\t${q}\t${mw}\t${cur}`;
  }
  if (op === 'input') {
    const act = String(payload.action || '');
    if (act === 'move') return `${id}\tinput\tmove\t${payload.x}\t${payload.y}`;
    if (act === 'mousedown' || act === 'mouseup' || act === 'click' || act === 'dblclick') {
      return `${id}\tinput\t${act}\t${payload.x}\t${payload.y}\t${payload.button || 'left'}`;
    }
    if (act === 'wheel') return `${id}\tinput\twheel\t${payload.x}\t${payload.y}\t${payload.deltaY}\t${payload.deltaX}`;
    if (act === 'key') {
      const mods = Array.isArray(payload.modVks) ? payload.modVks.join(',') : '';
      return `${id}\tinput\tkey\t${mods}\t${Number(payload.vk) || 0}`;
    }
    if (act === 'type') {
      const b64 = Buffer.from(String(payload.text ?? ''), 'utf8').toString('base64');
      return `${id}\tinput\ttype\t${b64}`;
    }
  }
  throw new RemoteError(`Unsupported worker op "${op}".`, { status: 400, code: 'bad_op' });
}

function sendWorker(payload, timeoutMs = 15000) {
  const st = ensureWorker();
  const id = nextReqId++;
  const line = encodeWorkerLine(id, payload);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      st.pending.delete(id);
      reject(new RemoteError('Remote desktop worker timed out.', { status: 504, code: 'worker_timeout' }));
    }, timeoutMs);
    timer.unref?.();
    st.pending.set(id, { resolve, reject, timer });
    try {
      st.proc.stdin.write(line + '\n');
    } catch (err) {
      st.pending.delete(id);
      clearTimeout(timer);
      reject(new RemoteError(`Failed to write to remote worker: ${err.message}`, {
        status: 500,
        code: 'worker_write_failed'
      }));
    }
  });
}

// Coalesce bursty mouse moves so rapid touchpad drags never queue up behind frame captures.
let moveInFlight = false;
let queuedMove = null;
function sendCoalescedMove(x, y) {
  if (moveInFlight) {
    return new Promise((resolve, reject) => {
      if (queuedMove) queuedMove.resolve({ ok: true, status: { unlocked: true }, coalesced: true });
      queuedMove = { x, y, resolve, reject };
    });
  }
  moveInFlight = true;
  return sendWorker({ op: 'input', action: 'move', x, y }, 10000).finally(() => {
    moveInFlight = false;
    if (queuedMove) {
      const next = queuedMove;
      queuedMove = null;
      sendCoalescedMove(next.x, next.y).then(next.resolve, next.reject);
    }
  });
}

// ── Read-only Windows 11 RDP discovery (never reads or stores credentials) ──
function getRdpInfo() {
  if (!IS_WINDOWS) {
    return {
      osCaption: process.platform,
      edition: '',
      supportedByEdition: false,
      enabled: false,
      port: 3389,
      nlaRequired: true,
      hostname: os.hostname(),
      lanAddresses: lanAddresses()
    };
  }
  const now = Date.now();
  if (rdpCache && now - rdpCacheAt < RDP_CACHE_MS) {
    return { ...rdpCache, hostname: os.hostname(), lanAddresses: lanAddresses() };
  }
  let info = {
    osCaption: 'Windows',
    edition: '',
    supportedByEdition: false,
    enabled: false,
    port: 3389,
    nlaRequired: true
  };
  try {
    const ps = `$ErrorActionPreference='SilentlyContinue'
$os = Get-CimInstance Win32_OperatingSystem
$cv = Get-ItemProperty 'HKLM:\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion'
$ts = Get-ItemProperty 'HKLM:\\SYSTEM\\CurrentControlSet\\Control\\Terminal Server'
$tcp = Get-ItemProperty 'HKLM:\\SYSTEM\\CurrentControlSet\\Control\\Terminal Server\\WinStations\\RDP-Tcp'
[pscustomobject]@{
  osCaption = [string]$os.Caption
  edition = [string]$cv.EditionID
  fDeny = if ($null -ne $ts.fDenyTSConnections) { [int]$ts.fDenyTSConnections } else { 1 }
  port = if ($null -ne $tcp.PortNumber) { [int]$tcp.PortNumber } else { 3389 }
  nla = if ($null -ne $tcp.UserAuthentication) { [int]$tcp.UserAuthentication } else { 1 }
} | ConvertTo-Json -Compress`;
    const encoded = Buffer.from(ps, 'utf16le').toString('base64');
    const r = spawnSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
      { encoding: 'utf8', timeout: 8000, windowsHide: true }
    );
    if (r.status === 0 && r.stdout.trim()) {
      const parsed = JSON.parse(r.stdout.trim());
      const ed = String(parsed.edition || '');
      const supportedByEdition = /professional|enterprise|education|server|workstation/i.test(ed) && !/home|core/i.test(ed);
      info = {
        osCaption: String(parsed.osCaption || 'Windows'),
        edition: ed,
        supportedByEdition,
        enabled: Number(parsed.fDeny) === 0,
        port: Number(parsed.port) > 0 && Number(parsed.port) <= 65535 ? Number(parsed.port) : 3389,
        nlaRequired: Number(parsed.nla) !== 0
      };
    }
  } catch {
    // Keep conservative fallback metadata.
  }
  rdpCache = info;
  rdpCacheAt = now;
  return { ...info, hostname: os.hostname(), lanAddresses: lanAddresses() };
}

export function buildUnlockInfo() {
  const rdp = getRdpInfo();
  const hosts = [...rdp.lanAddresses];
  if (rdp.hostname && !hosts.includes(rdp.hostname)) hosts.push(rdp.hostname);
  return {
    canUnlockDirectly: false,
    reason:
      'Windows 11 isolates the lock screen on the Winlogon Secure Desktop (LogonUI.exe). ' +
      'A user-mode web app cannot capture the lock screen or type a password or PIN into it, ' +
      'and RiSriGPT never stores or transmits Windows passwords or PINs.',
    pinNote:
      'Over Windows Remote Desktop (RDP), authenticate with your Windows / Microsoft account password. ' +
      'A local device-only Windows Hello PIN is typically not accepted by standard RDP.',
    rdp: {
      ...rdp,
      hosts,
      addresses: hosts.map((h) => (rdp.port === 3389 ? h : `${h}:${rdp.port}`))
    }
  };
}

export function buildRdpFileContent(requestedHost) {
  const rdp = getRdpInfo();
  const fallbackHost = rdp.lanAddresses[0] || rdp.hostname || '127.0.0.1';
  const rawHost = String(requestedHost || fallbackHost).trim();
  if (!/^[a-zA-Z0-9._-]+$/.test(rawHost) || rawHost.length > 253) {
    throw new RemoteError('Invalid host name or IP address.', { status: 400, code: 'invalid_host' });
  }
  const address = rdp.port === 3389 ? rawHost : `${rawHost}:${rdp.port}`;
  return {
    filename: `RiSriGPT-${rawHost.replace(/[^a-zA-Z0-9._-]/g, '_')}.rdp`,
    content: [
      `full address:s:${address}`,
      'prompt for credentials:i:1',
      `authentication level:i:${rdp.nlaRequired ? 2 : 1}`,
      'enablecredsspsupport:i:1',
      'screen mode id:i:2',
      'desktopwidth:i:1920',
      'desktopheight:i:1080',
      'session bpp:i:32',
      'autoreconnection enabled:i:1'
    ].join('\r\n') + '\r\n'
  };
}

function normalizeMonitor(raw) {
  const s = String(raw ?? 'primary').trim().toLowerCase();
  if (s === 'primary' || s === 'all') return s;
  if (/^\d+$/.test(s)) return s;
  return 'primary';
}

function isServiceLockScreenAllowed(svc) {
  if (!svc || !svc.running) return false;
  if (svc.rdpConnected) return false;
  if (!svc.lockScreenAvailable) return false;
  // Security boundary: never expose the Windows lock screen when authentication is disabled.
  if (AUTH_DISABLED) return false;
  return true;
}

function enrichServiceStatus(svc) {
  if (!svc) {
    return {
      installed: false,
      running: false,
      version: '',
      rdpConnected: false,
      rdpSessionId: -1,
      consoleSessionId: -1,
      consoleActive: false,
      desktop: '',
      lockScreenAvailable: false,
      sasAvailable: false,
      reason: 'Remote desktop service unavailable.'
    };
  }
  let reason = svc.reason || '';
  if (svc.running && svc.rdpConnected) {
    reason = `RDP session is connected (session ${svc.rdpSessionId}). Lock-screen remote desktop via the Windows Service is paused while RDP is active.`;
  } else if (svc.running && AUTH_DISABLED) {
    reason = 'Lock-screen access via the Windows Service requires authentication (AUTH_DISABLED must be 0).';
  }
  return {
    installed: !!svc.installed,
    running: !!svc.running,
    version: svc.version || '',
    rdpConnected: !!svc.rdpConnected,
    rdpSessionId: Number(svc.rdpSessionId ?? -1),
    consoleSessionId: Number(svc.consoleSessionId ?? -1),
    consoleActive: !!svc.consoleActive,
    desktop: svc.desktop || '',
    lockScreenAvailable: isServiceLockScreenAllowed(svc),
    sasAvailable: !!svc.sasAvailable && isServiceLockScreenAllowed(svc),
    reason
  };
}

function assertUnlockedOrThrow(lockState, svcInfo = null) {
  if (lockState && lockState.locked) {
    const svc = svcInfo ? enrichServiceStatus(svcInfo) : null;
    const msg = svc && svc.running && svc.rdpConnected
      ? `PC is locked and an RDP session is connected (session ${svc.rdpSessionId}). Disconnect RDP to use lock-screen remote desktop via the Windows Service.`
      : svc && svc.running && AUTH_DISABLED
        ? 'PC is locked. Lock-screen remote desktop via the Windows Service requires authentication (AUTH_DISABLED must be 0).'
        : `PC is locked (${lockState.reason || 'Windows lock screen active'}). Remote desktop and screenshots are only available while Windows is unlocked (or install the Windows Service for lock-screen access when RDP is not connected).`;
    throw new RemoteError(msg, {
      status: 423,
      code: svc && svc.running && svc.rdpConnected ? 'rdp_connected' : 'desktop_locked',
      details: { status: lockState, unlock: buildUnlockInfo(), ...(svc ? { service: svc } : {}) }
    });
  }
}

function encodeActionBody(payload) {
  if (payload.op === 'capture') {
    const mon = normalizeMonitor(payload.monitor);
    const fmt = payload.format === 'png' ? 'png' : 'jpeg';
    const q = Math.max(20, Math.min(95, Math.round(Number(payload.quality) || 65)));
    const mw = payload.maxWidth === 0 ? 0 : Math.max(320, Math.min(3840, Math.round(Number(payload.maxWidth) || 1280)));
    const cur = payload.cursor ? '1' : '0';
    return `capture\t${mon}\t${fmt}\t${q}\t${mw}\t${cur}`;
  }
  if (payload.op === 'input') {
    const act = String(payload.action || '');
    if (act === 'move') return `input\tmove\t${payload.x}\t${payload.y}`;
    if (act === 'mousedown' || act === 'mouseup' || act === 'click' || act === 'dblclick') {
      return `input\t${act}\t${payload.x}\t${payload.y}\t${payload.button || 'left'}`;
    }
    if (act === 'wheel') return `input\twheel\t${payload.x}\t${payload.y}\t${payload.deltaY}\t${payload.deltaX}`;
    if (act === 'key') {
      const mods = Array.isArray(payload.modVks) ? payload.modVks.join(',') : '';
      return `input\tkey\t${mods}\t${Number(payload.vk) || 0}`;
    }
    if (act === 'type') {
      const b64 = Buffer.from(String(payload.text ?? ''), 'utf8').toString('base64');
      return `input\ttype\t${b64}`;
    }
  }
  throw new RemoteError(`Unsupported remote op "${payload.op}".`, { status: 400, code: 'bad_op' });
}

export async function getRemoteStatus({ fresh = false } = {}) {
  if (!IS_WINDOWS) {
    return {
      supported: false,
      unlocked: false,
      locked: false,
      lockScreenAccess: false,
      viaService: false,
      sasAvailable: false,
      reason: 'Remote desktop and screenshots are only supported on Windows.',
      desktop: '',
      logon_ui: false,
      screens: [],
      workerRunning: false,
      service: enrichServiceStatus(null),
      unlock: buildUnlockInfo(),
      ts: Date.now()
    };
  }
  const sim = simulatedLockState();
  if (sim) {
    const svc = await probeRemoteService({ fresh });
    const lockAccess = isServiceLockScreenAllowed(svc);
    return {
      supported: true,
      ...sim,
      lockScreenAccess: lockAccess,
      viaService: lockAccess,
      sasAvailable: lockAccess && !!svc.sasAvailable,
      screens: lockAccess && Array.isArray(svc.screens) ? svc.screens : [],
      workerRunning: !!worker,
      service: enrichServiceStatus(svc),
      unlock: buildUnlockInfo(),
      ts: Date.now()
    };
  }
  const now = Date.now();
  if (!fresh && lastStatus && now - lastStatusAt < STATUS_CACHE_MS) {
    const svc = await probeRemoteService({ fresh: false });
    const lockAccess = !!lastStatus.locked && isServiceLockScreenAllowed(svc);
    return {
      ...lastStatus,
      lockScreenAccess: lockAccess,
      viaService: lockAccess,
      sasAvailable: lockAccess && !!svc.sasAvailable,
      screens: (lastStatus.screens && lastStatus.screens.length) ? lastStatus.screens : (svc.screens || []),
      workerRunning: !!worker,
      service: enrichServiceStatus(svc),
      unlock: buildUnlockInfo()
    };
  }
  const [res, svc] = await Promise.all([
    sendWorker({ op: 'status' }, 25000),
    probeRemoteService({ fresh })
  ]);
  if (!res.ok) {
    throw new RemoteError(res.error || 'Could not query desktop status.', {
      status: 500,
      code: res.code || 'status_failed'
    });
  }
  const st = res.status || {};
  const workerScreens = Array.isArray(res.screens) ? res.screens : res.screens ? [res.screens] : [];
  const lockAccess = !!st.locked && isServiceLockScreenAllowed(svc);
  const screens = (!st.locked || !lockAccess)
    ? workerScreens
    : (Array.isArray(svc.screens) && svc.screens.length ? svc.screens : workerScreens);
  lastStatus = {
    supported: true,
    unlocked: !!st.unlocked,
    locked: !!st.locked,
    reason: String(st.reason || ''),
    desktop: String(st.desktop || ''),
    logon_ui: !!st.logon_ui,
    session_id: Number(st.session_id ?? -1),
    connect_state: Number(st.connect_state ?? -1),
    screens,
    ts: now
  };
  lastStatusAt = now;
  return {
    ...lastStatus,
    lockScreenAccess: lockAccess,
    viaService: lockAccess,
    sasAvailable: lockAccess && !!svc.sasAvailable,
    workerRunning: !!worker,
    service: enrichServiceStatus(svc),
    unlock: buildUnlockInfo()
  };
}

export async function sendSas() {
  if (!IS_WINDOWS) {
    throw new RemoteError('Ctrl+Alt+Del (SAS) is only supported on Windows.', {
      status: 501,
      code: 'unsupported_platform'
    });
  }
  if (AUTH_DISABLED) {
    throw new RemoteError('Ctrl+Alt+Del via Windows Service requires authentication (AUTH_DISABLED must be 0).', {
      status: 403,
      code: 'auth_required'
    });
  }
  const svc = await probeRemoteService({ fresh: true });
  if (!svc.running) {
    throw new RemoteError('RiSriGPT Remote Desktop Service is not installed or running.', {
      status: 503,
      code: 'service_unavailable'
    });
  }
  if (svc.rdpConnected) {
    throw new RemoteError(`RDP session is connected (session ${svc.rdpSessionId}). Disconnect RDP before sending Ctrl+Alt+Del to the console.`, {
      status: 423,
      code: 'rdp_connected'
    });
  }
  if (!svc.sasAvailable) {
    throw new RemoteError('SoftwareSASGeneration policy is not enabled. Re-run install-remote-service.ps1 with -EnableSas.', {
      status: 403,
      code: 'sas_disabled'
    });
  }
  const res = await sendServiceCommand('sas', 8000);
  if (!res.ok) {
    throw new RemoteError(res.error || 'SendSAS failed.', {
      status: res.code === 'rdp_connected' ? 423 : 500,
      code: res.code || 'sas_failed'
    });
  }
  return { ok: true };
}

export async function captureFrame({ monitor = 'primary', format = 'jpeg', quality = 65, maxWidth = 1280, cursor = true } = {}) {
  if (!IS_WINDOWS) {
    throw new RemoteError('Remote desktop is only supported on Windows.', {
      status: 501,
      code: 'unsupported_platform'
    });
  }
  const mon = normalizeMonitor(monitor);
  const fmt = format === 'png' ? 'png' : 'jpeg';
  const q = Math.max(20, Math.min(95, Number(quality) || 65));
  const mw = maxWidth === 0 ? 0 : Math.max(320, Math.min(3840, Number(maxWidth) || 1280));
  const payload = { op: 'capture', monitor: mon, format: fmt, quality: q, maxWidth: mw, cursor: !!cursor };

  const captureViaService = async () => {
    const svc = await probeRemoteService({ fresh: false });
    if (!isServiceLockScreenAllowed(svc)) {
      return { handled: false, svc };
    }
    const sRes = await sendServiceCommand(encodeActionBody(payload), 20000);
    if (!sRes.ok) {
      if (sRes.code === 'rdp_connected') {
        assertUnlockedOrThrow(simulatedLockState() || { locked: true, reason: sRes.error }, { ...svc, rdpConnected: true });
      }
      throw new RemoteError(sRes.error || 'Service lock-screen capture failed.', {
        status: 500,
        code: sRes.code || 'service_capture_failed'
      });
    }
    return {
      handled: true,
      frame: {
        buffer: Buffer.from(String(sRes.dataBase64 || ''), 'base64'),
        width: Number(sRes.width || 0),
        height: Number(sRes.height || 0),
        srcX: Number(sRes.srcX || 0),
        srcY: Number(sRes.srcY || 0),
        srcWidth: Number(sRes.srcWidth || 0),
        srcHeight: Number(sRes.srcHeight || 0),
        monitor: String(sRes.monitor || mon),
        format: sRes.format === 'png' ? 'png' : 'jpeg',
        mime: sRes.mime || (sRes.format === 'png' ? 'image/png' : 'image/jpeg'),
        bytes: Number(sRes.bytes || 0),
        captureMs: Number(sRes.captureMs || 0),
        activeHandle: 0,
        viaService: true,
        desktop: String(sRes.desktop || 'Winlogon'),
        ts: Number(sRes.ts || Date.now())
      }
    };
  };

  const sim = simulatedLockState();
  if (sim) {
    const svcTry = await captureViaService();
    if (svcTry.handled) return svcTry.frame;
    assertUnlockedOrThrow(sim, svcTry.svc);
  }

  const res = await sendWorker(payload, 25000);

  if (res.status) {
    lastStatus = {
      ...(lastStatus || { supported: true, screens: [] }),
      supported: true,
      unlocked: !!res.status.unlocked,
      locked: !!res.status.locked,
      reason: String(res.status.reason || ''),
      desktop: String(res.status.desktop || ''),
      logon_ui: !!res.status.logon_ui,
      session_id: Number(res.status.session_id ?? -1),
      connect_state: Number(res.status.connect_state ?? -1),
      ts: Date.now()
    };
    lastStatusAt = Date.now();
  }

  if (!res.ok) {
    if (res.code === 'desktop_locked') {
      const svcTry = await captureViaService();
      if (svcTry.handled) return svcTry.frame;
      assertUnlockedOrThrow(res.status || { locked: true, reason: res.error }, svcTry.svc);
    }
    throw new RemoteError(res.error || 'Screen capture failed.', {
      status: 500,
      code: res.code || 'capture_failed',
      details: res.status ? { status: res.status } : null
    });
  }

  return {
    buffer: Buffer.from(String(res.dataBase64 || ''), 'base64'),
    width: Number(res.width || 0),
    height: Number(res.height || 0),
    srcX: Number(res.srcX || 0),
    srcY: Number(res.srcY || 0),
    srcWidth: Number(res.srcWidth || 0),
    srcHeight: Number(res.srcHeight || 0),
    monitor: String(res.monitor || mon),
    format: res.format === 'png' ? 'png' : 'jpeg',
    mime: res.mime || (res.format === 'png' ? 'image/png' : 'image/jpeg'),
    bytes: Number(res.bytes || 0),
    captureMs: Number(res.captureMs || 0),
    activeHandle: Number(res.activeHandle || 0),
    viaService: false,
    desktop: String(res.status?.desktop || 'Default'),
    ts: Number(res.ts || Date.now())
  };
}

// ── Virtual key mapping for remote keyboard & shortcut buttons ──
const NAMED_VKS = {
  backspace: 0x08, tab: 0x09, enter: 0x0d, return: 0x0d,
  shift: 0x10, ctrl: 0x11, control: 0x11, alt: 0x12,
  pause: 0x13, capslock: 0x14, esc: 0x1b, escape: 0x1b,
  space: 0x20, ' ': 0x20,
  pageup: 0x21, pagedown: 0x22, end: 0x23, home: 0x24,
  arrowleft: 0x25, left: 0x25, arrowup: 0x26, up: 0x26,
  arrowright: 0x27, right: 0x27, arrowdown: 0x28, down: 0x28,
  printscreen: 0x2c, insert: 0x2d, delete: 0x2e, del: 0x2e,
  win: 0x5b, meta: 0x5b, lwin: 0x5b, rwin: 0x5c,
  semicolon: 0xba, ';': 0xba, equal: 0xbb, '=': 0xbb,
  comma: 0xbc, ',': 0xbc, minus: 0xbd, '-': 0xbd,
  period: 0xbe, '.': 0xbe, slash: 0xbf, '/': 0xbf,
  backquote: 0xc0, '`': 0xc0,
  bracketleft: 0xdb, '[': 0xdb, backslash: 0xdc, '\\': 0xdc,
  bracketright: 0xdd, ']': 0xdd, quote: 0xde, "'": 0xde
};
for (let i = 1; i <= 12; i++) NAMED_VKS[`f${i}`] = 0x6f + i;
for (let i = 0; i <= 9; i++) {
  NAMED_VKS[String(i)] = 0x30 + i;
  NAMED_VKS[`digit${i}`] = 0x30 + i;
}
for (let i = 0; i < 26; i++) {
  const ch = String.fromCharCode(97 + i);
  NAMED_VKS[ch] = 0x41 + i;
  NAMED_VKS[`key${ch}`] = 0x41 + i;
}

const SHORTCUT_COMBOS = {
  esc: { modVks: [], vk: 0x1b },
  tab: { modVks: [], vk: 0x09 },
  enter: { modVks: [], vk: 0x0d },
  backspace: { modVks: [], vk: 0x08 },
  delete: { modVks: [], vk: 0x2e },
  'ctrl+c': { modVks: [0x11], vk: 0x43 },
  'ctrl+v': { modVks: [0x11], vk: 0x56 },
  'ctrl+x': { modVks: [0x11], vk: 0x58 },
  'ctrl+a': { modVks: [0x11], vk: 0x41 },
  'ctrl+z': { modVks: [0x11], vk: 0x5a },
  'ctrl+s': { modVks: [0x11], vk: 0x53 },
  'ctrl+w': { modVks: [0x11], vk: 0x57 },
  'alt+tab': { modVks: [0x12], vk: 0x09 },
  'alt+f4': { modVks: [0x12], vk: 0x73 },
  win: { modVks: [], vk: 0x5b },
  'win+d': { modVks: [0x5b], vk: 0x44 },
  'win+r': { modVks: [0x5b], vk: 0x52 },
  'ctrl+shift+esc': { modVks: [0x11, 0x10], vk: 0x1b }
};

function resolveVk(input) {
  const s = String(input || '').trim().toLowerCase();
  if (!s) return 0;
  return NAMED_VKS[s] || 0;
}

function asCoord(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) throw new RemoteError('Invalid screen coordinate.', { status: 400, code: 'invalid_coord' });
  return Math.round(n);
}

export async function sendRemoteInput(body = {}) {
  if (!IS_WINDOWS) {
    throw new RemoteError('Remote input is only supported on Windows.', {
      status: 501,
      code: 'unsupported_platform'
    });
  }
  const sim = simulatedLockState();

  const action = String(body.action || '').trim().toLowerCase();
  let cmd = null;
  if (action === 'move') {
    cmd = { op: 'input', action: 'move', x: asCoord(body.x), y: asCoord(body.y) };
  } else if (action === 'click' || action === 'dblclick' || action === 'mousedown' || action === 'mouseup') {
    const button = ['left', 'right', 'middle'].includes(String(body.button || 'left').toLowerCase())
      ? String(body.button || 'left').toLowerCase()
      : 'left';
    cmd = { op: 'input', action, x: asCoord(body.x), y: asCoord(body.y), button };
  } else if (action === 'wheel') {
    const dy = Math.max(-1200, Math.min(1200, Math.round(Number(body.deltaY) || 0)));
    const dx = Math.max(-1200, Math.min(1200, Math.round(Number(body.deltaX) || 0)));
    cmd = { op: 'input', action: 'wheel', x: asCoord(body.x), y: asCoord(body.y), deltaY: dy, deltaX: dx };
  } else if (action === 'combo') {
    const name = String(body.combo || '').trim().toLowerCase();
    const spec = SHORTCUT_COMBOS[name];
    if (!spec) {
      throw new RemoteError(`Unknown shortcut combo "${name}".`, { status: 400, code: 'invalid_combo' });
    }
    cmd = { op: 'input', action: 'key', modVks: spec.modVks, vk: spec.vk };
  } else if (action === 'key') {
    const vk = resolveVk(body.code) || resolveVk(body.key);
    const modVks = [];
    if (body.ctrl) modVks.push(0x11);
    if (body.alt) modVks.push(0x12);
    if (body.shift) modVks.push(0x10);
    if (body.meta) modVks.push(0x5b);
    if (!vk && !modVks.length) {
      throw new RemoteError('Unsupported key.', { status: 400, code: 'invalid_key' });
    }
    cmd = { op: 'input', action: 'key', modVks, vk };
  } else if (action === 'type') {
    const text = String(body.text ?? '');
    if (!text) throw new RemoteError('Text cannot be empty.', { status: 400, code: 'empty_text' });
    if (text.length > 4000) throw new RemoteError('Text is too long (max 4000 characters).', { status: 400, code: 'text_too_long' });
    cmd = { op: 'input', action: 'type', text };
  } else {
    throw new RemoteError(`Unsupported input action "${action}".`, { status: 400, code: 'invalid_action' });
  }

  const inputViaService = async () => {
    const svc = await probeRemoteService({ fresh: false });
    if (!isServiceLockScreenAllowed(svc)) {
      return { handled: false, svc };
    }
    const sRes = await sendServiceCommand(encodeActionBody(cmd), 15000);
    if (!sRes.ok) {
      if (sRes.code === 'rdp_connected') {
        assertUnlockedOrThrow(sim || { locked: true, reason: sRes.error }, { ...svc, rdpConnected: true });
      }
      throw new RemoteError(sRes.error || 'Service lock-screen input failed.', {
        status: 500,
        code: sRes.code || 'service_input_failed'
      });
    }
    return { handled: true };
  };

  if (sim) {
    const svcTry = await inputViaService();
    if (svcTry.handled) return { ok: true, action, viaService: true };
    assertUnlockedOrThrow(sim, svcTry.svc);
  }

  const res = cmd.action === 'move'
    ? await sendCoalescedMove(cmd.x, cmd.y)
    : await sendWorker(cmd, 15000);
  if (!res.ok) {
    if (res.code === 'desktop_locked') {
      const svcTry = await inputViaService();
      if (svcTry.handled) return { ok: true, action, viaService: true };
      assertUnlockedOrThrow(res.status || { locked: true, reason: res.error }, svcTry.svc);
    }
    throw new RemoteError(res.error || 'Input failed.', {
      status: 500,
      code: res.code || 'input_failed'
    });
  }
  return { ok: true, action, viaService: false };
}

// ── Saved Screenshots gallery ──
function stampForFile() {
  const d = new Date();
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}-${p(d.getMilliseconds(), 3)}`;
}

function readImageDimensions(filePath) {
  try {
    const fd = fs.openSync(filePath, 'r');
    try {
      const buf = Buffer.alloc(65536);
      const n = fs.readSync(fd, buf, 0, buf.length, 0);
      // PNG IHDR
      if (n >= 24 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
        return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
      }
      // JPEG SOF0/SOF2
      if (n >= 4 && buf[0] === 0xff && buf[1] === 0xd8) {
        let i = 2;
        while (i + 9 < n) {
          if (buf[i] !== 0xff) { i++; continue; }
          const marker = buf[i + 1];
          if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
            return { height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) };
          }
          if (marker === 0xd8 || marker === 0xd9) { i += 2; continue; }
          const segLen = buf.readUInt16BE(i + 2);
          if (segLen < 2) break;
          i += 2 + segLen;
        }
      }
    } finally {
      fs.closeSync(fd);
    }
  } catch {}
  return { width: 0, height: 0 };
}

export function resolveScreenshotPath(name) {
  const clean = String(name || '');
  if (!SCREENSHOT_NAME_RE.test(clean)) {
    throw new RemoteError('Invalid screenshot filename.', { status: 400, code: 'invalid_filename' });
  }
  const dir = path.resolve(screenshotsDir());
  const full = path.resolve(dir, clean);
  if (path.dirname(full).toLowerCase() !== dir.toLowerCase()) {
    throw new RemoteError('Invalid screenshot path.', { status: 400, code: 'invalid_path' });
  }
  return full;
}

export async function takeAndSaveScreenshot({ monitor = 'primary', format = 'png', quality = 90, cursor = true } = {}) {
  const fmt = format === 'jpg' || format === 'jpeg' ? 'jpeg' : 'png';
  const ext = fmt === 'png' ? 'png' : 'jpg';
  const cap = await captureFrame({ monitor, format: fmt, quality, maxWidth: 0, cursor });
  const filename = `screenshot-${stampForFile()}-${cap.monitor}.${ext}`;
  const full = resolveScreenshotPath(filename);
  fs.writeFileSync(full, cap.buffer);
  const st = fs.statSync(full);
  return {
    name: filename,
    mime: cap.mime,
    size: st.size,
    width: cap.width,
    height: cap.height,
    monitor: cap.monitor,
    created_at: st.mtime.toISOString(),
    url: `/api/remote/screenshots/${encodeURIComponent(filename)}`
  };
}

export function listScreenshots() {
  const dir = screenshotsDir();
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  const rows = [];
  for (const e of entries) {
    if (!e.isFile() || !SCREENSHOT_NAME_RE.test(e.name)) continue;
    const full = path.join(dir, e.name);
    let st;
    try { st = fs.statSync(full); } catch { continue; }
    const dim = readImageDimensions(full);
    rows.push({
      name: e.name,
      mime: e.name.endsWith('.png') ? 'image/png' : 'image/jpeg',
      size: st.size,
      width: dim.width,
      height: dim.height,
      created_at: st.mtime.toISOString(),
      url: `/api/remote/screenshots/${encodeURIComponent(e.name)}`
    });
  }
  rows.sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)) || b.name.localeCompare(a.name));
  return rows;
}

export function deleteScreenshot(name) {
  const full = resolveScreenshotPath(name);
  if (!fs.existsSync(full)) {
    throw new RemoteError('Screenshot not found.', { status: 404, code: 'not_found' });
  }
  fs.unlinkSync(full);
  return { ok: true, name };
}

export async function listOpenWindows() {
  if (!IS_WINDOWS) {
    throw new RemoteError('Window list is only supported on Windows.', {
      status: 501,
      code: 'unsupported_platform'
    });
  }
  const sim = simulatedLockState();
  if (sim) {
    const svc = await probeRemoteService({ fresh: false });
    if (isServiceLockScreenAllowed(svc)) {
      return { activeHandle: 0, windows: [], lockScreen: true };
    }
    assertUnlockedOrThrow(sim, svc);
  }

  const res = await sendWorker({ op: 'windows' }, 15000);
  if (!res.ok) {
    if (res.code === 'desktop_locked') {
      const svc = await probeRemoteService({ fresh: false });
      if (isServiceLockScreenAllowed(svc)) {
        return { activeHandle: 0, windows: [], lockScreen: true };
      }
      assertUnlockedOrThrow(res.status || { locked: true, reason: res.error }, svc);
    }
    throw new RemoteError(res.error || 'Could not list open windows.', {
      status: 500,
      code: res.code || 'windows_failed'
    });
  }
  return {
    activeHandle: Number(res.activeHandle || 0),
    windows: Array.isArray(res.windows) ? res.windows : []
  };
}

export async function focusRemoteWindow(rawHandle) {
  if (!IS_WINDOWS) {
    throw new RemoteError('Window focus is only supported on Windows.', {
      status: 501,
      code: 'unsupported_platform'
    });
  }
  const sim = simulatedLockState();
  if (sim) assertUnlockedOrThrow(sim);

  const handle = Number(rawHandle);
  if (!Number.isSafeInteger(handle) || handle <= 0) {
    throw new RemoteError('A valid positive window handle is required.', {
      status: 400,
      code: 'invalid_handle'
    });
  }
  const res = await sendWorker({ op: 'focus', handle }, 15000);
  if (!res.ok) {
    if (res.code === 'desktop_locked') {
      assertUnlockedOrThrow(res.status || { locked: true, reason: res.error });
    }
    if (res.code === 'stale_handle') {
      throw new RemoteError(res.error || 'Window is no longer open.', {
        status: 404,
        code: 'stale_handle'
      });
    }
    if (res.code === 'invalid_handle') {
      throw new RemoteError(res.error || 'Invalid window handle.', {
        status: 400,
        code: 'invalid_handle'
      });
    }
    throw new RemoteError(res.error || 'Could not focus window.', {
      status: 500,
      code: res.code || 'focus_failed'
    });
  }
  return {
    ok: true,
    handle: Number(res.handle || handle),
    activeHandle: Number(res.activeHandle || 0),
    focused: !!res.focused,
    title: String(res.title || '')
  };
}

export function workerDiagnostics() {
  return {
    running: !!worker,
    uptimeMs: worker && workerStartedAt ? Date.now() - workerStartedAt : 0,
    pending: workerState ? workerState.pending.size : 0,
    stream: getStreamStats()
  };
}

// ── GPU-accelerated MJPEG push stream via ffmpeg ddagrab (DXGI Desktop Duplication) ──
const JPEG_SOI = Buffer.from([0xff, 0xd8]);
const JPEG_EOI = Buffer.from([0xff, 0xd9]);
let activeStream = null;
let lastStreamStats = {
  active: false,
  engine: 'ddagrab',
  monitor: 'primary',
  fps: 0,
  targetFps: 0,
  avgBytes: 0,
  dropped: 0,
  frames: 0,
  width: 0,
  height: 0
};

function qualityToFfmpegQv(quality) {
  const q = Math.max(20, Math.min(95, Number(quality) || 65));
  if (q >= 85) return 4;
  if (q >= 65) return 8;
  if (q >= 45) return 14;
  return 18;
}

function readJpegDim(buf) {
  let i = 2;
  const n = buf.length;
  while (i + 9 < n) {
    if (buf[i] !== 0xff) { i++; continue; }
    const marker = buf[i + 1];
    if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
      return { height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) };
    }
    if (marker === 0xd8 || marker === 0xd9) { i += 2; continue; }
    const segLen = buf.readUInt16BE(i + 2);
    if (segLen < 2) break;
    i += 2 + segLen;
  }
  return { width: 0, height: 0 };
}

export function getStreamStats() {
  if (!activeStream) return { ...lastStreamStats, active: false };
  const now = Date.now();
  const s = activeStream;
  while (s.recentFrames.length && now - s.recentFrames[0].ts > 3000) {
    s.recentFrames.shift();
  }
  let fps = 0;
  let avgBytes = s.lastFrameBytes || 0;
  if (s.recentFrames.length >= 2) {
    const span = Math.max(0.25, (now - s.recentFrames[0].ts) / 1000);
    fps = Math.round(((s.recentFrames.length - 1) / span) * 10) / 10;
    const sum = s.recentFrames.reduce((a, b) => a + b.bytes, 0);
    avgBytes = Math.round(sum / s.recentFrames.length);
  }
  return {
    active: true,
    engine: 'ddagrab',
    monitor: s.monitor,
    fps,
    targetFps: s.targetFps,
    avgBytes,
    dropped: s.dropped,
    frames: s.frames,
    width: s.width,
    height: s.height
  };
}

export function stopMjpegStream({ endResponse = true } = {}) {
  const s = activeStream;
  if (!s) return;
  lastStreamStats = {
    active: false,
    engine: 'ddagrab',
    monitor: s.monitor,
    fps: 0,
    targetFps: s.targetFps,
    avgBytes: s.lastFrameBytes || 0,
    dropped: s.dropped,
    frames: s.frames,
    width: s.width,
    height: s.height
  };
  activeStream = null;
  if (s.watchdog) {
    clearInterval(s.watchdog);
    s.watchdog = null;
  }
  if (s.startTimer) {
    clearTimeout(s.startTimer);
    s.startTimer = null;
  }
  try { s.proc?.kill(); } catch {}
  if (endResponse || s.headersSent) {
    try {
      if (s.res && !s.res.writableEnded && !s.res.destroyed) s.res.end();
    } catch {}
  }
}

export async function startMjpegStream(res, { monitor = 'primary', fps = 20, quality = 65, maxWidth = 1280, cursor = true } = {}) {
  if (!IS_WINDOWS) {
    throw new RemoteError('Remote desktop streaming is only supported on Windows.', {
      status: 501,
      code: 'unsupported_platform'
    });
  }
  const st = await getRemoteStatus({ fresh: true });
  if (st.locked && st.lockScreenAccess) {
    throw new RemoteError('Lock-screen service mode uses frame polling fallback.', {
      status: 503,
      code: 'stream_unavailable'
    });
  }
  if (st.locked || !st.unlocked) {
    assertUnlockedOrThrow(st, st.service);
  }

  const mon = normalizeMonitor(monitor);
  if (mon === 'all') {
    throw new RemoteError('Multi-monitor virtual stream uses frame polling fallback.', {
      status: 503,
      code: 'stream_unavailable'
    });
  }

  const screens = Array.isArray(st.screens) ? st.screens : [];
  let outputIdx = 0;
  if (mon === 'primary') {
    const idx = screens.findIndex((s) => s.primary);
    outputIdx = idx >= 0 ? idx : 0;
  } else {
    const idx = Number(mon);
    outputIdx = Number.isInteger(idx) && idx >= 0 ? idx : 0;
  }

  const targetFps = Math.max(1, Math.min(30, Math.round(Number(fps) || 20)));
  const qv = qualityToFfmpegQv(quality);
  const mw = maxWidth === 0 ? 0 : Math.max(320, Math.min(3840, Math.round(Number(maxWidth) || 1280)));
  const vf = mw > 0 ? `hwdownload,format=bgra,scale=${mw}:-2` : 'hwdownload,format=bgra';

  stopMjpegStream();

  const args = [
    '-hide_banner', '-loglevel', 'error',
    '-fflags', 'nobuffer',
    '-flags', 'low_delay',
    '-probesize', '32',
    '-analyzeduration', '0',
    '-avioflags', 'direct',
    '-f', 'lavfi', '-i', `ddagrab=output_idx=${outputIdx}:framerate=${targetFps}:draw_mouse=${cursor ? 1 : 0}:dup_frames=0`,
    '-vf', vf,
    '-c:v', 'mjpeg', '-q:v', String(qv),
    '-f', 'image2pipe', '-flush_packets', '1',
    'pipe:1'
  ];

  const proc = spawn('ffmpeg', args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  const stream = {
    proc,
    res,
    watchdog: null,
    startTimer: null,
    monitor: mon,
    targetFps,
    frames: 0,
    dropped: 0,
    lastFrameBytes: 0,
    recentFrames: [],
    width: 0,
    height: 0,
    headersSent: false
  };
  activeStream = stream;

  let buf = Buffer.alloc(0);
  let stderrBuf = '';
  let resolved = false;

  const cleanup = () => {
    if (activeStream === stream) stopMjpegStream();
  };

  return new Promise((resolve, reject) => {
    const failStart = (err) => {
      if (resolved) return;
      resolved = true;
      if (activeStream === stream) stopMjpegStream({ endResponse: false });
      reject(err);
    };

    stream.startTimer = setTimeout(() => {
      failStart(new RemoteError(
        `GPU desktop stream timed out${stderrBuf.trim() ? `: ${stderrBuf.trim().slice(0, 180)}` : ''}`,
        { status: 503, code: 'stream_unavailable' }
      ));
    }, 3500);
    stream.startTimer.unref?.();

    const writeFrame = (frame) => {
      if (!stream.headersSent) {
        if (stream.startTimer) { clearTimeout(stream.startTimer); stream.startTimer = null; }
        const dim = readJpegDim(frame);
        stream.width = dim.width;
        stream.height = dim.height;
        res.status(200);
        res.setHeader('Content-Type', 'multipart/x-mixed-replace; boundary=rdframe');
        res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
        res.setHeader('Pragma', 'no-cache');
        res.setHeader('X-Accel-Buffering', 'no');
        res.setHeader('X-RD-Engine', 'ddagrab');
        res.setHeader('Connection', 'close');
        stream.headersSent = true;
        resolved = true;
        resolve();
      }
      if (res.writableEnded || res.destroyed || activeStream !== stream) return;
      stream.frames++;
      stream.lastFrameBytes = frame.length;
      stream.recentFrames.push({ ts: Date.now(), bytes: frame.length });
      if (stream.frames > 1 && (res.writableNeedDrain || res.writableLength > 131072)) {
        stream.dropped++;
        return;
      }
      const head = Buffer.from(
        `--rdframe\r\nContent-Type: image/jpeg\r\nContent-Length: ${frame.length}\r\n\r\n`,
        'ascii'
      );
      try {
        res.write(head);
        res.write(frame);
        res.write('\r\n');
      } catch {
        cleanup();
      }
    };

    proc.stdout.on('data', (chunk) => {
      if (activeStream !== stream) return;
      buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
      if (buf.length > 4 * 1024 * 1024) {
        buf = Buffer.alloc(0);
        return;
      }
      while (true) {
        const soi = buf.indexOf(JPEG_SOI);
        if (soi === -1) { buf = Buffer.alloc(0); break; }
        if (soi > 0) buf = buf.subarray(soi);
        const eoi = buf.indexOf(JPEG_EOI, 2);
        if (eoi === -1) break;
        const frame = buf.subarray(0, eoi + 2);
        buf = buf.subarray(eoi + 2);
        writeFrame(frame);
      }
    });

    proc.stderr.on('data', (d) => {
      stderrBuf = (stderrBuf + String(d || '')).slice(-800);
    });

    proc.on('error', (err) => {
      failStart(new RemoteError(`ffmpeg ddagrab unavailable: ${err.message}`, {
        status: 503,
        code: 'stream_unavailable'
      }));
    });

    proc.on('exit', (code) => {
      if (!resolved) {
        failStart(new RemoteError(
          `ddagrab exited (${code ?? 'null'})${stderrBuf.trim() ? `: ${stderrBuf.trim().slice(0, 180)}` : ''}`,
          { status: 503, code: 'stream_unavailable' }
        ));
      } else {
        cleanup();
      }
    });

    // Fast lock-screen watchdog (~0.1 ms OpenInputDesktop check; avoids stalling mouse moves with full status).
    stream.watchdog = setInterval(async () => {
      if (activeStream !== stream) return;
      try {
        const chk = await sendWorker({ op: 'lockcheck' }, 3000);
        if (!chk.ok || !chk.status?.unlocked || chk.status?.locked) {
          if (!resolved) {
            failStart(new RemoteError(chk.status?.reason || 'PC is locked.', {
              status: 423,
              code: 'desktop_locked',
              details: chk.status ? { status: chk.status } : undefined
            }));
          } else {
            cleanup();
          }
        }
      } catch {
        if (!resolved) {
          failStart(new RemoteError('Remote desktop lock check failed.', {
            status: 503,
            code: 'stream_unavailable'
          }));
        } else {
          cleanup();
        }
      }
    }, 600);
    stream.watchdog.unref?.();

    res.on('close', () => {
      if (!resolved) {
        resolved = true;
        resolve();
      }
      cleanup();
    });
  });
}
