// Unsent draft text per conversation so typing in Chat A never bleeds into Chat B.
const chatDrafts = new Map();
/* RiSriGPT — frontend */
'use strict';

const $ = (sel, root = document) => root.querySelector(sel);
const el = (tag, attrs = {}, ...kids) => {
  const n = document.createElement(tag);
  // Buttons created in script default to type="submit", which would submit the
  // surrounding <form> when a list lives inside a dialog form.
  if (tag === 'button') n.type = 'button';
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') n.className = v;
    else if (k === 'html') n.innerHTML = v;
    else if (k.startsWith('on') && typeof v === 'function') n.addEventListener(k.slice(2), v);
    else if (v !== null && v !== undefined) n.setAttribute(k, v);
  }
  for (const kid of kids.flat()) if (kid != null) n.append(kid.nodeType ? kid : document.createTextNode(kid));
  return n;
};

const MAX_UPLOAD_BYTES = 100 * 1024 * 1024;

const state = {
  conversations: [],
  prompts: [],
  models: [],
  settings: {},
  mcp: [],
  currentId: null,
  messages: [],
  pagination: null,
  loadingConv: false,
  fileChanges: [],
  streaming: false,
  abort: null,
  attachments: [],
  pendingNewPrompt: false,
  search: '',
  // Auth state: current signed-in user, whether the first account is needed,
  // and whether the admin has opened self-service registration.
  currentUser: null,
  needsSetup: false,
  openRegistration: false,
  messageQueue: [],
  backgroundTasks: []
};

let openConvAbort = null;
let renderIndex = null;

function lastConvStorageKey() {
  return `risrigpt_last_conv_id:${state.currentUser?.id ?? 'local'}`;
}

function saveActiveConvId(id) {
  try {
    const key = lastConvStorageKey();
    if (id) localStorage.setItem(key, String(id));
    else localStorage.removeItem(key);
  } catch { /* storage disabled */ }
  try {
    const wantHash = id ? `#chat=${id}` : '';
    if (window.location.hash !== wantHash) {
      history.replaceState(history.state, '', wantHash || (window.location.pathname + window.location.search));
    }
  } catch { /* ignore */ }
}

function readSavedConvId() {
  const m = /^#chat=(\d+)$/.exec(window.location.hash || '');
  if (m) return Number(m[1]);
  try {
    const raw = localStorage.getItem(lastConvStorageKey());
    const n = Number(raw);
    if (Number.isInteger(n) && n > 0) return n;
  } catch { /* ignore */ }
  return null;
}

function highlightActiveConv(id) {
  const list = $('#conv-list');
  if (!list) return;
  for (const row of list.querySelectorAll('.conv-item')) {
    const rowId = Number(row.dataset.convId);
    row.classList.toggle('active', rowId === id);
  }
}

// Interval id for the running-generations poll (started once after login).
let authPollTimer = null;

/* ───────────────────────── API helpers ───────────────────────── */
async function api(path, opts = {}) {
  const headers = {
    'Content-Type': 'application/json',
    ...(opts.headers || {})
  };
  const res = await fetch(`/api${path}`, {
    ...opts,
    headers,
    body: opts.body != null ? JSON.stringify(opts.body) : undefined
  });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { raw: text };
  }
  if (!res.ok) {
    // A 401 flagged as `auth` means the session expired / isn't signed in.
    if (res.status === 401 && data?.auth && !opts.__noAuthGate) showLogin();
    const err = new Error(data?.error || `${res.status} ${res.statusText}`);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

function toast(msg, isError = false) {
  const t = $('#toast');
  t.textContent = msg;
  t.className = `toast${isError ? ' error' : ''}`;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => t.classList.add('hidden'), isError ? 6000 : 2600);
}

// Copy text to the clipboard. navigator.clipboard only exists in secure
// contexts (https or localhost), so fall back to a hidden textarea +
// execCommand for LAN access like http://192.168.x.x:3000.
async function copyText(text) {
  const s = String(text || '');
  if (navigator.clipboard && window.isSecureContext) {
    try { await navigator.clipboard.writeText(s); return true; } catch { /* fall through */ }
  }
  const ta = document.createElement('textarea');
  ta.value = s;
  ta.setAttribute('readonly', '');
  ta.style.position = 'fixed';
  ta.style.top = '-1000px';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  ta.select();
  let ok = false;
  try { ok = document.execCommand('copy'); } catch { ok = false; }
  document.body.removeChild(ta);
  return ok;
}

/* ───────────────────────── Timestamps ───────────────────────── */

/** SQLite writes `datetime('now')` as UTC with no zone marker ("2026-10-28
 *  12:34:56"). Without the added "Z" the Date parser would treat it as local
 *  time and shift it by the UTC offset. */
function parseUtcStamp(value) {
  const raw = String(value || '').trim();
  if (!raw) return null;
  const hasZone = /[zZ]$|[+-]\d{2}:?\d{2}$/.test(raw);
  const d = new Date(hasZone ? raw : raw.replace(' ', 'T') + 'Z');
  return Number.isNaN(d.getTime()) ? null : d;
}

/** Message header stamp: the viewer's local time on screen, the stored UTC
 *  value in the tooltip so the exact instant is never ambiguous. */
function msgStamp(value) {
  const raw = String(value || '').trim();
  if (!raw) return { text: '', title: '' };
  const d = parseUtcStamp(raw);
  if (!d) return { text: raw.slice(5, 16), title: raw };
  return {
    text: d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }),
    title: `${raw.replace('T', ' ').replace(/(\.\d+)?[zZ]$/, '')} UTC`
  };
}

/* ───────────────────────── Theme (dark / light / system) ───────────────────────── */
const THEMES = ['dark', 'light', 'system'];
let storedTheme = 'system';

function systemPrefersLight() {
  return !!(window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches);
}

/** Resolve a stored mode ("system" follows the OS) to the concrete theme. */
function resolveTheme(mode) {
  if (mode === 'light' || mode === 'dark') return mode;
  return systemPrefersLight() ? 'light' : 'dark';
}

function applyTheme(mode) {
  storedTheme = THEMES.includes(mode) ? mode : 'system';
  try { localStorage.setItem('theme', storedTheme); } catch { /* storage disabled */ }
  const resolved = resolveTheme(storedTheme);
  document.documentElement.dataset.theme = resolved;
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', resolved === 'light' ? '#ffffff' : '#212121');
  const btn = $('#btn-theme');
  if (btn) btn.textContent = `🌗 Theme: ${storedTheme}`;
}

function cycleTheme() {
  const next = THEMES[(THEMES.indexOf(storedTheme) + 1) % THEMES.length];
  applyTheme(next);
  toast(`Theme: ${next}`);
}

/** Sync the in-memory mode with the inline <head> script and follow the OS. */
function initTheme() {
  let saved = 'system';
  try { saved = localStorage.getItem('theme') || 'system'; } catch { /* ignore */ }
  applyTheme(THEMES.includes(saved) ? saved : 'system');
  if (!window.matchMedia) return;
  const mq = window.matchMedia('(prefers-color-scheme: light)');
  const onChange = () => { if (storedTheme === 'system') applyTheme('system'); };
  if (mq.addEventListener) mq.addEventListener('change', onChange);
  else if (mq.addListener) mq.addListener(onChange);
}

/* ───────────────────────── Data loading ───────────────────────── */
async function loadSettings(opts = {}) {
  state.settings = await api('/settings');
  const s = state.settings;
  $('#set-api_base_url').value = s.api_base_url || '';
  $('#set-model').value = s.model || '';
  $('#set-temperature').value = s.temperature ?? '';
  $('#set-max_tokens').value = s.max_tokens ?? '';
  $('#set-max_tool_rounds').value = s.max_tool_rounds ?? '';
  $('#set-reasoning_effort').value = s.reasoning_effort || 'auto';
  $('#set-context_window').value = s.context_window ?? '';
  $('#set-context_compress_at').value = s.context_compress_at ?? '';
  $('#set-context_keep').value = s.context_keep ?? '';
  $('#set-api_key').value = '';
  $('#key-hint').textContent = s.api_key_masked ? `Saved key: ${s.api_key_masked} (type to replace)` : 'No key saved';
  $('#set-builtin_shell_timeout').value = s.builtin_shell_timeout ?? '';
  $('#set-aitemp_root').value = s.aitemp_root ?? '';
  const pyExeEl = $('#set-builtin_python_executable');
  if (pyExeEl) pyExeEl.value = s.builtin_python_executable ?? '';
  $('#set-llm_model_script').value = s.llm_model_script ?? '';
  $('#set-image_model_script').value = s.image_model_script ?? '';
  const mingImageScriptEl = $('#set-ming_image_model_script');
  if (mingImageScriptEl) mingImageScriptEl.value = s.ming_image_model_script ?? '';
  $('#set-video_model_script').value = s.video_model_script ?? '';
  const ttsScriptEl = $('#set-tts_model_script');
  if (ttsScriptEl) ttsScriptEl.value = s.tts_model_script ?? '';
  const maya2ScriptEl = $('#set-maya2_tts_model_script');
  if (maya2ScriptEl) maya2ScriptEl.value = s.maya2_tts_model_script ?? '';
  const aceMusicScriptEl = $('#set-acemusic_model_script');
  if (aceMusicScriptEl) aceMusicScriptEl.value = s.acemusic_model_script ?? '';
  const asrScriptEl = $('#set-asr_model_script');
  if (asrScriptEl) asrScriptEl.value = s.asr_model_script ?? '';
  const reg = $('#set-allow_registration');
  if (reg) reg.checked = String(s.allow_registration || '0') === '1';
  if (s.models) fillModelOptions(s.models);
  applyAdminUi();
  if (!opts.deferPassive) {
    if (state.currentUser?.is_admin) renderAllUsersLists();
    refreshHealth();
    refreshAppServerInfo();
  }
}

function fillModelOptions(models) {
  state.models = models || [];
  const dl = $('#model-list');
  if (dl) {
    dl.innerHTML = '';
    for (const m of state.models) dl.append(el('option', { value: m }));
  }
}

async function loadPrompts() {
  state.prompts = await api('/prompts');
  const sel = $('#sel-prompt');
  const cur = sel.value || current()?.prompt_id || '';
  sel.innerHTML = '';
  sel.append(el('option', { value: '' }, '— none —'));
  for (const p of state.prompts) sel.append(el('option', { value: p.id }, p.name + (p.is_default ? ' ★' : '')));
  sel.value = cur || (state.prompts.find((p) => p.is_default)?.id ?? '');
  renderPromptList();
  renderInlineChoices();
  updateChatSub();
}

async function loadConversations() {
  state.conversations = await api('/conversations');
  renderConvList();
}

async function loadMcp() {
  try {
    state.mcp = await api('/mcp');
  } catch (e) {
    state.mcp = [];
  }
  renderMcpList();
  renderPlusMcp();
  syncBuiltinChatOptionSwitches(current());
  syncOptionGroups();
  updateToolsHint();
  updateChatSub();
  // The list above is rebuilt from scratch, so re-apply the read-only state for
  // non-admins after every load (the buttons are new DOM nodes).
  applyAdminUi();
}

function current() {
  return state.conversations.find((c) => c.id === state.currentId) || null;
}

/** Reflect a new title (and optional renamed default workdir) in header, sidebar, and chat options. */
function applyTitle(title, workdir) {
  if (!title) return;
  const c = current();
  if (c) {
    c.title = title;
    if (workdir) {
      const oldDir = c.workdir;
      c.workdir = workdir;
      if (oldDir && oldDir !== workdir) {
        for (const other of state.conversations) {
          if (other.id !== c.id && other.workdir === oldDir) other.workdir = workdir;
        }
      }
    }
  }
  const input = $('#chat-title');
  if (input && document.activeElement !== input) input.value = title;
  if (workdir) {
    const co = $('#co-workdir');
    if (co) co.value = workdir;
    updateToolsHint();
  }
  renderParentCrumb();
  renderConvList();
  updateTabTitle();
}

/* ───────────────────────── Sidebar ───────────────────────── */
/** On a phone the sidebar is an overlay drawer; on a desktop it collapses. */
const isMobile = () => window.matchMedia('(max-width: 780px)').matches;

function toggleSidebar(force) {
  const app = $('#app');
  if (isMobile()) {
    const open = force ?? !app.classList.contains('sidebar-open');
    app.classList.toggle('sidebar-open', open);
    $('#sidebar-backdrop').classList.toggle('hidden', !open);
  } else {
    $('#sidebar').classList.toggle('collapsed', force ?? undefined);
    $('#sidebar-backdrop').classList.add('hidden');
    app.classList.remove('sidebar-open');
    if (!$('#sidebar').classList.contains('collapsed')) refreshSystemMetrics();
  }
}

const TREE_COLLAPSED_KEY = 'risrigpt_tree_collapsed';
function loadCollapsedTreeIds() {
  try {
    const raw = localStorage.getItem(TREE_COLLAPSED_KEY);
    const arr = raw ? JSON.parse(raw) : [];
    return new Set(Array.isArray(arr) ? arr.map(Number).filter((n) => Number.isFinite(n) && n > 0) : []);
  } catch {
    return new Set();
  }
}
const collapsedTreeIds = loadCollapsedTreeIds();
function saveCollapsedTreeIds() {
  try { localStorage.setItem(TREE_COLLAPSED_KEY, JSON.stringify([...collapsedTreeIds])); } catch { /* ignore */ }
}

function expandAncestorChain(id) {
  if (!id) return;
  const byId = new Map(state.conversations.map((c) => [c.id, c]));
  const seen = new Set();
  let cur = byId.get(id);
  let changed = false;
  while (cur && cur.parent_id && !seen.has(cur.id)) {
    seen.add(cur.id);
    if (collapsedTreeIds.delete(Number(cur.parent_id))) changed = true;
    cur = byId.get(Number(cur.parent_id));
  }
  if (changed) saveCollapsedTreeIds();
}

function renderParentCrumb() {
  const bar = $('#chat-parent-crumb');
  if (!bar) return;
  const subBtn = $('#btn-new-subchat');
  if (subBtn) subBtn.disabled = !state.currentId;
  const c = current();
  if (!c || !c.parent_id) {
    bar.innerHTML = '';
    bar.classList.add('hidden');
    return;
  }
  const byId = new Map(state.conversations.map((x) => [x.id, x]));
  const ancestors = [];
  const seen = new Set([c.id]);
  let pid = Number(c.parent_id);
  while (pid && !seen.has(pid)) {
    seen.add(pid);
    const p = byId.get(pid);
    if (!p) break;
    ancestors.unshift(p);
    pid = Number(p.parent_id);
  }
  if (!ancestors.length) {
    bar.innerHTML = '';
    bar.classList.add('hidden');
    return;
  }
  bar.innerHTML = '';
  bar.classList.remove('hidden');
  ancestors.forEach((p, idx) => {
    if (idx > 0) bar.append(el('span', { class: 'chat-parent-sep', 'aria-hidden': 'true' }, '›'));
    const label = p.title || 'Untitled';
    bar.append(el('button', {
      type: 'button',
      class: 'chat-parent-link',
      title: `Open parent chat: ${label}`,
      onclick: () => openConversation(p.id)
    }, idx === 0 ? `📁 ${label}` : label));
  });
  bar.append(el('span', { class: 'chat-parent-sep', 'aria-hidden': 'true' }, '›'));
}

function renderConvList() {
  const list = $('#conv-list');
  list.innerHTML = '';
  const clearBtn = $('#btn-clear-search');
  if (clearBtn) clearBtn.classList.toggle('hidden', !state.search);

  const all = state.conversations || [];
  if (!all.length) {
    list.append(el('div', { class: 'conv-empty' }, 'No conversations yet.'));
    return;
  }

  const byId = new Map(all.map((c) => [c.id, c]));
  const childrenOf = new Map();
  for (const c of all) {
    const pid = c.parent_id && byId.has(Number(c.parent_id)) && Number(c.parent_id) !== c.id
      ? Number(c.parent_id)
      : null;
    if (pid != null) {
      let arr = childrenOf.get(pid);
      if (!arr) { arr = []; childrenOf.set(pid, arr); }
      arr.push(c);
    }
  }

  const q = state.search.trim().toLowerCase();
  const visibleIds = new Set();
  const forceExpandIds = new Set();

  if (q) {
    for (const c of all) {
      if ((c.title || '').toLowerCase().includes(q) || (c.preview || '').toLowerCase().includes(q)) {
        visibleIds.add(c.id);
        let cur = c;
        const seen = new Set();
        while (cur && cur.parent_id && byId.has(Number(cur.parent_id)) && !seen.has(cur.id)) {
          seen.add(cur.id);
          const pid = Number(cur.parent_id);
          visibleIds.add(pid);
          forceExpandIds.add(pid);
          cur = byId.get(pid);
        }
      }
    }
    if (!visibleIds.size) {
      list.append(el('div', { class: 'conv-empty' },
        el('span', {}, `No chats match "${state.search.trim()}".`),
        el('button', {
          type: 'button',
          class: 'btn sm',
          onclick: () => {
            state.search = '';
            const inp = $('#conv-search');
            if (inp) { inp.value = ''; inp.focus(); }
            renderConvList();
          }
        }, 'Clear search')
      ));
      return;
    }
  } else {
    for (const c of all) visibleIds.add(c.id);
    if (state.currentId) expandAncestorChain(state.currentId);
  }

  const buildNode = (c, depth = 0, visited = new Set()) => {
    if (!visibleIds.has(c.id) || visited.has(c.id)) return null;
    const nextVisited = new Set(visited);
    nextVisited.add(c.id);

    const kids = (childrenOf.get(c.id) || []).filter((k) => visibleIds.has(k.id));
    const hasKids = kids.length > 0;
    const collapsed = hasKids && collapsedTreeIds.has(c.id) && !forceExpandIds.has(c.id);
    const running = runningIds.has(c.id);
    const title = c.title || 'Untitled';

    const toggleEl = hasKids
      ? el('button', {
          type: 'button',
          class: `conv-tree-toggle${collapsed ? ' is-collapsed' : ''}`,
          title: collapsed ? 'Expand sub-chats' : 'Collapse sub-chats',
          'aria-label': collapsed ? 'Expand sub-chats' : 'Collapse sub-chats',
          'aria-expanded': collapsed ? 'false' : 'true',
          onclick: (ev) => {
            ev.stopPropagation();
            if (collapsedTreeIds.has(c.id)) collapsedTreeIds.delete(c.id);
            else collapsedTreeIds.add(c.id);
            saveCollapsedTreeIds();
            renderConvList();
          }
        }, '▾')
      : (depth > 0 ? el('span', { class: 'conv-tree-branch', 'aria-hidden': 'true' }, '↳') : null);

    const main = el('div', { class: 'conv-main' },
      el('div', { class: 'conv-title' },
        el('span', { class: 'conv-title-text', title }, title),
        hasKids ? el('span', { class: 'conv-sub-badge', title: `${kids.length} sub-chat${kids.length === 1 ? '' : 's'}` }, String(kids.length)) : null,
        running ? el('span', { class: 'conv-spinner', title: 'Generating…', 'aria-label': 'Generating…' }) : null
      ),
      c.workdir ? el('div', { class: 'conv-path', title: c.workdir }, shortPath(c.workdir)) : null
    );
    const actions = el('div', { class: 'conv-actions' },
      el('button', {
        type: 'button',
        class: 'conv-add-sub',
        title: 'New sub-chat inside this chat',
        'aria-label': 'New sub-chat inside this chat',
        onclick: (ev) => {
          ev.stopPropagation();
          newConversation(c.id);
        }
      }, '＋'),
      el('button', {
        type: 'button',
        class: `conv-pin${c.pinned ? ' on' : ''}`,
        title: c.pinned ? 'Unpin conversation' : 'Pin to top',
        'aria-label': c.pinned ? 'Unpin conversation' : 'Pin to top',
        onclick: (ev) => {
          ev.stopPropagation();
          togglePin(c);
        }
      }, c.pinned ? '📌' : '📍'),
      el('button', {
        type: 'button',
        class: 'conv-del',
        title: depth > 0 ? 'Delete sub-chat' : (hasKids ? 'Delete project & sub-chats' : 'Delete conversation'),
        'aria-label': 'Delete conversation',
        onclick: (ev) => {
          ev.stopPropagation();
          deleteConversation(c.id);
        }
      }, '🗑')
    );
    const row = el('div', {
      class: `conv-item${c.id === state.currentId ? ' active' : ''}${depth > 0 ? ' is-child' : ''}${hasKids ? ' is-parent' : ''}`,
      'data-conv-id': String(c.id),
      onclick: () => openConversation(c.id)
    }, toggleEl, main, actions);

    const wrap = el('div', { class: 'conv-tree-node' }, row);
    if (hasKids) {
      const childWrap = el('div', { class: `conv-tree-children${collapsed ? ' hidden' : ''}` });
      for (const k of kids) {
        const kNode = buildNode(k, depth + 1, nextVisited);
        if (kNode) childWrap.append(kNode);
      }
      wrap.append(childWrap);
    }
    return wrap;
  };

  const roots = all.filter((c) => (!c.parent_id || !byId.has(Number(c.parent_id)) || Number(c.parent_id) === c.id) && visibleIds.has(c.id));
  const pinned = roots.filter((c) => !!c.pinned);
  const recent = roots.filter((c) => !c.pinned);

  if (pinned.length) {
    list.append(el('div', { class: 'conv-group-label' },
      el('span', {}, 'Pinned'),
      el('span', { class: 'conv-group-count' }, String(pinned.length))
    ));
    for (const c of pinned) {
      const n = buildNode(c, 0);
      if (n) list.append(n);
    }
  }
  if (recent.length) {
    if (pinned.length) {
      list.append(el('div', { class: 'conv-group-label' },
        el('span', {}, 'Recent'),
        el('span', { class: 'conv-group-count' }, String(recent.length))
      ));
    }
    for (const c of recent) {
      const n = buildNode(c, 0);
      if (n) list.append(n);
    }
  }
}

/* ───────────────────────── Live System Telemetry ───────────────────────── */
let sysMetricsTimer = null;
let sysMetricsInFlight = false;

function fmtGbShort(bytes) {
  const gb = Number(bytes) / (1024 ** 3);
  if (!Number.isFinite(gb) || gb < 0) return '0';
  return gb >= 99.5 ? `${Math.round(gb)}` : (gb >= 10 ? gb.toFixed(1) : gb.toFixed(1));
}

function setSysBar(elBar, pct, baseCls) {
  if (!elBar) return;
  const clamped = Math.max(0, Math.min(100, Number(pct) || 0));
  elBar.style.width = `${clamped.toFixed(1)}%`;
  elBar.classList.remove('is-warn', 'is-high', 'is-ram', 'is-gpu', 'is-vram');
  if (baseCls) elBar.classList.add(baseCls);
  if (clamped >= 90) elBar.classList.add('is-high');
  else if (clamped >= 70) elBar.classList.add('is-warn');
}

function setSysTemp(elTemp, tempC) {
  if (!elTemp) return;
  const n = tempC != null && tempC !== '' ? Number(tempC) : NaN;
  if (!Number.isFinite(n) || n <= 0) {
    elTemp.textContent = '';
    elTemp.classList.add('hidden');
    elTemp.classList.remove('is-warm', 'is-hot');
    return;
  }
  const r = Math.round(n);
  elTemp.textContent = `${r}°C`;
  elTemp.classList.remove('hidden', 'is-warm', 'is-hot');
  if (r >= 90) elTemp.classList.add('is-hot');
  else if (r >= 75) elTemp.classList.add('is-warm');
}

function renderSystemMetrics(m) {
  if (!m) return;
  const cpuPct = Math.round(Number(m.cpu?.percent) || 0);
  const cpuVal = $('#sys-cpu-val');
  if (cpuVal) cpuVal.textContent = `${cpuPct}%`;
  setSysTemp($('#sys-cpu-temp'), m.cpu?.temperature_c);
  setSysBar($('#sys-cpu-bar'), m.cpu?.percent, '');
  const cpuTile = $('#sys-tile-cpu');
  if (cpuTile) {
    const temp = m.cpu?.temperature_c != null ? ` · ${Math.round(m.cpu.temperature_c)}°C` : '';
    const model = m.cpu?.model ? ` · ${m.cpu.model}` : '';
    cpuTile.title = `CPU: ${m.cpu?.percent ?? 0}%${temp} (${m.cpu?.cores || '?'} threads${model})`;
  }

  const ramUsedGb = fmtGbShort(m.ram?.used_bytes);
  const ramTotalGb = fmtGbShort(m.ram?.total_bytes);
  const ramVal = $('#sys-ram-val');
  if (ramVal) ramVal.textContent = `${ramUsedGb}/${ramTotalGb}G`;
  setSysBar($('#sys-ram-bar'), m.ram?.percent, 'is-ram');
  const ramTile = $('#sys-tile-ram');
  if (ramTile) ramTile.title = `RAM: ${ramUsedGb} / ${ramTotalGb} GB (${m.ram?.percent ?? 0}%)`;

  const gpu = m.gpu || {};
  const gpuTag = $('#sys-gpu-name');
  const gpuTile = $('#sys-tile-gpu');
  const vramTile = $('#sys-tile-vram');
  if (gpu.available) {
    if (gpuTag) {
      gpuTag.textContent = gpu.short_name || gpu.name || 'GPU';
      gpuTag.title = gpu.name || gpu.short_name || 'GPU';
    }
    const gpuPct = Math.round(Number(gpu.utilization_percent) || 0);
    const gpuVal = $('#sys-gpu-val');
    if (gpuVal) gpuVal.textContent = `${gpuPct}%`;
    setSysTemp($('#sys-gpu-temp'), gpu.temperature_c);
    setSysBar($('#sys-gpu-bar'), gpu.utilization_percent, 'is-gpu');
    if (gpuTile) {
      gpuTile.classList.remove('is-na');
      const temp = gpu.temperature_c != null ? ` · ${Math.round(gpu.temperature_c)}°C` : '';
      gpuTile.title = `${gpu.name || 'GPU'}: ${gpu.utilization_percent ?? 0}%${temp}`;
    }

    const vUsed = fmtGbShort(gpu.vram_used_bytes);
    const vTot = fmtGbShort(gpu.vram_total_bytes);
    const vramVal = $('#sys-vram-val');
    if (vramVal) vramVal.textContent = gpu.vram_total_bytes > 0 ? `${vUsed}/${vTot}G` : `${vUsed}G`;
    setSysBar($('#sys-vram-bar'), gpu.vram_percent, 'is-vram');
    if (vramTile) {
      vramTile.classList.remove('is-na');
      const sharedInfo = gpu.shared_used_bytes > 0 ? ` (+${fmtGbShort(gpu.shared_used_bytes)} GB shared)` : '';
      vramTile.title = `GPU Memory: ${vUsed} / ${vTot} GB (${gpu.vram_percent ?? 0}%)${sharedInfo}`;
    }
  } else {
    if (gpuTag) gpuTag.textContent = '';
    if ($('#sys-gpu-val')) $('#sys-gpu-val').textContent = 'N/A';
    setSysTemp($('#sys-gpu-temp'), null);
    if ($('#sys-vram-val')) $('#sys-vram-val').textContent = 'N/A';
    setSysBar($('#sys-gpu-bar'), 0, 'is-gpu');
    setSysBar($('#sys-vram-bar'), 0, 'is-vram');
    gpuTile?.classList.add('is-na');
    vramTile?.classList.add('is-na');
  }
}

async function refreshSystemMetrics() {
  if (!state.currentUser || document.hidden || sysMetricsInFlight) return;
  const card = $('#sys-metrics');
  if (card?.classList.contains('is-collapsed')) return;
  if ($('#sidebar')?.classList.contains('collapsed') && !isMobile()) return;
  sysMetricsInFlight = true;
  try {
    const data = await api('/settings/system-metrics', { __noAuthGate: true });
    renderSystemMetrics(data);
  } catch { /* ignore transient telemetry errors */ }
  finally {
    sysMetricsInFlight = false;
  }
}

function startSystemMetricsPolling() {
  if (sysMetricsTimer) return;
  refreshSystemMetrics();
  sysMetricsTimer = setInterval(refreshSystemMetrics, 2500);
}

function stopSystemMetricsPolling() {
  if (sysMetricsTimer) {
    clearInterval(sysMetricsTimer);
    sysMetricsTimer = null;
  }
}

function initSystemMetricsCard() {
  const card = $('#sys-metrics');
  const toggle = $('#sys-metrics-toggle');
  if (!card || !toggle) return;
  try {
    const collapsed = localStorage.getItem('risrigpt_sys_collapsed') === '1';
    card.classList.toggle('is-collapsed', collapsed);
    toggle.setAttribute('aria-expanded', String(!collapsed));
  } catch {}
  toggle.addEventListener('click', () => {
    const collapsed = card.classList.toggle('is-collapsed');
    toggle.setAttribute('aria-expanded', String(!collapsed));
    try { localStorage.setItem('risrigpt_sys_collapsed', collapsed ? '1' : '0'); } catch {}
    if (!collapsed) refreshSystemMetrics();
  });
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && state.currentUser) {
      refreshSystemMetrics();
    }
  });
}

/** Pin/unpin a chat. Pinned chats sort above the rest in the sidebar. */
async function togglePin(c) {
  const next = c.pinned ? 0 : 1;
  const conv = state.conversations.find((x) => x.id === c.id);
  if (conv) conv.pinned = next;
  renderConvList();
  try {
    await api(`/conversations/${c.id}`, { method: 'PATCH', body: { pinned: next } });
  } catch (e) {
    if (conv) conv.pinned = c.pinned;
    renderConvList();
    toast(`Could not update pin: ${e.message}`, true);
    return;
  }
  await loadConversations();
}

async function deleteConversation(id) {
  if (!confirm('Delete this conversation and all its messages?')) return;
  // If it's generating, stop the server-side run first so it doesn't keep
  // writing into a conversation that is about to vanish.
  if (runningIds.has(id)) {
    try { await api('/chat/stop', { method: 'POST', body: { conversation_id: id } }); } catch { /* ignore */ }
  }
  if (run && run.conversationId === id) detachRun();
  setRunningBadge(id, false);
  await api(`/conversations/${id}`, { method: 'DELETE' });
  if (state.currentId === id) {
    state.currentId = null;
    state.messages = [];
    state.pagination = null;
    saveActiveConvId(null);
    renderMessages();
    renderChatOptions();
    updateContextMeterFromMessages();
    updateTabTitle();
  }
  await loadConversations();
  toast('Conversation deleted');
}

/* ───────────────────────── Conversation ───────────────────────── */
async function newConversation(parentId = null) {
  if (state.currentId) {
    chatDrafts.set(state.currentId, $('#input').value);
  }
  detachRun();
  $('#input').value = '';
  autoresize();
  clearAttachments();
  clearQuestionPrompts();
  state.messages = [];
  state.pagination = null;
  state.fileChanges = [];
  visibleUserTurns = INITIAL_USER_TURNS;
  renderMessages();
  lastContext = { tokens: 0, window: Number(state.settings.context_window) || 0, trigger: 0, fresh: false };
  renderContextMeter({ processed: 0, generated: 0, context: 0 }, lastContext.window);

  const pid = parentId ? Number(parentId) : null;
  const body = pid
    ? { parent_id: pid }
    : { prompt_id: state.prompts.find((p) => p.is_default)?.id ?? null };
  const conv = await api('/conversations', {
    method: 'POST',
    body
  });
  if (pid) {
    collapsedTreeIds.delete(pid);
    saveCollapsedTreeIds();
  }
  state.conversations.unshift(conv);
  renderConvList();
  await openConversation(conv.id);
  $('#input').focus();
}

async function openConversation(id, opts = {}) {
  id = Number(id);
  // Save unsent draft from the previous conversation so it doesn't bleed into the new one
  if (state.currentId && state.currentId !== id) {
    chatDrafts.set(state.currentId, $('#input').value);
  }

  // Cancel any stale in-flight conversation fetch so rapid switching stays snappy
  if (openConvAbort) {
    try { openConvAbort.abort(); } catch { /* ignore */ }
    openConvAbort = null;
  }

  // Switching away must NOT stop the generation — just detach the viewer.
  detachRun();
  clearQuestionPrompts();
  setRunningBadge(state.currentId, runningIds.has(state.currentId));

  // Reset context meter and clear stale state immediately so the old chat's tokens/messages never leak
  lastContext = { tokens: 0, window: Number(state.settings.context_window) || 0, trigger: 0, fresh: false };
  renderContextMeter({ processed: 0, generated: 0, context: 0 }, lastContext.window);

  if (isMobile()) toggleSidebar(false);
  state.currentId = id;
  saveActiveConvId(id);
  visibleUserTurns = INITIAL_USER_TURNS;

  // Restore draft for this conversation (or blank) and clear attachments
  $('#input').value = chatDrafts.get(id) || '';
  autoresize();
  clearAttachments();

  // Optimistically set title & controls from sidebar cached state
  const cached = state.conversations.find((c) => c.id === id);
  if (cached) {
    $('#chat-title').value = cached.title || 'New chat';
    $('#sel-prompt').value = cached.prompt_id ?? '';
    if ($('#sel-effort')) $('#sel-effort').value = cached.reasoning_effort || state.settings.reasoning_effort || 'auto';
  }
  highlightActiveConv(id);

  // Clear old messages immediately. If we know this chat already has messages,
  // show a lightweight loading indicator instead of flashing & tearing down the
  // blank-chat inline setup panel while the fetch is in flight.
  state.messages = [];
  state.pagination = null;
  state.fileChanges = [];
  const expectMessages = !cached || (cached.message_count ?? 1) > 0;
  state.loadingConv = expectMessages;
  renderMessages();
  updateChatSub();

  const ac = new AbortController();
  openConvAbort = ac;
  let conv;
  try {
    if (opts.prefetched) {
      conv = await opts.prefetched;
    } else {
      conv = await api(`/conversations/${id}?limit_turns=${INITIAL_USER_TURNS}&include_changes=1`, { signal: ac.signal });
    }
  } catch (e) {
    if (e?.name === 'AbortError' || state.currentId !== id) return;
    state.loadingConv = false;
    renderMessages();
    toast(`Failed to load chat: ${e.message}`, true);
    return;
  } finally {
    if (openConvAbort === ac) openConvAbort = null;
  }

  // Another conversation may have been opened while this fetch was in flight.
  // Bail out so a slow response for a chat we navigated away from doesn't
  // overwrite the one now on screen.
  if (state.currentId !== id) return;
  state.loadingConv = false;
  state.messages = conv.messages || [];
  state.pagination = conv.pagination || null;
  state.fileChanges = Array.isArray(conv.file_changes) ? conv.file_changes : await fetchFileChanges(id);
  if (state.currentId !== id) return;
  const c = current();
  if (c) {
    const prevTitle = c.title;
    Object.assign(c, conv);
    if (conv.pagination) c.message_count = conv.pagination.total_messages;
    if (prevTitle !== c.title) renderConvList();
    else highlightActiveConv(id);
  }
  $('#chat-title').value = conv.title || 'New chat';
  $('#sel-prompt').value = conv.prompt_id ?? '';
  if ($('#sel-effort')) $('#sel-effort').value = conv.reasoning_effort || state.settings.reasoning_effort || 'auto';
  renderParentCrumb();
  renderMessages();
  updateChatSub();
  renderChatOptions();
  updateTabTitle();
  if (conv.context) applyContextStatus(conv.context);
  else updateContextMeterFromMessages();

  // If this chat is generating, resume watching it live (skipping rounds already in DB).
  if (runningIds.has(id)) attachToRun(id, 0, runStartedAt.get(id), { sinceMsgId: maxLoadedMsgId() });
  loadPendingQuestions(id);
  loadMemoriesSummary();
}

async function loadEarlierMessages(loadAll = false, btn = null) {
  const convId = state.currentId;
  if (!convId || !state.pagination?.has_more) return;
  const beforeId = state.pagination.earliest_id || state.messages[0]?.id;
  if (!beforeId) return;
  const origText = btn ? btn.textContent : '';
  if (btn) {
    btn.disabled = true;
    btn.textContent = 'Loading…';
  }
  try {
    const qs = loadAll
      ? `before_id=${beforeId}&all=1&include_changes=1`
      : `before_id=${beforeId}&limit_turns=${USER_TURNS_STEP}&include_changes=1`;
    const r = await api(`/conversations/${convId}/messages?${qs}`);
    if (state.currentId !== convId) return;
    const older = Array.isArray(r.messages) ? r.messages : [];
    if (older.length) {
      const existingIds = new Set(state.messages.map((m) => m.id));
      const fresh = older.filter((m) => !existingIds.has(m.id));
      state.messages = [...fresh, ...state.messages];
      const addedTurns = fresh.filter((m) => m.role === 'user').length;
      visibleUserTurns = loadAll
        ? state.messages.filter((m) => m.role === 'user').length + 100
        : visibleUserTurns + Math.max(addedTurns, USER_TURNS_STEP);
    }
    if (Array.isArray(r.file_changes) && r.file_changes.length) {
      const seenChangeIds = new Set((state.fileChanges || []).map((c) => c.id));
      const freshChanges = r.file_changes.filter((c) => !seenChangeIds.has(c.id));
      state.fileChanges = [...freshChanges, ...(state.fileChanges || [])];
    }
    state.pagination = {
      ...(state.pagination || {}),
      ...(r.pagination || {}),
      earliest_id: state.messages.length ? state.messages[0].id : beforeId
    };
    renderMessages(true);
    updateChatSub();
  } catch (e) {
    toast(`Failed to load earlier messages: ${e.message}`, true);
    if (btn) {
      btn.disabled = false;
      btn.textContent = origText;
    }
  }
}

function updateChatSub() {
  const c = current();
  const parts = [];
  if (c) {
    if (c.prompt_name) parts.push(c.prompt_name);
    const n = state.loadingConv
      ? (c.message_count || 0)
      : state.messages.length + (state.pagination?.hidden_messages || 0);
    if (n) parts.push(`${n.toLocaleString()} message${n === 1 ? '' : 's'}`);
  } else {
    parts.push('no conversation selected');
  }
  const toolCount = state.mcp.reduce((n, s) => {
    if (!serverEffectiveOn(s, c) || !serverIsConnected(s)) return n;
    return n + (s.tools?.length || 0);
  }, 0);
  if (toolCount) parts.push(`${toolCount} tool${toolCount === 1 ? '' : 's'} ready`);
  $('#chat-sub').textContent = parts.join('  ·  ');
  renderComposerFolder();
}

function shortPath(p) {
  if (!p) return '';
  const segs = String(p).split(/[\\/]+/).filter(Boolean);
  return segs.slice(-2).join('/') || p;
}

/** Small badge under the message box showing this chat's working folder.
 *  Shows the last two path segments (full path on hover); admins can click it
 *  to open the folder picker. Ordinary users cannot browse the server's disk. */
function renderComposerFolder() {
  const el2 = $('#composer-folder');
  if (!el2) return;
  const c = current();
  const workdir = c?.workdir || '';
  if (!workdir) {
    el2.classList.add('hidden');
    el2.textContent = '';
    el2.onclick = null;
    return;
  }
  const label = shortPath(workdir);
  el2.classList.remove('hidden');
  el2.title = workdir;
  el2.textContent = `📂 ${label}`;
  const admin = !!state.currentUser?.is_admin;
  el2.classList.toggle('readonly', !admin);
  el2.onclick = admin ? () => openFolderPicker() : null;
}

/* ───────────────────────── Context & token totals ─────────────────────────
 * The context meter shows how full the model's window is (the largest prompt
 * count the server reported = the history it actually saw on the last round).
 * The totals line sums every round's processed (prompt) and generated
 * (completion) tokens across the whole conversation.
 */
function conversationTokenTotals() {
  let processed = 0;
  let generated = 0;
  let context = 0;
  for (const m of state.messages) {
    if (m.role !== 'assistant') continue;
    const rounds = parseTokenDetail(m.token_detail);
    if (rounds.length) {
      for (const r of rounds) {
        processed += r.prompt || 0;
        generated += r.completion || 0;
        if (r.prompt) context = r.prompt; // latest round, not the historical max
      }
    } else {
      processed += m.prompt_tokens || 0;
      generated += m.completion_tokens || 0;
      if (m.prompt_tokens) context = m.prompt_tokens;
    }
  }
  return { processed, generated, context };
}

// Remember the last context/window/trigger triple so switching chats re-renders
// it. `tokens` prefers the LIVE estimate from the server (which shrinks right
// after a compaction) over the historical "largest prompt so far".
let lastContext = { tokens: 0, window: 0, trigger: 0, fresh: false };

function updateContextMeterFromMessages() {
  const t = conversationTokenTotals();
  const win = Number(state.settings.context_window) || lastContext.window || 0;
  // A live server snapshot (chat open / after compaction) is authoritative until
  // the next real request; otherwise fall back to the latest round's prompt.
  const tokens = lastContext.fresh && lastContext.tokens ? lastContext.tokens : (t.context || 0);
  lastContext = { tokens, window: win, trigger: lastContext.trigger || 0, fresh: lastContext.fresh || false };
  renderContextMeter(t, win);
}

function updateContextMeter(contextTokens, contextWindow) {
  if (contextTokens) lastContext.tokens = contextTokens;
  if (contextWindow) lastContext.window = Number(contextWindow);
  // A real request just ran — its prompt size is the current truth.
  lastContext.fresh = true;
  const t = conversationTokenTotals();
  if (contextTokens) t.context = contextTokens;
  renderContextMeter(t, lastContext.window);
}

// Apply a live context snapshot from the server (chat open or after compact).
function applyContextStatus(ctx) {
  if (!ctx) return updateContextMeterFromMessages();
  lastContext = {
    tokens: ctx.tokens || 0,
    window: ctx.window || lastContext.window || 0,
    trigger: ctx.trigger || 0,
    fresh: true
  };
  renderContextMeter(conversationTokenTotals(), lastContext.window);
}

function renderContextMeter(totals, window) {
  const el2 = $('#hint-tokens');
  if (!el2) return;
  if (!state.currentId) {
    el2.innerHTML = '';
    return;
  }
  const bits = [];
  if (totals.processed || totals.generated) {
    bits.push(`Σ ${fmtTokens(totals.processed)} in · ${fmtTokens(totals.generated)} out`);
  }
  // Prefer the live estimate (updated on open + after compaction); fall back to
  // the largest prompt the server reported so far.
  const ctxTok = lastContext.tokens || totals.context || 0;
  const trig = lastContext.trigger || 0;
  let bar = '';
  const winNote = (window > 0 ? `window ${fmtTokens(window)} · ` : '') +
    (trig > 0 ? `auto-compacts at ${fmtTokens(trig)} (95%)` : 'auto-compact off');
  if (window > 0 && ctxTok > 0) {
    const pct = Math.min(100, Math.round((ctxTok / window) * 100));
    const cls = pct >= 90 ? 'ctx-high' : pct >= 70 ? 'ctx-mid' : '';
    bar = `<span class="ctx-meter ${cls}" title="Context ${ctxTok.toLocaleString()} / ${window.toLocaleString()} tokens (${pct}%)&#10;${winNote}">` +
      `<span class="ctx-bar"><span class="ctx-fill" style="width:${pct}%"></span></span>` +
      `${fmtTokens(ctxTok)}/${fmtTokens(window)} · ${pct}%</span>`;
  } else if (ctxTok > 0) {
    bar = `<span class="ctx-meter" title="Tokens in context on the next request&#10;${winNote}">ctx ${fmtTokens(ctxTok)}</span>`;
  } else {
    // Always show a context slot so the bottom info doesn't appear/disappear.
    bar = `<span class="ctx-meter ctx-idle" title="${winNote}">ctx —</span>`;
  }
  el2.innerHTML = bits.map((b) => `<span class="ctx-tok">${b}</span>`).join('') + bar;
}

// Briefly highlight the context meter green after a compaction so the drop is
// obvious even if the user isn't watching the number closely.
function flashContextMeter() {
  const el2 = $('#hint-tokens');
  if (!el2) return;
  const meter = el2.querySelector('.ctx-meter');
  const target = meter || el2;
  target.classList.remove('ctx-flash');
  // Force reflow so the animation can replay on consecutive compactions.
  void target.offsetWidth;
  target.classList.add('ctx-flash');
  setTimeout(() => target.classList.remove('ctx-flash'), 1400);
}

/**
 * Manually roll older turns into the summary now (the "Compact" button).
 * Blocked while a generation is running for this chat. Reports the token
 * reduction in a toast; the meter refreshes on the next turn.
 */
async function compactNow() {
  if (!state.currentId) return toast('Open a chat first.', true);
  if (runningIds.has(state.currentId)) return toast('Stop the current generation before compacting.', true);
  const btn = $('#btn-compact');
  const level = ($('#compact-level') && $('#compact-level').value) || 'auto';
  btn.disabled = true;
  btn.classList.add('compacting');
  const prev = btn.textContent;
  btn.textContent = '⏳ Compacting…';
  const tabOp = beginTabOp('Compacting');
  try {
    const r = await api('/chat/compact', { method: 'POST', body: { conversation_id: state.currentId, level } });
    if (r.compressed) {
      const b = (r.before_tokens || 0).toLocaleString();
      const a = (r.after_tokens || 0).toLocaleString();
      const pct = b > 0 ? Math.round((1 - a / b) * 100) : 0;
      // Update the meter to the live (post-compaction) size and flash it green.
      if (r.context) applyContextStatus(r.context);
      flashContextMeter();
      toast(`⤓ Compacted (${r.level || level}): ${b} → ${a} tokens · ${pct}% smaller`);
    } else if (r.skipped === 'nothing-eligible') {
      toast('Nothing to compact yet — the chat is too short to trim at this level.');
    } else if (r.skipped === 'window-disabled') {
      toast('Set a context window in Settings before compacting.', true);
    } else {
      toast('Nothing to compact.');
    }
  } catch (e) {
    toast(e.message || 'Compaction failed.', true);
  } finally {
    endTabOp(tabOp);
    btn.disabled = false;
    btn.classList.remove('compacting');
    btn.textContent = prev;
  }
}

/* ───────────────────────── Per-chat tool policy ─────────────────────────
 * Each conversation carries its own working folder, approval mode and file /
 * shell access. These controls sit above the message box and save on change.
 */
function renderChatOptions() {
  const c = current();
  const bar = $('#chat-options');
  bar.classList.toggle('hidden-controls', !c);
  if (!c) return;
  $('#co-workdir').value = c.workdir || '';
  setSeg('#co-approval', c.approval_mode || 'ask');
  setSeg('#co-files-access', c.file_access || 'restricted');
  setSeg('#co-shell-access', c.shell_access || 'restricted');
  setSeg('#co-python-mode', c.python_env_mode === 'global' ? 'global' : 'venv');
  syncBuiltinChatOptionSwitches(c);
  const eff = $('#sel-effort');
  if (eff) eff.value = c.reasoning_effort || state.settings.reasoning_effort || 'auto';
  syncOptionGroups();
  updateToolsHint();
  renderInlineChoices();
  renderPlusMcp();
}

/** Mark the active button of a segmented toggle group. */
function setSeg(sel, value) {
  const seg = $(sel);
  if (!seg) return;
  seg.dataset.value = value;
  for (const b of seg.querySelectorAll('button')) {
    const on = b.dataset.value === value;
    b.classList.toggle('on', on);
    b.setAttribute('aria-pressed', on ? 'true' : 'false');
  }
}

function syncOptionGroups() {
  // Each tool set lives on one row: switch off, the rest of the row dims.
  const filesChk = $('#co-files-on');
  const shellChk = $('#co-shell-on');
  const pyChk = $('#co-python-on');
  if (filesChk) filesChk.closest('.pm-row')?.classList.toggle('off', !filesChk.checked);
  if (shellChk) shellChk.closest('.pm-row')?.classList.toggle('off', !shellChk.checked);
  if (pyChk) pyChk.closest('.pm-row')?.classList.toggle('off', !pyChk.checked);
}

async function setChatOption(patch) {
  const c = current();
  if (!c) return;
  try {
    const updated = await api(`/conversations/${c.id}`, { method: 'PATCH', body: patch });
    Object.assign(c, updated);
    syncBuiltinChatOptionSwitches(c);
    setSeg('#co-python-mode', c.python_env_mode === 'global' ? 'global' : 'venv');
    syncOptionGroups();
    updateToolsHint();
    updateChatSub();
    renderPlusMcp();
  } catch (e) {
    toast(e.message, true);
    renderChatOptions(); // roll the control back to the stored value
  }
}

// How many recent user turns to display initially before showing the "Load earlier" banner.
const INITIAL_USER_TURNS = 4;
// How many additional user turns to load each time the user clicks "Load earlier".
const USER_TURNS_STEP = 4;
let visibleUserTurns = INITIAL_USER_TURNS;

function buildRenderIndex(msgs, fileChanges) {
  const toolResultByCallId = new Map();
  let lastAssistantId = -1;
  const lastAssistantInTurnIds = new Set();
  const priorUserByAssistantId = new Map();
  const duplicateReasoningIds = new Set();
  let currentUser = null;
  let lastAssistantInCurTurn = null;
  let prevAssistantReasoning = '';

  for (let i = 0; i < msgs.length; i++) {
    const m = msgs[i];
    if (m.role === 'tool' && m.tool_call_id) {
      toolResultByCallId.set(m.tool_call_id, m);
    } else if (m.role === 'user') {
      if (lastAssistantInCurTurn) lastAssistantInTurnIds.add(lastAssistantInCurTurn.id);
      currentUser = m;
      lastAssistantInCurTurn = null;
      prevAssistantReasoning = '';
    } else if (m.role === 'assistant') {
      if (m.id > lastAssistantId) lastAssistantId = m.id;
      const rTrim = typeof m.reasoning === 'string' ? m.reasoning.trim() : '';
      if (rTrim && prevAssistantReasoning && rTrim === prevAssistantReasoning) {
        duplicateReasoningIds.add(m.id);
      } else if (rTrim) {
        prevAssistantReasoning = rTrim;
      }
      lastAssistantInCurTurn = m;
      if (currentUser) priorUserByAssistantId.set(m.id, currentUser);
    }
  }
  if (lastAssistantInCurTurn) lastAssistantInTurnIds.add(lastAssistantInCurTurn.id);

  const fileChangesByMsgId = new Map();
  for (const fc of fileChanges || []) {
    let arr = fileChangesByMsgId.get(fc.message_id);
    if (!arr) {
      arr = [];
      fileChangesByMsgId.set(fc.message_id, arr);
    }
    arr.push(fc);
  }

  return { toolResultByCallId, lastAssistantId, lastAssistantInTurnIds, priorUserByAssistantId, duplicateReasoningIds, fileChangesByMsgId };
}

function renderMessages(preserveScroll = false) {
  const prevScrollHeight = $('#messages')?.scrollHeight || 0;
  const prevScrollTop = $('#messages')?.scrollTop || 0;
  const box = $('#messages');
  // The "+" menu is moved into the blank-chat setup panel. Bring it home
  // before clearing the transcript, or it would be wiped with the messages.
  detachInlinePlus();
  box.innerHTML = '';
  autoFollow = true;
  const exportBtn = $('#btn-export-chat');
  if (exportBtn) exportBtn.disabled = !state.currentId;
  const filesBtn = $('#btn-header-files');
  if (filesBtn) filesBtn.disabled = !state.currentId;
  if (!state.currentId) {
    box.append($('#empty-state') || buildEmptyState());
    $('#empty-state').classList.remove('hidden');
    const rail = $('#pill-rail');
    if (rail) { rail.innerHTML = ''; rail.classList.add('hidden'); }
    return;
  }
  if (state.loadingConv) {
    box.append(el('div', { class: 'chat-loading' },
      el('span', { class: 'chat-loading-spinner', 'aria-hidden': 'true' }),
      el('span', {}, 'Loading messages…')
    ));
    const rail = $('#pill-rail');
    if (rail) { rail.innerHTML = ''; rail.classList.add('hidden'); }
    return;
  }
  const msgs = state.messages;
  // A freshly created chat has no messages yet: show the welcome panel instead
  // of an empty page, but without the "start a chat" buttons (we're already in
  // one) so the composer below is the obvious next step.
  if (!msgs.length) {
    const empty = buildEmptyState();
    empty.classList.add('in-chat', 'has-setup');
    empty.querySelector('.empty-actions')?.remove();
    // The panel is the point of this screen, so drop the big welcome block and
    // keep a single line of context above it.
    empty.querySelector('.empty-emoji')?.remove();
    empty.querySelector('h2')?.remove();
    const p = empty.querySelector('p');
    if (p) p.textContent = 'Everything here applies to this chat. Add files or images with +.';
    box.append(empty);
    attachInlinePlus(empty);
    const rail = $('#pill-rail');
    if (rail) { rail.innerHTML = ''; rail.classList.add('hidden'); }
    return;
  }

  renderIndex = buildRenderIndex(msgs, state.fileChanges);
  try {
    // User-turn based paging: display the most recent user messages + replies,
    // with an expandable banner to load earlier turns (from memory or server).
    const userIndices = [];
    for (let i = 0; i < msgs.length; i++) {
      if (msgs[i].role === 'user') userIndices.push(i);
    }
    const loadedTurns = userIndices.length;
    let startIndex = 0;
    let clientHiddenTurns = 0;
    if (loadedTurns > visibleUserTurns && visibleUserTurns > 0) {
      startIndex = userIndices[loadedTurns - visibleUserTurns];
      clientHiddenTurns = loadedTurns - visibleUserTurns;
    }
    const serverHiddenTurns = state.pagination?.has_more ? (state.pagination.hidden_turns || 0) : 0;
    const serverHiddenMsgs = state.pagination?.has_more ? (state.pagination.hidden_messages || 0) : 0;
    const totalHiddenTurns = clientHiddenTurns + serverHiddenTurns;
    const totalHiddenMsgs = startIndex + serverHiddenMsgs;
    const totalTurns = loadedTurns + serverHiddenTurns;

    if (totalHiddenMsgs > 0) {
      const nextStep = Math.min(USER_TURNS_STEP, Math.max(1, totalHiddenTurns));
      const stepLabel = nextStep === 1 ? '1 turn' : `${nextStep} turns`;
      const banner = el('div', { class: 'load-earlier-banner' },
        el('span', { class: 'load-earlier-info' }, `${totalHiddenTurns} earlier turn${totalHiddenTurns === 1 ? '' : 's'} (${totalHiddenMsgs.toLocaleString()} message${totalHiddenMsgs === 1 ? '' : 's'}) hidden`),
        el('div', { class: 'load-earlier-actions' },
          el('button', {
            class: 'btn btn-sm load-earlier-btn',
            onclick: (e) => {
              if (clientHiddenTurns > 0) {
                visibleUserTurns += USER_TURNS_STEP;
                renderMessages(true);
              } else {
                loadEarlierMessages(false, e.currentTarget);
              }
            }
          }, `📜 Load +${stepLabel}`),
          el('button', {
            class: 'btn btn-sm btn-ghost load-earlier-all',
            onclick: (e) => {
              if (state.pagination?.has_more) {
                loadEarlierMessages(true, e.currentTarget);
              } else {
                visibleUserTurns = totalTurns;
                renderMessages(true);
              }
            }
          }, `Load all (${totalTurns})`)
        )
      );
      box.append(banner);
      appendMessagesGrouped(box, msgs, startIndex);
    } else {
      appendMessagesGrouped(box, msgs, 0);
    }
  } finally {
    renderIndex = null;
  }
  // Never wipe an active live-streaming bubble when re-rendering the transcript
  // (e.g. clicking "Load earlier", refreshing file changes, or background sync).
  if (run && run.conversationId === state.currentId && run.node) {
    box.append(run.node);
  }
  observeLazyMedia(box);
  if (preserveScroll) {
    const newScrollHeight = box.scrollHeight;
    box.scrollTop = prevScrollTop + (newScrollHeight - prevScrollHeight);
  } else {
    scrollBottom();
  }
  renderPillRail();
}

function isIntermediateToolTurn(m) {
  return !!m && m.role === 'assistant' && !m.error && parseToolCalls(m.tool_calls).length > 0;
}

/**
 * Lazily upgrade `<video>` / `<audio>` elements from `preload="none"` to
 * `preload="metadata"` only when they are visible (not inside a closed
 * `<details>`) and scrolled near the viewport. Prevents chats with 10-30
 * video/audio chips from saturating HTTP/1.1 sockets on page reload.
 */
let mediaPreloadObserver = null;
function ensureMediaPreloadObserver() {
  if (mediaPreloadObserver || typeof IntersectionObserver !== 'function') return mediaPreloadObserver;
  const root = $('#messages') || null;
  mediaPreloadObserver = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      const media = entry.target;
      const closedDetails = media.closest('details:not([open])');
      if (closedDetails) continue;
      if (media.preload === 'none') {
        media.preload = 'metadata';
      }
      mediaPreloadObserver.unobserve(media);
    }
  }, { root, rootMargin: '250px 0px' });
  return mediaPreloadObserver;
}

function observeLazyMedia(container) {
  if (!container) return;
  const obs = ensureMediaPreloadObserver();
  if (!obs) return;
  const mediaEls = container.querySelectorAll('video[preload="none"], audio[preload="none"]');
  for (let i = 0; i < mediaEls.length; i++) {
    obs.observe(mediaEls[i]);
  }
}

/**
 * Append messages from `startIndex`, grouping consecutive intermediate
 * tool-calling assistant turns (2+) into a collapsible `.agent-steps` drawer
 * so long agent runs don't flood the transcript.
 *
 * Uses a single DocumentFragment and lazily hydrates closed `.agent-steps`
 * drawers on first expand so huge multi-hundred-message chats open in < 10 ms.
 */
function appendMessagesGrouped(box, msgs, startIndex) {
  const frag = document.createDocumentFragment();
  const capturedIndex = renderIndex;
  let i = startIndex;
  while (i < msgs.length) {
    if (!isIntermediateToolTurn(msgs[i])) {
      frag.append(renderMessage(msgs[i]));
      i++;
      continue;
    }
    const items = [];
    let j = i;
    while (j < msgs.length) {
      if (isIntermediateToolTurn(msgs[j])) {
        items.push({ msg: msgs[j], isStep: true });
        j++;
        while (j < msgs.length && msgs[j].role === 'tool') {
          items.push({ msg: msgs[j], isStep: false });
          j++;
        }
      } else {
        break;
      }
    }
    const steps = items.filter((x) => x.isStep);
    if (steps.length >= 2) {
      const toolCount = steps.reduce((acc, x) => acc + parseToolCalls(x.msg.tool_calls).length, 0);
      const fileCount = steps.reduce((acc, x) => acc + parseFiles(x.msg.files).length, 0);
      const hasLaterReply = msgs.slice(j).some((x) => x.role === 'assistant');
      const details = el('details', { class: 'agent-steps' });
      const shouldOpen = !!(state.streaming || !hasLaterReply);
      if (shouldOpen) details.open = true;
      const summaryLabel =
        `⚡ ${steps.length} steps · ${toolCount} tool call${toolCount === 1 ? '' : 's'}` +
        (fileCount ? ` · ${fileCount} file${fileCount === 1 ? '' : 's'}` : '');
      details.append(el('summary', { class: 'agent-steps-summary' }, summaryLabel));
      const body = el('div', { class: 'agent-steps-body' });
      const populateSteps = () => {
        if (body.dataset.hydrated === '1') return;
        body.dataset.hydrated = '1';
        const prevIdx = renderIndex;
        renderIndex = capturedIndex;
        try {
          const stepFrag = document.createDocumentFragment();
          for (const item of items) {
            const node = renderMessage(item.msg);
            if (item.isStep) node.classList.add('msg-step');
            stepFrag.append(node);
          }
          body.append(stepFrag);
          observeLazyMedia(body);
        } finally {
          renderIndex = prevIdx;
        }
      };
      if (shouldOpen) {
        populateSteps();
      } else {
        details.addEventListener('toggle', () => {
          if (details.open) populateSteps();
        });
      }
      details.append(body);
      frag.append(details);
    } else {
      for (const item of items) {
        const node = renderMessage(item.msg);
        if (item.isStep) node.classList.add('msg-step');
        frag.append(node);
      }
    }
    i = j;
  }
  box.append(frag);
}

function topLevelRailNodes(box) {
  return [...box.querySelectorAll('.msg[data-id]')].filter(
    (n) => (n.classList.contains('user') || n.classList.contains('assistant')) &&
      !n.classList.contains('msg-step') &&
      !n.closest('.agent-steps')
  );
}

/* ───────────────────────── Pill scroll rail ─────────────────────────
 * A vertical minimap beside the transcript: one pill per top-level message,
 * laid out proportionally to its position. Clicking a pill scrolls to that
 * message; the active pill tracks what's currently near the top. */
function renderPillRail() {
  const rail = $('#pill-rail');
  if (!rail) return;
  rail.innerHTML = '';
  const box = $('#messages');
  const nodes = topLevelRailNodes(box);
  if (nodes.length < 2) {
    rail.classList.add('hidden');
    return;
  }
  rail.classList.remove('hidden');
  const n = nodes.length;
  nodes.forEach((node, i) => {
    const id = Number(node.getAttribute('data-id'));
    const role = node.classList.contains('user') ? 'user' : 'assistant';
    const pill = el('div', { class: `pill ${role}`, 'data-idx': String(i) });
    pill.style.top = `calc(${(i / n) * 100}% + 1px)`;
    pill.title = (node.querySelector('.content')?.textContent || role).replace(/\s+/g, ' ').slice(0, 60);
    pill.onclick = () => {
      const t = box.querySelector(`.msg[data-id="${id}"]`);
      if (!t) return;
      autoFollow = false;
      // Scroll deterministically: smooth animation can be cancelled by the
      // box's own scroll handler, so set scrollTop directly (instant).
      const targetTop = t.getBoundingClientRect().top - box.getBoundingClientRect().top + box.scrollTop;
      box.scrollTop = Math.max(0, targetTop - 4);
    };
    rail.append(pill);
  });
  syncActivePill();
}

/** Highlight the pill whose message is nearest the top of the viewport. */
function syncActivePill() {
  const rail = $('#pill-rail');
  if (!rail || rail.classList.contains('hidden')) return;
  const box = $('#messages');
  const nodes = topLevelRailNodes(box);
  if (!nodes.length) return;
  const top = box.scrollTop + 4;
  let bestIdx = 0;
  for (let i = 0; i < nodes.length; i++) {
    if (nodes[i].offsetTop <= top + 1) bestIdx = i;
    else break;
  }
  const pills = rail.children;
  for (let i = 0; i < pills.length; i++) pills[i].classList.toggle('active', i === bestIdx);
}

function buildEmptyState() {
  const d = el('div', { id: 'empty-state', class: 'empty-state' },
    el('div', { class: 'empty-emoji' }, '🤖'),
    el('h2', {}, 'RiSriGPT'),
    el('p', { html: 'Your conversations are stored in a local SQLite database.<br>Point Settings at any OpenAI-compatible server (LM Studio, Ollama, llama.cpp, vLLM, OpenAI…).' }),
    el('div', { class: 'empty-actions' },
      el('button', { class: 'btn btn-primary', onclick: () => newConversation() }, 'Start a chat'),
      el('button', { class: 'btn', onclick: () => openModal('#dlg-settings') }, 'Configure server URL')),
    el('div', { class: 'empty-setup' },
      el('div', { class: 'empty-setup-head' }, 'Chat setup'))
  );
  return d;
}

/* ── Blank-chat setup panel ──
 * While a chat has no messages there is nothing to read, so the per-chat
 * settings move out of the "+" menu and sit in the blank area: everything on
 * screen at once, no tabs, and the two <select> rows (persona, thinking) are
 * mirrored as one-click chips so no choice hides behind a dropdown.
 *
 * Attachments stay in the "+" menu — the "+" button keeps working exactly as
 * it does in a chat with messages. Only the sections listed below are moved,
 * so there is still a single copy of every control and no state to sync; the
 * same nodes go back into the menu as soon as the chat has content. */
const SETUP_INLINE_SECTIONS = ['chat-options', 'pm-mcp-tools', 'pm-mcp-builtin', 'pm-mcp-custom'];
const SETUP_MENU_ORDER = ['pm-attach', 'image-url-row', 'chat-options', 'pm-mcp-tools', 'pm-mcp-builtin', 'pm-mcp-custom'];

function attachInlinePlus(empty) {
  const menu = $('#plus-menu');
  const host = empty && empty.querySelector('.empty-setup');
  if (!menu || !host) return;
  let body = host.querySelector('.empty-setup-body');
  if (!body) {
    body = el('div', { class: 'empty-setup-body' });
    host.append(body);
  }
  for (const id of SETUP_INLINE_SECTIONS) {
    const sec = menu.querySelector('#' + id);
    if (sec) body.append(sec);
  }
  menu.dataset.split = '1';
  renderInlineChoices();
}

/** Put the moved sections back in the "+" menu (original order). */
function detachInlinePlus() {
  const menu = $('#plus-menu');
  if (!menu || menu.dataset.split !== '1') return;
  for (const id of SETUP_MENU_ORDER) {
    const sec = document.getElementById(id);
    if (sec) menu.append(sec);
  }
  // The popup uses the plain selects again.
  for (const box of menu.querySelectorAll('.choice-chips')) box.remove();
  for (const row of menu.querySelectorAll('.has-chips')) row.classList.remove('has-chips');
  delete menu.dataset.split;
}

/** Mirror one <select> as one-click chips, kept in sync both ways. */
function choiceChips(sel) {
  const row = sel.closest('.pm-row');
  if (!row) return;
  let box = row.querySelector('.choice-chips');
  if (!box) {
    const label = row.querySelector('.pm-label');
    box = el('div', {
      class: 'choice-chips',
      role: 'group',
      'aria-label': label ? label.textContent : 'Choices'
    });
    sel.insertAdjacentElement('afterend', box);
  }
  row.classList.add('has-chips');
  box.innerHTML = '';
  for (const o of sel.options) {
    const on = o.value === sel.value;
    box.append(el('button', {
      type: 'button',
      class: `choice-chip${on ? ' on' : ''}`,
      'data-value': o.value,
      'aria-pressed': on ? 'true' : 'false',
      onclick: () => {
        sel.value = o.value;
        sel.dispatchEvent(new Event('change'));
        renderInlineChoices();
      }
    }, o.textContent.replace(/\s*★\s*$/, '')));
  }
}

/** Repaint the inline chips from the live select values. */
function renderInlineChoices() {
  const menu = $('#plus-menu');
  const body = document.querySelector('.empty-setup-body');
  if (!menu || menu.dataset.split !== '1' || !body) return;
  for (const sel of body.querySelectorAll('select')) choiceChips(sel);
}

/**
 * Build a persisted collapsed thinking `<details>` whose markdown body is
 * hydrated synchronously on first expand. Keeps opening chats with 1+ MB of
 * collapsed reasoning instant while guaranteeing expanded boxes are never empty.
 */
function buildPersistedThinkingBox(reasoning) {
  const body = el('div', { class: 'thinking-body' });
  const box = el('details', { class: 'thinking' },
    el('summary', {}, `🧠 Thinking (${reasoning.length.toLocaleString()} characters)`),
    body
  );
  let hydrated = false;
  box.addEventListener('toggle', () => {
    if (box.open && !hydrated) {
      hydrated = true;
      body.innerHTML = renderMarkdown(reasoning);
    }
  });
  return box;
}

/** Label of the button that restarts a reply which a server error cut short. */
const RESUME_LABEL = '▶ Resume';

function renderMessage(m) {
  const label = m.role === 'user' ? 'You' : m.role === 'tool' ? 'Tool result' : m.role === 'system' ? 'System' : 'Assistant';
  const avatar = m.role === 'user' ? '🧑' : m.role === 'tool' ? '🔌' : m.role === 'system' ? 'ℹ️' : '🤖';
  const isLast = state.messages[state.messages.length - 1]?.id === m.id;
  const wrap = el('div', { class: `msg ${m.role}`, 'data-id': m.id });
  wrap.append(el('div', { class: 'msg-avatar' }, avatar));
  const stamp = msgStamp(m.created_at);
  // A failed reply may have no text at all — the reason lives in `error`, so the
  // copy button would only copy an empty string.
  const canCopy = !!(m.content || '').trim();
  const body = el('div', { class: 'msg-body' });
  body.append(
    el('div', { class: 'msg-head' },
      el('strong', {}, label),
      el('span', { class: 'msg-time', title: stamp.title || null }, stamp.text),
      el('span', { class: 'msg-actions' },
        canCopy ? el('button', { title: 'Copy', onclick: async () => { toast((await copyText(m.content || '')) ? 'Copied' : 'Copy failed'); } }, 'copy') : null,
        // Regenerate and delete belong to the user's turn: they act on the
        // question and its answer, so they are not shown on assistant rows.
        m.role === 'user' && hasReplyAfter(m)
          ? el('button', { title: 'Regenerate the reply to this message', onclick: () => regenerateFrom(m) }, 'regenerate')
          : null,
        m.role === 'assistant' && isLast && !state.streaming && !m.error
          ? el('button', { title: 'Continue this reply where it stopped', onclick: () => continueReply() }, 'continue')
          : null,
        m.role === 'user' ? el('button', { title: 'Edit & resend', onclick: () => editUserMessage(m) }, 'edit') : null,
        m.role === 'user' ? el('button', { title: 'Delete message', onclick: () => deleteMessage(m.id) }, 'delete') : null
      )
    )
  );

  // Tool results are merged into the calling tool's chip (see renderSegments),
  // so a standalone tool-result row renders nothing on its own.
  if (m.role === 'tool') {
    wrap.classList.add('hidden');
    wrap.append(body);
    return wrap;
  }

  const bubble = el('div', { class: 'bubble' });
  if (m.image_url) bubble.append(el('img', { src: m.image_url, alt: 'attached image', loading: 'lazy' }));

  const files = parseFiles(m.files);
  const segs = parseSegments(m.segments);
  const hideDupReasoning = !!(renderIndex && renderIndex.duplicateReasoningIds.has(m.id));
  if (m.role === 'assistant' && segs.length) {
    // Ordered layout saved by the server: thinking / text / tool calls / files
    // interleaved exactly as they were streamed.
    renderSegments(bubble, m, segs, files, { hideReasoning: hideDupReasoning });
  } else {
    // Legacy rows (or rows without a stored layout): thinking, text, files, tools.
    if (m.reasoning && !hideDupReasoning) {
      bubble.append(buildPersistedThinkingBox(m.reasoning));
    }

    if (m.content || !m.error) {
      const content = el('div', { class: 'content' });
      content.innerHTML = renderMarkdown(m.content || '');
      bubble.append(content);
    }

    if (files.length) bubble.append(fileChips(files));

    if (m.tool_calls) {
      for (const tc of parseToolCalls(m.tool_calls)) {
        appendToolToBubble(bubble, tc);
      }
    }
  }
  // Persisted failure reason: shown in the transcript (not just a transient
  // toast), so a reload still explains why the reply stopped. When the failed
  // reply is the last one, it also gets a Resume button: the server kept
  // whatever had already streamed, so the useful next step is to ask the model
  // to carry on from that point instead of starting the answer over.
  if (m.error) {
    const canResume = m.role === 'assistant' && isLast && !state.streaming;
    const box = el('div', { class: 'error-box', role: 'alert' },
      el('div', { class: 'error-text' }, m.error)
    );
    if (canResume) {
      box.append(
        el('div', { class: 'error-actions' },
          el('button', {
            class: 'btn btn-primary sm error-resume',
            title: 'Ask the model to continue this reply from where it stopped',
            onclick: async (e) => {
              const btn = e.currentTarget;
              btn.disabled = true;
              btn.textContent = 'Resuming…';
              // continueReply() re-enables the button by returning false when it
              // could not start, so a failed attempt is not a dead end.
              if (!(await continueReply())) {
                btn.disabled = false;
                btn.textContent = RESUME_LABEL;
              }
            }
          }, RESUME_LABEL)
        )
      );
    }
    bubble.append(box);
  }
  body.append(bubble);
  if (m.role === 'assistant') {
    const stats = el('div', { class: 'msg-stats' }, statsText(m));
    body.append(stats);
    // Expandable per-round token breakdown (processed / generated per part).
    if (m.prompt_tokens || m.completion_tokens || parseTokenDetail(m.token_detail).length) {
      body.append(
        el('details', { class: 'token-detail-wrap' },
          el('summary', {}, 'token breakdown'),
          tokenBreakdown(m))
      );
    }
    // Files this turn changed: show only once at the end of the turn (on the final assistant message),
    // not repeated after intermediate tool-call assistant steps.
    if (isLastAssistantInTurn(m)) {
      const userMsg = priorUserMessage(m);
      const changes = userMsg
        ? (renderIndex ? (renderIndex.fileChangesByMsgId.get(userMsg.id) || []) : (state.fileChanges || []).filter((c) => c.message_id === userMsg.id))
        : [];
      if (changes.length) body.append(fileChangeList(changes));
    }
  }
  wrap.append(body);
  return wrap;
}

/** `segments` is the ordered reply layout stored as JSON on assistant rows. */
function parseSegments(raw) {
  if (!raw) return [];
  try {
    const v = typeof raw === 'string' ? JSON.parse(raw) : raw;
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}

function parseToolCalls(raw) {
  if (!raw) return [];
  try {
    const v = typeof raw === 'string' ? JSON.parse(raw) : raw;
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}

function toolChip(tc) {
  const result = toolResultForCall(tc.id);
  const cancelled = result?.tool_cancelled === 1;
  const denied = !cancelled && typeof result?.content === 'string' && /^Tool (call )?denied|denied by you/i.test(result.content);
  let status = 'done';
  if (cancelled) status = 'cancelled';
  else if (denied) status = 'denied';
  return buildToolChip({
    id: tc.id,
    name: tc.function?.name || 'tool',
    argsText: prettyJson(tc.function?.arguments),
    status,
    resultText: result ? (result.content || '') : '',
    durationMs: result?.tool_duration_ms ?? null
  });
}

/**
 * Build the bubble contents in the exact order the events were streamed.
 * The row stores one reasoning string and one content string, so repeated
 * thinking/text segments render the whole string at the first occurrence and
 * later ones are skipped (a round's thinking/text is contiguous in practice).
 */
function renderSegments(bubble, m, segs, files, { hideReasoning = false } = {}) {
  const calls = new Map(parseToolCalls(m.tool_calls).map((tc) => [tc.id, tc]));
  let thinkDone = false;
  let textDone = false;
  const addThinking = () => {
    if (thinkDone || hideReasoning || !m.reasoning) return;
    thinkDone = true;
    bubble.append(buildPersistedThinkingBox(m.reasoning));
  };
  const addText = () => {
    if (textDone) return;
    textDone = true;
    const content = el('div', { class: 'content' });
    content.innerHTML = renderMarkdown(m.content || '');
    bubble.append(content);
  };
  for (const s of segs) {
    if (s.t === 'r') addThinking();
    else if (s.t === 't') addText();
    else if (s.t === 'tc') {
      const tc = calls.get(s.id);
      if (tc) appendToolToBubble(bubble, tc);
    } else if (s.t === 'f') {
      const f = files[s.i];
      if (f) bubble.append(fileChips([f]));
    }
  }
  // Defensive: anything the segments forgot still gets shown.
  addText();
  addThinking();
}

/** `files` is stored as JSON text on the message row. */
function parseFiles(raw) {
  if (!raw) return [];
  try {
    const v = typeof raw === 'string' ? JSON.parse(raw) : raw;
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}

/** Format a millisecond duration as h/m/s (e.g. "1h 04m 07s", "2m 05s", "8.3s"). */
function fmtDuration(ms) {
  if (!ms && ms !== 0) return '';
  const totalSec = ms / 1000;
  if (totalSec < 10) return `${totalSec.toFixed(1)}s`;
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = Math.floor(totalSec % 60);
  const pad = (n) => String(n).padStart(2, '0');
  if (h > 0) return `${h}h ${pad(m)}m ${pad(s)}s`;
  return `${m}m ${('0' + s).slice(-2)}s`;
}

/** Compact large token counts: 1234 -> "1.2k", 1234567 -> "1.23M". */
function fmtTokens(n) {
  if (n == null) return '?';
  if (n < 1000) return String(n);
  if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10000 ? 1 : 0)}k`;
  return `${(n / 1_000_000).toFixed(2)}M`;
}

/** Parse a stored token_detail blob (per API round). */
function parseTokenDetail(raw) {
  if (!raw) return [];
  try {
    const v = typeof raw === 'string' ? JSON.parse(raw) : raw;
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}

/** One line: how long, how fast, how many tokens. */
function statsText(m) {
  const bits = [];
  if (m.duration_ms) bits.push(`⏱ ${fmtDuration(m.duration_ms)}`);
  if (m.tg_tok_s) bits.push(`⚡ ${Number(m.tg_tok_s).toFixed(1)} tok/s gen`);
  if (m.pp_tok_s) bits.push(`📥 ${Number(m.pp_tok_s).toFixed(0)} tok/s prompt`);
  if (m.completion_tokens) bits.push(`${fmtTokens(m.prompt_tokens)} → ${fmtTokens(m.completion_tokens)} tok`);
  return bits.join('  ·  ');
}

/**
 * Detailed per-round token breakdown for an assistant message: one row per API
 * round (a "part" of the reply — model call, tool round, …), showing the prompt
 * tokens processed and completion tokens generated, plus a total.
 */
function tokenBreakdown(m) {
  const rounds = parseTokenDetail(m.token_detail);
  const box = el('div', { class: 'token-detail' });
  box.append(el('div', { class: 'td-head' }, '🔢 Token detail'));
  if (!rounds.length) {
    box.append(el('div', { class: 'td-empty muted' }, 'The server did not report per-round token counts for this reply.'));
    if (m.prompt_tokens || m.completion_tokens) {
      box.append(el('div', { class: 'td-total' }, `Total: ${fmtTokens(m.prompt_tokens)} prompt · ${fmtTokens(m.completion_tokens)} generated`));
    }
    return box;
  }
  const table = el('table', { class: 'td-table' });
  table.append(
    el('tr', {}, el('th', {}, 'Round'), el('th', {}, 'Prompt'), el('th', {}, 'Generated'), el('th', {}, 'Gen tok/s'))
  );
  for (const r of rounds) {
    // Prefer the server's own per-second rate (correct under speculative
    // decoding); fall back to computing from the reported ms.
    const tg = r.tg_s != null ? Number(r.tg_s).toFixed(1)
      : (r.predicted_ms > 0 && r.completion > 0 ? (r.completion / (r.predicted_ms / 1000)).toFixed(1) : '—');
    table.append(
      el('tr', {},
        el('td', {}, `#${r.r}`),
        el('td', {}, fmtTokens(r.prompt)),
        el('td', {}, fmtTokens(r.completion)),
        el('td', {}, tg))
    );
  }
  const tp = rounds.reduce((a, r) => a + (r.prompt || 0), 0);
  const tc = rounds.reduce((a, r) => a + (r.completion || 0), 0);
  table.append(
    el('tr', { class: 'td-sum' },
      el('td', {}, 'Total'), el('td', {}, fmtTokens(tp)), el('td', {}, fmtTokens(tc)), el('td', {}, ''))
  );
  box.append(table);
  return box;
}

const IMAGE_EXT_RE = /\.(png|jpe?g|gif|webp|bmp|svg|avif|ico)$/i;
const VIDEO_EXT_RE = /\.(mp4|m4v|webm|mov|mkv)$/i;
const AUDIO_EXT_RE = /\.(wav|mp3|ogg|oga|flac|m4a|aac|opus|weba)$/i;
const isImageFile = (f) => !!f && !f.dir && IMAGE_EXT_RE.test(f.name || '');
const isVideoFile = (f) => !!f && !f.dir && VIDEO_EXT_RE.test(f.name || '');
const isAudioFile = (f) => !!f && !f.dir && AUDIO_EXT_RE.test(f.name || '');

/** A produced audio file: inline audio player + filename + download link. */
function audioChip(f) {
  const inlineUrl = fileUrl(f.path, false);
  const dlUrl = fileUrl(f.path);
  return el('figure', { class: 'file-chip file-chip-audio', title: f.path || f.name },
    el('audio', { class: 'file-audio', src: inlineUrl, controls: true, preload: 'none' }),
    el('figcaption', {},
      el('span', {}, '🔊'),
      el('span', { class: 'file-chip-name' }, f.name),
      el('span', { class: 'file-chip-size' }, fmtSize(f.size)),
      el('a', { class: 'file-chip-dl', href: dlUrl, download: f.name, title: 'Download' }, '⬇ save')
    )
  );
}

/** A produced video file: inline player with dialog popup + download + SeedVR2 upscale buttons. */
function videoChip(f) {
  const inlineUrl = fileUrl(f.path, false);
  const dlUrl = fileUrl(f.path);
  return el('figure', {
    class: 'file-chip file-chip-video',
    title: `${f.path || f.name} — click to open in video dialog`,
    'data-video-src': inlineUrl,
    'data-video-dl': dlUrl,
    'data-video-name': f.name || 'video',
    'data-video-path': f.path || '',
    'data-video-size': f.size != null ? String(f.size) : ''
  },
    el('video', {
      class: 'file-video',
      src: inlineUrl,
      controls: true,
      preload: 'none'
    }),
    el('figcaption', {},
      el('span', { class: 'file-chip-name', title: 'Click to open video in dialog' }, f.name),
      el('span', { class: 'file-chip-size' }, fmtSize(f.size)),
      el('button', { type: 'button', class: 'file-chip-open', title: 'Open video in dialog window' }, '⛶ Open'),
      el('a', { class: 'file-chip-dl', href: dlUrl, download: f.name, title: 'Download' }, '⬇ save'),
      upscaleBtn(f, '3b'),
      upscaleBtn(f, '7b'),
      youtubeUploadBtn(f)
    )
  );
}

/** Button to open the YouTube upload dialog (uses Chrome with C:\AI\ChromeProfile). */
function youtubeUploadBtn(f) {
  const admin = !!state.currentUser?.is_admin;
  return el('button', {
    type: 'button',
    class: `img-upscale-btn yt-upload-btn${admin ? '' : ' hidden'}`,
    title: 'Upload this video to YouTube using Chrome (C:\\AI\\ChromeProfile)',
    onclick: (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      openYoutubeUploadDialog(f);
    }
  }, '▲ YouTube');
}

/** A produced image file: thumbnail that opens in the fullscreen lightbox. */
function imageChip(f) {
  return el('figure', { class: 'file-chip file-chip-image', title: f.path },
    el('img', {
      class: 'file-thumb',
      src: fileUrl(f.path, false),
      alt: f.name,
      loading: 'lazy',
      onerror: (e) => { e.target.closest('.file-chip-image')?.classList.add('thumb-broken'); }
    }),
    el('figcaption', {},
      el('span', { class: 'file-chip-name' }, f.name),
      el('span', { class: 'file-chip-size' }, fmtSize(f.size)),
      el('a', { class: 'file-chip-dl', href: fileUrl(f.path), download: f.name, title: 'Download' }, '⬇ save'),
      el('button', {
        class: 'file-chip-dl',
        type: 'button',
        title: 'Remember this image, face, or object in Persistent Memory',
        onclick: (ev) => {
          ev.preventDefault();
          ev.stopPropagation();
          rememberImageFromChat(f);
        }
      }, '🧠'),
      upscaleBtn(f, '3b'),
      upscaleBtn(f, '7b')
    )
  );
}

/**
 * Parse an SSE response stream from POST /fs/upscale and drive both the inline
 * upscale visual + 📺 Terminal button and the shared progress/terminal modal.
 */
async function readUpscaleSse(res, onEvent) {
  const reader = res.body.getReader();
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
      let data = {};
      try { data = JSON.parse(lines.join('\n')); } catch { data = { raw: lines.join('\n') }; }
      onEvent(event, data);
    }
  }
}

function updateUpscaleVisual(visualEl, termBtn, job) {
  if (!job) return;
  const pct = Math.max(0, Math.min(100, Math.round(Number(job.progress) || 0)));
  if (visualEl) {
    visualEl.classList.remove('is-done', 'is-cancelled', 'is-error');
    const fill = visualEl.querySelector('.upscale-live-fill');
    const pctEl = visualEl.querySelector('.upscale-live-pct');
    if (fill) fill.style.width = `${pct}%`;
    if (job.cancelled) {
      visualEl.classList.add('is-cancelled');
      if (pctEl) pctEl.textContent = 'Cancelled';
    } else if (job.error) {
      visualEl.classList.add('is-error');
      if (pctEl) pctEl.textContent = 'Error';
    } else if (job.done) {
      visualEl.classList.add('is-done');
      if (pctEl) pctEl.textContent = '100%';
    } else {
      if (pctEl) pctEl.textContent = `${pct}%`;
    }
  }
  if (termBtn) {
    termBtn.classList.remove('is-done', 'is-cancelled', 'is-error');
    if (job.cancelled) {
      termBtn.classList.add('is-cancelled');
      termBtn.textContent = '📺 Cancelled';
    } else if (job.error) {
      termBtn.classList.add('is-error');
      termBtn.textContent = '📺 Error';
    } else if (job.done) {
      termBtn.classList.add('is-done');
      termBtn.textContent = '📺 Done (100%)';
    } else if (pct > 0) {
      termBtn.textContent = `📺 Terminal (${pct}%)`;
    } else {
      termBtn.textContent = '📺 Terminal';
    }
  }
}

/**
 * ⬆ Upscale button: asks the server for a one-shot SeedVR2 2x upscale with
 * live SSE progress, an inline progress visual + 📺 Terminal button, and the
 * shared progress/terminal modal.
 */
function upscaleBtn(f, model) {
  const btn = el('button', {
    class: 'img-upscale-btn',
    title: model === '7b'
      ? 'Upscale 2x with SeedVR2 7B (slower, more detail)'
      : 'Upscale 2x with SeedVR2 3B',
    onclick: async (e) => {
      e.preventDefault();
      if (btn.disabled || !f.path || !state.currentId) return;
      const convId = state.currentId;
      const figure = btn.closest('.file-chip-image, .file-chip-video, .img-tile, .file-preview');
      const host = btn.parentElement;
      btn.disabled = true;
      const prev = btn.textContent;
      btn.textContent = `⬆ ${model}…`;

      const jobId = `upscale_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
      const isVid = isVideoFile(f);
      const toolName = isVid ? 'upscale_video' : 'upscale_image';
      const job = ensureVideoJob(jobId, toolName);
      job.stage = isVid ? '' : 'Preparing image upscale…';
      recordTerminalRunStart(job);
      job.cancelFn = () => api(`/conversations/${convId}/fs/upscale/cancel`, {
        method: 'POST',
        body: { job_id: jobId }
      });

      host?.querySelector('.upscale-live-visual')?.remove();
      host?.querySelector('.upscale-term-btn')?.remove();
      const visualEl = el('span', { class: 'upscale-live-visual', title: 'Upscaling progress' },
        el('span', { class: 'upscale-live-bar' }, el('span', { class: 'upscale-live-fill' })),
        el('span', { class: 'upscale-live-pct' }, '0%')
      );
      const termBtn = el('button', {
        class: 'upscale-term-btn',
        type: 'button',
        title: 'Show terminal output & progress',
        onclick: (ev) => {
          ev.preventDefault();
          ev.stopPropagation();
          openVideoProgressModal(jobId, { userInitiated: true });
        }
      }, '📺 Terminal');
      if (host) {
        host.append(visualEl, termBtn);
      }

      if (!job.userHidden) openVideoProgressModal(jobId);
      const upscaleTabOp = beginTabOp('Upscaling');

      try {
        const res = await fetch(`/api/conversations/${convId}/fs/upscale`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'text/event-stream'
          },
          body: JSON.stringify({ path: f.path, model, stream: true, job_id: jobId })
        });
        const ct = res.headers.get('content-type') || '';
        if (!res.ok) {
          const msg = await res.text();
          throw new Error(msg || `HTTP ${res.status}`);
        }
        if (!ct.includes('text/event-stream')) {
          const r = await res.json();
          job.done = true;
          job.progress = 100;
          job.stage = 'Completed';
          updateUpscaleVisual(visualEl, termBtn, job);
          if (activeVideoModalId === jobId && $('#dlg-video-progress')?.open) renderVideoProgressModal();
          applyUpscaled(figure, r);
          const dimInfo = r.width && r.height ? `${r.width}×${r.height}` : `${r.scale || 2}x`;
          toast(`Upscaled to ${fmtSize(r.size)} (${dimInfo}) with SeedVR2 ${model}.`);
          return;
        }

        let doneResult = null;
        let streamError = null;
        let wasCancelled = false;
        await readUpscaleSse(res, (event, d) => {
          if (event === 'tool_progress') {
            if (typeof d.progress === 'number' && !Number.isNaN(d.progress)) job.progress = d.progress;
            if (d.status) job.stage = d.status;
            else if (d.stage) job.stage = d.stage;
            if (d.step != null) job.step = d.step;
            if (d.total != null) job.total = d.total;
            if (d.job_id) job.jobId = d.job_id;
            appendVideoJobLogs(job, d.logs);
            updateUpscaleVisual(visualEl, termBtn, job);
            updateAppBusy();
            const dlg = $('#dlg-video-progress');
            if (!job.userHidden && !job.done && !job.cancelled && dlg && !dlg.open) {
              openVideoProgressModal(jobId);
            } else if (activeVideoModalId === jobId && dlg?.open) {
              renderVideoProgressModal();
            }
          } else if (event === 'done') {
            doneResult = d;
          } else if (event === 'cancelled') {
            wasCancelled = true;
          } else if (event === 'error') {
            streamError = d?.error || 'Upscale failed';
          }
        });

        if (wasCancelled) {
          job.done = true;
          job.cancelled = true;
          job.stage = 'Cancelled by user';
          if (!isVid) appendVideoJobLogs(job, ['[cancelled] Upscale cancelled by user.']);
          updateUpscaleVisual(visualEl, termBtn, job);
          if (activeVideoModalId === jobId && $('#dlg-video-progress')?.open) renderVideoProgressModal();
          toast('Upscale cancelled');
        } else if (streamError) {
          throw new Error(streamError);
        } else if (doneResult) {
          job.done = true;
          job.progress = 100;
          job.stage = 'Completed';
          job.durationMs = Date.now() - job.startedAt;
          updateUpscaleVisual(visualEl, termBtn, job);
          if (activeVideoModalId === jobId && $('#dlg-video-progress')?.open) renderVideoProgressModal();
          applyUpscaled(figure, doneResult);
          const dimInfo = doneResult.width && doneResult.height ? `${doneResult.width}×${doneResult.height}` : `${doneResult.scale || 2}x`;
          toast(`Upscaled to ${fmtSize(doneResult.size)} (${dimInfo}) with SeedVR2 ${model}.`);
        }
      } catch (err) {
        job.done = true;
        job.error = true;
        job.stage = 'Failed';
        if (!isVid) appendVideoJobLogs(job, [`[error] ${err?.message || err}`]);
        updateUpscaleVisual(visualEl, termBtn, job);
        if (activeVideoModalId === jobId && $('#dlg-video-progress')?.open) renderVideoProgressModal();
        toast(err.message || String(err), true);
      } finally {
        endTabOp(upscaleTabOp);
        btn.disabled = false;
        btn.textContent = prev;
      }
    }
  }, `⬆ ${model}`);
  return btn;
}

/** Point a rendered image or video figure at its upscaled result. */
function applyUpscaled(figure, r) {
  if (!figure) return;
  const img = figure.querySelector('img');
  if (img) { img.src = fileUrl(r.path, false); img.alt = r.name; }
  const vid = figure.querySelector('video');
  if (vid) { vid.src = fileUrl(r.path, false); vid.load(); }
  if (figure.classList.contains('file-chip-video')) {
    figure.dataset.videoSrc = fileUrl(r.path, false);
    figure.dataset.videoDl = fileUrl(r.path);
    figure.dataset.videoName = r.name || 'video';
    figure.dataset.videoPath = r.path || '';
    figure.dataset.videoSize = r.size != null ? String(r.size) : '';
    figure.title = `${r.path || r.name} — click to open in video dialog`;
  }
  const nameEl = figure.querySelector('.file-chip-name, .img-tile-name, .file-preview-head strong');
  if (nameEl) nameEl.textContent = r.name;
  const sizeEl = figure.querySelector('.file-chip-size');
  if (sizeEl) sizeEl.textContent = fmtSize(r.size);
  const dl = figure.querySelector('a.file-chip-dl') || (figure.classList.contains('file-preview') ? figure.querySelector('.file-preview-head a') : null);
  if (dl) { dl.href = fileUrl(r.path); dl.download = r.name; }
}

// ── Video player dialog state (opened by clicking any video in .file-chips) ──
const VIDEO_PLAYER = { items: [], index: 0 };

function readVideoChipItem(chipEl) {
  if (!chipEl) return null;
  const vid = chipEl.querySelector('video');
  const dl = chipEl.querySelector('a.file-chip-dl');
  const nameEl = chipEl.querySelector('.file-chip-name');
  const sizeEl = chipEl.querySelector('.file-chip-size');
  const src = chipEl.dataset.videoSrc || vid?.currentSrc || vid?.getAttribute('src') || '';
  const dlHref = chipEl.dataset.videoDl || dl?.getAttribute('href') || src;
  const name = chipEl.dataset.videoName || nameEl?.textContent?.trim() || dl?.getAttribute('download') || 'Video';
  const sizeText = chipEl.dataset.videoSize
    ? fmtSize(Number(chipEl.dataset.videoSize))
    : (sizeEl?.textContent?.trim() || '');
  const filePath = chipEl.dataset.videoPath || '';
  if (!src) return null;
  return { src, dlHref, name, sizeText, path: filePath, size: chipEl.dataset.videoSize ? Number(chipEl.dataset.videoSize) : null };
}

function showVideoDialogIndex(index, startTime = 0) {
  const dlg = $('#dlg-video-player');
  const videoEl = $('#vp-dlg-video');
  const titleEl = $('#vp-dlg-title');
  const counterEl = $('#vp-dlg-counter');
  const sizeEl = $('#vp-dlg-size');
  const dlEl = $('#vp-dlg-dl');
  const prevBtn = $('#vp-dlg-prev');
  const nextBtn = $('#vp-dlg-next');
  const item = VIDEO_PLAYER.items[index];
  if (!dlg || !videoEl || !item) return;

  VIDEO_PLAYER.index = index;
  const n = VIDEO_PLAYER.items.length;
  if (titleEl) {
    titleEl.textContent = item.name;
    titleEl.title = item.name;
  }
  if (counterEl) {
    counterEl.textContent = n > 1 ? `${index + 1} / ${n}` : '';
    counterEl.classList.toggle('hidden', n < 2);
  }
  if (sizeEl) {
    sizeEl.textContent = item.sizeText || '';
    sizeEl.classList.toggle('hidden', !item.sizeText);
  }
  if (dlEl) {
    dlEl.href = item.dlHref || item.src;
    dlEl.download = item.name || 'video.mp4';
  }
  const ytEl = $('#vp-dlg-yt');
  if (ytEl) {
    ytEl.classList.toggle('hidden', !state.currentUser?.is_admin || !item.path);
    ytEl.onclick = (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      openYoutubeUploadDialog({ path: item.path, name: item.name, size: item.size });
    };
  }
  if (prevBtn) prevBtn.classList.toggle('hidden', n < 2);
  if (nextBtn) nextBtn.classList.toggle('hidden', n < 2);

  videoEl.pause();
  videoEl.src = item.src;
  const seekTo = Number.isFinite(Number(startTime)) && Number(startTime) > 0 ? Number(startTime) : 0;
  const startPlayback = () => {
    if (seekTo > 0) {
      try { videoEl.currentTime = seekTo; } catch { /* ignore */ }
    }
    videoEl.play().catch(() => { /* autoplay may be blocked until user clicks play */ });
  };
  if (seekTo > 0) {
    videoEl.addEventListener('loadedmetadata', startPlayback, { once: true });
  }
  videoEl.load();
  if (!dlg.open) dlg.showModal();
  if (seekTo === 0) startPlayback();
}

function openVideoDialog(items, index = 0, startTime = 0) {
  if (!Array.isArray(items) || !items.length) return;
  VIDEO_PLAYER.items = items;
  const safeIdx = Math.max(0, Math.min(items.length - 1, Number(index) || 0));
  showVideoDialogIndex(safeIdx, startTime);
}

function stepVideoDialog(delta) {
  const n = VIDEO_PLAYER.items.length;
  if (n < 2) return;
  showVideoDialogIndex((VIDEO_PLAYER.index + delta + n) % n, 0);
}

// ── Lightbox state: the group of images the viewer is currently paging ──
const LIGHTBOX = { items: [], index: 0 };

function lightboxShow(index) {
  const lb = $('#dlg-lightbox');
  const img = $('#lightbox-img');
  const cap = $('#lightbox-caption');
  const item = LIGHTBOX.items[index];
  if (!item) return;
  LIGHTBOX.index = index;
  img.src = item.src;
  img.alt = item.alt || 'image';
  const n = LIGHTBOX.items.length;
  if (cap) cap.textContent = n > 1 ? `${index + 1} / ${n}  ·  ${item.alt || 'image'}` : (item.alt || '');
  const nav = $('#lightbox-nav');
  if (nav) nav.classList.toggle('hidden', n < 2);
  lb.showModal();
}

function lightboxStep(delta) {
  const n = LIGHTBOX.items.length;
  if (n < 2) return;
  lightboxShow((LIGHTBOX.index + delta + n) % n);
}

/** A clickable grid of thumbnails; the whole group pages in the lightbox. */
/** One thumbnail tile used inside the live gallery. */
function imageTile(f) {
  return el('figure', { class: 'img-tile', title: f.path || f.name },
    el('img', {
      src: fileUrl(f.path, false),
      alt: f.name,
      loading: 'lazy',
      onerror: (e) => { e.target.closest('.img-tile')?.classList.add('thumb-broken'); }
    }),
    el('figcaption', {},
      el('span', { class: 'img-tile-name' }, f.name),
      upscaleBtn(f, '3b'),
      upscaleBtn(f, '7b')
    )
  );
}

/**
 * Fold one produced file into the live reply. Images accumulate into a single
 * gallery container so several pictures render as one grid (each clickable)
 * instead of a stack of one-image chips; non-images stay as plain chips.
 */
function appendLiveFile(bubble, r, d) {
  if (!isImageFile(d)) {
    const chips = fileChips([d]);
    bubble.append(chips);
    observeLazyMedia(chips);
    return;
  }
  if (!r.liveImages) {
    const box = el('div', { class: 'img-gallery' });
    const title = el('div', { class: 'img-gallery-title' });
    const grid = el('div', { class: 'img-gallery-grid' });
    box.append(title, grid);
    bubble.append(box);
    r.liveImages = { box, title, grid, count: 0 };
  }
  r.liveImages.count += 1;
  r.liveImages.title.textContent = `🖼 ${r.liveImages.count} image${r.liveImages.count > 1 ? 's' : ''}`;
  r.liveImages.grid.append(imageTile(d));
}

/** A clickable grid of thumbnails; the whole group pages in the lightbox. */
function imageGallery(images) {
  const box = el('div', { class: 'img-gallery' });
  box.append(el('div', { class: 'img-gallery-title' }, `🖼 ${images.length} images`));
  const grid = el('div', { class: 'img-gallery-grid' });
  for (const f of images) {
    grid.append(
      el('figure', { class: 'img-tile', title: f.path || f.name },
        el('img', {
          src: fileUrl(f.path, false),
          alt: f.name,
          loading: 'lazy',
          onerror: (e) => { e.target.closest('.img-tile')?.classList.add('thumb-broken'); }
        }),
        el('figcaption', {},
          el('span', { class: 'img-tile-name' }, f.name),
          upscaleBtn(f, '3b'),
          upscaleBtn(f, '7b')
        )
      )
    );
  }
  box.append(grid);
  return box;
}

function fileChips(files) {
  const box = el('div', { class: 'file-chips' });
  const images = files.filter(isImageFile);
  const videos = files.filter(isVideoFile);
  const audios = files.filter(isAudioFile);
  const others = files.filter((f) => !isImageFile(f) && !isVideoFile(f) && !isAudioFile(f));

  // Several pictures read better as one grid than as a stack of chips.
  if (images.length > 1) box.append(imageGallery(images));
  else if (images.length === 1) box.append(imageChip(images[0]));

  for (const f of videos) box.append(videoChip(f));
  for (const f of audios) box.append(audioChip(f));

  for (const f of others) {
    const chip = el('span', {
      class: 'file-chip is-clickable',
      role: 'button',
      tabindex: '0',
      title: `${f.path || f.name} — click to ${f.dir ? 'open folder' : 'open in editor'}`,
      onclick: (ev) => {
        if (ev.target.closest('a.file-chip-dl, button')) return;
        openFileInEditorDialog(f);
      },
      onkeydown: (ev) => {
        if (ev.key === 'Enter' || ev.key === ' ') {
          ev.preventDefault();
          openFileInEditorDialog(f);
        }
      }
    },
      el('span', {}, f.dir ? '📁' : '📄'),
      el('span', { class: 'file-chip-name' }, f.name),
      f.dir ? null : el('span', { class: 'file-chip-size' }, fmtSize(f.size)),
      f.dir
        ? el('a', { class: 'file-chip-dl', href: folderZipUrl(f.path), download: `${f.name}.zip`, title: `Download "${f.name}" folder as .zip`, onclick: (ev) => ev.stopPropagation() }, '⬇ zip')
        : el('a', { class: 'file-chip-dl', href: fileUrl(f.path), download: f.name, title: 'Download', onclick: (ev) => ev.stopPropagation() }, '⬇ save')
    );
    box.append(chip);
  }
  return box;
}

function prettyJson(v) {
  if (typeof v !== 'string') return JSON.stringify(v ?? {}, null, 2);
  try {
    return JSON.stringify(JSON.parse(v), null, 2);
  } catch {
    return v;
  }
}

/** Find the tool name that a stored tool-result message belongs to. */
function toolNameForCall(callId) {
  if (!callId) return 'tool result';
  for (const m of state.messages) {
    if (!m.tool_calls) continue;
    try {
      const tcs = JSON.parse(m.tool_calls);
      const hit = tcs.find((t) => t.id === callId);
      if (hit) return hit.function?.name || 'tool';
    } catch { /* ignore */ }
  }
  return 'tool result';
}

/** The stored tool-result row (if any) for a call id — merged into its chip. */
function toolResultForCall(callId) {
  if (!callId) return null;
  if (renderIndex) return renderIndex.toolResultByCallId.get(callId) || null;
  return state.messages.find((m) => m.role === 'tool' && m.tool_call_id === callId) || null;
}

/** Compact duration for a tool call: ms under a second, else s/m/h. */
function fmtToolDuration(ms) {
  if (ms == null || Number.isNaN(ms)) return '';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60000) return `${(ms / 1000).toFixed(1)}s`;
  return fmtDuration(ms);
}

/**
 * Build a compact, expandable tool chip. A single line shows the tool name,
 * a status (running / done+duration / cancelled / denied) and, while running,
 * a Cancel button. Clicking the line expands to reveal the arguments and the
 * merged result — no separate result chip.
 *
 * @param {{id,name,argsText,status,resultText,durationMs,cancelled,denied,showCancel}} o
 */
function isQuestionTool(name) {
  return name === 'ask_question' || name === 'AskUserQuestion' || name === 'ask_user_question';
}

function isSubagentTool(name) {
  return name === 'subagent__run_task';
}

function isPlanTool(name) {
  return name === 'subagent__plan_tasks';
}

function getOrCreateTaskRoadmapCard(bubble, initialTasks = []) {
  let card = document.querySelector('#messages .task-roadmap-card') || (bubble ? bubble.querySelector('.task-roadmap-card') : null);
  if (card) {
    if (Array.isArray(initialTasks) && initialTasks.length) {
      updateTaskPlanCard(card, initialTasks);
    }
    return card;
  }
  card = el('div', { class: 'tool-chip task-roadmap-card' });
  const head = el('div', { class: 'trc-head' },
    el('div', { class: 'trc-title' }, el('span', {}, '📋'), el('strong', {}, 'Task Breakdown & Execution')),
    el('span', { class: 'trc-count' }, '0 steps')
  );
  const list = el('div', { class: 'trc-list' });
  const progressWrap = el('div', { class: 'trc-progress-wrap' },
    el('div', { class: 'trc-progress-bar' },
      el('div', { class: 'trc-progress-fill', style: 'width: 0%;' })
    ),
    el('div', { class: 'trc-progress-meta' },
      el('span', { class: 'trc-progress-text' }, '0 of 0 completed (0%)')
    )
  );
  card.append(head, list, progressWrap);
  bubble.append(card);
  if (Array.isArray(initialTasks) && initialTasks.length) {
    updateTaskPlanCard(card, initialTasks);
  }
  return card;
}

function updateTaskPlanCard(card, tasks) {
  if (!card || !Array.isArray(tasks)) return;
  const list = card.querySelector('.trc-list');
  const countEl = card.querySelector('.trc-count');
  if (!list) return;

  for (let i = 0; i < tasks.length; i++) {
    const t = tasks[i];
    const stepId = String(t.id || ('step_' + (i + 1)));
    let item = list.querySelector(`.trc-step-item[data-step-id="${stepId}"]`);
    if (!item) {
      item = createStepItemElement(t, i + 1);
      list.append(item);
    } else {
      const titleEl = item.querySelector('.trc-step-title');
      if (titleEl && t.title) titleEl.textContent = t.title;
      const descEl = item.querySelector('.trc-step-desc');
      if (descEl && t.description) descEl.textContent = t.description;
    }
  }

  const allItems = list.querySelectorAll('.trc-step-item');
  if (countEl) countEl.textContent = allItems.length + ' step' + (allItems.length === 1 ? '' : 's');
  updateTaskRoadmapProgress(card);
}

function createStepItemElement(t, num) {
  const stepId = String(t.id || ('step_' + num));
  const item = el('details', { class: 'trc-step-item', 'data-step-id': stepId });
  if (t.callId) item.dataset.callId = t.callId;

  const cancelBtn = el('button', {
    type: 'button',
    class: 'tool-cancel trc-cancel-btn hidden',
    title: 'Cancel this sub-agent task',
    onclick: (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      const callId = item.dataset.callId;
      if (callId) cancelToolCall(callId, cancelBtn);
    }
  }, 'cancel');

  const statusBadge = el('span', { class: 'trc-step-status pending' }, 'Pending');

  const summary = el('summary', { class: 'trc-step-summary' },
    el('span', { class: 'trc-chevron' }, '▸'),
    el('span', { class: 'trc-step-num' }, num + '.'),
    el('span', { class: 'trc-step-title' }, t.title || ('Step ' + num)),
    statusBadge,
    cancelBtn
  );

  const body = el('div', { class: 'trc-step-body' });
  if (t.description) {
    body.append(el('div', { class: 'trc-step-desc' }, t.description));
  }

  const metaRow = el('div', { class: 'subagent-meta hidden' });
  body.append(metaRow);

  const feed = el('details', { class: 'subagent-feed' },
    el('summary', {}, 'Live Activity & Thoughts'),
    el('div', { class: 'subagent-feed-body' })
  );
  body.append(feed);

  const filesEdited = el('div', { class: 'trc-files-edited hidden' },
    el('span', { class: 'trc-files-label' }, '📁 Files Edited:'),
    el('div', { class: 'trc-files-list', style: 'display:flex;flex-wrap:wrap;gap:4px;' })
  );
  body.append(filesEdited);

  const summaryBox = el('div', { class: 'trc-summary-box hidden' },
    el('div', { class: 'subagent-summary-label' }, 'Summary of Work Done:'),
    el('div', { class: 'trc-summary-content' })
  );
  body.append(summaryBox);

  item.append(summary, body);
  return item;
}

function setStepSubagentStart(card, d) {
  if (!card) return;
  const list = card.querySelector('.trc-list');
  if (!list) return;

  let step = d.call_id ? list.querySelector(`.trc-step-item[data-call-id="${d.call_id}"]`) : null;
  if (!step) {
    const normTitle = (d.title || '').toLowerCase().trim();
    const items = list.querySelectorAll('.trc-step-item');
    for (const it of items) {
      const itTitle = (it.querySelector('.trc-step-title')?.textContent || '').toLowerCase().trim();
      if (!it.dataset.callId && normTitle && (itTitle.includes(normTitle) || normTitle.includes(itTitle))) {
        step = it;
        break;
      }
    }
  }
  if (!step) {
    step = list.querySelector('.trc-step-item:not(.is-done):not(.is-running):not(.is-cancelled)');
  }
  if (!step) {
    const stepCount = list.querySelectorAll('.trc-step-item').length;
    step = createStepItemElement({ id: 'step_' + (stepCount + 1), title: d.title || ('Step ' + (stepCount + 1)) }, stepCount + 1);
    list.append(step);
    const countEl = card.querySelector('.trc-count');
    if (countEl) countEl.textContent = (stepCount + 1) + ' step' + (stepCount === 0 ? '' : 's');
  }

  if (d.call_id) step.dataset.callId = d.call_id;
  step.classList.remove('is-done', 'is-cancelled');
  step.classList.add('is-running');
  step.open = true;
  step.dataset.startedAt = String(Number(d.started_at) || Number(step.dataset.startedAt) || Date.now());
  bumpElapsedTicker();

  const statusBadge = step.querySelector('.trc-step-status');
  if (statusBadge) {
    statusBadge.className = 'trc-step-status running';
    statusBadge.textContent = '⏳ running…';
  }

  const cancelBtn = step.querySelector('.trc-cancel-btn');
  if (cancelBtn) {
    cancelBtn.classList.remove('hidden');
    cancelBtn.disabled = false;
    cancelBtn.textContent = 'cancel';
    cancelBtn.onclick = (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      if (d.call_id) cancelToolCall(d.call_id, cancelBtn);
    };
  }

  const titleEl = step.querySelector('.trc-step-title');
  if (titleEl && d.title) titleEl.textContent = d.title;

  const metaRow = step.querySelector('.subagent-meta');
  if (metaRow) {
    metaRow.innerHTML = '';
    if (d.workspace) metaRow.append(el('span', { class: 'subagent-pill' }, '📁 ' + escapeHtml(d.workspace)));
    if (d.tools?.length) metaRow.append(el('span', { class: 'subagent-pill' }, '🛠️ ' + d.tools.join(', ')));
    metaRow.classList.toggle('hidden', !d.workspace && (!d.tools || !d.tools.length));
  }

  const feed = step.querySelector('.subagent-feed');
  if (feed) feed.open = true;

  updateTaskRoadmapProgress(card);
}

function appendSubagentThought(card, callId, text) {
  if (!card || !text) return;
  let step = callId ? card.querySelector(`.trc-step-item[data-call-id="${callId}"]`) : null;
  if (!step) {
    step = card.querySelector('.trc-step-item.is-running') || card.querySelector('.trc-step-item:not(.is-done)');
  }
  if (!step) return;
  const feed = step.querySelector('.subagent-feed');
  if (feed) feed.open = true;
  const feedBody = step.querySelector('.subagent-feed-body');
  if (!feedBody) return;
  let thoughtEl = feedBody.querySelector('.subagent-thought:last-child');
  if (!thoughtEl) {
    thoughtEl = el('div', { class: 'subagent-thought' });
    feedBody.append(thoughtEl);
  }
  thoughtEl.textContent += text;
  feedBody.scrollTop = feedBody.scrollHeight;
}

function appendSubagentToolCall(card, callId, d) {
  if (!card || !d) return;
  let step = callId ? card.querySelector(`.trc-step-item[data-call-id="${callId}"]`) : null;
  if (!step) {
    step = card.querySelector('.trc-step-item.is-running') || card.querySelector('.trc-step-item:not(.is-done)');
  }
  if (!step) return;
  const feed = step.querySelector('.subagent-feed');
  if (feed) feed.open = true;
  const feedBody = step.querySelector('.subagent-feed-body');
  if (!feedBody) return;
  const item = el('div', { class: 'subagent-tool-item', 'data-tool-id': d.tool_call_id },
    el('div', { class: 'subagent-tool-head' },
      el('span', {}, '⚡ ' + d.name),
      el('span', { class: 'muted' }, 'running…')
    )
  );
  feedBody.append(item);
  feedBody.scrollTop = feedBody.scrollHeight;
}

function updateSubagentToolResult(card, callId, d) {
  if (!card || !d) return;
  let step = callId ? card.querySelector(`.trc-step-item[data-call-id="${callId}"]`) : null;
  if (!step) {
    step = card.querySelector('.trc-step-item.is-running') || card.querySelector('.trc-step-item:not(.is-done)');
  }
  if (!step) return;
  const item = step.querySelector(`.subagent-tool-item[data-tool-id="${d.tool_call_id}"]`);
  if (!item) return;
  const head = item.querySelector('.subagent-tool-head span:last-child');
  if (head) head.textContent = 'done (' + Math.round(d.duration_ms || 0) + 'ms)';
  const out = typeof d.result === 'string' ? d.result : JSON.stringify(d.result, null, 2);
  const resEl = el('div', { class: 'subagent-tool-res' }, out.slice(0, 400) + (out.length > 400 ? '…' : ''));
  item.append(resEl);
  const feedBody = step.querySelector('.subagent-feed-body');
  if (feedBody) feedBody.scrollTop = feedBody.scrollHeight;
}

function setStepSubagentDone(card, d) {
  if (!card) return;
  let step = d.call_id ? card.querySelector(`.trc-step-item[data-call-id="${d.call_id}"]`) : null;
  if (!step) {
    step = card.querySelector('.trc-step-item.is-running') || card.querySelector('.trc-step-item:not(.is-done)');
  }
  if (!step) return;

  step.classList.remove('is-running');
  delete step.dataset.startedAt;
  const isCancelled = !!d.cancelled;
  if (isCancelled) {
    step.classList.add('is-cancelled');
  } else {
    step.classList.add('is-done');
  }

  const cancelBtn = step.querySelector('.trc-cancel-btn');
  if (cancelBtn) cancelBtn.classList.add('hidden');

  const statusBadge = step.querySelector('.trc-step-status');
  if (statusBadge) {
    if (isCancelled) {
      statusBadge.className = 'trc-step-status cancelled';
      statusBadge.textContent = '✕ cancelled';
    } else {
      statusBadge.className = 'trc-step-status done';
      statusBadge.textContent = d.duration_ms != null ? '✓ done (' + fmtToolDuration(d.duration_ms) + ')' : '✓ done';
    }
  }

  const feed = step.querySelector('.subagent-feed');
  if (feed) feed.open = false;

  // Files edited
  if (Array.isArray(d.files_modified) && d.files_modified.length) {
    const filesSection = step.querySelector('.trc-files-edited');
    const filesList = step.querySelector('.trc-files-list');
    if (filesSection && filesList) {
      filesList.innerHTML = '';
      for (const f of d.files_modified) {
        filesList.append(el('span', { class: 'trc-file-pill' }, f));
      }
      filesSection.classList.remove('hidden');
    }
  }

  // Summary of work done
  if (d.summary) {
    const summaryBox = step.querySelector('.trc-summary-box');
    const summaryContent = step.querySelector('.trc-summary-content');
    if (summaryBox && summaryContent) {
      summaryContent.innerHTML = renderMarkdown(d.summary);
      summaryBox.classList.remove('hidden');
    }
  }

  updateTaskRoadmapProgress(card);
}

function updateTaskRoadmapProgress(card) {
  if (!card) return;
  const items = Array.from(card.querySelectorAll('.trc-step-item'));
  const total = items.length;
  if (total === 0) return;

  const doneCount = items.filter((it) => it.classList.contains('is-done')).length;
  const runningCount = items.filter((it) => it.classList.contains('is-running')).length;
  const cancelledCount = items.filter((it) => it.classList.contains('is-cancelled')).length;

  const pct = Math.round((doneCount / total) * 100);
  const fill = card.querySelector('.trc-progress-fill');
  if (fill) fill.style.width = pct + '%';

  const textEl = card.querySelector('.trc-progress-text');
  if (textEl) {
    if (runningCount > 0) {
      const runningIdx = items.findIndex((it) => it.classList.contains('is-running')) + 1;
      textEl.textContent = `${doneCount} of ${total} completed (${pct}%) · Step ${runningIdx} running…`;
    } else if (doneCount === total && total > 0) {
      textEl.textContent = `All ${total} tasks completed (100%) ✓`;
    } else if (cancelledCount > 0) {
      textEl.textContent = `${doneCount} of ${total} completed (${pct}%) · ${cancelledCount} cancelled`;
    } else {
      textEl.textContent = `${doneCount} of ${total} completed (${pct}%)`;
    }
  }
}

function attachSubagentToPlanCard(card, tc) {
  if (!card || !tc) return;
  const result = toolResultForCall(tc.id);
  let args = {};
  try {
    args = JSON.parse(tc.function?.arguments || '{}');
  } catch {}

  const title = args.title || 'Sub-agent task';
  const task = args.task || '';
  const workspace = args.workspace || '';
  const tools = Array.isArray(args.tools) ? args.tools : [];

  let summary = '';
  let filesModified = [];
  const isCancelled = result?.tool_cancelled === 1;

  if (result && result.content) {
    const raw = result.content;
    summary = raw;
    const filesMatch = /\*\*Files Edited\*\*:\s*([^\n\r]+)/i.exec(raw);
    if (filesMatch && filesMatch[1] && !filesMatch[1].toLowerCase().includes('none')) {
      const rawFiles = filesMatch[1].split(',').map((s) => s.replace(/[`*]/g, '').trim()).filter(Boolean);
      filesModified = rawFiles;
    }
    const summaryMatch = /\*\*Summary of Work Done\*\*:\s*([\s\S]*)$/i.exec(raw);
    if (summaryMatch && summaryMatch[1]) {
      summary = summaryMatch[1].trim();
    }
  }

  setStepSubagentStart(card, {
    call_id: tc.id,
    title,
    task,
    workspace,
    tools
  });

  setStepSubagentDone(card, {
    call_id: tc.id,
    title,
    summary,
    files_modified: filesModified,
    duration_ms: result?.tool_duration_ms ?? null,
    cancelled: isCancelled
  });
}

function appendToolToBubble(bubble, tc) {
  if (!tc) return;
  const name = tc.function?.name || '';
  if (isPlanTool(name) || isSubagentTool(name)) {
    const card = getOrCreateTaskRoadmapCard(bubble);
    if (isPlanTool(name)) {
      let tasks = [];
      try {
        const parsed = JSON.parse(tc.function?.arguments || '{}');
        if (Array.isArray(parsed?.tasks)) tasks = parsed.tasks;
      } catch {}
      if (tasks.length) updateTaskPlanCard(card, tasks);
    } else if (isSubagentTool(name)) {
      attachSubagentToPlanCard(card, tc);
    }
  } else {
    bubble.append(toolChip(tc));
  }
}

function buildTaskPlanWidget(o) {
  const dummy = el('div');
  return getOrCreateTaskRoadmapCard(dummy, []);
}

function buildSubagentWidget(o) {
  const dummy = el('div');
  return getOrCreateTaskRoadmapCard(dummy, []);
}

function formatCleanAnswer(text) {
  if (!text) return '';
  if (typeof text !== 'string') text = JSON.stringify(text);
  const colonMatch = /:\s*([^\n\r]+)$/m.exec(text.trim());
  if (colonMatch && colonMatch[1]) {
    return colonMatch[1].trim();
  }
  let clean = text.replace(/^User answered the question\(s\):\s*/i, '').trim();
  clean = clean.replace(/^-\s*[^:]+:\s*/m, '').trim();
  return clean || text;
}

function updateChatQuestionWidget(widget, d) {
  if (!widget) return;
  let qObj = null;
  try {
    const rawArgs = d.arguments;
    const parsed = typeof rawArgs === 'string' ? JSON.parse(rawArgs) : rawArgs;
    if (parsed) {
      if (Array.isArray(parsed.questions) && parsed.questions.length) qObj = parsed.questions[0];
      else if (parsed.question) qObj = parsed;
    }
  } catch {}

  if (qObj) {
    const titleEl = widget.querySelector('.cqc-title strong');
    if (titleEl && qObj.header) titleEl.textContent = qObj.header;
    const qEl = widget.querySelector('.cqc-question');
    if (qEl && qObj.question) qEl.textContent = qObj.question;
    const actions = widget.querySelector('.cqc-actions');
    if (actions && !widget.classList.contains('is-done') && !widget.classList.contains('is-cancelled')) {
      actions.classList.remove('hidden');
    }

    let optsWrap = widget.querySelector('.cqc-options-preview');
    if (qObj.options && Array.isArray(qObj.options) && qObj.options.length) {
      if (!optsWrap) {
        optsWrap = el('div', { class: 'cqc-options-preview' });
        widget.insertBefore(optsWrap, widget.querySelector('.cqc-result'));
      }
      optsWrap.innerHTML = '';
      for (const opt of qObj.options) {
        const lbl = typeof opt === 'string' ? opt : opt.label;
        if (lbl) optsWrap.append(el('span', { class: 'cqc-option-pill' }, lbl));
      }
    }
  }
}

function buildChatQuestionWidget(o) {
  const wrap = el('div', { class: 'tool-chip chat-question-card' });
  if (o.id) wrap.dataset.callId = o.id;

  let qObj = null;
  try {
    const rawArgs = o.argsText || o.arguments;
    const parsed = typeof rawArgs === 'string' ? JSON.parse(rawArgs) : rawArgs;
    if (parsed) {
      if (Array.isArray(parsed.questions) && parsed.questions.length) qObj = parsed.questions[0];
      else if (parsed.question) qObj = parsed;
    }
  } catch {}

  const qText = qObj?.question || 'The assistant has a question for you:';
  const headerText = qObj?.header || 'Question from Assistant';

  const head = el('div', { class: 'cqc-head' },
    el('div', { class: 'cqc-title' },
      el('span', { class: 'q-ico' }, '💬'),
      el('strong', {}, headerText)
    ),
    el('span', { class: 'tool-status muted' }, 'waiting for answer…')
  );
  wrap.append(head);

  const body = el('div', { class: 'cqc-question' }, qText);
  wrap.append(body);

  if (qObj?.options && Array.isArray(qObj.options) && qObj.options.length) {
    const optsWrap = el('div', { class: 'cqc-options-preview' });
    for (const opt of qObj.options) {
      const lbl = typeof opt === 'string' ? opt : opt.label;
      if (lbl) optsWrap.append(el('span', { class: 'cqc-option-pill' }, lbl));
    }
    wrap.append(optsWrap);
  }

  const resultEl = el('div', { class: 'cqc-result hidden' });
  wrap.append(resultEl);

  const answerBtn = el('button', {
    type: 'button',
    class: 'btn btn-primary sm',
    onclick: (e) => {
      e.preventDefault();
      if (activeQuestionMeta && (activeQuestionMeta.toolCallId === o.id || activeQuestionMeta.id === o.id)) {
        openQuestionDialog(activeQuestionMeta);
      } else {
        openQuestionDialog({
          id: o.id,
          conversationId: state.currentId,
          toolCallId: o.id,
          questions: qObj ? [qObj] : [{ question: qText }]
        });
      }
    }
  }, '💬 Answer Question');

  const cancelBtn = el('button', {
    type: 'button',
    class: 'btn sm',
    onclick: async (e) => {
      e.preventDefault();
      cancelBtn.disabled = true;
      cancelBtn.textContent = 'Skipping…';
      try {
        await api('/questions/' + encodeURIComponent(o.id) + '/cancel', { method: 'POST', body: { reason: 'User skipped question.' } });
      } catch {}
      applyChatQuestionState(wrap, { status: 'cancelled' });
      closeQuestionDialog();
    }
  }, 'Skip');

  const actions = el('div', { class: 'cqc-actions' }, answerBtn, cancelBtn);
  if (!qObj) actions.classList.add('hidden');
  wrap.append(actions);

  applyChatQuestionState(wrap, o);
  return wrap;
}

function applyChatQuestionState(widget, o) {
  if (!widget) return;
  const status = widget.querySelector('.tool-status');
  const actions = widget.querySelector('.cqc-actions');
  const result = widget.querySelector('.cqc-result');

  widget.classList.remove('is-running', 'is-done', 'is-cancelled', 'is-denied');
  if (o.status === 'running') {
    widget.classList.add('is-running');
    if (status) status.textContent = 'waiting for your answer…';
    if (actions) actions.classList.remove('hidden');
    if (result) result.classList.add('hidden');
  } else if (o.status === 'cancelled') {
    widget.classList.add('is-cancelled');
    if (status) status.textContent = 'skipped';
    if (actions) actions.classList.add('hidden');
    if (result) {
      result.innerHTML = '<span class="cqc-result-label" style="color:var(--danger, #e53e3e);">✕ Skipped:</span> <span class="cqc-result-val">Question skipped by user</span>';
      result.classList.remove('hidden');
    }
  } else {
    widget.classList.add('is-done');
    if (status) status.textContent = 'answered';
    if (actions) actions.classList.add('hidden');
    if (result) {
      const clean = formatCleanAnswer(o.resultText);
      if (clean) {
        result.innerHTML = '<span class="cqc-result-label">✓ Your Answer:</span> <strong class="cqc-result-val">' + escapeHtml(clean) + '</strong>';
        result.classList.remove('hidden');
      }
    }
  }
}

const VIDEO_PROGRESS_TOOLS = new Set([
  'generate_video', 'edit_video', 'upscale_video', 'process_video_batch', 'process_long_video',
  'generate_image', 'edit_image', 'upscale_image', 'generate_images_batch',
  'create_character_sheet', 'create_object_sheet', 'create_location_sheet',
  'create_audio_asset', 'generate_shots', 'assemble_final_video'
]);
const videoJobs = new Map();
let activeVideoModalId = null;
const TERMINAL_LOG_LIMIT = 5000;
const sharedTerminalLogs = [];
let sharedTerminalCleared = false;
let sharedTerminalVersion = 0;
let vpRenderRaf = 0;

/** Coalesce rapid terminal/progress updates to at most one DOM paint per frame. */
function scheduleVideoProgressRender() {
  if (vpRenderRaf) return;
  vpRenderRaf = requestAnimationFrame(() => {
    vpRenderRaf = 0;
    if (activeVideoModalId && $('#dlg-video-progress')?.open) {
      renderVideoProgressModal();
    }
  });
}

const TERMINAL_LOG_TS_RE = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}\b/;

function formatTerminalRunTime(ts) {
  const d = new Date(Number(ts) || Date.now());
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

const VIDEO_GEN_TOOLS = new Set([
  'generate_video', 'edit_video', 'upscale_video', 'process_video_batch',
  'process_long_video', 'merge_videos', 'generate_shots'
]);

function isVideoGenTool(name) {
  const s = String(name || '');
  const base = s.includes('__') ? s.split('__').pop() : s;
  return VIDEO_GEN_TOOLS.has(base);
}

function recordTerminalRunStart(job) {
  if (!job || job.isLlmTerminal || job.runHeaderLogged || isVideoGenTool(job.tool)) return;
  job.runHeaderLogged = true;
  if (sharedTerminalLogs.length > 0) {
    sharedTerminalLogs.push(`─── [${formatTerminalRunTime(job.startedAt)}] ${formatVideoToolTitle(job.tool)} ───`);
    if (sharedTerminalLogs.length > TERMINAL_LOG_LIMIT) {
      sharedTerminalLogs.splice(0, sharedTerminalLogs.length - TERMINAL_LOG_LIMIT);
    }
    sharedTerminalVersion++;
  }
}

function isVideoProgressTool(name) {
  const s = String(name || '');
  const base = s.includes('__') ? s.split('__').pop() : s;
  if (s.startsWith('maya2_tts__')) return base !== 'list_voices';
  if (s.startsWith('acemusic__')) return base !== 'get_status';
  return VIDEO_PROGRESS_TOOLS.has(base);
}

function isBatchVideoTool(name) {
  const s = String(name || '');
  const base = s.includes('__') ? s.split('__').pop() : s;
  return base === 'process_video_batch';
}

function isPausableVideoTool(name) {
  const s = String(name || '');
  const base = s.includes('__') ? s.split('__').pop() : s;
  return base === 'process_video_batch' || base === 'process_long_video' || base === 'generate_video' || base === 'edit_video';
}

function isLongOrBatchPromptTool(name) {
  const s = String(name || '');
  const base = s.includes('__') ? s.split('__').pop() : s;
  return base === 'process_long_video' || base === 'process_video_batch' || base === 'generate_shots';
}

function formatVideoToolTitle(name) {
  const s = String(name || '');
  const base = s.includes('__') ? s.split('__').pop() : s;
  if (s.startsWith('maya2_tts__')) {
    if (base === 'clone_voice') return 'Maya2-Native Voice Clone';
    if (base === 'speak_batch') return 'Maya2-Native Speech Batch';
    return 'Maya2-Native TTS';
  }
  if (s.startsWith('acemusic__')) {
    if (base === 'generate_music_batch') return 'ACE-Music V1 Batch';
    return 'ACE-Music V1';
  }
  if (base === 'llm_server_terminal') return 'LLM Server Terminal';
  if (base === 'edit_video') return 'Edit Video';
  if (base === 'upscale_video') return 'Upscale Video (SeedVR2)';
  if (base === 'generate_video') return 'Generate Video';
  if (base === 'process_video_batch') return 'Process Video Batch';
  if (base === 'process_long_video') return 'Process Long Video';
  if (base === 'merge_videos') return 'Merge Videos';
  if (s.startsWith('ming_image__')) {
    if (base === 'generate_images_batch') return 'Generate Images Batch (Ming-Image-0.2)';
    return 'Generate Image (Ming-Image-0.2)';
  }
  if (base === 'generate_image') return 'Generate Image';
  if (base === 'edit_image') return 'Edit Image';
  if (base === 'upscale_image') return 'Upscale Image (SeedVR2)';
  if (base === 'generate_images_batch') return 'Generate Images Batch';
  if (base === 'create_character_sheet') return 'Create Character Sheet(s)';
  if (base === 'create_object_sheet') return 'Create Object Sheet';
  if (base === 'create_location_sheet') return 'Create Location Sheet(s)';
  if (base === 'create_audio_asset') return 'Create Audio Asset';
  if (base === 'generate_shots') return 'Generate Video Shots';
  if (base === 'assemble_final_video') return 'Assemble Final Video';
  return s || 'Media Generation';
}

function formatVideoToolIcon(name) {
  const s = String(name || '');
  const base = s.includes('__') ? s.split('__').pop() : s;
  if (s.startsWith('maya2_tts__')) return '🗣️';
  if (s.startsWith('acemusic__')) return '🎵';
  if (base === 'llm_server_terminal') return '🖥';
  if (base === 'upscale_image' || base === 'upscale_video') return '⬆';
  if (base === 'create_audio_asset') return '🔊';
  if (base === 'generate_image' || base === 'edit_image' || base === 'generate_images_batch' || base === 'create_character_sheet' || base === 'create_object_sheet' || base === 'create_location_sheet') return '🎨';
  return '🎬';
}

function ensureVideoJob(callId, toolName) {
  if (!callId) return null;
  let job = videoJobs.get(callId);
  if (!job) {
    job = {
      id: callId,
      tool: toolName || '',
      phase: 'queued',
      progress: 0,
      status: 'running',
      stage: isVideoGenTool(toolName) ? '' : 'Starting…',
      step: null,
      total: null,
      jobId: '',
      startedAt: Date.now(),
      durationMs: null,
      etaMs: null,
      logs: [],
      logVersion: 0,
      done: false,
      cancelled: false,
      denied: false,
      error: false,
      paused: false,
      pauseMode: null,
      pauseState: 'running',
      userHidden: false,
      prompts: [],
      promptMeta: null,
      activeTab: 'logs',
      promptsFetched: false,
      promptsRenderKey: ''
    };
    videoJobs.set(callId, job);
  } else if (toolName && !job.tool) {
    job.tool = toolName;
  }
  return job;
}

function extractPromptsFromArgsText(toolName, argsText) {
  if (!argsText || typeof argsText !== 'string') return { prompts: [], promptMeta: null };
  let parsed;
  try { parsed = JSON.parse(argsText); } catch { return { prompts: [], promptMeta: null }; }
  if (!parsed || typeof parsed !== 'object') return { prompts: [], promptMeta: null };

  const title = formatVideoToolTitle(toolName);
  const prompts = [];
  if (Array.isArray(parsed.items) && parsed.items.length) {
    parsed.items.forEach((it, idx) => {
      const p = String(it?.prompt || it?.style || it?.text || it?.description || '').trim();
      if (!p && !it?.lyrics) return;
      prompts.push({
        kind: 'item',
        index: idx + 1,
        label: `Item #${idx + 1}${it?.id ? ` — ${it.id}` : ''}`,
        seconds: it?.seconds ?? it?.duration ?? null,
        prompt: p,
        negative_prompt: String(it?.negative_prompt || parsed.negative_prompt || '').trim(),
        lyrics: String(it?.lyrics || '').trim()
      });
    });
  } else {
    const mainPrompt = String(parsed.prompt || parsed.style || parsed.instructions || parsed.description || parsed.text || '').trim();
    const lyrics = String(parsed.lyrics || '').trim();
    if (mainPrompt || lyrics) {
      prompts.push({
        kind: 'single',
        label: title,
        seconds: parsed.seconds ?? parsed.duration ?? null,
        prompt: mainPrompt,
        negative_prompt: String(parsed.negative_prompt || '').trim(),
        lyrics,
        reference_images: Array.isArray(parsed.reference_images) ? parsed.reference_images : [],
        reference_audios: Array.isArray(parsed.reference_audios) ? parsed.reference_audios : [],
        first_frame: String(parsed.first_frame || '').trim(),
        last_frame: String(parsed.last_frame || '').trim()
      });
    }
  }
  const promptMeta = prompts.length ? {
    mode: toolName,
    size: parsed.size || '',
    segment_count: prompts.length,
    total_seconds: parsed.seconds ?? parsed.duration ?? null
  } : null;
  return { prompts, promptMeta };
}

function formatPromptsForCopy(job) {
  if (!job || !Array.isArray(job.prompts) || !job.prompts.length) return '';
  const blocks = [];
  if (job.promptMeta) {
    const m = job.promptMeta;
    const bits = [];
    if (m.title) bits.push(m.title);
    if (m.size) bits.push(`size=${m.size}`);
    if (m.segment_count) bits.push(`${m.segment_count} item(s)`);
    if (m.total_seconds != null) bits.push(`${m.total_seconds}s`);
    if (typeof m.audio_continuation === 'boolean') {
      bits.push(`audio_continuation=${m.audio_continuation ? `ON(${m.overlap_frames ?? 17}f)` : 'OFF'}`);
    }
    if (typeof m.ace_music_enabled === 'boolean') {
      bits.push(`ace_music=${m.ace_music_enabled ? 'ON' : 'OFF'}`);
    }
    if (bits.length) blocks.push(`=== ${bits.join(' · ')} ===`);
  }
  for (const p of job.prompts) {
    const headBits = [p.label || 'Prompt'];
    if (p.seconds != null) headBits.push(`${p.seconds}s`);
    if (p.cut_transition) headBits.push('cut_transition');
    if (p.seed != null) headBits.push(`seed=${p.seed}`);
    const lines = [`--- ${headBits.join(' · ')} ---`];
    if (p.prompt) lines.push(p.prompt);
    if (p.lyrics) lines.push(`\nLyrics:\n${p.lyrics}`);
    if (p.negative_prompt) lines.push(`\nNegative prompt:\n${p.negative_prompt}`);
    if (Array.isArray(p.reference_images) && p.reference_images.length) {
      lines.push(`\nReference images: ${p.reference_images.join(', ')}`);
    }
    if (Array.isArray(p.reference_audios) && p.reference_audios.length) {
      lines.push(`Reference audios: ${p.reference_audios.join(', ')}`);
    }
    blocks.push(lines.join('\n'));
  }
  return blocks.join('\n\n');
}

function renderVideoPromptsPane(job) {
  const pane = $('#vp-prompts');
  if (!pane) return;
  const key = JSON.stringify({ m: job.promptMeta || null, p: job.prompts || [] });
  if (pane.dataset.renderKey === key) return;
  pane.dataset.renderKey = key;
  pane.innerHTML = '';

  const prompts = Array.isArray(job.prompts) ? job.prompts : [];
  if (!prompts.length) {
    pane.append(el('div', { class: 'vp-prompts-empty' }, 'No prompts recorded for this tool call yet.'));
    return;
  }

  if (job.promptMeta) {
    const m = job.promptMeta;
    const pills = [];
    if (m.size) pills.push(`Size: ${m.size}`);
    if (m.segment_count) pills.push(`${m.segment_count} ${m.mode === 'long_video' ? 'segment' : 'prompt'}${m.segment_count === 1 ? '' : 's'}`);
    if (m.total_seconds != null && m.total_seconds !== '') pills.push(`Total: ${m.total_seconds}s`);
    if (typeof m.audio_continuation === 'boolean') {
      pills.push(`Audio cont: ${m.audio_continuation ? `ON (${m.overlap_frames ?? 17}f)` : 'OFF'}`);
    }
    if (typeof m.ace_music_enabled === 'boolean') {
      pills.push(`ACE-Music V1: ${m.ace_music_enabled ? 'ON' : 'OFF'}`);
    }
    if (m.driving_audio) pills.push(`Driving audio: ${m.driving_audio}`);
    if (pills.length) {
      const metaRow = el('div', { class: 'vp-prompts-meta' }, ...pills.map((txt) => el('span', { class: 'vp-meta-pill' }, txt)));
      pane.append(metaRow);
    }
  }

  for (const p of prompts) {
    const badges = [];
    if (p.seconds != null && p.seconds !== '') badges.push(el('span', { class: 'vp-prompt-badge' }, `${p.seconds}s`));
    if (p.cut_transition) badges.push(el('span', { class: 'vp-prompt-badge is-cut' }, 'Cut'));
    if (p.seed != null) badges.push(el('span', { class: 'vp-prompt-badge' }, `Seed ${p.seed}`));
    if (p.language) badges.push(el('span', { class: 'vp-prompt-badge' }, p.language));

    const copyBtn = el('button', {
      type: 'button',
      class: 'btn sm vp-prompt-copy',
      onclick: async () => {
        const text = [p.prompt, p.lyrics ? `Lyrics:\n${p.lyrics}` : '', p.negative_prompt ? `Negative prompt:\n${p.negative_prompt}` : ''].filter(Boolean).join('\n\n');
        toast((await copyText(text)) ? 'Prompt copied' : 'Copy failed');
      }
    }, 'Copy');

    const head = el('div', { class: 'vp-prompt-head' },
      el('div', { class: 'vp-prompt-title' },
        el('strong', {}, p.label || 'Prompt'),
        el('span', { class: 'vp-prompt-badges' }, ...badges)
      ),
      copyBtn
    );

    const card = el('div', { class: `vp-prompt-card${p.kind === 'audio' ? ' is-audio' : ''}` }, head);
    if (p.prompt) {
      card.append(el('pre', { class: 'vp-prompt-text' }, p.prompt));
    }
    if (p.lyrics) {
      card.append(el('div', { class: 'vp-prompt-sub' },
        el('span', { class: 'vp-prompt-sub-label' }, 'Lyrics'),
        el('pre', { class: 'vp-prompt-text' }, p.lyrics)
      ));
    }
    if (p.negative_prompt) {
      card.append(el('div', { class: 'vp-prompt-sub is-neg' },
        el('span', { class: 'vp-prompt-sub-label' }, p.has_custom_negative ? 'Segment Negative Prompt' : 'Negative Prompt'),
        el('pre', { class: 'vp-prompt-text' }, p.negative_prompt)
      ));
    }

    const refPills = [];
    if (p.first_frame) refPills.push(el('span', { class: 'vp-ref-pill' }, `▶ First: ${p.first_frame}`));
    if (p.last_frame) refPills.push(el('span', { class: 'vp-ref-pill' }, `⏹ Last: ${p.last_frame}`));
    if (Array.isArray(p.reference_images)) {
      for (const r of p.reference_images) refPills.push(el('span', { class: 'vp-ref-pill is-img' }, `🖼 ${r}`));
    }
    if (Array.isArray(p.reference_audios)) {
      for (const r of p.reference_audios) refPills.push(el('span', { class: 'vp-ref-pill is-aud' }, `🔊 ${r}`));
    }
    if (refPills.length) {
      card.append(el('div', { class: 'vp-prompt-refs' }, ...refPills));
    }
    pane.append(card);
  }
}

async function fetchLongVideoPromptsForJob(job) {
  if (!job || job.promptsFetched || !state.currentId) return;
  const s = String(job.tool || '');
  const base = s.includes('__') ? s.split('__').pop() : s;
  if (base !== 'process_long_video' && base !== 'generate_shots') return;
  job.promptsFetched = true;
  const source = base === 'generate_shots'
    ? 'video_agent_shots'
    : (s.startsWith('video_agent__') ? 'video_agent' : 'minimax_video');
  try {
    const res = await api(`/chat/${state.currentId}/long-video?source=${encodeURIComponent(source)}`);
    if (res?.ok && Array.isArray(res.prompts) && res.prompts.length && !job.prompts.length) {
      job.prompts = res.prompts;
      if (res.prompt_meta) job.promptMeta = res.prompt_meta;
      if (activeVideoModalId === job.id && $('#dlg-video-progress')?.open) {
        renderVideoProgressModal();
      }
    }
  } catch { /* best-effort */ }
}

function appendVideoJobLogs(job, lines) {
  if (!job || !Array.isArray(lines) || !lines.length) return;
  const nonEmpty = [];
  const rawOnly = job.isLlmTerminal || isVideoGenTool(job.tool);
  for (const line of lines) {
    const raw = String(line ?? '');
    if (!raw) continue;
    const text = (rawOnly || TERMINAL_LOG_TS_RE.test(raw) || raw.startsWith('───'))
      ? raw
      : `${formatTerminalRunTime(Date.now())} ${raw}`;
    job.logs.push(text);
    nonEmpty.push(text);
  }
  if (job.logs.length > 2000) {
    job.logs.splice(0, job.logs.length - 2000);
  }
  if (nonEmpty.length) {
    job.logVersion = (job.logVersion || 0) + 1;
  }
  if (!job.isLlmTerminal && nonEmpty.length) {
    recordTerminalRunStart(job);
    for (const text of nonEmpty) sharedTerminalLogs.push(text);
    sharedTerminalCleared = false;
    if (sharedTerminalLogs.length > TERMINAL_LOG_LIMIT) {
      sharedTerminalLogs.splice(0, sharedTerminalLogs.length - TERMINAL_LOG_LIMIT);
    }
    sharedTerminalVersion++;
  }
}

function updateToolChipVideoBtn(callId, chipEl) {
  const chip = chipEl || (callId ? document.querySelector(`.tool-chip[data-call-id="${CSS.escape(callId)}"]`) : null);
  if (!chip) return;
  const summary = chip.querySelector('summary');
  if (!summary) return;
  const nameEl = chip.querySelector('.tool-name');
  const toolName = nameEl?.textContent || '';
  const job = callId ? videoJobs.get(callId) : null;
  if (!isVideoProgressTool(toolName) && !job) return;

  let btn = summary.querySelector('.tool-term-btn');
  if (!btn) {
    btn = el('button', {
      class: 'tool-term-btn',
      type: 'button',
      title: 'Show terminal output & progress',
      onclick: (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        openVideoProgressModal(callId, { userInitiated: true, chip });
      }
    }, '📺 Terminal');
    const cancelBtn = summary.querySelector('.tool-cancel');
    if (cancelBtn) summary.insertBefore(btn, cancelBtn);
    else summary.append(btn);
  }

  if (!job) {
    btn.textContent = '📺 Terminal';
  } else if (job.cancelled) {
    btn.textContent = '📺 Cancelled';
  } else if (job.denied) {
    btn.textContent = '📺 Denied';
  } else if (job.pauseState === 'resuming') {
    btn.textContent = '📺 Resuming…';
  } else if (job.paused) {
    btn.textContent = '📺 Paused';
  } else if (job.error) {
    btn.textContent = '📺 Error';
  } else if (job.done) {
    btn.textContent = '📺 Done (100%)';
  } else if (typeof job.progress === 'number' && job.progress > 0) {
    btn.textContent = `📺 Terminal (${Math.round(job.progress)}%)`;
  } else {
    btn.textContent = '📺 Terminal';
  }

  // Inline Pause / Resume controls on the tool chip while MiniMax H3 video generation is active
  const toolToCheck = toolName || job?.tool;
  const isActiveRun = (!job || (!job.done && !job.cancelled && !job.denied)) && chip.classList.contains('is-running');
  const showPausableControls = isPausableVideoTool(toolToCheck) && isActiveRun;
  let resumeBtn = summary.querySelector('.tool-resume-btn');
  let pauseNowBtn = summary.querySelector('.tool-pause-btn.is-now');
  let pauseAfterBtn = summary.querySelector('.tool-pause-btn.is-after');
  if (showPausableControls) {
    const cancelBtn = summary.querySelector('.tool-cancel');
    const isPausedOrResuming = !!(job?.paused || job?.pauseState === 'resuming');
    const isRestartingLlm = job?.pauseState === 'restarting_llm';
    if (isPausedOrResuming) {
      if (pauseAfterBtn) pauseAfterBtn.remove();
      if (pauseNowBtn) pauseNowBtn.remove();
      if (!resumeBtn) {
        resumeBtn = el('button', {
          class: 'tool-resume-btn',
          type: 'button',
          title: 'Resume paused video generation',
          onclick: (ev) => {
            ev.preventDefault();
            ev.stopPropagation();
            pauseVideoBatch(callId, 'resume');
          }
        }, '▶ Resume');
        if (cancelBtn) summary.insertBefore(resumeBtn, cancelBtn);
        else summary.append(resumeBtn);
      }
      const isResuming = job?.pauseState === 'resuming';
      resumeBtn.textContent = isResuming ? 'Resuming…' : '▶ Resume';
      resumeBtn.disabled = isResuming;
    } else {
      if (resumeBtn) resumeBtn.remove();
      if (isBatchVideoTool(toolToCheck) && !isRestartingLlm) {
        if (!pauseAfterBtn) {
          pauseAfterBtn = el('button', {
            class: 'tool-pause-btn is-after',
            type: 'button',
            title: 'Finish current video in gufo, pause before next video and start LLM while waiting for Resume',
            onclick: (ev) => {
              ev.preventDefault();
              ev.stopPropagation();
              const curJob = videoJobs.get(callId);
              const nextMode = curJob?.pauseMode === 'after_current' ? 'resume' : 'after_current';
              pauseVideoBatch(callId, nextMode);
            }
          }, '⏭ Pause after');
          if (cancelBtn) summary.insertBefore(pauseAfterBtn, cancelBtn);
          else summary.append(pauseAfterBtn);
        }
        const isAfterQueued = job?.pauseMode === 'after_current';
        const isPausingNow = job?.pauseState === 'pausing_now' || job?.pauseMode === 'now';
        pauseAfterBtn.textContent = isAfterQueued ? '✕ Cancel pause' : '⏭ Pause after';
        pauseAfterBtn.classList.toggle('is-active', isAfterQueued);
        pauseAfterBtn.disabled = isPausingNow;
      } else if (pauseAfterBtn) {
        pauseAfterBtn.remove();
      }
      if (!isRestartingLlm) {
        if (!pauseNowBtn) {
          pauseNowBtn = el('button', {
            class: 'tool-pause-btn is-now',
            type: 'button',
            title: 'Pause current video immediately inside gufo engine at checkpoint',
            onclick: (ev) => {
              ev.preventDefault();
              ev.stopPropagation();
              pauseVideoBatch(callId, 'now');
            }
          }, '⏸ Pause current');
          if (cancelBtn) summary.insertBefore(pauseNowBtn, cancelBtn);
          else summary.append(pauseNowBtn);
        }
        const isPausingNow = job?.pauseState === 'pausing_now' || job?.pauseMode === 'now';
        pauseNowBtn.textContent = isPausingNow ? 'Pausing…' : '⏸ Pause current';
        pauseNowBtn.disabled = isPausingNow;
      } else if (pauseNowBtn) {
        pauseNowBtn.remove();
      }
    }
  } else {
    if (resumeBtn) resumeBtn.remove();
    if (pauseAfterBtn) pauseAfterBtn.remove();
    if (pauseNowBtn) pauseNowBtn.remove();
  }
}

async function pauseVideoBatch(callId, mode) {
  if (!state.currentId) return;
  const job = callId ? videoJobs.get(callId) : null;
  try {
    const res = await api('/chat/video-batch/pause', {
      method: 'POST',
      body: { conversation_id: state.currentId, call_id: callId, mode }
    });
    if (job && res?.applied) {
      job.pauseMode = res.pause_mode || null;
      if (res.pause_state) job.pauseState = res.pause_state;
      if (mode === 'resume') {
        if (job.pauseState === 'running') job.paused = false;
        toast(job.paused ? 'Resuming video generation…' : 'Pause cancelled; continuing full video batch');
      } else if (mode === 'after_current') {
        toast('Will pause after current video finishes & start LLM while waiting for Resume');
      } else if (mode === 'now') {
        toast('Pausing current video in gufo engine…');
      }
      updateToolChipVideoBtn(callId);
      if (activeVideoModalId === callId && $('#dlg-video-progress')?.open) renderVideoProgressModal();
    } else {
      toast(res?.error || 'No active video run to pause', true);
    }
  } catch (err) {
    toast(`Failed to pause/resume video: ${err.message}`, true);
  }
}

function formatVideoMeta(job) {
  if (!job) return '';
  const parts = [];
  const elapsedMs = job.durationMs != null ? job.durationMs : (job.startedAt ? Math.max(0, Date.now() - job.startedAt) : null);
  if (elapsedMs != null) parts.push(`Elapsed: ${fmtToolDuration(elapsedMs)}`);
  if (!job.done && job.etaMs != null && job.etaMs > 0) parts.push(`ETA: ~${fmtToolDuration(job.etaMs)}`);
  if (job.step != null && job.total != null) parts.push(`Step ${job.step}/${job.total}`);
  if (job.jobId) parts.push(`Job: ${job.jobId}`);
  return parts.join(' · ');
}

function renderVideoProgressModal() {
  if (vpRenderRaf) {
    cancelAnimationFrame(vpRenderRaf);
    vpRenderRaf = 0;
  }
  const dlg = $('#dlg-video-progress');
  if (!dlg || !activeVideoModalId) return;
  const job = videoJobs.get(activeVideoModalId);
  if (!job) return;

  const pct = Math.max(0, Math.min(100, Math.round(Number(job.progress) || 0)));
  const icoEl = $('#vp-ico');
  if (icoEl) icoEl.textContent = formatVideoToolIcon(job.tool);
  $('#vp-title').textContent = formatVideoToolTitle(job.tool);

  const progBox = dlg.querySelector('.vp-progress-box');
  if (progBox) progBox.classList.toggle('hidden', !!job.isLlmTerminal);

  const badge = $('#vp-badge');
  badge.classList.remove('is-done', 'is-cancelled', 'is-error', 'is-paused');
  if (job.isLlmTerminal) {
    const active = !!(job.managedRunning || state.llmOnline);
    badge.textContent = active ? 'Running' : 'Standby';
    if (active) badge.classList.add('is-done');
  } else if (job.cancelled) {
    badge.textContent = 'Cancelled';
    badge.classList.add('is-cancelled');
  } else if (job.denied) {
    badge.textContent = 'Denied';
    badge.classList.add('is-error');
  } else if (job.error) {
    badge.textContent = 'Failed';
    badge.classList.add('is-error');
  } else if (job.done) {
    badge.textContent = 'Completed';
    badge.classList.add('is-done');
  } else if (job.pauseState === 'resuming') {
    badge.textContent = 'Resuming…';
    badge.classList.add('is-paused');
  } else if (job.paused) {
    badge.textContent = job.pauseState === 'paused_between_clips' ? 'Paused (LLM ready)' : 'Paused (Gufo)';
    badge.classList.add('is-paused');
  } else if (job.pauseState === 'restarting_llm') {
    badge.textContent = 'Starting LLM…';
    badge.classList.add('is-paused');
  } else if (job.pauseMode === 'after_current') {
    badge.textContent = 'Pausing after current…';
    badge.classList.add('is-paused');
  } else if (job.pauseMode === 'now' || job.pauseState === 'pausing_now') {
    badge.textContent = 'Pausing…';
    badge.classList.add('is-paused');
  } else {
    badge.textContent = 'Running';
  }

  $('#vp-stage').textContent = job.stage || (job.done ? (job.paused ? 'Paused' : 'Completed') : (isVideoGenTool(job.tool) ? 'Waiting for gufo…' : 'Running…'));
  $('#vp-pct').textContent = `${pct}%`;

  const barWrap = dlg.querySelector('.vp-bar');
  if (barWrap) barWrap.setAttribute('aria-valuenow', String(pct));
  const fill = $('#vp-bar-fill');
  fill.style.width = `${pct}%`;
  fill.classList.remove('is-running', 'is-done', 'is-cancelled', 'is-error', 'is-paused');
  if (job.cancelled) fill.classList.add('is-cancelled');
  else if (job.paused) fill.classList.add('is-paused');
  else if (job.denied || job.error) fill.classList.add('is-error');
  else if (job.done) fill.classList.add('is-done');
  else fill.classList.add('is-running');

  $('#vp-meta').textContent = formatVideoMeta(job);

  const term = $('#vp-terminal');
  const promptsPane = $('#vp-prompts');
  const tabLogs = $('#btn-vp-tab-logs');
  const tabPrompts = $('#btn-vp-tab-prompts');
  const clearBtn = $('#btn-vp-clear');
  const copyBtn = $('#btn-vp-copy');

  const promptCount = Array.isArray(job.prompts) ? job.prompts.length : 0;
  const showPromptsTab = !job.isLlmTerminal && (promptCount > 0 || isLongOrBatchPromptTool(job.tool));
  if (!showPromptsTab && job.activeTab === 'prompts') job.activeTab = 'logs';
  const showingPrompts = showPromptsTab && job.activeTab === 'prompts';

  if (tabPrompts) {
    tabPrompts.classList.toggle('hidden', !showPromptsTab);
    tabPrompts.textContent = promptCount > 0 ? `Prompts (${promptCount})` : 'Prompts';
    tabPrompts.classList.toggle('is-active', showingPrompts);
    tabPrompts.setAttribute('aria-selected', showingPrompts ? 'true' : 'false');
  }
  if (tabLogs) {
    tabLogs.textContent = job.isLlmTerminal ? 'Live Terminal Output' : 'Terminal Output';
    tabLogs.classList.toggle('is-active', !showingPrompts);
    tabLogs.setAttribute('aria-selected', !showingPrompts ? 'true' : 'false');
  }
  if (clearBtn) {
    clearBtn.classList.toggle('hidden', showingPrompts);
    if (!showingPrompts) {
      if (job.isLlmTerminal) {
        const canClear = !state.currentUser || !!state.currentUser.is_admin;
        clearBtn.disabled = !canClear;
        clearBtn.title = canClear
          ? 'Clear LLM server terminal logs'
          : 'Admin only — cannot clear shared server logs';
      } else {
        clearBtn.disabled = false;
        clearBtn.title = 'Clear terminal logs';
      }
    }
  }
  if (copyBtn) {
    copyBtn.textContent = showingPrompts ? 'Copy prompts' : 'Copy logs';
  }

  term.classList.toggle('hidden', showingPrompts);
  if (promptsPane) promptsPane.classList.toggle('hidden', !showingPrompts);

  if (showingPrompts) {
    renderVideoPromptsPane(job);
  } else {
    const logKey = job.isLlmTerminal
      ? `llm:${job.id}:${job.logVersion || 0}:${job.clearedByUser ? 1 : 0}`
      : `shared:${sharedTerminalVersion}:${sharedTerminalCleared ? 1 : 0}:${job.done ? 1 : 0}`;
    if (term.dataset.logKey !== logKey) {
      const nearBottom = term.scrollHeight - term.scrollTop - term.clientHeight < 48;
      const nextText = job.isLlmTerminal
        ? (job.logs.length
          ? job.logs.join('\n')
          : (job.clearedByUser
            ? '(Terminal cleared. New logs will appear here when the server starts or restarts the LLM.)'
            : '(No integrated LLM server logs yet. Logs appear here when the server starts or restarts the LLM.)'))
        : (sharedTerminalLogs.length
          ? sharedTerminalLogs.join('\n')
          : (sharedTerminalCleared
            ? '(Terminal cleared. New logs will appear here.)'
            : (job.done ? '(No terminal logs recorded for this call.)' : (isVideoGenTool(job.tool) ? 'Waiting for gufo output…' : 'Waiting for server output…'))));
      term.textContent = nextText;
      term.dataset.logKey = logKey;
      if (nearBottom) term.scrollTop = term.scrollHeight;
    }
  }

  const cancelBtn = $('#btn-vp-cancel');
  const resumeBtn = $('#btn-vp-resume');
  const pauseNowBtn = $('#btn-vp-pause-now');
  const pauseAfterBtn = $('#btn-vp-pause-after');
  const hideBtn = $('#btn-vp-hide');
  const isActiveVideo = !job.isLlmTerminal && !job.done && !job.cancelled && !job.denied;
  const isPausable = isActiveVideo && isPausableVideoTool(job.tool);
  const isPausedOrResuming = isPausable && (job.paused || job.pauseState === 'resuming');
  const isRestartingLlm = isPausable && job.pauseState === 'restarting_llm';

  if (resumeBtn) {
    resumeBtn.classList.toggle('hidden', !isPausedOrResuming);
    if (isPausedOrResuming) {
      const isResuming = job.pauseState === 'resuming';
      resumeBtn.disabled = isResuming;
      resumeBtn.textContent = isResuming ? 'Resuming…' : '▶ Resume';
    }
  }
  if (pauseNowBtn && pauseAfterBtn) {
    const showPauseNow = isPausable && !isPausedOrResuming && !isRestartingLlm;
    const showPauseAfter = showPauseNow && isBatchVideoTool(job.tool);
    pauseNowBtn.classList.toggle('hidden', !showPauseNow);
    pauseAfterBtn.classList.toggle('hidden', !showPauseAfter);
    if (showPauseNow) {
      const isAfterQueued = job.pauseMode === 'after_current';
      const isPausingNow = job.pauseState === 'pausing_now' || job.pauseMode === 'now';
      pauseNowBtn.disabled = isPausingNow;
      pauseNowBtn.textContent = isPausingNow ? 'Pausing…' : '⏸ Pause current';
      if (showPauseAfter) {
        pauseAfterBtn.disabled = isPausingNow;
        pauseAfterBtn.textContent = isAfterQueued ? '✕ Cancel pause' : '⏭ Pause after current';
        pauseAfterBtn.classList.toggle('is-active', isAfterQueued);
      }
    }
  }
  if (job.isLlmTerminal) {
    const active = !!(job.managedRunning || state.llmOnline);
    cancelBtn.disabled = !active;
    cancelBtn.textContent = 'Stop LLM';
    cancelBtn.classList.toggle('hidden', !active);
    hideBtn.textContent = 'Close';
  } else if (job.done || job.cancelled || job.denied) {
    cancelBtn.disabled = true;
    cancelBtn.classList.add('hidden');
    hideBtn.textContent = 'Close';
  } else {
    cancelBtn.disabled = false;
    cancelBtn.textContent = 'Cancel generation';
    cancelBtn.classList.remove('hidden');
    hideBtn.textContent = 'Hide';
  }
}

function openVideoProgressModal(callId, opts = {}) {
  const dlg = $('#dlg-video-progress');
  if (!dlg || !callId) return;
  let job = videoJobs.get(callId);
  const chip = opts.chip || document.querySelector(`.tool-chip[data-call-id="${CSS.escape(callId)}"]`);
  if (!job) {
    const toolName = chip?.querySelector('.tool-name')?.textContent || 'generate_video';
    job = ensureVideoJob(callId, toolName);
    const outPre = chip?.querySelector('.tool-out pre')?.textContent || '';
    const isCancelled = chip?.classList.contains('is-cancelled');
    const isDenied = chip?.classList.contains('is-denied');
    const isDone = chip?.classList.contains('is-done');
    if (isCancelled || isDenied || isDone) {
      job.done = true;
      job.cancelled = !!isCancelled;
      job.denied = !!isDenied;
      job.progress = isDone ? 100 : 0;
      job.stage = isCancelled ? 'Cancelled' : (isDenied ? 'Denied' : 'Completed');
      if (outPre && !isVideoGenTool(job.tool)) appendVideoJobLogs(job, outPre.split(/\r?\n/));
    }
  }
  if (!job.isLlmTerminal && (!job.prompts || !job.prompts.length)) {
    const argsPre = chip?.querySelector('.tool-args pre')?.textContent || '';
    const extracted = extractPromptsFromArgsText(job.tool, argsPre);
    if (extracted.prompts.length) {
      job.prompts = extracted.prompts;
      if (!job.promptMeta && extracted.promptMeta) job.promptMeta = extracted.promptMeta;
    } else {
      fetchLongVideoPromptsForJob(job);
    }
  }
  if (opts.tab) job.activeTab = opts.tab;
  if (opts.userInitiated) job.userHidden = false;
  if (job.userHidden && !opts.userInitiated) return;
  activeVideoModalId = callId;
  renderVideoProgressModal();
  if (!dlg.open) {
    dlg.showModal();
    const term = $('#vp-terminal');
    if (term && job.activeTab !== 'prompts') term.scrollTop = term.scrollHeight;
  }
}

let llmLogEs = null;
function closeLlmLogStream() {
  if (llmLogEs) {
    try { llmLogEs.close(); } catch {}
    llmLogEs = null;
  }
}

function openLlmTerminalModal() {
  const callId = 'llm_server_terminal';
  const job = ensureVideoJob(callId, 'llm_server_terminal');
  job.isLlmTerminal = true;
  job.userHidden = false;
  closeLlmLogStream();
  openVideoProgressModal(callId, { userInitiated: true });

  const es = new EventSource('/api/settings/llm-logs/stream');
  llmLogEs = es;
  es.addEventListener('snapshot', (ev) => {
    try {
      const d = JSON.parse(ev.data || '{}');
      job.logs = Array.isArray(d.logs) ? d.logs : [];
      job.logVersion = (job.logVersion || 0) + 1;
      if (job.logs.length) job.clearedByUser = false;
      job.managedRunning = !!d.managedRunning;
      if (activeVideoModalId === callId && $('#dlg-video-progress')?.open) renderVideoProgressModal();
    } catch {}
  });
  es.addEventListener('log', (ev) => {
    try {
      const d = JSON.parse(ev.data || '{}');
      if (d.line) {
        job.clearedByUser = false;
        appendVideoJobLogs(job, [d.line]);
      }
      if (activeVideoModalId === callId && $('#dlg-video-progress')?.open) scheduleVideoProgressRender();
    } catch {}
  });
  es.addEventListener('error', () => {
    // Let browser reconnect or close cleanly on hide
  });
}

function hideVideoProgressModal() {
  const dlg = $('#dlg-video-progress');
  if (activeVideoModalId === 'llm_server_terminal') {
    closeLlmLogStream();
  } else if (activeVideoModalId) {
    const job = videoJobs.get(activeVideoModalId);
    if (job && !job.done && !job.cancelled && !job.denied) {
      job.userHidden = true;
    }
  }
  if (dlg?.open) dlg.close();
}

function buildToolChip(o) {
  if (isQuestionTool(o.name)) return buildChatQuestionWidget(o);
  if (isSubagentTool(o.name) || isPlanTool(o.name)) return el('span', { class: 'hidden' });
  const status = el('span', { class: 'tool-status' });
  const cancel = el('button', {
    class: 'tool-cancel',
    type: 'button',
    title: 'Cancel this tool call and continue',
    onclick: (ev) => { ev.preventDefault(); ev.stopPropagation(); cancelToolCall(o.id, cancel); }
  }, 'cancel');
  const termBtn = isVideoProgressTool(o.name) ? el('button', {
    class: 'tool-term-btn',
    type: 'button',
    title: 'Show terminal output & progress',
    onclick: (ev) => { ev.preventDefault(); ev.stopPropagation(); openVideoProgressModal(o.id, { userInitiated: true }); }
  }, '📺 Terminal') : null;
  const summary = el('summary', {},
    el('span', { class: 'tool-ico' }, '🔌'),
    el('span', { class: 'tool-name' }, o.name || 'tool'),
    status,
    el('span', { class: 'tool-elapsed hidden' }),
    termBtn,
    cancel
  );
  const argsBlock = o.argsText ? el('div', { class: 'tool-args' }, el('pre', {}, o.argsText)) : null;
  const outBlock = el('div', { class: 'tool-out hidden' });
  const chip = el('details', { class: 'tool-chip' }, summary, argsBlock, outBlock);
  if (o.id) chip.dataset.callId = o.id;
  applyToolState(chip, o);
  if (isVideoProgressTool(o.name) && o.id) updateToolChipVideoBtn(o.id, chip);
  return chip;
}

/** Update a chip's status line, result body and cancel button in place. */
function applyToolState(chip, o) {
  if (!chip) return;
  if (chip.classList.contains('chat-question-card')) { applyChatQuestionState(chip, o); return; }
  if (chip.classList.contains('subagent-card')) { applySubagentState(chip, o); return; }
  const status = chip.querySelector('.tool-status');
  const cancel = chip.querySelector('.tool-cancel');
  const out = chip.querySelector('.tool-out');
  chip.classList.remove('is-running', 'is-done', 'is-cancelled', 'is-denied', 'is-unavailable');
  if (o.status === 'running') {
    chip.classList.add('is-running');
    status.textContent = 'running…';
    if (cancel) cancel.classList.remove('hidden');
    // Live elapsed: preserve the server's start time across page refreshes so
    // the ticker resumes from the true elapsed duration instead of 0.0s.
    const startedAt = Number(o.startedAt) || Number(chip.dataset.startedAt) || Date.now();
    chip.dataset.startedAt = String(startedAt);
    bumpElapsedTicker();
  } else {
    delete chip.dataset.startedAt;
    const elapsedEl = chip.querySelector('.tool-elapsed');
    if (elapsedEl) { elapsedEl.textContent = ''; elapsedEl.classList.add('hidden'); }
    if (o.status === 'cancelled') {
      chip.classList.add('is-cancelled');
      status.textContent = `cancelled${o.durationMs != null ? ` in ${fmtToolDuration(o.durationMs)}` : ''}`;
      if (cancel) cancel.classList.add('hidden');
    } else if (o.status === 'denied') {
      chip.classList.add('is-denied');
      status.textContent = 'denied by you';
      if (cancel) cancel.classList.add('hidden');
    } else if (o.status === 'unavailable') {
      chip.classList.add('is-unavailable');
      status.textContent = 'not available — skipped';
      if (cancel) cancel.classList.add('hidden');
    } else {
      // done
      chip.classList.add('is-done');
      status.textContent = o.durationMs != null ? `done in ${fmtToolDuration(o.durationMs)}` : 'done';
      if (cancel) cancel.classList.add('hidden');
    }
  }
  if (out) {
    if (o.resultText != null && o.resultText !== '') {
      out.classList.remove('hidden');
      if (out.querySelector('pre')?.textContent !== o.resultText) {
        out.innerHTML = '';
        out.append(el('pre', {}, o.resultText));
      }
    } else if (o.status === 'running') {
      out.classList.add('hidden');
    }
  }
}

/**
 * One shared interval ticks the live elapsed time of every running tool call
 * (chip `.tool-elapsed` span + running sub-agent step badge). Chips/steps
 * carry `data-started-at` while running; the ticker stops itself as soon as
 * nothing is running, so it costs nothing while the chat is idle.
 */
let elapsedTicker = null;
function bumpElapsedTicker() {
  if (elapsedTicker) return;
  elapsedTicker = setInterval(tickElapsed, 250);
  tickElapsed();
}
function tickElapsed() {
  const box = $('#messages');
  const chips = box ? [...box.querySelectorAll('.tool-chip[data-started-at]')] : [];
  const steps = box ? [...box.querySelectorAll('.trc-step-item[data-started-at]')] : [];
  for (const chip of chips) {
    const elapsedEl = chip.querySelector('.tool-elapsed');
    if (!elapsedEl) continue;
    elapsedEl.textContent = fmtToolDuration(Date.now() - Number(chip.dataset.startedAt));
    elapsedEl.classList.remove('hidden');
  }
  for (const step of steps) {
    const badge = step.querySelector('.trc-step-status');
    if (!badge) continue;
    badge.textContent = `⏳ running ${fmtToolDuration(Date.now() - Number(step.dataset.startedAt))}`;
  }
  if (activeVideoModalId && $('#dlg-video-progress')?.open) {
    const job = videoJobs.get(activeVideoModalId);
    if (job && !job.done && !job.cancelled && !job.denied) {
      const metaEl = $('#vp-meta');
      if (metaEl) metaEl.textContent = formatVideoMeta(job);
    }
  }
  if (!chips.length && !steps.length && elapsedTicker) {
    clearInterval(elapsedTicker);
    elapsedTicker = null;
  }
}

/** Ask the server to cancel one in-flight tool call (the model is told it was cancelled). */
async function cancelToolCall(callId, btn) {
  if (!state.currentId || !callId) return;
  if (btn) { btn.disabled = true; btn.textContent = 'cancelling…'; }
  try {
    await api('/chat/stop-tool', { method: 'POST', body: { conversation_id: state.currentId, call_id: callId } });
  } catch {
    if (btn) { btn.disabled = false; btn.textContent = 'cancel'; }
    toast('Could not cancel the tool call', true);
  }
}

/** Is the message list scrolled to (near) the bottom? */
function isNearBottom(threshold = 120) {
  const box = $('#messages');
  return box.scrollHeight - box.scrollTop - box.clientHeight <= threshold;
}

function scrollBottom(force = false) {
  const box = $('#messages');
  // During streaming we only follow the newest text if the user hasn't scrolled
  // up to read — otherwise the reply would fight their scroll position.
  if (!force && state.streaming && !autoFollow) return;
  box.scrollTop = box.scrollHeight;
}

/**
 * Called for every streamed chunk: snap to the bottom only while the user is
 * following. If they scrolled up, leave their position untouched.
 */
function scrollToBottomIfFollowing() {
  const box = $('#messages');
  if (autoFollow) box.scrollTop = box.scrollHeight;
}

let scrollBottomRaf = 0;
function scheduleScrollBottom() {
  if (!autoFollow || scrollBottomRaf) return;
  scrollBottomRaf = requestAnimationFrame(() => {
    scrollBottomRaf = 0;
    scrollToBottomIfFollowing();
  });
}

// Whether the view is auto-following the tail of the transcript.
let autoFollow = true;
function watchMessagesScroll() {
  const box = $('#messages');
  box.addEventListener('scroll', () => {
    autoFollow = isNearBottom();
    const btn = $('#scroll-latest');
    if (btn) btn.classList.toggle('hidden', autoFollow);
    syncActivePill();
  }, { passive: true });
}

async function deleteMessage(id) {
  await api(`/conversations/${state.currentId}/messages/${id}`, { method: 'DELETE' });
  state.messages = state.messages.filter((m) => m.id !== id);
  renderMessages();
}

function editUserMessage(m) {
  const node = $(`.msg[data-id="${m.id}"] .content`);
  if (!node) return;
  const ta = document.createElement('textarea');
  ta.className = 'edit-area';
  ta.rows = Math.min(12, Math.max(2, (m.content || '').split('\n').length + 1));
  ta.value = m.content || '';
  node.replaceWith(ta);
  ta.focus();
  ta.setSelectionRange(ta.value.length, ta.value.length);

  const actions = el('div', { class: 'row', style: 'margin-top:8px' },
    el('button', { class: 'btn btn-primary', type: 'button', onclick: submit }, 'Save & resend'),
    el('button', { class: 'btn', type: 'button', onclick: renderMessages }, 'Cancel')
  );
  ta.after(actions);

  function submit() {
    const text = ta.value;
    api(`/conversations/${state.currentId}/truncate-after`, { method: 'POST', body: { message_id: m.id } })
      .then(() => {
        state.messages = state.messages.filter((x) => x.id < m.id);
        renderMessages();
        $('#input').value = text;
        autoresize();
        sendMessage();
      })
      .catch((e) => {
        toast(e.message, true);
        renderMessages();
      });
  }
}

/* ───────────────────────── Server folder picker ─────────────────────────
 * The working folder lives on the machine running the app, so the browser
 * cannot open its own folder dialog — it browses the server instead.
 */
const folderPicker = { path: '', home: '', drives: [], parent: null };

function folderError(msg) {
  const pre = $('#folder-error');
  pre.textContent = msg || '';
  pre.classList.toggle('hidden', !msg);
}

async function browseFolder(p) {
  try {
    const r = await api(`/fs/browse${p ? `?path=${encodeURIComponent(p)}` : ''}`);
    folderPicker.path = r.path || '';
    folderPicker.home = r.home || '';
    folderPicker.drives = r.drives || [];
    folderPicker.parent = r.parent;
    $('#folder-path').value = r.path || '';
    const dl = $('#folder-drives');
    dl.innerHTML = '';
    for (const d of folderPicker.drives) {
      dl.append(el('button', { class: 'btn btn-ghost drive-btn', onclick: () => browseFolder(d.path) }, d.name));
    }
    const list = $('#folder-list');
    list.innerHTML = '';
    if (!folderPicker.drives.length && !r.entries) list.append(el('div', { class: 'muted' }, 'No folders here'));
    for (const e of (r.entries || []).filter((x) => x.dir)) {
      const row = el('div', { class: 'file-row', onclick: () => browseFolder(e.path) },
        el('span', { class: 'file-ico' }, '📁'),
        el('span', { class: 'file-name' }, e.name),
        el('span', { class: 'file-meta' }, ''),
        folderPicker.path
          ? el('span', { class: 'file-acts', onclick: (ev) => ev.stopPropagation() },
              el('button', {
                type: 'button',
                class: 'btn btn-ghost icon-btn',
                title: 'Rename folder',
                onclick: (ev) => { ev.stopPropagation(); renameFolderEntry(e, row); }
              }, '✎')
            )
          : null
      );
      list.append(row);
    }
    const renameCurBtn = $('#btn-folder-rename');
    if (renameCurBtn) renameCurBtn.disabled = !folderPicker.path || !folderPicker.parent;
    if (r.truncated) list.append(el('div', { class: 'muted' }, `… ${r.total - 3000} more entries not shown`));
    folderError('');
  } catch (e) {
    folderError(e.message);
  }
}

/* ───────────────────────── Server File Attachment Picker ───────────────────────── */
const serverFilePicker = {
  path: '',
  parent: null,
  home: '',
  drives: [],
  entries: [],
  selected: new Map(), // absPath -> entry
  filter: '',
  adminMode: false,
  view: (() => {
    try { return localStorage.getItem('risrigpt_sf_view') === 'list' ? 'list' : 'tiles'; } catch { return 'tiles'; }
  })()
};

function serverFileThumbUrl(entryPath) {
  if (!entryPath) return '';
  if (serverFilePicker.adminMode) {
    return `/api/fs/thumb?path=${encodeURIComponent(entryPath)}`;
  }
  return `/api/conversations/${state.currentId}/fs/raw?path=${encodeURIComponent(entryPath)}&inline=1`;
}

function setServerFileView(mode) {
  const next = mode === 'list' ? 'list' : 'tiles';
  serverFilePicker.view = next;
  try { localStorage.setItem('risrigpt_sf_view', next); } catch { /* ignore */ }
  syncServerFileViewButtons();
  renderServerFileList();
}

function syncServerFileViewButtons() {
  const isTiles = serverFilePicker.view === 'tiles';
  const bTiles = $('#btn-sf-view-tiles');
  const bList = $('#btn-sf-view-list');
  if (bTiles) {
    bTiles.classList.toggle('active', isTiles);
    bTiles.setAttribute('aria-pressed', isTiles ? 'true' : 'false');
  }
  if (bList) {
    bList.classList.toggle('active', !isTiles);
    bList.setAttribute('aria-pressed', !isTiles ? 'true' : 'false');
  }
}

function serverFileError(msg) {
  const elErr = $('#sf-error');
  if (!elErr) return;
  elErr.textContent = msg || '';
  elErr.classList.toggle('hidden', !msg);
}

function updateServerFileSelectionUi() {
  const count = serverFilePicker.selected.size;
  const info = $('#sf-selected-info');
  const btn = $('#btn-sf-attach');
  if (info) {
    if (!count) info.textContent = 'Click files to select (double-click to attach immediately)';
    else if (count === 1) {
      const only = [...serverFilePicker.selected.values()][0];
      info.textContent = `1 file selected: ${only.name}`;
    } else {
      info.textContent = `${count} files selected`;
    }
  }
  if (btn) {
    btn.disabled = count === 0;
    btn.textContent = count > 0 ? `Attach (${count})` : 'Attach selected';
  }
}

function renderServerFileList() {
  const list = $('#sf-list');
  if (!list) return;
  const isTiles = serverFilePicker.view === 'tiles';
  list.classList.toggle('is-tiles', isTiles);
  syncServerFileViewButtons();
  list.innerHTML = '';
  const q = serverFilePicker.filter.trim().toLowerCase();
  const visible = (serverFilePicker.entries || []).filter(
    (e) => !q || (e.name || '').toLowerCase().includes(q)
  );
  if (!visible.length) {
    list.classList.remove('is-tiles');
    list.append(el('div', { class: 'muted', style: 'padding:16px;text-align:center;' },
      q ? `No matches for "${serverFilePicker.filter.trim()}"` : 'Empty folder'
    ));
    updateServerFileSelectionUi();
    return;
  }

  for (const e of visible) {
    if (e.dir) {
      if (isTiles) {
        list.append(el('div', {
          class: 'sf-tile is-dir',
          title: e.path,
          onclick: () => browseServerFiles(e.path)
        },
        el('div', { class: 'sf-tile-media' }, el('span', { class: 'sf-tile-ico' }, '📁')),
        el('div', { class: 'sf-tile-info' },
          el('span', { class: 'sf-tile-name' }, e.name),
          el('span', { class: 'sf-tile-meta' }, 'folder')
        )));
      } else {
        list.append(el('div', {
          class: 'sf-row is-dir',
          onclick: () => browseServerFiles(e.path)
        },
        el('span', { class: 'sf-row-ico' }, '📁'),
        el('span', { class: 'sf-row-name', title: e.path }, e.name),
        el('span', { class: 'sf-row-meta' }, 'folder')));
      }
      continue;
    }

    const checked = serverFilePicker.selected.has(e.path);
    const isImg = PREVIEW_IMAGE.test(e.name || '');
    const isVid = PREVIEW_VIDEO.test(e.name || '');
    const isAud = PREVIEW_AUDIO.test(e.name || '');
    const ico = isImg ? '🖼️' : isVid ? '🎬' : isAud ? '🎵' : '📄';
    const sizeText = e.size != null ? fmtSize(e.size) : '';

    if (isTiles) {
      const chk = el('input', { type: 'checkbox', class: 'sf-tile-chk', tabindex: '-1' });
      chk.checked = checked;
      const media = el('div', { class: 'sf-tile-media' });
      if (isImg) {
        const img = el('img', {
          class: 'sf-tile-img',
          src: serverFileThumbUrl(e.path),
          alt: e.name,
          loading: 'lazy',
          onerror: () => {
            img.remove();
            media.append(el('span', { class: 'sf-tile-ico' }, '🖼️'));
          }
        });
        media.append(img);
      } else {
        media.append(el('span', { class: 'sf-tile-ico' }, ico));
      }
      const tile = el('div', {
        class: `sf-tile is-file${checked ? ' is-selected' : ''}`,
        title: e.path,
        onclick: () => {
          const nowSelected = !serverFilePicker.selected.has(e.path);
          if (nowSelected) serverFilePicker.selected.set(e.path, e);
          else serverFilePicker.selected.delete(e.path);
          tile.classList.toggle('is-selected', nowSelected);
          chk.checked = nowSelected;
          updateServerFileSelectionUi();
        },
        ondblclick: async () => {
          serverFilePicker.selected.set(e.path, e);
          await attachSelectedServerFiles();
        }
      },
      chk,
      media,
      el('div', { class: 'sf-tile-info' },
        el('span', { class: 'sf-tile-name' }, e.name),
        el('span', { class: 'sf-tile-meta' }, sizeText)
      ));
      list.append(tile);
    } else {
      const chk = el('input', { type: 'checkbox', class: 'sf-row-chk', tabindex: '-1' });
      chk.checked = checked;
      let lead;
      if (isImg) {
        lead = el('img', {
          class: 'sf-row-thumb',
          src: serverFileThumbUrl(e.path),
          alt: '',
          loading: 'lazy',
          onerror: (ev) => { ev.currentTarget.replaceWith(el('span', { class: 'sf-row-ico' }, '🖼️')); }
        });
      } else {
        lead = el('span', { class: 'sf-row-ico' }, ico);
      }
      const row = el('div', {
        class: `sf-row is-file${checked ? ' is-selected' : ''}`,
        onclick: () => {
          const nowSelected = !serverFilePicker.selected.has(e.path);
          if (nowSelected) serverFilePicker.selected.set(e.path, e);
          else serverFilePicker.selected.delete(e.path);
          row.classList.toggle('is-selected', nowSelected);
          chk.checked = nowSelected;
          updateServerFileSelectionUi();
        },
        ondblclick: async () => {
          serverFilePicker.selected.set(e.path, e);
          await attachSelectedServerFiles();
        }
      },
      chk,
      lead,
      el('span', { class: 'sf-row-name', title: e.path }, e.name),
      el('span', { class: 'sf-row-meta' }, sizeText));
      list.append(row);
    }
  }
  updateServerFileSelectionUi();
}

async function browseServerFiles(dirPath = '') {
  serverFileError('');
  try {
    let r;
    if (serverFilePicker.adminMode) {
      const qs = dirPath ? `?path=${encodeURIComponent(dirPath)}` : '';
      r = await api(`/fs/browse${qs}`);
      serverFilePicker.drives = r.drives || [];
      serverFilePicker.home = r.home || '';
    } else {
      if (!state.currentId) await newConversation();
      const qs = dirPath ? `?path=${encodeURIComponent(dirPath)}` : '';
      r = await api(`/conversations/${state.currentId}/fs${qs}`);
      serverFilePicker.drives = [];
      serverFilePicker.home = r.root || '';
    }
    serverFilePicker.path = r.path || '';
    serverFilePicker.parent = r.parent || null;
    serverFilePicker.entries = r.entries || [];
    const pathInp = $('#sf-path');
    if (pathInp) pathInp.value = serverFilePicker.path;
    const drivesEl = $('#sf-drives');
    if (drivesEl) {
      drivesEl.innerHTML = '';
      for (const d of serverFilePicker.drives) {
        drivesEl.append(el('button', {
          type: 'button',
          class: 'btn sm',
          onclick: () => browseServerFiles(d.path)
        }, d.name));
      }
      drivesEl.classList.toggle('hidden', !serverFilePicker.drives.length);
    }
    renderServerFileList();
  } catch (e) {
    serverFileError(e.message || 'Could not list folder');
  }
}

async function openServerFilePicker() {
  setPlusMenu(false);
  if (!state.currentId) await newConversation();
  const c = current();
  serverFilePicker.adminMode = !!state.currentUser?.is_admin;
  serverFilePicker.selected.clear();
  serverFilePicker.filter = '';
  const filterInp = $('#sf-filter');
  if (filterInp) filterInp.value = '';
  const sub = $('#sf-subtitle');
  if (sub) {
    sub.textContent = serverFilePicker.adminMode
      ? 'Pick one or more files from the server disk to attach to this chat. Files outside the working folder are copied into the workspace automatically.'
      : 'Pick one or more files from this chat\'s working folder to attach to your message.';
  }
  const homeBtn = $('#btn-sf-home');
  if (homeBtn) homeBtn.classList.toggle('hidden', !serverFilePicker.adminMode);
  serverFileError('');
  openModal('#dlg-server-file');
  await browseServerFiles(serverFilePicker.adminMode ? (c?.workdir || '') : '');
}

async function attachSelectedServerFiles() {
  const chosen = [...serverFilePicker.selected.values()];
  if (!chosen.length) return;
  if (!state.currentId) await newConversation();
  const btn = $('#btn-sf-attach');
  if (btn) { btn.disabled = true; btn.textContent = 'Attaching…'; }
  serverFileError('');
  let attached = 0;
  const errors = [];
  const attachTabOp = beginTabOp('Attaching');
  try {
    for (const f of chosen) {
      try {
        const res = await api(`/conversations/${state.currentId}/fs/attach-server`, {
          method: 'POST',
          body: { path: f.path }
        });
        const entry = res.entry;
        entry.attachmentKind = res.kind;
        const isImg = res.kind === 'image';
        const previewUrl = isImg
          ? `/api/conversations/${state.currentId}/fs/raw?path=${encodeURIComponent(entry.path)}&inline=1`
          : '';
        state.attachments.push({
          name: entry.name,
          size: entry.size ?? f.size ?? 0,
          mime: res.mime || 'application/octet-stream',
          kind: res.kind || 'file',
          data: res.data_base64 || '',
          previewUrl,
          serverEntry: entry,
          fromServer: true
        });
        attached++;
      } catch (e) {
        errors.push(`${f.name}: ${e.message}`);
      }
    }
  } finally {
    endTabOp(attachTabOp);
  }
  renderAttachments();
  if (errors.length) {
    serverFileError(errors.join('\n'));
    updateServerFileSelectionUi();
    return;
  }
  $('#dlg-server-file')?.close();
  if (attached) toast(`Attached ${attached} file${attached === 1 ? '' : 's'} from server`);
  $('#input')?.focus();
}

function openFolderPicker() {
  if (adminOnly()) return;
  const c = current();
  setPlusMenu(false);
  folderError('');
  $('#folder-new').value = '';
  browseFolder(c?.workdir || '');
  openModal('#dlg-folder');
}

async function pickWorkdir() {
  const p = $('#folder-path').value.trim();
  if (!p) return folderError('Type or browse to a folder first');
  try {
    await setChatOption({ workdir: p });
    $('#dlg-folder').close();
    renderChatOptions();
    toast(`Working folder: ${p}`);
  } catch (e) {
    folderError(e.message);
  }
}

async function createFolder() {
  const name = $('#folder-new').value.trim();
  const base = $('#folder-path').value.trim();
  if (!name) return folderError('Type a name for the new folder');
  if (!base) return folderError('Open a parent folder first');
  try {
    const sep = base.includes('\\') && !base.includes('/') ? '\\' : '/';
    const r = await api('/fs/mkdir', { method: 'POST', body: { path: `${base.replace(/[\\/]+$/, '')}${sep}${name}` } });
    $('#folder-new').value = '';
    await browseFolder(r.path);
  } catch (e) {
    folderError(e.message);
  }
}

function applyRelinkedFolders(updatedConvs) {
  if (!Array.isArray(updatedConvs) || !updatedConvs.length) return;
  let touchedCurrent = false;
  for (const upd of updatedConvs) {
    const match = state.conversations.find((c) => c.id === upd.id);
    if (match) {
      match.workdir = upd.workdir;
      if (upd.id === state.currentId) touchedCurrent = true;
    }
  }
  if (touchedCurrent) {
    const c = current();
    if (c && $('#co-workdir')) $('#co-workdir').value = c.workdir || '';
    updateToolsHint();
  }
  renderConvList();
}

async function performFolderRename(fromPath, newName, { navigateToRenamed = false } = {}) {
  const cleanName = String(newName || '').trim();
  const baseName = fromPath.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || '';
  if (!cleanName || cleanName === baseName) return false;
  const parent = parentDirOf(fromPath.replace(/[\\/]+$/, ''));
  if (!parent) {
    folderError('Cannot rename a root folder');
    return false;
  }
  const toPath = `${parent}${cleanName}`;
  const res = await api('/fs/rename', { method: 'POST', body: { from: fromPath, to: toPath } });
  applyRelinkedFolders(res.updated_conversations);
  toast(res.updated_conversations?.length
    ? `Folder renamed & updated ${res.updated_conversations.length} chat link(s)`
    : `Renamed folder to ${cleanName}`);
  await browseFolder(navigateToRenamed ? res.path : folderPicker.path);
  return true;
}

function renameFolderEntry(e, row) {
  const nameEl = $('.file-name', row);
  if (!nameEl) return;
  const input = el('input', {
    class: 'file-rename',
    value: e.name,
    type: 'text',
    spellcheck: 'false',
    onclick: (ev) => ev.stopPropagation()
  });
  nameEl.replaceWith(input);
  input.focus();
  input.setSelectionRange(0, e.name.length);
  let done = false;
  const commit = async () => {
    if (done) return;
    done = true;
    const next = input.value.trim();
    if (!next || next === e.name) return browseFolder(folderPicker.path);
    try {
      await performFolderRename(e.path, next, { navigateToRenamed: false });
    } catch (err) {
      folderError(err.message);
      await browseFolder(folderPicker.path);
    }
  };
  input.addEventListener('keydown', (ev) => {
    ev.stopPropagation();
    if (ev.key === 'Enter') { ev.preventDefault(); commit(); }
    if (ev.key === 'Escape') { ev.preventDefault(); done = true; browseFolder(folderPicker.path); }
  });
  input.addEventListener('blur', () => { if (input.isConnected) commit(); });
}

async function renameCurrentFolder() {
  const cur = (folderPicker.path || $('#folder-path').value || '').trim();
  if (!cur || !folderPicker.parent) {
    return folderError('Open a subfolder first to rename it');
  }
  const oldName = cur.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || '';
  const next = prompt('Rename folder to:', oldName);
  if (next == null) return;
  const clean = next.trim();
  if (!clean || clean === oldName) return;
  try {
    await performFolderRename(cur, clean, { navigateToRenamed: true });
  } catch (e) {
    folderError(e.message);
  }
}

/* ───────────────────────── Chat file manager ───────────────────────── */
const FILES_VIEW_STORAGE_KEY = 'risrigpt_files_view';
function readSavedFilesView() {
  try {
    const v = localStorage.getItem(FILES_VIEW_STORAGE_KEY);
    if (v === 'list' || v === 'grid') return v;
  } catch { /* ignore */ }
  return 'grid';
}

const fileBrowser = {
  path: '',
  root: '',
  parent: null,
  view: readSavedFilesView(),
  entries: [],
  filter: '',
  kind: 'all',
  sort: 'name',
  previewEntry: null,
  previewNav: null,
  previewCv: null
};

const PREVIEW_IMAGE = /\.(png|jpe?g|gif|webp|svg|bmp|avif|ico)$/i;
const PREVIEW_VIDEO = /\.(mp4|m4v|webm|mov|mkv)$/i;
const PREVIEW_AUDIO = /\.(wav|mp3|ogg|oga|flac|m4a|aac|opus|weba)$/i;
const PREVIEW_MD = /\.(md|markdown)$/i;
const PREVIEW_HTML = /\.(html?|xhtml)$/i;
const PREVIEW_CODE = /\.(js|mjs|cjs|ts|tsx|jsx|py|json|css|scss|less|html?|xhtml|md|markdown|txt|log|sql|sh|bash|ps1|cmd|bat|yml|yaml|toml|ini|cfg|env|xml|csv|c|cc|cpp|h|hpp|cs|java|go|rs|rb|php|swift|kt)$/i;
const PREVIEW_ARCHIVE = /\.(zip|tar|gz|tgz|7z|rar)$/i;

function fileTypeMeta(e) {
  if (e.dir) return { kind: 'folders', badge: 'DIR', tone: '', ico: '📁' };
  const name = e.name || '';
  const dot = name.lastIndexOf('.');
  const ext = dot > 0 ? name.slice(dot + 1).toUpperCase().slice(0, 5) : 'FILE';
  if (PREVIEW_IMAGE.test(name)) return { kind: 'images', badge: ext, tone: 'is-img', ico: '🖼' };
  if (PREVIEW_VIDEO.test(name)) return { kind: 'videos', badge: ext, tone: 'is-vid', ico: '🎬' };
  if (PREVIEW_AUDIO.test(name)) return { kind: 'audio', badge: ext, tone: 'is-aud', ico: '🎵' };
  if (PREVIEW_MD.test(name)) return { kind: 'code', badge: ext, tone: 'is-md', ico: '📝' };
  if (/\.json$/i.test(name)) return { kind: 'code', badge: 'JSON', tone: 'is-json', ico: '{}' };
  if (PREVIEW_ARCHIVE.test(name)) return { kind: 'other', badge: ext, tone: 'is-zip', ico: '🗜' };
  if (PREVIEW_CODE.test(name)) return { kind: 'code', badge: ext, tone: 'is-code', ico: '📄' };
  return { kind: 'other', badge: ext, tone: '', ico: '📄' };
}

function fmtShortDate(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const now = new Date();
  const sameDay = d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
  if (sameDay) return d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  const sameYear = d.getFullYear() === now.getFullYear();
  return d.toLocaleDateString([], sameYear ? { month: 'short', day: 'numeric' } : { year: 'numeric', month: 'short', day: 'numeric' });
}

function relPathFromRoot(fullPath, rootPath) {
  if (!fullPath) return '';
  if (!rootPath) return fullPath;
  const norm = (s) => String(s).replace(/\\/g, '/').replace(/\/+$/, '');
  const f = norm(fullPath);
  const r = norm(rootPath);
  if (f.toLowerCase() === r.toLowerCase()) return '';
  if (f.toLowerCase().startsWith(r.toLowerCase() + '/')) return f.slice(r.length + 1);
  return fullPath;
}

function setFilesView(mode) {
  fileBrowser.view = mode === 'list' ? 'list' : 'grid';
  try { localStorage.setItem(FILES_VIEW_STORAGE_KEY, fileBrowser.view); } catch { /* ignore */ }
  syncFilesViewButtons();
  if (!fileBrowser.previewEntry) renderFilesEntries();
}

function syncFilesViewButtons() {
  $('#btn-files-view-list')?.classList.toggle('active', fileBrowser.view === 'list');
  $('#btn-files-view-grid')?.classList.toggle('active', fileBrowser.view === 'grid');
}

function setFilesKindFilter(kind) {
  fileBrowser.kind = kind || 'all';
  for (const b of document.querySelectorAll('#files-kind-pills .fb-kind-pill')) {
    b.classList.toggle('active', b.dataset.kind === fileBrowser.kind);
  }
  if (!fileBrowser.previewEntry) renderFilesEntries();
}

function setFilesPreviewState(on) {
  const dlg = $('#dlg-files');
  if (dlg) dlg.classList.toggle('is-previewing', !!on);
}

function toggleFilesMkdirBar(show) {
  const bar = $('#files-mkdir-bar');
  if (!bar) return;
  const next = typeof show === 'boolean' ? show : bar.classList.contains('hidden');
  bar.classList.toggle('hidden', !next);
  if (next) {
    const inp = $('#files-new');
    if (inp) { inp.value = ''; inp.focus(); }
  }
}

function renderFileBreadcrumbs() {
  const nav = $('#files-breadcrumbs');
  if (!nav) return;
  nav.innerHTML = '';
  const root = fileBrowser.root || '';
  const cur = fileBrowser.path || root;
  const sep = (cur || root).includes('\\') && !(cur || root).includes('/') ? '\\' : '/';
  const rel = relPathFromRoot(cur, root);
  const parts = rel ? rel.split('/').filter(Boolean) : [];
  const rootLabel = root ? (root.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || 'Workspace') : 'Workspace';

  const makeCrumb = (label, targetPath, isCurrent, title) => el('button', {
    type: 'button',
    class: `fb-crumb${isCurrent ? ' is-current' : ''}`,
    title: title || targetPath || root,
    onclick: () => {
      if (isCurrent && !fileBrowser.previewEntry) return;
      exitFilePreviewOrBrowse(targetPath);
    }
  }, label);

  nav.append(makeCrumb(`🏠 ${rootLabel}`, '', parts.length === 0 && !fileBrowser.previewEntry, root));
  let acc = root.replace(/[\\/]+$/, '');
  parts.forEach((seg, idx) => {
    acc = acc ? `${acc}${sep}${seg}` : seg;
    const target = acc;
    const isLast = idx === parts.length - 1 && !fileBrowser.previewEntry;
    nav.append(el('span', { class: 'fb-crumb-sep', 'aria-hidden': 'true' }, '›'));
    nav.append(makeCrumb(seg, target, isLast, target));
  });
  if (fileBrowser.previewEntry) {
    nav.append(el('span', { class: 'fb-crumb-sep', 'aria-hidden': 'true' }, '›'));
    nav.append(el('span', { class: 'fb-crumb is-current', title: fileBrowser.previewEntry.path }, fileBrowser.previewEntry.name));
  }
  nav.scrollLeft = nav.scrollWidth;

  const upBtn = $('#btn-files-up');
  if (upBtn) upBtn.disabled = !fileBrowser.parent && !fileBrowser.previewEntry;
}

function exitFilePreviewOrBrowse(targetPath) {
  if (fileBrowser.previewCv && typeof fileBrowser.previewCv.isDirty === 'function' && fileBrowser.previewCv.isDirty()) {
    if (!confirm('You have unsaved changes. Discard and leave this file?')) return;
  }
  fileBrowser.previewEntry = null;
  fileBrowser.previewNav = null;
  fileBrowser.previewCv = null;
  setFilesPreviewState(false);
  browseFiles(targetPath);
}

function filteredSortedFileEntries() {
  const all = fileBrowser.entries || [];
  const q = (fileBrowser.filter || '').trim().toLowerCase();
  const kind = fileBrowser.kind || 'all';
  const filtered = all.filter((e) => {
    if (q && !(e.name || '').toLowerCase().includes(q)) return false;
    if (kind !== 'all') {
      const m = fileTypeMeta(e);
      if (kind === 'folders' && !e.dir) return false;
      if (kind !== 'folders' && (e.dir || m.kind !== kind)) return false;
    }
    return true;
  });
  const sortBy = fileBrowser.sort || 'name';
  return [...filtered].sort((a, b) => {
    if (a.dir !== b.dir) return a.dir ? -1 : 1;
    if (sortBy === 'mtime') {
      const ta = a.mtime ? Date.parse(a.mtime) : 0;
      const tb = b.mtime ? Date.parse(b.mtime) : 0;
      if (tb !== ta) return tb - ta;
    } else if (sortBy === 'size') {
      const sa = Number(a.size) || 0;
      const sb = Number(b.size) || 0;
      if (sb !== sa) return sb - sa;
    } else if (sortBy === 'type') {
      const ea = fileTypeMeta(a).badge;
      const eb = fileTypeMeta(b).badge;
      if (ea !== eb) return ea.localeCompare(eb);
    }
    return (a.name || '').localeCompare(b.name || '', undefined, { numeric: true, sensitivity: 'base' });
  });
}

async function attachWorkspaceFileToChat(e) {
  if (!e || e.dir || !state.currentId) return;
  const attachTabOp = beginTabOp('Attaching');
  try {
    const res = await api(`/conversations/${state.currentId}/fs/attach-server`, {
      method: 'POST',
      body: { path: e.path }
    });
    const entry = res.entry;
    entry.attachmentKind = res.kind;
    const isImg = res.kind === 'image';
    const previewUrl = isImg
      ? `/api/conversations/${state.currentId}/fs/raw?path=${encodeURIComponent(entry.path)}&inline=1`
      : '';
    state.attachments.push({
      name: entry.name,
      size: entry.size ?? e.size ?? 0,
      mime: res.mime || 'application/octet-stream',
      kind: res.kind || 'file',
      data: res.data_base64 || '',
      previewUrl,
      serverEntry: entry,
      fromServer: true
    });
    renderAttachments();
    $('#dlg-files')?.close();
    toast(`Attached ${entry.name} to chat`);
    $('#input')?.focus();
  } catch (err) {
    filesError(err.message || 'Could not attach file');
  } finally {
    endTabOp(attachTabOp);
  }
}

function updateFilesCountPill(shownCount) {
  const pill = $('#files-count');
  if (!pill) return;
  const all = fileBrowser.entries || [];
  const totalBytes = all.reduce((s, x) => s + (x.dir ? 0 : (Number(x.size) || 0)), 0);
  const sizePart = totalBytes > 0 ? ` · ${fmtSize(totalBytes)}` : '';
  if (shownCount !== all.length) {
    pill.textContent = `${shownCount} / ${all.length} items${sizePart}`;
  } else {
    pill.textContent = `${all.length} item${all.length === 1 ? '' : 's'}${sizePart}`;
  }
}

function renderFilesEntries() {
  const list = $('#files-list');
  if (!list) return;
  fileBrowser.previewEntry = null;
  fileBrowser.previewNav = null;
  fileBrowser.previewCv = null;
  setFilesPreviewState(false);
  syncFilesViewButtons();
  renderFileBreadcrumbs();

  const all = fileBrowser.entries || [];
  const entries = filteredSortedFileEntries();
  updateFilesCountPill(entries.length);

  list.classList.toggle('is-grid', fileBrowser.view === 'grid' && entries.length > 0);
  list.innerHTML = '';

  if (!all.length) {
    list.append(
      el('div', { class: 'fb-empty' },
        el('div', { class: 'fb-empty-ico' }, '📂'),
        el('div', { class: 'fb-empty-title' }, 'This folder is empty'),
        el('div', { class: 'fb-empty-sub' }, 'Upload files, drag & drop here, or create a subfolder.'),
        el('div', { class: 'fb-empty-acts' },
          el('button', { type: 'button', class: 'btn btn-primary sm', onclick: () => $('#files-upload')?.click() }, '⬆ Upload files'),
          el('button', { type: 'button', class: 'btn sm', onclick: () => toggleFilesMkdirBar(true) }, '＋ New folder')
        )
      )
    );
    return;
  }

  if (!entries.length) {
    list.append(
      el('div', { class: 'fb-empty' },
        el('div', { class: 'fb-empty-ico' }, '🔍'),
        el('div', { class: 'fb-empty-title' }, 'No matching files'),
        el('div', { class: 'fb-empty-sub' }, 'Try a different search term or type filter.'),
        el('div', { class: 'fb-empty-acts' },
          el('button', {
            type: 'button',
            class: 'btn sm',
            onclick: () => {
              fileBrowser.filter = '';
              const s = $('#files-search');
              if (s) s.value = '';
              $('#btn-files-search-clear')?.classList.add('hidden');
              setFilesKindFilter('all');
            }
          }, 'Clear filters')
        )
      )
    );
    return;
  }

  for (const e of entries) {
    const meta = fileTypeMeta(e);
    const openItem = e.dir ? () => browseFiles(e.path) : () => previewFile(e);
    const stop = (fn) => (ev) => { ev.stopPropagation(); fn(ev); };

    const attachBtn = e.dir ? null : el('button', {
      type: 'button',
      class: 'btn btn-ghost icon-btn',
      title: 'Attach to chat',
      onclick: stop(() => attachWorkspaceFileToChat(e))
    }, '📎');
    const copyBtn = el('button', {
      type: 'button',
      class: 'btn btn-ghost icon-btn',
      title: 'Copy path',
      onclick: stop(async () => {
        const rel = relPathFromRoot(e.path, fileBrowser.root) || e.path;
        toast((await copyText(rel)) ? `Copied: ${rel}` : 'Copy failed');
      })
    }, '📋');
    const dlBtn = e.dir
      ? el('a', { class: 'btn btn-ghost icon-btn', href: folderZipUrl(e.path), download: `${e.name}.zip`, title: `Download "${e.name}" folder as .zip`, onclick: (ev) => ev.stopPropagation() }, '⬇')
      : el('a', { class: 'btn btn-ghost icon-btn', href: fileUrl(e.path), download: e.name, title: 'Download file', onclick: (ev) => ev.stopPropagation() }, '⬇');

    if (fileBrowser.view === 'grid') {
      let media;
      let mediaCls = 'file-grid-media';
      if (e.dir) {
        mediaCls += ' is-folder';
        media = el('span', { class: 'file-grid-ico' }, '📁');
      } else if (meta.kind === 'images') {
        media = el('img', { class: 'file-grid-thumb', src: fileUrl(e.path, false), alt: e.name, loading: 'lazy' });
      } else if (meta.kind === 'videos') {
        mediaCls += ' is-video';
        media = el('span', { class: 'file-grid-ico' }, '🎬');
      } else if (meta.kind === 'audio') {
        mediaCls += ' is-audio';
        media = el('span', { class: 'file-grid-ico' }, '🎵');
      } else {
        media = el('span', { class: `fb-ext-badge ${meta.tone}` }, meta.badge);
      }

      const card = el('div', { class: 'file-grid-card', onclick: openItem });
      const mediaBox = el('div', { class: mediaCls, title: e.path }, media);
      if (!e.dir && (meta.kind === 'images' || meta.kind === 'videos' || meta.kind === 'audio')) {
        mediaBox.append(el('span', { class: 'file-grid-badge' }, meta.badge));
      }
      card.append(
        mediaBox,
        el('div', { class: 'file-grid-body' },
          el('div', { class: 'file-grid-name', title: e.name }, e.name),
          el('div', { class: 'file-grid-foot' },
            el('span', { class: 'file-grid-meta', title: e.mtime ? `${fmtSize(e.size)} · ${fmtShortDate(e.mtime)}` : '' }, e.dir ? 'Folder' : fmtSize(e.size)),
            el('span', { class: 'file-grid-acts', onclick: (ev) => ev.stopPropagation() },
              attachBtn,
              copyBtn,
              dlBtn,
              el('button', { type: 'button', class: 'btn btn-ghost icon-btn', title: 'Rename', onclick: stop(() => renameEntry(e, card)) }, '✎'),
              el('button', { type: 'button', class: 'btn btn-ghost icon-btn', title: 'Delete', onclick: stop((ev) => deleteEntry(e, ev.currentTarget)) }, '🗑')
            )
          )
        )
      );
      list.append(card);
    } else {
      let visual;
      if (e.dir) {
        visual = el('div', { class: 'fb-row-visual is-folder' }, '📁');
      } else if (meta.kind === 'images') {
        visual = el('div', { class: 'fb-row-visual' },
          el('img', { class: 'fb-row-thumb', src: fileUrl(e.path, false), alt: e.name, loading: 'lazy' })
        );
      } else {
        visual = el('div', { class: 'fb-row-visual' },
          el('span', { class: `fb-ext-badge ${meta.tone}` }, meta.badge)
        );
      }
      const row = el('div', { class: 'file-row', onclick: openItem });
      row.append(
        visual,
        el('span', { class: 'file-name', title: e.path }, e.name),
        el('span', { class: 'fb-row-mtime', title: e.mtime || '' }, fmtShortDate(e.mtime)),
        el('span', { class: 'file-meta' }, e.dir ? 'Folder' : fmtSize(e.size)),
        el('span', { class: 'file-acts', onclick: (ev) => ev.stopPropagation() },
          attachBtn,
          copyBtn,
          dlBtn,
          el('button', { type: 'button', class: 'btn btn-ghost icon-btn', title: 'Rename', onclick: stop(() => renameEntry(e, row)) }, '✎'),
          el('button', { type: 'button', class: 'btn btn-ghost icon-btn', title: 'Delete', onclick: stop((ev) => deleteEntry(e, ev.currentTarget)) }, '🗑')
        )
      );
      list.append(row);
    }
  }
}

function filesError(msg) {
  const pre = $('#files-error');
  if (!pre) return;
  pre.textContent = msg || '';
  pre.classList.toggle('hidden', !msg);
}

const fmtSize = (n) => {
  if (n == null) return '';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
};

function fileUrl(p, download = true) {
  const q = `path=${encodeURIComponent(p)}${download ? '&download=1' : ''}`;
  return `/api/conversations/${state.currentId}/fs/raw?${q}`;
}

// URL that streams a folder as a .zip download (server builds it in memory).
function folderZipUrl(p) {
  return `/api/conversations/${state.currentId}/fs/zip?path=${encodeURIComponent(p)}`;
}

// Used by markdown.js to turn local paths in model output into URLs the
// browser can load (inline for images, download=1 for links).
window.conversationFileUrl = (p, download = false) => fileUrl(p, download);

async function browseFiles(p) {
  if (!state.currentId) return;
  try {
    const r = await api(`/conversations/${state.currentId}/fs${p ? `?path=${encodeURIComponent(p)}` : ''}`);
    fileBrowser.path = r.path;
    fileBrowser.root = r.root;
    fileBrowser.parent = r.parent;
    fileBrowser.entries = r.entries || [];
    const pathInp = $('#files-path');
    if (pathInp) pathInp.value = r.path;
    toggleFilesMkdirBar(false);
    renderFilesEntries();
    filesError('');
  } catch (e) {
    filesError(e.message);
  }
}

async function previewFile(e) {
  filesError('');
  const list = $('#files-list');
  list.classList.remove('is-grid');
  fileBrowser.previewEntry = e;
  fileBrowser.previewNav = null;
  fileBrowser.previewCv = null;
  setFilesPreviewState(true);
  renderFileBreadcrumbs();

  const meta = fileTypeMeta(e);
  const sizeSpan = el('span', { class: 'fb-preview-meta' }, `${fmtSize(e.size)}${e.mtime ? ` · ${fmtShortDate(e.mtime)}` : ''}`);
  const goBack = (cv = null) => {
    const activeCv = cv || fileBrowser.previewCv;
    if (activeCv && typeof activeCv.isDirty === 'function' && activeCv.isDirty() && !confirm('You have unsaved changes. Discard and go back?')) return;
    fileBrowser.previewEntry = null;
    fileBrowser.previewNav = null;
    fileBrowser.previewCv = null;
    setFilesPreviewState(false);
    browseFiles(fileBrowser.path);
  };

  const head = (extra = [], cv = null) => {
    fileBrowser.previewCv = cv;
    return el('div', { class: 'file-preview-head' },
      el('button', { type: 'button', class: 'btn sm', onclick: () => goBack(cv) }, '← Back'),
      el('div', { class: 'fb-preview-title-group' },
        el('span', { class: `fb-ext-badge ${meta.tone}` }, meta.badge),
        el('strong', { title: e.path }, e.name),
        sizeSpan
      ),
      el('div', { class: 'fb-preview-tools' },
        ...extra,
        el('button', { type: 'button', class: 'btn sm', title: 'Attach to chat', onclick: () => attachWorkspaceFileToChat(e) }, '📎 Attach'),
        el('button', {
          type: 'button',
          class: 'btn btn-ghost icon-btn',
          title: 'Copy path',
          onclick: async () => {
            const rel = relPathFromRoot(e.path, fileBrowser.root) || e.path;
            toast((await copyText(rel)) ? `Copied: ${rel}` : 'Copy failed');
          }
        }, '📋'),
        el('a', { class: 'btn btn-ghost icon-btn', href: fileUrl(e.path), download: e.name, title: 'Download' }, '⬇'),
        el('button', {
          type: 'button',
          class: 'btn btn-ghost icon-btn',
          title: 'Delete file',
          onclick: (ev) => deleteEntry(e, ev.currentTarget, { onDeleted: () => goBack(null) })
        }, '🗑')
      )
    );
  };
  list.innerHTML = '';

  // Images are served inline by the raw endpoint; render them directly instead
  // of reading the binary through the JSON API.
  if (PREVIEW_IMAGE.test(e.path)) {
    const imgs = filteredSortedFileEntries().filter((x) => !x.dir && PREVIEW_IMAGE.test(x.path));
    const idx = imgs.findIndex((x) => x.path === e.path);
    const navExtras = [];
    let stepImage = null;
    if (imgs.length > 1 && idx >= 0) {
      stepImage = (delta) => previewFile(imgs[(idx + delta + imgs.length) % imgs.length]);
      fileBrowser.previewNav = { step: stepImage };
      navExtras.push(
        el('div', { class: 'file-preview-nav' },
          el('button', { type: 'button', class: 'btn sm', id: 'btn-file-prev-img', title: 'Previous image (←)', onclick: () => stepImage(-1) }, '‹ Prev'),
          el('span', { class: 'file-preview-counter', id: 'file-preview-counter' }, `${idx + 1} / ${imgs.length}`),
          el('button', { type: 'button', class: 'btn sm', id: 'btn-file-next-img', title: 'Next image (→)', onclick: () => stepImage(1) }, 'Next ›')
        )
      );
    }
    const imgStage = el('div', { class: 'file-preview-image' });
    const imgEl = el('img', { src: fileUrl(e.path, false), alt: e.name });
    const zoomBtn = el('button', { type: 'button', class: 'btn sm', title: 'Toggle Fit / 100% zoom' }, '🔍 100%');
    const toggleZoom = () => {
      const zoomed = imgStage.classList.toggle('is-zoomed');
      zoomBtn.textContent = zoomed ? '🔍 Fit' : '🔍 100%';
    };
    zoomBtn.onclick = toggleZoom;
    imgEl.onclick = toggleZoom;
    imgStage.append(imgEl);
    if (stepImage) {
      imgStage.append(
        el('button', { type: 'button', class: 'fb-stage-arrow prev', title: 'Previous (←)', onclick: (ev) => { ev.stopPropagation(); stepImage(-1); } }, '‹'),
        el('button', { type: 'button', class: 'fb-stage-arrow next', title: 'Next (→)', onclick: (ev) => { ev.stopPropagation(); stepImage(1); } }, '›')
      );
    }
    list.append(
      el('div', { class: 'file-preview' }, head([...navExtras, zoomBtn]),
        imgStage,
        el('div', { class: 'file-preview-upscale' },
          upscaleBtn(e, '3b'),
          upscaleBtn(e, '7b'))
      )
    );
    return;
  }

  if (PREVIEW_VIDEO.test(e.path)) {
    const vids = filteredSortedFileEntries().filter((x) => !x.dir && PREVIEW_VIDEO.test(x.path));
    const idx = vids.findIndex((x) => x.path === e.path);
    const navExtras = [];
    if (vids.length > 1 && idx >= 0) {
      const stepVid = (delta) => previewFile(vids[(idx + delta + vids.length) % vids.length]);
      fileBrowser.previewNav = { step: stepVid };
      navExtras.push(
        el('div', { class: 'file-preview-nav' },
          el('button', { type: 'button', class: 'btn sm', title: 'Previous video (←)', onclick: () => stepVid(-1) }, '‹ Prev'),
          el('span', { class: 'file-preview-counter' }, `${idx + 1} / ${vids.length}`),
          el('button', { type: 'button', class: 'btn sm', title: 'Next video (→)', onclick: () => stepVid(1) }, 'Next ›')
        )
      );
    }
    list.append(
      el('div', { class: 'file-preview' }, head(navExtras),
        el('div', { class: 'file-preview-video' },
          el('video', { src: fileUrl(e.path, false), controls: true, preload: 'metadata' })),
        el('div', { class: 'file-preview-upscale' },
          upscaleBtn(e, '3b'),
          upscaleBtn(e, '7b'),
          youtubeUploadBtn(e))
      )
    );
    return;
  }

  if (PREVIEW_AUDIO.test(e.path)) {
    const auds = filteredSortedFileEntries().filter((x) => !x.dir && PREVIEW_AUDIO.test(x.path));
    const idx = auds.findIndex((x) => x.path === e.path);
    const navExtras = [];
    if (auds.length > 1 && idx >= 0) {
      const stepAud = (delta) => previewFile(auds[(idx + delta + auds.length) % auds.length]);
      fileBrowser.previewNav = { step: stepAud };
      navExtras.push(
        el('div', { class: 'file-preview-nav' },
          el('button', { type: 'button', class: 'btn sm', title: 'Previous audio (←)', onclick: () => stepAud(-1) }, '‹ Prev'),
          el('span', { class: 'file-preview-counter' }, `${idx + 1} / ${auds.length}`),
          el('button', { type: 'button', class: 'btn sm', title: 'Next audio (→)', onclick: () => stepAud(1) }, 'Next ›')
        )
      );
    }
    list.append(
      el('div', { class: 'file-preview' }, head(navExtras),
        el('div', { class: 'file-preview-audio' },
          el('div', { class: 'file-preview-audio-card' },
            el('div', { class: 'file-preview-audio-ico', 'aria-hidden': 'true' }, '🎵'),
            el('div', { class: 'file-preview-audio-name', title: e.path }, e.name),
            el('div', { class: 'file-preview-audio-sub' }, `${meta.badge} · ${fmtSize(e.size)}`),
            el('audio', {
              class: 'file-preview-audio-player',
              src: fileUrl(e.path, false),
              controls: true,
              preload: 'metadata'
            })
          )
        )
      )
    );
    return;
  }

  try {
    const r = await api(`/conversations/${state.currentId}/fs/raw?path=${encodeURIComponent(e.path)}`);
    if (r.text == null) return goBack(null);

    const saveHandler = async (newCode) => {
      await api(`/conversations/${state.currentId}/fs/write`, {
        method: 'POST',
        body: { path: e.path, content: newCode }
      });
      r.text = newCode;
      e.size = new Blob([newCode]).size;
      sizeSpan.textContent = fmtSize(e.size);
    };

    const isMd = PREVIEW_MD.test(e.path);
    const isHtml = PREVIEW_HTML.test(e.path);
    if (!isMd && !isHtml) {
      const cv = typeof createCodeViewer === 'function'
        ? createCodeViewer(r.text, e.name, { onSave: saveHandler })
        : null;
      if (cv) {
        list.append(
          el('div', { class: 'file-preview' },
            head(cv.badges, cv),
            cv.container
          )
        );
      } else {
        list.append(
          el('div', { class: 'file-preview' }, head(),
            el('pre', { class: 'file-preview-body' }, r.text))
        );
      }
      return;
    }

    // Markdown and HTML get a rendered preview plus the raw source/editor, switchable.
    const cv = typeof createCodeViewer === 'function'
      ? createCodeViewer(r.text, e.name, { onSave: saveHandler })
      : null;
    const codeView = cv ? cv.container : el('pre', { class: 'file-preview-body' }, r.text);
    const content = el('div', { class: 'file-preview-content' });
    const tabs = el('div', { class: 'file-view-tabs' });
    let mode = 'preview';
    const paint = () => {
      tabs.querySelectorAll('button').forEach((b) => b.classList.toggle('on', b.dataset.mode === mode));
      if (cv) cv.badges.forEach((b) => b.classList.toggle('hidden', mode !== 'code'));
      content.innerHTML = '';
      if (mode === 'code') {
        content.append(codeView);
        return;
      }
      const textToPreview = cv ? cv.getCode() : r.text;
      if (isMd) {
        const md = el('div', { class: 'md-preview' });
        md.innerHTML = renderMarkdown(textToPreview);
        content.append(md);
      } else {
        // No allow-scripts and no allow-same-origin: a preview must not be able
        // to run code against the app's origin.
        content.append(
          el('iframe', {
            class: 'html-preview',
            sandbox: '',
            referrerpolicy: 'no-referrer',
            title: `${e.name} preview`,
            srcdoc: textToPreview
          })
        );
      }
    };
    for (const [m, label] of [['preview', 'Preview'], ['code', 'Code']]) {
      tabs.append(el('button', {
        type: 'button',
        class: `btn sm${m === 'preview' ? ' on' : ''}`,
        'data-mode': m,
        onclick: () => {
          mode = m;
          paint();
        }
      }, label));
    }
    paint();
    list.append(el('div', { class: 'file-preview' }, head([tabs, ...(cv ? cv.badges : [])], cv), content));
  } catch (err) {
    filesError(err.message);
  }
}

async function renameEntry(e, row) {
  const nameEl = $('.file-name, .file-grid-name', row);
  if (!nameEl) return;
  const input = el('input', {
    class: 'file-rename',
    value: e.name,
    type: 'text',
    spellcheck: 'false',
    onclick: (ev) => ev.stopPropagation()
  });
  nameEl.replaceWith(input);
  input.focus();
  const dot = e.name.lastIndexOf('.');
  input.setSelectionRange(0, dot > 0 && !e.dir ? dot : e.name.length);
  let committed = false;
  const commit = async () => {
    if (committed) return;
    committed = true;
    const name = input.value.trim();
    if (!name || name === e.name) return browseFiles(fileBrowser.path);
    try {
      await api(`/conversations/${state.currentId}/fs/rename`, { method: 'POST', body: { from: e.path, to: parentDirOf(e.path) + name } });
      await browseFiles(fileBrowser.path);
    } catch (err) {
      filesError(err.message);
      browseFiles(fileBrowser.path);
    }
  };
  input.addEventListener('keydown', (ev) => {
    ev.stopPropagation();
    if (ev.key === 'Enter') { ev.preventDefault(); commit(); }
    if (ev.key === 'Escape') { ev.preventDefault(); committed = true; browseFiles(fileBrowser.path); }
  });
  input.addEventListener('blur', () => { if (input.isConnected) commit(); });
}

/** Parent directory with a trailing separator. */
function parentDirOf(p) {
  const i = Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\'));
  return i === -1 ? '' : p.slice(0, i + 1);
}

async function deleteEntry(e, btn, opts = {}) {
  // Two-step confirm, so nothing vanishes on a stray click.
  if (btn.dataset.armed) {
    try {
      await api(`/conversations/${state.currentId}/fs/delete`, { method: 'POST', body: { path: e.path } });
      toast(`Deleted ${e.name}`);
      if (typeof opts.onDeleted === 'function') opts.onDeleted();
      else await browseFiles(fileBrowser.path);
    } catch (err) {
      filesError(err.message);
    }
    return;
  }
  btn.dataset.armed = '1';
  btn.textContent = 'sure?';
  btn.classList.add('danger');
  setTimeout(() => {
    if (!btn.isConnected) return;
    delete btn.dataset.armed;
    btn.textContent = '🗑';
    btn.classList.remove('danger');
  }, 3000);
}

function pathJoin(dir, name) {
  const sep = dir.includes('\\') && !dir.includes('/') ? '\\' : '/';
  return `${dir.replace(/[\\/]+$/, '')}${sep}${name}`;
}

async function mkdirHere() {
  const input = $('#files-new');
  const name = input.value.trim();
  if (!name) {
    filesError('Type a name for the new folder first');
    input.focus();
    return;
  }
  try {
    await api(`/conversations/${state.currentId}/fs/mkdir`, { method: 'POST', body: { path: pathJoin(fileBrowser.path, name) } });
    input.value = '';
    filesError('');
    toggleFilesMkdirBar(false);
    await browseFiles(fileBrowser.path);
  } catch (e) {
    filesError(e.message);
  }
}

async function uploadHere(filesOrFile) {
  const list = filesOrFile instanceof File ? [filesOrFile] : [...(filesOrFile || [])];
  if (!list.length) return;
  const uploadTabOp = beginTabOp('Uploading');
  let okCount = 0;
  try {
    for (const file of list) {
      const b64 = await new Promise((resolve, reject) => {
        const fr = new FileReader();
        fr.onload = () => resolve(String(fr.result).split(',')[1] || '');
        fr.onerror = () => reject(new Error(`Could not read ${file.name}`));
        fr.readAsDataURL(file);
      });
      const targetDir = (!fileBrowser.path && PREVIEW_IMAGE.test(file.name)) ? 'uploaded' : fileBrowser.path;
      await api(`/conversations/${state.currentId}/fs/upload`, {
        method: 'POST',
        body: { path: pathJoin(targetDir, file.name), content_base64: b64 }
      });
      okCount++;
    }
    if (okCount === 1) toast(`Uploaded ${list[0].name}`);
    else if (okCount > 1) toast(`Uploaded ${okCount} files`);
    await browseFiles(fileBrowser.path);
  } catch (e) {
    filesError(e.message);
    if (okCount > 0) await browseFiles(fileBrowser.path);
  } finally {
    endTabOp(uploadTabOp);
  }
}

async function openFileInEditorDialog(f) {
  if (!state.currentId || !f?.path) return;
  setPlusMenu(false);
  filesError('');
  fileBrowser.filter = '';
  fileBrowser.kind = 'all';
  fileBrowser.previewEntry = null;
  fileBrowser.previewNav = null;
  fileBrowser.previewCv = null;
  const search = $('#files-search');
  if (search) search.value = '';
  $('#btn-files-search-clear')?.classList.add('hidden');
  for (const b of document.querySelectorAll('#files-kind-pills .fb-kind-pill')) {
    b.classList.toggle('active', b.dataset.kind === 'all');
  }
  const sortSel = $('#files-sort');
  if (sortSel) sortSel.value = fileBrowser.sort;
  syncFilesViewButtons();
  toggleFilesMkdirBar(false);
  openModal('#dlg-files');

  if (f.dir) {
    setFilesPreviewState(false);
    await browseFiles(f.path);
    return;
  }

  const entry = {
    name: f.name || String(f.path).split(/[\\/]/).pop() || 'file',
    path: f.path,
    dir: false,
    size: f.size ?? null,
    mtime: f.mtime || null
  };
  const dirPath = parentDirOf(f.path).replace(/[\\/]+$/, '');
  if (dirPath) {
    try {
      const r = await api(`/conversations/${state.currentId}/fs?path=${encodeURIComponent(dirPath)}`);
      fileBrowser.path = r.path;
      fileBrowser.root = r.root;
      fileBrowser.parent = r.parent;
      fileBrowser.entries = r.entries || [];
      const pathInp = $('#files-path');
      if (pathInp) pathInp.value = r.path;
    } catch {
      fileBrowser.path = dirPath;
    }
  }
  await previewFile(entry);
}

function openFileManager() {
  if (!state.currentId) return toast('Start a chat first', true);
  setPlusMenu(false);
  filesError('');
  fileBrowser.filter = '';
  fileBrowser.kind = 'all';
  fileBrowser.previewEntry = null;
  fileBrowser.previewNav = null;
  fileBrowser.previewCv = null;
  const search = $('#files-search');
  if (search) search.value = '';
  $('#btn-files-search-clear')?.classList.add('hidden');
  for (const b of document.querySelectorAll('#files-kind-pills .fb-kind-pill')) {
    b.classList.toggle('active', b.dataset.kind === 'all');
  }
  const sortSel = $('#files-sort');
  if (sortSel) sortSel.value = fileBrowser.sort;
  syncFilesViewButtons();
  setFilesPreviewState(false);
  toggleFilesMkdirBar(false);
  browseFiles('');
  openModal('#dlg-files');
}

/* ───────────────────────── Per-message file changes ─────────────────────────
 * Every turn records the text files its tools changed (see server
 * fileChanges.js). They are listed under the user message that started the
 * turn, with a comparison dialog and a per-file revert.
 */
async function fetchFileChanges(convId) {
  try {
    const r = await api(`/conversations/${convId}/fs/changes`);
    return Array.isArray(r.changes) ? r.changes : [];
  } catch {
    return [];
  }
}

function fileChangeList(changes) {
  const box = el('details', { class: 'file-changes' },
    el('summary', {},
      el('span', { class: 'file-changes-ico' }, '📝'),
      `${changes.length} file${changes.length === 1 ? '' : 's'} changed`
    )
  );
  const list = el('div', { class: 'file-changes-list' });
  for (const c of changes) {
    const stats = [];
    if (c.added) stats.push(`+${c.added}`);
    if (c.removed) stats.push(`−${c.removed}`);
    const reverted = !!c.reverted_at;
    list.append(
      el('div', { class: `file-change-row${reverted ? ' is-reverted' : ''}` },
        el('span', { class: 'file-change-name', title: c.path }, c.rel_path || c.path),
        el('span', { class: 'file-change-stats' }, reverted ? 'reverted' : stats.join(' ') || 'changed'),
        el('button', { class: 'btn btn-ghost sm', onclick: () => openDiff(c.id) }, 'Compare'),
        reverted
          ? null
          : el('button', {
              class: 'btn btn-danger sm',
              title: 'Put this file back the way it was before this message',
              onclick: (e) => revertFileChange(c, e.currentTarget)
            }, 'Revert')
      )
    );
  }
  box.append(list);
  return box;
}

async function openDiff(changeId) {
  if (!state.currentId) return;
  try {
    const r = await api(`/conversations/${state.currentId}/fs/changes/${changeId}`);
    $('#diff-title').textContent = r.rel_path || r.path;
    const added = r.diff.filter((o) => o.t === 'add').length;
    const removed = r.diff.filter((o) => o.t === 'del').length;
    $('#diff-stats').textContent = `${added ? `+${added}` : ''}${removed ? ` −${removed}` : ''}`.trim() || 'no textual change';
    const body = $('#diff-body');
    body.innerHTML = '';
    for (const op of r.diff) {
      body.append(
        el('div', { class: `diff-line ${op.t}` },
          el('span', { class: 'diff-sign' }, op.t === 'add' ? '+' : op.t === 'del' ? '−' : ' '),
          el('span', { class: 'diff-text' }, op.text === '' ? ' ' : op.text)
        )
      );
    }
    const btn = $('#btn-diff-revert');
    btn.classList.toggle('hidden', !!r.reverted_at);
    btn.disabled = false;
    btn.onclick = async () => {
      btn.disabled = true;
      try {
        await api(`/conversations/${state.currentId}/fs/changes/${changeId}/revert`, { method: 'POST' });
        toast('File reverted');
        await refreshFileChanges();
        $('#dlg-diff').close();
      } catch (e) {
        toast(e.message, true);
        btn.disabled = false;
      }
    };
    openModal('#dlg-diff');
  } catch (e) {
    toast(e.message, true);
  }
}

async function revertFileChange(c, btn) {
  // Two-step confirm: reverting overwrites (or removes) a real file.
  if (!btn.dataset.armed) {
    btn.dataset.armed = '1';
    btn.textContent = 'sure?';
    setTimeout(() => {
      if (!btn.isConnected) return;
      delete btn.dataset.armed;
      btn.textContent = 'Revert';
    }, 3000);
    return;
  }
  btn.disabled = true;
  try {
    await api(`/conversations/${state.currentId}/fs/changes/${c.id}/revert`, { method: 'POST' });
    toast('File reverted');
    await refreshFileChanges();
  } catch (e) {
    toast(e.message, true);
    btn.disabled = false;
  }
}

async function refreshFileChanges() {
  if (!state.currentId) return;
  state.fileChanges = await fetchFileChanges(state.currentId);
  renderMessages();
}

/* ───────────────────────── Streaming chat ─────────────────────────
 * Generation runs on the server (see runManager / POST /api/chat). The browser
 * is only a viewer: it attaches to GET /api/chat/stream, and can detach and
 * re-attach (switching chats, opening links, reloading) without stopping the
 * generation. `run` holds the live viewer state for the conversation currently
 * on screen; the server-side run keeps going regardless.
 */
const TYPING = '<span class="typing"><i></i><i></i><i></i></span>';

// Conversation ids the server told us are generating (sidebar badges).
const runningIds = new Set();

// When each of those runs actually started (server clock, epoch ms). Kept apart
// from the live viewer so a refresh or a chat switch resumes the elapsed time
// instead of restarting it at 0.
const runStartedAt = new Map();

function setRunningBadge(id, on) {
  const changed = on ? runningIds.add(id) : runningIds.delete(id);
  if (!on) runStartedAt.delete(id);
  if (changed) { renderConvList(); updateAppBusy(); }
}

function applyRunningData(r, { attach = true, renderSidebar = true } = {}) {
  const runs = r?.runs || [];
  const ids = new Set(runs.map((x) => x.conversation_id));
  for (const x of runs) if (x.started_at) runStartedAt.set(x.conversation_id, x.started_at);
  for (const id of [...runningIds]) {
    if (!ids.has(id)) { runningIds.delete(id); runStartedAt.delete(id); }
  }
  for (const id of ids) runningIds.add(id);
  if (renderSidebar) renderConvList();
  updateAppBusy();
  // Resume watching if the chat now on screen is generating and we're not.
  if (attach && ids.has(state.currentId) && !run) {
    attachToRun(state.currentId, 0, runStartedAt.get(state.currentId), { sinceMsgId: maxLoadedMsgId() });
  }
}

async function refreshRunning() {
  try {
    const r = await api('/chat/running');
    applyRunningData(r);
  } catch {
    /* server not reachable */
  }
}

// Live viewer state for the conversation on screen (null when idle).
let run = null;

let gufoEnsureAbort = null;

function gufoKindIcon(kind) {
  if (kind === 'video') return '🎬';
  if (kind === 'image') return '🎨';
  if (kind === 'upscale') return '✨';
  if (kind === 'bench') return '⏱';
  return '⚙️';
}

/**
 * Before sending a new message (or regenerating/continuing), check whether the
 * local gufo LLM server is running:
 * - If LLM is already running (or remote/unmanaged) -> returns true immediately.
 * - If no gufo process is running -> auto-starts the LLM server and waits until ready.
 * - If another non-LLM gufo process is running -> shows a confirmation dialog asking
 *   whether to close the running process and start the LLM server.
 */
async function ensureLlmBeforeSend() {
  let info;
  try {
    info = await api('/chat/llm-preflight');
  } catch {
    return true;
  }
  if (!info || info.status === 'ready' || info.status === 'skipped' || info.status === 'no_script') {
    return true;
  }

  const dlg = $('#dlg-gufo-conflict');
  if (!dlg) return true;

  const titleEl = $('#gufo-conflict-title');
  const msgEl = $('#gufo-conflict-msg');
  const listEl = $('#gufo-conflict-list');
  const progEl = $('#gufo-conflict-progress');
  const progTextEl = $('#gufo-progress-text');
  const errEl = $('#gufo-conflict-error');
  const btnConfirm = $('#btn-gufo-confirm');
  const btnCancel = $('#btn-gufo-cancel');
  const btnClose = $('#btn-gufo-close');
  const btnLogs = $('#btn-gufo-logs');

  const renderProcessList = (procs) => {
    listEl.innerHTML = '';
    for (const p of procs || []) {
      listEl.append(
        el('div', { class: 'gufo-proc-item', title: p.command || `${p.name} (PID ${p.pid})` },
          el('span', { class: 'gufo-proc-ico' }, gufoKindIcon(p.kind)),
          el('div', { class: 'gufo-proc-info' },
            el('div', { class: 'gufo-proc-label' }, p.label || p.name || 'gufo process'),
            p.command ? el('div', { class: 'gufo-proc-cmd' }, p.command) : null
          ),
          el('span', { class: 'gufo-proc-pid' }, `PID ${p.pid}`)
        )
      );
    }
  };

  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      if (gufoEnsureAbort) {
        try { gufoEnsureAbort.abort(); } catch {}
        gufoEnsureAbort = null;
      }
      btnConfirm.onclick = null;
      btnCancel.onclick = null;
      btnClose.onclick = null;
      btnLogs.onclick = null;
      dlg.oncancel = null;
      if (dlg.open) dlg.close();
      resolve(ok);
    };

    const showConflict = (procs, canManage = true) => {
      titleEl.textContent = 'LLM server is not running';
      msgEl.textContent = 'Another gufo process is currently running. Do you want to close the running process and start the LLM server?';
      renderProcessList(procs);
      progEl.classList.add('hidden');
      errEl.classList.add('hidden');
      btnConfirm.classList.remove('hidden');
      btnConfirm.disabled = !canManage;
      btnConfirm.textContent = 'Close process & start LLM';
      btnCancel.textContent = 'Cancel';
      if (!canManage) {
        errEl.textContent = 'Only an administrator can close running processes and start the LLM server.';
        errEl.classList.remove('hidden');
      }
    };

    const runEnsure = async (forceKillOthers) => {
      const pill = $('#server-status');
      if (pill) {
        pill.innerHTML = '<span class="dot dot-grey"></span><span>starting LLM…</span>';
      }
      titleEl.textContent = forceKillOthers ? 'Switching to LLM server…' : 'Starting LLM server…';
      msgEl.textContent = forceKillOthers
        ? 'Closing the running gufo process and starting the LLM server. Your message will send automatically once ready.'
        : 'No gufo process was running. Starting the LLM server — your message will send automatically once ready.';
      if (!forceKillOthers) listEl.innerHTML = '';
      progEl.classList.remove('hidden');
      progTextEl.textContent = forceKillOthers
        ? 'Closing running process & waiting for LLM…'
        : 'Waiting for LLM server to become ready…';
      errEl.classList.add('hidden');
      btnConfirm.classList.add('hidden');
      btnCancel.textContent = 'Cancel';

      const ac = new AbortController();
      gufoEnsureAbort = ac;
      const llmTabOp = beginTabOp(forceKillOthers ? 'Switching LLM' : 'Starting LLM');
      try {
        const res = await fetch('/api/chat/ensure-llm', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ force_kill_others: forceKillOthers }),
          signal: ac.signal
        });
        const data = await res.json().catch(() => ({}));
        if (settled) return;

        if (res.status === 409 && data?.status === 'other_gufo_running') {
          showConflict(data.processes || [], info.can_manage !== false);
          return;
        }
        if (!res.ok || !data?.ok) {
          progEl.classList.add('hidden');
          errEl.textContent = data?.error || `Failed to start LLM server (${res.status})`;
          errEl.classList.remove('hidden');
          btnConfirm.classList.remove('hidden');
          btnConfirm.disabled = info.can_manage === false;
          btnConfirm.textContent = forceKillOthers ? 'Retry' : 'Start LLM server';
          refreshHealth();
          return;
        }

        refreshHealth();
        toast(data.closed_others ? 'Closed running gufo process and started LLM server' : (data.started ? 'LLM server started' : 'LLM server is ready'));
        finish(true);
      } catch (e) {
        if (settled || e?.name === 'AbortError') return;
        progEl.classList.add('hidden');
        errEl.textContent = e?.message || 'Failed to contact server while starting LLM.';
        errEl.classList.remove('hidden');
        btnConfirm.classList.remove('hidden');
        btnConfirm.disabled = false;
        btnConfirm.textContent = 'Retry';
      } finally {
        endTabOp(llmTabOp);
        if (gufoEnsureAbort === ac) gufoEnsureAbort = null;
      }
    };

    const onCancel = (ev) => {
      if (ev) ev.preventDefault?.();
      finish(false);
    };
    btnCancel.onclick = onCancel;
    btnClose.onclick = onCancel;
    dlg.oncancel = onCancel;
    btnLogs.onclick = () => {
      if (typeof openLlmTerminalModal === 'function') openLlmTerminalModal();
    };
    btnConfirm.onclick = () => {
      runEnsure(true);
    };

    if (info.status === 'other_gufo_running') {
      showConflict(info.processes || [], info.can_manage !== false);
      if (!dlg.open) dlg.showModal();
    } else if (info.status === 'none_running' || info.status === 'llm_starting') {
      if (info.status === 'none_running' && info.can_manage === false) {
        toast('LLM server is not running. Ask an administrator to start it.', true);
        finish(false);
        return;
      }
      if (!dlg.open) dlg.showModal();
      runEnsure(false);
    } else {
      finish(true);
    }
  });
}

async function sendMessage(regenerate = false) {
  if (state.streaming) {
    const inp = $('#input');
    const txt = inp.value.trim();
    if (txt) {
      state.messageQueue.push({ id: 'q_' + Date.now(), content: txt, createdAt: Date.now() });
      inp.value = '';
      autoresize();
      renderMessageQueue();
      toast('Message added to queue');
    }
    return;
  }
  const input = $('#input');
  let content = input.value.trim();
  const image = await pendingImage();
  // Every attachment (images included) is saved into the working folder so the
  // model gets its path — e.g. qwen_image's edit_image edits an attached photo —
  // and the first image also goes to the model as a vision input.
  const files = state.attachments;
  if (!regenerate && !content && !image && !files.length) return;

  // Ensure the local LLM server is up (or confirm closing another running gufo process)
  // BEFORE creating a chat or clearing the composer so Cancel leaves the draft intact.
  if (!(await ensureLlmBeforeSend())) return;

  if (!state.currentId) await newConversation();

  let attachedFiles = [];
  if (!regenerate) {
    if (files.length) {
      if (!state.currentId) await newConversation();
      toast(`Saving ${files.length} file${files.length === 1 ? '' : 's'}…`);
      let saved;
      try {
        saved = await uploadAttachments();
      } catch (e) {
        toast(e.message, true);
        return;
      }
      if (saved.length) {
        const lines = saved.map((f) => `${f.path}${f.attachmentKind === 'image' ? ' (image — passable to edit_image)' : ''}`);
        content = [content, `I attached ${saved.length} file(s), saved here:\n${lines.join('\n')}`].filter(Boolean).join('\n\n');
        let skippedFirstImage = false;
        attachedFiles = saved.filter((f) => {
          if (image && !skippedFirstImage && f.attachmentKind === 'image') {
            skippedFirstImage = true;
            return false;
          }
          return true;
        });
      } else if (!content && !image) {
        toast('Could not save the attachments', true);
        return;
      }
    }
  }

  // Ask the server to record the user message and start the run.
  const convId = state.currentId;
  let ack;
  try {
    ack = await api('/chat', {
      method: 'POST',
      body: {
        conversation_id: convId,
        content,
        image_url: image || undefined,
        files: attachedFiles.length ? attachedFiles : undefined,
        regenerate,
        use_tools: $('#chk-tools').checked,
        reasoning_effort: $('#sel-effort')?.value || undefined
      }
    });
  } catch (e) {
    toast(e.message, true);
    return;
  }
  // The user row (and any truncation) now lives in the DB. Render immediately
  // from the ack when available so we attach to the SSE stream right away
  // without blocking on a full /conversations/:id round-trip (which would delay
  // or swallow fast streamed tokens).
  clearAttachments();
  input.value = '';
  autoresize();
  if (convId === state.currentId) {
    const c = current();
    if (c) {
      if (ack?.title) c.title = ack.title;
      if (ack?.workdir) c.workdir = ack.workdir;
    }
    if (ack?.title) applyTitle(ack.title, ack.workdir);
    else if (ack?.workdir) {
      const co = $('#co-workdir');
      if (co) co.value = ack.workdir;
      updateToolsHint();
    }
    if (ack && ack.user_message) {
      if (!state.messages.some((m) => m.id === ack.user_message.id)) {
        state.messages.push(ack.user_message);
      }
      renderMessages();
    } else if (regenerate) {
      // Regenerate already truncated state.messages; keep it crisp without waiting.
      renderMessages();
    }
  }
  if (ack && ack.started_at) runStartedAt.set(convId, ack.started_at);
  setRunningBadge(convId, true);
  attachToRun(convId, 0, ack && ack.started_at);
}

function maxLoadedMsgId() {
  let maxId = 0;
  for (const m of state.messages || []) {
    const id = Number(m?.id);
    if (Number.isFinite(id) && id > maxId) maxId = id;
  }
  return maxId;
}

/**
 * Build (or rebuild) the live assistant bubble for a run and stream into it.
 * `lastEventId` resumes after the given server event sequence (0 = from start);
 * `startedAt` is the server's start time, so the elapsed clock survives a
 * refresh instead of restarting when the viewer re-attaches.
 */
function attachToRun(conversationId, lastEventId = 0, startedAt = 0, opts = {}) {
  if (conversationId !== state.currentId) return; // stale attach
  detachRun();

  const node = el('div', { class: 'msg assistant' });
  node.append(el('div', { class: 'msg-avatar' }, '🤖'));
  const body = el('div', { class: 'msg-body' });
  const bubble = el('div', { class: 'bubble' });
  const contentEl = el('div', { class: 'content' });
  contentEl.innerHTML = TYPING;
  bubble.append(contentEl);
  body.append(bubble);
  const live = el('div', { class: 'msg-stats live' });
  body.append(live);
  node.append(body);
  $('#messages').append(node);

  run = {
    conversationId,
    es: null,
    lastEventId: lastEventId || 0,
    sinceMsgId: Number(opts?.sinceMsgId) || 0,
    resynced: !!opts?.resynced,
    node,
    bubble,
    live,
    contentEl,
    textBuf: '',
    textQueued: false,
    currentTextEl: contentEl,
    activeThinking: null,
    gotText: false,
    startedAt: Number(startedAt) || runStartedAt.get(conversationId) || Date.now(),
    // Last event id that belongs to the backlog replayed on attach (see the
    // 'hello' event). Replayed tokens are not live generation speed.
    replayUntil: 0,
    inReplay: false,
    replayVideoCallId: null,
    replayNeedHealth: false,
    firstTokenAt: null,
    // Time spent actually generating tokens (reasoning + answer), accumulated in
    // small increments so tool-execution and re-prefill gaps are excluded. This
    // keeps the live tok/s accurate across multi-round tool turns.
    genMs: 0,
    lastTokenAt: 0,
    outChars: 0,
    reasonChars: 0,
    stats: null,
    timer: null
  };

  // Live ⏱ tok/s readout. We don't know the real token count mid-stream, so
  // estimate from characters (~4 chars/token) — the accurate figure arrives in
  // the final 'stats' event from the server's own counters. Speed is measured
  // only over intervals where tokens are actively arriving: when a tool runs or
  // the server re-prefills there is a large gap with no tokens, and counting
  // that dead time would make the rate collapse.
  run.timer = setInterval(() => {
    if (!run) return;
    const secs = Math.max(0, (Date.now() - run.startedAt) / 1000);
    const bits = [`⏱ ${fmtDuration(secs * 1000)}`];
    if (run.genMs > 400) {
      const outTokens = (run.outChars + (run.reasonChars || 0)) / 4;
      bits.push(`⚡ ${(outTokens / (run.genMs / 1000)).toFixed(1)} tok/s gen (est.)`);
    }
    if (run.live.dataset.notice) bits.push(`· ${run.live.dataset.notice}`);
    run.live.textContent = bits.join('  ·  ');
  }, 250);

  setStreaming(true);
  scrollToBottomIfFollowing();
  openRunStream(run);
}

// A gap larger than this between two streamed tokens is treated as "not
// generating" (tool execution, re-prefill, or a pause) and excluded from the
// generation-time total, so the live tok/s reflects actual decode speed.
const CONTINUOUS_GAP_MS = 700;

/** True while the stream is still replaying events the server had buffered.
 *  Those all arrive at once, so counting them as decode speed would report an
 *  impossible rate right after a reload or a reconnect. */
function isReplay(r) {
  return r.replayUntil > 0 && r.lastEventId <= r.replayUntil;
}

/** Record a streamed token (reasoning or answer) toward generation time. */
function noteToken(r) {
  const now = Date.now();
  if (!r.firstTokenAt) r.firstTokenAt = now;
  if (r.lastTokenAt) {
    const dt = now - r.lastTokenAt;
    if (dt <= CONTINUOUS_GAP_MS) r.genMs += dt;
  }
  r.lastTokenAt = now;
}

const RUN_STREAM_EVENTS = [
  'delta', 'reasoning', 'notice', 'tool_generating', 'tool_call', 'tool_progress',
  'tool_result', 'tool_cancelled', 'tool_denied', 'tool_unavailable', 'file_created',
  'question_prompt', 'question_resolved', 'compressed', 'title', 'memory_updated', 'stats', 'done',
  'error', 'resync', 'idle',
  'task_plan', 'subagent_start', 'subagent_thought', 'subagent_tool_call',
  'subagent_tool_result', 'subagent_done', 'steer_applied', 'steer_queued',
  'task_started', 'task_finished', 'task_killed'
];
// Unnumbered SSE control events: per the HTML5 EventSource spec, events without
// an `id:` line inherit the previous event's `lastEventId`, so they must NEVER
// be filtered out by the `id <= r.lastEventId` duplicate-event guard.
const UNNUMBERED_STREAM_EVENTS = new Set(['resync', 'idle']);

/** Flush any deferred UI/terminal/scroll updates once a replay burst finishes. */
function flushReplayState(r) {
  if (!r || run !== r) return;
  r.inReplay = false;
  if (r.textBuf && r.currentTextEl) {
    r.textQueued = false;
    renderText(r);
  }
  if (r.activeThinking && r.activeThinking.buf) {
    r.activeThinking.queued = false;
    renderThinking(r);
  }
  if (r.replayVideoCallId) {
    const callId = r.replayVideoCallId;
    r.replayVideoCallId = null;
    const job = videoJobs.get(callId);
    const chip = findChip(r.bubble, callId);
    if (chip) {
      if (chip.classList.contains('is-running') && Number(job?.startedAt)) {
        chip.dataset.startedAt = String(job.startedAt);
      }
      updateToolChipVideoBtn(callId, chip);
    }
    const dlg = $('#dlg-video-progress');
    if (job && !job.userHidden && !job.done && !job.cancelled && !job.denied && dlg) {
      if (!dlg.open) openVideoProgressModal(callId);
      else if (activeVideoModalId === callId) renderVideoProgressModal();
    } else if (activeVideoModalId === callId && dlg?.open) {
      renderVideoProgressModal();
    }
  }
  if (r.replayNeedHealth) {
    r.replayNeedHealth = false;
    refreshHealth();
  }
  updateAppBusy();
  scrollToBottomIfFollowing();
}

function openRunStream(r) {
  const params = new URLSearchParams({
    conversation_id: String(r.conversationId),
    last_event_id: String(r.lastEventId)
  });
  if ((r.lastEventId === 0 || r.resynced) && r.sinceMsgId > 0) params.set('since_msg_id', String(r.sinceMsgId));
  if (r.resynced) params.set('resynced', '1');
  const url = `/api/chat/stream?${params.toString()}`;
  const es = new EventSource(url);
  r.es = es;
  for (const name of RUN_STREAM_EVENTS) {
    es.addEventListener(name, (e) => {
      if (run !== r) return;
      // Track our cursor so a reconnect resumes in the right place and duplicate
      // event ids are never applied twice. Unnumbered control events (resync/idle)
      // inherit the previous event's lastEventId per the EventSource spec, so skip
      // the duplicate-id filter for them.
      if (e.lastEventId && !UNNUMBERED_STREAM_EVENTS.has(name)) {
        const id = Number(e.lastEventId);
        if (Number.isFinite(id)) {
          if (id <= r.lastEventId) return;
          r.lastEventId = id;
        }
      }
      r.resynced = false;
      let payload = {};
      if (e.data) {
        try { payload = JSON.parse(e.data); } catch { payload = {}; }
      }
      handleRunEvent(r, name, payload);
    });
  }
  // The server tells us where the replayed backlog ends (and the true start
  // time) before sending it.
  es.addEventListener('hello', (e) => {
    if (run !== r) return;
    let d = {};
    try { d = JSON.parse(e.data); } catch { /* ignore */ }
    if (Number.isFinite(Number(d.seq))) r.replayUntil = Number(d.seq);
    if (Number(d.started_at)) r.startedAt = Number(d.started_at);
    const replayCount = Number(d.replay_count);
    r.inReplay = Number.isFinite(replayCount) ? replayCount > 0 : (r.replayUntil > r.lastEventId);
  });
  // Fired once all compacted replay events have been written. Must be handled
  // outside the numbered-event cursor guard because EventSource carries the
  // last event's id onto subsequent unnumbered events.
  es.addEventListener('replay_end', (e) => {
    if (run !== r) return;
    let d = {};
    try { d = JSON.parse(e.data); } catch { /* ignore */ }
    handleRunEvent(r, 'replay_end', d);
  });
  // A dropped connection is fine — the server run continues. Reconnect after a
  // beat, resuming from the last event id we processed.
  es.onerror = () => {
    if (run !== r || r.es !== es) return;
    es.close();
    setTimeout(() => {
      if (run === r && r.es === es) openRunStream(r);
    }, 1200);
  };
}

/** Seal the active thinking box: fold it away with a character count. */
function sealThinking(r) {
  const t = r.activeThinking;
  if (!t) return;
  const sum = t.box.querySelector('summary');
  if (sum) sum.textContent = `🧠 Thinking (${t.buf.length.toLocaleString()} characters)`;
  // Reasoning is painted on an animation frame, but a burst can be sealed
  // before that frame runs (the answer or a tool call arrives in the same
  // tick). Paint the final text now, or the box would claim N characters and
  // open to an empty body.
  t.body.innerHTML = renderMarkdown(t.buf);
  t.box.removeAttribute('open');
  r.activeThinking = null;
}
function renderText(r) {
  if (!r || !r.currentTextEl) return;
  r.currentTextEl.innerHTML = renderMarkdown(r.textBuf) + TYPING;
  scrollToBottomIfFollowing();
}
function queueTextRender(r) {
  if (!r || !r.currentTextEl || r.textQueued) return;
  r.textQueued = true;
  requestAnimationFrame(() => {
    if (run !== r) return;
    r.textQueued = false;
    renderText(r);
  });
}
/** Seal the active text block: drop the typing cursor; remove it if empty. */
function sealText(r) {
  r.textQueued = false;
  if (r.currentTextEl) {
    if (r.textBuf) r.currentTextEl.innerHTML = renderMarkdown(r.textBuf);
    else r.currentTextEl.remove();
  }
  r.currentTextEl = null;
  r.textBuf = '';
}
function renderThinking(r) {
  const t = r.activeThinking;
  if (!t) return;
  const nearBottom = t.body.scrollHeight - t.body.scrollTop - t.body.clientHeight < 80;
  t.body.innerHTML = renderMarkdown(t.buf);
  if (nearBottom) t.body.scrollTop = t.body.scrollHeight;
}
function queueThinkingRender(r) {
  if (!r.activeThinking || r.activeThinking.queued) return;
  r.activeThinking.queued = true;
  requestAnimationFrame(() => {
    if (r.activeThinking) r.activeThinking.queued = false;
    renderThinking(r);
  });
}

function handleRunEvent(r, event, d) {
  if (run !== r) return;
  if (event === 'replay_end') {
    const endSeq = Number(d?.seq);
    if (Number.isFinite(endSeq) && endSeq > r.lastEventId) r.lastEventId = endSeq;
    flushReplayState(r);
    return;
  }
  const bubble = r.bubble;
  if (event === 'delta') {
    if (!r.gotText) r.gotText = true;
    delete r.live.dataset.notice;
    sealThinking(r);
    if (!r.currentTextEl) {
      r.currentTextEl = el('div', { class: 'content' });
      bubble.append(r.currentTextEl);
    }
    if (!isReplay(r)) {
      r.outChars += (d.text || '').length;
      noteToken(r);
    }
    r.textBuf += d.text || '';
    if (!r.inReplay) queueTextRender(r);
  } else if (event === 'notice') {
    // Notices are folded into the live line so the transcript stays clean.
    r.live.dataset.notice = d.message || '';
  } else if (event === 'compressed') {
    const b = d.before_tokens || 0;
    const a = d.after_tokens || 0;
    r.live.dataset.notice = `Context compressed: ${b.toLocaleString()} → ${a.toLocaleString()} tokens`;
  } else if (event === 'title') {
    // AI generated a title for the first turn — update the header, sidebar, and workdir.
    applyTitle(d.title, d.workdir);
  } else if (event === 'reasoning') {
    // Reasoning tokens are the first thing a thinking model generates, so they
    // seed the live speed timer and count toward the estimated rate — unless
    // they are being replayed from the backlog.
    delete r.live.dataset.notice;
    if (!isReplay(r)) {
      r.reasonChars += (d.text || '').length;
      noteToken(r);
    }
    sealText(r);
    if (!r.activeThinking) {
      const box = el('details', { class: 'thinking', open: 'open' }, el('summary', {}, '🧠 Thinking…'));
      const bodyEl = el('div', { class: 'thinking-body' });
      box.append(bodyEl);
      bubble.append(box);
      r.activeThinking = { box, body: bodyEl, buf: '', queued: false };
    }
    r.activeThinking.buf += d.text || '';
    if (!r.inReplay) {
      queueThinkingRender(r);
      scheduleScrollBottom();
    }
  } else if (event === 'tool_unavailable') {
    sealThinking(r);
    sealText(r);
    const chip = buildToolChip({ id: d.id, name: d.name, status: 'unavailable' });
    bubble.append(chip);
    if (!r.inReplay) scheduleScrollBottom();
  } else if (event === 'tool_generating') {
    // Interactive questions, task plan and subagents must not show a standalone chip while generating
    if (isQuestionTool(d.name) || isPlanTool(d.name) || isSubagentTool(d.name)) {
      return;
    }
    if (!d.name) return;
    sealThinking(r);
    sealText(r);
    let chip = findChip(bubble, d.id);
    if (!chip) {
      chip = buildToolChip({ id: d.id, name: d.name, status: 'running' });
      bubble.append(chip);
    }
    const nameEl = chip.querySelector('.tool-name');
    if (nameEl && d.name && nameEl.textContent === 'tool') nameEl.textContent = d.name;
    const status = chip.querySelector('.tool-status');
    if (status) status.textContent = `generating… ${fmtTokens(d.args_chars || 0)} chars`;
    if (!r.inReplay) scheduleScrollBottom();
  } else if (event === 'tool_call') {
    sealThinking(r);
    sealText(r);
    if (isPlanTool(d.name) || isSubagentTool(d.name)) {
      const card = getOrCreateTaskRoadmapCard(bubble);
      if (isPlanTool(d.name)) {
        let tasks = [];
        try {
          const rawArgs = d.arguments;
          const parsed = typeof rawArgs === 'string' ? JSON.parse(rawArgs) : rawArgs;
          if (Array.isArray(parsed?.tasks)) tasks = parsed.tasks;
        } catch {}
        if (tasks.length) updateTaskPlanCard(card, tasks);
      } else if (isSubagentTool(d.name)) {
        setStepSubagentStart(card, {
          call_id: d.id,
          title: d.arguments?.title || 'Sub-agent task',
          task: d.arguments?.task || '',
          workspace: d.arguments?.workspace || '',
          tools: d.arguments?.tools || [],
          started_at: d.started_at
        });
      }
      if (!r.inReplay) scheduleScrollBottom();
      return;
    }

    const argsText = JSON.stringify(d.arguments ?? {}, null, 2);
    let chip = findChip(bubble, d.id);
    if (chip) {
      if (chip.classList.contains('chat-question-card')) {
        updateChatQuestionWidget(chip, d);
        applyChatQuestionState(chip, { status: 'running' });
      } else {
        const nameEl = chip.querySelector('.tool-name');
        if (nameEl && d.name) nameEl.textContent = d.name;
        let argsBlock = chip.querySelector('.tool-args');
        if (!argsBlock) {
          argsBlock = el('div', { class: 'tool-args' }, el('pre', {}));
          chip.insertBefore(argsBlock, chip.querySelector('.tool-out'));
        }
        const pre = argsBlock.querySelector('pre');
        if (pre && pre.textContent !== argsText) pre.textContent = argsText;
        applyToolState(chip, { status: 'running', startedAt: d.started_at });
      }
    } else {
      chip = buildToolChip({
        id: d.id,
        name: d.name,
        argsText,
        status: 'running',
        startedAt: d.started_at
      });
      bubble.append(chip);
    }
    if (isVideoProgressTool(d.name) && d.id) {
      const job = ensureVideoJob(d.id, d.name);
      job.done = false;
      job.cancelled = false;
      job.denied = false;
      job.error = false;
      job.paused = false;
      job.pauseMode = null;
      job.pauseState = 'running';
      if (Number(d.started_at)) job.startedAt = Number(d.started_at);
      else if (!job.startedAt) job.startedAt = Date.now();
      recordTerminalRunStart(job);
      if (!job.prompts.length && argsText) {
        const extracted = extractPromptsFromArgsText(d.name, argsText);
        if (extracted.prompts.length) {
          job.prompts = extracted.prompts;
          if (!job.promptMeta && extracted.promptMeta) job.promptMeta = extracted.promptMeta;
        }
      }
      if (r.inReplay) {
        r.replayVideoCallId = d.id;
      } else {
        updateToolChipVideoBtn(d.id, chip);
        if (!job.userHidden) openVideoProgressModal(d.id);
      }
    }
    if (!r.inReplay) scheduleScrollBottom();
  } else if (event === 'tool_progress') {
    const job = ensureVideoJob(d.id, d.tool);
    if (job) {
      if (d.tool && (!job.tool || !job.tool.includes('__') || d.tool.includes('__'))) job.tool = d.tool;
      if (Array.isArray(d.prompts) && d.prompts.length) job.prompts = d.prompts;
      if (d.prompt_meta) job.promptMeta = d.prompt_meta;
      if (d.phase) job.phase = d.phase;
      if (d.phase === 'paused') job.paused = true;
      else if (d.phase && d.phase !== 'pausing') job.paused = false;
      if ('pause_mode' in d) job.pauseMode = d.pause_mode || null;
      if ('pause_state' in d) job.pauseState = d.pause_state || 'running';
      if (d.pause_state === 'paused_between_clips' || d.phase === 'resuming') {
        if (r.inReplay) r.replayNeedHealth = true;
        else refreshHealth();
      }
      if (Number(d.started_at)) job.startedAt = Number(d.started_at);
      if (typeof d.progress === 'number' && !Number.isNaN(d.progress)) job.progress = d.progress;
      if (d.status) job.stage = d.status;
      else if (d.stage) job.stage = d.stage;
      if (d.step != null) job.step = d.step;
      if (d.total != null) job.total = d.total;
      if (d.job_id) job.jobId = d.job_id;
      if (typeof d.eta_ms === 'number') job.etaMs = d.eta_ms;
      appendVideoJobLogs(job, d.logs);
      if (r.inReplay) {
        r.replayVideoCallId = d.id;
      } else {
        const chip = findChip(bubble, d.id);
        if (chip) {
          if (chip.classList.contains('is-running') && Number(d.started_at)) {
            chip.dataset.startedAt = String(d.started_at);
          }
          updateToolChipVideoBtn(d.id, chip);
        }
        const dlg = $('#dlg-video-progress');
        if (!job.userHidden && !job.done && !job.cancelled && dlg && !dlg.open) {
          openVideoProgressModal(d.id);
        } else if (activeVideoModalId === d.id && dlg?.open) {
          scheduleVideoProgressRender();
        }
        updateAppBusy();
      }
    }
  } else if (event === 'tool_denied') {
    const chip = findChip(bubble, d.id);
    if (chip) applyToolState(chip, { status: 'denied' });
    const job = videoJobs.get(d.id);
    if (job) {
      job.done = true;
      job.denied = true;
      job.stage = 'Denied by user';
      updateToolChipVideoBtn(d.id, chip);
      if (!r.inReplay && activeVideoModalId === d.id && $('#dlg-video-progress')?.open) renderVideoProgressModal();
    }
  } else if (event === 'tool_cancelled') {
    const card = bubble.querySelector('.task-roadmap-card');
    if (card) {
      const step = card.querySelector(`.trc-step-item[data-call-id="${d.id}"]`);
      if (step) {
        setStepSubagentDone(card, {
          call_id: d.id,
          duration_ms: d.duration_ms,
          cancelled: true,
          summary: 'Sub-agent task was cancelled by user.'
        });
      }
    }
    const chip = findChip(bubble, d.id);
    if (chip) applyToolState(chip, { status: 'cancelled', durationMs: d.duration_ms });
    const job = videoJobs.get(d.id);
    if (job) {
      job.done = true;
      job.cancelled = true;
      job.durationMs = d.duration_ms ?? job.durationMs;
      job.stage = 'Cancelled by user';
      if (!isVideoGenTool(job.tool)) appendVideoJobLogs(job, ['[cancelled] Generation cancelled by user.']);
      updateToolChipVideoBtn(d.id, chip);
      if (!r.inReplay && activeVideoModalId === d.id && $('#dlg-video-progress')?.open) renderVideoProgressModal();
    }
  } else if (event === 'tool_result') {
    const chip = findChip(bubble, d.id);
    if (chip && !chip.classList.contains('is-cancelled')) {
      applyToolState(chip, {
        status: d.cancelled ? 'cancelled' : 'done',
        durationMs: d.duration_ms,
        resultText: typeof d.result === 'string' ? d.result : JSON.stringify(d.result, null, 2)
      });
    }
    const job = videoJobs.get(d.id);
    if (job) {
      const wasCancelled = !!d.cancelled || job.cancelled || !!chip?.classList.contains('is-cancelled');
      job.done = true;
      job.cancelled = wasCancelled;
      job.durationMs = d.duration_ms ?? job.durationMs;
      if (!wasCancelled) {
        const resultStr = typeof d.result === 'string' ? d.result : JSON.stringify(d.result ?? '');
        const failed = /^"?Error\b/i.test(resultStr.trim());
        job.paused = false;
        job.pauseMode = null;
        job.pauseState = 'done';
        job.error = failed;
        if (!failed) job.progress = 100;
        job.stage = failed ? 'Failed' : 'Completed';
      }
      updateToolChipVideoBtn(d.id, chip);
      if (!r.inReplay && activeVideoModalId === d.id && $('#dlg-video-progress')?.open) renderVideoProgressModal();
    }
    if (!chip || chip.classList.contains('is-cancelled')) {
      const card = bubble.querySelector('.task-roadmap-card');
      if (card) {
        const step = card.querySelector(`.trc-step-item[data-call-id="${d.id}"]`);
        if (step && !step.classList.contains('is-done') && !step.classList.contains('is-cancelled')) {
          let summary = typeof d.result === 'string' ? d.result : JSON.stringify(d.result, null, 2);
          let filesModified = [];
          const filesMatch = /\*\*Files Edited\*\*:\s*([^\n\r]+)/i.exec(summary);
          if (filesMatch && filesMatch[1] && !filesMatch[1].toLowerCase().includes('none')) {
            filesModified = filesMatch[1].split(',').map((s) => s.replace(/[`*]/g, '').trim()).filter(Boolean);
          }
          const summaryMatch = /\*\*Summary of Work Done\*\*:\s*([\s\S]*)$/i.exec(summary);
          if (summaryMatch && summaryMatch[1]) {
            summary = summaryMatch[1].trim();
          }
          setStepSubagentDone(card, {
            call_id: d.id,
            summary,
            files_modified: filesModified,
            duration_ms: d.duration_ms,
            cancelled: d.cancelled
          });
        }
      }
    }
  } else if (event === 'task_plan') {
    const card = getOrCreateTaskRoadmapCard(bubble, d.tasks);
    updateTaskPlanCard(card, d.tasks);
    if (!r.inReplay) scheduleScrollBottom();
  } else if (event === 'subagent_start') {
    const card = getOrCreateTaskRoadmapCard(bubble);
    setStepSubagentStart(card, d);
    if (!r.inReplay) scheduleScrollBottom();
  } else if (event === 'subagent_thought') {
    const card = getOrCreateTaskRoadmapCard(bubble);
    if (card) appendSubagentThought(card, d.call_id, d.text);
  } else if (event === 'subagent_tool_call') {
    const card = getOrCreateTaskRoadmapCard(bubble);
    if (card) appendSubagentToolCall(card, d.call_id, d);
  } else if (event === 'subagent_tool_result') {
    const card = getOrCreateTaskRoadmapCard(bubble);
    if (card) updateSubagentToolResult(card, d.call_id, d);
  } else if (event === 'subagent_done') {
    const card = getOrCreateTaskRoadmapCard(bubble);
    if (card) setStepSubagentDone(card, d);
    if (!r.inReplay) scheduleScrollBottom();
  } else if (event === 'steer_applied') {
    const pill = el('div', { class: 'steer-notice-pill' },
      el('span', {}, '🎯'),
      el('strong', {}, 'Steered ' + (d.target === 'subagent' ? 'sub-agent' : 'agent') + ':'),
      el('span', {}, '"' + d.content + '"')
    );
    bubble.append(pill);
    if (!r.inReplay) scheduleScrollBottom();
  } else if (event === 'task_started' || event === 'task_finished' || event === 'task_killed') {
    updateTasksBadge();
    const dlg = $('#dlg-tasks');
    if (dlg && dlg.open) loadBackgroundTasks();
  } else if (event === 'memory_updated') {
    applyMemoryBadge(d?.counts);
    const dlg = $('#dlg-memory');
    if (dlg && dlg.open) loadMemories();
  } else if (event === 'question_prompt') {
    // Replayed prompts are skipped here because openConversation() loads only
    // currently-pending questions via /api/questions/pending (and the server also
    // filters resolved prompts out of SSE replay).
    if (!isReplay(r) && (!d.conversationId || Number(d.conversationId) === state.currentId)) {
      openQuestionDialog(d);
    }
  } else if (event === 'question_resolved') {
    handleQuestionResolved(d);
  } else if (event === 'file_created') {
    appendLiveFile(bubble, r, d);
    if (!r.inReplay) scheduleScrollBottom();
  } else if (event === 'stats') {
    r.stats = d;
    r.live.textContent = statsText({
      duration_ms: d.duration_ms,
      tg_tok_s: d.tg_tok_s,
      pp_tok_s: d.pp_tok_s,
      prompt_tokens: d.prompt_tokens,
      completion_tokens: d.completion_tokens
    });
    if (d.context_tokens) updateContextMeter(d.context_tokens, d.context_window);
  } else if (event === 'done') {
    finishRun(r, d);
  } else if (event === 'error') {
    finishRun(r, { error: d.message || 'stream error' });
  } else if (event === 'resync') {
    // Buffer gap after a long disconnect — reload persisted state and re-attach
    // right after the oldest event the server still holds (never looping).
    reloadAndReattach(r.conversationId, d);
  } else if (event === 'idle') {
    // Nothing is running (e.g. we attached late). Drop the live bubble quietly.
    detachRun();
    reloadConversation(state.currentId);
  }
}

function findChip(bubble, id) {
  return [...bubble.querySelectorAll('.tool-chip, .chat-question-card, .trc-step-item')].reverse().find((c) => c.dataset.callId === id);
}

async function finishRun(r, d) {
  const convId = r.conversationId;
  setRunningBadge(convId, false);
  if (run !== r) return;
  sealThinking(r);
  sealText(r);
  detachRun();
  if (d.error) toast(d.error, true);
  await reloadConversation(convId);
  await loadConversations();
  updateChatSub();
  updateContextMeterFromMessages();
  scrollBottom(true);
}

/** Reload messages for a conversation from the DB and re-render. */
async function reloadConversation(convId) {
  if (convId !== state.currentId) return;
  try {
    const keepTurns = Math.max(INITIAL_USER_TURNS, visibleUserTurns);
    const fresh = await api(`/conversations/${convId}?limit_turns=${keepTurns}&include_changes=1`);
    // The user may have switched conversations while the fetch was in flight.
    // Re-check before painting — otherwise a slow response for the OLD chat
    // overwrites the NEW chat currently on screen (message bleed).
    if (convId !== state.currentId) return;
    state.messages = fresh.messages || [];
    state.pagination = fresh.pagination || null;
    state.fileChanges = Array.isArray(fresh.file_changes) ? fresh.file_changes : await fetchFileChanges(convId);
    if (convId !== state.currentId) return;
    renderMessages();
  } catch {
    /* ignore */
  }
}

/**
 * After a buffer gap: reload persisted state, then resume if still running.
 * `oldest` is the first event the server still retains, so resuming from
 * `oldest - 1` continues without re-rendering the truncated prefix.
 */
async function reloadAndReattach(convId, info = {}) {
  if (convId !== state.currentId) return;
  const wasLastId = run ? run.lastEventId : 0;
  const nextFrom = typeof info === 'number'
    ? (info > 0 ? info - 1 : wasLastId)
    : (Number(info?.next_from) > 0
      ? Number(info.next_from)
      : (Number(info?.oldest) > 0 ? Number(info.oldest) - 1 : wasLastId));
  const startedAt = run ? run.startedAt : runStartedAt.get(convId);
  detachRun();
  await reloadConversation(convId);
  if (convId !== state.currentId) return;
  setRunningBadge(convId, true);
  attachToRun(convId, nextFrom, startedAt, { resynced: true, sinceMsgId: maxLoadedMsgId() });
}

/** Tear down the live viewer (does NOT stop the server-side run). */
function detachRun() {
  if (!run) return;
  if (run.es) {
    try { run.es.close(); } catch { /* ignore */ }
  }
  clearInterval(run.timer);
  if (run.node) run.node.remove();
  run = null;
  setStreaming(false);
}

/** Stop the server-side generation for the conversation on screen. */
async function stopStreaming() {
  const convId = state.currentId;
  try {
    await api('/chat/stop', { method: 'POST', body: { conversation_id: convId } });
  } catch (e) {
    toast(e.message, true);
  }
  // The server emits 'done' which finishes the viewer; if nothing is running,
  // make sure the UI returns to idle anyway.
  setTimeout(() => {
    if (run && run.conversationId === convId) {
      detachRun();
      setRunningBadge(convId, false);
    }
  }, 1500);
}

function setStreaming(on) {
  state.streaming = on;
  $('#btn-send').classList.toggle('hidden', on);
  $('#btn-stop').classList.toggle('hidden', !on);
  $('#input').disabled = false;
  updateAppBusy();
  if (!on && state.messageQueue.length) {
    setTimeout(() => {
      if (!state.streaming && state.messageQueue.length) {
        const next = state.messageQueue.shift();
        renderMessageQueue();
        $('#input').value = next.content;
        sendMessage();
      }
    }, 250);
  }
}

/* ───────────────────────── Browser Tab Progress Animation ───────────────────────── */
const TAB_APP_NAME = 'RiSriGPT';
const TAB_SPINNER_FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
const tabBusyOps = new Map(); // token -> label
let tabBusyNextId = 1;
let tabSpinnerTimer = null;
let tabSpinnerFrame = 0;
let runningTasksCount = 0;

function beginTabOp(label = 'Working') {
  const token = tabBusyNextId++;
  tabBusyOps.set(token, String(label || 'Working'));
  updateAppBusy();
  return token;
}

function endTabOp(token) {
  if (token == null) return;
  if (tabBusyOps.delete(token)) updateAppBusy();
}

function activeMediaProgressJob() {
  for (const job of videoJobs.values()) {
    if (!job || job.isLlmTerminal) continue;
    if (job.done || job.cancelled || job.denied || job.error || job.paused) continue;
    return job;
  }
  return null;
}

function getTabProgressLabel() {
  const mediaJob = activeMediaProgressJob();
  if (mediaJob) {
    if (typeof mediaJob.progress === 'number' && !Number.isNaN(mediaJob.progress) && mediaJob.progress > 0 && mediaJob.progress <= 100) {
      return `${Math.round(mediaJob.progress)}%`;
    }
    const tool = String(mediaJob.tool || '');
    if (tool.includes('upscale')) return 'Upscaling';
    if (tool.includes('image')) return 'Image';
    return 'Video';
  }
  if (tabBusyOps.size > 0) {
    let last = 'Working';
    for (const v of tabBusyOps.values()) last = v;
    return last;
  }
  if (state.streaming || runningIds.size > 0) {
    if (run && run.activeThinking) return 'Thinking';
    if (run && run.bubble && run.bubble.querySelector('.tool-chip.is-running')) return 'Tool';
    if (runningIds.size > 1) return `${runningIds.size} chats`;
    return 'Generating';
  }
  if (runningTasksCount > 0) {
    return `${runningTasksCount} task${runningTasksCount === 1 ? '' : 's'}`;
  }
  return null;
}

function baseTabTitle() {
  const c = current();
  const title = (c?.title || '').trim();
  if (title && title !== 'New chat') {
    const short = title.length > 42 ? `${title.slice(0, 41)}…` : title;
    return `${short} · ${TAB_APP_NAME}`;
  }
  return TAB_APP_NAME;
}

function updateTabTitle() {
  const label = getTabProgressLabel();
  if (!label) {
    if (tabSpinnerTimer) {
      clearInterval(tabSpinnerTimer);
      tabSpinnerTimer = null;
    }
    tabSpinnerFrame = 0;
    const idle = baseTabTitle();
    if (document.title !== idle) document.title = idle;
    return;
  }
  const frame = TAB_SPINNER_FRAMES[tabSpinnerFrame % TAB_SPINNER_FRAMES.length];
  document.title = `${frame} ${label} · ${TAB_APP_NAME}`;
  if (!tabSpinnerTimer) {
    tabSpinnerTimer = setInterval(() => {
      const curLabel = getTabProgressLabel();
      if (!curLabel) {
        updateTabTitle();
        return;
      }
      tabSpinnerFrame = (tabSpinnerFrame + 1) % TAB_SPINNER_FRAMES.length;
      document.title = `${TAB_SPINNER_FRAMES[tabSpinnerFrame]} ${curLabel} · ${TAB_APP_NAME}`;
    }, 220);
  }
}

// The header spinner and browser tab title reflect ANY in-flight activity
// (chat generation, media jobs, background tasks, LLM startup, compaction, uploads).
function updateAppBusy() {
  const busy = !!state.streaming || runningIds.size > 0 || tabBusyOps.size > 0 || !!activeMediaProgressJob() || runningTasksCount > 0;
  const sp = $('#app-spinner');
  if (sp) sp.classList.toggle('hidden', !busy);
  updateTabTitle();
}

/**
 * Find the user message that started this assistant turn.
 */
function priorUserMessage(m) {
  if (!m || m.role !== 'assistant') return null;
  if (renderIndex) return renderIndex.priorUserByAssistantId.get(m.id) || null;
  for (let i = state.messages.length - 1; i >= 0; i--) {
    const x = state.messages[i];
    if (x.role === 'user' && x.id < m.id) return x;
  }
  return null;
}

/**
 * True when this assistant message is the final assistant response of its turn
 * (i.e. not followed by another assistant message in the same turn before a new user message).
 */
function isLastAssistantInTurn(m) {
  if (!m || m.role !== 'assistant') return false;
  if (renderIndex) return renderIndex.lastAssistantInTurnIds.has(m.id);
  const idx = state.messages.findIndex((x) => x.id === m.id);
  if (idx === -1) return true;
  for (let i = idx + 1; i < state.messages.length; i++) {
    const next = state.messages[i];
    if (next.role === 'user') break;
    if (next.role === 'assistant') return false;
  }
  return true;
}

/** True when an assistant reply exists after this user message. */
function hasReplyAfter(m) {
  if (renderIndex) return m.id < renderIndex.lastAssistantId;
  return state.messages.some((x) => x.role === 'assistant' && x.id > m.id);
}

/**
 * Re-answer one user message: drop everything after it, then run the turn
 * again without adding a second copy of the question. The server only removes
 * a trailing assistant row that sits *after* the last user message, so an older
 * turn's reply is never deleted by mistake.
 */
async function regenerateFrom(m) {
  if (state.streaming) return;
  if (!state.currentId) return;
  try {
    await api(`/conversations/${state.currentId}/truncate-after`, {
      method: 'POST',
      body: { message_id: m.id + 1 }
    });
    state.messages = state.messages.filter((x) => x.id <= m.id);
    state.fileChanges = (state.fileChanges || []).filter((c) => c.message_id <= m.id);
    renderMessages();
    await sendMessage(true);
  } catch (e) {
    toast(e.message, true);
  }
}

/**
 * Continue the last assistant reply without adding a visible user turn.
 * Returns true when the run was started, false when nothing was sent (so a
 * caller can restore its button instead of leaving it disabled).
 */
async function continueReply() {
  if (state.streaming) return false;
  if (!state.currentId) {
    toast('Open a chat first.', true);
    return false;
  }
  if (state.messages[state.messages.length - 1]?.role !== 'assistant') {
    toast('The last message is not a reply to continue.', true);
    return false;
  }
  if (!(await ensureLlmBeforeSend())) return false;
  const convId = state.currentId;
  let ack;
  try {
    ack = await api('/chat', {
      method: 'POST',
      body: {
        conversation_id: convId,
        continue: true,
        use_tools: $('#chk-tools').checked,
        reasoning_effort: $('#sel-effort')?.value || undefined
      }
    });
  } catch (e) {
    toast(e.message, true);
    return false;
  }
  if (ack && ack.started_at) runStartedAt.set(convId, ack.started_at);
  setRunningBadge(convId, true);
  attachToRun(convId, 0, ack && ack.started_at);
  return true;
}

/** Download this conversation as Markdown (default) or JSON. */
async function exportConversation(format = 'md') {
  if (!state.currentId) {
    toast('Open a chat first.', true);
    return;
  }
  const kind = format === 'json' ? 'json' : 'md';
  try {
    const res = await fetch(`/api/conversations/${state.currentId}/export?format=${kind}`);
    if (!res.ok) {
      let msg = `${res.status} ${res.statusText}`;
      try { msg = (await res.json()).error || msg; } catch { /* not JSON */ }
      if (res.status === 401) showLogin();
      throw new Error(msg);
    }
    const blob = await res.blob();
    const disposition = res.headers.get('Content-Disposition') || '';
    const match = disposition.match(/filename="([^"]+)"/i);
    const a = document.createElement('a');
    const url = URL.createObjectURL(blob);
    a.href = url;
    a.download = match ? match[1] : `chat.${kind}`;
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    toast(`Exported as ${kind === 'json' ? 'JSON' : 'Markdown'}`);
  } catch (e) {
    toast(`Export failed: ${e.message}`, true);
  }
}
/* ───────────────────────── Composer ───────────────────────── */
function autoresize() {
  const t = $('#input');
  t.style.height = 'auto';
  t.style.height = Math.min(t.scrollHeight, 220) + 'px';
}

/** The "+" menu holds attachments plus everything per-chat. */
function setPlusMenu(open) {
  const menu = $('#plus-menu');
  const willOpen = open ?? menu.classList.contains('hidden');
  menu.classList.toggle('hidden', !willOpen);
  $('#btn-plus').setAttribute('aria-expanded', willOpen ? 'true' : 'false');
  if (!willOpen) $('#image-url-row').classList.add('hidden');
}

/* ── Attachments ──
 * Every attachment (images included) is saved into this chat's working folder
 * on send and the model is told the path, so its file tools and qwen_image's
 * edit_image can open it; the first image also goes to the model as vision input. */
function renderAttachments() {
  const box = $('#attachments');
  box.innerHTML = '';
  box.classList.toggle('hidden', !state.attachments.length);
  for (const [i, a] of state.attachments.entries()) {
    const thumbSrc = a.previewUrl || a.url || (a.data ? `data:${a.mime};base64,${a.data}` : '');
    const isImg = a.kind === 'image' && !!thumbSrc;
    const isVid = PREVIEW_VIDEO.test(a.name || '');
    const isAud = PREVIEW_AUDIO.test(a.name || '');
    box.append(
      el('div', { class: `att${a.uploading ? ' uploading' : ''}`, title: a.serverEntry?.path || a.name },
        isImg
          ? el('img', { src: thumbSrc, alt: a.name })
          : el('span', { class: 'att-ico' }, isVid ? '🎬' : isAud ? '🎵' : '📄'),
        el('div', { class: 'att-meta' },
          el('span', { class: 'att-name' }, a.name),
          el('span', { class: 'att-sub' },
            el('span', {}, a.url ? 'image URL' : fmtSize(a.size)),
            a.fromServer ? el('span', { class: 'att-badge' }, 'server') : null
          )
        ),
        el('button', { type: 'button', class: 'att-x', title: 'Remove', onclick: () => removeAttachment(i) }, '✕'))
    );
  }
}

function removeAttachment(i) {
  state.attachments.splice(i, 1);
  renderAttachments();
}

function clearAttachments() {
  state.attachments = [];
  renderAttachments();
}

/** Files from a paste event: `clipboardData.files`, or image blobs wrapped into
 *  File objects when the source only exposes clipboard items. */
function clipboardFiles(e) {
  const direct = [...(e.clipboardData?.files || [])];
  if (direct.length) return direct;
  const items = [...(e.clipboardData?.items || [])];
  const out = [];
  for (const item of items) {
    if (item.kind !== 'file') continue;
    const blob = item.getAsFile();
    if (!blob) continue;
    // Clipboard items often have no name; give the image a sensible one.
    const ext = (blob.type.split('/')[1] || 'png').replace(/[^a-z0-9]/gi, '') || 'png';
    const name = blob.name || `pasted-image-${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}.${ext}`;
    out.push(name === blob.name ? blob : new File([blob], name, { type: blob.type || 'image/png' }));
  }
  return out;
}

/** Read picked files; the first image becomes the vision image, and every file
 *  (images included) is also saved into the chat's working folder on send. */
async function addFiles(fileList) {
  const files = [...(fileList || [])];
  if (!files.length) return;
  for (const f of files) {
    if (f.size > MAX_UPLOAD_BYTES) {
      toast(`${f.name} is larger than ${fmtSize(MAX_UPLOAD_BYTES)}`, true);
      continue;
    }
    const data = await readAsBase64(f);
    const isImage = (f.type || '').startsWith('image/');
    state.attachments.push({ name: f.name, size: f.size, mime: f.type || 'application/octet-stream', kind: isImage ? 'image' : 'file', data });
  }
  renderAttachments();
  setPlusMenu(false);
  $('#input').focus();
}

function readAsBase64(file) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).split(',')[1] || '');
    r.onerror = () => reject(new Error(`Could not read ${file.name}`));
    r.readAsDataURL(file);
  });
}

/** Downscale large attached images for the vision payload while keeping the
 *  working-folder upload full-resolution for edit_image. */
async function visionDataUrl(att) {
  if (!att?.data) return null;
  const orig = `data:${att.mime || 'image/png'};base64,${att.data}`;
  if (!orig || orig === 'data:;base64,') return null;
  let img;
  try {
    img = await new Promise((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('decode failed'));
      el.src = orig;
    });
  } catch {
    return orig;
  }
  const w = img.naturalWidth || img.width || 0;
  const h = img.naturalHeight || img.height || 0;
  if (!w || !h) return orig;
  const maxDim = Math.max(w, h);
  if (maxDim <= 2048 && att.data.length <= 2_500_000) return orig;
  const scale = maxDim > 2048 ? 2048 / maxDim : 1;
  const tw = Math.max(1, Math.round(w * scale));
  const th = Math.max(1, Math.round(h * scale));
  try {
    const canvas = document.createElement('canvas');
    canvas.width = tw;
    canvas.height = th;
    const ctx = canvas.getContext('2d');
    if (!ctx) return orig;
    ctx.drawImage(img, 0, 0, tw, th);
    let hasAlpha = false;
    if (/^image\/(png|webp|gif)$/i.test(att.mime || '')) {
      const px = ctx.getImageData(0, 0, tw, th).data;
      for (let i = 3; i < px.length; i += 4) {
        if (px[i] < 255) { hasAlpha = true; break; }
      }
    }
    const out = hasAlpha ? canvas.toDataURL('image/png') : canvas.toDataURL('image/jpeg', 0.9);
    return out && out !== 'data:,' ? out : orig;
  } catch {
    return orig;
  }
}

/** The image that goes to a vision-capable model (the first image attached). */
async function pendingImage() {
  const img = state.attachments.find((a) => a.kind === 'image' && (a.url || a.data));
  if (!img) return null;
  const value = img.url || (await visionDataUrl(img));
  // Never send an empty image — that was the phantom "blank image" bug.
  return value && value !== 'data:;base64,' ? value : null;
}

/** Save every attachment into the chat's working folder (`{path, name, size,
 *  mime}` entries). URL images are downloaded in the browser and uploaded like
 *  any other attachment; a failed download is skipped, not fatal. */
async function uploadAttachments() {
  const saved = [];
  const failed = [];
  const uploadTabOp = state.attachments.length ? beginTabOp('Uploading') : null;
  try {
    for (const a of state.attachments) {
    if (a.serverEntry) {
      saved.push(a.serverEntry);
      continue;
    }
    a.uploading = true;
    renderAttachments();
    try {
      let b64 = a.data || '';
      if (!b64 && a.url) {
        b64 = await fetchImageAsBase64(a.url);
        if (!b64) {
          failed.push(`${a.name} (download blocked (CORS?))`);
          continue;
        }
      }
      if (!b64) {
        failed.push(a.name);
        continue;
      }
      const uploadPath = (a.kind === 'image' || PREVIEW_IMAGE.test(a.name))
        ? `uploaded/${a.name}`
        : a.name;
      const entry = await api(`/conversations/${state.currentId}/fs/upload`, {
        method: 'POST',
        body: { path: uploadPath, content_base64: b64 }
      });
      entry.attachmentKind = a.kind; // not in the server entry; used to label images
      saved.push(entry);
    } catch (e) {
      console.warn('attachment upload failed', a.name, e);
      failed.push(a.name);
    } finally {
      a.uploading = false;
    }
    }
  } finally {
    endTabOp(uploadTabOp);
  }
  renderAttachments();
  if (failed.length) {
    toast(`Could not save: ${failed.join(', ')}`, true);
  }
  return saved;
}

/** Fetch an image URL in the browser and return its base64 body (no MIME
 *  prefix), or '' when it cannot be read (CORS, offline, ...). */
async function fetchImageAsBase64(url) {
  try {
    const res = await fetch(url);
    if (!res.ok) return '';
    const buf = await res.arrayBuffer();
    const bytes = new Uint8Array(buf);
    let bin = '';
    for (let i = 0; i < bytes.length; i += 0x8000) {
      bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    }
    return btoa(bin);
  } catch {
    return '';
  }
}

function attachImageUrl() {
  const row = $('#image-url-row');
  row.classList.remove('hidden');
  $('#image-url-input').focus();
}

function commitImageUrl() {
  const url = $('#image-url-input').value.trim();
  $('#image-url-row').classList.add('hidden');
  $('#image-url-input').value = '';
  if (!url) return;
  // Derive a saveable file name from the URL's last path segment when possible.
  let name = '';
  try {
    name = decodeURIComponent(new URL(url).pathname.split('/').filter(Boolean).pop() || '');
  } catch { /* not a parseable URL — fall through to a timestamped name */ }
  if (!name) {
    const ext = /\.(png|jpe?g|gif|webp|bmp|svg|avif)$/i.exec(url)?.[0] || '.png';
    name = `image-url-${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}${ext}`;
  }
  state.attachments.push({ name, size: 0, mime: 'image/url', kind: 'image', url });
  renderAttachments();
  setPlusMenu(false);
}

function updateToolsHint() {
  const c = current();
  const visible = state.mcp.filter((s) => serverEffectiveOn(s, c) && serverIsConnected(s));
  const n = visible.reduce((a, s) => a + (s.tools?.length || 0), 0);
  const offNames = state.mcp.filter((s) => s.enabled && s.status === 'connected' && !serverEffectiveOn(s, c)).map((s) => s.name);
  const chatOnlyNames = state.mcp.filter((s) => !s.enabled && serverEffectiveOn(s, c)).map((s) => s.name);
  const fullBits = [
    n
      ? `${n} tool${n === 1 ? '' : 's'} from ${visible.length} MCP server${visible.length === 1 ? '' : 's'}`
      : 'no MCP tools connected'
  ];
  if (chatOnlyNames.length) fullBits.push(`${chatOnlyNames.join(' + ')} on for this chat only`);
  if (offNames.length) fullBits.push(`${offNames.join(' + ')} off for this chat`);
  if (!offNames.length && !chatOnlyNames.length && c) fullBits.push(c.approval_mode === 'auto' ? 'auto-approve' : 'ask before changes');

  const shortBits = [n ? `${n} tool${n === 1 ? '' : 's'}` : 'no tools'];
  if (chatOnlyNames.length) shortBits.push(`${chatOnlyNames.length} chat-only`);
  if (offNames.length) shortBits.push(`${offNames.length} off`);
  else if (!chatOnlyNames.length && c) shortBits.push(c.approval_mode === 'auto' ? 'auto' : 'ask');

  const elHint = $('#hint-tools');
  if (elHint) {
    elHint.textContent = shortBits.join(' · ');
    elHint.title = fullBits.join(' · ');
  }
}

/* ───────────────────────── Health ───────────────────────── */
async function refreshHealth() {
  const pill = $('#server-status');
  pill.innerHTML = '<span class="dot dot-grey"></span><span>checking…</span>';
  try {
    // Read-only ping: available to every signed-in user, unlike the admin-only
    // settings test (which accepts unsaved base URLs/keys).
    const r = await api('/settings/health');
    state.llmOnline = !!r.ok;
    if (r.ok) {
      pill.innerHTML = `<span class="dot dot-green"></span><span>${r.modelCount} model${r.modelCount === 1 ? '' : 's'} online</span>`;
      if (r.models?.length) fillModelOptions(r.models);
    } else {
      pill.innerHTML = `<span class="dot dot-red"></span><span>server unreachable</span>`;
      pill.title = r.error || r.baseUrl || '';
    }
  } catch (e) {
    pill.innerHTML = '<span class="dot dot-red"></span><span>server unreachable</span>';
    pill.title = e.message;
  }
}

async function restartAiServer() {
  const btn = $('#btn-restart-server');
  if (btn) {
    btn.disabled = true;
    btn.textContent = '⏳ Restarting…';
  }
  const pill = $('#server-status');
  if (pill) {
    pill.innerHTML = '<span class="dot dot-grey"></span><span>restarting…</span>';
    pill.title = 'Restarting AI server…';
  }
  toast('Restarting AI server…');
  const restartTabOp = beginTabOp('Restarting AI');

  try {
    const res = await api('/settings/restart-ai-server', { method: 'POST' });
    toast(res.message || 'AI server restart initiated');
  } catch (e) {
    endTabOp(restartTabOp);
    toast(`Failed to restart AI server: ${e.message}`, true);
    if (btn) {
      btn.disabled = false;
      btn.textContent = '🔄 Restart AI';
    }
    refreshHealth();
    return;
  }

  // Poll /api/settings/health until the server is back online
  let attempts = 0;
  const maxAttempts = 45;
  const pollTimer = setInterval(async () => {
    attempts++;
    try {
      const r = await api('/settings/health');
      if (r && r.ok) {
        clearInterval(pollTimer);
        endTabOp(restartTabOp);
        toast('AI server is online');
        refreshHealth();
        if (btn) {
          btn.disabled = false;
          btn.textContent = '🔄 Restart AI';
        }
        return;
      }
    } catch {
      // still loading or restarting
    }
    if (attempts >= maxAttempts) {
      clearInterval(pollTimer);
      endTabOp(restartTabOp);
      toast('AI server restart: still waiting for server to report online', true);
      refreshHealth();
      if (btn) {
        btn.disabled = false;
        btn.textContent = '🔄 Restart AI';
      }
    }
  }, 2000);
}

let appRestarting = false;

function formatUptimeShort(seconds) {
  const s = Math.max(0, Math.floor(Number(seconds) || 0));
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${s % 60}s`;
  return `${s}s`;
}

async function fetchAppHealth() {
  const r = await fetch('/api/health', { cache: 'no-store' });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.json();
}

async function refreshAppServerInfo() {
  const infoEl = $('#app-server-info');
  if (!infoEl) return;
  try {
    const h = await fetchAppHealth();
    const parts = [];
    if (h?.pid) parts.push(`PID ${h.pid}`);
    if (typeof h?.uptime === 'number') parts.push(`up ${formatUptimeShort(h.uptime)}`);
    if (h?.restarted_from) parts.push(`restarted from ${h.restarted_from}`);
    const prefix = parts.length ? `${parts.join(' · ')} — ` : '';
    infoEl.textContent = `${prefix}Apply server updates (stops active work).`;
  } catch {
    infoEl.textContent = 'Apply server updates (stops active work).';
  }
}

function setRestartAppButtons(busy) {
  const sideBtn = $('#btn-restart-app');
  if (sideBtn) {
    sideBtn.disabled = busy;
    sideBtn.textContent = busy ? '⏳ Restarting…' : '🔁 Restart App';
  }
  const setBtn = $('#btn-settings-restart-app');
  if (setBtn) {
    setBtn.disabled = busy || !state.currentUser?.is_admin;
    setBtn.textContent = busy ? '⏳ Restarting…' : '🔁 Restart RiSriGPT';
  }
}

async function restartSelfApp() {
  if (appRestarting) return;
  if (state.currentUser && !state.currentUser.is_admin) {
    toast('Admin only: cannot restart RiSriGPT.', true);
    return;
  }

  let prevBootId = null;
  let prevPid = null;
  try {
    const h = await fetchAppHealth();
    prevBootId = h?.boot_id || null;
    prevPid = h?.pid || null;
  } catch {
    /* proceed anyway */
  }

  appRestarting = true;
  setRestartAppButtons(true);
  const tabOp = beginTabOp('Restarting app');
  toast('Restarting RiSriGPT…');

  try {
    let res;
    try {
      res = await api('/settings/restart-self', { method: 'POST', body: { force: false } });
    } catch (e) {
      if (e.status === 409 && e.data?.needs_confirm) {
        const parts = [];
        if (e.data.active_runs > 0) parts.push(`${e.data.active_runs} active chat run${e.data.active_runs === 1 ? '' : 's'}`);
        if (e.data.active_tasks > 0) parts.push(`${e.data.active_tasks} background task${e.data.active_tasks === 1 ? '' : 's'}`);
        const ok = window.confirm(`${parts.join(' and ') || 'Work'} currently running. Restarting RiSriGPT will stop it. Restart anyway?`);
        if (!ok) {
          appRestarting = false;
          endTabOp(tabOp);
          setRestartAppButtons(false);
          return;
        }
        res = await api('/settings/restart-self', { method: 'POST', body: { force: true } });
      } else {
        throw e;
      }
    }
    if (res?.boot_id) prevBootId = res.boot_id;
    if (res?.pid) prevPid = res.pid;
  } catch (e) {
    appRestarting = false;
    endTabOp(tabOp);
    setRestartAppButtons(false);
    toast(`Failed to restart RiSriGPT: ${e.message}`, true);
    return;
  }

  // Wait briefly for the old process to begin shutting down, then poll /api/health
  // until a new boot_id (or PID) responds cleanly.
  let attempts = 0;
  const maxAttempts = 60;
  const poll = async () => {
    attempts++;
    try {
      const h = await fetchAppHealth();
      const isNewInstance = prevBootId
        ? (!!h?.boot_id && h.boot_id !== prevBootId)
        : (prevPid ? (!!h?.pid && h.pid !== prevPid) : !!h?.ok);
      if (h?.ok && !h?.restarting && isNewInstance) {
        endTabOp(tabOp);
        toast('RiSriGPT restarted — reloading…');
        setTimeout(() => window.location.reload(), 250);
        return;
      }
    } catch {
      /* expected while the server restarts */
    }
    if (attempts >= maxAttempts) {
      appRestarting = false;
      endTabOp(tabOp);
      setRestartAppButtons(false);
      toast('RiSriGPT restart timed out — check server logs and reload.', true);
      return;
    }
    setTimeout(poll, 600);
  };
  setTimeout(poll, 450);
}

/* ───────────────────────── Modal & Browser Back handling ─────────────────────────
 * Every native <dialog> opened via showModal() pushes a lightweight history
 * state (keeping the exact URL / #chat=<id> intact) so pressing the browser
 * Back button closes the topmost open dialog instead of leaving the app.
 * Closing a dialog normally (✕, Esc, Save, backdrop) pops its dummy state
 * quietly so Back never gets stuck on a stale entry.
 */
const dialogHistoryStack = [];
let dialogHistorySeq = 0;
let closingFromPopstateDlg = null;
let pendingProgrammaticBacks = 0;
let dialogBackInitialized = false;
const trackedDialogCloseSet = new WeakSet();

function initDialogBackHistory() {
  if (dialogBackInitialized || typeof HTMLDialogElement === 'undefined') return;
  dialogBackInitialized = true;
  const origShowModal = HTMLDialogElement.prototype.showModal;

  HTMLDialogElement.prototype.showModal = function wrappedShowModal() {
    const wasOpen = this.open;
    if (!trackedDialogCloseSet.has(this)) {
      trackedDialogCloseSet.add(this);
      this.addEventListener('close', () => {
        if (closingFromPopstateDlg === this) return;
        const idx = dialogHistoryStack.findIndex((e) => e.dlg === this);
        if (idx === -1) return;
        const wasTop = idx === dialogHistoryStack.length - 1;
        const [entry] = dialogHistoryStack.splice(idx, 1);
        if (wasTop && history.state && history.state.risriDialogToken === entry.token) {
          pendingProgrammaticBacks++;
          try { history.back(); } catch { pendingProgrammaticBacks = Math.max(0, pendingProgrammaticBacks - 1); }
        }
      });
    }
    const ret = origShowModal.call(this);
    if (!wasOpen && this.open) {
      const token = ++dialogHistorySeq;
      dialogHistoryStack.push({ dlg: this, token });
      try {
        const prev = (history.state && typeof history.state === 'object') ? history.state : {};
        history.pushState({ ...prev, risriDialogToken: token, risriDialogId: this.id || '' }, '', window.location.href);
      } catch { /* ignore history restrictions */ }
    }
    return ret;
  };

  window.addEventListener('popstate', () => {
    if (pendingProgrammaticBacks > 0) {
      pendingProgrammaticBacks--;
      return;
    }
    while (dialogHistoryStack.length > 0) {
      const top = dialogHistoryStack[dialogHistoryStack.length - 1];
      if (history.state && history.state.risriDialogToken === top.token) break;
      dialogHistoryStack.pop();
      if (top.dlg && top.dlg.open) {
        closingFromPopstateDlg = top.dlg;
        try {
          top.dlg.dispatchEvent(new Event('cancel', { cancelable: true }));
          if (top.dlg.open) top.dlg.close();
        } finally {
          closingFromPopstateDlg = null;
        }
        break;
      }
    }
  });
}

/* ───────────────────────── Settings modal ───────────────────────── */
function openModal(sel) {
  const dlg = typeof sel === 'string' ? $(sel) : sel;
  if (dlg && !dlg.open) dlg.showModal();
}

/* ───────────────────────── Command palette (Ctrl/Cmd+K) ───────────────────────── */
let paletteItems = [];
let paletteIndex = 0;

/** Everything the palette can run, plus a jump list of conversations. */
function paletteEntries() {
  const q = ($('#palette-input')?.value || '').trim().toLowerCase();
  const commands = [
    { group: 'Actions', icon: '＋', title: 'New chat', hint: 'Ctrl+N', run: () => newConversation() },
    { group: 'Actions', icon: '☰', title: 'Toggle sidebar', run: () => toggleSidebar() },
    { group: 'Actions', icon: '🌗', title: `Theme: ${storedTheme} (cycle)`, run: () => cycleTheme() },
    { group: 'Actions', icon: '⤓', title: 'Compact context now', run: () => compactNow() },
    { group: 'Actions', icon: '⚙', title: 'Open settings', run: () => $('#btn-open-settings').click() },
    { group: 'Actions', icon: '🔄', title: 'Restart AI server', run: () => restartAiServer() },
    ...(state.currentUser?.is_admin
      ? [
          { group: 'Actions', icon: '🚀', title: 'Antigravity IDE Control', run: () => openIdeControlModal() },
          { group: 'Actions', icon: '🖥️', title: 'Remote Desktop', run: () => openRemoteDesktopModal('desktop') },
          { group: 'Actions', icon: '📸', title: 'Take Screenshot', run: () => openRemoteDesktopModal('screenshots', { autoCapture: true }) },
          { group: 'Actions', icon: '🔁', title: 'Restart RiSriGPT app', run: () => restartSelfApp() }
        ]
      : []),
    { group: 'Actions', icon: '🎭', title: 'Open personas', run: () => { renderPromptList(); openModal('#dlg-prompts'); } },
    { group: 'Actions', icon: '🔌', title: 'Open MCP servers', run: () => { loadSettings(); loadMcp(); openModal('#dlg-settings'); scrollToSection('#mcp-section'); } },
    { group: 'Actions', icon: '⎋', title: 'Sign out', run: () => doLogout() }
  ];
  if (state.currentId) {
    if (state.messages[state.messages.length - 1]?.role === 'assistant') {
      commands.push({ group: 'Actions', icon: '▶', title: 'Continue the last reply', run: () => continueReply() });
    }
    commands.push(
      { group: 'Export', icon: '⤓', title: 'Export this chat as Markdown', run: () => exportConversation('md') },
      { group: 'Export', icon: '{ }', title: 'Export this chat as JSON', run: () => exportConversation('json') }
    );
  }
  const chats = state.conversations.map((c) => ({
    group: 'Chats',
    icon: '💬',
    title: c.title || 'Untitled',
    hint: `${c.message_count || 0} msg`,
    run: () => openConversation(c.id)
  }));
  const all = [...commands, ...chats];
  const matches = q
    ? all.filter((it) => it.title.toLowerCase().includes(q) || (it.group || '').toLowerCase().includes(q))
    : all;
  return matches.slice(0, 60);
}

function renderPalette() {
  paletteItems = paletteEntries();
  if (paletteIndex >= paletteItems.length) paletteIndex = Math.max(0, paletteItems.length - 1);
  const list = $('#palette-list');
  list.innerHTML = '';
  if (!paletteItems.length) {
    list.append(el('div', { class: 'palette-empty' }, 'No matches'));
    return;
  }
  let lastGroup = null;
  paletteItems.forEach((item, i) => {
    if (item.group !== lastGroup) {
      list.append(el('div', { class: 'palette-group' }, item.group));
      lastGroup = item.group;
    }
    list.append(
      el(
        'div',
        {
          class: `palette-item${i === paletteIndex ? ' active' : ''}`,
          role: 'option',
          'aria-selected': i === paletteIndex ? 'true' : 'false',
          onclick: () => runPaletteItem(i)
        },
        el('span', { class: 'pi-ico' }, item.icon),
        el('span', { class: 'pi-title' }, item.title),
        item.hint ? el('span', { class: 'pi-hint' }, item.hint) : null
      )
    );
  });
  list.querySelector('.palette-item.active')?.scrollIntoView({ block: 'nearest' });
}

function runPaletteItem(i) {
  const item = paletteItems[i];
  if (!item) return;
  closePalette();
  // Let the dialog finish closing before an action opens another one.
  setTimeout(() => {
    try { item.run(); } catch (e) { toast(e.message, true); }
  }, 0);
}

function openPalette() {
  if (!state.currentUser) return;
  const dlg = $('#dlg-palette');
  if (!dlg || dlg.open) return;
  const input = $('#palette-input');
  input.value = '';
  paletteIndex = 0;
  renderPalette();
  dlg.showModal();
  input.focus();
}

function closePalette() {
  const dlg = $('#dlg-palette');
  if (dlg?.open) dlg.close();
}

function onPaletteKey(e) {
  if (e.key === 'ArrowDown') {
    e.preventDefault();
    if (paletteItems.length) paletteIndex = (paletteIndex + 1) % paletteItems.length;
    renderPalette();
  } else if (e.key === 'ArrowUp') {
    e.preventDefault();
    if (paletteItems.length) paletteIndex = (paletteIndex - 1 + paletteItems.length) % paletteItems.length;
    renderPalette();
  } else if (e.key === 'Enter') {
    e.preventDefault();
    runPaletteItem(paletteIndex);
  } else if (e.key === 'Escape') {
    e.preventDefault();
    closePalette();
  }
}

function switchSettingsTab(tabId) {
  const dlg = $('#dlg-settings');
  if (!dlg) return;
  const targetId = tabId.endsWith('-section') ? tabId : `${tabId}-section`;
  const tabs = dlg.querySelectorAll('.settings-tab-btn');
  const panels = dlg.querySelectorAll('.settings-tab-panel');
  tabs.forEach(btn => {
    const isTarget = btn.dataset.tab === targetId;
    btn.classList.toggle('on', isTarget);
    btn.setAttribute('aria-selected', isTarget ? 'true' : 'false');
  });
  panels.forEach(panel => {
    const isTarget = panel.id === targetId;
    panel.classList.toggle('hidden', !isTarget);
  });
  const body = dlg.querySelector('.modal-body');
  if (body) body.scrollTop = 0;
}

// Scroll an open dialog to one of its sections (used by the MCP shortcut).
function scrollToSection(sel) {
  const target = $(sel);
  if (!target) return;
  const panel = target.closest('.settings-tab-panel') || (target.classList.contains('settings-tab-panel') ? target : null);
  if (panel && panel.id) {
    switchSettingsTab(panel.id);
  }
  requestAnimationFrame(() => {
    const body = target.closest('.modal-body') || target.parentElement;
    body.scrollTop = Math.max(0, target.offsetTop - body.offsetTop - 12);
    target.scrollIntoView({ behavior: 'smooth', block: 'start' });
  });
}

async function saveSettings(e) {
  e?.preventDefault();
  if (adminOnly()) return;
  const body = {
    api_base_url: $('#set-api_base_url').value.trim(),
    model: $('#set-model').value.trim(),
    temperature: $('#set-temperature').value,
    max_tokens: $('#set-max_tokens').value,
    max_tool_rounds: $('#set-max_tool_rounds').value,
    reasoning_effort: $('#set-reasoning_effort').value,
    context_window: $('#set-context_window').value.trim(),
    context_compress_at: $('#set-context_compress_at').value.trim(),
    context_keep: $('#set-context_keep').value.trim(),
    builtin_shell_timeout: $('#set-builtin_shell_timeout').value.trim() || '120',
    aitemp_root: $('#set-aitemp_root').value.trim(),
    builtin_python_executable: $('#set-builtin_python_executable')?.value.trim() || '',
    llm_model_script: $('#set-llm_model_script').value.trim(),
    image_model_script: $('#set-image_model_script').value.trim(),
    ming_image_model_script: $('#set-ming_image_model_script')?.value.trim() || '',
    video_model_script: $('#set-video_model_script').value.trim(),
    tts_model_script: $('#set-tts_model_script')?.value.trim() || '',
    maya2_tts_model_script: $('#set-maya2_tts_model_script')?.value.trim() || '',
    acemusic_model_script: $('#set-acemusic_model_script')?.value.trim() || '',
    asr_model_script: $('#set-asr_model_script')?.value.trim() || '',
    allow_registration: $('#set-allow_registration')?.checked ? '1' : '0'
  };
  const key = $('#set-api_key').value.trim();
  if (key) body.api_key = key;
  try {
    await api('/settings', { method: 'PUT', body });
    for (const c of state.conversations) c.model = null;
    await loadSettings();
    toast('Settings saved');
    $('#dlg-settings').close();
  } catch (err) {
    toast(err.message, true);
  }
}

async function testConnection() {
  if (adminOnly()) return;
  const out = $('#test-result');
  out.classList.remove('hidden');
  out.textContent = 'Testing…';
  try {
    const r = await api('/settings/test', {
      method: 'POST',
      body: { api_base_url: $('#set-api_base_url').value.trim(), api_key: $('#set-api_key').value.trim() || undefined, model: $('#set-model').value.trim() }
    });
    out.textContent = `${r.ok ? '✅ reachable' : '❌ failed'}\nURL: ${r.baseUrl}/chat/completions\nHTTP ${r.status ?? '-'}${r.error ? '\n' + r.error : ''}${r.models ? `\nModels (${r.models.length}):\n` + r.models.join('\n') : ''}`;
    if (r.models?.length) fillModelOptions(r.models);
  } catch (e) {
    out.textContent = `❌ ${e.message}`;
  }
}

async function fetchModels() {
  if (adminOnly()) return;
  const hint = $('#models-hint');
  hint.textContent = 'Fetching…';
  try {
    const r = await api('/settings/models');
    fillModelOptions(r.models);
    hint.textContent = `${r.models.length} model(s) from ${r.baseUrl}`;
    if (r.models.length && !$('#set-model').value) $('#set-model').value = r.models[0];
  } catch (e) {
    hint.textContent = `❌ ${e.message}`;
  }
}

/* ───────────────────────── Prompts modal ───────────────────────── */
let editingPromptId = null;

function renderPromptList() {
  const list = $('#prompt-list');
  list.innerHTML = '';
  if (!state.prompts.length) {
    list.append(el('div', { class: 'muted' }, 'No prompts yet.'));
    return;
  }
  for (const p of state.prompts) {
    list.append(
      el('div', { class: 'list-card' },
        el('div', { class: 'lc-main' },
          el('div', { class: 'lc-title' }, p.name, p.is_default ? el('span', { class: 'badge default' }, 'default') : null),
          el('div', { class: 'lc-sub' }, (p.description ? p.description + ' — ' : '') + p.content)
        ),
        el('div', { class: 'lc-actions' },
          el('button', { class: 'btn', onclick: () => editPrompt(p) }, 'edit'),
          p.is_default ? null : el('button', { class: 'btn', onclick: () => makeDefaultPrompt(p.id) }, 'make default'),
          el('button', { class: 'btn btn-danger', onclick: () => deletePrompt(p.id) }, 'delete')
        )
      )
    );
  }
}

function editPrompt(p) {
  editingPromptId = p.id;
  $('#prompt-editor-title').textContent = `Edit: ${p.name}`;
  $('#p-name').value = p.name;
  $('#p-desc').value = p.description || '';
  $('#p-content').value = p.content;
  $('#p-default').checked = !!p.is_default;
  $('#btn-delete-prompt').classList.remove('hidden');
}

function resetPromptForm() {
  editingPromptId = null;
  $('#prompt-editor-title').textContent = 'New prompt';
  $('#p-name').value = '';
  $('#p-desc').value = '';
  $('#p-content').value = '';
  $('#p-default').checked = false;
  $('#btn-delete-prompt').classList.add('hidden');
}

async function savePrompt() {
  const body = {
    name: $('#p-name').value.trim(),
    description: $('#p-desc').value.trim(),
    content: $('#p-content').value,
    is_default: $('#p-default').checked
  };
  if (!body.name || !body.content.trim()) return toast('Name and content are required', true);
  const wasEditing = editingPromptId;
  try {
    const saved = wasEditing
      ? await api(`/prompts/${wasEditing}`, { method: 'PUT', body })
      : await api('/prompts', { method: 'POST', body });
    resetPromptForm();
    await loadPrompts();
    // Created from the chat bar? Apply it to this conversation straight away.
    if (!wasEditing && state.pendingNewPrompt && saved?.id && current()) {
      state.pendingNewPrompt = false;
      await api(`/conversations/${current().id}`, { method: 'PATCH', body: { prompt_id: saved.id } });
      await openConversation(current().id);
      $('dlg-prompts').close();
      return toast('Prompt saved and applied to this chat');
    }
    toast('Prompt saved');
  } catch (e) {
    toast(e.message, true);
  }
}

async function makeDefaultPrompt(id) {
  await api(`/prompts/${id}/default`, { method: 'POST' });
  await loadPrompts();
  toast('Default persona updated');
}

async function deletePrompt(id) {
  if (!confirm('Delete this system prompt? Conversations using it will keep their history.')) return;
  await api(`/prompts/${id}`, { method: 'DELETE' });
  if (editingPromptId === id) resetPromptForm();
  await loadPrompts();
}

/* ───────────────────────── MCP modal ───────────────────────── */
let editingMcpId = null;

/** Names of MCP servers the current chat has switched off. */
function chatOffServers(c) {
  const off = new Set();
  if (!c) return off;
  if (!Number(c.files_enabled ?? 1)) off.add('files');
  if (!Number(c.shell_enabled ?? 1)) off.add('shell');
  if (!Number(c.python_enabled ?? 1)) off.add('python');
  let names = [];
  try {
    names = JSON.parse(c.mcp_disabled || '[]');
  } catch {
    names = [];
  }
  if (Array.isArray(names)) for (const n of names) off.add(String(n));
  return off;
}

/** Names of MCP servers the current chat explicitly turned on despite Settings having them off. */
function chatOnServers(c) {
  const on = new Set();
  if (!c) return on;
  let names = [];
  try {
    names = JSON.parse(c.mcp_enabled || '[]');
  } catch {
    names = [];
  }
  if (Array.isArray(names)) for (const n of names) on.add(String(n));
  return on;
}

/** Whether this chat has this server switched off. */
function serverOffForChat(s, c) {
  const off = chatOffServers(c);
  return off.has(s.name) || (!!s.builtin_key && off.has(s.builtin_key));
}

/** Whether this chat explicitly overrides a Settings-off server to ON. */
function serverOnForChat(s, c) {
  const on = chatOnServers(c);
  return on.has(s.name) || (!!s.builtin_key && on.has(s.builtin_key));
}

/** Whether this MCP server is effectively active for `c`. */
function serverEffectiveOn(s, c) {
  if (!s || !c) return false;
  if (s.enabled) return !serverOffForChat(s, c);
  const builtinOn = s.builtin_key === 'files'
    ? Number(c.files_enabled ?? 1) !== 0
    : s.builtin_key === 'shell'
      ? Number(c.shell_enabled ?? 1) !== 0
      : s.builtin_key === 'python'
        ? Number(c.python_enabled ?? 1) !== 0
        : true;
  return builtinOn && serverOnForChat(s, c);
}

/** True when a server is currently connected (even if globally disabled in Settings). */
function serverIsConnected(s) {
  return !!s && (s.status === 'connected' || s.live_status === 'connected');
}

function builtinServerFor(key) {
  return state.mcp.find((s) => s.builtin_key === key) || null;
}

/** Keep #co-files-on / #co-shell-on / #co-python-on in sync with Settings + per-chat overrides. */
function syncBuiltinChatOptionSwitches(c) {
  const admin = !!state.currentUser?.is_admin;
  for (const [key, sel, label] of [
    ['files', '#co-files-on', 'File tools'],
    ['shell', '#co-shell-on', 'Shell tools'],
    ['python', '#co-python-on', 'Python tools']
  ]) {
    const chk = $(sel);
    if (!chk) continue;
    const srv = builtinServerFor(key);
    if (srv && !srv.enabled) {
      chk.checked = !!c && serverEffectiveOn(srv, c);
      chk.disabled = !admin;
      chk.title = admin
        ? (chk.checked
            ? `${srv.name} enabled for this chat only (off in Settings)`
            : `${srv.name} is off in Settings — switch on for this chat only`)
        : `${srv.name} is switched off in Settings (admin only)`;
    } else {
      chk.checked = c ? Number(c[`${key}_enabled`] ?? 1) !== 0 : true;
      chk.disabled = false;
      chk.title = `${label} on/off`;
    }
  }
}

function clearChatOverrideLocally(serverName) {
  for (const conv of state.conversations) {
    const set = chatOnServers(conv);
    if (set.delete(serverName)) {
      conv.mcp_enabled = set.size ? JSON.stringify([...set]) : null;
    }
  }
}

/**
 * Switch one MCP server on/off for the current chat.
 * If the server is off in Settings, admins can turn it on for this chat only
 * via `mcp_enabled`. Built-in sets otherwise live in their own columns.
 */
async function setServerEnabled(server, on) {
  const c = current();
  if (!c) return;
  if (!server.enabled) {
    if (!state.currentUser?.is_admin) {
      toast(`${server.name} is switched off in Settings (admin only).`, true);
      renderPlusMcp();
      syncBuiltinChatOptionSwitches(c);
      syncOptionGroups();
      return;
    }
    const set = chatOnServers(c);
    if (on) {
      set.add(server.name);
    } else {
      set.delete(server.name);
      if (server.builtin_key) set.delete(server.builtin_key);
    }
    const patch = { mcp_enabled: [...set] };
    if (server.builtin_key === 'files' || server.builtin_key === 'shell' || server.builtin_key === 'python') {
      patch[`${server.builtin_key}_enabled`] = on ? 1 : 0;
    }
    try {
      const updated = await api(`/conversations/${c.id}`, { method: 'PATCH', body: patch });
      Object.assign(c, updated);
      await loadMcp();
      const refreshed = state.mcp.find((s) => s.name === server.name);
      if (on && refreshed?.live_status === 'error') {
        toast(refreshed.error || `${server.name} failed to connect`, true);
      } else {
        toast(on ? `${server.name} enabled for this chat only` : `${server.name} turned off for this chat`);
      }
    } catch (e) {
      toast(e.message, true);
      renderPlusMcp();
      syncBuiltinChatOptionSwitches(c);
      syncOptionGroups();
    }
    return;
  }
  const key = server.builtin_key === 'files' || server.builtin_key === 'shell' || server.builtin_key === 'python'
    ? `${server.builtin_key}_enabled`
    : null;
  if (key) {
    await setChatOption({ [key]: on ? 1 : 0 });
    return;
  }
  let names = [];
  try {
    names = JSON.parse(c.mcp_disabled || '[]');
  } catch {
    names = [];
  }
  const set = new Set(Array.isArray(names) ? names.map(String) : []);
  if (on) set.delete(server.name);
  else set.add(server.name);
  try {
    const updated = await api(`/conversations/${c.id}`, { method: 'PATCH', body: { mcp_disabled: [...set] } });
    Object.assign(c, updated);
    renderPlusMcp();
    updateToolsHint();
    updateChatSub();
  } catch (e) {
    toast(e.message, true);
    renderPlusMcp();
  }
}

/**
 * Compact MCP server status lists shown inside the "+" menu, right below the
 * MCP tools toggle: built-in servers first, then servers added in Settings.
 * Each row shows a status dot, the name, tool count / override state, and a
 * switch that turns that one server on or off for this chat only.
 */
function renderPlusMcp() {
  const c = current();
  const admin = !!state.currentUser?.is_admin;
  const row = (s) => {
    const effectiveOn = c ? serverEffectiveOn(s, c) : (!!s.enabled);
    const chatOnly = !s.enabled && effectiveOn;
    const canToggle = s.enabled || admin;
    const liveStatus = s.enabled ? s.status : (s.live_status || s.status);
    const dot = !effectiveOn
      ? 'dot-grey'
      : liveStatus === 'connected'
        ? 'dot-green'
        : liveStatus === 'error'
          ? 'dot-red'
          : 'dot-grey';
    const count = !s.enabled
      ? (effectiveOn
          ? (liveStatus === 'connected' ? `${s.tools?.length || 0} tools` : liveStatus === 'error' ? 'error' : '')
          : 'Settings off')
      : (s.status === 'connected' && effectiveOn ? `${s.tools?.length || 0} tools` : '');
    const title = s.error && effectiveOn
      ? s.error
      : s.enabled
        ? `Use ${s.name} in this chat`
        : chatOnly
          ? `${s.name} is enabled for this chat only (off in Settings)`
          : canToggle
            ? `${s.name} is off in Settings — switch on for this chat only`
            : `${s.name} is switched off in Settings (admin only)`;
    const toggle = el('input', {
      type: 'checkbox',
      class: 'switch',
      title,
      'aria-label': `${s.name} in this chat`,
      disabled: canToggle ? null : 'disabled'
    });
    toggle.checked = effectiveOn;
    toggle.onchange = () => setServerEnabled(s, toggle.checked);
    const kids = [
      el('span', { class: `dot ${dot}` }),
      el('span', { class: 'pm-mcp-name' }, s.name)
    ];
    if (chatOnly) kids.push(el('span', { class: 'pm-mcp-tag' }, 'this chat'));
    kids.push(el('span', { class: 'pm-mcp-count' }, count));
    kids.push(toggle);
    return el('label', {
      class: `pm-mcp-item${!effectiveOn ? ' off' : ''}${chatOnly ? ' chat-only' : ''}`,
      title
    }, ...kids);
  };
  const builtin = state.mcp.filter((s) => s.builtin);
  const custom = state.mcp.filter((s) => !s.builtin);
  const bl = $('#pm-mcp-builtin-list');
  const cl = $('#pm-mcp-custom-list');
  if (bl) { bl.innerHTML = ''; for (const s of builtin) bl.append(row(s)); }
  if (cl) {
    cl.innerHTML = '';
    if (!custom.length) cl.append(el('div', { class: 'pm-mcp-empty' }, 'No MCP servers added yet.'));
    else for (const s of custom) cl.append(row(s));
  }
}

function renderMcpList() {
  const list = $('#mcp-list');
  list.innerHTML = '';
  if (!state.mcp.length) {
    list.append(el('div', { class: 'muted' }, 'No MCP servers configured yet. Add one below — for example the filesystem server: command “npx”, arguments [\"-y\", \"@modelcontextprotocol/server-filesystem\", \"C:\\\\tmp\"].'));
    return;
  }
  for (const s of state.mcp) {
    const badge = !s.enabled
      ? el('span', { class: 'badge off' }, 'disabled')
      : s.status === 'connected'
        ? el('span', { class: 'badge on' }, `connected · ${s.tools.length} tools`)
        : s.status === 'error'
          ? el('span', { class: 'badge err' }, 'error')
          : el('span', { class: 'badge' }, s.status);
    const chatBadge = !s.enabled && s.active_chat_count > 0
      ? el('span', { class: 'badge on', title: 'Enabled in specific chat(s) while switched off in Settings' },
          `on in ${s.active_chat_count} chat${s.active_chat_count === 1 ? '' : 's'}${s.live_status === 'error' ? ' · error' : ''}`)
      : null;
    const titleKids = [s.name, badge];
    if (chatBadge) titleKids.push(chatBadge);
    titleKids.push(s.builtin ? el('span', { class: 'badge builtin' }, 'built-in') : el('span', { class: 'badge' }, s.transport));
    const main = el('div', { class: 'lc-main' },
      el('div', { class: 'lc-title' }, ...titleKids),
      el('div', { class: 'lc-sub' }, s.error || (s.transport === 'stdio' ? `${s.command || ''} ${(s.args || []).join(' ')}` : s.url || ''))
    );
    if (s.tools?.length) {
      main.append(el('div', { class: 'tool-tags' }, ...s.tools.map((t) => el('code', { title: t.description || '' }, `${s.name}__${t.name}`))));
    }
    const approvalSel = el('select', {
      class: 'btn approval-select',
      title: 'When should the model be allowed to use this server’s tools?'
    },
      el('option', { value: 'auto' }, 'approval: auto'),
      el('option', { value: 'always' }, 'approval: always ask'),
      el('option', { value: 'never' }, 'approval: never ask')
    );
    approvalSel.value = s.approval || 'auto';
    approvalSel.onchange = async () => {
      try {
        await api(`/mcp/${s.id}`, { method: 'PUT', body: { approval: approvalSel.value, enabled: !!s.enabled } });
        toast(`approval policy: ${approvalSel.value}`);
      } catch (e) {
        toast(e.message, true);
      }
      await loadMcp();
    };

    const actions = s.builtin
      ? [
          approvalSel,
          el('button', { class: 'btn', onclick: () => connectMcp(s.id) }, 'reconnect'),
          el('button', {
            class: `btn ${s.enabled ? 'btn-danger' : 'btn-primary'}`,
            onclick: () => toggleMcp(s.id, !s.enabled)
          }, s.enabled ? 'switch off' : 'switch on')
        ]
      : [
          approvalSel,
          el('button', { class: 'btn', onclick: () => connectMcp(s.id) }, 'reconnect'),
          el('button', { class: 'btn', onclick: () => editMcp(s) }, 'edit'),
          el('button', { class: 'btn btn-danger', onclick: () => deleteMcp(s.id) }, 'delete')
        ];
    list.append(el('div', { class: 'list-card' }, main, el('div', { class: 'lc-actions' }, ...actions)));
  }
}

function editMcp(s) {
  editingMcpId = s.id;
  $('#mcp-editor-title').textContent = `Edit: ${s.name}`;
  $('#m-name').value = s.name;
  $('#m-transport').value = s.transport;
  $('#m-command').value = s.command || '';
  $('#m-url').value = s.url || '';
  $('#m-args').value = JSON.stringify(s.args || []);
  $('#m-env').value = s.env && Object.keys(s.env).length ? JSON.stringify(s.env, null, 2) : '';
  $('#m-headers').value = s.headers && Object.keys(s.headers).length ? JSON.stringify(s.headers, null, 2) : '';
  $('#m-enabled').checked = !!s.enabled;
  $('#btn-delete-mcp').classList.remove('hidden');
  const drawer = $('#mcp-editor-drawer');
  if (drawer) {
    drawer.open = true;
    drawer.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }
}

function resetMcpForm() {
  editingMcpId = null;
  $('#mcp-editor-title').textContent = '＋ Add MCP server';
  for (const id of ['#m-name', '#m-command', '#m-url', '#m-args', '#m-env', '#m-headers']) $(id).value = '';
  $('#m-transport').value = 'stdio';
  $('#m-enabled').checked = true;
  $('#btn-delete-mcp').classList.add('hidden');
  $('#mcp-result').classList.add('hidden');
}

function parseJsonField(value, fallback, label) {
  if (!value.trim()) return fallback;
  try {
    return JSON.parse(value);
  } catch (e) {
    throw new Error(`${label} is not valid JSON: ${e.message}`);
  }
}

async function saveMcp() {
  if (adminOnly()) return;
  const out = $('#mcp-result');
  out.classList.remove('hidden');
  out.textContent = 'Saving and connecting…';
  let body;
  try {
    body = {
      name: $('#m-name').value.trim(),
      transport: $('#m-transport').value,
      command: $('#m-command').value.trim(),
      url: $('#m-url').value.trim(),
      args: parseJsonField($('#m-args').value, [], 'Arguments'),
      env: parseJsonField($('#m-env').value, {}, 'Environment'),
      headers: parseJsonField($('#m-headers').value, {}, 'Headers'),
      enabled: $('#m-enabled').checked
    };
  } catch (e) {
    out.textContent = `❌ ${e.message}`;
    return;
  }
  try {
    const r = editingMcpId ? await api(`/mcp/${editingMcpId}`, { method: 'PUT', body }) : await api('/mcp', { method: 'POST', body });
    if (body.enabled && body.name) clearChatOverrideLocally(body.name);
    out.textContent = `✅ saved — ${r.connect?.status}${r.connect?.error ? ': ' + r.connect.error : ''}`;
    resetMcpForm();
    await loadMcp();
  } catch (e) {
    out.textContent = `❌ ${e.message}`;
  }
}

async function connectMcp(id) {
  if (adminOnly()) return;
  try {
    const r = await api(`/mcp/${id}/connect`, { method: 'POST' });
    toast(`connected: ${r.toolCount} tool(s)`);
  } catch (e) {
    toast(e.message, true);
  }
  await loadMcp();
}

async function toggleMcp(id, enabled) {
  if (adminOnly()) return;
  const target = state.mcp.find((s) => s.id === id);
  try {
    await api(`/mcp/${id}`, { method: 'PUT', body: { enabled } });
    if (enabled && target) clearChatOverrideLocally(target.name);
    toast(enabled ? 'Server switched on' : 'Server switched off');
  } catch (e) {
    toast(e.message, true);
  }
  await loadMcp();
}

async function deleteMcp(id) {
  if (adminOnly()) return;
  if (!confirm('Remove this MCP server?')) return;
  await api(`/mcp/${id}`, { method: 'DELETE' });
  if (editingMcpId === id) resetMcpForm();
  await loadMcp();
}

/* ───────────────────────── Tool approvals ─────────────────────────
 * The server parks a mutating tool call until the user answers. Pending calls
 * arrive on a dedicated stream so they survive a reload or a tab switch.
 */
const approvalCards = new Map();
let approvalStream = null;

/**
 * Unified per-user SSE stream (`/api/events/stream`) multiplexing both tool
 * approval prompts and interactive questions over a single HTTP connection.
 * Halves permanent EventSource usage per tab so HTTP/1.1 sockets stay free
 * for fast conversation loads and media.
 */
let userEventsStream = null;
function connectUserEventsStream() {
  if (userEventsStream) return;
  const src = new EventSource('/api/events/stream');
  userEventsStream = src;
  approvalStream = src;
  questionStream = src;
  src.addEventListener('approval_request', (e) => {
    try { showApproval(JSON.parse(e.data)); } catch {}
  });
  src.addEventListener('approval_resolved', (e) => {
    try {
      const d = JSON.parse(e.data);
      removeApproval(d.id, d.allowed ? 'allowed' : 'denied');
    } catch {}
  });
  src.addEventListener('question_prompt', (e) => {
    try {
      const d = JSON.parse(e.data);
      if (!d.conversationId || Number(d.conversationId) === state.currentId) {
        openQuestionDialog(d);
      }
    } catch {}
  });
  src.addEventListener('question_resolved', (e) => {
    try {
      const d = JSON.parse(e.data);
      handleQuestionResolved(d);
    } catch {}
  });
  src.addEventListener('keepalive', () => {});
  src.onerror = () => {
    // EventSource reconnects by itself; nothing to do but stop the noise.
  };
}

function disconnectUserEventsStream() {
  if (!userEventsStream) return;
  try { userEventsStream.close(); } catch {}
  userEventsStream = null;
  approvalStream = null;
  questionStream = null;
}

function connectApprovalStream() {
  connectUserEventsStream();
}

function disconnectApprovalStream() {
  disconnectUserEventsStream();
}

function showApproval(meta) {
  if (approvalCards.has(meta.id)) return;

  const detail = el('div', { class: 'approval-detail' }, meta.detail || '');
  if (meta.body) detail.append(el('pre', { class: 'approval-body' }, meta.body));

  const card = el('div', { class: 'approval-card' },
    el('div', { class: 'approval-head' },
      el('span', { class: 'approval-icon' }, meta.kind === 'command' ? '💻' : meta.kind === 'file' ? '📄' : '🔌'),
      el('strong', {}, meta.title || `Run ${meta.name}`),
      el('code', { class: 'approval-tool' }, meta.name)
    ),
    detail,
    meta.extra ? el('div', { class: 'muted approval-extra' }, meta.extra) : null,
    el('div', { class: 'approval-actions' },
      el('button', { class: 'btn btn-primary', onclick: () => answerApproval(meta.id, true, 'once') }, 'Allow'),
      el('button', { class: 'btn', onclick: () => answerApproval(meta.id, true, 'conversation') }, 'Allow for this chat'),
      el('button', { class: 'btn', onclick: () => answerApproval(meta.id, true, 'always') }, 'Always allow'),
      el('button', { class: 'btn btn-danger', onclick: () => answerApproval(meta.id, false, 'once') }, 'Deny')
    )
  );
  approvalCards.set(meta.id, card);
  $('#approvals').append(card);
  card.scrollIntoView({ block: 'nearest' });
}

function removeApproval(id, outcome) {
  const card = approvalCards.get(id);
  if (!card) return;
  approvalCards.delete(id);
  card.classList.add('resolved');
  card.textContent = outcome === 'allowed' ? '✓ Allowed' : '✕ Denied';
  setTimeout(() => card.remove(), 1800);
}

async function answerApproval(id, allowed, scope) {
  try {
    await api(`/approvals/${id}`, { method: 'POST', body: { allowed, scope } });
  } catch (e) {
    toast(e.message, true);
    removeApproval(id, false);
  }
}

/* ───────────────────────── Interactive Questions & Dialog ───────────────────────── */

let questionStream = null;
let activeQuestionMeta = null;

function handleQuestionResolved(d) {
  if (!d) return;
  const active = activeQuestionMeta;
  if (!active || active.id === d.id || (d.toolCallId && active.toolCallId === d.toolCallId) || active.toolCallId === d.id) {
    closeQuestionDialog();
  }
  const inChatWidgets = document.querySelectorAll('.chat-question-card');
  for (const w of inChatWidgets) {
    if (w.dataset.callId === d.id || (d.toolCallId && w.dataset.callId === d.toolCallId)) {
      applyChatQuestionState(w, {
        status: d.cancelled ? 'cancelled' : 'done',
        resultText: d.answers?.[0]?.answer || (d.cancelled ? 'Skipped' : 'Answer submitted')
      });
    }
  }
}

function connectQuestionStream() {
  connectUserEventsStream();
}

function disconnectQuestionStream() {
  disconnectUserEventsStream();
}

async function loadPendingQuestions(convId) {
  const targetId = Number(convId);
  if (!targetId) return;
  try {
    const res = await api('/questions/pending?conversation_id=' + targetId);
    if (state.currentId !== targetId) return;
    if (res.questions && Array.isArray(res.questions) && res.questions.length > 0) {
      openQuestionDialog(res.questions[0]);
    }
  } catch {}
}

function clearQuestionPrompts() {
  closeQuestionDialog();
}

/** Open the dedicated interactive modal question dialog */
function openQuestionDialog(meta) {
  if (!meta || (!meta.id && !meta.toolCallId)) return;
  const dlg = $('#dlg-question');
  if (!dlg) return;
  // Idempotent: if the exact same question is already open (e.g. delivered by both
  // /api/questions/stream and /api/chat/stream), keep the user's current selections.
  if (
    dlg.open &&
    activeQuestionMeta &&
    ((meta.id && activeQuestionMeta.id === meta.id) ||
      (meta.toolCallId && activeQuestionMeta.toolCallId === meta.toolCallId))
  ) {
    return;
  }
  activeQuestionMeta = meta;

  const titleEl = $('#question-dlg-title');
  const bodyEl = $('#question-dlg-body');
  const submitBtn = $('#btn-question-dlg-submit');
  const skipBtn = $('#btn-question-dlg-skip');
  const closeBtn = $('#btn-question-dlg-close');

  if (skipBtn) {
    skipBtn.disabled = false;
    skipBtn.textContent = 'Skip';
  }
  if (submitBtn) {
    submitBtn.textContent = 'Submit Answer';
  }

  const questions = meta.questions || [];
  const primaryQ = questions[0];
  const headerText = primaryQ?.header || 'Question from Assistant';

  if (titleEl) {
    titleEl.innerHTML = '<span class="q-ico">💬</span> ' + escapeHtml(headerText);
  }

  bodyEl.innerHTML = '';
  const stateByQ = new Map();

  for (const q of questions) {
    const qBlock = el('div', { class: 'question-block', 'data-qid': q.id });
    if (q.header && questions.length > 1) {
      qBlock.append(el('div', { class: 'question-category' }, q.header));
    }
    qBlock.append(el('div', { class: 'question-text' }, q.question));

    const qState = { selected: new Set(), customInput: null };
    stateByQ.set(q.id, qState);

    if (Array.isArray(q.options) && q.options.length) {
      const optsWrap = el('div', { class: 'question-options' });
      for (const opt of q.options) {
        const ind = el('span', { class: 'opt-indicator' }, q.multiSelect ? '☐' : '○');
        const content = el('div', { class: 'opt-content' },
          el('div', { class: 'opt-label' }, opt.label),
          opt.description ? el('div', { class: 'opt-desc' }, opt.description) : null
        );
        const optBtn = el('button', {
          type: 'button',
          class: 'question-opt-btn',
          onclick: (ev) => {
            ev.preventDefault();
            if (q.multiSelect) {
              if (qState.selected.has(opt.label)) {
                qState.selected.delete(opt.label);
                optBtn.classList.remove('selected');
                ind.textContent = '☐';
              } else {
                qState.selected.add(opt.label);
                optBtn.classList.add('selected');
                ind.textContent = '☑';
              }
            } else {
              qState.selected.clear();
              qState.selected.add(opt.label);
              optsWrap.querySelectorAll('.question-opt-btn').forEach((b) => {
                b.classList.remove('selected');
                const i = b.querySelector('.opt-indicator');
                if (i) i.textContent = '○';
              });
              optBtn.classList.add('selected');
              ind.textContent = '●';
            }
            updateDlgSubmitState();
          }
        }, ind, content);
        optsWrap.append(optBtn);
      }
      qBlock.append(optsWrap);
    }

    const customInp = el('input', {
      type: 'text',
      class: 'question-custom-input',
      placeholder: q.options?.length ? 'Or write your own answer / details…' : 'Write your answer here…',
      oninput: () => updateDlgSubmitState(),
      onkeydown: (e) => {
        if (e.key === 'Enter' && !e.shiftKey) {
          e.preventDefault();
          if (submitBtn && !submitBtn.disabled) submitBtn.click();
        }
      }
    });
    qState.customInput = customInp;
    qBlock.append(el('div', { class: 'question-custom-wrap' }, customInp));
    bodyEl.append(qBlock);
  }

  function updateDlgSubmitState() {
    let hasAny = false;
    for (const [_, s] of stateByQ) {
      if (s.selected.size > 0 || (s.customInput?.value && s.customInput.value.trim())) {
        hasAny = true;
        break;
      }
    }
    if (submitBtn) {
      submitBtn.disabled = !hasAny;
      submitBtn.textContent = 'Submit Answer';
    }
  }
  updateDlgSubmitState();

  const qTargetId = meta.toolCallId || meta.id;

  if (submitBtn) {
    submitBtn.onclick = async (ev) => {
      ev.preventDefault();
      submitBtn.disabled = true;
      submitBtn.textContent = 'Submitting…';
      if (skipBtn) skipBtn.disabled = true;

      const answers = [];
      let primaryAnswer = '';
      for (const [qId, s] of stateByQ) {
        const qBlock = bodyEl.querySelector('.question-block[data-qid="' + qId + '"]');
        const qTitle = qBlock?.querySelector('.question-text')?.textContent || 'Question';
        const selected = Array.from(s.selected);
        const custom = s.customInput ? s.customInput.value.trim() : '';
        const combined = selected.length ? selected.join(', ') + (custom ? ' (' + custom + ')' : '') : custom;
        if (!primaryAnswer) primaryAnswer = combined;
        answers.push({
          id: qId,
          question: qTitle,
          selectedOptions: selected,
          customText: custom,
          answer: combined
        });
      }

      try {
        await api('/questions/' + encodeURIComponent(qTargetId) + '/answer', { method: 'POST', body: { answers } });
        // Immediately update matching in-chat widget to show user's answer!
        const inChatWidgets = document.querySelectorAll('.chat-question-card');
        for (const w of inChatWidgets) {
          if (w.dataset.callId === meta.id || w.dataset.callId === meta.toolCallId) {
            applyChatQuestionState(w, {
              status: 'done',
              resultText: primaryAnswer
            });
          }
        }
        closeQuestionDialog();
      } catch (e) {
        toast(e.message || 'Failed to submit answer', true);
        submitBtn.disabled = false;
        submitBtn.textContent = 'Submit Answer';
        if (skipBtn) skipBtn.disabled = false;
      }
    };
  }

  if (skipBtn) {
    skipBtn.onclick = async (ev) => {
      ev.preventDefault();
      skipBtn.disabled = true;
      skipBtn.textContent = 'Skipping…';
      try {
        await api('/questions/' + encodeURIComponent(qTargetId) + '/cancel', { method: 'POST', body: { reason: 'User skipped question.' } });
      } catch (e) {
        console.warn('Skip error:', e.message);
      }
      const inChatWidgets = document.querySelectorAll('.chat-question-card');
      for (const w of inChatWidgets) {
        if (w.dataset.callId === meta.id || w.dataset.callId === meta.toolCallId) {
          applyChatQuestionState(w, { status: 'cancelled' });
        }
      }
      closeQuestionDialog();
    };
  }

  if (closeBtn) {
    closeBtn.onclick = (ev) => {
      ev.preventDefault();
      if (skipBtn) skipBtn.click();
      else closeQuestionDialog();
    };
  }

  dlg.oncancel = () => {
    // When closed with Esc
    api('/questions/' + encodeURIComponent(qTargetId) + '/cancel', { method: 'POST', body: { reason: 'User closed dialog.' } }).catch(() => {});
    const inChatWidgets = document.querySelectorAll('.chat-question-card');
    for (const w of inChatWidgets) {
      if (w.dataset.callId === meta.id || w.dataset.callId === meta.toolCallId) {
        applyChatQuestionState(w, { status: 'cancelled' });
      }
    }
    activeQuestionMeta = null;
  };

  try {
    if (!dlg.open) dlg.showModal();
  } catch {}
}

function closeQuestionDialog() {
  const dlg = $('#dlg-question');
  if (dlg && dlg.open) dlg.close();
  activeQuestionMeta = null;
  const skipBtn = $('#btn-question-dlg-skip');
  if (skipBtn) {
    skipBtn.disabled = false;
    skipBtn.textContent = 'Skip';
  }
  const submitBtn = $('#btn-question-dlg-submit');
  if (submitBtn) {
    submitBtn.textContent = 'Submit Answer';
  }
}

/* ───────────────────────── Auth (login / users) ───────────────────────── */

async function fetchAuthStatus() {
  return api('/auth/status', { __noAuthGate: true });
}

let loginMode = 'login'; // 'login' | 'register'

function showLogin() {
  const ov = $('#login-overlay');
  if (!ov || !ov.classList.contains('hidden')) return;
  ov.classList.remove('hidden');
  $('#login-error')?.classList.add('hidden');
  $('#login-password').value = '';
  setLoginMode(loginMode);
  setTimeout(() => $('#login-username')?.focus(), 50);
}

function hideLogin() {
  $('#login-overlay')?.classList.add('hidden');
}

// Switch the overlay between "Sign in" and "Create account" (setup when first
// user, otherwise register a new ordinary user). The sign-up switch is hidden
// while registration is closed; the first account is always allowed.
function setLoginMode(mode) {
  const canRegister = state.needsSetup || state.openRegistration;
  if (!canRegister) mode = 'login';
  loginMode = mode;
  const isSetup = mode === 'register' && state.needsSetup;
  $('#login-title').textContent = mode === 'register' ? (isSetup ? 'Create the admin account' : 'Create an account') : 'Sign in';
  $('#login-sub').textContent = mode === 'register'
    ? (isSetup ? 'You are the first user, so this account will be the administrator and will receive any existing chats.' : 'Choose a username and password.')
    : (canRegister ? 'Sign in to continue.' : 'Sign in to continue. New accounts are created by an admin.');
  $('#login-submit').textContent = mode === 'register' ? (isSetup ? 'Create admin account' : 'Create account') : 'Sign in';
  $('#login-switch-text').textContent = mode === 'register' ? 'Already have an account?' : 'No account?';
  $('#login-toggle').textContent = mode === 'register' ? 'Sign in' : 'Create one';
  $('#login-switch-text').classList.toggle('hidden', !canRegister);
  $('#login-toggle').classList.toggle('hidden', !canRegister);
  $('#login-password').autocomplete = mode === 'register' ? 'new-password' : 'current-password';
}

async function submitLogin(e) {
  e.preventDefault();
  const username = $('#login-username').value.trim();
  const password = $('#login-password').value;
  const err = $('#login-error');
  err.classList.add('hidden');
  const btn = $('#login-submit');
  btn.disabled = true;
  try {
    const path = loginMode === 'register' ? '/auth/register' : '/auth/login';
    const r = await api(path, { method: 'POST', body: { username, password }, __noAuthGate: true });
    state.currentUser = r.user;
    state.needsSetup = false;
    if (loginMode === 'register' && r.claimed_conversations) {
      toast(`${r.claimed_conversations} existing chat${r.claimed_conversations === 1 ? '' : 's'} moved to your account`);
    }
    hideLogin();
    await afterLogin();
  } catch (ex) {
    err.textContent = ex.message;
    err.classList.remove('hidden');
  } finally {
    btn.disabled = false;
  }
}

async function afterLogin() {
  renderUserChip();

  // Launch all critical startup requests immediately in parallel while all
  // HTTP/1.1 browser sockets are completely free (background SSE and health
  // pings start right after the active conversation paints).
  const savedId = readSavedConvId();
  const prefetchedConvPromise = savedId
    ? api(`/conversations/${savedId}?limit_turns=${INITIAL_USER_TURNS}&include_changes=1`).catch(() => null)
    : null;
  const runningPromise = api('/chat/running').catch(() => null);
  const convsPromise = loadConversations();
  const metaPromise = Promise.all([
    loadSettings({ deferPassive: true }),
    loadPrompts(),
    loadMcp()
  ]);

  let openedEarly = false;
  if (savedId && prefetchedConvPromise) {
    const [prefetched, runningData] = await Promise.all([prefetchedConvPromise, runningPromise]);
    if (runningData) applyRunningData(runningData, { attach: false, renderSidebar: false });
    if (prefetched && prefetched.id) {
      // Paint the restored conversation & attach to any active run immediately
      // without waiting for settings / prompts / MCP / full sidebar list.
      await openConversation(savedId, { prefetched: Promise.resolve(prefetched) });
      openedEarly = true;
    }
  }

  await Promise.all([convsPromise, metaPromise, runningPromise]);
  applyAdminUi();
  fillModelOptions(state.settings.model ? [state.settings.model] : []);

  const runningData = await runningPromise;
  if (runningData) applyRunningData(runningData, { attach: false, renderSidebar: true });

  if (openedEarly) {
    // Sync active chat metadata into the freshly loaded sidebar & selects.
    const c = current();
    if (c) {
      $('#sel-prompt').value = c.prompt_id ?? '';
      if ($('#sel-effort')) $('#sel-effort').value = c.reasoning_effort || state.settings.reasoning_effort || 'auto';
      highlightActiveConv(c.id);
      renderParentCrumb();
      renderChatOptions();
      updateChatSub();
    } else if (state.conversations.length) {
      await openConversation(state.conversations[0].id);
    }
    if (runningIds.has(state.currentId) && !run) {
      attachToRun(state.currentId, 0, runStartedAt.get(state.currentId), { sinceMsgId: maxLoadedMsgId() });
    }
  } else if (state.conversations.length) {
    const savedExists = savedId && state.conversations.some((c) => c.id === savedId);
    const targetId = savedExists ? savedId : state.conversations[0].id;
    await openConversation(targetId);
  } else {
    saveActiveConvId(null);
    renderMessages();
    renderChatOptions();
  }

  updateToolsHint();
  // Start unified background SSE and passive pollers now that the conversation is painted.
  connectUserEventsStream();
  if (state.currentUser?.is_admin) renderAllUsersLists();
  refreshHealth();
  refreshAppServerInfo();
  loadMemoriesSummary();
  if (!authPollTimer) authPollTimer = setInterval(refreshRunning, 4000);
  startSystemMetricsPolling();
}

function renderUserChip() {
  const u = state.currentUser;
  const chip = $('#user-chip');
  if (!u) { chip.classList.add('hidden'); return; }
  chip.classList.remove('hidden');
  $('#user-avatar').textContent = u.username[0].toUpperCase();
  $('#user-name').textContent = u.username;
  $('#user-menu-name').textContent = u.username;
  $('#user-menu-role').textContent = u.is_admin ? 'admin' : 'user';
  $('#btn-manage-users').classList.toggle('hidden', !u.is_admin);
  applyAdminUi();
}

/** Guard an action that only admins may perform. Returns true when blocked. */
function adminOnly() {
  if (state.currentUser?.is_admin) return false;
  toast('Only an administrator can change that.', true);
  return true;
}

/**
 * Settings and MCP configuration are global (and MCP stdio servers can run any
 * command on this machine), so ordinary users only get a read-only view.
 * "Forget remembered approvals" stays available: grants are per user now.
 */
/* ───────────────────────── YouTube upload dialog ───────────────────────── */
let ytUploadState = {
  file: null,
  userDataDir: 'C:\\AI\\ChromeProfile',
  chromeEnabled: true,
  chromeInstalled: true,
  abort: null,
  uploading: false,
  wired: false
};

function updateYtTitleCount() {
  const inp = $('#yt-title');
  const cnt = $('#yt-title-count');
  if (inp && cnt) cnt.textContent = `${inp.value.length} / 100`;
}

function updateYtSubmitState() {
  const submit = $('#yt-submit-btn');
  const openStudio = $('#yt-open-studio');
  const ready = ytUploadState.chromeEnabled !== false && ytUploadState.chromeInstalled !== false;
  if (openStudio) openStudio.disabled = !ready || ytUploadState.uploading;
  if (submit) {
    submit.disabled = !ready || !ytUploadState.file?.path || ytUploadState.uploading;
    submit.textContent = ytUploadState.uploading ? 'Uploading…' : ($('#yt-draft')?.checked ? 'Prepare draft' : 'Upload to YouTube');
  }
}

function renderYtResult(kind, htmlContent) {
  const box = $('#yt-result');
  if (!box) return;
  box.className = `yt-result is-${kind}`;
  box.innerHTML = htmlContent;
  box.classList.remove('hidden');
}

async function loadYoutubeChromeStatus() {
  const convId = state.currentId;
  const dbgBar = $('#yt-debug-status');
  if (!dbgBar || !convId) return;
  dbgBar.className = 'yt-debug-bar muted';
  dbgBar.textContent = 'Checking Chrome status…';
  try {
    const data = await api(`/conversations/${convId}/youtube/status`);
    ytUploadState.userDataDir = data.userDataDir || 'C:\\AI\\ChromeProfile';
    ytUploadState.chromeEnabled = data.chromeEnabled !== false;
    ytUploadState.chromeInstalled = data.chromeInstalled !== false;
    const heading = $('#yt-profile-heading');
    if (heading) heading.textContent = `Chrome profile: ${ytUploadState.userDataDir}`;
    if (data.chromeEnabled === false) {
      dbgBar.className = 'yt-debug-bar is-warn';
      dbgBar.textContent = 'Chrome automation ("chrome") is switched off for this chat. Enable it in chat setup or Settings → MCP Servers.';
    } else if (data.chromeInstalled === false) {
      dbgBar.className = 'yt-debug-bar is-err';
      dbgBar.textContent = 'Google Chrome was not found on this machine.';
    } else if (data.running) {
      dbgBar.className = 'yt-debug-bar is-ok';
      dbgBar.textContent = `Chrome is running with ${ytUploadState.userDataDir} (port ${data.port}). Ready to upload.`;
    } else {
      dbgBar.className = 'yt-debug-bar is-ok';
      dbgBar.textContent = `Ready — Chrome will launch with ${ytUploadState.userDataDir}. Click "Open YouTube Studio" first if you need to sign in.`;
    }
  } catch (e) {
    dbgBar.className = 'yt-debug-bar is-err';
    dbgBar.textContent = e.message || 'Could not check Chrome status.';
  }
  updateYtSubmitState();
}

function wireYoutubeUploadDialog() {
  if (ytUploadState.wired) return;
  ytUploadState.wired = true;
  const dlg = $('#dlg-youtube-upload');
  if (!dlg) return;

  const closeOrCancel = () => {
    if (ytUploadState.uploading && ytUploadState.abort) {
      ytUploadState.abort.abort();
      return;
    }
    dlg.close();
  };
  $('#yt-close-x')?.addEventListener('click', closeOrCancel);
  $('#yt-cancel-btn')?.addEventListener('click', closeOrCancel);
  $('#yt-refresh-status')?.addEventListener('click', () => loadYoutubeChromeStatus());
  $('#yt-title')?.addEventListener('input', updateYtTitleCount);
  $('#yt-draft')?.addEventListener('change', updateYtSubmitState);
  $('#yt-open-studio')?.addEventListener('click', async () => {
    const convId = state.currentId;
    if (!convId) return;
    try {
      const res = await api(`/conversations/${convId}/youtube/open-studio`, {
        method: 'POST',
        body: {}
      });
      toast(`Opened YouTube Studio in Chrome (${res.userDataDir || ytUploadState.userDataDir}).`);
      await loadYoutubeChromeStatus();
    } catch (e) {
      toast(e.message, true);
    }
  });
  dlg.addEventListener('cancel', (ev) => {
    if (ytUploadState.uploading) {
      ev.preventDefault();
      ytUploadState.abort?.abort();
    }
  });

  $('#yt-upload-form')?.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    if (ytUploadState.uploading) return;
    const convId = state.currentId;
    if (!convId || !ytUploadState.file?.path) {
      toast('Video path is missing.', true);
      return;
    }

    const body = {
      path: ytUploadState.file.path,
      title: $('#yt-title')?.value?.trim() || '',
      description: $('#yt-desc')?.value?.trim() || '',
      tags: $('#yt-tags')?.value?.trim() || '',
      thumbnail_path: $('#yt-thumbnail')?.value?.trim() || '',
      visibility: $('#yt-visibility')?.value || 'private',
      made_for_kids: $('#yt-kids')?.value === 'true',
      save_as_draft: !!$('#yt-draft')?.checked
    };

    const ac = new AbortController();
    ytUploadState.abort = ac;
    ytUploadState.uploading = true;
    $('#yt-cancel-btn').textContent = 'Stop';
    $('#yt-progress-wrap')?.classList.remove('hidden');
    $('#yt-result')?.classList.add('hidden');
    $('#yt-progress-bar').style.width = '5%';
    $('#yt-progress-status').textContent = 'Starting YouTube upload…';
    updateYtSubmitState();

    try {
      const res = await fetch(`/api/conversations/${convId}/youtube/upload`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: ac.signal
      });
      if (!res.ok) {
        let msg = `HTTP ${res.status}`;
        try { const err = await res.json(); msg = err.error || msg; } catch {}
        throw new Error(msg);
      }
      const reader = res.body.getReader();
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
          let payload = {};
          try { payload = JSON.parse(lines.join('\n')); } catch { continue; }
          if (event === 'progress') {
            if (payload.progress != null) $('#yt-progress-bar').style.width = `${Math.max(0, Math.min(100, Number(payload.progress)))}%`;
            if (payload.status) $('#yt-progress-status').textContent = payload.status;
          } else if (event === 'done') {
            $('#yt-progress-bar').style.width = '100%';
            $('#yt-progress-status').textContent = payload.status === 'draft' ? 'Draft ready in YouTube Studio.' : `Uploaded as ${payload.visibility}.`;
            const urlParts = [];
            if (payload.videoUrl) {
              const safe = escapeHtml(payload.videoUrl);
              urlParts.push(`<a href="${safe}" target="_blank" rel="noopener">${safe}</a>`);
            }
            if (payload.studioUrl) {
              const safe = escapeHtml(payload.studioUrl);
              urlParts.push(`<a href="${safe}" target="_blank" rel="noopener">Open in YouTube Studio</a>`);
            }
            renderYtResult(
              'ok',
              `<strong>${payload.status === 'draft' ? 'Draft prepared' : 'Upload submitted'}</strong> via Chrome (<code>${escapeHtml(payload.userDataDir || ytUploadState.userDataDir)}</code>) · Visibility: <strong>${escapeHtml(payload.visibility || 'private')}</strong>` +
                (urlParts.length ? `<div class="yt-result-links">${urlParts.join(' · ')}</div>` : '')
            );
          } else if (event === 'cancelled') {
            renderYtResult('warn', escapeHtml(payload.message || 'Upload cancelled.'));
          } else if (event === 'error') {
            renderYtResult('err', escapeHtml(payload.error || 'Upload failed.'));
          }
        }
      }
    } catch (e) {
      if (e?.name === 'AbortError' || ac.signal.aborted) {
        renderYtResult('warn', 'Upload cancelled. Chrome was left open.');
      } else {
        renderYtResult('err', escapeHtml(e.message || 'Upload failed.'));
      }
    } finally {
      ytUploadState.uploading = false;
      ytUploadState.abort = null;
      if ($('#yt-cancel-btn')) $('#yt-cancel-btn').textContent = 'Close';
      updateYtSubmitState();
    }
  });
}

async function openYoutubeUploadDialog(file) {
  if (adminOnly()) return;
  if (!state.currentId) return toast('Open a chat first.', true);
  if (!file?.path) return toast('Video path is missing.', true);
  wireYoutubeUploadDialog();
  const dlg = $('#dlg-youtube-upload');
  if (!dlg) return;

  ytUploadState.file = file;
  ytUploadState.uploading = false;

  const baseName = String(file.name || '').replace(/\.[^.]+$/, '');
  $('#yt-video-name').textContent = file.name || file.path;
  const subParts = [];
  if (file.size != null && Number.isFinite(Number(file.size))) subParts.push(fmtSize(Number(file.size)));
  subParts.push(file.path);
  $('#yt-video-sub').textContent = subParts.join(' · ');

  $('#yt-title').value = baseName.slice(0, 100);
  $('#yt-desc').value = '';
  $('#yt-tags').value = '';
  $('#yt-thumbnail').value = '';
  $('#yt-visibility').value = 'private';
  $('#yt-kids').value = 'false';
  $('#yt-draft').checked = false;
  $('#yt-progress-wrap')?.classList.add('hidden');
  $('#yt-result')?.classList.add('hidden');
  $('#yt-cancel-btn').textContent = 'Cancel';
  updateYtTitleCount();
  updateYtSubmitState();

  if (!dlg.open) dlg.showModal();
  await loadYoutubeChromeStatus();
}

function applyAdminUi() {
  const admin = !!state.currentUser?.is_admin;
  for (const n of document.querySelectorAll('#settings-form input, #settings-form select, #settings-form textarea, #settings-form button')) {
    if (n.closest('.modal-head') || n.closest('.settings-tabs') || n.classList.contains('settings-tab-btn') || n.hasAttribute('data-close') || n.id === 'btn-clear-grants') continue;
    n.disabled = !admin;
  }
  $('#settings-admin-hint')?.classList.toggle('hidden', admin);
  $('#settings-users-card')?.classList.toggle('hidden', !admin);
  $('#btn-restart-app')?.classList.toggle('hidden', !admin);
  $('#btn-header-ide')?.classList.toggle('hidden', !admin);
  $('#btn-header-remote')?.classList.toggle('hidden', !admin);
  for (const btn of document.querySelectorAll('.yt-upload-btn')) {
    btn.classList.toggle('hidden', !admin);
  }
  const pick = $('#btn-pick-workdir');
  if (pick) {
    pick.disabled = !admin;
    pick.title = admin ? 'Browse the server for a folder' : 'Only an admin can browse server folders';
  }
  renderComposerFolder();
  syncBuiltinChatOptionSwitches(current());
  syncOptionGroups();
}

async function doLogout() {
  try { await api('/auth/logout', { method: 'POST', __noAuthGate: true }); } catch { /* ignore */ }
  // Drop the live streams/pollers tied to the old session before the overlay.
  disconnectApprovalStream();
  disconnectQuestionStream();
  stopIdeAutoSync();
  const ideDlg = $('#dlg-ide-control');
  if (ideDlg?.open) ideDlg.close();
  const ideFilesDlg = $('#dlg-ide-files');
  if (ideFilesDlg?.open) ideFilesDlg.close();
  closeRemoteDesktopModal();
  if (authPollTimer) { clearInterval(authPollTimer); authPollTimer = null; }
  stopSystemMetricsPolling();
  state.currentUser = null;
  state.currentId = null;
  state.conversations = [];
  state.messages = [];
  state.pagination = null;
  tabBusyOps.clear();
  runningTasksCount = 0;
  applyMemoryBadge({ total: 0 });
  updateAppBusy();
  try {
    if (window.location.hash) history.replaceState(null, '', window.location.pathname + window.location.search);
  } catch { /* ignore */ }
  renderUserChip();
  renderConvList();
  renderMessages();
  hideUserMenu();
  loginMode = 'login';
  const st = await fetchAuthStatus().catch(() => null);
  if (st) {
    state.needsSetup = st.needs_setup;
    state.openRegistration = !!st.open_registration;
  }
  showLogin();
}

function hideUserMenu() { $('#user-menu')?.classList.add('hidden'); }

/* ── Manage users (admin) ── */
async function openUsersDialog() {
  hideUserMenu();
  $('#dlg-users').showModal();
  await renderAllUsersLists();
}

async function renderUsersInto(box, usersData = null) {
  if (!box) return null;
  box.textContent = '';
  let r = usersData;
  if (!r) {
    try { r = await api('/auth/users'); } catch (e) { box.append(el('div', { class: 'muted' }, e.message)); return null; }
  }
  for (const u of r.users) {
    const row = el('div', { class: 'user-row' },
      el('span', { class: 'user-row-name' }, u.username, u.is_admin ? el('span', { class: 'tag tag-admin' }, 'admin') : null),
      el('span', { class: 'user-row-count muted' }, `${u.conversation_count} chats`)
    );
    if (u.id !== state.currentUser?.id) {
      row.append(
        el('button', { type: 'button', class: 'link-btn', onclick: () => toggleAdmin(u) }, u.is_admin ? 'Revoke admin' : 'Make admin'),
        el('button', { type: 'button', class: 'link-btn danger', onclick: () => deleteUser(u) }, 'Delete')
      );
    } else {
      row.append(el('span', { class: 'muted' }, 'you'));
    }
    box.append(row);
  }
  return r;
}

async function renderAllUsersLists() {
  const dlgBox = $('#users-list');
  const setBox = $('#settings-users-list');
  const r = await renderUsersInto(dlgBox || setBox);
  if (dlgBox && setBox) await renderUsersInto(setBox, r);
}

async function renderUsersList() {
  await renderAllUsersLists();
}

async function toggleAdmin(u) {
  try {
    await api(`/auth/users/${u.id}`, { method: 'PATCH', body: { is_admin: !u.is_admin } });
    await renderAllUsersLists();
  } catch (e) { toast(e.message, true); }
}

async function deleteUser(u) {
  if (!confirm(`Delete user "${u.username}"? This permanently removes their chats.`)) return;
  try {
    await api(`/auth/users/${u.id}`, { method: 'DELETE' });
    await renderAllUsersLists();
    toast('User deleted');
  } catch (e) { toast(e.message, true); }
}

async function createUserFrom(userSel, passSel, adminSel) {
  const username = $(userSel).value.trim();
  const password = $(passSel).value;
  const is_admin = $(adminSel).checked;
  if (!username || !password) { toast('Username and password required', true); return; }
  try {
    await api('/auth/users', { method: 'POST', body: { username, password, is_admin } });
    $(userSel).value = ''; $(passSel).value = ''; $(adminSel).checked = false;
    await renderAllUsersLists();
    toast('User created');
  } catch (e) { toast(e.message, true); }
}

async function createUser() {
  return createUserFrom('#nu-username', '#nu-password', '#nu-admin');
}

async function changePassword(e) {
  e.preventDefault();
  try {
    await api('/auth/change-password', { method: 'POST', body: { current: $('#cp-current').value, next: $('#cp-next').value } });
    $('#cp-current').value = ''; $('#cp-next').value = '';
    $('#dlg-change-password').close();
    toast('Password updated');
  } catch (err) { toast(err.message, true); }
}

/* ───────────────────────── Wiring ───────────────────────── */
function wire() {
  initTheme();
  initSystemMetricsCard();
  $('#btn-new-chat').onclick = () => newConversation();
  $('#btn-new-subchat')?.addEventListener('click', () => {
    if (state.currentId) newConversation(state.currentId);
  });
  $('#empty-new')?.addEventListener('click', () => newConversation());
  $('#empty-settings')?.addEventListener('click', () => openModal('#dlg-settings'));
  $('#btn-toggle-sidebar').onclick = () => toggleSidebar();
  $('#sidebar-backdrop').onclick = () => toggleSidebar(false);
  $('#btn-export-chat').onclick = () => exportConversation('md');
  $('#btn-header-files').onclick = () => openFileManager();
  $('#btn-header-memory')?.addEventListener('click', () => openMemoryModal());
  $('#mem-tab-manual')?.addEventListener('click', () => setMemoryTab('manual'));
  $('#mem-tab-auto')?.addEventListener('click', () => setMemoryTab('auto'));
  $('#mem-search')?.addEventListener('input', () => renderMemoryList());
  $('#mem-kind-filters')?.addEventListener('click', (e) => {
    const btn = e.target.closest('.mem-kind-pill');
    if (!btn) return;
    setMemoryKindFilter(btn.dataset.kind || 'all');
  });
  $('#mem-scope-filters')?.addEventListener('click', (e) => {
    const btn = e.target.closest('.mem-kind-pill');
    if (!btn) return;
    setMemoryScopeFilter(btn.dataset.scope || 'all');
  });
  $('#btn-mem-pick-img')?.addEventListener('click', () => $('#mem-img-file')?.click());
  $('#mem-img-file')?.addEventListener('change', (e) => handleMemoryImagePick(e.currentTarget));
  $('#btn-mem-img-clear')?.addEventListener('click', () => clearStagedMemoryImage());
  $('#chk-auto-memory')?.addEventListener('change', (e) => toggleAutoMemory(e.currentTarget.checked));
  $('#btn-mem-add')?.addEventListener('click', () => addMemoryFromModal());
  $('#mem-new-text')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); addMemoryFromModal(); }
  });
  $('#btn-mem-clear-manual')?.addEventListener('click', () => clearMemoryStore('manual'));
  $('#btn-mem-clear-auto')?.addEventListener('click', () => clearMemoryStore('auto'));
  $('#btn-mem-clear-all')?.addEventListener('click', () => clearMemoryStore('all'));
  const tasksBtn = $('#btn-header-tasks');
  if (tasksBtn) tasksBtn.onclick = () => { openModal('#dlg-tasks'); loadBackgroundTasks(); };
  $('#btn-header-ide')?.addEventListener('click', () => openIdeControlModal());
  initIdeControlEvents();
  $('#btn-header-remote')?.addEventListener('click', () => openRemoteDesktopModal('desktop'));
  initRemoteDesktopEvents();
  $('#btn-filter-active-tasks')?.addEventListener('click', () => loadBackgroundTasks('active'));
  $('#btn-filter-all-tasks')?.addEventListener('click', () => loadBackgroundTasks('all'));
  $('#btn-refresh-tasks')?.addEventListener('click', () => loadBackgroundTasks());
  updateTasksBadge();
  $('#btn-theme').onclick = () => { hideUserMenu(); cycleTheme(); };

  // Command palette: filter as you type, arrows move, Enter runs, Esc closes.
  const paletteInput = $('#palette-input');
  paletteInput.addEventListener('input', () => { paletteIndex = 0; renderPalette(); });
  paletteInput.addEventListener('keydown', onPaletteKey);
  $('#dlg-palette').addEventListener('click', (e) => {
    if (e.target === $('#dlg-palette')) closePalette();
  });

  $('#conv-search').oninput = (e) => {
    state.search = e.target.value;
    renderConvList();
  };
  $('#btn-clear-search')?.addEventListener('click', () => {
    state.search = '';
    const inp = $('#conv-search');
    if (inp) { inp.value = ''; inp.focus(); }
    renderConvList();
  });

  $('#chat-title').onchange = async (e) => {
    if (!state.currentId) return;
    const val = e.target.value.trim();
    if (!val) { e.target.value = current()?.title || 'New chat'; return; }
    const c = await api(`/conversations/${state.currentId}`, { method: 'PATCH', body: { title: val } });
    Object.assign(current(), c);
    applyTitle(c.title, c.workdir);
  };

  // "Generate with AI" — ask the model for a title for the current chat.
  $('#btn-ai-title').onclick = async () => {
    if (!state.currentId) return toast('Open a chat first.', true);
    const btn = $('#btn-ai-title');
    btn.disabled = true;
    // Swap only the label so the button keeps its icon and width while working.
    const label = btn.querySelector('.hb-label');
    const prevLabel = label ? label.textContent : btn.textContent;
    if (label) label.textContent = '…';
    else btn.textContent = '⏳…';
    try {
      const c = await api(`/conversations/${state.currentId}/generate-title`, { method: 'POST' });
      Object.assign(current(), c);
      applyTitle(c.title, c.workdir);
      toast('Title updated');
    } catch (err) {
      toast(err.message || 'Could not generate a title.', true);
    } finally {
      btn.disabled = false;
      if (label) label.textContent = prevLabel;
      else btn.textContent = prevLabel;
    }
  };

  $('#sel-prompt').onchange = async (e) => {
    if (!state.currentId) return;
    const c = await api(`/conversations/${state.currentId}`, { method: 'PATCH', body: { prompt_id: e.target.value || null } });
    Object.assign(current(), c);
    renderConvList();
    updateChatSub();
    toast('Persona updated');
  };

  $('#composer').onsubmit = (e) => {
    e.preventDefault();
    sendMessage();
  };
  $('#input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      sendMessage();
    }
  });
  $('#input').addEventListener('input', autoresize);
  $('#btn-stop').onclick = stopStreaming;
  $('#btn-compact').onclick = compactNow;

  // "+" menu: attachments plus this chat's options
  $('#btn-plus').onclick = (e) => {
    e.stopPropagation();
    setPlusMenu();
  };
  $('#btn-attach').onclick = () => $('#attach-input').click();
  $('#btn-attach-server')?.addEventListener('click', openServerFilePicker);
  $('#btn-sf-go')?.addEventListener('click', () => browseServerFiles($('#sf-path').value.trim()));
  $('#sf-path')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); browseServerFiles($('#sf-path').value.trim()); }
  });
  $('#btn-sf-up')?.addEventListener('click', () => {
    if (serverFilePicker.parent !== null) browseServerFiles(serverFilePicker.parent);
    else if (serverFilePicker.adminMode) browseServerFiles('');
  });
  $('#btn-sf-chat')?.addEventListener('click', () => browseServerFiles(serverFilePicker.adminMode ? (current()?.workdir || '') : ''));
  $('#btn-sf-home')?.addEventListener('click', () => browseServerFiles(serverFilePicker.home || '~'));
  $('#sf-filter')?.addEventListener('input', (e) => {
    serverFilePicker.filter = e.target.value;
    renderServerFileList();
  });
  $('#btn-sf-view-tiles')?.addEventListener('click', () => setServerFileView('tiles'));
  $('#btn-sf-view-list')?.addEventListener('click', () => setServerFileView('list'));
  $('#btn-sf-cancel')?.addEventListener('click', () => $('#dlg-server-file')?.close());
  $('#btn-sf-attach')?.addEventListener('click', attachSelectedServerFiles);
  $('#attach-input').onchange = (e) => {
    addFiles(e.target.files);
    e.target.value = '';
  };
  $('#btn-attach-url').onclick = attachImageUrl;
  $('#btn-image-add').onclick = commitImageUrl;
  $('#btn-image-cancel').onclick = () => $('#image-url-row').classList.add('hidden');
  $('#image-url-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      commitImageUrl();
    } else if (e.key === 'Escape') {
      $('#image-url-row').classList.add('hidden');
    }
  });
  // Clicking anywhere outside the menu closes it (but not on a control inside it).
  document.addEventListener('click', (e) => {
    if ($('#plus-menu').classList.contains('hidden')) return;
    if (!e.target.closest('#plus-menu') && !e.target.closest('#btn-plus')) setPlusMenu(false);
  });
  // Keep the menu inside the viewport when the on-screen keyboard appears.
  window.addEventListener('resize', () => {
    if (!$('#plus-menu').classList.contains('hidden')) setPlusMenu(false);
    if (!isMobile()) {
      $('#sidebar-backdrop').classList.add('hidden');
      $('#app').classList.remove('sidebar-open');
    }
  });

  // Paste images / files (screenshots, Explorer copies, images copied from apps).
  // Images copied from some apps arrive as clipboard *items* rather than files,
  // so fall back to the items and synthesise File objects from the blobs.
  $('#input').addEventListener('paste', (e) => {
    const files = clipboardFiles(e);
    if (!files.length) return;
    e.preventDefault();
    addFiles(files);
  });

  // Dropping onto the message box attaches the same way.
  const composer = $('#composer');
  composer.addEventListener('dragover', (e) => {
    if (e.dataTransfer?.types?.includes('Files')) e.preventDefault();
  });
  composer.addEventListener('drop', (e) => {
    const files = [...(e.dataTransfer?.files || [])];
    if (!files.length) return;
    e.preventDefault();
    addFiles(files);
  });

  // settings
  document.querySelectorAll('#dlg-settings .settings-tab-btn').forEach(btn => {
    btn.onclick = () => switchSettingsTab(btn.dataset.tab);
  });
  $('#dlg-settings .settings-tabs')?.addEventListener('keydown', (e) => {
    const tabs = Array.from(document.querySelectorAll('#dlg-settings .settings-tab-btn'));
    const idx = tabs.findIndex(t => t.classList.contains('on'));
    if (idx === -1) return;
    if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
      e.preventDefault();
      const next = tabs[(idx + 1) % tabs.length];
      next.focus();
      switchSettingsTab(next.dataset.tab);
    } else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
      e.preventDefault();
      const prev = tabs[(idx - 1 + tabs.length) % tabs.length];
      prev.focus();
      switchSettingsTab(prev.dataset.tab);
    }
  });

  $('#btn-open-settings').onclick = async () => {
    await loadSettings();
    await loadMcp();
    applyAdminUi();
    switchSettingsTab('ai-section');
    openModal('#dlg-settings');
  };
  $('#settings-form').onsubmit = (e) => {
    // The MCP editor lives inside this form but saves with its own button.
    if (e.submitter && e.submitter.closest('#mcp-section')) {
      e.preventDefault();
      return;
    }
    saveSettings(e);
  };
  $('#btn-test').onclick = testConnection;
  $('#btn-fetch-models').onclick = fetchModels;
  $('#btn-clear-grants').onclick = async () => {
    await api('/approvals/grants/clear', { method: 'POST' });
    toast('Remembered approvals cleared');
  };

  // per-chat tool policy (above the message box)
  for (const [sel, key] of [['#co-approval', 'approval_mode'], ['#co-files-access', 'file_access'], ['#co-shell-access', 'shell_access'], ['#co-python-mode', 'python_env_mode']]) {
    $(sel).onclick = (e) => {
      const b = e.target.closest('button[data-value]');
      if (!b || b.classList.contains('on')) return;
      setSeg(sel, b.dataset.value);
      setChatOption({ [key]: b.dataset.value });
    };
  }
  const toggleBuiltin = (key, on) => {
    const srv = builtinServerFor(key);
    if (srv && !srv.enabled) return setServerEnabled(srv, on);
    return setChatOption({ [`${key}_enabled`]: on ? 1 : 0 });
  };
  $('#co-files-on').onchange = (e) => toggleBuiltin('files', e.target.checked);
  $('#co-shell-on').onchange = (e) => toggleBuiltin('shell', e.target.checked);
  if ($('#co-python-on')) $('#co-python-on').onchange = (e) => toggleBuiltin('python', e.target.checked);

  // Per-chat thinking effort (reasoning_effort).
  const effortSel = $('#sel-effort');
  if (effortSel) {
    effortSel.onchange = async (e) => {
      const c = current();
      if (!c) return;
      try {
        const updated = await api(`/conversations/${c.id}`, { method: 'PATCH', body: { reasoning_effort: e.target.value } });
        Object.assign(c, updated);
      } catch (err) {
        toast(err.message, true);
        renderChatOptions();
      }
    };
  }
  // Scroll-to-latest pill.
  const scrollLatest = $('#scroll-latest');
  if (scrollLatest) scrollLatest.onclick = () => { autoFollow = true; scrollBottom(true); };
  const saveWorkdir = () => {
    const c = current();
    if (!c) return;
    const v = $('#co-workdir').value.trim();
    if (v === (c.workdir || '').trim()) return;
    setChatOption({ workdir: v });
  };
  $('#co-workdir').addEventListener('change', saveWorkdir);
  $('#co-workdir').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      saveWorkdir();
    }
  });
  $('#btn-new-prompt').onclick = () => {
    setPlusMenu(false);
    resetPromptForm();
    state.pendingNewPrompt = true;
    renderPromptList();
    openModal('#dlg-prompts');
    $('#p-name').focus();
  };
  $('#btn-pick-workdir').onclick = openFolderPicker;
  $('#btn-file-manager').onclick = openFileManager;

  // folder picker
  $('#btn-folder-go').onclick = () => browseFolder($('#folder-path').value.trim());
  $('#folder-path').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      browseFolder($('#folder-path').value.trim());
    }
  });
  $('#btn-folder-up').onclick = () => folderPicker.parent && browseFolder(folderPicker.parent);
  $('#btn-folder-home').onclick = () => browseFolder(folderPicker.home || '');
  $('#btn-folder-rename')?.addEventListener('click', renameCurrentFolder);
  $('#btn-folder-create').onclick = createFolder;
  $('#folder-new').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      createFolder();
    }
  });
  $('#btn-folder-pick').onclick = pickWorkdir;
  $('#btn-folder-cancel').onclick = () => $('#dlg-folder').close();

  // chat file manager
  $('#btn-files-up').onclick = () => {
    if (fileBrowser.previewEntry) return exitFilePreviewOrBrowse(fileBrowser.path);
    if (fileBrowser.parent) browseFiles(fileBrowser.parent);
  };
  $('#btn-files-zip').onclick = () => {
    if (!state.currentId) return;
    const p = fileBrowser.path || '';
    const folderName = p ? (p.split(/[\/\\]/).pop() || 'workspace') : 'workspace';
    toast('Generating ZIP download…');
    const a = document.createElement('a');
    a.href = folderZipUrl(p);
    a.download = `${folderName}.zip`;
    document.body.append(a);
    a.click();
    a.remove();
  };
  $('#btn-files-root').onclick = () => exitFilePreviewOrBrowse('');
  $('#btn-files-refresh').onclick = () => {
    if (fileBrowser.previewEntry) previewFile(fileBrowser.previewEntry);
    else browseFiles(fileBrowser.path);
  };
  $('#btn-files-copy-path')?.addEventListener('click', async () => {
    const p = fileBrowser.previewEntry?.path || fileBrowser.path || fileBrowser.root || '';
    if (!p) return;
    toast((await copyText(p)) ? `Copied: ${p}` : 'Copy failed');
  });
  $('#btn-files-new-toggle')?.addEventListener('click', () => toggleFilesMkdirBar());
  $('#btn-files-mkdir-cancel')?.addEventListener('click', () => toggleFilesMkdirBar(false));
  $('#btn-files-view-list')?.addEventListener('click', () => setFilesView('list'));
  $('#btn-files-view-grid')?.addEventListener('click', () => setFilesView('grid'));
  $('#files-search')?.addEventListener('input', (e) => {
    fileBrowser.filter = e.target.value || '';
    $('#btn-files-search-clear')?.classList.toggle('hidden', !fileBrowser.filter);
    if (!fileBrowser.previewEntry) renderFilesEntries();
  });
  $('#btn-files-search-clear')?.addEventListener('click', () => {
    fileBrowser.filter = '';
    const s = $('#files-search');
    if (s) { s.value = ''; s.focus(); }
    $('#btn-files-search-clear')?.classList.add('hidden');
    if (!fileBrowser.previewEntry) renderFilesEntries();
  });
  $('#files-kind-pills')?.addEventListener('click', (e) => {
    const btn = e.target.closest('.fb-kind-pill');
    if (!btn) return;
    setFilesKindFilter(btn.dataset.kind || 'all');
  });
  $('#files-sort')?.addEventListener('change', (e) => {
    fileBrowser.sort = e.target.value || 'name';
    if (!fileBrowser.previewEntry) renderFilesEntries();
  });
  $('#dlg-files')?.addEventListener('keydown', (e) => {
    if (fileBrowser.previewNav) {
      if (e.key === 'ArrowLeft') { e.preventDefault(); fileBrowser.previewNav.step(-1); return; }
      if (e.key === 'ArrowRight') { e.preventDefault(); fileBrowser.previewNav.step(1); return; }
    }
  });
  // Escape inside file preview exits back to folder view first (unless popstate closed it)
  $('#dlg-files')?.addEventListener('cancel', (e) => {
    if (closingFromPopstateDlg === $('#dlg-files')) return;
    if (fileBrowser.previewEntry) {
      e.preventDefault();
      exitFilePreviewOrBrowse(fileBrowser.path);
    }
  });
  $('#dlg-files')?.addEventListener('close', () => {
    for (const m of document.querySelectorAll('#dlg-files audio, #dlg-files video')) {
      try { m.pause(); } catch {}
    }
  });
  // Drag-and-drop file upload onto the file browser stage
  const filesDlg = $('#dlg-files');
  const filesDropzone = $('#files-dropzone');
  let fbDragDepth = 0;
  if (filesDlg && filesDropzone) {
    const hasFiles = (ev) => ev.dataTransfer && [...(ev.dataTransfer.types || [])].includes('Files');
    filesDlg.addEventListener('dragenter', (ev) => {
      if (!hasFiles(ev) || fileBrowser.previewEntry) return;
      ev.preventDefault();
      fbDragDepth++;
      filesDropzone.classList.remove('hidden');
    });
    filesDlg.addEventListener('dragover', (ev) => {
      if (!hasFiles(ev) || fileBrowser.previewEntry) return;
      ev.preventDefault();
      ev.dataTransfer.dropEffect = 'copy';
    });
    filesDlg.addEventListener('dragleave', (ev) => {
      if (!hasFiles(ev)) return;
      fbDragDepth = Math.max(0, fbDragDepth - 1);
      if (fbDragDepth === 0) filesDropzone.classList.add('hidden');
    });
    filesDlg.addEventListener('drop', (ev) => {
      if (!hasFiles(ev) || fileBrowser.previewEntry) return;
      ev.preventDefault();
      fbDragDepth = 0;
      filesDropzone.classList.add('hidden');
      const dropped = ev.dataTransfer.files;
      if (dropped && dropped.length) uploadHere(dropped);
    });
  }
  $('#btn-files-mkdir').onclick = mkdirHere;
  $('#files-new').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      mkdirHere();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      toggleFilesMkdirBar(false);
    }
  });
  $('#btn-files-upload').onclick = () => $('#files-upload').click();
  $('#files-upload').onchange = (e) => {
    const fl = e.target.files;
    if (fl && fl.length) uploadHere(fl);
    e.target.value = '';
  };

  // restart AI server, restart RiSriGPT self & integrated LLM terminal button in sidebar
  $('#btn-restart-server')?.addEventListener('click', restartAiServer);
  $('#btn-restart-app')?.addEventListener('click', restartSelfApp);
  $('#btn-settings-restart-app')?.addEventListener('click', restartSelfApp);
  $('#btn-llm-terminal')?.addEventListener('click', openLlmTerminalModal);

  // prompts
  if ($('#btn-open-prompts')) {
    $('#btn-open-prompts').onclick = () => {
      renderPromptList();
      openModal('#dlg-prompts');
    };
  }
  $('#btn-save-prompt').onclick = savePrompt;
  $('#btn-reset-prompt').onclick = resetPromptForm;
  $('#btn-delete-prompt').onclick = () => editingPromptId && deletePrompt(editingPromptId);

  // mcp (managed inside the Settings dialog)
  if ($('#btn-open-mcp')) {
    $('#btn-open-mcp').onclick = () => {
      loadSettings();
      loadMcp();
      openModal('#dlg-settings');
      scrollToSection('#mcp-section');
    };
  }
  // The MCP editor lives inside the settings form, so Enter must not submit it.
  $('#mcp-section').addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || e.target.tagName === 'TEXTAREA') return;
    e.preventDefault();
  });
  $('#btn-save-mcp').onclick = saveMcp;
  $('#btn-reset-mcp').onclick = resetMcpForm;
  $('#btn-delete-mcp').onclick = async () => {
    if (editingMcpId) await deleteMcp(editingMcpId);
  };

  // copy code buttons (delegated)
  document.addEventListener('click', async (e) => {
    const btn = e.target.closest('.code-copy');
    if (!btn) return;
    const code = btn.parentElement.querySelector('code');
    await copyText(code?.textContent || '');
    btn.textContent = 'copied!';
    setTimeout(() => (btn.textContent = 'copy'), 1200);
  });

  // close buttons inside dialogs
  document.querySelectorAll('[data-close]').forEach((b) => {
    b.onclick = () => b.closest('dialog').close();
  });

  // Images in chat open in a fullscreen lightbox
  // Images in chat open in a fullscreen lightbox. If the clicked image is
  // part of a gallery (or the reply simply holds several pictures), the
  // whole group becomes a navigable slideshow with arrows and key controls.
  const lightbox = $('#dlg-lightbox');
  const lightboxImg = $('#lightbox-img');
  document.addEventListener('click', (e) => {
    if (e.target.closest?.('#dlg-lightbox')) return;
    const img = e.target.closest?.('#messages img');
    if (!img || img === lightboxImg) return;
    const scope = img.closest('.img-gallery') || img.closest('.bubble') || document;
    const nodes = [...scope.querySelectorAll('img')].filter((n) => n !== lightboxImg);
    LIGHTBOX.items = nodes.map((n) => ({ src: n.currentSrc || n.src, alt: n.alt || 'image' }));
    const idx = nodes.indexOf(img);
    lightboxShow(idx < 0 ? 0 : idx);
  });
  lightbox.addEventListener('click', (e) => {
    const act = e.target.closest?.('[data-lb]')?.getAttribute('data-lb');
    if (act === 'prev') { e.stopPropagation(); return lightboxStep(-1); }
    if (act === 'next') { e.stopPropagation(); return lightboxStep(1); }
    if (e.target === lightbox || e.target === lightboxImg) lightbox.close();
  });
  lightbox.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowLeft') { e.preventDefault(); lightboxStep(-1); }
    else if (e.key === 'ArrowRight') { e.preventDefault(); lightboxStep(1); }
  });
  lightbox.addEventListener('close', () => {
    lightboxImg.removeAttribute('src');
  });

  // Video file-chips click opens the video in a modal dialog window.
  const videoDlg = $('#dlg-video-player');
  const videoDlgEl = $('#vp-dlg-video');
  if (videoDlg && videoDlgEl) {
    document.addEventListener('click', (e) => {
      if (e.target.closest?.('#dlg-video-player')) return;
      // Do not hijack download or upscale/terminal/youtube controls inside the chip.
      if (e.target.closest?.('a.file-chip-dl, button.img-upscale-btn, button.upscale-term-btn, button.yt-upload-btn, .upscale-live-visual')) return;
      const chip = e.target.closest?.('.file-chips .file-chip-video');
      if (!chip) return;
      const inlineVid = chip.querySelector('video');
      // If the user clicked on the inline <video>'s bottom native control bar,
      // let native playback/scrubbing handle it; clicks on the video frame or
      // anywhere else on the chip (title, size, Open button, card) open the dialog.
      if (inlineVid && e.target === inlineVid) {
        const rect = inlineVid.getBoundingClientRect();
        if (rect.height > 64 && e.clientY >= rect.bottom - 44 && e.clientY <= rect.bottom) {
          return;
        }
      }
      e.preventDefault();
      e.stopPropagation();
      let startTime = 0;
      if (inlineVid) {
        startTime = inlineVid.currentTime || 0;
        try { inlineVid.pause(); } catch { /* ignore */ }
      }
      const scope = chip.closest('.bubble') || chip.closest('.file-chips') || document;
      const chips = [...scope.querySelectorAll('.file-chips .file-chip-video')];
      const items = [];
      let clickedIdx = 0;
      for (const c of chips) {
        const item = readVideoChipItem(c);
        if (!item) continue;
        if (c === chip) clickedIdx = items.length;
        items.push(item);
      }
      if (!items.length) {
        const single = readVideoChipItem(chip);
        if (single) openVideoDialog([single], 0, startTime);
        return;
      }
      openVideoDialog(items, clickedIdx, startTime);
    });
    $('#vp-dlg-prev')?.addEventListener('click', (e) => {
      e.stopPropagation();
      stepVideoDialog(-1);
    });
    $('#vp-dlg-next')?.addEventListener('click', (e) => {
      e.stopPropagation();
      stepVideoDialog(1);
    });
    videoDlg.addEventListener('click', (e) => {
      if (e.target === videoDlg) videoDlg.close();
    });
    videoDlg.addEventListener('keydown', (e) => {
      if (e.target === videoDlgEl) return;
      if (e.key === 'ArrowLeft') { e.preventDefault(); stepVideoDialog(-1); }
      else if (e.key === 'ArrowRight') { e.preventDefault(); stepVideoDialog(1); }
    });
    videoDlg.addEventListener('close', () => {
      try { videoDlgEl.pause(); } catch { /* ignore */ }
      videoDlgEl.removeAttribute('src');
      videoDlgEl.load();
    });
  }

  // keyboard shortcuts
  document.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      if ($('#dlg-palette').open) closePalette();
      else openPalette();
      return;
    }
    // The palette owns the keyboard while it is open.
    if ($('#dlg-palette').open) return;
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'n') {
      e.preventDefault();
      newConversation();
    }
    if (e.key === 'Escape' && state.streaming && !$('#dlg-video-progress')?.open && !$('#dlg-video-player')?.open && !$('#dlg-lightbox')?.open) stopStreaming();
    if (e.key === 'Escape') hideUserMenu();
  });

  // ── Auth UI ──
  $('#login-form').addEventListener('submit', submitLogin);
  $('#login-toggle').addEventListener('click', () => setLoginMode(loginMode === 'login' ? 'register' : 'login'));
  $('#user-menu-btn').addEventListener('click', (e) => {
    e.stopPropagation();
    $('#user-menu').classList.toggle('hidden');
  });
  document.addEventListener('click', (e) => {
    if (!e.target.closest('#user-chip')) hideUserMenu();
  });
  $('#btn-logout').addEventListener('click', doLogout);
  $('#btn-manage-users').addEventListener('click', openUsersDialog);
  $('#nu-create').addEventListener('click', createUser);
  $('#su-create')?.addEventListener('click', () => createUserFrom('#su-username', '#su-password', '#su-admin'));
  $('#tab-btn-accounts')?.addEventListener('click', () => {
    if (state.currentUser?.is_admin) renderAllUsersLists();
  });
  $('#change-password-form').addEventListener('submit', changePassword);
  $('#btn-change-password').addEventListener('click', () => { hideUserMenu(); $('#dlg-change-password').showModal(); });

  // ── Video progress & terminal dialog ──
  const vpDlg = $('#dlg-video-progress');
  const vpMaxBtn = $('#btn-vp-maximize');
  vpMaxBtn?.addEventListener('click', () => toggleDialogMaximize(vpDlg, vpMaxBtn));
  vpDlg.querySelector('.modal-head')?.addEventListener('dblclick', (e) => {
    if (e.target.closest('button, input, a')) return;
    toggleDialogMaximize(vpDlg, vpMaxBtn);
  });
  $('#btn-vp-close').addEventListener('click', hideVideoProgressModal);
  $('#btn-vp-hide').addEventListener('click', hideVideoProgressModal);
  vpDlg.addEventListener('cancel', (e) => {
    e.preventDefault();
    hideVideoProgressModal();
  });
  $('#btn-vp-tab-logs').addEventListener('click', () => {
    const job = activeVideoModalId ? videoJobs.get(activeVideoModalId) : null;
    if (!job) return;
    job.activeTab = 'logs';
    renderVideoProgressModal();
  });
  $('#btn-vp-tab-prompts').addEventListener('click', () => {
    const job = activeVideoModalId ? videoJobs.get(activeVideoModalId) : null;
    if (!job) return;
    job.activeTab = 'prompts';
    if (!job.prompts.length) fetchLongVideoPromptsForJob(job);
    renderVideoProgressModal();
  });
  $('#btn-vp-clear')?.addEventListener('click', async () => {
    const job = activeVideoModalId ? videoJobs.get(activeVideoModalId) : null;
    if (!job) return;
    if (job.isLlmTerminal) {
      if (state.currentUser && !state.currentUser.is_admin) {
        toast('Only an administrator can clear LLM server logs.', true);
        return;
      }
      const btn = $('#btn-vp-clear');
      if (btn) btn.disabled = true;
      try {
        await api('/settings/llm-logs/clear', { method: 'POST' });
        job.logs = [];
        job.logVersion = (job.logVersion || 0) + 1;
        job.clearedByUser = true;
        toast('LLM terminal cleared');
      } catch (err) {
        toast(`Failed to clear LLM logs: ${err.message}`, true);
      } finally {
        renderVideoProgressModal();
      }
      return;
    }
    sharedTerminalLogs.length = 0;
    sharedTerminalCleared = true;
    sharedTerminalVersion++;
    renderVideoProgressModal();
    toast('Terminal cleared');
  });
  $('#btn-vp-copy').addEventListener('click', async () => {
    const job = activeVideoModalId ? videoJobs.get(activeVideoModalId) : null;
    if (job?.activeTab === 'prompts') {
      const text = formatPromptsForCopy(job);
      toast((await copyText(text)) ? 'Prompts copied' : 'Copy failed');
      return;
    }
    const text = job?.isLlmTerminal
      ? (job.logs?.length ? job.logs.join('\n') : '')
      : (sharedTerminalLogs.length ? sharedTerminalLogs.join('\n') : '');
    if (!text) {
      toast('Terminal is empty');
      return;
    }
    toast((await copyText(text)) ? 'Terminal logs copied' : 'Copy failed');
  });
  $('#btn-vp-resume').addEventListener('click', () => {
    if (!activeVideoModalId) return;
    pauseVideoBatch(activeVideoModalId, 'resume');
  });
  $('#btn-vp-pause-now').addEventListener('click', () => {
    if (!activeVideoModalId) return;
    pauseVideoBatch(activeVideoModalId, 'now');
  });
  $('#btn-vp-pause-after').addEventListener('click', () => {
    if (!activeVideoModalId) return;
    const job = videoJobs.get(activeVideoModalId);
    const nextMode = job?.pauseMode === 'after_current' ? 'resume' : 'after_current';
    pauseVideoBatch(activeVideoModalId, nextMode);
  });
  $('#btn-vp-cancel').addEventListener('click', async () => {
    if (!activeVideoModalId) return;
    const btn = $('#btn-vp-cancel');
    const job = videoJobs.get(activeVideoModalId);
    if (job?.isLlmTerminal) {
      btn.disabled = true;
      btn.textContent = 'Stopping LLM…';
      try {
        await api('/settings/stop-ai-server', { method: 'POST' });
        state.llmOnline = false;
        job.managedRunning = false;
        renderVideoProgressModal();
        refreshHealth();
        toast('LLM server stopped');
      } catch (err) {
        btn.disabled = false;
        btn.textContent = 'Stop LLM';
        toast(`Failed to stop LLM server: ${err.message}`, true);
      }
      return;
    }
    if (typeof job?.cancelFn === 'function') {
      btn.disabled = true;
      btn.textContent = 'Cancelling…';
      try {
        await job.cancelFn();
      } catch {
        btn.disabled = false;
        btn.textContent = 'Cancel';
        toast('Could not cancel the job', true);
      }
      return;
    }
    await cancelToolCall(activeVideoModalId, btn);
  });
}

async function init() {
  initDialogBackHistory();
  wire();
  watchMessagesScroll();
  // Auth gate: nothing loads (and no live streams open) until the session is
  // verified.
  let status = null;
  try { status = await fetchAuthStatus(); } catch (e) { console.error(e); }
  state.needsSetup = !!status?.needs_setup;
  state.openRegistration = !!status?.open_registration;
  if (!status?.authenticated) {
    loginMode = state.needsSetup ? 'register' : 'login';
    showLogin();
    return;
  }
  state.currentUser = status.user;
  renderUserChip();
  await afterLogin();
}

window.addEventListener('hashchange', () => {
  const m = /^#chat=(\d+)$/.exec(window.location.hash || '');
  if (!m) return;
  const targetId = Number(m[1]);
  if (targetId && targetId !== state.currentId && state.conversations.some((c) => c.id === targetId)) {
    openConversation(targetId);
  }
});

window.addEventListener('DOMContentLoaded', init);


/* ───────────────────────── Message Queue & Steering ───────────────────────── */
function renderMessageQueue() {
  const container = $('#message-queue');
  if (!container) return;
  const countEl = $('#mq-count');
  const listEl = $('#mq-list');
  const queue = state.messageQueue || [];

  container.classList.toggle('hidden', !queue.length);
  if (countEl) countEl.textContent = String(queue.length);
  if (!listEl) return;
  listEl.innerHTML = '';

  queue.forEach((item, idx) => {
    const itemEl = el('div', { class: 'mq-item', 'data-id': item.id });

    if (item.editing) {
      const ta = el('textarea', { class: 'mq-edit-textarea', rows: 2 }, item.content);
      const saveBtn = el('button', {
        class: 'btn btn-primary sm',
        type: 'button',
        onclick: () => {
          item.content = ta.value.trim();
          item.editing = false;
          renderMessageQueue();
        }
      }, 'Save');
      const cancelBtn = el('button', {
        class: 'btn sm ghost',
        type: 'button',
        onclick: () => {
          item.editing = false;
          renderMessageQueue();
        }
      }, 'Cancel');
      const box = el('div', { class: 'mq-edit-box' }, ta, el('div', { class: 'row', style: 'gap:6px;' }, saveBtn, cancelBtn));
      itemEl.append(box);
    } else {
      const textEl = el('div', { class: 'mq-text' }, (idx + 1) + '. ' + item.content);
      const steerBtn = el('button', {
        class: 'btn-mq-steer',
        type: 'button',
        title: 'Immediately send this message to steer the running agent/subagent',
        onclick: () => steerFromQueue(item.id)
      }, 'Steer 🚀');

      const editBtn = el('button', {
        class: 'btn-mq-edit',
        type: 'button',
        title: 'Edit queued message',
        onclick: () => {
          item.editing = true;
          renderMessageQueue();
        }
      }, '✏️');

      const removeBtn = el('button', {
        class: 'btn-mq-remove',
        type: 'button',
        title: 'Remove from queue',
        onclick: () => {
          state.messageQueue = state.messageQueue.filter((x) => x.id !== item.id);
          renderMessageQueue();
        }
      }, '✕');

      const actions = el('div', { class: 'mq-actions' }, steerBtn, editBtn, removeBtn);
      itemEl.append(textEl, actions);
    }

    listEl.append(itemEl);
  });
}

async function steerFromQueue(id) {
  const item = (state.messageQueue || []).find((x) => x.id === id);
  if (!item || !state.currentId) return;
  try {
    await api('/chat/steer', {
      method: 'POST',
      body: { conversation_id: state.currentId, content: item.content }
    });
    toast('🎯 Steering directive sent to agent');
    state.messageQueue = state.messageQueue.filter((x) => x.id !== id);
    renderMessageQueue();
  } catch (e) {
    toast('Could not steer: ' + e.message, true);
  }
}

/* ───────────────────────── Background Tasks Panel ───────────────────────── */
let activeTasksFilter = 'active';

async function updateTasksBadge() {
  const badge = $('#tasks-badge');
  if (!badge) return;
  try {
    const res = await api('/tasks?conversation_id=' + (state.currentId || ''));
    const count = res.running_count || 0;
    runningTasksCount = count;
    badge.textContent = String(count);
    badge.classList.toggle('hidden', count === 0);
    updateAppBusy();
  } catch {}
}

async function loadBackgroundTasks(filter = activeTasksFilter) {
  activeTasksFilter = filter;
  const listEl = $('#tasks-list');
  const countEl = $('#tasks-dlg-count');
  const btnActive = $('#btn-filter-active-tasks');
  const btnAll = $('#btn-filter-all-tasks');

  if (btnActive && btnAll) {
    btnActive.classList.toggle('active', filter === 'active');
    btnAll.classList.toggle('active', filter === 'all');
  }

  try {
    const res = await api('/tasks?all=' + (filter === 'all' ? 1 : 0));
    const tasks = res.tasks || [];
    if (countEl) countEl.textContent = String(res.running_count || 0);
    updateTasksBadge();

    if (!listEl) return;
    listEl.innerHTML = '';

    const displayed = filter === 'active' ? tasks.filter((t) => t.status === 'running') : tasks;
    if (!displayed.length) {
      listEl.append(el('div', { class: 'muted', style: 'padding:20px;text-align:center;' },
        filter === 'active' ? 'No active background tasks running.' : 'No background tasks found.'
      ));
      return;
    }

    displayed.forEach((t) => {
      const dur = Math.round(t.durationMs / 1000);
      const isRunning = t.status === 'running';

      const statusPill = el('span', { class: 'task-status-pill ' + t.status },
        isRunning ? '🟢 Running (' + dur + 's)' : t.status === 'completed' ? '✅ Completed (' + dur + 's)' : '🛑 ' + t.status + ' (' + dur + 's)'
      );

      const killBtn = isRunning ? el('button', {
        class: 'btn-kill-task',
        type: 'button',
        onclick: async () => {
          killBtn.disabled = true;
          killBtn.textContent = 'Killing…';
          try {
            await api('/tasks/' + t.id + '/kill', { method: 'POST' });
            toast('Task ' + t.id + ' stopped');
            loadBackgroundTasks();
          } catch (e) {
            toast(e.message, true);
            killBtn.disabled = false;
            killBtn.textContent = '🛑 Kill';
          }
        }
      }, '🛑 Kill') : null;

      const cardHead = el('div', { class: 'task-card-head' },
        el('div', { style: 'display:flex;align-items:center;gap:8px;' },
          el('span', { class: 'task-card-name' }, t.name || t.id),
          statusPill
        ),
        killBtn
      );

      const cmdBlock = el('div', { class: 'task-cmd-block' }, '$ ' + t.command);
      const metaRow = el('div', { class: 'task-meta-row' },
        el('span', {}, 'ID: ' + t.id + ' · CWD: ' + t.cwd),
        t.exitCode != null ? el('span', {}, 'Exit code: ' + t.exitCode) : null
      );

      const outDrawer = el('details', { class: 'task-output-details' },
        el('summary', {}, 'View captured logs'),
        el('pre', { class: 'task-output-pre' }, t.outputTail || '(no output captured)')
      );

      const card = el('div', { class: 'task-card' }, cardHead, cmdBlock, metaRow, outDrawer);
      listEl.append(card);
    });
  } catch (e) {
    if (listEl) listEl.innerHTML = '<div class="muted error">' + escapeHtml(e.message) + '</div>';
  }
}

/* ───────────────────────── Persistent Memory Manager ───────────────────────── */
const memoryUi = {
  tab: 'manual',
  kindFilter: 'all',
  scopeFilter: 'all',
  projectId: null,
  projectTitle: null,
  manual: [],
  auto: [],
  autoEnabled: true,
  counts: { manual: 0, auto: 0, total: 0, visual: 0 },
  projectCounts: { manual: 0, auto: 0, total: 0 },
  editingKey: null, // `${store}:${id}`
  stagedImage: null // { previewUrl, dataUrl?, workspacePath?, conversationId?, mime, filename }
};

function memoryKindMeta(kind) {
  if (kind === 'face') return { icon: '👤', label: 'Face', cls: 'is-face' };
  if (kind === 'object') return { icon: '📦', label: 'Object', cls: 'is-object' };
  if (kind === 'image') return { icon: '🖼', label: 'Image', cls: 'is-image' };
  return null;
}

function applyMemoryBadge(counts) {
  if (counts) {
    memoryUi.counts = {
      manual: counts.manual || 0,
      auto: counts.auto || 0,
      total: counts.total || 0,
      visual: counts.visual || 0
    };
  }
  const total = memoryUi.counts.total || 0;
  const badge = $('#memory-badge');
  if (badge) {
    badge.textContent = String(total);
    badge.classList.toggle('hidden', total <= 0);
  }
  const cMan = $('#mem-count-manual');
  const cAuto = $('#mem-count-auto');
  if (cMan) cMan.textContent = String(memoryUi.counts.manual || 0);
  if (cAuto) cAuto.textContent = String(memoryUi.counts.auto || 0);
}

async function loadMemoriesSummary() {
  try {
    const qs = state.currentId ? `?conversation_id=${encodeURIComponent(state.currentId)}` : '';
    const r = await api(`/memories${qs}`);
    memoryUi.manual = Array.isArray(r.manual) ? r.manual : [];
    memoryUi.auto = Array.isArray(r.auto) ? r.auto : [];
    memoryUi.autoEnabled = r.auto_enabled !== false;
    memoryUi.projectId = r.project_id ?? null;
    memoryUi.projectTitle = r.project_title || null;
    if (r.project_counts) memoryUi.projectCounts = r.project_counts;
    applyMemoryBadge(r.counts);
  } catch { /* ignore when not logged in */ }
}

function renderStagedMemoryImage() {
  const box = $('#mem-img-staging');
  const img = $('#mem-img-preview');
  const staged = memoryUi.stagedImage;
  if (!box) return;
  if (!staged) {
    box.classList.add('hidden');
    if (img) img.removeAttribute('src');
    return;
  }
  if (img) img.src = staged.previewUrl;
  box.classList.remove('hidden');
}

function clearStagedMemoryImage() {
  memoryUi.stagedImage = null;
  const fileInp = $('#mem-img-file');
  if (fileInp) fileInp.value = '';
  const nameInp = $('#mem-new-name');
  const tagsInp = $('#mem-new-tags');
  if (nameInp) nameInp.value = '';
  if (tagsInp) tagsInp.value = '';
  renderStagedMemoryImage();
}

function handleMemoryImagePick(fileInput) {
  const file = fileInput?.files?.[0];
  if (!file) return;
  if (!file.type.startsWith('image/')) {
    toast('Please choose an image file (PNG, JPG, WEBP, GIF).', true);
    fileInput.value = '';
    return;
  }
  if (file.size > 25 * 1024 * 1024) {
    toast('Image must be 25 MB or smaller.', true);
    fileInput.value = '';
    return;
  }
  const reader = new FileReader();
  reader.onload = () => {
    const dataUrl = String(reader.result || '');
    memoryUi.stagedImage = {
      previewUrl: dataUrl,
      dataUrl,
      mime: file.type || 'image/png',
      filename: file.name
    };
    const nameInp = $('#mem-new-name');
    if (nameInp && !nameInp.value.trim()) {
      nameInp.value = file.name.replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ').trim();
    }
    renderStagedMemoryImage();
    $('#mem-new-name')?.focus();
  };
  reader.readAsDataURL(file);
}

/** Called from the 🧠 button on any chat image chip to remember that image/face/object. */
async function rememberImageFromChat(f) {
  if (!f || !f.path) return;
  memoryUi.tab = 'manual';
  memoryUi.stagedImage = {
    previewUrl: fileUrl(f.path, false),
    workspacePath: f.path,
    conversationId: state.currentId,
    mime: 'image/png',
    filename: f.name || 'image.png'
  };
  await openMemoryModal('manual', { keepStaged: true });
  setMemoryTab('manual');
  const nameInp = $('#mem-new-name');
  if (nameInp) {
    nameInp.value = (f.name || '').replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ').trim();
  }
  renderStagedMemoryImage();
  $('#mem-new-name')?.focus();
}

async function openMemoryModal(initialTab = null, { keepStaged = false } = {}) {
  if (initialTab === 'manual' || initialTab === 'auto') memoryUi.tab = initialTab;
  memoryUi.editingKey = null;
  if (!keepStaged) clearStagedMemoryImage();
  const searchEl = $('#mem-search');
  if (searchEl) searchEl.value = '';
  setMemoryKindFilter('all', false);
  setMemoryScopeFilter('all', false);
  openModal('#dlg-memory');
  await loadMemories();
}

async function loadMemories() {
  const listEl = $('#mem-list');
  try {
    const qs = state.currentId ? `?conversation_id=${encodeURIComponent(state.currentId)}` : '';
    const r = await api(`/memories${qs}`);
    memoryUi.manual = Array.isArray(r.manual) ? r.manual : [];
    memoryUi.auto = Array.isArray(r.auto) ? r.auto : [];
    memoryUi.autoEnabled = r.auto_enabled !== false;
    memoryUi.projectId = r.project_id ?? null;
    memoryUi.projectTitle = r.project_title || null;
    if (r.project_counts) memoryUi.projectCounts = r.project_counts;
    applyMemoryBadge(r.counts);
    syncMemoryScopeUi();
    const chk = $('#chk-auto-memory');
    if (chk) chk.checked = memoryUi.autoEnabled;
    renderMemoryList();
  } catch (e) {
    if (listEl) listEl.innerHTML = `<div class="mem-empty">${escapeHtml(e.message)}</div>`;
  }
}

function setMemoryScopeFilter(scope, rerender = true) {
  memoryUi.scopeFilter = scope || 'all';
  for (const b of document.querySelectorAll('#mem-scope-filters .mem-kind-pill')) {
    b.classList.toggle('active', (b.dataset.scope || 'all') === memoryUi.scopeFilter);
  }
  if (rerender) renderMemoryList();
}

function syncMemoryScopeUi() {
  const hasProj = !!memoryUi.projectId;
  const filt = $('#mem-scope-filters');
  if (filt) filt.classList.toggle('hidden', !hasProj);
  const pill = $('#mem-scope-project-pill');
  if (pill) {
    const n = memoryUi.projectCounts?.total || 0;
    pill.textContent = n > 0 ? `📁 Project (${n})` : '📁 Project';
    pill.title = memoryUi.projectTitle ? `Shared across "${memoryUi.projectTitle}" & all sub-chats` : 'Current project memories';
  }
  const sel = $('#mem-new-scope');
  if (sel) {
    const projOpt = sel.querySelector('option[value="project"]');
    if (projOpt) projOpt.disabled = !hasProj;
    if (!hasProj) sel.value = 'global';
  }
  const badge = $('#dlg-memory .mem-scope-badge');
  if (badge) {
    badge.textContent = hasProj
      ? `Project "${memoryUi.projectTitle || 'Chat'}" + Global`
      : 'Across all chats';
  }
}

function setMemoryTab(store) {
  if (store !== 'manual' && store !== 'auto') return;
  memoryUi.tab = store;
  memoryUi.editingKey = null;
  $('#mem-tab-manual')?.classList.toggle('active', store === 'manual');
  $('#mem-tab-manual')?.setAttribute('aria-selected', store === 'manual' ? 'true' : 'false');
  $('#mem-tab-auto')?.classList.toggle('active', store === 'auto');
  $('#mem-tab-auto')?.setAttribute('aria-selected', store === 'auto' ? 'true' : 'false');
  renderMemoryList();
}

function setMemoryKindFilter(kind, rerender = true) {
  memoryUi.kindFilter = kind || 'all';
  for (const b of document.querySelectorAll('#mem-kind-filters .mem-kind-pill')) {
    b.classList.toggle('active', (b.dataset.kind || 'all') === memoryUi.kindFilter);
  }
  if (rerender) renderMemoryList();
}

function openMemoryImagePreview(m) {
  if (!m?.image_url) return;
  const box = $('#dlg-img-preview') || $('#lightbox');
  if (box && typeof openLightbox === 'function') {
    openLightbox(m.image_url, m.key || m.content || 'Remembered image');
    return;
  }
  window.open(m.image_url, '_blank', 'noopener');
}

async function attachVisualMemoryToChat(store, m) {
  if (!m?.has_image) return;
  if (!state.currentId) await newConversation();
  const op = beginTabOp('Attaching');
  try {
    const res = await api(`/memories/${store}/${m.id}/attach`, {
      method: 'POST',
      body: { conversation_id: state.currentId }
    });
    const entry = res.entry;
    entry.attachmentKind = 'image';
    state.attachments.push({
      name: entry.name,
      size: entry.size || 0,
      mime: res.mime || 'image/png',
      kind: 'image',
      data: res.data_base64 || '',
      previewUrl: m.image_url,
      serverEntry: entry,
      fromServer: true
    });
    renderAttachments();
    $('#dlg-memory')?.close();
    $('#input')?.focus();
    toast(`Attached ${m.key || m.kind || 'image'} from memory`);
  } catch (e) {
    toast(e.message || 'Failed to attach visual memory', true);
  } finally {
    endTabOp(op);
  }
}

function renderMemoryList() {
  const store = memoryUi.tab;
  const isManual = store === 'manual';
  const desc = $('#mem-store-desc');
  if (desc) {
    desc.textContent = isManual
      ? 'Explicit text & visual memories (faces, objects, images) you asked the LLM to remember or added here. Shared across all chats.'
      : (memoryUi.autoEnabled
          ? 'Text & visual memories the LLM learned automatically across chats. Pin any item to Manual, use visuals in chat, or clear Auto without affecting Manual.'
          : 'Auto-remember is currently paused. Existing auto memories are still kept below until you delete or clear them.');
  }
  const addRow = $('#mem-add-row');
  if (addRow) addRow.classList.toggle('hidden', !isManual);
  const staging = $('#mem-img-staging');
  if (staging) staging.classList.toggle('hidden', !isManual || !memoryUi.stagedImage);

  const btnClearMan = $('#btn-mem-clear-manual');
  const btnClearAuto = $('#btn-mem-clear-auto');
  const btnClearAll = $('#btn-mem-clear-all');
  if (btnClearMan) btnClearMan.disabled = !(memoryUi.counts.manual > 0);
  if (btnClearAuto) btnClearAuto.disabled = !(memoryUi.counts.auto > 0);
  if (btnClearAll) btnClearAll.disabled = !(memoryUi.counts.total > 0);

  const listEl = $('#mem-list');
  if (!listEl) return;
  listEl.innerHTML = '';

  const q = ($('#mem-search')?.value || '').trim().toLowerCase();
  const tokens = q ? q.split(/\s+/).filter(Boolean) : [];
  const kindFilter = memoryUi.kindFilter || 'all';
  const scopeFilter = memoryUi.scopeFilter || 'all';
  const source = isManual ? memoryUi.manual : memoryUi.auto;
  const items = [...source].reverse().filter((m) => {
    const k = m.kind || 'text';
    if (kindFilter !== 'all' && k !== kindFilter) return false;
    if (scopeFilter === 'project' && !m.project_id) return false;
    if (scopeFilter === 'global' && m.project_id) return false;
    if (!tokens.length) return true;
    const hay = `${m.content || ''} ${m.category || ''} ${m.key || ''} ${(m.tags || []).join(' ')} ${k}`.toLowerCase();
    return tokens.every((tok) => hay.includes(tok));
  });

  if (!items.length) {
    listEl.append(el('div', { class: 'mem-empty' },
      el('div', {}, q || kindFilter !== 'all'
        ? `No ${store} memories match this filter.`
        : (isManual ? 'No manual memories saved yet.' : 'No automatic memories saved yet.')),
      !q && kindFilter === 'all' ? el('div', { class: 'mem-empty-hint' },
        isManual
          ? 'Say "remember that…" or "remember this face as…" in any chat, or add text/images above.'
          : 'As you chat, the LLM will automatically remember useful preferences, faces, objects, and references here.'
      ) : null
    ));
    return;
  }

  for (const m of items) {
    const editId = `${store}:${m.id}`;
    const isEditing = memoryUi.editingKey === editId;
    const stamp = msgStamp(m.updated_at || m.created_at);
    const km = memoryKindMeta(m.kind);
    const isVisual = !!(km && m.has_image && m.image_url);

    const meta = el('div', { class: 'mem-card-meta' },
      el('span', {
        class: `mem-scope-tag${m.project_id ? '' : ' is-global'}`,
        title: m.project_id ? 'Shared across this project chat & all sub-chats' : 'Shared globally across all chats'
      }, m.project_id ? '📁 Project' : '🌐 Global'),
      km ? el('span', { class: `mem-kind-badge ${km.cls}` }, `${km.icon} ${km.label}`) : null,
      el('span', { class: `mem-cat${isManual ? '' : ' is-auto'}` }, m.category || 'general'),
      m.key ? el('span', { class: 'mem-key' }, m.key) : null,
      el('span', { class: 'mem-time', title: stamp.title || null }, stamp.text || '')
    );

    const actions = el('div', { class: 'mem-card-actions' });
    if (isEditing) {
      const ta = el('textarea', { class: 'mem-edit-area' }, m.content || '');
      const tagsInp = el('input', {
        type: 'text',
        value: (m.tags || []).join(', '),
        placeholder: 'Tags (comma-separated)'
      });
      const kindSel = isVisual
        ? el('select', { title: 'Visual type' },
            ...['face', 'object', 'image'].map((kVal) => {
              const o = el('option', { value: kVal }, kVal);
              if (kVal === m.kind) o.selected = true;
              return o;
            })
          )
        : null;
      const saveBtn = el('button', {
        class: 'btn btn-primary sm',
        onclick: async () => {
          const val = ta.value.trim();
          if (!val) return toast('Memory cannot be empty', true);
          try {
            await api(`/memories/${store}/${m.id}`, {
              method: 'PATCH',
              body: {
                content: val,
                tags: tagsInp.value,
                ...(kindSel ? { kind: kindSel.value } : {})
              }
            });
            memoryUi.editingKey = null;
            await loadMemories();
            toast('Memory updated');
          } catch (e) { toast(e.message, true); }
        }
      }, 'Save');
      const cancelBtn = el('button', {
        class: 'btn btn-ghost sm',
        onclick: () => { memoryUi.editingKey = null; renderMemoryList(); }
      }, 'Cancel');
      actions.append(saveBtn, cancelBtn);
      const editBody = el('div', { class: 'mem-edit-grid' },
        ta,
        el('div', { class: 'row', style: 'gap:6px;' }, kindSel, tagsInp)
      );
      listEl.append(el('div', { class: 'mem-card' }, el('div', { class: 'mem-card-top' }, meta, actions), editBody));
    } else {
      if (isVisual) {
        actions.append(el('button', {
          class: 'btn btn-ghost sm mem-use-btn',
          title: 'Stage and attach this remembered image to the current chat',
          onclick: () => attachVisualMemoryToChat(store, m)
        }, '📎 Use in chat'));
      }
      if (!isManual) {
        actions.append(el('button', {
          class: 'btn btn-ghost sm',
          title: 'Move this memory into the Manual store',
          onclick: async () => {
            try {
              await api(`/memories/auto/${m.id}/promote`, { method: 'POST' });
              await loadMemories();
              toast('Moved to Manual memory');
            } catch (e) { toast(e.message, true); }
          }
        }, '📌 Pin'));
      }
      actions.append(
        el('button', {
          class: 'btn btn-ghost sm',
          onclick: () => { memoryUi.editingKey = editId; renderMemoryList(); }
        }, 'Edit'),
        el('button', {
          class: 'btn btn-ghost sm',
          title: 'Delete this memory',
          onclick: async () => {
            try {
              await api(`/memories/${store}/${m.id}`, { method: 'DELETE' });
              await loadMemories();
              toast('Memory deleted');
            } catch (e) { toast(e.message, true); }
          }
        }, '✕')
      );

      const tagsEl = (m.tags && m.tags.length)
        ? el('div', { class: 'mem-tags' }, ...m.tags.map((t) => el('span', { class: 'mem-tag' }, `#${t}`)))
        : null;

      if (isVisual) {
        const thumb = el('img', {
          class: 'mem-card-thumb',
          src: m.image_url,
          alt: m.key || m.kind || 'Remembered image',
          loading: 'lazy',
          title: 'Click to preview full image',
          onclick: () => openMemoryImagePreview(m)
        });
        const copy = el('div', { class: 'mem-card-copy' },
          el('div', { class: 'mem-card-top' }, meta, actions),
          el('div', { class: 'mem-card-text' }, m.content),
          tagsEl
        );
        listEl.append(
          el('div', { class: 'mem-card is-visual', 'data-mem-id': String(m.id), 'data-mem-store': store, 'data-mem-kind': m.kind },
            el('div', { class: 'mem-card-visual-body' }, thumb, copy)
          )
        );
      } else {
        listEl.append(
          el('div', { class: 'mem-card', 'data-mem-id': String(m.id), 'data-mem-store': store, 'data-mem-kind': 'text' },
            el('div', { class: 'mem-card-top' }, meta, actions),
            el('div', { class: 'mem-card-text' }, m.content),
            tagsEl
          )
        );
      }
    }
  }
}

async function addMemoryFromModal() {
  const inp = $('#mem-new-text');
  const cat = $('#mem-new-cat');
  const staged = memoryUi.stagedImage;
  const nameVal = ($('#mem-new-name')?.value || '').trim();
  const tagsVal = ($('#mem-new-tags')?.value || '').trim();
  const kindVal = staged ? ($('#mem-new-kind')?.value || 'image') : 'text';
  let content = (inp?.value || '').trim();
  if (!content && staged && nameVal) content = nameVal;
  if (!content) {
    (staged && !nameVal ? $('#mem-new-name') : inp)?.focus();
    return;
  }
  const scopeVal = ($('#mem-new-scope')?.value || 'global') === 'project' && memoryUi.projectId ? 'project' : 'global';
  const body = {
    store: 'manual',
    scope: scopeVal,
    ...(state.currentId ? { conversation_id: state.currentId } : {}),
    kind: kindVal,
    content,
    category: cat?.value || (kindVal === 'face' ? 'person' : 'general'),
    ...(nameVal ? { key: nameVal, name: nameVal } : {}),
    ...(tagsVal ? { tags: tagsVal } : {})
  };
  if (staged) {
    if (staged.dataUrl) {
      body.image_data_url = staged.dataUrl;
      body.image_mime = staged.mime;
      body.image_filename = staged.filename;
    } else if (staged.workspacePath) {
      body.image_path = staged.workspacePath;
      body.conversation_id = staged.conversationId || state.currentId;
    }
  }
  try {
    await api('/memories', { method: 'POST', body });
    if (inp) inp.value = '';
    clearStagedMemoryImage();
    await loadMemories();
    toast(staged ? `Saved ${kindVal} to Manual memory` : 'Saved to Manual memory');
  } catch (e) {
    toast(e.message, true);
  }
}

async function toggleAutoMemory(enabled) {
  try {
    const r = await api('/memories/settings', { method: 'PUT', body: { auto_enabled: !!enabled } });
    memoryUi.autoEnabled = !!r.auto_enabled;
    renderMemoryList();
    toast(memoryUi.autoEnabled ? 'Auto-remember enabled' : 'Auto-remember disabled');
  } catch (e) {
    toast(e.message, true);
    const chk = $('#chk-auto-memory');
    if (chk) chk.checked = memoryUi.autoEnabled;
  }
}

async function clearMemoryStore(store) {
  const scope = memoryUi.scopeFilter === 'project' && memoryUi.projectId
    ? 'project'
    : (memoryUi.scopeFilter === 'global' ? 'global' : 'all');
  const scopeLabel = scope === 'project' ? ` for project "${memoryUi.projectTitle || 'this project'}"` : (scope === 'global' ? ' (Global only)' : '');
  const label = store === 'manual'
    ? `all Manual memories${scopeLabel}`
    : store === 'auto'
      ? `all Auto memories${scopeLabel}`
      : `ALL memories (both Manual and Auto)${scopeLabel}`;
  if (!confirm(`Clear ${label}? This cannot be undone.`)) return;
  try {
    const qs = new URLSearchParams({ store, scope });
    if (state.currentId) qs.set('conversation_id', String(state.currentId));
    const r = await api(`/memories?${qs.toString()}`, { method: 'DELETE' });
    await loadMemories();
    toast(`Cleared ${r.total_cleared || 0} memor${r.total_cleared === 1 ? 'y' : 'ies'}`);
  } catch (e) {
    toast(e.message, true);
  }
}


/* ───────────────────────── Antigravity IDE Control (Admin, Windows) ───────────────────────── */
const ideUi = {
  supported: true,
  cliAvailable: true,
  instances: [],
  recentWorkspaces: [],
  selectedHwnd: null,
  detail: null,
  conversations: [],
  changedFiles: [],
  selectedDiffPath: '',
  activeTab: 'agent',
  histories: {},
  terminals: {},
  termBrowserPath: '',
  termBrowserParent: null,
  busy: false,
  syncTimer: null,
  browserPath: '',
  browserParent: null,
  browserHome: ''
};

function stopIdeAutoSync() {
  if (ideUi.syncTimer) {
    clearInterval(ideUi.syncTimer);
    ideUi.syncTimer = null;
  }
}

function startIdeAutoSync() {
  stopIdeAutoSync();
  ideUi.syncTimer = setInterval(() => {
    const dlg = $('#dlg-ide-control');
    const autoChk = $('#ide-auto-refresh');
    if (!dlg?.open || !autoChk?.checked || ideUi.busy || !ideUi.selectedHwnd) return;
    loadIdeDetail(ideUi.selectedHwnd, { silent: true });
  }, 3500);
}

function setIdeBanner(message = '', kind = 'info') {
  const elBanner = $('#ide-banner');
  if (!elBanner) return;
  if (!message) {
    elBanner.textContent = '';
    elBanner.className = 'ide-banner hidden';
    return;
  }
  elBanner.textContent = message;
  elBanner.className = `ide-banner${kind === 'error' ? ' is-error' : kind === 'ok' ? ' is-ok' : ''}`;
}

function updateIdeBadges() {
  const count = ideUi.instances.length;
  const pill = $('#ide-count-pill');
  if (pill) pill.textContent = `${count} open`;
  const badge = $('#ide-badge');
  if (badge) {
    badge.textContent = String(count);
    badge.classList.toggle('hidden', count <= 0);
  }
}

function setIdeControlsDisabled(disabled) {
  ideUi.busy = !!disabled;
  const ids = [
    '#btn-ide-open-submit', '#btn-ide-focus', '#btn-ide-cancel', '#btn-ide-close-window',
    '#btn-ide-new-conv', '#btn-ide-switch-by-title', '#btn-ide-expand-convs',
    '#btn-ide-send', '#btn-ide-new-and-send',
    '#btn-ide-hist-search', '#btn-ide-hist-refresh', '#btn-ide-hist-more',
    '#btn-ide-term-run', '#btn-ide-term-cd', '#btn-ide-term-new', '#btn-ide-term-ctrlc'
  ];
  for (const sel of ids) {
    const btn = $(sel);
    if (btn) btn.disabled = !!disabled;
  }
}

function renderIdeRecent() {
  const wrap = $('#ide-recent-wrap');
  const list = $('#ide-recent-list');
  if (!wrap || !list) return;
  list.innerHTML = '';
  const recents = Array.isArray(ideUi.recentWorkspaces) ? ideUi.recentWorkspaces : [];
  if (!recents.length) {
    wrap.classList.add('hidden');
    return;
  }
  wrap.classList.remove('hidden');
  for (const r of recents.slice(0, 8)) {
    const chip = el(
      'button',
      {
        type: 'button',
        class: 'ide-recent-chip',
        title: `Open ${r.path}`,
        onclick: () => {
          const inp = $('#ide-open-path');
          if (inp) inp.value = r.path;
          openIdeFromForm();
        }
      },
      `${r.kind === 'workspace' ? '🧩 ' : '📁 '}${r.name || r.path}`
    );
    list.append(chip);
  }
}

function ideStatusBadgeInfo(item) {
  if (!item?.agentOpen) return { text: 'Agent Closed', cls: 'is-closed' };
  if (item.running) return { text: 'Running…', cls: 'is-running' };
  return { text: 'Idle', cls: 'is-idle' };
}

function renderIdeInstances() {
  const list = $('#ide-instances-list');
  if (!list) return;
  list.innerHTML = '';
  updateIdeBadges();

  if (!ideUi.supported) {
    list.append(el('div', { class: 'muted', style: 'padding: 12px; font-size: 12.5px;' }, 'Antigravity IDE control requires Windows.'));
    return;
  }

  if (!ideUi.instances.length) {
    list.append(
      el(
        'div',
        { class: 'muted', style: 'padding: 12px; font-size: 12.5px; line-height: 1.5;' },
        'No Antigravity IDE windows are currently open. Click "＋ Open Folder / Workspace" above to launch one.'
      )
    );
    return;
  }

  for (const inst of ideUi.instances) {
    const active = Number(ideUi.selectedHwnd) === Number(inst.hwnd);
    const badge = ideStatusBadgeInfo(inst);
    const folderLine = inst.folders?.length
      ? inst.folders.join(' · ')
      : inst.title;
    const card = el(
      'div',
      {
        class: `ide-card${active ? ' active' : ''}`,
        tabindex: '0',
        role: 'button',
        onclick: () => selectIdeInstance(inst.hwnd),
        onkeydown: (e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            selectIdeInstance(inst.hwnd);
          }
        }
      },
      el(
        'div',
        { class: 'ide-card-top' },
        el('span', { class: 'ide-card-name', title: inst.title }, `${inst.isWorkspaceFile ? '🧩 ' : '📁 '}${inst.workspaceName || inst.title}`),
        el(
          'span',
          { class: 'ide-card-right' },
          el('span', { class: `ide-status-badge ${badge.cls}` }, badge.text),
          el(
            'button',
            {
              type: 'button',
              class: 'ide-card-close',
              title: `Close "${inst.workspaceName || inst.title}" IDE window`,
              'aria-label': `Close ${inst.workspaceName || inst.title}`,
              onclick: (e) => {
                e.stopPropagation();
                closeIdeInstance(inst.hwnd, inst.workspaceName || inst.title);
              }
            },
            '✕'
          )
        )
      ),
      el('div', { class: 'ide-card-folders', title: folderLine }, folderLine),
      el('div', { class: 'ide-card-conv', title: inst.activeConversation || '' }, inst.activeConversation ? `💬 ${inst.activeConversation}` : '💬 No active conversation')
    );
    list.append(card);
  }
}

function renderIdeDetail() {
  const emptyEl = $('#ide-empty-detail');
  const detailEl = $('#ide-detail');
  if (!emptyEl || !detailEl) return;

  const inst = ideUi.instances.find((x) => Number(x.hwnd) === Number(ideUi.selectedHwnd));
  if (!inst) {
    emptyEl.classList.remove('hidden');
    detailEl.classList.add('hidden');
    return;
  }
  emptyEl.classList.add('hidden');
  detailEl.classList.remove('hidden');

  const d = ideUi.detail && Number(ideUi.detail.hwnd) === Number(inst.hwnd) ? ideUi.detail : inst;
  const badge = ideStatusBadgeInfo(d);

  $('#ide-sel-workspace').textContent = `${inst.isWorkspaceFile ? '🧩 ' : '📁 '}${inst.workspaceName || inst.title}`;
  const stBadge = $('#ide-sel-status-badge');
  stBadge.textContent = badge.text;
  stBadge.className = `ide-status-badge ${badge.cls}`;

  const modelEl = $('#ide-sel-model');
  modelEl.textContent = d.model || '';
  modelEl.classList.toggle('hidden', !d.model);

  const permEl = $('#ide-sel-perm');
  permEl.textContent = d.permissionPreset ? `Mode: ${d.permissionPreset}` : '';
  permEl.classList.toggle('hidden', !d.permissionPreset);

  const filesEl = $('#ide-sel-files');
  filesEl.textContent = d.filesChanged ? `📄 ${d.filesChanged}` : '';
  filesEl.classList.toggle('hidden', !d.filesChanged);
  if (Array.isArray(d.changedFiles)) {
    ideUi.changedFiles = d.changedFiles;
  }

  const foldersEl = $('#ide-sel-folders');
  foldersEl.textContent = inst.folders?.length ? inst.folders.join('  •  ') : inst.title;
  foldersEl.title = foldersEl.textContent;

  $('#btn-ide-cancel')?.classList.toggle('hidden', !d.running);

  const activeTitle = d.activeConversation || 'New / Untitled conversation';
  $('#ide-active-conv').textContent = activeTitle;
  $('#ide-active-conv').title = activeTitle;
  $('#ide-composer-target').textContent = d.activeConversation
    ? `Continuing: "${d.activeConversation}"`
    : 'Sending to active Agent window';

  renderIdeTranscript(d);
  renderIdeConversationsList();
  renderIdeTerminalSection(inst);
  if (ideUi.activeTab === 'history') renderIdeHistorySection();
}

function renderIdeTranscript(d) {
  const box = $('#ide-transcript');
  if (!box) return;
  const wasNearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 60;
  box.innerHTML = '';

  if (!d?.agentOpen) {
    box.append(
      el(
        'div',
        { class: 'muted', style: 'font-size: 12.5px; padding: 8px;' },
        'The Antigravity Agent panel is currently closed in this IDE window. Sending a message or clicking "＋ New Conversation" will open it automatically.'
      )
    );
    return;
  }

  const msgs = Array.isArray(d.messages) ? d.messages : [];
  if (!msgs.length) {
    box.append(
      el(
        'div',
        { class: 'muted', style: 'font-size: 12.5px; padding: 8px;' },
        d.running
          ? 'Agent is currently working…'
          : 'No messages visible in this conversation yet. Type a prompt below to start or continue.'
      )
    );
    return;
  }

  for (const m of msgs) {
    const role = m.role === 'user' ? 'user' : 'assistant';
    const bodyEl = role === 'assistant' && typeof renderMarkdown === 'function'
      ? el('div', { class: 'ide-turn-body msg-content', html: renderMarkdown(m.text || '') })
      : el('div', { class: 'ide-turn-body ide-turn-plain' }, m.text || '');
    box.append(
      el(
        'div',
        { class: `ide-turn ${role}` },
        el('div', { class: 'ide-turn-role' }, role === 'user' ? 'You' : 'Antigravity Agent'),
        bodyEl
      )
    );
  }
  if (wasNearBottom) {
    box.scrollTop = box.scrollHeight;
  }
}

function renderIdeConversationsList() {
  const list = $('#ide-conv-list');
  if (!list) return;
  list.innerHTML = '';
  const q = ($('#ide-conv-search')?.value || '').trim().toLowerCase();
  const rows = (ideUi.conversations || []).filter((c) => !q || String(c.title || '').toLowerCase().includes(q));

  if (!rows.length) {
    list.append(
      el(
        'div',
        { class: 'muted', style: 'font-size: 12px; padding: 6px;' },
        q
          ? `No loaded conversation matches "${q}". Click "Switch" to search inside Antigravity IDE directly.`
          : 'Click "↻ Discover All" to expand the IDE Agent sidebar and list conversations.'
      )
    );
    return;
  }

  for (const c of rows) {
    list.append(
      el(
        'button',
        {
          type: 'button',
          class: `ide-conv-row${c.active ? ' active' : ''}`,
          title: c.title,
          onclick: () => switchIdeConversation({ title: c.title, index: c.index })
        },
        el('span', { class: 'ide-conv-row-title' }, `💬 ${c.title}`),
        c.active ? el('span', { class: 'ide-meta-tag' }, 'Active') : null
      )
    );
  }
}

async function openIdeControlModal() {
  if (!state.currentUser?.is_admin) {
    return toast('Only an admin can control Antigravity IDE.', true);
  }
  const dlg = $('#dlg-ide-control');
  if (!dlg) return;
  setIdeBanner('');
  if (!dlg.open) dlg.showModal();
  startIdeAutoSync();
  try {
    const st = await api('/ide/status');
    ideUi.supported = !!st.supported;
    ideUi.cliAvailable = !!st.cliAvailable;
    ideUi.recentWorkspaces = st.recentWorkspaces || [];
    renderIdeRecent();
    if (!st.supported) {
      setIdeBanner('Antigravity IDE control is only supported on Windows.', 'error');
    } else if (!st.cliAvailable && st.reason) {
      setIdeBanner(st.reason, 'error');
    }
  } catch (e) {
    setIdeBanner(e.message, 'error');
  }
  await loadIdeInstances({ refresh: true });
}

function closeIdeControlModal() {
  stopIdeAutoSync();
  const dlg = $('#dlg-ide-control');
  if (dlg?.open) dlg.close();
}

async function loadIdeInstances({ refresh = false, silent = false } = {}) {
  const hint = $('#ide-sidebar-hint');
  if (hint && !silent) hint.textContent = 'Refreshing…';
  try {
    const data = await api(`/ide/instances${refresh ? '?refresh=1' : ''}`);
    ideUi.supported = data.supported !== false;
    ideUi.instances = Array.isArray(data.instances) ? data.instances : [];
    if (Array.isArray(data.recentWorkspaces)) {
      ideUi.recentWorkspaces = data.recentWorkspaces;
      renderIdeRecent();
    }

    const stillExists = ideUi.instances.some((i) => Number(i.hwnd) === Number(ideUi.selectedHwnd));
    if (!stillExists) {
      ideUi.selectedHwnd = ideUi.instances[0]?.hwnd ?? null;
      ideUi.detail = null;
      ideUi.conversations = [];
    }

    if (!ideUi.instances.length) {
      $('#ide-open-panel')?.classList.remove('hidden');
    }

    renderIdeInstances();
    renderIdeDetail();

    if (ideUi.selectedHwnd) {
      await loadIdeDetail(ideUi.selectedHwnd, { silent: true });
    }
  } catch (e) {
    if (!silent) setIdeBanner(e.message, 'error');
  } finally {
    if (hint && !silent) hint.textContent = '';
  }
}

async function selectIdeInstance(hwnd) {
  ideUi.selectedHwnd = Number(hwnd);
  ideUi.conversations = [];
  $('#dlg-ide-control')?.classList.remove('is-mob-list');
  renderIdeInstances();
  renderIdeDetail();
  await loadIdeDetail(hwnd, { silent: false });
  await loadIdeConversations(false);
}

async function loadIdeDetail(hwnd, { silent = false } = {}) {
  if (!hwnd) return;
  try {
    const stateData = await api(`/ide/instances/${encodeURIComponent(hwnd)}/state`);
    if (Number(ideUi.selectedHwnd) !== Number(hwnd)) return;
    ideUi.detail = stateData;
    const inst = ideUi.instances.find((x) => Number(x.hwnd) === Number(hwnd));
    if (inst && stateData) {
      inst.agentOpen = stateData.agentOpen;
      inst.activeConversation = stateData.activeConversation;
      inst.running = stateData.running;
      inst.model = stateData.model;
      inst.permissionPreset = stateData.permissionPreset;
      inst.filesChanged = stateData.filesChanged;
      renderIdeInstances();
    }
    renderIdeDetail();
  } catch (e) {
    if (!silent) setIdeBanner(e.message, 'error');
  }
}

async function loadIdeConversations(expand = false) {
  if (!ideUi.selectedHwnd) return;
  const drawer = $('#ide-conv-drawer');
  if (expand) setIdeControlsDisabled(true);
  try {
    const res = await api(`/ide/instances/${encodeURIComponent(ideUi.selectedHwnd)}/conversations${expand ? '?expand=1' : ''}`);
    ideUi.conversations = Array.isArray(res.conversations) ? res.conversations : [];
    if (expand && drawer) drawer.classList.remove('hidden');
    renderIdeConversationsList();
  } catch (e) {
    setIdeBanner(e.message, 'error');
  } finally {
    if (expand) setIdeControlsDisabled(false);
  }
}

async function openIdeFromForm() {
  const inp = $('#ide-open-path');
  const targetPath = (inp?.value || '').trim();
  if (!targetPath) return setIdeBanner('Enter or browse to a folder or .code-workspace file first.', 'error');
  const newWindow = !!$('#ide-open-new-window')?.checked;
  setIdeControlsDisabled(true);
  setIdeBanner(`Opening Antigravity IDE for "${targetPath}"…`);
  try {
    const res = await api('/ide/open', { method: 'POST', body: { path: targetPath, newWindow } });
    if (Array.isArray(res.instances)) ideUi.instances = res.instances;
    if (Array.isArray(res.recentWorkspaces)) {
      ideUi.recentWorkspaces = res.recentWorkspaces;
      renderIdeRecent();
    }
    $('#ide-browser')?.classList.add('hidden');
    if (res.instance?.hwnd) {
      ideUi.selectedHwnd = res.instance.hwnd;
      renderIdeInstances();
      await loadIdeDetail(res.instance.hwnd, { silent: true });
      await loadIdeConversations(false);
    } else {
      await loadIdeInstances({ refresh: true, silent: true });
    }
    setIdeBanner(`Opened Antigravity IDE: ${res.opened?.path || targetPath}`, 'ok');
  } catch (e) {
    setIdeBanner(e.message, 'error');
  } finally {
    setIdeControlsDisabled(false);
  }
}
async function browseIdePath(targetPath = '') {
  const browser = $('#ide-browser');
  const listEl = $('#ide-browser-list');
  const pathEl = $('#ide-browser-path');
  if (!browser || !listEl) return;
  browser.classList.remove('hidden');
  listEl.innerHTML = '<div class="muted" style="padding:8px;font-size:12px;">Loading…</div>';
  try {
    const qs = targetPath ? `?path=${encodeURIComponent(targetPath)}` : '';
    const data = await api(`/fs/browse${qs}`);
    ideUi.browserPath = data.path || '';
    ideUi.browserParent = data.parent ?? null;
    ideUi.browserHome = data.home || '';
    if (pathEl) pathEl.textContent = ideUi.browserPath || 'Drives';
    const selDirBtn = $('#btn-ide-browse-select-dir');
    if (selDirBtn) selDirBtn.disabled = !ideUi.browserPath;

    listEl.innerHTML = '';
    const entries = (data.entries || []).filter(
      (e) => e.dir || /\.code-workspace$/i.test(e.name || '')
    );
    if (!entries.length) {
      listEl.append(el('div', { class: 'muted', style: 'padding:8px;font-size:12px;' }, 'No subfolders or .code-workspace files here.'));
      return;
    }
    for (const entry of entries) {
      const isWs = !entry.dir && /\.code-workspace$/i.test(entry.name || '');
      listEl.append(
        el(
          'button',
          {
            type: 'button',
            class: `ide-browser-item${isWs ? ' is-ws' : ''}`,
            onclick: () => {
              if (entry.dir) {
                browseIdePath(entry.path);
              } else {
                const inp = $('#ide-open-path');
                if (inp) inp.value = entry.path;
                browser.classList.add('hidden');
                setIdeBanner(`Selected workspace file: ${entry.path}`);
              }
            }
          },
          el('span', {}, isWs ? '🧩' : '📁'),
          el('span', {}, entry.name)
        )
      );
    }
  } catch (e) {
    listEl.innerHTML = '';
    listEl.append(el('div', { class: 'muted', style: 'padding:8px;font-size:12px;' }, e.message));
  }
}

async function switchIdeConversation({ title = '', index = null } = {}) {
  if (!ideUi.selectedHwnd) return;
  const cleanTitle = String(title || '').trim();
  if (!cleanTitle && index == null) return setIdeBanner('Type or pick a conversation to switch to.', 'error');
  setIdeControlsDisabled(true);
  setIdeBanner(`Switching conversation to "${cleanTitle || `#${index}`}"…`);
  try {
    const res = await api(`/ide/instances/${encodeURIComponent(ideUi.selectedHwnd)}/conversations/select`, {
      method: 'POST',
      body: { title: cleanTitle, ...(index != null ? { index } : {}) }
    });
    if (res.state) {
      ideUi.detail = { ...res.state, hwnd: ideUi.selectedHwnd };
      const inst = ideUi.instances.find((x) => Number(x.hwnd) === Number(ideUi.selectedHwnd));
      if (inst) {
        inst.activeConversation = res.state.activeConversation;
        inst.running = res.state.running;
        inst.agentOpen = res.state.agentOpen;
      }
      renderIdeInstances();
      renderIdeDetail();
    }
    await loadIdeConversations(false);
    setIdeBanner(`Active conversation: ${res.state?.activeConversation || cleanTitle}`, 'ok');
  } catch (e) {
    setIdeBanner(e.message, 'error');
  } finally {
    setIdeControlsDisabled(false);
  }
}

async function createNewIdeConversation({ initialMessage = '' } = {}) {
  if (!ideUi.selectedHwnd) return;
  setIdeControlsDisabled(true);
  setIdeBanner(initialMessage ? 'Creating new conversation and sending message…' : 'Creating new conversation in Antigravity IDE…');
  try {
    const res = await api(`/ide/instances/${encodeURIComponent(ideUi.selectedHwnd)}/conversations/new`, {
      method: 'POST',
      body: { initialMessage }
    });
    if (res.state) {
      ideUi.detail = { ...res.state, hwnd: ideUi.selectedHwnd };
      const inst = ideUi.instances.find((x) => Number(x.hwnd) === Number(ideUi.selectedHwnd));
      if (inst) {
        inst.activeConversation = res.state.activeConversation;
        inst.running = res.state.running;
        inst.agentOpen = res.state.agentOpen;
      }
      renderIdeInstances();
      renderIdeDetail();
    }
    if (initialMessage) {
      const ta = $('#ide-msg-input');
      if (ta) ta.value = '';
    }
    await loadIdeConversations(false);
    setIdeBanner(initialMessage ? 'Created new conversation and sent message.' : 'Created new conversation in Antigravity IDE.', 'ok');
  } catch (e) {
    setIdeBanner(e.message, 'error');
  } finally {
    setIdeControlsDisabled(false);
  }
}

async function sendIdeMessageFromComposer({ newConversation = false } = {}) {
  if (!ideUi.selectedHwnd) return;
  const ta = $('#ide-msg-input');
  const message = (ta?.value || '').trim();
  if (!message) {
    setIdeBanner('Type a message to send to Antigravity IDE.', 'error');
    ta?.focus();
    return;
  }
  if (newConversation) {
    return createNewIdeConversation({ initialMessage: message });
  }
  setIdeControlsDisabled(true);
  setIdeBanner('Sending message to Antigravity IDE Agent window…');
  try {
    const res = await api(`/ide/instances/${encodeURIComponent(ideUi.selectedHwnd)}/send`, {
      method: 'POST',
      body: { message, submit: true }
    });
    if (ta) ta.value = '';
    if (res.state) {
      ideUi.detail = { ...res.state, hwnd: ideUi.selectedHwnd };
      const inst = ideUi.instances.find((x) => Number(x.hwnd) === Number(ideUi.selectedHwnd));
      if (inst) {
        inst.activeConversation = res.state.activeConversation;
        inst.running = res.state.running;
        inst.agentOpen = res.state.agentOpen;
      }
      renderIdeInstances();
      renderIdeDetail();
    }
    setIdeBanner('Message sent to Antigravity IDE.', 'ok');
  } catch (e) {
    setIdeBanner(e.message, 'error');
  } finally {
    setIdeControlsDisabled(false);
  }
}

async function focusIdeFromModal() {
  if (!ideUi.selectedHwnd) return;
  setIdeControlsDisabled(true);
  try {
    await api(`/ide/instances/${encodeURIComponent(ideUi.selectedHwnd)}/focus`, { method: 'POST' });
    setIdeBanner('Brought Antigravity IDE window to the front.', 'ok');
  } catch (e) {
    setIdeBanner(e.message, 'error');
  } finally {
    setIdeControlsDisabled(false);
  }
}

async function cancelIdeTurnFromModal() {
  if (!ideUi.selectedHwnd) return;
  setIdeControlsDisabled(true);
  setIdeBanner('Stopping current Agent turn…');
  try {
    const res = await api(`/ide/instances/${encodeURIComponent(ideUi.selectedHwnd)}/cancel`, { method: 'POST' });
    if (res.state) {
      ideUi.detail = { ...res.state, hwnd: ideUi.selectedHwnd };
      renderIdeDetail();
    }
    setIdeBanner(res.cancelled ? 'Cancelled Agent turn.' : 'Agent was not running.', 'ok');
  } catch (e) {
    setIdeBanner(e.message, 'error');
  } finally {
    setIdeControlsDisabled(false);
  }
}

async function closeIdeInstance(hwnd, label = '') {
  const targetHwnd = Number(hwnd || ideUi.selectedHwnd);
  if (!targetHwnd) return;
  const inst = ideUi.instances.find((x) => Number(x.hwnd) === targetHwnd);
  const name = label || inst?.workspaceName || inst?.title || `IDE #${targetHwnd}`;
  if (!confirm(`Close Antigravity IDE window "${name}"?\n\nOther open IDE windows will stay open.`)) return;

  setIdeControlsDisabled(true);
  setIdeBanner(`Closing Antigravity IDE "${name}"…`);
  try {
    const res = await api(`/ide/instances/${encodeURIComponent(targetHwnd)}/close`, { method: 'POST' });
    if (Array.isArray(res.instances)) {
      ideUi.instances = res.instances;
    } else if (res.closed) {
      ideUi.instances = ideUi.instances.filter((x) => Number(x.hwnd) !== targetHwnd);
    }

    const stillExists = ideUi.instances.some((x) => Number(x.hwnd) === Number(ideUi.selectedHwnd));
    if (!stillExists) {
      ideUi.selectedHwnd = ideUi.instances[0]?.hwnd ?? null;
      ideUi.detail = null;
      ideUi.conversations = [];
    }
    if (!ideUi.instances.length) {
      $('#ide-open-panel')?.classList.remove('hidden');
    }

    renderIdeInstances();
    renderIdeDetail();
    if (ideUi.selectedHwnd) {
      await loadIdeDetail(ideUi.selectedHwnd, { silent: true });
      await loadIdeConversations(false);
    }

    if (res.closed) {
      setIdeBanner(`Closed Antigravity IDE: ${name}`, 'ok');
    } else {
      setIdeBanner(`Close request sent to "${name}" — check the IDE window in case it is prompting to save unsaved files.`);
    }
  } catch (e) {
    setIdeBanner(e.message, 'error');
  } finally {
    setIdeControlsDisabled(false);
  }
}

function toggleDialogMaximize(dlg, btn) {
  if (!dlg) return;
  const maxed = dlg.classList.toggle('is-maximized');
  if (btn) {
    btn.textContent = maxed ? '❐' : '⛶';
    btn.title = maxed ? 'Restore size' : 'Maximize';
    btn.setAttribute('aria-label', maxed ? 'Restore size' : 'Maximize');
    btn.setAttribute('aria-pressed', maxed ? 'true' : 'false');
  }
}

function initIdeControlEvents() {
  const dlg = $('#dlg-ide-control');
  if (!dlg) return;

  const maxBtn = $('#btn-ide-maximize');
  const syncIdeTermMaxBtn = () => {
    const btn = $('#btn-ide-term-maximize');
    const maxed = !!dlg.classList.contains('is-term-maximized');
    if (btn) {
      btn.textContent = maxed ? '❐' : '⛶';
      btn.title = maxed ? 'Restore terminal size' : 'Maximize terminal';
      btn.setAttribute('aria-label', maxed ? 'Restore terminal size' : 'Maximize terminal');
      btn.setAttribute('aria-pressed', maxed ? 'true' : 'false');
    }
  };
  maxBtn?.addEventListener('click', () => {
    if (dlg.classList.contains('is-term-maximized')) {
      dlg.classList.remove('is-term-maximized');
      syncIdeTermMaxBtn();
    }
    toggleDialogMaximize(dlg, maxBtn);
  });
  dlg.querySelector('.ide-head')?.addEventListener('dblclick', (e) => {
    if (e.target.closest('button, input, a')) return;
    if (dlg.classList.contains('is-term-maximized')) {
      dlg.classList.remove('is-term-maximized');
      syncIdeTermMaxBtn();
    }
    toggleDialogMaximize(dlg, maxBtn);
  });

  $('#btn-ide-close')?.addEventListener('click', () => closeIdeControlModal());
  $('#btn-ide-mob-back')?.addEventListener('click', () => {
    dlg.classList.add('is-mob-list');
  });
  dlg.addEventListener('close', () => stopIdeAutoSync());
  dlg.addEventListener('click', (e) => {
    if (e.target === dlg) closeIdeControlModal();
  });

  $('#btn-ide-refresh')?.addEventListener('click', () => loadIdeInstances({ refresh: true }));
  $('#btn-ide-toggle-open')?.addEventListener('click', () => {
    const panel = $('#ide-open-panel');
    if (!panel) return;
    panel.classList.toggle('hidden');
    if (!panel.classList.contains('hidden')) $('#ide-open-path')?.focus();
  });

  $('#btn-ide-open-submit')?.addEventListener('click', () => openIdeFromForm());
  $('#ide-open-path')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      openIdeFromForm();
    }
  });

  $('#btn-ide-browse')?.addEventListener('click', () => {
    const cur = ($('#ide-open-path')?.value || '').trim();
    browseIdePath(cur || '');
  });
  $('#btn-ide-browse-up')?.addEventListener('click', () => browseIdePath(ideUi.browserParent || ''));
  $('#btn-ide-browse-home')?.addEventListener('click', () => browseIdePath(ideUi.browserHome || ''));
  $('#btn-ide-browse-close')?.addEventListener('click', () => $('#ide-browser')?.classList.add('hidden'));
  $('#btn-ide-browse-select-dir')?.addEventListener('click', () => {
    if (!ideUi.browserPath) return;
    const inp = $('#ide-open-path');
    if (inp) inp.value = ideUi.browserPath;
    $('#ide-browser')?.classList.add('hidden');
    setIdeBanner(`Selected folder: ${ideUi.browserPath}`);
  });

  $('#btn-ide-focus')?.addEventListener('click', () => focusIdeFromModal());
  $('#btn-ide-refresh-state')?.addEventListener('click', () => loadIdeDetail(ideUi.selectedHwnd, { silent: false }));
  $('#btn-ide-cancel')?.addEventListener('click', () => cancelIdeTurnFromModal());
  $('#btn-ide-close-window')?.addEventListener('click', () => closeIdeInstance(ideUi.selectedHwnd));
  $('#ide-sel-files')?.addEventListener('click', () => openIdeFilesDialog());

  const filesDlg = $('#dlg-ide-files');
  const filesMaxBtn = $('#btn-ide-files-maximize');
  filesMaxBtn?.addEventListener('click', () => toggleDialogMaximize(filesDlg, filesMaxBtn));
  filesDlg?.querySelector('.ide-head')?.addEventListener('dblclick', (e) => {
    if (e.target.closest('button, input, a')) return;
    toggleDialogMaximize(filesDlg, filesMaxBtn);
  });
  $('#btn-ide-files-close')?.addEventListener('click', () => { if (filesDlg?.open) filesDlg.close(); });
  filesDlg?.addEventListener('click', (e) => { if (e.target === filesDlg) filesDlg.close(); });
  $('#btn-ide-files-refresh')?.addEventListener('click', () => refreshIdeChangedFiles({ expand: true }));
  $('#ide-files-filter')?.addEventListener('input', () => renderIdeChangedFilesList());
  $('#btn-ide-files-diff-close')?.addEventListener('click', () => {
    ideUi.selectedDiffPath = '';
    $('#ide-files-diff-wrap')?.classList.add('hidden');
    renderIdeChangedFilesList();
  });

  // Agent / History / Terminal tab switcher & actions
  $('#ide-tab-agent')?.addEventListener('click', () => setIdeActiveTab('agent'));
  $('#ide-tab-history')?.addEventListener('click', () => setIdeActiveTab('history'));
  $('#ide-tab-terminal')?.addEventListener('click', () => setIdeActiveTab('terminal'));
  $('#btn-ide-hist-search')?.addEventListener('click', () => loadIdeChatHistory({ resetMore: true }));
  $('#btn-ide-hist-refresh')?.addEventListener('click', () => loadIdeChatHistory({ resetMore: false }));
  $('#btn-ide-hist-more')?.addEventListener('click', () => loadIdeChatHistory({ loadMore: true }));
  $('#ide-hist-search')?.addEventListener('input', () => renderIdeHistorySection());
  $('#ide-hist-search')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      loadIdeChatHistory({ resetMore: true });
    }
  });
  $('#ide-hist-scope-ws')?.addEventListener('change', () => renderIdeHistorySection());
  $('#ide-term-folder')?.addEventListener('change', (e) => {
    const t = getIdeTerminalState(ideUi.selectedHwnd);
    if (t) {
      t.cwd = e.currentTarget.value || '';
      updateIdeTerminalPrompt();
    }
  });
  $('#btn-ide-term-cd')?.addEventListener('click', () => changeIdeTermFolderFromUi());
  $('#btn-ide-term-new')?.addEventListener('click', () => openNewIdeTermFromUi());
  $('#btn-ide-term-ctrlc')?.addEventListener('click', () => interruptIdeTermFromUi());
  $('#btn-ide-term-clear')?.addEventListener('click', () => {
    const t = getIdeTerminalState(ideUi.selectedHwnd);
    if (t) {
      t.entries = [];
      renderIdeTerminalOutput();
      toast('Terminal cleared');
    }
  });
  $('#btn-ide-term-maximize')?.addEventListener('click', () => {
    dlg.classList.toggle('is-term-maximized');
    syncIdeTermMaxBtn();
  });
  $('#btn-ide-term-run')?.addEventListener('click', () => runIdeTermCommandFromUi());
  $('#ide-term-input')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      runIdeTermCommandFromUi();
      return;
    }
    const t = getIdeTerminalState(ideUi.selectedHwnd);
    if (!t || !t.history.length) return;
    if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (t.histIdx < 0) t.histIdx = t.history.length - 1;
      else if (t.histIdx > 0) t.histIdx--;
      e.currentTarget.value = t.history[t.histIdx] || '';
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (t.histIdx >= 0 && t.histIdx < t.history.length - 1) {
        t.histIdx++;
        e.currentTarget.value = t.history[t.histIdx] || '';
      } else {
        t.histIdx = -1;
        e.currentTarget.value = '';
      }
    }
  });
  $('#btn-ide-term-browse')?.addEventListener('click', () => {
    const t = getIdeTerminalState(ideUi.selectedHwnd);
    browseIdeTermFolder(t?.cwd || '');
  });
  $('#btn-ide-term-browse-up')?.addEventListener('click', () => browseIdeTermFolder(ideUi.termBrowserParent || ''));
  $('#btn-ide-term-browse-close')?.addEventListener('click', () => $('#ide-term-browser')?.classList.add('hidden'));
  $('#btn-ide-term-browse-use')?.addEventListener('click', async () => {
    if (!ideUi.termBrowserPath) return;
    const t = getIdeTerminalState(ideUi.selectedHwnd);
    if (t) t.cwd = ideUi.termBrowserPath;
    $('#ide-term-browser')?.classList.add('hidden');
    const inst = ideUi.instances.find((x) => Number(x.hwnd) === Number(ideUi.selectedHwnd));
    renderIdeTerminalSection(inst);
    await changeIdeTermFolderFromUi();
  });

  $('#btn-ide-load-convs')?.addEventListener('click', () => {
    const drawer = $('#ide-conv-drawer');
    if (!drawer) return;
    const willOpen = drawer.classList.contains('hidden');
    drawer.classList.toggle('hidden', !willOpen);
    if (willOpen) loadIdeConversations(false);
  });
  $('#btn-ide-expand-convs')?.addEventListener('click', () => loadIdeConversations(true));
  $('#ide-conv-search')?.addEventListener('input', () => renderIdeConversationsList());
  $('#ide-conv-search')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      const q = ($('#ide-conv-search')?.value || '').trim();
      if (q) switchIdeConversation({ title: q });
    }
  });
  $('#btn-ide-switch-by-title')?.addEventListener('click', () => {
    const q = ($('#ide-conv-search')?.value || '').trim();
    if (q) switchIdeConversation({ title: q });
    else setIdeBanner('Type a conversation title to switch to.', 'error');
  });

  $('#btn-ide-new-conv')?.addEventListener('click', () => createNewIdeConversation({ initialMessage: '' }));
  $('#btn-ide-send')?.addEventListener('click', () => sendIdeMessageFromComposer({ newConversation: false }));
  $('#btn-ide-new-and-send')?.addEventListener('click', () => sendIdeMessageFromComposer({ newConversation: true }));
  $('#ide-msg-input')?.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
      e.preventDefault();
      sendIdeMessageFromComposer({ newConversation: false });
    }
  });
}


function renderIdeChangedFilesList() {
  const list = $('#ide-files-list');
  const countEl = $('#ide-files-count');
  const totalsEl = $('#ide-files-totals');
  if (!list) return;

  const all = Array.isArray(ideUi.changedFiles) ? ideUi.changedFiles : [];
  const totalAdd = all.reduce((s, f) => s + (Number(f.added) || 0), 0);
  const totalDel = all.reduce((s, f) => s + (Number(f.removed) || 0), 0);
  if (countEl) countEl.textContent = `${all.length} file${all.length === 1 ? '' : 's'}`;
  if (totalsEl) {
    totalsEl.innerHTML = all.length
      ? `<span class="ide-stat-add">+${totalAdd}</span> <span class="ide-stat-del">-${totalDel}</span>`
      : '';
  }

  const q = ($('#ide-files-filter')?.value || '').trim().toLowerCase();
  const filtered = q
    ? all.filter((f) => String(f.name || '').toLowerCase().includes(q) || String(f.path || '').toLowerCase().includes(q))
    : all;

  list.innerHTML = '';
  if (!filtered.length) {
    list.append(
      el(
        'div',
        { class: 'muted', style: 'padding: 14px; font-size: 12.5px;' },
        all.length
          ? `No changed files match "${q}".`
          : 'No file entries are currently expanded in the IDE Agent panel. Click "↻ Refresh" to expand and read them.'
      )
    );
    return;
  }

  for (const f of filtered) {
    const active = ideUi.selectedDiffPath && f.path && ideUi.selectedDiffPath === f.path;
    const row = el(
      'div',
      {
        class: `ide-file-row${active ? ' active' : ''}`,
        onclick: () => {
          if (f.path) loadIdeFileDiff(f);
        }
      },
      el(
        'div',
        { class: 'ide-file-main' },
        el('div', { class: 'ide-file-name', title: f.path || f.name }, `📄 ${f.name}`),
        f.path ? el('div', { class: 'ide-file-path', title: f.path }, f.path) : null
      ),
      el(
        'div',
        { class: 'ide-file-right' },
        el('span', { class: 'ide-stat-add' }, `+${Number(f.added) || 0}`),
        el('span', { class: 'ide-stat-del' }, `-${Number(f.removed) || 0}`),
        f.path
          ? el(
              'button',
              {
                type: 'button',
                class: 'btn sm',
                title: 'View git diff for this file',
                onclick: (e) => {
                  e.stopPropagation();
                  loadIdeFileDiff(f);
                }
              },
              'Diff'
            )
          : null
      )
    );
    list.append(row);
  }
}

async function loadIdeFileDiff(fileItem) {
  const wrap = $('#ide-files-diff-wrap');
  const titleEl = $('#ide-files-diff-title');
  const codeEl = $('#ide-files-diff-code');
  if (!wrap || !codeEl || !fileItem?.path) return;
  ideUi.selectedDiffPath = fileItem.path;
  renderIdeChangedFilesList();
  wrap.classList.remove('hidden');
  if (titleEl) titleEl.textContent = `${fileItem.name} — ${fileItem.path}`;
  codeEl.textContent = 'Loading diff…';
  try {
    const res = await api(`/ide/file-diff?path=${encodeURIComponent(fileItem.path)}`);
    codeEl.innerHTML = '';
    const text = (res.diff || '').trim();
    if (!text) {
      codeEl.textContent = res.exists
        ? 'No unstaged/staged git diff found for this file.'
        : 'File does not exist on disk.';
      return;
    }
    const frag = document.createDocumentFragment();
    for (const line of text.split(/\r?\n/)) {
      let cls = 'ide-diff-ctx';
      if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('diff ') || line.startsWith('index ')) cls = 'ide-diff-meta';
      else if (line.startsWith('@@')) cls = 'ide-diff-hunk';
      else if (line.startsWith('+')) cls = 'ide-diff-add';
      else if (line.startsWith('-')) cls = 'ide-diff-del';
      const div = document.createElement('div');
      div.className = cls;
      div.textContent = line;
      frag.append(div);
    }
    codeEl.append(frag);
  } catch (e) {
    codeEl.textContent = e.message || 'Could not load diff.';
  }
}

async function refreshIdeChangedFiles({ expand = false } = {}) {
  if (!ideUi.selectedHwnd) return;
  const list = $('#ide-files-list');
  const btn = $('#btn-ide-files-refresh');
  if (btn) btn.disabled = true;
  if (list && !ideUi.changedFiles.length) {
    list.innerHTML = '<div class="muted" style="padding:14px;font-size:12.5px;">Loading changed files…</div>';
  }
  try {
    const res = await api(`/ide/instances/${encodeURIComponent(ideUi.selectedHwnd)}/changes${expand ? '?expand=1' : ''}`);
    ideUi.changedFiles = Array.isArray(res.files) ? res.files : [];
    if (ideUi.detail && Number(ideUi.detail.hwnd) === Number(ideUi.selectedHwnd)) {
      ideUi.detail.changedFiles = ideUi.changedFiles;
      if (res.filesChanged !== undefined) ideUi.detail.filesChanged = res.filesChanged;
    }
    renderIdeChangedFilesList();
  } catch (e) {
    if (list) list.innerHTML = `<div class="muted" style="padding:14px;font-size:12.5px;">${escapeHtml(e.message)}</div>`;
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function openIdeFilesDialog() {
  if (!ideUi.selectedHwnd) return;
  const dlg = $('#dlg-ide-files');
  if (!dlg) return;
  const inst = ideUi.instances.find((x) => Number(x.hwnd) === Number(ideUi.selectedHwnd));
  const d = ideUi.detail && Number(ideUi.detail.hwnd) === Number(ideUi.selectedHwnd) ? ideUi.detail : inst;

  const ctx = $('#ide-files-context');
  if (ctx) {
    const ws = inst?.workspaceName || inst?.title || '';
    const conv = d?.activeConversation || '';
    ctx.textContent = conv ? `${ws} · ${conv}` : ws;
  }
  const flt = $('#ide-files-filter');
  if (flt) flt.value = '';
  ideUi.selectedDiffPath = '';
  $('#ide-files-diff-wrap')?.classList.add('hidden');

  ideUi.changedFiles = Array.isArray(d?.changedFiles) ? d.changedFiles : [];
  renderIdeChangedFilesList();
  if (!dlg.open) dlg.showModal();

  // Always fetch fresh list (and auto-expand only if none were already visible)
  await refreshIdeChangedFiles({ expand: ideUi.changedFiles.length === 0 });
}


/* ── Antigravity IDE Integrated Terminal UI ── */
function getIdeTerminalState(hwnd) {
  if (!hwnd) return null;
  const key = String(hwnd);
  if (!ideUi.terminals[key]) {
    const inst = ideUi.instances.find((x) => Number(x.hwnd) === Number(hwnd));
    ideUi.terminals[key] = {
      cwd: inst?.folders?.[0] || '',
      entries: [],
      history: [],
      histIdx: -1
    };
  }
  return ideUi.terminals[key];
}

function setIdeActiveTab(tab) {
  ideUi.activeTab = tab === 'terminal' ? 'terminal' : tab === 'history' ? 'history' : 'agent';
  const isAgent = ideUi.activeTab === 'agent';
  const isHist = ideUi.activeTab === 'history';
  const isTerm = ideUi.activeTab === 'terminal';
  if (!isTerm) {
    const dlg = $('#dlg-ide-control');
    if (dlg?.classList.contains('is-term-maximized')) {
      dlg.classList.remove('is-term-maximized');
      const termMaxBtn = $('#btn-ide-term-maximize');
      if (termMaxBtn) {
        termMaxBtn.textContent = '⛶';
        termMaxBtn.title = 'Maximize terminal';
        termMaxBtn.setAttribute('aria-label', 'Maximize terminal');
        termMaxBtn.setAttribute('aria-pressed', 'false');
      }
    }
  }
  $('#ide-tab-agent')?.classList.toggle('active', isAgent);
  $('#ide-tab-agent')?.setAttribute('aria-selected', String(isAgent));
  $('#ide-tab-history')?.classList.toggle('active', isHist);
  $('#ide-tab-history')?.setAttribute('aria-selected', String(isHist));
  $('#ide-tab-terminal')?.classList.toggle('active', isTerm);
  $('#ide-tab-terminal')?.setAttribute('aria-selected', String(isTerm));
  $('#ide-pane-agent')?.classList.toggle('hidden', !isAgent);
  $('#ide-pane-history')?.classList.toggle('hidden', !isHist);
  $('#ide-pane-terminal')?.classList.toggle('hidden', !isTerm);
  if (isHist) {
    renderIdeHistorySection();
    const h = getIdeHistoryState(ideUi.selectedHwnd);
    if (h && !h.loaded && !h.loading && ideUi.selectedHwnd) {
      loadIdeChatHistory({ resetMore: true });
    }
  } else if (isTerm) {
    const inst = ideUi.instances.find((x) => Number(x.hwnd) === Number(ideUi.selectedHwnd));
    renderIdeTerminalSection(inst);
    $('#ide-term-input')?.focus();
  }
}

/* ── Antigravity IDE Chat History UI ── */
function getIdeHistoryState(hwnd) {
  if (!hwnd) return null;
  const key = String(hwnd);
  if (!ideUi.histories[key]) {
    ideUi.histories[key] = {
      items: [],
      query: '',
      moreSteps: 0,
      hasMore: false,
      moreLabel: '',
      loaded: false,
      loading: false,
      error: ''
    };
  }
  return ideUi.histories[key];
}

function renderIdeHistorySection() {
  const list = $('#ide-hist-list');
  const countEl = $('#ide-hist-count');
  const footer = $('#ide-hist-footer');
  const moreBtn = $('#btn-ide-hist-more');
  const scopeLbl = $('#ide-hist-scope-lbl');
  if (!list) return;

  const inst = ideUi.instances.find((x) => Number(x.hwnd) === Number(ideUi.selectedHwnd));
  const wsName = String(inst?.workspaceName || '').trim();
  if (scopeLbl) {
    scopeLbl.textContent = wsName ? `This workspace (${wsName})` : 'This workspace only';
  }

  const h = getIdeHistoryState(ideUi.selectedHwnd);
  if (!h) {
    list.innerHTML = '';
    if (countEl) countEl.textContent = '';
    footer?.classList.add('hidden');
    return;
  }

  if (h.loading && !h.items.length) {
    list.innerHTML = '<div class="muted" style="padding:16px;font-size:12.5px;">Loading old conversations from Antigravity IDE…</div>';
    if (countEl) countEl.textContent = 'Loading…';
    footer?.classList.add('hidden');
    return;
  }

  if (h.error && !h.items.length) {
    list.innerHTML = '';
    list.append(el('div', { class: 'ide-hist-empty is-err' }, h.error));
    if (countEl) countEl.textContent = '';
    footer?.classList.add('hidden');
    return;
  }

  const q = ($('#ide-hist-search')?.value || '').trim().toLowerCase();
  const wsOnly = !!$('#ide-hist-scope-ws')?.checked && !!wsName;
  const wsLower = wsName.toLowerCase();

  const activeTitle = (
    (ideUi.detail && Number(ideUi.detail.hwnd) === Number(ideUi.selectedHwnd) ? ideUi.detail.activeConversation : inst?.activeConversation) || ''
  ).toLowerCase();

  const filtered = (h.items || []).filter((c) => {
    if (wsOnly) {
      const proj = String(c.project || '').toLowerCase();
      if (!proj || (!proj.includes(wsLower) && !wsLower.includes(proj))) return false;
    }
    if (q) {
      const hay = `${c.title || ''} ${c.project || ''}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  if (countEl) {
    countEl.textContent = h.loaded
      ? `${filtered.length}${filtered.length !== h.items.length ? ` of ${h.items.length}` : ''} shown`
      : '';
  }

  list.innerHTML = '';
  if (!h.loaded) {
    list.append(
      el(
        'div',
        { class: 'ide-hist-empty' },
        'Click "↻ Load" to fetch old conversations from Antigravity IDE\'s Search Conversations history. Briefly focuses the IDE window while reading.'
      )
    );
    footer?.classList.add('hidden');
    return;
  }

  if (!filtered.length) {
    list.append(
      el(
        'div',
        { class: 'ide-hist-empty' },
        q
          ? `No loaded conversation matches "${q}". Press Enter or click "Search" to search older chats inside Antigravity IDE.`
          : wsOnly
            ? `No loaded conversations found for workspace "${wsName}". Uncheck the workspace filter or click "Show more…".`
            : 'No conversations found.'
      )
    );
  } else {
    for (const c of filtered) {
      const isAct = activeTitle
        ? String(c.title || '').toLowerCase() === activeTitle
        : !!c.active;
      list.append(
        el(
          'button',
          {
            type: 'button',
            class: `ide-hist-row${isAct ? ' active' : ''}`,
            title: `${c.title}${c.project ? ` · ${c.project}` : ''}${c.time ? ` · ${c.time}` : ''}`,
            onclick: async () => {
              await switchIdeConversation({ title: c.title, index: c.index });
              setIdeActiveTab('agent');
            }
          },
          el(
            'div',
            { class: 'ide-hist-row-main' },
            el('div', { class: 'ide-hist-row-title' }, `💬 ${c.title}`),
            c.project ? el('span', { class: 'ide-hist-proj' }, c.project) : null
          ),
          el(
            'div',
            { class: 'ide-hist-row-right' },
            c.time ? el('span', { class: 'ide-hist-time' }, c.time) : null,
            isAct ? el('span', { class: 'ide-meta-tag' }, 'Active') : null
          )
        )
      );
    }
  }

  if (footer && moreBtn) {
    footer.classList.toggle('hidden', !h.hasMore);
    moreBtn.textContent = h.moreLabel || 'Show more…';
  }
}

async function loadIdeChatHistory({ resetMore = false, loadMore = false } = {}) {
  const hwnd = ideUi.selectedHwnd;
  if (!hwnd) return;
  const h = getIdeHistoryState(hwnd);
  if (!h) return;

  const query = ($('#ide-hist-search')?.value || '').trim();
  if (resetMore) h.moreSteps = 0;
  if (loadMore) h.moreSteps = Math.min((h.moreSteps || 0) + 1, 4);
  h.query = query;
  h.loading = true;
  h.error = '';
  renderIdeHistorySection();

  setIdeControlsDisabled(true);
  setIdeBanner(query ? `Searching Antigravity IDE chat history for "${query}"…` : 'Loading Antigravity IDE chat history…');
  try {
    const qs = new URLSearchParams();
    if (query) qs.set('q', query);
    if (h.moreSteps > 0) qs.set('more', String(h.moreSteps));
    const res = await api(`/ide/instances/${encodeURIComponent(hwnd)}/history${qs.toString() ? `?${qs.toString()}` : ''}`);
    h.items = Array.isArray(res.conversations) ? res.conversations : [];
    h.hasMore = !!res.hasMore;
    h.moreLabel = res.moreLabel || '';
    h.loaded = true;
    h.loading = false;
    // Also mirror into the Agent drawer conversation list for quick switching
    ideUi.conversations = h.items.map((c) => ({ index: c.index, title: c.title, active: c.active }));
    renderIdeConversationsList();
    renderIdeHistorySection();
    setIdeBanner(`Loaded ${h.items.length} conversation${h.items.length === 1 ? '' : 's'} from history.`, 'ok');
  } catch (e) {
    h.loading = false;
    h.error = e.message || 'Could not load chat history.';
    renderIdeHistorySection();
    setIdeBanner(h.error, 'error');
  } finally {
    setIdeControlsDisabled(false);
  }
}

function updateIdeTerminalPrompt() {
  const t = getIdeTerminalState(ideUi.selectedHwnd);
  const cwd = (t?.cwd || '').trim();
  const base = cwd ? cwd.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || cwd : '';
  const text = base ? `PS ${base}>` : 'PS>';
  const title = cwd || 'Active IDE terminal folder';
  for (const sel of ['#ide-term-prompt', '#ide-term-prompt-desk']) {
    const pEl = $(sel);
    if (!pEl) continue;
    pEl.textContent = text;
    pEl.title = title;
  }
}

function renderIdeTerminalSection(inst) {
  const sel = $('#ide-term-folder');
  if (!sel || !inst) return;
  const t = getIdeTerminalState(inst.hwnd);
  const folders = Array.isArray(inst.folders) ? inst.folders.filter(Boolean) : [];
  if (!t.cwd && folders.length) t.cwd = folders[0];

  const options = [];
  const seen = new Set();
  const pushOpt = (p, labelPrefix = '') => {
    const clean = String(p || '').trim();
    if (!clean) return;
    const k = clean.toLowerCase();
    if (seen.has(k)) return;
    seen.add(k);
    const shortName = clean.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || clean;
    options.push({ path: clean, label: `${labelPrefix}${shortName} — ${clean}` });
  };

  for (const f of folders) pushOpt(f, folders.length > 1 ? '📁 ' : '');
  if (t.cwd) pushOpt(t.cwd, '📂 ');

  sel.innerHTML = '';
  if (!options.length) {
    sel.append(el('option', { value: '' }, '(Default IDE terminal folder)'));
  } else {
    for (const opt of options) {
      const o = el('option', { value: opt.path }, opt.label);
      if (t.cwd && opt.path.toLowerCase() === t.cwd.toLowerCase()) o.selected = true;
      sel.append(o);
    }
  }
  updateIdeTerminalPrompt();
  renderIdeTerminalOutput();
}

function renderIdeTerminalOutput() {
  const out = $('#ide-term-output');
  if (!out) return;
  const t = getIdeTerminalState(ideUi.selectedHwnd);
  const entries = t?.entries || [];
  out.innerHTML = '';

  if (!entries.length) {
    out.append(
      el(
        'div',
        { class: 'ide-term-empty' },
        'Commands execute directly inside this Antigravity IDE window\'s Integrated Terminal. Pick a workspace folder above or type a command below.'
      )
    );
    return;
  }

  for (const entry of entries) {
    const statusCls = entry.error
      ? 'is-err'
      : entry.timedOut
        ? 'is-warn'
        : entry.exitCode === 0
          ? 'is-ok'
          : entry.exitCode != null
            ? 'is-err'
            : 'is-info';
    const statusText = entry.error
      ? 'error'
      : entry.running
        ? 'running…'
        : entry.timedOut
          ? 'still running in IDE'
          : entry.exitCode != null
            ? `exit ${entry.exitCode}${entry.durationMs != null ? ` · ${(entry.durationMs / 1000).toFixed(1)}s` : ''}`
            : 'sent to IDE';

    out.append(
      el(
        'div',
        { class: 'ide-term-entry' },
        el(
          'div',
          { class: 'ide-term-entry-head' },
          el('span', { class: 'ide-term-cmd' }, `${entry.cwd ? `[${entry.cwd}] ` : ''}$ ${entry.command}`),
          el('span', { class: `ide-term-badge ${statusCls}` }, statusText)
        ),
        entry.output ? el('pre', { class: 'ide-term-pre' }, entry.output) : null,
        entry.error ? el('div', { class: 'ide-term-err' }, entry.error) : null
      )
    );
  }
  out.scrollTop = out.scrollHeight;
}

async function browseIdeTermFolder(startPath = '') {
  const browser = $('#ide-term-browser');
  const listEl = $('#ide-term-browser-list');
  const pathEl = $('#ide-term-browser-path');
  if (!browser || !listEl) return;
  browser.classList.remove('hidden');
  listEl.innerHTML = '<div class="muted" style="padding:8px;font-size:12px;">Loading…</div>';
  try {
    const qs = startPath ? `?path=${encodeURIComponent(startPath)}` : '';
    const data = await api(`/fs/browse${qs}`);
    ideUi.termBrowserPath = data.path || '';
    ideUi.termBrowserParent = data.parent ?? null;
    if (pathEl) pathEl.textContent = ideUi.termBrowserPath || 'Drives';
    const useBtn = $('#btn-ide-term-browse-use');
    if (useBtn) useBtn.disabled = !ideUi.termBrowserPath;

    listEl.innerHTML = '';
    const dirs = (data.entries || []).filter((e) => e.dir);
    if (!dirs.length) {
      listEl.append(el('div', { class: 'muted', style: 'padding:8px;font-size:12px;' }, 'No subfolders here.'));
      return;
    }
    for (const d of dirs) {
      listEl.append(
        el(
          'button',
          {
            type: 'button',
            class: 'ide-browser-item',
            onclick: () => browseIdeTermFolder(d.path)
          },
          el('span', {}, '📁'),
          el('span', {}, d.name)
        )
      );
    }
  } catch (e) {
    listEl.innerHTML = '';
    listEl.append(el('div', { class: 'muted', style: 'padding:8px;font-size:12px;' }, e.message));
  }
}

async function changeIdeTermFolderFromUi() {
  if (!ideUi.selectedHwnd) return;
  const sel = $('#ide-term-folder');
  const cwd = (sel?.value || '').trim();
  if (!cwd) return setIdeBanner('Select or browse to a folder first.', 'error');
  const t = getIdeTerminalState(ideUi.selectedHwnd);
  const entry = { command: `cd "${cwd}"`, cwd, output: '', running: true };
  t.entries.push(entry);
  renderIdeTerminalOutput();

  setIdeControlsDisabled(true);
  setIdeBanner(`Changing IDE terminal folder to "${cwd}"…`);
  try {
    const res = await api(`/ide/instances/${encodeURIComponent(ideUi.selectedHwnd)}/terminal/cd`, {
      method: 'POST',
      body: { cwd }
    });
    entry.running = false;
    entry.exitCode = res.exitCode;
    entry.durationMs = res.durationMs;
    entry.timedOut = !!res.timedOut;
    entry.output = res.cwd ? `Current directory: ${res.cwd}` : 'Changed directory in IDE terminal.';
    if (res.cwd) t.cwd = res.cwd;
    const inst = ideUi.instances.find((x) => Number(x.hwnd) === Number(ideUi.selectedHwnd));
    renderIdeTerminalSection(inst);
    setIdeBanner(`IDE terminal folder: ${t.cwd || cwd}`, 'ok');
  } catch (e) {
    entry.running = false;
    entry.error = e.message;
    renderIdeTerminalOutput();
    setIdeBanner(e.message, 'error');
  } finally {
    setIdeControlsDisabled(false);
  }
}

async function runIdeTermCommandFromUi() {
  if (!ideUi.selectedHwnd) return;
  const inp = $('#ide-term-input');
  const command = (inp?.value || '').trim();
  if (!command) {
    inp?.focus();
    return;
  }
  const t = getIdeTerminalState(ideUi.selectedHwnd);
  const sel = $('#ide-term-folder');
  const cwd = (sel?.value || t.cwd || '').trim();
  const capture = $('#ide-term-capture')?.checked !== false;

  if (t.history[t.history.length - 1] !== command) {
    t.history.push(command);
    if (t.history.length > 50) t.history.shift();
  }
  t.histIdx = -1;
  if (inp) inp.value = '';

  const entry = { command, cwd, output: '', running: true };
  t.entries.push(entry);
  if (t.entries.length > 200) t.entries.shift();
  renderIdeTerminalOutput();

  setIdeControlsDisabled(true);
  setIdeBanner(`Running in Antigravity IDE terminal: ${command}`);
  try {
    const res = await api(`/ide/instances/${encodeURIComponent(ideUi.selectedHwnd)}/terminal/run`, {
      method: 'POST',
      body: { command, cwd, capture }
    });
    entry.running = false;
    entry.output = res.output || (res.captured ? '(no output)' : 'Sent to Antigravity IDE terminal.');
    entry.exitCode = res.exitCode;
    entry.timedOut = !!res.timedOut;
    entry.durationMs = res.durationMs;
    if (res.cwd) {
      t.cwd = res.cwd;
      entry.cwd = res.cwd;
    }
    const inst = ideUi.instances.find((x) => Number(x.hwnd) === Number(ideUi.selectedHwnd));
    renderIdeTerminalSection(inst);
    setIdeBanner(
      res.timedOut
        ? 'Command is still running in Antigravity IDE terminal (use Ctrl+C to interrupt).'
        : res.captured
          ? `Command finished (exit ${res.exitCode ?? 0}).`
          : 'Sent command to Antigravity IDE terminal.',
      res.exitCode && res.exitCode !== 0 ? 'error' : 'ok'
    );
  } catch (e) {
    entry.running = false;
    entry.error = e.message;
    renderIdeTerminalOutput();
    setIdeBanner(e.message, 'error');
  } finally {
    setIdeControlsDisabled(false);
    $('#ide-term-input')?.focus();
  }
}

async function openNewIdeTermFromUi() {
  if (!ideUi.selectedHwnd) return;
  const t = getIdeTerminalState(ideUi.selectedHwnd);
  const cwd = ($('#ide-term-folder')?.value || t?.cwd || '').trim();
  setIdeControlsDisabled(true);
  setIdeBanner('Opening new Integrated Terminal in Antigravity IDE…');
  try {
    const res = await api(`/ide/instances/${encodeURIComponent(ideUi.selectedHwnd)}/terminal/new`, {
      method: 'POST',
      body: { cwd }
    });
    if (res.cwd && t) t.cwd = res.cwd;
    if (t) {
      t.entries.push({
        command: 'New Integrated Terminal',
        cwd: res.cwd || cwd,
        output: res.cwd ? `Opened new terminal in ${res.cwd}` : 'Opened new terminal in Antigravity IDE.',
        exitCode: 0
      });
    }
    const inst = ideUi.instances.find((x) => Number(x.hwnd) === Number(ideUi.selectedHwnd));
    renderIdeTerminalSection(inst);
    setIdeBanner('Opened new Integrated Terminal in Antigravity IDE.', 'ok');
  } catch (e) {
    setIdeBanner(e.message, 'error');
  } finally {
    setIdeControlsDisabled(false);
  }
}

async function interruptIdeTermFromUi() {
  if (!ideUi.selectedHwnd) return;
  const t = getIdeTerminalState(ideUi.selectedHwnd);
  setIdeControlsDisabled(true);
  setIdeBanner('Sending Ctrl+C to Antigravity IDE terminal…');
  try {
    await api(`/ide/instances/${encodeURIComponent(ideUi.selectedHwnd)}/terminal/interrupt`, { method: 'POST' });
    if (t) {
      t.entries.push({ command: '^C (Interrupt)', cwd: t.cwd, output: 'Sent Ctrl+C to Antigravity IDE terminal.' });
      renderIdeTerminalOutput();
    }
    setIdeBanner('Sent Ctrl+C to Antigravity IDE terminal.', 'ok');
  } catch (e) {
    setIdeBanner(e.message, 'error');
  } finally {
    setIdeControlsDisabled(false);
  }
}
