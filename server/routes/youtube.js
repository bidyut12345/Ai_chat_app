/**
 * Per-chat YouTube video upload endpoints (always uses Google Chrome with the
 * dedicated user-data-dir `C:\AI\ChromeProfile`, never existing user profiles).
 * Mounted behind `requireAuth` + `requireAdmin`.
 */
import { Router } from 'express';
import { db } from '../db.js';
import { isServerGloballyEnabled } from '../services/mcpManager.js';
import { runWithPolicy, PolicyError } from '../services/builtin/policy.js';
import {
  getYoutubeChromeStatus,
  openYoutubeChromeStudio,
  resolveYoutubeChromeUserDataDir,
  uploadVideoToYoutube,
  validateVideoFile
} from '../services/builtin/youtubeUpload.js';

const router = Router({ mergeParams: true });

function loadOwnedConv(req, res) {
  const conv = db
    .prepare('SELECT * FROM conversations WHERE id = ? AND user_id = ?')
    .get(Number(req.params.id), req.user.id);
  if (!conv) {
    res.status(404).json({ error: 'conversation not found' });
    return null;
  }
  return conv;
}

function chromeAllowedForChat(conv) {
  const parseList = (raw) => {
    try {
      const v = raw ? JSON.parse(raw) : [];
      return new Set(Array.isArray(v) ? v.map(String) : []);
    } catch {
      return new Set();
    }
  };
  const disabled = parseList(conv.mcp_disabled);
  const enabled = parseList(conv.mcp_enabled);
  if (disabled.has('chrome')) return false;
  if (isServerGloballyEnabled('chrome')) return true;
  return enabled.has('chrome');
}

function ensureChromeAllowed(conv, res) {
  if (!chromeAllowedForChat(conv)) {
    res.status(403).json({
      error: 'Chrome automation ("chrome") is switched off for this chat. Enable it in chat setup or Settings → MCP Servers.'
    });
    return false;
  }
  return true;
}

function sendSse(res, event, data) {
  if (res.writableEnded) return;
  try {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  } catch { /* client disconnected */ }
}

// GET /api/conversations/:id/youtube/status
router.get('/status', async (req, res) => {
  const conv = loadOwnedConv(req, res);
  if (!conv) return undefined;
  try {
    const status = await getYoutubeChromeStatus();
    return res.json({
      ...status,
      chromeEnabled: chromeAllowedForChat(conv)
    });
  } catch (e) {
    const code = e instanceof PolicyError ? 400 : 500;
    return res.status(code).json({ error: e.message || String(e) });
  }
});

// POST /api/conversations/:id/youtube/open-studio
router.post('/open-studio', async (req, res) => {
  const conv = loadOwnedConv(req, res);
  if (!conv || !ensureChromeAllowed(conv, res)) return undefined;
  try {
    const launched = await openYoutubeChromeStudio();
    return res.json(launched);
  } catch (e) {
    const code = e instanceof PolicyError ? 400 : 500;
    return res.status(code).json({ error: e.message || String(e) });
  }
});

// POST /api/conversations/:id/youtube/upload
// Streams SSE progress events: progress, done, cancelled, error.
router.post('/upload', async (req, res) => {
  const conv = loadOwnedConv(req, res);
  const b = req.body || {};
  if (!conv || !ensureChromeAllowed(conv, res)) return undefined;

  if (String(b.profile || '').trim()) {
    return res.status(400).json({
      error: `Using an existing Chrome user profile is not allowed. YouTube uploads always use ${resolveYoutubeChromeUserDataDir()}.`
    });
  }

  try {
    runWithPolicy(conv, () => validateVideoFile(b.path));
  } catch (e) {
    return res.status(e instanceof PolicyError ? 403 : 400).json({ error: e.message || String(e) });
  }

  const ac = new AbortController();
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();
  res.on('close', () => {
    if (!res.writableEnded) ac.abort();
  });

  try {
    const result = await runWithPolicy(conv, () =>
      uploadVideoToYoutube({
        videoPath: b.path,
        title: b.title,
        description: b.description,
        tags: b.tags,
        thumbnailPath: b.thumbnail_path || '',
        visibility: b.visibility || 'private',
        madeForKids: b.made_for_kids === true,
        saveAsDraft: b.save_as_draft === true,
        signal: ac.signal,
        onProgress: (p) => sendSse(res, 'progress', p)
      })
    );
    sendSse(res, 'done', result);
  } catch (e) {
    if (e?.name === 'AbortError' || ac.signal.aborted) {
      sendSse(res, 'cancelled', { cancelled: true, message: 'YouTube upload cancelled.' });
    } else {
      sendSse(res, 'error', { error: e?.message || String(e) });
    }
  } finally {
    if (!res.writableEnded) res.end();
  }
});

export default router;
