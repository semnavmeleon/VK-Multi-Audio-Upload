// «Проверка файлов» и «Сверка по звучанию» (content.js, SND-PURE): the marks
// and the print of a sound, on signals made here.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../content.js'), 'utf8');
const start = source.indexOf('  // SND-PURE-BEGIN'), end = source.indexOf('  // SND-PURE-END');
assert.ok(start > 0 && end > start, 'SND-PURE not found');
const s = vm.runInThisContext('(() => {' + source.slice(start, end) + '\nreturn { sndStart, sndFeed, sndCut, sndMp3, sndMarks, sndSmall, sndPrint, sndApart, SND_RATE }; })()');
const RATE = s.SND_RATE;

let seed = 7;
const random = () => ((seed = Math.imul(seed, 1103515245) + 12345 & 0x7fffffff) / 0x7fffffff) * 2 - 1;
// noise whose loudness wanders as music does
function noise(seconds, level = 0.1) {
  let gain = 1;
  return Float32Array.from({ length: Math.round(seconds * RATE) }, (_, i) => { if (i % 5000 === 0) gain = 0.8 + 0.2 * random(); return random() * level * gain; });
}
function below(signal, hz) {
  const taps = Float32Array.from({ length: 255 }, (_, i) => { const x = i - 127, w = 0.42 + 0.5 * Math.cos(Math.PI * x / 127) + 0.08 * Math.cos(2 * Math.PI * x / 127); return (x ? Math.sin(2 * Math.PI * hz / RATE * x) / (Math.PI * x) : 2 * hz / RATE) * w; });
  const out = new Float32Array(signal.length);
  for (let i = 127; i < signal.length - 127; i++) { let v = 0; for (let k = 0; k < 255; k++) v += taps[k] * signal[i - 127 + k]; out[i] = v; }
  return out;
}
const fade = (signal, seconds = 2) => { const n = seconds * RATE; for (let i = 0; i < n; i++) signal[signal.length - 1 - i] *= i / n; return signal; };
const marks = (signal, extra) => { const st = s.sndStart(); for (let i = 0; i < signal.length; i += RATE * 10) s.sndFeed(st, signal.subarray(i, i + RATE * 10)); return s.sndMarks(st, extra); };
const names = (...a) => marks(...a).map(m => m.name).join();
const joined = (...parts) => { const out = new Float32Array(parts.reduce((n, p) => n + p.length, 0)); let at = 0; for (const p of parts) { out.set(p, at); at += p.length; } return out; };
const quiet = seconds => new Float32Array(Math.round(seconds * RATE));

const song = noise(12);
assert.equal(names(fade(song.slice())), '', 'a clean file has no marks');
for (const [hz, kbps] of [[16000, 128], [17400, 160], [18800, 192]]) {
  const found = marks(fade(below(song, hz)));
  assert.equal(found.map(m => m.name).join(), 'Не 320', hz);
  assert.match(found[0].tip, new RegExp(kbps + ' кбит/с'));
}
assert.equal(names(fade(below(song, 20200))), '', 'an honest 320');

assert.equal(names(song), 'Обрыв', 'ends at full volume');
assert.equal(names(joined(song, noise(8.01))), 'Обрыв', 'the last piece is a hundredth of a second');
assert.equal(names(joined(song, quiet(0.05))), 'Обрыв', 'the padding of an encoder is no ending');
assert.equal(names(joined(song, quiet(1))), '', 'a hard last note and silence after it');
const silent = marks(joined(quiet(4), song, quiet(5), fade(song.slice()), quiet(10)));
assert.equal(silent.map(m => m.name).join(), 'Тишина');
assert.equal(silent[0].tip, 'В начале 4 с\nС 0:16 на 5 с\nВ конце 10 с');
assert.equal(names(joined(quiet(1), fade(song.slice()), quiet(4))), '', 'ordinary pauses');
assert.equal(marks(quiet(20))[0].tip, 'В файле нет звука');
assert.ok(names(fade(noise(12, 3).map(v => Math.max(-1, Math.min(1, v))))).includes('Перегруз'));
assert.equal(names(fade(song.slice()), { missing: 30 }), 'Обрыв', 'the header promises more');

// MP3 frames: 320 kbps, 44.1 kHz, 1044 or 1045 bytes each
function mp3(frames, { tag = 0, info = false } = {}) {
  const parts = [];
  if (tag) parts.push(Buffer.from([0x49, 0x44, 0x33, 3, 0, 0, 0, 0, tag >> 7, tag & 127]), Buffer.alloc(tag, 0xff));
  for (let i = 0; i < frames; i++) {
    const pad = i % 2, frame = Buffer.alloc(1044 + pad, 1);
    frame.set([0xff, 0xfb, 0xe0 | pad << 1, 0x44]);
    if (!i && info) frame.write('Info', 36, 'latin1');
    parts.push(frame);
  }
  return Buffer.concat(parts);
}
const whole = mp3(500, { tag: 300, info: true });
let walk = s.sndMp3(whole, 5);
assert.equal([walk.frames, walk.lost, walk.short, walk.parts.length, walk.end === whole.length].join(), '499,0,0,3,true');
assert.equal(walk.parts[0], 310 + 1044, 'the frame of a header is not sound');
walk = s.sndMp3(whole.subarray(0, whole.length - 400));
assert.equal([walk.frames, walk.short].join(), '498,400', 'cut in the middle of a frame');
walk = s.sndMp3(Buffer.concat([mp3(100), Buffer.alloc(9000), mp3(100)]));
assert.equal([walk.frames, walk.lost].join(), '200,9000', 'a hole in the middle');
walk = s.sndMp3(Buffer.concat([mp3(100), Buffer.from('TAG' + 'x'.repeat(125))]));
assert.equal([walk.frames, walk.lost, walk.short].join(), '100,0,0', 'tags at the end are no damage');
assert.equal(s.sndMp3(Buffer.alloc(5000, 65)), null);

// the print: the same sound filtered, quieter, noisy and shifted against another one
const other = noise(28), base = noise(28);
const dense = s.sndPrint(s.sndSmall(base));
const piece = (signal, from) => s.sndPrint(s.sndSmall(signal.subarray(from * RATE, (from + 8) * RATE)), 4);
const worse = below(base, 8000).map(v => v * 0.4 + random() * 0.004);
assert.ok(s.sndApart(piece(base, 10), dense) < 0.05);
const same = s.sndApart(piece(worse, 7.777), dense), strange = s.sndApart(piece(other, 10), dense);
assert.ok(same < 0.3, 'the same: ' + same);
assert.ok(strange > 0.4, 'another: ' + strange);

console.log('file check: ok');
