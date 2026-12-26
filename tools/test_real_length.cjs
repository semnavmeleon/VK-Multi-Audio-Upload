// Настоящая длина из заголовка MP3: честного, испорченного операцией
// «Сломанная длительность» и без заголовка. node tools/test_real_length.cjs
const fs = require('fs'), path = require('path'), vm = require('vm'), assert = require('assert/strict');
const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
const source = read('injected.js');
const box = vm.createContext({ TextDecoder, TextEncoder, crypto: globalThis.crypto, Uint8Array, DataView });
box.self = box.globalThis = box;
vm.runInContext(source.slice(source.indexOf('// MP3LEN-PURE-BEGIN'), source.indexOf('// MP3LEN-PURE-END'))
  + '\nObject.assign(this, { mp3TagSize, mp3Head, mp3Length });', box);
const tags = vm.runInContext(read('audio-processing/mp3-tags.js') + '\nMp3Tags', box);

// 320 kbps, 44100 Hz, stereo: `count` frames after an Info frame that counts them
function song(count, info = true) {
  const frame = () => { const b = new Uint8Array(1044); b.set([255, 251, 0xE0, 0x00]); return b; };
  const frames = Array.from({ length: count + 1 }, frame);
  if (info) {
    const view = new DataView(frames[0].buffer);
    frames[0].set(new TextEncoder().encode('Info'), 36);
    view.setUint32(40, 15); view.setUint32(44, count); view.setUint32(48, (count + 1) * 1044);
    frames[0].set(new TextEncoder().encode('LAME3.100'), 156);
  }
  const out = new Uint8Array(frames.length * 1044);
  frames.forEach((b, i) => out.set(b, i * 1044));
  return out;
}
const ofHead = b => box.mp3Length(box.mp3Head(b, box.mp3TagSize(b)), 0);
const ofSize = b => box.mp3Length(box.mp3Head(b, box.mp3TagSize(b)), b.length - box.mp3TagSize(b));
const count = 8351, real = count * 1152 / 44100, near = (a, b, why) => assert(Math.abs(a - b) < 0.3, `${why}: ${a} вместо ${b}`);

near(ofHead(song(count)), real, 'честный заголовок');
near(ofSize(song(count)), real, 'он же через размер файла');
near(ofSize(song(count, false)), real, 'без заголовка');
for (const type of [0, 2, 3, 4, 6]) {
  const broken = tags.apply(song(count), { broken_duration: {
    broken_type: type, broken_custom_sec: 5000, broken_corrupt_toc: true, broken_corrupt_lame: true, broken_corrupt_vbri: true, broken_multi_tlen: true } });
  assert(ofHead(broken) >= 3600, 'тип ' + type + ' не испортил заголовок');
  near(ofSize(broken), real, 'сломанная длительность, тип ' + type);
}
assert.equal(box.mp3Head(new Uint8Array(400), 0), null);
console.log('real length: ok');
