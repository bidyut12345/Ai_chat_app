/**
 * Upstream-retry test.
 *
 * The mock upstream answers HTTP 500 for scripted prompts:
 *   "RETRY_FLAKY 2"  -> first 2 chat requests fail, then it recovers.
 *   "RETRY_ALWAYS"   -> every chat request fails.
 *
 * Checks:
 *  1. A flaky upstream recovers transparently: two notices (1/5, 2/5) with
 *     growing delays, then a normal streamed reply and no error.
 *  2. A dead upstream fails cleanly after exactly 5 retries: 5 notices,
 *     "gave up after 5 retries" in the error, error row persisted.
 *  3. Stop during a backoff wait aborts immediately ("Stopped.", no error row).
 *
 * Run: node test/upstream-retry.mjs   (uses short backoff via env, no ports clash)
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MOCK_PORT = 8877;
const APP_PORT = 3177;
const APP = `http://127.0.0.1:${APP_PORT}`;
const MOCK = `http://127.0.0.1:${MOCK_PORT}`;

let passed = 0, failed = 0;
function check(name, cond, extra) {
  if (cond) { passed++; console.log(`  \u2713 ${name}`); }
  else { failed++; console.log(`  \u2717 ${name}${extra ? `\n      ${String(extra).split('\n').join('\n      ')}` : ''}`); }
}

const mock = spawn(process.execPath, [path.join(ROOT, 'test', 'mock-openai-server.js')], {
  cwd: ROOT,
  env: { ...process.env, MOCK_PORT: String(MOCK_PORT) },
  stdio: ['ignore', 'pipe', 'pipe']
});
mock.stdout.resume();
mock.stderr.resume();

function startApp(dbPath, retryDelays) {
  const app = spawn(process.execPath, [path.join(ROOT, 'server', 'index.js')], {
    cwd: ROOT,
    env: {
      ...process.env,
      DB_PATH: dbPath,
      PORT: String(APP_PORT),
      HOST: '127.0.0.1',
      AUTH_DISABLED: '1',
      OPENAI_BASE_URL: `${MOCK}/v1`,
      OPENAI_MODEL: 'mock-gpt',
      RISRIGPT_RETRY_DELAYS: retryDelays
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  app.stdout.resume();
  app.stderr.resume();
  return app;
}

async function waitUp(port) {
  for (let i = 0; i < 80; i++) {
    try { const r = await fetch(`http://127.0.0.1:${port}/api/conversations`); if (r.ok) return; } catch {}
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`app on ${port} did not start`);
}

async function api(method, p, body) {
  const res = await fetch(`${APP}/api${p}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body == null ? undefined : JSON.stringify(body)
  });
  const t = await res.text();
  let data; try { data = t ? JSON.parse(t) : null; } catch { data = { raw: t }; }
  if (!res.ok) throw new Error(`${method} ${p} -> ${res.status}: ${data?.error || t}`);
  return data;
}

/** Runs a chat turn and collects SSE events until 'done' (or timeout). */
async function chatTurn(payload, ms = 30000) {
  const start = await fetch(`${APP}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  if (!start.ok) throw new Error(`chat start -> ${start.status}`);
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), ms);
  const res = await fetch(`${APP}/api/chat/stream?conversation_id=${payload.conversation_id}&last_event_id=0`, { signal: ac.signal });
  const events = [];
  try {
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      const parts = buf.split(/\r?\n\r?\n/);
      buf = parts.pop() ?? '';
      for (const p of parts) {
        let event = 'message'; const data = [];
        for (const line of p.split(/\r?\n/)) {
          if (line.startsWith('event:')) event = line.slice(6).trim();
          else if (line.startsWith('data:')) data.push(line.slice(5).trim());
        }
        if (data.length) { try { events.push({ event, data: JSON.parse(data.join('\n')) }); } catch {} }
      }
      if (events.some((e) => e.event === 'done')) break;
    }
  } catch { /* timed out */ }
  finally { clearTimeout(timer); }
  return events;
}

let app = null;
async function killAll() {
  try { app && app.kill(); } catch {}
  try { mock.kill(); } catch {}
  // Windows keeps SQLite WAL files locked briefly after the child dies.
  await new Promise((r) => setTimeout(r, 400));
}

try {
  await new Promise((resolve, reject) => {
    const probe = async () => {
      try { const r = await fetch(`${MOCK}/v1/models`); if (r.ok) return resolve(); } catch {}
      if (mock.exitCode != null) return reject(new Error('mock exited'));
      setTimeout(probe, 200).unref?.();
    };
    probe();
  });

  // ── Instance 1: short backoff (0.1s per step) ────────────────────────────
  const tmp1 = fs.mkdtempSync(path.join(os.tmpdir(), 'retry-a-'));
  app = startApp(path.join(tmp1, 'a.db'), '100,200,300,400,500');
  await waitUp(APP_PORT);
  await api('PUT', '/settings', { api_base_url: `${MOCK}/v1`, model: 'mock-gpt', max_tool_rounds: 3, builtin_approval_mode: 'auto' });

  console.log('\n== 1: flaky upstream recovers after 2 failures ==');
  const c1 = await api('POST', '/conversations', { title: 'flaky' });
  const t1 = await chatTurn({ conversation_id: c1.id, content: 'please RETRY_FLAKY 2 hello' });
  const notices1 = t1.filter((e) => e.event === 'notice' && /retrying/i.test(e.data.message || ''));
  check('two retry notices streamed', notices1.length === 2, JSON.stringify(notices1.map((n) => n.data.message)));
  check('notice shows attempt 1/5', notices1[0]?.data.message.includes('(1/5)'), notices1[0]?.data.message);
  check('notice shows attempt 2/5', notices1[1]?.data.message.includes('(2/5)'), notices1[1]?.data.message);
  check('notice shows growing delay (0.1s -> 0.2s)', /in 0\.1s/.test(notices1[0]?.data.message || '') && /in 0\.2s/.test(notices1[1]?.data.message || ''), notices1.map((n) => n.data.message).join(' | '));
  check('notice carries the upstream reason', /mock upstream is down/.test(notices1[0]?.data.message || ''), notices1[0]?.data.message);
  check('turn streamed a delta after recovering', t1.some((e) => e.event === 'delta'));
  const done1 = t1.find((e) => e.event === 'done');
  check('turn completed without error', done1 && !done1.data.error, done1?.data?.error);
  const msgs1 = (await api('GET', `/conversations/${c1.id}`)).messages;
  const last1 = [...msgs1].reverse().find((m) => m.role === 'assistant');
  check('final reply persisted', !!last1 && !last1.error && /mock reply/i.test(last1.content || ''), last1?.content);

  console.log('\n== 2: dead upstream fails after exactly 5 retries ==');
  const c2 = await api('POST', '/conversations', { title: 'always' });
  const t2 = await chatTurn({ conversation_id: c2.id, content: 'please RETRY_ALWAYS hello' });
  const notices2 = t2.filter((e) => e.event === 'notice' && /retrying/i.test(e.data.message || ''));
  check('exactly five retry notices', notices2.length === 5, `got ${notices2.length}`);
  check('last notice is attempt 5/5', notices2[4]?.data.message.includes('(5/5)'), notices2[4]?.data.message);
  const done2 = t2.find((e) => e.event === 'done');
  check('done carries the error', done2 && !!done2.data.error, JSON.stringify(done2?.data));
  check('error says gave up after 5 retries', /gave up after 5 retries/.test(done2?.data.error || ''), done2?.data.error);
  const msgs2 = (await api('GET', `/conversations/${c2.id}`)).messages;
  const last2 = [...msgs2].reverse().find((m) => m.role === 'assistant');
  check('error row persisted (Resume available)', !!last2 && !!last2.error, JSON.stringify(last2));

  app.kill();
  await new Promise((r) => setTimeout(r, 500));

  // ── Instance 2: long backoff (60s) — Stop must cut it short ──────────────
  const tmp2 = fs.mkdtempSync(path.join(os.tmpdir(), 'retry-b-'));
  app = startApp(path.join(tmp2, 'b.db'), '60000');
  await waitUp(APP_PORT);
  await api('PUT', '/settings', { api_base_url: `${MOCK}/v1`, model: 'mock-gpt', max_tool_rounds: 3, builtin_approval_mode: 'auto' });

  console.log('\n== 3: Stop during a backoff wait aborts immediately ==');
  const c3 = await api('POST', '/conversations', { title: 'stop-backoff' });
  const startRes = await fetch(`${APP}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ conversation_id: c3.id, content: 'please RETRY_ALWAYS stop me' })
  });
  if (!startRes.ok) throw new Error(`chat start -> ${startRes.status}`);
  const ac = new AbortController();
  const res3 = await fetch(`${APP}/api/chat/stream?conversation_id=${c3.id}&last_event_id=0`, { signal: ac.signal });
  const reader3 = res3.body.getReader();
  const dec3 = new TextDecoder();
  let buf3 = '';
  let sawNotice3 = false, sawDone3 = null;
  const t0 = Date.now();
  let stopSent = false;
  outer: while (true) {
    const { done, value } = await reader3.read();
    if (done) break;
    buf3 += dec3.decode(value, { stream: true });
    const parts = buf3.split(/\r?\n\r?\n/);
    buf3 = parts.pop() ?? '';
    for (const p of parts) {
      let event = 'message'; const data = [];
      for (const line of p.split(/\r?\n/)) {
        if (line.startsWith('event:')) event = line.slice(6).trim();
        else if (line.startsWith('data:')) data.push(line.slice(5).trim());
      }
      if (!data.length) continue;
      let d; try { d = JSON.parse(data.join('\n')); } catch { continue; }
      if (event === 'notice' && /retrying/i.test(d.message || '') && !stopSent) {
        sawNotice3 = true;
        stopSent = true;
        await fetch(`${APP}/api/chat/stop`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ conversation_id: c3.id })
        });
      }
      if (event === 'done') { sawDone3 = d; break outer; }
    }
  }
  const elapsed = Date.now() - t0;
  check('saw the first retry notice (60s wait pending)', sawNotice3);
  check('turn ended quickly after Stop (not after 60s)', !!sawDone3 && elapsed < 15000, `elapsed=${elapsed}ms done=${JSON.stringify(sawDone3)}`);
  const msgs3 = (await api('GET', `/conversations/${c3.id}`)).messages;
  const err3 = msgs3.filter((m) => m.role === 'assistant' && m.error);
  check('user Stop not persisted as an error row', err3.length === 0, JSON.stringify(err3.map((m) => m.error)));

  ac.abort();
} catch (e) {
  failed++;
  console.error('Test execution failed:', e);
} finally {
  await killAll();
}

console.log(`\n${failed === 0 ? '\u2713' : '\u2717'} ${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
