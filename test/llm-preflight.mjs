/**
 * End-to-end verification for pre-send LLM auto-start & running gufo conflict handling.
 * Run with: node test/llm-preflight.mjs
 *
 * Uses a scratch DB, scratch ports, a temporary launcher script that starts
 * test/mock-openai-server.js, and a temporary dummy executable copy of node.exe
 * named `gufo_test_dummy.exe` so real `gufo.exe` and port-3000 are NEVER touched.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { classifyGufoCommand, isLocalUrl } from '../server/services/builtin/gpuMedia.js';
import { ensureBrowser, newTab, withPage, evaluate, waitForReady, stopBrowsers } from '../server/services/builtin/cdp.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const APP_PORT = 4388;
const MOCK_PORT = 8894;
const CDP_PORT = 9251;
const BASE = `http://127.0.0.1:${APP_PORT}`;
const SCRATCH = 'C:\\Users\\dasbi\\.gemini\\antigravity\\brain\\92f8cbbc-4ee1-495d-9429-bd77b98929a3\\scratch';

let passed = 0;
let failed = 0;
function check(label, cond, detail = '') {
  if (cond) {
    passed++;
    console.log(`  \u2713 ${label}`);
  } else {
    failed++;
    console.error(`  \u2717 ${label}${detail ? '\n      ' + detail : ''}`);
  }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ri-preflight-'));
const dbPath = path.join(tmp, 'test.db');
const dummyExe = path.join(tmp, 'gufo_test_dummy.exe');
const dummyScript = path.join(tmp, 'dummy-worker.js');
const startCmd = path.join(tmp, 'start-mock-llm.cmd');
const mockPidFile = path.join(tmp, 'mock-llm.pid');

fs.copyFileSync(process.execPath, dummyExe);
fs.writeFileSync(dummyScript, 'setInterval(() => {}, 60000);\n');
fs.writeFileSync(
  startCmd,
  `@echo off\r\nset MOCK_PORT=${MOCK_PORT}\r\n"${process.execPath}" "${path.join(ROOT, 'test', 'mock-openai-server.js')}"\r\n`
);

const children = [];
let app = null;
let dummyProc = null;

function isPidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

async function waitUp(url, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try { const r = await fetch(url); if (r.ok) return true; } catch {}
    await new Promise((r) => setTimeout(r, 200));
  }
  return false;
}

async function stopMockOnPort() {
  // Kill any node process running mock-openai-server.js on MOCK_PORT or started by startCmd
  await new Promise((resolve) => {
    const ps = spawn('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-Command',
      `Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -like '*mock-openai-server.js*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`
    ], { stdio: 'ignore', windowsHide: true });
    ps.on('exit', () => resolve());
    ps.on('error', () => resolve());
    setTimeout(resolve, 4000).unref?.();
  });
  await new Promise((r) => setTimeout(r, 400));
}

async function cleanup() {
  try { stopBrowsers(); } catch {}
  for (const c of children) {
    try {
      if (process.platform === 'win32' && c.pid) {
        spawn('taskkill', ['/PID', String(c.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
      } else {
        c.kill('SIGKILL');
      }
    } catch {}
  }
  await stopMockOnPort();
  await new Promise((r) => setTimeout(r, 500));
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
}

async function main() {
  console.log('\n== Command classification ==');
  check(
    'classifies real gufo serve ... llm command',
    classifyGufoCommand('C:\\AI\\gufo\\build\\windows-release\\gufo.exe serve --host 0.0.0.0 --port 8080 --sessions 1 llm --model "C:\\AI\\gufo-llm-model\\qwen.gguf"').kind === 'llm'
  );
  check(
    'classifies gufo serve image even if model path contains "llm"',
    classifyGufoCommand('C:\\AI\\gufo\\gufo.exe serve image --host 127.0.0.1 --port 8091 --model "C:\\AI\\llm-folder\\qwen-image"').kind === 'image'
  );
  check(
    'classifies gufo serve video',
    classifyGufoCommand('C:\\AI\\gufo\\gufo.exe serve video --host 127.0.0.1 --port 8092').kind === 'video'
  );
  check(
    'classifies SeedVR2 upscaler gufo video command',
    classifyGufoCommand('C:\\AI\\gufo\\gufo.exe video --profile --model "C:\\AI\\seedvr2" --preset 2x').kind === 'upscale'
  );
  check(
    'classifies gufo bench llm as bench (not llm server)',
    classifyGufoCommand('C:\\AI\\gufo\\gufo.exe bench llm --model "C:\\AI\\qwen.gguf"').kind === 'bench'
  );
  check('isLocalUrl detects localhost/127.0.0.1', isLocalUrl('http://127.0.0.1:8080/v1') && isLocalUrl('http://localhost:1234/v1'));
  check('isLocalUrl rejects remote OpenAI URL', !isLocalUrl('https://api.openai.com/v1'));

  console.log('\n== Server preflight & auto-start flow ==');
  app = spawn(process.execPath, ['server/index.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(APP_PORT),
      DB_PATH: dbPath,
      AUTH_DISABLED: '1',
      OPENAI_BASE_URL: `http://127.0.0.1:${MOCK_PORT}/v1`,
      OPENAI_MODEL: 'mock-gpt',
      RISRIGPT_LLM_MANAGE: '1',
      RISRIGPT_LLM_PROCESS_NAME: 'gufo_test_dummy.exe',
      RISRIGPT_LLM_START_CMD: startCmd,
      RISRIGPT_LLM_KILL_WAIT_MS: '200',
      RISRIGPT_LLM_READY_TIMEOUT_MS: '15000'
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true
  });
  children.push(app);
  check('scratch app server started', await waitUp(`${BASE}/api/health`));

  // Case 1: No gufo running, LLM down -> preflight reports none_running
  const pre1 = await (await fetch(`${BASE}/api/chat/llm-preflight`)).json();
  check('preflight reports none_running when no gufo is running', pre1.status === 'none_running', JSON.stringify(pre1));

  // Case 2: ensure-llm starts the launcher script and waits until mock LLM is ready
  const ens1Res = await fetch(`${BASE}/api/chat/ensure-llm`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ force_kill_others: false })
  });
  const ens1 = await ens1Res.json();
  check('ensure-llm auto-started LLM and waited until ready', ens1Res.status === 200 && ens1.ok === true && ens1.started === true, JSON.stringify(ens1));

  // Case 3: LLM is now up -> preflight reports ready immediately
  const pre2 = await (await fetch(`${BASE}/api/chat/llm-preflight`)).json();
  check('preflight reports ready when LLM is running', pre2.status === 'ready', JSON.stringify(pre2));

  // Stop the mock LLM and spawn a dummy non-LLM gufo video process
  await stopMockOnPort();
  dummyProc = spawn(dummyExe, [dummyScript, 'serve', 'video', '--port', '8092'], {
    stdio: 'ignore',
    windowsHide: true
  });
  children.push(dummyProc);
  await new Promise((r) => setTimeout(r, 400));
  check('dummy non-LLM gufo process is alive', isPidAlive(dummyProc.pid));

  // Case 4: Preflight detects other_gufo_running (video)
  const pre3 = await (await fetch(`${BASE}/api/chat/llm-preflight`)).json();
  check(
    'preflight detects other_gufo_running with kind=video and PID',
    pre3.status === 'other_gufo_running' && pre3.processes?.some((p) => p.pid === dummyProc.pid && p.kind === 'video'),
    JSON.stringify(pre3)
  );

  // Case 5: ensure-llm without force_kill_others refuses (409) and keeps dummy alive
  const ensBlockedRes = await fetch(`${BASE}/api/chat/ensure-llm`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ force_kill_others: false })
  });
  const ensBlocked = await ensBlockedRes.json();
  check('ensure-llm returns 409 without killing non-LLM gufo when unconfirmed', ensBlockedRes.status === 409 && ensBlocked.status === 'other_gufo_running' && isPidAlive(dummyProc.pid), JSON.stringify(ensBlocked));

  // Case 6: Headless Chrome UI conflict dialog test (Cancel preserves draft, Confirm closes process & starts LLM & sends message!)
  console.log('\n== Headless Chrome UI conflict dialog ==');
  await ensureBrowser('chrome', { port: CDP_PORT, headless: true });
  const tab = await newTab(CDP_PORT, BASE);
  await withPage(CDP_PORT, tab.id, async (session) => {
    await waitForReady(session);
    await session.send('Emulation.setDeviceMetricsOverride', { width: 1400, height: 900, deviceScaleFactor: 1, mobile: false });
    await new Promise((r) => setTimeout(r, 600));

    // Type a message and click Send -> conflict dialog must appear!
    await evaluate(session, `(() => {
      const inp = document.querySelector('#input');
      inp.value = 'Hello after closing video process!';
      inp.dispatchEvent(new Event('input', { bubbles: true }));
      document.querySelector('#btn-send').click();
    })()`);
    for (let i = 0; i < 20; i++) {
      if (await evaluate(session, `!!document.querySelector('#dlg-gufo-conflict')?.open`)) break;
      await new Promise((r) => setTimeout(r, 200));
    }

    const dlgState = await evaluate(session, `({
      open: !!document.querySelector('#dlg-gufo-conflict')?.open,
      title: document.querySelector('#gufo-conflict-title')?.textContent,
      msg: document.querySelector('#gufo-conflict-msg')?.textContent,
      procs: [...document.querySelectorAll('.gufo-proc-label')].map(n => n.textContent),
      confirmText: document.querySelector('#btn-gufo-confirm')?.textContent,
      inputDraft: document.querySelector('#input')?.value
    })`);
    check(
      'conflict dialog opened showing running gufo video process and keeping draft',
      dlgState.open && /LLM server is not running/i.test(dlgState.title) && dlgState.procs.some((s) => /Video generation/i.test(s)) && dlgState.inputDraft === 'Hello after closing video process!',
      JSON.stringify(dlgState)
    );

    if (fs.existsSync(SCRATCH)) {
      const shot = await session.send('Page.captureScreenshot', { format: 'png' });
      fs.writeFileSync(path.join(SCRATCH, 'gufo_conflict_dark.png'), Buffer.from(shot.data, 'base64'));
    }

    // Clicking Cancel closes modal, leaves dummy process alive, and preserves draft!
    await evaluate(session, `document.querySelector('#btn-gufo-cancel').click()`);
    await new Promise((r) => setTimeout(r, 250));
    const afterCancel = await evaluate(session, `({
      open: !!document.querySelector('#dlg-gufo-conflict')?.open,
      inputDraft: document.querySelector('#input')?.value
    })`);
    check('Cancel closes dialog, preserves draft, and does NOT kill dummy process', !afterCancel.open && afterCancel.inputDraft === 'Hello after closing video process!' && isPidAlive(dummyProc.pid), JSON.stringify(afterCancel));

    // Click Send again, wait until dialog opens, then click Confirm ("Close process & start LLM") -> closes dummy, starts mock LLM, sends message, receives reply!
    await evaluate(session, `document.querySelector('#btn-send').click()`);
    for (let i = 0; i < 25; i++) {
      if (await evaluate(session, `!!document.querySelector('#dlg-gufo-conflict')?.open`)) break;
      await new Promise((r) => setTimeout(r, 200));
    }
    await evaluate(session, `document.querySelector('#btn-gufo-confirm').click()`);

    // Wait up to 15s for modal to close and assistant reply to render
    let sentOk = false;
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 350));
      const st = await evaluate(session, `({
        open: !!document.querySelector('#dlg-gufo-conflict')?.open,
        msgs: [...document.querySelectorAll('#messages .msg.assistant .content')].map(n => n.textContent)
      })`);
      if (!st.open && st.msgs.some((t) => /Hello after closing video process/i.test(t))) {
        sentOk = true;
        break;
      }
    }
    check('Confirm closed running gufo process, started LLM, and sent the message', sentOk && !isPidAlive(dummyProc.pid), `sentOk=${sentOk} dummyAlive=${isPidAlive(dummyProc.pid)}`);
  });
}

main()
  .then(async () => {
    console.log(`\n${failed === 0 ? '\u2713' : '\u2717'} ${passed} passed, ${failed} failed`);
    await cleanup();
    process.exit(failed === 0 ? 0 : 1);
  })
  .catch(async (e) => {
    console.error(e);
    await cleanup();
    process.exit(1);
  });
