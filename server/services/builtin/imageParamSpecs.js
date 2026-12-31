/**
 * Strict parameter specifications & validation for all `qwen_image` MCP tool calls.
 *
 * Every `qwen_image` MCP tool call must explicitly supply ALL parameters —
 * including parameters that have default values. Omitting any parameter throws
 * a `PolicyError` naming every missing parameter along with its accepted values
 * and default value so the caller/model can immediately fix and re-call the tool.
 */
import { PolicyError } from './policy.js';
import { cleanOptionalString } from './videoParamSpecs.js';

export { cleanOptionalString };

/** Default output resolution for Qwen-Image-2.1 generation and editing. */
export const DEFAULT_IMAGE_SIZE = '1280x800';

/** Accepted aspect ratio shortcuts for Qwen-Image-2.1. */
export const IMAGE_RATIOS = ['1:1', '4:3', '3:2', '16:9', '3:4', '2:3', '9:16'];

/** Accepted background modes for Qwen-Image-2.1. */
export const IMAGE_BACKGROUNDS = ['auto', 'opaque', 'transparent'];

/** Accepted resampling filters for `scale_image`. */
export const IMAGE_RESAMPLE_MODES = ['lanczos', 'bicubic', 'bilinear', 'nearest'];

/**
 * Normalize an optional numeric parameter: returns `null` for null, undefined,
 * empty strings, or literal sentinel strings ("null", "none", "undefined", "n/a", "nil").
 * Otherwise returns `Number(v)` (which may be `NaN` for invalid input so callers can reject it).
 */
export function cleanOptionalNumber(v) {
  if (v === null || v === undefined || v === '') return null;
  if (typeof v === 'string') {
    const cleaned = cleanOptionalString(v);
    if (!cleaned) return null;
    return Number(cleaned);
  }
  return Number(v);
}

function formatDefault(spec) {
  if (spec.hasDefault === false) return '(required, no default)';
  if (spec.defaultText !== undefined) return spec.defaultText;
  return JSON.stringify(spec.defaultValue);
}

/**
 * Validate that every parameter in `specs` was explicitly provided on `args`
 * (using own property check and `!== undefined`; `null`, `""`, `false`, `0`,
 * and `[]` count as explicitly provided).
 */
export function assertRequiredImageParams(toolName, args, specs) {
  const obj = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
  const missing = [];
  for (const spec of specs) {
    const supplied = Object.prototype.hasOwnProperty.call(obj, spec.name) && obj[spec.name] !== undefined;
    if (!supplied) missing.push(spec);
  }
  if (!missing.length) return;

  const lines = missing.map((spec) =>
    `- ${spec.name}: accepted: ${spec.accepted} | default: ${formatDefault(spec)}`
  );

  throw new PolicyError(
    `Tool "${toolName}" requires all parameters to be explicitly supplied (including default parameters). ` +
    `Missing ${missing.length} parameter(s):\n${lines.join('\n')}\n` +
    `Re-call "${toolName}" with every missing parameter explicitly set.`
  );
}

/**
 * Validate `items` and every item inside `generate_images_batch` so every item
 * explicitly supplies all parameters (including defaults).
 */
export function assertRequiredImageBatchItems(toolName, args, itemSpecs, topSpecs = GENERATE_IMAGES_BATCH_PARAM_SPECS) {
  assertRequiredImageParams(toolName, args, topSpecs);
  const items = args.items;
  if (!Array.isArray(items) || items.length < 1 || items.length > 20) {
    throw new PolicyError(
      `Invalid "items" for "${toolName}". Accepted: non-empty array of 1..20 image job objects (each item must explicitly supply all item parameters).`
    );
  }
  const problems = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const obj = item && typeof item === 'object' && !Array.isArray(item) ? item : null;
    if (!obj) {
      problems.push(`items[${i}]: expected an object with all required parameters:\n` +
        itemSpecs.map((spec) => `  - ${spec.name}: accepted: ${spec.accepted} | default: ${formatDefault(spec)}`).join('\n'));
      continue;
    }
    const missing = [];
    for (const spec of itemSpecs) {
      const supplied = Object.prototype.hasOwnProperty.call(obj, spec.name) && obj[spec.name] !== undefined;
      if (!supplied) missing.push(spec);
    }
    if (missing.length) {
      problems.push(
        `items[${i}] is missing ${missing.length} parameter(s):\n` +
        missing.map((spec) => `  - ${spec.name}: accepted: ${spec.accepted} | default: ${formatDefault(spec)}`).join('\n')
      );
    }
  }
  if (!problems.length) return;

  throw new PolicyError(
    `Tool "${toolName}" requires every batch item to explicitly supply all parameters (including default parameters).\n` +
    `${problems.join('\n')}\n` +
    `Re-call "${toolName}" with every missing parameter explicitly set on each item.`
  );
}

/** Return the canonical `inputSchema.required` key list for a parameter spec array. */
export function requiredParamNames(specs) {
  return specs.map((s) => s.name);
}

/** Build a complete default argument object from a spec array, merged with `overrides`. */
export function buildDefaultImageParams(specs, overrides = {}) {
  const out = {};
  for (const spec of specs) {
    if (spec.hasDefault === false) continue;
    if (Object.prototype.hasOwnProperty.call(overrides, spec.name) && overrides[spec.name] !== undefined) {
      continue;
    }
    const v = spec.defaultValue;
    out[spec.name] = v && typeof v === 'object' ? JSON.parse(JSON.stringify(v)) : v;
  }
  return { ...out, ...overrides };
}

// ── qwen_image: generate_image ──────────────────────────────────────────────

export const GENERATE_IMAGE_PARAM_SPECS = [
  {
    name: 'prompt',
    hasDefault: false,
    accepted: 'non-empty string (natural-language description; front-load subject; quote in-image text verbatim)'
  },
  {
    name: 'image',
    defaultValue: null,
    accepted: 'string start image path (PNG/JPEG/WebP for img2img when strength < 1), or null / "" for none'
  },
  {
    name: 'ratio',
    defaultValue: null,
    accepted: '"1:1" | "4:3" | "3:2" | "16:9" | "3:4" | "2:3" | "9:16", or null (ignored when size is set)'
  },
  {
    name: 'size',
    defaultValue: DEFAULT_IMAGE_SIZE,
    accepted: `string "WIDTHxHEIGHT" (width & height multiples of 32 in 32..4096, <=4MP, e.g. "${DEFAULT_IMAGE_SIZE}"), "auto", or null (uses ratio or default "${DEFAULT_IMAGE_SIZE}")`
  },
  {
    name: 'guidance_scale',
    defaultValue: 1,
    accepted: 'number 0..100 (1 = unguided; >1 enables CFG, 2.5-5 recommended)'
  },
  {
    name: 'strength',
    defaultValue: 1,
    accepted: 'number 0.01..1 (1 = text-to-image; <1 runs img2img from image)'
  },
  {
    name: 'loras',
    defaultValue: [],
    accepted: 'array of 0..16 { name?, path?, scale? } objects or LoRA name/path strings from list_loras (|scale| <= 10, default 1; [] for none)'
  },
  {
    name: 'negative_prompt',
    defaultValue: '',
    accepted: 'string (empty "" or null for none; active when guidance_scale > 1)'
  },
  {
    name: 'seed',
    defaultValue: null,
    accepted: 'non-negative integer (>= 0), or null (random seed)'
  },
  {
    name: 'steps',
    defaultValue: null,
    accepted: 'integer 2..100, or null (checkpoint default: 40 standard, 8 Turbo)'
  },
  {
    name: 'n',
    defaultValue: 1,
    accepted: 'integer 1..10'
  },
  {
    name: 'background',
    defaultValue: 'auto',
    accepted: '"auto" | "opaque" | "transparent"'
  },
  {
    name: 'enable_teacache',
    defaultValue: false,
    accepted: 'boolean (true | false)'
  },
  {
    name: 'path',
    defaultValue: null,
    accepted: 'string relative PNG path, or null / "" (auto ai_images/generated-image-<timestamp>.png)'
  }
];

// ── qwen_image: edit_image ──────────────────────────────────────────────────

export const EDIT_IMAGE_PARAM_SPECS = [
  {
    name: 'prompt',
    hasDefault: false,
    accepted: 'non-empty string (short imperative edit instruction + preserve clause; use <image1>/<image2> for 2+ images)'
  },
  {
    name: 'images',
    defaultValue: [],
    accepted: 'array of 0..10 input image path strings, or null / [] (uses latest attached chat image)'
  },
  {
    name: 'strength',
    defaultValue: 1,
    accepted: 'number 0.01..1 (1 = full edit; <1 uses first image as img2img start canvas)'
  },
  {
    name: 'ratio',
    defaultValue: null,
    accepted: '"1:1" | "4:3" | "3:2" | "16:9" | "3:4" | "2:3" | "9:16", or null (ignored when size is set)'
  },
  {
    name: 'size',
    defaultValue: DEFAULT_IMAGE_SIZE,
    accepted: `string "WIDTHxHEIGHT" (width & height multiples of 32 in 32..4096, <=4MP, e.g. "${DEFAULT_IMAGE_SIZE}"), "auto", or null (uses ratio or default "${DEFAULT_IMAGE_SIZE}")`
  },
  {
    name: 'guidance_scale',
    defaultValue: 1,
    accepted: 'number 0..100 (1 = unguided; >1 enables CFG, 2.5-5 recommended)'
  },
  {
    name: 'loras',
    defaultValue: [],
    accepted: 'array of 0..16 { name?, path?, scale? } objects or LoRA name/path strings from list_loras (|scale| <= 10, default 1; [] for none)'
  },
  {
    name: 'negative_prompt',
    defaultValue: '',
    accepted: 'string (empty "" or null for none; active when guidance_scale > 1)'
  },
  {
    name: 'seed',
    defaultValue: null,
    accepted: 'non-negative integer (>= 0), or null (random seed)'
  },
  {
    name: 'steps',
    defaultValue: null,
    accepted: 'integer 2..100, or null (checkpoint default: 40 standard, 8 Turbo)'
  },
  {
    name: 'background',
    defaultValue: 'auto',
    accepted: '"auto" | "opaque" | "transparent"'
  },
  {
    name: 'enable_teacache',
    defaultValue: false,
    accepted: 'boolean (true | false)'
  },
  {
    name: 'path',
    defaultValue: null,
    accepted: 'string relative PNG path, or null / "" (auto ai_images/edited-image-<timestamp>.png)'
  }
];

// ── qwen_image: scale_image ─────────────────────────────────────────────────

export const SCALE_IMAGE_PARAM_SPECS = [
  {
    name: 'image',
    hasDefault: false,
    accepted: 'non-empty string path to source image (relative to chat folder or absolute)'
  },
  {
    name: 'scale',
    defaultValue: 0.5,
    accepted: 'number > 0 and <= 4 (e.g. 0.5 = 50% downscale), or null (when width/height/max_side is set)'
  },
  {
    name: 'width',
    defaultValue: null,
    accepted: 'integer 1..16384, or null'
  },
  {
    name: 'height',
    defaultValue: null,
    accepted: 'integer 1..16384, or null'
  },
  {
    name: 'max_side',
    defaultValue: null,
    accepted: 'integer 1..16384, or null'
  },
  {
    name: 'resample',
    defaultValue: 'lanczos',
    accepted: '"lanczos" | "bicubic" | "bilinear" | "nearest"'
  },
  {
    name: 'path',
    defaultValue: null,
    accepted: 'string relative output image path, or null / "" (auto .tmp/<name>-scaled-<timestamp>.png)'
  }
];

// ── qwen_image: crop_image ──────────────────────────────────────────────────

export const CROP_IMAGE_PARAM_SPECS = [
  {
    name: 'image',
    hasDefault: false,
    accepted: 'non-empty string path to source image (relative to chat folder or absolute)'
  },
  {
    name: 'x',
    defaultValue: null,
    accepted: 'finite number (with y, width, height), or null'
  },
  {
    name: 'y',
    defaultValue: null,
    accepted: 'finite number (with x, width, height), or null'
  },
  {
    name: 'width',
    defaultValue: null,
    accepted: 'finite number (with x, y, height), or null'
  },
  {
    name: 'height',
    defaultValue: null,
    accepted: 'finite number (with x, y, width), or null'
  },
  {
    name: 'left',
    defaultValue: null,
    accepted: 'finite number (with top, right, bottom), or null'
  },
  {
    name: 'top',
    defaultValue: null,
    accepted: 'finite number (with left, right, bottom), or null'
  },
  {
    name: 'right',
    defaultValue: null,
    accepted: 'finite number (with left, top, bottom), or null'
  },
  {
    name: 'bottom',
    defaultValue: null,
    accepted: 'finite number (with left, top, right), or null'
  },
  {
    name: 'normalized',
    defaultValue: false,
    accepted: 'boolean (true = 0..1 fractions | false = pixel coordinates)'
  },
  {
    name: 'path',
    defaultValue: null,
    accepted: 'string relative output image path, or null / "" (auto .tmp/<name>-cropped-<timestamp>.png)'
  }
];

// ── qwen_image: detect_faces ────────────────────────────────────────────────

export const DETECT_FACES_PARAM_SPECS = [
  {
    name: 'image',
    hasDefault: false,
    accepted: 'non-empty string path to image to scan for faces'
  },
  {
    name: 'min_size',
    defaultValue: 30,
    accepted: 'integer 10..2048'
  },
  {
    name: 'scale_factor',
    defaultValue: 1.1,
    accepted: 'number 1.02..2.0'
  },
  {
    name: 'min_neighbors',
    defaultValue: 5,
    accepted: 'integer 1..20'
  },
  {
    name: 'padding',
    defaultValue: 0.15,
    accepted: 'number 0..1.0'
  },
  {
    name: 'draw_boxes',
    defaultValue: false,
    accepted: 'boolean (true | false)'
  },
  {
    name: 'annotate_path',
    defaultValue: null,
    accepted: 'string relative output image path when draw_boxes=true, or null / "" (auto .tmp/<name>-faces-<timestamp>.png)'
  },
  {
    name: 'crop_faces',
    defaultValue: false,
    accepted: 'boolean (true | false)'
  }
];

// ── qwen_image: generate_images_batch ───────────────────────────────────────

export const GENERATE_IMAGES_BATCH_PARAM_SPECS = [
  {
    name: 'items',
    hasDefault: false,
    accepted: 'non-empty array of 1..20 image job objects (each item must explicitly supply all item parameters)'
  },
  {
    name: 'enable_teacache',
    defaultValue: false,
    accepted: 'boolean (true | false)'
  }
];

export const GENERATE_IMAGE_BATCH_ITEM_PARAM_SPECS = [
  {
    name: 'prompt',
    hasDefault: false,
    accepted: 'non-empty string (natural-language description; front-load subject)'
  },
  {
    name: 'use_prev_output',
    defaultValue: false,
    accepted: 'boolean (true | false; true only allowed for item index > 0)'
  },
  {
    name: 'image',
    defaultValue: null,
    accepted: 'string start image path for img2img (supports "$PREV" or "$ITEM_N"), or null / "" for none'
  },
  {
    name: 'images',
    defaultValue: [],
    accepted: 'array of 0..10 reference image path strings (each supports "$PREV" or "$ITEM_N"), or null / [] for none'
  },
  {
    name: 'ratio',
    defaultValue: null,
    accepted: '"1:1" | "4:3" | "3:2" | "16:9" | "3:4" | "2:3" | "9:16", or null (ignored when size is set)'
  },
  {
    name: 'size',
    defaultValue: DEFAULT_IMAGE_SIZE,
    accepted: `string "WIDTHxHEIGHT" (width & height multiples of 32 in 32..4096, <=4MP, e.g. "${DEFAULT_IMAGE_SIZE}"), "auto", or null (uses ratio or default "${DEFAULT_IMAGE_SIZE}")`
  },
  {
    name: 'guidance_scale',
    defaultValue: 1,
    accepted: 'number 0..100 (1 = unguided; >1 enables CFG, 2.5-5 recommended)'
  },
  {
    name: 'strength',
    defaultValue: 1,
    accepted: 'number 0.01..1 (1 = text-to-image/full edit; <1 runs img2img)'
  },
  {
    name: 'loras',
    defaultValue: [],
    accepted: 'array of 0..16 { name?, path?, scale? } objects or LoRA name/path strings from list_loras (|scale| <= 10, default 1; [] for none)'
  },
  {
    name: 'negative_prompt',
    defaultValue: '',
    accepted: 'string (empty "" or null for none; active when guidance_scale > 1)'
  },
  {
    name: 'seed',
    defaultValue: null,
    accepted: 'non-negative integer (>= 0), or null (random seed)'
  },
  {
    name: 'steps',
    defaultValue: null,
    accepted: 'integer 2..100, or null (checkpoint default: 40 standard, 8 Turbo)'
  },
  {
    name: 'n',
    defaultValue: 1,
    accepted: 'integer 1..10'
  },
  {
    name: 'background',
    defaultValue: 'auto',
    accepted: '"auto" | "opaque" | "transparent"'
  },
  {
    name: 'path',
    defaultValue: null,
    accepted: 'string relative PNG path, or null / "" (auto ai_images/batch-image-<timestamp>-<i>.png)'
  }
];
