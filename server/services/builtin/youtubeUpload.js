/**
 * Upload a video to YouTube Studio through one of the user's real signed-in
 * Google Chrome profiles.
 *
 * Security & privacy guarantees:
 * - Never reads cookies, passwords, tokens, or email addresses from Chrome.
 * - Never launches `--remote-debugging-port` against the default User Data dir.
 * - Always validates video (and optional thumbnail) paths via `resolvePath()`
 *   when running inside a conversation policy context.
 * - Defaults visibility to `private` and `made_for_kids` to `false`.
 * - Never kills the user's Chrome process on completion, error, or cancellation.
 */
import fs from 'node:fs';
import path from 'node:path';
import { PolicyError, resolvePath, hasPolicyContext } from './policy.js';
import {
  listBrowserProfiles,
  resolveBrowserProfile,
  checkRemoteDebuggingStatus,
  openBrowserProfile,
  attachBrowser,
  getAttachedInfo,
  listTargets,
  withPage,
  evaluate,
  waitForReady
} from './cdp.js';

export const YOUTUBE_VISIBILITIES = ['private', 'unlisted', 'public'];
const VIDEO_EXTS = new Set(['.mp4', '.m4v', '.webm', '.mov', '.mkv', '.avi']);
const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp']);
const MAX_TITLE_CHARS = 100;
const MAX_DESC_CHARS = 5000;
const STUDIO_URL = 'https://studio.youtube.com/';
const DEBUG_URL = 'chrome://inspect/#remote-debugging';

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
    listBrowserProfiles: () => listBrowserProfiles('chrome'),
    resolveBrowserProfile: (q) => resolveBrowserProfile('chrome', q),
    checkRemoteDebuggingStatus: () => checkRemoteDebuggingStatus('chrome'),
    openBrowserProfile: (profileDir, url) => openBrowserProfile('chrome', profileDir, url),
    attachBrowser: () => attachBrowser('chrome'),
    getAttachedInfo: () => getAttachedInfo('chrome'),
    listTargets: (target) => listTargets(target),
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

/** Return Chrome profiles + live remote debugging status for the UI / tool. */
export async function getYoutubeProfilesStatus(driver = defaultDriver()) {
  const info = driver.listBrowserProfiles();
  const dbg = await driver.checkRemoteDebuggingStatus();
  return {
    userDataDir: info.userDataDir,
    customUserDataDir: info.customUserDataDir,
    lastUsed: info.lastUsed,
    profiles: info.profiles,
    remoteDebugging: Boolean(dbg?.active),
    remoteDebuggingStale: Boolean(dbg?.stale),
    remoteDebuggingPort: dbg?.port || null,
    attached: Boolean(info.attached),
    attachedPort: info.attachedPort || null
  };
}

/** Parse a user's interactive profile picker answer like "Work (Profile 8)" back into a profile selector. */
export function extractProfileChoice(rawAnswer, profiles = []) {
  const ans = str(rawAnswer).trim();
  if (!ans) return '';
  // Match exact "Name (Dir)" label produced by buildProfileQuestion().
  for (const p of profiles) {
    const label = `${p.name} (${p.dir})`;
    if (ans.toLowerCase() === label.toLowerCase()) return p.dir;
  }
  const parenMatch = /\(([^()]+)\)\s*$/.exec(ans);
  if (parenMatch) {
    const inside = parenMatch[1].trim();
    const hit = profiles.find((p) => p.dir.toLowerCase() === inside.toLowerCase());
    if (hit) return hit.dir;
  }
  return ans;
}

/** Build the interactive `ask_question` payload listing Chrome profiles (never leaks emails). */
export function buildProfileQuestion(profiles, { videoName = '', visibility = 'private' } = {}) {
  const options = profiles.map((p) => {
    const parts = [p.signedIn ? 'Signed in' : 'Not signed in'];
    if (p.lastUsed) parts.push('last used');
    return {
      label: `${p.name} (${p.dir})`,
      description: parts.join(' · ')
    };
  });
  const detail = videoName ? ` to upload "${videoName}" (${visibility})` : ' for YouTube upload';
  return [
    {
      id: 'youtube_chrome_profile',
      header: 'Select Chrome Profile',
      question: `Which signed-in Chrome profile should be used${detail}?`,
      options,
      multiSelect: false
    }
  ];
}

/** Open Chrome's remote debugging page or YouTube Studio in a chosen real profile. */
export function openChromeForYoutube(profileQuery, target = 'debug', driver = defaultDriver()) {
  const url = target === 'studio' ? STUDIO_URL : DEBUG_URL;
  return driver.openBrowserProfile(profileQuery, url);
}

/* ─────────────────── Shadow-DOM helpers run inside YouTube Studio ─────────────────── */

const SHADOW_HELPERS_JS = `
  const _allEls = (root = document, out = [], seen = new Set()) => {
    if (!root || seen.has(root)) return out;
    seen.add(root);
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
  const _queryShadow = (selectors, root = document) => {
    const els = _allEls(root);
    for (const sel of selectors) {
      for (const el of els) {
        try { if (el.matches && el.matches(sel)) return el; } catch {}
      }
    }
    return null;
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
`;

function findFileInputExpr(kind = 'video') {
  if (kind === 'thumbnail') {
    return `(() => {
      ${SHADOW_HELPERS_JS}
      const els = _allEls(document);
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

async function waitForPageState(driver, session, checkFnExpr, { timeoutMs = 20000, intervalMs = 400, signal } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    checkAborted(signal);
    const val = await driver.evaluate(session, checkFnExpr).catch(() => null);
    if (val) return val;
    await sleepAbortable(intervalMs, signal);
  }
  return null;
}

/**
 * Execute the full YouTube Studio upload flow via CDP.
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
  onProgress = () => {},
  signal,
  driver = defaultDriver()
} = {}) {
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

  if (!str(profile).trim()) {
    throw new PolicyError('A Chrome profile must be selected before uploading to YouTube.');
  }
  const { profile: chosen } = driver.resolveBrowserProfile(profile);

  emit('checking', 5, `Checking Chrome remote debugging for profile "${chosen.name}" (${chosen.dir})…`);
  const dbg = await driver.checkRemoteDebuggingStatus();
  if (!dbg?.active) {
    try {
      driver.openBrowserProfile(chosen.dir, DEBUG_URL);
    } catch { /* ignore launch errors and still report instructions */ }
    if (dbg?.stale) {
      throw new PolicyError(
        `Chrome remote debugging is not reachable (stale DevToolsActivePort ${dbg.port}). ` +
          'Close all Chrome windows, reopen Chrome normally (without --remote-debugging-port on the default User Data dir), ' +
          `enable remote debugging at ${DEBUG_URL}, then retry the upload.`
      );
    }
    throw new PolicyError(
      `Remote debugging is not enabled in Chrome. Opened ${DEBUG_URL} in profile "${chosen.name}" (${chosen.dir}). ` +
        'Enable remote debugging there, then retry the upload and click Allow when Chrome prompts.'
    );
  }

  checkAborted(signal);
  emit('attaching', 10, 'Connecting to Chrome (click Allow if Chrome prompts for remote debugging)…');
  const attachedInfo = await driver.attachBrowser();

  checkAborted(signal);
  emit('opening_profile', 18, `Opening YouTube Studio in profile "${chosen.name}" (${chosen.dir})…`);
  const beforeTargets = await driver.listTargets(attachedInfo).catch(() => []);
  const beforeIds = new Set(beforeTargets.map((t) => t.id));
  driver.openBrowserProfile(chosen.dir, STUDIO_URL);

  // Wait for the newly launched YouTube Studio (or Google sign-in) tab in the selected profile.
  let targetTab = null;
  const tabDeadline = Date.now() + 12000;
  while (Date.now() < tabDeadline && !targetTab) {
    checkAborted(signal);
    const targets = await driver.listTargets(attachedInfo).catch(() => []);
    const pages = targets.filter((t) => t.type === 'page');
    targetTab =
      pages.find((t) => !beforeIds.has(t.id) && /studio\.youtube\.com|accounts\.google\.com/i.test(t.url || '')) ||
      pages.find((t) => !beforeIds.has(t.id) && /^https?:/i.test(t.url || '')) ||
      pages.find((t) => !beforeIds.has(t.id));
    if (!targetTab) await sleepAbortable(350, signal);
  }
  if (!targetTab) {
    const targets = await driver.listTargets(attachedInfo).catch(() => []);
    targetTab = targets.find((t) => t.type === 'page' && /studio\.youtube\.com/i.test(t.url || '')) || null;
  }
  if (!targetTab) {
    throw new PolicyError(
      `Could not find the YouTube Studio tab after opening profile "${chosen.name}" (${chosen.dir}). ` +
        'Make sure Chrome opened the window and try again.'
    );
  }

  return driver.withPage(attachedInfo, targetTab.id, async (session) => {
    checkAborted(signal);
    emit('loading_studio', 25, 'Waiting for YouTube Studio to load…');
    await driver.waitForReady(session, 20000).catch(() => {});

    // Check sign-in / channel state.
    const pageInfo = await waitForPageState(
      driver,
      session,
      `(() => {
        const href = String(location.href || '');
        const text = String(document.body?.innerText || '').slice(0, 4000);
        if (/accounts\\.google\\.com|ServiceLogin/i.test(href)) return { state: 'signin', url: href };
        if (/studio\\.youtube\\.com/i.test(href) && (document.readyState === 'complete' || text.length > 40)) {
          return { state: 'studio', url: href, title: document.title || '', hasCreateChannel: /create a channel/i.test(text) };
        }
        return null;
      })()`,
      { timeoutMs: 20000, intervalMs: 500, signal }
    );

    if (pageInfo?.state === 'signin') {
      throw new PolicyError(
        `Profile "${chosen.name}" (${chosen.dir}) is not signed in to YouTube Studio (Google sign-in page shown). ` +
          'Please sign in directly in that Chrome window (never share your password here), then retry.'
      );
    }
    if (pageInfo?.hasCreateChannel) {
      throw new PolicyError(
        `Profile "${chosen.name}" (${chosen.dir}) does not have a YouTube channel yet ("Create a channel" screen shown). ` +
          'Create or select a channel in Chrome, then retry.'
      );
    }

    // Open the upload dialog if the file input isn't already present.
    checkAborted(signal);
    emit('opening_upload', 35, 'Opening YouTube Studio upload dialog…');
    let hasInput = await driver.evaluate(session, `!!(${findFileInputExpr('video')})`).catch(() => false);
    if (!hasInput) {
      const clickedCreate = await driver.evaluate(
        session,
        `(() => {
          ${SHADOW_HELPERS_JS}
          const btn =
            _queryShadow(['#upload-icon', 'ytcp-icon-button#upload-icon', '#create-icon', 'ytcp-button#create-icon']) ||
            _findByText(['upload videos', 'create'], ['button', 'ytcp-button', '[role=button]', 'a']);
          if (!btn) return { ok: false };
          btn.click();
          return { ok: true, label: _norm(btn.innerText || btn.getAttribute('aria-label') || btn.id) };
        })()`
      ).catch(() => ({ ok: false }));

      if (clickedCreate?.ok) {
        await sleepAbortable(700, signal);
        // If "Create" opened a menu, click "Upload videos".
        hasInput = await driver.evaluate(session, `!!(${findFileInputExpr('video')})`).catch(() => false);
        if (!hasInput) {
          await driver.evaluate(
            session,
            `(() => {
              ${SHADOW_HELPERS_JS}
              const item =
                _queryShadow(['#text-item-0', 'tp-yt-paper-item#text-item-0']) ||
                _findByText(['upload videos', 'upload video'], ['tp-yt-paper-item', '[role=menuitem]', 'a', 'button', 'div']);
              if (!item) return false;
              item.click();
              return true;
            })()`
          ).catch(() => false);
        }
      }
      hasInput = await waitForPageState(
        driver,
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
    emit('uploading_file', 48, `Selecting video file "${video.name}"…`);
    const attachedFile = await setFileInputViaCdp(session, 'video', video.path);
    if (!attachedFile) {
      throw new PolicyError('Failed to set the video file on YouTube Studio\'s upload input.');
    }

    // Wait for the Details step to appear.
    emit('filling_details', 60, 'Waiting for video details form…');
    const detailsReady = await waitForPageState(
      driver,
      session,
      `(() => {
        ${SHADOW_HELPERS_JS}
        return !!_queryShadow([
          '#title-textarea #textbox',
          'ytcp-social-suggestions-textbox#title-textarea #textbox',
          'ytcp-mention-textbox[label*="Title"] #textbox',
          '#textbox[aria-label*="title" i]',
          'input[name="title"]'
        ]);
      })()`,
      { timeoutMs: 30000, intervalMs: 500, signal }
    );
    if (!detailsReady) {
      throw new PolicyError('Timed out waiting for YouTube Studio video details form after selecting the file.');
    }

    // Fill Title.
    checkAborted(signal);
    emit('filling_details', 66, `Setting title: "${finalTitle}"…`);
    const titleOk = await driver.evaluate(
      session,
      `(() => {
        ${SHADOW_HELPERS_JS}
        const el = _queryShadow([
          '#title-textarea #textbox',
          'ytcp-social-suggestions-textbox#title-textarea #textbox',
          'ytcp-mention-textbox[label*="Title"] #textbox',
          '#textbox[aria-label*="title" i]',
          'input[name="title"]'
        ]);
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
      emit('filling_details', 70, 'Setting video description…');
      await driver.evaluate(
        session,
        `(() => {
          ${SHADOW_HELPERS_JS}
          const el = _queryShadow([
            '#description-textarea #textbox',
            'ytcp-social-suggestions-textbox#description-textarea #textbox',
            'ytcp-mention-textbox[label*="Description"] #textbox',
            '#textbox[aria-label*="Tell viewers" i]',
            'textarea[name="description"]'
          ]);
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
      emit('uploading_thumbnail', 73, `Setting custom thumbnail "${thumbnail.name}"…`);
      await setFileInputViaCdp(session, 'thumbnail', thumbnail.path).catch(() => false);
    }

    // Select Audience ("made for kids").
    checkAborted(signal);
    emit('filling_details', 76, isKids ? 'Setting audience: Made for kids…' : 'Setting audience: Not made for kids…');
    const radioName = isKids ? 'VIDEO_MADE_FOR_KIDS_MFK' : 'VIDEO_MADE_FOR_KIDS_NOT_MFK';
    const kidsLabel = isKids ? "yes, it's made for kids" : "no, it's not made for kids";
    await driver.evaluate(
      session,
      `(() => {
        ${SHADOW_HELPERS_JS}
        const el =
          _queryShadow(['tp-yt-paper-radio-button[name="${radioName}"]', 'input[name="madeForKids"][value="${isKids ? 'yes' : 'no'}"]']) ||
          _findByText([${JSON.stringify(kidsLabel)}], ['tp-yt-paper-radio-button', 'label', '[role=radio]']);
        if (!el) return false;
        el.scrollIntoView?.({ block: 'center' });
        el.click();
        return true;
      })()`
    ).catch(() => false);

    // Optional tags (inside "Show more").
    if (finalTags.length) {
      checkAborted(signal);
      emit('filling_details', 79, `Adding ${finalTags.length} tag(s)…`);
      await driver.evaluate(
        session,
        `(() => {
          ${SHADOW_HELPERS_JS}
          const more =
            _queryShadow(['#toggle-button']) ||
            _findByText(['show more'], ['button', 'ytcp-button', '[role=button]']);
          if (more && /show more/i.test(more.innerText || more.textContent || '')) more.click();
          return true;
        })()`
      ).catch(() => false);
      await sleepAbortable(350, signal);
      await driver.evaluate(
        session,
        `(() => {
          ${SHADOW_HELPERS_JS}
          const inp = _queryShadow([
            'input[aria-label*="Tags" i]',
            'input[placeholder*="Add tag" i]',
            '#tags-container input#text-input',
            'ytcp-form-input-container#tags-container input'
          ]);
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
      const el = _queryShadow([
        'tp-yt-paper-radio-button[name="${visRadioName}"]',
        'input[name="visibility"][value="${finalVis}"]'
      ]);
      return _isVisible(el);
    })()`;

    emit('advancing', 84, 'Advancing to Visibility step…');
    for (let step = 0; step < 5; step++) {
      checkAborted(signal);
      if (await driver.evaluate(session, isVisStepExpr).catch(() => false)) break;
      const clickedNext = await driver.evaluate(
        session,
        `(() => {
          ${SHADOW_HELPERS_JS}
          const btn =
            _queryShadow(['#next-button', 'ytcp-button#next-button']) ||
            _findByText(['next'], ['button', 'ytcp-button', '[role=button]']);
          if (!btn || btn.disabled || btn.getAttribute('disabled') !== null) return false;
          btn.click();
          return true;
        })()`
      ).catch(() => false);
      if (!clickedNext) {
        await sleepAbortable(600, signal);
        continue;
      }
      await sleepAbortable(600, signal);
    }

    const visReady = await waitForPageState(driver, session, isVisStepExpr, { timeoutMs: 12000, intervalMs: 400, signal });
    if (!visReady) {
      throw new PolicyError('Could not reach the Visibility step in YouTube Studio.');
    }

    // Select Visibility (defaults to PRIVATE).
    checkAborted(signal);
    emit('setting_visibility', 90, `Setting visibility to ${finalVis}…`);
    await driver.evaluate(
      session,
      `(() => {
        ${SHADOW_HELPERS_JS}
        const el =
          _queryShadow(['tp-yt-paper-radio-button[name="${visRadioName}"]', 'input[name="visibility"][value="${finalVis}"]']) ||
          _findByText([${JSON.stringify(finalVis)}], ['tp-yt-paper-radio-button', 'label', '[role=radio]']);
        if (!el) return false;
        el.scrollIntoView?.({ block: 'center' });
        el.click();
        return true;
      })()`
    );

    const readLinksExpr = `(() => {
      ${SHADOW_HELPERS_JS}
      const links = _allEls(document)
        .filter((el) => el.tagName === 'A' && el.href)
        .map((el) => el.href);
      const videoUrl =
        links.find((h) => /youtu\\.be\\/[A-Za-z0-9_-]{6,}/i.test(h)) ||
        links.find((h) => /youtube\\.com\\/watch\\?v=[A-Za-z0-9_-]{6,}/i.test(h)) ||
        '';
      const studioUrl =
        links.find((h) => /studio\\.youtube\\.com\\/video\\/[A-Za-z0-9_-]{6,}/i.test(h)) ||
        location.href ||
        '';
      return { videoUrl, studioUrl };
    })()`;

    let links = await driver.evaluate(session, readLinksExpr).catch(() => ({ videoUrl: '', studioUrl: '' }));

    if (draftOnly) {
      emit('done', 100, 'Prepared as draft in YouTube Studio (not saved/published).');
      return {
        ok: true,
        status: 'draft',
        profile: chosen,
        video,
        title: finalTitle,
        visibility: finalVis,
        madeForKids: isKids,
        videoUrl: links?.videoUrl || '',
        studioUrl: links?.studioUrl || STUDIO_URL
      };
    }

    // Wait briefly until Save/Publish button is enabled, then click it.
    checkAborted(signal);
    emit('saving', 94, `Saving video as ${finalVis}…`);
    const canSave = await waitForPageState(
      driver,
      session,
      `(() => {
        ${SHADOW_HELPERS_JS}
        const btn =
          _queryShadow(['#done-button', 'ytcp-button#done-button']) ||
          _findByText(['save', 'publish'], ['button', 'ytcp-button', '[role=button]']);
        if (!btn || btn.disabled || btn.getAttribute('disabled') !== null) return false;
        btn.click();
        return true;
      })()`,
      { timeoutMs: 30000, intervalMs: 500, signal }
    );

    if (!canSave) {
      throw new PolicyError(
        'The YouTube Studio Save/Publish button did not become enabled in time. ' +
          'Check the open Chrome window to finish saving manually.'
      );
    }

    // Wait briefly for confirmation / share dialog to expose the final URL.
    await sleepAbortable(1200, signal);
    const updatedLinks = await driver.evaluate(session, readLinksExpr).catch(() => null);
    if (updatedLinks?.videoUrl || updatedLinks?.studioUrl) {
      links = {
        videoUrl: updatedLinks.videoUrl || links?.videoUrl || '',
        studioUrl: updatedLinks.studioUrl || links?.studioUrl || STUDIO_URL
      };
    }

    const doneMsg = `Uploaded "${finalTitle}" to YouTube via profile "${chosen.name}" (${chosen.dir}) as ${finalVis}.`;
    emit('done', 100, doneMsg);
    return {
      ok: true,
      status: finalVis === 'public' ? 'published' : 'saved',
      profile: chosen,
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
  const lines = [
    res.status === 'draft'
      ? `Prepared YouTube upload as a draft (not published) in profile "${res.profile.name}" (${res.profile.dir}).`
      : `Uploaded video to YouTube via Chrome profile "${res.profile.name}" (${res.profile.dir}).`,
    `Title: ${res.title}`,
    `File: ${res.video.path}`,
    `Visibility: ${res.visibility}`,
    `Audience: ${res.madeForKids ? 'Made for kids' : 'Not made for kids'}`
  ];
  if (res.videoUrl) lines.push(`Video URL: ${res.videoUrl}`);
  if (res.studioUrl) lines.push(`YouTube Studio: ${res.studioUrl}`);
  return lines.join('\n');
}
