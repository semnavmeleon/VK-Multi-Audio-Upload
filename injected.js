// ── opt-in CPU profiler (diagnostics) ───────────────────────────────────────
// Off unless localStorage.vmu_prof === '1' (one localStorage read otherwise).
// Wraps timers, rAF, MutationObserver callbacks, hot event listeners and
// layout-forcing reads in THIS script world and writes the per-call-site CPU
// time to localStorage ('vmu_prof_page') every 3 s, so both worlds can be
// read from the page console: JSON.parse(localStorage.vmu_prof_page).
(function () {
  let on = false;
  try { on = localStorage.getItem('vmu_prof') === '1'; } catch {}
  if (!on) return;
  const WORLD = 'page';
  const stats = new Map();
  const rec = (k, d) => {
    let s = stats.get(k);
    if (!s) { s = { n: 0, ms: 0, max: 0 }; stats.set(k, s); }
    s.n++; s.ms += d; if (d > s.max) s.max = d;
  };
  function __vmuProbeSite() {
    const st = (new Error().stack || '').split('\n');
    for (let i = 1; i < st.length; i++) {
      const l = st[i];
      if (l.includes('__vmuProbe')) continue;
      const m = l.match(/([^\/\s(]+\.js):(\d+):\d+/);
      if (m) return (/chrome-extension/.test(l) ? 'EXT ' : '') + m[1] + ':' + m[2];
    }
    return '?';
  }
  function __vmuProbeWrap(kind, fn) {
    if (typeof fn !== 'function') return fn;
    const key = kind + ' ' + __vmuProbeSite();
    return function __vmuProbeCall(...a) {
      const t = performance.now();
      try { return fn.apply(this, a); } finally { rec(key, performance.now() - t); }
    };
  }
  const _st = window.setTimeout, _si = window.setInterval, _raf = window.requestAnimationFrame;
  window.setTimeout = function __vmuProbeST(f, d, ...r) { return _st.call(this, __vmuProbeWrap('timeout', f), d, ...r); };
  window.setInterval = function __vmuProbeSI(f, d, ...r) { return _si.call(this, __vmuProbeWrap('interval', f), d, ...r); };
  window.requestAnimationFrame = function __vmuProbeRAF(f) { return _raf.call(this, __vmuProbeWrap('raf', f)); };
  const _MO = window.MutationObserver;
  window.MutationObserver = class __vmuProbeMO extends _MO {
    constructor(cb) { super(__vmuProbeWrap('mutobs', cb)); }
  };
  const HOT = new Set(['scroll', 'resize', 'mousemove', 'mouseover', 'mouseout', 'pointermove', 'pointerover', 'pointerout', 'message', 'keydown', 'wheel', 'visibilitychange', 'focusin', 'focusout', 'transitionend']);
  const lmap = new WeakMap();
  const _add = EventTarget.prototype.addEventListener, _rem = EventTarget.prototype.removeEventListener;
  EventTarget.prototype.addEventListener = function __vmuProbeAdd(type, fn, opts) {
    if (typeof fn === 'function' && HOT.has(type)) {
      let w = lmap.get(fn);
      if (!w) { w = __vmuProbeWrap('on:' + type, fn); lmap.set(fn, w); }
      return _add.call(this, type, w, opts);
    }
    return _add.call(this, type, fn, opts);
  };
  EventTarget.prototype.removeEventListener = function __vmuProbeRem(type, fn, opts) {
    return _rem.call(this, type, (typeof fn === 'function' && lmap.get(fn)) || fn, opts);
  };
  // Forced layout / style reads: only slow ones (> 0.4 ms) are attributed.
  const _gbr = Element.prototype.getBoundingClientRect;
  Element.prototype.getBoundingClientRect = function __vmuProbeGBR() {
    const t = performance.now(); const r = _gbr.call(this); const d = performance.now() - t;
    if (d > 0.4) rec('layout:getBoundingClientRect ' + __vmuProbeSite(), d);
    return r;
  };
  const _gcs = window.getComputedStyle;
  window.getComputedStyle = function __vmuProbeGCS(...a) {
    const t = performance.now(); const r = _gcs.apply(this, a); const d = performance.now() - t;
    if (d > 0.4) rec('layout:getComputedStyle ' + __vmuProbeSite(), d);
    return r;
  };
  // Network chatter (counts only).
  const _fetch = window.fetch;
  window.fetch = function __vmuProbeFetch(input, init) {
    try { const u = String(input && input.url || input).replace(/^https?:\/\//, '').split('?')[0].slice(0, 300); rec('fetch ' + u, 0); } catch {}
    return _fetch.apply(this, arguments);
  };
  const t0 = performance.now();
  const flush = () => {
    try {
      const top = [...stats.entries()].sort((a, b) => b[1].ms - a[1].ms).slice(0, 300)
        .map(([k, s]) => ({ k, n: s.n, ms: +s.ms.toFixed(1), max: +s.max.toFixed(1) }));
      localStorage.setItem('vmu_prof_' + WORLD, JSON.stringify({ at: Date.now(), up: +((performance.now() - t0) / 1000).toFixed(1), total: +[...stats.values()].reduce((a, s) => a + s.ms, 0).toFixed(1), top }));
    } catch {}
  };
  _si.call(window, flush, 3000);
})();
// Runs in page context — intercepts XHR/fetch and handles file/UI injection from content script
(function () {
  // Рабочие логи скрыты. Чтобы увидеть их в консоли: localStorage.vmu_debug = '1' и обновить страницу.
  const console = (() => {
    const real = globalThis.console;
    let on = false;
    try { on = localStorage.getItem('vmu_debug') === '1'; } catch {}
    return on ? real : Object.assign({}, real, { log() {}, info() {}, debug() {} });
  })();
  if (window.__vkMultiUploadInjected) return;
  window.__vkMultiUploadInjected = true;

  const pause = ms => new Promise(r => setTimeout(r, ms));

  // Frozen fallback switch for the VK_INJECT_FILES handler below: VK's own
  // Upload.onFileApiSend used to only work for the very first file of a
  // session (it kept a stale one-shot JWT for file #2+, so we minted our own
  // via audio.getUploadServer and POSTed directly — the "direct v2 pipeline",
  // doDirectUpload()). Verified live in 2026 that VK's native flow now
  // handles every file in the queue correctly on its own, so native is tried
  // first for every file. Set this true to force the old direct-pipeline
  // path back on if VK regresses multi-file support again — the code stays
  // in place, just unreachable by default.
  const USE_DIRECT_UPLOAD_PIPELINE = false;

  const trace = (...a) => { try { console.log(...a); } catch {} };

  // ─── VK audio_api_unavailable URL deobfuscator ────────────────────────────────
  // VK serves obfuscated URLs of the form:
  //   https://vk.com/mp3/audio_api_unavailable.mp3?extra=<base64-ish>#<key>
  // The real CDN URL is encoded in `extra` and the op-chain key is in the fragment.
  // Decoding requires the current user's VK id. Ported from yuru-yuri/vk-audio-url-decoder.
  const VK_AUDIO_ALPHABET = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMN0PQRSTUVWXYZO123456789+/=';

  function vkAudioDecode(url) {
    if (!url || typeof url !== 'string' || !url.includes('audio_api_unavailable')) return url;
    const uid = window.vk && window.vk.id;
    if (!uid) return url;
    const after = url.split('?extra=')[1];
    if (!after) return url;
    const [extraPart, hashPart] = after.split('#');
    const N = VK_AUDIO_ALPHABET;

    const decR = (e) => {
      if (!e || e.length % 4 === 1) return false;
      let o = 0, t = 0, r = '';
      for (let a = 0; a < e.length; a++) {
        const i = N.indexOf(e[a]);
        if (i !== -1) {
          t = (o % 4) ? 64 * t + i : i;
          o++;
          if ((o - 1) % 4) {
            const c = String.fromCharCode(255 & (t >> (-2 * o & 6)));
            if (c !== '\x00') r += c;
          }
        }
      }
      return r;
    };
    const v = (e) => e.split('').reverse().join('');
    const r = (e, t) => {
      const arr = e.split('');
      const o = N + N;
      let a = arr.length;
      while (a) { a--; const i = o.indexOf(arr[a]); if (i !== -1) arr[a] = o[i - t]; }
      return arr.join('');
    };
    const decS = (e, t) => {
      const eLen = e.length;
      const out = new Array(eLen);
      let o = eLen;
      t = Math.abs(t);
      while (o) { o--; t = (eLen * (o + 1) ^ (t + o)) % eLen; out[o] = t; }
      return out;
    };
    const s = (e, t) => {
      const eLen = e.length;
      if (!eLen) return e;
      const idx = decS(e, t);
      const arr = e.split('');
      for (let o = 1; o < eLen; o++) {
        const sw = idx[eLen - 1 - o];
        const tmp = arr[sw]; arr[sw] = arr[o]; arr[o] = tmp;
      }
      return arr.join('');
    };
    const i = (e, t) => { const n = parseInt(t, 10); return isNaN(n) ? e : s(e, n ^ uid); };
    const x = (e, t) => {
      let out = ''; const tc = t.charCodeAt(0);
      for (let k = 0; k < e.length; k++) out += String.fromCharCode(e.charCodeAt(k) ^ tc);
      return out;
    };
    const OPS = { v, r, s, i, x };

    const nStr = hashPart ? decR(hashPart) : '';
    let t = decR(extraPart);
    if (typeof nStr !== 'string' || !t) return url;
    const ops = nStr ? nStr.split('\t') : [];
    let k = ops.length;
    while (k--) {
      const parts = ops[k].split('\v');
      const opName = parts.shift();
      parts.unshift(t);
      const fn = OPS[opName];
      if (!fn || parts.length < 2) return url;
      try { t = fn(...parts); } catch { return url; }
    }
    return (typeof t === 'string' && t.startsWith('http')) ? t : url;
  }

  // ─── Always-on close escape hatch ────────────────────────────────────────────
  // Even when our hold-open patches block VK's close path, the user must be
  // able to dismiss the panel manually. Intercept clicks on the popup's X
  // icon (popup_box_close) and on any "Закрыть" button inside .audio_add_box,
  // and remove the popup directly — bypasses both the patched .hide() and
  // boxQueue._hide(). Triggered via a capture-phase document listener so we
  // run before VK's own delegated handlers.
  // Close-button intercept. Once our patches kept the popup open through a
  // VK close attempt, VK's internal state for that box is dead and a second
  // native close can't happen (b.hide() returns true but the DOM never
  // unmounts). The user-facing close must therefore drop the hold-open flag
  // AND tear down the popup ourselves.
  function getAudioUploadBox() {
    if (__vmuTrackedUploadBox?.isConnected) return { box: __vmuTrackedUploadBox, isNew: !__vmuTrackedUploadBox.matches('.audio_add_box') };
    // Protected zombie modal (React closed it but we kept the DOM alive)
    const zombie = document.querySelector('[class*="vkitInternalModalBox"][data-vmu-protected]');
    if (zombie) return { box: zombie, isNew: true };
    // New VK: React modal containing audio file input
    const newBox = [...document.querySelectorAll('[class*="vkitInternalModalBox"]')]
      .find(m => m.getBoundingClientRect().width > 0 &&
                 (m.querySelector('input[accept*="audio"], input[accept*="mp3"]') ||
                  m.querySelector('[data-testid="UploadAudio_SelectFileButton"]')));
    if (newBox) return { box: newBox, isNew: true };
    // Old VK
    const oldBox = document.querySelector('.audio_add_box');
    if (oldBox) return { box: oldBox, isNew: false };
    return null;
  }

  document.addEventListener('click', (e) => {
    const t = e.target;
    if (!t || !t.closest) return;
    const found = getAudioUploadBox();
    if (!found) return;
    const { box, isNew } = found;

    const isXIcon = !!t.closest('[data-testid="modal-close-button"], .box_x_button, ._box_x_button, .popup_box_close, [class*="popup_box_close"], [class*="DismissButton"]');
    const closeBtn = t.closest('button, div[role="button"]');
    const isCloseBtn = closeBtn && /^\s*Закрыть\s*$/.test(closeBtn.textContent || '');

    if (isXIcon || isCloseBtn) {
      if (__vmuTrackedUploadBox && !box.contains(t)) return;
      if (__vmuBlockAudioBoxHide && !__vmuTrackedUploadBox) {
        // Queue is still working (or waiting on the end-of-batch reload) —
        // closing now would orphan the batch and skip the reload that's
        // supposed to make the 2nd+ files show up. Swallow the click.
        e.preventDefault(); e.stopPropagation(); e.stopImmediatePropagation();
        console.log('[VMU CLOSE] close blocked — upload in progress');
        return;
      }
      console.log('[VMU CLOSE] user-close intercepted — flag off');
      __vmuSetBlockFlag(false);
      clearArmedStyles();

      if (isNew) {
        // New VK: don't preventDefault/stopPropagation here — this listener
        // runs in the capture phase on `document`, which sits above the
        // button in the tree. Stopping propagation here means the click
        // never reaches React's own handler on the button, so VK's modal
        // never actually closes. Just drop our own state and let the click
        // continue through to VK's code.
      } else {
        e.preventDefault(); e.stopPropagation(); e.stopImmediatePropagation();
        // Old VK: manually remove popup and backdrop
        const popup = box.closest('.popup_box_container');
        try { popup?.remove(); } catch {}
        for (const sel of ['#box_layer_bg', '#box_layer_wrap', '.box_layer_wrap', '#box_layer', '.box_layer']) {
          for (const el of document.querySelectorAll(sel)) {
            if (!el.querySelector('.popup_box_container')) el.style.display = 'none';
          }
        }
        for (const el of document.querySelectorAll('.scroll_fix_wrap.fixed')) {
          if (!el.querySelector('.popup_box_container')) {
            el.style.display = 'none';
            el.classList.remove('fixed');
          }
        }
        document.body.classList.remove('popup_open', 'has_popup', 'noscroll');
        document.body.style.removeProperty('overflow');
      }
    }
  }, true);

  // ─── Preserve VK's Upload manager state across uploads ───────────────────────
  // VK clears Upload.options/obj/vars/uploadUrls[0] right after the first
  // upload finishes (Upload.deinit / onUploadCompleteAll path). All later
  // uploads then have nothing to drive — Upload.onFileApiSend(0, ...) bails
  // because options[0] is undefined. We snapshot the slot the first time we
  // see it populated, restore it before/around each subsequent upload, and
  // suppress deinit while our queue is still working.
  let __vmuUploadSnapshot = null;
  function snapshotUploadSlot() {
    try {
      const U = window.Upload;
      if (!U || !U.options || !U.options[0]) return;
      const next = {
        options: U.options[0],
        obj: U.obj?.[0],
        vars: U.vars?.[0],
        types: U.types?.[0],
        url: U.uploadUrls?.[0],
        dropbox: U.dropbox?.[0],
        files: U.files?.[0],
      };
      // Called from the 300ms poll below for as long as the slot stays
      // populated (i.e. the rest of the page's life once the upload dialog
      // has been opened once) — when nothing in the slot changed the
      // snapshot is already exactly this, so don't re-log/re-store it.
      const prev = __vmuUploadSnapshot;
      if (prev && prev.options === next.options && prev.obj === next.obj && prev.vars === next.vars
          && prev.types === next.types && prev.url === next.url && prev.dropbox === next.dropbox
          && prev.files === next.files) return;
      __vmuUploadSnapshot = next;
      console.log('[VMU UPLOAD] snapshot saved, url=', String(__vmuUploadSnapshot.url || '').slice(0, 60));
    } catch (e) { console.log('[VMU UPLOAD] snapshot failed', e.message); }
  }
  function restoreUploadSlot() {
    const snap = __vmuUploadSnapshot;
    const U = window.Upload;
    if (!snap || !U) return false;
    try {
      U.options = U.options || {};
      U.obj     = U.obj     || {};
      U.vars    = U.vars    || {};
      U.types   = U.types   || {};
      U.uploadUrls = U.uploadUrls || {};
      U.dropbox = U.dropbox || {};
      U.files   = U.files   || {};
      if (!U.options[0]) {
        U.options[0]    = snap.options;
        U.obj[0]        = snap.obj;
        U.vars[0]       = snap.vars;
        U.types[0]      = snap.types;
        // Do NOT restore snap.url — it's a one-shot JWT that VK already burned
        // during the first upload. Leaving it null forces VK's onFileApiSend
        // to re-mint a fresh upload URL via audio.getUploadServer, which in
        // turn uses VK's current (live) access_token — the cached body we'd
        // call ourselves carries a single-use token that returns error_code:5
        // ("access_token has expired") on the second upload onwards.
        U.uploadUrls[0] = null;
        U.dropbox[0]    = snap.dropbox;
        U.files[0]      = snap.files;
        // Reset per-upload counters so VK treats this as a fresh queue
        const o = U.options[0];
        o.uploading = false;
        o.filesQueue = [];
        o.filesTotalSize = 0;
        o.filesTotalCount = 0;
        o.filesLoadedSize = 0;
        o.filesLoadedCount = 0;
        delete window.cur?.multiProgressIndex;
        delete window.cur?.nextQueues;
        console.log('[VMU UPLOAD] slot restored from snapshot');
        return true;
      }
      return false;
    } catch (e) { console.log('[VMU UPLOAD] restore failed', e.message); return false; }
  }
  function patchUploadManager() {
    const U = window.Upload;
    if (!U || U.__vmuPatched) return;
    U.__vmuPatched = true;
    // Suppress deinit while our queue is still working
    const origDeinit = U.deinit && U.deinit.bind(U);
    if (origDeinit) {
      U.deinit = function (...args) {
        if (__vmuBlockAudioBoxHide) {
          console.log('[VMU UPLOAD] blocked Upload.deinit', args[0]);
          return;
        }
        return origDeinit(...args);
      };
    }
    console.log('[VMU UPLOAD] Upload manager patched');
  }

  // ─── Prevent VK from auto-closing the audio upload popup ──────────────────────
  // VK's popup system is window.boxQueue; after a successful upload it calls
  // boxQueue._hide(id) (and the instance's .hide()) on the audio_add_box popup.
  // content.js toggles __vmuBlockAudioBoxHide via postMessage while the queue
  // still has files to upload; while it's true, any hide call against a popup
  // that contains .audio_add_box becomes a no-op.
  let __vmuBlockAudioBoxHide = false;
  let __vmuTrackedUploadBox = null;
  Object.defineProperty(window, '__vmuFlag', {
    get() { return __vmuBlockAudioBoxHide; },
    configurable: true,
  });

  // Intercept React's DOM removal of the upload modal.
  // New VK closes the modal via React reconciler (removeChild on the portal
  // container) rather than through boxQueue. While blocking is active we return
  // the child without removing it and mark it so clearArmedStyles can evict it
  // later — at that point React's fiber considers it already gone, so we must
  // call the original removeChild ourselves.
  const __origRemoveChild = Node.prototype.removeChild;
  const __origReplaceChild = Node.prototype.replaceChild;
  function __markZombie(node) {
    if (!(node instanceof Element)) return false;
    if (__vmuTrackedUploadBox) {
      if (!node.contains(__vmuTrackedUploadBox)) return false;
      node.dataset.vmuProtected = '1';
      __vmuTrackedUploadBox.dataset.vmuProtected = '1';
      return true;
    }
    // #vmu-embedded is inserted as a plain DOM sibling of VK's own
    // React-rendered header/footer inside the modal box (see
    // injectIntoVkDialog in content.js) — it's invisible to React's vdom.
    // When VK re-renders the box's children (e.g. switching to a "track
    // added" state after upload), React's reconciler tries to reconcile an
    // extra child it never put there and removes it directly, without ever
    // touching the outer box — the existing vkitInternalModalBox guard below
    // doesn't cover that case, so #vmu-embedded needs its own check.
    if (node.id === 'vmu-embedded') {
      node.dataset.vmuProtected = '1';
      return true;
    }
    const isModal =
      (typeof node.className === 'string' && node.className.includes('vkitInternalModalBox')) ||
      !!node.querySelector?.('[class*="vkitInternalModalBox"]');
    if (!isModal) return false;
    node.dataset.vmuProtected = '1';
    const inner = node.querySelector?.('[class*="vkitInternalModalBox"]');
    if (inner) inner.dataset.vmuProtected = '1';
    return true;
  }
  Node.prototype.removeChild = function(child) {
    if (__vmuBlockAudioBoxHide && __markZombie(child)) {
      trace('[VMU] removeChild blocked — modal protected');
      return child;
    }
    return __origRemoveChild.call(this, child);
  };
  Node.prototype.replaceChild = function(newNode, oldNode) {
    if (__vmuBlockAudioBoxHide && __markZombie(oldNode)) {
      trace('[VMU] replaceChild blocked — modal protected');
      return oldNode;
    }
    return __origReplaceChild.call(this, newNode, oldNode);
  };

  // Fallback guard: when VK uses paths we can't intercept synchronously
  // (innerHTML clear on a parent, replaceChildren, unmount of a portal wrapper
  // that propagates disconnection without per-child removeChild), the protected
  // modal can still slip out of the DOM. A subtree MutationObserver on body
  // catches the orphaning post-hoc and re-attaches the zombie to body so the
  // SPA watcher in content.js can re-inject the panel into it.
  const __vmuZombieGuard = new MutationObserver(() => {
    if (!__vmuBlockAudioBoxHide) return;
    const zombies = document.querySelectorAll('[data-vmu-protected]');
    for (const z of zombies) {
      if (!document.body.contains(z)) {
        try {
          document.body.appendChild(z);
          trace('[VMU] zombie re-attached to body');
        } catch(e) { trace('[VMU] zombie re-attach failed:', e.message); }
      }
    }
  });
  // The callback above is a no-op unless the block flag is on, but a
  // documentElement-subtree observer still makes the browser build and
  // queue a MutationRecord for every single DOM change on the page (feed,
  // messenger, everything) for as long as it's connected — so it's only
  // connected while the flag is actually on. Every write to the flag goes
  // through here.
  function __vmuSetBlockFlag(on) {
    __vmuBlockAudioBoxHide = !!on;
    if (__vmuBlockAudioBoxHide) __vmuZombieGuard.observe(document.documentElement, { childList: true, subtree: true });
    else {
      __vmuZombieGuard.disconnect();
      __vmuTrackedUploadBox?.removeAttribute('data-vmu-tracked-upload');
      __vmuTrackedUploadBox = null;
    }
  }

  function boxHasAudioAddBox(box) {
    if (!box) return false;
    const node = box.bodyNode || box.node || box._node || box.contentNode;
    return !!(node && node.querySelector && node.querySelector('.audio_add_box'));
  }

  function audioUploadModalOpen() {
    // New VK: React modal with audio input
    if ([...document.querySelectorAll('[class*="vkitInternalModalBox"]')]
        .find(m => m.getBoundingClientRect().width > 0 &&
                   (m.querySelector('input[accept*="audio"], input[accept*="mp3"]') ||
                    m.querySelector('[data-testid="UploadAudio_SelectFileButton"]')))) return true;
    // Old VK
    return !!document.querySelector('.audio_add_box');
  }

  function patchBoxQueue() {
    const bq = window.boxQueue;
    if (!bq || bq.__vmuPatched) return;
    // Patch all hide-family methods — VK may call any of them depending on version
    for (const m of ['_hide', 'hideLast', 'hideAll', 'hideAllNoCheck', 'hideBGClick', 'hideLastCheck']) {
      const orig = bq[m]?.bind(bq);
      if (!orig) continue;
      bq[m] = function (...args) {
        if (__vmuBlockAudioBoxHide) {
          // Old VK: check if the specific box contains audio_add_box
          if (m === '_hide') {
            const b = (window._message_boxes || {})[args[0]] || (bq._boxes || [])[args[0]];
            if (boxHasAudioAddBox(b)) { console.log('[VMU BQ] blocked', m, args[0]); return; }
          } else if (audioUploadModalOpen()) {
            // New VK: block any global hide while upload modal is open
            console.log('[VMU BQ] blocked', m);
            return;
          }
        }
        return orig(...args);
      };
    }
    bq.__vmuPatched = true;
  }

  // Patch the instance methods of any audio-upload box (each box is built from
  // a factory and has its own .content / .hide copies — so we patch per instance
  // when we see one appear).
  function patchAudioBoxInstance(box) {
    if (!box || box.__vmuPatched) return;
    box.__vmuPatched = true;
    const origContent = box.content && box.content.bind(box);
    if (origContent) {
      box.content = function (e) {
        if (__vmuBlockAudioBoxHide) return;
        return origContent(e);
      };
    }
    for (const m of ['hide', '_hide', '_hideForce', '_hideInternal', 'destroy']) {
      const orig = box[m] && box[m].bind(box);
      if (!orig) continue;
      box[m] = function (...args) {
        if (__vmuBlockAudioBoxHide) return m === 'hide' ? false : undefined;
        return orig(...args);
      };
    }
    // NB: setOptions/setButtons/setControlsText/setBackTitle are NOT blocked —
    // VK uses them to update dialog state after each successful upload, and that
    // update is part of the chain that actually attaches the track to the user's
    // library (save_audio). Blocking them caused uploads to "succeed" on the
    // upload server but never get committed to the audio list.
  }

  function getUploadModalLayers() {
    const layers = [];
    // New VK: prefer protected zombie (no width/input check needed), then live modal
    const newBox =
      __vmuTrackedUploadBox ||
      document.querySelector('[class*="vkitInternalModalBox"][data-vmu-protected]') ||
      [...document.querySelectorAll('[class*="vkitInternalModalBox"]')]
        .find(m => m.querySelector('input[accept*="audio"], input[accept*="mp3"]') ||
                   m.querySelector('[data-testid="UploadAudio_SelectFileButton"]'));
    if (newBox) {
      layers.push(newBox);
      let p = newBox.parentElement;
      while (p && p !== document.body) { layers.push(p); p = p.parentElement; if (layers.length > 6) break; }
    }
    // Old VK
    const oldBox = document.querySelector('.audio_add_box');
    if (oldBox) {
      layers.push(oldBox, oldBox.closest('.popup_box_container'), oldBox.closest('#box_layer'), oldBox.closest('.box_body'), oldBox.closest('.box_layout'));
    }
    return layers.filter(Boolean);
  }

  function armBoxVisibility() {
    for (const el of getUploadModalLayers()) {
      const cs = getComputedStyle(el);
      if (cs.pointerEvents === 'none') el.style.pointerEvents = 'auto';
      if (parseFloat(cs.opacity || '1') < 0.99) el.style.opacity = '1';
      if (cs.display === 'none') el.style.display = '';
      if (cs.visibility === 'hidden') el.style.visibility = 'visible';
    }
  }

  function clearArmedStyles() {
    for (const el of getUploadModalLayers()) {
      el.style.removeProperty('pointer-events');
      el.style.removeProperty('opacity');
      el.style.removeProperty('display');
      el.style.removeProperty('visibility');
    }
    // Evict elements that React tried to removeChild while we were blocking.
    // React's fiber already considers them gone, so we must do the actual DOM
    // removal ourselves using the original (unpatched) removeChild.
    for (const el of document.querySelectorAll('[data-vmu-protected]')) {
      try { __origRemoveChild.call(el.parentNode, el); } catch(e) {}
    }
  }

  function scanAndPatchAudioBoxes() {
    // Old VK: box instances in _message_boxes
    // Already-patched boxes are skipped BEFORE the DOM lookup — this runs
    // every 300ms, and patchAudioBoxInstance would bail on them anyway.
    const mb = window._message_boxes;
    if (mb) for (const id in mb) {
      if (mb[id] && !mb[id].__vmuPatched && boxHasAudioAddBox(mb[id])) patchAudioBoxInstance(mb[id]);
    }
    // New VK: box instances may be in boxQueue._boxes
    const boxes = window.boxQueue?._boxes;
    if (boxes) for (const id in boxes) {
      if (boxes[id] && !boxes[id].__vmuPatched && boxHasAudioAddBox(boxes[id])) patchAudioBoxInstance(boxes[id]);
    }
  }

  const __vmuBoxQueuePoll = setInterval(() => {
    patchBoxQueue();
    scanAndPatchAudioBoxes();
    patchUploadManager();
    // Take a snapshot whenever VK has a populated slot — overwrites any stale
    // snapshot if VK silently re-initialized between operations.
    if (window.Upload?.options?.[0]) snapshotUploadSlot();
  }, 300);

  window.addEventListener('message', e => {
    if (e.source !== window || !e.data) return;
    if (e.data.type === 'VMU_BLOCK_AUDIO_HIDE') {
      const wasBlocking = __vmuBlockAudioBoxHide;
      if (!e.data.block && e.data.batchId && __vmuTrackedUploadBox?.dataset.vmuTrackedUpload !== e.data.batchId) return;
      if (e.data.block && e.data.batchId) {
        __vmuTrackedUploadBox = [...document.querySelectorAll('[data-vmu-tracked-upload]')]
          .find(box => box.dataset.vmuTrackedUpload === e.data.batchId) || null;
        if (!__vmuTrackedUploadBox) return;
      }
      __vmuSetBlockFlag(e.data.block);
      if (__vmuBlockAudioBoxHide) {
        // entering "hold open" — re-arm in case VK started fading already
        armBoxVisibility();
      } else if (wasBlocking) {
        // leaving "hold open" — strip our inline overrides so VK's natural
        // close animation can run when the user clicks the X.
        clearArmedStyles();
      }
    }
  });

  // Periodic visibility re-arm: between consecutive uploads VK can rev up its
  // close animation between two postMessage frames, leaving the popup faded
  // when we finally block .hide(). The cheap interval below keeps the box
  // clickable for as long as the queue is still working.
  setInterval(() => {
    if (__vmuBlockAudioBoxHide) armBoxVisibility();
  }, 300);

  // ─── Capture VK's own al_audio.php hashes for reuse ───────────────────────────
  window.__vmuHashes = {};
  // Callback for one-shot response capture
  let __savePlaylistCapture = null;
  // Capture audio.editPlaylist params for reorder
  let __editPlaylistCapture = null;
  // createPlaylistViaUI, addTracksToExistingPlaylistViaUI and
  // confirmAddTracksFromCommunity all drive VK's own singleton edit-playlist
  // dialog, and the first two also go through __savePlaylistCapture/
  // __editPlaylistCapture above — module-level state, not per-call. Two
  // overlapping VK_CREATE_PLAYLIST messages used to run createPlaylistViaUI
  // concurrently and clobber each other's capture callback (whichever call's
  // onCapture was registered second would "win" VK's save-playlist response
  // meant for the first), which is exactly what produced two near-identical
  // playlists from what was really one upload.
  //
  // That was fixed by queuing VK_CREATE_PLAYLIST against itself, but
  // createPlaylistViaUI is two phases — create (dialog opens, saves, closes)
  // then, after up to ~20s of polling the DOM for the new playlist with NO
  // dialog open, open a second "add tracks" dialog for it. A
  // VK_ADD_TRACKS_TO_PLAYLIST or VK_CONFIRM_ADD_TRACKS_FROM_COMMUNITY call
  // for a completely different playlist was never part of that queue, so it
  // could open its own dialog in exactly that gap — and when phase two then
  // tried to open ITS dialog, it found the other one busy and threw, leaving
  // the just-created playlist stranded empty with no tracks. Chaining every
  // one of these onto the same promise means a second request that arrives
  // while one is still in flight waits its turn instead of racing it for the
  // dialog (VK_FIND_TRACKS_IN_COMMUNITY is included too since it drives the
  // same add-tracks picker, even though it never saves).
  let __playlistDialogQueue = Promise.resolve();

  // ─── Pending upload → done_add bridge ────────────────────────────────────────
  // VK's upload chain is: <upload-host>/...upload (file transfer) → al_audio.php?act=done_add
  // (commit). Only done_add tells us whether the track was actually attached to
  // the user's audio (it returns payload[0]=0 on success, error code otherwise —
  // e.g. "9|Вы не можете загружать так много аудиозаписей" on rate limit).
  // We defer VK_UPLOAD_DONE until done_add resolves; if done_add doesn't come
  // within a few seconds (older VK flows without it), we fall back to the raw
  // upload response so the queue doesn't hang.
  // FIFO, not keyed by filename: legacy done_add responses don't carry the
  // filename anywhere we can read, only a hash/server pointer. Fine in
  // practice — this is the fallback path for markup without the v2 redirect
  // response below, and VK processes a batch's commits one at a time even
  // when uploads are inflight together.
  const __vmuPendingUploads = [];
  const uploadTracksByFile = new WeakMap();
  let namedUploadTracks = new Map();
  let uploadTracksById = new Map();
  const pendingAudioSaves = new Map();
  const earlyAudioSaves = new Map();

  function audioSaveHash(body) {
    if (body instanceof FormData || body instanceof URLSearchParams) return body.get('hash');
    if (typeof body !== 'string') return null;
    try { return JSON.parse(body)?.hash; } catch {}
    return new URLSearchParams(body).get('hash');
  }

  function uploadTrack(file) {
    return file && (uploadTracksByFile.get(file) || namedUploadTracks.get(`${file.name}\0${file.size}`));
  }

  function finishUploadTransfer(track) {
    if (!track || track.phase === 'cancelled') return;
    track.phase = 'transferred';
    track.abort = null;
  }

  function rememberAudioSave(map, hash, value) {
    map.set(hash, value);
    setTimeout(() => { if (map.get(hash) === value) map.delete(hash); }, 120_000);
  }

  function reportAudioSave(hash, outcome) {
    if (!hash || typeof hash !== 'string') return;
    const pending = pendingAudioSaves.get(hash);
    if (!pending) {
      rememberAudioSave(earlyAudioSaves, hash, outcome);
      return;
    }
    pendingAudioSaves.delete(hash);
    window.postMessage({ type: 'VK_UPLOAD_DONE', ...pending, ...outcome }, '*');
  }

  function uploadErrorDetails() {
    const accountId = String(window.vk?.id || '');
    return { errorAt: Date.now(), accountId: /^\d+$/.test(accountId) ? accountId : null };
  }

  function observeAudioSave(body, responseText, status) {
    let response;
    try { response = JSON.parse(responseText); } catch {}
    const error = response?.error;
    const hash = audioSaveHash(body) || error?.request_params?.find?.(entry => entry.key === 'hash')?.value;
    const errorCode = error?.error_code;
    if (error || status >= 400) {
      reportAudioSave(hash, { error: true, errorCode, errorMsg: error?.error_msg || `ВК вернул HTTP ${status}`, ...uploadErrorDetails() });
    } else if (response?.response != null) {
      const saved = response.response;
      const audioId = saved.owner_id && saved.id ? `${saved.owner_id}_${saved.id}` : null;
      reportAudioSave(hash, { confirmed: true, savedAudio: audioId ? { id: audioId, addedAt: saved.date } : null });
    }
  }

  function isAudioSaveUrl(url) {
    try {
      const parsed = new URL(url, location.href);
      return /^(?:[\w-]+\.)*api\.vk\.(ru|com)$/.test(parsed.hostname) && parsed.pathname === '/method/audio.save';
    } catch { return false; }
  }
  function emitDoneFromDoneAdd(text) {
    if (!__vmuPendingUploads.length) return false;
    const pending = __vmuPendingUploads.shift();
    clearTimeout(pending.timer);
    let code, errArr;
    try {
      const d = JSON.parse(text);
      code = d?.payload?.[0];
      errArr = d?.payload?.[1];
    } catch {
      window.postMessage({ type: 'VK_UPLOAD_DONE', fileName: pending.fileName, trackId: pending.trackId }, '*');
      return true;
    }
    if (code === 0 || code === '0') {
      window.postMessage({ type: 'VK_UPLOAD_DONE', confirmed: true, response: text, fileName: pending.fileName, trackId: pending.trackId }, '*');
    } else {
      let msg = 'Ошибка загрузки';
      if (Array.isArray(errArr) && errArr[0]) {
        let raw = String(errArr[0]).replace(/^"+|"+$/g, '');
        const pipe = raw.indexOf('|');
        if (pipe >= 0) raw = raw.slice(pipe + 1);
        msg = raw.replace(/<br\s*\/?>/gi, ' ').replace(/\\"/g, '"').trim() || msg;
      }
      console.log('[VMU UPLOAD] done_add error code=', code, 'msg=', msg);
      window.postMessage({ type: 'VK_UPLOAD_DONE', error: true, errorMsg: msg, errorCode: code, fileName: pending.fileName, trackId: pending.trackId, ...uploadErrorDetails() }, '*');
    }
    return true;
  }
  function deferUploadDone(uploadResponseText, fileName, trackId) {
    // New VK v2 API path: upload server replies with {"redirect":"vk.com/audio.php?act=done_add&audio={...}"}
    // The frontend never re-fetches that URL via XHR/fetch — VK uses navigation
    // (form/sendBeacon) for it, so the al_audio.php hook below never fires.
    // We must follow the redirect ourselves to commit the track to the library,
    // and we can also resolve VK_UPLOAD_DONE immediately (no 8s wait).
    try {
      const r = JSON.parse(uploadResponseText);
      // Detect VK rate-limit / size / quality errors that come back at the
      // upload-server stage with no "redirect" field.
      if (r && (r.error_code != null || r.error != null) && !r.redirect) {
        const code = r.error_code ?? r.error?.error_code;
        const msg = r.error_msg || r.error?.error_msg || (typeof r.error === 'string' ? r.error : '') || `Ошибка ВК${code == null ? '' : ' (' + code + ')'}`;
        trace('[VMU UPLOAD] upload-server error: ' + msg);
        window.postMessage({ type: 'VK_UPLOAD_DONE', error: true, errorMsg: msg, errorCode: code, fileName, trackId, ...uploadErrorDetails() }, '*');
        return;
      }
      if (r && typeof r.redirect === 'string' && r.redirect.includes('done_add')) {
        // v2 upload server returned a "redirect" URL that points to done_add
        // with an audio={...sha,hash,server,...} payload. Whether we need to
        // follow it depends on which path drove this upload:
        //   • Upload.onFileApiSend (native, every file now): VK's React UI
        //     eats this response itself, navigates to the redirect (via
        //     form/sendBeacon), and the library gets the new track.
        //     Following it ourselves would double-commit.
        //   • doDirectUpload (frozen fallback): VK's UI is gone by the time
        //     the upload response comes back, so nobody follows the
        //     redirect. Without our fetch the track sits on the upload host
        //     forever and never attaches to the user's audio library.
        let sha = '';
        try {
          const audioEnc = r.redirect.match(/[?&]audio=([^&]+)/)?.[1];
          if (audioEnc) {
            const audio = JSON.parse(decodeURIComponent(audioEnc));
            sha = (audio.sha || '').slice(0, 12);
          }
        } catch {}
        const weDrove = !!window.__vmuOurUpload;
        window.__vmuOurUpload = false;
        if (!weDrove && trackId) {
          window.postMessage({ type: 'VK_UPLOAD_SAVING', fileName, trackId }, '*');
          if (r.hash && typeof r.hash === 'string') {
            rememberAudioSave(pendingAudioSaves, r.hash, { fileName, trackId });
            if (earlyAudioSaves.has(r.hash)) {
              const outcome = earlyAudioSaves.get(r.hash);
              earlyAudioSaves.delete(r.hash);
              reportAudioSave(r.hash, outcome);
            }
          }
          return;
        }
        if (weDrove) {
          trace('[VMU UPLOAD] v2 upload ok sha=' + sha + ' — following redirect to commit');
          // Normalise //vk.com/... shape and follow with cookies so the server
          // attaches the track to this user's library.
          let redirectUrl = r.redirect;
          if (redirectUrl.startsWith('//')) redirectUrl = location.protocol + redirectUrl;
          else if (redirectUrl.startsWith('/')) redirectUrl = location.origin + redirectUrl;
          origFetch(redirectUrl, { method: 'GET', credentials: 'include' })
            .then(resp => {
              trace('[VMU UPLOAD] redirect commit status=' + resp.status);
              window.postMessage({ type: 'VK_UPLOAD_DONE', response: uploadResponseText, fileName, trackId }, '*');
            })
            .catch(err => {
              trace('[VMU UPLOAD] redirect commit failed: ' + err.message);
              // Still resolve — the upload itself succeeded, even if the commit
              // navigation failed the row UI shouldn't hang forever.
              window.postMessage({ type: 'VK_UPLOAD_DONE', response: uploadResponseText, fileName, trackId }, '*');
            });
          return;
        }
        trace('[VMU UPLOAD] v2 upload ok sha=' + sha + ' (VK UI will commit)');
        window.postMessage({ type: 'VK_UPLOAD_DONE', response: uploadResponseText, fileName, trackId }, '*');
        return;
      }
    } catch {}
    // Legacy VK path: wait for al_audio.php?act=done_add XHR
    const pending = { response: uploadResponseText, fileName, trackId, timer: null };
    pending.timer = setTimeout(() => {
      const idx = __vmuPendingUploads.indexOf(pending);
      if (idx === -1) return;
      console.log('[VMU UPLOAD] done_add timeout — flushing raw upload response for', fileName);
      __vmuPendingUploads.splice(idx, 1);
      window.postMessage({ type: 'VK_UPLOAD_DONE', response: pending.response, fileName: pending.fileName, trackId }, '*');
    }, 8000);
    __vmuPendingUploads.push(pending);
  }

  function parseBodyStr(body) {
    if (body instanceof URLSearchParams) return body.toString();
    if (typeof body === 'string') return body;
    if (body instanceof FormData) return [...body.entries()].map(([k,v]) => `${k}=${v}`).join('&');
    return '';
  }

  function extractAct(bodyStr, url) {
    return bodyStr.match(/(?:^|&)act=([^&]+)/)?.[1]
      || url.match(/[?&]act=([^&]+)/)?.[1]
      || '';
  }

  function extractHash(bodyStr) {
    return bodyStr.match(/(?:^|&)hash=([^&]+)/)?.[1] || '';
  }

  // Audio file upload host — VK moved this off pu.vk.com/vkontakte.ru at some
  // point in 2026 onto a per-upload numbered subdomain of ms.vk.ru (observed
  // live: https://652221.ms.vk.ru/, https://632221.ms.vk.ru/ — the number
  // isn't a fixed id, so match the parent domain, not a literal host).
  // Missing this host meant neither interceptor below ever recognized the
  // real upload request, so deferUploadDone() never ran and the queue just
  // sat on "uploading…" until the 90s timeout in content.js gave up — kept
  // the old hosts too in case VK serves either depending on region/rollout.
  function isVkUploadUrl(url, body) {
    if (/^https:\/\/pu\.vk\.ru\/gu\/audio\//.test(url)) return true;
    if (url.includes('pu.vk.com') || url.includes('vkontakte.ru') || url.includes('upload.php')) return true;
    // VK's audio upload host is <digits>.ms.vk.ru — but so is the music
    // long-poll, which is hit at the bare origin (no path) every ~30 s with
    // no file attached. Matching that too made deferUploadDone() queue a
    // phantom upload each time, which 8 s later logged «done_add timeout —
    // flushing raw upload response for null» and posted a VK_UPLOAD_DONE for
    // a file that never existed (seen live on an idle /audios page). A real
    // upload either has a path of its own or carries the file in its body.
    if (!url.includes('.ms.vk.ru')) return false;
    try { if (new URL(url, location.href).pathname.replace(/\/+$/, '')) return true; } catch {}
    return !!(body && extractUploadFileName(body));
  }

  // Pull the File out of a multipart upload body to identify WHICH queued
  // track a given upload request belongs to. Needed because native batch
  // uploads (see VK_INJECT_FILES) can have several of these in flight/
  // pending at once — a single global "current upload" no longer identifies
  // anything.
  function extractUploadFile(body) {
    try {
      if (body instanceof FormData) {
        for (const v of body.values()) {
          if (v instanceof File) return v;
        }
      }
    } catch {}
    return null;
  }
  function extractUploadFileName(body) { return extractUploadFile(body)?.name || null; }

  // fileName -> in-flight XHR, so VMU_CANCEL_UPLOAD can abort the ONE the
  // user clicked ✕ on instead of whatever happens to be "current".
  window.__vmuCurrentUploads = window.__vmuCurrentUploads || new Map();

  // playlists_edit_data carries owner_id/playlist_id for the "Редактирование
  // плейлиста" popup — the only place the sort-toggle feature can learn them
  // when the popup was opened by clicking a card rather than a ?z=audio_playlist-…
  // deep link (no ids in location.href then). Read off VK's own outgoing
  // request instead of guessing from the DOM.
  function relayEditPlaylistIds(bodyStr) {
    try {
      const params = new URLSearchParams(bodyStr || '');
      const ownerId = params.get('owner_id');
      const playlistId = params.get('playlist_id');
      if (ownerId && playlistId) window.postMessage({ type: 'VKD_EDIT_PLAYLIST_IDS', ownerId, playlistId }, '*');
    } catch {}
  }

  // ─── XHR interceptor ──────────────────────────────────────────────────────────
  const origOpen = XMLHttpRequest.prototype.open;
  const origSend = XMLHttpRequest.prototype.send;

  XMLHttpRequest.prototype.open = function (method, url, ...rest) {
    this._vkUrl = url;
    return origOpen.call(this, method, url, ...rest);
  };

  XMLHttpRequest.prototype.send = function (body) {
    if (!this._vkUrl) return origSend.call(this, body);
    const url = this._vkUrl;

    const isUploadUrl = isVkUploadUrl(url, body);
    if (isUploadUrl) {
      const xhr = this;
      const file = extractUploadFile(body);
      const fileName = file?.name || null;
      const track = uploadTrack(file);
      const trackId = track?.id;
      if (track?.phase === 'cancelled') {
        // Let VK's own error handler advance its queue without sending bytes.
        queueMicrotask(() => {
          xhr.abort();
          xhr.dispatchEvent(new ProgressEvent('abort'));
          xhr.dispatchEvent(new ProgressEvent('loadend'));
        });
        return;
      }
      if (track?.phase === 'waiting' || track?.phase === 'uploading') {
        track.phase = 'uploading';
        track.abort = () => xhr.abort();
      }
      xhr._vmuFileName = fileName;
      if (fileName) window.__vmuCurrentUploads.set(fileName, xhr);
      window.__vmuCurrentUpload = xhr; // last-writer-wins alias, kept for the frozen direct pipeline
      window.__vmuLastUploadUrl = url; // saved for zombie-mode direct uploads
      console.log('[VMU XHR] upload start', url.slice(0, 80), 'file=', fileName);
      // Batches are handed to VK all at once now, but VK still transfers
      // files one request at a time — this is the earliest real signal that
      // THIS file's transfer actually began, so content.js can flip only
      // this row to "uploading" instead of spinning the whole batch from
      // the moment it was sent.
      if (fileName) window.postMessage({ type: 'VK_UPLOAD_STARTED', fileName, trackId }, '*');
      if (xhr.upload) {
        xhr.upload.addEventListener('progress', (e) => {
          if (e.lengthComputable) {
            window.postMessage({ type: 'VK_UPLOAD_PROGRESS', loaded: e.loaded, total: e.total, fileName, trackId }, '*');
          }
        });
      }
      this.addEventListener('load', () => {
        if (track?.phase === 'cancelled') return;
        finishUploadTransfer(track);
        console.log('[VMU XHR] load', xhr.status, (xhr.responseText || '').slice(0, 200), 'file=', fileName);
        if (fileName) window.__vmuCurrentUploads.delete(fileName);
        if (window.__vmuCurrentUpload === xhr) window.__vmuCurrentUpload = null;
        if (xhr.status >= 400) {
          window.postMessage({ type: 'VK_UPLOAD_DONE', error: true, errorCode: xhr.status, errorMsg: `ВК вернул HTTP ${xhr.status}`, fileName, trackId, ...uploadErrorDetails() }, '*');
        } else deferUploadDone(xhr.responseText, fileName, trackId);
      });
      this.addEventListener('error', () => {
        if (track?.phase === 'cancelled') return;
        finishUploadTransfer(track);
        console.log('[VMU XHR] error', 'file=', fileName);
        if (fileName) window.__vmuCurrentUploads.delete(fileName);
        if (window.__vmuCurrentUpload === xhr) window.__vmuCurrentUpload = null;
        window.postMessage({ type: 'VK_UPLOAD_DONE', error: true, fileName, trackId }, '*');
      });
      this.addEventListener('abort', () => {
        console.log('[VMU XHR] abort', 'file=', fileName);
        if (fileName) window.__vmuCurrentUploads.delete(fileName);
        if (window.__vmuCurrentUpload === xhr) window.__vmuCurrentUpload = null;
        if (track?.phase === 'cancelled') return;
        finishUploadTransfer(track);
        window.postMessage({ type: 'VK_UPLOAD_DONE', error: true, aborted: true, fileName, trackId }, '*');
      });
    }
    if (isAudioSaveUrl(url)) {
      this.addEventListener('load', () => observeAudioSave(body, this.responseText, this.status));
      this.addEventListener('error', () => reportAudioSave(audioSaveHash(body), { unconfirmedMsg: 'Связь с ВК оборвалась при сохранении. Результат не подтверждён.' }));
    }

    // Capture hashes from VK's own al_audio.php calls
    if (url.includes('al_audio.php')) {
      const bStr = parseBodyStr(body);
      const act = extractAct(bStr, url);
      const hash = extractHash(bStr);
      if (hash) { window.__vmuHashes[act || '_page'] = hash; window.__vmuHashes._page = hash; }
      if (act === 'playlists_edit_data') relayEditPlaylistIds(bStr);

      const xhr = this;
      this.addEventListener('load', () => {
        // VK uses save_playlist on personal pages, playlists_edit_data on group pages
        if ((act === 'save_playlist' || act === 'playlists_edit_data') && __savePlaylistCapture) {
          const cb = __savePlaylistCapture;
          __savePlaylistCapture = null;
          cb(xhr.responseText);
        }
        if (act === 'done_add') {
          if (!window.__vmuDoneAddTemplate) window.__vmuDoneAddTemplate = bStr;
          emitDoneFromDoneAdd(xhr.responseText);
        }
        try {
          const d = parseJsonOnce(xhr.responseText);
          if (d?.payload) walkForHashes(d.payload);
        } catch {}
      });
    }

    // Capture audio.editPlaylist API calls (VK's new API for saving playlists)
    if (url.includes('audio.editPlaylist')) {
      const bStr = parseBodyStr(body);
      if (__editPlaylistCapture) {
        const cb = __editPlaylistCapture;
        __editPlaylistCapture = null;
        cb(bStr);
      }
    }

    // Capture audio.getUploadServer URL+body — needed to mint fresh JWT URLs ourselves
    // for second-and-later files (VK only calls this once per dialog open).
    // URL carries query params (v, client_id) required by the API, body carries auth+group.
    if (url.includes('audio.getUploadServer')) {
      window.__vmuGetUploadServerUrl = url;
      window.__vmuGetUploadServerBody = parseBodyStr(body);
    }

    // Capture audio data for playlist download (fires on any al_audio.php response).
    // Only hooked for URLs processForAudioData would accept anyway — it
    // bails on everything else as its first step, so hooking every other
    // XHR on the page (feed, messenger, ...) just to read responseText and
    // immediately return was pure overhead.
    if (isAudioDataUrl(url)) {
      const _xhrDl = this, _urlDl = url;
      _xhrDl.addEventListener('load', () => { try { processForAudioData(_urlDl, _xhrDl.responseText); } catch {} });
    }

    return origSend.call(this, body);
  };

  // ─── Fetch interceptor ────────────────────────────────────────────────────────
  const origFetch = window.fetch;
  window.fetch = async function (...args) {
    const url = typeof args[0] === 'string' ? args[0] : (args[0]?.url || '');
    const isUploadUrl = isVkUploadUrl(url, args[1]?.body);
    if (isUploadUrl) {
      const request = args[0];
      const filePromise = args[1]?.body == null && request instanceof Request
        ? request.clone().formData().then(extractUploadFile, () => null)
        : Promise.resolve(extractUploadFile(args[1]?.body));
      const file = await filePromise;
      const track = uploadTrack(file);
      const info = { fileName: file?.name || null, trackId: track?.id };
      if (track?.phase === 'cancelled') throw new DOMException('Upload cancelled', 'AbortError');
      if (track?.phase === 'waiting' || track?.phase === 'uploading') {
        const controller = new AbortController();
        const originalSignal = args[1]?.signal !== undefined
          ? args[1].signal : request instanceof Request ? request.signal : null;
        const signal = originalSignal ? AbortSignal.any([originalSignal, controller.signal]) : controller.signal;
        args[1] = { ...args[1], signal };
        track.phase = 'uploading';
        track.abort = () => controller.abort();
      }
      if (info.fileName) window.postMessage({ type: 'VK_UPLOAD_STARTED', ...info }, '*');
      window.__vmuLastUploadUrl = url; // saved for zombie-mode direct uploads
      return origFetch.apply(this, args).then(result => {
        if (track?.phase === 'cancelled') throw new DOMException('Upload cancelled', 'AbortError');
        finishUploadTransfer(track);
        result.clone().text().then(body => {
          if (!result.ok) window.postMessage({ type: 'VK_UPLOAD_DONE', error: true, errorCode: result.status, errorMsg: `ВК вернул HTTP ${result.status}`, ...info, ...uploadErrorDetails() }, '*');
          else deferUploadDone(body, info.fileName, info.trackId);
        }).catch(() => window.postMessage({ type: 'VK_UPLOAD_DONE', ...info }, '*'));
        return result;
      }, err => {
        if (track?.phase !== 'cancelled') {
          finishUploadTransfer(track);
          window.postMessage({ type: 'VK_UPLOAD_DONE', error: true, ...info }, '*');
        }
        throw err;
      });
    }

    const save = isAudioSaveUrl(url);
    const saveBody = save && args[1]?.body == null && args[0] instanceof Request
      ? args[0].clone().text().catch(() => null)
      : Promise.resolve(args[1]?.body);
    const result = await origFetch.apply(this, args).catch(err => {
      if (save) saveBody.then(body => reportAudioSave(audioSaveHash(body), { unconfirmedMsg: 'Связь с ВК оборвалась при сохранении. Результат не подтверждён.' }));
      throw err;
    });

    // One clone+text() shared by every consumer below (al_audio.php responses
    // used to be cloned and decoded twice — hash capture, then track
    // capture). Still created synchronously, before `result` is handed back
    // to the page, so the body can't already be consumed by then.
    let _bodyTextP = null;
    const bodyText = () => (_bodyTextP ||= result.clone().text());
    if (save) Promise.all([saveBody, bodyText()]).then(([body, response]) => observeAudioSave(body, response, result.status)).catch(() => {});

    if (url.includes('al_audio.php')) {
      const bStr = parseBodyStr(args[1]?.body);
      const act = extractAct(bStr, url);
      const hash = extractHash(bStr);
      if (hash) { window.__vmuHashes[act || '_page'] = hash; window.__vmuHashes._page = hash; }
      if (act === 'playlists_edit_data') relayEditPlaylistIds(bStr);

      bodyText().then(text => {
        if ((act === 'save_playlist' || act === 'playlists_edit_data') && __savePlaylistCapture) {
          const cb = __savePlaylistCapture;
          __savePlaylistCapture = null;
          cb(text);
        }
        if (act === 'done_add') {
          if (!window.__vmuDoneAddTemplate) window.__vmuDoneAddTemplate = bStr;
          emitDoneFromDoneAdd(text);
        }
        try {
          const d = parseJsonOnce(text);
          if (d?.payload) walkForHashes(d.payload);
        } catch {}
      }).catch(() => {});
    }

    // Capture audio.editPlaylist API calls (VK's new API for saving playlists)
    if (url.includes('audio.editPlaylist')) {
      const bStr = parseBodyStr(args[1]?.body);
      if (__editPlaylistCapture) {
        const cb = __editPlaylistCapture;
        __editPlaylistCapture = null;
        cb(bStr);
      }
    }

    // Capture audio.getUploadServer URL+body — see XHR side above for rationale
    if (url.includes('audio.getUploadServer')) {
      window.__vmuGetUploadServerUrl = url;
      window.__vmuGetUploadServerBody = parseBodyStr(args[1]?.body);
    }

    // Capture audio data for playlist download. Modern API calls (batch.call
    // etc.) now come back from web.api.vk.ru instead of api.vk.com, so match
    // on the domain-agnostic /method/ path like processForAudioData's own
    // guard below already does — a literal api.vk.com check alone silently
    // drops every response since VK moved the API host.
    if (isAudioDataUrl(url)) {
      bodyText().then(t => { try { processForAudioData(url, t); } catch {} }).catch(() => {});
    }

    return result;
  };

  // The URLs whose responses processForAudioData inspects — kept in one
  // place so the XHR/fetch hooks can skip everything else without touching
  // the response at all.
  function isAudioDataUrl(url) {
    return url.includes('al_audio') || url.includes('/method/') || url.includes('api.vk.com');
  }

  // Literal shape of an array-form track as tryEmitTrack reads it: two
  // numbers (id, owner), a url (string or null/number), then title and
  // artist strings. Only used as a cheap "worth parsing?" pre-check.
  const AUDIO_ARRAY_TRACK_RE = /\[\s*-?\d+\s*,\s*-?\d+\s*,\s*(?:"(?:[^"\\]|\\.)*"|null|-?\d+)\s*,\s*"(?:[^"\\]|\\.)*"\s*,\s*"/;

  // One-entry parse cache. An al_audio.php response is JSON-parsed by the
  // hash-capture step and again by processForAudioData right after it, on
  // the very same string; neither walker mutates what it's handed, so the
  // second call can just reuse the first parse. Dropped at the end of the
  // current task so a multi-MB parsed payload isn't kept alive afterwards.
  let __vmuJsonText = null, __vmuJsonVal = null, __vmuJsonClearT = null;
  function parseJsonOnce(text) {
    if (text === __vmuJsonText) return __vmuJsonVal;
    const val = JSON.parse(text);
    __vmuJsonText = text; __vmuJsonVal = val;
    if (!__vmuJsonClearT) __vmuJsonClearT = setTimeout(() => { __vmuJsonText = __vmuJsonVal = __vmuJsonClearT = null; }, 0);
    return val;
  }

  function walkForHashes(obj, depth = 0) {
    if (!obj || typeof obj !== 'object' || depth > 4) return;
    for (const [k, v] of Object.entries(obj)) {
      if (typeof v === 'string' && v.length >= 25 && /^[a-zA-Z0-9_\-]+$/.test(v)) {
        if (k.includes('hash') || k.includes('Hash')) window.__vmuHashes[k] = v;
      }
      walkForHashes(v, depth + 1);
    }
  }

  // ─── Audio capture for playlist download ──────────────────────────────────────

  const _dlSeen = new Set();

  // ─── Capture playlist access_hash from execute responses ────────────────────
  function capturePlaylistMeta(obj, depth) {
    if (!obj || depth > 10) return;
    if (typeof obj === 'object' && !Array.isArray(obj)) {
      if (typeof obj.id === 'number' && typeof obj.owner_id === 'number') {
        const h = obj.access_hash || obj.access_key;
        if (typeof h === 'string' && h.length >= 6) {
          window.__vmuHashes['ph_' + obj.owner_id + '_' + obj.id] = h;
        }
      }
      for (const v of Object.values(obj)) capturePlaylistMeta(v, depth + 1);
    } else if (Array.isArray(obj)) {
      for (const v of obj) capturePlaylistMeta(v, depth + 1);
    }
  }

  function processForAudioData(url, text) {
    if (!text || text.length < 20) return;
    if (!isAudioDataUrl(url)) return;
    // al_audio.php is music-only and always walked. /method/ and api.vk.com
    // carry the whole site's API traffic (wall, groups, account, ...), and
    // the walkers below can only ever find something in a response that
    // literally contains one of these markers: "artist" (an audio object —
    // tryEmitTrackObj needs that key), "access_hash"/"access_key" (a
    // playlist's hash — capturePlaylistMeta; verified live that
    // catalog.getSection playlist grids carry access_key with NO "artist"
    // anywhere), or the array shape tryEmitTrack reads ([id, owner, url,
    // "title", "artist", ...] — no key names to match on, so it's matched by
    // its literal shape). Anything else would parse a big JSON body and walk
    // it for nothing.
    if (!url.includes('al_audio')
        && !text.includes('"artist"') && !text.includes('"access_hash"')
        && !text.includes('"access_key"') && !AUDIO_ARRAY_TRACK_RE.test(text)) return;
    try {
      const stripped = text.replace(/^<!--[\s\S]*?-->/, '').trim();
      const parsed = parseJsonOnce(stripped);
      capturePlaylistMeta(parsed, 0);
      walkForAudio(parsed, 0);
    } catch {
      try {
        const parsed = parseJsonOnce(text);
        capturePlaylistMeta(parsed, 0);
        walkForAudio(parsed, 0);
      } catch {}
    }
  }

  function walkForAudio(obj, depth) {
    if (!obj || depth > 12) return;
    if (Array.isArray(obj)) {
      if (!tryEmitTrack(obj)) obj.forEach(v => walkForAudio(v, depth + 1));
    } else if (typeof obj === 'object') {
      if (!tryEmitTrackObj(obj)) {
        for (const v of Object.values(obj)) walkForAudio(v, depth + 1);
      }
    }
  }

  function tryEmitTrackObj(obj) {
    const id = obj.id, ownerId = obj.owner_id, title = obj.title, artist = obj.artist;
    if (typeof id !== 'number' || typeof ownerId !== 'number') return false;
    if (typeof title !== 'string' || typeof artist !== 'string') return false;
    const trackId = `${ownerId}_${id}`;
    if (_dlSeen.has(trackId)) return true;
    _dlSeen.add(trackId);
    const cs = s => typeof s === 'string' ? s.replace(/<[^>]+>/g, '').trim() : String(s || '').trim();
    // No explicit "blocked" flag in audio.get's response — same signal the
    // React-fiber DOM read uses elsewhere (entity.data.url === null).
    window.postMessage({ type: 'VKD_TRACK', track: { id: trackId, title: cs(title), artist: cs(artist), duration: obj.duration || 0, url: obj.url || null, isBlocked: !obj.url } }, '*');
    return true;
  }

  function tryEmitTrack(arr) {
    if (!Array.isArray(arr) || arr.length < 5) return false;
    const [id, ownerId, url, title, artist, duration] = arr;
    if (typeof id !== 'number' || typeof ownerId !== 'number') return false;
    if (typeof title !== 'string' || typeof artist !== 'string') return false;
    const trackId = `${ownerId}_${id}`;
    if (_dlSeen.has(trackId)) return true;
    _dlSeen.add(trackId);
    const cs = s => typeof s === 'string' ? s.replace(/<[^>]+>/g, '').trim() : String(s || '').trim();
    const realUrl = typeof url === 'string' ? vkAudioDecode(url) : url;
    window.postMessage({
      type: 'VKD_TRACK',
      track: { id: trackId, title: cs(title), artist: cs(artist), duration: duration || 0, url: realUrl || null }
    }, '*');
    return true;
  }

  // ─── Message dispatcher ────────────────────────────────────────────────────────
  window.addEventListener('message', function (e) {
    if (!e.data || e.source !== window) return;

    switch (e.data.type) {

      // Simple, safe hand-off used while the rich queue (VK_INJECT_FILES,
      // below) is frozen: drop every file straight onto VK's own hidden
      // native input and let VK's own change-handler take it from there —
      // no attempt to observe or correlate the actual network transfer,
      // since that's what turned out unreliable. Fire-and-forget by design.
      case 'VK_HANDOFF_FILES': {
        const batchId = e.data.batchId;
        const items = e.data.items || [];
        const trackIds = items.map(item => item.trackId).filter(Boolean);
        if (batchId) {
          namedUploadTracks = new Map();
          uploadTracksById = new Map();
        }
        const files = items.map(it => {
          const file = new File([it.buffer], it.name, { type: it.mimeType || 'audio/mpeg' });
          if (it.trackId) {
            const track = { id: it.trackId, batchId, phase: 'waiting', abort: null };
            uploadTracksByFile.set(file, track);
            uploadTracksById.set(track.id, track);
            const key = `${file.name}\0${file.size}`;
            namedUploadTracks.set(key, namedUploadTracks.has(key) ? null : track);
          }
          return file;
        });
        console.log('[VMU HANDOFF] sending', files.length, 'file(s) straight to VK\'s native input:', files.map(f => f.name).join(', '));
        let tries = 0;
        (function tryInject() {
          const input = batchId
            ? (__vmuTrackedUploadBox?.dataset.vmuTrackedUpload === batchId
              ? __vmuTrackedUploadBox.querySelector('[data-vmu-vk="1"]') : null)
            : document.querySelector('[data-vmu-vk="1"]');
          if (input) {
            const dt = new DataTransfer();
            for (const file of files) {
              if (uploadTrack(file)?.phase !== 'cancelled') dt.items.add(file);
            }
            if (dt.files.length) {
              input.files = dt.files;
              input.dispatchEvent(new Event('change', { bubbles: true }));
            }
            console.log('[VMU HANDOFF] dispatched change on native input');
            window.postMessage({ type: 'VK_HANDOFF_DISPATCHED', ok: true, batchId, trackIds }, '*');
          } else if (tries++ < 15) {
            setTimeout(tryInject, 200);
          } else {
            console.log('[VMU HANDOFF] no native input found — giving up');
            window.postMessage({ type: 'VK_HANDOFF_DISPATCHED', ok: false, batchId, trackIds }, '*');
          }
        })();
        break;
      }

      case 'VMU_STOP_UPLOAD_BATCH': {
        const { batchId } = e.data;
        if (!batchId) break;
        const stopped = [...uploadTracksById.values()].filter(track =>
          track.batchId === batchId && track.phase !== 'transferred');
        // Mark every queued file first: aborting an active request can make
        // VK immediately dispatch the next one.
        for (const track of stopped) track.phase = 'cancelled';
        for (const track of stopped) {
          try { track.abort?.(); } catch {}
          track.abort = null;
        }
        window.postMessage({ type: 'VK_UPLOAD_BATCH_STOPPED', batchId, trackIds: stopped.map(track => track.id) }, '*');
        break;
      }

      case 'VMU_CANCEL_UPLOAD': {
        const { fileName, trackId } = e.data;
        if (trackId) {
          const track = uploadTracksById.get(trackId);
          const ok = !!track && track.phase !== 'transferred';
          if (ok && track.phase !== 'cancelled') {
            track.phase = 'cancelled';
            track.abort?.();
            track.abort = null;
          }
          window.postMessage({ type: 'VK_UPLOAD_CANCEL_RESULT', trackId, ok }, '*');
          break;
        }
        if (fileName && window.__vmuCurrentUploads?.has(fileName)) {
          try { window.__vmuCurrentUploads.get(fileName).abort(); } catch {}
          window.__vmuCurrentUploads.delete(fileName);
        } else if (!fileName && window.__vmuCurrentUpload) {
          // No fileName given (older caller) — best effort, abort whatever's current.
          try { window.__vmuCurrentUpload.abort(); } catch {}
          window.__vmuCurrentUpload = null;
        }
        break;
      }

      case 'VK_INJECT_FILES': {
        const items = e.data.items || [];
        const files = items.map(it => new File([it.buffer], it.name, { type: it.mimeType || 'audio/mpeg' }));
        console.log('[VMU INJECT] received batch:', files.map(f => f.name + ' (' + f.size + 'b)').join(', '));

        // FROZEN (see USE_DIRECT_UPLOAD_PIPELINE above) — kept for the day VK
        // breaks native multi-file upload again, not called by default.
        // Direct v2 pipeline: mint a fresh JWT through audio.getUploadServer
        // ourselves, then POST the file. fetch wrapper's deferUploadDone() will
        // see the {"redirect":...} response and (because we set __vmuOurUpload)
        // follow that redirect to commit the track to the library. One JWT is
        // only good for one file, so a batch still needs one call per file
        // here — this path just skips VK's own Upload manager entirely.
        async function doDirectUpload(file) {
          const tmpl = window.__vmuGetUploadServerBody;
          const gusUrl = window.__vmuGetUploadServerUrl || 'https://api.vk.com/method/audio.getUploadServer';
          if (!tmpl) {
            window.postMessage({ type: 'VK_UPLOAD_DONE', error: true, errorMsg: 'no getUploadServer template', fileName: file.name }, '*');
            return;
          }
          trace('[VMU INJECT] doDirectUpload file="' + file.name + '" size=' + file.size);
          let uploadUrl;
          try {
            const r = await window.fetch(gusUrl, {
              method: 'POST',
              headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' },
              body: tmpl,
              credentials: 'include',
            });
            const j = await r.json();
            uploadUrl = j?.response?.upload_url;
            if (!uploadUrl) throw new Error('no upload_url; resp=' + JSON.stringify(j).slice(0, 200));
            // Token is the segment after ?token= — log a short tail to verify uniqueness per file
            const tokTail = (uploadUrl.match(/token=([^&]+)/)?.[1] || '').slice(-12);
            trace('[VMU INJECT] fresh upload_url tokTail=…' + tokTail + ' for "' + file.name + '"');
          } catch (err) {
            console.log('[VMU INJECT] getUploadServer failed:', err.message);
            window.postMessage({ type: 'VK_UPLOAD_DONE', error: true, errorMsg: 'getUploadServer: ' + err.message, fileName: file.name }, '*');
            return;
          }
          const fd = new FormData();
          fd.append('file', file, file.name);
          // Mark that WE drove this upload (not VK's Upload manager). When the
          // upload host's response comes back with a `redirect` URL,
          // deferUploadDone checks this flag — if we drove it, no VK UI is
          // alive to follow the redirect, so we must fetch it ourselves to
          // commit the track to the library.
          window.__vmuOurUpload = true;
          // Use XHR (not fetch): the XHR interceptor above auto-attaches
          // upload.progress → VK_UPLOAD_PROGRESS so the row's progress bar
          // animates, tracks it in __vmuCurrentUploads for cancel, and fires
          // deferUploadDone on `load` (which detects v2 {"redirect":...}
          // and emits VK_UPLOAD_DONE, tagged with this file's name).
          const xhr = new XMLHttpRequest();
          xhr.open('POST', uploadUrl);
          xhr.send(fd);
        }

        if (USE_DIRECT_UPLOAD_PIPELINE && window.__vmuGetUploadServerBody && window.__vmuGetUploadServerUrl) {
          console.log('[VMU INJECT] using direct v2 pipeline (frozen path forced on) for', files.length, 'file(s)');
          files.forEach(doDirectUpload);
          window.postMessage({ type: 'VK_FILES_INJECTED', ok: true, native: false }, '*');
          break;
        }

        // Native-first for the WHOLE batch in one call — VK's own queue
        // handles sequencing/progress for every file in it now, so there's
        // no need to drive files through one at a time any more. Reset the
        // upload slot first so onFileApiSend treats this as a fresh send
        // instead of tripping over state left by a previous batch.
        if (!window.Upload?.options?.[0]) {
          const restored = restoreUploadSlot();
          console.log('[VMU INJECT] slot was empty, restored=', restored);
        } else {
          const o = window.Upload.options[0];
          o.uploading = false;
          o.filesQueue = [];
          o.filesTotalSize = 0;
          o.filesTotalCount = 0;
          o.filesLoadedSize = 0;
          o.filesLoadedCount = 0;
          delete window.cur?.multiProgressIndex;
          delete window.cur?.fileApiUploadStarted;
        }

        try {
          if (window.Upload && typeof window.Upload.onFileApiSend === 'function' && window.Upload.options?.[0]) {
            console.log('[VMU INJECT] driving batch via Upload.onFileApiSend (native), count=', files.length);
            Promise.resolve(window.Upload.onFileApiSend(0, files)).catch(err => {
              console.log('[VMU INJECT] onFileApiSend rejected:', err?.message || err);
            });
            window.postMessage({ type: 'VK_FILES_INJECTED', ok: true, native: true }, '*');
            break;
          }
        } catch (err) { console.log('[VMU INJECT] direct call failed:', err.message); }

        // Native path unavailable (no window.Upload) — try the frozen direct
        // pipeline if we have a captured template, before giving up to the
        // DOM-input fallback below.
        if (window.__vmuGetUploadServerBody && window.__vmuGetUploadServerUrl) {
          console.log('[VMU INJECT] native path unavailable, falling back to direct pipeline for', files.length, 'file(s)');
          files.forEach(doDirectUpload);
          window.postMessage({ type: 'VK_FILES_INJECTED', ok: true, native: false }, '*');
          break;
        }

        // Final fallback: try VK's own DOM input with every file at once
        let tries = 0;
        (function tryInject() {
          const input = document.querySelector('[data-vmu-vk="1"]');
          if (input) {
            console.log('[VMU INJECT] DOM input found');
            const dt = new DataTransfer();
            files.forEach(f => dt.items.add(f));
            input.files = dt.files;
            input.dispatchEvent(new Event('change', { bubbles: true }));
            window.postMessage({ type: 'VK_FILES_INJECTED', ok: true, native: false }, '*');
          } else if (tries++ < 15) {
            setTimeout(tryInject, 200);
          } else {
            console.log('[VMU INJECT] no input found, no template captured — giving up');
            window.postMessage({ type: 'VK_FILES_INJECTED', ok: false, error: 'no input, no template' }, '*');
          }
        })();
        break;
      }

      case 'VK_CREATE_PLAYLIST': {
        const { title, description, trackNames, audioIds, coverBuf, reqId, ownerId } = e.data;
        // Cover as a File object, passed straight through the call chain
        // (not a shared window global) — two overlapping VK_CREATE_PLAYLIST
        // calls used to clobber each other's window.__vmuPendingCover, so
        // whichever call's cover-injection step ran second could silently
        // steal or blank out the other's cover.
        const coverFile = coverBuf
          ? new File([coverBuf], 'cover.jpg', { type: 'image/jpeg' })
          : null;
        // Queued (see __playlistDialogQueue above), not fired directly —
        // a second VK_CREATE_PLAYLIST, or any other dialog-driving message
        // below, arriving before this one finishes waits its turn instead of
        // racing it for the dialog.
        __playlistDialogQueue = __playlistDialogQueue
          .then(() => createPlaylistViaUI(title, description, trackNames || [], coverFile, audioIds || null, ownerId))
          .then(r => window.postMessage({ type: 'VK_PLAYLIST_CREATED', ok: true, reqId, ...r }, '*'))
          .catch(err => { window.postMessage({ type: 'VK_PLAYLIST_CREATED', ok: false, reqId, error: err.message }, '*'); });
        break;
      }

      case 'VK_GET_RECENT_AUDIOS': {
        window.postMessage({ type: 'VK_RECENT_AUDIOS', ids: getRecentAudioIdsFromDOM(e.data.count) }, '*');
        break;
      }

      // Adds tracks to an already-existing playlist via VK's own edit-UI —
      // see addTracksToExistingPlaylistViaUI below for why this drives the
      // real dialog instead of calling an API directly.
      case 'VK_ADD_TRACKS_TO_PLAYLIST': {
        const { ownerId, playlistId, trackNames, audioIds, reqId, recentOnly } = e.data;
        const maxPages = recentOnly === true ? Math.min(15, Math.ceil((trackNames?.length || 0) / 20) + 3) : Infinity;
        // Queued (see __playlistDialogQueue above) — this used to fire
        // directly, so it could open its own dialog in the gap between
        // createPlaylistViaUI's two phases and leave a concurrent
        // VK_CREATE_PLAYLIST's new playlist stranded with no tracks.
        __playlistDialogQueue = __playlistDialogQueue
          .then(() => addTracksToExistingPlaylistViaUI(ownerId, playlistId, trackNames || [], audioIds || null, maxPages))
          .then(selectedCount => window.postMessage({ type: 'VK_ADD_TRACKS_TO_PLAYLIST_DONE', ok: true, reqId, selectedCount }, '*'))
          .catch(err => window.postMessage({ type: 'VK_ADD_TRACKS_TO_PLAYLIST_DONE', ok: false, reqId, error: err.message }, '*'));
        break;
      }

      // Manual "find on Genius, review, then pick what to add" flow — opens
      // the picker and reports matches without touching anything (see
      // findTracksInCommunityListDryRun above for why: content.js needs to
      // show the user a review panel before any track gets ticked).
      case 'VK_FIND_TRACKS_IN_COMMUNITY': {
        const { ownerId, playlistId, trackNames, reqId } = e.data;
        // Queued too (see __playlistDialogQueue above) — reuseEditor means it
        // normally reuses the caller's own already-open dialog, but when none
        // is open it falls through to opening one itself, which is exactly
        // the window a concurrent create/add-tracks call could also be
        // racing for.
        __playlistDialogQueue = __playlistDialogQueue
          .then(async () => {
            const dialog = await openAddTracksPicker(playlistId, ownerId, { reuseEditor: true });
            return findTracksInCommunityListDryRun(dialog, trackNames || []);
          })
          .then(({ matches, unmatched }) => window.postMessage({ type: 'VK_FIND_TRACKS_IN_COMMUNITY_DONE', ok: true, reqId, matches, unmatched }, '*'))
          .catch(err => window.postMessage({ type: 'VK_FIND_TRACKS_IN_COMMUNITY_DONE', ok: false, reqId, error: err.message }, '*'));
        break;
      }

      // Second half of the manual flow: the user has reviewed the matches
      // VK_FIND_TRACKS_IN_COMMUNITY found and picked a subset — tick exactly
      // those and save.
      case 'VK_CONFIRM_ADD_TRACKS_FROM_COMMUNITY': {
        const { playlistId, audioIds, reqId } = e.data;
        // Queued (see __playlistDialogQueue above) — saves via the same
        // singleton dialog as createPlaylistViaUI/addTracksToExistingPlaylistViaUI.
        __playlistDialogQueue = __playlistDialogQueue
          .then(() => confirmAddTracksFromCommunity(playlistId, audioIds || []))
          .then(selectedCount => window.postMessage({ type: 'VK_CONFIRM_ADD_TRACKS_FROM_COMMUNITY_DONE', ok: true, reqId, selectedCount }, '*'))
          .catch(err => window.postMessage({ type: 'VK_CONFIRM_ADD_TRACKS_FROM_COMMUNITY_DONE', ok: false, reqId, error: err.message }, '*'));
        break;
      }

      case 'VK_REMOVE_FROM_PLAYLIST': {
        const { ownerId, playlistId, audioId } = e.data;
        callAlAudio('remove_from_playlist', {
          owner_id: ownerId, playlist_id: playlistId, audio_ids: audioId
        }).then(d => window.postMessage({ type: 'VK_REMOVE_PLAYLIST_DONE', audioId, ok: d?.payload?.[0] === 0 }, '*'))
          .catch(err => window.postMessage({ type: 'VK_REMOVE_PLAYLIST_DONE', audioId, ok: false, error: err.message }, '*'));
        break;
      }

      case 'VK_UPLOAD_COVER': {
        injectCoverFile(new File([e.data.buffer], 'cover.jpg', { type: 'image/jpeg' }));
        break;
      }

      case 'VKD_OPEN_PLAYLIST_EDITOR': {
        const { ownerId, playlistId, reqId, allowStandalone } = e.data;
        openPlaylistEditor(ownerId, playlistId, { allowStandalone: allowStandalone === true })
          .then(result => window.postMessage({ type: 'VKD_PLAYLIST_EDITOR_OPENED', reqId, ok: true, ...result }, '*'))
          .catch(err => window.postMessage({ type: 'VKD_PLAYLIST_EDITOR_OPENED', reqId, ok: false, error: err.message }, '*'));
        break;
      }

      case 'VMU_RETURN_TO_AUDIO_CATALOG': {
        const { ownerId, reqId } = e.data;
        if (!/^-\d+$/.test(ownerId) || !location.pathname.startsWith('/music/playlist/' + ownerId + '_') ||
          typeof window.nav?.go !== 'function') {
          window.postMessage({ type: 'VMU_RETURN_TO_AUDIO_CATALOG_DONE', reqId, ok: false }, '*');
          break;
        }
        window.nav.go('/audios' + ownerId);
        window.postMessage({ type: 'VMU_RETURN_TO_AUDIO_CATALOG_DONE', reqId, ok: true }, '*');
        break;
      }

      // Playlist order: the owner's playlists in their CURRENT order (the
      // order audio.getPlaylists returns is the manual order the catalog
      // shows — verified live), and one audio.reorderPlaylists move. Always
      // answers ok:true with a `success` flag + VK's error code, because
      // pageCall() rejects on ok:false and drops the code the caller needs to
      // tell flood control from a real refusal.
      case 'VKD_PLAYLIST_ORDER_LIST': {
        const { ownerId, reqId } = e.data;
        listOwnerPlaylists(ownerId)
          .then(items => window.postMessage({ type: 'VKD_PLAYLIST_ORDER_LIST_DONE', ok: true, success: true, reqId, items }, '*'))
          .catch(err => window.postMessage({ type: 'VKD_PLAYLIST_ORDER_LIST_DONE', ok: true, success: false, reqId, error: err.message }, '*'));
        break;
      }

      // API воркера: треки плейлиста целиком, без DOM и без токена. Блокировку
      // этот ответ ВК не сообщает, поэтому isBlocked: null.
      case 'VMU_WORKER_TRACKS': {
        const { ownerId, playlistId, accessHash, reqId } = e.data;
        alLoadSection(ownerId, playlistId, null, undefined, accessHash || '')
          .then(rows => window.postMessage({
            type: 'VMU_WORKER_TRACKS_DONE', ok: true, reqId,
            tracks: rows.map(row => ({
              artist: decodeEntities(row[4]), title: decodeEntities(row[3]),
              id: row[1] + '_' + row[0], isBlocked: null, duration: row[5] || 0,
            })),
          }, '*'))
          .catch(err => window.postMessage({ type: 'VMU_WORKER_TRACKS_DONE', ok: false, reqId, error: String(err?.message || err) }, '*'));
        break;
      }

      case 'VKD_PLAYLIST_ORDER_MOVE': {
        const { ownerId, playlistId, after, before, reqId } = e.data;
        movePlaylist(ownerId, playlistId, after, before)
          .then(r => window.postMessage({ type: 'VKD_PLAYLIST_ORDER_MOVE_DONE', ok: true, reqId, success: r.ok, code: r.code, error: r.error, response: r.ok ? r.response : undefined }, '*'));
        break;
      }

      case 'VKD_RESET_DL': {
        _dlSeen.clear();
        break;
      }

      case 'VKD_LOAD_SECTIONS': {
        const { ownerId, playlistId, accessHash } = e.data;
        loadPlaylistSections(ownerId, playlistId, accessHash);
        break;
      }

      case 'VKD_BULK_EDIT': {
        const { edits } = e.data;
        bulkEditTracks(edits)
          .then(r => window.postMessage({ type: 'VKD_BULK_EDIT_DONE', ok: true, okCount: r.ok, failCount: r.fail }, '*'))
          .catch(err => window.postMessage({ type: 'VKD_BULK_EDIT_DONE', ok: false, error: String(err?.message || err) }, '*'));
        break;
      }

      case 'VKD_BULK_DELETE': {
        const { items } = e.data;
        bulkDeleteTracks(items)
          .then(r => window.postMessage({ type: 'VKD_BULK_DELETE_DONE', ok: true, okCount: r.ok, failCount: r.fail }, '*'))
          .catch(err => window.postMessage({ type: 'VKD_BULK_DELETE_DONE', ok: false, error: String(err?.message || err) }, '*'));
        break;
      }

      case 'VKD_REORDER_PLAYLIST': {
        const { ownerId, playlistId, accessHash, title, description, noDiscover, orderedNumericIds } = e.data;
        reorderPlaylistViaApi(ownerId, playlistId, accessHash, title, description, noDiscover, orderedNumericIds)
          .then(r => window.postMessage({ type: 'VKD_REORDER_PLAYLIST_DONE', ok: true, count: r.count }, '*'))
          .catch(err => window.postMessage({ type: 'VKD_REORDER_PLAYLIST_DONE', ok: false, error: String(err?.message || err) }, '*'));
        break;
      }

      case 'VKD_GET_PLAYLIST_TRACKS': {
        const { ownerId, playlistId, accessHash } = e.data;
        fetchFullPlaylistItems(ownerId, playlistId, accessHash)
          .then(items => window.postMessage({
            type: 'VKD_GET_PLAYLIST_TRACKS_DONE', ok: true,
            tracks: items.map(it => ({ numId: it.id, artist: it.artist || '', title: it.title || '' })),
          }, '*'))
          .catch(err => window.postMessage({ type: 'VKD_GET_PLAYLIST_TRACKS_DONE', ok: false, error: String(err?.message || err) }, '*'));
        break;
      }


      // Playlist collector ("Собрать список плейлистов" → "Собрать треки"):
      // same audio.get read as VKD_GET_PLAYLIST_TRACKS above, but its own
      // message pair (echoing reqId) so a long-running collector scan can
      // never answer — or be answered by — the edit dialog's sort feature
      // that listens for that other type without any request matching.
      // Adds what the collector needs and that one doesn't carry: the audio's
      // owner (full "owner_id" pair), its duration (duplicate matching), and
      // the raw blocked signals — content.js decides what counts as blocked
      // once it has seen the whole scan (see plcFinalizeBlocked).
      case 'VKD_COLLECT_PLAYLIST_TRACKS': {
        const { ownerId, playlistId, accessHash, reqId } = e.data;
        fetchFullPlaylistItems(ownerId, playlistId, accessHash)
          .then(items => window.postMessage({
            type: 'VKD_COLLECT_PLAYLIST_TRACKS_DONE', ok: true, reqId,
            tracks: items.map(it => ({
              numId: it.id, ownerId: it.owner_id,
              artist: it.artist || '', title: it.title || '',
              duration: it.duration || 0,
              hasUrl: !!it.url, restricted: !!it.content_restricted,
            })),
          }, '*'))
          .catch(err => window.postMessage({ type: 'VKD_COLLECT_PLAYLIST_TRACKS_DONE', ok: false, reqId, error: String(err?.message || err) }, '*'));
        break;
      }

      case 'VKD_EXTRACT_DOM': {
        const tracks = extractTracksFromFiber();
        window.postMessage({ type: 'VKD_EXTRACT_DOM_DONE', ok: true, tracks }, '*');
        break;
      }

      case 'VKD_MARK_ROWS': {
        const marked = markRowTrackData();
        window.postMessage({ type: 'VKD_MARK_ROWS_DONE', ok: true, marked }, '*');
        break;
      }

      case 'VKD_PLAYLIST_TAIL_LOAD': {
        const ok = callPlaylistTailLoader();
        window.postMessage({ type: 'VKD_PLAYLIST_TAIL_LOAD_DONE', ok }, '*');
        break;
      }

      case 'VKD_HLS_DOWNLOAD': {
        const { url, trackId, returnBuffer, concurrency } = e.data;
        // bytes = segment bytes fetched so far: the single-track panel shows
        // size, speed and an estimated total from it
        const onProgress = (done, total, bytes) => {
          window.postMessage({ type: 'VKD_HLS_PROGRESS', trackId, done, total, bytes }, '*');
        };
        // abort() cuts the segment requests already in flight too, so a cancel
        // stops at once instead of after the current batch of segments
        const ac = new AbortController();
        const cancelToken = { cancelled: false, signal: ac.signal, abort: () => ac.abort() };
        __vmuSoloDlCancel.set(trackId, cancelToken);
        downloadHlsAsBlob(url, onProgress, cancelToken, concurrency).then(async result => {
          __vmuSoloDlCancel.delete(trackId);
          const msg = { type: 'VKD_HLS_DOWNLOAD_DONE', ok: true, trackId, ext: result.ext, size: result.blob?.size || 0 };
          const transfers = [];
          if (returnBuffer && result.blob) {
            const buf = await result.blob.arrayBuffer();
            msg.buffer = buf;
            transfers.push(buf);
          } else {
            msg.blobUrl = result.blobUrl;
          }
          window.postMessage(msg, '*', transfers);
        }).catch(err => {
          __vmuSoloDlCancel.delete(trackId);
          const aborted = err.message === '__SOLO_CANCELLED__' || err.name === 'AbortError';
          window.postMessage({ type: 'VKD_HLS_DOWNLOAD_DONE', ok: false, trackId, aborted, error: err.message }, '*');
        });
        break;
      }

      case 'VKD_FETCH_BLOB': {
        const { url, trackId, returnBuffer } = e.data;
        const wantProgress = !!e.data.progress;
        const ac = new AbortController();
        __vmuSoloDlCancel.set(trackId, { cancelled: false, abort: () => ac.abort() });
        origFetch(url, { headers: { Referer: 'https://vk.com/' }, signal: ac.signal })
          .then(async resp => {
            if (!resp.ok) throw new Error('fetch failed: ' + resp.status);
            if (!wantProgress || !resp.body) return resp.blob();
            // Read the body in chunks to report loaded/total (single-track
            // panel); the blob comes out the same as resp.blob() would give.
            const total = Number(resp.headers.get('content-length')) || 0;
            const reader = resp.body.getReader();
            const parts = [];
            let loaded = 0, lastPost = 0;
            for (;;) {
              const { done, value } = await reader.read();
              if (done) break;
              parts.push(value);
              loaded += value.byteLength;
              const now = performance.now();
              if (now - lastPost > 150) {
                lastPost = now;
                window.postMessage({ type: 'VKD_FETCH_PROGRESS', trackId, loaded, total }, '*');
              }
            }
            window.postMessage({ type: 'VKD_FETCH_PROGRESS', trackId, loaded, total }, '*');
            return new Blob(parts, { type: resp.headers.get('content-type') || '' });
          })
          .then(async blob => {
            __vmuSoloDlCancel.delete(trackId);
            const msg = { type: 'VKD_FETCH_BLOB_DONE', ok: true, trackId, size: blob.size };
            const transfers = [];
            if (returnBuffer) {
              const buf = await blob.arrayBuffer();
              msg.buffer = buf;
              transfers.push(buf);
            } else {
              msg.blobUrl = URL.createObjectURL(blob);
            }
            window.postMessage(msg, '*', transfers);
          })
          .catch(err => {
            __vmuSoloDlCancel.delete(trackId);
            const aborted = err.name === 'AbortError';
            window.postMessage({ type: 'VKD_FETCH_BLOB_DONE', ok: false, trackId, aborted, error: err.message }, '*');
          });
        break;
      }

      case 'VKD_CANCEL_SOLO_DL': {
        const { trackId } = e.data;
        const tok = __vmuSoloDlCancel.get(trackId);
        if (tok) {
          tok.cancelled = true;
          if (typeof tok.abort === 'function') { try { tok.abort(); } catch {} }
        }
        break;
      }

      case 'VKD_RELOAD_AUDIO': {
        const { ids } = e.data;
        reloadAudioUrls(ids).then(resolved => {
          window.postMessage({ type: 'VKD_RELOAD_AUDIO_DONE', ok: true, resolved }, '*');
        }).catch(err => {
          window.postMessage({ type: 'VKD_RELOAD_AUDIO_DONE', ok: false, error: err.message, resolved: {} }, '*');
        });
        break;
      }

      case 'VKD_SCROLL_LOAD': {
        // Fallback scroll (legacy path)
        const sc = document.querySelector('.audio_page, .AudioPageDynamic, [class*="AudioList"]')
          || document.scrollingElement || document.body;
        sc.scrollTop = sc.scrollHeight;
        if (document.scrollingElement) document.scrollingElement.scrollTop = document.scrollingElement.scrollHeight;
        break;
      }
    }
  });

  // ─── HLS download: fetch m3u8 → download .ts segments → decrypt AES-128 → concat → blob URL ──

  function resolveUrl(uri, baseUrl) {
    if (uri.startsWith('http')) return uri;
    try { return new URL(uri, baseUrl).href; } catch {}
    return baseUrl + uri;
  }

  function parseM3u8(text, baseUrl) {
    const segments = [];
    let currentKey = null;
    let mediaSequence = 0;
    const lines = text.split('\n');
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
        mediaSequence = parseInt(line.split(':')[1], 10) || 0;
      }
      if (line.startsWith('#EXT-X-KEY:')) {
        const methodMatch = line.match(/METHOD=([^,]+)/);
        const uriMatch = line.match(/URI="([^"]+)"/);
        const ivMatch = line.match(/IV=0x([0-9a-fA-F]+)/);
        const method = methodMatch?.[1] || 'NONE';
        if (method === 'AES-128' && uriMatch) {
          currentKey = { method, uri: resolveUrl(uriMatch[1], baseUrl), iv: ivMatch?.[1] || null };
        } else {
          currentKey = null;
        }
      }
      if (line && !line.startsWith('#')) {
        segments.push({ url: resolveUrl(line, baseUrl), key: currentKey, seqNum: mediaSequence + segments.length });
      }
    }
    return segments;
  }

  // Per-trackId cancel registry. content.js sends VKD_CANCEL_SOLO_DL with a
  // trackId; the handler sets the token's cancelled flag (and aborts any
  // outstanding fetch). The HLS loop polls the token between segments.
  const __vmuSoloDlCancel = new Map();
  const __VMU_SOLO_CANCELLED__ = '__SOLO_CANCELLED__';

  async function downloadHlsAsBlob(m3u8Url, onProgress, cancelToken, concurrency) {
    // Fix doubled /index.m3u8 (content.js may append it when URL already has .m3u8?query)
    m3u8Url = m3u8Url.replace(/(\.m3u8[^/]*?)\/index\.m3u8$/, '$1');
    const hlsFetch = (url) => origFetch(url, { headers: { Referer: 'https://vk.com/' }, signal: cancelToken?.signal });

    const m3u8Resp = await hlsFetch(m3u8Url);
    if (!m3u8Resp.ok) throw new Error('m3u8 fetch failed: ' + m3u8Resp.status);
    let m3u8Text = await m3u8Resp.text();
    let baseUrl = m3u8Url.substring(0, m3u8Url.lastIndexOf('/') + 1);

    // Handle master playlist: pick highest bandwidth stream
    if (m3u8Text.includes('#EXT-X-STREAM-INF')) {
      const lines = m3u8Text.split('\n');
      let bestBw = -1, bestUri = null;
      for (let i = 0; i < lines.length; i++) {
        const m = lines[i].match(/#EXT-X-STREAM-INF.*?BANDWIDTH=(\d+)/);
        if (m) {
          const bw = parseInt(m[1], 10);
          const uri = (lines[i + 1] || '').trim();
          if (uri && !uri.startsWith('#') && bw > bestBw) { bestBw = bw; bestUri = uri; }
        }
      }
      if (!bestUri) throw new Error('no streams in master m3u8');
      const mediaUrl = resolveUrl(bestUri, baseUrl);
      console.log('[vmu] HLS master playlist, selected stream:', bestBw, 'bps');
      const mediaResp = await hlsFetch(mediaUrl);
      if (!mediaResp.ok) throw new Error('media m3u8 fetch failed: ' + mediaResp.status);
      m3u8Text = await mediaResp.text();
      baseUrl = mediaUrl.substring(0, mediaUrl.lastIndexOf('/') + 1);
    }

    console.log('[vmu] m3u8 content:\n', m3u8Text.substring(0, 500));
    const segments = parseM3u8(m3u8Text, baseUrl);
    if (segments.length === 0) throw new Error('no segments in m3u8');

    const encrypted = segments.some(s => s.key);
    console.log('[vmu] HLS:', segments.length, 'segments,', encrypted ? 'AES-128 encrypted' : 'no encryption');
    if (encrypted) console.log('[vmu] key URI:', segments[0].key?.uri?.substring(0, 120));

    // Cache decryption keys (usually one key per playlist)
    const keyCache = {};
    let decryptionAvailable = true;

    async function getKey(uri) {
      if (keyCache[uri]) return keyCache[uri];
      try {
        const resp = await hlsFetch(uri);
        if (!resp.ok) { console.warn('[vmu] key fetch HTTP', resp.status); return null; }
        const rawKey = await resp.arrayBuffer();
        if (rawKey.byteLength !== 16 && rawKey.byteLength !== 32) {
          console.warn('[vmu] bad key size:', rawKey.byteLength);
          return null;
        }
        const cryptoKey = await crypto.subtle.importKey('raw', rawKey, { name: 'AES-CBC' }, false, ['decrypt']);
        keyCache[uri] = cryptoKey;
        return cryptoKey;
      } catch (e) {
        console.warn('[vmu] getKey error:', e.message);
        return null;
      }
    }

    function hexToIv(hex) {
      const bytes = new Uint8Array(16);
      const h = hex.padStart(32, '0');
      for (let i = 0; i < 32; i += 2) bytes[i / 2] = parseInt(h.substr(i, 2), 16);
      return bytes;
    }

    function seqNumToIv(n) {
      const iv = new Uint8Array(16);
      iv[15] = n & 0xff; iv[14] = (n >> 8) & 0xff;
      iv[13] = (n >> 16) & 0xff; iv[12] = (n >> 24) & 0xff;
      return iv;
    }

    // Resolve the decryption key once, up front, instead of on segment 0 —
    // segments now download out of order (see below), so "did segment 0
    // fail to get a key" is no longer a meaningful signal to gate the rest.
    if (encrypted) {
      const firstKeyUri = segments.find(s => s.key)?.key?.uri;
      if (firstKeyUri && !(await getKey(firstKeyUri))) {
        console.warn('[vmu] key not available, downloading without decryption');
        decryptionAvailable = false;
      }
    }

    // Download (and decrypt) segments through a small pool of concurrent
    // workers instead of one at a time — this used to be the slowest part
    // of an HLS track download by far. Order-independent: AES-CBC here is
    // per-segment (IV is either explicit or derived from the segment's own
    // sequence number, never chained to the previous segment's plaintext/
    // ciphertext), so segments can finish in any order and are written into
    // `chunks` by index, then concatenated in original playlist order below.
    const chunks = new Array(segments.length);
    let doneCount = 0;
    let bytesDone = 0;
    let nextSeg = 0;
    // Capped higher than the general download-threads dial (max 10): each
    // segment is small (a few seconds of audio) and the wait is dominated by
    // round-trip latency rather than bandwidth, so more concurrent in-flight
    // requests keeps paying off past 10 without the same memory/bandwidth
    // cost N full parallel tracks would have.
    const segConcurrency = Math.max(1, Math.min(16, Math.round(Number(concurrency)) || 4));
    async function segmentWorker() {
      while (true) {
        if (cancelToken?.cancelled) throw new Error(__VMU_SOLO_CANCELLED__);
        const i = nextSeg++;
        if (i >= segments.length) return;
        const seg = segments[i];
        const resp = await hlsFetch(seg.url);
        if (!resp.ok) throw new Error(`segment ${i} failed: ${resp.status}`);
        let data = await resp.arrayBuffer();
        bytesDone += data.byteLength;

        if (seg.key && decryptionAvailable) {
          const cryptoKey = await getKey(seg.key.uri);
          if (cryptoKey) {
            const standardIv = seg.key.iv ? hexToIv(seg.key.iv) : seqNumToIv(seg.seqNum);
            try {
              data = await crypto.subtle.decrypt({ name: 'AES-CBC', iv: standardIv }, cryptoKey, data);
            } catch {
              try {
                const vkIv = new Uint8Array(data.slice(0, 16));
                data = await crypto.subtle.decrypt({ name: 'AES-CBC', iv: vkIv }, cryptoKey, data.slice(16));
              } catch (e2) {
                console.warn('[vmu] decrypt failed seg', i, e2.message);
              }
            }
          }
        }

        chunks[i] = data;
        doneCount++;
        if (typeof onProgress === 'function') {
          try { onProgress(doneCount, segments.length, bytesDone); } catch {}
        }
        // Lighter courtesy pause than the old sequential loop's — the
        // concurrency cap above is now doing most of the throttling, this
        // just avoids a dead-flat-out hammering of VK's CDN.
        if (doneCount % 10 === 0) await pause(30);
      }
    }
    await Promise.all(Array.from({ length: Math.min(segConcurrency, segments.length) }, segmentWorker));

    // Concatenate all segments
    const totalSize = chunks.reduce((s, c) => s + c.byteLength, 0);
    const combined = new Uint8Array(totalSize);
    let offset = 0;
    for (const chunk of chunks) {
      combined.set(new Uint8Array(chunk), offset);
      offset += chunk.byteLength;
    }
    console.log('[vmu] HLS raw TS size:', (totalSize / 1024 / 1024).toFixed(1), 'MB');

    // Check if data is already raw audio (not TS container)
    if (combined[0] !== 0x47) {
      if (combined[0] === 0xFF && (combined[1] & 0xE0) === 0xE0) {
        const blob = new Blob([combined], { type: 'audio/mpeg' });
        return { blobUrl: URL.createObjectURL(blob), ext: 'mp3', blob };
      }
      if (combined[0] === 0xFF && (combined[1] & 0xF0) === 0xF0) {
        const blob = new Blob([combined], { type: 'audio/aac' });
        return { blobUrl: URL.createObjectURL(blob), ext: 'aac', blob };
      }
    }

    // Extract raw audio frames from MPEG-TS container
    const audioResult = extractAacFromTs(combined);
    if (audioResult) {
      const { data: audio, codec } = audioResult;
      const ext = codec === 'mp3' ? 'mp3' : 'aac';
      const mime = codec === 'mp3' ? 'audio/mpeg' : 'audio/aac';
      console.log('[vmu] extracted', ext + ':', (audio.byteLength / 1024 / 1024).toFixed(1), 'MB');
      const blob = new Blob([audio], { type: mime });
      return { blobUrl: URL.createObjectURL(blob), ext, blob };
    }
    // Fallback: return raw TS
    console.warn('[vmu] audio extraction failed, returning raw TS');
    const blob = new Blob([combined], { type: 'video/mp2t' });
    return { blobUrl: URL.createObjectURL(blob), ext: 'ts', blob };
  }

  // Extract audio frames from MPEG-TS data. Returns { data: Uint8Array, codec: 'mp3'|'aac' } or null
  function extractAacFromTs(tsData) {
    const bytes = tsData instanceof Uint8Array ? tsData : new Uint8Array(tsData);
    if (bytes.length < 188) return null;

    // Step 1: find audio PID from PAT → PMT
    let audioPid = -1;
    const TS = 188;
    const findSync = (start) => {
      for (let i = start; i < bytes.length - TS; i++) {
        if (bytes[i] === 0x47 && bytes[i + TS] === 0x47) return i;
      }
      return -1;
    };

    let syncOff = findSync(0);
    if (syncOff < 0) return null;

    // Parse PAT to get PMT PID
    let pmtPid = -1;
    for (let pos = syncOff; pos + TS <= bytes.length; pos += TS) {
      if (bytes[pos] !== 0x47) { syncOff = findSync(pos); if (syncOff < 0) break; pos = syncOff; }
      const pid = ((bytes[pos + 1] & 0x1F) << 8) | bytes[pos + 2];
      if (pid !== 0) continue; // PAT is PID 0
      const pusi = !!(bytes[pos + 1] & 0x40);
      const afc = (bytes[pos + 3] >> 4) & 0x03;
      let payOff = pos + 4;
      if (afc === 3) payOff += 1 + bytes[pos + 4];
      if (pusi) payOff += 1 + bytes[payOff]; // pointer field
      // PAT: skip 8 bytes header, then 4-byte entries
      payOff += 8;
      if (payOff + 4 <= pos + TS) {
        pmtPid = ((bytes[payOff + 2] & 0x1F) << 8) | bytes[payOff + 3];
      }
      break;
    }
    if (pmtPid < 0) return null;

    // Parse PMT to find audio PID (stream_type 0x0F=AAC, 0x11=AAC-LATM, 0x03/0x04=MP3)
    let audioStreamType = 0;
    for (let pos = syncOff; pos + TS <= bytes.length; pos += TS) {
      if (bytes[pos] !== 0x47) continue;
      const pid = ((bytes[pos + 1] & 0x1F) << 8) | bytes[pos + 2];
      if (pid !== pmtPid) continue;
      const pusi = !!(bytes[pos + 1] & 0x40);
      const afc = (bytes[pos + 3] >> 4) & 0x03;
      let payOff = pos + 4;
      if (afc === 3) payOff += 1 + bytes[pos + 4];
      if (pusi) payOff += 1 + bytes[payOff];
      // PMT header
      const secLen = ((bytes[payOff + 1] & 0x0F) << 8) | bytes[payOff + 2];
      const progInfoLen = ((bytes[payOff + 10] & 0x0F) << 8) | bytes[payOff + 11];
      let p = payOff + 12 + progInfoLen;
      const secEnd = payOff + 3 + secLen - 4; // minus CRC
      while (p + 5 <= secEnd && p < pos + TS) {
        const sType = bytes[p];
        const sPid = ((bytes[p + 1] & 0x1F) << 8) | bytes[p + 2];
        const esLen = ((bytes[p + 3] & 0x0F) << 8) | bytes[p + 4];
        if (sType === 0x0F || sType === 0x11 || sType === 0x03 || sType === 0x04) {
          audioPid = sPid;
          audioStreamType = sType;
          console.log('[vmu] TS audio PID:', audioPid, 'type:', sType === 0x0F ? 'AAC' : sType === 0x03 ? 'MP3' : '0x' + sType.toString(16));
          break;
        }
        p += 5 + esLen;
      }
      break;
    }
    if (audioPid < 0) return null;

    // Step 2: collect PES payloads from audio PID
    const pesChunks = [];
    for (let pos = syncOff; pos + TS <= bytes.length; pos += TS) {
      if (bytes[pos] !== 0x47) continue;
      const pid = ((bytes[pos + 1] & 0x1F) << 8) | bytes[pos + 2];
      if (pid !== audioPid) continue;
      const pusi = !!(bytes[pos + 1] & 0x40);
      const afc = (bytes[pos + 3] >> 4) & 0x03;
      let payOff = pos + 4;
      if (afc === 3) payOff += 1 + bytes[pos + 4];
      if (afc === 2) continue; // no payload
      if (pusi) {
        // PES header: skip start code (3) + stream_id (1) + PES_length (2) + flags (3) + header_data_length
        const pesHdrLen = bytes[payOff + 8];
        payOff += 9 + pesHdrLen;
      }
      if (payOff < pos + TS) {
        pesChunks.push(bytes.subarray(payOff, pos + TS));
      }
    }

    if (pesChunks.length === 0) return null;
    const audioTotal = pesChunks.reduce((s, c) => s + c.length, 0);
    const audioData = new Uint8Array(audioTotal);
    let off = 0;
    for (const c of pesChunks) { audioData.set(c, off); off += c.length; }
    const codec = (audioStreamType === 0x03 || audioStreamType === 0x04) ? 'mp3' : 'aac';
    return { data: audioData, codec };
  }

  // Walk up the React fiber tree from a DOM element looking for a node whose
  // props expose `track.entity`. New VK wraps each row in 7+ levels of HOCs,
  // so the entity does not live on the row element itself.
  function findTrackEntityFromFiber(el, maxDepth) {
    const fiberKey = Object.keys(el).find(k => k.startsWith('__reactFiber$') || k.startsWith('__reactInternalInstance$'));
    if (!fiberKey) return null;
    let cur = el[fiberKey];
    const limit = maxDepth || 20;
    for (let i = 0; i < limit && cur; i++) {
      const props = cur.memoizedProps || cur.pendingProps;
      const entity = props?.track?.entity || props?.audio?.entity || props?.entity;
      if (entity && entity.data?.identity) return entity;
      cur = cur.return;
    }
    return null;
  }

  // entity.url is no longer a getter on VK's track-entity class (verified live,
  // 2026-07-31: Object.getOwnPropertyNames walk shows no `url` key at all) — the
  // playable CDN URL now lives under apiAudio.url, with streamSources[0].url as
  // a second source. Without this, every track looked url-less and fell through
  // to the al_audio.php?act=reload_audio fallback, which then 400s with
  // "bad_hash" for rows stamped via the new-VK path (no per-track hash to send).
  function getEntityUrl(entity) {
    return entity?.apiAudio?.url
      || entity?.data?.apiAudio?.url
      || entity?.streamSources?.[0]?.url
      || entity?.data?.streamSources?.[0]?.url
      || entity?.url
      || null;
  }

  // ─── Playlist tail loader ─────────────────────────────────────────────────
  // The new playlist modal is hosted inside VK's OLD popup layer
  // (#box_layer_wrap), and VK's own IntersectionObserver tail-sentinel never
  // fires there — scrolling loads nothing past the first ~25 rows (verified
  // live: zero audio API calls on scroll-to-bottom). The fetch callback is
  // still present in the React props of the tracks container, so we call it
  // directly. Props are replaced on every render — re-resolve on each call,
  // never cache the function.
  function callPlaylistTailLoader() {
    const el = document.querySelector('[data-testid="MusicPlaylistTracks_Items"], [data-testid="audiolistitems-list"]');
    if (!el) return false;
    const fiberKey = Object.keys(el).find(k => k.startsWith('__reactFiber$') || k.startsWith('__reactInternalInstance$'));
    if (!fiberKey) return false;
    let cur = el[fiberKey];
    for (let i = 0; i < 15 && cur; i++) {
      const props = cur.memoizedProps || cur.pendingProps;
      if (props && typeof props.onFetchRestByTracksTailIntersection === 'function') {
        if (props.isTailFetchingAvailable === false || props.hasFetching) return true; // exists, but busy or exhausted
        try { props.onFetchRestByTracksTailIntersection(); } catch {}
        return true;
      }
      cur = cur.return;
    }
    return false;
  }

  // Fix manual scrolling of the playlist popup: scroll events don't bubble,
  // but a capture-phase window listener still sees the old popup layer
  // scrolling. When the list tail is near the viewport bottom, invoke VK's
  // loader ourselves (throttled).
  let __vmuTailScrollLast = 0;
  window.addEventListener('scroll', () => {
    const now = Date.now();
    if (now - __vmuTailScrollLast < 400) return;
    __vmuTailScrollLast = now;
    const items = document.querySelector('[data-testid="MusicPlaylistTracks_Items"]');
    if (!items) return;
    const r = items.getBoundingClientRect();
    if (r.height === 0) return;
    if (r.bottom < window.innerHeight + 800) callPlaylistTailLoader();
  }, true);

  // ─── Stamp data-vmu-track on audio rows so the content script (isolated world,
  // no access to React fiber expandos) can read track data from the DOM ──
  // The selector explicitly skips rows that already have data-vmu-id. This
  // avoids the expensive findTrackEntityFromFiber walk (up to 20 fiber
  // hops per row) for rows we've already processed. VK's popup playlist
  // lazy-loads by APPENDING new DOM nodes rather than recycling existing
  // ones (verified live — row count grows monotonically as you scroll), so
  // trusting an existing stamp is safe for the dupe-scan use case. Without
  // this filter the per-iter cost is O(all DOM rows); with it the cost is
  // O(newly-added rows) — flat instead of quadratic over the whole scan.
  function markRowTrackData() {
    let marked = 0;
    const rows = document.querySelectorAll('[data-testid$="MusicTrackRow"]:not([data-vmu-id]), [class*="vkitAudioRow__root"]:not([data-vmu-id]), .AudioRow:not([data-vmu-id]), [data-sortable-id]:not([data-vmu-id])');
    for (const row of rows) {
      try {
        const entity = findTrackEntityFromFiber(row);
        if (!entity) continue;
        const identity = entity.data?.identity;
        const ownerId = identity?.ownerId;
        const audioId = identity?.id;
        if (!ownerId || !audioId) continue;
        // entity.authors.main is empty for unmapped VK artists — fall back to
        // entity.data.authors.raw which holds the visible artist text.
        const artist = entity.authors?.main?.[0]?.name
          || entity.data?.authors?.main?.[0]?.name
          || entity.data?.authors?.raw
          || entity.subtitle
          || entity.data?.subtitle
          || '';
        const expectedId = `${ownerId}_${audioId}`;
        row.dataset.vmuId = expectedId;
        row.dataset.vmuTrack = JSON.stringify({
          id: expectedId,
          title: entity.title || entity.data?.title || '',
          artist,
          url: getEntityUrl(entity),
          isBlocked: !!(entity.data?.isBlocked) || entity.data?.url === null,
          accessKey: identity?.accessKey || null,
          duration: entity.duration || 0,
          addedAt: entity.apiAudio?.date || entity.data?.apiAudio?.date || null,
        });
        marked++;
      } catch {}
    }
    return marked;
  }

  // ─── Extract tracks from popup DOM via React fiber (runs in page context) ──
  function extractTracksFromFiber() {
    const tracks = [];
    const seen = new Set();

    const modal = [...document.querySelectorAll('[class*="vkitInternalModalBox"]')]
      .find(m => m.checkVisibility() && m.querySelector('[data-vmu-playlist-actions], [data-testid="MusicPlaylistModal_Header"], a[href^="/music/playlist/"]'));
    const pageTracks = location.pathname.startsWith('/music/playlist/')
      ? document.querySelector('#spa_layout_content [data-audio-id]')?.closest('section') : null;
    const container = modal || pageTracks || document;
    const rows = container.querySelectorAll('[data-testid$="MusicTrackRow"], [class*="vkitAudioRow__root"], .AudioRow, [data-full-id]');

    for (const row of rows) {
      try {
        const entity = findTrackEntityFromFiber(row);
        if (entity) {
          const identity = entity.data?.identity;
          const ownerId = identity?.ownerId;
          const audioId = identity?.id;
          const trackId = (ownerId && audioId) ? `${ownerId}_${audioId}` : `dom_${tracks.length}`;
          if (seen.has(trackId)) continue;
          seen.add(trackId);

          const artistName = entity.authors?.main?.[0]?.name
            || entity.data?.authors?.main?.[0]?.name
            || entity.data?.authors?.raw
            || entity.subtitle
            || entity.data?.subtitle
            || '';
          tracks.push({
            id: trackId,
            title: entity.title || entity.data?.title || '',
            artist: artistName,
            url: getEntityUrl(entity),
            duration: entity.duration || 0,
          });
          continue;
        }

        // Fallback: data-full-id (old VK)
        const fullId = row.dataset?.fullId;
        if (!fullId || seen.has(fullId)) continue;
        seen.add(fullId);
        const titleEl = row.querySelector('[class*="title_inner"], .ai_title');
        const artistEl = row.querySelector('[class*="performers"], .ai_artist');
        tracks.push({
          id: fullId,
          title: (titleEl?.textContent || '').trim(),
          artist: (artistEl?.textContent || '').trim(),
          url: null,
          duration: 0,
        });
      } catch {}
    }
    return tracks;
  }

  // ─── Resolve direct audio URLs via al_audio.php?act=reload_audio ──────────
  async function reloadAudioUrls(ids) {
    // No page-level hash: reload_audio authorizes via per-track hashes inside ids
    // (owner_audio_actionHash_urlHash) — sending a page hash yields "bad_hash"
    const resolved = {};
    // Batch in groups of 10
    for (let i = 0; i < ids.length; i += 10) {
      const batch = ids.slice(i, i + 10);
      try {
        const body = new URLSearchParams({
          act: 'reload_audio',
          al: '1',
          ids: batch.join(','),
        });
        const res = await origFetch('/al_audio.php', {
          method: 'POST',
          body,
          headers: { 'X-Requested-With': 'XMLHttpRequest' },
        });
        const text = await res.text();
        console.log('[vmu] reload_audio response:', text.substring(0, 150));

        // Parse response — VK returns track arrays
        const stripped = text.replace(/^<!--[\s\S]*?-->/, '').trim();
        let data;
        try { data = JSON.parse(stripped); } catch { data = JSON.parse(text); }

        // Walk through response to find track arrays and extract URLs
        const walkReload = (obj, depth) => {
          if (!obj || depth > 8) return;
          if (Array.isArray(obj)) {
            if (obj.length >= 5 && typeof obj[0] === 'number' && typeof obj[1] === 'number') {
              const trackId = `${obj[1]}_${obj[0]}`;
              const rawUrl = obj[2];
              if (typeof rawUrl === 'string' && rawUrl) {
                // Deobfuscate VK's audio_api_unavailable stub URLs into real CDN URLs.
                // Reload_audio returns a placeholder mp3 that decodes (via window.vk.id +
                // op chain in the URL fragment) into the actual /a2/...m3u8 stream.
                const realUrl = vkAudioDecode(rawUrl);
                const put = (u) => {
                  if (!u || !u.startsWith('http')) return;
                  if (u.includes('audio_api_unavailable')) return; // never store stubs
                  const isHls = u.includes('/a2/') || u.includes('.m3u8');
                  const cur = resolved[trackId];
                  const curIsHls = cur && (cur.includes('/a2/') || cur.includes('.m3u8'));
                  if (!cur || (curIsHls && !isHls)) resolved[trackId] = u;
                };
                put(realUrl);
              }
            } else {
              for (const v of obj) walkReload(v, depth + 1);
            }
          } else if (typeof obj === 'object') {
            for (const v of Object.values(obj)) walkReload(v, depth + 1);
          }
        };
        walkReload(data, 0);
      } catch (e) {
        console.warn('[vmu] reload_audio batch error:', e.message);
      }
      if (i + 10 < ids.length) await pause(300);
    }
    console.log('[vmu] reload_audio resolved:', Object.keys(resolved).length, 'of', ids.length);
    return resolved;
  }

  // ─── Fast path: audio.get through VK's own web API client ──────────────────
  // al_audio.php act=load_section is dead (ERR_105 / 0 items on all observed
  // playlists in 2026), but VK's SPA exposes its API client on the React
  // fiber of any mounted playlist component. audio.get returns full track
  // objects (artist/title/url/duration) in chunks of 250, parallelized —
  // ~3.5s for a 1000-track playlist vs ~40s of UI tail-loading.
  let _vmuApiClient = null;
  function resolveApiClient() {
    if (_vmuApiClient) return _vmuApiClient;
    const anchors = document.querySelectorAll(
      '[data-testid="MusicPlaylistTracks_Items"], [data-testid="audiolistitems-list"], [data-testid$="MusicTrackRow"]');
    for (const el of anchors) {
      const fk = Object.keys(el).find(k => k.startsWith('__reactFiber$') || k.startsWith('__reactInternalInstance$'));
      if (!fk) continue;
      let cur = el[fk];
      for (let i = 0; i < 25 && cur; i++) {
        const p = cur.memoizedProps || cur.pendingProps;
        const client = p?.playlist?.audioApi?.apiClient || p?.audioApi?.apiClient;
        if (client && typeof client.request === 'function') { _vmuApiClient = client; return client; }
        cur = cur.return;
      }
    }
    return null;
  }

  // Reorder used to wait on resolveApiClient() here (polling, then closing
  // the edit dialog to reveal the *view* popup underneath when polling came
  // up empty — that's the only place the client is reachable, per the
  // comment on resolveApiClient above). Closing only helps when the edit
  // dialog was reached via that view popup's own pencil icon, so the view
  // popup is still mounted (hidden) beneath it; when the dialog was opened
  // straight from a playlist card instead (no view popup ever mounted),
  // there is nothing to reveal and nothing to click to reopen it — verified
  // live: the dialog closes, stays closed, and the reorder fails with
  // "no_api_client" regardless. vkApiFetch below sidesteps needing that
  // popup, or any React internals, at all.
  function vkAuthParams() {
    const tokenKey = Object.keys(localStorage).find(k => /:web_token:login:auth$/.test(k));
    if (!tokenKey) return null;
    let access_token;
    try { ({ access_token } = JSON.parse(localStorage.getItem(tokenKey) || '{}')); } catch {}
    if (!access_token) return null;
    return { clientId: tokenKey.split(':')[0], access_token };
  }

  async function vkApiFetch(method, params, signal) {
    const auth = vkAuthParams();
    if (!auth) throw new Error('no_access_token');
    const res = await fetch(`https://web.api.vk.ru/method/${method}?v=5.285&client_id=${auth.clientId}`, {
      method: 'POST',
      signal,
      // Cookies, like VK's own client sends: without them the same token is
      // refused behind a VPN ("given to another ip address").
      credentials: 'include',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ ...params, access_token: auth.access_token }).toString(),
    });
    const json = await res.json();
    if (json.error) throw new Error(json.error.error_msg || (method + ' failed'));
    return json.response;
  }

  // ─── Playlist order (audio.reorderPlaylists) ──────────────────────────────
  // VK removed the drag-to-reorder UI for playlists from the desktop site but
  // the server method and VK's own web API client are still there. Found in
  // VK's bundle (2026-10): reorderRequest({itemId, ownerId, after, before})
  // -> api.reorderPlaylists({after, before, playlist_id: itemId, owner_id}),
  // where `after` / `before` are the ids of the playlists that will sit
  // directly before / after the moved one (either may be undefined). Same
  // web token + endpoint as vkApiFetch; this variant keeps VK's error code.
  async function vkApiRaw(method, params) {
    // Code 5 = the cached web token has expired (a tab left idle does this;
    // seen live). VK's own client refreshes the stored token in the
    // background, so one re-read after a short wait usually fixes it.
    for (let attempt = 0; ; attempt++) {
      const auth = vkAuthParams();
      if (!auth) return { ok: false, code: 0, error: 'no_access_token' };
      try {
        const res = await fetch(`https://web.api.vk.ru/method/${method}?v=5.285&client_id=${auth.clientId}`, {
          method: 'POST',
          credentials: 'include',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ ...params, access_token: auth.access_token }).toString(),
        });
        const json = await res.json();
        if (json.error) {
          if (json.error.error_code === 5 && attempt === 0) { await pause(1500); continue; }
          return { ok: false, code: json.error.error_code, error: json.error.error_msg || (method + ' failed') };
        }
        return { ok: true, response: json.response };
      } catch (err) {
        return { ok: false, code: -1, error: String(err?.message || err) };
      }
    }
  }

  // All of an owner's playlists in their current manual order, 200 per call.
  async function listOwnerPlaylists(ownerId) {
    const items = [];
    let total = Infinity;
    for (let offset = 0; offset < total; offset += 200) {
      const r = await vkApiRaw('audio.getPlaylists', { owner_id: ownerId, count: 200, offset });
      if (!r.ok) throw new Error(r.error);
      const page = r.response?.items || [];
      total = r.response?.count ?? page.length;
      for (const p of page) {
        const ph = p.photo || {};
        items.push({
          id: p.id,
          ownerId: p.owner_id,
          title: p.title || '',
          count: p.count || 0,
          cover: ph.photo_135 || ph.photo_68 || ph.photo_270 || ph.photo_300 || ph.photo_34 || null,
          isFollowing: !!p.is_following,
        });
      }
      if (!page.length) break;
    }
    return items;
  }

  // One move. Both neighbours are sent whenever they exist — exactly the
  // payload shape VK's own client builds ({after: afterItem?.id, before:
  // beforeItem?.id}); an earlier version sent only one of them and the server
  // left the order untouched. The raw answer is logged: this is an
  // undocumented method, and "accepted but nothing changed" has to be
  // diagnosable.
  async function movePlaylist(ownerId, playlistId, after, before) {
    const params = { owner_id: ownerId, playlist_id: playlistId };
    if (after != null) params.after = after;
    if (before != null) params.before = before;
    const r = await vkApiRaw('audio.reorderPlaylists', params);
    console.info('[vmu] audio.reorderPlaylists', JSON.stringify(params), '->', JSON.stringify(r.ok ? { response: r.response } : { code: r.code, error: r.error }));
    return r;
  }

  function getEditPlaylistBox() {
    const boxes = [...document.querySelectorAll('.popup_box_container')]
      .filter(box => box.querySelector('.audio_pl_edit_box')?.checkVisibility({ visibilityProperty: true, opacityProperty: true }));
    return boxes[boxes.length - 1] || null;
  }

  async function waitForPlaylistEditor(mode) {
    const deadline = Date.now() + 8000;
    do {
      const box = getEditPlaylistBox();
      const editor = box?.querySelector('.audio_pl_edit_box');
      const name = editor?.querySelector('#ape_pl_name, input.ape_pl_input');
      const isDraft = /^Создание нового плейлиста$/i.test(box?.querySelector('.box_title')?.textContent.trim() || '');
      if (name?.checkVisibility() && (mode === 'create' ? isDraft : name.value.trim() && !isDraft)) return editor;
      await pause(100);
    } while (Date.now() < deadline);
    throw new Error('dialog_not_opened');
  }

  function findPlaylistSaveButton(editor) {
    const box = editor.closest('.popup_box_container') || editor;
    const controls = box.querySelector('.box_controls_buttons') || box;
    return [...controls.querySelectorAll('button, [role="button"], input[type="submit"]')].find(button =>
      button.checkVisibility() && /^(?:Сохранить|Создать)(?: плейлист)?$/i.test(
        (button.getAttribute('aria-label') || button.value || button.textContent).trim()
      )
    );
  }

  async function savePlaylistEditor(editor) {
    const deadline = Date.now() + 5000;
    do {
      if (!editor.isConnected || getEditPlaylistBox() !== editor.closest('.popup_box_container')) {
        throw new Error('playlist_editor_changed');
      }
      const button = findPlaylistSaveButton(editor);
      if (button && !button.disabled && button.getAttribute('aria-disabled') !== 'true') {
        button.click();
        while (editor.isConnected && editor.checkVisibility()) {
          if (Date.now() >= deadline + 8000) throw new Error('save_playlist_timeout');
          await pause(100);
        }
        return;
      }
      await pause(100);
    } while (Date.now() < deadline);
    throw new Error('save_btn_not_found');
  }

  async function loadPlaylistViaAudioGet(ownerId, playlistId, accessHash) {
    const client = resolveApiClient();
    if (!client) return false;
    const CHUNK = 250;
    const POOL = 4;
    const base = { owner_id: ownerId, playlist_id: playlistId, count: CHUNK, offset: 0 };
    if (accessHash) base.access_key = accessHash;
    let first;
    try { first = await client.request('audio.get', base); }
    catch (e) { console.warn('[vmu] audio.get failed:', e); return false; }
    if (!first || !Array.isArray(first.items) || !first.items.length) return false;
    first.items.forEach(tryEmitTrackObj);
    const total = first.count || first.items.length;
    // Fetch the rest in parallel pools, but emit strictly in offset order —
    // dupe indices and result panels depend on playlist order.
    const offsets = [];
    for (let off = CHUNK; off < total; off += CHUNK) offsets.push(off);
    for (let i = 0; i < offsets.length; i += POOL) {
      const chunk = offsets.slice(i, i + POOL);
      const datas = await Promise.all(chunk.map(off =>
        client.request('audio.get', { ...base, offset: off })
          .then(r => (r && r.items) || [])
          .catch(e => { console.warn('[vmu] audio.get offset', off, 'failed:', e); return []; })
      ));
      datas.forEach(items => items.forEach(tryEmitTrackObj));
    }
    return true;
  }

  function decodeEntities(s) {
    return String(s || '').replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (m, e) => {
      if (e[0] === '#') {
        const c = (e[1] === 'x' || e[1] === 'X') ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
        try { return String.fromCodePoint(c); } catch { return m; }
      }
      return { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }[e.toLowerCase()];
    });
  }

  async function alAudioPost(act, params, signal) {
    const res = await fetch('/al_audio.php?act=' + act, {
      method: 'POST',
      credentials: 'include',
      signal,
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Requested-With': 'XMLHttpRequest' },
      body: new URLSearchParams({ act, al: '1', ...params }).toString(),
    });
    // VK's legacy endpoints answer in windows-1251
    const text = new TextDecoder('windows-1251').decode(await res.arrayBuffer());
    let json;
    try { json = JSON.parse(text); } catch {}
    const payload = json?.payload;
    if (res.ok && Array.isArray(payload) && (payload[0] === 0 || payload[0] === '0')) return payload[1];
    const code = payload?.[0];
    const detail = typeof payload?.[1]?.[0] === 'string'
      ? payload[1][0].replace(/<[^>]*>/g, ' ').trim().slice(0, 160)
      : '';
    const limited = res.status === 429 || [6, 9, 29].includes(Number(code)) ||
      /flood|rate limit|too many|флуд|слишком много/i.test(detail);
    const error = new Error(limited ? 'ВК ограничил частоту чтения' :
      detail || (res.ok ? 'ВК не вернул треклист (' + (code ?? 'неизвестный ответ') + ')' : 'ВК вернул HTTP ' + res.status));
    error.temporary = limited || res.status >= 500 || (res.ok && !Array.isArray(payload));
    throw error;
  }

  // One playlist (-1 = the owner's whole audio list) as raw VK audio rows.
  async function alLoadSection(targetOwnerId, playlistId, onPage, signal, accessHash = '') {
    const rows = [];
    let offset = 0;
    for (;;) {
      const params = {
        claim: '0', offset: String(offset), owner_id: String(targetOwnerId),
        playlist_id: String(playlistId), type: 'playlist', access_hash: accessHash, is_loading_all: '1',
      };
      const payload = await alAudioPost('load_section', params, signal);
      const pl = payload && payload[0];
      if (!pl || !Array.isArray(pl.list)) throw new Error('al_audio: no playlist in response');
      for (const row of pl.list) rows.push(row);
      if (onPage) onPage(rows.length, pl.totalCount);
      if (!pl.hasMore || !pl.list.length) break;
      const next = Number(pl.nextOffset);
      if (!Number.isInteger(next) || next <= offset) throw new Error('al_audio: pagination stopped');
      offset = next;
    }
    return rows;
  }

  // Fetches a playlist's full current track list via a direct audio.get call
  // (vkApiFetch), paginating 250 at a time. Used both to resolve access_key
  // per track for reordering and, standalone, to read the playlist's track
  // list/order without touching the edit popup's DOM — see
  // fetchPlaylistTracksViaApi's comment for why the DOM path isn't reliable
  // there.
  async function fetchFullPlaylistItems(ownerId, playlistId, accessHash, onProgress, signal) {
    const base = { owner_id: ownerId, count: 250, offset: 0 };
    if (playlistId != null) base.playlist_id = playlistId;
    if (accessHash) base.access_key = accessHash;
    const items = [];
    let first;
    try { first = await vkApiFetch('audio.get', base, signal); }
    catch (e) { throw new Error('audio.get failed: ' + (e?.message || e)); }
    if (first && Array.isArray(first.items)) items.push(...first.items);
    const total = first?.count || items.length;
    onProgress?.(items.length, total);
    for (let off = 250; off < total; off += 250) {
      try {
        const page = await vkApiFetch('audio.get', { ...base, offset: off }, signal);
        if (page && Array.isArray(page.items)) items.push(...page.items);
      } catch { signal?.throwIfAborted(); }
      onProgress?.(items.length, total);
    }
    return items;
  }

  // Reorders a playlist without touching the drag UI at all: native HTML5
  // drag on VK's row list only responds to trusted (real OS) input — verified
  // live, synthetic dragstart/pointer/mouse sequences with correct
  // movementX/Y all leave the row order untouched — so a content-script-driven
  // drag can't work here. Real VK drag persists via a plain
  // audio.editPlaylist call carrying the FULL new track order (audio_ids,
  // comma-joined `ownerId_audioId_accessKey`), captured live from network
  // traffic — so we just call that same method directly (vkApiFetch),
  // title/description/no_discover resent unchanged to avoid wiping them.
  // audio.get supplies the access_key per track since neither DOM row variant
  // (vkit data-sortable-id nor old .audio_row data-full-id) exposes it
  // directly.
  async function reorderPlaylistViaApi(ownerId, playlistId, accessHash, title, description, noDiscover, orderedNumericIds) {
    const items = await fetchFullPlaylistItems(ownerId, playlistId, accessHash);
    const byId = new Map(items.map(it => [it.id, it]));
    const audioIds = [];
    for (const numId of orderedNumericIds) {
      const it = byId.get(numId);
      if (!it) continue;
      audioIds.push(it.access_key ? `${it.owner_id}_${it.id}_${it.access_key}` : `${it.owner_id}_${it.id}`);
    }
    if (!audioIds.length) throw new Error('no_matching_tracks');

    const res = await vkApiFetch('audio.editPlaylist', {
      playlist_id: playlistId,
      owner_id: ownerId,
      title: title || '',
      description: description || '',
      no_discover: noDiscover ? 1 : 0,
      audio_ids: audioIds.join(','),
    });
    return { count: audioIds.length, response: res };
  }

  // Firing an audio.* write call back-to-back with zero pacing tripped VK's
  // flood control after ~15 calls — verified live: a call that failed with
  // "Access denied: no access to audio" inside a tight loop succeeded
  // seconds later with the exact same params, run standalone. VK maps its
  // abuse throttling onto that permission-denied-shaped message here rather
  // than a distinct rate-limit error, so it's indistinguishable from a real
  // denial except by retrying after a pause. 350ms pacing with 1-2.5s
  // retries still only got ~20 through before the wall — the quota window is
  // longer than that, so retries need to actually outlast it rather than
  // nudge it. Shared by bulkEditTracks and bulkDeleteTracks below — both hit
  // the same flood-control bucket.
  async function vkApiFetchWithRetry(method, params, retryDelays = [5000, 15000, 30000]) {
    let error = null;
    for (let attempt = 0; attempt <= retryDelays.length; attempt++) {
      try { return { ok: true, response: await vkApiFetch(method, params) }; }
      catch (err) { error = String(err?.message || err); }
      if (attempt < retryDelays.length) await pause(retryDelays[attempt]);
    }
    return { ok: false, error };
  }

  // Bulk metadata edit (title/artist) for the page-scan "Массовые операции"
  // feature. audio.edit requires ALL fields on every call — omitting genre_id
  // silently resets it to VK's default (verified live: REGGAE → POP just from
  // leaving it out) — so each track's current genre_id is fetched via
  // audio.getById right before editing it. no_search isn't returned by
  // getById at all (write-only from what we can see), so it's always resent
  // as 0 — a real limitation: a track deliberately hidden from search will
  // become searchable again after a bulk edit.
  // edits: [{ownerId, audioId, artist, title}] — ownerId is PER TRACK, not
  // one shared value for the whole batch. Verified live this matters: a
  // group's own "Треки" listing mixes tracks it actually owns with ones
  // added/reposted from other owners, and audio.edit rejects the wrong
  // owner_id/audio_id pairing with "Access denied: no access to audio" —
  // an earlier version passed a single ownerId for everything and silently
  // mis-attributed most of a batch to it.
  async function bulkEditTracks(edits) {
    // A single bad audio.getById chunk used to throw and abort the ENTIRE
    // batch before a single audio.edit ran — that's very likely what "didn't
    // process all tracks" was: one flaky chunk killed everything after it.
    // Each chunk now fails independently; tracks whose genre lookup failed
    // just get skipped individually below (reported per-item, not fatal).
    // Keyed by the full "ownerId_audioId" pair, not audio_id alone — plain
    // numeric audio_id collides across different owners.
    const genreByFullId = new Map();
    for (let i = 0; i < edits.length; i += 100) {
      const chunk = edits.slice(i, i + 100);
      const audios = chunk.map(e => `${e.ownerId}_${e.audioId}`).join(',');
      try {
        const response = await vkApiFetch('audio.getById', { audios });
        for (const it of (response || [])) genreByFullId.set(`${it.owner_id}_${it.id}`, it.genre_id);
      } catch (err) {
        console.warn('[vmu] bulk audio.getById chunk failed — its tracks will be skipped:', err);
      }
      if (i + 100 < edits.length) await pause(250);
    }

    const PACING_MS = 1200;
    let ok = 0, fail = 0;
    for (let i = 0; i < edits.length; i++) {
      const e = edits[i];
      const fullId = `${e.ownerId}_${e.audioId}`;
      const genreId = genreByFullId.get(fullId);
      let itemOk = false, error = null;
      if (genreId == null) {
        error = 'не удалось получить текущий жанр трека';
      } else {
        const res = await vkApiFetchWithRetry('audio.edit', {
          owner_id: String(e.ownerId),
          audio_id: String(e.audioId),
          artist: e.artist,
          title: e.title,
          genre_id: String(genreId),
          no_search: '0',
        });
        itemOk = res.ok;
        error = res.error || null;
      }
      if (itemOk) ok++; else fail++;
      window.postMessage({ type: 'VKD_BULK_EDIT_PROGRESS', done: i + 1, total: edits.length, index: i, itemOk, error }, '*');
      if (i < edits.length - 1) await pause(PACING_MS);
    }
    return { ok, fail };
  }

  // Bulk delete (duplicates/blocked cleanup) for the "Массовые операции"
  // panel. Same pacing/retry shape as bulkEditTracks — audio.delete sits on
  // the same flood-control bucket verified there (~15 calls before VK starts
  // throwing), so reusing untested pacing here would just rediscover it the
  // hard way. items: [{ownerId, audioId}].
  async function bulkDeleteTracks(items) {
    const PACING_MS = 1200;
    let ok = 0, fail = 0;
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      const res = await vkApiFetchWithRetry('audio.delete', {
        owner_id: String(it.ownerId),
        audio_id: String(it.audioId),
      });
      if (res.ok) ok++; else fail++;
      window.postMessage({ type: 'VKD_BULK_DELETE_PROGRESS', done: i + 1, total: items.length, index: i, itemOk: res.ok, error: res.error || null }, '*');
      if (i < items.length - 1) await pause(PACING_MS);
    }
    return { ok, fail };
  }

  async function loadPlaylistSections(ownerId, playlistId, accessHash) {
    // Primary: audio.get via VK's SPA api client. Legacy al_audio below is a fallback.
    try {
      if (await loadPlaylistViaAudioGet(ownerId, playlistId, accessHash)) {
        window.postMessage({ type: 'VKD_SECTIONS_DONE' }, '*');
        return;
      }
    } catch (e) { console.warn('[vmu] audio.get path error:', e); }

    const BATCH = 50;
    const hash = window.__vmuHashes.load_section || window.__vmuHashes._page || getPageHashFromDOM();
    if (!hash) {
      console.warn('[vmu] loadPlaylistSections: no CSRF hash found');
      window.postMessage({ type: 'VKD_SECTIONS_DONE' }, '*'); return;
    }

    // access_hash: from caller, or captured from execute response, or from URL hash
    const aHash = accessHash || window.__vmuHashes['ph_' + ownerId + '_' + playlistId] || null;
    console.log('[vmu] loadPlaylistSections', ownerId, playlistId, 'access_hash:', aHash ? aHash.substring(0, 10) + '…' : 'none', 'csrf:', hash.substring(0, 12) + '…');

    // Try playlist-specific type values — do NOT fall back to generic types (0/1/2 load wrong sections)
    const TYPES = ['playlist', 'album'];
    let workingType = null;
    for (const type of TYPES) {
      try {
        const params = { act: 'load_section', al: '1', hash, id: playlistId, owner_id: ownerId, type, offset: 0, utf8: '1' };
        if (aHash) params.access_hash = aHash;
        const body = new URLSearchParams(params);
        const res = await origFetch('/al_audio.php', { method: 'POST', body, headers: { 'X-Requested-With': 'XMLHttpRequest' } });
        const text = await res.text();
        console.log('[vmu] load_section type=' + type, 'resp:', text.substring(0, 120));
        if (text.includes('"ERR_') || text.includes('ERR_1')) continue;
        const before = _dlSeen.size;
        processForAudioData('/al_audio.php', text);
        if (_dlSeen.size > before) { workingType = type; break; }
      } catch (e) { console.warn('[vmu] load_section type=' + type + ' error:', e); continue; }
    }

    if (!workingType) {
      console.warn('[vmu] loadPlaylistSections: all types failed, falling back to preloaded');
      window.postMessage({ type: 'VKD_SECTIONS_DONE' }, '*'); return;
    }

    // Paginate remaining batches
    for (let offset = BATCH; ; offset += BATCH) {
      try {
        const params = { act: 'load_section', al: '1', hash, id: playlistId, owner_id: ownerId, type: workingType, offset, utf8: '1' };
        if (aHash) params.access_hash = aHash;
        const body = new URLSearchParams(params);
        const res = await origFetch('/al_audio.php', { method: 'POST', body, headers: { 'X-Requested-With': 'XMLHttpRequest' } });
        const text = await res.text();
        const before = _dlSeen.size;
        processForAudioData('/al_audio.php', text);
        const added = _dlSeen.size - before;
        if (added < BATCH) break;
        await pause(250);
      } catch { break; }
    }
    window.postMessage({ type: 'VKD_SECTIONS_DONE' }, '*');
  }

  // ─── Create playlist via VK UI automation ─────────────────────────────────────
  // Pure ASCII/unicode-escape strings — no Cyrillic source bytes
  const LBL_CREATE  = '\u0421\u043e\u0437\u0434\u0430\u0442\u044c \u043f\u043b\u0435\u0439\u043b\u0438\u0441\u0442'; // \u0421\u043e\u0437\u0434\u0430\u0442\u044c \u043f\u043b\u0435\u0439\u043b\u0438\u0441\u0442
  const LBL_SAVE    = '\u0421\u043e\u0445\u0440\u0430\u043d\u0438\u0442\u044c'; // \u0421\u043e\u0445\u0440\u0430\u043d\u0438\u0442\u044c
  const LBL_ADD_AUD = 'ape_add_audios_btn';

  function findCreateBtn() {
    // Try by exact aria-label
    const btn = [...document.querySelectorAll('button[aria-label="' + LBL_CREATE + '"]')]
      .find(button => button.checkVisibility({ visibilityProperty: true, opacityProperty: true }) && !button.disabled);
    if (btn) return btn;
    // Try by button text or partial aria-label match
    for (const b of document.querySelectorAll('button')) {
      if (b.disabled || !b.checkVisibility({ visibilityProperty: true, opacityProperty: true })) continue;
      const lbl = b.getAttribute('aria-label') || '';
      const txt = b.textContent || '';
      if (lbl === LBL_CREATE || txt.trim() === LBL_CREATE) return b;
      if (lbl.indexOf('плейлист') !== -1 &&
          lbl.indexOf('Созд') !== -1) return b;
    }
    return null;
  }

  // Wait up to 8s for the button to appear (VK SPA may re-render after upload)
  function waitForCreateBtn(timeout) {
    return new Promise((resolve, reject) => {
      const btn = findCreateBtn();
      if (btn) { resolve(btn); return; }
      const deadline = Date.now() + (timeout || 8000);
      const obs = new MutationObserver(() => {
        const found = findCreateBtn();
        if (found) { obs.disconnect(); resolve(found); }
      });
      obs.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['aria-label'] });
      setTimeout(() => {
        obs.disconnect();
        const found = findCreateBtn();
        found ? resolve(found) : reject(new Error('btn_create_playlist_not_found'));
      }, deadline - Date.now());
    });
  }

  // All candidate "confirm" buttons a real crop popup's save button could be
  // — same three tiers as before, just split out so injectCoverFile can
  // snapshot what already matches BEFORE the cover file is even set (see
  // watchCropAndConfirm below for why that snapshot matters).
  function findCropSaveBtnCandidates() {
    const found = [];
    for (const sel of ['.photo_crop_button_save', '[class*="cropSave"]', '[class*="crop_save"]']) {
      document.querySelectorAll(sel).forEach(b => found.push(b));
    }
    for (const btn of document.querySelectorAll('button, .FlatButton')) {
      const txt = (btn.textContent || '').trim();
      if (txt === 'Сохранить' && btn.closest('[class*="crop"], [class*="photo_editor"], .pv_save_btn, .popup_box_container')) {
        found.push(btn);
      }
    }
    // Last resort: any "Сохранить и продолжить" or "Сохранить" inside a popup that appeared after cover
    for (const btn of document.querySelectorAll('.popup_box_container button, .box_layout button')) {
      const txt = (btn.textContent || '').trim();
      if (txt.includes('Сохран') && btn.offsetParent !== null) found.push(btn);
    }
    return found;
  }

  function findCropSaveBtn(excludeBtns) {
    for (const btn of findCropSaveBtnCandidates()) {
      if (excludeBtns?.has(btn) || !btn.checkVisibility()) continue;
      if (btn.closest('.popup_box_container, .box_layout')?.querySelector('.audio_pl_edit_box')) continue;
      return btn;
    }
    return null;
  }

  // Waits until the just-set cover has actually finished uploading before
  // calling `done` — checking for the thumbnail (img/background) ALONE is
  // not enough: VK swaps in a local blob: preview with a progress indicator
  // inside .ape_cover ~100ms after the file is set, long before the real
  // upload is done (same race saveEditPlaylistDialog's coverBusy check in
  // content.js guards against for the edit-existing-playlist path). Without
  // this, Save could fire while the upload was still in flight and the
  // playlist would be created with no cover at all.
  function waitForCoverUploadReady(scopeEl, done) {
    let n = 0;
    const t = setInterval(() => {
      const busy = scopeEl.querySelector('.ape_cover [class*="progress"], .ape_cover [class*="loading"], .ape_cover [class*="pinner"]');
      const coverImg = scopeEl.querySelector('.ape_cover img, .ape_cover [style*="background"]');
      if ((coverImg && !busy) || ++n >= 20) { clearInterval(t); done(); }
    }, 500);
  }

  // PHASE 1: Create empty playlist (title + description + cover, no tracks)
  // PHASE 2: Open edit dialog on new playlist — ._ape_audio_item items are directly visible there
  // audioIds (optional, "ownerId_audioId" strings in the desired order): when
  // given, tracks are picked by exact id instead of by name — see
  // selectTracksByAudioIds. Omitted = the original name-matching behavior.
  async function createPlaylistViaUI(title, description, trackNames, coverFile, audioIds, ownerId) {
    if (ownerId != null) {
      const owner = String(ownerId);
      const playlistPageOwner = location.pathname.match(/^\/music\/playlist\/(-?\d+)_/)?.[1];
      const catalogOwner = location.pathname.match(/^\/audios(-?\d+)\/?$/)?.[1];
      if (getEditPlaylistBox()) throw new Error('playlist_editor_busy');
      if (playlistPageOwner === owner && typeof window.nav?.go === 'function') {
        window.nav.go('/audios' + owner);
        for (let i = 0; i < 40 && location.pathname !== '/audios' + owner; i++) await pause(200);
      } else if ((playlistPageOwner || catalogOwner || String(window.vk?.id || '')) !== owner) {
        throw new Error('playlist_owner_changed');
      }
      if (playlistPageOwner && location.pathname !== '/audios' + owner) throw new Error('playlist_owner_changed');
    }
    const createBtn = await waitForCreateBtn(8000);
    // Exclude playlists already visible before creation, including namesakes.
    const preExistingIds = new Set(
      [...document.querySelectorAll('[data-testid="MusicPlaylistItem_Cell"][data-id]')]
        .map(c => c.getAttribute('data-id'))
    );

    if (getEditPlaylistBox()) throw new Error('playlist_editor_busy');
    if (!title.trim()) throw new Error('playlist_title_empty');
    createBtn.click();
    const draft = await waitForPlaylistEditor('create');
    const draftBox = draft.closest('.popup_box_container');

    if (coverFile) {
      const coverEl = draft.querySelector('.ape_cover, ._ape_cover');
      if (coverEl) {
        await new Promise((res) => {
          const afterFileSet = existingButtons => {
            // Wait for crop dialog and confirm it
            let n = 0;
            const t = setInterval(() => {
              const cropBtn = findCropSaveBtn(existingButtons);
              if (cropBtn) {
                cropBtn.click();
                clearInterval(t);
                waitForCoverUploadReady(draftBox, res);
                return;
              }
              // No real crop popup for our own pre-cropped (1000x1000)
              // covers — this is the normal path, not a timeout — but that
              // used to mean resolving here with NO check at all that the
              // cover had actually finished uploading, so a slow upload
              // raced the playlist save and the playlist could be created
              // without its cover. Run the same readiness wait the
              // crop-confirmed branch does above.
              if (++n >= 30) { clearInterval(t); waitForCoverUploadReady(draftBox, res); }
            }, 400);
          };
          const setFile = input => {
            const existingButtons = new Set(findCropSaveBtnCandidates());
            const dt = new DataTransfer();
            dt.items.add(coverFile);
            input.files = dt.files;
            input.dispatchEvent(new Event('change', { bubbles: true }));
            afterFileSet(existingButtons);
          };

          const existingInput = coverEl.querySelector('input[type="file"]');
          if (existingInput) { setFile(existingInput); return; }

          const deleteBtn = coverEl.querySelector('button');
          if (!deleteBtn) { res(); return; }
          deleteBtn.click();
          let tries = 0;
          const waitInput = setInterval(() => {
            const input = coverEl.querySelector('input[type="file"]');
            if (input) { clearInterval(waitInput); setFile(input); return; }
            if (++tries >= 20) { clearInterval(waitInput); res(); }
          }, 200);
        });
        await pause(1000);
      }
    }
    const dialog = await waitForPlaylistEditor('create');
    if (dialog.closest('.popup_box_container') !== draftBox) throw new Error('playlist_editor_changed');
    const titleEl = dialog.querySelector('#ape_pl_name, input.ape_pl_input');
    const descEl = dialog.querySelector('#ape_pl_description, textarea.ape_pl_input');
    // При первом открытии окна после загрузки страницы ВК дорисовывает форму и
    // примерно через 150 мс стирает вписанное: повторяем, пока не удержится.
    for (let attempt = 1; ; attempt++) {
      if (descEl) setVal(descEl, description || '');
      setVal(titleEl, title);
      await pause(400);
      if (!titleEl.isConnected) throw new Error('playlist_title_not_applied');
      if (titleEl.value.trim() === title.trim()) break;
      if (attempt === 3) throw new Error('playlist_title_not_applied');
    }

    let responseText = null;
    const onCapture = text => { responseText = text; };
    __savePlaylistCapture = onCapture;
    __editPlaylistCapture = onCapture;
    try {
      await savePlaylistEditor(dialog);
    } finally {
      if (__savePlaylistCapture === onCapture) __savePlaylistCapture = null;
      if (__editPlaylistCapture === onCapture) __editPlaylistCapture = null;
    }

    let result = null;
    for (let i = 0; i < 30; i++) {
      result = findPlaylistInDOMByTitle(title, preExistingIds);
      if (result) break;
      await pause(700);
    }
    if (!result && responseText) {
      const captured = parsePlaylistIdFromResponse(responseText, title);
      if (captured && !preExistingIds.has(captured.ownerId + '_' + captured.playlistId)) result = captured;
    }
    if (!result) throw new Error('playlist_id_not_found');
    trace('[vmu] Playlist created: ' + result.ownerId + '_' + result.playlistId);

    // PHASE 2: Add tracks via UI.
    if (trackNames.length > 0 || audioIds?.length) {
      const selectedCount = await addTracksViaEditDialog(title, description, result.ownerId, result.playlistId, trackNames, audioIds);
      // Extra field for callers that care how many tracks actually landed
      // (the auto-playlist caller ignores it).
      return { ...result, selectedCount: selectedCount || 0 };
    }

    return result;
  }

  // Find edit button near a playlist cell element
  function findEditBtnInCell(cell) {
    if (!cell) return null;
    // data-testid variant (new VK) — VK renamed MusicPlaylistItem_OpenEditing to
    // MusicPlaylist_OpenEditing (dropped "Item"); match by suffix so either survives.
    const editLabel = /^(?:Редактировать(?: плейлист)?|Изменить плейлист)$/i;
    const known = '[data-testid$="OpenEditing"], .audio_pl__edit, .audio_pl_actions__edit';
    const control = 'button, [role="button"], a, ' + known;
    const candidates = [...cell.querySelectorAll(control)].filter(el => {
      const label = el.getAttribute('aria-label') || el.title || el.getAttribute('data-vmu-tip');
      if (typeof el.click !== 'function' || /^Открыть/i.test(label || '') ||
          el.matches('a[href*="/music/playlist/"], a[href*="audio_playlist"]')) return false;
      if (el.matches(known) || editLabel.test(label?.trim() || '')) return true;
      return !label && !el.querySelector(control) && editLabel.test(el.textContent.trim());
    });
    return candidates.find(el => !candidates.some(child => child !== el && el.contains(child))) || null;
  }

  // Open edit dialog for the newly created playlist and select tracks by name
  async function addTracksViaEditDialog(playlistTitle, playlistDescription, ownerId, playlistId, trackNames, audioIds) {
    const dialog = await openAddTracksPicker(playlistId, ownerId);
    const selectedCount = audioIds?.length
      ? await selectTracksByAudioIds(dialog, audioIds)
      : await selectTracksFromCommunityList(dialog, trackNames);

    if (!selectedCount) {
      getEditPlaylistBox()?.querySelector('[data-testid="box_x_button"], .box_x_button')?.click();
      throw new Error('no_matching_tracks');
    }

    let editPlaylistBody = null;
    const onCapture = body => { editPlaylistBody = body; };
    __editPlaylistCapture = onCapture;
    try {
      await savePlaylistEditor(dialog);
    } finally {
      if (__editPlaylistCapture === onCapture) __editPlaylistCapture = null;
    }

    // Reorder tracks to match album order
    if (editPlaylistBody && (audioIds?.length || trackNames.length) > 1) {
      await reorderPlaylistTracks(ownerId, playlistId, editPlaylistBody, playlistTitle, playlistDescription, trackNames, audioIds);
      await pause(1000);
    }
    return selectedCount;
  }

  // Adds tracks to an ALREADY-EXISTING playlist ("дозаливка" — the album's
  // playlist is already there, the user just uploaded the tracks they
  // missed the first time). Deliberately goes through the same real
  // edit-dialog UI as addTracksViaEditDialog above (open → "Добавить
  // аудиозаписи" → tick matches by name → click VK's own Save), NOT a
  // direct audio.editPlaylist call: that method replaces the WHOLE track
  // list and requires title/description/no_discover resent every time or
  // VK blanks them (see reorderPlaylistViaApi's comment) — a caller here
  // only knows the playlist's title (scraped off a grid cell), not its
  // description or no_discover, so building that call ourselves would risk
  // silently wiping them. Driving Save instead means VK resends its own
  // live form state, so nothing we don't touch can be corrupted.
  //
  // Skips the reorder step addTracksViaEditDialog does after saving —
  // that reorder places tracks matching `trackNames` FIRST and shoves every
  // non-matching (i.e. every pre-existing) track after them. Fine for a
  // brand-new playlist (there's nothing to shove), wrong here: it would
  // silently rearrange a playlist the user didn't ask to reorder.
  //
  // Returns the number of tracks VK's own picker actually matched and
  // ticked. 0 is a real "nothing was added" outcome — the caller must treat
  // it as failure, not success.
  // Opens the edit dialog for `playlistId` and reveals its "Добавить
  // аудиозаписи" picker, waiting until it's actually populated (not just
  // mounted) — the shared prefix behind both addTracksToExistingPlaylistViaUI
  // (which then ticks+saves matches) and the manual find-in-community-catalog
  // flow (which only wants to read the list, not touch it yet).
  // The edit button of ONE specific playlist's cell on the page that is open
  // right now, or null. Exact id match only. The lookup this replaces was
  // `[data-id$="_<id>"], [href*="_<id>"]` — the href half is a substring
  // test, so any track link whose audio id merely STARTS with the playlist id
  // matched too (playlist 45 -> 98 hits on the community page, every track
  // link "…_45xxxxxxx"); "the edit button" then became whatever
  // [class*="edit"] element sat near the first hit, the click did nothing and
  // the flow died with dialog_not_opened. Playlist cells are matched by their
  // own data-id; plain links only when they are playlist links with exactly
  // this id.
  function findPlaylistEditButton(playlistId, ownerId) {
    const wanted = String(playlistId);
    const owner = ownerId == null || ownerId === '' ? null : String(ownerId);
    const sameOwner = o => owner === null || o === owner;
    const matchesPlaylist = path => {
      const match = path.match(/^\/music\/playlist\/(-?\d+)_(\d+)(?:_|\/|$)/);
      return match && match[2] === wanted && sameOwner(match[1]);
    };
    for (const modal of document.querySelectorAll('[class*="vkitInternalModalBox"]')) {
      if (!modal.checkVisibility()) continue;
      const link = [...modal.querySelectorAll('a[href^="/music/playlist/"]')].find(a => matchesPlaylist(a.pathname));
      if (!link) continue;
      let header = link;
      while (header.parentElement !== modal) header = header.parentElement;
      const edit = header.querySelector('button:has(svg[class~="vkuiIcon--pen_outline_24"])');
      if (edit) return edit;
    }
    if (matchesPlaylist(location.pathname)) {
      const edit = document.querySelector('#spa_layout_content [data-testid="Action_Edit"]');
      if (edit) return edit;
    }
    for (const cell of document.querySelectorAll('[data-testid="MusicPlaylistItem_Cell"][data-id], .audio_pl_item[data-id], .audio_pl[data-id]')) {
      const m = (cell.getAttribute('data-id') || '').match(/^(-?\d+)_(\d+)$/);
      if (!m || m[2] !== wanted || !sameOwner(m[1])) continue;
      const btn = findEditBtnInCell(cell);
      if (btn) return btn;
    }
    for (const a of document.querySelectorAll('a[href*="_' + wanted + '"]')) {
      const m = (a.getAttribute('href') || '').match(/(?:playlist\/|audio_playlist)(-?\d+)_(\d+)(?:_[A-Za-z0-9]+)?(?:[?#]|$)/);
      if (!m || m[2] !== wanted || !sameOwner(m[1])) continue;
      const cell = a.closest('[data-testid="MusicPlaylistItem_Cell"], .audio_pl_item, .audio_pl');
      const btn = cell ? findEditBtnInCell(cell) : null;
      if (btn) return btn;
    }
    return null;
  }

  // Fallback for a playlist that isn't among the cells mounted on the open
  // page (the community page only mounts the newest ~20 of 200+): open the
  // playlist's OWN page through VK's SPA router and use that page's edit
  // action (verified live: button[data-testid="Action_Edit"], opens the same
  // .audio_pl_edit_box dialog). SPA navigation only — a full location change
  // would tear down this very script mid-flow. Returns the button, or null.
  async function openPlaylistPageEditButton(ownerId, playlistId) {
    if (ownerId == null || ownerId === '') return null;
    const path = `/music/playlist/${ownerId}_${playlistId}`;
    const onTarget = () => {
      const current = location.pathname.replace(/\/$/, '');
      return current === path || current.startsWith(path + '_');
    };
    const selector = '#spa_layout_content [data-testid="Action_Edit"]';
    const previousButton = onTarget() ? null : document.querySelector(selector);
    if (!onTarget()) {
      if (typeof window.nav?.go !== 'function') return null;
      window.nav.go(path);
    }
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      await pause(300);
      if (!onTarget()) continue;
      const btn = document.querySelector(selector);
      if (btn && btn !== previousButton && btn.checkVisibility()) return btn;
    }
    return null;
  }

  async function openPlaylistEditor(ownerId, playlistId, { allowStandalone = false } = {}) {
    if (!/^-?\d+$/.test(ownerId) || !/^\d+$/.test(playlistId)) throw new Error('Некорректный ID плейлиста');
    if (getEditPlaylistBox()) throw new Error('Уже открыт диалог редактирования');
    const id = `${ownerId}_${playlistId}`;
    const cards = [...document.querySelectorAll(`[data-id="${id}"]:not([data-audio-id])`)];
    let button = findPlaylistEditButton(playlistId, ownerId);
    const card = cards.find(el => el.matches('[data-testid="MusicPlaylistItem_Cell"], .audio_pl_item, .audio_pl')) || cards[0];
    if (!button && !card && allowStandalone) button = await openPlaylistPageEditButton(ownerId, playlistId);
    if (!button && !card) return { unavailable: 'card' };
    const hover = !button && !!card;
    if (hover) {
      card.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, pointerType: 'mouse' }));
      card.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    }
    try {
      for (let i = 0; !button && i < 8; i++) {
        button = findEditBtnInCell(card);
        if (!button) await pause(125);
      }
      if (!button) return { unavailable: 'pencil' };
      if (getEditPlaylistBox()) throw new Error('Уже открыт диалог редактирования');
      const startHref = location.href;
      button.click();
      const deadline = Date.now() + 7000;
      while (Date.now() < deadline) {
        if (getEditPlaylistBox()?.querySelector('#ape_pl_name, input.ape_pl_input')) return {};
        await pause(150);
      }
      if (location.href !== startHref) return { unavailable: 'viewer' };
      throw new Error('Карандаш нажат, но редактор VK не открылся');
    } finally {
      if (hover) {
        card.dispatchEvent(new MouseEvent('mouseout', { bubbles: true }));
        card.dispatchEvent(new PointerEvent('pointerout', { bubbles: true, pointerType: 'mouse' }));
      }
    }
  }

  async function openAddTracksPicker(playlistId, ownerId, { reuseEditor = false } = {}) {
    const owner = ownerId ?? location.pathname.match(/audios(-?\d+)/)?.[1] ?? null;
    const openEditor = getEditPlaylistBox()?.querySelector('.audio_pl_edit_box');
    if (openEditor && !reuseEditor) throw new Error('playlist_editor_busy');
    let dialog = openEditor;

    if (!dialog) {
      // VK keeps the community catalog in memory until its SPA view refreshes.
      if (typeof window.nav?.reload === 'function') {
        window.nav.reload();
        await pause(3000);
      }
      const button = findPlaylistEditButton(playlistId, owner) || await openPlaylistPageEditButton(owner, playlistId);
      if (!button) throw new Error('edit_button_not_found');
      if (getEditPlaylistBox()) throw new Error('playlist_editor_busy');
      button.click();
      try {
        dialog = await waitForPlaylistEditor('edit');
      } catch (err) {
        // Some catalog pencils open the playlist viewer first. Prefer its
        // exact edit action, or the playlist's standalone edit action.
        if (err.message !== 'dialog_not_opened' || getEditPlaylistBox()) throw err;
        const fallback = findPlaylistEditButton(playlistId, owner);
        const next = fallback && fallback !== button ? fallback : await openPlaylistPageEditButton(owner, playlistId);
        if (!next || next === button) throw err;
        next.click();
        dialog = await waitForPlaylistEditor('edit');
      }
    }

    const addButton = dialog.querySelector('.ape_add_audios_btn');
    if (!addButton) throw new Error('add_audios_btn_not_found');
    const baseline = dialog.querySelector('._ape_audio_item');
    if (addButton.checkVisibility()) addButton.click();

    const deadline = Date.now() + 15000;
    while (Date.now() < deadline && dialog.isConnected) {
      const dedicatedPicker = dialog.querySelector('[data-testid="MusicPlaylist_EditModal_SearchTracks"]');
      const expandedPicker = !addButton.checkVisibility() &&
        dialog.querySelector('#ape_add_audios_from_playlists_btn, .ape_add_pl_audios_btn')?.checkVisibility();
      const first = dialog.querySelector('._ape_audio_item');
      if ((expandedPicker || (dedicatedPicker?.checkVisibility() && first !== baseline)) && first?.checkVisibility()) return dialog;
      await pause(150);
    }
    const box = dialog.closest('.popup_box_container');
    if (!reuseEditor && box === getEditPlaylistBox()) {
      box.querySelector('[data-testid="box_x_button"], .box_x_button')?.click();
    }
    throw new Error('audio_item_list_not_found');
  }

  async function addTracksToExistingPlaylistViaUI(ownerId, playlistId, trackNames, audioIds, maxPages) {
    const dialog = await openAddTracksPicker(playlistId, ownerId);
    const selectedCount = audioIds?.length
      ? await selectTracksByAudioIds(dialog, audioIds)
      : await selectTracksFromCommunityList(dialog, trackNames, maxPages);
    await pause(300);

    if (!selectedCount) {
      // Nothing matched — close without saving rather than leave VK's own
      // dialog sitting open unattended, or save a no-op edit.
      dialog.closest('.popup_box_container')?.querySelector('[data-testid="box_x_button"], .box_x_button')?.click();
      return 0;
    }

    await savePlaylistEditor(dialog);

    return selectedCount;
  }

  function normalizeStr(s) {
    return (s || '').toLowerCase().replace(/[\s\-–—_.,:;!?'"()[\]{}]+/g, ' ').trim();
  }

  function getItemText(item) {
    const titleEl = item.querySelector('.audio_row__title_inner, .ai_title, [class*="audio_title"]');
    const artistEl = item.querySelector('.audio_row__performers, .ai_artist, [class*="audio_artist"]');
    const title = normalizeStr(titleEl?.textContent || '');
    const artist = normalizeStr(artistEl?.textContent || '');
    // Also try full text if selectors don't match
    const fullText = normalizeStr(item.textContent || '');
    return { title, artist, fullText };
  }

  // Same selectors as getItemText, but without normalizeStr — for surfacing
  // an item's real display text to the user (the manual find-and-add
  // review panel) rather than the lowercased/stripped form matching uses.
  function getItemDisplayText(item) {
    const titleEl = item.querySelector('.audio_row__title_inner, .ai_title, [class*="audio_title"]');
    const artistEl = item.querySelector('.audio_row__performers, .ai_artist, [class*="audio_artist"]');
    return { title: (titleEl?.textContent || '').trim(), artist: (artistEl?.textContent || '').trim() };
  }

  function levenshtein(a, b) {
    if (a === b) return 0;
    const al = a.length, bl = b.length;
    if (!al) return bl;
    if (!bl) return al;
    let prev = new Array(bl + 1);
    let curr = new Array(bl + 1);
    for (let j = 0; j <= bl; j++) prev[j] = j;
    for (let i = 1; i <= al; i++) {
      curr[0] = i;
      for (let j = 1; j <= bl; j++) {
        const cost = a[i - 1] === b[j - 1] ? 0 : 1;
        curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
      }
      [prev, curr] = [curr, prev];
    }
    return prev[bl];
  }

  // Whether `word` shows up in `text`, tolerating a small per-word edit
  // distance (verified live: a real reuploaded track spelled "Voogifin"
  // where Genius's own tracklist had "Vogifin" — one inserted letter — which
  // a plain substring check treats as two unrelated words). Tolerance scales
  // with word length so short words still need to be exact/near-exact, or
  // e.g. "от" would "fuzzy-match" half the dictionary at 1 edit.
  function fuzzyWordInText(word, text) {
    if (text.includes(word)) return true;
    if (word.length < 4) return false;
    const maxEdits = word.length >= 8 ? 2 : 1;
    return text.split(' ').some(w => Math.abs(w.length - word.length) <= maxEdits && levenshtein(word, w) <= maxEdits);
  }

  function trackMatchesItem(trackName, itemText) {
    const tTitle = normalizeStr(trackName.title);
    const tArtist = normalizeStr(trackName.artist);

    // Exact match on title
    if (tTitle && itemText.title && itemText.title.includes(tTitle)) return true;
    if (tTitle && itemText.fullText.includes(tTitle)) {
      // If we have artist, verify it too
      if (tArtist) {
        return itemText.artist.includes(tArtist) || itemText.fullText.includes(tArtist);
      }
      return true;
    }
    // Partial: check if significant portion of the title is in the item,
    // tolerating a small spelling difference per word (see fuzzyWordInText).
    if (tTitle.length > 4) {
      const words = tTitle.split(' ').filter(w => w.length > 2);
      const matchedWords = words.filter(w => fuzzyWordInText(w, itemText.fullText));
      if (matchedWords.length >= Math.ceil(words.length * 0.7)) return true;
    }
    return false;
  }

  // Reorder the just-saved playlist to match trackNames order, then send
  // audio.editPlaylist. Used to match tracks by scraping ._audio_row/.ai_title
  // DOM nodes and resend the reordered audio_ids via a raw fetch hardcoded to
  // the old api.vk.com host — both assumptions rotted independently (VK's
  // redesign replaced those semantic classes with opaque per-build hashes,
  // see [[vk-naming-churn]], and the API host moved to web.api.vk.ru), so the
  // match silently found nothing and the resend silently failed, leaving
  // whatever order VK's own save produced. Now mirrors the "Порядок с
  // Genius"/dropped-files sort (applyPlaylistOrderFromEntries in content.js):
  // fetch the real current track list via VK's own internal API client
  // (fetchFullPlaylistItems) instead of the DOM, and submit the reorder
  // through that same client (reorderPlaylistViaApi) instead of a manual
  // fetch. ownerId/playlistId/title/description come from the caller (the
  // values this same flow already used to create the playlist), not parsed
  // out of the captured body — only no_discover, which nothing upstream
  // tracks, is read from the real captured save request so resending it
  // doesn't flip a field we never touched. Falls back to the captured
  // title/description if for some reason our own value is missing.
  // audioIds (optional "ownerId_audioId" list): the order is taken from it
  // directly, by exact id, instead of name-matching trackNames.
  async function reorderPlaylistTracks(ownerId, playlistId, capturedBody, fallbackTitle, fallbackDescription, trackNames, audioIds) {
    if (!capturedBody || !(trackNames.length || audioIds?.length)) return;

    const params = {};
    capturedBody.split('&').forEach(pair => {
      const eqIdx = pair.indexOf('=');
      if (eqIdx > 0) {
        params[decodeURIComponent(pair.substring(0, eqIdx))] = decodeURIComponent(pair.substring(eqIdx + 1));
      }
    });

    let items;
    try {
      items = await fetchFullPlaylistItems(ownerId, playlistId, null);
    } catch (err) {
      console.warn('[vmu] reorderPlaylistTracks: fetchFullPlaylistItems failed:', err);
      return;
    }
    if (items.length < 2) return;

    const itemMeta = items.map(it => ({
      id: it.id,
      title: normalizeStr(it.title || ''),
      artist: normalizeStr(it.artist || ''),
      fullText: normalizeStr(`${it.artist || ''} ${it.title || ''}`),
    }));

    // Build the desired order based on trackNames (or, when exact ids were
    // given, on those — audio.get items carry owner_id + numeric id)
    const used = new Set();
    const orderedIds = [];
    if (audioIds?.length) {
      for (const full of audioIds) {
        const it = items.find(x => !used.has(x.id) && `${x.owner_id}_${x.id}` === full);
        if (it) { used.add(it.id); orderedIds.push(it.id); }
      }
    } else {
      for (const trackName of trackNames) {
        const m = itemMeta.find(x => !used.has(x.id) && trackMatchesItem(trackName, x));
        if (m) { used.add(m.id); orderedIds.push(m.id); }
      }
    }
    // Add any remaining tracks not matched (shouldn't happen, but just in case)
    for (const it of items) {
      if (!used.has(it.id)) orderedIds.push(it.id);
    }

    if (orderedIds.join(',') === items.map(it => it.id).join(',')) {
      console.log('[vmu] Track order already correct, no reorder needed');
      return;
    }

    console.log('[vmu] Reordering tracks via audio.editPlaylist...');
    try {
      const title = params.title || fallbackTitle || '';
      const description = params.description || fallbackDescription || '';
      const res = await reorderPlaylistViaApi(ownerId, playlistId, null, title, description, params.no_discover === '1', orderedIds);
      console.log('[vmu] Reorder result:', res);
    } catch (err) {
      console.error('[vmu] Reorder failed:', err);
    }
  }

  // Excludes ._ape_item_global_results — VK's own search blends in "Найдено
  // в глобальном поиске" (other users' tracks with a similar name) from
  // across all of VK once you type a query there; irrelevant to the default
  // list this now relies on exclusively, but kept as a defensive filter in
  // case that ever changes.
  function ownAudioItems(dialog) {
    return [...dialog.querySelectorAll('._ape_audio_item')]
      .filter(item => !item.closest('._ape_item_global_results'));
  }

  // Finds the add-audios panel's own scrollable results container by
  // walking up from a known row until an ancestor is actually scrollable —
  // more robust than hardcoding a class name VK could rename.
  function findScrollableAncestor(dialog) {
    let el = dialog.querySelector('._ape_audio_item');
    while (el && el !== dialog) {
      if (el.scrollHeight > el.clientHeight + 10) return el;
      el = el.parentElement;
    }
    return null;
  }

  // Scrolls the add-audios panel's own default (unsearched) list one page
  // further and waits briefly for the new rows to mount. Returns false once
  // scrolling stops adding rows (the community's whole catalog is loaded).
  // Verified live: setting scrollTop alone doesn't reliably fire VK's own
  // onScroll handler (its virtualized loader just never triggers), so a
  // 'scroll' event has to be dispatched explicitly after moving it.
  async function loadMoreOwnItems(dialog) {
    const scroller = findScrollableAncestor(dialog);
    if (!scroller) return false;
    const before = dialog.querySelectorAll('._ape_audio_item').length;
    scroller.scrollTop = scroller.scrollHeight;
    scroller.dispatchEvent(new Event('scroll', { bubbles: true }));
    for (let i = 0; i < 10; i++) {
      await pause(150);
      if (dialog.querySelectorAll('._ape_audio_item').length > before) return true;
    }
    return false;
  }

  // Selects tracks by scrolling the add-audios panel's own default list —
  // scoped to just this community, ordered newest-upload-first (verified
  // live: 20 rows on open, growing by scrolling, with a batch just uploaded
  // for THIS auto-playlist run clustered near the top). No search box
  // involved at all: typing into #ape_edit_playlist_search races VK's own
  // search debounce before it even fires a request, AND blends in "Найдено
  // в глобальном поиске" — other users' tracks with a similar name, from
  // across all of VK rather than just this community — either of which can
  // silently select nothing or the wrong track. Keeps scrolling for as long
  // as it keeps turning up new rows (i.e. until the community's whole
  // catalog is loaded), not some fixed page cap, so a track sitting further
  // back still gets found rather than reported missing early.
  async function selectTracksFromCommunityList(dialog, trackNames, maxPages = Infinity) {
    const remaining = new Set(trackNames);
    const matched = new Set();
    let scannedFrom = 0;
    for (let page = 1; page <= maxPages; page++) {
      const items = ownAudioItems(dialog);
      for (let i = scannedFrom; i < items.length && remaining.size; i++) {
        const item = items[i];
        if (item.classList.contains('ape_selected')) continue;
        const itemText = getItemText(item);
        const audioId = getItemAudioId(item);
        for (const trackName of remaining) {
          if (trackName.audioId ? trackName.audioId === audioId : trackMatchesItem(trackName, itemText)) {
            const chk = item.querySelector('.ape_check') || item;
            chk.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
            matched.add(trackName);
            remaining.delete(trackName);
            await pause(150);
            break;
          }
        }
      }
      scannedFrom = items.length;
      if (!remaining.size) break;
      if (page === maxPages || !await loadMoreOwnItems(dialog)) break;
    }
    for (const trackName of remaining) {
      console.warn('[vmu] Track not found in community list:', trackName.artist, '-', trackName.title);
    }
    console.log('[vmu] Selected', matched.size, 'of', trackNames.length, 'tracks from community list');
    return matched.size;
  }

  // Id-based sibling of selectTracksFromCommunityList: ticks the picker rows
  // whose own ownerId_audioId (getItemAudioId, below) is in `audioIds`,
  // scrolling the community's catalog until every wanted id has been seen or
  // the list is exhausted. Names are never consulted — the "playlist from
  // files" flow already knows exactly which uploaded tracks it wants, and
  // trackMatchesItem's substring test would let a short title like "Intro"
  // tick the first look-alike instead. A row VK already marks ape_selected is
  // a track the playlist already contains: counted as found, not re-clicked
  // (a second click would UNtick it). Returns how many rows were newly ticked.
  async function selectTracksByAudioIds(dialog, audioIds) {
    const remaining = new Set(audioIds);
    let selected = 0;
    let scannedFrom = 0;
    for (;;) {
      const items = ownAudioItems(dialog);
      for (let i = scannedFrom; i < items.length && remaining.size; i++) {
        const item = items[i];
        const id = getItemAudioId(item);
        if (!id || !remaining.has(id)) continue;
        remaining.delete(id);
        if (item.classList.contains('ape_selected')) continue;
        const chk = item.querySelector('.ape_check') || item;
        chk.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
        selected++;
        await pause(150);
      }
      scannedFrom = items.length;
      if (!remaining.size) break;
      if (!await loadMoreOwnItems(dialog)) break;
    }
    for (const id of remaining) console.warn('[vmu] Track id not found in community list:', id);
    console.log('[vmu] Selected', selected, 'of', audioIds.length, 'tracks by id');
    return selected;
  }

  // Extracts the stable ownerId_audioId pair VK stamps into every add-audios
  // picker row's own audio-row element as a class, e.g.
  // "_audio_row_-206614096_456241117" (verified live). Used as a handle
  // that survives round-tripping to content.js and back — the picker row
  // can be re-located by this id string later (dialog.querySelector with a
  // [class*=] match) without holding onto the DOM node itself across
  // whatever pause the user takes to review results.
  function getItemAudioId(item) {
    const row = item.querySelector('[class*="_audio_row_"]');
    const m = row?.className.match(/_audio_row_(-?\d+_\d+)/);
    return m ? m[1] : null;
  }

  // Dry-run sibling of selectTracksFromCommunityList above: same scroll/
  // claim loop over the community's whole catalog, but records a match
  // instead of clicking .ape_check — used by the manual "find on Genius,
  // review, then pick what to add" flow, which must show the user what it
  // found before touching anything. Skips already-ape_selected items for
  // the same reason the live function does: a track ticked for an unrelated
  // reason shouldn't register as a fresh "found" match.
  async function findTracksInCommunityListDryRun(dialog, trackNames) {
    const remaining = new Set(trackNames);
    const matches = [];
    let scannedFrom = 0;
    for (;;) {
      const items = ownAudioItems(dialog);
      for (let i = scannedFrom; i < items.length && remaining.size; i++) {
        const item = items[i];
        if (item.classList.contains('ape_selected')) continue;
        const itemText = getItemText(item);
        for (const trackName of remaining) {
          if (trackMatchesItem(trackName, itemText)) {
            const display = getItemDisplayText(item);
            matches.push({
              audioId: getItemAudioId(item),
              artist: display.artist, title: display.title,
              entryArtist: trackName.artist, entryTitle: trackName.title,
            });
            remaining.delete(trackName);
            break;
          }
        }
      }
      scannedFrom = items.length;
      if (!remaining.size) break;
      if (!await loadMoreOwnItems(dialog)) break;
    }
    return { matches, unmatched: [...remaining] };
  }

  // Re-locates the add-audios picker fresh — no reference to the dialog/item
  // DOM nodes is held across the user's review pause, since that pause is
  // unbounded and the picker could in principle have re-rendered. Ticks
  // exactly the given audioIds and saves. A few individually-unlocatable ids
  // are skipped (not fatal, mirrors the "0 selected = real failure"
  // convention addTracksToExistingPlaylistViaUI already uses) — only throws
  // if the dialog itself is gone, or if none of the requested ids could be
  // found at all.
  async function confirmAddTracksFromCommunity(playlistId, audioIds) {
    const dialog = getEditPlaylistBox()?.querySelector('.audio_pl_edit_box') || null;
    if (!dialog) throw new Error('dialog_closed');

    let selectedCount = 0;
    for (const id of audioIds) {
      const row = dialog.querySelector(`[class*="_audio_row_${id}"]`);
      const item = row?.closest('._ape_audio_item');
      if (!item || item.classList.contains('ape_selected')) continue;
      const chk = item.querySelector('.ape_check') || item;
      chk.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
      selectedCount++;
      await pause(150);
    }
    if (!selectedCount) throw new Error('no_matches_relocated');
    await savePlaylistEditor(dialog);

    return selectedCount;
  }

  // Primary: find newly created playlist by title in DOM.
  // MusicPlaylistItem_Cell has data-id="ownerId_playlistId" (e.g. "-206614096_32").
  function findPlaylistInDOMByTitle(title, excludeIds) {
    if (!title) return null;
    const wanted = title.trim().toLowerCase();
    for (const cell of document.querySelectorAll('[data-testid="MusicPlaylistItem_Cell"][data-id]')) {
      const id = cell.getAttribute('data-id');
      if (excludeIds && excludeIds.has(id)) continue; // pre-dates this creation — never a match
      const cellTitle = cell.querySelector('[data-testid="MusicPlaylistItem_Title"]')?.textContent?.trim().toLowerCase() || '';
      if (cellTitle === wanted) {
        const m = id?.match(/^([-\d]+)_(\d+)$/);
        if (m) return { ownerId: m[1], playlistId: parseInt(m[2]) };
      }
    }
    return null;
  }

  // Fallback: parse playlist ID from network response text.
  function parsePlaylistIdFromResponse(responseText, title) {
    const ownerMatch = location.href.match(/audios(-?\d+)/);
    const ownerId = ownerMatch ? ownerMatch[1] : String(window.vk?.id || '');
    try {
      const data = JSON.parse(responseText);
      const p1 = data?.payload?.[1];
      // Look for a key named "id", "playlist_id", or similar first
      const findById = (v, depth = 0) => {
        if (depth > 5 || !v || typeof v !== 'object') return null;
        const matchesTitle = [v.title, v.name].some(value =>
          typeof value === 'string' && value.trim().toLowerCase() === title.trim().toLowerCase()
        );
        const id = Number(v.playlist_id ?? v.id);
        if (matchesTitle && Number.isInteger(id) && id > 0 &&
            (v.owner_id == null || String(v.owner_id) === ownerId)) return id;
        for (const val of Object.values(v)) {
          const found = findById(val, depth + 1);
          if (found) return found;
        }
        return null;
      };
      const playlistId = findById(p1);
      if (playlistId) return { playlistId, ownerId };
    } catch {}
    // No blind "grab the first DOM cell" fallback here — that cell could be
    // any pre-existing playlist. Let the caller fall through to
    // findPlaylistInDOMByTitle(title, preExistingIds) instead, which at
    // least checks the title and excludes playlists that predate creation.
    return null;
  }

  // ─── Get recent audio IDs from page DOM ────────────────────────────────────────
  function getRecentAudioIdsFromDOM(count) {
    const ids = [];
    const seen = new Set();

    // VK audio rows: .audio_row[data-full-id="ownerId_audioId"]
    for (const el of document.querySelectorAll('[data-full-id]')) {
      const id = el.dataset.fullId;
      if (!id || seen.has(id)) continue;
      // Skip: system/fake IDs starting with -200
      const [ownerId] = id.split('_');
      if (ownerId.startsWith('-200')) continue;
      seen.add(id);
      ids.push(id);
      if (ids.length >= count) break;
    }

    // Fallback: audio links /audio{owner}_{id}
    if (!ids.length) {
      for (const link of document.querySelectorAll('a[href^="/audio"]')) {
        const m = link.href.match(/\/audio(-?\d+)_(\d+)/);
        if (!m || m[1].startsWith('-200')) continue;
        const id = `${m[1]}_${m[2]}`;
        if (!seen.has(id)) { seen.add(id); ids.push(id); }
        if (ids.length >= count) break;
      }
    }

    return ids;
  }

  // ─── al_audio.php direct call (uses captured hashes) ──────────────────────────
  async function callAlAudio(act, params) {
    const hash = window.__vmuHashes[act] || window.__vmuHashes._page || getPageHashFromDOM();
    if (!hash) throw new Error('Хэш не найден');
    const body = new URLSearchParams({ act, al: '1', hash, ...params });
    const res = await origFetch('/al_audio.php', { method: 'POST', body, headers: { 'X-Requested-With': 'XMLHttpRequest' } });
    const text = await res.text();
    return JSON.parse(text);
  }

  function getPageHashFromDOM() {
    for (const s of document.querySelectorAll('script:not([src])')) {
      const m = s.textContent.match(/"hash"\s*:\s*"([a-zA-Z0-9_\-]{30,70})"/);
      if (m) return m[1];
    }
    return null;
  }

  // ─── Helpers ───────────────────────────────────────────────────────────────────
  function setVal(el, value) {
    // Works for both React and old VK inputs
    const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
    if (setter) setter.call(el, value); else el.value = value;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }

  function waitForEl(selector, timeout) {
    return new Promise(resolve => {
      const el = document.querySelector(selector);
      if (el) { resolve(el); return; }
      const obs = new MutationObserver(() => {
        const found = document.querySelector(selector);
        if (found) { obs.disconnect(); resolve(found); }
      });
      obs.observe(document.body, { childList: true, subtree: true });
      setTimeout(() => { obs.disconnect(); resolve(null); }, timeout);
    });
  }

  // ─── Cover upload via direct file-input assignment ──────────────────────────────
  // .ape_cover's "redesigned" markup (ape_cover_redesigned) only mounts an
  // actual <input type=file> (inside a <label>, native label-activation —
  // clicking it never goes through the input's own JS-visible .click(),
  // which is why the old click-and-intercept-HTMLInputElement.prototype.click
  // approach silently timed out) when the cover slot is EMPTY. With a cover
  // already set, that slot instead shows the image + its own delete ("x")
  // button and no input exists yet — clicking the thumbnail itself does
  // nothing (verified live). So: use the input directly if present, else
  // click the delete button first and wait for the input to mount.
  function injectCoverFile(coverFile) {
    const editor = getEditPlaylistBox();
    const coverEl = (editor || document).querySelector('.ape_cover');
    if (!coverEl) { window.postMessage({ type: 'VK_COVER_DONE', ok: false, error: 'ape_cover не найден' }, '*'); return; }

    const setFile = input => {
      // Snapshot every button that already looks like a crop-confirm button
      // BEFORE the change event fires — verified live: our own generated
      // covers are always pre-cropped to exactly 1000×1000, so VK never
      // shows a real crop popup for them, and findCropSaveBtn's own
      // last-resort tier ("any visible 'Сохранить' inside a popup/box")
      // then matches the PLAYLIST EDIT DIALOG'S OWN Save button instead —
      // that dialog sits inside .box_layout too. Without this exclusion,
      // watchCropAndConfirm clicked that button ~400ms after setting the
      // cover, silently closing/saving the whole edit dialog as a side
      // effect of "set a cover" — exactly the flaky "иногда не грузится"
      // behavior this fixes.
      const preExisting = new Set(findCropSaveBtnCandidates());
      const dt = new DataTransfer();
      dt.items.add(coverFile);
      input.files = dt.files;
      input.dispatchEvent(new Event('change', { bubbles: true }));
      watchCropAndConfirm(preExisting);
    };

    const existingInput = coverEl.querySelector('input[type="file"]');
    if (existingInput) { setFile(existingInput); return; }

    const deleteBtn = coverEl.querySelector('button');
    if (!deleteBtn) { window.postMessage({ type: 'VK_COVER_DONE', ok: false, error: 'кнопка удаления обложки не найдена' }, '*'); return; }
    deleteBtn.click();

    let tries = 0;
    const waitT = setInterval(() => {
      const input = (editor || document).querySelector('.ape_cover input[type="file"]');
      if (input) { clearInterval(waitT); setFile(input); return; }
      if (++tries >= 20) { clearInterval(waitT); window.postMessage({ type: 'VK_COVER_DONE', ok: false, error: 'input не появился после удаления обложки' }, '*'); }
    }, 200);
  }

  function watchCropAndConfirm(excludeBtns) {
    // Every cover this extension ever generates (the auto-playlist cover and
    // the "Обложка с текстом" editor's canvas alike) is composited to
    // exactly 1000×1000 — verified live: VK never shows a real crop popup
    // for an already-square image, so the "found nothing new, give up"
    // branch below is really the NORMAL path, not a timeout. It used to be
    // 25×400ms (10s) "just in case", which meant a needless 10-second hang
    // on every single cover apply; short enough now to stay responsive
    // while still giving a genuine (if unseen in practice) crop popup a
    // couple of seconds to mount.
    let n = 0;
    const t = setInterval(() => {
      const btn = findCropSaveBtn(excludeBtns);
      if (btn) { btn.click(); clearInterval(t); setTimeout(() => window.postMessage({ type: 'VK_COVER_DONE', ok: true }, '*'), 2000); return; }
      if (++n >= 6) { clearInterval(t); window.postMessage({ type: 'VK_COVER_DONE', ok: true }, '*'); }
    }, 400);
  }

  // ─── Monitor <audio> element src for resolved CDN URLs ────────────────────────
  (function () {
    function watchAudio(el) {
      new MutationObserver(() => {
        const src = el.src;
        if (src && !src.includes('audio_api_unavailable') && src.startsWith('http')) {
          window.postMessage({ type: 'VKD_AUDIO_SRC', src }, '*');
        }
      }).observe(el, { attributes: true, attributeFilter: ['src'] });
    }
    const dObs = new MutationObserver(muts => {
      for (const m of muts) for (const n of m.addedNodes) {
        if (n.nodeName === 'AUDIO') watchAudio(n);
        // Leaf nodes (text, empty elements) have nothing to search; for the
        // rest getElementsByTagName is a tag-indexed lookup that doesn't
        // build a static NodeList per added node like querySelectorAll —
        // this runs for every node VK adds anywhere on the page.
        else if (n.firstElementChild) {
          const found = n.getElementsByTagName('audio');
          for (let i = 0; i < found.length; i++) watchAudio(found[i]);
        }
      }
    });
    const start = () => {
      document.querySelectorAll('audio').forEach(watchAudio);
      dObs.observe(document.documentElement, { childList: true, subtree: true });
    };
    document.readyState === 'loading' ? document.addEventListener('DOMContentLoaded', start) : start();
  })();

  // ─── Audio FX: 10-band graphic EQ + compressor + AudioWorklet lookahead
  // limiter on VK's <audio> playback ─────────────────────────────────────────
  // createMediaElementSource() can only ever be called once per <audio> element
  // (throws InvalidStateError on a second call) and permanently reroutes that
  // element's output through the Web Audio graph — so the graph is only built
  // the first time the feature is turned on, and "disabling" it afterwards
  // means driving the same node to neutral (unity gain, 0dB EQ, no reduction)
  // rather than tearing anything down.
  //
  // ALL processing — EQ, compressor and limiter, in a user-selectable order
  // (fx.chainOrder) — lives inside the single 'vmu-limiter' worklet node from
  // limiter-worklet.js. The EQ moved in there from native BiquadFilterNodes so
  // reordering never has to splice the Web Audio graph (glitch-free, and lets
  // the EQ sit between the two dynamics stages); band gain/frequency travel
  // as AudioParams band0..band9 / freq0..freq9.
  (function () {
    const EQ_FREQS = [31, 62, 125, 250, 500, 1000, 2000, 4000, 8000, 16000];

    let ctx = null;
    // Independent bypass switches for the worklet's three stages —
    // limiterEnabled drives the `enabled` param (limiter stage), compEnabled
    // the compressor stage, eqEnabled the EQ stage. Any combination.
    let limiterEnabled = false;
    let compEnabled = false;
    let eqEnabled = false;
    let meteringActive = false; // transient — true only while content.js's Метринг tab is the open tab
    let workletUrl = null;
    let workletReady = null; // Promise<void>, resolves once audioWorklet.addModule() completes
    let lastMeterDb = 0;
    let lastInputPeakDb = null;
    let lastTruePeakDb = null;
    let lastMomentaryLufs = null, lastShortTermLufs = null, lastIntegratedLufs = null, lastLra = null;
    let lastAutoGainTrimDb = null;
    let lastLimMeterDb = 0;
    const fx = {
      threshold: -3, ratio: 4, inputGain: 0, outputGain: 0, attack: 3, release: 250,
      knee: 0, ceiling: -0.3, ceilingR: -0.3, limRelease: 50, limGain: 0, style: 3, autoRelease: false,
      truePeakMode: false, autoGain: false, oversampling: 1, processingMode: 0, chainOrder: 0,
      bands: EQ_FREQS.map(f => ({ freq: f, gain: 0, q: 1.41 })),
    };
    const graphs = new WeakMap(); // audioEl -> { limiter }
    const attachedEls = new Set();

    function ensureCtx() {
      if (!ctx) ctx = new (window.AudioContext || window.webkitAudioContext)();
      if (ctx.state === 'suspended') ctx.resume().catch(() => {});
      return ctx;
    }

    function ensureWorklet() {
      const c = ensureCtx();
      if (!workletReady) {
        workletReady = workletUrl
          ? c.audioWorklet.addModule(workletUrl)
          : Promise.reject(new Error('limiter worklet URL not received yet'));
        workletReady.catch(err => trace('[audiofx] worklet load failed', err && err.message));
      }
      return workletReady;
    }

    function setParam(node, name, value) {
      const p = node.parameters.get(name);
      if (p) p.value = value;
    }

    function applyToGraph(g) {
      const lim = g.limiter;
      setParam(lim, 'enabled', limiterEnabled ? 1 : 0);
      setParam(lim, 'compEnabled', compEnabled ? 1 : 0);
      setParam(lim, 'eqEnabled', eqEnabled ? 1 : 0);
      setParam(lim, 'chainOrder', fx.chainOrder);
      fx.bands.forEach((b, i) => {
        setParam(lim, 'band' + i, b.gain || 0);
        setParam(lim, 'freq' + i, b.freq || EQ_FREQS[i]);
        setParam(lim, 'q' + i, b.q || 1.41);
      });
      setParam(lim, 'threshold', fx.threshold);
      setParam(lim, 'ratio', fx.ratio);
      setParam(lim, 'attack', fx.attack);
      setParam(lim, 'release', fx.release);
      setParam(lim, 'knee', fx.knee);
      setParam(lim, 'ceiling', fx.ceiling);
      setParam(lim, 'ceilingR', fx.ceilingR);
      setParam(lim, 'limRelease', fx.limRelease);
      setParam(lim, 'limGain', fx.limGain);
      setParam(lim, 'inputGain', fx.inputGain);
      setParam(lim, 'outputGain', fx.outputGain);
      setParam(lim, 'style', fx.style);
      setParam(lim, 'autoRelease', fx.autoRelease ? 1 : 0);
      setParam(lim, 'truePeakMode', fx.truePeakMode ? 1 : 0);
      setParam(lim, 'oversampling', fx.oversampling);
      setParam(lim, 'meteringActive', meteringActive ? 1 : 0);
      setParam(lim, 'autoGain', fx.autoGain ? 1 : 0);
      setParam(lim, 'processingMode', fx.processingMode);
    }

    function applyToAll() {
      for (const el of attachedEls) {
        const g = graphs.get(el);
        if (g) applyToGraph(g);
      }
    }

    async function buildGraph(el) {
      const c = ensureCtx();
      await ensureWorklet();
      const source = c.createMediaElementSource(el);
      // The whole chain (EQ/comp/limiter, reorderable) lives inside the one
      // worklet node — see the block comment above.
      const limiter = new AudioWorkletNode(c, 'vmu-limiter');
      limiter.port.onmessage = e => {
        if (e.data && e.data.type === 'meter') {
          // Nodes are never torn down when a track ends (see the block
          // comment above `attachFx`/`buildGraph`) — VK pauses the old
          // <audio> element but its worklet stays connected and keeps
          // reporting forever. Without this guard, a stale node's near-
          // silent reports and the current track's real ones would both land
          // in content.js's single shared meter state and stomp on each
          // other, making the live meters flicker/jump unpredictably.
          if (el !== lastAudioEl) return;
          lastMeterDb = e.data.reductionDb;
          lastLimMeterDb = e.data.limReductionDb;
          lastInputPeakDb = e.data.inputPeakDb;
          lastTruePeakDb = e.data.truePeakDb;
          lastMomentaryLufs = e.data.momentaryLufs;
          lastShortTermLufs = e.data.shortTermLufs;
          lastIntegratedLufs = e.data.integratedLufs;
          lastLra = e.data.lra;
          lastAutoGainTrimDb = e.data.autoGainTrimDb;
          window.postMessage({
            type: 'VMU_AUDIOFX_METER',
            reductionDb: lastMeterDb, limReductionDb: lastLimMeterDb,
            inputPeakDb: lastInputPeakDb, truePeakDb: lastTruePeakDb,
            momentaryLufs: lastMomentaryLufs, shortTermLufs: lastShortTermLufs,
            integratedLufs: lastIntegratedLufs, lra: lastLra,
            autoGainTrimDb: lastAutoGainTrimDb,
          }, '*');
        }
      };

      source.connect(limiter);
      limiter.connect(c.destination);

      return { limiter };
    }

    function attachFx(el) {
      if (!el || el.__vmuFxAttached) return;
      el.__vmuFxAttached = true;
      buildGraph(el).then(g => {
        graphs.set(el, g);
        attachedEls.add(el);
        applyToGraph(g);
      }).catch(err => {
        el.__vmuFxAttached = false; // allow a retry on the next play() call
        trace('[audiofx] attach failed', err && err.message);
      });
    }

    // Whether the worklet graph needs to be attached at all — not just the
    // three stage toggles: Input/Output trim and the metering readouts are
    // chain-independent features and must work even with EQ/comp/limiter all
    // off, so a non-neutral gain or an open Метринг tab also count as "in use".
    function fxNeeded() {
      return limiterEnabled || compEnabled || eqEnabled || meteringActive
        || fx.inputGain !== 0 || fx.outputGain !== 0;
    }

    // VK never appends its <audio> element to the document — confirmed live:
    // playback runs off a blob: URL on a detached HTMLAudioElement
    // (el.isConnected === false), a new one per track. A MutationObserver on
    // the DOM tree (the usual way to catch <audio> insertion) therefore never
    // fires. Patching play() catches the element regardless of DOM presence —
    // it's called every time a track starts, and again on resume for the
    // same (already-attached) element, where attachFx() is just a no-op.
    let lastAudioEl = null;
    const origPlay = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function (...args) {
      lastAudioEl = this;
      // __vmuSkipFx: the preview-swap overlay when its CDN refused CORS — a
      // MediaElementSource on such a source outputs pure silence.
      if (fxNeeded() && !this.__vmuSkipFx) attachFx(this);
      return origPlay.apply(this, args);
    };

    window.addEventListener('message', e => {
      if (e.source !== window || !e.data) return;
      if (e.data.type === 'VMU_AUDIOFX_WORKLET_URL') {
        workletUrl = e.data.url;
        return;
      }
      if (e.data.type === 'VMU_AUDIOFX_METERING_ACTIVE') {
        const wasNeeded = fxNeeded();
        meteringActive = !!e.data.active;
        if (fxNeeded() && !wasNeeded && lastAudioEl) attachFx(lastAudioEl);
        applyToAll();
        return;
      }
      if (e.data.type === 'VMU_AUDIOFX_RESET_LUFS') {
        for (const el of attachedEls) {
          const g = graphs.get(el);
          if (g) g.limiter.port.postMessage({ type: 'resetLufs' });
        }
        return;
      }
      if (e.data.type !== 'VMU_AUDIOFX_SET') return;
      const wasActive = fxNeeded();
      limiterEnabled = !!e.data.limiterEnabled;
      compEnabled = !!e.data.compEnabled;
      eqEnabled = !!e.data.eqEnabled;
      fx.threshold = Number(e.data.threshold) || 0;
      fx.ratio = Math.max(1, Number(e.data.ratio) || 1);
      fx.inputGain = Number(e.data.inputGain) || 0;
      fx.outputGain = Number(e.data.outputGain) || 0;
      fx.attack = Math.max(0, Number(e.data.attack) || 0);
      fx.release = Math.max(0, Number(e.data.release) || 0);
      fx.knee = Math.max(0, Number(e.data.knee) || 0);
      fx.ceiling = Number(e.data.ceiling) || 0;
      fx.ceilingR = Number(e.data.ceilingR) || 0;
      const limRel = Number(e.data.limRelease);
      fx.limRelease = isFinite(limRel) && limRel > 0 ? limRel : 50;
      fx.limGain = Number(e.data.limGain) || 0;
      fx.style = Math.max(0, Math.min(6, Math.round(Number(e.data.style)) || 0));
      fx.autoRelease = !!e.data.autoRelease;
      fx.truePeakMode = !!e.data.truePeak;
      fx.oversampling = Math.max(0, Math.min(3, Math.round(Number(e.data.oversampling)) || 0));
      fx.autoGain = !!e.data.autoGain;
      fx.processingMode = Math.max(0, Math.min(2, Math.round(Number(e.data.processingMode)) || 0));
      fx.chainOrder = Math.max(0, Math.min(5, Math.round(Number(e.data.chainOrder)) || 0));
      // Accepts the current {freq,gain,q} shape, the earlier {freq,gain}
      // shape (pre-width-drag), and the original plain-number shape
      // (pre-parametric EQ) — so an in-flight content.js from before either
      // change can't send a payload this side can't parse.
      if (Array.isArray(e.data.bands)) {
        fx.bands = e.data.bands.map((b, i) => (b && typeof b === 'object')
          ? { freq: Number(b.freq) || EQ_FREQS[i], gain: Number(b.gain) || 0, q: Number(b.q) > 0 ? Number(b.q) : 1.41 }
          : { freq: EQ_FREQS[i], gain: Number(b) || 0, q: 1.41 });
      }

      // Attach to whatever's already playing right away, instead of waiting
      // for the next play()/track change, so toggling any switch (or dialing
      // in a non-zero Input/Output trim) takes effect immediately on the
      // current track.
      if (fxNeeded() && !wasActive && lastAudioEl) attachFx(lastAudioEl);
      applyToAll();
    });
  })();

  // ─── Preview-track swap ────────────────────────────────────────────────────
  // Some tracks VK serves are copyright-restricted previews (a short clip,
  // flagged in VK's own UI with a small "i" badge —
  // [data-testid="audioplayeraudioinfo-titleNoticeIcon"] inside the global
  // mini-player's [data-testid="AudioPlayerBlock_AudioMedia"], confirmed live
  // against VK's build in 2026-11; it's the one stable anchor across an
  // otherwise fully-hashed vkit-* class tree). If the exact same track (by
  // artist+title) is already uploaded in a community the user picked, this
  // swaps the player over to that copy instead — reading/writing
  // window.ap._currentAudio directly rather than touching _playlistQueue, so
  // the current shuffle/queue order is untouched: the next track still
  // resolves from the original list.
  (function () {
    const INDEX_KEY = 'vmu_preview_swap_index_v1';
    const INDEX_META_KEY = 'vmu_preview_swap_index_meta_v1';

    let enabled = false;
    let lightVisualizer = true; // throttle VK's equaliser-bars notifications (see installFailGuard)
    let ownerId = null;
    let indexMap = null;
    let indexForOwner = null;

    // Seeded once from whatever content.js last saved — covers the window
    // between this script running and content.js's own config push landing
    // (postMessage isn't queued for a listener that isn't attached yet).
    try {
      const s = JSON.parse(localStorage.getItem('vmu_settings_v2') || 'null');
      if (s) {
        enabled = !!s.previewSwapEnabled;
        lightVisualizer = s.lightVisualizer !== false;
        ownerId = s.previewSwapOwnerId ? Number(s.previewSwapOwnerId) : null;
      }
    } catch {}

    window.addEventListener('message', e => {
      if (e.source !== window || !e.data) return;
      if (e.data.type === 'VKD_PREVIEW_SWAP_CONFIG') {
        enabled = !!e.data.enabled;
        lightVisualizer = e.data.lightVisualizer !== false;
        const newOwnerId = e.data.ownerId ? Number(e.data.ownerId) : null;
        if (newOwnerId !== ownerId) { indexMap = null; indexForOwner = null; }
        ownerId = newOwnerId;
      } else if (e.data.type === 'VKD_BUILD_PREVIEW_INDEX') {
        buildIndex(Number(e.data.ownerId), Array.isArray(e.data.excludePlaylistIds) ? e.data.excludePlaylistIds : []);
      }
    });

    // Pulls one playlist's track ids (paginated, 200/call) so its tracks can
    // be excluded from the index wholesale — e.g. a "без мата"/censored-edit
    // playlist the community keeps alongside the real uploads, which would
    // otherwise be a same-title, same-artist false match for the real thing.
    async function fetchPlaylistTrackIds(targetOwnerId, playlistId) {
      const ids = new Set();
      const CHUNK = 200;
      let total = Infinity;
      for (let off = 0; off < total; off += CHUNK) {
        const page = await vkApiFetch('audio.get', { owner_id: targetOwnerId, playlist_id: playlistId, count: CHUNK, offset: off });
        total = page?.count ?? ids.size;
        const pageItems = page?.items || [];
        for (const it of pageItems) ids.add(it.id);
        if (!pageItems.length) break;
      }
      return ids;
    }

    // ── Cookie-session fallback ────────────────────────────────────────────
    // The web API token (vkApiFetch) is bound to the IP it was issued for.
    // Behind a VPN whose exit IP differs between login.vk.ru and the API
    // host, every API call fails with "access_token was given to another ip
    // address" (verified live: even users.get). al_audio.php rides the page's
    // own cookie session, so it keeps working; it only hands out stream URLs
    // in VK's masked form, undone below with VK's own algorithm (taken from
    // its bundle: the base64 alphabet has '0' and 'O' swapped on purpose, and
    // the shuffle seed is vk.id XOR the op parameter, computed in BigInt).
    const AL_B64 = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMN0PQRSTUVWXYZO123456789+/=';
    function alB64Decode(t) {
      if (!t || t.length % 4 === 1) return false;
      let e, i, o = 0, a = 0, s = '';
      while ((i = t.charAt(a++))) {
        i = AL_B64.indexOf(i);
        if (~i) {
          e = o % 4 ? 64 * e + i : i;
          if (o++ % 4) s += String.fromCharCode(255 & e >> (-2 * o & 6));
        }
      }
      return s;
    }
    function alShuffle(t, seed) {
      const n = t.length;
      if (!n) return t;
      const order = Array(n);
      const w = BigInt(n);
      let v = BigInt(seed);
      if (v < 0n) v = -v;
      for (let k = n - 1; k >= 0; k--) {
        v = (w * BigInt(k + 1) ^ v + BigInt(k)) % w;
        order[k] = Number(v);
      }
      const arr = t.split('');
      for (let k = 1; k < n; k++) arr[k] = arr.splice(order[n - 1 - k], 1, arr[k])[0];
      return arr.join('');
    }
    const AL_OPS = {
      v: t => t.split('').reverse().join(''),
      r: (t, b) => {
        const arr = t.split('');
        const w = AL_B64 + AL_B64;
        for (let k = arr.length, y; k--;) { y = w.indexOf(arr[k]); if (~y) arr[k] = w.substr(y - b, 1); }
        return arr.join('');
      },
      s: alShuffle,
      i: (t, b) => alShuffle(t, BigInt((window.vk && window.vk.id) || 0) ^ BigInt(parseInt(b, 10) || 0)),
      x: (t, b) => { const c = b.charCodeAt(0); return t.split('').map(ch => String.fromCharCode(ch.charCodeAt(0) ^ c)).join(''); },
    };
    function alUnmaskUrl(url) {
      if (!url || !~url.indexOf('audio_api_unavailable')) return url;
      const p = url.split('?extra=')[1].split('#');
      let ops = p[1] === '' ? '' : alB64Decode(p[1]);
      let cur = alB64Decode(p[0]);
      if (typeof ops !== 'string' || !cur) return url;
      ops = ops ? ops.split('\t') : [];
      for (let s = ops.length; s--;) {
        const args = ops[s].split('\v');
        const name = args.splice(0, 1, cur)[0];
        if (!AL_OPS[name]) return url;
        cur = AL_OPS[name].apply(null, args);
      }
      return cur && cur.substr(0, 4) === 'http' ? cur : url;
    }

    // Row field 13 is "h0/h1/h2/h3/h4/h5/h6"; reload_audios wants h2 and h5.
    function alRowHash(row) {
      const h = String(row[13] || '').split('/');
      return (h[2] && h[5]) ? h[2] + '_' + h[5] : '';
    }

    async function buildIndexViaWeb(targetOwnerId, excludePlaylistIds) {
      const excludedIds = new Set();
      for (const plId of (excludePlaylistIds || [])) {
        try {
          const rows = await alLoadSection(targetOwnerId, plId);
          rows.forEach(r => excludedIds.add(r[0]));
        } catch (err) {
          console.warn('[vmu] preview-swap: failed reading exclude playlist (web)', plId, err);
        }
      }
      const rows = await alLoadSection(targetOwnerId, -1, (loaded, total) => {
        window.postMessage({ type: 'VKD_PREVIEW_INDEX_PROGRESS', loaded, total }, '*');
      });
      const items = [];
      for (const r of rows) {
        if (excludedIds.has(r[0])) continue;
        items.push({ id: r[0], ownerId: r[1], accessKey: '', title: decodeEntities(r[3]), artist: decodeEntities(r[4]), duration: r[5] || 0, hash: alRowHash(r) });
      }
      return items;
    }

    // id -> hash for rows fetched on demand, when an indexed hash went stale.
    const webHashes = new Map();
    let webHashesLoading = null;
    function refreshWebHashes(targetOwnerId) {
      if (!webHashesLoading) {
        webHashesLoading = alLoadSection(targetOwnerId, -1)
          .then(rows => { for (const r of rows) webHashes.set(r[1] + '_' + r[0], alRowHash(r)); })
          .finally(() => { webHashesLoading = null; });
      }
      return webHashesLoading;
    }

    async function resolveStreamUrlViaWeb(match) {
      const key = match.ownerId + '_' + match.id;
      const tryReload = async hash => {
        const payload = await alAudioPost('reload_audios', { audio_ids: key + (hash ? '_' + hash : '') });
        const row = payload && payload[0] && payload[0][0];
        const url = row && alUnmaskUrl(row[2]);
        return (url && /^https?:\/\//.test(url) && !~url.indexOf('audio_api_unavailable')) ? url : null;
      };
      let url = await tryReload(webHashes.get(key) || match.hash || '');
      if (!url) {
        await refreshWebHashes(match.ownerId);
        url = await tryReload(webHashes.get(key) || '');
      }
      return url;
    }

    // After an "another ip address" failure the API stays off for a while
    // instead of costing a failed round trip on every track.
    let apiBlockedUntil = 0;
    function noteApiFailure(err) {
      if (/another ip|authorization failed|access_token/i.test(String(err && err.message))) apiBlockedUntil = Date.now() + 5 * 60 * 1000;
    }

    async function resolveStreamUrl(match) {
      if (Date.now() >= apiBlockedUntil) {
        try {
          const audios = match.ownerId + '_' + match.id + (match.accessKey ? '_' + match.accessKey : '');
          const resolved = await vkApiFetch('audio.getById', { audios });
          const url = resolved && resolved[0] && resolved[0].url;
          if (url) return url;
        } catch (err) {
          noteApiFailure(err);
          console.warn('[vmu] preview-swap: API could not resolve stream url, using the web session —', err && err.message);
        }
      }
      try {
        const t0 = Date.now();
        const url = await resolveStreamUrlViaWeb(match);
        console.info('[vmu] preview-swap: stream url via the web session ' + (url ? 'found' : 'NOT found') + ' in ' + (Date.now() - t0) + ' ms');
        return url;
      } catch (err) {
        console.warn('[vmu] preview-swap: web session could not resolve stream url for', match.ownerId + '_' + match.id, err);
        return null;
      }
    }

    // The index built through the API carries no per-track hashes, so the web
    // route has to load the community's whole list once before it can fetch
    // any stream (~30 requests). Left to the first swap, that took longer than
    // VK needs to give up on the blocked original — the first swap after every
    // page load was lost. So when the API turns out to be unusable (IP-bound
    // token behind a VPN), the list is fetched in the background right after
    // load, long before anything is played.
    async function warmUpWebRoute() {
      if (!enabled || !ownerId) return;
      try { await vkApiFetch('users.get', {}); return; } catch (err) { noteApiFailure(err); }
      if (Date.now() < apiBlockedUntil) {
        const t0 = Date.now();
        try {
          await refreshWebHashes(ownerId);
          console.info('[vmu] preview-swap: web route warmed up in ' + (Date.now() - t0) + ' ms (' + webHashes.size + ' tracks)');
        } catch (err) { console.warn('[vmu] preview-swap: web route warm-up failed', err && err.message); }
      }
    }
    setTimeout(warmUpWebRoute, 2500);

    async function buildIndexViaApi(targetOwnerId, excludePlaylistIds) {
      const CHUNK = 200;
      const items = [];
      let excludedIds = new Set();
      for (const plId of (excludePlaylistIds || [])) {
        try {
          const ids = await fetchPlaylistTrackIds(targetOwnerId, plId);
          ids.forEach(id => excludedIds.add(id));
        } catch (err) {
          // Token problems are not a per-playlist failure — surface them so
          // the whole build can switch to the web session.
          if (/another ip|authorization failed|access_token/i.test(String(err && err.message))) throw err;
          console.warn('[vmu] preview-swap: failed reading exclude playlist', plId, err);
        }
      }
      let total = Infinity;
      for (let off = 0; off < total; off += CHUNK) {
        const page = await vkApiFetch('audio.get', { owner_id: targetOwnerId, count: CHUNK, offset: off });
        total = page?.count ?? items.length;
        const pageItems = page?.items || [];
        for (const it of pageItems) {
          if (excludedIds.has(it.id)) continue;
          items.push({ id: it.id, ownerId: it.owner_id, accessKey: it.access_key || '', title: it.title || '', artist: it.artist || '', duration: it.duration || 0 });
        }
        window.postMessage({ type: 'VKD_PREVIEW_INDEX_PROGRESS', loaded: items.length, total }, '*');
        if (!pageItems.length) break;
      }
      return items;
    }

    async function buildIndex(targetOwnerId, excludePlaylistIds) {
      if (!targetOwnerId) return;
      try {
        let items;
        try {
          items = await buildIndexViaApi(targetOwnerId, excludePlaylistIds);
        } catch (apiErr) {
          noteApiFailure(apiErr);
          console.warn('[vmu] preview-swap: API index build failed, using the web session —', apiErr && apiErr.message);
          items = await buildIndexViaWeb(targetOwnerId, excludePlaylistIds);
        }
        localStorage.setItem(INDEX_KEY, JSON.stringify({ ownerId: targetOwnerId, items }));
        localStorage.setItem(INDEX_META_KEY, JSON.stringify({ ownerId: targetOwnerId, count: items.length, builtAt: Date.now() }));
        // Reset the index cache AND the "already checked, no match" memory of
        // the currently-playing slot — a track that missed before the index
        // existed (or was built for a different owner) deserves one more
        // look against what was just fetched, instead of staying silently
        // skipped until the user replays it.
        if (targetOwnerId === ownerId) { indexMap = null; indexForOwner = null; lastSlotKey = null; }
        window.postMessage({ type: 'VKD_PREVIEW_INDEX_DONE', ok: true, count: items.length }, '*');
      } catch (err) {
        window.postMessage({ type: 'VKD_PREVIEW_INDEX_DONE', ok: false, error: String(err?.message || err) }, '*');
      }
    }

    // Duplicated from content.js' normalizeNamePart/normalizeKey (separate JS
    // worlds, can't share a module) — keep the two in sync if one changes.
    const NAME_TRANSLIT_ALIASES = { intro: 'интро', outro: 'аутро', skit: 'скит' };
    function normalizeNamePart(str) {
      const norm = String(str || '')
        .normalize('NFC')
        .toLowerCase()
        .replace(/ё/g, 'е')
        .replace(/[–—]/g, '-')
        .replace(/[\[\{].*?[\]\}]/g, ' ')
        .replace(/\([^)]*\)\s*$/g, ' ')
        .replace(/[\s(]+(?:feat\.?|ft\.?|featuring|(?:при|с)\s+уч[а-я-]*\.?|уч\.)\s+.*$/i, '')
        .replace(/[«»"'`’]/g, '')
        .replace(/[?!]+\s*$/g, '')
        .replace(/\s+/g, ' ')
        .trim();
      return NAME_TRANSLIT_ALIASES[norm] || norm;
    }
    // A reupload is frequently credited under a transliterated spelling of
    // the same artist name (verified live: VK's own "Гуф умер (feat. Баста)"
    // vs the community's "Гуф умер feat. Баста [vk.com/reuploadunder]" by
    // "Guf" — same person, "ГУФ" vs "Guf") — plain string equality on the
    // artist would never match that, so matching keys primarily on the
    // (much more stable) normalized title, with the artist compared both
    // as-is and through a rough Cyrillic→Latin transliteration in either
    // direction. Not a real linguistic transliterator — just enough to
    // bridge the common "same name, different script" case; a title
    // collision between two unrelated same-named artists this can't tell
    // apart is the accepted tradeoff (same one plmakeMatch/matchByTitleThenArtist
    // already make elsewhere in this extension, for the same reason: formats
    // disagree on artist credits far more than on the title itself).
    const CYR_TO_LAT = { а:'a',б:'b',в:'v',г:'g',д:'d',е:'e',ж:'zh',з:'z',и:'i',й:'y',к:'k',л:'l',м:'m',н:'n',о:'o',п:'p',р:'r',с:'s',т:'t',у:'u',ф:'f',х:'kh',ц:'ts',ч:'ch',ш:'sh',щ:'shch',ъ:'',ы:'y',ь:'',э:'e',ю:'yu',я:'ya' };
    function translit(s) {
      return String(s || '').split('').map(ch => CYR_TO_LAT[ch] ?? ch).join('');
    }
    function artistVariants(artist) {
      const norm = normalizeNamePart(artist);
      const t = translit(norm);
      return t === norm ? [norm] : [norm, t];
    }
    // The same credit is written many ways: "Баста, Гуф" / "Баста и Гуф",
    // "SALUKI feat. FEDUK, FRIENDLY THUG" / "SALUKI, FEDUK & FRIENDLY THUG",
    // "FRIENDLY THUG 52 NGG, Скриптонит" / "FRIENDLY THUG 52 NGG & Скриптонит".
    // Checked live against 755 of the user's tracks: comparing the whole
    // string missed 20 real matches that comparing the individual names found
    // (and lost none). Credits are split into names; two credits match when
    // the first-named artist of either one appears among the other's names.
    function artistNames(artist) {
      return String(artist || '')
        .normalize('NFC')
        .toLowerCase()
        .replace(/ё/g, 'е')
        .replace(/\[.*?\]/g, ' ')
        .replace(/[(){}]/g, ',')
        .split(/\s*[,;&\/]\s*|\s+(?:feat\.?|ft\.?|featuring|x|х|vs\.?|и|при\s+уч\.?)\s+/i)
        .map(s => s.replace(/^(?:feat\.?|ft\.?)\s+/i, '').replace(/\s+/g, ' ').trim())
        .filter(Boolean);
    }
    function artistsMatch(a, b) {
      const na = artistNames(a), nb = artistNames(b);
      if (!na.length || !nb.length) return !na.length && !nb.length;
      const has = (list, name) => {
        const vs = artistVariants(name);
        return list.some(x => artistVariants(x).some(v => vs.includes(v)));
      };
      return has(nb, na[0]) || has(na, nb[0]);
    }

    function ensureIndexMap() {
      if (indexMap && indexForOwner === ownerId) return indexMap;
      indexMap = new Map(); // titleKey -> candidate[]
      indexForOwner = ownerId;
      if (!ownerId) return indexMap;
      try {
        const raw = JSON.parse(localStorage.getItem(INDEX_KEY) || 'null');
        if (raw && raw.ownerId === ownerId && Array.isArray(raw.items)) {
          for (const it of raw.items) {
            const k = normalizeNamePart(it.title);
            if (!k) continue;
            if (!indexMap.has(k)) indexMap.set(k, []);
            indexMap.get(k).push(it);
          }
        }
      } catch {}
      return indexMap;
    }

    function findMatch(artist, title) {
      // VK's own rows may carry HTML entities (&#39; &amp; ...), the index
      // never does — compare both sides entity-free.
      const candidates = ensureIndexMap().get(normalizeNamePart(decodeEntities(title)));
      if (!candidates || !candidates.length) return null;
      const a = decodeEntities(artist);
      return candidates.find(c => artistsMatch(a, c.artist)) || null;
    }

    function getNoticeIcon() {
      return document.querySelector('[data-testid="AudioPlayerBlock_AudioMedia"] [data-testid="audioplayeraudioinfo-titleNoticeIcon"]');
    }

    // Mutating window.ap._currentAudio / _currentPlaylist / _playlistQueue
    // (tried first) either gets silently ignored or replaces the real queue
    // with a disposable one-track "temp" list (confirmed live) — VK's queue
    // bookkeeping is private and too fragile to safely redirect this way.
    // Instead: pause + mute VK's own <audio> element in place (a completely
    // normal operation VK already handles fine) and play our replacement
    // through a separate <audio> element. VK still owns the queue and picks
    // the next track, which is then evaluated for a replacement.
    let nativeAudioEl = null;
    let lastSlotKey = null;
    let overlay = null; // { audioEl, nativeEl, forSlotKey }
    let pendingSwap = null;
    let preloadedNext = null;
    const NEXT_PRELOAD_MAX_AGE = 3 * 60 * 1000;
    let lastIndexMissPost = 0;
    // another VK tab rebuilt the index (it lives in the shared localStorage):
    // drop the in-memory copy so the fresh one is read
    window.addEventListener('storage', e => {
      if (e.key === INDEX_KEY) { indexMap = null; indexForOwner = null; }
    });

    let popRemaining = true, popClockWritten = null;

    const NATIVE_PANEL_SELECTOR = 'section[data-testid="AudioPage_PlayerBlock"]';
    const SEL_PREV = '[data-testid="audio-player-controls-backward-button"]';
    const SEL_PLAY = '[data-testid="audio-player-controls-state-button"]';
    const SEL_NEXT = '[data-testid="audio-player-controls-forward-button"]';
    const SEL_PROGRESS = '[data-testid="audioplayerplaybackbody-progressbar"]';
    const SEL_TITLE = '[data-testid="audioplayeraudioinfo-title"]';
    const SEL_EXTRA = '[data-testid="audioplayeraudioinfo-extra"]';
    const SEL_NOTICE = '[data-testid="audioplayeraudioinfo-titleNoticeIcon"]';
    const SEL_PROGRESSTIME = '[data-testid="audioplayerplaybackbody-progresstime"]';
    const SEL_SHARE = '[data-testid="MusicAudio_Share"]';
    // VK's second player: the drop-down under the mini player in the top bar
    const SEL_POP_BLOCK = '[data-testid="TopPlayerPopup_Block"]';
    const SEL_POP_PLAY = '[data-testid="TopPlayerPopup_StateButton"]';
    const SEL_POP_PROGRESS = '[data-testid="TopPlayerPopup_ProgressBar"]';
    const SEL_POP_TIME = '[data-testid="TopPlayerPopup_ProgressTime"]';
    const SEL_POP_TITLE = '[data-testid="TopPlayerPopup_Title"]';
    const SEL_POP_EXTRA = '[data-testid="TopPlayerPopup_Extra"]';
    const SEL_POP_NOTICE = '[data-testid="TopPlayerPopup_NoticeIcon"]';
    // the timeline the playing track's own row carries (queue and track list)
    const SEL_ROW_PROGRESS = '[data-testid="MusicTrackRow_ProgressBar"]';
    const SWAP_ICON = '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 8h13"/><path d="M15 5l3 3-3 3"/><path d="M19 16H6"/><path d="M9 13l-3 3 3 3"/></svg>';
    const SWAP_ACCENT = '#71aaeb';

    function fmtTime(s) {
      if (!isFinite(s) || s < 0) s = 0;
      const h = Math.floor(s / 3600);
      const m = Math.floor((s % 3600) / 60);
      const sec = Math.floor(s % 60);
      const ss = (sec < 10 ? '0' : '') + sec;
      return h > 0 ? h + ':' + (m < 10 ? '0' : '') + m + ':' + ss : m + ':' + ss;
    }

    // VK renders the player block twice (in-flow + the pinned copy that takes
    // over once the page scrolls. Prefer the one that receives input.
    let _gvn = null, _gvnAt = 0;
    window.addEventListener("scroll", () => { _gvnAt = 0; }, { passive: true });
    window.addEventListener("resize", () => { _gvnAt = 0; });
    function getVisibleNativePanel() {
      const now = performance.now();
      if (_gvn && _gvn.isConnected && now - _gvnAt < 1000) return _gvn;
      const cands = [];
      for (const el of document.querySelectorAll(NATIVE_PANEL_SELECTOR)) {
        const r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0 || r.bottom <= 0 || r.top >= window.innerHeight) continue;
        cands.push({ el, r });
      }
      let pick = null;
      if (cands.length === 1) pick = cands[0].el;
      else if (cands.length > 1) {
        let best = null, bestBottom = -Infinity, seen = null, seenBottom = -Infinity;
        for (const { el, r } of cands) {
          if (r.bottom > bestBottom) { best = el; bestBottom = r.bottom; }
          try {
            const cx = Math.min(Math.max(r.left + r.width / 2, 0), window.innerWidth - 1);
            const cy = Math.min(Math.max(r.top + r.height / 2, 0), window.innerHeight - 1);
            const top = document.elementFromPoint(cx, cy);
            if (top && el.contains(top) && r.bottom > seenBottom) { seen = el; seenBottom = r.bottom; }
          } catch {}
        }
        pick = seen || best;
      }
      pick = pick || document.querySelector(NATIVE_PANEL_SELECTOR);
      _gvn = pick; _gvnAt = now;
      return pick;
    }

    function clickNativeNavButton(dir) {
      const sel = dir === 'next' ? SEL_NEXT : SEL_PREV;
      const native = getVisibleNativePanel();
      const btn = native ? native.querySelector(sel) : document.querySelector(sel);
      if (btn) { btn.click(); return; }
      if (window.ap) {
        const m = dir === 'next' ? 'playNext' : 'playPrev';
        try { if (typeof window.ap[m] === 'function') window.ap[m](); } catch {}
      }
    }

    // The toggle button is a stripped clone of the native share button, so it
    // gets VK's own size / hover / colours.
    function makeSwapButton(native, title, attr, active) {
      const share = native.querySelector(SEL_SHARE);
      const b = share ? share.cloneNode(false) : document.createElement('button');
      b.removeAttribute('data-testid');
      b.removeAttribute('data-vmu-testid');
      b.removeAttribute('id');
      b.setAttribute(attr, '1');
      b.setAttribute('type', 'button');
      // the vmu- class lets content.js' title→tooltip bridge pick the button up
      // (it only acts on vmu- elements) — otherwise the browser's own grey
      // tooltip shows on the copy VK's native block carries
      b.classList.add('vmu-swap-btn');
      b.setAttribute('title', title);
      b.setAttribute('aria-label', title);
      b.innerHTML = SWAP_ICON;
      if (active) b.style.color = SWAP_ACCENT;
      return b;
    }

    // The small player in VK's top bar (shown while the big block is scrolled
    // out of view) shows the community version while it plays. React owns
    // these nodes, so only the data of existing text nodes
    // is changed (never the structure), re-asserted on a timer in case VK
    // rewrites it, and handed back only if it is still our text.
    let topSaved = null; // { root, recs: [{ n, orig, ours }], icon, iconDisplay }
    function applyTopPlayer(match) {
      const root = document.querySelector('[data-testid="TopAudioPlayer_Title"]');
      if (!root || !match) return;
      const nodes = [];
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      while (walker.nextNode()) nodes.push(walker.currentNode);
      if (topSaved && topSaved.root === root && topSaved.match === match && nodes.length === topSaved.recs.length && nodes.every((n, i) => topSaved.recs[i].n === n)) {
        for (const r of topSaved.recs) if (r.n.data !== r.ours) r.n.data = r.ours;
        if (topSaved.icon && topSaved.icon.style.display !== 'none') topSaved.icon.style.display = 'none';
        return;
      }
      if (!nodes.length) return;
      if (topSaved) restoreTopPlayer(); // a previous track's record: undo what is still ours first
      const artist = decodeEntities(match.artist || ''), title = decodeEntities(match.title || '');
      const sep = nodes.findIndex(n => /^\s*[—–-]\s*$/.test(n.data));
      const recs = nodes.map((n, i) => {
        let ours;
        if (sep < 0) ours = i === nodes.length - 1 ? title : n.data;
        else if (i < sep) ours = i === 0 ? artist : '';
        else if (i === sep) ours = n.data;
        else ours = i === nodes.length - 1 ? title : '';
        return { n, orig: n.data, ours };
      });
      const icon = root.querySelector('svg');
      topSaved = { root, recs, icon, iconDisplay: icon ? icon.style.display : '', match };
      for (const r of recs) r.n.data = r.ours;
      if (icon) icon.style.display = 'none';
    }
    function restoreTopPlayer() {
      restoreTopPopup(); // the two always belong to the same track
      const s = topSaved;
      topSaved = null;
      if (!s) return;
      for (const r of s.recs) if (r.n.data === r.ours) r.n.data = r.orig;
      if (s.icon) s.icon.style.display = s.iconDisplay;
    }

    // --- VK's second player: the drop-down under the top-bar mini player ----
    // It is a player in its own right — transport, timeline, clock, title —
    // Both VK players keep their original elements and React handlers.
    // Only presentation values and playback input are routed to the replacement.
    let popSaved = null; // { recs: [{ n, orig, ours }], icon, iconDisplay, match }
    let _pop = null, _popAt = 0;
    function topPopup() {
      const now = performance.now();
      if (_pop && _pop.isConnected && now - _popAt < 400) return _pop;
      _popAt = now;
      _pop = document.querySelector(SEL_POP_BLOCK);
      return _pop;
    }
    // EVERY text node, the blank ones included. Counting only the ones with
    // text in them meant the list changed shape the moment our own text was in
    // (we empty all but one), the record never matched, and it was rebuilt —
    // original back in, ours back over it — on every pass. At tick speed that
    // was the artist flickering; once the observer below answered each write
    // in a microtask it became a loop the page never got out of.
    function popTextNodes(root) {
      const out = [];
      if (!root) return out;
      const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      while (w.nextNode()) out.push(w.currentNode);
      return out;
    }
    // all of the text goes into the first node that carries any and the rest
    // are emptied: VK splits «Artist feat. Someone» across links and separators
    function popRecs(nodes, text, origOf) {
      let first = nodes.findIndex(n => n.data.trim());
      if (first < 0) first = 0;
      return nodes.map((n, i) => ({ n, orig: origOf(n), ours: i === first ? text : '' }));
    }
    function writePop(recs, icon) {
      for (const r of recs) if (r.n.data !== r.ours) r.n.data = r.ours;
      if (icon && icon.style.display !== 'none') icon.style.display = 'none';
      // our own writes must not come back to us through the observer
      if (popObs) popObs.takeRecords();
    }
    function applyTopPopup(match) {
      const box = topPopup();
      if (!box || !match) return;
      const titleEl = box.querySelector(SEL_POP_TITLE);
      const extraEl = box.querySelector(SEL_POP_EXTRA);
      const tNodes = popTextNodes(titleEl), eNodes = popTextNodes(extraEl);
      if (!tNodes.length) return;
      const icon = box.querySelector(SEL_POP_NOTICE);
      const nodes = tNodes.concat(eNodes);
      // the same track in the same nodes: only re-assert what VK has rewritten
      if (popSaved && popSaved.match === match && popSaved.recs.length === nodes.length
        && popSaved.recs.every((r, i) => r.n === nodes[i])) {
        writePop(popSaved.recs, icon);
        return;
      }
      // A new record. VK may not have re-rendered since we last wrote, so a
      // node still holding our own text keeps the original it had — our text
      // must never be recorded as «the original» and handed back later.
      const prev = popSaved;
      const origOf = n => {
        if (prev) { const r = prev.recs.find(p => p.n === n); if (r && n.data === r.ours) return r.orig; }
        return n.data;
      };
      if (prev && prev.icon && prev.icon !== icon) prev.icon.style.display = prev.iconDisplay;
      const recs = popRecs(tNodes, decodeEntities(match.title || ''), origOf)
        .concat(popRecs(eNodes, decodeEntities(match.artist || ''), origOf));
      const iconDisplay = prev && prev.icon === icon ? prev.iconDisplay : (icon ? icon.style.display : '');
      popSaved = { recs, icon, iconDisplay, match };
      watchPopup(box);
      writePop(recs, icon);
    }
    // VK re-renders the drop-down while it plays (its own clock alone brings a
    // render a second) and every render puts the original's name back. Waiting
    // for the next tick to answer is a quarter of a second of VK's text on
    // screen — plainly visible. The observer answers before the next frame is
    // painted instead, and never inside its own callback: a write answered
    // synchronously there can chain through microtasks without the page ever
    // getting a frame in between, which is a hang, not a flicker.
    let popObs = null, popRaf = 0;
    function watchPopup(box) {
      if (popObs) popObs.disconnect();
      popObs = new MutationObserver(() => {
        if (popRaf) return;
        popRaf = requestAnimationFrame(() => {
          popRaf = 0;
          if (!overlay || overlay.mode !== 'community' || !popSaved) return;
          updateTopPopup();
        });
      });
      const opt = { characterData: true, childList: true, subtree: true };
      for (const sel of [SEL_POP_TITLE, SEL_POP_EXTRA, SEL_POP_TIME]) {
        const el = box.querySelector(sel);
        if (el) popObs.observe(el, opt);
      }
    }
    function restoreTopPopup() {
      if (popObs) { popObs.disconnect(); popObs = null; }
      if (popRaf) { cancelAnimationFrame(popRaf); popRaf = 0; }
      popClockWritten = null;
      const s = popSaved;
      popSaved = null;
      if (!s) return;
      for (const r of s.recs) if (r.n.data === r.ours) r.n.data = r.orig;
      if (s.icon) s.icon.style.display = s.iconDisplay;
    }
    // the name, the timeline and the clock of the drop-down, from the overlay
    function updateTopPopup() {
      if (!overlay || overlay.mode !== 'community') return;
      const box = topPopup();
      if (!box) return;
      applyTopPopup(overlay.match);
      const a = overlay.audioEl, cur = a.currentTime, dur = a.duration;
      const bar = box.querySelector(SEL_POP_PROGRESS);
      if (bar && isFinite(dur) && dur > 0) {
        const fills = bar.querySelectorAll('div[style*="width"]');
        if (fills[0] && fills[0].style.width !== '100%') fills[0].style.width = '100%'; // buffered
        if (fills[1]) fills[1].style.width = (cur / dur * 100) + '%';                   // played
      }
      const t = box.querySelector(SEL_POP_TIME);
      const n = t && popTextNodes(t).find(x => x.data.trim());
      if (n) {
        // Anything in there that is not what we wrote came from VK — that is
        // the user having clicked the clock, and its sign says which of the
        // two VK switched to. (It no longer tells ap about the choice at all.)
        const shown = n.data.trim();
        if (shown !== popClockWritten && /^-?\d+:\d\d/.test(shown)) popRemaining = shown.charAt(0) === '-';
        const txt = popRemaining && isFinite(dur) && dur > 0 ? '-' + fmtTime(Math.max(0, dur - cur)) : fmtTime(cur);
        if (n.data !== txt) { n.data = txt; if (popObs) popObs.takeRecords(); }
        popClockWritten = txt;
      }
    }

    // The row of the track that is playing draws a timeline of its own, in the
    // queue and in the track list alike, and it was left showing the muted
    // original: standing still at nought while the community version played.
    function updateRowBars() {
      if (!overlay || overlay.mode !== 'community') return;
      const a = overlay.audioEl, dur = a.duration;
      if (!isFinite(dur) || dur <= 0) return;
      const slot = currentSlotKey();
      const pct = (a.currentTime / dur * 100) + '%';
      for (const bar of document.querySelectorAll(SEL_ROW_PROGRESS)) {
        const row = bar.closest('[data-audio-id]');
        if (!row || row.getAttribute('data-audio-id') !== slot) continue;
        const fills = bar.querySelectorAll('div[style*="width"]');
        if (fills[0] && fills[0].style.width !== '100%') fills[0].style.width = '100%'; // buffered
        if (fills[1] && fills[1].style.width !== pct) fills[1].style.width = pct;       // played
      }
    }
    // the bar under the pointer, if it is one the swap is in charge of
    function swapSeekBar(t) {
      if (!t || !t.closest) return null;
      const playerBar = t.closest(SEL_PROGRESS + "," + SEL_POP_PROGRESS);
      if (playerBar) return playerBar;
      const bar = t.closest(SEL_ROW_PROGRESS);
      if (!bar) return null;
      const row = bar.closest('[data-audio-id]');
      return row && row.getAttribute('data-audio-id') === currentSlotKey() ? bar : null;
    }

    // VK's volume (0..1, 0 = muted) drives the overlay, whoever changed it
    function followVkVolume() {
      if (!overlay) return;
      const ap = window.ap;
      if (!ap || typeof ap.getVolume !== 'function') return;
      let v;
      try { v = ap.getVolume(); } catch { return; }
      if (typeof v !== 'number' || !isFinite(v)) return;
      v = Math.min(1, Math.max(0, v));
      const a = overlay.audioEl;
      if (Math.abs(a.volume - v) > 0.002) { try { a.volume = v; } catch {} }
      if (a.muted) a.muted = false;
    }

    const nativePanelValues = new Map();

    // VK can rewrite these values during rendering. Restore only values
    // that still belong to us, and retain the last value written by VK.
    function writeNativePanelValue(node, key, value, read, write) {
      const current = read(node, key);
      const previous = nativePanelValues.get(node);
      if (!previous && current === value) return;
      const original = previous && previous.value === current ? previous.original : current;
      nativePanelValues.set(node, { key, value, original, read, write });
      if (current !== value) write(node, key, value);
    }

    function restoreNativePanel() {
      for (const [node, { key, value, original, read, write }] of nativePanelValues) {
        if (node.isConnected && read(node, key) === value) write(node, key, original);
      }
      nativePanelValues.clear();
    }

    const readPanelText = node => node.data;
    const writePanelText = (node, key, value) => { node.data = value; };
    const readPanelStyle = (node, key) => node.style[key];
    const writePanelStyle = (node, key, value) => { node.style[key] = value; };

    function updateNativePanel() {
      const { audioEl, match } = overlay;
      const { currentTime, duration } = audioEl;
      for (const [node] of nativePanelValues) {
        if (!node.isConnected) nativePanelValues.delete(node);
      }
      for (const panel of document.querySelectorAll(NATIVE_PANEL_SELECTOR)) {
        for (const [selector, label] of [[SEL_TITLE, match.title], [SEL_EXTRA, match.artist]]) {
          const nodes = popTextNodes(panel.querySelector(selector));
          const first = nodes.find(node => node.data.trim());
          if (!first) continue;
          for (const node of nodes) {
            writeNativePanelValue(node, "data", node === first ? decodeEntities(label || "") : "", readPanelText, writePanelText);
          }
        }
        const badge = panel.querySelector(SEL_NOTICE);
        if (badge) writeNativePanelValue(badge, "display", "none", readPanelStyle, writePanelStyle);
        const clock = popTextNodes(panel.querySelector(SEL_PROGRESSTIME)).find(node => /^-?\d+:\d\d(?::\d\d)?$/.test(node.data.trim()));
        const bar = panel.querySelector(SEL_PROGRESS);
        if (!(duration > 0 && Number.isFinite(duration))) continue;
        if (clock) {
          const remaining = clock.data.trim().startsWith("-");
          const time = remaining ? "-" + fmtTime(duration - currentTime) : fmtTime(currentTime);
          writeNativePanelValue(clock, "data", time, readPanelText, writePanelText);
        }
        const fills = bar?.querySelectorAll('div[style*="width"]');
        if (fills?.[1]) {
          const percent = Math.max(0, Math.min(100, currentTime / duration * 100));
          const played = Number(percent.toFixed(4)) + "%";
          writeNativePanelValue(fills[1], "width", played, readPanelStyle, writePanelStyle);
        }
      }
    }

    function updatePanel() {
      if (!overlayIsSource()) return;
      followVkVolume();
      updateNativePanel();
      applyTopPlayer(overlay.match);
      updateTopPopup();
      updateRowBars();
      try {
        if (ourMediaMetadata && navigator.mediaSession.metadata !== ourMediaMetadata) navigator.mediaSession.metadata = ourMediaMetadata;
      } catch {}
    }

    // The only extra button selects which stream the native UI controls.
    let nativeSwapTimer = null;
    function ensureNativeSwapButton() {
      if (!overlay || overlay.forSlotKey !== currentSlotKey()) return;
      const native = getVisibleNativePanel();
      const share = native && native.querySelector(SEL_SHARE);
      if (!share || !share.parentNode) return;
      const existing = share.parentNode.querySelector('[data-vmu-swap-native]');
      const title = overlayIsSource() ? 'Включить оригинал' : 'Включить версию сообщества';
      if (existing) {
        if (existing.title !== title) {
          existing.title = title;
          existing.setAttribute('aria-label', title);
        }
        return;
      }
      const b = makeSwapButton(native, title, 'data-vmu-swap-native', true);
      b.addEventListener('click', e => {
        e.stopPropagation();
        e.preventDefault();
        if (overlay?.forSlotKey !== currentSlotKey()) return;
        if (overlayIsSource()) switchToOriginal();
        else if (overlay?.mode === 'original') switchToCommunity();
      }, true);
      share.parentNode.insertBefore(b, share);
    }
    function startNativeSwapButton() {
      if (nativeSwapTimer) clearInterval(nativeSwapTimer);
      ensureNativeSwapButton();
      nativeSwapTimer = setInterval(ensureNativeSwapButton, 300);
    }
    function removeNativeSwapButton() {
      if (nativeSwapTimer) { clearInterval(nativeSwapTimer); nativeSwapTimer = null; }
      document.querySelectorAll('[data-vmu-swap-native]').forEach(n => n.remove());
    }

    function switchToOriginal() {
      if (!overlay || overlay.mode === 'original') return;
      const nat = overlay.nativeEl;
      overlay.mode = 'original';
      if (overlay.keepAlive) { clearInterval(overlay.keepAlive); overlay.keepAlive = null; }
      try { overlay.audioEl.pause(); } catch {}
      restoreNativePanel();
      applyMediaSession(false);
      restoreTopPlayer();
      startNativeSwapButton();
      // The native element cannot simply be resumed: while the community
      // version covered the track VK's player was kept in a «playing» state it
      // was never really in (and for a blocked original its stream had already
      // failed), so play() on the old element produced silence. VK is asked to
      // start the current track afresh instead — with the controller flagged as
      // not playing, its own «play the current audio» path loads it from
      // scratch, exactly as a click on the row does.
      overlay.originalSince = Date.now();
      overlay.origPlayedAt = 0;
      overlay.originalTries = 0;
      overlay.retrying = false;
      // never leave the user in silence: if after a few seconds the original has
      // not moved (and was not paused on purpose), the community version returns
      const ovAtSwitch = overlay;
      setTimeout(() => {
        if (overlay !== ovAtSwitch || ovAtSwitch.mode !== 'original') return;
        let progress = 0, playing = false;
        try { progress = window.ap.getCurrentProgress(); playing = window.ap.isPlaying(); } catch {}
        if (playing && !(progress > 0.001)) {
          console.info('[vmu] preview-swap: the original did not start — back to the community version');
          switchToCommunity();
        }
      }, 7000);
      const viaVk = restartOriginalThroughVk();
      if (!viaVk && nat) {
        try { nat.muted = false; } catch {}
        try { nat.play(); } catch {}
      }
      console.info('[vmu] preview-swap: switched to the original' + (viaVk ? ' (restarted through VK)' : ' (resumed the old element)'));
    }

    function restartOriginalThroughVk(full) {
      const ap = window.ap;
      if (!ap || typeof ap.playAudioItem !== 'function' || typeof ap.getCurrentAudio !== 'function') return false;
      try {
        const cur = ap.getCurrentAudio();
        if (!cur) return false;
        // VK's player core believes it is playing (it was told so by hand while
        // the community version covered the track, and its real element was
        // paused behind its back), so a plain «play» is a no-op for it: a real
        // pause first brings its state back in line with the element.
        const tm = ap.implTaskManager;
        if (!full && tm && typeof tm.pause === 'function' && typeof tm.play === 'function') {
          // first attempt: the loaded original is simply started for real
          Promise.resolve(tm.pause()).catch(() => {})
            .then(() => (overlay && overlay.mode === 'original') ? tm.play() : null)
            .then(() => {
              const ov = overlay;
              if (!ov || ov.mode !== 'original') return;
              syncVkPlayState(true);
              // if the core had no live element to start (its provider was torn
              // down by the failure the community version covered), nothing
              // reaches an element — load the track from scratch instead
              setTimeout(() => {
                if (overlay === ov && ov.mode === 'original' && !ov.origPlayedAt) restartOriginalThroughVk(true);
              }, 700);
            })
            .catch(err => console.warn('[vmu] preview-swap: start of the original failed', err));
        } else {
          // later attempts: VK loads the current track from scratch (after a real
          // pause, so the core's idea of «playing» is cleared, and a short wait so
          // that the element's own pause event has been handled)
          Promise.resolve(tm && tm.pause ? tm.pause() : null).catch(() => {})
            .then(() => new Promise(r => setTimeout(r, 200)))
            .then(() => {
              if (!overlay || overlay.mode !== 'original') return;
              ap.setIsPlaying(false);
              return ap.playAudioItem({ audio: cur, playlist: ap.getCurrentPlaylist() });
            })
            .catch(err => console.warn('[vmu] preview-swap: restart of the original failed', err));
        }
        return true;
      } catch (err) {
        console.warn('[vmu] preview-swap: could not restart the original through VK', err);
        return false;
      }
    }

    // A blocked original is refused by the CDN about half the time (the same
    // track plays natively on the next attempt), and VK answers a refusal by
    // jumping to the next track. While the original is starting, a failure is
    // not passed on: the start is retried a few times, and if it keeps being
    // refused the community version takes over again instead of a skip.
    function scheduleOriginalRetry() {
      const ov = overlay;
      if (!ov || ov.mode !== 'original' || ov.retrying) return;
      ov.retrying = true;
      setTimeout(() => {
        if (overlay !== ov || ov.mode !== 'original') return;
        ov.retrying = false;
        if (ov.originalTries >= 3) {
          console.info('[vmu] preview-swap: the original keeps failing — back to the community version');
          switchToCommunity();
          return;
        }
        ov.originalTries++;
        ov.originalSince = Date.now();
        console.info('[vmu] preview-swap: the original failed to start — retry ' + ov.originalTries);
        restartOriginalThroughVk(true);
      }, 500);
    }

    function switchToCommunity() {
      if (!overlay || overlay.mode !== 'original') return;
      const nat = overlay.nativeEl;
      if (nat) {
        try { nat.muted = true; } catch {}
        try { nat.pause(); } catch {}
      }
      overlay.mode = 'community';
      overlay.userPaused = false;
      overlay.recoveredPause = false;
      applyMediaSession(true);
      startNativeSwapButton();
      playReplacement(overlay);
      startNativeKeepAlive(overlay);
      updatePanel();
      console.info('[vmu] preview-swap: switched to the community version');
    }

    // --- Media session: media keys and the browser's media panel ------------
    // VK registers play / pause / previous / next handlers that drive ITS
    // player — which is silent (and, after a failure, out of step) while the
    // community version plays through the overlay. While the overlay is the
    // sound source, play / pause go to it directly and the panel gets the
    // community title and a working timeline (seek); previous / next stay
    // VK's. Everything is handed back to VK when the overlay goes away.
    const vkMediaHandlers = {};
    let origSetActionHandler = null;
    let savedMediaMetadata = null;
    let ourMediaMetadata = null;
    function overlayIsSource() {
      return !!(overlay && overlay.mode === 'community' && overlay.forSlotKey === currentSlotKey());
    }
    function setReplacementPlaying(playing) {
      const source = overlay;
      source.userPaused = !playing;
      if (playing) {
        source.recoveredPause = false;
        playReplacement(source);
      } else {
        clearTimeout(source.startTimer);
        source.startTimer = null;
        source.audioEl.pause();
        if (!source.started) source.nativeEl?.pause();
        syncVkPlayState(false);
      }
      updatePanel();
    }
    function mediaDispatcher(action) {
      return details => {
        if (overlayIsSource()) {
          setReplacementPlaying(action === 'play');
          return;
        }
        const h = vkMediaHandlers[action];
        if (typeof h === 'function') return h.call(navigator.mediaSession, details);
        const native = getVisibleNativePanel();
        const btn = native && native.querySelector(SEL_PLAY);
        if (btn) btn.click();
      };
    }
    function syncMediaPosition() {
      if (!overlayIsSource()) return;
      const a = overlay.audioEl;
      try {
        if (isFinite(a.duration) && a.duration > 0) {
          navigator.mediaSession.setPositionState({ duration: a.duration, position: Math.min(a.currentTime, a.duration), playbackRate: a.playbackRate || 1 });
        }
      } catch {}
    }
    function applyMediaSession(active) {
      const ms = navigator.mediaSession;
      if (!ms || !origSetActionHandler) return;
      try {
        for (const act of ['play', 'pause']) {
          origSetActionHandler.call(ms, act, active ? mediaDispatcher(act) : (vkMediaHandlers[act] || mediaDispatcher(act)));
        }
        origSetActionHandler.call(ms, 'seekto', active ? details => {
          if (!overlayIsSource() || !isFinite(overlay.audioEl.duration)) return;
          overlay.audioEl.currentTime = Math.max(0, Math.min(details && details.seekTime || 0, overlay.audioEl.duration));
          syncMediaPosition();
          updatePanel();
        } : null);
        if (active) {
          const md = ms.metadata;
          if (!savedMediaMetadata) savedMediaMetadata = md || null;
          const m = overlay && overlay.match;
          if (m && window.MediaMetadata) {
            ourMediaMetadata = new MediaMetadata({
              title: decodeEntities(m.title || ''),
              artist: decodeEntities(m.artist || ''),
              album: md ? md.album : '',
              artwork: md ? md.artwork : [],
            });
            ms.metadata = ourMediaMetadata;
          }
          syncMediaPosition();
        } else {
          // only undo what is still ours — VK may already have set the next track's
          if (savedMediaMetadata && ourMediaMetadata && ms.metadata === ourMediaMetadata) ms.metadata = savedMediaMetadata;
          savedMediaMetadata = null;
          ourMediaMetadata = null;
          try { ms.setPositionState(); } catch {}
        }
      } catch (err) {
        console.warn('[vmu] preview-swap: media session not updated', err);
      }
    }
    try {
      if (window.MediaSession && navigator.mediaSession) {
        origSetActionHandler = MediaSession.prototype.setActionHandler;
        MediaSession.prototype.setActionHandler = function (action, handler) {
          if (action === 'play' || action === 'pause') {
            vkMediaHandlers[action] = handler || null;
            if (overlayIsSource()) return; // keep ours while the overlay is the source
          }
          return origSetActionHandler.apply(this, arguments);
        };
      }
    } catch {}

    try {
      const origMediaPlay = HTMLMediaElement.prototype.play;

      HTMLMediaElement.prototype.play = function (...args) {
        // Our own overlay element — always pass through unmodified
        if (overlay && overlay.audioEl === this) {
          return origMediaPlay.apply(this, args);
        }

        nativeAudioEl = this;

        // Active overlay for the current VK slot — redirect play to overlay
        // (unless the user switched to the original: then VK's element plays
        // for real and nothing is swallowed)
        if (overlay) {
          const ca = window.ap && window.ap._currentAudio;
          const curSlot = Array.isArray(ca) ? (ca[1] + '_' + ca[0]) : null;
          if (curSlot === overlay.forSlotKey && overlay.mode === 'original') {
            overlay.nativeEl = this;
            overlay.origPlayedAt = Date.now();
            try { this.muted = false; } catch {}
            return origMediaPlay.apply(this, args);
          }
          if (curSlot === overlay.forSlotKey) {
            if (overlay.started && overlay.nativeEl !== this) {
              try { this.muted = true; this.pause(); } catch {}
            }
            overlay.nativeEl = this;
            // VK retries play on its silent element even after a user pause.
            // A retry must neither restart the replacement nor emit a new
            // playing event to the same provider.
            if (overlay.userPaused) return Promise.resolve();
            if (!overlay.started) {
              try { this.muted = false; } catch {}
              return origMediaPlay.apply(this, args);
            }
            if (overlay.audioEl.paused && !overlay.startTimer) playReplacement(overlay);
            signalNativePlaying(overlay);
            return Promise.resolve();
          }
        }

        // Keep VK playing until the replacement actually produces sound.
        try { this.muted = false; } catch {}
        maybeSwap();
        return origMediaPlay.apply(this, args);
      };
    } catch (err) {
      console.warn('[vmu] preview-swap: could not hook HTMLMediaElement.play', err);
    }

    // VK's own player skips a track the moment its original stream fails —
    // and a blocked original often does fail (the CDN answers 503 for it), ~0.35 s
    // after the track starts. That is a race against our own stream lookup:
    // when VK's failure wins it jumps to the next track, which the user sees
    // as the swapped track "randomly skipping". Verified live with the swap
    // switched off: the same track skips natively whenever the CDN refuses it.
    // The failure reaches the audio controller as onFail → this._sendPlayerErrorStats(err)
    // → handler(err), and the handler's first statement is
    // «if (!this.isStateInitialized) return». So while a swap is running for the
    // current track, the stats call is replaced by one that makes the handler
    // return at once (isStateInitialized reads false for exactly that call).
    let failSwallowedSlot = null;
    function currentSlotKey() {
      const ca = window.ap && window.ap._currentAudio;
      return Array.isArray(ca) ? (ca[1] + '_' + ca[0]) : null;
    }
    // forceSwap: only from the real failure hooks. A failed original with a
    // counterpart in the community is swapped even when VK drew no restriction
    // icon for it (the icon is not always there for a track the CDN refuses),
    // which the normal, icon-driven path would never have picked up.
    function shouldSwallowNativeFailure(forceSwap) {
      if (!enabled) return false;
      maybeSwap(!!forceSwap); // the 400 ms backstop may not have noticed the new track yet
      const cur = currentSlotKey();
      if (!cur) return false;
      if (pendingSwap?.slotKey === cur) return true;
      if (overlay && overlay.forSlotKey === cur) {
        if (overlay.mode === 'community') return true;
        // the original was asked for a moment ago and is still starting
        if (overlay.mode === 'original' && Date.now() - (overlay.originalSince || 0) < 9000) return true;
      }
      return false;
    }
    // The same failure also arrives a second way: when the start of playback
    // (implTaskManager.play()) rejects, the «play» routine catches it and calls
    // the same «next track» path. A rejection for a swapped track is turned
    // into a normal resolution.
    function noteSwallowedFailure() {
      if (overlay && overlay.mode === 'original') { scheduleOriginalRetry(); return; }
      failSwallowedSlot = currentSlotKey();
      if (overlay) overlay.failSwallowed = true;
      console.info('[vmu] preview-swap: VK player failure on the original ignored — the community version is covering it');
    }
    function installPlaybackControls() {
      // Catch activation of the real buttons, including keyboard clicks.
      // Internal VK pause/play calls still handle queue transitions.
      if (!document.__vmuStateBtnHook) {
        document.__vmuStateBtnHook = true;
        document.addEventListener('click', ev => {
          const btn = ev.target?.closest?.(SEL_PLAY + "," + SEL_POP_PLAY);
          if (!btn) return;
          if (!overlayIsSource()) {
            if (pendingSwap && pendingSwap.slotKey === currentSlotKey()) {
              pendingSwap.userPaused = !!window.ap?.isPlaying?.();
            }
            return;
          }
          ev.preventDefault();
          ev.stopImmediatePropagation();
          setReplacementPlaying(overlay.audioEl.paused);
        }, true);
      }

      // Intercept seek input before React changes the silent native audio.
      if (!document.__vmuPopSeekHook) {
        document.__vmuPopSeekHook = true;
        let popDrag = null;
        const seekFromPointer = (clientX, bar) => {
          if (!overlayIsSource() || !bar.isConnected) return;
          const rect = bar.getBoundingClientRect();
          const dur = overlay.audioEl.duration;
          if (!(rect.width > 0) || !isFinite(dur) || dur <= 0) return;
          const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
          try { overlay.audioEl.currentTime = ratio * dur; } catch {}
          updatePanel();
        };
        document.addEventListener('pointerdown', ev => {
          if (!overlayIsSource() || ev.button !== 0) return;
          const bar = swapSeekBar(ev.target);
          if (!bar) return;
          // VK's own handler is on pointerdown and takes the pointer capture
          // with it — it must not reach React, or it would seek the muted
          // original standing still behind the swap
          ev.stopPropagation(); ev.preventDefault();
          popDrag = { pointerId: ev.pointerId, bar, source: overlay };
          seekFromPointer(ev.clientX, bar);
        }, true);
        window.addEventListener('pointermove', ev => {
          if (popDrag?.pointerId === ev.pointerId && popDrag.source === overlay) {
            seekFromPointer(ev.clientX, popDrag.bar);
          }
        });
        const stopDrag = ev => { if (popDrag?.pointerId === ev.pointerId) popDrag = null; };
        window.addEventListener('pointerup', stopDrag);
        window.addEventListener('pointercancel', stopDrag);
        document.addEventListener('keydown', ev => {
          if (!overlayIsSource() || !swapSeekBar(ev.target)) return;
          const audio = overlay.audioEl;
          const duration = audio.duration;
          if (!Number.isFinite(duration) || duration <= 0) return;
          const positions = { ArrowLeft: audio.currentTime - 5, ArrowRight: audio.currentTime + 5, Home: 0, End: duration };
          if (!Object.hasOwn(positions, ev.key)) return;
          ev.preventDefault();
          ev.stopImmediatePropagation();
          audio.currentTime = Math.max(0, Math.min(duration, positions[ev.key]));
          updatePanel();
        }, true);
      }
    }
    installPlaybackControls();

    function installFailGuard() {
      const ap = window.ap;
      if (!ap || ap.__vmuFailGuard || typeof ap._sendPlayerErrorStats !== 'function') return;
      const tm = ap.implTaskManager;
      if (!tm || typeof tm.play !== 'function') return;
      ap.__vmuFailGuard = true;
      const orig = ap._sendPlayerErrorStats;
      ap._sendPlayerErrorStats = function (...args) {
        let swallow = false;
        try { swallow = shouldSwallowNativeFailure(true); } catch {}
        if (!swallow) return orig.apply(this, args);
        noteSwallowedFailure();
        try {
          Object.defineProperty(ap, 'isStateInitialized', { configurable: true, get: () => false });
          Promise.resolve().then(() => { try { delete ap.isStateInitialized; } catch {} });
        } catch {}
      };
      const origPlay = tm.play;
      tm.play = function (...args) {
        return Promise.resolve(origPlay.apply(this, args)).catch(err => {
          let swallow = false;
          try { swallow = shouldSwallowNativeFailure(true); } catch {}
          if (!swallow) throw err;
          noteSwallowedFailure();
        });
      };
      // VK redraws the equaliser bars of the playing track from an analyser
      // 'freq' notification on every animation frame, and fans each one out to its
      // subscribers through a setTimeout apiece — measured on the live page that
      // was more than half of ALL of VK's script time while music plays (the
      // same page with the notifications dropped: 1208 ms -> 470 ms of callbacks
      // per 20 s). 10 updates a second is still a moving bar and costs a sixth.
      if (typeof ap.notify === 'function' && !ap.__vmuFreqThrottle) {
        ap.__vmuFreqThrottle = true;
        const origNotify = ap.notify;
        let lastFreq = 0;
        ap.notify = function (ev, ...a) {
          if (ev === 'freq' && lightVisualizer) {
            const now = performance.now();
            if (now - lastFreq < 100) return;
            lastFreq = now;
          }
          return origNotify.call(this, ev, ...a);
        };
      }
      // VK's pause button and the media keys. With no live native element
      // (restored state, a provider torn down by a failure) VK's pause reaches
      // nothing, and the overlay would play on — so the overlay is paused here.
      // Only these two USER entry points: VK's own internals call the generic
      // pause too (failure handling, switching tracks) and those must not stop us.
      for (const name of ['pauseByButton', 'pauseByMediaSession']) {
        const origPause = ap[name];
        if (typeof origPause !== 'function') continue;
        ap[name] = function (...a) {
          try { if (overlayIsSource()) setReplacementPlaying(false); } catch {}
          return origPause.apply(this, a);
        };
      }
      // The play button resumes a paused overlay.
      const origPlayByButton = ap.playByButton;
      if (typeof origPlayByButton === 'function') {
        ap.playByButton = function (...a) {
          try { if (overlayIsSource() && overlay.audioEl.paused) setReplacementPlaying(true); } catch {}
          return origPlayByButton.apply(this, a);
        };
      }
      // Whatever route the failure took, it ends in an automatic «next»
      // (auto: true — a press of the button is not automatic). While the swap
      // covers the track that call is dropped. The failure counter that stops
      // the whole player after a few failures in a row is not fed either.
      const origNext = ap._playNextMarked;
      if (typeof origNext === 'function') {
        ap._playNextMarked = function (opts, ...rest) {
          if (opts && opts.auto) {
            let swallow = false;
            try { swallow = shouldSwallowNativeFailure(); } catch {}
            if (swallow) { noteSwallowedFailure(); return; }
          }
          return origNext.call(this, opts, ...rest);
        };
      }
      for (const k of Object.getOwnPropertyNames(ap)) {
        let policy;
        try { policy = ap[k]; } catch { continue; }
        if (!policy || typeof policy !== 'object' || typeof policy.emitFailure !== 'function') continue;
        const origEmit = policy.emitFailure;
        policy.emitFailure = function (...args) {
          let swallow = false;
          try { swallow = shouldSwallowNativeFailure(true); } catch {}
          return swallow ? 'recover' : origEmit.apply(this, args);
        };
        break;
      }
    }
    const _failGuardTimer = setInterval(() => {
      installFailGuard();
      if (window.ap && window.ap.__vmuFailGuard) clearInterval(_failGuardTimer);
    }, 300);

    // resumeNative: true when OUR overlay finished on its own (the original
    // was paused this whole time to freeze its own preview-cutoff clock —
    // resuming, still muted, lets that clock run out and fire VK's normal
    // auto-advance silently). false when the slot already moved on without
    // us (user hit next/prev) — nativeEl is stale by then, VK is already
    // playing whatever's next through a fresh element the .play() hook will
    // unmute on its own.
    // VK arms a ~20 s start watchdog on every play() and, when no 'playing'
    // follows, resets the element (abort → emptied) and skips to the next
    // track. The overlay swallows VK's play(), so the native element is told
    // by hand that playback started. Verified live: without these events VK
    // jumped to the next track exactly 20 s into every substituted one; with
    // them it stays on the track (no further play() calls come back).
    function signalNativePlaying(source) {
      const el = source.nativeEl;
      if (!el || !source.started || source.signalledNative === el || source.userPaused) return;
      source.signalledNative = el;
      try {
        el.dispatchEvent(new Event('play'));
        el.dispatchEvent(new Event('playing'));
      } catch {}
    }
    // VK's own idea of «playing» (top bar, row indicators, the pinned block)
    // has to follow the overlay, or they show a play button while sound is
    // coming out. After a swallowed failure the synthetic events above reach
    // nothing, so the state is set on the controller itself, the way its own
    // play / pause handlers do (flags + the «start» / «pause» notification).
    function syncVkPlayState(playing) {
      const ap = window.ap;
      if (!ap || typeof ap.isPlaying !== 'function' || typeof ap.notify !== 'function') return;
      try {
        if (playing && !ap.isPlaying()) {
          ap.setIsPaused(false); ap.setIsPlaying(true); ap.notify('start');
        } else if (!playing && ap.isPlaying()) {
          ap.setIsPlaying(false); ap.setIsPaused(true); ap.notify('pause');
        }
      } catch {}
    }
    function startNativeKeepAlive(ov) {
      signalNativePlaying(ov);
      ov.keepAlive = setInterval(() => {
        if (overlay !== ov) return;
        if (ov.mode === 'community') {
          if (ov.started && !ov.userPaused && !ov.audioEl.paused) {
            try { ov.nativeEl?.dispatchEvent(new Event('timeupdate')); } catch {}
            syncVkPlayState(true);
          }
          updatePanel();
        }
      }, 500);
    }

    // mode: 'next'   — overlay finished naturally: unmute the native element and
    //                  press VK's own «next» right away, instead of letting the
    //                  muted preview run out its clock.
    //       'native' — overlay failed: hand the original preview back.
    //       falsy    — the slot already moved on without us.
    function teardownOverlay(mode, reason) {
      if (!overlay) return;
      const oAudio = overlay.audioEl;
      const oNative = overlay.nativeEl;
      // the original already failed (VK's reaction was held back) — handing
      // it back would play nothing, so move on instead
      if (mode === 'native' && overlay.userPaused) mode = 'paused';
      if (mode === 'native' && overlay.failSwallowed) mode = 'next';
      clearTimeout(overlay.startTimer);
      if (overlay.keepAlive) clearInterval(overlay.keepAlive);
      removeNativeSwapButton();
      overlay = null; // clear BEFORE calling play to avoid re-entrant hook swallowing it
      applyMediaSession(false);
      restoreNativePanel();
      restoreTopPlayer();
      console.info('[vmu] preview-swap: replacement closed', reason || mode || 'slot changed');
      try { oAudio.pause(); oAudio.removeAttribute('src'); oAudio.load(); } catch {}
      if (mode === 'next') {
        if (oNative) { try { oNative.muted = false; } catch {} }
        try { clickNativeNavButton('next'); } catch {}
      } else if ((mode === 'native' || mode === 'paused') && oNative) {
        try {
          oNative.muted = false;
          if (mode === 'native' && oNative.paused) oNative.play().catch(() => {});
        } catch {}
      }
    }

    // Track the current VK slot while the replacement stream is resolved.
    const forcedTried = new Set(); // slots already swapped after a failure, once each
    function maybeSwap(force) {
      if (!enabled || !ownerId) return false;
      const ca = window.ap && window.ap._currentAudio;
      if (!Array.isArray(ca)) return false;
      const curId = ca[0], curOwner = ca[1];
      if (typeof curId !== 'number' || typeof curOwner !== 'number') return false;
      const slotKey = curOwner + '_' + curId;
      if (overlay && overlay.forSlotKey !== slotKey) teardownOverlay(false);
      if (pendingSwap && pendingSwap.slotKey !== slotKey) pendingSwap = null;
      if (curOwner === ownerId) { lastSlotKey = slotKey; return false; }
      if (overlay) return overlay.forSlotKey === slotKey;
      if (pendingSwap?.slotKey === slotKey) return true;
      // A page reload restores the last track as the current one, PAUSED. The
      // 400 ms backstop used to swap it and start the sound by itself — a track
      // nobody asked for, that VK's own pause button could not stop. A swap
      // only ever follows VK actually playing.
      // (also for a failure-triggered swap: on a reload VK may pre-load the
      // restored, paused track, and a refused stream must not start sound either)
      {
        let vkPlaying = false;
        try { vkPlaying = !!(window.ap && window.ap.isPlaying()); } catch {}
        if (!vkPlaying) return false;
      }
      if (!force && slotKey === lastSlotKey) return false;
      if (force && forcedTried.has(slotKey)) return false;
      const title = ca[3], artist = ca[4];
      if (typeof title !== 'string' || typeof artist !== 'string') return false;
      const match = findMatch(artist, title);
      lastSlotKey = slotKey;
      if (!match) {
        console.info('[vmu] preview-swap: no match in index for', artist, '-', title);
        // a restricted track with no counterpart is most often a fresh upload
        // the index has not seen yet — content.js decides whether to refresh it
        // (only for restricted tracks — most tracks are simply not in the community)
        if ((force || getNoticeIcon()) && Date.now() - lastIndexMissPost > 60 * 1000) {
          lastIndexMissPost = Date.now();
          window.postMessage({ type: 'VKD_PREVIEW_INDEX_MISS' }, '*');
        }
        return false;
      }
      if (force) { forcedTried.add(slotKey); if (forcedTried.size > 50) forcedTried.clear(); console.info('[vmu] preview-swap: the original failed — swapping'); }
      const request = { slotKey, ownerId, userPaused: false };
      pendingSwap = request;
      failSwallowedSlot = null;
      startOverlay(match, request, { artist, title });
      return true;
    }

    function playReplacement(source, retry = false) {
      if (overlay !== source || !overlayIsSource() || source.userPaused) return;
      clearTimeout(source.startTimer);
      const attempt = {};
      source.playAttempt = attempt;
      const isCurrentAttempt = () => overlay === source && overlayIsSource()
        && !source.userPaused && source.playAttempt === attempt;
      source.startTimer = setTimeout(() => {
        if (isCurrentAttempt()) teardownOverlay('native', 'replacement did not start');
      }, 12000);
      source.audioEl.play().catch(err => {
        if (!isCurrentAttempt()) return;
        clearTimeout(source.startTimer);
        source.startTimer = setTimeout(() => {
          if (!isCurrentAttempt()) return;
          if (!retry) playReplacement(source, true);
          else teardownOverlay('native', 'replacement play failed: ' + err.name);
        }, 300);
      });
    }

    function releaseReplacement(replacement) {
      if (!replacement) return;
      replacement.audioEl.removeAttribute('src');
      replacement.audioEl.load();
    }

    async function prepareReplacement(match) {
      const url = await resolveStreamUrl(match);
      if (!url) return null;
      const audioEl = new Audio();
      audioEl.preload = 'auto';
      audioEl.crossOrigin = 'anonymous';
      audioEl.muted = true;
      audioEl.src = url;
      return { audioEl, url };
    }

    function discardPreloadedNext() {
      if (!preloadedNext) return;
      void preloadedNext.replacement.then(releaseReplacement);
      preloadedNext = null;
    }

    function preloadNextReplacement() {
      if (!enabled || !ownerId) { discardPreloadedNext(); return; }
      if (pendingSwap || (overlay && !overlay.started)) return;
      const ap = window.ap;
      if (!ap?.isPlaying?.()) return;
      const queue = ap._playlistQueue?.list;
      const playing = ap._currentAudio;
      if (!Array.isArray(queue) || !Array.isArray(playing)) return;
      const index = queue.findIndex(track => Array.isArray(track)
        && track[0] === playing[0] && track[1] === playing[1]);
      const next = index >= 0 ? queue[index + 1] : null;
      const match = Array.isArray(next) && next[1] !== ownerId
        && typeof next[3] === 'string' && typeof next[4] === 'string'
        ? findMatch(next[4], next[3]) : null;
      if (!match) { discardPreloadedNext(); return; }
      const slotKey = next[1] + '_' + next[0];
      if (preloadedNext?.slotKey === slotKey && preloadedNext.match === match
          && Date.now() - preloadedNext.at < NEXT_PRELOAD_MAX_AGE) return;
      discardPreloadedNext();
      preloadedNext = { slotKey, match, at: Date.now(), replacement: prepareReplacement(match) };
    }

    async function startOverlay(match, request, original) {
      const { slotKey } = request;
      let prepared = null;
      if (preloadedNext?.slotKey === slotKey && preloadedNext.match === match) {
        const next = preloadedNext;
        preloadedNext = null;
        if (Date.now() - next.at < NEXT_PRELOAD_MAX_AGE) prepared = await next.replacement;
        else void next.replacement.then(releaseReplacement);
      }
      if (!prepared && pendingSwap === request && currentSlotKey() === slotKey) {
        prepared = await prepareReplacement(match);
      }
      if (pendingSwap !== request) { releaseReplacement(prepared); return; }
      pendingSwap = null;
      if (currentSlotKey() !== slotKey) { releaseReplacement(prepared); return; }
      const originalFailed = failSwallowedSlot === slotKey;
      if (!enabled || request.ownerId !== ownerId || request.userPaused
          || (!originalFailed && !window.ap?.isPlaying?.())) {
        releaseReplacement(prepared);
        lastSlotKey = null;
        forcedTried.delete(slotKey);
        return;
      }
      const nativeEl = nativeAudioEl;
      if (!prepared) {
        if (originalFailed) {
          // VK's failure on the original was held back for this swap, and the
          // swap has nothing to play — let VK move on the way it wanted to.
          failSwallowedSlot = null;
          try { clickNativeNavButton('next'); } catch {}
        }
        return;
      }
      console.info('[vmu] preview-swap: covering', original.artist, '-', original.title, 'with', match.ownerId + '_' + match.id, '—', match.artist, '-', match.title);
      // crossOrigin so the audio-FX graph (limiter/EQ) can read this element;
      // without CORS approval a MediaElementSource would output silence a
      // moment after playback starts. If the CDN refuses CORS the element is
      // reloaded plain and kept out of the FX graph instead.
      const { audioEl, url } = prepared;
      if (nativeEl) {
        try {
          const v = window.ap && typeof window.ap.getVolume === 'function' ? window.ap.getVolume() : NaN;
          audioEl.volume = isFinite(v) ? Math.min(1, Math.max(0, v)) : nativeEl.volume;
        } catch {}
      }
      let plainRetry = !!audioEl.error;
      if (plainRetry) {
        audioEl.__vmuSkipFx = true;
        audioEl.removeAttribute('crossorigin');
        audioEl.src = url;
      }
      audioEl.addEventListener('error', () => {
        if (!overlay || overlay.audioEl !== audioEl) return;
        if (!plainRetry && audioEl.crossOrigin) {
          plainRetry = true;
          audioEl.__vmuSkipFx = true;
          audioEl.removeAttribute('crossorigin');
          audioEl.src = url;
          playReplacement(overlay);
          return;
        }
        const code = audioEl.error && audioEl.error.code;
        console.warn('[vmu] preview-swap: overlay stream failed (media error ' + code + ')');
        teardownOverlay('native', 'stream error ' + code);
      });
      audioEl.addEventListener('ended', () => {
        if (!overlayIsSource() || overlay.audioEl !== audioEl) return;
        if (window.ap?.isRepeatCurrentAudio?.()) {
          audioEl.currentTime = 0;
          audioEl.play().catch(() => teardownOverlay('next', 'repeat failed'));
          return;
        }
        teardownOverlay('next', 'track ended');
      });
      // Panel updates driven by overlay audio events
      audioEl.addEventListener('timeupdate', updatePanel);
      audioEl.addEventListener('play', updatePanel);
      audioEl.addEventListener('pause', updatePanel);
      audioEl.addEventListener('loadedmetadata', updatePanel);
      audioEl.addEventListener('durationchange', updatePanel);
      // Set overlay BEFORE play so the hook recognizes our element
      const source = { audioEl, nativeEl, forSlotKey: slotKey, mode: 'community', match, userPaused: false,
        failSwallowed: originalFailed, started: false };
      overlay = source;
      audioEl.addEventListener('playing', () => {
        if (overlay !== source || !overlayIsSource() || source.userPaused) return;
        clearTimeout(source.startTimer);
        source.startTimer = null;
        if (!source.started) {
          source.started = true;
          audioEl.muted = false;
          if (source.nativeEl) {
            try { source.nativeEl.muted = true; source.nativeEl.pause(); } catch {}
          }
          startNativeSwapButton();
          window.postMessage({ type: 'VKD_PREVIEW_SWAP_DONE', artist: match.artist, title: match.title }, '*');
        }
        signalNativePlaying(source);
        syncVkPlayState(true);
      });
      audioEl.addEventListener('pause', () => {
        if (overlay !== source || !overlayIsSource() || audioEl.ended) return;
        if (source.userPaused) {
          syncVkPlayState(false);
        } else if (source.started && !source.startTimer) {
          if (source.recoveredPause) teardownOverlay('native', 'replacement paused unexpectedly again');
          else {
            source.recoveredPause = true;
            playReplacement(source);
          }
        }
      });
      audioEl.addEventListener('timeupdate', syncMediaPosition);
      audioEl.addEventListener('durationchange', syncMediaPosition);
      applyMediaSession(true);
      startNativeKeepAlive(overlay);
      updatePanel();
      playReplacement(source);
    }

    // Backstop for whatever the .play() hook misses (autoplay that never
    // calls .play() directly, or _currentAudio updating after it) — cheap
    // enough to run often without a real cost.
    setInterval(() => {
      maybeSwap();
      preloadNextReplacement();
    }, 400);
  })();
})();
