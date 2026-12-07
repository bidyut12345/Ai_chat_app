/**
 * Live check for the SeedVR2 upscaler endpoint: POST /api/conversations/:id/fs/upscale
 * against a real gufo run (3B checkpoint, small source PNG) and verify the 2x PNG
 * lands beside the source with the right dimensions.
 * Usage: node scratch/verify-upscale.mjs
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

const ROOT = path.resolve(import.meta.dirname, '..');
const APP_PORT = 4411;
const MOCK_PORT = 4412;
const BASE = `http://127.0.0.1:${APP_PORT}`;

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'upscale-check-'));
const dbPath = path.join(tmp, 'test.db');
const workDir = path.join(tmp, 'workspace');
fs.mkdirSync(workDir, { recursive: true });

const children = [];
function start(name, args, env = {}) {
  const child = spawn(process.execPath, args, {
    cwd: ROOT,
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  children.push(child);
  return child;
}
start('mock', ['test/mock-openai-server.js', String(MOCK_PORT)]);
start('app', ['server/index.js'], {
  PORT: String(APP_PORT),
  DB_PATH: dbPath,
  AUTH_DISABLED: '1',
  OPENAI_BASE_URL: `http://127.0.0.1:${MOCK_PORT}/v1`,
  OPENAI_MODEL: 'mock-gpt'
});

let passed = 0;
let failed = 0;
function check(label, ok, extra = '') {
  if (ok) {
    passed++;
    console.log(`  ✓ ${label}`);
  } else {
    failed++;
    console.log(`  ✗ ${label}${extra ? `\n      ${String(extra).split('\n').join('\n      ')}` : ''}`);
  }
}
async function waitFor(fn, ms = 15000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    try { if (await fn()) return true; } catch {}
    await new Promise((r) => setTimeout(r, 200));
  }
  return false;
}
const api = async (p, opts = {}) => {
  const res = await fetch(`${BASE}/api${p}`, { headers: { 'Content-Type': 'application/json' }, ...opts });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch {}
  return { status: res.status, data };
};

/** Minimal valid 8-bit RGB PNG of w×h filled with a gradient. */
function makePng(w, h) {
  const crc32 = (buf) => {
    let c, table = [];
    for (let n = 0; n < 256; n++) { c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; table[n] = c >>> 0; }
    let crc = 0xffffffff;
    for (const b of buf) crc = table[(crc ^ b) & 0xff] ^ (crc >>> 8);
    return (crc ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type, 'ascii'), Buffer.from(data)]);
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    return Buffer.concat([len, body, (() => { const b = Buffer.alloc(4); b.writeUInt32BE(crc32(body)); return b; })()]);
  };
  const raw = Buffer.alloc(h * (1 + w * 3));
  for (let y = 0; y < h; y++) {
    raw[y * (1 + w * 3)] = 0; // filter: none
    for (let x = 0; x < w; x++) {
      const o = y * (1 + w * 3) + 1 + x * 3;
      raw[o] = (x * 8) & 255; raw[o + 1] = (y * 8) & 255; raw[o + 2] = 128;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = 2; // bit depth 8, color type RGB
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0))
  ]);
}

async function section(name, fn) {
  console.log(`\n[${name}]`);
  try {
    await fn();
  } catch (e) {
    failed++;
    console.log(`  ✗ section threw: ${e.message}`);
  }
}

const up = await waitFor(async () => (await fetch(`${BASE}/api/health`)).ok);
if (!up) { console.log('app server did not start'); process.exitCode = 1; }
else {
  let convId = null;
  await section('boot + wiring', async () => {
    const c = await api('/conversations', { method: 'POST', body: JSON.stringify({}) });
    check('conversation created', !!c.data?.id, JSON.stringify(c.data).slice(0, 200));
    convId = c.data.id;
    fs.writeFileSync(path.join(workDir, 'test.png'), makePng(53, 41));
    check('source PNG written (53×41)', fs.statSync(path.join(workDir, 'test.png')).size > 0);
    // The upscaler must NOT be an advertised MCP tool (buttons only).
    const mcp = await api('/mcp');
    const srv = (mcp.data?.data || mcp.data || []).find((s) => s.name === 'qwen_image');
    const names = (srv?.tools || []).map((t) => t.name).sort().join(',');
    check('qwen_image still advertises only generate_image + edit_image', names === 'edit_image,generate_image', names);
  });

  await section('upscale (full access)', async () => {
    await api(`/conversations/${convId}`, { method: 'PATCH', body: JSON.stringify({ file_access: 'full' }) });
    const t0 = Date.now();
    const r = await api(`/conversations/${convId}/fs/upscale`, { method: 'POST', body: JSON.stringify({ path: path.join(workDir, 'test.png'), model: '3b' }) });
    const secs = Math.round((Date.now() - t0) / 1000);
    check(`200 OK (${secs}s)`, r.status === 200, JSON.stringify(r.data).slice(0, 300));
    check('output is <name>-upscaled.png beside the source', r.data?.name === 'test-upscaled.png' && path.dirname(r.data.path) === workDir, JSON.stringify(r.data));
    // 53×41 → ×2 → 106×82 → 16-align → 112×96
    check('dimensions 16-aligned 2x (112×96)', r.data?.width === 112 && r.data?.height === 96, JSON.stringify(r.data));
    check('file on disk is a valid PNG', fs.existsSync(r.data.path) && fs.readFileSync(r.data.path).subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47])) && r.data.size > 1000, `size=${r.data?.size}`);
    console.log(`  (saved ${r.data?.size} bytes in ${secs}s)`);
    fs.writeFileSync(path.join(tmp, 'upscaled-path'), r.data.path);
  });

  await section('upscale 7b', async () => {
    const t0 = Date.now();
    const r = await api(`/conversations/${convId}/fs/upscale`, { method: 'POST', body: JSON.stringify({ path: path.join(workDir, 'test.png'), model: '7b' }) });
    const secs = Math.round((Date.now() - t0) / 1000);
    check(`7B 200 OK (${secs}s)`, r.status === 200, JSON.stringify(r.data).slice(0, 300));
    check('7B output is a fresh <name>-upscaled-*.png', /^test-upscaled(-\d[^.]*)?\.png$/.test(r.data?.name || '') && fs.existsSync(r.data.path), r.data?.name);
    console.log(`  (saved ${r.data?.size} bytes in ${secs}s)`);
  });

  await section('error paths', async () => {
    const missing = await api(`/conversations/${convId}/fs/upscale`, { method: 'POST', body: JSON.stringify({ path: path.join(workDir, 'nope.png'), model: '3b' }) });
    check('missing source → 403 (PolicyError, same as other files routes)', missing.status === 403, JSON.stringify(missing.data));
    const junk = await api(`/conversations/${convId}/fs/upscale`, { method: 'POST', body: JSON.stringify({ path: path.join(workDir, 'test.png'), model: 'zzz' }) });
    check('unknown model falls back to 3b (200)', junk.status === 200, `status=${junk.status} ${JSON.stringify(junk.data).slice(0, 160)}`);
  });
}

for (const c of children) { try { c.kill(); } catch {} }
setTimeout(() => {
  try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 }); } catch {}
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exitCode = failed ? 1 : 0;
}, 500);
