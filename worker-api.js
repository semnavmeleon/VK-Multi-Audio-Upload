'use strict';

(() => {
  const configKey = 'workerApiConnection';
  const statusKey = 'workerApiStatus';
  const alarmName = 'worker-api';
  const origin = 'http://127.0.0.1:8765';
  let running = false;
  let lastStatus;

  function isMusicPage(address) {
    try {
      const url = new URL(address);
      return url.protocol === 'https:' && ['vk.ru', 'vk.com'].includes(url.hostname)
        && /^\/(?:audio(?:s(?:-?\d+)?|Default)?|music)(?:\/|$)/.test(url.pathname);
    } catch {
      return false;
    }
  }

  async function local({ profile, token }, path, body) {
    const response = await fetch(origin + path, {
      headers: {
        Authorization: 'Bearer ' + token,
        'X-VMU-Profile': profile,
        'Content-Type': 'application/json',
      },
      method: 'POST',
      body: JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) {
      const error = new Error('HTTP ' + response.status);
      error.status = response.status;
      throw error;
    }
    return response.json();
  }

  function tabError(error) {
    const message = error?.message || String(error);
    if (/Receiving end does not exist/i.test(message)) {
      return new Error('Вкладка ВК не отвечает. Обнови её (F5) и повтори команду.');
    }
    if (/message (?:port|channel) closed/i.test(message)) {
      return new Error('Вкладка перезагрузилась или закрылась во время команды. Проверь результат на странице.');
    }
    return error;
  }

  // Держит связь с мостом, пока команда работает: отдаёт прогресс и узнаёт об
  // отмене. От вкладки не зависит, поэтому зависшая вкладка не держит очередь.
  function watchCommand(connection, id) {
    let timer;
    let stopped = false;
    const watch = {
      progress: null,
      cancelled: new Promise((_, reject) => {
        const beat = async () => {
          // Вызов API расширения не даёт сервис-воркеру уснуть, пока вкладка работает дольше 30 секунд.
          void chrome.runtime.getPlatformInfo().catch(() => {});
          try {
            const reply = await local(connection, '/extension/beat', { id, progress: watch.progress });
            if (reply.abandoned) return reject(Object.assign(new Error('Команду отменили через abandon.'), { abandoned: true }));
          } catch {}
          if (!stopped) timer = setTimeout(beat, 2000);
        };
        timer = setTimeout(beat, 2000);
      }),
      stop() { stopped = true; clearTimeout(timer); },
    };
    watch.cancelled.catch(() => {});
    return watch;
  }

  const musicTabs = async () => (await chrome.tabs.query({ url: ['https://vk.ru/*', 'https://vk.com/*'] }))
    .filter(tab => isMusicPage(tab.url));
  const askJob = (tabId, commandId, stop = false) => chrome.tabs.sendMessage(tabId, { type: 'VMU_WORKER_JOB', commandId, stop });
  const within = (promise, ms) => Promise.race([promise, new Promise(resolve => setTimeout(resolve, ms, null))]);

  // Команда живёт на странице, а фон спрашивает, как у неё дела. `first`: первый ответ страницы.
  async function followJob(tabId, connection, commandId, first) {
    const watch = watchCommand(connection, commandId);
    try {
      for (let ask = first; ; ask = askJob(tabId, commandId)) {
        const answer = await Promise.race([
          // Страница уже отвечала, а теперь её нет: вкладку перезагрузили или закрыли.
          ask.catch(error => { if (ask === first) throw tabError(error); return { missing: true }; }), watch.cancelled,
        ]);
        if (answer?.missing) throw tabError(new Error('message port closed'));
        if (!answer?.pending) {
          if (answer?.ok) return answer.value;
          throw Object.assign(new Error(answer?.error || 'Расширение не вернуло результат.'), { code: answer?.code });
        }
        watch.progress = answer.progress;
        await Promise.race([new Promise(resolve => setTimeout(resolve, 1000)), watch.cancelled]);
      }
    } catch (error) {
      // Отмена останавливает и саму работу на странице: начатый шаг она доводит до конца.
      if (error.abandoned) void askJob(tabId, commandId, true).catch(() => {});
      throw error;
    } finally {
      watch.stop();
    }
  }

  async function openTab({ url, active = false }) {
    if (!isMusicPage(url)) throw new Error('url: страница музыки на vk.ru или vk.com.');
    const tab = await chrome.tabs.create({ url, active });
    for (let i = 0; i < 40; i++) {
      await new Promise(resolve => setTimeout(resolve, 500));
      if (await within(askJob(tab.id, 'ready').catch(() => null), 2000)) return describeTab(await chrome.tabs.get(tab.id));
    }
    throw new Error(`Вкладка ${tab.id} открылась, но расширение на ней не ответило за 20 секунд. Проверь вход в ВК.`);
  }

  const describeTab = tab => ({ id: tab.id, title: tab.title, url: tab.url, active: !!tab.active, discarded: !!tab.discarded });

  // Эти команды выполняет сам фон: страница для них не нужна.
  const OWN_ARGS = { 'tab.list': [], 'tab.open': ['url', 'active'], 'tab.activate': [] };

  async function execute(command, connection) {
    const { profile, token } = connection;
    const args = command.args || {};
    const extra = OWN_ARGS[command.action] && Object.keys(args).filter(name => name !== 'tabId' && !OWN_ARGS[command.action].includes(name));
    if (extra?.length) throw new Error('Неизвестные аргументы: ' + extra.join(', ') + '.');
    if (command.action === 'tab.open') return openTab(args);
    const tabs = await musicTabs();
    if (command.action === 'tab.list') return tabs.map(describeTab);
    const tabId = args.tabId;
    const live = tabs.filter(tab => !tab.discarded);
    const tab = tabId == null ? (live.length === 1 ? live[0] : null) : tabs.find(item => item.id === tabId);
    if (!tab) {
      throw new Error(!tabs.length ? 'Нет открытой вкладки музыки ВК. Её откроет tab.open.'
        : tabId != null ? 'Вкладка с таким tabId не найдена. Запроси tab.list.'
          : live.length ? 'Открыто несколько вкладок музыки ВК. Укажи tabId из tab.list.'
            : 'Chrome выгрузил вкладку ВК из памяти. Вызови tab.activate с её tabId.');
    }
    if (command.action === 'tab.activate') {
      await chrome.tabs.update(tab.id, { active: true });
      await chrome.windows.update(tab.windowId, { focused: true });
      return describeTab(await chrome.tabs.get(tab.id));
    }
    return followJob(tab.id, connection, command.id, chrome.tabs.sendMessage(tab.id, {
      type: 'VMU_WORKER_API', action: command.action, args, fileToken: token, profile, commandId: command.id,
    }));
  }

  // Фон перезапустился посреди команды, а страница её продолжает: находим её там
  // и дожидаемся. Возвращает null, пока неясно, жива ли команда.
  async function recover(id, silent, connection) {
    let unsure = false;
    for (const tab of await musicTabs()) {
      if (tab.discarded) continue;
      const answer = await within(askJob(tab.id, id).catch(() => ({ missing: true })), 5000);
      if (!answer) unsure = true;
      else if (!answer.missing) return () => followJob(tab.id, connection, id, Promise.resolve(answer));
    }
    // Недавняя связь значит, что команду выполняет другой Chrome с этим же профилем.
    if (unsure || !(silent > 15)) return null;
    return async () => { throw new Error('Выполнение прервалось: вкладка или Chrome закрылись во время команды. Проверь результат на странице.'); };
  }

  async function executeForResult(id, work) {
    try {
      const result = { id, ok: true, value: (await work()) ?? null };
      if (new TextEncoder().encode(JSON.stringify(result)).length > 8 * 1024 * 1024) {
        throw new Error('Команда выполнена, но её результат больше 8 МБ. Запроси меньше данных.');
      }
      return result;
    } catch (error) {
      return { id, ok: false, error: error.message || String(error), ...(error.code ? { code: error.code } : {}) };
    }
  }

  async function reportResult(connection, pendingKey, result) {
    try {
      await local(connection, '/extension/result', result);
    } catch (error) {
      // Брокер отклонил устаревший результат. Следующие команды можно принимать.
      if (error.status !== 409) throw error;
    }
    await chrome.storage.session.remove(pendingKey);
  }

  function describeError(error) {
    if (error.status === 401) return 'ключ не совпадает с ключом моста.';
    if (error.status) return error.message;
    // fetch бросает TypeError, когда порт никто не слушает.
    if (error.name === 'TypeError' || error.name === 'TimeoutError') {
      return 'мост на 127.0.0.1:8765 не запущен.';
    }
    return error.message;
  }

  async function setStatus(profile, message) {
    if (lastStatus?.profile === profile && lastStatus?.message === message) return;
    const status = { profile, message };
    await chrome.storage.session.set({ [statusKey]: status });
    lastStatus = status;
  }

  async function poll() {
    while (true) {
      const { [configKey]: connection } = await chrome.storage.local.get(configKey);
      if (!connection) {
        await chrome.alarms.clear(alarmName);
        await setStatus(null, 'API отключён.');
        return;
      }
      if (!(await chrome.alarms.get(alarmName))) {
        await chrome.alarms.create(alarmName, { periodInMinutes: 1 });
      }
      const pendingKey = 'workerApiResult:' + connection.profile;
      let delay = 750;
      try {
        const { [pendingKey]: pending } = await chrome.storage.session.get(pendingKey);
        if (pending) await reportResult(connection, pendingKey, pending);
        const { command, blockedBy, silent } = await local(connection, '/extension/next', {});
        const work = command ? () => execute(command, connection) : blockedBy ? await recover(blockedBy, silent, connection) : null;
        if (work) {
          const id = command?.id || blockedBy;
          let result = await executeForResult(id, work);
          try {
            await chrome.storage.session.set({ [pendingKey]: result });
          } catch {
            result = { id, ok: false, error: 'Команда выполнена, но её результат не удалось сохранить.' };
            await chrome.storage.session.set({ [pendingKey]: result });
          }
          await reportResult(connection, pendingKey, result);
        }
        await setStatus(connection.profile, blockedBy && !work
          ? `Очередь ждёт команду ${blockedBy.slice(0, 8)}: её выполняет другой Chrome или зависшая вкладка.`
          : 'API подключён.');
        if (work) continue;
      } catch (error) {
        await setStatus(connection.profile, 'Связь с воркером недоступна · ' + describeError(error));
        delay = 5000;
      }
      await new Promise(resolve => setTimeout(resolve, delay));
    }
  }

  function start() {
    if (running) return;
    running = true;
    void poll().catch(error => console.warn('[vmu] worker API:', error.message)).finally(() => {
      running = false;
      // Настройка могла измениться между чтением пустого профиля и выходом из poll().
      void chrome.storage.local.get(configKey).then(async settings => {
        if (settings[configKey] && !(await chrome.alarms.get(alarmName))) start();
      }).catch(() => {});
    });
  }

  chrome.alarms.onAlarm.addListener(alarm => {
    if (alarm.name === alarmName) start();
  });
  async function settings(message) {
    if (message.action === 'save') {
      const { [configKey]: previous } = await chrome.storage.local.get(configKey);
      const profile = message.profile;
      const token = message.token ?? previous?.token;
      if (typeof profile !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(profile)
          || typeof token !== 'string' || !/^[A-Za-z0-9_-]{32,128}$/.test(token)) {
        throw new Error('Проверь профиль и ключ API.');
      }
      await chrome.storage.local.set({ [configKey]: { profile, token } });
      return { profile };
    }
    if (message.action === 'disconnect') {
      await chrome.storage.local.remove(configKey);
      return { profile: null };
    }
    const { [configKey]: connection } = await chrome.storage.local.get(configKey);
    const { [statusKey]: current } = await chrome.storage.session.get(statusKey);
    const profile = connection?.profile ?? null;
    return { profile, message: current?.profile === profile ? current.message : undefined };
  }

  chrome.runtime.onMessage.addListener((message, sender, reply) => {
    if (message?.type !== 'VMU_WORKER_SETTINGS' || sender.id !== chrome.runtime.id || !sender.tab
        || !isMusicPage(sender.url) || !['get', 'save', 'disconnect'].includes(message.action)) return;
    settings(message).then(value => reply({ ok: true, value }),
      error => reply({ ok: false, error: error.message }));
    return true;
  });
  // «Автомэшапы»: страница говорит с мостом сама, не дожидаясь команд воркера.
  // Ошибка с away: мост недоступен, повторять по одному треку незачем.
  async function mash({ action, body }) {
    const { [configKey]: connection } = await chrome.storage.local.get(configKey);
    const away = text => Object.assign(new Error(text), { away: true });
    if (!connection) throw away('Подключи мост в настройках, раздел «API воркера»');
    const call = (path, init) => fetch(origin + path, {
      redirect: 'error', signal: AbortSignal.timeout(30000), ...init,
      headers: { Authorization: 'Bearer ' + connection.token, 'X-VMU-Profile': connection.profile, ...init.headers },
    }).catch(error => { throw away('Нет связи с мостом: ' + describeError(error)); });
    let response;
    if (action === 'file') {
      const { owner, pair, way, start } = body;
      if (!/^-?\d{1,20}$/.test(owner) || ![pair, way, start].every(Number.isSafeInteger)) throw new Error('Некорректный адрес файла.');
      response = await call(`/extension/mash/file/${owner}/${pair}/${way}`, { headers: { Range: `bytes=${start}-${start + 512 * 1024 - 1}` } });
      const range = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(response.headers.get('Content-Range') || '');
      if (response.status !== 206 || Number(range?.[1]) !== start) throw new Error('Готовый мэшап не читается: HTTP ' + response.status);
      const bytes = new Uint8Array(await response.arrayBuffer());
      let binary = '';
      for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
      return { base64: btoa(binary), total: Number(range[3]) };
    }
    if (action === 'source') {
      const { base64, ...query } = body;
      response = await call('/extension/mash/source?' + new URLSearchParams(query), {
        method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: Uint8Array.from(atob(base64), c => c.charCodeAt(0)),
      });
    } else {
      response = await call('/extension/mash/' + action, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    }
    if (response.ok) return response.json();
    if (response.status === 401) throw away('Ключ не совпадает с ключом моста');
    const reply = await response.json().catch(() => ({}));
    if (response.status === 404) throw away('Мост старый: перезапусти его');
    throw new Error(response.status === 409 ? reply.error : `Мост отказал: ${reply.detail || reply.error || response.status}`);
  }

  chrome.runtime.onMessage.addListener((message, sender, reply) => {
    if (message?.type !== 'VMU_MASH' || sender.id !== chrome.runtime.id || !sender.tab || !isMusicPage(sender.url)
        || !['view', 'new', 'source', 'start', 'stop', 'drop', 'taken', 'file'].includes(message.action)) return;
    mash(message).then(value => reply({ ok: true, value }), error => reply({ ok: false, error: error.message, away: !!error.away }));
    return true;
  });
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes[configKey]) start();
  });
  chrome.runtime.onStartup.addListener(start);
  chrome.runtime.onInstalled.addListener(start);
  start();
})();
