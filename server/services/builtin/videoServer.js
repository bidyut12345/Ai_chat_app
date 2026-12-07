/**
 * Built-in MCP server: `minimax_video` (MiniMax H3 Ref2VA generation/editing
 * and SeedVR2 video upscaling).
 *
 * Every call is one-shot behind `withGpuExclusive`:
 * kill the running LLM server -> spawn `gufo.exe serve video` (or `gufo.exe
 * video` for SeedVR2) -> run the job -> save MP4 into the chat folder -> kill
 * child -> restart the LLM server via `C:\AI\gufo-build-start.cmd`.
 */
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { resolvePath, fileRoot, PolicyError } from './policy.js';
import { getSetting } from '../../db.js';
import { GUFO_EXE, withGpuExclusive, setActiveGpuChild, killChild, freePort, stamp, parseScriptVars } from './gpuMedia.js';

const str = (v) => (typeof v === 'string' ? v : v == null ? '' : String(v));

const VIDEO_MODEL_DIR = process.env.RISRIGPT_VIDEO_MODEL_DIR ||
  'C:\\AI\\gufo-video-ref2va-models-int8\\models\\MiniMax-H3';
const VIDEO_JOBS_ROOT = process.env.RISRIGPT_VIDEO_JOBS_ROOT ||
  'C:\\AI\\gufo-video-ref2va-models-int8\\video-jobs';
const VIDEO_MANIFEST_S3 = process.env.RISRIGPT_VIDEO_MANIFEST ||
  'C:\\AI\\gufo-video-ref2va-models-int8\\MINIMAX_H3_REF2VA_S3_INT8.source-manifest.json';
const VIDEO_MANIFEST_ORIG = process.env.RISRIGPT_VIDEO_MANIFEST_ORIG ||
  'C:\\AI\\gufo-video-ref2va-models-int8\\MINIMAX_H3_REF2VA_FP8.source-manifest.json';
const VIDEO_LORA_DIR = process.env.RISRIGPT_VIDEO_LORA_DIR ||
  'C:\\AI\\gufo-video-ref2va-models-int8\\loras';
const UPSCALER_DIR = process.env.RISRIGPT_UPSCALER_DIR ||
  'C:\\AI\\gufo-upscaler-seedvr';

/** Resolve video model paths from Settings -> env -> default. */
export function resolveVideoConfig() {
  const cfg = {
    gufoExe: GUFO_EXE,
    modelDir: VIDEO_MODEL_DIR,
    jobsRoot: VIDEO_JOBS_ROOT,
    manifestS3: VIDEO_MANIFEST_S3,
    manifestOrig: VIDEO_MANIFEST_ORIG,
    loraDir: VIDEO_LORA_DIR
  };
  const scriptOrDir = (getSetting('video_model_script') || '').trim() ||
    (process.env.RISRIGPT_VIDEO_SCRIPT || '').trim();
  if (!scriptOrDir || !fs.existsSync(scriptOrDir)) return cfg;

  let st;
  try { st = fs.statSync(scriptOrDir); } catch { return cfg; }
  if (st.isDirectory()) {
    if (fs.existsSync(path.join(scriptOrDir, 'model_index.json'))) {
      cfg.modelDir = scriptOrDir;
    } else if (fs.existsSync(path.join(scriptOrDir, 'models', 'MiniMax-H3', 'model_index.json'))) {
      cfg.modelDir = path.join(scriptOrDir, 'models', 'MiniMax-H3');
    } else {
      cfg.modelDir = scriptOrDir;
    }
    if (fs.existsSync(path.join(scriptOrDir, 'loras'))) cfg.loraDir = path.join(scriptOrDir, 'loras');
    return cfg;
  }

  const vars = parseScriptVars(scriptOrDir);
  if (vars) {
    if (vars.gufoExe) cfg.gufoExe = vars.gufoExe;
    const mDir = vars.modelDir || vars.modelLocation || vars.cliModel ||
      vars.envVars.MODEL_DIR || vars.envVars.MODEL_LOCATION;
    if (mDir) cfg.modelDir = mDir;
    const jRoot = vars.jobsRoot || vars.envVars.JOBS_ROOT;
    if (jRoot) cfg.jobsRoot = jRoot;
    if (vars.envVars.S3_MANIFEST) cfg.manifestS3 = vars.envVars.S3_MANIFEST;
    else if (vars.manifestPath) cfg.manifestS3 = vars.manifestPath;
    else if (vars.envVars.MANIFEST) cfg.manifestS3 = vars.envVars.MANIFEST;
    if (vars.envVars.ORIG_MANIFEST) cfg.manifestOrig = vars.envVars.ORIG_MANIFEST;
    else if (vars.manifestPath) cfg.manifestOrig = vars.manifestPath;
    else if (vars.envVars.MANIFEST) cfg.manifestOrig = vars.envVars.MANIFEST;

    const loraCandidates = [
      jRoot ? path.join(path.dirname(jRoot), 'loras') : '',
      mDir ? path.join(path.dirname(mDir), 'loras') : '',
      mDir ? path.join(path.dirname(path.dirname(mDir)), 'loras') : ''
    ].filter(Boolean);
    const foundLora = loraCandidates.find((p) => fs.existsSync(p));
    if (foundLora) cfg.loraDir = foundLora;
  }
  return cfg;
}

const VALID_PRESETS = new Set(['exact', 'exact-1344x768', 'fast', 'aggressive', 'dev']);

const MEDIA_MIMES = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime'
};

function mediaMime(filePath) {
  return MEDIA_MIMES[path.extname(filePath).toLowerCase()] || 'application/octet-stream';
}

/** Ensure ffmpeg.exe is on PATH for MP4 muxing (mirrors run-minimax-h3.ps1). */
function envWithFfmpeg() {
  const env = { ...process.env };
  const pathVal = env.PATH || env.Path || '';
  const dirs = pathVal.split(path.delimiter).filter(Boolean);
  for (const d of dirs) {
    if (fs.existsSync(path.join(d, 'ffmpeg.exe'))) return env;
  }
  const localApp = env.LOCALAPPDATA || '';
  const candidates = [];
  if (localApp) {
    candidates.push(path.join(localApp, 'Microsoft', 'WinGet', 'Links', 'ffmpeg.exe'));
    const pkgDir = path.join(localApp, 'Microsoft', 'WinGet', 'Packages');
    try {
      for (const ent of fs.readdirSync(pkgDir, { withFileTypes: true })) {
        if (!ent.isDirectory() || !/^Gyan\.FFmpeg/i.test(ent.name)) continue;
        const sub = path.join(pkgDir, ent.name);
        const stack = [sub];
        while (stack.length) {
          const cur = stack.pop();
          for (const child of fs.readdirSync(cur, { withFileTypes: true })) {
            const p = path.join(cur, child.name);
            if (child.isDirectory()) stack.push(p);
            else if (child.name.toLowerCase() === 'ffmpeg.exe') candidates.push(p);
          }
        }
      }
    } catch { /* ignore */ }
  }
  const found = candidates.find((p) => fs.existsSync(p));
  if (found) {
    env.PATH = `${path.dirname(found)}${path.delimiter}${pathVal}`;
  }
  return env;
}

function sanitizeLoraName(filePath) {
  return path.basename(filePath)
    .replace(/\.(safetensors|ckpt|pt|bin|gguf)$/i, '')
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    .slice(0, 64);
}

/** Recursively discover *.safetensors LoRAs in the resolved LoRA directory. */
export function discoverVideoLoras(dir = resolveVideoConfig().loraDir) {
  const found = [];
  const seen = new Set();
  if (!dir || !fs.existsSync(dir)) return found;
  const walk = (cur) => {
    let entries;
    try { entries = fs.readdirSync(cur, { withFileTypes: true }); } catch { return; }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (ent.name.startsWith('.')) continue;
      const full = path.join(cur, ent.name);
      if (ent.isDirectory()) {
        walk(full);
      } else if (ent.isFile() && /\.safetensors$/i.test(ent.name)) {
        const name = sanitizeLoraName(full);
        if (!name || seen.has(name)) continue;
        seen.add(name);
        found.push({ name, path: full });
      }
    }
  };
  walk(dir);
  return found;
}

/** Resolve LoRA arguments (registered names or file paths) into CLI flags + request entries. */
function resolveVideoLoras(raw) {
  let list = [];
  if (Array.isArray(raw)) list = raw;
  else if (raw !== undefined && raw !== null && raw !== '') list = [raw];
  if (!list.length) return { requestLoras: [], cliArgs: [] };
  if (list.length > 16) throw new PolicyError('At most 16 LoRAs can be applied per request.');

  const catalog = discoverVideoLoras();
  const byName = new Map(catalog.map((l) => [l.name.toLowerCase(), l]));
  const specs = [];
  const seen = new Set();

  for (const entry of list) {
    let rawPath = '';
    let rawName = '';
    let scale = 1;
    if (typeof entry === 'string') {
      rawPath = entry.trim();
    } else if (entry && typeof entry === 'object') {
      rawPath = str(entry.path || entry.lora || '').trim();
      rawName = str(entry.name || '').trim();
      if (entry.scale !== undefined && entry.scale !== null && entry.scale !== '') {
        scale = Number(entry.scale);
        if (!Number.isFinite(scale) || Math.abs(scale) > 10) {
          throw new PolicyError('LoRA scale must be a number with magnitude at most 10.');
        }
      }
    }
    const lookupKey = (rawName || rawPath).toLowerCase();
    const matched = lookupKey ? byName.get(lookupKey) : null;

    let abs;
    let name;
    if (matched && (!rawPath || matched.name.toLowerCase() === rawPath.toLowerCase())) {
      abs = matched.path;
      name = matched.name;
    } else {
      const p = rawPath || rawName;
      if (!p) throw new PolicyError('Each LoRA entry needs a "name" or "path" to a .safetensors file.');
      abs = path.isAbsolute(p) ? p : path.resolve(fileRoot(), p);
      if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
        throw new PolicyError(`LoRA file not found: "${p}".`);
      }
      name = sanitizeLoraName(abs);
      if (!name) throw new PolicyError(`LoRA file "${p}" has no usable name.`);
    }
    if (seen.has(name)) continue;
    seen.add(name);
    specs.push({ name, path: abs, scale });
  }

  return {
    requestLoras: specs.map((s) => ({ name: s.name, scale: s.scale })),
    cliArgs: specs.map((s) => `${s.name}=${s.path}`)
  };
}

/** Validate and normalize video generation/editing arguments. */
export function buildVideoRequest(args = {}, { sourceVideoPath } = {}) {
  const prompt = str(args.prompt).trim();
  if (!prompt) throw new PolicyError('A non-empty "prompt" is required.');

  const sizeRaw = str(args.size).trim().replace(/\s/g, '');
  const size = sizeRaw || '512x512';
  if (!/^\d+x\d+$/.test(size)) {
    throw new PolicyError(`size must be WIDTHxHEIGHT (e.g. "512x512" or "1344x768"), got "${size}".`);
  }

  let seconds = 5;
  if (args.seconds !== undefined && args.seconds !== null && args.seconds !== '') {
    seconds = Number(args.seconds);
    if (!Number.isFinite(seconds) || (seconds !== 1 && (seconds < 5 || seconds > 60.417))) {
      throw new PolicyError('seconds must be 1, or between 5 and 60.417.');
    }
  }

  let steps;
  if (args.steps !== undefined && args.steps !== null && args.steps !== '') {
    const n = Number(args.steps);
    if (!Number.isFinite(n) || n < 2 || n > 100) {
      throw new PolicyError('steps must be a number from 2 to 100.');
    }
    steps = Math.floor(n);
  }

  const gufo = {};
  const rawCfg = args.cfg_scale !== undefined && args.cfg_scale !== null && args.cfg_scale !== ''
    ? args.cfg_scale
    : args.cfg;
  if (rawCfg !== undefined && rawCfg !== null && rawCfg !== '') {
    const cfg = Number(rawCfg);
    if (!Number.isFinite(cfg) || cfg < 1 || cfg > 20) {
      throw new PolicyError('cfg_scale must be a number from 1 to 20.');
    }
    if (cfg > 1) gufo.cfg_scale = cfg;
  }

  const preset = str(args.preset).trim();
  if (preset) {
    if (!VALID_PRESETS.has(preset)) {
      throw new PolicyError(`Unknown preset "${preset}". Use one of: ${[...VALID_PRESETS].join(', ')}.`);
    }
    gufo.preset = preset;
  }

  if (steps !== undefined) gufo.steps = steps;

  if (args.seed !== undefined && args.seed !== null && args.seed !== '') {
    const seed = Number(args.seed);
    if (!Number.isFinite(seed) || seed < 0) {
      throw new PolicyError('seed must be a non-negative number.');
    }
    gufo.seed = Math.floor(seed);
  }

  if (args.decode_audio === false) {
    gufo.decode_audio = false;
  }

  const negativePrompt = str(args.negative_prompt).trim();
  const variant = str(args.variant).trim().toLowerCase() === 'original' ? 'original' : 's3';
  const { requestLoras, cliArgs } = resolveVideoLoras(args.loras);

  const files = [];
  const addFileField = (field, rawPath) => {
    const p = str(rawPath).trim();
    if (!p) return;
    const abs = resolvePath(p, { mustExist: true });
    files.push({
      field,
      abs,
      filename: path.basename(abs),
      mime: mediaMime(abs)
    });
  };

  if (sourceVideoPath !== undefined) {
    const vp = str(sourceVideoPath).trim();
    if (!vp) throw new PolicyError('A source "video" path is required for edit_video.');
    addFileField('reference_video_0', vp);
  }
  if (args.first_frame) addFileField('first_frame', args.first_frame);
  if (args.last_frame) addFileField('last_frame', args.last_frame);

  const rawRefs = Array.isArray(args.reference_images)
    ? args.reference_images
    : (args.reference_images ? [args.reference_images] : []);
  if (rawRefs.length > 8) throw new PolicyError('At most 8 reference_images are supported.');
  rawRefs.forEach((p, idx) => addFileField(`reference_${idx}`, p));

  return {
    variant,
    loraArgs: cliArgs,
    files,
    requestLoras,
    payload: {
      model: 'minimax-h3',
      prompt,
      size,
      seconds,
      ...(steps !== undefined ? { steps } : {}),
      ...(negativePrompt ? { negative_prompt: negativePrompt } : {}),
      ...(requestLoras.length ? { loras: requestLoras } : {}),
      ...(Object.keys(gufo).length ? { gufo } : {})
    }
  };
}

/** Start `gufo.exe serve video` one-shot and wait until /ready answers 200. */
async function startVideoServer({ variant = 's3', loraArgs = [], timeoutMs = 300000 } = {}) {
  const vcfg = resolveVideoConfig();
  if (!fs.existsSync(vcfg.gufoExe)) {
    throw new PolicyError(`gufo video server not found at "${vcfg.gufoExe}" (set RISRIGPT_VIDEO_EXE or Video model script in Settings).`);
  }
  if (!fs.existsSync(path.join(vcfg.modelDir, 'model_index.json'))) {
    throw new PolicyError(`MiniMax H3 model not found at "${vcfg.modelDir}" (set RISRIGPT_VIDEO_MODEL_DIR or Video model script in Settings).`);
  }
  const manifest = variant === 'original' ? vcfg.manifestOrig : vcfg.manifestS3;
  if (!fs.existsSync(manifest)) {
    throw new PolicyError(`MiniMax H3 manifest not found at "${manifest}" (set RISRIGPT_VIDEO_MANIFEST or Video model script in Settings).`);
  }
  fs.mkdirSync(vcfg.jobsRoot, { recursive: true });

  const port = await freePort(8110);
  const args = [
    'serve',
    '--host', '127.0.0.1',
    '--port', String(port),
    '--max-request-bytes', '268435456',
    '--no-webui',
    'video',
    '--model', vcfg.modelDir,
    '--served-model-name', 'minimax-h3',
    '--manifest', manifest,
    '--root', vcfg.jobsRoot,
    '--ttl', '3600'
  ];
  for (const entry of loraArgs) args.push('--lora', entry);

  const child = spawn(vcfg.gufoExe, args, {
    env: envWithFfmpeg(),
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true
  });
  setActiveGpuChild(child);
  let stderrTail = '';
  child.stderr.on('data', (d) => { stderrTail = (stderrTail + d.toString()).slice(-4000); });
  child.stdout.on('data', () => {}); // drain so pipe never stalls gufo

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`gufo video server exited (code ${child.exitCode}). ${stderrTail.slice(-800)}`);
    }
    try {
      const { status } = await httpGetJson(port, '/ready');
      if (status === 200) return { child, port };
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 1500));
  }
  await killChild(child);
  throw new Error(`gufo video server did not become ready within ${Math.round(timeoutMs / 1000)}s. ${stderrTail.slice(-800)}`);
}

function httpGetJson(port, apiPath) {
  return new Promise((resolve, reject) => {
    const req = http.get({ hostname: '127.0.0.1', port, path: apiPath }, (res) => {
      const chunks = [];
      res.on('data', (d) => chunks.push(d));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch {}
        resolve({ status: res.statusCode || 0, text, json });
      });
    });
    req.on('error', reject);
    req.setTimeout(15000, () => req.destroy(new Error(`GET ${apiPath} timed out`)));
  });
}

function httpPost(port, apiPath, headers, body) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { hostname: '127.0.0.1', port, path: apiPath, method: 'POST', headers },
      (res) => {
        const chunks = [];
        res.on('data', (d) => chunks.push(d));
        res.on('end', () => resolve({ status: res.statusCode || 0, text: Buffer.concat(chunks).toString('utf8') }));
      }
    );
    req.on('error', reject);
    req.end(body);
  });
}

function buildVideoMultipart(payload, files) {
  const boundary = `----RiSriGPTVideo${Date.now().toString(36)}`;
  const parts = [];
  const pushField = (name, value) => {
    if (value === undefined || value === null || value === '') return;
    const strVal = typeof value === 'string' ? value : JSON.stringify(value);
    parts.push(Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${strVal}\r\n`
    ));
  };

  pushField('model', payload.model);
  pushField('prompt', payload.prompt);
  pushField('size', payload.size);
  pushField('seconds', String(payload.seconds));
  if (payload.steps !== undefined) pushField('steps', String(payload.steps));
  if (payload.negative_prompt) pushField('negative_prompt', payload.negative_prompt);
  if (payload.loras) pushField('loras', payload.loras);
  if (payload.gufo) pushField('gufo', payload.gufo);

  for (const f of files) {
    const buf = fs.readFileSync(f.abs);
    parts.push(Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="${f.field}"; filename="${f.filename}"\r\nContent-Type: ${f.mime}\r\n\r\n`
    ));
    parts.push(buf);
    parts.push(Buffer.from('\r\n'));
  }
  parts.push(Buffer.from(`--${boundary}--\r\n`));
  return { body: Buffer.concat(parts), contentType: `multipart/form-data; boundary=${boundary}` };
}

function errorFromResponse(status, text) {
  let msg = text;
  try { msg = JSON.parse(text)?.error?.message || text; } catch {}
  return new Error(`video API ${status}: ${String(msg).slice(0, 500)}`);
}

async function submitVideoJob(port, { payload, files }) {
  let res;
  if (files.length > 0) {
    const { body, contentType } = buildVideoMultipart(payload, files);
    res = await httpPost(port, '/v1/videos', {
      'Content-Type': contentType,
      'Content-Length': body.length
    }, body);
  } else {
    const body = Buffer.from(JSON.stringify(payload), 'utf8');
    res = await httpPost(port, '/v1/videos', {
      'Content-Type': 'application/json',
      'Content-Length': body.length
    }, body);
  }
  if (res.status < 200 || res.status >= 300) throw errorFromResponse(res.status, res.text);
  const job = JSON.parse(res.text);
  if (!job?.id) throw new Error('Video server did not return a job id.');
  return job.id;
}

async function pollVideoJob(port, jobId, child) {
  const pollPath = `/v1/videos/${encodeURIComponent(jobId)}`;
  while (true) {
    if (child && child.exitCode !== null) {
      throw new Error(`gufo video server exited unexpectedly during job ${jobId} (code ${child.exitCode}).`);
    }
    const { status, text, json } = await httpGetJson(port, pollPath);
    if (status < 200 || status >= 300) throw errorFromResponse(status, text);
    if (json?.status === 'completed') return json;
    if (json?.status === 'failed') {
      throw new Error(json?.error?.message || 'Video generation failed.');
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
}

function downloadVideoContent(port, jobId, outAbs) {
  const contentPath = `/v1/videos/${encodeURIComponent(jobId)}/content`;
  fs.mkdirSync(path.dirname(outAbs), { recursive: true });
  return new Promise((resolve, reject) => {
    const req = http.get({ hostname: '127.0.0.1', port, path: contentPath }, (res) => {
      if ((res.statusCode || 0) !== 200) {
        const chunks = [];
        res.on('data', (d) => chunks.push(d));
        res.on('end', () => reject(errorFromResponse(res.statusCode || 0, Buffer.concat(chunks).toString('utf8'))));
        return;
      }
      const ws = fs.createWriteStream(outAbs);
      res.pipe(ws);
      ws.on('finish', () => {
        ws.close(() => {
          const bytes = fs.existsSync(outAbs) ? fs.statSync(outAbs).size : 0;
          if (!bytes) return reject(new Error('Downloaded video file was empty.'));
          resolve(bytes);
        });
      });
      ws.on('error', reject);
      res.on('error', reject);
    });
    req.on('error', reject);
  });
}

async function runVideoJob(reqSpec, outRel) {
  const absOut = resolvePath(outRel, { mustExist: false });
  return withGpuExclusive(async () => {
    const { child, port } = await startVideoServer({
      variant: reqSpec.variant,
      loraArgs: reqSpec.loraArgs
    });
    try {
      const jobId = await submitVideoJob(port, reqSpec);
      await pollVideoJob(port, jobId, child);
      const bytes = await downloadVideoContent(port, jobId, absOut);
      return { abs: absOut, rel: outRel, bytes, jobId };
    } finally {
      await killChild(child);
    }
  });
}

function upscaledVideoName(absSrc, scaleNum) {
  const base = path.basename(absSrc).replace(/\.(mp4|webm|mov|mkv|avi)$/i, '');
  const dir = path.dirname(absSrc);
  let rel = `${base}-upscaled-${scaleNum}x.mp4`;
  if (fs.existsSync(path.join(dir, rel))) rel = `${base}-upscaled-${scaleNum}x-${stamp()}.mp4`;
  return { dir, rel };
}

/**
 * One-shot SeedVR2 video upscale (`gufo.exe video --profile --model <seedvr2>
 * --preset 2x|4x --reference-video <in> --output <out> seedvr2-3b|seedvr2-7b`).
 */
export async function upscaleVideo({ srcAbs, model = '3b', scale = 2, targetHeight = 0, steps = 0, seed, outDir, outRel }) {
  if (!fs.existsSync(GUFO_EXE)) {
    throw new PolicyError(`gufo exe not found at "${GUFO_EXE}" (set RISRIGPT_VIDEO_EXE).`);
  }
  if (!fs.existsSync(srcAbs)) throw new PolicyError(`Input video not found: "${srcAbs}".`);

  const variant = str(model).trim().toLowerCase() === '7b' ? 'seedvr2-7b' : 'seedvr2-3b';
  const scaleNum = Number(scale) === 4 ? 4 : 2;
  const out = outRel ? { dir: outDir || path.dirname(srcAbs), rel: outRel } : upscaledVideoName(srcAbs, scaleNum);
  const outAbs = path.join(out.dir, out.rel);

  return withGpuExclusive(async () => {
    if (!fs.existsSync(UPSCALER_DIR)) {
      throw new PolicyError(`SeedVR2 weights not found in "${UPSCALER_DIR}" (set RISRIGPT_UPSCALER_DIR).`);
    }
    const diT = fs.readdirSync(UPSCALER_DIR).find((f) => /^seedvr2_.*\.safetensors$/i.test(f));
    const vae = fs.readdirSync(UPSCALER_DIR).find((f) => /vae.*\.safetensors$/i.test(f));
    if (!diT || !vae) {
      throw new PolicyError(`SeedVR2 weights not found in "${UPSCALER_DIR}" (set RISRIGPT_UPSCALER_DIR).`);
    }
    const args = [
      'video', '--profile',
      '--model', UPSCALER_DIR,
      '--preset', `${scaleNum}x`,
      '--reference-video', srcAbs,
      '--output', outAbs
    ];
    const hNum = Number(targetHeight);
    if (Number.isFinite(hNum) && hNum > 0) args.push('--output-height', String(Math.floor(hNum)));
    const stepsNum = Number(steps);
    if (Number.isFinite(stepsNum) && stepsNum > 0) args.push('--steps', String(Math.floor(stepsNum)));
    const seedNum = Number(seed);
    if (Number.isFinite(seedNum)) args.push('--seed', String(Math.floor(seedNum)));
    args.push(variant);

    fs.mkdirSync(out.dir, { recursive: true });
    const child = spawn(GUFO_EXE, args, {
      env: envWithFfmpeg(),
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true
    });
    setActiveGpuChild(child);
    let stderrTail = '';
    child.stderr.on('data', (d) => { stderrTail = (stderrTail + d.toString()).slice(-4000); });
    child.stdout.on('data', () => {});
    const code = await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', resolve);
    });
    if (code !== 0 || !fs.existsSync(outAbs)) {
      throw new Error(`SeedVR2 ${variant} video upscale failed (exit ${code}). ${stderrTail.slice(-800)}`);
    }
    return { abs: outAbs, rel: out.rel, bytes: fs.statSync(outAbs).size, scale: scaleNum, variant };
  });
}

const LORA_SCHEMA = {
  type: 'array',
  items: {
    type: 'object',
    properties: {
      name: { type: 'string', description: 'Registered LoRA name from list_loras.' },
      path: { type: 'string', description: 'Path to a .safetensors LoRA file (absolute or relative to the chat folder).' },
      scale: { type: 'number', description: 'LoRA strength, default 1.' }
    }
  },
  description: 'Optional LoRA adapters (max 16). Each entry is { name?, path?, scale? } or a LoRA name/path string.'
};

export const videoTools = [
  {
    name: 'list_loras',
    readOnly: true,
    description: 'List installed MiniMax H3 video LoRA adapters available in the LoRA directory.',
    inputSchema: { type: 'object', properties: {} },
    async handler() {
      const loras = discoverVideoLoras();
      if (!loras.length) {
        return `No .safetensors LoRAs found in "${VIDEO_LORA_DIR}".`;
      }
      return `Available MiniMax H3 LoRAs (${loras.length}):\n` +
        loras.map((l) => `- ${l.name} (${l.path})`).join('\n');
    }
  },
  {
    name: 'generate_video',
    destructive: true,
    description:
      'Generate an MP4 video (with optional audio) using MiniMax H3 Ref2VA. Supports LoRAs, CFG scale, negative prompt, reference images, first frame, and last frame. ' +
      'Closes the LLM server to free GPU VRAM, runs MiniMax H3, saves the MP4 into the chat folder, and restarts the LLM server.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'Detailed description of the video scene, motion, and audio/sound.' },
        negative_prompt: { type: 'string', description: 'What to avoid when cfg_scale > 1.0.' },
        size: { type: 'string', description: 'Video resolution WIDTHxHEIGHT (e.g. "512x512", "832x480", "1344x768"). Default: "512x512".' },
        seconds: { type: 'number', description: 'Duration in seconds: 1, or 5 to 60.417. Default: 5.' },
        steps: { type: 'number', description: 'Diffusion steps (2-100).' },
        cfg_scale: { type: 'number', description: 'Classifier-free guidance scale (1-20). 1.0 disables CFG; 3.0-3.5 reduces artifacts.' },
        preset: { type: 'string', enum: ['exact', 'exact-1344x768', 'fast', 'aggressive', 'dev'], description: 'MiniMax H3 sampling preset.' },
        seed: { type: 'number', description: 'Fix the RNG seed for reproducibility.' },
        decode_audio: { type: 'boolean', description: 'Whether to decode/include generated audio (default true; pass false for silent video).' },
        loras: LORA_SCHEMA,
        reference_images: { type: 'array', items: { type: 'string' }, description: 'Reference image paths (1-8) for subject/character consistency.' },
        first_frame: { type: 'string', description: 'Path to an image to use as the starting frame.' },
        last_frame: { type: 'string', description: 'Path to an image to use as the ending frame.' },
        variant: { type: 'string', enum: ['s3', 'original'], description: 'Ref2VA manifest variant: "s3" (Sulphur-3 INT8, default) or "original" (FP8/INT8).' },
        path: { type: 'string', description: 'Where to save the MP4, relative to the chat folder. Default: generated-video-<timestamp>.mp4.' }
      },
      required: ['prompt']
    },
    async handler(args) {
      const spec = buildVideoRequest(args);
      const baseName = str(args.path).trim() || `generated-video-${stamp()}.mp4`;
      const rel = /\.mp4$/i.test(baseName) ? baseName : `${baseName}.mp4`;
      const out = await runVideoJob(spec, rel);
      return `Generated video with MiniMax H3 Ref2VA (${spec.variant}):\n${out.rel} (${Math.round(out.bytes / 1024)} KB)\n` +
        `The video server was stopped and the LLM server was restarted.`;
    }
  },
  {
    name: 'edit_video',
    destructive: true,
    description:
      'Edit, restyle, or character-swap an existing video with MiniMax H3 Ref2VA (`reference_video_0`). ' +
      'Optionally pass reference_images (e.g. target character face), first_frame, last_frame, LoRAs (such as h3_character_swap_v1.5), and cfg_scale. ' +
      'Closes the LLM server to free VRAM, saves the edited MP4 into the chat folder, and restarts the LLM server.',
    inputSchema: {
      type: 'object',
      properties: {
        video: { type: 'string', description: 'Path to the source video (MP4/WebM/MOV), relative to the chat folder or absolute.' },
        prompt: { type: 'string', description: 'Edit / character-swap / restyle instruction.' },
        negative_prompt: { type: 'string', description: 'What to avoid when cfg_scale > 1.0.' },
        reference_images: { type: 'array', items: { type: 'string' }, description: 'Reference image paths (1-8) for character swap or style reference.' },
        first_frame: { type: 'string', description: 'Optional path to a starting keyframe image.' },
        last_frame: { type: 'string', description: 'Optional path to an ending keyframe image.' },
        loras: LORA_SCHEMA,
        cfg_scale: { type: 'number', description: 'CFG scale (1-20). Note: character swap LoRA typically works best at 1.0.' },
        size: { type: 'string', description: 'Output WIDTHxHEIGHT. Default: "512x512".' },
        seconds: { type: 'number', description: 'Output duration in seconds (1, or 5 to 60.417). Default: 5.' },
        steps: { type: 'number', description: 'Diffusion steps (2-100).' },
        preset: { type: 'string', enum: ['exact', 'exact-1344x768', 'fast', 'aggressive', 'dev'], description: 'MiniMax H3 sampling preset.' },
        seed: { type: 'number', description: 'Fix the RNG seed.' },
        decode_audio: { type: 'boolean', description: 'Whether to output audio (default true; pass false for silent).' },
        variant: { type: 'string', enum: ['s3', 'original'], description: 'Ref2VA manifest variant: "s3" (default) or "original".' },
        path: { type: 'string', description: 'Where to save the edited MP4, relative to the chat folder. Default: edited-video-<timestamp>.mp4.' }
      },
      required: ['video', 'prompt']
    },
    async handler(args) {
      const spec = buildVideoRequest(args, { sourceVideoPath: args.video });
      const baseName = str(args.path).trim() || `edited-video-${stamp()}.mp4`;
      const rel = /\.mp4$/i.test(baseName) ? baseName : `${baseName}.mp4`;
      const out = await runVideoJob(spec, rel);
      return `Edited video with MiniMax H3 Ref2VA (${spec.variant}):\n${out.rel} (${Math.round(out.bytes / 1024)} KB)\n` +
        `The video server was stopped and the LLM server was restarted.`;
    }
  },
  {
    name: 'upscale_video',
    destructive: true,
    description:
      'Upscale a video (2x or 4x) with SeedVR2 (3B or 7B checkpoint). ' +
      'Closes the LLM server to free VRAM, saves the upscaled MP4 into the chat folder, and restarts the LLM server.',
    inputSchema: {
      type: 'object',
      properties: {
        video: { type: 'string', description: 'Path to the source video to upscale, relative to the chat folder or absolute.' },
        model: { type: 'string', enum: ['3b', '7b'], description: 'SeedVR2 model variant: "3b" (faster, default) or "7b" (more detail).' },
        scale: { type: 'number', enum: [2, 4], description: 'Upscale factor: 2 (default) or 4.' },
        target_height: { type: 'number', description: 'Optional explicit output height in pixels.' },
        steps: { type: 'number', description: 'Optional SeedVR2 diffusion steps (1-50).' },
        seed: { type: 'number', description: 'Optional RNG seed.' },
        path: { type: 'string', description: 'Optional output MP4 path relative to the chat folder.' }
      },
      required: ['video']
    },
    async handler(args) {
      const srcPath = str(args.video).trim();
      if (!srcPath) throw new PolicyError('A source "video" path is required.');
      const srcAbs = resolvePath(srcPath, { mustExist: true });
      const outPath = str(args.path).trim();
      let outDir;
      let outRel;
      if (outPath) {
        const outAbs = resolvePath(/\.mp4$/i.test(outPath) ? outPath : `${outPath}.mp4`, { mustExist: false });
        outDir = path.dirname(outAbs);
        outRel = path.basename(outAbs);
      }
      const res = await upscaleVideo({
        srcAbs,
        model: args.model,
        scale: args.scale,
        targetHeight: args.target_height,
        steps: args.steps,
        seed: args.seed,
        outDir,
        outRel
      });
      return `Upscaled video with ${res.variant} (${res.scale}x):\n${res.rel} (${Math.round(res.bytes / 1024)} KB)\n` +
        `The LLM server was restarted.`;
    }
  }
];
