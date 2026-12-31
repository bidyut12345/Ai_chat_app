/**
 * Zero-dependency Node.js named-pipe client for RiSriGPTRemoteDesktop Windows Service.
 * Connects to `\\.\pipe\RiSriGPT.RemoteDesktop` (overrideable via `RISRIGPT_REMOTE_PIPE`
 * for isolated automated tests). Fails fast when the service is not installed or stopped.
 */
import net from 'node:net';

const DEFAULT_PIPE = '\\\\.\\pipe\\RiSriGPT.RemoteDesktop';
const SERVICE_STATUS_CACHE_MS = 1000;

export function getServicePipePath() {
  const custom = String(process.env.RISRIGPT_REMOTE_PIPE || '').trim();
  return custom || DEFAULT_PIPE;
}

let socket = null;
let socketPipe = '';
let buf = '';
let nextId = 1;
const pending = new Map();
let connectingPromise = null;
let cachedStatus = null;
let cachedStatusAt = 0;
let cachedStatusPipe = '';

function rejectAll(err) {
  for (const [, entry] of pending) {
    clearTimeout(entry.timer);
    entry.reject(err);
  }
  pending.clear();
}

export function stopRemoteServiceClient() {
  const s = socket;
  socket = null;
  socketPipe = '';
  connectingPromise = null;
  buf = '';
  if (s) {
    try { s.destroy(); } catch {}
  }
  const err = new Error('Remote desktop service connection closed.');
  err.code = 'service_disconnected';
  rejectAll(err);
}

function connectPipe(timeoutMs = 1500) {
  const pipePath = getServicePipePath();
  if (socket && !socket.destroyed && socketPipe === pipePath) {
    return Promise.resolve(socket);
  }
  if (socket && socketPipe !== pipePath) {
    stopRemoteServiceClient();
  }
  if (connectingPromise) return connectingPromise;

  connectingPromise = new Promise((resolve, reject) => {
    const s = net.createConnection(pipePath);
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      connectingPromise = null;
      try { s.destroy(); } catch {}
      const err = new Error('Timed out connecting to RiSriGPT Remote Desktop Service.');
      err.code = 'service_timeout';
      reject(err);
    }, timeoutMs);
    timer.unref?.();

    s.once('connect', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      connectingPromise = null;
      socket = s;
      socketPipe = pipePath;
      buf = '';

      s.setEncoding('utf8');
      s.on('data', (chunk) => {
        buf += chunk;
        while (true) {
          const nl = buf.indexOf('\n');
          if (nl === -1) break;
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line) continue;
          let msg;
          try { msg = JSON.parse(line); } catch { continue; }
          const entry = pending.get(msg.id);
          if (!entry) continue;
          pending.delete(msg.id);
          clearTimeout(entry.timer);
          entry.resolve(msg);
        }
      });

      s.on('close', () => {
        if (socket === s) {
          socket = null;
          socketPipe = '';
          buf = '';
        }
        const err = new Error('RiSriGPT Remote Desktop Service closed the connection.');
        err.code = 'service_closed';
        rejectAll(err);
      });

      s.on('error', () => {
        // Handled by 'close'.
      });

      resolve(s);
    });

    s.once('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      connectingPromise = null;
      const out = new Error(err.message || 'Could not connect to RiSriGPT Remote Desktop Service.');
      out.code = err.code || 'service_unavailable';
      reject(out);
    });
  });

  return connectingPromise;
}

export async function sendServiceCommand(lineBody, timeoutMs = 15000) {
  const s = await connectPipe(Math.min(timeoutMs, 2000));
  const id = nextId++;
  const full = `${id}\t${lineBody}\n`;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      const err = new Error('Remote desktop service request timed out.');
      err.code = 'service_timeout';
      if (socket === s) stopRemoteServiceClient();
      reject(err);
    }, timeoutMs);
    timer.unref?.();
    pending.set(id, { resolve, reject, timer });
    try {
      s.write(full);
    } catch (err) {
      pending.delete(id);
      clearTimeout(timer);
      reject(err);
    }
  });
}

export async function probeRemoteService({ fresh = false } = {}) {
  const pipePath = getServicePipePath();
  const now = Date.now();
  if (!fresh && cachedStatus && cachedStatusPipe === pipePath && now - cachedStatusAt < SERVICE_STATUS_CACHE_MS) {
    return cachedStatus;
  }
  try {
    // Allow extra time on first lock-screen transition when the service cold-starts --agent.
    const res = await sendServiceCommand('status', 8000);
    cachedStatus = {
      installed: true,
      running: true,
      version: String(res.version || ''),
      rdpConnected: !!res.rdpConnected,
      rdpSessionId: Number(res.rdpSessionId ?? -1),
      consoleSessionId: Number(res.consoleSessionId ?? -1),
      consoleActive: !!res.consoleActive,
      desktop: String(res.desktop || ''),
      lockScreenAvailable: !!res.lockScreenAvailable,
      sasAvailable: !!res.sasAvailable,
      screens: Array.isArray(res.screens) ? res.screens : [],
      reason: String(res.reason || '')
    };
  } catch (err) {
    const missing = err.code === 'ENOENT' || err.code === 'service_unavailable';
    const denied = err.code === 'EACCES' || err.code === 'EPERM';
    cachedStatus = {
      installed: !missing,
      running: false,
      version: '',
      rdpConnected: false,
      rdpSessionId: -1,
      consoleSessionId: -1,
      consoleActive: false,
      desktop: '',
      lockScreenAvailable: false,
      sasAvailable: false,
      screens: [],
      reason: denied
        ? 'Access denied to RiSriGPT Remote Desktop Service pipe (check AllowedSid).'
        : missing
          ? 'RiSriGPT Remote Desktop Service is not installed or not running.'
          : (err.message || 'Remote desktop service unavailable.')
    };
  }
  cachedStatusAt = now;
  cachedStatusPipe = pipePath;
  return cachedStatus;
}
