/**
 * Regression checks for Chrome signed-in profile attach (`chrome://inspect/#remote-debugging`):
 *   1. Stale `DevToolsActivePort` (port closed) is detected accurately and fails fast.
 *   2. WebSocket-only server (HTTP `/json/version` -> 404, matching Chrome 144+/159)
 *      blocks accidental private-Chrome port collisions with a fast, actionable error.
 *   3. Passing `port: <attachedPort>` or default `port: 9222` to `open`, `navigate`,
 *      `evaluate_js`, etc. while attached stays on the attached WebSocket session
 *      instead of hitting HTTP `/json/version` and detaching or timing out.
 *   4. Default tab selection skips `chrome://` tabs in favor of normal pages.
 *   5. Rejected WebSocket handshakes report closure/code details cleanly.
 *
 * Run with: node test/chrome-profile-attach.mjs
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'chrome-attach-check-'));
process.env.RISPRIGPT_CHROME_USER_DATA_DIR = tmp;

const { browserTools } = await import('../server/services/builtin/browserServer.js');
const { detachBrowser, ensureBrowser, getAttachedInfo, withPage } = await import('../server/services/builtin/cdp.js');

const tools = Object.fromEntries(browserTools('chrome').map((t) => [t.name, t]));

let passed = 0;
let failed = 0;
function check(label, ok, extra = '') {
  if (ok) {
    passed++;
    console.log(`  \u2713 ${label}`);
  } else {
    failed++;
    console.log(`  \u2717 ${label}${extra ? `\n      ${String(extra)}` : ''}`);
  }
}

/** Tiny RFC 6455 WebSocket-only mock mimicking Chrome 144+/159 `chrome://inspect/#remote-debugging`. */
function startWsOnlyChromeMock(wsPath) {
  const calls = [];
  const server = http.createServer((req, res) => {
    // Real Chrome 144+ `chrome://inspect/#remote-debugging` returns 404 on HTTP `/json/*`.
    calls.push({ kind: 'http', url: req.url });
    res.writeHead(404, { 'Content-Type': 'text/html' });
    res.end();
  });

  const encodeTextFrame = (str) => {
    const payload = Buffer.from(str, 'utf8');
    const len = payload.length;
    let header;
    if (len < 126) {
      header = Buffer.from([0x81, len]);
    } else if (len < 65536) {
      header = Buffer.alloc(4);
      header[0] = 0x81;
      header[1] = 126;
      header.writeUInt16BE(len, 2);
    } else {
      header = Buffer.alloc(10);
      header[0] = 0x81;
      header[1] = 127;
      header.writeBigUInt64BE(BigInt(len), 2);
    }
    return Buffer.concat([header, payload]);
  };

  server.on('upgrade', (req, socket) => {
    calls.push({ kind: 'ws', url: req.url });
    if (req.url !== wsPath) {
      socket.write('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n');
      socket.destroy();
      return;
    }
    const key = req.headers['sec-websocket-key'];
    const accept = crypto
      .createHash('sha1')
      .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
    );

    let buf = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length >= 2) {
        const opcode = buf[0] & 0x0f;
        const masked = (buf[1] & 0x80) !== 0;
        let len = buf[1] & 0x7f;
        let offset = 2;
        if (len === 126) {
          if (buf.length < 4) return;
          len = buf.readUInt16BE(2);
          offset = 4;
        } else if (len === 127) {
          if (buf.length < 10) return;
          len = Number(buf.readBigUInt64BE(2));
          offset = 10;
        }
        const maskLen = masked ? 4 : 0;
        if (buf.length < offset + maskLen + len) return;
        const mask = masked ? buf.subarray(offset, offset + 4) : null;
        offset += maskLen;
        const data = Buffer.from(buf.subarray(offset, offset + len));
        buf = buf.subarray(offset + len);
        if (masked) {
          for (let i = 0; i < data.length; i++) data[i] ^= mask[i % 4];
        }
        if (opcode === 8) {
          socket.end();
          return;
        }
        if (opcode !== 1) continue;
        const msg = JSON.parse(data.toString('utf8'));
        calls.push({ kind: 'cdp', method: msg.method, params: msg.params, sessionId: msg.sessionId });
        let result = {};
        if (msg.method === 'Browser.getVersion') {
          result = { product: 'Chrome/159.0.0.0' };
        } else if (msg.method === 'Target.getTargets') {
          result = {
            targetInfos: [
              { targetId: 'tab-inspect', type: 'page', title: 'Inspect', url: 'chrome://inspect/#remote-debugging' },
              { targetId: 'tab-yt', type: 'page', title: 'YouTube Studio', url: 'https://studio.youtube.com/channel/abc' }
            ]
          };
        } else if (msg.method === 'Target.attachToTarget') {
          result = { sessionId: `sess-${msg.params.targetId}` };
        } else if (msg.method === 'Target.createTarget') {
          result = { targetId: 'tab-new' };
        } else if (msg.method === 'Page.navigate') {
          result = { frameId: 'f1' };
        } else if (msg.method === 'Runtime.evaluate') {
          if (msg.params?.expression === 'document.readyState') result = { result: { value: 'complete' } };
          else if (msg.params?.expression?.includes('document.title')) {
            result = { result: { value: { title: 'YouTube Studio Upload', url: 'https://studio.youtube.com/upload' } } };
          } else {
            result = { result: { value: { ok: true, session: msg.sessionId } } };
          }
        }
        const reply = { id: msg.id, ...(msg.sessionId ? { sessionId: msg.sessionId } : {}), result };
        socket.write(encodeTextFrame(JSON.stringify(reply)));
      }
    });
  });

  return { server, calls };
}

async function main() {
  // Seed fake Local State with one signed-in profile.
  fs.mkdirSync(path.join(tmp, 'Default'), { recursive: true });
  fs.writeFileSync(
    path.join(tmp, 'Local State'),
    JSON.stringify({
      profile: {
        last_used: 'Default',
        info_cache: { Default: { name: 'Main User', gaia_id: '123', active_time: 100 } }
      }
    })
  );

  // Pick a guaranteed unused loopback port.
  const probe = http.createServer();
  await new Promise((r) => probe.listen(0, '127.0.0.1', r));
  const deadPort = probe.address().port;
  await new Promise((r) => probe.close(r));

  console.log('\n== Stale DevToolsActivePort ==');
  const activeFile = path.join(tmp, 'DevToolsActivePort');
  fs.writeFileSync(activeFile, `${deadPort}\n/devtools/browser/stale-uuid\n`);

  const staleProfiles = await tools.list_profiles.handler({});
  check('list_profiles flags stale DevToolsActivePort instead of saying enabled', /stale|nothing is listening/i.test(staleProfiles), staleProfiles);

  const stalePages = await tools.list_pages.handler({});
  check('list_pages flags stale DevToolsActivePort', /stale|nothing is listening/i.test(stalePages), stalePages);

  const t0 = Date.now();
  let staleErr = '';
  try { await tools.open.handler({ attach: true }); } catch (e) { staleErr = e.message; }
  check('open({ attach: true }) fails fast on stale port with Chrome 136+ guidance', Date.now() - t0 < 2000 && /stale|nothing is listening/i.test(staleErr) && /--remote-debugging-port/i.test(staleErr), staleErr);

  console.log('\n== WebSocket-only Chrome 144+/159 mock ==');
  const wsPath = '/devtools/browser/live-uuid-123';
  const { server, calls } = startWsOnlyChromeMock(wsPath);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const wsPort = server.address().port;

  // Test rejected WS handshake (wrong UUID)
  fs.writeFileSync(activeFile, `${wsPort}\n/devtools/browser/wrong-uuid\n`);
  let rejectErr = '';
  try { await tools.open.handler({ attach: true }); } catch (e) { rejectErr = e.message; }
  check('rejected WebSocket handshake reports closure/reason details', /closed|refused|handshake/i.test(rejectErr) && /DevToolsActivePort/i.test(rejectErr), rejectErr);

  // Switch to valid UUID
  fs.writeFileSync(activeFile, `${wsPort}\n${wsPath}\n`);

  const liveProfiles = await tools.list_profiles.handler({});
  check('list_profiles reports listening DevToolsActivePort', /enabled and listening/i.test(liveProfiles), liveProfiles);

  // Calling ensureBrowser without attach:true on wsPort should fail fast (not spawn Chrome / wait 20s)
  const tCol = Date.now();
  let colErr = '';
  try { await ensureBrowser('chrome', { port: wsPort }); } catch (e) { colErr = e.message; }
  check('ensureBrowser detects occupied WebSocket-only port immediately', Date.now() - tCol < 2000 && /WebSocket-only/i.test(colErr) && /attach:\s*true/i.test(colErr), colErr);

  // Attach cleanly
  const attachedText = await tools.open.handler({ attach: true });
  check('open({ attach: true }) connects over WebSocket-only endpoint', /attached to your running signed-in session/i.test(attachedText) && /Omit "port"/i.test(attachedText), attachedText);

  calls.length = 0;

  // Critical regression: passing port: wsPort or default port: 9222 must stay on attached session!
  const evalWithWsPort = await tools.evaluate_js.handler({ expression: '1+1', page_id: 'tab-yt', port: wsPort });
  check('evaluate_js with port:<wsPort> stays on attached session', /"ok": true/.test(evalWithWsPort) && !calls.some((c) => c.kind === 'http'), `${evalWithWsPort} calls=${JSON.stringify(calls.filter((c) => c.kind === 'http'))}`);

  const navWithDefaultPort = await tools.navigate.handler({ url: 'https://studio.youtube.com/upload', page_id: 'tab-yt', port: 9222 });
  check('navigate with default port:9222 stays on attached session', /YouTube Studio Upload/.test(navWithDefaultPort) && !calls.some((c) => c.kind === 'http'), navWithDefaultPort);

  const openWithDefaultPort = await tools.open.handler({ url: 'https://example.com', port: 9222 });
  check('open({ port: 9222 }) while attached does NOT detach', /already attached/i.test(openWithDefaultPort) && !!getAttachedInfo('chrome'), openWithDefaultPort);

  // Default tab selection must skip chrome://inspect/#remote-debugging and pick YouTube Studio
  const picked = await withPage({ mode: 'attached', kind: 'chrome', port: wsPort }, undefined, async (_s, pageTarget) => pageTarget.id);
  check('withPage default tab skips chrome:// and selects normal page', picked === 'tab-yt', String(picked));

  detachBrowser('chrome');
  check('detachBrowser clears attached state', getAttachedInfo('chrome') === null);

  await new Promise((r) => server.close(r));
}

main()
  .catch((e) => {
    failed++;
    console.error(e);
  })
  .finally(() => {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
    console.log(`\n${failed === 0 ? '\u2713' : '\u2717'} ${passed} passed, ${failed} failed`);
    process.exit(failed === 0 ? 0 : 1);
  });
