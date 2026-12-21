/**
 * Self-restart test suite (runs on isolated scratch ports and temp DBs — never
 * touches the user's running port-3000 instance).
 *
 * Run: node test/self-restart.mjs
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';

const PORT_MAIN = Number(process.env.SELF_RESTART_PORT || 3171);
const PORT_SUP = Number(process.env.SELF_RESTART_SUP_PORT || 3172);
const BASE = `http://127.0.0.1:${PORT_MAIN}`;
const SUP_BASE = `http://127.0.0.1:${PORT_SUP}`;

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'risrigpt-self-restart-'));
const dbMain = path.join(tmpDir, 'main.db');
const dbSup = path.join(tmpDir, 'sup.db');
const dbUnit = path.join(tmpDir, 'unit.db');
const logMain = path.join(tmpDir, 'main.log');
if (!process.env.DB_PATH) process.env.DB_PATH = dbUnit;

let passed = 0;
let failed = 0;

function check(label, cond, detail = '') {
  if (cond) {
    passed++;
    console.log(`  PASS  ${label}`);
  } else {
    failed++;
    console.error(`  FAIL  ${label}${detail ? ` — ${detail}` : ''}`);
  }
}

async function waitForHealth(baseUrl, pred = (h) => h?.ok, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${baseUrl}/api/health`, { cache: 'no-store' });
      if (r.ok) {
        const h = await r.json();
        if (pred(h)) return h;
      }
    } catch {
      /* expected during startup / restart */
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  return null;
}

function killPid(pid) {
  if (!pid) return;
  try { process.kill(pid, 'SIGTERM'); } catch {}
}

async function killServerAt(baseUrl, fallbackChild) {
  try {
    const r = await fetch(`${baseUrl}/api/health`, { signal: AbortSignal.timeout(1000) });
    if (r.ok) {
      const h = await r.json();
      if (h?.pid) killPid(h.pid);
    }
  } catch { /* already stopped */ }
  try { fallbackChild?.kill('SIGTERM'); } catch {}
  await new Promise((r) => setTimeout(r, 300));
}

function makeClient(baseUrl) {
  let cookie = '';
  return {
    async req(urlPath, opts = {}) {
      const headers = { 'Content-Type': 'application/json', ...(opts.headers || {}) };
      if (cookie) headers.Cookie = cookie;
      const r = await fetch(`${baseUrl}${urlPath}`, {
        ...opts,
        headers,
        body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined
      });
      const setCookie = r.headers.get('set-cookie');
      if (setCookie) {
        const m = /^([^=]+=[^;]*)/.exec(setCookie);
        if (m) cookie = m[1];
      }
      const data = await r.json().catch(() => null);
      return { status: r.status, ok: r.ok, data };
    }
  };
}

function spawnServer({ port, dbPath, extraEnv = {} }) {
  return spawn(process.execPath, ['server/index.js'], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      PORT: String(port),
      HOST: '127.0.0.1',
      DB_PATH: dbPath,
      RISRIGPT_LLM_MANAGE: '0',
      ...extraEnv
    },
    stdio: ['ignore', 'ignore', 'ignore']
  });
}

async function run() {
  console.log('\n=== RiSriGPT self-restart tests ===\n');
  let mainChild = null;
  let supChild = null;

  try {
    // ── 1. Main auth-enabled server with log file ──
    mainChild = spawnServer({
      port: PORT_MAIN,
      dbPath: dbMain,
      extraEnv: {
        RISRIGPT_LOG_FILE: logMain
      }
    });
    const h0 = await waitForHealth(BASE);
    check('scratch server booted cleanly', !!h0?.ok && !!h0.boot_id && !!h0.pid, JSON.stringify(h0));
    assert(h0?.boot_id, 'initial health must include boot_id');
    check('initial health has restarting=false and restarted_from=null', h0.restarting === false && h0.restarted_from === null, JSON.stringify(h0));

    // Unauthenticated call -> 401
    const anon = makeClient(BASE);
    const rAnon = await anon.req('/api/settings/restart-self', { method: 'POST' });
    check('unauthenticated POST /api/settings/restart-self returns 401', rAnon.status === 401, `status=${rAnon.status}`);

    // Create admin (alice) and non-admin (bob)
    const alice = makeClient(BASE);
    const regAlice = await alice.req('/api/auth/register', {
      method: 'POST',
      body: { username: 'alice', password: 'password123' }
    });
    check('admin account created', regAlice.status === 201 || regAlice.status === 200, `status=${regAlice.status}`);

    const regBob = await alice.req('/api/auth/users', {
      method: 'POST',
      body: { username: 'bob', password: 'password123', is_admin: false }
    });
    check('non-admin user created', regBob.status === 201 || regBob.status === 200, `status=${regBob.status}`);

    const bob = makeClient(BASE);
    const loginBob = await bob.req('/api/auth/login', {
      method: 'POST',
      body: { username: 'bob', password: 'password123' }
    });
    check('non-admin signed in', loginBob.ok, `status=${loginBob.status}`);

    // Non-admin call -> 403 and server unchanged
    const rBob = await bob.req('/api/settings/restart-self', { method: 'POST' });
    check('non-admin POST /api/settings/restart-self returns 403', rBob.status === 403, `status=${rBob.status}`);

    const hStill0 = await waitForHealth(BASE);
    check('server boot_id unchanged after rejected non-admin call', hStill0?.boot_id === h0.boot_id);

    // Create a conversation to verify DB & session persist across restart
    const convRes = await alice.req('/api/conversations', {
      method: 'POST',
      body: { title: 'Restart persistence check' }
    });
    check('created conversation before restart', convRes.ok && !!convRes.data?.id, `status=${convRes.status}`);
    const convId = convRes.data?.id;

    // ── 2. First self-restart (idle) ──
    const rRestart1 = await alice.req('/api/settings/restart-self', { method: 'POST', body: { force: false } });
    check(
      'admin POST /api/settings/restart-self returns 200 self mode',
      rRestart1.status === 200 && rRestart1.data?.ok === true && rRestart1.data?.mode === 'self' && rRestart1.data?.boot_id === h0.boot_id,
      JSON.stringify(rRestart1)
    );

    const h1 = await waitForHealth(BASE, (h) => h.ok && !h.restarting && h.boot_id !== h0.boot_id, 20000);
    check('new server came back up with different boot_id and pid', !!h1 && h1.boot_id !== h0.boot_id && h1.pid !== h0.pid, JSON.stringify({ h0, h1 }));
    check('new server reports restarted_from old pid and restart_count=1', h1?.restarted_from === h0.pid && h1?.restart_count === 1, JSON.stringify(h1));

    // Confirm old session cookie & DB row still work
    const convAfter1 = await alice.req(`/api/conversations/${convId}`);
    check('admin session and conversation persisted across self-restart', convAfter1.ok && convAfter1.data?.title === 'Restart persistence check', `status=${convAfter1.status}`);

    // ── 3. Second consecutive self-restart (verifies waiter chain & log file) ──
    const rRestart2 = await alice.req('/api/settings/restart-self', { method: 'POST', body: { force: false } });
    check('second self-restart accepted', rRestart2.status === 200 && rRestart2.data?.boot_id === h1.boot_id, JSON.stringify(rRestart2));

    const h2 = await waitForHealth(BASE, (h) => h.ok && !h.restarting && h.boot_id !== h1.boot_id, 20000);
    check('second restart produced new boot_id, pid, restart_count=2', !!h2 && h2.pid !== h1.pid && h2.restarted_from === h1.pid && h2.restart_count === 2, JSON.stringify({ h1, h2 }));

    const logText = fs.existsSync(logMain) ? fs.readFileSync(logMain, 'utf8') : '';
    check('log file records waiter replacement & server resume', logText.includes('Starting replacement server') && logText.includes('Resumed after self-restart'), logText.slice(0, 300));

    // ── 4. Active background task blocks non-forced restart (409) ──
    // Use built-in MCP manual tool call endpoint if available? Check via /api/mcp/call or chat?
    // Even simpler: test supervisor exit-code mode AND conflict logic via direct unit check
    const mod = await import('../server/services/selfRestart.js');
    const { backgroundTasks } = await import('../server/services/backgroundTasks.js');
    const task = backgroundTasks.startTask({
      conversationId: null,
      name: 'hold',
      command: process.platform === 'win32' ? 'Start-Sleep -Seconds 5' : 'sleep 5',
      cwd: tmpDir
    });
    const blocked = await mod.prepareSelfRestart({ force: false });
    check('prepareSelfRestart returns conflict when background task is running', blocked?.conflict === true && blocked.active_tasks >= 1, JSON.stringify(blocked));
    backgroundTasks.stopAllTasks();
    check('background task stopped cleanly', backgroundTasks.runningCount() === 0 && backgroundTasks.getTask(task.id)?.status !== 'running');

    // ── 5. Supervisor exit-code mode ──
    supChild = spawnServer({
      port: PORT_SUP,
      dbPath: dbSup,
      extraEnv: {
        AUTH_DISABLED: '1',
        RISRIGPT_RESTART_EXIT_CODE: '42'
      }
    });
    const exitPromise = new Promise((resolve) => supChild.once('exit', (code) => resolve(code)));
    const hSup = await waitForHealth(SUP_BASE);
    check('supervisor-mode server started', !!hSup?.ok);
    const supClient = makeClient(SUP_BASE);
    const rSup = await supClient.req('/api/settings/restart-self', { method: 'POST' });
    check('supervisor mode returns mode=supervisor', rSup.status === 200 && rSup.data?.mode === 'supervisor', JSON.stringify(rSup));
    const exitCode = await Promise.race([exitPromise, new Promise((r) => setTimeout(() => r(null), 8000))]);
    check('supervisor mode exited with configured code 42', exitCode === 42, `exitCode=${exitCode}`);
    await new Promise((r) => setTimeout(r, 600));
    let stillListening = false;
    try {
      stillListening = (await fetch(`${SUP_BASE}/api/health`, { signal: AbortSignal.timeout(800) })).ok;
    } catch { /* expected */ }
    check('supervisor mode did NOT spawn a detached replacement', !stillListening);
  } finally {
    await killServerAt(BASE, mainChild);
    await killServerAt(SUP_BASE, supChild);
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }

  console.log(`\nResult: ${passed} passed, ${failed} failed\n`);
  if (failed > 0) process.exit(1);
}

run().catch((e) => {
  console.error('Test crashed:', e);
  process.exit(1);
});
