# FFmpeg WebAssembly

This directory contains the FFmpeg and FFprobe 8.1.1 WebAssembly binaries
and their Emscripten loaders. Chrome loads them from the extension. The
build uses LAME 3.100, SoX Resampler 0.1.3, Rubber Band 4.0.0, and zlib.
The [build recipe and parity test](../../tools/ffmpeg-wasm/README.md) live alongside the extension.

The core is licensed under GPL-2.0-or-later. See [the license](COPYING.GPLv2)
and [FFmpeg's corresponding upstream release source](https://ffmpeg.org/releases/ffmpeg-8.1.1.tar.xz).
