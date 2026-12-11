/**
 * Persistent LLM Memory Service with two completely separate per-user stores:
 *
 *  - `manual_memories`: facts, rules, preferences, and visual references
 *    (images, faces, objects) the user explicitly asked the LLM to remember
 *    in chat or added manually in the Memory UI.
 *  - `auto_memories`: durable context, habits, preferences, and recurring
 *    visual references the LLM noticed and remembered automatically across chats.
 *
 * Visual memories persist a durable copy of the image inside
 * `<dirname(DB_PATH)>/memory_media/<userId>/...` so they survive across
 * conversations (even if the original chat folder is deleted or another chat
 * runs in restricted sandbox mode).
 *
 * Every read/write/clear operation is strictly scoped by `user_id`.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { db, DB_PATH, getSetting, setSetting, resolveProjectRootId } from '../db.js';

export const MEMORY_STORES = ['manual', 'auto'];
export const MEMORY_CATEGORIES = ['general', 'preference', 'fact', 'project', 'workflow', 'person'];
export const MEMORY_KINDS = ['text', 'image', 'face', 'object'];
export const VISUAL_KINDS = ['image', 'face', 'object'];

const TABLE_FOR = {
  manual: 'manual_memories',
  auto: 'auto_memories'
};

const EXT_TO_MIME = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp'
};

const MIME_TO_EXT = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'image/bmp': '.bmp'
};

const MAX_CONTENT_CHARS = 2000;
const MAX_KEY_CHARS = 120;
const MAX_IMAGE_BYTES = 25 * 1024 * 1024;
const MAX_MANUAL_ITEMS = 500;
const MAX_AUTO_ITEMS = 200;
const MAX_PROMPT_MANUAL = 60;
const MAX_PROMPT_AUTO = 40;
const MAX_PROMPT_CHARS = 14000;

export function memoryMediaRoot() {
  return path.join(path.dirname(DB_PATH), 'memory_media');
}

export function normalizeStore(raw, { allowAll = false, fallback = 'manual' } = {}) {
  const s = String(raw ?? '').trim().toLowerCase();
  if (!s) return fallback;
  if (s === 'manual' || s === 'explicit' || s === 'user') return 'manual';
  if (s === 'auto' || s === 'automatic' || s === 'learned') return 'auto';
  if (allowAll && (s === 'all' || s === 'both')) return 'all';
  return null;
}

export function normalizeScope(raw, { allowAll = false, fallback = 'global' } = {}) {
  const s = String(raw ?? '').trim().toLowerCase();
  if (!s) return fallback;
  if (s === 'project' || s === 'chat' || s === 'local' || s === 'tree') return 'project';
  if (s === 'global' || s === 'account' || s === 'all_chats') return 'global';
  if (allowAll && (s === 'all' || s === 'both')) return 'all';
  return fallback;
}

export function normalizeCategory(raw) {
  const s = String(raw ?? '').trim().toLowerCase();
  return MEMORY_CATEGORIES.includes(s) ? s : 'general';
}

export function normalizeKind(raw, { allowAll = false, fallback = 'text' } = {}) {
  const s = String(raw ?? '').trim().toLowerCase();
  if (!s) return fallback;
  if (s === 'text' || s === 'note') return 'text';
  if (s === 'face' || s === 'person' || s === 'character' || s === 'portrait') return 'face';
  if (s === 'object' || s === 'item' || s === 'product' || s === 'prop' || s === 'outfit') return 'object';
  if (s === 'image' || s === 'photo' || s === 'picture' || s === 'scene' || s === 'visual') return 'image';
  if (allowAll && (s === 'all' || s === 'any' || s === 'visuals')) return s === 'visuals' ? 'visuals' : 'all';
  return fallback;
}

function normalizeKey(raw) {
  const s = String(raw ?? '').trim().toLowerCase().replace(/[^a-z0-9._:-]+/g, '_').replace(/^_+|_+$/g, '');
  return s ? s.slice(0, MAX_KEY_CHARS) : null;
}

function normalizeContent(raw) {
  return String(raw ?? '').replace(/\r\n/g, '\n').trim();
}

export function normalizeTags(raw) {
  if (!raw) return [];
  let arr = [];
  if (Array.isArray(raw)) {
    arr = raw;
  } else if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) arr = parsed;
      } catch {
        arr = trimmed.split(/[,;]+/);
      }
    } else {
      arr = trimmed.split(/[,;]+/);
    }
  }
  const seen = new Set();
  const out = [];
  for (const item of arr) {
    const t = String(item ?? '').trim().replace(/\s+/g, ' ').slice(0, 48);
    if (!t) continue;
    const low = t.toLowerCase();
    if (seen.has(low)) continue;
    seen.add(low);
    out.push(t);
    if (out.length >= 20) break;
  }
  return out;
}

function parseTagsColumn(raw) {
  return normalizeTags(raw);
}

function slugify(s, fallback = 'visual') {
  const clean = String(s || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  return clean || fallback;
}

function autoSettingKey(userId) {
  return `memory_auto_enabled:${Number(userId)}`;
}

export function isAutoMemoryEnabled(userId) {
  if (userId == null) return true;
  const val = getSetting(autoSettingKey(userId));
  if (val == null || val === '') return true; // enabled by default
  return val !== '0' && val !== 'false';
}

export function setAutoMemoryEnabled(userId, enabled) {
  setSetting(autoSettingKey(userId), enabled ? '1' : '0');
  return isAutoMemoryEnabled(userId);
}

function decorateRow(row, store) {
  if (!row) return null;
  const kind = MEMORY_KINDS.includes(row.kind) ? row.kind : 'text';
  const hasImage = !!(row.image_path && fs.existsSync(row.image_path));
  const pid = row.project_id != null ? Number(row.project_id) : null;
  return {
    id: row.id,
    store,
    kind,
    scope: pid ? 'project' : 'global',
    project_id: pid,
    key: row.key || null,
    category: row.category || 'general',
    content: row.content,
    tags: parseTagsColumn(row.tags),
    has_image: hasImage,
    image_url: hasImage ? `/api/memories/${store}/${row.id}/image` : null,
    image_mime: row.image_mime || null,
    source_conversation_id: row.source_conversation_id ?? null,
    created_at: row.created_at,
    updated_at: row.updated_at
  };
}

function isMediaReferenced(imagePath) {
  if (!imagePath) return false;
  const m = db.prepare('SELECT 1 FROM manual_memories WHERE image_path = ? LIMIT 1').get(imagePath);
  if (m) return true;
  const a = db.prepare('SELECT 1 FROM auto_memories WHERE image_path = ? LIMIT 1').get(imagePath);
  return !!a;
}

function cleanupOrphanedMedia(imagePath) {
  if (!imagePath) return;
  try {
    const vault = path.resolve(memoryMediaRoot());
    const abs = path.resolve(imagePath);
    const rel = path.relative(vault, abs);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return;
    if (isMediaReferenced(imagePath)) return;
    if (fs.existsSync(abs)) fs.unlinkSync(abs);
  } catch { /* best-effort cleanup */ }
}

/**
 * Copy or write an image into the user's persistent memory vault so it survives
 * across all conversations and sandbox restrictions.
 */
export function persistMemoryImage(userId, { sourcePath = null, dataBase64 = null, dataUrl = null, mime = null, filenameHint = 'image' } = {}) {
  const uid = Number(userId);
  if (!Number.isFinite(uid) || uid <= 0) throw new Error('valid user_id is required');

  let buf = null;
  let resolvedMime = (mime || '').toLowerCase().trim();
  let ext = '';

  if (sourcePath) {
    const abs = path.resolve(String(sourcePath));
    if (!fs.existsSync(abs)) throw new Error(`Image file not found: ${sourcePath}`);
    const st = fs.statSync(abs);
    if (!st.isFile()) throw new Error(`Not a file: ${sourcePath}`);
    if (st.size > MAX_IMAGE_BYTES) throw new Error(`Image is too large (max ${Math.round(MAX_IMAGE_BYTES / 1048576)} MB).`);
    ext = path.extname(abs).toLowerCase();
    resolvedMime = resolvedMime || EXT_TO_MIME[ext] || '';
    if (!resolvedMime || !MIME_TO_EXT[resolvedMime]) {
      throw new Error(`Unsupported image format "${ext || 'unknown'}". Supported: PNG, JPG, WEBP, GIF, BMP.`);
    }
    ext = MIME_TO_EXT[resolvedMime];
    buf = fs.readFileSync(abs);
  } else if (dataUrl) {
    const raw = String(dataUrl).trim();
    if (!raw.startsWith('data:')) throw new Error('Invalid image data URL.');
    const comma = raw.indexOf(',');
    if (comma === -1) throw new Error('Malformed image data URL.');
    const header = raw.slice(5, comma);
    const isB64 = /;base64$/i.test(header);
    resolvedMime = header.replace(/;base64$/i, '').trim().toLowerCase() || 'image/png';
    if (!MIME_TO_EXT[resolvedMime]) throw new Error(`Unsupported image MIME "${resolvedMime}".`);
    ext = MIME_TO_EXT[resolvedMime];
    const payload = raw.slice(comma + 1);
    buf = isB64 ? Buffer.from(payload, 'base64') : Buffer.from(decodeURIComponent(payload), 'utf8');
  } else if (dataBase64) {
    const cleanB64 = String(dataBase64).replace(/^data:[^,]+,/, '').trim();
    if (!cleanB64) throw new Error('Image data is empty.');
    buf = Buffer.from(cleanB64, 'base64');
    if (!resolvedMime) {
      const hintExt = path.extname(String(filenameHint || '')).toLowerCase();
      resolvedMime = EXT_TO_MIME[hintExt] || 'image/png';
    }
    if (!MIME_TO_EXT[resolvedMime]) resolvedMime = 'image/png';
    ext = MIME_TO_EXT[resolvedMime];
  } else {
    throw new Error('Provide sourcePath, dataBase64, or dataUrl for a visual memory.');
  }

  if (!buf || !buf.length) throw new Error('Image data is empty.');
  if (buf.length > MAX_IMAGE_BYTES) {
    throw new Error(`Image is too large (max ${Math.round(MAX_IMAGE_BYTES / 1048576)} MB).`);
  }

  const userDir = path.join(memoryMediaRoot(), String(uid));
  fs.mkdirSync(userDir, { recursive: true });
  const stem = slugify(path.basename(String(filenameHint || 'visual'), path.extname(String(filenameHint || ''))), 'visual');
  const fileName = `${Date.now()}-${crypto.randomBytes(4).toString('hex')}-${stem}${ext}`;
  const destAbs = path.join(userDir, fileName);
  fs.writeFileSync(destAbs, buf);
  return { imagePath: destAbs, imageMime: resolvedMime, bytes: buf.length };
}

function scopeWhereClause(scope, projectId) {
  const pid = projectId != null && Number.isFinite(Number(projectId)) && Number(projectId) > 0
    ? Number(projectId)
    : null;
  if (scope === 'global') return { sql: 'AND project_id IS NULL', params: [] };
  if (scope === 'project') {
    if (!pid) return { sql: 'AND 1 = 0', params: [] };
    return { sql: 'AND project_id = ?', params: [pid] };
  }
  if (pid) return { sql: 'AND (project_id IS NULL OR project_id = ?)', params: [pid] };
  return { sql: '', params: [] };
}

function queryStore(userId, store, { query = '', kind = 'all', scope = 'all', projectId = null } = {}) {
  const table = TABLE_FOR[store];
  const q = String(query || '').trim().toLowerCase();
  const k = normalizeKind(kind, { allowAll: true, fallback: 'all' });
  const sc = scopeWhereClause(scope, projectId);
  const rows = db
    .prepare(`SELECT * FROM ${table} WHERE user_id = ? ${sc.sql} ORDER BY id ASC`)
    .all(Number(userId), ...sc.params);

  const filtered = rows.filter((r) => {
    const rowKind = MEMORY_KINDS.includes(r.kind) ? r.kind : 'text';
    if (k === 'visuals' && !VISUAL_KINDS.includes(rowKind)) return false;
    if (k !== 'all' && k !== 'visuals' && rowKind !== k) return false;
    if (!q) return true;
    const hay = `${r.content || ''} ${r.category || ''} ${r.key || ''} ${r.tags || ''} ${rowKind}`.toLowerCase();
    const tokens = q.split(/\s+/).filter(Boolean);
    return tokens.every((tok) => hay.includes(tok));
  });
  return filtered.map((r) => decorateRow(r, store));
}

export function listMemories(userId, { store = 'all', query = '', kind = 'all', scope = 'all', projectId = null } = {}) {
  const uid = Number(userId);
  const s = normalizeStore(store, { allowAll: true, fallback: 'all' });
  if (!s) throw new Error('store must be "manual", "auto", or "all"');
  const scName = normalizeScope(scope, { allowAll: true, fallback: 'all' });
  const pid = projectId != null && Number.isFinite(Number(projectId)) && Number(projectId) > 0
    ? Number(projectId)
    : null;

  const manual = (s === 'all' || s === 'manual') ? queryStore(uid, 'manual', { query, kind, scope: scName, projectId: pid }) : [];
  const auto = (s === 'all' || s === 'auto') ? queryStore(uid, 'auto', { query, kind, scope: scName, projectId: pid }) : [];

  const scAll = scopeWhereClause('all', pid);
  const manualTotal = db.prepare(`SELECT COUNT(*) AS n FROM manual_memories WHERE user_id = ? ${scAll.sql}`).get(uid, ...scAll.params).n;
  const autoTotal = db.prepare(`SELECT COUNT(*) AS n FROM auto_memories WHERE user_id = ? ${scAll.sql}`).get(uid, ...scAll.params).n;
  const visualManual = db.prepare(`SELECT COUNT(*) AS n FROM manual_memories WHERE user_id = ? ${scAll.sql} AND kind != 'text'`).get(uid, ...scAll.params).n;
  const visualAuto = db.prepare(`SELECT COUNT(*) AS n FROM auto_memories WHERE user_id = ? ${scAll.sql} AND kind != 'text'`).get(uid, ...scAll.params).n;

  const projManual = pid ? db.prepare('SELECT COUNT(*) AS n FROM manual_memories WHERE user_id = ? AND project_id = ?').get(uid, pid).n : 0;
  const projAuto = pid ? db.prepare('SELECT COUNT(*) AS n FROM auto_memories WHERE user_id = ? AND project_id = ?').get(uid, pid).n : 0;
  const projRow = pid ? db.prepare('SELECT title FROM conversations WHERE id = ? AND user_id = ?').get(pid, uid) : null;

  return {
    manual,
    auto,
    auto_enabled: isAutoMemoryEnabled(uid),
    project_id: pid,
    project_title: projRow?.title || null,
    counts: {
      manual: manualTotal,
      auto: autoTotal,
      total: manualTotal + autoTotal,
      visual: visualManual + visualAuto
    },
    project_counts: {
      manual: projManual,
      auto: projAuto,
      total: projManual + projAuto
    }
  };
}

/** Fetch raw DB row (including vault image_path) for an owned memory. */
export function getMemoryRaw(userId, store, id) {
  const uid = Number(userId);
  const s = normalizeStore(store, { allowAll: false, fallback: null });
  if (!s) return null;
  const table = TABLE_FOR[s];
  return db.prepare(`SELECT * FROM ${table} WHERE id = ? AND user_id = ?`).get(Number(id), uid) || null;
}

export function saveMemory(userId, {
  store = 'manual',
  content,
  category = 'general',
  kind = 'text',
  tags = null,
  key = null,
  imagePath = null,
  imageMime = null,
  imageSourcePath = null,
  imageBase64 = null,
  imageDataUrl = null,
  imageFilename = null,
  sourceConversationId = null,
  projectId = null
} = {}) {
  const uid = Number(userId);
  if (!Number.isFinite(uid) || uid <= 0) throw new Error('valid user_id is required');
  const s = normalizeStore(store, { allowAll: false, fallback: 'manual' });
  if (!s) throw new Error('store must be "manual" or "auto"');

  if (s === 'auto' && !isAutoMemoryEnabled(uid)) {
    return { ok: false, skipped: true, reason: 'Automatic memory is disabled in Memory settings.' };
  }

  const text = normalizeContent(content);
  if (!text) throw new Error('content is required');
  if (text.length > MAX_CONTENT_CHARS) {
    throw new Error(`Memory content is too long (max ${MAX_CONTENT_CHARS} characters).`);
  }

  let resolvedKind = normalizeKind(kind, { allowAll: false, fallback: 'text' });
  let savedImgPath = imagePath || null;
  let savedImgMime = imageMime || null;

  if (!savedImgPath && (imageSourcePath || imageBase64 || imageDataUrl)) {
    const persisted = persistMemoryImage(uid, {
      sourcePath: imageSourcePath,
      dataBase64: imageBase64,
      dataUrl: imageDataUrl,
      mime: imageMime,
      filenameHint: imageFilename || key || resolvedKind || 'visual'
    });
    savedImgPath = persisted.imagePath;
    savedImgMime = persisted.imageMime;
    if (resolvedKind === 'text') resolvedKind = 'image';
  }

  const cat = normalizeCategory(category || (resolvedKind === 'face' ? 'person' : 'general'));
  const normKey = normalizeKey(key);
  const normTags = normalizeTags(tags);
  const tagsJson = normTags.length ? JSON.stringify(normTags) : null;
  const pid = projectId != null && Number.isFinite(Number(projectId)) && Number(projectId) > 0
    ? Number(projectId)
    : null;
  const table = TABLE_FOR[s];

  // Dedupe by normalized key first, then by exact case-insensitive content within the same store + kind + project scope.
  let existing = null;
  if (normKey) {
    existing = pid
      ? db.prepare(`SELECT * FROM ${table} WHERE user_id = ? AND project_id = ? AND key = ? LIMIT 1`).get(uid, pid, normKey)
      : db.prepare(`SELECT * FROM ${table} WHERE user_id = ? AND project_id IS NULL AND key = ? LIMIT 1`).get(uid, normKey);
  }
  if (!existing) {
    existing = pid
      ? db.prepare(`SELECT * FROM ${table} WHERE user_id = ? AND project_id = ? AND kind = ? AND lower(trim(content)) = lower(trim(?)) LIMIT 1`).get(uid, pid, resolvedKind, text)
      : db.prepare(`SELECT * FROM ${table} WHERE user_id = ? AND project_id IS NULL AND kind = ? AND lower(trim(content)) = lower(trim(?)) LIMIT 1`).get(uid, resolvedKind, text);
  }

  if (existing) {
    const prevImg = existing.image_path;
    const nextImg = savedImgPath || existing.image_path || null;
    const nextMime = savedImgMime || existing.image_mime || null;
    const mergedTags = normTags.length
      ? JSON.stringify(normalizeTags([...parseTagsColumn(existing.tags), ...normTags]))
      : existing.tags;

    db.prepare(
      `UPDATE ${table}
       SET content = ?, category = ?, kind = ?, tags = ?,
           key = COALESCE(?, key),
           image_path = ?, image_mime = ?,
           source_conversation_id = COALESCE(?, source_conversation_id),
           updated_at = datetime('now')
       WHERE id = ? AND user_id = ?`
    ).run(text, cat, resolvedKind, mergedTags, normKey, nextImg, nextMime, sourceConversationId ?? null, existing.id, uid);

    if (prevImg && nextImg && prevImg !== nextImg) {
      cleanupOrphanedMedia(prevImg);
    }
    const updated = db.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(existing.id);
    return { ok: true, created: false, updated: true, memory: decorateRow(updated, s) };
  }

  const info = db
    .prepare(
      `INSERT INTO ${table} (user_id, project_id, key, category, kind, content, tags, image_path, image_mime, source_conversation_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(uid, pid, normKey, cat, resolvedKind, text, tagsJson, savedImgPath, savedImgMime, sourceConversationId ?? null);

  // Enforce per-store cap by trimming oldest entries if exceeded.
  const limit = s === 'manual' ? MAX_MANUAL_ITEMS : MAX_AUTO_ITEMS;
  const count = db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE user_id = ?`).get(uid).n;
  if (count > limit) {
    const excess = count - limit;
    const victims = db.prepare(
      `SELECT id, image_path FROM ${table} WHERE user_id = ? ORDER BY updated_at ASC, id ASC LIMIT ?`
    ).all(uid, excess);
    for (const v of victims) {
      db.prepare(`DELETE FROM ${table} WHERE id = ?`).run(v.id);
      if (v.image_path) cleanupOrphanedMedia(v.image_path);
    }
  }

  const created = db.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(info.lastInsertRowid);
  return { ok: true, created: true, updated: false, memory: decorateRow(created, s) };
}

export function updateMemory(userId, store, id, { content, category, key, kind, tags } = {}) {
  const uid = Number(userId);
  const s = normalizeStore(store, { allowAll: false, fallback: null });
  if (!s) throw new Error('store must be "manual" or "auto"');
  const table = TABLE_FOR[s];
  const existing = db.prepare(`SELECT * FROM ${table} WHERE id = ? AND user_id = ?`).get(Number(id), uid);
  if (!existing) return null;

  const nextContent = content !== undefined ? normalizeContent(content) : existing.content;
  if (!nextContent) throw new Error('content cannot be empty');
  if (nextContent.length > MAX_CONTENT_CHARS) {
    throw new Error(`Memory content is too long (max ${MAX_CONTENT_CHARS} characters).`);
  }
  const nextCat = category !== undefined ? normalizeCategory(category) : existing.category;
  const nextKey = key !== undefined ? normalizeKey(key) : existing.key;
  const nextKind = kind !== undefined ? normalizeKind(kind, { allowAll: false, fallback: existing.kind || 'text' }) : (existing.kind || 'text');
  const nextTags = tags !== undefined ? (normalizeTags(tags).length ? JSON.stringify(normalizeTags(tags)) : null) : existing.tags;

  db.prepare(
    `UPDATE ${table} SET content = ?, category = ?, kind = ?, tags = ?, key = ?, updated_at = datetime('now')
     WHERE id = ? AND user_id = ?`
  ).run(nextContent, nextCat, nextKind, nextTags, nextKey, existing.id, uid);

  const row = db.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(existing.id);
  return decorateRow(row, s);
}

export function deleteMemory(userId, store, id) {
  const uid = Number(userId);
  const s = normalizeStore(store, { allowAll: false, fallback: null });
  if (!s) throw new Error('store must be "manual" or "auto"');
  const table = TABLE_FOR[s];
  const existing = db.prepare(`SELECT id, image_path FROM ${table} WHERE id = ? AND user_id = ?`).get(Number(id), uid);
  if (!existing) return false;
  const info = db.prepare(`DELETE FROM ${table} WHERE id = ? AND user_id = ?`).run(existing.id, uid);
  if (existing.image_path) cleanupOrphanedMedia(existing.image_path);
  return info.changes > 0;
}

/** Promote an auto memory (text or visual) into the manual store and remove the auto copy. */
export function promoteAutoToManual(userId, autoId) {
  const uid = Number(userId);
  const row = db.prepare('SELECT * FROM auto_memories WHERE id = ? AND user_id = ?').get(Number(autoId), uid);
  if (!row) return null;
  const saved = saveMemory(uid, {
    store: 'manual',
    content: row.content,
    category: row.category,
    kind: row.kind || 'text',
    tags: parseTagsColumn(row.tags),
    key: row.key,
    imagePath: row.image_path || null,
    imageMime: row.image_mime || null,
    sourceConversationId: row.source_conversation_id,
    projectId: row.project_id ?? null
  });
  db.prepare('DELETE FROM auto_memories WHERE id = ? AND user_id = ?').run(row.id, uid);
  // Only delete if manual didn't keep referencing the file (e.g. if overwritten).
  if (row.image_path) cleanupOrphanedMedia(row.image_path);
  return saved.memory;
}

/**
 * Search remembered visual items (faces, objects, images) with relevance scoring
 * across key/name, tags, description, category, and kind.
 */
export function findVisualMemories(userId, { store = 'all', kind = 'all', query = '', scope = 'all', projectId = null } = {}) {
  const uid = Number(userId);
  const s = normalizeStore(store, { allowAll: true, fallback: 'all' });
  if (!s) throw new Error('store must be "manual", "auto", or "all"');
  const k = normalizeKind(kind, { allowAll: true, fallback: 'all' });
  const scName = normalizeScope(scope, { allowAll: true, fallback: 'all' });
  const pid = projectId != null && Number.isFinite(Number(projectId)) && Number(projectId) > 0
    ? Number(projectId)
    : null;
  const sc = scopeWhereClause(scName, pid);
  const stores = s === 'all' ? ['manual', 'auto'] : [s];
  const q = String(query || '').trim().toLowerCase();
  const tokens = q ? q.split(/[\s,]+/).filter(Boolean) : [];

  const matches = [];
  for (const st of stores) {
    const table = TABLE_FOR[st];
    const rows = db
      .prepare(`SELECT * FROM ${table} WHERE user_id = ? ${sc.sql} AND kind != 'text' AND image_path IS NOT NULL ORDER BY id DESC`)
      .all(uid, ...sc.params);
    for (const r of rows) {
      if (!r.image_path || !fs.existsSync(r.image_path)) continue;
      if (k !== 'all' && k !== 'visuals' && r.kind !== k) continue;
      const tags = parseTagsColumn(r.tags);
      const keyLow = String(r.key || '').toLowerCase();
      const contentLow = String(r.content || '').toLowerCase();
      const tagsLow = tags.map((t) => t.toLowerCase());
      const kindLow = String(r.kind || '').toLowerCase();
      const catLow = String(r.category || '').toLowerCase();

      let score = st === 'manual' ? 2 : 1; // manual slightly prioritized on ties
      if (pid && Number(r.project_id) === pid) score += 3; // current project visuals prioritized on ties
      if (tokens.length) {
        let matchedTokens = 0;
        for (const tok of tokens) {
          let hit = false;
          if (keyLow === tok) { score += 12; hit = true; }
          else if (keyLow.includes(tok)) { score += 7; hit = true; }
          if (tagsLow.some((t) => t === tok)) { score += 10; hit = true; }
          else if (tagsLow.some((t) => t.includes(tok))) { score += 5; hit = true; }
          if (kindLow === tok) { score += 4; hit = true; }
          if (catLow === tok) { score += 3; hit = true; }
          if (contentLow.includes(tok)) { score += 4; hit = true; }
          if (hit) matchedTokens++;
        }
        if (matchedTokens === 0) continue;
        if (matchedTokens === tokens.length) score += 10;
      }
      matches.push({ score, row: r, store: st, memory: decorateRow(r, st) });
    }
  }

  matches.sort((a, b) => b.score - a.score || b.row.id - a.row.id);
  return matches.map((m) => ({ ...m.memory, _image_path: m.row.image_path }));
}

/**
 * Copy a remembered visual image into a conversation's working folder
 * (`<targetDir>/memory_refs/<slug>.<ext>`) so restricted-mode tools and media
 * generators (`qwen_image`, `minimax_video`, `files`) can use it immediately.
 */
export function stageVisualMemoryToDir(userId, { id = null, store = 'all', query = '', kind = 'all', scope = 'all', projectId = null, targetDir }) {
  const uid = Number(userId);
  if (!targetDir) throw new Error('targetDir is required to stage a visual memory');

  let picked = null;
  let pickedStore = null;

  if (id != null && Number.isFinite(Number(id)) && Number(id) > 0) {
    const s = normalizeStore(store, { allowAll: true, fallback: 'all' });
    const stores = s === 'all' ? ['manual', 'auto'] : [s];
    for (const st of stores) {
      const row = getMemoryRaw(uid, st, Number(id));
      if (row && row.image_path && fs.existsSync(row.image_path)) {
        picked = row;
        pickedStore = st;
        break;
      }
    }
    if (!picked) throw new Error(`Visual memory #${id} not found.`);
  } else if (String(query || '').trim()) {
    const hits = findVisualMemories(uid, { store, kind, query, scope, projectId });
    if (!hits.length) throw new Error(`No remembered image/face/object matched "${query}".`);
    pickedStore = hits[0].store;
    picked = getMemoryRaw(uid, pickedStore, hits[0].id);
  } else {
    throw new Error('Provide either id or query to select a visual memory.');
  }

  if (!picked?.image_path || !fs.existsSync(picked.image_path)) {
    throw new Error(`Image file for visual memory #${picked?.id || id} is missing on disk.`);
  }

  const ext = path.extname(picked.image_path).toLowerCase() || MIME_TO_EXT[picked.image_mime] || '.png';
  const nameSlug = slugify(picked.key || picked.content.slice(0, 32), `${picked.kind || 'visual'}-${picked.id}`);
  const fileName = `mem-${pickedStore}-${picked.id}-${nameSlug}${ext}`;
  const refsDir = path.join(path.resolve(targetDir), 'memory_refs');
  fs.mkdirSync(refsDir, { recursive: true });
  const destAbs = path.join(refsDir, fileName);

  const srcStat = fs.statSync(picked.image_path);
  let needCopy = true;
  if (fs.existsSync(destAbs)) {
    try {
      const dstStat = fs.statSync(destAbs);
      if (dstStat.size === srcStat.size) needCopy = false;
    } catch { /* re-copy */ }
  }
  if (needCopy) fs.copyFileSync(picked.image_path, destAbs);

  const relPath = `memory_refs/${fileName}`;
  return {
    memory: decorateRow(picked, pickedStore),
    path: destAbs,
    rel_path: relPath,
    name: fileName,
    size: srcStat.size,
    mime: picked.image_mime || EXT_TO_MIME[ext] || 'image/png'
  };
}

/** Forget memories by id or substring query in one or both stores. */
export function forgetMatchingMemories(userId, { store = 'all', id = null, query = '', scope = 'all', projectId = null } = {}) {
  const uid = Number(userId);
  const s = normalizeStore(store, { allowAll: true, fallback: 'all' });
  if (!s) throw new Error('store must be "manual", "auto", or "all"');
  const scName = normalizeScope(scope, { allowAll: true, fallback: 'all' });
  const sc = scopeWhereClause(scName, projectId);
  const targets = s === 'all' ? ['manual', 'auto'] : [s];
  const removed = [];

  if (id != null && Number.isFinite(Number(id)) && Number(id) > 0) {
    for (const st of targets) {
      const table = TABLE_FOR[st];
      const hit = db.prepare(`SELECT * FROM ${table} WHERE id = ? AND user_id = ?`).get(Number(id), uid);
      if (hit) {
        const dec = decorateRow(hit, st);
        db.prepare(`DELETE FROM ${table} WHERE id = ? AND user_id = ?`).run(hit.id, uid);
        if (hit.image_path) cleanupOrphanedMedia(hit.image_path);
        removed.push(dec);
        if (s !== 'all') break;
      }
    }
    return { removed, count: removed.length };
  }

  const q = String(query || '').trim().toLowerCase();
  if (!q) throw new Error('Provide either id or query to forget a memory (or use clear_memories to wipe a store).');

  for (const st of targets) {
    const table = TABLE_FOR[st];
    const rows = db.prepare(`SELECT * FROM ${table} WHERE user_id = ? ${sc.sql}`).all(uid, ...sc.params);
    for (const r of rows) {
      const hay = `${r.content || ''} ${r.key || ''} ${r.category || ''} ${r.tags || ''} ${r.kind || ''}`.toLowerCase();
      if (hay.includes(q)) {
        const dec = decorateRow(r, st);
        db.prepare(`DELETE FROM ${table} WHERE id = ? AND user_id = ?`).run(r.id, uid);
        if (r.image_path) cleanupOrphanedMedia(r.image_path);
        removed.push(dec);
      }
    }
  }
  return { removed, count: removed.length };
}

export function clearMemories(userId, store = 'all', { scope = 'all', projectId = null } = {}) {
  const uid = Number(userId);
  const s = normalizeStore(store, { allowAll: true, fallback: 'all' });
  if (!s) throw new Error('store must be "manual", "auto", or "all"');
  const scName = normalizeScope(scope, { allowAll: true, fallback: 'all' });
  const sc = scopeWhereClause(scName, projectId);
  let manualCleared = 0;
  let autoCleared = 0;
  const mediaToCheck = [];

  if (s === 'all' || s === 'manual') {
    for (const r of db.prepare(`SELECT image_path FROM manual_memories WHERE user_id = ? ${sc.sql} AND image_path IS NOT NULL`).all(uid, ...sc.params)) {
      mediaToCheck.push(r.image_path);
    }
    manualCleared = db.prepare(`DELETE FROM manual_memories WHERE user_id = ? ${sc.sql}`).run(uid, ...sc.params).changes;
  }
  if (s === 'all' || s === 'auto') {
    for (const r of db.prepare(`SELECT image_path FROM auto_memories WHERE user_id = ? ${sc.sql} AND image_path IS NOT NULL`).all(uid, ...sc.params)) {
      mediaToCheck.push(r.image_path);
    }
    autoCleared = db.prepare(`DELETE FROM auto_memories WHERE user_id = ? ${sc.sql}`).run(uid, ...sc.params).changes;
  }
  for (const p of mediaToCheck) cleanupOrphanedMedia(p);

  return {
    ok: true,
    store: s,
    scope: scName,
    manual_cleared: manualCleared,
    auto_cleared: autoCleared,
    total_cleared: manualCleared + autoCleared
  };
}

/**
 * Build the persistent memory block appended to the system prompt.
 * Includes account-wide Global memories plus Project memories shared across the
 * active project's main chat and all of its sub-chats.
 * Items are ordered oldest-first (`id ASC`) so appending new memories keeps the
 * existing prefix stable for KV caching.
 */
export function buildMemorySystemBlock(userId, { hasMemoryTools = true, conversationId = null } = {}) {
  if (userId == null) return '';
  const uid = Number(userId);
  if (!Number.isFinite(uid) || uid <= 0) return '';

  const projectId = conversationId ? resolveProjectRootId(conversationId) : null;
  const projRow = projectId
    ? db.prepare('SELECT id, title FROM conversations WHERE id = ? AND user_id = ?').get(projectId, uid)
    : null;
  const activeProjId = projRow ? Number(projRow.id) : null;

  const autoEnabled = isAutoMemoryEnabled(uid);
  const globalManual = db
    .prepare('SELECT id, key, category, kind, content, tags, image_path FROM manual_memories WHERE user_id = ? AND project_id IS NULL ORDER BY id ASC LIMIT ?')
    .all(uid, MAX_PROMPT_MANUAL);
  const globalAuto = db
    .prepare('SELECT id, key, category, kind, content, tags, image_path FROM auto_memories WHERE user_id = ? AND project_id IS NULL ORDER BY id ASC LIMIT ?')
    .all(uid, MAX_PROMPT_AUTO);

  const projManual = activeProjId
    ? db.prepare('SELECT id, key, category, kind, content, tags, image_path FROM manual_memories WHERE user_id = ? AND project_id = ? ORDER BY id ASC LIMIT ?')
        .all(uid, activeProjId, MAX_PROMPT_MANUAL)
    : [];
  const projAuto = activeProjId
    ? db.prepare('SELECT id, key, category, kind, content, tags, image_path FROM auto_memories WHERE user_id = ? AND project_id = ? ORDER BY id ASC LIMIT ?')
        .all(uid, activeProjId, MAX_PROMPT_AUTO)
    : [];

  if (!hasMemoryTools && !globalManual.length && !globalAuto.length && !projManual.length && !projAuto.length) return '';

  const lines = ['[Persistent Memory — Global & Project Memory]'];
  if (hasMemoryTools) {
    lines.push(
      'You have two persistent memory stores ("manual" = explicitly requested by the user; "auto" = learned automatically) across two scopes:',
      '- **Global scope (`scope: "global"`)**: Shared across ALL conversations in the user\'s account.',
      activeProjId
        ? `- **Project scope (\`scope: "project"\`, current project "${projRow.title || 'Project'}")**: Shared across this main/project chat AND all of its sub-chats (isolated from unrelated projects). Use \`scope: "project"\` whenever remembering project decisions, architecture, characters, scenes, or assets specific to this project and its sub-chats.`
        : '- **Project scope (`scope: "project"`)**: Shared across a main/project chat and all of its sub-chats.',
      '- Text memories: Call `memory__save_memory` with `store: "manual"` (when asked) or `store: "auto"`, and set `scope` to `"project"` or `"global"`.',
      '- Visual memories (images, faces, objects): Call `memory__remember_visual` with `store`, `scope` (`"project"` or `"global"`), `kind` (`"face"` | `"object"` | `"image"`), `name`, rich `description`, `tags`, and `image_path` (or `"latest"`).',
      autoEnabled
        ? '- Automatic memory is ENABLED: proactively save durable global preferences with `store: "auto", scope: "global"` and recurring project facts/characters/assets with `store: "auto", scope: "project"`.'
        : '- Automatic memory is currently DISABLED by the user: do NOT save with `store: "auto"`. Only save with `store: "manual"` when explicitly asked.',
      '- Finding & using remembered visuals: Call `memory__find_visual_memories` or `memory__use_visual_memory(id/query)` to stage a remembered image into the current chat workspace (`memory_refs/...`).',
      '- Forgetting/clearing: When asked to forget or clear memory, call `memory__forget_memory` or `memory__clear_memories`.'
    );
  }

  let budget = MAX_PROMPT_CHARS;
  const formatEntries = (rows, store) => {
    const out = [];
    for (const r of rows) {
      const kind = MEMORY_KINDS.includes(r.kind) ? r.kind : 'text';
      const isVisual = kind !== 'text' && r.image_path && fs.existsSync(r.image_path);
      const kindTag = isVisual ? `[${kind.toUpperCase()} IMAGE] ` : '';
      const catTag = r.category && r.category !== 'general' ? `[${r.category}] ` : '';
      const keyPart = r.key ? `(${r.key}) ` : '';
      const tags = parseTagsColumn(r.tags);
      const tagsPart = tags.length ? ` [tags: ${tags.join(', ')}]` : '';
      const hint = isVisual ? ` -> call memory__use_visual_memory(id=${r.id}, store="${store}") to use image` : '';
      const line = `- [#${r.id}] ${kindTag}${catTag}${keyPart}${r.content}${tagsPart}${hint}`;
      if (line.length > budget) break;
      budget -= line.length + 1;
      out.push(line);
    }
    return out;
  };

  if (projManual.length || projAuto.length) {
    lines.push('', `Project Memory ("${projRow.title || 'Project'}" — shared across main chat & all sub-chats):`);
    if (projManual.length) {
      lines.push('Manual (project):');
      lines.push(...formatEntries(projManual, 'manual'));
    }
    if (projAuto.length) {
      lines.push('Auto (project):');
      lines.push(...formatEntries(projAuto, 'auto'));
    }
  }
  if (globalManual.length) {
    lines.push('', 'Global Manual Memory (user-saved — follow these reliably across all chats):');
    lines.push(...formatEntries(globalManual, 'manual'));
  }
  if (globalAuto.length) {
    lines.push('', 'Global Auto Memory (automatically learned across all chats):');
    lines.push(...formatEntries(globalAuto, 'auto'));
  }

  return lines.join('\n');
}
