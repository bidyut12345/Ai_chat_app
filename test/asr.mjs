import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'risrigpt-asr-test-'));
const dbPath = path.join(tmpRoot, 'test.db');
const workdir = path.join(tmpRoot, 'work');
const modelDir = path.join(tmpRoot, 'asr-model');
const logFile = path.join(tmpRoot, 'mock-asr.jsonl');

fs.mkdirSync(workdir, { recursive: true });
fs.mkdirSync(modelDir, { recursive: true });
fs.writeFileSync(path.join(modelDir, 'config.json'), JSON.stringify({ model_type: 'qwen3_asr' }));

function makeTestWav(pcmBytes = 3200) {
  const buf = Buffer.alloc(44 + pcmBytes);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + pcmBytes, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(16000, 24);
  buf.writeUInt32LE(32000, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(pcmBytes, 40);
  return buf;
}

fs.writeFileSync(path.join(workdir, 'clip1.wav'), makeTestWav());
fs.writeFileSync(path.join(workdir, 'clip2.wav'), makeTestWav());

const mockJsPath = path.join(tmpRoot, 'mock-gufo-asr.mjs');
fs.writeFileSync(mockJsPath, `
import http from 'node:http';
import fs from 'node:fs';

const args = process.argv.slice(2);
const portIdx = args.indexOf('--port');
const port = portIdx >= 0 ? Number(args[portIdx + 1]) : 8081;
const logFile = ${JSON.stringify(logFile)};

const server = http.createServer((req, res) => {
  if (req.url === '/v1/models') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ data: [{ id: 'qwen3-asr' }] }));
    return;
  }
  if (req.url === '/v1/audio/transcriptions' && req.method === 'POST') {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('latin1');
      const hasFile = raw.includes('name="file"');
      const langMatch = /name="language"\\r\\n\\r\\n([^\\r\\n]+)/.exec(raw);
      const promptMatch = /name="prompt"\\r\\n\\r\\n([^\\r\\n]+)/.exec(raw);
      fs.appendFileSync(logFile, JSON.stringify({
        args,
        hasFile,
        language: langMatch?.[1] || null,
        prompt: promptMatch?.[1] || null
      }) + '\\n');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        text: 'Hello transcribed world.',
        language: langMatch?.[1] || 'english'
      }));
    });
    return;
  }
  res.writeHead(404);
  res.end('Not found');
});
server.listen(port, '127.0.0.1', () => {
  console.log('[mock-gufo-asr] listening on ' + port);
});
`);

const mockExe = process.platform === 'win32'
  ? path.join(tmpRoot, 'mock-gufo-asr.cmd')
  : path.join(tmpRoot, 'mock-gufo-asr.sh');

if (process.platform === 'win32') {
  fs.writeFileSync(mockExe, `@echo off\r\n"${process.execPath}" "${mockJsPath}" %*\r\n`);
} else {
  fs.writeFileSync(mockExe, `#!/bin/sh\nexec "${process.execPath}" "${mockJsPath}" "$@"\n`);
  fs.chmodSync(mockExe, 0o755);
}

process.env.DB_PATH = dbPath;
process.env.RISRIGPT_LLM_MANAGE = '0';
process.env.RISRIGPT_LLM_START_CMD = '';
process.env.RISRIGPT_ASR_EXE = mockExe;
process.env.RISRIGPT_ASR_MODEL_DIR = modelDir;
process.env.RISRIGPT_ASR_SCRIPT = modelDir;

const { db, initDb } = await import('../server/db.js');
initDb();
const { BUILTIN_KEYS, createBuiltinTransport, stopAllBuiltin } = await import('../server/services/builtin/index.js');
const { runWithPolicy, describeCall } = await import('../server/services/builtin/policy.js');
const { asrTools } = await import('../server/services/builtin/asrServer.js');

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  PASS  ${name}`);
  } catch (err) {
    failed++;
    console.error(`  FAIL  ${name}:`, err);
  }
}

const byName = Object.fromEntries(asrTools.map((t) => [t.name, t]));
const policy = { approval: 'auto', fileAccess: 'restricted', shellAccess: 'restricted', workdir };

await test('qwen3_asr is registered in BUILTIN_KEYS and creates transport', async () => {
  assert.ok(BUILTIN_KEYS.includes('qwen3_asr'));
  assert.ok(createBuiltinTransport('qwen3_asr'));
});

await test('transcribe_audio posts multipart WAV and optionally saves transcript', async () => {
  const out = JSON.parse(await runWithPolicy(policy, () => byName.transcribe_audio.handler({
    path: 'clip1.wav',
    language: 'English',
    prompt: 'RiSriGPT',
    save_text_path: 'clip1.txt'
  })));
  assert.equal(out.text, 'Hello transcribed world.');
  assert.equal(out.saved_text_path, 'clip1.txt');
  assert.equal(fs.readFileSync(path.join(workdir, 'clip1.txt'), 'utf8'), 'Hello transcribed world.');

  const last = JSON.parse(fs.readFileSync(logFile, 'utf8').trim().split('\n').at(-1));
  assert.ok(last.args.includes('asr'));
  assert.equal(last.hasFile, true);
  assert.equal(last.language, 'English');
  assert.equal(last.prompt, 'RiSriGPT');
});

await test('transcribe_batch processes multiple files in one session', async () => {
  const before = fs.readFileSync(logFile, 'utf8').trim().split('\n').length;
  const out = JSON.parse(await runWithPolicy(policy, () => byName.transcribe_batch.handler({
    paths: ['clip1.wav', 'clip2.wav'],
    language: 'English'
  })));
  assert.equal(out.count, 2);
  assert.equal(out.transcripts.length, 2);
  const after = fs.readFileSync(logFile, 'utf8').trim().split('\n').length;
  assert.equal(after - before, 2);
});

await test('describeCall formats qwen3_asr tools', async () => {
  assert.match(describeCall('qwen3_asr__transcribe_audio', { path: 'a.wav', language: 'English' }).title, /Qwen3-ASR/);
  assert.match(describeCall('qwen3_asr__transcribe_batch', { paths: ['a.wav', 'b.wav'] }).title, /2 audio files/);
});

stopAllBuiltin();
try { db.close(); } catch {}
try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
