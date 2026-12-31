/**
 * Access policy for the built-in `files` and `shell` MCP servers.
 *
 * The policy is **per conversation**: every chat carries its own working folder
 * and its own switches, resolved from the conversation that is currently
 * generating a reply (see `runWithConversation`). Outside a chat turn — for
 * example a manual call from the MCP panel — the safe defaults apply: the user's
 * home folder, restricted access and approval required.
 *
 *   approval_mode  'ask'  -> mutating tools pause for user approval
 *                  'auto' -> everything runs straight away
 *
 *   file_access    'restricted' -> every path must live under the chat's workdir
 *                  'full'       -> the whole filesystem
 *
 *   shell_access   'restricted' -> commands may only start inside the workdir
 *                  'full'       -> any working directory
 *
 *   files_enabled / shell_enabled -> hide the whole tool set from this chat
 *
 * NOTE: restricting the shell only pins the *starting* directory. A shell can
 * still `cd` elsewhere; approval mode is the real guard for shell commands.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AsyncLocalStorage } from 'node:async_hooks';
import { getSetting, aitempRoot } from '../../db.js';

export const DEFAULT_ROOT = os.homedir();

const BASE_POLICY = {
  approval: 'ask',
  fileAccess: 'restricted',
  shellAccess: 'restricted',
  workdir: DEFAULT_ROOT,
  filesEnabled: true,
  shellEnabled: true,
  pythonEnabled: true,
  pythonEnvMode: 'venv',
  disabledServers: new Set(),
  enabledServers: new Set()
};

const store = new AsyncLocalStorage();

const bool = (v) => (v === undefined || v === null ? true : Number(v) !== 0);

/** Parse a per-chat JSON list of MCP server names. */
function parseServerList(raw) {
  if (!raw) return new Set();
  try {
    const v = typeof raw === 'string' ? JSON.parse(raw) : raw;
    return new Set(Array.isArray(v) ? v.map((n) => String(n)).filter(Boolean) : []);
  } catch {
    return new Set();
  }
}

/** Turn a conversation row (or partial override) into a normalised policy. */
export function normalizePolicy(row) {
  if (!row) return { ...BASE_POLICY, disabledServers: new Set(), enabledServers: new Set() };
  const workdir = String(row.workdir || '').trim();
  const rawDisabled = row.disabledServers instanceof Set ? row.disabledServers : parseServerList(row.mcp_disabled);
  const rawEnabled = row.enabledServers instanceof Set ? row.enabledServers : parseServerList(row.mcp_enabled);
  return {
    approval: (row.approval === 'auto' || row.approval_mode === 'auto') ? 'auto' : 'ask',
    fileAccess: (row.fileAccess === 'full' || row.file_access === 'full') ? 'full' : 'restricted',
    shellAccess: (row.shellAccess === 'full' || row.shell_access === 'full') ? 'full' : 'restricted',
    workdir: path.resolve(workdir || DEFAULT_ROOT),
    filesEnabled: bool(row.filesEnabled ?? row.files_enabled),
    shellEnabled: bool(row.shellEnabled ?? row.shell_enabled),
    pythonEnabled: bool(row.pythonEnabled ?? row.python_enabled),
    pythonEnvMode: (row.pythonEnvMode === 'global' || row.python_env_mode === 'global') ? 'global' : 'venv',
    disabledServers: rawDisabled,
    enabledServers: rawEnabled
  };
}

/** Run `fn` with `conversation` as the active tool policy. */
export function runWithConversation(conversation, fn) {
  return store.run(normalizePolicy(conversation), fn);
}

/** Run `fn` with an explicit policy override (used by tests and manual calls). */
export function runWithPolicy(policy, fn) {
  return store.run(normalizePolicy(policy), fn);
}

function ctx() {
  return store.getStore() || BASE_POLICY;
}

export function approvalMode() {
  return ctx().approval;
}

export function fileAccessMode() {
  return ctx().fileAccess;
}

export function shellAccessMode() {
  return ctx().shellAccess;
}

export function filesEnabled() {
  return ctx().filesEnabled;
}

export function shellEnabled() {
  return ctx().shellEnabled;
}

export function pythonEnabled() {
  return ctx().pythonEnabled;
}

export function pythonEnvMode() {
  return ctx().pythonEnvMode;
}

/** Whether a conversation/explicit policy context is currently active. */
export function hasPolicyContext() {
  return store.getStore() != null;
}

/** Whether the active chat has this MCP server switched on. */
export function serverEnabled(name) {
  return !ctx().disabledServers.has(String(name));
}

/** Whether the active chat explicitly enabled this server despite Settings having it off. */
export function chatEnabledServer(name) {
  return ctx().enabledServers.has(String(name));
}

/** The chat's working folder: file root and default shell directory. */
export function fileRoot() {
  return ctx().workdir;
}

export function shellCwd() {
  return ctx().workdir;
}

export function shellTimeoutMs() {
  const n = parseInt(getSetting('builtin_shell_timeout') || '', 10);
  const seconds = Number.isNaN(n) ? 120 : Math.min(Math.max(n, 1), 3600);
  return seconds * 1000;
}

function isWithin(root, target) {
  const rel = path.relative(root, target);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * Resolve symlinks for the deepest existing ancestor so that a link inside the
 * root cannot be used to escape it. The leaf may not exist yet (write_file).
 */
function realish(p) {
  let cur = p;
  const missing = [];
  while (!fs.existsSync(cur)) {
    const parent = path.dirname(cur);
    if (parent === cur) break;
    missing.unshift(path.basename(cur));
    cur = parent;
  }
  try {
    cur = fs.realpathSync(cur);
  } catch {
    /* keep the unresolved path */
  }
  return missing.length ? path.join(cur, ...missing) : cur;
}

export class PolicyError extends Error {
  constructor(message) {
    super(message);
    this.name = 'PolicyError';
  }
}

/**
 * Turn a model-supplied path into an absolute path and enforce the file scope.
 * Relative paths are resolved against the file root.
 */
export function resolvePath(rawPath, { mustExist = false } = {}) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) {
    throw new PolicyError('A non-empty "path" is required.');
  }
  const root = fileRoot();
  const abs = path.resolve(root, rawPath.trim());

  if (fileAccessMode() === 'restricted') {
    const check = realish(abs);
    if (!isWithin(root, check)) {
      throw new PolicyError(
        `Access denied: "${abs}" is outside this chat's folder (${root}). ` +
          'Ask the user to switch file access to "Full access" or to change the working folder.'
      );
    }
  }

  if (mustExist && !fs.existsSync(abs)) {
    throw new PolicyError(`Path does not exist: ${abs}`);
  }
  return abs;
}

/** Validate a requested working directory for a shell command. */
export function resolveCwd(rawCwd) {
  const fallback = shellCwd();
  if (!rawCwd || !String(rawCwd).trim()) {
    if (!fs.existsSync(fallback)) {
      throw new PolicyError(`Default working directory does not exist: ${fallback}`);
    }
    return fallback;
  }
  const abs = path.resolve(fallback, String(rawCwd).trim());
  if (shellAccessMode() === 'restricted') {
    const root = realish(fallback);
    if (!isWithin(root, realish(abs))) {
      throw new PolicyError(
        `Access denied: working directory "${abs}" is outside ${root}. ` +
          'Ask the user to switch shell access to "Full access" for this chat.'
      );
    }
  }
  if (!fs.existsSync(abs)) throw new PolicyError(`Working directory does not exist: ${abs}`);
  if (!fs.statSync(abs).isDirectory()) throw new PolicyError(`Not a directory: ${abs}`);
  return abs;
}

/**
 * Does this tool need the user to approve it before it runs?
 *
 * The chat's approval switch is the master control: 'auto' allows everything.
 * Within 'ask' mode each server decides via its `approval` policy:
 *   'always' -> always prompt
 *   'never'  -> never prompt
 *   'auto'   -> built-in servers guard anything not annotated read-only;
 *               user-added servers are used exactly as the user configured
 *               them, so adding one does not start interrupting every call.
 */
export function toolNeedsApproval(tool) {
  if (!tool) return true;
  if (approvalMode() === 'auto') return false;
  const policy = tool.approval || 'auto';
  if (policy === 'never') return false;
  if (policy === 'always') return true;
  if (!tool.builtin) return false;
  return tool.annotations?.readOnlyHint !== true;
}

function formatLorasExtra(loras) {
  if (!Array.isArray(loras) || !loras.length) return '';
  const names = loras.map((l) => {
    const p = typeof l === 'string' ? l : String(l?.name || l?.path || '');
    const scale = typeof l === 'object' && l !== null && l.scale !== undefined ? ` @${l.scale}` : '';
    const base = p.split(/[\\/]/).pop().replace(/\.(safetensors|ckpt|pt|bin|gguf)$/i, '');
    return `${base}${scale}`;
  });
  return `${names.length} LoRA(s): ${names.join(', ')}`;
}

/** One-line param summary for the qwen_image approval prompt (size/guidance/strength/loras). */
function imageCallExtra(a) {
  const parts = [];
  const size = (a.size || a.ratio || '').toString().trim();
  if (size) parts.push(`size ${size}`);
  const g = a.guidance_scale ?? a.guidance;
  if (g !== undefined && g !== null) parts.push(`guidance ${g}`);
  if (a.strength !== undefined && a.strength !== null && Number(a.strength) !== 1) parts.push(`strength ${a.strength}`);
  if (a.enable_teacache === true) parts.push('TeaCache ON');
  else if (a.enable_teacache === false) parts.push('TeaCache OFF');
  const loras = formatLorasExtra(a.loras);
  if (loras) parts.push(loras);
  return parts.join(' · ');
}

/** One-line param summary for the ming_image approval prompt (size/steps/guidance/strength/background). */
function mingImageCallExtra(a) {
  const parts = [];
  const size = (a.size || a.ratio || '').toString().trim();
  if (size) parts.push(`size ${size}`);
  if (a.steps !== undefined && a.steps !== null) parts.push(`${a.steps} steps`);
  if (a.guidance_scale !== undefined && a.guidance_scale !== null) parts.push(`guidance ${a.guidance_scale}`);
  if (a.strength !== undefined && a.strength !== null && Number(a.strength) !== 1) parts.push(`strength ${a.strength}`);
  if (a.background && a.background !== 'auto') parts.push(`bg ${a.background}`);
  const loras = formatLorasExtra(a.loras);
  if (loras) parts.push(loras);
  return parts.join(' · ');
}

/** One-line param summary for minimax_video approval prompts. */
function videoCallExtra(a) {
  const parts = [];
  const size = (a.size || '').toString().trim();
  if (size) parts.push(`size ${size}`);
  if (a.seconds !== undefined && a.seconds !== null) parts.push(`${a.seconds}s`);
  const cfg = a.cfg_scale ?? a.cfg;
  if (cfg !== undefined && cfg !== null) parts.push(`CFG ${cfg}`);
  if (a.preset) parts.push(`preset ${a.preset}`);
  if (a.first_frame) parts.push('first_frame');
  else if (a.first_frame_from_last_video || a.use_prev_last_frame) parts.push('first_frame_from_last_video');
  if (a.last_frame) parts.push('last_frame');
  else if (a.last_frame_from_last_video) parts.push('last_frame_from_last_video');
  if (a.pose_continuation_image || a.pose_image || a.pose_continuation) parts.push('pose_continuation');
  if (Array.isArray(a.reference_images) && a.reference_images.length) {
    parts.push(`${a.reference_images.length} ref image(s)`);
  }
  const loras = formatLorasExtra(a.loras);
  if (loras) parts.push(loras);
  return parts.join(' · ');
}

/** Human-readable summary shown in the approval prompt. */
export function describeCall(qualifiedName, args) {
  const a = args || {};
  const str = (v) => (typeof v === 'string' ? v : v == null ? '' : JSON.stringify(v));
  const windowRef = str(a.title) || (a.handle ? `handle ${a.handle}` : 'the focused window');
  switch (qualifiedName) {
    case 'shell__run_command':
      return { kind: 'command', title: 'Run a shell command', detail: str(a.command), extra: a.cwd ? 'in ' + a.cwd : '' };
    case 'shell__start_command':
      return { kind: 'command', title: 'Start a background command', detail: str(a.command), extra: a.cwd ? 'in ' + a.cwd : '' };
    case 'shell__kill_process':
      return { kind: 'command', title: 'Kill a background process', detail: str(a.job_id ?? a.id) };
    case 'python__run_python': {
      const envTag = pythonEnvMode() === 'global' ? 'Global Python' : 'Chat .venv';
      return {
        kind: 'command',
        title: `Run Python code (${envTag})`,
        detail: str(a.code).slice(0, 4000),
        extra: a.cwd ? `in ${a.cwd}` : ''
      };
    }
    case 'python__run_python_file': {
      const envTag = pythonEnvMode() === 'global' ? 'Global Python' : 'Chat .venv';
      return {
        kind: 'command',
        title: `Run Python file (${envTag})`,
        detail: str(a.path),
        extra: [Array.isArray(a.args) && a.args.length ? `args: ${a.args.join(' ')}` : '', a.cwd ? `in ${a.cwd}` : ''].filter(Boolean).join(' · ')
      };
    }
    case 'python__install_packages': {
      const envTag = pythonEnvMode() === 'global' ? 'Global Python' : 'Chat .venv';
      const detail = [
        Array.isArray(a.packages) ? a.packages.join(', ') : '',
        a.requirements ? `-r ${str(a.requirements)}` : ''
      ].filter(Boolean).join(' ');
      return {
        kind: 'command',
        title: `Install Python packages (${envTag})`,
        detail,
        extra: a.upgrade ? '--upgrade' : ''
      };
    }
    case 'python__uninstall_packages': {
      const envTag = pythonEnvMode() === 'global' ? 'Global Python' : 'Chat .venv';
      return {
        kind: 'command',
        title: `Uninstall Python packages (${envTag})`,
        detail: Array.isArray(a.packages) ? a.packages.join(', ') : ''
      };
    }
    case 'python__create_venv':
      return {
        kind: 'command',
        title: 'Create per-chat Python .venv',
        detail: Array.isArray(a.packages) && a.packages.length ? `packages: ${a.packages.join(', ')}` : path.join(fileRoot(), '.venv'),
        extra: a.system_site_packages ? '--system-site-packages' : ''
      };
    case 'python__reset_venv':
      return {
        kind: 'command',
        title: 'Reset per-chat Python .venv',
        detail: path.join(fileRoot(), '.venv'),
        extra: a.system_site_packages ? '--system-site-packages' : ''
      };
    case 'files__write_file':
      return {
        kind: 'file',
        title: a.append ? 'Append to a file' : 'Write a file',
        detail: str(a.path),
        body: str(a.content).slice(0, 4000)
      };
    case 'files__edit_file': {
      const edits = Array.isArray(a.edits) && a.edits.length
        ? a.edits
        : [{ target: a.target, replacement: a.replacement }];
      const body = edits.slice(0, 6).map((e, i) => {
        const header = edits.length > 1 ? `--- Edit ${i + 1} ---\n` : '';
        return `${header}- ${str(e?.target).slice(0, 600)}\n+ ${str(e?.replacement).slice(0, 600)}`;
      }).join('\n\n') + (edits.length > 6 ? `\n\n… (+${edits.length - 6} more edit(s))` : '');
      return {
        kind: 'file',
        title: edits.length > 1 ? `Edit a file (${edits.length} changes)` : 'Edit a file',
        detail: str(a.path),
        body: body.slice(0, 4000)
      };
    }
    case 'files__delete_path':
      return { kind: 'file', title: 'Delete from disk', detail: str(a.path) };
    case 'files__move_path':
      return { kind: 'file', title: 'Move / rename', detail: `${str(a.from)}  ->  ${str(a.to)}` };
    case 'files__copy_path':
      return { kind: 'file', title: 'Copy', detail: `${str(a.from)}  ->  ${str(a.to)}` };
    case 'files__create_directory':
      return { kind: 'file', title: 'Create a folder', detail: str(a.path) };
    case 'files__zip':
      return {
        kind: 'file',
        title: 'Create a zip archive',
        detail: str(a.path),
        extra: Array.isArray(a.sources) ? a.sources.join(', ') : str(a.sources)
      };
    case 'files__unzip':
      return { kind: 'file', title: 'Extract a zip archive', detail: str(a.path), extra: a.to ? `to ${a.to}` : '' };
    case 'files__share_workspace':
      return { kind: 'file', title: 'Share the workspace as a zip', detail: str(a.path) || 'workspace.zip' };
    case 'windows__launch_app':
      return { kind: 'app', title: 'Launch an app', detail: str(a.target), extra: str(a.arguments) };
    case 'windows__focus_window':
      return { kind: 'app', title: 'Bring a window to the front', detail: windowRef };
    case 'windows__window_action':
      return { kind: 'app', title: `${str(a.action) || 'Change'} a window`, detail: windowRef };
    case 'windows__send_keys':
      return { kind: 'input', title: 'Send keystrokes', detail: str(a.keys).slice(0, 200), extra: windowRef };
    case 'windows__type_text':
      return { kind: 'input', title: 'Type into a window', detail: str(a.text).slice(0, 400), extra: windowRef };
    case 'windows__mouse_click':
      return { kind: 'input', title: 'Click the mouse', detail: `${str(a.button) || 'left'} click at ${str(a.x)},${str(a.y)}` };
    case 'windows__clipboard_set':
      return { kind: 'input', title: 'Replace the clipboard', detail: str(a.text).slice(0, 400) };
    case 'chrome__open':
    case 'edge__open':
      return { kind: 'browser', title: 'Start the browser', detail: str(a.url) || '(no page)' };
    case 'chrome__navigate':
    case 'edge__navigate':
      return { kind: 'browser', title: 'Open a page', detail: str(a.url) };
    case 'chrome__click':
    case 'edge__click':
      return { kind: 'browser', title: 'Click on the page', detail: str(a.selector) || str(a.text) };
    case 'chrome__fill':
    case 'edge__fill':
      return { kind: 'browser', title: 'Fill a form field', detail: str(a.selector), body: str(a.text).slice(0, 2000) };
    case 'chrome__evaluate_js':
    case 'edge__evaluate_js':
      return { kind: 'browser', title: 'Run JavaScript in the page', detail: str(a.expression).slice(0, 2000) };
    case 'chrome__press_key':
    case 'edge__press_key':
      return { kind: 'browser', title: 'Press a key in the page', detail: str(a.key) };
    case 'chrome__close_page':
    case 'edge__close_page':
      return { kind: 'browser', title: 'Close a tab', detail: str(a.page_id) || '(current tab)' };
    case 'chrome__upload_youtube_video': {
      const vis = str(a.visibility || 'private').toLowerCase() || 'private';
      const extraParts = [
        `visibility: ${vis}`,
        a.save_as_draft ? 'draft only' : '',
        'Chrome (C:\\AI\\ChromeProfile)'
      ].filter(Boolean);
      return {
        kind: 'browser',
        title: `Upload video to YouTube (${vis})`,
        detail: str(a.title) || str(a.path),
        extra: extraParts.join(' · '),
        body: a.path ? `File: ${str(a.path)}${a.description ? `\n\n${str(a.description).slice(0, 1000)}` : ''}` : ''
      };
    }
    case 'chrome__ask_gemini': {
      const files = Array.isArray(a.files) ? a.files : (a.files ? [a.files] : []);
      const modelLabel = str(a.model).trim() || 'top model';
      const extraParts = [
        modelLabel,
        files.length ? `${files.length} file(s)` : '',
        'Chrome (C:\\AI\\ChromeProfile)'
      ].filter(Boolean);
      return {
        kind: 'browser',
        title: 'Ask Gemini in Chrome',
        detail: str(a.prompt).slice(0, 400),
        extra: extraParts.join(' · ')
      };
    }
    case 'qwen_image__list_loras':
      return { kind: 'file', title: 'List Qwen-Image-2.1 LoRAs', detail: '' };
    case 'qwen_image__generate_image':
      return { kind: 'file', title: 'Generate an image (Qwen-Image-2.1)', detail: str(a.prompt).slice(0, 300), extra: imageCallExtra(a) };
    case 'qwen_image__edit_image': {
      const parts = [imageCallExtra(a)];
      if (Array.isArray(a.images)) parts.push(`${a.images.length} input image(s)`);
      else parts.push('image attached to this chat');
      const extra = parts.filter(Boolean).join(' · ');
      return {
        kind: 'file',
        title: 'Edit an image (Qwen-Image-2.1)',
        detail: str(a.prompt).slice(0, 300),
        extra
      };
    }
    case 'qwen_image__scale_image':
      return {
        kind: 'file',
        title: 'Scale an image',
        detail: str(a.image),
        extra: a.width || a.height ? `${a.width || '?'}x${a.height || '?'}` : (a.max_side ? `max ${a.max_side}px` : `${a.scale ?? 0.5}x`)
      };
    case 'qwen_image__crop_image':
      return {
        kind: 'file',
        title: 'Crop an image',
        detail: str(a.image),
        extra: ''
      };
    case 'qwen_image__detect_faces':
      return {
        kind: 'file',
        title: 'Detect faces in image',
        detail: str(a.image),
        extra: ''
      };
    case 'qwen_image__generate_images_batch': {
      const count = Array.isArray(a.items) ? a.items.length : 0;
      const tc = a.enable_teacache === true ? 'TeaCache ON' : (a.enable_teacache === false ? 'TeaCache OFF' : '');
      return {
        kind: 'file',
        title: `Generate batch of ${count} image${count === 1 ? '' : 's'} (Qwen-Image-2.1)`,
        detail: count ? str(a.items[0]?.prompt).slice(0, 220) : '',
        extra: [count ? `${count} item(s) in one GPU session` : '', tc].filter(Boolean).join(' · ')
      };
    }
    case 'ming_image__list_loras':
      return { kind: 'file', title: 'List Ming-Image-0.2-Design LoRAs', detail: '' };
    case 'ming_image__load_lora':
      return {
        kind: 'file',
        title: 'Validate & load Ming-Image-0.2-Design LoRA',
        detail: str(a.lora || a.name || a.path),
        extra: a.scale !== undefined && a.scale !== null ? `scale ${a.scale}` : ''
      };
    case 'ming_image__generate_image':
      return {
        kind: 'file',
        title: 'Generate an image (Ming-Image-0.2-Design)',
        detail: str(a.prompt).slice(0, 300),
        extra: mingImageCallExtra(a)
      };
    case 'ming_image__generate_images_batch': {
      const count = Array.isArray(a.items) ? a.items.length : 0;
      return {
        kind: 'file',
        title: `Generate batch of ${count} image${count === 1 ? '' : 's'} (Ming-Image-0.2-Design)`,
        detail: count ? str(a.items[0]?.prompt).slice(0, 220) : '',
        extra: count ? `${count} item(s) in one GPU session` : ''
      };
    }
    case 'minimax_video__list_loras':
      return { kind: 'file', title: 'List MiniMax H3 video LoRAs', detail: '' };
    case 'minimax_video__generate_video':
      return {
        kind: 'file',
        title: 'Generate a video (MiniMax H3 Ref2VA)',
        detail: str(a.prompt).slice(0, 300),
        extra: videoCallExtra(a)
      };
    case 'minimax_video__edit_video': {
      const extra = [a.video ? `source ${a.video}` : '', videoCallExtra(a)].filter(Boolean).join(' · ');
      return {
        kind: 'file',
        title: 'Edit a video (MiniMax H3 Ref2VA)',
        detail: str(a.prompt).slice(0, 300),
        extra
      };
    }
    case 'minimax_video__upscale_video': {
      const parts = [];
      if (a.model) parts.push(`SeedVR2 ${a.model}`);
      if (a.scale) parts.push(`${a.scale}x`);
      if (a.target_height) parts.push(`${a.target_height}p`);
      return {
        kind: 'file',
        title: 'Upscale a video (SeedVR2)',
        detail: str(a.video),
        extra: parts.join(' · ')
      };
    }
    case 'minimax_video__get_first_frame':
      return {
        kind: 'file',
        title: 'Extract first frame from video',
        detail: str(a.video) || '(latest generated/added video in chat folder)',
        extra: str(a.path) ? `-> ${str(a.path)}` : ''
      };
    case 'minimax_video__get_last_frame':
      return {
        kind: 'file',
        title: 'Extract last frame from video',
        detail: str(a.video) || '(latest generated/added video in chat folder)',
        extra: str(a.path) ? `-> ${str(a.path)}` : ''
      };
    case 'minimax_video__add_to_video_batch':
      return {
        kind: 'file',
        title: 'Add 1 clip to video batch queue',
        detail: str(a.prompt).slice(0, 260),
        extra: [a.id ? `[${a.id}]` : '', videoCallExtra(a)].filter(Boolean).join(' · ')
      };
    case 'minimax_video__insert_to_video_batch':
      return {
        kind: 'file',
        title: `Insert 1 clip into video batch at #${a.index ?? '?'}`,
        detail: str(a.prompt).slice(0, 260),
        extra: [a.id ? `[${a.id}]` : '', videoCallExtra(a)].filter(Boolean).join(' · ')
      };
    case 'minimax_video__add_long_video_to_batch':
      return {
        kind: 'file',
        title: a.index != null ? `Insert long video into video batch at #${a.index}` : 'Add long video to video batch queue',
        detail: str(a.path || a.id || 'Snapshot current long-video plan into video batch'),
        extra: [
          a.id ? `[${a.id}]` : '',
          a.first_frame_from_last_video ? 'first_frame_from_last_video' : (a.first_frame != null && str(a.first_frame).trim() ? `first:${a.first_frame}` : ''),
          a.clear_plan ? 'clear plan after queuing' : ''
        ].filter(Boolean).join(' · ')
      };
    case 'minimax_video__view_video_batch':
      return {
        kind: 'file',
        title: 'View video batch queue',
        detail: 'List queued/completed video batch items for this chat'
      };
    case 'minimax_video__remove_from_video_batch':
      return {
        kind: 'file',
        title: a.all ? 'Clear video batch queue' : (a.completed_only ? 'Remove completed video batch items' : `Remove video batch item #${a.index ?? '?'}`),
        detail: a.all ? 'Remove all queued items for this chat' : (a.completed_only ? 'Remove completed items only' : `Serial index #${a.index ?? '?'}`)
      };
    case 'minimax_video__process_video_batch': {
      const upscaling = a.upscale === true || a.upscale_before_merge === true;
      return {
        kind: 'file',
        title: 'Process video batch queue (MiniMax H3)',
        detail: a.merged_path ? `-> ${a.merged_path}` : 'Generate queued clips for this chat',
        extra: [
          upscaling ? `SeedVR2 ${a.upscale_scale || 2}x upscale` : '',
          a.merge === false ? 'no merge' : 'merged MP4',
          a.intermediate_codec && a.intermediate_codec !== 'none' ? `intermediate: ${a.intermediate_codec}` : ''
        ].filter(Boolean).join(' · ')
      };
    }
    case 'minimax_video__merge_videos': {
      const vids = Array.isArray(a.videos) ? a.videos : (Array.isArray(a.paths) ? a.paths : []);
      const outPath = str(a.path).trim();
      const upscaling = a.upscale === true || a.upscale_before_merge === true;
      return {
        kind: 'file',
        title: `Merge ${vids.length || '?'} video${vids.length === 1 ? '' : 's'} into MP4`,
        detail: vids.slice(0, 6).join(', ') + (vids.length > 6 ? `, +${vids.length - 6} more` : ''),
        extra: [
          upscaling ? `SeedVR2 ${a.upscale_scale || 2}x upscale before merge` : '',
          outPath ? `-> ${outPath}` : '-> ai_videos/merged-video-<timestamp>.mp4'
        ].filter(Boolean).join(' · ')
      };
    }
    case 'minimax_video__init_long_video': {
      const parts = [];
      if (a.size) parts.push(`size ${a.size}`);
      parts.push(a.audio_continuation === false ? 'audio_continuation OFF' : `audio_continuation ON (${a.overlap_frames ?? 17}f)`);
      if (a.ace_music?.enabled || a.ace_music === true) parts.push('ACE-Music V1 ON');
      if (a.driving_audio) parts.push('driving_audio');
      if (Array.isArray(a.reference_images) && a.reference_images.length) parts.push(`${a.reference_images.length} ref image(s)`);
      if (Array.isArray(a.reference_audios) && a.reference_audios.length) parts.push(`${a.reference_audios.length} ref audio(s)`);
      return {
        kind: 'file',
        title: 'Initialize long video plan (MiniMax H3)',
        detail: str(a.title || 'Per-chat multi-segment long video (up to 10 min)'),
        extra: parts.join(' · ')
      };
    }
    case 'minimax_video__add_long_video_segment': {
      const parts = [];
      if (a.index != null) parts.push(`insert at #${a.index}`);
      if (a.seconds != null) parts.push(`${a.seconds}s`);
      if (a.cut_transition) parts.push('cut_transition');
      if (Array.isArray(a.reference_images) && a.reference_images.length) parts.push(`${a.reference_images.length} ref image(s)`);
      if (Array.isArray(a.reference_audios) && a.reference_audios.length) parts.push(`${a.reference_audios.length} ref audio(s)`);
      if (a.negative_prompt) parts.push('custom negative_prompt');
      return {
        kind: 'file',
        title: a.index != null ? `Insert long video segment at #${a.index}` : 'Add segment to long video',
        detail: str(a.prompt).slice(0, 260),
        extra: parts.join(' · ')
      };
    }
    case 'minimax_video__insert_long_video_segment': {
      const parts = [];
      if (a.seconds != null) parts.push(`${a.seconds}s`);
      if (a.cut_transition) parts.push('cut_transition');
      if (Array.isArray(a.reference_images) && a.reference_images.length) parts.push(`${a.reference_images.length} ref image(s)`);
      if (Array.isArray(a.reference_audios) && a.reference_audios.length) parts.push(`${a.reference_audios.length} ref audio(s)`);
      if (a.negative_prompt) parts.push('custom negative_prompt');
      return {
        kind: 'file',
        title: `Insert long video segment at #${a.index ?? '?'}`,
        detail: str(a.prompt).slice(0, 260),
        extra: parts.join(' · ')
      };
    }
    case 'minimax_video__remove_long_video_segment':
      return {
        kind: 'file',
        title: `Remove long video segment #${a.index ?? '?'}`,
        detail: `Remove segment #${a.index ?? '?'} and renumber remaining segments`
      };
    case 'minimax_video__clear_long_video':
      return {
        kind: 'file',
        title: a.segments_only ? 'Clear all long video segments' : 'Clear long video plan',
        detail: a.segments_only ? 'Remove all segments (keep shared settings)' : 'Clear entire long video plan and all segments'
      };
    case 'minimax_video__view_long_video':
      return {
        kind: 'file',
        title: a.index != null ? `View long video segment #${a.index}` : 'View long video plan',
        detail: 'Inspect shared settings, segments, prompts, and references'
      };
    case 'minimax_video__edit_long_video':
      return {
        kind: 'file',
        title: a.index != null ? `Edit long video segment #${a.index}` : 'Edit long video shared settings',
        detail: a.prompt ? str(a.prompt).slice(0, 260) : (a.move_to != null ? `Move segment #${a.index} -> #${a.move_to}` : 'Update long video plan'),
        extra: [a.seconds != null ? `${a.seconds}s` : '', a.ace_music?.enabled ? 'ACE-Music V1 ON' : ''].filter(Boolean).join(' · ')
      };
    case 'minimax_video__delete_long_video':
      return {
        kind: 'file',
        title: a.all ? 'Delete long video plan' : (a.segments_only ? 'Clear all long video segments' : `Delete long video segment #${a.index ?? '?'}`),
        detail: a.all ? 'Delete entire long video plan and segments' : (a.segments_only ? 'Remove all segments (keep shared settings)' : `Segment #${a.index ?? '?'}`)
      };
    case 'minimax_video__process_long_video':
      return {
        kind: 'file',
        title: 'Process long video (MiniMax H3 /v1/long-videos)',
        detail: str(a.path) || 'ai_videos/long-video-<timestamp>.mp4',
        extra: 'Batched prompt encoding + resident DiT session'
      };
    case 'qwen3_tts__list_voices':
      return { kind: 'file', title: 'List Qwen3-TTS voices and variants', detail: '' };
    case 'qwen3_tts__speak': {
      const parts = [a.speaker || a.voice || 'Ryan', a.language || 'auto'];
      if (a.instruct || a.instructions) parts.push(str(a.instruct || a.instructions).slice(0, 80));
      return {
        kind: 'file',
        title: 'Synthesize speech (Qwen3-TTS CustomVoice)',
        detail: str(a.text).slice(0, 300),
        extra: parts.filter(Boolean).join(' · ')
      };
    }
    case 'qwen3_tts__design_voice':
      return {
        kind: 'file',
        title: 'Design voice & speak (Qwen3-TTS VoiceDesign)',
        detail: str(a.text).slice(0, 300),
        extra: str(a.voice_description || a.instruct).slice(0, 120)
      };
    case 'qwen3_tts__clone_voice':
      return {
        kind: 'file',
        title: 'Clone voice & speak (Qwen3-TTS Base)',
        detail: str(a.text).slice(0, 300),
        extra: str(a.reference_audio || a.voice)
      };
    case 'qwen3_tts__speak_batch': {
      const count = Array.isArray(a.items) ? a.items.length : 0;
      return {
        kind: 'file',
        title: `Synthesize batch of ${count} speech clip${count === 1 ? '' : 's'} (Qwen3-TTS)`,
        detail: count ? str(a.items[0]?.text).slice(0, 220) : '',
        extra: count ? `${count} clip(s)` : ''
      };
    }
    case 'maya2_tts__list_voices':
      return { kind: 'file', title: 'List Maya2-Native voices and languages', detail: '' };
    case 'maya2_tts__speak': {
      const parts = [a.voice || a.speaker || 'Ahana', a.language || 'en'];
      return {
        kind: 'file',
        title: 'Synthesize speech (Maya2-Native TTS)',
        detail: str(a.text).slice(0, 300),
        extra: parts.filter(Boolean).join(' · ')
      };
    }
    case 'maya2_tts__clone_voice':
      return {
        kind: 'file',
        title: 'Clone voice & speak (Maya2-Native TTS)',
        detail: str(a.text).slice(0, 300),
        extra: [str(a.reference_audio), a.language || 'en'].filter(Boolean).join(' · ')
      };
    case 'maya2_tts__speak_batch': {
      const count = Array.isArray(a.items) ? a.items.length : 0;
      return {
        kind: 'file',
        title: `Synthesize batch of ${count} speech clip${count === 1 ? '' : 's'} (Maya2-Native)`,
        detail: count ? str(a.items[0]?.text).slice(0, 220) : '',
        extra: count ? `${count} clip(s)` : ''
      };
    }
    case 'acemusic__get_status':
      return { kind: 'file', title: 'Check ACE-Music V1 status', detail: '' };
    case 'acemusic__generate_music': {
      const parts = [];
      if (a.instrumental === true || !str(a.lyrics).trim()) parts.push('instrumental');
      else parts.push('with lyrics');
      if (a.duration ?? a.duration_seconds) parts.push(`${a.duration ?? a.duration_seconds}s`);
      if (a.bpm) parts.push(`${a.bpm} BPM`);
      if (a.language && a.language !== 'auto') parts.push(a.language);
      return {
        kind: 'file',
        title: 'Generate music (ACE-Music V1)',
        detail: str(a.prompt || a.style || a.instructions || a.lyrics).slice(0, 300),
        extra: parts.join(' · ')
      };
    }
    case 'acemusic__generate_music_batch': {
      const count = Array.isArray(a.items) ? a.items.length : 0;
      return {
        kind: 'file',
        title: `Generate batch of ${count} music track${count === 1 ? '' : 's'} (ACE-Music V1)`,
        detail: count ? str(a.items[0]?.prompt || a.items[0]?.style || a.items[0]?.lyrics).slice(0, 220) : '',
        extra: count ? `${count} track(s)` : ''
      };
    }
    case 'qwen3_asr__transcribe_audio':
      return {
        kind: 'file',
        title: 'Transcribe audio (Qwen3-ASR)',
        detail: str(a.path),
        extra: [a.language || 'auto', a.npu ? 'NPU' : ''].filter(Boolean).join(' · ')
      };
    case 'qwen3_asr__transcribe_batch': {
      const count = Array.isArray(a.items) ? a.items.length : (Array.isArray(a.paths) ? a.paths.length : 0);
      return {
        kind: 'file',
        title: `Transcribe batch of ${count} audio file${count === 1 ? '' : 's'} (Qwen3-ASR)`,
        detail: count ? str(a.items?.[0]?.path || a.paths?.[0]).slice(0, 220) : '',
        extra: [a.language || 'auto', a.npu ? 'NPU' : ''].filter(Boolean).join(' · ')
      };
    }
    case 'memory__clear_memories': {
      const st = str(a.store || 'all');
      const scope = st === 'manual' ? 'all Manual memories' : st === 'auto' ? 'all Auto memories' : 'ALL Manual & Auto memories';
      return { kind: 'tool', title: `Clear ${scope}`, detail: `Erase ${scope} stored for your account.` };
    }
    case 'memory__save_memory':
      return { kind: 'tool', title: `Save ${str(a.store || 'manual')} memory`, detail: str(a.content).slice(0, 300) };
    case 'memory__remember_visual':
      return { kind: 'tool', title: `Remember ${str(a.kind || 'image')} (${str(a.store || 'manual')})`, detail: str(a.name || a.description).slice(0, 300) };
    case 'memory__find_visual_memories':
      return { kind: 'tool', title: 'Find visual memories', detail: str(a.query || a.kind || 'all') };
    case 'memory__use_visual_memory':
      return { kind: 'tool', title: 'Load visual memory into workspace', detail: a.id != null ? `#${a.id}` : str(a.query) };
    case 'memory__forget_memory':
      return { kind: 'tool', title: `Forget memory (${str(a.store || 'all')})`, detail: a.id != null ? `#${a.id}` : str(a.query) };
    case 'video_agent__init_project':
      return {
        kind: 'file',
        title: 'Initialize video production project',
        detail: str(a.title || 'Untitled Video Project'),
        extra: [a.variant || 'original', `${a.steps ?? 30} steps`, `CFG ${a.cfg_scale ?? a.cfg ?? 1}`, a.video_size || '384x704', `${a.shot_seconds ?? 8}s`].join(' · ')
      };
    case 'video_agent__get_project_state':
      return { kind: 'file', title: 'Read video project state', detail: 'studio/project.json' };
    case 'video_agent__create_character_sheet': {
      const sheetCount = Array.isArray(a.sheets) && a.sheets.length ? a.sheets.length : 1;
      const fileLabel = a.filename ? `file: ${str(a.filename)}` : '';
      const raceLabel = a.race ? `race: ${str(a.race)}` : '';
      return {
        kind: 'file',
        title: `Generate character sheet(s): ${str(a.name || a.character_id || 'Character')}`,
        detail: str(a.description).slice(0, 260),
        extra: [`${sheetCount} sheet image(s) (each 1 close-up + 3 full body)`, raceLabel, fileLabel, a.size || '1280x960'].filter(Boolean).join(' · ')
      };
    }
    case 'video_agent__create_object_sheet':
      return {
        kind: 'file',
        title: `Generate object sheet: ${str(a.name || a.object_id || 'Object')}`,
        detail: str(a.description).slice(0, 260),
        extra: `1 sheet image (1 close-up + 2 side views) · ${a.size || '1280x960'}`
      };
    case 'video_agent__create_location_sheet': {
      const condCount = Array.isArray(a.conditions) && a.conditions.length ? a.conditions.length : 4;
      const sheetCount = Math.max(1, Math.ceil(condCount / 4));
      return {
        kind: 'file',
        title: `Generate 4-quadrant location sheet(s): ${str(a.name || a.location_id || 'Location')}`,
        detail: str(a.description).slice(0, 260),
        extra: `${a.environment_type || 'both'} · ${sheetCount} 4-quadrant sheet(s) · ${a.size || '1280x960'}`
      };
    }
    case 'video_agent__create_audio_asset':
      return {
        kind: 'file',
        title: `Create/register audio asset (${str(a.kind || 'audio')})`,
        detail: str(a.text || a.description || a.reference_audio || a.sound_preset).slice(0, 260),
        extra: [a.character_id, a.reference_audio ? 'with reference audio' : ''].filter(Boolean).join(' · ')
      };
    case 'video_agent__plan_shots': {
      const count = Array.isArray(a.shots) ? a.shots.length : 0;
      return {
        kind: 'file',
        title: `Plan ${count} video shot(s)`,
        detail: 'Validate 5 words/sec dialogue pacing & compile MiniMax H3 prompts',
        extra: count ? `${count} shot(s)` : ''
      };
    }
    case 'video_agent__generate_shots':
      return {
        kind: 'file',
        title: 'Generate planned video shots (MiniMax H3)',
        detail: Array.isArray(a.shot_ids) && a.shot_ids.length ? `Shots: ${a.shot_ids.join(', ')}` : 'Generate all pending planned shots',
        extra: a.upscale ? `SeedVR2 ${a.upscale_scale || 2}x upscale` : ''
      };
    case 'video_agent__assemble_final_video':
      return {
        kind: 'file',
        title: 'Assemble final video MP4',
        detail: str(a.path) || 'studio/final/<project>-final.mp4',
        extra: [a.bgm_asset_id || a.bgm_path ? 'with BGM mix' : '', a.reencode ? 'reencode' : ''].filter(Boolean).join(' · ')
      };
    case 'video_agent__init_long_video': {
      const parts = [];
      if (a.size) parts.push(`size ${a.size}`);
      parts.push(a.audio_continuation === false ? 'audio_continuation OFF' : `audio_continuation ON (${a.overlap_frames ?? 17}f)`);
      if (a.ace_music?.enabled || a.ace_music === true) parts.push('ACE-Music V1 ON');
      if (a.driving_audio || a.driving_audio_asset_id) parts.push('driving_audio');
      return {
        kind: 'file',
        title: 'Initialize Video Agent long video plan',
        detail: str(a.title || 'studio/project.json long video (up to 10 min)'),
        extra: parts.join(' · ')
      };
    }
    case 'video_agent__add_long_video_segment':
      return {
        kind: 'file',
        title: a.index != null ? `Insert Video Agent long video segment at #${a.index}` : 'Add segment to Video Agent long video',
        detail: str(a.title || a.action_description || a.prompt).slice(0, 260),
        extra: [a.seconds != null ? `${a.seconds}s` : '', a.cut_transition ? 'cut_transition' : ''].filter(Boolean).join(' · ')
      };
    case 'video_agent__insert_long_video_segment':
      return {
        kind: 'file',
        title: `Insert Video Agent long video segment at #${a.index ?? '?'}`,
        detail: str(a.title || a.action_description || a.prompt).slice(0, 260),
        extra: [a.seconds != null ? `${a.seconds}s` : '', a.cut_transition ? 'cut_transition' : ''].filter(Boolean).join(' · ')
      };
    case 'video_agent__remove_long_video_segment':
      return {
        kind: 'file',
        title: `Remove Video Agent long video segment #${a.index ?? '?'}`,
        detail: 'studio/project.json long_video'
      };
    case 'video_agent__clear_long_video':
      return {
        kind: 'file',
        title: a.segments_only ? 'Clear Video Agent long video segments' : 'Clear Video Agent long video plan',
        detail: 'studio/project.json long_video'
      };
    case 'video_agent__add_long_video_to_batch':
      return {
        kind: 'file',
        title: a.index != null ? `Insert Video Agent long video into video batch at #${a.index}` : 'Add Video Agent long video to video batch',
        detail: str(a.path || a.id || 'Queue studio/project.json long_video in video batch'),
        extra: [a.id ? `[${a.id}]` : '', a.clear_plan ? 'clear plan after queuing' : ''].filter(Boolean).join(' · ')
      };
    case 'video_agent__view_long_video':
      return {
        kind: 'file',
        title: a.index != null ? `View Video Agent long video segment #${a.index}` : 'View Video Agent long video plan',
        detail: 'studio/project.json long_video'
      };
    case 'video_agent__edit_long_video':
      return {
        kind: 'file',
        title: a.index != null ? `Edit Video Agent long video segment #${a.index}` : 'Edit Video Agent long video shared settings',
        detail: str(a.title || a.action_description || a.prompt || 'Update project long_video').slice(0, 260)
      };
    case 'video_agent__delete_long_video':
      return {
        kind: 'file',
        title: a.all ? 'Delete Video Agent long video plan' : (a.segments_only ? 'Clear Video Agent long video segments' : `Delete Video Agent long video segment #${a.index ?? '?'}`),
        detail: 'studio/project.json long_video'
      };
    case 'video_agent__process_long_video':
      return {
        kind: 'file',
        title: 'Process Video Agent long video (MiniMax H3)',
        detail: str(a.path) || 'studio/final/<project>-long.mp4',
        extra: a.upscale ? `SeedVR2 ${a.upscale_scale || 2}x upscale` : 'Dedicated /v1/long-videos pipeline'
      };
    default:
      return { kind: 'tool', title: `Run ${qualifiedName}`, detail: JSON.stringify(a, null, 2).slice(0, 2000) };
  }
}

/**
 * Effective policy for one conversation (or the defaults when no chat is
 * given). Used by the API so the UI can show what a chat will really do.
 */
export function policySnapshot(conversation) {
  return runWithPolicy(conversation, () => ({
    approval_mode: approvalMode(),
    file_access: fileAccessMode(),
    shell_access: shellAccessMode(),
    workdir: fileRoot(),
    files_enabled: filesEnabled(),
    shell_enabled: shellEnabled(),
    python_enabled: pythonEnabled(),
    python_env_mode: pythonEnvMode(),
    shell_timeout_seconds: Math.round(shellTimeoutMs() / 1000),
    default_workdir: aitempRoot()
  }));
}
