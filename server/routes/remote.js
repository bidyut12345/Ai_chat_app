/**
 * Express routes for the standalone Remote Desktop & Screenshot feature.
 * Mounted behind `requireAuth` + `requireAdmin` in `server/index.js`.
 */
import fs from 'node:fs';
import { Router } from 'express';
import {
  RemoteError,
  getRemoteStatus,
  captureFrame,
  sendRemoteInput,
  takeAndSaveScreenshot,
  listScreenshots,
  resolveScreenshotPath,
  deleteScreenshot,
  buildRdpFileContent,
  listOpenWindows,
  focusRemoteWindow,
  sendSas,
  startMjpegStream,
  stopMjpegStream,
  getStreamStats,
  stopRemoteWorker,
  workerDiagnostics
} from '../services/remoteDesktop.js';

const router = Router();

function handleError(res, err) {
  if (err instanceof RemoteError) {
    return res.status(err.status || 400).json({
      error: err.message,
      code: err.code || 'remote_error',
      ...(err.details ? err.details : {})
    });
  }
  console.error('[remote]', err);
  return res.status(500).json({ error: err?.message || 'Internal remote desktop error' });
}

router.get('/status', async (req, res) => {
  try {
    const fresh = req.query.fresh === '1' || req.query.fresh === 'true';
    const data = await getRemoteStatus({ fresh });
    res.setHeader('Cache-Control', 'no-store');
    res.json({ ...data, worker: workerDiagnostics() });
  } catch (e) {
    handleError(res, e);
  }
});

router.get('/rdp-file', (req, res) => {
  try {
    const { filename, content } = buildRdpFileContent(req.query.host);
    res.setHeader('Content-Type', 'application/x-rdp; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('Cache-Control', 'no-store');
    res.send(content);
  } catch (e) {
    handleError(res, e);
  }
});

router.get('/frame', async (req, res) => {
  try {
    const monitor = String(req.query.monitor || 'primary');
    const quality = Number(req.query.quality || 65);
    const maxWidth = req.query.maxWidth === '0' ? 0 : Number(req.query.maxWidth || 1280);
    const cursor = req.query.cursor !== '0' && req.query.cursor !== 'false';
    const frame = await captureFrame({
      monitor,
      format: 'jpeg',
      quality,
      maxWidth,
      cursor
    });
    res.setHeader('Content-Type', frame.mime);
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    res.setHeader('X-RD-Width', String(frame.width));
    res.setHeader('X-RD-Height', String(frame.height));
    res.setHeader('X-RD-Src-X', String(frame.srcX));
    res.setHeader('X-RD-Src-Y', String(frame.srcY));
    res.setHeader('X-RD-Src-W', String(frame.srcWidth));
    res.setHeader('X-RD-Src-H', String(frame.srcHeight));
    res.setHeader('X-RD-Monitor', frame.monitor);
    res.setHeader('X-RD-Capture-Ms', String(frame.captureMs || 0));
    res.setHeader('X-RD-Active-Window', String(frame.activeHandle || 0));
    res.setHeader('X-RD-Via-Service', frame.viaService ? '1' : '0');
    res.setHeader('X-RD-Desktop', String(frame.desktop || 'Default'));
    res.setHeader('X-RD-Timestamp', String(frame.ts));
    res.setHeader('Content-Length', String(frame.buffer.length));
    res.end(frame.buffer);
  } catch (e) {
    handleError(res, e);
  }
});

router.get('/stream', async (req, res) => {
  try {
    const monitor = String(req.query.monitor || 'primary');
    const fps = Number(req.query.fps || 20);
    const quality = Number(req.query.quality || 65);
    const maxWidth = req.query.maxWidth === '0' ? 0 : Number(req.query.maxWidth || 1280);
    const cursor = req.query.cursor !== '0' && req.query.cursor !== 'false';
    await startMjpegStream(res, { monitor, fps, quality, maxWidth, cursor });
  } catch (e) {
    if (!res.headersSent) handleError(res, e);
    else if (!res.writableEnded) res.end();
  }
});

router.post('/stream/stop', (req, res) => {
  try {
    stopMjpegStream();
    res.json({ ok: true, stopped: true });
  } catch (e) {
    handleError(res, e);
  }
});

router.get('/windows', async (req, res) => {
  try {
    res.setHeader('Cache-Control', 'no-store');
    const data = await listOpenWindows();
    res.json({ ...data, stream: getStreamStats() });
  } catch (e) {
    handleError(res, e);
  }
});

router.post('/windows/focus', async (req, res) => {
  try {
    const data = await focusRemoteWindow(req.body?.handle);
    res.json(data);
  } catch (e) {
    handleError(res, e);
  }
});

router.post('/input', async (req, res) => {
  try {
    const data = await sendRemoteInput(req.body || {});
    res.json(data);
  } catch (e) {
    handleError(res, e);
  }
});

router.post('/sas', async (req, res) => {
  try {
    const data = await sendSas();
    res.json(data);
  } catch (e) {
    handleError(res, e);
  }
});

router.post('/stop', (req, res) => {
  try {
    stopRemoteWorker();
    res.json({ ok: true, stopped: true });
  } catch (e) {
    handleError(res, e);
  }
});

router.get('/screenshots', (req, res) => {
  try {
    res.setHeader('Cache-Control', 'no-store');
    res.json({ screenshots: listScreenshots() });
  } catch (e) {
    handleError(res, e);
  }
});

router.post('/screenshots', async (req, res) => {
  try {
    const shot = await takeAndSaveScreenshot({
      monitor: req.body?.monitor || 'primary',
      format: req.body?.format === 'jpg' || req.body?.format === 'jpeg' ? 'jpeg' : 'png',
      quality: Number(req.body?.quality || 90),
      cursor: req.body?.cursor !== false
    });
    res.status(201).json(shot);
  } catch (e) {
    handleError(res, e);
  }
});

router.get('/screenshots/:name', (req, res) => {
  try {
    const full = resolveScreenshotPath(req.params.name);
    if (!fs.existsSync(full)) {
      return res.status(404).json({ error: 'Screenshot not found.', code: 'not_found' });
    }
    const mime = full.endsWith('.png') ? 'image/png' : 'image/jpeg';
    res.setHeader('Content-Type', mime);
    res.setHeader('Cache-Control', 'no-store');
    if (req.query.download === '1' || req.query.download === 'true') {
      res.setHeader('Content-Disposition', `attachment; filename="${req.params.name}"`);
    }
    res.sendFile(full);
  } catch (e) {
    handleError(res, e);
  }
});

router.delete('/screenshots/:name', (req, res) => {
  try {
    const data = deleteScreenshot(req.params.name);
    res.json(data);
  } catch (e) {
    handleError(res, e);
  }
});

export default router;
