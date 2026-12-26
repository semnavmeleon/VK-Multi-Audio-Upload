// Сквозная проверка API воркера: настоящий мост, worker-api.js, обработчик файлов из
// background.js и команды из content.js. Chrome и страница ВК подменены заглушками.
// Порт 8765 должен быть свободен: останови мост перед запуском. node tools/test_worker_api.cjs
'use strict';
const assert = require('assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const { spawn } = require('child_process');

const root = path.join(__dirname, '..');
const source = name => fs.readFileSync(path.join(root, name), 'utf8').replace(/\r\n/g, '\n');
const between = (text, from, to) => {
  const start = text.indexOf(from);
  const end = text.indexOf(to, start);
  assert.ok(start >= 0 && end > start, 'не найден фрагмент: ' + from);
  return text.slice(start, end);
};
const TOKEN = 't'.repeat(48);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'vmu-test-'));
const mp3 = crypto.randomBytes(1_300_000);
fs.writeFileSync(path.join(work, 'трек.mp3'), mp3);
fs.mkdirSync(path.join(work, 'альбом', 'CD1'), { recursive: true });
for (const name of ['CD1/2.mp3', 'CD1/1.mp3', 'cover.jpg', 'заметки.txt']) fs.writeFileSync(path.join(work, 'альбом', name), 'x');
let server;

async function startServer() {
  server = spawn('python', [path.join(__dirname, 'worker_api.py'), '--files-root', work, '--db', path.join(work, 'q.sqlite')],
    { env: { ...process.env, VMU_WORKER_API_TOKEN: TOKEN }, stdio: 'ignore' });
  await sleep(1200);
  assert.equal(server.exitCode, null, 'мост не запустился: порт 8765 занят?');
}
async function api(method, url, body) {
  const response = await fetch('http://127.0.0.1:8765' + url, {
    method, headers: { Authorization: 'Bearer ' + TOKEN }, body: body && JSON.stringify(body),
  });
  return { status: response.status, ...await response.json() };
}
async function run(action, args, ms = 15000, profile = 'vk1') {
  const { id } = await api('POST', '/commands', { profile, action, args });
  return finish(id, ms);
}
async function finish(id, ms = 15000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(50)) {
    const command = await api('GET', '/commands/' + id);
    if (command.state === 'done') return { id, ...command.result };
  }
  throw new Error('команда не завершилась: ' + id);
}

// Страница ВК: настоящий код команд из content.js и заглушки вокруг него.
function loadPage(sendToBackground) {
  const content = source('content.js');
  const page = { listeners: [], backs: 0, owner: '-1', url: 'https://vk.ru/audios-1' };
  const location = {
    get href() { return page.url; },
    get pathname() { return new URL(page.url).pathname; },
    origin: 'https://vk.ru',
  };
  const context = vm.createContext({
    page, location, console, File, Uint8Array, atob, crypto: crypto.webcrypto, sleep,
    history: { back() { page.backs++; page.url = 'https://vk.ru/audios-1'; } },
    sessionStorage: { getItem: () => page.stored ?? null, setItem: (_, value) => { page.stored = value; } },
    getVkUserId: () => page.owner,
    requireAutoPlaylistContext: () => {},
    readBulkDom: async job => {
      page.job = job;
      if (page.scanError) throw new Error(page.scanError);
      return page.catalog;
    },
    AbortController, setTimeout, clearTimeout,
    scanPlaylistTracksOnPage: async () => ['со страницы'],
    document: { get hidden() { return !!page.hidden; }, querySelector: () => null, querySelectorAll: () => [] },
    window: { postMessage() {}, addEventListener() {} },
    pageCall: async type => {
      if (type === 'VMU_WORKER_TRACKS') {
        if (!page.full) throw new Error('ВК не отдал плейлист');
        return { tracks: page.full, total: page.full.length };
      }
      if (!page.listed) throw new Error('timeout');
      return { success: true, items: page.listed, total: page.total ?? page.listed.length };
    },
    openVkUploadDialog: async () => true,
    chrome: {
      runtime: {
        id: 'x', getURL: () => 'bg', sendMessage: sendToBackground,
        onMessage: { addListener: listener => page.listeners.push(listener) },
      },
    },
  });
  vm.runInContext(`
    var nativeUploadTracker = null, uploadPreflightRunning = false;
    var NATIVE_UPLOAD_ACTIVE = new Set(['preparing', 'waiting', 'uploading', 'saving', 'retry']);
    var settings = {}, upj = { sel: new Map(), pls: new Map() }, panelBusy = false, autoPlaylistRunning = false;
    var vmuPageOwnerId = () => page.owner, upjPanelBusy = () => panelBusy, translateError = text => text;
    var returnBulkPage = async () => {}, getToolbarAnchor = () => true, PL_CELL_SEL = '', waitBulkUi = async check => check();
    // «Движок»: каждая правка занимает время и попадает в журнал.
    page.log = [];
    var engine = name => async (...args) => { await sleep(page.slow || 0); page.log.push([name, ...args]); return page.verdict?.(...args) || 'Применено'; };
    var applyBulkFields = async (item, playlist, rules) => {
      const now = { title: 'Старое', second: 'Кто-то', ...page.values?.[item.id] };
      const to = Object.fromEntries(Object.entries(rules).map(([key, rule]) => [key, rule(now[key], now)]));
      bulkUndo?.push({ kind: 'fields', playlist, item: bulkUndoList(item), from: Object.fromEntries(Object.keys(to).map(key => [key, now[key]])), to,
        name: { title: now.title, second: now.second } });
      return engine('edit')(item.id, to);
    };
    var upjCat = { owner: null, data: null, history: [] }, upjCatLoad = async owner => { upjCat.owner = owner; };
    var upjCatRecord = entry => { upjCat.history = [entry, ...upjCat.history.filter(old => old.id !== entry.id)].slice(0, 30); };
    var plmakeMountedPlaylists = () => [], findPageRowByTrackId = () => true, getPageScanRoot = () => null, bulkSameText = (a, b) => a === b;
    var plcPlural = (n, one) => one;
    var removeBulkCommunityTrack = engine('delete'), deleteBulkPlaylist = engine('drop'), raiseBulkPlaylist = engine('top');
    var addBulkPlaylistTracks = engine('add'), removeBulkPlaylistTracks = engine('remove'), applyBulkPlaylistOrder = engine('order');
    var readBulkPlaylistAudio = async pl => Object.assign((page.inside?.[pl.id] || []).map(id => ({ id, title: 'т' + id, artist: '' })), { total: page.inside?.[pl.id]?.length });
    async function handoffFilesNatively(files, retry, options) {
      page.files = files;
      if (page.ignoreHandoff) return;
      nativeUploadTracker = { id: 'tracker', workerBatchId: options.workerBatchId, handedOff: true,
        rows: files.map(file => ({ file, state: 'waiting', reason: '' })) };
    }
  ` + between(content, '  function plcParseTitle(', '  function plcMakePlaylist(')
    + between(content, '  const ALB_GUESTS', '\n') + '\n'
    + between(content, '  // ── undo ──', '  // Applies `rules` (field')
    + between(content, '  // ── «Заменить файл» ──', '  // Which playlists of an owner hold')
    + between(content, '  // The result texts of all these actions', '  // Album tracks off Genius')
    + between(content, '  // UPS-PURE-BEGIN', '  // UPS-PURE-END')
    + between(content, '  async function fetchOwnerPlaylists(', '  // ВК keeps «Все плейлисты»')
    + between(content, '  // Весь каталог плейлистов читает', '  function matchAutoPlaylist(')
    + between(content, '  const nativeUploadBusy', '  // found: [')
    + between(content, "  const WORKER_BUTTONS = ", '  void resumeAutoPlaylistAfterReload();'), context);
  page.context = context;
  page.deliver = message => new Promise((resolve, reject) => {
    if (page.hang && page.hang === message.action) return;
    const keeps = page.listeners[0](message, { id: 'x' }, resolve);
    if (!keeps) reject(new Error('Could not establish connection. Receiving end does not exist.'));
  });
  return page;
}

function loadBackgroundFileHandler() {
  let handler;
  vm.runInContext(between(source('background.js'), '// File chunks stay in extension messaging.', '\n});\n') + '\n});',
    vm.createContext({
      chrome: { runtime: { id: 'x', onMessage: { addListener: listener => { handler = listener; } } } },
      fetch, AbortSignal, Uint8Array, String, Number, btoa,
    }));
  return message => new Promise(resolve => handler(message, { id: 'x', tab: {}, url: 'https://vk.ru/audios-1' }, resolve));
}

function loadExtension(page, bridge = fetch) {
  const storage = listeners => {
    const data = {};
    const emit = key => listeners.forEach(listener => listener({ [key]: {} }, 'local'));
    return {
      data,
      get: async key => (key in data ? { [key]: structuredClone(data[key]) } : {}),
      set: async values => { Object.assign(data, structuredClone(values)); Object.keys(values).forEach(emit); },
      remove: async key => { delete data[key]; emit(key); },
    };
  };
  const changed = [];
  const alarms = {};
  const event = { addListener() {} };
  const chrome = {
    storage: { local: storage(changed), session: storage([]), onChanged: { addListener: f => changed.push(f) } },
    alarms: {
      get: async name => alarms[name], create: async name => { alarms[name] = {}; },
      clear: async name => { delete alarms[name]; }, onAlarm: event,
    },
    tabs: {
      query: async () => [{ id: 7, title: 'Музыка', url: 'https://vk.ru/audios-1' }],
      sendMessage: (_, message) => page.deliver(message),
    },
    windows: { update: async () => {} },
    runtime: { id: 'x', onMessage: event, onStartup: event, onInstalled: event, getPlatformInfo: async () => ({}) },
  };
  vm.runInContext(source('worker-api.js'), vm.createContext({
    chrome, fetch: bridge, URL, TextEncoder, AbortSignal, console, setTimeout, clearTimeout, Promise,
  }));
  return chrome;
}

// Проверка дублей автоплейлиста: настоящие функции поиска, каталог и API подменены.
async function checkAutoPlaylistDuplicates() {
  const content = source('content.js');
  const state = {};
  const context = vm.createContext({
    console: { warn() {} }, AbortController, Map, crypto: crypto.webcrypto, setTimeout, clearTimeout,
    requireAutoPlaylistContext: () => {},
    plmakeMountedPlaylists: () => state.mounted || [],
    readBulkDom: async () => {
      state.reads++;
      if (state.error) throw new Error(state.error);
      return state.catalog;
    },
    pageCall: async () => { state.api++; throw new Error('access_token was given to another ip address'); },
  });
  vm.runInContext(between(content, '  function plcParseTitle(', '  function plcMakePlaylist(')
    + between(content, '  const ALB_GUESTS', '\n')
    + '\n' + between(content, '  // Весь каталог плейлистов читает', '  // Fetches a specific playlist'), context);
  const find = overrides => {
    Object.assign(state, { reads: 0, api: 0, error: null, mounted: [], catalog: { items: [], expected: 0 } }, overrides);
    return context.findAutoPlaylistMatch('-1', { title: 'Альбом (2020) Кто-то', album: 'Альбом', year: '2020' });
  };
  const album = { id: '-1_300', title: 'Альбом (2020) Кто-то' };
  const other = { id: '-1_1', title: 'Другое (2019) Кто-то' };

  // Альбом за пределами первых двадцати находится.
  assert.equal((await find({ catalog: { items: [other, album], expected: 2 } })).id, '-1_300');
  // Полный каталог без совпадения: плейлиста нет, API не нужен (с VPN он и не ответит).
  assert.equal(await find({ catalog: { items: [other], expected: 1 } }), null);
  assert.equal(state.api, 0);
  // Неполный каталог не выдаётся за отсутствие дубля.
  await assert.rejects(find({ catalog: { items: [other], expected: 2 } }), { message: 'playlist_catalog_unavailable' });
  await assert.rejects(find({ error: 'вкладка закрылась' }), { message: 'playlist_catalog_unavailable' });
  // Видимое совпадение не открывает вторую вкладку.
  assert.equal((await find({ mounted: [album] })).id, '-1_300');
  assert.equal(state.reads, 0);
  // Альбом с диска: тот же альбом другого исполнителя не подходит, свой (и с гостем) подходит.
  const match = (artist, listed) => context.matchAutoPlaylist([{ id: '-1_300', title: listed }], '-1',
    { title: 'Альбом (2020) ' + artist, album: 'Альбом', year: '2020', artist })?.id;
  assert.equal(match('Другой', 'Альбом (2020) Кто-то'), undefined);
  assert.equal(match('Кто-то', 'Альбом (2020) Гость, Кто-то'), '-1_300');
  assert.equal(context.matchAutoPlaylist([{ id: '-1_300', title: 'Альбом Кто-то' }], '-1',
    { title: 'Альбом Кто-то', album: 'Альбом', year: '' }).id, '-1_300', 'без года: по полному названию');
  await assert.rejects(find({ error: 'Extension context invalidated.' }), { message: 'extension_context_invalidated' });

  // Долгое чтение не обрывается, пока идут новые плейлисты, а тишина обрывается.
  const timers = new Map();
  let timerId = 0;
  context.setTimeout = callback => { timers.set(++timerId, callback); return timerId; };
  context.clearTimeout = id => timers.delete(id);
  const seen = [];
  context.readBulkDom = async (job, signal, onProgress) => {
    onProgress(20, 385);
    onProgress(40, 385);
    assert.deepEqual([signal.aborted, timers.size], [false, 1]);
    [...timers.values()][0]();
    signal.throwIfAborted();
  };
  await assert.rejects(context.readOwnerPlaylistCatalog('-1', read => seen.push(read)), /перестал присылать/);
  assert.deepEqual([seen, timers.size], [[20, 40], 0]);

  const header = text => vm.runInContext(between(content, '  function getPagePlaylistCount()', '  // Polls until the page')
    + 'getPagePlaylistCount()', vm.createContext({ document: { querySelector: () => ({ textContent: text }) }, Number }));
  assert.equal(header('reupload underground 4\u00a0497 треков · 385 плейлистов'), 385);
  assert.equal(header('1\u00a0024 плейлиста'), 1024);
  assert.equal(header('5 треков'), null);
}

// Читающая вкладка выходит на экран и возвращает прежнюю: настоящий брокер из background.js.
async function checkScanTabFocus() {
  const broker = source('background.js');
  const code = between(broker, "chrome.runtime.onConnect.addListener(port => {\n  if (port.name !== 'vmu-bulk-dom')",
    '// One broker connection per background VK tab.');
  const scan = async (job, stillOnScanTab) => {
    const calls = [];
    let connect, receive, answer;
    const event = { addListener() {} };
    const context = vm.createContext({
      URL, Object, Promise, setTimeout,
      sendMessageWithRetry: async () => ({ ok: true }),
      chrome: {
        runtime: { onConnect: { addListener: listener => { connect = listener; } } },
        debugger: { attach: async () => {}, sendCommand: async () => {} },
        tabs: {
          query: async () => { calls.push('query'); return [{ id: 5 }]; },
          create: async options => { calls.push('create active=' + options.active); return { id: 9 }; },
          get: async () => ({ id: 9, active: stillOnScanTab }),
          update: async (id, options) => { if (options.active) calls.push('show ' + id); },
          remove: async id => { calls.push('remove ' + id); },
          connect: () => ({ onMessage: { addListener: f => { answer = f; } }, onDisconnect: event, postMessage() {}, disconnect() {} }),
        },
      },
    });
    vm.runInContext(code, context);
    connect({
      name: 'vmu-bulk-dom', sender: { tab: { id: 3, windowId: 1 }, url: 'https://vk.ru/audios-1' },
      onDisconnect: event, onMessage: { addListener: f => { receive = f; } }, postMessage() {}, disconnect() {},
    });
    await receive(job);
    answer({ type: 'done', ok: true });
    await sleep(10);
    return calls;
  };
  const catalog = { kind: 'catalog', ownerId: '-1' };
  assert.deepEqual(await scan({ ...catalog, activate: true }, true), ['query', 'create active=true', 'show 5', 'remove 9']);
  // Пользователь сам переключился: его вкладку не трогаем.
  assert.deepEqual(await scan({ ...catalog, activate: true }, false), ['query', 'create active=true', 'remove 9']);
  // «Массовые операции» без activate работают как раньше.
  assert.deepEqual(await scan(catalog, false), ['create active=false', 'remove 9']);
}

// Опечатка в аргументе это ошибка, а не молча пропущенный аргумент.
async function checkArguments(page) {
  const { value } = await run('tools.list');
  assert.deepEqual(Object.keys(value.commands).sort(), [...value.actions].sort());
  assert.ok(Object.values(value.commands).every(command => command.about), 'у команды нет описания');
  const checks = [];
  const refuse = (action, args, reason) => checks.push(check(action, args, reason));
  const check = async (action, args, reason) => {
    const result = await run(action, args);
    assert.equal(result.ok, false, action + ' приняла ' + JSON.stringify(args));
    assert.match(result.error, reason);
  };
  refuse('playlist.list', { owner: '-1' }, /Неизвестные аргументы: owner/);
  refuse('tab.list', { all: true }, /Неизвестные аргументы/);
  refuse('no.such', {}, /Неизвестная команда/);
  refuse('track.delete', { trackIds: ['-1_1'] }, /confirm/);
  refuse('playlist.delete', { playlistIds: ['-1_1'], confirm: false }, /confirm/);
  refuse('playlist.add', { playlistIds: ['-1_1'], trackIds: '-1_5' }, /trackIds/);
  refuse('playlist.add', { playlistIds: ['-1_1'], trackIds: ['-1_5', '-1_5'] }, /разных/);
  refuse('playlist.order', { playlistId: '-1_1' }, /либо trackIds, либо sort/);
  refuse('playlist.order', { playlistId: '-1_1', sort: 'color' }, /одно из/);
  refuse('track.edit', { trackIds: ['-1_1'], mode: 'replace' }, /find/);
  refuse('track.edit', { tracks: [{ id: '-1_1', name: 'x' }] }, /неизвестное поле name/);
  refuse('settings.set', { values: { downloadThreads: 99 } }, /от 1 до 25/);
  refuse('settings.set', { values: { coverDataUrl: 'x' } }, /Неизвестные аргументы/);
  refuse('tab.open', { url: 'https://example.com/audios1' }, /vk\.ru/);
  await Promise.all(checks);
  assert.equal(page.log.length, 0, 'отклонённая команда что-то изменила');
  // Файлы: папка раскрывается вместе с вложенными, за пределы files-root выйти нельзя.
  assert.equal((await api('POST', '/commands', { profile: 'vk1', action: 'upload.submit', args: { paths: ['../'] } })).status, 400);
  assert.equal((await api('POST', '/commands', { profile: 'vk1', action: 'upload.submit', args: {} })).status, 400);
  assert.equal((await api('POST', '/commands', { profile: 'vk1', action: 'upload.submit', args: { files: [{ url: 'x' }] } })).status, 400);
  refuse('playlist.top', { playlistIds: ['-1_1'], paths: ['трек.mp3'] }, /Неизвестные аргументы: files/);
  await Promise.all(checks);
  vm.runInContext('nativeUploadTracker = null', page.context);
  page.ignoreHandoff = false;
  assert.equal((await run('upload.submit', { paths: ['альбом'] })).value.submitted, 3);
  assert.deepEqual([...page.files].map(file => file.name), ['1.mp3', '2.mp3', 'cover.jpg']);
}

// Правки: по одной, отказ одной не останавливает остальные, итог по каждой.
async function checkBulkCommands(page) {
  const ids = ['-1_1', '-1_2', '-1_3', '-1_4'];
  page.log.length = 0;
  // Загрузка и сборка плейлиста кончаются перезагрузкой страницы: правки ждут их конца.
  assert.match((await run('track.edit', { trackIds: ids, mode: 'upper' })).error, /загружает файлы/);
  vm.runInContext('nativeUploadTracker = null; autoPlaylistRunning = true', page.context);
  assert.match((await run('playlist.top', { playlistIds: ['-1_10'] })).error, /собирает плейлист/);
  vm.runInContext('autoPlaylistRunning = false', page.context);
  page.verdict = id => ({ '-1_2': 'Уже совпадает', '-1_3': 'Не подтверждено · ВК не ответил' })[id];
  const edited = (await run('track.edit', { trackIds: ids, mode: 'number' })).value;
  assert.deepEqual([edited.total, edited.done], [4, 3]);
  assert.deepEqual(edited.results, [
    { id: '-1_1', status: 'done' }, { id: '-1_2', status: 'same' },
    { id: '-1_3', status: 'unconfirmed', detail: 'ВК не ответил' }, { id: '-1_4', status: 'done' }]);
  assert.equal(page.log.at(-1)[2].title, '4. Старое');
  page.verdict = null;
  await run('track.edit', { tracks: [{ id: '-1_1', title: 'Новое', artist: 'Другой' }] });
  assert.deepEqual({ ...page.log.at(-1)[2] }, { title: 'Новое', second: 'Другой' });

  // Правки попадают в «Историю», отменяются с конца и только один раз.
  const last = async () => (await run('history.list')).value[0];
  let entry = await last();
  assert.deepEqual([entry.operation, entry.canUndo, entry.results[0].target], ['Изменить треки', 1, 'Кто-то — Старое']);
  page.values = { '-1_1': { title: 'Новое', second: 'Третий' } };
  let undone = (await run('history.undo', { id: entry.id })).value;
  assert.deepEqual([undone.done, undone.results[0].status], [0, 'skipped'], 'после правки изменили ещё раз');
  page.values = { '-1_1': { title: 'Новое', second: 'Другой' } };
  undone = (await run('history.undo', { id: entry.id })).value;
  assert.deepEqual([undone.done, { ...page.log.at(-1)[2] }], [1, { title: 'Старое', second: 'Кто-то' }]);
  assert.match((await run('history.undo', { id: entry.id })).error, /уже отменены/);
  assert.equal((await last()).operation, 'Отмена: Изменить треки');
  assert.match((await run('history.undo', { id: 'нет' })).error, /нет такой записи/);
  assert.match((await run('history.resume', { id: 'нет', confirm: true })).error, /нет такой записи/);
  assert.match((await run('history.resume', { id: entry.id, confirm: true })).error, /нечего заканчивать/);
  assert.ok((await run('history.resume', { id: entry.id })).error, 'удаление только с confirm');
  page.values = null;

  page.inside = { '-1_10': ids };
  await run('playlist.add', { playlistIds: ['-1_10'], trackIds: ['-1_4', '-1_9'] });
  assert.deepEqual([...page.log.at(-1)[2]], ['-1_9'], 'добавляются только недостающие');
  const asked = page.log.length;
  assert.equal((await run('playlist.add', { playlistIds: ['-1_10'], trackIds: ['-1_4'] })).value.results[0].status, 'same');
  assert.equal(page.log.length, asked);
  const order = async (action, args) => (await run(action, { playlistId: '-1_10', ...args })).value.order;
  assert.deepEqual(await order('playlist.order', { trackIds: ['-1_3'] }), ['-1_3', '-1_1', '-1_2', '-1_4']);
  assert.deepEqual(await order('playlist.order', { sort: 'reverse' }), [...ids].reverse());
  assert.deepEqual(await order('playlist.place', { trackIds: ['-1_1'], where: 'after', after: '-1_3' }), ['-1_2', '-1_3', '-1_1', '-1_4']);
  assert.match((await run('playlist.order', { playlistId: '-1_10', trackIds: ['-1_77'] })).error, /нет треков: -1_77/);
  // Плейлисты поднимаются с конца, чтобы первый из списка оказался первым.
  page.log.length = 0;
  const raised = (await run('playlist.top', { playlistIds: ['-1_10', '-1_11'] })).value;
  assert.deepEqual([Array.from(page.log, row => row[1].id), raised.results.map(row => row.id)], [['-1_11', '-1_10'], ['-1_10', '-1_11']]);
}

// Долгие команды: виден прогресс, отмена останавливает работу, перезапуск фона её не теряет.
// Свой профиль и своя страница: очереди профилей друг другу не мешают.
async function checkLongCommands() {
  const page = loadPage(loadBackgroundFileHandler());
  const chrome = loadExtension(page);
  const connection = { workerApiConnection: { profile: 'vk2', token: TOKEN } };
  await chrome.storage.local.set(connection);
  const ids = Array.from({ length: 8 }, (_, i) => '-1_' + (i + 1));
  const start = async (trackIds = ids) => (await api('POST', '/commands', { profile: 'vk2', action: 'track.edit', args: { trackIds, mode: 'upper' } })).id;
  const many = Array.from({ length: 30 }, (_, i) => '-1_' + (i + 1));
  page.slow = 1200;
  page.log.length = 0;
  let id = await start(many);
  // Ждём сам прогресс, а не секунды: на занятом компьютере он приходит позже.
  let seen;
  for (const end = Date.now() + 9000; Date.now() < end; await sleep(100)) {
    seen = await api('GET', '/commands/' + id);
    if (seen.progress?.done || seen.state === 'done') break;
  }
  assert.deepEqual([seen.state, seen.progress.total, seen.progress.done > 0], ['running', 30, true]);
  assert.equal((await api('GET', '/status')).profiles.vk2.running.progress.total, 30);
  await api('POST', `/commands/${id}/abandon`);
  // Пока страница доделывает начатый шаг, другая правка не начинается поверх.
  // Остановилась, если дольше двух шагов ничего не меняется.
  for (let n = -1; n !== page.log.length; await sleep(3000)) n = page.log.length;
  assert.ok(page.log.length < 30, 'отмена не остановила работу на странице');
  assert.equal((await api('GET', '/commands/' + id)).state, 'abandoned');

  // Правка из окна расширения и правка из API не идут одновременно, чтение можно.
  vm.runInContext('panelBusy = true', page.context);
  assert.match((await run('track.edit', { trackIds: ids, mode: 'upper' }, 15000, 'vk2')).error, /«Выбранное»/);
  assert.equal((await run('selection.get', {}, 15000, 'vk2')).ok, true);
  vm.runInContext('panelBusy = false', page.context);

  // Фон перезапустился посреди команды: новый находит её на странице и отдаёт результат.
  await chrome.storage.local.remove('workerApiConnection');
  await sleep(1000);
  const launch = async (host, bridge) => {
    const next = loadExtension(host, bridge);
    await next.storage.local.set(connection);
    return next;
  };
  let dead = false;
  const mortal = (...args) => (dead ? new Promise(() => {}) : fetch(...args));
  await launch(page, mortal);
  page.log.length = 0;
  id = await start();
  await sleep(3000);
  dead = true;
  const second = await launch(page);
  const recovered = await finish(id, 20000);
  assert.deepEqual([recovered.ok, recovered.value.done, page.log.length], [true, 8, 8], recovered.error);
  await second.storage.local.remove('workerApiConnection');
  await sleep(1000);

  // Команду выполняет другой Chrome с этим же профилем: чужую не трогаем. Страница пропала: ошибка, а не вечное ожидание.
  dead = false;
  await launch(page, mortal);
  id = await start();
  await sleep(2500);
  const empty = { deliver: async () => ({ missing: true }) };
  const stranger = await launch(empty);
  await sleep(2500);
  assert.equal((await api('GET', '/commands/' + id)).state, 'running');
  await stranger.storage.local.remove('workerApiConnection');
  dead = true;
  await sleep(1000);
  const late = await launch(empty, async (url, options) => {
    const response = await fetch(url, options);
    if (!url.endsWith('/extension/next')) return response;
    const reply = await response.json();
    return { ok: true, json: async () => ({ ...reply, ...(reply.blockedBy ? { silent: 99 } : {}) }) };
  });
  assert.match((await finish(id)).error, /Выполнение прервалось/);
  await late.storage.local.remove('workerApiConnection');
}

async function main() {
  await startServer();
  await Promise.all([checkMain(), checkLongCommands()]);
  console.log('Worker API checks passed');
}

async function checkMain() {
  const page = loadPage(loadBackgroundFileHandler());
  const chrome = loadExtension(page);
  await chrome.storage.local.set({ workerApiConnection: { profile: 'vk1', token: TOKEN } });

  assert.ok((await run('tools.list')).value.actions.includes('upload.submit'));
  assert.equal((await api('GET', '/status')).profiles.vk1.extensionOnline, true);

  // Файл доходит до страницы побайтно, статус пачки понятен воркеру.
  const upload = await run('upload.submit', { paths: ['трек.mp3'] });
  assert.deepEqual([upload.ok, upload.value.submitted, upload.value.rejected.length], [true, 1, 0], upload.error);
  assert.equal(page.files[0].name, 'трек.mp3');
  assert.ok(Buffer.from(await page.files[0].arrayBuffer()).equals(mp3), 'файл исказился');
  assert.equal((await run('upload.status')).value.finished, false);
  page.stored = JSON.stringify({ batchId: upload.id, rows: [{ name: 'трек.mp3', state: 'done' }, null] });
  vm.runInContext('nativeUploadTracker = null', page.context);
  const status = (await run('upload.status', { batchId: upload.id })).value;
  assert.deepEqual([status.finished, status.live], [true, false]);

  // Трекер прошлой пачки не выдаётся за успех новой.
  vm.runInContext("nativeUploadTracker = { id: 'old', workerBatchId: 'old', handedOff: true, rows: [] }", page.context);
  page.ignoreHandoff = true;
  assert.equal((await run('upload.submit', { paths: ['трек.mp3'] })).ok, false);

  // Плейлисты: список через API ВК, вторая вкладка для него не нужна.
  page.listed = [{ ownerId: -1, id: 1, title: 'А (2020) Кто-то', count: 3, plays: 7 }, { ownerId: -1, id: 2, title: 'Б' }];
  const listed = await run('playlist.list');
  assert.deepEqual(listed.value, [
    { id: '-1_1', title: 'А (2020) Кто-то', count: 3, plays: 7, artist: '', year: 2020 },
    { id: '-1_2', title: 'Б', count: null, plays: null, artist: '', year: null }], listed.error);
  assert.equal(page.job, undefined);
  // API отдало не всё или молчит: читает отдельная вкладка, открытая никуда не уходит.
  const first = { id: '-1_1', title: 'А', count: 3, accessHash: 'x' };
  page.catalog = { items: [first], expected: 1 };
  page.total = 3;
  assert.deepEqual((await run('playlist.list')).value, [{ id: '-1_1', title: 'А' }]);
  assert.deepEqual([page.job.kind, page.job.ownerId, page.backs, page.url], ['catalog', '-1', 0, 'https://vk.ru/audios-1']);
  page.listed = page.total = null;
  // Неполный список это ошибка, а не обрезанный ответ.
  page.catalog = { items: [first], expected: 2 };
  assert.match((await run('playlist.list')).error, /allowPartial/);
  assert.equal((await run('playlist.list', { allowPartial: true })).value.length, 1);
  page.scanError = 'Фоновая вкладка закрылась';
  assert.match((await run('playlist.list', { allowPartial: true })).error, /вкладка закрылась/);
  page.scanError = null;
  assert.equal(page.job.activate, true);
  await checkAutoPlaylistDuplicates();
  await checkScanTabFocus();

  // Треки: не читаются с постороннего списка; обрезанная или скрытая страница не годится.
  assert.equal((await run('playlist.tracks')).ok, false);
  page.full = ['первый', 'второй'];
  assert.deepEqual((await run('playlist.tracks', { playlistId: '-1_1' })).value, page.full);
  page.url = 'https://vk.ru/music/playlist/-1_1';
  assert.deepEqual((await run('playlist.tracks')).value, page.full);
  page.full = ['первый'];
  assert.deepEqual((await run('playlist.tracks')).value, ['со страницы']);
  page.hidden = true;
  assert.deepEqual((await run('playlist.tracks')).value, ['первый']);
  page.hidden = false;

  await checkArguments(page);
  await checkBulkCommands(page);

  // Зависшая вкладка: после abandon очередь идёт дальше.
  page.hang = 'button.list';
  const hung = await api('POST', '/commands', { profile: 'vk1', action: 'button.list' });
  const next = await api('POST', '/commands', { profile: 'vk1', action: 'tools.list' });
  await sleep(1500);
  assert.equal((await api('POST', `/commands/${hung.id}/abandon`)).status, 200);
  assert.equal((await finish(next.id)).ok, true);

  await chrome.storage.local.remove('workerApiConnection');
}

main().catch(error => { console.error(error); process.exitCode = 1; }).finally(async () => {
  server?.kill();
  await sleep(500);
  fs.rmSync(work, { recursive: true, force: true });
  process.exit();
});
