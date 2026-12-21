/**
 * Built-in MCP server: `maya2_tts` (Maya2-Native / Maya3 multilingual speech synthesis).
 *
 * Uses `C:\AI\gufo\run_maya2_native.cmd` / `run_maya2_native.py` (`maya-research/maya2-native`,
 * 12 Indian/English languages + 20 built-in voices + zero-shot ICL/ECAPA voice cloning).
 *
 * Unlike lightweight Qwen3-TTS, Maya2-Native requires ~9.2+ GB VRAM, so every generation
 * runs inside `withGpuExclusive(..., { manageLlm: true })`: closes the running LLM server,
 * starts Maya2-Native one-shot, synthesizes via `POST /api/tts` (`node:http`), kills the
 * Maya2 process, and restarts the LLM server automatically.
 */
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { resolvePath, PolicyError } from './policy.js';
import { getSetting } from '../../db.js';
import {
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
  createProgressReporter
} from './gpuMedia.js';
import {
  splitSpeechText,
  parseWavBuffer,
  encodeWav,
  loadReferenceAudioBuffer,
  defaultOutPath
} from './ttsServer.js';

const str = (v) => (typeof v === 'string' ? v : v == null ? '' : String(v));
const IS_WINDOWS = process.platform === 'win32';

const DEFAULT_MAYA2_SCRIPT = IS_WINDOWS ? 'C:\\AI\\gufo\\run_maya2_native.cmd' : '';
const DEFAULT_MAYA2_PY = IS_WINDOWS ? 'C:\\AI\\gufo\\run_maya2_native.py' : '';
const DEFAULT_MAYA2_PYTHON = IS_WINDOWS ? 'C:\\venvs\\maya2-rocm\\Scripts\\python.exe' : 'python3';
const DEFAULT_MAYA2_MODEL_DIR = process.env.RISRIGPT_MAYA2_MODEL_DIR ||
  (IS_WINDOWS ? 'C:\\AI\\gufo-maya-research-maya2-native' : '');

export const MAYA2_LANGUAGES = [
  { code: 'en', name: 'English' },
  { code: 'hi', name: 'Hindi' },
  { code: 'bn', name: 'Bengali' },
  { code: 'ta', name: 'Tamil' },
  { code: 'te', name: 'Telugu' },
  { code: 'mr', name: 'Marathi' },
  { code: 'gu', name: 'Gujarati' },
  { code: 'kn', name: 'Kannada' },
  { code: 'ml', name: 'Malayalam' },
  { code: 'pa', name: 'Punjabi' },
  { code: 'or', name: 'Odia' },
  { code: 'as', name: 'Assamese' }
];

const LANG_ALIAS_MAP = new Map([
  ...MAYA2_LANGUAGES.map((l) => [l.code, l.code]),
  ...MAYA2_LANGUAGES.map((l) => [l.name.toLowerCase(), l.code]),
  ['bangla', 'bn'],
  ['oriya', 'or']
]);

export const DEFAULT_MAYA2_VOICES = [
  { name: 'Ahana', description: 'Young female voice, bright, youthful' },
  { name: 'Vaidehi', description: 'Adult female voice, calm, gentle' },
  { name: 'Malini', description: 'Mature female voice, steady narrator' },
  { name: 'Charvi', description: 'Young female voice, energetic, upbeat' },
  { name: 'Jahnavi', description: 'Adult female voice, warm, friendly' },
  { name: 'Anirban', description: 'Adult male voice, steady narrator' },
  { name: 'Nakul', description: 'Young male voice, bright, youthful' },
  { name: 'Vasant', description: 'Mature male voice, steady narrator' },
  { name: 'Siddhant', description: 'Adult male voice, clear, professional' },
  { name: 'Satvik', description: 'Young male voice, warm, friendly' },
  { name: 'Abhay', description: 'Adult male voice, natural conversational style' },
  { name: 'Nivedita', description: 'Adult female voice, natural conversational style' },
  { name: 'Ishwari', description: 'Adult female voice, natural conversational style' },
  { name: 'Ritvik', description: 'Adult male voice, natural conversational style' },
  { name: 'Vrinda', description: 'Young female voice, natural conversational style' },
  { name: 'Sreekar', description: 'Adult male voice, natural conversational style' },
  { name: 'Kayal', description: 'Adult female voice, natural conversational style' },
  { name: 'Shaunak', description: 'Young male voice, natural conversational style' },
  { name: 'Akshat', description: 'Adult male voice, natural conversational style' },
  { name: 'Tanushree', description: 'Adult female voice, natural conversational style' }
];

function stripQuotes(s) {
  return String(s || '').trim().replace(/^["']|["']$/g, '');
}

function pickDefaultPython() {
  const envPy = (process.env.RISRIGPT_MAYA2_PYTHON || '').trim();
  if (envPy) return envPy;
  if (DEFAULT_MAYA2_PYTHON && fs.existsSync(DEFAULT_MAYA2_PYTHON)) return DEFAULT_MAYA2_PYTHON;
  return IS_WINDOWS ? 'python' : 'python3';
}

/**
 * Resolve Maya2-Native launcher/python/model directory from Settings -> env -> default.
 */
export function resolveMaya2Config() {
  const directExe = (process.env.RISRIGPT_MAYA2_EXE || '').trim();
  let modelDir = DEFAULT_MAYA2_MODEL_DIR;
  let pythonExe = pickDefaultPython();
  let pyScript = DEFAULT_MAYA2_PY;
  let scriptPath = '';

  const scriptOrDir = (getSetting('maya2_tts_model_script') || '').trim() ||
    (process.env.RISRIGPT_MAYA2_SCRIPT || '').trim() ||
    DEFAULT_MAYA2_SCRIPT;

  if (directExe) {
    if (scriptOrDir && fs.existsSync(scriptOrDir)) {
      try {
        if (fs.statSync(scriptOrDir).isDirectory()) modelDir = scriptOrDir;
      } catch { /* keep default */ }
    }
    return { directExe, scriptPath, pythonExe, pyScript, modelDir };
  }

  if (!scriptOrDir || !fs.existsSync(scriptOrDir)) {
    return { directExe: '', scriptPath: scriptOrDir, pythonExe, pyScript, modelDir };
  }

  let st;
  try { st = fs.statSync(scriptOrDir); } catch {
    return { directExe: '', scriptPath: scriptOrDir, pythonExe, pyScript, modelDir };
  }

  if (st.isDirectory()) {
    modelDir = scriptOrDir;
    return { directExe: '', scriptPath: '', pythonExe, pyScript, modelDir };
  }

  const ext = path.extname(scriptOrDir).toLowerCase();
  if (ext === '.py') {
    pyScript = scriptOrDir;
    return { directExe: '', scriptPath: scriptOrDir, pythonExe, pyScript, modelDir };
  }

  scriptPath = scriptOrDir;
  pyScript = '';
  const vars = parseScriptVars(scriptOrDir);
  if (vars?.envVars?.PYTHON_EXE) {
    const p = vars.envVars.PYTHON_EXE;
    if (!path.isAbsolute(p) || fs.existsSync(p)) pythonExe = p;
  }

  try {
    const text = fs.readFileSync(scriptOrDir, 'utf8');
    const scriptDir = path.dirname(scriptOrDir);

    // Handle conditional lines such as: if exist "C:\venvs\maya2-rocm\Scripts\python.exe" set "PYTHON_EXE=..."
    if (!process.env.RISRIGPT_MAYA2_PYTHON) {
      const pySetMatches = [...text.matchAll(/set\s+"?PYTHON_EXE=([^"\r\n]+)"?/gi)];
      for (const m of pySetMatches) {
        const cand = stripQuotes(m[1]);
        if (cand && (fs.existsSync(cand) || !path.isAbsolute(cand))) {
          if (fs.existsSync(cand)) pythonExe = cand;
        }
      }
    }

    const mdMatch = /--model-dir\s+("[^"]+"|'[^']+'|\S+)/i.exec(text);
    if (mdMatch && !process.env.RISRIGPT_MAYA2_MODEL_DIR) {
      const md = stripQuotes(mdMatch[1]).replace(/%~dp0\\?/gi, `${scriptDir}${path.sep}`);
      if (md && !/%[A-Za-z_][A-Za-z0-9_]*%/.test(md)) modelDir = md;
    }

    const pyMatch = /("[^"\r\n]+\.py"|'[^'\r\n]+\.py'|[^\s"'<>|]+\.py)/i.exec(text);
    if (pyMatch) {
      const rawPy = stripQuotes(pyMatch[1]).replace(/%~dp0\\?/gi, `${scriptDir}${path.sep}`);
      const resolvedPy = path.isAbsolute(rawPy) ? rawPy : path.resolve(scriptDir, rawPy);
      if (fs.existsSync(resolvedPy)) pyScript = resolvedPy;
    }
  } catch { /* fallback to spawning script directly */ }

  return { directExe: '', scriptPath, pythonExe, pyScript, modelDir };
}

export function isMaya2ModelDir(modelDir) {
  if (!modelDir || !fs.existsSync(modelDir)) return false;
  return fs.existsSync(path.join(modelDir, 'maya3_config.json')) ||
    fs.existsSync(path.join(modelDir, 'config.json'));
}

/** Load available Maya2-Native voices from `<modelDir>/voices/voices.json` or built-in defaults. */
export function loadMaya2Voices(modelDir) {
  if (modelDir) {
    const voicesPath = path.join(modelDir, 'voices', 'voices.json');
    if (fs.existsSync(voicesPath)) {
      try {
        const data = JSON.parse(fs.readFileSync(voicesPath, 'utf8'));
        const items = Array.isArray(data) ? data : (Array.isArray(data?.voices) ? data.voices : []);
        const parsed = items
          .map((item) => ({
            name: str(item?.name || item?.display_name || item?.id).trim(),
            description: str(item?.description).trim(),
            gender: str(item?.gender).trim() || undefined,
            langs: Array.isArray(item?.langs) ? item.langs : undefined
          }))
          .filter((v) => v.name);
        if (parsed.length) return parsed;
      } catch { /* fall back to defaults */ }
    }
  }
  return DEFAULT_MAYA2_VOICES.map((v) => ({ ...v }));
}

export function normalizeMaya2Language(raw, fallback = 'en') {
  const s = str(raw).trim().toLowerCase();
  if (!s) return fallback;
  const code = LANG_ALIAS_MAP.get(s);
  if (code) return code;
  const supported = MAYA2_LANGUAGES.map((l) => `${l.code} (${l.name})`).join(', ');
  throw new PolicyError(`Unsupported Maya2-Native language "${raw}". Supported: ${supported}.`);
}

let activeMaya2Child = null;
export function stopMaya2TtsServer() {
  if (activeMaya2Child) {
    killChild(activeMaya2Child).catch(() => {});
    activeMaya2Child = null;
  }
}

function checkMaya2Health(port) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/health', timeout: 2000 }, (res) => {
      const chunks = [];
      res.on('data', (d) => chunks.push(d));
      res.on('end', () => {
        if ((res.statusCode || 0) < 200 || (res.statusCode || 0) >= 300) {
          resolve({ ready: false, error: null });
          return;
        }
        try {
          const j = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          if (j?.loaded) resolve({ ready: true, info: j });
          else resolve({ ready: false, error: j?.error || null });
        } catch {
          resolve({ ready: false, error: null });
        }
      });
    });
    req.on('error', () => resolve({ ready: false, error: null }));
    req.on('timeout', () => { req.destroy(); resolve({ ready: false, error: null }); });
  });
}

function buildMultipartBody(fields, fileField = null) {
  const boundary = `----RiSriGPTMaya2${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
  const parts = [];
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined || value === null || value === '') continue;
    parts.push(Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="${key}"\r\n\r\n${String(value)}\r\n`,
      'utf8'
    ));
  }
  if (fileField && Buffer.isBuffer(fileField.buffer)) {
    parts.push(Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="${fileField.field}"; filename="${fileField.filename}"\r\nContent-Type: ${fileField.contentType}\r\n\r\n`,
      'utf8'
    ));
    parts.push(fileField.buffer);
    parts.push(Buffer.from('\r\n', 'utf8'));
  }
  parts.push(Buffer.from(`--${boundary}--\r\n`, 'utf8'));
  return {
    body: Buffer.concat(parts),
    contentType: `multipart/form-data; boundary=${boundary}`
  };
}

function postMultipartBinary(port, apiPath, fields, fileField = null, signal = null) {
  if (signal?.aborted) return Promise.reject(makeAbortError());
  const { body, contentType } = buildMultipartBody(fields, fileField);
  return new Promise((resolve, reject) => {
    let settled = false;
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: apiPath,
        method: 'POST',
        headers: {
          'Content-Type': contentType,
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
            try {
              const parsed = JSON.parse(msg);
              msg = parsed?.detail || parsed?.error?.message || msg;
            } catch {}
            reject(new Error(`Maya2 TTS API ${res.statusCode}: ${String(msg).slice(0, 500)}`));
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

async function startMaya2Server(timeoutMs = 300000, reporter = null) {
  const cfg = resolveMaya2Config();
  if (!isMaya2ModelDir(cfg.modelDir)) {
    throw new PolicyError(
      `Maya2-Native model not found at "${cfg.modelDir || '(unset)'}" ` +
      `(set RISRIGPT_MAYA2_MODEL_DIR or Maya2-Native TTS script in Settings).`
    );
  }

  const port = await freePort(8085);
  let cmd;
  let args;
  let cwd;
  if (cfg.directExe) {
    if (!fs.existsSync(cfg.directExe)) {
      throw new PolicyError(`Maya2-Native launcher not found at "${cfg.directExe}".`);
    }
    cmd = cfg.directExe;
    args = ['--model-dir', cfg.modelDir, '--host', '127.0.0.1', '--port', String(port)];
    cwd = path.dirname(cfg.directExe);
  } else if (cfg.pyScript && fs.existsSync(cfg.pyScript)) {
    if (path.isAbsolute(cfg.pythonExe) && !fs.existsSync(cfg.pythonExe)) {
      throw new PolicyError(`Maya2-Native Python executable not found at "${cfg.pythonExe}".`);
    }
    cmd = cfg.pythonExe;
    args = [cfg.pyScript, '--model-dir', cfg.modelDir, '--host', '127.0.0.1', '--port', String(port)];
    cwd = path.dirname(cfg.pyScript);
  } else if (cfg.scriptPath && fs.existsSync(cfg.scriptPath)) {
    cmd = cfg.scriptPath;
    args = ['--host', '127.0.0.1', '--port', String(port)];
    cwd = path.dirname(cfg.scriptPath);
  } else {
    throw new PolicyError(
      `Maya2-Native launcher not found (checked "${cfg.scriptPath || cfg.pyScript || '(unset)'}"; ` +
      `set RISRIGPT_MAYA2_SCRIPT or Maya2-Native TTS script in Settings).`
    );
  }

  reporter?.progress({ phase: 'starting', progress: 8, status: 'Starting Maya2-Native TTS…' });
  reporter?.log(`[maya2] Spawning ${path.basename(cmd)} on port ${port}…`);

  const child = spawnExecutable(cmd, args, {
    ...(cwd ? { cwd } : {}),
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true
  });
  activeMaya2Child = child;
  setActiveGpuChild(child);

  let stderrTail = '';
  const onLine = (line) => reporter?.log(line);
  pipeLines(child.stderr, (line) => {
    stderrTail = `${stderrTail}\n${line}`.slice(-4000);
    onLine(line);
  });
  pipeLines(child.stdout, onLine);

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (reporter?.signal?.aborted) {
      await killChild(child);
      activeMaya2Child = null;
      throw makeAbortError();
    }
    if (child.exitCode !== null) {
      activeMaya2Child = null;
      throw new Error(`Maya2-Native TTS server exited (code ${child.exitCode}). ${stderrTail.slice(-800)}`);
    }
    const health = await checkMaya2Health(port);
    if (health.ready) {
      reporter?.progress({ phase: 'ready', progress: 22, status: 'Maya2-Native TTS ready' });
      reporter?.log(`[maya2] Maya2-Native ready (${health.info?.device || 'GPU'}).`);
      return { child, port };
    }
    if (health.error) {
      await killChild(child);
      activeMaya2Child = null;
      throw new Error(`Maya2-Native failed to load model: ${health.error}`);
    }
    try {
      await abortableSleep(1000, reporter?.signal);
    } catch (e) {
      await killChild(child);
      activeMaya2Child = null;
      throw e;
    }
  }
  await killChild(child);
  activeMaya2Child = null;
  throw new Error(`Maya2-Native TTS server did not become ready within ${Math.round(timeoutMs / 1000)}s. ${stderrTail.slice(-800)}`);
}

async function prepareMaya2Item(args, fallbackOutPrefix, { requireReference = false } = {}) {
  const text = str(args.text).trim();
  if (!text) throw new PolicyError('`text` is required.');

  const language = normalizeMaya2Language(args.language, 'en');
  const normalize = args.normalize === false ? 'false' : 'true';
  const refPath = str(args.reference_audio || '').trim();

  if (requireReference && !refPath) {
    throw new PolicyError('`reference_audio` path is required for Maya2-Native voice cloning.');
  }

  let fileField = null;
  let fields;
  let modeLabel;
  let voiceLabel;

  if (refPath) {
    const { abs, wavBuf } = await loadReferenceAudioBuffer(refPath);
    const xvecOnly = args.x_vector_only === true || args.voice_clone_mode === 'speaker_embedding_only';
    let refText = str(args.reference_text || args.ref_text || '').trim();
    if (!refText && !xvecOnly) {
      const txtSibling = abs.replace(/\.[^.]+$/, '.txt');
      if (fs.existsSync(txtSibling)) {
        try { refText = fs.readFileSync(txtSibling, 'utf8').trim(); } catch {}
      }
    }
    const refLangRaw = str(args.reference_language || args.ref_lang || '').trim();
    const refLang = refLangRaw ? normalizeMaya2Language(refLangRaw, language) : language;
    fields = {
      language,
      voice: 'Ahana',
      normalize,
      ref_lang: refLang,
      ...(refText && !xvecOnly ? { ref_text: refText } : {})
    };
    fileField = {
      field: 'speaker_audio',
      filename: `${path.basename(abs, path.extname(abs)) || 'reference'}.wav`,
      contentType: 'audio/wav',
      buffer: wavBuf
    };
    modeLabel = (refText && !xvecOnly) ? 'icl_spk' : 'spk';
    voiceLabel = '(reference_audio)';
  } else {
    const voice = str(args.voice || args.speaker || 'Ahana').trim() || 'Ahana';
    fields = { language, voice, normalize };
    modeLabel = 'named';
    voiceLabel = voice;
  }

  const outRel = defaultOutPath(fallbackOutPrefix, args.path);
  return { text, fields, fileField, outRel, language, voice: voiceLabel, mode: modeLabel };
}

async function synthesizeMaya2ToFile(port, item, reporter = null) {
  const chunks = splitSpeechText(item.text, 2000);
  if (!chunks.length) throw new PolicyError('`text` must not be empty.');

  const wavBuffers = [];
  for (let i = 0; i < chunks.length; i++) {
    reporter?.progress({
      phase: 'generating',
      progress: Math.min(92, 25 + Math.round((i / chunks.length) * 65)),
      status: chunks.length > 1 ? `Synthesizing chunk ${i + 1}/${chunks.length}…` : 'Synthesizing speech…'
    });
    reporter?.log(`[maya2] POST /api/tts (${item.language}, ${item.mode}, chunk ${i + 1}/${chunks.length}, ${chunks[i].length} chars)…`);
    const wavBuf = await postMultipartBinary(
      port,
      '/api/tts',
      { ...item.fields, text: chunks[i] },
      item.fileField,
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

  const normalizedRel = /\.wav$/i.test(item.outRel) ? item.outRel : `${item.outRel}.wav`;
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

export const maya2TtsTools = [
  {
    name: 'list_voices',
    readOnlyHint: true,
    description:
      'List available Maya2-Native TTS voices (20 built-in voices) and 12 supported languages ' +
      '(en, hi, bn, ta, te, mr, gu, kn, ml, pa, or, as) without stopping the LLM server.',
    inputSchema: { type: 'object', properties: {} },
    async handler() {
      const cfg = resolveMaya2Config();
      const installed = isMaya2ModelDir(cfg.modelDir);
      const voices = loadMaya2Voices(cfg.modelDir);
      return JSON.stringify({
        installed,
        model_dir: cfg.modelDir,
        script_path: cfg.scriptPath || null,
        py_script: cfg.pyScript || null,
        python_exe: cfg.pythonExe,
        languages: MAYA2_LANGUAGES,
        voices
      }, null, 2);
    }
  },
  {
    name: 'speak',
    destructive: true,
    description:
      'Generate multilingual speech using Maya2-Native TTS (English + 11 Indian languages: ' +
      'Hindi, Bengali, Tamil, Telugu, Marathi, Gujarati, Kannada, Malayalam, Punjabi, Odia, Assamese) ' +
      'with one of 20 built-in voices (e.g. Ahana, Anirban, Vaidehi, Siddhant). ' +
      'Closes the LLM server to free VRAM, synthesizes the WAV into the chat folder, and restarts the LLM server.',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'Text to speak.' },
        voice: { type: 'string', description: 'Built-in voice name (e.g. Ahana, Vaidehi, Anirban, Nakul, Siddhant). Default: Ahana.' },
        language: { type: 'string', description: 'Target language code or name (en, hi, bn, ta, te, mr, gu, kn, ml, pa, or, as). Default: en.' },
        normalize: { type: 'boolean', description: 'Normalize written numbers, currency, dates, and URLs (default true).' },
        path: { type: 'string', description: 'Output WAV path relative to chat folder. Default: ai_audio/maya2-<timestamp>.wav.' }
      },
      required: ['text']
    },
    async handler(args) {
      const item = await prepareMaya2Item(args, `maya2-${stamp()}`);
      const reporter = await createProgressReporter('maya2_tts__speak');
      try {
        return await withGpuExclusive(async () => {
          const { child, port } = await startMaya2Server(300000, reporter);
          try {
            const saved = await synthesizeMaya2ToFile(port, item, reporter);
            reporter.progress({ phase: 'done', progress: 100, status: 'Completed' });
            return JSON.stringify({
              engine: 'maya2-native',
              voice: item.voice,
              language: item.language,
              mode: item.mode,
              path: saved.rel,
              bytes: saved.bytes,
              duration_sec: saved.durationSec,
              sample_rate: saved.sampleRate
            }, null, 2);
          } finally {
            await killChild(child);
            activeMaya2Child = null;
          }
        }, { onLog: (line) => reporter.log(line), signal: reporter.signal, manageLlm: true });
      } finally {
        reporter.flush();
      }
    }
  },
  {
    name: 'clone_voice',
    destructive: true,
    description:
      'Zero-shot voice cloning with Maya2-Native TTS from a 3-10s `reference_audio` recording ' +
      '(with optional `reference_text` transcript for ICL+ECAPA cloning, or embedding-only when omitted). ' +
      'Closes the LLM server to free VRAM, saves the WAV into the chat folder, and restarts the LLM server.',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'Text to speak in the cloned voice.' },
        reference_audio: { type: 'string', description: 'Path to a 3-10s single-speaker reference audio file (WAV preferred).' },
        reference_text: { type: 'string', description: 'Exact transcript of `reference_audio` (enables full ICL+ECAPA cloning; auto-loads sibling .txt if present).' },
        reference_language: { type: 'string', description: 'Language of `reference_audio` (en, hi, bn, ...). Defaults to target `language`.' },
        x_vector_only: { type: 'boolean', description: 'Set true to use ECAPA speaker embedding only without transcript.' },
        language: { type: 'string', description: 'Target output language code or name (en, hi, bn, ta, te, mr, gu, kn, ml, pa, or, as). Default: en.' },
        normalize: { type: 'boolean', description: 'Normalize written numbers, currency, dates, and URLs (default true).' },
        path: { type: 'string', description: 'Output WAV path relative to chat folder. Default: ai_audio/maya2-clone-<timestamp>.wav.' }
      },
      required: ['text', 'reference_audio']
    },
    async handler(args) {
      const item = await prepareMaya2Item(args, `maya2-clone-${stamp()}`, { requireReference: true });
      const reporter = await createProgressReporter('maya2_tts__clone_voice');
      try {
        return await withGpuExclusive(async () => {
          const { child, port } = await startMaya2Server(300000, reporter);
          try {
            const saved = await synthesizeMaya2ToFile(port, item, reporter);
            reporter.progress({ phase: 'done', progress: 100, status: 'Completed' });
            return JSON.stringify({
              engine: 'maya2-native',
              voice: item.voice,
              language: item.language,
              mode: item.mode,
              path: saved.rel,
              bytes: saved.bytes,
              duration_sec: saved.durationSec,
              sample_rate: saved.sampleRate
            }, null, 2);
          } finally {
            await killChild(child);
            activeMaya2Child = null;
          }
        }, { onLog: (line) => reporter.log(line), signal: reporter.signal, manageLlm: true });
      } finally {
        reporter.flush();
      }
    }
  },
  {
    name: 'speak_batch',
    destructive: true,
    description:
      'Synthesize up to 50 Maya2-Native speech lines (named voices and/or cloned references) in a single ' +
      'GPU session. Closes the LLM server once, generates all WAV files, and restarts the LLM server once done.',
    inputSchema: {
      type: 'object',
      properties: {
        items: {
          type: 'array',
          minItems: 1,
          maxItems: 50,
          description: 'List of speech items to synthesize.',
          items: {
            type: 'object',
            properties: {
              text: { type: 'string', description: 'Text to speak.' },
              voice: { type: 'string', description: 'Built-in voice name.' },
              language: { type: 'string', description: 'Target language code or name.' },
              normalize: { type: 'boolean' },
              reference_audio: { type: 'string' },
              reference_text: { type: 'string' },
              reference_language: { type: 'string' },
              x_vector_only: { type: 'boolean' },
              path: { type: 'string' }
            },
            required: ['text']
          }
        },
        language: { type: 'string', description: 'Default language for items that omit `language`.' },
        voice: { type: 'string', description: 'Default voice for items that omit `voice`.' },
        normalize: { type: 'boolean', description: 'Default normalize setting (default true).' }
      },
      required: ['items']
    },
    async handler(args) {
      const rawItems = Array.isArray(args.items) ? args.items : [];
      if (!rawItems.length) throw new PolicyError('`items` must be a non-empty array.');
      if (rawItems.length > 50) throw new PolicyError('`items` supports at most 50 speech lines per batch.');

      const prepared = [];
      const baseStamp = stamp();
      for (let i = 0; i < rawItems.length; i++) {
        const raw = rawItems[i] || {};
        const merged = {
          language: args.language,
          voice: args.voice,
          normalize: args.normalize,
          ...raw
        };
        const item = await prepareMaya2Item(merged, `maya2-batch-${baseStamp}-${i + 1}`);
        prepared.push({ index: i + 1, item });
      }

      const reporter = await createProgressReporter('maya2_tts__speak_batch');
      try {
        return await withGpuExclusive(async () => {
          const { child, port } = await startMaya2Server(300000, reporter);
          try {
            const files = [];
            for (let i = 0; i < prepared.length; i++) {
              const { index, item } = prepared[i];
              reporter.progress({
                phase: 'generating',
                progress: Math.min(95, 22 + Math.round((i / prepared.length) * 72)),
                step: index,
                total: prepared.length,
                status: `Synthesizing ${index}/${prepared.length} (${item.language})…`
              });
              const saved = await synthesizeMaya2ToFile(port, item, reporter);
              files.push({
                index,
                voice: item.voice,
                language: item.language,
                mode: item.mode,
                path: saved.rel,
                bytes: saved.bytes,
                duration_sec: saved.durationSec,
                sample_rate: saved.sampleRate
              });
            }
            reporter.progress({ phase: 'done', progress: 100, step: prepared.length, total: prepared.length, status: 'Completed' });
            return JSON.stringify({ engine: 'maya2-native', count: files.length, files }, null, 2);
          } finally {
            await killChild(child);
            activeMaya2Child = null;
          }
        }, { onLog: (line) => reporter.log(line), signal: reporter.signal, manageLlm: true });
      } finally {
        reporter.flush();
      }
    }
  }
];
