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
import { withGpuExclusive, setActiveGpuChild, stopGpuChild, killChild, freePort, stamp, parseScriptVars } from './gpuMedia.js';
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
async function startImageServer(loraArgs = [], timeoutMs = 300000) {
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
  const child = spawn(gufoExe, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  setActiveGpuChild(child);
  let stderrTail = '';
  child.stderr.on('data', (d) => { stderrTail = (stderrTail + d.toString()).slice(-4000); });
  // Drain stdout too: gufo logs progress, and an unread pipe would fill and
  // stall the child mid-generation.
  child.stdout.on('data', () => {});

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`gufo image server exited (code ${child.exitCode}). ${stderrTail.slice(-800)}`);
    }
    try {
      const res = await fetch(`http://127.0.0.1:${port}/ready`);
      if (res.ok) return { child, port };
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 1500));
  }
  await killChild(child);
  throw new Error(`gufo image server did not become ready within ${Math.round(timeoutMs / 1000)}s. ${stderrTail.slice(-800)}`);
}

/** POST via node:http (no undici headers timeout — generation can take minutes). */
function postHttp(port, apiPath, headers, body) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, path: apiPath, method: 'POST', headers },
      (res) => {
        const chunks = [];
        res.on('data', (d) => chunks.push(d));
        res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }));
      }
    );
    req.on('error', reject);
    req.end(body);
  });
}

function errorFromResponse(status, text) {
  let msg = text;
  try { msg = JSON.parse(text)?.error?.message || text; } catch {}
  return new Error(`image API ${status}: ${String(msg).slice(0, 500)}`);
}

/** POST JSON to the image API and return the parsed body. */
async function postJson(port, apiPath, payload) {
  const body = JSON.stringify(payload);
  const { status, text } = await postHttp(port, apiPath, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(body)
  }, body);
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

async function postMultipart(port, apiPath, fields, images) {
  const { body, contentType } = buildMultipart(fields, images);
  const { status, text } = await postHttp(port, apiPath, {
    'Content-Type': contentType,
    'Content-Length': body.length
  }, body);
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
function commonArgs(args) {
  const prompt = str(args.prompt).trim();
  if (!prompt) throw new PolicyError('A non-empty "prompt" is required.');
  const out = { prompt };

  // Aspect ratio -> pixel size. Explicit `size` wins over `ratio`.
  const size = str(args.size).trim();
  const ratio = str(args.ratio).trim();
  if (size && /\d+x\d+/.test(size)) {
    out.size = size.replace(/\s/g, '');
  } else if (ratio) {
    const key = ratio.replace(/\s/g, '');
    if (RATIOS[key]) out.size = RATIOS[key];
    else throw new PolicyError(`Unknown ratio "${ratio}". Use one of: ${Object.keys(RATIOS).join(', ')}.`);
  } else {
    // Small square default: generations and edits are far faster at 512 px.
    out.size = DEFAULT_SIZE;
  }

  const neg = str(args.negative_prompt);
  if (neg.trim()) out.negative_prompt = neg;
  const guidance = num(args, 'guidance', 0, 100);
  if (guidance !== undefined) out.guidance_scale = guidance;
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

export const imageTools = [
  {
    name: 'generate_image',
    destructive: true,
    description:
      'Generate an image from a text description with Qwen-Image-2.1. Starts the gufo image server one-shot (loads the model, generates, closes it), saves the PNG into the chat folder and returns its path. ' +
      PROMPT_RULES +
      ' Simple subjects: 1-3 compact sentences. Posters, layouts and infographics: one long observational paragraph (~300-500 words) describing every element and its frame position.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'Natural-language description of the image. Front-load the subject; quote in-image text verbatim.' },
        ratio: { type: 'string', enum: ['1:1', '4:3', '3:2', '16:9', '3:4', '2:3', '9:16'], description: 'Aspect ratio (native 2K output). Only sent when a ratio or size is given; otherwise the output is 512x512.' },
        size: { type: 'string', description: 'Explicit pixel size WIDTHxHEIGHT (overrides ratio). Default when omitted: 512x512.' },
        guidance: { type: 'number', description: 'Classifier-free guidance (0-100). Higher follows the prompt harder but can look oversaturated; Qwen-Image checkpoints are tuned around 2.5-5.' },
        strength: { type: 'number', description: 'Image strength 0.01-1 for img2img-style generation. Default 1 (pure text-to-image).' },
        loras: {
          type: 'array',
          items: { type: 'object', properties: { path: { type: 'string', description: 'Path to a .safetensors LoRA adapter file (absolute or relative to the chat folder).' }, scale: { type: 'number', description: 'LoRA strength, default 1.' } }, required: ['path'] },
          description: 'Optional LoRA adapters to apply to this generation. Each entry is { path, scale? }. Paths are registered with the one-shot server and selected by name; pass as many as needed (max 16).'
        },
        negative_prompt: { type: 'string', description: 'What to avoid, e.g. "extra fingers, deformed hands" or "misspelled text, garbled letters".' },
        seed: { type: 'number', description: 'Fix the seed to keep a product/character series consistent.' },
        steps: { type: 'number', description: 'Sampling steps (2-100). Checkpoint default is 40; raise to 50 when in-image text garbles.' },
        n: { type: 'number', description: 'How many images to generate (1-10). Default 1.' },
        background: { type: 'string', enum: ['auto', 'opaque', 'transparent'], description: 'Transparent output for stickers/cutouts: use "transparent" and start the prompt with "This is an RGBA image with transparency.".' },
        path: { type: 'string', description: 'Where to save the PNG, relative to the chat folder. Default: generated-image-<timestamp>.png.' }
      },
      required: ['prompt']
    },
    async handler(args) {
      const { body, loraArgs } = commonArgs(args);
      const baseName = str(args.path).trim() || `generated-image-${stamp()}.png`;
      const rel = baseName.endsWith('.png') ? baseName : `${baseName}.png`;
      return withGpuExclusive(async () => {
        const { child, port } = await startImageServer(loraArgs);
        try {
          const out = await postJson(port, '/v1/images/generations', { ...body, response_format: 'b64_json' });
          const saved = saveImages(rel, out.data || []);
          const lines = saved.map((s) => `${s.rel} (${Math.round(s.bytes / 1024)} KB)`);
          return `Generated ${saved.length} image(s) with Qwen-Image-2.1:\n` + lines.join('\n') +
            `\nThe image server was stopped after the call. The PNG is visible to you and saved in the chat folder.`;
        } finally {
          await killChild(child);
        }
      });
    }
  },

  {
    name: 'edit_image',
    destructive: true,
    description:
      'Edit, restyle or composite images with Qwen-Image-2.1. Pass 1 image to edit, or 2-10 reference images to composite (refer to them as <image1>, <image2>, ... in the prompt). ' +
      'Edit prompts are short imperatives plus a preserve clause: "Change the background to a sunset beach. Keep the subject, pose, and lighting unchanged." ' +
      'One logical edit per pass; chain small passes for big changes. Starts the gufo image server one-shot, saves the PNG into the chat folder.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'Short imperative edit instruction plus a preserve clause. With 2+ images use <image1>/<image2> tags.' },
        images: { type: 'array', items: { type: 'string' }, description: 'Paths of the input images (1-10), relative to the chat folder or absolute. First image is the canvas when strength < 1. Omit to use the latest image attached to this chat.' },
        strength: { type: 'number', description: 'Edit strength 0.01-1. Below 1 the first image is the start image (img2img); 1 = full reference edit. Default 1.' },
        ratio: { type: 'string', enum: ['1:1', '4:3', '3:2', '16:9', '3:4', '2:3', '9:16'], description: 'Aspect ratio for the output (native 2K). Only sent when a ratio or size is given; otherwise the output is 512x512.' },
        size: { type: 'string', description: 'Explicit pixel size WIDTHxHEIGHT (overrides ratio). Default when omitted: 512x512.' },
        guidance: { type: 'number', description: 'Classifier-free guidance (0-100). Qwen-Image checkpoints are tuned around 2.5-5; omit to use the checkpoint default.' },
        loras: {
          type: 'array',
          items: { type: 'object', properties: { path: { type: 'string', description: 'Path to a .safetensors LoRA adapter file (absolute or relative to the chat folder).' }, scale: { type: 'number', description: 'LoRA strength, default 1.' } }, required: ['path'] },
          description: 'Optional LoRA adapters to apply to this edit. Each entry is { path, scale? }. Paths are registered with the one-shot server and selected by name; pass as many as needed (max 16).'
        },
        negative_prompt: { type: 'string', description: 'What to avoid, e.g. "misspelled text, garbled letters".' },
        seed: { type: 'number', description: 'Fix the seed for a consistent series.' },
        steps: { type: 'number', description: 'Sampling steps (2-100). Default: checkpoint default (40); 50 for text-heavy edits.' },
        background: { type: 'string', enum: ['auto', 'opaque', 'transparent'], description: 'Transparent output: "transparent".' },
        path: { type: 'string', description: 'Where to save the PNG, relative to the chat folder. Default: edited-image-<timestamp>.png.' }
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
      const baseName = str(args.path).trim() || `edited-image-${stamp()}.png`;
      const rel = baseName.endsWith('.png') ? baseName : `${baseName}.png`;
      return withGpuExclusive(async () => {
        const { child, port } = await startImageServer(loraArgs);
        try {
          const out = await postMultipart(port, '/v1/images/edits', body, images.map((buf, i) => [`image${i > 0 ? `[]` : ''}`, buf]));
          const saved = saveImages(rel, out.data || []);
          const lines = saved.map((s) => `${s.rel} (${Math.round(s.bytes / 1024)} KB)`);
          return `Edited image(s) with Qwen-Image-2.1:\n` + lines.join('\n') +
            `\nThe image server was stopped after the call.`;
        } finally {
          await killChild(child);
        }
      });
    }
  }
];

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
export async function upscaleImage({ srcAbs, model = '3b', outDir, outRel, seed }) {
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
    const child = spawn(GUFO_EXE, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    setActiveGpuChild(child);
    let stderrTail = '';
    child.stderr.on('data', (d) => { stderrTail = (stderrTail + d.toString()).slice(-4000); });
    child.stdout.on('data', () => {}); // drain, or the pipe fills and stalls gufo
    const code = await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', resolve);
    });
    if (code !== 0 || !fs.existsSync(outAbs)) {
      throw new Error(`SeedVR2 ${variant} failed (exit ${code}). ${stderrTail.slice(-800)}`);
    }
    return { abs: outAbs, rel: out.rel, bytes: fs.statSync(outAbs).size, width: target.width, height: target.height };
  });
}

