/**
 * End-to-end checks for YouTube video upload via Chrome (`C:\AI\ChromeProfile`):
 *   1. Validation & dedicated-profile guards (video/thumbnail extensions, title clamp,
 *      visibility, tags, default `C:\AI\ChromeProfile`, refusal of default Chrome/Edge
 *      User Data dirs and refusal of any `profile` argument).
 *   2. Real headless Chrome Shadow-DOM mock YouTube Studio upload using dedicated
 *      `--user-data-dir` + `--remote-debugging-port`:
 *      - `DOM.setFileInputFiles` sets video + thumbnail files inside Shadow DOM
 *      - fills title, description, tags, audience, visibility (private/unlisted/draft)
 *      - clicks Create -> Upload videos -> Next -> Save and reads YouTube URL
 *      - detects Google sign-in page cleanly
 *      - never kills Chrome on completion or teardown
 *   3. Auth / admin / chat policy gates on `/api/conversations/:id/youtube/*`,
 *      plus confirmation that `/api/browser/*`, `/youtube/profiles`, `/youtube/open-profile`,
 *      `browser` MCP server, and `list_profiles` tools are all removed (and stale `browser`
 *      rows in `mcp_servers` are pruned on boot).
 *
 * Run with: RISRIGPT_LLM_MANAGE=0 node test/youtube-upload.mjs
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-upload-test-'));
const workDir = path.join(tmp, 'workspace');
const outsideDir = path.join(tmp, 'outside');
const testChromeProfile = path.join(tmp, 'ChromeProfile');
const TEST_YT_PORT = 9429;
fs.mkdirSync(workDir, { recursive: true });
fs.mkdirSync(outsideDir, { recursive: true });

const sampleVideo = path.join(workDir, 'my_demo_video.mp4');
const sampleThumb = path.join(workDir, 'thumb.png');
const outsideVideo = path.join(outsideDir, 'secret.mp4');
fs.writeFileSync(sampleVideo, Buffer.alloc(1024, 0x42));
fs.writeFileSync(sampleThumb, Buffer.alloc(256, 0x89));
fs.writeFileSync(outsideVideo, Buffer.alloc(512, 0x41));

process.env.RISRIGPT_LLM_MANAGE = '0';

const {
  DEFAULT_YOUTUBE_CHROME_USER_DATA_DIR,
  assertNotDefaultUserDataDir,
  resolveBrowserProfileDir,
  resolveYoutubeChromeUserDataDir,
  ensureBrowser,
  ensureYoutubeChrome,
  findBrowserExe,
  listTargets,
  newTab,
  withPage,
  evaluate,
  waitForReady,
  stopBrowsers
} = await import('../server/services/builtin/cdp.js');
const {
  validateVideoFile,
  validateThumbnailFile,
  normalizeVideoTitle,
  normalizeVisibility,
  normalizeTags,
  uploadVideoToYoutube,
  formatYoutubeUploadResult
} = await import('../server/services/builtin/youtubeUpload.js');
const { runWithPolicy } = await import('../server/services/builtin/policy.js');

let passed = 0;
let failed = 0;
function check(label, ok, extra = '') {
  if (ok) { passed++; console.log(`  \u2713 ${label}`); }
  else { failed++; console.log(`  \u2717 ${label}${extra ? `\n      ${String(extra).split('\n').join('\n      ')}` : ''}`); }
}

const children = [];
function start(exe, args, env = {}) {
  const c = spawn(exe, args, {
    cwd: ROOT,
    env: { ...process.env, RISRIGPT_LLM_MANAGE: '0', ...env },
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

// Realistic Polymer / Shadow-DOM YouTube Studio mock page:
// - Includes background dashboard links to OLD unrelated videos (must be ignored!)
// - Simulates "Uploading 45%" -> "Upload complete" with aria-disabled="true" on ytcp-button#done-button
// - Uses Shadow-DOM inner <button> inside <ytcp-button id="done-button"> and aria-checked on radio buttons
// - Transitions to <ytcp-video-share-dialog> on real Save (unless ?stuckDraft=1 simulates a failed Save)
const MOCK_STUDIO_HTML = `<!doctype html>
<html>
<head><title>YouTube Studio</title></head>
<body>
  <div id="dashboard-behind">
    <a href="https://www.youtube.com/watch?v=OLD_DASHBOARD_VID">Old Video</a>
    <a href="https://studio.youtube.com/video/OLD_STUDIO_ID/analytics">Old Analytics</a>
  </div>
  <div id="studio-root"></div>
  <script>
    const stuckDraft = location.search.includes('stuckDraft=1');
    window.__yt = {
      videoFile: null,
      thumbFile: null,
      title: '',
      description: '',
      tags: '',
      madeForKids: null,
      visibility: null,
      saved: false,
      uploadFinished: false,
      step: 0
    };
    const root = document.getElementById('studio-root');
    const createBtn = document.createElement('button');
    createBtn.id = 'create-icon';
    createBtn.textContent = 'Create';
    root.appendChild(createBtn);

    const dialogHost = document.createElement('ytcp-uploads-dialog');
    dialogHost.style.display = 'block';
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
        <tp-yt-paper-radio-button name="VIDEO_MADE_FOR_KIDS_NOT_MFK" role="radio" aria-checked="false" style="display:inline-block;padding:6px">No, it's not made for kids</tp-yt-paper-radio-button>
        <button id="toggle-button" type="button">Show more</button>
        <div id="tags-container" style="display:none"><input id="text-input" aria-label="Tags" /></div>
        <ytcp-button id="next-button" style="display:inline-block"><button type="button">Next</button></ytcp-button>
      \`;
      sr.querySelector('#title-textarea #textbox').addEventListener('input', (e) => { window.__yt.title = e.target.textContent; });
      sr.querySelector('#description-textarea #textbox').addEventListener('input', (e) => { window.__yt.description = e.target.textContent; });
      sr.querySelector('#file-loader').addEventListener('change', (e) => { window.__yt.thumbFile = e.target.files[0]?.name || null; });
      const kidsNo = sr.querySelector('tp-yt-paper-radio-button[name="VIDEO_MADE_FOR_KIDS_NOT_MFK"]');
      kidsNo.onclick = () => {
        window.__yt.madeForKids = false;
        kidsNo.setAttribute('aria-checked', 'true');
        kidsNo.setAttribute('checked', '');
      };
      sr.querySelector('#toggle-button').onclick = () => { sr.querySelector('#tags-container').style.display = 'block'; };
      sr.querySelector('#tags-container input').addEventListener('change', (e) => { window.__yt.tags = e.target.value; });
      sr.querySelector('#next-button button').onclick = () => {
        window.__yt.step++;
        if (window.__yt.step >= 2) renderVisibility();
      };
    }

    function renderVisibility() {
      sr.innerHTML = \`
        <a href="https://www.youtube.com/watch?v=TLqvQ-dc6I8">Learn about YouTube visibility</a>
        <ytcp-video-info><a href="https://youtu.be/dQw4w9WgXcQ">https://youtu.be/dQw4w9WgXcQ</a></ytcp-video-info>
        <tp-yt-paper-radio-button name="PRIVATE" role="radio" aria-checked="false" style="display:inline-block;padding:6px">Private</tp-yt-paper-radio-button>
        <tp-yt-paper-radio-button name="UNLISTED" role="radio" aria-checked="false" style="display:inline-block;padding:6px">Unlisted</tp-yt-paper-radio-button>
        <tp-yt-paper-radio-button name="PUBLIC" role="radio" aria-checked="false" style="display:inline-block;padding:6px">Public</tp-yt-paper-radio-button>
        <ytcp-video-upload-progress style="display:block"><span class="progress-label">Uploading 45% ...</span></ytcp-video-upload-progress>
        <ytcp-button id="done-button" aria-disabled="true" style="display:inline-block"></ytcp-button>
      \`;
      const doneHost = sr.querySelector('#done-button');
      const doneSr = doneHost.attachShadow({ mode: 'open' });
      const innerDoneBtn = document.createElement('button');
      innerDoneBtn.type = 'button';
      innerDoneBtn.textContent = 'Save';
      innerDoneBtn.disabled = true;
      doneSr.appendChild(innerDoneBtn);

      const prog = sr.querySelector('.progress-label');
      setTimeout(() => {
        prog.textContent = 'Upload complete ... Processing will begin shortly';
        window.__yt.uploadFinished = true;
        doneHost.removeAttribute('aria-disabled');
        innerDoneBtn.disabled = false;
      }, 900);

      sr.querySelectorAll('tp-yt-paper-radio-button').forEach((r) => {
        r.onclick = () => {
          sr.querySelectorAll('tp-yt-paper-radio-button').forEach((x) => {
            x.setAttribute('aria-checked', 'false');
            x.removeAttribute('checked');
          });
          r.setAttribute('aria-checked', 'true');
          r.setAttribute('checked', '');
          window.__yt.visibility = r.getAttribute('name').toLowerCase();
        };
      });

      innerDoneBtn.onclick = () => {
        if (innerDoneBtn.disabled || stuckDraft) return;
        window.__yt.saved = true;
        dialogHost.style.display = 'none';
        const share = document.createElement('ytcp-video-share-dialog');
        share.style.display = 'block';
        share.innerHTML = '<h2>Video saved</h2><a href="https://youtu.be/dQw4w9WgXcQ">https://youtu.be/dQw4w9WgXcQ</a>';
        root.appendChild(share);
      };
    }
  </script>
</body>
</html>`;

let ytTestChromePid = null;

async function main() {
  console.log('\n== Validation & dedicated C:\\AI\\ChromeProfile guards ==');
  if (process.platform === 'win32') {
    check(
      'default Chrome & YouTube profile dir are both C:\\AI\\ChromeProfile',
      DEFAULT_YOUTUBE_CHROME_USER_DATA_DIR === 'C:\\AI\\ChromeProfile' &&
        resolveYoutubeChromeUserDataDir() === 'C:\\AI\\ChromeProfile' &&
        resolveBrowserProfileDir('chrome') === 'C:\\AI\\ChromeProfile'
    );
    const defaultChromeUD = path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'Google', 'Chrome', 'User Data');
    let blockedDefault = '';
    try { assertNotDefaultUserDataDir(defaultChromeUD); } catch (e) { blockedDefault = e.message; }
    check('assertNotDefaultUserDataDir rejects default Chrome User Data dir', /not allowed/i.test(blockedDefault), blockedDefault);

    let blockedSub = '';
    try { assertNotDefaultUserDataDir(path.join(defaultChromeUD, 'Default')); } catch (e) { blockedSub = e.message; }
    check('assertNotDefaultUserDataDir rejects existing profile subdir', /not allowed/i.test(blockedSub), blockedSub);
  }

  let rejProf = '';
  try { await uploadVideoToYoutube({ videoPath: sampleVideo, profile: 'Default' }); } catch (e) { rejProf = e.message; }
  check('uploadVideoToYoutube rejects existing profile argument', /cannot be used/i.test(rejProf), rejProf);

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

  console.log('\n== Real headless Chrome Shadow-DOM YouTube upload mock ==');
  const chromeExe = findBrowserExe('chrome');
  const httpServer = http.createServer((req, res) => {
    if (req.url?.startsWith('/ServiceLogin')) {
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
  const mockSigninUrl = `http://127.0.0.1:${studioPort}/ServiceLogin`;

  if (chromeExe) {
    process.env.RISRIGPT_YOUTUBE_CHROME_USER_DATA_DIR = testChromeProfile;
    process.env.RISRIGPT_YOUTUBE_CHROME_PORT = String(TEST_YT_PORT);

    const makeMockDriver = (pageUrl = mockStudioUrl) => ({
      studioUrl: pageUrl,
      ensureYoutubeChrome: (opts) => ensureYoutubeChrome({ ...opts, headless: true }),
      newTab: (port, url) => newTab(port, url),
      withPage: (port, pageId, fn) => withPage(port, pageId, async (s) => {
        await waitForReady(s, 10000);
        return fn(s);
      }),
      evaluate,
      waitForReady
    });

    const events = [];
    const res = await uploadVideoToYoutube({
      videoPath: sampleVideo,
      thumbnailPath: sampleThumb,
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
      'uploadVideoToYoutube waits for upload, clicks Polymer Save, confirms share dialog & ignores help/dashboard links',
      res.ok === true &&
        res.status === 'saved' &&
        res.visibility === 'unlisted' &&
        res.userDataDir === testChromeProfile &&
        res.videoUrl === 'https://youtu.be/dQw4w9WgXcQ' &&
        res.studioUrl === 'https://studio.youtube.com/video/dQw4w9WgXcQ/edit' &&
        !res.videoUrl.includes('TLqvQ-dc6I8') &&
        !res.studioUrl.includes('OLD_STUDIO_ID') &&
        fs.existsSync(testChromeProfile),
      JSON.stringify(res)
    );
    check('formatYoutubeUploadResult reports dedicated Chrome dir', formatYoutubeUploadResult(res).includes(testChromeProfile));
    check('progress events emitted', events.some((e) => e.phase === 'uploading_file') && events.some((e) => e.phase === 'done'));

    const allPagesAfterSave = (await listTargets(TEST_YT_PORT)).filter((p) => p.type === 'page');
    const savedTab = allPagesAfterSave.find((p) => p.url.startsWith(mockStudioUrl)) || allPagesAfterSave[0];
    const pageState = await withPage(TEST_YT_PORT, savedTab?.id, (s) => evaluate(s, 'window.__yt'));
    check(
      'DOM.setFileInputFiles attached real video + thumbnail, waited for upload completion, and confirmed Save',
      pageState?.videoFile === 'my_demo_video.mp4' &&
        pageState?.thumbFile === 'thumb.png' &&
        pageState?.title === 'Test Upload Clip' &&
        pageState?.description === 'Uploaded by automated CDP test' &&
        pageState?.tags === 'demo, test' &&
        pageState?.madeForKids === false &&
        pageState?.visibility === 'unlisted' &&
        pageState?.uploadFinished === true &&
        pageState?.saved === true,
      JSON.stringify(pageState)
    );

    // Verify save_as_draft stops before Save
    const draftRes = await uploadVideoToYoutube({
      videoPath: sampleVideo,
      title: 'Draft Clip',
      visibility: 'private',
      saveAsDraft: true,
      driver: makeMockDriver(mockStudioUrl)
    });
    const allPagesAfterDraft = (await listTargets(TEST_YT_PORT)).filter((p) => p.type === 'page');
    const draftTab = allPagesAfterDraft.find((p) => p.id !== savedTab?.id && p.url.startsWith(mockStudioUrl)) || allPagesAfterDraft[0];
    const draftState = await withPage(TEST_YT_PORT, draftTab?.id, (s) => evaluate(s, 'window.__yt'));
    check('saveAsDraft stops without clicking Save', draftRes.status === 'draft' && draftState?.saved === false, JSON.stringify({ draftRes, draftState }));

    // Verify stuck-in-draft upload fails loudly instead of falsely claiming success
    let stuckErr = '';
    try {
      await uploadVideoToYoutube({
        videoPath: sampleVideo,
        title: 'Stuck Draft Clip',
        visibility: 'private',
        confirmTimeoutMs: 2200,
        driver: makeMockDriver(`${mockStudioUrl}?stuckDraft=1`)
      });
    } catch (e) { stuckErr = e.message; }
    check('stuck-in-draft upload throws PolicyError instead of false success', /still in Draft/i.test(stuckErr), stuckErr);

    // Verify Google sign-in detection
    let signInErr = '';
    try {
      await uploadVideoToYoutube({
        videoPath: sampleVideo,
        driver: makeMockDriver(mockSigninUrl)
      });
    } catch (e) { signInErr = e.message; }
    check('sign-in page is detected with clear instructions', /not signed in to YouTube Studio/i.test(signInErr) && signInErr.includes(testChromeProfile), signInErr);

    // Verify Chrome automation (ensureBrowser('chrome')) and YouTube upload share the exact same running Chrome instance & port!
    const autoInfo = await ensureBrowser('chrome', { headless: true });
    check(
      'ensureBrowser("chrome") reuses the exact same Chrome session & profile as YouTube upload',
      autoInfo.reused === true && autoInfo.port === TEST_YT_PORT && autoInfo.profile === testChromeProfile,
      JSON.stringify(autoInfo)
    );

    // Verify stopBrowsers() does NOT kill the shared YouTube Chrome process
    stopBrowsers();
    const stillAlive = await waitFor(async () => (await listTargets(TEST_YT_PORT)).length > 0, 2000);
    check('stopBrowsers leaves dedicated YouTube Chrome open', stillAlive);

    // Close our test headless Chrome cleanly via CDP Browser.close so no stray headless process remains
    try {
      const ver = await (await fetch(`http://127.0.0.1:${TEST_YT_PORT}/json/version`)).json();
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

    delete process.env.RISRIGPT_YOUTUBE_CHROME_USER_DATA_DIR;
    delete process.env.RISRIGPT_YOUTUBE_CHROME_PORT;
  }
  await new Promise((r) => httpServer.close(r));

  console.log('\n== HTTP API auth, admin, policy gates & stale browser row cleanup ==');
  const AUTH_PORT = 4361;
  const MOCK_PORT = 4362;
  const AUTH_BASE = `http://127.0.0.1:${AUTH_PORT}`;
  const authDbPath = path.join(tmp, 'auth.db');

  // Seed a stale `browser` built-in row in mcp_servers to verify ensureBuiltinServers prunes it on boot!
  {
    const seedDb = new DatabaseSync(authDbPath);
    seedDb.exec(`
      CREATE TABLE IF NOT EXISTS mcp_servers (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL UNIQUE,
        transport TEXT NOT NULL DEFAULT 'stdio',
        command TEXT,
        args TEXT DEFAULT '[]',
        url TEXT,
        headers TEXT DEFAULT '{}',
        env TEXT DEFAULT '{}',
        enabled INTEGER NOT NULL DEFAULT 1,
        builtin_key TEXT,
        approval TEXT NOT NULL DEFAULT 'auto',
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
    `);
    seedDb.prepare("INSERT INTO mcp_servers (name, transport, builtin_key, enabled) VALUES ('browser', 'builtin', 'browser', 1)").run();
    seedDb.close();
  }

  start(process.execPath, ['test/mock-openai-server.js', String(MOCK_PORT)], { MOCK_PORT: String(MOCK_PORT) });
  start(process.execPath, ['server/index.js'], {
    PORT: String(AUTH_PORT),
    DB_PATH: authDbPath,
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
  const unauth = await client()('/conversations/1/youtube/status');
  check('unauthenticated /youtube/status -> 401', unauth.status === 401);

  await alice('/auth/register', { method: 'POST', body: { username: 'alice', password: 'password123' } });
  await alice('/settings', { method: 'PUT', body: { allow_registration: '1' } });
  await bob('/auth/register', { method: 'POST', body: { username: 'bob', password: 'password123' } });

  const aliceConv = (await alice('/conversations', { method: 'POST', body: { title: 'YT Test', workdir: workDir } })).data;
  const bobConv = (await bob('/conversations', { method: 'POST', body: { title: 'Bob Chat' } })).data;

  const removedBrowserApi = await alice('/browser/current');
  check('removed /api/browser/current returns 404', removedBrowserApi.status === 404);
  const removedProfilesApi = await alice(`/conversations/${aliceConv.id}/youtube/profiles`);
  check('removed /youtube/profiles returns 404', removedProfilesApi.status === 404);
  const removedOpenProfileApi = await alice(`/conversations/${aliceConv.id}/youtube/open-profile`, { method: 'POST', body: { profile: 'Default' } });
  check('removed /youtube/open-profile returns 404', removedOpenProfileApi.status === 404);

  const bobStatus = await bob(`/conversations/${bobConv.id}/youtube/status`);
  check('non-admin bob cannot access /youtube/status (403)', bobStatus.status === 403);

  const aliceStatus = await alice(`/conversations/${aliceConv.id}/youtube/status`);
  check(
    'admin alice gets dedicated C:\\AI\\ChromeProfile status',
    aliceStatus.status === 200 &&
      aliceStatus.data.userDataDir === DEFAULT_YOUTUBE_CHROME_USER_DATA_DIR &&
      aliceStatus.data.chromeEnabled === true &&
      !('profiles' in aliceStatus.data),
    JSON.stringify(aliceStatus.data)
  );

  const rejectProfileUpload = await alice(`/conversations/${aliceConv.id}/youtube/upload`, {
    method: 'POST',
    body: { path: sampleVideo, profile: 'Default' }
  });
  check('upload passing existing profile rejected (400)', rejectProfileUpload.status === 400, JSON.stringify(rejectProfileUpload.data));

  const outsideUpload = await alice(`/conversations/${aliceConv.id}/youtube/upload`, {
    method: 'POST',
    body: { path: outsideVideo }
  });
  check('restricted chat cannot upload outside video (403)', outsideUpload.status === 403, JSON.stringify(outsideUpload.data));

  await alice(`/conversations/${aliceConv.id}`, { method: 'PATCH', body: { mcp_disabled: ['chrome'] } });
  const chromeOff = await alice(`/conversations/${aliceConv.id}/youtube/upload`, {
    method: 'POST',
    body: { path: sampleVideo }
  });
  check('upload blocked when chrome is disabled for this chat (403)', chromeOff.status === 403);
  await alice(`/conversations/${aliceConv.id}`, { method: 'PATCH', body: { mcp_disabled: [] } });

  console.log('\n== MCP registry checks ==');
  const mcpList = (await alice('/mcp')).data;
  check('stale browser MCP server row was pruned on boot', !mcpList.some((s) => s.name === 'browser'));
  const chromeSrv = mcpList.find((s) => s.name === 'chrome');
  check(
    'chrome MCP server exposes 13 tools (with upload_youtube_video + ask_gemini, without list_profiles)',
    chromeSrv?.tools?.length === 13 &&
      chromeSrv.tools.some((t) => t.name === 'upload_youtube_video') &&
      chromeSrv.tools.some((t) => t.name === 'ask_gemini') &&
      !chromeSrv.tools.some((t) => t.name === 'list_profiles'),
    JSON.stringify(chromeSrv?.tools?.map((t) => t.name))
  );
  const edgeSrv = mcpList.find((s) => s.name === 'edge');
  check(
    'edge MCP server exposes 11 tools (no list_profiles, no upload_youtube_video, no ask_gemini)',
    edgeSrv?.tools?.length === 11 &&
      !edgeSrv.tools.some((t) => t.name === 'list_profiles') &&
      !edgeSrv.tools.some((t) => t.name === 'upload_youtube_video') &&
      !edgeSrv.tools.some((t) => t.name === 'ask_gemini'),
    JSON.stringify(edgeSrv?.tools?.map((t) => t.name))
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
