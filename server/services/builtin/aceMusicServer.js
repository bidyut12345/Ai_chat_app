/**
 * Built-in MCP server: `acemusic` (ACE-Music V1 Flash music generation).
 *
 * Uses `gufo.exe serve tts --model <modelDir>` (configured via
 * `C:\AI\gufo\start_music_ui.ps1` / `C:\AI\gufo-acemusic-v1-Models`).
 *
 * Every generation call runs inside `withGpuExclusive(..., { manageLlm: true })`:
 * closes the running LLM server to free VRAM, starts `gufo.exe serve tts`,
 * calls `POST /v1/audio/speech` via `node:http`, saves the `.wav` track into
 * the chat folder, kills the ACE-Music server, and restarts the LLM server.
 */
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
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
import {
  postJsonBinary,
  parseWavBuffer,
  optionalNum,
  defaultOutPath
} from './ttsServer.js';

const str = (v) => (typeof v === 'string' ? v : v == null ? '' : String(v));
const IS_WINDOWS = process.platform === 'win32';

const DEFAULT_ACEMUSIC_SCRIPT = IS_WINDOWS ? 'C:\\AI\\gufo\\start_music_ui.ps1' : '';
const DEFAULT_ACEMUSIC_MODEL_DIR = IS_WINDOWS ? 'C:\\AI\\gufo-acemusic-v1-Models' : '';

const REQUIRED_MODEL_FILES = [
  ['lm', 'config.json'],
  ['lm', 'loop', 'config.json'],
  ['lm', 'loop', 'weights.safetensors'],
  ['dit', 'config.json'],
  ['dit', 'weights.safetensors'],
  ['decoder', 'config.json'],
  ['decoder', 'weights.safetensors']
];

/**
 * Resolve gufo.exe and ACE-Music V1 model directory from Settings -> env -> default.
 */
export function resolveAceMusicConfig() {
  const explicitExe = (process.env.RISRIGPT_ACEMUSIC_EXE || '').trim();
  const explicitModelDir = (process.env.RISRIGPT_ACEMUSIC_MODEL_DIR || '').trim();
  const savedScript = (getSetting('acemusic_model_script') || '').trim();
  const envScript = (process.env.RISRIGPT_ACEMUSIC_SCRIPT || '').trim();

  let gufoExe = explicitExe || GUFO_EXE;
  let modelDir = explicitModelDir || DEFAULT_ACEMUSIC_MODEL_DIR;

  const scriptOrDir = savedScript || envScript || DEFAULT_ACEMUSIC_SCRIPT;
  if (!scriptOrDir || !fs.existsSync(scriptOrDir)) {
    return { gufoExe, modelDir, scriptPath: scriptOrDir };
  }

  let st;
  try { st = fs.statSync(scriptOrDir); } catch {
    return { gufoExe, modelDir, scriptPath: scriptOrDir };
  }

  if (st.isDirectory()) {
    modelDir = scriptOrDir;
    return { gufoExe, modelDir, scriptPath: '' };
  }

  const vars = parseScriptVars(scriptOrDir);
  if (!explicitExe && vars?.gufoExe) {
    gufoExe = vars.gufoExe;
  }

  let psModelDir = '';
  try {
    const text = fs.readFileSync(scriptOrDir, 'utf8');
    const m = /\$ModelDir\s*=\s*["']([^"']+)["']/i.exec(text);
    if (m) psModelDir = m[1].trim();
  } catch { /* ignore */ }

  const isUnexpanded = (s) =>
    /%[A-Za-z_][A-Za-z0-9_]*%|\$(?:env:)?(?:\{[A-Za-z_][A-Za-z0-9_]*\}|[A-Za-z_][A-Za-z0-9_]*)/i.test(String(s || ''));
  const candidates = [
    vars?.modelDir,
    vars?.modelLocation,
    vars?.cliModel,
    vars?.envVars?.MODEL_DIR,
    vars?.envVars?.MODEL_LOCATION,
    psModelDir
  ];
  const candidate = candidates.find((v) => v && !isUnexpanded(v)) || '';
  if (candidate && (!explicitModelDir || savedScript || envScript)) {
    modelDir = candidate;
  }
  return { gufoExe, modelDir, scriptPath: scriptOrDir };
}

/** Verify the directory matches ACE-Music V1 Flash layout (mirrors LooksLikeAceMusicV1Flash). */
export function isAceMusicModelDir(dir) {
  if (!dir || !fs.existsSync(dir)) return false;
  return REQUIRED_MODEL_FILES.every((parts) => {
    const full = path.join(dir, ...parts);
    try {
      return fs.existsSync(full) && fs.statSync(full).isFile();
    } catch {
      return false;
    }
  });
}

let activeAceMusicChild = null;
export function stopAceMusicServer() {
  if (activeAceMusicChild) {
    killChild(activeAceMusicChild).catch(() => {});
    activeAceMusicChild = null;
  }
}

function buildAceMusicEnv(gufoExe) {
  const env = { ...process.env };
  if (!IS_WINDOWS) return env;
  const binDir = gufoExe ? path.dirname(path.resolve(gufoExe)) : '';
  const extra = [binDir];
  if (fs.existsSync('C:\\TheRock\\build\\bin')) {
    extra.push('C:\\TheRock\\build\\bin');
  }
  const curPath = env.PATH || env.Path || '';
  env.PATH = [...extra.filter(Boolean), curPath].filter(Boolean).join(path.delimiter);
  return env;
}

function checkModelsReady(port) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/v1/models', timeout: 2000 }, (res) => {
      const chunks = [];
      res.on('data', (d) => chunks.push(d));
      res.on('end', () => {
        if ((res.statusCode || 0) < 200 || (res.statusCode || 0) >= 300) {
          resolve({ ready: false, modelId: '' });
          return;
        }
        let modelId = 'ace-music-v1-flash';
        try {
          const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          const first = parsed?.data?.[0]?.id;
          if (first) modelId = String(first);
        } catch { /* keep default */ }
        resolve({ ready: true, modelId });
      });
    });
    req.on('error', () => resolve({ ready: false, modelId: '' }));
    req.on('timeout', () => { req.destroy(); resolve({ ready: false, modelId: '' }); });
  });
}

async function startAceMusicServer(timeoutMs = 300000, reporter = null) {
  const { gufoExe, modelDir } = resolveAceMusicConfig();
  if (!gufoExe || !fs.existsSync(gufoExe)) {
    throw new PolicyError(
      `gufo executable not found at "${gufoExe || '(unset)'}" ` +
      `(set RISRIGPT_ACEMUSIC_EXE or ACE-Music script in Settings).`
    );
  }
  if (!isAceMusicModelDir(modelDir)) {
    throw new PolicyError(
      `ACE-Music V1 model directory not found or incomplete at "${modelDir || '(unset)'}" ` +
      `(set RISRIGPT_ACEMUSIC_MODEL_DIR or ACE-Music script in Settings).`
    );
  }

  const port = await freePort(8095);
  const args = [
    'serve',
    '--host', '127.0.0.1',
    '--port', String(port),
    '--no-webui',
    'tts',
    '--model', modelDir
  ];

  reporter?.progress({ phase: 'starting', progress: 8, status: 'Starting ACE-Music V1 server…' });
  reporter?.log(`[acemusic] Spawning ${path.basename(gufoExe)} on port ${port}…`);

  const child = spawnExecutable(gufoExe, args, {
    env: buildAceMusicEnv(gufoExe),
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true
  });
  activeAceMusicChild = child;
  setActiveGpuChild(child);

  let stderrTail = '';
  const onLine = (line) => {
    reporter?.log(line);
    const p = parseProgressFromLine(line);
    if (p && p.progress != null) {
      const scaled = Math.min(94, Math.max(18, Math.round(18 + p.progress * 0.74)));
      reporter?.progress({
        phase: 'generating',
        progress: scaled,
        status: `Generating music (${p.progress}%)`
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
      activeAceMusicChild = null;
      throw makeAbortError();
    }
    if (child.exitCode !== null) {
      activeAceMusicChild = null;
      throw new Error(`gufo ACE-Music server exited (code ${child.exitCode}). ${stderrTail.slice(-800)}`);
    }
    const status = await checkModelsReady(port);
    if (status.ready) {
      reporter?.progress({ phase: 'ready', progress: 20, status: `ACE-Music V1 ready (${status.modelId})` });
      reporter?.log(`[acemusic] Ready (${status.modelId}).`);
      return { child, port, modelName: status.modelId };
    }
    try {
      await abortableSleep(1000, reporter?.signal);
    } catch (e) {
      await killChild(child);
      activeAceMusicChild = null;
      throw e;
    }
  }
  await killChild(child);
  activeAceMusicChild = null;
  throw new Error(`gufo ACE-Music server did not become ready within ${Math.round(timeoutMs / 1000)}s. ${stderrTail.slice(-800)}`);
}

function buildAceMusicItem(args, fallbackOutPrefix) {
  const rawStyle = str(args.prompt || args.style || args.instructions).trim();
  const lyrics = str(args.lyrics).trim();
  const instrumental = args.instrumental === true || !lyrics;

  const bpm = optionalNum(args.bpm, 40, 240);
  let style = rawStyle || 'melodic expressive music';
  if (bpm !== undefined && !/\bbpm\b/i.test(style)) {
    style = rawStyle ? `${rawStyle}, ${Math.round(bpm)} bpm` : `${Math.round(bpm)} bpm`;
  }

  const input = instrumental ? '[Instrumental]' : lyrics;
  if (Buffer.byteLength(input, 'utf8') > 16000) {
    throw new PolicyError('Lyrics exceed maximum length (16000 UTF-8 bytes).');
  }

  const language = str(args.language || 'auto').trim().toLowerCase() || 'auto';
  const rawSeed = optionalNum(args.seed, 0, 4294967295, true);
  const seed = rawSeed !== undefined ? rawSeed : Math.floor(Math.random() * 2147483647);

  const duration = optionalNum(args.duration ?? args.duration_seconds, 5, 600);
  const payload = {
    input,
    instructions: style,
    language,
    response_format: 'wav',
    seed
  };
  if (duration !== undefined) {
    // gufo's ACE-Music provider treats max_new_tokens === 3000 as an unset sentinel.
    let tokens = Math.round(duration * 25);
    if (tokens === 3000) tokens = 3001;
    payload.max_new_tokens = Math.min(15000, Math.max(125, tokens));
  }

  const temp = optionalNum(args.temperature, 0.01, 5);
  if (temp !== undefined) payload.temperature = temp;
  const topK = optionalNum(args.top_k, 0, 10000, true);
  if (topK !== undefined) payload.top_k = topK;
  const topP = optionalNum(args.top_p, 0.01, 1);
  if (topP !== undefined) payload.top_p = topP;
  const repPen = optionalNum(args.repetition_penalty, 0.1, 10);
  if (repPen !== undefined) payload.repetition_penalty = repPen;

  const outRel = defaultOutPath(fallbackOutPrefix, args.path);
  return {
    payload,
    outRel,
    style,
    bpm: bpm !== undefined ? Math.round(bpm) : null,
    instrumental,
    language,
    seed,
    requestedDuration: duration ?? null
  };
}

async function generateMusicToFile(port, modelName, item, reporter = null) {
  reporter?.log(`[acemusic] POST /v1/audio/speech (seed=${item.seed}, instrumental=${item.instrumental}, lang=${item.language})…`);
  const wavBuf = await postJsonBinary(
    port,
    '/v1/audio/speech',
    { ...item.payload, model: modelName },
    reporter?.signal,
    'ACE-Music API'
  );

  let sampleRate = 48000;
  let durationSec = 0;
  try {
    const parsed = parseWavBuffer(wavBuf);
    sampleRate = parsed.sampleRate;
    const channels = Math.max(1, parsed.channels || 1);
    const bytesPerSample = Math.max(1, (parsed.bitsPerSample || 16) / 8);
    durationSec = sampleRate > 0 ? parsed.pcm.length / (channels * bytesPerSample * sampleRate) : 0;
  } catch {
    durationSec = sampleRate > 0 ? Math.max(0, wavBuf.length - 44) / 2 / sampleRate : 0;
  }

  const normalizedRel = /\.wav$/i.test(item.outRel) ? item.outRel : `${item.outRel}.wav`;
  const abs = resolvePath(normalizedRel, { mustExist: false });
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, wavBuf);

  return {
    rel: normalizedRel,
    abs,
    bytes: wavBuf.length,
    durationSec: Number(durationSec.toFixed(2)),
    sampleRate
  };
}

export const aceMusicTools = [
  {
    name: 'get_status',
    readOnlyHint: true,
    description:
      'Inspect ACE-Music V1 Flash installation status, model directory, and capabilities without stopping the LLM server.',
    inputSchema: { type: 'object', properties: {} },
    async handler() {
      const cfg = resolveAceMusicConfig();
      const installed = isAceMusicModelDir(cfg.modelDir);
      return JSON.stringify({
        installed,
        model: 'ace-music-v1-flash',
        gufo_exe: cfg.gufoExe,
        gufo_found: !!(cfg.gufoExe && fs.existsSync(cfg.gufoExe)),
        model_dir: cfg.modelDir,
        script_path: cfg.scriptPath || null,
        supports_lyrics: true,
        supports_instrumental: true,
        duration_range_sec: [5, 600],
        bpm_range: [40, 240]
      }, null, 2);
    }
  },
  {
    name: 'generate_music',
    destructive: true,
    description:
      'Generate a full song or instrumental music track using ACE-Music V1 Flash (`gufo serve tts`). ' +
      'Supports style/instrumentation instructions (`prompt`), optional song `lyrics` (omit or set `instrumental: true` for instrumental), ' +
      '`duration` (5-600s), `bpm` (40-240), `language`, and `seed`. ' +
      'Closes the LLM server to free VRAM, saves the `.wav` file into the chat folder, and restarts the LLM server.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'Music style, mood, genre, instrumentation, and vocal description (e.g. "Warm acoustic folk-pop, fingerpicked guitar, soft shaker, expressive male vocals").' },
        style: { type: 'string', description: 'Alias for `prompt`.' },
        instructions: { type: 'string', description: 'Alias for `prompt`.' },
        lyrics: { type: 'string', description: 'Optional structured song lyrics (e.g. "[Verse 1]\\n...\\n[Chorus]\\n..."). Omit or leave empty for instrumental.' },
        instrumental: { type: 'boolean', description: 'Force instrumental track (default true when `lyrics` is empty).' },
        duration: { type: 'number', description: 'Optional target duration in seconds (5-600; auto-planned by LM when omitted).' },
        duration_seconds: { type: 'number', description: 'Alias for `duration`.' },
        bpm: { type: 'number', description: 'Optional tempo hint in BPM (40-240).' },
        language: { type: 'string', description: 'Vocal language code/name (default "auto").' },
        seed: { type: 'number', description: 'Non-negative integer RNG seed for reproducibility.' },
        temperature: { type: 'number', description: 'Sampling temperature (>0).' },
        top_k: { type: 'number', description: 'Top-k sampling.' },
        top_p: { type: 'number', description: 'Top-p sampling (0-1].' },
        repetition_penalty: { type: 'number', description: 'Repetition penalty.' },
        path: { type: 'string', description: 'Output WAV path relative to chat folder. Default: ai_audio/music-<timestamp>.wav.' }
      }
    },
    async handler(args = {}) {
      const item = buildAceMusicItem(args, `music-${stamp()}`);
      const reporter = await createProgressReporter('acemusic__generate_music');
      try {
        return await withGpuExclusive(async () => {
          const { child, port, modelName } = await startAceMusicServer(300000, reporter);
          try {
            reporter.progress({ phase: 'generating', progress: 25, status: 'Generating music with ACE-Music V1…' });
            const saved = await generateMusicToFile(port, modelName, item, reporter);
            reporter.progress({ phase: 'done', progress: 100, status: 'Completed' });
            return JSON.stringify({
              model: modelName,
              path: saved.rel,
              bytes: saved.bytes,
              duration_sec: saved.durationSec,
              sample_rate: saved.sampleRate,
              seed: item.seed,
              style: item.style,
              bpm: item.bpm,
              instrumental: item.instrumental,
              language: item.language
            }, null, 2);
          } finally {
            await killChild(child);
            activeAceMusicChild = null;
          }
        }, { onLog: (line) => reporter.log(line), signal: reporter.signal, manageLlm: true });
      } finally {
        reporter.flush();
      }
    }
  },
  {
    name: 'generate_music_batch',
    destructive: true,
    description:
      'Generate up to 20 music tracks using ACE-Music V1 Flash in a single GPU session. ' +
      'Closes the LLM server once, generates all WAV tracks, and restarts the LLM server once done.',
    inputSchema: {
      type: 'object',
      properties: {
        items: {
          type: 'array',
          minItems: 1,
          maxItems: 20,
          description: 'List of music generation requests.',
          items: {
            type: 'object',
            properties: {
              prompt: { type: 'string' },
              style: { type: 'string' },
              lyrics: { type: 'string' },
              instrumental: { type: 'boolean' },
              duration: { type: 'number' },
              bpm: { type: 'number' },
              language: { type: 'string' },
              seed: { type: 'number' },
              path: { type: 'string' }
            }
          }
        },
        language: { type: 'string', description: 'Default vocal language for items.' },
        bpm: { type: 'number', description: 'Default BPM hint for items.' },
        duration: { type: 'number', description: 'Default duration in seconds for items.' }
      },
      required: ['items']
    },
    async handler(args = {}) {
      const rawItems = Array.isArray(args.items) ? args.items : [];
      if (!rawItems.length) throw new PolicyError('`items` must be a non-empty array.');
      if (rawItems.length > 20) throw new PolicyError('`items` supports at most 20 music tracks per batch.');

      const baseStamp = stamp();
      const prepared = rawItems.map((raw, idx) => {
        const merged = {
          language: args.language,
          bpm: args.bpm,
          duration: args.duration,
          ...(raw || {})
        };
        return {
          index: idx + 1,
          item: buildAceMusicItem(merged, `music-batch-${baseStamp}-${idx + 1}`)
        };
      });

      const reporter = await createProgressReporter('acemusic__generate_music_batch');
      try {
        return await withGpuExclusive(async () => {
          const { child, port, modelName } = await startAceMusicServer(300000, reporter);
          try {
            const files = [];
            for (let i = 0; i < prepared.length; i++) {
              const { index, item } = prepared[i];
              reporter.progress({
                phase: 'generating',
                progress: Math.min(95, 22 + Math.round((i / prepared.length) * 72)),
                step: index,
                total: prepared.length,
                status: `Generating track ${index}/${prepared.length}…`
              });
              const saved = await generateMusicToFile(port, modelName, item, reporter);
              files.push({
                index,
                model: modelName,
                path: saved.rel,
                bytes: saved.bytes,
                duration_sec: saved.durationSec,
                sample_rate: saved.sampleRate,
                seed: item.seed,
                style: item.style,
                bpm: item.bpm,
                instrumental: item.instrumental,
                language: item.language
              });
            }
            reporter.progress({ phase: 'done', progress: 100, step: prepared.length, total: prepared.length, status: 'Completed' });
            return JSON.stringify({ model: modelName, count: files.length, files }, null, 2);
          } finally {
            await killChild(child);
            activeAceMusicChild = null;
          }
        }, { onLog: (line) => reporter.log(line), signal: reporter.signal, manageLlm: true });
      } finally {
        reporter.flush();
      }
    }
  }
];
