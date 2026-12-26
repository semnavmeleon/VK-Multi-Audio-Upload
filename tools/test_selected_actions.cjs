// «Выбранное»: text rules, order of tracks, what «Выделить…» picks, links.
// node tools/test_selected_actions.cjs
const fs = require('fs'), path = require('path'), vm = require('vm'), assert = require('assert/strict');
const source = fs.readFileSync(path.join(__dirname, '..', 'content.js'), 'utf8');
const between = (a, b) => source.slice(source.indexOf(a), source.indexOf(b));
const fn = name => new RegExp(`  function ${name}\\([\\s\\S]*?\\n  \\}\\n`).exec(source)[0];
const box = vm.createContext({ Intl });
vm.runInContext(/const DUPE_DURATION_TOLERANCE_SEC = [^;]+;/.exec(source)[0] + fn('findDuplicatesAndBlocked') + fn('stripGeniusTranslation')
  + between('// UPS-PURE-BEGIN', '// UPS-PURE-END')
  + '\nObject.assign(this, { bulkTextRule, upsMoveFeat, upsSwap, UPS_BOTH, upsSortTracks, upsPlaceTracks, upsReturnTracks, upsReplaceTracks, upsPickTracks, upsTrackLink, upsPlaylistLink });', box);
const same = (a, b, msg) => assert.deepEqual(JSON.parse(JSON.stringify(a)), b, msg);
const text = (mode, value, ...rest) => box.bulkTextRule(mode, ...(rest.length ? rest : ['', '']))(value);

// the old rules, as they were
assert.equal(text('set', 'a', '', 'б'), 'б');
assert.equal(text('prefix', 'б', '', 'а '), 'а б');
assert.equal(text('prefix', 'а б', '', 'а '), 'а б');
assert.equal(text('suffix', 'а', '', ' б'), 'а б');
assert.equal(text('replace', 'раз два три', 'два', ''), 'раз три');
assert.equal(text('replace', 'раз два', 'два', '$&'), 'раз $&');
assert.equal(text('replace', 'раз', '', 'x'), 'раз');
assert.equal(text('brackets', 'Орёл (Eagle)'), 'Орёл');

// letters: the mark in square brackets keeps its own
const mark = ' [vk.com/ReuploadUnder]';
assert.equal(text('lower', 'СКР СКР' + mark), 'скр скр' + mark);
assert.equal(text('upper', 'Ёлка' + mark), 'ЁЛКА' + mark);
assert.equal(text('title', "ПЯТЫЙ угол don't" + mark), "Пятый Угол Don't" + mark);
assert.equal(text('sentence', '«ПЯТЫЙ УГОЛ»' + mark), '«Пятый угол»' + mark);
assert.equal(text('tidy', '  Скажи   им \u00a0'), 'Скажи им');

// numbers: added once, renewed, and only real numbering is taken off
assert.equal(box.bulkTextRule('number', '', '', 2)('07. Небо'), '3. Небо');
for (const [from, to] of [['01. Небо', 'Небо'], ['2) Небо', 'Небо'], ['12 - Небо', 'Небо'], ['10:13', '10:13'], ['1.5 литра', '1.5 литра'], ['100 дней', '100 дней'], ['5.', '5.']]) {
  assert.equal(text('unnumber', from), to, from);
}

// undo: a track comes back after the one it used to follow
const back = (now, before, ids) => box.upsReturnTracks(now, before, ids).join('');
assert.equal(back([...'acdb'], [...'abcd'], ['b']), 'abcd');
assert.equal(back([...'bcda'], [...'abcd'], ['a']), 'abcd', 'первый возвращается первым');
assert.equal(back([...'adbc'], [...'abcd'], ['b', 'c']), 'abcd', 'соседи возвращаются вместе');
assert.equal(back([...'xdacb'], [...'abcd'], ['b']), 'xdabc', 'порядок остальных уже другой, его не трогаем');
assert.equal(back([...'cb'], [...'abc'], ['a', 'b']), 'bc', 'удалённая запись не мешает');

// feat. goes to the artist
same(box.upsMoveFeat('Небо (feat. Boulevard Depo)' + mark, 'PHARAOH'), { title: 'Небо' + mark, artist: 'PHARAOH feat. Boulevard Depo' });
same(box.upsMoveFeat('Небо ft. Гость (Remix)', 'A'), { title: 'Небо (Remix)', artist: 'A feat. Гость' });
same(box.upsMoveFeat('Небо [feat. Гость]', 'A & Гость'), { title: 'Небо', artist: 'A & Гость' });
same(box.upsMoveFeat('Left Defeat', 'A'), { title: 'Left Defeat', artist: 'A' });
same(box.upsMoveFeat('(feat. Гость)', 'A'), { title: '(feat. Гость)', artist: 'A' });
// swapped, the mark stays in the title; twice gives back what was
const swapped = box.upsSwap('PHARAOH' + mark, 'Небо');
same(swapped, { title: 'Небо' + mark, artist: 'PHARAOH' });
same(box.upsSwap(swapped.title, swapped.artist), { title: 'PHARAOH' + mark, artist: 'Небо' });
assert.equal(box.UPS_BOTH.swap.second('x', { title: 'A', second: 'B' }), 'A');

// order inside a playlist
const t = (n, artist, title, duration, extra) => ({ id: '-1_' + n, artist, title, duration, ...extra });
const list = [t(5, 'Б', 'Трек 10', 30), t(9, 'А', 'трек 2', 20), t(7, 'А', 'Ёж', 40), t(10, 'в', 'Арбуз', 10)];
const order = kind => box.upsSortTracks(list, kind).map(x => Number(x.id.slice(3)));
same(order('title'), [10, 7, 9, 5]);
same(order('artist'), [7, 9, 5, 10]);
same(order('new'), [10, 9, 7, 5]);
same(order('old'), [5, 7, 9, 10]);
same(order('short'), [10, 9, 5, 7]);
same(order('long'), [7, 5, 9, 10]);
same(order('reverse'), [10, 7, 9, 5]);
same(list.map(x => x.id), ['-1_5', '-1_9', '-1_7', '-1_10'], 'the list itself is left alone');

// a place in the playlist: nothing is ever lost or doubled
const ids = ['a', 'b', 'c', 'd', 'e'], put = (picked, where, after) => box.upsPlaceTracks(ids, new Set(picked), where, after).join('');
assert.equal(put(['d', 'b'], 'top'), 'bdace');
assert.equal(put(['a', 'c'], 'bottom'), 'bdeac');
assert.equal(put(['a', 'e'], 'after', 'c'), 'bcaed');
assert.equal(put(['a'], 'after', 'a'), 'abcde');
assert.equal(put(ids, 'bottom'), 'abcde');
assert.equal(put(['нет'], 'top'), 'abcde');

// «Выделить…»
const rows = [t(1, 'A', 'X', 100, { isBlocked: true }), t(2, 'A, B', 'Y', 90), t(3, 'a', 'x', 101), t(4, 'C feat. B', 'Z', 80), t(5, 'Bx', 'Q', 70)];
const pick = (kind, ...sel) => box.upsPickTracks(kind, rows, new Set(sel.map(n => '-1_' + n))).map(id => Number(id.slice(3)));
same(pick('all'), [1, 2, 3, 4, 5]);
same(pick('rest', 1, 4), [2, 3, 5]);
same(pick('blocked'), [1]);
same(pick('dupes'), [1], 'the copy that plays stays');
same(pick('artist', 4), [2, 4]);
same(pick('artist', 1), [1, 2, 3]);

// замена файла: новая запись встаёт на место старой, старая уходит последней
const swap = (now, ...items) => { const r = box.upsReplaceTracks([...now], items); return [r.order.join(''), r.add.join(''), r.out.join('')]; };
same(swap('abcde', { old: 'c', now: 'X' }), ['abXcde', 'X', 'c']);
same(swap('abcde', { old: 'e', now: 'Y' }, { old: 'a', now: 'X' }), ['XabcdYe', 'YX', 'ea']);
same(swap('XabcYde', { old: 'b', now: 'X' }), ['aXbcYde', '', 'b'], 'прерванная: уже добавлена, но стоит первой');
same(swap('aXcde', { old: 'b', now: 'X' }), ['aXcde', '', ''], 'старой уже нет: место новой не трогается');
same(swap('acde', { old: 'b', now: 'X' }), ['acde', '', ''], 'трек убрали руками: он не возвращается');
same(swap('acd', { now: 'X', pos: 2 }, { now: 'Y', pos: 9 }), ['aXcdY', 'XY', ''], 'пропажа возвращается на своё место');
same(swap('XYacd', { now: 'Y', pos: 4 }, { now: 'X', pos: 2 }), ['aXcYd', '', '']);
same(swap('abc', { old: 'a', now: 'X' }, { now: 'Y', pos: 2 }), ['XaYbc', 'XY', 'a']);

assert.equal(box.upsTrackLink('-1_5'), 'https://vk.ru/audio-1_5');
assert.equal(box.upsPlaylistLink({ id: '-1_5', accessHash: 'ab' }), 'https://vk.ru/music/playlist/-1_5_ab');
assert.equal(box.upsPlaylistLink({ id: '-1_5' }), 'https://vk.ru/music/playlist/-1_5');
console.log('selected actions: ok');
