/**
 * Upload a video to YouTube Studio through Google Chrome using the dedicated
 * user-data-dir (`C:\AI\ChromeProfile`).
 *
 * Security & privacy guarantees:
 * - Never discovers, reads, opens, or attaches to existing Chrome user profiles.
 * - Never reads cookies, passwords, tokens, or email addresses from Chrome.
 * - Always validates video (and optional thumbnail) paths via `resolvePath()`
 *   when running inside a conversation policy context.
 * - Defaults visibility to `private` and `made_for_kids` to `false`.
 * - Never kills the Chrome window on completion, error, or cancellation.
 */
import fs from 'node:fs';
import path from 'node:path';
import { PolicyError, resolvePath, hasPolicyContext } from './policy.js';
import {
  DEFAULT_YOUTUBE_CHROME_USER_DATA_DIR,
  resolveYoutubeChromeUserDataDir,
  youtubeChromePort,
  findBrowserExe,
  findRunningBrowserPort,
  ensureYoutubeChrome,
  newTab,
  withPage,
  evaluate,
  waitForReady
} from './cdp.js';

export { DEFAULT_YOUTUBE_CHROME_USER_DATA_DIR, resolveYoutubeChromeUserDataDir };
export const YOUTUBE_VISIBILITIES = ['private', 'unlisted', 'public'];
const VIDEO_EXTS = new Set(['.mp4', '.m4v', '.webm', '.mov', '.mkv', '.avi']);
const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp']);
const MAX_TITLE_CHARS = 100;
const MAX_DESC_CHARS = 5000;
const STUDIO_URL = 'https://studio.youtube.com/';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const str = (v) => (typeof v === 'string' ? v : v == null ? '' : String(v));

function checkAborted(signal) {
  if (signal?.aborted) {
    const err = new Error('YouTube upload cancelled.');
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
      const err = new Error('YouTube upload cancelled.');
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
    studioUrl: STUDIO_URL,
    ensureYoutubeChrome: (opts) => ensureYoutubeChrome(opts),
    newTab: (target, url) => newTab(target, url),
    withPage: (target, pageId, fn) => withPage(target, pageId, fn),
    evaluate: (session, expr) => evaluate(session, expr),
    waitForReady: (session, timeoutMs) => waitForReady(session, timeoutMs)
  };
}

/** Validate a video path (scoped to the active chat policy when present). */
export function validateVideoFile(rawPath) {
  const cleaned = str(rawPath).trim();
  if (!cleaned) throw new PolicyError('A video file path is required.');
  const abs = hasPolicyContext()
    ? resolvePath(cleaned, { mustExist: true })
    : path.resolve(cleaned);
  if (!fs.existsSync(abs)) throw new PolicyError(`Video file does not exist: ${abs}`);
  const st = fs.statSync(abs);
  if (!st.isFile()) throw new PolicyError(`Video path is not a file: ${abs}`);
  const ext = path.extname(abs).toLowerCase();
  if (!VIDEO_EXTS.has(ext)) {
    throw new PolicyError(
      `Unsupported video format "${ext || '(none)'}". Supported formats: ${[...VIDEO_EXTS].join(', ')}.`
    );
  }
  return { path: abs, name: path.basename(abs), size: st.size };
}

/** Validate an optional custom thumbnail image path. */
export function validateThumbnailFile(rawPath) {
  const cleaned = str(rawPath).trim();
  if (!cleaned) return null;
  const abs = hasPolicyContext()
    ? resolvePath(cleaned, { mustExist: true })
    : path.resolve(cleaned);
  if (!fs.existsSync(abs)) throw new PolicyError(`Thumbnail file does not exist: ${abs}`);
  const st = fs.statSync(abs);
  if (!st.isFile()) throw new PolicyError(`Thumbnail path is not a file: ${abs}`);
  const ext = path.extname(abs).toLowerCase();
  if (!IMAGE_EXTS.has(ext)) {
    throw new PolicyError(
      `Unsupported thumbnail format "${ext || '(none)'}". Supported formats: ${[...IMAGE_EXTS].join(', ')}.`
    );
  }
  return { path: abs, name: path.basename(abs), size: st.size };
}

/** Normalize title, falling back to the filename without extension. */
export function normalizeVideoTitle(rawTitle, fileName) {
  const fallback = path.basename(str(fileName || 'video'), path.extname(str(fileName || '')));
  const cleaned = str(rawTitle).replace(/[\r\n\t]+/g, ' ').trim() || fallback || 'Untitled video';
  return Array.from(cleaned).slice(0, MAX_TITLE_CHARS).join('').trim();
}

export function normalizeVisibility(raw) {
  const v = str(raw || 'private').trim().toLowerCase() || 'private';
  if (!YOUTUBE_VISIBILITIES.includes(v)) {
    throw new PolicyError(`visibility must be one of: ${YOUTUBE_VISIBILITIES.join(', ')}.`);
  }
  return v;
}

export function normalizeTags(raw) {
  if (!raw) return [];
  const items = Array.isArray(raw) ? raw : str(raw).split(',');
  const out = [];
  const seen = new Set();
  for (const it of items) {
    const t = str(it).trim();
    if (!t) continue;
    const key = t.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(t);
    if (out.length >= 40) break;
  }
  return out;
}

/** Return status for the shared Chrome profile (`C:\AI\ChromeProfile`). */
export async function getYoutubeChromeStatus() {
  const userDataDir = resolveYoutubeChromeUserDataDir();
  const chromeInstalled = Boolean(findBrowserExe('chrome'));
  const live = await findRunningBrowserPort('chrome', userDataDir);
  return {
    browser: 'chrome',
    browserLabel: 'Google Chrome',
    userDataDir,
    profileExists: fs.existsSync(userDataDir),
    chromeInstalled,
    running: Boolean(live),
    port: live?.port || youtubeChromePort()
  };
}

/** Launch or reuse Chrome (`C:\AI\ChromeProfile`) and open YouTube Studio for sign-in / review. */
export async function openYoutubeChromeStudio(driver = null) {
  const drv = driver || defaultDriver();
  const url = drv.studioUrl || STUDIO_URL;
  const info = await drv.ensureYoutubeChrome({ url });
  if (info.reused) {
    await drv.newTab(info.port, url);
  }
  return {
    ok: true,
    browser: 'chrome',
    userDataDir: info.userDataDir,
    port: info.port,
    url
  };
}

/* ─────────────────── Shadow-DOM helpers run inside YouTube Studio ─────────────────── */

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
  const _norm = (v) => String(v || '').replace(/\\s+/g, ' ').trim().toLowerCase();
  const _isVisible = (el) => {
    if (!el) return false;
    const st = getComputedStyle(el);
    if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  const _queryShadowAny = (selectors, root = document) => {
    const els = _allEls(root);
    for (const sel of selectors) {
      for (const el of els) {
        try { if (el.matches && el.matches(sel)) return el; } catch {}
      }
    }
    return null;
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
  const _dialogRoot = () => {
    return _queryShadow([
      'ytcp-uploads-dialog',
      'tp-yt-paper-dialog#dialog',
      'tp-yt-paper-dialog[aria-modal="true"]'
    ]) || document;
  };
  const _findByText = (texts, tagSelectors, root = document) => {
    const wants = texts.map(_norm);
    const els = _allEls(root);
    for (const el of els) {
      if (!_isVisible(el)) continue;
      if (tagSelectors && !tagSelectors.some((s) => { try { return el.matches && el.matches(s); } catch { return false; } })) continue;
      const t = _norm(el.innerText || el.textContent || el.getAttribute?.('aria-label') || '');
      if (wants.includes(t)) return el;
    }
    for (const el of els) {
      if (!_isVisible(el)) continue;
      if (tagSelectors && !tagSelectors.some((s) => { try { return el.matches && el.matches(s); } catch { return false; } })) continue;
      const t = _norm(el.innerText || el.textContent || el.getAttribute?.('aria-label') || '');
      if (t && wants.some((w) => t.includes(w))) return el;
    }
    return null;
  };
  const _isBtnEnabled = (btn) => {
    if (!btn || !_isVisible(btn)) return false;
    if (btn.disabled || btn.hasAttribute('disabled') || btn.getAttribute('aria-disabled') === 'true') return false;
    const inner = btn.shadowRoot?.querySelector('button, [role=button]') || btn.querySelector?.('button, [role=button]');
    if (inner && (inner.disabled || inner.hasAttribute('disabled') || inner.getAttribute('aria-disabled') === 'true')) return false;
    return true;
  };
  const _clickEl = (el) => {
    if (!el) return null;
    el.scrollIntoView?.({ block: 'center', inline: 'center' });
    const inner =
      el.shadowRoot?.querySelector('button, [role=button], #radioContainer, #offRadio') ||
      el.querySelector?.('button, [role=button], #radioContainer, #offRadio');
    const target = (inner && _isVisible(inner)) ? inner : el;
    target.focus?.();
    target.click();
    const r = target.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2, width: r.width, height: r.height };
  };
  const _isRadioChecked = (el) => {
    if (!el) return false;
    if (el.checked === true || el.hasAttribute('checked') || el.getAttribute('aria-checked') === 'true') return true;
    const inner = el.shadowRoot?.querySelector('input[type=radio], [role=radio]') || el.querySelector?.('input[type=radio], [role=radio]');
    return !!(inner && (inner.checked === true || inner.getAttribute('aria-checked') === 'true'));
  };
`;

function findFileInputExpr(kind = 'video') {
  if (kind === 'thumbnail') {
    return `(() => {
      ${SHADOW_HELPERS_JS}
      const root = _dialogRoot();
      const els = _allEls(root);
      for (const el of els) {
        if (el.tagName !== 'INPUT' || el.type !== 'file') continue;
        const accept = (el.getAttribute('accept') || '').toLowerCase();
        const id = (el.id || '').toLowerCase();
        if (accept.includes('image') || id === 'file-loader') return el;
      }
      return null;
    })()`;
  }
  return `(() => {
    ${SHADOW_HELPERS_JS}
    const els = _allEls(document);
    // Prefer explicit video / Filedata inputs first.
    for (const el of els) {
      if (el.tagName !== 'INPUT' || el.type !== 'file') continue;
      const name = (el.getAttribute('name') || '').toLowerCase();
      const accept = (el.getAttribute('accept') || '').toLowerCase();
      if (name === 'filedata' || accept.includes('video')) return el;
    }
    for (const el of els) {
      if (el.tagName !== 'INPUT' || el.type !== 'file') continue;
      const accept = (el.getAttribute('accept') || '').toLowerCase();
      if (!accept.includes('image')) return el;
    }
    return null;
  })()`;
}

async function setFileInputViaCdp(session, kind, filePath) {
  await session.send('DOM.enable', {}, 10000).catch(() => {});
  const evalRes = await session.send('Runtime.evaluate', {
    expression: findFileInputExpr(kind),
    returnByValue: false,
    userGesture: true
  }, 15000);
  const objectId = evalRes?.result?.objectId;
  if (!objectId) return false;
  try {
    await session.send('DOM.setFileInputFiles', { files: [filePath], objectId }, 30000);
    return true;
  } finally {
    await session.send('Runtime.releaseObject', { objectId }, 5000).catch(() => {});
  }
}

/** Dispatch a real browser mouse click at viewport coordinates (triggers Polymer tap/gesture handlers). */
async function cdpClickPoint(session, pt) {
  if (!pt || !Number.isFinite(pt.x) || !Number.isFinite(pt.y) || pt.width <= 0 || pt.height <= 0) return false;
  const base = { x: Math.round(pt.x), y: Math.round(pt.y), button: 'left', clickCount: 1 };
  await session.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: base.x, y: base.y }, 5000).catch(() => {});
  await session.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...base }, 5000).catch(() => {});
  await session.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...base }, 5000).catch(() => {});
  return true;
}

async function waitForPageState(drv, session, checkFnExpr, { timeoutMs = 20000, intervalMs = 400, signal } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    checkAborted(signal);
    const val = await drv.evaluate(session, checkFnExpr).catch(() => null);
    if (val) return val;
    await sleepAbortable(intervalMs, signal);
  }
  return null;
}

/**
 * Click a radio button inside the YouTube Studio dialog and verify it actually
 * became checked (retrying with real CDP mouse click if Polymer ignored `.click()`).
 */
async function selectStudioRadio(drv, session, { selectors, textFallback, signal }) {
  const findAndClickExpr = `(() => {
    ${SHADOW_HELPERS_JS}
    const root = _dialogRoot();
    const el =
      _queryShadow(${JSON.stringify(selectors)}, root) ||
      _findByText(${JSON.stringify(textFallback)}, ['tp-yt-paper-radio-button', 'label', '[role=radio]'], root);
    if (!el) return { found: false, checked: false };
    if (_isRadioChecked(el)) return { found: true, checked: true };
    const pt = _clickEl(el);
    return { found: true, checked: _isRadioChecked(el), pt };
  })()`;

  const checkOnlyExpr = `(() => {
    ${SHADOW_HELPERS_JS}
    const root = _dialogRoot();
    const el =
      _queryShadow(${JSON.stringify(selectors)}, root) ||
      _findByText(${JSON.stringify(textFallback)}, ['tp-yt-paper-radio-button', 'label', '[role=radio]'], root);
    if (!el) return { found: false, checked: false };
    const r = el.getBoundingClientRect();
    return { found: true, checked: _isRadioChecked(el), pt: { x: r.left + r.width / 2, y: r.top + r.height / 2, width: r.width, height: r.height } };
  })()`;

  for (let attempt = 0; attempt < 4; attempt++) {
    checkAborted(signal);
    const res = await drv.evaluate(session, findAndClickExpr).catch(() => ({ found: false, checked: false }));
    if (res?.checked) return true;
    await sleepAbortable(250, signal);
    const after = await drv.evaluate(session, checkOnlyExpr).catch(() => ({ found: false, checked: false }));
    if (after?.checked) return true;
    if (after?.pt || res?.pt) {
      await cdpClickPoint(session, after?.pt || res?.pt);
      await sleepAbortable(300, signal);
      const afterCdp = await drv.evaluate(session, checkOnlyExpr).catch(() => ({ found: false, checked: false }));
      if (afterCdp?.checked) return true;
    }
  }
  return false;
}

/**
 * Execute the full YouTube Studio upload flow via Chrome (`C:\AI\ChromeProfile`).
 *
 * `onProgress({ phase, progress, status })` receives live updates for the UI.
 */
export async function uploadVideoToYoutube({
  videoPath,
  profile,
  title,
  description = '',
  tags = [],
  thumbnailPath = '',
  visibility = 'private',
  madeForKids = false,
  saveAsDraft = false,
  confirmTimeoutMs = 30000,
  onProgress = () => {},
  signal,
  driver = null
} = {}) {
  if (str(profile).trim()) {
    throw new PolicyError(
      `Existing Chrome user profiles cannot be used. YouTube uploads always use ${resolveYoutubeChromeUserDataDir()}.`
    );
  }

  const drv = driver || defaultDriver();
  const studioUrl = drv.studioUrl || STUDIO_URL;
  const emit = (phase, progress, status) => {
    try { onProgress({ phase, progress, status }); } catch { /* ignore */ }
  };

  checkAborted(signal);
  const video = validateVideoFile(videoPath);
  const thumbnail = thumbnailPath ? validateThumbnailFile(thumbnailPath) : null;
  const finalTitle = normalizeVideoTitle(title, video.name);
  const finalDesc = Array.from(str(description).trim()).slice(0, MAX_DESC_CHARS).join('');
  const finalTags = normalizeTags(tags);
  const finalVis = normalizeVisibility(visibility);
  const isKids = madeForKids === true;
  const draftOnly = saveAsDraft === true;

  emit('launching', 8, `Starting Chrome with profile directory ${resolveYoutubeChromeUserDataDir()}…`);
  const chromeInfo = await drv.ensureYoutubeChrome({ url: studioUrl });
  const userDataDir = chromeInfo.userDataDir || resolveYoutubeChromeUserDataDir();

  checkAborted(signal);
  emit('opening_studio', 18, 'Opening YouTube Studio…');
  const tab = await drv.newTab(chromeInfo.port, studioUrl);

  return drv.withPage(chromeInfo.port, tab.id, async (session) => {
    checkAborted(signal);
    emit('loading_studio', 25, 'Waiting for YouTube Studio to load…');
    await drv.waitForReady(session, 20000).catch(() => {});

    // Check sign-in / channel state.
    const pageInfo = await waitForPageState(
      drv,
      session,
      `(() => {
        const href = String(location.href || '');
        const text = String(document.body?.innerText || '').slice(0, 4000);
        if (/accounts\\.google\\.com|ServiceLogin/i.test(href)) return { state: 'signin', url: href };
        if (/studio\\.youtube\\.com|127\\.0\\.0\\.1|localhost/i.test(href) && (document.readyState === 'complete' || text.length > 40)) {
          return { state: 'studio', url: href, title: document.title || '', hasCreateChannel: /create a channel/i.test(text) };
        }
        return null;
      })()`,
      { timeoutMs: 20000, intervalMs: 500, signal }
    );

    if (pageInfo?.state === 'signin') {
      throw new PolicyError(
        `Chrome (${userDataDir}) is not signed in to YouTube Studio (Google sign-in page shown). ` +
          'Please sign in directly in that Chrome window (never share your password here), then retry.'
      );
    }
    if (pageInfo?.hasCreateChannel) {
      throw new PolicyError(
        `Chrome (${userDataDir}) does not have a YouTube channel yet ("Create a channel" screen shown). ` +
          'Create or select a channel in Chrome, then retry.'
      );
    }

    // Open the upload dialog if the file input isn't already present.
    checkAborted(signal);
    emit('opening_upload', 35, 'Opening YouTube Studio upload dialog…');
    let hasInput = await drv.evaluate(session, `!!(${findFileInputExpr('video')})`).catch(() => false);
    if (!hasInput) {
      const clickedCreate = await drv.evaluate(
        session,
        `(() => {
          ${SHADOW_HELPERS_JS}
          const btn =
            _queryShadow(['#upload-icon', 'ytcp-icon-button#upload-icon', '#create-icon', 'ytcp-button#create-icon']) ||
            _findByText(['upload videos', 'create'], ['button', 'ytcp-button', '[role=button]', 'a']);
          if (!btn) return { ok: false };
          _clickEl(btn);
          return { ok: true, label: _norm(btn.innerText || btn.getAttribute('aria-label') || btn.id) };
        })()`
      ).catch(() => ({ ok: false }));

      if (clickedCreate?.ok) {
        await sleepAbortable(700, signal);
        // If "Create" opened a menu, click "Upload videos".
        hasInput = await drv.evaluate(session, `!!(${findFileInputExpr('video')})`).catch(() => false);
        if (!hasInput) {
          await drv.evaluate(
            session,
            `(() => {
              ${SHADOW_HELPERS_JS}
              const item =
                _queryShadow(['#text-item-0', 'tp-yt-paper-item#text-item-0']) ||
                _findByText(['upload videos', 'upload video'], ['tp-yt-paper-item', '[role=menuitem]', 'a', 'button', 'div']);
              if (!item) return false;
              _clickEl(item);
              return true;
            })()`
          ).catch(() => false);
        }
      }
      hasInput = await waitForPageState(
        drv,
        session,
        `!!(${findFileInputExpr('video')})`,
        { timeoutMs: 15000, intervalMs: 400, signal }
      );
    }

    if (!hasInput) {
      throw new PolicyError(
        'Could not locate the YouTube Studio upload dialog or file input. ' +
          'Make sure YouTube Studio finished loading and you are signed in to a channel, then retry.'
      );
    }

    // Attach the video file directly via CDP DOM.setFileInputFiles.
    checkAborted(signal);
    emit('uploading_file', 45, `Selecting video file "${video.name}"…`);
    const attachedFile = await setFileInputViaCdp(session, 'video', video.path);
    if (!attachedFile) {
      throw new PolicyError('Failed to set the video file on YouTube Studio\'s upload input.');
    }

    // Wait for the Details step to appear.
    emit('filling_details', 54, 'Waiting for video details form…');
    const detailsReady = await waitForPageState(
      drv,
      session,
      `(() => {
        ${SHADOW_HELPERS_JS}
        const root = _dialogRoot();
        const el = _queryShadowAny([
          '#title-textarea #textbox',
          'ytcp-social-suggestions-textbox#title-textarea #textbox',
          'ytcp-mention-textbox[label*="Title"] #textbox',
          '#textbox[aria-label*="title" i]',
          'input[name="title"]'
        ], root);
        if (!el) return false;
        const st = getComputedStyle(el);
        return st.display !== 'none' && st.visibility !== 'hidden';
      })()`,
      { timeoutMs: 30000, intervalMs: 500, signal }
    );
    if (!detailsReady) {
      throw new PolicyError('Timed out waiting for YouTube Studio video details form after selecting the file.');
    }

    // Fill Title.
    checkAborted(signal);
    emit('filling_details', 60, `Setting title: "${finalTitle}"…`);
    const titleOk = await drv.evaluate(
      session,
      `(() => {
        ${SHADOW_HELPERS_JS}
        const root = _dialogRoot();
        const el = _queryShadowAny([
          '#title-textarea #textbox',
          'ytcp-social-suggestions-textbox#title-textarea #textbox',
          'ytcp-mention-textbox[label*="Title"] #textbox',
          '#textbox[aria-label*="title" i]',
          'input[name="title"]'
        ], root);
        if (!el) return false;
        const val = ${JSON.stringify(finalTitle)};
        el.focus();
        if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') {
          const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
          const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
          if (setter) setter.call(el, val); else el.value = val;
        } else {
          try {
            document.execCommand('selectAll', false, null);
            document.execCommand('insertText', false, val);
          } catch {}
          if ((el.innerText || el.textContent || '').trim() !== val.trim()) {
            el.textContent = val;
          }
        }
        el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
        el.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
        el.blur?.();
        return true;
      })()`
    );
    if (!titleOk) throw new PolicyError('Could not fill the video title field in YouTube Studio.');

    // Fill Description (if provided).
    if (finalDesc) {
      checkAborted(signal);
      emit('filling_details', 64, 'Setting video description…');
      await drv.evaluate(
        session,
        `(() => {
          ${SHADOW_HELPERS_JS}
          const root = _dialogRoot();
          const el = _queryShadowAny([
            '#description-textarea #textbox',
            'ytcp-social-suggestions-textbox#description-textarea #textbox',
            'ytcp-mention-textbox[label*="Description"] #textbox',
            '#textbox[aria-label*="Tell viewers" i]',
            'textarea[name="description"]'
          ], root);
          if (!el) return false;
          const val = ${JSON.stringify(finalDesc)};
          el.focus();
          if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') {
            const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
            const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
            if (setter) setter.call(el, val); else el.value = val;
          } else {
            try {
              document.execCommand('selectAll', false, null);
              document.execCommand('insertText', false, val);
            } catch {}
            if ((el.innerText || el.textContent || '').trim() !== val.trim()) {
              el.textContent = val;
            }
          }
          el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
          el.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
          el.blur?.();
          return true;
        })()`
      ).catch(() => false);
    }

    // Optional thumbnail upload.
    if (thumbnail) {
      checkAborted(signal);
      emit('uploading_thumbnail', 67, `Setting custom thumbnail "${thumbnail.name}"…`);
      await setFileInputViaCdp(session, 'thumbnail', thumbnail.path).catch(() => false);
    }

    // Select Audience ("made for kids") and verify it became checked.
    checkAborted(signal);
    emit('filling_details', 70, isKids ? 'Setting audience: Made for kids…' : 'Setting audience: Not made for kids…');
    const radioName = isKids ? 'VIDEO_MADE_FOR_KIDS_MFK' : 'VIDEO_MADE_FOR_KIDS_NOT_MFK';
    const kidsLabel = isKids ? "yes, it's made for kids" : "no, it's not made for kids";
    const audienceSet = await selectStudioRadio(drv, session, {
      selectors: [
        `tp-yt-paper-radio-button[name="${radioName}"]`,
        `input[name="madeForKids"][value="${isKids ? 'yes' : 'no'}"]`
      ],
      textFallback: [kidsLabel],
      signal
    });
    if (!audienceSet) {
      throw new PolicyError('Could not select the required Audience ("Made for kids") option in YouTube Studio.');
    }

    // Optional tags (inside "Show more").
    if (finalTags.length) {
      checkAborted(signal);
      emit('filling_details', 73, `Adding ${finalTags.length} tag(s)…`);
      await drv.evaluate(
        session,
        `(() => {
          ${SHADOW_HELPERS_JS}
          const root = _dialogRoot();
          const more =
            _queryShadow(['#toggle-button'], root) ||
            _findByText(['show more'], ['button', 'ytcp-button', '[role=button]'], root);
          if (more && /show more/i.test(more.innerText || more.textContent || '')) _clickEl(more);
          return true;
        })()`
      ).catch(() => false);
      await sleepAbortable(350, signal);
      await drv.evaluate(
        session,
        `(() => {
          ${SHADOW_HELPERS_JS}
          const root = _dialogRoot();
          const inp = _queryShadow([
            'input[aria-label*="Tags" i]',
            'input[placeholder*="Add tag" i]',
            '#tags-container input#text-input',
            'ytcp-form-input-container#tags-container input'
          ], root);
          if (!inp) return false;
          const tags = ${JSON.stringify(finalTags)};
          inp.scrollIntoView?.({ block: 'center' });
          inp.focus();
          const joined = tags.join(', ');
          const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
          if (setter) setter.call(inp, joined); else inp.value = joined;
          inp.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
          inp.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true }));
          inp.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true }));
          inp.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
          return true;
        })()`
      ).catch(() => false);
    }

    // Step through Next -> Video elements -> Checks -> Visibility.
    const visRadioName = finalVis.toUpperCase();
    const isVisStepExpr = `(() => {
      ${SHADOW_HELPERS_JS}
      const root = _dialogRoot();
      const el = _queryShadow([
        'tp-yt-paper-radio-button[name="${visRadioName}"]',
        'input[name="visibility"][value="${finalVis}"]'
      ], root);
      return _isVisible(el);
    })()`;

    emit('advancing', 77, 'Advancing to Visibility step…');
    for (let step = 0; step < 8; step++) {
      checkAborted(signal);
      if (await drv.evaluate(session, isVisStepExpr).catch(() => false)) break;
      const clickedNext = await drv.evaluate(
        session,
        `(() => {
          ${SHADOW_HELPERS_JS}
          const root = _dialogRoot();
          const btn =
            _queryShadow(['#next-button', 'ytcp-button#next-button'], root) ||
            _findByText(['next'], ['button', 'ytcp-button', '[role=button]'], root);
          if (!_isBtnEnabled(btn)) return { ok: false };
          const pt = _clickEl(btn);
          return { ok: true, pt };
        })()`
      ).catch(() => ({ ok: false }));
      if (!clickedNext?.ok) {
        await sleepAbortable(600, signal);
        continue;
      }
      await sleepAbortable(600, signal);
    }

    const visReady = await waitForPageState(drv, session, isVisStepExpr, { timeoutMs: 15000, intervalMs: 400, signal });
    if (!visReady) {
      throw new PolicyError('Could not reach the Visibility step in YouTube Studio.');
    }

    // Make sure the outer "Save or publish" radio container (when present) is active, then select Visibility and verify!
    checkAborted(signal);
    emit('setting_visibility', 82, `Setting visibility to ${finalVis}…`);
    await selectStudioRadio(drv, session, {
      selectors: ['tp-yt-paper-radio-button[name="FIRST_CONTAINER"]'],
      textFallback: ['save or publish'],
      signal
    }).catch(() => false);

    const visSelected = await selectStudioRadio(drv, session, {
      selectors: [
        `tp-yt-paper-radio-button[name="${visRadioName}"]`,
        `input[name="visibility"][value="${finalVis}"]`
      ],
      textFallback: [finalVis],
      signal
    });
    if (!visSelected) {
      throw new PolicyError(`Could not select visibility "${finalVis}" in YouTube Studio.`);
    }

    // Scope URL extraction strictly to the upload / share dialog and NEVER match
    // unrelated `youtube.com/watch?v=` help/tutorial links or background dashboard videos.
    const readDialogLinksExpr = `(() => {
      ${SHADOW_HELPERS_JS}
      const dialogs = [];
      for (const sel of [
        'ytcp-video-share-dialog',
        'ytcp-uploads-still-processing-dialog',
        'ytcp-uploads-dialog',
        'tp-yt-paper-dialog#dialog',
        'tp-yt-paper-dialog[aria-modal="true"]'
      ]) {
        const d = _queryShadow([sel]);
        if (d) dialogs.push(d);
      }
      if (!dialogs.length) return { videoUrl: '', studioUrl: '', videoId: '' };

      const extractVideoId = (url) => {
        const m = /(?:youtu\\.be\\/|youtube\\.com\\/shorts\\/)([A-Za-z0-9_-]{11})(?:[/?#]|$)/i.exec(String(url || ''));
        return m ? m[1] : '';
      };

      const preferredHrefs = [];
      const dialogHrefs = [];
      for (const dlg of dialogs) {
        const infoRoots = _allEls(dlg).filter((el) =>
          el.matches?.('ytcp-video-info, .video-url-fadeable, ytcp-video-share-dialog, #share-url')
        );
        for (const ir of infoRoots) {
          if (ir.tagName === 'A' && ir.href) preferredHrefs.push(ir.href);
          for (const el of _allEls(ir)) {
            if (el.tagName === 'A' && el.href) preferredHrefs.push(el.href);
          }
        }
        for (const el of _allEls(dlg)) {
          if (el.tagName === 'A' && el.href) dialogHrefs.push(el.href);
        }
      }

      const pickVideoUrl = (list) => list.find((h) => Boolean(extractVideoId(h))) || '';
      const videoUrl = pickVideoUrl(preferredHrefs) || pickVideoUrl(dialogHrefs) || '';
      const videoId = extractVideoId(videoUrl);
      const studioUrl = videoId
        ? ('https://studio.youtube.com/video/' + videoId + '/edit')
        : '';
      return { videoUrl, studioUrl, videoId };
    })()`;

    let links = await drv.evaluate(session, readDialogLinksExpr).catch(() => ({ videoUrl: '', studioUrl: '', videoId: '' }));

    if (draftOnly) {
      emit('done', 100, 'Prepared as draft in YouTube Studio (not saved/published).');
      return {
        ok: true,
        status: 'draft',
        browser: 'chrome',
        browserLabel: 'Google Chrome',
        userDataDir,
        video,
        title: finalTitle,
        visibility: finalVis,
        madeForKids: isKids,
        videoUrl: links?.videoUrl || '',
        studioUrl: links?.studioUrl || STUDIO_URL
      };
    }

    // Wait for the raw file upload ("Uploading X%") to finish before clicking Save,
    // otherwise closing/navigating early or clicking while disabled leaves the video in Draft.
    checkAborted(signal);
    const uploadDeadline = Date.now() + 10 * 60 * 1000;
    let lastUploadPct = '';
    while (Date.now() < uploadDeadline) {
      checkAborted(signal);
      const upStatus = await drv.evaluate(
        session,
        `(() => {
          ${SHADOW_HELPERS_JS}
          const root = _dialogRoot();
          const progEl = _queryShadow([
            'ytcp-video-upload-progress .progress-label',
            'ytcp-video-upload-progress',
            '.progress-label'
          ], root);
          const text = progEl ? _norm(progEl.innerText || progEl.textContent || '') : '';
          const m = /uploading\\s+(\\d+)%/i.exec(text);
          const stillUploading = Boolean(m && Number(m[1]) < 100) || (/\\buploading\\b/i.test(text) && !/upload complete|finished uploading|processing|checks complete/i.test(text));
          return { text, pct: m ? m[1] : '', stillUploading };
        })()`
      ).catch(() => ({ stillUploading: false, text: '', pct: '' }));
      if (!upStatus?.stillUploading) break;
      const pctLabel = upStatus.pct ? `${upStatus.pct}%` : upStatus.text;
      if (pctLabel !== lastUploadPct) {
        lastUploadPct = pctLabel;
        const pctNum = upStatus.pct ? Math.min(91, 83 + Math.round(Number(upStatus.pct) * 0.08)) : 85;
        emit('uploading_file', pctNum, `Uploading video to YouTube (${pctLabel})…`);
      }
      await sleepAbortable(1000, signal);
    }

    // Refresh the uploaded video's link inside the upload dialog now that upload has finished.
    const preSaveLinks = await drv.evaluate(session, readDialogLinksExpr).catch(() => null);
    if (preSaveLinks?.videoUrl) {
      links = preSaveLinks;
    }

    // Wait until Save/Publish button (#done-button) is truly enabled, click it,
    // and VERIFY that YouTube Studio actually saved (confirmation dialog appeared or upload wizard closed).
    checkAborted(signal);
    emit('saving', 93, `Saving video as ${finalVis}…`);

    const findDoneBtnExpr = `(() => {
      ${SHADOW_HELPERS_JS}
      const root = _dialogRoot();
      const btn =
        _queryShadow(['#done-button', 'ytcp-button#done-button'], root) ||
        _findByText(['save', 'publish'], ['button', 'ytcp-button', '[role=button]'], root);
      if (!_isBtnEnabled(btn)) return null;
      const pt = _clickEl(btn);
      return { clicked: true, pt, label: _norm(btn.innerText || btn.textContent || '') };
    })()`;

    const saveStatusExpr = `(() => {
      ${SHADOW_HELPERS_JS}
      // 1. Confirmation / share / still-processing dialog shown after Save.
      const shareDlg = _queryShadow([
        'ytcp-video-share-dialog',
        'ytcp-uploads-still-processing-dialog'
      ]);
      if (shareDlg) return { saved: true, reason: 'share_dialog' };

      // 2. Upload dialog closed or #done-button disappeared/disabled after save.
      const uploadDlg = _queryShadow(['ytcp-uploads-dialog']);
      const root = uploadDlg || document;
      const doneBtn =
        _queryShadow(['#done-button', 'ytcp-button#done-button'], root) ||
        _findByText(['save', 'publish'], ['button', 'ytcp-button', '[role=button]'], root);

      if (!doneBtn) return { saved: true, reason: 'done_button_gone' };

      // 3. Explicit confirmation text visible in a modal (e.g. "Video published", "Video saved").
      const dlgText = _norm((uploadDlg || document.body)?.innerText || '');
      if (/\\b(video published|video saved|video uploaded|video will be (saved|published)|share a link)\\b/i.test(dlgText)) {
        return { saved: true, reason: 'confirmation_text' };
      }

      // 4. Button still visible — check if enabled (needs another click) or busy/disabled (saving in flight).
      const enabled = _isBtnEnabled(doneBtn);
      const r = doneBtn.getBoundingClientRect();
      return {
        saved: false,
        enabled,
        pt: { x: r.left + r.width / 2, y: r.top + r.height / 2, width: r.width, height: r.height }
      };
    })()`;

    const clickedDone = await waitForPageState(drv, session, findDoneBtnExpr, { timeoutMs: 30000, intervalMs: 500, signal });
    if (!clickedDone?.clicked) {
      throw new PolicyError(
        'The YouTube Studio Save/Publish button did not become enabled in time (the video may still be a draft). ' +
          'Check the open Chrome window to finish saving.'
      );
    }

    // Confirm Save actually took effect (retry with a real CDP mouse click if Polymer ignored `.click()`).
    let confirmed = false;
    let cdpRetried = false;
    const confirmDeadline = Date.now() + Math.max(1000, Number(confirmTimeoutMs) || 30000);
    while (Date.now() < confirmDeadline) {
      checkAborted(signal);
      await sleepAbortable(700, signal);
      const st = await drv.evaluate(session, saveStatusExpr).catch(() => null);
      if (st?.saved) {
        confirmed = true;
        break;
      }
      if (st && st.enabled && st.pt && !cdpRetried) {
        cdpRetried = true;
        await cdpClickPoint(session, st.pt);
      }
    }

    if (!confirmed) {
      throw new PolicyError(
        'Clicked Save/Publish in YouTube Studio, but the upload dialog stayed open (video is likely still in Draft). ' +
          'Check the open Chrome window for any YouTube Studio validation message and click Save.'
      );
    }

    // Read final URLs strictly from the confirmation/share dialog (never falling back to dashboard or watch?v= help links).
    await sleepAbortable(600, signal);
    const updatedLinks = await drv.evaluate(session, readDialogLinksExpr).catch(() => null);
    if (updatedLinks?.videoUrl || updatedLinks?.studioUrl) {
      links = {
        videoUrl: updatedLinks.videoUrl || links?.videoUrl || '',
        studioUrl: updatedLinks.studioUrl || links?.studioUrl || STUDIO_URL
      };
    }

    const doneMsg = `Uploaded "${finalTitle}" to YouTube via Chrome (${userDataDir}) as ${finalVis}.`;
    emit('done', 100, doneMsg);
    return {
      ok: true,
      status: finalVis === 'public' ? 'published' : 'saved',
      browser: 'chrome',
      browserLabel: 'Google Chrome',
      userDataDir,
      video,
      title: finalTitle,
      visibility: finalVis,
      madeForKids: isKids,
      videoUrl: links?.videoUrl || '',
      studioUrl: links?.studioUrl || STUDIO_URL
    };
  });
}

/** Human-readable tool summary for MCP responses. */
export function formatYoutubeUploadResult(res) {
  const dir = res.userDataDir || resolveYoutubeChromeUserDataDir();
  const lines = [
    res.status === 'draft'
      ? `Prepared YouTube upload as a draft (not published) via Chrome (${dir}).`
      : `Uploaded video to YouTube via Chrome (${dir}).`,
    `Title: ${res.title}`,
    `File: ${res.video.path}`,
    `Visibility: ${res.visibility}`,
    `Audience: ${res.madeForKids ? 'Made for kids' : 'Not made for kids'}`
  ];
  if (res.videoUrl) lines.push(`Video URL: ${res.videoUrl}`);
  if (res.studioUrl) lines.push(`YouTube Studio: ${res.studioUrl}`);
  return lines.join('\n');
}
