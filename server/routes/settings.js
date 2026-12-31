import { Router } from 'express';
import path from 'node:path';
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { db, getAllSettings, getSetting, setSetting } from '../db.js';
import { listModels, runtimeConfig, REASONING_EFFORTS } from '../services/openai.js';
import { policySnapshot } from '../services/builtin/policy.js';
import { clearGlobalPythonCache } from '../services/builtin/pythonEnv.js';
import { requireAdmin } from '../services/auth.js';
import { launchLlmServer, stopLlmServer, getLlmLogs, subscribeLlmLogs, clearLlmLogs } from '../services/builtin/gpuMedia.js';
import { getSystemMetrics } from '../services/systemMetrics.js';
import { prepareSelfRestart, triggerSelfRestart } from '../services/selfRestart.js';

const router = Router();

const EDITABLE_KEYS = [
  'api_base_url',
  'api_key',
  'model',
  'temperature',
  'max_tokens',
  'max_tool_rounds',
  'builtin_shell_timeout',
  'builtin_python_executable',
  'aitemp_root',
  'llm_model_script',
  'image_model_script',
  'ming_image_model_script',
  'video_model_script',
  'tts_model_script',
  'maya2_tts_model_script',
  'acemusic_model_script',
  'asr_model_script',
  'reasoning_effort',
  'context_window',
  'context_compress_at',
  'context_keep',
  'allow_registration'
];

/** Never leak the full API key to the UI (or in a PUT echo). */
function maskSettings(all) {
  const masked = { ...all };
  delete masked.api_key_masked;
  if (masked.api_key) {
    const k = masked.api_key;
    masked.api_key_masked = k.length > 8 ? `${k.slice(0, 4)}…${k.slice(-4)}` : '••••';
  }
  delete masked.api_key;
  return masked;
}

// GET /api/settings
router.get('/', (req, res) => {
  res.json(maskSettings(getAllSettings()));
});

// GET /api/settings/tool-policy -> defaults applied to a new chat. Each chat
// carries its own copy of these switches (see PATCH /api/conversations/:id).
router.get('/tool-policy', (req, res) => {
  res.json({
    ...policySnapshot(null),
    note: 'Every chat has its own working folder, approval mode and access scope. Change them above the message box.'
  });
});

// PUT /api/settings  { api_base_url, api_key, model, temperature, max_tokens, max_tool_rounds, ... }  (admin)
router.put('/', requireAdmin, (req, res) => {
  const body = req.body || {};
  const changed = [];
  for (const key of EDITABLE_KEYS) {
    if (!(key in body)) continue;
    let value = body[key];
    if (key === 'api_base_url') {
      value = String(value || '').trim().replace(/\/+$/, '');
      if (!value) return res.status(400).json({ error: 'api_base_url cannot be empty' });
      if (!/^https?:\/\//i.test(value)) {
        return res.status(400).json({ error: 'api_base_url must start with http:// or https://' });
      }
      // Tolerate users pasting the full endpoint or omitting /v1.
      if (!/\/v\d/i.test(value) && !/\/chat\/completions$/i.test(value)) {
        value = `${value}/v1`;
      }
    }
    if (key === 'temperature' && value !== '' && Number.isNaN(Number(value))) {
      return res.status(400).json({ error: 'temperature must be a number' });
    }
    if (key === 'builtin_shell_timeout') {
      const n = Number(value);
      if (value === '' || Number.isNaN(n) || n < 1 || n > 3600) {
        return res.status(400).json({ error: 'builtin_shell_timeout must be a number of seconds between 1 and 3600' });
      }
      value = String(Math.round(n));
    }
    if (key === 'builtin_python_executable') {
      const raw = String(value || '').trim();
      if (/[\x00\r\n]/.test(raw)) {
        return res.status(400).json({ error: 'builtin_python_executable contains invalid characters' });
      }
      value = raw;
      clearGlobalPythonCache();
    }
    if (key === 'aitemp_root') {
      const raw = String(value || '').trim();
      if (raw && !path.isAbsolute(raw)) {
        return res.status(400).json({ error: 'aitemp_root must be an absolute path (e.g. C:\\aitemp)' });
      }
      value = raw;
    }
    if (key === 'llm_model_script' || key === 'image_model_script' || key === 'ming_image_model_script' || key === 'video_model_script' || key === 'tts_model_script' || key === 'maya2_tts_model_script' || key === 'acemusic_model_script' || key === 'asr_model_script') {
      const raw = String(value || '').trim();
      if (raw && !path.isAbsolute(raw)) {
        return res.status(400).json({ error: `${key} must be an absolute path` });
      }
      value = raw;
    }
    if (key === 'reasoning_effort') {
      const v = String(value ?? 'auto').trim().toLowerCase();
      if (!REASONING_EFFORTS.includes(v)) {
        return res.status(400).json({ error: `reasoning_effort must be one of: ${REASONING_EFFORTS.join(', ')}` });
      }
      value = v;
    }
    if (key === 'context_window') {
      const raw = String(value ?? '').trim();
      if (raw) {
        const n = Number(raw);
        if (!Number.isInteger(n) || n < 512) {
          return res.status(400).json({ error: 'context_window must be a whole number of tokens (≥ 512) or blank' });
        }
        value = String(n);
      } else {
        value = '';
      }
    }
    if (key === 'context_compress_at' || key === 'context_keep') {
      const raw = String(value ?? '').trim();
      if (raw) {
        const n = Number(raw);
        if (!Number.isInteger(n) || n < 512) {
          return res.status(400).json({ error: `${key} must be a whole number of tokens (≥ 512) or blank to disable` });
        }
        value = String(n);
      } else {
        value = '';
      }
    }
    if (key === 'allow_registration') {
      const v = value === true || value === 1 ? '1' : value === false || value === 0 ? '0' : String(value ?? '').trim();
      if (v !== '0' && v !== '1') {
        return res.status(400).json({ error: 'allow_registration must be 0 (closed) or 1 (open)' });
      }
      value = v;
    }
    setSetting(key, value);
    changed.push(key);
  }
  if (changed.includes('model')) {
    // Clear per-chat model snapshots so existing conversations follow the updated Settings model.
    db.prepare('UPDATE conversations SET model = NULL WHERE model IS NOT NULL').run();
  }
  res.json({ ok: true, changed, settings: maskSettings(getAllSettings()), tool_policy: policySnapshot() });
});

/** Ping a model server and list its models. Never returns the API key. */
async function pingServer(cfg, timeoutMs = 15000) {
  const r = await fetch(`${cfg.baseUrl}/models`, {
    headers: cfg.apiKey ? { Authorization: `Bearer ${cfg.apiKey}` } : {},
    signal: AbortSignal.timeout(timeoutMs)
  });
  const text = await r.text().catch(() => '');
  let models = [];
  try {
    const j = JSON.parse(text);
    models = (j.data || j.models || []).map((m) => m.id || m.name).filter(Boolean);
  } catch {
    /* not JSON, still a valid ping */
  }
  return { ok: r.ok, status: r.status, baseUrl: cfg.baseUrl, modelCount: models.length, models: models.slice(0, 50) };
}

// GET /api/settings/health -> sidebar "N models online" pill. Any signed-in
// user may check the shared server (the chat cannot work without it), but this
// only reads the stored config: unlike POST /test it accepts no overrides, so
// it cannot be used to make the server probe arbitrary hosts.
router.get('/health', async (req, res) => {
  const cfg = runtimeConfig({});
  try {
    res.json(await pingServer(cfg, 3000));
  } catch (e) {
    res.json({ ok: false, baseUrl: cfg.baseUrl, error: e.message });
  }
});

// POST /api/settings/test  -> ping the configured server (optionally with unsaved overrides)  (admin)
router.post('/test', requireAdmin, async (req, res) => {
  const b = req.body || {};
  const cfg = runtimeConfig({
    baseUrl: b.api_base_url ?? b.baseUrl,
    apiKey: b.api_key ?? b.apiKey,
    model: b.model
  });
  try {
    res.json(await pingServer(cfg));
  } catch (e) {
    res.status(200).json({ ok: false, baseUrl: cfg.baseUrl, error: e.message });
  }
});

// GET /api/settings/models -> model ids from the configured server
router.get('/models', async (req, res) => {
  const cfg = runtimeConfig({});
  try {
    const models = await listModels(cfg);
    res.json({ baseUrl: cfg.baseUrl, models, current: getSetting('model') });
  } catch (e) {
    res.status(502).json({ error: e.message, baseUrl: cfg.baseUrl });
  }
});

const DEFAULT_RESTART_SCRIPT = 'C:\\AI\\gufo-build-start.cmd';

// POST /api/settings/restart-ai-server -> starts LLM launcher hidden and pipes output into app terminal (admin)
router.post('/restart-ai-server', requireAdmin, async (req, res) => {
  const scriptPath = (getSetting('llm_model_script') || '').trim() ||
    process.env.RISRIGPT_AI_RESTART_SCRIPT ||
    DEFAULT_RESTART_SCRIPT;
  if (!fs.existsSync(scriptPath)) {
    return res.status(404).json({ error: `Restart script not found at ${scriptPath}` });
  }

  try {
    await launchLlmServer(scriptPath);
    res.json({ ok: true, message: `Executed ${path.basename(scriptPath)} (hidden in app terminal)` });
  } catch (e) {
    res.status(500).json({ error: `Failed to execute restart script: ${e.message}` });
  }
});

// POST /api/settings/stop-ai-server -> stops the running LLM server (admin)
router.post('/stop-ai-server', requireAdmin, async (req, res) => {
  try {
    await stopLlmServer();
    res.json({ ok: true, message: 'LLM server stopped' });
  } catch (e) {
    res.status(500).json({ error: `Failed to stop LLM server: ${e.message}` });
  }
});

// POST /api/settings/restart-self -> gracefully restarts the RiSriGPT server itself (admin)
router.post('/restart-self', requireAdmin, async (req, res) => {
  const force = !!(req.body && req.body.force);
  let plan;
  try {
    plan = await prepareSelfRestart({ force });
  } catch (e) {
    return res.status(500).json({ error: `Failed to restart RiSriGPT: ${e.message}` });
  }
  if (plan.already_restarting) {
    return res.status(409).json({
      error: 'RiSriGPT is already restarting…',
      restarting: true,
      boot_id: plan.boot_id,
      pid: plan.pid
    });
  }
  if (plan.conflict) {
    const parts = [];
    if (plan.active_runs > 0) parts.push(`${plan.active_runs} active chat run${plan.active_runs === 1 ? '' : 's'}`);
    if (plan.active_tasks > 0) parts.push(`${plan.active_tasks} background task${plan.active_tasks === 1 ? '' : 's'}`);
    return res.status(409).json({
      error: `${parts.join(' and ')} currently running. Confirm to force restart.`,
      needs_confirm: true,
      active_runs: plan.active_runs,
      active_tasks: plan.active_tasks
    });
  }

  let kicked = false;
  const kick = () => {
    if (kicked) return;
    kicked = true;
    triggerSelfRestart({ exitCode: plan.exitCode ?? 0, delayMs: 120 });
  };
  res.once('finish', kick);
  res.once('close', kick);
  setTimeout(kick, 500).unref?.();

  res.json({
    ok: true,
    message: 'Restarting RiSriGPT server…',
    mode: plan.mode,
    boot_id: plan.boot_id,
    pid: plan.pid,
    restarting: true
  });
});

// GET /api/settings/system-metrics -> live CPU / RAM / GPU / VRAM utilization
router.get('/system-metrics', async (req, res) => {
  try {
    res.json(await getSystemMetrics());
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// GET /api/settings/llm-logs -> snapshot of integrated LLM terminal logs
router.get('/llm-logs', (req, res) => {
  res.json(getLlmLogs());
});

// POST /api/settings/llm-logs/clear -> clear integrated LLM terminal buffer (admin)
router.post('/llm-logs/clear', requireAdmin, (req, res) => {
  clearLlmLogs();
  res.json({ ok: true });
});

// GET /api/settings/llm-logs/stream -> live SSE stream of LLM terminal logs
router.get('/llm-logs/stream', (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();

  const writeSse = (event, data) => {
    if (res.writableEnded || res.destroyed) return;
    try { res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); } catch {}
  };

  writeSse('snapshot', getLlmLogs());
  const unsub = subscribeLlmLogs((line) => writeSse('log', { line }));
  const hb = setInterval(() => {
    if (!res.writableEnded && !res.destroyed) {
      try { res.write(': ping\n\n'); } catch {}
    }
  }, 15000);
  hb.unref?.();

  req.on('close', () => {
    clearInterval(hb);
    unsub();
    if (!res.writableEnded) res.end();
  });
});

export default router;
