const Mp3Tags = (() => {
  const encoder = new TextEncoder();
  const decoder = new TextDecoder('ascii');
  const bytes = text => encoder.encode(text);
  const syncsafe = n => [n >>> 21 & 127, n >>> 14 & 127, n >>> 7 & 127, n & 127];
  const be32 = n => Uint8Array.of(n >>> 24, n >>> 16, n >>> 8, n);
  const integer = (array, offset) => new DataView(array.buffer, array.byteOffset, array.byteLength).getUint32(offset);
  const between = (min, max) => min + Math.random() * (max - min);
  const shuffle = values => {
    for (let i = values.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [values[i], values[j]] = [values[j], values[i]];
    }
    return values;
  };
  function join(parts) {
    const result = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
    let offset = 0;
    for (const part of parts) {
      result.set(part, offset);
      offset += part.length;
    }
    return result;
  }
  function frame(name, content, version = 3) {
    return join([bytes(name), version === 4 ? syncsafe(content.length) : be32(content.length), [0, 0], content]);
  }
  function text16(text) {
    const buffer = new Uint8Array(2 + text.length * 2);
    buffer.set([255, 254]);
    const view = new DataView(buffer.buffer);
    for (let i = 0; i < text.length; i++) view.setUint16(2 + i * 2, text.charCodeAt(i), true);
    return buffer;
  }
  function rewriteDuration(audio, p, seconds) {
    if (audio.length < 20 || audio[0] !== 255 || (audio[1] & 224) !== 224) return;
    const header = integer(audio, 0);
    const version = (header >>> 19) & 3;
    const rates = { 3: [44100, 48000, 32000], 2: [22050, 24000, 16000], 0: [11025, 12000, 8000] };
    const sampleRate = rates[version]?.[(header >>> 10) & 3];
    if (!sampleRate) return;
    const frames = Math.ceil(seconds * sampleRate / (version === 3 ? 1152 : 576));
    const mono = (header >>> 6 & 3) === 3;
    const xing = 4 + ((header >>> 16 & 1) ? 0 : 2) + (version === 3 ? (mono ? 17 : 32) : (mono ? 9 : 17));
    const view = new DataView(audio.buffer, audio.byteOffset, audio.length);
    const size = (oldFrames, oldBytes) => frames ? Math.min(0xfffffffe,
      Math.max(audio.length + 1024, oldFrames ? frames * oldBytes / oldFrames : oldBytes)) : 0;
    if (xing + 12 < audio.length && ['Xing', 'Info'].includes(decoder.decode(audio.subarray(xing, xing + 4)))) {
      const flags = view.getUint32(xing + 4);
      let next = xing + 8;
      let oldFrames = 0;
      if (flags & 1) {
        oldFrames = view.getUint32(next);
        view.setUint32(next, frames);
        next += 4;
      }
      if (flags & 2) {
        view.setUint32(next, size(oldFrames, view.getUint32(next)));
        next += 4;
      }
      if (flags & 4 && next + 100 <= audio.length) {
        if (p.broken_corrupt_toc) audio.set(shuffle(Array.from(audio.subarray(next, next + 100))), next);
        next += 100;
      }
      if (flags & 8) next += 4;
      if (p.broken_corrupt_lame && next + 24 <= audio.length && /^(LAME|Lavc|Lavf)/i.test(decoder.decode(audio.subarray(next, next + 4)))) {
        crypto.getRandomValues(audio.subarray(next + 21, next + 24));
      }
    }
    if (p.broken_corrupt_vbri && audio.length >= 54 && decoder.decode(audio.subarray(36, 40)) === 'VBRI') {
      view.setUint32(46, size(view.getUint32(50), view.getUint32(46)));
      view.setUint32(50, frames);
    }
  }
  function apply(mp3, methods) {
    const broken = methods.broken_duration;
    const padding = methods.id3_padding_attack?.id3_padding_bytes ?? 0;
    const lyrics = methods.embed_text?.embed_text_value.trim();
    if (!broken && !padding && !lyrics && !methods.reorder_tags) return mp3;
    const hasHeader = mp3.length >= 10 && decoder.decode(mp3.subarray(0, 3)) === 'ID3';
    const end = hasHeader ? 10 + mp3.subarray(6, 10).reduce((size, digit) => size * 128 + (digit & 127), 0) : 0;
    const frames = [];
    for (let i = 10; i + 10 <= end && mp3[i] !== 0;) {
      const next = i + 10 + integer(mp3, i + 4);
      if (next > end || next > mp3.length) break;
      const name = decoder.decode(mp3.subarray(i, i + 4));
      if (!(lyrics && name === 'USLT') && !(broken && name === 'TLEN')) frames.push(mp3.subarray(i, next));
      i = next;
    }
    const audio = mp3.subarray(end);
    if (padding) {
      const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
      const randomText = Array.from({ length: Math.min(padding, 2048) }, () =>
        alphabet[Math.floor(Math.random() * alphabet.length)]).join('');
      const hex = Array.from(crypto.getRandomValues(new Uint8Array(16)), value => value.toString(16).padStart(2, '0')).join('');
      for (const [label, value] of [['VK_Modifier_Padding', randomText], ['meta_noise', hex]]) {
        frames.push(frame('TXXX', join([[1], text16(label), [0, 0], text16(value)])));
      }
    }
    if (broken) {
      const type = broken.broken_type;
      const seconds = [
        () => between(21600, 86400), () => between(0.1, 3), () => between(3601, 86400),
        () => 86400, () => Math.min(86400, Math.max(3601, broken.broken_custom_sec)), () => 0, () => 86400,
      ][type]();
      const ms = type === 6 ? Math.floor(between(86399999, 86400002)) : Math.ceil(seconds * 1000);
      frames.push(frame('TLEN', join([[0], bytes(String(ms))])));
      if (broken.broken_multi_tlen) {
        const low = [0, 2, 3, 4, 6].includes(type) ? 3601000 : 100;
        const integerBetween = (min, max) => Math.floor(between(min, max + 1));
        const number = () => integerBetween(low, 86400000);
        const alternatives = [
          ['DURATION_0', integerBetween(low, Math.max(low, Math.min(ms * 3, 86400000)))],
          ['DURATION_1', integerBetween(low, Math.max(low, 43200000))],
          ['DURATION_2', integerBetween(Math.min(Math.max(ms, low), 86400000), 86400000)],
          ['LENGTH', number()],
        ];
        for (const [key, value] of alternatives) {
          frames.push(frame('TXXX', join([[0], bytes(key), [0], bytes(String(value))])));
        }
        for (const owner of ['com.apple.streaming.transportStreamTimestamp', 'duration_ms']) {
          frames.push(frame('PRIV', join([bytes(owner), [0], be32(number())])));
        }
      }
      rewriteDuration(audio, broken, seconds);
    }
    if (lyrics) frames.push(frame('USLT', join([[1], bytes('XXX'), text16(''), [0, 0], text16(lyrics)])));
    const frameId = row => decoder.decode(row.subarray(0, 4));
    const preferred = ['TIT2', 'TPE1', 'TRCK', 'TALB', 'TPOS', 'TDRC', 'TCON'];
    const priority = row => (preferred.indexOf(frameId(row)) + preferred.length + 1) % (preferred.length + 1);
    frames.sort((a, b) => priority(a) - priority(b) || a.length - b.length || frameId(a).localeCompare(frameId(b)));
    const version = methods.reorder_tags && !lyrics && !broken ? 4 : 3;
    const outputFrames = version === 4 ? frames.map(row => frame(frameId(row), row.subarray(10), version)) : frames;
    const padBytes = padding ? 1024 : Math.max(0, end - 10 - outputFrames.reduce((sum, row) => sum + row.length, 0));
    const tagSize = outputFrames.reduce((sum, row) => sum + row.length, padBytes);
    return join([[73, 68, 51, version, 0, 0, ...syncsafe(tagSize)], ...outputFrames, new Uint8Array(padBytes), audio]);
  }
  return { apply };
})();
