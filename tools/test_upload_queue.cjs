// «Очередь загрузки» (content.js, QUE-PURE): splitting by days, moving things
// between them, missed days, and the place of late tracks in a playlist.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../content.js'), 'utf8');
const start = source.indexOf('  // QUE-PURE-BEGIN'), end = source.indexOf('  // QUE-PURE-END');
assert.ok(start > 0 && end > start, 'QUE-PURE not found');
const q = vm.runInNewContext(source.slice(start, end) +
  '\n({ queCount, queDate, queUnits, queTidy, queSettle, queAdd, queMove, queSwap, queRoll, queWithout, queInsert, queWithMarks })');
const CAP = 40;

const group = (id, n, extra = {}) => ({
  id, title: id, done: [], ...extra,
  tracks: Object.fromEntries(Array.from({ length: n }, (_, i) => [id + i, { order: i, unit: extra.units?.[i] || '' }])),
});
const groups = (...list) => Object.fromEntries(list.map(g => [g.id, g]));
const show = days => days.map(day => day.map(p => p.g + p.t.length).join('+')).join(' | ');
const all = days => days.flat().flatMap(p => Array.from(p.t)).sort();
const same = (a, b, text) => assert.equal(all(a).join(), all(b).join(), 'nothing lost or doubled: ' + text);
const add = (g, left, days = [[]], ids = Object.keys(g)) => q.queAdd(days, g, ids, left, CAP);

// 200 loose files: today takes what is left, the rest goes on by forty
const loose = groups(group('f', 200, { loose: true }));
assert.equal(show(add(loose, 36)), 'f36 | f40 | f40 | f40 | f40 | f4');
assert.equal(show(add(loose, 0)), ' | f40 | f40 | f40 | f40 | f40');
assert.equal(add(loose, 36)[0][0].t[0], 'f0');

// an album is not torn while a day holds it; a smaller one uses the room before it
const mix = groups(group('a', 20), group('b', 30), group('c', 10));
assert.equal(show(add(mix, 36)), 'a20+c10 | b30');
assert.equal(show(add(groups(group('a', 40)), 39)), ' | a40');
assert.equal(show(add(groups(group('big', 90)), 10)), 'big10 | big40 | big40');
// loose files of one album stay together, the others fill the room
const tagged = groups(group('f', 45, { loose: true, units: Array.from({ length: 45 }, (_, i) => i < 30 ? 'x' : '') }));
assert.equal(show(add(tagged, 20)), 'f15 | f30');
// new files take the room the queue has left
const two = groups(group('a', 30), group('n', 12), group('m', 8));
assert.equal(show(add(two, 40, add(two, 40, [[]], ['a']), ['n', 'm'])), 'a30+m8 | n12');

// moving: the moved one gets its day, the rest slides on in order
{
  const g = groups(group('a', 40), group('b', 40), group('c', 40));
  const days = add(g, 40);
  assert.equal(show(days), 'a40 | b40 | c40');
  const moved = q.queMove(days, g, 'c', 2, 0, 40, CAP);
  assert.equal(show(moved), 'c40 | a40 | b40');
  same(days, moved, 'move');
  assert.equal(show(q.queMove(days, g, 'a', 0, 3, 40, CAP)), ' | b40 | c40 | a40', 'today may stay empty');
  assert.equal(show(q.queMove(days, g, 'a', 1, 0, 40, CAP)), show(days), 'nothing to move there');
  assert.equal(show(q.queSwap(days, g, 1, 2, 40, CAP)), 'a40 | c40 | b40');
  assert.equal(show(q.queSwap(days, g, 0, 1, 10, CAP)), ' | b40 | a40 | c40', 'an album that does not fit today goes on');
}
{
  const g = groups(group('a', 20), group('b', 15), group('c', 30));
  const days = add(g, 36);
  assert.equal(show(days), 'a20+b15 | c30');
  const moved = q.queMove(days, g, 'c', 1, 0, 36, CAP);
  assert.equal(show(moved), 'c30 | a20+b15');
  same(days, moved, 'overflow');
  const big = groups(group('big', 60), group('s', 5));
  const parts = add(big, 40);
  assert.equal(show(parts), 'big40 | big20+s5');
  assert.equal(show(q.queMove(parts, big, 'big', 0, 1, 40, CAP)), ' | big40 | big20+s5', 'parts of one album join up to a day');
}

// days pass
{
  const g = groups(group('a', 40), group('b', 40));
  const state = { owner: '-1', date: '2026-12-23', rev: 1, groups: g, days: add(g, 0) };
  assert.equal(show(state.days), ' | a40 | b40');
  assert.equal(show(q.queRoll(state, '2026-12-23', 4, CAP).days), ' | a40 | b40', 'four free places move nothing');
  assert.equal(show(q.queRoll(state, '2026-12-24', 40, CAP).days), 'a40 | b40');
  assert.equal(show(q.queRoll(state, '2026-12-29', 40, CAP).days), 'a40 | b40', 'missed days only shift it');
  assert.equal(show(q.queRoll(state, '2026-12-24', 35, CAP).days), ' | a40 | b40', 'not enough room yet');
  assert.equal(show(q.queRoll(state, '2026-12-23', 40, CAP).days), 'a40 | b40', 'another account has room today');
  assert.equal(q.queRoll(state, '2026-12-24', 40, CAP).date, '2026-12-24');
  // a refusal in the middle of the day: what is left goes first tomorrow
  const cut = q.queWithout({ ...state, days: add(g, 40) }, Object.keys(g.a.tracks).slice(0, 23));
  assert.equal(show(q.queRoll(cut, '2026-12-23', 0, CAP).days), ' | a17 | b40');
  const gone = q.queWithout(cut, Object.keys(g.a.tracks));
  assert.equal(Object.keys(gone.groups).join(), 'b');
  assert.equal(show(gone.days), ' | b40');
  same(cut.days, q.queRoll(cut, '2026-12-25', 7, CAP).days, 'roll');
}
assert.equal(q.queDate(new Date(2026, 11, 31, 23, 59), 1), '2027-01-01');

// late tracks of an album in its playlist
const ins = (ids, album) => Array.from(q.queInsert(ids, album)).join('');
const t = (id, order, fresh) => ({ id, order, fresh });
assert.equal(ins([...'34ab12'], [t('1', 1), t('2', 2), t('3', 3, true), t('4', 4, true)]), 'ab1234');
assert.equal(ins([...'2x1'], [t('1', 1), t('2', 2), t('3', 3, true)]), '23x1', 'the order the user has made stays');
assert.equal(ins([...'23'], [t('1', 1, true), t('2', 2), t('3', 3)]), '123');
assert.equal(ins([...'xy'], [t('1', 1, true), t('2', 2, true)]), 'xy12');

// what a check found stays with the track, once
const marked = groups(group('a', 2), group('b', 1));
const with1 = q.queWithMarks(marked, new Map([['a1', [{ id: 'low' }]], ['zz', []]]));
assert.equal(with1.a.tracks.a1.marks[0].id, 'low');
assert.equal(with1.a.tracks.a0.marks, undefined);
assert.equal(with1.b, marked.b);
assert.equal(marked.a.tracks.a1.marks, undefined, 'the old state is left alone');
assert.equal(q.queWithMarks(with1, new Map([['a1', []]])), null, 'nothing new');

console.log('Upload queue checks passed');
