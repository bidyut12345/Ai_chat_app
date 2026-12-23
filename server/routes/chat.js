import fs from 'node:fs';
import path from 'node:path';
import { Router } from 'express';
import { db, syncDefaultChatWorkdir } from '../db.js';
import { sseInit } from '../sse.js';
import { runtimeConfig } from '../services/openai.js';
import { loadConversation } from '../services/chatService.js';
import { compressNow, normalizeCompactLevel, contextStatus } from '../services/context.js';
import { startRun, subscribe, stopRun, cancelToolCall, activeRuns, addSteering } from '../services/runManager.js';
import { requestBatchPause, getVideoBatchStatus, getLongVideoStatus, buildLongVideoPromptEntries } from '../services/builtin/videoServer.js';
import { inspectGufoLlmState, ensureLlmReady } from '../services/builtin/gpuMedia.js';
import { runWithPolicy, resolvePath } from '../services/builtin/policy.js';

const router = Router();

/**
 * Validate and normalize user-attached file entries against this conversation's
 * policy so persisted user messages can render inline chips/players safely.
 */
function sanitizeUserAttachedFiles(conversation, rawFiles) {
  if (!Array.isArray(rawFiles) || !rawFiles.length) return [];
  const out = [];
  const seen = new Set();
  for (const item of rawFiles.slice(0, 20)) {
    const rawPath = typeof item === 'string' ? item : item?.path;
    if (!rawPath || typeof rawPath !== 'string') continue;
    try {
      const abs = runWithPolicy(conversation, () => resolvePath(rawPath, { mustExist: true }));
      if (seen.has(abs)) continue;
      const st = fs.statSync(abs);
      if (!st.isFile()) continue;
      seen.add(abs);
      out.push({
        path: abs,
        name: path.basename(abs),
        dir: false,
        size: st.size,
        mtime: st.mtime.toISOString()
      });
    } catch {
      /* ignore invalid or out-of-policy paths */
    }
  }
  return out;
}

/** Build the effective config for a turn: global settings, then request/chat overrides. */
function turnConfig(conversation, body) {
  const cfg = runtimeConfig({
    model: body?.model,
    temperature: body?.temperature,
    maxTokens: body?.max_tokens,
    reasoningEffort: body?.reasoning_effort
  });
  if (conversation.reasoning_effort) cfg.reasoningEffort = conversation.reasoning_effort;
  return cfg;
}

/**
 * POST /api/chat
 * {
 *   conversation_id: number,
 *   content?: string,          // user message text (omit when regenerate=true)
 *   image_url?: string,        // optional image for vision-capable servers
 *   files?: Array<{path}>,     // optional workspace files attached to the user message
 *   regenerate?: boolean,      // drop the last assistant reply and re-answer
 *   continue?: boolean,        // continue the last assistant reply without a new user turn
 *   use_tools?: boolean,       // expose connected MCP tools (default true)
 *   extra_system?: string,     // one-off instruction appended to the system prompt
 *   model?, temperature?, max_tokens?, reasoning_effort?
 * }
 *
 * The turn runs in the background (see runManager) — this request only records
 * the user message and kicks the run off, then answers with a small JSON ack.
 * The browser watches the events on GET /api/chat/stream. Closing this (or any)
 * connection never stops the generation.
 */
router.post('/', async (req, res) => {
  const { conversation_id, content, image_url, files, regenerate = false, continue: cont = false, use_tools = true, extra_system } = req.body || {};

  const conversation = loadConversation(Number(conversation_id));
  if (!conversation || conversation.user_id !== req.user.id) {
    return res.status(404).json({ error: 'conversation not found' });
  }

  if (cont && regenerate) {
    return res.status(400).json({ error: 'continue and regenerate cannot be combined' });
  }
  if (cont) {
    const last = db
      .prepare('SELECT role FROM messages WHERE conversation_id = ? ORDER BY id DESC LIMIT 1')
      .get(conversation.id);
    if (!last || last.role !== 'assistant') {
      return res.status(400).json({ error: 'The last message is not an assistant reply to continue.' });
    }
  }

  const cfg = turnConfig(conversation, req.body);
  if (!cfg.model) {
    return res.status(400).json({ error: 'No model selected. Set a model in Settings (or pick one for this chat).' });
  }

  // A turn can only have one reply in flight. Without this check a second
  // message would be stored *before* the running reply and never answered,
  // because startRun() joins the existing run instead of starting a new one.
  if (activeRuns().some((r) => r.conversation_id === conversation.id)) {
    return res.status(409).json({
      error: 'A reply is already being generated for this chat. Wait for it to finish or press Stop.'
    });
  }

  // A chat is "untitled" until the user names it or it gets its first message.
  // We title that first turn with AI after the reply, so capture the moment here.
  const wasUntitled = !conversation.title || conversation.title === 'New chat';

  // The message this turn belongs to. File changes are recorded against it so
  // the browser can show a diff under the user message that asked for them.
  let turnMessageId = null;

  let userMessage = null;
  if (regenerate) {
    // Remove the trailing assistant message so the model answers again — but
    // only when it belongs to the last user turn. Regenerating an *older* user
    // message (the browser truncates everything after it first) must not delete
    // that turn's own reply.
    const lastUser = db
      .prepare("SELECT id FROM messages WHERE conversation_id = ? AND role = 'user' ORDER BY id DESC LIMIT 1")
      .get(conversation.id);
    const last = db
      .prepare("SELECT id FROM messages WHERE conversation_id = ? AND role = 'assistant' ORDER BY id DESC LIMIT 1")
      .get(conversation.id);
    if (last && (!lastUser || last.id > lastUser.id)) {
      db.prepare('DELETE FROM messages WHERE id = ?').run(last.id);
    }
  } else if (!cont) {
    const text = String(content ?? '').trim();
    const userFiles = sanitizeUserAttachedFiles(conversation, files);
    const userFilesJson = userFiles.length ? JSON.stringify(userFiles) : null;
    if (!text && !image_url && !userFiles.length) {
      return res.status(400).json({ error: 'content is required' });
    }
    const info = db
      .prepare('INSERT INTO messages (conversation_id, role, content, image_url, files) VALUES (?, ?, ?, ?, ?)')
      .run(conversation.id, 'user', text, image_url || null, userFilesJson);
    turnMessageId = Number(info.lastInsertRowid);
    userMessage = db
      .prepare(
        `SELECT id, conversation_id, role, content,
                CASE WHEN image_url LIKE 'data:%' THEN '__inline__' ELSE image_url END AS image_url,
                tool_calls, tool_call_id, reasoning, segments, files,
                duration_ms, prompt_tokens, completion_tokens, pp_tok_s, tg_tok_s,
                token_detail, tool_duration_ms, tool_cancelled, error, created_at
           FROM messages WHERE id = ?`
      )
      .get(turnMessageId);
    if (userMessage && userMessage.image_url === '__inline__') {
      userMessage.image_url = `/api/conversations/${conversation.id}/messages/${userMessage.id}/image`;
    }
    // Immediate placeholder so the sidebar isn't a row of "New chat" while the
    // AI title is generated after the reply.
    if (wasUntitled) {
      autoTitle(conversation, text);
      // Reload userMessage in case renaming the default folder updated attached file paths.
      userMessage = db
        .prepare(
          `SELECT id, conversation_id, role, content,
                  CASE WHEN image_url LIKE 'data:%' THEN '__inline__' ELSE image_url END AS image_url,
                  tool_calls, tool_call_id, reasoning, segments, files,
                  duration_ms, prompt_tokens, completion_tokens, pp_tok_s, tg_tok_s,
                  token_detail, tool_duration_ms, tool_cancelled, error, created_at
             FROM messages WHERE id = ?`
        )
        .get(turnMessageId);
      if (userMessage && userMessage.image_url === '__inline__') {
        userMessage.image_url = `/api/conversations/${conversation.id}/messages/${userMessage.id}/image`;
      }
    }
  }

  // Regenerate / continue have no new user row: attribute their file changes to
  // the most recent user message.
  if (turnMessageId == null) {
    const lastUser = db
      .prepare("SELECT id FROM messages WHERE conversation_id = ? AND role = 'user' ORDER BY id DESC LIMIT 1")
      .get(conversation.id);
    turnMessageId = lastUser ? Number(lastUser.id) : null;
  }

  // A continuation is a normal turn without a user row: the stored history
  // already ends with the partial reply, so the model just picks it up. The
  // instruction is appended to the system prompt for this turn only.
  const continuation = cont
    ? 'Continue the previous assistant reply exactly where it stopped. Do not repeat text that is already there, do not apologize, and do not start over. If it stopped mid-sentence, resume mid-sentence.'
    : null;
  const extraSystem = [extra_system, continuation].filter(Boolean).join('\n\n') || undefined;

  // The sidebar sorts by updated_at, so a new turn must bubble the chat up.
  db.prepare("UPDATE conversations SET updated_at = datetime('now') WHERE id = ?").run(conversation.id);

  const run = startRun({
    conversation,
    cfg,
    useTools: use_tools !== false,
    extraSystem,
    // Name the chat with AI after the first turn (only when it's still untitled
    // and this is a fresh user message, not a regenerate/continue).
    aiTitle: wasUntitled && !regenerate && !cont ? String(content ?? '').trim() : null,
    turnMessageId
  });

  res.json({
    ok: true,
    running: true,
    conversation_id: conversation.id,
    started_at: run.startedAt,
    title: conversation.title,
    workdir: conversation.workdir,
    ...(userMessage ? { user_message: userMessage } : {})
  });
});

/**
 * GET /api/chat/stream?conversation_id=..&last_event_id=..  (SSE)
 *
 * Attach to a running generation, replaying any events after `last_event_id`.
 * Safe to reconnect at any time; used both for live watching and to resume
 * after switching conversations or reloading. 404s when nothing is running.
 */
router.get('/stream', (req, res) => {
  const id = Number(req.query.conversation_id);
  if (!Number.isFinite(id)) return res.status(400).end();
  const owns = db.prepare('SELECT 1 FROM conversations WHERE id = ? AND user_id = ?').get(id, req.user.id);
  if (!owns) return res.status(404).end();
  const lastEventId = Number(req.query.last_event_id) || 0;
  const sinceMsgId = Number(req.query.since_msg_id) || 0;
  const resynced = req.query.resynced === '1';
  sseInit(res);
  if (!subscribe(id, lastEventId, res, { sinceMsgId, resynced })) {
    // Nothing running for this conversation.
    res.write('event: idle\ndata: {}\n\n');
    res.end();
  }
});

/** GET /api/chat/running -> list of conversations with a generation in flight. */
router.get('/running', (req, res) => {
  const runs = activeRuns().filter((r) => db.prepare('SELECT 1 FROM conversations WHERE id = ? AND user_id = ?').get(r.conversation_id, req.user.id));
  res.json({ runs });
});

/** POST /api/chat/stop { conversation_id } -> abort a running generation. */
router.post('/stop', (req, res) => {
  const id = Number(req.body?.conversation_id);
  if (!db.prepare('SELECT 1 FROM conversations WHERE id = ? AND user_id = ?').get(id, req.user.id)) {
    return res.status(404).json({ error: 'conversation not found' });
  }
  const stopped = stopRun(id);
  res.json({ ok: true, stopped });
});

/**
 * POST /api/chat/stop-tool { conversation_id, call_id }
 * Cancel a single in-flight tool call. The turn continues; the model is told
 * the user cancelled this call and must not retry it.
 */
router.post('/stop-tool', (req, res) => {
  const id = Number(req.body?.conversation_id);
  if (!db.prepare('SELECT 1 FROM conversations WHERE id = ? AND user_id = ?').get(id, req.user.id)) {
    return res.status(404).json({ error: 'conversation not found' });
  }
  const cancelled = cancelToolCall(id, req.body?.call_id);
  res.json({ ok: true, cancelled });
});

/**
 * POST /api/chat/video-batch/pause { conversation_id, call_id?, mode: 'now' | 'after_current' | 'resume' }
 * Pause or resume an active MiniMax H3 video generation (`process_video_batch`,
 * `generate_video`, or `edit_video`) without ending the tool call:
 * - 'now': pauses the active job in gufo (`POST /v1/videos/:id/pause`) and waits for 'resume'.
 * - 'after_current': lets gufo finish the current video, starts the LLM server, and waits for 'resume' before starting the next video.
 * - 'resume': resumes a paused run (or clears a queued 'after_current' pause).
 */
router.post('/video-batch/pause', (req, res) => {
  const id = Number(req.body?.conversation_id);
  if (!db.prepare('SELECT 1 FROM conversations WHERE id = ? AND user_id = ?').get(id, req.user.id)) {
    return res.status(404).json({ error: 'conversation not found' });
  }
  const mode = String(req.body?.mode || 'after_current').trim().toLowerCase();
  if (!['now', 'after_current', 'resume'].includes(mode)) {
    return res.status(400).json({ error: 'mode must be "now", "after_current", or "resume"' });
  }
  const result = requestBatchPause({
    conversationId: id,
    callId: req.body?.call_id || null,
    mode
  });
  res.json({ ok: true, ...result });
});

/** GET /api/chat/:id/video-batch -> inspect this chat's isolated video batch queue & pause status. */
router.get('/:id/video-batch', (req, res) => {
  const id = Number(req.params.id);
  if (!db.prepare('SELECT 1 FROM conversations WHERE id = ? AND user_id = ?').get(id, req.user.id)) {
    return res.status(404).json({ error: 'conversation not found' });
  }
  res.json({ ok: true, ...getVideoBatchStatus({ conversationId: id }) });
});

/** GET /api/chat/:id/long-video -> inspect this chat's long-video plan & prompts (for terminal prompt viewer). */
router.get('/:id/long-video', (req, res) => {
  const id = Number(req.params.id);
  const conv = db.prepare('SELECT * FROM conversations WHERE id = ? AND user_id = ?').get(id, req.user.id);
  if (!conv) return res.status(404).json({ error: 'conversation not found' });

  const source = String(req.query?.source || '').trim().toLowerCase();
  const loadAgentPlan = () => {
    try {
      const projAbs = runWithPolicy(conv, () => resolvePath('studio/project.json', { mustExist: true }));
      const proj = JSON.parse(fs.readFileSync(projAbs, 'utf8'));
      if (source === 'video_agent_shots') {
        const shots = Array.isArray(proj?.shots) ? proj.shots : [];
        if (!shots.length) return null;
        return {
          initialized: true,
          source: 'video_agent_shots',
          prompts: shots.map((s, idx) => ({
            kind: 'shot',
            index: idx + 1,
            label: `Shot #${s.seq ?? idx + 1} — ${s.title || s.id}`,
            seconds: s.seconds || proj?.config?.shot_seconds || 8,
            prompt: s.compiled_prompt || s.prompt || '',
            negative_prompt: s.negative_prompt || '',
            reference_images: s.reference_images || []
          })),
          prompt_meta: {
            mode: 'generate_shots',
            title: proj.title || 'Video Project',
            size: proj?.config?.video_size || '416x768',
            segment_count: shots.length
          }
        };
      }
      const lv = proj?.long_video;
      if (!lv) return null;
      const segs = Array.isArray(lv.segments) ? lv.segments : [];
      const { prompts, prompt_meta } = buildLongVideoPromptEntries(lv.config || {}, segs);
      return {
        initialized: true,
        source: 'video_agent',
        status: lv.status || 'draft',
        last_output_path: lv.output_path || null,
        error: lv.error || null,
        config: lv.config || {},
        segment_count: segs.length,
        prompts,
        prompt_meta
      };
    } catch {
      return null;
    }
  };

  if (source === 'video_agent' || source === 'video_agent_shots') {
    const agent = loadAgentPlan();
    return res.json({ ok: true, ...(agent || { initialized: false, prompts: [], prompt_meta: null }) });
  }
  const minimax = getLongVideoStatus({ conversationId: id });
  if (minimax.initialized) {
    return res.json({ ok: true, source: 'minimax_video', ...minimax });
  }
  const fallbackAgent = loadAgentPlan();
  return res.json({ ok: true, ...(fallbackAgent || minimax) });
});

/**
 * POST /api/chat/steer { conversation_id, content, target?: 'auto' | 'agent' | 'subagent' }
 * Inject user guidance mid-flight into the active turn or subagent.
 */
router.post('/steer', (req, res) => {
  const id = Number(req.body?.conversation_id);
  const content = String(req.body?.content || '').trim();
  if (!db.prepare('SELECT 1 FROM conversations WHERE id = ? AND user_id = ?').get(id, req.user.id)) {
    return res.status(404).json({ error: 'conversation not found' });
  }
  if (!content) return res.status(400).json({ error: 'content is required' });
  const steered = addSteering(id, { content, target: req.body?.target || 'auto' });
  res.json({ ok: true, steered });
});

/**
 * GET /api/chat/llm-preflight
 * Fast check before sending a new message:
 * - 'ready'              -> configured LLM server is up
 * - 'none_running'       -> no gufo process running (safe to auto-start LLM)
 * - 'llm_starting'       -> gufo LLM process already booting up
 * - 'other_gufo_running' -> a non-LLM gufo process (image/video/upscaler) is running; UI should ask user before closing it
 * - 'skipped' | 'no_script' -> auto-management not applicable
 */
router.get('/llm-preflight', async (req, res) => {
  try {
    const info = await inspectGufoLlmState();
    const isAdmin = !!req.user?.is_admin;
    res.json({
      status: info.status,
      can_manage: isAdmin,
      processes: (info.processes || []).map((p) => ({
        pid: p.pid,
        name: p.name,
        kind: p.kind,
        label: p.label,
        ...(isAdmin ? { command: p.commandLine } : {})
      }))
    });
  } catch (e) {
    res.status(500).json({ error: e?.message || String(e) });
  }
});

/**
 * POST /api/chat/ensure-llm { force_kill_others?: boolean }
 * Starts the local gufo LLM server (if not running) and waits until it answers.
 * Refuses to kill a running non-LLM gufo process unless force_kill_others is true.
 * Starting/stopping host processes requires admin privileges.
 */
router.post('/ensure-llm', async (req, res) => {
  const forceKillOthers = !!req.body?.force_kill_others;
  const pre = await inspectGufoLlmState();
  if (pre.status === 'ready' || pre.status === 'skipped' || pre.status === 'no_script') {
    return res.json({ ok: true, status: pre.status, started: false, closed_others: false });
  }
  if (pre.status === 'other_gufo_running' && !forceKillOthers) {
    return res.status(409).json({
      ok: false,
      status: 'other_gufo_running',
      processes: (pre.processes || []).map((p) => ({
        pid: p.pid,
        name: p.name,
        kind: p.kind,
        label: p.label,
        ...(req.user?.is_admin ? { command: p.commandLine } : {})
      }))
    });
  }
  if (!req.user?.is_admin && (pre.status === 'none_running' || forceKillOthers)) {
    return res.status(403).json({
      ok: false,
      status: 'forbidden',
      error: 'Only an administrator can start or stop the local LLM server.'
    });
  }

  const ac = new AbortController();
  const onClose = () => {
    if (!res.writableEnded) ac.abort();
  };
  res.on('close', onClose);
  try {
    const result = await ensureLlmReady({ forceKillOthers, signal: ac.signal });
    if (res.writableEnded) return undefined;
    if (result.status === 'other_gufo_running') {
      return res.status(409).json({ ok: false, status: 'other_gufo_running', processes: result.processes || [] });
    }
    if (!result.ok) {
      const code = result.status === 'aborted' ? 499 : 502;
      return res.status(code).json({ ok: false, status: result.status, error: result.error || 'Failed to start LLM server' });
    }
    return res.json({
      ok: true,
      status: result.status,
      started: !!result.started,
      closed_others: !!result.closedOthers
    });
  } finally {
    res.off('close', onClose);
  }
});

/**
 * POST /api/chat/compact { conversation_id }
 * Manually roll older turns into the summary right now, without waiting for the
 * auto-compress threshold. Refuses while a generation is running for this chat
 * (compacting mid-turn would change the context the model is answering against).
 */
router.post('/compact', async (req, res) => {
  const id = Number(req.body?.conversation_id);
  const conversation = loadConversation(id);
  if (!conversation || conversation.user_id !== req.user.id) {
    return res.status(404).json({ error: 'conversation not found' });
  }
  if (activeRuns().some((r) => r.conversation_id === id)) {
    return res.status(409).json({ error: 'Stop the current generation before compacting.' });
  }
  const cfg = turnConfig(conversation, {});
  if (!cfg.model) return res.status(400).json({ error: 'No model selected. Set a model in Settings first.' });
  const level = normalizeCompactLevel(req.body?.level);
  const result = await compressNow(conversation, cfg, () => {}, undefined, level);
  if (result.error) return res.status(502).json({ error: result.error });
  res.json({
    ok: true,
    compressed: !!result.compressed,
    skipped: result.skipped || null,
    level,
    before_tokens: result.tokensBefore || 0,
    after_tokens: result.tokensAfter || 0,
    context: contextStatus(conversation, cfg)
  });
});

function autoTitle(conversation, text) {
  if (conversation.title && conversation.title !== 'New chat') return;
  const base = text.replace(/\s+/g, ' ').trim();
  if (!base) return;
  const title = base.length > 48 ? `${base.slice(0, 48).trimEnd()}…` : base;
  db.prepare("UPDATE conversations SET title = ?, updated_at = datetime('now') WHERE id = ?").run(title, conversation.id);
  conversation.title = title;
  const updatedDir = syncDefaultChatWorkdir(conversation.id, title);
  if (updatedDir) conversation.workdir = updatedDir;
}

export default router;
