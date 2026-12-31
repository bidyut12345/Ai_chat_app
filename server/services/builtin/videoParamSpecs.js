/**
 * Strict parameter specifications & validation for all video generation tool calls.
 *
 * Every video generation tool call must explicitly supply ALL parameters —
 * including parameters that have default values. Omitting any parameter throws
 * a `PolicyError` naming every missing parameter along with its accepted values
 * and default value so the caller/model can immediately fix and re-call the tool.
 */
import { PolicyError } from './policy.js';

const NULLISH_SENTINELS = new Set(['null', 'none', 'undefined', 'n/a', 'nil']);

/**
 * Normalize an optional string/path parameter: returns "" for null, undefined,
 * empty whitespace, or literal sentinel strings ("null", "none", "undefined", "n/a", "nil").
 */
export function cleanOptionalString(v) {
  if (v === null || v === undefined) return '';
  const s = typeof v === 'string' ? v.trim() : String(v).trim();
  if (!s) return '';
  return NULLISH_SENTINELS.has(s.toLowerCase()) ? '' : s;
}

/**
 * Normalize an optional path/index value (string path, numeric batch index, or
 * null/empty/sentinel string like "null" or "none").
 */
export function cleanOptionalRefValue(v) {
  if (v === null || v === undefined) return '';
  if (typeof v === 'number') return v;
  return cleanOptionalString(v);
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
export function assertRequiredVideoParams(toolName, args, specs) {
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

/** Return the canonical `inputSchema.required` key list for a parameter spec array. */
export function requiredParamNames(specs) {
  return specs.map((s) => s.name);
}

/** Build a complete default argument object from a spec array, merged with `overrides`. */
export function buildDefaultVideoParams(specs, overrides = {}) {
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

// ── minimax_video: generate_video & edit_video ──────────────────────────────

export const GENERATE_VIDEO_PARAM_SPECS = [
  {
    name: 'prompt',
    hasDefault: false,
    accepted: 'non-empty string (MiniMax H3 Ref2VA 6-section prompt: subject_definitions, summary, retention_analysis, detailed_description, overall_soundscape, non_diegetic_music)'
  },
  {
    name: 'negative_prompt',
    defaultValue: '',
    accepted: 'string (empty "" or null for none; active when cfg_scale > 1.0)'
  },
  {
    name: 'size',
    defaultValue: '512x512',
    accepted: 'string "WIDTHxHEIGHT" (multiples of 32 in 32..4096, e.g. "512x512", "1344x768", "416x768", "320x576", "480x864", "768x1344")'
  },
  {
    name: 'seconds',
    defaultValue: 5,
    accepted: 'number: 1, or 5 to 60.417'
  },
  {
    name: 'steps',
    defaultValue: 35,
    accepted: 'integer 3..1001, or null (use 8 when turbo=true)'
  },
  {
    name: 'cfg_scale',
    defaultValue: 1.0,
    accepted: 'number 1.0..20.0 (1.0 disables CFG; 2.5-3.5 reduces artifacts)'
  },
  {
    name: 'seed',
    defaultValue: 42,
    accepted: 'non-negative integer (>= 0)'
  },
  {
    name: 'decode_audio',
    defaultValue: true,
    accepted: 'boolean (true | false)'
  },
  {
    name: 'loras',
    defaultValue: [],
    accepted: 'array of { name?, path?, scale? } or LoRA name/path strings (0..16 entries; [] for none)'
  },
  {
    name: 'reference_images',
    defaultValue: [],
    accepted: 'array of image/video file path strings (0..8 entries; [] for none)'
  },
  {
    name: 'pose_continuation_image',
    defaultValue: null,
    accepted: 'string image/video path, or null / "" for none'
  },
  {
    name: 'first_frame',
    defaultValue: null,
    accepted: 'string image/video path, or null / "" for none'
  },
  {
    name: 'first_frame_from_last_video',
    defaultValue: false,
    accepted: 'boolean (true | false)'
  },
  {
    name: 'last_frame',
    defaultValue: null,
    accepted: 'string image/video path, or null / "" for none'
  },
  {
    name: 'last_frame_from_last_video',
    defaultValue: false,
    accepted: 'boolean (true | false)'
  },
  {
    name: 'variant',
    defaultValue: 'original',
    accepted: '"original" | "s3"'
  },
  {
    name: 'lock_resolution',
    defaultValue: false,
    accepted: 'boolean (true | false)'
  },
  {
    name: 'active_blocks',
    defaultValue: null,
    accepted: 'integer 3..50, or null (all blocks / model default)'
  },
  {
    name: 'reuse_interval',
    defaultValue: 1,
    accepted: 'integer 1..32 (1 disables reuse), or null'
  },
  {
    name: 'vae_fp32',
    defaultValue: false,
    accepted: 'boolean (true | false)'
  },
  {
    name: 'ref_token_upscale',
    defaultValue: false,
    accepted: 'boolean (true | false)'
  },
  {
    name: 'ref_min_long_edge',
    defaultValue: 768,
    accepted: 'integer 256..2048'
  },
  {
    name: 'ref_max_vision_tokens',
    defaultValue: 4096,
    accepted: 'integer 256..16384'
  },
  {
    name: 'enable_teacache',
    defaultValue: true,
    accepted: 'boolean (true | false)'
  },
  {
    name: 'dense_attention',
    defaultValue: false,
    accepted: 'boolean (true | false)'
  },
  {
    name: 'turbo',
    defaultValue: false,
    accepted: 'boolean (true | false)'
  },
  {
    name: 'hf_detail_boost',
    defaultValue: 0.18,
    accepted: 'number 0.0..2.0'
  },
  {
    name: 'hf_detail_start_ratio',
    defaultValue: 0.7,
    accepted: 'number 0.0..1.0'
  },
  {
    name: 'face_refine',
    defaultValue: false,
    accepted: 'boolean (true | false)'
  },
  {
    name: 'face_refine_denoise',
    defaultValue: 0.45,
    accepted: 'number 0.05..0.95'
  },
  {
    name: 'face_refine_steps',
    defaultValue: 6,
    accepted: 'integer 2..32'
  },
  {
    name: 'face_refine_size',
    defaultValue: 384,
    accepted: 'integer 128..1024'
  },
  {
    name: 'path',
    defaultValue: null,
    accepted: 'string relative MP4 path, or null / "" (auto ai_videos/generated-video-<timestamp>.mp4)'
  }
];

export const EDIT_VIDEO_PARAM_SPECS = [
  {
    name: 'video',
    hasDefault: false,
    accepted: 'non-empty string path to source video (MP4/WebM/MOV)'
  },
  ...GENERATE_VIDEO_PARAM_SPECS.map((s) =>
    s.name === 'path'
      ? { ...s, accepted: 'string relative MP4 path, or null / "" (auto ai_videos/edited-video-<timestamp>.mp4)' }
      : s
  )
];

// ── minimax_video: upscale_video ────────────────────────────────────────────

export const UPSCALE_VIDEO_PARAM_SPECS = [
  {
    name: 'video',
    hasDefault: false,
    accepted: 'non-empty string path to source video'
  },
  {
    name: 'model',
    defaultValue: '3b',
    accepted: '"3b" | "7b"'
  },
  {
    name: 'scale',
    defaultValue: 2,
    accepted: '2 | 4'
  },
  {
    name: 'target_height',
    defaultValue: null,
    accepted: 'positive integer pixels, or null (use scale factor)'
  },
  {
    name: 'steps',
    defaultValue: null,
    accepted: 'integer 1..50, or null (model default)'
  },
  {
    name: 'seed',
    defaultValue: null,
    accepted: 'non-negative integer, or null (default RNG seed)'
  },
  {
    name: 'path',
    defaultValue: null,
    accepted: 'string relative MP4 path, or null / "" (auto <video>-upscaled-<scale>x.mp4)'
  }
];

// ── minimax_video: batch video generation ───────────────────────────────────

export const ADD_VIDEO_BATCH_PARAM_SPECS = [
  {
    name: 'id',
    defaultValue: null,
    accepted: 'string clip label (e.g. "clip_1"), or null / ""'
  },
  {
    name: 'prompt',
    hasDefault: false,
    accepted: 'non-empty string (MiniMax H3 Ref2VA 6-section prompt)'
  },
  {
    name: 'reference_images',
    defaultValue: [],
    accepted: 'array of image/video paths or earlier batch indices (0..8 entries), or null (inherit from process_video_batch)'
  },
  {
    name: 'first_frame',
    defaultValue: null,
    accepted: 'string path, earlier batch serial index (number/string), or null / ""'
  },
  {
    name: 'first_frame_from_last_video',
    defaultValue: false,
    accepted: 'boolean (true | false)'
  },
  {
    name: 'last_frame',
    defaultValue: null,
    accepted: 'string path, earlier batch serial index (number/string), or null / ""'
  },
  {
    name: 'last_frame_from_last_video',
    defaultValue: false,
    accepted: 'boolean (true | false)'
  },
  {
    name: 'pose_continuation_image',
    defaultValue: null,
    accepted: 'string path, earlier batch serial index (number/string, e.g. 1, "#1", "$PREV_LAST_FRAME"), or null / ""'
  },
  {
    name: 'video',
    defaultValue: null,
    accepted: 'string source video path (or "$PREV_VIDEO" / "$ITEM_N_VIDEO"), or null / ""'
  },
  {
    name: 'path',
    defaultValue: null,
    accepted: 'string relative MP4 path, or null / "" (auto ai_videos/batch-video-<timestamp>-<index>.mp4)'
  },
  {
    name: 'seconds',
    defaultValue: null,
    accepted: 'number: 1, or 5..60.417, or null (inherit from process_video_batch; default 5)'
  },
  {
    name: 'size',
    defaultValue: null,
    accepted: 'string "WIDTHxHEIGHT" (multiples of 32 in 32..4096), or null (inherit from process_video_batch; default "512x512")'
  },
  {
    name: 'steps',
    defaultValue: null,
    accepted: 'integer 3..1001, or null (inherit from process_video_batch)'
  },
  {
    name: 'cfg_scale',
    defaultValue: null,
    accepted: 'number 1.0..20.0, or null (inherit from process_video_batch; default 1.0)'
  },
  {
    name: 'seed',
    defaultValue: null,
    accepted: 'non-negative integer, or null (inherit from process_video_batch)'
  },
  {
    name: 'decode_audio',
    defaultValue: true,
    accepted: 'boolean (true | false), or null (inherit)'
  },
  {
    name: 'negative_prompt',
    defaultValue: null,
    accepted: 'string, or null (inherit from process_video_batch)'
  },
  {
    name: 'loras',
    defaultValue: [],
    accepted: 'array of { name?, path?, scale? } or strings (0..16), or null (inherit)'
  },
  {
    name: 'enable_teacache',
    defaultValue: true,
    accepted: 'boolean (true | false), or null (inherit)'
  },
  {
    name: 'turbo',
    defaultValue: false,
    accepted: 'boolean (true | false)'
  },
  {
    name: 'vae_fp32',
    defaultValue: false,
    accepted: 'boolean (true | false)'
  },
  {
    name: 'ref_token_upscale',
    defaultValue: false,
    accepted: 'boolean (true | false)'
  },
  {
    name: 'dense_attention',
    defaultValue: false,
    accepted: 'boolean (true | false)'
  },
  {
    name: 'face_refine',
    defaultValue: false,
    accepted: 'boolean (true | false)'
  },
  {
    name: 'hf_detail_boost',
    defaultValue: 0.18,
    accepted: 'number 0.0..2.0, or null (inherit)'
  },
  {
    name: 'lock_resolution',
    defaultValue: false,
    accepted: 'boolean (true | false)'
  },
  {
    name: 'restore_last_frame',
    defaultValue: true,
    accepted: 'boolean (true | false)'
  },
  {
    name: 'variant',
    defaultValue: 'original',
    accepted: '"original" | "s3", or null (inherit)'
  }
];

export const INSERT_VIDEO_BATCH_PARAM_SPECS = [
  {
    name: 'index',
    hasDefault: false,
    accepted: 'positive 1-based integer (1..queue_length+1)'
  },
  ...ADD_VIDEO_BATCH_PARAM_SPECS
];

export const PROCESS_VIDEO_BATCH_PARAM_SPECS = [
  {
    name: 'upscale',
    defaultValue: false,
    accepted: 'boolean (true | false)'
  },
  {
    name: 'upscale_model',
    defaultValue: '3b',
    accepted: '"3b" | "7b"'
  },
  {
    name: 'upscale_scale',
    defaultValue: 2,
    accepted: '2 | 4'
  },
  {
    name: 'upscale_target_height',
    defaultValue: null,
    accepted: 'positive integer pixels, or null'
  },
  {
    name: 'upscale_steps',
    defaultValue: null,
    accepted: 'integer 1..50, or null'
  },
  {
    name: 'upscale_seed',
    defaultValue: null,
    accepted: 'non-negative integer, or null'
  },
  {
    name: 'merge',
    defaultValue: true,
    accepted: 'boolean (true | false)'
  },
  {
    name: 'merged_path',
    defaultValue: null,
    accepted: 'string relative MP4 path, or null / "" (auto ai_videos/merged-video-<timestamp>.mp4)'
  },
  {
    name: 'reencode',
    defaultValue: false,
    accepted: 'boolean (true | false)'
  },
  {
    name: 'crf',
    defaultValue: 18,
    accepted: 'integer 0..51'
  },
  {
    name: 'intermediate_codec',
    defaultValue: 'none',
    accepted: '"none" | "crf10" | "ffv1"'
  },
  {
    name: 'reprocess_done',
    defaultValue: false,
    accepted: 'boolean (true | false)'
  },
  {
    name: 'variant',
    defaultValue: 'original',
    accepted: '"original" | "s3"'
  },
  {
    name: 'enable_teacache',
    defaultValue: true,
    accepted: 'boolean (true | false)'
  },
  {
    name: 'vae_fp32',
    defaultValue: false,
    accepted: 'boolean (true | false)'
  },
  {
    name: 'ref_token_upscale',
    defaultValue: false,
    accepted: 'boolean (true | false)'
  },
  {
    name: 'dense_attention',
    defaultValue: false,
    accepted: 'boolean (true | false)'
  },
  {
    name: 'size',
    defaultValue: '512x512',
    accepted: 'string "WIDTHxHEIGHT" (multiples of 32 in 32..4096)'
  },
  {
    name: 'seconds',
    defaultValue: 5,
    accepted: 'number: 1, or 5..60.417'
  },
  {
    name: 'steps',
    defaultValue: 35,
    accepted: 'integer 3..1001, or null'
  },
  {
    name: 'cfg_scale',
    defaultValue: 1.0,
    accepted: 'number 1.0..20.0'
  },
  {
    name: 'negative_prompt',
    defaultValue: '',
    accepted: 'string, or null'
  },
  {
    name: 'reference_images',
    defaultValue: [],
    accepted: 'array of image/video path strings (0..8)'
  },
  {
    name: 'loras',
    defaultValue: [],
    accepted: 'array of { name?, path?, scale? } or strings (0..16)'
  },
  {
    name: 'seed',
    defaultValue: 42,
    accepted: 'non-negative integer'
  },
  {
    name: 'decode_audio',
    defaultValue: true,
    accepted: 'boolean (true | false)'
  },
  {
    name: 'face_refine',
    defaultValue: false,
    accepted: 'boolean (true | false)'
  },
  {
    name: 'hf_detail_boost',
    defaultValue: 0.18,
    accepted: 'number 0.0..2.0'
  },
  {
    name: 'lock_resolution',
    defaultValue: false,
    accepted: 'boolean (true | false)'
  },
  {
    name: 'restore_last_frame',
    defaultValue: true,
    accepted: 'boolean (true | false)'
  }
];

// ── minimax_video: long video workflow ──────────────────────────────────────

export const INIT_LONG_VIDEO_PARAM_SPECS = [
  {
    name: 'title',
    defaultValue: '',
    accepted: 'string title/label, or null / ""'
  },
  {
    name: 'size',
    defaultValue: '512x512',
    accepted: 'string "WIDTHxHEIGHT" (multiples of 32 in 32..4096)'
  },
  {
    name: 'variant',
    defaultValue: 'original',
    accepted: '"original" | "s3"'
  },
  {
    name: 'steps',
    defaultValue: 35,
    accepted: 'integer 3..1001, or null (use 8 when turbo=true)'
  },
  {
    name: 'cfg_scale',
    defaultValue: 1.0,
    accepted: 'number 1.0..20.0 (1.0 disables CFG)'
  },
  {
    name: 'seed',
    defaultValue: 42,
    accepted: 'non-negative integer'
  },
  {
    name: 'negative_prompt',
    defaultValue: '',
    accepted: 'string shared negative prompt, or null / ""'
  },
  {
    name: 'audio_continuation',
    defaultValue: true,
    accepted: 'boolean (true | false)'
  },
  {
    name: 'overlap_frames',
    defaultValue: 17,
    accepted: '0 | 17 | 34'
  },
  {
    name: 'ace_music',
    defaultValue: { enabled: false },
    accepted: 'boolean or object { enabled: boolean, caption?, lyrics?, language?, seed? }'
  },
  {
    name: 'driving_audio',
    defaultValue: null,
    accepted: 'string audio file path (WAV/MP3/FLAC/OGG/M4A), or null / "" (mutually exclusive with ace_music.enabled=true)'
  },
  {
    name: 'first_frame',
    defaultValue: null,
    accepted: 'string image path for segment 1 opening keyframe, or null / ""'
  },
  {
    name: 'last_frame',
    defaultValue: null,
    accepted: 'string image path for final segment closing keyframe, or null / ""'
  },
  {
    name: 'reference_images',
    defaultValue: [],
    accepted: 'array of image paths (0..9 combined with segments; [] for none)'
  },
  {
    name: 'reference_audios',
    defaultValue: [],
    accepted: 'array of audio paths (0..3 combined with segments; [] for none)'
  },
  {
    name: 'loras',
    defaultValue: [],
    accepted: 'array of { name?, path?, scale? } or strings (0..16; [] for none)'
  },
  {
    name: 'lock_resolution',
    defaultValue: false,
    accepted: 'boolean (true | false)'
  },
  {
    name: 'active_blocks',
    defaultValue: null,
    accepted: 'integer 3..50, or null'
  },
  {
    name: 'reuse_interval',
    defaultValue: 1,
    accepted: 'integer 1..32 (1 disables reuse), or null'
  },
  {
    name: 'enable_teacache',
    defaultValue: true,
    accepted: 'boolean (true | false)'
  },
  {
    name: 'turbo',
    defaultValue: false,
    accepted: 'boolean (true | false)'
  },
  {
    name: 'vae_fp32',
    defaultValue: false,
    accepted: 'boolean (true | false)'
  },
  {
    name: 'ref_token_upscale',
    defaultValue: false,
    accepted: 'boolean (true | false)'
  },
  {
    name: 'ref_min_long_edge',
    defaultValue: 768,
    accepted: 'integer 256..2048'
  },
  {
    name: 'ref_max_vision_tokens',
    defaultValue: 4096,
    accepted: 'integer 256..16384'
  },
  {
    name: 'dense_attention',
    defaultValue: false,
    accepted: 'boolean (true | false)'
  },
  {
    name: 'hf_detail_boost',
    defaultValue: 0.18,
    accepted: 'number 0.0..2.0'
  },
  {
    name: 'hf_detail_start_ratio',
    defaultValue: 0.7,
    accepted: 'number 0.0..1.0'
  },
  {
    name: 'pin_driven_audio_clean',
    defaultValue: false,
    accepted: 'boolean (true | false)'
  },
  {
    name: 'path',
    defaultValue: null,
    accepted: 'string relative MP4 path, or null / "" (auto ai_videos/long-video-<timestamp>.mp4)'
  },
  {
    name: 'keep_segments',
    defaultValue: false,
    accepted: 'boolean (true | false)'
  }
];

export const ADD_LONG_VIDEO_SEGMENT_PARAM_SPECS = [
  {
    name: 'index',
    defaultValue: null,
    accepted: 'positive 1-based integer (1..segment_count+1), or null (append to end)'
  },
  {
    name: 'title',
    defaultValue: '',
    accepted: 'string short label for this segment, or null / ""'
  },
  {
    name: 'prompt',
    hasDefault: false,
    accepted: 'non-empty string (MiniMax H3 Ref2VA 6-section prompt)'
  },
  {
    name: 'negative_prompt',
    defaultValue: '',
    accepted: 'string segment negative prompt override, or null / ""'
  },
  {
    name: 'seconds',
    defaultValue: 5,
    accepted: 'number: 5..14.375, or 1; total plan <= 600s'
  },
  {
    name: 'seed',
    defaultValue: null,
    accepted: 'null (recommended: auto-derives unique seed base+index per segment; never repeat the same seed across segments), or a distinct non-negative integer'
  },
  {
    name: 'cut_transition',
    defaultValue: false,
    accepted: 'boolean (false = continue from previous segment ending in latent space without adding a <Picture N> slot; true = hard scene/angle cut without carrying over the previous segment ending)'
  },
  {
    name: 'first_frame',
    defaultValue: null,
    accepted: 'string image path, or null / ""'
  },
  {
    name: 'last_frame',
    defaultValue: null,
    accepted: 'string image path, or null / ""'
  },
  {
    name: 'reference_images',
    defaultValue: [],
    accepted: 'array of image paths (combined shared + segment <= 9; [] for none)'
  },
  {
    name: 'reference_audios',
    defaultValue: [],
    accepted: 'array of audio paths (combined shared + segment <= 3; [] for none)'
  }
];

export const INSERT_LONG_VIDEO_SEGMENT_PARAM_SPECS = [
  {
    name: 'index',
    hasDefault: false,
    accepted: 'positive 1-based integer (1..segment_count+1)'
  },
  ...ADD_LONG_VIDEO_SEGMENT_PARAM_SPECS.filter((s) => s.name !== 'index')
];

export const PROCESS_LONG_VIDEO_PARAM_SPECS = [
  {
    name: 'path',
    defaultValue: null,
    accepted: 'string relative MP4 path, or null / "" (auto ai_videos/long-video-<timestamp>.mp4)'
  }
];

// ── video_agent: generate_shots & long video workflow ───────────────────────

export const VIDEO_AGENT_GENERATE_SHOTS_PARAM_SPECS = [
  {
    name: 'shot_ids',
    defaultValue: [],
    accepted: 'array of shot ID strings ([] or null for all planned shots)'
  },
  {
    name: 'only_pending',
    defaultValue: true,
    accepted: 'boolean (true | false)'
  },
  {
    name: 'upscale',
    defaultValue: false,
    accepted: 'boolean (true | false)'
  },
  {
    name: 'upscale_model',
    defaultValue: '3b',
    accepted: '"3b" | "7b"'
  },
  {
    name: 'upscale_scale',
    defaultValue: 2,
    accepted: '2 | 4'
  }
];

export const VIDEO_AGENT_INIT_LONG_VIDEO_PARAM_SPECS = [
  {
    name: 'title',
    defaultValue: '',
    accepted: 'string title, or null / "" (defaults to project title)'
  },
  {
    name: 'size',
    defaultValue: '416x768',
    accepted: 'string "WIDTHxHEIGHT" (multiples of 32 in 32..4096; project default "416x768")'
  },
  {
    name: 'variant',
    defaultValue: 'original',
    accepted: '"original" | "s3"'
  },
  {
    name: 'steps',
    defaultValue: 35,
    accepted: 'integer 3..1001, or null (project default 35)'
  },
  {
    name: 'cfg_scale',
    defaultValue: 1,
    accepted: 'number 1.0..20.0 (project default 1)'
  },
  {
    name: 'seed',
    defaultValue: 42,
    accepted: 'non-negative integer, or null'
  },
  {
    name: 'negative_prompt',
    defaultValue: '',
    accepted: 'string shared negative prompt, or null / ""'
  },
  {
    name: 'audio_continuation',
    defaultValue: true,
    accepted: 'boolean (true | false)'
  },
  {
    name: 'overlap_frames',
    defaultValue: 17,
    accepted: '0 | 17 | 34'
  },
  {
    name: 'ace_music',
    defaultValue: { enabled: false },
    accepted: 'boolean or object { enabled: boolean, caption?, lyrics?, language?, seed? }'
  },
  {
    name: 'driving_audio',
    defaultValue: null,
    accepted: 'string audio file path, or null / ""'
  },
  {
    name: 'driving_audio_asset_id',
    defaultValue: null,
    accepted: 'string project audio asset ID, or null / ""'
  },
  {
    name: 'first_frame',
    defaultValue: null,
    accepted: 'string image path, or null / ""'
  },
  {
    name: 'last_frame',
    defaultValue: null,
    accepted: 'string image path, or null / ""'
  },
  {
    name: 'character_refs',
    defaultValue: [],
    accepted: 'array of character sheet refs ([] for none)'
  },
  {
    name: 'object_refs',
    defaultValue: [],
    accepted: 'array of object sheet refs ([] for none)'
  },
  {
    name: 'location_ref',
    defaultValue: null,
    accepted: 'location sheet ref object/string, or null'
  },
  {
    name: 'reference_images',
    defaultValue: [],
    accepted: 'array of image paths (0..9 combined; [] for none)'
  },
  {
    name: 'audio_refs',
    defaultValue: [],
    accepted: 'array of project audio asset IDs ([] for none)'
  },
  {
    name: 'reference_audios',
    defaultValue: [],
    accepted: 'array of audio paths (0..3 combined; [] for none)'
  },
  {
    name: 'enable_teacache',
    defaultValue: true,
    accepted: 'boolean (true | false)'
  },
  {
    name: 'ref_token_upscale',
    defaultValue: false,
    accepted: 'boolean (true | false)'
  },
  {
    name: 'dense_attention',
    defaultValue: false,
    accepted: 'boolean (true | false)'
  },
  {
    name: 'vae_fp32',
    defaultValue: false,
    accepted: 'boolean (true | false)'
  },
  {
    name: 'turbo',
    defaultValue: false,
    accepted: 'boolean (true | false)'
  },
  {
    name: 'pin_driven_audio_clean',
    defaultValue: false,
    accepted: 'boolean (true | false)'
  },
  {
    name: 'loras',
    defaultValue: [],
    accepted: 'array of { name?, path?, scale? } or strings (0..16; [] for none)'
  },
  {
    name: 'path',
    defaultValue: null,
    accepted: 'string relative MP4 path, or null / "" (auto studio/final/<project>-long.mp4)'
  },
  {
    name: 'keep_segments',
    defaultValue: false,
    accepted: 'boolean (true | false)'
  }
];

export const VIDEO_AGENT_ADD_LONG_VIDEO_SEGMENT_PARAM_SPECS = [
  {
    name: 'index',
    defaultValue: null,
    accepted: 'positive 1-based integer (1..segment_count+1), or null (append)'
  },
  {
    name: 'title',
    defaultValue: '',
    accepted: 'string segment title, or null / ""'
  },
  {
    name: 'seconds',
    defaultValue: 8,
    accepted: 'number: 5..14.375, or 1; project default 8'
  },
  {
    name: 'prompt',
    defaultValue: '',
    accepted: 'string Ref2VA 6-section prompt, or null / "" (auto-compiled from refs + action_description/dialogue)'
  },
  {
    name: 'negative_prompt',
    defaultValue: '',
    accepted: 'string per-segment negative prompt, or null / ""'
  },
  {
    name: 'seed',
    defaultValue: null,
    accepted: 'null (recommended: auto-derives unique seed base+index per segment; never repeat the same seed across segments), or a distinct non-negative integer'
  },
  {
    name: 'cut_transition',
    defaultValue: false,
    accepted: 'boolean (false = continue from previous segment ending in latent space without adding a <Picture N> slot; true = hard scene/angle cut without carrying over the previous segment ending)'
  },
  {
    name: 'first_frame',
    defaultValue: null,
    accepted: 'string image path, or null / ""'
  },
  {
    name: 'last_frame',
    defaultValue: null,
    accepted: 'string image path, or null / ""'
  },
  {
    name: 'character_refs',
    defaultValue: [],
    accepted: 'array of character sheet refs ([] for none)'
  },
  {
    name: 'object_refs',
    defaultValue: [],
    accepted: 'array of object sheet refs ([] for none)'
  },
  {
    name: 'location_ref',
    defaultValue: null,
    accepted: 'location sheet ref object/string, or null'
  },
  {
    name: 'reference_images',
    defaultValue: [],
    accepted: 'array of image paths (combined <= 9; [] for none)'
  },
  {
    name: 'audio_refs',
    defaultValue: [],
    accepted: 'array of project audio asset IDs ([] for none)'
  },
  {
    name: 'reference_audios',
    defaultValue: [],
    accepted: 'array of audio paths (combined <= 3; [] for none)'
  },
  {
    name: 'dialogue',
    defaultValue: '',
    accepted: 'string or array of dialogue objects (validated at 3-5 words/sec; "" or [] for silent)'
  },
  {
    name: 'allow_over_budget',
    defaultValue: false,
    accepted: 'boolean (true | false)'
  },
  {
    name: 'sub_shots',
    defaultValue: [],
    accepted: 'array of sub-shot objects ([] for none)'
  },
  {
    name: 'visual_style',
    defaultValue: '',
    accepted: 'string visual style description, or null / ""'
  },
  {
    name: 'summary',
    defaultValue: '',
    accepted: 'string segment summary, or null / ""'
  },
  {
    name: 'action_description',
    defaultValue: '',
    accepted: 'string action description, or null / ""'
  },
  {
    name: 'camera_motion',
    defaultValue: '',
    accepted: 'string camera motion description, or null / ""'
  },
  {
    name: 'soundscape',
    defaultValue: '',
    accepted: 'string ambient/Foley soundscape description, or null / ""'
  },
  {
    name: 'music_prompt',
    defaultValue: '',
    accepted: 'string non-diegetic music description, or null / ""'
  }
];

export const VIDEO_AGENT_INSERT_LONG_VIDEO_SEGMENT_PARAM_SPECS = [
  {
    name: 'index',
    hasDefault: false,
    accepted: 'positive 1-based integer (1..segment_count+1)'
  },
  ...VIDEO_AGENT_ADD_LONG_VIDEO_SEGMENT_PARAM_SPECS.filter((s) => s.name !== 'index')
];

export const VIDEO_AGENT_PROCESS_LONG_VIDEO_PARAM_SPECS = [
  {
    name: 'path',
    defaultValue: null,
    accepted: 'string relative MP4 path, or null / "" (auto studio/final/<project>-long.mp4)'
  },
  {
    name: 'upscale',
    defaultValue: false,
    accepted: 'boolean (true | false)'
  },
  {
    name: 'upscale_model',
    defaultValue: '3b',
    accepted: '"3b" | "7b"'
  },
  {
    name: 'upscale_scale',
    defaultValue: 2,
    accepted: '2 | 4'
  }
];
