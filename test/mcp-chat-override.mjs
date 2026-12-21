/**
 * Checks per-chat overrides for MCP servers switched off in Settings:
 *   1. Built-in servers (`shell`, `files`) off in Settings can be enabled for one chat only.
 *   2. Custom stdio MCP server (`demo`) off in Settings connects on demand when enabled
 *      for one chat, stays hidden from other chats, and disconnects when unused/deleted.
 *   3. Switching a server back ON in Settings clears stale per-chat overrides so a later
 *      global switch-off turns it off everywhere again.
 *   4. Validation rejects invalid/unknown/conflicting `mcp_enabled` values and keeps
 *      `files_enabled`/`shell_enabled`/`python_enabled` and `mcp_disabled` consistent.
 *   5. With auth enabled, non-admins cannot enable Settings-off servers (403) and cannot
 *      probe their live status/tools/override count.
 *
 * Run with: RISRIGPT_LLM_MANAGE=0 node test/mcp-chat-override.mjs
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-override-check-'));
const workDir = path.join(tmp, 'workspace');
fs.mkdirSync(workDir, { recursive: true });
fs.writeFileSync(path.join(workDir, 'notes.txt'), 'hello-override\n');

const children = [];
function start(name, args, env = {}) {
  const child = spawn(process.execPath, args, {
    cwd: ROOT,
    env: { ...process.env, RISRIGPT_LLM_MANAGE: '0', ...env },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  child.stdout.on('data', (d) => process.env.VERBOSE && process.stdout.write(`[${name}] ${d}`));
  child.stderr.on('data', (d) => process.env.VERBOSE && process.stderr.write(`[${name}:e] ${d}`));
  children.push(child);
  return child;
}

let passed = 0;
let failed = 0;
function check(label, ok, extra = '') {
  if (ok) {
    passed++;
    console.log(`  \u2713 ${label}`);
  } else {
    failed++;
    console.log(`  \u2717 ${label}${extra ? `\n      ${String(extra).split('\n').join('\n      ')}` : ''}`);
  }
}

async function waitFor(fn, ms = 15000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    try { if (await fn()) return true; } catch { /* retry */ }
    await new Promise((r) => setTimeout(r, 150));
  }
  return false;
}

function makeClient(base) {
  let cookie = '';
  return async function req(p, opts = {}) {
    const res = await fetch(`${base}/api${p}`, {
      headers: {
        'Content-Type': 'application/json',
        ...(cookie ? { Cookie: cookie } : {}),
        ...(opts.headers || {})
      },
      method: opts.method || 'GET',
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined
    });
    const setCookie = res.headers.getSetCookie?.() || [];
    for (const c of setCookie) {
      const pair = c.split(';')[0];
      if (pair) cookie = pair;
    }
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = { raw: text }; }
    return { ok: res.ok, status: res.status, data };
  };
}

async function* sseEvents(body) {
  const reader = body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    const chunks = buf.split(/\r?\n\r?\n/);
    buf = chunks.pop() ?? '';
    for (const chunk of chunks) {
      let event = 'message';
      const lines = [];
      for (const line of chunk.split(/\r?\n/)) {
        if (line.startsWith('event:')) event = line.slice(6).trim();
        else if (line.startsWith('data:')) lines.push(line.slice(5).trim());
      }
      if (!lines.length) continue;
      try { yield { event, data: JSON.parse(lines.join('\n')) }; } catch { /* ignore */ }
    }
  }
}

async function runChatTurn(base, convId, prompt, { cookie = '' } = {}) {
  const headers = { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) };
  const startRes = await fetch(`${base}/api/chat`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ conversation_id: convId, content: prompt, use_tools: true })
  });
  const startData = await startRes.json();
  if (!startRes.ok) throw new Error(`POST /api/chat failed: ${startRes.status} ${JSON.stringify(startData)}`);
  const streamRes = await fetch(`${base}/api/chat/stream?conversation_id=${convId}&last_event_id=0`, { headers });
  const events = [];
  for await (const ev of sseEvents(streamRes.body)) {
    events.push(ev);
    if (ev.event === 'done' || ev.event === 'idle' || ev.event === 'error') break;
  }
  return events;
}

const toolResults = (events) => events.filter((e) => e.event === 'tool_result').map((e) => e.data?.result || e.data?.content || '').join('\n');
const findEvent = (events, name) => events.find((e) => e.event === name)?.data || null;

async function main() {
  const MOCK_PORT = 4342;
  const APP_PORT = 4341;
  const AUTH_PORT = 4343;
  const BASE = `http://127.0.0.1:${APP_PORT}`;
  const MOCK_BASE = `http://127.0.0.1:${MOCK_PORT}`;
  const AUTH_BASE = `http://127.0.0.1:${AUTH_PORT}`;

  start('mock', ['test/mock-openai-server.js', String(MOCK_PORT)], { MOCK_PORT: String(MOCK_PORT) });
  start('app', ['server/index.js'], {
    PORT: String(APP_PORT),
    DB_PATH: path.join(tmp, 'main.db'),
    AUTH_DISABLED: '1',
    OPENAI_BASE_URL: `${MOCK_BASE}/v1`,
    OPENAI_MODEL: 'mock-gpt'
  });

  const up = await waitFor(async () => (await fetch(`${BASE}/api/health`)).ok && (await fetch(`${MOCK_BASE}/v1/models`)).ok);
  check('main app and mock server started', up);
  if (!up) throw new Error('Servers failed to start');

  const api = makeClient(BASE);
  const lastReq = async () => (await fetch(`${MOCK_BASE}/v1/__last-chat-request`)).json();
  const offeredTools = async () => ((await lastReq()).tools || []).map((t) => t.function?.name);

  console.log('\n== Built-in server off in Settings, enabled for Chat A only ==');
  const mcpBefore = (await api('/mcp')).data;
  const shell = mcpBefore.find((s) => s.builtin_key === 'shell');
  const files = mcpBefore.find((s) => s.builtin_key === 'files');
  check('shell and files exist', !!shell && !!files);

  const offRes = await api(`/mcp/${shell.id}`, { method: 'PUT', body: { enabled: false } });
  check('shell switched off in Settings', offRes.ok && offRes.data.enabled === false);

  const chatA = (await api('/conversations', { method: 'POST', body: { title: 'Chat A', workdir: workDir, approval_mode: 'auto' } })).data;
  const chatB = (await api('/conversations', { method: 'POST', body: { title: 'Chat B', workdir: workDir, approval_mode: 'auto' } })).data;

  const evNoOverride = await runChatTurn(BASE, chatA.id, 'call shell__run_command with {"command":"echo should-be-off"}');
  const offeredOff = await offeredTools();
  check('shell tools are not offered while off in Settings', !offeredOff.some((n) => n.startsWith('shell__')), offeredOff.join(','));
  check('shell command cannot run while off in Settings', findEvent(evNoOverride, 'tool_unavailable')?.name === 'shell__run_command');

  // Enable shell for Chat A only (even if shell_enabled was previously 0).
  await api(`/conversations/${chatA.id}`, { method: 'PATCH', body: { shell_enabled: 0 } });
  const patchOn = await api(`/conversations/${chatA.id}`, { method: 'PATCH', body: { mcp_enabled: ['shell'] } });
  check(
    'Chat A stores mcp_enabled=["shell"] and re-enables shell_enabled',
    patchOn.ok && patchOn.data.mcp_enabled === '["shell"]' && patchOn.data.shell_enabled === 1,
    JSON.stringify(patchOn.data)
  );

  const mcpDuring = (await api('/mcp')).data;
  const shellDuring = mcpDuring.find((s) => s.name === 'shell');
  check(
    'GET /api/mcp keeps status=disabled while reporting live_status=connected and active_chat_count=1',
    shellDuring.enabled === false &&
      shellDuring.status === 'disabled' &&
      shellDuring.live_status === 'connected' &&
      shellDuring.active_chat_count === 1 &&
      shellDuring.tools.length === 6,
    JSON.stringify({ enabled: shellDuring.enabled, status: shellDuring.status, live_status: shellDuring.live_status, active_chat_count: shellDuring.active_chat_count, toolCount: shellDuring.tools.length })
  );

  // Use a fresh conversation so mock-openai-server doesn't see an earlier role:"tool" message.
  const chatAExec = (await api('/conversations', { method: 'POST', body: { title: 'Chat A Exec', workdir: workDir, approval_mode: 'auto', mcp_enabled: ['shell'] } })).data;
  const evA = await runChatTurn(BASE, chatAExec.id, 'call shell__run_command with {"command":"echo chat-a-only"}');
  const offeredA = await offeredTools();
  check('Chat A sees shell__run_command', offeredA.includes('shell__run_command'));
  check('Chat A executes shell__run_command', toolResults(evA).includes('chat-a-only'), toolResults(evA));
  await api(`/conversations/${chatAExec.id}`, { method: 'DELETE' });

  const evB = await runChatTurn(BASE, chatB.id, 'call shell__run_command with {"command":"echo chat-b-blocked"}');
  const offeredB = await offeredTools();
  check('Chat B does NOT see shell__run_command', !offeredB.some((n) => n.startsWith('shell__')), offeredB.join(','));
  check('Chat B cannot execute shell__run_command', findEvent(evB, 'tool_unavailable')?.name === 'shell__run_command' && !toolResults(evB).includes('chat-b-blocked'));

  // Sub-chat inherits mcp_enabled from parent
  const subA = (await api('/conversations', { method: 'POST', body: { title: 'Sub of A', parent_id: chatA.id } })).data;
  check('sub-chat inherits parent mcp_enabled', subA.mcp_enabled === '["shell"]', JSON.stringify(subA));
  await api(`/conversations/${subA.id}`, { method: 'DELETE' });

  // Turning off in Chat A disconnects shell since no chat enables it anymore.
  const patchOff = await api(`/conversations/${chatA.id}`, { method: 'PATCH', body: { mcp_enabled: [] } });
  check('Chat A clears mcp_enabled', patchOff.ok && patchOff.data.mcp_enabled === null);
  const shellAfterOff = (await api('/mcp')).data.find((s) => s.name === 'shell');
  check(
    'shell disconnects automatically once unused',
    shellAfterOff.live_status === 'disconnected' && shellAfterOff.active_chat_count === 0,
    JSON.stringify({ live_status: shellAfterOff.live_status, active_chat_count: shellAfterOff.active_chat_count })
  );

  // Also test setting shell back ON in Settings via direct PUT
  await api(`/mcp/${shell.id}`, { method: 'PUT', body: { enabled: true } });

  console.log('\n== Custom stdio server off in Settings, connect on demand & disconnect on delete ==');
  const demo = (await api('/mcp', {
    method: 'POST',
    body: {
      name: 'demo',
      transport: 'stdio',
      command: process.execPath,
      args: [path.join(ROOT, 'test', 'mock-mcp-server.js')],
      approval: 'never',
      enabled: false
    }
  })).data;
  check('custom demo server created disabled', demo && demo.enabled === false);

  const demoBefore = (await api('/mcp')).data.find((s) => s.name === 'demo');
  check('disabled custom server is not connected initially', demoBefore.status === 'disabled' && demoBefore.live_status === 'disconnected');

  await api(`/conversations/${chatA.id}`, { method: 'PATCH', body: { mcp_enabled: ['demo'] } });
  const demoOn = (await api('/mcp')).data.find((s) => s.name === 'demo');
  check('enabling demo in Chat A connects it on demand', demoOn.enabled === false && demoOn.status === 'disabled' && demoOn.live_status === 'connected' && demoOn.tools.length > 0 && demoOn.active_chat_count === 1, JSON.stringify(demoOn));

  const chatADemoExec = (await api('/conversations', { method: 'POST', body: { title: 'Chat A Demo Exec', workdir: workDir, approval_mode: 'auto', mcp_enabled: ['demo'] } })).data;
  const evDemoA = await runChatTurn(BASE, chatADemoExec.id, 'what is the weather in Tokyo');
  const offeredDemoA = await offeredTools();
  check('Chat A sees demo__get_weather', offeredDemoA.includes('demo__get_weather'), offeredDemoA.join(','));
  check('Chat A executes demo__get_weather', /Berlin|demo MCP server|condition/i.test(toolResults(evDemoA)), toolResults(evDemoA));
  await api(`/conversations/${chatADemoExec.id}`, { method: 'DELETE' });

  await runChatTurn(BASE, chatB.id, 'hello without demo');
  const offeredDemoB = await offeredTools();
  check('Chat B does NOT see demo__get_weather', !offeredDemoB.some((n) => n.startsWith('demo__')), offeredDemoB.join(','));

  // Deleting Chat A disconnects demo
  await api(`/conversations/${chatA.id}`, { method: 'DELETE' });
  const demoAfterDel = (await api('/mcp')).data.find((s) => s.name === 'demo');
  check('deleting the only overriding chat disconnects demo', demoAfterDel.live_status === 'disconnected' && demoAfterDel.active_chat_count === 0, JSON.stringify(demoAfterDel));

  // Re-enable in Chat C, edit approval while disabled -> stays connected; then switch ON in Settings -> clears override
  const chatC = (await api('/conversations', { method: 'POST', body: { title: 'Chat C', workdir: workDir, approval_mode: 'auto' } })).data;
  await api(`/conversations/${chatC.id}`, { method: 'PATCH', body: { mcp_enabled: ['demo'] } });
  const editDisabled = await api(`/mcp/${demo.id}`, { method: 'PUT', body: { approval: 'auto', enabled: false } });
  check('editing a disabled server in use keeps it connected', editDisabled.ok && editDisabled.data.connect?.live_status === 'connected', JSON.stringify(editDisabled.data));

  await api(`/mcp/${demo.id}`, { method: 'PUT', body: { enabled: true } });
  const chatCAfterGlobalOn = (await api(`/conversations/${chatC.id}`)).data;
  check('switching server ON in Settings clears stale mcp_enabled override', chatCAfterGlobalOn.mcp_enabled === null, JSON.stringify(chatCAfterGlobalOn.mcp_enabled));

  await api(`/mcp/${demo.id}`, { method: 'PUT', body: { enabled: false } });
  await runChatTurn(BASE, chatC.id, 'hello after global off');
  check('switching server OFF again turns it off in Chat C too', !(await offeredTools()).some((n) => n.startsWith('demo__')));

  console.log('\n== Validation & consistency ==');
  const badType = await api(`/conversations/${chatB.id}`, { method: 'PATCH', body: { mcp_enabled: 'not-json' } });
  check('non-JSON mcp_enabled rejected (400)', badType.status === 400);
  const badUnknown = await api(`/conversations/${chatB.id}`, { method: 'PATCH', body: { mcp_enabled: ['does_not_exist'] } });
  check('unknown server in mcp_enabled rejected (400)', badUnknown.status === 400);
  const badConflict = await api(`/conversations/${chatB.id}`, { method: 'PATCH', body: { mcp_enabled: ['demo'], mcp_disabled: ['demo'] } });
  check('conflicting mcp_enabled and mcp_disabled rejected (400)', badConflict.status === 400);

  await api(`/mcp/${files.id}`, { method: 'PUT', body: { enabled: false } });
  await api(`/conversations/${chatB.id}`, { method: 'PATCH', body: { mcp_disabled: ['files'], files_enabled: 0 } });
  const enableFiles = await api(`/conversations/${chatB.id}`, { method: 'PATCH', body: { mcp_enabled: ['files'] } });
  check(
    'adding files to mcp_enabled clears mcp_disabled and sets files_enabled=1',
    enableFiles.ok && enableFiles.data.mcp_disabled === null && enableFiles.data.files_enabled === 1 && enableFiles.data.mcp_enabled === '["files"]',
    JSON.stringify(enableFiles.data)
  );
  const disableFilesFlag = await api(`/conversations/${chatB.id}`, { method: 'PATCH', body: { files_enabled: 0 } });
  check(
    'setting files_enabled=0 clears files from mcp_enabled',
    disableFilesFlag.ok && disableFilesFlag.data.mcp_enabled === null,
    JSON.stringify(disableFilesFlag.data)
  );
  await api(`/mcp/${files.id}`, { method: 'PUT', body: { enabled: true } });

  console.log('\n== Auth / admin gate (AUTH_DISABLED=0) ==');
  start('auth-app', ['server/index.js'], {
    PORT: String(AUTH_PORT),
    DB_PATH: path.join(tmp, 'auth.db'),
    AUTH_DISABLED: '0',
    OPENAI_BASE_URL: `${MOCK_BASE}/v1`,
    OPENAI_MODEL: 'mock-gpt'
  });
  const authUp = await waitFor(async () => (await fetch(`${AUTH_BASE}/api/health`)).ok);
  check('auth-enabled app started', authUp);

  const alice = makeClient(AUTH_BASE);
  const bob = makeClient(AUTH_BASE);
  await alice('/auth/register', { method: 'POST', body: { username: 'alice', password: 'password123' } });
  await alice('/settings', { method: 'PUT', body: { allow_registration: '1' } });
  await bob('/auth/register', { method: 'POST', body: { username: 'bob', password: 'password123' } });

  const aliceMcp = (await alice('/mcp')).data;
  const authShell = aliceMcp.find((s) => s.name === 'shell');
  await alice(`/mcp/${authShell.id}`, { method: 'PUT', body: { enabled: false } });

  const bobConv = (await bob('/conversations', { method: 'POST', body: { title: 'Bob chat' } })).data;
  const bobPatch = await bob(`/conversations/${bobConv.id}`, { method: 'PATCH', body: { mcp_enabled: ['shell'] } });
  check('non-admin bob cannot enable Settings-off server via PATCH (403)', bobPatch.status === 403, JSON.stringify(bobPatch));
  const bobCreate = await bob('/conversations', { method: 'POST', body: { title: 'Bob sneaks', mcp_enabled: ['shell'] } });
  check('non-admin bob cannot enable Settings-off server via POST (403)', bobCreate.status === 403, JSON.stringify(bobCreate));

  const aliceConv = (await alice('/conversations', { method: 'POST', body: { title: 'Alice chat' } })).data;
  const alicePatch = await alice(`/conversations/${aliceConv.id}`, { method: 'PATCH', body: { mcp_enabled: ['shell'] } });
  check('admin alice can enable Settings-off server for her chat (200)', alicePatch.status === 200 && alicePatch.data.mcp_enabled === '["shell"]');

  const bobList = (await bob('/mcp')).data.find((s) => s.name === 'shell');
  const aliceList = (await alice('/mcp')).data.find((s) => s.name === 'shell');
  check(
    'non-admin bob does not see live_status, tools, or active_chat_count for Settings-off server',
    bobList.live_status === 'disconnected' && bobList.tools.length === 0 && bobList.active_chat_count === undefined,
    JSON.stringify(bobList)
  );
  check(
    'admin alice sees live_status=connected, tools, and active_chat_count=1',
    aliceList.live_status === 'connected' && aliceList.tools.length === 6 && aliceList.active_chat_count === 1,
    JSON.stringify({ live_status: aliceList.live_status, tools: aliceList.tools.length, active_chat_count: aliceList.active_chat_count })
  );

  // Direct sub-agent isolation + callTool guard check against an isolated throwaway DB
  console.log('\n== Sub-agent tool isolation & callTool guard ==');
  const subCheckCode = `
    import { initDb, ensureBuiltinServers, db } from './server/db.js';
    import { BUILTIN_SERVERS } from './server/services/builtin/index.js';
    import { connectAll, ensureChatServersConnected, allTools, callTool, stopAll } from './server/services/mcpManager.js';
    import { runWithConversation } from './server/services/builtin/policy.js';
    initDb();
    ensureBuiltinServers(Object.entries(BUILTIN_SERVERS).map(([key, d]) => ({ key, name: key })));
    db.prepare("UPDATE mcp_servers SET enabled = 0 WHERE name = 'shell'").run();
    await connectAll();
    const convA = { id: 1, mcp_enabled: '["shell"]', files_enabled: 1, shell_enabled: 1, python_enabled: 1 };
    const convB = { id: 2, mcp_enabled: null, files_enabled: 1, shell_enabled: 1, python_enabled: 1 };
    await ensureChatServersConnected(convA);
    const globalList = allTools().map((t) => t.qualifiedName);
    const listA = allTools(convA, { ignoreChatDisabled: true }).map((t) => t.qualifiedName);
    const listB = allTools(convB, { ignoreChatDisabled: true }).map((t) => t.qualifiedName);
    let bBlocked = false;
    try {
      await runWithConversation(convB, () => callTool('shell__list_jobs', {}));
    } catch (e) {
      bBlocked = /switched off in Settings/i.test(e.message);
    }
    const aOut = await runWithConversation(convA, () => callTool('shell__list_jobs', {}));
    const ok = !globalList.some((n) => n.startsWith('shell__'))
      && listA.some((n) => n.startsWith('shell__'))
      && !listB.some((n) => n.startsWith('shell__'))
      && bBlocked
      && typeof aOut === 'string';
    console.log(JSON.stringify({ ok, g: globalList.filter((n) => n.startsWith('shell__')).length, a: listA.filter((n) => n.startsWith('shell__')).length, b: listB.filter((n) => n.startsWith('shell__')).length, bBlocked }));
    await stopAll();
    process.exit(ok ? 0 : 1);
  `;
  const subProc = await new Promise((resolve) => {
    const p = spawn(process.execPath, ['--input-type=module', '-e', subCheckCode], {
      cwd: ROOT,
      env: { ...process.env, DB_PATH: path.join(tmp, 'sub.db'), RISRIGPT_LLM_MANAGE: '0' },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let out = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (out += d));
    p.on('close', (code) => resolve({ code, out: out.trim() }));
  });
  check('sub-agent list & callTool guard isolate Settings-off server to overriding chat', subProc.code === 0, subProc.out);

  // Clean up test demo server
  await api(`/mcp/${demo.id}`, { method: 'DELETE' });
}

main()
  .catch((e) => {
    failed++;
    console.error(e);
  })
  .finally(() => {
    for (const c of children) {
      try { c.kill(); } catch { /* ignore */ }
    }
    setTimeout(() => {
      try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
      console.log(`\n${failed === 0 ? '\u2713' : '\u2717'} ${passed} passed, ${failed} failed`);
      process.exit(failed === 0 ? 0 : 1);
    }, 300);
  });
