/**
 * Tests for `maya2_tts` and `acemusic` built-in MCP servers, including:
 *   - Built-in registration & `describeCall` & `classifyGufoCommand`
 *   - Maya2-Native `list_voices`, `speak`, `clone_voice` (ICL + ECAPA), `speak_batch` (single session)
 *   - ACE-Music V1 `get_status`, `generate_music` (vocal + instrumental + BPM + 120s sentinel nudge), `generate_music_batch`
 *   - `manageLlm: true` lifecycle: both close and restart the LLM server after completion
 *
 * Run: node test/maya2-acemusic.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

function getFreePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
    s.on('error', reject);
  });
}

function makeTestWav(pcmBytes = 4800, sampleRate = 24000) {
  const buf = Buffer.alloc(44 + pcmBytes);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + pcmBytes, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(pcmBytes, 40);
  return buf;
}

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'risrigpt-maya2-ace-'));
const dbPath = path.join(tmpRoot, 'test.db');
const workdir = path.join(tmpRoot, 'work');
const maya2ModelDir = path.join(tmpRoot, 'maya2-model');
const aceModelDir = path.join(tmpRoot, 'acemusic-model');

const maya2StartsLog = path.join(tmpRoot, 'maya2-starts.log');
const maya2ReqsLog = path.join(tmpRoot, 'maya2-reqs.jsonl');
const aceStartsLog = path.join(tmpRoot, 'ace-starts.log');
const aceReqsLog = path.join(tmpRoot, 'ace-reqs.jsonl');
const llmStartsLog = path.join(tmpRoot, 'llm-starts.log');
const llmPidFile = path.join(tmpRoot, 'llm.pid');

fs.mkdirSync(workdir, { recursive: true });
fs.mkdirSync(path.join(maya2ModelDir, 'voices'), { recursive: true });
fs.writeFileSync(path.join(maya2ModelDir, 'maya3_config.json'), JSON.stringify({ model_type: 'maya3' }));
fs.writeFileSync(path.join(maya2ModelDir, 'voices', 'voices.json'), JSON.stringify({
  voices: [
    { name: 'Ahana', description: 'Young female voice, bright', gender: 'female', langs: ['en', 'hi', 'bn'] },
    { name: 'Anirban', description: 'Adult male narrator', gender: 'male', langs: ['en', 'hi', 'bn'] }
  ]
}));

fs.mkdirSync(path.join(aceModelDir, 'lm', 'loop'), { recursive: true });
fs.mkdirSync(path.join(aceModelDir, 'dit'), { recursive: true });
fs.mkdirSync(path.join(aceModelDir, 'decoder'), { recursive: true });
fs.writeFileSync(path.join(aceModelDir, 'lm', 'config.json'), '{}');
fs.writeFileSync(path.join(aceModelDir, 'lm', 'loop', 'config.json'), '{}');
fs.writeFileSync(path.join(aceModelDir, 'lm', 'loop', 'weights.safetensors'), 'stub');
fs.writeFileSync(path.join(aceModelDir, 'dit', 'config.json'), '{}');
fs.writeFileSync(path.join(aceModelDir, 'dit', 'weights.safetensors'), 'stub');
fs.writeFileSync(path.join(aceModelDir, 'decoder', 'config.json'), '{}');
fs.writeFileSync(path.join(aceModelDir, 'decoder', 'weights.safetensors'), 'stub');

fs.writeFileSync(path.join(workdir, 'ref.wav'), makeTestWav(4800, 24000));
fs.writeFileSync(path.join(workdir, 'ref.txt'), 'Reference line in Hindi.');

const llmPort = await getFreePort();
const mockLlmJs = path.join(tmpRoot, 'mock-llm.mjs');
fs.writeFileSync(mockLlmJs, `
import http from 'node:http';
import fs from 'node:fs';
fs.writeFileSync(${JSON.stringify(llmPidFile)}, String(process.pid));
fs.appendFileSync(${JSON.stringify(llmStartsLog)}, 'start\\n');
const srv = http.createServer((req, res) => {
  if (req.url === '/ready' || req.url === '/v1/models') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, data: [{ id: 'mock-llm' }] }));
    return;
  }
  res.writeHead(404);
  res.end();
});
srv.listen(${llmPort}, '127.0.0.1');
setTimeout(() => process.exit(0), 30000).unref();
`);
const mockLlmStartCmd = path.join(tmpRoot, process.platform === 'win32' ? 'start-llm.cmd' : 'start-llm.sh');
if (process.platform === 'win32') {
  fs.writeFileSync(mockLlmStartCmd, `@echo off\r\n"${process.execPath}" "${mockLlmJs}"\r\n`);
} else {
  fs.writeFileSync(mockLlmStartCmd, `#!/bin/sh\nexec "${process.execPath}" "${mockLlmJs}"\n`);
  fs.chmodSync(mockLlmStartCmd, 0o755);
}

// Mock Maya2-Native FastAPI server (`GET /health`, `POST /api/tts` multipart)
const mockMaya2Js = path.join(tmpRoot, 'mock-maya2.mjs');
fs.writeFileSync(mockMaya2Js, `
import http from 'node:http';
import fs from 'node:fs';

const args = process.argv.slice(2);
const portIdx = args.indexOf('--port');
const port = portIdx >= 0 ? Number(args[portIdx + 1]) : 8085;
fs.appendFileSync(${JSON.stringify(maya2StartsLog)}, 'start\\n');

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

function parseMultipartSimple(buf, ct) {
  const m = /boundary=([^;\\s]+)/i.exec(ct || '');
  if (!m) return {};
  const raw = buf.toString('latin1');
  const boundary = '--' + m[1];
  const parts = raw.split(boundary).slice(1, -1);
  const out = {};
  for (const part of parts) {
    const sep = part.indexOf('\\r\\n\\r\\n');
    if (sep === -1) continue;
    const head = part.slice(0, sep);
    const val = part.slice(sep + 4, part.endsWith('\\r\\n') ? part.length - 2 : part.length);
    const nameM = /name="([^"]+)"/i.exec(head);
    const fileM = /filename="([^"]*)"/i.exec(head);
    if (!nameM) continue;
    if (fileM) out[nameM[1]] = { filename: fileM[1], bytes: Buffer.byteLength(val, 'latin1') };
    else out[nameM[1]] = Buffer.from(val, 'latin1').toString('utf8');
  }
  return out;
}

const srv = http.createServer((req, res) => {
  if (req.url === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ loaded: true, device: 'Mock GPU', voices: 2 }));
    return;
  }
  if (req.url === '/api/tts' && req.method === 'POST') {
    const chunks = [];
    req.on('data', (d) => chunks.push(d));
    req.on('end', () => {
      const fields = parseMultipartSimple(Buffer.concat(chunks), req.headers['content-type']);
      fs.appendFileSync(${JSON.stringify(maya2ReqsLog)}, JSON.stringify({ args, fields }) + '\\n');
      res.writeHead(200, { 'Content-Type': 'audio/wav', 'Content-Length': wav.length });
      res.end(wav);
    });
    return;
  }
  res.writeHead(404);
  res.end();
});
srv.listen(port, '127.0.0.1');
setTimeout(() => process.exit(0), 60000).unref();
`);
const mockMaya2Exe = path.join(tmpRoot, process.platform === 'win32' ? 'mock-maya2.cmd' : 'mock-maya2.sh');
if (process.platform === 'win32') {
  fs.writeFileSync(mockMaya2Exe, `@echo off\r\n"${process.execPath}" "${mockMaya2Js}" %*\r\n`);
} else {
  fs.writeFileSync(mockMaya2Exe, `#!/bin/sh\nexec "${process.execPath}" "${mockMaya2Js}" "$@"\n`);
  fs.chmodSync(mockMaya2Exe, 0o755);
}

// Mock gufo ACE-Music server (`GET /v1/models`, `POST /v1/audio/speech`)
const mockAceJs = path.join(tmpRoot, 'mock-ace.mjs');
fs.writeFileSync(mockAceJs, `
import http from 'node:http';
import fs from 'node:fs';

const args = process.argv.slice(2);
const portIdx = args.indexOf('--port');
const port = portIdx >= 0 ? Number(args[portIdx + 1]) : 8095;
fs.appendFileSync(${JSON.stringify(aceStartsLog)}, 'start\\n');

const wav = Buffer.alloc(44 + 9600);
wav.write('RIFF', 0, 'ascii');
wav.writeUInt32LE(36 + 9600, 4);
wav.write('WAVE', 8, 'ascii');
wav.write('fmt ', 12, 'ascii');
wav.writeUInt32LE(16, 16);
wav.writeUInt16LE(1, 20);
wav.writeUInt16LE(1, 22);
wav.writeUInt32LE(48000, 24);
wav.writeUInt32LE(96000, 28);
wav.writeUInt16LE(2, 32);
wav.writeUInt16LE(16, 34);
wav.write('data', 36, 'ascii');
wav.writeUInt32LE(9600, 40);

const srv = http.createServer((req, res) => {
  if (req.url === '/v1/models') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ object: 'list', data: [{ id: 'ace-music-v1-flash' }] }));
    return;
  }
  if (req.url === '/v1/audio/speech' && req.method === 'POST') {
    const chunks = [];
    req.on('data', (d) => chunks.push(d));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      fs.appendFileSync(${JSON.stringify(aceReqsLog)}, JSON.stringify({ args, body }) + '\\n');
      res.writeHead(200, { 'Content-Type': 'audio/wav', 'Content-Length': wav.length });
      res.end(wav);
    });
    return;
  }
  res.writeHead(404);
  res.end();
});
srv.listen(port, '127.0.0.1');
setTimeout(() => process.exit(0), 60000).unref();
`);
const mockAceExe = path.join(tmpRoot, process.platform === 'win32' ? 'mock-ace.cmd' : 'mock-ace.sh');
if (process.platform === 'win32') {
  fs.writeFileSync(mockAceExe, `@echo off\r\n"${process.execPath}" "${mockAceJs}" %*\r\n`);
} else {
  fs.writeFileSync(mockAceExe, `#!/bin/sh\nexec "${process.execPath}" "${mockAceJs}" "$@"\n`);
  fs.chmodSync(mockAceExe, 0o755);
}

process.env.DB_PATH = dbPath;
process.env.OPENAI_BASE_URL = `http://127.0.0.1:${llmPort}/v1`;
process.env.RISRIGPT_LLM_MANAGE = '1';
process.env.RISRIGPT_LLM_START_CMD = mockLlmStartCmd;
process.env.RISRIGPT_LLM_KILL_WAIT_MS = '50';
process.env.RISRIGPT_LLM_READY_TIMEOUT_MS = '10000';
process.env.RISRIGPT_LLM_PROCESS_NAME = 'risrigpt-mock-llm-nevermatch.exe';

process.env.RISRIGPT_MAYA2_EXE = mockMaya2Exe;
process.env.RISRIGPT_MAYA2_MODEL_DIR = maya2ModelDir;
process.env.RISRIGPT_ACEMUSIC_EXE = mockAceExe;
process.env.RISRIGPT_ACEMUSIC_MODEL_DIR = aceModelDir;

const { db, initDb, getSetting, setSetting } = await import('../server/db.js');
initDb();
const { BUILTIN_KEYS, createBuiltinTransport, stopAllBuiltin } = await import('../server/services/builtin/index.js');
const { runWithPolicy, describeCall, PolicyError } = await import('../server/services/builtin/policy.js');
const { classifyGufoCommand, parseScriptVars } = await import('../server/services/builtin/gpuMedia.js');
const { maya2TtsTools } = await import('../server/services/builtin/maya2TtsServer.js');
const { aceMusicTools, resolveAceMusicConfig } = await import('../server/services/builtin/aceMusicServer.js');

const maya2ByName = Object.fromEntries(maya2TtsTools.map((t) => [t.name, t]));
const aceByName = Object.fromEntries(aceMusicTools.map((t) => [t.name, t]));
const policy = { approval: 'auto', fileAccess: 'restricted', shellAccess: 'restricted', workdir };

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

function readJsonLines(p) {
  if (!fs.existsSync(p)) return [];
  return fs.readFileSync(p, 'utf8').trim().split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
}

function countLines(p) {
  if (!fs.existsSync(p)) return 0;
  return fs.readFileSync(p, 'utf8').trim().split(/\r?\n/).filter(Boolean).length;
}

function killMockLlm() {
  if (!fs.existsSync(llmPidFile)) return;
  const pid = parseInt(fs.readFileSync(llmPidFile, 'utf8').trim(), 10);
  if (Number.isFinite(pid)) {
    try { process.kill(pid); } catch {}
  }
  try { fs.unlinkSync(llmPidFile); } catch {}
}

try {
  await test('maya2_tts and acemusic are registered in BUILTIN_KEYS and create transports', async () => {
    assert.ok(BUILTIN_KEYS.includes('maya2_tts'));
    assert.ok(BUILTIN_KEYS.includes('acemusic'));
    assert.ok(createBuiltinTransport('maya2_tts'));
    assert.ok(createBuiltinTransport('acemusic'));
  });

  await test('maya2_tts list_voices returns 12 languages and loaded voices without stopping LLM', async () => {
    const llmBefore = countLines(llmStartsLog);
    const out = JSON.parse(await runWithPolicy(policy, () => maya2ByName.list_voices.handler({})));
    assert.equal(out.installed, true);
    assert.equal(out.languages.length, 12);
    assert.deepEqual(out.voices.map((v) => v.name), ['Ahana', 'Anirban']);
    assert.equal(countLines(llmStartsLog), llmBefore);
  });

  await test('maya2_tts speak normalizes language, saves WAV, and restarts LLM', async () => {
    const llmBefore = countLines(llmStartsLog);
    const out = JSON.parse(await runWithPolicy(policy, () => maya2ByName.speak.handler({
      text: 'नमस्ते दुनिया।',
      language: 'Hindi',
      voice: 'Anirban',
      normalize: false,
      path: 'maya-hi.wav'
    })));
    assert.equal(out.engine, 'maya2-native');
    assert.equal(out.language, 'hi');
    assert.equal(out.voice, 'Anirban');
    assert.equal(out.path, 'maya-hi.wav');
    assert.ok(fs.existsSync(path.join(workdir, 'maya-hi.wav')));
    const reqs = readJsonLines(maya2ReqsLog);
    const last = reqs.at(-1);
    assert.equal(last.fields.language, 'hi');
    assert.equal(last.fields.voice, 'Anirban');
    assert.equal(last.fields.normalize, 'false');
    if (process.platform === 'win32') {
      assert.equal(countLines(llmStartsLog), llmBefore + 1);
      killMockLlm();
    }
  });

  await test('maya2_tts clone_voice supports ICL (auto .txt) and ECAPA-only', async () => {
    const icl = JSON.parse(await runWithPolicy(policy, () => maya2ByName.clone_voice.handler({
      text: 'Cloned Bengali line.',
      reference_audio: 'ref.wav',
      reference_language: 'Hindi',
      language: 'Bengali',
      path: 'maya-icl.wav'
    })));
    assert.equal(icl.mode, 'icl_spk');
    assert.equal(icl.language, 'bn');
    assert.ok(fs.existsSync(path.join(workdir, 'maya-icl.wav')));
    let last = readJsonLines(maya2ReqsLog).at(-1);
    assert.equal(last.fields.ref_text, 'Reference line in Hindi.');
    assert.equal(last.fields.ref_lang, 'hi');
    assert.equal(last.fields.speaker_audio.filename, 'ref.wav');
    assert.ok(last.fields.speaker_audio.bytes > 44);
    killMockLlm();

    const spk = JSON.parse(await runWithPolicy(policy, () => maya2ByName.clone_voice.handler({
      text: 'Embedding only.',
      reference_audio: 'ref.wav',
      x_vector_only: true,
      language: 'ta',
      path: 'maya-spk.wav'
    })));
    assert.equal(spk.mode, 'spk');
    last = readJsonLines(maya2ReqsLog).at(-1);
    assert.equal(last.fields.ref_text, undefined);
    killMockLlm();
  });

  await test('maya2_tts speak_batch generates multiple lines in one GPU session', async () => {
    const startsBefore = countLines(maya2StartsLog);
    const out = JSON.parse(await runWithPolicy(policy, () => maya2ByName.speak_batch.handler({
      language: 'en',
      voice: 'Ahana',
      items: [
        { text: 'First line.', path: 'mb1.wav' },
        { text: 'Second line.', language: 'bn', voice: 'Anirban', path: 'mb2.wav' }
      ]
    })));
    assert.equal(out.count, 2);
    assert.equal(countLines(maya2StartsLog) - startsBefore, 1);
    assert.ok(fs.existsSync(path.join(workdir, 'mb1.wav')));
    assert.ok(fs.existsSync(path.join(workdir, 'mb2.wav')));
    killMockLlm();
  });

  await test('maya2_tts rejects unsupported language with PolicyError', async () => {
    await assert.rejects(
      () => runWithPolicy(policy, () => maya2ByName.speak.handler({ text: 'Hello', language: 'klingon' })),
      (e) => e instanceof PolicyError
    );
  });

  await test('acemusic get_status validates model layout without stopping LLM', async () => {
    const llmBefore = countLines(llmStartsLog);
    const st = JSON.parse(await runWithPolicy(policy, () => aceByName.get_status.handler({})));
    assert.equal(st.installed, true);
    assert.equal(st.gufo_found, true);
    assert.equal(st.model, 'ace-music-v1-flash');
    assert.equal(countLines(llmStartsLog), llmBefore);
  });

  await test('acemusic generate_music handles vocals, BPM, 120s sentinel nudge (3001), instrumental, and restarts LLM', async () => {
    const llmBefore = countLines(llmStartsLog);
    const vocal = JSON.parse(await runWithPolicy(policy, () => aceByName.generate_music.handler({
      prompt: 'Warm Bengali acoustic folk-pop',
      lyrics: '[Verse 1]\nMeghla dine brishti jhore',
      bpm: 112,
      duration: 120,
      language: 'bengali',
      seed: 2026,
      path: 'song-vocal.wav'
    })));
    assert.equal(vocal.model, 'ace-music-v1-flash');
    assert.equal(vocal.instrumental, false);
    assert.equal(vocal.bpm, 112);
    assert.equal(vocal.seed, 2026);
    assert.ok(fs.existsSync(path.join(workdir, 'song-vocal.wav')));
    const req1 = readJsonLines(aceReqsLog).at(-1);
    assert.ok(req1.args.includes('tts'));
    assert.equal(req1.body.max_new_tokens, 3001);
    assert.match(req1.body.instructions, /112 bpm/);
    assert.equal(req1.body.input, '[Verse 1]\nMeghla dine brishti jhore');
    if (process.platform === 'win32') {
      assert.equal(countLines(llmStartsLog), llmBefore + 1);
      killMockLlm();
    }

    const inst = JSON.parse(await runWithPolicy(policy, () => aceByName.generate_music.handler({
      prompt: 'Mellow lo-fi Rhodes chillhop',
      duration: 30,
      path: 'song-inst.wav'
    })));
    assert.equal(inst.instrumental, true);
    assert.ok(fs.existsSync(path.join(workdir, 'song-inst.wav')));
    const req2 = readJsonLines(aceReqsLog).at(-1);
    assert.equal(req2.body.input, '[Instrumental]');
    assert.equal(req2.body.max_new_tokens, 750);
    killMockLlm();
  });

  await test('acemusic generate_music_batch runs multiple tracks in one GPU session', async () => {
    const startsBefore = countLines(aceStartsLog);
    const out = JSON.parse(await runWithPolicy(policy, () => aceByName.generate_music_batch.handler({
      bpm: 96,
      items: [
        { prompt: 'Ambient synth pad', duration: 20, path: 'ab1.wav' },
        { prompt: 'Upbeat indie acoustic', lyrics: '[Verse]\nWalking down the road', duration: 25, path: 'ab2.wav' }
      ]
    })));
    assert.equal(out.count, 2);
    assert.equal(countLines(aceStartsLog) - startsBefore, 1);
    assert.ok(fs.existsSync(path.join(workdir, 'ab1.wav')));
    assert.ok(fs.existsSync(path.join(workdir, 'ab2.wav')));
    killMockLlm();
  });

  await test('describeCall, classifyGufoCommand, and settings persistence work for new servers', async () => {
    assert.equal(describeCall('maya2_tts__list_voices', {}).title, 'List Maya2-Native voices and languages');
    assert.match(describeCall('maya2_tts__speak', { text: 'hello', voice: 'Ahana', language: 'hi' }).title, /Maya2-Native/);
    assert.match(describeCall('maya2_tts__clone_voice', { text: 'hello', reference_audio: 'ref.wav' }).title, /Clone voice/);
    assert.match(describeCall('maya2_tts__speak_batch', { items: [{ text: 'a' }, { text: 'b' }] }).title, /2 speech clips/);
    assert.equal(describeCall('acemusic__get_status', {}).title, 'Check ACE-Music V1 status');
    assert.match(describeCall('acemusic__generate_music', { prompt: 'lofi', duration: 30, bpm: 90 }).title, /ACE-Music V1/);
    assert.match(describeCall('acemusic__generate_music_batch', { items: [{ prompt: 'a' }, { prompt: 'b' }] }).title, /2 music tracks/);

    assert.equal(classifyGufoCommand('C:\\AI\\gufo\\gufo.exe serve tts --model "C:\\AI\\gufo-acemusic-v1-Models"').kind, 'music');
    assert.equal(classifyGufoCommand('C:\\AI\\gufo\\gufo.exe serve tts --model "C:\\AI\\gufo-tts-models"').kind, 'tts');
    assert.equal(classifyGufoCommand('C:\\AI\\gufo\\gufo.exe serve asr -m "C:\\AI\\gufo-qwen3-asr"').kind, 'asr');

    setSetting('maya2_tts_model_script', 'C:\\AI\\gufo\\run_maya2_native.cmd');
    setSetting('acemusic_model_script', 'C:\\AI\\gufo\\start_music_ui.ps1');
    assert.equal(getSetting('maya2_tts_model_script'), 'C:\\AI\\gufo\\run_maya2_native.cmd');
    assert.equal(getSetting('acemusic_model_script'), 'C:\\AI\\gufo\\start_music_ui.ps1');
  });

  await test('PowerShell $ModelDir expansion resolves script model dir and drops unexpanded vars', async () => {
    const ps1 = path.join(tmpRoot, 'start_music_ui.ps1');
    fs.writeFileSync(ps1, [
      'param(',
      `    [string]$ModelDir = "${aceModelDir}",`,
      '    [int]$Port = 8080',
      ')',
      '$binDir = Join-Path $PSScriptRoot "build\\windows-release"',
      '& "$binDir\\gufo.exe" serve tts --model "$ModelDir" --port $Port'
    ].join('\r\n'));

    const parsed = parseScriptVars(ps1);
    assert.equal(parsed.cliModel, aceModelDir);

    const prevAceDir = process.env.RISRIGPT_ACEMUSIC_MODEL_DIR;
    const prevAceScript = process.env.RISRIGPT_ACEMUSIC_SCRIPT;
    const prevSetting = getSetting('acemusic_model_script');
    try {
      delete process.env.RISRIGPT_ACEMUSIC_MODEL_DIR;
      process.env.RISRIGPT_ACEMUSIC_SCRIPT = ps1;
      setSetting('acemusic_model_script', '');
      const resolved = resolveAceMusicConfig();
      assert.equal(resolved.modelDir, aceModelDir);
    } finally {
      if (prevAceDir !== undefined) process.env.RISRIGPT_ACEMUSIC_MODEL_DIR = prevAceDir;
      else delete process.env.RISRIGPT_ACEMUSIC_MODEL_DIR;
      if (prevAceScript !== undefined) process.env.RISRIGPT_ACEMUSIC_SCRIPT = prevAceScript;
      else delete process.env.RISRIGPT_ACEMUSIC_SCRIPT;
      setSetting('acemusic_model_script', prevSetting || '');
    }

    const psUnexpanded = path.join(tmpRoot, 'unexpanded.ps1');
    fs.writeFileSync(psUnexpanded, 'gufo.exe serve tts --model "$UndefinedVar" --port 8080\r\n');
    const parsedBad = parseScriptVars(psUnexpanded);
    assert.equal(parsedBad.cliModel, '');
  });
} finally {
  stopAllBuiltin();
  killMockLlm();
  try { db.close(); } catch {}
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
