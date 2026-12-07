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

/** Restart the LLM server from resolveLlmStartCmd() and wait until it is ready. */
async function restartLlmServer() {
  const startCmd = resolveLlmStartCmd();
  if (!LLM_MANAGE || !IS_WINDOWS || !startCmd || !fs.existsSync(startCmd)) return;
  try {
    const child = spawn('cmd.exe', ['/c', startCmd], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      cwd: path.dirname(startCmd)
    });
    child.unref();
  } catch (err) {
    console.warn(`[gpuMedia] Failed to restart LLM server via ${startCmd}:`, err.message);
    return;
  }
  await waitLlmReady();
}

/**
 * Serialise all GPU media calls behind one lock:
 * kill running LLM server -> run media workload -> restart LLM server.
 */
let busy = Promise.resolve();
export async function withGpuExclusive(fn) {
  const prev = busy;
  let release;
  busy = new Promise((r) => { release = r; });
  await prev;
  try {
    await killLlmServer();
    try {
      return await fn();
    } finally {
      setActiveGpuChild(null);
      await restartLlmServer();
    }
  } finally {
    release();
  }
}
