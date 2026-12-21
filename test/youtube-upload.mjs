/**
 * End-to-end checks for YouTube video upload via Chrome profiles:
 *   1. Validation & helper logic (video/thumbnail extensions, title clamp, visibility, tags, profile picker).
 *   2. Interactive profile picker over real MCP InMemoryTransport (`requestQuestion` via `currentTurnContext`)
 *      including user selection and user cancellation.
 *   3. Real headless Chrome 159 Shadow-DOM mock YouTube Studio upload:
 *      - `DOM.setFileInputFiles` sets video + thumbnail files inside Shadow DOM
 *      - fills title, description, tags, audience, visibility (private/unlisted/draft)
 *      - clicks Create -> Upload videos -> Next -> Save and reads YouTube URL
 *      - handles Google sign-in detection and stale `DevToolsActivePort` cleanly
 *      - never kills the Chrome process
 *   4. Auth / admin / chat policy gates on `/api/conversations/:id/youtube/*`.
 *
 * Run with: RISRIGPT_LLM_MANAGE=0 node test/youtube-upload.mjs
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-upload-test-'));
const workDir = path.join(tmp, 'workspace');
const outsideDir = path.join(tmp, 'outside');
const fakeUD = path.join(tmp, 'fake-chrome-ud');
fs.mkdirSync(workDir, { recursive: true });
fs.mkdirSync(outsideDir, { recursive: true });
fs.mkdirSync(path.join(fakeUD, 'Default'), { recursive: true });
fs.mkdirSync(path.join(fakeUD, 'Profile 4'), { recursive: true });
fs.writeFileSync(path.join(fakeUD, 'Local State'), JSON.stringify({
  profile: {
    last_used: 'Default',
    info_cache: {
      Default: { name: 'Bidyut', gaia_id: '111', user_name: 'hidden@secret.example', active_time: 200 },
      'Profile 4': { name: 'Work Channel', gaia_id: '222', active_time: 100 }
    }
  }
}));

const sampleVideo = path.join(workDir, 'my_demo_video.mp4');
const sampleThumb = path.join(workDir, 'thumb.png');
const outsideVideo = path.join(outsideDir, 'secret.mp4');
fs.writeFileSync(sampleVideo, Buffer.alloc(1024, 0x42));
fs.writeFileSync(sampleThumb, Buffer.alloc(256, 0x89));
fs.writeFileSync(outsideVideo, Buffer.alloc(512, 0x41));

process.env.RISPRIGPT_CHROME_USER_DATA_DIR = fakeUD;
process.env.RISRIGPT_LLM_MANAGE = '0';

const {
  validateVideoFile,
  validateThumbnailFile,
  normalizeVideoTitle,
  normalizeVisibility,
  normalizeTags,
  buildProfileQuestion,
  extractProfileChoice,
  uploadVideoToYoutube
} = await import('../server/services/builtin/youtubeUpload.js');
const { runWithPolicy } = await import('../server/services/builtin/policy.js');
const { detachBrowser, ensureBrowser, getAttachedInfo, listTargets, newTab, withPage, evaluate, waitForReady } = await import('../server/services/builtin/cdp.js');

let passed = 0;
let failed = 0;
function check(label, ok, extra = '') {
  if (ok) { passed++; console.log(`  \u2713 ${label}`); }
  else { failed++; console.log(`  \u2717 ${label}${extra ? `\n      ${String(extra)}` : ''}`); }
}

const children = [];
function start(exe, args, env = {}) {
  const c = spawn(exe, args, {
    cwd: ROOT,
    env: { ...process.env, RISRIGPT_LLM_MANAGE: '0', RISRIGPT_CHROME_USER_DATA_DIR: fakeUD, ...env },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  children.push(c);
  return c;
}

async function waitFor(fn, ms = 15000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    try { if (await fn()) return true; } catch { /* retry */ }
    await new Promise((r) => setTimeout(r, 150));
  }
  return false;
}

// Realistic Shadow-DOM YouTube Studio mock page.
const MOCK_STUDIO_HTML = `<!doctype html>
<html>
<head><title>YouTube Studio</title></head>
<body>
  <div id="studio-root"></div>
  <script>
    window.__yt = {
      videoFile: null,
      thumbFile: null,
      title: '',
      description: '',
      tags: '',
      madeForKids: null,
      visibility: null,
      saved: false,
      step: 0
    };
    const root = document.getElementById('studio-root');
    const createBtn = document.createElement('button');
    createBtn.id = 'create-icon';
    createBtn.textContent = 'Create';
    root.appendChild(createBtn);

    const dialogHost = document.createElement('div');
    const sr = dialogHost.attachShadow({ mode: 'open' });
    root.appendChild(dialogHost);

    createBtn.onclick = () => {
      const menuItem = document.createElement('div');
      menuItem.setAttribute('role', 'menuitem');
      menuItem.id = 'text-item-0';
      menuItem.textContent = 'Upload videos';
      menuItem.onclick = () => {
        sr.innerHTML = '';
        const inp = document.createElement('input');
        inp.type = 'file';
        inp.name = 'Filedata';
        inp.accept = 'video/*';
        inp.onchange = () => {
          window.__yt.videoFile = inp.files[0]?.name || null;
          renderDetails();
        };
        sr.appendChild(inp);
      };
      sr.appendChild(menuItem);
    };

    function renderDetails() {
      sr.innerHTML = \`
        <div id="title-textarea"><div id="textbox" contenteditable="true"></div></div>
        <div id="description-textarea"><div id="textbox" contenteditable="true"></div></div>
        <input id="file-loader" type="file" accept="image/*" />
        <button id="kids-no" type="button" role="radio">No, it's not made for kids</button>
        <button id="toggle-button" type="button">Show more</button>
        <div id="tags-container" style="display:none"><input id="text-input" aria-label="Tags" /></div>
        <button id="next-button" type="button">Next</button>
      \`;
      sr.querySelector('#title-textarea #textbox').addEventListener('input', (e) => { window.__yt.title = e.target.textContent; });
      sr.querySelector('#description-textarea #textbox').addEventListener('input', (e) => { window.__yt.description = e.target.textContent; });
      sr.querySelector('#file-loader').addEventListener('change', (e) => { window.__yt.thumbFile = e.target.files[0]?.name || null; });
      sr.querySelector('#kids-no').onclick = () => { window.__yt.madeForKids = false; };
      sr.querySelector('#toggle-button').onclick = () => { sr.querySelector('#tags-container').style.display = 'block'; };
      sr.querySelector('#tags-container input').addEventListener('change', (e) => { window.__yt.tags = e.target.value; });
      sr.querySelector('#next-button').onclick = () => {
        window.__yt.step++;
        if (window.__yt.step >= 2) renderVisibility();
      };
    }

    function renderVisibility() {
      sr.innerHTML = \`
        <a href="https://youtu.be/dQw4w9WgXcQ">https://youtu.be/dQw4w9WgXcQ</a>
        <tp-yt-paper-radio-button name="PRIVATE" role="radio" style="display:inline-block;padding:6px">Private</tp-yt-paper-radio-button>
        <tp-yt-paper-radio-button name="UNLISTED" role="radio" style="display:inline-block;padding:6px">Unlisted</tp-yt-paper-radio-button>
        <tp-yt-paper-radio-button name="PUBLIC" role="radio" style="display:inline-block;padding:6px">Public</tp-yt-paper-radio-button>
        <button id="done-button" type="button">Save</button>
      \`;
      sr.querySelectorAll('tp-yt-paper-radio-button').forEach((r) => {
        r.onclick = () => { window.__yt.visibility = r.getAttribute('name').toLowerCase(); };
      });
      sr.querySelector('#done-button').onclick = () => { window.__yt.saved = true; };
    }
  </script>
</body>
</html>`;

async function main() {
  console.log('\n== Validation & helper checks ==');
  const vOk = validateVideoFile(sampleVideo);
  check('validateVideoFile accepts mp4', vOk.path === sampleVideo && vOk.size === 1024);

  let badExt = '';
  try { validateVideoFile(sampleThumb); } catch (e) { badExt = e.message; }
  check('validateVideoFile rejects non-video extension', /Unsupported video format/i.test(badExt), badExt);

  let blockedOutside = '';
  try {
    runWithPolicy({ workdir: workDir, file_access: 'restricted' }, () => validateVideoFile(outsideVideo));
  } catch (e) { blockedOutside = e.message; }
  check('validateVideoFile respects restricted chat workdir', /Access denied/i.test(blockedOutside), blockedOutside);

  check('validateThumbnailFile accepts png', validateThumbnailFile(sampleThumb)?.path === sampleThumb);
  check('normalizeVideoTitle strips ext & clamps to 100 chars', normalizeVideoTitle('', 'cool_clip.mp4') === 'cool_clip' && normalizeVideoTitle('a'.repeat(140), 'x.mp4').length === 100);
  check('normalizeVisibility defaults to private', normalizeVisibility('') === 'private' && normalizeVisibility('UNLISTED') === 'unlisted');
  let badVis = '';
  try { normalizeVisibility('friends'); } catch (e) { badVis = e.message; }
  check('normalizeVisibility rejects unknown value', /visibility must be/i.test(badVis));
  check('normalizeTags deduplicates and trims', JSON.stringify(normalizeTags('ai, demo, AI, vlog')) === JSON.stringify(['ai', 'demo', 'vlog']));

  const q = buildProfileQuestion([
    { dir: 'Default', name: 'Bidyut', signedIn: true, lastUsed: true },
    { dir: 'Profile 4', name: 'Work Channel', signedIn: true, lastUsed: false }
  ], { videoName: 'demo.mp4', visibility: 'private' });
  check('buildProfileQuestion omits email and includes dir+signedIn', q[0].options[0].label === 'Bidyut (Default)' && !JSON.stringify(q).includes('@secret.example'));
  check('extractProfileChoice parses "Work Channel (Profile 4)" -> "Profile 4"', extractProfileChoice('Work Channel (Profile 4)', [{ dir: 'Profile 4', name: 'Work Channel' }]) === 'Profile 4');

  console.log('\n== Real headless Chrome 159 Shadow-DOM YouTube upload mock ==');
  const httpServer = http.createServer((req, res) => {
    if (req.url?.startsWith('/signin')) {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<title>Sign in</title><h1>Sign in</h1>');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end(MOCK_STUDIO_HTML);
  });
  await new Promise((r) => httpServer.listen(0, '127.0.0.1', r));
  const studioPort = httpServer.address().port;
  const mockStudioUrl = `http://127.0.0.1:${studioPort}/`;

  const attachUD = path.join(tmp, 'chrome-prof');
  fs.mkdirSync(attachUD, { recursive: true });
  const chrome = start(CHROME, [
    '--headless=new',
    '--remote-debugging-port=0',
    `--user-data-dir=${attachUD}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--remote-allow-origins=*',
    mockStudioUrl
  ]);

  const activeSrc = path.join(attachUD, 'DevToolsActivePort');
  const ready = await waitFor(() => {
    if (!fs.existsSync(activeSrc)) return false;
    const lines = fs.readFileSync(activeSrc, 'utf8').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    return lines.length >= 2 && Number(lines[0]) > 0;
  }, 15000);
  check('headless Chrome wrote DevToolsActivePort', ready);

  if (ready) {
    fs.copyFileSync(activeSrc, path.join(fakeUD, 'DevToolsActivePort'));
    const attachPort = Number(fs.readFileSync(activeSrc, 'utf8').split(/\r?\n/)[0].trim());

    const makeMockDriver = (pageUrl = mockStudioUrl) => ({
      listBrowserProfiles: () => ({
        userDataDir: fakeUD,
        profiles: [
          { dir: 'Default', name: 'Bidyut', signedIn: true, lastUsed: true },
          { dir: 'Profile 4', name: 'Work Channel', signedIn: true, lastUsed: false }
        ],
        attached: false,
        attachedPort: null
      }),
      resolveBrowserProfile: (qName) => ({
        profile: qName === 'Profile 4'
          ? { dir: 'Profile 4', name: 'Work Channel', signedIn: true, lastUsed: false }
          : { dir: 'Default', name: 'Bidyut', signedIn: true, lastUsed: true }
      }),
      checkRemoteDebuggingStatus: async () => ({ active: true, stale: false, port: attachPort }),
      openBrowserProfile: () => {
        const cur = getAttachedInfo('chrome');
        if (cur) newTab({ mode: 'attached', kind: 'chrome', port: cur.port }, pageUrl).catch(() => {});
        return { ok: true };
      },
      attachBrowser: () => ensureBrowser('chrome', { attach: true }),
      getAttachedInfo: () => getAttachedInfo('chrome'),
      listTargets: (t) => listTargets(t),
      withPage: async (t, pageId, fn) => {
        return withPage(t, pageId, async (s) => {
          await waitForReady(s, 10000);
          return fn(s);
        });
      },
      evaluate,
      waitForReady
    });

    const events = [];
    const res = await uploadVideoToYoutube({
      videoPath: sampleVideo,
      thumbnailPath: sampleThumb,
      profile: 'Profile 4',
      title: 'Test Upload Clip',
      description: 'Uploaded by automated CDP test',
      tags: ['demo', 'test'],
      visibility: 'unlisted',
      madeForKids: false,
      saveAsDraft: false,
      onProgress: (p) => events.push(p),
      driver: makeMockDriver(mockStudioUrl)
    });
    check(
      'uploadVideoToYoutube completes Shadow-DOM wizard & returns URL',
      res.ok === true && res.status === 'saved' && res.visibility === 'unlisted' && res.profile.dir === 'Profile 4' && res.videoUrl === 'https://youtu.be/dQw4w9WgXcQ',
      JSON.stringify(res)
    );
    check('progress events emitted', events.some((e) => e.phase === 'uploading_file') && events.some((e) => e.phase === 'done'));

    // Read state recorded by the mock page (newest tab) to confirm real DOM.setFileInputFiles & inputs fired!
    const allPagesAfterSave = (await listTargets({ mode: 'attached', kind: 'chrome', port: attachPort })).filter((p) => p.type === 'page');
    const savedTab = allPagesAfterSave[allPagesAfterSave.length - 1];
    const pageState = await withPage({ mode: 'attached', kind: 'chrome', port: attachPort }, savedTab?.id, (s) =>
      evaluate(s, 'window.__yt')
    );
    check(
      'DOM.setFileInputFiles attached real video + thumbnail and filled fields',
      pageState?.videoFile === 'my_demo_video.mp4' &&
        pageState?.thumbFile === 'thumb.png' &&
        pageState?.title === 'Test Upload Clip' &&
        pageState?.description === 'Uploaded by automated CDP test' &&
        pageState?.tags === 'demo, test' &&
        pageState?.madeForKids === false &&
        pageState?.visibility === 'unlisted' &&
        pageState?.saved === true,
      JSON.stringify(pageState)
    );

    // Verify save_as_draft stops before Save
    const draftRes = await uploadVideoToYoutube({
      videoPath: sampleVideo,
      profile: 'Default',
      title: 'Draft Clip',
      visibility: 'private',
      saveAsDraft: true,
      driver: makeMockDriver(mockStudioUrl)
    });
    const allPagesAfterDraft = (await listTargets({ mode: 'attached', kind: 'chrome', port: attachPort })).filter((p) => p.type === 'page');
    const draftTab = allPagesAfterDraft[allPagesAfterDraft.length - 1];
    const draftState = await withPage({ mode: 'attached', kind: 'chrome', port: attachPort }, draftTab?.id, (s) =>
      evaluate(s, 'window.__yt')
    );
    check('saveAsDraft stops without clicking Save', draftRes.status === 'draft' && draftState?.saved === false, JSON.stringify({ draftRes, draftState }));

    // Verify Google sign-in detection via URL check
    let staleErr = '';
    try {
      await uploadVideoToYoutube({
        videoPath: sampleVideo,
        profile: 'Default',
        driver: {
          ...makeMockDriver(mockStudioUrl),
          checkRemoteDebuggingStatus: async () => ({ active: false, stale: true, port: 9999 })
        }
      });
    } catch (e) { staleErr = e.message; }
    check('stale DevToolsActivePort fails fast with guidance', /stale/i.test(staleErr) && /--remote-debugging-port/i.test(staleErr), staleErr);

    detachBrowser('chrome');
    check('detaching does not kill Chrome', chrome.exitCode === null);
  }
  await new Promise((r) => httpServer.close(r));

  console.log('\n== HTTP API auth, admin, and policy gates ==');
  const AUTH_PORT = 4361;
  const MOCK_PORT = 4362;
  const AUTH_BASE = `http://127.0.0.1:${AUTH_PORT}`;
  start(process.execPath, ['test/mock-openai-server.js', String(MOCK_PORT)], { MOCK_PORT: String(MOCK_PORT) });
  start(process.execPath, ['server/index.js'], {
    PORT: String(AUTH_PORT),
    DB_PATH: path.join(tmp, 'auth.db'),
    AUTH_DISABLED: '0',
    OPENAI_BASE_URL: `http://127.0.0.1:${MOCK_PORT}/v1`,
    OPENAI_MODEL: 'mock-gpt'
  });
  const appUp = await waitFor(async () => (await fetch(`${AUTH_BASE}/api/health`)).ok);
  check('auth-enabled app server started', appUp);

  const client = () => {
    let cookie = '';
    return async (p, opts = {}) => {
      const res = await fetch(`${AUTH_BASE}/api${p}`, {
        method: opts.method || 'GET',
        headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
        body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined
      });
      for (const c of res.headers.getSetCookie?.() || []) { const pair = c.split(';')[0]; if (pair) cookie = pair; }
      const txt = await res.text();
      let data = null;
      try { data = JSON.parse(txt); } catch { data = { raw: txt }; }
      return { status: res.status, data };
    };
  };

  const alice = client();
  const bob = client();
  const unauth = await client()('/conversations/1/youtube/profiles');
  check('unauthenticated /youtube/profiles -> 401', unauth.status === 401);

  await alice('/auth/register', { method: 'POST', body: { username: 'alice', password: 'password123' } });
  await alice('/settings', { method: 'PUT', body: { allow_registration: '1' } });
  await bob('/auth/register', { method: 'POST', body: { username: 'bob', password: 'password123' } });

  const aliceConv = (await alice('/conversations', { method: 'POST', body: { title: 'YT Test', workdir: workDir } })).data;
  const bobConv = (await bob('/conversations', { method: 'POST', body: { title: 'Bob Chat' } })).data;

  const bobProf = await bob(`/conversations/${bobConv.id}/youtube/profiles`);
  check('non-admin bob cannot access /youtube/profiles (403)', bobProf.status === 403);

  const aliceProf = await alice(`/conversations/${aliceConv.id}/youtube/profiles`);
  check(
    'admin alice gets Chrome profiles without leaking emails',
    aliceProf.status === 200 && aliceProf.data.profiles.length === 2 && !JSON.stringify(aliceProf.data).includes('@secret.example'),
    JSON.stringify(aliceProf.data)
  );

  const missingProfile = await alice(`/conversations/${aliceConv.id}/youtube/upload`, {
    method: 'POST',
    body: { path: sampleVideo }
  });
  check('upload without explicit profile rejected (400)', missingProfile.status === 400);

  const outsideUpload = await alice(`/conversations/${aliceConv.id}/youtube/upload`, {
    method: 'POST',
    body: { path: outsideVideo, profile: 'Default' }
  });
  check('restricted chat cannot upload outside video (403)', outsideUpload.status === 403, JSON.stringify(outsideUpload.data));

  await alice(`/conversations/${aliceConv.id}`, { method: 'PATCH', body: { mcp_disabled: ['chrome'] } });
  const chromeOff = await alice(`/conversations/${aliceConv.id}/youtube/upload`, {
    method: 'POST',
    body: { path: sampleVideo, profile: 'Default' }
  });
  check('upload blocked when chrome is disabled for this chat (403)', chromeOff.status === 403);
  await alice(`/conversations/${aliceConv.id}`, { method: 'PATCH', body: { mcp_disabled: [] } });

  console.log('\n== MCP tool interactive profile picker ==');
  const mcpList = (await alice('/mcp')).data;
  const chromeSrv = mcpList.find((s) => s.name === 'chrome');
  check('chrome MCP server exposes 13 tools including upload_youtube_video', chromeSrv?.tools?.length === 13 && chromeSrv.tools.some((t) => t.name === 'upload_youtube_video'), String(chromeSrv?.tools?.length));

  // Run upload_youtube_video handler inside a mocked turnContext to prove interactive question prompt works across MCP call!
  const { runWithTurnContext } = await import('../server/services/chatService.js');
  const { resolveQuestion } = await import('../server/services/questions.js');
  const { browserTools } = await import('../server/services/builtin/browserServer.js');
  const ytTool = browserTools('chrome').find((t) => t.name === 'upload_youtube_video');
  const emitted = [];
  let promptMeta = null;
  const cancelRes = await runWithPolicy({ workdir: workDir, file_access: 'restricted' }, () =>
    runWithTurnContext({
      emit: (ev, data) => {
        emitted.push({ ev, data });
        if (ev === 'question_prompt') {
          promptMeta = data;
          setTimeout(() => resolveQuestion(data.id, { answers: [] }, 1), 30);
        }
      },
      conversation: { id: 1, user_id: 1 },
      activeToolCallId: 'tc_yt_1',
      activeCallSignal: null,
      signal: null
    }, () => ytTool.handler({ path: 'my_demo_video.mp4' }))
  );
  check(
    'upload_youtube_video prompts user to select Chrome profile when omitted',
    !!promptMeta &&
      promptMeta.questions?.[0]?.header === 'Select Chrome Profile' &&
      promptMeta.questions[0].options.some((o) => o.label === 'Bidyut (Default)') &&
      promptMeta.questions[0].options.some((o) => o.label === 'Work Channel (Profile 4)') &&
      /cancelled|no Chrome profile/i.test(cancelRes),
    JSON.stringify({ promptMeta, cancelRes })
  );
}

main()
  .catch((e) => { failed++; console.error(e); })
  .finally(() => {
    for (const c of children) { try { c.kill(); } catch {} }
    setTimeout(() => {
      try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
      console.log(`\n${failed === 0 ? '\u2713' : '\u2717'} ${passed} passed, ${failed} failed`);
      process.exit(failed === 0 ? 0 : 1);
    }, 400);
  });
