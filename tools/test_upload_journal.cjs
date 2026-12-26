// Upload journal (content.js «Журнал заливок»): backfill grouping, the
// record queue and its flush to the site, the list index. Run: node tools/test_upload_journal.cjs
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'content.js'), 'utf8');
const start = source.indexOf('  const UPJ_QUEUE_KEY');
const end = source.indexOf('  // ── режим Scroll Lock ──');
assert.ok(start > 0 && end > start, 'journal block not found');
const code = source.slice(start, end);

function makeContext(responder) {
  const store = {};
  const calls = [];
  const invalidated = [];
  const context = {
    console: { warn() {}, info() {}, log() {} },
    Math, Date, Number, String, Array, Map, Set, Promise, JSON, Object,
    setTimeout: () => 0, clearTimeout() {}, setInterval: () => 0,
    document: { hidden: false },
    window: { addEventListener() {}, removeEventListener() {} },
    vkViewerId: '512',
    upj: { active: false },
    showProgressToast() {},
    pageCall: async () => { throw new Error('unused'); },
    chrome: {
      storage: { local: {
        get: (key, cb) => cb({ [key]: store[key] }),
        set: (obj, cb) => { Object.assign(store, JSON.parse(JSON.stringify(obj))); cb(); },
      } },
      runtime: {
        lastError: null,
        sendMessage: (msg, cb) => { calls.push(msg); Promise.resolve(responder(msg)).then(cb); },
      },
    },
  };
  vm.createContext(context);
  vm.runInContext(code + `
    this.api = { upjClusterBackfill, upjRecord, upjFlush, upjBuildList, upjRecordNativeRow,
      upjAlbumKey, upjParseFullId, upjQueueUpdate, UPJ_QUEUE_KEY };
    upjInvalidate = owner => this.invalidated.push(owner);`, Object.assign(context, { invalidated }));
  return { api: context.api, store, calls, invalidated };
}

async function main() {
  // ── backfill grouping ──
  {
    const { api } = makeContext(() => ({ ok: true }));
    const t0 = 1765650000;
    const tracks = [
      [10, t0, 'A', 'one'], [11, t0 + 60, 'A', 'two'], [12, t0 + 120, 'B', 'x'],
      [20, t0 + 5000, 'C', 'late'],            // > 10 min later: new session
      [9, t0 - 30, 'A', 'zero'],                // out of order input
    ];
    const playlists = [
      { id: 441, title: 'Album', count: 9, ids: [9, 10, 11] },
      { id: 7, title: 'Big compilation', count: 70, ids: [10, 12] },
    ];
    const rows = api.upjClusterBackfill(tracks, playlists);
    assert.deepEqual(Array.from(rows, r => r.audio_id), [9, 10, 11, 12, 20], 'sorted by time');
    const g = Object.fromEntries(rows.map(r => [r.audio_id, r.group]));
    assert.equal(g[9], `bf:${t0 - 30}:441`);
    assert.equal(g[10], g[9], 'smallest playlist wins');
    assert.equal(g[11], g[9]);
    assert.equal(g[12], `bf:${t0 - 30}:7`, 'same session, other album');
    assert.equal(g[20], `bf:${t0 + 5000}:0`, 'new session, no playlist');
    assert.equal(rows.find(r => r.audio_id === 10).album, 'Album');
    assert.equal(rows.find(r => r.audio_id === 20).album, '');
    assert.equal(rows[0].artist, 'A');
  }

  // ── list index ──
  {
    const { api } = makeContext(() => ({ ok: true }));
    const list = api.upjBuildList({
      groups: [{ key: 'g1', album: 'X', source: 'ext' }, { key: 'g2', album: '', source: 'backfill' }],
      tracks: [[5, 200, 0], [4, 100, 0], [3, 50, 1], [99, 1, 7]],
    });
    assert.equal(list.groups[0].count, 2);
    assert.equal(list.groups[0].min, 100);
    assert.equal(list.groups[0].max, 200);
    assert.deepEqual(Array.from(list.groups[0].ids), [5, 4]);
    assert.equal(list.byId.get(3).g, 1);
    assert.equal(list.byId.has(99), false, 'track of an unknown group ignored');
  }

  // ── record + flush ──
  {
    let reply = { ok: false, error: 'not_configured' };
    const { api, store, calls, invalidated } = makeContext(msg => (msg.action === 'call' ? reply : { ok: true }));
    const tracker = { id: 'retry-id', journalBatch: 'first-pass-id' };
    api.upjRecordNativeRow(tracker, { tags: { TALB: ' Trapocalypsis ', TPE1: 'Yung Trappa', TIT2: 'GTA' } },
      { id: '-206614096_456244828', addedAt: 1765652460 });
    api.upjRecordNativeRow(tracker, { tags: {} }, { id: 'garbage' });                  // no id: skipped
    // a track of an album from disk without the album tag goes by the album's title
    api.upjRecordNativeRow({ ...tracker, playlist: { ownerId: '-206614096', albums: [{ title: 'Папка' }] } },
      { tags: { TIT2: 't1' }, place: { album: 0, order: 0 } }, { id: '-206614096_500', addedAt: 1765652000 });
    api.upjRecord([{ owner: '-1', audio_id: 1, group: 'g', uploaded_at: 5 }]);          // bad time: dropped
    await api.upjQueueUpdate(() => null);
    let queue = store[api.UPJ_QUEUE_KEY];
    assert.equal(queue.length, 2);
    assert.equal(queue[0].group, `up:first-pass-id:${api.upjAlbumKey('trapocalypsis')}`, 'retry keeps the first pass group');
    assert.equal(queue[0].album, 'Trapocalypsis');
    assert.equal(queue[0].uploaded_at, 1765652460);
    assert.equal(queue[0].account, '512');
    assert.equal(queue[1].album, 'Папка');
    assert.equal(queue[1].group, `up:first-pass-id:${api.upjAlbumKey('папка')}`);
    assert.equal(queue[1].uploaded_at, 1765652000);

    await api.upjFlush();                                   // no key yet: kept
    assert.equal(store[api.UPJ_QUEUE_KEY].length, 2);

    reply = { ok: true, value: { ok: true, written: 2 } };
    await api.upjFlush();
    const sent = calls.filter(c => c.action === 'call' && c.call === 'record');
    const last = sent[sent.length - 1];
    assert.equal(last.body.owner_id, -206614096);
    assert.equal(last.body.account_id, 512);
    assert.equal(last.body.source, 'ext');
    assert.equal(last.body.tracks.length, 2, 'one owner+account → one request');
    assert.deepEqual(Object.keys(last.body.tracks[0]).sort(), ['album', 'artist', 'audio_id', 'group', 'title', 'uploaded_at']);
    assert.equal(store[api.UPJ_QUEUE_KEY].length, 0, 'sent records leave the queue');
    assert.deepEqual(invalidated, ['-206614096']);

    // a refusal of the data itself is dropped, a site outage is kept
    api.upjRecord([{ owner: '-5', audio_id: 7, group: 'g', uploaded_at: 1765650000 }]);
    reply = { ok: false, status: 503, error: 'http_503' };
    await api.upjFlush();
    assert.equal(store[api.UPJ_QUEUE_KEY].length, 1);
    reply = { ok: false, status: 400, error: 'invalid_track' };
    await api.upjFlush();
    assert.equal(store[api.UPJ_QUEUE_KEY].length, 0);

    // 1200 records of one owner go out in 500-record parts
    const many = Array.from({ length: 1200 }, (_, i) => ({ owner: '-9', audio_id: i + 1, group: 'g', uploaded_at: 1765650000, account: '512' }));
    api.upjRecord(many);
    reply = { ok: true, value: { ok: true } };
    const before = calls.length;
    await api.upjFlush();
    const parts = calls.slice(before).map(c => c.body.tracks.length);
    assert.deepEqual(parts, [500, 500, 200]);
  }

  // the retry cache carries the journal batch across the reload
  assert.ok(source.includes('journalBatch: tracker.journalBatch,'), 'retry cache stores journalBatch');
  assert.ok(source.includes('tracker.journalBatch = retry?.journalBatch || retry?.id || tracker.id;'));
  assert.ok(!/openPlaylistMakerPanel|vmu-plmake-btn/.test(source), '«Плейлист из файлов» is gone');

  console.log('Upload journal checks passed');
}

main().catch(err => { console.error(err); process.exit(1); });
