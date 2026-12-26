// «Автомэшапы»: which tracks go into a run, the text of the post, and the way of the files
// through worker-api.js and the real bridge (with a stand-in for remix-tool).
// Port 8765 has to be free. node tools/test_mashup.cjs
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { spawn, spawnSync } = require('node:child_process');

const src = fs.readFileSync(path.join(__dirname, '..', 'content.js'), 'utf8');
const cut = (from, to) => { const a = src.indexOf(from), b = src.indexOf(to, a); assert.ok(a >= 0 && b > a, from); return src.slice(a, b); };
const fn = name => cut(`function ${name}(`, '\n  }\n') + '\n  }\n';
const line = from => cut(from, '\n') + '\n';
const M = ' [vk.com/reuploadunder]';
const pure = new Function([
  cut('// PLC-PURE-BEGIN', '// PLC-PURE-END'), cut('const NAME_TRANSLIT_ALIASES', '};') + '};', fn('normalizeNamePart'), fn('plcPlural'),
  cut('const upsPlaylistLink', '\n'), cut('// PST-PURE-BEGIN', '// PST-PURE-END'),
  'const revSongKey = t => (t.artist + "|" + t.title.replace(/\\s*\\[[^\\]]*\\]/g, "")).toLowerCase();',
  cut('// MASH-PURE-BEGIN', '// MASH-PURE-END'),
  'return { mashPool, mashDraw, mashNeed, mashPairs, mashLeft, pstFill, pstPlace, pstValues, pstTemplate, PST_MASH };'].join('\n'))();
const { mashPool, mashDraw, mashNeed, mashPairs, mashLeft, pstFill, pstPlace, pstValues, pstTemplate, PST_MASH } = pure;

// ── what a mashup can be made of
const t = (id, artist, title, more) => ({ id: '-1_' + id, artist, title: title + M, ...more });
const music = [
  t(1, 'PHARAOH', 'Дико'), t(2, 'pharaoh', 'дико'), t(3, 'Kizaru', 'Газ в пол'), t(4, 'Kizaru', 'Дежавю', { isBlocked: true }),
  t(5, 'Kizaru', 'Газ в пол (Remix)'), t(6, 'PHARAOH x Kizaru', 'Дико x Газ в пол (mashup)'), t(7, 'А', 'Мэшап'), t(8, 'А', 'Intro'), t(9, 'А', 'Песня (slowed)'),
  t(10, '', 'Без имени'), { id: '-2_11', artist: 'Чужой', title: 'Трек' }, t(12, 'Интроверт', 'Интроверт'), t(13, 'А', 'Песня (инструментал)'), t(14, 'А', 'Speed Up'),
  t(15, 'Slava KPSS', 'Демоны'), t(16, 'А', 'Alive'),
];
assert.deepEqual(mashPool(music, '-1', M.trim()).map(x => x.id), ['-1_1', '-1_3', '-1_12', '-1_15', '-1_16']);
assert.equal(mashPool(music, '-1', M.trim())[0].title, 'Дико');
// what has been mixed before waits for its turn behind the rest
const pool = Array.from({ length: 40 }, (_, i) => ({ id: '-1_' + i })), used = pool.slice(0, 30).map((x, i, all) => [x.id, all[(i + 1) % 30].id]);
for (let i = 0; i < 20; i++) {
  const drawn = mashDraw(pool, used);
  assert.equal(new Set(drawn).size, 40);
  assert.ok(drawn.slice(0, 10).every(x => Number(x.id.slice(3)) >= 30));
}
assert.notDeepEqual(mashDraw(pool, []), mashDraw(pool, []));
assert.equal(mashNeed(10), 24);

// ── how long it will take
assert.equal(mashLeft({ percent: 50, pairs: [{ state: 'done', seconds: 120 }, { state: 'mixing' }, { state: 'wait' }, { state: 'spare' }] }), 3);

// ── the post
const tags = [['PHARAOH x Kizaru', 'Дико x Газ в пол (mashup)' + M], ['Kizaru x PHARAOH', 'Газ в пол x Дико (mashup)' + M], ['А', 'Раз x Два (mashup)' + M]].map(([artist, title]) => ({ artist, title }));
const pairs = mashPairs(tags);
assert.deepEqual(pairs, [{ artist: 'PHARAOH x Kizaru', title: 'Дико x Газ в пол' }, { artist: 'А', title: 'Раз x Два' }]);
const list = [{ id: '-1_700', title: 'Автомэшапы' }], on = { tracks: true, numbers: true, link: false };
const post = (template, part = on) => pstFill(pstPlace(template, part, false), pstValues(list, part, pairs));
assert.equal(post(PST_MASH), 'Ежедневная рубрика: автомэшап, 2 штуки\n\n1. PHARAOH x Kizaru — Дико x Газ в пол\n2. А — Раз x Два');
assert.equal(post(PST_MASH, {}), 'Ежедневная рубрика: автомэшап, 2 штуки');
// the corrected text becomes the template of tomorrow's post
const mine = pstTemplate(post(PST_MASH).replace('Ежедневная рубрика', 'Рубрика дня'), pstValues(list, on, pairs));
assert.equal(mine, 'Рубрика дня: автомэшап, {штук}\n\n{треки}');

// ── files: page → worker-api.js → bridge → «remix-tool» and back
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'vmu-mash-')), tool = path.join(work, 'tool'), TOKEN = 'm'.repeat(48);
const sleep = ms => new Promise(r => setTimeout(r, ms));
let server;
(async () => {
  try {
    fs.mkdirSync(tool);
    assert.equal(spawnSync('python', ['-m', 'venv', '--without-pip', path.join(tool, '.venv')]).status, 0);
    // mixes a pair a second, stops when its stdin closes
    fs.writeFileSync(path.join(tool, 'automashup_batch.py'), `
import json, os, sys, threading, time
from pathlib import Path
w = Path(sys.argv[1])
def watch():
    sys.stdin.buffer.read()
    os._exit(3)
threading.Thread(target=watch, daemon=True).start()
run = json.loads((w/'run.json').read_text(encoding='utf-8'))
s = json.loads((w/'state.json').read_text(encoding='utf-8')) if (w/'state.json').exists() else {'pairs': []}
ids = [t['id'] for t in run['tracks']]
s['pairs'] = s['pairs'] or [{'a': ids[i], 'b': ids[i+1], 'state': 'wait'} for i in range(0, len(ids)-1, 2)][:run['count']]
def save(stage):
    s.update(stage=stage, text='', percent=0)
    (w/'state.tmp').write_text(json.dumps(s), encoding='utf-8'); os.replace(w/'state.tmp', w/'state.json')
(w/'out').mkdir(exist_ok=True)
for i, p in enumerate(s['pairs']):
    if p['state'] == 'done': continue
    p['state'] = 'mixing'; save('mix'); time.sleep(1)
    p['files'] = []
    for k in 'ab':
        data = (w/next(t['file'] for t in run['tracks'] if t['id'] == p[k])).read_bytes()
        (w/f'out/{i}{k}.mp3').write_bytes(data)
        p['files'].append({'file': f'out/{i}{k}.mp3', 'size': len(data), 'artist': run['mark'], 'title': k})
    p['state'] = 'done'; save('mix')
save('done')
`);
    const start = async extra => {
      server = spawn('python', [path.join(__dirname, 'worker_api.py'), '--files-root', work, '--db', path.join(work, 'q.sqlite'), ...extra],
        { env: { ...process.env, VMU_WORKER_API_TOKEN: TOKEN, USERPROFILE: work, HOME: work }, stdio: 'ignore' });
      for (let i = 0; i < 40; i++) { await sleep(150); if (await fetch('http://127.0.0.1:8765/').then(() => true, () => false)) break; }
      assert.equal(server.exitCode, null, 'the bridge has not started: is port 8765 taken?');
    };
    const stop = async () => { server.kill(); await new Promise(r => server.exitCode != null || server.signalCode ? r() : server.once('exit', r)); };

    const listeners = [], local = { workerApiConnection: undefined }, area = data => ({ get: async k => ({ [k]: data[k] }), set: async v => { Object.assign(data, v); }, remove: async k => { delete data[k]; } });
    const nothing = { addListener() {} };
    vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'worker-api.js'), 'utf8'), vm.createContext({
      chrome: { runtime: { id: 'x', onMessage: { addListener: f => listeners.push(f) }, onStartup: nothing, onInstalled: nothing, getPlatformInfo: async () => ({}) },
        storage: { local: area(local), session: area({}), onChanged: nothing }, tabs: { query: async () => [] }, alarms: { get: async () => null, create: async () => {}, clear: async () => {}, onAlarm: nothing } },
      fetch, AbortSignal, URL, URLSearchParams, Uint8Array, String, Number, btoa, atob, setTimeout, clearTimeout, TextEncoder, console,
    }));
    const send = (action, body, url = 'https://vk.ru/audios-1') => new Promise(resolve => {
      const kept = listeners.map(f => f({ type: 'VMU_MASH', action, body }, { id: 'x', tab: {}, url }, resolve)).some(Boolean);
      if (!kept) resolve(null);
    });
    const ask = async (action, body) => { const r = await send(action, { owner: '-1', ...body }); assert.ok(r.ok, action + ': ' + r.error); return r.value; };

    let r = await send('view', { owner: '-1' });
    assert.ok(!r.ok && r.away && /настройках/.test(r.error));
    local.workerApiConnection = { profile: 'vk1', token: TOKEN };
    r = await send('view', { owner: '-1' });
    assert.ok(!r.ok && r.away && /не запущен/.test(r.error), r.error);
    assert.equal(await send('view', { owner: '-1' }, 'https://example.com/'), null);

    await start([]);
    assert.match((await ask('view')).problem, /remix-tool/);
    await stop();
    await start(['--remix-tool', tool]);
    await stop();
    await start([]); // the folder is remembered
    assert.deepEqual(await ask('view'), { run: null, used: [] });

    const tracks = [1, 2, 3, 4, 5].map(i => ({ id: '-1_' + i, artist: 'А' + i, title: 'Т' + i }));
    r = await send('new', { owner: '../x', count: 1, tracks });
    assert.ok(!r.ok);
    let { run } = await ask('new', { count: 2, tracks, mark: '[метка]' });
    assert.deepEqual(run.tracks.map(x => x.have), [false, false, false, false, false]);
    r = await send('new', { owner: '-1', count: 2, tracks });
    assert.ok(!r.ok && !r.away && /не закончена/.test(r.error));
    const data = tracks.map((_, i) => crypto.randomBytes(1_200_000 + i));
    const put = async i => { for (let offset = 0; offset < data[i].length; offset += 500_000) await ask('source', { run: run.id, track: tracks[i].id, ext: 'mp3', offset, total: data[i].length, base64: data[i].subarray(offset, offset + 500_000).toString('base64') }); };
    await put(0);
    r = await send('start', { owner: '-1', run: run.id });
    assert.ok(!r.ok && /не хватает/.test(r.error));
    r = await send('source', { owner: '-1', run: run.id, track: '-1_2', ext: 'mp3', offset: 500_000, total: 900_000, base64: 'AAAA' });
    assert.ok(!r.ok && /не по порядку/.test(r.error));
    await Promise.all([1, 2, 3].map(put));
    ({ run } = await ask('view'));
    assert.deepEqual(run.tracks.map(x => x.have), [true, true, true, true, false]);

    // stopped half-way: what is mixed stays, the rest goes on from there
    await ask('start', { run: run.id });
    const until = async test => { for (let i = 0; i < 100; i++) { ({ run } = await ask('view')); if (test(run)) return; await sleep(100); } assert.fail('timeout: ' + JSON.stringify(run)); };
    await until(x => x.pairs[0]?.state === 'done');
    ({ run } = await ask('stop'));
    assert.equal(run.alive, false);
    assert.equal(run.pairs[1].state !== 'done', true);
    // the bridge restarted in between
    await stop();
    await start([]);
    await ask('start', { run: run.id });
    await until(x => x.stage === 'done' && !x.alive);
    assert.deepEqual(run.pairs.map(p => p.state), ['done', 'done']);
    assert.equal(run.pairs[0].files[0].artist, '[метка]');

    const parts = [];
    for (let start = 0, total = 1; start < total;) { const part = await ask('file', { pair: 1, way: 0, start }); total = part.total; const b = Buffer.from(part.base64, 'base64'); parts.push(b); start += b.length; }
    assert.ok(Buffer.concat(parts).equals(data[2]));
    ({ run } = await ask('taken', { run: run.id, files: [[0, 0], [0, 1]] }));
    assert.deepEqual(run.pairs.map(p => p.files.map(f => f.taken)), [[true, true], [false, false]]);
    assert.deepEqual(await ask('drop'), { run: null, used: [['-1_1', '-1_2'], ['-1_3', '-1_4']] });
    assert.deepEqual(fs.readdirSync(path.join(tool, 'batches', '-1')), ['history.json']);

    // closing the bridge stops the mixing too
    ({ run } = await ask('new', { count: 2, tracks }));
    await Promise.all([0, 1, 2, 3].map(put));
    await ask('start', { run: run.id });
    await until(x => x.pairs[0]?.state === 'mixing');
    await stop();
    await sleep(2500);
    const left = JSON.parse(fs.readFileSync(path.join(tool, 'batches', '-1', 'state.json'), 'utf8'));
    assert.deepEqual(left.pairs.map(p => p.state), ['mixing', 'wait']);
    console.log('mashup: ok');
  } finally {
    server?.kill();
    await sleep(300);
    fs.rmSync(work, { recursive: true, force: true, maxRetries: 5 });
  }
  process.exit(process.exitCode || 0);
})().catch(error => { console.error(error); process.exit(1); });
