/**
 * End-to-end checks for the built-in automation MCP servers: `windows`,
 * `chrome` and `edge`. Run with: node test/automation.mjs
 *
 * Starts its own app server on scratch ports with a throwaway database, so it
 * never touches your real data. The browser checks are skipped when a browser
 * is not installed; the Windows checks that need an interactive desktop (typing,
 * focusing) are skipped when nothing has the focus, e.g. on a locked screen.
 *
 * Nothing here touches your own browser profile or your own documents: the
 * browsers run headless with a private profile, and the desktop checks only
 * read (window list, clipboard, screenshots) or open and close our own window.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const APP_PORT = 4331;
const MOCK_PORT = 4332;
const BASE = `http://127.0.0.1:${APP_PORT}`;
const MOCK = `http://127.0.0.1:${MOCK_PORT}`;

const IS_WINDOWS = process.platform === 'win32';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'automation-check-'));
const dbPath = path.join(tmp, 'test.db');
const workDir = path.join(tmp, 'workspace');
const fakeChromeUserData = path.join(tmp, 'fake-chrome-user-data');
fs.mkdirSync(workDir, { recursive: true });
fs.mkdirSync(path.join(fakeChromeUserData, 'Default'), { recursive: true });
fs.mkdirSync(path.join(fakeChromeUserData, 'Profile 1'), { recursive: true });
fs.mkdirSync(path.join(fakeChromeUserData, 'Profile 2'), { recursive: true });
fs.mkdirSync(path.join(fakeChromeUserData, 'Profile 3'), { recursive: true });
// Note: Profile 99 intentionally does NOT exist on disk (ghost entry check).
fs.writeFileSync(
  path.join(fakeChromeUserData, 'Local State'),
  JSON.stringify({
    profile: {
      last_used: 'Profile 1',
      info_cache: {
        Default: { name: 'Personal', gaia_name: 'Alice', user_name: 'alice@secret.example', active_time: 100 },
        'Profile 1': { name: 'Work Main', gaia_name: 'Alice W', user_name: 'work@secret.example', active_time: 300 },
        'Profile 2': { name: 'Work Dev', gaia_name: 'Alice D', user_name: 'dev@secret.example', active_time: 200 },
        'Profile 3': { name: 'Guest Local', active_time: 50 },
        'Profile 99': { name: 'Deleted Ghost', gaia_name: 'Ghost', user_name: 'ghost@secret.example', active_time: 400 }
      }
    }
  })
);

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

let passed = 0;
let failed = 0;
let skipped = 0;
function check(label, ok, extra = '') {
  if (ok) {
    passed++;
    console.log(`  \u2713 ${label}`);
  } else {
    failed++;
    console.log(`  \u2717 ${label}${extra ? `\n      ${String(extra).split('\n').join('\n      ')}` : ''}`);
  }
}
function skip(label, why) {
  skipped++;
  console.log(`  - ${label} (skipped: ${why})`);
}

async function waitFor(fn, ms = 20000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    try {
      if (await fn()) return true;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 200));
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
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { raw: text };
  }
  return { ok: res.ok, status: res.status, data };
};

/** Call one built-in tool directly, scoped to the test workspace. */
const callTool = (server, tool, args = {}, policy = {}) =>
  api(`/mcp/${server.id}/call`, {
    method: 'POST',
    body: {
      tool,
      arguments: args,
      policy: { workdir: workDir, file_access: 'restricted', shell_access: 'restricted', approval_mode: 'auto', ...policy }
    }
  });

/** The text of a tool result, or the error the app reported. */
const textOf = (res) => (res.ok ? res.data.result ?? '' : `[${res.status}] ${res.data.error ?? ''}`);

async function main() {
  start('mock', ['test/mock-openai-server.js'], { MOCK_PORT: String(MOCK_PORT) });
  start('app', ['server/index.js'], {
    PORT: String(APP_PORT),
    DB_PATH: dbPath,
    AUTH_DISABLED: '1',
    OPENAI_BASE_URL: `${MOCK}/v1`,
    OPENAI_MODEL: 'mock-gpt',
    RISPRIGPT_CHROME_USER_DATA_DIR: fakeChromeUserData
  });

  const up = await waitFor(async () => (await fetch(`${BASE}/api/health`)).ok);
  if (!up) throw new Error('app server did not start');

  const servers = (await api('/mcp')).data;
  const byName = Object.fromEntries(servers.map((s) => [s.name, s]));

  console.log('\nBuilt-in automation servers are registered');
  for (const [name, count] of [
    ['windows', 13],
    ['chrome', 13],
    ['edge', 11]
  ]) {
    const entry = byName[name];
    check(`${name} is listed with ${count} tools`, !!entry && entry.builtin && entry.tools?.length === count, JSON.stringify(entry?.tools?.length ?? entry));
  }
  check(
    'the automation tools are namespaced like any other server',
    ['windows__list_windows', 'chrome__navigate', 'edge__page_text'].every((t) =>
      servers.some((s) => (s.tools || []).some((tool) => `${s.name}__${tool.name}` === t))
    )
  );
  const readOnly = byName.windows?.tools?.find((t) => t.name === 'list_windows');
  check('read-only tools are annotated (no approval prompt in ask mode)', readOnly?.annotations?.readOnlyHint === true, JSON.stringify(readOnly));
  const destructive = byName.windows?.tools?.find((t) => t.name === 'type_text');
  check('state-changing tools are annotated destructive', destructive?.annotations?.destructiveHint === true, JSON.stringify(destructive));

  console.log('\nPer-chat switches cover the new servers');
  const conv = await api('/conversations', { method: 'POST', body: { title: 'automation test', workdir: workDir } });
  const convId = conv.data.id;
  let patched = await api(`/conversations/${convId}`, { method: 'PATCH', body: { mcp_disabled: ['chrome', 'edge'] } });
  check('a chat can switch chrome and edge off', patched.ok, JSON.stringify(patched.data));
  let fetched = await api(`/conversations/${convId}`);
  // Stored as JSON text on the row, like the other list-valued chat columns.
  const stored = typeof fetched.data.mcp_disabled === 'string' ? JSON.parse(fetched.data.mcp_disabled) : fetched.data.mcp_disabled;
  check('the switches are stored', JSON.stringify(stored) === JSON.stringify(['chrome', 'edge']), JSON.stringify(fetched.data.mcp_disabled));
  patched = await api(`/conversations/${convId}`, { method: 'PATCH', body: { mcp_disabled: ['not-a-server'] } });
  check('an unknown server name is rejected', patched.status === 400, JSON.stringify(patched.data));
  patched = await api(`/conversations/${convId}`, { method: 'PATCH', body: { mcp_disabled: null } });
  check('the switches can be cleared', patched.ok, JSON.stringify(patched.data));

  // A chat that switched a server off must not advertise its tools upstream.
  await api(`/conversations/${convId}`, { method: 'PATCH', body: { mcp_disabled: ['chrome', 'edge', 'windows'] } });
  await fetch(`${BASE}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ conversation_id: convId, content: 'hello there', use_tools: true })
  });
  await waitFor(async () => {
    const r = await fetch(`${MOCK}/v1/__last-chat-request`);
    const body = await r.json();
    return Array.isArray(body.tools);
  });
  const lastRequest = await (await fetch(`${MOCK}/v1/__last-chat-request`)).json();
  const offered = (lastRequest.tools || []).map((t) => t.function?.name || t.name || '');
  check(
    'a switched-off server offers no tools to the model',
    !offered.some((n) => n.startsWith('chrome__') || n.startsWith('edge__') || n.startsWith('windows__')),
    offered.filter((n) => /^(chrome|edge|windows)__/.test(n)).join(', ')
  );
  check('the other built-ins are still offered', offered.some((n) => n.startsWith('files__')), offered.join(', '));

  if (IS_WINDOWS) {
    console.log('\nWindows desktop automation');
    const windows = byName.windows;

    const info = await callTool(windows, 'system_info');
    check('system_info describes the machine', /Computer:/.test(textOf(info)) && /Screens \(\d+\)/.test(textOf(info)), textOf(info));

    const list = await callTool(windows, 'list_windows');
    check('list_windows answers', /window\(s\):|No visible windows/.test(textOf(list)), textOf(list));

    const setClip = await callTool(windows, 'clipboard_set', { text: 'rirsigpt automation check' });
    check('clipboard_set', /Clipboard set to 25 character/.test(textOf(setClip)), textOf(setClip));
    const getClip = await callTool(windows, 'clipboard_get');
    check('clipboard_get round-trips', textOf(getClip).includes('rirsigpt automation check'), textOf(getClip));

    const shot = await callTool(windows, 'screenshot', { path: 'screen.png' });
    const shotText = textOf(shot);
    if (/desktop is locked|screen is off/.test(shotText)) {
      skip('screenshot of the screen', 'the desktop is locked');
    } else {
      const shotPath = path.join(workDir, 'screen.png');
      check('screenshot of the screen writes a PNG', /Saved \d+x\d+ PNG/.test(shotText) && fs.existsSync(shotPath), shotText);
      check('the PNG is a real image', fs.existsSync(shotPath) && fs.statSync(shotPath).size > 1000);
    }

    const stale = await callTool(windows, 'type_text', { handle: 123456789, text: 'must not be typed' });
    check('a stale window handle is refused, not typed into another window', /stale_handle|No window with handle/.test(textOf(stale)), textOf(stale));

    const foundWindows = await callTool(windows, 'find_window', {});
    let parsedWindows = null;
    try { parsedWindows = typeof foundWindows.data?.result === 'string' ? JSON.parse(foundWindows.data.result) : foundWindows.data?.result; } catch {}
    check('find_window returns open windows', foundWindows.ok && Array.isArray(parsedWindows?.windows || parsedWindows), textOf(foundWindows));

    const dryRun = await callTool(windows, 'type_text', { title: 'no such window 12345', text: 'hello', dry_run: true });
    check('dry_run rejects non-existent window cleanly', /no_such_window|No window matching/i.test(textOf(dryRun)), textOf(dryRun));

    const uiaStale = await callTool(windows, 'uia_inspect', { handle: 123456789 });
    check('uia_inspect on stale handle returns stale_handle', /stale_handle|No window with handle/.test(textOf(uiaStale)), textOf(uiaStale));

    const noTarget = await callTool(windows, 'window_action', { action: 'minimize' });
    check('window_action without a target is rejected', /Give a window handle or a title/.test(textOf(noTarget)), textOf(noTarget));

    const badAction = await callTool(windows, 'window_action', { action: 'explode', handle: 1 });
    check('an unknown action is rejected', /action must be one of/.test(textOf(badAction)), textOf(badAction));

    // Typing needs a real foreground window. On a locked screen nothing can be
    // focused, and the tools must refuse rather than type into the void.
    const probe = await callTool(windows, 'focus_window', { title: 'no such window 12345' });
    check('an unknown window title is rejected', /No window matching/.test(textOf(probe)), textOf(probe));

    const mine = await callTool(windows, 'launch_app', { target: 'notepad.exe' });
    const launched = /handle (\d+)/.exec(textOf(mine));
    const closed = launched
      ? await callTool(windows, 'window_action', { handle: Number(launched[1]), action: 'close' })
      : null;
    check('launch_app starts a program', /Started notepad|Started Notepad|Opened notepad/.test(textOf(mine)), textOf(mine));
    if (launched) check('the launched window can be closed again', /close ->/.test(textOf(closed)), textOf(closed));
    else skip('closing the launched window', 'no window handle was reported');
  } else {
    skip('Windows desktop automation', 'not running on Windows');
  }

  for (const kind of ['chrome', 'edge']) {
    const server = byName[kind];
    const label = kind === 'chrome' ? 'Chrome' : 'Edge';
    console.log(`\n${label} automation (headless, private profile)`);

    const opened = await callTool(server, 'open', {
      headless: true,
      url: 'data:text/html,<title>Automation</title><h1>Hello</h1><button id="b">Press</button><input id="i"><p id="out"></p><script>b.onclick=()=>{out.textContent="clicked"}</script>'
    });
    const openedText = textOf(opened);
    if (/is not installed/.test(openedText)) {
      skip(`${label} automation`, 'browser not installed');
      continue;
    }
    check(`${label} starts and opens a page`, /started|already running/.test(openedText), openedText);

    const pages = await callTool(server, 'list_pages');
    check(`${label} list_pages`, /tab\(s\):/.test(textOf(pages)), textOf(pages));

    const text = await callTool(server, 'page_text');
    check(`${label} page_text`, /Hello/.test(textOf(text)), textOf(text));

    const clicked = await callTool(server, 'click', { selector: '#b' });
    check(`${label} click`, /Clicked <button>/.test(textOf(clicked)), textOf(clicked));
    const afterClick = await callTool(server, 'evaluate_js', { expression: 'document.querySelector("#out").textContent' });
    check(`${label} click changed the page`, /clicked/.test(textOf(afterClick)), textOf(afterClick));

    const filled = await callTool(server, 'fill', { selector: '#i', text: 'typed text' });
    check(`${label} fill`, /Filled <input>/.test(textOf(filled)), textOf(filled));
    const value = await callTool(server, 'evaluate_js', { expression: 'document.querySelector("#i").value' });
    check(`${label} evaluate_js`, /typed text/.test(textOf(value)), textOf(value));

    const pressed = await callTool(server, 'press_key', { key: 'Enter' });
    check(`${label} press_key`, /Pressed Enter/.test(textOf(pressed)), textOf(pressed));

    const waited = await callTool(server, 'wait_for_selector', { selector: '#b' });
    check(`${label} wait_for_selector`, /is on the page/.test(textOf(waited)), textOf(waited));
    const timeout = await callTool(server, 'wait_for_selector', { selector: '#nope', timeout_seconds: 1 });
    check(`${label} wait_for_selector times out`, /did not appear/.test(textOf(timeout)), textOf(timeout));

    const shot = await callTool(server, 'screenshot', { path: `${kind}.png` });
    check(`${label} screenshot writes a PNG`, /Saved .*screenshot/.test(textOf(shot)) && fs.existsSync(path.join(workDir, `${kind}.png`)), textOf(shot));

    const navigated = await callTool(server, 'navigate', {
      url: 'data:text/html,<title>Second</title><h1>Second page</h1>',
      wait_seconds: 5
    });
    check(`${label} navigate`, /Second page/.test(textOf(navigated)), textOf(navigated));
    const afterNav = await callTool(server, 'page_text');
    check(`${label} page_text after navigate`, /Second page/.test(textOf(afterNav)), textOf(afterNav));

    const closedPage = await callTool(server, 'close_page');
    check(`${label} close_page`, /Closed tab/.test(textOf(closedPage)), textOf(closedPage));
  }

  console.log('\nChrome signed-in profiles & DevToolsActivePort attach');
  {
    const chrome = byName.chrome;
    const listTool = chrome?.tools?.find((t) => t.name === 'list_profiles');
    check('chrome list_profiles is read-only', listTool?.annotations?.readOnlyHint === true, JSON.stringify(listTool));

    const profilesRes = await callTool(chrome, 'list_profiles');
    const pText = textOf(profilesRes);
    check(
      'chrome list_profiles lists existing profiles and marks signed-in/last-used',
      /Work Main \(Profile 1, signed in, last used\)/.test(pText) &&
        /Work Dev \(Profile 2, signed in\)/.test(pText) &&
        /Personal \(Default, signed in\)/.test(pText) &&
        /Guest Local \(Profile 3, not signed in\)/.test(pText),
      pText
    );
    check('chrome list_profiles skips deleted profile dirs', !pText.includes('Deleted Ghost') && !pText.includes('Profile 99'), pText);
    check('chrome list_profiles does not leak emails', !pText.includes('@secret.example'), pText);
    check('chrome list_profiles reports remote debugging off without DevToolsActivePort', /remote debugging on the default profile is off/i.test(pText), pText);

    const noHeadless = await callTool(chrome, 'open', { profile: 'Work Main', headless: true });
    check('open rejects profile + headless', /cannot run in headless/i.test(textOf(noHeadless)), textOf(noHeadless));

    const noPort = await callTool(chrome, 'open', { profile: 'Work Main', port: 9333 });
    check('open rejects profile + port', /Cannot combine profile with port/i.test(textOf(noPort)), textOf(noPort));

    const noAttachHeadless = await callTool(chrome, 'open', { attach: true, headless: true });
    check('open rejects attach + headless', /Cannot combine attach: true with headless/i.test(textOf(noAttachHeadless)), textOf(noAttachHeadless));

    const noAttachPort = await callTool(chrome, 'open', { attach: true, port: 9333 });
    check('open rejects attach + port', /Cannot combine attach: true with port/i.test(textOf(noAttachPort)), textOf(noAttachPort));

    const noActivePort = await callTool(chrome, 'open', { attach: true });
    check('open attach fails clearly without DevToolsActivePort', /chrome:\/\/inspect\/#remote-debugging/i.test(textOf(noActivePort)), textOf(noActivePort));

    const ambig = await callTool(chrome, 'open', { profile: 'Work' });
    check('open rejects ambiguous profile substring', /Multiple Google Chrome profiles match "Work"/i.test(textOf(ambig)), textOf(ambig));

    const missing = await callTool(chrome, 'open', { profile: 'NoSuchProfile' });
    check('open rejects unknown profile name', /No Google Chrome profile matches "NoSuchProfile"/i.test(textOf(missing)), textOf(missing));

    const badScheme = await callTool(chrome, 'open', { profile: 'Work Main', url: 'javascript:alert(1)' });
    check('open rejects javascript: URL for real profile', /Refusing to launch a javascript:/i.test(textOf(badScheme)), textOf(badScheme));

    // Real Chrome DevToolsActivePort WebSocket attach test (isolated temp user-data-dir).
    const { findBrowserExe } = await import('../server/services/builtin/cdp.js');
    const chromeExe = findBrowserExe('chrome');
    if (!chromeExe) {
      skip('Chrome DevToolsActivePort attach', 'chrome not installed');
    } else {
      const attachDir = path.join(tmp, 'chrome-attach-dir');
      fs.mkdirSync(attachDir, { recursive: true });
      const attachChrome = spawn(
        chromeExe,
        [
          '--headless=new',
          '--remote-debugging-port=0',
          `--user-data-dir=${attachDir}`,
          '--no-first-run',
          '--no-default-browser-check',
          '--remote-allow-origins=*',
          'about:blank'
        ],
        { stdio: 'ignore' }
      );
      children.push(attachChrome);
      const activePortSrc = path.join(attachDir, 'DevToolsActivePort');
      const ready = await waitFor(async () => {
        if (!fs.existsSync(activePortSrc)) return false;
        const lines = fs.readFileSync(activePortSrc, 'utf8').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
        return lines.length >= 2 && Number(lines[0]) > 0 && lines[1].startsWith('/devtools/browser/');
      }, 15000);
      if (!ready) {
        skip('Chrome DevToolsActivePort attach', 'headless Chrome did not write DevToolsActivePort');
      } else {
        const activePortDst = path.join(fakeChromeUserData, 'DevToolsActivePort');
        fs.copyFileSync(activePortSrc, activePortDst);
        const attachPort = Number(fs.readFileSync(activePortSrc, 'utf8').split(/\r?\n/)[0].trim());

        const profilesWithDebug = await callTool(chrome, 'list_profiles');
        check(
          'list_profiles detects DevToolsActivePort',
          new RegExp(`DevToolsActivePort ${attachPort}`).test(textOf(profilesWithDebug)),
          textOf(profilesWithDebug)
        );

        const attachedRes = await callTool(chrome, 'open', { attach: true });
        check('open attach connects over DevToolsActivePort WebSocket', /attached to your running signed-in session/i.test(textOf(attachedRes)), textOf(attachedRes));

        const attachedList = await callTool(chrome, 'list_pages');
        check('list_pages uses attached session', /attached signed-in session/i.test(textOf(attachedList)), textOf(attachedList));

        const nav = await callTool(chrome, 'navigate', {
          new_tab: true,
          url: 'data:text/html,<title>Attached</title><h1>SignedIn</h1><button id="go">Go</button><input id="q"><p id="r"></p><script>go.onclick=()=>{r.textContent="ok"}</script>'
        });
        const navText = textOf(nav);
        const tabMatch = /Opened a new tab \(([^)]+)\)/.exec(navText);
        check('navigate (new_tab) works on attached session', /Attached/.test(navText) && !!tabMatch, navText);

        const pageId = tabMatch?.[1];
        const pt = await callTool(chrome, 'page_text', { page_id: pageId });
        check('page_text works on attached session', /SignedIn/.test(textOf(pt)), textOf(pt));

        const clk = await callTool(chrome, 'click', { page_id: pageId, selector: '#go' });
        check('click works on attached session', /Clicked <button>/.test(textOf(clk)), textOf(clk));

        const fl = await callTool(chrome, 'fill', { page_id: pageId, selector: '#q', text: 'attach-ok' });
        check('fill works on attached session', /Filled <input>/.test(textOf(fl)), textOf(fl));

        const ev = await callTool(chrome, 'evaluate_js', {
          page_id: pageId,
          expression: '({ r: r.textContent, q: q.value })'
        });
        check('evaluate_js works on attached session', /"r": "ok"/.test(textOf(ev)) && /"q": "attach-ok"/.test(textOf(ev)), textOf(ev));

        const sh = await callTool(chrome, 'screenshot', { page_id: pageId, path: 'chrome-attached.png' });
        check(
          'screenshot works on attached session',
          /Saved .*screenshot/.test(textOf(sh)) && fs.existsSync(path.join(workDir, 'chrome-attached.png')),
          textOf(sh)
        );

        const cp = await callTool(chrome, 'close_page', { page_id: pageId });
        check('close_page works on attached session', /Closed tab/.test(textOf(cp)), textOf(cp));

        const detached = await callTool(chrome, 'open', { attach: false, headless: true });
        check('open attach:false detaches cleanly', /Detached from signed-in Google Chrome session/i.test(textOf(detached)), textOf(detached));
        check('detaching does not kill the attached Chrome process', attachChrome.exitCode === null, String(attachChrome.exitCode));
        try { fs.unlinkSync(activePortDst); } catch { /* ignore */ }
      }
      try { attachChrome.kill(); } catch { /* ignore */ }
    }
  }

  console.log(`\n${passed} passed, ${failed} failed, ${skipped} skipped`);
  if (failed) process.exitCode = 1;
}

main()
  .catch((e) => {
    console.error(`\n${e.stack || e.message}`);
    process.exitCode = 1;
  })
  .finally(() => {
    for (const c of children) {
      try {
        c.kill();
      } catch {
        /* already gone */
      }
    }
    try {
      fs.rmSync(tmp, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  });
