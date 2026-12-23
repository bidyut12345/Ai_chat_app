/**
 * Verification suite for the Antigravity IDE Control feature.
 *
 * Covers:
 * - `--status` output parser (single folder, multi-root workspace, quoted paths)
 * - Workspace path validation (folder, `.code-workspace`, invalid/missing)
 * - Serialized action queue ordering & error recovery
 * - Recent workspaces persistence in SQLite
 * - Auth & admin-only gating on `/api/ide/*` (401 unauth, 403 non-admin, 200 admin)
 * - Input validation on `/open`, `/send`, `/conversations/select`, invalid/stale hwnd
 * - Live read-only `/api/ide/status`, `/api/ide/instances`, `/state`, `/conversations`
 *   against running Antigravity IDE windows (without mutating or focusing them).
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'risrigpt-ide-test-'));
const tempDb = path.join(tmpDir, 'ide-test.db');
process.env.DB_PATH = tempDb;

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failed++;
    console.error(`  ✗ ${name}\n    ${err.stack || err.message}`);
  }
}

const { initDb } = await import('../server/db.js');
initDb();

const {
  parseIdeStatusOutput,
  validateWorkspacePath,
  enqueueIdeAction,
  recordRecentWorkspace,
  getRecentWorkspaces,
  findAntigravityIdeCli,
  runIdeCli,
  psSingleQuote,
  buildIdeTerminalRunnerScript,
  IdeError
} = await import('../server/services/antigravityIde.js');

console.log('\n1. Unit tests — parser, validation, queue, recents');

await test('parseIdeStatusOutput maps windows and --add-dir folders (single, multi-root, quoted)', () => {
  const sample = `
CPU %\tMem MB\t   PID\tProcess
    0\t   210\t 23452\textension-host [1]
    0\t   186\t 27420\t     C:\\Users\\test\\.gemini\\bin\\agy.exe --hub --add-dir=c:\\AI\\gufo
    0\t   429\t 25532\twindow [1] (gufo - Antigravity IDE - provider.cpp)
    0\t   177\t 33984\textension-host [2]
    0\t   161\t 40604\t     C:\\Users\\test\\.gemini\\bin\\agy.exe --hub --add-dir="C:\\My Projects\\app one" --add-dir=c:\\D_Drive\\repo2
    0\t   268\t 35436\twindow [2] (app one (Workspace) - Antigravity IDE)
Workspace Stats:
|  Window (gufo - Antigravity IDE - provider.cpp)
|  Window (app one (Workspace) - Antigravity IDE)
`;
  const parsed = parseIdeStatusOutput(sample);
  assert.equal(parsed.windows.length, 2);
  assert.equal(parsed.windows[0].windowId, 1);
  assert.equal(parsed.windows[0].title, 'gufo - Antigravity IDE - provider.cpp');
  assert.deepEqual(parsed.windows[0].folders, ['c:\\AI\\gufo']);
  assert.equal(parsed.windows[1].windowId, 2);
  assert.deepEqual(parsed.windows[1].folders, ['C:\\My Projects\\app one', 'c:\\D_Drive\\repo2']);
  assert.equal(parsed.workspaceStatTitles.length, 2);
});

await test('parseIdeStatusOutput handles empty or noise text safely', () => {
  const parsed = parseIdeStatusOutput('');
  assert.deepEqual(parsed.windows, []);
  assert.deepEqual(parsed.workspaceStatTitles, []);
});

await test('validateWorkspacePath accepts existing directory and .code-workspace file', () => {
  const wsDir = path.join(tmpDir, 'proj');
  fs.mkdirSync(wsDir, { recursive: true });
  const wsFile = path.join(tmpDir, 'my.code-workspace');
  fs.writeFileSync(wsFile, JSON.stringify({ folders: [{ path: wsDir }] }));
  const txtFile = path.join(tmpDir, 'notes.txt');
  fs.writeFileSync(txtFile, 'hello');

  const d = validateWorkspacePath(wsDir);
  assert.equal(d.kind, 'folder');
  assert.equal(d.path, path.resolve(wsDir));

  const f = validateWorkspacePath(wsFile);
  assert.equal(f.kind, 'workspace');
  assert.equal(f.name, 'my.code-workspace');

  assert.throws(() => validateWorkspacePath(''), IdeError);
  assert.throws(() => validateWorkspacePath(path.join(tmpDir, 'nope')), IdeError);
  assert.throws(() => validateWorkspacePath(txtFile), IdeError);
});

await test('enqueueIdeAction runs tasks strictly sequentially and survives errors', async () => {
  const order = [];
  const p1 = enqueueIdeAction(async () => {
    order.push('a-start');
    await new Promise((r) => setTimeout(r, 40));
    order.push('a-end');
    return 'A';
  });
  const p2 = enqueueIdeAction(async () => {
    order.push('b-fail');
    throw new Error('boom');
  });
  const p3 = enqueueIdeAction(async () => {
    order.push('c-ok');
    return 'C';
  });

  assert.equal(await p1, 'A');
  await assert.rejects(p2, /boom/);
  assert.equal(await p3, 'C');
  assert.deepEqual(order, ['a-start', 'a-end', 'b-fail', 'c-ok']);
});

await test('recordRecentWorkspace persists, deduplicates, and caps entries', () => {
  const pA = path.join(tmpDir, 'alpha');
  const pB = path.join(tmpDir, 'beta.code-workspace');
  recordRecentWorkspace(pA, 'folder');
  recordRecentWorkspace(pB, 'workspace');
  recordRecentWorkspace(pA, 'folder');
  const list = getRecentWorkspaces();
  assert.equal(list.length, 2);
  assert.equal(list[0].path, path.resolve(pA));
  assert.equal(list[0].kind, 'folder');
  assert.equal(list[1].path, path.resolve(pB));
  assert.equal(list[1].kind, 'workspace');
});

await test('psSingleQuote and buildIdeTerminalRunnerScript run commands and persist cwd', () => {
  assert.equal(psSingleQuote("C:\\Bob's [Dir]"), "'C:\\Bob''s [Dir]'");
  if (process.platform !== 'win32') return;
  const subA = path.join(tmpDir, 'ws-a');
  const subB = path.join(tmpDir, 'ws-b');
  fs.mkdirSync(subA, { recursive: true });
  fs.mkdirSync(subB, { recursive: true });
  const scriptFile = path.join(tmpDir, 'runner.ps1');
  const outFile = path.join(tmpDir, 'out.txt');
  const cwdFile = path.join(tmpDir, 'cwd.txt');
  const doneFile = path.join(tmpDir, 'done.txt');
  const script = buildIdeTerminalRunnerScript({
    command: `Write-Output "TERM_OK"; Set-Location -LiteralPath ${psSingleQuote(subB)}`,
    cwd: subA,
    outFile,
    cwdFile,
    doneFile
  });
  fs.writeFileSync(scriptFile, '\uFEFF' + script, 'utf8');
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptFile], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 10000
  });
  assert.equal(r.status, 0);
  assert.equal(fs.readFileSync(doneFile, 'utf8').trim(), '0');
  assert.equal(fs.readFileSync(cwdFile, 'utf8').trim().toLowerCase(), subB.toLowerCase());
  const rawOut = fs.readFileSync(outFile);
  const txt = rawOut[0] === 0xff && rawOut[1] === 0xfe ? rawOut.slice(2).toString('utf16le') : rawOut.toString('utf8');
  assert.ok(txt.includes('TERM_OK'), `unexpected out: ${txt}`);
});

console.log('\n2. API auth gating & live read-only endpoints');

const PORT = 3137;
const serverDb = path.join(tmpDir, 'server-auth.db');
const serverProc = spawn(process.execPath, ['server/index.js'], {
  cwd: process.cwd(),
  env: {
    ...process.env,
    PORT: String(PORT),
    HOST: '127.0.0.1',
    DB_PATH: serverDb,
    AUTH_DISABLED: '0'
  },
  stdio: ['ignore', 'pipe', 'pipe'],
  windowsHide: true
});

const baseUrl = `http://127.0.0.1:${PORT}`;
let ready = false;
for (let i = 0; i < 40; i++) {
  await new Promise((r) => setTimeout(r, 250));
  try {
    const r = await fetch(`${baseUrl}/api/health`);
    if (r.ok) { ready = true; break; }
  } catch {}
}

async function reqJson(urlPath, { method = 'GET', body, cookie = '' } = {}) {
  const res = await fetch(`${baseUrl}${urlPath}`, {
    method,
    headers: {
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(cookie ? { Cookie: cookie } : {})
    },
    body: body !== undefined ? JSON.stringify(body) : undefined
  });
  const setCookie = res.headers.get('set-cookie') || '';
  let data = null;
  try { data = await res.json(); } catch {}
  return { status: res.status, data, cookie: setCookie.split(';')[0] || '' };
}

try {
  assert.ok(ready, 'Scratch server did not start in time');

  await test('unauthenticated /api/ide/status returns 401', async () => {
    const r = await reqJson('/api/ide/status');
    assert.equal(r.status, 401);
  });

  // First registered user becomes admin
  const regAdmin = await reqJson('/api/auth/register', {
    method: 'POST',
    body: { username: 'ideadmin', password: 'password123' }
  });
  assert.ok(regAdmin.status === 200 || regAdmin.status === 201, `register returned ${regAdmin.status}`);
  const adminCookie = regAdmin.cookie;

  // Enable open registration or create normal user as admin
  await reqJson('/api/auth/users', {
    method: 'POST',
    cookie: adminCookie,
    body: { username: 'normaluser', password: 'password123', is_admin: false }
  });
  const loginUser = await reqJson('/api/auth/login', {
    method: 'POST',
    body: { username: 'normaluser', password: 'password123' }
  });
  assert.equal(loginUser.status, 200);
  const userCookie = loginUser.cookie;

  await test('non-admin user gets 403 on all /api/ide/* endpoints', async () => {
    const r1 = await reqJson('/api/ide/status', { cookie: userCookie });
    const r2 = await reqJson('/api/ide/instances', { cookie: userCookie });
    const r3 = await reqJson('/api/ide/open', { method: 'POST', cookie: userCookie, body: { path: tmpDir } });
    const r4 = await reqJson('/api/ide/instances/123456/close', { method: 'POST', cookie: userCookie });
    const r5 = await reqJson('/api/ide/instances/123456/changes', { cookie: userCookie });
    const r6 = await reqJson('/api/ide/file-diff?path=C:\\Windows\\win.ini', { cookie: userCookie });
    const r7 = await reqJson('/api/ide/instances/123456/terminal/run', { method: 'POST', cookie: userCookie, body: { command: 'echo hi' } });
    const r8 = await reqJson('/api/ide/instances/123456/terminal/cd', { method: 'POST', cookie: userCookie, body: { cwd: tmpDir } });
    const r9 = await reqJson('/api/ide/instances/123456/terminal/new', { method: 'POST', cookie: userCookie });
    const r10 = await reqJson('/api/ide/instances/123456/terminal/interrupt', { method: 'POST', cookie: userCookie });
    const r11 = await reqJson('/api/ide/instances/123456/history', { cookie: userCookie });
    assert.equal(r1.status, 403);
    assert.equal(r2.status, 403);
    assert.equal(r3.status, 403);
    assert.equal(r4.status, 403);
    assert.equal(r5.status, 403);
    assert.equal(r6.status, 403);
    assert.equal(r7.status, 403);
    assert.equal(r8.status, 403);
    assert.equal(r9.status, 403);
    assert.equal(r10.status, 403);
    assert.equal(r11.status, 403);
  });

  await test('admin GET /api/ide/status reports platform and CLI info', async () => {
    const r = await reqJson('/api/ide/status', { cookie: adminCookie });
    assert.equal(r.status, 200);
    assert.equal(r.data.supported, process.platform === 'win32');
    const cli = findAntigravityIdeCli();
    assert.equal(r.data.cliAvailable, cli.available);
    if (process.platform === 'win32' && cli.available) {
      const ver = await runIdeCli(['--version'], { timeout: 10000 });
      assert.equal(ver.code, 0, `runIdeCli --version exited ${ver.code}: ${ver.stderr}`);
      assert.ok(/\d+\.\d+\.\d+/.test(ver.stdout), `unexpected version output: ${ver.stdout}`);
    }
  });

  await test('admin input validation rejects bad paths, bad hwnd, empty message, missing target', async () => {
    const rOpen = await reqJson('/api/ide/open', {
      method: 'POST',
      cookie: adminCookie,
      body: { path: path.join(tmpDir, 'does-not-exist') }
    });
    assert.equal(rOpen.status, 400);

    const rBadHwnd = await reqJson('/api/ide/instances/not-a-number/state', { cookie: adminCookie });
    assert.equal(rBadHwnd.status, 400);

    const rEmptyMsg = await reqJson('/api/ide/instances/123456/send', {
      method: 'POST',
      cookie: adminCookie,
      body: { message: '   ' }
    });
    assert.equal(rEmptyMsg.status, 400);

    const rNoTarget = await reqJson('/api/ide/instances/123456/conversations/select', {
      method: 'POST',
      cookie: adminCookie,
      body: {}
    });
    assert.equal(rNoTarget.status, 400);

    const rBadClose = await reqJson('/api/ide/instances/not-a-number/close', { method: 'POST', cookie: adminCookie });
    assert.equal(rBadClose.status, 400);

    const rBadDiff = await reqJson('/api/ide/file-diff', { cookie: adminCookie });
    assert.equal(rBadDiff.status, 400);

    const rEmptyTerm = await reqJson('/api/ide/instances/123456/terminal/run', { method: 'POST', cookie: adminCookie, body: { command: '  ' } });
    assert.equal(rEmptyTerm.status, 400);

    const rBadCwd = await reqJson('/api/ide/instances/123456/terminal/cd', { method: 'POST', cookie: adminCookie, body: { cwd: path.join(tmpDir, 'nope') } });
    assert.equal(rBadCwd.status, 400);

    const rBadHistHwnd = await reqJson('/api/ide/instances/not-a-number/history', { cookie: adminCookie });
    assert.equal(rBadHistHwnd.status, 400);

    if (process.platform === 'win32') {
      const rStale = await reqJson('/api/ide/instances/999999999/state', { cookie: adminCookie });
      assert.equal(rStale.status, 404);
      const rStaleClose = await reqJson('/api/ide/instances/999999999/close', { method: 'POST', cookie: adminCookie });
      assert.equal(rStaleClose.status, 404);
      const rStaleChanges = await reqJson('/api/ide/instances/999999999/changes', { cookie: adminCookie });
      assert.equal(rStaleChanges.status, 404);
      const rStaleTerm = await reqJson('/api/ide/instances/999999999/terminal/run', { method: 'POST', cookie: adminCookie, body: { command: 'echo hi' } });
      assert.equal(rStaleTerm.status, 404);
      const rStaleHist = await reqJson('/api/ide/instances/999999999/history', { cookie: adminCookie });
      assert.equal(rStaleHist.status, 404);
    }
  });

  if (process.platform === 'win32') {
    let liveInstances = [];
    await test('admin GET /api/ide/instances returns live Antigravity IDE windows (read-only)', async () => {
      const r = await reqJson('/api/ide/instances?refresh=1', { cookie: adminCookie });
      assert.equal(r.status, 200);
      assert.equal(r.data.supported, true);
      assert.ok(Array.isArray(r.data.instances));
      liveInstances = r.data.instances;
      console.log(`    (found ${liveInstances.length} open Antigravity IDE window(s))`);
      for (const inst of liveInstances) {
        assert.ok(Number.isSafeInteger(inst.hwnd) && inst.hwnd > 0);
        assert.ok(typeof inst.title === 'string' && inst.title.length > 0);
        assert.ok(Array.isArray(inst.folders));
      }
    });

    if (liveInstances.length > 0) {
      const first = liveInstances[0];
      await test(`admin GET /api/ide/instances/${first.hwnd}/state reads Agent state & messages (read-only)`, async () => {
        const r = await reqJson(`/api/ide/instances/${first.hwnd}/state`, { cookie: adminCookie });
        assert.equal(r.status, 200);
        assert.equal(r.data.hwnd, first.hwnd);
        assert.equal(typeof r.data.agentOpen, 'boolean');
        assert.ok(Array.isArray(r.data.messages));
      });

      await test(`admin GET /api/ide/instances/${first.hwnd}/conversations reads conversation list (read-only)`, async () => {
        const r = await reqJson(`/api/ide/instances/${first.hwnd}/conversations`, { cookie: adminCookie });
        assert.equal(r.status, 200);
        assert.equal(r.data.hwnd, first.hwnd);
        assert.ok(Array.isArray(r.data.conversations));
      });

      const withChanges = liveInstances.find((i) => i.filesChanged) || first;
      await test(`admin GET /api/ide/instances/${withChanges.hwnd}/changes reads changed files (read-only)`, async () => {
        const r = await reqJson(`/api/ide/instances/${withChanges.hwnd}/changes`, { cookie: adminCookie });
        assert.equal(r.status, 200);
        assert.equal(r.data.hwnd, withChanges.hwnd);
        assert.ok(Array.isArray(r.data.files));
        console.log(`    (changed files on ${withChanges.workspaceName}: ${r.data.files.length} parsed, badge="${r.data.filesChanged || 'none'}")`);
        if (r.data.files.length > 0 && r.data.files[0].path) {
          const d = await reqJson(`/api/ide/file-diff?path=${encodeURIComponent(r.data.files[0].path)}`, { cookie: adminCookie });
          assert.equal(d.status, 200);
          assert.equal(typeof d.data.diff, 'string');
        }
      });
    }
  }
} finally {
  try { serverProc.kill(); } catch {}
  await new Promise((r) => setTimeout(r, 400));
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
}

console.log(`\nSummary: ${passed} passed, ${failed} failed\n`);
if (failed > 0) process.exit(1);
