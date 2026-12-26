// Open the printed test URL in Chrome. The server serves local assets only.
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFile } = require('node:child_process');
const root = path.resolve(__dirname, '..');
const source = fs.readFileSync(path.join(root, 'content.js'), 'utf8');
const registry = new Function(source.slice(source.indexOf('  const procNumber'), source.indexOf('  const UPLOAD_LOG_KEY')) +
  'return { operations: PROC_OPS, value: procFieldValue };')();
const plans = registry.operations.map(operation => ({
  id: operation.id,
  params: Object.fromEntries(operation.fields.map(field => [
    field.id, registry.value(field, field.type === 'text' ? 'Проверка текста' : undefined),
  ])),
}));
const compareDesktop = process.argv.includes('--desktop-reference');
const overrides = {
  cut_fragment: { cut_position_percent: 50, cut_duration: 0.8 },
  trim_silence: { trim_duration: 1, trim_silence_threshold: -55 },
  speed: { speed_value: 1.15 },
  pitch: { pitch_value: 1.5 },
  eq: { eq_type: 0, eq_value: -7 },
  output_volume: { output_volume: 0.65 },
  fade_out: { fade_duration: 0.8 },
  silence: { silence_duration: 1 },
  spectral_masking: plans.find(step => step.id === 'spectral_masking').params,
  resample_drift: { resample_drift_amount: 0.8 },
  micro_pitch: { micro_pitch_cents: 8, micro_pitch_random_sign: false },
  insert_audio: { insert_position_sec: 2 },
  spectral_jitter: { spectral_jitter_manual_config: {
    mode: 'manual', frequencies: [1000], attenuations: [15], widths: [2],
  }, sj_temporal: true },
  fp_jitter: { fp_jitter_time_mode: 'tempo', fp_jitter_mod: true },
  broken_duration: { broken_type: 4, broken_custom_sec: 3601, broken_multi_tlen: true },
};
const referenceCases = Object.fromEntries(plans.map(step => [step.id, { ...step.params, ...overrides[step.id] }]));

function baseline(name, request, response) {
  const chunks = [];
  let length = 0;
  request.on('data', chunk => {
    length += chunk.length;
    if (length > 2097152) request.destroy();
    else chunks.push(chunk);
  });
  request.on('end', () => {
    if (!Object.hasOwn(referenceCases, name) || request.headers['content-type'] !== 'application/json') {
      response.writeHead(400).end();
      return;
    }
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'vmu-reference-'));
    const inFile = path.join(directory, 'source.wav');
    const extraFile = path.join(directory, 'extra.wav');
    const outFile = path.join(directory, 'output.mp3');
    const params = JSON.stringify(referenceCases[name]);
    try {
      const requestFiles = JSON.parse(Buffer.concat(chunks));
      fs.writeFileSync(inFile, Buffer.from(requestFiles.source, 'base64'));
      if (requestFiles.extra) fs.writeFileSync(extraFile, Buffer.from(requestFiles.extra, 'base64'));
    } catch (error) {
      for (const file of [inFile, extraFile]) if (fs.existsSync(file)) fs.unlinkSync(file);
      fs.rmdirSync(directory);
      response.writeHead(400).end(error.message);
      return;
    }
    execFile('python', ['-X', 'utf8', path.join(__dirname, 'ffmpeg-wasm', 'desktop-reference.py'),
      inFile, outFile, name, params, extraFile], {
      timeout: 30000, env: { ...process.env, PYTHONPATH: path.join(root, '..', 'audio-constructor') },
    }, (error, stdout, stderr) => {
      if (error) response.writeHead(500).end(stderr || error.message);
      else response.writeHead(200, { 'content-type': 'audio/mpeg' }).end(fs.readFileSync(outFile));
      const tempRoot = path.resolve(os.tmpdir());
      const target = path.resolve(directory);
      if (path.dirname(target) === tempRoot && path.basename(target).startsWith('vmu-reference-')) {
        fs.rmSync(target, { recursive: true, force: true });
      }
    });
  });
}

const server = http.createServer((request, response) => {
  response.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  response.setHeader('Cross-Origin-Embedder-Policy', 'require-corp');
  response.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  const url = new URL(request.url, 'http://127.0.0.1');
  if (url.pathname === '/') {
    response.setHeader('content-type', 'text/html; charset=utf-8');
    response.end('<!doctype html><meta charset="utf-8"><title>Browser audio integration</title>' +
      '<pre id="report"></pre><script src="/tools/test_browser_audio.js"></script>');
    return;
  }
  if (url.pathname === '/plans') {
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify(plans));
    return;
  }
  if (url.pathname === '/reference-cases') {
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify(compareDesktop ? referenceCases : {}));
    return;
  }
  if (compareDesktop && url.pathname === '/audio-processing/fixture-worker.js') {
    response.setHeader('content-type', 'text/javascript; charset=utf-8');
    response.end("Math.random = () => 0.625; importScripts('render-worker.js');");
    return;
  }
  if (compareDesktop && url.pathname === '/baseline' && request.method === 'POST') {
    baseline(url.searchParams.get('method'), request, response);
    return;
  }
  if (!/^\/(audio-processing|vendor\/(?:ffmpeg|dsp))\/[a-z\d_-]+\.(js|wasm)$/.test(url.pathname) &&
      url.pathname !== '/tools/test_browser_audio.js') {
    response.writeHead(404).end();
    return;
  }
  const file = path.join(root, url.pathname.slice(1));
  response.setHeader('content-type', file.endsWith('.wasm') ? 'application/wasm' : 'text/javascript; charset=utf-8');
  fs.createReadStream(file).on('error', () => response.destroy()).pipe(response);
});
server.listen(0, '127.0.0.1', () => process.stdout.write(`http://127.0.0.1:${server.address().port}/\n`));
