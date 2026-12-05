const DEFAULTS = {
  enabled: true,
  target: 'th',
  mode: 'inline',
  showOriginal: true,
  fontSize: 0,
  color: '#1a7f5a',
  apiKey: '',
  engine: 'chrome',
};

const $ = (id) => document.getElementById(id);

chrome.storage.sync.get(DEFAULTS).then((s) => {
  for (const k of Object.keys(DEFAULTS)) {
    const el = $(k);
    if (el.type === 'checkbox') el.checked = !!s[k];
    else el.value = s[k];
    el.addEventListener('change', () => {
      let v = el.type === 'checkbox' ? el.checked : el.value;
      if (k === 'fontSize') v = Math.max(0, Math.min(40, parseInt(v, 10) || 0));
      if (k === 'apiKey') v = String(v).trim();
      chrome.storage.sync.set({ [k]: v });
    });
  }
});

$('rescan').onclick = async () => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (tab) chrome.tabs.sendMessage(tab.id, { type: 'rescan' }).catch(() => {});
  window.close();
};

$('clear').onclick = async () => {
  await chrome.runtime.sendMessage({ type: 'clearCache' });
  $('clear').textContent = 'ล้างแล้ว ✓';
};
