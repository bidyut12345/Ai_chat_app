/**
 * End-to-end tests for the `video_agent` built-in MCP server & Video Production Agent persona.
 *
 * Verifies:
 *   - Registration in BUILTIN_SERVERS, describeCall(), & Video Production Agent persona seeding
 *   - Default project config: MiniMax H3 original, 35 steps, CFG 1, TeaCache ON, 8s, 416x768 portrait, 1280x960 sheets, 3-5 words/sec (or silent)
 *   - Character sheets (1 close-up + 4 full body sides per lighting & outfit variant) in 1 GPU session
 *   - Object sheets (1 close-up + 2 side views) & Location sheets (exterior/interior, day/night, multiple weather)
 *   - Audio assets: Qwen3-TTS VoiceDesign voice ref + Base reference cloning, FFmpeg SFX & BGM, external reference audio registration
 *   - Dialogue pacing validation (3-5 words/sec target rate, 40 words max per 8s shot, silent allowed)
 *   - Shot planning & sequential MiniMax H3 generation with TeaCache ON, 35 steps, CFG 1, variant=original, 416x768,
 *     high modern lighting/daylight, close-up framing + long-dialogue cutaways, BGM, plus automatic last-frame -> first_frame continuation chaining & FFmpeg audio mixing
 *   - Final video assembly with master BGM ducking
 *
 * Run: node test/video-agent.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'risrigpt-video-agent-'));
const dbPath = path.join(tmpDir, 'test.db');
const workDir = path.join(tmpDir, 'workspace');
const imgModelDir = path.join(tmpDir, 'img-model');
const vidModelDir = path.join(tmpDir, 'vid-model');
const ttsModelDir = path.join(tmpDir, 'tts-model');
const jobsDir = path.join(tmpDir, 'jobs');
const manifestS3 = path.join(vidModelDir, 's3-manifest.json');
const manifestOrig = path.join(vidModelDir, 'orig-manifest.json');
const imgReqsLog = path.join(tmpDir, 'img-reqs.log');
const imgStartsLog = path.join(tmpDir, 'img-starts.log');
const vidStartsLog = path.join(tmpDir, 'vid-starts.log');
const vidReqsLog = path.join(tmpDir, 'vid-reqs.log');
const ttsReqsLog = path.join(tmpDir, 'tts-reqs.log');

fs.mkdirSync(workDir, { recursive: true });
fs.mkdirSync(imgModelDir, { recursive: true });
fs.mkdirSync(vidModelDir, { recursive: true });
fs.mkdirSync(jobsDir, { recursive: true });
fs.writeFileSync(path.join(imgModelDir, 'model_index.json'), '{}');
fs.writeFileSync(path.join(vidModelDir, 'model_index.json'), '{}');
fs.writeFileSync(manifestS3, '{}');
fs.writeFileSync(manifestOrig, '{}');

for (const [sub, type] of [
  ['Qwen3-TTS-12Hz-1.7B-CustomVoice', 'custom_voice'],
  ['Qwen3-TTS-12Hz-1.7B-VoiceDesign', 'voice_design'],
  ['Qwen3-TTS-12Hz-1.7B-Base', 'base']
]) {
  const dir = path.join(ttsModelDir, 'models', sub);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({
    tts_model_type: type,
    talker_config: { spk_id: { ryan: 0, vivian: 1 }, codec_language_id: { english: 0 } }
  }));
}

function makeColorPng(r, g, b, w = 32, h = 32) {
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    crcTable[n] = c >>> 0;
  }
  const crc32 = (buf) => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0);
    const tb = Buffer.from(type, 'ascii');
    const crcBuf = Buffer.alloc(4); crcBuf.writeUInt32BE(crc32(Buffer.concat([tb, data])), 0);
    return Buffer.concat([len, tb, data, crcBuf]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = 2;
  const rowLen = 1 + w * 3;
  const raw = Buffer.alloc(rowLen * h);
  for (let y = 0; y < h; y++) {
    const off = y * rowLen;
    raw[off] = 0;
    for (let x = 0; x < w; x++) {
      raw[off + 1 + x * 3] = r;
      raw[off + 2 + x * 3] = g;
      raw[off + 3 + x * 3] = b;
    }
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0))
  ]);
}

function makeSilentWav(durationSec = 1, sampleRate = 24000) {
  const samples = Math.floor(sampleRate * durationSec);
  const pcm = Buffer.alloc(samples * 2);
  const head = Buffer.alloc(44);
  head.write('RIFF', 0, 'ascii');
  head.writeUInt32LE(36 + pcm.length, 4);
  head.write('WAVE', 8, 'ascii');
  head.write('fmt ', 12, 'ascii');
  head.writeUInt32LE(16, 16);
  head.writeUInt16LE(1, 20);
  head.writeUInt16LE(1, 22);
  head.writeUInt32LE(sampleRate, 24);
  head.writeUInt32LE(sampleRate * 2, 28);
  head.writeUInt16LE(2, 32);
  head.writeUInt16LE(16, 34);
  head.write('data', 36, 'ascii');
  head.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([head, pcm]);
}

const samplePngB64 = makeColorPng(160, 120, 90).toString('base64');
const sampleWavBuf = makeSilentWav(1);

// Real 1s portrait MP4 with silent audio track so extractVideoFrame, mixAudioIntoVideo, and mergeVideoFiles run for real
const realClipPath = path.join(tmpDir, 'stub-portrait.mp4');
execFileSync('ffmpeg', [
  '-y', '-hide_banner', '-loglevel', 'error',
  '-f', 'lavfi', '-i', 'testsrc=duration=1.0:size=96x176:rate=10',
  '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=stereo:d=1.0',
  '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest',
  realClipPath
], { windowsHide: true });

// Mock gufo supporting `serve image`, `serve ... video`, and `serve ... tts`
const mockGufoScript = path.join(tmpDir, 'mock-gufo.mjs');
fs.writeFileSync(mockGufoScript, `
import http from 'node:http';
import fs from 'node:fs';

const args = process.argv.slice(2);
let port = 19995;
let manifest = '';
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--port' && args[i + 1]) port = Number(args[i + 1]);
  if (args[i] === '--manifest' && args[i + 1]) manifest = args[i + 1];
}
const mode = args.includes('video') ? 'video' : (args.includes('tts') ? 'tts' : 'image');
if (mode === 'image') fs.appendFileSync(${JSON.stringify(imgStartsLog)}, 'start\\n');
if (mode === 'video') fs.appendFileSync(${JSON.stringify(vidStartsLog)}, JSON.stringify({ manifest }) + '\\n');

let seq = 0;
const jobs = new Map();
const clipBuf = fs.readFileSync(${JSON.stringify(realClipPath)});
const wavBuf = ${JSON.stringify(sampleWavBuf.toString('base64'))};

const srv = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  if (req.method === 'GET' && url.pathname === '/ready') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ ok: true }));
  }
  if (mode === 'image' && req.method === 'POST' && (url.pathname === '/v1/images/generations' || url.pathname === '/v1/images/edits')) {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks).toString('latin1');
    let size = null;
    let prompt = null;
    if ((req.headers['content-type'] || '').includes('application/json')) {
      try {
        const j = JSON.parse(body);
        size = j.size;
        prompt = j.prompt;
      } catch {}
    } else {
      const mSize = body.match(/name="size"\\r\\n\\r\\n([^\\r\\n]+)/);
      if (mSize) size = mSize[1];
      const mPrompt = body.match(/name="prompt"\\r\\n\\r\\n([\\s\\S]*?)\\r\\n--/);
      if (mPrompt) prompt = mPrompt[1];
    }
    fs.appendFileSync(${JSON.stringify(imgReqsLog)}, JSON.stringify({ path: url.pathname, size, prompt }) + '\\n');
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ data: [{ b64_json: ${JSON.stringify(samplePngB64)} }] }));
  }
  if (mode === 'tts' && req.method === 'POST' && url.pathname === '/v1/audio/speech') {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const j = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    fs.appendFileSync(${JSON.stringify(ttsReqsLog)}, JSON.stringify({
      model: j.model,
      voice_clone_mode: j.voice_clone_mode || null,
      has_ref_audio: !!j.reference_audio,
      instructions: j.instructions || null
    }) + '\\n');
    const out = Buffer.from(wavBuf, 'base64');
    res.writeHead(200, { 'Content-Type': 'audio/wav', 'Content-Length': String(out.length) });
    return res.end(out);
  }
  if (mode === 'video' && req.method === 'POST' && url.pathname === '/v1/videos') {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks).toString('latin1');
    const field = (name) => {
      const m = body.match(new RegExp('name="' + name + '"\\\\r\\\\n\\\\r\\\\n([\\\\s\\\\S]*?)\\\\r\\\\n--'));
      return m ? m[1] : null;
    };
    const gufoRaw = field('gufo');
    const gufo = gufoRaw ? JSON.parse(gufoRaw) : {};
    fs.appendFileSync(${JSON.stringify(vidReqsLog)}, JSON.stringify({
      size: field('size'),
      seconds: field('seconds'),
      steps: field('steps'),
      cfg_scale: gufo.cfg_scale ?? null,
      disable_teacache: gufo.disable_teacache ?? null,
      hasFirstFrame: body.includes('name="first_frame"'),
      hasRef0: body.includes('name="reference_0"'),
      prompt: field('prompt')
    }) + '\\n');
    const id = 'va_' + (++seq);
    jobs.set(id, { id });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ id, status: 'completed', progress: 100 }));
  }
  const mStatus = /^\\/v1\\/videos\\/([^/]+)$/.exec(url.pathname);
  if (mode === 'video' && mStatus && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ id: mStatus[1], status: 'completed', progress: 100 }));
  }
  const mContent = /^\\/v1\\/videos\\/([^/]+)\\/content$/.exec(url.pathname);
  if (mode === 'video' && mContent && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': String(clipBuf.length) });
    return res.end(clipBuf);
  }
  res.writeHead(404);
  res.end();
});
srv.listen(port, '127.0.0.1');
setTimeout(() => process.exit(0), 60000).unref();
`);

const mockGufoExe = path.join(tmpDir, process.platform === 'win32' ? 'mock-gufo.cmd' : 'mock-gufo.sh');
if (process.platform === 'win32') {
  fs.writeFileSync(mockGufoExe, `@echo off\r\n"${process.execPath}" "${mockGufoScript}" %*\r\n`);
} else {
  fs.writeFileSync(mockGufoExe, `#!/usr/bin/env sh\nexec "${process.execPath}" "${mockGufoScript}" "$@"\n`);
  fs.chmodSync(mockGufoExe, 0o755);
}

process.env.DB_PATH = dbPath;
process.env.AUTH_DISABLED = '1';
process.env.RISRIGPT_LLM_MANAGE = '0';
process.env.RISRIGPT_LLM_START_CMD = '';
process.env.RISRIGPT_IMAGE_EXE = mockGufoExe;
process.env.RISRIGPT_VIDEO_EXE = mockGufoExe;
process.env.RISRIGPT_TTS_EXE = mockGufoExe;
process.env.RISRIGPT_IMAGE_MODEL_DIR = imgModelDir;
process.env.RISRIGPT_VIDEO_MODEL_DIR = vidModelDir;
process.env.RISRIGPT_VIDEO_MANIFEST = manifestS3;
process.env.RISRIGPT_VIDEO_MANIFEST_ORIG = manifestOrig;
process.env.RISRIGPT_VIDEO_JOBS_ROOT = jobsDir;
process.env.RISRIGPT_TTS_MODEL_DIR = ttsModelDir;
process.env.RISRIGPT_TTS_SCRIPT = ttsModelDir;

const { initDb, db } = await import('../server/db.js');
initDb();
const { BUILTIN_KEYS, BUILTIN_SERVERS, createBuiltinTransport } = await import('../server/services/builtin/index.js');
const { runWithPolicy, describeCall } = await import('../server/services/builtin/policy.js');
const {
  VIDEO_AGENT_DEFAULTS,
  analyzeDialoguePacing,
  videoAgentTools
} = await import('../server/services/builtin/videoAgentServer.js');
const {
  buildDefaultVideoParams,
  VIDEO_AGENT_GENERATE_SHOTS_PARAM_SPECS
} = await import('../server/services/builtin/videoParamSpecs.js');

const tool = (name) => videoAgentTools.find((t) => t.name === name);
const policy = { approval_mode: 'auto', file_access: 'restricted', shell_access: 'restricted', workdir: workDir };

let passed = 0;
let failed = 0;
async function test(label, fn) {
  try {
    await fn();
    passed++;
    console.log(`  \u2713 ${label}`);
  } catch (err) {
    failed++;
    console.log(`  \u2717 ${label}\n      ${err?.stack || err}`);
  }
}

try {
  console.log('\n== 1. Registration, defaults, persona & approval descriptions ==');
  await test('video_agent registered in BUILTIN_SERVERS with 19 tools & transport works', () => {
    assert.ok(BUILTIN_KEYS.includes('video_agent'));
    assert.equal(BUILTIN_SERVERS.video_agent.tools.length, 19);
    assert.ok(createBuiltinTransport('video_agent'));
  });

  await test('Video Production Agent persona seeded in system_prompts', () => {
    const row = db.prepare("SELECT * FROM system_prompts WHERE name = 'Video Production Agent'").get();
    assert.ok(row);
    assert.ok(row.content.includes('416x768'));
    assert.ok(row.content.includes('35'));
    assert.ok(/high modern lighting/i.test(row.content));
    assert.ok(/background music/i.test(row.content));
    assert.ok(/close-up/i.test(row.content));
    assert.ok(row.content.includes('3-5 words/sec'));
    assert.ok(row.content.includes('1280x960'));
  });

  await test('VIDEO_AGENT_DEFAULTS match exact MiniMax H3 & image specs', () => {
    assert.equal(VIDEO_AGENT_DEFAULTS.variant, 'original');
    assert.equal(VIDEO_AGENT_DEFAULTS.steps, 35);
    assert.equal(VIDEO_AGENT_DEFAULTS.cfg_scale, 1);
    assert.equal(VIDEO_AGENT_DEFAULTS.enable_teacache, true);
    assert.equal(VIDEO_AGENT_DEFAULTS.shot_seconds, 8);
    assert.equal(VIDEO_AGENT_DEFAULTS.video_size, '416x768');
    assert.equal(VIDEO_AGENT_DEFAULTS.image_size, '1280x960');
    assert.equal(VIDEO_AGENT_DEFAULTS.min_words_per_second, 3);
    assert.equal(VIDEO_AGENT_DEFAULTS.words_per_second, 5);
  });

  await test('describeCall covers all video_agent tools', () => {
    for (const t of videoAgentTools) {
      const d = describeCall(`video_agent__${t.name}`, { title: 'Demo', name: 'Aria', filename: 'aria.png', description: 'Hero', kind: 'bgm', shots: [{}] });
      assert.ok(d.title && !d.title.startsWith('Run video_agent__'), `missing describeCall for ${t.name}`);
    }
    const charTool = tool('create_character_sheet');
    assert.ok(charTool.inputSchema.required.includes('filename'));
    assert.ok(charTool.inputSchema.properties.race);
    assert.ok(charTool.inputSchema.properties.sheets.items.required.includes('filename'));
  });

  console.log('\n== 2. Project init, character/object/location sheets at 1280x960 ==');
  await runWithPolicy(policy, async () => {
    await test('init_project creates studio/project.json with expected defaults', async () => {
      const res = JSON.parse(await tool('init_project').handler({
        title: 'Neon Rain',
        synopsis: 'A courier delivers a glowing compass across a rainy cyber alley.'
      }));
      assert.equal(res.config.variant, 'original');
      assert.equal(res.config.steps, 35);
      assert.equal(res.config.cfg_scale, 1);
      assert.equal(res.config.enable_teacache, true);
      assert.equal(res.config.video_size, '416x768');
      assert.equal(res.config.image_size, '1280x960');
      assert.equal(res.config.min_words_per_second, 3);
      assert.equal(res.config.words_per_second, 5);
      assert.ok(fs.existsSync(path.join(workDir, 'studio', 'project.json')));
    });

    await test('create_character_sheet requires mandatory unique filenames & generates 1 image per sheet at 1280x960', async () => {
      // Missing top-level filename must reject
      await assert.rejects(
        () => tool('create_character_sheet').handler({
          character_id: 'aria',
          name: 'Aria',
          description: '26yo woman with short dark bob hair and amber eyes'
        }),
        /filename.*mandatory|required/i
      );

      // Missing per-sheet filename in multi-sheet call must reject
      await assert.rejects(
        () => tool('create_character_sheet').handler({
          character_id: 'aria',
          name: 'Aria',
          filename: 'aria_master.png',
          description: '26yo woman with short dark bob hair and amber eyes',
          sheets: [
            { lighting: 'daylight', outfit: 'coat' },
            { lighting: 'night', outfit: 'jacket' }
          ]
        }),
        /sheets\[0\]\.filename is mandatory/i
      );

      // Duplicate filenames within the same call must reject
      await assert.rejects(
        () => tool('create_character_sheet').handler({
          character_id: 'aria',
          name: 'Aria',
          filename: 'aria_master.png',
          description: '26yo woman with short dark bob hair and amber eyes',
          sheets: [
            { filename: 'same_name.png', lighting: 'daylight', outfit: 'coat' },
            { filename: 'same_name.png', lighting: 'night', outfit: 'jacket' }
          ]
        }),
        /Duplicate character sheet filename/i
      );

      const res = JSON.parse(await tool('create_character_sheet').handler({
        character_id: 'aria',
        name: 'Aria',
        filename: 'aria_day_coat.png',
        description: '26yo woman with short dark bob hair and amber eyes',
        sheets: [
          { filename: 'day_coat.png', variant_id: 'day_coat', lighting: 'soft overcast daylight', outfit: 'wearing a beige trench coat' },
          { filename: 'night_neon.png', variant_id: 'night_neon', lighting: 'blue-magenta neon night rain', outfit: 'wearing a black rain jacket' }
        ]
      }));
      assert.equal(res.sheets_generated, 2);
      assert.equal(res.total_images, 2);
      assert.equal(res.image_size, '1280x960');
      assert.equal(res.role, 'main');
      assert.equal(res.gender, 'female');
      assert.equal(res.race, 'European / White');
      assert.ok(fs.existsSync(path.join(workDir, 'studio', 'characters', 'aria', 'day_coat.png')));
      assert.ok(fs.existsSync(path.join(workDir, 'studio', 'characters', 'aria', 'night_neon.png')));
      assert.deepEqual(res.sheets.day_coat.views, ['closeup', 'full_front', 'full_side', 'full_back']);

      // Reusing an existing filename across calls must reject unless overwrite: true
      await assert.rejects(
        () => tool('create_character_sheet').handler({
          character_id: 'aria',
          name: 'Aria',
          filename: 'day_coat.png',
          description: '26yo woman with short dark bob hair and amber eyes'
        }),
        /already exists/i
      );

      const reqs = fs.readFileSync(imgReqsLog, 'utf8').trim().split(/\r?\n/).map((l) => JSON.parse(l));
      assert.equal(reqs.length, 2);
      assert.ok(reqs.every((r) => r.size === '1280x960'));
      assert.ok(reqs.every((r) => /studio grey background/i.test(r.prompt || '')));
      assert.ok(reqs.every((r) => /White European descent/i.test(r.prompt || '')));
      assert.ok(reqs.every((r) => /supermodel goddess-like/i.test(r.prompt || '') && /large full breasts/i.test(r.prompt || '') && /wide curvy hips/i.test(r.prompt || '') && /cleavage/i.test(r.prompt || '')));
      assert.equal(reqs[0].path, '/v1/images/generations');
      assert.equal(reqs[1].path, '/v1/images/edits'); // 2nd sheet preserves face + 4-panel layout via edit!
    });

    await test('create_character_sheet enforces main male/female traits, nude cleavage exception, and supporting exclusion', async () => {
      const beforeCount = fs.readFileSync(imgReqsLog, 'utf8').trim().split(/\r?\n/).length;

      const maleRes = JSON.parse(await tool('create_character_sheet').handler({
        character_id: 'dante',
        name: 'Dante',
        filename: 'dante_default.png',
        role: 'main',
        gender: 'male',
        description: '30yo detective with dark swept hair',
        sheets: [{ filename: 'default.png', variant_id: 'default', lighting: 'soft studio daylight', outfit: 'wearing a fitted dark suit' }]
      }));
      assert.equal(maleRes.role, 'main');
      assert.equal(maleRes.gender, 'male');
      assert.equal(maleRes.race, 'European / White');

      const nudeFemRes = JSON.parse(await tool('create_character_sheet').handler({
        character_id: 'selena',
        name: 'Selena',
        filename: 'selena_nude_ref.png',
        role: 'main',
        gender: 'female',
        description: '25yo woman with silver hair',
        sheets: [{ filename: 'nude_ref.png', variant_id: 'nude_ref', lighting: 'soft studio daylight', outfit: 'nude anatomical study' }]
      }));
      assert.equal(nudeFemRes.role, 'main');
      assert.equal(nudeFemRes.gender, 'female');
      assert.equal(nudeFemRes.race, 'European / White');

      const supRes = JSON.parse(await tool('create_character_sheet').handler({
        character_id: 'clerk',
        name: 'Clerk',
        filename: 'clerk_default.png',
        role: 'supporting',
        gender: 'male',
        race: 'East Asian',
        description: '55yo shopkeeper with spectacles',
        sheets: [{ filename: 'default.png', variant_id: 'default', lighting: 'neutral lighting', outfit: 'brown apron' }]
      }));
      assert.equal(supRes.role, 'supporting');
      assert.equal(supRes.race, 'East Asian');

      const reqs = fs.readFileSync(imgReqsLog, 'utf8').trim().split(/\r?\n/).slice(beforeCount).map((l) => JSON.parse(l));
      assert.equal(reqs.length, 3);
      assert.ok(/White European descent/i.test(reqs[0].prompt));
      assert.ok(/muscular/i.test(reqs[0].prompt) && /sexy looking/i.test(reqs[0].prompt) && /handsome/i.test(reqs[0].prompt));
      assert.ok(/supermodel goddess-like/i.test(reqs[1].prompt) && /large full breasts/i.test(reqs[1].prompt) && /wide curvy hips/i.test(reqs[1].prompt));
      assert.ok(!/cleavage/i.test(reqs[1].prompt), 'nude outfit must not inject cleavage clause');
      assert.ok(/East Asian descent/i.test(reqs[2].prompt));
      assert.ok(!/White European descent/i.test(reqs[2].prompt));
      assert.ok(!/muscular|supermodel goddess-like|cleavage/i.test(reqs[2].prompt), 'supporting character should not force main-character physique traits');
    });

    await test('create_object_sheet generates 1 image (1 close-up + 2 side views) at 1280x960', async () => {
      const res = JSON.parse(await tool('create_object_sheet').handler({
        object_id: 'compass',
        name: 'Brass Compass',
        description: 'antique brass compass with glowing cyan needle'
      }));
      assert.equal(res.total_images, 1);
      assert.equal(res.files.length, 1);
      assert.deepEqual(res.views, ['closeup', 'side_left', 'side_right']);
      assert.ok(fs.existsSync(path.join(workDir, 'studio', 'objects', 'compass.png')));
    });

    await test('create_location_sheet generates 1 four-quadrant image (exterior/interior, day/night, multiple weather) at 1280x960', async () => {
      const res = JSON.parse(await tool('create_location_sheet').handler({
        location_id: 'alley',
        name: 'Metro Alley',
        environment_type: 'both',
        description: 'narrow cobblestone street flanked by brick storefronts and a cozy tea shop interior',
        conditions: [
          { condition_id: 'ext_day_clear', environment_type: 'exterior', time_of_day: 'day', weather: 'clear' },
          { condition_id: 'ext_night_rain', environment_type: 'exterior', time_of_day: 'night', weather: 'rain' },
          { condition_id: 'int_day_fog', environment_type: 'interior', time_of_day: 'day', weather: 'fog' },
          { condition_id: 'int_night_storm', environment_type: 'interior', time_of_day: 'night', weather: 'storm' }
        ]
      }));
      assert.equal(res.sheets_generated, 1);
      assert.equal(res.total_images, 1);
      assert.equal(res.sheets.quadrant_sheet.quadrants.length, 4);
      assert.ok(fs.existsSync(path.join(workDir, 'studio', 'locations', 'alley', 'quadrant_sheet.png')));
    });

    console.log('\n== 3. Audio assets (character voice ref, cloned dialogue, SFX, BGM, reference audio) ==');
    await test('create_audio_asset generates character voice ref, clones dialogue, creates SFX & BGM, and registers external ref', async () => {
      const refRes = JSON.parse(await tool('create_audio_asset').handler({
        asset_id: 'aria_voice_ref',
        kind: 'character_voice_ref',
        character_id: 'aria',
        voice_description: 'Calm, focused young female voice',
        text: 'Checking the coordinates before midnight.'
      }));
      assert.ok(fs.existsSync(path.join(workDir, refRes.path)));

      const dlgRes = JSON.parse(await tool('create_audio_asset').handler({
        asset_id: 'aria_line_1',
        kind: 'character_dialogue',
        character_id: 'aria',
        text: 'The needle points straight north through the rain.'
      }));
      assert.equal(dlgRes.dialogue_pacing.word_count, 8);
      assert.equal(dlgRes.dialogue_pacing.within_budget, true);

      const ttsCalls = fs.readFileSync(ttsReqsLog, 'utf8').trim().split(/\r?\n/).map((l) => JSON.parse(l));
      assert.equal(ttsCalls[1].has_ref_audio, true); // cloned from aria_voice_ref automatically!

      const sfxRes = JSON.parse(await tool('create_audio_asset').handler({
        asset_id: 'rain_sfx',
        kind: 'object_sound',
        sound_preset: 'rain',
        duration_sec: 4
      }));
      assert.ok(fs.existsSync(path.join(workDir, sfxRes.path)));

      const bgmRes = JSON.parse(await tool('create_audio_asset').handler({
        asset_id: 'noir_bgm',
        kind: 'bgm',
        sound_preset: 'tense',
        duration_sec: 8
      }));
      assert.ok(fs.existsSync(path.join(workDir, bgmRes.path)));

      // External reference audio registration
      const extWav = path.join(workDir, 'external_chime.wav');
      fs.writeFileSync(extWav, sampleWavBuf);
      const regRes = JSON.parse(await tool('create_audio_asset').handler({
        asset_id: 'ext_chime',
        kind: 'register_reference',
        reference_audio: 'external_chime.wav',
        role: 'sfx'
      }));
      assert.ok(fs.existsSync(path.join(workDir, regRes.path)));

      // Reject >40 words dialogue on 8s shot
      await assert.rejects(
        () => tool('create_audio_asset').handler({
          kind: 'character_dialogue',
          character_id: 'aria',
          text: Array.from({ length: 45 }, (_, i) => `word${i}`).join(' ')
        }),
        /5 words\/sec/i
      );
    });

    console.log('\n== 4. Shot planning (3-5 words/sec or silent), 8s MiniMax H3 generation & last-frame chaining ==');
    await test('analyzeDialoguePacing validates 3-5 words/sec rate and allows silent shots', () => {
      const silent = analyzeDialoguePacing('', 8, 5, 3);
      assert.equal(silent.within_budget, true);
      assert.equal(silent.within_target_rate, true);
      assert.equal(silent.pacing_status, 'silent');
      const optimal = analyzeDialoguePacing(Array.from({ length: 28 }, () => 'word').join(' '), 8, 5, 3);
      assert.equal(optimal.within_budget, true);
      assert.equal(optimal.within_target_rate, true);
      assert.equal(optimal.pacing_status, 'optimal');
      assert.equal(optimal.actual_words_per_second, 3.5);
      const sparse = analyzeDialoguePacing('Short line.', 8, 5, 3);
      assert.equal(sparse.within_budget, true);
      assert.equal(sparse.pacing_status, 'sparse');
      const tooLong = analyzeDialoguePacing(Array.from({ length: 41 }, () => 'talk').join(' '), 8, 5, 3);
      assert.equal(tooLong.within_budget, false);
      assert.equal(tooLong.pacing_status, 'over_budget');
      assert.equal(tooLong.max_words, 40);
    });

    await test('plan_shots rejects over-budget dialogue and saves valid multi-shot + continuation plan', async () => {
      await assert.rejects(
        () => tool('plan_shots').handler({
          shots: [{
            id: 'bad_shot',
            action_description: 'Talking fast',
            dialogue: Array.from({ length: 42 }, () => 'hello').join(' ')
          }]
        }),
        /Dialogue pacing check failed/i
      );

      const planRes = JSON.parse(await tool('plan_shots').handler({
        shots: [
          {
            id: 'shot_01',
            title: 'Opening alley arrival',
            character_refs: [{ character_id: 'aria', variant_id: 'day_coat' }],
            object_refs: [{ object_id: 'compass' }],
            location_ref: { location_id: 'alley', condition_id: 'ext_day_clear' },
            sub_shots: [
              { action: 'Wide view as Aria steps into the quiet alley checking the brass compass.' },
              { timestamp: '00:04.000', action: 'Close-up on the glowing cyan needle spinning north.' }
            ],
            dialogue: [{ speaker_id: 'aria', speaker_name: 'Aria', text: 'The needle points straight north through the rain.' }],
            reference_audios: [{ asset_id: 'aria_line_1', role: 'dialogue', start_sec: 1.0 }]
          },
          {
            id: 'shot_02',
            title: 'Night transition continuation',
            continue_previous: true,
            character_refs: [{ character_id: 'aria', variant_id: 'night_neon' }],
            location_ref: { location_id: 'alley', condition_id: 'ext_night_rain' },
            action_description: 'Aria raises the collar of her jacket as rain begins pouring under neon signs.',
            dialogue: 'Almost there now.',
            reference_audios: [{ asset_id: 'rain_sfx', role: 'sfx', start_sec: 0 }]
          }
        ]
      }));
      assert.equal(planRes.total_shots, 2);
      assert.equal(planRes.total_duration_sec, 16);
      assert.equal(planRes.shots[0].size, '416x768');
      assert.equal(planRes.shots[0].variant, 'original');
      assert.equal(planRes.shots[0].steps, 35);
      assert.equal(planRes.shots[0].cfg_scale, 1);
      assert.equal(planRes.shots[0].enable_teacache, true);
      assert.equal(planRes.shots[1].continue_previous, true);
      assert.equal(planRes.shots[0].ref_images_count, 3); // 1 char sheet + 1 obj sheet + 1 4-quadrant location sheet
      assert.equal(planRes.shots[1].ref_images_count, 2); // 1 char sheet + 1 4-quadrant location sheet
      assert.ok(fs.existsSync(path.join(workDir, 'studio', 'storyboard.md')));
      const sb = fs.readFileSync(path.join(workDir, 'studio', 'storyboard.md'), 'utf8');
      assert.ok(sb.includes('top-left quadrant') && sb.includes('top-right quadrant'));
    });

    await test('generate_shots rejects missing default params and runs MiniMax H3 original (35 steps, CFG 1, TeaCache ON, 8s, 416x768) & chains last frame -> first_frame', async () => {
      await assert.rejects(
        () => tool('generate_shots').handler({}),
        /requires all parameters to be explicitly supplied[\s\S]*- only_pending: accepted: boolean[\s\S]*default: true[\s\S]*- upscale: accepted: boolean[\s\S]*default: false/i
      );
      const genRes = JSON.parse(await tool('generate_shots').handler(buildDefaultVideoParams(VIDEO_AGENT_GENERATE_SHOTS_PARAM_SPECS)));
      assert.equal(genRes.generated, 2);
      assert.ok(fs.existsSync(path.join(workDir, 'studio', 'shots', 'shot_01.mp4')));
      assert.ok(fs.existsSync(path.join(workDir, 'studio', 'shots', 'shot_02.mp4')));
      assert.ok(fs.existsSync(path.join(workDir, 'studio', 'shots', 'shot_01_last.png')));

      const starts = fs.readFileSync(vidStartsLog, 'utf8').trim().split(/\r?\n/).map((l) => JSON.parse(l));
      assert.equal(starts.length, 1);
      assert.equal(starts[0].manifest, manifestOrig);

      const reqs = fs.readFileSync(vidReqsLog, 'utf8').trim().split(/\r?\n/).map((l) => JSON.parse(l));
      assert.equal(reqs.length, 2);
      assert.equal(reqs[0].size, '416x768');
      assert.equal(reqs[0].seconds, '8');
      assert.equal(reqs[0].steps, '35');
      assert.equal(reqs[0].cfg_scale, null); // CFG 1 omits cfg_scale > 1
      assert.equal(reqs[0].disable_teacache, false); // TeaCache ON
      assert.equal(reqs[0].hasFirstFrame, false);
      assert.equal(reqs[1].hasFirstFrame, true); // shot_02 got shot_01's extracted last frame!
    });

    await test('assemble_final_video merges shots + mixes master BGM into final MP4', async () => {
      const finalRes = JSON.parse(await tool('assemble_final_video').handler({
        bgm_asset_id: 'noir_bgm',
        bgm_volume: 0.25
      }));
      assert.equal(finalRes.shots_merged, 2);
      assert.equal(finalRes.audio_master.mixed, true);
      assert.ok(fs.existsSync(path.join(workDir, finalRes.final_video)));

      const stateRes = JSON.parse(await tool('get_project_state').handler({}));
      assert.equal(stateRes.counts.characters, 4);
      assert.equal(stateRes.counts.objects, 1);
      assert.equal(stateRes.counts.locations, 1);
      assert.equal(stateRes.counts.completed_shots, 2);
      assert.equal(stateRes.missing_files.length, 0);
      assert.equal(stateRes.final_video, finalRes.final_video);
    });

    await test('plan_shots enforces high modern lighting/daylight, BGM, silent shots, close-ups, and 3-cut reaction sequences on long dialogue', async () => {
      const longLine = 'I checked every archive across the glass atrium before noon, and every single courier log was missing. Tell me honestly why you brought that compass here today.';
      const planExtra = JSON.parse(await tool('plan_shots').handler({
        shots: [
          {
            id: 'silent_closeup',
            title: 'Silent daylight inspection',
            character_refs: [{ character_id: 'aria', variant_id: 'day_coat' }],
            action_description: 'Aria lifts the brass compass toward the bright window and watches the needle settle.'
          },
          {
            id: 'long_dialogue_cutaway',
            title: 'Long dialogue shot/reverse-shot',
            character_refs: [{ character_id: 'aria', variant_id: 'day_coat' }, { character_id: 'dante', variant_id: 'default' }],
            action_description: 'Aria leans closer while holding Dante in her gaze.',
            dialogue: [{ speaker_id: 'aria', speaker_name: 'Aria', text: longLine }]
          }
        ]
      }));
      assert.equal(planExtra.shots[0].size, '416x768');
      assert.equal(planExtra.shots[0].steps, 35);
      assert.equal(planExtra.shots[0].dialogue_pacing.pacing_status, 'silent');
      assert.equal(planExtra.shots[1].dialogue_pacing.pacing_status, 'optimal');
      assert.ok(planExtra.shots[1].dialogue_pacing.actual_words_per_second >= 3 && planExtra.shots[1].dialogue_pacing.actual_words_per_second <= 5);

      const savedPlan = JSON.parse(fs.readFileSync(path.join(workDir, 'studio', 'shots', 'shot_plan.json'), 'utf8'));
      const silentPrompt = savedPlan[0].compiled_prompt;
      const longPrompt = savedPlan[1].compiled_prompt;

      assert.ok(/high modern lighting|natural daylight/i.test(silentPrompt));
      assert.ok(/close-up/i.test(silentPrompt));
      assert.ok(!/<d>/i.test(silentPrompt), 'silent shot must omit dialogue tags');
      assert.ok(/non_diegetic_music:\n(?!N\/A\b).+/i.test(silentPrompt), 'silent shot must include non-empty background music');

      assert.ok(/high modern lighting|natural daylight/i.test(longPrompt));
      assert.ok(longPrompt.includes('[Shot 1]') && longPrompt.includes('[Shot 2]') && longPrompt.includes('[Shot 3]'));
      assert.ok(/cuts to a close-up reaction shot of the other character/i.test(longPrompt));
      assert.ok(/cuts back to a tight close-up on the main character Aria/i.test(longPrompt));
      assert.ok(/non_diegetic_music:\n(?!N\/A\b).+/i.test(longPrompt), 'long dialogue shot must include non-empty background music');
    });
  });
} finally {
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
}

console.log(`\n${failed === 0 ? '\u2713' : '\u2717'} ${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
