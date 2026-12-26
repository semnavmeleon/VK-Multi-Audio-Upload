// «Пост»: the text of a wall post out of a template, and a template out of an edited text.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const src = fs.readFileSync(path.join(__dirname, '..', 'content.js'), 'utf8');
const cut = (from, to) => { const a = src.indexOf(from), b = src.indexOf(to, a); assert.ok(a >= 0 && b > a, from); return src.slice(a, b); };
const fn = name => cut(`function ${name}(`, '\n  }\n') + '\n  }\n';
const { plcMakePlaylist, pstFill, pstValues, pstTemplate, pstPlace, pstTracks, PST_ONE, PST_MANY } = new Function([
  cut('// PLC-PURE-BEGIN', '// PLC-PURE-END'), cut('const NAME_TRANSLIT_ALIASES', '};') + '};', fn('normalizeNamePart'),
  cut('const upsPlaylistLink', '\n'), cut('// PST-PURE-BEGIN', '// PST-PURE-END'),
  'return { plcMakePlaylist, pstFill, pstValues, pstTemplate, pstPlace, pstTracks, PST_ONE, PST_MANY };'].join('\n'))();

const list = (title, tracks, id = '-1_500') => ({ ...plcMakePlaylist({ id, title }, 0), accessHash: '', tracks: tracks.map(([artist, name]) => ({ artist, title: name })) });
const M = ' [vk.com/reuploadunder]';
const one = list('10:13 (2025) PHARAOH', [['PHARAOH', 'Небо' + M], ['PHARAOH, Гость', 'Дико (feat. Гость)' + M]]);
const all = { tracks: true, numbers: true, link: true };
const text = (template, pls, on) => pstFill(pstPlace(template, on, pls.length > 1), pstValues(pls, on));

assert.equal(text(PST_ONE, [one], all), '10:13 (2025)\nPHARAOH\n\n1. Небо\n2. Дико (feat. Гость)\n\nhttps://vk.ru/music/playlist/-1_500');
assert.equal(text(PST_ONE, [one], { tracks: true }), '10:13 (2025)\nPHARAOH\n\nНебо\nДико (feat. Гость)');
assert.equal(text(PST_ONE, [one], {}), '10:13 (2025)\nPHARAOH');
// the community's tag never gets into the text, wherever it stands
assert.ok(!text(PST_ONE, [list('Альбом [vk.com/reuploadunder] (2020) Кто-то', [['Кто-то' + M, 'Раз' + M]])], all).includes('reuploadunder]'));
// no year, no artist: no empty brackets and no empty lines
assert.equal(text(PST_ONE, [list('Сборник', [['А', 'Раз'], ['Б', 'Два']])], { tracks: true, numbers: true }), 'Сборник\n\n1. А — Раз\n2. Б — Два');
// somebody else's track shows whose it is
assert.deepEqual(pstTracks(list('Альбом (2020) PHARAOH', [['PHARAOH', 'Раз'], ['Чужой', 'Два']]), false), ['PHARAOH — Раз', 'Чужой — Два']);

const two = [one, list('Сборник', [['А', 'Раз']], '-1_501')];
assert.equal(text(PST_MANY, two, { link: true }), 'Новые релизы\n\nPHARAOH — 10:13 (2025)\nhttps://vk.ru/music/playlist/-1_500\n\nСборник\nhttps://vk.ru/music/playlist/-1_501');
assert.equal(text(PST_MANY, two, {}), 'Новые релизы\n\nPHARAOH — 10:13 (2025)\nСборник');

// an edited text becomes a template and gives the same text back for the same release
const again = (edited, on = all, pls = [one]) => { const t = pstTemplate(edited, pstValues(pls, on)); assert.equal(text(t, pls, on), edited); return t; };
assert.equal(again(text(PST_ONE, [one], all)), PST_ONE);
const edited = 'PHARAOH ВЫПУСТИЛ 10:13!\n\n1. Небо\n2. Дико (feat. Гость)\n\nСлушать: https://vk.ru/music/playlist/-1_500\n#2025';
const kept = again(edited);
assert.equal(kept, '{артист} ВЫПУСТИЛ {название}!\n\n{треки}\n\nСлушать: {ссылка}\n#{год}');
const next = list('Правило (2020) Баста', [['Баста', 'Раз']], '-1_600');
assert.equal(text(kept, [next], all), 'Баста ВЫПУСТИЛ Правило!\n\n1. Раз\n\nСлушать: https://vk.ru/music/playlist/-1_600\n#2020');
// the switched off parts take their line along, and come back where they stood
assert.equal(text(kept, [next], {}), 'Баста ВЫПУСТИЛ Правило!\n\n#2020');
again('Релизы недели\n\n' + pstValues(two, { link: true })['релизы'] + '\n\nПриятного прослушивания', { link: true }, two);
// one corrected song title is no reason to print this album in every next post
assert.match(pstTemplate('10:13\n\n1. Небо\n2. Дико\n3. Три', { 'название': '10:13', 'треки': '1. Небо\n2. ДИКО\n3. Три' }), /^\{название\}\n\n\{треки\}$/);
// a name inside another word is not the artist
assert.equal(pstTemplate('Гуфовый релиз Гуф', { 'артист': 'Гуф' }), 'Гуфовый релиз {артист}');
// an album called by its artist, a title with the year in it
again(text(PST_ONE, [list('Каста (2024) Каста', [['Каста', 'Раз']])], all), all, [list('Каста (2024) Каста', [['Каста', 'Раз']])]);
again(text(PST_ONE, [list('2020 (2020) Кто-то', [['Кто-то', 'Раз']])], all), all, [list('2020 (2020) Кто-то', [['Кто-то', 'Раз']])]);
// words in braces that mean nothing here stay as they are
assert.equal(pstFill('{название} {привет}', { 'название': 'А' }), 'А {привет}');
console.log('post: ok');
