const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../content.js'), 'utf8');
const retryCode = source.slice(source.indexOf('  function isNativeUploadLimit('),
  source.indexOf('  function revealNativeUploadUI('));
const albumCode = source.slice(source.indexOf('  // ALB-PURE-BEGIN'), source.indexOf('  // ALB-PURE-END'));
const url = 'https://vk.com/audios-123';
const session = new Map();
const cache = new Map();
const account = { exhausted: false, bumps: 0, limits: [], playlists: [], journal: [], kept: [], left: [] };

function page(tracker, href = url) {
  const timers = new Map();
  const uploads = [];
  const messages = [];
  const savedLimits = new Map();
  let nextTimer = 0;
  let reloads = 0;
  const context = vm.createContext({
    nativeUploadTracker: tracker, autoPlaylistRunning: false,
    NATIVE_UPLOAD_ACTIVE: new Set(['preparing', 'waiting', 'uploading', 'saving', 'retry']),
    NATIVE_UPLOAD_CANCELLABLE: new Set(['preparing', 'waiting', 'uploading', 'retry']),
    setTimeout: callback => { timers.set(++nextTimer, callback); return nextTimer; },
    clearTimeout: id => timers.delete(id),
    renderNativeUploadTracker: current => context.scheduleNativeUploadRetry(current),
    resetUploadTrackerDeadline() {},
    location: { href, reload: () => { reloads++; } },
    window: { postMessage: message => messages.push(message) },
    chrome: { storage: { local: { async set(values) {
      for (const [key, value] of Object.entries(values)) savedLimits.set(key, value);
    } } } },
    sessionStorage: {
      getItem: key => session.get(key), setItem: (key, value) => session.set(key, value),
      removeItem: key => session.delete(key),
    },
    IDBKeyRange: { upperBound: value => value },
    indexedDB: {
      open() {
        const request = {};
        queueMicrotask(() => request.onsuccess());
        request.result = {
          close() {},
          transaction() {
            const store = {
              index: () => ({ openKeyCursor: () => ({}) }),
              put: value => cache.set(value.id, value),
              delete: id => cache.delete(id),
              get(id) {
                const request = { result: cache.get(id) };
                queueMicrotask(() => request.onsuccess());
                return request;
              },
            };
            const transaction = { objectStore: () => store };
            setImmediate(() => transaction.oncomplete());
            return transaction;
          },
        };
        return request;
      },
    },
    showProgressToast() {},
    vkViewerId: '512',
    getAccountUploadState: () => ({ count: 0, limitAt: null, exhausted: account.exhausted }),
    bumpTodayUploadCount: () => { account.bumps++; },
    upjRecordNativeRow: (tracker, row, saved) => account.journal.push({ batch: tracker.journalBatch, id: saved?.id }),
    markAccountUploadLimit: (id, at) => account.limits.push({ id, at }),
    enqueueAutoPlaylist: (items, settled, ownerId, release, queue) => account.playlists.push({ items, ownerId, release, queue }),
    openVkUploadDialog: async expected => expected === href,
    queKeep: async (owner, items, albums, done, opts) => { account.kept.push({ owner, items, done, opts }); return ['g1']; },
    queWithRest: albums => albums, queDone: (owner, id, audioId) => account.left.push({ owner, id, audioId }), getVkUserId: () => '-123',
    handoffFilesNatively: async (files, retry) => uploads.push({ files, retry }),
    console,
  });
  vm.runInContext(albumCode + retryCode, context);
  return {
    context, uploads, timers, messages, savedLimits,
    get reloads() { return reloads; },
    async runRetry() {
      for (const [id, callback] of timers) {
        timers.delete(id);
        await callback();
      }
    },
  };
}

function makeTracker(id, states, options = {}) {
  return {
    id, url, handedOff: true, retryPass: false, playlist: { ownerId: '-123' },
    rows: states.map((state, index) => ({
      index, state, reason: '', attemptId: String(index),
      retryFile: { name: index + '.mp3', size: 64 },
      transferName: index + '.mp3', tags: { TIT2: index + ' title' },
    })),
    ...options,
  };
}

function finish(page, trackId, outcome) {
  page.context.updateNativeUploadTracker({ type: 'VK_UPLOAD_DONE', trackId, ...outcome });
}

async function main() {
  const tracker = makeTracker('initial', [
    'uploading', 'uploading', 'uploading', 'cancelled', 'unconfirmed', 'uploading',
  ]);
  const initial = page(tracker);
  finish(initial, '1', { error: true });
  finish(initial, '2', { error: true, errorCode: 270 });
  assert.equal(initial.timers.size, 0, 'wait for the main pass');
  finish(initial, '0', { confirmed: true });
  finish(initial, '5', { error: true, aborted: true });
  await initial.runRetry();
  assert.equal(initial.reloads, 1);
  assert.equal(cache.size, 1);

  const resumed = page(null);
  await resumed.context.resumeNativeUploadRetry();
  assert.equal(resumed.uploads.length, 1);
  assert.equal(Array.from(resumed.uploads[0].files, file => file.name).join(), '1.mp3,5.mp3');
  assert.equal(resumed.uploads[0].files[0], tracker.rows[1].retryFile, 'use the prepared file');
  assert.equal(resumed.uploads[0].retry.playlist.confirmed[0].file.name, '0.mp3');
  assert.equal(cache.size, 0);
  await resumed.context.resumeNativeUploadRetry();
  assert.equal(resumed.uploads.length, 1, 'consume the retry exactly once');

  for (const { id, outcome, opts, cancel } of [
    { id: 'rate-limit', outcome: { error: true, errorCode: 429 } },
    { id: 'user-cancelled', outcome: { error: true, aborted: true }, cancel: true },
    { id: 'second-failure', outcome: { error: true }, opts: { retryPass: true } },
  ]) {
    const batch = makeTracker(id, ['uploading'], opts);
    batch.rows[0].cancelRequested = cancel;
    const current = page(batch);
    finish(current, '0', outcome);
    assert.equal(current.timers.size, 0, id);
    assert.equal(current.reloads, 0, id);
  }

  const failure = page(makeTracker('other-page', ['uploading']));
  finish(failure, '0', { error: true });
  await failure.runRetry();
  const differentPage = page(null, 'https://vk.com/audios456');
  await differentPage.context.resumeNativeUploadRetry();
  assert.equal(differentPage.uploads.length, 0);
  assert.equal(cache.size, 0);
  const limited = makeTracker('partial-limit', ['done', 'uploading', 'waiting', 'saving', 'retry']);
  const active = page(limited);
  const firstErrorAt = Date.now() - 150;
  const limitsBefore = account.limits.length;
  finish(active, '1', { error: true, errorCode: 429, errorAt: firstErrorAt, accountId: '512' });
  assert.equal(active.messages[0].type, 'VMU_STOP_UPLOAD_BATCH');
  assert.equal(active.messages[0].batchId, limited.id);
  active.context.updateNativeUploadTracker({
    type: 'VK_UPLOAD_BATCH_STOPPED', batchId: limited.id, trackIds: ['2'],
  });
  assert.deepEqual(limited.rows.map(row => row.state), ['done', 'error', 'cancelled', 'saving', 'error']);
  finish(active, '3', { confirmed: true });
  assert.deepEqual(limited.rows.map(row => row.state), ['done', 'error', 'cancelled', 'done', 'error']);
  finish(active, '2', { error: true, errorCode: 429, errorAt: Date.now() });
  assert.equal(active.messages.length, 1, 'stop the batch only once');
  const limit = active.savedLimits.get('vmuUploadLimit:partial-limit');
  assert.equal(limit.occurredAtMs, firstErrorAt);
  assert.equal(limit.occurredAt, new Date(firstErrorAt).toISOString());
  assert.equal(limit.accountId, '512');
  assert.equal(active.timers.size, 0, 'do not retry after a VK limit');
  assert.deepEqual(account.limits.at(-1), { id: '512', at: firstErrorAt }, 'pin the account at the first refusal');
  assert.equal(account.limits.length, limitsBefore + 1, 'pin once per batch');
  assert.ok(account.bumps >= 2, 'count confirmed uploads');

  // What the limit has left over is told from the user's own cancellations.
  assert.deepEqual(limited.rows.map(row => !!row.limited), [false, true, true, false, true]);
  const queued = makeTracker('queued', ['uploading']);
  queued.rows[0].place = { album: 0, order: 0, queued: 'q7' };
  finish(page(queued), '0', { confirmed: true, savedAudio: { id: '-123_9' } });
  assert.deepEqual(account.left, [{ owner: '-123', id: 'q7', audioId: '-123_9' }], 'a saved track leaves the queue');

  // Account already out of uploads: no reload, rows end as errors.
  account.exhausted = true;
  const exhaustedTracker = makeTracker('exhausted', ['done', 'uploading']);
  const exhausted = page(exhaustedTracker);
  finish(exhausted, '1', { error: true });
  assert.equal(exhausted.timers.size, 0, 'no retry pass when the account is exhausted');
  assert.equal(exhaustedTracker.rows[1].state, 'error');
  await exhausted.runRetry();
  assert.equal(exhausted.reloads, 0);

  // Exhausted between the first pass and the reload: no upload, the
  // confirmed tracks still go to the playlist.
  account.exhausted = false;
  const late = page(makeTracker('late-limit', ['done', 'uploading']));
  finish(late, '1', { error: true });
  await late.runRetry();
  assert.equal(late.reloads, 1);
  account.exhausted = true;
  const lateResumed = page(null);
  await lateResumed.context.resumeNativeUploadRetry();
  assert.equal(lateResumed.uploads.length, 0, 'no retry after reload when exhausted');
  assert.equal(account.playlists.length, 1);
  assert.equal(account.playlists[0].items[0].file.name, '0.mp3');
  assert.equal(account.playlists[0].queue.group, 'g1', 'the rest will join this playlist');
  assert.equal(account.kept.length, 1, 'files that could not be retried wait in the queue');
  assert.equal(account.kept[0].items[0].file.name, '1.mp3');
  assert.equal(account.kept[0].opts.ready, true, 'they are prepared already');
  assert.equal(cache.size, 0);
  console.log('Native upload retry checks passed');
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
