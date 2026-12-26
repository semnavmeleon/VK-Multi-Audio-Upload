// Ревизия в «Собрать список»: повторные заливки, треки без плейлиста, метка,
// написание артистов, двойники, пропажи, прирост. node tools/test_review.cjs
const fs = require('fs'), path = require('path'), vm = require('vm'), assert = require('assert/strict');
const source = fs.readFileSync(path.join(__dirname, '..', 'content.js'), 'utf8');
const box = vm.createContext({ Date });
vm.runInContext(source.slice(source.indexOf('// REV-PURE-BEGIN'), source.indexOf('// REV-PURE-END'))
  + '\nObject.assign(this, { revBuild, revWhole, revState, revGone, revPlaysAdd, revPlaysBase, revSwapOrder, revKey, revArtists, revNamesakes });', box);
const same = (a, b, msg) => assert.deepEqual(JSON.parse(JSON.stringify(a)), b, msg);

const M = ' [vk.com/x]';
const T = (n, artist, title, duration = 100, extra) => ({ id: '-1_' + n, artist, title, duration, ...extra });
const library = [
  T(1, 'PHARAOH', 'Дико' + M, 80392), T(2, 'Pharaoh', 'дико ' + M, 52282),   // made-up lengths: one song
  T(3, 'A', 'Intro' + M, 100), T(4, 'A', 'Intro' + M, 200),                  // two different songs
  T(5, 'I61 feat. PHARAOH', 'Раз' + M), T(6, 'i61', 'Два' + M), T(7, 'i61, PHARAOH', 'Три' + M),
  T(8, 'COLD$IEMENS', 'Четыре'), T(9, 'PHARAOH', 'Пять' + M),
];
const get = n => library[n - 1];
const pl = (n, title, ids, declared) => ({ id: '-1_' + n, title, declared: declared ?? ids.length, tracks: ids.map(get) });
const playlists = [
  pl(500, 'Альбом', [1, 5, 6]), pl(501, 'Сборник', [2, 9, 1]), pl(502, 'Ещё', [2, 3, 4]),
  pl(503, 'альбом!', [7]), pl(504, 'Пусто', []), pl(505, 'Копия сборника', [9, 1, 2]),
];
playlists[0].tracks.push(T(77, 'Чужой', 'Не наш'));
playlists[0].tracks.at(-1).id = '-2_77';
const r = box.revBuild({ ownerId: '-1', playlists, library });

same(r.copies.map(g => [g.keep, g.items.map(t => t.id)]), [['-1_1', ['-1_1', '-1_2']]], 'the length of 22 hours is not compared, a real one is');
same(r.copies[0].items[1].lists.map(l => [l.id, l.pos]), [['-1_501', 1], ['-1_502', 1], ['-1_505', 3]]);
same(r.loose.map(t => t.id), ['-1_8']);
assert.equal(r.tag, '[vk.com/x]');
same(r.unmarked.map(t => t.id), ['-1_8']);
same(r.spelling.map(s => [s.from, s.to, s.items.map(t => t.id)]), [['Pharaoh', 'PHARAOH', ['-1_2']], ['I61', 'i61', ['-1_5']]]);
same(r.twins, [['-1_500', '-1_503'], ['-1_501', '-1_505']]);
same(r.empty, ['-1_504']);
assert(!r.tracks.some(t => t.id === '-2_77'), 'tracks of others are left alone');
// a copy that plays wins over an older one that does not
const blocked = playlists.map(p => ({ ...p, tracks: p.tracks.map(t => ({ ...t, blocked: t.id === '-1_1' })) }));
assert.equal(box.revBuild({ ownerId: '-1', playlists: blocked, library }).copies[0].keep, '-1_2');

assert.equal(box.revKey('РНАRАОН'), box.revKey('pharaoh'), 'look-alike letters');
assert.equal(box.revKey('ColdSiemens'), box.revKey('COLD$IEMENS'));
assert.notEqual(box.revKey('Раб'), box.revKey('Рабы'));
same(box.revArtists('Loc-Dog, PHARAOH feat. A & B'), ['Loc-Dog', 'PHARAOH', 'A', 'B']);

// versions are not copies, though they share a name
{
  const U = 70000, lib = [
    T(1, 'Y', 'Блант' + M, U), T(2, 'Y', 'Блант' + M, U + 9), T(3, 'S', 'Берлин' + M, U), T(4, 'S', 'Берлин [БезМата]', U),
    T(5, 'B', 'MILF' + M, U), T(6, 'B', 'MILF [vk.ru/x]', U), T(7, 'O', 'Утро' + M, U), T(8, 'O', 'Утро' + M, U + 5), T(9, 'O', 'Утро' + M, U + 7),
    T(10, 'Q', 'Раз' + M, 100), T(11, 'Q', 'Раз' + M, 101), T(12, 'B', 'MILF' + M, U),
  ];
  const at = (n, title, ids) => ({ id: '-1_' + n, title, declared: ids.length, tracks: ids.map(i => lib[i - 1]) });
  const v = box.revBuild({ ownerId: '-1', library: lib, playlists: [
    at(1, '2Stoopid (2012) Y', [1]), at(2, '2Stoopid (no DJ) (2012) Y', [2]), at(3, 'Голод', [3]), at(4, 'БезМАТОВ', [4, 12]),
    at(5, 'Dragonborn', [5]), at(6, 'Овсянкин', [7, 8, 10, 11]),
  ] });
  same(v.copies.map(g => [g.keep, g.items.map(t => t.id), g.unsure]), [
    ['-1_10', ['-1_10', '-1_11'], []], ['-1_7', ['-1_7', '-1_9', '-1_8'], ['-1_9', '-1_8']], ['-1_5', ['-1_5', '-1_6'], ['-1_6']],
  ], 'without a length nothing is ticked by itself');
  same(box.revNamesakes(lib).map(t => +t.id.slice(3)).sort((a, b) => a - b), [1, 2, 5, 6, 7, 8, 9, 10, 11, 12]);
  // the true lengths are read: two are one song, the third is another
  for (const [n, s] of [[7, 200], [8, 201], [9, 260], [5, 1500], [6, 1501]]) Object.assign(lib[n - 1], { duration: s, exact: true });
  const w = box.revBuild({ ownerId: '-1', library: lib, playlists: [at(6, 'Овсянкин', [7, 8]), at(5, 'Dragonborn', [5])] });
  same(w.copies.filter(g => ['-1_7', '-1_5'].includes(g.keep)).map(g => [g.keep, g.items.map(t => t.id), g.unsure]), [
    ['-1_5', ['-1_5', '-1_12', '-1_6'], ['-1_12']], ['-1_7', ['-1_7', '-1_8'], []],
  ]);
  same(v.unmarked.map(t => t.id), ['-1_4'], 'vk.ru is the same mark as vk.com');
}
same(box.revArtists('Ноггано (feat. Птаха)'), ['Ноггано', 'Птаха']);
same(box.revArtists('Овсянкин/ Смешарик, 25/17, Ya (RUS)'), ['Овсянкин', 'Смешарик', '25/17', 'Ya (RUS)']);

const whole = extra => box.revWhole({ playlists, library, total: 9, whole: true, ...extra });
assert(whole());
assert(whole({ total: 10 }), "VK's counter runs a little ahead");
assert(!whole({ total: 40 }));
assert(!whole({ whole: false }));
assert(!whole({ playlists: [...playlists, pl(506, 'Не весь', [1], 5)] }));
assert(!whole({ playlists: [{ id: '-1_9', title: 'x', tracks: null }] }));

// what went missing
const state = JSON.parse(JSON.stringify(box.revState(playlists, r.tracks, 1000)));
const left = r.tracks.filter(t => !['-1_2', '-1_9', '-1_6'].includes(t.id));
let gone = box.revGone(state, [], left, 2000, ['-1_6']);
same(gone.map(t => [t.id, t.artist, t.from, t.to, t.lists.map(l => l.title + ' ' + l.pos)]), [
  ['-1_9', 'PHARAOH', 1000, 2000, ['Сборник 2', 'Копия сборника 1']],
  ['-1_2', 'Pharaoh', 1000, 2000, ['Сборник 1', 'Ещё 1', 'Копия сборника 3']],
], 'deleted by the extension is not missing');
const next = box.revState(playlists, left, 2000);
gone = box.revGone(next, gone, left, 3000);
same(gone.map(t => [t.id, t.to]), [['-1_9', 2000], ['-1_2', 2000]], 'it stays in the list with its own dates');
same(box.revGone(next, gone, [...left, get(9)], 3000).map(t => t.id), ['-1_2'], 'a track that is back leaves the list');
same(box.revGone(null, null, left, 1), []);

const day = 864e5, now = 100 * day;
let days = [];
for (const d of [1, 5, 8, 20]) days = box.revPlaysAdd(days, { a: d }, now - d * day);
assert.equal(box.revPlaysBase(days, now).plays.a, 8);
assert.equal(box.revPlaysBase([{ at: now - 3600e3, plays: {} }], now), null, 'an hour is nothing to compare with');
assert.equal(box.revPlaysAdd([{ at: now, plays: { a: 1 } }], { a: 2 }, now + 1000).length, 1, 'one line a day');

const swap = (ids, keep, ...extra) => box.revSwapOrder(ids, keep, new Set(extra)).join('');
assert.equal(swap(['a', 'x', 'b'], 'k', 'x'), 'akb');
assert.equal(swap(['x', 'a', 'y'], 'k', 'x', 'y'), 'ka');
assert.equal(swap(['a', 'x', 'k'], 'k', 'x'), 'ak', 'the kept one stays where it was');
assert.equal(swap(['a', 'b'], 'k', 'x'), 'ab');
console.log('review: ok');
