// Runs in VK's page world before its bundles create scroll observers.
(() => {
  if (location.hash !== '#vmu-dom-scan' || !/^\/(?:audios(?:-?\d+)?|music\/(?:catalog|playlist)\/[^/]+)\/?$/.test(location.pathname)) return;
  const nativeHidden = Object.getOwnPropertyDescriptor(Document.prototype, 'hidden')?.get;
  // Report a visible, focused page to VK without activating the scan window.
  Object.defineProperties(document, {
    hidden: { configurable: true, get: () => false },
    visibilityState: { configurable: true, get: () => 'visible' },
    hasFocus: { configurable: true, writable: true, value: () => true },
  });
  // VK schedules UI work on animation frames, which Chrome pauses in
  // inactive tabs. Use a timer for frames requested in a scan tab while it
  // is actually hidden. The editor's page and all other tabs are unaffected.
  if (nativeHidden) {
    const requestFrame = window.requestAnimationFrame.bind(window);
    const cancelFrame = window.cancelAnimationFrame.bind(window);
    const timers = new Map();
    let frameId = 0x80000000;
    window.requestAnimationFrame = callback => {
      if (!nativeHidden.call(document)) return requestFrame(callback);
      const id = frameId++;
      timers.set(id, setTimeout(() => {
        timers.delete(id);
        callback(performance.now());
      }, 16));
      return id;
    };
    window.cancelAnimationFrame = id => {
      if (!timers.has(id)) return cancelFrame(id);
      clearTimeout(timers.get(id));
      timers.delete(id);
    };
  }
  // The inactive tab may not produce intersection events as it scrolls.
  // Remember VK's own list observers so the reader can trigger the same UI
  // sentinel after moving to the tail, without requesting a VK endpoint.
  const bulkDomObservers = new Map();
  if (typeof IntersectionObserver === 'function') {
    const NativeObserver = IntersectionObserver;
    window.IntersectionObserver = class extends NativeObserver {
      constructor(callback, options) {
        super(callback, options);
        this.bulkCallback = callback;
      }
      observe(target) {
        super.observe(target);
        if (!bulkDomObservers.has(this)) bulkDomObservers.set(this, new Set());
        bulkDomObservers.get(this).add(target);
      }
      unobserve(target) {
        super.unobserve(target);
        const targets = bulkDomObservers.get(this);
        targets?.delete(target);
        if (!targets?.size) bulkDomObservers.delete(this);
      }
      disconnect() {
        super.disconnect();
        bulkDomObservers.delete(this);
      }
    };
  }

  function triggerBulkDomTail(attempt) {
    const tail = document.querySelector('[data-vmu-bulk-tail]');
    const scope = document.querySelector('[data-vmu-bulk-scope]');
    if (!tail || !scope) return false;
    const rowSelector = '[data-testid$="MusicTrackRow"], [data-testid="MusicPlaylistItem_Cell"], .audio_row';
    // Infinite lists may observe a preload row BEFORE the last row. In a
    // minimized window native intersection events do not advance that loader.
    const tailRows = [...scope.querySelectorAll(rowSelector)].slice(-30);
    const nearby = new Set();
    for (let node = tail; node && scope.contains(node); node = node.parentElement) {
      if (node.nextElementSibling) nearby.add(node.nextElementSibling);
    }
    const candidates = [];
    for (const [observer, targets] of bulkDomObservers) {
      for (const target of targets) {
        const tailTarget = target === tail || (scope.contains(target) && target.contains(tail) &&
          target.querySelectorAll(rowSelector).length === 1);
        const afterTail = target !== tail && (scope.contains(target) || [...nearby].some(node => node.contains(target))) &&
          !target.closest(rowSelector) && !target.querySelector(rowSelector) &&
          (tail.compareDocumentPosition(target) & Node.DOCUMENT_POSITION_FOLLOWING);
        const preloadTarget = scope.contains(target) && tailRows.some(row =>
          row === target || row.contains(target) ||
          (target.contains(row) && target.querySelectorAll(rowSelector).length === 1));
        if (!target.isConnected || (!tailTarget && !afterTail && !preloadTarget)) continue;
        candidates.push({ observer, target, priority: afterTail ? 0 : tailTarget ? 1 : 2 });
      }
    }
    candidates.sort((a, b) => a.priority - b.priority);
    if (!candidates.length) return false;
    let triggered = false;
    for (const { observer, target } of candidates) {
    const rect = target.getBoundingClientRect();
    try {
      observer.bulkCallback.call(observer, [{
        target, time: performance.now(),
        isIntersecting: true, intersectionRatio: 1,
        boundingClientRect: rect, intersectionRect: rect,
        rootBounds: observer.root?.getBoundingClientRect() || new DOMRect(0, 0, innerWidth, innerHeight),
      }], observer);
      triggered = true;
    } catch {}
    }
    return triggered;
  }

  window.addEventListener('message', event => {
    if (event.source !== window || event.data?.type !== 'VMU_BULK_DOM_TAIL') return;
    // Deliver the scroll notification even when rendering is paused in the
    // minimized worker. The scanner has already moved to the list tail.
    if (nativeHidden?.call(document)) document.dispatchEvent(new Event('scroll', { bubbles: true }));
    window.postMessage({
      type: 'VMU_BULK_DOM_TAIL_DONE', reqId: event.data.reqId, ok: true,
      triggered: triggerBulkDomTail(event.data.attempt || 0),
    }, location.origin);
  });
})();
