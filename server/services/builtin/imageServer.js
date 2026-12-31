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
import {
  DEFAULT_IMAGE_SIZE,
  IMAGE_RATIOS,
  IMAGE_BACKGROUNDS,
  IMAGE_RESAMPLE_MODES,
  cleanOptionalString,
  cleanOptionalNumber,
  assertRequiredImageParams,
  assertRequiredImageBatchItems,
  requiredParamNames,
  buildDefaultImageParams,
  GENERATE_IMAGE_PARAM_SPECS,
  EDIT_IMAGE_PARAM_SPECS,
  SCALE_IMAGE_PARAM_SPECS,
  CROP_IMAGE_PARAM_SPECS,
  DETECT_FACES_PARAM_SPECS,
  GENERATE_IMAGES_BATCH_PARAM_SPECS,
  GENERATE_IMAGE_BATCH_ITEM_PARAM_SPECS
} from './imageParamSpecs.js';

export {
  assertRequiredImageParams,
  assertRequiredImageBatchItems,
  requiredParamNames,
  buildDefaultImageParams,
  GENERATE_IMAGE_PARAM_SPECS,
  EDIT_IMAGE_PARAM_SPECS,
  SCALE_IMAGE_PARAM_SPECS,
  CROP_IMAGE_PARAM_SPECS,
  DETECT_FACES_PARAM_SPECS,
  GENERATE_IMAGES_BATCH_PARAM_SPECS,
  GENERATE_IMAGE_BATCH_ITEM_PARAM_SPECS
};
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

/** Qwen-Image-2.1 LoRA directory; override with RISRIGPT_IMAGE_LORA_DIR. */
export const IMAGE_LORA_DIR = process.env.RISRIGPT_IMAGE_LORA_DIR ||
  'C:\\AI\\gufo-image-models-int8\\loras';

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
export const DEFAULT_SIZE = DEFAULT_IMAGE_SIZE;

/** Resolve gufo.exe, Qwen-Image-2.1 model directory, and LoRA directory from Settings -> env -> default. */
export function resolveImageConfig() {
  let gufoExe = GUFO_EXE;
  let modelDir = MODEL_DIR;
  const envLoraDir = (process.env.RISRIGPT_IMAGE_LORA_DIR || '').trim();
  let loraDir = envLoraDir || IMAGE_LORA_DIR;
  const scriptOrDir = (getSetting('image_model_script') || '').trim() ||
    (process.env.RISRIGPT_IMAGE_SCRIPT || '').trim();
  if (!scriptOrDir || !fs.existsSync(scriptOrDir)) return { gufoExe, modelDir, loraDir };

  let st;
  try { st = fs.statSync(scriptOrDir); } catch { return { gufoExe, modelDir, loraDir }; }
  if (st.isDirectory()) {
    if (fs.existsSync(path.join(scriptOrDir, 'model_index.json'))) {
      modelDir = scriptOrDir;
    } else if (fs.existsSync(path.join(scriptOrDir, 'qwen-image-2.1', 'model_index.json'))) {
      modelDir = path.join(scriptOrDir, 'qwen-image-2.1');
    } else {
      modelDir = scriptOrDir;
    }
    if (!envLoraDir) {
      const candidates = [
        path.join(scriptOrDir, 'loras'),
        path.join(path.dirname(modelDir), 'loras')
      ];
      const found = candidates.find((p) => fs.existsSync(p));
      if (found) loraDir = found;
    }
    return { gufoExe, modelDir, loraDir };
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
    if (!envLoraDir) {
      const loraCandidates = [
        vars.envVars.LORA_DIR || vars.envVars.LORAS_DIR || '',
        candidate ? path.join(candidate, 'loras') : '',
        modelDir ? path.join(path.dirname(modelDir), 'loras') : '',
        path.join(path.dirname(scriptOrDir), 'loras')
      ].filter(Boolean);
      const found = loraCandidates.find((p) => fs.existsSync(p));
      if (found) loraDir = found;
    }
  }
  return { gufoExe, modelDir, loraDir };
}

/** Sanitise a LoRA filename into a gufo-compatible adapter name ([A-Za-z0-9._-], 1-64 chars). */
export function sanitizeLoraName(filePath) {
  return path.basename(filePath)
    .replace(/\.(safetensors|ckpt|pt|bin|gguf)$/i, '')
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    .slice(0, 64);
}

/** Recursively discover *.safetensors LoRAs in the resolved Qwen-Image LoRA directory. */
export function discoverImageLoras(dir = resolveImageConfig().loraDir) {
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

/**
 * Start gufo serve image and wait until /ready answers. Returns { child, port }.
 * `loraArgs` registers the LoRA adapters this request may use, as
 * `["name=path", ...]`; gufo resolves request `loras` entries by that name.
 * The child is killed by the caller once the image call is done.
 */
export const IMAGE_READY_TIMEOUT_MS = (() => {
  const n = parseInt(process.env.RISRIGPT_IMAGE_READY_TIMEOUT_MS ?? '', 10);
  return Number.isFinite(n) && n > 0 ? n : 600000;
})();

/** Validate and normalize the boolean `enable_teacache` option (default false). */
export function parseEnableTeacache(value, { allowUndefined = false } = {}) {
  if (value === undefined && allowUndefined) return false;
  if (typeof value === 'boolean') return value;
  throw new PolicyError(
    `Invalid "enable_teacache" (${JSON.stringify(value)}). Accepted: boolean (true | false; default false).`
  );
}

/** Build CLI args for `gufo serve image`, always explicitly passing `--teacache=true|false`. */
export function buildImageServerArgs({ modelDir, port, loraArgs = [], enableTeacache = false }) {
  const args = [
    'serve', 'image',
    '--host', '127.0.0.1',
    '--port', String(port),
    '--model', modelDir,
    '--served-model-name', 'qwen-image-2.1',
    '--no-webui',
    `--teacache=${enableTeacache === true ? 'true' : 'false'}`
  ];
  for (const entry of loraArgs) args.push('--lora', entry);
  return args;
}

async function startImageServer(loraArgs = [], timeoutMs = IMAGE_READY_TIMEOUT_MS, reporter = null, { enableTeacache = false } = {}) {
  const { gufoExe, modelDir } = resolveImageConfig();
  if (!fs.existsSync(gufoExe)) {
    throw new PolicyError(`gufo image server not found at "${gufoExe}" (set RISRIGPT_IMAGE_EXE or Image model script in Settings).`);
  }
  if (!fs.existsSync(path.join(modelDir, 'model_index.json'))) {
    throw new PolicyError(`Qwen-Image-2.1 model not found at "${modelDir}" (set RISRIGPT_IMAGE_MODEL_DIR or Image model script in Settings).`);
  }
  const port = await freePort();
  const teacacheEnabled = enableTeacache === true;
  const args = buildImageServerArgs({ modelDir, port, loraArgs, enableTeacache: teacacheEnabled });
  reporter?.progress({ phase: 'starting', progress: 5, status: 'Starting image server…' });
  reporter?.log(`[image] Spawning ${path.basename(gufoExe)} on port ${port} (teacache=${teacacheEnabled ? 'on' : 'off'})…`);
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
export async function postJson(port, apiPath, payload, signal = null) {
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
export function saveImages(baseName, dataItems) {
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
function num(args, key, low, high, acceptedHint = `number from ${low} to ${high}`) {
  const v = cleanOptionalNumber(args[key]);
  if (v === null) return undefined;
  if (!Number.isFinite(v) || v < low || v > high) {
    throw new PolicyError(`Invalid "${key}" (${JSON.stringify(args[key])}). Accepted: ${acceptedHint}.`);
  }
  return v;
}

/**
 * Normalise the `loras` argument: supports discovered LoRA names (from `list_loras`)
 * or raw `.safetensors` file paths. Accepts `["name_or_path", ...]`, `[{ name?, path?, scale? }]`,
 * or a single entry. The gufo CLI registers each as `--lora <name>=<path>` and the request
 * references it by that name. Returns `[{ name, path, scale }]`.
 */
function loraSpecs(args) {
  const raw = args.loras;
  let list = [];
  if (Array.isArray(raw)) list = raw;
  else if (raw !== undefined && raw !== null && cleanOptionalString(raw) !== '') list = [raw];
  if (!list.length) return [];
  if (list.length > 16) throw new PolicyError('Invalid "loras". Accepted: array of 0..16 LoRA entries ([] for none).');

  const catalog = discoverImageLoras();
  const byName = new Map(catalog.map((l) => [l.name.toLowerCase(), l]));
  const specs = list.map((entry) => {
    let rawPath = '';
    let rawName = '';
    let scale = 1;
    if (typeof entry === 'string') rawPath = cleanOptionalString(entry);
    else if (entry && typeof entry === 'object') {
      rawPath = cleanOptionalString(entry.path || entry.lora || '');
      rawName = cleanOptionalString(entry.name || '');
      const parsedScale = cleanOptionalNumber(entry.scale);
      if (parsedScale !== null) {
        scale = parsedScale;
        if (!Number.isFinite(scale) || Math.abs(scale) > 10) {
          throw new PolicyError('Invalid LoRA scale. Accepted: number with magnitude at most 10 (-10..10, default 1).');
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
      if (!p) throw new PolicyError('Invalid LoRA entry. Accepted: object { name?, path?, scale? } or LoRA name/path string (use list_loras to see installed LoRAs).');
      // LoRA files usually live outside the chat folder, so resolve relative
      // paths against the file root without the restricted-mode sandbox.
      abs = path.isAbsolute(p) ? p : path.resolve(fileRoot(), p);
      if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
        throw new PolicyError(`LoRA file not found: "${p}". Accepted: LoRA name from list_loras or existing .safetensors file path.`);
      }
      name = sanitizeLoraName(abs);
      if (!name) throw new PolicyError(`LoRA file "${p}" has no usable name. Accepted: filename containing [A-Za-z0-9._-].`);
    }
    return { name, path: abs, scale };
  });
  // gufo rejects duplicate adapter names both at spawn and per request; if the
  // model passed two files sharing a basename, keep the first.
  const seen = new Set();
  return specs.filter((s) => (seen.has(s.name) ? false : (seen.add(s.name), true)));
}

/** Shared parameter handling for generate_image / edit_image / batch items. */
export function commonArgs(args, fallbackSize = DEFAULT_SIZE) {
  const prompt = str(args.prompt).trim();
  if (!prompt) throw new PolicyError('Invalid "prompt". Accepted: non-empty string.');
  const out = { prompt };

  // Aspect ratio -> pixel size. Explicit `size` wins over `ratio`.
  const size = cleanOptionalString(args.size);
  const ratio = cleanOptionalString(args.ratio);
  if (size && size.toLowerCase() === 'auto') {
    out.size = 'auto';
  } else if (size) {
    const norm = size.replace(/\s/g, '');
    const m = /^(\d+)x(\d+)$/i.exec(norm);
    if (!m) {
      throw new PolicyError(
        `Invalid size "${size}". Accepted: "auto", "WIDTHxHEIGHT" (width & height multiples of 32 in 32..4096, <=4MP; default "${DEFAULT_SIZE}"), or null.`
      );
    }
    const w = Number(m[1]);
    const h = Number(m[2]);
    if (w < 32 || h < 32 || w > 4096 || h > 4096 || w % 32 !== 0 || h % 32 !== 0 || w * h > 4 * 1024 * 1024) {
      throw new PolicyError(
        `Invalid size "${size}" (${w}x${h}). Accepted: "auto", "WIDTHxHEIGHT" with width & height multiples of 32 in 32..4096 and <=4MP (4194304 px; default "${DEFAULT_SIZE}"), or null.`
      );
    }
    out.size = `${w}x${h}`;
  } else if (ratio) {
    const key = ratio.replace(/\s/g, '');
    if (RATIOS[key]) out.size = RATIOS[key];
    else {
      throw new PolicyError(
        `Invalid ratio "${ratio}". Accepted: ${IMAGE_RATIOS.map((r) => `"${r}"`).join(' | ')}, or null.`
      );
    }
  } else {
    out.size = fallbackSize || DEFAULT_SIZE;
  }

  const neg = cleanOptionalString(args.negative_prompt);
  if (neg) out.negative_prompt = neg;
  const rawGuid = args.guidance_scale !== undefined && args.guidance_scale !== null && args.guidance_scale !== ''
    ? args.guidance_scale
    : args.guidance;
  const g = cleanOptionalNumber(rawGuid);
  if (g !== null) {
    if (!Number.isFinite(g) || g < 0 || g > 100) {
      throw new PolicyError(`Invalid "guidance_scale" (${JSON.stringify(rawGuid)}). Accepted: number from 0 to 100 (default 1 = unguided; 2.5-5 recommended for CFG).`);
    }
    out.guidance_scale = g;
  }
  const strength = num(args, 'strength', 0.01, 1, 'number from 0.01 to 1 (default 1)');
  if (strength !== undefined) out.strength = strength;
  const loras = loraSpecs(args);
  if (loras.length) out.loras = loras.map((l) => ({ name: l.name, scale: l.scale }));

  const seed = cleanOptionalNumber(args.seed);
  if (seed !== null) {
    if (!Number.isFinite(seed) || seed < 0) {
      throw new PolicyError(`Invalid "seed" (${JSON.stringify(args.seed)}). Accepted: non-negative integer (>= 0), or null (random seed).`);
    }
    out.seed = Math.floor(seed);
  }
  const steps = cleanOptionalNumber(args.steps);
  if (steps !== null) {
    if (!Number.isFinite(steps) || steps < 2 || steps > 100) {
      throw new PolicyError(`Invalid "steps" (${JSON.stringify(args.steps)}). Accepted: integer from 2 to 100, or null (checkpoint default: 40 standard, 8 Turbo).`);
    }
    out.steps = Math.floor(steps);
  }
  const n = cleanOptionalNumber(args.n);
  if (n !== null) {
    if (!Number.isFinite(n) || n < 1 || n > 10) {
      throw new PolicyError(`Invalid "n" (${JSON.stringify(args.n)}). Accepted: integer from 1 to 10 (default 1).`);
    }
    out.n = Math.floor(n);
  }
  const bg = cleanOptionalString(args.background);
  if (bg) {
    if (!IMAGE_BACKGROUNDS.includes(bg)) {
      throw new PolicyError(`Invalid "background" ("${bg}"). Accepted: ${IMAGE_BACKGROUNDS.map((b) => `"${b}"`).join(' | ')} (default "auto").`);
    }
    out.background = bg;
  }
  const enableTeacache = parseEnableTeacache(args.enable_teacache, { allowUndefined: true });
  // LoRA adapters and `--teacache=true|false` are configured at server spawn
  // (gufo's HTTP image API does not take per-request TeaCache fields), so return
  // them alongside the request body.
  return { body: out, loraArgs: loras.map((l) => `${l.name}=${l.path}`), enableTeacache };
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
export async function conversationImageBuffer() {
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
  const srcRaw = cleanOptionalString(args.image);
  if (!srcRaw) throw new PolicyError('Invalid "image". Accepted: non-empty path string to an existing source image.');
  const srcAbs = resolvePath(srcRaw, { mustExist: true });
  const workdir = path.resolve(resolvePath('.', { mustExist: true }));
  const resample = (cleanOptionalString(args.resample) || 'lanczos').toLowerCase();
  if (!IMAGE_RESAMPLE_MODES.includes(resample)) {
    throw new PolicyError(
      `Invalid "resample" ("${args.resample}"). Accepted: ${IMAGE_RESAMPLE_MODES.map((m) => `"${m}"`).join(' | ')} (default "lanczos").`
    );
  }
  const scale = cleanOptionalNumber(args.scale);
  const rawWidth = cleanOptionalNumber(args.width);
  const rawHeight = cleanOptionalNumber(args.height);
  const rawMaxSide = cleanOptionalNumber(args.max_side);
  const width = rawWidth !== null ? Math.round(rawWidth) : null;
  const height = rawHeight !== null ? Math.round(rawHeight) : null;
  const maxSide = rawMaxSide !== null ? Math.round(rawMaxSide) : null;
  if (scale !== null && (!Number.isFinite(scale) || scale <= 0 || scale > 4)) {
    throw new PolicyError(`Invalid "scale" (${JSON.stringify(args.scale)}). Accepted: number > 0 and <= 4 (default 0.5), or null.`);
  }
  if (width !== null && (!Number.isFinite(width) || width < 1 || width > 16384)) {
    throw new PolicyError(`Invalid "width" (${JSON.stringify(args.width)}). Accepted: integer 1..16384, or null.`);
  }
  if (height !== null && (!Number.isFinite(height) || height < 1 || height > 16384)) {
    throw new PolicyError(`Invalid "height" (${JSON.stringify(args.height)}). Accepted: integer 1..16384, or null.`);
  }
  if (maxSide !== null && (!Number.isFinite(maxSide) || maxSide < 1 || maxSide > 16384)) {
    throw new PolicyError(`Invalid "max_side" (${JSON.stringify(args.max_side)}). Accepted: integer 1..16384, or null.`);
  }

  const srcExt = path.extname(srcAbs) || '.png';
  const srcBase = path.basename(srcAbs, srcExt).replace(/[^A-Za-z0-9._-]+/g, '_') || 'image';
  let relOut = cleanOptionalString(args.path);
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
  const srcRaw = cleanOptionalString(args.image);
  if (!srcRaw) throw new PolicyError('Invalid "image". Accepted: non-empty path string to an existing source image.');
  const srcAbs = resolvePath(srcRaw, { mustExist: true });
  const workdir = path.resolve(resolvePath('.', { mustExist: true }));
  const coordKeys = ['x', 'y', 'width', 'height', 'left', 'top', 'right', 'bottom'];
  const coords = {};
  for (const key of coordKeys) {
    const val = cleanOptionalNumber(args[key]);
    if (val !== null && !Number.isFinite(val)) {
      throw new PolicyError(`Invalid "${key}" (${JSON.stringify(args[key])}). Accepted: finite number (pixels, or 0..1 when normalized=true), or null.`);
    }
    coords[key] = val;
  }
  const hasBox = coords.left !== null && coords.top !== null && coords.right !== null && coords.bottom !== null;
  const hasXYWH = coords.x !== null && coords.y !== null && coords.width !== null && coords.height !== null;
  if (!hasBox && !hasXYWH) {
    throw new PolicyError(
      'Invalid crop coordinates. Accepted: either all four of { x, y, width, height } or all four of { left, top, right, bottom } as finite numbers (pixels, or 0..1 when normalized=true).'
    );
  }
  const srcExt = path.extname(srcAbs) || '.png';
  const srcBase = path.basename(srcAbs, srcExt).replace(/[^A-Za-z0-9._-]+/g, '_') || 'image';
  let relOut = cleanOptionalString(args.path);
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
    ...coords,
    normalized: !!args.normalized
  });
  return {
    ...info,
    rel: path.relative(workdir, outAbs).replace(/\\/g, '/') || path.basename(outAbs),
    abs: outAbs
  };
}

export async function detectFaces(args = {}) {
  const srcRaw = cleanOptionalString(args.image);
  if (!srcRaw) throw new PolicyError('Invalid "image". Accepted: non-empty path string to an existing image.');
  const srcAbs = resolvePath(srcRaw, { mustExist: true });
  const workdir = path.resolve(resolvePath('.', { mustExist: true }));
  const scaleFactor = num(args, 'scale_factor', 1.02, 2.0, 'number from 1.02 to 2.0 (default 1.1)') ?? 1.1;
  const minNeighbors = Math.round(num(args, 'min_neighbors', 1, 20, 'integer from 1 to 20 (default 5)') ?? 5);
  const minSize = Math.round(num(args, 'min_size', 10, 2048, 'integer from 10 to 2048 (default 30)') ?? 30);
  const padding = num(args, 'padding', 0, 1.0, 'number from 0 to 1.0 (default 0.15)') ?? 0.15;
  const drawBoxes = !!args.draw_boxes;
  const cropFaces = !!args.crop_faces;

  const srcBase = path.basename(srcAbs, path.extname(srcAbs)).replace(/[^A-Za-z0-9._-]+/g, '_') || 'image';
  let annotateAbs = null;
  if (drawBoxes) {
    let relAnn = cleanOptionalString(args.annotate_path) || `.tmp/${srcBase}-faces-${stamp()}.png`;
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

const IMAGE_LORA_SCHEMA = {
  type: 'array',
  items: {
    type: 'object',
    properties: {
      name: { type: 'string', description: 'Installed LoRA name from list_loras.' },
      path: { type: 'string', description: 'Path to a .safetensors LoRA adapter file (absolute or relative to the chat folder).' },
      scale: { type: 'number', description: 'LoRA strength (|scale|<=10, default 1).' }
    }
  },
  description: 'LoRA adapters (max 16; pass [] for none). Each entry is { name?, path?, scale? } or a LoRA name/path string.'
};

export const imageTools = [
  {
    name: 'list_loras',
    readOnly: true,
    description: 'List installed Qwen-Image-2.1 LoRA adapters available in the image LoRA directory (C:\\AI\\gufo-image-models-int8\\loras by default).',
    inputSchema: { type: 'object', properties: {}, required: [] },
    async handler() {
      const loraDir = resolveImageConfig().loraDir;
      const loras = discoverImageLoras(loraDir);
      if (!loras.length) {
        return `No .safetensors LoRAs found in "${loraDir}".`;
      }
      return `Available Qwen-Image-2.1 LoRAs (${loras.length}):\n` +
        loras.map((l) => `- ${l.name} (${l.path})`).join('\n');
    }
  },

  {
    name: 'generate_image',
    destructive: true,
    description:
      'Generate an image with Qwen-Image-2.1 (or Qwen-Image-2.1-Turbo) via gufo POST /v1/images/generations. ' +
      'Supports text-to-image and img2img (pass `image` + `strength < 1.0`), LoRAs, CFG (`guidance_scale`), `negative_prompt`, transparent background, and batch `n`. ' +
      PROMPT_RULES + ' ' +
      'ALL parameters (including defaults) must be explicitly supplied on every call; omitting any parameter returns an error listing accepted values and defaults. ' +
      'All gufo options: ' +
      `size ("auto" = 1024x1024 or start-image aspect; or "WIDTHxHEIGHT" with sides multiples of 32, <=4096, <=4MP; tool default "${DEFAULT_SIZE}"), ` +
      'ratio ("1:1"|"4:3"|"3:2"|"16:9"|"3:4"|"2:3"|"9:16"|null), ' +
      'steps (2-100 or null for checkpoint default: 40 standard, 8 Turbo), ' +
      'guidance_scale (0-100, default 1 = off; >1 enables CFG, doubling step time; tuned around 2.5-5), ' +
      'negative_prompt (string or null; used when guidance_scale > 1), ' +
      'strength (0.01-1, default 1; <1 runs img2img for last steps*strength steps from `image`), ' +
      'image (start image path for img2img, or null), ' +
      'seed (>=0 integer, or null), n (1-10 images, default 1), ' +
      'background ("auto"|"opaque"|"transparent"), ' +
      'enable_teacache (boolean, default false = off; passed as --teacache=true|false to gufo serve image), ' +
      'loras (max 16 [{path, scale?}], scale default 1, |scale|<=10; [] for none), ' +
      'path (relative PNG path or null for auto ai_images/generated-image-<timestamp>.png). ' +
      'Closes the LLM server to free VRAM, saves PNG(s) into the chat folder, and restarts the LLM server.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'Natural-language description of the image. Front-load the subject; quote in-image text verbatim.' },
        image: { type: ['string', 'null'], description: 'Start image path (PNG/JPEG/WebP) for img2img generation when strength < 1.0, or null / "" for none.' },
        ratio: { type: ['string', 'null'], enum: [...IMAGE_RATIOS, null], description: 'Aspect ratio shortcut (ignored if `size` is set), or null.' },
        size: { type: ['string', 'null'], description: `Pixel size "WIDTHxHEIGHT" (sides multiples of 32, max 4096, max 4MP), "auto" (1024x1024), or null (uses ratio or default "${DEFAULT_SIZE}"). Default: "${DEFAULT_SIZE}".` },
        guidance_scale: { type: 'number', description: 'CFG scale (0-100, default 1 = unguided; >1 enables CFG and doubles step time; tuned around 2.5-5).' },
        strength: { type: 'number', description: 'img2img strength (0.01-1, default 1). Below 1 denoises `image` for the last steps*strength steps.' },
        loras: IMAGE_LORA_SCHEMA,
        negative_prompt: { type: ['string', 'null'], description: 'What to avoid (active when guidance_scale > 1), e.g. "extra fingers, deformed hands", or "" / null for none.' },
        seed: { type: ['number', 'null'], description: 'Non-negative integer RNG seed for reproducibility, or null for random.' },
        steps: { type: ['number', 'null'], description: 'Sampling steps (2-100), or null for checkpoint default (40 standard; 8 for Turbo).' },
        n: { type: 'number', description: 'Number of images to generate (1-10, default 1).' },
        background: { type: 'string', enum: IMAGE_BACKGROUNDS, description: 'Background mode: "auto" (default), "opaque" (composited on white), or "transparent" (RGBA cutout).' },
        enable_teacache: { type: 'boolean', description: 'Enable First-Block TeaCache in gufo serve image (default: false = off). Pass true to enable faster multi-step denoising (>=10 steps).' },
        path: { type: ['string', 'null'], description: 'Output PNG path relative to the chat folder, or null / "" for default ai_images/generated-image-<timestamp>.png.' }
      },
      required: requiredParamNames(GENERATE_IMAGE_PARAM_SPECS)
    },
    async handler(args) {
      assertRequiredImageParams('generate_image', args, GENERATE_IMAGE_PARAM_SPECS);
      const { body, loraArgs, enableTeacache } = commonArgs(args);
      const startImg = cleanOptionalString(args.image);
      if (startImg) {
        const startAbs = resolvePath(startImg, { mustExist: true });
        const ext = path.extname(startAbs).toLowerCase();
        const mime = ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' : ext === '.webp' ? 'image/webp' : 'image/png';
        body.image = `data:${mime};base64,${fs.readFileSync(startAbs).toString('base64')}`;
      }
      const baseName = cleanOptionalString(args.path) || `ai_images/generated-image-${stamp()}.png`;
      const rel = baseName.endsWith('.png') ? baseName : `${baseName}.png`;
      const reporter = await createProgressReporter('generate_image');
      try {
        return await withGpuExclusive(async () => {
          const { child, port } = await startImageServer(loraArgs, 300000, reporter, { enableTeacache });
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
      'ALL parameters (including defaults) must be explicitly supplied on every call; omitting any parameter returns an error listing accepted values and defaults. ' +
      `Accepted gufo options: size ("auto" matches reference aspect, or "WIDTHxHEIGHT" multiples of 32 <=4096, <=4MP; tool default "${DEFAULT_SIZE}"), ` +
      'ratio ("1:1"|"4:3"|"3:2"|"16:9"|"3:4"|"2:3"|"9:16"|null), strength (0.01-1, default 1; <1 uses first image as img2img canvas), ' +
      'guidance_scale (0-100, default 1 = off; 2.5-5 recommended for CFG), negative_prompt (string or null), steps (2-100 or null; default 40, Turbo = 8), ' +
      'seed (>=0 or null), background ("auto"|"opaque"|"transparent"), enable_teacache (boolean, default false = off), loras (max 16 [{path, scale?}]; [] for none), path (relative PNG path or null). ' +
      'Closes the LLM server to free VRAM, saves PNG into the chat folder, and restarts the LLM server.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'Short imperative edit instruction plus a preserve clause. With 2+ images use <image1>/<image2> tags.' },
        images: { oneOf: [{ type: 'array', items: { type: 'string' } }, { type: 'null' }], description: 'Input image paths (1-10; max 20 MiB and 32 MP total). First image is the canvas when strength < 1. Pass [] or null to use latest attached chat image.' },
        strength: { type: 'number', description: 'Edit strength (0.01-1, default 1). Below 1 uses first image as img2img start image.' },
        ratio: { type: ['string', 'null'], enum: [...IMAGE_RATIOS, null], description: 'Aspect ratio shortcut (ignored if `size` is set), or null.' },
        size: { type: ['string', 'null'], description: `Pixel size "WIDTHxHEIGHT" (sides multiples of 32, max 4096, max 4MP), "auto", or null (uses ratio or default "${DEFAULT_SIZE}"). Default: "${DEFAULT_SIZE}".` },
        guidance_scale: { type: 'number', description: 'CFG scale (0-100, default 1 = off; tuned around 2.5-5).' },
        loras: IMAGE_LORA_SCHEMA,
        negative_prompt: { type: ['string', 'null'], description: 'What to avoid (active when guidance_scale > 1), or "" / null for none.' },
        seed: { type: ['number', 'null'], description: 'Non-negative integer RNG seed, or null for random.' },
        steps: { type: ['number', 'null'], description: 'Sampling steps (2-100), or null for checkpoint default (40 standard; 8 Turbo).' },
        background: { type: 'string', enum: IMAGE_BACKGROUNDS, description: 'Background mode: "auto" (default), "opaque", or "transparent".' },
        enable_teacache: { type: 'boolean', description: 'Enable First-Block TeaCache in gufo serve image (default: false = off). Pass true to enable faster multi-step denoising (>=10 steps).' },
        path: { type: ['string', 'null'], description: 'Output PNG path relative to the chat folder, or null / "" for default ai_images/edited-image-<timestamp>.png.' }
      },
      required: requiredParamNames(EDIT_IMAGE_PARAM_SPECS)
    },
    async handler(args) {
      assertRequiredImageParams('edit_image', args, EDIT_IMAGE_PARAM_SPECS);
      const { body, loraArgs, enableTeacache } = commonArgs(args);
      const rawImages = Array.isArray(args.images)
        ? args.images.map((p) => cleanOptionalString(p)).filter(Boolean)
        : (cleanOptionalString(args.images) ? [cleanOptionalString(args.images)] : []);
      if (rawImages.length > 10) {
        throw new PolicyError('Invalid "images". Accepted: array of 0..10 image path strings ([] or null uses latest attached chat image).');
      }
      let images;
      if (rawImages.length) {
        images = rawImages.map((p) => {
          const abs = resolvePath(p, { mustExist: true });
          return fs.readFileSync(abs);
        });
      } else {
        // No paths given: use the latest image the user attached to this chat
        // (a data: URL or an http(s) link on the newest user message).
        const attached = await conversationImageBuffer();
        if (!attached) {
          throw new PolicyError('At least one input image is required. Accepted: non-empty "images" array of 1..10 image paths, or attach an image to this chat first.');
        }
        images = [attached];
      }
      // NOTE: do not put a label into the multipart fields — a value part
      // named "image" is decoded by gufo before the real file part (the
      // 400 "image must be PNG, JPEG or WebP"). Approval/result text only.
      const baseName = cleanOptionalString(args.path) || `ai_images/edited-image-${stamp()}.png`;
      const rel = baseName.endsWith('.png') ? baseName : `${baseName}.png`;
      const reporter = await createProgressReporter('edit_image');
      try {
        return await withGpuExclusive(async () => {
          const { child, port } = await startImageServer(loraArgs, 300000, reporter, { enableTeacache });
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
      'ALL parameters (including defaults) must be explicitly supplied on every call; omitting any parameter returns an error listing accepted values and defaults. ' +
      'Default scales by 0.5 (50%) if no target dimensions are given.',
    inputSchema: {
      type: 'object',
      properties: {
        image: { type: 'string', description: 'Path to the source image (relative to the chat folder or absolute).' },
        scale: { type: ['number', 'null'], description: 'Scale multiplier (>0 to 4.0; e.g. 0.5 = 50% downscale, 0.25 = 25%), or null when using width/height/max_side. Default: 0.5.' },
        width: { type: ['number', 'null'], description: 'Target width in pixels (1-16384), or null. Preserves aspect ratio if height is null.' },
        height: { type: ['number', 'null'], description: 'Target height in pixels (1-16384), or null. Preserves aspect ratio if width is null.' },
        max_side: { type: ['number', 'null'], description: 'Proportionally downscale only if max(width, height) > max_side (1-16384), or null.' },
        resample: { type: 'string', enum: IMAGE_RESAMPLE_MODES, description: 'Resampling filter (default: "lanczos").' },
        path: { type: ['string', 'null'], description: 'Output image path relative to the chat folder, or null / "" for auto .tmp/ output.' }
      },
      required: requiredParamNames(SCALE_IMAGE_PARAM_SPECS)
    },
    async handler(args) {
      assertRequiredImageParams('scale_image', args, SCALE_IMAGE_PARAM_SPECS);
      const r = await scaleImage(args);
      return `Scaled ${r.orig_width}x${r.orig_height} -> ${r.width}x${r.height}:\n${r.rel} (${Math.round(r.bytes / 1024)} KB)`;
    }
  },

  {
    name: 'crop_image',
    readOnly: true,
    description:
      'Crop an image using pixel coordinates {x, y, width, height} or box coordinates {left, top, right, bottom} (set normalized=true for 0..1 coordinates) without stopping the LLM server. ' +
      'ALL parameters (including defaults) must be explicitly supplied on every call; omitting any parameter returns an error listing accepted values and defaults.',
    inputSchema: {
      type: 'object',
      properties: {
        image: { type: 'string', description: 'Path to the source image (relative to the chat folder or absolute).' },
        x: { type: ['number', 'null'], description: 'Left X coordinate (with y, width, height), or null.' },
        y: { type: ['number', 'null'], description: 'Top Y coordinate (with x, width, height), or null.' },
        width: { type: ['number', 'null'], description: 'Crop width (with x, y, height), or null.' },
        height: { type: ['number', 'null'], description: 'Crop height (with x, y, width), or null.' },
        left: { type: ['number', 'null'], description: 'Left edge (with top, right, bottom), or null.' },
        top: { type: ['number', 'null'], description: 'Top edge (with left, right, bottom), or null.' },
        right: { type: ['number', 'null'], description: 'Right edge (with left, top, bottom), or null.' },
        bottom: { type: ['number', 'null'], description: 'Bottom edge (with left, top, right), or null.' },
        normalized: { type: 'boolean', description: 'If true, interpret coordinates as 0..1 fractions of image width/height (default false).' },
        path: { type: ['string', 'null'], description: 'Output image path relative to the chat folder, or null / "" for auto .tmp/ output.' }
      },
      required: requiredParamNames(CROP_IMAGE_PARAM_SPECS)
    },
    async handler(args) {
      assertRequiredImageParams('crop_image', args, CROP_IMAGE_PARAM_SPECS);
      const r = await cropImage(args);
      return `Cropped ${r.orig_width}x${r.orig_height} box [${r.box.join(', ')}] -> ${r.width}x${r.height}:\n${r.rel} (${Math.round(r.bytes / 1024)} KB)`;
    }
  },

  {
    name: 'detect_faces',
    readOnly: true,
    description:
      'Detect human faces in an image (returns bounding boxes, centers, and padded crop boxes for crop_image / reference_images), optionally saving annotated boxes or cropped face PNGs, without stopping the LLM server. ' +
      'ALL parameters (including defaults) must be explicitly supplied on every call; omitting any parameter returns an error listing accepted values and defaults.',
    inputSchema: {
      type: 'object',
      properties: {
        image: { type: 'string', description: 'Path to the image to scan for faces.' },
        min_size: { type: 'number', description: 'Minimum face size in pixels (10-2048, default 30).' },
        scale_factor: { type: 'number', description: 'Multi-scale pyramid factor (1.02-2.0, default 1.1).' },
        min_neighbors: { type: 'number', description: 'Detection strictness (1-20, default 5; higher = fewer false positives).' },
        padding: { type: 'number', description: 'Fractional padding added to padded_box / crop_faces (0-1.0, default 0.15).' },
        draw_boxes: { type: 'boolean', description: 'Save an annotated copy with bounding boxes & #index labels (default false).' },
        annotate_path: { type: ['string', 'null'], description: 'Output path for the annotated image when draw_boxes=true, or null / "" for auto .tmp/ output.' },
        crop_faces: { type: 'boolean', description: 'Save each detected face as a cropped PNG in the chat folder (default false).' }
      },
      required: requiredParamNames(DETECT_FACES_PARAM_SPECS)
    },
    async handler(args) {
      assertRequiredImageParams('detect_faces', args, DETECT_FACES_PARAM_SPECS);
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
      'ALL parameters (including defaults) must be explicitly supplied on the top-level call (including `enable_teacache`, default false = off) and on every batch item; omitting any parameter returns an error listing accepted values and defaults. ' +
      PROMPT_RULES,
    inputSchema: {
      type: 'object',
      properties: {
        enable_teacache: { type: 'boolean', description: 'Enable First-Block TeaCache for this gufo serve image session (default: false = off). Applies to the whole batch.' },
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
              image: { type: ['string', 'null'], description: 'Start image path for img2img (supports "$PREV" or "$ITEM_N"), or null / "" for none.' },
              images: { oneOf: [{ type: 'array', items: { type: 'string' } }, { type: 'null' }], description: 'Reference image paths (1-10) for edit mode (each entry supports "$PREV" or "$ITEM_N"), or [] / null for none.' },
              ratio: { type: ['string', 'null'], enum: [...IMAGE_RATIOS, null], description: 'Aspect ratio shortcut (ignored if `size` is set), or null.' },
              size: { type: ['string', 'null'], description: `Pixel size "WIDTHxHEIGHT", "auto", or null (uses ratio or default "${DEFAULT_SIZE}"). Default: "${DEFAULT_SIZE}".` },
              guidance_scale: { type: 'number', description: 'CFG scale (0-100, default 1).' },
              strength: { type: 'number', description: 'Strength (0.01-1, default 1).' },
              loras: IMAGE_LORA_SCHEMA,
              negative_prompt: { type: ['string', 'null'], description: 'Negative prompt (active when guidance_scale > 1), or "" / null for none.' },
              seed: { type: ['number', 'null'], description: 'Non-negative integer RNG seed, or null for random.' },
              steps: { type: ['number', 'null'], description: 'Sampling steps (2-100), or null for checkpoint default (40 standard; 8 Turbo).' },
              n: { type: 'number', description: 'Images per item (1-10, default 1).' },
              background: { type: 'string', enum: IMAGE_BACKGROUNDS, description: 'Background mode: "auto" (default), "opaque", or "transparent".' },
              path: { type: ['string', 'null'], description: 'Output path, or null / "" for default ai_images/batch-image-<timestamp>-<i>.png.' }
            },
            required: requiredParamNames(GENERATE_IMAGE_BATCH_ITEM_PARAM_SPECS)
          }
        }
      },
      required: requiredParamNames(GENERATE_IMAGES_BATCH_PARAM_SPECS)
    },
    async handler(args) {
      assertRequiredImageBatchItems('generate_images_batch', args, GENERATE_IMAGE_BATCH_ITEM_PARAM_SPECS);
      const enableTeacache = parseEnableTeacache(args.enable_teacache);
      const items = args.items;
      const res = await runImageBatchItems(items, {
        toolName: 'generate_images_batch',
        defaultSize: DEFAULT_SIZE,
        enableTeacache
      });
      return res.summary;
    }
  }
];

/**
 * Run 1..20 image generation/edit jobs in a single GPU session (`startImageServer` once).
 * Reused by both `qwen_image__generate_images_batch` and `video_agent` sheet builders.
 */
export async function runImageBatchItems(items, { toolName = 'generate_images_batch', defaultSize = DEFAULT_SIZE, enableTeacache = false } = {}) {
  if (!Array.isArray(items) || !items.length) throw new PolicyError('"items" must be a non-empty array.');
  if (items.length > 20) throw new PolicyError('At most 20 items are supported per image batch.');
  const teacacheEnabled = parseEnableTeacache(enableTeacache, { allowUndefined: true });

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
      const { child, port } = await startImageServer(allLoraArgs, 300000, reporter, { enableTeacache: teacacheEnabled });
      try {
        for (let i = 0; i < items.length; i++) {
          if (reporter.signal?.aborted) throw makeAbortError();
          const item = items[i] || {};
          const { body } = commonArgs(item, defaultSize);

          const rawImgs = Array.isArray(item.images)
            ? item.images.map((p) => cleanOptionalString(p)).filter(Boolean)
            : (cleanOptionalString(item.images) ? [cleanOptionalString(item.images)] : []);
          const resolvedEditImgs = rawImgs.map((p) => resolveRef(p, prevOutputs)).filter(Boolean);
          const rawStart = cleanOptionalString(item.image);
          let resolvedStartImg = rawStart ? resolveRef(rawStart, prevOutputs) : '';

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
            if (resolvedEditImgs.length > 10) {
              throw new PolicyError('Invalid "images". Accepted: array of 0..10 reference image path strings.');
            }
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

          const baseName = cleanOptionalString(item.path) || `ai_images/batch-image-${batchStamp}-${i + 1}.png`;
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

