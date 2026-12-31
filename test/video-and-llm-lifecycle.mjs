/**
 * Tests for `minimax_video` built-in MCP server, GPU/LLM suspend-restart
 * lifecycle (`withGpuExclusive`), request validation, LoRA discovery, and
 * HTTP Range streaming for video files.
 *
 * Run: node test/video-and-llm-lifecycle.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'risrigpt-video-test-'));
const dbPath = path.join(tmpDir, 'test.db');
const workDir = path.join(tmpDir, 'workspace');
const loraDir = path.join(tmpDir, 'loras');
fs.mkdirSync(workDir, { recursive: true });
fs.mkdirSync(path.join(loraDir, 'sub'), { recursive: true });

// Sample files in workspace & LoRA dir
const samplePng = path.join(workDir, 'frame.png');
const sampleMp4 = path.join(workDir, 'clip.mp4');
const loraA = path.join(loraDir, 'h3_character_swap_v1.5.safetensors');
const loraB = path.join(loraDir, 'sub', 'My Style Lora.safetensors');
fs.writeFileSync(samplePng, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
fs.writeFileSync(sampleMp4, Buffer.from('0123456789ABCDEF0123456789ABCDEF'));
fs.writeFileSync(loraA, Buffer.from('stub-lora-a'));
fs.writeFileSync(loraB, Buffer.from('stub-lora-b'));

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

const llmPort = await getFreePort();
const pidFile = path.join(tmpDir, 'mock-llm.pid');
const hitFile = path.join(tmpDir, 'mock-llm-starts.log');
const mockLlmScript = path.join(tmpDir, 'mock-llm.mjs');
fs.writeFileSync(mockLlmScript, `
import http from 'node:http';
import fs from 'node:fs';
fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
fs.appendFileSync(${JSON.stringify(hitFile)}, 'start\\n');
const srv = http.createServer((req, res) => {
  if (req.url === '/ready' || req.url === '/v1/models') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, data: [{ id: 'mock' }] }));
    return;
  }
  res.writeHead(404);
  res.end();
});
srv.listen(${llmPort}, '127.0.0.1');
setTimeout(() => process.exit(0), 30000).unref();
`);

const mockStartCmd = path.join(tmpDir, 'start-mock-llm.cmd');
fs.writeFileSync(mockStartCmd, `@echo off\r\n"${process.execPath}" "${mockLlmScript}"\r\n`);

process.env.DB_PATH = dbPath;
process.env.AUTH_DISABLED = '1';
process.env.OPENAI_BASE_URL = `http://127.0.0.1:${llmPort}/v1`;
process.env.RISRIGPT_VIDEO_LORA_DIR = loraDir;
process.env.RISRIGPT_LLM_MANAGE = '1';
process.env.RISRIGPT_LLM_START_CMD = mockStartCmd;
process.env.RISRIGPT_LLM_KILL_WAIT_MS = '50';
process.env.RISRIGPT_LLM_READY_TIMEOUT_MS = '10000';
process.env.RISRIGPT_LLM_PROCESS_NAME = 'risri-nonexistent-llm.exe';

const { db, initDb, setSetting } = await import('../server/db.js');
initDb();
const { BUILTIN_SERVERS } = await import('../server/services/builtin/index.js');
const { describeCall, runWithPolicy, PolicyError } = await import('../server/services/builtin/policy.js');
const { withGpuExclusive, resolveLlmStartCmd, hasPendingLlmRestart, waitForPendingLlmRestart, cancelPendingLlmRestart } = await import('../server/services/builtin/gpuMedia.js');
const {
  discoverVideoLoras,
  buildVideoRequest,
  resolveVideoConfig,
  buildDefaultVideoParams,
  GENERATE_VIDEO_PARAM_SPECS,
  EDIT_VIDEO_PARAM_SPECS,
  UPSCALE_VIDEO_PARAM_SPECS
} = await import('../server/services/builtin/videoServer.js');
const {
  resolveImageConfig,
  IMAGE_LORA_DIR,
  discoverImageLoras,
  DEFAULT_SIZE: DEFAULT_IMAGE_SIZE,
  commonArgs: buildImageCommonArgs,
  buildImageServerArgs,
  buildDefaultImageParams,
  GENERATE_IMAGE_PARAM_SPECS,
  EDIT_IMAGE_PARAM_SPECS,
  SCALE_IMAGE_PARAM_SPECS,
  CROP_IMAGE_PARAM_SPECS,
  DETECT_FACES_PARAM_SPECS,
  GENERATE_IMAGES_BATCH_PARAM_SPECS,
  GENERATE_IMAGE_BATCH_ITEM_PARAM_SPECS
} = await import('../server/services/builtin/imageServer.js');

let passed = 0;
let failed = 0;
function check(name, cond, extra = '') {
  if (cond) {
    passed++;
    console.log(`  \u2713 ${name}`);
  } else {
    failed++;
    console.log(`  \u2717 ${name}${extra ? `\n      ${String(extra).split('\n').join('\n      ')}` : ''}`);
  }
}

function killPidFile() {
  if (!fs.existsSync(pidFile)) return;
  const pid = parseInt(fs.readFileSync(pidFile, 'utf8').trim(), 10);
  if (Number.isFinite(pid)) {
    try { process.kill(pid); } catch {}
  }
  try { fs.unlinkSync(pidFile); } catch {}
}

let appProc = null;

try {
  console.log('\n== 1. minimax_video registration & describeCall ==');
  const mod = BUILTIN_SERVERS.minimax_video;
  check('minimax_video is registered in BUILTIN_SERVERS', !!mod);
  const names = (mod?.tools || []).map((t) => t.name);
  check('exposes all 6 tools', ['list_loras', 'generate_video', 'edit_video', 'upscale_video', 'get_first_frame', 'get_last_frame'].every((n) => names.includes(n)), names.join(','));
  const listTool = mod.tools.find((t) => t.name === 'list_loras');
  const genTool = mod.tools.find((t) => t.name === 'generate_video');
  const editTool = mod.tools.find((t) => t.name === 'edit_video');
  const upTool = mod.tools.find((t) => t.name === 'upscale_video');
  const firstTool = mod.tools.find((t) => t.name === 'get_first_frame');
  const lastTool = mod.tools.find((t) => t.name === 'get_last_frame');
  check('list_loras, get_first_frame, get_last_frame are readOnly', listTool?.readOnly === true && firstTool?.readOnly === true && lastTool?.readOnly === true);
  check('generate/edit/upscale are destructive', genTool?.destructive && editTool?.destructive && upTool?.destructive);

  const dGen = describeCall('minimax_video__generate_video', { prompt: 'fox in snow', size: '1344x768', seconds: 5, cfg_scale: 3, first_frame: 'frame.png', loras: [{ name: 'h3_character_swap_v1.5', scale: 0.8 }] });
  const dEdit = describeCall('minimax_video__edit_video', { video: 'clip.mp4', prompt: 'swap character', reference_images: ['frame.png'] });
  const dUp = describeCall('minimax_video__upscale_video', { video: 'clip.mp4', model: '7b', scale: 4 });
  const dList = describeCall('minimax_video__list_loras', {});
  check('describeCall formats generate_video', dGen.title.includes('Generate a video') && dGen.extra.includes('CFG 3') && dGen.extra.includes('first_frame'));
  check('describeCall formats edit_video', dEdit.title.includes('Edit a video') && dEdit.extra.includes('source clip.mp4'));
  check('describeCall formats upscale_video', dUp.title.includes('Upscale a video') && dUp.extra.includes('SeedVR2 7b') && dUp.extra.includes('4x'));
  check('describeCall formats list_loras', dList.title.includes('LoRA'));

  console.log('\n== 2. LoRA discovery & video request validation ==');
  const loras = discoverVideoLoras();
  check('discovers .safetensors LoRAs recursively', loras.length === 2, JSON.stringify(loras));
  check('sanitizes LoRA names', loras.some((l) => l.name === 'h3_character_swap_v1.5') && loras.some((l) => l.name === 'My_Style_Lora'));

  const listResult = await listTool.handler({});
  check('list_loras tool lists discovered LoRAs', listResult.includes('h3_character_swap_v1.5') && listResult.includes('My_Style_Lora'));

  const policy = { approval_mode: 'auto', file_access: 'restricted', shell_access: 'restricted', workdir: workDir };
  await runWithPolicy(policy, async () => {
    const spec = buildVideoRequest({
      prompt: 'A dog running',
      size: '832x480',
      seconds: 6,
      cfg_scale: 3.5,
      negative_prompt: 'blurry',
      preset: 'exact',
      seed: 42,
      decode_audio: false,
      first_frame: 'frame.png',
      last_frame: 'frame.png',
      reference_images: ['frame.png'],
      loras: [{ name: 'h3_character_swap_v1.5', scale: 0.9 }]
    });
    check('buildVideoRequest maps cfg_scale/preset/seed/decode_audio', spec.payload.gufo?.cfg_scale === 3.5 && spec.payload.gufo?.preset === 'exact' && spec.payload.gufo?.seed === 42 && spec.payload.gufo?.decode_audio === false);
    check('buildVideoRequest defaults variant to original and honors explicit s3', spec.variant === 'original' && buildVideoRequest({ prompt: 'ok', variant: 's3' }).variant === 's3');
    check('buildVideoRequest resolves LoRA name to path', spec.loraArgs[0] === `h3_character_swap_v1.5=${loraA}` && spec.requestLoras[0].scale === 0.9);
    check('buildVideoRequest includes first_frame, last_frame, reference_0', spec.files.map((f) => f.field).join(',') === 'first_frame,last_frame,reference_0');

    const editSpec = buildVideoRequest({ prompt: 'Swap person', cfg_scale: 1.0, reference_images: ['frame.png'] }, { sourceVideoPath: 'clip.mp4' });
    check('editSpec defaults variant to original, attaches reference_video_0, and omits cfg_scale=1.0', editSpec.variant === 'original' && editSpec.files.some((f) => f.field === 'reference_video_0') && editSpec.payload.gufo?.cfg_scale === undefined);

    const expectPolicyErr = (fn) => {
      try { fn(); return false; } catch (e) { return e instanceof PolicyError; }
    };
    check('rejects empty prompt', expectPolicyErr(() => buildVideoRequest({ prompt: '  ' })));
    check('rejects bad size', expectPolicyErr(() => buildVideoRequest({ prompt: 'ok', size: 'wide' })));
    check('rejects invalid seconds (3s)', expectPolicyErr(() => buildVideoRequest({ prompt: 'ok', seconds: 3 })));
    check('rejects out-of-range cfg_scale', expectPolicyErr(() => buildVideoRequest({ prompt: 'ok', cfg_scale: 25 })));
    check('rejects edit_video without video', expectPolicyErr(() => buildVideoRequest({ prompt: 'ok' }, { sourceVideoPath: '' })));
  });

  console.log('\n== 3. withGpuExclusive LLM restart lifecycle ==');
  if (process.platform === 'win32') {
    const val = await withGpuExclusive(async () => 'gpu-ok');
    const readyRes = await fetch(`http://127.0.0.1:${llmPort}/ready`);
    check('withGpuExclusive returns value and restarts LLM until /ready is 200', val === 'gpu-ok' && readyRes.ok);
    killPidFile();
    await new Promise((r) => setTimeout(r, 150));

    let threw = false;
    try {
      await withGpuExclusive(async () => { throw new Error('simulated gpu failure'); });
    } catch {
      threw = true;
    }
    const readyRes2 = await fetch(`http://127.0.0.1:${llmPort}/ready`);
    const startCount = fs.existsSync(hitFile) ? fs.readFileSync(hitFile, 'utf8').trim().split(/\r?\n/).length : 0;
    check('withGpuExclusive still restarts LLM even when media job throws', threw && readyRes2.ok && startCount === 2, `threw=${threw}, ok=${readyRes2.ok}, starts=${startCount}`);
    killPidFile();
    await new Promise((r) => setTimeout(r, 150));

    // Non-blocking restart (used by video generation tools): tool call ends immediately
    // even when the LLM server takes ~1.5s to become ready, while restart runs in background.
    const slowLlmScript = path.join(tmpDir, 'slow-mock-llm.mjs');
    fs.writeFileSync(slowLlmScript, `
import http from 'node:http';
import fs from 'node:fs';
fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
setTimeout(() => {
  const srv = http.createServer((req, res) => {
    if (req.url === '/ready' || req.url === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, data: [{ id: 'mock' }] }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  srv.listen(${llmPort}, '127.0.0.1');
}, 1400);
setTimeout(() => process.exit(0), 30000).unref();
`);
    const slowStartCmd = path.join(tmpDir, 'start-slow-llm.cmd');
    fs.writeFileSync(slowStartCmd, `@echo off\r\n"${process.execPath}" "${slowLlmScript}"\r\n`);
    setSetting('llm_model_script', slowStartCmd);

    const tNonBlock = Date.now();
    const valFast = await withGpuExclusive(async () => 'video-done-now', { awaitLlmRestart: false });
    const fastElapsed = Date.now() - tNonBlock;
    const pendingRightAfter = hasPendingLlmRestart();
    check('withGpuExclusive(awaitLlmRestart=false) returns immediately while LLM restarts in background',
      valFast === 'video-done-now' && fastElapsed < 900 && pendingRightAfter === true,
      `elapsed=${fastElapsed}ms pending=${pendingRightAfter}`);

    const waitedOk = await waitForPendingLlmRestart();
    const readyRes3 = await fetch(`http://127.0.0.1:${llmPort}/ready`);
    check('waitForPendingLlmRestart() resolves once background LLM restart is ready',
      waitedOk === true && readyRes3.ok && hasPendingLlmRestart() === false,
      `waitedOk=${waitedOk} ok=${readyRes3.ok} pending=${hasPendingLlmRestart()}`);
    killPidFile();
    await new Promise((r) => setTimeout(r, 150));

    // Crashing LLM startup script fails fast instead of hanging until full 10s/300s timeout.
    const crashCmd = path.join(tmpDir, 'crash-llm.cmd');
    fs.writeFileSync(crashCmd, '@echo off\r\nexit /b 1\r\n');
    setSetting('llm_model_script', crashCmd);
    const tCrash = Date.now();
    await withGpuExclusive(async () => 'gpu-before-crash', { awaitLlmRestart: false });
    const crashReady = await waitForPendingLlmRestart();
    const crashElapsed = Date.now() - tCrash;
    check('crashing LLM startup script fails fast instead of hanging until full timeout',
      crashReady === false && crashElapsed < 6000,
      `crashReady=${crashReady} elapsed=${crashElapsed}ms`);

    cancelPendingLlmRestart();
    setSetting('llm_model_script', '');
  } else {
    console.log('  (skipping Windows .cmd restart test on non-Windows)');
  }

  console.log('\n== 4. HTTP Range streaming for video /fs/raw ==');
  const appPort = await getFreePort();
  appProc = spawn(process.execPath, [path.join(ROOT, 'server', 'index.js')], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(appPort),
      HOST: '127.0.0.1',
      DB_PATH: dbPath,
      AUTH_DISABLED: '1',
      RISRIGPT_LLM_MANAGE: '0'
    },
    stdio: ['ignore', 'ignore', 'pipe']
  });
  const base = `http://127.0.0.1:${appPort}`;
  let up = false;
  for (let i = 0; i < 40; i++) {
    try {
      if ((await fetch(`${base}/api/health`)).ok) { up = true; break; }
    } catch {}
    await new Promise((r) => setTimeout(r, 250));
  }
  check('scratch server started for Range check', up);
  if (up) {
    const conv = await (await fetch(`${base}/api/conversations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ workdir: workDir })
    })).json();

    const full = await fetch(`${base}/api/conversations/${conv.id}/fs/raw?path=${encodeURIComponent(sampleMp4)}`);
    check('full GET returns 200 video/mp4 + Accept-Ranges', full.status === 200 && full.headers.get('content-type') === 'video/mp4' && full.headers.get('accept-ranges') === 'bytes');

    const partial = await fetch(`${base}/api/conversations/${conv.id}/fs/raw?path=${encodeURIComponent(sampleMp4)}`, {
      headers: { Range: 'bytes=0-15' }
    });
    const sliceText = await partial.text();
    check(
      'Range GET returns 206 Partial Content with exact 16 bytes',
      partial.status === 206 && partial.headers.get('content-range') === 'bytes 0-15/32' && sliceText === '0123456789ABCDEF',
      `status=${partial.status} range=${partial.headers.get('content-range')} body=${sliceText}`
    );

    console.log('\n== 5. Model script location settings & resolvers ==');
    const customRoot = path.join(tmpDir, 'custom-models');
    const customImgBase = path.join(customRoot, 'img-loc');
    const customImgModel = path.join(customImgBase, 'qwen-image-2.1');
    const customVidRoot = path.join(customRoot, 'vid-loc');
    const customVidModel = path.join(customVidRoot, 'models', 'MiniMax-H3');
    const customVidJobs = path.join(customVidRoot, 'video-jobs');
    const customVidLoras = path.join(customVidRoot, 'loras');
    const customVidManifest = path.join(customVidRoot, 's3.json');
    fs.mkdirSync(customImgModel, { recursive: true });
    fs.mkdirSync(customVidModel, { recursive: true });
    fs.mkdirSync(customVidJobs, { recursive: true });
    fs.mkdirSync(customVidLoras, { recursive: true });
    fs.writeFileSync(path.join(customImgModel, 'model_index.json'), '{}');
    fs.writeFileSync(path.join(customVidModel, 'model_index.json'), '{}');
    fs.writeFileSync(customVidManifest, '{}');

    const customImgCmd = path.join(customRoot, 'run-img.cmd');
    const customVidCmd = path.join(customRoot, 'run-vid.cmd');
    fs.writeFileSync(customImgCmd, `@echo off\r\npowershell -File "%~dp0run.ps1" -ModelLocation "${customImgBase}" %*\r\n`);
    fs.writeFileSync(
      customVidCmd,
      `@echo off\r\nset "MODEL_DIR=${customVidModel}"\r\nset "JOBS_ROOT=${customVidJobs}"\r\nset "S3_MANIFEST=${customVidManifest}"\r\n`
    );

    const badRes = await fetch(`${base}/api/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ llm_model_script: 'relative/path.cmd' })
    });
    check('PUT /api/settings rejects relative model script path with 400', badRes.status === 400);

    const putRes = await fetch(`${base}/api/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        llm_model_script: mockStartCmd,
        image_model_script: customImgCmd,
        video_model_script: customVidCmd
      })
    });
    const gotSettings = await (await fetch(`${base}/api/settings`)).json();
    check(
      'PUT /api/settings persists all three script paths',
      putRes.ok &&
        gotSettings.llm_model_script === mockStartCmd &&
        gotSettings.image_model_script === customImgCmd &&
        gotSettings.video_model_script === customVidCmd,
      JSON.stringify(gotSettings)
    );

    check('resolveLlmStartCmd() reflects saved llm_model_script', resolveLlmStartCmd() === mockStartCmd);

    const vCfg = resolveVideoConfig();
    check(
      'resolveVideoConfig() parses MODEL_DIR, JOBS_ROOT, S3_MANIFEST, and sibling loras dir',
      vCfg.modelDir === customVidModel &&
        vCfg.jobsRoot === customVidJobs &&
        vCfg.manifestS3 === customVidManifest &&
        vCfg.loraDir === customVidLoras,
      JSON.stringify(vCfg)
    );

    const iCfgCmd = resolveImageConfig();
    check('resolveImageConfig() parses -ModelLocation from .cmd script', iCfgCmd.modelDir === customImgModel, JSON.stringify(iCfgCmd));

    setSetting('image_model_script', customImgModel);
    const iCfgDir = resolveImageConfig();
    check('resolveImageConfig() accepts direct model directory path', iCfgDir.modelDir === customImgModel, JSON.stringify(iCfgDir));
  }

  console.log('\n== 6. get_first_frame & get_last_frame extraction ==');
  const dFirst = describeCall('minimax_video__get_first_frame', { path: 'f.png' });
  const dLast = describeCall('minimax_video__get_last_frame', { video: 'clip.mp4' });
  check('describeCall formats get_first_frame & get_last_frame',
    dFirst.title.includes('first frame') && dLast.title.includes('last frame') && dLast.detail === 'clip.mp4');

  const frameWorkDir = path.join(tmpDir, 'frames-work');
  const emptyWorkDir = path.join(tmpDir, 'empty-work');
  fs.mkdirSync(frameWorkDir, { recursive: true });
  fs.mkdirSync(emptyWorkDir, { recursive: true });
  const realMp4 = path.join(frameWorkDir, 'two-tone.mp4');
  const { execFileSync } = await import('node:child_process');
  let ffmpegReady = false;
  try {
    execFileSync('ffmpeg', [
      '-y', '-hide_banner', '-loglevel', 'error',
      '-f', 'lavfi', '-i', 'testsrc=duration=1.2:size=64x64:rate=10',
      '-pix_fmt', 'yuv420p', realMp4
    ], { windowsHide: true });
    ffmpegReady = fs.existsSync(realMp4);
  } catch { /* ignore if ffmpeg missing */ }

  if (ffmpegReady) {
    const framePolicy = { approval_mode: 'auto', file_access: 'restricted', shell_access: 'restricted', workdir: frameWorkDir };
    await runWithPolicy(framePolicy, async () => {
      const out1 = await firstTool.handler({ video: 'two-tone.mp4', path: 'explicit-first.png' });
      const out2 = await lastTool.handler({ video: 'two-tone.mp4', path: 'explicit-last.png' });
      const buf1 = fs.readFileSync(path.join(frameWorkDir, 'explicit-first.png'));
      const buf2 = fs.readFileSync(path.join(frameWorkDir, 'explicit-last.png'));
      const pngSig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      check('get_first_frame extracts valid PNG from explicit video',
        out1.includes('explicit-first.png') && buf1.subarray(0, 8).equals(pngSig));
      check('get_last_frame extracts valid distinct PNG from explicit video',
        out2.includes('explicit-last.png') && buf2.subarray(0, 8).equals(pngSig) && !buf1.equals(buf2));

      // Auto-resolve newest video when "video" argument is omitted
      const autoFirst = await firstTool.handler({ path: 'auto-first.png' });
      const autoLast = await lastTool.handler({ path: 'auto-last.png' });
      check('get_first_frame auto-resolves newest video in chat folder when omitted',
        autoFirst.includes('two-tone.mp4') && fs.existsSync(path.join(frameWorkDir, 'auto-first.png')));
      check('get_last_frame auto-resolves newest video in chat folder when omitted',
        autoLast.includes('two-tone.mp4') && fs.existsSync(path.join(frameWorkDir, 'auto-last.png')));
    });

    await runWithPolicy({ approval_mode: 'auto', file_access: 'restricted', shell_access: 'restricted', workdir: emptyWorkDir }, async () => {
      let emptyErr = null;
      try { await firstTool.handler({}); } catch (e) { emptyErr = e; }
      check('get_first_frame throws PolicyError when chat folder has no videos', emptyErr instanceof PolicyError);
    });
  } else {
    console.log('  (skipped real ffmpeg extraction checks: ffmpeg not on PATH)');
  }

  console.log('\n== 7. qwen_image scale_image, crop_image, detect_faces & gufo options ==');
  const imgMod = BUILTIN_SERVERS.qwen_image;
  const imgNames = (imgMod?.tools || []).map((t) => t.name);
  check('qwen_image exposes all 5 tools (generate, edit, scale, crop, detect_faces)',
    ['generate_image', 'edit_image', 'scale_image', 'crop_image', 'detect_faces'].every((n) => imgNames.includes(n)),
    imgNames.join(','));
  const imgGenTool = imgMod.tools.find((t) => t.name === 'generate_image');
  check('generate_image schema documents guidance_scale, image (img2img), background, steps, size="auto"',
    !!imgGenTool?.inputSchema?.properties?.guidance_scale
    && !!imgGenTool?.inputSchema?.properties?.image
    && imgGenTool?.inputSchema?.properties?.size?.description?.includes('auto'));

  const vidGenTool = mod.tools.find((t) => t.name === 'generate_video');
  check('generate_video schema documents canonical gufo options without duplicate/redundant params',
    ['face_refine', 'hf_detail_boost', 'lock_resolution', 'vae_fp32', 'enable_teacache', 'active_blocks', 'reuse_interval', 'ref_min_long_edge']
      .every((k) => !!vidGenTool?.inputSchema?.properties?.[k])
    && ['cfg', 'disable_teacache', 'resolution', 'duration', 'frames', 'preset', 'step_reuse', 'high_quality', 'output_format', 'selected_frame', 'save_latents']
      .every((k) => !(k in vidGenTool.inputSchema.properties)));

  await runWithPolicy(policy, async () => {
    const defSpec = buildVideoRequest({ prompt: 'Default flags test' });
    check('TeaCache defaults ON while vae_fp32, ref_token_upscale, dense_attention default OFF',
      defSpec.payload.gufo.disable_teacache === false
      && defSpec.payload.gufo.vae_fp32 === false
      && defSpec.payload.gufo.ref_token_upscale === false
      && defSpec.payload.gufo.dense_attention === false,
      JSON.stringify(defSpec.payload.gufo));

    const tcOffSpec = buildVideoRequest({ prompt: 'TeaCache disabled', disable_teacache: true });
    check('disable_teacache=true sets disable_teacache=true', tcOffSpec.payload.gufo.disable_teacache === true);

    const hqSpec = buildVideoRequest({ prompt: 'High quality mode', high_quality: true });
    check('high_quality=true enables ref_token_upscale & dense_attention while keeping BF16 VAE default',
      hqSpec.payload.gufo.vae_fp32 === false
      && hqSpec.payload.gufo.ref_token_upscale === true
      && hqSpec.payload.gufo.dense_attention === true
      && hqSpec.payload.gufo.disable_teacache === false,
      JSON.stringify(hqSpec.payload.gufo));

    const fp32Spec = buildVideoRequest({ prompt: 'Explicit FP32 VAE', vae_fp32: true });
    check('explicit vae_fp32=true enables FP32 VAE', fp32Spec.payload.gufo.vae_fp32 === true);

    const turboDir = path.join(loraDir, 'MiniMax-H3-Turbo-Lora');
    fs.mkdirSync(turboDir, { recursive: true });
    fs.writeFileSync(path.join(turboDir, 'minimax_h3_turbo_v4_step600_ema.safetensors'), Buffer.from('stub-turbo'));
    const turboSpec = buildVideoRequest({ prompt: 'Turbo test', turbo: true, cfg_scale: 3.0 });
    check('turbo=true sets steps=8, disables CFG, and attaches turbo LoRA if present',
      turboSpec.payload.gufo.steps === 8
      && turboSpec.payload.gufo.cfg_scale === undefined
      && turboSpec.loraArgs.some((l) => l.toLowerCase().includes('turbo')),
      JSON.stringify(turboSpec));

    const fullSpec = buildVideoRequest({
      prompt: 'Portrait close-up',
      size: '1344x768',
      seconds: 5,
      frames: 73,
      steps: 20,
      cfg_scale: 3.0,
      lock_resolution: true,
      vae_fp32: true,
      disable_teacache: true,
      dense_attention: true,
      active_blocks: 40,
      reuse_interval: 2,
      hf_detail_boost: 0.25,
      hf_detail_start_ratio: 0.65,
      face_refine: true,
      face_refine_denoise: 0.4,
      face_refine_steps: 8,
      face_refine_size: 512,
      ref_min_long_edge: 1024,
      ref_max_vision_tokens: 8192
    });
    check('buildVideoRequest forwards all gufo tuning options into payload.gufo',
      fullSpec.payload.gufo.frames === 73
      && fullSpec.payload.gufo.lock_resolution === true
      && fullSpec.payload.gufo.vae_fp32 === true
      && fullSpec.payload.gufo.disable_teacache === true
      && fullSpec.payload.gufo.active_blocks === 40
      && fullSpec.payload.gufo.hf_detail_boost === 0.25
      && fullSpec.payload.gufo.face_refine === true
      && fullSpec.payload.gufo.face_refine_size === 512,
      JSON.stringify(fullSpec.payload.gufo));
  });

  const imgUtilWork = path.join(tmpDir, 'img-util-work');
  fs.mkdirSync(imgUtilWork, { recursive: true });
  const srcBig = path.join(imgUtilWork, 'big.png');
  // Create a 200x100 PNG via Python PIL (which also confirms PIL/cv2 availability)
  let pyImgReady = false;
  try {
    execFileSync('python', [
      '-c',
      `from PIL import Image; Image.new('RGB', (200, 100), (40, 140, 220)).save(${JSON.stringify(srcBig)})`
    ], { windowsHide: true });
    pyImgReady = fs.existsSync(srcBig);
  } catch { /* ignore */ }

  if (pyImgReady) {
    const scaleTool = imgMod.tools.find((t) => t.name === 'scale_image');
    const cropTool = imgMod.tools.find((t) => t.name === 'crop_image');
    const faceTool = imgMod.tools.find((t) => t.name === 'detect_faces');
    const imgPolicy = { approval_mode: 'auto', file_access: 'restricted', shell_access: 'restricted', workdir: imgUtilWork };
    await runWithPolicy(imgPolicy, async () => {
      const sOut = await scaleTool.handler(buildDefaultImageParams(SCALE_IMAGE_PARAM_SPECS, { image: 'big.png', scale: 0.5, path: 'half.png' }));
      const { pngSize } = await import('../server/services/builtin/imageServer.js');
      const halfDim = pngSize(path.join(imgUtilWork, 'half.png'));
      check('scale_image downscales 200x100 by 0.5 -> 100x50',
        sOut.includes('100x50') && halfDim?.width === 100 && halfDim?.height === 50,
        `${sOut} ${JSON.stringify(halfDim)}`);

      const cOut = await cropTool.handler(buildDefaultImageParams(CROP_IMAGE_PARAM_SPECS, { image: 'big.png', x: 20, y: 10, width: 80, height: 40, path: 'cropped.png' }));
      const cropDim = pngSize(path.join(imgUtilWork, 'cropped.png'));
      check('crop_image crops [20,10,100,50] -> 80x40',
        cOut.includes('80x40') && cropDim?.width === 80 && cropDim?.height === 40,
        `${cOut} ${JSON.stringify(cropDim)}`);

      const fOut = JSON.parse(await faceTool.handler(buildDefaultImageParams(DETECT_FACES_PARAM_SPECS, { image: 'big.png' })));
      check('detect_faces returns structured dimensions & count=0 on solid image',
        fOut.image_width === 200 && fOut.image_height === 100 && fOut.count === 0 && Array.isArray(fOut.faces),
        JSON.stringify(fOut));

      const tmpScaleOut = await scaleTool.handler(buildDefaultImageParams(SCALE_IMAGE_PARAM_SPECS, { image: 'big.png', scale: 0.5 }));
      check('scale_image default output goes into .tmp/', tmpScaleOut.includes('.tmp/') && fs.existsSync(path.join(imgUtilWork, '.tmp')));

      check('generate_image & generate_video default paths use ai_images/ and ai_videos/',
        imgGenTool.inputSchema.properties.path.description.includes('ai_images/')
        && vidGenTool.inputSchema.properties.path.description.includes('ai_videos/'));
    });
  }

  console.log('\n== 8. Strict video generation parameter supply (missing params error with accepted & default values) ==');
  await runWithPolicy(policy, async () => {
    // 8a. generate_video missing default parameters returns PolicyError naming every missing param + accepted + default
    let genMissingErr = null;
    try {
      await genTool.handler({ prompt: 'Only prompt supplied' });
    } catch (e) {
      genMissingErr = e;
    }
    check('generate_video rejects call missing default parameters with PolicyError',
      genMissingErr instanceof PolicyError
      && genMissingErr.message.includes('Missing')
      && genMissingErr.message.includes('- size') && genMissingErr.message.includes('default: "512x512"')
      && genMissingErr.message.includes('- seconds') && genMissingErr.message.includes('default: 5')
      && genMissingErr.message.includes('- steps') && genMissingErr.message.includes('default: 35')
      && genMissingErr.message.includes('- cfg_scale') && genMissingErr.message.includes('default: 1')
      && genMissingErr.message.includes('- seed') && genMissingErr.message.includes('default: 42')
      && genMissingErr.message.includes('- decode_audio') && genMissingErr.message.includes('default: true')
      && genMissingErr.message.includes('- enable_teacache') && genMissingErr.message.includes('default: true')
      && genMissingErr.message.includes('- variant') && genMissingErr.message.includes('default: "original"')
      && genMissingErr.message.includes('accepted:'),
      genMissingErr?.message);

    // 8b. Omitting just ONE default parameter (e.g. seed) reports only that parameter with accepted values & default
    const almostFull = buildDefaultVideoParams(GENERATE_VIDEO_PARAM_SPECS, { prompt: 'Almost full' });
    delete almostFull.seed;
    let oneMissingErr = null;
    try {
      await genTool.handler(almostFull);
    } catch (e) {
      oneMissingErr = e;
    }
    check('generate_video missing a single default param reports exactly 1 missing param with accepted & default',
      oneMissingErr instanceof PolicyError
      && oneMissingErr.message.includes('Missing 1 parameter(s):')
      && oneMissingErr.message.includes('- seed: accepted:')
      && oneMissingErr.message.includes('| default: 42'),
      oneMissingErr?.message);

    // 8c. edit_video missing video & defaults reports both required-no-default and default params
    let editMissingErr = null;
    try {
      await editTool.handler({ prompt: 'Edit without video or defaults' });
    } catch (e) {
      editMissingErr = e;
    }
    check('edit_video reports missing video (no default) + missing default params',
      editMissingErr instanceof PolicyError
      && editMissingErr.message.includes('- video: accepted:') && editMissingErr.message.includes('(required, no default)')
      && editMissingErr.message.includes('- size') && editMissingErr.message.includes('default: "512x512"'),
      editMissingErr?.message);

    // 8d. upscale_video missing default parameters reports accepted values & defaults
    let upMissingErr = null;
    try {
      await upTool.handler({ video: 'clip.mp4' });
    } catch (e) {
      upMissingErr = e;
    }
    check('upscale_video rejects call missing default parameters with accepted & default values',
      upMissingErr instanceof PolicyError
      && upMissingErr.message.includes('Missing 6 parameter(s):')
      && upMissingErr.message.includes('- model: accepted: "3b" | "7b" | default: "3b"')
      && upMissingErr.message.includes('- scale: accepted: 2 | 4 | default: 2')
      && upMissingErr.message.includes('- target_height')
      && upMissingErr.message.includes('- steps')
      && upMissingErr.message.includes('- seed')
      && upMissingErr.message.includes('- path'),
      upMissingErr?.message);

    // 8e. inputSchema.required matches inputSchema.properties 1-to-1 across all video gen tools (no duplicate/redundant properties)
    const videoGenToolsToCheck = [
      ...BUILTIN_SERVERS.minimax_video.tools.filter((t) =>
        ['generate_video', 'edit_video', 'upscale_video', 'add_to_video_batch', 'insert_to_video_batch', 'process_video_batch', 'init_long_video', 'add_long_video_segment', 'insert_long_video_segment', 'process_long_video'].includes(t.name)
      ),
      ...BUILTIN_SERVERS.video_agent.tools.filter((t) =>
        ['generate_shots', 'init_long_video', 'add_long_video_segment', 'insert_long_video_segment', 'process_long_video'].includes(t.name)
      )
    ];
    const mismatches = videoGenToolsToCheck.filter((t) => {
      const pKeys = Object.keys(t.inputSchema.properties || {}).sort();
      const rKeys = [...(t.inputSchema.required || [])].sort();
      return JSON.stringify(pKeys) !== JSON.stringify(rKeys);
    }).map((t) => t.name);
    check('every video gen tool has 1-to-1 inputSchema.properties === required with zero duplicate/redundant params',
      mismatches.length === 0
      && GENERATE_VIDEO_PARAM_SPECS.every((s) => genTool.inputSchema.required.includes(s.name))
      && EDIT_VIDEO_PARAM_SPECS.every((s) => editTool.inputSchema.required.includes(s.name))
      && UPSCALE_VIDEO_PARAM_SPECS.every((s) => upTool.inputSchema.required.includes(s.name)),
      `mismatches=${JSON.stringify(mismatches)}`);

    // 8f. String "null" / "none" / "undefined" in optional path fields treated as empty (never looks up file named "null")
    const nullStringSpec = buildVideoRequest(buildDefaultVideoParams(GENERATE_VIDEO_PARAM_SPECS, {
      prompt: 'Supermarket drama text-to-video',
      pose_continuation_image: 'null',
      first_frame: 'null',
      last_frame: 'NONE',
      reference_images: ['null', 'none', ''],
      negative_prompt: 'null'
    }));
    check('buildVideoRequest treats string "null"/"none" in optional paths as empty',
      nullStringSpec.files.length === 0
      && nullStringSpec.payload.negative_prompt === undefined
      && Array.isArray(genTool.inputSchema.properties.pose_continuation_image.type)
      && genTool.inputSchema.properties.pose_continuation_image.type.includes('null')
      && Array.isArray(genTool.inputSchema.properties.first_frame.type)
      && genTool.inputSchema.properties.first_frame.type.includes('null')
      && Array.isArray(genTool.inputSchema.properties.last_frame.type)
      && genTool.inputSchema.properties.last_frame.type.includes('null'),
      JSON.stringify({ files: nullStringSpec.files, neg: nullStringSpec.payload.negative_prompt }));
  });

  console.log('\n== 9. Strict qwen_image mandatory parameters, accepted-value errors & 1280x800 default ==');
  await runWithPolicy(policy, async () => {
    const imgEditTool = imgMod.tools.find((t) => t.name === 'edit_image');
    const imgScaleTool = imgMod.tools.find((t) => t.name === 'scale_image');
    const imgCropTool = imgMod.tools.find((t) => t.name === 'crop_image');
    const imgFaceTool = imgMod.tools.find((t) => t.name === 'detect_faces');
    const imgBatchTool = imgMod.tools.find((t) => t.name === 'generate_images_batch');

    check('qwen_image DEFAULT_SIZE is 1280x800', DEFAULT_IMAGE_SIZE === '1280x800', DEFAULT_IMAGE_SIZE);

    const imgSchemaMismatches = imgMod.tools.filter((t) => {
      const pKeys = Object.keys(t.inputSchema.properties || {}).sort();
      const rKeys = [...(t.inputSchema.required || [])].sort();
      return JSON.stringify(pKeys) !== JSON.stringify(rKeys);
    }).map((t) => t.name);
    const batchItemSchema = imgBatchTool.inputSchema.properties.items.items;
    const batchItemProps = Object.keys(batchItemSchema.properties || {}).sort();
    const batchItemReq = [...(batchItemSchema.required || [])].sort();
    check('every qwen_image tool has 1-to-1 inputSchema.properties === required and no duplicate guidance alias',
      imgSchemaMismatches.length === 0
      && JSON.stringify(batchItemProps) === JSON.stringify(batchItemReq)
      && !('guidance' in imgGenTool.inputSchema.properties)
      && !('guidance' in imgEditTool.inputSchema.properties)
      && !('guidance' in batchItemSchema.properties)
      && GENERATE_IMAGE_PARAM_SPECS.every((s) => imgGenTool.inputSchema.required.includes(s.name))
      && EDIT_IMAGE_PARAM_SPECS.every((s) => imgEditTool.inputSchema.required.includes(s.name))
      && GENERATE_IMAGES_BATCH_PARAM_SPECS.every((s) => imgBatchTool.inputSchema.required.includes(s.name))
      && GENERATE_IMAGE_BATCH_ITEM_PARAM_SPECS.every((s) => batchItemSchema.required.includes(s.name))
      && imgGenTool.inputSchema.properties.enable_teacache?.type === 'boolean'
      && imgEditTool.inputSchema.properties.enable_teacache?.type === 'boolean'
      && imgBatchTool.inputSchema.properties.enable_teacache?.type === 'boolean',
      `mismatches=${JSON.stringify(imgSchemaMismatches)}`);

    // 9a. generate_image missing defaults throws PolicyError listing accepted values + 1280x800 default
    let imgGenMissingErr = null;
    try { await imgGenTool.handler({ prompt: 'Only prompt supplied' }); } catch (e) { imgGenMissingErr = e; }
    check('generate_image rejects missing default parameters with accepted values, 1280x800 size, and enable_teacache=false default',
      imgGenMissingErr instanceof PolicyError
      && imgGenMissingErr.message.includes('Missing 13 parameter(s):')
      && imgGenMissingErr.message.includes('- size: accepted:') && imgGenMissingErr.message.includes('default: "1280x800"')
      && imgGenMissingErr.message.includes('- guidance_scale: accepted:') && imgGenMissingErr.message.includes('default: 1')
      && imgGenMissingErr.message.includes('- strength: accepted:') && imgGenMissingErr.message.includes('default: 1')
      && imgGenMissingErr.message.includes('- background: accepted: "auto" | "opaque" | "transparent" | default: "auto"')
      && imgGenMissingErr.message.includes('- enable_teacache: accepted: boolean (true | false) | default: false'),
      imgGenMissingErr?.message);

    // 9b. generate_image missing just one default param (size) reports only that param
    const almostFullImg = buildDefaultImageParams(GENERATE_IMAGE_PARAM_SPECS, { prompt: 'Almost full' });
    delete almostFullImg.size;
    let oneImgMissingErr = null;
    try { await imgGenTool.handler(almostFullImg); } catch (e) { oneImgMissingErr = e; }
    check('generate_image missing 1 default param reports exactly 1 missing param with accepted values & 1280x800 default',
      oneImgMissingErr instanceof PolicyError
      && oneImgMissingErr.message.includes('Missing 1 parameter(s):')
      && oneImgMissingErr.message.includes('- size: accepted:')
      && oneImgMissingErr.message.includes('| default: "1280x800"'),
      oneImgMissingErr?.message);

    // 9c. edit_image, scale_image, crop_image, detect_faces, generate_images_batch reject missing defaults
    let imgEditMissingErr = null;
    try { await imgEditTool.handler({ prompt: 'Edit only prompt' }); } catch (e) { imgEditMissingErr = e; }
    check('edit_image rejects missing default parameters with accepted values, 1280x800 size, and enable_teacache=false default',
      imgEditMissingErr instanceof PolicyError
      && imgEditMissingErr.message.includes('Missing 12 parameter(s):')
      && imgEditMissingErr.message.includes('- images: accepted:')
      && imgEditMissingErr.message.includes('- size: accepted:') && imgEditMissingErr.message.includes('default: "1280x800"')
      && imgEditMissingErr.message.includes('- enable_teacache: accepted: boolean (true | false) | default: false'),
      imgEditMissingErr?.message);

    let imgScaleMissingErr = null;
    try { await imgScaleTool.handler({ image: 'big.png' }); } catch (e) { imgScaleMissingErr = e; }
    check('scale_image rejects missing default parameters with accepted values',
      imgScaleMissingErr instanceof PolicyError
      && imgScaleMissingErr.message.includes('Missing 6 parameter(s):')
      && imgScaleMissingErr.message.includes('- resample: accepted: "lanczos" | "bicubic" | "bilinear" | "nearest" | default: "lanczos"'),
      imgScaleMissingErr?.message);

    let imgCropMissingErr = null;
    try { await imgCropTool.handler({ image: 'big.png' }); } catch (e) { imgCropMissingErr = e; }
    check('crop_image rejects missing default parameters with accepted values',
      imgCropMissingErr instanceof PolicyError
      && imgCropMissingErr.message.includes('Missing 10 parameter(s):')
      && imgCropMissingErr.message.includes('- normalized: accepted:'),
      imgCropMissingErr?.message);

    let imgFaceMissingErr = null;
    try { await imgFaceTool.handler({ image: 'big.png' }); } catch (e) { imgFaceMissingErr = e; }
    check('detect_faces rejects missing default parameters with accepted values',
      imgFaceMissingErr instanceof PolicyError
      && imgFaceMissingErr.message.includes('Missing 7 parameter(s):')
      && imgFaceMissingErr.message.includes('- min_size: accepted: integer 10..2048 | default: 30'),
      imgFaceMissingErr?.message);

    let imgBatchMissingErr = null;
    try { await imgBatchTool.handler({}); } catch (e) { imgBatchMissingErr = e; }
    check('generate_images_batch rejects missing items and enable_teacache parameters with accepted values',
      imgBatchMissingErr instanceof PolicyError
      && imgBatchMissingErr.message.includes('- items: accepted:')
      && imgBatchMissingErr.message.includes('- enable_teacache: accepted: boolean (true | false) | default: false'),
      imgBatchMissingErr?.message);

    // 9d. Invalid parameter values report accepted values
    const invalidCases = [
      ['size format', buildDefaultImageParams(GENERATE_IMAGE_PARAM_SPECS, { prompt: 'x', size: 'badsize' }), 'Accepted: "auto"'],
      ['size non-multiple of 32', buildDefaultImageParams(GENERATE_IMAGE_PARAM_SPECS, { prompt: 'x', size: '500x500' }), 'multiples of 32'],
      ['ratio', buildDefaultImageParams(GENERATE_IMAGE_PARAM_SPECS, { prompt: 'x', size: null, ratio: '5:4' }), '"16:9"'],
      ['guidance_scale', buildDefaultImageParams(GENERATE_IMAGE_PARAM_SPECS, { prompt: 'x', guidance_scale: 150 }), 'Accepted: number from 0 to 100'],
      ['strength', buildDefaultImageParams(GENERATE_IMAGE_PARAM_SPECS, { prompt: 'x', strength: 2 }), 'Accepted: number from 0.01 to 1'],
      ['steps', buildDefaultImageParams(GENERATE_IMAGE_PARAM_SPECS, { prompt: 'x', steps: 1 }), 'Accepted: integer from 2 to 100'],
      ['n', buildDefaultImageParams(GENERATE_IMAGE_PARAM_SPECS, { prompt: 'x', n: 20 }), 'Accepted: integer from 1 to 10'],
      ['background', buildDefaultImageParams(GENERATE_IMAGE_PARAM_SPECS, { prompt: 'x', background: 'green' }), '"auto" | "opaque" | "transparent"'],
      ['enable_teacache string', buildDefaultImageParams(GENERATE_IMAGE_PARAM_SPECS, { prompt: 'x', enable_teacache: 'yes' }), 'Accepted: boolean (true | false; default false)'],
      ['enable_teacache null', buildDefaultImageParams(GENERATE_IMAGE_PARAM_SPECS, { prompt: 'x', enable_teacache: null }), 'Accepted: boolean (true | false; default false)']
    ];
    const invalidFailures = [];
    for (const [label, payload, expectedSnippet] of invalidCases) {
      let err = null;
      try { buildImageCommonArgs(payload); } catch (e) { err = e; }
      if (!(err instanceof PolicyError) || !err.message.includes(expectedSnippet)) {
        invalidFailures.push(`${label}: got ${err?.message || 'no error'}`);
      }
    }
    check('invalid qwen_image parameter values throw PolicyError naming accepted values',
      invalidFailures.length === 0, invalidFailures.join('; '));

    // 9e. Default resolution & sentinel "null"/"none" handling in commonArgs
    const defImgReq = buildImageCommonArgs(buildDefaultImageParams(GENERATE_IMAGE_PARAM_SPECS, { prompt: 'Landscape view' }));
    const nullImgReq = buildImageCommonArgs(buildDefaultImageParams(GENERATE_IMAGE_PARAM_SPECS, {
      prompt: 'Null sentinels',
      size: 'null',
      ratio: 'none',
      negative_prompt: 'null',
      seed: 'null',
      steps: 'none'
    }));
    check('commonArgs defaults resolution to 1280x800, enableTeacache=false, and handles null/"null"/"none" sentinels cleanly',
      defImgReq.body.size === '1280x800'
      && defImgReq.enableTeacache === false
      && !('enable_teacache' in defImgReq.body)
      && nullImgReq.body.size === '1280x800'
      && nullImgReq.body.negative_prompt === undefined
      && nullImgReq.body.seed === undefined
      && nullImgReq.body.steps === undefined,
      JSON.stringify({ def: defImgReq, nul: nullImgReq }));

    const tcOnReq = buildImageCommonArgs(buildDefaultImageParams(GENERATE_IMAGE_PARAM_SPECS, {
      prompt: 'TeaCache on test',
      enable_teacache: true
    }));
    const argsDefault = buildImageServerArgs({ modelDir: 'C:\\models\\qwen', port: 1234 });
    const argsOff = buildImageServerArgs({ modelDir: 'C:\\models\\qwen', port: 1234, enableTeacache: false });
    const argsOn = buildImageServerArgs({ modelDir: 'C:\\models\\qwen', port: 1234, enableTeacache: true, loraArgs: ['a=b.safetensors'] });
    check('enable_teacache maps to --teacache=false by default and --teacache=true when enabled (excluded from HTTP body)',
      tcOnReq.enableTeacache === true
      && !('enable_teacache' in tcOnReq.body)
      && argsDefault.includes('--teacache=false')
      && argsOff.includes('--teacache=false')
      && argsOn.includes('--teacache=true')
      && argsOn.includes('--lora')
      && describeCall('qwen_image__generate_image', { prompt: 'x', enable_teacache: false }).extra.includes('TeaCache OFF')
      && describeCall('qwen_image__generate_image', { prompt: 'x', enable_teacache: true }).extra.includes('TeaCache ON')
      && describeCall('qwen_image__generate_images_batch', { items: [{ prompt: 'x' }], enable_teacache: false }).extra.includes('TeaCache OFF')
      && describeCall('qwen_image__generate_images_batch', { items: [{ prompt: 'x' }], enable_teacache: true }).extra.includes('TeaCache ON'),
      JSON.stringify({ tcOnReq, argsDefault, argsOff, argsOn }));

    // 9f. qwen_image list_loras & LoRA discovery from C:\AI\gufo-image-models-int8\loras
    const imgListLorasTool = imgMod.tools.find((t) => t.name === 'list_loras');
    check('qwen_image exposes readOnly list_loras tool and defaults loraDir to C:\\AI\\gufo-image-models-int8\\loras',
      !!imgListLorasTool
      && imgListLorasTool.readOnly === true
      && IMAGE_LORA_DIR === 'C:\\AI\\gufo-image-models-int8\\loras'
      && describeCall('qwen_image__list_loras', {}).title.includes('Qwen-Image-2.1 LoRAs'),
      `loraDir=${IMAGE_LORA_DIR}`);

    const imgLoraTmp = path.join(tmpDir, 'qwen-image-loras');
    fs.mkdirSync(path.join(imgLoraTmp, 'styles'), { recursive: true });
    const imgLoraFileA = path.join(imgLoraTmp, 'qwen_turbo_v1.safetensors');
    const imgLoraFileB = path.join(imgLoraTmp, 'styles', 'Anime Style.safetensors');
    fs.writeFileSync(imgLoraFileA, Buffer.from('stub-a'));
    fs.writeFileSync(imgLoraFileB, Buffer.from('stub-b'));

    const prevImgLoraEnv = process.env.RISRIGPT_IMAGE_LORA_DIR;
    try {
      process.env.RISRIGPT_IMAGE_LORA_DIR = imgLoraTmp;
      const discovered = discoverImageLoras();
      check('discoverImageLoras recursively discovers .safetensors and sanitizes names',
        discovered.length === 2
        && discovered.some((l) => l.name === 'qwen_turbo_v1' && l.path === imgLoraFileA)
        && discovered.some((l) => l.name === 'Anime_Style' && l.path === imgLoraFileB),
        JSON.stringify(discovered));

      const listedText = await imgListLorasTool.handler({});
      check('qwen_image__list_loras lists discovered LoRAs with names and full paths',
        listedText.includes('Available Qwen-Image-2.1 LoRAs (2):')
        && listedText.includes('- qwen_turbo_v1 (')
        && listedText.includes('- Anime_Style ('),
        listedText);

      const byNameReq = buildImageCommonArgs(buildDefaultImageParams(GENERATE_IMAGE_PARAM_SPECS, {
        prompt: 'Portrait with LoRA by name',
        loras: [{ name: 'qwen_turbo_v1', scale: 0.8 }, 'Anime_Style']
      }));
      check('commonArgs resolves discovered Qwen-Image LoRAs by name (object and string)',
        byNameReq.body.loras.length === 2
        && byNameReq.body.loras[0].name === 'qwen_turbo_v1'
        && byNameReq.body.loras[0].scale === 0.8
        && byNameReq.body.loras[1].name === 'Anime_Style'
        && byNameReq.loraArgs.includes(`qwen_turbo_v1=${imgLoraFileA}`)
        && byNameReq.loraArgs.includes(`Anime_Style=${imgLoraFileB}`),
        JSON.stringify(byNameReq));

      const emptyImgLoraDir = path.join(tmpDir, 'qwen-image-loras-empty');
      fs.mkdirSync(emptyImgLoraDir, { recursive: true });
      process.env.RISRIGPT_IMAGE_LORA_DIR = emptyImgLoraDir;
      const emptyListed = await imgListLorasTool.handler({});
      check('qwen_image__list_loras reports empty LoRA directory cleanly',
        emptyListed.includes('No .safetensors LoRAs found in'),
        emptyListed);
    } finally {
      if (prevImgLoraEnv === undefined) delete process.env.RISRIGPT_IMAGE_LORA_DIR;
      else process.env.RISRIGPT_IMAGE_LORA_DIR = prevImgLoraEnv;
    }
  });
} finally {
  killPidFile();
  if (appProc && appProc.exitCode === null) {
    try { appProc.kill(); } catch {}
  }
  try { db.close(); } catch {}
  await new Promise((r) => setTimeout(r, 300));
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
