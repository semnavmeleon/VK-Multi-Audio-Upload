/* global createSoxr, rubberband */
const BrowserDsp = (() => {
  async function soxr(pcm, channels, inputRate, outputRate) {
    const url = new URL('../vendor/dsp/soxr.wasm', location.href);
    const binary = await (await fetch(url)).arrayBuffer();
    const api = await createSoxr({ wasmBinary: binary, locateFile: () => url.href });
    const inputLength = pcm.length / (4 * channels);
    const outputLength = Math.ceil(inputLength * outputRate / inputRate) + 32;
    const io = api._malloc(api._sizeof_soxr_io_spec_t());
    const quality = api._malloc(api._sizeof_soxr_quality_spec_t());
    const status = api._malloc(12);
    const input = api._malloc(pcm.length);
    const output = api._malloc(outputLength * channels * 4);
    let handle;
    try {
      api._soxr_io_spec(io, 0, 0);
      api._soxr_quality_spec(quality, 6, 0);
      handle = api._soxr_create(inputRate, outputRate, channels, status, io, quality, 0);
      if (!handle || api.getValue(status, 'i32')) throw new Error('Не удалось запустить SoX Resampler');
      api.HEAPU8.set(pcm, input);
      if (api._soxr_process(handle, input, inputLength, status + 4, output, outputLength, status + 8)) {
        throw new Error('SoX Resampler не смог обработать входной сигнал');
      }
      if (api.getValue(status + 4, 'i32') !== inputLength) throw new Error('SoX Resampler обработал неполный входной сигнал');
      const written = api.getValue(status + 8, 'i32');
      const offset = output + written * channels * 4;
      if (api._soxr_process(handle, 0, 0, 0, offset, outputLength - written, status + 8)) {
        throw new Error('SoX Resampler не смог завершить обработку');
      }
      return api.HEAPU8.slice(output, offset + api.getValue(status + 8, 'i32') * channels * 4);
    } finally {
      if (handle) api._soxr_delete(handle);
      [io, quality, status, input, output].forEach(pointer => api._free(pointer));
    }
  }

  async function stretch(pcm, channels, sampleRate, tempo) {
    const url = new URL('../vendor/dsp/rubberband.wasm', location.href);
    const wasm = await WebAssembly.compileStreaming(fetch(url));
    const api = await rubberband.RubberBandInterface.initialize(wasm);
    const handle = api.rubberband_new(sampleRate, channels, 1, 1 / tempo, 1);
    if (!handle) throw new Error('Не удалось запустить Rubber Band');
    const input = new Float32Array(pcm.buffer, pcm.byteOffset, pcm.byteLength / 4);
    const frames = input.length / channels;
    const blockSize = api.rubberband_get_samples_required(handle);
    const pointers = api.malloc(channels * 4);
    const buffers = [];
    const chunks = [];
    let total = 0;
    try {
      if (!blockSize) throw new Error('Неверный размер блока Rubber Band');
      for (let channel = 0; channel < channels; channel++) {
        const pointer = api.malloc(blockSize * 4);
        buffers.push(pointer);
        api.memWritePtr(pointers + channel * 4, pointer);
      }
      const row = new Float32Array(blockSize);
      for (let start = 0; start < frames; start += blockSize) {
        const count = Math.min(blockSize, frames - start);
        for (let channel = 0; channel < channels; channel++) {
          for (let i = 0; i < count; i++) row[i] = input[(start + i) * channels + channel];
          api.memWrite(buffers[channel], row.subarray(0, count));
        }
        api.rubberband_process(handle, pointers, count, start + count === frames ? 1 : 0);
        let available;
        while ((available = api.rubberband_available(handle)) > 0) {
          const n = api.rubberband_retrieve(handle, pointers, Math.min(blockSize, available));
          if (!n) break;
          const output = new Float32Array(n * channels);
          for (let channel = 0; channel < channels; channel++) {
            const samples = api.memReadF32(buffers[channel], n);
            for (let i = 0; i < n; i++) output[i * channels + channel] = samples[i];
          }
          chunks.push(output);
          total += output.length;
        }
      }
      const output = new Float32Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        output.set(chunk, offset);
        offset += chunk.length;
      }
      if (!output.length) throw new Error('Rubber Band вернул пустой сигнал');
      return new Uint8Array(output.buffer);
    } finally {
      buffers.forEach(pointer => api.free(pointer));
      api.free(pointers);
      api.rubberband_delete(handle);
    }
  }

  return { soxr, stretch };
})();
