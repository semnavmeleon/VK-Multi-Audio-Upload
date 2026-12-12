# Browser audio DSP

- `rubberband.js` and `rubberband.wasm` come from `rubberband-wasm@3.3.0`.
  [Upstream source and build scripts](https://github.com/Daninet/rubberband-wasm).
  [GPL license](LICENSE.rubberband).
- `soxr.wasm` and the glue in `soxr.js` come from `wasm-audio-resampler@2.0.0`.
  The glue's CommonJS exports are scoped to a browser worker.
  [Wrapper source and build scripts](https://github.com/geekuillaume/wasm-audio-resampler).
  [MIT wrapper license](LICENSE.soxr-wrapper).
  [SoX Resampler source](https://github.com/chirlu/soxr) and [LGPL license](COPYING.LGPL).
