/**
 * End-to-end verification for the Remote Desktop & Screenshot feature.
 * Run with: node test/remote-desktop.mjs
 *
 * Uses isolated scratch servers and temp SQLite DBs (so screenshots live in
 * the temp folder and never touch your real data/ folder).
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT_MAIN = 4341;
const PORT_LOCKED = 4342;
const BASE_MAIN = `http://127.0.0.1:${PORT_MAIN}`;
const BASE_LOCKED = `http://127.0.0.1:${PORT_LOCKED}`;
const IS_WINDOWS = process.platform === 'win32';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'remote-desktop-check-'));
const dbMain = path.join(tmp, 'main.db');
const dbLocked = path.join(tmp, 'locked.db');

const children = [];
function startServer(port, dbPath, extraEnv = {}) {
  const child = spawn(process.execPath, ['server/index.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(port),
      DB_PATH: dbPath,
      ...extraEnv
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  child.stdout.on('data', (d) => process.env.VERBOSE && process.stdout.write(`[${port}] ${d}`));
  child.stderr.on('data', (d) => process.env.VERBOSE && process.stderr.write(`[${port}:e] ${d}`));
  children.push(child);
  return child;
}

async function waitForHealth(base, ms = 15000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    try {
      const r = await fetch(`${base}/api/health`);
      if (r.ok) return true;
    } catch {}
    await new Promise((r) => setTimeout(r, 150));
  }
  return false;
}

let passed = 0;
let failed = 0;
let skipped = 0;
function check(label, ok, extra = '') {
  if (ok) {
    passed++;
    console.log(`  ✓ ${label}`);
  } else {
    failed++;
    console.log(`  ✗ ${label}${extra ? ` — ${extra}` : ''}`);
  }
}
function skip(label, why) {
  skipped++;
  console.log(`  - ${label} (skipped: ${why})`);
}

function cookieFromRes(res) {
  const raw = res.headers.get('set-cookie') || '';
  return raw.split(';')[0] || '';
}

async function req(base, p, { method = 'GET', cookie = '', body = undefined } = {}) {
  const headers = {};
  if (cookie) headers.Cookie = cookie;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${base}/api${p}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined
  });
  return res;
}

try {
  console.log('Starting scratch servers…');
  const noSvcPipe = `\\\\.\\pipe\\RiSriGPT.NoService.${process.pid}.${Date.now()}`;
  startServer(PORT_MAIN, dbMain, { AUTH_DISABLED: '0', RISRIGPT_REMOTE_PIPE: noSvcPipe });
  startServer(PORT_LOCKED, dbLocked, { AUTH_DISABLED: '1', RISRIGPT_REMOTE_SIMULATE_LOCKED: '1', RISRIGPT_REMOTE_PIPE: noSvcPipe });

  const [upMain, upLocked] = await Promise.all([
    waitForHealth(BASE_MAIN),
    waitForHealth(BASE_LOCKED)
  ]);
  check('scratch auth server started', upMain);
  check('scratch locked server started', upLocked);
  if (!upMain || !upLocked) throw new Error('Servers failed to start');

  // ── 1. Unauthenticated access blocked (401) ──
  console.log('\n1. Auth checks (401)');
  for (const [m, p, b] of [
    ['GET', '/remote/status'],
    ['GET', '/remote/frame'],
    ['GET', '/remote/stream'],
    ['POST', '/remote/stream/stop'],
    ['POST', '/remote/input', { action: 'combo', combo: 'esc' }],
    ['POST', '/remote/sas'],
    ['GET', '/remote/screenshots'],
    ['POST', '/remote/screenshots', { monitor: 'primary' }],
    ['GET', '/remote/rdp-file'],
    ['GET', '/remote/windows'],
    ['POST', '/remote/windows/focus', { handle: 1 }],
    ['POST', '/remote/stop']
  ]) {
    const r = await req(BASE_MAIN, p, { method: m, body: b });
    check(`unauth ${m} ${p} -> 401`, r.status === 401, `got ${r.status}`);
  }

  // Register first user (admin), open registration, create non-admin user
  const regAdmin = await req(BASE_MAIN, '/auth/register', {
    method: 'POST',
    body: { username: 'rdadmin', password: 'password123' }
  });
  check('register admin -> 200/201', regAdmin.status === 200 || regAdmin.status === 201, `got ${regAdmin.status}`);
  const adminCookie = cookieFromRes(regAdmin);
  check('admin cookie received', adminCookie.startsWith('aic_session='));

  const allowReg = await req(BASE_MAIN, '/settings', {
    method: 'PUT',
    cookie: adminCookie,
    body: { allow_registration: '1' }
  });
  check('enable registration for non-admin test', allowReg.ok, `got ${allowReg.status}`);

  const regUser = await req(BASE_MAIN, '/auth/register', {
    method: 'POST',
    body: { username: 'rduser', password: 'password123' }
  });
  check('register non-admin user -> 200/201', regUser.status === 200 || regUser.status === 201, `got ${regUser.status}`);
  const userCookie = cookieFromRes(regUser);

  // ── 2. Non-admin access blocked (403) ──
  console.log('\n2. Admin-only gate (403)');
  for (const [m, p, b] of [
    ['GET', '/remote/status'],
    ['GET', '/remote/frame'],
    ['GET', '/remote/stream'],
    ['POST', '/remote/stream/stop'],
    ['POST', '/remote/input', { action: 'combo', combo: 'esc' }],
    ['POST', '/remote/sas'],
    ['GET', '/remote/screenshots'],
    ['POST', '/remote/screenshots', { monitor: 'primary' }],
    ['GET', '/remote/rdp-file'],
    ['GET', '/remote/windows'],
    ['POST', '/remote/windows/focus', { handle: 1 }],
    ['POST', '/remote/stop']
  ]) {
    const r = await req(BASE_MAIN, p, { method: m, cookie: userCookie, body: b });
    check(`non-admin ${m} ${p} -> 403`, r.status === 403, `got ${r.status}`);
  }

  // ── 3. Simulated locked PC enforcement (423 desktop_locked) ──
  console.log('\n3. Locked desktop enforcement (423 desktop_locked)');
  const stLockedRes = await req(BASE_LOCKED, '/remote/status?fresh=1');
  const stLocked = await stLockedRes.json();
  check('locked status -> 200', stLockedRes.status === 200);
  check('locked status reports unlocked=false & locked=true', stLocked.unlocked === false && stLocked.locked === true);
  check('unlock.canUnlockDirectly is false', stLocked.unlock?.canUnlockDirectly === false);
  check('unlock.reason explains Winlogon Secure Desktop', /Winlogon|LogonUI/i.test(stLocked.unlock?.reason || ''));
  check('unlock.rdp contains metadata only (no password)', !('password' in (stLocked.unlock?.rdp || {})));

  const frameLocked = await req(BASE_LOCKED, '/remote/frame');
  const frameLockedJson = await frameLocked.json();
  check('locked GET /remote/frame -> 423 desktop_locked', frameLocked.status === 423 && frameLockedJson.code === 'desktop_locked', `got ${frameLocked.status} ${frameLockedJson.code}`);

  const streamLocked = await req(BASE_LOCKED, '/remote/stream');
  const streamLockedJson = await streamLocked.json();
  check('locked GET /remote/stream -> 423 desktop_locked', streamLocked.status === 423 && streamLockedJson.code === 'desktop_locked', `got ${streamLocked.status} ${streamLockedJson.code}`);

  const shotLocked = await req(BASE_LOCKED, '/remote/screenshots', { method: 'POST', body: { monitor: 'primary' } });
  const shotLockedJson = await shotLocked.json();
  check('locked POST /remote/screenshots -> 423 desktop_locked', shotLocked.status === 423 && shotLockedJson.code === 'desktop_locked', `got ${shotLocked.status} ${shotLockedJson.code}`);

  const inputLocked = await req(BASE_LOCKED, '/remote/input', { method: 'POST', body: { action: 'combo', combo: 'esc' } });
  const inputLockedJson = await inputLocked.json();
  check('locked POST /remote/input -> 423 desktop_locked', inputLocked.status === 423 && inputLockedJson.code === 'desktop_locked', `got ${inputLocked.status} ${inputLockedJson.code}`);

  const winLocked = await req(BASE_LOCKED, '/remote/windows');
  const winLockedJson = await winLocked.json();
  check('locked GET /remote/windows -> 423 desktop_locked', winLocked.status === 423 && winLockedJson.code === 'desktop_locked', `got ${winLocked.status} ${winLockedJson.code}`);

  const focusLocked = await req(BASE_LOCKED, '/remote/windows/focus', { method: 'POST', body: { handle: 123 } });
  const focusLockedJson = await focusLocked.json();
  check('locked POST /remote/windows/focus -> 423 desktop_locked', focusLocked.status === 423 && focusLockedJson.code === 'desktop_locked', `got ${focusLocked.status} ${focusLockedJson.code}`);

  // Credential-free .rdp download stays available while locked
  const rdpLocked = await req(BASE_LOCKED, '/remote/rdp-file?host=192.168.1.50');
  const rdpText = await rdpLocked.text();
  check('locked GET /remote/rdp-file -> 200', rdpLocked.status === 200, `got ${rdpLocked.status}`);
  check('.rdp has full address & prompt for credentials', rdpText.includes('full address:s:192.168.1.50') && rdpText.includes('prompt for credentials:i:1'));
  check('.rdp contains no password field', !/password/i.test(rdpText));

  const badRdp = await req(BASE_LOCKED, '/remote/rdp-file?host=' + encodeURIComponent('bad\r\ninject:1'));
  check('invalid/CRLF host rejected -> 400', badRdp.status === 400, `got ${badRdp.status}`);

  // ── 4. Live Windows desktop checks ──
  console.log('\n4. Live Windows desktop & screenshot gallery');
  if (!IS_WINDOWS) {
    skip('live Windows checks', 'not running on Windows');
  } else {
    const stRes = await req(BASE_MAIN, '/remote/status?fresh=1', { cookie: adminCookie });
    const st = await stRes.json();
    check('admin GET /remote/status -> 200', stRes.status === 200, JSON.stringify(st));
    check('status supported=true', st.supported === true);
    check('status reports screens array', Array.isArray(st.screens) && st.screens.length >= 1, JSON.stringify(st.screens));
    check('unlock.rdp detects edition', typeof st.unlock?.rdp?.edition === 'string' && st.unlock.rdp.edition.length > 0);
    console.log(`     (live desktop: unlocked=${st.unlocked}, desktop=${st.desktop}, screens=${st.screens?.map(s => `${s.width}x${s.height}`).join(',')}, rdpEnabled=${st.unlock?.rdp?.enabled})`);

    if (!st.unlocked) {
      skip('unlocked capture/screenshot checks', `desktop is currently locked (${st.reason})`);
    } else {
      // Live JPEG frame
      const t0 = Date.now();
      const f1 = await req(BASE_MAIN, '/remote/frame?monitor=primary&quality=60&maxWidth=960&cursor=1', { cookie: adminCookie });
      const b1 = Buffer.from(await f1.arrayBuffer());
      const dt1 = Date.now() - t0;
      check('live frame #1 -> 200 image/jpeg', f1.status === 200 && f1.headers.get('content-type')?.includes('image/jpeg'), `status=${f1.status}`);
      check('live frame #1 valid JPEG header', b1.length > 1000 && b1[0] === 0xff && b1[1] === 0xd8 && b1[2] === 0xff, `len=${b1.length}`);
      check('live frame #1 has X-RD-* coordinate headers', Number(f1.headers.get('x-rd-src-w')) > 0 && Number(f1.headers.get('x-rd-width')) === 960);
      check('live frame #1 has X-RD-Active-Window header', f1.headers.get('x-rd-active-window') !== null);

      // Opened windows list & focus validation
      const winRes = await req(BASE_MAIN, '/remote/windows', { cookie: adminCookie });
      const winJson = await winRes.json();
      check('GET /remote/windows -> 200 with array', winRes.status === 200 && Array.isArray(winJson.windows) && typeof winJson.activeHandle === 'number', JSON.stringify(winJson).slice(0, 200));
      console.log(`     (open windows: ${winJson.windows?.length}, activeHandle=${winJson.activeHandle})`);
      const badFocus = await req(BASE_MAIN, '/remote/windows/focus', { method: 'POST', cookie: adminCookie, body: { handle: -5 } });
      check('POST /remote/windows/focus invalid handle -> 400', badFocus.status === 400, `got ${badFocus.status}`);
      const staleFocus = await req(BASE_MAIN, '/remote/windows/focus', { method: 'POST', cookie: adminCookie, body: { handle: 999999999 } });
      check('POST /remote/windows/focus stale handle -> 404', staleFocus.status === 404, `got ${staleFocus.status}`);

      // Second frame should reuse warm persistent worker quickly
      const t1 = Date.now();
      const f2 = await req(BASE_MAIN, '/remote/frame?monitor=primary&quality=60&maxWidth=960&cursor=1', { cookie: adminCookie });
      const b2 = Buffer.from(await f2.arrayBuffer());
      const dt2 = Date.now() - t1;
      check('live frame #2 -> 200 valid JPEG', f2.status === 200 && b2[0] === 0xff && b2[1] === 0xd8, `len=${b2.length}`);
      console.log(`     (frame #1: ${dt1} ms / ${b1.length} B, frame #2 warm: ${dt2} ms / ${b2.length} B)`);

      // Live GPU ddagrab MJPEG push stream
      const stAc = new AbortController();
      const sRes = await fetch(`${BASE_MAIN}/api/remote/stream?monitor=primary&fps=30&quality=65&maxWidth=960&cursor=1`, {
        headers: { Cookie: adminCookie },
        signal: stAc.signal
      });
      if (sRes.status === 503) {
        skip('live ddagrab MJPEG stream', 'ffmpeg/ddagrab unavailable in this environment');
      } else {
        const sCt = sRes.headers.get('content-type') || '';
        check('live GET /remote/stream -> 200 multipart MJPEG', sRes.status === 200 && sCt.includes('multipart/x-mixed-replace'), `status=${sRes.status} ct=${sCt}`);
        if (sCt.includes('multipart/x-mixed-replace')) {
          const reader = sRes.body.getReader();
          let gotBytes = 0;
          let sawJpeg = false;
          for (let tries = 0; tries < 10 && !sawJpeg; tries++) {
            const chunk = await reader.read();
            if (chunk.done) break;
            if (chunk.value) {
              gotBytes += chunk.value.length;
              if (Buffer.from(chunk.value).includes(Buffer.from([0xff, 0xd8]))) sawJpeg = true;
            }
          }
          check('stream delivers JPEG multipart frame', gotBytes > 500 && sawJpeg, `bytes=${gotBytes}`);
          const stopStreamRes = await req(BASE_MAIN, '/remote/stream/stop', { method: 'POST', cookie: adminCookie });
          stAc.abort();
          check('POST /remote/stream/stop -> 200', stopStreamRes.status === 200);
        } else {
          const bodyTxt = await sRes.text().catch(() => '');
          check('stream delivers JPEG multipart frame', false, `unexpected body=${bodyTxt.slice(0, 120)}`);
        }
      }

      // Multi-monitor 'all' gracefully returns 503 stream_unavailable for polling fallback
      const allRes = await req(BASE_MAIN, '/remote/stream?monitor=all', { cookie: adminCookie });
      const allJson = await allRes.json();
      check('GET /remote/stream?monitor=all -> 503 stream_unavailable', allRes.status === 503 && allJson.code === 'stream_unavailable', `got ${allRes.status} ${allJson.code}`);

      // Input validation (no intrusive live clicks/typing)
      const badAct = await req(BASE_MAIN, '/remote/input', { method: 'POST', cookie: adminCookie, body: { action: 'hack' } });
      check('input invalid action -> 400', badAct.status === 400, `got ${badAct.status}`);
      const badCombo = await req(BASE_MAIN, '/remote/input', { method: 'POST', cookie: adminCookie, body: { action: 'combo', combo: 'ctrl+alt+destroy' } });
      check('input invalid combo -> 400', badCombo.status === 400, `got ${badCombo.status}`);
      const badCoord = await req(BASE_MAIN, '/remote/input', { method: 'POST', cookie: adminCookie, body: { action: 'click', x: 'abc', y: 10 } });
      check('input invalid coord -> 400', badCoord.status === 400, `got ${badCoord.status}`);
      const badEmpty = await req(BASE_MAIN, '/remote/input', { method: 'POST', cookie: adminCookie, body: { action: 'type', text: '' } });
      check('input empty type -> 400', badEmpty.status === 400, `got ${badEmpty.status}`);

      // Screenshots CRUD
      const pngRes = await req(BASE_MAIN, '/remote/screenshots', {
        method: 'POST',
        cookie: adminCookie,
        body: { monitor: 'primary', format: 'png', cursor: true }
      });
      const pngShot = await pngRes.json();
      check('POST screenshot PNG -> 201', pngRes.status === 201 && pngShot.name?.endsWith('.png'), JSON.stringify(pngShot));
      check('screenshot PNG native dimensions match screen', pngShot.width === st.screens[0].width && pngShot.height === st.screens[0].height, `${pngShot.width}x${pngShot.height}`);

      const jpgRes = await req(BASE_MAIN, '/remote/screenshots', {
        method: 'POST',
        cookie: adminCookie,
        body: { monitor: 'primary', format: 'jpeg', quality: 80, cursor: false }
      });
      const jpgShot = await jpgRes.json();
      check('POST screenshot JPEG -> 201', jpgRes.status === 201 && jpgShot.name?.endsWith('.jpg'));

      const listRes = await req(BASE_MAIN, '/remote/screenshots', { cookie: adminCookie });
      const listJson = await listRes.json();
      check('GET screenshots lists both captures', listJson.screenshots?.length === 2, `count=${listJson.screenshots?.length}`);

      const dlRes = await req(BASE_MAIN, `/remote/screenshots/${encodeURIComponent(pngShot.name)}?download=1`, { cookie: adminCookie });
      const dlBuf = Buffer.from(await dlRes.arrayBuffer());
      check('GET screenshot download header + PNG magic', dlRes.status === 200 && (dlRes.headers.get('content-disposition') || '').includes('attachment') && dlBuf[0] === 0x89 && dlBuf[1] === 0x50);

      // Path traversal blocked
      const travRes = await req(BASE_MAIN, `/remote/screenshots/${encodeURIComponent('..%2Fmain.db')}`, { cookie: adminCookie });
      const travRes2 = await req(BASE_MAIN, '/remote/screenshots/screenshot-foo..bar.png', { cookie: adminCookie });
      check('screenshot path traversal rejected -> 400/404', (travRes.status === 400 || travRes.status === 404) && (travRes2.status === 400 || travRes2.status === 404), `${travRes.status}/${travRes2.status}`);

      // Delete both
      const delPng = await req(BASE_MAIN, `/remote/screenshots/${encodeURIComponent(pngShot.name)}`, { method: 'DELETE', cookie: adminCookie });
      const delJpg = await req(BASE_MAIN, `/remote/screenshots/${encodeURIComponent(jpgShot.name)}`, { method: 'DELETE', cookie: adminCookie });
      const delAgain = await req(BASE_MAIN, `/remote/screenshots/${encodeURIComponent(pngShot.name)}`, { method: 'DELETE', cookie: adminCookie });
      check('DELETE screenshots -> 200 and repeat -> 404', delPng.status === 200 && delJpg.status === 200 && delAgain.status === 404);

      // Worker stop check
      const stopRes = await req(BASE_MAIN, '/remote/stop', { method: 'POST', cookie: adminCookie });
      const afterStop = await req(BASE_MAIN, '/remote/status?fresh=1', { cookie: adminCookie });
      check('POST /remote/stop -> 200', stopRes.status === 200 && afterStop.status === 200);
    }
  }

  // ── 5. Windows Service named-pipe integration (lock screen allowed only when !rdpConnected && !AUTH_DISABLED) ──
  console.log('\n5. Windows Service lock-screen routing & RDP guard');
  const mockPipePath = IS_WINDOWS
    ? `\\\\.\\pipe\\RiSriGPT.RdTest.${process.pid}.${Date.now()}`
    : path.join(tmp, 'mock-rd.sock');
  let mockRdpConnected = false;
  let mockSasCalls = 0;
  let mockInputCalls = [];
  const fakeJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9]);
  const pipeServer = net.createServer((sock) => {
    let b = '';
    sock.setEncoding('utf8');
    sock.on('data', (chunk) => {
      b += chunk;
      while (true) {
        const nl = b.indexOf('\n');
        if (nl === -1) break;
        const line = b.slice(0, nl).trim();
        b = b.slice(nl + 1);
        if (!line) continue;
        const parts = line.split('\t');
        const id = parts[0];
        const op = parts[1];
        if (op === 'status') {
          sock.write(JSON.stringify({
            id: Number(id),
            ok: true,
            service: true,
            version: '1.0.0',
            rdpConnected: mockRdpConnected,
            rdpSessionId: mockRdpConnected ? 2 : -1,
            consoleSessionId: 1,
            consoleActive: true,
            desktop: mockRdpConnected ? '' : 'Winlogon',
            lockScreenAvailable: !mockRdpConnected,
            sasAvailable: !mockRdpConnected,
            screens: [{ id: 0, device: '\\\\.\\DISPLAY1', primary: true, x: 0, y: 0, width: 1920, height: 1080 }]
          }) + '\n');
        } else if (mockRdpConnected) {
          sock.write(JSON.stringify({ id: Number(id), ok: false, code: 'rdp_connected', error: 'RDP connected' }) + '\n');
        } else if (op === 'capture') {
          sock.write(JSON.stringify({
            id: Number(id), ok: true, viaService: true, desktop: 'Winlogon',
            width: 960, height: 540, srcX: 0, srcY: 0, srcWidth: 1920, srcHeight: 1080,
            monitor: 'primary', format: 'jpeg', mime: 'image/jpeg',
            bytes: fakeJpeg.length, captureMs: 12, ts: Date.now(),
            dataBase64: fakeJpeg.toString('base64')
          }) + '\n');
        } else if (op === 'input') {
          mockInputCalls.push(parts.slice(2).join(':'));
          sock.write(JSON.stringify({ id: Number(id), ok: true, viaService: true, desktop: 'Winlogon' }) + '\n');
        } else if (op === 'sas') {
          mockSasCalls++;
          sock.write(JSON.stringify({ id: Number(id), ok: true }) + '\n');
        } else {
          sock.write(JSON.stringify({ id: Number(id), ok: false, code: 'bad_op', error: 'unknown' }) + '\n');
        }
      }
    });
  });
  await new Promise((resolve) => pipeServer.listen(mockPipePath, resolve));
  const PORT_SVC = 4343;
  const PORT_SVC_NOAUTH = 4344;
  const BASE_SVC = `http://127.0.0.1:${PORT_SVC}`;
  const BASE_SVC_NOAUTH = `http://127.0.0.1:${PORT_SVC_NOAUTH}`;
  const dbSvc = path.join(tmp, 'svc.db');
  const dbSvcNoAuth = path.join(tmp, 'svc-noauth.db');
  try {
    startServer(PORT_SVC, dbSvc, {
      AUTH_DISABLED: '0',
      RISRIGPT_REMOTE_SIMULATE_LOCKED: '1',
      RISRIGPT_REMOTE_PIPE: mockPipePath
    });
    startServer(PORT_SVC_NOAUTH, dbSvcNoAuth, {
      AUTH_DISABLED: '1',
      RISRIGPT_REMOTE_SIMULATE_LOCKED: '1',
      RISRIGPT_REMOTE_PIPE: mockPipePath
    });
    const [upSvc, upSvcNoAuth] = await Promise.all([waitForHealth(BASE_SVC), waitForHealth(BASE_SVC_NOAUTH)]);
    check('service test servers started', upSvc && upSvcNoAuth);

    const regSvc = await req(BASE_SVC, '/auth/register', { method: 'POST', body: { username: 'svcadmin', password: 'password123' } });
    const svcCookie = cookieFromRes(regSvc);
    check('service test admin registered', regSvc.status === 200 || regSvc.status === 201);

    if (!IS_WINDOWS) {
      skip('Windows Service lock-screen pipe checks', 'not running on Windows');
    } else {
      // A. RDP NOT connected -> lock-screen remote desktop via service is ALLOWED
      mockRdpConnected = false;
      const stSvc = await (await req(BASE_SVC, '/remote/status?fresh=1', { cookie: svcCookie })).json();
      check('service status reports lockScreenAccess=true when !rdpConnected', stSvc.locked === true && stSvc.lockScreenAccess === true && stSvc.sasAvailable === true && stSvc.service?.running === true, JSON.stringify(stSvc.service));

      const svcFrame = await req(BASE_SVC, '/remote/frame?maxWidth=960', { cookie: svcCookie });
      const svcFrameBuf = Buffer.from(await svcFrame.arrayBuffer());
      check('service lock-screen GET /remote/frame -> 200 with X-RD-Via-Service: 1', svcFrame.status === 200 && svcFrame.headers.get('x-rd-via-service') === '1' && svcFrameBuf[0] === 0xff && svcFrameBuf[1] === 0xd8);

      const svcStream = await req(BASE_SVC, '/remote/stream', { cookie: svcCookie });
      const svcStreamJson = await svcStream.json();
      check('service lock-screen GET /remote/stream -> 503 stream_unavailable (polling fallback)', svcStream.status === 503 && svcStreamJson.code === 'stream_unavailable');

      const svcWin = await (await req(BASE_SVC, '/remote/windows', { cookie: svcCookie })).json();
      check('service lock-screen GET /remote/windows -> lockScreen=true', svcWin.lockScreen === true && Array.isArray(svcWin.windows) && svcWin.windows.length === 0);

      const svcInp = await req(BASE_SVC, '/remote/input', { method: 'POST', cookie: svcCookie, body: { action: 'click', x: 500, y: 400, button: 'left' } });
      check('service lock-screen POST /remote/input -> 200', svcInp.status === 200 && mockInputCalls.length === 1);

      const svcSas = await req(BASE_SVC, '/remote/sas', { method: 'POST', cookie: svcCookie });
      check('service lock-screen POST /remote/sas -> 200', svcSas.status === 200 && mockSasCalls === 1);

      // B. AUTH_DISABLED=1 -> strictly REFUSE lock-screen service access
      const naSt = await (await req(BASE_SVC_NOAUTH, '/remote/status?fresh=1')).json();
      check('AUTH_DISABLED=1 refuses lockScreenAccess', naSt.lockScreenAccess === false && naSt.service?.lockScreenAvailable === false);
      const naFrame = await req(BASE_SVC_NOAUTH, '/remote/frame');
      check('AUTH_DISABLED=1 lock-screen GET /remote/frame -> 423', naFrame.status === 423);
      const naSas = await req(BASE_SVC_NOAUTH, '/remote/sas', { method: 'POST' });
      check('AUTH_DISABLED=1 POST /remote/sas -> 403 auth_required', naSas.status === 403);

      // C. RDP CONNECTED -> strictly REFUSE lock-screen remote desktop via service!
      mockRdpConnected = true;
      const stRdp = await (await req(BASE_SVC, '/remote/status?fresh=1', { cookie: svcCookie })).json();
      check('rdpConnected=true sets lockScreenAccess=false', stRdp.lockScreenAccess === false && stRdp.service?.rdpConnected === true);
      const rdpFrame = await req(BASE_SVC, '/remote/frame', { cookie: svcCookie });
      const rdpFrameJson = await rdpFrame.json();
      check('rdpConnected=true GET /remote/frame -> 423 rdp_connected', rdpFrame.status === 423 && rdpFrameJson.code === 'rdp_connected', `${rdpFrame.status} ${rdpFrameJson.code}`);
      const rdpInp = await req(BASE_SVC, '/remote/input', { method: 'POST', cookie: svcCookie, body: { action: 'combo', combo: 'esc' } });
      check('rdpConnected=true POST /remote/input -> 423 rdp_connected', rdpInp.status === 423);
      const rdpSas = await req(BASE_SVC, '/remote/sas', { method: 'POST', cookie: svcCookie });
      check('rdpConnected=true POST /remote/sas -> 423 rdp_connected', rdpSas.status === 423);
    }
  } finally {
    try { pipeServer.close(); } catch {}
  }
} finally {
  for (const c of children) {
    try { c.kill(); } catch {}
  }
  await new Promise((r) => setTimeout(r, 300));
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
}

console.log(`\nRemote desktop suite: ${passed} passed, ${failed} failed, ${skipped} skipped`);
if (failed > 0) process.exit(1);
