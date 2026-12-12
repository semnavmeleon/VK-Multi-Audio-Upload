// The offscreen document owns workers. A port ties each render to its tab.
{
  const documentPath = 'audio-processing/offscreen.html';
  const documentUrl = chrome.runtime.getURL(documentPath);
  const sessions = new Map();
  let creatingDocument;

  async function ensureDocument() {
    if (!creatingDocument) {
      creatingDocument = (async () => {
        const exists = chrome.runtime.getContexts
          ? (await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'], documentUrls: [documentUrl] })).length > 0
          : (await clients.matchAll()).some(client => client.url === documentUrl);
        if (!exists) await chrome.offscreen.createDocument({
          url: documentPath, reasons: ['WORKERS'],
          justification: 'Process local audio in a WebAssembly worker',
        });
      })().finally(() => { creatingDocument = null; });
    }
    return creatingDocument;
  }

  chrome.runtime.onConnect.addListener(port => {
    if (port.name.startsWith('vmu-audio-render:')) {
      const session = sessions.get(port.name.slice('vmu-audio-render:'.length));
      if (!session || session.worker || port.sender?.url !== documentUrl) {
        port.disconnect();
        return;
      }
      session.worker = port;
      port.onMessage.addListener(message => {
        if (message.type !== 'heartbeat') session.forward(message);
      });
      port.onDisconnect.addListener(() => session.fail('Сеанс обработки в браузере завершился'));
      for (const message of session.pending.splice(0)) port.postMessage(message);
      return;
    }
    if (port.name !== 'vmu-audio-proc') return;
    if (!port.sender?.tab || !/^https:\/\/(?:vk\.ru|vk\.com)\//.test(port.sender.url || '')) {
      port.disconnect();
      return;
    }
    const id = crypto.randomUUID();
    const session = {
      worker: null,
      pending: [],
      forward(message) {
        if (sessions.has(id)) port.postMessage(message);
      },
      fail(message) {
        session.forward({ type: 'error', message });
        close();
      },
    };
    function close() {
      if (!sessions.delete(id)) return;
      session.worker?.disconnect();
      port.disconnect();
    }
    sessions.set(id, session);
    port.onDisconnect.addListener(close);
    port.onMessage.addListener(message => {
      if (session.worker) session.worker.postMessage(message);
      else if (session.pending.length < 2) session.pending.push(message);
      else session.fail('Нарушена последовательность запуска обработки');
    });
    void ensureDocument()
      .then(() => sessions.has(id) && chrome.runtime.sendMessage({ type: 'VMU_AUDIO_OPEN_RENDER', id }))
      .then(response => { if (sessions.has(id) && !response?.ok) session.fail('Не удалось открыть обработчик аудио'); })
      .catch(error => session.fail(error.message));
  });
}
