/**
 * Shared GPU media lifecycle coordinator for `qwen_image`, `minimax_video`,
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
  const expand = (raw, envMap) => {
    let s = String(raw || '').trim().replace(/^["']|["']$/g, '');
    s = s.replace(/%~dp0\\?/gi, `${scriptDir}${path.sep}`);
    s = s.replace(/%([A-Za-z_][A-Za-z0-9_]*)%/g, (m, k) => {
      const hit = envMap[k.toUpperCase()];
      return hit !== undefined ? hit : m;
    });
    return s;
  };

  const envVars = {};
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || /^rem\b|^::|^#/i.test(trimmed)) continue;
    const mQuoted = /^set\s+"([A-Za-z_][A-Za-z0-9_]*)=(.*)"\s*$/i.exec(trimmed);
    const mPlain = !mQuoted && /^set\s+([A-Za-z_][A-Za-z0-9_]*)=(.+)$/i.exec(trimmed);
    const m = mQuoted || mPlain;
    if (m) {
      envVars[m[1].toUpperCase()] = expand(m[2], envVars);
    }
  }

  const pickFlag = (flagRe) => {
    const m = flagRe.exec(text);
    if (!m) return '';
    const v = expand(m[1], envVars);
    return /%[A-Za-z_][A-Za-z0-9_]*%/.test(v) ? '' : v;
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
  if (!child) return Promise.resolve();
  return new Promise((resolve) => {
    try {
      if (IS_WINDOWS && child.pid) {
        const tk = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
          stdio: 'ignore',
          windowsHide: true
        });
        tk.once('exit', () => resolve());
        tk.once('error', () => resolve());
        setTimeout(resolve, 4000).unref?.();
      } else {
        child.kill();
        resolve();
      }
    } catch {
      resolve();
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

/** Poll the configured LLM server's /ready and /models endpoints until up. */
async function waitLlmReady(timeoutMs = LLM_READY_TIMEOUT_MS) {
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
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    for (const url of [readyUrl, modelsUrl]) {
      try {
        const res = await fetch(url, {
          headers: url === modelsUrl ? headers : undefined,
          signal: AbortSignal.timeout(2000)
        });
        if (res.ok) return true;
      } catch { /* not ready yet */ }
    }
    await new Promise((r) => setTimeout(r, 1500));
  }
  console.warn(`[gpuMedia] LLM server did not become ready within ${Math.round(timeoutMs / 1000)}s`);
  return false;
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

/** Restart the LLM server from resolveLlmStartCmd() and wait until it is ready. */
async function restartLlmServer() {
  const startCmd = resolveLlmStartCmd();
  if (!LLM_MANAGE || !IS_WINDOWS || !startCmd || !fs.existsSync(startCmd)) return;
  try {
    spawnLlmProcess(startCmd);
  } catch (err) {
    appendLlmLog(`[llm] Failed to restart LLM server via ${startCmd}: ${err.message}`);
    console.warn(`[gpuMedia] Failed to restart LLM server via ${startCmd}:`, err.message);
    return;
  }
  await waitLlmReady();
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
    status: 'Preparing…',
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
      pendingLogs.push(clean);
      if (pendingLogs.length >= 20) {
        emitNow();
      } else if (!timer) {
        timer = setTimeout(() => emitNow(), 120);
        timer.unref?.();
      }
    },
    progress(info = {}) {
      if (closed) return;
      Object.assign(lastState, info);
      emitNow();
    },
    flush() {
      if (timer) { clearTimeout(timer); timer = null; }
      if (!closed && pendingLogs.length) emitNow();
      closed = true;
    }
  };
}

/**
 * Serialise all GPU media calls behind one lock:
 * kill running LLM server -> run media workload -> restart LLM server.
 */
let busy = Promise.resolve();
export async function withGpuExclusive(fn, { onLog, signal } = {}) {
  const prev = busy;
  let release;
  busy = new Promise((r) => { release = r; });
  await prev;
  try {
    if (signal?.aborted) throw makeAbortError();
    if (LLM_MANAGE && IS_WINDOWS) onLog?.('[gpu] Stopping LLM server to free VRAM…');
    await killLlmServer();
    try {
      if (signal?.aborted) throw makeAbortError();
      return await fn();
    } finally {
      setActiveGpuChild(null);
      if (LLM_MANAGE && IS_WINDOWS) {
        const startCmd = resolveLlmStartCmd();
        if (startCmd && fs.existsSync(startCmd)) onLog?.('[gpu] Restarting LLM server…');
      }
      await restartLlmServer();
      if (LLM_MANAGE && IS_WINDOWS) onLog?.('[gpu] LLM server ready.');
    }
  } finally {
    release();
  }
}
