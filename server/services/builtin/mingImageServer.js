/**
 * Built-in MCP server: `ming_image` (Ming-Image-0.2-Design generation & img2img).
 *
 * Every call is a one-shot: spawn `gufo.exe serve image` with the
 * Ming-Image-0.2-Design model (`C:\AI\gufo-image-models-ming-02` by default),
 * wait for /ready, POST to `/v1/images/generations`, save the RGBA PNG(s) into
 * the chat folder, then kill the process (and let `withGpuExclusive` restart
 * the LLM server).
 *
 * Capabilities and limits verified against `gufo/src/models/ming_image_02`:
 * - Supports text-to-image (natural-language briefs and Figma-style structured
 *   JSON prompts, max 64 KiB UTF-8), native RGBA transparency (`background:
 *   "auto" | "transparent"` preserves alpha; `"opaque"` composites over white),
 *   CFG (`guidance_scale`, `negative_prompt`), and img2img (`image` + `strength < 1`).
 * - Default resolution: `2048x2048` (exact 4 MP limit); default steps: `12`.
 * - LoRA discovery (`list_loras`) and inspection/validation (`load_lora`) scan
 *   `C:\AI\gufo-image-models-ming-02\lora` by default (override via
 *   `RISRIGPT_MING_IMAGE_LORA_DIR`), and `generate_image` / `generate_images_batch`
 *   pass `--lora <name>=<path>` and `payload.loras` to `gufo.exe`.
 * - `gufo` `ming-image-02` supports standard LoRA (`lora_A/B`, `lora_down/up`,
 *   `.alpha`/`.scale`), full-rank LoKr (`lokr_w1`/`lokr_w2`), `.diff`/`.diff_b`,
 *   and ComfyUI <-> Diffusers mapping (including fused `.attention.qkv` splits)
 *   in BF16/F16/F32. `/v1/images/edits` and `--teacache` are not supported.
 */
import fs from 'node:fs';
import path from 'node:path';
import { resolvePath, fileRoot, PolicyError } from './policy.js';
import { getSetting } from '../../db.js';
import {
  GUFO_EXE,
  withGpuExclusive,
  setActiveGpuChild,
  killChild,
  freePort,
  stamp,
  parseScriptVars,
  makeAbortError,
  spawnExecutable,
  pipeLines,
  abortableSleep,
  parseProgressFromLine,
  createProgressReporter
} from './gpuMedia.js';
import {
  postJson,
  saveImages,
  conversationImageBuffer,
  sanitizeLoraName,
  IMAGE_READY_TIMEOUT_MS
} from './imageServer.js';
import {
  IMAGE_RATIOS,
  IMAGE_BACKGROUNDS,
  DEFAULT_MING_IMAGE_SIZE,
  DEFAULT_MING_IMAGE_STEPS,
  MAX_MING_PROMPT_BYTES,
  MAX_MING_IMAGE_PIXELS,
  MING_IMAGE_RATIO_SIZES,
  cleanOptionalString,
  cleanOptionalNumber,
  assertRequiredImageParams,
  assertRequiredImageBatchItems,
  requiredParamNames,
  buildDefaultImageParams,
  MING_LOAD_LORA_PARAM_SPECS,
  MING_GENERATE_IMAGE_PARAM_SPECS,
  MING_GENERATE_IMAGES_BATCH_PARAM_SPECS,
  MING_GENERATE_IMAGE_BATCH_ITEM_PARAM_SPECS
} from './mingImageParamSpecs.js';

export {
  DEFAULT_MING_IMAGE_SIZE,
  DEFAULT_MING_IMAGE_STEPS,
  MING_IMAGE_RATIO_SIZES,
  assertRequiredImageParams,
  assertRequiredImageBatchItems,
  requiredParamNames,
  buildDefaultImageParams,
  MING_LOAD_LORA_PARAM_SPECS,
  MING_GENERATE_IMAGE_PARAM_SPECS,
  MING_GENERATE_IMAGES_BATCH_PARAM_SPECS,
  MING_GENERATE_IMAGE_BATCH_ITEM_PARAM_SPECS
};

const IS_WINDOWS = process.platform === 'win32';

/** Default Ming-Image-0.2-Design launcher script in gufo. */
const DEFAULT_MING_IMAGE_SCRIPT = IS_WINDOWS ? 'C:\\AI\\gufo\\run-ming-image-0.2.cmd' : '';

/** Default Ming-Image-0.2-Design model directory. */
const DEFAULT_MING_IMAGE_MODEL_DIR = IS_WINDOWS ? 'C:\\AI\\gufo-image-models-ming-02' : '';

/** Default Ming-Image-0.2-Design LoRA directory; override with RISRIGPT_MING_IMAGE_LORA_DIR. */
export const MING_IMAGE_LORA_DIR = process.env.RISRIGPT_MING_IMAGE_LORA_DIR ||
  (IS_WINDOWS ? 'C:\\AI\\gufo-image-models-ming-02\\lora' : '');

const MAX_SAFETENSORS_HEADER_BYTES = 16 * 1024 * 1024;
const MING_LORA_RUNTIME_NOTE =
  'gufo ming-image-02 supports LoRA (lora_A/B, lora_down/up, .alpha/.scale), full-rank LoKr (lokr_w1/lokr_w2), ' +
  '.diff/.diff_b, and ComfyUI <-> Diffusers key mapping (including fused .attention.qkv splits) in BF16/F16/F32. ' +
  'Pass validated entries in `loras` of generate_image / generate_images_batch (gufo is one-shot per call).';

/** Match `run-ming-image-0.2.ps1` so large img2img data URLs do not hit 413. */
const MING_MAX_REQUEST_BYTES = 33554432;

const MING_READY_TIMEOUT_MS = (() => {
  const n = parseInt(process.env.RISRIGPT_MING_IMAGE_READY_TIMEOUT_MS ?? '', 10);
  return Number.isFinite(n) && n > 0 ? n : IMAGE_READY_TIMEOUT_MS;
})();

const str = (v) => (typeof v === 'string' ? v : v == null ? '' : String(v));

function readJsonQuiet(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * Mirror gufo's `ProbeMingImage02` + `ResolveMingImage02Artifacts` checks so
 * invalid directories fail early with an actionable message before spawning.
 */
export function isMingImageModelDir(dir) {
  if (!dir || !fs.existsSync(dir)) return false;
  let matched = false;
  const ditCfgPath = path.join(dir, 'transformer', 'config.json');
  if (fs.existsSync(ditCfgPath)) {
    const cfg = readJsonQuiet(ditCfgPath);
    if (cfg && cfg._class_name === 'DiffusionTransformer' && Number(cfg.dim) === 3840 && Number(cfg.n_layers) === 30) {
      matched = true;
    }
  }
  if (!matched) {
    const rootCfgPath = path.join(dir, 'config.json');
    if (fs.existsSync(rootCfgPath)) {
      const cfg = readJsonQuiet(rootCfgPath);
      if (cfg && cfg.model_type === 'bailingmm_moe_v2_lite') {
        matched = true;
      }
    }
  }
  if (!matched) return false;
  if (!fs.existsSync(path.join(dir, 'vae', 'config.json'))) return false;
  if (!fs.existsSync(path.join(dir, 'mllm', 'tokenizer.json')) && !fs.existsSync(path.join(dir, 'tokenizer.json'))) {
    return false;
  }
  return true;
}

function pickMingModelDir(baseDir) {
  if (!baseDir) return '';
  const candidates = [
    baseDir,
    path.join(baseDir, 'ming-image-0.2-design'),
    path.join(baseDir, 'models', 'ming-image-0.2-design'),
    path.join(baseDir, 'Ming-Image-0.2-Design')
  ];
  return candidates.find((c) => isMingImageModelDir(c)) || baseDir;
}

/**
 * Resolve `gufo.exe`, Ming-Image-0.2-Design model directory, and LoRA directory.
 * Precedence for model/script:
 *   1. DB setting `ming_image_model_script`
 *   2. Env `RISRIGPT_MING_IMAGE_SCRIPT`
 *   3. Env `RISRIGPT_MING_IMAGE_MODEL_DIR`
 *   4. Default launcher `C:\AI\gufo\run-ming-image-0.2.cmd` (or default dir)
 * Precedence for LoRA directory:
 *   1. Env `RISRIGPT_MING_IMAGE_LORA_DIR`
 *   2. Launcher script `LORA_DIR` / `LORAS_DIR`
 *   3. `lora` / `loras` inside the resolved model dir or beside it
 *   4. Default `C:\AI\gufo-image-models-ming-02\lora`
 */
export function resolveMingImageConfig() {
  const explicitExe = (process.env.RISRIGPT_MING_IMAGE_EXE || '').trim();
  const savedScript = (getSetting('ming_image_model_script') || '').trim();
  const envScript = (process.env.RISRIGPT_MING_IMAGE_SCRIPT || '').trim();
  const envModelDir = (process.env.RISRIGPT_MING_IMAGE_MODEL_DIR || '').trim();
  const envLoraDir = (process.env.RISRIGPT_MING_IMAGE_LORA_DIR || '').trim();

  let gufoExe = explicitExe || GUFO_EXE;
  let modelDir = envModelDir || DEFAULT_MING_IMAGE_MODEL_DIR;
  let loraDir = envLoraDir || MING_IMAGE_LORA_DIR;

  const findLoraDir = (candidates) => {
    for (const c of candidates) {
      if (!c) continue;
      try {
        if (fs.existsSync(c) && fs.statSync(c).isDirectory()) return c;
      } catch {}
    }
    return loraDir;
  };

  const scriptOrDir = savedScript || envScript || (envModelDir ? '' : DEFAULT_MING_IMAGE_SCRIPT);
  if (!scriptOrDir || !fs.existsSync(scriptOrDir)) {
    const picked = pickMingModelDir(modelDir);
    if (!envLoraDir) {
      loraDir = findLoraDir([
        path.join(picked, 'lora'),
        path.join(picked, 'loras'),
        path.join(path.dirname(picked), 'lora'),
        path.join(path.dirname(picked), 'loras'),
        MING_IMAGE_LORA_DIR
      ]);
    }
    return { gufoExe, modelDir: picked, loraDir };
  }

  let st;
  try { st = fs.statSync(scriptOrDir); } catch { return { gufoExe, modelDir: pickMingModelDir(modelDir), loraDir }; }
  if (st.isDirectory()) {
    const picked = pickMingModelDir(scriptOrDir);
    if (!envLoraDir) {
      loraDir = findLoraDir([
        path.join(picked, 'lora'),
        path.join(picked, 'loras'),
        path.join(scriptOrDir, 'lora'),
        path.join(scriptOrDir, 'loras'),
        path.join(path.dirname(picked), 'lora'),
        path.join(path.dirname(picked), 'loras'),
        MING_IMAGE_LORA_DIR
      ]);
    }
    return { gufoExe, modelDir: picked, loraDir };
  }

  const vars = parseScriptVars(scriptOrDir);
  if (vars) {
    if (!explicitExe && vars.gufoExe) gufoExe = vars.gufoExe;
    const candidate = vars.modelLocation || vars.modelDir || vars.cliModel ||
      vars.envVars.MODEL_LOCATION || vars.envVars.MODEL_DIR;
    if (candidate) modelDir = pickMingModelDir(candidate);
    if (!envLoraDir) {
      loraDir = findLoraDir([
        vars.envVars.LORA_DIR || vars.envVars.LORAS_DIR || '',
        modelDir ? path.join(modelDir, 'lora') : '',
        modelDir ? path.join(modelDir, 'loras') : '',
        candidate ? path.join(candidate, 'lora') : '',
        candidate ? path.join(candidate, 'loras') : '',
        modelDir ? path.join(path.dirname(modelDir), 'lora') : '',
        modelDir ? path.join(path.dirname(modelDir), 'loras') : '',
        path.join(path.dirname(scriptOrDir), 'lora'),
        path.join(path.dirname(scriptOrDir), 'loras'),
        MING_IMAGE_LORA_DIR
      ]);
    }
  }
  return { gufoExe, modelDir, loraDir };
}

/** Read only the JSON header of a `.safetensors` file (without loading weights into RAM). */
function readSafetensorsHeader(filePath) {
  let fd;
  try {
    fd = fs.openSync(filePath, 'r');
    const lenBuf = Buffer.alloc(8);
    if (fs.readSync(fd, lenBuf, 0, 8, 0) !== 8) {
      return { header: null, error: 'truncated safetensors header length' };
    }
    const headerLenBig = lenBuf.readBigUInt64LE(0);
    if (headerLenBig <= 0n || headerLenBig > BigInt(MAX_SAFETENSORS_HEADER_BYTES)) {
      return { header: null, error: `invalid safetensors header size (${headerLenBig})` };
    }
    const headerLen = Number(headerLenBig);
    const hdrBuf = Buffer.alloc(headerLen);
    if (fs.readSync(fd, hdrBuf, 0, headerLen, 8) !== headerLen) {
      return { header: null, error: 'truncated safetensors header payload' };
    }
    const header = JSON.parse(hdrBuf.toString('utf8'));
    if (!header || typeof header !== 'object' || Array.isArray(header)) {
      return { header: null, error: 'safetensors header is not a JSON object' };
    }
    return { header, error: null };
  } catch (err) {
    return { header: null, error: err?.message || String(err) };
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

const transformerShapeCache = new Map(); // modelDir -> { mtimeMs, shapes: Map<string, number[]> }

/** Load Ming transformer tensor shapes from shard headers (cached by index mtime). */
function getMingTransformerShapes(modelDir) {
  if (!modelDir) return null;
  const tDir = path.join(modelDir, 'transformer');
  const idxPath = path.join(tDir, 'diffusion_pytorch_model.safetensors.index.json');
  if (!fs.existsSync(idxPath)) {
    const singlePath = path.join(tDir, 'diffusion_pytorch_model.safetensors');
    if (!fs.existsSync(singlePath)) return null;
    try {
      const mtimeMs = fs.statSync(singlePath).mtimeMs;
      const cached = transformerShapeCache.get(modelDir);
      if (cached && cached.mtimeMs === mtimeMs) return cached.shapes;
      const { header } = readSafetensorsHeader(singlePath);
      if (!header) return null;
      const shapes = new Map();
      for (const [k, v] of Object.entries(header)) {
        if (k !== '__metadata__' && Array.isArray(v?.shape)) shapes.set(k, v.shape);
      }
      transformerShapeCache.set(modelDir, { mtimeMs, shapes });
      return shapes;
    } catch {
      return null;
    }
  }
  try {
    const mtimeMs = fs.statSync(idxPath).mtimeMs;
    const cached = transformerShapeCache.get(modelDir);
    if (cached && cached.mtimeMs === mtimeMs) return cached.shapes;
    const idx = readJsonQuiet(idxPath);
    if (!idx?.weight_map || typeof idx.weight_map !== 'object') return null;
    const shardHeaders = new Map();
    const shapes = new Map();
    for (const [k, shard] of Object.entries(idx.weight_map)) {
      if (typeof shard !== 'string' || path.basename(shard) !== shard) continue;
      if (!shardHeaders.has(shard)) {
        const { header } = readSafetensorsHeader(path.join(tDir, shard));
        shardHeaders.set(shard, header || {});
      }
      const meta = shardHeaders.get(shard)?.[k];
      if (Array.isArray(meta?.shape)) shapes.set(k, meta.shape);
    }
    transformerShapeCache.set(modelDir, { mtimeMs, shapes });
    return shapes;
  } catch {
    return null;
  }
}

const MING_LORA_PREFIXES = [
  'diffusion_model.transformer.',
  'base_model.model.transformer.',
  'base_model.model.',
  'diffusion_model.',
  'transformer.'
];

const MING_SUPPORTED_LORA_DTYPES = new Set(['BF16', 'F16', 'F32']);
const MING_TEXT_ENCODER_MARKERS = ['lora_te', 'text_encoder', 'te1_', 'te2_'];
const MING_UNSUPPORTED_LYCORIS_MARKERS = [
  'hada_', 'oft_', 'boft', '.lokr_w1_a', '.lokr_w1_b', '.lokr_w2_a', '.lokr_w2_b', '.lokr_t2'
];

/** Mirror `gufo/src/models/ming_image_02/lora.cpp` `CanonicalModuleName`. */
function canonicalMingModule(moduleName, comfyTransformer) {
  const m = String(moduleName || '');
  if (comfyTransformer) {
    if (m === 'all_x_embedder.2-1') return 'x_embedder';
    if (m.startsWith('all_final_layer.2-1.')) return `final_layer.${m.slice(20)}`;
    if (m.endsWith('.attention.to_out.0')) return `${m.slice(0, -19)}.attention.out`;
    if (m.endsWith('.attention.norm_q')) return `${m.slice(0, -17)}.attention.q_norm`;
    if (m.endsWith('.attention.norm_k')) return `${m.slice(0, -17)}.attention.k_norm`;
    return m;
  }
  if (m === 'x_embedder') return 'all_x_embedder.2-1';
  if (m.startsWith('final_layer.')) return `all_final_layer.2-1.${m.slice(12)}`;
  if (m.endsWith('.attention.out')) return `${m.slice(0, -14)}.attention.to_out.0`;
  if (m.endsWith('.attention.q_norm')) return `${m.slice(0, -17)}.attention.norm_q`;
  if (m.endsWith('.attention.k_norm')) return `${m.slice(0, -17)}.attention.norm_k`;
  return m;
}

function stripMingLoraPrefix(moduleName) {
  for (const prefix of MING_LORA_PREFIXES) {
    if (moduleName.startsWith(prefix)) return moduleName.slice(prefix.length);
  }
  return moduleName;
}

/** Mirror `gufo/src/models/ming_image_02/lora.cpp` `ResolveTargets`. */
function resolveMingTargetShapes(moduleName, isBias, shapes, comfyTransformer) {
  const canon = canonicalMingModule(moduleName, comfyTransformer);
  const ext = isBias ? '.bias' : '.weight';
  if (!comfyTransformer && !isBias && canon.endsWith('.attention.qkv')) {
    const attn = canon.slice(0, -4);
    const q = shapes.get(`${attn}.to_q.weight`);
    const k = shapes.get(`${attn}.to_k.weight`);
    const v = shapes.get(`${attn}.to_v.weight`);
    if (q?.length === 2 && k?.length === 2 && v?.length === 2) {
      return { fusedQkv: true, targets: [q, k, v] };
    }
    return { fusedQkv: true, targets: [] };
  }
  const bs = shapes.get(`${canon}${ext}`);
  return { fusedQkv: false, targets: bs ? [bs] : [] };
}

/**
 * Inspect a Ming LoRA `.safetensors` header without loading tensor data.
 * Mirrors `gufo/src/models/ming_image_02/lora.cpp` module remapping (including
 * ComfyUI <-> Diffusers names and fused `.attention.qkv` splits), dtype checks,
 * and unsupported LyCORIS / text-encoder checks.
 */
export function inspectMingLoraHeader(filePath, { modelDir = null } = {}) {
  let sizeBytes = 0;
  try { sizeBytes = fs.statSync(filePath).size; } catch {}
  const { header, error } = readSafetensorsHeader(filePath);
  if (!header) {
    return {
      sizeBytes,
      format: 'unknown',
      ranks: [],
      tensorCount: 0,
      baseModel: '',
      compatibility: null,
      warnings: [],
      error
    };
  }
  const meta = header.__metadata__ && typeof header.__metadata__ === 'object' ? header.__metadata__ : {};
  const keys = Object.keys(header).filter((k) => k !== '__metadata__');
  const formats = new Set();
  const ranks = new Set();
  const warnings = [];
  const badDtypes = new Set();
  let hasTextEncoder = false;
  let hasUnsupportedLycoris = false;
  let hasFusedQkv = false;
  let matched = 0;
  let mismatched = 0;
  let missing = 0;
  const shapes = modelDir ? getMingTransformerShapes(modelDir) : null;
  const comfyTransformer = shapes ? shapes.has('layers.0.attention.qkv.weight') : false;

  const check2dOrQkv = (resolved, outDim, inDim) => {
    if (!resolved.targets.length) {
      missing++;
      return;
    }
    if (resolved.fusedQkv) {
      hasFusedQkv = true;
      const totalRows = resolved.targets.reduce((acc, sh) => acc + sh[0], 0);
      const badIn = resolved.targets.some((sh) => sh[1] !== inDim);
      if (badIn || totalRows !== outDim) mismatched++;
      else matched++;
      return;
    }
    const bs = resolved.targets[0];
    if (bs.length !== 2 || bs[0] !== outDim || bs[1] !== inDim) mismatched++;
    else matched++;
  };

  for (const k of keys) {
    const tMeta = header[k];
    if (tMeta?.dtype && !MING_SUPPORTED_LORA_DTYPES.has(tMeta.dtype)) {
      badDtypes.add(tMeta.dtype);
    }
    if (MING_TEXT_ENCODER_MARKERS.some((m) => k.includes(m))) hasTextEncoder = true;
    if (MING_UNSUPPORTED_LYCORIS_MARKERS.some((m) => k.includes(m))) hasUnsupportedLycoris = true;

    const ls = Array.isArray(tMeta?.shape) ? tMeta.shape : null;
    if (k.endsWith('.lora_A.weight') || k.endsWith('.lora_A.default.weight')) {
      formats.add('lora_A/B');
      if (ls?.length) ranks.add(String(ls[0]));
      if (shapes && ls?.length === 2) {
        const suffix = k.endsWith('.lora_A.default.weight') ? '.lora_A.default.weight' : '.lora_A.weight';
        const mod = stripMingLoraPrefix(k.slice(0, -suffix.length));
        const upKey = `${k.slice(0, -suffix.length)}${suffix.replace('lora_A', 'lora_B')}`;
        const upShape = Array.isArray(header[upKey]?.shape) ? header[upKey].shape : null;
        const resolved = resolveMingTargetShapes(mod, false, shapes, comfyTransformer);
        if (upShape?.length === 2 && upShape[1] === ls[0]) {
          check2dOrQkv(resolved, upShape[0], ls[1]);
        } else {
          mismatched++;
        }
      }
    } else if (k.endsWith('.lora_B.weight') || k.endsWith('.lora_B.default.weight')) {
      formats.add('lora_A/B');
    } else if (k.endsWith('.lora_down.weight')) {
      formats.add('lora_down/up');
      if (ls?.length) ranks.add(String(ls[0]));
      if (shapes && ls?.length === 2) {
        const mod = stripMingLoraPrefix(k.slice(0, -'.lora_down.weight'.length));
        const upKey = `${k.slice(0, -'.lora_down.weight'.length)}.lora_up.weight`;
        const upShape = Array.isArray(header[upKey]?.shape) ? header[upKey].shape : null;
        const resolved = resolveMingTargetShapes(mod, false, shapes, comfyTransformer);
        if (upShape?.length === 2 && upShape[1] === ls[0]) {
          check2dOrQkv(resolved, upShape[0], ls[1]);
        } else {
          mismatched++;
        }
      }
    } else if (k.endsWith('.lora_up.weight')) {
      formats.add('lora_down/up');
    } else if (k.endsWith('.lokr_w1')) {
      formats.add('lokr');
      const w2k = `${k.slice(0, -'.lokr_w1'.length)}.lokr_w2`;
      const w2 = Array.isArray(header[w2k]?.shape) ? header[w2k].shape : null;
      if (ls?.length >= 2) ranks.add(`w1=${ls.join('x')}`);
      if (shapes && ls?.length === 2 && w2?.length === 2) {
        const mod = stripMingLoraPrefix(k.slice(0, -'.lokr_w1'.length));
        const resolved = resolveMingTargetShapes(mod, false, shapes, comfyTransformer);
        if (resolved.fusedQkv) {
          warnings.push('Fused qkv LoKr target detected; gufo AddKronKernel currently omits first_row offset for split LoKr.');
        }
        check2dOrQkv(resolved, ls[0] * w2[0], ls[1] * w2[1]);
      }
    } else if (k.endsWith('.diff')) {
      formats.add('diff');
      if (shapes && ls) {
        const mod = stripMingLoraPrefix(k.slice(0, -'.diff'.length));
        const resolved = resolveMingTargetShapes(mod, false, shapes, comfyTransformer);
        if (!resolved.targets.length) {
          missing++;
        } else if (ls.length === 1 && !resolved.fusedQkv) {
          const bs = resolved.targets[0];
          if (bs.length !== 1 || bs[0] !== ls[0]) mismatched++;
          else matched++;
        } else if (ls.length === 2) {
          check2dOrQkv(resolved, ls[0], ls[1]);
        } else {
          mismatched++;
        }
      }
    } else if (k.endsWith('.diff_b')) {
      formats.add('diff_b');
      if (shapes && ls) {
        const mod = stripMingLoraPrefix(k.slice(0, -'.diff_b'.length));
        const resolved = resolveMingTargetShapes(mod, true, shapes, comfyTransformer);
        if (!resolved.targets.length) {
          missing++;
        } else {
          const bs = resolved.targets[0];
          if (ls.length !== 1 || bs.length !== 1 || bs[0] !== ls[0]) mismatched++;
          else matched++;
        }
      }
    } else if (k.endsWith('.attention.qkv.lora_up.weight') || k.endsWith('.attention.qkv.lora_A.weight')) {
      hasFusedQkv = true;
    }
    if (!comfyTransformer && k.includes('.attention.qkv.')) hasFusedQkv = true;
  }

  if (badDtypes.size) {
    warnings.push(`Unsupported dtype(s) for gufo ming-image-02: ${[...badDtypes].join(', ')} (accepted: BF16, F16, F32).`);
  }
  if (hasTextEncoder) {
    warnings.push('Contains text-encoder adapter keys, which gufo ming-image-02 rejects.');
  }
  if (hasUnsupportedLycoris) {
    warnings.push('Contains unsupported LyCORIS factor keys (hada_/oft_/boft/factored lokr), which gufo ming-image-02 rejects.');
  }
  if (hasFusedQkv) formats.add('qkv');

  return {
    sizeBytes,
    format: formats.size ? [...formats].sort().join('+') : 'unknown',
    ranks: [...ranks].sort(),
    tensorCount: keys.length,
    baseModel: typeof meta.ss_base_model_version === 'string' ? meta.ss_base_model_version : '',
    compatibility: shapes ? { matched, mismatched, missing } : null,
    warnings,
    error: null
  };
}

/** Recursively discover `*.safetensors` LoRAs in the resolved Ming-Image-0.2-Design LoRA directory. */
export function discoverMingImageLoras(dir = resolveMingImageConfig().loraDir, { inspect = true } = {}) {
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
        const info = inspect ? inspectMingLoraHeader(full) : null;
        found.push({
          name,
          path: full,
          ...(info ? {
            sizeBytes: info.sizeBytes,
            format: info.format,
            ranks: info.ranks,
            tensorCount: info.tensorCount,
            baseModel: info.baseModel,
            warnings: info.warnings,
            headerError: info.error
          } : {})
        });
      }
    }
  };
  walk(dir);
  return found;
}

/**
 * Normalise the `loras` argument for Ming-Image-0.2-Design: supports discovered
 * LoRA names (from `list_loras`) or `.safetensors` file paths.
 * Accepts `["name_or_path", ...]`, `[{ name?, path?, scale? }]`, or a single entry.
 * Returns `[{ name, path, scale }]`.
 */
export function resolveMingLoraSpecs(raw) {
  let list = [];
  if (Array.isArray(raw)) list = raw;
  else if (raw !== undefined && raw !== null && cleanOptionalString(raw) !== '') list = [raw];
  if (!list.length) return [];
  if (list.length > 16) {
    throw new PolicyError('Invalid "loras". Accepted: array of 0..16 LoRA entries ([] for none).');
  }

  const catalog = discoverMingImageLoras(resolveMingImageConfig().loraDir, { inspect: false });
  const byName = new Map(catalog.map((l) => [l.name.toLowerCase(), l]));
  const specs = list.map((entry) => {
    let rawPath = '';
    let rawName = '';
    let scale = 1;
    if (typeof entry === 'string') {
      rawPath = cleanOptionalString(entry);
    } else if (entry && typeof entry === 'object') {
      rawPath = cleanOptionalString(entry.path || entry.lora || '');
      rawName = cleanOptionalString(entry.name || '');
      const parsedScale = cleanOptionalNumber(entry.scale);
      if (parsedScale !== null) {
        scale = parsedScale;
        if (!Number.isFinite(scale) || Math.abs(scale) > 10) {
          throw new PolicyError('Invalid LoRA scale. Accepted: number with magnitude at most 10 (-10..10, default 1).');
        }
      }
    } else {
      throw new PolicyError('Invalid LoRA entry. Accepted: object { name?, path?, scale? } or LoRA name/path string (use list_loras to see installed LoRAs).');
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
      if (!p) {
        throw new PolicyError('Invalid LoRA entry. Accepted: object { name?, path?, scale? } or LoRA name/path string (use list_loras to see installed LoRAs).');
      }
      // LoRA files live outside the chat folder, so resolve relative paths
      // against the chat file root without the restricted-mode sandbox.
      abs = path.isAbsolute(p) ? p : path.resolve(fileRoot(), p);
      if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
        throw new PolicyError(`LoRA file not found: "${p}". Accepted: LoRA name from list_loras or existing .safetensors file path.`);
      }
      if (!/\.safetensors$/i.test(abs)) {
        throw new PolicyError(`Invalid LoRA file "${p}". Accepted: .safetensors file path or name from list_loras.`);
      }
      name = sanitizeLoraName(abs);
      if (!name) {
        throw new PolicyError(`LoRA file "${p}" has no usable name. Accepted: filename containing [A-Za-z0-9._-].`);
      }
    }
    return { name, path: abs, scale };
  });

  const seen = new Set();
  return specs.filter((s) => (seen.has(s.name) ? false : (seen.add(s.name), true)));
}

/**
 * Build CLI args for `gufo serve image` with Ming-Image-0.2-Design.
 * Intentionally omits `--teacache`, which gufo rejects on the `ming-image-02`
 * provider. Emits `--lora <name>=<path>` when LoRA adapters are requested.
 */
export function buildMingImageServerArgs({ modelDir, port, maxRequestBytes = MING_MAX_REQUEST_BYTES, loraArgs = [] }) {
  const args = [
    'serve', 'image',
    '--host', '127.0.0.1',
    '--port', String(port),
    '--max-request-bytes', String(maxRequestBytes),
    '--model', modelDir,
    '--served-model-name', 'Ming-Image-0.2-Design',
    '--no-webui'
  ];
  for (const entry of loraArgs) args.push('--lora', entry);
  return args;
}

function sniffImageMime(buf, fallback = 'image/png') {
  if (!buf || buf.length < 12) return fallback;
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') {
    return 'image/webp';
  }
  return fallback;
}

function fileToDataUrl(absPath) {
  const buf = fs.readFileSync(absPath);
  const ext = path.extname(absPath).toLowerCase();
  const extMime = ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' : ext === '.webp' ? 'image/webp' : 'image/png';
  const mime = sniffImageMime(buf, extMime);
  return `data:${mime};base64,${buf.toString('base64')}`;
}

/** Accept either a non-empty string or a plain JSON object (for Figma-style layout prompts). */
export function normalizeMingPrompt(rawPrompt) {
  let prompt;
  if (typeof rawPrompt === 'string') {
    prompt = rawPrompt.trim();
  } else if (rawPrompt && typeof rawPrompt === 'object' && !Array.isArray(rawPrompt)) {
    if (!Object.keys(rawPrompt).length) {
      throw new PolicyError('Invalid "prompt". Accepted: non-empty string or non-empty JSON object (max 64 KiB UTF-8).');
    }
    prompt = JSON.stringify(rawPrompt);
  } else {
    throw new PolicyError('Invalid "prompt". Accepted: non-empty string (natural-language or JSON) or plain JSON object (max 64 KiB UTF-8).');
  }
  if (!prompt) {
    throw new PolicyError('Invalid "prompt". Accepted: non-empty string (natural-language or JSON) or plain JSON object (max 64 KiB UTF-8).');
  }
  const bytes = Buffer.byteLength(prompt, 'utf8');
  if (bytes > MAX_MING_PROMPT_BYTES) {
    throw new PolicyError(`Invalid "prompt" (${bytes} bytes). Accepted: UTF-8 string/JSON up to ${MAX_MING_PROMPT_BYTES} bytes (64 KiB).`);
  }
  return prompt;
}

/** Validate and normalize request fields for Ming-Image-0.2-Design `/v1/images/generations`. */
export function commonMingArgs(args, fallbackSize = DEFAULT_MING_IMAGE_SIZE) {
  const prompt = normalizeMingPrompt(args.prompt);
  const out = { prompt };

  const size = cleanOptionalString(args.size);
  const ratio = cleanOptionalString(args.ratio);
  if (size && size.toLowerCase() === 'auto') {
    out.size = 'auto';
  } else if (size) {
    const norm = size.replace(/\s/g, '');
    const m = /^(\d+)x(\d+)$/i.exec(norm);
    if (!m) {
      throw new PolicyError(
        `Invalid size "${size}". Accepted: "auto", "WIDTHxHEIGHT" (width & height multiples of 32 in 32..4096, <=4MP; default "${DEFAULT_MING_IMAGE_SIZE}"), or null.`
      );
    }
    const w = Number(m[1]);
    const h = Number(m[2]);
    if (w < 32 || h < 32 || w > 4096 || h > 4096 || w % 32 !== 0 || h % 32 !== 0 || w * h > MAX_MING_IMAGE_PIXELS) {
      throw new PolicyError(
        `Invalid size "${size}" (${w}x${h}). Accepted: "auto", "WIDTHxHEIGHT" with width & height multiples of 32 in 32..4096 and <=4MP (${MAX_MING_IMAGE_PIXELS} px; default "${DEFAULT_MING_IMAGE_SIZE}"), or null.`
      );
    }
    out.size = `${w}x${h}`;
  } else if (ratio) {
    const key = ratio.replace(/\s/g, '');
    if (MING_IMAGE_RATIO_SIZES[key]) out.size = MING_IMAGE_RATIO_SIZES[key];
    else {
      throw new PolicyError(
        `Invalid ratio "${ratio}". Accepted: ${IMAGE_RATIOS.map((r) => `"${r}"`).join(' | ')}, or null.`
      );
    }
  } else {
    out.size = fallbackSize || DEFAULT_MING_IMAGE_SIZE;
  }

  const neg = cleanOptionalString(args.negative_prompt);
  if (neg) {
    const negBytes = Buffer.byteLength(neg, 'utf8');
    if (negBytes > MAX_MING_PROMPT_BYTES) {
      throw new PolicyError(`Invalid "negative_prompt" (${negBytes} bytes). Accepted: UTF-8 string up to ${MAX_MING_PROMPT_BYTES} bytes (64 KiB).`);
    }
    out.negative_prompt = neg;
  }

  const g = cleanOptionalNumber(args.guidance_scale);
  if (g !== null) {
    if (!Number.isFinite(g) || g < 0 || g > 100) {
      throw new PolicyError(`Invalid "guidance_scale" (${JSON.stringify(args.guidance_scale)}). Accepted: number from 0 to 100 (default 1 = unguided).`);
    }
    out.guidance_scale = g;
  }

  const strength = cleanOptionalNumber(args.strength);
  if (strength !== null) {
    if (!Number.isFinite(strength) || strength < 0.01 || strength > 1) {
      throw new PolicyError(`Invalid "strength" (${JSON.stringify(args.strength)}). Accepted: number from 0.01 to 1 (default 1 = text-to-image; <1 = img2img).`);
    }
    out.strength = strength;
  }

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
      throw new PolicyError(`Invalid "steps" (${JSON.stringify(args.steps)}). Accepted: integer from 2 to 100, or null (checkpoint default ${DEFAULT_MING_IMAGE_STEPS}).`);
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

  const loras = resolveMingLoraSpecs(args.loras);
  if (loras.length) out.loras = loras.map((l) => ({ name: l.name, scale: l.scale }));

  return out;
}

/** Resolve `--lora name=path` CLI args from a request's `loras` parameter. */
export function extractMingLoraArgs(args) {
  return resolveMingLoraSpecs(args?.loras).map((l) => `${l.name}=${l.path}`);
}

async function startMingImageServer(loraArgs = [], timeoutMs = MING_READY_TIMEOUT_MS, reporter = null) {
  const { gufoExe, modelDir } = resolveMingImageConfig();
  if (!gufoExe || !fs.existsSync(gufoExe)) {
    throw new PolicyError(
      `gufo image server not found at "${gufoExe || '(unset)'}" ` +
      `(set RISRIGPT_MING_IMAGE_EXE or Ming-Image-0.2-Design script in Settings).`
    );
  }
  if (!isMingImageModelDir(modelDir)) {
    throw new PolicyError(
      `Ming-Image-0.2-Design model not found or incomplete at "${modelDir || '(unset)'}" ` +
      `(expected transformer/config.json with DiffusionTransformer dim=3840 & n_layers=30 or config.json bailingmm_moe_v2_lite, plus vae/config.json and mllm/tokenizer.json; ` +
      `set RISRIGPT_MING_IMAGE_MODEL_DIR or Ming-Image-0.2-Design script in Settings).`
    );
  }
  const port = await freePort();
  const args = buildMingImageServerArgs({ modelDir, port, loraArgs });
  reporter?.progress({ phase: 'starting', progress: 5, status: 'Starting Ming-Image-0.2-Design server…' });
  reporter?.log(`[ming-image] Spawning ${path.basename(gufoExe)} on port ${port}…`);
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
      throw new Error(`gufo Ming-Image-0.2-Design server exited (code ${child.exitCode}). ${stderrTail.slice(-800)}`);
    }
    try {
      const res = await fetch(`http://127.0.0.1:${port}/ready`);
      if (res.ok) {
        reporter?.progress({ phase: 'ready', progress: 15, status: 'Ming-Image-0.2-Design server ready' });
        reporter?.log('[ming-image] Server ready.');
        return { child, port };
      }
    } catch { /* not ready yet */ }
    try {
      await abortableSleep(1500, reporter?.signal);
    } catch (e) {
      await killChild(child);
      throw e;
    }
  }
  await killChild(child);
  throw new Error(`gufo Ming-Image-0.2-Design server did not become ready within ${Math.round(timeoutMs / 1000)}s. ${stderrTail.slice(-800)}`);
}

const MING_PROMPT_RULES =
  'Prompt tips (Ming-Image-0.2-Design): excels at posters, UI/web mockups, e-commerce hero visuals, spatial renders, infographics, typography, and native RGBA transparent assets. ' +
  'Supports either detailed natural-language design briefs (keep copy verbatim in quotes and forbid invented text) or Figma-style structured JSON layout prompts (string or JSON object, max 64 KiB UTF-8). ' +
  'Pass aspect ratio/size as parameters. Multi-image reference edits and TeaCache are not supported by gufo on Ming-Image-0.2-Design; use `image` + `strength < 1` for RGBA VAE img2img. ' +
  'Use `list_loras` / `load_lora` to inspect/validate LoRAs in C:\\AI\\gufo-image-models-ming-02\\lora and pass them via `loras`.';

/**
 * Run 1..20 Ming-Image-0.2-Design generation/img2img jobs in a single GPU session.
 */
export async function runMingImageBatchItems(items, { toolName = 'ming_image__generate_images_batch', defaultSize = DEFAULT_MING_IMAGE_SIZE } = {}) {
  if (!Array.isArray(items) || !items.length) throw new PolicyError('"items" must be a non-empty array.');
  if (items.length > 20) throw new PolicyError('At most 20 items are supported per Ming-Image-0.2-Design batch.');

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

  // Validate all items before stopping the LLM server and collect unique LoRAs.
  const allLoraMap = new Map();
  for (let i = 0; i < items.length; i++) {
    const item = items[i] || {};
    const body = commonMingArgs(item, defaultSize);
    for (const entry of extractMingLoraArgs(item)) {
      const [name] = entry.split('=');
      if (!allLoraMap.has(name)) allLoraMap.set(name, entry);
    }
    if (i === 0 && item.use_prev_output) {
      throw new PolicyError('use_prev_output cannot be used on the first item.');
    }
    if (body.strength !== undefined && body.strength < 1 && !cleanOptionalString(item.image) && !item.use_prev_output) {
      throw new PolicyError(`items[${i}]: "strength" below 1 requires "image" or "use_prev_output": true.`);
    }
  }
  const allLoraArgs = [...allLoraMap.values()];

  const batchStamp = stamp();
  const reporter = await createProgressReporter(toolName);
  const prevOutputs = [];
  const allSaved = [];

  try {
    return await withGpuExclusive(async () => {
      const { child, port } = await startMingImageServer(allLoraArgs, MING_READY_TIMEOUT_MS, reporter);
      try {
        for (let i = 0; i < items.length; i++) {
          if (reporter.signal?.aborted) throw makeAbortError();
          const item = items[i] || {};
          const body = commonMingArgs(item, defaultSize);
          const rawStart = cleanOptionalString(item.image);
          let resolvedStartImg = rawStart ? resolveRef(rawStart, prevOutputs) : '';
          if (item.use_prev_output) {
            if (i === 0 || !prevOutputs.length) {
              throw new PolicyError('use_prev_output cannot be used on the first item.');
            }
            if (!resolvedStartImg) resolvedStartImg = prevOutputs[prevOutputs.length - 1];
          }
          if (resolvedStartImg) {
            body.image = fileToDataUrl(resolvePath(resolvedStartImg, { mustExist: true }));
          } else if (body.strength !== undefined && body.strength < 1) {
            throw new PolicyError(`items[${i}]: "strength" below 1 requires a start "image".`);
          }

          const basePct = Math.round(15 + (i / items.length) * 80);
          reporter.progress({
            phase: 'generating',
            progress: basePct,
            step: i + 1,
            total: items.length,
            status: `Item ${i + 1}/${items.length}…`
          });
          reporter.log(`[ming-image-batch] Running item ${i + 1}/${items.length}…`);

          const out = await postJson(
            port,
            '/v1/images/generations',
            { ...body, response_format: 'b64_json' },
            reporter.signal
          );

          const baseName = cleanOptionalString(item.path) || `ai_images/ming-batch-${batchStamp}-${i + 1}.png`;
          const rel = baseName.endsWith('.png') ? baseName : `${baseName}.png`;
          const saved = saveImages(rel, out.data || []);
          if (!saved.length) throw new Error(`Batch item ${i + 1} returned no image data.`);
          prevOutputs.push(saved[0].rel);
          allSaved.push(...saved);
          reporter.log(`[ming-image-batch] Item ${i + 1}/${items.length} saved -> ${saved.map((s) => s.rel).join(', ')}`);
        }

        reporter.progress({ phase: 'done', progress: 100, step: items.length, total: items.length, status: 'Completed' });
        const lines = allSaved.map((s, idx) => `${idx + 1}. ${s.rel} (${Math.round(s.bytes / 1024)} KB)`);
        const summary = `Generated ${allSaved.length} image(s) with Ming-Image-0.2-Design across ${items.length} batch item(s) in one gufo session:\n` +
          lines.join('\n') +
          '\nThe Ming-Image-0.2-Design server was stopped and the LLM server was restarted.';
        return { saved: allSaved, prevOutputs, summary };
      } finally {
        await killChild(child);
      }
    }, { onLog: (line) => reporter.log(line), signal: reporter.signal });
  } finally {
    reporter.flush();
  }
}

const MING_LORA_SCHEMA = {
  type: 'array',
  items: {
    type: 'object',
    properties: {
      name: { type: 'string', description: 'Installed LoRA name from list_loras.' },
      path: { type: 'string', description: 'Path to a .safetensors LoRA adapter file (absolute or relative to the chat folder).' },
      scale: { type: 'number', description: 'LoRA strength (|scale|<=10, default 1).' }
    }
  },
  description: 'LoRA adapters (max 16; pass [] for none). Each entry is { name?, path?, scale? } or a LoRA name/path string from list_loras.'
};

export const mingImageTools = [
  {
    name: 'list_loras',
    readOnly: true,
    description:
      'List installed Ming-Image-0.2-Design LoRA adapters available in C:\\AI\\gufo-image-models-ming-02\\lora ' +
      '(override with RISRIGPT_MING_IMAGE_LORA_DIR), including file size, detected adapter format (lora_A/B, lokr, lora_down/up, diff), rank, and base model metadata.',
    inputSchema: { type: 'object', properties: {}, required: [] },
    async handler() {
      const { loraDir } = resolveMingImageConfig();
      const loras = discoverMingImageLoras(loraDir, { inspect: true });
      if (!loras.length) {
        return `No .safetensors LoRAs found in "${loraDir}".`;
      }
      const lines = loras.map((l) => {
        const mb = l.sizeBytes ? `${(l.sizeBytes / (1024 * 1024)).toFixed(1)} MB` : '? MB';
        const rankStr = l.ranks?.length ? ` · rank ${l.ranks.join(',')}` : '';
        const baseStr = l.baseModel ? ` · base ${l.baseModel}` : '';
        const warnStr = l.warnings?.length ? ` · warning: ${l.warnings.join('; ')}` : '';
        const errStr = l.headerError ? ` · header error: ${l.headerError}` : '';
        return `- ${l.name} (${mb} · ${l.format}${rankStr}${baseStr}${warnStr}${errStr})\n  ${l.path}`;
      });
      return `Available Ming-Image-0.2-Design LoRAs (${loras.length}) in "${loraDir}":\n` +
        lines.join('\n') +
        `\n\n${MING_LORA_RUNTIME_NOTE}`;
    }
  },

  {
    name: 'load_lora',
    readOnly: true,
    description:
      'Validate, inspect, and prepare a Ming-Image-0.2-Design LoRA adapter by name (from list_loras) or .safetensors file path ' +
      '(checks file existence, safetensors header, format, rank, and tensor shape compatibility against the Ming transformer index, and returns the exact { name, path, scale } entry to pass in generate_image / generate_images_batch `loras`). ' +
      'ALL parameters (including defaults) must be explicitly supplied on every call. ' +
      MING_LORA_RUNTIME_NOTE,
    inputSchema: {
      type: 'object',
      properties: {
        lora: {
          type: 'string',
          description: 'LoRA adapter name from list_loras or path to an existing .safetensors file.'
        },
        scale: {
          type: 'number',
          description: 'LoRA strength (-10..10, default 1).'
        }
      },
      required: requiredParamNames(MING_LOAD_LORA_PARAM_SPECS)
    },
    async handler(args) {
      assertRequiredImageParams('load_lora', args, MING_LOAD_LORA_PARAM_SPECS);
      const rawLora = cleanOptionalString(args.lora);
      if (!rawLora) {
        throw new PolicyError('Invalid "lora". Accepted: non-empty LoRA adapter name from list_loras or existing .safetensors file path.');
      }
      const parsedScale = cleanOptionalNumber(args.scale);
      if (parsedScale === null || !Number.isFinite(parsedScale) || Math.abs(parsedScale) > 10) {
        throw new PolicyError(`Invalid "scale" (${JSON.stringify(args.scale)}). Accepted: number with magnitude at most 10 (-10..10, default 1).`);
      }
      const [spec] = resolveMingLoraSpecs([{ name: rawLora, path: rawLora, scale: parsedScale }]);
      const { modelDir } = resolveMingImageConfig();
      const info = inspectMingLoraHeader(spec.path, { modelDir });
      if (info.error) {
        throw new PolicyError(`Invalid LoRA safetensors file "${spec.path}": ${info.error}`);
      }
      const compatOk = !info.compatibility || (info.compatibility.matched > 0 && info.compatibility.mismatched === 0 && info.compatibility.missing === 0);
      const gufoSupported = info.warnings.length === 0 && compatOk;
      return JSON.stringify({
        ready_for_request: gufoSupported,
        gufo_runtime_supported: gufoSupported,
        gufo_note: MING_LORA_RUNTIME_NOTE,
        lora: { name: spec.name, scale: spec.scale },
        cli_arg: `--lora ${spec.name}=${spec.path}`,
        file: spec.path,
        size_mb: Number((info.sizeBytes / (1024 * 1024)).toFixed(1)),
        format: info.format,
        ranks: info.ranks,
        tensor_count: info.tensorCount,
        base_model: info.baseModel || null,
        transformer_compatibility: info.compatibility,
        warnings: info.warnings,
        usage: 'Pass `lora` inside the `loras` array of ming_image__generate_image or ming_image__generate_images_batch (gufo ming-image-02 is one-shot per call and merges LoRAs at generation time).'
      }, null, 2);
    }
  },

  {
    name: 'generate_image',
    destructive: true,
    description:
      'Generate visual-design images (posters, UI/web mockups, e-commerce heroes, spatial renders, infographics, typography, and native RGBA transparent cutouts) ' +
      'with Ming-Image-0.2-Design via gufo POST /v1/images/generations. ' +
      'Supports text-to-image and RGBA VAE img2img (pass `image` + `strength < 1.0`). ' +
      MING_PROMPT_RULES + ' ' +
      'ALL parameters (including defaults) must be explicitly supplied on every call; omitting any parameter returns an error listing accepted values and defaults. ' +
      `Defaults: size "${DEFAULT_MING_IMAGE_SIZE}" (exact 4 MP limit; use "1024x1024" for faster square drafts), steps ${DEFAULT_MING_IMAGE_STEPS}, guidance_scale 1, strength 1, n 1, background "auto". ` +
      'Closes the LLM server to free VRAM, saves PNG(s) into the chat folder, and restarts the LLM server.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: {
          type: ['string', 'object'],
          description: 'Natural-language design brief, Figma-style structured JSON string, or plain JSON object (max 64 KiB UTF-8).'
        },
        image: {
          type: ['string', 'null'],
          description: 'Start image path (PNG/JPEG/WebP) for img2img when strength < 1.0, or null / "" for none.'
        },
        ratio: {
          type: ['string', 'null'],
          enum: [...IMAGE_RATIOS, null],
          description: 'Aspect ratio shortcut (ignored if `size` is set), or null. All ratios stay <= 4 MP.'
        },
        size: {
          type: ['string', 'null'],
          description: `Pixel size "WIDTHxHEIGHT" (sides multiples of 32, max 4096, max 4MP), "auto" (1024x1024 or start image rounded to 32), or null (uses ratio or default "${DEFAULT_MING_IMAGE_SIZE}"). Default: "${DEFAULT_MING_IMAGE_SIZE}".`
        },
        guidance_scale: {
          type: 'number',
          description: 'CFG scale (0-100, default 1 = unguided; >1 enables CFG).'
        },
        strength: {
          type: 'number',
          description: 'img2img strength (0.01-1, default 1). Below 1 encodes `image` via RGBA VAE and denoises the schedule tail.'
        },
        loras: MING_LORA_SCHEMA,
        negative_prompt: {
          type: ['string', 'null'],
          description: 'What to avoid (max 64 KiB UTF-8; active when guidance_scale > 1), or "" / null for none.'
        },
        seed: {
          type: ['number', 'null'],
          description: 'Non-negative integer RNG seed for reproducibility, or null for random.'
        },
        steps: {
          type: ['number', 'null'],
          description: `Sampling steps (2-100), or null for checkpoint default (${DEFAULT_MING_IMAGE_STEPS}). Default: ${DEFAULT_MING_IMAGE_STEPS}.`
        },
        n: {
          type: 'number',
          description: 'Number of images to generate (1-10, default 1).'
        },
        background: {
          type: 'string',
          enum: IMAGE_BACKGROUNDS,
          description: 'Background mode: "auto" (default, preserves native RGBA alpha), "transparent" (preserves native RGBA alpha), or "opaque" (composites over white).'
        },
        path: {
          type: ['string', 'null'],
          description: 'Output PNG path relative to the chat folder, or null / "" for default ai_images/ming-image-<timestamp>.png.'
        }
      },
      required: requiredParamNames(MING_GENERATE_IMAGE_PARAM_SPECS)
    },
    async handler(args) {
      assertRequiredImageParams('generate_image', args, MING_GENERATE_IMAGE_PARAM_SPECS);
      const body = commonMingArgs(args);
      const loraArgs = extractMingLoraArgs(args);
      const startImg = cleanOptionalString(args.image);
      if (startImg) {
        body.image = fileToDataUrl(resolvePath(startImg, { mustExist: true }));
      } else if (body.strength !== undefined && body.strength < 1) {
        const attached = await conversationImageBuffer();
        if (!attached) {
          throw new PolicyError('Invalid "strength" (< 1) without "image". Accepted: provide an existing "image" path, attach an image to this chat, or set "strength": 1.');
        }
        const mime = sniffImageMime(attached, 'image/png');
        body.image = `data:${mime};base64,${attached.toString('base64')}`;
      }
      const baseName = cleanOptionalString(args.path) || `ai_images/ming-image-${stamp()}.png`;
      const rel = baseName.endsWith('.png') ? baseName : `${baseName}.png`;
      const reporter = await createProgressReporter('ming_image__generate_image');
      try {
        return await withGpuExclusive(async () => {
          const { child, port } = await startMingImageServer(loraArgs, MING_READY_TIMEOUT_MS, reporter);
          try {
            reporter.progress({ phase: 'generating', progress: 20, status: 'Generating design image…' });
            reporter.log('[ming-image] Submitting POST /v1/images/generations…');
            const out = await postJson(port, '/v1/images/generations', { ...body, response_format: 'b64_json' }, reporter.signal);
            reporter.progress({ phase: 'saving', progress: 95, status: 'Saving PNG…' });
            const saved = saveImages(rel, out.data || []);
            const lines = saved.map((s) => `${s.rel} (${Math.round(s.bytes / 1024)} KB)`);
            reporter.progress({ phase: 'done', progress: 100, status: 'Completed' });
            reporter.log(`[ming-image] Saved ${lines.join(', ')}`);
            return `Generated ${saved.length} image(s) with Ming-Image-0.2-Design:\n` + lines.join('\n') +
              '\nThe Ming-Image-0.2-Design server was stopped after the call. The PNG is visible to you and saved in the chat folder.';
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
    name: 'generate_images_batch',
    destructive: true,
    description:
      'Generate multiple visual-design images (1-20) with Ming-Image-0.2-Design in a single GPU session without restarting gufo or the LLM server between items. ' +
      'Each item can have its own natural-language or Figma-style JSON prompt and parameters, and can chain previous outputs via `use_prev_output: true` or placeholders "$PREV" / "@prev" (or "$ITEM_0", "$ITEM_1", ...) inside `image` with `strength < 1.0`. ' +
      'ALL parameters (including defaults) must be explicitly supplied on the top-level call and on every batch item; omitting any parameter returns an error listing accepted values and defaults. ' +
      MING_PROMPT_RULES,
    inputSchema: {
      type: 'object',
      properties: {
        items: {
          type: 'array',
          minItems: 1,
          maxItems: 20,
          description: 'Ordered list of Ming-Image-0.2-Design generation/img2img jobs to run sequentially on one gufo server instance.',
          items: {
            type: 'object',
            properties: {
              prompt: {
                type: ['string', 'object'],
                description: 'Natural-language design brief, Figma-style JSON string, or plain JSON object (max 64 KiB UTF-8).'
              },
              use_prev_output: {
                type: 'boolean',
                description: 'If true (for item index > 0), automatically passes the previous item output PNG as the start image.'
              },
              image: {
                type: ['string', 'null'],
                description: 'Start image path for img2img when strength < 1.0 (supports "$PREV" or "$ITEM_N"), or null / "" for none.'
              },
              ratio: {
                type: ['string', 'null'],
                enum: [...IMAGE_RATIOS, null],
                description: 'Aspect ratio shortcut (ignored if `size` is set), or null. All ratios stay <= 4 MP.'
              },
              size: {
                type: ['string', 'null'],
                description: `Pixel size "WIDTHxHEIGHT", "auto", or null (uses ratio or default "${DEFAULT_MING_IMAGE_SIZE}"). Default: "${DEFAULT_MING_IMAGE_SIZE}".`
              },
              guidance_scale: { type: 'number', description: 'CFG scale (0-100, default 1 = unguided).' },
              strength: { type: 'number', description: 'img2img strength (0.01-1, default 1).' },
              loras: MING_LORA_SCHEMA,
              negative_prompt: { type: ['string', 'null'], description: 'Negative prompt (max 64 KiB UTF-8; active when guidance_scale > 1), or "" / null for none.' },
              seed: { type: ['number', 'null'], description: 'Non-negative integer RNG seed, or null for random.' },
              steps: { type: ['number', 'null'], description: `Sampling steps (2-100), or null for checkpoint default (${DEFAULT_MING_IMAGE_STEPS}). Default: ${DEFAULT_MING_IMAGE_STEPS}.` },
              n: { type: 'number', description: 'Images per item (1-10, default 1).' },
              background: { type: 'string', enum: IMAGE_BACKGROUNDS, description: 'Background mode: "auto" | "transparent" | "opaque".' },
              path: { type: ['string', 'null'], description: 'Output path, or null / "" for default ai_images/ming-batch-<timestamp>-<i>.png.' }
            },
            required: requiredParamNames(MING_GENERATE_IMAGE_BATCH_ITEM_PARAM_SPECS)
          }
        }
      },
      required: requiredParamNames(MING_GENERATE_IMAGES_BATCH_PARAM_SPECS)
    },
    async handler(args) {
      assertRequiredImageBatchItems(
        'generate_images_batch',
        args,
        MING_GENERATE_IMAGE_BATCH_ITEM_PARAM_SPECS,
        MING_GENERATE_IMAGES_BATCH_PARAM_SPECS
      );
      const res = await runMingImageBatchItems(args.items, {
        toolName: 'ming_image__generate_images_batch',
        defaultSize: DEFAULT_MING_IMAGE_SIZE
      });
      return res.summary;
    }
  }
];
