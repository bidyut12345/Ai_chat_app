/**
 * Built-in MCP server: `qwen3_asr` (Qwen3-ASR speech-to-text transcription).
 *
 * Uses `gufo.exe serve asr -m <modelDir>` (from `C:\AI\gufo\run-qwen3-asr.cmd`).
 * Runs one-shot inside `withGpuExclusive(..., { manageLlm: false })` so the LLM
 * server stays running and is never closed or restarted.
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
  parseScriptVars,
  makeAbortError,
  spawnExecutable,
  pipeLines,
  abortableSleep,
  createProgressReporter
} from './gpuMedia.js';

const execFileAsync = promisify(execFile);
const str = (v) => (typeof v === 'string' ? v : v == null ? '' : String(v));
const IS_WINDOWS = process.platform === 'win32';

const DEFAULT_ASR_SCRIPT = IS_WINDOWS ? 'C:\\AI\\gufo\\run-qwen3-asr.cmd' : '';
const DEFAULT_ASR_MODEL_DIR = process.env.RISRIGPT_ASR_MODEL_DIR ||
  (IS_WINDOWS ? 'C:\\AI\\gufo-qwen3-asr' : '');

/** Resolve gufo.exe and Qwen3-ASR model directory from Settings -> env -> default. */
export function resolveAsrConfig() {
  let gufoExe = process.env.RISRIGPT_ASR_EXE || GUFO_EXE;
  let modelDir = DEFAULT_ASR_MODEL_DIR;

  const scriptOrDir = (getSetting('asr_model_script') || '').trim() ||
    (process.env.RISRIGPT_ASR_SCRIPT || '').trim() ||
    DEFAULT_ASR_SCRIPT;

  if (!scriptOrDir || !fs.existsSync(scriptOrDir)) {
    return { gufoExe, modelDir };
  }

  let st;
  try { st = fs.statSync(scriptOrDir); } catch { return { gufoExe, modelDir }; }
  if (st.isDirectory()) {
    modelDir = scriptOrDir;
    return { gufoExe, modelDir };
  }

  const vars = parseScriptVars(scriptOrDir);
  if (vars) {
    if (vars.gufoExe) gufoExe = vars.gufoExe;
    const candidate = vars.cliModel || vars.modelDir || vars.modelLocation ||
      vars.envVars.MODEL_DIR || vars.envVars.MODEL_LOCATION;
    if (candidate) modelDir = candidate;
  }
  return { gufoExe, modelDir };
}

let activeAsrChild = null;
export function stopAsrServer() {
  if (activeAsrChild) {
    killChild(activeAsrChild).catch(() => {});
    activeAsrChild = null;
  }
}

function checkAsrReady(port) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/v1/models', timeout: 2000 }, (res) => {
      res.resume();
      resolve(res.statusCode >= 200 && res.statusCode < 300);
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => { req.destroy(); resolve(false); });
  });
}

/** Start `gufo.exe serve asr` and wait until `/v1/models` answers 200. */
async function startAsrServer({ npu = false, timeoutMs = 180000, reporter = null } = {}) {
  const { gufoExe, modelDir } = resolveAsrConfig();
  if (!gufoExe || !fs.existsSync(gufoExe)) {
    throw new PolicyError(
      `gufo ASR server not found at "${gufoExe || '(unset)'}" ` +
      `(set RISRIGPT_ASR_EXE or ASR model script in Settings).`
    );
  }
  if (!modelDir || !fs.existsSync(path.join(modelDir, 'config.json'))) {
    throw new PolicyError(
      `Qwen3-ASR model not found at "${modelDir || '(unset)'}" ` +
      `(set RISRIGPT_ASR_MODEL_DIR or ASR model script in Settings).`
    );
  }

  const port = await freePort(8081);
  const args = [
    'serve', 'asr',
    '-m', modelDir,
    '--host', '127.0.0.1',
    '--port', String(port),
    '--no-webui'
  ];
  if (npu || process.env.RISRIGPT_ASR_NPU === '1') args.push('--npu');

  reporter?.progress({ phase: 'starting', progress: 8, status: 'Starting Qwen3-ASR…' });
  reporter?.log(`[asr] Spawning ${path.basename(gufoExe)} on port ${port}…`);
  const child = spawnExecutable(gufoExe, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  activeAsrChild = child;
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
      activeAsrChild = null;
      throw makeAbortError();
    }
    if (child.exitCode !== null) {
      activeAsrChild = null;
      throw new Error(`gufo ASR server exited (code ${child.exitCode}). ${stderrTail.slice(-800)}`);
    }
    if (await checkAsrReady(port)) {
      reporter?.progress({ phase: 'ready', progress: 25, status: 'Qwen3-ASR ready' });
      reporter?.log('[asr] Qwen3-ASR ready.');
      return { child, port };
    }
    try {
      await abortableSleep(600, reporter?.signal);
    } catch (e) {
      await killChild(child);
      activeAsrChild = null;
      throw e;
    }
  }
  await killChild(child);
  activeAsrChild = null;
  throw new Error(`gufo ASR server did not become ready within ${Math.round(timeoutMs / 1000)}s. ${stderrTail.slice(-800)}`);
}

/** Load an audio file; convert non-WAV to 16 kHz mono WAV via ffmpeg if available. */
async function loadAudioForAsr(rawPath) {
  const abs = resolvePath(str(rawPath).trim(), { mustExist: true });
  const buf = fs.readFileSync(abs);
  const ext = path.extname(abs).toLowerCase();
  const isWav = buf.length >= 12 &&
    buf.toString('ascii', 0, 4) === 'RIFF' &&
    buf.toString('ascii', 8, 12) === 'WAVE';
  if (isWav) {
    return { abs, filename: path.basename(abs), bytes: buf, mime: 'audio/wav' };
  }
  try {
    const { stdout } = await execFileAsync(
      'ffmpeg',
      ['-y', '-i', abs, '-ar', '16000', '-ac', '1', '-f', 'wav', 'pipe:1'],
      { encoding: 'buffer', maxBuffer: 64 * 1024 * 1024, windowsHide: true }
    );
    return {
      abs,
      filename: `${path.basename(abs, ext)}.wav`,
      bytes: stdout,
      mime: 'audio/wav'
    };
  } catch {
    const mime = ext === '.mp3' ? 'audio/mpeg'
      : ext === '.ogg' ? 'audio/ogg'
      : ext === '.flac' ? 'audio/flac'
      : ext === '.m4a' ? 'audio/mp4'
      : 'application/octet-stream';
    return { abs, filename: path.basename(abs), bytes: buf, mime };
  }
}

/** POST multipart/form-data to `/v1/audio/transcriptions` via node:http. */
function postMultipartTranscription(port, audio, { language = '', prompt = '' } = {}, signal = null) {
  if (signal?.aborted) return Promise.reject(makeAbortError());
  const boundary = `----RiSriGPTAsr${Date.now().toString(36)}`;
  const parts = [];
  const addField = (name, value) => {
    parts.push(Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`,
      'utf8'
    ));
  };
  addField('model', 'qwen3-asr');
  if (language.trim()) addField('language', language.trim());
  if (prompt.trim()) addField('prompt', prompt.trim());

  parts.push(Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${audio.filename}"\r\nContent-Type: ${audio.mime}\r\n\r\n`,
    'utf8'
  ));
  parts.push(audio.bytes);
  parts.push(Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8'));
  const body = Buffer.concat(parts);

  return new Promise((resolve, reject) => {
    let settled = false;
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: '/v1/audio/transcriptions',
        method: 'POST',
        headers: {
          'Content-Type': `multipart/form-data; boundary=${boundary}`,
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
          const text = Buffer.concat(chunks).toString('utf8');
          if (res.statusCode !== 200) {
            let msg = text;
            try { msg = JSON.parse(text)?.error?.message || JSON.parse(text)?.detail || text; } catch {}
            reject(new Error(`ASR API ${res.statusCode}: ${String(msg).slice(0, 500)}`));
            return;
          }
          try {
            resolve(JSON.parse(text));
          } catch {
            resolve({ text });
          }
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

function saveTranscriptIfRequested(savePath, text) {
  const rel = str(savePath).trim();
  if (!rel) return null;
  const abs = resolvePath(rel, { mustExist: false });
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, str(text), 'utf8');
  return rel;
}

export const asrTools = [
  {
    name: 'transcribe_audio',
    readOnlyHint: true,
    description:
      'Transcribe speech from an audio file using Qwen3-ASR via `gufo serve asr`. ' +
      'Supports WAV (and MP3/M4A/OGG/FLAC via ffmpeg if installed), optional `language`, ' +
      'and optional `prompt` (domain terms/context). Runs alongside the LLM server without stopping it.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Path to the audio file (relative to the chat folder or absolute).' },
        language: { type: 'string', description: 'Optional spoken language hint (e.g. English, Chinese, Japanese). Omit for auto-detection.' },
        prompt: { type: 'string', description: 'Optional context prompt or domain terms to bias recognition.' },
        save_text_path: { type: 'string', description: 'Optional path in the chat folder to save the transcript as a .txt file.' },
        npu: { type: 'boolean', description: 'Set true to run Qwen3-ASR on XDNA NPU (--npu).' }
      },
      required: ['path']
    },
    async handler(args) {
      const rawPath = str(args.path).trim();
      if (!rawPath) throw new PolicyError('`path` is required.');
      const audio = await loadAudioForAsr(rawPath);
      const language = str(args.language).trim();
      const prompt = str(args.prompt).trim();
      const reporter = await createProgressReporter('transcribe_audio');
      try {
        return await withGpuExclusive(async () => {
          const { child, port } = await startAsrServer({ npu: args.npu === true, reporter });
          try {
            reporter.progress({ phase: 'transcribing', progress: 45, status: `Transcribing ${audio.filename}…` });
            reporter.log(`[asr] POST /v1/audio/transcriptions (${audio.filename})…`);
            const out = await postMultipartTranscription(port, audio, { language, prompt }, reporter.signal);
            const transcript = str(out?.text ?? '');
            const savedPath = saveTranscriptIfRequested(args.save_text_path, transcript);
            reporter.progress({ phase: 'done', progress: 100, status: 'Completed' });
            return JSON.stringify({
              path: rawPath,
              text: transcript,
              ...(out?.language ? { language: out.language } : {}),
              ...(savedPath ? { saved_text_path: savedPath } : {})
            }, null, 2);
          } finally {
            await killChild(child);
            activeAsrChild = null;
          }
        }, { onLog: (line) => reporter.log(line), signal: reporter.signal, manageLlm: false });
      } finally {
        reporter.flush();
      }
    }
  },
  {
    name: 'transcribe_batch',
    readOnlyHint: true,
    description:
      'Transcribe multiple audio files in a single Qwen3-ASR session without reloading the model or stopping the LLM server. ' +
      'Pass `items` ([{ path, language?, prompt?, save_text_path? }]) or `paths` ([string]).',
    inputSchema: {
      type: 'object',
      properties: {
        items: {
          type: 'array',
          description: 'Audio files to transcribe.',
          items: {
            type: 'object',
            properties: {
              path: { type: 'string' },
              language: { type: 'string' },
              prompt: { type: 'string' },
              save_text_path: { type: 'string' }
            },
            required: ['path']
          }
        },
        paths: {
          type: 'array',
          description: 'Shorthand list of audio file paths when all share the same options.',
          items: { type: 'string' }
        },
        language: { type: 'string', description: 'Default language hint for items that omit `language`.' },
        prompt: { type: 'string', description: 'Default context prompt for items that omit `prompt`.' },
        npu: { type: 'boolean', description: 'Set true to run Qwen3-ASR on XDNA NPU (--npu).' }
      }
    },
    async handler(args) {
      const rawItems = Array.isArray(args.items) && args.items.length
        ? args.items
        : Array.isArray(args.paths)
          ? args.paths.map((p) => ({ path: p }))
          : [];
      if (!rawItems.length) throw new PolicyError('`items` or `paths` must be a non-empty array.');

      const prepared = [];
      for (const item of rawItems) {
        const p = str(item?.path).trim();
        if (!p) throw new PolicyError('Every batch item requires `path`.');
        const audio = await loadAudioForAsr(p);
        prepared.push({
          rawPath: p,
          audio,
          language: str(item.language ?? args.language ?? '').trim(),
          prompt: str(item.prompt ?? args.prompt ?? '').trim(),
          saveTextPath: str(item.save_text_path ?? '').trim()
        });
      }

      const reporter = await createProgressReporter('transcribe_batch');
      try {
        return await withGpuExclusive(async () => {
          const { child, port } = await startAsrServer({ npu: args.npu === true, reporter });
          try {
            const results = [];
            for (let i = 0; i < prepared.length; i++) {
              const item = prepared[i];
              reporter.progress({
                phase: 'transcribing',
                progress: Math.min(95, 25 + Math.round((i / prepared.length) * 70)),
                status: `Transcribing ${i + 1}/${prepared.length}: ${item.audio.filename}`
              });
              const out = await postMultipartTranscription(
                port,
                item.audio,
                { language: item.language, prompt: item.prompt },
                reporter.signal
              );
              const transcript = str(out?.text ?? '');
              const savedPath = saveTranscriptIfRequested(item.saveTextPath, transcript);
              results.push({
                index: i + 1,
                path: item.rawPath,
                text: transcript,
                ...(out?.language ? { language: out.language } : {}),
                ...(savedPath ? { saved_text_path: savedPath } : {})
              });
            }
            reporter.progress({ phase: 'done', progress: 100, status: 'Completed' });
            return JSON.stringify({ count: results.length, transcripts: results }, null, 2);
          } finally {
            await killChild(child);
            activeAsrChild = null;
          }
        }, { onLog: (line) => reporter.log(line), signal: reporter.signal, manageLlm: false });
      } finally {
        reporter.flush();
      }
    }
  }
];
