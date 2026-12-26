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
import { fileURLToPath } from 'node:url';

const FRAME_RESTORE_SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'frameRestore.py');
import { resolvePath, fileRoot, PolicyError } from './policy.js';
import { db, getSetting } from '../../db.js';
import { GUFO_EXE, withGpuExclusive, setActiveGpuChild, killChild, freePort, stamp, parseScriptVars, makeAbortError, spawnExecutable, pipeLines, abortableSleep, createProgressReporter } from './gpuMedia.js';
import {
  LONG_VIDEO_LIMITS,
  LONG_VIDEO_ACE_MUSIC_SCHEMA,
  estimateLongSegmentFrames,
  normalizeLongVideoConfig,
  normalizeLongVideoSegment,
  validateLongVideoPlanTotals,
  buildLongVideoPromptEntries,
  buildLongVideoRequest,
  submitLongVideoJob,
  pollLongVideoJob,
  downloadLongVideoContent,
  resolveMusicModelDirForLongVideo,
  loadLongVideoPlan,
  clearLongVideoPlan,
  executeLongVideoJob,
  getLongVideoStatus,
  createLongVideoTools
} from './longVideo.js';
import {
  assertRequiredVideoParams,
  requiredParamNames,
  buildDefaultVideoParams,
  cleanOptionalString,
  cleanOptionalRefValue,
  GENERATE_VIDEO_PARAM_SPECS,
  EDIT_VIDEO_PARAM_SPECS,
  UPSCALE_VIDEO_PARAM_SPECS,
  ADD_VIDEO_BATCH_PARAM_SPECS,
  INSERT_VIDEO_BATCH_PARAM_SPECS,
  PROCESS_VIDEO_BATCH_PARAM_SPECS,
  INIT_LONG_VIDEO_PARAM_SPECS,
  ADD_LONG_VIDEO_SEGMENT_PARAM_SPECS,
  INSERT_LONG_VIDEO_SEGMENT_PARAM_SPECS,
  PROCESS_LONG_VIDEO_PARAM_SPECS
} from './videoParamSpecs.js';

export {
  LONG_VIDEO_LIMITS,
  LONG_VIDEO_ACE_MUSIC_SCHEMA,
  estimateLongSegmentFrames,
  normalizeLongVideoConfig,
  normalizeLongVideoSegment,
  validateLongVideoPlanTotals,
  buildLongVideoPromptEntries,
  buildLongVideoRequest,
  getLongVideoStatus,
  assertRequiredVideoParams,
  requiredParamNames,
  buildDefaultVideoParams,
  GENERATE_VIDEO_PARAM_SPECS,
  EDIT_VIDEO_PARAM_SPECS,
  UPSCALE_VIDEO_PARAM_SPECS,
  ADD_VIDEO_BATCH_PARAM_SPECS,
  INSERT_VIDEO_BATCH_PARAM_SPECS,
  PROCESS_VIDEO_BATCH_PARAM_SPECS,
  INIT_LONG_VIDEO_PARAM_SPECS,
  ADD_LONG_VIDEO_SEGMENT_PARAM_SPECS,
  INSERT_LONG_VIDEO_SEGMENT_PARAM_SPECS,
  PROCESS_LONG_VIDEO_PARAM_SPECS
};

const str = (v) => (typeof v === 'string' ? v : v == null ? '' : String(v));

const VIDEO_MODEL_DIR = process.env.RISRIGPT_VIDEO_MODEL_DIR ||
  'C:\\AI\\gufo-video-ref2va-models-int8\\models\\MiniMax-H3';
const VIDEO_JOBS_ROOT = process.env.RISRIGPT_VIDEO_JOBS_ROOT ||
  'C:\\AI\\gufo-video-ref2va-models-int8\\video-jobs';
const VIDEO_MANIFEST_S3 = process.env.RISRIGPT_VIDEO_MANIFEST ||
  'C:\\AI\\gufo-video-ref2va-models-int8\\MINIMAX_H3_REF2VA_S3_INT8.source-manifest.json';
const VIDEO_MANIFEST_ORIG = process.env.RISRIGPT_VIDEO_MANIFEST_ORIG ||
  'C:\\AI\\gufo-video-ref2va-models-int8\\MINIMAX_H3_REF2VA_BF16.source-manifest.json';
const VIDEO_LORA_DIR = process.env.RISRIGPT_VIDEO_LORA_DIR ||
  'C:\\AI\\gufo-video-ref2va-models-int8\\loras';
const TURBO_LORA_DEFAULT_PATH = process.env.RISRIGPT_VIDEO_TURBO_LORA ||
  path.join(VIDEO_LORA_DIR, 'MiniMax-H3-Turbo-Lora', 'minimax_h3_turbo_v4_step600_ema.safetensors');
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

export const MINIMAX_H3_PROMPT_RULES =
  'MiniMax H3 Ref2VA Official Prompt Guide (MiniMaxAI/MiniMax-H3 docs/VIDEO_PROMPT_WRITING_GUIDE_ref_en.md):\n' +
  'Because the video server runs MiniMax-H3 Ref2VA, ALWAYS format EVERY video prompt (with or without images/videos) using all 6 Ref2VA sections in exact order inside the single "prompt" string (NEVER pass section names as separate JSON tool fields).\n' +
  'Put each section header on its own line (`header:\\n<body>`) and separate sections with a blank line (`\\n\\n`):\n' +
  '1) `subject_definitions:` — Define each reusable entity, subject, prop, outfit, or environment on its own line (`<Subject 1> is the ... in <Picture 1>, ...`). In gufo, `<Picture 1>`, `<Picture 2>`, ... index attached images strictly in order: `reference_images` first (plus `pose_continuation_image` if any), then `first_frame`, then `last_frame`. Cite `<Picture N>` inside `<Subject N>` when the image only supplies a subject/scene; add a standalone `<Picture N>` line ONLY when `first_frame` (or `first_frame_from_last_video: true`) or `last_frame` (or `last_frame_from_last_video: true`) anchors a shot keyframe. CRITICAL: when `first_frame` or `first_frame_from_last_video: true` supplies the opening frame (EVEN if extracted from the previous video\'s last frame), ALWAYS label it `<Picture N> is the first frame of [Shot 1], showing ...` (NEVER write "is the last frame" or "last frame of the previous shot", or MiniMax H3 will treat it as the ending frame). Only label `<Picture N> is the last frame of [Shot 1], showing ...` when `last_frame` / `last_frame_from_last_video: true` anchors the ending frame. Add `<Video 1> is the source video...` when `video` is passed. If text-only with NO images/videos attached, write `None.` and NEVER mention `<Picture 1>` or `<Subject 1>`.\n' +
  '2) `summary:` — Begin with a square-bracketed task-type prefix combined with `+` (`[reference generation]`, `[keyframe completion]`, `[reference generation + keyframe completion]`, `[video editing]`, `[video continuation + keyframe completion]`, `+ audio reuse`/`+ audio reference`, or `[text-to-video]` when no assets are attached), followed by 1 concise English summary paragraph. NEVER write Base-mode alignment headers like "For the target video, at 0.00 seconds...".\n' +
  '3) `retention_analysis:` — One line per defined label using exact fixed markers `fully_preserved`, `partially_preserved`, `attribute_transfer`, or `weak_reference` (e.g. `<Subject 1> (appears in [Shot 1]): fully_preserved - ...`; or `None.` if text-only). Never put speaker IDs `(S1)` here.\n' +
  '4) `detailed_description:` — Open with 1-2 English visual-style sentences BEFORE `[Shot 1]` (e.g. "The target video uses a live-action, cinematic style with cool night lighting."). Then `[Shot 1]` (NO timestamp on Shot 1; omit resolution tags like "320p"), weaving in `<Subject N>` / `<Picture N>` ("the shot begins from <Picture N>"). Subsequent cuts use `[Shot 2] At 00:03.500, the camera cuts to...` (< seconds). Express camera motion in natural English as Motion Type (`Push In / Pull Out / Pan Left / Pan Right / Truck Left / Truck Right / Tilt Up / Tilt Down / Pedestal Up / Pedestal Down / Arc Shot / Tracking Shot / Static Shot / Shake Slightly / Shake Strongly / POV / Roll Clockwise / Roll Counterclockwise`) + Amplitude (`with small/large amplitude`) + Speed (`at slow/fast speed`), e.g. "The camera moves in an arc around <Subject 1> with small amplitude at slow speed". Only vocalizing speakers get `(S1)`, `(S2)`: place `<Subject N> (S1)` and voice traits OUTSIDE `<d>`, and put ONLY `[Language] Exact speech.` inside `<d>[English] Exact speech.</d>` (off-screen: `says in an off-screen voiceover: <d>...</d> while lips remain completely closed`; cross-cut speech: `<scenetrans>`). Put visible screen text in double quotes "TEXT". Describe rich, continuous physical motion and synchronized sound in playback order.\n' +
  '5) `overall_soundscape:` — 1-4 English sentences summarizing ambient noise, physical Foley/action SFX, and non-verbal human sounds (no dialogue or music; use `N/A` only for total silence).\n' +
  '6) `non_diegetic_music:` — 1-3 English sentences describing audience-only background music instrumentation, tempo, rhythm, and dynamics (NO abstract mood words; use `N/A` if no score).\n' +
  'Example Ref2VA "prompt" value (with `reference_images` attached as `<Picture 1>`):\n' +
  'subject_definitions:\n' +
  '<Subject 1> is the smooth silver electric car in <Picture 1>, featuring sculpted silver bodywork, slim LED headlights, and dark alloy wheels.\n\n' +
  'summary:\n' +
  '[reference generation] The target video places <Subject 1> on a rain-slicked neon city street at night while the camera circles slowly around its front quarter.\n\n' +
  'retention_analysis:\n' +
  '<Subject 1> (appears in [Shot 1]): fully_preserved - the silver bodywork, slim LED headlights, and dark alloy wheels remain consistent.\n\n' +
  'detailed_description:\n' +
  'The target video uses a live-action, cinematic style with wet night reflections and crisp blue-magenta neon lighting.\n' +
  '[Shot 1] A low-angle medium shot frames <Subject 1>, the smooth silver electric car, stopped beside a rain-soaked curb as blue and magenta neon signs shimmer on the hood and wet asphalt. The camera moves in an arc around the front bumper with small amplitude at slow speed while steady raindrops splash on the roof and ripple across shallow foreground puddles. The car\'s slim headlights brighten softly through drifting mist as reflections stretch smoothly over the polished fenders.\n\n' +
  'overall_soundscape:\n' +
  'Steady rain patters on asphalt and sheet metal, layered with distant city traffic hum and a faint tire hiss as mist settles over the street.\n\n' +
  'non_diegetic_music:\n' +
  'Slow analog synthesizer pads with a deep sub-bass pulse and sparse electronic percussion at a steady moderate tempo and even volume.';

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
export function envWithFfmpeg() {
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
export function resolveVideoLoras(raw) {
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

/** Format structured MiniMax H3 Ref2VA 6-section (or legacy 3-block) prompt fields cleanly. */
export function formatMiniMaxH3Prompt({
  prompt,
  subject_definitions,
  summary,
  retention_analysis,
  detailed_description,
  integrated_multimodal_description,
  overall_soundscape,
  non_diegetic_music
} = {}) {
  const subj = str(subject_definitions).trim();
  const sum = str(summary).trim();
  const ret = str(retention_analysis).trim();
  const det = str(detailed_description || integrated_multimodal_description).trim();
  const snd = str(overall_soundscape).trim();
  const mus = str(non_diegetic_music).trim();
  if (subj || sum || ret || detailed_description) {
    return [
      `subject_definitions:\n${subj || 'None.'}`,
      `summary:\n${sum || '[reference generation] Target video generated from prompt.'}`,
      `retention_analysis:\n${ret || 'None.'}`,
      `detailed_description:\n${det}`,
      `overall_soundscape:\n${snd || 'N/A'}`,
      `non_diegetic_music:\n${mus || 'N/A'}`
    ].join('\n\n');
  }
  if (str(integrated_multimodal_description).trim()) {
    return [
      `integrated_multimodal_description: ${det}`,
      `overall_soundscape: ${snd || 'N/A'}`,
      `non_diegetic_music: ${mus || 'N/A'}`
    ].join('\n\n');
  }
  const raw = str(prompt).trim();
  if (!raw) return '';
  if (raw.startsWith('{') && raw.endsWith('}')) {
    try {
      const obj = JSON.parse(raw);
      if (obj && typeof obj === 'object' && (typeof obj.detailed_description === 'string' || typeof obj.integrated_multimodal_description === 'string')) {
        return formatMiniMaxH3Prompt(obj);
      }
    } catch { /* keep raw */ }
  }
  const refHeaders = 'subject_definitions|summary|retention_analysis|detailed_description|overall_soundscape|non_diegetic_music';
  // Normalize Ref2VA section layout (`header:\nbody` with blank line `\n\n` between sections)
  // while also preserving blank-line spacing if legacy `integrated_multimodal_description:` is supplied.
  return raw
    .replace(/\r\n/g, '\n')
    .replace(new RegExp(`(^|\\n)(${refHeaders}):[ \\t]*(?!\\n|$)`, 'g'), '$1$2:\n')
    .replace(new RegExp(`(^|\\n)(${refHeaders}):\\n{2,}`, 'g'), '$1$2:\n')
    .replace(new RegExp(`\\n+(?=(?:${refHeaders}|integrated_multimodal_description):)`, 'g'), '\n\n')
    .trim();
}

/** Validate and normalize video generation/editing arguments. */
export function buildVideoRequest(args = {}, { sourceVideoPath } = {}) {
  const prompt = formatMiniMaxH3Prompt(args);
  if (!prompt) throw new PolicyError('A non-empty "prompt" following the MiniMax H3 guide is required.');

  const sizeRaw = str(args.size ?? args.resolution).trim().replace(/\s/g, '');
  const size = sizeRaw || '512x512';
  if (!/^\d+x\d+$/.test(size)) {
    throw new PolicyError(`size must be WIDTHxHEIGHT (e.g. "512x512", "320x576", or "1344x768"), got "${size}".`);
  }

  let seconds = 5;
  const rawSeconds = args.seconds ?? args.duration;
  if (rawSeconds !== undefined && rawSeconds !== null && rawSeconds !== '') {
    seconds = Number(rawSeconds);
    if (!Number.isFinite(seconds) || (seconds !== 1 && (seconds < 5 || seconds > 60.417))) {
      throw new PolicyError('seconds must be 1, or between 5 and 60.417.');
    }
  }

  let steps;
  if (args.steps !== undefined && args.steps !== null && args.steps !== '') {
    const n = Number(args.steps);
    if (!Number.isFinite(n) || n < 2 || n > 1001) {
      throw new PolicyError('steps must be a number from 2 to 1001.');
    }
    steps = Math.floor(n);
  }

  const gufo = {};
  const addBoundedInt = (argKey, gufoKey, lo, hi) => {
    if (args[argKey] === undefined || args[argKey] === null || args[argKey] === '') return;
    const n = Number(args[argKey]);
    if (!Number.isFinite(n) || n < lo || n > hi) {
      throw new PolicyError(`${argKey} must be an integer between ${lo} and ${hi}.`);
    }
    gufo[gufoKey] = Math.floor(n);
  };
  const addBoundedFloat = (argKey, gufoKey, lo, hi) => {
    if (args[argKey] === undefined || args[argKey] === null || args[argKey] === '') return;
    const n = Number(args[argKey]);
    if (!Number.isFinite(n) || n < lo || n > hi) {
      throw new PolicyError(`${argKey} must be a number between ${lo} and ${hi}.`);
    }
    gufo[gufoKey] = n;
  };
  const addBool = (argKey, gufoKey = argKey) => {
    if (typeof args[argKey] === 'boolean') gufo[gufoKey] = args[argKey];
  };

  const rawCfg = args.cfg_scale !== undefined && args.cfg_scale !== null && args.cfg_scale !== ''
    ? args.cfg_scale
    : args.cfg;
  const turbo = args.turbo === true;
  if (!turbo && rawCfg !== undefined && rawCfg !== null && rawCfg !== '') {
    const cfg = Number(rawCfg);
    if (!Number.isFinite(cfg) || cfg < 1 || cfg > 20) {
      throw new PolicyError('cfg_scale must be a number from 1 to 20.');
    }
    if (cfg > 1) gufo.cfg_scale = cfg;
  }

  const preset = cleanOptionalString(args.preset);
  if (preset) {
    if (!VALID_PRESETS.has(preset)) {
      throw new PolicyError(`Unknown preset "${preset}". Use one of: ${[...VALID_PRESETS].join(', ')}.`);
    }
    gufo.preset = preset;
  }

  if (steps !== undefined) gufo.steps = steps;
  else if (turbo) { steps = 8; gufo.steps = 8; }
  addBoundedInt('frames', 'frames', 1, 10000);
  if (args.selected_frame !== undefined && args.selected_frame !== null && args.selected_frame !== '') {
    addBoundedInt('selected_frame', 'selected_frame', 0, 10000);
  }
  const outFmt = cleanOptionalString(args.output_format);
  if (outFmt) gufo.output_format = outFmt;

  if (args.seed !== undefined && args.seed !== null && args.seed !== '') {
    const seed = Number(args.seed);
    if (!Number.isFinite(seed) || seed < 0) {
      throw new PolicyError('seed must be a non-negative number.');
    }
    gufo.seed = Math.floor(seed);
  }

  if (args.decode_audio === false) gufo.decode_audio = false;
  else if (args.decode_audio === true) gufo.decode_audio = true;

  addBool('lock_resolution');
  addBool('step_reuse');
  addBoundedInt('active_blocks', 'active_blocks', 3, 50);
  addBoundedInt('reuse_interval', 'reuse_interval', 1, 32);
  const hq = args.high_quality === true;
  // Keep BF16 WMMA VisualVAE as default even when high_quality is set; only
  // enable slow FP32 VisualVAE when explicitly requested with vae_fp32: true.
  gufo.vae_fp32 = args.vae_fp32 === true;
  gufo.ref_token_upscale = typeof args.ref_token_upscale === 'boolean' ? args.ref_token_upscale : hq;
  addBoundedInt('ref_min_long_edge', 'ref_min_long_edge', 256, 2048);
  addBoundedInt('ref_max_vision_tokens', 'ref_max_vision_tokens', 256, 16384);
  if (args.enable_teacache === false || args.disable_teacache === true) gufo.disable_teacache = true;
  else gufo.disable_teacache = false;
  gufo.dense_attention = typeof args.dense_attention === 'boolean' ? args.dense_attention : hq;
  addBoundedFloat('hf_detail_boost', 'hf_detail_boost', 0.0, 2.0);
  addBoundedFloat('hf_detail_start_ratio', 'hf_detail_start_ratio', 0.0, 1.0);
  addBool('face_refine');
  addBoundedFloat('face_refine_denoise', 'face_refine_denoise', 0.05, 0.95);
  addBoundedInt('face_refine_steps', 'face_refine_steps', 2, 32);
  addBoundedInt('face_refine_size', 'face_refine_size', 128, 1024);
  addBool('save_latents');

  const negativePrompt = cleanOptionalString(args.negative_prompt);
  const variant = str(args.variant).trim().toLowerCase() === 's3' ? 's3' : 'original';
  const rawLoraInput = Array.isArray(args.loras)
    ? args.loras.filter((e) => typeof e !== 'string' || cleanOptionalString(e) !== '')
    : (args.loras && (typeof args.loras !== 'string' || cleanOptionalString(args.loras) !== '') ? [args.loras] : []);
  if (turbo) {
    const turboName = sanitizeLoraName(TURBO_LORA_DEFAULT_PATH);
    const hasTurbo = rawLoraInput.some((e) => {
      const s = typeof e === 'string' ? e : str(e?.name || e?.path);
      return s.toLowerCase().includes('turbo');
    });
    if (!hasTurbo) {
      if (!fs.existsSync(TURBO_LORA_DEFAULT_PATH)) {
        throw new PolicyError(`Turbo LoRA not found at "${TURBO_LORA_DEFAULT_PATH}" (set RISRIGPT_VIDEO_TURBO_LORA).`);
      }
      rawLoraInput.push({ name: turboName, path: TURBO_LORA_DEFAULT_PATH, scale: 1.0 });
    }
  }
  const { requestLoras, cliArgs } = resolveVideoLoras(rawLoraInput);

  const files = [];
  const addFileField = (field, rawPath) => {
    const p = cleanOptionalString(rawPath);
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
    const vp = cleanOptionalString(sourceVideoPath);
    if (!vp) throw new PolicyError('A source "video" path is required for edit_video.');
    addFileField('reference_video_0', vp);
  }
  const ffPath = cleanOptionalString(args.first_frame ?? args.firstFrame);
  const lfPath = cleanOptionalString(args.last_frame ?? args.lastFrame);
  if (ffPath) addFileField('first_frame', ffPath);
  if (lfPath) addFileField('last_frame', lfPath);

  const rawRefInput = args.reference_images ?? args.ref_images;
  const rawRefs = Array.isArray(rawRefInput)
    ? rawRefInput.map((p) => cleanOptionalString(p)).filter(Boolean)
    : (rawRefInput ? [cleanOptionalString(rawRefInput)].filter(Boolean) : []);
  const posePath = cleanOptionalString(args.pose_continuation_image ?? args.pose_image ?? args.pose_continuation);

  let finalPrompt = prompt;
  const effectiveRefs = [...rawRefs];
  let posePicIndex = 0;
  if (posePath) {
    const poseAbs = resolvePath(posePath, { mustExist: true });
    const existingIdx = effectiveRefs.findIndex((p) => {
      try { return path.resolve(resolvePath(p, { mustExist: true })) === path.resolve(poseAbs); } catch { return false; }
    });
    if (existingIdx >= 0) {
      posePicIndex = existingIdx + 1;
    } else {
      effectiveRefs.push(posePath);
      posePicIndex = effectiveRefs.length;
    }
  }
  if (effectiveRefs.length > 8) throw new PolicyError('At most 8 reference images (including pose_continuation_image) are supported.');
  effectiveRefs.forEach((p, idx) => addFileField(`reference_${idx}`, p));

  if (posePicIndex > 0 && !new RegExp(`<picture\\s*${posePicIndex}>`, 'i').test(finalPrompt)) {
    const poseNote = `<Picture ${posePicIndex}> is the pose continuation reference; smoothly continue the subject's posture, body position, and framing from <Picture ${posePicIndex}>.`;
    if (/^subject_definitions:\s*/im.test(finalPrompt)) {
      finalPrompt = finalPrompt.replace(/^(subject_definitions:[ \t]*\n?)/im, `$1${poseNote}\n`);
    } else {
      finalPrompt = `${poseNote}\n\n${finalPrompt}`;
    }
  }

  if (/<picture\s*\d+>|@image\d+|Picture\s+\d+\s*\(from\s+Shot/i.test(finalPrompt) && !ffPath && !lfPath && !effectiveRefs.length) {
    throw new PolicyError(
      'Prompt references <Picture N> / @ImageN, but no image was attached in first_frame, last_frame, pose_continuation_image, or reference_images. ' +
      'Attach the image path(s) in reference_images / pose_continuation_image / first_frame, or remove <Picture 1> for text-to-video.'
    );
  }

  return {
    variant,
    loraArgs: cliArgs,
    files,
    requestLoras,
    payload: {
      model: 'minimax-h3',
      prompt: finalPrompt,
      size,
      seconds,
      ...(steps !== undefined ? { steps } : {}),
      ...(negativePrompt ? { negative_prompt: negativePrompt } : {}),
      ...(requestLoras.length ? { loras: requestLoras } : {}),
      ...(Object.keys(gufo).length ? { gufo } : {})
    }
  };
}

/**
 * Locate the Gufo repo root containing `tools/vision/track_faces.py` (needed by
 * `gufo.exe` when `face_refine` is enabled; `FindTrackerScript()` walks up
 * from `cwd`).
 */
export function resolveGufoCwd(gufoExe) {
  const candidates = [];
  if (gufoExe) {
    let cur = path.dirname(path.resolve(gufoExe));
    for (let i = 0; i < 6; i++) {
      candidates.push(cur);
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
  }
  if (process.env.RISRIGPT_GUFO_ROOT) candidates.push(process.env.RISRIGPT_GUFO_ROOT);
  if (process.platform === 'win32') candidates.push('C:\\AI\\gufo');
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, 'tools', 'vision', 'track_faces.py'))) {
      return dir;
    }
  }
  return gufoExe ? path.dirname(path.resolve(gufoExe)) : undefined;
}

/** Start `gufo.exe serve video` one-shot and wait until /ready answers 200. */
export async function startVideoServer({ variant = 'original', s3Corrector = false, loraArgs = [], musicModelDir = null, timeoutMs = 300000, reporter = null } = {}) {
  const vcfg = resolveVideoConfig();
  if (!fs.existsSync(vcfg.gufoExe)) {
    throw new PolicyError(`gufo video server not found at "${vcfg.gufoExe}" (set RISRIGPT_VIDEO_EXE or Video model script in Settings).`);
  }
  if (!fs.existsSync(path.join(vcfg.modelDir, 'model_index.json'))) {
    throw new PolicyError(`MiniMax H3 model not found at "${vcfg.modelDir}" (set RISRIGPT_VIDEO_MODEL_DIR or Video model script in Settings).`);
  }
  const manifest = variant === 's3' ? vcfg.manifestS3 : vcfg.manifestOrig;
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
  if (s3Corrector !== true) args.push('--no-s3-corrector');
  if (musicModelDir) args.push('--music-model', musicModelDir);
  for (const entry of loraArgs) args.push('--lora', entry);

  reporter?.progress({ phase: 'loading', progress: 5, status: musicModelDir ? 'Starting MiniMax H3 + ACE-Music server…' : 'Starting MiniMax H3 video server…' });
  reporter?.log(`[video] Spawning ${path.basename(vcfg.gufoExe)} on port ${port} (${variant}${s3Corrector === true ? ', +s3-corrector' : ', --no-s3-corrector'}${musicModelDir ? ', +ace-music' : ''})`);

  const gufoCwd = resolveGufoCwd(vcfg.gufoExe);
  const child = spawnExecutable(vcfg.gufoExe, args, {
    ...(gufoCwd ? { cwd: gufoCwd } : {}),
    env: envWithFfmpeg(),
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true
  });
  setActiveGpuChild(child);
  let stderrTail = '';
  pipeLines(child.stderr, (line) => {
    stderrTail = `${stderrTail}\n${line}`.slice(-4000);
    reporter?.log(line);
  });
  pipeLines(child.stdout, (line) => {
    reporter?.log(line);
  });

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (reporter?.signal?.aborted) {
      await killChild(child);
      throw makeAbortError();
    }
    if (child.exitCode !== null) {
      throw new Error(`gufo video server exited (code ${child.exitCode}). ${stderrTail.slice(-800)}`);
    }
    try {
      const { status } = await httpGetJson(port, '/ready');
      if (status === 200) {
        reporter?.log('[video] Video server ready.');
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

export async function submitVideoJob(port, { payload, files }, reporter = null) {
  reporter?.progress({ phase: 'queued', progress: 10, status: 'Submitting video job…' });
  reporter?.log('[video] Submitting POST /v1/videos…');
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
  reporter?.log(`[video] Job accepted: ${job.id}`);
  return job.id;
}

function resolveResume(ctrl) {
  const w = ctrl?.resumeWaiter;
  if (w) {
    ctrl.resumeWaiter = null;
    w.resolve();
  }
}

function waitForResume(ctrl, signal = null, child = null) {
  if (signal?.aborted) return Promise.reject(makeAbortError());
  if (child && child.exitCode !== null) {
    return Promise.reject(new Error(`gufo video server exited unexpectedly while paused (code ${child.exitCode}).`));
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      if (ctrl?.resumeWaiter?.resolve === finishOk) ctrl.resumeWaiter = null;
      signal?.removeEventListener('abort', onAbort);
      child?.off('exit', onChildExit);
    };
    const finishOk = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };
    const finishErr = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };
    const onAbort = () => finishErr(makeAbortError());
    const onChildExit = (code) => {
      finishErr(new Error(`gufo video server exited unexpectedly while paused (code ${code ?? 'unknown'}).`));
    };
    ctrl.resumeWaiter = { resolve: finishOk, reject: finishErr };
    signal?.addEventListener('abort', onAbort, { once: true });
    child?.on('exit', onChildExit);
  });
}

export async function pollVideoJob(port, jobId, child, reporter = null, ctrl = null) {
  const pollPath = `/v1/videos/${encodeURIComponent(jobId)}`;
  const pausePath = `${pollPath}/pause`;
  const resumePath = `${pollPath}/resume`;
  const startedAt = Date.now();
  let lastLogSig = '';
  let pauseSent = false;
  if (ctrl) {
    ctrl.port = port;
    ctrl.jobId = jobId;
    ctrl.child = child;
    ctrl.pauseSent = false;
  }

  while (true) {
    if (reporter?.signal?.aborted) {
      reporter.log(`[video] Cancelling job ${jobId}…`);
      await httpDelete(port, pollPath);
      throw makeAbortError();
    }
    if (child && child.exitCode !== null) {
      throw new Error(`gufo video server exited unexpectedly during job ${jobId} (code ${child.exitCode}).`);
    }

    if (ctrl?.pauseMode === 'now' && !pauseSent && !ctrl.pauseSent) {
      pauseSent = true;
      ctrl.pauseSent = true;
      try {
        const pr = await httpPostEmpty(port, pausePath);
        if (pr.status < 200 || pr.status >= 300) {
          reporter?.log(`[video] Pause request returned HTTP ${pr.status}: ${pr.text.slice(0, 200)}`);
          pauseSent = false;
          ctrl.pauseSent = false;
        }
      } catch (err) {
        reporter?.log(`[video] Pause request error: ${err.message}`);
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
      reporter?.log(`[video] ${jobId}: ${stageLabel} (${pct}%)`);
    }

    if (jobStatus === 'paused') {
      if (ctrl?.pauseMode === 'now') {
        ctrl.pauseState = 'paused_gufo';
        reporter?.log(`[video] Job ${jobId} paused in gufo engine at ${stageLabel} (${pct}%). Waiting for Resume…`);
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
            reporter?.log(`[video] Cancelling paused job ${jobId}…`);
            await httpDelete(port, pollPath);
          }
          throw e;
        }
      }
      if (reporter?.signal?.aborted) {
        reporter.log(`[video] Cancelling paused job ${jobId}…`);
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
      reporter?.log(`[video] Resumed job ${jobId} from gufo checkpoint.`);
      reporter?.progress({
        phase: 'generating',
        progress: Math.max(10, Math.min(96, pct)),
        status: 'Resumed from checkpoint…',
        stage,
        step,
        total,
        job_id: jobId,
        elapsed_ms: elapsedMs,
        eta_ms: etaMs,
        pause_mode: ctrl?.pauseMode || null,
        pause_state: ctrl?.pauseState || 'running'
      });
      continue;
    }

    if (jobStatus === 'cancelled') {
      throw makeAbortError();
    }

    if (ctrl && ctrl.pauseState === 'resuming') {
      ctrl.pauseState = 'running';
    }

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
      throw new Error(json?.error?.message || 'Video generation failed.');
    }
    const pollSleepMs = ctrl?.pauseState === 'pausing_now' ? 400 : 1500;
    try {
      await abortableSleep(pollSleepMs, reporter?.signal);
    } catch (e) {
      reporter?.log(`[video] Cancelling job ${jobId}…`);
      await httpDelete(port, pollPath);
      throw e;
    }
  }
}

export function downloadVideoContent(port, jobId, outAbs, reporter = null) {
  const contentPath = `/v1/videos/${encodeURIComponent(jobId)}/content`;
  fs.mkdirSync(path.dirname(outAbs), { recursive: true });
  reporter?.progress({ phase: 'saving', progress: 98, status: 'Saving MP4…' });
  reporter?.log(`[video] Downloading ${contentPath} -> ${path.basename(outAbs)}`);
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
          if (!bytes) return reject(new Error('Downloaded video file was empty.'));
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

async function runVideoJob(reqSpec, outRel, toolName = 'generate_video') {
  const absOut = resolvePath(outRel, { mustExist: false });
  const { scopeKey, conversationId } = await currentBatchScope();
  const reporter = await createProgressReporter(toolName);
  const ctrlKey = reporter.callId || `vid-${stamp()}-${Math.random().toString(36).slice(2, 7)}`;
  const ctrl = {
    callId: ctrlKey,
    conversationId,
    scopeKey,
    isBatch: false,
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
  activeVideoRuns.set(ctrlKey, ctrl);
  reporter.progress({
    phase: 'starting',
    progress: 2,
    status: 'Preparing video job…',
    prompts: [{
      kind: 'single',
      label: toolName === 'edit_video' ? 'Edit Video Prompt' : 'Video Prompt',
      seconds: reqSpec.payload.seconds,
      prompt: reqSpec.payload.prompt,
      negative_prompt: reqSpec.payload.negative_prompt || ''
    }],
    prompt_meta: {
      mode: toolName,
      size: reqSpec.payload.size,
      segment_count: 1,
      total_seconds: reqSpec.payload.seconds
    }
  });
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
        reporter: jobReporter
      });
      ctrl.child = child;
      ctrl.port = port;
      try {
        const jobId = await submitVideoJob(port, reqSpec, jobReporter);
        ctrl.jobId = jobId;
        await pollVideoJob(port, jobId, child, jobReporter, ctrl);
        ctrl.jobId = null;
        const bytes = await downloadVideoContent(port, jobId, absOut, jobReporter);
        recordLastVideo(absOut);
        reporter.progress({ phase: 'done', progress: 100, pause_mode: null, pause_state: 'done', status: 'Completed' });
        reporter.log(`[video] Saved ${outRel} (${Math.round(bytes / 1024)} KB)`);
        return { abs: absOut, rel: outRel, bytes, jobId };
      } finally {
        ctrl.jobId = null;
        ctrl.port = null;
        ctrl.child = null;
        await killChild(child);
      }
    }, { onLog: (line) => reporter.log(line), signal: reporter.signal });
  } finally {
    activeVideoRuns.delete(ctrlKey);
    reporter.flush();
  }
}

function upscaledVideoName(absSrc, scaleNum) {
  const base = path.basename(absSrc).replace(/\.(mp4|webm|mov|mkv|avi)$/i, '');
  const dir = path.dirname(absSrc);
  let rel = `${base}-upscaled-${scaleNum}x.mp4`;
  if (fs.existsSync(path.join(dir, rel))) rel = `${base}-upscaled-${scaleNum}x-${stamp()}.mp4`;
  return { dir, rel };
}

export function assertUpscalerReady() {
  const gufoExe = resolveVideoConfig().gufoExe;
  if (!fs.existsSync(gufoExe)) {
    throw new PolicyError(`gufo exe not found at "${gufoExe}" (set RISRIGPT_VIDEO_EXE).`);
  }
  const upscalerDir = (process.env.RISRIGPT_UPSCALER_DIR || '').trim() || UPSCALER_DIR;
  if (!fs.existsSync(upscalerDir)) {
    throw new PolicyError(`SeedVR2 weights not found in "${upscalerDir}" (set RISRIGPT_UPSCALER_DIR).`);
  }
  const diT = fs.readdirSync(upscalerDir).find((f) => /^seedvr2_.*\.safetensors$/i.test(f));
  const vae = fs.readdirSync(upscalerDir).find((f) => /vae.*\.safetensors$/i.test(f));
  if (!diT || !vae) {
    throw new PolicyError(`SeedVR2 weights not found in "${upscalerDir}" (set RISRIGPT_UPSCALER_DIR).`);
  }
  return { gufoExe, upscalerDir };
}

/**
 * Execute one SeedVR2 video upscale (`gufo.exe video ...`). Caller must already hold
 * `withGpuExclusive()` (and have stopped any competing VRAM server).
 */
export async function runUpscaleVideoOnce({ srcAbs, model = '3b', scale = 2, targetHeight = 0, steps = 0, seed, outDir, outRel, reporter = null }) {
  if (!fs.existsSync(srcAbs)) throw new PolicyError(`Input video not found: "${srcAbs}".`);
  const { gufoExe, upscalerDir } = assertUpscalerReady();

  const variant = str(model).trim().toLowerCase() === '7b' ? 'seedvr2-7b' : 'seedvr2-3b';
  const scaleNum = Number(scale) === 4 ? 4 : 2;
  const out = outRel ? { dir: outDir || path.dirname(srcAbs), rel: outRel } : upscaledVideoName(srcAbs, scaleNum);
  const outAbs = path.join(out.dir, out.rel);

  const args = [
    'video', '--profile',
    '--model', upscalerDir,
    '--preset', `${scaleNum}x`,
    '--reference-video', srcAbs,
    '--output', outAbs
  ];
  const hNum = Number(targetHeight);
  if (Number.isFinite(hNum) && hNum > 0) args.push('--output-height', String(Math.floor(hNum)));
  const stepsNum = Number(steps);
  if (Number.isFinite(stepsNum) && stepsNum > 0) args.push('--steps', String(Math.floor(stepsNum)));
  const seedNum = Number(seed);
  if (seed !== undefined && seed !== null && seed !== '' && Number.isFinite(seedNum)) {
    args.push('--seed', String(Math.floor(seedNum)));
  }
  args.push(variant);

  fs.mkdirSync(out.dir, { recursive: true });
  reporter?.progress({ phase: 'upscaling', progress: 10, status: `Running SeedVR2 ${variant} (${scaleNum}x)…` });
  reporter?.log(`[upscale] Spawning SeedVR2 ${variant} (${scaleNum}x)`);

  const child = spawnExecutable(gufoExe, args, {
    env: envWithFfmpeg(),
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true
  });
  setActiveGpuChild(child);
  let stderrTail = '';
  let cancelled = false;

  const handleLine = (line) => {
    reporter?.log(line);
    const mPct = /(\d{1,3})%/.exec(line);
    const mFrac = /(\d+)\s*\/\s*(\d+)/.exec(line);
    if (mPct) {
      const pct = Math.max(10, Math.min(98, parseInt(mPct[1], 10)));
      reporter?.progress({ phase: 'upscaling', progress: pct, status: `Upscaling (${pct}%)` });
    } else if (mFrac) {
      const num = parseInt(mFrac[1], 10);
      const den = parseInt(mFrac[2], 10);
      if (den > 0) {
        const pct = Math.max(10, Math.min(98, Math.round((num * 100) / den)));
        reporter?.progress({ phase: 'upscaling', progress: pct, status: `Upscaling (${num}/${den})` });
      }
    }
  };

  pipeLines(child.stderr, (line) => {
    stderrTail = `${stderrTail}\n${line}`.slice(-4000);
    handleLine(line);
  });
  pipeLines(child.stdout, handleLine);

  const onAbort = () => {
    cancelled = true;
    reporter?.log('[upscale] Cancelling SeedVR2 upscale…');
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
    throw new Error(`SeedVR2 ${variant} video upscale failed (exit ${code}). ${stderrTail.slice(-800)}`);
  }
  recordLastVideo(outAbs);
  reporter?.progress({ phase: 'done', progress: 100, status: 'Completed' });
  return { abs: outAbs, rel: out.rel, bytes: fs.statSync(outAbs).size, scale: scaleNum, variant };
}

/**
 * One-shot SeedVR2 video upscale (`gufo.exe video --profile --model <seedvr2>
 * --preset 2x|4x --reference-video <in> --output <out> seedvr2-3b|seedvr2-7b`).
 */
export async function upscaleVideo({ srcAbs, model = '3b', scale = 2, targetHeight = 0, steps = 0, seed, outDir, outRel, reporter = null }) {
  if (!fs.existsSync(srcAbs)) throw new PolicyError(`Input video not found: "${srcAbs}".`);
  assertUpscalerReady();
  return withGpuExclusive(
    () => runUpscaleVideoOnce({ srcAbs, model, scale, targetHeight, steps, seed, outDir, outRel, reporter }),
    { onLog: (line) => reporter?.log(line), signal: reporter?.signal }
  );
}

const VIDEO_FILE_EXTS = new Set(['.mp4', '.webm', '.mov', '.mkv', '.avi', '.m4v']);
const IMAGE_OUT_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp']);
const lastVideoByWorkdir = new Map();

export function recordLastVideo(absPath) {
  if (!absPath) return;
  try {
    const workdir = resolvePath('.', { mustExist: true });
    lastVideoByWorkdir.set(path.resolve(workdir), absPath);
  } catch {
    lastVideoByWorkdir.set(path.resolve(path.dirname(absPath)), absPath);
  }
}

function findLatestVideoInDir(dir) {
  let newest = null;
  let newestMtime = -1;
  for (const d of [dir, path.join(dir, 'ai_videos'), path.join(dir, 'uploaded')]) {
    try {
      for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
        if (!ent.isFile()) continue;
        if (!VIDEO_FILE_EXTS.has(path.extname(ent.name).toLowerCase())) continue;
        const full = path.join(d, ent.name);
        try {
          const st = fs.statSync(full);
          if (st.mtimeMs > newestMtime) {
            newestMtime = st.mtimeMs;
            newest = full;
          }
        } catch { /* ignore */ }
      }
    } catch { /* ignore */ }
  }
  return { path: newest, mtimeMs: newestMtime };
}

function resolveTargetVideo(videoArg) {
  const explicit = str(videoArg).trim();
  if (explicit) {
    const abs = resolvePath(explicit, { mustExist: true });
    const st = fs.statSync(abs);
    if (!st.isFile()) throw new PolicyError(`Video path "${explicit}" is not a file.`);
    return abs;
  }
  const workdir = path.resolve(resolvePath('.', { mustExist: true }));
  const tracked = lastVideoByWorkdir.get(workdir);
  let trackedMtime = -1;
  if (tracked && fs.existsSync(tracked)) {
    try {
      const st = fs.statSync(tracked);
      if (st.isFile()) trackedMtime = st.mtimeMs;
    } catch { /* ignore */ }
  }
  const latestInDir = findLatestVideoInDir(workdir);
  if (latestInDir.path && latestInDir.mtimeMs > trackedMtime) return latestInDir.path;
  if (trackedMtime >= 0) return tracked;
  if (latestInDir.path) return latestInDir.path;
  throw new PolicyError('No video found in the chat folder. Pass "video" or generate/add a video first.');
}

export function runFfmpeg(args) {
  return new Promise((resolve, reject) => {
    const child = spawn('ffmpeg', args, {
      env: envWithFfmpeg(),
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: true
    });
    let stderr = '';
    child.stderr.on('data', (chunk) => {
      stderr = `${stderr}${chunk.toString('utf8')}`.slice(-2000);
    });
    child.on('error', (err) => {
      if (err?.code === 'ENOENT') {
        reject(new PolicyError('ffmpeg.exe not found on PATH or in WinGet Gyan.FFmpeg packages.'));
      } else {
        reject(err);
      }
    });
    child.on('exit', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`ffmpeg exited with code ${code}${stderr ? `: ${stderr.trim()}` : ''}`));
    });
  });
}

function runPythonArgs(args) {
  const candidates = process.platform === 'win32' ? ['python', 'python3'] : ['python3', 'python'];
  const tryOne = (idx) => new Promise((resolve, reject) => {
    if (idx >= candidates.length) return reject(new Error('python not found'));
    let child;
    try {
      child = spawn(candidates[idx], args, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
    } catch (e) {
      if (e?.code === 'ENOENT') return tryOne(idx + 1).then(resolve, reject);
      return reject(e);
    }
    let stderr = '';
    child.stderr.on('data', (chunk) => {
      stderr = `${stderr}${chunk.toString('utf8')}`.slice(-1000);
    });
    child.on('error', (err) => {
      if (err?.code === 'ENOENT') tryOne(idx + 1).then(resolve, reject);
      else reject(err);
    });
    child.on('exit', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`python exited with code ${code}${stderr ? `: ${stderr.trim()}` : ''}`));
    });
  });
  return tryOne(0);
}

/** Coerce any image output path to lossless `.png` (never lossy `.jpg`/`.jpeg`/`.webp`). */
function coerceLosslessPngPath(outPath, fallbackRel) {
  const raw = str(outPath).trim();
  if (!raw) return fallbackRel;
  const ext = path.extname(raw).toLowerCase();
  if (ext === '.png') return raw;
  if (IMAGE_OUT_EXTS.has(ext)) return `${raw.slice(0, -ext.length)}.png`;
  return `${raw}.png`;
}

/** Normalize intermediate clip codec option ('none' | 'crf10' | 'ffv1'). */
function normalizeIntermediateCodec(raw) {
  if (raw === undefined || raw === null || raw === false || raw === '') return 'none';
  if (raw === true) return 'crf10';
  const s = str(raw).trim().toLowerCase().replace(/[\s_-]+/g, '');
  if (!s || s === 'none' || s === 'off' || s === 'false') return 'none';
  if (s === 'crf10' || s === 'nearlossless' || s === 'h264crf10' || s === 'x264crf10') return 'crf10';
  if (s === 'ffv1' || s === 'lossless' || s === 'mkvffv1') return 'ffv1';
  throw new PolicyError(`Unknown intermediate_codec "${raw}". Use "none", "crf10" (-crf 10 MP4), or "ffv1" (-c:v ffv1 lossless MKV).`);
}

/** Encode flags for near-lossless intermediate clip export (-crf 10 or -c:v ffv1). */
function intermediateEncodeArgs(codec, { hasAudio = true, audioMode = 'auto' } = {}) {
  if (codec === 'ffv1') {
    const audioArgs = !hasAudio
      ? ['-an']
      : (audioMode === 'pcm' ? ['-c:a', 'pcm_s16le'] : ['-c:a', 'copy']);
    return ['-c:v', 'ffv1', '-level', '3', '-g', '1', '-slicecrc', '1', ...audioArgs];
  }
  const audioArgs = hasAudio ? ['-c:a', 'aac', '-b:a', '192k'] : ['-an'];
  return ['-c:v', 'libx264', '-preset', 'medium', '-crf', '10', '-pix_fmt', 'yuv420p', ...audioArgs];
}

/**
 * Restore color balance (float32 LAB Reinhard anchor match), dark/flat-region DCT deblocking,
 * and halo-free micro-detail on an extracted PNG frame in place. Falls back cleanly to FFmpeg
 * weak deblock + gradfun debanding if Python/OpenCV is unavailable.
 */
export async function restoreExtractedFrame({ frameAbs, anchorAbs, isChain = true } = {}) {
  if (!frameAbs || !fs.existsSync(frameAbs)) return { restored: false, method: 'none' };
  if (anchorAbs && fs.existsSync(anchorAbs) && fs.existsSync(FRAME_RESTORE_SCRIPT)) {
    try {
      await runPythonArgs([FRAME_RESTORE_SCRIPT, frameAbs, anchorAbs, isChain ? 'chain' : 'standalone']);
      return { restored: true, method: 'lab+detail' };
    } catch { /* fall through to lightweight ffmpeg deblock + deband fallback */ }
  }
  const tmpSwap = `${frameAbs}.tmp-${stamp()}.png`;
  try {
    await runFfmpeg([
      '-y', '-hide_banner', '-loglevel', 'error',
      '-i', frameAbs,
      '-vf', 'deblock=filter=weak:block=8,gradfun=strength=1.2:radius=8',
      '-c:v', 'png', '-compression_level', '3',
      tmpSwap
    ]);
    if (fs.existsSync(tmpSwap) && fs.statSync(tmpSwap).size > 0) {
      fs.copyFileSync(tmpSwap, frameAbs);
      return { restored: true, method: 'ffmpeg-deblock' };
    }
  } catch { /* keep original frame untouched if fallback fails */ } finally {
    try { fs.unlinkSync(tmpSwap); } catch {}
  }
  return { restored: false, method: 'raw' };
}

export async function extractVideoFrame({ video, which, path: outPath, anchor, restore = true } = {}) {
  const mode = which === 'last' ? 'last' : 'first';
  const srcAbs = resolveTargetVideo(video);
  const workdir = path.resolve(resolvePath('.', { mustExist: true }));
  const srcBase = path.basename(srcAbs, path.extname(srcAbs)).replace(/[^A-Za-z0-9._-]+/g, '_') || 'video';
  // Always save extracted / handoff frames as lossless .png (never lossy .jpg/.jpeg).
  const relOut = coerceLosslessPngPath(outPath, `.tmp/${srcBase}-${mode}-frame-${stamp()}-${Math.random().toString(36).slice(2, 6)}.png`);
  const outAbs = resolvePath(relOut, { mustExist: false });
  fs.mkdirSync(path.dirname(outAbs), { recursive: true });

  const pngFlagsDeblock = [
    '-vf', 'deblock=filter=weak:block=8,scale=flags=bicubic+accurate_rnd+full_chroma_int+full_chroma_inp',
    '-c:v', 'png', '-compression_level', '3'
  ];
  const pngFlagsPlain = [
    '-sws_flags', 'bicubic+accurate_rnd+full_chroma_int+full_chroma_inp',
    '-c:v', 'png', '-compression_level', '3'
  ];
  const runPngExtract = async (inputArgs, frameLimitArgs, targetAbs) => {
    try {
      await runFfmpeg(['-y', '-hide_banner', '-loglevel', 'error', ...inputArgs, ...frameLimitArgs, ...pngFlagsDeblock, targetAbs]);
    } catch {
      await runFfmpeg(['-y', '-hide_banner', '-loglevel', 'error', ...inputArgs, ...frameLimitArgs, ...pngFlagsPlain, targetAbs]);
    }
  };

  if (mode === 'first') {
    await runPngExtract(['-i', srcAbs], ['-frames:v', '1'], outAbs);
  } else {
    try {
      await runPngExtract(['-sseof', '-1', '-i', srcAbs], ['-update', '1'], outAbs);
    } catch {
      await runPngExtract(['-i', srcAbs], ['-update', '1'], outAbs);
    }
    if (!fs.existsSync(outAbs) || fs.statSync(outAbs).size === 0) {
      await runPngExtract(['-i', srcAbs], ['-update', '1'], outAbs);
    }
  }

  if (!fs.existsSync(outAbs) || fs.statSync(outAbs).size === 0) {
    throw new Error(`Could not extract ${mode} frame from "${path.basename(srcAbs)}".`);
  }

  let restoreInfo = { restored: false, method: 'raw' };
  if (mode === 'last' && restore !== false) {
    const explicitAnchor = str(anchor).trim();
    if (explicitAnchor) {
      const anchorAbs = resolvePath(explicitAnchor, { mustExist: true });
      restoreInfo = await restoreExtractedFrame({ frameAbs: outAbs, anchorAbs, isChain: true });
    } else {
      const selfAnchorAbs = resolvePath(`.tmp/self-anchor-${stamp()}-${Math.random().toString(36).slice(2, 7)}.png`, { mustExist: false });
      try {
        await runPngExtract(['-i', srcAbs], ['-frames:v', '1'], selfAnchorAbs);
        if (fs.existsSync(selfAnchorAbs) && fs.statSync(selfAnchorAbs).size > 0) {
          restoreInfo = await restoreExtractedFrame({ frameAbs: outAbs, anchorAbs: selfAnchorAbs, isChain: false });
        }
      } catch { /* ignore self-anchor failures */ } finally {
        try { fs.unlinkSync(selfAnchorAbs); } catch {}
      }
    }
  }

  const srcRel = path.relative(workdir, srcAbs).replace(/\\/g, '/') || path.basename(srcAbs);
  const outRel = path.relative(workdir, outAbs).replace(/\\/g, '/') || path.basename(outAbs);
  return {
    which: mode,
    srcAbs,
    srcRel,
    outAbs,
    outRel,
    restored: restoreInfo.restored,
    restoreMethod: restoreInfo.method,
    bytes: fs.statSync(outAbs).size
  };
}

/** Probe video stream dimensions and audio presence with ffprobe (best-effort; null if unavailable). */
export function probeVideoStream(absPath) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (val) => { if (!settled) { settled = true; resolve(val); } };
    let child;
    try {
      child = spawn('ffprobe', [
        '-v', 'quiet', '-print_format', 'json', '-show_streams', '-show_format', absPath
      ], { env: envWithFfmpeg(), stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
    } catch {
      return finish(null);
    }
    let out = '';
    child.stdout.on('data', (chunk) => {
      out += chunk.toString('utf8');
      if (out.length > 262144) out = out.slice(0, 262144);
    });
    child.on('error', () => finish(null));
    child.on('exit', (code) => {
      if (code !== 0 || !out.trim()) return finish(null);
      try {
        const parsed = JSON.parse(out);
        const streams = Array.isArray(parsed.streams) ? parsed.streams : [];
        const v = streams.find((s) => s.codec_type === 'video');
        if (!v || !Number(v.width) || !Number(v.height)) return finish(null);
        const hasAudio = streams.some((s) => s.codec_type === 'audio');
        const dur = Number(v.duration) || Number(parsed.format?.duration) || 0;
        finish({
          width: Number(v.width),
          height: Number(v.height),
          codec: str(v.codec_name).toLowerCase(),
          pixFmt: str(v.pix_fmt).toLowerCase(),
          hasAudio,
          duration: Number.isFinite(dur) ? dur : 0
        });
      } catch {
        finish(null);
      }
    });
  });
}

/**
 * Export an intermediate clip via FFmpeg with a near-lossless / lossless setting
 * (`-crf 10` MP4 or `-c:v ffv1` MKV) so frame extraction and pre-merge steps avoid
 * generational macroblocking before final stitched MP4 compression.
 */
export async function exportIntermediateClip({ src, path: outPath, codec = 'crf10', vf = '', fps } = {}) {
  const mode = normalizeIntermediateCodec(codec === 'none' ? 'crf10' : codec);
  const activeCodec = mode === 'ffv1' ? 'ffv1' : 'crf10';
  const srcAbs = resolveTargetVideo(src);
  const workdir = path.resolve(resolvePath('.', { mustExist: true }));
  const srcBase = path.basename(srcAbs, path.extname(srcAbs)).replace(/[^A-Za-z0-9._-]+/g, '_') || 'clip';
  const targetExt = activeCodec === 'ffv1' ? '.mkv' : '.mp4';
  let relOut = str(outPath).trim() || `.tmp/${srcBase}-intermediate-${stamp()}${targetExt}`;
  if (activeCodec === 'ffv1') {
    if (!/\.(mkv|avi)$/i.test(relOut)) relOut = `${relOut.replace(/\.[^/.]+$/, '')}.mkv`;
  } else if (!/\.(mp4|mkv)$/i.test(relOut)) {
    relOut = `${relOut.replace(/\.[^/.]+$/, '')}.mp4`;
  }
  const outAbs = resolvePath(relOut, { mustExist: false });
  fs.mkdirSync(path.dirname(outAbs), { recursive: true });

  const info = await probeVideoStream(srcAbs);
  const hasAudio = info ? info.hasAudio : false;
  const vfArgs = str(vf).trim() ? ['-vf', str(vf).trim()] : [];
  const fpsArgs = Number.isFinite(Number(fps)) && Number(fps) > 0 ? ['-r', String(Number(fps))] : [];
  const common = [
    '-y', '-hide_banner', '-loglevel', 'error',
    '-i', srcAbs,
    ...vfArgs,
    ...fpsArgs,
    '-sws_flags', 'bicubic+accurate_rnd+full_chroma_int+full_chroma_inp',
    '-map', '0:v:0',
    ...(hasAudio ? ['-map', '0:a?'] : [])
  ];

  const encArgs = intermediateEncodeArgs(activeCodec, { hasAudio, audioMode: 'auto' });
  try {
    await runFfmpeg([...common, ...encArgs, ...(activeCodec === 'crf10' ? ['-movflags', '+faststart'] : []), outAbs]);
  } catch (err) {
    if (activeCodec === 'ffv1' && hasAudio) {
      const pcmArgs = intermediateEncodeArgs('ffv1', { hasAudio: true, audioMode: 'pcm' });
      await runFfmpeg([...common, ...pcmArgs, outAbs]);
    } else {
      throw err;
    }
  }
  if (!fs.existsSync(outAbs) || fs.statSync(outAbs).size === 0) {
    throw new Error(`Failed to export ${activeCodec} intermediate clip from "${path.basename(srcAbs)}".`);
  }
  const outRel = path.relative(workdir, outAbs).replace(/\\/g, '/') || path.basename(outAbs);
  return {
    abs: outAbs,
    rel: outRel,
    codec: activeCodec,
    bytes: fs.statSync(outAbs).size
  };
}

/**
 * Merge 1+ video files sequentially into one combined video.
 * - Intermediate exports (`intermediate=true` or `intermediateCodec` `'crf10'|'ffv1'`): export with
 *   near-lossless `-crf 10` MP4 or lossless `-c:v ffv1` MKV.
 * - Final stitched output (`intermediate=false`, default): stream-copies uniform H.264/yuv420p MP4
 *   clips or compresses the final stitched sequence to standard MP4 (`-crf 18`, `-pix_fmt yuv420p`).
 */
export async function mergeVideoFiles({
  videos,
  path: outPath,
  reencode = false,
  intermediateCodec = 'none',
  intermediate = false,
  crf
} = {}) {
  const rawList = Array.isArray(videos) ? videos.map((v) => str(v).trim()).filter(Boolean) : [];
  if (!rawList.length) {
    throw new PolicyError('Pass at least 2 video paths in "videos" to merge.');
  }
  const interMode = normalizeIntermediateCodec(intermediateCodec);
  const targetInter = intermediate ? (interMode === 'none' ? 'crf10' : interMode) : 'none';
  const isIntermediateOut = targetInter !== 'none';
  const finalCrf = Number.isFinite(Number(crf)) ? Math.min(35, Math.max(0, Math.round(Number(crf)))) : 18;
  const workdir = path.resolve(resolvePath('.', { mustExist: true }));
  const absList = rawList.map((raw) => {
    const abs = resolvePath(raw, { mustExist: true });
    let st;
    try { st = fs.statSync(abs); } catch { st = null; }
    if (!st || !st.isFile()) {
      throw new PolicyError(`Video path "${raw}" is not a readable file.`);
    }
    return abs;
  });

  const mergeStamp = stamp();
  let relBase = str(outPath).trim() || (
    targetInter === 'ffv1'
      ? `ai_videos/merged-video-${mergeStamp}.mkv`
      : `ai_videos/merged-video-${mergeStamp}.mp4`
  );
  if (targetInter === 'ffv1') {
    if (!/\.(mkv|avi)$/i.test(relBase)) relBase = `${relBase.replace(/\.[^/.]+$/, '')}.mkv`;
  } else if (!VIDEO_FILE_EXTS.has(path.extname(relBase).toLowerCase())) {
    relBase = `${relBase}.mp4`;
  }
  const mergedAbs = resolvePath(relBase, { mustExist: false });
  fs.mkdirSync(path.dirname(mergedAbs), { recursive: true });

  const sameOutAsInput = absList.some((p) => path.resolve(p) === path.resolve(mergedAbs));
  const outExt = path.extname(mergedAbs) || (targetInter === 'ffv1' ? '.mkv' : '.mp4');
  const stageAbs = sameOutAsInput
    ? resolvePath(`.tmp/merge-out-${mergeStamp}${outExt}`, { mustExist: false })
    : mergedAbs;
  if (sameOutAsInput) fs.mkdirSync(path.dirname(stageAbs), { recursive: true });

  let method = 'copy';
  const cleanupFiles = [];
  if (sameOutAsInput) cleanupFiles.push(stageAbs);

  try {
    if (absList.length === 1) {
      if (isIntermediateOut) {
        await exportIntermediateClip({
          src: absList[0],
          path: path.relative(workdir, stageAbs),
          codec: targetInter
        });
        method = `intermediate-${targetInter}`;
      } else {
        const info = await probeVideoStream(absList[0]);
        const needFinalTranscode = reencode || !info || info.codec !== 'h264' || info.pixFmt !== 'yuv420p';
        if (!needFinalTranscode) {
          if (path.resolve(absList[0]) !== path.resolve(mergedAbs)) {
            fs.copyFileSync(absList[0], stageAbs);
          }
        } else {
          const hasAudio = !info || info.hasAudio;
          await runFfmpeg([
            '-y', '-hide_banner', '-loglevel', 'error', '-i', absList[0],
            '-sws_flags', 'bicubic+accurate_rnd+full_chroma_int+full_chroma_inp',
            '-c:v', 'libx264', '-preset', 'medium', '-crf', String(finalCrf), '-pix_fmt', 'yuv420p',
            ...(hasAudio ? ['-c:a', 'aac', '-b:a', '192k'] : ['-an']),
            '-movflags', '+faststart', stageAbs
          ]);
          method = `reencode-crf${finalCrf}`;
        }
      }
    } else {
      const listAbs = resolvePath(`.tmp/concat-${mergeStamp}.txt`, { mustExist: false });
      fs.mkdirSync(path.dirname(listAbs), { recursive: true });
      cleanupFiles.push(listAbs);
      const listContent = absList.map((abs) => `file '${abs.replace(/'/g, "'\\''")}'`).join('\n');
      fs.writeFileSync(listAbs, listContent, 'utf8');

      const infos = await Promise.all(absList.map((abs) => probeVideoStream(abs)));
      const allProbed = infos.every(Boolean);
      const uniform = allProbed && infos.every(
        (x) => x.width === infos[0].width && x.height === infos[0].height && x.hasAudio === infos[0].hasAudio
      );
      const mp4CompatibleInputs = !allProbed || infos.every((x) => x.codec === 'h264' && x.pixFmt === 'yuv420p');
      const allowStreamCopy = !reencode && !isIntermediateOut && (uniform || !allProbed) && (targetInter === 'ffv1' || mp4CompatibleInputs);

      let done = false;
      if (allowStreamCopy) {
        try {
          await runFfmpeg(['-y', '-hide_banner', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', listAbs, '-c', 'copy', '-movflags', '+faststart', stageAbs]);
          method = 'stream-copy';
          done = true;
        } catch { /* fall through to re-encode */ }
      }

      const finalVideoArgs = isIntermediateOut
        ? intermediateEncodeArgs(targetInter, { hasAudio: true, audioMode: 'auto' })
        : ['-c:v', 'libx264', '-preset', 'medium', '-crf', String(finalCrf), '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart'];

      if (!done && allProbed && infos[0].width > 0 && infos[0].height > 0) {
        const evenDim = (n) => Math.max(2, Math.floor(n / 2) * 2);
        const tw = evenDim(infos[0].width);
        const th = evenDim(infos[0].height);
        const anyAudio = infos.some((x) => x.hasAudio);
        const inputs = [];
        const filterParts = [];
        const concatInputs = [];
        for (let i = 0; i < absList.length; i++) {
          inputs.push('-i', absList[i]);
          const pixOut = targetInter === 'ffv1' ? (infos[i].pixFmt || 'yuv420p') : 'yuv420p';
          filterParts.push(
            `[${i}:v]scale=${tw}:${th}:flags=bicubic+accurate_rnd+full_chroma_int+full_chroma_inp:force_original_aspect_ratio=decrease,pad=${tw}:${th}:(ow-iw)/2:(oh-ih)/2,setsar=1,format=${pixOut}[v${i}]`
          );
          if (anyAudio) {
            if (infos[i].hasAudio) {
              filterParts.push(`[${i}:a]aformat=sample_fmts=fltp:sample_rates=44100:channel_layouts=stereo[a${i}]`);
            } else {
              const dur = Math.max(0.1, Number(infos[i].duration) || 1).toFixed(3);
              filterParts.push(`anullsrc=r=44100:cl=stereo:d=${dur}[a${i}]`);
            }
            concatInputs.push(`[v${i}][a${i}]`);
          } else {
            concatInputs.push(`[v${i}]`);
          }
        }
        filterParts.push(`${concatInputs.join('')}concat=n=${absList.length}:v=1:a=${anyAudio ? 1 : 0}[vout]${anyAudio ? '[aout]' : ''}`);
        const encBranchArgs = isIntermediateOut
          ? intermediateEncodeArgs(targetInter, { hasAudio: anyAudio, audioMode: 'pcm' })
          : [
              '-c:v', 'libx264', '-preset', 'medium', '-crf', String(finalCrf), '-pix_fmt', 'yuv420p',
              ...(anyAudio ? ['-c:a', 'aac', '-b:a', '192k'] : ['-an']),
              '-movflags', '+faststart'
            ];
        const ffArgs = [
          '-y', '-hide_banner', '-loglevel', 'error',
          ...inputs,
          '-filter_complex', filterParts.join(';'),
          '-map', '[vout]',
          ...(anyAudio ? ['-map', '[aout]'] : []),
          ...encBranchArgs,
          stageAbs
        ];
        try {
          await runFfmpeg(ffArgs);
          method = isIntermediateOut ? `intermediate-${targetInter}` : 'reencode';
          done = true;
        } catch { /* fallback below */ }
      }

      if (!done) {
        try {
          await runFfmpeg(['-y', '-hide_banner', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', listAbs, ...finalVideoArgs, stageAbs]);
          method = isIntermediateOut ? `intermediate-${targetInter}` : 'reencode';
        } catch {
          const silentArgs = isIntermediateOut
            ? intermediateEncodeArgs(targetInter, { hasAudio: false })
            : ['-c:v', 'libx264', '-preset', 'medium', '-crf', String(finalCrf), '-pix_fmt', 'yuv420p', '-an', '-movflags', '+faststart'];
          await runFfmpeg(['-y', '-hide_banner', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', listAbs, ...silentArgs, stageAbs]);
          method = isIntermediateOut ? `intermediate-${targetInter}-silent` : 'reencode-silent';
        }
      }
    }

    if (sameOutAsInput && path.resolve(stageAbs) !== path.resolve(mergedAbs)) {
      fs.copyFileSync(stageAbs, mergedAbs);
    }
  } finally {
    for (const f of cleanupFiles) {
      try { fs.unlinkSync(f); } catch {}
    }
  }

  recordLastVideo(mergedAbs);
  const rel = path.relative(workdir, mergedAbs).replace(/\\/g, '/') || relBase;
  return {
    abs: mergedAbs,
    rel,
    bytes: fs.statSync(mergedAbs).size,
    count: absList.length,
    method
  };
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

const BATCH_UPSCALE_PROPS = {
  upscale: { type: 'boolean', description: 'Upscale each clip with SeedVR2 before merging (default false; set true when requested).' },
  upscale_model: { type: 'string', enum: ['3b', '7b'], description: 'SeedVR2 model variant when upscale=true: "3b" (faster, default) or "7b" (more detail).' },
  upscale_scale: { type: 'number', enum: [2, 4], description: 'SeedVR2 upscale factor when upscale=true: 2 (default) or 4.' },
  upscale_target_height: { type: ['number', 'null'], description: 'Optional explicit output height in pixels when upscale=true (pass null if unused).' },
  upscale_steps: { type: ['number', 'null'], description: 'Optional SeedVR2 diffusion steps (1-50) when upscale=true (pass null for default).' },
  upscale_seed: { type: ['number', 'null'], description: 'Optional RNG seed when upscale=true (pass null for default).' }
};

const GUFO_VIDEO_EXTRA_PROPS = {
  lock_resolution: { type: 'boolean', description: 'If true with first_frame/last_frame, cover-crop keyframes to `size` instead of adapting aspect ratio (default false).' },
  active_blocks: { type: ['number', 'null'], description: 'Active DiT prefix blocks (integer 3-50, or null for all blocks / model default).' },
  reuse_interval: { type: ['number', 'null'], description: 'Denoiser step reuse interval (integer 1-32; 1 disables reuse; default 1).' },
  vae_fp32: { type: 'boolean', description: 'Force FP32 3D VAE Decoder (very slow; BF16 WMMA is default). Only set true when explicitly requested.' },
  ref_token_upscale: { type: 'boolean', description: 'Preserve High-Res Reference Latents (>=768px long edge). Disabled by default (false); set true when higher reference fidelity is needed.' },
  ref_min_long_edge: { type: 'number', description: 'Minimum long edge for Ref2VA reference images in pixels (integer 256-2048, default 768).' },
  ref_max_vision_tokens: { type: 'number', description: 'Total vision token budget across all Ref2VA references (integer 256-16384, default 4096).' },
  enable_teacache: { type: 'boolean', description: 'Enable TeaCache block skipping for faster generation (default: true). Pass false to disable.' },
  dense_attention: { type: 'boolean', description: 'Force Dense Attention every step (bypass sparse attention screening). Disabled by default (false); set true for higher quality.' },
  turbo: { type: 'boolean', description: 'Fast Turbo mode (default: false): attaches minimax_h3_turbo_v4_step600_ema.safetensors LoRA with steps=8 and cfg_scale=1.0.' },
  hf_detail_boost: { type: 'number', description: 'High-frequency velocity boost in late steps (0.0-2.0, default 0.18).' },
  hf_detail_start_ratio: { type: 'number', description: 'Normalized step ratio where HF boost begins (0.0-1.0, default 0.70).' },
  face_refine: { type: 'boolean', description: 'Run Face RoI refinement pass after decoding (default false).' },
  face_refine_denoise: { type: 'number', description: 'Denoise strength for Face RoI pass (0.05-0.95, default 0.45).' },
  face_refine_steps: { type: 'number', description: 'Steps for Face RoI refinement pass (integer 2-32, default 6).' },
  face_refine_size: { type: 'number', description: 'Crop resolution for Face RoI refinement pass (integer 128-1024, default 384).' }
};

const SINGLE_BATCH_ITEM_PROPS = {
  id: { type: ['string', 'null'], description: 'Optional clip label (e.g. "clip_1"; referenced later via $<id>_LAST_FRAME, $<id>_FIRST_FRAME, or $<id>_VIDEO; pass "" or null for none).' },
  prompt: { type: 'string', description: 'Required MiniMax H3 Ref2VA 6-section prompt plain text: "subject_definitions:\\n...\\n\\nsummary:\\n...\\n\\nretention_analysis:\\n...\\n\\ndetailed_description:\\n...\\n\\noverall_soundscape:\\n...\\n\\nnon_diegetic_music:\\n..." (no standalone item fields).' },
  reference_images: {
    oneOf: [{ type: 'array', items: { oneOf: [{ type: 'string' }, { type: 'number' }] } }, { type: 'null' }],
    description: 'Reference images (1-8). Each entry can be an image path, a video path (auto-extracts its lossless .png last frame), or an earlier batch serial index (e.g. 1, "#1", "$ITEM_1_LAST_FRAME", "$PREV_LAST_FRAME", "$<id>_LAST_FRAME"). Pass [] for none or null to inherit.'
  },
  first_frame: {
    oneOf: [{ type: 'string' }, { type: 'number' }, { type: 'null' }],
    description: 'Optional starting (FIRST) keyframe of the CURRENT video: image path, video path (auto-extracts its last frame as lossless .png), earlier batch serial index, or "" / null for none. Only anchors the first frame.'
  },
  first_frame_from_last_video: {
    type: 'boolean',
    description: 'Set the CURRENT video\'s FIRST (opening) frame by auto-extracting the last frame (lossless .png) of the last generated video (previous queued clip for #2+, or the last generated video in the chat folder for #1). Never sets last_frame.'
  },
  last_frame: {
    oneOf: [{ type: 'string' }, { type: 'number' }, { type: 'null' }],
    description: 'Optional ending (LAST) keyframe of the CURRENT video: image path, video path (auto-extracts its last frame as lossless .png), earlier batch serial index, or "" / null for none. Only anchors the ending frame; do NOT use this for continuing from the previous video\'s last frame (use first_frame or first_frame_from_last_video instead).'
  },
  last_frame_from_last_video: {
    type: 'boolean',
    description: 'Set the CURRENT video\'s LAST (ending) frame by auto-extracting the last frame (lossless .png) of the last generated video (previous queued clip for #2+, or the last generated video in the chat folder for #1). Separate from first_frame_from_last_video; never sets first_frame.'
  },
  pose_continuation_image: {
    oneOf: [{ type: 'string' }, { type: 'number' }, { type: 'null' }],
    description: 'Optional pose continuation reference: pass an image path, a video path (auto-extracts its lossless .png last frame), earlier batch serial index (e.g. 1, "#1", "$PREV_LAST_FRAME"), or "" / null for none. Attached as a reference image after reference_images.'
  },
  video: { type: ['string', 'null'], description: 'Optional source video path for edit mode (also supports "$PREV_VIDEO", "$ITEM_1_VIDEO", or "$<id>_VIDEO"; pass "" or null for none).' },
  path: { type: ['string', 'null'], description: 'Optional output MP4 save path ("" or null for default ai_videos/batch-video-<timestamp>-<index>.mp4).' },
  seconds: { type: ['number', 'null'], description: 'Duration in seconds (1, or 5..60.417; or null to inherit from process_video_batch).' },
  size: { type: ['string', 'null'], description: '"WIDTHxHEIGHT" resolution (multiples of 32, e.g. "320x576", "480x864", "512x512", "1344x768"; or null to inherit).' },
  steps: { type: ['number', 'null'], description: 'Denoising steps (3..1001; or null to inherit).' },
  cfg_scale: { type: ['number', 'null'], description: 'CFG scale (1.0..20.0; 1 disables CFG; or null to inherit).' },
  seed: { type: ['number', 'null'] },
  decode_audio: { type: ['boolean', 'null'] },
  negative_prompt: { type: ['string', 'null'] },
  loras: LORA_SCHEMA,
  enable_teacache: { type: ['boolean', 'null'] },
  turbo: { type: 'boolean', description: 'Optional Turbo LoRA fast mode (8 steps, cfg_scale=1.0; default false).' },
  vae_fp32: { type: 'boolean' },
  ref_token_upscale: { type: 'boolean' },
  dense_attention: { type: 'boolean' },
  face_refine: { type: 'boolean' },
  hf_detail_boost: { type: ['number', 'null'] },
  lock_resolution: { type: 'boolean' },
  restore_last_frame: { type: 'boolean', description: 'Color-correct and deblock extracted last frames from previous/video inputs (default true).' },
  variant: { type: ['string', 'null'], enum: ['original', 's3', null], description: 'Ref2VA manifest variant: "original" (Pruned BF16, default) or "s3" (Sulphur-3 INT8).' }
};

export function isVideoPath(raw) {
  const s = str(raw).trim();
  if (!s) return false;
  return VIDEO_FILE_EXTS.has(path.extname(s).toLowerCase());
}

/**
 * If `rawPath` points to a video file, extract its lossless `.png` last frame
 * (with optional anchor restoration); otherwise return the trimmed image path.
 */
async function resolveImageOrVideoLastFrame(rawPath, { anchor = null, restore = true } = {}) {
  const s = str(rawPath).trim();
  if (!s) return '';
  if (!isVideoPath(s)) return s;
  const f = await extractVideoFrame({ video: s, which: 'last', anchor, restore });
  return f.outAbs;
}

/**
 * Resolve any video-file paths inside `first_frame`, `last_frame`,
 * `pose_continuation_image`, and `reference_images`, as well as
 * `first_frame_from_last_video` / `last_frame_from_last_video`, into lossless
 * `.png` frames for standalone `generate_video` / `edit_video`.
 */
async function resolveStandaloneMediaInputs(args) {
  const out = { ...args };
  const restore = args.restore_last_frame !== false;
  out.first_frame = cleanOptionalString(out.first_frame);
  out.firstFrame = cleanOptionalString(out.firstFrame);
  const hasExplicitFf = !!(out.first_frame || out.firstFrame);
  if (out.first_frame) {
    out.first_frame = await resolveImageOrVideoLastFrame(out.first_frame, { restore });
  }
  if (out.firstFrame) {
    out.firstFrame = await resolveImageOrVideoLastFrame(out.firstFrame, { restore });
  }
  if (!hasExplicitFf && (out.first_frame_from_last_video === true || out.use_prev_last_frame === true)) {
    const f = await extractVideoFrame({ video: undefined, which: 'last', restore });
    out.first_frame = f.outAbs;
  }

  out.last_frame = cleanOptionalString(out.last_frame);
  out.lastFrame = cleanOptionalString(out.lastFrame);
  const hasExplicitLf = !!(out.last_frame || out.lastFrame);
  if (out.last_frame) {
    out.last_frame = await resolveImageOrVideoLastFrame(out.last_frame, { restore });
  }
  if (out.lastFrame) {
    out.lastFrame = await resolveImageOrVideoLastFrame(out.lastFrame, { restore });
  }
  if (!hasExplicitLf && out.last_frame_from_last_video === true) {
    const f = await extractVideoFrame({ video: undefined, which: 'last', restore });
    out.last_frame = f.outAbs;
  }

  const rawPose = cleanOptionalString(out.pose_continuation_image ?? out.pose_image ?? out.pose_continuation);
  if (rawPose) {
    out.pose_continuation_image = await resolveImageOrVideoLastFrame(rawPose, { restore });
    delete out.pose_image;
    delete out.pose_continuation;
  } else {
    out.pose_continuation_image = '';
    delete out.pose_image;
    delete out.pose_continuation;
  }
  const rawRefs = out.reference_images ?? out.ref_images;
  if (Array.isArray(rawRefs)) {
    const resolved = [];
    for (const r of rawRefs) {
      const cleaned = cleanOptionalString(r);
      if (cleaned) {
        resolved.push(await resolveImageOrVideoLastFrame(cleaned, { restore }));
      }
    }
    out.reference_images = resolved;
    delete out.ref_images;
  } else if (cleanOptionalString(rawRefs)) {
    out.reference_images = [await resolveImageOrVideoLastFrame(cleanOptionalString(rawRefs), { restore })];
    delete out.ref_images;
  } else {
    out.reference_images = [];
    delete out.ref_images;
  }
  return out;
}

/** Normalize per-item field aliases so stored batch items stay consistent. */
function normalizeVideoItemAliases(obj) {
  if (!obj || typeof obj !== 'object') return {};
  const out = { ...obj };
  if (out.size == null && out.resolution != null) out.size = out.resolution;
  if (out.seconds == null && out.duration != null) out.seconds = out.duration;
  if (out.cfg_scale == null && out.cfg != null) out.cfg_scale = out.cfg;
  if (out.reference_images == null && out.ref_images != null) out.reference_images = out.ref_images;
  if (out.first_frame == null && out.firstFrame != null) out.first_frame = out.firstFrame;
  if (out.last_frame == null && out.lastFrame != null) out.last_frame = out.lastFrame;
  if (out.first_frame_from_last_video == null && out.use_prev_last_frame != null) {
    out.first_frame_from_last_video = out.use_prev_last_frame;
  }
  if (out.pose_continuation_image == null && out.pose_image != null) out.pose_continuation_image = out.pose_image;
  if (out.pose_continuation_image == null && out.pose_continuation != null) out.pose_continuation_image = out.pose_continuation;
  if (out.upscale == null && out.upscale_before_merge != null) out.upscale = out.upscale_before_merge;
  delete out.resolution;
  delete out.duration;
  delete out.cfg;
  delete out.ref_images;
  delete out.firstFrame;
  delete out.lastFrame;
  delete out.use_prev_last_frame;
  delete out.pose_image;
  delete out.pose_continuation;
  delete out.upscale_before_merge;
  return out;
}

/**
 * Parse a batch reference (1-based serial index, previous-item token, or named clip id)
 * used inside reference_images, first_frame, last_frame, pose_continuation_image, or video.
 */
export function parseBatchRef(raw, { expectVideo = false } = {}) {
  if (typeof raw === 'number' && Number.isInteger(raw) && raw >= 1) {
    return { kind: 'index', index: raw, which: expectVideo ? 'video' : 'last' };
  }
  const s = str(raw).trim();
  if (!s) return null;

  if (expectVideo) {
    if (/^[$@]prev_video$/i.test(s) || /^prev_video$/i.test(s)) return { kind: 'prev', which: 'video' };
    const mIdxV = /^[$@](?:item[_:-]?)?(\d+)[_:-]?video$/i.exec(s) || /^(?:item|index|clip|video)[:#_-]?(\d+)$/i.exec(s) || /^#?(\d+)$/.exec(s);
    if (mIdxV) {
      const idx = Number(mIdxV[1]);
      if (idx >= 1) return { kind: 'index', index: idx, which: 'video' };
    }
    const mNamedV = /^[$@](.+?)_video$/i.exec(s);
    if (mNamedV) return { kind: 'id', id: mNamedV[1].trim().toLowerCase(), which: 'video' };
    return null;
  }

  if (/^[$@]prev[_-]?last[_-]?frame$/i.test(s) || /^prev[_-]?last[_-]?frame$/i.test(s)) {
    return { kind: 'prev', which: 'last' };
  }
  if (/^[$@]prev[_-]?first[_-]?frame$/i.test(s) || /^prev[_-]?first[_-]?frame$/i.test(s)) {
    return { kind: 'prev', which: 'first' };
  }
  const mBareNum = /^#?(\d+)$/.exec(s) || /^\$(\d+)$/.exec(s);
  if (mBareNum) {
    const idx = Number(mBareNum[1]);
    if (idx >= 1) return { kind: 'index', index: idx, which: 'last' };
  }
  const mFrameToken = /^[$@](?:item[_:-]?)?(\d+)[_:-]?(last|first)[_:-]?frame$/i.exec(s);
  if (mFrameToken) {
    const idx = Number(mFrameToken[1]);
    if (idx >= 1) return { kind: 'index', index: idx, which: mFrameToken[2].toLowerCase() };
  }
  const mPrefixed = /^(?:item|index|clip|video)[:#_-]?(\d+)(?:[:_-]?(last|first)(?:[_-]?frame)?)?$/i.exec(s);
  if (mPrefixed) {
    const idx = Number(mPrefixed[1]);
    if (idx >= 1) return { kind: 'index', index: idx, which: (mPrefixed[2] || 'last').toLowerCase() };
  }
  const mLastPrefix = /^(?:last|first)[_-]?frame[:#_-]?(\d+)$/i.exec(s);
  if (mLastPrefix) {
    const idx = Number(mLastPrefix[1]);
    if (idx >= 1) return { kind: 'index', index: idx, which: s.toLowerCase().startsWith('first') ? 'first' : 'last' };
  }
  const mNamedFrame = /^[$@](.+?)_(last|first)_frame$/i.exec(s);
  if (mNamedFrame) {
    return { kind: 'id', id: mNamedFrame[1].trim().toLowerCase(), which: mNamedFrame[2].toLowerCase() };
  }
  return null;
}

function ensureVideoBatchTable() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS video_batch_items (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      scope_key     TEXT NOT NULL,
      seq_index     INTEGER NOT NULL,
      status        TEXT NOT NULL DEFAULT 'pending',
      item_json     TEXT NOT NULL,
      output_path   TEXT,
      upscaled_path TEXT,
      error         TEXT,
      created_at    TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at    TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_video_batch_scope ON video_batch_items(scope_key, seq_index);
  `);
}

async function currentBatchScope() {
  try {
    const { currentTurnContext } = await import('../chatService.js');
    const ctx = currentTurnContext();
    const convId = ctx?.conversation?.id;
    if (convId != null) return { scopeKey: `conv:${convId}`, conversationId: Number(convId) };
  } catch { /* outside chat turn */ }
  const workdir = path.resolve(resolvePath('.', { mustExist: true }));
  return { scopeKey: `dir:${workdir.toLowerCase()}`, conversationId: null };
}

function listVideoBatchRows(scopeKey) {
  ensureVideoBatchTable();
  return db.prepare(
    'SELECT id, scope_key, seq_index, status, item_json, output_path, upscaled_path, error, created_at, updated_at FROM video_batch_items WHERE scope_key = ? ORDER BY seq_index ASC, id ASC'
  ).all(scopeKey).map((r) => {
    let item = {};
    try { item = JSON.parse(r.item_json || '{}'); } catch {}
    return { ...r, item };
  });
}

function compactBatchSeqIndices(scopeKey) {
  const rows = db.prepare('SELECT id FROM video_batch_items WHERE scope_key = ? ORDER BY seq_index ASC, id ASC').all(scopeKey);
  const upd = db.prepare('UPDATE video_batch_items SET seq_index = ? WHERE id = ?');
  rows.forEach((r, idx) => upd.run(idx + 1, r.id));
  return rows.length;
}

function sanitizeSingleBatchItemInput(rawArgs) {
  if (!rawArgs || typeof rawArgs !== 'object') {
    throw new PolicyError('Provide a video item object with a "prompt".');
  }
  if (Array.isArray(rawArgs.items)) {
    throw new PolicyError('Add/insert accepts ONE video item per call (do not pass an "items" array). Add each clip one by one, then call process_video_batch.');
  }
  const clean = normalizeVideoItemAliases(rawArgs);
  delete clean.index;
  delete clean.position;

  const promptCheck = formatMiniMaxH3Prompt(clean);
  if (!promptCheck) {
    throw new PolicyError('Each video batch item requires a non-empty "prompt" following the MiniMax H3 Ref2VA 6-section guide.');
  }
  clean.prompt = promptCheck;

  if (clean.id !== undefined) clean.id = cleanOptionalString(clean.id);
  if (clean.path !== undefined) clean.path = cleanOptionalString(clean.path);
  if (clean.video !== undefined) clean.video = cleanOptionalString(clean.video);
  if (clean.first_frame !== undefined) clean.first_frame = cleanOptionalRefValue(clean.first_frame);
  if (clean.last_frame !== undefined) clean.last_frame = cleanOptionalRefValue(clean.last_frame);
  if (clean.pose_continuation_image !== undefined) clean.pose_continuation_image = cleanOptionalRefValue(clean.pose_continuation_image);

  const refs = Array.isArray(clean.reference_images)
    ? clean.reference_images.map((r) => cleanOptionalRefValue(r)).filter((r) => r !== '' && r !== null && r !== undefined)
    : (() => {
        const one = cleanOptionalRefValue(clean.reference_images);
        return one !== '' && one !== null && one !== undefined ? [one] : [];
      })();
  if (refs.length) clean.reference_images = refs;
  else delete clean.reference_images;

  const hasPose = clean.pose_continuation_image !== undefined && clean.pose_continuation_image !== null && str(clean.pose_continuation_image).trim() !== '';
  const hasFf = clean.first_frame !== undefined && clean.first_frame !== null && str(clean.first_frame).trim() !== '';
  const hasLf = clean.last_frame !== undefined && clean.last_frame !== null && str(clean.last_frame).trim() !== '';
  const hasAnyImg = !!(
    hasFf || hasLf || hasPose || refs.length ||
    clean.first_frame_from_last_video || clean.last_frame_from_last_video ||
    clean.use_prev_last_frame || clean.use_prev_pose_continuation
  );
  if (/<picture\s*\d+>|@image\d+|Picture\s+\d+\s*\(from\s+Shot/i.test(promptCheck) && !hasAnyImg) {
    throw new PolicyError(
      'Prompt references <Picture N> / @ImageN, but no image/index was attached in reference_images, pose_continuation_image, first_frame, first_frame_from_last_video, last_frame, last_frame_from_last_video, or use_prev_pose_continuation.'
    );
  }
  resolveVideoLoras(clean.loras);
  return clean;
}

const activeVideoRuns = new Map();

function findActiveRunByScope(scopeKey, { batchOnly = false } = {}) {
  for (const ctrl of activeVideoRuns.values()) {
    if (ctrl.scopeKey === scopeKey && (!batchOnly || ctrl.isBatch)) return ctrl;
  }
  return null;
}

function findActiveBatchByScope(scopeKey) {
  return findActiveRunByScope(scopeKey, { batchOnly: true });
}

/**
 * Pause or resume an active MiniMax H3 video generation (`process_video_batch`,
 * `generate_video`, or `edit_video`) WITHOUT ending the tool call:
 * - `mode: 'now'` ("Pause current"): pauses immediately via gufo `POST /v1/videos/:id/pause`
 *   and waits in place until the user resumes.
 * - `mode: 'after_current'` ("Pause after current", batch only): lets the current clip finish
 *   in gufo, closes gufo and starts the LLM server while keeping the tool call waiting; on
 *   Resume, closes the LLM server, restarts MiniMax H3, and continues remaining clips.
 * - `mode: 'resume'`: cancels a queued `after_current` pause or resumes a paused run.
 */
export function requestBatchPause({ conversationId = null, callId = null, scopeKey = null, mode = 'after_current' } = {}) {
  const normMode = str(mode).trim().toLowerCase();
  if (!['now', 'after_current', 'resume'].includes(normMode)) {
    throw new PolicyError('Pause mode must be "now", "after_current", or "resume".');
  }
  let ctrl = callId ? activeVideoRuns.get(String(callId)) : null;
  if (!ctrl && conversationId != null) {
    for (const c of activeVideoRuns.values()) {
      if (c.conversationId === Number(conversationId)) { ctrl = c; break; }
    }
  }
  if (!ctrl && scopeKey) ctrl = findActiveRunByScope(scopeKey);
  if (!ctrl) return { applied: false, pause_mode: null, pause_state: null };

  if (normMode === 'resume') {
    if (ctrl.pauseState === 'pause_after_queued') {
      ctrl.pauseMode = null;
      ctrl.pauseState = 'running';
      ctrl.reporter?.log('[video-batch] Pause-after-current cancelled; batch will continue.');
      ctrl.reporter?.progress({ pause_mode: null, pause_state: 'running', status: ctrl.lastClipStatus || 'Continuing batch…' });
    } else if (ctrl.pauseState === 'paused_gufo' || ctrl.pauseState === 'pausing_now') {
      ctrl.pauseMode = null;
      ctrl.pauseState = 'resuming';
      ctrl.reporter?.log('[video] Resuming video generation in gufo engine…');
      ctrl.reporter?.progress({
        phase: 'resuming',
        pause_mode: null,
        pause_state: 'resuming',
        status: 'Resuming video from gufo checkpoint…'
      });
      resolveResume(ctrl);
    } else if (ctrl.pauseState === 'paused_between_clips' || ctrl.pauseState === 'restarting_llm') {
      ctrl.pauseMode = null;
      ctrl.pauseState = 'resuming';
      ctrl.reporter?.log('[video-batch] Resuming batch: closing LLM server and restarting MiniMax H3…');
      ctrl.reporter?.progress({
        phase: 'resuming',
        pause_mode: null,
        pause_state: 'resuming',
        status: 'Closing LLM server and restarting MiniMax H3…'
      });
      resolveResume(ctrl);
    }
    return { applied: true, pause_mode: ctrl.pauseMode, pause_state: ctrl.pauseState };
  }

  if (normMode === 'after_current') {
    if (!ctrl.isBatch) {
      return {
        applied: false,
        pause_mode: ctrl.pauseMode,
        pause_state: ctrl.pauseState,
        error: 'Pause after current is only supported for video batches.'
      };
    }
    if (['paused_gufo', 'paused_between_clips', 'pausing_now', 'restarting_llm'].includes(ctrl.pauseState)) {
      return { applied: true, pause_mode: ctrl.pauseMode, pause_state: ctrl.pauseState };
    }
    ctrl.pauseMode = 'after_current';
    ctrl.pauseState = 'pause_after_queued';
    ctrl.reporter?.log('[video-batch] Pause after current requested: current clip will finish cleanly, then LLM server will start while waiting for Resume.');
    ctrl.reporter?.progress({
      pause_mode: 'after_current',
      pause_state: 'pause_after_queued',
      status: ctrl.lastClipStatus ? `${ctrl.lastClipStatus} · Pausing after current clip` : 'Pausing after current clip finishes…'
    });
    return { applied: true, pause_mode: ctrl.pauseMode, pause_state: ctrl.pauseState };
  }

  // normMode === 'now'
  if (['paused_gufo', 'paused_between_clips', 'pausing_now'].includes(ctrl.pauseState)) {
    return { applied: true, pause_mode: ctrl.pauseMode, pause_state: ctrl.pauseState };
  }
  ctrl.pauseMode = 'now';
  ctrl.pauseState = 'pausing_now';
  ctrl.reporter?.log('[video] Pause current requested: pausing active job in gufo engine…');
  ctrl.reporter?.progress({
    phase: 'pausing',
    pause_mode: 'now',
    pause_state: 'pausing_now',
    status: 'Pausing current video in gufo engine…'
  });
  if (ctrl.port && ctrl.jobId && !ctrl.pauseSent) {
    ctrl.pauseSent = true;
    const prefix = ctrl.apiPrefix || '/v1/videos';
    httpPostEmpty(ctrl.port, `${prefix}/${encodeURIComponent(ctrl.jobId)}/pause`)
      .then((pr) => {
        if (pr.status < 200 || pr.status >= 300) {
          ctrl.pauseSent = false;
          ctrl.reporter?.log(`[video] Pause request returned HTTP ${pr.status}: ${pr.text.slice(0, 200)}`);
        }
      })
      .catch((err) => {
        ctrl.pauseSent = false;
        ctrl.reporter?.log(`[video] Pause request error: ${err.message}`);
      });
  }
  return { applied: true, pause_mode: ctrl.pauseMode, pause_state: ctrl.pauseState };
}

/** Inspect per-chat video batch queue and active run state (for routes & tests). */
export function getVideoBatchStatus({ conversationId = null, scopeKey = null } = {}) {
  const key = scopeKey || (conversationId != null ? `conv:${Number(conversationId)}` : null);
  if (!key) return { running: false, paused: false, pause_mode: null, pause_state: null, items: [] };
  const ctrl = findActiveRunByScope(key);
  const rows = listVideoBatchRows(key);
  const paused = !!(ctrl && (ctrl.pauseState === 'paused_gufo' || ctrl.pauseState === 'paused_between_clips'));
  return {
    running: !!ctrl,
    paused,
    is_batch: !!ctrl?.isBatch,
    call_id: ctrl?.callId || null,
    pause_mode: ctrl?.pauseMode || null,
    pause_state: ctrl?.pauseState || null,
    items: rows.map((r) => ({
      index: r.seq_index,
      status: r.status,
      item_type: r.item?.item_type === 'long_video' ? 'long_video' : 'clip',
      id: r.item?.id || '',
      ...(r.item?.item_type === 'long_video' ? { segment_count: Array.isArray(r.item?.segments) ? r.item.segments.length : 0 } : {}),
      output_path: r.output_path || null,
      upscaled_path: r.upscaled_path || null,
      error: r.error || null
    }))
  };
}

/**
 * Snapshot a validated long-video plan (config + segments) into this chat's
 * isolated `video_batch_items` queue (append or insert at 1-based `index`).
 */
export async function enqueueLongVideoIntoBatch({
  scopeKey = null,
  config,
  segments,
  id = null,
  index = null,
  path: outPath = null,
  first_frame = undefined,
  first_frame_from_last_video = false,
  last_frame = undefined,
  last_frame_from_last_video = false,
  restore_last_frame = true
} = {}) {
  const resolvedScopeKey = scopeKey || (await currentBatchScope()).scopeKey;
  if (!config || typeof config !== 'object') {
    throw new PolicyError('A valid long-video config is required to add to the video batch.');
  }
  if (!Array.isArray(segments) || !segments.length) {
    throw new PolicyError('Long-video plan has 0 segments. Add at least 1 segment before adding it to the video batch.');
  }
  const hasInsertIndex = index !== undefined && index !== null && index !== '';
  let rawIdx = null;
  if (hasInsertIndex) {
    if (findActiveBatchByScope(resolvedScopeKey)) {
      throw new PolicyError('Cannot insert into the video batch while process_video_batch is actively running. Pause the batch first.');
    }
    rawIdx = Number(index);
    if (!Number.isInteger(rawIdx) || rawIdx < 1) {
      throw new PolicyError('"index" must be a positive 1-based integer (1, 2, 3, ...).');
    }
  }

  const snapshotConfig = JSON.parse(JSON.stringify(config));
  const snapshotSegments = JSON.parse(JSON.stringify(segments));

  const overrideFf = first_frame !== undefined ? cleanOptionalRefValue(first_frame) : undefined;
  const overrideLf = last_frame !== undefined ? cleanOptionalRefValue(last_frame) : undefined;
  if (overrideFf !== undefined && overrideFf !== '') snapshotConfig.first_frame = overrideFf;
  if (overrideLf !== undefined && overrideLf !== '') snapshotConfig.last_frame = overrideLf;

  const totals = validateLongVideoPlanTotals(snapshotConfig, snapshotSegments);
  resolveVideoLoras(snapshotConfig.loras);

  const cleanId = cleanOptionalString(id);
  const cleanOutPath = cleanOptionalString(outPath);
  const itemPayload = {
    item_type: 'long_video',
    id: cleanId || '',
    title: cleanOptionalString(snapshotConfig.title),
    path: cleanOutPath || cleanOptionalString(snapshotConfig.path),
    first_frame_from_last_video: first_frame_from_last_video === true,
    last_frame_from_last_video: last_frame_from_last_video === true,
    restore_last_frame: restore_last_frame !== false,
    config: snapshotConfig,
    segments: snapshotSegments
  };

  ensureVideoBatchTable();
  const tx = db.transaction(() => {
    const count = db.prepare('SELECT COUNT(*) AS c FROM video_batch_items WHERE scope_key = ?').get(resolvedScopeKey)?.c || 0;
    if (count >= 50) throw new PolicyError('At most 50 items are allowed in a chat video batch queue.');
    let targetIndex = count + 1;
    if (rawIdx !== null) {
      if (rawIdx > count + 1) {
        throw new PolicyError(`"index" ${rawIdx} is out of range (valid insert range is 1..${count + 1}).`);
      }
      db.prepare(
        "UPDATE video_batch_items SET seq_index = seq_index + 1, updated_at = datetime('now') WHERE scope_key = ? AND seq_index >= ?"
      ).run(resolvedScopeKey, rawIdx);
      targetIndex = rawIdx;
    }
    db.prepare(
      'INSERT INTO video_batch_items (scope_key, seq_index, status, item_json) VALUES (?, ?, ?, ?)'
    ).run(resolvedScopeKey, targetIndex, 'pending', JSON.stringify(itemPayload));
    return targetIndex;
  });
  const seqIndex = tx();
  const rows = listVideoBatchRows(resolvedScopeKey);
  const addedRow = rows.find((r) => r.seq_index === seqIndex);
  return { seqIndex, rows, addedRow, totals, inserted: rawIdx !== null };
}

function summarizeBatchItemLine(row) {
  const it = row.item || {};
  if (it.item_type === 'long_video') {
    const cfg = it.config || {};
    const segs = Array.isArray(it.segments) ? it.segments : [];
    const totalSec = Number(segs.reduce((a, s) => a + (Number(s?.seconds) || 5), 0).toFixed(2));
    const bits = ['[LONG VIDEO]'];
    if (it.id) bits.push(`[${it.id}]`);
    if (it.title || cfg.title) bits.push(`"${it.title || cfg.title}"`);
    if (cfg.size) bits.push(cfg.size);
    bits.push(`${segs.length} seg(s) · ${totalSec}s`);
    if (cfg.steps != null) bits.push(`${cfg.steps} steps`);
    if (cfg.cfg_scale != null) bits.push(`CFG ${cfg.cfg_scale}`);
    bits.push(cfg.audio_continuation === false ? 'audio_cont:OFF' : `audio_cont:ON(${cfg.overlap_frames ?? 17}f)`);
    if (cfg.ace_music?.enabled) bits.push('ACE-Music:ON');
    if (cfg.driving_audio) bits.push(`driving_audio:${cfg.driving_audio}`);
    if (cfg.first_frame != null && str(cfg.first_frame).trim()) {
      bits.push(`first:${cfg.first_frame}`);
    } else if (it.first_frame_from_last_video) {
      bits.push('first:last_video_last_frame');
    }
    if (cfg.last_frame != null && str(cfg.last_frame).trim()) {
      bits.push(`last:${cfg.last_frame}`);
    } else if (it.last_frame_from_last_video) {
      bits.push('last:last_video_last_frame');
    }
    if (row.output_path) bits.push(`out:${row.output_path}`);
    if (row.upscaled_path) bits.push(`upscaled:${row.upscaled_path}`);
    if (row.error) bits.push(`err:${row.error.slice(0, 120)}`);
    const segPreview = segs
      .slice(0, 3)
      .map((s, i) => `#${i + 1}(${s.seconds || 5}s${s.title ? ` ${s.title}` : ''})`)
      .join(', ');
    return `#${row.seq_index} (${row.status}) ${bits.join(' · ')}${segPreview ? `\n   segments: ${segPreview}${segs.length > 3 ? `, … (+${segs.length - 3} more)` : ''}` : ''}`;
  }
  const bits = [];
  if (it.id) bits.push(`[${it.id}]`);
  if (it.size) bits.push(it.size);
  if (it.seconds != null) bits.push(`${it.seconds}s`);
  if (it.steps != null) bits.push(`${it.steps} steps`);
  if (it.cfg_scale != null) bits.push(`CFG ${it.cfg_scale}`);
  if (Array.isArray(it.reference_images) && it.reference_images.length) {
    bits.push(`refs:[${it.reference_images.join(', ')}]`);
  }
  if (it.pose_continuation_image != null && str(it.pose_continuation_image).trim()) {
    bits.push(`pose:${it.pose_continuation_image}`);
  } else if (it.use_prev_pose_continuation) {
    bits.push('pose:$PREV_LAST_FRAME');
  }
  if (it.first_frame != null && str(it.first_frame).trim()) {
    bits.push(`first:${it.first_frame}`);
  } else if (it.first_frame_from_last_video || it.use_prev_last_frame) {
    bits.push('first:last_video_last_frame');
  }
  if (it.last_frame != null && str(it.last_frame).trim()) {
    bits.push(`last:${it.last_frame}`);
  } else if (it.last_frame_from_last_video) {
    bits.push('last:last_video_last_frame');
  }
  if (row.output_path) bits.push(`out:${row.output_path}`);
  if (row.upscaled_path) bits.push(`upscaled:${row.upscaled_path}`);
  if (row.error) bits.push(`err:${row.error.slice(0, 120)}`);
  const promptPreview = str(it.prompt).replace(/\s+/g, ' ').trim().slice(0, 110);
  return `#${row.seq_index} (${row.status}) ${bits.join(' · ')}${promptPreview ? `\n   prompt: ${promptPreview}${str(it.prompt).length > 110 ? '…' : ''}` : ''}`;
}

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
      'Generate an MP4 video (with optional native audio) using MiniMax H3 Ref2VA. Supports LoRAs, CFG scale, negative prompt, reference images, pose continuation image (image or video last frame), first frame, and last frame. ' +
      MINIMAX_H3_PROMPT_RULES + ' ' +
      'When using first_frame/last_frame/pose_continuation_image, describe the forward motion and audio continuing naturally from the reference/keyframe(s). ' +
      'ALL parameters (including defaults) must be explicitly supplied on every call; omitting any parameter returns an error listing accepted values and defaults. ' +
      'Closes the LLM server to free GPU VRAM, runs MiniMax H3, saves the MP4 into the chat folder, and restarts the LLM server.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'Required MiniMax H3 Ref2VA 6-section prompt plain text: "subject_definitions:\\n...\\n\\nsummary:\\n...\\n\\nretention_analysis:\\n...\\n\\ndetailed_description:\\n...\\n\\noverall_soundscape:\\n...\\n\\nnon_diegetic_music:\\n...".' },
        negative_prompt: { type: ['string', 'null'], description: 'What to avoid (active when cfg_scale > 1.0; pass "" or null for none).' },
        size: { type: 'string', description: 'Output resolution "WIDTHxHEIGHT" at 24 fps (width & height must be multiples of 32 between 32 and 4096; e.g. "512x512" default, "1344x768", "320x576" for 320p vertical, "480x864" for 480p vertical, "768x1344" for 720p vertical, or "256x256" for dev).' },
        seconds: { type: 'number', description: 'Duration in seconds: 1, or 5 to 60.417 (default 5; >14.375s chains FL2VA segments).' },
        steps: { type: ['number', 'null'], description: 'Diffusion steps (integer 3-1001; default 35, or 8 with turbo=true; pass null for default).' },
        cfg_scale: { type: 'number', description: 'Classifier-free guidance scale (1.0-20.0; default 1.0 disables CFG; 2.5-3.5 reduces artifacts).' },
        seed: { type: 'number', description: 'Non-negative integer RNG seed (default 42).' },
        decode_audio: { type: 'boolean', description: 'Whether to decode/include generated audio (default true; pass false for silent video).' },
        loras: LORA_SCHEMA,
        reference_images: { type: 'array', items: { type: 'string' }, description: 'Reference image paths (1-8, PNG/JPEG/WebP, or a video path whose last frame is auto-extracted as lossless .png) for Ref2VA subject/character consistency; pass [] for none.' },
        pose_continuation_image: { type: ['string', 'null'], description: 'Optional pose continuation reference: pass an image path OR a video path (auto-extracts its lossless .png last frame and attaches it as a reference image after reference_images), or "" / null for none.' },
        first_frame: { type: ['string', 'null'], description: 'Optional starting (FIRST) keyframe path (image, or video whose last frame is auto-extracted as lossless .png), or "" / null for none. Only anchors the opening frame of the current video.' },
        first_frame_from_last_video: { type: 'boolean', description: 'Set the CURRENT video\'s FIRST (opening) frame by auto-extracting the last frame (lossless .png) of the last generated video in this chat folder. Never sets last_frame.' },
        last_frame: { type: ['string', 'null'], description: 'Optional ending (LAST) keyframe path (image, or video whose last frame is auto-extracted as lossless .png), or "" / null for none. Only anchors the ending frame of the current video; do NOT use this for continuing from the previous video (use first_frame or first_frame_from_last_video instead).' },
        last_frame_from_last_video: { type: 'boolean', description: 'Set the CURRENT video\'s LAST (ending) frame by auto-extracting the last frame (lossless .png) of the last generated video in this chat folder. Separate from first_frame_from_last_video; never sets first_frame.' },
        variant: { type: 'string', enum: ['original', 's3'], description: 'Ref2VA manifest variant: "original" (Pruned BF16, default) or "s3" (Sulphur-3 INT8).' },
        ...GUFO_VIDEO_EXTRA_PROPS,
        path: { type: ['string', 'null'], description: 'Where to save the MP4, relative to the chat folder ("" or null for default ai_videos/generated-video-<timestamp>.mp4).' }
      },
      required: requiredParamNames(GENERATE_VIDEO_PARAM_SPECS)
    },
    async handler(args) {
      assertRequiredVideoParams('generate_video', args, GENERATE_VIDEO_PARAM_SPECS);
      const prepared = await resolveStandaloneMediaInputs(args);
      const spec = buildVideoRequest(prepared);
      const baseName = cleanOptionalString(args.path) || `ai_videos/generated-video-${stamp()}.mp4`;
      const rel = /\.mp4$/i.test(baseName) ? baseName : `${baseName}.mp4`;
      const out = await runVideoJob(spec, rel, 'generate_video');
      return `Generated video with MiniMax H3 Ref2VA (${spec.variant}):\n${out.rel} (${Math.round(out.bytes / 1024)} KB)\n` +
        `The video server was stopped and the LLM server was restarted.`;
    }
  },
  {
    name: 'edit_video',
    destructive: true,
    description:
      'Edit, restyle, or character-swap an existing video with MiniMax H3 Ref2VA (`reference_video_0`). ' +
      'Optionally pass reference_images (e.g. target character face), pose_continuation_image (image or video last frame), first_frame, last_frame, LoRAs (such as h3_character_swap_v1.5), and cfg_scale. ' +
      MINIMAX_H3_PROMPT_RULES + ' ' +
      'ALL parameters (including defaults) must be explicitly supplied on every call; omitting any parameter returns an error listing accepted values and defaults. ' +
      'Closes the LLM server to free VRAM, saves the edited MP4 into the chat folder, and restarts the LLM server.',
    inputSchema: {
      type: 'object',
      properties: {
        video: { type: 'string', description: 'Path to the source video (MP4/WebM/MOV), relative to the chat folder or absolute.' },
        prompt: { type: 'string', description: 'Required MiniMax H3 Ref2VA 6-section edit prompt plain text: "subject_definitions:\\n...\\n\\nsummary:\\n...\\n\\nretention_analysis:\\n...\\n\\ndetailed_description:\\n...\\n\\noverall_soundscape:\\n...\\n\\nnon_diegetic_music:\\n...".' },
        negative_prompt: { type: ['string', 'null'], description: 'What to avoid (active when cfg_scale > 1.0; pass "" or null for none).' },
        reference_images: { type: 'array', items: { type: 'string' }, description: 'Reference image paths (1-8; or video path to extract last frame .png) for character swap or style reference; pass [] for none.' },
        pose_continuation_image: { type: ['string', 'null'], description: 'Optional pose continuation reference: image path OR video path (auto-extracts its lossless .png last frame), or "" / null for none.' },
        first_frame: { type: ['string', 'null'], description: 'Optional starting (FIRST) keyframe path (image, or video whose last frame is auto-extracted as lossless .png), or "" / null for none. Only anchors the opening frame of the current video.' },
        first_frame_from_last_video: { type: 'boolean', description: 'Set the CURRENT video\'s FIRST (opening) frame by auto-extracting the last frame (lossless .png) of the last generated video in this chat folder. Never sets last_frame.' },
        last_frame: { type: ['string', 'null'], description: 'Optional ending (LAST) keyframe path (image, or video whose last frame is auto-extracted as lossless .png), or "" / null for none. Only anchors the ending frame of the current video; do NOT use this for continuing from the previous video (use first_frame or first_frame_from_last_video instead).' },
        last_frame_from_last_video: { type: 'boolean', description: 'Set the CURRENT video\'s LAST (ending) frame by auto-extracting the last frame (lossless .png) of the last generated video in this chat folder. Separate from first_frame_from_last_video; never sets first_frame.' },
        loras: LORA_SCHEMA,
        cfg_scale: { type: 'number', description: 'CFG scale (1.0-20.0; default 1.0; character swap LoRA works best at 1.0).' },
        size: { type: 'string', description: 'Output resolution "WIDTHxHEIGHT" at 24 fps (width & height multiples of 32 between 32 and 4096; e.g. "512x512" default, "1344x768", "320x576" for 320p vertical, "480x864" for 480p vertical).' },
        seconds: { type: 'number', description: 'Output duration in seconds (1, or 5 to 60.417; default 5).' },
        steps: { type: ['number', 'null'], description: 'Diffusion steps (integer 3-1001; default 35, or 8 with turbo=true; pass null for default).' },
        seed: { type: 'number', description: 'Non-negative integer RNG seed (default 42).' },
        decode_audio: { type: 'boolean', description: 'Whether to output audio (default true; pass false for silent).' },
        variant: { type: 'string', enum: ['original', 's3'], description: 'Ref2VA manifest variant: "original" (default) or "s3".' },
        ...GUFO_VIDEO_EXTRA_PROPS,
        path: { type: ['string', 'null'], description: 'Where to save the edited MP4, relative to the chat folder ("" or null for default ai_videos/edited-video-<timestamp>.mp4).' }
      },
      required: requiredParamNames(EDIT_VIDEO_PARAM_SPECS)
    },
    async handler(args) {
      assertRequiredVideoParams('edit_video', args, EDIT_VIDEO_PARAM_SPECS);
      const prepared = await resolveStandaloneMediaInputs(args);
      const spec = buildVideoRequest(prepared, { sourceVideoPath: args.video });
      const baseName = cleanOptionalString(args.path) || `ai_videos/edited-video-${stamp()}.mp4`;
      const rel = /\.mp4$/i.test(baseName) ? baseName : `${baseName}.mp4`;
      const out = await runVideoJob(spec, rel, 'edit_video');
      return `Edited video with MiniMax H3 Ref2VA (${spec.variant}):\n${out.rel} (${Math.round(out.bytes / 1024)} KB)\n` +
        `The video server was stopped and the LLM server was restarted.`;
    }
  },
  {
    name: 'upscale_video',
    destructive: true,
    description:
      'Upscale a video (2x or 4x) with SeedVR2 (3B or 7B checkpoint). ' +
      'ALL parameters (including defaults) must be explicitly supplied on every call; omitting any parameter returns an error listing accepted values and defaults. ' +
      'Closes the LLM server to free VRAM, saves the upscaled MP4 into the chat folder, and restarts the LLM server.',
    inputSchema: {
      type: 'object',
      properties: {
        video: { type: 'string', description: 'Path to the source video to upscale, relative to the chat folder or absolute.' },
        model: { type: 'string', enum: ['3b', '7b'], description: 'SeedVR2 model variant: "3b" (faster, default) or "7b" (more detail).' },
        scale: { type: 'number', enum: [2, 4], description: 'Upscale factor: 2 (default) or 4.' },
        target_height: { type: ['number', 'null'], description: 'Optional explicit output height in pixels (pass null to use scale).' },
        steps: { type: ['number', 'null'], description: 'Optional SeedVR2 diffusion steps (1-50, or null for model default).' },
        seed: { type: ['number', 'null'], description: 'Optional RNG seed (or null for default).' },
        path: { type: ['string', 'null'], description: 'Optional output MP4 path relative to the chat folder (or "" / null for auto).' }
      },
      required: requiredParamNames(UPSCALE_VIDEO_PARAM_SPECS)
    },
    async handler(args) {
      assertRequiredVideoParams('upscale_video', args, UPSCALE_VIDEO_PARAM_SPECS);
      const srcPath = cleanOptionalString(args.video);
      if (!srcPath) throw new PolicyError('A source "video" path is required.');
      const srcAbs = resolvePath(srcPath, { mustExist: true });
      const outPath = cleanOptionalString(args.path);
      let outDir;
      let outRel;
      if (outPath) {
        const outAbs = resolvePath(/\.mp4$/i.test(outPath) ? outPath : `${outPath}.mp4`, { mustExist: false });
        outDir = path.dirname(outAbs);
        outRel = path.basename(outAbs);
      }
      const reporter = await createProgressReporter('upscale_video');
      try {
        const res = await upscaleVideo({
          srcAbs,
          model: args.model,
          scale: args.scale,
          targetHeight: args.target_height,
          steps: args.steps,
          seed: args.seed,
          outDir,
          outRel,
          reporter
        });
        return `Upscaled video with ${res.variant} (${res.scale}x):\n${res.rel} (${Math.round(res.bytes / 1024)} KB)\n` +
          `The LLM server was restarted.`;
      } finally {
        reporter.flush();
      }
    }
  },
  {
    name: 'get_first_frame',
    readOnly: true,
    description:
      'Extract the first frame of a video as an image saved in the chat folder. ' +
      'If "video" is omitted, automatically picks the last generated/edited/upscaled video or the newest video added to the chat folder. ' +
      'Runs via ffmpeg without stopping the LLM server. The returned image path can be passed to generate_video (first_frame / reference_images) or edit_image.',
    inputSchema: {
      type: 'object',
      properties: {
        video: { type: 'string', description: 'Optional path to the source video (MP4/WebM/MOV/MKV). Defaults to the last generated or added video in the chat folder.' },
        path: { type: 'string', description: 'Optional output lossless PNG path relative to the chat folder (default: .tmp/<video>-first-frame-<timestamp>.png; any .jpg/.jpeg extension is saved as lossless .png).' }
      }
    },
    async handler(args) {
      const res = await extractVideoFrame({ video: args.video, which: 'first', path: args.path });
      return `Extracted first frame from ${res.srcRel}:\n${res.outRel} (${Math.round(res.bytes / 1024)} KB)`;
    }
  },
  {
    name: 'get_last_frame',
    readOnly: true,
    description:
      'Extract the last frame of a video as an image saved in the chat folder. ' +
      'If "video" is omitted, automatically picks the last generated/edited/upscaled video or the newest video added to the chat folder. ' +
      'Automatically restores color balance and crisp micro-detail (preventing progressive magenta/blue shift and waxy smoothing) unless restore=false. ' +
      'Runs via ffmpeg + color/detail restoration without stopping the LLM server. Ideal for chaining video continuations via generate_video(first_frame=...).',
    inputSchema: {
      type: 'object',
      properties: {
        video: { type: 'string', description: 'Optional path to the source video (MP4/WebM/MOV/MKV). Defaults to the last generated or added video in the chat folder.' },
        anchor: { type: 'string', description: 'Optional reference/anchor image path (e.g. clip 1 opening frame) to match color balance and contrast against.' },
        restore: { type: 'boolean', description: 'Automatically correct color drift, 4:2:0 chroma blockiness, and waxy smoothing (default true).' },
        path: { type: 'string', description: 'Optional output lossless PNG path relative to the chat folder (default: .tmp/<video>-last-frame-<timestamp>.png; any .jpg/.jpeg extension is saved as lossless .png).' }
      }
    },
    async handler(args) {
      const res = await extractVideoFrame({
        video: args.video,
        which: 'last',
        path: args.path,
        anchor: args.anchor,
        restore: args.restore !== false
      });
      return `Extracted last frame from ${res.srcRel}${res.restored ? ` (color/detail restored via ${res.restoreMethod})` : ''}:\n${res.outRel} (${Math.round(res.bytes / 1024)} KB)`;
    }
  },
  {
    name: 'add_to_video_batch',
    description:
      'Add ONE video clip item to the end of this chat\'s isolated video batch queue with the next 1-based serial index (#1, #2, ...). ' +
      'Call once per clip (do NOT pass an "items" array), then call `process_video_batch` to generate, optionally upscale, and optionally merge all queued items. ' +
      'Separate first/last frame controls: use `first_frame` or `first_frame_from_last_video: true` to set the CURRENT video\'s opening frame (auto-extracting the last generated video\'s last frame as lossless .png), and use `last_frame` or `last_frame_from_last_video: true` ONLY to set the CURRENT video\'s ending frame — never mix them up. ' +
      'Supports `pose_continuation_image` (image path, video path whose last frame is auto-extracted as lossless .png, or an earlier batch index like 1, "#1", "$ITEM_1_LAST_FRAME", "$PREV_LAST_FRAME"). ' +
      'Earlier batch items\' last frames can also be attached by 1-based serial index in `reference_images`, `first_frame`, `last_frame`, and `pose_continuation_image`. ' +
      'ALL parameters (including defaults) must be explicitly supplied on every call (pass null to inherit from process_video_batch where supported); omitting any parameter returns an error listing accepted values and defaults. ' +
      MINIMAX_H3_PROMPT_RULES,
    inputSchema: {
      type: 'object',
      properties: {
        ...SINGLE_BATCH_ITEM_PROPS
      },
      required: requiredParamNames(ADD_VIDEO_BATCH_PARAM_SPECS)
    },
    async handler(args) {
      if (Array.isArray(args?.items)) {
        throw new PolicyError('Add/insert accepts ONE video item per call (do not pass an "items" array). Add each clip one by one, then call process_video_batch.');
      }
      assertRequiredVideoParams('add_to_video_batch', args, ADD_VIDEO_BATCH_PARAM_SPECS);
      const { scopeKey } = await currentBatchScope();
      ensureVideoBatchTable();
      const clean = sanitizeSingleBatchItemInput(args);
      const tx = db.transaction(() => {
        const current = db.prepare('SELECT COUNT(*) AS c FROM video_batch_items WHERE scope_key = ?').get(scopeKey)?.c || 0;
        if (current >= 50) throw new PolicyError('At most 50 items are allowed in a chat video batch queue.');
        const nextIndex = current + 1;
        db.prepare(
          'INSERT INTO video_batch_items (scope_key, seq_index, status, item_json) VALUES (?, ?, ?, ?)'
        ).run(scopeKey, nextIndex, 'pending', JSON.stringify(clean));
        return nextIndex;
      });
      const seqIndex = tx();
      const rows = listVideoBatchRows(scopeKey);
      const pending = rows.filter((r) => r.status !== 'done').length;
      const addedRow = rows.find((r) => r.seq_index === seqIndex);
      return `Added video batch item #${seqIndex} (${rows.length} total, ${pending} pending) for this chat:\n${summarizeBatchItemLine(addedRow)}`;
    }
  },
  {
    name: 'insert_to_video_batch',
    description:
      'Insert ONE video clip item at a specific 1-based serial index (`index`, e.g. 1..N+1) in this chat\'s isolated video batch queue, shifting subsequent items down and updating their serial numbers. ' +
      'Separate first/last frame controls: use `first_frame` or `first_frame_from_last_video: true` for the CURRENT video\'s opening frame, and `last_frame` or `last_frame_from_last_video: true` ONLY for the CURRENT video\'s ending frame — never mix them up. ' +
      'Supports `pose_continuation_image` (image path, video path whose last frame is extracted as lossless .png, or earlier batch serial index) and index references in `reference_images`, `first_frame`, `last_frame`, and `pose_continuation_image`. ' +
      'ALL parameters (including defaults) must be explicitly supplied on every call (pass null to inherit from process_video_batch where supported); omitting any parameter returns an error listing accepted values and defaults. ' +
      MINIMAX_H3_PROMPT_RULES,
    inputSchema: {
      type: 'object',
      properties: {
        index: { type: 'number', description: 'Required 1-based serial position to insert at (1 = beginning, up to queue_length + 1).' },
        ...SINGLE_BATCH_ITEM_PROPS
      },
      required: requiredParamNames(INSERT_VIDEO_BATCH_PARAM_SPECS)
    },
    async handler(args) {
      if (Array.isArray(args?.items)) {
        throw new PolicyError('Add/insert accepts ONE video item per call (do not pass an "items" array). Add each clip one by one, then call process_video_batch.');
      }
      assertRequiredVideoParams('insert_to_video_batch', args, INSERT_VIDEO_BATCH_PARAM_SPECS);
      const { scopeKey } = await currentBatchScope();
      if (findActiveBatchByScope(scopeKey)) {
        throw new PolicyError('Cannot insert into the video batch while process_video_batch is actively running. Pause the batch first.');
      }
      ensureVideoBatchTable();
      const rawIdx = Number(args?.index ?? args?.position);
      if (!Number.isInteger(rawIdx) || rawIdx < 1) {
        throw new PolicyError('"index" must be a positive 1-based integer (1, 2, 3, ...).');
      }
      const clean = sanitizeSingleBatchItemInput(args);
      const tx = db.transaction(() => {
        const count = db.prepare('SELECT COUNT(*) AS c FROM video_batch_items WHERE scope_key = ?').get(scopeKey)?.c || 0;
        if (count >= 50) throw new PolicyError('At most 50 items are allowed in a chat video batch queue.');
        if (rawIdx > count + 1) {
          throw new PolicyError(`"index" ${rawIdx} is out of range (valid insert range is 1..${count + 1}).`);
        }
        db.prepare(
          "UPDATE video_batch_items SET seq_index = seq_index + 1, updated_at = datetime('now') WHERE scope_key = ? AND seq_index >= ?"
        ).run(scopeKey, rawIdx);
        db.prepare(
          'INSERT INTO video_batch_items (scope_key, seq_index, status, item_json) VALUES (?, ?, ?, ?)'
        ).run(scopeKey, rawIdx, 'pending', JSON.stringify(clean));
        return rawIdx;
      });
      const seqIndex = tx();
      const rows = listVideoBatchRows(scopeKey);
      const pending = rows.filter((r) => r.status !== 'done').length;
      const insertedRow = rows.find((r) => r.seq_index === seqIndex);
      return `Inserted video batch item at #${seqIndex} (${rows.length} total, ${pending} pending) for this chat:\n${summarizeBatchItemLine(insertedRow)}`;
    }
  },
  {
    name: 'add_long_video_to_batch',
    description:
      'Snapshot this chat\'s initialized multi-segment long-video plan (built with `init_long_video` + `add_long_video_segment` / `insert_long_video_segment`) into this chat\'s video batch queue as one queued item (appended at the end, or inserted at 1-based `index`). ' +
      'Allows queuing multiple long videos and/or mixing regular clips and long videos in a single `process_video_batch` run (including optional frame chaining from earlier batch items, SeedVR2 upscaling, and merging). ' +
      'Set `clear_plan: true` to clear the draft long-video plan immediately after queuing so you can start building the next long video.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: ['string', 'null'], description: 'Optional batch item label (e.g. "act_1"; referenced later via $<id>_LAST_FRAME or $<id>_VIDEO).' },
        index: { type: ['number', 'null'], description: 'Optional 1-based serial position to insert at (1..queue_length+1). Omit or pass null to append at the end.' },
        path: { type: ['string', 'null'], description: 'Optional output MP4 path override for this batch item (defaults to plan path or ai_videos/batch-long-video-<timestamp>-<index>.mp4).' },
        first_frame: {
          oneOf: [{ type: 'string' }, { type: 'number' }, { type: 'null' }],
          description: 'Optional opening keyframe override for segment 1: image path, video path, or earlier batch serial index (e.g. 1, "#1", "$PREV_LAST_FRAME", "$<id>_LAST_FRAME").'
        },
        first_frame_from_last_video: { type: 'boolean', description: 'Set segment 1\'s opening frame by auto-extracting the last frame of the previous batch item (or last generated video for #1).' },
        last_frame: {
          oneOf: [{ type: 'string' }, { type: 'number' }, { type: 'null' }],
          description: 'Optional closing keyframe override for the final segment: image path, video path, or earlier batch serial index.'
        },
        last_frame_from_last_video: { type: 'boolean', description: 'Set the final segment\'s closing frame from the previous video\'s last frame.' },
        restore_last_frame: { type: 'boolean', description: 'Color-correct and deblock extracted last frames when chaining from previous videos (default true).' },
        clear_plan: { type: 'boolean', description: 'If true, clear the draft long-video plan after snapshotting it into the batch queue (default false).' },
        source: { type: 'string', enum: ['auto', 'minimax_video', 'video_agent'], description: 'Which long-video plan to snapshot: "auto" (default: minimax_video plan first, fallback to studio/project.json), "minimax_video", or "video_agent".' }
      }
    },
    async handler(args = {}) {
      const { scopeKey } = await currentBatchScope();
      const sourcePref = str(args.source || 'auto').trim().toLowerCase();
      if (!['auto', 'minimax_video', 'video_agent'].includes(sourcePref)) {
        throw new PolicyError('source must be "auto", "minimax_video", or "video_agent".');
      }

      let pickedSource = null;
      let planConfig = null;
      let planSegments = null;
      let agentProjectAbs = null;
      let agentProject = null;

      if (sourcePref === 'auto' || sourcePref === 'minimax_video') {
        const mvPlan = loadLongVideoPlan(scopeKey);
        if (mvPlan) {
          pickedSource = 'minimax_video';
          planConfig = mvPlan.config;
          planSegments = mvPlan.segments.map((r) => r.segment);
        }
      }
      if (!pickedSource && (sourcePref === 'auto' || sourcePref === 'video_agent')) {
        try {
          const pAbs = resolvePath('studio/project.json', { mustExist: true });
          const proj = JSON.parse(fs.readFileSync(pAbs, 'utf8'));
          if (proj?.long_video) {
            pickedSource = 'video_agent';
            planConfig = proj.long_video.config || {};
            planSegments = Array.isArray(proj.long_video.segments) ? proj.long_video.segments : [];
            agentProjectAbs = pAbs;
            agentProject = proj;
          }
        } catch { /* no studio/project.json */ }
      }

      if (!pickedSource) {
        throw new PolicyError(
          'No long-video plan initialized for this chat. Call `init_long_video` and `add_long_video_segment` first before adding a long video to the video batch.'
        );
      }

      const res = await enqueueLongVideoIntoBatch({
        scopeKey,
        config: planConfig,
        segments: planSegments,
        id: args.id,
        index: args.index,
        path: args.path,
        first_frame: args.first_frame,
        first_frame_from_last_video: args.first_frame_from_last_video === true,
        last_frame: args.last_frame,
        last_frame_from_last_video: args.last_frame_from_last_video === true,
        restore_last_frame: args.restore_last_frame !== false
      });

      let clearedNote = '';
      if (args.clear_plan === true) {
        if (pickedSource === 'minimax_video') {
          clearLongVideoPlan(scopeKey, { segmentsOnly: false });
          clearedNote = ' (draft long-video plan cleared)';
        } else if (pickedSource === 'video_agent' && agentProject && agentProjectAbs) {
          agentProject.long_video = null;
          agentProject.updated_at = new Date().toISOString();
          fs.writeFileSync(agentProjectAbs, JSON.stringify(agentProject, null, 2), 'utf8');
          clearedNote = ' (studio/project.json long_video cleared)';
        }
      }

      const pending = res.rows.filter((r) => r.status !== 'done').length;
      const verb = res.inserted ? 'Inserted' : 'Added';
      return `${verb} long video (${res.totals.segment_count} segment(s), ~${res.totals.total_seconds}s) into video batch at #${res.seqIndex} (${res.rows.length} total, ${pending} pending)${clearedNote}:\n${summarizeBatchItemLine(res.addedRow)}`;
    }
  },
  {
    name: 'view_video_batch',
    readOnly: true,
    description:
      'View all queued/completed video batch items (both regular clips and queued long videos) for this chat in 1-based serial index order (#1, #2, ...), showing status, parameters, segment counts, frame/pose references, and generated clip paths.',
    inputSchema: { type: 'object', properties: {} },
    async handler() {
      const { scopeKey } = await currentBatchScope();
      const rows = listVideoBatchRows(scopeKey);
      const active = findActiveBatchByScope(scopeKey);
      if (!rows.length) {
        return 'This chat\'s video batch queue is empty. Use `add_to_video_batch` to queue clips one by one, then `process_video_batch` to generate them.';
      }
      const done = rows.filter((r) => r.status === 'done').length;
      const pending = rows.filter((r) => r.status === 'pending').length;
      const running = rows.filter((r) => r.status === 'running').length;
      const failed = rows.filter((r) => r.status === 'failed').length;
      const statusHeader = active
        ? ` [ACTIVE${active.pauseMode ? ` · pause:${active.pauseMode}` : ''}]`
        : '';
      return `Video batch queue for this chat (${rows.length} total: ${done} done, ${pending} pending${running ? `, ${running} running` : ''}${failed ? `, ${failed} failed` : ''})${statusHeader}:\n` +
        rows.map(summarizeBatchItemLine).join('\n');
    }
  },
  {
    name: 'remove_from_video_batch',
    description:
      'Remove one item by its 1-based serial index (`index`), clear only completed items (`completed_only: true`), or clear the entire queue (`all: true`) for this chat. Remaining items are renumbered sequentially starting at #1.',
    inputSchema: {
      type: 'object',
      properties: {
        index: { type: 'number', description: '1-based serial index of the item to remove (from view_video_batch).' },
        all: { type: 'boolean', description: 'Remove all items from this chat\'s video batch queue.' },
        completed_only: { type: 'boolean', description: 'Remove only items with status "done".' }
      }
    },
    async handler(args) {
      const { scopeKey } = await currentBatchScope();
      if (findActiveBatchByScope(scopeKey)) {
        throw new PolicyError('Cannot remove items from the video batch while process_video_batch is actively running. Pause the batch first.');
      }
      ensureVideoBatchTable();
      if (args?.all === true) {
        const info = db.prepare('DELETE FROM video_batch_items WHERE scope_key = ?').run(scopeKey);
        return `Cleared this chat's video batch queue (${info.changes} item(s) removed).`;
      }
      if (args?.completed_only === true) {
        const tx = db.transaction(() => {
          const info = db.prepare("DELETE FROM video_batch_items WHERE scope_key = ? AND status = 'done'").run(scopeKey);
          const remaining = compactBatchSeqIndices(scopeKey);
          return { removed: info.changes, remaining };
        });
        const res = tx();
        return `Removed ${res.removed} completed item(s) from this chat's video batch queue (${res.remaining} remaining).`;
      }
      const rawIdx = Number(args?.index);
      if (!Number.isInteger(rawIdx) || rawIdx < 1) {
        throw new PolicyError('Provide a valid 1-based "index" to remove, or pass all=true / completed_only=true.');
      }
      const tx = db.transaction(() => {
        const row = db.prepare('SELECT id, seq_index FROM video_batch_items WHERE scope_key = ? AND seq_index = ?').get(scopeKey, rawIdx);
        if (!row) return null;
        db.prepare('DELETE FROM video_batch_items WHERE id = ?').run(row.id);
        const remaining = compactBatchSeqIndices(scopeKey);
        return { remaining };
      });
      const res = tx();
      if (!res) throw new PolicyError(`No video batch item found at serial index #${rawIdx}.`);
      return `Removed item #${rawIdx} from this chat's video batch queue (${res.remaining} item(s) remaining, renumbered #1..#${res.remaining}).`;
    }
  },
  {
    name: 'process_video_batch',
    destructive: true,
    description:
      'Process this chat\'s isolated video batch queue (populated via `add_to_video_batch`, `insert_to_video_batch`, and/or `add_long_video_to_batch`) sequentially on ONE running MiniMax H3 gufo session (handling both single clips via `/v1/videos` and queued long videos via `/v1/long-videos`), then optionally upscale each output with SeedVR2 (`upscale: true`), and then optionally merge all outputs into a single MP4 (`merge: true`, default). ' +
      'Supports live terminal output and pausing either immediately (`Pause current`) or gracefully after the active clip finishes (`Pause after current`, letting gufo finish undisturbed and then restarting the LLM). ' +
      'Already-completed items are skipped by default so paused batches resume seamlessly where they left off. ' +
      'ALL parameters (including defaults) must be explicitly supplied on every call; omitting any parameter returns an error listing accepted values and defaults.',
    inputSchema: {
      type: 'object',
      properties: {
        ...BATCH_UPSCALE_PROPS,
        merge: { type: 'boolean', description: 'Merge all generated/upscaled clips into one MP4 at the end (default: true).' },
        merged_path: { type: ['string', 'null'], description: 'Optional merged MP4 path ("" or null for default ai_videos/merged-video-<timestamp>.mp4).' },
        reencode: { type: 'boolean', description: 'Force H.264/AAC re-encoding on final merge (default false; auto-enabled when streams differ or FFV1 intermediates are used).' },
        crf: { type: 'number', description: 'CRF for final stitched MP4 compression (0..51, default 18).' },
        intermediate_codec: { type: 'string', enum: ['none', 'crf10', 'ffv1'], description: 'Optional FFmpeg near-lossless/lossless intermediate export setting before frame extraction and final stitch ("none" default, "crf10" = -crf 10 MP4, "ffv1" = -c:v ffv1 MKV).' },
        reprocess_done: { type: 'boolean', description: 'If true, regenerate items already marked "done" instead of resuming only pending/failed items (default false).' },
        variant: { type: 'string', enum: ['original', 's3'], description: 'Ref2VA manifest variant: "original" (default) or "s3".' },
        enable_teacache: { type: 'boolean', description: 'Default TeaCache toggle for queued items (default true).' },
        vae_fp32: { type: 'boolean', description: 'Force slow FP32 3D VAE Decoder (default false).' },
        ref_token_upscale: { type: 'boolean', description: 'Preserve high-res reference latents (default false).' },
        dense_attention: { type: 'boolean', description: 'Force dense attention every step (default false).' },
        size: { type: 'string', description: 'Default WIDTHxHEIGHT for queued items whose size is null.' },
        seconds: { type: 'number', description: 'Default duration in seconds for queued items whose seconds is null.' },
        steps: { type: ['number', 'null'], description: 'Default diffusion steps for queued items (default 35).' },
        cfg_scale: { type: 'number', description: 'Default CFG scale for queued items (1.0..20.0, default 1.0).' },
        negative_prompt: { type: ['string', 'null'], description: 'Default negative prompt for queued items ("" or null for none).' },
        reference_images: { type: 'array', items: { type: 'string' }, description: 'Default reference image paths inherited by queued items unless overridden ([] for none).' },
        loras: LORA_SCHEMA,
        seed: { type: 'number', description: 'Default non-negative integer RNG seed (default 42).' },
        decode_audio: { type: 'boolean', description: 'Default audio decoding toggle (default true).' },
        face_refine: { type: 'boolean', description: 'Default Face RoI refinement pass toggle (default false).' },
        hf_detail_boost: { type: 'number', description: 'Default high-frequency detail boost (0.0..2.0, default 0.18).' },
        lock_resolution: { type: 'boolean', description: 'Default cover-crop keyframes toggle (default false).' },
        restore_last_frame: { type: 'boolean', description: 'Color-correct and deblock extracted last frames against chain root (default true).' }
      },
      required: requiredParamNames(PROCESS_VIDEO_BATCH_PARAM_SPECS)
    },
    async handler(args = {}) {
      assertRequiredVideoParams('process_video_batch', args, PROCESS_VIDEO_BATCH_PARAM_SPECS);
      const { scopeKey, conversationId } = await currentBatchScope();
      if (findActiveBatchByScope(scopeKey)) {
        throw new PolicyError('A video batch is already processing for this chat.');
      }
      const rows = listVideoBatchRows(scopeKey);
      if (!rows.length) {
        throw new PolicyError('This chat\'s video batch queue is empty. Add clips with `add_to_video_batch` before calling `process_video_batch`.');
      }

      const sharedDefaults = normalizeVideoItemAliases(
        Object.fromEntries(
          [
            'size', 'resolution', 'seconds', 'duration', 'steps', 'cfg_scale', 'cfg', 'preset', 'seed', 'decode_audio',
            'negative_prompt', 'loras', 'reference_images', 'ref_images',
            'frames', 'lock_resolution', 'restore_last_frame',
            'active_blocks', 'reuse_interval', 'step_reuse',
            'vae_fp32', 'ref_token_upscale', 'ref_min_long_edge', 'ref_max_vision_tokens',
            'enable_teacache', 'disable_teacache', 'dense_attention', 'high_quality',
            'hf_detail_boost', 'hf_detail_start_ratio',
            'face_refine', 'face_refine_denoise', 'face_refine_steps', 'face_refine_size',
            'output_format', 'selected_frame', 'save_latents'
          ]
            .filter((k) => args[k] !== undefined)
            .map((k) => [k, args[k]])
        )
      );

      const reprocessDone = args.reprocess_done === true;
      const shouldUpscale = (args.upscale ?? args.upscale_before_merge) === true;
      const shouldMerge = args.merge !== false;
      const batchInterCodec = normalizeIntermediateCodec(args.intermediate_codec);
      const batchStamp = stamp();
      const firstRowVariant = rows[0]?.item?.item_type === 'long_video' ? rows[0]?.item?.config?.variant : rows[0]?.item?.variant;
      const variant = str(args.variant || firstRowVariant).trim().toLowerCase() === 's3' ? 's3' : 'original';

      if (shouldUpscale) assertUpscalerReady();

      const resolvedEntries = rows.map((row) => {
        if (row.item?.item_type === 'long_video') {
          return {
            row,
            isLongVideo: true,
            merged: JSON.parse(JSON.stringify(row.item))
          };
        }
        const normalizedItem = normalizeVideoItemAliases(row.item);
        const merged = { ...sharedDefaults };
        for (const [k, v] of Object.entries(normalizedItem)) {
          if (v !== undefined && v !== null) merged[k] = v;
        }
        return { row, isLongVideo: false, merged };
      });

      // Validate LoRAs & ACE-Music requirements across all items up front before touching the LLM server.
      const allLoraMap = new Map();
      let needsAceMusic = false;
      for (const entry of resolvedEntries) {
        const rawLoras = entry.isLongVideo ? entry.merged.config?.loras : entry.merged.loras;
        const isTurbo = entry.isLongVideo ? entry.merged.config?.turbo === true : entry.merged.turbo === true;
        const { cliArgs } = resolveVideoLoras(rawLoras);
        for (const l of cliArgs) {
          const [name] = l.split('=');
          if (!allLoraMap.has(name)) allLoraMap.set(name, l);
        }
        if (isTurbo && fs.existsSync(TURBO_LORA_DEFAULT_PATH)) {
          const turboName = sanitizeLoraName(TURBO_LORA_DEFAULT_PATH);
          if (!allLoraMap.has(turboName)) allLoraMap.set(turboName, `${turboName}=${TURBO_LORA_DEFAULT_PATH}`);
        }
        if (entry.isLongVideo && entry.merged.config?.ace_music?.enabled === true) {
          const willRun = reprocessDone || entry.row.status !== 'done' || !entry.row.output_path;
          if (willRun) needsAceMusic = true;
        }
      }
      const allLoraArgs = [...allLoraMap.values()];
      const musicModelDir = needsAceMusic ? resolveMusicModelDirForLongVideo() : null;

      const mergedRelBase = cleanOptionalString(args.merged_path) || `ai_videos/merged-video-${batchStamp}.mp4`;
      const mergedRel = /\.mp4$/i.test(mergedRelBase) ? mergedRelBase : `${mergedRelBase}.mp4`;

      const reporter = await createProgressReporter('process_video_batch');
      const ctrlKey = reporter.callId || `batch-${batchStamp}-${Math.random().toString(36).slice(2, 7)}`;
      const ctrl = {
        callId: ctrlKey,
        conversationId,
        scopeKey,
        isBatch: true,
        apiPrefix: '/v1/videos',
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
      activeVideoRuns.set(ctrlKey, ctrl);
      const batchPrompts = [];
      for (const { row, isLongVideo, merged } of resolvedEntries) {
        if (isLongVideo) {
          const lvCfg = merged.config || {};
          const lvSegs = Array.isArray(merged.segments) ? merged.segments : [];
          const { prompts: lvPrompts } = buildLongVideoPromptEntries(lvCfg, lvSegs);
          const prefix = `Batch #${row.seq_index}${merged.id ? ` [${merged.id}]` : (lvCfg.title ? ` (${lvCfg.title})` : '')} · `;
          for (const p of lvPrompts) {
            batchPrompts.push({ ...p, label: `${prefix}${p.label}` });
          }
        } else {
          batchPrompts.push({
            kind: 'clip',
            index: row.seq_index,
            label: `Clip #${row.seq_index}${merged.id ? ` — ${merged.id}` : ''}`,
            seconds: Number(merged.seconds) || 5,
            prompt: str(merged.prompt),
            negative_prompt: str(merged.negative_prompt)
          });
        }
      }
      reporter.progress({
        phase: 'starting',
        progress: 2,
        status: `Preparing batch (${resolvedEntries.length} item(s))…`,
        prompts: batchPrompts,
        prompt_meta: {
          mode: 'video_batch',
          segment_count: resolvedEntries.length
        }
      });

      const clipBySeq = new Map();
      const chainMetaByClip = new Map();
      const batchAnchorTemps = [];
      const batchIntermTemps = [];
      const usedRelPaths = new Set();

      const workdir = path.resolve(resolvePath('.', { mustExist: true }));

      // Pre-populate already completed clips so resumed batches can reference them by index or merge them.
      for (const { row, merged } of resolvedEntries) {
        if (!reprocessDone && row.status === 'done' && row.output_path) {
          try {
            const abs = resolvePath(row.output_path, { mustExist: true });
            if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
              let upscaled = null;
              if (row.upscaled_path) {
                try {
                  const upAbs = resolvePath(row.upscaled_path, { mustExist: true });
                  if (fs.existsSync(upAbs) && fs.statSync(upAbs).isFile()) {
                    upscaled = {
                      abs: upAbs,
                      rel: row.upscaled_path,
                      bytes: fs.statSync(upAbs).size,
                      scale: Number(args.upscale_scale) === 4 ? 4 : 2,
                      variant: str(args.upscale_model).trim().toLowerCase() === '7b' ? 'seedvr2-7b' : 'seedvr2-3b'
                    };
                  }
                } catch {}
              }
              usedRelPaths.add(row.output_path.toLowerCase());
              clipBySeq.set(row.seq_index, {
                seq: row.seq_index,
                id: str(merged.id).trim(),
                abs,
                workAbs: abs,
                rel: row.output_path,
                bytes: fs.statSync(abs).size,
                upscaled,
                skipped: true
              });
              chainMetaByClip.set(abs, { rootClipAbs: abs, rootFirstFrameAbs: null });
            }
          } catch {}
        }
      }

      const getChainAnchorAbs = async (clipAbs) => {
        const meta = chainMetaByClip.get(clipAbs);
        if (!meta) return null;
        if (!meta.rootFirstFrameAbs) {
          const anchorFrame = await extractVideoFrame({
            video: meta.rootClipAbs,
            which: 'first',
            path: `.tmp/batch-anchor-${batchStamp}-${clipBySeq.size}.png`,
            restore: false
          });
          meta.rootFirstFrameAbs = anchorFrame.outAbs;
          batchAnchorTemps.push(anchorFrame.outAbs);
        }
        return meta.rootFirstFrameAbs;
      };

      const findGeneratedClipForRef = (ref, currentSeq) => {
        if (ref.kind === 'prev') {
          if (currentSeq <= 1) throw new PolicyError('Cannot reference previous video on item #1.');
          const prev = clipBySeq.get(currentSeq - 1);
          if (!prev) throw new PolicyError(`Previous item #${currentSeq - 1} has not been generated yet.`);
          return prev;
        }
        if (ref.kind === 'index') {
          if (ref.index >= currentSeq) {
            throw new PolicyError(`Batch index #${ref.index} has not been generated yet (current item is #${currentSeq}; reference an earlier index 1..${currentSeq - 1}).`);
          }
          const target = clipBySeq.get(ref.index);
          if (!target) throw new PolicyError(`Batch item #${ref.index} does not have a generated video yet.`);
          return target;
        }
        if (ref.kind === 'id') {
          const matches = [...clipBySeq.values()]
            .filter((c) => c.seq < currentSeq && c.id && c.id.toLowerCase() === ref.id);
          const match = matches[matches.length - 1];
          if (!match) {
            throw new PolicyError(`Reference "${ref.id}" does not match any earlier generated batch clip.`);
          }
          return match;
        }
        return null;
      };

      const resolveBatchMediaValue = async (raw, currentSeq, { expectVideo = false, restoreLast = true, onLastFrameChain = null } = {}) => {
        if (raw === undefined || raw === null) return '';
        const ref = parseBatchRef(raw, { expectVideo });
        if (ref) {
          const match = findGeneratedClipForRef(ref, currentSeq);
          const srcAbs = match.workAbs || match.abs;
          if (expectVideo || ref.which === 'video') return srcAbs;
          const which = ref.which === 'first' ? 'first' : 'last';
          const anchorAbs = which === 'last' && restoreLast ? await getChainAnchorAbs(srcAbs) : null;
          if (which === 'last' && onLastFrameChain) onLastFrameChain(srcAbs);
          const f = await extractVideoFrame({ video: srcAbs, which, anchor: anchorAbs, restore: restoreLast });
          reporter.log(`[video-batch] Extracted ${which} frame from item #${match.seq} -> ${f.outRel}`);
          return f.outAbs;
        }
        const s = str(raw).trim();
        if (!s) return '';
        if (!expectVideo && isVideoPath(s)) {
          const f = await extractVideoFrame({ video: s, which: 'last', restore: restoreLast });
          reporter.log(`[video-batch] Extracted last frame from video ${s} -> ${f.outRel}`);
          return f.outAbs;
        }
        return s;
      };

      const updateRowStatus = db.prepare(
        "UPDATE video_batch_items SET status = ?, output_path = COALESCE(?, output_path), upscaled_path = COALESCE(?, upscaled_path), error = ?, updated_at = datetime('now') WHERE id = ?"
      );

      const newlyGeneratedSeqs = [];
      const completedThisRun = new Set();
      const upscaledThisRun = new Set();
      let mergedInfo = null;

      try {
        while (true) {
          if (reporter.signal?.aborted) throw makeAbortError();

          const sessionOut = await withGpuExclusive(async () => {
            const pendingEntries = resolvedEntries.filter(
              ({ row }) => !completedThisRun.has(row.seq_index) && (reprocessDone || !clipBySeq.has(row.seq_index))
            );
            let pausedBetweenClips = null;

            if (pendingEntries.length > 0) {
              const startupReporter = {
                signal: reporter.signal,
                log: (line) => reporter.log(line),
                progress: (info) => reporter.progress({
                  ...info,
                  pause_mode: info.pause_mode !== undefined ? info.pause_mode : ctrl.pauseMode,
                  pause_state: info.pause_state !== undefined ? info.pause_state : ctrl.pauseState
                })
              };
              let child = null;
              let port = null;
              try {
                const started = await startVideoServer({ variant, loraArgs: allLoraArgs, musicModelDir, reporter: startupReporter });
                child = started.child;
                port = started.port;
                ctrl.child = child;
                ctrl.port = port;

                for (let idx = 0; idx < resolvedEntries.length; idx++) {
                  const { row, isLongVideo, merged } = resolvedEntries[idx];
                  const seq = row.seq_index;
                  if (completedThisRun.has(seq) || (!reprocessDone && clipBySeq.has(seq))) continue;
                  if (reporter.signal?.aborted) throw makeAbortError();

                  if (ctrl.pauseMode === 'now') {
                    ctrl.pauseState = 'paused_gufo';
                    reporter.log(`[video-batch] Paused before ${isLongVideo ? 'long video' : 'clip'} #${seq}. Waiting for Resume…`);
                    reporter.progress({
                      phase: 'paused',
                      progress: Math.round((completedThisRun.size / Math.max(1, resolvedEntries.length)) * 88),
                      step: seq,
                      total: resolvedEntries.length,
                      pause_mode: 'now',
                      pause_state: 'paused_gufo',
                      status: `Paused before ${isLongVideo ? 'long video' : 'clip'} #${seq} — click Resume to continue`
                    });
                    await waitForResume(ctrl, reporter.signal, child);
                    ctrl.pauseState = 'running';
                  }

                  const item = isLongVideo ? JSON.parse(JSON.stringify(merged)) : { ...merged };
                  const clipId = str(item.id).trim();
                  const restoreLast = item.restore_last_frame !== false;
                  let chainedFromClipAbs = null;

                  updateRowStatus.run('running', null, null, null, row.id);
                  try {
                    const safeId = clipId.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48);
                    let clipRel;
                    let clipAbs;
                    let jobId;
                    let bytes;
                    let itemFirstFrameResolved = '';

                    if (isLongVideo) {
                      const lvCfg = { ...(item.config || {}) };
                      const lvSegs = (Array.isArray(item.segments) ? item.segments : []).map((s) => ({ ...s }));

                      if (item.first_frame_from_last_video && (lvCfg.first_frame === undefined || lvCfg.first_frame === null || str(lvCfg.first_frame).trim() === '')) {
                        if (seq > 1) {
                          lvCfg.first_frame = '$PREV_LAST_FRAME';
                        } else {
                          const f = await extractVideoFrame({ video: undefined, which: 'last', restore: restoreLast });
                          reporter.log(`[video-batch] Extracted last frame from previous video ${f.srcRel} -> ${f.outRel} (bound to long-video first_frame)`);
                          lvCfg.first_frame = f.outAbs;
                        }
                      }
                      if (item.last_frame_from_last_video && (lvCfg.last_frame === undefined || lvCfg.last_frame === null || str(lvCfg.last_frame).trim() === '')) {
                        if (seq > 1) {
                          lvCfg.last_frame = '$PREV_LAST_FRAME';
                        } else {
                          const f = await extractVideoFrame({ video: undefined, which: 'last', restore: restoreLast });
                          reporter.log(`[video-batch] Extracted last frame from previous video ${f.srcRel} -> ${f.outRel} (bound to long-video last_frame)`);
                          lvCfg.last_frame = f.outAbs;
                        }
                      }

                      if (lvCfg.first_frame !== undefined && lvCfg.first_frame !== null && str(lvCfg.first_frame).trim() !== '') {
                        lvCfg.first_frame = await resolveBatchMediaValue(lvCfg.first_frame, seq, {
                          restoreLast,
                          onLastFrameChain: (srcAbs) => { chainedFromClipAbs = srcAbs; }
                        });
                      } else {
                        lvCfg.first_frame = '';
                      }
                      itemFirstFrameResolved = lvCfg.first_frame || '';

                      if (lvCfg.last_frame !== undefined && lvCfg.last_frame !== null && str(lvCfg.last_frame).trim() !== '') {
                        lvCfg.last_frame = await resolveBatchMediaValue(lvCfg.last_frame, seq, { restoreLast });
                      } else {
                        lvCfg.last_frame = '';
                      }

                      if (Array.isArray(lvCfg.reference_images)) {
                        const resolvedRefs = [];
                        for (const r of lvCfg.reference_images) {
                          if (r !== undefined && r !== null && str(r).trim() !== '') {
                            resolvedRefs.push(await resolveBatchMediaValue(r, seq, {
                              restoreLast,
                              onLastFrameChain: (srcAbs) => { if (!chainedFromClipAbs) chainedFromClipAbs = srcAbs; }
                            }));
                          }
                        }
                        lvCfg.reference_images = resolvedRefs;
                      }

                      for (const seg of lvSegs) {
                        if (seg.first_frame !== undefined && seg.first_frame !== null && str(seg.first_frame).trim() !== '') {
                          seg.first_frame = await resolveBatchMediaValue(seg.first_frame, seq, {
                            restoreLast,
                            onLastFrameChain: (srcAbs) => { if (!chainedFromClipAbs) chainedFromClipAbs = srcAbs; }
                          });
                        }
                        if (seg.last_frame !== undefined && seg.last_frame !== null && str(seg.last_frame).trim() !== '') {
                          seg.last_frame = await resolveBatchMediaValue(seg.last_frame, seq, { restoreLast });
                        }
                        if (Array.isArray(seg.reference_images)) {
                          const resolvedSegRefs = [];
                          for (const r of seg.reference_images) {
                            if (r !== undefined && r !== null && str(r).trim() !== '') {
                              resolvedSegRefs.push(await resolveBatchMediaValue(r, seq, {
                                restoreLast,
                                onLastFrameChain: (srcAbs) => { if (!chainedFromClipAbs) chainedFromClipAbs = srcAbs; }
                              }));
                            }
                          }
                          seg.reference_images = resolvedSegRefs;
                        }
                      }

                      const lvReqSpec = buildLongVideoRequest(lvCfg, lvSegs, { resolveVideoLoras });
                      const explicitPath = cleanOptionalString(item.path) || cleanOptionalString(lvCfg.path);
                      let clipBase = explicitPath || (safeId ? `ai_videos/${safeId}-${batchStamp}.mp4` : `ai_videos/batch-long-video-${batchStamp}-${seq}.mp4`);
                      if (!explicitPath && usedRelPaths.has(clipBase.toLowerCase())) {
                        clipBase = safeId ? `ai_videos/${safeId}-${seq}-${batchStamp}.mp4` : `ai_videos/batch-long-video-${batchStamp}-${seq}.mp4`;
                      }
                      usedRelPaths.add(clipBase.toLowerCase());
                      clipRel = /\.mp4$/i.test(clipBase) ? clipBase : `${clipBase}.mp4`;
                      clipAbs = resolvePath(clipRel, { mustExist: false });
                      fs.mkdirSync(path.dirname(clipAbs), { recursive: true });

                      const itemReporter = {
                        signal: reporter.signal,
                        log: (line) => reporter.log(line),
                        progress(info = {}) {
                          const itemPct = Number(info.progress) || 0;
                          const doneBefore = resolvedEntries.slice(0, idx).length;
                          const overall = Math.min(88, Math.round(10 + ((doneBefore + itemPct / 100) / resolvedEntries.length) * 78));
                          const baseStatus = `Long Video #${seq}/${resolvedEntries.length}${clipId ? ` (${clipId})` : ''} (${lvSegs.length} segs): ${info.status || 'Running'}`;
                          ctrl.lastClipStatus = baseStatus;
                          const suffix = ctrl.pauseMode === 'after_current' ? ' · Pausing after current item' : '';
                          const pMode = info.pause_mode !== undefined ? info.pause_mode : ctrl.pauseMode;
                          const pState = info.pause_state !== undefined ? info.pause_state : ctrl.pauseState;
                          reporter.progress({
                            ...info,
                            progress: overall,
                            step: seq,
                            total: resolvedEntries.length,
                            pause_mode: pMode,
                            pause_state: pState,
                            status: info.phase === 'paused' || info.phase === 'resuming' ? info.status : `${baseStatus}${suffix}`
                          });
                        }
                      };

                      if (ctrl.pauseState === 'resuming') ctrl.pauseState = 'running';
                      ctrl.apiPrefix = '/v1/long-videos';
                      reporter.log(`[video-batch] Starting long video #${seq}/${resolvedEntries.length}${clipId ? ` [${clipId}]` : ''} (${lvSegs.length} seg(s), ~${lvReqSpec.totals.total_seconds}s) -> ${clipRel}`);
                      const lvJob = await submitLongVideoJob(port, lvReqSpec, itemReporter);
                      jobId = lvJob.id;
                      ctrl.jobId = jobId;
                      await pollLongVideoJob(port, jobId, child, itemReporter, ctrl, waitForResume);
                      ctrl.jobId = null;
                      bytes = await downloadLongVideoContent(port, jobId, clipAbs, itemReporter);
                    } else {
                      if ((item.first_frame_from_last_video || item.use_prev_last_frame) && (item.first_frame === undefined || item.first_frame === null || str(item.first_frame).trim() === '')) {
                        if (seq > 1) {
                          item.first_frame = '$PREV_LAST_FRAME';
                        } else {
                          const f = await extractVideoFrame({ video: undefined, which: 'last', restore: restoreLast });
                          reporter.log(`[video-batch] Extracted last frame from previous video ${f.srcRel} -> ${f.outRel} (bound to first_frame)`);
                          item.first_frame = f.outAbs;
                        }
                      }
                      if (item.last_frame_from_last_video && (item.last_frame === undefined || item.last_frame === null || str(item.last_frame).trim() === '')) {
                        if (seq > 1) {
                          item.last_frame = '$PREV_LAST_FRAME';
                        } else {
                          const f = await extractVideoFrame({ video: undefined, which: 'last', restore: restoreLast });
                          reporter.log(`[video-batch] Extracted last frame from previous video ${f.srcRel} -> ${f.outRel} (bound to last_frame)`);
                          item.last_frame = f.outAbs;
                        }
                      }
                      if (item.use_prev_pose_continuation && (item.pose_continuation_image === undefined || item.pose_continuation_image === null || str(item.pose_continuation_image).trim() === '')) {
                        item.pose_continuation_image = '$PREV_LAST_FRAME';
                      }

                      if (item.first_frame !== undefined && item.first_frame !== null && str(item.first_frame).trim() !== '') {
                        item.first_frame = await resolveBatchMediaValue(item.first_frame, seq, {
                          restoreLast,
                          onLastFrameChain: (srcAbs) => { chainedFromClipAbs = srcAbs; }
                        });
                      } else {
                        delete item.first_frame;
                      }
                      itemFirstFrameResolved = item.first_frame || '';

                      if (item.last_frame !== undefined && item.last_frame !== null && str(item.last_frame).trim() !== '') {
                        item.last_frame = await resolveBatchMediaValue(item.last_frame, seq, { restoreLast });
                      } else {
                        delete item.last_frame;
                      }

                      if (item.pose_continuation_image !== undefined && item.pose_continuation_image !== null && str(item.pose_continuation_image).trim() !== '') {
                        item.pose_continuation_image = await resolveBatchMediaValue(item.pose_continuation_image, seq, {
                          restoreLast,
                          onLastFrameChain: (srcAbs) => { if (!chainedFromClipAbs) chainedFromClipAbs = srcAbs; }
                        });
                      } else {
                        delete item.pose_continuation_image;
                      }

                      if (item.video !== undefined && item.video !== null && str(item.video).trim() !== '') {
                        item.video = await resolveBatchMediaValue(item.video, seq, { expectVideo: true, restoreLast });
                      } else {
                        delete item.video;
                      }

                      if (Array.isArray(item.reference_images)) {
                        const resolvedRefs = [];
                        for (const r of item.reference_images) {
                          if (r !== undefined && r !== null && str(r).trim() !== '') {
                            resolvedRefs.push(await resolveBatchMediaValue(r, seq, {
                              restoreLast,
                              onLastFrameChain: (srcAbs) => { if (!chainedFromClipAbs) chainedFromClipAbs = srcAbs; }
                            }));
                          }
                        }
                        item.reference_images = resolvedRefs;
                      }

                      const reqSpec = buildVideoRequest(item, item.video !== undefined ? { sourceVideoPath: item.video } : {});
                      let clipBase = str(item.path).trim() || (safeId ? `ai_videos/${safeId}-${batchStamp}.mp4` : `ai_videos/batch-video-${batchStamp}-${seq}.mp4`);
                      if (!str(item.path).trim() && usedRelPaths.has(clipBase.toLowerCase())) {
                        clipBase = safeId ? `ai_videos/${safeId}-${seq}-${batchStamp}.mp4` : `ai_videos/batch-video-${batchStamp}-${seq}.mp4`;
                      }
                      usedRelPaths.add(clipBase.toLowerCase());
                      clipRel = /\.mp4$/i.test(clipBase) ? clipBase : `${clipBase}.mp4`;
                      clipAbs = resolvePath(clipRel, { mustExist: false });
                      fs.mkdirSync(path.dirname(clipAbs), { recursive: true });

                      const itemReporter = {
                        signal: reporter.signal,
                        log: (line) => reporter.log(line),
                        progress(info = {}) {
                          const itemPct = Number(info.progress) || 0;
                          const doneBefore = resolvedEntries.slice(0, idx).length;
                          const overall = Math.min(88, Math.round(10 + ((doneBefore + itemPct / 100) / resolvedEntries.length) * 78));
                          const baseStatus = `Clip #${seq}/${resolvedEntries.length}${clipId ? ` (${clipId})` : ''}: ${info.status || 'Running'}`;
                          ctrl.lastClipStatus = baseStatus;
                          const suffix = ctrl.pauseMode === 'after_current' ? ' · Pausing after current clip' : '';
                          const pMode = info.pause_mode !== undefined ? info.pause_mode : ctrl.pauseMode;
                          const pState = info.pause_state !== undefined ? info.pause_state : ctrl.pauseState;
                          reporter.progress({
                            ...info,
                            progress: overall,
                            step: seq,
                            total: resolvedEntries.length,
                            pause_mode: pMode,
                            pause_state: pState,
                            status: info.phase === 'paused' || info.phase === 'resuming' ? info.status : `${baseStatus}${suffix}`
                          });
                        }
                      };

                      if (ctrl.pauseState === 'resuming') ctrl.pauseState = 'running';
                      ctrl.apiPrefix = '/v1/videos';
                      reporter.log(`[video-batch] Starting clip #${seq}/${resolvedEntries.length}${clipId ? ` [${clipId}]` : ''} -> ${clipRel}`);
                      jobId = await submitVideoJob(port, reqSpec, itemReporter);
                      ctrl.jobId = jobId;
                      await pollVideoJob(port, jobId, child, itemReporter, ctrl);
                      ctrl.jobId = null;
                      bytes = await downloadVideoContent(port, jobId, clipAbs, itemReporter);
                    }

                    let workAbs = clipAbs;
                    if (batchInterCodec !== 'none') {
                      const intermExt = batchInterCodec === 'ffv1' ? '.mkv' : '.mp4';
                      const intermRel = shouldMerge
                        ? `.tmp/batch-interm-${batchStamp}-${seq}${intermExt}`
                        : (batchInterCodec === 'ffv1' ? `${clipRel.replace(/\.mp4$/i, '')}.mkv` : clipRel);
                      const exported = await exportIntermediateClip({
                        src: clipAbs,
                        path: intermRel,
                        codec: batchInterCodec
                      });
                      workAbs = exported.abs;
                      if (shouldMerge && path.resolve(exported.abs) !== path.resolve(clipAbs)) {
                        batchIntermTemps.push(exported.abs);
                      }
                      reporter.log(`[video-batch] Exported ${batchInterCodec} intermediate for item #${seq} -> ${exported.rel}`);
                    }

                    recordLastVideo(clipAbs);
                    if (chainedFromClipAbs && chainMetaByClip.has(chainedFromClipAbs)) {
                      chainMetaByClip.set(workAbs, chainMetaByClip.get(chainedFromClipAbs));
                    } else {
                      const initAnchorAbs = itemFirstFrameResolved ? resolvePath(itemFirstFrameResolved, { mustExist: true }) : null;
                      chainMetaByClip.set(workAbs, { rootClipAbs: workAbs, rootFirstFrameAbs: initAnchorAbs });
                    }
                    const savedClip = { seq, id: clipId, isLongVideo, abs: clipAbs, workAbs, rel: clipRel, bytes, jobId, upscaled: null };
                    clipBySeq.set(seq, savedClip);
                    completedThisRun.add(seq);
                    newlyGeneratedSeqs.push(seq);
                    updateRowStatus.run('done', clipRel, null, null, row.id);
                    reporter.log(`[video-batch] ${isLongVideo ? 'Long video' : 'Clip'} #${seq}/${resolvedEntries.length}${clipId ? ` [${clipId}]` : ''} saved (${Math.round(bytes / 1024)} KB)`);

                    const hasMorePending = resolvedEntries.slice(idx + 1).some(
                      ({ row: r }) => !completedThisRun.has(r.seq_index) && (reprocessDone || !clipBySeq.has(r.seq_index))
                    );
                    if (ctrl.pauseMode === 'after_current' && (hasMorePending || shouldUpscale)) {
                      pausedBetweenClips = { afterSeq: seq, reason: 'clip' };
                      ctrl.pauseState = 'restarting_llm';
                      reporter.log(`[video-batch] Clip #${seq} completed. Stopping video server & starting LLM while waiting for Resume…`);
                      reporter.progress({
                        phase: 'pausing',
                        progress: Math.round((clipBySeq.size / Math.max(1, resolvedEntries.length)) * 88),
                        step: seq,
                        total: resolvedEntries.length,
                        pause_mode: 'after_current',
                        pause_state: 'restarting_llm',
                        status: `Clip #${seq} finished · Starting LLM server…`
                      });
                      break;
                    }
                  } catch (err) {
                    ctrl.jobId = null;
                    if (reporter.signal?.aborted || err?.name === 'AbortError') {
                      updateRowStatus.run('pending', null, null, null, row.id);
                      throw err;
                    }
                    updateRowStatus.run('failed', null, null, str(err?.message || err), row.id);
                    throw err;
                  }
                }
              } finally {
                ctrl.jobId = null;
                ctrl.port = null;
                ctrl.child = null;
                if (child) await killChild(child);
              }
            }

            // Phase 2: Upscale with SeedVR2 if opted and not pausing between clips
            const orderedClips = resolvedEntries
              .map(({ row }) => ({ row, clip: clipBySeq.get(row.seq_index) }))
              .filter((x) => !!x.clip);

            if (!pausedBetweenClips && shouldUpscale && orderedClips.length > 0) {
              const toUpscale = orderedClips.filter(
                ({ clip }) => !upscaledThisRun.has(clip.seq) && (reprocessDone || !clip.upscaled)
              );
              for (let u = 0; u < toUpscale.length; u++) {
                if (reporter.signal?.aborted) throw makeAbortError();
                if (ctrl.pauseMode === 'now') {
                  ctrl.pauseState = 'paused_gufo';
                  reporter.log(`[video-batch] Paused before upscaling clip #${toUpscale[u].clip.seq}. Waiting for Resume…`);
                  reporter.progress({
                    phase: 'paused',
                    progress: 85,
                    step: u + 1,
                    total: toUpscale.length,
                    pause_mode: 'now',
                    pause_state: 'paused_gufo',
                    status: `Paused before upscaling clip #${toUpscale[u].clip.seq} — click Resume to continue`
                  });
                  await waitForResume(ctrl, reporter.signal);
                  ctrl.pauseState = 'running';
                }
                const { row, clip } = toUpscale[u];
                const upReporter = {
                  signal: reporter.signal,
                  log: (line) => reporter.log(line),
                  progress(info = {}) {
                    const subPct = Number(info.progress) || 0;
                    const overall = Math.min(94, Math.round(80 + ((u + subPct / 100) / toUpscale.length) * 14));
                    const baseStatus = `Upscaling #${clip.seq} (${u + 1}/${toUpscale.length})${clip.id ? ` [${clip.id}]` : ''}: ${info.status || 'Running'}`;
                    ctrl.lastClipStatus = baseStatus;
                    const suffix = ctrl.pauseMode === 'after_current' ? ' · Pausing after current clip' : '';
                    reporter.progress({
                      ...info,
                      progress: overall,
                      step: u + 1,
                      total: toUpscale.length,
                      pause_mode: ctrl.pauseMode,
                      pause_state: ctrl.pauseState,
                      status: `${baseStatus}${suffix}`
                    });
                  }
                };
                reporter.log(`[video-batch] Upscaling clip #${clip.seq} before merge (${args.upscale_model || '3b'} ${Number(args.upscale_scale) === 4 ? 4 : 2}x)…`);
                const upRes = await runUpscaleVideoOnce({
                  srcAbs: clip.workAbs || clip.abs,
                  model: args.upscale_model,
                  scale: args.upscale_scale,
                  targetHeight: args.upscale_target_height,
                  steps: args.upscale_steps,
                  seed: args.upscale_seed,
                  outDir: path.dirname(clip.abs),
                  reporter: upReporter
                });
                const upRel = path.relative(workdir, upRes.abs).replace(/\\/g, '/') || upRes.rel;
                clip.upscaled = { abs: upRes.abs, rel: upRel, bytes: upRes.bytes, scale: upRes.scale, variant: upRes.variant };
                upscaledThisRun.add(clip.seq);
                updateRowStatus.run('done', clip.rel, upRel, null, row.id);
                reporter.log(`[video-batch] Upscaled clip #${clip.seq} -> ${upRel} (${Math.round(upRes.bytes / 1024)} KB)`);
                if (ctrl.pauseMode === 'after_current' && u + 1 < toUpscale.length) {
                  pausedBetweenClips = { afterSeq: clip.seq, reason: 'upscale' };
                  ctrl.pauseState = 'restarting_llm';
                  reporter.log(`[video-batch] Finished upscaling #${clip.seq}. Starting LLM while waiting for Resume…`);
                  reporter.progress({
                    phase: 'pausing',
                    progress: Math.round(80 + ((u + 1) / toUpscale.length) * 14),
                    step: u + 1,
                    total: toUpscale.length,
                    pause_mode: 'after_current',
                    pause_state: 'restarting_llm',
                    status: `Upscaled clip #${clip.seq} · Starting LLM server…`
                  });
                  break;
                }
              }
            }

            // Phase 3: Merge if opted and not pausing between clips
            if (!pausedBetweenClips && shouldMerge && orderedClips.length > 0) {
              reporter.progress({ phase: 'merging', progress: 96, pause_mode: null, pause_state: 'running', status: `Merging ${orderedClips.length} clip(s) into ${mergedRel}…` });
              reporter.log(`[video-batch] Merging ${orderedClips.length} clip(s) -> ${mergedRel}`);
              mergedInfo = await mergeVideoFiles({
                videos: orderedClips.map(({ clip }) => clip.upscaled?.abs || clip.workAbs || clip.abs),
                path: mergedRel,
                reencode: args.reencode === true,
                crf: args.crf
              });
            }

            return { pausedBetweenClips, orderedClips };
          }, { onLog: (line) => reporter.log(line), signal: reporter.signal });

          if (sessionOut.pausedBetweenClips) {
            if (ctrl.pauseState === 'resuming' && ctrl.pauseMode !== 'after_current') {
              ctrl.pauseState = 'running';
              continue;
            }
            const { afterSeq } = sessionOut.pausedBetweenClips;
            const latestRows = listVideoBatchRows(scopeKey);
            const doneCount = latestRows.filter((r) => r.status === 'done').length;
            const totalCount = latestRows.length;
            ctrl.pauseState = 'paused_between_clips';
            reporter.log(`[video-batch] Paused after clip #${afterSeq} (${doneCount}/${totalCount} done). LLM server is running; waiting for Resume…`);
            reporter.progress({
              phase: 'paused',
              progress: Math.round((doneCount / Math.max(1, totalCount)) * 100),
              step: doneCount,
              total: totalCount,
              pause_mode: 'after_current',
              pause_state: 'paused_between_clips',
              status: `Paused after clip #${afterSeq} (${doneCount}/${totalCount} done) · LLM running — click Resume to continue`
            });
            await waitForResume(ctrl, reporter.signal);
            ctrl.pauseState = 'running';
            reporter.log('[video-batch] Resumed by user: closing LLM server and restarting MiniMax H3…');
            reporter.progress({
              phase: 'resuming',
              progress: Math.round((doneCount / Math.max(1, totalCount)) * 100),
              step: doneCount,
              total: totalCount,
              pause_mode: null,
              pause_state: 'resuming',
              status: 'Closing LLM server and restarting MiniMax H3…'
            });
            continue;
          }

          const orderedClips = sessionOut.orderedClips;
          const latestRows = listVideoBatchRows(scopeKey);
          reporter.progress({ phase: 'done', progress: 100, step: latestRows.length, total: latestRows.length, pause_mode: null, pause_state: 'done', status: 'Completed' });
          const clipLines = orderedClips.map(({ clip }) =>
            `#${clip.seq}. ${clip.id ? `[${clip.id}] ` : ''}${clip.rel} (${Math.round(clip.bytes / 1024)} KB)${clip.skipped ? ' [previously done]' : ''}` +
            (clip.upscaled ? ` -> upscaled: ${clip.upscaled.rel} (${Math.round(clip.upscaled.bytes / 1024)} KB)` : '')
          );
          return `Processed ${orderedClips.length} video batch item(s) with MiniMax H3 (${variant}) (${newlyGeneratedSeqs.length} newly generated):\n` +
            clipLines.join('\n') +
            (mergedInfo ? `\n\nMerged video:\n${mergedInfo.rel} (${Math.round(mergedInfo.bytes / 1024)} KB) [${mergedInfo.method}]` : '') +
            `\nThe video server was stopped and the LLM server was restarted.`;
        }
      } finally {
        activeVideoRuns.delete(ctrlKey);
        for (const f of batchAnchorTemps) {
          try { fs.unlinkSync(f); } catch {}
        }
        for (const f of batchIntermTemps) {
          try { fs.unlinkSync(f); } catch {}
        }
        reporter.flush();
      }
    }
  },
  {
    name: 'merge_videos',
    destructive: true,
    description:
      'Merge/concatenate 2 or more existing video files (MP4/WebM/MOV/MKV) sequentially into a single combined MP4 in the chat folder using ffmpeg without stopping the LLM server (default). ' +
      'If upscale=true, upscales each video with SeedVR2 first (freeing VRAM while upscaling, then restarting the LLM server) before merging. ' +
      'Automatically adapts mismatched resolutions/aspect ratios or audio streams, and saves to ai_videos/merged-video-<timestamp>.mp4 by default.',
    inputSchema: {
      type: 'object',
      properties: {
        videos: {
          type: 'array',
          minItems: 2,
          maxItems: 50,
          items: { type: 'string' },
          description: 'Ordered array of video paths to merge end-to-end (e.g. ["ai_videos/clip1.mp4", "ai_videos/clip2.mp4"]).'
        },
        path: { type: 'string', description: 'Optional output MP4 (or MKV when intermediate=true & intermediate_codec="ffv1") path relative to the chat folder. Default: ai_videos/merged-video-<timestamp>.mp4.' },
        reencode: { type: 'boolean', description: 'Force H.264/AAC re-encoding + resolution normalization (default false; auto-enabled if clips differ in resolution, audio, or use FFV1/non-MP4 codecs).' },
        intermediate: { type: 'boolean', description: 'If true, export this stitched clip as a near-lossless intermediate (-crf 10 or -c:v ffv1) rather than compressing to final MP4 yet (default false).' },
        intermediate_codec: { type: 'string', enum: ['none', 'crf10', 'ffv1'], description: 'FFmpeg intermediate export codec ("crf10" for -crf 10, "ffv1" for -c:v ffv1 lossless MKV) when intermediate=true (defaults to "crf10").' },
        crf: { type: 'number', description: 'Optional CRF for final stitched MP4 compression (default 18; ignored when stream-copying or intermediate=true).' },
        ...BATCH_UPSCALE_PROPS
      },
      required: ['videos']
    },
    async handler(args) {
      const vids = args.videos ?? args.paths ?? args.clips ?? args.inputs ?? args.files;
      if (!Array.isArray(vids) || vids.length < 2) {
        throw new PolicyError('Pass at least 2 video paths in "videos" to merge.');
      }
      const shouldUpscale = (args.upscale ?? args.upscale_before_merge) === true;
      const interCodec = normalizeIntermediateCodec(args.intermediate_codec);
      const isIntermediate = args.intermediate === true;
      if (!shouldUpscale) {
        const res = await mergeVideoFiles({
          videos: vids,
          path: args.path,
          reencode: args.reencode === true,
          intermediateCodec: interCodec,
          intermediate: isIntermediate,
          crf: args.crf
        });
        return `Merged ${res.count} video(s) into ${res.rel} (${Math.round(res.bytes / 1024)} KB) [${res.method}].`;
      }

      const workdir = path.resolve(resolvePath('.', { mustExist: true }));
      const aiVideosDir = resolvePath('ai_videos', { mustExist: false });
      const absInputs = vids.map((raw) => {
        const p = str(raw).trim();
        if (!p) throw new PolicyError('Video paths in "videos" must not be empty.');
        const abs = resolvePath(p, { mustExist: true });
        let st;
        try { st = fs.statSync(abs); } catch { st = null; }
        if (!st || !st.isFile()) throw new PolicyError(`Video path "${p}" is not a readable file.`);
        return abs;
      });
      assertUpscalerReady();

      const reporter = await createProgressReporter('merge_videos');
      try {
        return await withGpuExclusive(async () => {
          const upscaled = [];
          for (let i = 0; i < absInputs.length; i++) {
            if (reporter.signal?.aborted) throw makeAbortError();
            const srcAbs = absInputs[i];
            const relFromAi = path.relative(aiVideosDir, srcAbs);
            const inAiVideos = relFromAi && !relFromAi.startsWith('..') && !path.isAbsolute(relFromAi);
            const targetDir = inAiVideos ? path.dirname(srcAbs) : aiVideosDir;
            const upReporter = {
              signal: reporter.signal,
              log: (line) => reporter.log(line),
              progress(info = {}) {
                const subPct = Number(info.progress) || 0;
                const overall = Math.min(90, Math.round(10 + ((i + subPct / 100) / absInputs.length) * 80));
                reporter.progress({
                  ...info,
                  progress: overall,
                  step: i + 1,
                  total: absInputs.length,
                  status: `Upscaling ${i + 1}/${absInputs.length}: ${info.status || 'Running'}`
                });
              }
            };
            reporter.log(`[merge_videos] Upscaling input ${i + 1}/${absInputs.length} (${args.upscale_model || '3b'} ${Number(args.upscale_scale) === 4 ? 4 : 2}x)…`);
            const upRes = await runUpscaleVideoOnce({
              srcAbs,
              model: args.upscale_model,
              scale: args.upscale_scale,
              targetHeight: args.upscale_target_height,
              steps: args.upscale_steps,
              seed: args.upscale_seed,
              outDir: targetDir,
              reporter: upReporter
            });
            const upRel = path.relative(workdir, upRes.abs).replace(/\\/g, '/') || upRes.rel;
            upscaled.push({ abs: upRes.abs, rel: upRel, bytes: upRes.bytes, variant: upRes.variant, scale: upRes.scale });
          }

          reporter.progress({ phase: 'merging', progress: 93, status: `Merging ${upscaled.length} upscaled clip(s)…` });
          reporter.log(`[merge_videos] Merging ${upscaled.length} upscaled clip(s)…`);
          const merged = await mergeVideoFiles({
            videos: upscaled.map((u) => u.abs),
            path: args.path,
            reencode: args.reencode === true,
            intermediateCodec: interCodec,
            intermediate: isIntermediate,
            crf: args.crf
          });
          reporter.progress({ phase: 'done', progress: 100, step: absInputs.length, total: absInputs.length, status: 'Completed' });
          const upLines = upscaled.map((u, idx) => `${idx + 1}. ${u.rel} (${Math.round(u.bytes / 1024)} KB)`);
          return `Upscaled ${upscaled.length} clip(s) with SeedVR2 (${upscaled[0]?.variant || 'seedvr2-3b'}, ${upscaled[0]?.scale || 2}x) and merged into ${merged.rel} (${Math.round(merged.bytes / 1024)} KB) [${merged.method}]:\n` +
            upLines.join('\n') +
            `\nThe LLM server was restarted.`;
        }, { onLog: (line) => reporter.log(line), signal: reporter.signal });
      } finally {
        reporter.flush();
      }
    }
  }
];

const longVideoDeps = {
  formatMiniMaxH3Prompt,
  resolveVideoLoras,
  startVideoServer,
  recordLastVideo,
  activeVideoRuns,
  waitForResume,
  currentScope: currentBatchScope,
  loraSchema: LORA_SCHEMA,
  promptRules: MINIMAX_H3_PROMPT_RULES
};

/** Execute a long-video plan (used by `video_agent__process_long_video`). */
export function runLongVideoFromPlan({ config, segments, outRel, toolName = 'process_long_video' }) {
  return executeLongVideoJob({ config, segments, outRel, toolName, deps: longVideoDeps });
}

videoTools.push(...createLongVideoTools(longVideoDeps));
