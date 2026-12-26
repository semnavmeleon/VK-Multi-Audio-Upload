// Upload journal on reuploadunder.ru (bot/vmu-uploads.php): which track of a
// community was uploaded when and in which group. The key lives only here, in
// the service worker's storage; the page never gets it back — content.js can
// save, replace or forget a key typed in by the user and ask for journal
// calls, nothing else. Keys are issued only in the site's admin.
(() => {
  const CONFIG_KEY = 'vmu_upload_journal_cfg_v1';
  const ENDPOINT = 'https://reuploadunder.ru/bot/vmu-uploads.php';
  const KEY_RE = /^[A-Za-z0-9_-]{32,128}$/;
  const CALLS = new Set(['ping', 'record', 'list']);

  function fromVkTab(sender) {
    if (sender.id !== chrome.runtime.id || !sender.tab || !sender.url) return false;
    try {
      const host = new URL(sender.url).hostname;
      return host === 'vk.ru' || host === 'vk.com';
    } catch { return false; }
  }

  async function readKey() {
    const { [CONFIG_KEY]: cfg } = await chrome.storage.local.get(CONFIG_KEY);
    return typeof cfg?.token === 'string' && KEY_RE.test(cfg.token) ? cfg.token : null;
  }

  async function call(action, body) {
    const token = await readKey();
    if (!token) return { ok: false, error: 'not_configured' };
    let res;
    try {
      res = await fetch(`${ENDPOINT}?action=${action}`, {
        method: 'POST',
        cache: 'no-store',
        credentials: 'omit',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify(body || {}),
        signal: AbortSignal.timeout(30000),
      });
    } catch (err) {
      return { ok: false, error: 'network', detail: String(err?.message || err) };
    }
    let data = null;
    try { data = await res.json(); } catch {}
    if (!res.ok || !data?.ok) {
      return { ok: false, status: res.status, error: data?.error || (res.status === 429 ? 'rate_limited' : `http_${res.status}`) };
    }
    return { ok: true, value: data };
  }

  async function handle(message) {
    switch (message.action) {
      case 'get':
        return { ok: true, value: { configured: !!(await readKey()) } };
      case 'save': {
        const token = typeof message.token === 'string' ? message.token.trim() : '';
        if (!KEY_RE.test(token)) return { ok: false, error: 'bad_key' };
        await chrome.storage.local.set({ [CONFIG_KEY]: { token } });
        return { ok: true, value: { configured: true } };
      }
      case 'clear':
        await chrome.storage.local.remove(CONFIG_KEY);
        return { ok: true, value: { configured: false } };
      case 'call':
        if (!CALLS.has(message.call)) return { ok: false, error: 'bad_call' };
        return call(message.call, message.body);
      default:
        return { ok: false, error: 'bad_action' };
    }
  }

  chrome.runtime.onMessage.addListener((message, sender, reply) => {
    if (message?.type !== 'VMU_UPLOAD_JOURNAL' || !fromVkTab(sender)) return;
    handle(message).then(reply, err => reply({ ok: false, error: String(err?.message || err) }));
    return true;
  });
})();
