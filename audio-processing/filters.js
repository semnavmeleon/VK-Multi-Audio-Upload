const AudioFilters = (() => {
  const clamp = (n, min, max) => Math.min(max, Math.max(min, n));
  const between = (min, max) => min + Math.random() * (max - min);
  const choose = list => list[Math.floor(Math.random() * list.length)];
  const equalizer = (hz, gain, q, label = '', unit = 'q') =>
    `equalizer${label ? '@' + label : ''}=f=${hz}:width_type=${unit}:width=${q}:g=${gain}`;
  const shift = (sr, ratio, compensate = false, soxr = false, builtInSoxr = false) => [
    ...(soxr && !builtInSoxr ? [{ kind: 'soxr', inputRate: Math.round(sr * ratio), outputRate: sr }] :
      [`asetrate=${Math.round(sr * ratio)}`, `aresample=${sr}${soxr ? ':resampler=soxr:precision=28' : ''}`]),
    ...(compensate ? [`atempo=${(1 / ratio).toFixed(6)}`] : []),
  ];
  const pool = DesktopSpectrum.notchBands;

  function concert(intensity) {
    const [out, delay, decay, gain, low, high, width] = {
      light: [0.92, 40, 0.12, 1.5, -1, -2, 0.15],
      medium: [0.88, 65, 0.22, 3, -2, -4, 0.3],
      heavy: [0.82, 100, 0.32, 6, -3, -6, 0.45],
    }[intensity];
    const b = width / 2;
    const a = 1 - b;
    return [`pan=stereo|c0=${a}*c0+${b}*c1|c1=${b}*c0+${a}*c1`,
      `aecho=0.8:${out}:${delay}:${decay}`,
      `acompressor=threshold=-20dB:ratio=3:attack=50:release=200:knee=6:makeup=${gain}`,
      `bass=g=${low}:f=100:width_type=q:width=0.7`, `treble=g=${high}:f=8000:width_type=q:width=0.7`,
      'alimiter=limit=0.98:attack=5:release=50'];
  }

  function automatedEqualizers(rows, duration, path, write, unit, step, modulation, formatBand) {
    const commands = [];
    for (const [index, [label, , gain]] of rows.entries()) {
      const { rate, phase, amplitude, limit = Infinity } = modulation(index);
      for (let t = 0; t <= duration + step; t += step) {
        const change = Math.min(limit, gain + amplitude * Math.sin(2 * Math.PI * rate * t + phase));
        commands.push(`${t.toFixed(2)} equalizer@${label} gain ${change.toFixed(2)};`);
      }
    }
    write(path, commands.join('\n'));
    return [`asendcmd=f=${path}`, ...rows.map(formatBand)];
  }

  function spectralJitter(p, context) {
    const { sr, duration, energies, write } = context;
    const manual = p.spectral_jitter_manual_config;
    const max = sr * 0.45;
    const rows = [];
    if (manual?.mode === 'manual') {
      manual.frequencies.forEach((hz, i) => {
        if (hz < max) rows.push([`sj${i}`, hz, -manual.attenuations[i], manual.widths[i]]);
      });
    } else {
      const count = p.spectral_jitter_count;
      const adaptive = p.sj_adaptive && DesktopSpectrum.adaptiveNotches(energies(pool), count);
      let frequencies = adaptive || [];
      const shuffled = pool.map(hz => [Math.random(), hz]).sort((a, b) => a[0] - b[0]).map(([, hz]) => hz);
      for (const gap of [0.5, 0.25, 0]) {
        if (!adaptive && frequencies.length < count) frequencies = [];
        for (const hz of shuffled) {
          if (frequencies.length >= count) break;
          if (!frequencies.includes(hz) && frequencies.every(value => Math.abs(Math.log2(value / hz)) >= gap)) frequencies.push(hz);
        }
      }
      while (frequencies.length < count) frequencies.push(Math.round(choose(pool) * between(0.97, 1.03)));
      frequencies.forEach((hz, i) => rows.push([`sj${i}`, hz, -between(p.spectral_jitter_attenuation / 2,
        p.spectral_jitter_attenuation), clamp(2 + 0.4 * Math.log2(hz / 1000), 0.8, 6) + between(-0.2, 0.2)]));
    }
    const filters = p.sj_temporal && rows.length
      ? automatedEqualizers(rows, duration, 'spectral-commands.txt', write, 'q', 0.4,
        index => ({ rate: 0.15, phase: index * 2 * Math.PI / rows.length, amplitude: -1.5, limit: -0.3 }),
        ([label, hz, gain, q]) => equalizer(hz, gain.toFixed(1), q.toFixed(2), label))
      : rows.map(([, hz, gain, q]) => equalizer(hz, gain, q));
    if (p.sj_boost) filters.push(...rows.map(([, hz]) => equalizer(Math.min(hz * 1.5, max), 0.5, 2)));
    return filters;
  }

  function timeAndBandJitter(p, { sr, duration, write, capabilities }) {
    const mode = p.fp_jitter_time_mode === 'random' ? choose(['detune', 'tempo']) : p.fp_jitter_time_mode;
    const limit = mode === 'detune' ? p.fp_jitter_detune_pct : p.fp_jitter_tempo_pct;
    const ratio = 1 + choose([-1, 1]) * between(0.4, 1) * limit / 100;
    const tempo = ratio.toFixed(5);
    const filters = mode === 'detune' ? shift(sr, ratio, false, true, capabilities.soxr) :
      [capabilities.rubberband ? `rubberband=tempo=${tempo}` : { kind: 'rubberband', tempo: Number(tempo) }];
    const spacing = Math.log2(Math.min(16000, sr * 0.45) / 80) / (p.fp_jitter_bands - 1);
    const rows = Array.from({ length: p.fp_jitter_bands }, (_, i) =>
      [`fpj${i}`, 80 * 2 ** (i * spacing), between(-p.fp_jitter_depth, p.fp_jitter_depth), spacing * 1.4]);
    const formatBand = ([label, hz, gain, width]) =>
      equalizer(hz.toFixed(2), gain.toFixed(2), width.toFixed(4), label, 'o');
    return filters.concat(p.fp_jitter_mod
      ? automatedEqualizers(rows, duration, 'tempo-commands.txt', write, 'o', duration > 300 ? 1 : 0.5,
        () => ({ rate: between(p.fp_jitter_mod_rate * 0.6, p.fp_jitter_mod_rate * 1.7),
          phase: between(0, 2 * Math.PI), amplitude: p.fp_jitter_depth * 0.8 }), formatBand)
      : rows.map(formatBand));
  }

  // Order follows the desktop filter chain after the input montage.
  const methods = {
    spectral_masking: (p, c) => DesktopSpectrum.masking(c.energies(DesktopSpectrum.maskBands), p.spectral_mask_peaks, p.spectral_mask_sensitivity)
      .map(hz => equalizer(hz, -p.spectral_mask_attenuation, 2)),
    concert_emulation: p => concert(p.concert_intensity),
    midside_processing: p => `stereotools=mlev=${(10 ** (p.midside_mid_gain / 20)).toFixed(4)}:slev=${(10 ** (p.midside_side_gain / 20)).toFixed(4)}`,
    psychoacoustic_noise: p => {
      const hash = (a, b) => `(mod(abs(sin(n*${a}+ch*${b}))*43758.5453\\,1)-0.5)`;
      return `aeval=val(ch)+${p.psychoacoustic_intensity * 0.66}*${hash(12.9898, 78.233)}+${p.psychoacoustic_intensity * 0.34}*${hash(39.3468, 11.135)}:c=same`;
    },
    saturation: p => ['acompressor=threshold=-12dB:ratio=4:attack=1:release=50:makeup=2',
      `acrusher=level_in=${p.saturation_drive}:level_out=1:bits=14:mode=log:mix=${p.saturation_mix}`],
    temporal_jitter: p => `aphaser=type=t:delay=${clamp(p.jitter_intensity * 2000, 0.1, 5)}:decay=${Math.min(0.3, p.jitter_intensity * 50)}:speed=${clamp(p.jitter_frequency, 0.1, 2)}:out_gain=0.9`,
    spectral_jitter: spectralJitter,
    loudnorm: (p, c) => c.loudnorm(p.loudnorm_target),
    resample_drift: (p, c) => shift(c.sr, 1 + p.resample_drift_amount / 100, false, true, c.capabilities.soxr),
    drift_variable: () => 'vibrato=f=0.1:d=0.002',
    micro_pitch: (p, c) => shift(c.sr, 2 ** (p.micro_pitch_cents * (p.micro_pitch_random_sign ? choose([-1, 1]) : 1) / 1200), true, true, c.capabilities.soxr),
    dc_shift: p => `dcshift=${p.dc_shift_value}`,
    phase_invert: p => `pan=stereo|c0=c0|c1=${-p.phase_invert_strength}*c1`,
    phase_scramble: p => `aphaser=type=t:delay=0.1:decay=0:speed=${p.phase_scramble_speed}`,
    haas_delay: p => `adelay=0|${Math.round(p.haas_delay_ms)}`,
    pitch: (p, c) => shift(c.sr, 2 ** (p.pitch_value / 12), true),
    speed: p => `atempo=${p.speed_value}`,
    eq: p => ({
      1: [equalizer(1000, -4, 2, '', 'o'), equalizer(2000, -2, 2, '', 'o')],
      2: equalizer(8000, 3, 2, '', 'o'),
    })[p.eq_type] ?? equalizer(1000, -p.eq_value, 2, '', 'o'),
    fade_out: (p, c) => `afade=t=out:st=${Math.max(0, c.duration / c.speed - p.fade_duration)}:d=${p.fade_duration}`,
    output_volume: p => `volume=${p.output_volume}`,
    silence: p => `apad=pad_dur=${p.silence_duration}`,
    fp_jitter: timeAndBandJitter,
  };

  function infrasonic(p, { sr, duration, peak }) {
    const { vk_infrasonic_mode: mode, vk_infrasonic_freq: hz, vk_infrasonic_mod_freq: modHz,
      vk_infrasonic_mod_depth: depth, vk_infrasonic_phase_shift: phase, vk_infrasonic_waveform: waveform } = p;
    let amplitude = p.vk_infrasonic_amplitude;
    if (p.vk_infrasonic_adaptive_amplitude && peak > 0) amplitude = Math.min(amplitude, Math.max(0.02, (0.98 - peak) * 0.9));
    const volume = peak > 0 ? clamp((0.98 - amplitude) / peak, 0.3, 1) : 0.95;
    const wave = argument => waveform === 'triangle' ? `2/PI*asin(sin(${argument}))` :
      waveform === 'square' ? `if(gte(sin(${argument}),0),1,-1)` : `sin(${argument})`;
    const fade = Math.min(1, duration * 0.02);
    const channel = offset => {
      const modulation = `${depth}*sin(2*PI*${modHz}*t)`;
      const harmonic = (factor, gain, extra = '') => `${gain}*${wave(`2*PI*${hz * factor}*t+${(phase + offset).toFixed(4)}${extra}`)}`;
      const main = harmonic(1, amplitude, mode === 'phase' ? '+' + modulation : '');
      const parts = [mode === 'modulated' || mode === 'maximum' ? `(1-${depth}+${modulation})*${main}` : main];
      if (mode === 'harmonic' || mode === 'maximum') {
        p.vk_infrasonic_harmonics.forEach((gain, i) => { if (gain) parts.push(harmonic(i + 2, gain * amplitude)); });
      }
      return `min(t/${fade},1)*min((${duration}-t)/${fade},1)*(${parts.join('+')})`;
    };
    return `[0:a]volume=${volume}[main];aevalsrc='${channel(0)}|${channel(0.5236)}':c=stereo:s=${sr}:d=${duration}[infra];[main][infra]amix=inputs=2:duration=first:dropout_transition=0:normalize=0,alimiter=limit=0.98:attack=5:release=50[out]`;
  }

  return { methods, infrasonic, choose, between };
})();
