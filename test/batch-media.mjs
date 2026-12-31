/**
 * Integration tests for `qwen_image__generate_images_batch` and
 * `minimax_video__generate_videos_batch`:
 *   - Runs all batch items against ONE gufo server instance (no restarts between items)
 *   - Chains previous outputs ($PREV, $ITEM_0, use_prev_output)
 *   - Chains previous video's last frame (use_prev_last_frame, $PREV_LAST_FRAME)
 *   - Merges all generated clips into a single combined MP4 via ffmpeg
 *
 * Run: node test/batch-media.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'risrigpt-batch-'));
const dbPath = path.join(tmpDir, 'test.db');
const workDir = path.join(tmpDir, 'workspace');
const imgModelDir = path.join(tmpDir, 'img-model');
const vidModelDir = path.join(tmpDir, 'vid-model');
const upscalerDir = path.join(tmpDir, 'upscaler-seedvr2');
const jobsDir = path.join(tmpDir, 'jobs');
const manifestPath = path.join(vidModelDir, 'manifest.json');
const imgStartsLog = path.join(tmpDir, 'img-starts.log');
const imgArgsLog = path.join(tmpDir, 'img-args.log');
const imgReqsLog = path.join(tmpDir, 'img-reqs.log');
const vidStartsLog = path.join(tmpDir, 'vid-starts.log');
const vidReqsLog = path.join(tmpDir, 'vid-reqs.log');
const vidCancelLog = path.join(tmpDir, 'vid-cancels.log');
const vidPauseLog = path.join(tmpDir, 'vid-pauses.log');
const vidResumeLog = path.join(tmpDir, 'vid-resumes.log');
const vidDelayFile = path.join(tmpDir, 'vid-delay.txt');
const vidUpscalesLog = path.join(tmpDir, 'vid-upscales.log');

fs.mkdirSync(workDir, { recursive: true });
fs.mkdirSync(imgModelDir, { recursive: true });
fs.mkdirSync(vidModelDir, { recursive: true });
fs.mkdirSync(upscalerDir, { recursive: true });
fs.mkdirSync(jobsDir, { recursive: true });
fs.writeFileSync(path.join(imgModelDir, 'model_index.json'), '{}');
fs.writeFileSync(path.join(vidModelDir, 'model_index.json'), '{}');
fs.writeFileSync(path.join(upscalerDir, 'seedvr2_ema_3b_bf16.safetensors'), 'stub');
fs.writeFileSync(path.join(upscalerDir, 'ema_vae_fp16.safetensors'), 'stub');
fs.writeFileSync(manifestPath, '{}');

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

const samplePngB64 = makeColorPng(200, 90, 90).toString('base64');

// Generate a real 0.4s MP4 using ffmpeg for the mock video server so extractVideoFrame + merge work for real!
const realClipPath = path.join(tmpDir, 'stub.mp4');
execFileSync('ffmpeg', [
  '-y', '-hide_banner', '-loglevel', 'error',
  '-f', 'lavfi', '-i', 'testsrc=duration=0.4:size=64x64:rate=10',
  '-pix_fmt', 'yuv420p', realClipPath
], { windowsHide: true });

const realUpscaledClipPath = path.join(tmpDir, 'stub-upscaled.mp4');
execFileSync('ffmpeg', [
  '-y', '-hide_banner', '-loglevel', 'error',
  '-f', 'lavfi', '-i', 'testsrc=duration=0.4:size=128x128:rate=10',
  '-pix_fmt', 'yuv420p', realUpscaledClipPath
], { windowsHide: true });

// Mock gufo binary supporting `serve image`, `serve ... video`, and one-shot `video` upscale
const mockGufoScript = path.join(tmpDir, 'mock-gufo.mjs');
fs.writeFileSync(mockGufoScript, `
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
if (args[0] === 'video') {
  const argVal = (flag) => {
    const idx = args.indexOf(flag);
    return idx >= 0 && args[idx + 1] ? args[idx + 1] : '';
  };
  const outPath = argVal('--output');
  const preset = argVal('--preset');
  const steps = argVal('--steps');
  const variant = args[args.length - 1] || '';
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.copyFileSync(${JSON.stringify(realUpscaledClipPath)}, outPath);
  fs.appendFileSync(${JSON.stringify(vidUpscalesLog)}, JSON.stringify({ variant, preset, steps, outPath }) + '\\n');
  console.log('[mock-seedvr2] Upscaled 100%');
  process.exit(0);
}
let port = 19992;
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--port' && args[i + 1]) port = Number(args[i + 1]);
}
const isVideo = args.includes('video');
fs.appendFileSync(isVideo ? ${JSON.stringify(vidStartsLog)} : ${JSON.stringify(imgStartsLog)}, 'start\\n');
if (!isVideo) fs.appendFileSync(${JSON.stringify(imgArgsLog)}, JSON.stringify(args) + '\\n');

let seq = 0;
const jobs = new Map();
const clipBuf = fs.readFileSync(${JSON.stringify(realClipPath)});

const srv = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  if (req.method === 'GET' && url.pathname === '/ready') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ ok: true }));
  }
  if (!isVideo && req.method === 'POST' && (url.pathname === '/v1/images/generations' || url.pathname === '/v1/images/edits')) {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks).toString('utf8');
    const ct = String(req.headers['content-type'] || '');
    let size = null;
    let hasTeacacheField = false;
    if (ct.includes('application/json')) {
      try {
        const parsed = JSON.parse(body);
        size = parsed.size ?? null;
        hasTeacacheField = 'enable_teacache' in parsed || 'teacache' in parsed;
      } catch {}
    } else {
      const m = body.match(/name="size"\\r\\n\\r\\n([\\s\\S]*?)\\r\\n--/);
      size = m ? m[1] : null;
      hasTeacacheField = /name="(enable_teacache|teacache)"/.test(body);
    }
    fs.appendFileSync(${JSON.stringify(imgReqsLog)}, JSON.stringify({ path: url.pathname, size, hasTeacacheField }) + '\\n');
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ data: [{ b64_json: ${JSON.stringify(samplePngB64)} }] }));
  }
  if (isVideo && req.method === 'POST' && url.pathname === '/v1/videos') {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks).toString('utf8');
    const ct = String(req.headers['content-type'] || '');
    if (ct.includes('application/json')) {
      const j = JSON.parse(body);
      fs.appendFileSync(${JSON.stringify(vidReqsLog)}, JSON.stringify({
        hasFirstFrame: false,
        hasLastFrame: false,
        hasRef0: false,
        hasRef1: false,
        hasRef2: false,
        size: j.size ?? null,
        seconds: j.seconds != null ? String(j.seconds) : null,
        steps: j.steps != null ? String(j.steps) : null,
        cfg_scale: j.gufo?.cfg_scale != null ? String(j.gufo.cfg_scale) : null,
        disable_teacache: j.gufo?.disable_teacache ?? null,
        negative_prompt: j.negative_prompt ?? null,
        prompt: j.prompt ?? null
      }) + '\\n');
    } else {
      const field = (name) => {
        const m = body.match(new RegExp('name="' + name + '"\\\\r\\\\n\\\\r\\\\n([\\\\s\\\\S]*?)\\\\r\\\\n--'));
        return m ? m[1] : null;
      };
      const gufoRaw = field('gufo');
      const gufo = gufoRaw ? JSON.parse(gufoRaw) : {};
      fs.appendFileSync(${JSON.stringify(vidReqsLog)}, JSON.stringify({
        hasFirstFrame: body.includes('name="first_frame"'),
        hasLastFrame: body.includes('name="last_frame"'),
        hasRef0: body.includes('name="reference_0"'),
        hasRef1: body.includes('name="reference_1"'),
        hasRef2: body.includes('name="reference_2"'),
        size: field('size'),
        seconds: field('seconds'),
        steps: field('steps'),
        cfg_scale: gufo.cfg_scale != null ? String(gufo.cfg_scale) : field('cfg_scale'),
        disable_teacache: gufo.disable_teacache ?? null,
        negative_prompt: field('negative_prompt'),
        prompt: field('prompt')
      }) + '\\n');
    }
    const id = 'bvid_' + (++seq);
    let delayMs = 0;
    try { delayMs = Number(fs.readFileSync(${JSON.stringify(vidDelayFile)}, 'utf8').trim()) || 0; } catch {}
    jobs.set(id, { id, readyAt: Date.now() + delayMs, remainingMs: delayMs, paused: false, cancelled: false });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ id, status: delayMs > 0 ? 'in_progress' : 'completed', progress: delayMs > 0 ? 15 : 100 }));
  }
  const mPause = /^\\/v1\\/videos\\/([^/]+)\\/pause$/.exec(url.pathname);
  if (isVideo && mPause && req.method === 'POST') {
    const j = jobs.get(mPause[1]);
    if (j && !j.paused) {
      j.paused = true;
      j.remainingMs = Math.max(200, j.readyAt - Date.now());
    }
    fs.appendFileSync(${JSON.stringify(vidPauseLog)}, mPause[1] + '\\n');
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ id: mPause[1], status: 'paused', progress: 45, checkpoint_stage: 'denoising', checkpoint_step: 12, checkpoint_total: 30 }));
  }
  const mResume = /^\\/v1\\/videos\\/([^/]+)\\/resume$/.exec(url.pathname);
  if (isVideo && mResume && req.method === 'POST') {
    const j = jobs.get(mResume[1]);
    if (j) {
      j.paused = false;
      j.readyAt = Date.now() + Math.min(300, j.remainingMs || 200);
    }
    fs.appendFileSync(${JSON.stringify(vidResumeLog)}, mResume[1] + '\\n');
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ id: mResume[1], status: 'queued', progress: 45, checkpoint_stage: 'denoising', checkpoint_step: 12, checkpoint_total: 30 }));
  }
  const mStatus = /^\\/v1\\/videos\\/([^/]+)$/.exec(url.pathname);
  if (isVideo && mStatus && req.method === 'DELETE') {
    const j = jobs.get(mStatus[1]);
    if (j) j.cancelled = true;
    fs.appendFileSync(${JSON.stringify(vidCancelLog)}, mStatus[1] + '\\n');
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ id: mStatus[1], deleted: true }));
  }
  if (isVideo && mStatus && req.method === 'GET') {
    const j = jobs.get(mStatus[1]);
    if (j && j.paused) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({
        id: mStatus[1],
        status: 'paused',
        progress: 45,
        checkpoint_stage: 'denoising',
        checkpoint_step: 12,
        checkpoint_total: 30
      }));
    }
    const done = !j || Date.now() >= j.readyAt;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({
      id: mStatus[1],
      status: done ? 'completed' : 'in_progress',
      progress: done ? 100 : 45,
      checkpoint_stage: done ? 'done' : 'denoising'
    }));
  }
  const mContent = /^\\/v1\\/videos\\/([^/]+)\\/content$/.exec(url.pathname);
  if (isVideo && mContent && req.method === 'GET') {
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
process.env.RISRIGPT_IMAGE_EXE = mockGufoExe;
process.env.RISRIGPT_VIDEO_EXE = mockGufoExe;
process.env.RISRIGPT_IMAGE_MODEL_DIR = imgModelDir;
process.env.RISRIGPT_VIDEO_MODEL_DIR = vidModelDir;
process.env.RISRIGPT_VIDEO_MANIFEST = manifestPath;
process.env.RISRIGPT_VIDEO_MANIFEST_ORIG = manifestPath;
process.env.RISRIGPT_VIDEO_JOBS_ROOT = jobsDir;
process.env.RISRIGPT_UPSCALER_DIR = upscalerDir;

const { initDb } = await import('../server/db.js');
initDb();
const { runWithTurnContext } = await import('../server/services/chatService.js');
const { BUILTIN_SERVERS } = await import('../server/services/builtin/index.js');
const { runWithPolicy, describeCall } = await import('../server/services/builtin/policy.js');
const {
  formatMiniMaxH3Prompt,
  buildVideoRequest,
  extractVideoFrame,
  exportIntermediateClip,
  mergeVideoFiles,
  requestBatchPause,
  getVideoBatchStatus,
  buildDefaultVideoParams,
  GENERATE_VIDEO_PARAM_SPECS,
  EDIT_VIDEO_PARAM_SPECS,
  ADD_VIDEO_BATCH_PARAM_SPECS,
  INSERT_VIDEO_BATCH_PARAM_SPECS,
  PROCESS_VIDEO_BATCH_PARAM_SPECS
} = await import('../server/services/builtin/videoServer.js');

const {
  buildDefaultImageParams,
  GENERATE_IMAGE_BATCH_ITEM_PARAM_SPECS
} = await import('../server/services/builtin/imageServer.js');

const imgBatchItemArgs = (ov = {}) => buildDefaultImageParams(GENERATE_IMAGE_BATCH_ITEM_PARAM_SPECS, ov);
const genArgs = (ov = {}) => buildDefaultVideoParams(GENERATE_VIDEO_PARAM_SPECS, ov);
const editArgs = (ov = {}) => buildDefaultVideoParams(EDIT_VIDEO_PARAM_SPECS, ov);
const addArgs = (ov = {}) => buildDefaultVideoParams(ADD_VIDEO_BATCH_PARAM_SPECS, ov);
const insArgs = (ov = {}) => buildDefaultVideoParams(INSERT_VIDEO_BATCH_PARAM_SPECS, ov);
const procArgs = (ov = {}) => buildDefaultVideoParams(PROCESS_VIDEO_BATCH_PARAM_SPECS, ov);

let passed = 0;
let failed = 0;
function check(label, ok, extra = '') {
  if (ok) { passed++; console.log(`  \u2713 ${label}`); }
  else { failed++; console.log(`  \u2717 ${label}${extra ? `\n      ${String(extra).split('\n').join('\n      ')}` : ''}`); }
}

const policy = { approval_mode: 'auto', file_access: 'restricted', shell_access: 'restricted', workdir: workDir };

try {
  console.log('\n== 1. Two-step batch tool registration, old tool removal, & describeCall ==');
  const imgBatchTool = BUILTIN_SERVERS.qwen_image.tools.find((t) => t.name === 'generate_images_batch');
  const legacyVidBatchTool = BUILTIN_SERVERS.minimax_video.tools.find((t) => t.name === 'generate_videos_batch');
  const addBatchTool = BUILTIN_SERVERS.minimax_video.tools.find((t) => t.name === 'add_to_video_batch');
  const insertBatchTool = BUILTIN_SERVERS.minimax_video.tools.find((t) => t.name === 'insert_to_video_batch');
  const viewBatchTool = BUILTIN_SERVERS.minimax_video.tools.find((t) => t.name === 'view_video_batch');
  const removeBatchTool = BUILTIN_SERVERS.minimax_video.tools.find((t) => t.name === 'remove_from_video_batch');
  const processBatchTool = BUILTIN_SERVERS.minimax_video.tools.find((t) => t.name === 'process_video_batch');
  check('qwen_image__generate_images_batch registered', !!imgBatchTool);
  check('legacy minimax_video__generate_videos_batch removed altogether', !legacyVidBatchTool);
  check('all 5 two-step video batch tools registered (add, insert, view, remove, process)',
    !!addBatchTool && !!insertBatchTool && !!viewBatchTool && !!removeBatchTool && !!processBatchTool && viewBatchTool.readOnly === true);

  const genVideoTool = BUILTIN_SERVERS.minimax_video.tools.find((t) => t.name === 'generate_video');
  const editVideoTool = BUILTIN_SERVERS.minimax_video.tools.find((t) => t.name === 'edit_video');
  const itemProps = addBatchTool.inputSchema.properties;
  check('add_to_video_batch declares single-item canonical params without duplicate/redundant aliases',
    addBatchTool.inputSchema.required.includes('prompt')
    && !('items' in itemProps)
    && ['id', 'prompt', 'reference_images', 'first_frame', 'first_frame_from_last_video', 'last_frame', 'last_frame_from_last_video', 'pose_continuation_image', 'path', 'seconds', 'size', 'steps', 'cfg_scale'].every((k) => k in itemProps)
    && !('cfg' in itemProps)
    && !('resolution' in itemProps)
    && !('duration' in itemProps)
    && !('disable_teacache' in itemProps)
    && !('preset' in itemProps)
    && !('frames' in itemProps)
    && !('high_quality' in itemProps)
    && !('use_prev_pose_continuation' in itemProps)
    && !('use_prev_last_frame' in itemProps)
    && ['first_frame', 'first_frame_from_last_video', 'last_frame', 'last_frame_from_last_video'].every((k) =>
      k in insertBatchTool.inputSchema.properties
      && k in genVideoTool.inputSchema.properties
      && k in editVideoTool.inputSchema.properties)
    && !('use_prev_last_frame' in insertBatchTool.inputSchema.properties)
    && !('use_prev_last_frame' in genVideoTool.inputSchema.properties)
    && !('use_prev_last_frame' in editVideoTool.inputSchema.properties)
    && !('subject_definitions' in itemProps)
    && !('summary' in itemProps)
    && !('retention_analysis' in itemProps)
    && !('detailed_description' in itemProps)
    && !('integrated_multimodal_description' in itemProps)
    && !('overall_soundscape' in itemProps)
    && !('non_diegetic_music' in itemProps));

  const formattedSingle = formatMiniMaxH3Prompt({
    prompt: 'subject_definitions: None.\nsummary: [text-to-video] Sunset ocean.\nretention_analysis: None.\ndetailed_description: Cinematic style.\n[Shot 1] Wide shot, sunset over calm ocean.\noverall_soundscape: Gentle waves lapping.\nnon_diegetic_music: Slow acoustic guitar.'
  });
  check('formatMiniMaxH3Prompt normalizes 6 Ref2VA sections into header:\\nbody separated by \\n\\n',
    formattedSingle === 'subject_definitions:\nNone.\n\nsummary:\n[text-to-video] Sunset ocean.\n\nretention_analysis:\nNone.\n\ndetailed_description:\nCinematic style.\n[Shot 1] Wide shot, sunset over calm ocean.\n\noverall_soundscape:\nGentle waves lapping.\n\nnon_diegetic_music:\nSlow acoustic guitar.',
    formattedSingle);

  await runWithPolicy(policy, async () => {
    const refImg = path.join(workDir, 'ref-alias.png');
    const poseImg = path.join(workDir, 'pose-ref.png');
    fs.writeFileSync(refImg, Buffer.from(samplePngB64, 'base64'));
    fs.writeFileSync(poseImg, Buffer.from(samplePngB64, 'base64'));
    const built = buildVideoRequest({
      prompt: formattedSingle,
      resolution: '320x576',
      duration: 10,
      steps: 12,
      cfg: 3.5,
      ref_images: ['ref-alias.png'],
      pose_continuation_image: 'pose-ref.png'
    });
    check('buildVideoRequest maps resolution/duration/cfg/ref_images & pose_continuation_image accurately',
      built.payload.size === '320x576'
      && built.payload.seconds === 10
      && built.payload.steps === 12
      && built.payload.gufo?.cfg_scale === 3.5
      && built.files.some((f) => f.field === 'reference_0')
      && built.files.some((f) => f.field === 'reference_1')
      && built.payload.prompt.includes('<Picture 2> is the pose continuation reference'),
      JSON.stringify({ payload: built.payload, fileFields: built.files.map((f) => f.field) }));
  });

  const dImg = describeCall('qwen_image__generate_images_batch', { items: [{ prompt: 'one' }, { prompt: 'two' }] });
  const dAdd = describeCall('minimax_video__add_to_video_batch', { prompt: 'a', pose_continuation_image: 'pose-ref.png', first_frame_from_last_video: true });
  const dGenLast = describeCall('minimax_video__generate_video', { prompt: 'a', last_frame_from_last_video: true });
  const dIns = describeCall('minimax_video__insert_to_video_batch', { index: 2, prompt: 'b' });
  const dProc = describeCall('minimax_video__process_video_batch', { merge: true });
  check('describeCall formats image batch, separate frame flags, & new video batch queue tools',
    dImg.title.includes('2 images')
    && dAdd.title.includes('Add 1 clip') && dAdd.extra.includes('pose_continuation') && dAdd.extra.includes('first_frame_from_last_video')
    && dGenLast.extra.includes('last_frame_from_last_video') && !dGenLast.extra.includes('first_frame')
    && dIns.title.includes('#2')
    && dProc.title.includes('Process video batch') && dProc.extra.includes('merged MP4'));

  await runWithPolicy(policy, async () => {
    let itemsArrErr = null;
    try { await addBatchTool.handler({ items: [{ prompt: 'a' }] }); } catch (e) { itemsArrErr = e; }
    check('add_to_video_batch rejects "items" array (enforces 1 item per call)',
      itemsArrErr && /ONE video item/i.test(itemsArrErr.message), itemsArrErr?.message);

    let addMissingErr = null;
    try { await addBatchTool.handler({ prompt: 'Missing defaults' }); } catch (e) { addMissingErr = e; }
    check('add_to_video_batch rejects missing default parameters with accepted values & defaults',
      addMissingErr
      && addMissingErr.message.includes('requires all parameters to be explicitly supplied')
      && addMissingErr.message.includes('- size')
      && addMissingErr.message.includes('- seconds')
      && addMissingErr.message.includes('accepted:')
      && addMissingErr.message.includes('default:'),
      addMissingErr?.message);

    let procMissingErr = null;
    try { await processBatchTool.handler({ merge: true }); } catch (e) { procMissingErr = e; }
    check('process_video_batch rejects missing default parameters with accepted values & defaults',
      procMissingErr
      && procMissingErr.message.includes('requires all parameters to be explicitly supplied')
      && procMissingErr.message.includes('- upscale')
      && procMissingErr.message.includes('default: false')
      && procMissingErr.message.includes('- size')
      && procMissingErr.message.includes('default: "512x512"'),
      procMissingErr?.message);

    let picErr = null;
    try {
      await addBatchTool.handler(addArgs({
        prompt: 'At 0.00 seconds, <Picture 1> is referenced. [Shot 1] A car.'
      }));
    } catch (e) { picErr = e; }
    check('rejects <Picture 1> in batch item when no ref image/first_frame/pose_continuation is attached',
      picErr && /no image\/index was attached/i.test(picErr.message), picErr?.message);
  });

  console.log('\n== 2. Image batch runs 3 items on ONE gufo session with prev refs & 1280x800 default ==');
  await runWithPolicy(policy, async () => {
    let imgBatchMissingTopErr = null;
    try {
      await imgBatchTool.handler({ items: [{ prompt: 'missing defaults' }] });
    } catch (e) {
      imgBatchMissingTopErr = e;
    }
    let imgBatchMissingErr = null;
    try {
      await imgBatchTool.handler({ enable_teacache: false, items: [{ prompt: 'missing defaults' }] });
    } catch (e) {
      imgBatchMissingErr = e;
    }
    check('generate_images_batch rejects missing top-level enable_teacache and items missing default parameters',
      imgBatchMissingTopErr
      && imgBatchMissingTopErr.message.includes('- enable_teacache: accepted: boolean (true | false) | default: false')
      && imgBatchMissingErr
      && imgBatchMissingErr.message.includes('items[0] is missing')
      && imgBatchMissingErr.message.includes('- size: accepted:')
      && imgBatchMissingErr.message.includes('default: "1280x800"')
      && imgBatchMissingErr.message.includes('- background: accepted:'),
      `${imgBatchMissingTopErr?.message}\n---\n${imgBatchMissingErr?.message}`);

    const out = await imgBatchTool.handler({
      enable_teacache: false,
      items: [
        imgBatchItemArgs({ prompt: 'first shot', path: 'ai_images/b1.png' }),
        imgBatchItemArgs({ prompt: 'edit previous', use_prev_output: true, path: 'ai_images/b2.png' }),
        imgBatchItemArgs({ prompt: 'combine <image1> and <image2>', images: ['$ITEM_0', '$PREV'], path: 'ai_images/b3.png' })
      ]
    });
    const imgStarts = fs.readFileSync(imgStartsLog, 'utf8').trim().split(/\r?\n/).filter(Boolean);
    const imgArgs = fs.readFileSync(imgArgsLog, 'utf8').trim().split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
    const imgReqs = fs.readFileSync(imgReqsLog, 'utf8').trim().split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
    check('image gufo server started ONCE for all 3 items with --teacache=false',
      imgStarts.length === 1 && imgArgs.length === 1 && imgArgs[0].includes('--teacache=false'),
      `starts=${imgStarts.length} args=${JSON.stringify(imgArgs)}`);
    check('all 3 image batch requests sent default resolution 1280x800 without teacache body field',
      imgReqs.length === 3 && imgReqs.every((r) => r.size === '1280x800' && r.hasTeacacheField === false),
      JSON.stringify(imgReqs));

    await imgBatchTool.handler({
      enable_teacache: true,
      items: [
        imgBatchItemArgs({ prompt: 'teacache enabled shot', path: 'ai_images/b-tc-on.png' })
      ]
    });
    const imgArgsAfterOn = fs.readFileSync(imgArgsLog, 'utf8').trim().split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
    check('generate_images_batch with enable_teacache=true spawns gufo with --teacache=true',
      imgArgsAfterOn.length === 2 && imgArgsAfterOn[1].includes('--teacache=true'),
      JSON.stringify(imgArgsAfterOn));
    check('all 3 batch images created in ai_images/',
      fs.existsSync(path.join(workDir, 'ai_images', 'b1.png'))
      && fs.existsSync(path.join(workDir, 'ai_images', 'b2.png'))
      && fs.existsSync(path.join(workDir, 'ai_images', 'b3.png')),
      out);
  });

  console.log('\n== 3. Two-step video batch queue (add/insert/view/remove), per-chat isolation, index refs, pose continuation, & process ==');
  const workDir2 = path.join(tmpDir, 'work-chat-2');
  fs.mkdirSync(workDir2, { recursive: true });
  const policy2 = { approval_mode: 'auto', file_access: 'restricted', shell_access: 'restricted', workdir: workDir2 };

  await runWithPolicy(policy, async () => {
    const p1 = 'subject_definitions: None.\nsummary: [text-to-video] Opening scene.\nretention_analysis: None.\ndetailed_description: Live-action style.\n[Shot 1] Opening scene.\noverall_soundscape: Wind.\nnon_diegetic_music: N/A';
    const p2 = 'subject_definitions:\n<Picture 1> is the first frame of [Shot 1].\nsummary:\n[keyframe completion] Continues from last frame.\nretention_analysis:\n<Picture 1> ([Shot 1] first frame): fully_preserved - opening state.\ndetailed_description:\nLive-action style.\n[Shot 1] The shot begins from <Picture 1> and pushes in slowly.\noverall_soundscape:\nWind.\nnon_diegetic_music:\nN/A';
    const pTemp = 'subject_definitions: None.\nsummary: [text-to-video] Temp clip to remove.\nretention_analysis: None.\ndetailed_description: Style.\n[Shot 1] Temp.\noverall_soundscape: Wind.\nnon_diegetic_music: N/A';
    const p3 = 'subject_definitions:\n<Subject 1> is the car in <Picture 1>.\n<Picture 2> is a reference from clip 2.\n<Picture 3> is the pose continuation from clip 1.\n<Picture 4> is the first frame of [Shot 1].\n<Picture 5> is the last frame of [Shot 1].\nsummary:\n[reference generation + keyframe completion] Uses index refs in all 4 fields.\nretention_analysis:\n<Subject 1> (appears in [Shot 1]): fully_preserved - car appearance.\ndetailed_description:\nLive-action style.\n[Shot 1] Begins from <Picture 4> with <Subject 1> continuing pose <Picture 3> to <Picture 5>.\noverall_soundscape:\nWind.\nnon_diegetic_music:\nN/A';

    const rAdd1 = await addBatchTool.handler(addArgs({ id: 'clip_one', prompt: p1, size: '320x576', seconds: 10, steps: 10, cfg_scale: 3, path: 'ai_videos/v1.mp4' }));
    const rAdd3 = await addBatchTool.handler(addArgs({
      id: 'clip_three',
      prompt: p3,
      reference_images: ['ref-alias.png', 2],
      pose_continuation_image: '#1',
      first_frame: '$ITEM_1_LAST_FRAME',
      last_frame: 2,
      seconds: 5,
      size: '320x576',
      steps: 30,
      cfg_scale: 1,
      path: 'ai_videos/v3.mp4'
    }));
    const rIns2 = await insertBatchTool.handler(insArgs({ index: 2, id: 'clip_two', prompt: p2, first_frame_from_last_video: true, path: 'ai_videos/v2.mp4' }));
    const rInsTemp = await insertBatchTool.handler(insArgs({ index: 2, id: 'clip_temp', prompt: pTemp, path: 'ai_videos/temp.mp4' }));
    const viewMid = await viewBatchTool.handler({});
    const rRemTemp = await removeBatchTool.handler({ index: 2 });
    const viewAfter = await viewBatchTool.handler({});

    check('add_to_video_batch, insert_to_video_batch, view_video_batch, & remove_from_video_batch manage 1-based serial indices cleanly',
      rAdd1.includes('#1')
      && rAdd3.includes('#2')
      && rIns2.includes('#2')
      && rInsTemp.includes('#2')
      && viewMid.includes('#2 (pending) [clip_temp]')
      && viewMid.includes('#3 (pending) [clip_two]')
      && viewMid.includes('#4 (pending) [clip_three]')
      && rRemTemp.includes('Removed item #2')
      && !viewAfter.includes('[clip_temp]')
      && viewAfter.includes('#1 (pending) [clip_one]')
      && viewAfter.includes('#2 (pending) [clip_two]')
      && viewAfter.includes('#3 (pending) [clip_three]'),
      JSON.stringify({ rAdd1, rIns2, rRemTemp, viewAfter }));

    // Verify per-chat isolation
    await runWithPolicy(policy2, async () => {
      const otherView = await viewBatchTool.handler({});
      check('video batch queue is strictly isolated per chat',
        otherView.includes('queue is empty') && !otherView.includes('clip_one'),
        otherView);
    });

    const out = await processBatchTool.handler(procArgs({
      enable_teacache: true,
      size: '512x512',
      seconds: 5,
      steps: 8,
      cfg_scale: 5,
      merge: true,
      merged_path: 'ai_videos/merged.mp4'
    }));
    const topProps = processBatchTool.inputSchema.properties;
    check('process_video_batch schema exposes canonical merge/upscale/defaults cleanly without duplicates',
      ['upscale', 'upscale_model', 'upscale_scale', 'merge', 'merged_path', 'intermediate_codec', 'seconds', 'size', 'steps', 'cfg_scale', 'enable_teacache', 'ref_token_upscale', 'dense_attention'].every((k) => k in topProps)
      && ['duration', 'resolution', 'cfg', 'disable_teacache', 'preset', 'frames', 'high_quality'].every((k) => !(k in topProps)));

    const vidStarts = fs.readFileSync(vidStartsLog, 'utf8').trim().split(/\r?\n/).filter(Boolean);
    const reqs = fs.readFileSync(vidReqsLog, 'utf8').trim().split(/\r?\n/).map((l) => JSON.parse(l));
    const mergedAbs = path.join(workDir, 'ai_videos', 'merged.mp4');
    check('process_video_batch starts gufo ONCE for all 3 queued clips', vidStarts.length === 1, `starts=${vidStarts.length}`);
    check('item overrides, cfg=1/cfg=3, enable_teacache=true, & Ref2VA 6-section prompt forwarded accurately',
      reqs.length === 3
      && reqs[0].size === '320x576' && reqs[0].seconds === '10' && reqs[0].steps === '10' && reqs[0].cfg_scale === '3'
      && reqs[0].disable_teacache === false
      && reqs[0].prompt?.includes('\n\nsummary:\n')
      && reqs[0].prompt?.includes('\n\nretention_analysis:\n')
      && reqs[0].prompt?.includes('\n\ndetailed_description:\n')
      && reqs[0].prompt?.includes('\n\noverall_soundscape:\n')
      && reqs[0].prompt?.includes('\n\nnon_diegetic_music:\n')
      && reqs[1].size === '512x512' && reqs[1].seconds === '5' && reqs[1].cfg_scale === '5' && reqs[1].disable_teacache === false
      && reqs[2].size === '320x576' && reqs[2].seconds === '5' && reqs[2].steps === '30' && reqs[2].cfg_scale === null && reqs[2].disable_teacache === false,
      JSON.stringify(reqs));
    check('index references work in reference_images, first_frame, last_frame, AND pose_continuation_image',
      reqs.length === 3
      && !reqs[0].hasFirstFrame
      && reqs[1].hasFirstFrame
      && reqs[2].hasFirstFrame
      && reqs[2].hasLastFrame
      && reqs[2].hasRef0
      && reqs[2].hasRef1
      && reqs[2].hasRef2
      && out.includes('[clip_one]'),
      JSON.stringify({ reqs, out }));
    check('all 3 clips AND merged.mp4 exist and merged.mp4 is larger than single clip',
      fs.existsSync(path.join(workDir, 'ai_videos', 'v1.mp4'))
      && fs.existsSync(path.join(workDir, 'ai_videos', 'v2.mp4'))
      && fs.existsSync(path.join(workDir, 'ai_videos', 'v3.mp4'))
      && fs.existsSync(mergedAbs)
      && fs.statSync(mergedAbs).size > fs.statSync(realClipPath).size,
      out);
    check('.tmp/ stores extracted lossless PNG chaining frames',
      fs.existsSync(path.join(workDir, '.tmp')) && fs.readdirSync(path.join(workDir, '.tmp')).some((f) => f.endsWith('.png')));

    // Video file passed directly to pose_continuation_image auto-extracts lossless .png last frame
    await removeBatchTool.handler({ all: true });
    fs.writeFileSync(vidReqsLog, '');
    await addBatchTool.handler(addArgs({
      id: 'video_pose_clip',
      prompt: 'subject_definitions:\n<Subject 1> in <Picture 1>.\nsummary:\n[reference generation] Video pose continuation.\nretention_analysis:\n<Subject 1>: fully_preserved - ok.\ndetailed_description:\nVertical style.\n[Shot 1] <Subject 1> continues pose.\noverall_soundscape:\nRoom tone.\nnon_diegetic_music:\nN/A',
      reference_images: ['ref-alias.png'],
      pose_continuation_image: 'ai_videos/v1.mp4',
      path: 'ai_videos/v_pose.mp4'
    }));
    await processBatchTool.handler(procArgs({
      seconds: 7,
      size: '320x576',
      steps: 20,
      cfg_scale: 2.5,
      negative_prompt: 'waxy skin, text',
      merge: false
    }));
    const poseReqs = fs.readFileSync(vidReqsLog, 'utf8').trim().split(/\r?\n/).map((l) => JSON.parse(l));
    check('video file in pose_continuation_image auto-extracts lossless .png last frame and inherits process defaults',
      poseReqs.length === 1
      && poseReqs[0].size === '320x576'
      && poseReqs[0].seconds === '7'
      && poseReqs[0].steps === '20'
      && poseReqs[0].cfg_scale === '2.5'
      && poseReqs[0].negative_prompt === 'waxy skin, text'
      && poseReqs[0].hasRef0
      && poseReqs[0].hasRef1,
      JSON.stringify(poseReqs));
  });

  console.log('\n== 4. Standalone merge_videos tool (matching & mismatched streams) ==');
  const mergeTool = BUILTIN_SERVERS.minimax_video.tools.find((t) => t.name === 'merge_videos');
  check('minimax_video__merge_videos registered', !!mergeTool && mergeTool.inputSchema.required.includes('videos'));
  const dMerge = describeCall('minimax_video__merge_videos', { videos: ['ai_videos/v1.mp4', 'ai_videos/v2.mp4'], path: 'ai_videos/final.mp4' });
  check('describeCall formats merge_videos',
    dMerge.title.includes('2 videos') && dMerge.detail.includes('v1.mp4') && dMerge.extra.includes('final.mp4'),
    JSON.stringify(dMerge));

  await runWithPolicy(policy, async () => {
    let minErr = null;
    try { await mergeTool.handler({ videos: ['ai_videos/v1.mp4'] }); } catch (e) { minErr = e; }
    check('rejects < 2 videos', minErr && /at least 2/i.test(minErr.message), minErr?.message);

    const vidStartsBefore = fs.readFileSync(vidStartsLog, 'utf8').trim().split(/\r?\n/).filter(Boolean).length;
    const outSame = await mergeTool.handler({
      videos: ['ai_videos/v1.mp4', 'ai_videos/v2.mp4'],
      path: 'ai_videos/manual-merge.mp4'
    });
    const vidStartsAfter = fs.readFileSync(vidStartsLog, 'utf8').trim().split(/\r?\n/).filter(Boolean).length;
    const manualAbs = path.join(workDir, 'ai_videos', 'manual-merge.mp4');
    check('merges 2 matching clips cleanly without touching gufo server',
      fs.existsSync(manualAbs)
      && fs.statSync(manualAbs).size > fs.statSync(realClipPath).size
      && vidStartsAfter === vidStartsBefore
      && outSame.includes('ai_videos/manual-merge.mp4'),
      outSame);

    const wideWithAudio = path.join(workDir, 'ai_videos', 'wide-audio.mp4');
    execFileSync('ffmpeg', [
      '-y', '-hide_banner', '-loglevel', 'error',
      '-f', 'lavfi', '-i', 'testsrc=duration=0.4:size=96x64:rate=10',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=0.4',
      '-pix_fmt', 'yuv420p', '-c:v', 'libx264', '-c:a', 'aac', wideWithAudio
    ], { windowsHide: true });

    const outMixed = await mergeTool.handler({
      videos: ['ai_videos/v1.mp4', 'ai_videos/wide-audio.mp4']
    });
    const defaultMergedRel = /Merged 2 video\(s\) into (ai_videos\/merged-video-[^\s]+\.mp4)/.exec(outMixed)?.[1];
    check('merges mismatched resolution + silent/audio clips into default ai_videos/ path',
      !!defaultMergedRel
      && fs.existsSync(path.join(workDir, defaultMergedRel))
      && outMixed.includes('[reencode]'),
      outMixed);
  });

  console.log('\n== 5. Last-frame color correction & anti-waxy detail restoration ==');
  const getLastTool = BUILTIN_SERVERS.minimax_video.tools.find((t) => t.name === 'get_last_frame');
  check('get_last_frame & process_video_batch schemas expose anchor / restore controls',
    !!getLastTool?.inputSchema?.properties?.anchor
    && !!getLastTool?.inputSchema?.properties?.restore
    && !!processBatchTool?.inputSchema?.properties?.restore_last_frame
    && !!addBatchTool?.inputSchema?.properties?.restore_last_frame);

  await runWithPolicy(policy, async () => {
    // Generate textured warm anchor PNG & color-shifted blurry ("waxy") MP4 via ffmpeg + Python
    const anchorPng = path.join(workDir, 'warm-anchor.png');
    const degradedMp4 = path.join(workDir, 'ai_videos', 'drifted-waxy.mp4');
    execFileSync('python', ['-c', `
import cv2, numpy as np
y, x = np.mgrid[0:128, 0:128].astype(np.float32)
# Fine pore-like micro-texture + warm skin-tone gradient (BGR)
tex = (np.sin(x * 1.4) * np.cos(y * 1.4) * 14.0 + np.sin(x * 0.45 + y * 0.35) * 20.0)
b = np.clip(115 + 0.25 * x + tex, 20, 240)
g = np.clip(138 + 0.25 * x + tex, 20, 240)
r = np.clip(178 + 0.25 * x + tex, 20, 245)
cv2.imwrite(${JSON.stringify(anchorPng)}, np.stack([b, g, r], axis=-1).astype(np.uint8))
`], { windowsHide: true });

    execFileSync('ffmpeg', [
      '-y', '-hide_banner', '-loglevel', 'error',
      '-loop', '1', '-i', anchorPng, '-t', '0.3',
      '-vf', 'gblur=sigma=1.6,colorchannelmixer=rr=0.78:gg=0.84:bb=1.18,eq=contrast=0.82:brightness=-0.05',
      '-pix_fmt', 'yuv420p', '-c:v', 'libx264', degradedMp4
    ], { windowsHide: true });

    const rawOut = await extractVideoFrame({ video: 'ai_videos/drifted-waxy.mp4', which: 'last', path: '.tmp/raw-last.png', restore: false });
    const fixOut = await getLastTool.handler({ video: 'ai_videos/drifted-waxy.mp4', anchor: 'warm-anchor.png', path: '.tmp/restored-last.png' });

    const metricsJson = execFileSync('python', ['-c', `
import json, cv2
def m(p):
    img = cv2.imread(p)
    lab = cv2.cvtColor(img, cv2.COLOR_BGR2LAB)
    lap = float(cv2.Laplacian(cv2.cvtColor(img, cv2.COLOR_BGR2GRAY), cv2.CV_32F).var())
    return {'L': float(lab[:,:,0].mean()), 'A': float(lab[:,:,1].mean()), 'B': float(lab[:,:,2].mean()), 'lap': lap}
print(json.dumps({'anchor': m(${JSON.stringify(anchorPng)}), 'raw': m(${JSON.stringify(rawOut.outAbs)}), 'restored': m(${JSON.stringify(path.join(workDir, '.tmp', 'restored-last.png'))})}))
`], { encoding: 'utf8', windowsHide: true });
    const metrics = JSON.parse(metricsJson);
    const rawColorErr = Math.abs(metrics.raw.B - metrics.anchor.B) + Math.abs(metrics.raw.A - metrics.anchor.A) + Math.abs(metrics.raw.L - metrics.anchor.L);
    const fixColorErr = Math.abs(metrics.restored.B - metrics.anchor.B) + Math.abs(metrics.restored.A - metrics.anchor.A) + Math.abs(metrics.restored.L - metrics.anchor.L);
    check('extractVideoFrame / get_last_frame restores LAB color cast & sharpens blurry waxy last frame',
      fixOut.includes('restored')
      && rawColorErr > 15
      && fixColorErr < rawColorErr * 0.35
      && metrics.restored.lap > metrics.raw.lap * 1.4,
      JSON.stringify({ fixOut, metrics, rawColorErr, fixColorErr }));
  });

  console.log('\n== 6. Optional pre-merge SeedVR2 upscaling in process_video_batch & merge_videos ==');
  check('process_video_batch and merge_videos declare upscale options (disabled by default)',
    ['upscale', 'upscale_model', 'upscale_scale', 'upscale_target_height', 'upscale_steps', 'upscale_seed'].every((k) =>
      (k in processBatchTool.inputSchema.properties)
      && (k in mergeTool.inputSchema.properties)));
  const dBatchUp = describeCall('minimax_video__process_video_batch', {
    upscale: true, upscale_scale: 4, merge: true
  });
  const dMergeUp = describeCall('minimax_video__merge_videos', {
    videos: ['ai_videos/v1.mp4', 'ai_videos/v2.mp4'], upscale: true, upscale_scale: 2
  });
  check('describeCall highlights SeedVR2 pre-merge upscaling when enabled',
    dBatchUp.extra.includes('SeedVR2 4x upscale') && dMergeUp.extra.includes('SeedVR2 2x upscale before merge'),
    JSON.stringify({ dBatchUp, dMergeUp }));

  await runWithPolicy(policy, async () => {
    fs.writeFileSync(vidUpscalesLog, '');
    const outNoUp = await mergeTool.handler({
      videos: ['ai_videos/v1.mp4', 'ai_videos/v2.mp4'],
      path: 'ai_videos/no-upscale-merge.mp4'
    });
    const noUpCount = fs.readFileSync(vidUpscalesLog, 'utf8').trim().split(/\r?\n/).filter(Boolean).length;
    check('merge_videos with default upscale=false runs zero SeedVR2 upscales',
      noUpCount === 0 && fs.existsSync(path.join(workDir, 'ai_videos', 'no-upscale-merge.mp4')),
      outNoUp);

    await removeBatchTool.handler({ all: true });
    await addBatchTool.handler(addArgs({ id: 'up_1', prompt: 'subject_definitions:\nNone.\nsummary:\n[text-to-video] Clip 1.\nretention_analysis:\nNone.\ndetailed_description:\nStyle.\n[Shot 1] One.\noverall_soundscape:\nWind.\nnon_diegetic_music:\nN/A', path: 'ai_videos/u1.mp4' }));
    await addBatchTool.handler(addArgs({ id: 'up_2', prompt: 'subject_definitions:\nNone.\nsummary:\n[text-to-video] Clip 2.\nretention_analysis:\nNone.\ndetailed_description:\nStyle.\n[Shot 1] Two.\noverall_soundscape:\nWind.\nnon_diegetic_music:\nN/A', path: 'ai_videos/u2.mp4' }));
    const outBatchUp = await processBatchTool.handler(procArgs({
      upscale: true,
      upscale_model: '3b',
      upscale_scale: 2,
      upscale_steps: 4,
      merge: true,
      merged_path: 'ai_videos/batch-upscaled-merged.mp4'
    }));
    const batchUpLogs = fs.readFileSync(vidUpscalesLog, 'utf8').trim().split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
    const batchMergedProbe = JSON.parse(execFileSync('ffprobe', [
      '-v', 'quiet', '-print_format', 'json', '-show_streams',
      path.join(workDir, 'ai_videos', 'batch-upscaled-merged.mp4')
    ], { encoding: 'utf8', windowsHide: true }));
    const batchMergedStream = batchMergedProbe.streams?.find((s) => s.codec_type === 'video');
    check('process_video_batch upscales each clip before merge when upscale=true',
      batchUpLogs.length === 2
      && batchUpLogs.every((x) => x.variant === 'seedvr2-3b' && x.preset === '2x' && x.steps === '4')
      && batchMergedStream?.width === 128 && batchMergedStream?.height === 128
      && outBatchUp.includes('upscaled:'),
      JSON.stringify({ batchUpLogs, batchMergedStream, outBatchUp }));

    fs.writeFileSync(vidUpscalesLog, '');
    const outMergeUp = await mergeTool.handler({
      videos: ['ai_videos/v1.mp4', 'ai_videos/v2.mp4'],
      upscale: true,
      upscale_model: '7b',
      upscale_scale: 4,
      upscale_steps: 6,
      path: 'ai_videos/manual-upscaled-merge.mp4'
    });
    const mergeUpLogs = fs.readFileSync(vidUpscalesLog, 'utf8').trim().split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
    const manualMergedProbe = JSON.parse(execFileSync('ffprobe', [
      '-v', 'quiet', '-print_format', 'json', '-show_streams',
      path.join(workDir, 'ai_videos', 'manual-upscaled-merge.mp4')
    ], { encoding: 'utf8', windowsHide: true }));
    const manualMergedStream = manualMergedProbe.streams?.find((s) => s.codec_type === 'video');
    check('merge_videos upscales each clip with requested SeedVR2 model/scale before merge when upscale=true',
      mergeUpLogs.length === 2
      && mergeUpLogs.every((x) => x.variant === 'seedvr2-7b' && x.preset === '4x' && x.steps === '6')
      && manualMergedStream?.width === 128 && manualMergedStream?.height === 128
      && outMergeUp.includes('Upscaled 2 clip(s)'),
      JSON.stringify({ mergeUpLogs, manualMergedStream, outMergeUp }));
  });

  console.log('\n== 7. Lossless PNG handoffs, dark-dress anti-halo/deblock, & FFV1/CRF-10 intermediate clips ==');
  await runWithPolicy(policy, async () => {
    const pngSig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const jpgCoercedFirst = await extractVideoFrame({ video: 'ai_videos/v1.mp4', which: 'first', path: '.tmp/forced-handoff.jpg' });
    const jpgCoercedLast = await getLastTool.handler({ video: 'ai_videos/v1.mp4', path: '.tmp/forced-last.jpeg' });
    check('extractVideoFrame & get_last_frame coerce .jpg/.jpeg paths to lossless .png',
      jpgCoercedFirst.outRel.endsWith('.png')
      && fs.existsSync(jpgCoercedFirst.outAbs)
      && fs.readFileSync(jpgCoercedFirst.outAbs).subarray(0, 8).equals(pngSig)
      && !fs.existsSync(path.join(workDir, '.tmp', 'forced-handoff.jpg'))
      && jpgCoercedLast.includes('.tmp/forced-last.png')
      && fs.readFileSync(path.join(workDir, '.tmp', 'forced-last.png')).subarray(0, 8).equals(pngSig),
      JSON.stringify({ jpgCoercedFirst, jpgCoercedLast }));

    // Dark-dress gradient + crisp bright edge -> H.264 encode -> extract + restore -> verify smooth shadows & no halo overshoot
    const darkAnchor = path.join(workDir, 'dark-dress-anchor.png');
    const darkClip = path.join(workDir, 'ai_videos', 'dark-dress.mp4');
    execFileSync('python', ['-c', `
import cv2, numpy as np
h, w = 160, 160
img = np.zeros((h, w, 3), dtype=np.float32)
# Bright shoulder/skin on left 55px, smooth dark charcoal-black dress gradient on right 105px (RGB ~14..38)
y, x = np.mgrid[0:h, 0:w].astype(np.float32)
skin_b = np.full((h, w), 165.0)
skin_g = np.full((h, w), 192.0)
skin_r = np.full((h, w), 228.0)
dress_l = 16.0 + 18.0 * (x / w) + 4.0 * np.sin(y * 0.04)
mask = (x >= 56).astype(np.float32)
img[:, :, 0] = skin_b * (1 - mask) + dress_l * mask
img[:, :, 1] = skin_g * (1 - mask) + dress_l * mask
img[:, :, 2] = skin_r * (1 - mask) + (dress_l + 2.0) * mask
cv2.imwrite(${JSON.stringify(darkAnchor)}, np.clip(np.round(img), 0, 255).astype(np.uint8))
`], { windowsHide: true });
    execFileSync('ffmpeg', [
      '-y', '-hide_banner', '-loglevel', 'error', '-loop', '1', '-i', darkAnchor, '-t', '0.3',
      '-vf', 'colorchannelmixer=rr=0.95:gg=0.98:bb=1.05',
      '-pix_fmt', 'yuv420p', '-c:v', 'libx264', '-crf', '18', darkClip
    ], { windowsHide: true });

    const darkRestored = await extractVideoFrame({
      video: 'ai_videos/dark-dress.mp4',
      which: 'last',
      anchor: 'dark-dress-anchor.png',
      path: '.tmp/dark-dress-restored.png',
      restore: true
    });
    const darkStats = JSON.parse(execFileSync('python', ['-c', `
import json, cv2, numpy as np
im = cv2.imread(${JSON.stringify(darkRestored.outAbs)})
gray = cv2.cvtColor(im, cv2.COLOR_BGR2GRAY).astype(np.float32)
# Measure smoothness inside dark dress (columns 70..145, well away from step edge at x=56)
dress = gray[16:144, 70:145]
dress_lap = float(cv2.Laplacian(dress, cv2.CV_32F).var())
# Edge halo check: look for overshoot brighter than shoulder max (>235) or bright halo bump right next to boundary (x=48..55 vs x=10..40)
shoulder_interior_max = float(gray[16:144, 10:40].max())
edge_left_max = float(gray[16:144, 48:56].max())
dress_min_edge = float(gray[16:144, 57:64].min())
dress_interior_min = float(gray[16:144, 70:145].min())
print(json.dumps({
    'dress_lap': dress_lap,
    'bright_overshoot': edge_left_max - shoulder_interior_max,
    'dark_undershoot': dress_interior_min - dress_min_edge
}))
`], { encoding: 'utf8', windowsHide: true }));
    check('dark-dress restored PNG stays smooth without macroblocking or bright/dark edge halos',
      fs.readFileSync(darkRestored.outAbs).subarray(0, 8).equals(pngSig)
      && darkStats.dress_lap < 3.5
      && darkStats.bright_overshoot < 2.5
      && darkStats.dark_undershoot < 2.5,
      JSON.stringify({ darkRestored, darkStats }));

    // Export intermediate FFV1 MKV and CRF-10 MP4, stitch into final CRF-18 MP4
    const ffv1Clip = await exportIntermediateClip({ src: 'ai_videos/v1.mp4', path: '.tmp/interm-1.mkv', codec: 'ffv1' });
    const ffv1Clip2 = await exportIntermediateClip({ src: 'ai_videos/v2.mp4', path: '.tmp/interm-2.mkv', codec: 'ffv1' });
    const crf10Clip = await exportIntermediateClip({ src: 'ai_videos/v1.mp4', path: '.tmp/interm-crf10.mp4', codec: 'crf10' });
    const ffv1Probe = JSON.parse(execFileSync('ffprobe', [
      '-v', 'quiet', '-print_format', 'json', '-show_streams', ffv1Clip.abs
    ], { encoding: 'utf8', windowsHide: true }));
    const ffv1Final = await mergeVideoFiles({
      videos: ['.tmp/interm-1.mkv', '.tmp/interm-2.mkv'],
      path: 'ai_videos/final-from-ffv1.mp4'
    });
    const ffv1FinalProbe = JSON.parse(execFileSync('ffprobe', [
      '-v', 'quiet', '-print_format', 'json', '-show_streams', ffv1Final.abs
    ], { encoding: 'utf8', windowsHide: true }));
    check('exportIntermediateClip (-c:v ffv1 / -crf 10) & mergeVideoFiles compresses to final H.264 MP4 only after stitch',
      ffv1Probe.streams?.find((s) => s.codec_type === 'video')?.codec_name === 'ffv1'
      && fs.existsSync(crf10Clip.abs) && crf10Clip.codec === 'crf10'
      && fs.existsSync(ffv1Clip2.abs)
      && ffv1Final.method === 'reencode'
      && ffv1FinalProbe.streams?.find((s) => s.codec_type === 'video')?.codec_name === 'h264',
      JSON.stringify({ ffv1Codec: ffv1Probe.streams?.[0]?.codec_name, crf10Bytes: crf10Clip.bytes, ffv1Final }));

    // process_video_batch with intermediate_codec='ffv1'
    await removeBatchTool.handler({ all: true });
    await addBatchTool.handler(addArgs({ id: 'ff1', prompt: 'subject_definitions:\nNone.\nsummary:\n[text-to-video] Clip 1.\nretention_analysis:\nNone.\ndetailed_description:\nStyle.\n[Shot 1] One.\noverall_soundscape:\nWind.\nnon_diegetic_music:\nN/A', path: 'ai_videos/b_ff1.mp4' }));
    await addBatchTool.handler(addArgs({ id: 'ff2', prompt: 'subject_definitions:\n<Picture 1> is the first frame of [Shot 1].\nsummary:\n[keyframe completion] Clip 2.\nretention_analysis:\n<Picture 1> ([Shot 1] first frame): fully_preserved - continuing.\ndetailed_description:\nStyle.\n[Shot 1] Two.\noverall_soundscape:\nWind.\nnon_diegetic_music:\nN/A', first_frame_from_last_video: true, path: 'ai_videos/b_ff2.mp4' }));
    const outFfv1Batch = await processBatchTool.handler(procArgs({
      intermediate_codec: 'ffv1',
      merge: true,
      merged_path: 'ai_videos/batch-ffv1-final.mp4'
    }));
    const tmpFilesAfterFfv1 = fs.readdirSync(path.join(workDir, '.tmp'));
    const batchIntermMkvLeft = tmpFilesAfterFfv1.some((f) => f.startsWith('batch-interm-') && f.endsWith('.mkv'));
    const ffv1LastFramePng = tmpFilesAfterFfv1.find((f) => f.startsWith('batch-interm-') && f.endsWith('.png'));
    const batchFfv1FinalProbe = JSON.parse(execFileSync('ffprobe', [
      '-v', 'quiet', '-print_format', 'json', '-show_streams',
      path.join(workDir, 'ai_videos', 'batch-ffv1-final.mp4')
    ], { encoding: 'utf8', windowsHide: true }));
    check('process_video_batch intermediate_codec="ffv1" chains lossless PNG frames and compresses only on final stitch',
      outFfv1Batch.includes('Merged video:')
      && fs.existsSync(path.join(workDir, 'ai_videos', 'batch-ffv1-final.mp4'))
      && !batchIntermMkvLeft
      && !!ffv1LastFramePng
      && fs.readFileSync(path.join(workDir, '.tmp', ffv1LastFramePng)).subarray(0, 8).equals(pngSig)
      && batchFfv1FinalProbe.streams?.find((s) => s.codec_type === 'video')?.codec_name === 'h264',
      JSON.stringify({ tmpFilesAfterFfv1, outFfv1Batch }));
  });

  console.log('\n== 8. MiniMax H3 Pause & Resume (in-place tool wait: Pause current via gufo /pause & Pause after current with LLM restart) ==');
  await runWithPolicy(policy, async () => {
    const scopeKey = `dir:${path.resolve(workDir).toLowerCase()}`;
    const lineCount = (p) => (fs.existsSync(p) ? fs.readFileSync(p, 'utf8').trim().split(/\r?\n/).filter(Boolean).length : 0);

    // 8a. Pause current (mode: 'now') on process_video_batch: calls gufo /pause, keeps tool call open, resumes via gufo /resume
    await removeBatchTool.handler({ all: true });
    await addBatchTool.handler(addArgs({ id: 'pn_1', prompt: 'subject_definitions:\nNone.\nsummary:\n[text-to-video] Clip 1.\nretention_analysis:\nNone.\ndetailed_description:\nStyle.\n[Shot 1] One.\noverall_soundscape:\nWind.\nnon_diegetic_music:\nN/A', path: 'ai_videos/pn1.mp4' }));
    await addBatchTool.handler(addArgs({ id: 'pn_2', prompt: 'subject_definitions:\n<Picture 1> is the first frame of [Shot 1].\nsummary:\n[keyframe completion] Clip 2.\nretention_analysis:\n<Picture 1> ([Shot 1] first frame): fully_preserved - continuing.\ndetailed_description:\nStyle.\n[Shot 1] Two from <Picture 1>.\noverall_soundscape:\nWind.\nnon_diegetic_music:\nN/A', first_frame_from_last_video: true, path: 'ai_videos/pn2.mp4' }));
    fs.writeFileSync(vidReqsLog, '');
    fs.writeFileSync(vidCancelLog, '');
    fs.writeFileSync(vidPauseLog, '');
    fs.writeFileSync(vidResumeLog, '');
    fs.writeFileSync(vidDelayFile, '2000');

    let settledNow = false;
    const runNowPromise = processBatchTool.handler(procArgs({ merge: true, merged_path: 'ai_videos/pn-merged.mp4' }))
      .then((res) => { settledNow = true; return res; });

    let pauseNowRes = { applied: false };
    for (let t = 0; t < 50; t++) {
      await new Promise((r) => setTimeout(r, 80));
      if (getVideoBatchStatus({ scopeKey }).running && lineCount(vidReqsLog) >= 1) {
        pauseNowRes = requestBatchPause({ scopeKey, mode: 'now' });
        break;
      }
    }
    let stNowPaused = getVideoBatchStatus({ scopeKey });
    for (let t = 0; t < 50 && stNowPaused.pause_state !== 'paused_gufo'; t++) {
      await new Promise((r) => setTimeout(r, 80));
      stNowPaused = getVideoBatchStatus({ scopeKey });
    }
    await new Promise((r) => setTimeout(r, 350));
    const pausesNow = lineCount(vidPauseLog);
    const cancelsNowWhilePaused = lineCount(vidCancelLog);
    const stayedOpenNow = !settledNow;

    fs.writeFileSync(vidDelayFile, '0');
    const resumeNowRes = requestBatchPause({ scopeKey, mode: 'resume' });
    const outNowResumed = await runNowPromise;
    const resumesNow = lineCount(vidResumeLog);
    const cancelsNowAfter = lineCount(vidCancelLog);

    check('Pause current pauses gufo engine (/pause), keeps tool call open without aborting, and Resume (/resume) finishes batch',
      pauseNowRes.applied === true
      && stNowPaused.running === true
      && stNowPaused.paused === true
      && stNowPaused.pause_state === 'paused_gufo'
      && stayedOpenNow === true
      && pausesNow === 1
      && cancelsNowWhilePaused === 0
      && resumeNowRes.applied === true
      && resumesNow === 1
      && cancelsNowAfter === 0
      && outNowResumed.includes('2 newly generated')
      && fs.existsSync(path.join(workDir, 'ai_videos', 'pn1.mp4'))
      && fs.existsSync(path.join(workDir, 'ai_videos', 'pn2.mp4'))
      && fs.existsSync(path.join(workDir, 'ai_videos', 'pn-merged.mp4')),
      JSON.stringify({ pauseNowRes, stNowPaused, stayedOpenNow, pausesNow, resumesNow, cancelsNowAfter, outNowResumed }));

    // 8b. Pause after current (mode: 'after_current'): clip #1 finishes cleanly, tool waits between clips (LLM restarts), Resume restarts gufo & finishes clip #2
    await removeBatchTool.handler({ all: true });
    await addBatchTool.handler(addArgs({ id: 'pa_1', prompt: 'subject_definitions:\nNone.\nsummary:\n[text-to-video] Clip 1.\nretention_analysis:\nNone.\ndetailed_description:\nStyle.\n[Shot 1] One.\noverall_soundscape:\nWind.\nnon_diegetic_music:\nN/A', path: 'ai_videos/pa1.mp4' }));
    await addBatchTool.handler(addArgs({ id: 'pa_2', prompt: 'subject_definitions:\n<Picture 1> is the pose continuation.\nsummary:\n[reference generation] Clip 2.\nretention_analysis:\nNone.\ndetailed_description:\nStyle.\n[Shot 1] Two from <Picture 1>.\noverall_soundscape:\nWind.\nnon_diegetic_music:\nN/A', pose_continuation_image: 1, path: 'ai_videos/pa2.mp4' }));
    fs.writeFileSync(vidStartsLog, '');
    fs.writeFileSync(vidReqsLog, '');
    fs.writeFileSync(vidCancelLog, '');
    fs.writeFileSync(vidPauseLog, '');
    fs.writeFileSync(vidResumeLog, '');
    fs.writeFileSync(vidDelayFile, '700');

    let settledAfter = false;
    const runAfterPromise = processBatchTool.handler(procArgs({ merge: true, merged_path: 'ai_videos/pa-merged.mp4' }))
      .then((res) => { settledAfter = true; return res; });

    let pauseAfterRes = { applied: false };
    for (let t = 0; t < 50; t++) {
      await new Promise((r) => setTimeout(r, 80));
      if (getVideoBatchStatus({ scopeKey }).running && lineCount(vidReqsLog) >= 1) {
        pauseAfterRes = requestBatchPause({ scopeKey, mode: 'after_current' });
        break;
      }
    }
    let stAfterPaused = getVideoBatchStatus({ scopeKey });
    for (let t = 0; t < 60 && stAfterPaused.pause_state !== 'paused_between_clips'; t++) {
      await new Promise((r) => setTimeout(r, 80));
      stAfterPaused = getVideoBatchStatus({ scopeKey });
    }
    await new Promise((r) => setTimeout(r, 350));
    const stayedOpenAfter = !settledAfter;
    const startsBeforeResume = lineCount(vidStartsLog);
    const clip2ExistsWhilePaused = fs.existsSync(path.join(workDir, 'ai_videos', 'pa2.mp4'));

    fs.writeFileSync(vidDelayFile, '0');
    const resumeAfterRes = requestBatchPause({ scopeKey, mode: 'resume' });
    const outAfterResumed = await runAfterPromise;
    const startsAfterResume = lineCount(vidStartsLog);

    check('Pause after current lets clip #1 finish, pauses between clips with tool call open, and Resume restarts gufo for clip #2 & merges',
      pauseAfterRes.applied === true
      && pauseAfterRes.pause_mode === 'after_current'
      && lineCount(vidPauseLog) === 0
      && lineCount(vidCancelLog) === 0
      && stayedOpenAfter === true
      && stAfterPaused.running === true
      && stAfterPaused.paused === true
      && stAfterPaused.pause_state === 'paused_between_clips'
      && stAfterPaused.items[0].status === 'done'
      && stAfterPaused.items[1].status === 'pending'
      && fs.existsSync(path.join(workDir, 'ai_videos', 'pa1.mp4'))
      && !clip2ExistsWhilePaused
      && resumeAfterRes.applied === true
      && startsAfterResume === startsBeforeResume + 1
      && fs.existsSync(path.join(workDir, 'ai_videos', 'pa2.mp4'))
      && fs.existsSync(path.join(workDir, 'ai_videos', 'pa-merged.mp4'))
      && outAfterResumed.includes('2 newly generated')
      && getVideoBatchStatus({ scopeKey }).running === false,
      JSON.stringify({ pauseAfterRes, stAfterPaused, stayedOpenAfter, startsBeforeResume, startsAfterResume, outAfterResumed }));

    // 8c. Standalone generate_video Pause current + Resume
    fs.writeFileSync(vidReqsLog, '');
    fs.writeFileSync(vidPauseLog, '');
    fs.writeFileSync(vidResumeLog, '');
    fs.writeFileSync(vidDelayFile, '2000');
    let settledStandalone = false;
    const genPromise = genVideoTool.handler(genArgs({
      prompt: 'subject_definitions:\nNone.\nsummary:\n[text-to-video] Standalone pause test.\nretention_analysis:\nNone.\ndetailed_description:\nStyle.\n[Shot 1] Action.\noverall_soundscape:\nWind.\nnon_diegetic_music:\nN/A',
      path: 'ai_videos/standalone-pause.mp4'
    })).then((res) => { settledStandalone = true; return res; });

    let soloPauseRes = { applied: false };
    for (let t = 0; t < 50; t++) {
      await new Promise((r) => setTimeout(r, 80));
      if (getVideoBatchStatus({ scopeKey }).running && lineCount(vidReqsLog) >= 1) {
        soloPauseRes = requestBatchPause({ scopeKey, mode: 'now' });
        break;
      }
    }
    let stSoloPaused = getVideoBatchStatus({ scopeKey });
    for (let t = 0; t < 50 && stSoloPaused.pause_state !== 'paused_gufo'; t++) {
      await new Promise((r) => setTimeout(r, 80));
      stSoloPaused = getVideoBatchStatus({ scopeKey });
    }
    await new Promise((r) => setTimeout(r, 250));
    const soloStayedOpen = !settledStandalone;
    fs.writeFileSync(vidDelayFile, '0');
    const soloResumeRes = requestBatchPause({ scopeKey, mode: 'resume' });
    const outSolo = await genPromise;
    check('Standalone generate_video supports Pause current and Resume without ending tool call',
      soloPauseRes.applied === true
      && stSoloPaused.paused === true
      && stSoloPaused.pause_state === 'paused_gufo'
      && soloStayedOpen === true
      && soloResumeRes.applied === true
      && lineCount(vidPauseLog) === 1
      && lineCount(vidResumeLog) === 1
      && fs.existsSync(path.join(workDir, 'ai_videos', 'standalone-pause.mp4'))
      && outSolo.includes('Generated video'),
      JSON.stringify({ soloPauseRes, stSoloPaused, soloStayedOpen, soloResumeRes, outSolo }));

    // 8d. Cancel while paused exits cleanly with AbortError & sends DELETE
    const abortCtrl = new AbortController();
    fs.writeFileSync(vidReqsLog, '');
    fs.writeFileSync(vidCancelLog, '');
    fs.writeFileSync(vidDelayFile, '2000');
    const cancelPromise = runWithTurnContext({
      activeToolCallId: 'call_cancel_paused',
      activeCallSignal: abortCtrl.signal,
      signal: abortCtrl.signal,
      emit: () => {}
    }, () => genVideoTool.handler(genArgs({
      prompt: 'subject_definitions:\nNone.\nsummary:\n[text-to-video] Cancel while paused.\nretention_analysis:\nNone.\ndetailed_description:\nStyle.\n[Shot 1] Action.\noverall_soundscape:\nWind.\nnon_diegetic_music:\nN/A',
      path: 'ai_videos/never-saved.mp4'
    })));

    for (let t = 0; t < 50; t++) {
      await new Promise((r) => setTimeout(r, 80));
      if (getVideoBatchStatus({ scopeKey }).running && lineCount(vidReqsLog) >= 1) {
        requestBatchPause({ scopeKey, mode: 'now' });
        break;
      }
    }
    for (let t = 0; t < 50 && getVideoBatchStatus({ scopeKey }).pause_state !== 'paused_gufo'; t++) {
      await new Promise((r) => setTimeout(r, 80));
    }
    abortCtrl.abort();
    let abortedProperly = false;
    try {
      await cancelPromise;
    } catch (err) {
      abortedProperly = err?.name === 'AbortError';
    }
    fs.writeFileSync(vidDelayFile, '0');
    check('Cancelling while paused sends DELETE to gufo and aborts cleanly',
      abortedProperly === true
      && lineCount(vidCancelLog) >= 1
      && !fs.existsSync(path.join(workDir, 'ai_videos', 'never-saved.mp4'))
      && getVideoBatchStatus({ scopeKey }).running === false,
      JSON.stringify({ abortedProperly, cancels: lineCount(vidCancelLog) }));
  });

  console.log('\n== 9. Separate first_frame_from_last_video vs last_frame_from_last_video (standalone & batch) ==');
  const standaloneDir = path.join(tmpDir, 'standalone-chain');
  fs.mkdirSync(standaloneDir, { recursive: true });
  fs.writeFileSync(path.join(standaloneDir, 'end-target.png'), Buffer.from(samplePngB64, 'base64'));
  const standalonePolicy = { approval_mode: 'auto', file_access: 'restricted', shell_access: 'restricted', workdir: standaloneDir };
  await runWithPolicy(standalonePolicy, async () => {
    fs.writeFileSync(vidReqsLog, '');
    await genVideoTool.handler(genArgs({
      prompt: 'subject_definitions:\nNone.\nsummary:\n[text-to-video] Base clip.\nretention_analysis:\nNone.\ndetailed_description:\nStyle.\n[Shot 1] Base action.\noverall_soundscape:\nWind.\nnon_diegetic_music:\nN/A',
      path: 'ai_videos/base.mp4'
    }));
    await genVideoTool.handler(genArgs({
      prompt: 'subject_definitions:\n<Picture 1> is the first frame of [Shot 1].\nsummary:\n[keyframe completion] Continue forward.\nretention_analysis:\n<Picture 1> ([Shot 1] first frame): fully_preserved - start.\ndetailed_description:\nStyle.\n[Shot 1] The shot begins from <Picture 1> and continues forward.\noverall_soundscape:\nWind.\nnon_diegetic_music:\nN/A',
      first_frame_from_last_video: true,
      path: 'ai_videos/cont-first.mp4'
    }));
    await genVideoTool.handler(genArgs({
      prompt: 'subject_definitions:\n<Picture 1> is the last frame of [Shot 1].\nsummary:\n[keyframe completion] Arrive at ending frame.\nretention_analysis:\n<Picture 1> ([Shot 1] last frame): fully_preserved - end.\ndetailed_description:\nStyle.\n[Shot 1] Moves toward <Picture 1>.\noverall_soundscape:\nWind.\nnon_diegetic_music:\nN/A',
      last_frame_from_last_video: true,
      path: 'ai_videos/cont-last.mp4'
    }));
    await genVideoTool.handler(genArgs({
      prompt: 'subject_definitions:\n<Picture 1> is the first frame of [Shot 1].\n<Picture 2> is the last frame of [Shot 1].\nsummary:\n[keyframe completion] Bridge start and end.\nretention_analysis:\n<Picture 1> ([Shot 1] first frame): fully_preserved - start.\n<Picture 2> ([Shot 1] last frame): fully_preserved - end.\ndetailed_description:\nStyle.\n[Shot 1] Moves from <Picture 1> to <Picture 2>.\noverall_soundscape:\nWind.\nnon_diegetic_music:\nN/A',
      first_frame_from_last_video: true,
      last_frame: 'end-target.png',
      path: 'ai_videos/cont-both.mp4'
    }));
    await editVideoTool.handler(editArgs({
      video: 'ai_videos/base.mp4',
      prompt: 'subject_definitions:\n<Video 1> is the source video.\n<Picture 1> is the first frame of [Shot 1].\nsummary:\n[video editing + keyframe completion] Edit from first frame.\nretention_analysis:\n<Picture 1> ([Shot 1] first frame): fully_preserved - start.\ndetailed_description:\nStyle.\n[Shot 1] Begins from <Picture 1>.\noverall_soundscape:\nWind.\nnon_diegetic_music:\nN/A',
      first_frame_from_last_video: true,
      path: 'ai_videos/edit-first.mp4'
    }));
    const standaloneReqs = fs.readFileSync(vidReqsLog, 'utf8').trim().split(/\r?\n/).map((l) => JSON.parse(l));
    check('standalone generate_video / edit_video keep first_frame_from_last_video and last_frame_from_last_video strictly separated',
      standaloneReqs.length === 5
      && standaloneReqs[0].hasFirstFrame === false && standaloneReqs[0].hasLastFrame === false
      && standaloneReqs[1].hasFirstFrame === true && standaloneReqs[1].hasLastFrame === false
      && standaloneReqs[2].hasFirstFrame === false && standaloneReqs[2].hasLastFrame === true
      && standaloneReqs[3].hasFirstFrame === true && standaloneReqs[3].hasLastFrame === true
      && standaloneReqs[4].hasFirstFrame === true && standaloneReqs[4].hasLastFrame === false,
      JSON.stringify(standaloneReqs));
  });

  const batchChainDir = path.join(tmpDir, 'batch-chain');
  fs.mkdirSync(path.join(batchChainDir, 'ai_videos'), { recursive: true });
  fs.copyFileSync(realClipPath, path.join(batchChainDir, 'ai_videos', 'prior.mp4'));
  const batchChainPolicy = { approval_mode: 'auto', file_access: 'restricted', shell_access: 'restricted', workdir: batchChainDir };
  await runWithPolicy(batchChainPolicy, async () => {
    fs.writeFileSync(vidReqsLog, '');
    await addBatchTool.handler(addArgs({
      id: 'b1_from_prior',
      prompt: 'subject_definitions:\n<Picture 1> is the first frame of [Shot 1].\nsummary:\n[keyframe completion] Clip 1 from prior video.\nretention_analysis:\n<Picture 1> ([Shot 1] first frame): fully_preserved - start.\ndetailed_description:\nStyle.\n[Shot 1] Continues from <Picture 1>.\noverall_soundscape:\nWind.\nnon_diegetic_music:\nN/A',
      first_frame_from_last_video: true,
      path: 'ai_videos/bc1.mp4'
    }));
    await addBatchTool.handler(addArgs({
      id: 'b2_first_only',
      prompt: 'subject_definitions:\n<Picture 1> is the first frame of [Shot 1].\nsummary:\n[keyframe completion] Clip 2 from clip 1.\nretention_analysis:\n<Picture 1> ([Shot 1] first frame): fully_preserved - start.\ndetailed_description:\nStyle.\n[Shot 1] Continues from <Picture 1>.\noverall_soundscape:\nWind.\nnon_diegetic_music:\nN/A',
      first_frame_from_last_video: true,
      path: 'ai_videos/bc2.mp4'
    }));
    await insertBatchTool.handler(insArgs({
      index: 3,
      id: 'b3_last_only',
      prompt: 'subject_definitions:\n<Picture 1> is the last frame of [Shot 1].\nsummary:\n[keyframe completion] Clip 3 ends at clip 2 last frame.\nretention_analysis:\n<Picture 1> ([Shot 1] last frame): fully_preserved - end.\ndetailed_description:\nStyle.\n[Shot 1] Ends on <Picture 1>.\noverall_soundscape:\nWind.\nnon_diegetic_music:\nN/A',
      last_frame_from_last_video: true,
      path: 'ai_videos/bc3.mp4'
    }));
    await addBatchTool.handler(addArgs({
      id: 'b4_first_again',
      prompt: 'subject_definitions:\n<Picture 1> is the first frame of [Shot 1].\nsummary:\n[keyframe completion] Clip 4 chains from clip 3.\nretention_analysis:\n<Picture 1> ([Shot 1] first frame): fully_preserved - start.\ndetailed_description:\nStyle.\n[Shot 1] Continues from <Picture 1>.\noverall_soundscape:\nWind.\nnon_diegetic_music:\nN/A',
      first_frame_from_last_video: true,
      path: 'ai_videos/bc4.mp4'
    }));
    const viewQueue = await viewBatchTool.handler({});
    await processBatchTool.handler(procArgs({ merge: false }));
    const batchReqs = fs.readFileSync(vidReqsLog, 'utf8').trim().split(/\r?\n/).map((l) => JSON.parse(l));
    check('video batch keeps first_frame_from_last_video (seq=1 & seq>1), last_frame_from_last_video, and legacy use_prev_last_frame strictly separated',
      viewQueue.includes('first:last_video_last_frame')
      && viewQueue.includes('last:last_video_last_frame')
      && batchReqs.length === 4
      && batchReqs[0].hasFirstFrame === true && batchReqs[0].hasLastFrame === false
      && batchReqs[1].hasFirstFrame === true && batchReqs[1].hasLastFrame === false
      && batchReqs[2].hasFirstFrame === false && batchReqs[2].hasLastFrame === true
      && batchReqs[3].hasFirstFrame === true && batchReqs[3].hasLastFrame === false,
      JSON.stringify({ viewQueue, batchReqs }));
  });
} finally {
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
