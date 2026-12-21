import { Router } from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { db, DEFAULT_WORKDIR, POLICY_DEFAULTS, defaultChatWorkdir, syncDefaultChatWorkdir } from '../db.js';
import { normalizeEffort, runtimeConfig } from '../services/openai.js';
import { generateTitle, contextStatus } from '../services/context.js';
import { loadConversation } from '../services/chatService.js';
import { listConversationChanges } from '../services/fileChanges.js';
import { ensureServerConnected, disconnectIfUnused, isServerGloballyEnabled } from '../services/mcpManager.js';

const router = Router();

const APPROVAL_MODES = ['ask', 'auto'];
const ACCESS_MODES = ['restricted', 'full'];
const PYTHON_ENV_MODES = ['venv', 'global'];
/** The per-chat tool policy every conversation carries. */
const POLICY_COLUMNS = [
  'workdir',
  'approval_mode',
  'file_access',
  'shell_access',
  'files_enabled',
  'shell_enabled',
  'python_enabled',
  'python_env_mode',
  'mcp_disabled',
  'mcp_enabled'
];

function parseServerNamesField(raw, fieldName) {
  let list = [];
  if (raw !== null && raw !== '') {
    if (Array.isArray(raw)) {
      list = raw;
    } else if (typeof raw === 'string') {
      try {
        list = JSON.parse(raw);
      } catch {
        return { error: `${fieldName} must be an array of MCP server names` };
      }
      if (!Array.isArray(list)) return { error: `${fieldName} must be an array of MCP server names` };
    } else {
      return { error: `${fieldName} must be an array of MCP server names` };
    }
  }
  const names = [...new Set(list.map((n) => String(n ?? '').trim()).filter(Boolean))];
  const known = new Set(db.prepare('SELECT name FROM mcp_servers').all().map((r) => r.name));
  const unknown = names.find((n) => !known.has(n));
  if (unknown) return { error: `Unknown MCP server: ${unknown}` };
  return { names };
}

function storedServerSet(raw) {
  if (!raw) return new Set();
  try {
    const v = typeof raw === 'string' ? JSON.parse(raw) : raw;
    return new Set(Array.isArray(v) ? v.map((n) => String(n ?? '').trim()).filter(Boolean) : []);
  } catch {
    return new Set();
  }
}

/**
 * Validate the per-chat policy fields present in `body`, layered over `base`.
 * Returns `{ values }` or `{ error, status? }`.
 */
function policyFromBody(body, base, { isAdmin = false } = {}) {
  const out = { ...base };
  if (body.workdir !== undefined) {
    const raw = String(body.workdir || '').trim();
    if (!raw) return { error: 'workdir cannot be empty' };
    const p = path.resolve(raw);
    if (!fs.existsSync(p)) return { error: `Working folder does not exist: ${p}` };
    if (!fs.statSync(p).isDirectory()) return { error: `Working folder is not a directory: ${p}` };
    out.workdir = p;
  }
  if (body.approval_mode !== undefined) {
    const v = String(body.approval_mode);
    if (!APPROVAL_MODES.includes(v)) return { error: `approval_mode must be ${APPROVAL_MODES.join(' or ')}` };
    out.approval_mode = v;
  }
  if (body.file_access !== undefined) {
    const v = String(body.file_access);
    if (!ACCESS_MODES.includes(v)) return { error: `file_access must be ${ACCESS_MODES.join(' or ')}` };
    out.file_access = v;
  }
  if (body.shell_access !== undefined) {
    const v = String(body.shell_access);
    if (!ACCESS_MODES.includes(v)) return { error: `shell_access must be ${ACCESS_MODES.join(' or ')}` };
    out.shell_access = v;
  }
  for (const key of ['files_enabled', 'shell_enabled', 'python_enabled']) {
    if (body[key] !== undefined) out[key] = body[key] ? 1 : 0;
  }
  if (body.python_env_mode !== undefined) {
    const v = String(body.python_env_mode);
    if (!PYTHON_ENV_MODES.includes(v)) return { error: `python_env_mode must be ${PYTHON_ENV_MODES.join(' or ')}` };
    out.python_env_mode = v;
  }
  if (body.mcp_disabled !== undefined) {
    const parsed = parseServerNamesField(body.mcp_disabled, 'mcp_disabled');
    if (parsed.error) return { error: parsed.error };
    out.mcp_disabled = parsed.names.length ? JSON.stringify(parsed.names) : null;
  }
  if (body.mcp_enabled !== undefined) {
    const parsed = parseServerNamesField(body.mcp_enabled, 'mcp_enabled');
    if (parsed.error) return { error: parsed.error };
    const prevEnabled = storedServerSet(base.mcp_enabled);
    if (!isAdmin) {
      const forbidden = parsed.names.find((n) => !prevEnabled.has(n) && !isServerGloballyEnabled(n));
      if (forbidden) {
        return {
          status: 403,
          error: `Only an admin can enable "${forbidden}" while it is switched off in Settings.`
        };
      }
    }
    out.mcp_enabled = parsed.names.length ? JSON.stringify(parsed.names) : null;
  }
  // Keep mcp_disabled and mcp_enabled consistent.
  const disabledSet = storedServerSet(out.mcp_disabled);
  const enabledSet = storedServerSet(out.mcp_enabled);
  if (body.mcp_disabled !== undefined && body.mcp_enabled !== undefined) {
    const conflict = [...enabledSet].find((n) => disabledSet.has(n));
    if (conflict) return { error: `"${conflict}" cannot be in both mcp_enabled and mcp_disabled` };
  } else if (body.mcp_enabled !== undefined) {
    const prevEnabled = storedServerSet(base.mcp_enabled);
    for (const n of enabledSet) disabledSet.delete(n);
    out.mcp_disabled = disabledSet.size ? JSON.stringify([...disabledSet]) : null;
    for (const key of ['files', 'shell', 'python']) {
      if (enabledSet.has(key) && !prevEnabled.has(key) && body[`${key}_enabled`] === undefined) {
        out[`${key}_enabled`] = 1;
      }
    }
  } else if (body.mcp_disabled !== undefined) {
    for (const n of disabledSet) enabledSet.delete(n);
    out.mcp_enabled = enabledSet.size ? JSON.stringify([...enabledSet]) : null;
  }
  if (body.mcp_enabled === undefined) {
    const curEnabled = storedServerSet(out.mcp_enabled);
    let changed = false;
    for (const key of ['files', 'shell', 'python']) {
      if (body[`${key}_enabled`] !== undefined && !out[`${key}_enabled`] && curEnabled.delete(key)) {
        changed = true;
      }
    }
    if (changed) out.mcp_enabled = curEnabled.size ? JSON.stringify([...curEnabled]) : null;
  }
  return { values: out };
}

/** Fetch a conversation owned by the signed-in user (or null). */
function ownedConv(req, id) {
  return db.prepare('SELECT * FROM conversations WHERE id = ? AND user_id = ?').get(Number(id), req.user.id) || null;
}

function withPrompt(conv) {
  if (!conv) return conv;
  const prompt = conv.prompt_id
    ? db.prepare('SELECT id, name FROM system_prompts WHERE id = ?').get(conv.prompt_id)
    : null;
  return { ...conv, prompt_name: prompt?.name || null };
}

/** Parse a JSON-array column (messages.files) without throwing on bad data. */
function jsonArray(raw) {
  if (!raw) return [];
  try {
    const v = typeof raw === 'string' ? JSON.parse(raw) : raw;
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}

const MSG_COLS_FAST = `
  id, conversation_id, role, content,
  CASE WHEN image_url LIKE 'data:%' THEN '__inline__' ELSE image_url END AS image_url,
  tool_calls, tool_call_id, tokens, error, created_at,
  reasoning, duration_ms, prompt_tokens, completion_tokens,
  pp_tok_s, tg_tok_s, files, segments, token_detail,
  tool_duration_ms, tool_cancelled
`;

function formatMessagesForClient(convId, rows, inlineImages = false) {
  if (inlineImages) return rows;
  for (const m of rows) {
    if (m.image_url === '__inline__') {
      m.image_url = `/api/conversations/${convId}/messages/${m.id}/image`;
    }
  }
  return rows;
}

// GET /api/conversations
router.get('/', (req, res) => {
  const rows = db
    .prepare(
      `SELECT c.id, c.parent_id, c.title, c.prompt_id, c.model, c.image_url, c.workdir,
              c.approval_mode, c.file_access, c.shell_access,
              c.files_enabled, c.shell_enabled, c.python_enabled, c.python_env_mode, c.mcp_disabled, c.mcp_enabled,
              c.reasoning_effort, c.summarized_upto, c.pinned, c.user_id,
              c.created_at, c.updated_at,
              p.name AS prompt_name,
              (SELECT COUNT(*) FROM messages m WHERE m.conversation_id = c.id) AS message_count,
              coalesce(
                (SELECT substr(replace(coalesce(nullif(m.content, ''), m.error, ''), char(10), ' '), 1, 120)
                 FROM messages m WHERE m.conversation_id = c.id ORDER BY m.id DESC LIMIT 1),
                ''
              ) AS preview
       FROM conversations c
       LEFT JOIN system_prompts p ON p.id = c.prompt_id
       WHERE c.user_id = ?
       ORDER BY c.pinned DESC, datetime(c.updated_at) DESC, c.id DESC`
    )
    .all(req.user.id);
  res.json(rows);
});

// POST /api/conversations { parent_id?, title?, prompt_id?, model?, image_url?, workdir?, approval_mode?,
//                           file_access?, shell_access?, files_enabled?, shell_enabled? }
router.post('/', async (req, res) => {
  const { title, prompt_id, model, image_url, parent_id } = req.body || {};
  let parent = null;
  if (parent_id != null && parent_id !== '') {
    const pid = Number(parent_id);
    if (!Number.isInteger(pid) || pid <= 0) {
      return res.status(400).json({ error: 'parent_id must be a valid conversation id' });
    }
    parent = ownedConv(req, pid);
    if (!parent) return res.status(404).json({ error: 'parent conversation not found' });
  }
  const basePolicy = parent
    ? {
        workdir: parent.workdir || DEFAULT_WORKDIR,
        approval_mode: parent.approval_mode || POLICY_DEFAULTS.approval_mode,
        file_access: parent.file_access || POLICY_DEFAULTS.file_access,
        shell_access: parent.shell_access || POLICY_DEFAULTS.shell_access,
        files_enabled: parent.files_enabled ?? POLICY_DEFAULTS.files_enabled,
        shell_enabled: parent.shell_enabled ?? POLICY_DEFAULTS.shell_enabled,
        python_enabled: parent.python_enabled ?? POLICY_DEFAULTS.python_enabled,
        python_env_mode: parent.python_env_mode || POLICY_DEFAULTS.python_env_mode,
        mcp_disabled: parent.mcp_disabled ?? null,
        mcp_enabled: parent.mcp_enabled ?? null
      }
    : { ...POLICY_DEFAULTS, workdir: DEFAULT_WORKDIR };
  const { values, error, status } = policyFromBody(req.body || {}, basePolicy, { isAdmin: !!req.user.is_admin });
  if (error) return res.status(status || 400).json({ error });
  if (prompt_id != null && prompt_id !== '' && !promptExists(prompt_id)) {
    return res.status(400).json({ error: 'prompt_id does not exist' });
  }
  const explicitWorkdir = String(req.body?.workdir || '').trim() !== '';
  const convTitle = title && String(title).trim() ? String(title).trim() : 'New chat';
  const resolvedPromptId = prompt_id !== undefined
    ? (prompt_id !== null && prompt_id !== '' ? Number(prompt_id) : null)
    : (parent ? parent.prompt_id : defaultPromptId());
  const resolvedModel = model !== undefined ? (model || null) : (parent ? parent.model || null : null);
  const resolvedEffort = req.body?.reasoning_effort !== undefined
    ? normalizeEffort(req.body.reasoning_effort)
    : (parent ? parent.reasoning_effort || 'auto' : 'auto');

  const info = db
    .prepare(
      `INSERT INTO conversations
        (parent_id, title, prompt_id, model, image_url, workdir, approval_mode, file_access, shell_access, files_enabled, shell_enabled, python_enabled, python_env_mode, mcp_disabled, mcp_enabled, reasoning_effort, user_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      parent ? parent.id : null,
      convTitle,
      resolvedPromptId,
      resolvedModel,
      image_url || null,
      values.workdir,
      values.approval_mode,
      values.file_access,
      values.shell_access,
      values.files_enabled,
      values.shell_enabled,
      values.python_enabled,
      values.python_env_mode,
      values.mcp_disabled ?? null,
      values.mcp_enabled ?? null,
      resolvedEffort,
      req.user.id
    );
  // Without an explicit folder or parent project, give the chat its own auto-created
  // directory under the aitemp parent: {aitemp_root}/{chat id} - {chat title}.
  // Sub-chats inherit their parent project's working folder unless overridden.
  if (!explicitWorkdir && !parent) {
    const auto = defaultChatWorkdir(info.lastInsertRowid, convTitle);
    try {
      fs.mkdirSync(auto, { recursive: true });
      db.prepare('UPDATE conversations SET workdir = ? WHERE id = ?').run(auto, info.lastInsertRowid);
    } catch {
      // If the folder can't be created, keep the validated default workdir.
    }
  }
  const nextEnabled = storedServerSet(values.mcp_enabled);
  const nextDisabled = storedServerSet(values.mcp_disabled);
  for (const name of nextEnabled) {
    if (nextDisabled.has(name) || isServerGloballyEnabled(name)) continue;
    try {
      await ensureServerConnected(name);
    } catch (e) {
      console.warn(`[mcp] failed to connect per-chat server "${name}": ${e.message}`);
    }
  }
  res.status(201).json(withPrompt(db.prepare('SELECT * FROM conversations WHERE id = ?').get(info.lastInsertRowid)));
});

// GET /api/conversations/:id
// Supports optional pagination (?limit_turns=N) and bundled file changes (?include_changes=1)
// so large chats open in milliseconds instead of shipping thousands of rows or multi-MB base64 images.
router.get('/:id', (req, res) => {
  const conv = ownedConv(req, req.params.id);
  if (!conv) return res.status(404).json({ error: 'conversation not found' });

  const inlineImages = String(req.query.inline_images || '') === '1';
  const includeChanges = String(req.query.include_changes || '') === '1';
  const rawLimit = req.query.limit_turns != null && req.query.limit_turns !== ''
    ? Math.max(1, Math.min(500, Math.floor(Number(req.query.limit_turns))))
    : 0;
  const cols = inlineImages ? '*' : MSG_COLS_FAST;

  let messages;
  let pagination = null;
  let minMessageId = null;

  if (rawLimit > 0) {
    const totalMessages = db
      .prepare('SELECT COUNT(*) AS n FROM messages WHERE conversation_id = ?')
      .get(conv.id).n;
    const totalTurns = db
      .prepare("SELECT COUNT(*) AS n FROM messages WHERE conversation_id = ? AND role = 'user'")
      .get(conv.id).n;
    const recentUsers = db
      .prepare("SELECT id FROM messages WHERE conversation_id = ? AND role = 'user' ORDER BY id DESC LIMIT ?")
      .all(conv.id, rawLimit);

    if (totalTurns > rawLimit && recentUsers.length === rawLimit) {
      const startId = recentUsers[recentUsers.length - 1].id;
      minMessageId = startId;
      messages = db
        .prepare(`SELECT ${cols} FROM messages WHERE conversation_id = ? AND id >= ? ORDER BY id`)
        .all(conv.id, startId);
      const hiddenMessages = Math.max(0, totalMessages - messages.length);
      pagination = {
        total_messages: totalMessages,
        total_turns: totalTurns,
        hidden_turns: Math.max(0, totalTurns - rawLimit),
        hidden_messages: hiddenMessages,
        has_more: hiddenMessages > 0,
        earliest_id: messages.length ? messages[0].id : null
      };
    } else {
      messages = db
        .prepare(`SELECT ${cols} FROM messages WHERE conversation_id = ? ORDER BY id`)
        .all(conv.id);
      pagination = {
        total_messages: totalMessages,
        total_turns: totalTurns,
        hidden_turns: 0,
        hidden_messages: 0,
        has_more: false,
        earliest_id: messages.length ? messages[0].id : null
      };
    }
  } else {
    messages = db
      .prepare(`SELECT ${cols} FROM messages WHERE conversation_id = ? ORDER BY id`)
      .all(conv.id);
  }

  formatMessagesForClient(conv.id, messages, inlineImages);
  const ctx = contextStatus(conv, runtimeConfig({}));
  const payload = { ...withPrompt(conv), messages, context: ctx };
  if (pagination) payload.pagination = pagination;
  if (includeChanges) {
    payload.file_changes = listConversationChanges(conv.id, { minMessageId });
  }
  res.json(payload);
});

// GET /api/conversations/:id/messages?before_id=X&limit_turns=N (or all=1)
// Fetches earlier message turns on demand for "Load earlier" / "Load all".
router.get('/:id/messages', (req, res) => {
  const conv = ownedConv(req, req.params.id);
  if (!conv) return res.status(404).json({ error: 'conversation not found' });

  const beforeId = Number(req.query.before_id);
  if (!Number.isFinite(beforeId) || beforeId <= 0) {
    return res.status(400).json({ error: 'before_id must be a positive integer' });
  }
  const loadAll = String(req.query.all || '') === '1';
  const limitTurns = Math.max(1, Math.min(500, Math.floor(Number(req.query.limit_turns) || 4)));
  const inlineImages = String(req.query.inline_images || '') === '1';
  const includeChanges = String(req.query.include_changes || '') === '1';
  const cols = inlineImages ? '*' : MSG_COLS_FAST;

  let messages;
  let hiddenTurns = 0;
  let hiddenMessages = 0;
  let minId = null;

  if (loadAll) {
    messages = db
      .prepare(`SELECT ${cols} FROM messages WHERE conversation_id = ? AND id < ? ORDER BY id`)
      .all(conv.id, beforeId);
    minId = messages.length ? messages[0].id : null;
  } else {
    const earlierTurns = db
      .prepare("SELECT COUNT(*) AS n FROM messages WHERE conversation_id = ? AND role = 'user' AND id < ?")
      .get(conv.id, beforeId).n;
    const chunkUsers = db
      .prepare("SELECT id FROM messages WHERE conversation_id = ? AND role = 'user' AND id < ? ORDER BY id DESC LIMIT ?")
      .all(conv.id, beforeId, limitTurns);

    if (earlierTurns > limitTurns && chunkUsers.length === limitTurns) {
      const startId = chunkUsers[chunkUsers.length - 1].id;
      minId = startId;
      messages = db
        .prepare(`SELECT ${cols} FROM messages WHERE conversation_id = ? AND id >= ? AND id < ? ORDER BY id`)
        .all(conv.id, startId, beforeId);
      hiddenTurns = Math.max(0, earlierTurns - limitTurns);
      hiddenMessages = db
        .prepare('SELECT COUNT(*) AS n FROM messages WHERE conversation_id = ? AND id < ?')
        .get(conv.id, startId).n;
    } else {
      messages = db
        .prepare(`SELECT ${cols} FROM messages WHERE conversation_id = ? AND id < ? ORDER BY id`)
        .all(conv.id, beforeId);
      minId = messages.length ? messages[0].id : null;
    }
  }

  formatMessagesForClient(conv.id, messages, inlineImages);
  const out = {
    messages,
    pagination: {
      hidden_turns: hiddenTurns,
      hidden_messages: hiddenMessages,
      has_more: hiddenMessages > 0,
      earliest_id: messages.length ? messages[0].id : beforeId
    }
  };
  if (includeChanges && minId != null) {
    out.file_changes = listConversationChanges(conv.id, { minMessageId: minId })
      .filter((c) => c.message_id < beforeId);
  }
  res.json(out);
});

// GET /api/conversations/:id/messages/:messageId/image
// Serves inline data-URI images stored on a message as immutable cached binary responses
// so conversation JSON never transfers multi-megabyte base64 strings.
router.get('/:id/messages/:messageId/image', (req, res) => {
  const conv = ownedConv(req, req.params.id);
  if (!conv) return res.status(404).json({ error: 'conversation not found' });

  const row = db
    .prepare('SELECT image_url FROM messages WHERE id = ? AND conversation_id = ?')
    .get(Number(req.params.messageId), conv.id);
  if (!row || !row.image_url) return res.status(404).json({ error: 'image not found' });

  const raw = String(row.image_url);
  if (raw.startsWith('data:')) {
    const comma = raw.indexOf(',');
    if (comma === -1) return res.status(400).json({ error: 'malformed data uri' });
    const header = raw.slice(5, comma);
    const isBase64 = /;base64$/i.test(header);
    const mime = header.replace(/;base64$/i, '').trim() || 'image/png';
    const body = raw.slice(comma + 1);
    const buf = isBase64 ? Buffer.from(body, 'base64') : Buffer.from(decodeURIComponent(body), 'utf8');
    res.setHeader('Content-Type', mime);
    res.setHeader('Cache-Control', 'private, max-age=31536000, immutable');
    res.setHeader('Content-Length', buf.length);
    return res.end(buf);
  }

  if (/^https?:\/\//i.test(raw)) {
    return res.redirect(302, raw);
  }
  return res.status(404).json({ error: 'image not found' });
});

// GET /api/conversations/:id/export?format=md|json
// Download the transcript as Markdown (default) or raw JSON. Ownership-checked
// like every other conversation route.
router.get('/:id/export', (req, res) => {
  const conv = ownedConv(req, req.params.id);
  if (!conv) return res.status(404).json({ error: 'conversation not found' });

  const format = String(req.query.format || 'md').toLowerCase() === 'json' ? 'json' : 'md';
  const messages = db.prepare('SELECT * FROM messages WHERE conversation_id = ? ORDER BY id').all(conv.id);
  const prompt = conv.prompt_id
    ? db.prepare('SELECT name FROM system_prompts WHERE id = ?').get(conv.prompt_id)
    : null;
  const slug =
    String(conv.title || 'conversation')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 60) || 'conversation';
  const filename = `chat-${conv.id}-${slug}.${format}`;

  if (format === 'json') {
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    return res.json({
      id: conv.id,
      title: conv.title,
      model: conv.model,
      persona: prompt?.name || null,
      created_at: conv.created_at,
      updated_at: conv.updated_at,
      messages: messages.map((m) => ({
        id: m.id,
        role: m.role,
        content: m.content,
        reasoning: m.reasoning || null,
        error: m.error || null,
        image_url: m.image_url || null,
        files: jsonArray(m.files),
        created_at: m.created_at
      }))
    });
  }

  const lines = [
    `# ${conv.title || 'Untitled chat'}`,
    '',
    `- **Exported:** ${new Date().toISOString()}`,
    `- **Model:** ${conv.model || 'default'}`,
    `- **Persona:** ${prompt?.name || 'none'}`,
    `- **Messages:** ${messages.filter((m) => m.role !== 'tool').length}`,
    '',
    '---',
    ''
  ];
  for (const m of messages) {
    // Tool rows are implementation detail; their results already appear in the
    // assistant turn that called them.
    if (m.role === 'tool') continue;
    const who = m.role === 'user' ? 'You' : m.role === 'assistant' ? 'Assistant' : 'System';
    const when = m.created_at ? ` · ${String(m.created_at).slice(0, 16)}` : '';
    lines.push(`## ${who}${when}`, '');
    if (m.content) lines.push(String(m.content).trim(), '');
    if (m.error) lines.push(`> ⚠️ ${String(m.error).trim()}`, '');
    if (m.image_url) {
      lines.push(
        String(m.image_url).startsWith('data:')
          ? '_Attached image (inline data omitted)_'
          : `![attached image](${m.image_url})`,
        ''
      );
    }
    const files = jsonArray(m.files);
    if (files.length) {
      for (const f of files) lines.push(`- 📎 ${f.name || f.path || 'file'}`);
      lines.push('');
    }
  }
  res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  res.send(lines.join('\n'));
});

// PATCH /api/conversations/:id { title?, prompt_id?, model?, image_url?, workdir?, approval_mode?,
//                                file_access?, shell_access?, files_enabled?, shell_enabled? }
router.patch('/:id', async (req, res) => {
  const id = Number(req.params.id);
  const conv = ownedConv(req, id);
  if (!conv) return res.status(404).json({ error: 'conversation not found' });
  const b = req.body || {};
  const base = {};
  for (const col of POLICY_COLUMNS) base[col] = conv[col];
  const { values, error, status } = policyFromBody(b, base, { isAdmin: !!req.user.is_admin });
  if (error) return res.status(status || 400).json({ error });
  if (b.prompt_id !== undefined && b.prompt_id !== null && b.prompt_id !== '' && !promptExists(b.prompt_id)) {
    return res.status(400).json({ error: 'prompt_id does not exist' });
  }

  const sets = [
    'title = ?',
    'prompt_id = ?',
    'model = ?',
    'image_url = ?',
    ...POLICY_COLUMNS.map((c) => `${c} = ?`)
  ];
  const nextTitle = b.title != null ? String(b.title).trim() || conv.title : conv.title;
  const params = [
    nextTitle,
    b.prompt_id !== undefined ? (b.prompt_id === null || b.prompt_id === '' ? null : Number(b.prompt_id)) : conv.prompt_id,
    b.model !== undefined ? b.model || null : conv.model,
    b.image_url !== undefined ? b.image_url || null : conv.image_url,
    ...POLICY_COLUMNS.map((c) => values[c])
  ];
  if (b.reasoning_effort !== undefined) {
    sets.push('reasoning_effort = ?');
    params.push(normalizeEffort(b.reasoning_effort));
  }
  // Pinning is not "activity": it must not bump updated_at, or unpinning a
  // stale chat would drag it to the top of the recent list.
  if (b.pinned !== undefined) {
    sets.push('pinned = ?');
    params.push(b.pinned ? 1 : 0);
  }
  // Changing a tool option should not reshuffle the sidebar, so only a real
  // edit of the chat itself counts as activity.
  const touched = ['title', 'prompt_id', 'model', 'image_url', 'reasoning_effort'].some((k) => b[k] !== undefined);
  if (touched) sets.push("updated_at = datetime('now')");

  const prevEnabled = storedServerSet(conv.mcp_enabled);
  const nextEnabled = storedServerSet(values.mcp_enabled);
  const nextDisabled = storedServerSet(values.mcp_disabled);
  db.prepare(`UPDATE conversations SET ${sets.join(', ')} WHERE id = ?`).run(...params, id);
  for (const name of nextEnabled) {
    if (!prevEnabled.has(name) && !nextDisabled.has(name) && !isServerGloballyEnabled(name)) {
      try {
        await ensureServerConnected(name);
      } catch (e) {
        console.warn(`[mcp] failed to connect per-chat server "${name}": ${e.message}`);
      }
    }
  }
  for (const name of prevEnabled) {
    if (!nextEnabled.has(name)) {
      await disconnectIfUnused(name).catch(() => {});
    }
  }
  res.json(withPrompt(db.prepare('SELECT * FROM conversations WHERE id = ?').get(id)));
});

// POST /api/conversations/:id/generate-title
// Ask the model for a short title from the conversation's first exchange and
// save it. Ignores the current title (explicit user action = always overwrite).
router.post('/:id/generate-title', async (req, res) => {
  const conv = ownedConv(req, req.params.id);
  if (!conv) return res.status(404).json({ error: 'conversation not found' });
  const full = loadConversation(conv.id);
  const cfg = runtimeConfig({});
  if (full.reasoning_effort) cfg.reasoningEffort = full.reasoning_effort;
  if (!cfg.model) return res.status(400).json({ error: 'No model selected. Set a model in Settings first.' });

  // Use the first user message and the assistant reply after it (if any).
  const first = db
    .prepare("SELECT role, content FROM messages WHERE conversation_id = ? AND role IN ('user','assistant') AND content != '' ORDER BY id LIMIT 2")
    .all(conv.id);
  const question = first.find((m) => m.role === 'user')?.content || '';
  const answer = first.find((m) => m.role === 'assistant')?.content || '';
  if (!question.trim()) return res.status(400).json({ error: 'Nothing to title yet — send a message first.' });

  const title = await generateTitle(full, cfg, { question, answer });
  if (!title) return res.status(502).json({ error: 'The model did not return a usable title.' });
  db.prepare("UPDATE conversations SET title = ?, updated_at = datetime('now') WHERE id = ?").run(title, conv.id);
  if (!conv.title || conv.title === 'New chat') {
    syncDefaultChatWorkdir(conv.id, title);
  }
  res.json(withPrompt(db.prepare('SELECT * FROM conversations WHERE id = ?').get(conv.id)));
});

// DELETE /api/conversations/:id
router.delete('/:id', async (req, res) => {
  const id = Number(req.params.id);
  const owned = ownedConv(req, id);
  if (!owned) return res.status(404).json({ error: 'conversation not found' });

  // Collect cascaded sub-chat ids before deleting so their batch queues are also removed.
  const allIds = [id];
  try {
    const descendants = db.prepare(`
      WITH RECURSIVE tree(cid) AS (
        SELECT id FROM conversations WHERE parent_id = ?
        UNION ALL
        SELECT c.id FROM conversations c JOIN tree t ON c.parent_id = t.cid
      )
      SELECT cid FROM tree
    `).all(id);
    for (const r of descendants) allIds.push(r.cid);
  } catch { /* ignore */ }

  const overrideServers = new Set();
  const selOverrides = db.prepare('SELECT mcp_enabled FROM conversations WHERE id = ?');
  for (const cid of allIds) {
    const r = selOverrides.get(cid);
    for (const name of storedServerSet(r?.mcp_enabled)) overrideServers.add(name);
  }

  const info = db.prepare('DELETE FROM conversations WHERE id = ? AND user_id = ?').run(id, req.user.id);
  if (!info.changes) return res.status(404).json({ error: 'conversation not found' });
  try {
    const delBatch = db.prepare('DELETE FROM video_batch_items WHERE scope_key = ?');
    for (const cid of allIds) delBatch.run(`conv:${cid}`);
  } catch {}
  for (const name of overrideServers) {
    await disconnectIfUnused(name).catch(() => {});
  }
  res.json({ ok: true });
});

// POST /api/conversations/:id/messages { role, content, image_url? } -> manual insert (e.g. import)
router.post('/:id/messages', (req, res) => {
  const id = Number(req.params.id);
  if (!ownedConv(req, id)) {
    return res.status(404).json({ error: 'conversation not found' });
  }
  const { role, content, image_url } = req.body || {};
  if (!['user', 'assistant', 'system'].includes(role)) {
    return res.status(400).json({ error: 'role must be user, assistant or system' });
  }
  const info = db
    .prepare('INSERT INTO messages (conversation_id, role, content, image_url) VALUES (?, ?, ?, ?)')
    .run(id, role, String(content ?? ''), image_url || null);
  db.prepare("UPDATE conversations SET updated_at = datetime('now') WHERE id = ?").run(id);
  res.status(201).json(db.prepare('SELECT * FROM messages WHERE id = ?').get(info.lastInsertRowid));
});

// DELETE /api/conversations/:id/messages/:messageId
router.delete('/:id/messages/:messageId', (req, res) => {
  if (!ownedConv(req, req.params.id)) return res.status(404).json({ error: 'conversation not found' });
  const messageId = Number(req.params.messageId);
  const info = db
    .prepare('DELETE FROM messages WHERE id = ? AND conversation_id = ?')
    .run(messageId, Number(req.params.id));
  if (!info.changes) return res.status(404).json({ error: 'message not found' });
  invalidateStaleSummary(Number(req.params.id), messageId);
  db.prepare("UPDATE conversations SET updated_at = datetime('now') WHERE id = ?").run(Number(req.params.id));
  res.json({ ok: true });
});

// POST /api/conversations/:id/truncate-after { message_id } -> drop later messages (edit/regenerate)
router.post('/:id/truncate-after', (req, res) => {
  const id = Number(req.params.id);
  if (!ownedConv(req, id)) return res.status(404).json({ error: 'conversation not found' });
  const messageId = Number(req.body?.message_id);
  if (!Number.isFinite(messageId)) return res.status(400).json({ error: 'message_id is required' });
  const info = db
    .prepare('DELETE FROM messages WHERE conversation_id = ? AND id >= ?')
    .run(id, messageId);
  invalidateStaleSummary(id, messageId);
  db.prepare("UPDATE conversations SET updated_at = datetime('now') WHERE id = ?").run(id);
  res.json({ ok: true, removed: info.changes });
});

/**
 * A compaction summary covers every message up to `summarized_upto`. When a
 * message at or before that point is deleted or edited, the summary describes
 * turns that no longer exist — drop it so the next turn rebuilds context from
 * the real messages instead of feeding the model a phantom history.
 */
function invalidateStaleSummary(conversationId, firstAffectedId) {
  const conv = db.prepare('SELECT summary, summarized_upto FROM conversations WHERE id = ?').get(conversationId);
  if (!conv || !conv.summary) return;
  if (conv.summarized_upto && firstAffectedId > conv.summarized_upto) return;
  db.prepare('UPDATE conversations SET summary = NULL, summarized_upto = 0 WHERE id = ?').run(conversationId);
}

function promptExists(id) {
  return db.prepare('SELECT 1 FROM system_prompts WHERE id = ?').get(Number(id)) != null;
}

function defaultPromptId() {
  const row =
    db.prepare('SELECT id FROM system_prompts WHERE is_default = 1 ORDER BY id LIMIT 1').get() ||
    db.prepare('SELECT id FROM system_prompts ORDER BY id LIMIT 1').get();
  return row ? row.id : null;
}

export default router;
