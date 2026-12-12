/* global createFfmpegCli, createFfprobeCli, vmuFfmpegBuild */
importScripts('../vendor/ffmpeg/build-info.js', '../vendor/ffmpeg/ffmpeg-cli_g.js', '../vendor/ffmpeg/ffprobe-cli_g.js');

async function createFFmpegCore() {
  if (!self.crossOriginIsolated) throw new Error('В текущем контексте Chrome недоступны потоки WebAssembly');
  const assetUrl = new URL('../vendor/ffmpeg/', self.location.href);
  const compile = name => WebAssembly.compileStreaming(fetch(new URL(name + '-cli_g.wasm', assetUrl)));
  const [ffmpeg, ffprobe] = await Promise.all([compile('ffmpeg'), compile('ffprobe')]);
  const files = new Map();
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  let log = () => {};
  let progress = () => {};
  const entries = new Set(['.', '..', 'dev', 'home', 'proc', 'tmp']);
  const FS = {
    writeFile(name, bytes) { files.set(name, typeof bytes === 'string' ? encoder.encode(bytes) : bytes); },
    readFile(name, options) {
      if (!files.has(name)) throw new Error('Виртуальный файл не найден: ' + name);
      const bytes = files.get(name);
      return options?.encoding === 'utf8' ? decoder.decode(bytes) : bytes;
    },
    unlink(name) { files.delete(name); },
    analyzePath(name) { return { exists: files.has(name) }; },
  };
  async function run(factory, wasm, name, args) {
    let done;
    const finished = new Promise(resolve => { done = resolve; });
    let duration = 0;
    let outTime = 0;
    const print = (type, message) => {
      const time = message.match(/^out_time_us=(\d+)$/);
      const total = message.match(/Duration:\s*(\d+):(\d+):([\d.]+)/);
      if (total && !duration) duration = (Number(total[1]) * 60 + Number(total[2])) * 60 + Number(total[3]);
      if (time) outTime = Number(time[1]) / 1e6;
      if (duration && (time || message === 'progress=end')) {
        progress({ progress: message === 'progress=end' ? 1 : Math.min(1, outTime / duration), time: outTime });
      }
      log({ type, message });
    };
    const module = await factory({
      mainScriptUrlOrBlob: new URL(name + '-cli_g.js', assetUrl).href,
      noInitialRun: true,
      print: message => print('stdout', message),
      printErr: message => print('stderr', message),
      onExit: done,
      instantiateWasm(imports, receive) {
        const instance = new WebAssembly.Instance(wasm, imports);
        receive(instance, wasm);
        return instance.exports;
      },
    });
    for (const [name, content] of files) module.FS.writeFile(name, content, { canOwn: true });
    module.callMain(args);
    const status = await finished;
    for (const name of module.FS.readdir('/')) {
      if (entries.has(name) || files.has(name)) continue;
      files.set(name, module.FS.readFile(name));
    }
    return status;
  }
  return {
    FS,
    capabilities: vmuFfmpegBuild,
    setLogger(callback) { log = callback; },
    setProgress(callback) { progress = callback; },
    reset() {},
    exec(...args) { return run(createFfmpegCli, ffmpeg, 'ffmpeg',
      ['-nostdin', '-y', '-filter_threads', '1', '-filter_complex_threads', '1', '-progress', 'pipe:1', ...args]); },
    ffprobe(...args) { return run(createFfprobeCli, ffprobe, 'ffprobe', args); },
  };
}
