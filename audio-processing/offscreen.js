chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (message.type !== 'VMU_AUDIO_OPEN_RENDER' || sender.tab || sender.id !== chrome.runtime.id) return;
  const port = chrome.runtime.connect({ name: 'vmu-audio-render:' + message.id });
  const worker = new Worker('render-worker.js');
  const heartbeat = setInterval(() => port.postMessage({ type: 'heartbeat' }), 15000);
  port.onMessage.addListener(value => {
    if (value.type === 'cancel') {
      worker.terminate();
      port.postMessage({ type: 'cancelled' });
    } else {
      worker.postMessage(value);
    }
  });
  port.onDisconnect.addListener(() => {
    clearInterval(heartbeat);
    worker.terminate();
  });
  worker.onmessage = event => port.postMessage(event.data);
  worker.onerror = event => {
    port.postMessage({ type: 'error', message: event.message || 'Ошибка браузерного движка' });
    worker.terminate();
  };
  reply({ ok: true });
});
