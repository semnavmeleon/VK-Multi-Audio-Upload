// «Изменить порядок»: planning the moves, reading a typed list, sorting by author.
// node tools/test_playlist_order.cjs
const fs = require('fs'), path = require('path'), vm = require('vm'), assert = require('assert/strict');
const source = fs.readFileSync(path.join(__dirname, '..', 'content.js'), 'utf8');
const code = source.slice(source.indexOf('// PLO-PURE-BEGIN'), source.indexOf('// PLO-PURE-END'));
const box = vm.createContext({});
vm.runInContext(code + '\nObject.assign(this, { ploPlanMoves, ploPlanTopMoves, ploApplyMove, ploMergeOrder, ploReadList, ploSortByAuthor, ploDuration });', box);
const same = (a, b, msg) => assert.deepEqual(JSON.parse(JSON.stringify(a)), b, msg);

// every order of 5: both plans arrive at the target
const all = list => list.length < 2 ? [list] : list.flatMap((x, i) => all([...list.slice(0, i), ...list.slice(i + 1)]).map(r => [x, ...r]));
const start = ['a', 'b', 'c', 'd', 'e'];
for (const target of all(start)) {
  for (const plan of [box.ploPlanMoves, box.ploPlanTopMoves]) {
    same(plan(start, target).reduce((order, m) => box.ploApplyMove(order, m), start), target);
  }
}
same(box.ploPlanMoves(start, start), []);
assert.equal(box.ploPlanMoves(start, ['b', 'c', 'd', 'e', 'a']).length, 1);
assert.equal(box.ploPlanTopMoves(start, ['e', 'a', 'b', 'c', 'd']).length, 1);

// saved order: gone ones dropped, the ones it does not mention keep their places
same(box.ploMergeOrder(['n', 'a', 'b', 'm', 'c'], ['c', 'x', 'b', 'a']), ['n', 'c', 'b', 'm', 'a']);
same(box.ploMergeOrder(['a', 'b'], []), ['a', 'b']);
same(box.ploMergeOrder(['a', 'b', 'c', 'd'], ['b', 'a']), ['b', 'a', 'c', 'd']);

const P = (id, title) => ({ id, key: '-1_' + id, title });
const list = [P(1, '10:13 (2025) PHARAOH'), P(2, 'Ёлка'), P(3, 'Синглы'), P(4, 'Синглы'), P(5, '2017'), P(6, 'Дико, например'), P(7, '!!!')];
const read = text => box.ploReadList(text, list);
// the text the editor writes itself reads back unchanged
same(read(list.map(p => p.title).join('\n')), { order: list.map(p => p.key), unknown: [] });
same(read('1. елка\n2) дико например\n\n!!!\nнет такого'), { order: ['-1_2', '-1_6', '-1_7'], unknown: ['нет такого'] });
same(read('Синглы\r\nСинглы\r\nСинглы').order, ['-1_3', '-1_4']);
same(read('2017\n3\n-1_1').order, ['-1_5', '-1_3', '-1_1']);
same(read('Синглы - https://vk.com/music/playlist/-1_4_abc12\nhttps://vk.ru/audios-1?z=audio_playlist-1_2\nСинглы').order, ['-1_4', '-1_2', '-1_3']);
same(read('https://vk.ru/music/playlist/-1_99').unknown.length, 1);

const byAuthor = [P(1, 'Старый (2010) Баста'), P(2, 'Разное'), P(3, 'X (2020) Big Baby Tape'), P(4, 'Новый (2020) Баста, Гуф'), P(5, 'Artist - Album (2001)')];
same(box.ploSortByAuthor(byAuthor, new Set()).order, ['-1_5', '-1_4', '-1_1', '-1_3', '-1_2']);
same(box.ploSortByAuthor(byAuthor, new Set(['баста'])).order, ['-1_5', '-1_3', '-1_2', '-1_4', '-1_1']);
same(box.ploSortByAuthor(byAuthor, new Set()).authors.map(a => a.key), ['artist', 'баста', 'big baby tape']);

same([5, 30, 69, 100, 419].map(n => box.ploDuration(n)), ['', '≈ 30 с', '≈ 1 мин', '≈ 1 мин', '≈ 6 мин']);
console.log('playlist order: ok');
