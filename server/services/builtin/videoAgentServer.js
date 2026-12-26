/**
 * Built-in MCP server: `video_agent` (End-to-End Video Production Pipeline).
 *
 * Orchestrates full start-to-end video production inside `<workdir>/studio/`:
 *   1. `init_project` / `get_project_state`: Project config & asset manifest (`studio/project.json`)
 *   2. `create_character_sheet`: 1 single image per sheet (1 close-up + 3 full-body views
 *      from all sides) and multiple sheets for different lighting conditions and dressing changes at 1280x960
 *   3. `create_object_sheet`: 1 single image per object (1 close-up + 2 side views) at 1280x960
 *   4. `create_location_sheet`: 1 four-quadrant image (2x2 grid) covering exterior/interior,
 *      day/night, and multiple weather conditions at 1280x960
 *   5. `create_audio_asset`: Character voice references & dialogue (Qwen3-TTS + ref cloning),
 *      object sounds/SFX, background music (BGM), and user reference audio registration
 *   6. `plan_shots`: 8-second shot breakdown with 3-5 words/sec dialogue validation (or silent when dialogue is unnecessary),
 *      high modern lighting/daylight, close-up framing with long-dialogue reaction cutaways, background music,
 *      multi-cut or previous-shot last-frame continuation, and MiniMax H3 Ref2VA 6-section prompts
 *   7. `generate_shots`: Sequential MiniMax H3 generation (defaults: variant="original",
 *      steps=35, cfg=1, teacache=on, 8s, 416x768 portrait), automatic last-frame -> first_frame
 *      chaining, and FFmpeg audio mixing
 *   8. `assemble_final_video`: Merges all shots (with optional SeedVR2 upscale + master BGM ducking)
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { resolvePath, PolicyError } from './policy.js';
import { createProgressReporter, stamp } from './gpuMedia.js';
import { runImageBatchItems } from './imageServer.js';
import { ttsTools } from './ttsServer.js';
import {
  MINIMAX_H3_PROMPT_RULES,
  formatMiniMaxH3Prompt,
  buildVideoRequest,
  resolveVideoLoras,
  startVideoServer,
  submitVideoJob,
  pollVideoJob,
  downloadVideoContent,
  extractVideoFrame,
  mergeVideoFiles,
  assertUpscalerReady,
  runUpscaleVideoOnce,
  upscaleVideo,
  recordLastVideo,
  envWithFfmpeg,
  runFfmpeg,
  probeVideoStream,
  LONG_VIDEO_LIMITS,
  LONG_VIDEO_ACE_MUSIC_SCHEMA,
  estimateLongSegmentFrames,
  normalizeLongVideoConfig,
  normalizeLongVideoSegment,
  validateLongVideoPlanTotals,
  runLongVideoFromPlan,
  enqueueLongVideoIntoBatch
} from './videoServer.js';
import { killChild, withGpuExclusive, makeAbortError } from './gpuMedia.js';
import {
  assertRequiredVideoParams,
  requiredParamNames,
  cleanOptionalString,
  VIDEO_AGENT_GENERATE_SHOTS_PARAM_SPECS,
  VIDEO_AGENT_INIT_LONG_VIDEO_PARAM_SPECS,
  VIDEO_AGENT_ADD_LONG_VIDEO_SEGMENT_PARAM_SPECS,
  VIDEO_AGENT_INSERT_LONG_VIDEO_SEGMENT_PARAM_SPECS,
  VIDEO_AGENT_PROCESS_LONG_VIDEO_PARAM_SPECS
} from './videoParamSpecs.js';

const str = (v) => (typeof v === 'string' ? v : v == null ? '' : String(v));

export const VIDEO_AGENT_DEFAULTS = {
  video_model: 'minimax-h3',
  variant: 'original',
  steps: 35,
  cfg_scale: 1,
  enable_teacache: true,
  shot_seconds: 8,
  video_size: '416x768',
  image_size: '1280x960',
  min_words_per_second: 3,
  words_per_second: 5,
  decode_audio: true
};

const STUDIO_DIR = 'studio';
const PROJECT_REL = `${STUDIO_DIR}/project.json`;
const STORYBOARD_REL = `${STUDIO_DIR}/storyboard.md`;
const SHOT_PLAN_REL = `${STUDIO_DIR}/shots/shot_plan.json`;

function slugify(raw, fallback = 'item') {
  const s = str(raw)
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 48);
  return s || fallback;
}

function workdirRoot() {
  return path.resolve(resolvePath('.', { mustExist: true }));
}

function toRel(absPath) {
  const rel = path.relative(workdirRoot(), absPath).replace(/\\/g, '/');
  return rel || path.basename(absPath);
}

function ensureStudioDirs() {
  const dirs = [
    STUDIO_DIR,
    `${STUDIO_DIR}/characters`,
    `${STUDIO_DIR}/objects`,
    `${STUDIO_DIR}/locations`,
    `${STUDIO_DIR}/audio/refs`,
    `${STUDIO_DIR}/audio/voices`,
    `${STUDIO_DIR}/audio/sfx`,
    `${STUDIO_DIR}/audio/bgm`,
    `${STUDIO_DIR}/shots`,
    `${STUDIO_DIR}/final`
  ];
  for (const d of dirs) {
    fs.mkdirSync(resolvePath(d, { mustExist: false }), { recursive: true });
  }
}

function defaultProject(overrides = {}) {
  return {
    version: 1,
    title: str(overrides.title).trim() || 'Untitled Video Project',
    synopsis: str(overrides.synopsis).trim(),
    style: str(overrides.style).trim() || 'Live-action cinematic film with bright high modern lighting or crisp natural daylight, close-up intimate framing, shallow depth of field, and clean modern color grading',
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    config: { ...VIDEO_AGENT_DEFAULTS },
    characters: {},
    objects: {},
    locations: {},
    audio_assets: {},
    shots: [],
    long_video: null,
    final_video: null
  };
}

function loadProject({ createIfMissing = false } = {}) {
  const abs = resolvePath(PROJECT_REL, { mustExist: false });
  if (!fs.existsSync(abs)) {
    if (!createIfMissing) {
      throw new PolicyError('No video project initialized yet. Call `video_agent__init_project` first.');
    }
    ensureStudioDirs();
    const p = defaultProject();
    saveProject(p);
    return p;
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(abs, 'utf8'));
    const base = defaultProject();
    return {
      ...base,
      ...parsed,
      config: { ...VIDEO_AGENT_DEFAULTS, ...(parsed?.config || {}) },
      characters: parsed?.characters || {},
      objects: parsed?.objects || {},
      locations: parsed?.locations || {},
      audio_assets: parsed?.audio_assets || {},
      shots: Array.isArray(parsed?.shots) ? parsed.shots : [],
      long_video: parsed?.long_video || null
    };
  } catch (err) {
    throw new PolicyError(`Failed to read ${PROJECT_REL}: ${err.message}`);
  }
}

function saveProject(project) {
  ensureStudioDirs();
  project.updated_at = new Date().toISOString();
  const abs = resolvePath(PROJECT_REL, { mustExist: false });
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, JSON.stringify(project, null, 2), 'utf8');
  return abs;
}

export function countDialogueWords(text) {
  const clean = str(text)
    .replace(/\[[^\]]+\]/g, ' ')
    .replace(/<\/?d>/gi, ' ')
    .replace(/<scenetrans>/gi, ' ')
    .trim();
  if (!clean) return 0;
  return clean.split(/\s+/).filter(Boolean).length;
}

function normalizeDialogueEntries(rawDialogue) {
  if (!rawDialogue) return [];
  if (typeof rawDialogue === 'string') {
    const t = rawDialogue.trim();
    if (!t) return [];
    return [{ speaker_id: '', speaker_name: 'Speaker', language: 'English', text: t, off_screen: false }];
  }
  if (Array.isArray(rawDialogue)) {
    return rawDialogue
      .map((d) => {
        if (!d) return null;
        if (typeof d === 'string') {
          const t = d.trim();
          return t ? { speaker_id: '', speaker_name: 'Speaker', language: 'English', text: t, off_screen: false } : null;
        }
        const t = str(d.text || d.line).trim();
        if (!t) return null;
        return {
          speaker_id: str(d.speaker_id || d.character_id).trim(),
          speaker_name: str(d.speaker_name || d.speaker || d.character_id || 'Speaker').trim(),
          language: str(d.language || 'English').trim() || 'English',
          voice_traits: str(d.voice_traits).trim(),
          text: t,
          start_sec: d.start_sec != null && d.start_sec !== '' ? Number(d.start_sec) : undefined,
          off_screen: d.off_screen === true
        };
      })
      .filter(Boolean);
  }
  return [];
}

export function analyzeDialoguePacing(rawDialogue, seconds = 8, wordsPerSecond = 5, minWordsPerSecond = 3) {
  const entries = normalizeDialogueEntries(rawDialogue);
  const wps = Math.max(1, Number(wordsPerSecond) || 5);
  const minWps = Math.max(1, Math.min(wps, Number(minWordsPerSecond) || 3));
  const dur = Math.max(1, Number(seconds) || 8);
  const maxWords = Math.floor(dur * wps);
  const minWords = Math.floor(dur * minWps);
  let totalWords = 0;
  const breakdown = entries.map((e, idx) => {
    const words = countDialogueWords(e.text);
    totalWords += words;
    return {
      index: idx + 1,
      speaker: e.speaker_name || e.speaker_id || `Speaker ${idx + 1}`,
      words,
      estimated_sec: Number((words / wps).toFixed(2)),
      text: e.text
    };
  });
  const estimatedSec = Number((totalWords / wps).toFixed(2));
  const actualWps = totalWords > 0 ? Number((totalWords / dur).toFixed(2)) : 0;
  const pacingStatus = totalWords === 0
    ? 'silent'
    : (totalWords > maxWords ? 'over_budget' : (totalWords < minWords ? 'sparse' : 'optimal'));
  return {
    entries,
    word_count: totalWords,
    min_words: minWords,
    max_words: maxWords,
    min_words_per_second: minWps,
    words_per_second: wps,
    actual_words_per_second: actualWps,
    shot_seconds: dur,
    estimated_dialogue_sec: estimatedSec,
    within_budget: totalWords <= maxWords,
    within_target_rate: totalWords === 0 || (totalWords >= minWords && totalWords <= maxWords),
    pacing_status: pacingStatus,
    breakdown
  };
}

/** Run ffprobe to inspect audio/video duration & stream metadata. */
function probeMedia(absPath) {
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
        const a = streams.find((s) => s.codec_type === 'audio');
        const v = streams.find((s) => s.codec_type === 'video');
        const dur = Number(parsed.format?.duration) || Number(a?.duration) || Number(v?.duration) || 0;
        finish({
          duration_sec: Number.isFinite(dur) ? Number(dur.toFixed(2)) : 0,
          has_audio: !!a,
          has_video: !!v,
          sample_rate: a ? Number(a.sample_rate) || null : null,
          channels: a ? Number(a.channels) || null : null
        });
      } catch {
        finish(null);
      }
    });
  });
}

function getTtsTool(name) {
  const t = ttsTools.find((x) => x.name === name);
  if (!t) throw new PolicyError(`TTS tool "${name}" is unavailable.`);
  return t;
}

/** Generate clean procedural SFX or BGM WAV via FFmpeg lavfi when no external audio is supplied. */
async function synthesizeProceduralAudio({ kind, preset, description, durationSec, outRel }) {
  const dur = Math.min(300, Math.max(1, Number(durationSec) || 8));
  const normalizedRel = /\.wav$/i.test(outRel) ? outRel : `${outRel}.wav`;
  const outAbs = resolvePath(normalizedRel, { mustExist: false });
  fs.mkdirSync(path.dirname(outAbs), { recursive: true });

  const key = `${str(preset)} ${str(description)}`.toLowerCase();
  const fadeOutStart = Math.max(0.05, dur - Math.min(0.6, dur * 0.15)).toFixed(2);
  const fadeInDur = Math.min(0.3, dur * 0.1).toFixed(2);

  let lavfiExpr = '';
  if (kind === 'bgm') {
    if (/tense|thriller|dark|suspense|mystery|noir/.test(key)) {
      lavfiExpr = `aevalsrc=0.18*sin(2*PI*55*t)+0.12*sin(2*PI*110*t)+0.08*sin(2*PI*164.81*t)*(0.6+0.4*sin(2*PI*0.35*t))+0.05*sin(2*PI*196*t):s=24000:d=${dur},lowpass=f=1400,aecho=0.8:0.7:180:0.35`;
    } else if (/upbeat|action|energy|chase|pulse/.test(key)) {
      lavfiExpr = `aevalsrc=0.16*sin(2*PI*110*t)*(0.5+0.5*sin(2*PI*2*t))+0.10*sin(2*PI*220*t)+0.09*sin(2*PI*329.63*t):s=24000:d=${dur},lowpass=f=2200,aecho=0.7:0.6:120:0.25`;
    } else {
      // Warm cinematic ambient pad
      lavfiExpr = `aevalsrc=0.16*sin(2*PI*130.81*t)+0.12*sin(2*PI*196*t)+0.10*sin(2*PI*246.94*t)*(0.65+0.35*sin(2*PI*0.2*t))+0.07*sin(2*PI*329.63*t):s=24000:d=${dur},lowpass=f=1800,aecho=0.8:0.75:220:0.4`;
    }
  } else {
    // Object / Foley SFX presets
    if (/rain|shower|drizzle/.test(key)) {
      lavfiExpr = `anoisesrc=d=${dur}:c=pink:r=24000:a=0.35,bandpass=f=1600:w=1800,highpass=f=350`;
    } else if (/wind|breeze|gust|storm/.test(key)) {
      lavfiExpr = `anoisesrc=d=${dur}:c=brown:r=24000:a=0.45,bandpass=f=420:w=500,tremolo=f=0.35:d=0.65`;
    } else if (/thunder|boom|explosion|rumble/.test(key)) {
      lavfiExpr = `anoisesrc=d=${dur}:c=brown:r=24000:a=0.75,lowpass=f=260,aecho=0.8:0.85:140:0.5`;
    } else if (/footstep|step|knock|tap|door|clank|metal|impact/.test(key)) {
      lavfiExpr = `aevalsrc=0.5*exp(-18*mod(t\\,0.65))*sin(2*PI*140*t)+0.25*exp(-28*mod(t\\,0.65))*sin(2*PI*420*t):s=24000:d=${dur},lowpass=f=2400,aecho=0.8:0.4:60:0.2`;
    } else if (/chime|bell|magic|glow|ring|ping/.test(key)) {
      lavfiExpr = `aevalsrc=0.25*exp(-1.5*mod(t\\,2.0))*sin(2*PI*880*t)+0.18*exp(-1.8*mod(t\\,2.0))*sin(2*PI*1318.5*t):s=24000:d=${dur},aecho=0.8:0.7:160:0.4`;
    } else if (/hum|engine|machine|drone|fan|electric/.test(key)) {
      lavfiExpr = `aevalsrc=0.22*sin(2*PI*90*t)+0.12*sin(2*PI*180*t)+0.06*sin(2*PI*270*t):s=24000:d=${dur},lowpass=f=900`;
    } else {
      lavfiExpr = `anoisesrc=d=${dur}:c=pink:r=24000:a=0.28,bandpass=f=900:w=900,tremolo=f=0.5:d=0.4`;
    }
  }

  await runFfmpeg([
    '-y', '-hide_banner', '-loglevel', 'error',
    '-f', 'lavfi', '-i', `${lavfiExpr},afade=t=in:st=0:d=${fadeInDur},afade=t=out:st=${fadeOutStart}:d=${Math.min(0.6, dur * 0.15).toFixed(2)}`,
    '-ar', '24000', '-ac', '2', '-c:a', 'pcm_s16le',
    outAbs
  ]);

  const info = await probeMedia(outAbs);
  return {
    rel: toRel(outAbs),
    abs: outAbs,
    bytes: fs.statSync(outAbs).size,
    duration_sec: info?.duration_sec ?? dur,
    sample_rate: info?.sample_rate ?? 24000
  };
}

/** Prepare/normalize an external reference audio file to target WAV inside studio/. */
async function prepareReferenceAudio({ srcAbs, outRel, durationSec = null, loop = false, volume = 1.0 }) {
  const normalizedRel = /\.wav$/i.test(outRel) ? outRel : `${outRel}.wav`;
  const outAbs = resolvePath(normalizedRel, { mustExist: false });
  fs.mkdirSync(path.dirname(outAbs), { recursive: true });

  const dur = durationSec != null && Number.isFinite(Number(durationSec)) && Number(durationSec) > 0
    ? Number(durationSec)
    : null;
  const vol = Number.isFinite(Number(volume)) ? Math.max(0.05, Math.min(4.0, Number(volume))) : 1.0;

  const args = ['-y', '-hide_banner', '-loglevel', 'error'];
  if (loop && dur) args.push('-stream_loop', '-1');
  args.push('-i', srcAbs);
  if (dur) args.push('-t', String(dur));
  args.push('-af', `volume=${vol}`, '-ar', '24000', '-ac', '2', '-c:a', 'pcm_s16le', outAbs);
  await runFfmpeg(args);

  const info = await probeMedia(outAbs);
  return {
    rel: toRel(outAbs),
    abs: outAbs,
    bytes: fs.statSync(outAbs).size,
    duration_sec: info?.duration_sec ?? dur ?? 0,
    sample_rate: info?.sample_rate ?? 24000
  };
}

/** Mix reference audio tracks (dialogue, object SFX, BGM) onto an MP4 video via FFmpeg. */
export async function mixAudioIntoVideo({
  videoAbs,
  outAbs,
  audioTracks = [],
  audioMixMode = 'mix_with_native',
  durationSec = 8
}) {
  if (!audioTracks.length || audioMixMode === 'native_only') {
    if (path.resolve(videoAbs) !== path.resolve(outAbs)) {
      fs.mkdirSync(path.dirname(outAbs), { recursive: true });
      fs.copyFileSync(videoAbs, outAbs);
    }
    return { mixed: false, mode: 'native_only', tracks: 0 };
  }

  const vInfo = await probeVideoStream(videoAbs);
  const clipDur = vInfo?.duration > 0 ? vInfo.duration : Math.max(1, Number(durationSec) || 8);
  const hasNativeAudio = !!vInfo?.hasAudio && audioMixMode !== 'replace_native';

  const inputs = ['-y', '-hide_banner', '-loglevel', 'error', '-i', videoAbs];
  const filterParts = [];
  const mixLabels = [];

  if (hasNativeAudio) {
    filterParts.push(`[0:a]aformat=sample_fmts=fltp:sample_rates=44100:channel_layouts=stereo,volume=0.85[anative]`);
    mixLabels.push('[anative]');
  }

  const hasDialogue = audioTracks.some((t) => t.role === 'dialogue');
  audioTracks.forEach((tr, idx) => {
    const inIdx = idx + 1;
    inputs.push('-i', tr.abs);
    const delayMs = Math.max(0, Math.round((Number(tr.start_sec) || 0) * 1000));
    const defaultVol = tr.role === 'bgm' ? (hasDialogue || hasNativeAudio ? 0.25 : 0.45) : (tr.role === 'sfx' ? 0.75 : 1.0);
    const vol = Number.isFinite(Number(tr.volume)) ? Math.max(0.02, Math.min(3.0, Number(tr.volume))) : defaultVol;
    const label = `[aud${idx}]`;
    filterParts.push(
      `[${inIdx}:a]aformat=sample_fmts=fltp:sample_rates=44100:channel_layouts=stereo,volume=${vol},adelay=${delayMs}|${delayMs},apad=whole_dur=${clipDur.toFixed(3)},atrim=0:${clipDur.toFixed(3)}${label}`
    );
    mixLabels.push(label);
  });

  if (mixLabels.length === 1) {
    filterParts.push(`${mixLabels[0]}anull[aout]`);
  } else {
    filterParts.push(`${mixLabels.join('')}amix=inputs=${mixLabels.length}:duration=first:normalize=0[aout]`);
  }

  const tmpOut = `${outAbs}.mux-${stamp()}.mp4`;
  fs.mkdirSync(path.dirname(outAbs), { recursive: true });
  try {
    await runFfmpeg([
      ...inputs,
      '-filter_complex', filterParts.join(';'),
      '-map', '0:v:0',
      '-map', '[aout]',
      '-c:v', 'copy',
      '-c:a', 'aac',
      '-b:a', '192k',
      '-shortest',
      '-movflags', '+faststart',
      tmpOut
    ]);
    fs.renameSync(tmpOut, outAbs);
  } finally {
    try { if (fs.existsSync(tmpOut)) fs.unlinkSync(tmpOut); } catch {}
  }
  return { mixed: true, mode: audioMixMode, tracks: audioTracks.length };
}

/** Resolve character/object/location asset paths from studio/project.json for a shot. */
function resolveShotImageAttachments(project, shot) {
  const refImages = [];
  const refDescriptions = [];
  const seenAbs = new Set();

  const pushRef = (rawPath, label) => {
    const p = str(rawPath).trim();
    if (!p) return;
    let abs;
    try {
      abs = resolvePath(p, { mustExist: true });
    } catch {
      return;
    }
    const key = path.resolve(abs).toLowerCase();
    if (seenAbs.has(key)) return;
    if (refImages.length >= 8) return;
    seenAbs.add(key);
    refImages.push(toRel(abs));
    refDescriptions.push(label);
  };

  // Explicit reference_images first
  if (Array.isArray(shot.reference_images)) {
    for (const r of shot.reference_images) {
      pushRef(r, { type: 'explicit', label: path.basename(String(r)) });
    }
  }

  // Character sheets (1 composite image per lighting/outfit sheet; backward-compat with old views object)
  if (Array.isArray(shot.character_refs)) {
    for (const cref of shot.character_refs) {
      const charId = slugify(typeof cref === 'string' ? cref : (cref.character_id || cref.id || cref.name));
      const charObj = project.characters?.[charId];
      if (!charObj) continue;
      const variantId = typeof cref === 'object' && cref.variant_id
        ? slugify(cref.variant_id)
        : Object.keys(charObj.sheets || {})[0];
      const sheet = charObj.sheets?.[variantId];
      if (!sheet) continue;
      if (sheet.path) {
        pushRef(sheet.path, {
          type: 'character',
          name: charObj.name,
          description: [charObj.description, charObj.appearance_directive].filter(Boolean).join(', '),
          variant: `${sheet.lighting || ''} ${sheet.outfit || ''}`.trim()
        });
      } else if (sheet.views && typeof sheet.views === 'object' && !Array.isArray(sheet.views)) {
        const views = Array.isArray(cref?.views) && cref.views.length ? cref.views : ['closeup', 'full_front'];
        for (const v of views) {
          if (sheet.views[v]) {
            pushRef(sheet.views[v], {
              type: 'character',
              name: charObj.name,
              description: charObj.description,
              variant: `${sheet.lighting || ''} ${sheet.outfit || ''}`.trim(),
              view: v
            });
          }
        }
      }
    }
  }

  // Object sheets (1 composite image per object; backward-compat with old views object)
  if (Array.isArray(shot.object_refs)) {
    for (const oref of shot.object_refs) {
      const objId = slugify(typeof oref === 'string' ? oref : (oref.object_id || oref.id || oref.name));
      const obj = project.objects?.[objId];
      if (!obj) continue;
      if (obj.path) {
        pushRef(obj.path, {
          type: 'object',
          name: obj.name,
          description: obj.description
        });
      } else if (obj.views && typeof obj.views === 'object' && !Array.isArray(obj.views)) {
        const views = Array.isArray(oref?.views) && oref.views.length ? oref.views : ['closeup', 'side_left'];
        for (const v of views) {
          if (obj.views[v]) {
            pushRef(obj.views[v], {
              type: 'object',
              name: obj.name,
              description: obj.description,
              view: v
            });
          }
        }
      }
    }
  }

  // Location / environment 4-quadrant sheet (with backward-compat for older conditions map)
  if (shot.location_ref) {
    const locObjRef = typeof shot.location_ref === 'object' ? shot.location_ref : {};
    const locId = slugify(typeof shot.location_ref === 'string'
      ? shot.location_ref
      : (locObjRef.location_id || locObjRef.id || locObjRef.name));
    const loc = project.locations?.[locId];
    if (loc) {
      const sheetsMap = loc.sheets || {};
      const sheetList = Object.values(sheetsMap);
      let chosenSheet = locObjRef.sheet_id ? sheetsMap[slugify(locObjRef.sheet_id)] : null;
      let chosenQuad = null;
      const wantedCond = str(locObjRef.condition_id || locObjRef.quadrant || '').trim().toLowerCase();
      if (!chosenSheet && sheetList.length) {
        if (wantedCond) {
          for (const sh of sheetList) {
            const q = (sh.quadrants || []).find((x) =>
              x.quadrant === wantedCond ||
              `${x.environment_type}_${x.time_of_day}_${x.weather}`.toLowerCase() === wantedCond ||
              `${x.time_of_day}_${x.weather}`.toLowerCase() === wantedCond ||
              str(x.condition_id).toLowerCase() === wantedCond
            );
            if (q) { chosenSheet = sh; chosenQuad = q; break; }
          }
        }
        if (!chosenSheet) chosenSheet = sheetList[0];
      }
      if (chosenSheet?.path) {
        const q = chosenQuad || chosenSheet.quadrants?.[0] || {};
        pushRef(chosenSheet.path, {
          type: 'location',
          name: loc.name,
          is_quadrant_sheet: true,
          quadrant: q.quadrant || 'top_left',
          environment_type: q.environment_type || loc.environment_type,
          time_of_day: q.time_of_day || '',
          weather: q.weather || '',
          description: loc.description
        });
      } else {
        const condId = locObjRef.condition_id
          ? slugify(locObjRef.condition_id)
          : Object.keys(loc.conditions || {})[0];
        const cond = loc.conditions?.[condId];
        if (cond?.path) {
          pushRef(cond.path, {
            type: 'location',
            name: loc.name,
            environment_type: loc.environment_type,
            time_of_day: cond.time_of_day,
            weather: cond.weather,
            description: loc.description
          });
        }
      }
    }
  }

  return { refImages, refDescriptions };
}

function splitLongDialogueText(text) {
  const words = str(text).trim().split(/\s+/).filter(Boolean);
  if (words.length < 4) return [words.join(' '), ''];
  const mid = Math.ceil(words.length * 0.52);
  let splitAt = -1;
  for (let i = Math.max(2, Math.floor(words.length * 0.35)); i <= Math.min(words.length - 2, Math.ceil(words.length * 0.7)); i++) {
    if (/[.,!?;:]$/.test(words[i - 1])) {
      if (splitAt < 0 || Math.abs(i - mid) < Math.abs(splitAt - mid)) splitAt = i;
    }
  }
  if (splitAt < 0) splitAt = mid;
  return [words.slice(0, splitAt).join(' '), words.slice(splitAt).join(' ')];
}

/** Compile a structured MiniMax H3 Ref2VA 6-section prompt from a shot plan entry. */
export function buildShotRef2VaPrompt(shot, refDescriptions = [], { hasFirstFrame = false, hasLastFrame = false, hasPose = false, visualStyle = '' } = {}) {
  if (str(shot.prompt).trim()) {
    let p = formatMiniMaxH3Prompt({ prompt: shot.prompt });
    if (hasFirstFrame) {
      const ffPicNum = refDescriptions.length + (hasPose ? 1 : 0) + 1;
      if (!new RegExp(`<picture\\s*${ffPicNum}>`, 'i').test(p)) {
        const ffLine = `<Picture ${ffPicNum}> is the first frame of [Shot 1], seamlessly continuing the exact visual state, framing, lighting, and pose from the previous shot.`;
        p = p.replace(/^(subject_definitions:[ \t]*\n?)/im, `$1${ffLine}\n`);
        p = p.replace(/^(retention_analysis:[ \t]*\n?)/im, `$1<Picture ${ffPicNum}> ([Shot 1] first frame): fully_preserved - exact opening frame continuity from previous shot.\n`);
        p = p.replace(/(\[Shot 1\][ \t]*)/i, `$1The shot begins from <Picture ${ffPicNum}> and continues smoothly. `);
      }
    }
    return p;
  }

  const subjectLines = [];
  const retentionLines = [];
  let subjCounter = 0;

  refDescriptions.forEach((meta, idx) => {
    const picTag = `<Picture ${idx + 1}>`;
    if (meta.type === 'character') {
      subjCounter += 1;
      const sTag = `<Subject ${subjCounter}>`;
      const desc = [meta.description, meta.variant].filter(Boolean).join(', ');
      const sheetNote = meta.view ? meta.view.replace(/_/g, ' ') : 'character sheet: 1 close-up and 3 full-body views from all sides';
      subjectLines.push(`${sTag} is ${meta.name} (${sheetNote}) in ${picTag}${desc ? `, ${desc}` : ''}.`);
      retentionLines.push(`${sTag} (appears in [Shot 1]): fully_preserved - facial identity, hair, outfit, and proportions from ${picTag} remain consistent.`);
    } else if (meta.type === 'object') {
      subjCounter += 1;
      const sTag = `<Subject ${subjCounter}>`;
      const sheetNote = meta.view ? meta.view.replace(/_/g, ' ') : 'object sheet: 1 close-up and 2 side views';
      subjectLines.push(`${sTag} is the ${meta.name} (${sheetNote}) in ${picTag}${meta.description ? `, ${meta.description}` : ''}.`);
      retentionLines.push(`${sTag} (appears in [Shot 1]): fully_preserved - exact shape, texture, and markings from ${picTag} remain consistent.`);
    } else if (meta.type === 'location') {
      subjCounter += 1;
      const sTag = `<Subject ${subjCounter}>`;
      const condDesc = [meta.environment_type, meta.time_of_day, meta.weather].filter(Boolean).join(', ');
      const quadHint = meta.is_quadrant_sheet
        ? `the ${String(meta.quadrant || 'top_left').replace(/_/g, '-')} quadrant (${condDesc}) of the 4-quadrant location sheet`
        : `setting (${condDesc})`;
      subjectLines.push(`${sTag} is the ${meta.name} ${quadHint} in ${picTag}${meta.description ? `, ${meta.description}` : ''}.`);
      retentionLines.push(`${sTag} (appears in [Shot 1]): fully_preserved - architectural layout, lighting, and weather atmosphere from ${picTag} (${condDesc || 'target quadrant'}) are preserved.`);
    } else {
      subjCounter += 1;
      const sTag = `<Subject ${subjCounter}>`;
      subjectLines.push(`${sTag} is the reference element shown in ${picTag}.`);
      retentionLines.push(`${sTag} (appears in [Shot 1]): fully_preserved - key visual attributes from ${picTag} are retained.`);
    }
  });

  let nextPic = refDescriptions.length + 1;
  if (hasPose) {
    subjectLines.push(`<Picture ${nextPic}> is the pose continuation reference for [Shot 1].`);
    nextPic += 1;
  }
  let ffPicTag = '';
  if (hasFirstFrame) {
    ffPicTag = `<Picture ${nextPic}>`;
    subjectLines.push(`${ffPicTag} is the first frame of [Shot 1], continuing directly from the previous shot's ending frame.`);
    retentionLines.push(`${ffPicTag} ([Shot 1] first frame): fully_preserved - opening composition, subject pose, and lighting continue seamlessly.`);
    nextPic += 1;
  }
  let lfPicTag = '';
  if (hasLastFrame) {
    lfPicTag = `<Picture ${nextPic}>`;
    subjectLines.push(`${lfPicTag} is the ending keyframe of the final shot.`);
    retentionLines.push(`${lfPicTag} (last frame): fully_preserved - target ending pose and framing.`);
  }

  const hasAnyMedia = subjectLines.length > 0;
  const taskTag = hasFirstFrame && refDescriptions.length
    ? '[reference generation + keyframe completion]'
    : (hasFirstFrame || hasLastFrame)
      ? '[keyframe completion]'
      : refDescriptions.length
        ? '[reference generation]'
        : '[text-to-video]';

  const summaryAction = str(shot.summary || shot.action_description || shot.title || 'Continuous dramatic action in the scene.').trim();
  let styleLine = str(shot.visual_style || visualStyle || 'The target video uses a live-action, cinematic style with bright high modern lighting and crisp natural daylight, close-up framing, and shallow depth of field.').trim();
  if (!/\b(light|lighting|daylight|sunlight|illuminat\w*)\b/i.test(styleLine)) {
    styleLine = `${styleLine.replace(/[.!?]+$/, '')}. Illuminated with bright high modern lighting and crisp natural daylight.`;
  }

  // Build detailed_description with optional multi-cut sub_shots and <d> dialogue tags
  const dialogueList = normalizeDialogueEntries(shot.dialogue);
  const formatDialogueLine = (d, idx) => {
    const speakerLabel = d.speaker_name || `Character ${idx + 1}`;
    const traits = d.voice_traits ? ` (${d.voice_traits})` : '';
    const lang = d.language || 'English';
    if (d.off_screen) {
      return `${speakerLabel} (S${idx + 1})${traits} says in an off-screen voiceover: <d>[${lang}] ${d.text}</d> while lips remain completely closed.`;
    }
    return `${speakerLabel} (S${idx + 1})${traits} speaks clearly: <d>[${lang}] ${d.text}</d>.`;
  };
  const dialogueStrings = dialogueList.map(formatDialogueLine);
  const totalDialogueWords = dialogueList.reduce((acc, d) => acc + countDialogueWords(d.text), 0);

  const shotBlocks = [];
  if (Array.isArray(shot.sub_shots) && shot.sub_shots.length) {
    shot.sub_shots.forEach((sub, idx) => {
      const subAction = str(sub.action || sub.description).trim();
      const subCam = str(sub.camera_motion).trim();
      const ts = idx === 0 ? '' : `At ${str(sub.timestamp || `00:0${Math.min(7, idx * 3)}.000`)}, the camera cuts to `;
      const ffLead = idx === 0 && ffPicTag ? `The shot begins from ${ffPicTag}. ` : '';
      shotBlocks.push(
        `[Shot ${idx + 1}] ${ts}${ffLead}${subAction}${subCam ? ` ${subCam}` : ''}`
      );
    });
    if (dialogueStrings.length) {
      shotBlocks[shotBlocks.length - 1] += ` ${dialogueStrings.join(' ')}`;
    }
  } else {
    const ffLead = ffPicTag ? `The shot begins from ${ffPicTag}. ` : '';
    const lfTail = lfPicTag ? ` The shot resolves smoothly into ${lfPicTag}.` : '';
    const cam = str(shot.camera_motion).trim() || 'Tight close-up framing focusing on the character\'s face and expression; the camera moves in a subtle push in with small amplitude at slow speed.';
    const act = str(shot.action_description || shot.summary || shot.title).trim();

    if (dialogueList.length >= 2 || totalDialogueWords >= 16) {
      const mainSpeaker = dialogueList[0]?.speaker_name || 'the speaking character';
      if (dialogueList.length === 1) {
        const d0 = dialogueList[0];
        const [part1, part2] = splitLongDialogueText(d0.text);
        const lang = d0.language || 'English';
        const traits = d0.voice_traits ? ` (${d0.voice_traits})` : '';
        const firstLine = d0.off_screen
          ? `${mainSpeaker} (S1)${traits} says in an off-screen voiceover: <d>[${lang}] ${part1}</d> while lips remain completely closed.`
          : `${mainSpeaker} (S1)${traits} speaks clearly: <d>[${lang}] ${part1}</d>.`;
        const secondLine = part2
          ? (d0.off_screen
              ? `${mainSpeaker} (S1) continues in an off-screen voiceover: <d>[${lang}] ${part2}</d> while lips remain completely closed.`
              : `${mainSpeaker} (S1) finishes speaking: <d>[${lang}] ${part2}</d>.`)
          : '';
        shotBlocks.push(`[Shot 1] ${ffLead}Tight close-up on ${mainSpeaker}: ${act} ${cam} ${firstLine}`);
        shotBlocks.push(`[Shot 2] At 00:03.000, the camera cuts to a close-up reaction shot of the other character listening closely with subtle facial micro-expressions.`);
        shotBlocks.push(`[Shot 3] At 00:05.500, the camera cuts back to a tight close-up on the main character ${mainSpeaker} holding steady eye contact${secondLine ? ` as ${secondLine}` : '.'}${lfTail}`);
      } else {
        const otherSpeaker = dialogueList[1]?.speaker_name || 'the other character';
        const trailingLines = dialogueStrings.length > 2 ? ` ${dialogueStrings.slice(2).join(' ')}` : '';
        shotBlocks.push(`[Shot 1] ${ffLead}Tight close-up on ${mainSpeaker}: ${act} ${cam} ${dialogueStrings[0]}`);
        shotBlocks.push(`[Shot 2] At 00:03.000, the camera cuts to a close-up shot of ${otherSpeaker} reacting and responding: ${dialogueStrings[1]}`);
        shotBlocks.push(`[Shot 3] At 00:05.500, the camera cuts back to a tight close-up on the main character ${mainSpeaker} holding steady eye contact.${trailingLines}${lfTail}`);
      }
    } else {
      shotBlocks.push(
        `[Shot 1] ${ffLead}${act} ${cam}${dialogueStrings.length ? ' ' + dialogueStrings.join(' ') : ''}${lfTail}`
      );
    }
  }

  return formatMiniMaxH3Prompt({
    subject_definitions: hasAnyMedia ? subjectLines.join('\n') : 'None.',
    summary: `${taskTag} ${summaryAction}`,
    retention_analysis: hasAnyMedia ? retentionLines.join('\n') : 'None.',
    detailed_description: `${styleLine}\n${shotBlocks.join('\n')}`,
    overall_soundscape: str(shot.soundscape || shot.overall_soundscape).trim() || 'Natural environmental ambience, subtle cloth rustle, and crisp physical Foley aligned with on-screen motion.',
    non_diegetic_music: str(shot.music_prompt || shot.non_diegetic_music).trim() || 'Warm modern cinematic background music with soft atmospheric synth pads, gentle piano notes, and subtle low strings at a steady moderate tempo and balanced underscore volume.'
  });
}

function writeStoryboardMarkdown(project) {
  const lines = [
    `# ${project.title}`,
    '',
    project.synopsis ? `> ${project.synopsis}` : '',
    '',
    '## Pipeline Configuration',
    `- **Video Model**: MiniMax H3 (\`variant: ${project.config.variant}\`, \`${project.config.steps} steps\`, \`cfg: ${project.config.cfg_scale}\`, \`teacache: ${project.config.enable_teacache ? 'ON' : 'OFF'}\`)`,
    `- **Default Shot Length**: ${project.config.shot_seconds}s | **Video Resolution**: \`${project.config.video_size}\` | **Dialogue Rate**: ${project.config.min_words_per_second || 3}-${project.config.words_per_second} words/sec (0 words when silent; max ${Math.floor(project.config.shot_seconds * project.config.words_per_second)} words per shot)`,
    `- **Sheet Image Size**: \`${project.config.image_size}\``,
    '',
    '## Assets',
    `- **Characters**: ${Object.keys(project.characters || {}).length}`,
    `- **Objects**: ${Object.keys(project.objects || {}).length}`,
    `- **Locations**: ${Object.keys(project.locations || {}).length}`,
    `- **Audio Assets**: ${Object.keys(project.audio_assets || {}).length}`,
    '',
    '## Shot Plan',
    ''
  ];

  for (const s of project.shots || []) {
    const pacing = analyzeDialoguePacing(s.dialogue, s.seconds || project.config.shot_seconds, project.config.words_per_second);
    lines.push(`### ${s.seq}. ${s.title || s.id} (\`${s.id}\`)`);
    lines.push(`- **Duration**: ${s.seconds || project.config.shot_seconds}s | **Mode**: ${s.continue_previous ? 'Continue from previous shot (last frame → first frame)' : (Array.isArray(s.sub_shots) && s.sub_shots.length > 1 ? `Multi-cut (${s.sub_shots.length} cuts)` : 'Standalone')}`);
    lines.push(`- **Dialogue**: ${pacing.word_count}/${pacing.max_words} words (~${pacing.estimated_dialogue_sec}s)`);
    if (s.output_path) lines.push(`- **Video**: \`${s.output_path}\``);
    lines.push('');
    lines.push('```text');
    lines.push(s.compiled_prompt || s.prompt || '');
    lines.push('```');
    lines.push('');
  }

  if (project.long_video) {
    const lv = project.long_video;
    const lvSegs = Array.isArray(lv.segments) ? lv.segments : [];
    const lvDur = lvSegs.reduce((a, s) => a + (Number(s.seconds) || 8), 0);
    lines.push('## Long Video Plan');
    lines.push(`- **Status**: ${lv.status || 'draft'} | **Segments**: ${lvSegs.length}/${LONG_VIDEO_LIMITS.MAX_SEGMENTS} | **Duration**: ${lvDur.toFixed(1)}s / ${LONG_VIDEO_LIMITS.MAX_TOTAL_SECONDS}s`);
    lines.push(`- **Audio Continuation**: ${lv.config?.audio_continuation !== false ? `ON (overlap=${lv.config?.overlap_frames ?? 17}f)` : 'OFF'} | **ACE-Music V1**: ${lv.config?.ace_music?.enabled ? 'ON' : 'OFF'}`);
    if (lv.output_path) lines.push(`- **Output**: \`${lv.output_path}\``);
    lines.push('');
    lvSegs.forEach((seg, idx) => {
      lines.push(`### Segment ${idx + 1}${seg.title ? ` — ${seg.title}` : ''} (${seg.seconds}s)`);
      if (seg.cut_transition) lines.push('- **Transition**: Hard cut (`cut_transition: true`)');
      if (seg.negative_prompt) lines.push(`- **Negative Prompt**: ${seg.negative_prompt}`);
      lines.push('');
      lines.push('```text');
      lines.push(seg.prompt || '');
      lines.push('```');
      lines.push('');
    });
  }

  const abs = resolvePath(STORYBOARD_REL, { mustExist: false });
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, lines.filter((l) => l !== undefined).join('\n'), 'utf8');
  return STORYBOARD_REL;
}

/** Run an image batch automatically chunking at 20 items if many sheets are requested at once. */
async function runChunkedImageBatch(items, { toolName, defaultSize }) {
  const saved = [];
  for (let i = 0; i < items.length; i += 20) {
    const chunk = items.slice(i, i + 20);
    const res = await runImageBatchItems(chunk, { toolName, defaultSize });
    saved.push(...res.saved);
  }
  return saved;
}

export const videoAgentTools = [
  {
    name: 'init_project',
    destructive: true,
    description:
      'Initialize or update the Video Generation Agent project in `studio/project.json`. ' +
      'Sets defaults for MiniMax H3 (`variant: "original"`, `steps: 35`, `cfg_scale: 1`, `enable_teacache: true`, ' +
      '`shot_seconds: 8`, `video_size: "416x768"` portrait, `image_size: "1280x960"`, dialogue rate `3-5 words/sec` or silent when unnecessary, ' +
      'bright high modern lighting or crisp natural daylight, close-up framing most of the time, and background music).',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Project title.' },
        synopsis: { type: 'string', description: 'Short story / concept synopsis.' },
        style: { type: 'string', description: 'Global visual & cinematography style applied across all sheets and shots (defaults to bright high modern lighting / crisp natural daylight and close-up framing).' },
        variant: { type: 'string', enum: ['original', 's3'], description: 'MiniMax H3 variant (default: "original").' },
        steps: { type: 'number', description: 'MiniMax H3 denoising steps (default: 35).' },
        cfg_scale: { type: 'number', description: 'MiniMax H3 CFG scale (default: 1).' },
        enable_teacache: { type: 'boolean', description: 'Enable TeaCache on MiniMax H3 (default: true).' },
        shot_seconds: { type: 'number', description: 'Default shot duration in seconds (default: 8).' },
        video_size: { type: 'string', description: 'Default video WIDTHxHEIGHT resolution (default: "416x768" portrait).' },
        image_size: { type: 'string', description: 'Default sheet image WIDTHxHEIGHT resolution (default: "1280x960").' },
        min_words_per_second: { type: 'number', description: 'Target minimum spoken dialogue rate in words per second when dialogue is present (default: 3).' },
        words_per_second: { type: 'number', description: 'Maximum dialogue pacing budget in words per second (default: 5; target 3-5 words/sec, or 0 when dialogue is unnecessary).' },
        decode_audio: { type: 'boolean', description: 'Decode MiniMax H3 native audio (default: true).' },
        reset: { type: 'boolean', description: 'Reset existing project state if true (default: false).' }
      }
    },
    async handler(args = {}) {
      ensureStudioDirs();
      const exists = fs.existsSync(resolvePath(PROJECT_REL, { mustExist: false }));
      const project = (exists && args.reset !== true) ? loadProject() : defaultProject(args);

      if (args.title) project.title = str(args.title).trim();
      if (args.synopsis !== undefined) project.synopsis = str(args.synopsis).trim();
      if (args.style) project.style = str(args.style).trim();

      const cfg = project.config;
      if (args.variant) cfg.variant = str(args.variant).trim().toLowerCase() === 's3' ? 's3' : 'original';
      if (args.steps != null && args.steps !== '') cfg.steps = Math.max(3, Math.min(1001, Math.floor(Number(args.steps))));
      const rawCfg = args.cfg_scale ?? args.cfg;
      if (rawCfg != null && rawCfg !== '') cfg.cfg_scale = Math.max(1, Math.min(20, Number(rawCfg)));
      if (typeof args.enable_teacache === 'boolean') cfg.enable_teacache = args.enable_teacache;
      if (args.shot_seconds != null && args.shot_seconds !== '') cfg.shot_seconds = Number(args.shot_seconds);
      if (args.video_size) cfg.video_size = str(args.video_size).trim();
      if (args.image_size) cfg.image_size = str(args.image_size).trim();
      if (args.min_words_per_second != null && args.min_words_per_second !== '') cfg.min_words_per_second = Math.max(1, Number(args.min_words_per_second));
      if (args.words_per_second != null && args.words_per_second !== '') cfg.words_per_second = Math.max(1, Number(args.words_per_second));
      if (typeof args.decode_audio === 'boolean') cfg.decode_audio = args.decode_audio;

      saveProject(project);
      writeStoryboardMarkdown(project);
      return JSON.stringify({
        project_file: PROJECT_REL,
        storyboard_file: STORYBOARD_REL,
        title: project.title,
        config: project.config
      }, null, 2);
    }
  },

  {
    name: 'get_project_state',
    readOnly: true,
    description: 'Inspect the current video production project manifest (`studio/project.json`), created sheets, audio assets, planned shots, and generated clips.',
    inputSchema: { type: 'object', properties: {} },
    async handler() {
      const project = loadProject({ createIfMissing: false });
      const missingFiles = [];
      const checkFile = (p) => {
        if (!p) return;
        try {
          resolvePath(p, { mustExist: true });
        } catch {
          missingFiles.push(p);
        }
      };
      for (const ch of Object.values(project.characters || {})) {
        for (const sh of Object.values(ch.sheets || {})) {
          if (sh.path) checkFile(sh.path);
          else if (sh.views && typeof sh.views === 'object' && !Array.isArray(sh.views)) {
            for (const vp of Object.values(sh.views)) checkFile(vp);
          }
        }
      }
      for (const ob of Object.values(project.objects || {})) {
        if (ob.path) checkFile(ob.path);
        else if (ob.views && typeof ob.views === 'object' && !Array.isArray(ob.views)) {
          for (const vp of Object.values(ob.views)) checkFile(vp);
        }
      }
      for (const lo of Object.values(project.locations || {})) {
        for (const sh of Object.values(lo.sheets || {})) checkFile(sh.path);
        for (const co of Object.values(lo.conditions || {})) checkFile(co.path);
      }
      for (const au of Object.values(project.audio_assets || {})) checkFile(au.path);
      for (const sh of project.shots || []) checkFile(sh.output_path);
      if (project.long_video?.output_path) checkFile(project.long_video.output_path);

      return JSON.stringify({
        title: project.title,
        synopsis: project.synopsis,
        style: project.style,
        config: project.config,
        counts: {
          characters: Object.keys(project.characters || {}).length,
          objects: Object.keys(project.objects || {}).length,
          locations: Object.keys(project.locations || {}).length,
          audio_assets: Object.keys(project.audio_assets || {}).length,
          planned_shots: (project.shots || []).length,
          completed_shots: (project.shots || []).filter((s) => s.status === 'done' && s.output_path).length,
          long_video_segments: (project.long_video?.segments || []).length
        },
        characters: project.characters,
        objects: project.objects,
        locations: project.locations,
        audio_assets: project.audio_assets,
        shots: (project.shots || []).map((s) => ({
          seq: s.seq,
          id: s.id,
          title: s.title,
          seconds: s.seconds,
          continue_previous: !!s.continue_previous,
          status: s.status || 'planned',
          output_path: s.output_path || null,
          first_frame: s.first_frame || null
        })),
        long_video: project.long_video ? {
          status: project.long_video.status || 'draft',
          segment_count: (project.long_video.segments || []).length,
          total_seconds: Number((project.long_video.segments || []).reduce((a, s) => a + (Number(s.seconds) || 8), 0).toFixed(2)),
          audio_continuation: project.long_video.config?.audio_continuation !== false,
          ace_music_enabled: !!project.long_video.config?.ace_music?.enabled,
          output_path: project.long_video.output_path || null
        } : null,
        final_video: project.final_video,
        missing_files: missingFiles
      }, null, 2);
    }
  },

  {
    name: 'create_character_sheet',
    destructive: true,
    description:
      'Generate character reference sheet image(s) at 1280x960 in one Qwen-Image-2.1 GPU session on a solid studio grey background. ' +
      'Each sheet is ONE single image containing 1 close-up portrait + 3 full-body views from all sides (front, side profile, back). ' +
      'Generates multiple separate sheet images for different lighting conditions and outfit/dressing changes while preserving exact facial identity. ' +
      'A unique `filename` MUST be passed (and each entry in `sheets[]` must have its own unique `filename` when generating multiple sheets) so files never overwrite each other. ' +
      'Characters default to European / White descent unless `race` is passed or another ethnicity is specified in `description`. ' +
      'Main male characters are always muscular, sexy, and handsome; main female characters are always supermodel goddess-like, very beautiful, with large breasts and wide hips, showing cleavage when not nude.',
    inputSchema: {
      type: 'object',
      properties: {
        character_id: { type: 'string', description: 'Unique character slug/id (e.g. "aria"). Derived from name if omitted.' },
        name: { type: 'string', description: 'Character display name (e.g. "Aria Chen").' },
        filename: { type: 'string', description: 'Mandatory unique PNG filename for this character sheet (e.g. "aria_day_coat.png"). Saved under studio/characters/<character_id>/<filename>.' },
        overwrite: { type: 'boolean', description: 'Set true only when intentionally replacing an existing sheet file with the same filename (default: false).' },
        role: { type: 'string', enum: ['main', 'supporting'], description: 'Character role ("main" by default, or "supporting"). Main characters automatically receive lead physique/beauty directives.' },
        gender: { type: 'string', enum: ['male', 'female', 'other'], description: 'Character gender (auto-inferred from description if omitted).' },
        race: { type: 'string', description: 'Character race/ethnicity/descent (defaults to "European / White" when omitted and not otherwise specified in `description`).' },
        description: { type: 'string', description: 'Core permanent physical & facial description (age, face structure, hair, eyes, body build, style).' },
        base_reference_image: { type: 'string', description: 'Optional existing portrait/sheet image path to preserve a real/specific face.' },
        sheets: {
          type: 'array',
          description: 'List of lighting + outfit sheet variants (1 composite image per sheet). Each variant must provide a unique `filename`. Defaults to 1 base sheet if omitted.',
          items: {
            type: 'object',
            properties: {
              filename: { type: 'string', description: 'Mandatory unique PNG filename for this sheet variant (e.g. "day_coat.png", "night_neon.png"). Must not duplicate another sheet filename.' },
              variant_id: { type: 'string', description: 'Optional variant slug (derived from filename if omitted).' },
              lighting: { type: 'string', description: 'Lighting condition (e.g. "soft overcast daylight", "cool blue-magenta night neon").' },
              outfit: { type: 'string', description: 'Clothing/dressing description (e.g. "wearing a beige trench coat, dark jeans, and boots").' },
              extra_prompt: { type: 'string', description: 'Optional extra pose/mood details.' }
            },
            required: ['filename']
          }
        },
        size: { type: 'string', description: 'Image size WIDTHxHEIGHT (default from project config: "1280x960").' },
        steps: { type: 'number', description: 'Qwen-Image sampling steps (optional).' },
        guidance_scale: { type: 'number', description: 'Optional CFG scale.' },
        negative_prompt: { type: 'string' },
        seed: { type: 'number' },
        loras: {
          type: 'array',
          items: { type: 'object', properties: { path: { type: 'string' }, scale: { type: 'number' } }, required: ['path'] }
        }
      },
      required: ['name', 'description', 'filename']
    },
    async handler(args) {
      const project = loadProject({ createIfMissing: true });
      const charId = slugify(args.character_id || args.name, 'character');
      const name = str(args.name).trim() || charId;
      const coreDesc = str(args.description).trim();
      if (!coreDesc) throw new PolicyError('"description" is required.');

      const topFilename = str(args.filename).trim();
      if (!topFilename) {
        throw new PolicyError('"filename" is mandatory for create_character_sheet so sheets never overwrite each other.');
      }
      const allowOverwrite = args.overwrite === true;

      const normalizeSheetFilename = (rawName, contextLabel) => {
        let cleaned = str(rawName).trim().replace(/\\/g, '/');
        if (!cleaned) throw new PolicyError(`${contextLabel} is mandatory and cannot be empty.`);
        const expectedPrefix = `${STUDIO_DIR}/characters/${charId}/`;
        if (cleaned.startsWith(expectedPrefix)) {
          cleaned = cleaned.slice(expectedPrefix.length);
        } else if (cleaned.includes('/') || cleaned.includes('..')) {
          cleaned = path.posix.basename(cleaned);
        }
        if (!cleaned || cleaned === '.' || cleaned === '..' || cleaned.includes('..')) {
          throw new PolicyError(`Invalid ${contextLabel}: "${rawName}". Pass a clean PNG filename such as "day_coat.png".`);
        }
        const stem = slugify(cleaned.replace(/\.(png|jpe?g|webp)$/i, ''), '');
        if (!stem) {
          throw new PolicyError(`Invalid ${contextLabel}: "${rawName}". Filename must contain letters or numbers.`);
        }
        return { stem, fileName: `${stem}.png` };
      };

      const roleRaw = str(args.role).trim().toLowerCase();
      const role = roleRaw === 'supporting' || roleRaw === 'secondary' || roleRaw === 'minor' ? 'supporting' : 'main';
      let gender = str(args.gender).trim().toLowerCase();
      if (!['male', 'female', 'other'].includes(gender)) {
        if (/\b(woman|female|girl|lady|wife|mother|sister|queen|princess|goddess|empress|matron|maid|mistress)\b/i.test(coreDesc)) {
          gender = 'female';
        } else if (/\b(man|male|boy|gentleman|husband|father|brother|king|prince|gladiator|soldier|senator|centurion|master)\b/i.test(coreDesc)) {
          gender = 'male';
        } else {
          gender = 'other';
        }
      }

      const RACE_IN_DESC_RE =
        /\b(european|caucasian|white[- ]skinned|white (?:man|woman|male|female|guy|girl|person|people|descent|heritage)|black[- ]skinned|black (?:man|woman|male|female|guy|girl|person|people|african|american|descent)|african(?:[- ]american)?|afro[- ]?\w+|east asian|south asian|southeast asian|asian|chinese|japanese|korean|vietnamese|thai|filipino|indian|pakistani|bangladeshi|arab|middle eastern|persian|iranian|turkish|hispanic|latino|latina|indigenous|native american|polynesian|pacific islander|biracial|multiracial|mixed[- ]race|dark[- ]skinned|brown[- ]skinned|ebony skin|olive[- ]skinned|mediterranean)\b/i;
      const explicitRace = str(args.race).trim();
      const descRaceMatch = RACE_IN_DESC_RE.exec(coreDesc);
      const race = explicitRace || (descRaceMatch ? descRaceMatch[0] : 'European / White');
      const raceDirective = explicitRace
        ? (coreDesc.toLowerCase().includes(explicitRace.toLowerCase()) ? '' : `${explicitRace} descent`)
        : (descRaceMatch ? '' : 'White European descent');

      const buildMainTraitDirective = (outfitText = '') => {
        if (role !== 'main') return '';
        if (gender === 'male') {
          return 'muscular athletic physique, sculpted muscular build, sexy looking, very handsome chiselled facial features';
        }
        if (gender === 'female') {
          const isNude = /\b(nude|naked|unclothed|topless)\b/i.test(`${coreDesc} ${outfitText}`);
          const baseFemale = 'supermodel goddess-like beauty, very beautiful radiant face, voluptuous hourglass figure with large full breasts and wide curvy hips';
          return isNude
            ? baseFemale
            : `${baseFemale}, dressed in a flattering open neckline that clearly shows cleavage`;
        }
        return '';
      };

      const imageSize = str(args.size).trim() || project.config.image_size || '1280x960';
      const style = project.style;
      const baseRef = str(args.base_reference_image).trim();
      if (baseRef) resolvePath(baseRef, { mustExist: true });

      const rawSheets = Array.isArray(args.sheets) && args.sheets.length
        ? args.sheets
        : [{ filename: topFilename, variant_id: '', lighting: 'neutral balanced studio lighting', outfit: 'signature everyday outfit' }];

      const baseDirective = [raceDirective, buildMainTraitDirective('')].filter(Boolean).join(', ');
      const existingChar = project.characters[charId] || { id: charId, name, role, gender, race, description: coreDesc, appearance_directive: baseDirective, sheets: {} };
      existingChar.name = name;
      existingChar.role = role;
      existingChar.gender = gender;
      existingChar.race = race;
      existingChar.description = coreDesc;
      existingChar.appearance_directive = baseDirective;
      existingChar.sheets = existingChar.sheets || {};

      // Find an existing base sheet image if adding new lighting/outfit variants later
      const existingBaseSheet = Object.values(existingChar.sheets)
        .map((s) => s.path || s.views?.closeup)
        .find((p) => {
          if (!p) return false;
          try { resolvePath(p, { mustExist: true }); return true; } catch { return false; }
        }) || '';

      const baseDir = `${STUDIO_DIR}/characters/${charId}`;
      fs.mkdirSync(resolvePath(baseDir, { mustExist: false }), { recursive: true });

      const batchItems = [];
      const planMeta = [];
      const seenSheetPaths = new Set();
      let masterSheetRel = baseRef || existingBaseSheet || '';

      for (let sIdx = 0; sIdx < rawSheets.length; sIdx++) {
        const sh = rawSheets[sIdx] || {};
        const lighting = str(sh.lighting).trim() || 'neutral balanced lighting';
        const outfit = str(sh.outfit).trim() || 'signature outfit';
        const perSheetRaw = str(sh.filename).trim();
        if (rawSheets.length > 1 && !perSheetRaw) {
          throw new PolicyError(`sheets[${sIdx}].filename is mandatory when generating multiple character sheets so files do not overwrite each other.`);
        }
        const { stem: fileStem, fileName } = normalizeSheetFilename(
          perSheetRaw || topFilename,
          rawSheets.length > 1 ? `sheets[${sIdx}].filename` : 'filename'
        );
        const variantId = slugify(sh.variant_id || fileStem, fileStem);
        const sheetRel = `${baseDir}/${fileName}`;
        const lowerSheetKey = sheetRel.toLowerCase();
        if (seenSheetPaths.has(lowerSheetKey)) {
          throw new PolicyError(`Duplicate character sheet filename "${fileName}" in the same call. Each sheet must have a unique filename.`);
        }
        seenSheetPaths.add(lowerSheetKey);

        const targetAbs = resolvePath(sheetRel, { mustExist: false });
        if (!allowOverwrite && fs.existsSync(targetAbs)) {
          throw new PolicyError(`Character sheet file "${sheetRel}" already exists. Pass a new unique "filename" for a different variant/outfit, or set overwrite: true to replace it.`);
        }

        const traitClause = buildMainTraitDirective(outfit);
        const fullSubjectDesc = [coreDesc, raceDirective, traitClause].filter(Boolean).join(', ');

        const commonOpts = {
          size: imageSize,
          ...(args.steps != null ? { steps: args.steps } : {}),
          ...(args.guidance_scale != null ? { guidance_scale: args.guidance_scale } : {}),
          ...(args.negative_prompt ? { negative_prompt: args.negative_prompt } : {}),
          ...(args.seed != null ? { seed: args.seed } : {}),
          ...(Array.isArray(args.loras) ? { loras: args.loras } : {})
        };

        const extra = str(sh.extra_prompt).trim();
        if (masterSheetRel) {
          batchItems.push({
            ...commonOpts,
            images: [masterSheetRel],
            prompt: `A single clean multi-panel character reference sheet on a solid flat studio grey background, preserving the exact face, identity, hair, proportions, studio grey background, and 4-panel layout from <image1>: one large close-up head-and-shoulders portrait on the left, and three full-body head-to-toe turnaround views from all sides (front view, side profile view, and rear back view) arranged neatly side-by-side on the right with no overlapping figures. Subject is ${name} (${fullSubjectDesc}), ${outfit}, ${lighting}.${extra ? ` ${extra}` : ''} ${style}.`,
            path: sheetRel
          });
        } else {
          batchItems.push({
            ...commonOpts,
            prompt: `A single clean multi-panel character reference sheet of ${name} (${fullSubjectDesc}) on a solid flat studio grey background, ${outfit}, ${lighting}. The sheet shows four neatly arranged non-overlapping panels: one detailed close-up head-and-shoulders portrait on the left, and three full-body head-to-toe turnaround views from all sides (front view, side profile view, and rear back view) side-by-side on the right.${extra ? ` ${extra}` : ''} ${style}.`,
            path: sheetRel
          });
          masterSheetRel = sheetRel;
        }

        planMeta.push({
          variantId,
          lighting,
          outfit,
          path: sheetRel,
          views: ['closeup', 'full_front', 'full_side', 'full_back']
        });
      }

      const saved = await runChunkedImageBatch(batchItems, {
        toolName: 'create_character_sheet',
        defaultSize: imageSize
      });

      for (const m of planMeta) {
        existingChar.sheets[m.variantId] = {
          variant_id: m.variantId,
          lighting: m.lighting,
          outfit: m.outfit,
          path: m.path,
          views: m.views
        };
      }
      project.characters[charId] = existingChar;
      saveProject(project);
      writeStoryboardMarkdown(project);

      return JSON.stringify({
        character_id: charId,
        name,
        role,
        gender,
        race,
        image_size: imageSize,
        sheets_generated: planMeta.length,
        total_images: saved.length,
        preview_image: planMeta[0]?.path || null,
        sheets: existingChar.sheets,
        files: saved.map((s) => ({ path: s.rel, bytes: s.bytes }))
      }, null, 2);
    }
  },

  {
    name: 'create_object_sheet',
    destructive: true,
    description:
      'Generate ONE single object/prop reference sheet image at 1280x960 containing 1 close-up detail view and 2 side views arranged cleanly.',
    inputSchema: {
      type: 'object',
      properties: {
        object_id: { type: 'string', description: 'Unique object slug/id (derived from name if omitted).' },
        name: { type: 'string', description: 'Object/prop name (e.g. "Brass Pocket Compass").' },
        description: { type: 'string', description: 'Detailed materials, colors, markings, wear, and proportions.' },
        base_reference_image: { type: 'string', description: 'Optional existing image path of the object.' },
        size: { type: 'string', description: 'Image size WIDTHxHEIGHT (default: "1280x960").' },
        steps: { type: 'number' },
        guidance_scale: { type: 'number' },
        negative_prompt: { type: 'string' },
        seed: { type: 'number' },
        loras: {
          type: 'array',
          items: { type: 'object', properties: { path: { type: 'string' }, scale: { type: 'number' } }, required: ['path'] }
        }
      },
      required: ['name', 'description']
    },
    async handler(args) {
      const project = loadProject({ createIfMissing: true });
      const objId = slugify(args.object_id || args.name, 'object');
      const name = str(args.name).trim() || objId;
      const desc = str(args.description).trim();
      if (!desc) throw new PolicyError('"description" is required.');

      const imageSize = str(args.size).trim() || project.config.image_size || '1280x960';
      const style = project.style;
      const baseRef = str(args.base_reference_image).trim();
      if (baseRef) resolvePath(baseRef, { mustExist: true });

      const baseDir = `${STUDIO_DIR}/objects`;
      fs.mkdirSync(resolvePath(baseDir, { mustExist: false }), { recursive: true });
      const sheetRel = `${baseDir}/${objId}.png`;

      const commonOpts = {
        size: imageSize,
        ...(args.steps != null ? { steps: args.steps } : {}),
        ...(args.guidance_scale != null ? { guidance_scale: args.guidance_scale } : {}),
        ...(args.negative_prompt ? { negative_prompt: args.negative_prompt } : {}),
        ...(args.seed != null ? { seed: args.seed } : {}),
        ...(Array.isArray(args.loras) ? { loras: args.loras } : {})
      };

      const item = baseRef
        ? {
            ...commonOpts,
            images: [baseRef],
            prompt: `A single clean multi-panel object reference sheet of the exact prop in <image1> (${name}, ${desc}) on a plain neutral studio backdrop, preserving all exact materials, colors, and markings from <image1>. Shows three neatly separated non-overlapping panels: one large macro close-up detail view on the left, and two side views (left side profile view and right side profile view) stacked cleanly on the right, ${style}, soft even studio lighting.`,
            path: sheetRel
          }
        : {
            ...commonOpts,
            prompt: `A single clean multi-panel object reference sheet of ${name}, ${desc}, on a plain neutral studio backdrop. Shows three neatly separated non-overlapping panels: one large macro close-up detail view on the left, and two side views (left side profile view and right side profile view) stacked cleanly on the right, ${style}, soft even studio lighting.`,
            path: sheetRel
          };

      const saved = await runChunkedImageBatch([item], {
        toolName: 'create_object_sheet',
        defaultSize: imageSize
      });

      project.objects[objId] = {
        id: objId,
        name,
        description: desc,
        path: sheetRel,
        views: ['closeup', 'side_left', 'side_right']
      };
      saveProject(project);
      writeStoryboardMarkdown(project);

      return JSON.stringify({
        object_id: objId,
        name,
        image_size: imageSize,
        total_images: saved.length,
        preview_image: sheetRel,
        path: sheetRel,
        views: project.objects[objId].views,
        files: saved.map((s) => ({ path: s.rel, bytes: s.bytes }))
      }, null, 2);
    }
  },

  {
    name: 'create_location_sheet',
    destructive: true,
    description:
      'Generate a four-quadrant (2x2 grid) scene/location reference image at 1280x960 in one Qwen-Image-2.1 GPU session, ' +
      'showing the setting across exterior/interior, day/night, and multiple weather conditions.',
    inputSchema: {
      type: 'object',
      properties: {
        location_id: { type: 'string', description: 'Unique location slug/id (derived from name if omitted).' },
        name: { type: 'string', description: 'Location name (e.g. "Rainy Neon Alley" or "Victorian Study").' },
        environment_type: { type: 'string', enum: ['exterior', 'interior', 'both'], description: 'Default environment type for quadrants (or "both" for exterior + interior mix).' },
        description: { type: 'string', description: 'Architectural layout, key landmarks, furniture, props, and framing.' },
        conditions: {
          type: 'array',
          description: 'List of quadrant conditions (grouped in sets of 4 into 2x2 four-quadrant images; auto-completed to 4 quadrants if fewer are given).',
          items: {
            type: 'object',
            properties: {
              condition_id: { type: 'string' },
              environment_type: { type: 'string', enum: ['exterior', 'interior'], description: 'Per-quadrant override (exterior or interior).' },
              time_of_day: { type: 'string', description: 'e.g. "day", "night", "dawn", "dusk", "golden hour".' },
              weather: { type: 'string', description: 'e.g. "clear", "rain", "heavy rain", "fog", "snow", "overcast", "storm".' },
              lighting: { type: 'string', description: 'Optional extra lighting notes.' },
              extra_prompt: { type: 'string' }
            }
          }
        },
        keep_consistent_layout: { type: 'boolean', description: 'If >4 conditions produce multiple 4-quadrant sheets, edit sheets 2..N from sheet 1 (default: true).' },
        base_reference_image: { type: 'string', description: 'Optional layout image to preserve.' },
        size: { type: 'string', description: 'Image size WIDTHxHEIGHT (default: "1280x960").' },
        steps: { type: 'number' },
        guidance_scale: { type: 'number' },
        negative_prompt: { type: 'string' },
        seed: { type: 'number' },
        loras: {
          type: 'array',
          items: { type: 'object', properties: { path: { type: 'string' }, scale: { type: 'number' } }, required: ['path'] }
        }
      },
      required: ['name', 'description']
    },
    async handler(args) {
      const project = loadProject({ createIfMissing: true });
      const locId = slugify(args.location_id || args.name, 'location');
      const name = str(args.name).trim() || locId;
      const rawEnv = str(args.environment_type || 'both').trim().toLowerCase();
      const defaultEnvType = rawEnv === 'interior' ? 'interior' : (rawEnv === 'exterior' ? 'exterior' : 'both');
      const desc = str(args.description).trim();
      if (!desc) throw new PolicyError('"description" is required.');

      const imageSize = str(args.size).trim() || project.config.image_size || '1280x960';
      const style = project.style;
      const keepLayout = args.keep_consistent_layout !== false;
      const baseRef = str(args.base_reference_image).trim();
      if (baseRef) resolvePath(baseRef, { mustExist: true });

      const fallbackQuadrants = defaultEnvType === 'both'
        ? [
            { environment_type: 'exterior', time_of_day: 'day', weather: 'clear' },
            { environment_type: 'exterior', time_of_day: 'night', weather: 'rain' },
            { environment_type: 'interior', time_of_day: 'day', weather: 'overcast' },
            { environment_type: 'interior', time_of_day: 'night', weather: 'storm' }
          ]
        : [
            { environment_type: defaultEnvType, time_of_day: 'day', weather: 'clear' },
            { environment_type: defaultEnvType, time_of_day: 'night', weather: 'rain' },
            { environment_type: defaultEnvType, time_of_day: 'dusk', weather: 'fog' },
            { environment_type: defaultEnvType, time_of_day: 'day', weather: 'storm' }
          ];

      const inputConds = Array.isArray(args.conditions) && args.conditions.length
        ? args.conditions.map((c) => ({
            condition_id: str(c?.condition_id).trim(),
            environment_type: str(c?.environment_type).trim().toLowerCase() === 'interior'
              ? 'interior'
              : (str(c?.environment_type).trim().toLowerCase() === 'exterior'
                  ? 'exterior'
                  : (defaultEnvType === 'interior' ? 'interior' : 'exterior')),
            time_of_day: str(c?.time_of_day || 'day').trim(),
            weather: str(c?.weather || 'clear').trim(),
            lighting: str(c?.lighting).trim(),
            extra_prompt: str(c?.extra_prompt).trim()
          }))
        : fallbackQuadrants;

      // Pad up to a multiple of 4 so every generated image is a complete 4-quadrant (2x2) sheet
      const paddedConds = [...inputConds];
      while (paddedConds.length % 4 !== 0) {
        const fb = fallbackQuadrants[paddedConds.length % fallbackQuadrants.length];
        paddedConds.push({ ...fb });
      }

      const baseDir = `${STUDIO_DIR}/locations/${locId}`;
      fs.mkdirSync(resolvePath(baseDir, { mustExist: false }), { recursive: true });

      const existingLoc = project.locations[locId] || {
        id: locId,
        name,
        environment_type: defaultEnvType,
        description: desc,
        sheets: {}
      };
      existingLoc.name = name;
      existingLoc.environment_type = defaultEnvType;
      existingLoc.description = desc;
      existingLoc.sheets = existingLoc.sheets || {};

      const commonOpts = {
        size: imageSize,
        ...(args.steps != null ? { steps: args.steps } : {}),
        ...(args.guidance_scale != null ? { guidance_scale: args.guidance_scale } : {}),
        ...(args.negative_prompt ? { negative_prompt: args.negative_prompt } : {}),
        ...(args.seed != null ? { seed: args.seed } : {}),
        ...(Array.isArray(args.loras) ? { loras: args.loras } : {})
      };

      const QUADRANT_NAMES = ['top_left', 'top_right', 'bottom_left', 'bottom_right'];
      const QUADRANT_LABELS = ['Top-Left quadrant', 'Top-Right quadrant', 'Bottom-Left quadrant', 'Bottom-Right quadrant'];

      const items = [];
      const sheetMeta = [];
      for (let g = 0; g < paddedConds.length; g += 4) {
        const group = paddedConds.slice(g, g + 4);
        const sheetIdx = Math.floor(g / 4) + 1;
        const sheetId = sheetIdx === 1 ? 'quadrant_sheet' : `quadrant_sheet_${sheetIdx}`;
        const outRel = `${baseDir}/${sheetId}.png`;

        const quadSpecs = group.map((q, qi) => {
          const cid = slugify(q.condition_id || `${q.environment_type}_${q.time_of_day}_${q.weather}`, `q_${qi + 1}`);
          const detail = [
            `${q.environment_type}`,
            `${q.time_of_day} time`,
            `${q.weather} weather`,
            q.lighting || '',
            q.extra_prompt || ''
          ].filter(Boolean).join(', ');
          return {
            quadrant: QUADRANT_NAMES[qi],
            condition_id: cid,
            environment_type: q.environment_type,
            time_of_day: q.time_of_day,
            weather: q.weather,
            lighting: q.lighting || '',
            promptClause: `${QUADRANT_LABELS[qi]}: ${detail}`
          };
        });

        const quadPrompt = quadSpecs.map((q) => q.promptClause).join('; ');
        const useMasterEdit = keepLayout && (sheetIdx > 1 || baseRef);
        if (useMasterEdit) {
          const refTarget = sheetIdx > 1 ? sheetMeta[0].path : baseRef;
          items.push({
            ...commonOpts,
            images: [refTarget],
            prompt: `A clean 2x2 four-quadrant location reference grid of ${name} (${desc}) divided cleanly into four equal rectangular panels with thin borders, preserving the core location architecture and design from <image1>. ${quadPrompt}. Empty scenes with no people, no text labels, ${style}.`,
            path: outRel
          });
        } else {
          items.push({
            ...commonOpts,
            prompt: `A clean 2x2 four-quadrant scene and location reference grid of ${name}, ${desc}, divided cleanly into four equal rectangular panels with thin borders. ${quadPrompt}. Empty scenes with no people, no text labels, ${style}.`,
            path: outRel
          });
        }

        sheetMeta.push({
          sheet_id: sheetId,
          path: outRel,
          quadrants: quadSpecs.map(({ promptClause, ...rest }) => rest)
        });
      }

      const saved = await runChunkedImageBatch(items, {
        toolName: 'create_location_sheet',
        defaultSize: imageSize
      });

      for (const sm of sheetMeta) {
        existingLoc.sheets[sm.sheet_id] = sm;
      }
      project.locations[locId] = existingLoc;
      saveProject(project);
      writeStoryboardMarkdown(project);

      return JSON.stringify({
        location_id: locId,
        name,
        environment_type: defaultEnvType,
        image_size: imageSize,
        sheets_generated: sheetMeta.length,
        total_images: saved.length,
        preview_image: sheetMeta[0]?.path || null,
        sheets: existingLoc.sheets,
        files: saved.map((s) => ({ path: s.rel, bytes: s.bytes }))
      }, null, 2);
    }
  },

  {
    name: 'create_audio_asset',
    destructive: true,
    description:
      'Create or register audio assets for the video project: character voice references (`character_voice_ref`), ' +
      'character dialogue lines (`character_dialogue`, validated at 1 sec = 5 words, using Qwen3-TTS VoiceDesign/CustomVoice/Base voice cloning), ' +
      'object sounds/SFX (`object_sound`), background music (`bgm`), or external reference audio files (`register_reference`).',
    inputSchema: {
      type: 'object',
      properties: {
        asset_id: { type: 'string', description: 'Unique audio asset ID (auto-generated if omitted).' },
        kind: {
          type: 'string',
          enum: ['character_voice_ref', 'character_dialogue', 'object_sound', 'bgm', 'register_reference'],
          description: 'Audio asset type.'
        },
        character_id: { type: 'string', description: 'Character ID (links voice reference or dialogue to a character).' },
        object_id: { type: 'string', description: 'Optional object ID for object_sound.' },
        text: { type: 'string', description: 'Spoken text (for character_voice_ref / character_dialogue).' },
        voice_description: { type: 'string', description: 'Voice style description for Qwen3-TTS VoiceDesign.' },
        speaker: { type: 'string', description: 'CustomVoice speaker (e.g. Ryan, Vivian, Serena, Aiden).' },
        instruct: { type: 'string', description: 'Emotion/style instruction for CustomVoice.' },
        language: { type: 'string', description: 'Language (default: "english" or "auto").' },
        reference_audio: { type: 'string', description: 'Path to an existing reference audio file (WAV/MP3/OGG/FLAC) for voice cloning, SFX/BGM shaping, or registration.' },
        reference_text: { type: 'string', description: 'Transcript of reference_audio for ICL voice cloning.' },
        x_vector_only: { type: 'boolean', description: 'Use speaker embedding only when cloning without transcript.' },
        role: { type: 'string', enum: ['voice_ref', 'dialogue', 'sfx', 'bgm'], description: 'Role when kind="register_reference".' },
        sound_preset: { type: 'string', description: 'Preset hint for object_sound or bgm (e.g. "rain", "wind", "footsteps", "metal_clank", "thunder", "chime", "hum", "tense", "upbeat", "ambient").' },
        description: { type: 'string', description: 'Description of the sound or music mood.' },
        duration_sec: { type: 'number', description: 'Target duration in seconds (default: 8 for bgm, 3 for object_sound).' },
        loop: { type: 'boolean', description: 'Loop reference_audio to reach duration_sec (default: true for bgm when shorter).' },
        volume: { type: 'number', description: 'Gain multiplier when registering/preparing audio (default: 1.0).' },
        max_seconds: { type: 'number', description: 'Shot dialogue window to validate against at 5 words/sec (default: project shot_seconds).' },
        path: { type: 'string', description: 'Optional output WAV path relative to chat folder.' }
      },
      required: ['kind']
    },
    async handler(args) {
      const project = loadProject({ createIfMissing: true });
      const kind = str(args.kind).trim();
      const charId = args.character_id ? slugify(args.character_id) : '';
      const assetId = slugify(args.asset_id || `${kind}_${charId || args.object_id || stamp()}`, `${kind}_${stamp()}`);

      let outInfo = null;
      let pacingInfo = null;
      let storedRole = kind;

      if (kind === 'register_reference') {
        const refPath = str(args.reference_audio).trim();
        if (!refPath) throw new PolicyError('"reference_audio" is required for kind="register_reference".');
        const srcAbs = resolvePath(refPath, { mustExist: true });
        const outRel = str(args.path).trim() || `${STUDIO_DIR}/audio/refs/${assetId}.wav`;
        outInfo = await prepareReferenceAudio({
          srcAbs,
          outRel,
          durationSec: args.duration_sec,
          loop: args.loop === true,
          volume: args.volume ?? 1.0
        });
        if (args.reference_text) {
          fs.writeFileSync(outInfo.abs.replace(/\.wav$/i, '.txt'), str(args.reference_text).trim(), 'utf8');
        }
        storedRole = args.role || (charId ? 'voice_ref' : 'sfx');
        if (charId && project.characters[charId]) {
          project.characters[charId].voice_ref_path = outInfo.rel;
          if (args.reference_text) project.characters[charId].voice_ref_text = str(args.reference_text).trim();
        }
      } else if (kind === 'character_voice_ref' || kind === 'character_dialogue') {
        const text = str(args.text).trim();
        if (!text) throw new PolicyError(`"text" is required for kind="${kind}".`);
        const maxSec = Number(args.max_seconds) || project.config.shot_seconds || 8;
        pacingInfo = analyzeDialoguePacing(text, maxSec, project.config.words_per_second, project.config.min_words_per_second || 3);
        if (kind === 'character_dialogue' && !pacingInfo.within_budget) {
          throw new PolicyError(
            `Dialogue exceeds ${project.config.words_per_second} words/sec budget for ${maxSec}s shot: ` +
            `${pacingInfo.word_count} words > ${pacingInfo.max_words} max words (~${pacingInfo.estimated_dialogue_sec}s). Shorten or split across shots.`
          );
        }

        const charObj = charId ? project.characters[charId] : null;
        const refAudio = str(args.reference_audio).trim() || (kind === 'character_dialogue' ? str(charObj?.voice_ref_path).trim() : '');
        const refText = str(args.reference_text).trim() || str(charObj?.voice_ref_text).trim();
        const defaultRel = kind === 'character_voice_ref'
          ? `${STUDIO_DIR}/audio/refs/${charId || assetId}_voice_ref.wav`
          : `${STUDIO_DIR}/audio/voices/${assetId}.wav`;
        const targetRel = str(args.path).trim() || defaultRel;

        let ttsResultRaw;
        if (refAudio) {
          const cloneTool = getTtsTool('clone_voice');
          ttsResultRaw = await cloneTool.handler({
            text,
            reference_audio: refAudio,
            ...(refText ? { reference_text: refText } : {}),
            ...(args.x_vector_only ? { x_vector_only: true } : {}),
            language: args.language || 'auto',
            path: targetRel
          });
        } else if (args.voice_description) {
          const designTool = getTtsTool('design_voice');
          ttsResultRaw = await designTool.handler({
            text,
            voice_description: args.voice_description,
            language: args.language || 'auto',
            path: targetRel
          });
        } else {
          const speakTool = getTtsTool('speak');
          ttsResultRaw = await speakTool.handler({
            text,
            speaker: args.speaker || 'Ryan',
            ...(args.instruct ? { instruct: args.instruct } : {}),
            language: args.language || 'auto',
            path: targetRel
          });
        }

        const parsedTts = JSON.parse(ttsResultRaw);
        const abs = resolvePath(parsedTts.path, { mustExist: true });
        if (kind === 'character_voice_ref') {
          fs.writeFileSync(abs.replace(/\.wav$/i, '.txt'), text, 'utf8');
          if (charObj) {
            charObj.voice_ref_path = parsedTts.path;
            charObj.voice_ref_text = text;
          }
        }
        outInfo = {
          rel: parsedTts.path,
          abs,
          bytes: parsedTts.bytes,
          duration_sec: parsedTts.duration_sec,
          sample_rate: parsedTts.sample_rate
        };
        storedRole = kind === 'character_voice_ref' ? 'voice_ref' : 'dialogue';
      } else if (kind === 'object_sound' || kind === 'bgm') {
        const defaultDur = kind === 'bgm' ? (project.config.shot_seconds || 8) : 3;
        const dur = Number(args.duration_sec) || defaultDur;
        const folder = kind === 'bgm' ? 'bgm' : 'sfx';
        const outRel = str(args.path).trim() || `${STUDIO_DIR}/audio/${folder}/${assetId}.wav`;

        if (args.reference_audio) {
          const srcAbs = resolvePath(str(args.reference_audio).trim(), { mustExist: true });
          outInfo = await prepareReferenceAudio({
            srcAbs,
            outRel,
            durationSec: dur,
            loop: args.loop !== undefined ? !!args.loop : kind === 'bgm',
            volume: args.volume ?? 1.0
          });
        } else {
          outInfo = await synthesizeProceduralAudio({
            kind,
            preset: args.sound_preset || '',
            description: args.description || '',
            durationSec: dur,
            outRel
          });
        }
        storedRole = kind === 'bgm' ? 'bgm' : 'sfx';
      }

      project.audio_assets[assetId] = {
        id: assetId,
        kind,
        role: storedRole,
        character_id: charId || null,
        object_id: args.object_id ? slugify(args.object_id) : null,
        description: str(args.description || args.sound_preset || args.voice_description || '').trim(),
        text: str(args.text).trim() || null,
        path: outInfo.rel,
        duration_sec: outInfo.duration_sec,
        sample_rate: outInfo.sample_rate,
        bytes: outInfo.bytes
      };
      saveProject(project);
      writeStoryboardMarkdown(project);

      return JSON.stringify({
        asset_id: assetId,
        kind,
        role: storedRole,
        path: outInfo.rel,
        duration_sec: outInfo.duration_sec,
        sample_rate: outInfo.sample_rate,
        bytes: outInfo.bytes,
        ...(pacingInfo ? { dialogue_pacing: pacingInfo } : {})
      }, null, 2);
    }
  },

  {
    name: 'plan_shots',
    destructive: true,
    description:
      'Plan the video shot list (default 8s per shot, MiniMax H3 original, 35 steps, CFG 1, TeaCache ON, 416x768 portrait). ' +
      'Always use bright high modern lighting or crisp natural daylight, include background music (`music_prompt` / BGM), keep camera in close-up framing most of the time, ' +
      'and on long dialogues focus close-up on the speaking character, cut to other character(s), and cut back to the main character. ' +
      'Validates spoken dialogue at 3-5 words/sec (max 40 words per 8s shot; omit dialogue whenever unnecessary), wires character/object/location sheets and reference audios, ' +
      'supports multi-cut single 8s videos OR `continue_previous: true` (last frame of previous shot -> first frame of new shot), ' +
      'and compiles MiniMax H3 Ref2VA 6-section prompts into `studio/shots/shot_plan.json` and `studio/storyboard.md`.',
    inputSchema: {
      type: 'object',
      properties: {
        shots: {
          type: 'array',
          minItems: 1,
          description: 'Ordered list of shots.',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string', description: 'Shot ID (e.g. "shot_01").' },
              title: { type: 'string', description: 'Short shot title.' },
              seconds: { type: 'number', description: 'Shot duration in seconds (default: project shot_seconds = 8).' },
              continue_previous: { type: 'boolean', description: 'If true, extracts the previous shot\'s last frame as lossless PNG and sets it as this shot\'s first_frame.' },
              sub_shots: {
                type: 'array',
                description: 'Optional multiple rapid cuts inside this single 8s video ([Shot 1], [Shot 2]...).',
                items: {
                  type: 'object',
                  properties: {
                    timestamp: { type: 'string', description: 'Cut timestamp like "00:03.500" (for Shot 2+).' },
                    action: { type: 'string' },
                    camera_motion: { type: 'string' }
                  }
                }
              },
              dialogue: {
                description: 'Dialogue string or array of { speaker_id?, speaker_name, language?, voice_traits?, text, off_screen? }. Spoken dialogue targets 3-5 words/sec (max 40 words per 8s shot); omit when dialogue is unnecessary.',
                oneOf: [{ type: 'string' }, { type: 'array' }]
              },
              allow_over_budget: { type: 'boolean', description: 'Allow exceeding 5 words/sec only if explicitly desired (default: false).' },
              character_refs: { type: 'array', description: 'Characters to include: ["aria"] or [{ character_id, variant_id? }] (attaches the 1-image 4-panel character sheet).' },
              object_refs: { type: 'array', description: 'Objects to include: ["compass"] or [{ object_id }] (attaches the 1-image 3-view object sheet).' },
              location_ref: { description: 'Location: "alley" or { location_id, condition_id?, quadrant?, sheet_id? } (attaches the 4-quadrant location sheet and points MiniMax H3 to the matching quadrant).' },
              reference_images: { type: 'array', items: { type: 'string' } },
              first_frame: { type: 'string' },
              last_frame: { type: 'string' },
              pose_continuation_image: { type: 'string' },
              reference_audios: {
                type: 'array',
                description: 'Audio assets/paths to mix onto this shot.',
                items: {
                  type: 'object',
                  properties: {
                    asset_id: { type: 'string' },
                    path: { type: 'string' },
                    role: { type: 'string', enum: ['dialogue', 'sfx', 'bgm'] },
                    start_sec: { type: 'number' },
                    volume: { type: 'number' }
                  }
                }
              },
              audio_mix_mode: { type: 'string', enum: ['native_only', 'mix_with_native', 'replace_native'] },
              visual_style: { type: 'string' },
              summary: { type: 'string' },
              action_description: { type: 'string' },
              camera_motion: { type: 'string' },
              soundscape: { type: 'string' },
              music_prompt: { type: 'string' },
              prompt: { type: 'string', description: 'Optional full custom MiniMax H3 6-section Ref2VA prompt.' },
              size: { type: 'string', description: 'Override resolution (default: project video_size = "416x768").' },
              steps: { type: 'number' },
              cfg: { type: 'number' },
              cfg_scale: { type: 'number' },
              variant: { type: 'string', enum: ['original', 's3'] },
              enable_teacache: { type: 'boolean' },
              decode_audio: { type: 'boolean' },
              negative_prompt: { type: 'string' },
              seed: { type: 'number' },
              face_refine: { type: 'boolean' },
              high_quality: { type: 'boolean' },
              loras: { type: 'array' }
            }
          }
        },
        append: { type: 'boolean', description: 'Append to existing shots instead of replacing (default: false).' }
      },
      required: ['shots']
    },
    async handler(args) {
      const project = loadProject({ createIfMissing: true });
      const incoming = Array.isArray(args.shots) ? args.shots : [];
      if (!incoming.length) throw new PolicyError('"shots" must be a non-empty array.');

      const baseList = args.append === true ? [...(project.shots || [])] : [];
      const wps = project.config.words_per_second || 5;
      const minWps = project.config.min_words_per_second || 3;
      const defaultSec = project.config.shot_seconds || 8;
      const violations = [];
      const planned = [];

      for (let i = 0; i < incoming.length; i++) {
        const raw = incoming[i] || {};
        const seq = baseList.length + i + 1;
        const id = slugify(raw.id || `shot_${String(seq).padStart(2, '0')}`, `shot_${seq}`);
        const seconds = Number(raw.seconds) || defaultSec;
        const pacing = analyzeDialoguePacing(raw.dialogue, seconds, wps, minWps);

        if (!pacing.within_budget && raw.allow_over_budget !== true) {
          violations.push(
            `Shot #${seq} (${id}): ${pacing.word_count} words exceeds ${pacing.max_words}-word limit ` +
            `(${seconds}s × ${wps} words/sec = ${pacing.max_words} max; ~${pacing.estimated_dialogue_sec}s needed).`
          );
        }

        const continuePrev = raw.continue_previous === true;
        if (continuePrev && seq === 1 && !raw.first_frame) {
          throw new PolicyError(`Shot #1 (${id}) cannot set continue_previous=true without an explicit first_frame.`);
        }

        const { refImages, refDescriptions } = resolveShotImageAttachments(project, raw);
        const compiledPrompt = buildShotRef2VaPrompt(
          raw,
          refDescriptions,
          {
            hasFirstFrame: !!(raw.first_frame || continuePrev),
            hasLastFrame: !!raw.last_frame,
            hasPose: !!raw.pose_continuation_image,
            visualStyle: project.style
          }
        );

        // Normalize reference_audios against project audio_assets
        const refAudios = Array.isArray(raw.reference_audios)
          ? raw.reference_audios.map((ra) => {
              const aId = ra.asset_id ? slugify(ra.asset_id) : '';
              const asset = aId ? project.audio_assets?.[aId] : null;
              const p = str(ra.path || asset?.path).trim();
              if (!p) return null;
              return {
                asset_id: aId || null,
                path: p,
                role: ra.role || asset?.role || 'sfx',
                start_sec: ra.start_sec != null ? Number(ra.start_sec) : 0,
                volume: ra.volume != null ? Number(ra.volume) : undefined
              };
            }).filter(Boolean)
          : [];

        planned.push({
          seq,
          id,
          title: str(raw.title).trim() || `Shot ${seq}`,
          seconds,
          continue_previous: continuePrev,
          sub_shots: Array.isArray(raw.sub_shots) ? raw.sub_shots : [],
          dialogue: raw.dialogue || null,
          dialogue_pacing: {
            word_count: pacing.word_count,
            min_words: pacing.min_words,
            max_words: pacing.max_words,
            actual_words_per_second: pacing.actual_words_per_second,
            estimated_dialogue_sec: pacing.estimated_dialogue_sec,
            within_budget: pacing.within_budget,
            within_target_rate: pacing.within_target_rate,
            pacing_status: pacing.pacing_status
          },
          character_refs: raw.character_refs || [],
          object_refs: raw.object_refs || [],
          location_ref: raw.location_ref || null,
          reference_images: refImages,
          ref_descriptions: refDescriptions,
          first_frame: str(raw.first_frame).trim() || null,
          last_frame: str(raw.last_frame).trim() || null,
          pose_continuation_image: str(raw.pose_continuation_image).trim() || null,
          reference_audios: refAudios,
          audio_mix_mode: str(raw.audio_mix_mode).trim() || (refAudios.length ? 'mix_with_native' : 'native_only'),
          size: str(raw.size).trim() || project.config.video_size || '416x768',
          steps: raw.steps != null ? Number(raw.steps) : project.config.steps,
          cfg_scale: (raw.cfg_scale ?? raw.cfg) != null ? Number(raw.cfg_scale ?? raw.cfg) : project.config.cfg_scale,
          variant: str(raw.variant).trim() || project.config.variant || 'original',
          enable_teacache: typeof raw.enable_teacache === 'boolean' ? raw.enable_teacache : project.config.enable_teacache,
          decode_audio: typeof raw.decode_audio === 'boolean' ? raw.decode_audio : project.config.decode_audio,
          negative_prompt: str(raw.negative_prompt).trim(),
          seed: raw.seed != null ? Number(raw.seed) : undefined,
          face_refine: raw.face_refine === true,
          high_quality: raw.high_quality === true,
          loras: raw.loras || undefined,
          visual_style: str(raw.visual_style).trim(),
          summary: str(raw.summary).trim(),
          action_description: str(raw.action_description).trim(),
          camera_motion: str(raw.camera_motion).trim(),
          soundscape: str(raw.soundscape).trim(),
          music_prompt: str(raw.music_prompt).trim(),
          prompt: str(raw.prompt).trim(),
          compiled_prompt: compiledPrompt,
          status: 'planned',
          output_path: null
        });
      }

      if (violations.length) {
        throw new PolicyError(`Dialogue pacing check failed (rule: 1s = ${wps} words):\n${violations.join('\n')}`);
      }

      project.shots = [...baseList, ...planned];
      saveProject(project);
      const shotPlanAbs = resolvePath(SHOT_PLAN_REL, { mustExist: false });
      fs.mkdirSync(path.dirname(shotPlanAbs), { recursive: true });
      fs.writeFileSync(shotPlanAbs, JSON.stringify(project.shots, null, 2), 'utf8');
      writeStoryboardMarkdown(project);

      return JSON.stringify({
        total_shots: project.shots.length,
        total_duration_sec: project.shots.reduce((a, s) => a + (Number(s.seconds) || defaultSec), 0),
        shot_plan_file: SHOT_PLAN_REL,
        storyboard_file: STORYBOARD_REL,
        shots: project.shots.map((s) => ({
          seq: s.seq,
          id: s.id,
          title: s.title,
          seconds: s.seconds,
          size: s.size,
          variant: s.variant,
          steps: s.steps,
          cfg_scale: s.cfg_scale,
          enable_teacache: s.enable_teacache,
          continue_previous: s.continue_previous,
          ref_images_count: (s.reference_images || []).length,
          reference_audios_count: (s.reference_audios || []).length,
          dialogue_pacing: s.dialogue_pacing
        }))
      }, null, 2);
    }
  },

  {
    name: 'generate_shots',
    destructive: true,
    description:
      'Generate all planned shots sequentially using MiniMax H3 (defaults: variant="original", steps=35, cfg=1, teacache=true, 8s, 416x768 portrait). ' +
      'For any shot with `continue_previous: true`, automatically extracts the previous shot\'s last frame as lossless PNG and passes it as `first_frame`. ' +
      'After video generation finishes, mixes any attached `reference_audios` (dialogue, SFX, BGM) via FFmpeg. ' +
      'ALL parameters (including defaults) must be explicitly supplied on every call; omitting any parameter returns an error listing accepted values and defaults.',
    inputSchema: {
      type: 'object',
      properties: {
        shot_ids: { type: ['array', 'null'], items: { type: 'string' }, description: 'Optional subset of shot IDs to generate ([] or null for all).' },
        only_pending: { type: 'boolean', description: 'Skip already-generated shots (default: true).' },
        upscale: { type: 'boolean', description: 'Upscale each generated shot with SeedVR2 (default: false).' },
        upscale_model: { type: 'string', enum: ['3b', '7b'] },
        upscale_scale: { type: 'number', enum: [2, 4] }
      },
      required: requiredParamNames(VIDEO_AGENT_GENERATE_SHOTS_PARAM_SPECS)
    },
    async handler(args = {}) {
      assertRequiredVideoParams('generate_shots', args, VIDEO_AGENT_GENERATE_SHOTS_PARAM_SPECS);
      const project = loadProject({ createIfMissing: false });
      const shots = project.shots || [];
      if (!shots.length) throw new PolicyError('No shots planned yet. Call `video_agent__plan_shots` first.');

      const onlyPending = args.only_pending !== false;
      const filterSet = Array.isArray(args.shot_ids) && args.shot_ids.length
        ? new Set(args.shot_ids.map((x) => slugify(x)))
        : null;

      const toRun = shots.filter((s) => {
        if (filterSet && !filterSet.has(s.id)) return false;
        if (onlyPending && s.status === 'done' && s.output_path) {
          try {
            resolvePath(s.output_path, { mustExist: true });
            return false;
          } catch {
            return true;
          }
        }
        return true;
      });

      if (!toRun.length) {
        return JSON.stringify({
          generated: 0,
          message: 'All selected shots are already generated.',
          shots: shots.map((s) => ({ id: s.id, status: s.status, output_path: s.output_path }))
        }, null, 2);
      }

      if (args.upscale === true) assertUpscalerReady();

      // Collect all LoRAs across shots
      const allLoraMap = new Map();
      for (const s of toRun) {
        const { cliArgs } = resolveVideoLoras(s.loras);
        for (const l of cliArgs) {
          const [n] = l.split('=');
          if (!allLoraMap.has(n)) allLoraMap.set(n, l);
        }
      }
      const allLoraArgs = [...allLoraMap.values()];

      const reporter = await createProgressReporter('generate_shots');
      reporter.progress({
        phase: 'starting',
        progress: 2,
        status: `Preparing ${toRun.length} shot(s)…`,
        prompts: toRun.map((s, idx) => ({
          kind: 'shot',
          index: idx + 1,
          label: `Shot #${s.seq} — ${s.title || s.id}`,
          seconds: s.seconds || project.config.shot_seconds || 8,
          prompt: s.compiled_prompt || s.prompt || '',
          negative_prompt: s.negative_prompt || '',
          reference_images: s.reference_images || []
        })),
        prompt_meta: {
          mode: 'generate_shots',
          title: project.title,
          size: project.config.video_size,
          segment_count: toRun.length
        }
      });
      const generatedResults = [];
      const pendingAudioMixes = [];
      let chainAnchorRel = null;

      try {
        await withGpuExclusive(async () => {
          let activeVariant = null;
          let child = null;
          let port = null;

          const ensureVariantServer = async (variant) => {
            const v = variant === 's3' ? 's3' : 'original';
            if (child && activeVariant === v && child.exitCode === null) return;
            if (child) {
              await killChild(child);
              child = null;
              port = null;
            }
            const started = await startVideoServer({ variant: v, loraArgs: allLoraArgs, reporter });
            child = started.child;
            port = started.port;
            activeVariant = v;
          };

          try {
            for (let i = 0; i < toRun.length; i++) {
              if (reporter.signal?.aborted) throw makeAbortError();
              const shot = toRun[i];
              const shotIdx = shots.findIndex((x) => x.id === shot.id);
              const prevShot = shotIdx > 0 ? shots[shotIdx - 1] : null;

              const targetVariant = shot.variant === 's3' ? 's3' : 'original';
              await ensureVariantServer(targetVariant);

              let effectiveFirstFrame = shot.first_frame || null;
              if (shot.continue_previous && prevShot) {
                const prevVideoRel = prevShot.raw_output_path || prevShot.output_path;
                if (!prevVideoRel) {
                  throw new PolicyError(`Shot "${shot.id}" has continue_previous=true, but previous shot "${prevShot.id}" has no generated video.`);
                }
                if (!chainAnchorRel) {
                  const firstInfo = await extractVideoFrame({
                    video: prevVideoRel,
                    which: 'first',
                    path: `${STUDIO_DIR}/shots/${prevShot.id}_anchor_first.png`,
                    restore: false
                  });
                  chainAnchorRel = firstInfo.outRel;
                }
                const lastInfo = await extractVideoFrame({
                  video: prevVideoRel,
                  which: 'last',
                  anchor: chainAnchorRel,
                  restore: true,
                  path: `${STUDIO_DIR}/shots/${prevShot.id}_last.png`
                });
                effectiveFirstFrame = lastInfo.outRel;
                shot.extracted_prev_last_frame = lastInfo.outRel;
                reporter.log(`[video-agent] Chained ${prevShot.id} last frame -> ${lastInfo.outRel} as first_frame of ${shot.id}`);
              } else {
                chainAnchorRel = null;
              }

              const compiledPrompt = buildShotRef2VaPrompt(
                shot,
                shot.ref_descriptions || [],
                {
                  hasFirstFrame: !!effectiveFirstFrame,
                  hasLastFrame: !!shot.last_frame,
                  hasPose: !!shot.pose_continuation_image,
                  visualStyle: project.style
                }
              );

              const reqSpec = buildVideoRequest({
                prompt: compiledPrompt,
                negative_prompt: shot.negative_prompt || undefined,
                size: shot.size || project.config.video_size || '416x768',
                seconds: shot.seconds || project.config.shot_seconds || 8,
                steps: shot.steps ?? project.config.steps ?? 35,
                cfg_scale: shot.cfg_scale ?? project.config.cfg_scale ?? 1,
                enable_teacache: typeof shot.enable_teacache === 'boolean' ? shot.enable_teacache : project.config.enable_teacache,
                decode_audio: typeof shot.decode_audio === 'boolean' ? shot.decode_audio : project.config.decode_audio,
                variant: targetVariant,
                seed: shot.seed,
                face_refine: shot.face_refine,
                high_quality: shot.high_quality,
                loras: shot.loras,
                reference_images: shot.reference_images,
                ...(effectiveFirstFrame ? { first_frame: effectiveFirstFrame } : {}),
                ...(shot.last_frame ? { last_frame: shot.last_frame } : {}),
                ...(shot.pose_continuation_image ? { pose_continuation_image: shot.pose_continuation_image } : {})
              });

              const rawRel = `${STUDIO_DIR}/shots/${shot.id}_raw.mp4`;
              const finalShotRel = `${STUDIO_DIR}/shots/${shot.id}.mp4`;
              const rawAbs = resolvePath(rawRel, { mustExist: false });
              const finalShotAbs = resolvePath(finalShotRel, { mustExist: false });
              fs.mkdirSync(path.dirname(rawAbs), { recursive: true });

              const itemReporter = {
                signal: reporter.signal,
                log: (line) => reporter.log(line),
                progress(info = {}) {
                  const sub = Number(info.progress) || 0;
                  const overall = Math.min(92, Math.round(5 + ((i + sub / 100) / toRun.length) * 87));
                  reporter.progress({
                    ...info,
                    progress: overall,
                    step: i + 1,
                    total: toRun.length,
                    status: `Shot ${i + 1}/${toRun.length} (${shot.id}): ${info.status || 'Running'}`
                  });
                }
              };

              reporter.log(`[video-agent] Generating ${shot.id} (${reqSpec.variant}, ${reqSpec.payload.size}, ${reqSpec.payload.seconds}s, ${reqSpec.payload.steps} steps)…`);
              const jobId = await submitVideoJob(port, reqSpec, itemReporter);
              await pollVideoJob(port, jobId, child, itemReporter);
              await downloadVideoContent(port, jobId, rawAbs, itemReporter);
              recordLastVideo(rawAbs);

              let workingAbs = rawAbs;
              let upscaledRel = null;
              if (args.upscale === true) {
                if (child) {
                  await killChild(child);
                  child = null;
                  port = null;
                  activeVariant = null;
                }
                const upRes = await runUpscaleVideoOnce({
                  srcAbs: rawAbs,
                  model: args.upscale_model,
                  scale: args.upscale_scale,
                  outDir: path.dirname(rawAbs),
                  outRel: `${shot.id}_upscaled.mp4`,
                  reporter: itemReporter
                });
                workingAbs = upRes.abs;
                upscaledRel = toRel(upRes.abs);
              }

              // Copy working video to finalShotAbs now (audio mix happens cleanly right after GPU session closes)
              if (path.resolve(workingAbs) !== path.resolve(finalShotAbs)) {
                fs.copyFileSync(workingAbs, finalShotAbs);
              }

              shot.raw_output_path = toRel(workingAbs);
              shot.output_path = toRel(finalShotAbs);
              shot.upscaled_path = upscaledRel;
              shot.first_frame = effectiveFirstFrame;
              shot.compiled_prompt = compiledPrompt;
              shot.status = 'done';
              saveProject(project);

              if (Array.isArray(shot.reference_audios) && shot.reference_audios.length && shot.audio_mix_mode !== 'native_only') {
                pendingAudioMixes.push({ shot, finalShotAbs });
              }

              generatedResults.push({
                id: shot.id,
                seq: shot.seq,
                path: shot.output_path,
                first_frame: effectiveFirstFrame,
                bytes: fs.statSync(finalShotAbs).size
              });
            }
          } finally {
            if (child) await killChild(child);
          }
        }, { onLog: (line) => reporter.log(line), signal: reporter.signal });

        // Mix any per-shot reference_audios (dialogue, SFX, BGM) now that GPU video server is closed
        for (const { shot, finalShotAbs } of pendingAudioMixes) {
          const tracks = [];
          for (const ra of shot.reference_audios) {
            try {
              const abs = resolvePath(ra.path, { mustExist: true });
              tracks.push({ ...ra, abs });
            } catch { /* skip missing */ }
          }
          if (tracks.length) {
            reporter.log(`[video-agent] Mixing ${tracks.length} audio track(s) into ${shot.id} (${shot.audio_mix_mode})…`);
            await mixAudioIntoVideo({
              videoAbs: finalShotAbs,
              outAbs: finalShotAbs,
              audioTracks: tracks,
              audioMixMode: shot.audio_mix_mode,
              durationSec: shot.seconds || project.config.shot_seconds || 8
            });
          }
        }

        saveProject(project);
        const shotPlanAbs = resolvePath(SHOT_PLAN_REL, { mustExist: false });
        fs.writeFileSync(shotPlanAbs, JSON.stringify(project.shots, null, 2), 'utf8');
        writeStoryboardMarkdown(project);
        reporter.progress({ phase: 'done', progress: 100, step: toRun.length, total: toRun.length, status: 'Completed' });

        return JSON.stringify({
          generated: generatedResults.length,
          shots: generatedResults,
          message: `Generated ${generatedResults.length} shot(s) with MiniMax H3. The video server was stopped and the LLM server was restarted.`
        }, null, 2);
      } finally {
        reporter.flush();
      }
    }
  },

  {
    name: 'assemble_final_video',
    destructive: true,
    description:
      'Merge all generated shot MP4s in order into `studio/final/<project>-final.mp4`, with optional background music ducking and audio cue mixing.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Output MP4 path relative to chat folder. Default: studio/final/<title>-final.mp4.' },
        bgm_asset_id: { type: 'string', description: 'Optional BGM asset ID from create_audio_asset to score the entire merged video.' },
        bgm_path: { type: 'string', description: 'Optional BGM audio path to score the entire merged video.' },
        bgm_volume: { type: 'number', description: 'BGM gain when mixed over shots (default: 0.22).' },
        audio_mix_mode: { type: 'string', enum: ['mix_with_native', 'replace_native'], description: 'How to combine master BGM/cues with shot audio (default: "mix_with_native").' },
        audio_cues: {
          type: 'array',
          description: 'Optional timeline-aligned audio cues across the full assembled video.',
          items: {
            type: 'object',
            properties: {
              asset_id: { type: 'string' },
              path: { type: 'string' },
              role: { type: 'string', enum: ['dialogue', 'sfx', 'bgm'] },
              start_sec: { type: 'number' },
              volume: { type: 'number' }
            }
          }
        },
        reencode: { type: 'boolean', description: 'Force H.264/AAC re-encode during merge (default: false).' },
        crf: { type: 'number', description: 'Final MP4 CRF quality (default: 18).' }
      }
    },
    async handler(args = {}) {
      const project = loadProject({ createIfMissing: false });
      const shotPaths = (project.shots || [])
        .map((s) => s.output_path)
        .filter((p) => {
          if (!p) return false;
          try { resolvePath(p, { mustExist: true }); return true; } catch { return false; }
        });
      if (!shotPaths.length) {
        throw new PolicyError('No generated shot videos found to assemble. Run `video_agent__generate_shots` first.');
      }

      const outRel = str(args.path).trim() || `${STUDIO_DIR}/final/${slugify(project.title, 'video')}-final.mp4`;
      const merged = await mergeVideoFiles({
        videos: shotPaths,
        path: outRel,
        reencode: args.reencode === true,
        crf: args.crf
      });

      const masterTracks = [];
      const bgmAsset = args.bgm_asset_id ? project.audio_assets?.[slugify(args.bgm_asset_id)] : null;
      const bgmPath = str(args.bgm_path || bgmAsset?.path).trim();
      if (bgmPath) {
        const bgmAbs = resolvePath(bgmPath, { mustExist: true });
        masterTracks.push({
          abs: bgmAbs,
          role: 'bgm',
          start_sec: 0,
          volume: args.bgm_volume != null ? Number(args.bgm_volume) : 0.22
        });
      }
      if (Array.isArray(args.audio_cues)) {
        for (const cue of args.audio_cues) {
          const a = cue.asset_id ? project.audio_assets?.[slugify(cue.asset_id)] : null;
          const p = str(cue.path || a?.path).trim();
          if (!p) continue;
          const abs = resolvePath(p, { mustExist: true });
          masterTracks.push({
            abs,
            role: cue.role || a?.role || 'sfx',
            start_sec: Number(cue.start_sec) || 0,
            volume: cue.volume != null ? Number(cue.volume) : undefined
          });
        }
      }

      let audioMaster = { mixed: false, mode: 'native_only', tracks: 0 };
      if (masterTracks.length) {
        const info = await probeVideoStream(merged.abs);
        audioMaster = await mixAudioIntoVideo({
          videoAbs: merged.abs,
          outAbs: merged.abs,
          audioTracks: masterTracks,
          audioMixMode: args.audio_mix_mode || 'mix_with_native',
          durationSec: info?.duration || shotPaths.length * (project.config.shot_seconds || 8)
        });
      }

      project.final_video = merged.rel;
      saveProject(project);
      writeStoryboardMarkdown(project);

      return JSON.stringify({
        final_video: merged.rel,
        shots_merged: merged.count,
        merge_method: merged.method,
        audio_master: audioMaster,
        bytes: fs.statSync(merged.abs).size
      }, null, 2);
    }
  }
];

/** Resolve project `audio_refs` (asset IDs or paths) + explicit `reference_audios` separately from images. */
function resolveLongVideoAudioRefs(project, { audio_refs, reference_audios } = {}) {
  const out = [];
  const seen = new Set();
  const pushAudio = (rawPath) => {
    const p = str(rawPath).trim();
    if (!p) return;
    let rel = p;
    try {
      rel = toRel(resolvePath(p, { mustExist: true }));
    } catch {
      throw new PolicyError(`Reference audio file not found: "${p}".`);
    }
    const key = rel.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push(rel);
  };

  if (Array.isArray(audio_refs)) {
    for (const ref of audio_refs) {
      const id = slugify(typeof ref === 'string' ? ref : (ref?.asset_id || ref?.id || ''));
      const asset = id ? project.audio_assets?.[id] : null;
      const p = asset?.path || (typeof ref === 'object' ? ref?.path : ref);
      if (p) pushAudio(p);
    }
  }
  const extraAuds = Array.isArray(reference_audios)
    ? reference_audios
    : (reference_audios ? [reference_audios] : []);
  for (const r of extraAuds) {
    const p = typeof r === 'string' ? r : (r?.path || (r?.asset_id ? project.audio_assets?.[slugify(r.asset_id)]?.path : ''));
    if (p) pushAudio(p);
  }
  return out;
}

/** Resolve project character/object/location sheets + explicit `reference_images` (up to 9). */
function resolveLongVideoImageRefs(project, spec = {}) {
  const { refImages, refDescriptions } = resolveShotImageAttachments(project, spec);
  // resolveShotImageAttachments caps at 8; allow a 9th explicit reference image for long video.
  const seen = new Set(refImages.map((p) => p.toLowerCase()));
  if (Array.isArray(spec.reference_images)) {
    for (const r of spec.reference_images) {
      const p = str(r).trim();
      if (!p || refImages.length >= LONG_VIDEO_LIMITS.MAX_REF_IMAGES) continue;
      try {
        const rel = toRel(resolvePath(p, { mustExist: true }));
        if (!seen.has(rel.toLowerCase())) {
          seen.add(rel.toLowerCase());
          refImages.push(rel);
          refDescriptions.push({ type: 'explicit', label: path.basename(rel) });
        }
      } catch {
        throw new PolicyError(`Reference image file not found: "${p}".`);
      }
    }
  }
  return { refImages, refDescriptions };
}

function buildAgentLongSegment(project, args, { existing = null, sharedConfig, sharedRefDescriptions = [] } = {}) {
  if (Array.isArray(args.segments)) {
    throw new PolicyError(
      'add_long_video_segment accepts ONE segment per call (do not pass a "segments" array). ' +
      'Use init_long_video -> add_long_video_segment (one per segment) -> process_long_video.'
    );
  }
  const prev = existing && typeof existing === 'object' ? { ...existing } : {};
  const defaultSec = Math.min(LONG_VIDEO_LIMITS.MAX_SEG_SECONDS, Math.max(LONG_VIDEO_LIMITS.MIN_SEG_SECONDS, Number(project.config.shot_seconds) || 8));
  const mergedRaw = {
    title: args.title !== undefined ? cleanOptionalString(args.title) : prev.title,
    seconds: args.seconds !== undefined ? args.seconds : (args.duration !== undefined ? args.duration : (prev.seconds ?? defaultSec)),
    negative_prompt: args.negative_prompt !== undefined ? cleanOptionalString(args.negative_prompt) : prev.negative_prompt,
    seed: args.seed !== undefined ? args.seed : prev.seed,
    cut_transition: args.cut_transition !== undefined ? args.cut_transition : prev.cut_transition,
    first_frame: args.first_frame !== undefined ? cleanOptionalString(args.first_frame) : prev.first_frame,
    last_frame: args.last_frame !== undefined ? cleanOptionalString(args.last_frame) : prev.last_frame,
    character_refs: args.character_refs !== undefined ? args.character_refs : (prev.character_refs || []),
    object_refs: args.object_refs !== undefined ? args.object_refs : (prev.object_refs || []),
    location_ref: args.location_ref !== undefined ? args.location_ref : (prev.location_ref || null),
    audio_refs: args.audio_refs !== undefined ? args.audio_refs : (prev.audio_refs || []),
    raw_reference_images: args.reference_images !== undefined
      ? (Array.isArray(args.reference_images) ? args.reference_images.map(cleanOptionalString).filter(Boolean) : [cleanOptionalString(args.reference_images)].filter(Boolean))
      : (prev.raw_reference_images || []),
    raw_reference_audios: args.reference_audios !== undefined
      ? (Array.isArray(args.reference_audios) ? args.reference_audios.map(cleanOptionalString).filter(Boolean) : [cleanOptionalString(args.reference_audios)].filter(Boolean))
      : (prev.raw_reference_audios || []),
    dialogue: args.dialogue !== undefined ? args.dialogue : (prev.dialogue || null),
    allow_over_budget: args.allow_over_budget === true,
    sub_shots: args.sub_shots !== undefined ? args.sub_shots : (prev.sub_shots || []),
    visual_style: args.visual_style !== undefined ? cleanOptionalString(args.visual_style) : (prev.visual_style || ''),
    summary: args.summary !== undefined ? cleanOptionalString(args.summary) : (prev.summary || ''),
    action_description: args.action_description !== undefined ? cleanOptionalString(args.action_description) : (prev.action_description || ''),
    camera_motion: args.camera_motion !== undefined ? cleanOptionalString(args.camera_motion) : (prev.camera_motion || ''),
    soundscape: args.soundscape !== undefined ? cleanOptionalString(args.soundscape) : (prev.soundscape || ''),
    music_prompt: args.music_prompt !== undefined ? cleanOptionalString(args.music_prompt) : (prev.music_prompt || ''),
    prompt: args.prompt !== undefined ? cleanOptionalString(args.prompt) : (prev.raw_prompt || '')
  };

  const { refImages: segImgs, refDescriptions: segRefDescs } = resolveLongVideoImageRefs(project, {
    character_refs: mergedRaw.character_refs,
    object_refs: mergedRaw.object_refs,
    location_ref: mergedRaw.location_ref,
    reference_images: mergedRaw.raw_reference_images
  });
  const segAuds = resolveLongVideoAudioRefs(project, {
    audio_refs: mergedRaw.audio_refs,
    reference_audios: mergedRaw.raw_reference_audios
  });

  const seconds = Number(mergedRaw.seconds) || defaultSec;
  const wps = project.config.words_per_second || 5;
  const minWps = project.config.min_words_per_second || 3;
  const pacing = analyzeDialoguePacing(mergedRaw.dialogue, seconds, wps, minWps);
  if (!pacing.within_budget && !mergedRaw.allow_over_budget) {
    throw new PolicyError(
      `Segment dialogue exceeds ${wps} words/sec budget for ${seconds}s: ` +
      `${pacing.word_count} words > ${pacing.max_words} max words (~${pacing.estimated_dialogue_sec}s).`
    );
  }

  const allRefDescs = [...sharedRefDescriptions, ...segRefDescs];
  const hasStructuredFields = !!(
    str(mergedRaw.prompt).trim() ||
    str(mergedRaw.action_description).trim() ||
    str(mergedRaw.summary).trim() ||
    (Array.isArray(mergedRaw.sub_shots) && mergedRaw.sub_shots.length) ||
    mergedRaw.dialogue
  );
  if (!hasStructuredFields) {
    throw new PolicyError('Provide either a Ref2VA "prompt" or structured shot fields ("action_description", "summary", "sub_shots", or "dialogue").');
  }

  const compiledPrompt = buildShotRef2VaPrompt(
    mergedRaw,
    allRefDescs,
    {
      hasFirstFrame: !!str(mergedRaw.first_frame).trim(),
      hasLastFrame: !!str(mergedRaw.last_frame).trim(),
      hasPose: false,
      visualStyle: project.style
    }
  );

  const normalized = normalizeLongVideoSegment({
    title: mergedRaw.title,
    prompt: compiledPrompt,
    negative_prompt: mergedRaw.negative_prompt,
    seconds,
    seed: mergedRaw.seed,
    cut_transition: mergedRaw.cut_transition,
    first_frame: mergedRaw.first_frame,
    last_frame: mergedRaw.last_frame,
    reference_images: segImgs,
    reference_audios: segAuds
  }, {
    sharedConfig,
    defaultSeconds: defaultSec,
    formatMiniMaxH3Prompt
  });

  return {
    ...normalized,
    character_refs: mergedRaw.character_refs,
    object_refs: mergedRaw.object_refs,
    location_ref: mergedRaw.location_ref,
    audio_refs: mergedRaw.audio_refs,
    raw_reference_images: mergedRaw.raw_reference_images,
    raw_reference_audios: mergedRaw.raw_reference_audios,
    dialogue: mergedRaw.dialogue,
    dialogue_pacing: {
      word_count: pacing.word_count,
      max_words: pacing.max_words,
      actual_words_per_second: pacing.actual_words_per_second,
      pacing_status: pacing.pacing_status
    },
    sub_shots: mergedRaw.sub_shots,
    visual_style: mergedRaw.visual_style,
    summary: mergedRaw.summary,
    action_description: mergedRaw.action_description,
    camera_motion: mergedRaw.camera_motion,
    soundscape: mergedRaw.soundscape,
    music_prompt: mergedRaw.music_prompt,
    raw_prompt: str(mergedRaw.prompt).trim()
  };
}

const AGENT_LONG_SHARED_PROPS = {
  title: { type: ['string', 'null'], description: 'Optional long-video title (defaults to project title; "" or null for none).' },
  size: { type: 'string', description: 'Resolution WIDTHxHEIGHT (defaults to project video_size, e.g. "416x768").' },
  variant: { type: 'string', enum: ['original', 's3'], description: 'MiniMax H3 manifest variant (default from project: "original").' },
  steps: { type: ['number', 'null'], description: 'Denoising steps (defaults to project steps = 35).' },
  cfg_scale: { type: 'number', description: 'CFG scale 1.0..20.0 (defaults to project cfg_scale = 1).' },
  seed: { type: ['number', 'null'], description: 'Base non-negative integer RNG seed.' },
  negative_prompt: { type: ['string', 'null'], description: 'Shared default negative prompt ("" or null for none).' },
  audio_continuation: { type: 'boolean', description: 'Continuous audio across segments (optional; ON / true by default).' },
  overlap_frames: { type: 'number', enum: [0, 17, 34], description: 'Cross-segment overlap frames: 0, 17 (default), or 34.' },
  ace_music: LONG_VIDEO_ACE_MUSIC_SCHEMA,
  driving_audio: { type: ['string', 'null'], description: 'Optional external driving audio file for lip-sync ("" or null for none; mutually exclusive with ace_music.enabled=true).' },
  driving_audio_asset_id: { type: ['string', 'null'], description: 'Optional project audio asset ID from create_audio_asset to use as driving_audio ("" or null for none).' },
  first_frame: { type: ['string', 'null'], description: 'Optional shared opening keyframe image path for segment 1 ("" or null for none).' },
  last_frame: { type: ['string', 'null'], description: 'Optional shared closing keyframe image path for the final segment ("" or null for none).' },
  character_refs: { type: 'array', description: 'Shared project character sheets applied to all segments ([] for none).' },
  object_refs: { type: 'array', description: 'Shared project object sheets applied to all segments ([] for none).' },
  location_ref: { description: 'Shared project location sheet applied to all segments (null for none).' },
  reference_images: { type: 'array', items: { type: 'string' }, description: 'Additional shared reference image paths (separate from reference_audios; combined <= 9; [] for none).' },
  audio_refs: { type: 'array', description: 'Shared project audio asset IDs applied to all segments (separate from reference_images; combined <= 3; [] for none).' },
  reference_audios: { type: 'array', items: { type: 'string' }, description: 'Additional shared reference audio file paths (separate from reference_images; combined <= 3; [] for none).' },
  enable_teacache: { type: 'boolean', description: 'Enable TeaCache block skipping (default: true).' },
  ref_token_upscale: { type: 'boolean', description: 'Preserve high-res reference latents (default: false).' },
  dense_attention: { type: 'boolean', description: 'Force dense attention every step (default: false).' },
  vae_fp32: { type: 'boolean', description: 'Force slow FP32 3D VAE Decoder (default: false; BF16 WMMA is default).' },
  turbo: { type: 'boolean', description: 'Optional fast Turbo mode (default: false): attaches Turbo LoRA with steps=8 and cfg_scale=1.0.' },
  pin_driven_audio_clean: { type: 'boolean' },
  loras: { type: 'array' },
  path: { type: ['string', 'null'], description: 'Optional output MP4 path ("" or null for default studio/final/<project>-long.mp4).' }
};

const AGENT_LONG_SEGMENT_PROPS = {
  title: { type: ['string', 'null'], description: 'Short title for this segment ("" or null for none).' },
  seconds: { type: 'number', description: 'Segment duration in seconds: 5..14.375 (default: project shot_seconds = 8; or 1 for dev). Total across all segments <= 600s (10 min).' },
  prompt: { type: ['string', 'null'], description: 'Optional explicit Ref2VA 6-section prompt ("" or null to compile automatically from refs + action/dialogue fields).' },
  negative_prompt: { type: ['string', 'null'], description: 'Optional per-segment negative prompt overriding shared negative_prompt ("" or null for none).' },
  seed: { type: ['number', 'null'], description: 'Optional per-segment RNG seed (or null).' },
  cut_transition: { type: 'boolean', description: 'Hard scene cut at start of this segment instead of visual continuation (default false).' },
  first_frame: { type: ['string', 'null'], description: 'Optional segment opening keyframe image path ("" or null for none).' },
  last_frame: { type: ['string', 'null'], description: 'Optional segment closing keyframe image path ("" or null for none).' },
  character_refs: { type: 'array', description: 'Additional per-segment character sheet refs from studio/project.json ([] for none).' },
  object_refs: { type: 'array', description: 'Additional per-segment object sheet refs from studio/project.json ([] for none).' },
  location_ref: { description: 'Additional per-segment location sheet ref from studio/project.json (null for none).' },
  reference_images: { type: 'array', items: { type: 'string' }, description: 'Additional per-segment reference image paths (separate from reference_audios; combined <= 9; [] for none).' },
  audio_refs: { type: 'array', description: 'Additional per-segment audio asset IDs from studio/project.json (separate from reference_images; combined <= 3; [] for none).' },
  reference_audios: { type: 'array', items: { type: 'string' }, description: 'Additional per-segment reference audio file paths (separate from reference_images; combined <= 3; [] for none).' },
  dialogue: { oneOf: [{ type: 'string' }, { type: 'array' }, { type: 'null' }], description: 'Optional spoken dialogue (validated at 3-5 words/sec; "" or [] for silent).' },
  allow_over_budget: { type: 'boolean' },
  sub_shots: { type: 'array', items: { type: 'object' } },
  visual_style: { type: ['string', 'null'] },
  summary: { type: ['string', 'null'] },
  action_description: { type: ['string', 'null'] },
  camera_motion: { type: ['string', 'null'] },
  soundscape: { type: ['string', 'null'] },
  music_prompt: { type: ['string', 'null'] }
};

videoAgentTools.push(
  {
    name: 'init_long_video',
    destructive: true,
    description:
      'Step 1 of the split Video Agent long-video workflow (up to 10 minutes / 600s / 120 segments via MiniMax H3 `/v1/long-videos`). ' +
      'Initializes `project.long_video` inheriting project defaults (`video_size`, `variant`, `steps`, `cfg_scale`, `enable_teacache`), ' +
      'with `audio_continuation` ON by default, optional `ace_music` (ACE-Music V1 + lip-sync) OFF by default, and separate shared image/audio references. ' +
      'Follow with `add_long_video_segment` (once per segment), optionally `view_long_video` / `edit_long_video` / `delete_long_video`, and finally `process_long_video`. ' +
      'ALL parameters (including defaults) must be explicitly supplied on every call; omitting any parameter returns an error listing accepted values and defaults.',
    inputSchema: {
      type: 'object',
      properties: {
        ...AGENT_LONG_SHARED_PROPS,
        keep_segments: { type: 'boolean', description: 'Keep existing long-video segments when re-initializing (default: false).' }
      },
      required: requiredParamNames(VIDEO_AGENT_INIT_LONG_VIDEO_PARAM_SPECS)
    },
    async handler(args = {}) {
      if (args?.s3_corrector === true) {
        throw new PolicyError('"s3_corrector" is not supported for long video generation.');
      }
      assertRequiredVideoParams('init_long_video', args, VIDEO_AGENT_INIT_LONG_VIDEO_PARAM_SPECS);
      const project = loadProject({ createIfMissing: true });
      const keepSegments = args.keep_segments === true;
      const existingLv = keepSegments ? project.long_video : null;

      let drivingAudio = cleanOptionalString(args.driving_audio);
      const drivingAudioAssetId = cleanOptionalString(args.driving_audio_asset_id);
      if (drivingAudioAssetId) {
        const asset = project.audio_assets?.[slugify(drivingAudioAssetId)];
        if (!asset?.path) throw new PolicyError(`Audio asset "${drivingAudioAssetId}" not found in studio/project.json.`);
        drivingAudio = asset.path;
      }

      const { refImages: sharedImgs, refDescriptions: sharedRefDescriptions } = resolveLongVideoImageRefs(project, {
        character_refs: args.character_refs,
        object_refs: args.object_refs,
        location_ref: args.location_ref,
        reference_images: args.reference_images
      });
      const sharedAuds = resolveLongVideoAudioRefs(project, {
        audio_refs: args.audio_refs,
        reference_audios: args.reference_audios
      });

      const baseSeedCfg = existingLv?.config || {
        title: project.title,
        size: project.config.video_size || '416x768',
        variant: project.config.variant || 'original',
        steps: project.config.steps ?? 35,
        cfg_scale: project.config.cfg_scale ?? 1,
        enable_teacache: project.config.enable_teacache !== false,
        audio_continuation: true,
        overlap_frames: 17,
        ace_music: { enabled: false }
      };

      const cfg = normalizeLongVideoConfig({
        ...args,
        ...(drivingAudio !== undefined ? { driving_audio: drivingAudio } : {}),
        ...(sharedImgs.length || args.reference_images !== undefined || args.character_refs !== undefined || args.object_refs !== undefined || args.location_ref !== undefined
          ? { reference_images: sharedImgs }
          : {}),
        ...(sharedAuds.length || args.reference_audios !== undefined || args.audio_refs !== undefined
          ? { reference_audios: sharedAuds }
          : {})
      }, {
        existing: baseSeedCfg,
        defaultSize: project.config.video_size || '416x768',
        resolveVideoLoras
      });

      const segments = keepSegments && Array.isArray(existingLv?.segments) ? existingLv.segments : [];
      const totals = validateLongVideoPlanTotals(cfg, segments);

      project.long_video = {
        initialized: true,
        status: 'draft',
        config: cfg,
        shared_ref_descriptions: sharedRefDescriptions,
        segments,
        output_path: existingLv?.output_path || null,
        error: null,
        updated_at: new Date().toISOString()
      };
      saveProject(project);
      writeStoryboardMarkdown(project);

      return JSON.stringify({
        status: 'draft',
        config: cfg,
        ...totals,
        max_seconds: LONG_VIDEO_LIMITS.MAX_TOTAL_SECONDS,
        max_segments: LONG_VIDEO_LIMITS.MAX_SEGMENTS
      }, null, 2);
    }
  },
  {
    name: 'add_long_video_segment',
    destructive: true,
    description:
      'Step 2 of the split Video Agent long-video workflow: add ONE segment to `project.long_video` (call once per segment; do not pass a segments array). ' +
      'Resolves `character_refs`, `object_refs`, `location_ref` + `reference_images` separately from `audio_refs` + `reference_audios`, validates dialogue pacing (3-5 words/sec), ' +
      'compiles the Ref2VA 6-section prompt, and enforces the 10-minute (600s / 14,400 frames) limit. Pass optional 1-based `index` to insert. ' +
      'ALL parameters (including defaults) must be explicitly supplied on every call; omitting any parameter returns an error listing accepted values and defaults.',
    inputSchema: {
      type: 'object',
      properties: {
        index: { type: ['number', 'null'], description: 'Optional 1-based position to insert at (pass null to append).' },
        ...AGENT_LONG_SEGMENT_PROPS
      },
      required: requiredParamNames(VIDEO_AGENT_ADD_LONG_VIDEO_SEGMENT_PARAM_SPECS)
    },
    async handler(args = {}) {
      if (Array.isArray(args?.segments)) {
        throw new PolicyError(
          'add_long_video_segment accepts ONE segment per call (do not pass a "segments" array). ' +
          'Use init_long_video -> add_long_video_segment (one per segment) -> process_long_video.'
        );
      }
      assertRequiredVideoParams('add_long_video_segment', args, VIDEO_AGENT_ADD_LONG_VIDEO_SEGMENT_PARAM_SPECS);
      const project = loadProject({ createIfMissing: false });
      if (!project.long_video) {
        throw new PolicyError('No long-video plan initialized. Call `video_agent__init_long_video` first.');
      }
      const lv = project.long_video;
      const seg = buildAgentLongSegment(project, args, {
        sharedConfig: lv.config,
        sharedRefDescriptions: lv.shared_ref_descriptions || []
      });

      const list = Array.isArray(lv.segments) ? [...lv.segments] : [];
      let insertAt = list.length + 1;
      if (args.index !== undefined && args.index !== null && args.index !== '') {
        const rawIdx = Number(args.index);
        if (!Number.isInteger(rawIdx) || rawIdx < 1 || rawIdx > list.length + 1) {
          throw new PolicyError(`"index" must be an integer between 1 and ${list.length + 1}.`);
        }
        insertAt = rawIdx;
      }
      list.splice(insertAt - 1, 0, seg);
      const totals = validateLongVideoPlanTotals(lv.config, list);

      lv.segments = list;
      lv.status = 'draft';
      lv.error = null;
      lv.updated_at = new Date().toISOString();
      saveProject(project);
      writeStoryboardMarkdown(project);

      return JSON.stringify({
        added_index: insertAt,
        segment: {
          index: insertAt,
          title: seg.title,
          seconds: seg.seconds,
          cut_transition: seg.cut_transition,
          reference_images: seg.reference_images,
          reference_audios: seg.reference_audios,
          negative_prompt: seg.negative_prompt || '',
          dialogue_pacing: seg.dialogue_pacing,
          prompt: seg.prompt
        },
        ...totals
      }, null, 2);
    }
  },
  {
    name: 'insert_long_video_segment',
    destructive: true,
    description:
      'Insert ONE segment at a specific 1-based `index` (`1..segment_count+1`) in `project.long_video`, shifting subsequent segments down and renumbering them #1..#N. ' +
      'Resolves `character_refs`, `object_refs`, `location_ref` + `reference_images` separately from `audio_refs` + `reference_audios`, validates dialogue pacing (3-5 words/sec), ' +
      'compiles the Ref2VA 6-section prompt, and enforces the 10-minute (600s / 14,400 frames) limit. ' +
      'ALL parameters (including defaults) must be explicitly supplied on every call; omitting any parameter returns an error listing accepted values and defaults.',
    inputSchema: {
      type: 'object',
      properties: {
        index: { type: 'number', description: 'Required 1-based position to insert at (1 = beginning, up to segment_count + 1).' },
        ...AGENT_LONG_SEGMENT_PROPS
      },
      required: requiredParamNames(VIDEO_AGENT_INSERT_LONG_VIDEO_SEGMENT_PARAM_SPECS)
    },
    async handler(args = {}) {
      if (Array.isArray(args?.segments)) {
        throw new PolicyError(
          'insert_long_video_segment accepts ONE segment per call (do not pass a "segments" array).'
        );
      }
      assertRequiredVideoParams('insert_long_video_segment', args, VIDEO_AGENT_INSERT_LONG_VIDEO_SEGMENT_PARAM_SPECS);
      const project = loadProject({ createIfMissing: false });
      if (!project.long_video) {
        throw new PolicyError('No long-video plan initialized. Call `video_agent__init_long_video` first.');
      }
      const lv = project.long_video;
      const list = Array.isArray(lv.segments) ? [...lv.segments] : [];
      const rawIdx = Number(args.index);
      if (!Number.isInteger(rawIdx) || rawIdx < 1 || rawIdx > list.length + 1) {
        throw new PolicyError(`"index" must be an integer between 1 and ${list.length + 1}.`);
      }
      const seg = buildAgentLongSegment(project, args, {
        sharedConfig: lv.config,
        sharedRefDescriptions: lv.shared_ref_descriptions || []
      });
      list.splice(rawIdx - 1, 0, seg);
      const totals = validateLongVideoPlanTotals(lv.config, list);

      lv.segments = list;
      lv.status = 'draft';
      lv.error = null;
      lv.updated_at = new Date().toISOString();
      saveProject(project);
      writeStoryboardMarkdown(project);

      return JSON.stringify({
        inserted_index: rawIdx,
        segment: {
          index: rawIdx,
          title: seg.title,
          seconds: seg.seconds,
          cut_transition: seg.cut_transition,
          reference_images: seg.reference_images,
          reference_audios: seg.reference_audios,
          negative_prompt: seg.negative_prompt || '',
          dialogue_pacing: seg.dialogue_pacing,
          prompt: seg.prompt
        },
        ...totals
      }, null, 2);
    }
  },
  {
    name: 'remove_long_video_segment',
    destructive: true,
    description:
      'Remove ONE segment by 1-based `index` from `project.long_video`, renumbering remaining segments #1..#N.',
    inputSchema: {
      type: 'object',
      properties: {
        index: { type: 'number', description: 'Required 1-based segment index to remove (1..segment_count).' }
      },
      required: ['index']
    },
    async handler(args = {}) {
      const project = loadProject({ createIfMissing: false });
      const lv = project.long_video;
      if (!lv) {
        throw new PolicyError('No long-video plan initialized in this project.');
      }
      const segs = Array.isArray(lv.segments) ? lv.segments : [];
      const idx = Number(args?.index);
      if (!Number.isInteger(idx) || idx < 1 || idx > segs.length) {
        throw new PolicyError(`Provide a valid 1-based segment "index" to remove (1..${segs.length}).`);
      }
      segs.splice(idx - 1, 1);
      lv.segments = segs;
      lv.status = 'draft';
      lv.error = null;
      lv.updated_at = new Date().toISOString();
      saveProject(project);
      writeStoryboardMarkdown(project);
      const totalSeconds = Number(segs.reduce((a, s) => a + (Number(s.seconds) || 8), 0).toFixed(2));
      return JSON.stringify({
        removed: true,
        removed_index: idx,
        remaining_segments: segs.length,
        total_seconds: totalSeconds
      }, null, 2);
    }
  },
  {
    name: 'clear_long_video',
    destructive: true,
    description:
      'Clear `project.long_video` in studio/project.json. By default (`segments_only: false`), deletes the entire long-video plan and all segments; pass `segments_only: true` to clear only the segments while keeping shared settings.',
    inputSchema: {
      type: 'object',
      properties: {
        segments_only: {
          type: 'boolean',
          description: 'If true, clear only the segments while keeping shared settings. Default false clears the entire long-video plan.'
        }
      }
    },
    async handler(args = {}) {
      const project = loadProject({ createIfMissing: false });
      const lv = project.long_video;
      if (!lv) {
        return JSON.stringify({ cleared: true, already_empty: true, removed_segments: 0 }, null, 2);
      }
      const count = (lv.segments || []).length;
      if (args?.segments_only === true) {
        lv.segments = [];
        lv.status = 'draft';
        lv.error = null;
        lv.updated_at = new Date().toISOString();
        saveProject(project);
        writeStoryboardMarkdown(project);
        return JSON.stringify({ cleared: true, scope: 'segments_only', removed_segments: count }, null, 2);
      }
      project.long_video = null;
      saveProject(project);
      writeStoryboardMarkdown(project);
      return JSON.stringify({ cleared: true, scope: 'all', removed_segments: count }, null, 2);
    }
  },
  {
    name: 'add_long_video_to_batch',
    destructive: true,
    description:
      'Snapshot `project.long_video` into this chat\'s isolated video batch queue (`minimax_video__process_video_batch`) as one queued item (appended at the end, or inserted at 1-based `index`). ' +
      'Allows queuing multiple long videos and/or mixing clips and long videos in a single batch run. Set `clear_plan: true` to clear `project.long_video` immediately after queuing.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: ['string', 'null'], description: 'Optional batch item label (e.g. "act_1").' },
        index: { type: ['number', 'null'], description: 'Optional 1-based position in the video batch queue (omit or null to append).' },
        path: { type: ['string', 'null'], description: 'Optional output MP4 path override for this batch item.' },
        first_frame: { oneOf: [{ type: 'string' }, { type: 'number' }, { type: 'null' }], description: 'Optional opening keyframe override (image path, video path, or earlier batch index like 1 / "$PREV_LAST_FRAME").' },
        first_frame_from_last_video: { type: 'boolean', description: 'Set segment 1\'s opening frame from the previous batch item\'s last frame.' },
        last_frame: { oneOf: [{ type: 'string' }, { type: 'number' }, { type: 'null' }], description: 'Optional closing keyframe override.' },
        last_frame_from_last_video: { type: 'boolean', description: 'Set final segment\'s closing frame from the previous video\'s last frame.' },
        restore_last_frame: { type: 'boolean', description: 'Color-correct and deblock extracted last frames (default true).' },
        clear_plan: { type: 'boolean', description: 'If true, clear `project.long_video` after queuing into the video batch (default false).' }
      }
    },
    async handler(args = {}) {
      const project = loadProject({ createIfMissing: false });
      const lv = project.long_video;
      if (!lv) {
        throw new PolicyError('No long-video plan initialized. Call `video_agent__init_long_video` and `video_agent__add_long_video_segment` first.');
      }
      const segments = Array.isArray(lv.segments) ? lv.segments : [];
      const defaultPath = cleanOptionalString(args.path) || cleanOptionalString(lv.config?.path) || `${STUDIO_DIR}/final/${slugify(project.title, 'video')}-long-${stamp()}.mp4`;
      const res = await enqueueLongVideoIntoBatch({
        config: lv.config || {},
        segments,
        id: args.id,
        index: args.index,
        path: defaultPath,
        first_frame: args.first_frame,
        first_frame_from_last_video: args.first_frame_from_last_video === true,
        last_frame: args.last_frame,
        last_frame_from_last_video: args.last_frame_from_last_video === true,
        restore_last_frame: args.restore_last_frame !== false
      });
      if (args.clear_plan === true) {
        project.long_video = null;
        saveProject(project);
        writeStoryboardMarkdown(project);
      }
      return JSON.stringify({
        queued: true,
        inserted: res.inserted,
        batch_index: res.seqIndex,
        batch_total: res.rows.length,
        cleared_plan: args.clear_plan === true,
        ...res.totals,
        note: 'Inspect with minimax_video__view_video_batch and run with minimax_video__process_video_batch.'
      }, null, 2);
    }
  },
  {
    name: 'view_long_video',
    readOnly: true,
    description:
      'View the Video Agent long-video plan (`project.long_video`): shared settings (`audio_continuation`, `ace_music`, refs) and every segment (#1..#N) with full compiled prompts, negative prompts, and separate image/audio references.',
    inputSchema: {
      type: 'object',
      properties: {
        index: { type: 'number', description: 'Optional 1-based segment index to view only that segment.' }
      }
    },
    async handler(args = {}) {
      const project = loadProject({ createIfMissing: false });
      const lv = project.long_video;
      if (!lv) {
        return JSON.stringify({
          initialized: false,
          message: 'No long-video plan initialized yet. Call `video_agent__init_long_video` first.'
        }, null, 2);
      }
      const segs = Array.isArray(lv.segments) ? lv.segments : [];
      if (args.index !== undefined && args.index !== null && args.index !== '') {
        const idx = Number(args.index);
        if (!Number.isInteger(idx) || idx < 1 || idx > segs.length) {
          throw new PolicyError(`No long-video segment found at index #${args.index}.`);
        }
        return JSON.stringify({ index: idx, ...segs[idx - 1] }, null, 2);
      }
      const totalSeconds = Number(segs.reduce((a, s) => a + (Number(s.seconds) || 8), 0).toFixed(2));
      const estimatedFrames = segs.reduce((a, s) => a + estimateLongSegmentFrames(s.seconds), 0);
      return JSON.stringify({
        initialized: true,
        status: lv.status,
        output_path: lv.output_path || null,
        error: lv.error || null,
        config: lv.config,
        segment_count: segs.length,
        total_seconds: totalSeconds,
        estimated_frames: estimatedFrames,
        max_seconds: LONG_VIDEO_LIMITS.MAX_TOTAL_SECONDS,
        max_segments: LONG_VIDEO_LIMITS.MAX_SEGMENTS,
        segments: segs.map((s, i) => ({
          index: i + 1,
          title: s.title,
          seconds: s.seconds,
          cut_transition: !!s.cut_transition,
          seed: s.seed ?? null,
          negative_prompt: s.negative_prompt || '',
          first_frame: s.first_frame || '',
          last_frame: s.last_frame || '',
          reference_images: s.reference_images || [],
          reference_audios: s.reference_audios || [],
          dialogue_pacing: s.dialogue_pacing || null,
          prompt: s.prompt
        }))
      }, null, 2);
    }
  },
  {
    name: 'edit_long_video',
    destructive: true,
    description:
      'Edit `project.long_video`: omit `index` to edit shared long-video settings (`audio_continuation`, `overlap_frames`, `ace_music`, `driving_audio`, shared refs, resolution, steps, etc.), ' +
      'OR pass 1-based `index` to edit a specific segment (prompt/action/dialogue, `negative_prompt`, `seconds`, refs, keyframes, `cut_transition`, or `move_to` to reorder).',
    inputSchema: {
      type: 'object',
      properties: {
        index: { type: 'number', description: 'Optional 1-based segment index to edit. Omit to edit shared long-video settings.' },
        move_to: { type: 'number', description: 'Optional new 1-based position when editing a segment.' },
        ...AGENT_LONG_SHARED_PROPS,
        ...AGENT_LONG_SEGMENT_PROPS
      }
    },
    async handler(args = {}) {
      const project = loadProject({ createIfMissing: false });
      const lv = project.long_video;
      if (!lv) {
        throw new PolicyError('No long-video plan initialized. Call `video_agent__init_long_video` first.');
      }

      if (args.index !== undefined && args.index !== null && args.index !== '') {
        const idx = Number(args.index);
        if (!Number.isInteger(idx) || idx < 1 || idx > lv.segments.length) {
          throw new PolicyError(`No long-video segment found at index #${args.index}.`);
        }
        const updated = buildAgentLongSegment(project, args, {
          existing: lv.segments[idx - 1],
          sharedConfig: lv.config,
          sharedRefDescriptions: lv.shared_ref_descriptions || []
        });
        const list = [...lv.segments];
        list[idx - 1] = updated;
        let finalIndex = idx;
        if (args.move_to !== undefined && args.move_to !== null && args.move_to !== '') {
          const target = Number(args.move_to);
          if (!Number.isInteger(target) || target < 1 || target > list.length) {
            throw new PolicyError(`"move_to" must be an integer between 1 and ${list.length}.`);
          }
          const [moved] = list.splice(idx - 1, 1);
          list.splice(target - 1, 0, moved);
          finalIndex = target;
        }
        const totals = validateLongVideoPlanTotals(lv.config, list);
        lv.segments = list;
        lv.status = 'draft';
        lv.error = null;
        lv.updated_at = new Date().toISOString();
        saveProject(project);
        writeStoryboardMarkdown(project);
        return JSON.stringify({
          edited_index: idx,
          final_index: finalIndex,
          segment: { index: finalIndex, title: updated.title, seconds: updated.seconds, prompt: updated.prompt, negative_prompt: updated.negative_prompt || '' },
          ...totals
        }, null, 2);
      }

      // Edit shared settings
      let drivingAudio = cleanOptionalString(args.driving_audio);
      const drivingAudioAssetId = cleanOptionalString(args.driving_audio_asset_id);
      if (drivingAudioAssetId) {
        const asset = project.audio_assets?.[slugify(drivingAudioAssetId)];
        if (!asset?.path) throw new PolicyError(`Audio asset "${drivingAudioAssetId}" not found in studio/project.json.`);
        drivingAudio = asset.path;
      }
      const touchesImgs = args.character_refs !== undefined || args.object_refs !== undefined || args.location_ref !== undefined || args.reference_images !== undefined;
      const touchesAuds = args.audio_refs !== undefined || args.reference_audios !== undefined;
      let sharedImgs;
      if (touchesImgs) {
        const res = resolveLongVideoImageRefs(project, {
          character_refs: args.character_refs,
          object_refs: args.object_refs,
          location_ref: args.location_ref,
          reference_images: args.reference_images
        });
        sharedImgs = res.refImages;
        lv.shared_ref_descriptions = res.refDescriptions;
      }
      const sharedAuds = touchesAuds
        ? resolveLongVideoAudioRefs(project, { audio_refs: args.audio_refs, reference_audios: args.reference_audios })
        : undefined;

      const updatedCfg = normalizeLongVideoConfig({
        ...args,
        ...(drivingAudio !== undefined ? { driving_audio: drivingAudio } : {}),
        ...(sharedImgs !== undefined ? { reference_images: sharedImgs } : {}),
        ...(sharedAuds !== undefined ? { reference_audios: sharedAuds } : {})
      }, {
        existing: lv.config,
        defaultSize: project.config.video_size || '416x768',
        resolveVideoLoras
      });
      const totals = validateLongVideoPlanTotals(updatedCfg, lv.segments || []);
      lv.config = updatedCfg;
      lv.status = 'draft';
      lv.error = null;
      lv.updated_at = new Date().toISOString();
      saveProject(project);
      writeStoryboardMarkdown(project);
      return JSON.stringify({ updated_shared: true, config: updatedCfg, ...totals }, null, 2);
    }
  },
  {
    name: 'delete_long_video',
    destructive: true,
    description:
      'Delete one segment by 1-based `index` from `project.long_video`, clear all segments (`segments_only: true`), or remove the entire long-video plan (`all: true`).',
    inputSchema: {
      type: 'object',
      properties: {
        index: { type: 'number', description: '1-based segment index to delete.' },
        segments_only: { type: 'boolean', description: 'Clear all segments while preserving shared settings.' },
        all: { type: 'boolean', description: 'Delete the entire long-video plan from studio/project.json.' }
      }
    },
    async handler(args = {}) {
      const project = loadProject({ createIfMissing: false });
      const lv = project.long_video;
      if (!lv) {
        return JSON.stringify({ deleted: false, message: 'No long-video plan exists in this project.' }, null, 2);
      }
      if (args.all === true) {
        const count = (lv.segments || []).length;
        project.long_video = null;
        saveProject(project);
        writeStoryboardMarkdown(project);
        return JSON.stringify({ deleted: true, scope: 'all', removed_segments: count }, null, 2);
      }
      if (args.segments_only === true) {
        const count = (lv.segments || []).length;
        lv.segments = [];
        lv.status = 'draft';
        lv.error = null;
        lv.updated_at = new Date().toISOString();
        saveProject(project);
        writeStoryboardMarkdown(project);
        return JSON.stringify({ deleted: true, scope: 'segments_only', removed_segments: count }, null, 2);
      }
      const idx = Number(args.index);
      if (!Number.isInteger(idx) || idx < 1 || idx > (lv.segments || []).length) {
        throw new PolicyError('Pass a valid 1-based segment "index" to delete, or set segments_only=true / all=true.');
      }
      lv.segments.splice(idx - 1, 1);
      lv.status = 'draft';
      lv.error = null;
      lv.updated_at = new Date().toISOString();
      saveProject(project);
      writeStoryboardMarkdown(project);
      return JSON.stringify({
        deleted: true,
        removed_index: idx,
        remaining_segments: lv.segments.length
      }, null, 2);
    }
  },
  {
    name: 'process_long_video',
    destructive: true,
    description:
      'Step 3 of the split Video Agent long-video workflow: render `project.long_video` via MiniMax H3 `/v1/long-videos` (single-pass batched prompt encoding, resident DiT reuse, continuous audio by default, optional ACE-Music V1 + lip-sync). ' +
      'Saves the stitched MP4 into `studio/final/<project>-long.mp4`, optionally upscales with SeedVR2 (`upscale: true`), updates `studio/project.json`, and restarts the LLM server. ' +
      'ALL parameters (including defaults) must be explicitly supplied on every call; omitting any parameter returns an error listing accepted values and defaults.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: ['string', 'null'], description: 'Optional output MP4 path relative to chat folder ("" or null for default studio/final/<project>-long.mp4).' },
        upscale: { type: 'boolean', description: 'Optional SeedVR2 upscale after long-video generation (default: false).' },
        upscale_model: { type: 'string', enum: ['3b', '7b'] },
        upscale_scale: { type: 'number', enum: [2, 4] }
      },
      required: requiredParamNames(VIDEO_AGENT_PROCESS_LONG_VIDEO_PARAM_SPECS)
    },
    async handler(args = {}) {
      assertRequiredVideoParams('process_long_video', args, VIDEO_AGENT_PROCESS_LONG_VIDEO_PARAM_SPECS);
      const project = loadProject({ createIfMissing: false });
      const lv = project.long_video;
      if (!lv) {
        throw new PolicyError('No long-video plan initialized. Call `video_agent__init_long_video` and `video_agent__add_long_video_segment` first.');
      }
      const segments = Array.isArray(lv.segments) ? lv.segments : [];
      if (!segments.length) {
        throw new PolicyError('Long-video plan has 0 segments. Call `video_agent__add_long_video_segment` first.');
      }
      if (args.upscale === true) assertUpscalerReady();

      const baseRel = cleanOptionalString(args.path) || cleanOptionalString(lv.config?.path) || `${STUDIO_DIR}/final/${slugify(project.title, 'video')}-long.mp4`;
      const outRel = /\.mp4$/i.test(baseRel) ? baseRel : `${baseRel}.mp4`;

      lv.status = 'running';
      lv.error = null;
      saveProject(project);

      try {
        const res = await runLongVideoFromPlan({
          config: lv.config,
          segments,
          outRel,
          toolName: 'video_agent__process_long_video'
        });

        let finalRel = res.rel;
        let finalBytes = res.bytes;
        let upscaledRel = null;
        if (args.upscale === true) {
          const upRes = await upscaleVideo({
            srcAbs: res.abs,
            model: args.upscale_model,
            scale: args.upscale_scale,
            outDir: path.dirname(res.abs)
          });
          upscaledRel = toRel(upRes.abs);
          finalRel = upscaledRel;
          finalBytes = upRes.bytes;
        }

        lv.status = 'done';
        lv.output_path = finalRel;
        lv.error = null;
        lv.updated_at = new Date().toISOString();
        project.final_video = finalRel;
        saveProject(project);
        writeStoryboardMarkdown(project);

        return JSON.stringify({
          final_video: finalRel,
          raw_long_video: res.rel,
          upscaled_video: upscaledRel,
          segment_count: segments.length,
          total_seconds: res.totals.total_seconds,
          audio_continuation: lv.config?.audio_continuation !== false,
          ace_music_enabled: !!lv.config?.ace_music?.enabled,
          bytes: finalBytes,
          message: `Generated long video (${segments.length} segment(s), ~${res.totals.total_seconds}s) with MiniMax H3. The video server was stopped and the LLM server was restarted.`
        }, null, 2);
      } catch (err) {
        lv.status = err?.name === 'AbortError' ? 'draft' : 'failed';
        lv.error = err?.name === 'AbortError' ? null : str(err?.message || err);
        lv.updated_at = new Date().toISOString();
        saveProject(project);
        throw err;
      }
    }
  }
);
