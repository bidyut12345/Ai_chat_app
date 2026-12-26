/**
 * Filesystem helpers for the browser UI.
 *
 *  /api/fs/**            - used by the working-folder picker. Sees the server's
 *                          own disk (directories only, never file contents),
 *                          because the folder has to exist on this machine.
 *  /api/conversations/:id/fs/**
 *                        - the per-chat file manager. Every path goes through
 *                          the conversation's own policy, so a chat in
 *                          "restricted" mode cannot read outside its folder.
 */
import { Router } from 'express';
import fsp from 'node:fs/promises';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { db, relinkRenamedWorkdir } from '../db.js';
import { runWithPolicy, resolvePath, fileRoot, PolicyError } from '../services/builtin/policy.js';
import { upscaleImage } from '../services/builtin/imageServer.js';
import { upscaleVideo } from '../services/builtin/videoServer.js';
import { createProgressReporter } from '../services/builtin/gpuMedia.js';
import { diffLines, changeStats, isNoopChange, revertChange } from '../services/fileChanges.js';
import { collectEntries, buildZipBuffer } from '../services/builtin/zip.js';

export const MAX_UPLOAD_BYTES = 100 * 1024 * 1024;
const MAX_LIST = 3000;
const MAX_PREVIEW_BYTES = 256 * 1024;

const TEXTISH = /\.(txt|md|markdown|json|jsonl|csv|tsv|ya?ml|toml|ini|cfg|conf|log|xml|html?|css|scss|js|mjs|cjs|jsx|ts|tsx|dart|py|rb|go|rs|c|h|cpp|hpp|java|kt|swift|sh|bash|ps1|bat|cmd|sql|php|pl|lua|r|tex|srt|vtt|env|gitignore|dockerfile)$/i;

const isTextish = (p) => TEXTISH.test(p) || /(^|[/\\])(dockerfile|makefile|readme|license)(\..*)?$/i.test(p);

// Image types we can render inline in an <img> tag. Served with a real
// Content-Type (not octet-stream) and an "inline" disposition so the browser
// displays them instead of downloading.
const IMAGE_MIME = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.bmp': 'image/bmp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon'
};
const VIDEO_MIME = {
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.mkv': 'video/x-matroska'
};
const VIDEO_EXT_RE = /\.(mp4|m4v|webm|mov|mkv)$/i;
const AUDIO_MIME = {
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.oga': 'audio/ogg',
  '.flac': 'audio/flac',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.opus': 'audio/opus',
  '.weba': 'audio/webm'
};
function entryOf(dir, name) {
  const full = path.join(dir, name);
  try {
    const st = fs.statSync(full);
    return {
      name,
      path: full,
      dir: st.isDirectory(),
      size: st.isDirectory() ? null : st.size,
      mtime: st.mtime.toISOString()
    };
  } catch {
    return { name, path: full, dir: true, size: null, mtime: null, unreadable: true };
  }
}

/** Sorted directory listing (folders first). */
function listDir(abs) {
  const names = fs.readdirSync(abs);
  const dirs = [];
  const files = [];
  for (const n of names.sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))) {
    const e = entryOf(abs, n);
    (e.dir ? dirs : files).push(e);
  }
  const all = [...dirs, ...files];
  return { entries: all.slice(0, MAX_LIST), total: all.length, truncated: all.length > MAX_LIST };
}

/** Drive letters on Windows; [] elsewhere. */
function listDrives() {
  if (process.platform !== 'win32') return [];
  const out = [];
  for (let i = 65; i <= 90; i++) {
    const root = `${String.fromCharCode(i)}:\\`;
    try {
      if (fs.existsSync(root)) out.push({ name: `${String.fromCharCode(i)}:`, path: root, dir: true });
    } catch {
      /* drive not reachable */
    }
  }
  return out;
}

function parentOf(abs) {
  const parent = path.dirname(abs);
  return parent === abs ? null : parent;
}

function expand(p) {
  const raw = String(p || '').trim();
  if (!raw || raw === '~') return os.homedir();
  if (raw.startsWith('~/') || raw.startsWith('~\\')) return path.join(os.homedir(), raw.slice(2));
  return path.resolve(raw);
}

function sendError(res, e) {
  if (e instanceof PolicyError) return res.status(403).json({ error: e.message });
  const code = e?.code;
  if (code === 'ENOENT') return res.status(404).json({ error: `Not found: ${e.path || ''}` });
  if (code === 'EACCES' || code === 'EPERM') return res.status(403).json({ error: `Permission denied: ${e.path || ''}` });
  console.error('[files]', e);
  return res.status(500).json({ error: e.message || String(e) });
}

/* ------------------------------------------------------------------ *
 * Folder picker: browse the server disk, directories only.
 * ------------------------------------------------------------------ */
export const fsRouter = Router();

fsRouter.get('/browse', (req, res) => {
  try {
    const raw = String(req.query.path || '').trim();
    if (!raw) {
      const home = os.homedir();
      return res.json({
        path: '',
        parent: null,
        home,
        drives: listDrives(),
        entries: listDrives().length ? listDrives() : [entryOf(path.dirname(home), path.basename(home))]
      });
    }
    const abs = expand(raw);
    const st = fs.statSync(abs);
    if (!st.isDirectory()) return res.status(400).json({ error: `Not a folder: ${abs}` });
    const body = listDir(abs);
    res.json({
      path: abs,
      parent: parentOf(abs),
      home: os.homedir(),
      drives: listDrives(),
      ...body
    });
  } catch (e) {
    sendError(res, e);
  }
});

fsRouter.post('/mkdir', (req, res) => {
  try {
    const abs = expand(String(req.body?.path || ''));
    fs.mkdirSync(abs, { recursive: true });
    res.json({ path: abs });
  } catch (e) {
    sendError(res, e);
  }
});

// Admin-only folder/file rename on server disk; auto-updates any conversation
// workdir (and stored path references) that pointed to or inside the renamed folder.
fsRouter.post('/rename', (req, res) => {
  try {
    const rawFrom = String(req.body?.from || '').trim();
    const rawTo = String(req.body?.to || '').trim();
    if (!rawFrom || !rawTo) return res.status(400).json({ error: 'from and to are required' });
    const fromAbs = expand(rawFrom);
    const toAbs = expand(rawTo);
    if (!fs.existsSync(fromAbs)) return res.status(404).json({ error: `Not found: ${fromAbs}` });
    if (path.dirname(fromAbs) === fromAbs) {
      return res.status(400).json({ error: 'Cannot rename a drive or filesystem root.' });
    }
    const sameCi = process.platform === 'win32' && fromAbs.toLowerCase() === toAbs.toLowerCase();
    if (fromAbs === toAbs) {
      return res.json({ ok: true, old_path: fromAbs, path: toAbs, updated_conversations: [] });
    }
    if (!sameCi && fs.existsSync(toAbs)) {
      return res.status(409).json({ error: `Target already exists: ${toAbs}` });
    }
    const isDir = fs.statSync(fromAbs).isDirectory();
    fs.mkdirSync(path.dirname(toAbs), { recursive: true });
    fs.renameSync(fromAbs, toAbs);
    let updated = [];
    if (isDir) {
      try {
        updated = relinkRenamedWorkdir(fromAbs, toAbs);
      } catch (dbErr) {
        try { if (fs.existsSync(toAbs) && !fs.existsSync(fromAbs)) fs.renameSync(toAbs, fromAbs); } catch {}
        throw dbErr;
      }
    }
    res.json({ ok: true, old_path: fromAbs, path: toAbs, updated_conversations: updated });
  } catch (e) {
    sendError(res, e);
  }
});

// Admin-only image preview for the Server File Picker tiles view (mounted behind requireAdmin).
fsRouter.get('/thumb', (req, res) => {
  try {
    const raw = String(req.query.path || '').trim();
    if (!raw) return res.status(400).json({ error: 'path is required' });
    const abs = expand(raw);
    const st = fs.statSync(abs);
    if (!st.isFile()) return res.status(400).json({ error: 'Not a file' });
    const ext = path.extname(abs).toLowerCase();
    const mime = IMAGE_MIME[ext];
    if (!mime) return res.status(415).json({ error: 'Not a supported image file' });
    if (st.size > 25 * 1024 * 1024) return res.status(413).json({ error: 'Image too large to preview' });
    res.setHeader('Content-Type', mime);
    res.setHeader('Cache-Control', 'private, max-age=300');
    res.setHeader('Content-Length', st.size);
    fs.createReadStream(abs).pipe(res);
    return undefined;
  } catch (e) {
    sendError(res, e);
    return undefined;
  }
});

/* ------------------------------------------------------------------ *
 * Per-chat file manager, enforced by that conversation's policy.
 * ------------------------------------------------------------------ */
export const conversationFsRouter = Router({ mergeParams: true });

function conversation(req, res) {
  const conv = db.prepare('SELECT * FROM conversations WHERE id = ? AND user_id = ?').get(Number(req.params.id), req.user.id);
  if (!conv) {
    res.status(404).json({ error: 'conversation not found' });
    return null;
  }
  return conv;
}

/** Resolve `p` under the conversation policy; absolute paths are allowed in full mode. */
function convPath(conv, p, opts) {
  return runWithPolicy(conv, () => resolvePath(p == null || p === '' ? '.' : String(p), opts));
}

conversationFsRouter.get('/', (req, res) => {
  const conv = conversation(req, res);
  if (!conv) return undefined;
  try {
    const abs = convPath(conv, req.query.path, { mustExist: true });
    if (!fs.statSync(abs).isDirectory()) return res.status(400).json({ error: 'Not a folder' });
    const root = runWithPolicy(conv, () => fileRoot());
    res.json({ path: abs, root, parent: parentOf(abs), ...listDir(abs) });
  } catch (e) {
    sendError(res, e);
  }
});

conversationFsRouter.get('/stat', (req, res) => {
  const conv = conversation(req, res);
  if (!conv) return undefined;
  try {
    const abs = convPath(conv, req.query.path, { mustExist: true });
    res.json(entryOf(path.dirname(abs), path.basename(abs)));
  } catch (e) {
    sendError(res, e);
  }
});

/**
 * Read a file. ?download=1 sends it as an attachment, otherwise small text
 * files come back inline as JSON so the UI can show them without a download.
 */
conversationFsRouter.get('/raw', async (req, res) => {
  const conv = conversation(req, res);
  if (!conv) return undefined;
  try {
    const abs = convPath(conv, req.query.path, { mustExist: true });
    const st = await fsp.stat(abs);
    if (st.isDirectory()) return res.status(400).json({ error: 'That is a folder' });
    const name = path.basename(abs);
    const wantsDownload = req.query.download === '1' || !isTextish(abs) || st.size > MAX_PREVIEW_BYTES;
    if (!wantsDownload) {
      const content = await fsp.readFile(abs, 'utf8');
      return res.json({ path: abs, name, size: st.size, text: content });
    }
    // Images are sent with their real MIME type and an `inline` disposition so
    // the UI can show them in an <img> (preview + fullscreen) instead of only
    // offering a download. Anything else keeps the attachment behaviour.
    const ext = path.extname(abs).toLowerCase();
    const imageMime = IMAGE_MIME[ext];
    const videoMime = VIDEO_MIME[ext];
    const audioMime = AUDIO_MIME[ext];
    const streamMime = videoMime || audioMime;
    const etag = `W/"${st.size}-${Math.trunc(st.mtimeMs)}"`;
    const lastMod = st.mtime.toUTCString();
    if (streamMime && req.query.download !== '1') {
      const total = st.size;
      const range = req.headers.range;
      res.setHeader('Content-Type', streamMime);
      res.setHeader('Accept-Ranges', 'bytes');
      res.setHeader('Cache-Control', 'private, max-age=300');
      res.setHeader('ETag', etag);
      res.setHeader('Last-Modified', lastMod);
      res.setHeader('Content-Disposition', `inline; filename*=UTF-8''${encodeURIComponent(name)}`);
      if (!range && req.headers['if-none-match'] === etag) {
        return res.status(304).end();
      }
      if (range) {
        const m = /^bytes=(\d*)-(\d*)$/i.exec(String(range).trim());
        if (!m || (!m[1] && !m[2])) {
          res.status(416).setHeader('Content-Range', `bytes */${total}`).end();
          return undefined;
        }
        let start = m[1] ? parseInt(m[1], 10) : Math.max(0, total - parseInt(m[2], 10));
        let end = m[2] && m[1] ? parseInt(m[2], 10) : total - 1;
        if (!Number.isFinite(start) || !Number.isFinite(end) || start >= total || start > end) {
          res.status(416).setHeader('Content-Range', `bytes */${total}`).end();
          return undefined;
        }
        end = Math.min(end, total - 1);
        res.status(206);
        res.setHeader('Content-Range', `bytes ${start}-${end}/${total}`);
        res.setHeader('Content-Length', String(end - start + 1));
        fs.createReadStream(abs, { start, end }).pipe(res);
        return undefined;
      }
      res.setHeader('Content-Length', String(total));
      fs.createReadStream(abs).pipe(res);
      return undefined;
    }
    if (imageMime && req.query.download !== '1') {
      res.setHeader('Content-Type', imageMime);
      res.setHeader('Cache-Control', 'private, max-age=300');
      res.setHeader('ETag', etag);
      res.setHeader('Last-Modified', lastMod);
      res.setHeader(
        'Content-Disposition',
        `inline; filename*=UTF-8''${encodeURIComponent(name)}`
      );
      if (req.headers['if-none-match'] === etag) {
        return res.status(304).end();
      }
      res.setHeader('Content-Length', String(st.size));
      await fsp.readFile(abs).then((buf) => res.end(buf));
      return undefined;
    }
    res.setHeader('Content-Type', imageMime || videoMime || audioMime || 'application/octet-stream');
    res.setHeader('Content-Length', String(st.size));
    res.setHeader(
      'Content-Disposition',
      `attachment; filename*=UTF-8''${encodeURIComponent(name)}`
    );
    await fsp.readFile(abs).then((buf) => res.end(buf));
    return undefined;
  } catch (e) {
    sendError(res, e);
    return undefined;
  }
});

/**
 * Download a folder as a .zip, built in memory and streamed to the browser.
 * Respects the conversation's access policy. node_modules/.git/build output
 * are skipped (see zip.collectEntries). Large trees are capped there too.
 */
conversationFsRouter.get('/zip', async (req, res) => {
  const conv = conversation(req, res);
  if (!conv) return undefined;
  try {
    const abs = convPath(conv, req.query.path, { mustExist: true });
    const st = await fsp.stat(abs);
    if (!st.isDirectory()) return res.status(400).json({ error: 'Only folders can be zipped. Download files directly.' });
    const { entries, totalBytes } = await collectEntries([abs]);
    const name = path.basename(abs).replace(/\.zip$/i, '') || 'folder';
    if (!entries.length) {
      entries.push({ name: `${name}/`, dir: true, mtime: st.mtime });
    }
    if (totalBytes > 512 * 1024 * 1024) return res.status(413).json({ error: 'Folder is too large to zip (512 MB max).' });
    const { buffer } = await buildZipBuffer(entries);
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Length', String(buffer.length));
    res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(name)}.zip`);
    res.end(buffer);
    return undefined;
  } catch (e) {
    sendError(res, e);
    return undefined;
  }
});

conversationFsRouter.post('/mkdir', (req, res) => {
  const conv = conversation(req, res);
  if (!conv) return undefined;
  try {
    const abs = convPath(conv, req.body?.path);
    fs.mkdirSync(abs, { recursive: true });
    res.json(entryOf(path.dirname(abs), path.basename(abs)));
  } catch (e) {
    sendError(res, e);
  }
});

conversationFsRouter.post('/write', async (req, res) => {
  const conv = conversation(req, res);
  if (!conv) return undefined;
  try {
    const abs = convPath(conv, req.body?.path);
    const content = String(req.body?.content ?? '');
    if (Buffer.byteLength(content) > MAX_UPLOAD_BYTES) {
      return res.status(413).json({ error: `Too large to save from the browser (${MAX_UPLOAD_BYTES} bytes max)` });
    }
    await fsp.mkdir(path.dirname(abs), { recursive: true });
    await fsp.writeFile(abs, content, 'utf8');
    res.json(entryOf(path.dirname(abs), path.basename(abs)));
    return undefined;
  } catch (e) {
    sendError(res, e);
    return undefined;
  }
});

conversationFsRouter.post('/upload', async (req, res) => {
  const conv = conversation(req, res);
  if (!conv) return undefined;
  try {
    const b64 = String(req.body?.content_base64 || '');
    if (!b64) return res.status(400).json({ error: 'content_base64 is required' });
    const buf = Buffer.from(b64, 'base64');
    if (buf.length > MAX_UPLOAD_BYTES) {
      return res.status(413).json({ error: `File is too large (${MAX_UPLOAD_BYTES} bytes max)` });
    }
    const abs = convPath(conv, req.body?.path);
    await fsp.mkdir(path.dirname(abs), { recursive: true });
    await fsp.writeFile(abs, buf);
    res.json(entryOf(path.dirname(abs), path.basename(abs)));
    return undefined;
  } catch (e) {
    sendError(res, e);
    return undefined;
  }
});

/**
 * Attach an existing file from the server disk (admins) or from this chat's
 * permitted workspace (non-admins) to the conversation. Files outside the
 * chat working folder are copied into the workspace so tools (`edit_image`,
 * `files__*`, `minimax_video`) can access them even in restricted mode.
 */
conversationFsRouter.post('/attach-server', async (req, res) => {
  const conv = conversation(req, res);
  if (!conv) return undefined;
  try {
    const raw = String(req.body?.path || '').trim();
    if (!raw) return res.status(400).json({ error: 'path is required' });

    const srcAbs = req.user?.is_admin
      ? expand(raw)
      : convPath(conv, raw, { mustExist: true });

    let st;
    try {
      st = await fsp.stat(srcAbs);
    } catch (e) {
      return sendError(res, e);
    }
    if (!st.isFile()) return res.status(400).json({ error: `Not a file: ${srcAbs}` });
    if (st.size > MAX_UPLOAD_BYTES) {
      return res.status(413).json({ error: `File is too large (${MAX_UPLOAD_BYTES} bytes max)` });
    }

    const root = path.resolve(runWithPolicy(conv, () => fileRoot()));
    const resolvedSrc = path.resolve(srcAbs);
    const relToRoot = path.relative(root, resolvedSrc);
    const insideWorkspace = relToRoot !== '' && !relToRoot.startsWith('..') && !path.isAbsolute(relToRoot);

    const ext = path.extname(resolvedSrc).toLowerCase();
    const isImage = !!IMAGE_MIME[ext];
    const mime = IMAGE_MIME[ext] || VIDEO_MIME[ext] || AUDIO_MIME[ext] || 'application/octet-stream';

    let destAbs = resolvedSrc;
    let copied = false;
    if (!insideWorkspace) {
      const baseName = path.basename(resolvedSrc);
      const targetSubdir = isImage ? path.join(root, 'uploaded') : root;
      await fsp.mkdir(targetSubdir, { recursive: true });
      destAbs = path.join(targetSubdir, baseName);
      if (fs.existsSync(destAbs)) {
        const stem = path.basename(baseName, ext);
        destAbs = path.join(targetSubdir, `${stem}-${crypto.randomBytes(3).toString('hex')}${ext}`);
      }
      await fsp.copyFile(resolvedSrc, destAbs);
      copied = true;
    }

    let dataBase64 = '';
    if (isImage && st.size <= 12 * 1024 * 1024) {
      const buf = await fsp.readFile(destAbs);
      dataBase64 = buf.toString('base64');
    }

    const entry = entryOf(path.dirname(destAbs), path.basename(destAbs));
    res.json({
      entry,
      kind: isImage ? 'image' : 'file',
      mime,
      data_base64: dataBase64,
      source_path: resolvedSrc,
      copied
    });
    return undefined;
  } catch (e) {
    sendError(res, e);
    return undefined;
  }
});

conversationFsRouter.post('/rename', (req, res) => {
  const conv = conversation(req, res);
  if (!conv) return undefined;
  try {
    const from = convPath(conv, req.body?.from, { mustExist: true });
    const to = convPath(conv, req.body?.to);
    fs.renameSync(from, to);
    res.json(entryOf(path.dirname(to), path.basename(to)));
  } catch (e) {
    sendError(res, e);
  }
});

const activeUpscaleJobs = new Map();

function sendUpscaleSse(res, event, data) {
  if (res.writableEnded || res.destroyed) return;
  try {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  } catch { /* ignore */ }
}

conversationFsRouter.post('/upscale/cancel', (req, res) => {
  const conv = conversation(req, res);
  if (!conv) return undefined;
  const jobId = String(req.body?.job_id || '').trim();
  const entry = jobId ? activeUpscaleJobs.get(jobId) : null;
  if (!entry || entry.convId !== conv.id) {
    return res.status(404).json({ error: 'No active upscale job with that ID.' });
  }
  entry.ac.abort();
  return res.json({ cancelled: true, job_id: jobId });
});

/**
 * SeedVR2 one-shot upscale of an image or video (the ⬆ buttons under media in
 * chat and in the file explorer). Supports both plain JSON and SSE streaming
 * (`stream: true` or `Accept: text/event-stream`).
 */
conversationFsRouter.post('/upscale', async (req, res) => {
  const conv = conversation(req, res);
  if (!conv) return undefined;
  const wantsStream = req.body?.stream === true || String(req.headers.accept || '').includes('text/event-stream');
  if (!wantsStream) {
    try {
      const srcAbs = convPath(conv, req.body?.path, { mustExist: true });
      if (VIDEO_EXT_RE.test(srcAbs)) {
        const result = await upscaleVideo({
          srcAbs,
          model: req.body?.model,
          scale: req.body?.scale,
          targetHeight: req.body?.target_height,
          steps: req.body?.steps,
          seed: req.body?.seed
        });
        return res.json({
          path: result.abs,
          name: path.basename(result.abs),
          size: result.bytes,
          scale: result.scale,
          variant: result.variant
        });
      }
      const result = await upscaleImage({
        srcAbs,
        model: req.body?.model,
        seed: req.body?.seed
      });
      return res.json({
        path: result.abs,
        name: path.basename(result.abs),
        size: result.bytes,
        width: result.width,
        height: result.height
      });
    } catch (e) {
      return sendError(res, e);
    }
  }

  let srcAbs;
  try {
    srcAbs = convPath(conv, req.body?.path, { mustExist: true });
  } catch (e) {
    return sendError(res, e);
  }

  const isVideo = VIDEO_EXT_RE.test(srcAbs);
  const toolName = isVideo ? 'upscale_video' : 'upscale_image';
  const jobId = String(req.body?.job_id || '').trim() || `upscale_${crypto.randomUUID()}`;
  const ac = new AbortController();
  activeUpscaleJobs.set(jobId, { convId: conv.id, ac });

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();
  res.on('close', () => {
    if (!res.writableEnded) ac.abort();
  });

  const reporter = await createProgressReporter(toolName, {
    callId: jobId,
    signal: ac.signal,
    rawLogs: isVideo,
    emit: (event, data) => sendUpscaleSse(res, event, data)
  });

  try {
    if (!isVideo) {
      reporter.progress({
        phase: 'starting',
        progress: 5,
        status: 'Preparing image upscale…'
      });
    }
    if (isVideo) {
      const result = await upscaleVideo({
        srcAbs,
        model: req.body?.model,
        scale: req.body?.scale,
        targetHeight: req.body?.target_height,
        steps: req.body?.steps,
        seed: req.body?.seed,
        reporter
      });
      reporter.flush();
      sendUpscaleSse(res, 'done', {
        path: result.abs,
        name: path.basename(result.abs),
        size: result.bytes,
        scale: result.scale,
        variant: result.variant
      });
    } else {
      const result = await upscaleImage({
        srcAbs,
        model: req.body?.model,
        seed: req.body?.seed,
        reporter
      });
      reporter.flush();
      sendUpscaleSse(res, 'done', {
        path: result.abs,
        name: path.basename(result.abs),
        size: result.bytes,
        width: result.width,
        height: result.height
      });
    }
  } catch (e) {
    reporter.flush();
    if (e?.name === 'AbortError' || ac.signal.aborted) {
      sendUpscaleSse(res, 'cancelled', { id: jobId, cancelled: true });
    } else {
      sendUpscaleSse(res, 'error', { error: e?.message || String(e) });
    }
  } finally {
    activeUpscaleJobs.delete(jobId);
    if (!res.writableEnded) res.end();
  }
});


conversationFsRouter.post('/delete', async (req, res) => {
  const conv = conversation(req, res);
  if (!conv) return undefined;
  try {
    const abs = convPath(conv, req.body?.path, { mustExist: true });
    const st = await fsp.stat(abs);
    if (st.isDirectory()) await fsp.rm(abs, { recursive: true, force: true });
    else await fsp.unlink(abs);
    res.json({ deleted: abs });
  } catch (e) {
    sendError(res, e);
  }
});

/* ------------------------------------------------------------------ *
 * Per-message file changes: list, diff and revert.
 * ------------------------------------------------------------------ */

/** Lightweight list for the transcript: one row per changed text file. */
conversationFsRouter.get('/changes', (req, res) => {
  const conv = conversation(req, res);
  if (!conv) return undefined;
  try {
    const rows = db
      .prepare('SELECT * FROM file_changes WHERE conversation_id = ? ORDER BY id')
      .all(conv.id);
    const changes = [];
    for (const row of rows) {
      // A tool may touch a file without changing a byte (or the change may have
      // been reverted); those rows are noise in the transcript.
      if (isNoopChange(row)) continue;
      const { added, removed } = changeStats(row.before_text, row.after_text);
      changes.push({
        id: row.id,
        message_id: row.message_id,
        path: row.path,
        rel_path: row.rel_path || row.path,
        before_exists: row.before_exists,
        after_exists: row.after_exists,
        added,
        removed,
        reverted_at: row.reverted_at
      });
    }
    res.json({ changes });
  } catch (e) {
    sendError(res, e);
  }
});

/** Full before/after text plus a line diff for the comparison dialog. */
conversationFsRouter.get('/changes/:changeId', (req, res) => {
  const conv = conversation(req, res);
  if (!conv) return undefined;
  try {
    const row = db
      .prepare('SELECT * FROM file_changes WHERE id = ? AND conversation_id = ?')
      .get(Number(req.params.changeId), conv.id);
    if (!row) return res.status(404).json({ error: 'change not found' });
    res.json({
      id: row.id,
      message_id: row.message_id,
      path: row.path,
      rel_path: row.rel_path || row.path,
      before_exists: row.before_exists,
      after_exists: row.after_exists,
      before_text: row.before_text,
      after_text: row.after_text,
      reverted_at: row.reverted_at,
      diff: diffLines(row.before_text, row.after_text)
    });
  } catch (e) {
    sendError(res, e);
  }
});

/** Put one file back the way it was before this turn. */
conversationFsRouter.post('/changes/:changeId/revert', async (req, res) => {
  const conv = conversation(req, res);
  if (!conv) return undefined;
  try {
    const row = db
      .prepare('SELECT * FROM file_changes WHERE id = ? AND conversation_id = ?')
      .get(Number(req.params.changeId), conv.id);
    if (!row) return res.status(404).json({ error: 'change not found' });
    // The stored path is absolute; validate it against the chat's *current*
    // policy so a revert can never write outside the allowed folder.
    const abs = runWithPolicy(conv, () => resolvePath(row.path));
    const message = await revertChange(abs, row);
    db.prepare("UPDATE file_changes SET reverted_at = datetime('now') WHERE id = ?").run(row.id);
    res.json({ ok: true, message, path: abs });
  } catch (e) {
    sendError(res, e);
  }
});