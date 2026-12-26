/**
 * Multi-segment MiniMax H3 Long Video workflow (`/v1/long-videos`).
 *
 * Kept strictly separate from single-shot `/v1/videos` and batch video queues:
 * - Split multi-tool workflow:
 *     `init_long_video` -> `add_long_video_segment` (1 per call) ->
 *     `view_long_video` / `edit_long_video` / `delete_long_video` ->
 *     `process_long_video`
 * - Max duration: 10 minutes (600s / 14,400 frames at 24 fps, max 120 segments).
 * - `audio_continuation`: optional, ON by default (`overlap_frames`: 0|17|34, default 17).
 * - `ace_music` (ACE-Music V1 Flash + H3 lip-sync): optional, OFF by default.
 * - `s3_corrector`: NOT supported / never sent to `/v1/long-videos`.
 * - Separate shared and per-segment `reference_images` (combined <= 9) and
 *   `reference_audios` (combined <= 3, total combined <= 12), plus per-segment
 *   `negative_prompt`, `first_frame`, `last_frame`, `seed`, `cut_transition`.
 */
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { resolvePath, PolicyError } from './policy.js';
import { db } from '../../db.js';
import {
  withGpuExclusive,
  killChild,
  stamp,
  makeAbortError,
  abortableSleep,
  createProgressReporter
} from './gpuMedia.js';
import { resolveAceMusicConfig, isAceMusicModelDir } from './aceMusicServer.js';
import {
  assertRequiredVideoParams,
  requiredParamNames,
  cleanOptionalString,
  INIT_LONG_VIDEO_PARAM_SPECS,
  ADD_LONG_VIDEO_SEGMENT_PARAM_SPECS,
  INSERT_LONG_VIDEO_SEGMENT_PARAM_SPECS,
  PROCESS_LONG_VIDEO_PARAM_SPECS
} from './videoParamSpecs.js';

const str = (v) => (typeof v === 'string' ? v : v == null ? '' : String(v));

export const LONG_VIDEO_LIMITS = {
  MAX_SEGMENTS: 120,
  MAX_TOTAL_SECONDS: 600,
  MAX_TOTAL_FRAMES: 14400,
  MAX_REF_IMAGES: 9,
  MAX_REF_AUDIOS: 3,
  MAX_TOTAL_REFS: 12,
  MIN_SEG_SECONDS: 5,
  MAX_SEG_SECONDS: 14.375
};

const VALID_PRESETS = new Set(['exact', 'exact-1344x768', 'fast', 'aggressive', 'dev']);
const VALID_OVERLAP_FRAMES = new Set([0, 17, 34]);
const TURBO_LORA_DEFAULT_PATH = process.env.RISRIGPT_VIDEO_TURBO_LORA ||
  path.join(process.env.RISRIGPT_VIDEO_LORA_DIR || 'C:\\AI\\gufo-video-ref2va-models-int8\\loras', 'MiniMax-H3-Turbo-Lora', 'minimax_h3_turbo_v4_step600_ema.safetensors');

const LONG_MEDIA_MIMES = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
  '.flac': 'audio/flac',
  '.ogg': 'audio/ogg',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac'
};

function mediaMime(filePath) {
  return LONG_MEDIA_MIMES[path.extname(filePath).toLowerCase()] || 'application/octet-stream';
}

/** Estimate MiniMax H3 frame count for duration budgeting (24 fps, 22 + 17n). */
export function estimateLongSegmentFrames(seconds) {
  const s = Number(seconds);
  if (!Number.isFinite(s) || s <= 0) return 124;
  if (s === 1) return 22;
  const approx = Math.round(s * 24);
  const n = Math.max(6, Math.round((approx - 22) / 17));
  return Math.min(345, 22 + 17 * n);
}

/** Validate a single segment duration (1 for dev, or 5..14.375s). */
export function validateLongSegmentSeconds(raw, defaultSeconds = 5) {
  if (raw === undefined || raw === null || raw === '') return defaultSeconds;
  const n = Number(raw);
  if (
    !Number.isFinite(n) ||
    (n !== 1 && (n < LONG_VIDEO_LIMITS.MIN_SEG_SECONDS || n > LONG_VIDEO_LIMITS.MAX_SEG_SECONDS))
  ) {
    throw new PolicyError(
      `Segment "seconds" must be 1 (dev preset) or between ${LONG_VIDEO_LIMITS.MIN_SEG_SECONDS} and ${LONG_VIDEO_LIMITS.MAX_SEG_SECONDS}.`
    );
  }
  return n;
}

function normalizePathArray(raw, fieldName, maxCount) {
  if (raw === undefined) return undefined;
  if (raw === null || raw === '') return [];
  const arr = Array.isArray(raw) ? raw : [raw];
  const out = arr.map((p) => cleanOptionalString(p)).filter(Boolean);
  if (out.length > maxCount) {
    throw new PolicyError(`"${fieldName}" accepts at most ${maxCount} file(s), got ${out.length}.`);
  }
  return out;
}

/** Normalize and validate `ace_music` option (OFF by default). */
export function normalizeAceMusicConfig(raw, existing = null) {
  const base = existing && typeof existing === 'object'
    ? {
        enabled: !!existing.enabled,
        ...(existing.caption ? { caption: existing.caption } : {}),
        ...(existing.lyrics ? { lyrics: existing.lyrics } : {}),
        ...(existing.language ? { language: existing.language } : {}),
        ...(existing.seed !== undefined && existing.seed !== null ? { seed: existing.seed } : {})
      }
    : { enabled: false };

  if (raw === undefined) return base;
  if (raw === null || raw === false) return { enabled: false };
  if (raw === true) return { ...base, enabled: true };
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new PolicyError('"ace_music" must be a boolean or an object { enabled, caption?, lyrics?, language?, seed? }.');
  }
  const out = { ...base };
  if (typeof raw.enabled === 'boolean') out.enabled = raw.enabled;
  else if (raw.enabled === undefined && (raw.caption || raw.prompt || raw.style || raw.lyrics)) {
    // Only flip enabled if explicitly requested; keep OFF by default unless enabled: true.
    out.enabled = !!base.enabled;
  }
  const cap = raw.caption ?? raw.prompt ?? raw.style;
  if (cap !== undefined) {
    const s = str(cap).trim();
    if (s) out.caption = s;
    else delete out.caption;
  }
  if (raw.lyrics !== undefined) {
    const s = str(raw.lyrics).trim();
    if (s) out.lyrics = s;
    else delete out.lyrics;
  }
  if (raw.language !== undefined) {
    const s = str(raw.language).trim();
    if (s) out.language = s;
    else delete out.language;
  }
  if (raw.seed !== undefined && raw.seed !== null && raw.seed !== '') {
    const n = Number(raw.seed);
    if (!Number.isInteger(n) || n < 0 || n > 4294967295) {
      throw new PolicyError('"ace_music.seed" must be an integer between 0 and 4294967295.');
    }
    out.seed = n;
  } else if (raw.seed === null || raw.seed === '') {
    delete out.seed;
  }
  return out;
}

/** Validate and normalize shared long-video plan settings. */
export function normalizeLongVideoConfig(args = {}, { existing = null, defaultSize = '512x512', resolveVideoLoras } = {}) {
  if (args.s3_corrector === true) {
    throw new PolicyError('"s3_corrector" is not supported for long video generation.');
  }
  const prev = existing && typeof existing === 'object' ? { ...existing } : {};
  const cfg = {
    title: prev.title || '',
    size: prev.size || defaultSize,
    variant: prev.variant || 'original',
    preset: prev.preset || '',
    steps: prev.steps,
    cfg_scale: prev.cfg_scale,
    seed: prev.seed,
    negative_prompt: prev.negative_prompt || '',
    audio_continuation: prev.audio_continuation !== undefined ? !!prev.audio_continuation : true,
    overlap_frames: prev.overlap_frames !== undefined ? prev.overlap_frames : 17,
    ace_music: prev.ace_music ? normalizeAceMusicConfig(prev.ace_music) : { enabled: false },
    driving_audio: prev.driving_audio || '',
    first_frame: prev.first_frame || '',
    last_frame: prev.last_frame || '',
    reference_images: Array.isArray(prev.reference_images) ? [...prev.reference_images] : [],
    reference_audios: Array.isArray(prev.reference_audios) ? [...prev.reference_audios] : [],
    loras: prev.loras,
    lock_resolution: prev.lock_resolution,
    step_reuse: prev.step_reuse,
    active_blocks: prev.active_blocks,
    reuse_interval: prev.reuse_interval,
    vae_fp32: prev.vae_fp32,
    ref_token_upscale: prev.ref_token_upscale,
    ref_min_long_edge: prev.ref_min_long_edge,
    ref_max_vision_tokens: prev.ref_max_vision_tokens,
    enable_teacache: prev.enable_teacache,
    disable_teacache: prev.disable_teacache,
    dense_attention: prev.dense_attention,
    high_quality: prev.high_quality,
    turbo: prev.turbo === true,
    hf_detail_boost: prev.hf_detail_boost,
    hf_detail_start_ratio: prev.hf_detail_start_ratio,
    pin_driven_audio_clean: prev.pin_driven_audio_clean,
    path: prev.path || ''
  };

  if (args.title !== undefined) cfg.title = cleanOptionalString(args.title);

  const rawSize = args.size ?? args.resolution;
  if (rawSize !== undefined && rawSize !== null && str(rawSize).trim() !== '') {
    const cleanSize = str(rawSize).trim().replace(/\s/g, '');
    const m = /^(\d+)x(\d+)$/.exec(cleanSize);
    if (!m) {
      throw new PolicyError(`size must be WIDTHxHEIGHT (multiples of 32 in 32..4096), got "${cleanSize}".`);
    }
    const w = Number(m[1]);
    const h = Number(m[2]);
    if (w < 32 || h < 32 || w > 4096 || h > 4096 || w % 32 !== 0 || h % 32 !== 0) {
      throw new PolicyError(`size must be WIDTHxHEIGHT multiples of 32 between 32 and 4096, got "${cleanSize}".`);
    }
    cfg.size = cleanSize;
  }

  if (args.variant !== undefined && args.variant !== null && str(args.variant).trim() !== '') {
    const v = str(args.variant).trim().toLowerCase();
    if (v !== 'original' && v !== 's3') {
      throw new PolicyError('variant must be "original" or "s3".');
    }
    cfg.variant = v;
  }

  if (args.preset !== undefined) {
    const p = cleanOptionalString(args.preset);
    if (p && !VALID_PRESETS.has(p)) {
      throw new PolicyError(`Unknown preset "${p}". Use one of: ${[...VALID_PRESETS].join(', ')}.`);
    }
    cfg.preset = p;
  }

  if (args.steps !== undefined) {
    if (args.steps === null || args.steps === '') {
      delete cfg.steps;
    } else {
      const n = Number(args.steps);
      if (!Number.isFinite(n) || n < 3 || n > 1001) {
        throw new PolicyError('steps must be an integer between 3 and 1001.');
      }
      cfg.steps = Math.floor(n);
    }
  }

  const rawCfg = args.cfg_scale !== undefined ? args.cfg_scale : args.cfg;
  if (rawCfg !== undefined) {
    if (rawCfg === null || rawCfg === '') {
      delete cfg.cfg_scale;
    } else {
      const n = Number(rawCfg);
      if (!Number.isFinite(n) || n < 1 || n > 20) {
        throw new PolicyError('cfg_scale must be a number between 1.0 and 20.0.');
      }
      cfg.cfg_scale = n;
    }
  }

  if (args.seed !== undefined) {
    if (args.seed === null || args.seed === '') {
      delete cfg.seed;
    } else {
      const n = Number(args.seed);
      if (!Number.isFinite(n) || n < 0) {
        throw new PolicyError('seed must be a non-negative integer.');
      }
      cfg.seed = Math.floor(n);
    }
  }

  if (args.negative_prompt !== undefined) {
    cfg.negative_prompt = cleanOptionalString(args.negative_prompt);
  }

  if (typeof args.audio_continuation === 'boolean') {
    cfg.audio_continuation = args.audio_continuation;
  }

  if (args.overlap_frames !== undefined && args.overlap_frames !== null && args.overlap_frames !== '') {
    const ov = Number(args.overlap_frames);
    if (!Number.isInteger(ov) || !VALID_OVERLAP_FRAMES.has(ov)) {
      throw new PolicyError('overlap_frames must be 0, 17, or 34.');
    }
    cfg.overlap_frames = ov;
  }

  if (args.ace_music !== undefined) {
    cfg.ace_music = normalizeAceMusicConfig(args.ace_music, cfg.ace_music);
  }

  if (args.driving_audio !== undefined) {
    cfg.driving_audio = cleanOptionalString(args.driving_audio);
  }

  if (cfg.ace_music?.enabled && cfg.driving_audio) {
    throw new PolicyError('Cannot combine "ace_music.enabled: true" with "driving_audio". Choose one audio source.');
  }

  if (args.first_frame !== undefined) {
    cfg.first_frame = cleanOptionalString(args.first_frame);
  }
  if (args.last_frame !== undefined) {
    cfg.last_frame = cleanOptionalString(args.last_frame);
  }

  const rawRefImgs = args.reference_images !== undefined ? args.reference_images : args.ref_images;
  if (rawRefImgs !== undefined) {
    cfg.reference_images = normalizePathArray(rawRefImgs, 'reference_images', LONG_VIDEO_LIMITS.MAX_REF_IMAGES);
  }
  const rawRefAuds = args.reference_audios !== undefined ? args.reference_audios : args.ref_audios;
  if (rawRefAuds !== undefined) {
    cfg.reference_audios = normalizePathArray(rawRefAuds, 'reference_audios', LONG_VIDEO_LIMITS.MAX_REF_AUDIOS);
  }
  if (cfg.reference_images.length + cfg.reference_audios.length > LONG_VIDEO_LIMITS.MAX_TOTAL_REFS) {
    throw new PolicyError(`Shared reference_images + reference_audios cannot exceed ${LONG_VIDEO_LIMITS.MAX_TOTAL_REFS}.`);
  }

  if (args.loras !== undefined) {
    if (args.loras === null || (Array.isArray(args.loras) && !args.loras.length)) {
      delete cfg.loras;
    } else {
      if (resolveVideoLoras) resolveVideoLoras(args.loras);
      cfg.loras = args.loras;
    }
  }

  const boolKeys = [
    'lock_resolution', 'step_reuse', 'vae_fp32', 'ref_token_upscale',
    'enable_teacache', 'disable_teacache', 'dense_attention', 'high_quality',
    'turbo', 'pin_driven_audio_clean'
  ];
  for (const k of boolKeys) {
    if (typeof args[k] === 'boolean') cfg[k] = args[k];
  }

  const boundedInt = (k, lo, hi) => {
    if (args[k] === undefined) return;
    if (args[k] === null || args[k] === '') { delete cfg[k]; return; }
    const n = Number(args[k]);
    if (!Number.isFinite(n) || n < lo || n > hi) {
      throw new PolicyError(`${k} must be an integer between ${lo} and ${hi}.`);
    }
    cfg[k] = Math.floor(n);
  };
  const boundedFloat = (k, lo, hi) => {
    if (args[k] === undefined) return;
    if (args[k] === null || args[k] === '') { delete cfg[k]; return; }
    const n = Number(args[k]);
    if (!Number.isFinite(n) || n < lo || n > hi) {
      throw new PolicyError(`${k} must be a number between ${lo} and ${hi}.`);
    }
    cfg[k] = n;
  };
  boundedInt('active_blocks', 3, 50);
  boundedInt('reuse_interval', 1, 32);
  boundedInt('ref_min_long_edge', 256, 2048);
  boundedInt('ref_max_vision_tokens', 256, 16384);
  boundedFloat('hf_detail_boost', 0.0, 2.0);
  boundedFloat('hf_detail_start_ratio', 0.0, 1.0);

  if (args.path !== undefined) {
    cfg.path = cleanOptionalString(args.path);
  }

  return cfg;
}

/** Validate and normalize a single long-video segment. */
export function normalizeLongVideoSegment(args = {}, {
  existing = null,
  sharedConfig = null,
  defaultSeconds = 5,
  formatMiniMaxH3Prompt
} = {}) {
  if (Array.isArray(args.segments)) {
    throw new PolicyError(
      'add_long_video_segment accepts ONE segment per call (do not pass a "segments" array). ' +
      'Call init_long_video, then add_long_video_segment for each segment one by one, then process_long_video.'
    );
  }
  const prev = existing && typeof existing === 'object' ? { ...existing } : {};
  const seg = {
    title: prev.title || '',
    prompt: prev.prompt || '',
    negative_prompt: prev.negative_prompt || '',
    seconds: prev.seconds !== undefined ? prev.seconds : defaultSeconds,
    seed: prev.seed,
    cut_transition: prev.cut_transition === true,
    first_frame: prev.first_frame || '',
    last_frame: prev.last_frame || '',
    reference_images: Array.isArray(prev.reference_images) ? [...prev.reference_images] : [],
    reference_audios: Array.isArray(prev.reference_audios) ? [...prev.reference_audios] : []
  };

  if (args.title !== undefined) seg.title = cleanOptionalString(args.title);

  const hasPromptInput = args.prompt !== undefined
    || args.detailed_description !== undefined
    || args.subject_definitions !== undefined
    || args.summary !== undefined;
  if (hasPromptInput) {
    const formatted = formatMiniMaxH3Prompt ? formatMiniMaxH3Prompt(args) : str(args.prompt).trim();
    if (!formatted) throw new PolicyError('Segment "prompt" must be non-empty.');
    seg.prompt = formatted;
  } else if (!seg.prompt) {
    throw new PolicyError('Each long-video segment requires a non-empty "prompt".');
  }

  const rawSeconds = args.seconds !== undefined ? args.seconds : args.duration;
  if (rawSeconds !== undefined) {
    seg.seconds = validateLongSegmentSeconds(rawSeconds, defaultSeconds);
  } else {
    seg.seconds = validateLongSegmentSeconds(seg.seconds, defaultSeconds);
  }

  if (args.negative_prompt !== undefined) {
    seg.negative_prompt = cleanOptionalString(args.negative_prompt);
  }

  if (args.seed !== undefined) {
    if (args.seed === null || args.seed === '') {
      delete seg.seed;
    } else {
      const n = Number(args.seed);
      if (!Number.isFinite(n) || n < 0) {
        throw new PolicyError('Segment "seed" must be a non-negative integer.');
      }
      seg.seed = Math.floor(n);
    }
  }

  if (typeof args.cut_transition === 'boolean') {
    seg.cut_transition = args.cut_transition;
  }

  if (args.first_frame !== undefined) {
    seg.first_frame = cleanOptionalString(args.first_frame);
  }
  if (args.last_frame !== undefined) {
    seg.last_frame = cleanOptionalString(args.last_frame);
  }

  const rawRefImgs = args.reference_images !== undefined ? args.reference_images : args.ref_images;
  if (rawRefImgs !== undefined) {
    seg.reference_images = normalizePathArray(rawRefImgs, 'reference_images', LONG_VIDEO_LIMITS.MAX_REF_IMAGES);
  }
  const rawRefAuds = args.reference_audios !== undefined ? args.reference_audios : args.ref_audios;
  if (rawRefAuds !== undefined) {
    seg.reference_audios = normalizePathArray(rawRefAuds, 'reference_audios', LONG_VIDEO_LIMITS.MAX_REF_AUDIOS);
  }

  const sharedImgs = Array.isArray(sharedConfig?.reference_images) ? sharedConfig.reference_images.length : 0;
  const sharedAuds = Array.isArray(sharedConfig?.reference_audios) ? sharedConfig.reference_audios.length : 0;
  const combinedImgs = sharedImgs + seg.reference_images.length;
  const combinedAuds = sharedAuds + seg.reference_audios.length;
  if (combinedImgs > LONG_VIDEO_LIMITS.MAX_REF_IMAGES) {
    throw new PolicyError(
      `Combined shared (${sharedImgs}) + segment (${seg.reference_images.length}) reference_images exceeds limit of ${LONG_VIDEO_LIMITS.MAX_REF_IMAGES}.`
    );
  }
  if (combinedAuds > LONG_VIDEO_LIMITS.MAX_REF_AUDIOS) {
    throw new PolicyError(
      `Combined shared (${sharedAuds}) + segment (${seg.reference_audios.length}) reference_audios exceeds limit of ${LONG_VIDEO_LIMITS.MAX_REF_AUDIOS}.`
    );
  }
  if (combinedImgs + combinedAuds > LONG_VIDEO_LIMITS.MAX_TOTAL_REFS) {
    throw new PolicyError(
      `Combined reference_images (${combinedImgs}) + reference_audios (${combinedAuds}) exceeds total limit of ${LONG_VIDEO_LIMITS.MAX_TOTAL_REFS}.`
    );
  }

  return seg;
}

/** Validate total segment count, duration (<= 10 min / 600s / 14,400 frames), and per-segment ref budgets. */
export function validateLongVideoPlanTotals(config, segments) {
  if (segments.length > LONG_VIDEO_LIMITS.MAX_SEGMENTS) {
    throw new PolicyError(`Long video accepts at most ${LONG_VIDEO_LIMITS.MAX_SEGMENTS} segments.`);
  }
  const sharedImgs = Array.isArray(config?.reference_images) ? config.reference_images.length : 0;
  const sharedAuds = Array.isArray(config?.reference_audios) ? config.reference_audios.length : 0;
  let totalSeconds = 0;
  let totalFrames = 0;
  for (let i = 0; i < segments.length; i++) {
    const s = segments[i];
    const sec = Number(s.seconds) || 5;
    totalSeconds += sec;
    totalFrames += estimateLongSegmentFrames(sec);
    const cImgs = sharedImgs + (Array.isArray(s.reference_images) ? s.reference_images.length : 0);
    const cAuds = sharedAuds + (Array.isArray(s.reference_audios) ? s.reference_audios.length : 0);
    if (cImgs > LONG_VIDEO_LIMITS.MAX_REF_IMAGES) {
      throw new PolicyError(`Segment #${i + 1} exceeds ${LONG_VIDEO_LIMITS.MAX_REF_IMAGES} combined reference_images.`);
    }
    if (cAuds > LONG_VIDEO_LIMITS.MAX_REF_AUDIOS) {
      throw new PolicyError(`Segment #${i + 1} exceeds ${LONG_VIDEO_LIMITS.MAX_REF_AUDIOS} combined reference_audios.`);
    }
    if (cImgs + cAuds > LONG_VIDEO_LIMITS.MAX_TOTAL_REFS) {
      throw new PolicyError(`Segment #${i + 1} exceeds ${LONG_VIDEO_LIMITS.MAX_TOTAL_REFS} total combined references.`);
    }
  }
  if (totalSeconds > LONG_VIDEO_LIMITS.MAX_TOTAL_SECONDS + 1e-6 || totalFrames > LONG_VIDEO_LIMITS.MAX_TOTAL_FRAMES) {
    throw new PolicyError(
      `Total long-video duration (${totalSeconds.toFixed(1)}s / ~${totalFrames} frames) exceeds the 10-minute (${LONG_VIDEO_LIMITS.MAX_TOTAL_SECONDS}s / ${LONG_VIDEO_LIMITS.MAX_TOTAL_FRAMES} frames) limit.`
    );
  }
  return {
    segment_count: segments.length,
    total_seconds: Number(totalSeconds.toFixed(3)),
    estimated_frames: totalFrames
  };
}

// ── SQLite per-chat isolated long-video plan store ──────────────────────────

function ensureLongVideoTables() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS long_video_plans (
      scope_key        TEXT PRIMARY KEY,
      config_json      TEXT NOT NULL,
      status           TEXT NOT NULL DEFAULT 'draft',
      last_output_path TEXT,
      error            TEXT,
      created_at       TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at       TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS long_video_segments (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      scope_key    TEXT NOT NULL,
      seq_index    INTEGER NOT NULL,
      segment_json TEXT NOT NULL,
      created_at   TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at   TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_long_video_seg_scope ON long_video_segments(scope_key, seq_index);
  `);
}

export function loadLongVideoPlan(scopeKey) {
  ensureLongVideoTables();
  const row = db.prepare(
    'SELECT scope_key, config_json, status, last_output_path, error, created_at, updated_at FROM long_video_plans WHERE scope_key = ?'
  ).get(scopeKey);
  if (!row) return null;
  let config = {};
  try { config = JSON.parse(row.config_json || '{}'); } catch {}
  const segRows = db.prepare(
    'SELECT id, seq_index, segment_json, created_at, updated_at FROM long_video_segments WHERE scope_key = ? ORDER BY seq_index ASC, id ASC'
  ).all(scopeKey).map((r) => {
    let segment = {};
    try { segment = JSON.parse(r.segment_json || '{}'); } catch {}
    return { ...r, segment };
  });
  return {
    scope_key: row.scope_key,
    config,
    status: row.status,
    last_output_path: row.last_output_path || null,
    error: row.error || null,
    created_at: row.created_at,
    updated_at: row.updated_at,
    segments: segRows
  };
}

function compactLongSegmentIndices(scopeKey) {
  const rows = db.prepare(
    'SELECT id FROM long_video_segments WHERE scope_key = ? ORDER BY seq_index ASC, id ASC'
  ).all(scopeKey);
  const upd = db.prepare('UPDATE long_video_segments SET seq_index = ? WHERE id = ?');
  rows.forEach((r, i) => upd.run(i + 1, r.id));
  return rows.length;
}

/** Clear a chat's long-video plan (entire plan by default, or segments only when segmentsOnly=true). */
export function clearLongVideoPlan(scopeKey, { segmentsOnly = false } = {}) {
  ensureLongVideoTables();
  const plan = loadLongVideoPlan(scopeKey);
  if (!plan) return { existed: false, removed_segments: 0, scope: segmentsOnly ? 'segments_only' : 'all' };
  if (segmentsOnly) {
    const info = db.prepare('DELETE FROM long_video_segments WHERE scope_key = ?').run(scopeKey);
    db.prepare("UPDATE long_video_plans SET status = 'draft', error = NULL, updated_at = datetime('now') WHERE scope_key = ?").run(scopeKey);
    return { existed: true, removed_segments: info.changes, scope: 'segments_only' };
  }
  const tx = db.transaction(() => {
    const segDel = db.prepare('DELETE FROM long_video_segments WHERE scope_key = ?').run(scopeKey).changes;
    db.prepare('DELETE FROM long_video_plans WHERE scope_key = ?').run(scopeKey);
    return segDel;
  });
  const removed = tx();
  return { existed: true, removed_segments: removed, scope: 'all' };
}

/** Build structured prompt viewer payload for the tool call terminal UI. */
export function buildLongVideoPromptEntries(config, segments) {
  const entries = [];
  const sharedImgs = Array.isArray(config?.reference_images) ? config.reference_images : [];
  const sharedAuds = Array.isArray(config?.reference_audios) ? config.reference_audios : [];

  if (config?.ace_music?.enabled) {
    entries.push({
      kind: 'audio',
      label: 'ACE-Music V1 Audio Track',
      prompt: config.ace_music.caption || '(auto style)',
      lyrics: config.ace_music.lyrics || '[Instrumental]',
      language: config.ace_music.language || 'auto',
      seed: config.ace_music.seed ?? null
    });
  } else if (config?.driving_audio) {
    entries.push({
      kind: 'audio',
      label: 'External Driving Audio (Lip-Sync)',
      prompt: config.driving_audio
    });
  }

  for (let i = 0; i < segments.length; i++) {
    const s = segments[i];
    const segImgs = Array.isArray(s.reference_images) ? s.reference_images : [];
    const segAuds = Array.isArray(s.reference_audios) ? s.reference_audios : [];
    const effNeg = s.negative_prompt || config?.negative_prompt || '';
    entries.push({
      kind: 'segment',
      index: i + 1,
      label: `Segment #${i + 1}${s.title ? ` — ${s.title}` : ''}`,
      seconds: Number(s.seconds) || 5,
      prompt: s.prompt || '',
      negative_prompt: effNeg,
      has_custom_negative: !!s.negative_prompt,
      cut_transition: !!s.cut_transition,
      seed: s.seed !== undefined && s.seed !== null ? s.seed : null,
      reference_images: [...sharedImgs, ...segImgs],
      reference_audios: [...sharedAuds, ...segAuds],
      first_frame: s.first_frame || (i === 0 ? config?.first_frame : '') || '',
      last_frame: s.last_frame || (i === segments.length - 1 ? config?.last_frame : '') || ''
    });
  }

  const totalSec = segments.reduce((a, s) => a + (Number(s.seconds) || 5), 0);
  return {
    prompts: entries,
    prompt_meta: {
      mode: 'long_video',
      title: config?.title || 'Long Video',
      size: config?.size || '512x512',
      segment_count: segments.length,
      total_seconds: Number(totalSec.toFixed(2)),
      audio_continuation: config?.audio_continuation !== false,
      overlap_frames: config?.overlap_frames ?? 17,
      ace_music_enabled: !!config?.ace_music?.enabled,
      driving_audio: config?.driving_audio || '',
      shared_negative_prompt: config?.negative_prompt || ''
    }
  };
}

/** Build the `/v1/long-videos` HTTP request spec (payload + resolved binary files). */
export function buildLongVideoRequest(config, segments, { resolveVideoLoras } = {}) {
  if (!Array.isArray(segments) || !segments.length) {
    throw new PolicyError('Long video requires at least 1 segment. Call `add_long_video_segment` first.');
  }
  const totals = validateLongVideoPlanTotals(config, segments);
  const variant = config.variant === 's3' ? 's3' : 'original';
  const turbo = config.turbo === true;
  const rawLoras = Array.isArray(config.loras) ? [...config.loras] : (config.loras ? [config.loras] : []);
  if (turbo) {
    const hasTurbo = rawLoras.some((e) => {
      const s = typeof e === 'string' ? e : str(e?.name || e?.path);
      return s.toLowerCase().includes('turbo');
    });
    if (!hasTurbo) {
      if (!fs.existsSync(TURBO_LORA_DEFAULT_PATH)) {
        throw new PolicyError(`Turbo LoRA not found at "${TURBO_LORA_DEFAULT_PATH}" (set RISRIGPT_VIDEO_TURBO_LORA).`);
      }
      rawLoras.push({
        name: path.basename(TURBO_LORA_DEFAULT_PATH).replace(/\.safetensors$/i, '').replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 64),
        path: TURBO_LORA_DEFAULT_PATH,
        scale: 1.0
      });
    }
  }
  const { requestLoras, cliArgs } = resolveVideoLoras ? resolveVideoLoras(rawLoras) : { requestLoras: [], cliArgs: [] };

  const files = [];
  const addFile = (field, rawPath) => {
    const p = str(rawPath).trim();
    if (!p) return null;
    const abs = resolvePath(p, { mustExist: true });
    if (!fs.statSync(abs).isFile()) throw new PolicyError(`Reference path "${p}" is not a file.`);
    const entry = {
      field,
      abs,
      filename: path.basename(abs),
      mime: mediaMime(abs)
    };
    files.push(entry);
    return entry;
  };

  const sharedFirst = addFile('first_frame', config.first_frame);
  const sharedLast = addFile('last_frame', config.last_frame);
  const drivingAudio = addFile('driving_audio', config.driving_audio);
  const sharedRefImgFiles = (config.reference_images || []).map((p, idx) => addFile(`reference_image_${idx}`, p)).filter(Boolean);
  const sharedRefAudFiles = (config.reference_audios || []).map((p, idx) => addFile(`reference_audio_${idx}`, p)).filter(Boolean);

  const segmentPayloads = segments.map((seg, k) => {
    const segFirst = addFile(`seg_${k}_first_frame`, seg.first_frame);
    const segLast = addFile(`seg_${k}_last_frame`, seg.last_frame);
    const segImgs = (seg.reference_images || []).map((p, idx) => addFile(`seg_${k}_reference_image_${idx}`, p)).filter(Boolean);
    const segAuds = (seg.reference_audios || []).map((p, idx) => addFile(`seg_${k}_reference_audio_${idx}`, p)).filter(Boolean);

    const obj = {
      prompt: seg.prompt,
      seconds: Number(seg.seconds) || 5
    };
    if (seg.negative_prompt) obj.negative_prompt = seg.negative_prompt;
    if (seg.seed !== undefined && seg.seed !== null) obj.seed = Math.floor(Number(seg.seed));
    if (seg.cut_transition === true) obj.cut_transition = true;
    return {
      json: obj,
      files: { first_frame: segFirst, last_frame: segLast, reference_images: segImgs, reference_audios: segAuds }
    };
  });

  // Only send gufo options accepted by /v1/long-videos (NEVER s3_corrector).
  const gufo = {};
  if (config.preset) gufo.preset = config.preset;
  if (config.seed !== undefined && config.seed !== null) gufo.seed = Math.floor(Number(config.seed));
  if (config.steps !== undefined && config.steps !== null) gufo.steps = Math.floor(Number(config.steps));
  else if (turbo) gufo.steps = 8;
  if (!turbo && config.cfg_scale !== undefined && config.cfg_scale !== null && Number(config.cfg_scale) > 1) {
    gufo.cfg_scale = Number(config.cfg_scale);
  }
  if (typeof config.lock_resolution === 'boolean') gufo.lock_resolution = config.lock_resolution;
  if (typeof config.step_reuse === 'boolean') gufo.step_reuse = config.step_reuse;
  if (config.active_blocks !== undefined) gufo.active_blocks = config.active_blocks;
  if (config.reuse_interval !== undefined) gufo.reuse_interval = config.reuse_interval;

  const hq = config.high_quality === true;
  // Decouple slow FP32 VisualVAE from high_quality; keep fast BF16 WMMA VAE default.
  if (config.vae_fp32 === true) gufo.vae_fp32 = true;
  else if (config.vae_fp32 === false) gufo.vae_fp32 = false;
  if (typeof config.ref_token_upscale === 'boolean') gufo.ref_token_upscale = config.ref_token_upscale;
  else if (hq) gufo.ref_token_upscale = true;
  if (config.ref_min_long_edge !== undefined) gufo.ref_min_long_edge = config.ref_min_long_edge;
  if (config.ref_max_vision_tokens !== undefined) gufo.ref_max_vision_tokens = config.ref_max_vision_tokens;

  if (config.enable_teacache === false || config.disable_teacache === true) gufo.disable_teacache = true;
  else gufo.disable_teacache = false;

  if (typeof config.dense_attention === 'boolean') gufo.dense_attention = config.dense_attention;
  else if (hq) gufo.dense_attention = true;
  if (config.hf_detail_boost !== undefined) gufo.hf_detail_boost = config.hf_detail_boost;
  if (config.hf_detail_start_ratio !== undefined) gufo.hf_detail_start_ratio = config.hf_detail_start_ratio;
  if (typeof config.pin_driven_audio_clean === 'boolean') gufo.pin_driven_audio_clean = config.pin_driven_audio_clean;

  const aceMusicEnabled = !!config.ace_music?.enabled;
  const aceMusicPayload = {
    enabled: aceMusicEnabled,
    ...(aceMusicEnabled && config.ace_music.caption ? { caption: config.ace_music.caption } : {}),
    ...(aceMusicEnabled && config.ace_music.lyrics ? { lyrics: config.ace_music.lyrics } : {}),
    ...(aceMusicEnabled && config.ace_music.language ? { language: config.ace_music.language } : {}),
    ...(aceMusicEnabled && config.ace_music.seed !== undefined ? { seed: config.ace_music.seed } : {})
  };

  const payload = {
    model: 'minimax-h3',
    size: config.size || '512x512',
    audio_continuation: config.audio_continuation !== false,
    overlap_frames: config.overlap_frames !== undefined ? config.overlap_frames : 17,
    ace_music: aceMusicPayload,
    segments: segmentPayloads.map((s) => s.json),
    ...(config.negative_prompt ? { negative_prompt: config.negative_prompt } : {}),
    ...(requestLoras.length ? { loras: requestLoras } : {}),
    ...(Object.keys(gufo).length ? { gufo } : {})
  };

  return {
    variant,
    loraArgs: cliArgs,
    aceMusicEnabled,
    totals,
    files,
    sharedFiles: {
      first_frame: sharedFirst,
      last_frame: sharedLast,
      driving_audio: drivingAudio,
      reference_images: sharedRefImgFiles,
      reference_audios: sharedRefAudFiles
    },
    segmentFiles: segmentPayloads.map((s) => s.files),
    payload
  };
}

// ── HTTP helpers for /v1/long-videos ────────────────────────────────────────

function fileToDataUrl(fileEntry) {
  const buf = fs.readFileSync(fileEntry.abs);
  return `data:${fileEntry.mime};base64,${buf.toString('base64')}`;
}

function buildLongVideoMultipart(payload, files) {
  const boundary = `----RiSriGPTLongVideo${Date.now().toString(36)}`;
  const parts = [];
  const pushField = (name, value) => {
    if (value === undefined || value === null || value === '') return;
    const strVal = typeof value === 'string' ? value : JSON.stringify(value);
    parts.push(Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${strVal}\r\n`
    ));
  };

  pushField('model', payload.model);
  pushField('size', payload.size);
  if (payload.negative_prompt) pushField('negative_prompt', payload.negative_prompt);
  pushField('audio_continuation', payload.audio_continuation ? 'true' : 'false');
  // gufo's multipart parser treats plain text fields as strings; default overlap_frames is 17.
  // Non-default overlap_frames with files uses JSON + data URLs below.
  if (payload.segments) pushField('segments', payload.segments);
  if (payload.ace_music) pushField('ace_music', payload.ace_music);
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

function buildLongVideoJsonWithDataUrls(reqSpec) {
  const bodyObj = {
    ...reqSpec.payload,
    segments: reqSpec.payload.segments.map((s, k) => {
      const sf = reqSpec.segmentFiles[k];
      return {
        ...s,
        ...(sf.first_frame ? { first_frame: fileToDataUrl(sf.first_frame) } : {}),
        ...(sf.last_frame ? { last_frame: fileToDataUrl(sf.last_frame) } : {}),
        ...(sf.reference_images.length ? { reference_images: sf.reference_images.map(fileToDataUrl) } : {}),
        ...(sf.reference_audios.length ? { reference_audios: sf.reference_audios.map(fileToDataUrl) } : {})
      };
    })
  };
  if (reqSpec.sharedFiles.first_frame) bodyObj.first_frame = fileToDataUrl(reqSpec.sharedFiles.first_frame);
  if (reqSpec.sharedFiles.last_frame) bodyObj.last_frame = fileToDataUrl(reqSpec.sharedFiles.last_frame);
  if (reqSpec.sharedFiles.driving_audio) bodyObj.driving_audio = fileToDataUrl(reqSpec.sharedFiles.driving_audio);
  if (reqSpec.sharedFiles.reference_images.length) {
    bodyObj.reference_images = reqSpec.sharedFiles.reference_images.map(fileToDataUrl);
  }
  if (reqSpec.sharedFiles.reference_audios.length) {
    bodyObj.reference_audios = reqSpec.sharedFiles.reference_audios.map(fileToDataUrl);
  }
  return Buffer.from(JSON.stringify(bodyObj), 'utf8');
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

function httpDelete(port, apiPath) {
  return new Promise((resolve) => {
    const req = http.request(
      { hostname: '127.0.0.1', port, path: apiPath, method: 'DELETE' },
      (res) => { res.resume(); resolve(res.statusCode || 0); }
    );
    req.on('error', () => resolve(0));
    req.setTimeout(5000, () => { req.destroy(); resolve(0); });
    req.end();
  });
}

function httpPostEmpty(port, apiPath, timeoutMs = 10000) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { hostname: '127.0.0.1', port, path: apiPath, method: 'POST', headers: { 'Content-Length': 0 } },
      (res) => {
        const chunks = [];
        res.on('data', (d) => chunks.push(d));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try { json = JSON.parse(text); } catch {}
          resolve({ status: res.statusCode || 0, text, json });
        });
      }
    );
    req.on('error', reject);
    req.setTimeout(timeoutMs, () => req.destroy(new Error(`POST ${apiPath} timed out`)));
    req.end();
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

function errorFromResponse(status, text) {
  let msg = text;
  try { msg = JSON.parse(text)?.error?.message || text; } catch {}
  return new Error(`long-video API ${status}: ${String(msg).slice(0, 500)}`);
}

export async function submitLongVideoJob(port, reqSpec, reporter = null) {
  reporter?.progress({ phase: 'queued', progress: 10, status: 'Submitting long-video job…' });
  reporter?.log(`[long-video] Submitting POST /v1/long-videos (${reqSpec.payload.segments.length} segment(s), ~${reqSpec.totals.total_seconds}s)…`);
  let res;
  const nonDefaultOverlap = reqSpec.payload.overlap_frames !== undefined && reqSpec.payload.overlap_frames !== 17;
  if (reqSpec.files.length > 0 && !nonDefaultOverlap) {
    const { body, contentType } = buildLongVideoMultipart(reqSpec.payload, reqSpec.files);
    res = await httpPost(port, '/v1/long-videos', {
      'Content-Type': contentType,
      'Content-Length': body.length
    }, body);
  } else if (reqSpec.files.length > 0) {
    const body = buildLongVideoJsonWithDataUrls(reqSpec);
    res = await httpPost(port, '/v1/long-videos', {
      'Content-Type': 'application/json',
      'Content-Length': body.length
    }, body);
  } else {
    const body = Buffer.from(JSON.stringify(reqSpec.payload), 'utf8');
    res = await httpPost(port, '/v1/long-videos', {
      'Content-Type': 'application/json',
      'Content-Length': body.length
    }, body);
  }
  if (res.status < 200 || res.status >= 300) throw errorFromResponse(res.status, res.text);
  const job = JSON.parse(res.text);
  if (!job?.id) throw new Error('Long-video server did not return a job id.');
  reporter?.log(`[long-video] Job accepted: ${job.id} (${job.segment_count ?? reqSpec.payload.segments.length} segments)`);
  return job;
}

export async function pollLongVideoJob(port, jobId, child, reporter = null, ctrl = null, waitForResume = null) {
  const pollPath = `/v1/long-videos/${encodeURIComponent(jobId)}`;
  const pausePath = `${pollPath}/pause`;
  const resumePath = `${pollPath}/resume`;
  const startedAt = Date.now();
  let lastLogSig = '';
  let pauseSent = false;
  if (ctrl) {
    ctrl.port = port;
    ctrl.jobId = jobId;
    ctrl.child = child;
    ctrl.apiPrefix = '/v1/long-videos';
    ctrl.pauseSent = false;
  }

  while (true) {
    if (reporter?.signal?.aborted) {
      reporter.log(`[long-video] Cancelling job ${jobId}…`);
      await httpDelete(port, pollPath);
      throw makeAbortError();
    }
    if (child && child.exitCode !== null) {
      throw new Error(`gufo video server exited unexpectedly during long-video job ${jobId} (code ${child.exitCode}).`);
    }

    if (ctrl?.pauseMode === 'now' && !pauseSent && !ctrl.pauseSent) {
      pauseSent = true;
      ctrl.pauseSent = true;
      try {
        const pr = await httpPostEmpty(port, pausePath);
        if (pr.status < 200 || pr.status >= 300) {
          reporter?.log(`[long-video] Pause request returned HTTP ${pr.status}: ${pr.text.slice(0, 200)}`);
          pauseSent = false;
          ctrl.pauseSent = false;
        }
      } catch (err) {
        reporter?.log(`[long-video] Pause request error: ${err.message}`);
        pauseSent = false;
        ctrl.pauseSent = false;
      }
    }

    const { status, text, json } = await httpGetJson(port, pollPath);
    if (status < 200 || status >= 300) throw errorFromResponse(status, text);

    const pct = typeof json?.progress === 'number' ? Math.max(0, Math.min(100, Math.round(json.progress))) : 0;
    const stage = json?.checkpoint_stage || '';
    const step = typeof json?.checkpoint_step === 'number' ? json.checkpoint_step : null;
    const total = typeof json?.checkpoint_total === 'number' ? json.checkpoint_total : null;
    const jobStatus = json?.status || 'in_progress';
    const elapsedMs = Date.now() - startedAt;
    const etaMs = pct >= 2 && elapsedMs >= 500 ? Math.round((elapsedMs * (100 - pct)) / pct) : null;
    const stageLabel = stage ? `${stage}${total ? ` ${step ?? 0}/${total}` : ''}` : jobStatus;

    const sig = `${jobStatus}:${pct}:${stageLabel}`;
    if (sig !== lastLogSig) {
      lastLogSig = sig;
      reporter?.log(`[long-video] ${jobId}: ${stageLabel} (${pct}%)`);
    }

    if (jobStatus === 'paused') {
      if (ctrl?.pauseMode === 'now' && waitForResume) {
        ctrl.pauseState = 'paused_gufo';
        reporter?.log(`[long-video] Job ${jobId} paused in gufo engine at ${stageLabel} (${pct}%). Waiting for Resume…`);
        reporter?.progress({
          phase: 'paused',
          progress: pct,
          status: `Paused in gufo (${stageLabel}, ${pct}%) — click Resume to continue`,
          stage,
          step,
          total,
          job_id: jobId,
          elapsed_ms: elapsedMs,
          eta_ms: null,
          pause_mode: 'now',
          pause_state: 'paused_gufo'
        });
        try {
          await waitForResume(ctrl, reporter?.signal, child);
        } catch (e) {
          if (reporter?.signal?.aborted || e?.name === 'AbortError') {
            reporter?.log(`[long-video] Cancelling paused job ${jobId}…`);
            await httpDelete(port, pollPath);
          }
          throw e;
        }
      }
      if (reporter?.signal?.aborted) {
        reporter.log(`[long-video] Cancelling paused job ${jobId}…`);
        await httpDelete(port, pollPath);
        throw makeAbortError();
      }
      const rr = await httpPostEmpty(port, resumePath);
      if (rr.status < 200 || rr.status >= 300) throw errorFromResponse(rr.status, rr.text);
      pauseSent = false;
      if (ctrl) {
        ctrl.pauseSent = false;
        if (ctrl.pauseState === 'resuming') ctrl.pauseState = 'running';
      }
      reporter?.log(`[long-video] Resumed job ${jobId} from checkpoint.`);
      continue;
    }

    if (jobStatus === 'cancelled') throw makeAbortError();
    if (ctrl && ctrl.pauseState === 'resuming') ctrl.pauseState = 'running';

    reporter?.progress({
      phase: 'generating',
      progress: jobStatus === 'completed' ? 96 : Math.max(10, Math.min(96, pct)),
      status: stage ? `${stage}${total ? ` (${step ?? 0}/${total})` : ''}` : jobStatus,
      stage,
      step,
      total,
      job_id: jobId,
      elapsed_ms: elapsedMs,
      eta_ms: etaMs
    });

    if (jobStatus === 'completed') return json;
    if (jobStatus === 'failed') {
      throw new Error(json?.error?.message || 'Long video generation failed.');
    }
    const pollSleepMs = ctrl?.pauseState === 'pausing_now' ? 400 : 1500;
    try {
      await abortableSleep(pollSleepMs, reporter?.signal);
    } catch (e) {
      reporter?.log(`[long-video] Cancelling job ${jobId}…`);
      await httpDelete(port, pollPath);
      throw e;
    }
  }
}

export function downloadLongVideoContent(port, jobId, outAbs, reporter = null) {
  const contentPath = `/v1/long-videos/${encodeURIComponent(jobId)}/content`;
  fs.mkdirSync(path.dirname(outAbs), { recursive: true });
  reporter?.progress({ phase: 'saving', progress: 98, status: 'Saving long-video MP4…' });
  reporter?.log(`[long-video] Downloading ${contentPath} -> ${path.basename(outAbs)}`);
  return new Promise((resolve, reject) => {
    if (reporter?.signal?.aborted) return reject(makeAbortError());
    let settled = false;
    let ws = null;
    const cleanup = () => {
      reporter?.signal?.removeEventListener('abort', onAbort);
    };
    const fail = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };
    const req = http.get({ hostname: '127.0.0.1', port, path: contentPath }, (res) => {
      if ((res.statusCode || 0) !== 200) {
        const chunks = [];
        res.on('data', (d) => chunks.push(d));
        res.on('end', () => fail(errorFromResponse(res.statusCode || 0, Buffer.concat(chunks).toString('utf8'))));
        return;
      }
      ws = fs.createWriteStream(outAbs);
      res.pipe(ws);
      ws.on('finish', () => {
        ws.close(() => {
          if (settled) return;
          settled = true;
          cleanup();
          const bytes = fs.existsSync(outAbs) ? fs.statSync(outAbs).size : 0;
          if (!bytes) return reject(new Error('Downloaded long-video file was empty.'));
          resolve(bytes);
        });
      });
      ws.on('error', fail);
      res.on('error', fail);
    });
    function onAbort() {
      try { req.destroy(); } catch {}
      try { ws?.destroy(); } catch {}
      try { if (fs.existsSync(outAbs)) fs.unlinkSync(outAbs); } catch {}
      fail(makeAbortError());
    }
    reporter?.signal?.addEventListener('abort', onAbort, { once: true });
    req.on('error', fail);
  });
}

/** Resolve ACE-Music model directory when `ace_music.enabled` is true. */
export function resolveMusicModelDirForLongVideo() {
  const cfg = resolveAceMusicConfig();
  if (!cfg.modelDir || !isAceMusicModelDir(cfg.modelDir)) {
    throw new PolicyError(
      `ACE-Music V1 model directory not found or incomplete at "${cfg.modelDir || '(unset)'}" ` +
      `(required when ace_music.enabled=true; set RISRIGPT_ACEMUSIC_MODEL_DIR or ACE-Music script in Settings).`
    );
  }
  return cfg.modelDir;
}

/**
 * Execute a long-video plan end-to-end against `gufo.exe serve video` (`/v1/long-videos`)
 * inside `withGpuExclusive`, emitting live progress + segment prompts to the tool call terminal.
 */
export async function executeLongVideoJob({
  config,
  segments,
  outRel,
  toolName = 'process_long_video',
  deps
}) {
  const {
    resolveVideoLoras,
    startVideoServer,
    recordLastVideo,
    activeVideoRuns,
    waitForResume,
    currentScope
  } = deps;

  const reqSpec = buildLongVideoRequest(config, segments, { resolveVideoLoras });
  const musicModelDir = reqSpec.aceMusicEnabled ? resolveMusicModelDirForLongVideo() : null;

  const absOut = resolvePath(outRel, { mustExist: false });
  const { scopeKey, conversationId } = currentScope ? await currentScope() : { scopeKey: '', conversationId: null };
  const reporter = await createProgressReporter(toolName);
  const ctrlKey = reporter.callId || `longvid-${stamp()}-${Math.random().toString(36).slice(2, 7)}`;
  const ctrl = {
    callId: ctrlKey,
    conversationId,
    scopeKey,
    isBatch: false,
    apiPrefix: '/v1/long-videos',
    port: null,
    jobId: null,
    child: null,
    pauseMode: null,
    pauseState: 'running',
    pauseSent: false,
    lastClipStatus: '',
    resumeWaiter: null,
    reporter
  };
  activeVideoRuns?.set(ctrlKey, ctrl);

  const { prompts, prompt_meta } = buildLongVideoPromptEntries(config, segments);
  reporter.progress({
    phase: 'starting',
    progress: 2,
    status: `Preparing long video (${segments.length} segment(s), ~${reqSpec.totals.total_seconds}s)…`,
    prompts,
    prompt_meta
  });
  reporter.log(
    `[long-video] Plan: ${segments.length} segment(s), ~${reqSpec.totals.total_seconds}s, size=${reqSpec.payload.size}, ` +
    `audio_continuation=${reqSpec.payload.audio_continuation}, ace_music=${reqSpec.aceMusicEnabled}`
  );

  const jobReporter = {
    signal: reporter.signal,
    log: (line) => reporter.log(line),
    progress: (info) => reporter.progress({
      ...info,
      pause_mode: info.pause_mode !== undefined ? info.pause_mode : ctrl.pauseMode,
      pause_state: info.pause_state !== undefined ? info.pause_state : ctrl.pauseState
    })
  };

  try {
    return await withGpuExclusive(async () => {
      const { child, port } = await startVideoServer({
        variant: reqSpec.variant,
        loraArgs: reqSpec.loraArgs,
        musicModelDir,
        reporter: jobReporter
      });
      ctrl.child = child;
      ctrl.port = port;
      try {
        const job = await submitLongVideoJob(port, reqSpec, jobReporter);
        ctrl.jobId = job.id;
        const snapshot = await pollLongVideoJob(port, job.id, child, jobReporter, ctrl, waitForResume);
        ctrl.jobId = null;
        const bytes = await downloadLongVideoContent(port, job.id, absOut, jobReporter);
        recordLastVideo?.(absOut);
        reporter.progress({ phase: 'done', progress: 100, pause_mode: null, pause_state: 'done', status: 'Completed' });
        reporter.log(`[long-video] Saved ${outRel} (${Math.round(bytes / 1024)} KB)`);
        return {
          abs: absOut,
          rel: outRel,
          bytes,
          jobId: job.id,
          snapshot,
          totals: reqSpec.totals,
          prompts,
          prompt_meta
        };
      } finally {
        ctrl.jobId = null;
        ctrl.port = null;
        ctrl.child = null;
        await killChild(child);
      }
    }, { onLog: (line) => reporter.log(line), signal: reporter.signal });
  } finally {
    activeVideoRuns?.delete(ctrlKey);
    reporter.flush();
  }
}

export function getLongVideoStatus({ conversationId = null, scopeKey = null } = {}) {
  const key = scopeKey || (conversationId != null ? `conv:${Number(conversationId)}` : null);
  if (!key) return { initialized: false, plan: null, prompts: [], prompt_meta: null };
  const plan = loadLongVideoPlan(key);
  if (!plan) return { initialized: false, plan: null, prompts: [], prompt_meta: null };
  const segs = plan.segments.map((r) => r.segment);
  const { prompts, prompt_meta } = buildLongVideoPromptEntries(plan.config, segs);
  return {
    initialized: true,
    status: plan.status,
    last_output_path: plan.last_output_path,
    error: plan.error,
    config: plan.config,
    segment_count: segs.length,
    prompts,
    prompt_meta
  };
}

function formatPlanSummary(plan) {
  const segs = plan.segments.map((r) => r.segment);
  const totalSec = segs.reduce((a, s) => a + (Number(s.seconds) || 5), 0);
  const estFrames = segs.reduce((a, s) => a + estimateLongSegmentFrames(s.seconds), 0);
  const c = plan.config || {};
  const lines = [
    `Long Video Plan${c.title ? ` — ${c.title}` : ''} [${plan.status}]`,
    `Shared: size=${c.size || '512x512'}, variant=${c.variant || 'original'}` +
      `${c.preset ? `, preset=${c.preset}` : ''}` +
      `${c.steps != null ? `, steps=${c.steps}` : ''}` +
      `${c.cfg_scale != null ? `, cfg_scale=${c.cfg_scale}` : ''}` +
      `${c.seed != null ? `, seed=${c.seed}` : ''}` +
      `, audio_continuation=${c.audio_continuation !== false ? `ON (overlap=${c.overlap_frames ?? 17}f)` : 'OFF'}` +
      `, ace_music=${c.ace_music?.enabled ? 'ON' : 'OFF'}` +
      `${c.driving_audio ? `, driving_audio=${c.driving_audio}` : ''}`,
    `Duration: ${segs.length}/${LONG_VIDEO_LIMITS.MAX_SEGMENTS} segment(s), ${totalSec.toFixed(1)}s / ${LONG_VIDEO_LIMITS.MAX_TOTAL_SECONDS}s (~${estFrames}/${LONG_VIDEO_LIMITS.MAX_TOTAL_FRAMES} frames)`
  ];
  if (c.negative_prompt) lines.push(`Shared negative_prompt: ${c.negative_prompt}`);
  if (c.first_frame) lines.push(`Shared first_frame: ${c.first_frame}`);
  if (c.last_frame) lines.push(`Shared last_frame: ${c.last_frame}`);
  if (Array.isArray(c.reference_images) && c.reference_images.length) {
    lines.push(`Shared reference_images (${c.reference_images.length}): ${c.reference_images.join(', ')}`);
  }
  if (Array.isArray(c.reference_audios) && c.reference_audios.length) {
    lines.push(`Shared reference_audios (${c.reference_audios.length}): ${c.reference_audios.join(', ')}`);
  }
  if (c.ace_music?.enabled) {
    lines.push(
      `ACE-Music V1: caption=${JSON.stringify(c.ace_music.caption || '')}` +
      `${c.ace_music.lyrics ? `, lyrics=${JSON.stringify(c.ace_music.lyrics.slice(0, 140))}` : ', instrumental'}` +
      `${c.ace_music.language ? `, language=${c.ace_music.language}` : ''}`
    );
  }
  if (plan.last_output_path) lines.push(`Last output: ${plan.last_output_path}`);
  if (!segs.length) {
    lines.push('\nSegments: (none yet — call add_long_video_segment for each segment)');
  } else {
    lines.push('\nSegments:');
    for (const row of plan.segments) {
      const s = row.segment;
      const meta = [`${s.seconds}s`];
      if (s.title) meta.push(s.title);
      if (s.cut_transition) meta.push('cut_transition');
      if (s.seed != null) meta.push(`seed=${s.seed}`);
      if (s.first_frame) meta.push(`first=${s.first_frame}`);
      if (s.last_frame) meta.push(`last=${s.last_frame}`);
      if (Array.isArray(s.reference_images) && s.reference_images.length) {
        meta.push(`ref_images=[${s.reference_images.join(', ')}]`);
      }
      if (Array.isArray(s.reference_audios) && s.reference_audios.length) {
        meta.push(`ref_audios=[${s.reference_audios.join(', ')}]`);
      }
      lines.push(`\n--- Segment #${row.seq_index} (${meta.join(' · ')}) ---`);
      lines.push(s.prompt);
      if (s.negative_prompt) lines.push(`negative_prompt: ${s.negative_prompt}`);
    }
  }
  return lines.join('\n');
}

// ── Shared schemas for minimax_video long-video tools ───────────────────────

export const LONG_VIDEO_ACE_MUSIC_SCHEMA = {
  type: 'object',
  description: 'Optional ACE-Music V1 Flash audio replacement with H3 lip-sync (OFF by default). Cannot be combined with driving_audio.',
  properties: {
    enabled: { type: 'boolean', description: 'Enable ACE-Music V1 audio generation instead of native H3 audio (default: false).' },
    caption: { type: 'string', description: 'Music style, genre, instruments, tempo, and mood caption.' },
    lyrics: { type: 'string', description: 'Optional song lyrics (omit or leave empty for instrumental).' },
    language: { type: 'string', description: 'Vocal language (e.g. "en", "auto").' },
    seed: { type: 'number', description: 'Optional 32-bit unsigned RNG seed for ACE-Music.' }
  }
};

export function createLongVideoSharedSchemaProps(loraSchema) {
  return {
    title: { type: ['string', 'null'], description: 'Optional title/label for this long video ("" or null for none).' },
    size: { type: 'string', description: 'Output resolution "WIDTHxHEIGHT" (multiples of 32 in 32..4096; default "512x512").' },
    variant: { type: 'string', enum: ['original', 's3'], description: 'MiniMax H3 manifest variant: "original" (default) or "s3".' },
    steps: { type: ['number', 'null'], description: 'Denoising steps (integer 3-1001; default 35, or 8 with turbo=true; null for default).' },
    cfg_scale: { type: 'number', description: 'Classifier-free guidance scale (1.0-20.0; 1.0 disables CFG).' },
    seed: { type: 'number', description: 'Base non-negative integer RNG seed (default 42).' },
    negative_prompt: { type: ['string', 'null'], description: 'Shared default negative prompt ("" or null for none).' },
    audio_continuation: { type: 'boolean', description: 'Keep audio continuous across segment boundaries via latent overlap (optional; ON / true by default).' },
    overlap_frames: { type: 'number', enum: [0, 17, 34], description: 'Cross-segment overlap frames when audio_continuation is enabled: 0, 17 (default), or 34.' },
    ace_music: LONG_VIDEO_ACE_MUSIC_SCHEMA,
    driving_audio: { type: ['string', 'null'], description: 'Optional external driving audio file (WAV/MP3/FLAC/OGG/M4A) for H3 lip-sync, or "" / null for none. Mutually exclusive with ace_music.enabled=true.' },
    first_frame: { type: ['string', 'null'], description: 'Optional opening keyframe image path for segment 1, or "" / null for none.' },
    last_frame: { type: ['string', 'null'], description: 'Optional closing keyframe image path for the final segment, or "" / null for none.' },
    reference_images: { type: 'array', items: { type: 'string' }, description: 'Shared reference image paths (PNG/JPEG/WebP; combined shared + per-segment <= 9; [] for none). Kept separate from reference_audios.' },
    reference_audios: { type: 'array', items: { type: 'string' }, description: 'Shared reference audio paths (WAV/MP3/FLAC/OGG/M4A; combined shared + per-segment <= 3; [] for none). Kept separate from reference_images.' },
    loras: loraSchema,
    lock_resolution: { type: 'boolean', description: 'Cover-crop keyframes to size instead of adapting aspect ratio.' },
    active_blocks: { type: ['number', 'null'], description: 'Active DiT prefix blocks (3-50, or null for model default).' },
    reuse_interval: { type: ['number', 'null'], description: 'Denoiser step reuse interval (1-32; 1 disables reuse).' },
    enable_teacache: { type: 'boolean', description: 'Enable TeaCache block skipping (default: true). Pass false to disable.' },
    turbo: { type: 'boolean', description: 'Optional fast Turbo mode (default: false): attaches minimax_h3_turbo_v4_step600_ema.safetensors LoRA with steps=8 and cfg_scale=1.0.' },
    vae_fp32: { type: 'boolean', description: 'Force slow FP32 3D VAE Decoder (default: false; BF16 WMMA is default).' },
    ref_token_upscale: { type: 'boolean' },
    ref_min_long_edge: { type: 'number' },
    ref_max_vision_tokens: { type: 'number' },
    dense_attention: { type: 'boolean' },
    hf_detail_boost: { type: 'number' },
    hf_detail_start_ratio: { type: 'number' },
    pin_driven_audio_clean: { type: 'boolean', description: 'Pin driven/ACE-Music audio latents clean during denoising (default false).' },
    path: { type: ['string', 'null'], description: 'Optional default output MP4 path ("" or null for default ai_videos/long-video-<timestamp>.mp4).' }
  };
}

export function createLongVideoSegmentSchemaProps() {
  return {
    title: { type: ['string', 'null'], description: 'Optional short label for this segment ("" or null for none).' },
    prompt: { type: 'string', description: 'MiniMax H3 Ref2VA 6-section prompt plain text for this segment.' },
    negative_prompt: { type: ['string', 'null'], description: 'Optional segment-specific negative prompt ("" or null for none).' },
    seconds: { type: 'number', description: 'Segment duration in seconds: 5 to 14.375 (default 5; or 1 for dev preset). Total across all segments <= 600s (10 minutes).' },
    seed: { type: ['number', 'null'], description: 'Optional per-segment non-negative integer RNG seed (or null to use shared base seed).' },
    cut_transition: { type: 'boolean', description: 'Set true for a hard scene cut instead of continuing visuals from the previous segment (default false).' },
    first_frame: { type: ['string', 'null'], description: 'Optional opening keyframe image path specific to this segment ("" or null for none).' },
    last_frame: { type: ['string', 'null'], description: 'Optional closing keyframe image path specific to this segment ("" or null for none).' },
    reference_images: { type: 'array', items: { type: 'string' }, description: 'Additional segment-specific reference image paths (combined shared + segment <= 9; [] for none). Kept separate from reference_audios.' },
    reference_audios: { type: 'array', items: { type: 'string' }, description: 'Additional segment-specific reference audio paths (combined shared + segment <= 3; [] for none). Kept separate from reference_images.' }
  };
}

/** Create the 6 split long-video tools for the `minimax_video` MCP server. */
export function createLongVideoTools(deps) {
  const {
    formatMiniMaxH3Prompt,
    resolveVideoLoras,
    currentScope,
    loraSchema,
    promptRules
  } = deps;

  const sharedProps = createLongVideoSharedSchemaProps(loraSchema);
  const segProps = createLongVideoSegmentSchemaProps();

  return [
    {
      name: 'init_long_video',
      description:
        'Step 1 of the split MiniMax H3 long-video workflow (up to 10 minutes / 600s / 120 segments via dedicated `/v1/long-videos`). ' +
        'Initializes a new per-chat long-video plan with shared settings: `audio_continuation` (optional, ON by default), `overlap_frames` (0/17/34, default 17), ' +
        '`ace_music` (optional ACE-Music V1 audio + lip-sync, OFF by default), `driving_audio`, shared `negative_prompt`, shared `first_frame`/`last_frame`, ' +
        'and separate shared `reference_images` (<=9 combined) and `reference_audios` (<=3 combined). ' +
        'Next, call `add_long_video_segment` once per segment, inspect/modify with `view_long_video` / `edit_long_video` / `delete_long_video`, and finally run `process_long_video`. ' +
        'ALL parameters (including defaults) must be explicitly supplied on every call; omitting any parameter returns an error listing accepted values and defaults.',
      inputSchema: {
        type: 'object',
        properties: {
          ...sharedProps,
          keep_segments: { type: 'boolean', description: 'If true, preserve existing segments while re-initializing shared settings (default: false, clears previous draft segments).' }
        },
        required: requiredParamNames(INIT_LONG_VIDEO_PARAM_SPECS)
      },
      async handler(args = {}) {
        if (args?.s3_corrector === true) {
          throw new PolicyError('"s3_corrector" is not supported for long video generation.');
        }
        assertRequiredVideoParams('init_long_video', args, INIT_LONG_VIDEO_PARAM_SPECS);
        const { scopeKey } = await currentScope();
        ensureLongVideoTables();
        const existing = loadLongVideoPlan(scopeKey);
        const keepSegments = args.keep_segments === true;
        const cfg = normalizeLongVideoConfig(args, {
          existing: keepSegments ? existing?.config : null,
          defaultSize: '512x512',
          resolveVideoLoras
        });

        const tx = db.transaction(() => {
          if (!keepSegments) {
            db.prepare('DELETE FROM long_video_segments WHERE scope_key = ?').run(scopeKey);
          } else if (existing) {
            validateLongVideoPlanTotals(cfg, existing.segments.map((r) => r.segment));
          }
          db.prepare(`
            INSERT INTO long_video_plans (scope_key, config_json, status, last_output_path, error, updated_at)
            VALUES (?, ?, 'draft', NULL, NULL, datetime('now'))
            ON CONFLICT(scope_key) DO UPDATE SET
              config_json = excluded.config_json,
              status = 'draft',
              error = NULL,
              updated_at = datetime('now')
          `).run(scopeKey, JSON.stringify(cfg));
        });
        tx();

        const plan = loadLongVideoPlan(scopeKey);
        return `Initialized long-video plan for this chat.\n\n${formatPlanSummary(plan)}`;
      }
    },
    {
      name: 'add_long_video_segment',
      description:
        'Step 2 of the split MiniMax H3 long-video workflow: add ONE segment to this chat\'s initialized long-video plan (call once per segment; do not pass a segments array). ' +
        'Each segment has its own Ref2VA 6-section `prompt`, `seconds` (5..14.375, or 1 for dev; total <= 600s / 10 min), optional `negative_prompt`, optional `seed`, `cut_transition`, ' +
        'per-segment `first_frame`/`last_frame`, and additional separate `reference_images` and `reference_audios`. ' +
        'Optional 1-based `index` inserts at that position instead of appending. ' +
        'ALL parameters (including defaults) must be explicitly supplied on every call; omitting any parameter returns an error listing accepted values and defaults. ' +
        promptRules,
      inputSchema: {
        type: 'object',
        properties: {
          index: { type: ['number', 'null'], description: 'Optional 1-based position to insert at (pass null to append at the end).' },
          ...segProps
        },
        required: requiredParamNames(ADD_LONG_VIDEO_SEGMENT_PARAM_SPECS)
      },
      async handler(args = {}) {
        if (Array.isArray(args?.segments)) {
          throw new PolicyError(
            'add_long_video_segment accepts ONE segment per call (do not pass a "segments" array). ' +
            'Call init_long_video, then add_long_video_segment for each segment one by one, then process_long_video.'
          );
        }
        assertRequiredVideoParams('add_long_video_segment', args, ADD_LONG_VIDEO_SEGMENT_PARAM_SPECS);
        const { scopeKey } = await currentScope();
        const plan = loadLongVideoPlan(scopeKey);
        if (!plan) {
          throw new PolicyError('No long-video plan initialized for this chat. Call `init_long_video` first.');
        }
        const seg = normalizeLongVideoSegment(args, {
          sharedConfig: plan.config,
          defaultSeconds: 5,
          formatMiniMaxH3Prompt
        });

        const existingSegs = plan.segments.map((r) => r.segment);
        const count = existingSegs.length;
        let insertAt = count + 1;
        if (args.index !== undefined && args.index !== null && args.index !== '') {
          const rawIdx = Number(args.index);
          if (!Number.isInteger(rawIdx) || rawIdx < 1 || rawIdx > count + 1) {
            throw new PolicyError(`"index" must be an integer between 1 and ${count + 1}.`);
          }
          insertAt = rawIdx;
        }

        const candidateList = [...existingSegs];
        candidateList.splice(insertAt - 1, 0, seg);
        const totals = validateLongVideoPlanTotals(plan.config, candidateList);

        const tx = db.transaction(() => {
          if (insertAt <= count) {
            db.prepare(
              "UPDATE long_video_segments SET seq_index = seq_index + 1, updated_at = datetime('now') WHERE scope_key = ? AND seq_index >= ?"
            ).run(scopeKey, insertAt);
          }
          db.prepare(
            'INSERT INTO long_video_segments (scope_key, seq_index, segment_json) VALUES (?, ?, ?)'
          ).run(scopeKey, insertAt, JSON.stringify(seg));
          db.prepare(
            "UPDATE long_video_plans SET status = 'draft', error = NULL, updated_at = datetime('now') WHERE scope_key = ?"
          ).run(scopeKey);
        });
        tx();

        return `Added long-video segment #${insertAt} (${seg.seconds}s). Plan now has ${totals.segment_count} segment(s), total ${totals.total_seconds}s / ${LONG_VIDEO_LIMITS.MAX_TOTAL_SECONDS}s (~${totals.estimated_frames} frames).`;
      }
    },
    {
      name: 'insert_long_video_segment',
      description:
        'Insert ONE segment at a specific 1-based `index` (`1..segment_count+1`) in this chat\'s initialized long-video plan, shifting subsequent segments down and renumbering them #1..#N. ' +
        'Each segment has its own Ref2VA 6-section `prompt`, `seconds` (5..14.375, or 1 for dev; total <= 600s / 10 min), optional `negative_prompt`, optional `seed`, `cut_transition`, ' +
        'per-segment `first_frame`/`last_frame`, and additional separate `reference_images` and `reference_audios`. ' +
        'ALL parameters (including defaults) must be explicitly supplied on every call; omitting any parameter returns an error listing accepted values and defaults. ' +
        promptRules,
      inputSchema: {
        type: 'object',
        properties: {
          index: { type: 'number', description: 'Required 1-based position to insert at (1 = beginning, up to segment_count + 1).' },
          ...segProps
        },
        required: requiredParamNames(INSERT_LONG_VIDEO_SEGMENT_PARAM_SPECS)
      },
      async handler(args = {}) {
        if (Array.isArray(args?.segments)) {
          throw new PolicyError(
            'insert_long_video_segment accepts ONE segment per call (do not pass a "segments" array).'
          );
        }
        assertRequiredVideoParams('insert_long_video_segment', args, INSERT_LONG_VIDEO_SEGMENT_PARAM_SPECS);
        const { scopeKey } = await currentScope();
        const plan = loadLongVideoPlan(scopeKey);
        if (!plan) {
          throw new PolicyError('No long-video plan initialized for this chat. Call `init_long_video` first.');
        }
        const rawIdx = Number(args.index);
        const existingSegs = plan.segments.map((r) => r.segment);
        const count = existingSegs.length;
        if (!Number.isInteger(rawIdx) || rawIdx < 1 || rawIdx > count + 1) {
          throw new PolicyError(`"index" must be an integer between 1 and ${count + 1}.`);
        }
        const seg = normalizeLongVideoSegment(args, {
          sharedConfig: plan.config,
          defaultSeconds: 5,
          formatMiniMaxH3Prompt
        });

        const candidateList = [...existingSegs];
        candidateList.splice(rawIdx - 1, 0, seg);
        const totals = validateLongVideoPlanTotals(plan.config, candidateList);

        const tx = db.transaction(() => {
          if (rawIdx <= count) {
            db.prepare(
              "UPDATE long_video_segments SET seq_index = seq_index + 1, updated_at = datetime('now') WHERE scope_key = ? AND seq_index >= ?"
            ).run(scopeKey, rawIdx);
          }
          db.prepare(
            'INSERT INTO long_video_segments (scope_key, seq_index, segment_json) VALUES (?, ?, ?)'
          ).run(scopeKey, rawIdx, JSON.stringify(seg));
          db.prepare(
            "UPDATE long_video_plans SET status = 'draft', error = NULL, updated_at = datetime('now') WHERE scope_key = ?"
          ).run(scopeKey);
        });
        tx();

        return `Inserted long-video segment at #${rawIdx} (${seg.seconds}s). Plan now has ${totals.segment_count} segment(s), total ${totals.total_seconds}s / ${LONG_VIDEO_LIMITS.MAX_TOTAL_SECONDS}s (~${totals.estimated_frames} frames).`;
      }
    },
    {
      name: 'remove_long_video_segment',
      description:
        'Remove ONE segment from this chat\'s long-video plan by its 1-based `index` (from `view_long_video`), renumbering remaining segments sequentially #1..#N.',
      inputSchema: {
        type: 'object',
        properties: {
          index: { type: 'number', description: 'Required 1-based segment index to remove (1..segment_count).' }
        },
        required: ['index']
      },
      async handler(args = {}) {
        const { scopeKey } = await currentScope();
        const plan = loadLongVideoPlan(scopeKey);
        if (!plan) {
          throw new PolicyError('No long-video plan initialized for this chat.');
        }
        const rawIdx = Number(args?.index);
        if (!Number.isInteger(rawIdx) || rawIdx < 1) {
          throw new PolicyError('Provide a valid positive 1-based segment "index" to remove.');
        }
        const tx = db.transaction(() => {
          const row = db.prepare(
            'SELECT id FROM long_video_segments WHERE scope_key = ? AND seq_index = ?'
          ).get(scopeKey, rawIdx);
          if (!row) return null;
          db.prepare('DELETE FROM long_video_segments WHERE id = ?').run(row.id);
          const remaining = compactLongSegmentIndices(scopeKey);
          db.prepare("UPDATE long_video_plans SET status = 'draft', error = NULL, updated_at = datetime('now') WHERE scope_key = ?").run(scopeKey);
          return { remaining };
        });
        const res = tx();
        if (!res) throw new PolicyError(`No long-video segment found at index #${rawIdx}.`);
        const refreshed = loadLongVideoPlan(scopeKey);
        const totalSec = Number(refreshed.segments.reduce((a, r) => a + (Number(r.segment?.seconds) || 5), 0).toFixed(3));
        return `Removed segment #${rawIdx} from this chat's long-video plan (${res.remaining} segment(s) remaining${res.remaining ? `, renumbered #1..#${res.remaining}, total ${totalSec}s` : ''}).`;
      }
    },
    {
      name: 'clear_long_video',
      description:
        'Clear this chat\'s long-video plan. By default (`segments_only: false`), deletes the entire long-video plan and all its segments so you can start fresh. ' +
        'Pass `segments_only: true` to remove all segments while keeping the initialized shared settings.',
      inputSchema: {
        type: 'object',
        properties: {
          segments_only: {
            type: 'boolean',
            description: 'If true, clear only the segments while keeping shared settings. Default false clears the entire long-video plan and all segments.'
          }
        }
      },
      async handler(args = {}) {
        const { scopeKey } = await currentScope();
        const res = clearLongVideoPlan(scopeKey, { segmentsOnly: args?.segments_only === true });
        if (!res.existed) {
          return 'No long-video plan exists for this chat (already clear).';
        }
        if (res.scope === 'segments_only') {
          return `Cleared ${res.removed_segments} segment(s) from this chat's long-video plan (shared settings kept).`;
        }
        return `Cleared this chat's long-video plan and ${res.removed_segments} segment(s).`;
      }
    },
    {
      name: 'view_long_video',
      readOnly: true,
      description:
        'View this chat\'s current MiniMax H3 long-video plan: shared settings (`audio_continuation`, `ace_music`, refs, resolution, etc.) and every segment (#1..#N) with full prompts, negative prompts, durations, and separate image/audio references.',
      inputSchema: {
        type: 'object',
        properties: {
          index: { type: 'number', description: 'Optional 1-based segment index to inspect only that segment.' }
        }
      },
      async handler(args = {}) {
        const { scopeKey } = await currentScope();
        const plan = loadLongVideoPlan(scopeKey);
        if (!plan) {
          return 'No long-video plan initialized for this chat. Call `init_long_video`, add segments with `add_long_video_segment`, then run `process_long_video`.';
        }
        if (args.index !== undefined && args.index !== null && args.index !== '') {
          const idx = Number(args.index);
          const row = plan.segments.find((r) => r.seq_index === idx);
          if (!row) throw new PolicyError(`No long-video segment found at index #${idx}.`);
          return JSON.stringify({ index: row.seq_index, ...row.segment }, null, 2);
        }
        return formatPlanSummary(plan);
      }
    },
    {
      name: 'edit_long_video',
      description:
        'Edit this chat\'s long-video plan: omit `index` to update shared settings (`size`, `steps`, `cfg_scale`, `negative_prompt`, `audio_continuation`, `overlap_frames`, `ace_music`, `driving_audio`, shared `reference_images`/`reference_audios`, etc.), ' +
        'OR pass 1-based `index` to edit a specific segment (`prompt`, `negative_prompt`, `seconds`, `seed`, `cut_transition`, `first_frame`, `last_frame`, `reference_images`, `reference_audios`, or `move_to` to reorder).',
      inputSchema: {
        type: 'object',
        properties: {
          index: { type: 'number', description: 'Optional 1-based segment index to edit. Omit to edit shared long-video settings.' },
          move_to: { type: 'number', description: 'Optional new 1-based position when editing a segment.' },
          ...sharedProps,
          ...segProps
        }
      },
      async handler(args = {}) {
        const { scopeKey } = await currentScope();
        const plan = loadLongVideoPlan(scopeKey);
        if (!plan) {
          throw new PolicyError('No long-video plan initialized for this chat. Call `init_long_video` first.');
        }

        if (args.index !== undefined && args.index !== null && args.index !== '') {
          const idx = Number(args.index);
          const row = plan.segments.find((r) => r.seq_index === idx);
          if (!row) throw new PolicyError(`No long-video segment found at index #${idx}.`);

          const updatedSeg = normalizeLongVideoSegment(args, {
            existing: row.segment,
            sharedConfig: plan.config,
            defaultSeconds: 5,
            formatMiniMaxH3Prompt
          });

          const list = plan.segments.map((r) => (r.id === row.id ? updatedSeg : r.segment));
          const totals = validateLongVideoPlanTotals(plan.config, list);

          let finalIndex = idx;
          if (args.move_to !== undefined && args.move_to !== null && args.move_to !== '') {
            const target = Number(args.move_to);
            if (!Number.isInteger(target) || target < 1 || target > plan.segments.length) {
              throw new PolicyError(`"move_to" must be an integer between 1 and ${plan.segments.length}.`);
            }
            finalIndex = target;
          }

          const tx = db.transaction(() => {
            db.prepare(
              "UPDATE long_video_segments SET segment_json = ?, updated_at = datetime('now') WHERE id = ?"
            ).run(JSON.stringify(updatedSeg), row.id);
            if (finalIndex !== idx) {
              const ordered = plan.segments.map((r) => r.id);
              const [moved] = ordered.splice(idx - 1, 1);
              ordered.splice(finalIndex - 1, 0, moved);
              const upd = db.prepare('UPDATE long_video_segments SET seq_index = ? WHERE id = ?');
              ordered.forEach((id, i) => upd.run(i + 1, id));
            }
            db.prepare(
              "UPDATE long_video_plans SET status = 'draft', error = NULL, updated_at = datetime('now') WHERE scope_key = ?"
            ).run(scopeKey);
          });
          tx();

          return `Updated long-video segment #${idx}${finalIndex !== idx ? ` (moved to #${finalIndex})` : ''} (${updatedSeg.seconds}s). Plan total: ${totals.segment_count} segment(s), ${totals.total_seconds}s.`;
        }

        // Edit shared plan settings
        const updatedCfg = normalizeLongVideoConfig(args, {
          existing: plan.config,
          defaultSize: '512x512',
          resolveVideoLoras
        });
        validateLongVideoPlanTotals(updatedCfg, plan.segments.map((r) => r.segment));
        db.prepare(
          "UPDATE long_video_plans SET config_json = ?, status = 'draft', error = NULL, updated_at = datetime('now') WHERE scope_key = ?"
        ).run(JSON.stringify(updatedCfg), scopeKey);
        const refreshed = loadLongVideoPlan(scopeKey);
        return `Updated shared long-video settings.\n\n${formatPlanSummary(refreshed)}`;
      }
    },
    {
      name: 'delete_long_video',
      description:
        'Delete a single segment by 1-based `index` (renumbering remaining segments #1..#N), clear all segments while keeping shared settings (`segments_only: true`), or delete the entire long-video plan (`all: true`).',
      inputSchema: {
        type: 'object',
        properties: {
          index: { type: 'number', description: '1-based segment index to delete.' },
          segments_only: { type: 'boolean', description: 'Delete all segments while keeping the initialized shared settings.' },
          all: { type: 'boolean', description: 'Delete the entire long-video plan and all its segments.' }
        }
      },
      async handler(args = {}) {
        const { scopeKey } = await currentScope();
        const plan = loadLongVideoPlan(scopeKey);
        if (!plan) {
          return 'No long-video plan exists for this chat.';
        }

        if (args.all === true) {
          const tx = db.transaction(() => {
            const segDel = db.prepare('DELETE FROM long_video_segments WHERE scope_key = ?').run(scopeKey).changes;
            db.prepare('DELETE FROM long_video_plans WHERE scope_key = ?').run(scopeKey);
            return segDel;
          });
          const removedSegs = tx();
          return `Deleted this chat's long-video plan and ${removedSegs} segment(s).`;
        }

        if (args.segments_only === true) {
          const info = db.prepare('DELETE FROM long_video_segments WHERE scope_key = ?').run(scopeKey);
          db.prepare("UPDATE long_video_plans SET status = 'draft', error = NULL, updated_at = datetime('now') WHERE scope_key = ?").run(scopeKey);
          return `Cleared ${info.changes} segment(s) from this chat's long-video plan (shared settings kept).`;
        }

        const rawIdx = Number(args.index);
        if (!Number.isInteger(rawIdx) || rawIdx < 1) {
          throw new PolicyError('Pass a 1-based segment "index" to delete, or set segments_only=true / all=true.');
        }

        const tx = db.transaction(() => {
          const row = db.prepare(
            'SELECT id FROM long_video_segments WHERE scope_key = ? AND seq_index = ?'
          ).get(scopeKey, rawIdx);
          if (!row) return null;
          db.prepare('DELETE FROM long_video_segments WHERE id = ?').run(row.id);
          const remaining = compactLongSegmentIndices(scopeKey);
          db.prepare("UPDATE long_video_plans SET status = 'draft', error = NULL, updated_at = datetime('now') WHERE scope_key = ?").run(scopeKey);
          return { remaining };
        });
        const res = tx();
        if (!res) throw new PolicyError(`No long-video segment found at index #${rawIdx}.`);
        return `Deleted segment #${rawIdx} from this chat's long-video plan (${res.remaining} segment(s) remaining${res.remaining ? `, renumbered #1..#${res.remaining}` : ''}).`;
      }
    },
    {
      name: 'process_long_video',
      destructive: true,
      description:
        'Step 3 of the split MiniMax H3 long-video workflow: process this chat\'s initialized long-video plan on gufo\'s dedicated `/v1/long-videos` endpoint. ' +
        'Batches prompt encoding across all segments in one pass, reuses the resident DiT session, preserves continuous audio when `audio_continuation` is ON (default), ' +
        'or generates ACE-Music V1 audio with H3 lip-sync when `ace_music.enabled` is true. ' +
        'Closes the LLM server to free VRAM, streams live progress and full prompts to the tool call terminal, saves the final stitched MP4 into the chat folder, and restarts the LLM server. ' +
        'ALL parameters (including defaults) must be explicitly supplied on every call; omitting any parameter returns an error listing accepted values and defaults.',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: ['string', 'null'], description: 'Optional output MP4 path relative to the chat folder ("" or null for default ai_videos/long-video-<timestamp>.mp4).' }
        },
        required: requiredParamNames(PROCESS_LONG_VIDEO_PARAM_SPECS)
      },
      async handler(args = {}) {
        assertRequiredVideoParams('process_long_video', args, PROCESS_LONG_VIDEO_PARAM_SPECS);
        const { scopeKey } = await currentScope();
        const plan = loadLongVideoPlan(scopeKey);
        if (!plan) {
          throw new PolicyError('No long-video plan initialized for this chat. Call `init_long_video` and `add_long_video_segment` first.');
        }
        const segments = plan.segments.map((r) => r.segment);
        if (!segments.length) {
          throw new PolicyError('Long-video plan has 0 segments. Add at least 1 segment with `add_long_video_segment` before calling `process_long_video`.');
        }

        const baseName = cleanOptionalString(args.path) || cleanOptionalString(plan.config.path) || `ai_videos/long-video-${stamp()}.mp4`;
        const rel = /\.mp4$/i.test(baseName) ? baseName : `${baseName}.mp4`;

        db.prepare("UPDATE long_video_plans SET status = 'running', error = NULL, updated_at = datetime('now') WHERE scope_key = ?").run(scopeKey);
        try {
          const out = await executeLongVideoJob({
            config: plan.config,
            segments,
            outRel: rel,
            toolName: 'minimax_video__process_long_video',
            deps
          });
          db.prepare(
            "UPDATE long_video_plans SET status = 'done', last_output_path = ?, error = NULL, updated_at = datetime('now') WHERE scope_key = ?"
          ).run(out.rel, scopeKey);
          return `Generated long video with MiniMax H3 (${plan.config.variant || 'original'}, ${segments.length} segment(s), ~${out.totals.total_seconds}s):\n` +
            `${out.rel} (${Math.round(out.bytes / 1024)} KB)\n` +
            `Audio continuation: ${plan.config.audio_continuation !== false ? `ON (overlap=${plan.config.overlap_frames ?? 17}f)` : 'OFF'}` +
            ` · ACE-Music V1: ${plan.config.ace_music?.enabled ? 'ON' : 'OFF'}\n` +
            `The video server was stopped and the LLM server was restarted.`;
        } catch (err) {
          const msg = str(err?.message || err);
          const nextStatus = err?.name === 'AbortError' ? 'draft' : 'failed';
          db.prepare(
            "UPDATE long_video_plans SET status = ?, error = ?, updated_at = datetime('now') WHERE scope_key = ?"
          ).run(nextStatus, err?.name === 'AbortError' ? null : msg, scopeKey);
          throw err;
        }
      }
    }
  ];
}
