/**
 * Shared Python environment manager for per-chat isolated virtual environments
 * (`<chat_workdir>/.venv`) and optional global Python mode.
 *
 * Security / policy:
 * - Each conversation chooses `python_env_mode`: `'venv'` (default, isolated
 *   per chat) or `'global'` (system/configured Python).
 * - Only the user changes `python_env_mode` via the per-chat control; tool
 *   arguments cannot override it.
 * - `builtin_python_executable` (optional global setting) lets admins pin a
 *   specific Python binary (e.g. `C:\Python312\python.exe`).
 */
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { getSetting } from '../../db.js';
import { PolicyError } from './policy.js';

const IS_WINDOWS = process.platform === 'win32';
export const DEFAULT_VENV_DIRNAME = '.venv';

const inflightVenvs = new Map(); // normalized venvDir -> Promise
let cachedGlobal = { key: null, info: null };

export function getVenvDir(workdir) {
  return path.join(path.resolve(String(workdir || '')), DEFAULT_VENV_DIRNAME);
}

export function getVenvBinDir(venvDir) {
  return path.join(venvDir, IS_WINDOWS ? 'Scripts' : 'bin');
}

export function getVenvPython(venvDir) {
  return path.join(getVenvBinDir(venvDir), IS_WINDOWS ? 'python.exe' : 'python');
}

export function isValidVenv(venvDir) {
  if (!venvDir) return false;
  try {
    return fs.existsSync(getVenvPython(venvDir)) && fs.existsSync(path.join(venvDir, 'pyvenv.cfg'));
  } catch {
    return false;
  }
}

function normKey(p) {
  const abs = path.resolve(String(p || ''));
  return IS_WINDOWS ? abs.toLowerCase() : abs;
}

function cleanBaseEnv() {
  const env = { ...process.env };
  for (const k of Object.keys(env)) {
    const lk = k.toLowerCase();
    if (lk === 'virtual_env' || lk === 'pythonhome' || lk === '__pyvenv_launcher__') {
      delete env[k];
    }
  }
  env.PYTHONIOENCODING = 'utf-8';
  env.PYTHONUTF8 = '1';
  env.PYTHONUNBUFFERED = '1';
  return env;
}

function findPathKey(env) {
  return Object.keys(env).find((k) => k.toLowerCase() === 'path') || 'PATH';
}

function prependToPath(env, dir) {
  const key = findPathKey(env);
  const sep = path.delimiter;
  const cur = String(env[key] || '');
  const parts = cur.split(sep).filter(Boolean);
  const dirCmp = IS_WINDOWS ? path.resolve(dir).toLowerCase() : path.resolve(dir);
  const filtered = parts.filter((p) => (IS_WINDOWS ? path.resolve(p).toLowerCase() : path.resolve(p)) !== dirCmp);
  env[key] = [dir, ...filtered].join(sep);
}

const PROBE_PY =
  'import sys,json,site; ' +
  'sp = site.getsitepackages() if hasattr(site, "getsitepackages") else []; ' +
  'print(json.dumps({"executable":sys.executable,"version":sys.version.split()[0],' +
  '"prefix":sys.prefix,"base_prefix":sys.base_prefix,"site_packages":sp}))';

function probeCandidate(exe, prefixArgs = [], env = cleanBaseEnv()) {
  const r = spawnSync(exe, [...prefixArgs, '-c', PROBE_PY], {
    encoding: 'utf8',
    timeout: 8000,
    windowsHide: true,
    env
  });
  if (r.error || r.status !== 0) return null;
  const line = String(r.stdout || '').trim().split(/\r?\n/).pop() || '';
  try {
    const info = JSON.parse(line);
    if (!info || !info.executable) return null;
    return {
      exe,
      prefixArgs,
      executable: info.executable,
      version: info.version || '',
      prefix: info.prefix || '',
      base_prefix: info.base_prefix || '',
      site_packages: Array.isArray(info.site_packages) ? info.site_packages : []
    };
  } catch {
    return null;
  }
}

/**
 * Locate the host/global Python interpreter (outside any virtualenv).
 * Honors the optional `builtin_python_executable` setting when configured.
 */
export function detectGlobalPython({ refresh = false } = {}) {
  const configured = String(getSetting('builtin_python_executable') || '').trim();
  const cacheKey = configured || '__auto__';
  if (!refresh && cachedGlobal.key === cacheKey && cachedGlobal.info) {
    try {
      if (fs.existsSync(cachedGlobal.info.executable)) return cachedGlobal.info;
    } catch {
      /* re-probe */
    }
  }

  const baseEnv = cleanBaseEnv();
  if (configured) {
    const found = probeCandidate(configured, [], baseEnv);
    if (!found) {
      throw new PolicyError(
        `Configured Python executable could not run: "${configured}". Check "Python executable" in Settings → Tools.`
      );
    }
    cachedGlobal = { key: cacheKey, info: found };
    return found;
  }

  const candidates = IS_WINDOWS
    ? [
        ['py', ['-3']],
        ['python', []],
        ['python3', []]
      ]
    : [
        ['python3', []],
        ['python', []]
      ];

  for (const [exe, prefixArgs] of candidates) {
    const found = probeCandidate(exe, prefixArgs, baseEnv);
    if (found) {
      cachedGlobal = { key: cacheKey, info: found };
      return found;
    }
  }

  cachedGlobal = { key: null, info: null };
  throw new PolicyError(
    'Python was not found on this machine. Install Python 3 or set "Python executable" in Settings → Tools.'
  );
}

/** Clear cached global Python detection (e.g. when Settings changes). */
export function clearGlobalPythonCache() {
  cachedGlobal = { key: null, info: null };
}

/** Build the child process environment for either `venv` or `global` mode. */
export function buildPythonEnv({ mode = 'venv', venvDir = null, extraEnv = null } = {}) {
  const env = cleanBaseEnv();
  if (extraEnv && typeof extraEnv === 'object' && !Array.isArray(extraEnv)) {
    for (const [k, v] of Object.entries(extraEnv)) {
      if (!k || typeof k !== 'string') continue;
      const lk = k.toLowerCase();
      // Keep mode isolation intact; callers cannot hijack venv/PATH/PYTHONHOME.
      if (lk === 'virtual_env' || lk === 'pythonhome' || lk === 'path' || lk === '__pyvenv_launcher__') continue;
      if (v === undefined || v === null) continue;
      env[k] = String(v);
    }
  }
  if (mode === 'venv' && venvDir) {
    env.VIRTUAL_ENV = venvDir;
    prependToPath(env, getVenvBinDir(venvDir));
  }
  return env;
}

/**
 * Ensure `<workdir>/.venv` exists and is valid. Concurrent calls for the same
 * folder await the same creation promise.
 */
export async function ensureChatVenv(workdir, { systemSitePackages = false } = {}) {
  const root = path.resolve(String(workdir || ''));
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
    throw new PolicyError(`Working folder does not exist: ${root}`);
  }
  const venvDir = getVenvDir(root);
  const pythonExe = getVenvPython(venvDir);
  if (isValidVenv(venvDir)) {
    return { venvDir, pythonExe, created: false, globalPython: null };
  }

  const key = normKey(venvDir);
  if (inflightVenvs.has(key)) {
    return inflightVenvs.get(key);
  }

  const promise = (async () => {
    const globalPython = detectGlobalPython();
    const args = ['-m', 'venv'];
    if (systemSitePackages) args.push('--system-site-packages');
    args.push(venvDir);

    await new Promise((resolve, reject) => {
      const child = spawn(globalPython.executable, args, {
        cwd: root,
        windowsHide: true,
        env: cleanBaseEnv()
      });
      let stderr = '';
      let stdout = '';
      const timer = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch {}
        reject(new Error(`Timed out creating Python venv at ${venvDir}`));
      }, 120000);
      timer.unref?.();
      child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
      child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
      child.on('error', (err) => {
        clearTimeout(timer);
        reject(new Error(`Failed to create Python venv: ${err.message}`));
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        if (code !== 0) {
          const detail = (stderr || stdout || `exit code ${code}`).trim();
          reject(new Error(`Failed to create Python venv at ${venvDir}: ${detail}`));
        } else {
          resolve();
        }
      });
    });

    if (!isValidVenv(venvDir)) {
      throw new Error(`Python venv creation completed, but ${pythonExe} or pyvenv.cfg is missing.`);
    }
    return { venvDir, pythonExe, created: true, globalPython };
  })().finally(() => {
    inflightVenvs.delete(key);
  });

  inflightVenvs.set(key, promise);
  return promise;
}

/** Delete and recreate `<workdir>/.venv` cleanly. */
export async function resetChatVenv(workdir, { systemSitePackages = false } = {}) {
  const root = path.resolve(String(workdir || ''));
  const venvDir = getVenvDir(root);
  if (path.basename(venvDir) !== DEFAULT_VENV_DIRNAME || path.dirname(venvDir) !== root) {
    throw new PolicyError('Refusing to reset unexpected venv path.');
  }
  if (fs.existsSync(venvDir)) {
    const st = fs.lstatSync(venvDir);
    if (!st.isDirectory()) {
      throw new PolicyError(`Cannot reset "${venvDir}": path exists and is not a directory.`);
    }
    // Windows may briefly hold handles on venv binaries after a process exits.
    let lastErr = null;
    for (let i = 0; i < 6; i++) {
      try {
        fs.rmSync(venvDir, { recursive: true, force: true });
        lastErr = null;
        break;
      } catch (e) {
        lastErr = e;
        await new Promise((r) => setTimeout(r, 250));
      }
    }
    if (lastErr) throw new Error(`Could not remove existing venv at ${venvDir}: ${lastErr.message}`);
  }
  return ensureChatVenv(root, { systemSitePackages });
}

/**
 * Resolve Python executable + env for the active chat policy (`mode`: `'venv' | 'global'`).
 * When `autoCreate` is true (default), `'venv'` mode creates `<workdir>/.venv` lazily.
 */
export async function resolvePythonRuntime(workdir, mode = 'venv', { autoCreate = true, extraEnv = null } = {}) {
  const normalizedMode = mode === 'global' ? 'global' : 'venv';
  if (normalizedMode === 'global') {
    const g = detectGlobalPython();
    return {
      mode: 'global',
      exe: g.executable,
      prefixArgs: [],
      venvDir: null,
      venvExists: false,
      created: false,
      env: buildPythonEnv({ mode: 'global', extraEnv }),
      globalPython: g
    };
  }

  const venvDir = getVenvDir(workdir);
  if (autoCreate) {
    const ensured = await ensureChatVenv(workdir);
    return {
      mode: 'venv',
      exe: ensured.pythonExe,
      prefixArgs: [],
      venvDir: ensured.venvDir,
      venvExists: true,
      created: ensured.created,
      env: buildPythonEnv({ mode: 'venv', venvDir: ensured.venvDir, extraEnv }),
      globalPython: ensured.globalPython
    };
  }

  const exists = isValidVenv(venvDir);
  return {
    mode: 'venv',
    exe: exists ? getVenvPython(venvDir) : null,
    prefixArgs: [],
    venvDir,
    venvExists: exists,
    created: false,
    env: exists ? buildPythonEnv({ mode: 'venv', venvDir, extraEnv }) : null,
    globalPython: null
  };
}

/** Inspect live metadata (version, prefixes, site-packages, package count) for a Python binary. */
export function inspectPythonExecutable(exe, env, cwd) {
  const code =
    'import sys,json,site\n' +
    'sp = site.getsitepackages() if hasattr(site, "getsitepackages") else []\n' +
    'try:\n' +
    '  import importlib.metadata as md\n' +
    '  pkg_count = sum(1 for _ in md.distributions())\n' +
    'except Exception:\n' +
    '  pkg_count = None\n' +
    'print(json.dumps({\n' +
    '  "executable": sys.executable,\n' +
    '  "version": sys.version.split()[0],\n' +
    '  "prefix": sys.prefix,\n' +
    '  "base_prefix": sys.base_prefix,\n' +
    '  "in_venv": sys.prefix != sys.base_prefix,\n' +
    '  "site_packages": sp,\n' +
    '  "package_count": pkg_count\n' +
    '}))\n';
  const r = spawnSync(exe, ['-c', code], {
    cwd: cwd && fs.existsSync(cwd) ? cwd : undefined,
    encoding: 'utf8',
    timeout: 10000,
    windowsHide: true,
    env
  });
  if (r.error || r.status !== 0) {
    return { error: (r.stderr || r.error?.message || `exit ${r.status}`).trim() };
  }
  const line = String(r.stdout || '').trim().split(/\r?\n/).pop() || '';
  try {
    return JSON.parse(line);
  } catch {
    return { error: `Unexpected output: ${line.slice(0, 200)}` };
  }
}

const PY_CMD_RE =
  /(?:^|[;&|(\r\n]\s*["']?(?:[^"'\s]*[\\/])?)(?:python3?|py|pip3?|pytest|uvicorn|flask|streamlit|ruff|black|mypy)(?:\.exe)?(?:\s|$|["'])/i;

/** True when a shell command appears to invoke Python or common Python CLI tooling. */
export function shellCommandUsesPython(command) {
  return PY_CMD_RE.test(String(command || ''));
}

/**
 * Prepare the environment variables for `shell__run_command` / `shell__start_command`
 * so Python executed through the shell honors the chat's `python_env_mode`:
 * - `'venv'`: activates `<chatWorkdir>/.venv` (lazily creating it when the command
 *   invokes Python tooling and it doesn't exist yet).
 * - `'global'`: strips any inherited `VIRTUAL_ENV`/`PYTHONHOME` so global Python runs.
 */
export async function prepareShellEnvForPython(command, { mode = 'venv', workdir } = {}) {
  const normalizedMode = mode === 'global' ? 'global' : 'venv';
  if (normalizedMode === 'global') {
    return {
      env: buildPythonEnv({ mode: 'global' }),
      mode: 'global',
      venvDir: null,
      created: false,
      activated: false,
      warning: null
    };
  }

  if (!workdir) {
    return { env: process.env, mode: 'venv', venvDir: null, created: false, activated: false, warning: null };
  }

  const venvDir = getVenvDir(workdir);
  if (isValidVenv(venvDir)) {
    return {
      env: buildPythonEnv({ mode: 'venv', venvDir }),
      mode: 'venv',
      venvDir,
      created: false,
      activated: true,
      warning: null
    };
  }

  if (shellCommandUsesPython(command)) {
    try {
      const ensured = await ensureChatVenv(workdir);
      return {
        env: buildPythonEnv({ mode: 'venv', venvDir: ensured.venvDir }),
        mode: 'venv',
        venvDir: ensured.venvDir,
        created: ensured.created,
        activated: true,
        warning: null
      };
    } catch (e) {
      return {
        env: process.env,
        mode: 'venv',
        venvDir: null,
        created: false,
        activated: false,
        warning: e.message
      };
    }
  }

  return { env: process.env, mode: 'venv', venvDir: null, created: false, activated: false, warning: null };
}
