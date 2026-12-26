/**
 * Background chat runs.
 *
 * A chat turn used to be streamed straight to the browser's fetch response, so
 * anything that closed that connection — switching to another conversation,
 * opening a link in a new tab, navigating away, or a flaky network — aborted the
 * upstream generation. That is what made "opening another chat stops the answer"
 * and "opening a URL in another browser stops generation" happen.
 *
 * Instead a turn now runs independently of any single connection. Its events are
 * appended to a per-conversation buffer (with sequence numbers) and fanned out
 * to whichever browser tabs are currently watching. A tab can disconnect and
 * reconnect at will — resuming from the last sequence id it saw — without the
 * generation noticing. Only an explicit Stop aborts a run.
 */
import { runChatTurn } from './chatService.js';
import { isQuestionPending } from './questions.js';

// conversationId -> run
const runs = new Map();

// Cap the per-run event buffer so a runaway generation cannot exhaust memory.
// Reconnecting clients fall back to a full reload when they ask for events
// older than what we still hold (they get a 'resync' hint).
const MAX_EVENTS = 100000;

// Cap per-call terminal log lines replayed in a compacted tool_progress snapshot
// (matches the browser terminal's TERMINAL_LOG_LIMIT).
const MAX_REPLAY_LOGS = 5000;

/**
 * Compact buffered SSE events after `fromSeq` into a minimal equivalent replay
 * list with strictly increasing event IDs so reconnecting / reloading browsers
 * hydrate instantly instead of replaying thousands of per-token or per-log events:
 * - Consecutive `delta`, `reasoning`, `subagent_thought` (same call_id) merge into 1 event.
 * - Consecutive `notice` events keep only the latest.
 * - `tool_generating` events are dropped if a later `tool_call`/`tool_unavailable` for the
 *   same id exists in the slice; otherwise only the latest per id is kept.
 * - Multiple `tool_progress` events for the same call id coalesce into 1 snapshot carrying
 *   the latest progress/state, latest non-empty `prompts`/`prompt_meta`, and concatenated
 *   `logs` (capped at the latest MAX_REPLAY_LOGS lines).
 * - Already-resolved `question_prompt` events are omitted.
 */
export function compactReplayEvents(events, fromSeq = 0, { isPendingQuestion = isQuestionPending } = {}) {
  if (!Array.isArray(events) || !events.length) return [];

  // Binary search for the first event with id > fromSeq.
  let lo = 0;
  let hi = events.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (events[mid].id <= fromSeq) lo = mid + 1;
    else hi = mid;
  }
  if (lo >= events.length) return [];

  // Pre-scan for tool calls that have already started in this slice so obsolete
  // `tool_generating` updates for those calls can be skipped immediately.
  const startedToolIds = new Set();
  for (let i = lo; i < events.length; i++) {
    const e = events[i];
    if ((e.event === 'tool_call' || e.event === 'tool_unavailable') && e.data?.id) {
      startedToolIds.add(e.data.id);
    }
  }

  const out = []; // array of entries (may contain null tombstones while coalescing)
  let lastIdx = -1;
  const generatingIdxById = new Map(); // callId -> index in `out`
  const progressIdxById = new Map();   // callId -> index in `out`

  const pushEntry = (entry) => {
    lastIdx = out.length;
    out.push(entry);
    return lastIdx;
  };

  for (let i = lo; i < events.length; i++) {
    const e = events[i];
    const ev = e.event;
    const d = e.data || {};

    if (ev === 'question_prompt' && !isPendingQuestion(d.id || d.toolCallId)) {
      continue;
    }

    if (ev === 'delta' || ev === 'reasoning') {
      const prev = lastIdx >= 0 ? out[lastIdx] : null;
      if (prev && prev.event === ev) {
        prev.id = e.id;
        prev.data.text = (prev.data.text || '') + (d.text || '');
      } else {
        pushEntry({ id: e.id, event: ev, data: { ...d, text: d.text || '' } });
      }
      continue;
    }

    if (ev === 'subagent_thought') {
      const prev = lastIdx >= 0 ? out[lastIdx] : null;
      if (prev && prev.event === 'subagent_thought' && prev.data.call_id === d.call_id) {
        prev.id = e.id;
        prev.data.text = (prev.data.text || '') + (d.text || '');
      } else {
        pushEntry({ id: e.id, event: ev, data: { ...d, text: d.text || '' } });
      }
      continue;
    }

    if (ev === 'notice') {
      const prev = lastIdx >= 0 ? out[lastIdx] : null;
      if (prev && prev.event === 'notice') {
        prev.id = e.id;
        prev.data = { ...d };
      } else {
        pushEntry({ id: e.id, event: ev, data: { ...d } });
      }
      continue;
    }

    if (ev === 'tool_generating') {
      const callId = d.id;
      if (callId && startedToolIds.has(callId)) continue;
      if (callId && generatingIdxById.has(callId)) {
        out[generatingIdxById.get(callId)] = null;
      }
      const idx = pushEntry({ id: e.id, event: ev, data: { ...d } });
      if (callId) generatingIdxById.set(callId, idx);
      continue;
    }

    if (ev === 'tool_progress') {
      const callId = d.id;
      if (callId && progressIdxById.has(callId)) {
        const oldIdx = progressIdxById.get(callId);
        const existing = out[oldIdx];
        out[oldIdx] = null;
        const merged = { ...existing.data, ...d };
        // Preserve earlier prompts/prompt_meta if the newer event omitted them.
        if (!(Array.isArray(d.prompts) && d.prompts.length) && Array.isArray(existing.data.prompts) && existing.data.prompts.length) {
          merged.prompts = existing.data.prompts;
        }
        if (!d.prompt_meta && existing.data.prompt_meta) {
          merged.prompt_meta = existing.data.prompt_meta;
        }
        delete merged.logs;
        const logs = existing._logs || [];
        if (Array.isArray(d.logs) && d.logs.length) {
          for (let j = 0; j < d.logs.length; j++) logs.push(d.logs[j]);
          if (logs.length > MAX_REPLAY_LOGS * 2) {
            logs.splice(0, logs.length - MAX_REPLAY_LOGS);
          }
        }
        const entry = { id: e.id, event: 'tool_progress', data: merged, _logs: logs };
        const idx = pushEntry(entry);
        progressIdxById.set(callId, idx);
      } else {
        const copy = { ...d };
        const logs = Array.isArray(d.logs) && d.logs.length ? d.logs.slice() : [];
        delete copy.logs;
        const entry = { id: e.id, event: 'tool_progress', data: copy, _logs: logs };
        const idx = pushEntry(entry);
        if (callId) progressIdxById.set(callId, idx);
      }
      continue;
    }

    if ((ev === 'tool_result' || ev === 'tool_cancelled' || ev === 'tool_denied') && d.id) {
      progressIdxById.delete(d.id);
      generatingIdxById.delete(d.id);
    }

    pushEntry({ id: e.id, event: ev, data: d });
  }

  const result = [];
  for (let i = 0; i < out.length; i++) {
    const entry = out[i];
    if (!entry) continue;
    if (entry._logs) {
      if (entry._logs.length) {
        entry.data.logs = entry._logs.length > MAX_REPLAY_LOGS
          ? entry._logs.slice(-MAX_REPLAY_LOGS)
          : entry._logs;
      }
      delete entry._logs;
    }
    result.push(entry);
  }
  return result;
}

// Keep SSE connections alive during long prompt prefills or multi-minute GPU/video tool calls.
const KEEPALIVE_MS = 15000;

// How long a finished run keeps its event buffer for late subscribers
// (clients that POST then connect, or reconnect just after completion).
const RETAIN_AFTER_FINISH_MS = 60000;

function broadcast(run, entry) {
  const wire = `id: ${entry.id}\nevent: ${entry.event}\ndata: ${JSON.stringify(entry.data)}\n\n`;
  for (const res of [...run.subscribers]) {
    if (res.writableEnded) {
      run.subscribers.delete(res);
      continue;
    }
    try {
      res.write(wire);
    } catch {
      run.subscribers.delete(res);
    }
  }
}

function makeEmit(run) {
  return function emit(event, data) {
    if (run.finished) return;
    const entry = { id: ++run.seq, event, data };
    run.events.push(entry);
    if (run.events.length > MAX_EVENTS) run.events.splice(0, run.events.length - MAX_EVENTS);
    broadcast(run, entry);
  };
}

export function getRun(conversationId) {
  return runs.get(Number(conversationId)) || null;
}

/** Conversation ids with a generation currently in flight. */
export function activeRuns() {
  return [...runs.values()]
    .filter((r) => !r.finished)
    .map((r) => ({ conversation_id: r.conversationId, started_at: r.startedAt }));
}

export function isRunning(conversationId) {
  const r = runs.get(Number(conversationId));
  return !!r && !r.finished;
}

/**
 * Start (or join) a generation for a conversation. Returns the run object.
 * If one is already in flight for this conversation it is returned untouched so
 * a second tab does not kick off a duplicate turn.
 */
export function startRun({ conversation, cfg, useTools, extraSystem, aiTitle, turnMessageId }) {
  const existing = runs.get(conversation.id);
  if (existing && !existing.finished) return existing;

  const abort = new AbortController();
  const run = {
    conversationId: conversation.id,
    events: [],
    seq: 0,
    subscribers: new Set(),
    abort,
    finished: false,
    startedAt: Date.now(),
    // Highest event seq & DB message id whose persisted work is already
    // committed to SQLite, plus ordered { msgId, seq } checkpoints recorded both
    // when an assistant tool-call row is inserted (before tool execution) and
    // when the full round / final message is committed. This lets a fresh attach
    // after a DB load skip every event already reflected in the loaded snapshot
    // (`sinceMsgId`) without skipping in-flight tool_call / tool_progress events.
    completedRoundSeq: 0,
    completedRoundMsgId: 0,
    persistedCheckpoints: [],
    // Steering directives submitted while generating to guide agent or subagent
    steeringQueue: [],
    // callId -> AbortController for tool calls currently executing, so the user
    // can cancel an individual tool call without stopping the whole turn.
    pendingTools: new Map(),
    markRoundPersisted(msgId) {
      const n = Number(msgId);
      if (!Number.isFinite(n) || n <= 0) return;
      const seq = run.seq;
      const prev = run.persistedCheckpoints[run.persistedCheckpoints.length - 1];
      if (prev && prev.msgId === n) {
        if (seq > prev.seq) prev.seq = seq;
      } else {
        run.persistedCheckpoints.push({ msgId: n, seq });
      }
      if (n >= run.completedRoundMsgId) {
        run.completedRoundMsgId = n;
        run.completedRoundSeq = seq;
      }
    }
  };
  run.emit = makeEmit(run);
  run.keepaliveTimer = setInterval(() => {
    if (run.finished || !run.subscribers.size) return;
    for (const res of [...run.subscribers]) {
      if (res.writableEnded) {
        run.subscribers.delete(res);
        continue;
      }
      try {
        res.write(': ping\n\n');
      } catch {
        run.subscribers.delete(res);
      }
    }
  }, KEEPALIVE_MS);
  run.keepaliveTimer.unref?.();
  runs.set(conversation.id, run);

  // Per-tool-call cancellation control handed to the chat turn.
  const toolControl = {
    begin(callId) {
      const ac = new AbortController();
      run.pendingTools.set(callId, ac);
      return ac.signal;
    },
    end(callId) {
      run.pendingTools.delete(callId);
    }
  };

  runChatTurn({ emit: run.emit, signal: abort.signal, toolControl, conversation, cfg, useTools, extraSystem, aiTitle, turnMessageId, runObj: run })
    .catch((e) => {
      // runChatTurn emits its own 'done'; this only fires for setup errors that
      // happen before the loop, so the UI still learns the run ended badly.
      if (!run.finished) run.emit('error', { message: e && e.message ? e.message : String(e) });
    })
    .finally(() => {
      run.finished = true;
      if (run.keepaliveTimer) {
        clearInterval(run.keepaliveTimer);
        run.keepaliveTimer = null;
      }
      // Abort any tool call still executing so it does not linger after the
      // turn ends (e.g. the run errored or finished while a tool was running).
      for (const ac of run.pendingTools.values()) {
        try { ac.abort(); } catch { /* ignore */ }
      }
      run.pendingTools.clear();
      for (const res of [...run.subscribers]) {
        try {
          res.end();
        } catch {
          /* already closed */
        }
      }
      run.subscribers.clear();
      // Keep the finished run (with its buffered events) around briefly so a
      // client that POSTs then connects a moment later — or reconnects right
      // after finishing — can still retrieve the full event log.
      run.reapTimer = setTimeout(() => {
        if (runs.get(conversation.id) === run) runs.delete(conversation.id);
      }, RETAIN_AFTER_FINISH_MS);
      run.reapTimer.unref?.();
    });

  return run;
}

/** Stop a running generation (the user pressed Stop). Returns false if none. */
export function stopRun(conversationId) {
  const run = runs.get(Number(conversationId));
  if (!run || run.finished) return false;
  run.abort.abort();
  return true;
}

/**
 * Cancel a single in-flight tool call (the user clicked Cancel on its chip).
 * The chat turn catches the abort, records a "cancelled" tool result, and the
 * model continues. Returns false if no such call is currently running.
 */
export function cancelToolCall(conversationId, callId) {
  const run = runs.get(Number(conversationId));
  if (!run || run.finished || !callId) return false;
  const ac = run.pendingTools.get(callId);
  if (!ac) return false;
  ac.abort();
  return true;
}

/**
 * Attach a browser to a run's event stream. Events after `lastEventId` are
 * replayed from the buffer, then the response is added as a live subscriber.
 * Disconnecting only unsubscribes — the generation keeps running.
 */
export function subscribe(conversationId, lastEventId, res, { sinceMsgId = 0, resynced = false } = {}) {
  const run = runs.get(Number(conversationId));
  if (!run) return false;

  const oldest = run.events.length ? run.events[0].id : run.seq + 1;
  let from = Number(lastEventId) || 0;
  // On a fresh attach (from === 0) or resync after loading persisted rows from
  // SQLite, skip all events covered by the highest checkpoint at or before
  // `sinceMsgId` so already-rendered thinking/text/tool rows are never replayed.
  if ((from === 0 || resynced) && sinceMsgId > 0 && run.persistedCheckpoints.length) {
    let checkpointSeq = 0;
    for (const cp of run.persistedCheckpoints) {
      if (sinceMsgId >= cp.msgId && cp.seq > checkpointSeq) {
        checkpointSeq = cp.seq;
      }
    }
    if (checkpointSeq > from) from = checkpointSeq;
  }
  // If the client's cursor is older than what we still hold, tell it to reload
  // persisted state from the database instead of replaying a gap. Once the client
  // comes back with `resynced=1`, clamp to `oldest - 1` so we never loop even if
  // new tokens keep trimming the buffer while the DB reload was in flight.
  if (oldest > 1 && from < oldest - 1) {
    if (!resynced) {
      const nextFrom = Math.max(oldest - 1, run.completedRoundSeq || 0);
      try {
        res.write(`event: resync\ndata: ${JSON.stringify({ reason: 'buffer_trimmed', oldest, next_from: nextFrom })}\n\n`);
        res.end();
      } catch {
        /* ignore */
      }
      return true;
    }
    from = Math.max(from, oldest - 1);
  }

  // Compact buffered backlog into minimal equivalent snapshots (e.g. merging
  // thousands of per-token deltas or per-line tool_progress logs into one event
  // each) and flush in a single write so browser reloads hydrate instantaneously.
  const replayed = compactReplayEvents(run.events, from);
  const wireParts = [
    `event: hello\ndata: ${JSON.stringify({ seq: run.seq, started_at: run.startedAt, replay_count: replayed.length })}\n\n`
  ];
  for (let i = 0; i < replayed.length; i++) {
    const e = replayed[i];
    wireParts.push(`id: ${e.id}\nevent: ${e.event}\ndata: ${JSON.stringify(e.data)}\n\n`);
  }
  if (replayed.length > 0 || run.seq > from) {
    wireParts.push(`event: replay_end\ndata: ${JSON.stringify({ seq: run.seq, count: replayed.length })}\n\n`);
  }
  try {
    res.write(wireParts.join(''));
  } catch {
    return false;
  }

  if (run.finished) {
    try {
      res.end();
    } catch {
      /* ignore */
    }
    return true;
  }

  run.subscribers.add(res);
  res.on('close', () => run.subscribers.delete(res));
  return true;
}

/**
 * Queue a user steering directive for an actively generating run.
 * Guides sub-agents or the main agent in-flight without aborting generation.
 */
export function addSteering(conversationId, { content, target = 'auto' }) {
  const run = runs.get(Number(conversationId));
  if (!run || run.finished) return false;
  const steerItem = {
    id: `st_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    content: String(content || '').trim(),
    target,
    timestamp: Date.now()
  };
  run.steeringQueue.push(steerItem);
  run.emit('steer_queued', steerItem);
  return true;
}

