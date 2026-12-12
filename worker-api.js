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

  // Пока вкладка работает, спрашивает мост, не отменили ли команду. Без этого
  // зависшая вкладка останавливала всю очередь даже после abandon.
  function watchAbandon(connection, id) {
    let timer;
    let stopped = false;
    const abandoned = new Promise((_, reject) => {
      const beat = async () => {
        // Вызов API расширения не даёт сервис-воркеру уснуть, пока вкладка работает дольше 30 секунд.
        void chrome.runtime.getPlatformInfo().catch(() => {});
        try {
          const reply = await local(connection, '/extension/beat', { id });
          if (reply.abandoned) return reject(new Error('Команду отменили через abandon.'));
        } catch {}
        if (!stopped) timer = setTimeout(beat, 5000);
      };
      timer = setTimeout(beat, 5000);
    });
    return { abandoned, stop() { stopped = true; clearTimeout(timer); } };
  }

  async function execute(command, connection) {
    const { profile, token } = connection;
    const tabs = (await chrome.tabs.query({ url: ['https://vk.ru/*', 'https://vk.com/*'] }))
      .filter(tab => isMusicPage(tab.url));
    if (command.action === 'tab.list') {
      return tabs.map(tab => ({
        id: tab.id, title: tab.title, url: tab.url, active: !!tab.active, discarded: !!tab.discarded,
      }));
    }
    const tabId = command.args?.tabId;
    const live = tabs.filter(tab => !tab.discarded);
    const tab = tabId == null ? (live.length === 1 ? live[0] : null) : tabs.find(item => item.id === tabId);
    if (!tab) {
      throw new Error(!tabs.length ? 'Нет открытой вкладки музыки ВК.'
        : tabId != null ? 'Вкладка с таким tabId не найдена. Запроси tab.list.'
          : live.length ? 'Открыто несколько вкладок музыки ВК. Укажи tabId из tab.list.'
            : 'Chrome выгрузил вкладку ВК из памяти. Открой её.');
    }
    const watch = watchAbandon(connection, command.id);
    try {
      const answer = await Promise.race([
        chrome.tabs.sendMessage(tab.id, {
          type: 'VMU_WORKER_API', action: command.action, args: command.args || {},
          fileToken: token, profile, commandId: command.id,
        }).catch(error => { throw tabError(error); }),
        watch.abandoned,
      ]);
      if (!answer?.ok) throw new Error(answer?.error || 'Расширение не вернуло результат.');
      return answer.value;
    } finally {
      watch.stop();
    }
  }

  async function executeForResult(command, connection) {
    try {
      const result = { id: command.id, ok: true, value: (await execute(command, connection)) ?? null };
      if (new TextEncoder().encode(JSON.stringify(result)).length > 8 * 1024 * 1024) {
        throw new Error('Результат команды превышает 8 МБ.');
      }
      return result;
    } catch (error) {
      return { id: command.id, ok: false, error: error.message || String(error) };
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
        const { command, blockedBy } = await local(connection, '/extension/next', {});
        if (command) {
          let result = await executeForResult(command, connection);
          try {
            await chrome.storage.session.set({ [pendingKey]: result });
          } catch {
            result = { id: command.id, ok: false, error: 'Не удалось сохранить результат команды.' };
            await chrome.storage.session.set({ [pendingKey]: result });
          }
          await reportResult(connection, pendingKey, result);
        }
        await setStatus(connection.profile, blockedBy
          ? `Очередь стоит: команда ${blockedBy.slice(0, 8)} прервана. Проверь страницу и отмени её (abandon).`
          : 'API подключён.');
        if (command) continue;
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
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes[configKey]) start();
  });
  chrome.runtime.onStartup.addListener(start);
  chrome.runtime.onInstalled.addListener(start);
  start();
})();
