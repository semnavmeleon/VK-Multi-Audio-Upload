// «Собрать список»: filters, sorting, marks, artist totals and the text.
// node tools/test_playlist_list.cjs
const fs = require('fs'), path = require('path'), vm = require('vm'), assert = require('assert/strict');
const source = fs.readFileSync(path.join(__dirname, '..', 'content.js'), 'utf8');
const between = (a, b) => source.slice(source.indexOf(a), source.indexOf(b));
const dupes = /  function findDuplicatesAndBlocked\([\s\S]*?\n  \}\n/.exec(source)[0];
const box = vm.createContext({ Intl, console });
vm.runInContext(/const DUPE_DURATION_TOLERANCE_SEC = [^;]+;/.exec(source)[0] + dupes + between('// PLC-PURE-BEGIN', '// PLC-PURE-END')
  + '\nObject.assign(this, { PLC_DEFAULT_VIEW, plcMakePlaylist, plcSelect, plcBuildText, plcAnalyze, plcFinalizeBlocked, plcStats, plcArtistTotals, plcPlaySummary, plcTrackCount });', box);
const same = (a, b, msg) => assert.deepEqual(JSON.parse(JSON.stringify(a)), b, msg);

const plays = n => ({ count: n, approximate: false });
const list = [
  ['Правило (2020) PHARAOH', 3, 50], ['Сборник', 9, 5], ['Ёлка (2018) Баста, Гуф', 2, 70], ['Дико (2024) PHARAOH feat. Гость', 1, 30],
].map(([title, count, n], i) => box.plcMakePlaylist({ id: '-1_' + i, title, url: 'https://vk.ru/music/playlist/-1_' + i, count, plays: plays(n) }, i));
const view = extra => ({ ...box.PLC_DEFAULT_VIEW, ...extra });
const order = extra => box.plcSelect(list, view(extra)).items.map(x => x.pl.index);

same(order({}), [0, 1, 2, 3]);
same(order({ sort: 'name-asc' }), [3, 2, 0, 1]);
// Cyrillic first, no artist last either way
same(order({ sort: 'artist-asc' }), [2, 3, 0, 1]);
same(order({ sort: 'artist-desc' }), [3, 0, 2, 1]);
same(order({ sort: 'year-desc' }), [3, 0, 2, 1]);
// track counts work before any track is read: VK gives them with the list
same(order({ sort: 'count-desc' }), [1, 0, 2, 3]);
same(order({ minTracks: 2, maxTracks: 3 }), [0, 2]);
same(order({ sort: 'plays-desc' }), [2, 0, 3, 1]);
same(order({ sort: 'plays-asc' }), [1, 3, 0, 2]);
same(order({ yearFrom: 2020 }), [0, 3]);
same(order({ query: 'pharaoh' }), [0, 3]);
same(box.plcSelect(list, view({ group: 'year' })).groups.map(g => g.label), ['2018', '2020', '2024', 'Без года']);

// the plain list, as it always was
assert.equal(box.plcBuildText(box.plcSelect(list, view({ query: 'сборник' })), view({})).text, 'Сборник - https://vk.ru/music/playlist/-1_1');

const totals = box.plcArtistTotals(box.plcSelect(list, view({})).items);
same(totals.ranked.map(a => [a.name, a.known, a.count]), [['PHARAOH', 2, 80], ['Баста', 1, 70]]);
same([totals.unresolved.lists.length, totals.unresolved.count, totals.total.count], [1, 5, 155]);
const summary = box.plcPlaySummary(box.plcSelect(list, view({})).items).join('\n');
assert.match(summary, /PHARAOH — 80 прослушиваний\nБаста — 70/);
assert.match(summary, /определить автора \(1\)\n  Сборник — 5/);

const track = (artist, title, extra) => ({ artist, title, duration: 100, viaApi: true, hasUrl: true, restricted: false, ...extra });
list[0].tracks = [track('A', 'раз'), track('A', 'два', { hasUrl: false }), track('A', 'раз')];
list[2].tracks = [track('A', 'раз')];
box.plcFinalizeBlocked(list);
box.plcAnalyze(list);
const s = box.plcStats(list);
same([s.tracks, s.blocked, s.dupeTracks, s.dupeElsewhere, s.issues, s.incomplete], [4, 1, 3, 3, 4, 1]);
assert.equal(box.plcTrackCount(list[2]), 1);
same(box.plcSelect(list, view({ trackFilter: 'blocked' })).items.map(x => [x.pl.index, x.tracks.length]), [[0, 1]]);
same(order({ query: 'два' }), [0]);
console.log('playlist list: ok');
