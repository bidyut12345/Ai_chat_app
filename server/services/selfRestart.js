/**
 * Self-restart coordinator for the RiSriGPT Node.js server.
 *
 * When triggered (admin-only `POST /api/settings/restart-self`), checks for
 * in-flight chat runs and background tasks, spawns a tiny detached Node waiter
 * helper that waits for this PID to exit so the TCP port is cleanly released,
 * and then launches the replacement process with the same binary, arguments,
 * working directory, environment, and (on Windows) elevation / desktop session.
 *
 * Set `RISRIGPT_RESTART_EXIT_CODE=<0..255>` when running under an external
 * supervisor (systemd, NSSM, pm2, custom loop) to skip spawning the helper
 * and let the supervisor restart the process instead.
 */
import crypto from 'node:crypto';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { activeRuns } from './runManager.js';
import { backgroundTasks } from './backgroundTasks.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..', '..');

export const BOOT_ID = crypto.randomUUID();
export const STARTED_AT = new Date().toISOString();

let restarting = false;
let shutdownHandler = null;
let scheduledShutdownTimer = null;

/** Register the graceful shutdown callback owned by `server/index.js`. */
export function registerShutdownHandler(fn) {
  shutdownHandler = typeof fn === 'function' ? fn : null;
}

export function isRestarting() {
  return restarting;
}

/** Health metadata identifying this specific server boot instance. */
export function serverBootInfo() {
  return {
    pid: process.pid,
    boot_id: BOOT_ID,
    started_at: STARTED_AT,
    restarting,
    restarted_from: process.env.RISRIGPT_RESTARTED_FROM ? Number(process.env.RISRIGPT_RESTARTED_FROM) : null,
    restart_count: Number(process.env.RISRIGPT_RESTART_COUNT) || 0
  };
}

/** Resolve the log file used by the detached replacement process (if any). */
function resolveLogFile(explicit) {
  if (explicit) return path.resolve(explicit);
  if (process.env.RISRIGPT_LOG_FILE) return path.resolve(process.env.RISRIGPT_LOG_FILE);
  if (process.env.NODE_ENV === 'production') {
    return path.join(ROOT_DIR, 'logs', 'server.log');
  }
  return null;
}

/** Parse optional external-supervisor exit code mode. */
function resolveSupervisorExitCode(explicit) {
  const raw = explicit ?? process.env.RISRIGPT_RESTART_EXIT_CODE;
  if (raw === undefined || raw === null || String(raw).trim() === '') return null;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0 || n > 255) return null;
  return n;
}

// Inline CommonJS script run in the detached waiter process. Reads its small
// JSON spec from `RISRIGPT_RESTART_SPEC`, waits for `parentPid` to exit, and
// spawns the replacement server directly inheriting `process.env`.
const WAITER_SCRIPT = `'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
let spec;
try { spec = JSON.parse(process.env.RISRIGPT_RESTART_SPEC || '{}'); } catch { process.exit(1); }
delete process.env.RISRIGPT_RESTART_SPEC;
const parentPid = Number(spec.parentPid) || 0;
const deadline = Date.now() + (Number(spec.waitTimeoutMs) || 15000);
const graceMs = Number(spec.graceMs) || 250;
function isAlive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; }
  catch (e) { return !!(e && e.code === 'EPERM'); }
}
function startReplacement() {
  let stdio = 'ignore';
  let logFd = null;
  if (spec.logFile) {
    try {
      fs.mkdirSync(path.dirname(spec.logFile), { recursive: true });
      logFd = fs.openSync(spec.logFile, 'a');
      try {
        fs.writeSync(logFd, '\\n[' + new Date().toISOString() + '] [restart] Starting replacement server (previous PID ' + parentPid + ')\\n');
      } catch {}
      stdio = ['ignore', logFd, logFd];
    } catch {
      stdio = 'ignore';
    }
  }
  const env = {
    ...process.env,
    RISRIGPT_RESTARTED_FROM: String(parentPid),
    RISRIGPT_RESTART_COUNT: String(Number(spec.restartCount) || 1)
  };
  delete env.RISRIGPT_RESTART_SPEC;
  try {
    const child = spawn(spec.execPath, [...(spec.execArgv || []), ...(spec.argv || [])], {
      cwd: spec.cwd || undefined,
      env,
      detached: true,
      windowsHide: true,
      stdio
    });
    child.unref();
  } catch (err) {
    if (logFd != null) {
      try { fs.writeSync(logFd, '[' + new Date().toISOString() + '] [restart] Failed to spawn replacement: ' + (err && err.message || err) + '\\n'); } catch {}
    }
  } finally {
    if (logFd != null) { try { fs.closeSync(logFd); } catch {} }
  }
  process.exit(0);
}
function poll() {
  if (!isAlive(parentPid) || Date.now() >= deadline) {
    setTimeout(startReplacement, graceMs);
    return;
  }
  setTimeout(poll, 100);
}
poll();
`;

function spawnWaiter(spec) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let helper;
    try {
      helper = spawn(process.execPath, ['-e', WAITER_SCRIPT], {
        cwd: spec.cwd,
        env: {
          ...process.env,
          RISRIGPT_RESTART_SPEC: JSON.stringify(spec)
        },
        detached: true,
        windowsHide: true,
        stdio: 'ignore'
      });
    } catch (err) {
      return reject(err);
    }
    helper.once('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
    helper.once('spawn', () => {
      if (settled) return;
      settled = true;
      helper.unref();
      resolve(helper.pid || null);
    });
  });
}

/**
 * Prepare a self-restart: verify active work (unless `force`), mark the server
 * as restarting, and spawn the detached replacement waiter (unless external
 * supervisor exit-code mode is configured). Does not exit yet so the caller can
 * finish writing the HTTP 200 response first, then call `triggerSelfRestart()`.
 */
export async function prepareSelfRestart({ force = false, logFile = null, exitCode = null } = {}) {
  if (restarting) {
    return { already_restarting: true, ...serverBootInfo() };
  }

  const runs = activeRuns();
  const runningTasks = backgroundTasks.runningCount();
  if (!force && (runs.length > 0 || runningTasks > 0)) {
    return {
      conflict: true,
      active_runs: runs.length,
      active_tasks: runningTasks
    };
  }

  const supervisorExitCode = resolveSupervisorExitCode(exitCode);
  restarting = true;

  if (supervisorExitCode !== null) {
    return {
      ok: true,
      mode: 'supervisor',
      exitCode: supervisorExitCode,
      ...serverBootInfo()
    };
  }

  const execArgv = process.execArgv.filter(
    (a) => a !== '--watch' && !a.startsWith('--watch=') && !a.startsWith('--watch-path')
  );
  const spec = {
    parentPid: process.pid,
    execPath: process.execPath,
    execArgv,
    argv: process.argv.slice(1),
    cwd: process.cwd(),
    logFile: resolveLogFile(logFile),
    waitTimeoutMs: 15000,
    graceMs: 250,
    restartCount: (Number(process.env.RISRIGPT_RESTART_COUNT) || 0) + 1
  };

  try {
    const helperPid = await spawnWaiter(spec);
    return {
      ok: true,
      mode: 'self',
      exitCode: 0,
      helper_pid: helperPid,
      log_file: spec.logFile,
      ...serverBootInfo()
    };
  } catch (err) {
    restarting = false;
    throw err;
  }
}

/**
 * Initiate graceful shutdown so the spawned waiter (or supervisor) starts the
 * new instance. Safe to call multiple times; runs once.
 */
export function triggerSelfRestart({ exitCode = 0, delayMs = 150 } = {}) {
  if (scheduledShutdownTimer) return;
  const run = () => {
    scheduledShutdownTimer = null;
    if (shutdownHandler) {
      Promise.resolve(shutdownHandler('SELF_RESTART', { exitCode, reason: 'restart' })).catch(() => {
        process.exit(exitCode);
      });
    } else {
      process.exit(exitCode);
    }
  };
  if (delayMs > 0) {
    scheduledShutdownTimer = setTimeout(run, delayMs);
    scheduledShutdownTimer.unref?.();
  } else {
    run();
  }
}
