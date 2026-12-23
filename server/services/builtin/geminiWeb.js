/**
 * Ask Google Gemini (https://gemini.google.com/app) via the shared Google
 * Chrome session (`C:\AI\ChromeProfile`), automatically selecting the top
 * available model (e.g. Pro / Deep Think / Thinking over Fast / Flash).
 *
 * Security & privacy guarantees:
 * - Always uses the shared dedicated Chrome profile (`C:\AI\ChromeProfile`),
 *   never existing personal Chrome user profiles.
 * - Never reads cookies, passwords, tokens, or email addresses.
 * - Validates any attached file paths via `resolvePath()` when running inside
 *   a conversation policy context.
 * - Never kills the Chrome window on completion, error, or cancellation.
 */
import fs from 'node:fs';
import path from 'node:path';
import { PolicyError, resolvePath, hasPolicyContext } from './policy.js';
import {
  resolveYoutubeChromeUserDataDir,
  ensureBrowser,
  listTargets,
  newTab,
  withPage,
  evaluate,
  waitForReady
} from './cdp.js';

const GEMINI_URL = 'https://gemini.google.com/app';
const MAX_FILES = 10;
const DEFAULT_TIMEOUT_SEC = 180;
const MIN_TIMEOUT_SEC = 15;
const MAX_TIMEOUT_SEC = 600;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const str = (v) => (typeof v === 'string' ? v : v == null ? '' : String(v));

function checkAborted(signal) {
  if (signal?.aborted) {
    const err = new Error('Ask Gemini cancelled.');
    err.name = 'AbortError';
    throw err;
  }
}

async function sleepAbortable(ms, signal) {
  if (!signal) return sleep(ms);
  checkAborted(signal);
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(t);
      const err = new Error('Ask Gemini cancelled.');
      err.name = 'AbortError';
      reject(err);
    };
    const t = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function defaultDriver() {
  return {
    geminiUrl: GEMINI_URL,
    ensureChrome: (opts) =>
      ensureBrowser('chrome', {
        keepOpen: true,
        disableSync: false,
        ...opts
      }),
    listTargets: (target) => listTargets(target),
    newTab: (target, url) => newTab(target, url),
    withPage: (target, pageId, fn) => withPage(target, pageId, fn),
    evaluate: (session, expr) => evaluate(session, expr),
    waitForReady: (session, timeoutMs) => waitForReady(session, timeoutMs)
  };
}

/** Validate optional files to attach to a Gemini prompt. */
export function validateGeminiFiles(rawFiles) {
  if (rawFiles === undefined || rawFiles === null || rawFiles === '') return [];
  const list = Array.isArray(rawFiles) ? rawFiles : [rawFiles];
  const cleaned = list.map((x) => str(x).trim()).filter(Boolean);
  if (cleaned.length > MAX_FILES) {
    throw new PolicyError(`At most ${MAX_FILES} files can be attached to a Gemini prompt.`);
  }
  const out = [];
  for (const item of cleaned) {
    const abs = hasPolicyContext()
      ? resolvePath(item, { mustExist: true })
      : path.resolve(item);
    if (!fs.existsSync(abs)) throw new PolicyError(`File does not exist: ${abs}`);
    const st = fs.statSync(abs);
    if (!st.isFile()) throw new PolicyError(`Path is not a file: ${abs}`);
    out.push({ path: abs, name: path.basename(abs), size: st.size });
  }
  return out;
}

const NON_MODEL_ITEM_RE = /^(settings|help|activity|gems|new chat|temporary chat|sign in|sign out|feedback|extensions|manage|about|privacy|terms|upgrade to|get gemini|try gemini)/i;
const UPSELL_OR_LOCKED_RE = /\b(upgrade|subscribe|unlock|unavailable|not available|limit reached|get ultra|get pro|get ai pro|get ai ultra|try advanced)\b/i;

/**
 * Score a Gemini model menu option so the highest-capability available model
 * always wins (Ultra / Deep Think > Pro > Thinking > Fast / Flash, with newer
 * version numbers breaking ties). Returns `-1` for disabled, locked, upgrade,
 * or non-model items.
 */
export function rankGeminiModelOption(option) {
  if (!option || option.disabled || option.locked) return -1;
  const label = str(option.label).replace(/\s+/g, ' ').trim();
  const desc = str(option.description).replace(/\s+/g, ' ').trim();
  const combined = `${label} ${desc}`.trim();
  if (!label) return -1;
  if (NON_MODEL_ITEM_RE.test(label)) return -1;
  if (UPSELL_OR_LOCKED_RE.test(combined)) return -1;

  const lowLabel = label.toLowerCase();
  const lowAll = combined.toLowerCase();

  let tier = 1;
  if (/\bdeep\s*think\b|\bultra\b/.test(lowLabel)) {
    tier = 5;
  } else if (/\bpro\b|\badvanced\b/.test(lowLabel) && !/\bflash\b/.test(lowLabel)) {
    tier = 4;
  } else if (/\bthinking\b|\breasoning\b|\bthink\b/.test(lowLabel)) {
    tier = 3;
  } else if (/\bflash\b|\bfast\b/.test(lowLabel)) {
    tier = 2;
  } else if (/\bdeep\s*think\b/.test(lowAll)) {
    tier = 5;
  } else if (/\bpro\b|\bcomplex\s+(math|code|tasks|reasoning)\b/.test(lowAll) && !/\bflash\b|\bfast\b/.test(lowLabel)) {
    tier = 4;
  } else if (/\bthinking\b|\breasoning\b/.test(lowAll)) {
    tier = 3;
  } else if (/\bflash\b|\bfast\b|\beveryday\b/.test(lowAll)) {
    tier = 2;
  }

  // Extract highest version number (e.g., 3.5 > 3.0 > 3 > 2.5 > 2.0).
  let version = 0;
  const verMatches = combined.matchAll(/\b(\d+(?:\.\d+)?)\b/g);
  for (const m of verMatches) {
    const n = parseFloat(m[1]);
    if (Number.isFinite(n) && n >= 1 && n < 20 && n > version) version = n;
  }

  // Slight bonus for experimental / latest Pro variants when same tier & version.
  const expBonus = /\b(exp|experimental|preview)\b/.test(lowAll) ? 0.05 : 0;
  return tier * 1000 + version * 10 + expBonus;
}

/**
 * Pick the best Gemini model option from discovered menu entries.
 * When `preferredModel` is omitted or `"top"` / `"best"`, returns the highest
 * ranked enabled option. Otherwise matches `preferredModel` first, falling back
 * to the top option if not found.
 */
export function pickTopGeminiModel(options = [], preferredModel = 'top') {
  const valid = (Array.isArray(options) ? options : [])
    .map((opt, idx) => ({ ...opt, _idx: opt.index ?? idx, score: rankGeminiModelOption(opt) }))
    .filter((o) => o.score >= 0);
  if (!valid.length) return null;

  const pref = str(preferredModel).trim().toLowerCase();
  if (pref && pref !== 'top' && pref !== 'best' && pref !== 'auto') {
    const exact = valid.find((o) => str(o.label).trim().toLowerCase() === pref);
    if (exact) return exact;
    const sub = valid.find((o) => `${o.label} ${o.description || ''}`.toLowerCase().includes(pref));
    if (sub) return sub;
  }

  valid.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return b._idx - a._idx;
  });
  return valid[0];
}

/* ─────────────────── Shadow-DOM helpers run inside Gemini web app ─────────────────── */

const SHADOW_HELPERS_JS = `
  const _allEls = (root = document, out = [], seen = new Set()) => {
    if (!root || seen.has(root)) return out;
    seen.add(root);
    if (root.shadowRoot) _allEls(root.shadowRoot, out, seen);
    const nodes = root.querySelectorAll ? root.querySelectorAll('*') : [];
    for (const el of nodes) {
      out.push(el);
      if (el.shadowRoot) _allEls(el.shadowRoot, out, seen);
    }
    return out;
  };
  const _norm = (v) => String(v || '').replace(/\\s+/g, ' ').trim();
  const _isVisible = (el) => {
    if (!el) return false;
    const st = getComputedStyle(el);
    if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  const _queryShadow = (selectors, root = document) => {
    const els = _allEls(root);
    for (const sel of selectors) {
      for (const el of els) {
        if (!_isVisible(el)) continue;
        try { if (el.matches && el.matches(sel)) return el; } catch {}
      }
    }
    return null;
  };
  const _findEditor = () => _queryShadow([
    'rich-textarea .ql-editor[contenteditable="true"]',
    'div.ql-editor[contenteditable="true"]',
    '[contenteditable="true"][role="textbox"]',
    '[contenteditable="true"][aria-label*="prompt" i]',
    '[contenteditable="true"][aria-label*="Gemini" i]',
    'textarea[aria-label*="prompt" i]',
    'textarea[placeholder*="Gemini" i]',
    'textarea'
  ]);
  const _findModelSwitcher = () => {
    const direct = _queryShadow([
      '[data-test-id="bard-mode-menu-button"]',
      'bard-mode-switcher button',
      'button.input-area-switch',
      'button[aria-label*="Select model" i]',
      'button[aria-label*="Switch model" i]',
      'button[aria-label*="model" i][aria-haspopup]',
      'button[aria-label*="mode" i][aria-haspopup]'
    ]);
    if (direct) return direct;
    const els = _allEls(document);
    const modelRe = /\\b(fast|flash|thinking|pro|ultra|deep\\s*think|gemini\\s*\\d|2\\.5|3\\.0|\\b3\\b)/i;
    for (const el of els) {
      if (!_isVisible(el)) continue;
      if (!el.matches?.('button, [role="button"]')) continue;
      const hasPopup = el.getAttribute('aria-haspopup');
      const txt = _norm(el.innerText || el.textContent || el.getAttribute('aria-label') || '');
      if (txt && txt.length <= 48 && modelRe.test(txt) && (hasPopup || el.closest?.('bard-mode-switcher, .input-area-container, header, .logo-pill-btn'))) {
        return el;
      }
    }
    return null;
  };
`;

async function waitForPageState(drv, session, expr, { timeoutMs = 20000, intervalMs = 400, signal } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    checkAborted(signal);
    const val = await drv.evaluate(session, expr).catch(() => null);
    if (val) return val;
    await sleepAbortable(intervalMs, signal);
  }
  return null;
}

async function selectGeminiModel(drv, session, preferredModel, signal) {
  // Read current switcher button and open its menu.
  const opened = await drv.evaluate(
    session,
    `(() => {
      ${SHADOW_HELPERS_JS}
      const btn = _findModelSwitcher();
      if (!btn) return { found: false, currentLabel: '' };
      const currentLabel = _norm(btn.innerText || btn.textContent || btn.getAttribute('aria-label') || '');
      btn.click();
      return { found: true, currentLabel };
    })()`
  ).catch(() => ({ found: false, currentLabel: '' }));

  if (!opened?.found) {
    return { selectedModel: opened?.currentLabel || 'default (model selector not found)', switched: false, available: [] };
  }

  // Wait for dropdown menu options to render.
  const options = await waitForPageState(
    drv,
    session,
    `(() => {
      ${SHADOW_HELPERS_JS}
      const containers = _allEls(document).filter((el) =>
        _isVisible(el) && el.matches?.('.cdk-overlay-pane, .mat-mdc-menu-panel, [role="menu"], [role="listbox"], bard-mode-switcher .menu-content')
      );
      const roots = containers.length ? containers : [document];
      const items = [];
      const seen = new Set();
      for (const root of roots) {
        const candidates = _allEls(root).filter((el) =>
          _isVisible(el) && el.matches?.('[role="menuitem"], [role="menuitemradio"], [role="option"], button.mat-mdc-menu-item, .bard-mode-list-button')
        );
        for (const el of candidates) {
          if (seen.has(el)) continue;
          seen.add(el);
          const rawLines = String(el.innerText || el.textContent || '').split(/\\r?\\n/).map((s) => s.trim()).filter(Boolean);
          const label = rawLines[0] || _norm(el.getAttribute('aria-label') || '');
          const description = rawLines.slice(1).join(' ');
          if (!label) continue;
          const disabled = !!(el.disabled || el.getAttribute('aria-disabled') === 'true' || el.classList?.contains('mat-mdc-menu-item-disabled'));
          const selected = el.getAttribute('aria-checked') === 'true' || el.getAttribute('aria-selected') === 'true' || el.classList?.contains('selected');
          const locked = !!(el.querySelector?.('[data-mat-icon-name="lock"], .upgrade-badge') || /\\b(upgrade|subscribe|unlock)\\b/i.test(rawLines.join(' ')));
          items.push({ index: items.length, label, description, disabled, locked, selected });
        }
      }
      return items.length ? items : null;
    })()`,
    { timeoutMs: 4000, intervalMs: 200, signal }
  );

  if (!Array.isArray(options) || !options.length) {
    // Dismiss any empty popup with Escape.
    await session.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }).catch(() => {});
    await session.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }).catch(() => {});
    return { selectedModel: opened.currentLabel || 'default', switched: false, available: [] };
  }

  const chosen = pickTopGeminiModel(options, preferredModel);
  if (!chosen) {
    await session.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }).catch(() => {});
    await session.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }).catch(() => {});
    return { selectedModel: opened.currentLabel || 'default', switched: false, available: options.map((o) => o.label) };
  }

  // Click the chosen option by index inside the open overlay menu.
  await drv.evaluate(
    session,
    `(() => {
      ${SHADOW_HELPERS_JS}
      const containers = _allEls(document).filter((el) =>
        _isVisible(el) && el.matches?.('.cdk-overlay-pane, .mat-mdc-menu-panel, [role="menu"], [role="listbox"], bard-mode-switcher .menu-content')
      );
      const roots = containers.length ? containers : [document];
      const items = [];
      const seen = new Set();
      for (const root of roots) {
        const candidates = _allEls(root).filter((el) =>
          _isVisible(el) && el.matches?.('[role="menuitem"], [role="menuitemradio"], [role="option"], button.mat-mdc-menu-item, .bard-mode-list-button')
        );
        for (const el of candidates) {
          if (seen.has(el)) continue;
          seen.add(el);
          const rawLines = String(el.innerText || el.textContent || '').split(/\\r?\\n/).map((s) => s.trim()).filter(Boolean);
          const label = rawLines[0] || _norm(el.getAttribute('aria-label') || '');
          if (!label) continue;
          items.push(el);
        }
      }
      const target = items[${Number(chosen._idx)}];
      if (target) {
        target.scrollIntoView?.({ block: 'center' });
        target.click();
        return true;
      }
      return false;
    })()`
  ).catch(() => false);

  await sleepAbortable(350, signal);

  const afterLabel = await drv.evaluate(
    session,
    `(() => {
      ${SHADOW_HELPERS_JS}
      const btn = _findModelSwitcher();
      return btn ? _norm(btn.innerText || btn.textContent || btn.getAttribute('aria-label') || '') : '';
    })()`
  ).catch(() => '');

  return {
    selectedModel: afterLabel || chosen.label || opened.currentLabel || 'default',
    switched: chosen.label !== opened.currentLabel,
    available: options.map((o) => o.label)
  };
}

async function attachFilesToGemini(drv, session, files, signal) {
  if (!files.length) return;
  const findInputExpr = `(() => {
    ${SHADOW_HELPERS_JS}
    return _allEls(document).find((el) => el.tagName === 'INPUT' && el.type === 'file') || null;
  })()`;

  let hasInput = await drv.evaluate(session, `!!(${findInputExpr})`).catch(() => false);
  if (!hasInput) {
    // Click Gemini's "+" / "Add files" / "Upload files" button to reveal the file input.
    await drv.evaluate(
      session,
      `(() => {
        ${SHADOW_HELPERS_JS}
        const btn = _queryShadow([
          'button[aria-label*="Upload file" i]',
          'button[aria-label*="Add file" i]',
          'button[aria-label*="Open upload" i]',
          '[data-test-id="upload-file-button"]',
          'button.upload-card-button'
        ]);
        if (btn) { btn.click(); return true; }
        return false;
      })()`
    ).catch(() => false);
    await sleepAbortable(400, signal);
    hasInput = await drv.evaluate(session, `!!(${findInputExpr})`).catch(() => false);
    if (!hasInput) {
      await drv.evaluate(
        session,
        `(() => {
          ${SHADOW_HELPERS_JS}
          const els = _allEls(document);
          for (const el of els) {
            if (!_isVisible(el)) continue;
            if (!el.matches?.('[role="menuitem"], button, .mat-mdc-menu-item')) continue;
            if (/upload\\s*file/i.test(el.innerText || el.textContent || '')) {
              el.click();
              return true;
            }
          }
          return false;
        })()`
      ).catch(() => false);
      await sleepAbortable(400, signal);
    }
  }

  await session.send('DOM.enable', {}, 10000).catch(() => {});
  const evalRes = await session.send('Runtime.evaluate', {
    expression: findInputExpr,
    returnByValue: false,
    userGesture: true
  }, 15000);
  const objectId = evalRes?.result?.objectId;
  if (!objectId) {
    throw new PolicyError('Could not locate Gemini\'s file upload input to attach files.');
  }
  try {
    await session.send('DOM.setFileInputFiles', { files: files.map((f) => f.path), objectId }, 30000);
  } finally {
    await session.send('Runtime.releaseObject', { objectId }, 5000).catch(() => {});
  }
  await sleepAbortable(1000, signal);
}

/**
 * Send a prompt to Gemini Web in the shared Chrome session (`C:\AI\ChromeProfile`),
 * automatically choosing the top available model, and return the full answer.
 */
export async function askGeminiInChrome({
  prompt,
  files = [],
  model = 'top',
  newChat = true,
  timeoutSeconds = DEFAULT_TIMEOUT_SEC,
  onProgress = () => {},
  signal,
  driver = null
} = {}) {
  const cleanPrompt = str(prompt).trim();
  if (!cleanPrompt) throw new PolicyError('prompt is required.');
  const validatedFiles = validateGeminiFiles(files);
  const timeoutMs = Math.min(Math.max(Number(timeoutSeconds) || DEFAULT_TIMEOUT_SEC, MIN_TIMEOUT_SEC), MAX_TIMEOUT_SEC) * 1000;

  const drv = driver || defaultDriver();
  const geminiUrl = drv.geminiUrl || GEMINI_URL;
  const emit = (phase, progress, status) => {
    try { onProgress({ phase, progress, status }); } catch { /* ignore */ }
  };

  const startedAt = Date.now();
  checkAborted(signal);

  const userDataDir = resolveYoutubeChromeUserDataDir();
  emit('launching', 8, `Opening Chrome (${userDataDir})…`);
  const chromeInfo = await drv.ensureChrome({ startUrl: geminiUrl });
  const activeDir = chromeInfo.profile || chromeInfo.userDataDir || userDataDir;

  checkAborted(signal);
  emit('opening_gemini', 16, 'Opening Gemini…');
  let targetTab = null;
  if (newChat === false) {
    const targets = await drv.listTargets(chromeInfo.port).catch(() => []);
    targetTab = targets.find((t) => t.type === 'page' && /gemini\.google\.com/i.test(t.url || '')) || null;
  }
  if (!targetTab) {
    targetTab = await drv.newTab(chromeInfo.port, geminiUrl);
  }

  return drv.withPage(chromeInfo.port, targetTab.id, async (session) => {
    checkAborted(signal);
    emit('loading_gemini', 24, 'Waiting for Gemini to load…');
    await drv.waitForReady(session, 20000).catch(() => {});

    const pageState = await waitForPageState(
      drv,
      session,
      `(() => {
        ${SHADOW_HELPERS_JS}
        const href = String(location.href || '');
        if (/accounts\\.google\\.com|ServiceLogin/i.test(href)) return { state: 'signin', url: href };
        const editor = _findEditor();
        if (editor) return { state: 'ready', url: href };
        const txt = String(document.body?.innerText || '').slice(0, 2000);
        if (/\\bsign in\\b/i.test(txt) && !editor && document.readyState === 'complete') {
          const signInBtn = _queryShadow(['a[href*="accounts.google.com"]', 'button[aria-label*="Sign in" i]']);
          if (signInBtn) return { state: 'signin', url: href };
        }
        return null;
      })()`,
      { timeoutMs: 25000, intervalMs: 400, signal }
    );

    if (!pageState) {
      throw new PolicyError('Timed out waiting for Gemini prompt input to load in Chrome.');
    }
    if (pageState.state === 'signin') {
      throw new PolicyError(
        `Chrome (${activeDir}) is not signed in to Google / Gemini. ` +
          'Please sign in directly in that Chrome window (never share your password here), then retry.'
      );
    }

    // Select the top available model in Gemini's model picker.
    checkAborted(signal);
    emit('selecting_model', 34, 'Selecting top available Gemini model…');
    const modelInfo = await selectGeminiModel(drv, session, model, signal);

    // Attach optional files.
    if (validatedFiles.length) {
      checkAborted(signal);
      emit('attaching_files', 42, `Attaching ${validatedFiles.length} file(s)…`);
      await attachFilesToGemini(drv, session, validatedFiles, signal);
    }

    // Record existing response count before submitting.
    const beforeCount = await drv.evaluate(
      session,
      `(() => {
        ${SHADOW_HELPERS_JS}
        const nodes = _allEls(document).filter((el) =>
          el.matches?.('model-response, [data-response-id], .response-container-content')
        );
        return nodes.length;
      })()`
    ).catch(() => 0);

    // Focus the prompt box and enter the prompt text.
    checkAborted(signal);
    emit('submitting', 50, `Sending prompt to Gemini (${modelInfo.selectedModel})…`);
    const focused = await drv.evaluate(
      session,
      `(() => {
        ${SHADOW_HELPERS_JS}
        const el = _findEditor();
        if (!el) return { ok: false };
        el.scrollIntoView?.({ block: 'center' });
        el.focus();
        if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') {
          el.value = '';
        } else {
          try {
            const sel = window.getSelection();
            const range = document.createRange();
            range.selectNodeContents(el);
            sel.removeAllRanges();
            sel.addRange(range);
            document.execCommand('delete', false, null);
          } catch {
            el.textContent = '';
          }
        }
        return { ok: true, isTextarea: el.tagName === 'TEXTAREA' || el.tagName === 'INPUT' };
      })()`
    );
    if (!focused?.ok) {
      throw new PolicyError('Could not focus Gemini\'s prompt editor.');
    }

    let insertedViaCdp = false;
    try {
      await session.send('Input.insertText', { text: cleanPrompt }, 15000);
      insertedViaCdp = true;
    } catch { /* fallback below */ }

    const verifyText = await drv.evaluate(
      session,
      `(() => {
        ${SHADOW_HELPERS_JS}
        const el = _findEditor();
        if (!el) return '';
        const val = (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') ? el.value : (el.innerText || el.textContent || '');
        if (!val.trim()) {
          const text = ${JSON.stringify(cleanPrompt)};
          if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') {
            const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
            const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
            if (setter) setter.call(el, text); else el.value = text;
          } else {
            el.textContent = text;
          }
          el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
          el.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
          return text;
        }
        return val;
      })()`
    );
    if (!insertedViaCdp && !str(verifyText).trim()) {
      throw new PolicyError('Failed to type the prompt into Gemini.');
    }

    await sleepAbortable(250, signal);

    // Click Send button (or press Enter as fallback).
    const sent = await drv.evaluate(
      session,
      `(() => {
        ${SHADOW_HELPERS_JS}
        const btn = _queryShadow([
          'button[aria-label*="Send" i]',
          'button.send-button',
          '[data-test-id="send-button"]',
          'button[mattooltip*="Send" i]'
        ]);
        if (btn && !btn.disabled && btn.getAttribute('aria-disabled') !== 'true') {
          btn.click();
          return { ok: true, method: 'button' };
        }
        return { ok: false };
      })()`
    ).catch(() => ({ ok: false }));

    if (!sent?.ok) {
      await session.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13, text: '\r' });
      await session.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
    }

    // Poll until the new Gemini response appears and finishes streaming.
    emit('waiting', 60, `Waiting for Gemini (${modelInfo.selectedModel}) response…`);
    const deadline = Date.now() + timeoutMs;
    let lastText = '';
    let stablePolls = 0;
    let finalUrl = geminiUrl;

    while (Date.now() < deadline) {
      checkAborted(signal);
      const snap = await drv.evaluate(
        session,
        `(() => {
          ${SHADOW_HELPERS_JS}
          const href = String(location.href || '');
          const stopBtn = _queryShadow([
            'button[aria-label*="Stop" i]',
            '[data-test-id="stop-button"]',
            'button.stop-button',
            '.stop-icon'
          ]);
          const responses = _allEls(document).filter((el) =>
            el.matches?.('model-response, [data-response-id], .response-container-content')
          );
          const hasNew = responses.length > ${Number(beforeCount)};
          const latest = hasNew ? responses[responses.length - 1] : null;
          let text = '';
          let busy = !!stopBtn;
          let hasActions = false;

          if (latest) {
            const spinner = _queryShadow([
              'mat-progress-bar',
              '.avatar_spinner_animation',
              '[aria-busy="true"]',
              '.loading-indicator'
            ], latest);
            if (spinner) busy = true;

            const actions = _queryShadow([
              'message-actions',
              'button[aria-label*="Copy" i]',
              'button[aria-label*="Good response" i]'
            ], latest);
            hasActions = !!actions;

            const contentRoot =
              _queryShadow(['message-content .markdown', '.model-response-text', 'message-content', '.markdown'], latest) ||
              latest;
            text = String(contentRoot.innerText || contentRoot.textContent || '').trim();
          }

          return { href, count: responses.length, hasNew, text, busy, hasActions };
        })()`
      ).catch(() => null);

      if (snap) {
        finalUrl = snap.href || finalUrl;
        if (snap.hasNew && snap.text) {
          if (snap.text === lastText) {
            stablePolls++;
          } else {
            lastText = snap.text;
            stablePolls = 0;
            emit('streaming', Math.min(92, 62 + Math.floor(lastText.length / 120)), `Receiving Gemini (${modelInfo.selectedModel}) response… (${lastText.length} chars)`);
          }
          if (!snap.busy && ((snap.hasActions && stablePolls >= 2) || stablePolls >= 3)) {
            emit('done', 100, `Gemini (${modelInfo.selectedModel}) responded.`);
            return {
              ok: true,
              model: modelInfo.selectedModel,
              availableModels: modelInfo.available,
              userDataDir: activeDir,
              url: finalUrl,
              response: lastText,
              durationMs: Date.now() - startedAt
            };
          }
        }
      }
      await sleepAbortable(500, signal);
    }

    if (lastText) {
      emit('done', 100, `Gemini (${modelInfo.selectedModel}) partial response (timed out waiting for end).`);
      return {
        ok: true,
        partial: true,
        model: modelInfo.selectedModel,
        availableModels: modelInfo.available,
        userDataDir: activeDir,
        url: finalUrl,
        response: lastText,
        durationMs: Date.now() - startedAt
      };
    }

    throw new PolicyError(
      `Timed out after ${Math.round(timeoutMs / 1000)}s waiting for Gemini (${modelInfo.selectedModel}) to respond. ` +
        'Check the open Chrome window to see if Gemini showed a prompt or rate limit.'
    );
  });
}

/** Human-readable tool output for `chrome__ask_gemini`. */
export function formatGeminiResult(res) {
  const header = [
    `Gemini (${res.model || 'top model'})`,
    res.partial ? 'partial (timed out)' : '',
    res.userDataDir ? `Chrome: ${res.userDataDir}` : ''
  ]
    .filter(Boolean)
    .join(' · ');
  return `${header}\n---\n${res.response}`;
}
