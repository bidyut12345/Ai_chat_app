/**
 * Upstream image byte/count budget test.
 *
 * Checks:
 *  1. fitImageBudget() is pure, keeps the newest N images within byte budget,
 *     inserts omission placeholders, and collapses text-only content to string.
 *  2. Six 100 KB images succeed after reactive fallback with the mock seeing 1 image.
 *  3. One 1 MB image succeeds after the second reactive fallback (0 images).
 *  4. An unrelated 400 ("bad model") is not retried and is thrown immediately.
 *  5. RISRIGPT_MAX_REQUEST_IMAGES=2 proactively caps a 3-image request to 2 images
 *     before the first upstream attempt.
 *
 * Run: node test/image-budget.mjs
 */
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'risrigpt-img-budget-'));
const dbPath = path.join(tmpDir, 'test.db');
process.env.DB_PATH = dbPath;
process.env.RISRIGPT_MAX_REQUEST_IMAGES = '2';

const { fitImageBudget, chatCompletion } = await import('../server/services/openai.js');
const { db } = await import('../server/db.js');

let passed = 0;
let failed = 0;
function check(name, cond, extra) {
  if (cond) {
    passed++;
    console.log(`  \u2713 ${name}`);
  } else {
    failed++;
    console.log(`  \u2717 ${name}${extra ? `\n      ${String(extra)}` : ''}`);
  }
}

function makeImgUrl(bytes) {
  return 'data:image/png;base64,' + 'A'.repeat(bytes);
}

function imgMsg(label, bytes) {
  return {
    role: 'user',
    content: [
      { type: 'text', text: label },
      { type: 'image_url', image_url: { url: makeImgUrl(bytes) } }
    ]
  };
}

function countImagesInPayload(body) {
  let count = 0;
  let bytes = 0;
  for (const m of body.messages || []) {
    if (!Array.isArray(m.content)) continue;
    for (const p of m.content) {
      if (p?.type === 'image_url') {
        count++;
        bytes += String(p.image_url?.url || '').length;
      }
    }
  }
  return { count, bytes };
}

const requests = [];
let forcedError = null;

const server = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (d) => chunks.push(d));
  req.on('end', () => {
    const raw = Buffer.concat(chunks).toString('utf8');
    const body = JSON.parse(raw);
    const stats = countImagesInPayload(body);
    requests.push({ ...stats, body });

    if (forcedError) {
      res.writeHead(forcedError.status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: forcedError.message } }));
      return;
    }

    if (stats.count > 1 || stats.bytes > 300 * 1024) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'request image byte budget exceeded' } }));
      return;
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      id: 'chatcmpl-test',
      object: 'chat.completion',
      choices: [{ index: 0, message: { role: 'assistant', content: `images:${stats.count}` }, finish_reason: 'stop' }]
    }));
  });
});

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const { port } = server.address();
const cfg = { baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: '', model: 'm' };

try {
  // 1. fitImageBudget purity & semantics
  const input = [
    imgMsg('first', 100),
    { role: 'assistant', content: 'ok' },
    imgMsg('second', 100),
    imgMsg('third', 100)
  ];
  const snapshot = JSON.stringify(input);
  const res1 = fitImageBudget(input, { maxBytes: 1000, maxImages: 2 });
  check('1a. fitImageBudget does not mutate input', JSON.stringify(input) === snapshot);
  check('1b. fitImageBudget drops oldest image(s)', res1.dropped === 1);
  check(
    '1c. omitted image replaced with placeholder and collapsed to string',
    typeof res1.messages[0].content === 'string' &&
      res1.messages[0].content.includes('[earlier image omitted to fit the upstream image budget]') &&
      res1.messages[0].content.includes('first')
  );
  check(
    '1d. newest N images preserved intact',
    Array.isArray(res1.messages[2].content) &&
      res1.messages[2].content[1]?.type === 'image_url' &&
      Array.isArray(res1.messages[3].content) &&
      res1.messages[3].content[1]?.type === 'image_url'
  );

  // 2. Six 100 KB images -> reactive fallback keeps 1 image
  requests.length = 0;
  const sixImgs = Array.from({ length: 6 }, (_, i) => imgMsg(`img-${i}`, 100 * 1024));
  const r2 = await chatCompletion(cfg, { messages: sixImgs }, { stream: false });
  check(
    '2. six 100KB images succeed via reactive fallback with 1 image',
    r2.choices?.[0]?.message?.content === 'images:1' && requests.at(-1)?.count === 1,
    `reply=${r2.choices?.[0]?.message?.content}, counts=${requests.map((r) => r.count).join(',')}`
  );

  // 3. One 1 MB image -> reactive second fallback drops to 0 images
  requests.length = 0;
  const r3 = await chatCompletion(cfg, { messages: [imgMsg('huge', 1024 * 1024)] }, { stream: false });
  check(
    '3. one 1MB image succeeds via second fallback with 0 images',
    r3.choices?.[0]?.message?.content === 'images:0' && requests.at(-1)?.count === 0,
    `reply=${r3.choices?.[0]?.message?.content}, counts=${requests.map((r) => r.count).join(',')}`
  );

  // 4. Unrelated 400 is not retried
  requests.length = 0;
  forcedError = { status: 400, message: 'bad model' };
  let err4 = null;
  try {
    await chatCompletion(cfg, { messages: [imgMsg('one', 1000)] }, { stream: false });
  } catch (e) {
    err4 = e;
  }
  forcedError = null;
  check(
    '4. unrelated 400 is not retried and throws immediately',
    !!err4 && /bad model/.test(err4.message) && requests.length === 1,
    `requests=${requests.length}, err=${err4?.message}`
  );

  // 5. Env limit RISRIGPT_MAX_REQUEST_IMAGES=2 caps 3-image request proactively
  requests.length = 0;
  const threeSmall = [imgMsg('a', 50), imgMsg('b', 50), imgMsg('c', 50)];
  await chatCompletion(cfg, { messages: threeSmall }, { stream: false });
  check(
    '5. RISRIGPT_MAX_REQUEST_IMAGES=2 caps 3-image request to <=2 before first attempt',
    requests[0]?.count === 2,
    `firstAttemptCount=${requests[0]?.count}`
  );
} finally {
  server.closeAllConnections?.();
  await new Promise((r) => server.close(r));
  try { db.close(); } catch {}
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
