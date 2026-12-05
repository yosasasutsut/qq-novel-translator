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

// ---- version / update
const REPO_URL = 'https://github.com/yosasasutsut/qq-novel-translator';
$('ver').textContent = 'v' + chrome.runtime.getManifest().version;
$('openRepo').onclick = () => chrome.tabs.create({ url: REPO_URL });

function showUpdate(latest, hasUpdate) {
  $('update').style.display = hasUpdate ? '' : 'none';
  $('latest').textContent = latest || '';
}

function newerVer(a, b) {
  const pa = a.split('.').map(Number), pb = b.split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] || 0, y = pb[i] || 0;
    if (x !== y) return x > y;
  }
  return false;
}

chrome.storage.local.get('updateInfo').then(({ updateInfo }) => {
  if (updateInfo && updateInfo.latest) {
    showUpdate(updateInfo.latest, newerVer(updateInfo.latest, chrome.runtime.getManifest().version));
  }
});

$('checkUpdate').onclick = async () => {
  const btn = $('checkUpdate');
  btn.textContent = 'กำลังเช็ค…';
  const r = await chrome.runtime.sendMessage({ type: 'checkUpdate' });
  if (!r || !r.ok) { btn.textContent = 'เช็คไม่สำเร็จ ลองใหม่'; return; }
  showUpdate(r.latest, r.hasUpdate);
  btn.textContent = r.hasUpdate ? `มีเวอร์ชันใหม่ ${r.latest}` : `เป็นเวอร์ชันล่าสุดแล้ว (v${r.current})`;
};
