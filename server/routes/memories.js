import fs from 'node:fs';
import path from 'node:path';
import { Router } from 'express';
import { db } from '../db.js';
import { runWithPolicy, resolvePath, fileRoot } from '../services/builtin/policy.js';
import {
  MEMORY_CATEGORIES,
  MEMORY_KINDS,
  VISUAL_KINDS,
  listMemories,
  getMemoryRaw,
  saveMemory,
  updateMemory,
  deleteMemory,
  promoteAutoToManual,
  findVisualMemories,
  stageVisualMemoryToDir,
  clearMemories,
  isAutoMemoryEnabled,
  setAutoMemoryEnabled,
  normalizeStore
} from '../services/memory.js';

const router = Router();

function ownedConv(req, id) {
  return db.prepare('SELECT * FROM conversations WHERE id = ? AND user_id = ?').get(Number(id), req.user.id) || null;
}

// GET /api/memories?store=all|manual|auto&kind=all|text|visuals|face|object|image&q=...
router.get('/', (req, res) => {
  try {
    const store = req.query.store || 'all';
    const kind = req.query.kind || 'all';
    const query = req.query.q || '';
    const data = listMemories(req.user.id, { store, kind, query });
    res.json({ ...data, categories: MEMORY_CATEGORIES, kinds: MEMORY_KINDS, visual_kinds: VISUAL_KINDS });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// GET /api/memories/visuals/search?q=...&kind=all|face|object|image&store=all|manual|auto
router.get('/visuals/search', (req, res) => {
  try {
    const items = findVisualMemories(req.user.id, {
      store: req.query.store || 'all',
      kind: req.query.kind || 'all',
      query: req.query.q || ''
    }).map(({ _image_path, ...pub }) => pub);
    res.json({ items, count: items.length });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// PUT /api/memories/settings { auto_enabled: boolean }
router.put('/settings', (req, res) => {
  const raw = req.body?.auto_enabled;
  if (raw === undefined) return res.status(400).json({ error: 'auto_enabled is required' });
  const enabled = raw === true || raw === 1 || raw === '1' || raw === 'true';
  const current = setAutoMemoryEnabled(req.user.id, enabled);
  res.json({ ok: true, auto_enabled: current });
});

// POST /api/memories
// Supports text memories AND visual memories (via image_base64, image_data_url,
// or conversation_id + workspace image_path).
router.post('/', (req, res) => {
  try {
    const b = req.body || {};
    const store = normalizeStore(b.store, { allowAll: false, fallback: 'manual' });
    if (!store) return res.status(400).json({ error: 'store must be "manual" or "auto"' });

    let imageSourcePath = null;
    if (b.image_path) {
      const convId = Number(b.conversation_id);
      if (!convId) return res.status(400).json({ error: 'conversation_id is required when referencing image_path' });
      const conv = ownedConv(req, convId);
      if (!conv) return res.status(404).json({ error: 'conversation not found' });
      imageSourcePath = runWithPolicy(conv, () => resolvePath(String(b.image_path), { mustExist: true }));
    }

    const result = saveMemory(req.user.id, {
      store,
      kind: b.kind || (imageSourcePath || b.image_base64 || b.image_data_url ? 'image' : 'text'),
      content: b.content,
      category: b.category,
      key: b.key ?? b.name ?? null,
      tags: b.tags ?? null,
      imageSourcePath,
      imageBase64: b.image_base64 || null,
      imageDataUrl: b.image_data_url || null,
      imageMime: b.image_mime || null,
      imageFilename: b.image_filename || b.name || null,
      sourceConversationId: b.conversation_id ? Number(b.conversation_id) : null
    });
    if (result.skipped) {
      return res.status(409).json({ ok: false, skipped: true, error: result.reason });
    }
    const snap = listMemories(req.user.id, { store: 'all' });
    res.status(result.created ? 201 : 200).json({ ...result, counts: snap.counts, auto_enabled: snap.auto_enabled });
  } catch (e) {
    const status = e?.code === 'POLICY' ? 403 : 400;
    res.status(status).json({ error: e.message });
  }
});

// GET /api/memories/:store/:id/image -> serve remembered image (strictly per-user)
router.get('/:store/:id/image', (req, res) => {
  const row = getMemoryRaw(req.user.id, req.params.store, Number(req.params.id));
  if (!row || !row.image_path || !fs.existsSync(row.image_path)) {
    return res.status(404).json({ error: 'image not found' });
  }
  const st = fs.statSync(row.image_path);
  res.setHeader('Content-Type', row.image_mime || 'image/png');
  res.setHeader('Cache-Control', 'private, max-age=31536000, immutable');
  res.setHeader('Content-Length', st.size);
  fs.createReadStream(row.image_path).pipe(res);
  return undefined;
});

// POST /api/memories/:store/:id/attach { conversation_id }
// Stage a remembered image into the conversation's workspace (`memory_refs/...`)
// and return attachment metadata + base64 (for images <= 12 MB) for the composer.
router.post('/:store/:id/attach', (req, res) => {
  try {
    const store = normalizeStore(req.params.store, { allowAll: false, fallback: null });
    if (!store) return res.status(400).json({ error: 'store must be "manual" or "auto"' });
    const conv = ownedConv(req, req.body?.conversation_id);
    if (!conv) return res.status(404).json({ error: 'conversation not found' });

    const workdir = runWithPolicy(conv, () => fileRoot());
    const staged = stageVisualMemoryToDir(req.user.id, {
      id: Number(req.params.id),
      store,
      targetDir: workdir
    });

    let dataBase64 = '';
    if (staged.size <= 12 * 1024 * 1024) {
      dataBase64 = fs.readFileSync(staged.path).toString('base64');
    }
    const st = fs.statSync(staged.path);
    res.json({
      ok: true,
      entry: {
        name: staged.name,
        path: staged.path,
        rel_path: staged.rel_path,
        dir: false,
        size: st.size,
        mtime: st.mtime.toISOString()
      },
      kind: 'image',
      mime: staged.mime,
      data_base64: dataBase64,
      memory: staged.memory
    });
  } catch (e) {
    const code = /not found/i.test(e.message) ? 404 : 400;
    res.status(code).json({ error: e.message });
  }
});

// POST /api/memories/auto/:id/promote -> move an auto memory (text or visual) into manual store
router.post('/auto/:id/promote', (req, res) => {
  try {
    const promoted = promoteAutoToManual(req.user.id, Number(req.params.id));
    if (!promoted) return res.status(404).json({ error: 'memory not found' });
    const snap = listMemories(req.user.id, { store: 'all' });
    res.json({ ok: true, memory: promoted, counts: snap.counts });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// PATCH /api/memories/:store/:id { content?, category?, key?, kind?, tags? }
router.patch('/:store/:id', (req, res) => {
  try {
    const store = normalizeStore(req.params.store, { allowAll: false, fallback: null });
    if (!store) return res.status(400).json({ error: 'store must be "manual" or "auto"' });
    const updated = updateMemory(req.user.id, store, Number(req.params.id), req.body || {});
    if (!updated) return res.status(404).json({ error: 'memory not found' });
    res.json({ ok: true, memory: updated });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// DELETE /api/memories/:store/:id -> delete one memory entry
router.delete('/:store/:id', (req, res) => {
  try {
    const store = normalizeStore(req.params.store, { allowAll: false, fallback: null });
    if (!store) return res.status(400).json({ error: 'store must be "manual" or "auto"' });
    const removed = deleteMemory(req.user.id, store, Number(req.params.id));
    if (!removed) return res.status(404).json({ error: 'memory not found' });
    const snap = listMemories(req.user.id, { store: 'all' });
    res.json({ ok: true, counts: snap.counts });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// DELETE /api/memories?store=all|manual|auto -> clear one or both stores
router.delete('/', (req, res) => {
  try {
    const store = normalizeStore(req.query.store ?? req.body?.store, { allowAll: true, fallback: 'all' });
    if (!store) return res.status(400).json({ error: 'store must be "manual", "auto", or "all"' });
    const result = clearMemories(req.user.id, store);
    const snap = listMemories(req.user.id, { store: 'all' });
    res.json({ ...result, counts: snap.counts, auto_enabled: isAutoMemoryEnabled(req.user.id) });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

export default router;
