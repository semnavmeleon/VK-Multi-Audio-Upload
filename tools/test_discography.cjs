// «Артисты» → albums off Genius against the community's playlists. The names are real ones.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const src = fs.readFileSync(path.join(__dirname, '..', 'content.js'), 'utf8');
const cut = (from, to) => { const a = src.indexOf(from), b = src.indexOf(to, a); assert.ok(a >= 0 && b > a, from); return src.slice(a, b); };
const fn = name => cut(`function ${name}(`, '\n  }\n') + '\n  }\n';
const { plcMakePlaylist, dscMatch, dscMissing, dscStates } = new Function([
  cut('// PLC-PURE-BEGIN', '// PLC-PURE-END'), cut('// REV-PURE-BEGIN', '// REV-PURE-END'), cut('// DSC-PURE-BEGIN', '// DSC-PURE-END'),
  'const FUZZY_TITLE_THRESHOLD = 0.75;', cut('const NAME_TRANSLIT_ALIASES', '};') + '};', ...['wordsOf', 'levenshtein', 'wordsMatch', 'fuzzyTitleScore', 'normalizeNamePart', 'stripGeniusTranslation'].map(fn),
  'return { plcMakePlaylist, dscMatch, dscMissing, dscStates };'].join('\n'))();

const now = new Date(2026, 11, 23);
const lists = titles => titles.map((title, i) => plcMakePlaylist({ id: 'p' + i, title }, i));
let next = 1;
const album = (name, year, type = 'album', rest = {}) => ({ id: next++, name, year, type, ...rest });
const pairs = (artists, albums, titles, set) => {
  const playlists = lists(titles);
  return Object.fromEntries(dscMatch({ artists: [artists].flat(), albums, playlists, now, pairs: set }).map(a => [a.name, a.playlists.map(p => p.title)]));
};
const same = (artists, name, year, title, type) => assert.deepEqual(pairs(artists, [album(name, year, type)], [title])[name], [title], `${name} = ${title}`);
const not = (artists, name, year, title) => assert.deepEqual(pairs(artists, [album(name, year)], [title])[name], [], `${name} ≠ ${title}`);

same('PHARAOH', 'Правило (Rule)', 2020, 'Правило (2020) PHARAOH');
same('SCHOKK', 'Лёд (Ice, Vol. 2)', 2017, 'Лёд, Часть 2 (2017) Schokk');
same('SCHOKK', 'Голод (Hunger, Vol. 1)', 2016, 'Голод, Часть 1 (2016) Schokk');
same('Yung Trappa', 'Jesse Pinkman 2', 2014, 'Jessie Pikman 2 (no DJ) (2014) Yung Trappa');
same('OFFMi', '.К.О.M', 2018, '.K.O.M (2018) OFFMi');
same('ежемесячные', 'Kallo Party ’84', 2016, "Kallo Part '84 (2016) ежемесячные");
same('$uicideboy$', 'KILL YOURSELF Part VI: The Tsunami Saga', 2014, 'KILL YOUR$ELF Part VI: The T$unami $aga (2014) $uicideboy$', 'ep');
same('CENTR', 'Система (System)', 2016, 'CENTR (2016) Система');
same(['Guf', 'Гуф (Guf)'], 'Баста / Гуф (Basta / Guf)', 2010, 'Баста-Гуф (2010) Баста, Гуф');
same('УННВ (UNNV)', 'О’дно (O’ne)', 2012, "О'дно (2012) УННВ");
// another number, another year, another artist
not('$uicideboy$', 'KILL YOURSELF Part XVI: The Faded Stains Saga', 2017, 'KILL YOURSELF PART XVII: The Suburban Sacrifice Saga (2017) $uicideboy$');
not('Слава КПСС', 'ОВЕРХАЙП 2 (OVERHYPE 2)', 2018, 'ОВЕРХАЙП 3 (2018) Замай, Слава Кпсс');
not('Баста', 'Баста 1', 2006, 'Баста 2 (2007) Баста');
not('Каста', 'Платина', 2024, 'Платина (2024) Платина');

{ // the exact name goes first, a playlist is only one album, an album may have two playlists
  const got = pairs('STICKYFLOW', [album('Street Music', 2022), album('Street Music 2', 2023)], ['Street Music 2 (2023) STICKYFLOW', 'Street Music (2022) STICKYFLOW', 'Street Music (no DJ) (2022) STICKYFLOW']);
  assert.deepEqual(got, { 'Street Music 2': ['Street Music 2 (2023) STICKYFLOW'], 'Street Music': ['Street Music (2022) STICKYFLOW', 'Street Music (no DJ) (2022) STICKYFLOW'] });
}
{ // extras are marked, announcements left out unless they are here already
  const albums = [album('THY WILL BE DONE', 2025), album('THY WILL BE DONE (Clean Version)', 2025), album('A5*', 2027), album('INSOMNIA', 2026, 'album', { month: 12, day: 30 }),
    album('Мэверикс', 2024, 'single'), album('LaFlare', 0), album('YungTreezyCrazy 2', 0)];
  const got = dscMatch({ artists: ['X'], albums, playlists: lists(['Yung Trezzy Crazy 2 (2015) X']), now });
  assert.deepEqual(got.map(a => [a.name, a.extra]), [['THY WILL BE DONE', false], ['THY WILL BE DONE (Clean Version)', true], ['Мэверикс', true], ['YungTreezyCrazy 2', false]]);
}
{ // what a person has set wins, and «not here» too
  const krug = album('О***** Круг (O***** Circle)', 2019), sosa = album('Sosa Muzik', 2021), titles = ['Опиаты круг (2019) Платина', 'Sosa Muzik (2021) Платина'];
  assert.deepEqual(pairs('Платина', [krug, sosa], titles)[krug.name], []);
  const got = pairs('Платина', [krug, sosa], titles, { [krug.id]: 'p0', [sosa.id]: '' });
  assert.deepEqual([got[krug.name], got[sosa.name]], [[titles[0]], []]);
  assert.deepEqual(pairs('Платина', [sosa], titles, { [sosa.id]: 'gone' })[sosa.name], [titles[1]], 'a playlist that is no more: the names decide again');
}

const t = title => ({ title });
assert.deepEqual(dscMissing([t('Небо'), t('Дико'), t('Ещё раз')], [t('Дико [vk.com/reuploadunder]'), t('Еще раз (feat. X) [vk.com/reuploadunder]')]), [t('Небо')]);
{ // the same titles as VK and Genius have them on the live page
  const all = (album, list) => assert.deepEqual(dscMissing(album.map(raw => ({ title: raw.replace(/\s*\([^)]*\)/g, ''), raw })), list.map(t)).map(e => e.title), []);
  all(['НГ2', 'A.C.A.B.', 'Архив, скит'], ['Архив (Скит) [vk.com/x]', 'А.С.А.В. (feat. Princip)', 'Н.Г.2']);
  all(['Skittles', 'Хм…'], ['Skittles (skit) feat. Бу [vk.com/x]', 'Хм... (skit)']);
  all(['FACEFVCK', 'Пацаны', 'Пацаны — QT версия', 'Пацаны (Поп панк версия)'], ['FACEFUCK', 'ПАЦАНЫ (Поп панк версия)', 'ПАЦАНЫ (Qt версия)', 'ПАЦАНЫ']);
  all(['Криминальная Россия', 'Дно', 'За****ал', 'Тринити (Remix)'], ['Криминальная', 'На дно', 'Заколебал', 'Тринити (rmx) ft. Иезекииль 25:17 и Отрицательное Влияние']);
  const left = (album, list) => dscMissing(album.map(t), list.map(t)).map(e => e.title);
  assert.deepEqual(left(['Медные трубы'], ['Когда ты сломан']), ['Медные трубы']);
  assert.deepEqual(left(['Вождь', 'Трамвай 2', 'Трамвай', 'Дом'], ['Вождь Remix', 'Трамвай', 'Домой']), ['Вождь', 'Трамвай 2', 'Дом'], 'another version, another number, half a word');
}
assert.equal(dscMissing([t('Интро'), t('Интро')], [t('Интро')]).length, 1, 'one track stands for one title');
{
  const [a, b, c] = dscStates(
    [{ id: 1, playlists: [{ id: 'x' }, { id: 'y' }] }, { id: 2, playlists: [{ id: 'z' }] }, { id: 3, playlists: [] }],
    { 1: ['Небо (Sky)', 'Дико (Wild)'], 2: ['Кобра'] },
    pl => ({ x: [t('Небо')], y: [t('Небо'), t('Дико')], z: null })[pl.id]);
  assert.deepEqual([a.state, a.playlist.id, a.total], ['full', 'y', 2], 'the fuller of two playlists counts');
  assert.deepEqual([b.state, b.missing.length], ['full', 0], 'nothing is called missing when the playlist was not read');
  assert.equal(c.state, 'none');
}
console.log('discography ok');
