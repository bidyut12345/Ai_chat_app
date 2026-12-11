import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Keep tests isolated from any live gufo.exe LLM server and user DB.
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'risrigpt-tts-test-'));
const dbPath = path.join(tmpRoot, 'test.db');
const workdir = path.join(tmpRoot, 'work');
const modelRoot = path.join(tmpRoot, 'tts-models');
const logFile = path.join(tmpRoot, 'mock-requests.jsonl');

fs.mkdirSync(workdir, { recursive: true });
fs.mkdirSync(path.join(modelRoot, 'models', 'Qwen3-TTS-12Hz-1.7B-CustomVoice'), { recursive: true });
fs.mkdirSync(path.join(modelRoot, 'models', 'Qwen3-TTS-12Hz-1.7B-VoiceDesign'), { recursive: true });
fs.mkdirSync(path.join(modelRoot, 'models', 'Qwen3-TTS-12Hz-1.7B-Base'), { recursive: true });
fs.mkdirSync(path.join(modelRoot, 'voices'), { recursive: true });

fs.writeFileSync(
  path.join(modelRoot, 'models', 'Qwen3-TTS-12Hz-1.7B-CustomVoice', 'config.json'),
  JSON.stringify({
    tts_model_type: 'custom_voice',
    talker_config: {
      spk_id: { ryan: 3061, vivian: 3065, serena: 3066 },
      codec_language_id: { english: 2050, chinese: 2055 }
    }
  })
);
fs.writeFileSync(
  path.join(modelRoot, 'models', 'Qwen3-TTS-12Hz-1.7B-VoiceDesign', 'config.json'),
  JSON.stringify({ tts_model_type: 'voice_design' })
);
fs.writeFileSync(
  path.join(modelRoot, 'models', 'Qwen3-TTS-12Hz-1.7B-Base', 'config.json'),
  JSON.stringify({ tts_model_type: 'base' })
);

// Create a minimal valid 44-byte + 4800-byte (0.1s) 24kHz mono 16-bit WAV helper.
function makeTestWav(pcmBytes = 4800) {
  const buf = Buffer.alloc(44 + pcmBytes);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + pcmBytes, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(24000, 24);
  buf.writeUInt32LE(48000, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(pcmBytes, 40);
  return buf;
}

fs.writeFileSync(path.join(modelRoot, 'voices', 'indian_female.wav'), makeTestWav());
fs.writeFileSync(path.join(modelRoot, 'voices', 'indian_female.txt'), 'Hello from registered voice.');
fs.writeFileSync(path.join(workdir, 'ref.wav'), makeTestWav());
fs.writeFileSync(path.join(workdir, 'ref.txt'), 'Exact reference transcript.');

// Mock gufo executable (Node script wrapped in .cmd on Windows).
const mockJsPath = path.join(tmpRoot, 'mock-gufo-tts.mjs');
fs.writeFileSync(mockJsPath, `
import http from 'node:http';
import fs from 'node:fs';

const args = process.argv.slice(2);
const portIdx = args.indexOf('--port');
const port = portIdx >= 0 ? Number(args[portIdx + 1]) : 8071;
const logFile = ${JSON.stringify(logFile)};

const wav = Buffer.alloc(44 + 4800);
wav.write('RIFF', 0, 'ascii');
wav.writeUInt32LE(36 + 4800, 4);
wav.write('WAVE', 8, 'ascii');
wav.write('fmt ', 12, 'ascii');
wav.writeUInt32LE(16, 16);
wav.writeUInt16LE(1, 20);
wav.writeUInt16LE(1, 22);
wav.writeUInt32LE(24000, 24);
wav.writeUInt32LE(48000, 28);
wav.writeUInt16LE(2, 32);
wav.writeUInt16LE(16, 34);
wav.write('data', 36, 'ascii');
wav.writeUInt32LE(4800, 40);

const server = http.createServer((req, res) => {
  if (req.url === '/ready') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: 'ok' }));
    return;
  }
  if (req.url === '/v1/audio/speech' && req.method === 'POST') {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      fs.appendFileSync(logFile, JSON.stringify({ args, body }) + '\\n');
      res.writeHead(200, { 'Content-Type': 'audio/wav', 'Content-Length': wav.length });
      res.end(wav);
    });
    return;
  }
  res.writeHead(404);
  res.end('Not found');
});
server.listen(port, '127.0.0.1', () => {
  console.log('[mock-gufo] listening on ' + port);
});
`);

const mockExe = process.platform === 'win32'
  ? path.join(tmpRoot, 'mock-gufo.cmd')
  : path.join(tmpRoot, 'mock-gufo.sh');

if (process.platform === 'win32') {
  fs.writeFileSync(mockExe, `@echo off\r\n"${process.execPath}" "${mockJsPath}" %*\r\n`);
} else {
  fs.writeFileSync(mockExe, `#!/bin/sh\nexec "${process.execPath}" "${mockJsPath}" "$@"\n`);
  fs.chmodSync(mockExe, 0o755);
}

process.env.DB_PATH = dbPath;
process.env.RISRIGPT_LLM_MANAGE = '0';
process.env.RISRIGPT_LLM_START_CMD = '';
process.env.RISRIGPT_TTS_EXE = mockExe;
process.env.RISRIGPT_TTS_MODEL_DIR = modelRoot;
process.env.RISRIGPT_TTS_SCRIPT = modelRoot;

const { db, initDb } = await import('../server/db.js');
initDb();
const { BUILTIN_KEYS, createBuiltinTransport, stopAllBuiltin } = await import('../server/services/builtin/index.js');
const { runWithPolicy, describeCall } = await import('../server/services/builtin/policy.js');
const { ttsTools } = await import('../server/services/builtin/ttsServer.js');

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

const byName = Object.fromEntries(ttsTools.map((t) => [t.name, t]));
const policy = { approval: 'auto', fileAccess: 'restricted', shellAccess: 'restricted', workdir };

await test('qwen3_tts is registered in BUILTIN_KEYS and creates transport', async () => {
  assert.ok(BUILTIN_KEYS.includes('qwen3_tts'));
  const t = createBuiltinTransport('qwen3_tts');
  assert.ok(t);
});

await test('list_voices returns variants, speakers, languages, and registered voices', async () => {
  const res = JSON.parse(await runWithPolicy(policy, () => byName.list_voices.handler({})));
  assert.equal(res.gufo_found, true);
  assert.equal(res.variants.CustomVoice.installed, true);
  assert.equal(res.variants.VoiceDesign.installed, true);
  assert.equal(res.variants.Base.installed, true);
  assert.deepEqual(res.custom_voice_speakers, ['ryan', 'vivian', 'serena']);
  assert.ok(res.supported_languages.includes('english'));
  assert.deepEqual(res.registered_clone_voices, [{ name: 'indian_female', has_transcript: true }]);
});

await test('speak (CustomVoice) synthesizes WAV and passes speaker + instruct', async () => {
  const out = JSON.parse(await runWithPolicy(policy, () => byName.speak.handler({
    text: 'Hello from CustomVoice.',
    speaker: 'Vivian',
    language: 'english',
    instruct: 'Speak cheerfully.',
    path: 'custom.wav'
  })));
  assert.equal(out.variant, 'CustomVoice');
  assert.equal(out.path, 'custom.wav');
  assert.ok(fs.existsSync(path.join(workdir, 'custom.wav')));
  const logged = fs.readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const last = logged.at(-1);
  assert.ok(last.args.includes('tts'));
  assert.equal(last.body.model, 'qwen3-tts-12hz-1.7b-customvoice');
  assert.equal(last.body.voice, 'Vivian');
  assert.equal(last.body.instructions, 'Speak cheerfully.');
});

await test('design_voice (VoiceDesign) requires description and writes WAV', async () => {
  await assert.rejects(
    () => runWithPolicy(policy, () => byName.design_voice.handler({ text: 'Hi' })),
    /voice_description/i
  );
  const out = JSON.parse(await runWithPolicy(policy, () => byName.design_voice.handler({
    text: 'Designed voice test.',
    voice_description: 'Warm mature narrator.',
    language: 'english',
    path: 'design.wav'
  })));
  assert.equal(out.variant, 'VoiceDesign');
  assert.ok(fs.existsSync(path.join(workdir, 'design.wav')));
  const last = JSON.parse(fs.readFileSync(logFile, 'utf8').trim().split('\n').at(-1));
  assert.equal(last.body.model, 'qwen3-tts-12hz-1.7b-voice-design');
  assert.equal(last.body.instructions, 'Warm mature narrator.');
});

await test('clone_voice (Base) supports reference_audio ICL, x_vector_only, and named voice', async () => {
  const icl = JSON.parse(await runWithPolicy(policy, () => byName.clone_voice.handler({
    text: 'Cloned ICL.',
    reference_audio: 'ref.wav',
    path: 'clone-icl.wav'
  })));
  assert.equal(icl.voice_clone_mode, 'icl');
  assert.ok(fs.existsSync(path.join(workdir, 'clone-icl.wav')));
  let last = JSON.parse(fs.readFileSync(logFile, 'utf8').trim().split('\n').at(-1));
  assert.equal(last.body.voice_clone_mode, 'icl');
  assert.equal(last.body.reference_text, 'Exact reference transcript.');
  assert.ok(last.body.reference_audio.length > 20);

  const xvec = JSON.parse(await runWithPolicy(policy, () => byName.clone_voice.handler({
    text: 'Cloned xvec.',
    reference_audio: 'ref.wav',
    x_vector_only: true,
    path: 'clone-xvec.wav'
  })));
  assert.equal(xvec.voice_clone_mode, 'speaker_embedding_only');

  const named = JSON.parse(await runWithPolicy(policy, () => byName.clone_voice.handler({
    text: 'Cloned named.',
    voice: 'indian_female',
    path: 'clone-named.wav'
  })));
  assert.equal(named.voice, 'indian_female');
  last = JSON.parse(fs.readFileSync(logFile, 'utf8').trim().split('\n').at(-1));
  assert.ok(last.args.some((a) => a.startsWith('indian_female=')));
});

await test('speak_batch groups by variant and generates all clips', async () => {
  const beforeCount = fs.readFileSync(logFile, 'utf8').trim().split('\n').length;
  const out = JSON.parse(await runWithPolicy(policy, () => byName.speak_batch.handler({
    items: [
      { variant: 'CustomVoice', text: 'Line 1', speaker: 'Ryan', path: 'b1.wav' },
      { variant: 'VoiceDesign', text: 'Line 2', voice_description: 'Deep narrator', path: 'b2.wav' },
      { variant: 'CustomVoice', text: 'Line 3', speaker: 'Vivian', path: 'b3.wav' }
    ]
  })));
  assert.equal(out.count, 3);
  assert.ok(fs.existsSync(path.join(workdir, 'b1.wav')));
  assert.ok(fs.existsSync(path.join(workdir, 'b2.wav')));
  assert.ok(fs.existsSync(path.join(workdir, 'b3.wav')));
  const afterCount = fs.readFileSync(logFile, 'utf8').trim().split('\n').length;
  assert.equal(afterCount - beforeCount, 3);
});

await test('describeCall formats all qwen3_tts tools', async () => {
  assert.equal(describeCall('qwen3_tts__list_voices', {}).title, 'List Qwen3-TTS voices and variants');
  assert.match(describeCall('qwen3_tts__speak', { text: 'hi', speaker: 'Ryan' }).title, /CustomVoice/);
  assert.match(describeCall('qwen3_tts__design_voice', { text: 'hi', voice_description: 'calm' }).title, /VoiceDesign/);
  assert.match(describeCall('qwen3_tts__clone_voice', { text: 'hi', voice: 'indian_female' }).title, /Base/);
  assert.match(describeCall('qwen3_tts__speak_batch', { items: [{ text: 'a' }, { text: 'b' }] }).title, /2 speech clips/);
});

stopAllBuiltin();
try { db.close(); } catch {}
try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
