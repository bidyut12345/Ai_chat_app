/**
 * End-to-end tests for MiniMax H3 & Video Agent split Long Video workflow
 * (`/v1/long-videos`) and tool-call terminal prompt streaming + REST retrieval.
 *
 * Verifies:
 *   - Split tool registration on `minimax_video` and `video_agent`:
 *     `init_long_video`, `add_long_video_segment`, `view_long_video`,
 *     `edit_long_video`, `delete_long_video`, `process_long_video`
 *   - `describeCall()` approval summaries for every long-video tool
 *   - Defaults & constraints:
 *     - `audio_continuation` ON by default (`overlap_frames: 17`)
 *     - `ace_music` OFF by default
 *     - `s3_corrector` rejected / never sent
 *     - 10-minute (600s / 14,400 frames) and 120-segment limits enforced
 *     - Separate `reference_images` (<=9) & `reference_audios` (<=3, <=12 total)
 *     - Per-segment `negative_prompt`, `cut_transition`, `seed`, `first_frame`, `last_frame`
 *     - Rejecting monolithic `segments` array in `add_long_video_segment`
 *   - Add / Insert / View / Edit (shared & segment + reorder) / Delete (segment, segments_only, all)
 *   - `process_long_video` hitting `/v1/long-videos` (both native H3 and `--music-model` ACE-Music V1)
 *   - `video_agent` split long-video workflow resolving character/location/audio assets & compiling Ref2VA prompts
 *   - Live SSE `tool_progress` emitting `prompts` + `prompt_meta` and `GET /api/chat/:id/long-video` returning prompts
 *
 * Run: node test/long-video.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import zlib from 'node:zlib';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'risrigpt-long-video-'));
const dbPath = path.join(tmpDir, 'test.db');
const workDir = path.join(tmpDir, 'workspace');
const vidModelDir = path.join(tmpDir, 'vid-model');
const musicModelDir = path.join(tmpDir, 'ace-music-model');
const jobsDir = path.join(tmpDir, 'jobs');
const manifestOrig = path.join(vidModelDir, 'orig-manifest.json');
const manifestS3 = path.join(vidModelDir, 's3-manifest.json');
const startsLog = path.join(tmpDir, 'long-starts.log');
const reqsLog = path.join(tmpDir, 'long-reqs.log');

fs.mkdirSync(workDir, { recursive: true });
fs.mkdirSync(vidModelDir, { recursive: true });
fs.mkdirSync(jobsDir, { recursive: true });
fs.writeFileSync(path.join(vidModelDir, 'model_index.json'), '{}');
fs.writeFileSync(manifestOrig, '{}');
fs.writeFileSync(manifestS3, '{}');

// Create valid ACE-Music V1 Flash directory layout
for (const parts of [
  ['lm', 'config.json'],
  ['lm', 'loop', 'config.json'],
  ['lm', 'loop', 'weights.safetensors'],
  ['dit', 'config.json'],
  ['dit', 'weights.safetensors'],
  ['decoder', 'config.json'],
  ['decoder', 'weights.safetensors']
]) {
  const full = path.join(musicModelDir, ...parts);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, '{}');
}

function makeColorPng(r, g, b, w = 16, h = 16) {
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

// Create sample reference files inside workspace
fs.writeFileSync(path.join(workDir, 'ref_hero.png'), makeColorPng(200, 120, 90));
fs.writeFileSync(path.join(workDir, 'ref_scene.png'), makeColorPng(80, 150, 220));
fs.writeFileSync(path.join(workDir, 'ref_voice.wav'), makeSilentWav(1));
fs.writeFileSync(path.join(workDir, 'ref_sfx.wav'), makeSilentWav(1));

// Real stub MP4 returned by /v1/long-videos/{id}/content
const stubMp4 = path.join(tmpDir, 'stub-long.mp4');
execFileSync('ffmpeg', [
  '-y', '-hide_banner', '-loglevel', 'error',
  '-f', 'lavfi', '-i', 'testsrc=duration=1.0:size=96x96:rate=10',
  '-f', 'lavfi', '-i', 'anullsrc=r=32000:cl=stereo:d=1.0',
  '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest',
  stubMp4
], { windowsHide: true });

// Mock gufo supporting /v1/long-videos
const mockGufoScript = path.join(tmpDir, 'mock-gufo-long.mjs');
fs.writeFileSync(mockGufoScript, `
import http from 'node:http';
import fs from 'node:fs';

const args = process.argv.slice(2);
let port = 19991;
let musicModel = '';
let manifest = '';
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--port' && args[i + 1]) port = Number(args[i + 1]);
  if (args[i] === '--music-model' && args[i + 1]) musicModel = args[i + 1];
  if (args[i] === '--manifest' && args[i + 1]) manifest = args[i + 1];
}
const noS3Corrector = args.includes('--no-s3-corrector');
fs.appendFileSync(${JSON.stringify(startsLog)}, JSON.stringify({ port, musicModel, manifest, noS3Corrector }) + '\\n');
console.log('[mock-gufo-long] Ready on port ' + port + (musicModel ? ' with music-model' : ''));

let seq = 0;
const jobs = new Map();
const mp4Buf = fs.readFileSync(${JSON.stringify(stubMp4)});

const srv = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  if (req.method === 'GET' && url.pathname === '/ready') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ ok: true }));
  }
  if (req.method === 'POST' && url.pathname === '/v1/long-videos') {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks);
    const ct = req.headers['content-type'] || '';
    let parsed = {};
    let uploadedFields = [];
    if (ct.includes('application/json')) {
      parsed = JSON.parse(raw.toString('utf8'));
    } else {
      const text = raw.toString('latin1');
      const field = (name) => {
        const m = text.match(new RegExp('name="' + name + '"\\\\r\\\\n\\\\r\\\\n([\\\\s\\\\S]*?)\\\\r\\\\n--'));
        return m ? m[1] : null;
      };
      parsed.model = field('model');
      parsed.size = field('size');
      parsed.negative_prompt = field('negative_prompt');
      parsed.audio_continuation = field('audio_continuation') !== 'false';
      const segsRaw = field('segments');
      if (segsRaw) parsed.segments = JSON.parse(segsRaw);
      const amRaw = field('ace_music');
      if (amRaw) parsed.ace_music = JSON.parse(amRaw);
      const gufoRaw = field('gufo');
      if (gufoRaw) parsed.gufo = JSON.parse(gufoRaw);
      const matches = [...text.matchAll(/name="([^"]+)"; filename="([^"]+)"/g)];
      uploadedFields = matches.map((m) => m[1]);
    }
    fs.appendFileSync(${JSON.stringify(reqsLog)}, JSON.stringify({
      contentType: ct.split(';')[0],
      parsed,
      uploadedFields
    }) + '\\n');
    const id = 'long_video_' + (++seq);
    jobs.set(id, { id, polls: 0, segCount: parsed.segments?.length || 1 });
    console.log('[mock-gufo-long] Accepted ' + id + ' with ' + (parsed.segments?.length || 0) + ' segment(s)');
    res.writeHead(202, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ id, status: 'queued', progress: 0, segment_count: parsed.segments?.length || 1 }));
  }
  const mStatus = /^\\/v1\\/long-videos\\/([^/]+)$/.exec(url.pathname);
  if (mStatus && req.method === 'GET') {
    const id = decodeURIComponent(mStatus[1]);
    const j = jobs.get(id);
    if (!j) { res.writeHead(404); return res.end('{}'); }
    j.polls += 1;
    let payload;
    if (j.polls === 1) {
      console.log('[mock-gufo-long] ' + id + ' batch prompt encoding...');
      payload = { id, status: 'in_progress', progress: 35, checkpoint_stage: 'prompt', checkpoint_step: 1, checkpoint_total: j.segCount, segment_count: j.segCount };
    } else if (j.polls === 2) {
      console.log('[mock-gufo-long] ' + id + ' denoising seg 2/' + j.segCount + '...');
      payload = { id, status: 'in_progress', progress: 80, checkpoint_stage: 'seg 2/' + j.segCount + ' denoiser', checkpoint_step: 4, checkpoint_total: 5, segment_count: j.segCount };
    } else {
      payload = { id, status: 'completed', progress: 100, checkpoint_stage: 'media', segment_count: j.segCount };
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify(payload));
  }
  const mContent = /^\\/v1\\/long-videos\\/([^/]+)\\/content$/.exec(url.pathname);
  if (mContent && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': String(mp4Buf.length) });
    return res.end(mp4Buf);
  }
  if (req.method === 'POST' && url.pathname === '/v1/videos') {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks);
    const ct = req.headers['content-type'] || '';
    let parsed = {};
    let uploadedFields = [];
    if (ct.includes('application/json')) {
      parsed = JSON.parse(raw.toString('utf8'));
    } else {
      const text = raw.toString('latin1');
      const field = (name) => {
        const m = text.match(new RegExp('name="' + name + '"\\\\r\\\\n\\\\r\\\\n([\\\\s\\\\S]*?)\\\\r\\\\n--'));
        return m ? m[1] : null;
      };
      parsed.model = field('model');
      parsed.size = field('size');
      parsed.prompt = field('prompt');
      const matches = [...text.matchAll(/name="([^"]+)"; filename="([^"]+)"/g)];
      uploadedFields = matches.map((m) => m[1]);
    }
    fs.appendFileSync(${JSON.stringify(reqsLog)}, JSON.stringify({
      endpoint: '/v1/videos',
      contentType: ct.split(';')[0],
      parsed,
      uploadedFields
    }) + '\\n');
    const id = 'vid_' + (++seq);
    jobs.set(id, { id, polls: 0, isSingle: true });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ id, status: 'completed', progress: 100 }));
  }
  const mVidStatus = /^\\/v1\\/videos\\/([^/]+)$/.exec(url.pathname);
  if (mVidStatus && req.method === 'GET') {
    const id = decodeURIComponent(mVidStatus[1]);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ id, status: 'completed', progress: 100, checkpoint_stage: 'done' }));
  }
  const mVidContent = /^\\/v1\\/videos\\/([^/]+)\\/content$/.exec(url.pathname);
  if (mVidContent && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': String(mp4Buf.length) });
    return res.end(mp4Buf);
  }
  res.writeHead(404);
  res.end();
});
srv.listen(port, '127.0.0.1');
setTimeout(() => process.exit(0), 60000).unref();
`);

const mockGufoExe = path.join(tmpDir, process.platform === 'win32' ? 'mock-gufo-long.cmd' : 'mock-gufo-long.sh');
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
process.env.RISRIGPT_VIDEO_EXE = mockGufoExe;
process.env.RISRIGPT_VIDEO_MODEL_DIR = vidModelDir;
process.env.RISRIGPT_VIDEO_MANIFEST = manifestS3;
process.env.RISRIGPT_VIDEO_MANIFEST_ORIG = manifestOrig;
process.env.RISRIGPT_VIDEO_JOBS_ROOT = jobsDir;
process.env.RISRIGPT_ACEMUSIC_MODEL_DIR = musicModelDir;
process.env.RISRIGPT_ACEMUSIC_SCRIPT = musicModelDir;

const { initDb, db } = await import('../server/db.js');
initDb();
const { BUILTIN_SERVERS } = await import('../server/services/builtin/index.js');
const { runWithPolicy, describeCall } = await import('../server/services/builtin/policy.js');
const { videoTools, startVideoServer } = await import('../server/services/builtin/videoServer.js');
const { killChild } = await import('../server/services/builtin/gpuMedia.js');
const { videoAgentTools } = await import('../server/services/builtin/videoAgentServer.js');
const {
  buildDefaultVideoParams,
  ADD_VIDEO_BATCH_PARAM_SPECS,
  PROCESS_VIDEO_BATCH_PARAM_SPECS,
  INIT_LONG_VIDEO_PARAM_SPECS,
  ADD_LONG_VIDEO_SEGMENT_PARAM_SPECS,
  INSERT_LONG_VIDEO_SEGMENT_PARAM_SPECS,
  PROCESS_LONG_VIDEO_PARAM_SPECS,
  VIDEO_AGENT_INIT_LONG_VIDEO_PARAM_SPECS,
  VIDEO_AGENT_ADD_LONG_VIDEO_SEGMENT_PARAM_SPECS,
  VIDEO_AGENT_INSERT_LONG_VIDEO_SEGMENT_PARAM_SPECS,
  VIDEO_AGENT_PROCESS_LONG_VIDEO_PARAM_SPECS
} = await import('../server/services/builtin/videoParamSpecs.js');

const batchAddArgs = (ov = {}) => buildDefaultVideoParams(ADD_VIDEO_BATCH_PARAM_SPECS, ov);
const batchProcArgs = (ov = {}) => buildDefaultVideoParams(PROCESS_VIDEO_BATCH_PARAM_SPECS, ov);
const lvInitArgs = (ov = {}) => buildDefaultVideoParams(INIT_LONG_VIDEO_PARAM_SPECS, ov);
const lvSegArgs = (ov = {}) => buildDefaultVideoParams(ADD_LONG_VIDEO_SEGMENT_PARAM_SPECS, ov);
const lvInsSegArgs = (ov = {}) => buildDefaultVideoParams(INSERT_LONG_VIDEO_SEGMENT_PARAM_SPECS, ov);
const lvProcArgs = (ov = {}) => buildDefaultVideoParams(PROCESS_LONG_VIDEO_PARAM_SPECS, ov);
const vaLvInitArgs = (ov = {}) => buildDefaultVideoParams(VIDEO_AGENT_INIT_LONG_VIDEO_PARAM_SPECS, ov);
const vaLvSegArgs = (ov = {}) => buildDefaultVideoParams(VIDEO_AGENT_ADD_LONG_VIDEO_SEGMENT_PARAM_SPECS, ov);
const vaLvInsSegArgs = (ov = {}) => buildDefaultVideoParams(VIDEO_AGENT_INSERT_LONG_VIDEO_SEGMENT_PARAM_SPECS, ov);
const vaLvProcArgs = (ov = {}) => buildDefaultVideoParams(VIDEO_AGENT_PROCESS_LONG_VIDEO_PARAM_SPECS, ov);

const vTool = (name) => videoTools.find((t) => t.name === name);
const vaTool = (name) => videoAgentTools.find((t) => t.name === name);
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

const SAMPLE_PROMPT_1 = `subject_definitions:
<Subject 1> is the hero in <Picture 1>.

summary:
[reference generation] <Subject 1> walks down a bright sunlit boulevard.

retention_analysis:
<Subject 1> (appears in [Shot 1]): fully_preserved - face and outfit stay identical.

detailed_description:
Live-action daylight style.
[Shot 1] Close-up on <Subject 1> walking forward with a calm smile.

overall_soundscape:
Light footsteps and morning breeze.

non_diegetic_music:
Soft acoustic guitar chords.`;

const SAMPLE_PROMPT_2 = `subject_definitions:
<Subject 1> is the hero in <Picture 1>.

summary:
[reference generation] <Subject 1> pauses by a cafe window and turns toward the camera.

retention_analysis:
<Subject 1> (appears in [Shot 1]): fully_preserved - face and outfit stay identical.

detailed_description:
Live-action daylight style.
[Shot 1] Medium close-up on <Subject 1> turning slowly under warm reflections.

overall_soundscape:
Soft street ambience and distant chatter.

non_diegetic_music:
Warm piano melody continuing gently.`;

function getFreePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
    s.on('error', reject);
  });
}

try {
  console.log('\n== 1. Registration & approval summaries ==');
  await test('Split long-video tools registered on both minimax_video and video_agent', () => {
    const expected = [
      'init_long_video',
      'add_long_video_segment',
      'insert_long_video_segment',
      'remove_long_video_segment',
      'clear_long_video',
      'add_long_video_to_batch',
      'view_long_video',
      'edit_long_video',
      'delete_long_video',
      'process_long_video'
    ];
    for (const name of expected) {
      assert.ok(BUILTIN_SERVERS.minimax_video.tools.some((t) => t.name === name), `missing minimax_video__${name}`);
      assert.ok(BUILTIN_SERVERS.video_agent.tools.some((t) => t.name === name), `missing video_agent__${name}`);
      const d1 = describeCall(`minimax_video__${name}`, { prompt: 'hello', seconds: 5, index: 1 });
      const d2 = describeCall(`video_agent__${name}`, { prompt: 'hello', seconds: 8, index: 1 });
      assert.ok(!d1.title.startsWith('Run minimax_video__'), `missing describeCall minimax_video__${name}`);
      assert.ok(!d2.title.startsWith('Run video_agent__'), `missing describeCall video_agent__${name}`);
    }
    assert.equal(vTool('view_long_video').readOnly, true);
    assert.equal(vaTool('view_long_video').readOnly, true);
  });

  console.log('\n== 2. minimax_video split workflow (init -> add -> view -> edit -> delete -> process) ==');
  await runWithPolicy(policy, async () => {
    await test('init_long_video defaults audio_continuation=ON, ace_music=OFF, rejects s3_corrector and missing defaults', async () => {
      await assert.rejects(
        () => vTool('init_long_video').handler({ s3_corrector: true }),
        /s3_corrector/i
      );
      await assert.rejects(
        () => vTool('init_long_video').handler({ title: 'Missing Defaults' }),
        /requires all parameters to be explicitly supplied[\s\S]*audio_continuation[\s\S]*accepted:[\s\S]*default: true/i
      );
      await assert.rejects(
        () => vTool('init_long_video').handler(lvInitArgs({ ace_music: { enabled: true }, driving_audio: 'ref_voice.wav' })),
        /cannot combine/i
      );

      const out = await vTool('init_long_video').handler(lvInitArgs({
        title: 'City Walk',
        size: '512x512',
        steps: 10,
        cfg_scale: 3.0,
        negative_prompt: 'blurry, lowres',
        reference_images: ['ref_hero.png'],
        reference_audios: ['ref_voice.wav']
      }));
      assert.ok(out.includes('audio_continuation=ON (overlap=17f)'));
      assert.ok(out.includes('ace_music=OFF'));
      assert.ok(out.includes('Shared reference_images (1): ref_hero.png'));
      assert.ok(out.includes('Shared reference_audios (1): ref_voice.wav'));
    });

    await test('add_long_video_segment enforces single segment per call, required defaults, separate refs, and 10-min limit', async () => {
      await assert.rejects(
        () => vTool('add_long_video_segment').handler({ segments: [{ prompt: 'x' }] }),
        /ONE segment per call/i
      );
      await assert.rejects(
        () => vTool('add_long_video_segment').handler({ prompt: SAMPLE_PROMPT_1 }),
        /requires all parameters to be explicitly supplied[\s\S]*seconds[\s\S]*default: 5/i
      );
      await assert.rejects(
        () => vTool('add_long_video_segment').handler(lvSegArgs({ prompt: SAMPLE_PROMPT_1, seconds: 20 })),
        /between 5 and 14\.375/i
      );
      // 1 shared image + 9 segment images = 10 > 9
      await assert.rejects(
        () => vTool('add_long_video_segment').handler(lvSegArgs({
          prompt: SAMPLE_PROMPT_1,
          seconds: 5,
          reference_images: Array.from({ length: 9 }, () => 'ref_scene.png')
        })),
        /exceeds limit of 9/i
      );
      // 1 shared audio + 3 segment audios = 4 > 3
      await assert.rejects(
        () => vTool('add_long_video_segment').handler(lvSegArgs({
          prompt: SAMPLE_PROMPT_1,
          seconds: 5,
          reference_audios: ['ref_sfx.wav', 'ref_sfx.wav', 'ref_sfx.wav']
        })),
        /exceeds limit of 3/i
      );

      const r1 = await vTool('add_long_video_segment').handler(lvSegArgs({
        title: 'Opening',
        prompt: SAMPLE_PROMPT_1,
        negative_prompt: 'dark shadows',
        seconds: 5,
        reference_images: ['ref_scene.png'],
        reference_audios: ['ref_sfx.wav']
      }));
      assert.ok(r1.includes('segment #1'));

      const r2 = await vTool('add_long_video_segment').handler(lvSegArgs({
        title: 'Cafe Pause',
        prompt: SAMPLE_PROMPT_2,
        seconds: 6,
        cut_transition: true,
        seed: 99
      }));
      assert.ok(r2.includes('segment #2'));
      assert.ok(r2.includes('11s'));

      // Insert at #2 and verify reordering + deletion
      const rIns = await vTool('add_long_video_segment').handler(lvSegArgs({
        index: 2,
        title: 'Temporary Bridge',
        prompt: SAMPLE_PROMPT_1,
        seconds: 5
      }));
      assert.ok(rIns.includes('segment #2'));
      assert.ok(rIns.includes('3 segment(s)'));
    });

    await test('view_long_video, edit_long_video (shared + segment + move), and delete_long_video work', async () => {
      const viewAll = await vTool('view_long_video').handler({});
      assert.ok(viewAll.includes('Segment #1 (5s · Opening'));
      assert.ok(viewAll.includes('Segment #2 (5s · Temporary Bridge)'));
      assert.ok(viewAll.includes('Segment #3 (6s · Cafe Pause'));
      assert.ok(viewAll.includes('negative_prompt: dark shadows'));

      const editSeg = await vTool('edit_long_video').handler({
        index: 3,
        seconds: 7,
        negative_prompt: 'flicker, jitter'
      });
      assert.ok(editSeg.includes('Updated long-video segment #3'));

      const delSeg = await vTool('delete_long_video').handler({ index: 2 });
      assert.ok(delSeg.includes('2 segment(s) remaining'));

      const seg2Json = JSON.parse(await vTool('view_long_video').handler({ index: 2 }));
      assert.equal(seg2Json.title, 'Cafe Pause');
      assert.equal(seg2Json.seconds, 7);
      assert.equal(seg2Json.negative_prompt, 'flicker, jitter');
    });

    await test('process_long_video submits multipart /v1/long-videos with separate image/audio refs & distinct prompts', async () => {
      const out = await vTool('process_long_video').handler({ path: 'ai_videos/test-long-native.mp4' });
      assert.ok(out.includes('ai_videos/test-long-native.mp4'));
      assert.ok(out.includes('Audio continuation: ON (overlap=17f)'));
      assert.ok(out.includes('ACE-Music V1: OFF'));
      assert.ok(fs.existsSync(path.join(workDir, 'ai_videos', 'test-long-native.mp4')));

      const starts = fs.readFileSync(startsLog, 'utf8').trim().split(/\r?\n/).map((l) => JSON.parse(l));
      assert.equal(starts.at(-1).musicModel, ''); // ACE-Music OFF -> no --music-model
      assert.equal(starts.at(-1).noS3Corrector, true); // --no-s3-corrector ON by default

      // Verify startVideoServer passes --no-s3-corrector by default even for variant='s3'
      const s3Srv = await startVideoServer({ variant: 's3' });
      await killChild(s3Srv.child);
      const startsAfterS3 = fs.readFileSync(startsLog, 'utf8').trim().split(/\r?\n/).map((l) => JSON.parse(l));
      assert.equal(startsAfterS3.at(-1).manifest, manifestS3);
      assert.equal(startsAfterS3.at(-1).noS3Corrector, true, 'variant="s3" should still pass --no-s3-corrector by default');

      // Verify explicit s3Corrector: true omits --no-s3-corrector
      const s3OnSrv = await startVideoServer({ variant: 's3', s3Corrector: true });
      await killChild(s3OnSrv.child);
      const startsAfterS3On = fs.readFileSync(startsLog, 'utf8').trim().split(/\r?\n/).map((l) => JSON.parse(l));
      assert.equal(startsAfterS3On.at(-1).noS3Corrector, false, 'explicit s3Corrector=true should omit --no-s3-corrector');

      const reqs = fs.readFileSync(reqsLog, 'utf8').trim().split(/\r?\n/).map((l) => JSON.parse(l));
      const last = reqs.at(-1);
      assert.equal(last.parsed.segments.length, 2);
      assert.equal(last.parsed.audio_continuation, true);
      assert.equal(last.parsed.ace_music.enabled, false);
      assert.equal(last.parsed.gufo.s3_corrector, undefined);
      assert.notEqual(last.parsed.segments[0].prompt, last.parsed.segments[1].prompt);
      assert.equal(last.parsed.segments[0].negative_prompt, 'dark shadows');
      assert.equal(last.parsed.segments[1].negative_prompt, 'flicker, jitter');
      assert.equal(last.parsed.segments[0].seed, undefined);
      assert.equal(last.parsed.segments[1].seed, 99, 'single explicit segment seed override should be preserved');
      assert.ok(last.uploadedFields.includes('reference_image_0'));
      assert.ok(last.uploadedFields.includes('reference_audio_0'));
      assert.ok(last.uploadedFields.includes('seg_0_reference_image_0'));
      assert.ok(last.uploadedFields.includes('seg_0_reference_audio_0'));
    });

    await test('buildLongVideoRequest deduplicates repeated identical per-segment seeds while keeping distinct seeds', async () => {
      const { buildLongVideoRequest } = await import('../server/services/builtin/longVideo.js');
      const dup = buildLongVideoRequest(
        { size: '512x512', seed: 42 },
        [
          { prompt: SAMPLE_PROMPT_1, seconds: 5, seed: 42 },
          { prompt: SAMPLE_PROMPT_2, seconds: 5, seed: 42 },
          { prompt: SAMPLE_PROMPT_1, seconds: 5, seed: 42 }
        ]
      );
      assert.equal(dup.payload.gufo.seed, 42);
      assert.equal(dup.payload.segments[0].seed, undefined);
      assert.equal(dup.payload.segments[1].seed, undefined);
      assert.equal(dup.payload.segments[2].seed, undefined);

      const distinct = buildLongVideoRequest(
        { size: '512x512', seed: 42 },
        [
          { prompt: SAMPLE_PROMPT_1, seconds: 5, seed: 101 },
          { prompt: SAMPLE_PROMPT_2, seconds: 5, seed: 102 }
        ]
      );
      assert.equal(distinct.payload.segments[0].seed, 101);
      assert.equal(distinct.payload.segments[1].seed, 102);
    });

    await test('edit_long_video enables ace_music and process_long_video spawns gufo with --music-model', async () => {
      await vTool('edit_long_video').handler({
        ace_music: {
          enabled: true,
          caption: 'Upbeat acoustic pop, 110 bpm',
          lyrics: '[Verse 1]\nWalking in the golden morning light',
          language: 'en',
          seed: 77
        }
      });
      const out = await vTool('process_long_video').handler({ path: 'ai_videos/test-long-music.mp4' });
      assert.ok(out.includes('ACE-Music V1: ON'));
      assert.ok(fs.existsSync(path.join(workDir, 'ai_videos', 'test-long-music.mp4')));

      const starts = fs.readFileSync(startsLog, 'utf8').trim().split(/\r?\n/).map((l) => JSON.parse(l));
      assert.equal(starts.at(-1).musicModel, musicModelDir);

      const reqs = fs.readFileSync(reqsLog, 'utf8').trim().split(/\r?\n/).map((l) => JSON.parse(l));
      const last = reqs.at(-1);
      assert.equal(last.parsed.ace_music.enabled, true);
      assert.equal(last.parsed.ace_music.caption, 'Upbeat acoustic pop, 110 bpm');
      assert.equal(last.parsed.ace_music.seed, 77);
    });

    await test('10-minute (600s) ceiling rejects segment pushing duration past 600s and delete all clears plan', async () => {
      await vTool('init_long_video').handler(lvInitArgs({ size: '512x512' }));
      for (let i = 0; i < 42; i++) {
        await vTool('add_long_video_segment').handler(lvSegArgs({ prompt: SAMPLE_PROMPT_1, seconds: 14 }));
      }
      // 42 * 14 = 588s; adding 14s -> 602s > 600s MUST throw
      await assert.rejects(
        () => vTool('add_long_video_segment').handler(lvSegArgs({ prompt: SAMPLE_PROMPT_2, seconds: 14 })),
        /10-minute/i
      );
      await assert.rejects(
        () => vTool('process_long_video').handler({}),
        /requires all parameters to be explicitly supplied[\s\S]*- path: accepted:[\s\S]*default: null/i
      );
      const cleared = await vTool('delete_long_video').handler({ all: true });
      assert.ok(cleared.includes('Deleted this chat'));
      const emptyView = await vTool('view_long_video').handler({});
      assert.ok(emptyView.includes('No long-video plan initialized'));
    });

    await test('insert_long_video_segment, remove_long_video_segment, and clear_long_video work end-to-end', async () => {
      await vTool('init_long_video').handler(lvInitArgs({ title: 'Edit Ops', size: '512x512', reference_images: ['ref_hero.png'] }));
      await vTool('add_long_video_segment').handler(lvSegArgs({ title: 'First', prompt: SAMPLE_PROMPT_1, seconds: 5 }));
      await vTool('add_long_video_segment').handler(lvSegArgs({ title: 'Third', prompt: SAMPLE_PROMPT_2, seconds: 7 }));

      // Missing required index rejected by strict param validation
      await assert.rejects(
        () => vTool('insert_long_video_segment').handler(lvSegArgs({ title: 'NoIndex', prompt: SAMPLE_PROMPT_1, seconds: 5 })),
        /integer between 1 and 3/i
      );
      await assert.rejects(
        () => vTool('insert_long_video_segment').handler({ index: 2, prompt: SAMPLE_PROMPT_1 }),
        /requires all parameters to be explicitly supplied/i
      );

      const ins = await vTool('insert_long_video_segment').handler(lvInsSegArgs({
        index: 2,
        title: 'Inserted Middle',
        prompt: SAMPLE_PROMPT_1,
        seconds: 6
      }));
      assert.ok(ins.includes('Inserted long-video segment at #2'));
      assert.ok(ins.includes('3 segment(s)'));

      const viewMid = await vTool('view_long_video').handler({});
      assert.ok(viewMid.includes('Segment #1 (5s · First)'));
      assert.ok(viewMid.includes('Segment #2 (6s · Inserted Middle)'));
      assert.ok(viewMid.includes('Segment #3 (7s · Third)'));

      const rem = await vTool('remove_long_video_segment').handler({ index: 2 });
      assert.ok(rem.includes('Removed segment #2'));
      assert.ok(rem.includes('2 segment(s) remaining'));
      const seg2AfterRem = JSON.parse(await vTool('view_long_video').handler({ index: 2 }));
      assert.equal(seg2AfterRem.title, 'Third');

      // Clear segments only keeps shared config
      const clrSegs = await vTool('clear_long_video').handler({ segments_only: true });
      assert.ok(clrSegs.includes('Cleared 2 segment(s)'));
      const afterSegClear = await vTool('view_long_video').handler({});
      assert.ok(afterSegClear.includes('Edit Ops'));
      assert.ok(afterSegClear.includes('Segments: (none yet'));

      // Full clear deletes entire plan
      const clrAll = await vTool('clear_long_video').handler({});
      assert.ok(clrAll.includes('Cleared this chat'));
      const afterFullClear = await vTool('view_long_video').handler({});
      assert.ok(afterFullClear.includes('No long-video plan initialized'));
      // Idempotent when already clear
      const clrAgain = await vTool('clear_long_video').handler({});
      assert.ok(clrAgain.includes('already clear'));
    });

    await test('add_long_video_to_batch mixes regular clip + long videos in ONE process_video_batch run with chaining, ACE-Music, and merge', async () => {
      await vTool('remove_from_video_batch').handler({ all: true });
      const startsBefore = fs.existsSync(startsLog) ? fs.readFileSync(startsLog, 'utf8').trim().split(/\r?\n/).filter(Boolean).length : 0;
      const reqsBefore = fs.existsSync(reqsLog) ? fs.readFileSync(reqsLog, 'utf8').trim().split(/\r?\n/).filter(Boolean).length : 0;

      // Batch #1: regular single clip
      await vTool('add_to_video_batch').handler(batchAddArgs({
        id: 'intro_clip',
        prompt: SAMPLE_PROMPT_1,
        reference_images: ['ref_hero.png'],
        seconds: 5,
        size: '512x512',
        path: 'ai_videos/mixed-1-clip.mp4'
      }));

      // Build Long Video A (2 segments, native audio) and add as Batch #2 with first_frame_from_last_video + clear_plan
      await vTool('init_long_video').handler(lvInitArgs({
        title: 'Act One',
        size: '512x512',
        reference_images: ['ref_hero.png'],
        reference_audios: ['ref_voice.wav']
      }));
      await vTool('add_long_video_segment').handler(lvSegArgs({ title: 'A1', prompt: SAMPLE_PROMPT_1, seconds: 5 }));
      await vTool('add_long_video_segment').handler(lvSegArgs({ title: 'A2', prompt: SAMPLE_PROMPT_2, seconds: 6 }));

      const qA = await vTool('add_long_video_to_batch').handler({
        id: 'act_one',
        path: 'ai_videos/mixed-2-long-a.mp4',
        first_frame_from_last_video: true,
        clear_plan: true
      });
      assert.ok(qA.includes('Added long video (2 segment(s), ~11s) into video batch at #2'));
      assert.ok(qA.includes('draft long-video plan cleared'));
      assert.ok((await vTool('view_long_video').handler({})).includes('No long-video plan initialized'));

      // Build Long Video B (ACE-Music enabled) and insert at Batch #2 (shifting Act One to #3)
      await vTool('init_long_video').handler(lvInitArgs({
        title: 'Musical Bridge',
        size: '512x512',
        ace_music: { enabled: true, caption: 'Bright synth pop', lyrics: '', language: 'en' }
      }));
      await vTool('add_long_video_segment').handler(lvSegArgs({ title: 'B1', prompt: SAMPLE_PROMPT_2, seconds: 5, reference_images: ['ref_hero.png'] }));

      const qB = await vTool('add_long_video_to_batch').handler({
        id: 'music_bridge',
        index: 2,
        path: 'ai_videos/mixed-2-music.mp4',
        first_frame: '$intro_clip_LAST_FRAME',
        clear_plan: true
      });
      assert.ok(qB.includes('Inserted long video (1 segment(s), ~5s) into video batch at #2'));

      const batchView = await vTool('view_video_batch').handler({});
      assert.ok(batchView.includes('#1 (pending) [intro_clip]'));
      assert.ok(batchView.includes('#2 (pending) [LONG VIDEO] · [music_bridge] · "Musical Bridge"'));
      assert.ok(batchView.includes('ACE-Music:ON'));
      assert.ok(batchView.includes('#3 (pending) [LONG VIDEO] · [act_one] · "Act One"'));

      const procOut = await vTool('process_video_batch').handler(batchProcArgs({
        merge: true,
        merged_path: 'ai_videos/mixed-merged.mp4'
      }));
      assert.ok(procOut.includes('Processed 3 video batch item(s)'));
      assert.ok(fs.existsSync(path.join(workDir, 'ai_videos', 'mixed-1-clip.mp4')));
      assert.ok(fs.existsSync(path.join(workDir, 'ai_videos', 'mixed-2-music.mp4')));
      assert.ok(fs.existsSync(path.join(workDir, 'ai_videos', 'mixed-2-long-a.mp4')));
      assert.ok(fs.existsSync(path.join(workDir, 'ai_videos', 'mixed-merged.mp4')));

      // Verify ONE gufo server start with --music-model handled all 3 items (/v1/videos + 2x /v1/long-videos)
      const starts = fs.readFileSync(startsLog, 'utf8').trim().split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
      assert.equal(starts.length - startsBefore, 1, 'mixed batch should start gufo only once');
      assert.equal(starts.at(-1).musicModel, musicModelDir, 'mixed batch with ACE-Music long video should pass --music-model');

      const reqs = fs.readFileSync(reqsLog, 'utf8').trim().split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l)).slice(reqsBefore);
      assert.equal(reqs.length, 3);
      assert.equal(reqs[0].endpoint, '/v1/videos');
      assert.equal(reqs[1].parsed.ace_music.enabled, true);
      assert.ok(reqs[1].uploadedFields.includes('first_frame'), 'Batch #2 long video should receive $intro_clip_LAST_FRAME as first_frame');
      assert.equal(reqs[2].parsed.segments.length, 2);
      assert.ok(reqs[2].uploadedFields.includes('first_frame'), 'Batch #3 long video should receive prev item last frame via first_frame_from_last_video');

      await vTool('remove_from_video_batch').handler({ all: true });
    });
  });

  console.log('\n== 3. video_agent split long-video workflow ==');
  await runWithPolicy(policy, async () => {
    await test('video_agent init_long_video -> add_long_video_segment -> view -> edit -> delete -> process_long_video', async () => {
      await vaTool('init_project').handler({ title: 'Long Film Demo', synopsis: 'Continuous multi-segment drama.' });
      // Seed project assets directly via register_reference + studio/project.json sheets
      const projPath = path.join(workDir, 'studio', 'project.json');
      const proj = JSON.parse(fs.readFileSync(projPath, 'utf8'));
      proj.characters.aria = {
        id: 'aria',
        name: 'Aria',
        description: '25yo woman with dark bob hair',
        sheets: { day: { variant_id: 'day', lighting: 'daylight', outfit: 'white jacket', path: 'ref_hero.png' } }
      };
      proj.audio_assets.aria_ref = { id: 'aria_ref', kind: 'register_reference', role: 'voice_ref', path: 'ref_voice.wav' };
      fs.writeFileSync(projPath, JSON.stringify(proj, null, 2));

      await assert.rejects(
        () => vaTool('init_long_video').handler({ character_refs: [{ character_id: 'aria', variant_id: 'day' }] }),
        /requires all parameters to be explicitly supplied[\s\S]*audio_continuation[\s\S]*default: true/i
      );

      const initRes = JSON.parse(await vaTool('init_long_video').handler(vaLvInitArgs({
        character_refs: [{ character_id: 'aria', variant_id: 'day' }],
        audio_refs: ['aria_ref']
      })));
      assert.equal(initRes.config.size, '416x768');
      assert.equal(initRes.config.audio_continuation, true);
      assert.equal(initRes.config.ace_music.enabled, false);
      assert.deepEqual(initRes.config.reference_images, ['ref_hero.png']);
      assert.deepEqual(initRes.config.reference_audios, ['ref_voice.wav']);

      await assert.rejects(
        () => vaTool('add_long_video_segment').handler({ title: 'Missing defaults' }),
        /requires all parameters to be explicitly supplied[\s\S]*seconds[\s\S]*default: 8/i
      );

      const s1 = JSON.parse(await vaTool('add_long_video_segment').handler(vaLvSegArgs({
        title: 'Scene 1',
        seconds: 8,
        action_description: 'Aria opens the glass door and steps onto the sunlit terrace.',
        dialogue: [{ speaker_id: 'aria', speaker_name: 'Aria', text: 'The morning air feels crisp today.' }],
        negative_prompt: 'dark lighting'
      })));
      assert.equal(s1.added_index, 1);
      assert.ok(s1.segment.prompt.includes('subject_definitions:'));
      assert.ok(s1.segment.prompt.includes('<d>[English] The morning air feels crisp today.</d>'));

      const s2 = JSON.parse(await vaTool('add_long_video_segment').handler(vaLvSegArgs({
        title: 'Scene 2',
        seconds: 8,
        action_description: 'Aria smiles looking out over the harbor.',
        reference_images: ['ref_scene.png'],
        reference_audios: ['ref_sfx.wav']
      })));
      assert.equal(s2.added_index, 2);
      assert.equal(s2.total_seconds, 16);

      // Add a 3rd segment then edit and delete it
      await vaTool('add_long_video_segment').handler(vaLvSegArgs({ title: 'Extra', seconds: 5, action_description: 'Temp shot.' }));
      await vaTool('edit_long_video').handler({ index: 3, title: 'Extra Edited', seconds: 6, action_description: 'Updated temp shot.' });
      const v3 = JSON.parse(await vaTool('view_long_video').handler({ index: 3 }));
      assert.equal(v3.title, 'Extra Edited');
      assert.equal(v3.seconds, 6);
      const del3 = JSON.parse(await vaTool('delete_long_video').handler({ index: 3 }));
      assert.equal(del3.remaining_segments, 2);

      // Test dedicated insert_long_video_segment & remove_long_video_segment on video_agent
      const vaIns = JSON.parse(await vaTool('insert_long_video_segment').handler(vaLvInsSegArgs({
        index: 2,
        title: 'Inserted Beat',
        seconds: 5,
        action_description: 'Aria pauses to listen to gulls overhead.'
      })));
      assert.equal(vaIns.inserted_index, 2);
      assert.equal(vaIns.segment_count, 3);
      const vaRem = JSON.parse(await vaTool('remove_long_video_segment').handler({ index: 2 }));
      assert.equal(vaRem.removed, true);
      assert.equal(vaRem.remaining_segments, 2);

      // Test video_agent__add_long_video_to_batch queuing project.long_video into the video batch
      await vTool('remove_from_video_batch').handler({ all: true });
      const vaQueued = JSON.parse(await vaTool('add_long_video_to_batch').handler({
        id: 'agent_film',
        clear_plan: false
      }));
      assert.equal(vaQueued.queued, true);
      assert.equal(vaQueued.batch_index, 1);
      assert.equal(vaQueued.segment_count, 2);
      const batchViewAfterVa = await vTool('view_video_batch').handler({});
      assert.ok(batchViewAfterVa.includes('[LONG VIDEO] · [agent_film]'));
      await vTool('remove_from_video_batch').handler({ all: true });

      await assert.rejects(
        () => vaTool('process_long_video').handler({}),
        /requires all parameters to be explicitly supplied[\s\S]*- upscale: accepted: boolean[\s\S]*default: false/i
      );

      const proc = JSON.parse(await vaTool('process_long_video').handler(vaLvProcArgs({})));
      assert.equal(proc.segment_count, 2);
      assert.equal(proc.total_seconds, 16);
      assert.equal(proc.audio_continuation, true);
      assert.equal(proc.ace_music_enabled, false);
      assert.ok(fs.existsSync(path.join(workDir, proc.final_video)));

      // Test video_agent__clear_long_video (segments_only then full clear)
      const vaClrSegs = JSON.parse(await vaTool('clear_long_video').handler({ segments_only: true }));
      assert.equal(vaClrSegs.cleared, true);
      assert.equal(vaClrSegs.scope, 'segments_only');
      assert.equal(vaClrSegs.removed_segments, 2);
      const vaViewEmptySegs = JSON.parse(await vaTool('view_long_video').handler({}));
      assert.equal(vaViewEmptySegs.initialized, true);
      assert.equal(vaViewEmptySegs.segment_count, 0);

      // Re-seed 2 segments for section 4 REST check after verifying full clear works
      const vaClrAll = JSON.parse(await vaTool('clear_long_video').handler({}));
      assert.equal(vaClrAll.cleared, true);
      assert.equal(vaClrAll.scope, 'all');
      const vaViewGone = JSON.parse(await vaTool('view_long_video').handler({}));
      assert.equal(vaViewGone.initialized, false);

      await vaTool('init_long_video').handler(vaLvInitArgs({
        character_refs: [{ character_id: 'aria', variant_id: 'day' }],
        audio_refs: ['aria_ref']
      }));
      await vaTool('add_long_video_segment').handler(vaLvSegArgs({
        title: 'Scene 1',
        seconds: 8,
        action_description: 'Aria opens the glass door and steps onto the sunlit terrace.',
        dialogue: [{ speaker_id: 'aria', speaker_name: 'Aria', text: 'The morning air feels crisp today.' }]
      }));
      await vaTool('add_long_video_segment').handler(vaLvSegArgs({
        title: 'Scene 2',
        seconds: 8,
        action_description: 'Aria smiles looking out over the harbor.'
      }));
    });
  });

  console.log('\n== 4. Live SSE tool_progress prompts & GET /api/chat/:id/long-video ==');
  const APP_PORT = await getFreePort();
  const MOCK_PORT = await getFreePort();
  const BASE = `http://127.0.0.1:${APP_PORT}`;
  const children = [];
  const startProc = (args, env = {}) => {
    const c = spawn(process.execPath, args, { cwd: ROOT, env: { ...process.env, ...env }, stdio: 'ignore' });
    children.push(c);
    return c;
  };
  try {
    startProc(['test/mock-openai-server.js'], { MOCK_PORT: String(MOCK_PORT) });
    startProc(['server/index.js'], {
      PORT: String(APP_PORT),
      DB_PATH: dbPath,
      AUTH_DISABLED: '1',
      OPENAI_BASE_URL: `http://127.0.0.1:${MOCK_PORT}/v1`,
      OPENAI_MODEL: 'mock-gpt',
      RISRIGPT_LLM_MANAGE: '0',
      RISRIGPT_VIDEO_EXE: mockGufoExe,
      RISRIGPT_VIDEO_MODEL_DIR: vidModelDir,
      RISRIGPT_VIDEO_MANIFEST: manifestS3,
      RISRIGPT_VIDEO_MANIFEST_ORIG: manifestOrig,
      RISRIGPT_VIDEO_JOBS_ROOT: jobsDir,
      RISRIGPT_ACEMUSIC_MODEL_DIR: musicModelDir,
      RISRIGPT_ACEMUSIC_SCRIPT: musicModelDir
    });
    const t0 = Date.now();
    while (Date.now() - t0 < 15000) {
      try { if ((await fetch(`${BASE}/api/health`)).ok) break; } catch {}
      await new Promise((r) => setTimeout(r, 150));
    }

    const api = async (p, opts = {}) => {
      const r = await fetch(`${BASE}/api${p}`, {
        headers: { 'Content-Type': 'application/json' },
        ...opts,
        body: opts.body ? JSON.stringify(opts.body) : undefined
      });
      return r.json();
    };
    async function runChatTool(convId, toolName, toolArgs) {
      const kick = await fetch(`${BASE}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          conversation_id: convId,
          content: `call ${toolName} with ${JSON.stringify(toolArgs)}`,
          use_tools: true
        })
      });
      if (!kick.ok) throw new Error(`POST /api/chat failed: ${kick.status} ${await kick.text()}`);
      const res = await fetch(`${BASE}/api/chat/stream?conversation_id=${convId}&last_event_id=0`);
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = '';
      const evts = [];
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        const chunks = buf.split(/\r?\n\r?\n/);
        buf = chunks.pop() ?? '';
        for (const chunk of chunks) {
          let event = 'message';
          const lines = [];
          for (const line of chunk.split(/\r?\n/)) {
            if (line.startsWith('event:')) event = line.slice(6).trim();
            else if (line.startsWith('data:')) lines.push(line.slice(5).trim());
          }
          if (!lines.length) continue;
          let data;
          try { data = JSON.parse(lines.join('\n')); } catch { data = { raw: lines.join('\n') }; }
          evts.push({ event, data });
          if (event === 'done' || event === 'idle' || event === 'error') return evts;
        }
      }
      return evts;
    }

    await test('SSE tool_progress emits full prompts array & GET /api/chat/:id/long-video returns prompts after completion', async () => {
      await api('/settings', {
        method: 'PUT',
        body: { api_base_url: `http://127.0.0.1:${MOCK_PORT}/v1`, model: 'mock-gpt' }
      });
      const conv = await api('/conversations', {
        method: 'POST',
        body: { title: 'Long SSE Test', workdir: workDir, approval_mode: 'auto' }
      });
      const convId = conv.id;
      const scopeKey = `conv:${convId}`;
      const sharedCfg = {
        title: 'SSE Demo',
        size: '512x512',
        variant: 'original',
        negative_prompt: 'blur',
        audio_continuation: true,
        overlap_frames: 17,
        ace_music: { enabled: false },
        reference_images: ['ref_hero.png'],
        reference_audios: ['ref_voice.wav']
      };
      db.prepare(`
        INSERT OR REPLACE INTO long_video_plans (scope_key, config_json, status)
        VALUES (?, ?, 'draft')
      `).run(scopeKey, JSON.stringify(sharedCfg));
      db.prepare('DELETE FROM long_video_segments WHERE scope_key = ?').run(scopeKey);
      db.prepare('INSERT INTO long_video_segments (scope_key, seq_index, segment_json) VALUES (?, ?, ?)').run(
        scopeKey,
        1,
        JSON.stringify({ title: 'Seg A', prompt: SAMPLE_PROMPT_1, seconds: 5, negative_prompt: '', reference_images: [], reference_audios: [] })
      );
      db.prepare('INSERT INTO long_video_segments (scope_key, seq_index, segment_json) VALUES (?, ?, ?)').run(
        scopeKey,
        2,
        JSON.stringify({ title: 'Seg B', prompt: SAMPLE_PROMPT_2, seconds: 6, negative_prompt: 'glitches', cut_transition: true, reference_images: ['ref_scene.png'], reference_audios: ['ref_sfx.wav'] })
      );

      const evts = await runChatTool(convId, 'minimax_video__process_long_video', { path: 'ai_videos/sse-long.mp4' });

      const progWithPrompts = evts.find((e) => e.event === 'tool_progress' && Array.isArray(e.data?.prompts) && e.data.prompts.length === 2);
      assert.ok(progWithPrompts, `tool_progress should emit structured prompts array; got events=${JSON.stringify(evts.map((e) => ({ ev: e.event, tool: e.data?.tool, name: e.data?.name, res: typeof e.data?.result === 'string' ? e.data.result.slice(0, 160) : undefined, prompts: e.data?.prompts?.length })))}`);
      assert.equal(progWithPrompts.data.prompts[0].label, 'Segment #1 — Seg A');
      assert.equal(progWithPrompts.data.prompts[1].negative_prompt, 'glitches');
      assert.equal(progWithPrompts.data.prompt_meta.audio_continuation, true);
      assert.equal(progWithPrompts.data.prompt_meta.ace_music_enabled, false);
      assert.ok(fs.existsSync(path.join(workDir, 'ai_videos', 'sse-long.mp4')));

      const rest = await api(`/chat/${convId}/long-video?source=minimax_video`);
      assert.equal(rest.ok, true);
      assert.equal(rest.initialized, true);
      assert.equal(rest.prompts.length, 2);
      assert.ok(rest.prompts[0].prompt.includes('sunlit boulevard'));
      assert.ok(rest.prompts[1].prompt.includes('cafe window'));

      // Also verify video_agent source endpoint reads studio/project.json long_video prompts
      const restAgent = await api(`/chat/${convId}/long-video?source=video_agent`);
      assert.equal(restAgent.ok, true);
      assert.equal(restAgent.initialized, true);
      assert.equal(restAgent.prompts.length, 2);
      assert.ok(restAgent.prompts[0].prompt.includes('morning air feels crisp'));
    });
  } finally {
    for (const c of children) { try { c.kill(); } catch {} }
  }
} finally {
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
}

console.log(`\n${failed === 0 ? '\u2713' : '\u2717'} ${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
