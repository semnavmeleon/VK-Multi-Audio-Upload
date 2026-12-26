// Service worker — handles chrome.downloads calls for playlist download feature,
// and resolving SoundCloud links to downloadable audio URLs.

importScripts('worker-api.js', 'audio-processing/background-relay.js', 'upload-journal-bg.js');

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.type === 'VKD_DOWNLOAD') {
    let { url, filename, folder } = msg;

    // Normalize protocol-relative URLs (//cs*.vkuserdata.com/...)
    if (url?.startsWith('//')) url = 'https:' + url;

    if (!url?.startsWith('http') && !url?.startsWith('blob:')) {
      console.warn('[vmu] bad url:', url?.substring(0, 80));
      sendResponse({ ok: false, error: 'bad url: ' + (url?.substring(0, 60) || 'null') });
      return false;
    }


    chrome.downloads.download(
      {
        url,
        filename: `${folder || 'VK Music'}/${filename}`,
        conflictAction: 'uniquify',
      },
      id => {
        if (chrome.runtime.lastError) {
          const err = chrome.runtime.lastError.message;
          console.warn('[vmu] download error:', err, url.substring(0, 80));
          sendResponse({ ok: false, error: err });
        } else {
          sendResponse({ ok: true, id });
        }
      }
    );
    return true; // keep message channel open for async callback
  }

  // «Показать в папке» in the single-track download panel
  if (msg.type === 'VKD_SHOW_DOWNLOAD') {
    try {
      chrome.downloads.show(msg.id);
      sendResponse({ ok: true });
    } catch (err) {
      sendResponse({ ok: false, error: err?.message || String(err) });
    }
    return false;
  }

  if (msg.type === 'VKD_SC_RESOLVE') {
    resolveSoundCloud(msg.url)
      .then(result => sendResponse(result))
      .catch(err => sendResponse({ ok: false, error: err?.message || String(err) }));
    return true;
  }

  // «Пост»: the community's wall, where the window of a new post gets filled
  if (msg.type === 'VMU_OPEN_WALL') {
    const from = sender.tab, site = from?.url && new URL(from.url).origin;
    if (!/^-\d+$/.test(msg.ownerId) || !/^https:\/\/vk\.(ru|com)$/.test(site || '')) { sendResponse({ ok: false, error: 'Не удалось открыть стену' }); return; }
    chrome.tabs.create({ url: `${site}/wall${msg.ownerId}`, windowId: from.windowId, index: from.index + 1, openerTabId: from.id })
      .then(() => sendResponse({ ok: true }), err => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  if (msg.type === 'VKD_GENIUS_SEARCH') {
    geniusSearch(msg.query, sender.tab?.windowId)
      .then(sendResponse)
      .catch(err => sendResponse({ ok: false, error: err?.message || String(err) }));
    return true;
  }

  if (msg.type === 'VKD_GENIUS_TRACKS') {
    geniusAlbumTracks(msg.albumId, msg.albumUrl, sender.tab?.windowId)
      .then(sendResponse)
      .catch(err => sendResponse({ ok: false, error: err?.message || String(err) }));
    return true;
  }

  if (msg.type === 'VKD_GENIUS_ARTIST') {
    geniusArtist(msg.artist, msg.albums || [], sender.tab?.windowId)
      .then(artists => sendResponse({ ok: true, artists }))
      .catch(err => sendResponse({ ok: false, error: err?.message || String(err) }));
    return true;
  }

  if (msg.type === 'VKD_GENIUS_ALBUMS') {
    geniusAlbums(msg.ids, sender.tab?.windowId)
      .then(albums => sendResponse({ ok: true, albums }))
      .catch(err => sendResponse({ ok: false, error: err?.message || String(err) }));
    return true;
  }

  if (msg.type === 'VKD_FETCH_IMAGE') {
    fetchImageAsDataUrl(msg.url)
      .then(sendResponse)
      .catch(err => sendResponse({ ok: false, error: err?.message || String(err) }));
    return true;
  }

  if (msg.type === 'VMU_PUERRITO_READ_COVER') {
    readPuerritoCdnCover(msg.url, sender.url)
      .then(sendResponse)
      .catch(err => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  if (msg.type === 'VKD_SCAN_PLAYLISTS') {
    scanPlaylistsInHiddenTab(msg.url, sender.tab?.windowId)
      .then(sendResponse)
      .catch(err => sendResponse({ ok: false, error: err?.message || String(err) }));
    return true;
  }

  if (msg.type === 'VKD_SCAN_PLAYLIST_TRACKS') {
    scanPlaylistTracksInHiddenTab(msg.url, sender.tab?.windowId)
      .then(sendResponse)
      .catch(err => sendResponse({ ok: false, error: err?.message || String(err) }));
    return true;
  }

  return false;
});

chrome.runtime.onConnect.addListener(port => {
  if (port.name !== 'vmu-bulk-dom') return;
  const parent = port.sender?.tab;
  const page = new URL(port.sender?.url || 'about:blank');
  if (parent?.id == null || !/^https:\/\/(?:vk\.ru|vk\.com)$/.test(page.origin)) {
    port.disconnect();
    return;
  }

  let worker;
  let tabId;
  let returnTo;
  let started = false;
  let closed = false;
  let debuggerAttached = false;
  const close = () => {
    closed = true;
    try { worker?.disconnect(); } catch {}
    if (tabId != null) {
      void closeScanTab(tabId, returnTo);
      tabId = null;
    }
  };
  function done(result) {
    if (closed) return;
    try { port.postMessage({ type: 'done', ...result }); } catch {}
    close();
  }
  port.onDisconnect.addListener(close);
  port.onMessage.addListener(async job => {
    if (started || closed) return;
    started = true;
    const owner = String(job.ownerId || '');
    const pageOwner = page.pathname.match(/^\/audios(-?\d+)\/?$/)?.[1];
    // the selection window also reads from a community's playlist grid
    // (/music/catalog/…) or a playlist page, where the owner comes from the job
    const musicPage = /^\/music\/(?:catalog|playlist)\//.test(page.pathname);
    if (!/^-?\d+$/.test(owner) || (pageOwner ? owner !== pageOwner : !musicPage && !/^\/audios?\/?$/.test(page.pathname))) {
      done({ ok: false, error: 'Откройте музыку нужного сообщества.' });
      return;
    }
    const paths = {
      library: '/audios' + owner,
      catalog: /^(?:[\w~+=-]|%[\da-f]{2}){1,500}$/i.test(job.sectionId || '') ? '/music/catalog/' + job.sectionId : '/audios' + owner,
      playlist: /^\d+$/.test(String(job.playlistId)) ? '/music/playlist/' + owner + '_' + job.playlistId : '',
    };
    if (!Object.hasOwn(paths, job.kind) || !paths[job.kind]) {
      done({ ok: false, error: 'Не удалось определить страницу для чтения.' });
      return;
    }
    const accessHash = job.kind === 'playlist' && /^[\w-]+$/.test(job.accessHash || '') ? '_' + job.accessHash : '';
    try {
      if (job.kind === 'catalog' && job.activate === true) {
        returnTo = (await chrome.tabs.query({ active: true, windowId: parent.windowId }))[0]?.id;
      }
      const tab = await chrome.tabs.create({
        url: page.origin + paths[job.kind] + accessHash + '#vmu-dom-scan',
        windowId: parent.windowId,
        active: job.kind !== 'playlist' && job.activate === true,
        openerTabId: parent.id,
      });
      tabId = tab.id;
      if (closed) { close(); return; }
      if (tabId == null) throw new Error('Не открылась фоновая вкладка ВК.');
      await chrome.tabs.update(tabId, { autoDiscardable: false });
      if (closed) return;
      // The reader waits for the playlist DOM itself. A slow CDN resource
      // should not block it after the content script is already listening.
      await sendMessageWithRetry(tabId, { type: 'VMU_BULK_DOM_READY' }, 40000);
      if (closed) return;
      // Emulate focus inside the renderer without selecting the tab in Chrome.
      const target = { tabId };
      try {
        await chrome.debugger.attach(target, '1.3');
        debuggerAttached = true;
        if (!closed) await chrome.debugger.sendCommand(target, 'Emulation.setFocusEmulationEnabled', { enabled: true });
      } catch {
        // DOM scrolling and the page-world tail observer still work without debugger access.
      }
      if (closed) return;
      worker = chrome.tabs.connect(tabId, { name: 'vmu-bulk-dom-worker' });
      worker.onMessage.addListener(message => {
        if (closed) return;
        if (message.type === 'progress') port.postMessage(message);
        if (message.type === 'done') done(message);
        if (message.type === 'wake-scroll' && job.kind === 'library') {
          void (async () => {
            if (debuggerAttached) {
              try {
                const wheel = deltaY => chrome.debugger.sendCommand(target, 'Input.dispatchMouseEvent', {
                  type: 'mouseWheel', x: message.x, y: message.y, deltaX: 0, deltaY,
                });
                await wheel(-1000);
                await new Promise(resolve => setTimeout(resolve, 650));
                if (!closed) await wheel(1800);
              } catch {}
            }
            if (!closed) worker.postMessage({ type: 'scroll-ready', id: message.id });
          })().catch(() => {});
        }
      });
      worker.onDisconnect.addListener(() => done({ ok: false, error: 'Фоновая вкладка закрылась до получения результата.' }));
      worker.postMessage({ kind: job.kind, ownerId: owner, playlistId: job.playlistId, expected: job.expected });
    } catch (error) {
      done({ ok: false, error: error.message });
    }
  });
});

// Если читающую вкладку выводили на экран, вернуть ту, что была открыта до неё.
// Если пользователь за это время сам ушёл на другую, не трогаем.
async function closeScanTab(tabId, returnTo) {
  if (returnTo != null) {
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (tab?.active) await chrome.tabs.update(returnTo, { active: true }).catch(() => {});
  }
  await chrome.tabs.remove(tabId).catch(() => {});
}

// One broker connection per background VK tab. The catalog tab runs its own queue.
const puerritoWorkers = new Map();
chrome.runtime.onConnect.addListener(coordinator => {
  if (coordinator.name !== 'vmu-puerrito-queue') return;
  const parent = coordinator.sender?.tab;
  const origin = /^https:\/\/(?:vk\.com|vk\.ru)(?=\/|$)/.exec(coordinator.sender?.url || '')?.[0];
  if (parent?.id == null || !origin) {
    coordinator.disconnect();
    return;
  }

  let tabId;
  let workerWindowId;
  let worker;
  let started = false;
  let finished = false;
  const releaseTab = () => {
    if (workerWindowId != null) {
      const windowId = workerWindowId;
      workerWindowId = null;
      void chrome.windows.remove(windowId).catch(() => {});
      tabId = null;
      return;
    }
    if (tabId == null) return;
    const id = tabId;
    tabId = null;
    void chrome.tabs.remove(id).catch(() => {});
  };
  const finish = result => {
    if (finished) return;
    finished = true;
    if (started) {
      const workers = puerritoWorkers.get(parent.id);
      workers?.delete(coordinator);
      if (workers?.size === 0) puerritoWorkers.delete(parent.id);
    }
    if (result) {
      try { coordinator.postMessage({ type: 'done', ...result }); } catch {}
    }
    try { worker?.disconnect(); } catch {}
    releaseTab();
  };

  coordinator.onDisconnect.addListener(() => finish());
  coordinator.onMessage.addListener(async message => {
    if (finished) return;
    if (message.type === 'stop') {
      if (worker) {
        try { worker.postMessage({ type: 'stop' }); }
        catch (err) { finish({ error: err.message }); }
      } else {
        finish({ stopped: true, processed: 0 });
      }
      return;
    }
    if (message.type !== 'start' || started) return;
    const { playlists } = message;
    const workers = puerritoWorkers.get(parent.id) || new Set();
    if (workers.size >= 3 || !Array.isArray(playlists) || !playlists.length ||
      playlists.some(p => !/^-?\d+_\d+$/.test(p?.id) || typeof p.title !== 'string')) {
      finish({ error: 'Не удалось назначить очередь фоновой вкладке' });
      return;
    }
    started = true;
    workers.add(coordinator);
    puerritoWorkers.set(parent.id, workers);
    try {
      const workerWindow = await createMinimizedWorkerWindow(coordinator.sender.url, parent.windowId);
      workerWindowId = workerWindow.windowId;
      tabId = workerWindow.tabId;
      if (finished) { releaseTab(); return; }
      await chrome.tabs.update(tabId, { autoDiscardable: false });
      if (finished) return;
      await waitForTabComplete(tabId, 20000);
      if (finished) return;
      await sendMessageWithRetry(tabId, { type: 'VMU_PUERRITO_READY' }, 10000);
      if (finished) return;
      worker = chrome.tabs.connect(tabId, { name: 'vmu-puerrito-worker', frameId: 0 });
      worker.onDisconnect.addListener(() => {
        const error = chrome.runtime.lastError?.message;
        if (!finished) finish({ error: error || 'Фоновая вкладка закрылась или перезагрузилась' });
      });
      worker.onMessage.addListener(event => {
        if (finished) return;
        if (event.type === 'done') {
          finish(event);
        } else if (event.type === 'progress' || event.type === 'result') {
          try { coordinator.postMessage(event); } catch { finish(); }
        }
      });
      worker.postMessage({ type: 'start', playlists });
    } catch (err) {
      finish({ error: err.message });
    }
  });
});

// ─── SoundCloud resolving ──────────────────────────────────────────────────
// SoundCloud's public site is backed by a private API that requires a
// `client_id` query param. There's no official way to obtain one — it's
// pulled out of the JS bundle the soundcloud.com homepage loads, same trick
// every third-party SoundCloud downloader uses. Cached in memory + storage
// so we don't re-scrape on every download; re-fetched on the first 401.
let scClientIdCache = null;

async function getCachedClientId() {
  if (scClientIdCache) return scClientIdCache;
  const stored = await chrome.storage.local.get('scClientId');
  if (stored.scClientId) {
    scClientIdCache = stored.scClientId;
    return scClientIdCache;
  }
  return null;
}

async function fetchFreshClientId() {
  const homeRes = await fetch('https://soundcloud.com/', { credentials: 'omit' });
  if (!homeRes.ok) throw new Error('soundcloud.com unreachable (' + homeRes.status + ')');
  const html = await homeRes.text();
  const scriptUrls = [...html.matchAll(/src="(https:\/\/a-v2\.sndcdn\.com\/assets\/[^"]+\.js)"/g)].map(m => m[1]);
  if (!scriptUrls.length) throw new Error('no SoundCloud asset scripts found');

  // The client_id lives in one specific bundle — try from the end, that's
  // usually where the smaller app-shell bundles (as opposed to vendor libs)
  // are listed.
  for (const scriptUrl of scriptUrls.reverse()) {
    const jsRes = await fetch(scriptUrl, { credentials: 'omit' });
    if (!jsRes.ok) continue;
    const js = await jsRes.text();
    const m = js.match(/client_id\s*:\s*"([a-zA-Z0-9]+)"/) || js.match(/client_id=([a-zA-Z0-9]+)/);
    if (m) return m[1];
  }
  throw new Error('client_id not found in SoundCloud bundles');
}

async function getClientId(forceRefresh) {
  if (!forceRefresh) {
    const cached = await getCachedClientId();
    if (cached) return cached;
  }
  const id = await fetchFreshClientId();
  scClientIdCache = id;
  await chrome.storage.local.set({ scClientId: id });
  return id;
}

async function scApiGet(path, clientId) {
  const sep = path.includes('?') ? '&' : '?';
  return fetch(`${path}${sep}client_id=${clientId}`, { credentials: 'omit' });
}

function scSanitize(name) {
  return (name || '').replace(/[<>:"/\\|?*]/g, '').replace(/\s+/g, ' ').trim().slice(0, 200);
}

// Picks the best transcoding we can turn into a plain downloadable URL —
// progressive (a single signed mp3 URL) only. HLS transcodings need an
// m3u8 fetch + segment stitching we don't do for SoundCloud, so tracks that
// only expose HLS are reported as unsupported rather than silently skipped.
function pickProgressiveTranscoding(track) {
  const transcodings = track?.media?.transcodings || [];
  return transcodings.find(t => t.format?.protocol === 'progressive') || null;
}

async function resolveStreamUrl(transcodingUrl, clientId) {
  const res = await scApiGet(transcodingUrl, clientId);
  if (res.status === 401) return { unauthorized: true };
  if (!res.ok) return { error: `stream lookup failed (${res.status})` };
  const data = await res.json();
  return { streamUrl: data.url };
}

async function trackToDescriptor(track, clientId) {
  const artist = track.publisher_metadata?.artist || track.user?.username || 'Unknown';
  const title = track.title || 'Untitled';
  const transcoding = pickProgressiveTranscoding(track);
  if (!transcoding) {
    return { ok: false, title, artist, error: 'нет прямого mp3-потока (только HLS)' };
  }
  const streamRes = await resolveStreamUrl(transcoding.url, clientId);
  if (streamRes.unauthorized) return { ok: false, title, artist, error: 'unauthorized', retry: true };
  if (streamRes.error || !streamRes.streamUrl) return { ok: false, title, artist, error: streamRes.error || 'no stream url' };
  return {
    ok: true,
    title,
    artist,
    filename: scSanitize(`${artist} - ${title}`) + '.mp3',
    url: streamRes.streamUrl,
  };
}

// Batch-fetches full track objects for playlist entries that only came back
// as stubs (id only) in the playlist's own resolve response.
async function fetchFullTracks(ids, clientId) {
  const out = [];
  for (let i = 0; i < ids.length; i += 50) {
    const chunk = ids.slice(i, i + 50);
    const res = await scApiGet(`https://api-v2.soundcloud.com/tracks?ids=${chunk.join(',')}`, clientId);
    if (!res.ok) continue;
    out.push(...await res.json());
  }
  return out;
}

// Share links (on.soundcloud.com/xxx, snd.sc/xxx) 302-redirect to the real
// soundcloud.com/user/track URL — the resolve API 404s if given the short
// link directly, so we need the real URL first. soundcloud.com URLs already
// at their canonical host are passed through untouched (no extra request).
async function canonicalizeUrl(url) {
  let hostname;
  try { hostname = new URL(url).hostname; } catch { return url; }
  if (hostname === 'soundcloud.com') return url;
  try {
    const res = await fetch(url, { redirect: 'follow', credentials: 'omit' });
    return res.url || url;
  } catch {
    return url;
  }
}

async function resolveSoundCloud(rawUrl) {
  if (!/^https?:\/\/([a-z0-9-]+\.)?(soundcloud\.com|snd\.sc)\//i.test(rawUrl || '')) {
    return { ok: false, error: 'это не похоже на ссылку soundcloud.com' };
  }

  const url = await canonicalizeUrl(rawUrl);

  let clientId = await getClientId(false);
  let resolveRes = await scApiGet(`https://api-v2.soundcloud.com/resolve?url=${encodeURIComponent(url)}`, clientId);

  if (resolveRes.status === 401) {
    // Cached client_id died (SoundCloud rotates them) — fetch a fresh one once.
    clientId = await getClientId(true);
    resolveRes = await scApiGet(`https://api-v2.soundcloud.com/resolve?url=${encodeURIComponent(url)}`, clientId);
  }

  if (resolveRes.status === 404) return { ok: false, error: `трек/сет не найден (удалён или приватный) — проверялась ссылка: ${url}` };
  if (!resolveRes.ok) return { ok: false, error: `SoundCloud API вернул ${resolveRes.status}` };

  const data = await resolveRes.json();

  let rawTracks;
  if (data.kind === 'track') {
    rawTracks = [data];
  } else if (data.kind === 'playlist' || data.kind === 'system-playlist') {
    const stubs = (data.tracks || []).filter(t => !t.media);
    const full = (data.tracks || []).filter(t => t.media);
    const fetched = stubs.length ? await fetchFullTracks(stubs.map(t => t.id), clientId) : [];
    rawTracks = [...full, ...fetched];
  } else {
    return { ok: false, error: `неподдерживаемый тип ссылки: ${data.kind || 'unknown'}` };
  }

  if (!rawTracks.length) return { ok: false, error: 'треки не найдены' };

  const descriptors = [];
  for (const t of rawTracks) {
    let d = await trackToDescriptor(t, clientId);
    if (d.retry) {
      clientId = await getClientId(true);
      d = await trackToDescriptor(t, clientId);
    }
    descriptors.push(d);
  }

  const tracks = descriptors.filter(d => d.ok);
  const failed = descriptors.filter(d => !d.ok);
  if (!tracks.length) {
    return { ok: false, error: failed[0]?.error || 'не удалось получить ни одного трека' };
  }
  return { ok: true, tracks, failedCount: failed.length };
}

// ─── Genius (playlist "sort as Genius tracklist" source) ────────────────────
// Genius's own site talks to its unofficial genius.com/api/* endpoints
// (distinct from the documented, API-key-gated api.genius.com) — same calls
// the album page's own React app makes, unauthenticated, no key needed. A
// bare service-worker fetch to them has no real page behind it though (no
// referrer, no cookies a returning visitor would have, nothing a bot-check
// could see as "a browser actually visited this"), which risks Genius
// rate-limiting or blocking it. So instead every Genius request opens the
// real page in a background window (minimized, unfocused — never steals
// focus from VK) and runs the fetch/DOM-read *inside that page's own
// context* via chrome.scripting.executeScript, indistinguishable from an
// ordinary visitor's browser, then closes the window again.

// Resolves once `tabId` finishes loading (or immediately if it already has).
function waitForTabComplete(tabId, timeoutMs = 15000) {
  return chrome.tabs.get(tabId).then(tab => {
    if (tab.status === 'complete') return;
    return new Promise((resolve, reject) => {
      let done = false;
      const finish = fn => {
        if (done) return;
        done = true;
        chrome.tabs.onUpdated.removeListener(listener);
        clearTimeout(timer);
        fn();
      };
      const listener = (id, info) => {
        if (id === tabId && info.status === 'complete') finish(resolve);
      };
      chrome.tabs.onUpdated.addListener(listener);
      const timer = setTimeout(() => finish(() => reject(new Error('hidden_page_load_timeout'))), timeoutMs);
    });
  });
}

// Navigate only after the blank worker window has been minimized. Do not
// focus the source window for each job: that interrupts the user's work.
async function createMinimizedWorkerWindow(url, originalWindowId) {
  const win = await chrome.windows.create({ url: 'about:blank', focused: false, state: 'minimized', type: 'popup' });
  await chrome.windows.update(win.id, { state: 'minimized', focused: false }).catch(() => {});
  try {
    if (win.tabs?.[0]?.id == null) throw new Error('Не удалось создать фоновую вкладку');
    await chrome.tabs.update(win.tabs[0].id, { url });
  } catch (error) {
    await chrome.windows.remove(win.id).catch(() => {});
    throw error;
  }
  return { windowId: win.id, tabId: win.tabs?.[0]?.id };
}

// Runs a self-contained function in Genius and closes its window afterwards.
async function runInGeniusPage(url, func, args = [], originalWindowId) {
  const win = await chrome.windows.create({ url, focused: false, state: 'minimized', type: 'popup' });
  // 'minimized' at creation time is unreliable on some platforms — reassert it.
  await chrome.windows.update(win.id, { state: 'minimized', focused: false }).catch(() => {});
  // Minimizing a freshly-created window shuffles the OS-level window stack
  // on Windows (verified live via the same pattern in scanPlaylistsInHiddenTab
  // below) and can surface some OTHER unrelated recently-used window/tab
  // instead of leaving the user's actual foreground tab alone — re-focus it
  // explicitly to undo that.
  if (originalWindowId != null) {
    chrome.windows.update(originalWindowId, { focused: true }).catch(() => {});
  }
  const tabId = win.tabs?.[0]?.id;
  try {
    if (!tabId) throw new Error('genius_window_no_tab');
    await waitForTabComplete(tabId);
    const [injection] = await chrome.scripting.executeScript({ target: { tabId }, func, args });
    const value = injection?.result;
    if (!value) throw new Error('genius_no_result');
    if (!value.ok) throw new Error(value.error || 'genius_page_failed');
    return value.data;
  } finally {
    chrome.windows.remove(win.id).catch(() => {});
  }
}

// ─── Playlist duplicate check: scan the real playlist list in a hidden tab ──
// audio.getPlaylists (VK's internal web API) required hand-parsing the
// access_token out of localStorage and reconstructing the client_id, and the
// whole paginated fetch had to finish inside one 15s window — fragile for any
// account with a lot of playlists, and any failure (timeout, token hiccup)
// silently proceeded as "no duplicate found" with zero feedback. Instead of
// calling the API, open the owner's own /audios page in a background window
// (same trick as runInGeniusPage above) and let our own content.js — already
// auto-injected there via manifest content_scripts, no extra host permission
// needed — click "Показать все" and scroll the catalog list until every
// playlist cell is mounted, then read titles straight off the DOM: exactly
// what a user would see if they checked by hand.
// content.js's VMU_SCAN_PLAYLISTS listener is registered once the content
// script runs, which races the window's 'complete' status slightly (SPA
// hydration, document_idle timing) — retry on "no receiving end" instead of
// failing on the first attempt.
function sendMessageWithRetry(tabId, message, timeoutMs) {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs;
    const attempt = () => {
      chrome.tabs.sendMessage(tabId, message, res => {
        const err = chrome.runtime.lastError;
        if (err || !res) {
          if (Date.now() >= deadline) { reject(new Error(err?.message || 'scan_timeout')); return; }
          setTimeout(attempt, 400);
          return;
        }
        resolve(res);
      });
    };
    attempt();
  });
}

async function scanPlaylistsInHiddenTab(url, originalWindowId) {
  if (!url) throw new Error('scan_no_url');
  // Chrome flatly rejects a window placed fully off-screen ("Bounds must be
  // at least 50% within visible screen space" — verified live), so
  // state:'minimized' is the only way to keep this window out of the user's
  // way. Minimizing on creation shuffles the OS-level window stack on
  // Windows (verified live) and can surface some OTHER unrelated
  // recently-used window/tab instead of leaving the user's actual
  // foreground tab alone — so immediately after creating it, explicitly
  // re-focus whatever window the request actually came from, undoing
  // whatever the OS did in between regardless of the exact mechanism.
  const win = await chrome.windows.create({
    url, focused: false, state: 'minimized', type: 'popup',
  });
  if (originalWindowId != null) {
    chrome.windows.update(originalWindowId, { focused: true }).catch(() => {});
  }
  const tabId = win.tabs?.[0]?.id;
  try {
    if (!tabId) throw new Error('scan_window_no_tab');
    // The catalog can be ready while unrelated page resources are still loading.
    const result = await sendMessageWithRetry(tabId, { type: 'VMU_SCAN_PLAYLISTS' }, 30000);
    if (!result.ok) throw new Error(result.error || 'scan_failed');
    return { ok: true, playlists: result.playlists || [], complete: result.complete === true };
  } finally {
    chrome.windows.remove(win.id).catch(() => {});
  }
}

// Same hidden-window trick as scanPlaylistsInHiddenTab above, pointed at a
// single playlist's own shareable URL (vk.ru/music/playlist/<owner>_<id>)
// instead of the owner's /audios list — content.js auto-injected there reads
// the real rendered track rows off the page (expandPlaylistModal, scoped to
// document.body since this URL renders the playlist as a full page, not a
// modal) rather than going through VK's internal API client, which is the
// same reliability trade-off scanPlaylistsInHiddenTab already made for the
// duplicate-playlist scan.
async function scanPlaylistTracksInHiddenTab(url, originalWindowId) {
  if (!url) throw new Error('scan_no_url');
  const win = await chrome.windows.create({
    url, focused: false, state: 'minimized', type: 'popup',
  });
  if (originalWindowId != null) {
    chrome.windows.update(originalWindowId, { focused: true }).catch(() => {});
  }
  const tabId = win.tabs?.[0]?.id;
  try {
    if (!tabId) throw new Error('scan_window_no_tab');
    await waitForTabComplete(tabId, 20000);
    const result = await sendMessageWithRetry(tabId, { type: 'VMU_SCAN_PLAYLIST_TRACKS' }, 30000);
    if (!result.ok) throw new Error(result.error || 'scan_failed');
    return { ok: true, tracks: result.tracks || [] };
  } finally {
    chrome.windows.remove(win.id).catch(() => {});
  }
}

async function geniusSearch(query, originalWindowId) {
  if (!query || !query.trim()) return { ok: false, error: 'пустой запрос' };
  try {
    const albums = await runInGeniusPage('https://genius.com/', async (q) => {
      try {
        const res = await fetch('/api/search/album?q=' + encodeURIComponent(q), { credentials: 'same-origin' });
        if (!res.ok) return { ok: false, error: 'Genius API вернул ' + res.status };
        const data = await res.json();
        const hits = data?.response?.sections?.[0]?.hits || [];
        const found = hits
          .filter(h => h.type === 'album' && h.result)
          .map(h => ({
            id: h.result.id,
            name: h.result.name || '',
            artist: h.result.artist?.name || '',
            release: h.result.release_date_for_display || '',
            cover: h.result.cover_art_thumbnail_url || h.result.cover_art_url || null,
            // Full-res variant for the cover-text-overlay editor (vs. the thumbnail
            // above, used for the small result-list icon) — falls back to the
            // thumbnail if Genius didn't send a separate full-size URL.
            coverFull: h.result.cover_art_url || h.result.cover_art_thumbnail_url || null,
            url: h.result.url,
          }));
        if (!found.length) return { ok: false, error: 'ничего не найдено на Genius' };
        return { ok: true, data: found };
      } catch (e) {
        return { ok: false, error: e?.message || String(e) };
      }
    }, [query], originalWindowId);
    return { ok: true, albums };
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
}

// Loads the album page directly when albumId isn't already known (e.g. the
// user pasted a genius.com/albums/... link instead of using search) so
// window.__PRELOADED_STATE__ can supply its numeric id, then paginates that
// same page's own /api/albums/{id}/tracks. Genius doesn't embed the actual
// tracklist in the page's initial state, only the id, so the follow-up calls
// are still needed — just run in-page now instead of bare from the worker.
async function geniusAlbumTracks(albumId, albumUrl, originalWindowId) {
  const url = albumUrl || 'https://genius.com/';
  try {
    const tracks = await runInGeniusPage(url, async (knownId) => {
      try {
        let id = knownId;
        if (!id) id = window.__PRELOADED_STATE__?.islands?.album?.id;
        // Genius moves the id around in that state; its analytics block on the
        // same page has kept naming the album as album_id / albumId.
        for (const script of id ? [] : document.scripts) {
          id = script.textContent.match(/\\?"album(?:_id|Id)\\?":\s*(\d+)/)?.[1];
          if (id) break;
        }
        if (!id) return { ok: false, error: 'не нашёл id альбома на странице' };
        const out = [];
        let nextPage = 1, guard = 0;
        while (nextPage && guard++ < 10) {
          const res = await fetch(`/api/albums/${id}/tracks?page=${nextPage}`, { credentials: 'same-origin' });
          if (!res.ok) break;
          const data = await res.json();
          const pageTracks = data?.response?.tracks || [];
          for (const t of pageTracks) out.push({ number: t.number || 0, title: t.song?.title || '', artist: t.song?.artist_names || '' });
          nextPage = data?.response?.next_page || null;
        }
        if (!out.length) return { ok: false, error: 'треклист альбома пуст' };
        out.sort((a, b) => a.number - b.number);
        return { ok: true, data: out };
      } catch (e) {
        return { ok: false, error: e?.message || String(e) };
      }
    }, [albumId || null], originalWindowId);
    return { ok: true, tracks };
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
}

// Everyone on Genius who goes by this name, each with all of the albums.
// `albums`: a few names of the artist's own, for when the search by name fails:
// «Guf» is «Гуф (Guf)» there, and only his albums lead to him.
const geniusArtist = (artist, albums, originalWindowId) => runInGeniusPage('https://genius.com/', async (artist, titles) => {
  const read = async path => {
    const res = await fetch('/api' + path, { credentials: 'same-origin' });
    if (!res.ok) throw new Error('Genius API вернул ' + res.status);
    return (await res.json()).response || {};
  };
  const key = text => String(text || '').toLowerCase().replace(/ё/g, 'е').replace(/\$/g, 's').replace(/[^\p{L}\p{N}]+/gu, '');
  const names = text => [text.replace(/\s*\([^()]*\)\s*/g, ' '), ...[...text.matchAll(/\(([^()]*)\)/g)].map(m => m[1])].map(key).filter(Boolean);
  const hits = found => (found.sections?.[0]?.hits || []).map(h => h.result).filter(r => r?.id);
  try {
    const want = key(artist), found = new Map();
    for (const a of hits(await read('/search/artist?q=' + encodeURIComponent(artist)))) if (names(a.name).includes(want)) found.set(a.id, a.name);
    for (const title of titles) {
      if (found.size) break;
      for (const album of hits(await read('/search/album?q=' + encodeURIComponent(title + ' ' + artist)))) {
        if (!names(album.name).includes(key(title))) continue;
        for (const a of album.primary_artists || [album.artist]) if (a && names(a.name).some(n => n.startsWith(want))) found.set(a.id, a.name);
      }
    }
    if (!found.size) return { ok: false, error: 'На Genius такого артиста нет' };
    const out = [];
    for (const [id, name] of [...found].slice(0, 4)) {
      const all = [];
      for (let page = 1; page && all.length < 1000;) {
        const part = await read(`/artists/${id}/albums?page=${page}&per_page=50`);
        for (const a of part.albums || []) {
          const at = a.release_date_components || {};
          all.push({ id: a.id, name: String(a.name || '').trim(), type: a.album_type || 'album', year: at.year || 0, month: at.month || 0, day: at.day || 0, url: a.url, cover: a.cover_art_thumbnail_url || '' });
        }
        page = part.next_page;
      }
      out.push({ id, name, albums: all });
    }
    return { ok: true, data: out };
  } catch (e) {
    return { ok: false, error: e?.message || String(e) };
  }
}, [artist, albums], originalWindowId);

// The titles of several albums: id -> [title], in their order.
const geniusAlbums = (ids, originalWindowId) => runInGeniusPage('https://genius.com/', async ids => {
  const out = {};
  let next = 0;
  try {
    await Promise.all([0, 1, 2].map(async () => {
      while (next < ids.length) {
        const id = ids[next++], tracks = [];
        for (let page = 1; page && tracks.length < 500;) {
          const res = await fetch(`/api/albums/${id}/tracks?page=${page}&per_page=50`, { credentials: 'same-origin' });
          if (!res.ok) throw new Error('Genius API вернул ' + res.status);
          const part = (await res.json()).response || {};
          tracks.push(...part.tracks || []);
          page = part.next_page;
        }
        out[id] = tracks.sort((a, b) => (a.number || 0) - (b.number || 0)).map(t => String(t.song?.title || '').trim()).filter(Boolean);
      }
    }));
    return { ok: true, data: out };
  } catch (e) {
    return { ok: false, error: e?.message || String(e) };
  }
}, [ids], originalWindowId);

// Fetches an image cross-origin and hands it back to content.js as a data:
// URL — used by the cover-text-overlay editor to load a Genius cover onto a
// <canvas>. Drawing a cross-origin <img> straight onto canvas taints it
// (getImageData/toBlob throw) unless the remote server opts in with CORS
// headers, which Genius's image CDN doesn't reliably do. Fetching here in
// the service worker sidesteps that: with host_permissions for the target
// origin, the extension's own fetch isn't subject to the page's CORS
// restrictions. Returned as a data: URL (base64 string) rather than the raw
// ArrayBuffer since that's guaranteed to survive chrome.runtime.sendMessage
// without relying on structured-clone support for binary payloads.
async function fetchImageAsDataUrl(url, imageOnly = false) {
  if (!url) return { ok: false, error: 'пустой URL' };
  const options = { credentials: 'omit' };
  if (imageOnly) Object.assign(options, { redirect: 'error', signal: AbortSignal.timeout(7000) });
  const res = await fetch(url, options);
  if (!res.ok) return { ok: false, error: 'HTTP ' + res.status };
  const mime = res.headers.get('content-type') || 'image/jpeg';
  if (imageOnly && !res.headers.get('content-type')?.startsWith('image/')) return { ok: false };
  const buf = await res.arrayBuffer();
  if (imageOnly && buf.byteLength > 5 * 1024 * 1024) return { ok: false };
  const bytes = new Uint8Array(buf);
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return { ok: true, dataUrl: `data:${mime};base64,${btoa(binary)}` };
}

async function readPuerritoCdnCover(url, source) {
  const page = new URL(source);
  const image = new URL(url);
  if (page.protocol !== 'https:' || !['vk.com', 'vk.ru'].includes(page.hostname) ||
      image.protocol !== 'https:' || !/(^|\.)(userapi\.com|vkuserphoto\.ru)$/.test(image.hostname)) {
    return { ok: false };
  }
  return fetchImageAsDataUrl(image.href, true);
}
// File chunks stay in extension messaging. The VK page never opens the worker port.
chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (message?.type !== 'VMU_WORKER_FILE_CHUNK' || sender.id !== chrome.runtime.id || !sender.tab
    || !/^https:\/\/vk\.(?:ru|com)\/(?:audio(?:s(?:-?\d+)?|Default)?|music)(?:[\/?#]|$)/.test(sender.url || '')) return;
  const { url, start, token, profile } = message;
  if (!/^\/extension\/files\/[0-9a-f]{32}\/\d{1,3}$/.test(url)
    || !Number.isSafeInteger(start) || start < 0 || start >= 200 * 1024 * 1024
    || !/^[a-zA-Z0-9_-]{32,128}$/.test(token) || !/^[a-zA-Z0-9_-]{1,64}$/.test(profile)) {
    reply({ ok: false, error: 'invalid_file_request' });
    return;
  }
  (async () => {
    const response = await fetch('http://127.0.0.1:8765' + url, {
      headers: { Authorization: 'Bearer ' + token, 'X-VMU-Profile': profile,
        Range: `bytes=${start}-${start + 512 * 1024 - 1}` },
      redirect: 'error', signal: AbortSignal.timeout(10000),
    });
    const range = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(response.headers.get('Content-Range') || '');
    if (response.status !== 206 || !range || Number(range[1]) !== start) throw new Error('HTTP ' + response.status);
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (!bytes.length || bytes.length > 512 * 1024 || start + bytes.length !== Number(range[2]) + 1) {
      throw new Error('invalid_chunk');
    }
    let binary = '';
    for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
    reply({ ok: true, base64: btoa(binary), total: Number(range[3]) });
  })().catch(error => reply({ ok: false, error: error.message || String(error) }));
  return true;
});

