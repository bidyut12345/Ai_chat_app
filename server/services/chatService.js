/**
 * Chat orchestration: builds the message list from the database, runs the
 * OpenAI-compatible chat completion with an MCP tool-calling loop, and
 * persists everything (including tool traffic) to SQLite.
 */
import { db, syncDefaultChatWorkdir } from '../db.js';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { chatCompletion, consumeChatStream, mcpToolsToOpenAi, unavailableToolResult, formatRetryDelay } from './openai.js';
import { allTools, callTool, ensureChatServersConnected } from './mcpManager.js';
import { isPreApproved, requestApproval, denialResult } from './approvals.js';
import { getInteractiveTools, handleQuestionTool } from './questions.js';
import { toolNeedsApproval, runWithConversation, resolvePath, fileRoot } from './builtin/policy.js';
import { buildMemorySystemBlock } from './memory.js';
import { runWithFileChanges } from './fileChanges.js';
import { maybeCompress, trimMessagesInPlace, generateTitle, pruneToolCallPayload } from './context.js';
import { MINIMAX_H3_PROMPT_RULES } from './builtin/videoServer.js';
import { hasPendingLlmRestart, waitForPendingLlmRestart } from './builtin/gpuMedia.js';

const MAX_TOOL_RESULT_CHARS = 12500;
const PROJECT_INSTRUCTIONS_MAX_CHARS = 8000;
const PROJECT_INSTRUCTION_FILES = ['AGENTS.md', 'RISRIGPT.md', '.risrigpt.md'];
const PARALLEL_READONLY_TOOLS = new Set([
  'files__read_file',
  'files__list_directory',
  'files__file_info',
  'files__search_files',
  'files__search_text'
]);
const FILE_MUTATING_TOOLS = new Set([
  'files__write_file',
  'files__edit_file',
  'files__delete_path',
  'files__move_path',
  'files__copy_path',
  'files__unzip'
]);
const LOOP_EXEMPT_TOOLS = new Set([
  'ask_question',
  'AskUserQuestion',
  'ask_user_question',
  'background__wait_timer',
  'background__list_tasks',
  'shell__job_output',
  'shell__list_jobs',
  'video_agent__get_project_state',
  'video_agent__view_long_video',
  'minimax_video__view_video_batch',
  'minimax_video__view_long_video'
]);
const RAW_STRING_PARAMS = new Set([
  'content', 'target', 'replacement', 'code', 'command', 'query', 'path', 'from', 'to', 'text', 'description', 'prompt'
]);
// A model that keeps asking for tools we do not have (llama.cpp wrappers inject
// their own) would otherwise loop forever, since the default round cap is
// unlimited. Stop after this many consecutive "unavailable tool" rounds.
const MAX_UNAVAILABLE_ROUNDS = 3;

/**
 * Text handed back to the model when the user cancels a running tool call.
 * Explicitly tells the model not to retry so generation can continue.
 */
function cancelledToolResult(name) {
  return `The user cancelled the "${name}" tool call before it finished. ` +
    `Do not retry this tool call. Continue your response without it, ` +
    `and briefly acknowledge that the action was cancelled if relevant.`;
}

/** Tools that leave a file behind, and which argument names the result. */
const PRODUCING_TOOLS = {
  'files__write_file': 'path',
  'files__edit_file': 'path',
  'files__create_directory': 'path',
  'files__copy_path': 'to',
  'files__move_path': 'to',
  'files__zip': 'path',
  'files__share_workspace': 'path'
};

export function clampText(s, maxChars = MAX_TOOL_RESULT_CHARS) {
  if (typeof s !== 'string') return '';
  if (s.length <= maxChars) return s;
  let cut = maxChars;
  // Prefer stopping at a clean line boundary so code/output isn't split mid-line.
  const nl = s.lastIndexOf('\n', maxChars);
  if (nl >= Math.floor(maxChars * 0.8)) cut = nl;
  const omitted = s.length - cut;
  return `${s.slice(0, cut)}\n…[truncated ${omitted} chars]`;
}

function parseRawParamValue(paramName, rawVal) {
  if (RAW_STRING_PARAMS.has(paramName.toLowerCase())) return rawVal;
  const trimmed = rawVal.trim();
  if (
    trimmed === 'true' || trimmed === 'false' || trimmed === 'null' ||
    (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
    (trimmed.startsWith('[') && trimmed.endsWith(']')) ||
    /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(trimmed)
  ) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return rawVal;
    }
  }
  return rawVal;
}

/**
 * Fallback parser for models that emit <tool_call> tags in assistant content
 * (e.g. Qwen, DeepSeek or local templates running without native tool streaming).
 */
export function extractRawToolCalls(content) {
  if (typeof content !== 'string' || !content.includes('<tool_call>')) return null;
  const toolCalls = [];
  let remaining = content;

  const toolCallRe = /<tool_call>([\s\S]*?)<\/tool_call>/gi;
  let match;
  while ((match = toolCallRe.exec(content)) !== null) {
    const inner = match[1].trim();
    let fnName = '';
    let argsObj = {};

    // Pattern A: <function=Name>\n<parameter=p1>...</parameter>\n<parameter=p2>...</parameter>\n</function>
    const fnMatch = /<function=([^>]+)>([\s\S]*?)<\/function>/i.exec(inner);
    if (fnMatch) {
      fnName = fnMatch[1].trim();
      const fnBody = fnMatch[2].trim();
      const paramMatches = [...fnBody.matchAll(/<parameter=([^>]+)>([\s\S]*?)<\/parameter>/gi)];
      if (paramMatches.length) {
        for (const pm of paramMatches) {
          const paramName = pm[1].trim();
          // Trim a single leading/trailing newline added by XML formatting without corrupting code indentation.
          const paramVal = pm[2].replace(/^\r?\n/, '').replace(/\r?\n$/, '');
          argsObj[paramName] = parseRawParamValue(paramName, paramVal);
        }
      } else {
        try {
          argsObj = JSON.parse(fnBody);
        } catch {
          argsObj = { raw: fnBody };
        }
      }
    } else {
      // Pattern B: JSON inside <tool_call>
      try {
        const parsed = JSON.parse(inner);
        fnName = parsed.name || parsed.function?.name || '';
        argsObj = parsed.arguments || parsed.parameters || parsed.function?.arguments || {};
        if (typeof argsObj === 'string') {
          try { argsObj = JSON.parse(argsObj); } catch {}
        }
      } catch {}
    }

    if (fnName) {
      toolCalls.push({
        id: `call_raw_${Date.now()}_${toolCalls.length}`,
        type: 'function',
        function: {
          name: fnName,
          arguments: typeof argsObj === 'string' ? argsObj : JSON.stringify(argsObj)
        }
      });
      remaining = remaining.replace(match[0], '').trim();
    }
  }

  if (toolCalls.length) {
    return { toolCalls, cleanedContent: remaining };
  }
  return null;
}

/** The path argument of a producing tool, with the archive defaults applied. */
function producedPathArg(qualifiedName, args) {
  const key = PRODUCING_TOOLS[qualifiedName];
  if (!key) return null;
  let raw = args?.[key];
  // "Share the workspace" may omit its path and use the default archive name.
  if (qualifiedName === 'files__share_workspace' && (typeof raw !== 'string' || !raw.trim())) {
    raw = 'workspace.zip';
  }
  if (typeof raw !== 'string' || !raw.trim()) return null;
  if ((qualifiedName === 'files__zip' || qualifiedName === 'files__share_workspace') && !/\.zip$/i.test(raw)) {
    raw += '.zip';
  }
  return raw;
}

/** Describe a file a tool just wrote, so the browser can offer a download. */
function describeProducedFile(qualifiedName, args) {
  const rawPath = producedPathArg(qualifiedName, args);
  if (!rawPath) return null;
  try {
    const abs = resolvePath(rawPath, { mustExist: true });
    const st = fs.statSync(abs);
    return {
      path: abs,
      name: path.basename(abs),
      dir: st.isDirectory(),
      size: st.isDirectory() ? null : st.size,
      mtime: st.mtime.toISOString()
    };
  } catch {
    return null;
  }
}

/** Extract audio files produced by TTS / music / video_agent tools so the UI renders an inline player. */
function extractToolAudioFiles(name, resultText) {
  const isTts = name && name.startsWith('qwen3_tts__') && name !== 'qwen3_tts__list_voices';
  const isMaya2 = name && name.startsWith('maya2_tts__') && name !== 'maya2_tts__list_voices';
  const isAceMusic = name && name.startsWith('acemusic__') && name !== 'acemusic__get_status';
  const isVideoAgentAudio = name === 'video_agent__create_audio_asset';
  if (!isTts && !isMaya2 && !isAceMusic && !isVideoAgentAudio) return [];
  if (typeof resultText !== 'string') return [];
  const paths = [];
  try {
    const parsed = JSON.parse(resultText);
    if (typeof parsed?.path === 'string') paths.push(parsed.path);
    if (Array.isArray(parsed?.files)) {
      for (const f of parsed.files) {
        if (typeof f?.path === 'string') paths.push(f.path);
      }
    }
  } catch { return []; }
  const out = [];
  for (const rel of paths) {
    try {
      const abs = resolvePath(rel, { mustExist: true });
      const st = fs.statSync(abs);
      if (st.isFile()) {
        out.push({
          path: abs,
          name: path.basename(abs),
          dir: false,
          size: st.size,
          mtime: st.mtime.toISOString()
        });
      }
    } catch {}
  }
  return out;
}

/** Extract an image produced by screenshot tools so multimodal models can see it. */
function extractToolImage(name, args, resultText) {
  let imgPath = null;
  if (name && (name.startsWith('qwen_image__') || name.startsWith('ming_image__')) && typeof resultText === 'string') {
    // The image tools report "saved-image.png (123 KB)" lines; feed the first
    // saved PNG back to the multimodal model so it can see what it generated.
    const m = /^([^\n]+\.png) \(\d+ KB\)/m.exec(resultText);
    if (m) {
      try {
        const p = resolvePath(m[1].trim(), { mustExist: false });
        if (fs.existsSync(p)) imgPath = p;
      } catch {}
    }
  }
  if (name === 'memory__use_visual_memory' && typeof resultText === 'string') {
    try {
      const parsed = JSON.parse(resultText);
      if (parsed?.path && fs.existsSync(parsed.path)) imgPath = parsed.path;
    } catch {}
  }
  if (name && name.startsWith('video_agent__') && typeof resultText === 'string') {
    try {
      const parsed = JSON.parse(resultText);
      if (typeof parsed?.preview_image === 'string' && parsed.preview_image) {
        const p = resolvePath(parsed.preview_image, { mustExist: false });
        if (fs.existsSync(p)) imgPath = p;
      }
    } catch {}
  }
  if (name && name.endsWith('__screenshot')) {
    if (args?.path && typeof args.path === 'string') {
      try {
        const p = resolvePath(args.path, { mustExist: false });
        if (fs.existsSync(p)) imgPath = p;
      } catch {}
    }
    if (!imgPath && typeof resultText === 'string') {
      try {
        const parsed = JSON.parse(resultText);
        if (parsed?.path && fs.existsSync(parsed.path)) imgPath = parsed.path;
      } catch {}
      if (!imgPath) {
        const m = /^(?:Saved [^\n]+\n)([^\n]+\.png)/m.exec(resultText);
        if (m && fs.existsSync(m[1].trim())) imgPath = m[1].trim();
      }
    }
  }
  if (imgPath && fs.existsSync(imgPath)) {
    try {
      const size = fs.statSync(imgPath).size;
      if (size > 4 * 1024 * 1024) {
        return { path: imgPath, dataUrl: null };
      }
      const buf = fs.readFileSync(imgPath);
      if (buf.length > 0) {
        return {
          path: imgPath,
          dataUrl: `data:image/png;base64,${buf.toString('base64')}`
        };
      }
    } catch {}
  }
  return null;
}

// Image, video, and audio extensions the browser can preview or play inline.
const IMAGE_EXT_RE = /\.(png|jpe?g|gif|webp|bmp|avif|ico)$/i;
const VIDEO_EXT_RE = /\.(mp4|webm|mov)$/i;
const AUDIO_EXT_RE = /\.(wav|mp3|ogg|oga|flac|m4a|aac|opus|weba)$/i;
// Folders that are never worth scanning for produced images.
const SCAN_SKIP = new Set(['node_modules', '.git', '.venv', 'venv', '__pycache__', 'dist', 'build', '.next', '.cache']);
const SCAN_MAX_FILES = 4000;
const SCAN_MAX_DEPTH = 6;

/**
 * A tool that is not a files__* writer (shell curl/Invoke-WebRequest, an MCP
 * image tool, python, etc.) can still drop pictures into the working folder.
 * Collect those so the browser can preview them even though no file_created
 * event was emitted for a producing tool. Best-effort: never throws.
 */
function findNewImages(root, sinceMs, knownPaths) {
  const found = [];
  let visited = 0;
  const walk = (dir, depth) => {
    if (depth > SCAN_MAX_DEPTH || visited > SCAN_MAX_FILES) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const ent of entries) {
      if (visited > SCAN_MAX_FILES) return;
      if (ent.isDirectory()) {
        if (SCAN_SKIP.has(ent.name) || ent.name.startsWith('.')) continue;
        walk(path.join(dir, ent.name), depth + 1);
        continue;
      }
      if (!ent.isFile() || (!IMAGE_EXT_RE.test(ent.name) && !VIDEO_EXT_RE.test(ent.name) && !AUDIO_EXT_RE.test(ent.name))) continue;
      visited += 1;
      const abs = path.join(dir, ent.name);
      if (knownPaths.has(abs)) continue;
      let st;
      try { st = fs.statSync(abs); } catch { continue; }
      if (st.mtimeMs < sinceMs) continue;
      found.push({
        path: abs,
        name: ent.name,
        dir: false,
        size: st.size,
        mtime: st.mtime.toISOString()
      });
    }
  };
  try { walk(root, 0); } catch { /* best-effort */ }
  return found;
}

/** Merge per-round usage / timing counters reported by the server. */
function mergeStats(total, usage, timings) {
  const round = { r: total.rounds.length + 1, prompt: 0, completion: 0, prompt_ms: 0, predicted_ms: 0 };
  if (usage) {
    round.prompt = Number(usage.prompt_tokens) || 0;
    round.completion = Number(usage.completion_tokens) || 0;
    total.promptTokens += round.prompt;
    total.completionTokens += round.completion;
    // Authoritative rates reported by the server (already account for
    // speculative decoding). Keep the last non-null value seen.
    const ups = Number(usage.prompt_tokens_per_second);
    const ucs = Number(usage.completion_tokens_per_second);
    if (Number.isFinite(ups) && ups > 0) { total.usagePpS = ups; round.pp_s = ups; }
    if (Number.isFinite(ucs) && ucs > 0) { total.usageTgS = ucs; round.tg_s = ucs; }
  }
  if (timings) {
    round.prompt_ms = Number(timings.prompt_ms) || 0;
    round.predicted_ms = Number(timings.predicted_ms) || 0;
    total.promptMs += round.prompt_ms;
    total.predictedMs += round.predicted_ms;
    const tps = Number(timings.prompt_per_second);
    const tcs = Number(timings.predicted_per_second);
    if (Number.isFinite(tps) && tps > 0) { total.timingPpS = tps; round.pp_s = round.pp_s ?? tps; }
    if (Number.isFinite(tcs) && tcs > 0) { total.timingTgS = tcs; round.tg_s = round.tg_s ?? tcs; }
  }
  total.rounds.push(round);
  return total;
}

/**
 * Tokens/second for prompt processing and generation.
 *
 * A server doing speculative decoding reports wall-clock rates that already
 * fold in the draft-model work; recomputing `tokens / predicted_ms` under-counts
 * it (predicted_ms sums every draft+target attempt). So trust the server's own
 * per-second figures when it provides them and only fall back to the ms math.
 */
function tokPerSecond(total) {
  const pp = total.usagePpS ?? total.timingPpS ??
    (total.promptMs > 0 && total.promptTokens > 0 ? total.promptTokens / (total.promptMs / 1000) : null);
  const tg = total.usageTgS ?? total.timingTgS ??
    (total.predictedMs > 0 && total.completionTokens > 0 ? total.completionTokens / (total.predictedMs / 1000) : null);
  return { pp, tg };
}

let insertMsg;
function msgInserter(database) {
  if (!insertMsg) insertMsg = database.prepare('INSERT INTO messages (conversation_id, role, content, image_url, tool_calls, tool_call_id) VALUES (?, ?, ?, ?, ?, ?)');
  return insertMsg;
}

/**
 * Heal a broken tool exchange before replaying it upstream.
 *
 * A turn killed by an upstream error or a user stop can leave an assistant
 * message whose tool calls never got results. Strict OpenAI-compatible servers
 * reject the whole next request when that is the tail of the history ("sending
 * a new message in the same conversation gives an error"). Fill every missing
 * result with a synthetic interruption message — persisted, so the history
 * stays consistent — and drop tool_calls that have no results at all.
 */
function healOrphanToolCalls(conversationId, msgs) {
  // Every tool result id already present in the rebuilt history.
  const have = new Set(msgs.filter((m) => m.role === 'tool').map((m) => m.tool_call_id));
  // Also count results persisted in the DB (defensive: buildMessages may have
  // dropped one whose call we didn't keep, but the id still exists).
  const interrupted = '[Interrupted: this tool call never ran (the generation stopped or failed). Do not retry it automatically; continue without it.]';
  // Rebuild so each assistant tool_calls message is immediately followed by a
  // result for every one of its calls. Missing results are synthesised and
  // persisted, which also fixes the "new message errors after a failed turn"
  // case where the orphaned assistant row sits mid-history (followed by a new
  // user message), not just at the tail.
  const out = [];
  let changed = false;
  for (const m of msgs) {
    out.push(m);
    if (m.role === 'assistant' && Array.isArray(m.tool_calls)) {
      for (const tc of m.tool_calls) {
        if (!tc?.id || have.has(tc.id)) continue;
        // Synthesise the missing result right after the call.
        const synth = { role: 'tool', tool_call_id: tc.id, content: interrupted };
        out.push(synth);
        have.add(tc.id);
        changed = true;
        msgInserter(db).run(conversationId, 'tool', interrupted, null, null, tc.id);
      }
    }
  }
  if (changed) {
    msgs.length = 0;
    for (const m of out) msgs.push(m);
  }
}

/** Store an assistant message, keeping its chain of thought and layout alongside it. */
function insertAssistant(conversationId, content, toolCalls, reasoning, segments, files) {
  const info = msgInserter(db).run(conversationId, 'assistant', content, null, toolCalls, null);
  if (reasoning || segments || files) {
    setExtras(info.lastInsertRowid, { reasoning, segments, files });
  }
  return info;
}

let updateMsgExtras;
/** Attach the per-reply extras (reasoning, ordered segments, files, stats) to a row. */
function setExtras(id, { reasoning, segments, files, durationMs, promptTokens, completionTokens, pp, tg, tokenDetail, error } = {}) {
  if (!updateMsgExtras) {
    updateMsgExtras = db.prepare(
      `UPDATE messages
          SET reasoning = COALESCE(?, reasoning),
              segments = COALESCE(?, segments),
              files = COALESCE(?, files),
              duration_ms = COALESCE(?, duration_ms),
              prompt_tokens = COALESCE(?, prompt_tokens),
              completion_tokens = COALESCE(?, completion_tokens),
              pp_tok_s = COALESCE(?, pp_tok_s),
              tg_tok_s = COALESCE(?, tg_tok_s),
              token_detail = COALESCE(?, token_detail),
              error = COALESCE(?, error)
        WHERE id = ?`
    );
  }
  updateMsgExtras.run(
    reasoning ?? null,
    segments ?? null,
    files ?? null,
    durationMs ?? null,
    promptTokens ?? null,
    completionTokens ?? null,
    pp ?? null,
    tg ?? null,
    tokenDetail ?? null,
    error ?? null,
    id
  );
}

let updateToolExtras;
/** Record how long a tool call took and whether the user cancelled it. */
function setToolExtras(id, durationMs, cancelled) {
  if (!updateToolExtras) {
    updateToolExtras = db.prepare('UPDATE messages SET tool_duration_ms = ?, tool_cancelled = ? WHERE id = ?');
  }
  updateToolExtras.run(durationMs ?? null, cancelled ? 1 : 0, id);
}

/**
 * Coerce one assistant tool call into a shape the upstream will accept.
 * Some models emit malformed `arguments` JSON; keep the call but replace the
 * broken arguments with `{}` so replay never sends invalid JSON upstream.
 * Returns null when the call is beyond repair (no id or no function name).
 */
export function normalizeToolCall(tc) {
  const id = tc && typeof tc.id === 'string' ? tc.id : '';
  const name = tc?.function?.name;
  if (!id || typeof name !== 'string' || !name) return null;
  let args = tc.function.arguments;
  if (typeof args !== 'string') args = args == null ? '' : JSON.stringify(args);
  if (!args) args = '{}';
  try {
    JSON.parse(args);
  } catch {
    args = '{}';
  }
  return { id, type: 'function', function: { name, arguments: args } };
}

/** Parse a stored assistant tool_calls blob into a clean, replayable array (or null). */
function parseStoredToolCalls(raw) {
  let tcs;
  try {
    tcs = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!Array.isArray(tcs)) return null;
  const clean = tcs.map(normalizeToolCall).filter(Boolean);
  return clean.length ? clean : null;
}

const IMAGE_EXT_MIME = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp'
};

const MAX_INLINE_IMAGE_BYTES = 20 * 1024 * 1024;

/**
 * Extract local image file paths mentioned in a user message and load them as
 * base64 data URLs, respecting the active conversation's file-access policy.
 */
export function resolveMessageImagePaths(text) {
  if (!text || typeof text !== 'string') return [];
  const candidates = [];
  const seenRaw = new Set();
  const addCandidate = (raw) => {
    const s = String(raw || '').trim();
    if (!s || /^(https?:|data:)/i.test(s) || seenRaw.has(s)) return;
    seenRaw.add(s);
    candidates.push(s);
  };

  // 1. Quoted or backticked paths (may contain spaces)
  const quotedRe = /(["'`])([^"'`\r\n]+?\.(?:png|jpe?g|webp|gif|bmp))\1/gi;
  let match;
  while ((match = quotedRe.exec(text)) !== null) {
    addCandidate(match[2]);
  }

  // 2. Unquoted Windows drive paths (e.g. C:\foo\bar.png or D:/a/b.jpg)
  const winRe = /\b([A-Za-z]:[\\/][^\s"'`<>|*?]+?\.(?:png|jpe?g|webp|gif|bmp))(?=$|[\s),.\];!?])/gi;
  while ((match = winRe.exec(text)) !== null) {
    addCandidate(match[1]);
  }

  // 3. Unquoted relative/unix paths or bare filenames (e.g. ./a.png, dir/b.jpg, c.webp)
  const relRe = /(?:^|[\s(\[,])((?:\.{1,2}[\\/]|\/)?[^\s"'`<>|*?:]+?\.(?:png|jpe?g|webp|gif|bmp))(?=$|[\s),.\];!?])/gi;
  while ((match = relRe.exec(text)) !== null) {
    addCandidate(match[1]);
  }

  const dataUrls = [];
  const seenAbs = new Set();
  for (const raw of candidates) {
    try {
      const abs = resolvePath(raw, { mustExist: true });
      if (seenAbs.has(abs)) continue;
      const st = fs.statSync(abs);
      if (!st.isFile() || st.size <= 0 || st.size > MAX_INLINE_IMAGE_BYTES) continue;
      const ext = path.extname(abs).toLowerCase();
      const mime = IMAGE_EXT_MIME[ext];
      if (!mime) continue;
      seenAbs.add(abs);
      const buf = fs.readFileSync(abs);
      dataUrls.push(`data:${mime};base64,${buf.toString('base64')}`);
    } catch {
      // Ignore non-existent paths or paths outside the chat's allowed file scope.
    }
  }
  return dataUrls;
}

/** Rebuild the OpenAI message list for a conversation, including tool traffic. */
export function buildMessages(conversationId, { systemPrompt, extraSystem, summary, summarizedUpto } = {}) {
  const msgs = [];
  const sysParts = [`[Conversation #${conversationId}]`];
  if (systemPrompt && systemPrompt.trim()) sysParts.push(systemPrompt.trim());
  if (extraSystem && extraSystem.trim()) sysParts.push(extraSystem.trim());
  const sys = sysParts.join('\n\n');
  if (sys) msgs.push({ role: 'system', content: sys });
  // Older turns rolled into a summary (auto-compress): replay a compact recap
  // instead of the verbatim history, so the prompt stays within budget.
  if (summary) msgs.push({ role: 'system', content: `[Summary of earlier conversation]\n${summary}` });
  const rows = db
    .prepare('SELECT role, content, image_url, tool_calls, tool_call_id, error FROM messages WHERE conversation_id = ? AND id > ? ORDER BY id')
    .all(conversationId, summarizedUpto || 0);
  // ids referenced by an assistant message we actually kept, so we never emit an
  // orphaned `tool` message (a tool result with no matching call breaks strict servers).
  const liveIds = new Set();
  for (const r of rows) {
    if (r.role === 'system') continue;
    // A failed reply that produced no text carries only a UI error notice. It is
    // not part of the conversation, so never replay it as an empty assistant turn.
    if (r.error && !(r.content || '').trim() && !r.tool_calls) continue;
    if (r.role === 'tool') {
      if (r.tool_call_id && liveIds.has(r.tool_call_id)) {
        msgs.push({ role: 'tool', tool_call_id: r.tool_call_id, content: r.content || '' });
        if (r.image_url) {
          msgs.push({
            role: 'user',
            content: [
              { type: 'text', text: '[Screenshot from tool]' },
              { type: 'image_url', image_url: { url: r.image_url } }
            ]
          });
        }
      }
      continue;
    }
    const m = { role: r.role, content: r.content || '' };
    const parts = [];
    if (r.image_url) {
      // OpenAI-compatible vision wants `content` as an array of typed parts, NOT
      // a top-level image_url field (which most servers silently ignore — the
      // model then "sees" no image and reaches for file tools to read it).
      if (r.content) parts.push({ type: 'text', text: r.content });
      parts.push({ type: 'image_url', image_url: { url: r.image_url } });
    }
    if (r.role === 'user' && r.content) {
      const pathImages = resolveMessageImagePaths(r.content);
      if (pathImages.length) {
        if (!parts.length) parts.push({ type: 'text', text: r.content });
        parts.push({
          type: 'text',
          text: '[Image(s) from the file path(s) above are attached below for vision. Inspect them directly with vision rather than writing a script to read or OCR them.]'
        });
        for (const dataUrl of pathImages) {
          parts.push({ type: 'image_url', image_url: { url: dataUrl } });
        }
      }
    }
    if (parts.length) m.content = parts;
    if (r.role === 'assistant' && r.tool_calls) {
      const tcs = parseStoredToolCalls(r.tool_calls);
      if (tcs) {
        // Prune bulky historical write_file / edit_file arguments so cross-turn
        // prompts stay compact, match contextStatus(), and reuse the KV prefix.
        m.tool_calls = tcs.map(pruneToolCallPayload);
        for (const tc of tcs) liveIds.add(tc.id);
      }
    }
    msgs.push(m);
  }
  healOrphanToolCalls(conversationId, msgs);
  return msgs;
}

const turnContextStore = new AsyncLocalStorage();

export function runWithTurnContext(ctx, fn) {
  return turnContextStore.run(ctx, fn);
}

export function currentTurnContext() {
  return turnContextStore.getStore() || null;
}

/**
 * Run one chat turn with the conversation's own tool policy active, so the
 * built-in file and shell tools resolve paths, approvals and scopes per chat.
 * The turn is also tied to the user message that started it, so every text file
 * the tools change is recorded against that message for diff + revert.
 */
export function runChatTurn({ emit, signal, toolControl, conversation, cfg, useTools, extraSystem, aiTitle, turnMessageId, runObj }) {
  const turnCtx = { emit, signal, toolControl, conversation, cfg, useTools, turnMessageId, runObj, activeToolCallId: null, activeCallSignal: null };
  return runWithTurnContext(turnCtx, () =>
    runWithConversation(conversation, () =>
      runWithFileChanges({ conversationId: conversation.id, messageId: turnMessageId }, () =>
        runChatTurnInner({ emit, signal, toolControl, conversation, cfg, useTools, extraSystem, aiTitle, runObj, turnCtx })
      )
    )
  );
}

async function runChatTurnInner({ emit, signal, toolControl, conversation, cfg, useTools, extraSystem, aiTitle, runObj, turnCtx }) {
  // The upstream request is aborted when the user presses Stop (the run's
  // signal). A browser merely disconnecting does NOT abort — see runManager.
  const abortSignal = signal || new AbortController().signal;

  // Fold older turns into a summary when the prompt would exceed the budget,
  // so long tool-heavy chats don't resend hundreds of thousands of tokens.
  try {
    await maybeCompress(conversation, cfg, emit, abortSignal);
  } catch {
    /* compression is best-effort; proceed with full history on failure */
  }

  if (useTools) await ensureChatServersConnected(conversation);
  const mcpToolList = useTools ? allTools(conversation) : [];
  const hasMinimaxVideo = mcpToolList.some((t) =>
    t.qualifiedName === 'minimax_video__generate_video'
    || t.qualifiedName === 'minimax_video__edit_video'
    || t.qualifiedName === 'minimax_video__add_to_video_batch'
    || t.qualifiedName === 'minimax_video__insert_to_video_batch'
    || t.qualifiedName === 'minimax_video__add_long_video_to_batch'
    || t.qualifiedName === 'minimax_video__process_video_batch'
    || t.qualifiedName === 'minimax_video__init_long_video'
    || t.qualifiedName === 'minimax_video__add_long_video_segment'
    || t.qualifiedName === 'minimax_video__insert_long_video_segment'
    || t.qualifiedName === 'minimax_video__remove_long_video_segment'
    || t.qualifiedName === 'minimax_video__clear_long_video'
    || t.qualifiedName === 'minimax_video__process_long_video'
  );
  const videoSystemGuide =
    `When calling minimax_video__generate_video, minimax_video__edit_video, minimax_video__add_to_video_batch, minimax_video__insert_to_video_batch, minimax_video__process_video_batch, or the long-video tools:\n` +
    `- The running video model is MiniMax-H3 Ref2VA (default \`variant: "original"\` Pruned BF16; pass \`variant: "s3"\` only if Sulphur-3 INT8 is requested). ALWAYS put ALL 6 Ref2VA sections in exact order ("subject_definitions:", "summary:", "retention_analysis:", "detailed_description:", "overall_soundscape:", "non_diegetic_music:") inside the single "prompt" parameter as plain text (never create separate tool fields for those sections, and NEVER use Base-mode lines like "For the target video, at 0.00 seconds..." or "integrated_multimodal_description:").\n` +
    `- ALWAYS pass ALL parameters (including defaults) explicitly, including duration ("seconds"), denoising steps ("steps"), CFG ("cfg_scale"), and resolution/orientation ("size" as WIDTHxHEIGHT multiples of 32 between 32 and 4096, e.g. "320x576" for 320p vertical, "480x864" for 480p vertical, "768x1344" for 720p vertical).\n` +
    `- TeaCache is ON by default (\`enable_teacache: true\`, ~2x faster; pass \`enable_teacache: false\` only to disable). Fast BF16 WMMA VisualVAE is ON by default (\`vae_fp32: false\`); pass \`vae_fp32: true\` only if explicitly requested because FP32 VAE decoding is much slower. Recommend \`steps: 30-35\` and \`cfg_scale: 1\` by default (use \`cfg_scale: 2.5-3\` only when negative prompt guidance is needed). For fast drafts, pass \`turbo: true\` (off by default; attaches Turbo LoRA with \`steps: 8\` and \`cfg_scale: 1.0\`). \`ref_token_upscale\` and \`dense_attention\` default to \`false\`.\n` +
    `- Split multi-segment Long Video workflow (up to 10 minutes / 600s / 120 segments via dedicated \`/v1/long-videos\`; NEVER a single monolithic call):\n` +
    `  1) Call \`minimax_video__init_long_video\` with shared settings (\`size\`, \`steps\`, \`cfg_scale\`, \`negative_prompt\`, \`audio_continuation\` ON by default with \`overlap_frames\` 0|17|34 default 17, optional \`ace_music: { enabled, caption, lyrics, language, seed }\` OFF by default, optional \`driving_audio\`, and separate shared \`reference_images\` <=9 & \`reference_audios\` <=3).\n` +
    `  2) Call \`minimax_video__add_long_video_segment\` ONCE PER SEGMENT with its own Ref2VA \`prompt\`, \`seconds\` (5..14.375), optional \`negative_prompt\`, \`cut_transition\`, \`first_frame\`/\`last_frame\`, and additional separate \`reference_images\` & \`reference_audios\`. Insert at a specific 1-based position with \`insert_long_video_segment\`, remove a segment with \`remove_long_video_segment\`, clear the plan or segments with \`clear_long_video\`, and inspect/edit/delete anytime with \`view_long_video\`, \`edit_long_video\`, and \`delete_long_video\`.\n` +
    `  3) Call \`minimax_video__process_long_video\` to render it standalone, OR call \`minimax_video__add_long_video_to_batch\` to snapshot it into this chat's video batch queue (optionally with \`clear_plan: true\` to start drafting the next long video).\n` +
    `- Two-step per-chat video batch workflow (each chat has its own isolated queue; there is no single-call generate_videos_batch):\n` +
    `  1) Queue clips ONE BY ONE using \`minimax_video__add_to_video_batch\` (appends next 1-based serial index #1, #2, ...) or \`minimax_video__insert_to_video_batch\` (inserts 1 item at 1-based \`index\`), and/or queue initialized multi-segment long videos using \`minimax_video__add_long_video_to_batch\` (append or insert at 1-based \`index\`). Inspect/manage the queue anytime with \`minimax_video__view_video_batch\` and \`minimax_video__remove_from_video_batch\`.\n` +
    `  2) Run all queued items (both regular clips and queued long videos) on one gufo session with \`minimax_video__process_video_batch\`, passing \`upscale\` (false by default; plus \`upscale_model\`: "3b"|"7b", \`upscale_scale\`: 2|4, \`upscale_target_height\`, \`upscale_steps\`, \`upscale_seed\`) and \`merge\` (true by default; plus \`merged_path\`, \`intermediate_codec\`), plus batch-wide defaults (\`seconds\`, \`size\`, \`steps\`, \`cfg_scale\`, \`negative_prompt\`, \`reference_images\`, \`enable_teacache\`, \`ref_token_upscale\`, \`dense_attention\`).\n` +
    `- Separate first-frame vs last-frame controls (do NOT mix them up): use \`first_frame\` or \`first_frame_from_last_video: true\` to set the **current video's first (opening) frame** (including when continuing from the last generated video's last frame); use \`last_frame\` or \`last_frame_from_last_video: true\` ONLY to set the **current video's last (ending) frame**. When continuing from the previous video's last frame into the new video's first frame, ALWAYS describe that \`<Picture N>\` in the prompt as \`<Picture N> is the first frame of [Shot 1]\` (NEVER write "is the last frame").\n` +
    `- Pose continuation & index references: \`pose_continuation_image\` accepts an image path, a video file path (auto-extracts its lossless .png last frame), or an earlier batch serial index (e.g. 1, "#1", "$ITEM_1_LAST_FRAME", "$PREV_LAST_FRAME"). You can also attach an earlier clip's last frame by 1-based serial index in \`reference_images\`, \`first_frame\`, \`last_frame\`, and \`pose_continuation_image\`, or set \`first_frame_from_last_video: true\` / \`last_frame_from_last_video: true\`.\n` +
    `- Reference label numbering matches attached inputs in order: \`reference_images\` first (\`<Picture 1>\`, ...), then \`pose_continuation_image\`, then \`first_frame\`, then \`last_frame\`. If NO images or videos are attached (text-only), write \`None.\` under \`subject_definitions:\` and \`retention_analysis:\`, use \`[text-to-video]\` in \`summary:\`, and NEVER mention \`<Picture 1>\`.\n` +
    `- Pre-merge SeedVR2 upscaling ("upscale": false by default) is also available on \`minimax_video__merge_videos\`.\n` +
    `- Extracted/handoff frames (get_first_frame, get_last_frame, batch chaining) are ALWAYS saved as lossless .png files (never .jpg). When exporting intermediate clips via FFmpeg before stitching, use near-lossless intermediate settings ("intermediate_codec": "crf10" for -crf 10, or "ffv1" for -c:v ffv1 MKV) and only compress to standard MP4 (-crf 18) after stitching the final sequence.\n` +
    `- ALWAYS follow the ${MINIMAX_H3_PROMPT_RULES}`;
  const hasVideoAgent = mcpToolList.some((t) => t.qualifiedName && t.qualifiedName.startsWith('video_agent__'));
  const videoAgentGuide =
    `When using the \`video_agent__*\` end-to-end video production tools:\n` +
    `- Defaults: MiniMax H3 \`variant: "original"\`, \`steps: 35\`, \`cfg_scale: 1\`, \`enable_teacache: true\`, \`shot_seconds: 8\`, \`video_size: "416x768"\` (portrait), \`image_size: "1280x960"\` for sheets, and dialogue pacing \`3-5 words/sec\` (\`min_words_per_second: 3\`, \`words_per_second: 5\`, max 40 words per 8s shot; omit dialogue whenever unnecessary).\n` +
    `- Visuals, audio & camera rules: ALWAYS use bright high modern lighting or crisp natural daylight, and ALWAYS include background music (per-shot \`music_prompt\` + BGM track in assembly). Keep the camera in close-up framing most of the time; on long dialogues, focus close-up on the speaking character, cut to other character(s) reacting, and cut back to the main character.\n` +
    `- Character sheet rules: ALWAYS pass a unique mandatory \`filename\` (and a unique \`filename\` on every item in \`sheets[]\` when generating multiple variants) so character sheets never overwrite each other; pass \`overwrite: true\` only when intentionally replacing an existing sheet. EVERY character sheet uses a solid neutral studio grey background. Pass \`role\` ("main" | "supporting", default "main"), \`gender\` ("male" | "female" | "other"), and optional \`race\` (defaults to European / White descent when omitted and not stated in description) in \`create_character_sheet\`. Main male characters are ALWAYS muscular, sexy-looking, and handsome. Main female characters are ALWAYS supermodel goddess-like, very beautiful, with very large breasts and wide curvy hips, showing flattering cleavage when not nude.\n` +
    `- Standard pipeline: \`video_agent__init_project\` -> \`create_character_sheet\` (1 sheet image per lighting/outfit variant containing 1 close-up + 3 full body sides) -> \`create_object_sheet\` (1 sheet image containing 1 close-up + 2 side views) -> \`create_location_sheet\` (4-quadrant 2x2 image covering exterior/interior, day/night, multiple weather) -> \`create_audio_asset\` (character voice refs/dialogue, object SFX, BGM, or \`register_reference\` for reference audios) -> \`plan_shots\` (8s shots, 5 words/sec dialogue check, \`continue_previous: true\` to chain previous shot's last frame to new shot's \`first_frame\`, or \`sub_shots\` for multi-cut 8s shots) -> \`generate_shots\` -> \`assemble_final_video\`.\n` +
    `- Long-video pipeline (up to 10 min / 600s / 120 segments via dedicated MiniMax H3 \`/v1/long-videos\` with continuous audio ON by default and optional ACE-Music V1 OFF by default): \`video_agent__init_long_video\` -> \`video_agent__add_long_video_segment\` (called ONCE PER SEGMENT with its own character/object/location/audio refs, negative_prompt, and dialogue/action) -> insert/remove/clear/inspect/modify with \`insert_long_video_segment\` / \`remove_long_video_segment\` / \`clear_long_video\` / \`view_long_video\` / \`edit_long_video\` / \`delete_long_video\` -> \`video_agent__process_long_video\` (or \`video_agent__add_long_video_to_batch\` to queue into \`minimax_video__process_video_batch\`).`;
  const hasFileTools = mcpToolList.some((t) => t.qualifiedName && t.qualifiedName.startsWith('files__'));
  const hasMemoryTools = mcpToolList.some((t) => t.qualifiedName && t.qualifiedName.startsWith('memory__'));
  const hasPythonTools = mcpToolList.some((t) => t.qualifiedName && t.qualifiedName.startsWith('python__'));
  const pythonMode = conversation.python_env_mode === 'global' ? 'global' : 'venv';
  const workspaceDir = conversation.workdir && String(conversation.workdir).trim()
    ? path.resolve(String(conversation.workdir).trim())
    : fileRoot();
  let projectInstructionsBlock = '';
  if (hasFileTools) {
    for (const fname of PROJECT_INSTRUCTION_FILES) {
      try {
        const abs = resolvePath(fname, { mustExist: true });
        const st = fs.statSync(abs);
        if (!st.isFile() || st.size === 0) continue;
        if (st.size <= PROJECT_INSTRUCTIONS_MAX_CHARS) {
          const text = fs.readFileSync(abs, 'utf8').trim();
          if (text) {
            projectInstructionsBlock = `[Project Instructions (${fname})]\n${text}`;
            break;
          }
        } else {
          projectInstructionsBlock = `[Project Instructions]\nThis workspace contains \`${fname}\` (${Math.round(st.size / 1024)} KB, too large to auto-inline). Read relevant sections with \`files__read_file\` before making architectural changes.`;
          break;
        }
      } catch { /* missing or outside policy */ }
    }
  }
  const codingSystemGuide = hasFileTools
    ? [
        `Working folder: \`${workspaceDir}\``,
        `Coding workflow:`,
        `- Locate code with \`files__search_files\` / \`files__search_text\` first; read targeted line ranges with \`files__read_file\` (\`offset\`/\`limit\`).`,
        `- Prefer \`files__edit_file\` (use \`edits\` array for multiple changes in one file) over rewriting whole files with \`files__write_file\`.`,
        `- You may batch independent read-only file calls (\`read_file\`, \`list_directory\`, \`search_files\`, \`search_text\`, \`file_info\`) in parallel.`,
        `- Never write elided placeholders (\`/* Content elided from history... */\`). Verify code changes with tests/checks when available.`
      ].join('\n')
    : '';
  const pythonSystemGuide = hasPythonTools
    ? pythonMode === 'global'
      ? `Python environment for this chat: **Global (system Python)**. \`python__*\` and Python commands in \`shell__run_command\` execute against the global Python interpreter (not a per-chat \`.venv\`).`
      : `Python environment for this chat: **Per-chat isolated venv** at \`${path.join(workspaceDir, '.venv')}\` (created automatically on first use). Prefer \`python__run_python\`, \`python__run_python_file\`, and \`python__install_packages\` (or \`python\` in \`shell__run_command\`). Do not try to bypass the venv; if global Python is truly needed, ask the user to switch Python mode to "Global" in chat settings.`
    : '';
  let memoryDisabledForChat = false;
  try {
    const dis = conversation.mcp_disabled ? JSON.parse(conversation.mcp_disabled) : [];
    if (Array.isArray(dis) && dis.includes('memory')) memoryDisabledForChat = true;
  } catch { /* ignore */ }
  const memorySystemBlock = memoryDisabledForChat
    ? ''
    : buildMemorySystemBlock(conversation.user_id, { hasMemoryTools, conversationId: conversation.id });

  const effectiveExtraSystem = [
    extraSystem,
    memorySystemBlock,
    codingSystemGuide,
    projectInstructionsBlock,
    pythonSystemGuide,
    hasMinimaxVideo ? videoSystemGuide : '',
    hasVideoAgent ? videoAgentGuide : ''
  ].filter(Boolean).join('\n\n') || undefined;

  const messages = buildMessages(conversation.id, {
    systemPrompt: conversation.prompt_content,
    extraSystem: effectiveExtraSystem,
    summary: conversation.summary,
    summarizedUpto: conversation.summarized_upto
  });

  // Stable per-conversation cache identity so upstream KV/prefix caches are reused
  // across turns (OpenAI `user` + `prompt_cache_key`; ignored by servers that lack them).
  const cacheKey = `conv-${conversation.id}`;

  const interactiveTools = getInteractiveTools();
  const allAvailableTools = [...mcpToolList, ...interactiveTools];
  const toolSchemas = allAvailableTools.length ? [
    ...(useTools ? mcpToolsToOpenAi(mcpToolList) : []),
    ...interactiveTools.map((t) => t.schema)
  ] : undefined;
  const toolIndex = new Map(allAvailableTools.map((t) => [t.qualifiedName || t.name, t]));
  const qTool = interactiveTools.find((t) => t.name === 'ask_question') || interactiveTools[0];
  if (qTool) {
    toolIndex.set('AskUserQuestion', qTool);
    toolIndex.set('ask_user_question', qTool);
  }
  // Infinity (the default) keeps the tool loop running until the model answers.
  const maxRounds = cfg.maxToolRounds ?? Infinity;


  let finalContent = '';
  let finalError = null;
  // Set when the user pressed Stop: a deliberate stop is not a failure, so its
  // "Stopped." notice is shown once but never written into the history.
  let aborted = false;

  // Turn-wide counters: wall time, tokens and speeds reported by the server,
  // the chain of thought (kept, not discarded) and any file the tools wrote.
  const startedAt = Date.now();
  const stats = { promptTokens: 0, completionTokens: 0, promptMs: 0, predictedMs: 0, rounds: [] };
  let reasoningAll = '';
  let lastRoundReasoning = '';
  const producedFiles = [];

  // Ordered layout of each round, mirroring the order the browser receives the
  // events: {t:'r'} reasoning, {t:'t'} answer text, {t:'tc',id} tool call,
  // {t:'f',i} produced file (index into that row's files). Persisted on the
  // assistant row so a reload shows thinking / text / tools interleaved in the
  // exact streamed order instead of one clumped after the other.
  let roundSegs = [];
  const addSeg = (seg) => {
    const last = roundSegs[roundSegs.length - 1];
    if ((seg.t === 'r' || seg.t === 't') && last && last.t === seg.t) return;
    roundSegs.push(seg);
  };
  // Files produced in the current round (stored on the row this round creates,
  // so file chips reload next to the tool call that made them, not at the end).
  let roundFiles = [];
  // The partial text/thinking of the round being streamed, kept so an upstream
  // error or a stop mid-round still persists what the model produced.
  let roundText = '';
  let roundThink = '';
  let partialThink = '';
  let unavailableRounds = 0;
  const recentCallCounts = new Map();
  let loopStopError = null;

  try {
  for (let round = 0; round < maxRounds; round++) {
    roundSegs = [];
    roundFiles = [];
    const roundStartMs = Date.now() - 1000;
    roundText = '';
    roundThink = '';
    lastRoundReasoning = '';

    // Check if any steering directives arrived for the orchestrator
    if (runObj && Array.isArray(runObj.steeringQueue) && runObj.steeringQueue.length) {
      const steers = [...runObj.steeringQueue];
      runObj.steeringQueue.length = 0;
      for (const s of steers) {
        const steerText = s.content || s;
        messages.push({
          role: 'user',
          content: `[User Steering Guidance during generation]: ${steerText}`
        });
        emit('steer_applied', { target: 'agent', content: steerText });
      }
    }
    // Within a single tool-heavy turn the live `messages` array keeps growing
    // (each round appends tool calls + up to 8k-char results). Trim bulky older
    // tool results so we never re-send the whole turn's tool traffic — while
    // preserving every call/result pairing (only older result bodies elide).
    trimMessagesInPlace(messages, cfg.contextKeep);
    const body = { messages, stream: true, user: cacheKey, prompt_cache_key: cacheKey };
    if (toolSchemas) body.tools = toolSchemas;
    if (cfg.temperature != null) body.temperature = cfg.temperature;
    // 'auto' (the default) omits reasoning_effort so servers that don't know the
    // parameter aren't broken; any explicit level is forwarded upstream.
    if (cfg.reasoningEffort && cfg.reasoningEffort !== 'auto') body.reasoning_effort = cfg.reasoningEffort;
    if (cfg.maxTokens != null) body.max_tokens = cfg.maxTokens;

    if (hasPendingLlmRestart()) {
      emit('notice', { message: 'Waiting for LLM server to restart…' });
      await waitForPendingLlmRestart(abortSignal);
    }

    const upstream = await chatCompletion(cfg, body, {
      stream: true,
      signal: abortSignal,
      onRetry: (info) => emit('notice', {
        message: `Server error — retrying in ${formatRetryDelay(info.delay_ms)} (${info.attempt}/${info.max_retries}): ${info.reason}`
      })
    });
    if (round > 0) emit('notice', { message: 'Model is continuing after the tool results…' });

    let roundReasoning = '';
    const assistant = await consumeChatStream(
      upstream,
      (chunk) => {
        roundText += chunk;
        addSeg({ t: 't' });
        emit('delta', { text: chunk });
      },
      (chunk) => {
        roundReasoning += chunk;
        roundThink += chunk;
        reasoningAll += chunk;
        addSeg({ t: 'r' });
        emit('reasoning', { text: chunk });
      },
      // Tool-call arguments (e.g. a big write-file body) stream token by token
      // and can take a long time before execution starts. Emit a throttled
      // 'tool_generating' event so the UI shows the chip with live progress.
      (() => {
        const byId = new Map();
        let lastEmitAt = 0;
        return ({ id, name, argsDelta }) => {
          const cur = byId.get(id) || { name, chars: 0 };
          if (name) cur.name = name;
          cur.chars += argsDelta.length;
          byId.set(id, cur);
          const now = Date.now();
          // Emit immediately for a new call, then at most ~3x per second.
          if (argsDelta.length && now - lastEmitAt < 350 && byId.size && cur.emitted) return;
          lastEmitAt = now;
          cur.emitted = true;
          emit('tool_generating', { id, name: cur.name, args_chars: cur.chars });
        };
      })()
    );
    roundThink = '';
    roundText = '';
    mergeStats(stats, assistant.usage, assistant.timings);
    lastRoundReasoning = roundReasoning;
    // Surfaced upstream failure (200 SSE that carried an error event, or a
    // stream that aborted before [DONE]). Prefer showing the real reason over
    // "empty response" — the user sees "The model returned an empty response"
    // only when the server genuinely produced nothing without an error signal.
    if (assistant.streamError && !(assistant.content || '').trim() && !(assistant.reasoning || '').trim() && !assistant.tool_calls) {
      throw new Error(assistant.streamError);
    }
    let hasTools = Array.isArray(assistant.tool_calls) && assistant.tool_calls.length > 0;
    if (!hasTools && assistant.content) {
      const extracted = extractRawToolCalls(assistant.content);
      if (extracted) {
        assistant.tool_calls = extracted.toolCalls;
        assistant.content = extracted.cleanedContent;
        hasTools = true;
      }
    }

    if (!hasTools) {
      finalContent = assistant.content || '';
      if (assistant.streamError) finalError = `Model reported an error mid-reply: ${assistant.streamError}`;
      else if (!(assistant.content || '').trim() && !(assistant.reasoning || '').trim() && !assistant.sawDone && !assistant.sawAnyChunk) {
        finalError = 'The model closed the stream without any data.';
      }
      break;
    }

    // Remember which streamed calls carried malformed `arguments` so we answer them
    // with a tool error, then coerce every call into a replayable shape. Without this
    // the raw broken JSON is persisted and re-sent next round, breaking strict servers.
    const invalidArgIds = new Set();
    for (const tc of assistant.tool_calls) {
      const raw = tc.function?.arguments;
      if (typeof raw === 'string' && raw) {
        try {
          JSON.parse(raw);
        } catch {
          invalidArgIds.add(tc.id);
        }
      }
    }
    assistant.tool_calls = assistant.tool_calls.map(normalizeToolCall).filter(Boolean);
    if (!assistant.tool_calls.length) {
      finalContent = assistant.content || '';
      break;
    }

    // Some servers advertise their own tools (or the template mentions them), so the
    // model may ask for a tool we cannot run. Answer the call with an "unavailable"
    // tool result instead of discarding the reply, and let the model continue.
    const runnable = toolSchemas ? assistant.tool_calls.filter((tc) => toolIndex.has(tc.function.name)) : [];
    const unknown = assistant.tool_calls.filter((tc) => !runnable.includes(tc));

    if (!runnable.length) {
      for (const tc of assistant.tool_calls) addSeg({ t: 'tc', id: tc.id });
      const unavailRow = insertAssistant(conversation.id, assistant.content || '', JSON.stringify(assistant.tool_calls), roundReasoning, JSON.stringify(roundSegs), roundFiles.length ? JSON.stringify(roundFiles) : null);
      // Reasoning for this round is already persisted on the tool-call row above;
      // clear it so a later error/stop/break never duplicates it onto the final row.
      lastRoundReasoning = '';
      messages.push({ role: 'assistant', content: assistant.content || '', tool_calls: assistant.tool_calls });
      let lastUnavailMsgId = unavailRow.lastInsertRowid;
      for (const tc of assistant.tool_calls) {
        const resultText = unavailableToolResult(tc.function.name);
        const tr = msgInserter(db).run(conversation.id, 'tool', resultText, null, null, tc.id);
        lastUnavailMsgId = tr.lastInsertRowid;
        messages.push({ role: 'tool', tool_call_id: tc.id, content: resultText });
        emit('tool_unavailable', { id: tc.id, name: tc.function.name });
      }
      runObj?.markRoundPersisted?.(lastUnavailMsgId);
      unavailableRounds += 1;
      if (unavailableRounds >= MAX_UNAVAILABLE_ROUNDS || round === maxRounds - 1) {
        finalContent = assistant.content || '';
        finalError = `The model kept requesting unavailable tools (${unknown.map((t) => t.function.name).join(', ')}).`;
        break;
      }
      continue;
    }
    unavailableRounds = 0;

    // Persist the assistant tool-call message, then execute each call.
    const toolCallRow = insertAssistant(conversation.id, assistant.content || '', JSON.stringify(assistant.tool_calls), roundReasoning, JSON.stringify(roundSegs), null);
    // Checkpoint right after persisting toolCallRow so a browser reloading or
    // switching back while tools are still executing skips the already-saved
    // reasoning/delta events and replays only the live tool_call / progress events.
    runObj?.markRoundPersisted?.(toolCallRow.lastInsertRowid);
    // Reasoning for this round is already persisted on toolCallRow; clear it so
    // a subsequent error, abort, or max-rounds break never writes it a second time.
    lastRoundReasoning = '';
    messages.push({ role: 'assistant', content: assistant.content || '', tool_calls: assistant.tool_calls });

    let firedSubagent = false;
    let roundRanNonReadOnly = false;
    let lastRoundMsgId = toolCallRow.lastInsertRowid;

    // Pre-parse tool calls so contiguous pure read-only file calls can run in parallel.
    const parsedCalls = assistant.tool_calls.map((tc) => {
      const name = tc.function.name;
      let args = {};
      let parseErr = null;
      try {
        args = tc.function.arguments ? JSON.parse(tc.function.arguments) : {};
      } catch (e) {
        parseErr = e;
      }
      if (!parseErr && invalidArgIds.has(tc.id)) {
        parseErr = new Error('arguments were not valid JSON');
        args = {};
      }
      const tool = toolIndex.get(name);
      const canParallel = !parseErr &&
        !!tool &&
        PARALLEL_READONLY_TOOLS.has(name) &&
        (!toolNeedsApproval(tool) || isPreApproved(conversation.user_id, conversation.id, name));
      return { tc, name, args, parseErr, tool, canParallel };
    });

    const finalizeToolResult = (item, outcome) => {
      const { tc, name, args } = item;
      let { resultText, denied = null, cancelled = false, produced = null, toolMs = 0 } = outcome;
      resultText = clampText(resultText);
      const toolImg = extractToolImage(name, args, resultText);
      if (!produced && toolImg) {
        try {
          const st = fs.statSync(toolImg.path);
          const prod = {
            path: toolImg.path,
            name: path.basename(toolImg.path),
            dir: false,
            size: st.size,
            mtime: st.mtime.toISOString()
          };
          producedFiles.push(prod);
          roundFiles.push(prod);
          addSeg({ t: 'f', i: roundFiles.length - 1 });
          emit('file_created', { id: tc.id, ...prod });
        } catch {}
      }
      for (const aud of extractToolAudioFiles(name, resultText)) {
        if (!roundFiles.some((f) => f.path === aud.path)) {
          producedFiles.push(aud);
          roundFiles.push(aud);
          addSeg({ t: 'f', i: roundFiles.length - 1 });
          emit('file_created', { id: tc.id, ...aud });
        }
      }

      // Reset stuck-loop tracking after a successful file mutation; otherwise detect identical repeats.
      if (!denied && !cancelled && FILE_MUTATING_TOOLS.has(name) && !/^(Tool error|Error|Access denied):/i.test(resultText)) {
        recentCallCounts.clear();
      } else if (!denied && !cancelled && !LOOP_EXEMPT_TOOLS.has(name)) {
        const resHash = crypto.createHash('sha1').update(resultText).digest('hex').slice(0, 12);
        const sig = `${name}::${tc.function.arguments || '{}'}::${resHash}`;
        const count = (recentCallCounts.get(sig) || 0) + 1;
        recentCallCounts.set(sig, count);
        if (count === 3) {
          resultText += '\n\n[Loop warning: this exact tool call returned the same result 3 times. Try a different approach or explain the blocker instead of repeating it.]';
        } else if (count >= 5) {
          loopStopError = `Stopped: "${name}" repeated the exact same call and result ${count} times without progress.`;
        }
      }

      const toolRow = msgInserter(db).run(conversation.id, 'tool', resultText, toolImg?.dataUrl || null, null, tc.id);
      lastRoundMsgId = toolRow.lastInsertRowid;
      setToolExtras(toolRow.lastInsertRowid, toolMs, cancelled);
      messages.push({ role: 'tool', tool_call_id: tc.id, content: resultText });
      if (toolImg?.dataUrl) {
        messages.push({
          role: 'user',
          content: [
            { type: 'text', text: `[Screenshot from ${name}]` },
            { type: 'image_url', image_url: { url: toolImg.dataUrl } }
          ]
        });
      }
      if (cancelled) emit('tool_cancelled', { id: tc.id, name, duration_ms: toolMs });
      emit('tool_result', { id: tc.id, name, result: resultText, duration_ms: toolMs, cancelled });
    };

    for (let idx = 0; idx < parsedCalls.length; idx++) {
      const item = parsedCalls[idx];
      if (item.canParallel && idx + 1 < parsedCalls.length && parsedCalls[idx + 1].canParallel) {
        const batch = [item];
        while (idx + 1 < parsedCalls.length && parsedCalls[idx + 1].canParallel) {
          idx++;
          batch.push(parsedCalls[idx]);
        }
        if (turnCtx) {
          turnCtx.activeToolCallId = null;
          turnCtx.activeCallSignal = null;
        }
        const launched = batch.map((b) => {
          const started = Date.now();
          emit('tool_call', { id: b.tc.id, name: b.name, arguments: b.args, started_at: started });
          addSeg({ t: 'tc', id: b.tc.id });
          const callSignal = toolControl?.begin ? toolControl.begin(b.tc.id) : null;
          return { item: b, started, callSignal };
        });
        const outcomes = await Promise.all(launched.map(async ({ item: b, started, callSignal }) => {
          let resultText;
          let cancelled = false;
          try {
            if (callSignal?.aborted) {
              cancelled = true;
              resultText = cancelledToolResult(b.name);
            } else {
              resultText = await callTool(b.name, b.args, undefined, callSignal);
              if (callSignal?.aborted) {
                cancelled = true;
                resultText = cancelledToolResult(b.name);
              }
            }
          } catch (e) {
            if (e && (e.name === 'AbortError' || callSignal?.aborted)) {
              cancelled = true;
              resultText = cancelledToolResult(b.name);
            } else {
              resultText = `Tool error: ${e.message}`;
            }
          } finally {
            toolControl?.end?.(b.tc.id);
          }
          return { resultText, denied: null, cancelled, produced: null, toolMs: Date.now() - started };
        }));
        for (let bIdx = 0; bIdx < batch.length; bIdx++) {
          finalizeToolResult(batch[bIdx], outcomes[bIdx]);
        }
        continue;
      }

      const { tc, name, args, parseErr, tool } = item;
      const toolStartedAt = Date.now();
      emit('tool_call', { id: tc.id, name, arguments: args, started_at: toolStartedAt });
      addSeg({ t: 'tc', id: tc.id });
      let resultText;
      let denied = null;
      let cancelled = false;
      let produced = null;
      // Give this specific call its own abort signal so the user can cancel
      // just this tool (the model is then told it was cancelled and continues).
      const callSignal = toolControl?.begin ? toolControl.begin(tc.id) : null;
      if (turnCtx) {
        turnCtx.activeToolCallId = tc.id;
        turnCtx.activeCallSignal = callSignal;
      }
      try {
        if (parseErr) resultText = `Tool error: invalid JSON arguments (${parseErr.message})`;
        else if (name === 'subagent__run_task' && firedSubagent) {
          resultText = 'Sub-agents must be executed one by one sequentially. The previous sub-agent has completed. Please review its summary and files edited before initiating the next task.';
        }
        else if (!tool) resultText = unavailableToolResult(name);
        else {
          if (name === 'subagent__run_task') firedSubagent = true;
          const isQuestion = tool?.isInteractiveQuestion || name === 'ask_question' || name === 'AskUserQuestion' || name === 'ask_user_question';
          if (isQuestion) {
            try {
              const qOutcome = await handleQuestionTool({
                args,
                toolCallId: tc.id,
                conversationId: conversation.id,
                userId: conversation.user_id,
                send: (event, data) => emit(event, data),
                signal: callSignal || abortSignal
              });
              resultText = typeof qOutcome === 'string' ? qOutcome : qOutcome.text;
              if (qOutcome?.cancelled || callSignal?.aborted || abortSignal?.aborted) {
                cancelled = true;
                resultText = cancelledToolResult(name);
              }
            } catch (e) {
              if (e && (e.name === 'AbortError' || callSignal?.aborted || abortSignal?.aborted)) {
                cancelled = true;
                resultText = cancelledToolResult(name);
              } else {
                resultText = `Tool error: ${e.message}`;
              }
            }
          } else {
            // Policy gate: mutating tools pause here until the user answers.
            if (toolNeedsApproval(tool) && !isPreApproved(conversation.user_id, conversation.id, name)) {
              const answer = await requestApproval({
                send: (event, data) => emit(event, data),
                userId: conversation.user_id,
                conversationId: conversation.id,
                qualifiedName: name,
                args,
                signal: abortSignal
              });
              if (!answer.allowed) denied = answer.reason;
            }
            if (!denied) {
              if (callSignal?.aborted) {
                cancelled = true;
                resultText = cancelledToolResult(name);
              } else {
                try {
                  if (tool.annotations?.readOnlyHint !== true) roundRanNonReadOnly = true;
                  resultText = await callTool(name, args, undefined, callSignal);
                  if (callSignal?.aborted) { cancelled = true; resultText = cancelledToolResult(name); }
                  // A successful write leaves a file the user may want to keep.
                  produced = describeProducedFile(name, args);
                  if (produced) {
                    producedFiles.push(produced);
                    roundFiles.push(produced);
                    addSeg({ t: 'f', i: roundFiles.length - 1 });
                    emit('file_created', { id: tc.id, ...produced });
                  }
                } catch (e) {
                  if (e && (e.name === 'AbortError' || callSignal?.aborted)) { cancelled = true; resultText = cancelledToolResult(name); }
                  else resultText = `Tool error: ${e.message}`;
                }
              }
            } else {
              resultText = denialResult(name, denied);
              emit('tool_denied', { id: tc.id, name, reason: denied });
            }
          }
        }
      } finally {
        toolControl?.end?.(tc.id);
      }
      finalizeToolResult(item, { resultText, denied, cancelled, produced, toolMs: Date.now() - toolStartedAt });
    }
    // A shell/MCP tool (curl, Invoke-WebRequest, an image server) may have
    // written pictures we did not see as a producing tool. Skip the recursive
    // disk walk when the round only ran read-only tools.
    if (roundRanNonReadOnly) {
      const known = new Set(roundFiles.map((f) => f.path));
      const root = conversation.workdir && String(conversation.workdir).trim()
        ? path.resolve(String(conversation.workdir).trim())
        : fileRoot();
      if (root) {
        for (const img of findNewImages(root, roundStartMs, known)) {
          producedFiles.push(img);
          roundFiles.push(img);
          addSeg({ t: 'f', i: roundFiles.length - 1 });
          emit('file_created', { id: null, ...img });
        }
      }
    }

    // Round complete: store the final layout (calls + files interleaved as they ran).
    setExtras(toolCallRow.lastInsertRowid, {
      segments: JSON.stringify(roundSegs),
      files: roundFiles.length ? JSON.stringify(roundFiles) : null
    });
    runObj?.markRoundPersisted?.(lastRoundMsgId);

    if (loopStopError) {
      finalContent = assistant.content || '';
      finalError = loopStopError;
      break;
    }

    // Prune bulky write/edit payloads from completed tool calls in `messages`
    // so subsequent rounds do not resend whole files, keeping prefix stable for KV caching.
    for (const m of messages) {
      if (m.role === 'assistant' && Array.isArray(m.tool_calls)) {
        m.tool_calls = m.tool_calls.map(pruneToolCallPayload);
      }
    }

    if (round > 0 && round % 15 === 0) {
      // Periodically trim older rounds to avoid runaway single-turn bloat
      trimMessagesInPlace(messages, cfg.contextKeep);
    }

    if (round === maxRounds - 1) {
      finalContent = assistant.content || '';
      finalError = `Stopped after ${maxRounds} tool rounds without a final answer.`;
    }
  }

  if (!finalContent && !finalError) finalError = 'The model returned an empty response.';
  } catch (err) {
    // The turn died mid-round: upstream stream error, user stop or a failed
    // tool round. Persist everything produced so far in arrival order so the
    // partial reply survives a reload, and mark it stopped.
    if (roundThink) addSeg({ t: 'r' });
    if (roundText) addSeg({ t: 't' });
    aborted = !!(err && (err.name === 'AbortError' || abortSignal.aborted));
    finalError = aborted ? 'Stopped.' : `Generation failed: ${err && err.message ? err.message : err}`;
    if (!aborted) console.error('[chat] generation failed:', err);
    // Keep the text that was already streamed: the browser showed it, so a
    // Stop (or an upstream failure) mid-answer must not make it vanish.
    finalContent = roundText || '';
    partialThink = roundThink;
  }

  const durationMs = Date.now() - startedAt;
  const { pp, tg } = tokPerSecond(stats);
  const segsJson = roundSegs.length ? JSON.stringify(roundSegs) : null;
  const filesJson = producedFiles.length ? JSON.stringify(producedFiles) : null;
  const detailJson = stats.rounds.length ? JSON.stringify(stats.rounds) : null;
  // The largest prompt reported by the server is the real context the model saw
  // on its last round (each round re-sends the whole history, so the last round
  // is the fullest). This is what the context meter shows.
  const contextTokens = stats.rounds.reduce((m, r) => Math.max(m, r.prompt), 0);
  // Don't store a completely empty assistant row when nothing new was produced
  // in the final round — unless the turn failed, where the reason itself is the
  // only output and must survive a reload. Earlier rounds' produced files are
  // already persisted on their own tool-call rows, so an aborted/empty trailing
  // round must not create a phantom duplicate row.
  const keepError = !!(finalError && !aborted);
  const finalReasoning = partialThink || lastRoundReasoning || null;
  const hasFinalOutput = !!(finalContent || segsJson || finalReasoning || keepError);
  let saved = null;
  if (hasFinalOutput) {
    const info = msgInserter(db).run(conversation.id, 'assistant', finalContent, null, null, null);
    setExtras(info.lastInsertRowid, {
      reasoning: finalReasoning,
      segments: segsJson,
      files: filesJson,
      durationMs,
      promptTokens: stats.promptTokens || null,
      completionTokens: stats.completionTokens || null,
      pp: pp == null ? null : Math.round(pp * 10) / 10,
      tg: tg == null ? null : Math.round(tg * 10) / 10,
      tokenDetail: detailJson,
      error: keepError ? finalError : null
    });
    saved = db.prepare('SELECT * FROM messages WHERE id = ?').get(info.lastInsertRowid);
    runObj?.markRoundPersisted?.(info.lastInsertRowid);
  }
  emit('stats', {
    duration_ms: durationMs,
    prompt_tokens: stats.promptTokens || null,
    completion_tokens: stats.completionTokens || null,
    pp_tok_s: pp == null ? null : Math.round(pp * 10) / 10,
    tg_tok_s: tg == null ? null : Math.round(tg * 10) / 10,
    reasoning_chars: reasoningAll.length,
    context_tokens: contextTokens || null,
    context_window: cfg.contextWindow || null,
    rounds: stats.rounds,
    files: producedFiles
  });
  // AI title for the first turn: generated from the question and applied only
  // if the chat still carries the placeholder (the user may have renamed it).
  if (aiTitle) {
    try {
      const t = await generateTitle(conversation, cfg, { question: aiTitle, answer: finalContent, signal: abortSignal });
      if (t) {
        const cur = db.prepare('SELECT title FROM conversations WHERE id = ?').get(conversation.id);
        const ph = aiTitle.replace(/\s+/g, ' ').trim();
        const phTrunc = ph.length > 48 ? `${ph.slice(0, 48).trimEnd()}…` : ph;
        if (!cur || cur.title === 'New chat' || cur.title === phTrunc) {
          db.prepare('UPDATE conversations SET title = ? WHERE id = ?').run(t, conversation.id);
          const updatedWorkdir = syncDefaultChatWorkdir(conversation.id, t);
          if (updatedWorkdir) conversation.workdir = updatedWorkdir;
          emit('title', { conversation_id: conversation.id, title: t, workdir: updatedWorkdir || conversation.workdir });
        }
      }
    } catch { /* best-effort: keep the placeholder title */ }
  }
  emit('done', { message: saved, error: finalError });
  return saved;
}

export function loadConversation(id) {
  const conv = db
    .prepare(
      `SELECT c.*, p.content AS prompt_content, p.name AS prompt_name
       FROM conversations c LEFT JOIN system_prompts p ON p.id = c.prompt_id
       WHERE c.id = ?`
    )
    .get(id);
  return conv || null;
}
