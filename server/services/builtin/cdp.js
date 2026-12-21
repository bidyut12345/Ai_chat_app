/**
 * Minimal Chrome DevTools Protocol driver used by the built-in `chrome` and
 * `edge` automation servers.
 *
 * The browser is started with `--remote-debugging-port` and a private profile
 * directory, so the tools never touch the profile you browse with (and Chrome
 * refuses remote debugging on a profile that is already in use anyway). Both
 * browsers speak the same protocol, so one driver serves both.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PolicyError } from './policy.js';

const IS_WINDOWS = process.platform === 'win32';

const BROWSERS = {
  chrome: {
    label: 'Google Chrome',
    envPath: 'RISPRIGPT_CHROME_PATH',
    envUserDataDir: 'RISPRIGPT_CHROME_USER_DATA_DIR',
    defaultPort: 9222,
    exe: 'chrome.exe',
    supportsProfiles: true,
    candidates: {
      win32: [
        'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
        'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
        path.join(process.env.LOCALAPPDATA || '', 'Google\\Chrome\\Application\\chrome.exe')
      ],
      darwin: ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'],
      linux: ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser']
    },
    userDataCandidates: {
      win32: [path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'Google', 'Chrome', 'User Data')],
      darwin: [path.join(os.homedir(), 'Library', 'Application Support', 'Google', 'Chrome')],
      linux: [
        path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'google-chrome'),
        path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'chromium')
      ]
    }
  },
  edge: {
    label: 'Microsoft Edge',
    envPath: 'RISPRIGPT_EDGE_PATH',
    defaultPort: 9223,
    exe: 'msedge.exe',
    supportsProfiles: false,
    candidates: {
      win32: [
        'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
        'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
        path.join(process.env.LOCALAPPDATA || '', 'Microsoft\\Edge\\Application\\msedge.exe')
      ],
      darwin: ['/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'],
      linux: ['/usr/bin/microsoft-edge', '/usr/bin/microsoft-edge-stable']
    }
  }
};

/** kind -> { port, child, profile, headless, reused } (private automation browsers only) */
const running = new Map();
/** kind -> { session: BrowserSession, port: number, wsPath: string, browser: string, userDataDir: string } */
const attached = new Map();

export function browserLabel(kind) {
  return BROWSERS[kind]?.label || kind;
}

export function browserPort(kind) {
  return BROWSERS[kind]?.defaultPort || 9222;
}

export function browserSupportsProfiles(kind) {
  return BROWSERS[kind]?.supportsProfiles === true;
}

/** Locate the browser executable, or null when it is not installed. */
export function findBrowserExe(kind) {
  const def = BROWSERS[kind];
  if (!def) return null;
  const override = process.env[def.envPath];
  if (override && fs.existsSync(override)) return override;
  const list = def.candidates[process.platform] || [];
  for (const p of list) {
    if (p && fs.existsSync(p)) return p;
  }
  return null;
}

/** Locate the browser's real User Data directory (or env override), or null. */
export function findUserDataDir(kind) {
  const def = BROWSERS[kind];
  if (!def?.supportsProfiles) return null;
  const override = def.envUserDataDir ? (process.env[def.envUserDataDir] || '').trim() : '';
  if (override) return fs.existsSync(override) ? { dir: override, custom: true } : null;
  const list = def.userDataCandidates?.[process.platform] || [];
  for (const p of list) {
    if (p && fs.existsSync(p)) return { dir: p, custom: false };
  }
  return null;
}

function isSafeProfileDir(dir) {
  return (
    typeof dir === 'string' &&
    dir.length > 0 &&
    !dir.startsWith('-') &&
    dir !== '.' &&
    dir !== '..' &&
    !/[\\/\0]/.test(dir)
  );
}

/** Read DevToolsActivePort written by Chrome (e.g. via chrome://inspect/#remote-debugging). */
export function readDevToolsActivePort(kind) {
  const located = findUserDataDir(kind);
  if (!located) return null;
  const file = path.join(located.dir, 'DevToolsActivePort');
  if (!fs.existsSync(file)) return null;
  try {
    const lines = fs
      .readFileSync(file, 'utf8')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    const port = Number(lines[0]);
    const wsPath = lines[1] || '';
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
    if (!wsPath.startsWith('/devtools/browser/')) return null;
    return {
      port,
      wsPath,
      wsUrl: `ws://127.0.0.1:${port}${wsPath}`,
      file,
      userDataDir: located.dir
    };
  } catch {
    return null;
  }
}

/** Fast TCP loopback check (never sends HTTP/WS Upgrade, so it never triggers Chrome's Allow prompt). */
export function isPortReachable(port, timeoutMs = 500) {
  const p = Number(port);
  if (!Number.isInteger(p) || p < 1 || p > 65535) return Promise.resolve(false);
  return new Promise((resolve) => {
    let settled = false;
    const sock = net.createConnection({ host: '127.0.0.1', port: p });
    const done = (ok) => {
      if (settled) return;
      settled = true;
      try { sock.destroy(); } catch { /* ignore */ }
      resolve(ok);
    };
    sock.setTimeout(timeoutMs);
    sock.once('connect', () => done(true));
    sock.once('timeout', () => done(false));
    sock.once('error', () => done(false));
  });
}

/**
 * Inspect `DevToolsActivePort` and verify that something is actually listening
 * on the recorded loopback port (Chrome can leave a stale file after exiting
 * or when launched with `--remote-debugging-port` on the default User Data dir).
 */
export async function checkRemoteDebuggingStatus(kind) {
  const info = readDevToolsActivePort(kind);
  if (!info) {
    return { active: false, stale: false, port: null, wsPath: null, wsUrl: null, file: null, userDataDir: null };
  }
  const listening = await isPortReachable(info.port);
  return { ...info, active: listening, stale: !listening };
}

/**
 * List real browser profiles from `Local State` (read-only metadata only:
 * never reads cookies, passwords, tokens, or emails).
 */
export function listBrowserProfiles(kind) {
  const def = BROWSERS[kind];
  if (!def?.supportsProfiles) {
    throw new PolicyError(`Signed-in profile discovery is not enabled for ${browserLabel(kind)}.`);
  }
  const located = findUserDataDir(kind);
  if (!located) {
    throw new PolicyError(
      `Could not find ${def.label}'s User Data directory. Set ${def.envUserDataDir} if it lives in a custom location.`
    );
  }
  const localStatePath = path.join(located.dir, 'Local State');
  let lastUsed = '';
  const profiles = [];
  if (fs.existsSync(localStatePath)) {
    let data = null;
    try {
      data = JSON.parse(fs.readFileSync(localStatePath, 'utf8'));
    } catch {
      throw new PolicyError(`Could not parse ${def.label} Local State at ${localStatePath}.`);
    }
    lastUsed = typeof data?.profile?.last_used === 'string' ? data.profile.last_used : '';
    const cache = data?.profile?.info_cache && typeof data.profile.info_cache === 'object' ? data.profile.info_cache : {};
    for (const [dir, entry] of Object.entries(cache)) {
      if (!isSafeProfileDir(dir)) continue;
      if (!fs.existsSync(path.join(located.dir, dir))) continue;
      const meta = entry && typeof entry === 'object' ? entry : {};
      const name = String(meta.name || meta.shortcut_name || dir).trim() || dir;
      const signedIn = Boolean(meta.gaia_name || meta.user_name || meta.gaia_id);
      const activeTime = Number(meta.active_time) || 0;
      profiles.push({
        dir,
        name,
        signedIn,
        lastUsed: dir === lastUsed,
        activeTime
      });
    }
  }
  if (!profiles.length && fs.existsSync(path.join(located.dir, 'Default'))) {
    profiles.push({ dir: 'Default', name: 'Default', signedIn: false, lastUsed: true, activeTime: 0 });
    lastUsed = 'Default';
  }
  profiles.sort((a, b) => {
    if (a.lastUsed !== b.lastUsed) return a.lastUsed ? -1 : 1;
    if (a.signedIn !== b.signedIn) return a.signedIn ? -1 : 1;
    if (b.activeTime !== a.activeTime) return b.activeTime - a.activeTime;
    return a.name.localeCompare(b.name);
  });
  const activePort = readDevToolsActivePort(kind);
  const currentAttach = getAttachedInfo(kind);
  return {
    userDataDir: located.dir,
    customUserDataDir: located.custom,
    lastUsed,
    profiles,
    remoteDebugging: Boolean(activePort),
    remoteDebuggingPort: activePort?.port || null,
    attached: Boolean(currentAttach),
    attachedPort: currentAttach?.port || null
  };
}

function formatProfileList(profiles) {
  return profiles
    .map((p) => `"${p.name}" (${p.dir}${p.signedIn ? ', signed in' : ''}${p.lastUsed ? ', last used' : ''})`)
    .join(', ');
}

/** Resolve a user/model profile selector against discovered browser profiles. */
export function resolveBrowserProfile(kind, query) {
  const info = listBrowserProfiles(kind);
  const raw = String(query ?? '').trim();
  if (!raw) throw new PolicyError('profile is required.');
  if (!info.profiles.length) {
    throw new PolicyError(`No ${browserLabel(kind)} profiles were found in ${info.userDataDir}.`);
  }
  const low = raw.toLowerCase();

  // Exact match on directory name or display name wins immediately.
  const exactDir = info.profiles.find((p) => p.dir.toLowerCase() === low);
  if (exactDir) return { profile: exactDir, info };
  const exactName = info.profiles.find((p) => p.name.toLowerCase() === low);
  if (exactName) return { profile: exactName, info };

  // Convenience keywords.
  if (low === 'last_used' || low === 'last' || low === 'active' || low === 'current') {
    const last = info.profiles.find((p) => p.lastUsed) || info.profiles[0];
    return { profile: last, info };
  }
  if (low === 'default') {
    const def = info.profiles.find((p) => p.dir.toLowerCase() === 'default') || info.profiles[0];
    return { profile: def, info };
  }
  if (low === 'signed_in' || low === 'signed-in' || low === 'signedin') {
    const signed = info.profiles.filter((p) => p.signedIn);
    if (!signed.length) {
      throw new PolicyError(`No signed-in ${browserLabel(kind)} profiles were found. Available: ${formatProfileList(info.profiles)}`);
    }
    if (signed.length === 1) return { profile: signed[0], info };
    const lastSigned = signed.find((p) => p.lastUsed);
    if (lastSigned) return { profile: lastSigned, info };
    throw new PolicyError(`Multiple signed-in profiles found; specify one by name or dir: ${formatProfileList(signed)}`);
  }

  // Unique substring match on display name or directory name.
  const matches = info.profiles.filter(
    (p) => p.name.toLowerCase().includes(low) || p.dir.toLowerCase().includes(low)
  );
  if (matches.length === 1) return { profile: matches[0], info };
  if (matches.length > 1) {
    throw new PolicyError(`Multiple ${browserLabel(kind)} profiles match "${raw}": ${formatProfileList(matches)}`);
  }
  throw new PolicyError(`No ${browserLabel(kind)} profile matches "${raw}". Available: ${formatProfileList(info.profiles)}`);
}

/**
 * Launch a real signed-in browser profile window visibly.
 *
 * Chrome 136+ blocks `--remote-debugging-port` on the default User Data dir,
 * so this intentionally launches without a debugging flag. The spawned process
 * is NOT added to `running`, so `stopBrowsers()` never kills the user's Chrome.
 */
export function openBrowserProfile(kind, profileQuery, url = '') {
  const def = BROWSERS[kind];
  if (!def?.supportsProfiles) {
    throw new PolicyError(`Opening signed-in profiles is not enabled for ${browserLabel(kind)}.`);
  }
  const exe = findBrowserExe(kind);
  if (!exe) {
    throw new PolicyError(
      `${def.label} is not installed (or not in a known location). Set ${def.envPath} to the executable path.`
    );
  }
  const { profile, info } = resolveBrowserProfile(kind, profileQuery);
  if (!isSafeProfileDir(profile.dir)) {
    throw new PolicyError(`Refusing unsafe profile directory "${profile.dir}".`);
  }
  const args = [];
  if (info.customUserDataDir) {
    args.push(`--user-data-dir=${info.userDataDir}`);
  }
  args.push(`--profile-directory=${profile.dir}`);
  if (url) args.push(url);

  const child = spawn(exe, args, { detached: true, stdio: 'ignore', windowsHide: false });
  child.unref();
  child.on('error', () => {});

  return {
    label: def.label,
    profile,
    userDataDir: info.userDataDir,
    customUserDataDir: info.customUserDataDir,
    url: url || '',
    remoteDebugging: info.remoteDebugging,
    remoteDebuggingPort: info.remoteDebuggingPort,
    attached: info.attached
  };
}

/** Info about an active attached browser-level CDP session, or null. */
export function getAttachedInfo(kind) {
  const entry = attached.get(kind);
  if (!entry || !entry.session?.isOpen()) {
    if (entry) attached.delete(kind);
    return null;
  }
  return {
    port: entry.port,
    wsPath: entry.wsPath,
    browser: entry.browser,
    userDataDir: entry.userDataDir
  };
}

/** Disconnect an attached browser WebSocket (never kills the user's browser). */
export function detachBrowser(kind) {
  const entry = attached.get(kind);
  if (!entry) return false;
  attached.delete(kind);
  entry.session?.close();
  return true;
}

/**
 * Connect via WebSocket to the user's running signed-in Chrome using
 * `DevToolsActivePort` (enabled at chrome://inspect/#remote-debugging).
 * Reuses the existing WebSocket so the user only approves the prompt once.
 */
export async function attachBrowser(kind, { timeoutMs } = {}) {
  const def = BROWSERS[kind];
  if (!def?.supportsProfiles) {
    throw new PolicyError(`Attaching to a signed-in session is not enabled for ${browserLabel(kind)}.`);
  }
  const existing = attached.get(kind);
  if (existing && existing.session?.isOpen()) {
    return {
      mode: 'attached',
      kind,
      label: def.label,
      port: existing.port,
      wsPath: existing.wsPath,
      browser: existing.browser,
      userDataDir: existing.userDataDir,
      reused: true
    };
  }
  if (existing) attached.delete(kind);

  const active = readDevToolsActivePort(kind);
  if (!active) {
    const located = findUserDataDir(kind);
    const where = located ? located.dir : `${def.label} User Data directory`;
    throw new PolicyError(
      `Cannot attach to your running ${def.label}: remote debugging is not enabled (no valid DevToolsActivePort found in ${where}). ` +
        'Open chrome://inspect/#remote-debugging in Chrome, turn on remote debugging, then call open with attach: true and click Allow when Chrome prompts.'
    );
  }

  const listening = await isPortReachable(active.port);
  if (!listening) {
    throw new PolicyError(
      `Cannot attach to your running ${def.label}: DevToolsActivePort points to port ${active.port}, but nothing is listening on it (stale file). ` +
        'Do NOT launch Chrome with --remote-debugging-port on the default User Data dir (Chrome 136+ blocks it and suppresses chrome://inspect/#remote-debugging). ' +
        'Close all Chrome windows, reopen Chrome normally, make sure remote debugging is enabled at chrome://inspect/#remote-debugging, then call open with attach: true and click Allow.'
    );
  }

  const waitMs = Number(timeoutMs) || Number(process.env.RISPRIGPT_CDP_ATTACH_TIMEOUT_MS) || 60000;
  let session;
  try {
    session = await BrowserSession.open(active.wsUrl, waitMs);
  } catch (e) {
    throw new PolicyError(
      `Could not connect to ${def.label}'s remote debugging endpoint (${active.port}): ${e.message} ` +
        'Make sure Chrome is running with remote debugging enabled at chrome://inspect/#remote-debugging (without --remote-debugging-port on the default User Data dir), ' +
        'click Allow if prompted, or toggle remote debugging off and back on if DevToolsActivePort is stale.'
    );
  }

  let browser = '';
  try {
    const ver = await session.send('Browser.getVersion', {}, 10000);
    browser = ver?.product || '';
  } catch {
    /* optional metadata */
  }

  const entry = {
    session,
    port: active.port,
    wsPath: active.wsPath,
    browser,
    userDataDir: active.userDataDir
  };
  attached.set(kind, entry);
  session.onClose(() => {
    if (attached.get(kind)?.session === session) attached.delete(kind);
  });

  return {
    mode: 'attached',
    kind,
    label: def.label,
    port: entry.port,
    wsPath: entry.wsPath,
    browser: entry.browser,
    userDataDir: entry.userDataDir,
    reused: false
  };
}

function resolveAttachedSession(target) {
  if (!target || typeof target !== 'object' || target.mode !== 'attached') return null;
  const entry = attached.get(target.kind);
  if (!entry || !entry.session?.isOpen()) {
    if (entry) attached.delete(target.kind);
    throw new PolicyError(
      `The attached ${browserLabel(target.kind)} session is closed. Call open with attach: true to reconnect.`
    );
  }
  return entry.session;
}

function resolveHttpPort(target) {
  return typeof target === 'number' ? target : target?.port;
}

/** Private profile directory for the automation browser of this kind/port. */
function profileDir(kind, port) {
  const base =
    IS_WINDOWS && process.env.LOCALAPPDATA
      ? path.join(process.env.LOCALAPPDATA, 'RiSriGPT', 'browser')
      : path.join(os.homedir(), '.local', 'share', 'rirsigpt', 'browser');
  return path.join(base, `${kind}-${port}`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function getJson(port, route, { method = 'GET', timeout = 1500 } = {}) {
  const res = await fetch(`http://127.0.0.1:${port}${route}`, {
    method,
    signal: AbortSignal.timeout(timeout)
  });
  if (!res.ok) throw new Error(`${route} -> ${res.status}`);
  return res.json();
}

/** DevTools version info, or null when nothing is listening on that port. */
export async function devtoolsVersion(port) {
  try {
    return await getJson(port, '/json/version', { timeout: 1200 });
  } catch {
    return null;
  }
}

/** All targets (tabs, workers, pages) of a running or attached browser. */
export async function listTargets(target) {
  const attachedSession = resolveAttachedSession(target);
  if (attachedSession) {
    const res = await attachedSession.send('Target.getTargets', {}, 10000);
    const list = Array.isArray(res?.targetInfos) ? res.targetInfos : [];
    return list.map((t) => ({ id: t.targetId, type: t.type, title: t.title || '', url: t.url || '' }));
  }
  const port = resolveHttpPort(target);
  try {
    const list = await getJson(port, '/json/list', { timeout: 3000 });
    return Array.isArray(list) ? list : [];
  } catch {
    throw new PolicyError(
      `Cannot reach the browser on port ${port}. Start it with the "open" tool first.`
    );
  }
}

/** Open a new tab and return its target record. */
export async function newTab(target, url = 'about:blank') {
  const attachedSession = resolveAttachedSession(target);
  if (attachedSession) {
    const res = await attachedSession.send('Target.createTarget', { url }, 10000);
    if (!res?.targetId) throw new PolicyError('Could not open a new tab in the attached browser.');
    return { id: res.targetId, type: 'page', title: '', url };
  }
  const port = resolveHttpPort(target);
  // Chrome >= 111 wants PUT; older builds answer GET.
  let res = await fetch(`http://127.0.0.1:${port}/json/new?${encodeURIComponent(url)}`, {
    method: 'PUT',
    signal: AbortSignal.timeout(5000)
  }).catch(() => null);
  if (!res || !res.ok) {
    res = await fetch(`http://127.0.0.1:${port}/json/new?${encodeURIComponent(url)}`, {
      signal: AbortSignal.timeout(5000)
    }).catch(() => null);
  }
  if (!res || !res.ok) throw new PolicyError(`Could not open a new tab (${res ? res.status : 'no response'}).`);
  return await res.json();
}

/** Close one tab by target id. */
export async function closeTab(target, targetId) {
  const attachedSession = resolveAttachedSession(target);
  if (attachedSession) {
    const res = await attachedSession.send('Target.closeTarget', { targetId }, 10000);
    if (res?.success === false) throw new PolicyError(`Could not close tab ${targetId}.`);
    return true;
  }
  const port = resolveHttpPort(target);
  const res = await fetch(`http://127.0.0.1:${port}/json/close/${encodeURIComponent(targetId)}`, {
    signal: AbortSignal.timeout(5000)
  }).catch(() => null);
  if (!res || !res.ok) throw new PolicyError(`Could not close tab ${targetId}.`);
  return true;
}

/**
 * Start the browser (once) with a debugging port and a private profile, and
 * wait until the DevTools endpoint answers. Reuses an attached signed-in
 * Chrome session when active (unless `port`, `headless`, or `attach: false`
 * selects the private automation profile), or reuses a browser already
 * listening on the port.
 */
export async function ensureBrowser(kind, { port, headless = false, attach } = {}) {
  const def = BROWSERS[kind];
  if (!def) throw new PolicyError(`Unknown browser "${kind}".`);

  if (attach === true) return attachBrowser(kind);
  if (attach === false) detachBrowser(kind);

  const hasPort = port !== undefined && port !== null && String(port).trim() !== '';
  if (attach === undefined && !headless && def.supportsProfiles) {
    const curAttach = getAttachedInfo(kind);
    if (curAttach && (!hasPort || Number(port) === curAttach.port || Number(port) === def.defaultPort)) {
      return {
        mode: 'attached',
        kind,
        label: def.label,
        port: curAttach.port,
        wsPath: curAttach.wsPath,
        browser: curAttach.browser,
        userDataDir: curAttach.userDataDir,
        reused: true
      };
    }
  }

  const usePort = Number(port) || def.defaultPort;

  const existing = await devtoolsVersion(usePort);
  if (existing) {
    const cur = running.get(kind);
    if (!cur || cur.port !== usePort) {
      running.set(kind, { port: usePort, child: cur?.port === usePort ? cur.child : null, profile: cur?.profile || '', headless, reused: true });
    }
    return { ...running.get(kind), mode: 'private', kind, label: def.label, browser: existing.Browser, reused: true };
  }

  // Chrome 144+ `chrome://inspect/#remote-debugging` is WebSocket-only (HTTP
  // `/json/version` returns 404). Detect the occupied port immediately instead
  // of spawning a doomed second browser and waiting 20s for a timeout.
  if (await isPortReachable(usePort)) {
    const active = def.supportsProfiles ? readDevToolsActivePort(kind) : null;
    if (active && active.port === usePort) {
      throw new PolicyError(
        `Port ${usePort} is already in use by your running ${def.label}'s remote debugging server (WebSocket-only; HTTP /json/version returns 404). ` +
          'Call open with attach: true (without port) to use that signed-in session, or pass a different port (e.g. port: 9224) for a separate private automation browser.'
      );
    }
    throw new PolicyError(
      `Port ${usePort} is already in use by another process that does not answer DevTools HTTP /json/version. ` +
        'Pass a different port (e.g. port: 9224) or free port ' + usePort + '.'
    );
  }

  const exe = findBrowserExe(kind);
  if (!exe) {
    throw new PolicyError(
      `${def.label} is not installed (or not in a known location). Set ${def.envPath} to the executable path.`
    );
  }
  const profile = profileDir(kind, usePort);
  fs.mkdirSync(profile, { recursive: true });
  const args = [
    `--remote-debugging-port=${usePort}`,
    `--user-data-dir=${profile}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-sync',
    '--disable-features=Translate,MediaRouter',
    '--window-size=1360,900',
    '--remote-allow-origins=*'
  ];
  if (headless) args.push('--headless=new');
  args.push('about:blank');

  const child = spawn(exe, args, { detached: true, stdio: 'ignore', windowsHide: false });
  child.unref();
  child.on('error', () => {});

  const entry = { port: usePort, child, profile, headless, reused: false };
  running.set(kind, entry);

  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    const v = await devtoolsVersion(usePort);
    if (v) return { ...entry, mode: 'private', kind, label: def.label, browser: v.Browser, reused: false };
    await sleep(300);
  }
  throw new PolicyError(`${def.label} did not open its debugging port ${usePort} in time.`);
}

/**
 * Disconnect any attached real-browser WebSockets (never kills the user's
 * browser) and stop the private automation browsers this process started.
 */
export function stopBrowsers() {
  for (const kind of Array.from(attached.keys())) {
    detachBrowser(kind);
  }
  attached.clear();
  for (const [, entry] of running) {
    if (!entry.child || entry.reused) continue;
    try {
      if (IS_WINDOWS) {
        spawn('taskkill', ['/pid', String(entry.child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
      } else {
        entry.child.kill('SIGTERM');
      }
    } catch {
      /* already gone */
    }
  }
  running.clear();
}

/** Browser-level WebSocket connection used when attaching via DevToolsActivePort. */
class BrowserSession {
  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.pending = new Map();
    this.closeListeners = new Set();
    this.closed = false;

    ws.addEventListener('message', (ev) => {
      let msg;
      try {
        msg = JSON.parse(ev.data);
      } catch {
        return;
      }
      if (msg.id && this.pending.has(msg.id)) {
        const entry = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        clearTimeout(entry.timer);
        msg.error ? entry.reject(new Error(msg.error.message || JSON.stringify(msg.error))) : entry.resolve(msg.result);
      }
    });

    ws.addEventListener('close', () => {
      this._markClosed('Disconnected from the attached browser session.');
    });

    ws.addEventListener('error', () => {
      this._markClosed('WebSocket error on the attached browser session.');
    });
  }

  _markClosed(reason) {
    if (this.closed) return;
    this.closed = true;
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(new PolicyError(reason));
    }
    this.pending.clear();
    for (const fn of this.closeListeners) {
      try {
        fn();
      } catch {
        /* ignore listener errors */
      }
    }
    this.closeListeners.clear();
  }

  isOpen() {
    return !this.closed && this.ws.readyState === WebSocket.OPEN;
  }

  onClose(fn) {
    if (this.closed) fn();
    else this.closeListeners.add(fn);
  }

  static async open(wsUrl, timeoutMs = 60000) {
    let ws;
    try {
      ws = new WebSocket(wsUrl);
    } catch (e) {
      throw new PolicyError(e.message || 'Invalid WebSocket URL.');
    }
    await new Promise((resolve, reject) => {
      let settled = false;
      let errTimer = null;
      const t0 = Date.now();
      const done = (fn, val) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (errTimer) clearTimeout(errTimer);
        fn(val);
      };
      const timer = setTimeout(() => {
        try { ws.close(); } catch { /* ignore */ }
        done(reject, new PolicyError('Timed out waiting for Chrome remote debugging connection/approval.'));
      }, timeoutMs);
      ws.addEventListener('open', () => done(resolve));
      ws.addEventListener('close', (ev) => {
        const secs = Math.round((Date.now() - t0) / 100) / 10;
        const codePart = ev?.code ? ` (code ${ev.code}${ev.reason ? `: ${ev.reason}` : ''})` : '';
        done(reject, new PolicyError(`Connection closed by browser before handshake completed${codePart} after ${secs}s.`));
      });
      ws.addEventListener('error', () => {
        // Wait briefly so the accompanying `close` event can report code/reason.
        if (!errTimer) {
          errTimer = setTimeout(() => {
            done(reject, new PolicyError('Connection refused or closed by browser.'));
          }, 150);
        }
      });
    });
    return new BrowserSession(ws);
  }

  send(method, params = {}, timeoutMs = 30000, sessionId = undefined) {
    if (!this.isOpen()) {
      return Promise.reject(new PolicyError('The attached browser session is closed.'));
    }
    const id = ++this.id;
    const payload = sessionId ? { id, sessionId, method, params } : { id, method, params };
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new PolicyError(`${method} timed out.`));
        }
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.ws.send(JSON.stringify(payload));
      } catch (e) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(new PolicyError(e.message || `Failed to send ${method}.`));
      }
    });
  }

  forSession(sessionId) {
    return {
      send: (method, params = {}, timeoutMs = 30000) => this.send(method, params, timeoutMs, sessionId)
    };
  }

  close() {
    this._markClosed('Detached from browser session.');
    try {
      this.ws.close();
    } catch {
      /* ignore */
    }
  }
}

/** One WebSocket connection to a page target. */
class PageSession {
  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.pending = new Map();
    ws.addEventListener('message', (ev) => {
      let msg;
      try {
        msg = JSON.parse(ev.data);
      } catch {
        return;
      }
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        msg.error ? reject(new Error(msg.error.message || JSON.stringify(msg.error))) : resolve(msg.result);
      }
    });
  }

  static async open(wsUrl, timeoutMs = 10000) {
    const ws = new WebSocket(wsUrl);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new PolicyError('Timed out connecting to the page.')), timeoutMs);
      ws.addEventListener('open', () => {
        clearTimeout(timer);
        resolve();
      });
      ws.addEventListener('error', () => {
        clearTimeout(timer);
        reject(new PolicyError('Could not connect to the page (it may have closed).'));
      });
    });
    return new PageSession(ws);
  }

  send(method, params = {}, timeoutMs = 30000) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
      setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new PolicyError(`${method} timed out.`));
        }
      }, timeoutMs);
    });
  }

  close() {
    try {
      this.ws.close();
    } catch {
      /* ignore */
    }
  }
}

/** Pick the page target to work on (or open one) and run `fn` against it. */
export async function withPage(target, pageId, fn) {
  const attachedSession = resolveAttachedSession(target);
  const pages = (await listTargets(target)).filter((t) => t.type === 'page');
  let pageTarget;
  if (pageId) {
    pageTarget = pages.find((t) => t.id === pageId);
    if (!pageTarget) {
      const open = pages.map((p) => `${p.id} (${p.url})`).join(', ') || 'none';
      throw new PolicyError(`No page with id ${pageId}. Open pages: ${open}`);
    }
  } else {
    pageTarget =
      pages.find((t) => !/^(devtools|chrome|chrome-extension):/i.test(t.url || '')) ||
      pages.find((t) => !/^devtools:/i.test(t.url || '')) ||
      pages[0];
    if (!pageTarget) pageTarget = await newTab(target, 'about:blank');
  }
  if (attachedSession) {
    const { sessionId } = await attachedSession.send('Target.attachToTarget', { targetId: pageTarget.id, flatten: true }, 10000);
    try {
      return await fn(attachedSession.forSession(sessionId), pageTarget);
    } finally {
      await attachedSession.send('Target.detachFromTarget', { sessionId }, 5000).catch(() => {});
    }
  }
  const session = await PageSession.open(pageTarget.webSocketDebuggerUrl);
  try {
    return await fn(session, pageTarget);
  } finally {
    session.close();
  }
}

/** Evaluate an expression in the page and return its value. */
export async function evaluate(session, expression) {
  const res = await session.send('Runtime.evaluate', {
    expression,
    returnByValue: true,
    awaitPromise: true,
    userGesture: true
  });
  if (res.exceptionDetails) {
    const d = res.exceptionDetails;
    throw new PolicyError(d.exception?.description || d.text || 'The page threw an error.');
  }
  return res.result?.value;
}

/** Wait until the page reports readyState complete (best effort). */
export async function waitForReady(session, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const state = await evaluate(session, 'document.readyState');
      if (state === 'complete') return true;
    } catch {
      /* navigation in progress */
    }
    await sleep(200);
  }
  return false;
}

/** Fetch the current title/url of each page target without attaching. */
export async function pageSummary(target) {
  const pages = (await listTargets(target)).filter((t) => t.type === 'page');
  return pages.map((p) => ({ id: p.id, title: p.title || '', url: p.url || '' }));
}
