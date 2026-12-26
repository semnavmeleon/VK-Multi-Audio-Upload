/* global AudioFilters, BrowserDsp, DesktopSpectrum, Mp3Tags, createFFmpegCore */
importScripts('core-811.js', '../vendor/dsp/soxr.js', '../vendor/dsp/rubberband.js',
  'spectrum.js', 'filters.js', 'mp3-tags.js', 'dsp.js');

const chunkSize = 256 * 1024;
const roles = new Set(['source', 'merge', 'overlay', 'insert_audio', 'cover']);
const inputs = new Map();
let active = false;
let nextResultChunk;

self.onmessage = async ({ data: message }) => {
  try {
    if (message.type === 'handshake') {
      if (message.version !== 1) throw new Error('Несовместимая версия обработки');
      postMessage({ type: 'handshake_ok', version: 1 });
    } else if (message.type === 'file_chunk' && !active) {
      receiveChunk(message);
    } else if (message.type === 'process' && !active) {
      active = true;
      const output = await render(message);
      await sendResult(output);
    } else if (message.type === 'result_chunk_ack') {
      nextResultChunk?.(message.chunkIndex);
    } else {
      throw new Error('Неверная последовательность команд обработки');
    }
  } catch (error) {
    postMessage({ type: 'error', message: error.message || String(error) });
  }
};

function receiveChunk({ role, extension, data, chunkIndex, totalChunks }) {
  if (!roles.has(role) || !Number.isInteger(totalChunks) || totalChunks < 1 ||
      typeof data !== 'string' || data.length > Math.ceil(chunkSize / 3) * 4) {
    throw new Error('Некорректная часть входного файла');
  }
  if (!inputs.has(role)) {
    const suffix = /^\.[a-z0-9]{1,6}$/.test(extension || '') ? extension : '.bin';
    inputs.set(role, { name: role + suffix, totalChunks, parts: [] });
  }
  const file = inputs.get(role);
  if (file.totalChunks !== totalChunks || file.parts.length !== chunkIndex || chunkIndex >= totalChunks) {
    throw new Error('Нарушена последовательность частей файла');
  }
  file.parts.push(Uint8Array.from(atob(data), ch => ch.charCodeAt(0)));
  postMessage({ type: 'chunk_ack', role, chunkIndex });
}

async function sendResult(output) {
  const totalChunks = Math.ceil(output.length / chunkSize);
  for (let i = 0; i < totalChunks; i++) {
    const chunk = output.subarray(i * chunkSize, (i + 1) * chunkSize);
    let bytes = '';
    for (let j = 0; j < chunk.length; j += 8192) bytes += String.fromCharCode(...chunk.subarray(j, j + 8192));
    const ack = i < totalChunks - 1 ? new Promise(resolve => { nextResultChunk = resolve; }) : null;
    postMessage({ type: 'result_chunk', chunkIndex: i, totalChunks, data: btoa(bytes) });
    if (ack && await ack !== i) throw new Error('Неверное подтверждение части результата');
  }
  postMessage({ type: 'result_done', mimeType: 'audio/mpeg' });
}

async function render({ steps, metadata, settings }) {
  const coreUrl = new URL('../vendor/ffmpeg/ffmpeg-core.js', location.href).href;
  const wasmURL = new URL('../vendor/ffmpeg/ffmpeg-core.wasm', location.href).href;
  const engine = await createFFmpegCore({
    mainScriptUrlOrBlob: coreUrl + '#' + btoa(JSON.stringify({ wasmURL })),
  });
  const fs = engine.FS;
  const paths = {};
  for (const [role, file] of inputs) {
    if (file.parts.length !== file.totalChunks) throw new Error('Файл передан не полностью: ' + role);
    fs.writeFile(file.name, new Uint8Array(await new Blob(file.parts).arrayBuffer()));
    paths[role] = file.name;
  }
  inputs.clear();
  if (!paths.source) throw new Error('Отсутствует исходный файл');
  const activeSteps = Object.fromEntries(steps.map(step => [step.id, step.params]));
  const known = ['cut_fragment', 'trim_silence', 'merge', 'overlay', 'insert_audio', 'vk_infrasonic', 'ultrasonic_noise',
    'fake_metadata', 'bitrate_jitter', 'dither_attack', 'frame_shift', 'id3_padding_attack', 'reorder_tags',
    'broken_duration', 'embed_text', ...Object.keys(AudioFilters.methods)];
  if (steps.some(step => !known.includes(step.id))) throw new Error('Неизвестная операция обработки');
  const exec = async (tool, args, label) => {
    const messages = [];
    engine.setLogger(({ message }) => {
      if (messages.length === 140) messages.shift();
      messages.push(message);
    });
    const code = await engine[tool](...args);
    engine.reset();
    if (code !== 0 && !(tool === 'ffprobe' && code === -1 && fs.analyzePath('probe.json').exists)) {
      throw new Error(`${label} (${code}): ${messages.slice(-4).join(' ')}`);
    }
    return messages.join('\n');
  };
  const ffmpeg = (args, label) => exec('exec', ['-hide_banner', '-loglevel', 'info', '-nostats', ...args], label);
  const probe = async path => {
    await exec('ffprobe', ['-v', 'error', '-show_format', '-show_streams', '-of', 'json', '-o', 'probe.json', path], 'Чтение информации об аудио');
    const parsed = JSON.parse(fs.readFile('probe.json', { encoding: 'utf8' }));
    fs.unlink('probe.json');
    const audio = parsed.streams?.find(stream => stream.codec_type === 'audio');
    if (!audio) throw new Error('В исходном файле не найден аудиопоток');
    return { ...parsed, duration: Number(parsed.format?.duration || audio.duration),
      sr: Number(audio.sample_rate) || 44100, channels: audio.channels };
  };
  const decodePcm = async (path, range) => {
    await ffmpeg(['-i', path, ...range, '-map', '0:a:0', '-ac', '1', '-f', 'f32le', 'analysis.raw'], 'Анализ аудио');
    const samples = fs.readFile('analysis.raw');
    fs.unlink('analysis.raw');
    return samples;
  };
  let current = paths.source;
  const original = await probe(current);
  let info = original;
  let stage = 0;
  const { lossless_intermediate: lossless } = settings;
  const temporaryCodec = lossless ? ['-c:a', 'pcm_s16le'] : ['-c:a', 'libmp3lame', '-q:a', '2'];
  const advance = async (name, args) => {
    const next = `stage-${++stage}.${lossless ? 'wav' : 'mp3'}`;
    await ffmpeg([...args, '-vn', '-map_metadata', '-1', ...temporaryCodec, next], name);
    if (current !== paths.source) fs.unlink(current);
    current = next;
    info = await probe(current);
  };
  const graph = (name, filter, extra) => advance(name, ['-i', current,
    ...(extra ? ['-i', extra] : []), '-filter_complex', filter, '-map', '[out]']);
  const concatenate = async (name, segments, merge = false) => {
    const codec = merge ? ['-c:a', 'pcm_s16le'] : temporaryCodec;
    const ext = merge || lossless ? 'wav' : 'mp3';
    const partNames = [];
    for (const [i, segment] of segments.entries()) {
      const part = `clip-${i}.${ext}`;
      await ffmpeg([...segment, '-vn', '-map_metadata', '-1', ...codec, part], name);
      partNames.push(part);
    }
    fs.writeFile('concat.txt', partNames.map(part => `file '${part}'`).join('\n'));
    await advance(name, ['-f', 'concat', '-safe', '0', '-i', 'concat.txt']);
    for (const part of partNames) fs.unlink(part);
    fs.unlink('concat.txt');
  };
  const role = name => {
    if (!paths[name]) throw new Error('Не выбран дополнительный файл: ' + name);
    return paths[name];
  };
  postMessage({ type: 'progress', pct: 8, stage: 'montage' });
  const cut = activeSteps.cut_fragment;
  if (cut) {
    const start = Math.max(0, info.duration * cut.cut_position_percent / 100 - cut.cut_duration / 2);
    const end = Math.min(info.duration, start + cut.cut_duration);
    const segments = [];
    if (start > 0) segments.push(['-i', current, '-t', String(start)]);
    if (end < info.duration) segments.push(['-i', current, '-ss', String(end)]);
    if (segments.length) await concatenate('Вырезать фрагмент', segments);
  }
  const trim = activeSteps.trim_silence;
  if (trim) {
    const log = await ffmpeg(['-i', current, '-af', `silencedetect=noise=${trim.trim_silence_threshold}dB:duration=0.3`,
      '-vn', '-f', 'null', '-'], 'Поиск тишины');
    const start = log.match(/silence_start:\s*(-?[\d.]+(?:e[+-]?\d+)?)/i);
    const end = log.match(/silence_end:\s*([\d.]+(?:e[+-]?\d+)?)/i);
    if (start && end && Number(start[1]) <= 0.3) {
      const seconds = Math.min(Number(end[1]), trim.trim_duration);
      if (seconds < info.duration) await advance('Обрезать тишину', ['-i', current, '-ss', String(seconds)]);
    }
  }
  if (activeSteps.merge) await concatenate('Объединить треки',
    [current, role('merge')].map(path => ['-i', path, '-ar', '44100', '-ac', '2']), true);
  if (activeSteps.overlay) {
    const level = activeSteps.overlay.overlay_volume;
    const main = Math.max(0.5, 1 - level * 0.5);
    await graph('Наложение',
      `[0:a]volume=${main.toFixed(4)}[main];[1:a]volume=${level.toFixed(4)}[extra];[main][extra]amix=inputs=2:duration=first:dropout_transition=0:normalize=0,alimiter=limit=0.98:attack=5:release=50[out]`,
      role('overlay'));
  }
  if (activeSteps.insert_audio) {
    const pos = Math.min(info.duration, activeSteps.insert_audio.insert_position_sec);
    const segments = [['-i', role('insert_audio')]];
    if (pos > 0) segments.unshift(['-i', current, '-t', String(pos)]);
    if (pos < info.duration) segments.push(['-i', current, '-ss', String(pos)]);
    await concatenate('Вставить аудио', segments.map(segment => [...segment, '-ar', '44100', '-ac', '2']));
  }
  if (activeSteps.vk_infrasonic) {
    const log = await ffmpeg(['-i', current, '-af', 'volumedetect', '-vn', '-f', 'null', '-'], 'Измерение пика');
    const db = log.match(/max_volume:\s*([-\d.]+)\s*dB/);
    const peak = db ? 10 ** (Number(db[1]) / 20) : 0.95;
    await graph('Инфразвук', AudioFilters.infrasonic(activeSteps.vk_infrasonic, { ...info, peak }));
  }

  postMessage({ type: 'progress', pct: 30, stage: 'effects' });
  let energies;
  const { maskBands, notchBands, rate, maxSamples, analyze } = DesktopSpectrum;
  const adaptive = activeSteps.spectral_jitter?.sj_adaptive &&
    activeSteps.spectral_jitter.spectral_jitter_manual_config?.mode !== 'manual';
  if (activeSteps.spectral_masking || adaptive) {
    const pcm = await decodePcm(current, ['-t', String(maxSamples / rate), '-ar', String(rate)]);
    if (pcm.byteLength < rate * 4) {
      const measurements = new Map();
      const requested = new Set([...(activeSteps.spectral_masking ? maskBands : []), ...(adaptive ? notchBands : [])]);
      for (const hz of requested) {
        const log = await ffmpeg(['-i', current, '-af', `bandpass=f=${hz}:width=${Math.max(2, Math.floor(hz / 4))}:csg=1,astats=metadata=0`,
            '-vn', '-f', 'null', '-'], 'Анализ спектра');
        const db = Number(log.match(/RMS level dB:\s*(-?[\d.]+)/)?.[1]);
        if (db > -80) measurements.set(hz, db);
      }
      energies = bands => bands.filter(hz => measurements.has(hz)).map(hz => ({ hz, db: measurements.get(hz) }));
    } else {
      energies = analyze(new Float32Array(pcm.buffer, pcm.byteOffset, pcm.byteLength / 4));
    }
  }
  const measureLoudnorm = async target => {
    const base = `loudnorm=I=${target}:TP=-1.5:LRA=11`;
    const log = await ffmpeg(['-i', current, '-af', base + ':print_format=json', '-vn', '-f', 'null', '-'], 'Измерение громкости');
    const match = log.match(/\{[^{}]*"input_i"[^{}]*\}/);
    if (!match) return base;
    const stats = JSON.parse(match[0]);
    const fields = { measured_I: 'input_i', measured_TP: 'input_tp', measured_LRA: 'input_lra',
      measured_thresh: 'input_thresh', offset: 'target_offset' };
    if (Number(stats.input_i) <= -69.9 || !Object.values(fields).every(key => Number.isFinite(Number(stats[key])))) return base;
    return base + Object.entries(fields).map(([out, key]) => `:${out}=${Number(stats[key]).toFixed(2)}`).join('') + ':linear=true';
  };
  const loudnorm = activeSteps.loudnorm && await measureLoudnorm(activeSteps.loudnorm.loudnorm_target);
  const context = { ...info, energies, loudnorm: () => loudnorm, capabilities: engine.capabilities || {},
    speed: activeSteps.speed?.speed_value || 1,
    write: (path, content) => fs.writeFile(path, content) };
  const chain = Object.entries(AudioFilters.methods).flatMap(([name, make]) =>
    activeSteps[name] ? make(activeSteps[name], context) : []);
  const makeMix = ultrasonic => {
    const sr = info.sr;
    const hz = Math.min(ultrasonic.ultrasonic_freq, 17000, sr / 2 - 500);
    const tone = `sine=frequency=${hz.toFixed(1)}:sample_rate=${sr}:duration=${info.duration.toFixed(4)},volume=${ultrasonic.ultrasonic_level},aformat=sample_fmts=s16[tone]`;
    return `${tone};[0:a][tone]amix=inputs=2:duration=first:dropout_transition=0:normalize=0,alimiter=limit=0.98:attack=5:release=50`;
  };
  let ultrasonic = activeSteps.ultrasonic_noise;
  const filters = [];
  for (const filter of chain) {
    if (typeof filter === 'string') {
      filters.push(filter);
      continue;
    }
    const prefix = filters.splice(0).join(',');
    const pre = ['-i', current];
    if (ultrasonic) {
      pre.push('-filter_complex', `${makeMix(ultrasonic)}${prefix ? ',' + prefix : ''}[out]`, '-map', '[out]');
      ultrasonic = null;
    } else {
      pre.push('-map', '0:a:0');
      if (prefix) pre.push('-af', prefix);
    }
    await ffmpeg([...pre, '-vn', '-c:a', 'pcm_f32le', 'dsp-input.wav'], 'Подготовка сигнала');
    const { sr, channels } = await probe('dsp-input.wav');
    await ffmpeg(['-i', 'dsp-input.wav', '-f', 'f32le', 'dsp-input.raw'], 'Подготовка PCM');
    const pcm = fs.readFile('dsp-input.raw');
    fs.unlink('dsp-input.wav');
    fs.unlink('dsp-input.raw');
    const resampled = filter.kind === 'soxr'
      ? await BrowserDsp.soxr(pcm, channels, filter.inputRate, filter.outputRate)
      : await BrowserDsp.stretch(pcm, channels, sr, filter.tempo);
    fs.writeFile('dsp-output.raw', resampled);
    const next = `dsp-${++stage}.wav`;
    await ffmpeg(['-f', 'f32le', '-ar', String(filter.outputRate ?? sr), '-ac', String(channels), '-i', 'dsp-output.raw',
      '-c:a', 'pcm_f32le', next], 'Сохранение обработанного сигнала');
    fs.unlink('dsp-output.raw');
    if (current !== paths.source) fs.unlink(current);
    current = next;
  }
  const args = ['-i', current];
  const sourceIndex = current === paths.source ? 0 : 1;
  if (sourceIndex) args.push('-i', paths.source);
  let coverIndex;
  if (paths.cover) {
    coverIndex = sourceIndex + 1;
    args.push('-i', paths.cover);
  } else if (settings.preserve_cover !== false && original.streams.some(stream => stream.disposition?.attached_pic)) {
    coverIndex = sourceIndex;
  }
  if (ultrasonic) {
    args.push('-filter_complex', `${makeMix(ultrasonic)}${filters.length ? ',' + filters.join(',') : ''}[out]`, '-map', '[out]');
  } else {
    args.push('-map', '0:a:0');
    if (filters.length) args.push('-af', filters.join(','));
  }
  if (coverIndex !== undefined) args.push('-map', `${coverIndex}:v:0`, '-c:v', 'mjpeg', '-q:v', '2', '-disposition:v', 'attached_pic');
  // OGG and Opus keep the tags on the audio stream, not on the file
  const named = tags => Object.keys(tags || {}).some(key => /^(?:title|artist|album)$/i.test(key));
  const streamTags = original.streams.find(stream => stream.codec_type === 'audio')?.tags;
  const fromStream = !named(original.format.tags) && named(streamTags);
  args.push('-map_metadata', settings.preserve_metadata === false ? '-1' : String(sourceIndex) + (fromStream ? ':s:a:0' : ''));
  const tags = Object.fromEntries(Object.entries((fromStream ? streamTags : original.format.tags) || {}).map(([key, value]) => [key.toLowerCase(), value]));
  for (const key of ['title', 'artist', 'album', 'year', 'genre', 'track', 'disc', 'comment']) {
    const name = key === 'year' ? 'date' : key;
    if (Object.hasOwn(metadata, key)) {
      const before = metadata['_append_' + key] ? (tags[name] || tags[key] || '') : '';
      args.push('-metadata', `${name}=${before}${metadata[key]}`);
    } else if (key === 'title' && settings.rename_files) {
      args.push('-metadata', `title=${AudioFilters.choose(['Track', 'Audio', 'Recording', 'Music'])} ${Math.floor(Math.random() * 999 + 1)}`);
    } else if (key === 'artist' && settings.preserve_metadata !== false && /;\S/.test(tags.artist) && !paths.source.endsWith('.mp3')) {
      // FFmpeg glues several artist comments of FLAC and OGG with a bare «;»
      args.push('-metadata', 'artist=' + tags.artist.replace(/;(?=\S)/g, ', '));
    }
  }
  if (activeSteps.fake_metadata) {
    const symbols = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
    const length = Math.floor(AudioFilters.between(100, 501));
    const comment = Array.from({ length }, () => AudioFilters.choose(symbols)).join('');
    args.push('-metadata', 'comment=' + comment);
  }
  if (activeSteps.dither_attack) args.push('-dither_method', activeSteps.dither_attack.dither_method);
  if (activeSteps.frame_shift && !activeSteps.broken_duration) args.push('-write_xing', '0');
  const quality = activeSteps.bitrate_jitter ? AudioFilters.choose(['192k', '224k', '256k', '320k']) : settings.quality;
  args.push('-c:a', 'libmp3lame', quality.endsWith('k') ? '-b:a' : '-q:a', quality, '-id3v2_version', '3', 'output.mp3');
  engine.setProgress(({ progress }) => {
    if (progress >= 0 && progress <= 1) postMessage({ type: 'progress', pct: 35 + progress * 60, stage: 'encode' });
  });
  await ffmpeg(args, 'Кодирование MP3');
  postMessage({ type: 'progress', pct: 97, stage: 'tags' });
  return Mp3Tags.apply(fs.readFile('output.mp3'), activeSteps);
}
