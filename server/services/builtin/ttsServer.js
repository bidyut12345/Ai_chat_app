/**
 * Built-in MCP server: `qwen3_tts` (Qwen3-TTS 12Hz 1.7B speech synthesis).
 *
 * Supports all three Qwen3-TTS variants from QwenLM/Qwen3-TTS via `gufo.exe serve tts`:
 *   - CustomVoice (`speak`): predefined speakers (Vivian, Serena, Ryan, Aiden, ...)
 *     with optional natural-language style/emotion `instruct`.
 *   - VoiceDesign (`design_voice`): create any voice from a natural-language
 *     `voice_description` / `instruct`.
 *   - Base (`clone_voice`): clone a voice from a reference recording (ICL with
 *     transcript or x-vector speaker embedding only) or a named voice in `voices/`.
 *   - Batch (`speak_batch`): synthesize multiple lines in one GPU session per variant.
 *
 * Every synthesis call is one-shot inside `withGpuExclusive(..., { manageLlm: false })`:
 * spawns `gufo.exe serve tts` alongside the running LLM server, waits for `/ready`,
 * calls `POST /v1/audio/speech` via `node:http`, saves the `.wav` file into the chat's
 * working folder, and kills the child.
 */
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { resolvePath, PolicyError } from './policy.js';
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

const execFileAsync = promisify(execFile);
const str = (v) => (typeof v === 'string' ? v : v == null ? '' : String(v));
const IS_WINDOWS = process.platform === 'win32';

const DEFAULT_TTS_SCRIPT = IS_WINDOWS ? 'C:\\AI\\gufo\\run-qwen3-tts.cmd' : '';
const DEFAULT_TTS_MODEL_DIR = process.env.RISRIGPT_TTS_MODEL_DIR ||
  (IS_WINDOWS ? 'C:\\AI\\gufo-tts-models' : '');

export const VARIANT_INFO = {
  CustomVoice: {
    dirName: 'Qwen3-TTS-12Hz-1.7B-CustomVoice',
    modelName: 'qwen3-tts-12hz-1.7b-customvoice'
  },
  VoiceDesign: {
    dirName: 'Qwen3-TTS-12Hz-1.7B-VoiceDesign',
    modelName: 'qwen3-tts-12hz-1.7b-voice-design'
  },
  Base: {
    dirName: 'Qwen3-TTS-12Hz-1.7B-Base',
    modelName: 'qwen3-tts-12hz-1.7b-base'
  }
};

const DEFAULT_SPEAKERS = [
  'serena', 'vivian', 'uncle_fu', 'ryan', 'aiden',
  'ono_anna', 'sohee', 'eric', 'dylan'
];

const DEFAULT_LANGUAGES = [
  'auto', 'english', 'chinese', 'japanese', 'korean',
  'german', 'french', 'russian', 'portuguese', 'spanish', 'italian'
];

/** Resolve gufo.exe and Qwen3-TTS ModelLocation from Settings -> env -> default. */
export function resolveTtsConfig() {
  let gufoExe = process.env.RISRIGPT_TTS_EXE || GUFO_EXE;
  let modelLocation = DEFAULT_TTS_MODEL_DIR;

  const scriptOrDir = (getSetting('tts_model_script') || '').trim() ||
    (process.env.RISRIGPT_TTS_SCRIPT || '').trim() ||
    DEFAULT_TTS_SCRIPT;

  if (!scriptOrDir || !fs.existsSync(scriptOrDir)) {
    return { gufoExe, modelLocation };
  }

  let st;
  try { st = fs.statSync(scriptOrDir); } catch { return { gufoExe, modelLocation }; }
  if (st.isDirectory()) {
    modelLocation = scriptOrDir;
    return { gufoExe, modelLocation };
  }

  const vars = parseScriptVars(scriptOrDir);
  if (vars) {
    if (vars.gufoExe) gufoExe = vars.gufoExe;
    const candidate = vars.modelLocation || vars.modelDir || vars.cliModel ||
      vars.envVars.MODEL_LOCATION || vars.envVars.MODEL_DIR;
    if (candidate) modelLocation = candidate;
  }
  return { gufoExe, modelLocation };
}

/** Locate the model directory for a given variant (CustomVoice | VoiceDesign | Base). */
export function resolveVariantModelDir(modelLocation, variant) {
  const info = VARIANT_INFO[variant];
  if (!info || !modelLocation) return '';
  const candidates = [
    path.join(modelLocation, 'models', info.dirName),
    path.join(modelLocation, info.dirName),
    modelLocation
  ];
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, 'config.json'))) {
      if (dir === modelLocation) {
        // Only treat modelLocation itself as a variant dir if its config matches.
        try {
          const cfg = JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8'));
          const expectedType = variant === 'CustomVoice' ? 'custom_voice'
            : variant === 'VoiceDesign' ? 'voice_design' : 'base';
          if (cfg?.tts_model_type && cfg.tts_model_type !== expectedType) continue;
        } catch { continue; }
      }
      return dir;
    }
  }
  return '';
}

/** Scan `<ModelLocation>/voices/*.wav` for pre-registered Base clone voices. */
export function listRegisteredVoices(modelLocation) {
  if (!modelLocation) return [];
  const voicesDir = path.join(modelLocation, 'voices');
  if (!fs.existsSync(voicesDir)) return [];
  let entries;
  try { entries = fs.readdirSync(voicesDir, { withFileTypes: true }); } catch { return []; }
  const voices = [];
  for (const ent of entries) {
    if (!ent.isFile() || !/\.wav$/i.test(ent.name)) continue;
    const name = ent.name.replace(/\.wav$/i, '');
    const wavPath = path.join(voicesDir, ent.name);
    const txtPath = path.join(voicesDir, `${name}.txt`);
    let text = '';
    if (fs.existsSync(txtPath)) {
      try { text = fs.readFileSync(txtPath, 'utf8').trim(); } catch {}
    }
    voices.push({ name, wavPath, hasTranscript: !!text, text });
  }
  return voices.sort((a, b) => a.name.localeCompare(b.name));
}

/** Read supported speakers and languages from CustomVoice config.json (or defaults). */
export function readCustomVoiceMeta(modelLocation) {
  const dir = resolveVariantModelDir(modelLocation, 'CustomVoice');
  let speakers = DEFAULT_SPEAKERS;
  let languages = DEFAULT_LANGUAGES;
  if (dir) {
    try {
      const cfg = JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8'));
      const spkIds = cfg?.talker_config?.spk_id;
      if (spkIds && typeof spkIds === 'object') {
        const keys = Object.keys(spkIds);
        if (keys.length) speakers = keys;
      }
      const langIds = cfg?.talker_config?.codec_language_id;
      if (langIds && typeof langIds === 'object') {
        const keys = Object.keys(langIds);
        if (keys.length) languages = ['auto', ...keys];
      }
    } catch { /* keep defaults */ }
  }
  return { speakers, languages };
}

/** Active TTS child process (for shutdown cleanup if needed). */
let activeTtsChild = null;
export function stopTtsServer() {
  if (activeTtsChild) {
    killChild(activeTtsChild).catch(() => {});
    activeTtsChild = null;
  }
}

/** Start `gufo.exe serve ... tts` for a variant and wait for `/ready`. */
async function startTtsServer(variant, timeoutMs = 300000, reporter = null) {
  const info = VARIANT_INFO[variant];
  if (!info) throw new PolicyError(`Unknown Qwen3-TTS variant "${variant}".`);
  const { gufoExe, modelLocation } = resolveTtsConfig();
  if (!gufoExe || !fs.existsSync(gufoExe)) {
    throw new PolicyError(
      `gufo TTS server not found at "${gufoExe || '(unset)'}" ` +
      `(set RISRIGPT_TTS_EXE or TTS model script in Settings).`
    );
  }
  const modelDir = resolveVariantModelDir(modelLocation, variant);
  if (!modelDir) {
    throw new PolicyError(
      `Qwen3-TTS ${variant} model (${info.dirName}) not found under "${modelLocation}" ` +
      `(set RISRIGPT_TTS_MODEL_DIR or TTS model script in Settings).`
    );
  }

  const port = await freePort(8071);
  const args = [
    'serve',
    '--host', '127.0.0.1',
    '--port', String(port),
    '--max-request-bytes', '33554432',
    '--no-webui',
    'tts',
    '--model', modelDir,
    '--served-model-name', info.modelName,
    '--served-model-name', 'qwen3-tts',
    '--context', '32768'
  ];

  if (variant === 'Base') {
    for (const v of listRegisteredVoices(modelLocation)) {
      args.push('--voice', `${v.name}=${v.wavPath}`);
    }
  }

  reporter?.progress({ phase: 'starting', progress: 5, status: `Starting Qwen3-TTS (${variant})…` });
  reporter?.log(`[tts] Spawning ${path.basename(gufoExe)} (${variant}) on port ${port}…`);
  const child = spawnExecutable(gufoExe, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  activeTtsChild = child;
  setActiveGpuChild(child);

  let stderrTail = '';
  const onLine = (line) => {
    reporter?.log(line);
    const p = parseProgressFromLine(line);
    if (p && p.progress != null) {
      const scaled = Math.min(94, Math.max(15, Math.round(15 + p.progress * 0.78)));
      reporter?.progress({
        phase: 'generating',
        progress: scaled,
        status: `Generating speech (${p.progress}%)`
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
      activeTtsChild = null;
      throw makeAbortError();
    }
    if (child.exitCode !== null) {
      activeTtsChild = null;
      throw new Error(`gufo TTS server exited (code ${child.exitCode}). ${stderrTail.slice(-800)}`);
    }
    try {
      const ok = await checkReady(port);
      if (ok) {
        reporter?.progress({ phase: 'ready', progress: 18, status: `Qwen3-TTS (${variant}) ready` });
        reporter?.log(`[tts] Qwen3-TTS (${variant}) ready.`);
        return { child, port, modelName: info.modelName };
      }
    } catch { /* not up yet */ }
    try {
      await abortableSleep(1000, reporter?.signal);
    } catch (e) {
      await killChild(child);
      activeTtsChild = null;
      throw e;
    }
  }
  await killChild(child);
  activeTtsChild = null;
  throw new Error(`gufo TTS server did not become ready within ${Math.round(timeoutMs / 1000)}s. ${stderrTail.slice(-800)}`);
}

function checkReady(port) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/ready', timeout: 2000 }, (res) => {
      res.resume();
      resolve(res.statusCode >= 200 && res.statusCode < 300);
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => { req.destroy(); resolve(false); });
  });
}

/** POST JSON via node:http and return raw Buffer (no undici headers timeout). */
export function postJsonBinary(port, apiPath, payload, signal = null, errLabel = 'TTS API') {
  if (signal?.aborted) return Promise.reject(makeAbortError());
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  return new Promise((resolve, reject) => {
    let settled = false;
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: apiPath,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': body.length
        }
      },
      (res) => {
        const chunks = [];
        res.on('data', (d) => chunks.push(d));
        res.on('end', () => {
          if (settled) return;
          settled = true;
          signal?.removeEventListener('abort', onAbort);
          const buf = Buffer.concat(chunks);
          if (res.statusCode !== 200) {
            let msg = buf.toString('utf8');
            try { msg = JSON.parse(msg)?.error?.message || msg; } catch {}
            reject(new Error(`${errLabel} ${res.statusCode}: ${String(msg).slice(0, 500)}`));
            return;
          }
          resolve(buf);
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

/** Split very long text into sentence/paragraph chunks (mirrors Gufo tts-webui.py). */
export function splitSpeechText(text, maxChars = 14000) {
  const clean = str(text).trim();
  if (!clean) return [];
  if (clean.length <= maxChars) return [clean];
  const chunks = [];
  let cur = '';
  const flushCur = () => {
    const s = cur.trim();
    if (s) chunks.push(s);
    cur = '';
  };
  const appendUnit = (unit, sep) => {
    const u = unit.trim();
    if (!u) return;
    if (u.length > maxChars) {
      flushCur();
      let rest = u;
      while (rest.length > maxChars) {
        let cut = rest.lastIndexOf(' ', maxChars);
        if (cut < maxChars * 0.4) cut = maxChars;
        chunks.push(rest.slice(0, cut).trim());
        rest = rest.slice(cut).trim();
      }
      if (rest) cur = rest;
      return;
    }
    const next = cur ? `${cur}${sep}${u}` : u;
    if (next.length > maxChars) {
      flushCur();
      cur = u;
    } else {
      cur = next;
    }
  };
  for (const para of clean.split(/\n+/)) {
    const p = para.trim();
    if (!p) continue;
    if (p.length <= maxChars) {
      appendUnit(p, '\n');
      continue;
    }
    const sentences = p.match(/[^.!?。！？]+(?:[.!?。！？]+["'”’)\]]*\s*|$)/g) || [p];
    for (const sent of sentences) appendUnit(sent, ' ');
  }
  flushCur();
  return chunks.length ? chunks : [clean];
}

/** Extract { sampleRate, channels, bitsPerSample, pcm } from a RIFF/WAVE buffer. */
export function parseWavBuffer(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 44 ||
    buf.toString('ascii', 0, 4) !== 'RIFF' ||
    buf.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error('TTS server did not return a valid WAV file.');
  }
  let offset = 12;
  let sampleRate = 24000;
  let channels = 1;
  let bitsPerSample = 16;
  let pcm = null;
  while (offset + 8 <= buf.length) {
    const id = buf.toString('ascii', offset, offset + 4);
    const size = buf.readUInt32LE(offset + 4);
    const dataStart = offset + 8;
    const dataEnd = Math.min(buf.length, dataStart + size);
    if (id === 'fmt ' && size >= 16) {
      channels = buf.readUInt16LE(dataStart + 2);
      sampleRate = buf.readUInt32LE(dataStart + 4);
      bitsPerSample = buf.readUInt16LE(dataStart + 14);
    } else if (id === 'data') {
      pcm = buf.subarray(dataStart, dataEnd);
    }
    offset = dataStart + size + (size % 2);
  }
  if (!pcm) pcm = buf.subarray(44);
  return { sampleRate, channels, bitsPerSample, pcm };
}

/** Wrap raw PCM samples in a standard 44-byte RIFF/WAVE header. */
export function encodeWav(pcmParts, sampleRate = 24000, channels = 1, bitsPerSample = 16) {
  const totalBytes = pcmParts.reduce((sum, p) => sum + p.length, 0);
  const head = Buffer.alloc(44);
  const byteRate = sampleRate * channels * (bitsPerSample / 8);
  const blockAlign = channels * (bitsPerSample / 8);
  head.write('RIFF', 0, 'ascii');
  head.writeUInt32LE(36 + totalBytes, 4);
  head.write('WAVE', 8, 'ascii');
  head.write('fmt ', 12, 'ascii');
  head.writeUInt32LE(16, 16);
  head.writeUInt16LE(1, 20);
  head.writeUInt16LE(channels, 22);
  head.writeUInt32LE(sampleRate, 24);
  head.writeUInt32LE(byteRate, 28);
  head.writeUInt16LE(blockAlign, 32);
  head.writeUInt16LE(bitsPerSample, 34);
  head.write('data', 36, 'ascii');
  head.writeUInt32LE(totalBytes, 40);
  return Buffer.concat([head, ...pcmParts]);
}

export function optionalNum(val, min, max, integer = false) {
  if (val === undefined || val === null || val === '') return undefined;
  const n = Number(val);
  if (!Number.isFinite(n) || n < min || n > max) {
    throw new PolicyError(`Numeric parameter out of range (${min}..${max}): ${val}`);
  }
  return integer ? Math.round(n) : n;
}

function buildSamplingFields(args) {
  const out = {};
  const temp = optionalNum(args.temperature, 0, 5);
  if (temp !== undefined) out.temperature = temp;
  const topK = optionalNum(args.top_k, 0, 10000, true);
  if (topK !== undefined) out.top_k = topK;
  const topP = optionalNum(args.top_p, 0, 1);
  if (topP !== undefined) out.top_p = topP;
  const repPen = optionalNum(args.repetition_penalty, 0.1, 10);
  if (repPen !== undefined) out.repetition_penalty = repPen;
  const maxTok = optionalNum(args.max_new_tokens, 1, 32768, true);
  if (maxTok !== undefined) out.max_new_tokens = maxTok;
  const seed = optionalNum(args.seed, 0, 4294967295, true);
  if (seed !== undefined) out.seed = seed;
  return out;
}

/** Load reference audio as a WAV Buffer (converting non-WAV via ffmpeg if available). */
export async function loadReferenceAudioBuffer(rawPath) {
  const abs = resolvePath(str(rawPath).trim(), { mustExist: true });
  const buf = fs.readFileSync(abs);
  const isWav = buf.length >= 12 &&
    buf.toString('ascii', 0, 4) === 'RIFF' &&
    buf.toString('ascii', 8, 12) === 'WAVE';
  if (isWav) {
    return { abs, wavBuf: buf };
  }
  try {
    const { stdout } = await execFileAsync(
      'ffmpeg',
      ['-y', '-i', abs, '-ar', '24000', '-ac', '1', '-f', 'wav', 'pipe:1'],
      { encoding: 'buffer', maxBuffer: 32 * 1024 * 1024, windowsHide: true }
    );
    return { abs, wavBuf: stdout };
  } catch (err) {
    throw new PolicyError(
      `Reference audio "${path.basename(abs)}" is not a WAV file and ffmpeg conversion failed: ${err.message}. ` +
      `Please provide a .wav file.`
    );
  }
}

/** Load reference audio as base64 WAV (converting non-WAV via ffmpeg if available). */
async function loadReferenceAudioBase64(rawPath) {
  const { abs, wavBuf } = await loadReferenceAudioBuffer(rawPath);
  return { abs, wavB64: wavBuf.toString('base64') };
}

/** Synthesize speech (chunking if needed) and save to a `.wav` file in the chat folder. */
async function synthesizeToFile(port, modelName, payloadBase, text, outRel, reporter = null) {
  const chunks = splitSpeechText(text);
  if (!chunks.length) throw new PolicyError('`text` must not be empty.');

  const wavBuffers = [];
  for (let i = 0; i < chunks.length; i++) {
    reporter?.progress({
      phase: 'generating',
      progress: Math.min(92, 20 + Math.round((i / chunks.length) * 70)),
      status: chunks.length > 1 ? `Synthesizing chunk ${i + 1}/${chunks.length}…` : 'Synthesizing speech…'
    });
    reporter?.log(`[tts] POST /v1/audio/speech (chunk ${i + 1}/${chunks.length}, ${chunks[i].length} chars)…`);
    const wavBuf = await postJsonBinary(
      port,
      '/v1/audio/speech',
      { ...payloadBase, model: modelName, input: chunks[i], response_format: 'wav' },
      reporter?.signal
    );
    wavBuffers.push(wavBuf);
  }

  let finalBuf;
  let sampleRate = 24000;
  let totalPcmBytes = 0;
  if (wavBuffers.length === 1) {
    finalBuf = wavBuffers[0];
    try {
      const parsed = parseWavBuffer(finalBuf);
      sampleRate = parsed.sampleRate;
      totalPcmBytes = parsed.pcm.length;
    } catch {
      totalPcmBytes = Math.max(0, finalBuf.length - 44);
    }
  } else {
    const pcmParts = [];
    let channels = 1;
    let bitsPerSample = 16;
    for (const wb of wavBuffers) {
      const parsed = parseWavBuffer(wb);
      sampleRate = parsed.sampleRate;
      channels = parsed.channels;
      bitsPerSample = parsed.bitsPerSample;
      pcmParts.push(parsed.pcm);
      totalPcmBytes += parsed.pcm.length;
    }
    finalBuf = encodeWav(pcmParts, sampleRate, channels, bitsPerSample);
  }

  const normalizedRel = /\.wav$/i.test(outRel) ? outRel : `${outRel}.wav`;
  const abs = resolvePath(normalizedRel, { mustExist: false });
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, finalBuf);

  const durationSec = sampleRate > 0 ? totalPcmBytes / 2 / sampleRate : 0;
  return {
    rel: normalizedRel,
    abs,
    bytes: finalBuf.length,
    durationSec: Number(durationSec.toFixed(2)),
    sampleRate
  };
}

export function defaultOutPath(prefix, rawPath) {
  const trimmed = str(rawPath).trim();
  if (trimmed) return /\.wav$/i.test(trimmed) ? trimmed : `${trimmed}.wav`;
  return `ai_audio/${prefix}-${stamp()}.wav`;
}

/** Build the `/v1/audio/speech` payload for a single item of a given variant. */
async function buildPayloadForItem(variant, args) {
  const text = str(args.text).trim();
  if (!text) throw new PolicyError('`text` is required.');
  const language = str(args.language || 'auto').trim().toLowerCase() || 'auto';
  const payload = { language, ...buildSamplingFields(args) };

  if (variant === 'CustomVoice') {
    const speaker = str(args.speaker || args.voice || 'Ryan').trim();
    if (speaker) payload.voice = speaker;
    const instruct = str(args.instruct || args.instructions || '').trim();
    if (instruct) payload.instructions = instruct;
  } else if (variant === 'VoiceDesign') {
    const instruct = str(args.voice_description || args.instruct || args.instructions || '').trim();
    if (!instruct) {
      throw new PolicyError('VoiceDesign requires `voice_description` (or `instruct`) describing the voice.');
    }
    payload.instructions = instruct;
  } else if (variant === 'Base') {
    const namedVoice = str(args.voice || '').trim();
    const refPath = str(args.reference_audio || '').trim();
    if (refPath) {
      const { abs, wavB64 } = await loadReferenceAudioBase64(refPath);
      payload.reference_audio = wavB64;
      const xvecOnly = args.x_vector_only === true || args.voice_clone_mode === 'speaker_embedding_only';
      let refText = str(args.reference_text || args.ref_text || '').trim();
      if (!refText && !xvecOnly) {
        const txtSibling = abs.replace(/\.[^.]+$/, '.txt');
        if (fs.existsSync(txtSibling)) {
          try { refText = fs.readFileSync(txtSibling, 'utf8').trim(); } catch {}
        }
      }
      if (xvecOnly || !refText) {
        payload.voice_clone_mode = 'speaker_embedding_only';
      } else {
        payload.voice_clone_mode = 'icl';
        payload.reference_text = refText;
      }
    } else if (namedVoice) {
      payload.voice = namedVoice;
    } else {
      throw new PolicyError(
        'clone_voice requires either `reference_audio` (path to a reference WAV/audio file) ' +
        'or `voice` (a pre-registered voice name from list_voices).'
      );
    }
  }

  return { text, payload };
}

const SAMPLING_SCHEMA = {
  temperature: { type: 'number', description: 'Sampling temperature (default ~0.9).' },
  top_k: { type: 'number', description: 'Top-k sampling (default 50).' },
  top_p: { type: 'number', description: 'Top-p nucleus sampling (default 1.0).' },
  repetition_penalty: { type: 'number', description: 'Repetition penalty (default 1.05).' },
  max_new_tokens: { type: 'number', description: 'Max codec tokens (1-32768).' },
  seed: { type: 'number', description: 'Non-negative integer RNG seed for reproducibility.' }
};

export const ttsTools = [
  {
    name: 'list_voices',
    readOnlyHint: true,
    description:
      'List available Qwen3-TTS model variants (CustomVoice, VoiceDesign, Base), ' +
      'built-in CustomVoice speakers, supported languages, and pre-registered Base ' +
      'voice-cloning WAVs in <ModelLocation>/voices.',
    inputSchema: {
      type: 'object',
      properties: {}
    },
    async handler() {
      const { gufoExe, modelLocation } = resolveTtsConfig();
      const variants = {};
      for (const v of Object.keys(VARIANT_INFO)) {
        const dir = resolveVariantModelDir(modelLocation, v);
        variants[v] = { installed: !!dir, model_dir: dir || null };
      }
      const { speakers, languages } = readCustomVoiceMeta(modelLocation);
      const registeredVoices = listRegisteredVoices(modelLocation).map((v) => ({
        name: v.name,
        has_transcript: v.hasTranscript
      }));
      return JSON.stringify({
        gufo_exe: gufoExe,
        gufo_found: !!(gufoExe && fs.existsSync(gufoExe)),
        model_location: modelLocation,
        variants,
        custom_voice_speakers: speakers,
        supported_languages: languages,
        registered_clone_voices: registeredVoices
      }, null, 2);
    }
  },
  {
    name: 'speak',
    destructive: true,
    description:
      'Generate speech using Qwen3-TTS CustomVoice (predefined speakers like Ryan, Vivian, ' +
      'Serena, Aiden, Ono_Anna, Sohee, Uncle_Fu, Dylan, Eric) with optional style/emotion `instruct`. ' +
      'Saves a `.wav` file into the chat folder without stopping the LLM server.',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'Text to speak.' },
        speaker: { type: 'string', description: 'Built-in speaker name (e.g. Ryan, Vivian, Serena, Aiden). Default: Ryan.' },
        voice: { type: 'string', description: 'Alias for `speaker`.' },
        language: { type: 'string', description: 'Language: auto, english, chinese, japanese, korean, german, french, russian, portuguese, spanish, italian. Default: auto.' },
        instruct: { type: 'string', description: 'Optional style/emotion instruction, e.g. "Speak in a warm, cheerful tone."' },
        instructions: { type: 'string', description: 'Alias for `instruct`.' },
        path: { type: 'string', description: 'Output WAV path relative to chat folder. Default: ai_audio/tts-custom-<timestamp>.wav.' },
        ...SAMPLING_SCHEMA
      },
      required: ['text']
    },
    async handler(args) {
      const { text, payload } = await buildPayloadForItem('CustomVoice', args);
      const outRel = defaultOutPath('tts-custom', args.path);
      const reporter = await createProgressReporter('speak');
      try {
        return await withGpuExclusive(async () => {
          const { child, port, modelName } = await startTtsServer('CustomVoice', 300000, reporter);
          try {
            const saved = await synthesizeToFile(port, modelName, payload, text, outRel, reporter);
            reporter.progress({ phase: 'done', progress: 100, status: 'Completed' });
            return JSON.stringify({
              variant: 'CustomVoice',
              speaker: payload.voice,
              language: payload.language,
              path: saved.rel,
              bytes: saved.bytes,
              duration_sec: saved.durationSec,
              sample_rate: saved.sampleRate
            }, null, 2);
          } finally {
            await killChild(child);
            activeTtsChild = null;
          }
        }, { onLog: (line) => reporter.log(line), signal: reporter.signal, manageLlm: false });
      } finally {
        reporter.flush();
      }
    }
  },
  {
    name: 'design_voice',
    destructive: true,
    description:
      'Generate speech with Qwen3-TTS VoiceDesign by describing the desired voice in natural language ' +
      '(`voice_description` / `instruct`, e.g. "A warm, mature female narrator with a soothing tone"). ' +
      'Saves a `.wav` file into the chat folder without stopping the LLM server.',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'Text to speak.' },
        voice_description: { type: 'string', description: 'Natural-language description of the voice to create (required unless `instruct` is given).' },
        instruct: { type: 'string', description: 'Alias for `voice_description`.' },
        language: { type: 'string', description: 'Language (auto, english, chinese, ...). Default: auto.' },
        path: { type: 'string', description: 'Output WAV path relative to chat folder. Default: ai_audio/tts-design-<timestamp>.wav.' },
        ...SAMPLING_SCHEMA
      },
      required: ['text']
    },
    async handler(args) {
      const { text, payload } = await buildPayloadForItem('VoiceDesign', args);
      const outRel = defaultOutPath('tts-design', args.path);
      const reporter = await createProgressReporter('design_voice');
      try {
        return await withGpuExclusive(async () => {
          const { child, port, modelName } = await startTtsServer('VoiceDesign', 300000, reporter);
          try {
            const saved = await synthesizeToFile(port, modelName, payload, text, outRel, reporter);
            reporter.progress({ phase: 'done', progress: 100, status: 'Completed' });
            return JSON.stringify({
              variant: 'VoiceDesign',
              language: payload.language,
              path: saved.rel,
              bytes: saved.bytes,
              duration_sec: saved.durationSec,
              sample_rate: saved.sampleRate
            }, null, 2);
          } finally {
            await killChild(child);
            activeTtsChild = null;
          }
        }, { onLog: (line) => reporter.log(line), signal: reporter.signal, manageLlm: false });
      } finally {
        reporter.flush();
      }
    }
  },
  {
    name: 'clone_voice',
    destructive: true,
    description:
      'Clone a voice using Qwen3-TTS Base from a reference recording (`reference_audio` WAV path + ' +
      'optional `reference_text` transcript) or a pre-registered `voice` in <ModelLocation>/voices/. ' +
      'Saves a `.wav` file into the chat folder without stopping the LLM server.',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'Text to speak in the cloned voice.' },
        reference_audio: { type: 'string', description: 'Path to a 3-20s reference audio file (WAV preferred).' },
        reference_text: { type: 'string', description: 'Exact transcript of `reference_audio` for ICL cloning (auto-loads sibling .txt if present).' },
        x_vector_only: { type: 'boolean', description: 'Set true to clone only the speaker embedding without a transcript.' },
        voice: { type: 'string', description: 'Name of a pre-registered voice from <ModelLocation>/voices/ (used when `reference_audio` is omitted).' },
        language: { type: 'string', description: 'Language (auto, english, chinese, ...). Default: auto.' },
        path: { type: 'string', description: 'Output WAV path relative to chat folder. Default: ai_audio/tts-clone-<timestamp>.wav.' },
        ...SAMPLING_SCHEMA
      },
      required: ['text']
    },
    async handler(args) {
      const { text, payload } = await buildPayloadForItem('Base', args);
      const outRel = defaultOutPath('tts-clone', args.path);
      const reporter = await createProgressReporter('clone_voice');
      try {
        return await withGpuExclusive(async () => {
          const { child, port, modelName } = await startTtsServer('Base', 300000, reporter);
          try {
            const saved = await synthesizeToFile(port, modelName, payload, text, outRel, reporter);
            reporter.progress({ phase: 'done', progress: 100, status: 'Completed' });
            return JSON.stringify({
              variant: 'Base',
              voice: payload.voice || '(reference_audio)',
              voice_clone_mode: payload.voice_clone_mode || 'named_voice',
              language: payload.language,
              path: saved.rel,
              bytes: saved.bytes,
              duration_sec: saved.durationSec,
              sample_rate: saved.sampleRate
            }, null, 2);
          } finally {
            await killChild(child);
            activeTtsChild = null;
          }
        }, { onLog: (line) => reporter.log(line), signal: reporter.signal, manageLlm: false });
      } finally {
        reporter.flush();
      }
    }
  },
  {
    name: 'speak_batch',
    destructive: true,
    description:
      'Synthesize multiple speech lines in a single GPU session per variant (ideal for dialogue or narration). ' +
      'Each item may specify `variant` ("CustomVoice" | "VoiceDesign" | "Base", default "CustomVoice") ' +
      'plus the matching fields (`text`, `speaker`/`voice`, `instruct`/`voice_description`, `reference_audio`, `reference_text`, `language`, `path`).',
    inputSchema: {
      type: 'object',
      properties: {
        items: {
          type: 'array',
          description: 'List of speech items to generate.',
          items: {
            type: 'object',
            properties: {
              variant: { type: 'string', enum: ['CustomVoice', 'VoiceDesign', 'Base'], description: 'Model variant (default CustomVoice).' },
              text: { type: 'string', description: 'Text to speak.' },
              speaker: { type: 'string' },
              voice: { type: 'string' },
              instruct: { type: 'string' },
              voice_description: { type: 'string' },
              reference_audio: { type: 'string' },
              reference_text: { type: 'string' },
              x_vector_only: { type: 'boolean' },
              language: { type: 'string' },
              path: { type: 'string' },
              ...SAMPLING_SCHEMA
            },
            required: ['text']
          }
        }
      },
      required: ['items']
    },
    async handler(args) {
      const rawItems = Array.isArray(args.items) ? args.items : [];
      if (!rawItems.length) throw new PolicyError('`items` must be a non-empty array.');

      // Prepare & validate all items before touching the GPU.
      const prepared = [];
      const baseStamp = stamp();
      for (let idx = 0; idx < rawItems.length; idx++) {
        const item = rawItems[idx] || {};
        const variant = VARIANT_INFO[item.variant] ? item.variant : 'CustomVoice';
        const { text, payload } = await buildPayloadForItem(variant, item);
        const outRel = defaultOutPath(`tts-batch-${baseStamp}-${idx + 1}`, item.path);
        prepared.push({ idx, variant, text, payload, outRel });
      }

      // Group by variant so each model is loaded at most once.
      const byVariant = new Map();
      for (const p of prepared) {
        if (!byVariant.has(p.variant)) byVariant.set(p.variant, []);
        byVariant.get(p.variant).push(p);
      }

      const reporter = await createProgressReporter('speak_batch');
      try {
        return await withGpuExclusive(async () => {
          const results = new Array(prepared.length);
          for (const [variant, group] of byVariant.entries()) {
            const { child, port, modelName } = await startTtsServer(variant, 300000, reporter);
            try {
              for (const item of group) {
                const saved = await synthesizeToFile(port, modelName, item.payload, item.text, item.outRel, reporter);
                results[item.idx] = {
                  index: item.idx + 1,
                  variant,
                  path: saved.rel,
                  bytes: saved.bytes,
                  duration_sec: saved.durationSec,
                  sample_rate: saved.sampleRate
                };
              }
            } finally {
              await killChild(child);
              activeTtsChild = null;
            }
          }
          reporter.progress({ phase: 'done', progress: 100, status: 'Completed' });
          return JSON.stringify({ count: results.length, files: results }, null, 2);
        }, { onLog: (line) => reporter.log(line), signal: reporter.signal, manageLlm: false });
      } finally {
        reporter.flush();
      }
    }
  }
];
