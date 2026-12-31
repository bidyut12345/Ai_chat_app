/**
 * Tests MiniMax H3 prompt-guide instructions/schemas and end-to-end
 * live video progress + terminal log streaming + mid-flight cancellation.
 *
 * Does NOT disturb any running port-3000 server or live LLM server
 * (runs against scratch ports, temp DB, and RISRIGPT_LLM_MANAGE=0).
 *
 * Run: node test/video-progress-and-prompt.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'risrigpt-vp-test-'));
const dbPath = path.join(tmpDir, 'test.db');
const workDir = path.join(tmpDir, 'workspace');
const modelDir = path.join(tmpDir, 'minimax-model');
const jobsDir = path.join(tmpDir, 'jobs');
const manifestPath = path.join(modelDir, 'manifest.json');
const deleteLogPath = path.join(tmpDir, 'delete-calls.log');

fs.mkdirSync(workDir, { recursive: true });
fs.mkdirSync(modelDir, { recursive: true });
fs.mkdirSync(jobsDir, { recursive: true });
fs.writeFileSync(path.join(modelDir, 'model_index.json'), '{}');
fs.writeFileSync(manifestPath, '{}');

function getFreePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
    s.on('error', reject);
  });
}

// Write mock gufo video server script (invoked via mock-gufo.cmd).
const mockVideoScript = path.join(tmpDir, 'mock-video-server.mjs');
fs.writeFileSync(mockVideoScript, `
import http from 'node:http';
import fs from 'node:fs';

const args = process.argv.slice(2);
let port = 19999;
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--port' && args[i + 1]) port = Number(args[i + 1]);
}

const jobs = new Map();
let seq = 0;
const deleteLog = ${JSON.stringify(deleteLogPath)};

console.log('[mock-gufo] Booting MiniMax H3 video worker on port ' + port);
console.log('[mock-gufo] Loading DiT int8 shards and VAE...');

const srv = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');

  if (req.method === 'GET' && url.pathname === '/ready') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ ok: true }));
  }

  if (req.method === 'POST' && url.pathname === '/v1/videos') {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const bodyText = Buffer.concat(chunks).toString('latin1');
    const stall = bodyText.includes('STALL_FOR_CANCEL');
    const id = 'vid_job_' + (++seq);
    jobs.set(id, { id, polls: 0, stall, cancelled: false });
    console.log('[mock-gufo] Accepted job ' + id + (stall ? ' (stall mode)' : ''));
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ id, status: 'queued', progress: 0 }));
  }

  const mStatus = /^\\/v1\\/videos\\/([^/]+)$/.exec(url.pathname);
  if (mStatus && req.method === 'GET') {
    const id = decodeURIComponent(mStatus[1]);
    const job = jobs.get(id);
    if (!job) {
      res.writeHead(404);
      return res.end(JSON.stringify({ error: { message: 'not found' } }));
    }
    job.polls += 1;
    let payload;
    if (job.cancelled) {
      payload = { id, status: 'cancelled', progress: 25, message: 'Cancelled' };
    } else if (job.stall) {
      console.log(\`[mock-gufo] \${id} denoising step 5/20 (25%)...\`);
      payload = { id, status: 'running', progress: 25, stage: 'Denoising frame blocks', step: 5, total: 20 };
    } else if (job.polls === 1) {
      console.log(\`[mock-gufo] \${id} encoding prompt + conditioning (40%)...\`);
      payload = { id, status: 'running', progress: 40, stage: 'Denoising latent video', step: 8, total: 20 };
    } else if (job.polls === 2) {
      console.log(\`[mock-gufo] \${id} decoding 3D VAE frames (80%)...\`);
      payload = { id, status: 'running', progress: 80, stage: 'Decoding VAE frames', step: 16, total: 20 };
    } else {
      console.log(\`[mock-gufo] \${id} muxing MP4 output complete (100%)\`);
      payload = { id, status: 'completed', progress: 100, stage: 'Complete', step: 20, total: 20 };
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify(payload));
  }

  if (mStatus && req.method === 'DELETE') {
    const id = decodeURIComponent(mStatus[1]);
    const job = jobs.get(id);
    if (job) job.cancelled = true;
    fs.appendFileSync(deleteLog, id + '\\n');
    console.log('[mock-gufo] DELETE received for ' + id);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ id, status: 'cancelled' }));
  }

  const mContent = /^\\/v1\\/videos\\/([^/]+)\\/content$/.exec(url.pathname);
  if (mContent && req.method === 'GET') {
    const mp4Stub = Buffer.concat([
      Buffer.from([0x00, 0x00, 0x00, 0x18]),
      Buffer.from('ftypisom'),
      Buffer.from([0x00, 0x00, 0x02, 0x00]),
      Buffer.from('isomiso2mp41'),
      Buffer.alloc(256, 0x42)
    ]);
    res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': String(mp4Stub.length) });
    return res.end(mp4Stub);
  }

  res.writeHead(404);
  res.end();
});

srv.listen(port, '127.0.0.1', () => {
  console.log('[mock-gufo] Ready on 127.0.0.1:' + port);
});
setTimeout(() => process.exit(0), 60000).unref();
`);

const mockGufoExe = path.join(tmpDir, process.platform === 'win32' ? 'mock-gufo.cmd' : 'mock-gufo.sh');
if (process.platform === 'win32') {
  fs.writeFileSync(mockGufoExe, `@echo off\r\n"${process.execPath}" "${mockVideoScript}" %*\r\n`);
} else {
  fs.writeFileSync(mockGufoExe, `#!/usr/bin/env sh\nexec "${process.execPath}" "${mockVideoScript}" "$@"\n`);
  fs.chmodSync(mockGufoExe, 0o755);
}

const APP_PORT = await getFreePort();
const MOCK_PORT = await getFreePort();
const BASE = `http://127.0.0.1:${APP_PORT}`;

const children = [];
function start(name, args, env = {}) {
  const child = spawn(process.execPath, args, {
    cwd: ROOT,
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  child.stdout.on('data', (d) => process.env.VERBOSE && process.stdout.write(`[${name}] ${d}`));
  child.stderr.on('data', (d) => process.env.VERBOSE && process.stderr.write(`[${name}:e] ${d}`));
  children.push(child);
  return child;
}
function cleanup() {
  for (const c of children) {
    try { c.kill(); } catch { /* ignore */ }
  }
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
}
process.on('exit', cleanup);

let passed = 0;
let failed = 0;
function check(label, ok, extra = '') {
  if (ok) {
    passed++;
    console.log(`  \u2713 ${label}`);
  } else {
    failed++;
    console.log(`  \u2717 ${label}${extra ? `\n      ${String(extra).split('\n').join('\n      ')}` : ''}`);
  }
}

async function waitFor(fn, ms = 15000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    try { if (await fn()) return true; } catch { /* */ }
    await new Promise((r) => setTimeout(r, 150));
  }
  return false;
}

const api = async (p, opts = {}) => {
  const res = await fetch(`${BASE}/api${p}`, {
    headers: { 'Content-Type': 'application/json' },
    ...opts,
    body: opts.body ? JSON.stringify(opts.body) : undefined
  });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = { raw: text }; }
  return { ok: res.ok, status: res.status, data };
};

async function* sseEvents(body) {
  const reader = body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    const chunks = buf.split(/\r?\n\r?\n/);
    buf = chunks.pop() ?? '';
    for (const chunk of chunks) {
      let event = 'message';
      const lines = [];
      for (const line of chunk.split(/\r?\n/)) {
        if (line.startsWith('event:')) event = line.slice(6).trim();
        else if (line.startsWith('data:')) lines.push(line.slice(5).trim());
      }
      if (!lines.length) continue;
      try { yield { event, data: JSON.parse(lines.join('\n')) }; }
      catch { yield { event, data: { raw: lines.join('\n') } }; }
    }
  }
}

async function main() {
  console.log('\n== 1. MiniMax H3 Prompt Guide definitions ==');
  const {
    MINIMAX_H3_PROMPT_RULES,
    formatMiniMaxH3Prompt,
    buildVideoRequest,
    videoTools,
    buildDefaultVideoParams,
    GENERATE_VIDEO_PARAM_SPECS
  } = await import('../server/services/builtin/videoServer.js');
  check('MINIMAX_H3_PROMPT_RULES includes all 6 Ref2VA sections',
    MINIMAX_H3_PROMPT_RULES.includes('subject_definitions')
    && MINIMAX_H3_PROMPT_RULES.includes('summary')
    && MINIMAX_H3_PROMPT_RULES.includes('retention_analysis')
    && MINIMAX_H3_PROMPT_RULES.includes('detailed_description')
    && MINIMAX_H3_PROMPT_RULES.includes('overall_soundscape')
    && MINIMAX_H3_PROMPT_RULES.includes('non_diegetic_music'));
  check('MINIMAX_H3_PROMPT_RULES specifies <d>[Language] dialogue tags, quoted TEXT, <Subject 1>, & <Picture 1>',
    MINIMAX_H3_PROMPT_RULES.includes('<d>') && MINIMAX_H3_PROMPT_RULES.includes('"TEXT"') && MINIMAX_H3_PROMPT_RULES.includes('<Subject 1>') && MINIMAX_H3_PROMPT_RULES.includes('<Picture 1>'));

  const formattedFromFields = formatMiniMaxH3Prompt({
    subject_definitions: '<Subject 1> is the fox in <Picture 1>.',
    summary: '[reference generation] <Subject 1> trots across snow.',
    retention_analysis: '<Subject 1> (appears in [Shot 1]): fully_preserved - fox retained.',
    detailed_description: 'Live-action wildlife style.\n[Shot 1] Slow push-in on <Subject 1>.',
    overall_soundscape: 'Soft wind through snow.',
    non_diegetic_music: 'Gentle strings.'
  });
  check('formatMiniMaxH3Prompt assembles structured fields into 6-section Ref2VA format',
    formattedFromFields.includes('subject_definitions:\n<Subject 1> is the fox in <Picture 1>.')
    && formattedFromFields.includes('\n\nsummary:\n[reference generation]')
    && formattedFromFields.includes('\n\nretention_analysis:\n<Subject 1>')
    && formattedFromFields.includes('\n\ndetailed_description:\nLive-action')
    && formattedFromFields.includes('\n\noverall_soundscape:\nSoft wind')
    && formattedFromFields.includes('\n\nnon_diegetic_music:\nGentle strings.'),
    formattedFromFields);

  const genTool = videoTools.find((t) => t.name === 'generate_video');
  const editTool = videoTools.find((t) => t.name === 'edit_video');
  check('generate_video keeps Ref2VA 6-section guide inside prompt & requires prompt',
    genTool?.inputSchema?.required?.includes('prompt')
    && !genTool?.inputSchema?.properties?.detailed_description
    && !genTool?.inputSchema?.properties?.integrated_multimodal_description
    && genTool?.inputSchema?.properties?.prompt?.description?.includes('subject_definitions')
    && genTool?.inputSchema?.properties?.prompt?.description?.includes('detailed_description')
    && genTool?.description?.includes('<d>'));
  check('edit_video keeps Ref2VA 6-section guide inside prompt & requires prompt',
    editTool?.inputSchema?.required?.includes('prompt')
    && !editTool?.inputSchema?.properties?.detailed_description
    && !editTool?.inputSchema?.properties?.integrated_multimodal_description
    && editTool?.description?.includes('retention_analysis')
    && editTool?.description?.includes('overall_soundscape'));

  console.log('\n== 2. Boot mock OpenAI + isolated app server ==');
  start('mock-openai', ['test/mock-openai-server.js'], { MOCK_PORT: String(MOCK_PORT) });
  start('app', ['server/index.js'], {
    PORT: String(APP_PORT),
    DB_PATH: dbPath,
    AUTH_DISABLED: '1',
    OPENAI_BASE_URL: `http://127.0.0.1:${MOCK_PORT}/v1`,
    OPENAI_MODEL: 'mock-gpt',
    RISRIGPT_LLM_MANAGE: '0',
    RISRIGPT_VIDEO_EXE: mockGufoExe,
    RISRIGPT_VIDEO_MODEL_DIR: modelDir,
    RISRIGPT_VIDEO_MANIFEST: manifestPath,
    RISRIGPT_VIDEO_MANIFEST_ORIG: manifestPath,
    RISRIGPT_VIDEO_JOBS_ROOT: jobsDir
  });

  const up = await waitFor(async () => (await fetch(`${BASE}/api/health`)).ok);
  if (!up) throw new Error('App server did not become healthy');
  check('Isolated app server started (LLM management disabled)', up);

  console.log('\n== 3. Live tool_progress SSE + terminal log batching ==');
  const conv = await api('/conversations', {
    method: 'POST',
    body: { title: 'video progress test', workdir: workDir, approval_mode: 'auto' }
  });
  const convId = conv.data.id;
  check('Created workspace conversation', !!convId, JSON.stringify(conv.data));

  const h3Prompt = JSON.stringify({
    integrated_multimodal_description: '0s-5s: Wide tracking shot through a neon alley at dusk. <d>[English] (excited, whispering) We made it just in time.</d>',
    overall_soundscape: 'Distant rain tapping on tin awnings and soft footsteps.',
    non_diegetic_music: 'Slow analog synth pads rising gently.'
  });

  // 3a. Calling generate_video without default parameters returns detailed missing-parameter error via MCP/SSE
  const convMissing = await api('/conversations', {
    method: 'POST',
    body: { title: 'video missing params test', workdir: workDir, approval_mode: 'auto' }
  });
  const convMissingId = convMissing.data.id;
  const kickMissing = await fetch(`${BASE}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      conversation_id: convMissingId,
      content: `call minimax_video__generate_video with ${JSON.stringify({ prompt: h3Prompt, path: 'should-not-run.mp4', seconds: 5 })}`,
      use_tools: true
    })
  });
  if (!kickMissing.ok) throw new Error(`POST /api/chat (missing params) failed: ${kickMissing.status}`);
  const missingStream = await fetch(`${BASE}/api/chat/stream?conversation_id=${convMissingId}&last_event_id=0`);
  const missingEvents = [];
  for await (const evt of sseEvents(missingStream.body)) {
    missingEvents.push(evt);
    if (evt.event === 'done' || evt.event === 'idle' || evt.event === 'error') break;
  }
  const missingResultEvt = missingEvents.find((e) => e.event === 'tool_result')?.data;
  check('MCP generate_video rejects missing default params with accepted values & defaults',
    typeof missingResultEvt?.result === 'string'
    && missingResultEvt.result.includes('requires all parameters to be explicitly supplied')
    && missingResultEvt.result.includes('- size')
    && missingResultEvt.result.includes('default: "512x512"')
    && missingResultEvt.result.includes('accepted:')
    && !fs.existsSync(path.join(workDir, 'should-not-run.mp4')),
    JSON.stringify(missingResultEvt));

  const fullDemoArgs = buildDefaultVideoParams(GENERATE_VIDEO_PARAM_SPECS, {
    prompt: h3Prompt,
    path: 'demo.mp4',
    seconds: 5,
    pose_continuation_image: 'null',
    first_frame: 'null',
    last_frame: 'null'
  });
  const kick = await fetch(`${BASE}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      conversation_id: convId,
      content: `call minimax_video__generate_video with ${JSON.stringify(fullDemoArgs)}`,
      use_tools: true
    })
  });
  if (!kick.ok) throw new Error(`POST /api/chat failed: ${kick.status} ${await kick.text()}`);

  const streamRes = await fetch(`${BASE}/api/chat/stream?conversation_id=${convId}&last_event_id=0`);
  const events = [];
  for await (const evt of sseEvents(streamRes.body)) {
    events.push(evt);
    if (evt.event === 'done' || evt.event === 'idle' || evt.event === 'error') break;
  }

  const progressEvents = events.filter((e) => e.event === 'tool_progress');
  const progresses = progressEvents.map((e) => e.data?.progress).filter((p) => typeof p === 'number');
  const allLogs = progressEvents.flatMap((e) => e.data?.logs || []);
  const resultEvt = events.find((e) => e.event === 'tool_result')?.data;

  check('Received multiple tool_progress SSE events', progressEvents.length >= 3, `count=${progressEvents.length}`);
  check('Progress values come strictly from gufo up to 100 (no synthetic 2/5/10/96/98)',
    progresses.includes(40) && progresses.includes(80) && progresses.at(-1) === 100
    && !progresses.some((p) => [2, 5, 10, 96, 98].includes(p)),
    `progresses=${JSON.stringify(progresses)}`);
  check('Terminal logs come strictly from gufo stdout/stderr with no project-generated progress logs',
    allLogs.length > 0
    && allLogs.every((l) => l.startsWith('[mock-gufo]'))
    && allLogs.some((l) => l.includes('Booting MiniMax H3'))
    && allLogs.some((l) => l.includes('decoding 3D VAE frames'))
    && !allLogs.some((l) => /\[(video|long-video|video-batch|video-agent|gpu|upscale|cancelled)\]/i.test(l)),
    `allLogs=${JSON.stringify(allLogs)}`);
  check('tool_result finished successfully and wrote demo.mp4',
    resultEvt && !resultEvt.cancelled && fs.existsSync(path.join(workDir, 'demo.mp4')),
    JSON.stringify(resultEvt));

  console.log('\n== 4. Cancel running video generation mid-flight ==');
  const conv2 = await api('/conversations', {
    method: 'POST',
    body: { title: 'video cancel test', workdir: workDir, approval_mode: 'auto' }
  });
  const conv2Id = conv2.data.id;

  const fullCancelArgs = buildDefaultVideoParams(GENERATE_VIDEO_PARAM_SPECS, {
    prompt: 'STALL_FOR_CANCEL',
    path: 'aborted.mp4',
    seconds: 5
  });
  const kick2 = await fetch(`${BASE}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      conversation_id: conv2Id,
      content: `call minimax_video__generate_video with ${JSON.stringify(fullCancelArgs)}`,
      use_tools: true
    })
  });
  if (!kick2.ok) throw new Error(`POST /api/chat (2) failed: ${kick2.status}`);

  const stream2 = await fetch(`${BASE}/api/chat/stream?conversation_id=${conv2Id}&last_event_id=0`);
  const events2 = [];
  let sentStop = false;
  for await (const evt of sseEvents(stream2.body)) {
    events2.push(evt);
    if (evt.event === 'tool_progress' && !sentStop && (evt.data?.progress >= 25 || evt.data?.job_id)) {
      sentStop = true;
      const r = await api('/chat/stop-tool', {
        method: 'POST',
        body: { conversation_id: conv2Id, call_id: evt.data.id }
      });
      check('stop-tool accepted during active video poll', r.ok && r.data?.cancelled === true, JSON.stringify(r.data));
    }
    if (evt.event === 'done' || evt.event === 'idle' || evt.event === 'error') break;
  }

  // Wait briefly for pollVideoJob DELETE + cleanup to flush to delete-calls.log.
  const gotDelete = await waitFor(() => fs.existsSync(deleteLogPath) && fs.readFileSync(deleteLogPath, 'utf8').trim().length > 0, 5000);
  const cancelLogs = events2.filter((e) => e.event === 'tool_progress').flatMap((e) => e.data?.logs || []);
  check('Sent stop-tool during active progress', sentStop);
  check('tool_cancelled SSE event emitted', events2.some((e) => e.event === 'tool_cancelled'));
  check('Cancel flow emits zero project-generated terminal logs',
    cancelLogs.every((l) => l.startsWith('[mock-gufo]'))
    && !cancelLogs.some((l) => /\[(video|long-video|video-batch|gpu|upscale|cancelled)\]/i.test(l)),
    `cancelLogs=${JSON.stringify(cancelLogs)}`);
  check('DELETE /v1/videos/{id} issued to video server', gotDelete);
  check('aborted.mp4 was NOT created after cancel', !fs.existsSync(path.join(workDir, 'aborted.mp4')));

  if (process.platform === 'win32') {
    console.log('\n== 5. Tool call ends immediately after video gen completes while LLM restarts in background ==');
    const appPort2 = await getFreePort();
    const llmPort2 = await getFreePort();
    const dbPath2 = path.join(tmpDir, 'test-immediate.db');
    const llmPidFile = path.join(tmpDir, 'delayed-llm.pid');
    const delayedLlmWrapper = path.join(tmpDir, 'delayed-mock-llm.mjs');
    fs.writeFileSync(delayedLlmWrapper, `
import fs from 'node:fs';
import { spawn } from 'node:child_process';
fs.writeFileSync(${JSON.stringify(llmPidFile)}, String(process.pid));
const delayMs = Number(process.env.BOOT_DELAY_MS || 0);
setTimeout(() => {
  const child = spawn(${JSON.stringify(process.execPath)}, [${JSON.stringify(path.join(ROOT, 'test', 'mock-openai-server.js'))}], {
    cwd: ${JSON.stringify(ROOT)},
    env: { ...process.env, MOCK_PORT: ${JSON.stringify(String(llmPort2))} },
    stdio: 'ignore'
  });
  fs.writeFileSync(${JSON.stringify(llmPidFile)}, String(child.pid));
  child.on('exit', (code) => process.exit(code ?? 0));
}, delayMs);
`);
    const slowRestartCmd = path.join(tmpDir, 'restart-delayed-llm.cmd');
    fs.writeFileSync(slowRestartCmd, `@echo off\r\nset "BOOT_DELAY_MS=2200"\r\n"${process.execPath}" "${delayedLlmWrapper}"\r\n`);

    // Start initial mock OpenAI immediately on llmPort2 so round 0 can issue the tool call.
    const initialMockLlm = start('mock-openai-2', ['test/mock-openai-server.js'], { MOCK_PORT: String(llmPort2) });
    const app2 = start('app-2', ['server/index.js'], {
      PORT: String(appPort2),
      DB_PATH: dbPath2,
      AUTH_DISABLED: '1',
      OPENAI_BASE_URL: `http://127.0.0.1:${llmPort2}/v1`,
      OPENAI_MODEL: 'mock-gpt',
      RISRIGPT_LLM_MANAGE: '1',
      RISRIGPT_LLM_START_CMD: slowRestartCmd,
      RISRIGPT_LLM_KILL_WAIT_MS: '50',
      RISRIGPT_LLM_READY_TIMEOUT_MS: '15000',
      RISRIGPT_LLM_PROCESS_NAME: 'risri-nonexistent-llm.exe',
      RISRIGPT_VIDEO_EXE: mockGufoExe,
      RISRIGPT_VIDEO_MODEL_DIR: modelDir,
      RISRIGPT_VIDEO_MANIFEST: manifestPath,
      RISRIGPT_VIDEO_MANIFEST_ORIG: manifestPath,
      RISRIGPT_VIDEO_JOBS_ROOT: jobsDir
    });
    const base2 = `http://127.0.0.1:${appPort2}`;
    const up2 = await waitFor(async () => (await fetch(`${base2}/api/health`)).ok);
    const llmUp2 = await waitFor(async () => (await fetch(`http://127.0.0.1:${llmPort2}/v1/models`)).ok);
    check('Second isolated app + mock LLM started for immediate-end verification', up2 && llmUp2);

    try {
      const conv3 = await (await fetch(`${base2}/api/conversations`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'immediate end test', workdir: workDir, approval_mode: 'auto' })
      })).json();

      // Kill the initial mock LLM as soon as the video tool starts running so the
      // post-video restart MUST actually boot via slowRestartCmd (~2.2s delay).
      let killedInitial = false;
      const args3 = buildDefaultVideoParams(GENERATE_VIDEO_PARAM_SPECS, {
        prompt: h3Prompt,
        path: 'immediate-end.mp4',
        seconds: 5
      });
      const kick3 = await fetch(`${base2}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          conversation_id: conv3.id,
          content: `call minimax_video__generate_video with ${JSON.stringify(args3)}`,
          use_tools: true
        })
      });
      if (!kick3.ok) throw new Error(`POST /api/chat (3) failed: ${kick3.status}`);

      const stream3 = await fetch(`${base2}/api/chat/stream?conversation_id=${conv3.id}&last_event_id=0`);
      let doneProgressAt = 0;
      let toolResultAt = 0;
      let restartNoticeAt = 0;
      let doneAt = 0;
      const events3 = [];

      for await (const evt of sseEvents(stream3.body)) {
        const now = Date.now();
        events3.push({ ...evt, at: now });
        if (evt.event === 'tool_progress') {
          if (!killedInitial && evt.data?.progress >= 40) {
            killedInitial = true;
            try { initialMockLlm.kill(); } catch {}
          }
          if (evt.data?.phase === 'done' && !doneProgressAt) doneProgressAt = now;
        } else if (evt.event === 'tool_result' && !toolResultAt) {
          toolResultAt = now;
        } else if (evt.event === 'notice' && /Waiting for LLM server to restart/i.test(evt.data?.message || '')) {
          restartNoticeAt = now;
        } else if (evt.event === 'done' || evt.event === 'idle' || evt.event === 'error') {
          doneAt = now;
          break;
        }
      }

      const endLagMs = (doneProgressAt && toolResultAt) ? (toolResultAt - doneProgressAt) : -1;
      const doneAfterToolMs = (toolResultAt && doneAt) ? (doneAt - toolResultAt) : -1;
      const finalDone = events3.find((e) => e.event === 'done')?.data;

      check('tool_result arrived immediately (<1500ms) after video gen phase=done without waiting for 2.2s LLM restart',
        doneProgressAt > 0 && toolResultAt > 0 && endLagMs >= 0 && endLagMs < 1500,
        `endLagMs=${endLagMs}, doneAfterToolMs=${doneAfterToolMs}`);
      check('chatService waited for background LLM restart AFTER tool_result and emitted restart notice',
        restartNoticeAt >= toolResultAt && doneAfterToolMs >= 1500,
        `restartNoticeAt=${restartNoticeAt}, toolResultAt=${toolResultAt}, doneAfterToolMs=${doneAfterToolMs}`);
      check('Turn completed cleanly after background LLM restart with no error and saved immediate-end.mp4',
        !!finalDone && !finalDone.error && fs.existsSync(path.join(workDir, 'immediate-end.mp4')),
        JSON.stringify(finalDone));
    } finally {
      try { app2.kill(); } catch {}
      try { initialMockLlm.kill(); } catch {}
      if (fs.existsSync(llmPidFile)) {
        const p = parseInt(fs.readFileSync(llmPidFile, 'utf8').trim(), 10);
        if (Number.isFinite(p)) { try { process.kill(p); } catch {} }
      }
    }
  }
}

main()
  .then(() => {
    console.log(`\n${failed === 0 ? '\u2713' : '\u2717'} ${passed} passed, ${failed} failed`);
    cleanup();
    process.exit(failed === 0 ? 0 : 1);
  })
  .catch((err) => {
    console.error(err);
    cleanup();
    process.exit(1);
  });
