# Rebuilding the browser FFmpeg core

The extension uses FFmpeg and FFprobe 8.1.1 from the same upstream release.
Its WebAssembly library prefix uses LAME 3.100, SoX Resampler 0.1.3 and
Rubber Band 1.8.2. The CLI build uses Emscripten 4.0.23 with pthreads.

1. Build those three libraries as static Emscripten libraries with `-pthread`.
   Install their headers and archives into one prefix. Disable the LAME
   frontend and native assembly. Configure LAME with
   `CFLAGS="-O2 -msse -msse2 -msimd128" CPPFLAGS="-D_M_X64=100 -DNDEBUG"` so
   it takes the same SSE quantizer path (`init_xrpow_core_sse`) as the x86-64
   desktop build; without it one MP3 frame in a file can differ by a few bits.
   Use Rubber Band 1.8.2, not a newer release: the desktop FFmpeg build
   produces its output sample for sample. Rubber Band 2.0 changed the
   real-time timing (output shifts by a tempo-dependent number of samples,
   10 samples at tempo 1.023), and 1.9.x differs slightly as well. 1.8.2 has
   no meson build: compile every `src/*.cpp` and `src/*/*.cpp` except `jni`
   and `getopt`, plus `kissfft/kiss_fft.c`, `kissfft/kiss_fftr.c` and
   `speex/resample.c`, with `em++`/`emcc -O2 -pthread` and
   `-DUSE_KISSFFT -DUSE_SPEEX -DNO_THREADING -DNO_THREAD_CHECKS -DNO_TIMING -DNDEBUG`
   (include `.`, `rubberband`, `src`, `src/kissfft`), and archive the objects
   as `librubberband.a`. Copy `rubberband/*.h` to `include/rubberband` and
   keep a `rubberband.pc` in the prefix's `lib/pkgconfig`.
   Before configuring SoX Resampler, apply the
   [upstream WebAssembly callback patch](https://github.com/geekuillaume/wasm-audio-resampler/blob/master/deps/soxr_emscripten.patch),
   then run `python tools/ffmpeg-wasm/fix-soxr-callbacks.py /src/soxr-0.1.3-Source`
   to type the callbacks for the double-precision path. Disable OpenMP and
   the x86 SIMD paths.
2. With the Emscripten commands and GNU Make on the path, run this script
   against a clean copy of the FFmpeg 8.1.1 release sources. Use `VMU_HOST_CC`
   to set a host C11 compiler where `gcc` is unavailable. The script patches
   two sources first: `af_vibrato.c` clears its delay line (it read leftover
   heap memory, which could abort the MP3 encoder), and `av_cpu_max_align()`
   returns 32 under Emscripten as on desktop x86 (with 8, the CLI could hand
   LAME an unpadded tail frame and fail with "inadequate AVFrame plane
   padding"). Neither patch changes any output sample.

   ```sh
   bash tools/ffmpeg-wasm/build-core.sh /src/ffmpeg-8.1.1 /src/wasm-prefix vendor/ffmpeg
   ```

3. Run `node tools/test_browser_audio.cjs --desktop-reference` and open the
   printed localhost URL in Chrome. The old Python renderer is the reference
   for this developer test. Both renderers receive the same synthetic PCM and
   the same controls. The comparison fixes randomness in the test fixture,
   measures both channels, and reports duration and PCM differences.
   Desktop FFmpeg picks x86 SIMD code at run time, and some filters (`atempo`,
   `asetrate` + resampling) give different samples than its scalar code.
   WebAssembly is scalar, so start the server with `VMU_REFERENCE_SCALAR=1`
   to run the reference with `-cpuflags 0` and compare like with like.

The browser runs the generated CLI modules from extension assets. Its
offscreen document has cross-origin isolation for WebAssembly threads.
