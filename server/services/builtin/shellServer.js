/**
 * Built-in MCP server: `shell` (run shell commands).
 *
 * Foreground commands run to completion with a timeout; long-running ones can
 * be started in the background and polled. Nothing here is read-only, so with
 * approval mode 'ask' every call pauses until the user allows it.
 */
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { resolveCwd, shellCwd, shellTimeoutMs, pythonEnvMode, PolicyError } from './policy.js';
import { prepareShellEnvForPython, shellCommandUsesPython } from './pythonEnv.js';

const OUTPUT_CAP = 120000;
const JOB_BUFFER = 200000;

const IS_WINDOWS = process.platform === 'win32';

const jobs = new Map(); // id -> { id, command, cwd, child, output, startedAt, exited, exitCode, signal }

function pickShell(kind) {
  const k = String(kind || 'auto').toLowerCase();
  if (k === 'powershell' || k === 'pwsh') return { exe: k === 'pwsh' ? 'pwsh' : 'powershell', isPowerShell: true, args: [] };
  if (k === 'cmd') return { exe: 'cmd.exe', isPowerShell: false, args: ['/d', '/s', '/c'] };
  if (k === 'sh' || k === 'bash') return { exe: k, isPowerShell: false, args: ['-c'] };
  if (IS_WINDOWS) return { exe: 'cmd.exe', isPowerShell: false, args: ['/d', '/s', '/c'] };
  return { exe: '/bin/sh', isPowerShell: false, args: ['-c'] };
}

function makePowerShellArgs(command) {
  const tempFile = path.join(os.tmpdir(), `rirsigpt-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.ps1`);
  const needsUtf8 = !/^\s*(?:#requires\b|param\s*\()/i.test(command);
  const body = needsUtf8
    ? '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; $OutputEncoding = [System.Text.Encoding]::UTF8;\r\n' + command
    : command;
  fs.writeFileSync(tempFile, '\uFEFF' + body, 'utf8');
  return {
    tempFile,
    args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', tempFile]
  };
}

function appendOutput(job, chunk) {
  if (!chunk) return;
  job.output += chunk.toString('utf8');
  if (job.output.length > JOB_BUFFER) job.output = job.output.slice(-JOB_BUFFER);
}

function tail(s, n) {
  return s.length > n ? `...[earlier output truncated]\n${s.slice(-n)}` : s;
}

function clipHeadTail(s, n) {
  if (s.length <= n) return s;
  const headLen = Math.floor(n * 0.2);
  const tailLen = n - headLen;
  const omitted = s.length - n;
  return `${s.slice(0, headLen)}\n...[${omitted} chars omitted]...\n${s.slice(-tailLen)}`;
}

function jobSummary(job) {
  const state = job.exited ? `exited (code ${job.exitCode}${job.signal ? `, signal ${job.signal}` : ''})` : 'running';
  return `${job.id}  ${state}  cwd=${job.cwd}\n  $ ${job.command}`;
}

const str = (v) => (typeof v === 'string' ? v : '');

export const shellTools = [
  {
    name: 'run_command',
    destructive: true,
    description:
      'Run a shell command and wait for it to finish. Returns the exit code plus stdout and stderr. Use interpreter="powershell" to execute PowerShell scripts safely without cmd quoting. Default timeout uses the shell timeout setting (120s).',
    inputSchema: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'Command line to execute.' },
        cwd: { type: 'string', description: 'Working directory. Defaults to the configured shell folder.' },
        timeout_seconds: { type: 'number', description: 'Kill the command after this many seconds. Default uses the shell timeout setting (120s).' },
        shell: { type: 'string', enum: ['auto', 'cmd', 'powershell', 'pwsh', 'sh', 'bash'], description: 'Interpreter to use. Default auto.' },
        interpreter: { type: 'string', enum: ['auto', 'cmd', 'powershell', 'pwsh', 'sh', 'bash'], description: 'Interpreter to use (alias for shell).' },
        max_output_bytes: { type: 'number', description: 'Maximum output bytes to capture before truncating. Default 120000.' }
      },
      required: ['command']
    },
    async handler(args, extra) {
      const command = str(args.command).trim();
      if (!command) throw new PolicyError('command is required');
      const signal = extra?.signal;
      if (signal?.aborted) {
        const err = new Error('cancelled');
        err.name = 'AbortError';
        throw err;
      }
      const cwd = resolveCwd(args.cwd);
      const requested = Number(args.timeout_seconds);
      const defaultTimeout = shellTimeoutMs() || 120000;
      const timeout = Number.isFinite(requested) && requested > 0 ? Math.min(requested, 3600) * 1000 : defaultTimeout;
      const maxBytes = Math.min(Math.max(Number(args.max_output_bytes) || OUTPUT_CAP, 1000), 5000000);

      const targetShell = args.interpreter || args.shell || 'auto';
      const shellInfo = pickShell(targetShell);

      let tempFile = null;
      const exe = shellInfo.exe;
      let shellArgs = shellInfo.args;

      if (shellInfo.isPowerShell) {
        const ps = makePowerShellArgs(command);
        tempFile = ps.tempFile;
        shellArgs = ps.args;
      }

      const pyEnv = await prepareShellEnvForPython(command, { mode: pythonEnvMode(), workdir: shellCwd() });
      if (signal?.aborted) {
        if (tempFile) { try { fs.unlinkSync(tempFile); } catch {} }
        const err = new Error('cancelled');
        err.name = 'AbortError';
        throw err;
      }

      const isCmd = IS_WINDOWS && exe === 'cmd.exe';
      const spawnArgs = shellInfo.isPowerShell
        ? shellArgs
        : [...shellArgs, isCmd ? `"${command}"` : command];

      return await new Promise((resolve, reject) => {
        const child = spawn(exe, spawnArgs, {
          cwd,
          windowsHide: true,
          ...(isCmd ? { windowsVerbatimArguments: true } : {}),
          env: pyEnv.env
        });
        const outDec = new StringDecoder('utf8');
        const errDec = new StringDecoder('utf8');
        let stdoutHead = '';
        let stdoutTail = '';
        let stdoutTruncated = false;
        let stderrHead = '';
        let stderrTail = '';
        let stderrTruncated = false;
        const headCap = Math.max(500, Math.floor(maxBytes * 0.25));
        const tailCap = Math.max(500, maxBytes - headCap);
        let timedOut = false;
        let aborted = false;
        let settled = false;

        const pushChunk = (kind, chunk) => {
          if (!chunk) return;
          if (kind === 'out') {
            if (!stdoutTruncated) {
              stdoutTail += chunk;
              if (stdoutTail.length > maxBytes) {
                stdoutTruncated = true;
                stdoutHead = stdoutTail.slice(0, headCap);
                stdoutTail = stdoutTail.slice(-tailCap);
              }
            } else {
              stdoutTail += chunk;
              if (stdoutTail.length > tailCap * 1.5) stdoutTail = stdoutTail.slice(-tailCap);
            }
          } else {
            if (!stderrTruncated) {
              stderrTail += chunk;
              if (stderrTail.length > maxBytes) {
                stderrTruncated = true;
                stderrHead = stderrTail.slice(0, headCap);
                stderrTail = stderrTail.slice(-tailCap);
              }
            } else {
              stderrTail += chunk;
              if (stderrTail.length > tailCap * 1.5) stderrTail = stderrTail.slice(-tailCap);
            }
          }
        };

        const renderBuf = (kind) => {
          const trunc = kind === 'out' ? stdoutTruncated : stderrTruncated;
          const head = kind === 'out' ? stdoutHead : stderrHead;
          const t = kind === 'out' ? stdoutTail : stderrTail;
          if (!trunc) return t.trimEnd();
          const keptTail = t.length > tailCap ? t.slice(-tailCap) : t;
          return `${head}\n...[output truncated: exceeded max_output_bytes]...\n${keptTail}`.trimEnd();
        };

        const onAbort = () => {
          aborted = true;
          killTree(child);
        };
        signal?.addEventListener('abort', onAbort, { once: true });

        const timer = setTimeout(() => {
          timedOut = true;
          killTree(child);
        }, timeout);

        child.stdout.on('data', (d) => pushChunk('out', outDec.write(d)));
        child.stderr.on('data', (d) => pushChunk('err', errDec.write(d)));

        const finish = (code, closeSignal, spawnError) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
          pushChunk('out', outDec.end());
          pushChunk('err', errDec.end());
          if (tempFile) {
            try { fs.unlinkSync(tempFile); } catch {}
          }

          if (aborted) {
            const err = new Error('cancelled');
            err.name = 'AbortError';
            return reject(err);
          }

          const outText = renderBuf('out');
          const errText = renderBuf('err');

          if (timedOut) {
            return resolve({
              ok: false,
              timed_out: true,
              exit_code: null,
              timeout_seconds: Math.round(timeout / 1000),
              stdout: outText,
              stderr: errText
            });
          }

          if (!spawnError && code === 0 && !errText.trim() && outText.trim() === command.trim()) {
            return resolve({
              ok: false,
              error: 'command_not_executed',
              hint: 'use interpreter=powershell or -File',
              stdout: outText.trim()
            });
          }

          const parts = [
            `$ ${command}`,
            `cwd: ${cwd}`,
            `shell: ${exe}`,
            spawnError ? `error: ${spawnError.message}` : `exit: ${code}${closeSignal ? ` (signal ${closeSignal})` : ''}`
          ];
          if (pyEnv.venvDir && shellCommandUsesPython(command)) {
            parts.push(`python_env: venv (${pyEnv.venvDir})${pyEnv.created ? ' [created]' : ''}`);
          } else if (pyEnv.mode === 'global' && shellCommandUsesPython(command)) {
            parts.push('python_env: global');
          }
          if (pyEnv.warning && shellCommandUsesPython(command)) {
            parts.push(`python_env_warning: ${pyEnv.warning}`);
          }
          if (stdoutTruncated || stderrTruncated) parts.push('[output truncated: exceeded max_output_bytes]');
          if (outText.trim()) parts.push(`--- stdout ---\n${outText}`);
          if (errText.trim()) parts.push(`--- stderr ---\n${errText}`);
          if (!outText.trim() && !errText.trim()) parts.push('(no output)');
          resolve(parts.join('\n'));
        };

        child.on('error', (e) => finish(null, null, e));
        child.on('close', (code, closeSignal) => finish(code, closeSignal, null));
      });
    }
  },

  {
    name: 'start_command',
    destructive: true,
    description: 'Start a long-running command in the background and return a job id straight away. Poll it with job_output and stop it with kill_process. Use for dev servers, watchers and builds.',
    inputSchema: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'Command line to run in the background.' },
        cwd: { type: 'string', description: 'Working directory. Defaults to the configured shell folder.' },
        shell: { type: 'string', enum: ['auto', 'cmd', 'powershell', 'pwsh', 'sh', 'bash'] }
      },
      required: ['command']
    },
    async handler(args) {
      const command = str(args.command).trim();
      if (!command) throw new PolicyError('command is required');
      const cwd = resolveCwd(args.cwd);
      const shellInfo = pickShell(args.shell);
      const exe = shellInfo.exe;
      let tempFile = null;
      let spawnArgs;
      const isCmd = IS_WINDOWS && exe === 'cmd.exe';
      if (shellInfo.isPowerShell) {
        const ps = makePowerShellArgs(command);
        tempFile = ps.tempFile;
        spawnArgs = ps.args;
      } else {
        spawnArgs = [...shellInfo.args, isCmd ? `"${command}"` : command];
      }
      const pyEnv = await prepareShellEnvForPython(command, { mode: pythonEnvMode(), workdir: shellCwd() });
      const id = crypto.randomBytes(4).toString('hex');
      const child = spawn(exe, spawnArgs, {
        cwd,
        windowsHide: true,
        ...(isCmd ? { windowsVerbatimArguments: true } : {}),
        env: pyEnv.env
      });

      const job = { id, command, cwd, child, output: '', startedAt: Date.now(), exited: false, exitCode: null, signal: null };
      const cleanupTemp = () => {
        if (tempFile) { try { fs.unlinkSync(tempFile); } catch {} tempFile = null; }
      };
      jobs.set(id, job);
      child.stdout.on('data', (d) => appendOutput(job, d));
      child.stderr.on('data', (d) => appendOutput(job, d));
      child.on('error', (e) => {
        cleanupTemp();
        job.exited = true;
        job.output += `\n[spawn error] ${e.message}`;
      });
      child.on('close', (code, signal) => {
        cleanupTemp();
        job.exited = true;
        job.exitCode = code;
        job.signal = signal;
        pruneJobs();
      });

      return `Started background job ${id}\n$ ${command}\ncwd: ${cwd}\nUse job_output with job_id "${id}" to read its output.`;
    }
  },

  {
    name: 'job_output',
    readOnly: true,
    description: 'Read the output captured so far from a background job started with start_command.',
    inputSchema: {
      type: 'object',
      properties: {
        job_id: { type: 'string', description: 'Job id returned by start_command.' },
        tail_lines: { type: 'number', description: 'Return only the last N lines. Default all (capped).' }
      },
      required: ['job_id']
    },
    async handler(args) {
      const job = jobs.get(str(args.job_id));
      if (!job) throw new PolicyError(`No such job. Running/recent jobs: ${[...jobs.keys()].join(', ') || 'none'}`);
      let out = job.output.trimEnd() || '(no output yet)';
      const n = Number(args.tail_lines);
      if (Number.isFinite(n) && n > 0) out = out.split(/\r?\n/).slice(-n).join('\n');
      const state = job.exited ? `exited (code ${job.exitCode}${job.signal ? `, signal ${job.signal}` : ''})` : `running for ${Math.round((Date.now() - job.startedAt) / 1000)}s`;
      return `${job.id} - ${state}\n$ ${job.command}\n--- output ---\n${clipHeadTail(out, OUTPUT_CAP)}`;
    }
  },

  {
    name: 'list_jobs',
    readOnly: true,
    description: 'List background jobs started with start_command and whether they are still running.',
    inputSchema: { type: 'object', properties: {} },
    async handler() {
      if (!jobs.size) return 'No background jobs.';
      return `${jobs.size} job(s):\n${[...jobs.values()].map(jobSummary).join('\n')}`;
    }
  },

  {
    name: 'kill_process',
    destructive: true,
    description: 'Stop a background job started with start_command.',
    inputSchema: {
      type: 'object',
      properties: { job_id: { type: 'string', description: 'Job id to stop.' } },
      required: ['job_id']
    },
    async handler(args) {
      const job = jobs.get(str(args.job_id));
      if (!job) throw new PolicyError(`No such job. Known jobs: ${[...jobs.keys()].join(', ') || 'none'}`);
      if (job.exited) return `Job ${job.id} had already exited (code ${job.exitCode}).`;
      killTree(job.child);
      return `Stopped job ${job.id} ($ ${job.command})`;
    }
  },

  {
    name: 'list_processes',
    readOnly: true,
    description: 'List the operating system processes visible to the app, to help identify what is running or holding a port.',
    inputSchema: {
      type: 'object',
      properties: { filter: { type: 'string', description: 'Only show processes whose name or command contains this text.' } }
    },
    async handler(args) {
      const psCmd = 'Get-CimInstance Win32_Process | Select-Object ProcessId,Name,CommandLine | ConvertTo-Csv -NoTypeInformation';
      const [exe, exeArgs] = IS_WINDOWS
        ? ['powershell', ['-NoProfile', '-NonInteractive', '-Command', psCmd]]
        : ['/bin/sh', ['-c', 'ps -eo pid,comm,args']];
      const r = spawnSync(exe, exeArgs, { encoding: 'utf8', timeout: 20000, windowsHide: true });
      if (r.error) throw new PolicyError(`Could not list processes: ${r.error.message}`);
      const f = str(args.filter).toLowerCase();
      const lines = (r.stdout || '').split(/\r?\n/).filter(Boolean);
      const kept = f ? lines.filter((l) => l.toLowerCase().includes(f)) : lines;
      return `Processes${f ? ` matching "${args.filter}"` : ''}:\n${tail(kept.join('\n'), OUTPUT_CAP) || '(none)'}`;
    }
  }
];

export function killTree(child) {
  if (!child || child.pid == null) return;
  try {
    if (IS_WINDOWS) {
      spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
    } else {
      child.kill('SIGKILL');
    }
  } catch {
    try {
      child.kill();
    } catch {
      /* already gone */
    }
  }
}

function pruneJobs() {
  const finished = [...jobs.values()].filter((j) => j.exited);
  if (finished.length <= 20) return;
  for (const j of finished.sort((a, b) => a.startedAt - b.startedAt).slice(0, finished.length - 20)) {
    jobs.delete(j.id);
  }
}

/** Kill every background job (called on shutdown). */
export function stopAllJobs() {
  for (const job of jobs.values()) if (!job.exited) killTree(job.child);
}
