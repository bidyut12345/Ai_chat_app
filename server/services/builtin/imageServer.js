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
import net from 'node:net';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { resolvePath, PolicyError } from './policy.js';

const str = (v) => (typeof v === 'string' ? v : v == null ? '' : String(v));

const IS_WINDOWS = process.platform === 'win32';

/** Where gufo.exe lives; override with RISRIGPT_IMAGE_EXE. */
const GUFO_EXE = process.env.RISRIGPT_IMAGE_EXE ||
  (IS_WINDOWS ? 'C:\\AI\\gufo\\build\\windows-release\\gufo.exe' : '');

/** Diffusers-layout model directory; override with RISRIGPT_IMAGE_MODEL_DIR. */
const MODEL_DIR = process.env.RISRIGPT_IMAGE_MODEL_DIR ||
  'C:\\AI\\gufo-image-models-int8\\qwen-image-2.1';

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

/** Stable timestamp for default image names. */
function stamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function freePort(start = 8090) {
  return new Promise((resolve, reject) => {
    const listener = net.createServer();
    listener.once('error', () => resolve(freePort(start + 1)));
    listener.listen(start, '127.0.0.1', () => {
      const { port } = listener.address();
      listener.close(() => resolve(port));
    });
    // Safety valve: if listen never calls back, reject.
    setTimeout(() => reject(new Error('no free port found')), 5000).unref?.();
  });
}

/** The child of the currently running image call, for shutdown cleanup. */
let activeChild = null;

/**
 * Start gufo serve image and wait until /ready answers. Returns { child, port }.
 * The child is killed by the caller once the image call is done.
 */
async function startImageServer(timeoutMs = 300000) {
  if (!fs.existsSync(GUFO_EXE)) {
    throw new PolicyError(`gufo image server not found at "${GUFO_EXE}" (set RISRIGPT_IMAGE_EXE).`);
  }
  if (!fs.existsSync(path.join(MODEL_DIR, 'model_index.json'))) {
    throw new PolicyError(`Qwen-Image-2.1 model not found at "${MODEL_DIR}" (set RISRIGPT_IMAGE_MODEL_DIR).`);
  }
  const port = await freePort();
  const args = [
    'serve', 'image',
    '--host', '127.0.0.1',
    '--port', String(port),
    '--model', MODEL_DIR,
    '--served-model-name', 'qwen-image-2.1',
    '--no-webui'
  ];
  const child = spawn(GUFO_EXE, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  activeChild = child;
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
  killChild(child)
  throw new Error(`gufo image server did not become ready within ${Math.round(timeoutMs / 1000)}s. ${stderrTail.slice(-800)}`);
}

/** Serialize calls: two generations at once would load the model twice. */
let busy = null;
async function withImageServer(fn) {
  const prev = busy;
  let release;
  busy = new Promise((r) => { release = r; });
  await prev;
  try {
    return await fn();
  } finally {
    release();
  }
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

/**
 * Kill the one-shot image server. gufo.exe ignores SIGTERM on Windows, so use
 * taskkill /T /F to take the whole tree with it (same as cdp.js does).
 */
function killChild(child) {
  try {
    if (IS_WINDOWS && child.pid) {
      spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    } else {
      child.kill();
    }
  } catch {}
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
  }

  const neg = str(args.negative_prompt);
  if (neg.trim()) out.negative_prompt = neg;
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
  return out;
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
        ratio: { type: 'string', enum: ['1:1', '4:3', '3:2', '16:9', '3:4', '2:3', '9:16'], description: 'Aspect ratio (native 2K output). Default: no size hint, model picks ~1024px.' },
        size: { type: 'string', description: 'Explicit pixel size WIDTHxHEIGHT (overrides ratio). E.g. "2048x2048".' },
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
      const out = commonArgs(args);
      const baseName = str(args.path).trim() || `generated-image-${stamp()}.png`;
      const rel = baseName.endsWith('.png') ? baseName : `${baseName}.png`;
      return withImageServer(async () => {
        const { child, port } = await startImageServer();
        try {
          const body = await postJson(port, '/v1/images/generations', { ...out, response_format: 'b64_json' });
          const saved = saveImages(rel, body.data || []);
          const lines = saved.map((s) => `${s.rel} (${Math.round(s.bytes / 1024)} KB)`);
          return `Generated ${saved.length} image(s) with Qwen-Image-2.1:\n` + lines.join('\n') +
            `\nThe image server was stopped after the call. The PNG is visible to you and saved in the chat folder.`;
        } finally {
          killChild(child)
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
        images: { type: 'array', items: { type: 'string' }, description: 'Paths of the input images (1-10), relative to the chat folder or absolute. First image is the canvas when strength < 1.' },
        strength: { type: 'number', description: 'Edit strength 0.01-1. Below 1 the first image is the start image (img2img); 1 = full reference edit. Default 1.' },
        ratio: { type: 'string', enum: ['1:1', '4:3', '3:2', '16:9', '3:4', '2:3', '9:16'], description: 'Aspect ratio for the output. Default: follow the input image ratio.' },
        size: { type: 'string', description: 'Explicit pixel size WIDTHxHEIGHT (overrides ratio).' },
        negative_prompt: { type: 'string', description: 'What to avoid, e.g. "misspelled text, garbled letters".' },
        seed: { type: 'number', description: 'Fix the seed for a consistent series.' },
        steps: { type: 'number', description: 'Sampling steps (2-100). Default: checkpoint default (40); 50 for text-heavy edits.' },
        background: { type: 'string', enum: ['auto', 'opaque', 'transparent'], description: 'Transparent output: "transparent".' },
        path: { type: 'string', description: 'Where to save the PNG, relative to the chat folder. Default: edited-image-<timestamp>.png.' }
      },
      required: ['prompt', 'images']
    },
    async handler(args) {
      const out = commonArgs(args);
      const rawImages = Array.isArray(args.images) ? args.images : (args.images ? [args.images] : []);
      if (!rawImages.length) throw new PolicyError('At least one input image is required.');
      if (rawImages.length > 10) throw new PolicyError('At most 10 reference images are supported.');
      const images = rawImages.map((p) => {
        const abs = resolvePath(str(p).trim(), { mustExist: true });
        return fs.readFileSync(abs);
      });
      if (args.strength !== undefined && args.strength !== null && args.strength !== '') {
        const s = Number(args.strength);
        if (!Number.isFinite(s) || s < 0.01 || s > 1) throw new PolicyError('strength must be a number from 0.01 to 1.');
        out.strength = s;
      }
      const baseName = str(args.path).trim() || `edited-image-${stamp()}.png`;
      const rel = baseName.endsWith('.png') ? baseName : `${baseName}.png`;
      return withImageServer(async () => {
        const { child, port } = await startImageServer();
        try {
          const body = await postMultipart(port, '/v1/images/edits', out, images.map((buf, i) => [`image${i > 0 ? `[]` : ''}`, buf]));
          const saved = saveImages(rel, body.data || []);
          const lines = saved.map((s) => `${s.rel} (${Math.round(s.bytes / 1024)} KB)`);
          return `Edited image(s) with Qwen-Image-2.1:\n` + lines.join('\n') +
            `\nThe image server was stopped after the call.`;
        } finally {
          killChild(child)
        }
      });
    }
  }
];

/** Kill a lingering image server on shutdown. */
export function stopImageServer() {
  if (activeChild) killChild(activeChild);
}
