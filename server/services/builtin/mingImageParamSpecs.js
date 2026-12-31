/**
 * Strict parameter specifications & validation for all `ming_image` MCP tool calls
 * (Ming-Image-0.2-Design via `gufo serve image`).
 *
 * Every `ming_image` MCP tool call must explicitly supply ALL parameters —
 * including parameters that have default values. Omitting any parameter throws
 * a `PolicyError` naming every missing parameter along with its accepted values
 * and default value so the caller/model can immediately fix and re-call the tool.
 */
import {
  IMAGE_RATIOS,
  IMAGE_BACKGROUNDS,
  cleanOptionalString,
  cleanOptionalNumber,
  assertRequiredImageParams,
  assertRequiredImageBatchItems,
  requiredParamNames,
  buildDefaultImageParams
} from './imageParamSpecs.js';

export {
  IMAGE_RATIOS,
  IMAGE_BACKGROUNDS,
  cleanOptionalString,
  cleanOptionalNumber,
  assertRequiredImageParams,
  assertRequiredImageBatchItems,
  requiredParamNames,
  buildDefaultImageParams
};

/** Recommended default output resolution for Ming-Image-0.2-Design (exact 4 MP limit). */
export const DEFAULT_MING_IMAGE_SIZE = '2048x2048';

/** Recommended default sampling steps for Ming-Image-0.2-Design. */
export const DEFAULT_MING_IMAGE_STEPS = 12;

/** Maximum prompt / negative_prompt length in UTF-8 bytes enforced by gufo. */
export const MAX_MING_PROMPT_BYTES = 64 * 1024;

/** Maximum pixel count enforced by gufo (4 MP = 2048x2048). */
export const MAX_MING_IMAGE_PIXELS = 4 * 1024 * 1024;

/**
 * Pixel sizes per aspect ratio, all verified multiples of 32, <= 4096 per side,
 * and <= 4,194,304 px (4 MP) so gufo's Ming-Image-0.2-Design validator accepts every entry.
 */
export const MING_IMAGE_RATIO_SIZES = {
  '1:1': '2048x2048',
  '4:3': '2304x1728',
  '3:2': '2496x1664',
  '16:9': '2560x1440',
  '3:4': '1728x2304',
  '2:3': '1664x2496',
  '9:16': '1440x2560'
};

// ── ming_image: load_lora ───────────────────────────────────────────────────

export const MING_LOAD_LORA_PARAM_SPECS = [
  {
    name: 'lora',
    hasDefault: false,
    accepted: 'non-empty LoRA adapter name from list_loras or path to an existing .safetensors file'
  },
  {
    name: 'scale',
    defaultValue: 1,
    accepted: 'number with magnitude at most 10 (-10..10; default 1)'
  }
];

// ── ming_image: generate_image ──────────────────────────────────────────────

export const MING_GENERATE_IMAGE_PARAM_SPECS = [
  {
    name: 'prompt',
    hasDefault: false,
    accepted: 'non-empty string (natural-language design brief or Figma-style JSON string) or plain JSON object (max 64 KiB UTF-8)'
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
    defaultValue: DEFAULT_MING_IMAGE_SIZE,
    accepted: `string "WIDTHxHEIGHT" (width & height multiples of 32 in 32..4096, <=4MP, e.g. "${DEFAULT_MING_IMAGE_SIZE}" or "1024x1024"), "auto", or null (uses ratio or default "${DEFAULT_MING_IMAGE_SIZE}")`
  },
  {
    name: 'guidance_scale',
    defaultValue: 1,
    accepted: 'number 0..100 (1 = unguided default; >1 enables CFG)'
  },
  {
    name: 'strength',
    defaultValue: 1,
    accepted: 'number 0.01..1 (1 = text-to-image; <1 runs RGBA VAE img2img from image)'
  },
  {
    name: 'loras',
    defaultValue: [],
    accepted: 'array of 0..16 { name?, path?, scale? } objects or LoRA name/path strings from list_loras (|scale| <= 10, default 1; [] for none)'
  },
  {
    name: 'negative_prompt',
    defaultValue: '',
    accepted: 'string (empty "" or null for none; max 64 KiB UTF-8; active when guidance_scale > 1)'
  },
  {
    name: 'seed',
    defaultValue: null,
    accepted: 'non-negative integer (>= 0), or null (random seed)'
  },
  {
    name: 'steps',
    defaultValue: DEFAULT_MING_IMAGE_STEPS,
    accepted: `integer 2..100, or null (uses checkpoint default ${DEFAULT_MING_IMAGE_STEPS})`
  },
  {
    name: 'n',
    defaultValue: 1,
    accepted: 'integer 1..10'
  },
  {
    name: 'background',
    defaultValue: 'auto',
    accepted: '"auto" | "opaque" | "transparent" ("auto" & "transparent" preserve native RGBA alpha; "opaque" composites over white)'
  },
  {
    name: 'path',
    defaultValue: null,
    accepted: 'string relative PNG path, or null / "" (auto ai_images/ming-image-<timestamp>.png)'
  }
];

// ── ming_image: generate_images_batch ───────────────────────────────────────

export const MING_GENERATE_IMAGES_BATCH_PARAM_SPECS = [
  {
    name: 'items',
    hasDefault: false,
    accepted: 'non-empty array of 1..20 image job objects (each item must explicitly supply all item parameters)'
  }
];

export const MING_GENERATE_IMAGE_BATCH_ITEM_PARAM_SPECS = [
  {
    name: 'prompt',
    hasDefault: false,
    accepted: 'non-empty string (natural-language design brief or Figma-style JSON string) or plain JSON object (max 64 KiB UTF-8)'
  },
  {
    name: 'use_prev_output',
    defaultValue: false,
    accepted: 'boolean (true | false; true only allowed for item index > 0; chains previous output as img2img start image)'
  },
  {
    name: 'image',
    defaultValue: null,
    accepted: 'string start image path for img2img when strength < 1 (supports "$PREV" or "$ITEM_N"), or null / "" for none'
  },
  {
    name: 'ratio',
    defaultValue: null,
    accepted: '"1:1" | "4:3" | "3:2" | "16:9" | "3:4" | "2:3" | "9:16", or null (ignored when size is set)'
  },
  {
    name: 'size',
    defaultValue: DEFAULT_MING_IMAGE_SIZE,
    accepted: `string "WIDTHxHEIGHT" (width & height multiples of 32 in 32..4096, <=4MP, e.g. "${DEFAULT_MING_IMAGE_SIZE}" or "1024x1024"), "auto", or null (uses ratio or default "${DEFAULT_MING_IMAGE_SIZE}")`
  },
  {
    name: 'guidance_scale',
    defaultValue: 1,
    accepted: 'number 0..100 (1 = unguided default; >1 enables CFG)'
  },
  {
    name: 'strength',
    defaultValue: 1,
    accepted: 'number 0.01..1 (1 = text-to-image; <1 runs RGBA VAE img2img from image)'
  },
  {
    name: 'loras',
    defaultValue: [],
    accepted: 'array of 0..16 { name?, path?, scale? } objects or LoRA name/path strings from list_loras (|scale| <= 10, default 1; [] for none)'
  },
  {
    name: 'negative_prompt',
    defaultValue: '',
    accepted: 'string (empty "" or null for none; max 64 KiB UTF-8; active when guidance_scale > 1)'
  },
  {
    name: 'seed',
    defaultValue: null,
    accepted: 'non-negative integer (>= 0), or null (random seed)'
  },
  {
    name: 'steps',
    defaultValue: DEFAULT_MING_IMAGE_STEPS,
    accepted: `integer 2..100, or null (uses checkpoint default ${DEFAULT_MING_IMAGE_STEPS})`
  },
  {
    name: 'n',
    defaultValue: 1,
    accepted: 'integer 1..10'
  },
  {
    name: 'background',
    defaultValue: 'auto',
    accepted: '"auto" | "opaque" | "transparent" ("auto" & "transparent" preserve native RGBA alpha; "opaque" composites over white)'
  },
  {
    name: 'path',
    defaultValue: null,
    accepted: 'string relative PNG path, or null / "" (auto ai_images/ming-batch-<timestamp>-<i>.png)'
  }
];
