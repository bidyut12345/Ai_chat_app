/**
 * Detached background launcher for the RiSriGPT server on Windows/POSIX.
 *
 * Opens `logs/server.log` directly with Node's shared-append file descriptor
 * (avoiding `cmd.exe >>` exclusive lock errors), spawns `node server/index.js`
 * directly with no wrapper shell, detaches it completely (`detached: true`,
 * `windowsHide: true`), records its PID in `logs/server.pid`, and exits.
 *
 * Usage: node scripts/launch-server.mjs [port]
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_DIR = path.resolve(__dirname, '..');
const LOGS_DIR = path.join(APP_DIR, 'logs');
const DATA_DIR = path.join(APP_DIR, 'data');

const rawPort = process.argv[2] || process.env.PORT || '3000';
const port = /^\d+$/.test(String(rawPort).trim()) ? String(rawPort).trim() : '3000';
const explicitDb = process.argv[3] ? path.resolve(process.argv[3]) : '';
const explicitLog = process.argv[4] ? path.resolve(process.argv[4]) : '';
const host = process.env.HOST || '0.0.0.0';
const logFile = explicitLog
  || (process.env.RISRIGPT_LOG_FILE ? path.resolve(process.env.RISRIGPT_LOG_FILE) : path.join(LOGS_DIR, 'server.log'));
const pidFile = path.join(LOGS_DIR, `server-${port}.pid`);

fs.mkdirSync(LOGS_DIR, { recursive: true });
fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(path.dirname(logFile), { recursive: true });
if (explicitDb) fs.mkdirSync(path.dirname(explicitDb), { recursive: true });

const logFd = fs.openSync(logFile, 'a');
try {
  fs.writeSync(
    logFd,
    `\n[${new Date().toISOString()}] [launcher] Starting RiSriGPT on ${host}:${port} (node ${process.version})...\n`
  );
} catch { /* ignore */ }

const env = {
  ...process.env,
  NODE_ENV: process.env.NODE_ENV || 'production',
  HOST: host,
  PORT: port,
  RISRIGPT_LOG_FILE: logFile,
  ...(explicitDb ? { DB_PATH: explicitDb } : {})
};

const child = spawn(process.execPath, [path.join(APP_DIR, 'server', 'index.js')], {
  cwd: APP_DIR,
  env,
  detached: true,
  windowsHide: true,
  stdio: ['ignore', logFd, logFd]
});

child.unref();

try {
  fs.writeFileSync(pidFile, `${child.pid}\n`, 'utf8');
  if (port === '3000') {
    fs.writeFileSync(path.join(LOGS_DIR, 'server.pid'), `${child.pid}\n`, 'utf8');
  }
} catch { /* ignore */ }

try {
  fs.closeSync(logFd);
} catch { /* ignore */ }

process.exit(0);
