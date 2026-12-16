/**
 * Built-in MCP server: `qwen_image` (Qwen-Image-2.1 generation and editing).
 *
 * Every call is a one-shot: spawn `gufo.exe serve image` with the Qwen-Image-2.1
 * model, wait for /ready, POST to the OpenAI-compatible image API, save the PNG
 * into the chat folder, then kill the process. The model is never served
 * continuously — the GPU loads the weights per call.
 *
 * Guidance for coding agents (from the qwen-image-2.1-prompt-guide skill):
 * - Write prompts as fluent natural sentences, front-loading the subject;
 *   SD-style tag lists and (term:1.5) weights are ignored by the model.
 * - Any string that must appear inside the image goes in double quotes, verbatim.
 * - Pass the aspect ratio as a parameter, never inside the prompt text.
 * - No quality boosters ("masterpiece", "8K", "highly detailed").
 * - Edit prompts are short imperatives plus a preserve clause: "Change X to Y.
 *   Keep everything else unchanged." One logical edit per pass.
 * - With 2+ reference images, refer to them as <image1>, <image2>, ...
 */
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import https from 'node:https';
import { spawn } from 'node:child_process';
import { resolvePath, fileRoot, PolicyError } from './policy.js';
import { db, getSetting } from '../../db.js';
import {
  withGpuExclusive, setActiveGpuChild, stopGpuChild, killChild, freePort, stamp, parseScriptVars,
  makeAbortError, spawnExecutable, pipeLines, abortableSleep, parseProgressFromLine, createProgressReporter
} from './gpuMedia.js';
// NOTE: currentTurnContext comes from chatService.js, which re-enters this
// module through mcpManager → builtin/index.js. A static import would make
// index.js evaluate its BUILTIN_SERVERS literal while imageTools is still in
// TDZ, so it is imported lazily (await import) inside the async fallback.

const str = (v) => (typeof v === 'string' ? v : v == null ? '' : String(v));

const IS_WINDOWS = process.platform === 'win32';

/** Where gufo.exe lives; override with RISRIGPT_IMAGE_EXE. */
const GUFO_EXE = process.env.RISRIGPT_IMAGE_EXE ||
  (IS_WINDOWS ? 'C:\\AI\\gufo\\build\\windows-release\\gufo.exe' : '');

/** Diffusers-layout model directory; override with RISRIGPT_IMAGE_MODEL_DIR. */
const MODEL_DIR = process.env.RISRIGPT_IMAGE_MODEL_DIR ||
  'C:\\AI\\gufo-image-models-int8\\qwen-image-2.1';

/** SeedVR2 weights folder (flat: ema_vae + seedvr2_* checkpoints); override with RISRIGPT_UPSCALER_DIR. */
const UPSCALER_DIR = process.env.RISRIGPT_UPSCALER_DIR ||
  'C:\\AI\\gufo-upscaler-seedvr';

/** Native 2K pixel sizes per aspect ratio (skill: capabilities.md). */
const RATIOS = {
  '1:1': '2048x2048',
  '4:3': '2400x1792',
  '3:2': '2528x1696',
  '16:9': '2752x1536',
  '3:4': '1792x2400',
  '2:3': '1696x2528',
  '9:16': '1536x2752'
};

/** Default output size when neither `size` nor `ratio` is given (both tools). */
export const DEFAULT_SIZE = '512x512';

/** Resolve gufo.exe and Qwen-Image-2.1 model directory from Settings -> env -> default. */
export function resolveImageConfig() {
  let gufoExe = GUFO_EXE;
  let modelDir = MODEL_DIR;
  const scriptOrDir = (getSetting('image_model_script') || '').trim() ||
    (process.env.RISRIGPT_IMAGE_SCRIPT || '').trim();
  if (!scriptOrDir || !fs.existsSync(scriptOrDir)) return { gufoExe, modelDir };

  let st;
  try { st = fs.statSync(scriptOrDir); } catch { return { gufoExe, modelDir }; }
  if (st.isDirectory()) {
    if (fs.existsSync(path.join(scriptOrDir, 'model_index.json'))) {
      modelDir = scriptOrDir;
    } else if (fs.existsSync(path.join(scriptOrDir, 'qwen-image-2.1', 'model_index.json'))) {
      modelDir = path.join(scriptOrDir, 'qwen-image-2.1');
    } else {
      modelDir = scriptOrDir;
    }
    return { gufoExe, modelDir };
  }

  const vars = parseScriptVars(scriptOrDir);
  if (vars) {
    if (vars.gufoExe) gufoExe = vars.gufoExe;
    const candidate = vars.modelLocation || vars.modelDir || vars.cliModel ||
      vars.envVars.MODEL_LOCATION || vars.envVars.MODEL_DIR;
    if (candidate) {
      if (fs.existsSync(path.join(candidate, 'model_index.json'))) {
        modelDir = candidate;
      } else if (fs.existsSync(path.join(candidate, 'qwen-image-2.1', 'model_index.json')) ||
        fs.existsSync(path.join(candidate, 'qwen-image-2.1'))) {
        modelDir = path.join(candidate, 'qwen-image-2.1');
      } else {
        modelDir = candidate;
      }
    }
  }
  return { gufoExe, modelDir };
}

/**
 * Start gufo serve image and wait until /ready answers. Returns { child, port }.
 * `loraArgs` registers the LoRA adapters this request may use, as
 * `["name=path", ...]`; gufo resolves request `loras` entries by that name.
 * The child is killed by the caller once the image call is done.
 */
const IMAGE_READY_TIMEOUT_MS = (() => {
  const n = parseInt(process.env.RISRIGPT_IMAGE_READY_TIMEOUT_MS ?? '', 10);
  return Number.isFinite(n) && n > 0 ? n : 600000;
})();

async function startImageServer(loraArgs = [], timeoutMs = IMAGE_READY_TIMEOUT_MS, reporter = null) {
  const { gufoExe, modelDir } = resolveImageConfig();
  if (!fs.existsSync(gufoExe)) {
    throw new PolicyError(`gufo image server not found at "${gufoExe}" (set RISRIGPT_IMAGE_EXE or Image model script in Settings).`);
  }
  if (!fs.existsSync(path.join(modelDir, 'model_index.json'))) {
    throw new PolicyError(`Qwen-Image-2.1 model not found at "${modelDir}" (set RISRIGPT_IMAGE_MODEL_DIR or Image model script in Settings).`);
  }
  const port = await freePort();
  const args = [
    'serve', 'image',
    '--host', '127.0.0.1',
    '--port', String(port),
    '--model', modelDir,
    '--served-model-name', 'qwen-image-2.1',
    '--no-webui'
  ];
  for (const entry of loraArgs) args.push('--lora', entry);
  reporter?.progress({ phase: 'starting', progress: 5, status: 'Starting image server…' });
  reporter?.log(`[image] Spawning ${path.basename(gufoExe)} on port ${port}…`);
  const child = spawnExecutable(gufoExe, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  setActiveGpuChild(child);
  let stderrTail = '';
  const onLine = (line) => {
    reporter?.log(line);
    const p = parseProgressFromLine(line);
    if (p) {
      const scaled = p.progress != null ? Math.min(94, Math.max(15, Math.round(15 + p.progress * 0.78))) : undefined;
      reporter?.progress({
        phase: 'generating',
        ...(scaled != null ? { progress: scaled } : {}),
        ...(p.step != null ? { step: p.step, total: p.total } : {}),
        status: p.step != null && p.total ? `Step ${p.step}/${p.total}` : `Running (${p.progress ?? 0}%)`
      });
    }
  };
  pipeLines(child.stderr, (line) => {
    stderrTail = `${stderrTail}\n${line}`.slice(-4000);
    onLine(line);
  });
  pipeLines(child.stdout, onLine);

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (reporter?.signal?.aborted) {
      await killChild(child);
      throw makeAbortError();
    }
    if (child.exitCode !== null) {
      throw new Error(`gufo image server exited (code ${child.exitCode}). ${stderrTail.slice(-800)}`);
    }
    try {
      const res = await fetch(`http://127.0.0.1:${port}/ready`);
      if (res.ok) {
        reporter?.progress({ phase: 'ready', progress: 15, status: 'Image server ready' });
        reporter?.log('[image] Image server ready.');
        return { child, port };
      }
    } catch { /* not up yet */ }
    try {
      await abortableSleep(1500, reporter?.signal);
    } catch (e) {
      await killChild(child);
      throw e;
    }
  }
  await killChild(child);
  throw new Error(`gufo image server did not become ready within ${Math.round(timeoutMs / 1000)}s. ${stderrTail.slice(-800)}`);
}

/** POST via node:http (no undici headers timeout — generation can take minutes). */
function postHttp(port, apiPath, headers, body, signal = null) {
  if (signal?.aborted) return Promise.reject(makeAbortError());
  return new Promise((resolve, reject) => {
    let settled = false;
    const req = http.request(
      { host: '127.0.0.1', port, path: apiPath, method: 'POST', headers },
      (res) => {
        const chunks = [];
        res.on('data', (d) => chunks.push(d));
        res.on('end', () => {
          if (settled) return;
          settled = true;
          signal?.removeEventListener('abort', onAbort);
          resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') });
        });
      }
    );
    function onAbort() {
      if (settled) return;
      settled = true;
      req.destroy(makeAbortError());
      reject(makeAbortError());
    }
    signal?.addEventListener('abort', onAbort, { once: true });
    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      reject(err);
    });
    req.end(body);
  });
}

function errorFromResponse(status, text) {
  let msg = text;
  try { msg = JSON.parse(text)?.error?.message || text; } catch {}
  return new Error(`image API ${status}: ${String(msg).slice(0, 500)}`);
}

/** POST JSON to the image API and return the parsed body. */
async function postJson(port, apiPath, payload, signal = null) {
  const body = JSON.stringify(payload);
  const { status, text } = await postHttp(port, apiPath, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(body)
  }, body, signal);
  if (status !== 200) throw errorFromResponse(status, text);
  return JSON.parse(text);
}

/** Build the multipart body for /v1/images/edits (gufo requires multipart). */
function buildMultipart(fields, images) {
  const boundary = `----RiSriGPT${Date.now().toString(36)}`;
  const parts = [];
  for (const [name, value] of Object.entries(fields)) {
    if (value === undefined || value === null || value === '') continue;
    parts.push(Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${typeof value === 'string' ? value : JSON.stringify(value)}\r\n`
    ));
  }
  for (const [name, buf] of images) {
    parts.push(Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="${name}"; filename="${name}.png"\r\nContent-Type: image/png\r\n\r\n`
    ));
    parts.push(buf);
    parts.push(Buffer.from('\r\n'));
  }
  parts.push(Buffer.from(`--${boundary}--\r\n`));
  return { body: Buffer.concat(parts), contentType: `multipart/form-data; boundary=${boundary}` };
}

async function postMultipart(port, apiPath, fields, images, signal = null) {
  const { body, contentType } = buildMultipart(fields, images);
  const { status, text } = await postHttp(port, apiPath, {
    'Content-Type': contentType,
    'Content-Length': body.length
  }, body, signal);
  if (status !== 200) throw errorFromResponse(status, text);
  return JSON.parse(text);
}

/** Save base64 PNGs into the chat folder and return their absolute paths. */
function saveImages(baseName, dataItems) {
  const saved = [];
  dataItems.forEach((item, i) => {
    // baseName already ends in .png (handlers guarantee it); keep that true here.
    const rel = dataItems.length > 1
      ? `${baseName.replace(/\.png$/i, '')}-${i + 1}.png`
      : baseName;
    const abs = resolvePath(rel, { mustExist: false });
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, Buffer.from(item.b64_json || '', 'base64'));
    saved.push({ rel, abs, bytes: fs.statSync(abs).size });
  });
  return saved;
}

/** Parse an optional numeric parameter with inclusive bounds. */
function num(args, key, low, high) {
  if (args[key] === undefined || args[key] === null || args[key] === '') return undefined;
  const v = Number(args[key]);
  if (!Number.isFinite(v) || v < low || v > high) {
    throw new PolicyError(`${key} must be a number from ${low} to ${high}.`);
  }
  return v;
}

/**
 * Normalise the `loras` argument: raw paths per request, nothing pre-registered.
 * Accepts `["path.png", ...]`, `[{path, scale}]` or a single entry. Each path
 * must exist; the gufo CLI registers it as `--lora <name>=<path>` (name = file
 * basename without extension) and the request references it by that name.
 * Returns `[{ name, path, scale }]`.
 */
function loraSpecs(args) {
  const raw = args.loras;
  let list = [];
  if (Array.isArray(raw)) list = raw;
  else if (raw !== undefined && raw !== null && raw !== '') list = [raw];
  const specs = list.map((entry) => {
    let p;
    let scale = 1;
    if (typeof entry === 'string') p = entry.trim();
    else if (entry && typeof entry === 'object') {
      p = str(entry.path || entry.lora || '').trim();
      if (entry.scale !== undefined && entry.scale !== null && entry.scale !== '') {
        scale = Number(entry.scale);
        if (!Number.isFinite(scale) || Math.abs(scale) > 10) {
          throw new PolicyError('LoRA scale must be a number with magnitude at most 10.');
        }
      }
    }
    if (!p) throw new PolicyError('Each LoRA entry needs a "path" to a .safetensors file.');
    // LoRA files usually live outside the chat folder, so resolve relative
    // paths against the file root without the restricted-mode sandbox.
    const abs = path.isAbsolute(p) ? p : path.resolve(fileRoot(), p);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
      throw new PolicyError(`LoRA file not found: "${p}".`);
    }
    const file = path.basename(abs);
    // gufo validates adapter names against [A-Za-z0-9._-] (1-64 chars), so
    // sanitise the basename — "My Lora.safetensors" would be rejected.
    const name = file
      .replace(/\.(safetensors|ckpt|pt|bin|gguf)$/i, '')
      .replace(/[^A-Za-z0-9._-]+/g, '_')
      .slice(0, 64);
    if (!name) throw new PolicyError(`LoRA file "${p}" has no usable name.`);
    return { name, path: abs, scale };
  });
  if (specs.length > 16) throw new PolicyError('At most 16 LoRAs can be applied per request.');
  // gufo rejects duplicate adapter names both at spawn and per request; if the
  // model passed two files sharing a basename, keep the first.
  const seen = new Set();
  return specs.filter((s) => (seen.has(s.name) ? false : (seen.add(s.name), true)));
}

/** Shared parameter handling for both tools. */
function commonArgs(args, fallbackSize = DEFAULT_SIZE) {
  const prompt = str(args.prompt).trim();
  if (!prompt) throw new PolicyError('A non-empty "prompt" is required.');
  const out = { prompt };

  // Aspect ratio -> pixel size. Explicit `size` wins over `ratio`.
  const size = str(args.size).trim();
  const ratio = str(args.ratio).trim();
  if (size && size.toLowerCase() === 'auto') {
    out.size = 'auto';
  } else if (size && /\d+x\d+/.test(size)) {
    out.size = size.replace(/\s/g, '');
  } else if (ratio) {
    const key = ratio.replace(/\s/g, '');
    if (RATIOS[key]) out.size = RATIOS[key];
    else throw new PolicyError(`Unknown ratio "${ratio}". Use one of: ${Object.keys(RATIOS).join(', ')}.`);
  } else {
    // Small square default: generations and edits are far faster at 512 px.
    out.size = fallbackSize || DEFAULT_SIZE;
  }

  const neg = str(args.negative_prompt);
  if (neg.trim()) out.negative_prompt = neg;
  const rawGuid = args.guidance_scale !== undefined && args.guidance_scale !== null && args.guidance_scale !== ''
    ? args.guidance_scale
    : args.guidance;
  if (rawGuid !== undefined && rawGuid !== null && rawGuid !== '') {
    const g = Number(rawGuid);
    if (!Number.isFinite(g) || g < 0 || g > 100) throw new PolicyError('guidance_scale must be a number from 0 to 100.');
    out.guidance_scale = g;
  }
  const strength = num(args, 'strength', 0.01, 1);
  if (strength !== undefined) out.strength = strength;
  const loras = loraSpecs(args);
  if (loras.length) out.loras = loras.map((l) => ({ name: l.name, scale: l.scale }));

  if (args.seed !== undefined && args.seed !== null && args.seed !== '') {
    const seed = Number(args.seed);
    if (!Number.isFinite(seed) || seed < 0) throw new PolicyError('seed must be a non-negative number.');
    out.seed = Math.floor(seed);
  }
  if (args.steps !== undefined && args.steps !== null && args.steps !== '') {
    const steps = Number(args.steps);
    if (!Number.isFinite(steps) || steps < 2 || steps > 100) throw new PolicyError('steps must be a number from 2 to 100.');
    out.steps = Math.floor(steps);
  }
  if (args.n !== undefined && args.n !== null && args.n !== '') {
    const n = Number(args.n);
    if (!Number.isFinite(n) || n < 1 || n > 10) throw new PolicyError('n must be a number from 1 to 10.');
    out.n = Math.floor(n);
  }
  const bg = str(args.background).trim();
  if (bg) {
    if (!['auto', 'opaque', 'transparent'].includes(bg)) {
      throw new PolicyError('background must be auto, opaque or transparent.');
    }
    out.background = bg;
  }
  // LoRA adapters are registered at spawn (nothing is pre-registered), so the
  // handler needs the file paths, not just the request names: return them
  // alongside the request body.
  return { body: out, loraArgs: loras.map((l) => `${l.name}=${l.path}`) };
}

/* ── Attached-image fallback for edit_image ──
 * Images attached in the chat never travel as tool arguments — they arrive as
 * the user message's `image_url` (a data: URL or an http(s) link). When the
 * model calls edit_image with no `images`, the latest attached image of this
 * conversation is used instead. */

const MAX_IMAGE_FETCH_BYTES = 50 * 1024 * 1024;

/** GET via node:http (same reasoning as postHttp: no undici timeout issues). */
function fetchUrlBuffer(url, hops = 0) {
  if (hops > 5) return Promise.reject(new Error(`Too many redirects fetching ${url}`));
  const mod = /^https:/i.test(url) ? https : http;
  return new Promise((resolve, reject) => {
    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    };
    const req = mod.get(url, (res) => {
      const code = res.statusCode || 0;
      if (code >= 300 && code < 400 && res.headers.location) {
        res.resume();
        let nextUrl;
        try {
          nextUrl = new URL(res.headers.location, url).href;
        } catch {
          return fail(new Error(`Invalid redirect URL fetching ${url}`));
        }
        settled = true;
        return resolve(fetchUrlBuffer(nextUrl, hops + 1));
      }
      if (code < 200 || code >= 300) {
        res.resume();
        return fail(new Error(`HTTP ${code} fetching ${url}`));
      }
      let total = 0;
      const chunks = [];
      res.on('data', (d) => {
        if (settled) return;
        total += d.length;
        if (total > MAX_IMAGE_FETCH_BYTES) {
          const err = new Error(`Response exceeded ${MAX_IMAGE_FETCH_BYTES} bytes fetching ${url}`);
          fail(err);
          req.destroy(err);
          return;
        }
        chunks.push(d);
      });
      res.on('end', () => {
        if (settled) return;
        settled = true;
        resolve(Buffer.concat(chunks));
      });
      res.on('error', fail);
    });
    req.on('error', fail);
    req.setTimeout(15000, () => {
      const err = new Error(`timed out fetching ${url}`);
      fail(err);
      req.destroy(err);
    });
  });
}

/** Buffer for one image URL value: data:, http(s):, or a chat-folder path. */
async function imageBufferFrom(value) {
  const v = str(value).trim();
  if (!v) return null;
  if (v.startsWith('data:')) {
    const comma = v.indexOf(',');
    if (comma < 0) return null;
    const meta = v.slice(0, comma);
    const buf = Buffer.from(v.slice(comma + 1), meta.includes(';base64') ? 'base64' : 'utf8');
    return buf.length ? buf : null;
  }
  if (/^https?:\/\//i.test(v)) {
    const buf = await fetchUrlBuffer(v);
    return buf && buf.length ? buf : null;
  }
  const abs = resolvePath(v, { mustExist: true });
  return fs.existsSync(abs) ? fs.readFileSync(abs) : null;
}

/** The latest user-attached image of the active conversation, as a buffer. */
async function conversationImageBuffer() {
  const { currentTurnContext } = await import('../chatService.js');
  const convId = currentTurnContext()?.conversation?.id;
  if (!convId) return null;
  const row = db
    .prepare("SELECT image_url FROM messages WHERE conversation_id = ? AND role = 'user' AND image_url IS NOT NULL AND image_url != '' ORDER BY id DESC LIMIT 1")
    .get(Number(convId));
  if (!row?.image_url) return null;
  try {
    return await imageBufferFrom(row.image_url);
  } catch {
    return null;
  }
}

const PROMPT_RULES =
  'Prompt rules (Qwen-Image-2.1): fluent natural sentences, never tag lists; ' +
  'front-load the subject (subject -> environment -> style -> composition -> lighting); ' +
  'text that must appear inside the image goes in double quotes, verbatim; ' +
  'never mention ratios or resolutions in the prompt (pass them as parameters); ' +
  'no quality boosters like "masterpiece" or "8K".';

function runPythonImage(script, payload) {
  return new Promise((resolve, reject) => {
    const child = spawn('python', ['-c', script], {
      env: { ...process.env, RI_IMG_ARGS: JSON.stringify(payload) },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
    child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
    child.on('error', (err) => {
      if (err?.code === 'ENOENT') reject(new PolicyError('python is required for scale_image / crop_image / detect_faces.'));
      else reject(err);
    });
    child.on('exit', (code) => {
      if (code !== 0) {
        return reject(new PolicyError(`Image utility failed (exit ${code}): ${(stderr || stdout).trim().slice(-600)}`));
      }
      try {
        resolve(JSON.parse(stdout.trim()));
      } catch {
        reject(new Error(`Unexpected output from image utility: ${stdout.slice(0, 300)}`));
      }
    });
  });
}

const IMAGE_OUT_EXT_RE = /\.(png|jpe?g|webp|bmp)$/i;

export async function scaleImage(args = {}) {
  const srcRaw = str(args.image).trim();
  if (!srcRaw) throw new PolicyError('An "image" path is required.');
  const srcAbs = resolvePath(srcRaw, { mustExist: true });
  const workdir = path.resolve(resolvePath('.', { mustExist: true }));
  const resample = str(args.resample || 'lanczos').trim().toLowerCase();
  if (!['lanczos', 'bicubic', 'bilinear', 'nearest'].includes(resample)) {
    throw new PolicyError('resample must be one of: lanczos, bicubic, bilinear, nearest.');
  }
  const scale = args.scale !== undefined && args.scale !== null && args.scale !== '' ? Number(args.scale) : null;
  const width = args.width !== undefined && args.width !== null && args.width !== '' ? Math.round(Number(args.width)) : null;
  const height = args.height !== undefined && args.height !== null && args.height !== '' ? Math.round(Number(args.height)) : null;
  const maxSide = args.max_side !== undefined && args.max_side !== null && args.max_side !== '' ? Math.round(Number(args.max_side)) : null;
  if (scale !== null && (!Number.isFinite(scale) || scale <= 0 || scale > 4)) {
    throw new PolicyError('scale must be > 0 and <= 4 (e.g. 0.5 for 50% downscale).');
  }
  if (width !== null && (!Number.isFinite(width) || width < 1 || width > 16384)) throw new PolicyError('width must be 1..16384.');
  if (height !== null && (!Number.isFinite(height) || height < 1 || height > 16384)) throw new PolicyError('height must be 1..16384.');
  if (maxSide !== null && (!Number.isFinite(maxSide) || maxSide < 1 || maxSide > 16384)) throw new PolicyError('max_side must be 1..16384.');

  const srcExt = path.extname(srcAbs) || '.png';
  const srcBase = path.basename(srcAbs, srcExt).replace(/[^A-Za-z0-9._-]+/g, '_') || 'image';
  let relOut = str(args.path).trim();
  if (!relOut) relOut = `.tmp/${srcBase}-scaled-${stamp()}.png`;
  else if (!IMAGE_OUT_EXT_RE.test(relOut)) relOut = `${relOut}.png`;
  const outAbs = resolvePath(relOut, { mustExist: false });
  fs.mkdirSync(path.dirname(outAbs), { recursive: true });

  const py = `
import json, os
from PIL import Image
a = json.loads(os.environ['RI_IMG_ARGS'])
im = Image.open(a['src'])
w, h = im.size
res_map = {'lanczos': Image.Resampling.LANCZOS, 'bicubic': Image.Resampling.BICUBIC, 'bilinear': Image.Resampling.BILINEAR, 'nearest': Image.Resampling.NEAREST}
nw, nh = w, h
if a['width'] and a['height']:
    nw, nh = a['width'], a['height']
elif a['width']:
    nw = a['width']; nh = max(1, round(h * (nw / w)))
elif a['height']:
    nh = a['height']; nw = max(1, round(w * (nh / h)))
elif a['max_side']:
    m = max(w, h)
    if m > a['max_side']:
        r = a['max_side'] / m
        nw, nh = max(1, round(w * r)), max(1, round(h * r))
else:
    s = a['scale'] if a['scale'] is not None else 0.5
    nw, nh = max(1, round(w * s)), max(1, round(h * s))
out = im.resize((nw, nh), res_map[a['resample']])
if out.mode == 'RGBA' and a['dst'].lower().endswith(('.jpg', '.jpeg')):
    out = out.convert('RGB')
out.save(a['dst'])
print(json.dumps({'orig_width': w, 'orig_height': h, 'width': nw, 'height': nh, 'bytes': os.path.getsize(a['dst'])}))
`;
  const info = await runPythonImage(py, {
    src: srcAbs, dst: outAbs, scale, width, height, max_side: maxSide, resample
  });
  return {
    ...info,
    rel: path.relative(workdir, outAbs).replace(/\\/g, '/') || path.basename(outAbs),
    abs: outAbs
  };
}

export async function cropImage(args = {}) {
  const srcRaw = str(args.image).trim();
  if (!srcRaw) throw new PolicyError('An "image" path is required.');
  const srcAbs = resolvePath(srcRaw, { mustExist: true });
  const workdir = path.resolve(resolvePath('.', { mustExist: true }));
  const srcExt = path.extname(srcAbs) || '.png';
  const srcBase = path.basename(srcAbs, srcExt).replace(/[^A-Za-z0-9._-]+/g, '_') || 'image';
  let relOut = str(args.path).trim();
  if (!relOut) relOut = `.tmp/${srcBase}-cropped-${stamp()}.png`;
  else if (!IMAGE_OUT_EXT_RE.test(relOut)) relOut = `${relOut}.png`;
  const outAbs = resolvePath(relOut, { mustExist: false });
  fs.mkdirSync(path.dirname(outAbs), { recursive: true });

  const py = `
import json, os
from PIL import Image
a = json.loads(os.environ['RI_IMG_ARGS'])
im = Image.open(a['src'])
w, h = im.size
norm = bool(a.get('normalized'))
def sx(v): return int(round(v * w)) if norm else int(round(v))
def sy(v): return int(round(v * h)) if norm else int(round(v))
if a.get('left') is not None and a.get('top') is not None and a.get('right') is not None and a.get('bottom') is not None:
    x1, y1, x2, y2 = sx(a['left']), sy(a['top']), sx(a['right']), sy(a['bottom'])
elif a.get('x') is not None and a.get('y') is not None and a.get('width') is not None and a.get('height') is not None:
    x1, y1 = sx(a['x']), sy(a['y'])
    x2, y2 = x1 + sx(a['width']), y1 + sy(a['height'])
else:
    raise SystemExit('Provide either {x, y, width, height} or {left, top, right, bottom}.')
x1 = max(0, min(w - 1, x1)); y1 = max(0, min(h - 1, y1))
x2 = max(x1 + 1, min(w, x2)); y2 = max(y1 + 1, min(h, y2))
cropped = im.crop((x1, y1, x2, y2))
if cropped.mode == 'RGBA' and a['dst'].lower().endswith(('.jpg', '.jpeg')):
    cropped = cropped.convert('RGB')
cropped.save(a['dst'])
print(json.dumps({'orig_width': w, 'orig_height': h, 'box': [x1, y1, x2, y2], 'width': x2 - x1, 'height': y2 - y1, 'bytes': os.path.getsize(a['dst'])}))
`;
  const info = await runPythonImage(py, {
    src: srcAbs,
    dst: outAbs,
    x: args.x ?? null,
    y: args.y ?? null,
    width: args.width ?? null,
    height: args.height ?? null,
    left: args.left ?? null,
    top: args.top ?? null,
    right: args.right ?? null,
    bottom: args.bottom ?? null,
    normalized: !!args.normalized
  });
  return {
    ...info,
    rel: path.relative(workdir, outAbs).replace(/\\/g, '/') || path.basename(outAbs),
    abs: outAbs
  };
}

export async function detectFaces(args = {}) {
  const srcRaw = str(args.image).trim();
  if (!srcRaw) throw new PolicyError('An "image" path is required.');
  const srcAbs = resolvePath(srcRaw, { mustExist: true });
  const workdir = path.resolve(resolvePath('.', { mustExist: true }));
  const scaleFactor = num(args, 'scale_factor', 1.02, 2.0) ?? 1.1;
  const minNeighbors = Math.round(num(args, 'min_neighbors', 1, 20) ?? 5);
  const minSize = Math.round(num(args, 'min_size', 10, 2048) ?? 30);
  const padding = num(args, 'padding', 0, 1.0) ?? 0.15;
  const drawBoxes = !!args.draw_boxes;
  const cropFaces = !!args.crop_faces;

  const srcBase = path.basename(srcAbs, path.extname(srcAbs)).replace(/[^A-Za-z0-9._-]+/g, '_') || 'image';
  let annotateAbs = null;
  if (drawBoxes) {
    let relAnn = str(args.annotate_path).trim() || `.tmp/${srcBase}-faces-${stamp()}.png`;
    if (!IMAGE_OUT_EXT_RE.test(relAnn)) relAnn = `${relAnn}.png`;
    annotateAbs = resolvePath(relAnn, { mustExist: false });
    fs.mkdirSync(path.dirname(annotateAbs), { recursive: true });
  }
  const cropPrefixAbs = cropFaces ? resolvePath(`.tmp/${srcBase}-face-${stamp()}`, { mustExist: false }) : null;
  if (cropPrefixAbs) fs.mkdirSync(path.dirname(cropPrefixAbs), { recursive: true });

  const py = `
import json, os, cv2
a = json.loads(os.environ['RI_IMG_ARGS'])
img = cv2.imread(a['src'])
if img is None:
    raise SystemExit('Could not decode image.')
h, w = img.shape[:2]
gray = cv2.cvtColor(img, cv2.COLOR_BGR2GRAY)
cascade = cv2.CascadeClassifier(cv2.data.haarcascades + 'haarcascade_frontalface_default.xml')
rects = cascade.detectMultiScale(gray, scaleFactor=a['scale_factor'], minNeighbors=a['min_neighbors'], minSize=(a['min_size'], a['min_size']))
faces = []
ann = img.copy() if a['annotate_dst'] else None
pad_f = a['padding']
for i, (fx, fy, fw, fh) in enumerate(rects if len(rects) else [], start=1):
    fx, fy, fw, fh = int(fx), int(fy), int(fw), int(fh)
    px = int(round(fw * pad_f)); py = int(round(fh * pad_f))
    x1 = max(0, fx - px); y1 = max(0, fy - py)
    x2 = min(w, fx + fw + px); y2 = min(h, fy + fh + py)
    entry = {
        'index': i,
        'x': fx, 'y': fy, 'width': fw, 'height': fh,
        'center_x': fx + fw // 2, 'center_y': fy + fh // 2,
        'padded_box': {'x': x1, 'y': y1, 'width': x2 - x1, 'height': y2 - y1}
    }
    if a['crop_prefix']:
        cpath = f"{a['crop_prefix']}-{i}.png"
        cv2.imwrite(cpath, img[y1:y2, x1:x2])
        entry['crop_abs'] = cpath
    if ann is not None:
        cv2.rectangle(ann, (fx, fy), (fx + fw, fy + fh), (0, 220, 90), 2)
        cv2.putText(ann, f'#{i}', (fx, max(16, fy - 6)), cv2.FONT_HERSHEY_SIMPLEX, 0.55, (0, 220, 90), 2)
    faces.append(entry)
if ann is not None:
    cv2.imwrite(a['annotate_dst'], ann)
print(json.dumps({'image_width': w, 'image_height': h, 'count': len(faces), 'faces': faces, 'annotate_abs': a['annotate_dst']}))
`;
  const res = await runPythonImage(py, {
    src: srcAbs,
    scale_factor: scaleFactor,
    min_neighbors: minNeighbors,
    min_size: minSize,
    padding,
    annotate_dst: annotateAbs,
    crop_prefix: cropPrefixAbs
  });
  for (const f of res.faces || []) {
    if (f.crop_abs) {
      f.crop_path = path.relative(workdir, f.crop_abs).replace(/\\/g, '/');
      delete f.crop_abs;
    }
  }
  if (res.annotate_abs) {
    res.annotate_path = path.relative(workdir, res.annotate_abs).replace(/\\/g, '/');
    delete res.annotate_abs;
  }
  return res;
}

export const imageTools = [
  {
    name: 'generate_image',
    destructive: true,
    description:
      'Generate an image with Qwen-Image-2.1 (or Qwen-Image-2.1-Turbo) via gufo POST /v1/images/generations. ' +
      'Supports text-to-image and img2img (pass `image` + `strength < 1.0`), LoRAs, CFG (`guidance_scale`), `negative_prompt`, transparent background, and batch `n`. ' +
      PROMPT_RULES + ' ' +
      'All gufo options: ' +
      'size ("auto" = 1024x1024 or start-image aspect; or "WIDTHxHEIGHT" with sides multiples of 32, <=4096, <=4MP; tool default "512x512"), ' +
      'ratio ("1:1"|"4:3"|"3:2"|"16:9"|"3:4"|"2:3"|"9:16"), ' +
      'steps (2-100, default 40; for Qwen-Image-2.1-Turbo omit or pass 8), ' +
      'guidance_scale/guidance (0-100, default 1 = off; >1 enables CFG, doubling step time; tuned around 2.5-5), ' +
      'negative_prompt (used when guidance_scale > 1), ' +
      'strength (0.01-1, default 1; <1 runs img2img for last steps*strength steps from `image`), ' +
      'image (optional start image path for img2img), ' +
      'seed (>=0 integer), n (1-10 images, default 1), ' +
      'background ("auto"|"opaque"|"transparent"), ' +
      'loras (max 16 [{path, scale?}], scale default 1, |scale|<=10). ' +
      'Closes the LLM server to free VRAM, saves PNG(s) into the chat folder, and restarts the LLM server.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'Natural-language description of the image. Front-load the subject; quote in-image text verbatim.' },
        image: { type: 'string', description: 'Optional start image path (PNG/JPEG/WebP) for img2img generation when strength < 1.0.' },
        ratio: { type: 'string', enum: ['1:1', '4:3', '3:2', '16:9', '3:4', '2:3', '9:16'], description: 'Aspect ratio shortcut (ignored if `size` is set).' },
        size: { type: 'string', description: 'Pixel size "WIDTHxHEIGHT" (sides multiples of 32, max 4096, max 4MP) or "auto" (1024x1024). Default: "512x512".' },
        guidance_scale: { type: 'number', description: 'CFG scale (0-100, default 1 = unguided; >1 enables CFG and doubles step time; tuned around 2.5-5).' },
        guidance: { type: 'number', description: 'Alias for guidance_scale (0-100).' },
        strength: { type: 'number', description: 'img2img strength (0.01-1, default 1). Below 1 denoises `image` for the last steps*strength steps.' },
        loras: {
          type: 'array',
          items: { type: 'object', properties: { path: { type: 'string', description: 'Path to a .safetensors LoRA adapter file (absolute or relative to the chat folder).' }, scale: { type: 'number', description: 'LoRA strength (|scale|<=10, default 1).' } }, required: ['path'] },
          description: 'Optional LoRA adapters (max 16).'
        },
        negative_prompt: { type: 'string', description: 'What to avoid (active when guidance_scale > 1), e.g. "extra fingers, deformed hands".' },
        seed: { type: 'number', description: 'Non-negative integer RNG seed for reproducibility.' },
        steps: { type: 'number', description: 'Sampling steps (2-100; checkpoint default 40; Turbo checkpoint requires omitting or passing 8).' },
        n: { type: 'number', description: 'Number of images to generate (1-10, default 1).' },
        background: { type: 'string', enum: ['auto', 'opaque', 'transparent'], description: 'Background mode: "auto" (default), "opaque" (composited on white), or "transparent" (RGBA cutout).' },
        path: { type: 'string', description: 'Output PNG path relative to the chat folder. Default: ai_images/generated-image-<timestamp>.png.' }
      },
      required: ['prompt']
    },
    async handler(args) {
      const { body, loraArgs } = commonArgs(args);
      if (args.image) {
        const startAbs = resolvePath(str(args.image).trim(), { mustExist: true });
        const ext = path.extname(startAbs).toLowerCase();
        const mime = ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' : ext === '.webp' ? 'image/webp' : 'image/png';
        body.image = `data:${mime};base64,${fs.readFileSync(startAbs).toString('base64')}`;
      }
      const baseName = str(args.path).trim() || `ai_images/generated-image-${stamp()}.png`;
      const rel = baseName.endsWith('.png') ? baseName : `${baseName}.png`;
      const reporter = await createProgressReporter('generate_image');
      try {
        return await withGpuExclusive(async () => {
          const { child, port } = await startImageServer(loraArgs, 300000, reporter);
          try {
            reporter.progress({ phase: 'generating', progress: 20, status: 'Generating image…' });
            reporter.log('[image] Submitting POST /v1/images/generations…');
            const out = await postJson(port, '/v1/images/generations', { ...body, response_format: 'b64_json' }, reporter.signal);
            reporter.progress({ phase: 'saving', progress: 95, status: 'Saving PNG…' });
            const saved = saveImages(rel, out.data || []);
            const lines = saved.map((s) => `${s.rel} (${Math.round(s.bytes / 1024)} KB)`);
            reporter.progress({ phase: 'done', progress: 100, status: 'Completed' });
            reporter.log(`[image] Saved ${lines.join(', ')}`);
            return `Generated ${saved.length} image(s) with Qwen-Image-2.1:\n` + lines.join('\n') +
              `\nThe image server was stopped after the call. The PNG is visible to you and saved in the chat folder.`;
          } finally {
            await killChild(child);
          }
        }, { onLog: (line) => reporter.log(line), signal: reporter.signal });
      } finally {
        reporter.flush();
      }
    }
  },

  {
    name: 'edit_image',
    destructive: true,
    description:
      'Edit, restyle or composite up to 10 images with Qwen-Image-2.1 via gufo POST /v1/images/edits. ' +
      'Refer to input images as <image1>, <image2>, ... in the prompt. ' +
      'Accepted gufo options: size ("auto" matches reference aspect, or "WIDTHxHEIGHT" multiples of 32 <=4096, <=4MP; tool default "512x512"), ' +
      'ratio ("1:1"|"4:3"|"3:2"|"16:9"|"3:4"|"2:3"|"9:16"), strength (0.01-1, default 1; <1 uses first image as img2img canvas), ' +
      'guidance_scale/guidance (0-100, default 1 = off; 2.5-5 recommended for CFG), negative_prompt, steps (2-100, default 40; Turbo = 8), ' +
      'seed (>=0), background ("auto"|"opaque"|"transparent"), loras (max 16 [{path, scale?}]). ' +
      'Closes the LLM server to free VRAM, saves PNG into the chat folder, and restarts the LLM server.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'Short imperative edit instruction plus a preserve clause. With 2+ images use <image1>/<image2> tags.' },
        images: { type: 'array', items: { type: 'string' }, description: 'Input image paths (1-10; max 20 MiB and 32 MP total). First image is the canvas when strength < 1. Omit to use latest attached chat image.' },
        strength: { type: 'number', description: 'Edit strength (0.01-1, default 1). Below 1 uses first image as img2img start image.' },
        ratio: { type: 'string', enum: ['1:1', '4:3', '3:2', '16:9', '3:4', '2:3', '9:16'], description: 'Aspect ratio shortcut (ignored if `size` is set).' },
        size: { type: 'string', description: 'Pixel size "WIDTHxHEIGHT" (sides multiples of 32, max 4096, max 4MP) or "auto". Default: "512x512".' },
        guidance_scale: { type: 'number', description: 'CFG scale (0-100, default 1 = off; tuned around 2.5-5).' },
        guidance: { type: 'number', description: 'Alias for guidance_scale (0-100).' },
        loras: {
          type: 'array',
          items: { type: 'object', properties: { path: { type: 'string', description: 'Path to a .safetensors LoRA adapter file.' }, scale: { type: 'number', description: 'LoRA strength (|scale|<=10, default 1).' } }, required: ['path'] },
          description: 'Optional LoRA adapters (max 16).'
        },
        negative_prompt: { type: 'string', description: 'What to avoid (active when guidance_scale > 1).' },
        seed: { type: 'number', description: 'Non-negative integer RNG seed.' },
        steps: { type: 'number', description: 'Sampling steps (2-100; default 40; Turbo = 8).' },
        background: { type: 'string', enum: ['auto', 'opaque', 'transparent'], description: 'Background mode: "auto" (default), "opaque", or "transparent".' },
        path: { type: 'string', description: 'Output PNG path relative to the chat folder. Default: ai_images/edited-image-<timestamp>.png.' }
      },
      required: ['prompt']
    },
    async handler(args) {
      const { body, loraArgs } = commonArgs(args);
      const rawImages = Array.isArray(args.images) ? args.images : (args.images ? [args.images] : []);
      if (rawImages.length > 10) throw new PolicyError('At most 10 reference images are supported.');
      let images;
      if (rawImages.length) {
        images = rawImages.map((p) => {
          const abs = resolvePath(str(p).trim(), { mustExist: true });
          return fs.readFileSync(abs);
        });
      } else {
        // No paths given: use the latest image the user attached to this chat
        // (a data: URL or an http(s) link on the newest user message).
        const attached = await conversationImageBuffer();
        if (!attached) {
          throw new PolicyError('At least one input image is required: pass images, or attach one to this chat first.');
        }
        images = [attached];
      }
      // NOTE: do not put a label into the multipart fields — a value part
      // named "image" is decoded by gufo before the real file part (the
      // 400 "image must be PNG, JPEG or WebP"). Approval/result text only.
      const baseName = str(args.path).trim() || `ai_images/edited-image-${stamp()}.png`;
      const rel = baseName.endsWith('.png') ? baseName : `${baseName}.png`;
      const reporter = await createProgressReporter('edit_image');
      try {
        return await withGpuExclusive(async () => {
          const { child, port } = await startImageServer(loraArgs, 300000, reporter);
          try {
            reporter.progress({ phase: 'generating', progress: 20, status: 'Editing image…' });
            reporter.log('[image] Submitting POST /v1/images/edits…');
            const out = await postMultipart(port, '/v1/images/edits', body, images.map((buf, i) => [`image${i > 0 ? `[]` : ''}`, buf]), reporter.signal);
            reporter.progress({ phase: 'saving', progress: 95, status: 'Saving PNG…' });
            const saved = saveImages(rel, out.data || []);
            const lines = saved.map((s) => `${s.rel} (${Math.round(s.bytes / 1024)} KB)`);
            reporter.progress({ phase: 'done', progress: 100, status: 'Completed' });
            reporter.log(`[image] Saved ${lines.join(', ')}`);
            return `Edited image(s) with Qwen-Image-2.1:\n` + lines.join('\n') +
              `\nThe image server was stopped after the call.`;
          } finally {
            await killChild(child);
          }
        }, { onLog: (line) => reporter.log(line), signal: reporter.signal });
      } finally {
        reporter.flush();
      }
    }
  },

  {
    name: 'scale_image',
    readOnly: true,
    description:
      'Scale an image down (or resize to target width/height/max_side) using high-quality resampling without stopping the LLM server. ' +
      'Default scales by 0.5 (50%) if no target dimensions are given.',
    inputSchema: {
      type: 'object',
      properties: {
        image: { type: 'string', description: 'Path to the source image (relative to the chat folder or absolute).' },
        scale: { type: 'number', description: 'Scale multiplier (>0 to 4.0; e.g. 0.5 = 50% downscale, 0.25 = 25%). Default: 0.5.' },
        width: { type: 'number', description: 'Target width in pixels (1-16384). Preserves aspect ratio if height is omitted.' },
        height: { type: 'number', description: 'Target height in pixels (1-16384). Preserves aspect ratio if width is omitted.' },
        max_side: { type: 'number', description: 'Proportionally downscale only if max(width, height) > max_side.' },
        resample: { type: 'string', enum: ['lanczos', 'bicubic', 'bilinear', 'nearest'], description: 'Resampling filter (default: "lanczos").' },
        path: { type: 'string', description: 'Optional output image path relative to the chat folder.' }
      },
      required: ['image']
    },
    async handler(args) {
      const r = await scaleImage(args);
      return `Scaled ${r.orig_width}x${r.orig_height} -> ${r.width}x${r.height}:\n${r.rel} (${Math.round(r.bytes / 1024)} KB)`;
    }
  },

  {
    name: 'crop_image',
    readOnly: true,
    description:
      'Crop an image using pixel coordinates {x, y, width, height} or box coordinates {left, top, right, bottom} (set normalized=true for 0..1 coordinates) without stopping the LLM server.',
    inputSchema: {
      type: 'object',
      properties: {
        image: { type: 'string', description: 'Path to the source image (relative to the chat folder or absolute).' },
        x: { type: 'number', description: 'Left X coordinate (with y, width, height).' },
        y: { type: 'number', description: 'Top Y coordinate (with x, width, height).' },
        width: { type: 'number', description: 'Crop width (with x, y, height).' },
        height: { type: 'number', description: 'Crop height (with x, y, width).' },
        left: { type: 'number', description: 'Left edge (with top, right, bottom).' },
        top: { type: 'number', description: 'Top edge (with left, right, bottom).' },
        right: { type: 'number', description: 'Right edge (with left, top, bottom).' },
        bottom: { type: 'number', description: 'Bottom edge (with left, top, right).' },
        normalized: { type: 'boolean', description: 'If true, interpret coordinates as 0..1 fractions of image width/height (default false).' },
        path: { type: 'string', description: 'Optional output image path relative to the chat folder.' }
      },
      required: ['image']
    },
    async handler(args) {
      const r = await cropImage(args);
      return `Cropped ${r.orig_width}x${r.orig_height} box [${r.box.join(', ')}] -> ${r.width}x${r.height}:\n${r.rel} (${Math.round(r.bytes / 1024)} KB)`;
    }
  },

  {
    name: 'detect_faces',
    readOnly: true,
    description:
      'Detect human faces in an image (returns bounding boxes, centers, and padded crop boxes for crop_image / reference_images), optionally saving annotated boxes or cropped face PNGs, without stopping the LLM server.',
    inputSchema: {
      type: 'object',
      properties: {
        image: { type: 'string', description: 'Path to the image to scan for faces.' },
        min_size: { type: 'number', description: 'Minimum face size in pixels (10-2048, default 30).' },
        scale_factor: { type: 'number', description: 'Multi-scale pyramid factor (1.02-2.0, default 1.1).' },
        min_neighbors: { type: 'number', description: 'Detection strictness (1-20, default 5; higher = fewer false positives).' },
        padding: { type: 'number', description: 'Fractional padding added to padded_box / crop_faces (0-1.0, default 0.15).' },
        draw_boxes: { type: 'boolean', description: 'Save an annotated copy with bounding boxes & #index labels (default false).' },
        annotate_path: { type: 'string', description: 'Optional output path for the annotated image when draw_boxes=true.' },
        crop_faces: { type: 'boolean', description: 'Save each detected face as a cropped PNG in the chat folder (default false).' }
      },
      required: ['image']
    },
    async handler(args) {
      const r = await detectFaces(args);
      return JSON.stringify(r, null, 2);
    }
  },

  {
    name: 'generate_images_batch',
    destructive: true,
    description:
      'Generate or edit multiple images (1-20) in a single GPU session without restarting gufo or the LLM server between items. ' +
      'Each item can have its own prompt and Qwen-Image-2.1 parameters, and can reference previous outputs via `use_prev_output: true` or placeholders "$PREV" / "@prev" (or "$ITEM_0", "$ITEM_1", ...) inside `image` or `images[]`. ' +
      PROMPT_RULES,
    inputSchema: {
      type: 'object',
      properties: {
        items: {
          type: 'array',
          minItems: 1,
          maxItems: 20,
          description: 'Ordered list of image generation/edit jobs to run sequentially on one gufo server instance.',
          items: {
            type: 'object',
            properties: {
              prompt: { type: 'string', description: 'Image prompt.' },
              use_prev_output: { type: 'boolean', description: 'If true (for item index > 0), automatically passes the previous item output image as input (or start image when strength < 1).' },
              image: { type: 'string', description: 'Optional start image path for img2img (supports "$PREV" or "$ITEM_N").' },
              images: { type: 'array', items: { type: 'string' }, description: 'Optional reference image paths (1-10) for edit mode (each entry supports "$PREV" or "$ITEM_N").' },
              ratio: { type: 'string', enum: ['1:1', '4:3', '3:2', '16:9', '3:4', '2:3', '9:16'] },
              size: { type: 'string', description: 'Pixel size "WIDTHxHEIGHT" or "auto". Default: "512x512".' },
              guidance_scale: { type: 'number', description: 'CFG scale (0-100, default 1).' },
              guidance: { type: 'number' },
              strength: { type: 'number', description: 'Strength (0.01-1, default 1).' },
              loras: {
                type: 'array',
                items: { type: 'object', properties: { path: { type: 'string' }, scale: { type: 'number' } }, required: ['path'] }
              },
              negative_prompt: { type: 'string' },
              seed: { type: 'number' },
              steps: { type: 'number', description: 'Sampling steps (2-100; Turbo = 8).' },
              n: { type: 'number', description: 'Images per item (1-10, default 1).' },
              background: { type: 'string', enum: ['auto', 'opaque', 'transparent'] },
              path: { type: 'string', description: 'Optional output path. Default: ai_images/batch-image-<timestamp>-<i>.png.' }
            },
            required: ['prompt']
          }
        }
      },
      required: ['items']
    },
    async handler(args) {
      const items = Array.isArray(args.items) ? args.items : [];
      const res = await runImageBatchItems(items, { toolName: 'generate_images_batch', defaultSize: DEFAULT_SIZE });
      return res.summary;
    }
  }
];

/**
 * Run 1..20 image generation/edit jobs in a single GPU session (`startImageServer` once).
 * Reused by both `qwen_image__generate_images_batch` and `video_agent` sheet builders.
 */
export async function runImageBatchItems(items, { toolName = 'generate_images_batch', defaultSize = DEFAULT_SIZE } = {}) {
  if (!Array.isArray(items) || !items.length) throw new PolicyError('"items" must be a non-empty array.');
  if (items.length > 20) throw new PolicyError('At most 20 items are supported per image batch.');

  const resolveRef = (raw, prevOutputs) => {
    const s = str(raw).trim();
    if (!s) return s;
    if (/^(\$PREV|@prev)$/i.test(s)) {
      if (!prevOutputs.length) throw new PolicyError('"$PREV" cannot be used on the first item.');
      return prevOutputs[prevOutputs.length - 1];
    }
    const m = /^(?:\$ITEM_|@)(\d+)$/i.exec(s);
    if (m) {
      const idx = Number(m[1]);
      if (idx < 0 || idx >= prevOutputs.length) {
        throw new PolicyError(`Reference "${s}" points to item ${idx}, which has not been generated yet.`);
      }
      return prevOutputs[idx];
    }
    return s;
  };

  const allLoraMap = new Map();
  for (const item of items) {
    const { loraArgs } = commonArgs(item || {}, defaultSize);
    for (const entry of loraArgs) {
      const [name] = entry.split('=');
      if (!allLoraMap.has(name)) allLoraMap.set(name, entry);
    }
  }
  const allLoraArgs = [...allLoraMap.values()];
  const batchStamp = stamp();
  const reporter = await createProgressReporter(toolName);
  const prevOutputs = [];
  const allSaved = [];

  try {
    return await withGpuExclusive(async () => {
      const { child, port } = await startImageServer(allLoraArgs, 300000, reporter);
      try {
        for (let i = 0; i < items.length; i++) {
          if (reporter.signal?.aborted) throw makeAbortError();
          const item = items[i] || {};
          const { body } = commonArgs(item, defaultSize);

          const rawImgs = Array.isArray(item.images) ? item.images : (item.images ? [item.images] : []);
          const resolvedEditImgs = rawImgs.map((p) => resolveRef(p, prevOutputs)).filter(Boolean);
          let resolvedStartImg = item.image ? resolveRef(item.image, prevOutputs) : '';

          if (item.use_prev_output) {
            if (i === 0 || !prevOutputs.length) {
              throw new PolicyError('use_prev_output cannot be used on the first item.');
            }
            const prev = prevOutputs[prevOutputs.length - 1];
            if (body.strength !== undefined && body.strength < 1 && !resolvedStartImg && !resolvedEditImgs.length) {
              resolvedStartImg = prev;
            } else if (!resolvedEditImgs.length) {
              resolvedEditImgs.push(prev);
            }
          }

          const basePct = Math.round(15 + (i / items.length) * 80);
          reporter.progress({
            phase: 'generating',
            progress: basePct,
            step: i + 1,
            total: items.length,
            status: `Item ${i + 1}/${items.length}…`
          });
          reporter.log(`[image-batch] Running item ${i + 1}/${items.length}…`);

          let out;
          if (resolvedEditImgs.length) {
            if (resolvedEditImgs.length > 10) throw new PolicyError('At most 10 reference images are supported.');
            const bufs = resolvedEditImgs.map((p) => fs.readFileSync(resolvePath(p, { mustExist: true })));
            out = await postMultipart(
              port,
              '/v1/images/edits',
              body,
              bufs.map((buf, idx) => [`image${idx > 0 ? '[]' : ''}`, buf]),
              reporter.signal
            );
          } else {
            if (resolvedStartImg) {
              const startAbs = resolvePath(resolvedStartImg, { mustExist: true });
              const ext = path.extname(startAbs).toLowerCase();
              const mime = ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' : ext === '.webp' ? 'image/webp' : 'image/png';
              body.image = `data:${mime};base64,${fs.readFileSync(startAbs).toString('base64')}`;
            }
            out = await postJson(port, '/v1/images/generations', { ...body, response_format: 'b64_json' }, reporter.signal);
          }

          const baseName = str(item.path).trim() || `ai_images/batch-image-${batchStamp}-${i + 1}.png`;
          const rel = baseName.endsWith('.png') ? baseName : `${baseName}.png`;
          const saved = saveImages(rel, out.data || []);
          if (!saved.length) throw new Error(`Batch item ${i + 1} returned no image data.`);
          prevOutputs.push(saved[0].rel);
          allSaved.push(...saved);
          reporter.log(`[image-batch] Item ${i + 1}/${items.length} saved -> ${saved.map((s) => s.rel).join(', ')}`);
        }

        reporter.progress({ phase: 'done', progress: 100, step: items.length, total: items.length, status: 'Completed' });
        const lines = allSaved.map((s, idx) => `${idx + 1}. ${s.rel} (${Math.round(s.bytes / 1024)} KB)`);
        const summary = `Generated ${allSaved.length} image(s) across ${items.length} batch item(s) in one gufo session:\n` +
          lines.join('\n') +
          '\nThe image server was stopped and the LLM server was restarted.';
        return { saved: allSaved, prevOutputs, summary };
      } finally {
        await killChild(child);
      }
    }, { onLog: (line) => reporter.log(line), signal: reporter.signal });
  } finally {
    reporter.flush();
  }
}

/** Kill a lingering image server on shutdown. */
export function stopImageServer() {
  stopGpuChild();
}

/* ───────────────────────── SeedVR2 upscaler ───────────────────────── */

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** Read WIDTH/HEIGHT from a PNG file without decoding it (IHDR is first). */
export function pngSize(abs) {
  const fd = fs.openSync(abs, 'r');
  try {
    const buf = Buffer.alloc(24);
    fs.readSync(fd, buf, 0, 24, 0);
    if (!buf.subarray(0, 8).equals(PNG_SIG)) return null;
    return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  } finally {
    fs.closeSync(fd);
  }
}

/** Align to 16 like gufo's seedvr2.hip does (and cap at ~8 MP single-pass VAE limit). */
const align16 = (n) => Math.max(16, (n + 15) & ~15);
const MAX_UPSCALE_PIXELS = 8000000;

function upscaledSize(srcW, srcH) {
  let w = align16(srcW * 2);
  let h = align16(srcH * 2);
  if (w * h > MAX_UPSCALE_PIXELS) {
    const k = Math.sqrt(MAX_UPSCALE_PIXELS / (w * h));
    w = align16(Math.floor(w * k));
    h = align16(Math.floor(h * k));
  }
  return { width: w, height: h };
}

/** Where the upscaled PNG goes: "<name>-upscaled.png" beside the source. */
export function upscaledName(absSrc) {
  const base = path.basename(absSrc).replace(/\.(png|jpe?g|webp|bmp|avif)$/i, '');
  const dir = path.dirname(absSrc);
  let rel = `${base}-upscaled.png`;
  if (fs.existsSync(path.join(dir, rel))) rel = `${base}-upscaled-${stamp()}.png`;
  return { dir, rel };
}

/**
 * One-shot SeedVR2 upscale (the "⬆ up" buttons under chat/files images).
 * Spawn `gufo.exe video --profile --model <seedvr2 dir> --preset 2x
 * --output-width/--output-height … --reference-video <src> --output <out>
 * seedvr2-3b|seedvr2-7b`; gufo loads the checkpoint, generates the 2x PNG and
 * exits — never served between calls. Same GPU as image generation, so the
 * whole run serialises behind `busy`.
 * Returns `{ abs, rel, bytes, width, height }`.
 */
export async function upscaleImage({ srcAbs, model = '3b', outDir, outRel, seed, reporter = null }) {
  if (!fs.existsSync(GUFO_EXE)) {
    throw new PolicyError(`gufo exe not found at "${GUFO_EXE}" (set RISRIGPT_IMAGE_EXE).`);
  }
  if (!fs.existsSync(srcAbs)) throw new PolicyError(`Input image not found: "${srcAbs}".`);
  const va = str(model).trim().toLowerCase();
  const variant = va === '7b' ? 'seedvr2-7b' : 'seedvr2-3b';
  const size = pngSize(srcAbs) || { width: 512, height: 512 };
  const target = upscaledSize(size.width, size.height);
  const out = outRel ? { dir: outDir || path.dirname(srcAbs), rel: outRel } : upscaledName(srcAbs);
  const outAbs = path.join(out.dir, out.rel);

  return withGpuExclusive(async () => {
    if (reporter?.signal?.aborted) throw makeAbortError();
    // gufo needs the weights folder: a seedvr2_* DiT checkpoint plus a *vae* file.
    const diT = fs.readdirSync(UPSCALER_DIR).find((f) => /^seedvr2_.*\.safetensors$/i.test(f));
    const vae = fs.readdirSync(UPSCALER_DIR).find((f) => /vae.*\.safetensors$/i.test(f));
    if (!diT || !vae) {
      throw new PolicyError(`SeedVR2 weights not found in "${UPSCALER_DIR}" (set RISRIGPT_UPSCALER_DIR).`);
    }
    const args = [
      'video', '--profile',
      '--model', UPSCALER_DIR,
      '--preset', '2x',
      '--output-width', String(target.width),
      '--output-height', String(target.height),
      '--reference-video', srcAbs,
      '--output', outAbs
    ];
    const seedNum = Number(seed);
    if (Number.isFinite(seedNum)) args.push('--seed', String(Math.floor(seedNum)));
    args.push(variant);
    fs.mkdirSync(out.dir, { recursive: true });
    reporter?.progress({ phase: 'upscaling', progress: 12, status: `Upscaling with ${variant} (${target.width}×${target.height})…` });
    reporter?.log(`[upscale] Spawning SeedVR2 ${variant} -> ${target.width}×${target.height}`);
    const child = spawnExecutable(GUFO_EXE, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    setActiveGpuChild(child);
    let stderrTail = '';
    let cancelled = false;
    const onLine = (line) => {
      reporter?.log(line);
      const p = parseProgressFromLine(line);
      if (p) {
        const scaled = p.progress != null ? Math.min(96, Math.max(12, Math.round(12 + p.progress * 0.84))) : undefined;
        reporter?.progress({
          phase: 'upscaling',
          ...(scaled != null ? { progress: scaled } : {}),
          ...(p.step != null ? { step: p.step, total: p.total } : {}),
          status: p.step != null && p.total ? `Step ${p.step}/${p.total}` : `Upscaling (${p.progress ?? 0}%)`
        });
      }
    };
    pipeLines(child.stderr, (line) => {
      stderrTail = `${stderrTail}\n${line}`.slice(-4000);
      onLine(line);
    });
    pipeLines(child.stdout, onLine);

    const onAbort = () => {
      cancelled = true;
      reporter?.log('[upscale] Cancelling SeedVR2 image upscale…');
      killChild(child);
      try { if (fs.existsSync(outAbs)) fs.unlinkSync(outAbs); } catch {}
    };
    reporter?.signal?.addEventListener('abort', onAbort, { once: true });

    let code;
    try {
      code = await new Promise((resolve, reject) => {
        child.once('error', reject);
        child.once('exit', resolve);
      });
    } finally {
      reporter?.signal?.removeEventListener('abort', onAbort);
    }

    if (cancelled || reporter?.signal?.aborted) throw makeAbortError();
    if (code !== 0 || !fs.existsSync(outAbs)) {
      throw new Error(`SeedVR2 ${variant} failed (exit ${code}). ${stderrTail.slice(-800)}`);
    }
    reporter?.progress({ phase: 'done', progress: 100, status: 'Completed' });
    reporter?.log(`[upscale] Saved ${out.rel} (${target.width}×${target.height})`);
    return { abs: outAbs, rel: out.rel, bytes: fs.statSync(outAbs).size, width: target.width, height: target.height };
  }, { onLog: (line) => reporter?.log(line), signal: reporter?.signal });
}

