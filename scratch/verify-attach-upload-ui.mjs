/**
 * Headless-Chrome check for the attachment changes: every attachment (images
 * included) must be saved into the chat's working folder on send, URL images
 * must be downloaded and saved too, and the sent content must tell the model
 * where things landed (images marked as passable to edit_image).
 * Usage: node scratch/verify-attach-upload-ui.mjs
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import http from 'node:http';
import { ensureBrowser, newTab, closeTab, withPage, evaluate, stopBrowsers } from '../server/services/builtin/cdp.js';

const ROOT = path.resolve(import.meta.dirname, '..');
const APP_PORT = 4521;
const MOCK_PORT = 4522;
const IMG_PORT = 4523;
const BASE = `http://127.0.0.1:${APP_PORT}`;

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'attach-ui-'));
const dbPath = path.join(tmp, 'test.db');
const workDir = path.join(tmp, 'workspace');
fs.mkdirSync(workDir, { recursive: true });

/* ── tiny png builder ── */
const makePng = (w, h, rgb) => {
  const crc32 = (buf) => {
    const table = [];
    for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; table[n] = c >>> 0; }
    let crc = 0xffffffff;
    for (const b of buf) crc = table[(crc ^ b) & 0xff] ^ (crc >>> 8);
    return (crc ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type, 'ascii'), Buffer.from(data)]);
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body));
    return Buffer.concat([len, body, crc]);
  };
  const raw = Buffer.alloc(h * (1 + w * 3));
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const o = y * (1 + w * 3) + 1 + x * 3;
    raw[o] = rgb[0]; raw[o + 1] = rgb[1]; raw[o + 2] = rgb[2];
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
};
const pngB64 = makePng(64, 48, [255, 0, 0]).toString('base64');

/* ── image-URL server (CORS so the page can fetch it) ── */
const imgSrv = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'image/png', 'Access-Control-Allow-Origin': '*' });
  res.end(makePng(64, 48, [0, 0, 255]));
});
await new Promise((r) => imgSrv.listen(IMG_PORT, '127.0.0.1', r));

const mock = spawn(process.execPath, ['test/mock-openai-server.js'], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, MOCK_PORT: String(MOCK_PORT) } });
const mockErr = [];
mock.stdout.on('data', () => {});
mock.stderr.on('data', (d) => mockErr.push(String(d)));
mock.on('exit', (code, sig) => { mockErr.push(`[mock exited code=${code} sig=${sig}]`); });
const app = spawn(process.execPath, ['server/index.js'], {
  cwd: ROOT,
  env: { ...process.env, PORT: String(APP_PORT), HOST: '127.0.0.1', DB_PATH: dbPath, AUTH_DISABLED: '1',
    OPENAI_BASE_URL: `http://127.0.0.1:${MOCK_PORT}/v1`, OPENAI_MODEL: 'mock-gpt' },
  stdio: ['ignore', 'ignore', 'pipe']
});
const appErr = [];
app.stderr.on('data', (d) => appErr.push(String(d)));
app.on('exit', (code, sig) => { appErr.push(`[app exited code=${code} sig=${sig}]`); });

let passed = 0, failed = 0;
const check = (label, ok, extra = '') => {
  if (ok) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.log(`  ✗ ${label}${extra ? `\n      ${String(extra).split('\n').join('\n      ')}` : ''}`); }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waitFor = async (fn, ms = 60000) => {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) { try { if (await fn()) return true; } catch {} await sleep(300); }
  return false;
};

const api = async (p, opts = {}) => {
  const res = await fetch(`${BASE}/api${p}`, { headers: { 'Content-Type': 'application/json' }, ...opts });
  return res.json().catch(() => ({}));
};

const up = await waitFor(async () => (await fetch(`${BASE}/api/health`)).ok);
if (!up) console.log('  ✗ app did not start');
else {
  const mockUp = await waitFor(async () => {
    try { return (await fetch(`http://127.0.0.1:${MOCK_PORT}/v1/models`)).ok; } catch { return false; }
  }, 15000);
  if (!mockUp) {
    console.log('  ✗ mock upstream never became reachable');
    console.log('    mock stderr:', mockErr.join('\n    ').slice(0, 600));
    console.log('    app stderr:', appErr.join('\n    ').slice(0, 600));
  }
  const conv = await api('/conversations', { method: 'POST', body: JSON.stringify({}) });
  const convId = conv.id;
  await api(`/conversations/${convId}`, { method: 'PATCH', body: JSON.stringify({ workdir: workDir }) });

  const browser = await ensureBrowser('chrome', { headless: true, port: 9222 });
  const tab = await newTab(9222, `${BASE}/?c=${convId}&v=${Date.now()}`);
  try {
    await withPage(9222, tab.id, async (session) => {
      await session.send('Page.enable');
      await session.send('Runtime.enable');
      await evaluate(session, 'document.readyState');
      await waitFor(() => evaluate(session, `document.querySelectorAll('.conv-item').length > 0`), 20000);

      // 1. Attach a local image File through the real addFiles() path.
      const pushed = await evaluate(session, `(async () => {
        const blob = await (await fetch('data:image/png;base64,${pngB64}')).blob();
        await addFiles([new File([blob], 'attached.png', { type: 'image/png' })]);
        return state.attachments.map((a) => a.name + ':' + a.kind);
      })()`);
      check('image appears as an attachment chip', JSON.stringify(pushed) === '["attached.png:image"]', JSON.stringify(pushed));
      check('chip rendered', await waitFor(() => evaluate(session, `!!document.querySelector('.att .att-name')`), 8000));

      // 2. Send; the image must land on disk AND be labelled edit_image-ready.
      await evaluate(session, `(() => { $('#input').value = 'edit this image for me'; return 'typed'; })()`);
      await evaluate(session, `(() => { sendMessage(); return 'sent'; })()`);
      const sent = await waitFor(() => evaluate(session,
        `[...document.querySelectorAll('.msg-body .msg-content, .msg .content')].some((n) => /attached 1 file\\(s\\), saved here/.test(n.textContent))`), 20000);
      check('sent content mentions the saved file', sent, await evaluate(session, `document.querySelector('#messages')?.textContent.slice(0, 400)`));
      const labelled = await evaluate(session,
        `(() => { const t = document.querySelector('#messages')?.textContent || ''; return /attached\\.png[^\\n]*image — passable to edit_image/.test(t.replace(/\\u00a0/g, ' ')); })()`);
      check('image path is labelled passable to edit_image', labelled);
      await waitFor(() => evaluate(session, `!!document.querySelector('.msg .file-chip, .msg-code')`), 1); // let the render settle
      const diskPath = path.join(workDir, 'attached.png');
      check('image saved into the chat folder', await waitFor(() => true) && new Promise((r) => {
        const t0 = Date.now();
        const iv = setInterval(() => {
          if (fs.existsSync(diskPath)) { clearInterval(iv); r(fs.statSync(diskPath).size > 0); }
          else if (Date.now() - t0 > 15000) { clearInterval(iv); r(false); }
        }, 250);
      }));

      // 3. URL attachment: same pipeline, image downloaded in the browser.
      //    (The first run streams; wait until it ends or sendMessage queues.)
      const gated = await waitFor(() => evaluate(session, `state && state.streaming === false`), 30000);
      if (!gated) {
        const snap = await evaluate(session, `JSON.stringify({
          streaming: state.streaming,
          hasRun: !!run,
          esOpen: run ? !!run.es : null,
          lastEventId: run ? run.lastEventId : null,
          live: run ? run.live.textContent : null,
          assistants: document.querySelectorAll('.msg.assistant').length,
          toasts: [...document.querySelectorAll('.toast')].map((t) => t.textContent)
        })`);
        const srv = await fetch(`${BASE}/api/conversations/${convId}`).then((r) => r.json()).catch(() => ({}));
        check('first run reaches idle', false, `snapshot=${snap}\nserver messages=${(srv.messages || []).map((m) => m.role + ':' + String(m.content).slice(0, 30))}`);
      }
      const urlPushed = await evaluate(session, `(() => {
        $('#image-url-input').value = 'http://127.0.0.1:${IMG_PORT}/from-url.png';
        commitImageUrl();
        return state.attachments.map((a) => a.name);
      })()`);
      check('url image gets a real file name', JSON.stringify(urlPushed) === '["from-url.png"]', JSON.stringify(urlPushed));
      // Label check must happen while the chip still exists — sendMessage
      // clears state.attachments after the send completes.
      const lblOk = await evaluate(session, `(() => {
        return [...document.querySelectorAll('.att .att-size')].some((s) => s.textContent === 'image URL');
      })()`);
      check('url attachment chip labelled "image URL"', lblOk);
      await evaluate(session, `(() => { $('#input').value = 'save this one too'; return 'typed'; })()`);
      await evaluate(session, `(() => {
        window.__probe = { streaming: state.streaming, queued: state.messageQueue.length, atts: state.attachments.map((a) => a.name) };
        sendMessage();
        return 'fired';
      })()`);
      const urlDisk = path.join(workDir, 'from-url.png');
      const urlSaved = await new Promise((r) => {
        const t0 = Date.now();
        const iv = setInterval(() => {
          if (fs.existsSync(urlDisk)) { clearInterval(iv); r(fs.statSync(urlDisk).size > 0); }
          else if (Date.now() - t0 > 15000) { clearInterval(iv); r(false); }
        }, 250);
      });
      check('url image downloaded and saved', urlSaved, JSON.stringify(await evaluate(session, `window.__probe`)) + ' after: ' + JSON.stringify(await evaluate(session, `({ streaming: state.streaming, queued: state.messageQueue.length, atts: state.attachments.map((a) => a.name) })`)));

      // Debug: did uploadAttachments itself fail for the URL attachment?
      const probe = await evaluate(session, `(async () => {
        try {
          const entries = await uploadAttachments();
          return JSON.stringify(entries.map((e) => e.path + ' | ' + e.attachmentKind));
        } catch (e) { return 'threw: ' + e.message; }
      })()`);
      check('uploadAttachments succeeded on the url attachment', String(probe).startsWith('['), String(probe));
      const urlDisk2 = path.join(workDir, 'from-url.png');
      check('url image exists after direct upload', new Promise((r) => setTimeout(() => r(fs.existsSync(urlDisk2)), 500)) && fs.existsSync(urlDisk2));

      const shotB64 = await session.send('Page.captureScreenshot', { format: 'png' });
      fs.writeFileSync(path.join(ROOT, 'scratch', 'attach-upload-ui.png'), Buffer.from(shotB64.data, 'base64'));
      check('screenshot saved (scratch/attach-upload-ui.png)', fs.statSync(path.join(ROOT, 'scratch', 'attach-upload-ui.png')).size > 5000);
    });
  } finally {
    await closeTab(9222, tab.id).catch(() => {});
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  imgSrv.close();
  mock.kill();
  app.kill();
  stopBrowsers();
  setTimeout(() => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} }, 400);
}
if (failed) process.exitCode = 1;
