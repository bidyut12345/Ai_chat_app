/**
 * End-to-end checks for `chrome__ask_gemini` (Ask Gemini in Chrome using top model):
 *   1. Top-model ranking & selection (`Pro` > `Thinking` > `Fast/Flash`, version
 *      tie-breaking, skipping disabled/upgrade-gated/non-model items, explicit override).
 *   2. Input & file validation (empty prompt, restricted workdir policy, file cap).
 *   3. Real headless Chrome test against a realistic Gemini Web mock (model switcher,
 *      disabled Ultra/Deep Think upsell, file input via CDP, Quill contenteditable
 *      editor, streaming Stop -> Copy actions completion, sign-in detection, shared
 *      profile reuse, and Chrome staying open after `stopBrowsers`).
 *   4. MCP registration & approval summary (`chrome` has `ask_gemini` + `upload_youtube_video`
 *      = 13 tools; `edge` has neither = 11 tools).
 *
 * Run with: RISRIGPT_LLM_MANAGE=0 node test/ask-gemini.mjs
 */
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

process.env.RISRIGPT_LLM_MANAGE = '0';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ask-gemini-test-'));
const workDir = path.join(tmp, 'workspace');
const outsideDir = path.join(tmp, 'outside');
const testChromeProfile = path.join(tmp, 'ChromeProfile');
const TEST_PORT = 9461;
fs.mkdirSync(workDir, { recursive: true });
fs.mkdirSync(outsideDir, { recursive: true });

const sampleDoc = path.join(workDir, 'notes.txt');
const outsideDoc = path.join(outsideDir, 'secret.txt');
fs.writeFileSync(sampleDoc, 'Hello from workspace\n');
fs.writeFileSync(outsideDoc, 'Outside secret\n');

const {
  rankGeminiModelOption,
  pickTopGeminiModel,
  validateGeminiFiles,
  askGeminiInChrome,
  formatGeminiResult
} = await import('../server/services/builtin/geminiWeb.js');
const {
  ensureBrowser,
  findBrowserExe,
  listTargets,
  newTab,
  withPage,
  evaluate,
  waitForReady,
  stopBrowsers
} = await import('../server/services/builtin/cdp.js');
const { browserTools } = await import('../server/services/builtin/browserServer.js');
const { runWithPolicy, describeCall } = await import('../server/services/builtin/policy.js');

let passed = 0;
let failed = 0;
function check(label, ok, extra = '') {
  if (ok) { passed++; console.log(`  \u2713 ${label}`); }
  else { failed++; console.log(`  \u2717 ${label}${extra ? `\n      ${String(extra).split('\n').join('\n      ')}` : ''}`); }
}

const MOCK_GEMINI_HTML = `<!doctype html>
<html>
<head><title>Google Gemini</title></head>
<body>
  <header>
    <bard-mode-switcher>
      <button type="button" data-test-id="bard-mode-menu-button" aria-haspopup="menu">Fast</button>
    </bard-mode-switcher>
  </header>
  <div id="overlay" class="cdk-overlay-pane" style="display:none">
    <div role="menu" class="mat-mdc-menu-panel">
      <button type="button" role="menuitemradio" aria-checked="true" class="mat-mdc-menu-item">Fast\nAnswers quickly</button>
      <button type="button" role="menuitemradio" aria-checked="false" class="mat-mdc-menu-item">Thinking\nSolves complex problems</button>
      <button type="button" role="menuitemradio" aria-checked="false" class="mat-mdc-menu-item">Pro\nBest for coding and complex math</button>
      <button type="button" role="menuitemradio" aria-checked="false" aria-disabled="true" disabled class="mat-mdc-menu-item mat-mdc-menu-item-disabled">Deep Think\nUpgrade to Ultra</button>
    </div>
  </div>
  <main id="chat"></main>
  <div class="input-area-container">
    <button type="button" aria-label="Add files" id="add-files-btn">+</button>
    <input type="file" id="gem-file-input" style="display:none" multiple />
    <rich-textarea>
      <div class="ql-editor" contenteditable="true" role="textbox" aria-label="Enter a prompt here"></div>
    </rich-textarea>
    <button type="button" aria-label="Send message" class="send-button">Send</button>
    <button type="button" aria-label="Stop response" class="stop-button" style="display:none">Stop</button>
  </div>
  <script>
    window.__gem = { selectedModel: 'Fast', attachedFiles: [], lastPrompt: '' };
    const switcher = document.querySelector('[data-test-id="bard-mode-menu-button"]');
    const overlay = document.querySelector('#overlay');
    const items = [...overlay.querySelectorAll('[role="menuitemradio"]')];
    switcher.onclick = () => { overlay.style.display = overlay.style.display === 'none' ? 'block' : 'none'; };
    items.forEach((btn) => {
      btn.onclick = () => {
        if (btn.disabled) return;
        const name = btn.textContent.split('\\n')[0].trim();
        window.__gem.selectedModel = name;
        switcher.textContent = name;
        items.forEach((b) => b.setAttribute('aria-checked', b === btn ? 'true' : 'false'));
        overlay.style.display = 'none';
      };
    });

    const addBtn = document.querySelector('#add-files-btn');
    const fileInp = document.querySelector('#gem-file-input');
    addBtn.onclick = () => { fileInp.style.display = 'inline-block'; };
    fileInp.onchange = () => {
      window.__gem.attachedFiles = [...fileInp.files].map((f) => f.name);
    };

    const editor = document.querySelector('.ql-editor');
    const sendBtn = document.querySelector('.send-button');
    const stopBtn = document.querySelector('.stop-button');
    const chat = document.querySelector('#chat');

    sendBtn.onclick = () => {
      const prompt = (editor.innerText || editor.textContent || '').trim();
      if (!prompt) return;
      window.__gem.lastPrompt = prompt;
      editor.textContent = '';
      stopBtn.style.display = 'inline-block';

      const resp = document.createElement('model-response');
      const mc = document.createElement('message-content');
      const md = document.createElement('div');
      md.className = 'markdown';
      md.textContent = 'Thinking...';
      mc.appendChild(md);
      resp.appendChild(mc);
      chat.appendChild(resp);

      setTimeout(() => {
        md.textContent = 'Answer from ' + window.__gem.selectedModel + ': ' + prompt +
          (window.__gem.attachedFiles.length ? ' [files: ' + window.__gem.attachedFiles.join(', ') + ']' : '');
      }, 250);
      setTimeout(() => {
        stopBtn.style.display = 'none';
        const actions = document.createElement('message-actions');
        const copy = document.createElement('button');
        copy.setAttribute('aria-label', 'Copy response');
        copy.textContent = 'Copy';
        actions.appendChild(copy);
        resp.appendChild(actions);
      }, 550);
    };
  </script>
</body>
</html>`;

async function main() {
  console.log('\n== 1. Top-model ranking & selection ==');
  {
    const opts = [
      { index: 0, label: 'Fast', description: 'Answers quickly', disabled: false, locked: false },
      { index: 1, label: 'Thinking', description: 'Solves complex problems', disabled: false, locked: false },
      { index: 2, label: 'Pro', description: 'Best for coding and complex math', disabled: false, locked: false },
      { index: 3, label: 'Deep Think', description: 'Upgrade to Ultra', disabled: true, locked: true },
      { index: 4, label: 'Temporary chat', description: '', disabled: false, locked: false }
    ];
    check('pickTopGeminiModel selects Pro over Fast/Thinking and skips locked Deep Think', pickTopGeminiModel(opts)?.label === 'Pro');
    check('rankGeminiModelOption returns -1 for non-model item', rankGeminiModelOption(opts[4]) === -1);
    check('rankGeminiModelOption returns -1 for upgrade-gated item', rankGeminiModelOption({ label: 'Ultra', description: 'Upgrade to Ultra' }) === -1);

    const versioned = [
      { index: 0, label: '2.5 Flash', description: 'Fast' },
      { index: 1, label: '2.5 Pro', description: 'Reasoning' },
      { index: 2, label: '3 Pro', description: 'Most capable' }
    ];
    check('pickTopGeminiModel prefers newer Pro version (3 Pro > 2.5 Pro)', pickTopGeminiModel(versioned)?.label === '3 Pro');

    const noPro = [
      { index: 0, label: 'Fast', description: 'Everyday tasks' },
      { index: 1, label: 'Thinking', description: 'Complex reasoning' },
      { index: 2, label: 'Pro', description: 'Limit reached', disabled: true }
    ];
    check('pickTopGeminiModel falls back to Thinking when Pro is unavailable', pickTopGeminiModel(noPro)?.label === 'Thinking');
    check('pickTopGeminiModel honors explicit model override', pickTopGeminiModel(opts, 'Thinking')?.label === 'Thinking');
  }

  console.log('\n== 2. Prompt & file validation ==');
  {
    let emptyErr = '';
    try { await askGeminiInChrome({ prompt: '   ' }); } catch (e) { emptyErr = e.message; }
    check('rejects empty prompt', /prompt is required/i.test(emptyErr), emptyErr);

    const okFiles = validateGeminiFiles([sampleDoc]);
    check('validateGeminiFiles accepts workspace file', okFiles.length === 1 && okFiles[0].path === sampleDoc);

    let outsideErr = '';
    try {
      runWithPolicy({ workdir: workDir, file_access: 'restricted' }, () => validateGeminiFiles([outsideDoc]));
    } catch (e) { outsideErr = e.message; }
    check('validateGeminiFiles respects restricted chat workdir', /Access denied/i.test(outsideErr), outsideErr);
  }

  console.log('\n== 3. MCP tool registration & approval summary ==');
  {
    const chromeTools = browserTools('chrome');
    const edgeTools = browserTools('edge');
    check(
      'chrome exposes 13 tools including upload_youtube_video and ask_gemini',
      chromeTools.length === 13 &&
        chromeTools.some((t) => t.name === 'upload_youtube_video') &&
        chromeTools.some((t) => t.name === 'ask_gemini'),
      JSON.stringify(chromeTools.map((t) => t.name))
    );
    check(
      'edge exposes 11 tools with neither upload_youtube_video nor ask_gemini',
      edgeTools.length === 11 &&
        !edgeTools.some((t) => t.name === 'upload_youtube_video') &&
        !edgeTools.some((t) => t.name === 'ask_gemini'),
      JSON.stringify(edgeTools.map((t) => t.name))
    );
    const desc = describeCall('chrome__ask_gemini', { prompt: 'Summarize quantum mechanics', files: ['a.txt'] });
    check(
      'describeCall formats chrome__ask_gemini clearly',
      desc.title === 'Ask Gemini in Chrome' && /top model/.test(desc.extra) && /1 file\(s\)/.test(desc.extra) && /C:\\AI\\ChromeProfile/.test(desc.extra),
      JSON.stringify(desc)
    );
    const askTool = chromeTools.find((t) => t.name === 'ask_gemini');
    let profErr = '';
    try { await askTool.handler({ prompt: 'hi', profile: 'Default' }); } catch (e) { profErr = e.message; }
    check('chrome__ask_gemini rejects existing profile argument', /not allowed/i.test(profErr), profErr);
  }

  console.log('\n== 4. Real headless Chrome Ask Gemini E2E ==');
  const chromeExe = findBrowserExe('chrome');
  if (chromeExe) {
    process.env.RISRIGPT_CHROME_PROFILE_DIR = testChromeProfile;
    process.env.RISRIGPT_CHROME_PORT = String(TEST_PORT);

    const server = http.createServer((req, res) => {
      if (req.url?.startsWith('/ServiceLogin')) {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end('<title>Sign in</title><a href="https://accounts.google.com/ServiceLogin">Sign in</a>');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(MOCK_GEMINI_HTML);
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const port = server.address().port;
    const mockUrl = `http://127.0.0.1:${port}/app`;
    const signinUrl = `http://127.0.0.1:${port}/ServiceLogin`;

    const makeDriver = (url = mockUrl) => ({
      geminiUrl: url,
      ensureChrome: (opts) => ensureBrowser('chrome', { ...opts, headless: true, keepOpen: true }),
      listTargets: (p) => listTargets(p),
      newTab: (p, u) => newTab(p, u),
      withPage: (p, id, fn) => withPage(p, id, async (s) => {
        await waitForReady(s, 10000);
        return fn(s);
      }),
      evaluate,
      waitForReady
    });

    const events = [];
    const res = await askGeminiInChrome({
      prompt: 'Explain quantum tunneling simply',
      files: [sampleDoc],
      timeoutSeconds: 30,
      onProgress: (p) => events.push(p),
      driver: makeDriver(mockUrl)
    });

    check(
      'askGeminiInChrome switches to top model (Pro), attaches file, and returns streamed answer',
      res.ok === true &&
        res.model === 'Pro' &&
        res.userDataDir === testChromeProfile &&
        res.response === 'Answer from Pro: Explain quantum tunneling simply [files: notes.txt]',
      JSON.stringify(res)
    );
    check('formatGeminiResult includes model, profile dir, and answer', formatGeminiResult(res).includes('Gemini (Pro)') && formatGeminiResult(res).includes('Explain quantum tunneling simply'));
    check('progress events emitted', events.some((e) => e.phase === 'selecting_model') && events.some((e) => e.phase === 'done'));

    let signinErr = '';
    try {
      await askGeminiInChrome({ prompt: 'Hello', timeoutSeconds: 15, driver: makeDriver(signinUrl) });
    } catch (e) { signinErr = e.message; }
    check('Google sign-in page is detected with clear guidance', /not signed in to Google \/ Gemini/i.test(signinErr) && signinErr.includes(testChromeProfile), signinErr);

    stopBrowsers();
    const alive = await listTargets(TEST_PORT).then((t) => t.length > 0).catch(() => false);
    check('stopBrowsers leaves shared Chrome window open', alive);

    // Close our test headless Chrome cleanly via CDP Browser.close
    try {
      const ver = await (await fetch(`http://127.0.0.1:${TEST_PORT}/json/version`)).json();
      if (ver?.webSocketDebuggerUrl) {
        await new Promise((resolve) => {
          const ws = new WebSocket(ver.webSocketDebuggerUrl);
          const t = setTimeout(() => { try { ws.close(); } catch {} resolve(); }, 2000);
          ws.addEventListener('open', () => {
            ws.send(JSON.stringify({ id: 1, method: 'Browser.close' }));
            setTimeout(() => { clearTimeout(t); try { ws.close(); } catch {} resolve(); }, 300);
          });
          ws.addEventListener('error', () => { clearTimeout(t); resolve(); });
        });
      }
    } catch {}

    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
  }
}

main()
  .catch((e) => { failed++; console.error(e); })
  .finally(() => {
    setTimeout(() => {
      try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
      console.log(`\n${failed === 0 ? '\u2713' : '\u2717'} ${passed} passed, ${failed} failed`);
      process.exit(failed === 0 ? 0 : 1);
    }, 300);
  });
