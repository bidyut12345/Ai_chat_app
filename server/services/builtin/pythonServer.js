/**
 * Built-in MCP server: `python` (isolated per-chat venv or global Python).
 *
 * Every conversation carries `python_env_mode`:
 *   - `'venv'`   (default): runs in `<chat_workdir>/.venv` (created lazily)
 *   - `'global'`:           runs in the system / configured global Python
 *
 * Only the user changes `python_env_mode` in the chat settings. Mutating tools
 * are not marked read-only so `approval_mode = 'ask'` prompts before execution.
 */
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import {
  PolicyError,
  fileRoot,
  pythonEnvMode,
  resolveCwd,
  resolvePath,
  shellTimeoutMs
} from './policy.js';
import {
  detectGlobalPython,
  ensureChatVenv,
  getVenvDir,
  getVenvPython,
  inspectPythonExecutable,
  isValidVenv,
  resetChatVenv,
  resolvePythonRuntime
} from './pythonEnv.js';
import { killTree } from './shellServer.js';

const OUTPUT_CAP = 120000;
const activeChildren = new Set();

const str = (v) => (typeof v === 'string' ? v : '');

function tail(s, n) {
  return s.length > n ? `...[earlier output truncated]\n${s.slice(-n)}` : s;
}

function normalizeStringArray(raw, fieldName) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new PolicyError(`${fieldName} must be an array of strings.`);
  return raw.map((item) => {
    const s = String(item ?? '').trim();
    if (!s || /[\x00\r\n]/.test(s)) {
      throw new PolicyError(`Invalid entry in ${fieldName}.`);
    }
    return s;
  });
}

function normalizePackages(raw) {
  const pkgs = normalizeStringArray(raw, 'packages');
  for (const p of pkgs) {
    if (p.startsWith('-')) {
      throw new PolicyError(`Package specifier cannot start with "-": "${p}". Use the "requirements" parameter for requirements files.`);
    }
  }
  return pkgs;
}

function modeLabel(mode, venvDir) {
  return mode === 'global' ? 'global (system Python)' : `venv (${venvDir})`;
}

async function runPythonProcess(exe, args, { cwd, env, timeoutMs, maxBytes = OUTPUT_CAP, signal }) {
  if (signal?.aborted) {
    const err = new Error('cancelled');
    err.name = 'AbortError';
    throw err;
  }
  return await new Promise((resolve) => {
    const child = spawn(exe, args, { cwd, windowsHide: true, env });
    activeChildren.add(child);
    const outDec = new StringDecoder('utf8');
    const errDec = new StringDecoder('utf8');
    let stdout = '';
    let stderr = '';
    let stdoutTruncated = false;
    let stderrTruncated = false;
    let timedOut = false;
    let aborted = false;
    let settled = false;

    const onAbort = () => {
      aborted = true;
      killTree(child);
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
    }, timeoutMs);
    timer.unref?.();

    child.stdout.on('data', (d) => {
      stdout += outDec.write(d);
      if (stdout.length > maxBytes * 1.5) {
        stdoutTruncated = true;
        stdout = stdout.slice(-maxBytes);
      }
    });
    child.stderr.on('data', (d) => {
      stderr += errDec.write(d);
      if (stderr.length > maxBytes * 1.5) {
        stderrTruncated = true;
        stderr = stderr.slice(-maxBytes);
      }
    });

    const finish = (code, closeSignal, spawnError) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      activeChildren.delete(child);
      stdout += outDec.end();
      stderr += errDec.end();
      if (stdout.length > maxBytes) stdoutTruncated = true;
      if (stderr.length > maxBytes) stderrTruncated = true;
      resolve({
        code,
        signal: closeSignal,
        spawnError,
        timedOut,
        aborted,
        stdout,
        stderr,
        stdoutTruncated,
        stderrTruncated,
        maxBytes
      });
    };

    child.on('error', (e) => finish(null, null, e));
    child.on('close', (code, closeSignal) => finish(code, closeSignal, null));
  });
}

function formatRunResult(headerLines, res) {
  if (res.aborted) {
    const err = new Error('cancelled');
    err.name = 'AbortError';
    throw err;
  }
  const lines = [...headerLines];
  if (res.timedOut) {
    lines.push(`Timed out (timed_out: true)`);
  } else if (res.spawnError) {
    lines.push(`error: ${res.spawnError.message}`);
  } else {
    lines.push(`exit: ${res.code}${res.signal ? ` (signal ${res.signal})` : ''}`);
  }
  if (res.stdoutTruncated || res.stderrTruncated) {
    lines.push('[output truncated: exceeded max_output_bytes]');
  }
  if (res.stdout.trim()) lines.push(`--- stdout ---\n${tail(res.stdout.trimEnd(), res.maxBytes)}`);
  if (res.stderr.trim()) lines.push(`--- stderr ---\n${tail(res.stderr.trimEnd(), res.maxBytes)}`);
  if (!res.stdout.trim() && !res.stderr.trim()) lines.push('(no output)');
  return lines.join('\n');
}

export const pythonTools = [
  {
    name: 'env_info',
    readOnly: true,
    description:
      'Inspect the Python environment configured for this chat (per-chat `.venv` vs global system Python), including interpreter path, version, prefix, site-packages, and installed package count. Does not create the venv.',
    inputSchema: {
      type: 'object',
      properties: {}
    },
    async handler() {
      const mode = pythonEnvMode();
      const root = fileRoot();
      const venvDir = getVenvDir(root);
      const rt = await resolvePythonRuntime(root, mode, { autoCreate: false });
      const lines = [
        `mode: ${mode === 'global' ? 'global' : 'venv'}`,
        `workdir: ${root}`,
        `venv_path: ${venvDir}`,
        `venv_exists: ${isValidVenv(venvDir)}`
      ];
      if (mode === 'venv' && !rt.venvExists) {
        lines.push('status: per-chat .venv not created yet (created automatically on first run_python, run_python_file, or install_packages call)');
        try {
          const g = detectGlobalPython();
          lines.push(`base_python: ${g.executable} (${g.version})`);
        } catch (e) {
          lines.push(`base_python_error: ${e.message}`);
        }
        return lines.join('\n');
      }
      const info = inspectPythonExecutable(rt.exe, rt.env, fs.existsSync(root) ? root : undefined);
      if (info.error) {
        lines.push(`error: ${info.error}`);
        return lines.join('\n');
      }
      lines.push(
        `executable: ${info.executable}`,
        `version: ${info.version}`,
        `sys_prefix: ${info.prefix}`,
        `base_prefix: ${info.base_prefix}`,
        `in_venv: ${info.in_venv}`,
        `package_count: ${info.package_count ?? 'unknown'}`,
        `site_packages: ${Array.isArray(info.site_packages) ? info.site_packages.join(', ') : ''}`
      );
      return lines.join('\n');
    }
  },

  {
    name: 'run_python',
    destructive: true,
    description:
      'Execute Python code using this chat\'s configured Python environment (`venv` at `<workdir>/.venv` created automatically, or global Python if the user switched this chat to Global). Returns exit code, stdout, and stderr.',
    inputSchema: {
      type: 'object',
      properties: {
        code: { type: 'string', description: 'Python source code to execute.' },
        args: { type: 'array', items: { type: 'string' }, description: 'Optional CLI arguments passed as sys.argv[1:].' },
        cwd: { type: 'string', description: 'Working directory. Defaults to the chat folder.' },
        timeout_seconds: { type: 'number', description: 'Kill after this many seconds. Default uses the shell timeout setting.' },
        env: { type: 'object', additionalProperties: { type: 'string' }, description: 'Optional extra environment variables (cannot override VIRTUAL_ENV/PATH).' },
        max_output_bytes: { type: 'number', description: 'Maximum output bytes to capture before truncating. Default 120000.' }
      },
      required: ['code']
    },
    async handler(args, extra) {
      const code = str(args.code);
      if (!code.trim()) throw new PolicyError('code is required');
      const cliArgs = normalizeStringArray(args.args, 'args');
      const cwd = resolveCwd(args.cwd);
      const root = fileRoot();
      const mode = pythonEnvMode();
      const rt = await resolvePythonRuntime(root, mode, { autoCreate: true, extraEnv: args.env });
      const requested = Number(args.timeout_seconds);
      const timeoutMs = Number.isFinite(requested) && requested > 0 ? Math.min(requested, 3600) * 1000 : (shellTimeoutMs() || 120000);
      const maxBytes = Math.min(Math.max(Number(args.max_output_bytes) || OUTPUT_CAP, 1000), 5000000);

      const tempFile = path.join(os.tmpdir(), `risrigpt-py-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.py`);
      fs.writeFileSync(tempFile, code, 'utf8');
      try {
        const res = await runPythonProcess(rt.exe, [tempFile, ...cliArgs], { cwd, env: rt.env, timeoutMs, maxBytes, signal: extra?.signal });
        return formatRunResult(
          [
            `python_env: ${modeLabel(rt.mode, rt.venvDir)}${rt.created ? ' [created]' : ''}`,
            `executable: ${rt.exe}`,
            `cwd: ${cwd}`
          ],
          res
        );
      } finally {
        try { fs.unlinkSync(tempFile); } catch {}
      }
    }
  },

  {
    name: 'run_python_file',
    destructive: true,
    description:
      'Execute a `.py` file in this chat\'s configured Python environment (`<workdir>/.venv` by default, or global Python if switched to Global). Honors file access and shell folder policies.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Path to the Python script file (relative to chat folder or absolute).' },
        args: { type: 'array', items: { type: 'string' }, description: 'Optional CLI arguments passed to the script.' },
        cwd: { type: 'string', description: 'Working directory. Defaults to the chat folder.' },
        timeout_seconds: { type: 'number', description: 'Kill after this many seconds. Default uses the shell timeout setting.' },
        env: { type: 'object', additionalProperties: { type: 'string' }, description: 'Optional extra environment variables (cannot override VIRTUAL_ENV/PATH).' },
        max_output_bytes: { type: 'number', description: 'Maximum output bytes to capture before truncating. Default 120000.' }
      },
      required: ['path']
    },
    async handler(args, extra) {
      const scriptPath = resolvePath(args.path, { mustExist: true });
      if (!fs.statSync(scriptPath).isFile()) {
        throw new PolicyError(`Not a file: ${scriptPath}`);
      }
      const cliArgs = normalizeStringArray(args.args, 'args');
      const cwd = resolveCwd(args.cwd);
      const root = fileRoot();
      const mode = pythonEnvMode();
      const rt = await resolvePythonRuntime(root, mode, { autoCreate: true, extraEnv: args.env });
      const requested = Number(args.timeout_seconds);
      const timeoutMs = Number.isFinite(requested) && requested > 0 ? Math.min(requested, 3600) * 1000 : (shellTimeoutMs() || 120000);
      const maxBytes = Math.min(Math.max(Number(args.max_output_bytes) || OUTPUT_CAP, 1000), 5000000);

      const res = await runPythonProcess(rt.exe, [scriptPath, ...cliArgs], { cwd, env: rt.env, timeoutMs, maxBytes, signal: extra?.signal });
      return formatRunResult(
        [
          `python_env: ${modeLabel(rt.mode, rt.venvDir)}${rt.created ? ' [created]' : ''}`,
          `executable: ${rt.exe}`,
          `script: ${scriptPath}`,
          `cwd: ${cwd}`
        ],
        res
      );
    }
  },

  {
    name: 'install_packages',
    destructive: true,
    description:
      'Install Python packages with `pip` into this chat\'s active Python environment (`<workdir>/.venv` by default, or global Python if switched to Global).',
    inputSchema: {
      type: 'object',
      properties: {
        packages: { type: 'array', items: { type: 'string' }, description: 'Package specifiers (e.g. ["numpy", "pandas>=2.0"]).' },
        requirements: { type: 'string', description: 'Optional path to a requirements.txt file.' },
        upgrade: { type: 'boolean', description: 'Pass --upgrade to pip install.' },
        timeout_seconds: { type: 'number', description: 'Timeout in seconds. Default 300.' }
      }
    },
    async handler(args, extra) {
      const pkgs = normalizePackages(args.packages);
      const reqPath = str(args.requirements).trim() ? resolvePath(args.requirements, { mustExist: true }) : null;
      if (!pkgs.length && !reqPath) {
        throw new PolicyError('Provide at least one entry in "packages" or a "requirements" file path.');
      }
      const root = fileRoot();
      const mode = pythonEnvMode();
      const rt = await resolvePythonRuntime(root, mode, { autoCreate: true });
      const pipArgs = ['-m', 'pip', 'install'];
      if (args.upgrade) pipArgs.push('--upgrade');
      if (reqPath) pipArgs.push('-r', reqPath);
      pipArgs.push(...pkgs);

      const requested = Number(args.timeout_seconds);
      const timeoutMs = Number.isFinite(requested) && requested > 0 ? Math.min(requested, 3600) * 1000 : 300000;
      const res = await runPythonProcess(rt.exe, pipArgs, { cwd: root, env: rt.env, timeoutMs, signal: extra?.signal });
      return formatRunResult(
        [
          `python_env: ${modeLabel(rt.mode, rt.venvDir)}${rt.created ? ' [created]' : ''}`,
          `command: ${rt.exe} ${pipArgs.join(' ')}`
        ],
        res
      );
    }
  },

  {
    name: 'uninstall_packages',
    destructive: true,
    description:
      'Uninstall Python packages with `pip uninstall -y` from this chat\'s active Python environment (`<workdir>/.venv` or global Python).',
    inputSchema: {
      type: 'object',
      properties: {
        packages: { type: 'array', items: { type: 'string' }, description: 'Package names to uninstall.' },
        timeout_seconds: { type: 'number', description: 'Timeout in seconds. Default 120.' }
      },
      required: ['packages']
    },
    async handler(args, extra) {
      const pkgs = normalizePackages(args.packages);
      if (!pkgs.length) throw new PolicyError('Provide at least one package name to uninstall.');
      const root = fileRoot();
      const mode = pythonEnvMode();
      const rt = await resolvePythonRuntime(root, mode, { autoCreate: false });
      if (mode === 'venv' && !rt.venvExists) {
        return `python_env: ${modeLabel(mode, rt.venvDir)}\nNo packages to uninstall — the per-chat .venv has not been created yet.`;
      }
      const pipArgs = ['-m', 'pip', 'uninstall', '-y', ...pkgs];
      const requested = Number(args.timeout_seconds);
      const timeoutMs = Number.isFinite(requested) && requested > 0 ? Math.min(requested, 3600) * 1000 : 120000;
      const res = await runPythonProcess(rt.exe, pipArgs, { cwd: root, env: rt.env, timeoutMs, signal: extra?.signal });
      return formatRunResult(
        [
          `python_env: ${modeLabel(rt.mode, rt.venvDir)}`,
          `command: ${rt.exe} ${pipArgs.join(' ')}`
        ],
        res
      );
    }
  },

  {
    name: 'list_packages',
    readOnly: true,
    description:
      'List installed Python packages in this chat\'s active environment (`<workdir>/.venv` or global Python). Does not create the venv.',
    inputSchema: {
      type: 'object',
      properties: {
        freeze: { type: 'boolean', description: 'Return requirements.txt-style `name==version` lines. Default false.' }
      }
    },
    async handler(args, extra) {
      const root = fileRoot();
      const mode = pythonEnvMode();
      const rt = await resolvePythonRuntime(root, mode, { autoCreate: false });
      if (mode === 'venv' && !rt.venvExists) {
        return `python_env: ${modeLabel(mode, rt.venvDir)}\nstatus: per-chat .venv not created yet (no packages installed).`;
      }
      const pipArgs = args.freeze ? ['-m', 'pip', 'freeze'] : ['-m', 'pip', 'list', '--format=columns'];
      const res = await runPythonProcess(rt.exe, pipArgs, { cwd: root, env: rt.env, timeoutMs: 60000, signal: extra?.signal });
      return formatRunResult([`python_env: ${modeLabel(rt.mode, rt.venvDir)}`], res);
    }
  },

  {
    name: 'create_venv',
    destructive: true,
    description:
      'Create (or reuse) this chat\'s isolated virtual environment at `<workdir>/.venv`. Optionally install initial packages. Refused when this chat is set to Global Python mode.',
    inputSchema: {
      type: 'object',
      properties: {
        system_site_packages: { type: 'boolean', description: 'Allow the venv to see global site-packages. Default false.' },
        packages: { type: 'array', items: { type: 'string' }, description: 'Optional packages to install right after creating the venv.' }
      }
    },
    async handler(args, extra) {
      const mode = pythonEnvMode();
      if (mode === 'global') {
        throw new PolicyError(
          'This chat is set to Global Python mode. Ask the user to switch Python mode to "Env" in chat settings to create a per-chat .venv.'
        );
      }
      const root = fileRoot();
      const ensured = await ensureChatVenv(root, { systemSitePackages: !!args.system_site_packages });
      const lines = [
        `python_env: ${modeLabel('venv', ensured.venvDir)}`,
        `status: ${ensured.created ? 'created' : 'already exists'}`,
        `executable: ${ensured.pythonExe}`
      ];
      const pkgs = normalizePackages(args.packages);
      if (pkgs.length) {
        const rt = await resolvePythonRuntime(root, 'venv', { autoCreate: false });
        const pipArgs = ['-m', 'pip', 'install', ...pkgs];
        const res = await runPythonProcess(rt.exe, pipArgs, { cwd: root, env: rt.env, timeoutMs: 300000, signal: extra?.signal });
        lines.push('', formatRunResult([`command: ${rt.exe} ${pipArgs.join(' ')}`], res));
      }
      return lines.join('\n');
    }
  },

  {
    name: 'reset_venv',
    destructive: true,
    description:
      'Delete and recreate this chat\'s isolated virtual environment (`<workdir>/.venv`) from scratch. Refused when this chat is set to Global Python mode.',
    inputSchema: {
      type: 'object',
      properties: {
        system_site_packages: { type: 'boolean', description: 'Allow the recreated venv to see global site-packages. Default false.' }
      }
    },
    async handler(args) {
      const mode = pythonEnvMode();
      if (mode === 'global') {
        throw new PolicyError(
          'This chat is set to Global Python mode. Ask the user to switch Python mode to "Env" in chat settings to reset a per-chat .venv.'
        );
      }
      const root = fileRoot();
      const ensured = await resetChatVenv(root, { systemSitePackages: !!args.system_site_packages });
      return [
        `python_env: ${modeLabel('venv', ensured.venvDir)}`,
        'status: reset and recreated',
        `executable: ${getVenvPython(ensured.venvDir)}`
      ].join('\n');
    }
  }
];

/** Kill any active foreground Python processes (called on server shutdown). */
export function stopAllPythonProcesses() {
  for (const child of activeChildren) {
    killTree(child);
  }
  activeChildren.clear();
}
