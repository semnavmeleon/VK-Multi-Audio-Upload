// Runs at document_start to patch fetch/XHR before VK scripts fire
(function () {
  if (window.__vkMultiUploadInjected) return;
  // Must be set BEFORE anything else below — this guard exists specifically
  // to stop this whole IIFE (the window-level drag/drop listeners further
  // down, and the injected.js <script> tag) from registering twice if this
  // content script ever runs more than once against the same document. It
  // was previously checked but never actually set, so it could never trip —
  // a real double-run (observed live as near-simultaneous duplicate
  // VK_HANDOFF_FILES/VK_CREATE_PLAYLIST calls racing each other) sailed
  // straight through it.
  window.__vkMultiUploadInjected = true;

  // The key input lives in a closed shadow root, but composed input events
  // can still reach page listeners. Stop them here without cancelling native editing.
  for (const type of ['keydown', 'keypress', 'keyup', 'beforeinput', 'input', 'change',
    'compositionstart', 'compositionupdate', 'compositionend', 'copy', 'cut', 'paste', 'drop']) {
    window.addEventListener(type, event => {
      if (event.target?.id === 'vmu-worker-key-entry') event.stopImmediatePropagation();
    }, true);
  }

  const s = document.createElement('script');
  s.src = chrome.runtime.getURL('injected.js');
  (document.documentElement || document.head).appendChild(s);

  // ─── global drag & drop interceptor ────────────────────────────────────────
  // Registered here at document_start so our window-capture listeners run
  // before VK's own bundle attaches its window-level drag/drop handlers
  // (registration order matters for multiple listeners on the same node/phase —
  // stopPropagation alone can't stop a same-node listener registered earlier).
  // Forwards matched drops to content.js via a custom event, since content.js
  // (document_idle) owns the upload queue.
  //
  // While VK's upload dialog (.audio_add_box) is open, swallow ALL drag events
  // unconditionally — not just ones over #vmu-embedded. VK's own dragenter
  // handler reacts to the very first dragenter fired for the window (often
  // before the cursor is over our panel) by re-rendering the box back to its
  // native dropzone, destroying #vmu-embedded before 'drop' ever fires. If we
  // let that first event through, the coordinate check on 'drop' then fails
  // because #vmu-embedded no longer exists.
  let dndCounter = 0;
  // Detect any incarnation of our upload UI: VK's native dialog, the held-open
  // protected zombie, or just the presence of our injected panel.
  // After the first file VK strips its own audio input + SelectFileButton,
  // so the original (input/testid-based) check fails — we'd miss subsequent
  // drops onto the still-open dialog.
  const findUploadBox = () => document.querySelector('.audio_add_box') ||
    document.querySelector('[data-vmu-protected]') ||
    document.getElementById('vmu-embedded')?.closest('[class*="vkitInternalModalBox"]') ||
    [...document.querySelectorAll('[class*="vkitInternalModalBox"]')]
      .find(m => m.getBoundingClientRect().width > 0 &&
                 (m.querySelector('input[accept*="audio"], input[accept*="mp3"]') ||
                  m.querySelector('[data-testid="UploadAudio_SelectFileButton"]') ||
                  m.querySelector('#vmu-embedded')));
  // dragover fires every ~50ms for the whole time anything is dragged over
  // ANY vk.com page (chat attachments, images, text selections, ...) and the
  // lookup above includes a document-wide attribute scan plus
  // getBoundingClientRect (forced layout) — so dragover reuses a lookup at
  // most 150ms old. dragenter/dragleave/drop (a handful per gesture) always
  // look fresh, and only truthiness of the result is ever used.
  let lastBox = null, lastBoxAt = -Infinity;
  for (const evt of ['dragenter', 'dragover', 'dragleave', 'drop']) {
    window.addEventListener(evt, e => {
      const now = performance.now();
      if (evt !== 'dragover' || now - lastBoxAt > 150) {
        lastBox = findUploadBox();
        lastBoxAt = now;
      }
      const box = lastBox;
      if (!box) return;
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      const dz = document.getElementById('vmu-dropzone');
      if (evt === 'dragenter') {
        dndCounter++;
        dz?.classList.add('vmu-over');
      } else if (evt === 'dragleave') {
        dndCounter--;
        if (dndCounter <= 0) { dndCounter = 0; dz?.classList.remove('vmu-over'); }
      } else if (evt === 'drop') {
        dndCounter = 0;
        dz?.classList.remove('vmu-over');
        // folders come only as entries, readable only during the event itself
        const entries = [...e.dataTransfer.items].map(item => item.webkitGetAsEntry?.()).filter(Boolean);
        window.dispatchEvent(new CustomEvent('vmu-files-dropped', { detail: { files: [...e.dataTransfer.files], entries } }));
      }
    }, true);
  }
})();
