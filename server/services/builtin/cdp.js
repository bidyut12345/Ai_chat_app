/**
 * Minimal Chrome DevTools Protocol driver used by the built-in `chrome` and
 * `edge` automation servers and Chrome YouTube video uploads.
 *
 * Every chat shares the same persistent non-default profile directory per
 * browser so logins (Google, YouTube, etc.) persist across all chats and
 * restarts:
 * - `chrome` (all Chrome tools + YouTube upload): `C:\AI\ChromeProfile`
 * - `edge` (all Edge tools): `%LOCALAPPDATA%\RiSriGPT\browser\edge`
 *
 * Existing personal Chrome/Edge default User Data directories are strictly
 * disallowed.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PolicyError } from './policy.js';

const IS_WINDOWS = process.platform === 'win32';

export const DEFAULT_YOUTUBE_CHROME_USER_DATA_DIR = IS_WINDOWS
  ? 'C:\\AI\\ChromeProfile'
  : path.join(os.homedir(), 'AI', 'ChromeProfile');

const BROWSERS = {
  chrome: {
    label: 'Google Chrome',
    envPath: 'RISPRIGPT_CHROME_PATH',
    defaultPort: 9229,
    exe: 'chrome.exe',
    candidates: {
      win32: [
        'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
        'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
        path.join(process.env.LOCALAPPDATA || '', 'Google\\Chrome\\Application\\chrome.exe')
      ],
      darwin: ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'],
      linux: ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser']
    },
    forbiddenUserDataDirs: {
      win32: [path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'Google', 'Chrome', 'User Data')],
      darwin: [path.join(os.homedir(), 'Library', 'Application Support', 'Google', 'Chrome')],
      linux: [
        path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'google-chrome'),
        path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'chromium')
      ]
    }
  },
  edge: {
    label: 'Microsoft Edge',
    envPath: 'RISPRIGPT_EDGE_PATH',
    defaultPort: 9223,
    exe: 'msedge.exe',
    candidates: {
      win32: [
        'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
        'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
        path.join(process.env.LOCALAPPDATA || '', 'Microsoft\\Edge\\Application\\msedge.exe')
      ],
      darwin: ['/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'],
      linux: ['/usr/bin/microsoft-edge', '/usr/bin/microsoft-edge-stable']
    },
    forbiddenUserDataDirs: {
      win32: [path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'Microsoft', 'Edge', 'User Data')],
      darwin: [path.join(os.homedir(), 'Library', 'Application Support', 'Microsoft Edge')],
      linux: [path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'microsoft-edge')]
    }
  }
};

/** kind -> { port, child, profile, headless, reused, keepOpen } */
const running = new Map();

export function browserLabel(kind) {
  return BROWSERS[kind]?.label || kind;
}

export function browserPort(kind) {
  if (kind === 'chrome') return youtubeChromePort();
  return BROWSERS[kind]?.defaultPort || 9223;
}

export function runningBrowserPort(kind) {
  return running.get(kind)?.port || null;
}

export function youtubeChromePort() {
  const n = Number(process.env.RISRIGPT_CHROME_PORT || process.env.RISRIGPT_YOUTUBE_CHROME_PORT);
  return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : BROWSERS.chrome.defaultPort;
}

function normForCompare(p) {
  const resolved = path.resolve(String(p || '')).replace(/[\\/]+$/, '');
  return IS_WINDOWS ? resolved.toLowerCase() : resolved;
}

/** True when `dir` is (or lies inside) an existing default Chrome/Edge User Data dir. */
export function isDefaultBrowserUserDataDir(dir) {
  if (!dir) return false;
  const target = normForCompare(dir);
  for (const def of Object.values(BROWSERS)) {
    const list = def.forbiddenUserDataDirs?.[process.platform] || [];
    for (const forbidden of list) {
      if (!forbidden) continue;
      const base = normForCompare(forbidden);
      if (target === base || target.startsWith(`${base}${path.sep}`)) {
        return true;
      }
    }
  }
  return false;
}

/** Reject any attempt to use the user's existing default Chrome/Edge profile directory. */
export function assertNotDefaultUserDataDir(dir) {
  const cleaned = String(dir || '').trim();
  if (!cleaned) {
    throw new PolicyError('A dedicated browser user data directory is required.');
  }
  if (isDefaultBrowserUserDataDir(cleaned)) {
    throw new PolicyError(
      `Using an existing default browser user profile directory ("${cleaned}") is not allowed. ` +
        `Use the dedicated profile directory "${DEFAULT_YOUTUBE_CHROME_USER_DATA_DIR}".`
    );
  }
  return path.resolve(cleaned);
}

/**
 * Single shared Chrome profile directory used across ALL chats, ALL Chrome
 * tools, and YouTube uploads (`C:\AI\ChromeProfile`).
 */
export function resolveYoutubeChromeUserDataDir() {
  const override = (
    process.env.RISRIGPT_CHROME_PROFILE_DIR ||
    process.env.RISRIGPT_YOUTUBE_CHROME_USER_DATA_DIR ||
    ''
  ).trim();
  return assertNotDefaultUserDataDir(override || DEFAULT_YOUTUBE_CHROME_USER_DATA_DIR);
}

/** Single shared persistent profile directory for this browser kind (never port-keyed). */
export function resolveBrowserProfileDir(kind) {
  if (kind === 'chrome') return resolveYoutubeChromeUserDataDir();
  const edgeOverride = (process.env.RISRIGPT_EDGE_PROFILE_DIR || '').trim();
  if (kind === 'edge' && edgeOverride) return assertNotDefaultUserDataDir(edgeOverride);
  const base =
    IS_WINDOWS && process.env.LOCALAPPDATA
      ? path.join(process.env.LOCALAPPDATA, 'RiSriGPT', 'browser')
      : path.join(os.homedir(), '.local', 'share', 'rirsigpt', 'browser');
  return assertNotDefaultUserDataDir(path.join(base, kind));
}

/** Locate the browser executable, or null when it is not installed. */
export function findBrowserExe(kind) {
  const def = BROWSERS[kind];
  if (!def) return null;
  const override = process.env[def.envPath];
  if (override && fs.existsSync(override)) return override;
  const list = def.candidates[process.platform] || [];
  for (const p of list) {
    if (p && fs.existsSync(p)) return p;
  }
  return null;
}

/** Fast TCP loopback check. */
export function isPortReachable(port, timeoutMs = 500) {
  const p = Number(port);
  if (!Number.isInteger(p) || p < 1 || p > 65535) return Promise.resolve(false);
  return new Promise((resolve) => {
    let settled = false;
    const sock = net.createConnection({ host: '127.0.0.1', port: p });
    const done = (ok) => {
      if (settled) return;
      settled = true;
      try { sock.destroy(); } catch { /* ignore */ }
      resolve(ok);
    };
    sock.setTimeout(timeoutMs);
    sock.once('connect', () => done(true));
    sock.once('timeout', () => done(false));
    sock.once('error', () => done(false));
  });
}

async function pickFreePort(startPort, excludePorts = new Set()) {
  for (let p = startPort; p < startPort + 80; p++) {
    if (excludePorts.has(p)) continue;
    if (!(await isPortReachable(p, 200))) return p;
  }
  throw new PolicyError(`Could not find a free DevTools port near ${startPort}.`);
}

function resolveHttpPort(target) {
  return typeof target === 'number' ? target : target?.port;
}

/** Read DevToolsActivePort written inside OUR dedicated profile directory (never the system default User Data dir). */
function readDedicatedActivePort(profilePath) {
  if (!profilePath || isDefaultBrowserUserDataDir(profilePath)) return null;
  const file = path.join(profilePath, 'DevToolsActivePort');
  if (!fs.existsSync(file)) return null;
  try {
    const first = fs.readFileSync(file, 'utf8').split(/\r?\n/)[0]?.trim();
    const port = Number(first);
    return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : null;
  } catch {
    return null;
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function getJson(port, route, { method = 'GET', timeout = 1500 } = {}) {
  const res = await fetch(`http://127.0.0.1:${port}${route}`, {
    method,
    signal: AbortSignal.timeout(timeout)
  });
  if (!res.ok) throw new Error(`${route} -> ${res.status}`);
  return res.json();
}

/** DevTools version info, or null when nothing is listening on that port. */
export async function devtoolsVersion(port) {
  try {
    return await getJson(port, '/json/version', { timeout: 1200 });
  } catch {
    return null;
  }
}

/** Find the live DevTools port of our shared browser instance, or null if not running. */
export async function findRunningBrowserPort(kind, profilePath = resolveBrowserProfileDir(kind)) {
  const candidates = [];
  const add = (p) => {
    const n = Number(p);
    if (Number.isInteger(n) && n >= 1 && n <= 65535 && !candidates.includes(n)) candidates.push(n);
  };
  add(running.get(kind)?.port);
  add(readDedicatedActivePort(profilePath));
  add(browserPort(kind));

  for (const p of candidates) {
    const ver = await devtoolsVersion(p);
    if (ver) return { port: p, version: ver };
  }
  return null;
}

/** All targets (tabs, workers, pages) of a running browser. */
export async function listTargets(target) {
  const port = resolveHttpPort(target);
  try {
    const list = await getJson(port, '/json/list', { timeout: 3000 });
    return Array.isArray(list) ? list : [];
  } catch {
    throw new PolicyError(
      `Cannot reach the browser on port ${port}. Start it with the "open" tool first.`
    );
  }
}

/** Open a new tab and return its target record. */
export async function newTab(target, url = 'about:blank') {
  const port = resolveHttpPort(target);
  // Chrome >= 111 wants PUT; older builds answer GET.
  let res = await fetch(`http://127.0.0.1:${port}/json/new?${encodeURIComponent(url)}`, {
    method: 'PUT',
    signal: AbortSignal.timeout(5000)
  }).catch(() => null);
  if (!res || !res.ok) {
    res = await fetch(`http://127.0.0.1:${port}/json/new?${encodeURIComponent(url)}`, {
      signal: AbortSignal.timeout(5000)
    }).catch(() => null);
  }
  if (!res || !res.ok) throw new PolicyError(`Could not open a new tab (${res ? res.status : 'no response'}).`);
  return await res.json();
}

/** Close one tab by target id. */
export async function closeTab(target, targetId) {
  const port = resolveHttpPort(target);
  const res = await fetch(`http://127.0.0.1:${port}/json/close/${encodeURIComponent(targetId)}`, {
    signal: AbortSignal.timeout(5000)
  }).catch(() => null);
  if (!res || !res.ok) throw new PolicyError(`Could not close tab ${targetId}.`);
  return true;
}

/**
 * Start or reuse the single shared browser instance for `kind`.
 *
 * All chats share the same persistent profile directory (`C:\AI\ChromeProfile`
 * for Chrome, `%LOCALAPPDATA%\RiSriGPT\browser\edge` for Edge), so logins
 * persist across every chat, tool, and server restart.
 */
export async function ensureBrowser(
  kind,
  { port, headless = false, userDataDir = '', keepOpen, disableSync = false, startUrl = 'about:blank' } = {}
) {
  const def = BROWSERS[kind];
  if (!def) throw new PolicyError(`Unknown browser "${kind}".`);

  const profile = userDataDir ? assertNotDefaultUserDataDir(userDataDir) : resolveBrowserProfileDir(kind);
  const shouldKeepOpen = typeof keepOpen === 'boolean' ? keepOpen : !headless;

  // Always reuse an already-running instance of this shared profile first
  // (survives across chats and even across RiSriGPT server restarts).
  const live = await findRunningBrowserPort(kind, profile);
  if (live) {
    const cur = running.get(kind);
    const entry = {
      port: live.port,
      child: cur?.port === live.port ? cur.child : null,
      profile,
      headless: cur?.port === live.port ? cur.headless : headless,
      reused: true,
      keepOpen: cur?.port === live.port ? cur.keepOpen : shouldKeepOpen
    };
    running.set(kind, entry);
    return { ...entry, mode: 'shared', kind, label: def.label, browser: live.version.Browser, reused: true };
  }

  const explicitPort = port !== undefined && port !== null && String(port).trim() !== '';
  let usePort = explicitPort ? Number(port) : browserPort(kind);

  if (await isPortReachable(usePort)) {
    const v = await devtoolsVersion(usePort);
    if (v) {
      const entry = { port: usePort, child: null, profile, headless, reused: true, keepOpen: shouldKeepOpen };
      running.set(kind, entry);
      return { ...entry, mode: 'shared', kind, label: def.label, browser: v.Browser, reused: true };
    }
    const otherDefault = kind === 'chrome' ? browserPort('edge') : browserPort('chrome');
    usePort = await pickFreePort(Math.max(usePort + 1, 9230), new Set([otherDefault]));
  }

  const exe = findBrowserExe(kind);
  if (!exe) {
    throw new PolicyError(
      `${def.label} is not installed (or not in a known location). Set ${def.envPath} to the executable path.`
    );
  }
  fs.mkdirSync(profile, { recursive: true });
  const args = [
    `--remote-debugging-port=${usePort}`,
    `--user-data-dir=${profile}`,
    '--no-first-run',
    '--no-default-browser-check',
    ...(disableSync ? ['--disable-sync'] : []),
    '--disable-features=Translate,MediaRouter',
    '--window-size=1360,900',
    '--remote-allow-origins=*'
  ];
  if (headless) args.push('--headless=new');
  args.push(startUrl || 'about:blank');

  const child = spawn(exe, args, { detached: true, stdio: 'ignore', windowsHide: false });
  child.unref();
  child.on('error', () => {});

  const entry = { port: usePort, child, profile, headless, reused: false, keepOpen: shouldKeepOpen };
  running.set(kind, entry);

  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    const v = await devtoolsVersion(usePort);
    if (v) {
      return {
        ...entry,
        mode: 'shared',
        kind,
        label: def.label,
        browser: v.Browser,
        reused: false
      };
    }
    await sleep(300);
  }
  throw new PolicyError(`${def.label} did not open its debugging port ${usePort} in time.`);
}

/**
 * Start or reuse the single shared Google Chrome (`C:\AI\ChromeProfile`) used
 * across all chats and YouTube video uploads. Never kills visible Chrome on
 * app shutdown.
 */
export async function ensureYoutubeChrome({ headless = false, url = '' } = {}) {
  const info = await ensureBrowser('chrome', {
    headless,
    keepOpen: true,
    disableSync: false,
    startUrl: url || 'about:blank'
  });
  return {
    port: info.port,
    userDataDir: info.profile,
    label: info.label,
    browser: info.browser,
    reused: info.reused
  };
}

/**
 * Stop headless automation browsers this process started. Visible shared-profile
 * browsers (`keepOpen: true`) stay open so the user's logged-in sessions survive
 * RiSriGPT restarts.
 */
export function stopBrowsers() {
  for (const [, entry] of running) {
    if (!entry.child || entry.reused || entry.keepOpen) continue;
    try {
      if (IS_WINDOWS) {
        spawn('taskkill', ['/pid', String(entry.child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
      } else {
        entry.child.kill('SIGTERM');
      }
    } catch {
      /* already gone */
    }
  }
  running.clear();
}

/** One WebSocket connection to a page target. */
class PageSession {
  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.pending = new Map();
    ws.addEventListener('message', (ev) => {
      let msg;
      try {
        msg = JSON.parse(ev.data);
      } catch {
        return;
      }
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        msg.error ? reject(new Error(msg.error.message || JSON.stringify(msg.error))) : resolve(msg.result);
      }
    });
  }

  static async open(wsUrl, timeoutMs = 10000) {
    const ws = new WebSocket(wsUrl);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new PolicyError('Timed out connecting to the page.')), timeoutMs);
      ws.addEventListener('open', () => {
        clearTimeout(timer);
        resolve();
      });
      ws.addEventListener('error', () => {
        clearTimeout(timer);
        reject(new PolicyError('Could not connect to the page (it may have closed).'));
      });
    });
    return new PageSession(ws);
  }

  send(method, params = {}, timeoutMs = 30000) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
      setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new PolicyError(`${method} timed out.`));
        }
      }, timeoutMs);
    });
  }

  close() {
    try {
      this.ws.close();
    } catch {
      /* ignore */
    }
  }
}

/** Pick the page target to work on (or open one) and run `fn` against it. */
export async function withPage(target, pageId, fn) {
  const pages = (await listTargets(target)).filter((t) => t.type === 'page');
  let pageTarget;
  if (pageId) {
    pageTarget = pages.find((t) => t.id === pageId);
    if (!pageTarget) {
      const open = pages.map((p) => `${p.id} (${p.url})`).join(', ') || 'none';
      throw new PolicyError(`No page with id ${pageId}. Open pages: ${open}`);
    }
  } else {
    pageTarget =
      pages.find((t) => !/^(devtools|chrome|chrome-extension):/i.test(t.url || '')) ||
      pages.find((t) => !/^devtools:/i.test(t.url || '')) ||
      pages[0];
    if (!pageTarget) pageTarget = await newTab(target, 'about:blank');
  }
  const session = await PageSession.open(pageTarget.webSocketDebuggerUrl);
  try {
    return await fn(session, pageTarget);
  } finally {
    session.close();
  }
}

/** Evaluate an expression in the page and return its value. */
export async function evaluate(session, expression) {
  const res = await session.send('Runtime.evaluate', {
    expression,
    returnByValue: true,
    awaitPromise: true,
    userGesture: true
  });
  if (res.exceptionDetails) {
    const d = res.exceptionDetails;
    throw new PolicyError(d.exception?.description || d.text || 'The page threw an error.');
  }
  return res.result?.value;
}

/** Wait until the page reports readyState complete (best effort). */
export async function waitForReady(session, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const state = await evaluate(session, 'document.readyState');
      if (state === 'complete') return true;
    } catch {
      /* navigation in progress */
    }
    await sleep(200);
  }
  return false;
}

/** Fetch the current title/url of each page target without attaching. */
export async function pageSummary(target) {
  const pages = (await listTargets(target)).filter((t) => t.type === 'page');
  return pages.map((p) => ({ id: p.id, title: p.title || '', url: p.url || '' }));
}
