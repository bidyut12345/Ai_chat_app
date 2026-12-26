/**
 * Antigravity IDE control service (Windows).
 *
 * Uses strictly documented, sanctioned interfaces:
 * - Official Antigravity IDE CLI (`antigravity-ide.cmd --status`, `-n`, `-r`)
 * - Windows Win32 (`winlib.ps1`) + Windows UI Automation (`System.Windows.Automation`)
 *
 * All user-supplied strings (messages, conversation titles, paths) are passed to
 * PowerShell exclusively through `RI_*` environment variables and never interpolated
 * into script source. Mutating UI actions are serialized through an in-process async
 * queue so concurrent requests cannot race over foreground focus or the clipboard.
 */
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getSetting, setSetting } from '../db.js';
import { IS_WINDOWS, WINLIB } from './builtin/win32.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RECENT_SETTING_KEY = 'ide_recent_workspaces';
const MAX_RECENT = 15;
const STATUS_CACHE_TTL_MS = 3000;

export class IdeError extends Error {
  constructor(message, { status = 400, code = 'ide_error', details = null } = {}) {
    super(message);
    this.name = 'IdeError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

/* ── Serialized action queue (prevents focus/clipboard races) ── */
let actionChain = Promise.resolve();

export function enqueueIdeAction(fn) {
  const run = actionChain.then(() => fn());
  actionChain = run.catch(() => {});
  return run;
}

/* ── PowerShell async runner (non-blocking for Express/SSE) ── */
const PS_PRELUDE = `$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$ProgressPreference = 'SilentlyContinue'
trap {
  $m = $_.Exception.Message -replace "\\r?\\n", ' '
  if ($m -like '*__RI_JSON_ERROR__*') {
    [Console]::Out.WriteLine($m)
  } else {
    [Console]::Out.WriteLine('__RI_ERROR__' + $m)
  }
  exit 3
}
`;

function cleanClixmlStderr(raw) {
  const text = String(raw || '');
  if (!text.includes('<Objs')) return text.trim();
  const parts = [];
  const re = /<S S="Error">([\s\S]*?)<\/S>/g;
  let m;
  while ((m = re.exec(text))) {
    const line = m[1]
      .replace(/_x000D__x000A_/g, '\n')
      .replace(/_x000D_/g, '\n')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&amp;/g, '&')
      .trim();
    if (line) parts.push(line);
  }
  return (parts.length ? parts.join('\n') : text).trim();
}

function runPsAsync(script, { env = {}, timeout = 30000, json = false } = {}) {
  if (!IS_WINDOWS) {
    return Promise.reject(new IdeError('Antigravity IDE control is only supported on Windows.', { status: 501, code: 'unsupported_platform' }));
  }
  return new Promise((resolve, reject) => {
    const full = PS_PRELUDE + script;
    const encoded = Buffer.from(full, 'utf16le').toString('base64');
    const child = spawn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-STA', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
      {
        windowsHide: true,
        env: { ...process.env, ...env }
      }
    );

    let stdout = '';
    let stderr = '';
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill(); } catch {}
    }, timeout);

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });

    child.on('error', (err) => {
      clearTimeout(timer);
      reject(new IdeError(`Could not run PowerShell: ${err.message}`, { status: 500, code: 'ps_spawn_error' }));
    });

    child.on('close', (code) => {
      clearTimeout(timer);
      if (timedOut) {
        return reject(new IdeError('Antigravity IDE automation timed out.', { status: 504, code: 'timeout' }));
      }
      const out = stdout.trim();
      const errText = cleanClixmlStderr(stderr);

      const jsonErrors = out
        .split(/\r?\n/)
        .concat(errText.split(/\r?\n/))
        .filter((l) => l.includes('__RI_JSON_ERROR__'))
        .map((l) => l.slice(l.indexOf('__RI_JSON_ERROR__') + '__RI_JSON_ERROR__'.length).trim());

      if (jsonErrors.length) {
        try {
          const data = JSON.parse(jsonErrors[0]);
          const status = data.error === 'window_not_found' ? 404 : data.error === 'desktop_locked' ? 409 : 400;
          return reject(new IdeError(data.message || data.error || 'IDE action failed', { status, code: data.error || 'ide_error', details: data }));
        } catch {
          // fall through
        }
      }

      const marked = out
        .split(/\r?\n/)
        .filter((l) => l.startsWith('__RI_ERROR__'))
        .map((l) => l.slice('__RI_ERROR__'.length).trim());
      if (marked.length) {
        return reject(new IdeError(marked.join('\n'), { status: 400, code: 'ps_error' }));
      }

      const cleanOut = out
        .split(/\r?\n/)
        .filter((l) => !l.startsWith('__RI_ERROR__') && !l.includes('__RI_JSON_ERROR__'))
        .join('\n')
        .trim();

      if (code !== 0) {
        const msg = errText || cleanOut || `PowerShell exited with code ${code}`;
        const lines = msg.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
        const keep = lines.filter((l) => !/^(At line:|CategoryInfo|FullyQualifiedErrorId|\+|~~~)/.test(l));
        return reject(new IdeError((keep.length ? keep : lines).slice(0, 6).join('\n'), { status: 500, code: 'ps_nonzero' }));
      }

      if (json) {
        if (!cleanOut) return resolve(null);
        try {
          return resolve(JSON.parse(cleanOut));
        } catch {
          return reject(new IdeError(`Unexpected output from IDE helper: ${cleanOut.slice(0, 300)}`, { status: 500, code: 'parse_error' }));
        }
      }
      resolve(cleanOut);
    });
  });
}

/* ── CLI discovery & `--status` parser ── */
function resolveElectronCliPair(cliPath) {
  if (!cliPath) return null;
  const baseDir = path.basename(path.dirname(cliPath)).toLowerCase() === 'bin'
    ? path.dirname(path.dirname(cliPath))
    : path.dirname(cliPath);
  const exePath = path.join(baseDir, 'Antigravity IDE.exe');
  const cliJsPath = path.join(baseDir, 'resources', 'app', 'out', 'cli.js');
  try {
    if (fs.existsSync(exePath) && fs.existsSync(cliJsPath)) {
      return { exePath, cliJsPath };
    }
  } catch {}
  return null;
}

export function findAntigravityIdeCli() {
  if (!IS_WINDOWS) {
    return { available: false, cliPath: null, exePath: null, cliJsPath: null, reason: 'Windows-only feature' };
  }
  const envOverride = String(process.env.RISRIGPT_ANTIGRAVITY_IDE_CLI || '').trim();
  const candidates = [
    envOverride,
    path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'Programs', 'Antigravity IDE', 'bin', 'antigravity-ide.cmd'),
    'C:\\Program Files\\Antigravity IDE\\bin\\antigravity-ide.cmd'
  ].filter(Boolean);

  for (const c of candidates) {
    try {
      if (fs.existsSync(c)) {
        const pair = resolveElectronCliPair(c);
        return { available: true, cliPath: c, exePath: pair?.exePath || null, cliJsPath: pair?.cliJsPath || null, reason: null };
      }
    } catch {}
  }

  try {
    const r = spawnSync('where.exe', ['antigravity-ide.cmd'], { encoding: 'utf8', windowsHide: true, timeout: 3000 });
    const first = (r.stdout || '').split(/\r?\n/).map((l) => l.trim()).find((l) => l && fs.existsSync(l));
    if (first) {
      const pair = resolveElectronCliPair(first);
      return { available: true, cliPath: first, exePath: pair?.exePath || null, cliJsPath: pair?.cliJsPath || null, reason: null };
    }
  } catch {}

  return {
    available: false,
    cliPath: null,
    exePath: null,
    cliJsPath: null,
    reason: 'Antigravity IDE CLI (antigravity-ide.cmd) not found. Set RISRIGPT_ANTIGRAVITY_IDE_CLI if installed in a custom path.'
  };
}

/**
 * Run Antigravity IDE CLI without `cmd.exe /s /c` quote-stripping bugs.
 * Prefers invoking `Antigravity IDE.exe` directly with `ELECTRON_RUN_AS_NODE=1`
 * and `resources/app/out/cli.js` (identical to `antigravity-ide.cmd`, zero shell quoting).
 */
export function runIdeCli(args = [], { timeout = 12000 } = {}) {
  const cli = findAntigravityIdeCli();
  if (!cli.available) {
    return Promise.reject(new IdeError(cli.reason || 'Antigravity IDE CLI not found.', { status: 400, code: 'cli_not_found' }));
  }

  return new Promise((resolve, reject) => {
    let child;
    if (cli.exePath && cli.cliJsPath) {
      const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1' };
      delete env.VSCODE_DEV;
      child = spawn(cli.exePath, [cli.cliJsPath, ...args], {
        windowsHide: true,
        env
      });
    } else if (/\.exe$/i.test(cli.cliPath)) {
      child = spawn(cli.cliPath, args, { windowsHide: true, env: process.env });
    } else {
      // Safe cmd.exe fallback: outer double quotes wrap the entire command string so /c preserves inner quotes.
      const q = (s) => `"${String(s).replace(/"/g, '""')}"`;
      const cmdLine = `"${q(cli.cliPath)} ${args.map(q).join(' ')}"`;
      child = spawn('cmd.exe', ['/d', '/c', cmdLine], {
        windowsHide: true,
        windowsVerbatimArguments: true,
        env: process.env
      });
    }

    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill(); } catch {}
    }, timeout);

    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (d) => { stdout += d; });
    child.stderr?.on('data', (d) => { stderr += d; });

    child.on('error', (err) => {
      clearTimeout(timer);
      reject(new IdeError(`Failed to run Antigravity IDE CLI: ${err.message}`, { status: 500, code: 'cli_spawn_error' }));
    });

    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr, timedOut });
    });
  });
}

/**
 * Parse `antigravity-ide.cmd --status` output into window -> folder mappings.
 * Exported for unit testing.
 */
export function parseIdeStatusOutput(rawText) {
  const text = String(rawText || '');
  const lines = text.split(/\r?\n/);
  const windowsById = new Map(); // id -> { windowId, title, folders: Set<string> }
  const workspaceStatTitles = [];
  let currentExtHostId = null;

  for (const line of lines) {
    // Match `window [1] (gufo - Antigravity IDE - provider.cpp)`
    const winMatch = line.match(/\bwindow\s+\[(\d+)\]\s+\((.+)\)\s*$/);
    if (winMatch) {
      const id = Number(winMatch[1]);
      const title = winMatch[2].trim();
      const entry = windowsById.get(id) || { windowId: id, title, folders: new Set() };
      entry.title = title;
      windowsById.set(id, entry);
      currentExtHostId = null;
      continue;
    }

    // Match `extension-host [2]`
    const extMatch = line.match(/\bextension-host\s+\[(\d+)\]\s*$/);
    if (extMatch) {
      const id = Number(extMatch[1]);
      currentExtHostId = id;
      if (!windowsById.has(id)) {
        windowsById.set(id, { windowId: id, title: '', folders: new Set() });
      }
      continue;
    }

    // Extract `--add-dir=...` under an extension-host block
    if (currentExtHostId != null) {
      // Stop associating once we hit a top-level process line (not indented under extension-host)
      const isChildProcess = /^\s*\d+\s+\d+\s+\d+\s{4,}/.test(line);
      if (!isChildProcess && /^\s*\d+\s+\d+\s+\d+\s+\S/.test(line)) {
        currentExtHostId = null;
      } else if (line.includes('--add-dir=')) {
        const entry = windowsById.get(currentExtHostId);
        // Handle both quoted (`--add-dir="C:\My Folder"`) and unquoted (`--add-dir=c:\AI\gufo`)
        const re = /--add-dir=(?:"([^"]+)"|(\S+))/g;
        let m;
        while ((m = re.exec(line))) {
          const dir = (m[1] || m[2] || '').trim();
          if (dir) entry.folders.add(dir);
        }
      }
    }

    // Fallback: Workspace Stats lines `|  Window (Ai_chat_app - Antigravity IDE)`
    const statWin = line.match(/^\|\s+Window\s+\((.+)\)\s*$/);
    if (statWin) {
      workspaceStatTitles.push(statWin[1].trim());
    }
  }

  const windows = [];
  for (const [, v] of [...windowsById.entries()].sort((a, b) => a[0] - b[0])) {
    if (!v.title && v.folders.size === 0) continue;
    windows.push({
      windowId: v.windowId,
      title: v.title,
      folders: [...v.folders]
    });
  }

  return { windows, workspaceStatTitles };
}

let statusCache = { at: 0, data: null };

async function queryIdeStatus({ refresh = false } = {}) {
  const now = Date.now();
  if (!refresh && statusCache.data && now - statusCache.at < STATUS_CACHE_TTL_MS) {
    return statusCache.data;
  }
  const cli = findAntigravityIdeCli();
  if (!cli.available) return { windows: [], workspaceStatTitles: [] };

  try {
    const r = await runIdeCli(['--status'], { timeout: 10000 });
    if (r.stdout) {
      const parsed = parseIdeStatusOutput(r.stdout);
      statusCache = { at: Date.now(), data: parsed };
      return parsed;
    }
  } catch {}
  return statusCache.data || { windows: [], workspaceStatTitles: [] };
}

/* ── Recent Workspaces persistence (SQLite settings) ── */
export function getRecentWorkspaces() {
  try {
    const raw = getSetting(RECENT_SETTING_KEY);
    if (!raw) return [];
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr.filter((x) => x && typeof x.path === 'string') : [];
  } catch {
    return [];
  }
}

export function recordRecentWorkspace(targetPath, kind = 'folder') {
  const abs = path.resolve(String(targetPath || ''));
  if (!abs) return getRecentWorkspaces();
  const norm = IS_WINDOWS ? abs.toLowerCase() : abs;
  const list = getRecentWorkspaces().filter((x) => (IS_WINDOWS ? x.path.toLowerCase() : x.path) !== norm);
  list.unshift({
    path: abs,
    name: path.basename(abs) || abs,
    kind: kind === 'workspace' ? 'workspace' : 'folder',
    lastOpenedAt: new Date().toISOString()
  });
  const trimmed = list.slice(0, MAX_RECENT);
  try {
    setSetting(RECENT_SETTING_KEY, JSON.stringify(trimmed));
  } catch {}
  return trimmed;
}

/* ── Path validation ── */
export function validateWorkspacePath(rawPath) {
  const cleaned = String(rawPath || '').trim();
  if (!cleaned) {
    throw new IdeError('Folder or .code-workspace file path is required.', { status: 400, code: 'missing_path' });
  }
  const expanded =
    cleaned === '~'
      ? os.homedir()
      : cleaned.startsWith('~/') || cleaned.startsWith('~\\')
        ? path.join(os.homedir(), cleaned.slice(2))
        : cleaned;
  const abs = path.resolve(expanded);
  if (!fs.existsSync(abs)) {
    throw new IdeError(`Path does not exist: ${abs}`, { status: 400, code: 'path_not_found' });
  }
  const st = fs.statSync(abs);
  if (st.isDirectory()) {
    return { path: abs, kind: 'folder', name: path.basename(abs) || abs };
  }
  if (st.isFile() && abs.toLowerCase().endsWith('.code-workspace')) {
    return { path: abs, kind: 'workspace', name: path.basename(abs) };
  }
  throw new IdeError('Path must be an existing folder or a .code-workspace file.', { status: 400, code: 'invalid_workspace_path' });
}

function parseHwnd(raw) {
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n <= 0) {
    throw new IdeError('Invalid IDE window handle (hwnd).', { status: 400, code: 'invalid_hwnd' });
  }
  return n;
}

function deriveWorkspaceLabel(title, folders = []) {
  const cleanTitle = String(title || '').trim();
  const isWorkspaceFile = /\(Workspace\)/i.test(cleanTitle);
  // VS Code / Antigravity title is typically:
  //   "Ai_chat_app - Antigravity IDE"
  //   "gufo - Antigravity IDE - provider.cpp"
  //   "inventory_shoppingdots (Workspace) - Antigravity IDE - file.dart"
  const beforeIde = cleanTitle.split(/\s+-\s+Antigravity IDE\b/i)[0] || cleanTitle;
  const workspaceName = beforeIde.replace(/\s*\(Workspace\)\s*$/i, '').trim() || (folders[0] ? path.basename(folders[0]) : cleanTitle);
  return { workspaceName, isWorkspaceFile };
}

/* ── Shared PowerShell UIA helpers for Antigravity IDE (dot-sourced from file to stay well under Windows' 32 KB command-line limit) ── */
const IDE_LIB_PATH = path.join(__dirname, 'antigravityIdeLib.ps1').replace(/\\/g, '/');
const IDE_PS_HELPERS = `${WINLIB}. '${IDE_LIB_PATH}'\n`;

/* ── Public Service API ── */

export function getIdeFeatureStatus() {
  const cli = findAntigravityIdeCli();
  return {
    platform: process.platform,
    supported: IS_WINDOWS,
    cliAvailable: cli.available,
    cliPath: cli.cliPath,
    reason: cli.reason,
    recentWorkspaces: getRecentWorkspaces()
  };
}

export async function listIdeInstances({ refresh = false } = {}) {
  if (!IS_WINDOWS) {
    return { supported: false, instances: [], reason: 'Antigravity IDE control is only supported on Windows.' };
  }

  const [winRows, statusInfo] = await Promise.all([
    runPsAsync(
      `${IDE_PS_HELPERS}
$wins = @([RWin]::ListWindows() | Where-Object { $_.Process -match 'Antigravity IDE' -or $_.Title -match 'Antigravity IDE' })
$out = @()
foreach ($w in $wins) {
  $snap = $null
  try {
    $snap = Read-AgentSnapshot -Hwnd ([long]$w.Handle)
  } catch {
    $snap = [pscustomobject]@{ agentOpen = $false; activeConversation = $null; running = $false; canSend = $false; model = $null; permissionPreset = $null; filesChanged = $null }
  }
  $out += [pscustomobject]@{
    hwnd = [long]$w.Handle
    pid = [int]$w.Pid
    title = [string]$w.Title
    state = [string]$w.State
    foreground = [bool]$w.Foreground
    x = [int]$w.X
    y = [int]$w.Y
    width = [int]$w.Width
    height = [int]$w.Height
    agentOpen = [bool]$snap.agentOpen
    activeConversation = $snap.activeConversation
    running = [bool]$snap.running
    canSend = [bool]$snap.canSend
    model = $snap.model
    permissionPreset = $snap.permissionPreset
    filesChanged = $snap.filesChanged
  }
}
ConvertTo-Json -InputObject @($out) -Depth 5 -Compress`,
      { json: true, timeout: 25000 }
    ),
    queryIdeStatus({ refresh }).catch(() => ({ windows: [], workspaceStatTitles: [] }))
  ]);

  const statusWins = Array.isArray(statusInfo?.windows) ? statusInfo.windows : [];
  const rows = Array.isArray(winRows) ? winRows : [];

  const instances = rows.map((w) => {
    const titleLower = String(w.title || '').toLowerCase();
    // Match against `--status` window entry by exact title first, then workspace prefix
    let matched = statusWins.find((sw) => sw.title && sw.title.toLowerCase() === titleLower);
    if (!matched) {
      const prefix = String(w.title || '').split(/\s+-\s+Antigravity IDE\b/i)[0].trim().toLowerCase();
      if (prefix) {
        matched = statusWins.find((sw) => sw.title && sw.title.toLowerCase().startsWith(prefix));
      }
    }
    const folders = matched?.folders || [];
    const { workspaceName, isWorkspaceFile } = deriveWorkspaceLabel(w.title, folders);
    return {
      ...w,
      windowId: matched?.windowId ?? null,
      workspaceName,
      isWorkspaceFile,
      folders
    };
  });

  return {
    supported: true,
    instances,
    recentWorkspaces: getRecentWorkspaces()
  };
}

export async function openIdeWorkspace({ targetPath, newWindow = true } = {}) {
  const cli = findAntigravityIdeCli();
  if (!cli.available) {
    throw new IdeError(cli.reason || 'Antigravity IDE CLI not found.', { status: 400, code: 'cli_not_found' });
  }
  const validated = validateWorkspacePath(targetPath);

  return enqueueIdeAction(async () => {
    const before = await listIdeInstances({ refresh: false }).catch(() => ({ instances: [] }));
    const beforeHwnds = new Set((before.instances || []).map((i) => i.hwnd));

    const flag = newWindow ? '-n' : '-r';
    const launchRes = await runIdeCli([flag, validated.path], { timeout: 15000 });
    if (!launchRes.timedOut && launchRes.code !== 0) {
      const detail = (launchRes.stderr || launchRes.stdout || '').trim();
      throw new IdeError(
        `Antigravity IDE failed to open "${validated.path}" (exit ${launchRes.code})${detail ? `: ${detail.slice(0, 300)}` : ''}`,
        { status: 500, code: 'ide_launch_failed' }
      );
    }

    const recentWorkspaces = recordRecentWorkspace(validated.path, validated.kind);
    const targetNameLower = validated.name.replace(/\.code-workspace$/i, '').toLowerCase();

    // Poll briefly so the newly opened window shows up in the returned list
    let matchedInstance = null;
    let latestInstances = [];
    for (let attempt = 0; attempt < 15; attempt++) {
      await new Promise((r) => setTimeout(r, 700));
      const res = await listIdeInstances({ refresh: true }).catch(() => ({ instances: [] }));
      latestInstances = res.instances || [];
      matchedInstance =
        latestInstances.find((i) => !beforeHwnds.has(i.hwnd)) ||
        latestInstances.find(
          (i) =>
            i.folders.some((f) => f.toLowerCase() === validated.path.toLowerCase()) ||
            String(i.workspaceName || '').toLowerCase() === targetNameLower
        ) ||
        null;
      if (matchedInstance) break;
    }

    return {
      ok: true,
      opened: validated,
      instance: matchedInstance,
      instances: latestInstances,
      recentWorkspaces
    };
  });
}

export async function getIdeState(rawHwnd) {
  const hwnd = parseHwnd(rawHwnd);
  const res = await runPsAsync(
    `${IDE_PS_HELPERS}
$win = Assert-IdeWindow -Hwnd ([long]$env:RI_HWND)
$snap = Read-AgentSnapshot -Hwnd ([long]$win.Handle) -IncludeMessages
[pscustomobject]@{
  hwnd = [long]$win.Handle
  pid = [int]$win.Pid
  title = [string]$win.Title
  state = [string]$win.State
  foreground = [bool]$win.Foreground
  agentOpen = [bool]$snap.agentOpen
  activeConversation = $snap.activeConversation
  running = [bool]$snap.running
  canSend = [bool]$snap.canSend
  model = $snap.model
  permissionPreset = $snap.permissionPreset
  filesChanged = $snap.filesChanged
  changedFiles = @($snap.changedFiles)
  messages = @($snap.messages)
} | ConvertTo-Json -Depth 6 -Compress`,
    { env: { RI_HWND: String(hwnd) }, json: true, timeout: 25000 }
  );
  return res;
}

export async function listIdeConversations(rawHwnd, { expand = false } = {}) {
  const hwnd = parseHwnd(rawHwnd);
  const runRead = async () => {
    return runPsAsync(
      `${IDE_PS_HELPERS}
$hwnd = [long]$env:RI_HWND
$doExpand = ($env:RI_EXPAND -eq '1')
if ($doExpand) {
  $win = Assert-IdeWindow -Hwnd $hwnd
  Try-FocusIdeWindow -Hwnd $hwnd | Out-Null
  $agentDoc = Ensure-AgentOpen -Hwnd $hwnd
} else {
  $win = Assert-IdeWindow -Hwnd $hwnd
  $winRoot = [System.Windows.Automation.AutomationElement]::FromHandle([IntPtr]$hwnd)
  $agentDoc = Get-AgentRootDoc -WinRoot $winRoot
}
if ($null -eq $agentDoc) {
  [pscustomobject]@{ hwnd = $hwnd; agentOpen = $false; activeConversation = $null; conversations = @() } | ConvertTo-Json -Depth 5 -Compress
  exit 0
}
$snap = Read-AgentSnapshot -Hwnd $hwnd
$items = @(Collect-ConversationItems -AgentDoc $agentDoc -ActiveTitle $snap.activeConversation)
if ($doExpand -and $items.Count -le 1) {
  $sidebarBtn = Find-AgentButton -AgentDoc $agentDoc -ExactName 'Toggle Sidebar'
  if ($null -ne $sidebarBtn) {
    Invoke-UiaElement $sidebarBtn | Out-Null
    Start-Sleep -Milliseconds 450
    $winRoot2 = [System.Windows.Automation.AutomationElement]::FromHandle([IntPtr]$hwnd)
    $agentDoc2 = Get-AgentRootDoc -WinRoot $winRoot2
    if ($null -ne $agentDoc2) {
      $items2 = @(Collect-ConversationItems -AgentDoc $agentDoc2 -ActiveTitle $snap.activeConversation)
      if ($items2.Count -gt $items.Count) { $items = $items2 }
    }
  }
}
[pscustomobject]@{
  hwnd = $hwnd
  agentOpen = $true
  activeConversation = $snap.activeConversation
  running = [bool]$snap.running
  conversations = @($items | ForEach-Object { [pscustomobject]@{ index = $_.index; title = $_.title; active = $_.active } })
} | ConvertTo-Json -Depth 5 -Compress`,
      { env: { RI_HWND: String(hwnd), RI_EXPAND: expand ? '1' : '0' }, json: true, timeout: 25000 }
    );
  };
  return expand ? enqueueIdeAction(runRead) : runRead();
}

export async function selectIdeConversation(rawHwnd, { title, index } = {}) {
  const hwnd = parseHwnd(rawHwnd);
  const cleanTitle = String(title || '').trim();
  const hasIndex = index !== undefined && index !== null && Number.isInteger(Number(index)) && Number(index) >= 0;
  if (!cleanTitle && !hasIndex) {
    throw new IdeError('Provide a conversation title or index to switch to.', { status: 400, code: 'missing_target' });
  }

  return enqueueIdeAction(() =>
    runPsAsync(
      `${IDE_PS_HELPERS}
$hwnd = [long]$env:RI_HWND
$targetTitle = [string]$env:RI_TITLE
$targetIdx = if ($env:RI_INDEX -ne '') { [int]$env:RI_INDEX } else { -1 }

$focused = Try-FocusIdeWindow -Hwnd $hwnd
$agentDoc = Ensure-AgentOpen -Hwnd $hwnd
$snapBefore = Read-AgentSnapshot -Hwnd $hwnd

if ($targetTitle -and $snapBefore.activeConversation -and $snapBefore.activeConversation -ieq $targetTitle) {
  $snapNow = Read-AgentSnapshot -Hwnd $hwnd -IncludeMessages
  [pscustomobject]@{ ok = $true; switched = $false; alreadyActive = $true; state = $snapNow } | ConvertTo-Json -Depth 6 -Compress
  exit 0
}

function Pick-HistTarget($items) {
  if ($targetTitle) {
    $exact = $items | Where-Object { $_.title -ieq $targetTitle } | Select-Object -First 1
    if ($null -ne $exact) { return $exact }
    $part = $items | Where-Object { $_.title -ilike ('*' + $targetTitle + '*') -or $_.rawName -ilike ('*' + $targetTitle + '*') } | Select-Object -First 1
    if ($null -ne $part) { return $part }
  }
  if ($targetIdx -ge 0 -and $targetIdx -lt $items.Count) { return $items[$targetIdx] }
  return $null
}

$agentDoc = Open-SearchConversations -Hwnd $hwnd
$hist = Read-HistoryList -AgentDoc $agentDoc -ActiveTitle $snapBefore.activeConversation
$match = Pick-HistTarget $hist.items

# If not in the initial visible page, filter using the Search Conversations input box
if ($null -eq $match -and $targetTitle) {
  $searchEdit = $null
  $condEdit = New-Object System.Windows.Automation.PropertyCondition(
    [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
    [System.Windows.Automation.ControlType]::Edit
  )
  $edits = $agentDoc.FindAll([System.Windows.Automation.TreeScope]::Descendants, $condEdit)
  foreach ($e in $edits) {
    try { if (Try-SetUiaValue -El $e -Text $targetTitle) { $searchEdit = $e; break } } catch {}
  }
  if ($null -eq $searchEdit -and $focused) {
    Paste-TextViaClipboard -Text $targetTitle
  }
  Start-Sleep -Milliseconds 500
  $winRoot2 = [System.Windows.Automation.AutomationElement]::FromHandle([IntPtr]$hwnd)
  $agentDoc2 = Get-AgentRootDoc -WinRoot $winRoot2
  if ($null -ne $agentDoc2) {
    $hist2 = Read-HistoryList -AgentDoc $agentDoc2 -ActiveTitle $snapBefore.activeConversation
    $match = Pick-HistTarget $hist2.items
  }
}

$clicked = $false
if ($null -ne $match) {
  if ($null -ne $match.el -and (Invoke-UiaElement -El $match.el -NoMouseFallback:(-not $focused))) {
    $clicked = $true
  } elseif ($focused -and $match.x -gt 0 -and $match.y -gt 0) {
    Click-AtPoint -X ([int]$match.x) -Y ([int]$match.y)
    $clicked = $true
  }
}
if (-not $clicked -and $focused -and $targetTitle) {
  [System.Windows.Forms.SendKeys]::SendWait('{ENTER}')
  $clicked = $true
}

if (-not $clicked) {
  if ($focused) { [System.Windows.Forms.SendKeys]::SendWait('{ESC}') }
  Throw-IdeJsonError -Code 'conversation_not_found' -Message ('Could not find conversation "' + $targetTitle + '" in this Antigravity IDE window.')
}

for ($i = 0; $i -lt 14; $i++) {
  Start-Sleep -Milliseconds 250
  $snapCheck = Read-AgentSnapshot -Hwnd $hwnd
  if ($targetTitle -and $snapCheck.activeConversation -and ($snapCheck.activeConversation -ieq $targetTitle -or $snapCheck.activeConversation -ilike ('*' + $targetTitle + '*'))) {
    break
  }
  if ($snapCheck.activeConversation -and $snapCheck.activeConversation -ne $snapBefore.activeConversation) {
    break
  }
}

$snapAfter = Read-AgentSnapshot -Hwnd $hwnd -IncludeMessages
[pscustomobject]@{
  ok = $true
  switched = ($snapAfter.activeConversation -ne $snapBefore.activeConversation)
  previousConversation = $snapBefore.activeConversation
  state = $snapAfter
} | ConvertTo-Json -Depth 6 -Compress`,
      {
        env: {
          RI_HWND: String(hwnd),
          RI_TITLE: cleanTitle,
          RI_INDEX: hasIndex ? String(Number(index)) : ''
        },
        json: true,
        timeout: 30000
      }
    )
  );
}

/**
 * List old chats from Antigravity IDE's "Search Conversations" history view.
 * Supports optional server-side search query and "Show N more..." pagination,
 * then closes the overlay with Escape so the IDE stays clean.
 */
export async function listIdeChatHistory(rawHwnd, { query = '', more = 0 } = {}) {
  const hwnd = parseHwnd(rawHwnd);
  const cleanQuery = String(query || '').trim();
  const loadMoreSteps = Math.max(0, Math.min(Number(more) || 0, 4));

  return enqueueIdeAction(() =>
    runPsAsync(
      `${IDE_PS_HELPERS}
$hwnd = [long]$env:RI_HWND
$query = [string]$env:RI_QUERY
$moreSteps = [int]$env:RI_MORE

$focused = Try-FocusIdeWindow -Hwnd $hwnd
$snapBefore = Read-AgentSnapshot -Hwnd $hwnd
$agentDoc = Open-SearchConversations -Hwnd $hwnd

if ($query) {
  $didSet = $false
  $condEdit = New-Object System.Windows.Automation.PropertyCondition(
    [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
    [System.Windows.Automation.ControlType]::Edit
  )
  $edits = $agentDoc.FindAll([System.Windows.Automation.TreeScope]::Descendants, $condEdit)
  foreach ($e in $edits) {
    try { if (Try-SetUiaValue -El $e -Text $query) { $didSet = $true; break } } catch {}
  }
  if (-not $didSet -and $focused) {
    Paste-TextViaClipboard -Text $query
  }
  Start-Sleep -Milliseconds 500
}

for ($step = 0; $step -lt $moreSteps; $step++) {
  $curDoc = Get-AgentRootDoc -WinRoot ([System.Windows.Automation.AutomationElement]::FromHandle([IntPtr]$hwnd))
  $curHist = Read-HistoryList -AgentDoc $curDoc -ActiveTitle $snapBefore.activeConversation
  if (-not $curHist.hasMore -or $curHist.moreX -le 0) { break }
  if ($focused) {
    Click-AtPoint -X ([int]$curHist.moreX) -Y ([int]$curHist.moreY)
    Start-Sleep -Milliseconds 500
  } else {
    break
  }
}

$finalDoc = Get-AgentRootDoc -WinRoot ([System.Windows.Automation.AutomationElement]::FromHandle([IntPtr]$hwnd))
$hist = Read-HistoryList -AgentDoc $finalDoc -ActiveTitle $snapBefore.activeConversation

# Close the Search Conversations overlay cleanly (if focused, Escape; otherwise invoke Search button toggle)
if ($focused) {
  [System.Windows.Forms.SendKeys]::SendWait('{ESC}')
  Start-Sleep -Milliseconds 120
} else {
  $toggleBack = Find-AgentButton -AgentDoc $finalDoc -ExactName 'Search Conversations'
  if ($null -eq $toggleBack) { $toggleBack = Find-AgentButton -AgentDoc $finalDoc -LikeName '*Search Conversations*' }
  if ($null -ne $toggleBack) { Invoke-UiaElement -El $toggleBack -NoMouseFallback | Out-Null }
}

[pscustomobject]@{
  hwnd = $hwnd
  activeConversation = $snapBefore.activeConversation
  query = $query
  hasMore = [bool]$hist.hasMore
  moreLabel = $hist.moreLabel
  conversations = @($hist.items | ForEach-Object {
    [pscustomobject]@{
      index = $_.index
      title = $_.title
      project = $_.project
      time = $_.time
      active = [bool]$_.active
    }
  })
} | ConvertTo-Json -Depth 6 -Compress`,
      {
        env: {
          RI_HWND: String(hwnd),
          RI_QUERY: cleanQuery,
          RI_MORE: String(loadMoreSteps)
        },
        json: true,
        timeout: 30000
      }
    )
  );
}

export async function createIdeConversation(rawHwnd, { initialMessage = '' } = {}) {
  const hwnd = parseHwnd(rawHwnd);
  const initMsg = String(initialMessage || '').trim();

  const created = await enqueueIdeAction(() =>
    runPsAsync(
      `${IDE_PS_HELPERS}
$hwnd = [long]$env:RI_HWND
Assert-IdeWindow -Hwnd $hwnd | Out-Null
$focused = Try-FocusIdeWindow -Hwnd $hwnd
$agentDoc = Ensure-AgentOpen -Hwnd $hwnd
$snapBefore = Read-AgentSnapshot -Hwnd $hwnd

$newBtn = Find-AgentButton -AgentDoc $agentDoc -ExactName 'New Conversation'
if ($null -eq $newBtn) {
  $newBtn = Find-AgentButton -AgentDoc $agentDoc -LikeName 'New Conversation*'
}
if ($null -eq $newBtn) {
  Throw-IdeJsonError -Code 'new_button_not_found' -Message 'Could not find the "New Conversation" button in the Antigravity Agent panel.'
}
$invoked = Invoke-UiaElement -El $newBtn -NoMouseFallback:(-not $focused)
if (-not $invoked) {
  Throw-IdeJsonError -Code 'new_button_invoke_failed' -Message 'Could not activate the "New Conversation" button while the desktop is locked.'
}

for ($i = 0; $i -lt 12; $i++) {
  Start-Sleep -Milliseconds 250
  $snapNow = Read-AgentSnapshot -Hwnd $hwnd
  if ($snapNow.activeConversation -ne $snapBefore.activeConversation -or -not $snapNow.activeConversation) {
    break
  }
}

$snapAfter = Read-AgentSnapshot -Hwnd $hwnd -IncludeMessages
[pscustomobject]@{
  ok = $true
  previousConversation = $snapBefore.activeConversation
  state = $snapAfter
} | ConvertTo-Json -Depth 6 -Compress`,
      { env: { RI_HWND: String(hwnd) }, json: true, timeout: 30000 }
    )
  );

  if (initMsg) {
    const sent = await sendIdeMessage(hwnd, { message: initMsg, submit: true });
    return { ...created, sent: true, state: sent.state };
  }
  return created;
}

export async function sendIdeMessage(rawHwnd, { message, conversationTitle = '', submit = true } = {}) {
  const hwnd = parseHwnd(rawHwnd);
  const cleanMsg = String(message || '').trim();
  if (!cleanMsg) {
    throw new IdeError('Message cannot be empty.', { status: 400, code: 'empty_message' });
  }

  if (conversationTitle && String(conversationTitle).trim()) {
    await selectIdeConversation(hwnd, { title: String(conversationTitle).trim() });
  }

  return enqueueIdeAction(() =>
    runPsAsync(
      `${IDE_PS_HELPERS}
$hwnd = [long]$env:RI_HWND
$msg = [string]$env:RI_MESSAGE
$doSubmit = ($env:RI_SUBMIT -ne '0')

Assert-IdeWindow -Hwnd $hwnd | Out-Null
$focused = Try-FocusIdeWindow -Hwnd $hwnd
$agentDoc = Ensure-AgentOpen -Hwnd $hwnd

# Locate Message input (ComboBox "Message input" or fallback Edit)
$inputEl = $null
$condCombo = New-Object System.Windows.Automation.PropertyCondition(
  [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
  [System.Windows.Automation.ControlType]::ComboBox
)
$combos = $agentDoc.FindAll([System.Windows.Automation.TreeScope]::Descendants, $condCombo)
foreach ($c in $combos) {
  try {
    if ($c.Current.Name -eq 'Message input' -or $c.Current.Name -like '*Message input*') {
      $inputEl = $c
      break
    }
  } catch {}
}
if ($null -eq $inputEl) {
  $condEdit = New-Object System.Windows.Automation.PropertyCondition(
    [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
    [System.Windows.Automation.ControlType]::Edit
  )
  $edits = $agentDoc.FindAll([System.Windows.Automation.TreeScope]::Descendants, $condEdit)
  foreach ($e in $edits) {
    try {
      if ($e.Current.Name -like '*Message*' -or $e.Current.Name -like '*Ask*') { $inputEl = $e; break }
    } catch {}
  }
}
if ($null -eq $inputEl) {
  Throw-IdeJsonError -Code 'input_not_found' -Message 'Could not locate the "Message input" box in the Antigravity Agent panel.'
}

# Prefer UIA ValuePattern.SetValue (works even when PC is locked / over RDP with no foreground focus)
$setViaUia = Try-SetUiaValue -El $inputEl -Text $msg
if (-not $setViaUia) {
  if (-not $focused) {
    # Require real focus before clipboard paste fallback
    Focus-IdeWindow -Hwnd $hwnd | Out-Null
    $focused = $true
  }
  try { $inputEl.SetFocus() } catch {}
  Click-UiaElementCenter $inputEl | Out-Null
  Start-Sleep -Milliseconds 120
  Paste-TextViaClipboard -Text $msg
} else {
  Start-Sleep -Milliseconds 200
}

if ($doSubmit) {
  $submitted = $false
  for ($attempt = 0; $attempt -lt 8; $attempt++) {
    $winRoot = [System.Windows.Automation.AutomationElement]::FromHandle([IntPtr]$hwnd)
    $agentDoc2 = Get-AgentRootDoc -WinRoot $winRoot
    $sendBtn = if ($null -ne $agentDoc2) { Find-AgentButton -AgentDoc $agentDoc2 -ExactName 'Send message' } else { $null }
    if ($null -ne $sendBtn -and $sendBtn.Current.IsEnabled) {
      if (Invoke-UiaElement -El $sendBtn -NoMouseFallback:(-not $focused)) {
        $submitted = $true
        break
      }
    }
    Start-Sleep -Milliseconds 150
  }
  if (-not $submitted -and $focused) {
    [System.Windows.Forms.SendKeys]::SendWait('{ENTER}')
    $submitted = $true
  } elseif (-not $submitted) {
    # If ValuePattern didn't enable Send message without focus, report clearly
    Throw-IdeJsonError -Code 'desktop_locked' -Message 'Typed message into the Agent input via UIA, but Send could not trigger while the desktop is locked. Keep the RDP window active and try again.'
  }
  Start-Sleep -Milliseconds 500
}

$snapAfter = Read-AgentSnapshot -Hwnd $hwnd -IncludeMessages
[pscustomobject]@{
  ok = $true
  submitted = $doSubmit
  state = $snapAfter
} | ConvertTo-Json -Depth 6 -Compress`,
      {
        env: {
          RI_HWND: String(hwnd),
          RI_MESSAGE: cleanMsg,
          RI_SUBMIT: submit ? '1' : '0'
        },
        json: true,
        timeout: 30000
      }
    )
  );
}

export async function cancelIdeTurn(rawHwnd) {
  const hwnd = parseHwnd(rawHwnd);
  return enqueueIdeAction(() =>
    runPsAsync(
      `${IDE_PS_HELPERS}
$hwnd = [long]$env:RI_HWND
Assert-IdeWindow -Hwnd $hwnd | Out-Null
$focused = Try-FocusIdeWindow -Hwnd $hwnd
$agentDoc = Ensure-AgentOpen -Hwnd $hwnd
$cancelBtn = Find-AgentButton -AgentDoc $agentDoc -LikeName 'Cancel*'
if ($null -eq $cancelBtn) {
  $cancelBtn = Find-AgentButton -AgentDoc $agentDoc -ClassLike '*agy-stop-button*'
}
$cancelled = $false
if ($null -ne $cancelBtn) {
  Invoke-UiaElement -El $cancelBtn -NoMouseFallback:(-not $focused) | Out-Null
  $cancelled = $true
  Start-Sleep -Milliseconds 400
}
$snapAfter = Read-AgentSnapshot -Hwnd $hwnd -IncludeMessages
[pscustomobject]@{ ok = $true; cancelled = $cancelled; state = $snapAfter } | ConvertTo-Json -Depth 6 -Compress`,
      { env: { RI_HWND: String(hwnd) }, json: true, timeout: 25000 }
    )
  );
}

export async function focusIdeWindow(rawHwnd) {
  const hwnd = parseHwnd(rawHwnd);
  return enqueueIdeAction(() =>
    runPsAsync(
      `${IDE_PS_HELPERS}
$hwnd = [long]$env:RI_HWND
$win = Focus-IdeWindow -Hwnd $hwnd
[pscustomobject]@{ ok = $true; hwnd = [long]$win.Handle; title = [string]$win.Title } | ConvertTo-Json -Compress`,
      { env: { RI_HWND: String(hwnd) }, json: true, timeout: 20000 }
    )
  );
}

/**
 * Gracefully close a single Antigravity IDE window via WM_CLOSE (0x0010).
 * Never kills the shared Electron process, so other open IDE windows stay untouched
 * and unsaved-file prompts are respected by the IDE.
 */
export async function closeIdeWindow(rawHwnd) {
  const hwnd = parseHwnd(rawHwnd);
  return enqueueIdeAction(async () => {
    const res = await runPsAsync(
      `${IDE_PS_HELPERS}
$hwnd = [long]$env:RI_HWND
$win = Assert-IdeWindow -Hwnd $hwnd
$title = [string]$win.Title
[RWin]::PostMessage([IntPtr]$hwnd, 0x0010, [IntPtr]::Zero, [IntPtr]::Zero) | Out-Null

$closed = $false
for ($i = 0; $i -lt 16; $i++) {
  Start-Sleep -Milliseconds 250
  if (-not [RWin]::IsWindowOnDefault($hwnd)) {
    $closed = $true
    break
  }
  $still = @([RWin]::ListWindows() | Where-Object { [long]$_.Handle -eq $hwnd })
  if ($still.Count -eq 0) {
    $closed = $true
    break
  }
}
[pscustomobject]@{
  ok = $true
  hwnd = $hwnd
  title = $title
  closed = $closed
} | ConvertTo-Json -Compress`,
      { env: { RI_HWND: String(hwnd) }, json: true, timeout: 20000 }
    );

    statusCache = { at: 0, data: null };
    const latest = await listIdeInstances({ refresh: true }).catch(() => ({ instances: [] }));
    return {
      ...res,
      instances: latest.instances || []
    };
  });
}

/**
 * Read the list of changed files reported in the Antigravity Agent panel
 * ("N Files With Changes"). Works read-only in the background when already visible;
 * if `expand: true` is passed and no rows are visible yet, toggles the button once.
 */
export async function getIdeChangedFiles(rawHwnd, { expand = false } = {}) {
  const hwnd = parseHwnd(rawHwnd);
  const run = () =>
    runPsAsync(
      `${IDE_PS_HELPERS}
$hwnd = [long]$env:RI_HWND
$doExpand = ($env:RI_EXPAND -eq '1')
if ($doExpand) {
  $win = Assert-IdeWindow -Hwnd $hwnd
  Try-FocusIdeWindow -Hwnd $hwnd | Out-Null
  $agentDoc = Ensure-AgentOpen -Hwnd $hwnd
} else {
  $win = Assert-IdeWindow -Hwnd $hwnd
  $winRoot = [System.Windows.Automation.AutomationElement]::FromHandle([IntPtr]$hwnd)
  $agentDoc = Get-AgentRootDoc -WinRoot $winRoot
}
if ($null -eq $agentDoc) {
  [pscustomobject]@{ hwnd = $hwnd; filesChanged = $null; files = @() } | ConvertTo-Json -Depth 5 -Compress
  exit 0
}
$snap = Read-AgentSnapshot -Hwnd $hwnd
$files = @($snap.changedFiles)
if ($doExpand -and $files.Count -eq 0 -and $snap.filesChanged) {
  $fcBtn = Find-AgentButton -AgentDoc $agentDoc -LikeName '*File*With Changes*'
  if ($null -ne $fcBtn) {
    Invoke-UiaElement $fcBtn | Out-Null
    Start-Sleep -Milliseconds 400
    $winRoot2 = [System.Windows.Automation.AutomationElement]::FromHandle([IntPtr]$hwnd)
    $agentDoc2 = Get-AgentRootDoc -WinRoot $winRoot2
    if ($null -ne $agentDoc2) {
      $files = @(Read-ChangedFiles -AgentDoc $agentDoc2)
    }
  }
}
[pscustomobject]@{
  hwnd = $hwnd
  activeConversation = $snap.activeConversation
  filesChanged = $snap.filesChanged
  files = @($files)
} | ConvertTo-Json -Depth 5 -Compress`,
      { env: { RI_HWND: String(hwnd), RI_EXPAND: expand ? '1' : '0' }, json: true, timeout: 25000 }
    );
  return expand ? enqueueIdeAction(run) : run();
}

/**
 * Read a git diff (or file preview for untracked files) for one changed file path.
 * Strictly read-only, admin-gated.
 */
export function getIdeFileDiff(rawFilePath) {
  const cleaned = String(rawFilePath || '').trim();
  if (!cleaned) {
    throw new IdeError('File path is required.', { status: 400, code: 'missing_path' });
  }
  const abs = path.resolve(cleaned);
  const exists = fs.existsSync(abs);
  const dir = exists && fs.statSync(abs).isDirectory() ? abs : path.dirname(abs);

  let diff = '';
  let isUntracked = false;
  let source = 'git';
  if (fs.existsSync(dir)) {
    const r = spawnSync('git', ['-C', dir, 'diff', '--no-color', '--', abs], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 8000,
      maxBuffer: 2 * 1024 * 1024
    });
    if (r.status === 0 && (r.stdout || '').trim()) {
      diff = r.stdout;
    } else if (exists && fs.statSync(abs).isFile()) {
      // Check staged diff or untracked new file preview
      const rCached = spawnSync('git', ['-C', dir, 'diff', '--cached', '--no-color', '--', abs], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 8000,
        maxBuffer: 2 * 1024 * 1024
      });
      if (rCached.status === 0 && (rCached.stdout || '').trim()) {
        diff = rCached.stdout;
        source = 'git-staged';
      } else {
        const st = fs.statSync(abs);
        if (st.size <= 256 * 1024) {
          const content = fs.readFileSync(abs, 'utf8');
          diff = content
            .split(/\r?\n/)
            .slice(0, 600)
            .map((l) => `+${l}`)
            .join('\n');
          isUntracked = true;
          source = 'file';
        }
      }
    }
  }

  return {
    path: abs,
    name: path.basename(abs),
    exists,
    source,
    isUntracked,
    diff: diff.slice(0, 120000)
  };
}

/* ── Antigravity IDE Integrated Terminal Control ── */

function validateTerminalCwd(rawCwd) {
  const cleaned = String(rawCwd || '').trim();
  if (!cleaned) return null;
  const expanded =
    cleaned === '~'
      ? os.homedir()
      : cleaned.startsWith('~/') || cleaned.startsWith('~\\')
        ? path.join(os.homedir(), cleaned.slice(2))
        : cleaned;
  const abs = path.resolve(expanded);
  if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) {
    throw new IdeError(`Folder does not exist: ${abs}`, { status: 400, code: 'invalid_cwd' });
  }
  return abs;
}

/** Escape a string for PowerShell single-quoted literal `'...'`. */
export function psSingleQuote(value) {
  return `'${String(value ?? '').replace(/'/g, "''")}'`;
}

/**
 * Build a dot-sourceable PowerShell runner script that executes inside Antigravity IDE's
 * Integrated Terminal while teeing output to `outFile`, saving the resulting CWD to `cwdFile`,
 * and writing the exit code to `doneFile` upon completion.
 */
export function buildIdeTerminalRunnerScript({ command, cwd, outFile, cwdFile, doneFile }) {
  const lines = [
    '$__ri_prev_err = $ErrorActionPreference',
    '$ErrorActionPreference = "Continue"'
  ];
  if (cwd) {
    lines.push(`Set-Location -LiteralPath ${psSingleQuote(cwd)}`);
  }
  const cmdText = String(command || '').trim();
  if (cmdText) {
    lines.push(`$global:LASTEXITCODE = 0`);
    lines.push(`$__ri_cmd_ok = $true`);
    lines.push(`& {`);
    lines.push(cmdText);
    lines.push(`} *>&1 | Tee-Object -FilePath ${psSingleQuote(outFile)}`);
    lines.push(`$__ri_code = if ($null -ne $LASTEXITCODE -and $LASTEXITCODE -ne 0) { [int]$LASTEXITCODE } elseif ($?) { 0 } else { 1 }`);
  } else {
    lines.push(`"" | Set-Content -LiteralPath ${psSingleQuote(outFile)} -Encoding UTF8`);
    lines.push(`$__ri_code = 0`);
  }
  lines.push(`[System.IO.File]::WriteAllText(${psSingleQuote(cwdFile)}, (Get-Location).Path, [System.Text.UTF8Encoding]::new($false))`);
  lines.push(`[System.IO.File]::WriteAllText(${psSingleQuote(doneFile)}, [string]$__ri_code, [System.Text.UTF8Encoding]::new($false))`);
  lines.push('$ErrorActionPreference = $__ri_prev_err');
  return lines.join('\r\n') + '\r\n';
}

async function sendLineToIdeTerminal(hwnd, lineText, { createNew = false, pressEnter = true } = {}) {
  return runPsAsync(
    `${IDE_PS_HELPERS}
$hwnd = [long]$env:RI_HWND
$text = [string]$env:RI_TEXT
$createNew = ($env:RI_NEW -eq '1')
$pressEnter = ($env:RI_ENTER -ne '0')

Ensure-IdeTerminalFocused -Hwnd $hwnd -CreateNew:$createNew | Out-Null
if ($text.Length -gt 0) {
  Paste-TextViaClipboard -Text $text
  Start-Sleep -Milliseconds 100
}
if ($pressEnter) {
  [System.Windows.Forms.SendKeys]::SendWait('{ENTER}')
  Start-Sleep -Milliseconds 150
}
[pscustomobject]@{ ok = $true; hwnd = $hwnd } | ConvertTo-Json -Compress`,
    {
      env: {
        RI_HWND: String(hwnd),
        RI_TEXT: String(lineText || ''),
        RI_NEW: createNew ? '1' : '0',
        RI_ENTER: pressEnter ? '1' : '0'
      },
      json: true,
      timeout: 30000
    }
  );
}

/**
 * Execute a command inside the selected Antigravity IDE window's Integrated Terminal.
 * - When `capture: true` (default), dot-sources a temp `.ps1` in the IDE terminal so
 *   directory changes (`cd` / `Set-Location`) persist, output appears live in the IDE
 *   terminal AND is captured back with exit code & resulting CWD.
 * - When `capture: false`, pastes the command (with optional `Set-Location`) verbatim.
 */
export async function runIdeTerminalCommand(
  rawHwnd,
  { command, cwd = '', capture = true, newTerminal = false, timeoutMs = 45000 } = {}
) {
  const hwnd = parseHwnd(rawHwnd);
  const cleanCmd = String(command || '').trim();
  const validCwd = validateTerminalCwd(cwd);
  if (!cleanCmd && !validCwd) {
    throw new IdeError('Command or target folder is required.', { status: 400, code: 'empty_command' });
  }
  const waitMs = Math.max(2000, Math.min(Number(timeoutMs) || 45000, 180000));

  return enqueueIdeAction(async () => {
    if (!capture) {
      const rawLine = validCwd && cleanCmd
        ? `Set-Location -LiteralPath ${psSingleQuote(validCwd)}; ${cleanCmd}`
        : validCwd
          ? `Set-Location -LiteralPath ${psSingleQuote(validCwd)}`
          : cleanCmd;
      await sendLineToIdeTerminal(hwnd, rawLine, { createNew: !!newTerminal, pressEnter: true });
      return {
        ok: true,
        hwnd,
        captured: false,
        command: cleanCmd,
        cwd: validCwd || null,
        output: '',
        exitCode: null,
        timedOut: false
      };
    }

    const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'risrigpt-ideterm-'));
    const scriptFile = path.join(runDir, 'run.ps1');
    const outFile = path.join(runDir, 'out.txt');
    const cwdFile = path.join(runDir, 'cwd.txt');
    const doneFile = path.join(runDir, 'done.txt');
    const startedAt = Date.now();

    try {
      const script = buildIdeTerminalRunnerScript({
        command: cleanCmd,
        cwd: validCwd,
        outFile,
        cwdFile,
        doneFile
      });
      // UTF-8 with BOM so Windows PowerShell 5.1 reads Unicode cleanly
      fs.writeFileSync(scriptFile, '\uFEFF' + script, 'utf8');

      await sendLineToIdeTerminal(hwnd, `. ${psSingleQuote(scriptFile)}`, {
        createNew: !!newTerminal,
        pressEnter: true
      });

      let finished = false;
      while (Date.now() - startedAt < waitMs) {
        if (fs.existsSync(doneFile)) {
          finished = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 200));
      }

      let output = '';
      if (fs.existsSync(outFile)) {
        try {
          // PowerShell 5.1 Tee-Object writes UTF-16LE by default
          const buf = fs.readFileSync(outFile);
          if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
            output = buf.slice(2).toString('utf16le');
          } else if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
            output = buf.slice(3).toString('utf8');
          } else {
            output = buf.toString('utf8');
          }
        } catch {}
      }

      let newCwd = validCwd || null;
      if (fs.existsSync(cwdFile)) {
        try {
          const c = fs.readFileSync(cwdFile, 'utf8').trim();
          if (c) newCwd = c;
        } catch {}
      }

      let exitCode = null;
      if (finished) {
        try {
          const rawCode = fs.readFileSync(doneFile, 'utf8').trim();
          const n = Number(rawCode);
          exitCode = Number.isFinite(n) ? n : 0;
        } catch {
          exitCode = 0;
        }
      }

      return {
        ok: true,
        hwnd,
        captured: true,
        command: cleanCmd,
        cwd: newCwd,
        output: output.slice(0, 120000),
        exitCode,
        timedOut: !finished,
        durationMs: Date.now() - startedAt
      };
    } finally {
      setTimeout(() => {
        try { fs.rmSync(runDir, { recursive: true, force: true }); } catch {}
      }, 1500).unref();
    }
  });
}

export async function changeIdeTerminalFolder(rawHwnd, { cwd, newTerminal = false } = {}) {
  const validCwd = validateTerminalCwd(cwd);
  if (!validCwd) {
    throw new IdeError('Folder path is required.', { status: 400, code: 'missing_cwd' });
  }
  return runIdeTerminalCommand(rawHwnd, {
    command: '',
    cwd: validCwd,
    capture: true,
    newTerminal: !!newTerminal,
    timeoutMs: 15000
  });
}

export async function openNewIdeTerminal(rawHwnd, { cwd = '' } = {}) {
  const hwnd = parseHwnd(rawHwnd);
  const validCwd = validateTerminalCwd(cwd);
  if (validCwd) {
    return runIdeTerminalCommand(hwnd, {
      command: '',
      cwd: validCwd,
      capture: true,
      newTerminal: true,
      timeoutMs: 15000
    });
  }
  return enqueueIdeAction(async () => {
    await sendLineToIdeTerminal(hwnd, '', { createNew: true, pressEnter: false });
    return { ok: true, hwnd, cwd: null };
  });
}

export async function interruptIdeTerminal(rawHwnd) {
  const hwnd = parseHwnd(rawHwnd);
  return enqueueIdeAction(() =>
    runPsAsync(
      `${IDE_PS_HELPERS}
$hwnd = [long]$env:RI_HWND
Ensure-IdeTerminalFocused -Hwnd $hwnd | Out-Null
[System.Windows.Forms.SendKeys]::SendWait('^c')
Start-Sleep -Milliseconds 150
[pscustomobject]@{ ok = $true; hwnd = $hwnd } | ConvertTo-Json -Compress`,
      { env: { RI_HWND: String(hwnd) }, json: true, timeout: 20000 }
    )
  );
}
