// Service worker: does all network translation (no CORS issues in content scripts)
// and caches results in chrome.storage.local.
//
// Google's free endpoint answers HTTP 429 when it gets too many requests.
// So: one request at a time, a gap between requests, and a global cooldown
// after a 429 (no retry storm).

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class RateLimited extends Error {
  constructor(wait) { super('rate limited'); this.wait = wait; }
}

const MIN_GAP = 700;            // ms between requests to the free endpoint
let lastRequest = 0;
let cooldownUntil = 0;
let strikes = 0;
let chain = Promise.resolve();

// Serialize requests and keep a gap between them.
function throttled(fn) {
  const run = chain.then(async () => {
    const now = Date.now();
    if (now < cooldownUntil) throw new RateLimited(cooldownUntil - now);
    const wait = lastRequest + MIN_GAP - now;
    if (wait > 0) await sleep(wait);
    lastRequest = Date.now();
    return fn();
  });
  chain = run.catch(() => {});
  return run;
}

function hitLimit() {
  strikes = Math.min(strikes + 1, 5);
  const wait = 60000 * 2 ** (strikes - 1);        // 1, 2, 4, 8, 16 min
  cooldownUntil = Date.now() + wait;
  throw new RateLimited(wait);
}

function hash(str) {
  // cyrb53
  let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}
const cacheKey = (tl, t) => `c:${tl}:${hash(t)}:${t.length}`;

// Free endpoint (translate.googleapis.com, client=gtx). POST allows long text.
async function gtx(text, tl) {
  const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=${encodeURIComponent(tl)}&dt=t`;
  const data = await throttled(async () => {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' },
      body: 'q=' + encodeURIComponent(text),
    });
    if (res.status === 429) hitLimit();
    if (!res.ok) throw new Error('HTTP ' + res.status);
    strikes = 0;
    return res.json();
  });
  if (!Array.isArray(data) || !Array.isArray(data[0])) throw new Error('bad response');
  return data[0].map((s) => (s && s[0]) || '').join('');
}

// Join paragraphs with "\n" so one request covers many of them.
// If Google merges or splits lines, split the chunk in two and try again
// (a few extra requests, never one request per paragraph).
async function translateFree(texts, tl) {
  if (texts.length === 1) return [(await gtx(texts[0], tl)).trim()];
  const out = (await gtx(texts.join('\n'), tl)).split('\n');
  if (out.length === texts.length) return out.map((s) => s.trim());
  const mid = Math.ceil(texts.length / 2);
  return [...await translateFree(texts.slice(0, mid), tl), ...await translateFree(texts.slice(mid), tl)];
}

// Official Google Cloud Translation API (v2), used when the user sets a key.
async function translateCloud(texts, tl, key) {
  const res = await fetch(`https://translation.googleapis.com/language/translate/v2?key=${encodeURIComponent(key)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ q: texts, target: tl, format: 'text' }),
  });
  if (res.status === 429) throw new RateLimited(30000);
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error((data && data.error && data.error.message) || 'HTTP ' + res.status);
  return data.data.translations.map((t) => t.translatedText.trim());
}

async function translateChunk(texts, tl) {
  const { apiKey = '' } = await chrome.storage.sync.get('apiKey');
  return apiKey.trim() ? translateCloud(texts, tl, apiKey.trim()) : translateFree(texts, tl);
}

async function translateBatch(texts, tl) {
  const keys = texts.map((t) => cacheKey(tl, t));
  const cached = await chrome.storage.local.get(keys);
  const result = texts.map((t, i) => cached[keys[i]]);

  const missing = [];
  texts.forEach((t, i) => { if (result[i] == null) missing.push(i); });

  // chunk by size
  const chunks = [];
  let cur = [], len = 0;
  for (const i of missing) {
    const l = texts[i].length;
    if (cur.length && (len + l > 4500 || cur.length >= 120)) { chunks.push(cur); cur = []; len = 0; }
    cur.push(i); len += l + 1;
  }
  if (cur.length) chunks.push(cur);

  for (const idx of chunks) {
    const out = await translateChunk(idx.map((i) => texts[i]), tl);
    const save = {};
    idx.forEach((i, k) => {
      result[i] = out[k];
      if (out[k]) save[keys[i]] = out[k];
    });
    await chrome.storage.local.set(save);
  }
  return result;
}

// Re-fetch a site font that failed to load in the page (only font hosts we know).
async function fetchFontB64(url) {
  const u = new URL(url);
  if (!/(^|\.)(qidian\.com|qq\.com|yuewen\.com)$/.test(u.hostname)) throw new Error('host not allowed');
  const res = await fetch(u.href);
  if (!res.ok) throw new Error('HTTP ' + res.status);
  const bytes = new Uint8Array(await res.arrayBuffer());
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

chrome.runtime.onMessage.addListener((msg, _sender, send) => {
  if (msg && msg.type === 'translate') {
    translateBatch(msg.texts, msg.tl || 'th')
      .then((r) => send({ ok: true, r }))
      .catch((e) => send({ ok: false, err: String(e && e.message || e), wait: e instanceof RateLimited ? e.wait : 0 }));
    return true;
  }
  if (msg && msg.type === 'fetchFont') {
    fetchFontB64(msg.url)
      .then((b64) => send({ ok: true, b64 }))
      .catch((e) => send({ ok: false, err: String(e && e.message || e) }));
    return true;
  }
  if (msg && msg.type === 'clearCache') {
    chrome.storage.local.clear().then(() => send({ ok: true }));
    return true;
  }
});

chrome.commands.onCommand.addListener(async (cmd) => {
  if (cmd !== 'toggle-translate') return;
  const { enabled = true } = await chrome.storage.sync.get('enabled');
  await chrome.storage.sync.set({ enabled: !enabled });
});

// ------------------------------------------------------------ update check
// Unpacked extensions never update themselves. Once a day we compare our
// version with manifest.json on GitHub and show "NEW" on the icon.
const REPO = 'yosasasutsut/qq-novel-translator';
const REMOTE_MANIFEST = `https://raw.githubusercontent.com/${REPO}/main/manifest.json`;

function newer(a, b) { // true if version a > b
  const pa = a.split('.').map(Number), pb = b.split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] || 0, y = pb[i] || 0;
    if (x !== y) return x > y;
  }
  return false;
}

async function showBadge(latest) {
  const current = chrome.runtime.getManifest().version;
  const has = !!latest && newer(latest, current);
  await chrome.action.setBadgeText({ text: has ? 'NEW' : '' });
  if (has) await chrome.action.setBadgeBackgroundColor({ color: '#d33' });
  await chrome.action.setTitle({ title: has ? `QQ Novel Translator — มีเวอร์ชันใหม่ ${latest}` : 'QQ Novel Translator' });
  return has;
}

async function checkUpdate() {
  const current = chrome.runtime.getManifest().version;
  const res = await fetch(REMOTE_MANIFEST, { cache: 'no-store' });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  const latest = String((await res.json()).version || '');
  await chrome.storage.local.set({ updateInfo: { latest, checkedAt: Date.now() } });
  const hasUpdate = await showBadge(latest);
  return { current, latest, hasUpdate, repo: `https://github.com/${REPO}` };
}

chrome.runtime.onInstalled.addListener(() => {
  chrome.alarms.create('update-check', { periodInMinutes: 24 * 60, delayInMinutes: 1 });
  checkUpdate().catch(() => {});
});
chrome.runtime.onStartup.addListener(() => { checkUpdate().catch(() => {}); });
chrome.alarms.onAlarm.addListener((a) => { if (a.name === 'update-check') checkUpdate().catch(() => {}); });

// keep the badge after the service worker restarts
chrome.storage.local.get('updateInfo').then(({ updateInfo }) => showBadge(updateInfo && updateInfo.latest));

chrome.runtime.onMessage.addListener((msg, _sender, send) => {
  if (msg && msg.type === 'checkUpdate') {
    checkUpdate()
      .then((r) => send({ ok: true, ...r }))
      .catch((e) => send({ ok: false, err: String(e && e.message || e), current: chrome.runtime.getManifest().version }));
    return true;
  }
});
