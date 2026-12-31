import express from 'express';
import cors from 'cors';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { initDb, ensureBuiltinServers, db, DB_PATH } from './db.js';
import settingsRouter from './routes/settings.js';
import promptsRouter from './routes/prompts.js';
import conversationsRouter from './routes/conversations.js';
import { fsRouter, conversationFsRouter } from './routes/files.js';
import youtubeRouter from './routes/youtube.js';
import chatRouter from './routes/chat.js';
import mcpRouter from './routes/mcp.js';
import approvalsRouter from './routes/approvals.js';
import questionsRouter from './routes/questions.js';
import eventsRouter from './routes/events.js';
import tasksRouter from './routes/tasks.js';
import memoriesRouter from './routes/memories.js';
import ideRouter from './routes/ide.js';
import remoteRouter from './routes/remote.js';
import authRouter from './routes/auth.js';
import { attachUser, requireAuth, requireAdmin } from './services/auth.js';
import { connectAll, stopAll } from './services/mcpManager.js';
import { BUILTIN_SERVERS } from './services/builtin/index.js';
import { denyAll } from './services/approvals.js';
import { stopSystemMetrics } from './services/systemMetrics.js';
import { stopRemoteWorker } from './services/remoteDesktop.js';
import { registerShutdownHandler, serverBootInfo } from './services/selfRestart.js';

import os from 'node:os';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '127.0.0.1';

/** Real LAN addresses of this machine, for the startup banner. */
function lanAddresses() {
  return Object.entries(os.networkInterfaces())
    .flatMap(([name, list]) => (list || [])
      .filter((i) => i.family === 'IPv4' && !i.internal)
      .map((i) => i.address));
}

initDb();
ensureBuiltinServers(Object.entries(BUILTIN_SERVERS).map(([key, def]) => ({ name: key, key })));

const app = express();
app.use(cors());
app.use(express.json({ limit: '256mb' }));

// Lightweight zero-dependency gzip compression for JSON responses (> 1 KB)
// so large transcripts and sidebar lists transfer 5-8x faster.
// Skips SSE streams, binary assets, and range requests.
app.use((req, res, next) => {
  const accept = String(req.headers['accept-encoding'] || '');
  if (!/\bgzip\b/i.test(accept) || req.method === 'HEAD' || req.headers.range) return next();
  const origJson = res.json.bind(res);
  res.json = (body) => {
    const str = JSON.stringify(body);
    if (!str || str.length < 1024 || res.headersSent) return origJson(body);
    try {
      const gz = zlib.gzipSync(str, { level: 4 });
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Content-Encoding', 'gzip');
      res.setHeader('Vary', 'Accept-Encoding');
      res.setHeader('Content-Length', gz.length);
      return res.end(gz);
    } catch {
      return origJson(body);
    }
  };
  next();
});

app.use(express.static(path.join(__dirname, '..', 'public'), {
  setHeaders(res, filePath) {
    if (/\.(js|css)$/i.test(filePath)) {
      res.setHeader('Cache-Control', 'no-cache');
    }
  }
}));

app.get('/api/health', (req, res) => res.json({
  ok: true,
  db: DB_PATH,
  uptime: process.uptime(),
  ...serverBootInfo()
}));
// Auth: attachUser populates req.user from the cookie on every /api request;
// authRouter (status/register/login) is public; everything after requireAuth.
app.use('/api', attachUser);
app.use('/api/auth', authRouter);
// Everything below requires a valid session.
app.use('/api', requireAuth);
app.use('/api/settings', settingsRouter);
app.use('/api/prompts', promptsRouter);
app.use('/api/conversations', conversationsRouter);
app.use('/api/conversations/:id(\\d+)/fs', conversationFsRouter);
app.use('/api/conversations/:id(\\d+)/youtube', requireAdmin, youtubeRouter);
// Server-wide disk browsing/creation can reach any folder on the host, so it is
// limited to admins. The per-chat file manager above stays available to users.
app.use('/api/fs', requireAdmin, fsRouter);
app.use('/api/chat', chatRouter);
app.use('/api/mcp', mcpRouter);
app.use('/api/approvals', approvalsRouter);
app.use('/api/questions', questionsRouter);
app.use('/api/events', eventsRouter);
app.use('/api/tasks', tasksRouter);
app.use('/api/memories', memoriesRouter);
app.use('/api/ide', requireAdmin, ideRouter);
app.use('/api/remote', requireAdmin, remoteRouter);

app.use('/api', (req, res) => res.status(404).json({ error: 'not found' }));

// SPA fallback
app.get('*', (req, res) => res.sendFile(path.join(__dirname, '..', 'public', 'index.html')));

// Centralised error handler
app.use((err, req, res, next) => {
  console.error('[server] unhandled error:', err);
  if (res.headersSent) return res.end();
  res.status(500).json({ error: err.message || 'internal error' });
});

const server = app.listen(PORT, HOST, async () => {
  console.log(`[${new Date().toISOString()}] RiSriGPT  →  http://${HOST === '0.0.0.0' || HOST === '::' ? '127.0.0.1' : HOST}:${PORT} (PID ${process.pid})`);
  if (HOST === '0.0.0.0' || HOST === '::') {
    for (const a of lanAddresses()) console.log(`               →  http://${a}:${PORT}  (LAN)`);
  }
  console.log(`Database       →  ${DB_PATH}`);
  if (process.env.RISRIGPT_RESTARTED_FROM) {
    console.log(`[restart] Resumed after self-restart (previous PID ${process.env.RISRIGPT_RESTARTED_FROM}, new PID ${process.pid})`);
  }
  try {
    const results = await connectAll();
    for (const r of results) {
      console.log(`[mcp] ${r.name}: ${r.status}${r.error ? ` (${r.error})` : r.toolCount != null ? ` — ${r.toolCount} tools` : ''}`);
    }
  } catch (err) {
    console.error('[mcp] connectAll failed:', err);
  }
});

server.on('error', (err) => {
  console.error(`[${new Date().toISOString()}] [server] listen/socket error:`, err);
  if (err && (err.code === 'EADDRINUSE' || err.code === 'EACCES')) {
    process.exit(1);
  }
});

process.on('unhandledRejection', (reason) => {
  console.error(`[${new Date().toISOString()}] [server] unhandledRejection:`, reason);
});

process.on('uncaughtException', (err) => {
  console.error(`[${new Date().toISOString()}] [server] uncaughtException:`, err);
  if (err && (err.code === 'EADDRINUSE' || err.code === 'EACCES')) {
    process.exit(1);
  }
});

let shuttingDown = false;
async function shutdown(signal, { exitCode = 0, reason = 'shutdown' } = {}) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`\n${signal} received, ${reason === 'restart' ? 'restarting' : 'shutting down'}…`);
  denyAll(
    reason === 'restart'
      ? 'The app is restarting while waiting for your decision.'
      : 'The app shut down while waiting for your decision.'
  );
  stopSystemMetrics();
  stopRemoteWorker();
  await Promise.race([
    Promise.resolve(stopAll()).catch(() => {}),
    new Promise((r) => setTimeout(r, 2000))
  ]);
  let exited = false;
  const finish = () => {
    if (exited) return;
    exited = true;
    try { db.close(); } catch {}
    process.exit(exitCode);
  };
  setTimeout(finish, 1500).unref();
  server.close(finish);
  server.closeIdleConnections?.();
  server.closeAllConnections?.();
}
registerShutdownHandler(shutdown);
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
