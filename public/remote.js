/* ───────────────────────── Remote Desktop & Screenshots Modal ───────────────────────── */
const rdUi = {
  tab: 'desktop',
  supported: true,
  unlocked: null,
  lockScreenAccess: false,
  viaService: false,
  sasAvailable: false,
  status: null,
  screens: [],
  streaming: false,
  streamMode: 'mjpeg',
  wasStreamingBeforeHide: false,
  controlling: false,
  touchpad: false,
  fullscreen: false,
  kbOpen: false,
  cursorX: null,
  cursorY: null,
  zoom: 1,
  streamAbort: null,
  streamTimer: null,
  lockPollTimer: null,
  windowPollTimer: null,
  windowSelectOpen: false,
  windows: [],
  activeHandle: 0,
  countdownTimer: null,
  lastObjectUrl: null,
  frameMeta: null,
  fpsSamples: [],
  screenshots: [],
  selectedShot: null,
  confirmDeleteShot: null,
  confirmDeleteTimer: null,
  dragMoveTimer: null,
  lastMoveSentAt: 0,
  moveInFlight: false,
  pendingMove: null,
  moveTimer: null,
  lastWheelSentAt: 0,
  pointerDown: false,
  touchState: {
    pointers: new Map(),
    startAt: 0,
    maxPointers: 0,
    moved: false,
    twoMode: null,
    startPinchDist: 0,
    startZoom: 1,
    startTwoX: 0,
    startTwoY: 0,
    lastX: 0,
    lastY: 0,
    lastTwoX: 0,
    lastTwoY: 0,
    scrollAccumX: 0,
    scrollAccumY: 0,
    dragHolding: false,
    lastTapAt: 0,
    tapTimer: null
  }
};

function fmtShotBytes(bytes) {
  const n = Number(bytes || 0);
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

function setRdBanner(msg, kind = '') {
  const b = $('#rd-banner');
  if (!b) return;
  if (!msg) {
    b.className = 'rd-banner hidden';
    b.textContent = '';
    return;
  }
  b.className = `rd-banner${kind ? ` ${kind}` : ''}`;
  b.textContent = msg;
}

function revokeRdFrameUrl() {
  if (rdUi.lastObjectUrl) {
    try { URL.revokeObjectURL(rdUi.lastObjectUrl); } catch { /* ignore */ }
    rdUi.lastObjectUrl = null;
  }
}

function clearRdFrameDisplay() {
  revokeRdFrameUrl();
  rdUi.frameMeta = null;
  rdUi.cursorX = null;
  rdUi.cursorY = null;
  rdUi.zoom = 1;
  syncRdZoomButtons();
  const img = $('#rd-screen-img');
  if (img) {
    img.removeAttribute('src');
    img.style.transform = '';
    img.style.width = '';
    img.style.height = '';
    img.classList.add('hidden');
  }
  $('#rd-cursor-dot')?.classList.add('hidden');
  $('#rd-pad-hint')?.classList.add('hidden');
  $('#rd-stage-placeholder')?.classList.remove('hidden');
}

function stopRdWindowPoll() {
  if (rdUi.windowPollTimer) {
    clearInterval(rdUi.windowPollTimer);
    rdUi.windowPollTimer = null;
  }
}

function canViewRd() {
  return rdUi.unlocked === true || rdUi.lockScreenAccess === true;
}

function startRdWindowPoll() {
  stopRdWindowPoll();
  rdUi.windowPollTimer = setInterval(() => {
    const dlg = $('#dlg-remote-desktop');
    if (!dlg?.open || document.visibilityState === 'hidden') return;
    if (!canViewRd() || rdUi.tab !== 'desktop' || rdUi.windowSelectOpen) return;
    // Skip background window-list polling during active mouse movement so input stays snappy.
    if (performance.now() - rdUi.lastMoveSentAt < 800) return;
    refreshRdWindows({ silent: true });
  }, 2500);
}

function renderRdWindowSelect() {
  const sel = $('#rd-window-select');
  if (!sel || rdUi.windowSelectOpen) return;
  const list = Array.isArray(rdUi.windows) ? rdUi.windows : [];
  sel.innerHTML = '';
  if (!list.length) {
    sel.append(el('option', { value: '' }, rdUi.unlocked === true ? 'No open windows' : 'Windows…'));
    return;
  }
  const activeStr = rdUi.activeHandle ? String(rdUi.activeHandle) : '';
  let matched = false;
  for (const w of list) {
    const hStr = String(w.handle);
    const full = w.process ? `${w.process} — ${w.title}` : w.title;
    const label = full.length > 52 ? `${full.slice(0, 51)}…` : full;
    const prefix = w.minimized ? '[_] ' : '';
    const opt = el('option', { value: hStr, title: full }, `${prefix}${label}`);
    if (hStr === activeStr) { opt.selected = true; matched = true; }
    sel.append(opt);
  }
  if (!matched) {
    const ph = el('option', { value: '' }, 'Switch window…');
    ph.selected = true;
    sel.prepend(ph);
  }
}

async function refreshRdWindows({ silent = true } = {}) {
  if (!canViewRd() || rdUi.windowSelectOpen) return;
  if (rdUi.lockScreenAccess && !rdUi.unlocked) return;
  try {
    const data = await api('/remote/windows');
    rdUi.windows = Array.isArray(data?.windows) ? data.windows : [];
    rdUi.activeHandle = Number(data?.activeHandle || 0);
    renderRdWindowSelect();
    if (rdUi.streaming && rdUi.streamMode === 'mjpeg' && data?.stream?.active) {
      const s = data.stream;
      const stats = $('#rd-stats');
      const img = $('#rd-screen-img');
      const w = s.width || img?.naturalWidth || 0;
      const h = s.height || img?.naturalHeight || 0;
      if (stats && w && h) {
        const kb = s.avgBytes ? ` · ${Math.round(s.avgBytes / 1024)} KB` : '';
        stats.textContent = `${w}×${h} · ${s.fps.toFixed(1)} fps${kb} · ddagrab`;
      }
      if (rdUi.frameMeta && w && h) {
        rdUi.frameMeta.width = w;
        rdUi.frameMeta.height = h;
        renderRdCursorDot();
      }
    }
  } catch (e) {
    if (e.status === 423 || e.data?.code === 'desktop_locked') {
      handleRdLockedError(e);
    } else if (!silent) {
      toast(e.message, true);
    }
  }
}

async function focusRdWindowFromSelect(handle) {
  const h = Number(handle);
  if (!Number.isSafeInteger(h) || h <= 0 || rdUi.unlocked !== true) return;
  try {
    const res = await api('/remote/windows/focus', { method: 'POST', body: { handle: h } });
    rdUi.activeHandle = Number(res.activeHandle || h);
    renderRdWindowSelect();
    if (res.focused === false) {
      toast('Windows kept another window in front.', true);
    }
  } catch (e) {
    if (e.status === 423 || e.data?.code === 'desktop_locked') {
      handleRdLockedError(e);
    } else {
      toast(e.message, true);
      refreshRdWindows({ silent: true });
    }
  }
}

function stopRdLockPoll() {
  if (rdUi.lockPollTimer) {
    clearInterval(rdUi.lockPollTimer);
    rdUi.lockPollTimer = null;
  }
}

function startRdLockPoll() {
  stopRdLockPoll();
  rdUi.lockPollTimer = setInterval(() => {
    const dlg = $('#dlg-remote-desktop');
    if (!dlg?.open || document.visibilityState === 'hidden') return;
    if (!canViewRd()) {
      refreshRdStatus({ fresh: true, silent: true });
    }
  }, 2000);
}

function stopRdStream({ releaseWorker = false } = {}) {
  const wasMjpeg = rdUi.streamMode === 'mjpeg' && rdUi.streaming;
  rdUi.streaming = false;
  if (rdUi.streamTimer) {
    clearTimeout(rdUi.streamTimer);
    rdUi.streamTimer = null;
  }
  if (rdUi.streamAbort) {
    try { rdUi.streamAbort.abort(); } catch { /* ignore */ }
    rdUi.streamAbort = null;
  }
  const img = $('#rd-screen-img');
  if (img && (wasMjpeg || rdUi.streamMode === 'mjpeg')) {
    img.onload = null;
    img.onerror = null;
    if (img.getAttribute('src')?.startsWith('/api/remote/stream')) {
      img.removeAttribute('src');
    }
  }
  const btn = $('#btn-rd-stream-toggle');
  if (btn) {
    btn.textContent = '▶ Start live';
    btn.classList.add('btn-primary');
  }
  const stats = $('#rd-stats');
  if (stats && rdUi.unlocked === true) stats.textContent = 'Paused';
  if (wasMjpeg) {
    fetch('/api/remote/stream/stop', { method: 'POST', credentials: 'same-origin' }).catch(() => {});
  }
  if (releaseWorker) {
    fetch('/api/remote/stop', { method: 'POST', credentials: 'same-origin' }).catch(() => {});
  }
}

function resetRdTouchState() {
  const ts = rdUi.touchState;
  if (ts.tapTimer) {
    clearTimeout(ts.tapTimer);
    ts.tapTimer = null;
  }
  if (ts.dragHolding && rdUi.controlling && rdUi.unlocked === true && rdUi.cursorX != null) {
    sendRdInput({ action: 'mouseup', x: rdUi.cursorX, y: rdUi.cursorY, button: 'left' });
  }
  ts.pointers.clear();
  ts.maxPointers = 0;
  ts.moved = false;
  ts.twoMode = null;
  ts.startPinchDist = 0;
  ts.dragHolding = false;
  ts.scrollAccumX = 0;
  ts.scrollAccumY = 0;
}

function syncRdZoomButtons() {
  const z = rdUi.zoom;
  const presets = [1, 1.2, 1.5, 1.75, 2];
  let closest = 1;
  let best = Infinity;
  for (const n of presets) {
    const d = Math.abs(z - n);
    if (d < best) { best = d; closest = n; }
  }
  for (const b of document.querySelectorAll('.rd-zoom-btn')) {
    const val = Number(b.dataset.zoom || 1);
    const active = val === closest;
    b.setAttribute('aria-pressed', active ? 'true' : 'false');
    b.textContent = (active && Math.abs(z - val) >= 0.04) ? `${z.toFixed(1)}x` : `${val}x`;
  }
}

function setRdZoom(nextZoom) {
  const clamped = Math.max(1, Math.min(4, Number(nextZoom) || 1));
  rdUi.zoom = Math.round(clamped * 100) / 100;
  if (rdUi.frameMeta) ensureRdCursor();
  syncRdZoomButtons();
  renderRdCursorDot();
}

function ensureRdCursor() {
  const meta = rdUi.frameMeta;
  if (!meta || !meta.srcWidth || !meta.srcHeight) return null;
  if (
    rdUi.cursorX == null || rdUi.cursorY == null ||
    rdUi.cursorX < meta.srcX || rdUi.cursorX >= meta.srcX + meta.srcWidth ||
    rdUi.cursorY < meta.srcY || rdUi.cursorY >= meta.srcY + meta.srcHeight
  ) {
    rdUi.cursorX = Math.round(meta.srcX + meta.srcWidth / 2);
    rdUi.cursorY = Math.round(meta.srcY + meta.srcHeight / 2);
  }
  return { x: rdUi.cursorX, y: rdUi.cursorY };
}

function setRdTouchpad(on) {
  rdUi.touchpad = !!on;
  const btn = $('#btn-rd-touch-mode');
  if (btn) {
    btn.setAttribute('aria-pressed', rdUi.touchpad ? 'true' : 'false');
    btn.textContent = rdUi.touchpad ? '✋ Touch: Pad' : '✋ Touch: Direct';
    btn.title = rdUi.touchpad
      ? 'Touchpad mode (whole screen acts like a trackpad)'
      : 'Direct mode (tap directly where you want to click)';
  }
  $('#rd-stage')?.classList.toggle('is-touchpad', rdUi.touchpad);
  if (!rdUi.touchpad) resetRdTouchState();
  renderRdCursorDot();
}

function clearRdPendingMove() {
  rdUi.pendingMove = null;
  if (rdUi.moveTimer) {
    clearTimeout(rdUi.moveTimer);
    rdUi.moveTimer = null;
  }
}

function setRdControl(on) {
  const next = !!on && canViewRd();
  if (!next) {
    clearRdPendingMove();
    resetRdTouchState();
  }
  rdUi.controlling = next;
  const btn = $('#btn-rd-control-toggle');
  if (btn) {
    btn.textContent = rdUi.controlling ? '🖱️ Control: On' : '🖱️ Control: Off';
    btn.setAttribute('aria-pressed', rdUi.controlling ? 'true' : 'false');
  }
  const fsBtn = $('#btn-rd-fs-control');
  if (fsBtn) {
    fsBtn.setAttribute('aria-pressed', rdUi.controlling ? 'true' : 'false');
    fsBtn.title = rdUi.controlling ? 'Control is On (tap to pause)' : 'Control is Off (tap to enable)';
    const lbl = fsBtn.querySelector('.rd-mob-hide');
    if (lbl) lbl.textContent = rdUi.controlling ? ' Control: On' : ' Control: Off';
  }
  $('#rd-stage')?.classList.toggle('is-controlling', rdUi.controlling);
  const bar = $('#rd-keys-bar');
  if (bar) {
    bar.classList.toggle('is-disabled', !rdUi.controlling);
    for (const c of bar.querySelectorAll('button, input')) {
      if (c.classList.contains('rd-always-enabled')) {
        c.disabled = !canViewRd() && c.id !== 'btn-rd-exit-fs';
      } else {
        c.disabled = !rdUi.controlling;
      }
    }
  }
  renderRdCursorDot();
}

function syncRdViewport() {
  const dlg = $('#dlg-remote-desktop');
  if (!dlg || !dlg.open) return;
  const vv = window.visualViewport;
  const isMob = window.matchMedia('(max-width: 820px)').matches;
  const baseH = Math.max(window.innerHeight || 0, document.documentElement.clientHeight || 0);
  const typeFocused = document.activeElement?.id === 'rd-type-input';
  const vvShrank = !!(vv && baseH - vv.height > 100);
  const kbLikely = vvShrank || (isMob && typeFocused);
  rdUi.kbOpen = kbLikely;
  dlg.classList.toggle('is-kb-open', kbLikely);
  if (vv && (isMob || kbLikely)) {
    dlg.style.top = `${Math.max(0, Math.round(vv.offsetTop || 0))}px`;
    dlg.style.height = `${Math.round(vv.height)}px`;
    dlg.style.maxHeight = `${Math.round(vv.height)}px`;
    dlg.style.bottom = 'auto';
  } else {
    dlg.style.top = '';
    dlg.style.height = '';
    dlg.style.maxHeight = '';
    dlg.style.bottom = '';
  }
  renderRdCursorDot();
}

function clearRdViewportStyles() {
  const dlg = $('#dlg-remote-desktop');
  rdUi.kbOpen = false;
  if (!dlg) return;
  dlg.classList.remove('is-kb-open');
  dlg.style.top = '';
  dlg.style.height = '';
  dlg.style.maxHeight = '';
  dlg.style.bottom = '';
}

function setRdFullscreen(on, { syncNative = true } = {}) {
  const dlg = $('#dlg-remote-desktop');
  if (!dlg) return;
  const want = !!on && canViewRd() && rdUi.tab === 'desktop';
  rdUi.fullscreen = want;
  dlg.classList.toggle('is-rd-fullscreen', want);
  const btn = $('#btn-rd-fullscreen');
  if (btn) {
    btn.setAttribute('aria-pressed', want ? 'true' : 'false');
    btn.title = want ? 'Exit fullscreen' : 'Fullscreen remote desktop (keeps keyboard shortcuts)';
  }
  if (syncNative) {
    try {
      if (want && dlg.requestFullscreen && !document.fullscreenElement) {
        Promise.resolve(dlg.requestFullscreen()).catch(() => {});
      } else if (!want && document.fullscreenElement === dlg && document.exitFullscreen) {
        Promise.resolve(document.exitFullscreen()).catch(() => {});
      }
    } catch { /* CSS fullscreen fallback stays active */ }
  }
  requestAnimationFrame(() => syncRdViewport());
}

function populateRdMonitorSelects(screens) {
  for (const selId of ['#rd-monitor', '#rd-shot-monitor']) {
    const sel = $(selId);
    if (!sel) continue;
    const prev = sel.value || 'primary';
    sel.innerHTML = '';
    sel.append(el('option', { value: 'primary' }, 'Primary'));
    if (Array.isArray(screens) && screens.length > 1) {
      sel.append(el('option', { value: 'all' }, 'All monitors'));
    }
    (screens || []).forEach((s, i) => {
      const lbl = `${s.primary ? 'Display ' + (i + 1) + ' (Primary)' : 'Display ' + (i + 1)} · ${s.width}×${s.height}`;
      sel.append(el('option', { value: String(i) }, lbl));
    });
    if ([...sel.options].some((o) => o.value === prev)) sel.value = prev;
    else sel.value = 'primary';
  }
}

function renderRdUnlockCard(data) {
  const unlock = data?.unlock || {};
  const rdp = unlock.rdp || {};
  const reasonEl = $('#rd-unlock-reason');
  if (reasonEl && unlock.reason) reasonEl.textContent = unlock.reason;

  const metaEl = $('#rd-rdp-meta');
  const svc = data?.service || {};
  if (metaEl) {
    metaEl.innerHTML = '';
    if (rdp.osCaption) metaEl.append(el('span', { class: 'rd-tag' }, rdp.osCaption));
    if (svc.running) {
      metaEl.append(el('span', { class: `rd-tag ${svc.rdpConnected ? 'rd-tag-warn' : 'rd-tag-ok'}` },
        svc.rdpConnected
          ? `Service running · RDP connected (session ${svc.rdpSessionId})`
          : 'Service running · Ready'));
    } else {
      metaEl.append(el('span', { class: 'rd-tag rd-tag-warn' },
        svc.installed ? 'Windows Service unreachable' : 'Windows Service not installed'));
    }
    if (rdp.supportedByEdition) {
      metaEl.append(el('span', { class: `rd-tag ${rdp.enabled ? 'rd-tag-ok' : 'rd-tag-warn'}` },
        rdp.enabled ? `RDP enabled · Port ${rdp.port || 3389}` : 'RDP disabled in Windows Settings'));
      if (rdp.enabled) {
        metaEl.append(el('span', { class: 'rd-tag' }, rdp.nlaRequired ? 'NLA required' : 'NLA optional'));
      }
    } else if (data?.supported !== false) {
      metaEl.append(el('span', { class: 'rd-tag rd-tag-warn' }, 'Windows Home does not include RDP host'));
    }
  }
  const svcNote = $('#rd-service-note');
  if (svcNote) {
    if (svc.running && svc.rdpConnected) {
      svcNote.textContent = `RDP session ${svc.rdpSessionId} is connected, so lock-screen remote desktop via the Windows Service is paused. Disconnect RDP to access the console lock screen here.`;
    } else if (svc.running && svc.reason) {
      svcNote.textContent = svc.reason;
    } else if (svc.installed && svc.reason) {
      svcNote.textContent = svc.reason;
    } else {
      svcNote.textContent = 'Optional: run install-remote-service.bat as Administrator to install the Windows Service for console lock-screen remote desktop when RDP is not connected.';
    }
  }

  const addrBox = $('#rd-rdp-addresses');
  if (addrBox) {
    addrBox.innerHTML = '';
    const hosts = Array.isArray(rdp.hosts) ? rdp.hosts : [];
    const addresses = Array.isArray(rdp.addresses) ? rdp.addresses : [];
    if (rdp.enabled && hosts.length) {
      addrBox.classList.remove('hidden');
      addrBox.append(el('div', { class: 'muted', style: 'font-size:12px;' }, 'Sanctioned remote unlock via Microsoft Windows App / Remote Desktop (mstsc):'));
      hosts.forEach((h, i) => {
        const addr = addresses[i] || h;
        addrBox.append(
          el('div', { class: 'rd-rdp-row' },
            el('code', { class: 'rd-rdp-addr' }, addr),
            el('button', {
              class: 'btn sm',
              onclick: async () => {
                const ok = await copyText(addr);
                toast(ok ? `Copied ${addr}` : 'Could not copy address', !ok);
              }
            }, 'Copy'),
            el('a', {
              class: 'btn sm',
              href: `/api/remote/rdp-file?host=${encodeURIComponent(h)}`,
              download: ''
            }, '⤓ .rdp')
          )
        );
      });
    } else {
      addrBox.classList.add('hidden');
    }
  }

  const pinEl = $('#rd-pin-note');
  if (pinEl) {
    pinEl.textContent = rdp.enabled
      ? (unlock.pinNote || '')
      : rdp.supportedByEdition
        ? 'Enable Settings → System → Remote Desktop on Windows 11 to unlock remotely using mstsc / Windows App.'
        : 'Unlock the PC physically, or keep the session unlocked while unattended remote access is needed.';
  }
}

function applyRdStatusUi(data) {
  rdUi.status = data;
  rdUi.supported = data?.supported !== false;
  rdUi.unlocked = rdUi.supported ? !!data?.unlocked : false;
  rdUi.lockScreenAccess = rdUi.supported && !rdUi.unlocked && !!data?.lockScreenAccess;
  rdUi.viaService = !!data?.viaService;
  rdUi.sasAvailable = !!data?.sasAvailable;
  rdUi.screens = Array.isArray(data?.screens) ? data.screens : [];
  populateRdMonitorSelects(rdUi.screens);

  const pill = $('#rd-lock-pill');
  const quickShot = $('#btn-rd-quick-shot');
  const tabs = $('#rd-tabs');
  const lockedPanel = $('#rd-locked-panel');
  const paneDesktop = $('#rd-pane-desktop');
  const paneShots = $('#rd-pane-screenshots');
  const lockTitle = $('#rd-lock-title');
  const lockReason = $('#rd-lock-reason');
  const pollHint = $('#rd-lock-poll-hint');
  const unlockCard = $('#rd-unlock-card');
  const sasBtn = $('#btn-rd-sas');
  const winSel = $('#rd-window-select');

  if (sasBtn) sasBtn.classList.toggle('hidden', !(rdUi.lockScreenAccess && rdUi.sasAvailable));
  if (winSel) winSel.classList.toggle('hidden', rdUi.lockScreenAccess);

  if (!rdUi.supported) {
    setRdFullscreen(false);
    stopRdWindowPoll();
    stopRdStream({ releaseWorker: false });
    clearRdFrameDisplay();
    setRdControl(false);
    stopRdLockPoll();
    if (pill) { pill.className = 'rd-pill rd-pill-unsupported'; pill.textContent = 'Windows only'; }
    if (quickShot) quickShot.disabled = true;
    tabs?.classList.add('hidden');
    paneDesktop?.classList.add('hidden');
    paneShots?.classList.add('hidden');
    lockedPanel?.classList.remove('hidden');
    if (lockTitle) lockTitle.textContent = 'Windows host required';
    if (lockReason) lockReason.textContent = data?.reason || 'Remote desktop and screenshots are only supported on Windows.';
    if (pollHint) pollHint.textContent = '';
    unlockCard?.classList.add('hidden');
    return;
  }

  unlockCard?.classList.remove('hidden');
  renderRdUnlockCard(data);

  if (!rdUi.unlocked && !rdUi.lockScreenAccess) {
    setRdFullscreen(false);
    stopRdWindowPoll();
    stopRdStream({ releaseWorker: false });
    clearRdFrameDisplay();
    setRdControl(false);
    startRdLockPoll();
    if (pill) { pill.className = 'rd-pill rd-pill-locked'; pill.textContent = '🔒 Locked'; }
    if (quickShot) quickShot.disabled = true;
    tabs?.classList.add('hidden');
    paneDesktop?.classList.add('hidden');
    paneShots?.classList.add('hidden');
    lockedPanel?.classList.remove('hidden');
    if (lockTitle) lockTitle.textContent = data?.service?.rdpConnected ? 'RDP session connected' : 'PC is locked';
    if (lockReason) {
      lockReason.textContent = data?.service?.rdpConnected
        ? `RDP session ${data.service.rdpSessionId} is connected. Lock-screen remote desktop via the Windows Service is paused while RDP is active.`
        : (data?.reason || 'Remote desktop and screenshot capture are paused until Windows 11 is unlocked.');
    }
    if (pollHint) pollHint.textContent = 'Checking every 2s — this view will resume automatically once unlocked or RDP disconnects.';
    return;
  }

  // Viewable (either unlocked OR console lock screen via Windows Service with no RDP connected)!
  stopRdLockPoll();
  if (pill) {
    if (rdUi.lockScreenAccess) {
      pill.className = 'rd-pill rd-pill-service';
      pill.textContent = '🔒 Lock Screen (Service)';
    } else {
      pill.className = 'rd-pill rd-pill-unlocked';
      pill.textContent = '🟢 Unlocked';
    }
  }
  if (quickShot) quickShot.disabled = false;
  lockedPanel?.classList.add('hidden');
  tabs?.classList.remove('hidden');
  setRdControl(rdUi.controlling);
  switchRdTab(rdUi.tab, { skipStreamStop: true });
}

function switchRdTab(tab, { skipStreamStop = false } = {}) {
  rdUi.tab = tab === 'screenshots' ? 'screenshots' : 'desktop';
  const deskOn = rdUi.tab === 'desktop';
  $('#rd-tab-desktop')?.classList.toggle('active', deskOn);
  $('#rd-tab-desktop')?.setAttribute('aria-selected', deskOn ? 'true' : 'false');
  $('#rd-tab-screenshots')?.classList.toggle('active', !deskOn);
  $('#rd-tab-screenshots')?.setAttribute('aria-selected', !deskOn ? 'true' : 'false');
  if (canViewRd()) {
    $('#rd-pane-desktop')?.classList.toggle('hidden', !deskOn);
    $('#rd-pane-screenshots')?.classList.toggle('hidden', deskOn);
  }
  if (!deskOn && rdUi.fullscreen) {
    setRdFullscreen(false);
  }
  if (!deskOn && !skipStreamStop && rdUi.streaming) {
    stopRdStream({ releaseWorker: false });
  }
  if (deskOn && canViewRd()) {
    refreshRdWindows({ silent: true });
    startRdWindowPoll();
  } else {
    stopRdWindowPoll();
  }
  if (!deskOn) loadRdScreenshots();
}

async function refreshRdStatus({ fresh = true, silent = false } = {}) {
  try {
    const data = await api(`/remote/status${fresh ? '?fresh=1' : ''}`);
    applyRdStatusUi(data);
    if (!silent) setRdBanner('');
    return data;
  } catch (e) {
    if (!silent) setRdBanner(e.message, 'error');
    return null;
  }
}

function handleRdLockedError(err) {
  stopRdStream({ releaseWorker: false });
  clearRdFrameDisplay();
  setRdControl(false);
  const st = err?.data?.status || {};
  applyRdStatusUi({
    supported: true,
    unlocked: false,
    locked: true,
    lockScreenAccess: false,
    reason: st.reason || err?.message || 'PC is locked.',
    desktop: st.desktop || '',
    logon_ui: !!st.logon_ui,
    screens: [],
    service: err?.data?.service || rdUi.status?.service,
    unlock: err?.data?.unlock || rdUi.status?.unlock
  });
  setRdBanner(
    err?.data?.code === 'rdp_connected'
      ? 'RDP session connected — lock-screen service paused.'
      : 'PC locked — remote desktop and screenshot capture paused.',
    'error'
  );
}

function resolveRdMonitorBounds(monitor) {
  const screens = Array.isArray(rdUi.screens) ? rdUi.screens : [];
  if (!screens.length) return null;
  if (monitor === 'primary') return screens.find((s) => s.primary) || screens[0];
  const idx = Number(monitor);
  if (Number.isInteger(idx) && screens[idx]) return screens[idx];
  return screens[0];
}

function startRdStream({ forcePoll = false } = {}) {
  if (!canViewRd()) {
    setRdBanner('Unlock the PC (or install the Windows Service when RDP is disconnected) before starting live remote desktop.', 'error');
    return;
  }
  stopRdStream({ releaseWorker: false });
  rdUi.streaming = true;
  rdUi.fpsSamples = [];
  const btn = $('#btn-rd-stream-toggle');
  if (btn) {
    btn.textContent = '⏸ Pause';
    btn.classList.remove('btn-primary');
  }
  const monitor = $('#rd-monitor')?.value || 'primary';
  const fps = Math.max(1, Math.min(30, Number($('#rd-fps')?.value) || 20));
  const quality = Math.max(20, Math.min(95, Number($('#rd-quality')?.value) || 65));
  const maxWidth = $('#rd-max-width')?.value ?? '1280';
  const cursor = $('#rd-cursor')?.checked !== false ? '1' : '0';
  const stats = $('#rd-stats');

  // Prefer native GPU-accelerated ddagrab MJPEG push when unlocked.
  // Use the fast frame poll loop for lock-screen service mode, `all` monitors, or fallback.
  if (!forcePoll && !rdUi.lockScreenAccess && monitor !== 'all') {
    const img = $('#rd-screen-img');
    const bounds = resolveRdMonitorBounds(monitor);
    rdUi.streamMode = 'mjpeg';
    if (stats) stats.textContent = `Starting GPU stream (${fps} fps)…`;
    if (img) {
      revokeRdFrameUrl();
      img.onload = () => {
        if (!rdUi.streaming || rdUi.streamMode !== 'mjpeg') return;
        img.classList.remove('hidden');
        $('#rd-stage-placeholder')?.classList.add('hidden');
        const b = bounds || { x: 0, y: 0, width: img.naturalWidth, height: img.naturalHeight };
        rdUi.frameMeta = {
          width: img.naturalWidth,
          height: img.naturalHeight,
          srcX: Number(b.x || 0),
          srcY: Number(b.y || 0),
          srcWidth: Number(b.width || img.naturalWidth),
          srcHeight: Number(b.height || img.naturalHeight),
          monitor
        };
        ensureRdCursor();
        renderRdCursorDot();
        if (stats) stats.textContent = `${img.naturalWidth}×${img.naturalHeight} · live · ddagrab`;
      };
      img.onerror = async () => {
        if (!rdUi.streaming || rdUi.streamMode !== 'mjpeg') return;
        img.onload = null;
        img.onerror = null;
        const st = await refreshRdStatus({ fresh: true, silent: true });
        if (st && (st.unlocked || st.lockScreenAccess)) {
          startRdStream({ forcePoll: true });
        }
      };
      img.src = `/api/remote/stream?monitor=${encodeURIComponent(monitor)}&fps=${fps}&quality=${quality}&maxWidth=${encodeURIComponent(maxWidth)}&cursor=${cursor}&t=${Date.now()}`;
      return;
    }
  }

  rdUi.streamMode = 'poll';
  if (stats) stats.textContent = 'Connecting…';
  pullNextRdFrame();
}

async function pullNextRdFrame() {
  if (!rdUi.streaming) return;
  const dlg = $('#dlg-remote-desktop');
  if (!dlg?.open || document.visibilityState === 'hidden' || rdUi.tab !== 'desktop') {
    stopRdStream({ releaseWorker: false });
    return;
  }

  const monitor = $('#rd-monitor')?.value || 'primary';
  const fps = Math.max(1, Math.min(30, Number($('#rd-fps')?.value) || 20));
  const quality = Math.max(20, Math.min(95, Number($('#rd-quality')?.value) || 65));
  const maxWidth = $('#rd-max-width')?.value ?? '1280';
  const cursor = $('#rd-cursor')?.checked !== false ? '1' : '0';
  const intervalMs = Math.round(1000 / fps);

  const ac = new AbortController();
  rdUi.streamAbort = ac;
  const t0 = performance.now();

  try {
    const res = await fetch(
      `/api/remote/frame?monitor=${encodeURIComponent(monitor)}&quality=${quality}&maxWidth=${encodeURIComponent(maxWidth)}&cursor=${cursor}&t=${Date.now()}`,
      { signal: ac.signal, credentials: 'same-origin', cache: 'no-store' }
    );
    if (!rdUi.streaming) return;
    if (res.status === 401) {
      stopRdStream({ releaseWorker: false });
      showLogin();
      return;
    }
    if (res.status === 423) {
      const data = await res.json().catch(() => ({}));
      handleRdLockedError({ message: data.error, data });
      return;
    }
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      throw new Error(data.error || `Frame failed (${res.status})`);
    }
    const blob = await res.blob();
    if (!rdUi.streaming) return;
    const elapsed = Math.round(performance.now() - t0);
    const meta = {
      width: Number(res.headers.get('X-RD-Width') || 0),
      height: Number(res.headers.get('X-RD-Height') || 0),
      srcX: Number(res.headers.get('X-RD-Src-X') || 0),
      srcY: Number(res.headers.get('X-RD-Src-Y') || 0),
      srcWidth: Number(res.headers.get('X-RD-Src-W') || 0),
      srcHeight: Number(res.headers.get('X-RD-Src-H') || 0),
      monitor: res.headers.get('X-RD-Monitor') || monitor
    };
    const nextUrl = URL.createObjectURL(blob);
    const img = $('#rd-screen-img');
    if (img) {
      img.src = nextUrl;
      img.classList.remove('hidden');
    }
    $('#rd-stage-placeholder')?.classList.add('hidden');
    revokeRdFrameUrl();
    rdUi.lastObjectUrl = nextUrl;
    rdUi.frameMeta = meta;
    ensureRdCursor();
    renderRdCursorDot();

    const activeWinHeader = Number(res.headers.get('X-RD-Active-Window') || 0);
    if (activeWinHeader && activeWinHeader !== rdUi.activeHandle) {
      rdUi.activeHandle = activeWinHeader;
      const known = rdUi.windows.some((w) => Number(w.handle) === activeWinHeader);
      if (known) renderRdWindowSelect();
      else refreshRdWindows({ silent: true });
    }
    const now = performance.now();
    rdUi.fpsSamples.push(now);
    while (rdUi.fpsSamples.length && now - rdUi.fpsSamples[0] > 3000) rdUi.fpsSamples.shift();
    const measuredFps = rdUi.fpsSamples.length > 1
      ? ((rdUi.fpsSamples.length - 1) / Math.max(0.25, (now - rdUi.fpsSamples[0]) / 1000)).toFixed(1)
      : '—';
    const viaSvc = res.headers.get('X-RD-Via-Service') === '1';
    const deskHdr = res.headers.get('X-RD-Desktop') || '';
    if (viaSvc !== rdUi.lockScreenAccess) {
      refreshRdStatus({ fresh: true, silent: true });
    }
    const stats = $('#rd-stats');
    if (stats) {
      const tag = viaSvc ? ` · service (${deskHdr || 'Winlogon'})` : '';
      stats.textContent = `${meta.width}×${meta.height} · ${measuredFps} fps · ${elapsed} ms${tag}`;
    }
    const wait = intervalMs - elapsed > 4 ? intervalMs - elapsed : 0;
    rdUi.streamTimer = setTimeout(pullNextRdFrame, wait);
  } catch (err) {
    if (err?.name === 'AbortError' || !rdUi.streaming) return;
    setRdBanner(err.message || 'Stream error', 'error');
    rdUi.streamTimer = setTimeout(pullNextRdFrame, Math.max(500, intervalMs));
  } finally {
    if (rdUi.streamAbort === ac) rdUi.streamAbort = null;
  }
}

function rdImageDrawRect() {
  const img = $('#rd-screen-img');
  const stage = $('#rd-stage');
  const meta = rdUi.frameMeta;
  if (!img || !stage || !meta || !meta.srcWidth || !meta.srcHeight || !img.naturalWidth || !img.naturalHeight) return null;
  const stageRect = stage.getBoundingClientRect();
  if (!stageRect.width || !stageRect.height) return null;
  const dlg = $('#dlg-remote-desktop');
  const topAlign = !!(dlg && (dlg.classList.contains('is-rd-fullscreen') || dlg.classList.contains('is-kb-open')));

  const imgAspect = img.naturalWidth / img.naturalHeight;
  const boxAspect = stageRect.width / stageRect.height;
  let baseW = stageRect.width;
  let baseH = stageRect.height;
  if (imgAspect > boxAspect) {
    baseH = stageRect.width / imgAspect;
  } else {
    baseW = stageRect.height * imgAspect;
  }

  const zoom = Math.max(1, Math.min(4, rdUi.zoom || 1));
  const scaledW = baseW * zoom;
  const scaledH = baseH * zoom;

  let imgLeft;
  let imgTop;
  if (zoom <= 1.001) {
    imgLeft = (stageRect.width - baseW) / 2;
    imgTop = topAlign ? 0 : (stageRect.height - baseH) / 2;
  } else {
    const cur = ensureRdCursor() || { x: meta.srcX + meta.srcWidth / 2, y: meta.srcY + meta.srcHeight / 2 };
    const u = Math.max(0, Math.min(1, (cur.x - meta.srcX) / meta.srcWidth));
    const v = Math.max(0, Math.min(1, (cur.y - meta.srcY) / meta.srcHeight));
    const cx = u * scaledW;
    const cy = v * scaledH;

    if (scaledW <= stageRect.width) {
      imgLeft = (stageRect.width - scaledW) / 2;
    } else {
      imgLeft = Math.min(0, Math.max(stageRect.width - scaledW, stageRect.width / 2 - cx));
    }

    if (scaledH <= stageRect.height) {
      imgTop = topAlign ? 0 : (stageRect.height - scaledH) / 2;
    } else {
      imgTop = Math.min(0, Math.max(stageRect.height - scaledH, stageRect.height / 2 - cy));
    }
  }

  return { stageRect, baseW, baseH, scaledW, scaledH, imgLeft, imgTop, zoom, meta };
}

function renderRdCursorDot() {
  const dot = $('#rd-cursor-dot');
  const hint = $('#rd-pad-hint');
  const img = $('#rd-screen-img');
  const hasImg = !!(rdUi.frameMeta && img && !img.classList.contains('hidden'));
  const geom = hasImg ? rdImageDrawRect() : null;
  if (geom && img) {
    img.style.width = `${geom.baseW.toFixed(1)}px`;
    img.style.height = `${geom.baseH.toFixed(1)}px`;
    img.style.transform = `translate3d(${geom.imgLeft.toFixed(1)}px, ${geom.imgTop.toFixed(1)}px, 0) scale(${geom.zoom})`;
  }
  const showDot = !!(rdUi.controlling && rdUi.touchpad && hasImg && geom);
  if (hint) hint.classList.toggle('hidden', !showDot || rdUi.kbOpen || (rdUi.zoom || 1) > 1.05);
  if (!dot) return;
  if (!showDot) {
    dot.classList.add('hidden');
    return;
  }
  const cur = ensureRdCursor();
  if (!cur) {
    dot.classList.add('hidden');
    return;
  }
  const u = (cur.x - geom.meta.srcX) / geom.meta.srcWidth;
  const v = (cur.y - geom.meta.srcY) / geom.meta.srcHeight;
  const sx = geom.imgLeft + u * geom.scaledW;
  const sy = geom.imgTop + v * geom.scaledH;
  dot.style.transform = `translate3d(${sx.toFixed(1)}px, ${sy.toFixed(1)}px, 0)`;
  dot.classList.remove('hidden');
}

function rdPointerToScreenCoords(e) {
  const geom = rdImageDrawRect();
  if (!geom) return null;
  const lx = e.clientX - geom.stageRect.left - geom.imgLeft;
  const ly = e.clientY - geom.stageRect.top - geom.imgTop;
  if (lx < 0 || ly < 0 || lx > geom.scaledW || ly > geom.scaledH) return null;
  const x = Math.round(geom.meta.srcX + (lx / geom.scaledW) * geom.meta.srcWidth);
  const y = Math.round(geom.meta.srcY + (ly / geom.scaledH) * geom.meta.srcHeight);
  return { x, y };
}

function flushRdMove() {
  if (rdUi.moveInFlight || !rdUi.pendingMove) return;
  if (!rdUi.controlling || !canViewRd()) {
    clearRdPendingMove();
    return;
  }
  const wait = 16 - (performance.now() - rdUi.lastMoveSentAt);
  if (wait > 0.5) {
    if (!rdUi.moveTimer) {
      rdUi.moveTimer = setTimeout(() => {
        rdUi.moveTimer = null;
        flushRdMove();
      }, Math.ceil(wait));
    }
    return;
  }
  if (rdUi.moveTimer) {
    clearTimeout(rdUi.moveTimer);
    rdUi.moveTimer = null;
  }
  const { x, y } = rdUi.pendingMove;
  rdUi.pendingMove = null;
  rdUi.moveInFlight = true;
  rdUi.lastMoveSentAt = performance.now();
  fetch('/api/remote/input', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'move', x, y })
  })
    .then(async (res) => {
      if (res.status === 423) {
        clearRdPendingMove();
        const data = await res.json().catch(() => ({}));
        handleRdLockedError({ message: data.error, data });
      }
    })
    .catch(() => {})
    .finally(() => {
      rdUi.moveInFlight = false;
      if (rdUi.pendingMove) flushRdMove();
    });
}

function sendRdMove(x, y) {
  if (!rdUi.controlling || !canViewRd()) return;
  // Client-side 1-in-flight coalescing (~60 Hz cap, 0 ms first move, final coords never dropped).
  rdUi.pendingMove = { x, y };
  flushRdMove();
}

async function sendRdInput(payload) {
  if (!rdUi.controlling || !canViewRd()) return;
  if (payload && payload.action === 'move') {
    sendRdMove(payload.x, payload.y);
    return;
  }
  // Drop any stale pending move so clicks/buttons always land at the exact target coordinates.
  if (payload && (payload.action === 'click' || payload.action === 'mousedown' || payload.action === 'mouseup' || payload.action === 'dblclick')) {
    clearRdPendingMove();
  }
  try {
    await api('/remote/input', { method: 'POST', body: payload });
  } catch (e) {
    if (e.status === 423 || e.data?.code === 'desktop_locked' || e.data?.code === 'rdp_connected') {
      handleRdLockedError(e);
    } else {
      toast(e.message, true);
    }
  }
}

function renderRdScreenshots() {
  const list = $('#rd-shot-list');
  const countBadge = $('#rd-shot-count');
  const hint = $('#rd-shot-list-hint');
  if (countBadge) countBadge.textContent = String(rdUi.screenshots.length);
  if (hint) hint.textContent = rdUi.screenshots.length ? `${rdUi.screenshots.length} saved` : '';
  if (!list) return;
  list.innerHTML = '';

  if (!rdUi.screenshots.length) {
    list.append(el('div', { class: 'muted', style: 'padding:14px 8px;font-size:12.5px;text-align:center;' }, 'No screenshots captured yet.'));
  } else {
    for (const s of rdUi.screenshots) {
      const localDt = s.created_at ? new Date(s.created_at).toLocaleString() : '';
      const active = rdUi.selectedShot?.name === s.name;
      list.append(
        el('button', {
          class: `rd-shot-item${active ? ' active' : ''}`,
          title: `${s.name}\nUTC: ${s.created_at || ''}`,
          onclick: () => {
            rdUi.selectedShot = s;
            rdUi.confirmDeleteShot = null;
            renderRdScreenshots();
          }
        },
        el('img', { class: 'rd-shot-thumb', src: s.url, alt: s.name, loading: 'lazy' }),
        el('div', { class: 'rd-shot-item-meta' },
          el('span', { class: 'rd-shot-item-name' }, s.name),
          el('span', { class: 'rd-shot-item-sub' }, `${s.width}×${s.height} · ${fmtShotBytes(s.size)}`),
          el('span', { class: 'rd-shot-item-sub', title: s.created_at || '' }, localDt)
        ))
      );
    }
  }

  const emptyEl = $('#rd-shot-preview-empty');
  const prevEl = $('#rd-shot-preview');
  const sel = rdUi.selectedShot;
  if (!sel) {
    emptyEl?.classList.remove('hidden');
    prevEl?.classList.add('hidden');
    return;
  }
  emptyEl?.classList.add('hidden');
  prevEl?.classList.remove('hidden');
  const img = $('#rd-shot-img');
  if (img) img.src = sel.url;
  const nameEl = $('#rd-shot-name');
  if (nameEl) nameEl.textContent = sel.name;
  const infoEl = $('#rd-shot-info');
  if (infoEl) {
    infoEl.textContent = `${sel.width}×${sel.height} · ${fmtShotBytes(sel.size)} · ${sel.created_at ? new Date(sel.created_at).toLocaleString() : ''}`;
    infoEl.title = sel.created_at ? `UTC: ${sel.created_at}` : '';
  }
  const delBtn = $('#btn-rd-shot-delete');
  if (delBtn) {
    delBtn.textContent = rdUi.confirmDeleteShot === sel.name ? 'Confirm delete?' : '🗑 Delete';
  }
  const attachBtn = $('#btn-rd-shot-attach');
  if (attachBtn) {
    attachBtn.disabled = !state.currentId;
    attachBtn.title = state.currentId ? 'Attach this screenshot to the current chat' : 'Open a chat first to attach';
  }
}

async function loadRdScreenshots() {
  try {
    const data = await api('/remote/screenshots');
    rdUi.screenshots = Array.isArray(data?.screenshots) ? data.screenshots : [];
    if (rdUi.selectedShot && !rdUi.screenshots.some((s) => s.name === rdUi.selectedShot.name)) {
      rdUi.selectedShot = rdUi.screenshots[0] || null;
    } else if (!rdUi.selectedShot && rdUi.screenshots.length) {
      rdUi.selectedShot = rdUi.screenshots[0];
    }
    renderRdScreenshots();
  } catch (e) {
    setRdBanner(e.message, 'error');
  }
}

async function captureRdScreenshot({ delaySec = 0, switchTab = false } = {}) {
  if (!canViewRd()) {
    setRdBanner('PC is locked — screenshots require an unlocked desktop or the Windows Service (with RDP disconnected).', 'error');
    return;
  }
  if (switchTab) switchRdTab('screenshots');
  const btn = $('#btn-rd-capture-shot');
  const qbtn = $('#btn-rd-quick-shot');
  const setBusy = (txt) => {
    if (btn) { btn.disabled = !!txt; btn.textContent = txt || '📸 Capture Screenshot'; }
    if (qbtn) qbtn.disabled = !!txt || !canViewRd();
  };
  if (rdUi.countdownTimer) {
    clearInterval(rdUi.countdownTimer);
    rdUi.countdownTimer = null;
  }
  if (delaySec > 0) {
    let left = delaySec;
    setBusy(`Capturing in ${left}s…`);
    await new Promise((resolve) => {
      rdUi.countdownTimer = setInterval(() => {
        left--;
        if (left <= 0) {
          clearInterval(rdUi.countdownTimer);
          rdUi.countdownTimer = null;
          resolve();
        } else {
          setBusy(`Capturing in ${left}s…`);
        }
      }, 1000);
    });
  }
  setBusy('Capturing…');
  try {
    const shot = await api('/remote/screenshots', {
      method: 'POST',
      body: {
        monitor: $('#rd-shot-monitor')?.value || $('#rd-monitor')?.value || 'primary',
        format: $('#rd-shot-format')?.value || 'png',
        cursor: $('#rd-shot-cursor')?.checked !== false
      }
    });
    rdUi.selectedShot = shot;
    setRdBanner(`Saved ${shot.name} (${shot.width}×${shot.height}).`, 'ok');
    toast(`Screenshot saved (${shot.width}×${shot.height})`);
    await loadRdScreenshots();
  } catch (e) {
    if (e.status === 423 || e.data?.code === 'desktop_locked') {
      handleRdLockedError(e);
    } else {
      setRdBanner(e.message, 'error');
      toast(e.message, true);
    }
  } finally {
    setBusy('');
  }
}

async function openRemoteDesktopModal(tab = 'desktop', { autoCapture = false } = {}) {
  if (!state.currentUser?.is_admin) {
    return toast('Only an admin can access Remote Desktop and Screenshots.', true);
  }
  const dlg = $('#dlg-remote-desktop');
  if (!dlg) return;
  rdUi.tab = tab === 'screenshots' ? 'screenshots' : 'desktop';
  const defaultPad = window.matchMedia('(max-width: 820px)').matches || window.matchMedia('(pointer: coarse)').matches;
  setRdTouchpad(defaultPad);
  setRdControl(false);
  setRdBanner('');
  if (!dlg.open) dlg.showModal();
  syncRdViewport();
  const data = await refreshRdStatus({ fresh: true });
  if (data?.supported && (data?.unlocked || data?.lockScreenAccess)) {
    await loadRdScreenshots();
    switchRdTab(rdUi.tab, { skipStreamStop: true });
    if (autoCapture) captureRdScreenshot({ delaySec: 0, switchTab: true });
  }
}

function closeRemoteDesktopModal() {
  if (rdUi.countdownTimer) {
    clearInterval(rdUi.countdownTimer);
    rdUi.countdownTimer = null;
  }
  stopRdLockPoll();
  stopRdWindowPoll();
  rdUi.windowSelectOpen = false;
  setRdFullscreen(false);
  clearRdViewportStyles();
  stopRdStream({ releaseWorker: true });
  clearRdFrameDisplay();
  setRdControl(false);
  const dlg = $('#dlg-remote-desktop');
  if (dlg?.open) dlg.close();
}

function initRemoteDesktopEvents() {
  const dlg = $('#dlg-remote-desktop');
  if (!dlg) return;

  $('#btn-rd-close')?.addEventListener('click', () => closeRemoteDesktopModal());
  dlg.addEventListener('cancel', (e) => {
    e.preventDefault();
    if (rdUi.fullscreen) setRdFullscreen(false);
    else closeRemoteDesktopModal();
  });
  $('#btn-rd-fullscreen')?.addEventListener('click', () => setRdFullscreen(!rdUi.fullscreen));
  $('#btn-rd-exit-fs')?.addEventListener('click', () => setRdFullscreen(false));
  $('#btn-rd-fs-control')?.addEventListener('click', () => {
    setRdControl(!rdUi.controlling);
    if (rdUi.controlling) $('#rd-stage')?.focus();
  });
  $('#btn-rd-kb-toggle')?.addEventListener('click', () => {
    const inp = $('#rd-type-input');
    const kbBtn = $('#btn-rd-kb-toggle');
    if (!inp || !canViewRd()) return;
    if (document.activeElement === inp) {
      inp.blur();
      kbBtn?.setAttribute('aria-pressed', 'false');
      setTimeout(syncRdViewport, 80);
      return;
    }
    if (!rdUi.controlling) setRdControl(true);
    inp.focus();
    kbBtn?.setAttribute('aria-pressed', 'true');
    syncRdViewport();
    setTimeout(syncRdViewport, 120);
    setTimeout(syncRdViewport, 350);
  });
  $('#rd-type-input')?.addEventListener('focus', () => {
    $('#btn-rd-kb-toggle')?.setAttribute('aria-pressed', 'true');
    syncRdViewport();
    setTimeout(syncRdViewport, 120);
    setTimeout(syncRdViewport, 350);
  });
  $('#rd-type-input')?.addEventListener('blur', () => {
    $('#btn-rd-kb-toggle')?.setAttribute('aria-pressed', 'false');
    setTimeout(syncRdViewport, 100);
    setTimeout(syncRdViewport, 300);
  });
  $('#btn-rd-touch-mode')?.addEventListener('click', () => {
    setRdTouchpad(!rdUi.touchpad);
  });
  if (window.visualViewport) {
    window.visualViewport.addEventListener('resize', syncRdViewport);
    window.visualViewport.addEventListener('scroll', syncRdViewport);
  }
  window.addEventListener('resize', syncRdViewport);
  document.addEventListener('fullscreenchange', () => {
    if (rdUi.fullscreen && !document.fullscreenElement) {
      setRdFullscreen(false, { syncNative: false });
    }
  });
  $('#btn-rd-maximize')?.addEventListener('click', () => {
    const maxed = dlg.classList.toggle('is-maximized');
    const b = $('#btn-rd-maximize');
    if (b) {
      b.setAttribute('aria-pressed', maxed ? 'true' : 'false');
      b.title = maxed ? 'Restore size' : 'Maximize';
      b.textContent = maxed ? '🗗' : '⛶';
    }
  });
  $('#btn-rd-sas')?.addEventListener('click', async () => {
    try {
      await api('/remote/sas', { method: 'POST' });
      toast('Sent Ctrl+Alt+Del');
    } catch (e) {
      toast(e.message, true);
    }
  });
  $('#btn-rd-refresh')?.addEventListener('click', async () => {
    const data = await refreshRdStatus({ fresh: true });
    if (data?.unlocked || data?.lockScreenAccess) {
      await loadRdScreenshots();
      if (rdUi.tab === 'desktop') await refreshRdWindows({ silent: false });
    }
  });
  const winSel = $('#rd-window-select');
  if (winSel) {
    winSel.addEventListener('pointerdown', () => { rdUi.windowSelectOpen = true; });
    winSel.addEventListener('focus', () => { rdUi.windowSelectOpen = true; });
    winSel.addEventListener('blur', () => { rdUi.windowSelectOpen = false; });
    winSel.addEventListener('change', () => {
      rdUi.windowSelectOpen = false;
      const val = winSel.value;
      winSel.blur();
      if (val) focusRdWindowFromSelect(val);
    });
  }
  $('#btn-rd-check-now')?.addEventListener('click', () => refreshRdStatus({ fresh: true }));
  $('#btn-rd-quick-shot')?.addEventListener('click', () => captureRdScreenshot({ delaySec: 0, switchTab: true }));

  $('#rd-tab-desktop')?.addEventListener('click', () => switchRdTab('desktop'));
  $('#rd-tab-screenshots')?.addEventListener('click', () => switchRdTab('screenshots'));

  $('#btn-rd-stream-toggle')?.addEventListener('click', () => {
    if (rdUi.streaming) stopRdStream({ releaseWorker: false });
    else startRdStream();
  });
  $('#btn-rd-control-toggle')?.addEventListener('click', () => {
    setRdControl(!rdUi.controlling);
    if (rdUi.controlling) $('#rd-stage')?.focus();
  });
  $('#rd-monitor')?.addEventListener('change', () => {
    setRdZoom(1);
    if (rdUi.streaming) startRdStream();
  });
  for (const selId of ['#rd-fps', '#rd-quality', '#rd-max-width', '#rd-cursor']) {
    $(selId)?.addEventListener('change', () => {
      if (rdUi.streaming && rdUi.streamMode === 'mjpeg') startRdStream();
    });
  }

  // Quick shortcuts, arrow keys, mouse action chips, and zoom buttons
  $('#rd-keys-bar')?.addEventListener('click', (e) => {
    const zBtn = e.target.closest('.rd-zoom-btn');
    if (zBtn) {
      setRdZoom(Number(zBtn.dataset.zoom || 1));
      return;
    }
    const btn = e.target.closest('.rd-key-btn');
    if (!btn || !rdUi.controlling) return;
    const mouseAct = btn.dataset.mouse;
    if (mouseAct) {
      const cur = ensureRdCursor();
      if (!cur) return;
      if (mouseAct === 'right') sendRdInput({ action: 'click', button: 'right', x: cur.x, y: cur.y });
      else if (mouseAct === 'dblclick') sendRdInput({ action: 'dblclick', button: 'left', x: cur.x, y: cur.y });
      return;
    }
    const key = btn.dataset.key;
    if (key) {
      sendRdInput({ action: 'key', code: key, key });
      return;
    }
    const combo = btn.dataset.combo;
    if (combo) sendRdInput({ action: 'combo', combo });
  });
  const sendTypeBox = async () => {
    const inp = $('#rd-type-input');
    const text = inp?.value || '';
    if (!text) return;
    await sendRdInput({ action: 'type', text });
    if (inp) inp.value = '';
  };
  $('#btn-rd-type-send')?.addEventListener('click', sendTypeBox);
  $('#rd-type-input')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      sendTypeBox();
    }
    e.stopPropagation();
  });

  // Pointer & keyboard forwarding on the live canvas stage
  const stage = $('#rd-stage');
  if (stage) {
    const btnName = (e) => (e.button === 2 ? 'right' : e.button === 1 ? 'middle' : 'left');
    stage.addEventListener('contextmenu', (e) => {
      if (rdUi.controlling) e.preventDefault();
    });
    stage.addEventListener('pointerdown', (e) => {
      // Allow 2-finger pinch-to-zoom even when Control is Off or in Direct mode.
      const ts = rdUi.touchState;
      const trackPinch = e.pointerType === 'touch' && !rdUi.touchpad;
      if (trackPinch) {
        ts.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY, startX: e.clientX, startY: e.clientY });
        if (ts.pointers.size >= 2) {
          e.preventDefault();
          const pts = [...ts.pointers.values()];
          ts.maxPointers = 2;
          ts.twoMode = 'pinch';
          ts.startPinchDist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
          ts.startZoom = rdUi.zoom;
          rdUi.pointerDown = false;
          return;
        }
      }
      if (!rdUi.controlling) return;
      if (rdUi.touchpad) {
        const cur = ensureRdCursor();
        if (!cur) return;
        e.preventDefault();
        try { stage.setPointerCapture(e.pointerId); } catch { /* ignore */ }
        ts.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY, startX: e.clientX, startY: e.clientY });
        if (ts.pointers.size === 1) {
          const now = performance.now();
          ts.startAt = now;
          ts.maxPointers = 1;
          ts.moved = false;
          ts.twoMode = null;
          ts.lastX = e.clientX;
          ts.lastY = e.clientY;
          if (ts.tapTimer && now - ts.lastTapAt < 300) {
            clearTimeout(ts.tapTimer);
            ts.tapTimer = null;
            ts.dragHolding = true;
            sendRdInput({ action: 'mousedown', x: cur.x, y: cur.y, button: 'left' });
          }
        } else if (ts.pointers.size === 2) {
          if (ts.tapTimer) { clearTimeout(ts.tapTimer); ts.tapTimer = null; }
          if (ts.dragHolding) {
            ts.dragHolding = false;
            sendRdInput({ action: 'mouseup', x: cur.x, y: cur.y, button: 'left' });
          }
          ts.maxPointers = 2;
          ts.twoMode = null;
          ts.moved = false;
          const pts = [...ts.pointers.values()];
          ts.startTwoX = (pts[0].x + pts[1].x) / 2;
          ts.startTwoY = (pts[0].y + pts[1].y) / 2;
          ts.lastTwoX = ts.startTwoX;
          ts.lastTwoY = ts.startTwoY;
          ts.startPinchDist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
          ts.startZoom = rdUi.zoom;
          ts.scrollAccumX = 0;
          ts.scrollAccumY = 0;
        }
        renderRdCursorDot();
        return;
      }
      const pt = rdPointerToScreenCoords(e);
      if (!pt) return;
      stage.focus();
      e.preventDefault();
      rdUi.pointerDown = true;
      rdUi.cursorX = pt.x;
      rdUi.cursorY = pt.y;
      sendRdInput({ action: 'mousedown', x: pt.x, y: pt.y, button: btnName(e) });
    });
    const finishTouchPointer = (e) => {
      const ts = rdUi.touchState;
      if (!ts.pointers.has(e.pointerId)) return;
      ts.pointers.delete(e.pointerId);
      const cur = ensureRdCursor();
      const elapsed = performance.now() - ts.startAt;
      if (ts.maxPointers === 1 && ts.pointers.size === 0) {
        if (ts.dragHolding) {
          ts.dragHolding = false;
          ts.lastTapAt = 0;
          if (cur) {
            sendRdInput({ action: 'move', x: cur.x, y: cur.y });
            sendRdInput({ action: 'mouseup', x: cur.x, y: cur.y, button: 'left' });
          }
        } else if (ts.moved) {
          if (cur) sendRdInput({ action: 'move', x: cur.x, y: cur.y });
        } else if (elapsed < 320 && cur) {
          const now = performance.now();
          if (ts.tapTimer && now - ts.lastTapAt < 320) {
            clearTimeout(ts.tapTimer);
            ts.tapTimer = null;
            ts.lastTapAt = 0;
            sendRdInput({ action: 'dblclick', x: cur.x, y: cur.y, button: 'left' });
          } else {
            ts.lastTapAt = now;
            const clickX = cur.x;
            const clickY = cur.y;
            ts.tapTimer = setTimeout(() => {
              ts.tapTimer = null;
              sendRdInput({ action: 'click', x: clickX, y: clickY, button: 'left' });
            }, 180);
          }
        }
        ts.maxPointers = 0;
      } else if (ts.maxPointers === 2 && ts.pointers.size === 0) {
        if (!ts.moved && ts.twoMode === null && elapsed < 380 && cur) {
          sendRdInput({ action: 'click', x: cur.x, y: cur.y, button: 'right' });
        }
        ts.maxPointers = 0;
        ts.twoMode = null;
        ts.startPinchDist = 0;
        ts.scrollAccumX = 0;
        ts.scrollAccumY = 0;
      } else if (ts.pointers.size === 0) {
        ts.maxPointers = 0;
        ts.twoMode = null;
      }
      renderRdCursorDot();
    };
    stage.addEventListener('pointerup', (e) => {
      if (!rdUi.touchpad && rdUi.touchState.pointers.has(e.pointerId)) {
        const ts = rdUi.touchState;
        const wasPinch = ts.twoMode === 'pinch';
        ts.pointers.delete(e.pointerId);
        if (ts.pointers.size === 0) { ts.maxPointers = 0; ts.twoMode = null; ts.startPinchDist = 0; }
        if (wasPinch) return;
      }
      if (!rdUi.controlling) return;
      if (rdUi.touchpad) {
        e.preventDefault();
        finishTouchPointer(e);
        return;
      }
      if (!rdUi.pointerDown) return;
      rdUi.pointerDown = false;
      const pt = rdPointerToScreenCoords(e);
      if (!pt) return;
      e.preventDefault();
      sendRdInput({ action: 'mouseup', x: pt.x, y: pt.y, button: btnName(e) });
    });
    stage.addEventListener('pointercancel', (e) => {
      if (rdUi.touchpad) finishTouchPointer(e);
      else {
        rdUi.touchState.pointers.delete(e.pointerId);
        if (rdUi.touchState.pointers.size === 0) { rdUi.touchState.maxPointers = 0; rdUi.touchState.twoMode = null; }
        rdUi.pointerDown = false;
      }
    });
    stage.addEventListener('pointermove', (e) => {
      const ts = rdUi.touchState;
      if (!rdUi.touchpad && e.pointerType === 'touch' && ts.pointers.has(e.pointerId)) {
        const p = ts.pointers.get(e.pointerId);
        p.x = e.clientX;
        p.y = e.clientY;
        if (ts.pointers.size >= 2 && ts.startPinchDist > 10) {
          e.preventDefault();
          const pts = [...ts.pointers.values()];
          const dist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
          setRdZoom(ts.startZoom * (dist / Math.max(20, ts.startPinchDist)));
          return;
        }
      }
      if (!rdUi.controlling) return;
      if (rdUi.touchpad) {
        const p = ts.pointers.get(e.pointerId);
        if (!p) return;
        const meta = rdUi.frameMeta;
        if (!meta || !meta.srcWidth || !meta.srcHeight) return;
        p.x = e.clientX;
        p.y = e.clientY;
        e.preventDefault();

        if (ts.pointers.size >= 2) {
          const pts = [...ts.pointers.values()];
          const midX = (pts[0].x + pts[1].x) / 2;
          const midY = (pts[0].y + pts[1].y) / 2;
          const dist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
          const distDiff = Math.abs(dist - ts.startPinchDist);
          const panFromStart = Math.hypot(midX - ts.startTwoX, midY - ts.startTwoY);

          if (!ts.twoMode) {
            if (distDiff > 12 && distDiff >= panFromStart * 0.85) {
              ts.twoMode = 'pinch';
              ts.moved = true;
            } else if (panFromStart > 10) {
              ts.twoMode = 'scroll';
              ts.moved = true;
            }
          }

          if (ts.twoMode === 'pinch') {
            setRdZoom(ts.startZoom * (dist / Math.max(20, ts.startPinchDist)));
            return;
          }

          const dx = midX - ts.lastTwoX;
          const dy = midY - ts.lastTwoY;
          ts.lastTwoX = midX;
          ts.lastTwoY = midY;
          if (ts.twoMode === 'scroll') {
            ts.scrollAccumX += -dx * 3.5;
            ts.scrollAccumY += dy * 3.5;
            const now = performance.now();
            if (now - rdUi.lastWheelSentAt >= 50) {
              const wx = Math.round(ts.scrollAccumX);
              const wy = Math.round(ts.scrollAccumY);
              if (wx || wy) {
                ts.scrollAccumX = 0;
                ts.scrollAccumY = 0;
                rdUi.lastWheelSentAt = now;
                const cur = ensureRdCursor();
                if (cur) sendRdInput({ action: 'wheel', x: cur.x, y: cur.y, deltaY: wy, deltaX: wx });
              }
            }
          }
          return;
        }

        const dx = e.clientX - ts.lastX;
        const dy = e.clientY - ts.lastY;
        ts.lastX = e.clientX;
        ts.lastY = e.clientY;
        if (Math.hypot(e.clientX - p.startX, e.clientY - p.startY) > 6) ts.moved = true;
        const sr = stage.getBoundingClientRect();
        const zoomFactor = Math.pow(Math.max(1, rdUi.zoom || 1), 0.75);
        const baseScale = ((meta.srcWidth / Math.max(240, sr.width)) * 1.15) / zoomFactor;
        const speed = Math.hypot(dx, dy);
        const accel = Math.min(2.2, 1 + speed * 0.03);
        const cur = ensureRdCursor();
        rdUi.cursorX = Math.max(meta.srcX, Math.min(meta.srcX + meta.srcWidth - 1, Math.round(cur.x + dx * baseScale * accel)));
        rdUi.cursorY = Math.max(meta.srcY, Math.min(meta.srcY + meta.srcHeight - 1, Math.round(cur.y + dy * baseScale * accel)));
        renderRdCursorDot();
        sendRdMove(rdUi.cursorX, rdUi.cursorY);
        return;
      }
      const pt = rdPointerToScreenCoords(e);
      if (!pt) return;
      rdUi.cursorX = pt.x;
      rdUi.cursorY = pt.y;
      sendRdMove(pt.x, pt.y);
    });
    stage.addEventListener('dblclick', (e) => {
      if (!rdUi.controlling || rdUi.touchpad) return;
      const pt = rdPointerToScreenCoords(e);
      if (!pt) return;
      e.preventDefault();
      sendRdInput({ action: 'dblclick', x: pt.x, y: pt.y, button: 'left' });
    });
    stage.addEventListener('wheel', (e) => {
      if (!rdUi.controlling) return;
      const pt = rdUi.touchpad ? ensureRdCursor() : rdPointerToScreenCoords(e);
      if (!pt) return;
      e.preventDefault();
      sendRdInput({
        action: 'wheel',
        x: pt.x,
        y: pt.y,
        deltaY: Math.round(-e.deltaY * 1.2),
        deltaX: Math.round(e.deltaX * 1.2)
      });
    }, { passive: false });
    stage.addEventListener('keydown', (e) => {
      if (!rdUi.controlling) return;
      if (['Control', 'Shift', 'Alt', 'Meta'].includes(e.key)) return;
      e.preventDefault();
      e.stopPropagation();
      if (e.key.length === 1 && !e.ctrlKey && !e.altKey && !e.metaKey) {
        sendRdInput({ action: 'type', text: e.key });
      } else {
        sendRdInput({
          action: 'key',
          code: e.code,
          key: e.key,
          ctrl: e.ctrlKey,
          alt: e.altKey,
          shift: e.shiftKey,
          meta: e.metaKey
        });
      }
    });
  }

  // Screenshots actions
  $('#btn-rd-capture-shot')?.addEventListener('click', () => {
    const delay = Number($('#rd-shot-delay')?.value || 0);
    captureRdScreenshot({ delaySec: delay, switchTab: false });
  });
  $('#btn-rd-shot-download')?.addEventListener('click', () => {
    const sel = rdUi.selectedShot;
    if (!sel) return;
    const a = document.createElement('a');
    a.href = `${sel.url}?download=1`;
    a.download = sel.name;
    document.body.appendChild(a);
    a.click();
    a.remove();
  });
  $('#btn-rd-shot-open')?.addEventListener('click', () => {
    if (rdUi.selectedShot) window.open(rdUi.selectedShot.url, '_blank', 'noopener');
  });
  $('#btn-rd-shot-attach')?.addEventListener('click', async () => {
    const sel = rdUi.selectedShot;
    if (!sel || !state.currentId) return;
    try {
      const res = await fetch(sel.url, { credentials: 'same-origin' });
      if (!res.ok) throw new Error(`Could not load ${sel.name}`);
      const blob = await res.blob();
      const file = new File([blob], sel.name, { type: sel.mime || blob.type || 'image/png' });
      await addFiles([file]);
      closeRemoteDesktopModal();
      toast(`Attached ${sel.name} to chat`);
    } catch (e) {
      toast(e.message, true);
    }
  });
  $('#btn-rd-shot-delete')?.addEventListener('click', async () => {
    const sel = rdUi.selectedShot;
    if (!sel) return;
    if (rdUi.confirmDeleteShot !== sel.name) {
      rdUi.confirmDeleteShot = sel.name;
      renderRdScreenshots();
      clearTimeout(rdUi.confirmDeleteTimer);
      rdUi.confirmDeleteTimer = setTimeout(() => {
        rdUi.confirmDeleteShot = null;
        renderRdScreenshots();
      }, 4000);
      return;
    }
    clearTimeout(rdUi.confirmDeleteTimer);
    rdUi.confirmDeleteShot = null;
    try {
      await api(`/remote/screenshots/${encodeURIComponent(sel.name)}`, { method: 'DELETE' });
      rdUi.selectedShot = null;
      toast(`Deleted ${sel.name}`);
      await loadRdScreenshots();
    } catch (e) {
      toast(e.message, true);
    }
  });

  // Pause live frame polling when browser tab is hidden.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      if (rdUi.streaming) {
        rdUi.wasStreamingBeforeHide = true;
        stopRdStream({ releaseWorker: false });
      }
    } else if (rdUi.wasStreamingBeforeHide && dlg.open && rdUi.tab === 'desktop' && canViewRd()) {
      rdUi.wasStreamingBeforeHide = false;
      startRdStream();
    } else {
      rdUi.wasStreamingBeforeHide = false;
    }
  });
}
