// Service worker: does all network translation (no CORS issues in content scripts)
// and caches results in chrome.storage.local.

const MAX_CONCURRENT = 3;
let active = 0;
const waiters = [];

async function withSlot(fn) {
  if (active >= MAX_CONCURRENT) await new Promise((r) => waiters.push(r));
  active++;
  try { return await fn(); } finally {
    active--;
    const next = waiters.shift();
    if (next) next();
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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

async function fetchRetry(url, init, tries = 3) {
  let lastErr;
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(url, init);
      if (res.ok) return await res.json();
      lastErr = new Error('HTTP ' + res.status);
      if (res.status !== 429 && res.status < 500) break;
    } catch (e) {
      lastErr = e;
    }
    await sleep(800 * 2 ** i);
  }
  throw lastErr;
}

// Primary: translate.googleapis.com (gtx). POST allows long text.
async function gtx(text, tl) {
  const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=${encodeURIComponent(tl)}&dt=t`;
  const data = await withSlot(() => fetchRetry(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' },
    body: 'q=' + encodeURIComponent(text),
  }));
  if (!Array.isArray(data) || !Array.isArray(data[0])) throw new Error('bad response');
  return data[0].map((s) => (s && s[0]) || '').join('');
}

// Fallback endpoint, one text per call.
async function clients5(text, tl) {
  const url = `https://clients5.google.com/translate_a/t?client=dict-chrome-ex&sl=auto&tl=${encodeURIComponent(tl)}&q=${encodeURIComponent(text)}`;
  const data = await withSlot(() => fetchRetry(url, {}, 2));
  const first = Array.isArray(data) ? data[0] : null;
  if (typeof first === 'string') return first;
  if (Array.isArray(first)) return String(first[0] ?? '');
  throw new Error('bad response');
}

async function translateOne(text, tl) {
  try { return (await gtx(text, tl)).trim(); }
  catch (e) { return (await clients5(text, tl)).trim(); }
}

// Join paragraphs with "\n" so one request covers many of them.
// If Google merges/splits lines, fall back to one request per paragraph.
async function translateChunk(texts, tl) {
  if (texts.length === 1) return [await translateOne(texts[0], tl)];
  try {
    const out = (await gtx(texts.join('\n'), tl)).split('\n');
    if (out.length === texts.length) return out.map((s) => s.trim());
  } catch (e) { /* fall through */ }
  return Promise.all(texts.map((t) => translateOne(t, tl)));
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
    if (cur.length && (len + l > 3500 || cur.length >= 40)) { chunks.push(cur); cur = []; len = 0; }
    cur.push(i); len += l + 1;
  }
  if (cur.length) chunks.push(cur);

  await Promise.all(chunks.map(async (idx) => {
    const out = await translateChunk(idx.map((i) => texts[i]), tl);
    const save = {};
    idx.forEach((i, k) => {
      result[i] = out[k];
      if (out[k]) save[keys[i]] = out[k];
    });
    await chrome.storage.local.set(save);
  }));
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
      .catch((e) => send({ ok: false, err: String(e && e.message || e) }));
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
