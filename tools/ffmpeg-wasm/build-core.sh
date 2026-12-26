#!/usr/bin/env bash
set -euo pipefail

if (($# != 3)); then
  echo "Usage: bash build-core.sh FFMPEG_8_1_1_SOURCE WASM_LIBRARY_PREFIX OUTPUT_DIRECTORY" >&2
  exit 2
fi

source_dir=$1
prefix=$2
output=$3
jobs=${VMU_BUILD_JOBS:-6}
mkdir -p "$output"
cd "$source_dir"

if [[ $(cat RELEASE) != 8.1.1 ]]; then
  echo "Expected the FFmpeg 8.1.1 release sources" >&2
  exit 2
fi

# af_vibrato allocates its delay line without clearing it, so the first 5 ms
# read leftover heap bytes. Desktop builds usually get zero pages; WebAssembly
# recycles memory, which can feed NaN to the encoder. Start from silence.
sed -i 's/s->buf\[c\] = av_malloc_array(s->buf_size, sizeof(\*s->buf\[c\]));/s->buf[c] = av_calloc(s->buf_size, sizeof(*s->buf[c]));/' libavfilter/af_vibrato.c

# Without asm FFmpeg reports an 8-byte max alignment. The ffmpeg CLI sync queue
# then passes a sample-offset tail frame straight to libmp3lame, which rejects
# it ("inadequate AVFrame plane padding") for some output lengths. Desktop x86
# reports 32/64 and copies such frames; use the same 32 here. Only buffer
# padding changes, never the samples.
grep -q '__EMSCRIPTEN__' libavutil/cpu.c || sed -i '/^size_t av_cpu_max_align(void)$/,/^}$/ s/^    return 8;$/#ifdef __EMSCRIPTEN__\n    return 32;\n#endif\n    return 8;/' libavutil/cpu.c

# These are the formats accepted by the audio UI, plus image formats for APIC.
decoders="aac,aac_fixed,ac3,eac3,alac,ape,flac,mp3,mp3float,opus,vorbis,wmav1,wmav2,wmapro,wmalossless,wavpack,pcm_s8,pcm_u8,pcm_s16le,pcm_s16be,pcm_s24le,pcm_s24be,pcm_s32le,pcm_s32be,pcm_f32le,pcm_f32be,pcm_f64le,pcm_f64be,pcm_alaw,pcm_mulaw,adpcm_ima_wav,mjpeg,png,bmp,gif,webp"
demuxers="aac,ac3,aiff,ape,asf,concat,eac3,flac,matroska,mov,mp3,ogg,wav,wv,pcm_f32le,image2,mjpeg,image_png_pipe,image_jpeg_pipe,image_bmp_pipe,gif,image_webp_pipe"
filters="adelay,aeval,aevalsrc,afade,aformat,alimiter,amix,acompressor,acrusher,aecho,apad,aphaser,aresample,asetrate,asetpts,asendcmd,atempo,astats,atrim,bandpass,bass,dcshift,equalizer,format,loudnorm,pan,silencedetect,sine,stereotools,treble,vibrato,volumedetect,volume,anull,null,scale"
extra_libraries=()
if [[ -f "$prefix/lib/libsoxr.a" ]]; then extra_libraries+=(--enable-libsoxr); fi
if [[ -f "$prefix/lib/librubberband.a" ]]; then
  extra_libraries+=(--enable-librubberband --enable-filter=rubberband "--extra-libs=-lc++ -lc++abi")
fi

export PKG_CONFIG_PATH="$prefix/lib/pkgconfig"
configure_args=(
  --target-os=none --arch=wasm32 --enable-cross-compile --disable-asm --disable-inline-asm
  --disable-autodetect --disable-network --disable-doc --disable-debug --disable-stripping
  --disable-avdevice --disable-ffplay --disable-shared --enable-static --enable-gpl
  --cc=emcc --cxx=em++ --ld=emcc --ar=emar --ranlib=emranlib --nm="${VMU_LLVM_NM:-llvm-nm}"
  --host-cc="${VMU_HOST_CC:-gcc}"
  --pkg-config="${VMU_PKG_CONFIG:-pkg-config}" --pkg-config-flags=--static
  --extra-cflags="-O2 -pthread -I$prefix/include --use-port=zlib" --extra-ldflags="-pthread -L$prefix/lib --use-port=zlib"
  --progs-suffix=-cli --disable-everything
  --enable-ffmpeg --enable-ffprobe --enable-pthreads --enable-zlib --enable-protocol=file,pipe
  --enable-libmp3lame --enable-encoder=libmp3lame,pcm_s16le,pcm_f32le,mjpeg
  --enable-decoder="$decoders" --enable-demuxer="$demuxers" --enable-muxer=mp3,wav,pcm_f32le,null
  --enable-parser=aac,ac3,mpegaudio,flac,opus,vorbis,mjpeg,png --enable-filter="$filters"
  "${extra_libraries[@]}"
)
./configure "${configure_args[@]}"

link_flags="-sMODULARIZE=1 -sENVIRONMENT=web,worker -sINVOKE_RUN=0 -sEXIT_RUNTIME=1"
link_flags+=" -sPROXY_TO_PTHREAD=1 -sALLOW_MEMORY_GROWTH=1 -sINITIAL_MEMORY=67108864"
link_flags+=" -sSTACK_SIZE=5242880 -sEXPORTED_RUNTIME_METHODS=FS,callMain,PThread -sFORCE_FILESYSTEM=1"
make_args=( EXESUF=.js
  "LDFLAGS-ffmpeg=$link_flags -sEXPORT_NAME=createFfmpegCli"
  "LDFLAGS-ffprobe=$link_flags -sEXPORT_NAME=createFfprobeCli"
  ffmpeg-cli_g.js ffprobe-cli_g.js
)
make -j"$jobs" "${make_args[@]}"

cp ffmpeg-cli_g.js ffmpeg-cli_g.wasm ffprobe-cli_g.js ffprobe-cli_g.wasm "$output/"
soxr=false
rubberband=false
if grep -qx 'CONFIG_LIBSOXR=yes' ffbuild/config.mak; then soxr=true; fi
if grep -qx 'CONFIG_RUBBERBAND_FILTER=yes' ffbuild/config.mak; then rubberband=true; fi
printf 'const vmuFfmpegBuild = { version: "8.1.1", soxr: %s, rubberband: %s };\n' "$soxr" "$rubberband" > "$output/build-info.js"
