/**
 * Shared GPU media lifecycle coordinator for `qwen_image`, `ming_image`, `minimax_video`,
 * and SeedVR2 upscaling.
 *
 * Serialises all GPU media workloads behind a single exclusive lock, kills the
 * running `gufo.exe` LLM server to free VRAM before loading image/video/upscaler
 * weights, and restarts the LLM server via `C:\AI\gufo-build-start.cmd` once
 * the media job finishes (waiting until `/ready` or `/v1/models` answers).
 */
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { getSetting } from '../../db.js';

const IS_WINDOWS = process.platform === 'win32';

function intOpt(name, fallback) {
  const n = parseInt(process.env[name] ?? '', 10);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

export const GUFO_EXE = process.env.RISRIGPT_VIDEO_EXE ||
  process.env.RISRIGPT_IMAGE_EXE ||
  (IS_WINDOWS ? 'C:\\AI\\gufo\\build\\windows-release\\gufo.exe' : '');

const DEFAULT_LLM_START_CMD = IS_WINDOWS ? 'C:\\AI\\gufo-build-start.cmd' : '';

/** Resolve the configured LLM restart script (DB setting -> env -> default). */
export function resolveLlmStartCmd() {
  const saved = (getSetting('llm_model_script') || '').trim();
  if (saved) return saved;
  if (process.env.RISRIGPT_LLM_START_CMD !== undefined) return process.env.RISRIGPT_LLM_START_CMD;
  return DEFAULT_LLM_START_CMD;
}

/**
 * Parse a .cmd / .bat / .ps1 model launcher script for common path variables
 * (`set "KEY=VAL"`, `-ModelLocation`, `-ModelDir`, `-JobsRoot`, `-ManifestPath`,
 * `--model`) and sibling `gufo.exe`. Returns null if the file is unreadable.
 */
export function parseScriptVars(scriptPath) {
  if (!scriptPath || !fs.existsSync(scriptPath)) return null;
  let st;
  try { st = fs.statSync(scriptPath); } catch { return null; }
  if (!st.isFile()) return null;

  let text;
  try { text = fs.readFileSync(scriptPath, 'utf8'); } catch { return null; }

  const scriptDir = path.dirname(scriptPath);
  const unexpandedRe = /%[A-Za-z_][A-Za-z0-9_]*%|\$(?:env:)?(?:\{[A-Za-z_][A-Za-z0-9_]*\}|[A-Za-z_][A-Za-z0-9_]*)/i;
  const expand = (raw, envMap, psMap = {}) => {
    let s = String(raw || '').trim().replace(/^["']|["']$/g, '');
    s = s.replace(/%~dp0\\?/gi, `${scriptDir}${path.sep}`);
    s = s.replace(/%([A-Za-z_][A-Za-z0-9_]*)%/g, (m, k) => {
      const hit = envMap[k.toUpperCase()];
      return hit !== undefined ? hit : m;
    });
    s = s.replace(/\$(env:)?(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))/gi, (m, isEnv, k1, k2) => {
      const key = (k1 || k2).toUpperCase();
      const hit = isEnv ? envMap[key] : psMap[key];
      return hit !== undefined ? hit : m;
    });
    return s;
  };

  const envVars = {};
  const psVars = { PSSCRIPTROOT: scriptDir };
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || /^rem\b|^::|^#/i.test(trimmed)) continue;
    const mQuoted = /^set\s+"([A-Za-z_][A-Za-z0-9_]*)=(.*)"\s*$/i.exec(trimmed);
    const mPlain = !mQuoted && /^set\s+([A-Za-z_][A-Za-z0-9_]*)=(.+)$/i.exec(trimmed);
    const m = mQuoted || mPlain;
    if (m) {
      envVars[m[1].toUpperCase()] = expand(m[2], envVars, psVars);
      continue;
    }
    const mJoin = /^\$([A-Za-z_][A-Za-z0-9_]*)\s*=\s*Join-Path\s+\$PSScriptRoot\s+("([^"]*)"|'([^']*)')\s*;?\s*$/i.exec(trimmed);
    if (mJoin) {
      psVars[mJoin[1].toUpperCase()] = path.join(scriptDir, mJoin[3] ?? mJoin[4] ?? '');
      continue;
    }
    const mPs = /^(?:\[[^\]]+\]\s*)?\$(env:)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*("([^"]*)"|'([^']*)')\s*[,;]?\s*$/i.exec(trimmed);
    if (mPs) {
      const key = mPs[2].toUpperCase();
      const val = expand(mPs[4] ?? mPs[5] ?? '', envVars, psVars);
      if (mPs[1]) envVars[key] = val;
      else psVars[key] = val;
    }
  }

  const pickFlag = (flagRe) => {
    const m = flagRe.exec(text);
    if (!m) return '';
    const v = expand(m[1], envVars, psVars);
    return unexpandedRe.test(v) ? '' : v;
  };

  const exeCandidates = [
    path.join(scriptDir, 'build', 'windows-release', 'gufo.exe'),
    path.join(scriptDir, 'build', 'release', 'gufo.exe'),
    path.resolve(scriptDir, '..', '..', 'build', 'windows-release', 'gufo.exe'),
    path.resolve(scriptDir, '..', '..', 'build', 'release', 'gufo.exe')
  ];
  const gufoExe = exeCandidates.find((p) => fs.existsSync(p)) || '';

  return {
    scriptDir,
    gufoExe,
    envVars,
    modelLocation: pickFlag(/(?:^|\s)-ModelLocation\s+("[^"]+"|'[^']+'|\S+)/i),
    modelDir: pickFlag(/(?:^|\s)-ModelDir\s+("[^"]+"|'[^']+'|\S+)/i),
    jobsRoot: pickFlag(/(?:^|\s)-JobsRoot\s+("[^"]+"|'[^']+'|\S+)/i),
    manifestPath: pickFlag(/(?:^|\s)-ManifestPath\s+("[^"]+"|'[^']+'|\S+)/i),
    cliModel: pickFlag(/(?:^|\s)--model\s+("[^"]+"|'[^']+'|\S+)/i)
  };
}

const LLM_MANAGE = process.env.RISRIGPT_LLM_MANAGE !== '0';
const LLM_PROCESS_NAME = process.env.RISRIGPT_LLM_PROCESS_NAME || 'gufo.exe';
const LLM_KILL_WAIT_MS = intOpt('RISRIGPT_LLM_KILL_WAIT_MS', 2000);
const LLM_READY_TIMEOUT_MS = intOpt('RISRIGPT_LLM_READY_TIMEOUT_MS', 300000);

/** Active child process (image, video, or SeedVR2) for shutdown cleanup. */
let activeChild = null;

export function setActiveGpuChild(child) {
  activeChild = child || null;
}

/** Stable timestamp for default generated media names. */
export function stamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

export function freePort(start = 8090) {
  return new Promise((resolve, reject) => {
    const listener = net.createServer();
    listener.once('error', () => resolve(freePort(start + 1)));
    listener.listen(start, '127.0.0.1', () => {
      const { port } = listener.address();
      listener.close(() => resolve(port));
    });
    setTimeout(() => reject(new Error('no free port found')), 5000).unref?.();
  });
}

/**
 * Kill a one-shot gufo child process. gufo.exe ignores SIGTERM on Windows, so
 * use taskkill /T /F to take the whole tree with it. Resolves once terminated.
 */
export function killChild(child) {
  if (!child || child.exitCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      resolve();
    };
    try {
      if (IS_WINDOWS && child.pid) {
        const tk = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
          stdio: 'ignore',
          windowsHide: true
        });
        const afterTaskkill = () => {
          if (child.exitCode !== null) return finish();
          child.once('exit', finish);
          setTimeout(finish, 500).unref?.();
        };
        tk.once('exit', afterTaskkill);
        tk.once('error', finish);
        setTimeout(finish, 4000).unref?.();
      } else {
        child.kill();
        finish();
      }
    } catch {
      finish();
    }
  });
}

/** Kill any lingering GPU media child on app shutdown. */
export function stopGpuChild() {
  if (activeChild) {
    const c = activeChild;
    activeChild = null;
    killChild(c);
  }
}

/** Kill any running gufo.exe LLM server and pause briefly for VRAM release. */
async function killLlmServer() {
  if (!LLM_MANAGE || !IS_WINDOWS) return;
  if (llmChild && llmChild.exitCode === null) {
    await killChild(llmChild);
    llmChild = null;
  }
  await new Promise((resolve) => {
    try {
      const tk = spawn('taskkill', ['/F', '/IM', LLM_PROCESS_NAME, '/T'], {
        stdio: 'ignore',
        windowsHide: true
      });
      tk.once('exit', () => resolve());
      tk.once('error', () => resolve());
      setTimeout(resolve, 8000).unref?.();
    } catch {
      resolve();
    }
  });
  if (LLM_KILL_WAIT_MS > 0) {
    await new Promise((r) => setTimeout(r, LLM_KILL_WAIT_MS));
  }
}

/** Check whether a URL points at the local machine. */
export function isLocalUrl(rawUrl) {
  try {
    const u = new URL(String(rawUrl || ''));
    const h = u.hostname.toLowerCase();
    return h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '[::1]' || h === '0.0.0.0';
  } catch {
    return false;
  }
}

async function resolveLlmEndpoints() {
  let baseUrl = 'http://127.0.0.1:8080/v1';
  let apiKey = '';
  try {
    const { runtimeConfig } = await import('../openai.js');
    const cfg = runtimeConfig();
    if (cfg?.baseUrl) baseUrl = cfg.baseUrl;
    if (cfg?.apiKey) apiKey = cfg.apiKey;
  } catch { /* fallback to default */ }

  let origin = 'http://127.0.0.1:8080';
  let modelsUrl = `${baseUrl.replace(/\/+$/, '')}/models`;
  try {
    const u = new URL(baseUrl);
    if (u.hostname === '0.0.0.0') u.hostname = '127.0.0.1';
    origin = u.origin;
    modelsUrl = `${u.origin}${u.pathname.replace(/\/+$/, '')}/models`;
  } catch { /* keep defaults */ }

  const readyUrl = `${origin}/ready`;
  const headers = apiKey ? { Authorization: `Bearer ${apiKey}` } : {};
  return { baseUrl, origin, readyUrl, modelsUrl, headers, isLocal: isLocalUrl(baseUrl) };
}

/** Fast probe: true when the configured LLM server responds OK on /ready or /models. */
export async function isLlmEndpointReady(timeoutMs = 1000) {
  const { readyUrl, modelsUrl, headers } = await resolveLlmEndpoints();
  const probe = async (url) => {
    const res = await fetch(url, {
      headers: url === modelsUrl ? headers : undefined,
      signal: AbortSignal.timeout(timeoutMs)
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return true;
  };
  try {
    return await Promise.any([probe(readyUrl), probe(modelsUrl)]);
  } catch {
    return false;
  }
}

/** Poll the configured LLM server's /ready and /models endpoints until up. */
async function waitLlmReady(timeoutMs = LLM_READY_TIMEOUT_MS, signal = null, watchedChild = null) {
  const { readyUrl, modelsUrl, headers } = await resolveLlmEndpoints();
  const deadline = Date.now() + timeoutMs;
  let exitedZeroAt = 0;

  while (Date.now() < deadline) {
    if (signal?.aborted) throw makeAbortError();
    for (const url of [readyUrl, modelsUrl]) {
      try {
        const reqSignal = signal
          ? AbortSignal.any([signal, AbortSignal.timeout(2000)])
          : AbortSignal.timeout(2000);
        const res = await fetch(url, {
          headers: url === modelsUrl ? headers : undefined,
          signal: reqSignal
        });
        if (res.ok) return true;
      } catch (e) {
        if (signal?.aborted || e?.name === 'AbortError') {
          if (signal?.aborted) throw makeAbortError();
        }
      }
    }
    if (watchedChild && watchedChild.exitCode !== null) {
      if (watchedChild.exitCode !== 0) {
        if (await isLlmEndpointReady(800)) return true;
        appendLlmLog(`[llm] Startup process exited with code ${watchedChild.exitCode}; stopping readiness wait.`);
        console.warn(`[gpuMedia] LLM startup process exited early (code ${watchedChild.exitCode})`);
        return false;
      }
      if (!exitedZeroAt) exitedZeroAt = Date.now();
      else if (Date.now() - exitedZeroAt >= 8000) {
        if (await isLlmEndpointReady(800)) return true;
        const procs = await listGufoProcesses();
        if (!procs.some((p) => p.kind === 'llm')) {
          appendLlmLog('[llm] Startup script exited (code 0) with no running LLM process; stopping readiness wait.');
          console.warn('[gpuMedia] LLM startup script exited with no running LLM process');
          return false;
        }
      }
    }
    await abortableSleep(1000, signal);
  }
  console.warn(`[gpuMedia] LLM server did not become ready within ${Math.round(timeoutMs / 1000)}s`);
  return false;
}

/**
 * Classify a running gufo command line into a friendly workload kind.
 * Splits respecting quotes and ignores flag values (like --model "...llm...")
 * so path names never misclassify an image/video worker as an LLM server.
 */
export function classifyGufoCommand(commandLine) {
  const raw = String(commandLine || '').trim();
  const tokens = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m;
  while ((m = re.exec(raw)) !== null) {
    tokens.push(m[1] ?? m[2] ?? m[3] ?? '');
  }
  const positional = [];
  let skipNext = false;
  for (let i = 1; i < tokens.length; i++) {
    const t = tokens[i];
    if (skipNext) { skipNext = false; continue; }
    if (t.startsWith('-')) {
      const lower = t.toLowerCase();
      // Flags that take a following argument vs standalone boolean flags
      if (!t.includes('=') && !['--profile', '--log-progress', '--help', '-h', '--version'].includes(lower)) {
        skipNext = true;
      }
      continue;
    }
    positional.push(t.toLowerCase());
  }

  if (positional.includes('bench')) {
    return { kind: 'bench', label: 'Benchmark (gufo bench)' };
  }
  if (positional.includes('image')) {
    return { kind: 'image', label: 'Image generation (gufo image)' };
  }
  if (positional.includes('video')) {
    if (/seedvr2|upscal/i.test(raw)) {
      return { kind: 'upscale', label: 'Upscaler (gufo SeedVR2)' };
    }
    return { kind: 'video', label: 'Video generation (gufo video)' };
  }
  if (positional.includes('tts')) {
    if (/acemusic|ace-music|ace_music/i.test(raw)) {
      return { kind: 'music', label: 'Music generation (gufo ACE-Music)' };
    }
    return { kind: 'tts', label: 'Speech synthesis (gufo TTS)' };
  }
  if (positional.includes('asr')) {
    return { kind: 'asr', label: 'Speech recognition (gufo ASR)' };
  }
  if (positional.includes('llm')) {
    return { kind: 'llm', label: 'LLM server (gufo llm)' };
  }
  return { kind: 'other', label: 'gufo process' };
}

/**
 * List running gufo processes on this host (Windows Win32_Process via PowerShell).
 * Returns [{ pid, name, commandLine, kind, label }].
 */
export async function listGufoProcesses() {
  if (!IS_WINDOWS) return [];
  const stem = path.basename(LLM_PROCESS_NAME || 'gufo.exe', '.exe').replace(/[^A-Za-z0-9_.-]/g, '') || 'gufo';
  const psScript = `Get-CimInstance Win32_Process -Filter "Name LIKE '${stem}%'" | Select-Object ProcessId, Name, CommandLine | ConvertTo-Json -Compress`;
  return new Promise((resolve) => {
    let out = '';
    const ps = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psScript], {
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true
    });
    const timer = setTimeout(() => {
      try { ps.kill(); } catch {}
      resolve([]);
    }, 5000);
    timer.unref?.();
    ps.stdout.on('data', (d) => { out += d.toString('utf8'); });
    ps.on('error', () => { clearTimeout(timer); resolve([]); });
    ps.on('exit', () => {
      clearTimeout(timer);
      const trimmed = out.trim();
      if (!trimmed) return resolve([]);
      try {
        const parsed = JSON.parse(trimmed);
        const list = Array.isArray(parsed) ? parsed : [parsed];
        const results = list
          .filter((p) => p && Number(p.ProcessId) > 0)
          .map((p) => {
            const cmd = String(p.CommandLine || '');
            const { kind, label } = classifyGufoCommand(cmd);
            return {
              pid: Number(p.ProcessId),
              name: String(p.Name || LLM_PROCESS_NAME),
              commandLine: cmd,
              kind,
              label
            };
          });
        resolve(results);
      } catch {
        resolve([]);
      }
    });
  });
}

/**
 * Inspect whether the LLM server is reachable, starting up, absent, or blocked
 * by another running gufo process (e.g. image/video/upscaler).
 */
export async function inspectGufoLlmState() {
  const { baseUrl, isLocal } = await resolveLlmEndpoints();
  if (await isLlmEndpointReady(1200)) {
    return { status: 'ready', baseUrl, isLocal, processes: [] };
  }
  if (!LLM_MANAGE || !IS_WINDOWS || !isLocal) {
    return { status: 'skipped', baseUrl, isLocal, processes: [] };
  }

  const startCmd = resolveLlmStartCmd();
  const hasScript = !!(startCmd && fs.existsSync(startCmd));
  const processes = await listGufoProcesses();
  const llmProcs = processes.filter((p) => p.kind === 'llm');
  const otherProcs = processes.filter((p) => p.kind !== 'llm');

  if (llmProcs.length > 0 || (llmChild && llmChild.exitCode === null) || hasPendingLlmRestart()) {
    return { status: 'llm_starting', baseUrl, isLocal, scriptPath: startCmd, hasScript, processes: llmProcs };
  }
  if (otherProcs.length > 0) {
    return { status: 'other_gufo_running', baseUrl, isLocal, scriptPath: startCmd, hasScript, processes: otherProcs };
  }
  if (!hasScript) {
    return { status: 'no_script', baseUrl, isLocal, scriptPath: startCmd, hasScript: false, processes: [] };
  }
  return { status: 'none_running', baseUrl, isLocal, scriptPath: startCmd, hasScript: true, processes: [] };
}

let llmStartInFlight = null;

/**
 * Ensure the local gufo LLM server is running before sending a message:
 * - Already ready -> returns immediately.
 * - No gufo process running -> starts LLM script and waits until ready.
 * - LLM gufo already starting -> waits until ready without spawning a duplicate.
 * - Another non-LLM gufo process is running -> returns { ok: false, status: 'other_gufo_running', processes }
 *   unless forceKillOthers is true, in which case it closes the running gufo process(es) and starts LLM.
 */
export async function ensureLlmReady({ forceKillOthers = false, signal = null } = {}) {
  const state = await inspectGufoLlmState();
  if (state.status === 'ready' || state.status === 'skipped' || state.status === 'no_script') {
    return { ok: true, ...state, started: false, closedOthers: false };
  }
  if (state.status === 'other_gufo_running' && !forceKillOthers) {
    return { ok: false, ...state, started: false, closedOthers: false };
  }
  if (!state.hasScript) {
    return {
      ok: false,
      status: 'no_script',
      error: `LLM startup script not found: ${state.scriptPath || '(not configured)'}`
    };
  }

  let closedOthers = false;
  if (state.status === 'other_gufo_running' && forceKillOthers) {
    cancelPendingLlmRestart();
    appendLlmLog('[llm] Closing running non-LLM gufo process(es) before starting LLM…');
    stopGpuChild();
    for (const p of state.processes || []) {
      await new Promise((resolve) => {
        try {
          const tk = spawn('taskkill', ['/PID', String(p.pid), '/T', '/F'], {
            stdio: 'ignore',
            windowsHide: true
          });
          tk.once('exit', () => resolve());
          tk.once('error', () => resolve());
          setTimeout(resolve, 4000).unref?.();
        } catch {
          resolve();
        }
      });
    }
    await killLlmServer();
    closedOthers = true;
  }

  const doStartAndWait = async () => {
    const stillUp = await isLlmEndpointReady(800);
    if (stillUp) return { ok: true, status: 'ready', started: false, closedOthers };

    if (!closedOthers && hasPendingLlmRestart()) {
      const restartedOk = await waitForPendingLlmRestart(signal);
      if (restartedOk || await isLlmEndpointReady(800)) {
        return { ok: true, status: 'ready', started: false, closedOthers };
      }
    }

    let started = false;
    let spawned = null;
    if (state.status === 'none_running' || closedOthers || (!llmChild || llmChild.exitCode !== null)) {
      if (llmChild && llmChild.exitCode === null) {
        await killChild(llmChild);
        llmChild = null;
      }
      spawned = spawnLlmProcess(state.scriptPath);
      started = true;
    }

    const ready = await waitLlmReady(LLM_READY_TIMEOUT_MS, signal, spawned);
    if (!ready) {
      return {
        ok: false,
        status: 'timeout',
        started,
        closedOthers,
        error: 'LLM server did not become ready in time. Check LLM Logs for details.'
      };
    }
    return { ok: true, status: 'ready', started, closedOthers };
  };

  if (llmStartInFlight && !forceKillOthers) {
    return llmStartInFlight;
  }

  const run = doStartAndWait();
  llmStartInFlight = run;
  try {
    return await run;
  } catch (e) {
    if (e?.name === 'AbortError' || signal?.aborted) {
      return { ok: false, status: 'aborted', error: 'Cancelled while waiting for LLM server.' };
    }
    return { ok: false, status: 'error', error: e?.message || String(e) };
  } finally {
    if (llmStartInFlight === run) llmStartInFlight = null;
  }
}

const LLM_LOG_LIMIT = 2000;
const llmLogs = [];
const llmLogListeners = new Set();
let llmChild = null;

function appendLlmLog(line) {
  const clean = String(line || '').replace(ANSI_RE, '').trimEnd();
  if (!clean.trim()) return;
  llmLogs.push(clean);
  if (llmLogs.length > LLM_LOG_LIMIT) {
    llmLogs.splice(0, llmLogs.length - LLM_LOG_LIMIT);
  }
  for (const fn of llmLogListeners) {
    try { fn(clean); } catch { /* ignore */ }
  }
}

export function getLlmLogs() {
  return {
    logs: [...llmLogs],
    managedRunning: !!(llmChild && llmChild.exitCode === null)
  };
}

export function clearLlmLogs() {
  llmLogs.length = 0;
}

export function subscribeLlmLogs(fn) {
  llmLogListeners.add(fn);
  return () => llmLogListeners.delete(fn);
}

function spawnLlmProcess(startCmd) {
  appendLlmLog(`[llm] Starting ${path.basename(startCmd)} (hidden)…`);
  const child = spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/c', startCmd], {
    detached: false,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    cwd: path.dirname(startCmd)
  });
  llmChild = child;
  pipeLines(child.stdout, appendLlmLog);
  pipeLines(child.stderr, appendLlmLog);
  child.stdout?.unref?.();
  child.stderr?.unref?.();
  child.unref();
  child.on('error', (err) => {
    appendLlmLog(`[llm] Process error: ${err.message}`);
  });
  child.on('exit', (code, sig) => {
    if (llmChild === child) llmChild = null;
    appendLlmLog(`[llm] Process exited (code ${code ?? sig ?? 'unknown'}).`);
  });
  return child;
}

export async function launchLlmServer(scriptPath) {
  cancelPendingLlmRestart();
  if (llmChild && llmChild.exitCode === null) {
    appendLlmLog('[llm] Stopping previous managed LLM process…');
    await killChild(llmChild);
    llmChild = null;
  }
  await killLlmServer();
  return spawnLlmProcess(scriptPath);
}

/** Stop the LLM server explicitly (called from the integrated LLM terminal UI). */
export async function stopLlmServer() {
  cancelPendingLlmRestart();
  appendLlmLog('[llm] Stopping LLM server…');
  if (llmChild && llmChild.exitCode === null) {
    await killChild(llmChild);
    llmChild = null;
  }
  if (IS_WINDOWS && LLM_PROCESS_NAME) {
    await new Promise((resolve) => {
      const c = spawn('taskkill', ['/IM', LLM_PROCESS_NAME, '/F'], {
        stdio: 'ignore',
        windowsHide: true
      });
      c.on('error', () => resolve());
      c.on('exit', () => resolve());
    });
  }
  appendLlmLog('[llm] LLM server stopped.');
  return { ok: true, managedRunning: false };
}

let pendingLlmRestart = null;

/** True while a post-GPU-tool LLM restart is currently scheduled or waiting for readiness. */
export function hasPendingLlmRestart() {
  return !!(pendingLlmRestart && !pendingLlmRestart.finished);
}

/** Cancel any scheduled/in-flight post-GPU-tool LLM restart (e.g. before another GPU workload). */
export function cancelPendingLlmRestart() {
  const cur = pendingLlmRestart;
  if (!cur) return;
  pendingLlmRestart = null;
  cur.finished = true;
  try { cur.ac.abort(); } catch { /* ignore */ }
}

/**
 * Wait for an in-flight background LLM restart to finish.
 * If `signal` aborts (e.g. user pressed Stop on the chat turn), stops waiting
 * immediately with AbortError without cancelling the background LLM startup.
 */
export async function waitForPendingLlmRestart(signal = null) {
  const cur = pendingLlmRestart;
  if (!cur || cur.finished) return true;
  if (signal?.aborted) throw makeAbortError();
  if (!signal) return cur.promise;
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(makeAbortError());
    signal.addEventListener('abort', onAbort, { once: true });
    cur.promise.then(
      (ok) => {
        signal.removeEventListener('abort', onAbort);
        resolve(ok);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      }
    );
  });
}

/**
 * Kick off an LLM server restart from resolveLlmStartCmd() (with a brief VRAM
 * release pause after the GPU worker exits, fail-fast exit monitoring, and one
 * automatic retry if the LLM crashes early on VRAM contention).
 */
function scheduleLlmRestart({ onLog } = {}) {
  const startCmd = resolveLlmStartCmd();
  if (!LLM_MANAGE || !IS_WINDOWS || !startCmd || !fs.existsSync(startCmd)) return null;

  cancelPendingLlmRestart();
  const ac = new AbortController();
  const entry = { ac, finished: false, promise: null };

  entry.promise = (async () => {
    try {
      if (LLM_KILL_WAIT_MS > 0) {
        await abortableSleep(LLM_KILL_WAIT_MS, ac.signal);
      }
      if (ac.signal.aborted) return false;
      if (await isLlmEndpointReady(800)) return true;

      onLog?.('[gpu] Restarting LLM server…');
      let spawned;
      try {
        spawned = spawnLlmProcess(startCmd);
      } catch (err) {
        appendLlmLog(`[llm] Failed to restart LLM server via ${startCmd}: ${err.message}`);
        console.warn(`[gpuMedia] Failed to restart LLM server via ${startCmd}:`, err.message);
        return false;
      }

      let ready = await waitLlmReady(LLM_READY_TIMEOUT_MS, ac.signal, spawned);
      if (!ready && !ac.signal.aborted && spawned && spawned.exitCode !== null && spawned.exitCode !== 0) {
        if (await isLlmEndpointReady(800)) {
          ready = true;
        } else {
          appendLlmLog('[llm] LLM process exited early; retrying startup once after VRAM settle…');
          await abortableSleep(Math.max(LLM_KILL_WAIT_MS, 2000), ac.signal);
          if (!ac.signal.aborted) {
            if (await isLlmEndpointReady(800)) {
              ready = true;
            } else {
              try {
                const retryChild = spawnLlmProcess(startCmd);
                ready = await waitLlmReady(LLM_READY_TIMEOUT_MS, ac.signal, retryChild);
              } catch (err) {
                appendLlmLog(`[llm] Retry failed via ${startCmd}: ${err.message}`);
              }
            }
          }
        }
      }
      if (ready && !ac.signal.aborted) onLog?.('[gpu] LLM server ready.');
      return ready;
    } catch (err) {
      if (err?.name === 'AbortError' || ac.signal.aborted) return false;
      console.warn('[gpuMedia] Unexpected error restarting LLM server:', err?.message || err);
      return false;
    } finally {
      entry.finished = true;
      if (pendingLlmRestart === entry) pendingLlmRestart = null;
    }
  })();

  pendingLlmRestart = entry;
  return entry.promise;
}

export function makeAbortError() {
  const e = new Error('cancelled');
  e.name = 'AbortError';
  return e;
}

export const ANSI_RE = /\x1b\[[0-9;]*[A-Za-z]/g;

export function spawnExecutable(exe, args, opts) {
  if (IS_WINDOWS && /\.(cmd|bat)$/i.test(exe)) {
    return spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/c', exe, ...args], opts);
  }
  return spawn(exe, args, opts);
}

export function pipeLines(stream, onLine) {
  if (!stream) return;
  let buf = '';
  stream.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    const parts = buf.split(/\r\n|\n|\r/);
    buf = parts.pop() ?? '';
    for (const raw of parts) {
      const clean = raw.replace(ANSI_RE, '').trimEnd();
      if (clean.trim()) onLine(clean);
    }
  });
  stream.on('end', () => {
    const clean = buf.replace(ANSI_RE, '').trimEnd();
    if (clean.trim()) onLine(clean);
    buf = '';
  });
}

export function abortableSleep(ms, signal) {
  if (signal?.aborted) return Promise.reject(makeAbortError());
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    function onAbort() {
      clearTimeout(t);
      reject(makeAbortError());
    }
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** Extract numeric progress / step counts from common gufo / SeedVR2 stdout lines. */
export function parseProgressFromLine(line) {
  const s = String(line || '');
  const stepM = /\b(?:step|block|tile|frame)\s*(\d+)\s*\/\s*(\d+)/i.exec(s) || /\b(\d+)\s*\/\s*(\d+)\b/.exec(s);
  const pctM = /\b(\d{1,3}(?:\.\d+)?)\s*%/.exec(s);
  let step = null;
  let total = null;
  let progress = null;
  if (stepM) {
    step = Number(stepM[1]);
    total = Number(stepM[2]);
    if (total > 0 && step >= 0 && step <= total) {
      progress = Math.round((step / total) * 100);
    }
  }
  if (pctM) {
    const p = Number(pctM[1]);
    if (p >= 0 && p <= 100) progress = Math.round(p);
  }
  if (progress === null && step === null) return null;
  return { progress, step, total };
}

const LOG_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}\b/;

/** Local YYYY-MM-DD HH:MM:SS timestamp matching gufo.exe's logger format. */
export function formatLogTimestamp(d = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ` +
    `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

/**
 * Create a throttled SSE progress/terminal-log reporter bound either to the
 * active chat turn's tool call (`currentTurnContext()`) or an explicit
 * `{ callId, emit, signal }` (e.g. REST SSE upscaling).
 */
export async function createProgressReporter(toolName, explicit = null) {
  let ctx = explicit;
  if (!ctx || !ctx.emit) {
    try {
      const { currentTurnContext } = await import('../chatService.js');
      ctx = currentTurnContext();
    } catch { /* outside chat turn */ }
  }

  const callId = explicit?.callId ?? ctx?.activeToolCallId ?? null;
  const emit = typeof (explicit?.emit ?? ctx?.emit) === 'function' ? (explicit?.emit ?? ctx?.emit) : null;
  const rawLogs = explicit?.rawLogs === true;
  let signal = null;
  if (explicit?.signal) {
    signal = explicit.signal;
  } else if (ctx?.activeCallSignal && ctx?.signal) {
    signal = AbortSignal.any([ctx.activeCallSignal, ctx.signal]);
  } else {
    signal = ctx?.activeCallSignal || ctx?.signal || null;
  }

  let pendingLogs = [];
  let timer = null;
  let closed = false;
  const startedAt = Date.now();
  const lastState = {
    phase: 'starting',
    progress: 0,
    status: rawLogs ? '' : 'Preparing…',
    stage: '',
    step: null,
    total: null,
    job_id: null,
    started_at: startedAt,
    elapsed_ms: 0,
    eta_ms: null
  };

  const emitNow = (extra = {}) => {
    if (!emit || !callId) return;
    if (timer) { clearTimeout(timer); timer = null; }
    const logs = pendingLogs.length ? pendingLogs.splice(0, pendingLogs.length) : undefined;
    try {
      emit('tool_progress', {
        id: callId,
        tool: toolName,
        ...lastState,
        ...extra,
        ...(logs ? { logs } : {})
      });
    } catch { /* best-effort */ }
  };

  return {
    callId,
    signal,
    log(line) {
      if (closed || !emit || !callId) return;
      const clean = String(line || '').replace(ANSI_RE, '').trimEnd();
      if (!clean.trim()) return;
      const entry = (rawLogs || LOG_TIMESTAMP_RE.test(clean))
        ? clean
        : `${formatLogTimestamp()} ${clean}`;
      pendingLogs.push(entry);
      if (pendingLogs.length >= 20) {
        emitNow();
      } else if (!timer) {
        timer = setTimeout(() => emitNow(), 120);
        timer.unref?.();
      }
    },
    progress(info = {}) {
      if (closed) return;
      const { prompts, prompt_meta, ...rest } = info || {};
      Object.assign(lastState, rest);
      emitNow({
        ...(prompts !== undefined ? { prompts } : {}),
        ...(prompt_meta !== undefined ? { prompt_meta } : {})
      });
    },
    flush() {
      if (timer) { clearTimeout(timer); timer = null; }
      if (!closed && pendingLogs.length) emitNow();
      closed = true;
    }
  };
}

/**
 * Serialise all GPU media calls behind one lock.
 * When `manageLlm` is true (default, for heavy image/video/upscale models):
 * kill running LLM server -> run media workload -> restart LLM server.
 * When `manageLlm` is false (e.g. lightweight TTS / ASR): keep the LLM running.
 */
let busy = Promise.resolve();
export async function withGpuExclusive(fn, { onLog, signal, manageLlm = true, awaitLlmRestart = true } = {}) {
  const prev = busy;
  let release;
  busy = new Promise((r) => { release = r; });
  await prev;
  try {
    if (signal?.aborted) throw makeAbortError();
    if (manageLlm) {
      cancelPendingLlmRestart();
      if (LLM_MANAGE && IS_WINDOWS) onLog?.('[gpu] Stopping LLM server to free VRAM…');
      await killLlmServer();
    }
    try {
      if (signal?.aborted) throw makeAbortError();
      return await fn();
    } finally {
      setActiveGpuChild(null);
      if (manageLlm) {
        const restartP = scheduleLlmRestart({ onLog: awaitLlmRestart ? onLog : undefined });
        if (awaitLlmRestart && restartP) {
          await restartP;
        }
      }
    }
  } finally {
    release();
  }
}
