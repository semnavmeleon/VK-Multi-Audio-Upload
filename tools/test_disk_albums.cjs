// «Альбомы с диска» (content.js, ALB-PURE): splitting files into albums, what is
// ticked at first, one playlist per album. Run: node tools/test_disk_albums.cjs
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'content.js'), 'utf8');
const start = source.indexOf('  // ALB-PURE-BEGIN');
const end = source.indexOf('  // ALB-PURE-END');
assert.ok(start > 0 && end > start, 'album block not found');
const context = vm.createContext({});
vm.runInContext(source.slice(start, end) + '\nthis.api = { albGroup, albPreselect, autoPlaylistParts, albFolderCover };', context);
const { albGroup, albPreselect, autoPlaylistParts, albFolderCover } = context.api;

const track = (file, TALB, TPE1, rest = {}) => ({ path: file, file: { name: file.split('/').pop() }, tags: { TALB, TPE1, ...rest } });
const shape = items => Array.from(albGroup(items), a => [a.title, ...Array.from(a.tracks, t => t.file.name)]);

// guests do not split an album, with or without folders
for (const dir of ['Музыка/Альбом/', '']) {
  assert.deepEqual(shape([
    track(dir + 'c.mp3', 'Альбом', 'Кто-то feat. Другой', { TRCK: '3', TYER: '2020' }),
    track(dir + 'a.mp3', 'Альбом', 'Кто-то', { TRCK: '1/3', TYER: '2020' }),
    track(dir + 'b.mp3', 'альбом ', 'Кто-то, Гость', { TRCK: '2', TYER: '2020' }),
  ]), [['Альбом (2020) Кто-то', 'a.mp3', 'b.mp3', 'c.mp3']]);
}

// one folder, no artist in common: a compilation without an artist in its name
assert.deepEqual(shape([track('Сборник/1.mp3', 'Хиты', 'А'), track('Сборник/2.mp3', 'Хиты', 'Б'), track('Сборник/3.mp3', 'Хиты', 'В')]),
  [['Хиты', '1.mp3', '2.mp3', '3.mp3']]);

// the same album name by different artists, together in one folder and apart
for (const [a, b] of [['Все', 'Все'], ['А', 'Б']]) {
  assert.equal(shape([
    track(a + '/1.mp3', 'Greatest Hits', 'Queen', { TPE2: 'Queen' }),
    track(b + '/2.mp3', 'Greatest Hits', 'ABBA', { TPE2: 'ABBA' }),
  ]).length, 2);
}

// editions stay apart
assert.equal(shape([track('X/1.mp3', 'Альбом', 'А'), track('X (Deluxe)/1.mp3', 'Альбом (Deluxe)', 'А')]).length, 2);

// discs: by folder or by tag, one after another
assert.deepEqual(shape([
  track('Двойник/CD2/01.mp3', 'Двойник', 'А', { TRCK: '1' }), track('Двойник/CD1/02.mp3', 'Двойник', 'А', { TRCK: '2' }),
  track('Двойник/CD1/01.mp3', 'Двойник', 'А', { TRCK: '1' }), track('Двойник/Диск 2/02.mp3', 'Двойник', 'А', { TRCK: '2' }),
]), [['Двойник А', '01.mp3', '02.mp3', '01.mp3', '02.mp3']]);
assert.deepEqual(shape([
  track('Д/b1.mp3', 'Д', 'А', { TRCK: '1', TPOS: '2/2' }), track('Д/a2.mp3', 'Д', 'А', { TRCK: '2', TPOS: '1/2' }),
  track('Д/a1.mp3', 'Д', 'А', { TRCK: '1', TPOS: '1/2' }),
]), [['Д А', 'a1.mp3', 'a2.mp3', 'b1.mp3']]);
assert.equal(shape([track('Discovery/1.mp3', '', 'А'), track('CD-сборник/1.mp3', '', 'Б')]).length, 2);

// no album tag: the folder, by its full path, with natural file order
assert.deepEqual(shape([
  track('А/Синглы/10 x.mp3'), track('А/Синглы/2 y.mp3'), track('Б/Синглы/1.mp3'),
]), [['Синглы', '2 y.mp3', '10 x.mp3'], ['Синглы', '1.mp3']]);
// a watermark is no album name
assert.deepEqual(shape([track('Папка/1.mp3', '[vk.com/reuploadunder]', 'А'), track('Папка/2.mp3', 'vk.com/other', 'А')]),
  [['Папка', '1.mp3', '2.mp3']]);
// an untagged file among the files of one album is one of them
assert.equal(shape([track('П/1.mp3', 'Альбом', 'А'), track('П/2.mp3')]).length, 1);
// loose files without tags: each on its own
assert.equal(shape([track('1.mp3'), track('2.mp3')]).length, 2);

// first ticks: whole albums that fit
const pick = (sizes, left) => {
  const albums = sizes.map(n => ({ tracks: Array.from({ length: n }) }));
  albPreselect(albums, left);
  return albums.map(a => a.on.size);
};
assert.deepEqual(pick([10, 25, 5], 20), [10, 0, 5]);
assert.deepEqual(pick([10, 25], null), [10, 25]);
assert.deepEqual(pick([10], 0), [0]);

// playlists: the album's own order, tracks already in the library included
const item = (album, order, more) => ({ name: `${album}-${order}`, place: { album, order }, ...more });
const parts = autoPlaylistParts([item(1, 1), item(0, 0), item(1, 0)], [
  { title: 'a' }, { title: 'b', existing: [item(1, 2, { existing: true })] }, { title: 'c', existing: [item(2, 0, { existing: true })] },
]);
assert.deepEqual(Array.from(parts, p => [p.release.title, ...Array.from(p.items, i => i.name)]), [['a', '0-0'], ['b', '1-0', '1-1', '1-2']]);
assert.ok(!('existing' in parts[1].release));
const plain = [item(0, 0)];
assert.equal(autoPlaylistParts(plain, null)[0].items, plain);
assert.equal(autoPlaylistParts(plain, undefined)[0].release, undefined);

// a picture next to the tracks, or above the disc folders; a shared folder's picture is nobody's
{
  const image = p => ({ path: p, file: { name: p.split('/').pop() } });
  const albums = albGroup([track('М/А/1.mp3', 'А', 'x'), track('М/Б/CD1/1.mp3', 'Б', 'y'), track('М/1.mp3', 'В', 'z'), track('М/2.mp3', 'Г', 'w')]);
  const images = [image('М/А/back.jpg'), image('М/А/Cover.jpg'), image('М/Б/front.png'), image('М/фото.jpg')];
  assert.deepEqual(Array.from(albums, a => albFolderCover(a, albums, images)?.path), ['М/А/Cover.jpg', 'М/Б/front.png', undefined, undefined]);
}

// FLAC, OGG, Opus, M4A: tags and picture (the readers are not in the pure block)
async function formats() {
  const code = source.slice(source.indexOf('  const VORBIS_TAGS'), source.indexOf('  // ─── cover compositor'));
  const box = vm.createContext({ TextDecoder, DataView, Uint8Array, Blob, atob });
  vm.runInContext(code + '\nthis.read = readID3;', box);
  const le = n => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
  const be = n => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };
  const str = (s, len) => { const b = Buffer.from(s); return Buffer.concat([len(b.length), b]); };
  const block = (type, body) => Buffer.concat([Buffer.from([type, body.length >> 16, body.length >> 8 & 255, body.length & 255]), body]);
  const comments = ['album=Альбом', 'ARTIST=А', 'ARTIST=Б', 'TRACKNUMBER=3', 'DISCNUMBER=2', 'DATE=2015-01-02', 'X=1'];
  const picture = Buffer.alloc(300, 7);
  const vorbis = list => Buffer.concat([str('lib', le), le(list.length), ...list.map(c => str(c, le))]);
  const pictureBlock = Buffer.concat([be(3), str('image/png', be), str('об', be), Buffer.alloc(16), be(picture.length), picture]);
  const expected = { TALB: 'Альбом', TPE1: 'А, Б', TRCK: '3', TPOS: '2', TDRC: '2015-01-02' };
  const check = async (name, parts, want = expected) => {
    const { APIC, ...tags } = await box.read(new File(parts, name));
    assert.deepEqual({ ...tags }, want, name);
    assert.equal(APIC?.mime, 'image/png', name);
    assert.ok(Buffer.from(APIC.data).equals(picture), name);
  };
  await check('a.flac', [Buffer.from('fLaC'), block(0, Buffer.alloc(34)), block(4, vorbis(comments)), block(6 | 128, pictureBlock), Buffer.alloc(500)]);

  // the comment packet spans pages; a page of another stream lies in between
  const page = (serial, segments) => {
    const head = Buffer.alloc(27);
    head.write('OggS');
    head.writeUInt32LE(serial, 14);
    head[26] = segments.length;
    return Buffer.concat([head, Buffer.from(segments.map(s => s.length)), ...segments]);
  };
  const lace = packet => { const out = []; for (let p = 0; ; p += 255) { out.push(packet.subarray(p, p + 255)); if (out.at(-1).length < 255) return out; } };
  const withPicture = vorbis([...comments, 'METADATA_BLOCK_PICTURE=' + pictureBlock.toString('base64')]);
  for (const [name, first, prefix] of [['a.ogg', '\x01vorbis', '\x03vorbis'], ['a.opus', 'OpusHead', 'OpusTags'], ['a.oga', '\x7fFLAC', '\x04\0\0\0']]) {
    const segments = lace(Buffer.concat([Buffer.from(prefix, 'latin1'), withPicture]));
    assert.ok(segments.length > 2);
    await check(name, [page(5, [Buffer.from(first, 'latin1')]), page(9, [Buffer.from('other')]), page(5, segments.slice(0, 2)),
      page(9, [Buffer.from('other')]), page(5, [...segments.slice(2), Buffer.from('next')])]);
  }

  const atom = (name, ...body) => { const b = Buffer.concat(body); return Buffer.concat([be(b.length + 8), Buffer.from(name, 'latin1'), b]); };
  const value = body => atom('data', be(1), be(0), Buffer.from(body));
  const ilst = atom('ilst', atom('\xA9alb', value('Альбом')), atom('\xA9ART', value('А'), value('Б')), atom('\xA9day', value('2015-01-02')),
    atom('trkn', value([0, 0, 0, 3, 0, 12, 0, 0])), atom('disk', value([0, 0, 0, 2, 0, 0])), atom('covr', value(Buffer.concat([Buffer.from([0x89]), picture.subarray(1)]))));
  picture[0] = 0x89;
  for (const version of [be(0), Buffer.alloc(0)]) {
    await check('a.m4a', [atom('ftyp', Buffer.from('M4A ')), atom('mdat', Buffer.alloc(5000)),
      atom('moov', atom('mvhd', Buffer.alloc(100)), atom('udta', atom('meta', version, atom('hdlr', Buffer.alloc(25)), ilst)))], { ...expected, TPE1: 'А', TRCK: '3/12' });
  }
  // no tags, and a file cut short, are just empty
  for (const parts of [[atom('ftyp', Buffer.from('M4A ')), atom('mdat', Buffer.alloc(50))], [Buffer.from('OggS')], [Buffer.from('fLaC')]]) {
    assert.deepEqual({ ...await box.read(new File(parts, 'x')) }, {});
  }
}
formats().then(() => console.log('disk albums: ok'), error => { console.error(error); process.exitCode = 1; });
