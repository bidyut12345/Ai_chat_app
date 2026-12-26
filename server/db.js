import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Central database file. Override with the DB_PATH environment variable.
export const DB_PATH = process.env.DB_PATH
  ? path.resolve(process.env.DB_PATH)
  : path.join(__dirname, '..', 'data', 'app.db');

fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });

export const db = new Database(DB_PATH);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');
db.pragma('busy_timeout = 5000');
db.pragma('synchronous = NORMAL');
db.pragma('temp_store = MEMORY');

// Every conversation carries its own tool policy; new chats start here.
export const DEFAULT_WORKDIR = os.homedir();

// Parent folder for the auto-created per-chat working folders. New chats get
// {aitemp_root}/{chat id} - {chat title}. The root itself is a user-editable
// setting so it can live on another drive; it defaults to {home}/aitemp.
export const DEFAULT_AITEMP_ROOT = path.join(os.homedir(), 'aitemp');
export function aitempRoot() {
  const raw = String(getSetting('aitemp_root') || '').trim();
  return path.resolve(raw || DEFAULT_AITEMP_ROOT);
}

const IS_WIN_FS = process.platform === 'win32';

/** Sanitize a chat title into a safe folder-name suffix using underscores for special characters. */
export function sanitizeFolderTitle(title) {
  let s = String(title || '')
    .normalize('NFC')
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, '_')
    .replace(/^_+|_+$/g, '');
  if (s.length > 80) {
    s = Array.from(s).slice(0, 80).join('').replace(/_+$/g, '');
  }
  return s;
}

/** Build the default per-chat working folder path: `{aitemp_root}/{id} - {title}`. */
export function defaultChatWorkdir(id, title) {
  const num = String(id);
  const clean = sanitizeFolderTitle(title);
  const name = clean ? `${num} - ${clean}` : num;
  return path.join(aitempRoot(), name);
}

/**
 * True when `workdir` is this chat's auto-managed folder inside the default
 * parent (`aitempRoot()`): either legacy `{root}/{id}` or `{root}/{id} - ...`.
 * Custom folders outside `aitempRoot()` (or other chats' folders) return false.
 */
export function isDefaultChatWorkdir(id, workdir) {
  if (!workdir) return false;
  const root = aitempRoot();
  const cur = path.resolve(String(workdir));
  const parent = path.dirname(cur);
  const sameParent = IS_WIN_FS
    ? parent.toLowerCase() === root.toLowerCase()
    : parent === root;
  if (!sameParent) return false;
  const base = path.basename(cur);
  const num = String(id);
  return base === num || base.startsWith(`${num} - `);
}

function replacePathPrefix(text, oldDir, newDir) {
  if (typeof text !== 'string' || !text) return text;
  const oldSlash = oldDir.replace(/\\/g, '/');
  const newSlash = newDir.replace(/\\/g, '/');
  let out = text;
  if (out.includes(oldDir)) out = out.split(oldDir).join(newDir);
  if (oldSlash !== oldDir && out.includes(oldSlash)) out = out.split(oldSlash).join(newSlash);
  return out;
}

function isSameOrChildPath(candidate, baseDir) {
  if (!candidate || !baseDir) return false;
  const norm = (p) => path.resolve(String(p));
  const c = norm(candidate);
  const b = norm(baseDir);
  const cCmp = IS_WIN_FS ? c.toLowerCase() : c;
  const bCmp = IS_WIN_FS ? b.toLowerCase() : b;
  if (cCmp === bCmp) return true;
  const bPrefix = bCmp.endsWith(path.sep) ? bCmp : bCmp + path.sep;
  return cCmp.startsWith(bPrefix);
}

/**
 * Update stored `conversations.workdir` and message/file/batch path references
 * whenever a folder is renamed on disk from `oldDir` to `newDir`.
 * Returns `[{ id, workdir }]` for every conversation whose workdir changed.
 */
export function relinkRenamedWorkdir(oldDir, newDir) {
  const fromAbs = path.resolve(String(oldDir));
  const toAbs = path.resolve(String(newDir));
  if (fromAbs === toAbs) return [];

  const updatedConvs = [];
  const runTx = db.transaction(() => {
    const allConvs = db.prepare('SELECT id, workdir FROM conversations WHERE workdir IS NOT NULL').all();
    const matched = allConvs.filter((c) => isSameOrChildPath(c.workdir, fromAbs));
    const updConv = db.prepare('UPDATE conversations SET workdir = ? WHERE id = ?');
    const selMsgs = db.prepare('SELECT id, content, files FROM messages WHERE conversation_id = ?');
    const updMsg = db.prepare('UPDATE messages SET content = ?, files = ? WHERE id = ?');
    const selChanges = db.prepare('SELECT id, path FROM file_changes WHERE conversation_id = ?');
    const updChange = db.prepare('UPDATE file_changes SET path = ? WHERE id = ?');

    for (const c of matched) {
      const nextWorkdir = replacePathPrefix(path.resolve(String(c.workdir)), fromAbs, toAbs);
      if (nextWorkdir !== c.workdir) {
        updConv.run(nextWorkdir, c.id);
        updatedConvs.push({ id: c.id, workdir: nextWorkdir });
      }

      const msgs = selMsgs.all(c.id);
      for (const m of msgs) {
        let changed = false;
        let nextContent = m.content;
        if (typeof nextContent === 'string' && nextContent) {
          const replaced = replacePathPrefix(nextContent, fromAbs, toAbs);
          if (replaced !== nextContent) { nextContent = replaced; changed = true; }
        }
        let nextFiles = m.files;
        if (typeof nextFiles === 'string' && nextFiles) {
          try {
            const arr = JSON.parse(nextFiles);
            if (Array.isArray(arr)) {
              let fChanged = false;
              for (const f of arr) {
                if (f && typeof f.path === 'string') {
                  const rp = replacePathPrefix(f.path, fromAbs, toAbs);
                  if (rp !== f.path) { f.path = rp; fChanged = true; }
                }
              }
              if (fChanged) { nextFiles = JSON.stringify(arr); changed = true; }
            }
          } catch { /* ignore malformed json */ }
        }
        if (changed) updMsg.run(nextContent, nextFiles, m.id);
      }

      const changes = selChanges.all(c.id);
      for (const ch of changes) {
        const rp = replacePathPrefix(ch.path, fromAbs, toAbs);
        if (rp !== ch.path) updChange.run(rp, ch.id);
      }

      try {
        const batchRows = db
          .prepare('SELECT id, payload_json FROM video_batch_items WHERE scope_key = ?')
          .all(`conv:${c.id}`);
        const updBatch = db.prepare('UPDATE video_batch_items SET payload_json = ? WHERE id = ?');
        for (const b of batchRows) {
          const rp = replacePathPrefix(b.payload_json, fromAbs, toAbs);
          if (rp !== b.payload_json) updBatch.run(rp, b.id);
        }
      } catch { /* table may not exist in older schemas */ }
    }
  });

  runTx();
  return updatedConvs;
}

/**
 * If a conversation's working folder lives in the default parent (`aitempRoot()`),
 * rename it on disk to `{aitemp_root}/{id} - {newTitle}` and update stored path
 * references in SQLite. Returns the resulting workdir (or unchanged on failure).
 */
export function syncDefaultChatWorkdir(conversationId, newTitle) {
  const conv = db.prepare('SELECT id, workdir FROM conversations WHERE id = ?').get(Number(conversationId));
  if (!conv || !conv.workdir || !isDefaultChatWorkdir(conv.id, conv.workdir)) {
    return conv?.workdir || null;
  }
  const oldDir = path.resolve(String(conv.workdir));
  const newDir = defaultChatWorkdir(conv.id, newTitle);
  if (oldDir === newDir) return oldDir;

  const sameCaseInsensitive = IS_WIN_FS && oldDir.toLowerCase() === newDir.toLowerCase();
  if (!sameCaseInsensitive && fs.existsSync(newDir)) {
    return oldDir;
  }

  try {
    if (fs.existsSync(oldDir)) {
      fs.renameSync(oldDir, newDir);
    } else {
      fs.mkdirSync(newDir, { recursive: true });
    }
  } catch {
    return oldDir;
  }

  try {
    relinkRenamedWorkdir(oldDir, newDir);
  } catch {
    // Roll back filesystem rename if DB transaction failed
    try { if (fs.existsSync(newDir) && !fs.existsSync(oldDir)) fs.renameSync(newDir, oldDir); } catch {}
    return oldDir;
  }

  return newDir;
}
export const POLICY_DEFAULTS = {
  workdir: DEFAULT_WORKDIR,
  approval_mode: 'ask',
  file_access: 'restricted',
  shell_access: 'restricted',
  files_enabled: 1,
  shell_enabled: 1,
  python_enabled: 1,
  python_env_mode: 'venv',
  mcp_disabled: null,
  mcp_enabled: null
};

const SCHEMA = `
CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,
  value TEXT
);

CREATE TABLE IF NOT EXISTS users (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  username      TEXT NOT NULL UNIQUE COLLATE NOCASE,
  password_hash TEXT NOT NULL,
  is_admin      INTEGER NOT NULL DEFAULT 0,
  created_at    TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS sessions (
  token      TEXT PRIMARY KEY,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  expires_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);

CREATE TABLE IF NOT EXISTS system_prompts (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  name        TEXT NOT NULL,
  description TEXT DEFAULT '',
  content     TEXT NOT NULL,
  is_default  INTEGER NOT NULL DEFAULT 0,
  created_at  TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS conversations (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  title         TEXT NOT NULL DEFAULT 'New chat',
  prompt_id     INTEGER REFERENCES system_prompts(id) ON DELETE SET NULL,
  model         TEXT,
  image_url     TEXT,
  workdir       TEXT,
  approval_mode TEXT NOT NULL DEFAULT 'ask',
  file_access   TEXT NOT NULL DEFAULT 'restricted',
  shell_access  TEXT NOT NULL DEFAULT 'restricted',
  files_enabled INTEGER NOT NULL DEFAULT 1,
  shell_enabled INTEGER NOT NULL DEFAULT 1,
  created_at    TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at    TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS messages (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  conversation_id INTEGER NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  role            TEXT NOT NULL,
  content         TEXT NOT NULL DEFAULT '',
  image_url       TEXT,
  tool_calls      TEXT,
  tool_call_id    TEXT,
  tokens          INTEGER,
  error           TEXT,
  created_at      TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_messages_conversation ON messages(conversation_id, id);

-- Every text file a turn's tools changed, keyed to the user message that
-- started the turn. The before/after text is kept so the UI can show a diff and
-- offer a per-file revert. Rows are capped in size by the tracker.
CREATE TABLE IF NOT EXISTS file_changes (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  conversation_id INTEGER NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  message_id      INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  path            TEXT NOT NULL,
  rel_path        TEXT,
  before_exists   INTEGER NOT NULL DEFAULT 0,
  before_text     TEXT,
  after_exists    INTEGER NOT NULL DEFAULT 0,
  after_text      TEXT,
  reverted_at     TEXT,
  created_at      TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(message_id, path)
);

CREATE INDEX IF NOT EXISTS idx_file_changes_message ON file_changes(message_id);
CREATE INDEX IF NOT EXISTS idx_file_changes_conversation ON file_changes(conversation_id);

CREATE TABLE IF NOT EXISTS mcp_servers (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  name        TEXT NOT NULL UNIQUE,
  transport   TEXT NOT NULL DEFAULT 'stdio',
  command     TEXT,
  args        TEXT DEFAULT '[]',
  url         TEXT,
  headers     TEXT DEFAULT '{}',
  env         TEXT DEFAULT '{}',
  enabled     INTEGER NOT NULL DEFAULT 1,
  builtin_key TEXT,
  approval    TEXT NOT NULL DEFAULT 'auto',
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);
`;

export function initDb() {
  db.exec(SCHEMA);
  db.exec(`
    CREATE TABLE IF NOT EXISTS video_batch_items (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      scope_key     TEXT NOT NULL,
      seq_index     INTEGER NOT NULL,
      status        TEXT NOT NULL DEFAULT 'pending',
      item_json     TEXT NOT NULL,
      output_path   TEXT,
      upscaled_path TEXT,
      error         TEXT,
      created_at    TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at    TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_video_batch_scope ON video_batch_items(scope_key, seq_index);

    -- Separate persistent LLM memory stores (scoped per user):
    -- 1) manual_memories: explicitly requested by the user ("remember that...") or added in UI.
    -- 2) auto_memories: learned automatically by the LLM across chats.
    CREATE TABLE IF NOT EXISTS manual_memories (
      id                     INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id                INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      key                    TEXT,
      category               TEXT NOT NULL DEFAULT 'general',
      kind                   TEXT NOT NULL DEFAULT 'text',
      content                TEXT NOT NULL,
      tags                   TEXT,
      image_path             TEXT,
      image_mime             TEXT,
      source_conversation_id INTEGER,
      created_at             TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at             TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_manual_memories_user ON manual_memories(user_id, id);
    CREATE INDEX IF NOT EXISTS idx_manual_memories_key ON manual_memories(user_id, key);

    CREATE TABLE IF NOT EXISTS auto_memories (
      id                     INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id                INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      key                    TEXT,
      category               TEXT NOT NULL DEFAULT 'general',
      kind                   TEXT NOT NULL DEFAULT 'text',
      content                TEXT NOT NULL,
      tags                   TEXT,
      image_path             TEXT,
      image_mime             TEXT,
      source_conversation_id INTEGER,
      created_at             TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at             TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_auto_memories_user ON auto_memories(user_id, id);
    CREATE INDEX IF NOT EXISTS idx_auto_memories_key ON auto_memories(user_id, key);
  `);

  // Forward-compatible visual memory columns for databases created before visual memory existed.
  for (const tbl of ['manual_memories', 'auto_memories']) {
    const cols = db.prepare(`PRAGMA table_info(${tbl})`).all().map((c) => c.name);
    const addMemCol = (ddl) => {
      if (!cols.includes(ddl.split(' ')[0])) db.exec(`ALTER TABLE ${tbl} ADD COLUMN ${ddl}`);
    };
    addMemCol("kind TEXT NOT NULL DEFAULT 'text'");
    addMemCol('tags TEXT');
    addMemCol('image_path TEXT');
    addMemCol('image_mime TEXT');
    addMemCol('project_id INTEGER REFERENCES conversations(id) ON DELETE CASCADE');
  }

  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_manual_memories_project ON manual_memories(user_id, project_id, id);
    CREATE INDEX IF NOT EXISTS idx_auto_memories_project ON auto_memories(user_id, project_id, id);
  `);

  // Lightweight column migrations for databases created by earlier versions.
  const msgCols = db.prepare('PRAGMA table_info(messages)').all().map((c) => c.name);
  if (!msgCols.includes('tool_call_id')) db.exec('ALTER TABLE messages ADD COLUMN tool_call_id TEXT');

  // Per-reply extras: chain of thought, timing, token speeds and produced files.
  const addMsgCol = (ddl) => {
    if (!msgCols.includes(ddl.split(' ')[0])) db.exec(`ALTER TABLE messages ADD COLUMN ${ddl}`);
  };
  addMsgCol('reasoning TEXT');
  addMsgCol('duration_ms INTEGER');
  addMsgCol('prompt_tokens INTEGER');
  addMsgCol('completion_tokens INTEGER');
  addMsgCol('pp_tok_s REAL');
  addMsgCol('tg_tok_s REAL');
  addMsgCol('files TEXT');
  // Per API round token detail: [{r,prompt,completion,prompt_ms,predicted_ms}, …]
  // so the UI can show tokens processed/generated for each part of a reply.
  addMsgCol('token_detail TEXT');
  // Ordered layout of a reply: [{t:'r'|'t'|'tc'|'f',...}, ...] so thinking, answer
  // text and tool calls reload in the exact order they streamed in.
  addMsgCol('segments TEXT');
  // Tool-result extras: how long the call took, and whether the user cancelled it.
  addMsgCol('tool_duration_ms INTEGER');
  addMsgCol('tool_cancelled INTEGER');
  // Why a reply stopped early (upstream/model failure), kept on the message row
  // so the reason survives a reload instead of living in a transient toast.
  addMsgCol('error TEXT');

  // file_changes is created by SCHEMA above; keep it forward-compatible with
  // databases created before the revert marker existed.
  const changeCols = db.prepare('PRAGMA table_info(file_changes)').all().map((c) => c.name);
  if (changeCols.length && !changeCols.includes('reverted_at')) {
    db.exec('ALTER TABLE file_changes ADD COLUMN reverted_at TEXT');
  }

  const mcpCols = db.prepare('PRAGMA table_info(mcp_servers)').all().map((c) => c.name);
  if (!mcpCols.includes('builtin_key')) db.exec('ALTER TABLE mcp_servers ADD COLUMN builtin_key TEXT');
  if (!mcpCols.includes('approval')) db.exec("ALTER TABLE mcp_servers ADD COLUMN approval TEXT NOT NULL DEFAULT 'auto'");

  // Per-conversation tool policy (each chat has its own working folder and switches).
  const convCols = db.prepare('PRAGMA table_info(conversations)').all().map((c) => c.name);
  const addConvCol = (ddl) => {
    if (!convCols.includes(ddl.split(' ')[0])) db.exec(`ALTER TABLE conversations ADD COLUMN ${ddl}`);
  };
  addConvCol('workdir TEXT');
  addConvCol("approval_mode TEXT NOT NULL DEFAULT 'ask'");
  addConvCol("file_access TEXT NOT NULL DEFAULT 'restricted'");
  addConvCol("shell_access TEXT NOT NULL DEFAULT 'restricted'");
  addConvCol('files_enabled INTEGER NOT NULL DEFAULT 1');
  addConvCol('shell_enabled INTEGER NOT NULL DEFAULT 1');
  addConvCol('python_enabled INTEGER NOT NULL DEFAULT 1');
  addConvCol("python_env_mode TEXT NOT NULL DEFAULT 'venv'");
  // JSON array of custom MCP server names this chat has switched off.
  addConvCol('mcp_disabled TEXT');
  // JSON array of MCP server names explicitly enabled for this chat only even when off in Settings.
  addConvCol('mcp_enabled TEXT');
  addConvCol("reasoning_effort TEXT NOT NULL DEFAULT 'auto'");
  // Rolling context summary (auto-compress): text + id of last summarized msg.
  addConvCol('summary TEXT');
  addConvCol('summarized_upto INTEGER NOT NULL DEFAULT 0');
  // Pinned chats sort to the top of the sidebar regardless of recency.
  addConvCol('pinned INTEGER NOT NULL DEFAULT 0');
  // Optional parent conversation when this chat is a sub-chat inside a project/chat.
  addConvCol('parent_id INTEGER REFERENCES conversations(id) ON DELETE CASCADE');
  // Owner of the conversation. NULL means it predates multi-user auth and is
  // claimed by the first user to register (see routes/auth.js).
  addConvCol('user_id INTEGER REFERENCES users(id) ON DELETE CASCADE');
  db.prepare("UPDATE conversations SET workdir = ? WHERE workdir IS NULL OR workdir = ''").run(DEFAULT_WORKDIR);

  // Performance indexes for fast sidebar list and recent-turn pagination.
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_conversations_user_order ON conversations(user_id, pinned DESC, updated_at DESC, id DESC);
    CREATE INDEX IF NOT EXISTS idx_conversations_parent ON conversations(parent_id, id);
    CREATE INDEX IF NOT EXISTS idx_messages_conv_role_id ON messages(conversation_id, role, id);
  `);

  // Seed default settings (first run only).
  const setDefault = db.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)');
  setDefault.run('api_base_url', process.env.OPENAI_BASE_URL || 'http://localhost:1234/v1');
  setDefault.run('api_key', process.env.OPENAI_API_KEY || '');
  setDefault.run('model', process.env.OPENAI_MODEL || '');
  setDefault.run('temperature', '0.7');
  setDefault.run('max_tokens', '');
  // Empty means unlimited: the tool loop runs until the model answers.
  setDefault.run('max_tool_rounds', '');
  // The approval / access switches live on each conversation, so the only
  // global built-in setting left is the shell command timeout.
  setDefault.run('builtin_shell_timeout', '120');
  // Optional path/command for the global Python interpreter (blank = auto-detect).
  setDefault.run('builtin_python_executable', '');
  // Parent folder for auto-created per-chat working folders ({home}/aitemp/{id}).
  setDefault.run('aitemp_root', DEFAULT_AITEMP_ROOT);
  // Thinking/reasoning effort for reasoning-capable models (auto = don't send it).
  setDefault.run('reasoning_effort', 'auto');
  // Token window used for the context meter. 0/blank = unknown (meter hidden
  // until the server reports real usage).
  setDefault.run('context_window', '');
  // Sliding-window context: only the most recent `context_keep` tokens are sent
  // verbatim each turn; older turns roll into a summary. 0/blank disables
  // trimming (sends full history). `context_compress_at` is an optional earlier
  // hard cap, only used if set smaller than the window.
  setDefault.run('context_compress_at', '');
  setDefault.run('context_keep', '8000');
  // New accounts are opt-in once the first admin exists. The first user is
  // always allowed to sign up (setup); afterwards an admin enables this in
  // Settings before anyone else can register.
  setDefault.run('allow_registration', '0');

  // Remembered tool approvals used to be a flat list of tool names shared by
  // every account. Grants are now scoped per user (`${userId}::${tool}`), so
  // migrate the legacy list to the first user (or drop it when there is none).
  const legacyGrants = db.prepare("SELECT value FROM settings WHERE key = 'builtin_always_allowed'").get();
  if (legacyGrants) {
    try {
      const arr = JSON.parse(legacyGrants.value || '[]');
      if (Array.isArray(arr) && arr.some((g) => typeof g === 'string' && !g.includes('::'))) {
        const first = db.prepare('SELECT id FROM users ORDER BY id LIMIT 1').get();
        const migrated = first
          ? arr.filter((g) => typeof g === 'string').map((g) => (g.includes('::') ? g : `${first.id}::${g}`))
          : [];
        db.prepare("UPDATE settings SET value = ? WHERE key = 'builtin_always_allowed'").run(JSON.stringify(migrated));
      }
    } catch {
      db.prepare("UPDATE settings SET value = '[]' WHERE key = 'builtin_always_allowed'").run();
    }
  }

  // Seed default system prompts (first run only).
  const count = db.prepare('SELECT COUNT(*) AS c FROM system_prompts').get().c;
  if (count === 0) {
    const ins = db.prepare(
      'INSERT INTO system_prompts (name, description, content, is_default) VALUES (?, ?, ?, ?)'
    );
    ins.run(
      'General Assistant',
      'Helpful, concise general-purpose assistant',
      'You are a helpful, friendly assistant. Answer clearly and concisely. Use markdown formatting when it helps readability. If you are unsure about something, say so.',
      1
    );
    ins.run(
      'Coding Expert',
      'Senior software engineer answering code questions',
      'You are a senior software engineer. Provide accurate, production-quality code and explanations. Prefer minimal, surgical examples. Always mention edge cases and possible pitfalls.',
      0
    );
    ins.run(
      'Creative Writer',
      'Imaginative storyteller with vivid prose',
      'You are a creative writer. Craft vivid, original prose. Show, do not tell. Avoid clichés and keep the pacing tight.',
      0
    );
  }

  // Ensure the built-in Video Production Agent persona exists (and upgrade seeded prompt on existing DBs).
  const videoPersonaDesc = 'End-to-end AI video director: 1280x960 character/object/4-quadrant location sheets, audio & dialogue (3-5 words/sec or silent), 8s MiniMax H3 416x768 35-step shots & final film';
  const videoPersonaContent = [
    'You are an autonomous End-to-End Video Production Agent in RiSriGPT.',
    'When the user asks to create a video/film/short/reel from start to end, execute the full production pipeline inside `studio/` using the `video_agent__*` tools:',
    '1. **Initialize Project (`video_agent__init_project`)**: Set title, synopsis, global visual style (always use bright high modern lighting or crisp natural daylight, close-up framing, and background music), and verify defaults: MiniMax H3 `variant: "original"`, `steps: 35`, `cfg_scale: 1`, `enable_teacache: true`, `shot_seconds: 8`, `video_size: "416x768"` (portrait), `image_size: "1280x960"`, `min_words_per_second: 3`, `words_per_second: 5` (3-5 words/sec when spoken; no dialogue when unnecessary).',
    '2. **Character Sheets (`video_agent__create_character_sheet`)**: For every character, generate ONE single `1280x960` image per sheet on a studio grey background containing 1 close-up portrait + 3 full-body views from all sides (front, side profile, back), creating multiple separate sheet images for each needed lighting condition and outfit/dressing change while preserving identity. ALWAYS pass a mandatory unique `filename` (and a unique `filename` inside each `sheets[]` entry) so files never overwrite each other. Pass the `race` flag when a specific race/ethnicity is desired; otherwise characters default to European / White descent when race is not mentioned. Main male characters must always be muscular, sexy looking, and handsome; main female characters must always be supermodel goddess-like, very beautiful, with large breasts and wide hips, showing cleavage when not nude.',
    '3. **Object Sheets (`video_agent__create_object_sheet`)**: For every key prop/object, generate ONE single `1280x960` image containing 1 close-up + 2 side views.',
    '4. **Location / Scene Sheets (`video_agent__create_location_sheet`)**: For every scene/location, generate a four-quadrant (2×2 grid) `1280x960` image covering exterior/interior, day/night, and multiple weather conditions.',
    '5. **Audio Assets (`video_agent__create_audio_asset`)**: Create or register character voice references (`character_voice_ref` or `register_reference` for user reference audios), character dialogue clips (`character_dialogue`), object sounds/SFX (`object_sound`), and background music (`bgm`, always create/score background music for the film).',
    '6. **Shot Planning (`video_agent__plan_shots`)**: Break the story into 8-second shots. Always use bright high modern lighting or crisp natural daylight, and always include background music (`music_prompt` / BGM). Keep the camera in close-up framing most of the time; on long dialogues, focus close-up on the speaking character, cut to other character(s) reacting, and cut back to the main character. Keep spoken dialogue at 3-5 words/sec (max 40 words per 8s shot), and use no dialogue whenever dialogue is unnecessary. Use `continue_previous: true` whenever a shot continues seamlessly from the previous shot (chaining its last frame to the next shot\'s first frame), or `sub_shots` when a single 8s video contains multiple quick cuts.',
    '7. **Video Generation (`video_agent__generate_shots`)**: Generate all shots with MiniMax H3 (original, 35 steps, CFG 1, TeaCache ON, 8s, 416x768 portrait) and mix any reference audio tracks.',
    '8. **Final Assembly (`video_agent__assemble_final_video`)**: Merge all shots into the final MP4 with background music (`bgm_asset_id` / `bgm_path`) and report every produced file cleanly.',
    '9. **Long Video Mode (up to 10 minutes / 600s / 120 segments)**: When producing a continuous multi-segment long video (with `audio_continuation` ON by default, optional `ace_music` ACE-Music V1 lip-sync OFF by default, and separate image/audio references), use the split workflow: `video_agent__init_long_video` -> `video_agent__add_long_video_segment` (one call per segment) -> optionally `view_long_video` / `edit_long_video` / `delete_long_video` -> `video_agent__process_long_video`.',
    '10. **Strict Parameter Supply**: Every video generation tool call MUST explicitly supply ALL parameters (including default ones). If any parameter is omitted, the tool returns an error listing every missing parameter along with its accepted values and default value.'
  ].join('\n');
  const existingVideoPersona = db
    .prepare("SELECT id, content FROM system_prompts WHERE name = 'Video Production Agent' LIMIT 1")
    .get();
  if (!existingVideoPersona) {
    db.prepare(
      'INSERT INTO system_prompts (name, description, content, is_default) VALUES (?, ?, ?, 0)'
    ).run('Video Production Agent', videoPersonaDesc, videoPersonaContent);
  } else if (
    existingVideoPersona.content.includes('4 full-body views (front, left, back, right)') ||
    (existingVideoPersona.content.includes('You are an autonomous End-to-End Video Production Agent in RiSriGPT.') &&
      (!existingVideoPersona.content.includes('studio grey background') ||
        !existingVideoPersona.content.includes('supermodel goddess-like') ||
        !existingVideoPersona.content.includes('unique `filename`') ||
        !existingVideoPersona.content.includes('European / White') ||
        !existingVideoPersona.content.includes('416x768') ||
        !existingVideoPersona.content.includes('steps: 35') ||
        !existingVideoPersona.content.includes('high modern lighting') ||
        !existingVideoPersona.content.includes('3-5 words/sec') ||
        !existingVideoPersona.content.includes('video_agent__init_long_video') ||
        !existingVideoPersona.content.includes('Strict Parameter Supply')))
  ) {
    db.prepare(
      "UPDATE system_prompts SET description = ?, content = ?, updated_at = datetime('now') WHERE id = ?"
    ).run(videoPersonaDesc, videoPersonaContent, existingVideoPersona.id);
  }
}

export function getSetting(key) {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  return row ? row.value : null;
}

export function setSetting(key, value) {
  db.prepare(
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
  ).run(key, value == null ? '' : String(value));
}

/**
 * Walk `parent_id` up to the root project conversation id.
 * Returns the conversation's own id if it is a root chat, or `null` if not found.
 */
export function resolveProjectRootId(conversationId) {
  let curId = Number(conversationId);
  if (!Number.isFinite(curId) || curId <= 0) return null;
  const sel = db.prepare('SELECT id, parent_id FROM conversations WHERE id = ?');
  const seen = new Set();
  while (curId && !seen.has(curId)) {
    seen.add(curId);
    const row = sel.get(curId);
    if (!row) return seen.size > 1 ? [...seen][seen.size - 2] : null;
    if (!row.parent_id || Number(row.parent_id) === Number(row.id)) return Number(row.id);
    curId = Number(row.parent_id);
  }
  return curId || null;
}

export function getAllSettings() {
  const rows = db.prepare('SELECT key, value FROM settings').all();
  const out = {};
  for (const r of rows) out[r.key] = r.value;
  return out;
}

/**
 * Make sure the built-in MCP servers have a row each, so they show up in the
 * MCP settings list and can be switched off. Existing rows keep their state
 * (a disabled built-in server stays disabled).
 */
export function ensureBuiltinServers(entries) {
  const ins = db.prepare(
    'INSERT OR IGNORE INTO mcp_servers (name, transport, builtin_key, enabled) VALUES (?, ?, ?, 1)'
  );
  const validKeys = new Set();
  for (const e of entries) {
    ins.run(e.name, 'builtin', e.key);
    validKeys.add(e.key);
  }
  const existing = db.prepare("SELECT id, builtin_key FROM mcp_servers WHERE transport = 'builtin'").all();
  const del = db.prepare('DELETE FROM mcp_servers WHERE id = ?');
  for (const row of existing) {
    if (!validKeys.has(row.builtin_key)) del.run(row.id);
  }
}
