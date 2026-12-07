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
const { withGpuExclusive, resolveLlmStartCmd } = await import('../server/services/builtin/gpuMedia.js');
const { discoverVideoLoras, buildVideoRequest, resolveVideoConfig } = await import('../server/services/builtin/videoServer.js');
const { resolveImageConfig } = await import('../server/services/builtin/imageServer.js');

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
  check('exposes all 4 tools', ['list_loras', 'generate_video', 'edit_video', 'upscale_video'].every((n) => names.includes(n)), names.join(','));
  const listTool = mod.tools.find((t) => t.name === 'list_loras');
  const genTool = mod.tools.find((t) => t.name === 'generate_video');
  const editTool = mod.tools.find((t) => t.name === 'edit_video');
  const upTool = mod.tools.find((t) => t.name === 'upscale_video');
  check('list_loras is readOnly', listTool?.readOnly === true);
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
    check('buildVideoRequest resolves LoRA name to path', spec.loraArgs[0] === `h3_character_swap_v1.5=${loraA}` && spec.requestLoras[0].scale === 0.9);
    check('buildVideoRequest includes first_frame, last_frame, reference_0', spec.files.map((f) => f.field).join(',') === 'first_frame,last_frame,reference_0');

    const editSpec = buildVideoRequest({ prompt: 'Swap person', cfg_scale: 1.0, reference_images: ['frame.png'] }, { sourceVideoPath: 'clip.mp4' });
    check('editSpec attaches reference_video_0 and omits cfg_scale=1.0', editSpec.files.some((f) => f.field === 'reference_video_0') && editSpec.payload.gufo?.cfg_scale === undefined);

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
