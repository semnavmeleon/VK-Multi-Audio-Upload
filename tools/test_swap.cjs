// Подмена: какая копия выбирается для трека и находятся ли части плеера ВК,
// когда он их переименовал. node tools/test_swap.cjs
const fs = require('fs'), path = require('path'), vm = require('vm'), assert = require('assert/strict');
const source = fs.readFileSync(path.join(__dirname, '..', 'injected.js'), 'utf8');
const part = (from, to) => { const i = source.indexOf(from); assert(i >= 0, 'нет в коде: ' + from); return source.slice(i, source.indexOf(to, i)); };
const box = vm.createContext({ console });
box.window = box.self = box;
vm.runInContext(part('// SWAP-PURE-BEGIN', '// SWAP-PURE-END')
  + part('function vkPlayerPart(', '// While a copy is on its way') + part('function overVk(', 'function swallowsFailure(')
  + '\nObject.assign(this, { rankCopies, withChoice, noteMissing, swapVersion, normalizeNamePart, vkPlayerPart, vkTaskManager, overVk });', box);

const tag = ' [vk.com/reuploadunder]';
const copy = (id, artist, title) => ({ id, artist, title: title + tag });
const pick = (wanted, copies, lengths = {}) => [...box.rankCopies(copies, wanted, c => lengths[c.id])].map(c => c.id).join();
const song = { artist: 'PHARAOH', title: 'Идол', duration: 148 };

assert.equal(pick(song, [copy(1, 'PHARAOH', 'Идол')]), '1');
assert.equal(pick(song, [copy(1, 'Кто-то', 'Идол')]), '', 'чужой исполнитель');
assert.equal(pick(song, [copy(1, 'PHARAOH', 'Идол (Slowed & Reverb)'), copy(2, 'PHARAOH', 'Идол')]), '2', 'замедленная вместо обычной');
assert.equal(pick(song, [copy(1, 'PHARAOH', 'Идол [БезМата]')]), '', 'без мата вместо обычной');
assert.equal(pick({ ...song, title: 'Идол (Remix)' }, [copy(1, 'PHARAOH', 'Идол'), copy(2, 'PHARAOH', 'Идол (Remix)')]), '2', 'ремикс');
assert.equal(pick(song, [copy(1, 'PHARAOH', 'Идол (Bonus)')]), '1', 'пометка, которая не меняет запись');
assert.equal(pick(song, [copy(1, 'PHARAOH', 'Идол'), copy(2, 'PHARAOH', 'Идол')], { 1: 95, 2: 149 }), '2,1', 'ближе по длине');
assert.equal(pick(song, [copy(1, 'PHARAOH', 'Идол'), copy(2, 'PHARAOH', 'Идол')], { 1: 150, 2: 148 }), '1,2', 'разница в тишине ничего не решает');
assert.equal(pick({ ...song, artist: 'PHARAOH, ЛСП' }, [copy(1, 'PHARAOH', 'Идол'), copy(2, 'PHARAOH feat. ЛСП', 'Идол')]), '2,1', 'состав исполнителей');
assert.equal(box.swapVersion('Live Fast (feat. X)'), box.swapVersion('Song'), '«Live» в названии песни не версия');

// several communities: the first has the say, the second fills the gaps
const from = (owner, id, title = 'Идол') => ({ ...copy(id, 'PHARAOH', title), ownerId: owner });
const sources = [-2, -1], rank = (list, lengths = {}) => [...box.rankCopies(list, song, c => lengths[c.id], c => sources.indexOf(c.ownerId))];
assert.equal(rank([from(-1, 1), from(-2, 2)], { 1: 148, 2: 95 }).map(c => c.id).join(), '2,1', 'первое сообщество важнее длины');
assert.equal(rank([from(-1, 1), from(-2, 2, 'Идол (Remix)')]).map(c => c.id).join(), '1', 'нет в первом - берётся из второго');

// a version chosen by hand goes first, even another recording
const all = [from(-1, 1), from(-1, 2), from(-1, 3, 'Идол (Slowed)')], ranked = rank(all);
assert.equal([...box.withChoice(ranked, all, '-1_2')].map(c => c.id).join(), '2,1');
assert.equal([...box.withChoice(ranked, all, '-1_3')].map(c => c.id).join(), '3,1,2');
assert.equal(box.withChoice(ranked, all, '-1_9'), ranked, 'выбранную версию удалили');
assert.equal(box.withChoice(ranked, all, undefined), ranked);

// played, restricted, no copy
let wanted = box.noteMissing({}, { id: '5_1', artist: 'PHARAOH', title: 'Идол' }, 10);
wanted = box.noteMissing(wanted, { id: '7_3', artist: 'Pharaoh, ЛСП', title: 'Идол' + tag }, 20);
assert.equal(Object.keys(wanted).length, 1, 'разные заливки одной песни - одна строка');
assert.deepEqual([Object.values(wanted)[0].plays, Object.values(wanted)[0].at], [2, 20]);
for (let i = 0; i < 5; i++) wanted = box.noteMissing(wanted, { id: '5_' + i, artist: 'А', title: 'Песня ' + i }, 30 + i, 3);
assert.deepEqual(Object.values(wanted).map(t => t.title), ['Песня 2', 'Песня 3', 'Песня 4'], 'лишними становятся самые старые');

// VK's player, before and after the renaming
const manager = () => ({ clearAllTasks() {}, play() { return 'vk'; }, pause() {} });
box.ap = { implTaskManager: manager() };
assert.equal(box.vkTaskManager(), box.ap.implTaskManager);
box.ap = { __private_9__corePlayer: { play() {}, pause() {} }, get __private_8__trap() { throw new Error('getter'); }, __private_600__taskManager: manager(), __private_595__policy: { emitFailure() {} } };
assert.equal(box.vkTaskManager(), box.ap.__private_600__taskManager);
assert.equal(box.vkPlayerPart('emitFailure'), box.ap.__private_595__policy);
assert.equal(box.vkPlayerPart('noSuchThing'), null);
const target = box.vkTaskManager(), over = () => box.overVk(target, 'play', orig => function () { return 'our ' + orig.call(this); });
assert(over() && over());
assert.equal(target.play(), 'our vk', 'накрыто ровно один раз');
assert.equal(box.overVk(null, 'play', () => {}), false);
console.log('swap: ok');
