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

  // Announce where the replay ends before sending it. A reconnecting client
  // receives the whole backlog in one burst, so it needs to know which events
  // are history (and when the run really started) to avoid reporting a
  // nonsensical generation speed. `seq` is the last buffered event id.
  try {
    res.write(`event: hello\ndata: ${JSON.stringify({ seq: run.seq, started_at: run.startedAt })}\n\n`);
  } catch {
    return false;
  }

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

  for (const e of run.events) {
    if (e.id <= from) continue;
    // Never replay a question prompt that has already been answered/cancelled/timed out,
    // otherwise switching chats and returning would pop up the old dialog again.
    if (e.event === 'question_prompt' && !isQuestionPending(e.data?.id || e.data?.toolCallId)) continue;
    try {
      res.write(`id: ${e.id}\nevent: ${e.event}\ndata: ${JSON.stringify(e.data)}\n\n`);
    } catch {
      return false;
    }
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

