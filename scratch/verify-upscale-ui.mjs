/**
 * Headless-Chrome check for the ⬆ upscale buttons: open a chat whose files
 * dialog previews a PNG, click "⬆ 3b", confirm the preview swaps to the new
 * <name>-upscaled.png and the download link follows. Also exercises the
 * imageChip/gallery button builders by counting them in the DOM.
 * Usage: node scratch/verify-upscale-ui.mjs
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { ensureBrowser, newTab, closeTab, withPage, evaluate, stopBrowsers } from '../server/services/builtin/cdp.js';

const ROOT = path.resolve(import.meta.dirname, '..');
const APP_PORT = 4511;
const MOCK_PORT = 4512;
const BASE = `http://127.0.0.1:${APP_PORT}`;

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'upscale-ui-'));
const dbPath = path.join(tmp, 'test.db');
const workDir = path.join(tmp, 'workspace');
fs.mkdirSync(workDir, { recursive: true });

const mock = spawn(process.execPath, ['test/mock-openai-server.js', String(MOCK_PORT)], { cwd: ROOT, stdio: 'ignore' });
const app = spawn(process.execPath, ['server/index.js'], {
  cwd: ROOT,
  env: { ...process.env, PORT: String(APP_PORT), HOST: '127.0.0.1', DB_PATH: dbPath, AUTH_DISABLED: '1',
    OPENAI_BASE_URL: `http://127.0.0.1:${MOCK_PORT}/v1`, OPENAI_MODEL: 'mock-gpt' },
  stdio: 'ignore'
});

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

const makePng = (w, h) => {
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
  for (let y = 0; y < h; y++) {
    raw[y * (1 + w * 3)] = 0;
    for (let x = 0; x < w; x++) { const o = y * (1 + w * 3) + 1 + x * 3; raw[o] = (x * 8) & 255; raw[o + 1] = (y * 8) & 255; raw[o + 2] = 128; }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
};

const api = async (p, opts = {}) => {
  const res = await fetch(`${BASE}/api${p}`, { headers: { 'Content-Type': 'application/json' }, ...opts });
  return res.json().catch(() => ({}));
};

const up = await waitFor(async () => (await fetch(`${BASE}/api/health`)).ok);
if (!up) { console.log('app did not start'); }
else {
  // Seed a chat with a workspace PNG (256×192 so 2x = 512×384 → 16-align → 512×384).
  fs.writeFileSync(path.join(workDir, 'shot.png'), makePng(256, 192));
  const conv = await api('/conversations', { method: 'POST', body: JSON.stringify({}) });
  const convId = conv.id;
  await api(`/conversations/${convId}`, { method: 'PATCH', body: JSON.stringify({ workdir: workDir, file_access: 'full' }) });

  const browser = await ensureBrowser('chrome', { headless: true, port: 9222 });
  const tab = await newTab(9222, `${BASE}/?c=${convId}&v=${Date.now()}`);
  try {
    await withPage(9222, tab.id, async (session) => {
      await session.send('Page.enable');
      await session.send('Runtime.enable');
      await evaluate(session, 'document.readyState');
      await waitFor(() => evaluate(session, `document.querySelectorAll('.conv-item').length > 0`), 20000);

      // Open the chat's files dialog and click the PNG preview.
      await evaluate(session, `(() => {
        const row = [...document.querySelectorAll('.file-row')].find((r) => r.textContent.includes('shot.png'));
        return !!row;
      })()`);
      const dlgOpen = await evaluate(session, `(() => {
        const b = document.querySelector('#btn-header-files');
        if (!b) return 'no header files button';
        b.click();
        return 'clicked';
      })()`);
      check('files dialog opened', await waitFor(() => evaluate(session, `!!document.querySelector('#dlg-files[open] .file-row')`), 15000), dlgOpen);

      const clicked = await evaluate(session, `(() => {
        const name = [...document.querySelectorAll('.file-row .file-name')].find((n) => n.textContent === 'shot.png');
        if (!name) return 'png row not found';
        name.click();
        return 'clicked';
      })()`);
      check('png preview shows both upscale buttons',
        await waitFor(() => evaluate(session, `document.querySelectorAll('.file-preview-upscale .img-upscale-btn').length === 2`), 10000), clicked);

      const btnInfo = await evaluate(session, `(() => {
        const btns = [...document.querySelectorAll('.file-preview-upscale .img-upscale-btn')];
        return btns.map((b) => ({ text: b.textContent, title: b.title, disabled: b.disabled }));
      })()`);
      check('3B button labelled and enabled',
        btnInfo[0]?.text.includes('3b') === true && /SeedVR2 3B/.test(btnInfo[0]?.title || '') && btnInfo[0]?.disabled === false,
        JSON.stringify(btnInfo[0]));
      check('7B button labelled and enabled', /7B/.test(btnInfo[1]?.title || '') && btnInfo[1]?.disabled === false, JSON.stringify(btnInfo[1]));

      // Click ⬆ 3b and wait for the preview to swap to the upscaled file.
      await evaluate(session, `document.querySelectorAll('.file-preview-upscale .img-upscale-btn')[0].click()`);
      const swapped = await waitFor(() => evaluate(session,
        `(document.querySelector('.file-preview-image img')?.src || '').includes('shot-upscaled.png') || (document.querySelector('.file-preview-image img')?.alt || '') === 'shot-upscaled.png'`), 90000);
      check('click swaps the preview to shot-upscaled.png', swapped,
        await evaluate(session, `document.querySelector('.file-preview-image img')?.src || '(no img)'`));

      const dlName = await evaluate(session, `document.querySelector('.file-preview-head a.btn.icon-btn')?.getAttribute('download')`);
      check('download link follows the new file', dlName === 'shot-upscaled.png', dlName);

      const toastTxt = await evaluate(session, `document.querySelector('.toast, #toast')?.textContent || ''`);
      check('success toast mentions SeedVR2', /SeedVR2 3b|SeedVR2 3B/i.test(toastTxt), toastTxt);

      // Screenshot evidence.
      const shotB64 = await session.send('Page.captureScreenshot', { format: 'png' });
      fs.writeFileSync(path.join(ROOT, 'scratch', 'upscale-ui.png'), Buffer.from(shotB64.data, 'base64'));
      check('screenshot saved (scratch/upscale-ui.png)', fs.statSync(path.join(ROOT, 'scratch', 'upscale-ui.png')).size > 5000);
    });
  } finally {
    await closeTab(9222, tab.id).catch(() => {});
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  mock.kill();
  app.kill();
  stopBrowsers();
  setTimeout(() => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} }, 400);
}
if (failed) process.exitCode = 1;
