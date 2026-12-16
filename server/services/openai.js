/**
 * Minimal OpenAI-compatible client built on global fetch (Node 18+).
 * Works with any server exposing /chat/completions: OpenAI, LM Studio,
 * Ollama (openai endpoint), llama.cpp server, vLLM, LocalAI, KoboldCpp, etc.
 */
import http from 'node:http';
import https from 'node:https';
import { getSetting } from '../db.js';

export function runtimeConfig(overrides = {}) {
  const baseUrl = (overrides.baseUrl || getSetting('api_base_url') || 'http://localhost:1234/v1')
    .trim()
    .replace(/\/+$/, '');
  return {
    baseUrl,
    apiKey: (overrides.apiKey ?? getSetting('api_key') ?? '').trim(),
    model: (overrides.model || getSetting('model') || '').trim(),
    temperature: numOrUndef(overrides.temperature ?? getSetting('temperature')),
    maxTokens: intOrUndef(overrides.maxTokens ?? getSetting('max_tokens')),
    maxToolRounds: parseToolRounds(getSetting('max_tool_rounds')),
    reasoningEffort: normalizeEffort(overrides.reasoningEffort ?? getSetting('reasoning_effort')),
    contextWindow: intOrUndef(overrides.contextWindow ?? getSetting('context_window')),
    // Auto-compress thresholds (tokens). compressAt=0 disables.
    contextCompressAt: intOrUndef(overrides.contextCompressAt ?? getSetting('context_compress_at')) || 0,
    contextKeep: intOrUndef(overrides.contextKeep ?? getSetting('context_keep')) || 0
  };
}

const REASONING_EFFORTS = ['auto', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
/** 'auto' (or blank) means "don't send reasoning_effort" — let the server decide. */
export function normalizeEffort(v) {
  const s = String(v ?? '').trim().toLowerCase();
  return REASONING_EFFORTS.includes(s) ? s : 'auto';
}
export { REASONING_EFFORTS };

/** Blank, 0 or "unlimited" means the tool-calling loop is uncapped. */
function parseToolRounds(v) {
  const s = String(v ?? '').trim();
  if (s === '' || /^unlimited$/i.test(s)) return Infinity;
  const n = parseInt(s, 10);
  return Number.isNaN(n) || n <= 0 ? Infinity : n;
}

function numOrUndef(v) {
  const n = Number(v);
  return v === '' || v == null || Number.isNaN(n) ? undefined : n;
}
function intOrUndef(v) {
  const n = parseInt(v, 10);
  return v === '' || v == null || Number.isNaN(n) ? undefined : n;
}
function intEnv(name, fallback) {
  const n = parseInt(process.env[name] ?? '', 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

const MAX_REQ_IMAGE_BYTES = intEnv('RISRIGPT_MAX_REQUEST_IMAGE_BYTES', 8 * 1024 * 1024);
const MAX_REQ_IMAGES = intEnv('RISRIGPT_MAX_REQUEST_IMAGES', 4);
// Inactivity timeout for upstream LLM requests (reset on headers and every streamed chunk).
// Using node:http/https avoids undici's fixed 300s headers/body timeouts and never kills an active slow stream.
const UPSTREAM_IDLE_TIMEOUT_MS = intEnv('RISRIGPT_UPSTREAM_IDLE_TIMEOUT_MS', 1800000);

/**
 * Keep at most `maxImages` and `maxBytes` of image_url parts (newest first)
 * without mutating the input array or message objects.
 */
export function fitImageBudget(messages, { maxBytes = MAX_REQ_IMAGE_BYTES, maxImages = MAX_REQ_IMAGES } = {}) {
  if (!Array.isArray(messages)) return { messages, dropped: 0 };
  let keptCount = 0;
  let keptBytes = 0;
  let dropped = 0;
  const out = messages.slice();
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (!m || !Array.isArray(m.content)) continue;
    let changed = false;
    const parts = m.content.slice();
    for (let j = parts.length - 1; j >= 0; j--) {
      const p = parts[j];
      if (p?.type !== 'image_url') continue;
      const size = String(p.image_url?.url || '').length;
      if (keptCount < maxImages && keptBytes + size <= maxBytes) {
        keptCount++;
        keptBytes += size;
      } else {
        parts[j] = { type: 'text', text: '[earlier image omitted to fit the upstream image budget]' };
        dropped++;
        changed = true;
      }
    }
    if (changed) {
      const content = parts.every((p) => p?.type === 'text')
        ? parts.map((p) => p.text || '').join('\n')
        : parts;
      out[i] = { ...m, content };
    }
  }
  return { messages: out, dropped };
}

function headers(apiKey) {
  const h = { 'Content-Type': 'application/json', 'Connection': 'keep-alive' };
  if (apiKey) h.Authorization = `Bearer ${apiKey}`;
  return h;
}

/** Strip trailing route fragments users often paste (e.g. ".../v1/chat/completions"). */
function chatUrl(baseUrl) {
  let b = baseUrl.replace(/\/chat\/completions$/i, '');
  return `${b}/chat/completions`;
}

export async function listModels(cfg) {
  const res = await fetch(`${cfg.baseUrl}/models`, {
    headers: headers(cfg.apiKey),
    signal: AbortSignal.timeout(15000)
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Failed to list models (${res.status}): ${text || res.statusText}`);
  }
  const json = await res.json();
  const arr = Array.isArray(json?.data) ? json.data : Array.isArray(json?.models) ? json.models : [];
  return arr.map((m) => (typeof m === 'string' ? m : m.id || m.name)).filter(Boolean).sort();
}

/**
 * Call /chat/completions.
 *  - stream: false -> returns parsed JSON body
 *  - stream: true  -> returns the raw Response; caller consumes the body.
 *    onDelta(text) is invoked for each content delta; tool_calls are
 *    accumulated and returned via the promise from consumeChatStream().
 */
/**
 * Upstream retry policy. A model server that is briefly down or overloaded
 * (connection refused/reset, 5xx, 429) is retried up to RETRY_MAX times with a
 * growing wait before every try: 10s, 20s, 30s, 40s, 60s. Override the schedule
 * with RISRIGPT_RETRY_DELAYS="10000,20000,..." (use short values in tests).
 *
 * Never retried: a user Stop, the 600s hang timeout and 4xx client errors —
 * those fail identically on every attempt, so retrying only wastes time.
 * Only the request phase is retried; a stream that already started producing
 * text is never replayed (that would duplicate the answer) — such failures
 * still surface as an error row with the Resume button.
 */
export const RETRY_MAX = 5;
/** Human delay for notices: "10s", "1.5s", "0.1s". */
export function formatRetryDelay(ms) {
  const s = ms / 1000;
  return `${Number.isInteger(s) ? s : s.toFixed(1)}s`;
}
const RETRY_BACKOFF_MS = String(process.env.RISRIGPT_RETRY_DELAYS || '10000,20000,30000,40000,60000')
  .split(',')
  .map((s) => parseInt(s.trim(), 10))
  .filter((n) => Number.isFinite(n) && n >= 0);
const RETRY_STATUS = new Set([408, 425, 429, 500, 502, 503, 504, 529]);
const RETRY_NET_CODES = new Set([
  'ECONNREFUSED', 'ECONNRESET', 'ECONNABORTED', 'ENOTFOUND', 'EAI_AGAIN',
  'EPIPE', 'ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_SOCKET', 'UND_ERR_HEADERS_TIMEOUT'
]);

function backoffDelay(attempt) {
  if (!RETRY_BACKOFF_MS.length) return 10000;
  return RETRY_BACKOFF_MS[Math.min(attempt, RETRY_BACKOFF_MS.length - 1)];
}

function upstreamError(status, msg, statusText) {
  const e = new Error(`Upstream error ${status}: ${msg || statusText}`);
  e.status = status;
  return e;
}

function parseUpstreamMsg(text) {
  try {
    const j = JSON.parse(text);
    return j?.error?.message || j?.message || text;
  } catch {
    return text;
  }
}

function isRetryableUpstreamError(err) {
  if (!err) return false;
  // User Stop (AbortError) or the 600s hang cap (TimeoutError): retrying would
  // ignore the user or just hang again.
  if (err.name === 'AbortError' || err.name === 'TimeoutError') return false;
  if (typeof err.status === 'number') return RETRY_STATUS.has(err.status);
  // fetch() rejects with a TypeError when the connection itself fails.
  if (err instanceof TypeError) return true;
  return RETRY_NET_CODES.has(err.cause?.code || err.code);
}

function abortError() {
  const e = new Error('Aborted');
  e.name = 'AbortError';
  return e;
}

/** Sleep that resolves early-as-rejected the moment the caller's Stop fires. */
function sleepAbortable(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError());
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    function onAbort() {
      clearTimeout(timer);
      reject(abortError());
    }
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * POST JSON via node:http/https (exempt from undici's 300s headers/body timeouts)
 * with an inactivity watchdog that resets on headers and on every streamed byte.
 */
function postChatRequest(targetUrl, reqHeaders, bodyText, signal) {
  if (signal?.aborted) return Promise.reject(abortError());
  const url = new URL(targetUrl);
  const mod = url.protocol === 'https:' ? https : http;
  const bodyBuf = Buffer.from(bodyText, 'utf8');

  return new Promise((resolve, reject) => {
    let settled = false;
    let idleTimer = null;
    let activeRes = null;
    let streamCtrl = null;

    const cleanup = () => {
      if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
      signal?.removeEventListener('abort', onUserAbort);
    };

    const timeoutErr = () => new DOMException('The operation was aborted due to timeout', 'TimeoutError');

    const fail = (err) => {
      cleanup();
      if (!settled) {
        settled = true;
        reject(err);
      } else if (streamCtrl) {
        try { streamCtrl.error(err); } catch {}
      }
      try { activeRes?.destroy(); } catch {}
      try { req.destroy(); } catch {}
    };

    const bumpIdle = () => {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => fail(timeoutErr()), UPSTREAM_IDLE_TIMEOUT_MS);
      idleTimer.unref?.();
    };

    function onUserAbort() {
      fail(abortError());
    }
    signal?.addEventListener('abort', onUserAbort, { once: true });

    const req = mod.request(
      {
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port || (url.protocol === 'https:' ? 443 : 80),
        path: `${url.pathname}${url.search}`,
        method: 'POST',
        headers: {
          ...reqHeaders,
          'Content-Length': bodyBuf.length
        }
      },
      (res) => {
        activeRes = res;
        bumpIdle();
        const status = res.statusCode || 0;
        const statusText = res.statusMessage || '';
        const ok = status >= 200 && status < 300;
        let consumed = false;

        const bodyStream = new ReadableStream({
          start(controller) {
            streamCtrl = controller;
            res.on('data', (chunk) => {
              bumpIdle();
              try {
                controller.enqueue(new Uint8Array(chunk));
              } catch { /* stream cancelled */ }
            });
            res.on('end', () => {
              cleanup();
              try { controller.close(); } catch {}
            });
            res.on('error', (err) => {
              cleanup();
              try { controller.error(err); } catch {}
            });
          },
          cancel() {
            cleanup();
            try { res.destroy(); } catch {}
            try { req.destroy(); } catch {}
          }
        });

        const readAllText = async () => {
          if (consumed) return '';
          consumed = true;
          const reader = bodyStream.getReader();
          const dec = new TextDecoder();
          let out = '';
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            out += dec.decode(value, { stream: true });
          }
          out += dec.decode();
          return out;
        };

        settled = true;
        resolve({
          ok,
          status,
          statusText,
          headers: res.headers,
          body: bodyStream,
          text: readAllText,
          json: async () => JSON.parse(await readAllText())
        });
      }
    );

    req.on('error', (err) => {
      if (settled && err?.code === 'ECONNRESET' && signal?.aborted) return;
      fail(err);
    });
    bumpIdle();
    req.end(bodyBuf);
  });
}

/** One upstream request, including the two 400-compatibility reformulations. */
async function requestOnce(cfg, payload, stream, signal) {
  const doFetch = () => postChatRequest(
    chatUrl(cfg.baseUrl),
    { ...headers(cfg.apiKey), Accept: stream ? 'text/event-stream' : 'application/json' },
    JSON.stringify(payload),
    signal
  );
  const finish = (res) => {
    if (stream) return res;
    return res.json();
  };
  let res = await doFetch();
  if (res.ok) return finish(res);
  const text = await res.text().catch(() => '');
  let msg = parseUpstreamMsg(text);
  // Some OpenAI-compatible servers reject array content in tool messages. Retry once with flattened strings.
  if (res.status === 400 && payload.messages?.some((m) => m.role === 'tool' && Array.isArray(m.content))) {
    payload.messages = payload.messages.map((m) => {
      if (m.role === 'tool' && Array.isArray(m.content)) {
        const txt = m.content.find((p) => p.type === 'text')?.text || '';
        return { ...m, content: txt };
      }
      return m;
    });
    res = await doFetch();
    if (res.ok) return finish(res);
    const t2 = await res.text().catch(() => '');
    throw upstreamError(res.status, parseUpstreamMsg(t2), res.statusText);
  }
  // Some OpenAI-compatible servers reject the stream_options field. Retry once
  // without it so streaming still works (token counts then fall back to 0).
  if (payload.stream_options && res.status === 400 && /stream_options/i.test(msg)) {
    delete payload.stream_options;
    res = await doFetch();
    if (res.ok) return finish(res);
    const t2 = await res.text().catch(() => '');
    throw upstreamError(res.status, parseUpstreamMsg(t2), res.statusText);
  }
  // Some servers enforce a tighter image byte/count budget than our defaults.
  // Retry with only the newest image, then with 0 images if still rejected.
  const isImageBudget400 = (status, m) =>
    status === 400 && /image/i.test(m) && /(budget|exceed|too (large|big|many)|limit|size)/i.test(m);
  const hasImagePart = (msgs) =>
    Array.isArray(msgs) && msgs.some((m) => Array.isArray(m.content) && m.content.some((p) => p?.type === 'image_url'));
  if (isImageBudget400(res.status, msg) && hasImagePart(payload.messages)) {
    for (const maxImages of [1, 0]) {
      const fitted = fitImageBudget(payload.messages, { maxBytes: Infinity, maxImages });
      if (!fitted.dropped) continue;
      payload.messages = fitted.messages;
      res = await doFetch();
      if (res.ok) return finish(res);
      const t2 = await res.text().catch(() => '');
      msg = parseUpstreamMsg(t2);
      if (!isImageBudget400(res.status, msg) || !hasImagePart(payload.messages)) {
        throw upstreamError(res.status, msg, res.statusText);
      }
    }
  }
  throw upstreamError(res.status, msg, res.statusText);
}

/**
 * Call /chat/completions.
 *  - stream: false -> returns parsed JSON body
 *  - stream: true  -> returns the raw Response; caller consumes the body.
 *    onDelta(text) is invoked for each content delta; tool_calls are
 *    accumulated and returned via the promise from consumeChatStream().
 * Server-side failures are retried per RETRY_MAX/backoff above; onRetry(info)
 * is notified before each wait so the UI can show what is happening.
 */
export async function chatCompletion(cfg, body, { stream = false, signal, onRetry } = {}) {
  const payload = { ...body, model: body.model || cfg.model, stream: !!stream };
  if (Array.isArray(payload.messages)) {
    const fitted = fitImageBudget(payload.messages, { maxBytes: MAX_REQ_IMAGE_BYTES, maxImages: MAX_REQ_IMAGES });
    payload.messages = fitted.messages;
    if (fitted.dropped > 0) {
      console.warn(`[openai] dropped ${fitted.dropped} image(s) to fit upstream image budget`);
    }
  }
  // Streaming responses only include token counters in a final usage chunk if
  // the client asks for it. Without this, prompt/completion tokens stay 0.
  if (stream && payload.stream_options == null) {
    payload.stream_options = { include_usage: true };
  }
  let attempt = 0;
  while (true) {
    try {
      return await requestOnce(cfg, payload, stream, signal);
    } catch (err) {
      if (!isRetryableUpstreamError(err)) throw err;
      if (attempt >= RETRY_MAX) {
        const e = new Error(`${err.message} (gave up after ${attempt} retries)`);
        e.status = err.status;
        throw e;
      }
      const delayMs = backoffDelay(attempt);
      attempt++;
      if (onRetry) {
        try { onRetry({ attempt, max_retries: RETRY_MAX, delay_ms: delayMs, reason: err.message }); } catch { /* UI hook is best-effort */ }
      }
      await sleepAbortable(delayMs, signal);
    }
  }
}

/**
 * Consume an SSE chat-completion stream.
 * Calls onDelta(chunkText) as text arrives and resolves with the fully
 * assembled assistant message ({ content, tool_calls }).
 */
export async function consumeChatStream(res, onDelta, onReasoning, onToolCallDelta) {
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  let content = '';
  let reasoning = '';
  let usage = null;
  let timings = null;
  let streamError = null;
  let sawDone = false;
  let sawAnyChunk = false;
  let sawSseData = false;
  let rawNonSse = '';
  const toolCalls = [];

  function handleJsonPayload(json) {
    // Some servers report a generation failure inside a 200 SSE stream
    // (e.g. "status=200 outcome=stream_error"). Capture it so the caller
    // shows the real reason instead of "empty response".
    if (json?.error) {
      streamError = typeof json.error === 'string' ? json.error : (json.error.message || JSON.stringify(json.error));
    }
    // llama.cpp / vLLM style servers report counters on the last chunk.
    if (json?.usage && typeof json.usage === 'object') usage = json.usage;
    if (json?.timings && typeof json.timings === 'object') timings = json.timings;
    const choice = json?.choices?.[0];
    if (!choice) return;
    if (typeof choice.finish_reason === 'string' && /error|refusal/i.test(choice.finish_reason) && !streamError) {
      streamError = choice.finish_reason;
    }
    const delta = choice.delta || choice.message || {};
    if (typeof delta.content === 'string' && delta.content.length) {
      content += delta.content;
      if (onDelta) onDelta(delta.content);
    }
    // Reasoning models stream their chain of thought separately.
    const think = typeof delta.reasoning_content === 'string'
      ? delta.reasoning_content
      : typeof delta.reasoning === 'string'
        ? delta.reasoning
        : typeof delta.thinking === 'string'
          ? delta.thinking
          : '';
    if (think) {
      reasoning += think;
      if (onReasoning) onReasoning(think);
    }
    if (Array.isArray(delta.tool_calls)) {
      for (let arrIdx = 0; arrIdx < delta.tool_calls.length; arrIdx++) {
        const tc = delta.tool_calls[arrIdx];
        const idx = tc.index ?? arrIdx;
        if (!toolCalls[idx]) {
          toolCalls[idx] = {
            id: tc.id || '',
            type: 'function',
            function: { name: '', arguments: '' }
          };
        }
        if (tc.id) toolCalls[idx].id = tc.id;
        if (tc.function?.name) toolCalls[idx].function.name += tc.function.name;
        if (tc.function?.arguments) toolCalls[idx].function.arguments += tc.function.arguments;
        // Let the UI show a "generating" chip while the model is still
        // streaming the (often huge) arguments of a tool call. Wait for the
        // server's real call id: a synthetic one here would key the chip
        // differently from the later `tool_call` event and leave it stuck.
        const call = toolCalls[idx];
        if (onToolCallDelta && call.id && (tc.function?.name || tc.function?.arguments)) {
          onToolCallDelta({ index: idx, id: call.id, name: call.function.name, argsDelta: tc.function.arguments || '' });
        }
      }
    }
  }

  function processLine(line) {
    const trimmed = line.trim();
    if (!trimmed) return;
    if (trimmed.startsWith('data:')) {
      sawSseData = true;
      const data = trimmed.slice(5).trim();
      if (!data) return;
      if (data === '[DONE]') { sawDone = true; return; }
      let json;
      try {
        json = JSON.parse(data);
      } catch {
        return;
      }
      handleJsonPayload(json);
      return;
    }
    if (!sawSseData && !trimmed.startsWith(':') && !trimmed.startsWith('event:') && !trimmed.startsWith('id:') && !trimmed.startsWith('retry:')) {
      // Accumulate potential non-SSE plain JSON fallback (servers that ignore stream:true).
      if (rawNonSse.length < 2 * 1024 * 1024) rawNonSse += (rawNonSse ? '\n' : '') + trimmed;
    }
  }

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    sawAnyChunk = true;
    buf += decoder.decode(value, { stream: true });
    // Process line-by-line so tokens emit immediately on every newline,
    // working for both standard \n\n-delimited SSE and single-\n streams.
    const lines = buf.split(/\r?\n/);
    buf = lines.pop() ?? '';
    for (const line of lines) processLine(line);
  }
  // Flush any trailing multibyte decoder bytes and final unterminated line at EOF.
  buf += decoder.decode();
  if (buf) {
    for (const line of buf.split(/\r?\n/)) processLine(line);
  }
  // Fallback: upstream ignored `stream: true` and returned a single JSON completion object.
  if (!sawSseData && rawNonSse) {
    try {
      const parsed = JSON.parse(rawNonSse);
      if (parsed && typeof parsed === 'object') {
        handleJsonPayload(parsed);
        sawDone = true;
      }
    } catch {
      /* not valid JSON */
    }
  }
  // Servers that omit tool-call ids would have every call dropped downstream;
  // assign stable ones now (after streaming, so no chip was keyed on them).
  const calls = toolCalls.filter((t) => t && t.function.name);
  calls.forEach((t, i) => {
    if (!t.id) t.id = `call_${i}_${Date.now()}`;
  });
  return {
    content,
    reasoning,
    usage,
    timings,
    streamError,
    sawDone,
    sawAnyChunk,
    tool_calls: calls.length ? calls : undefined
  };
}

/**
 * A tool result message telling the model the tool is unavailable.
 * Used when a server advertises its own tools that we cannot execute.
 */
export function unavailableToolResult(name) {
  return `Tool "${name}" is not available in this environment. Do not call tools; answer the question directly.`;
}

/** Convert MCP tool descriptors to OpenAI function-calling format. */
export function mcpToolsToOpenAi(tools) {
  return tools.map((t) => ({
    type: 'function',
    function: {
      // Namespaced (`server__tool`) so several servers can expose the same tool name.
      name: t.qualifiedName || t.name,
      description: t.description || '',
      parameters: t.inputSchema && Object.keys(t.inputSchema).length
        ? t.inputSchema
        : { type: 'object', properties: {} }
    }
  }));
}
