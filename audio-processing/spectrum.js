// Match the desktop FFT analysis and its Hann window without NumPy.
const DesktopSpectrum = (() => {
  const maskBands = [40, 50, 63, 80, 100, 125, 160, 200, 250, 315, 400, 500, 630, 800,
    1000, 1250, 1600, 2000, 2500, 3150, 4000, 5000, 6300, 8000, 10000, 12500, 16000];
  const notchBands = [60, 80, 100, 120, 160, 200, 250, 315, 400, 500, 630, 800, 1000, 1250,
    1600, 2000, 2500, 3150, 4000, 5000, 6300, 7000, 8000, 9000, 10000, 11000,
    12500, 14000, 16000, 18000, 19000, 20000];
  const rate = 44100;
  const maxSamples = 1 << 20;
  const mean = values => values.reduce((sum, value) => sum + value, 0) / values.length;

  function analyze(samples) {
    const length = Math.min(maxSamples, samples.length);
    const bins = 2 ** Math.ceil(Math.log2(length));
    const real = new Float64Array(bins);
    const imag = new Float64Array(bins);
    for (let i = 0, reversed = 0; i < bins; i++) {
      if (i < length) real[reversed] = samples[i] * (0.5 - 0.5 * Math.cos(2 * Math.PI * i / (length - 1)));
      let bit = bins >>> 1;
      while (bit && (reversed & bit)) {
        reversed ^= bit;
        bit >>>= 1;
      }
      reversed ^= bit;
    }
    for (let size = 2; size <= bins; size *= 2) {
      const half = size / 2;
      const stride = -2 * Math.PI / size;
      for (let k = 0; k < half; k++) {
        const c = Math.cos(k * stride);
        const s = Math.sin(k * stride);
        for (let a = k; a < bins; a += size) {
          const b = a + half;
          const x = real[b] * c - imag[b] * s;
          const y = real[b] * s + imag[b] * c;
          real[b] = real[a] - x;
          imag[b] = imag[a] - y;
          real[a] += x;
          imag[a] += y;
        }
      }
    }
    const power = new Float64Array(bins / 2 + 2);
    for (let i = 0; i <= bins / 2; i++) power[i + 1] = power[i] + real[i] ** 2 + imag[i] ** 2;
    return bands => bands.flatMap(hz => {
      const low = Math.ceil(hz / 1.4 * bins / rate);
      const high = Math.min(Math.floor(hz * 1.4 * bins / rate), bins / 2);
      if (high < low) return [];
      const db = 10 * Math.log10((power[high + 1] - power[low]) / (high - low + 1));
      return db > -80 ? [{ hz, db }] : [];
    });
  }

  function masking(energies, count, sensitivity) {
    const average = mean(energies.map(band => band.db));
    const deviation = Math.sqrt(mean(energies.map(band => (band.db - average) ** 2)));
    return energies.filter(band => band.db > average + sensitivity * deviation)
      .sort((a, b) => b.db - a.db).slice(0, count).map(band => band.hz);
  }

  function adaptiveNotches(energies, count) {
    if (energies.length >= 3) {
      const x = mean(energies.map(band => Math.log2(band.hz)));
      const y = mean(energies.map(band => band.db));
      const xx = energies.reduce((sum, band) => sum + (Math.log2(band.hz) - x) ** 2, 0);
      const xy = energies.reduce((sum, band) => sum + (Math.log2(band.hz) - x) * (band.db - y), 0);
      energies = energies.map(band => ({ hz: band.hz, db: band.db - y - (xx ? xy / xx : 0) * (Math.log2(band.hz) - x) }));
    }
    const sorted = energies.sort((a, b) => b.db - a.db);
    const picked = [];
    for (const gap of [0.5, 0.25, 0]) {
      for (const { hz } of sorted) {
        if (!picked.includes(hz) && picked.every(other => Math.abs(Math.log2(hz / other)) >= gap)) picked.push(hz);
        if (picked.length >= count) return picked;
      }
    }
    return picked;
  }

  return { analyze, maskBands, notchBands, masking, adaptiveNotches, maxSamples, rate };
})();
