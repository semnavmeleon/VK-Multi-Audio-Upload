(async () => {
  const report = document.getElementById('report');
  const plans = await (await fetch('/plans')).json();
  const chunkSize = 256 * 1024;
  const source = sineWave(6);
  const extra = sineWave(1, 660);
  const image = document.createElement('canvas');
  image.width = image.height = 32;
  image.getContext('2d').fillRect(0, 0, 32, 32);
  const cover = new Uint8Array(await (await new Promise(resolve => image.toBlob(resolve))).arrayBuffer());
  const demo = new AudioContext();
  function base64(bytes) {
    let content = '';
    for (let offset = 0; offset < bytes.length; offset += 8192) {
      content += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
    }
    return btoa(content);
  }

  function sineWave(seconds, frequency = 440) {
    const rate = 44100;
    const header = new Uint8Array(44);
    const size = seconds * rate * 2;
    const wave = new Uint8Array(header.length + size);
    const view = new DataView(wave.buffer);
    wave.set([82, 73, 70, 70], 0);
    wave.set([87, 65, 86, 69, 102, 109, 116, 32], 8);
    wave.set([100, 97, 116, 97], 36);
    view.setUint32(4, size + 36, true);
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, 1, true);
    view.setUint32(24, rate, true);
    view.setUint32(28, rate * 2, true);
    view.setUint16(32, 2, true);
    view.setUint16(34, 16, true);
    view.setUint32(40, size, true);
    for (let i = rate / 2; i < seconds * rate; i++) {
      view.setInt16(44 + i * 2, 6000 * Math.sin(i * 2 * Math.PI * frequency / rate), true);
    }
    return wave;
  }

  function render(steps, files, metadata = {}, { mp3 = false, cancelAt = '', fixedRandom = false } = {}) {
    return new Promise((resolve, reject) => {
      const worker = new Worker('/audio-processing/' + (fixedRandom ? 'fixture-worker.js' : 'render-worker.js'));
      const timeout = setTimeout(() => finish(null, 'Timeout'), 60000);
      const finish = (result, error) => {
        clearTimeout(timeout);
        worker.terminate();
        if (error) reject(Error(error));
        else resolve(result);
      };
      const chunks = [];
      worker.onerror = event => finish(null, event.message);
      worker.onmessage = ({ data: message }) => {
        if (message.type === 'handshake_ok') {
          for (const [role, file] of Object.entries(files)) {
            const totalChunks = Math.ceil(file.length / chunkSize);
            for (let i = 0; i < totalChunks; i++) {
              const bytes = file.subarray(i * chunkSize, (i + 1) * chunkSize);
              const extension = role === 'cover' ? '.png' : role === 'source' && mp3 ? '.mp3' : '.wav';
              worker.postMessage({ type: 'file_chunk', role, extension,
                chunkIndex: i, totalChunks, data: base64(bytes) });
            }
          }
          worker.postMessage({ type: 'process', steps, metadata, settings: { quality: '320k', lossless_intermediate: true } });
        }
        if (cancelAt && message.type === 'progress' && message.stage === cancelAt) finish('cancelled');
        if (message.type === 'result_chunk') {
          chunks.push(Uint8Array.from(atob(message.data), ch => ch.charCodeAt(0)));
          if (message.chunkIndex < message.totalChunks - 1) worker.postMessage({ ...message, type: 'result_chunk_ack', data: null });
        }
        if (message.type === 'result_done') finish(new Blob(chunks, { type: 'audio/mpeg' }));
        if (message.type === 'error') finish(null, message.message);
      };
      worker.postMessage({ type: 'handshake', version: 1 });
    });
  }

  let succeeded = 0;
  let failed = 0;
  let encoded;
  for (const step of [...plans, { id: 'combination', params: {} }]) {
    try {
      const files = { source };
      if (['merge', 'overlay', 'insert_audio'].includes(step.id)) files[step.id] = extra;
      if (step.id === 'insert_audio') step.params.insert_position_sec = 2;
      if (step.id === 'fp_jitter') {
        step.params.fp_jitter_time_mode = 'tempo';
        step.params.fp_jitter_mod = true;
      }
      if (step.id === 'spectral_jitter') {
        step.params.spectral_jitter_manual_config = { mode: 'manual', frequencies: [1000], attenuations: [15], widths: [2] };
        step.params.sj_temporal = true;
      }
      if (step.id === 'combination') {
        files.source = encoded;
        files.cover = cover;
      }
      const steps = step.id === 'combination' ? plans.filter(plan => ['speed', 'pitch', 'embed_text'].includes(plan.id)) : [step];
      const combined = step.id === 'combination';
      const result = await render(steps, files, combined ? { title: 'Проверка', artist: 'Браузер' } : {}, { mp3: combined });
      if (result.size < 1000) throw new Error('Empty MP3');
      if (step.id === 'output_volume') encoded = new Uint8Array(await result.arrayBuffer());
      if (combined) {
        const tagText = new TextDecoder('ascii').decode((await result.arrayBuffer()).slice(0, 10000));
        if (!['TIT2', 'TPE1', 'APIC', 'USLT'].every(tag => tagText.includes(tag))) throw new Error('Missing tags or cover');
      }
      // Avoid asking Chrome to allocate the artificial duration stored in the special test file.
      if (step.id !== 'broken_duration') {
        const decoded = await demo.decodeAudioData(await result.arrayBuffer());
        if (!decoded.length) throw new Error('Empty decoded audio');
      }
      report.textContent += `PASS ${step.id} (${result.size} bytes)\n`;
      succeeded++;
    } catch (error) {
      report.textContent += `FAIL ${step.id}: ${error.message}\n`;
      failed++;
    }
  }
  for (const [label, test] of [
    ['missing extra file', async () => {
      try {
        await render(plans.filter(step => step.id === 'overlay'), { source });
      } catch (error) {
        if (error.message.includes('overlay')) return;
        throw error;
      }
      throw new Error('Expected missing-file error');
    }],
    ['cancel worker', async () => {
      if (await render([], { source }, {}, { cancelAt: 'effects' }) !== 'cancelled') throw new Error('Expected cancellation');
    }],
  ]) {
    try {
      await test();
      report.textContent += `PASS ${label}\n`;
      succeeded++;
    } catch (error) {
      report.textContent += `FAIL ${label}: ${error.message}\n`;
      failed++;
    }
  }
  report.textContent += `Done: ${succeeded} passed, ${failed} failed\n`;
  const references = await (await fetch('/reference-cases')).json();
  const randomMethods = new Set(['bitrate_jitter', 'broken_duration', 'fake_metadata', 'fp_jitter', 'reorder_tags']);
  function bypassDurationHeader(data) {
    const bytes = new Uint8Array(data);
    const id3 = bytes[0] === 73 && bytes[1] === 68 && bytes[2] === 51;
    const start = id3 ? 10 + bytes.subarray(6, 10).reduce((size, digit) => size * 128 + (digit & 127), 0) : 0;
    const tag = new TextDecoder('ascii').decode(bytes.subarray(0, start)).replaceAll('\0', '');
    if (!tag.includes('TLEN') || !tag.includes('3601000')) throw new Error('Missing declared TLEN');
    const bitrate = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320][bytes[start + 2] >> 4];
    const sr = [44100, 48000, 32000][bytes[start + 2] >> 2 & 3];
    const size = Math.floor(144000 * bitrate / sr) + (bytes[start + 2] >> 1 & 1);
    return data.slice(start + size);
  }
  for (const [id, params] of Object.entries(references)) {
    try {
      const needsExtra = ['merge', 'overlay', 'insert_audio'].includes(id);
      const actual = await render([{ id, params }], needsExtra ? { source, [id]: extra } : { source }, {}, { fixedRandom: true });
      const response = await fetch('/baseline?method=' + encodeURIComponent(id), {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ source: base64(source), extra: needsExtra ? base64(extra) : undefined }),
      });
      if (!response.ok) throw new Error(await response.text());
      const expectedBytes = await response.arrayBuffer();
      const actualBytes = await actual.arrayBuffer();
      const comparable = data => id === 'broken_duration' ? bypassDurationHeader(data) : data;
      const expected = await demo.decodeAudioData(comparable(expectedBytes));
      const decoded = await demo.decodeAudioData(comparable(actualBytes));
      let sum = 0;
      let delta = 0;
      for (let channel = 0; channel < Math.min(expected.numberOfChannels, decoded.numberOfChannels); channel++) {
        const left = expected.getChannelData(channel);
        const right = decoded.getChannelData(channel);
        for (let i = 0; i < Math.min(left.length, right.length); i++) {
          sum += left[i] ** 2;
          delta += (left[i] - right[i]) ** 2;
        }
      }
      const snr = delta ? (10 * Math.log10(sum / delta)).toFixed(2) : 'identical';
      const durationDelta = ((decoded.duration - expected.duration) * 1000).toFixed(3);
      const match = delta === 0 && decoded.length === expected.length && decoded.numberOfChannels === expected.numberOfChannels;
      const comment = randomMethods.has(id) ? ' [controlled random]' : '';
      report.textContent += `COMPARE ${id}: ${match ? 'PCM MATCH' : 'PCM DIFF'}, Δ ${durationDelta} ms, SNR ${snr}, channels ${decoded.numberOfChannels}/${expected.numberOfChannels}${comment}\n`;
    } catch (error) {
      report.textContent += `ERROR comparison ${id}: ${error.message}\n`;
    }
  }
  if (Object.keys(references).length) report.textContent += 'Desktop comparisons complete\n';
  demo.close();
})();
