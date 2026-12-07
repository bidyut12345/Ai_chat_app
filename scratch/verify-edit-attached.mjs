/**
 * Live check for the attached-image fallback in edit_image:
 *  [1] no images + user message with a data: image_url  -> edits that image
 *  [2] no images + user message with an http(s) image_url -> edits it too
 *  [3] no images + no attachment anywhere                -> clear PolicyError
 *  [4] no turn context at all (headless handler call)    -> clear PolicyError, no crash
 * Run with: node scratch/verify-edit-attached.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

process.env.DB_PATH = path.join(os.tmpdir(), 'verify-edit-attached.db');
fs.rmSync(process.env.DB_PATH, { force: true });

const { db, initDb } = await import('../server/db.js');
initDb();
const { imageTools } = await import('../server/services/builtin/imageServer.js');
const { runWithPolicy } = await import('../server/services/builtin/policy.js');
const { runWithTurnContext } = await import('../server/services/chatService.js');

const workdir = path.join(os.homedir(), 'aitemp-verify-edit');
fs.rmSync(workdir, { recursive: true, force: true });
fs.mkdirSync(workdir, { recursive: true });

let pass = 0, fail = 0;
function check(name, ok, extra = '') {
  if (ok) { pass++; console.log(`  ok  ${name}`); }
  else { fail++; console.log(`  FAIL ${name} ${extra}`); }
}
async function section(label, fn) {
  console.log(`\n[${label}]`);
  try { await fn(); } catch (e) { fail++; console.log(`  FAIL section threw: ${e.message}`); }
}

const edit = imageTools.find((t) => t.name === 'edit_image');

// Seed one conversation + one user message carrying an image.
db.prepare("INSERT INTO users (username, password_hash, is_admin) VALUES ('vtest', 'x', 1)").run();
function convWithImage(imageUrl) {
  const c = db.prepare("INSERT INTO conversations (title, workdir, user_id) VALUES (?, ?, 1)").run('fallback test', workdir);
  const convId = Number(c.lastInsertRowid);
  if (imageUrl !== null) {
    db.prepare('INSERT INTO messages (conversation_id, role, content, image_url) VALUES (?, ?, ?, ?)')
      .run(convId, 'user', 'edit this', imageUrl);
  }
  return convId;
}

/** Solid 8x6 red PNG as a data: URL (built once, reused). */
function makeDataUrl() {
  // Minimal valid PNG: solid red 8x6 (gufo upscales it fine).
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(8, 0); ihdr.writeUInt32BE(6, 4);
  ihdr[8] = 8; ihdr[9] = 2; // 8-bit RGB
  ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0; // compression / filter / interlace
  function crc(buf) { // CRC-32 for chunks
    let c = ~0;
    for (const b of buf) { c ^= b; for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1)); }
    return (~c) >>> 0;
  }
  function chunk(type, data) {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const c = Buffer.alloc(4); c.writeUInt32BE(crc(body));
    return Buffer.concat([len, body, c]);
  }
  const row = Buffer.alloc(25); // filter byte + 8 px RGB, solid red
  for (let x = 0; x < 8; x++) row[1 + x * 3] = 0xff;
  const raw = Buffer.concat(Array(6).fill(row));
  const idat = raw.length && zlibDeflate(raw);
  return `data:image/png;base64,${Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', idat), chunk('IEND', Buffer.alloc(0))]).toString('base64')}`;
}
function zlibDeflate(buf) {
  // node:zlib deflateSync wrapped so the helper stays single-purpose.
  const zlib = globalThis.__zlib;
  return zlib.deflateSync(buf);
}
globalThis.__zlib = (await import('node:zlib')).default;

await section('[1] edit_image with no images uses the data-URL attachment', async () => {
  const convId = convWithImage(makeDataUrl());
  const t0 = Date.now();
  const text = await runWithTurnContext({ conversation: { id: convId } }, () =>
    runWithPolicy({ workdir }, () =>
      edit.handler({ prompt: 'Turn the square into a soft red rounded blob. Keep the red colour.', path: 'verify-edit-data.png' })
    )
  );
  console.log(text.split('\n').slice(0, 3).join('\n'));
  const abs = path.join(workdir, 'verify-edit-data.png');
  check('edited PNG saved', fs.existsSync(abs), abs);
  check('edited PNG is non-trivial', fs.existsSync(abs) && fs.statSync(abs).size > 20 * 1024, String(fs.existsSync(abs) && fs.statSync(abs).size));
  console.log(`  (${Math.round((Date.now() - t0) / 1000)}s)`);
});

await section('[2] edit_image with no images uses the http-URL attachment', async () => {
  // Serve a tiny PNG over HTTP and point the conversation's image_url at it.
  const pngBuf = makeDataUrlBuf();
  const srv = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'image/png' });
    res.end(pngBuf);
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  const convId = convWithImage(`http://127.0.0.1:${port}/some/red.png`);
  const text = await runWithTurnContext({ conversation: { id: convId } }, () =>
    runWithPolicy({ workdir }, () =>
      edit.handler({ prompt: 'Rotate the hue toward orange. Keep the composition.', path: 'verify-edit-http.png' })
    )
  );
  srv.close();
  const abs = path.join(workdir, 'verify-edit-http.png');
  check('http-URL attachment edited and saved', fs.existsSync(abs), abs);
  console.log(text.split('\n').slice(0, 2).join('\n'));
});

function makeDataUrlBuf() {
  return Buffer.from(makeDataUrl().split(',')[1], 'base64');
}

await section('[3] no images anywhere -> clear PolicyError', async () => {
  const convId = convWithImage(null);
  try {
    await runWithTurnContext({ conversation: { id: convId } }, () =>
      runWithPolicy({ workdir }, () => edit.handler({ prompt: 'x' }))
    );
    check('PolicyError raised', false);
  } catch (e) {
    check('PolicyError raised', /input image/i.test(e.message), e.message);
    check('mentions attaching one', /attach/i.test(e.message), e.message);
  }
});

await section('[4] handler without turn context (scratch/verify-image-server.mjs style) still errors cleanly', async () => {
  try {
    await runWithPolicy({ workdir }, () => edit.handler({ prompt: 'x' }));
    check('PolicyError raised without turn ctx', false);
  } catch (e) {
    check('PolicyError raised without turn ctx', /input image/i.test(e.message), e.message);
  }
});

db.close();
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
