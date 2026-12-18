// Isolated-world content script.
// Design goals (why Google Translate fails on these sites):
//  * Never rewrite the page's own text nodes. Frameworks (Vue/React) fight
//    with that and re-render in a loop -> flicker. We only ADD our own
//    <qqtr-t> elements next to paragraphs, or show text in a side panel.
//  * Ignore our own DOM changes in the MutationObserver (no feedback loop).
//  * Canvas readers: read the text captured by inject-main.js.
(() => {
  if (window.__qqtrContent) return;
  window.__qqtrContent = true;

  const DEFAULTS = {
    enabled: true,
    target: 'th',
    mode: 'inline',      // inline | replace | panel
    showOriginal: true,  // in panel
    fontSize: 0,         // 0 = same as page
    color: '#1a7f5a',
    engine: 'chrome',    // chrome (built-in, on device) | google (online)
  };

  const CJK = /[㐀-鿿豈-﫿]/;
  const TAG = 'qqtr-t';
  const HOST_ID = 'qqtr-panel-host';
  const MAXLEN = 2500;
  const SKIP = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEXTAREA', 'INPUT', 'SELECT', 'OPTION',
    'CODE', 'PRE', 'SVG', 'CANVAS', 'IFRAME', 'TEMPLATE', TAG.toUpperCase()]);
  const INLINE = new Set(['inline', 'inline-block', 'contents', 'ruby', 'ruby-text', 'inline-flex', 'inline-grid']);
  const APPEND_INSIDE = new Set(['LI', 'TD', 'TH', 'DT', 'DD', 'BODY']);
  // Containers whose text is font-encrypted (xiaoshuo.qq.com / book.qq.com readers).
  const ENC_SEL = '.font-encrypt';

  let S = { ...DEFAULTS };
  let alive = true;

  const norm = (s) => s.replace(/\s+/g, ' ').trim();

  // ---------------------------------------------------------------- style
  function ensureStyle() {
    let st = document.getElementById('qqtr-style');
    if (!st) {
      st = document.createElement('style');
      st.id = 'qqtr-style';
      (document.head || document.documentElement).appendChild(st);
    }
    st.textContent = `
${TAG}{display:block!important;color:${S.color}!important;margin:.2em 0 .9em!important;padding:0!important;
  line-height:1.8!important;text-indent:0!important;white-space:normal!important;
  font-family:"Sarabun","Noto Sans Thai","Leelawadee UI","Segoe UI",Tahoma,sans-serif!important;
  ${S.fontSize ? `font-size:${S.fontSize}px!important;` : ''}}
[data-qqtr-hide]{display:none!important}
[data-qqtr-seghide],[data-qqtr-seghide] :not(${TAG}){font-size:0!important}
`;
  }

  // ---------------------------------------------------------- DOM units
  // display of an element, cached. 'hide' = not visible text (none / font-size 0 decoy).
  const displayCache = new WeakMap();
  function displayOf(el) {
    let d = displayCache.get(el);
    if (d === undefined) {
      const cs = getComputedStyle(el);
      d = cs.display;
      if (d === 'none' || cs.visibility === 'hidden' || parseFloat(cs.fontSize) < 1) d = 'hide';
      displayCache.set(el, d);
    }
    return d;
  }
  function nearestBlock(el) {
    while (el && el !== document.documentElement) {
      const d = displayOf(el);
      if (d === 'hide') return null;
      // flex/grid items are "blocks" only for layout; the paragraph is the container
      const p = el.parentElement;
      const pd = p ? displayOf(p) : '';
      const inFlex = pd.includes('flex') || pd.includes('grid');
      if (!INLINE.has(d) && !inFlex) return el;
      el = p;
    }
    return null;
  }

  function collectUnits() {
    const out = [];
    if (!document.body) return out;
    let cur = null;
    const close = () => {
      if (!cur) return;
      const src = norm(cur.parts.join(''));
      if (src && CJK.test(src) && src.length <= MAXLEN) { cur.src = src; out.push(cur); }
      cur = null;
    };
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
      acceptNode(n) {
        if (n.nodeType === 1) {
          if (SKIP.has(n.tagName.toUpperCase()) || n.id === HOST_ID || n.isContentEditable) return NodeFilter.FILTER_REJECT;
          if (n.matches(ENC_SEL)) return NodeFilter.FILTER_REJECT; // handled by the decoder
          return n.tagName === 'BR' ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP;
        }
        return n.data.trim() ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP;
      },
    });
    let n;
    while ((n = walker.nextNode())) {
      if (n.nodeType === 1) { close(); continue; } // <br>
      const b = nearestBlock(n.parentElement);
      if (!b) { close(); continue; }
      if (!cur || cur.block !== b) { close(); cur = { block: b, nodes: [], parts: [] }; }
      cur.nodes.push(n);
      cur.parts.push(n.data);
    }
    close();

    // A unit is "whole" when it is the only text of its block and the block
    // has no nested block with text. Then the translation goes after the block.
    const count = new Map();
    for (const u of out) count.set(u.block, (count.get(u.block) || 0) + 1);
    const nested = new Set();
    for (const b of count.keys()) {
      for (let p = b.parentElement; p && p !== document.documentElement; p = p.parentElement) {
        if (count.has(p)) nested.add(p);
      }
    }
    for (const u of out) u.whole = count.get(u.block) === 1 && !nested.has(u.block);
    return out;
  }

  // records
  const domRecs = new Map();   // key (element|text node) -> rec
  let domOrder = [];
  const memCache = new Map();  // src -> translation (current target only)

  function scanDom() {
    if (!alive || !S.enabled) return;
    const units = collectUnits();
    const seen = new Set();
    const order = [];
    for (const u of units) {
      const key = u.whole ? u.block : u.nodes[0];
      let rec = domRecs.get(key);
      if (rec && rec.src !== u.src) {
        if (rec.el) rec.el.remove();
        rec = null;
      }
      if (!rec) {
        rec = { kind: 'dom', src: u.src, tr: memCache.get(u.src) || null, el: null };
        domRecs.set(key, rec);
      }
      rec.block = u.block;
      rec.whole = u.whole;
      rec.last = u.nodes[u.nodes.length - 1];
      if (!rec.fs) rec.fs = blockFontSize(u.block);
      seen.add(key);
      order.push(rec);
      if (rec.tr) placeDom(rec); else enqueue(rec);
    }
    scanEncrypted(seen, order);
    for (const [k, rec] of domRecs) {
      if (!seen.has(k)) { if (rec.el) rec.el.remove(); queue.delete(rec); domRecs.delete(k); }
    }
    order.sort((a, b) => (a.block === b.block ? 0
      : a.block.compareDocumentPosition(b.block) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1));
    domOrder = order;
    if (S.mode === 'panel') schedulePanel();
  }

  // --------------------------------------------------- encrypted font text
  // Text as the user sees it: CSS `order` in flex rows, ::before/::after
  // content, and no hidden decoys (font-size 0, display none).
  function pseudoText(el, which) {
    const cs = getComputedStyle(el, which);
    if (parseFloat(cs.fontSize) < 1) return '';
    const m = /^"([\s\S]*)"$/.exec(cs.content || '');
    return m ? m[1].replace(/\\([0-9a-fA-F]{1,6} ?)/g, (_, h) => String.fromCodePoint(parseInt(h, 16))).replace(/\\(.)/g, '$1') : '';
  }
  function visibleText(el) {
    if (el.localName === TAG) return '';
    const d = displayOf(el);
    if (d === 'hide') return '';
    let kids = [...el.childNodes];
    if (d.includes('flex') || d.includes('grid')) {
      kids = kids.map((k, i) => [k, i, k.nodeType === 1 ? +getComputedStyle(k).order || 0 : 0])
        .sort((a, b) => a[2] - b[2] || a[1] - b[1]).map((x) => x[0]);
    }
    let s = pseudoText(el, '::before');
    for (const k of kids) {
      if (k.nodeType === 3) s += k.data;
      else if (k.nodeType === 1) s += visibleText(k);
    }
    // Decoy: `x::first-letter { font-size: 0 }` hides the element's own char
    // and `x::after { content: "real" }` shows the real one.
    if (!INLINE.has(d) && firstLetterHidden(el)) s = stripFirstLetter(s);
    return s + pseudoText(el, '::after');
  }
  function firstLetterHidden(el) {
    return parseFloat(getComputedStyle(el, '::first-letter').fontSize) < 1;
  }
  // CSS first letter: leading punctuation + one character (+ punctuation right after it).
  function stripFirstLetter(s) {
    return s.replace(/^(\s*)[\p{P}]*[^\s\p{P}]?[\p{P}]*/u, '$1');
  }

  function fontFaceKey() {
    let key = '';
    for (const ss of document.styleSheets) {
      let rules;
      try { rules = ss.cssRules; } catch (e) { continue; }
      for (const r of rules) if (r.type === 5) key += r.style.fontFamily + r.style.getPropertyValue('src').slice(0, 120);
    }
    return key;
  }

  const storageAdapter = {
    get: (k) => chrome.storage.local.get(k).then((o) => o[k]),
    set: (k, v) => chrome.storage.local.set({ [k]: v }),
  };
  let decoding = false, decodeAgain = false;

  function scanEncrypted(seen, order) {
    const D = globalThis.QQTRDecoder;
    if (!D) return;
    let need = false;
    for (const box of document.querySelectorAll(ENC_SEL)) {
      for (const p of box.children) {
        if (p.localName === TAG || displayOf(p) === 'hide') continue;
        const raw = visibleText(p);
        if (!D.CJK_RE.test(raw)) continue;
        let rec = domRecs.get(p);
        if (rec && rec.raw !== raw) { if (rec.el) rec.el.remove(); queue.delete(rec); rec = null; }
        if (!rec) {
          rec = { kind: 'dom', enc: true, raw, src: null, tr: null, el: null, block: p, whole: true, last: p };
          domRecs.set(p, rec);
        }
        if (!rec.fs) rec.fs = blockFontSize(p);
        seen.add(p);
        if (rec.src) {
          order.push(rec);
          if (rec.tr) placeDom(rec); else enqueue(rec);
        }
        if (!rec.src || rec.stale) need = true;
      }
    }
    if (need) decodeEncrypted();
  }

  // ---- font health: the site's decrypt fonts sometimes fail to load
  // (FontFace status "error"). Then even the page shows garbage. We fetch
  // the font ourselves (background, no CORS issue) and add it again.
  const repairedUrls = new Set();
  function fontSig() {
    return [...document.fonts].filter((f) => f.family !== '"QQTRRef"' && f.family !== 'QQTRRef')
      .map((f) => f.family + ':' + f.status).join('|');
  }
  function b64ToBuf(b64) {
    const s = atob(b64);
    const u = new Uint8Array(s.length);
    for (let i = 0; i < s.length; i++) u[i] = s.charCodeAt(i);
    return u.buffer;
  }
  async function repairFonts() {
    const bad = new Set([...document.fonts].filter((f) => f.status === 'error')
      .map((f) => f.family.replace(/["']/g, '')));
    if (!bad.size) return false;
    let fixed = false;
    for (const ss of document.styleSheets) {
      let rules;
      try { rules = ss.cssRules; } catch (e) { continue; }
      for (const r of rules) {
        if (r.type !== 5) continue;
        const fam = r.style.fontFamily.replace(/["']/g, '');
        if (!bad.has(fam)) continue;
        const urls = [...r.style.getPropertyValue('src').matchAll(/url\(["']?([^"')]+)["']?\)/g)].map((m) => m[1]);
        for (const url of urls) {
          if (repairedUrls.has(url) || url.startsWith('data:')) continue;
          repairedUrls.add(url);
          try {
            let buf;
            if (url.startsWith('blob:')) buf = await (await fetch(url)).arrayBuffer();
            else {
              const res = await chrome.runtime.sendMessage({ type: 'fetchFont', url: new URL(url, location.href).href });
              if (!res || !res.ok) throw new Error(res && res.err);
              buf = b64ToBuf(res.b64);
            }
            const desc = {};
            const ur = r.style.getPropertyValue('unicode-range');
            if (ur) desc.unicodeRange = ur;
            const face = new FontFace(fam, buf, desc);
            await face.load();
            document.fonts.add(face);
            fixed = true;
            console.info('[qqtr] repaired font', fam);
            break;
          } catch (e) {
            console.warn('[qqtr] font repair failed', fam, e);
          }
        }
      }
    }
    return fixed;
  }

  let decodedSig = null;
  function onFontsChanged() {
    if (!alive || !S.enabled || decodedSig === null) return;
    if (fontSig() === decodedSig) return;
    // fonts changed after we decoded: decode again
    for (const r of domRecs.values()) if (r.enc) r.stale = true;
    globalThis.QQTRDecoder && QQTRDecoder.clearCache();
    scheduleScan(300);
  }
  document.fonts.addEventListener('loadingdone', onFontsChanged);
  document.fonts.addEventListener('loadingerror', onFontsChanged);

  async function decodeEncrypted() {
    if (decoding) { decodeAgain = true; return; }
    decoding = true;
    try {
      const D = globalThis.QQTRDecoder;
      if (!D.isReady()) {
        setStatus('กำลังเตรียมตัวถอดรหัสฟอนต์ (ครั้งแรกเท่านั้น)…');
        await D.loadReference({
          fontUrl: chrome.runtime.getURL('ref.woff2'),
          charset: await (await fetch(chrome.runtime.getURL('charset.txt'))).text(),
          storage: storageAdapter,
        });
      }
      await document.fonts.ready;
      if (await repairFonts()) await document.fonts.ready;
      const recs = [...domRecs.values()].filter((r) => r.enc && (!r.src || r.stale) && r.block.isConnected);
      if (!recs.length) return;
      setStatus('กำลังถอดรหัสฟอนต์…');
      const sig = fontSig();
      const key = fontFaceKey() + '|' + sig;
      // group by font-family (normally one)
      const groups = new Map();
      for (const r of recs) {
        const fam = getComputedStyle(r.block).fontFamily;
        if (!groups.has(fam)) groups.set(fam, []);
        groups.get(fam).push(r);
      }
      for (const [fam, list] of groups) {
        const map = await D.decodeChars(list.map((r) => r.raw).join(''), fam, key + '|' + fam);
        for (const r of list) {
          const src = norm([...r.raw].map((c) => (map.has(c) ? map.get(c) : c)).join(''));
          r.stale = false;
          if (src && src !== r.src) {
            if (r.el) { r.el.remove(); }
            queue.delete(r);
            r.src = memCacheKeyed(r, src);
          }
        }
      }
      decodedSig = sig;
      const okFam = new Set([...document.fonts].filter((f) => f.status === 'loaded').map((f) => f.family));
      const broken = [...document.fonts].some((f) => f.status === 'error' && !okFam.has(f.family));
      if (broken) setStatus('ฟอนต์ของเว็บโหลดไม่สำเร็จ คำแปลอาจเพี้ยน ลองรีเฟรชหน้า');
      else setStatus('');
      if (alive && S.enabled) scanDom();
    } catch (e) {
      console.warn('[qqtr] decode failed', e);
      setStatus('ถอดรหัสฟอนต์ไม่สำเร็จ: ' + (e && e.message || e));
    } finally {
      decoding = false;
      if (decodeAgain) { decodeAgain = false; decodeEncrypted(); }
    }
  }
  function memCacheKeyed(rec, src) {
    rec.tr = memCache.get(src) || null;
    return src;
  }

  // small status badge
  let statusEl = null, statusTimer = 0;
  function setStatus(text, hideAfter = 15000) {
    clearTimeout(statusTimer);
    if (!text) { if (statusEl) statusEl.style.display = 'none'; return; }
    if (!statusEl) {
      statusEl = document.createElement('div');
      statusEl.id = 'qqtr-status';
      statusEl.setAttribute('translate', 'no');
      statusEl.style.cssText = 'position:fixed;left:16px;bottom:16px;z-index:2147483647;background:#2d6a4f;color:#fff;'
        + 'padding:6px 12px;border-radius:8px;font:13px "Leelawadee UI",Tahoma,sans-serif;box-shadow:0 2px 8px rgba(0,0,0,.25)';
      document.documentElement.appendChild(statusEl);
    }
    statusEl.textContent = text;
    statusEl.style.display = '';
    if (hideAfter) statusTimer = setTimeout(() => setStatus(''), hideAfter);
  }

  const fsCache = new WeakMap();
  function blockFontSize(b) {
    let v = fsCache.get(b);
    if (!v) { v = getComputedStyle(b).fontSize; fsCache.set(b, v); }
    return v;
  }

  function placeDom(rec) {
    if (!rec.tr || S.mode === 'panel') return;
    if (!rec.el) {
      rec.el = document.createElement(TAG);
      rec.el.setAttribute('translate', 'no');
      rec.el.className = 'notranslate';
    }
    if (rec.el.textContent !== rec.tr) rec.el.textContent = rec.tr;
    if (!S.fontSize) rec.el.style.setProperty('font-size', rec.fs, 'important');
    else rec.el.style.removeProperty('font-size');

    const b = rec.block;
    let segHide = true;
    if (rec.whole) {
      if (APPEND_INSIDE.has(b.tagName)) {
        if (b.lastChild !== rec.el) b.appendChild(rec.el);
      } else {
        if (b.nextSibling !== rec.el) b.after(rec.el);
        segHide = false;
      }
    } else if (rec.last.isConnected && rec.last.nextSibling !== rec.el) {
      rec.last.after(rec.el);
    }
    if (S.mode === 'replace') {
      b.setAttribute(segHide ? 'data-qqtr-seghide' : 'data-qqtr-hide', '');
    }
  }

  function clearDom() {
    for (const rec of domRecs.values()) if (rec.el) rec.el.remove();
    domRecs.clear();
    domOrder = [];
    document.querySelectorAll('[data-qqtr-hide],[data-qqtr-seghide]').forEach((e) => {
      e.removeAttribute('data-qqtr-hide');
      e.removeAttribute('data-qqtr-seghide');
    });
    document.querySelectorAll(TAG).forEach((e) => e.remove());
  }

  // ------------------------------------------------------------- canvas
  const canv = new Map(); // canvas id -> Map(key -> item)
  const canvasRecs = new Map(); // src -> rec
  let canvasOrder = [];
  let canvasTimer = 0;

  window.addEventListener('message', (e) => {
    if (e.source !== window || !e.data || e.data.__qqtr !== 'canvas') return;
    for (const it of e.data.items) {
      if (it.t === 'c') { canv.set(it.c, new Map()); continue; }
      let m = canv.get(it.c);
      if (!m) { m = new Map(); canv.set(it.c, m); }
      m.set(Math.round(it.x) + ',' + Math.round(it.y), it);
    }
    clearTimeout(canvasTimer);
    canvasTimer = setTimeout(rebuildCanvas, 300);
  });

  function canvasParagraphs(items) {
    items.sort((a, b) => a.y - b.y || a.x - b.x);
    const lines = [];
    for (const it of items) {
      const last = lines[lines.length - 1];
      if (last && Math.abs(it.y - last.y) <= it.f * 0.4) last.items.push(it);
      else lines.push({ y: it.y, items: [it] });
    }
    if (!lines.length) return [];
    let minX = Infinity, maxRight = 0;
    for (const l of lines) {
      l.items.sort((a, b) => a.x - b.x);
      l.x = l.items[0].x;
      const lastIt = l.items[l.items.length - 1];
      l.right = lastIt.x + lastIt.f * lastIt.s.length;
      l.f = l.items[0].f;
      l.text = l.items.map((i) => i.s).join('');
      minX = Math.min(minX, l.x);
      maxRight = Math.max(maxRight, l.right);
    }
    const paras = [];
    let cur = '';
    let prev = null;
    for (const l of lines) {
      const indented = l.x - minX > l.f * 1.2 || /^[\s　]/.test(l.text);
      const prevShort = prev && prev.right < maxRight - l.f * 1.5;
      const gap = prev && l.y - prev.y > l.f * 2.6;
      if (cur && (indented || prevShort || gap)) { paras.push(cur); cur = ''; }
      cur += l.text;
      prev = l;
    }
    if (cur) paras.push(cur);
    return paras.map(norm).filter((p) => CJK.test(p) && p.length <= MAXLEN);
  }

  function rebuildCanvas() {
    if (!alive || !S.enabled) return;
    const ids = [...canv.keys()].sort((a, b) => a - b);
    const order = [];
    const seen = new Set();
    for (const id of ids) {
      for (const p of canvasParagraphs([...canv.get(id).values()])) {
        if (seen.has(p)) continue;
        seen.add(p);
        let rec = canvasRecs.get(p);
        if (!rec) {
          rec = { kind: 'canvas', src: p, tr: memCache.get(p) || null };
          canvasRecs.set(p, rec);
        }
        rec.idx = order.length;
        order.push(rec);
        if (!rec.tr) enqueue(rec);
      }
    }
    for (const [k, r] of canvasRecs) if (!seen.has(k)) { canvasRecs.delete(k); queue.delete(r); }
    canvasOrder = order;
    schedulePanel();
  }

  // -------------------------------------------------------------- queue
  const queue = new Set();
  let running = 0;
  let pumpTimer = 0;
  let pauseUntil = 0;

  function enqueue(rec) {
    if (rec.inflight || rec.tr) return;
    queue.add(rec);
    if (!pumpTimer) pumpTimer = setTimeout(pump, 400); // gather the whole page first
  }

  function priority(rec) {
    if (rec.kind === 'canvas') return rec.idx;
    const el = rec.whole ? rec.block : rec.last.parentElement;
    if (!el || !el.isConnected) return 1e9;
    const r = el.getBoundingClientRect();
    if (r.bottom < 0) return 1e6 - r.bottom;      // above viewport
    if (r.top > innerHeight) return r.top;         // below viewport
    return -1;                                     // visible: first
  }

  function pump() {
    pumpTimer = 0;
    if (!alive || !S.enabled) return;
    if (pauseUntil === Infinity) return; // waiting for a click (Chrome translator)
    if (Date.now() < pauseUntil) { pumpTimer = setTimeout(pump, pauseUntil - Date.now() + 100); return; }
    while (running < 1 && queue.size) {
      const list = [...queue].map((r) => [priority(r), r]).sort((a, b) => a[0] - b[0]);
      const batch = [];
      let len = 0;
      for (const [, r] of list) {
        if (batch.length && (len + r.src.length > 4500 || batch.length >= 120)) break;
        batch.push(r);
        len += r.src.length;
      }
      batch.forEach((r) => { queue.delete(r); r.inflight = true; });
      running++;
      send(batch).finally(() => { running--; if (queue.size && !pumpTimer) pumpTimer = setTimeout(pump, 50); });
    }
  }

  // ---- Chrome built-in translator (Translator API, runs on device:
  // no network, no rate limit). First use downloads the language model,
  // which Chrome only allows after a user click.
  let chromeTr = null, chromeTrLang = null, chromeTrWait = false, chromeTrBroken = false;
  async function createChromeTranslator(tl) {
    const t = await Translator.create({ sourceLanguage: 'zh', targetLanguage: tl });
    chromeTr = t; chromeTrLang = tl; chromeTrWait = false;
    return t;
  }
  async function getChromeTranslator() {
    const tl = S.target;
    if (chromeTr && chromeTrLang === tl) return chromeTr;
    if (chromeTrBroken || typeof Translator === 'undefined') return null;
    try {
      const a = await Translator.availability({ sourceLanguage: 'zh', targetLanguage: tl });
      if (a === 'unavailable') return null;
      if (a === 'available') return await createChromeTranslator(tl);
      // downloadable / downloading: wait for a click anywhere on the page
      if (!chromeTrWait) {
        chromeTrWait = true;
        setStatus('คลิกที่ไหนก็ได้บนหน้าเว็บ เพื่อเปิดตัวแปลในเครื่องของ Chrome (ครั้งแรกครั้งเดียว)', 0);
        const onClick = () => {
          document.removeEventListener('pointerdown', onClick, true);
          setStatus('กำลังดาวน์โหลดตัวแปลภาษาของ Chrome…', 0);
          createChromeTranslator(S.target)
            .then(() => { setStatus(''); pauseUntil = 0; pump(); })
            .catch((e) => {
              console.warn('[qqtr] Chrome translator failed', e);
              chromeTrBroken = true; chromeTrWait = false; pauseUntil = 0;
              setStatus('ตัวแปลของ Chrome ใช้ไม่ได้ เปลี่ยนไปใช้ Google');
              pump();
            });
        };
        document.addEventListener('pointerdown', onClick, true);
      }
      return 'wait';
    } catch (e) {
      console.warn('[qqtr] Translator API error', e);
      return null;
    }
  }

  async function send(batch) {
    const srcs = batch.map((r) => r.src);
    const tl = S.target;
    if (S.engine === 'chrome') {
      const t = await getChromeTranslator();
      if (t === 'wait') {
        batch.forEach((r) => { r.inflight = false; queue.add(r); });
        pauseUntil = Infinity; // resumed by the click handler
        return;
      }
      if (t) {
        for (let i = 0; i < batch.length; i++) {
          const r = batch[i];
          r.inflight = false;
          if (r.src !== srcs[i] || tl !== S.target) { enqueue(r); continue; }
          try {
            r.tr = (await t.translate(r.src)).trim();
          } catch (e) {
            console.warn('[qqtr] Chrome translate failed', e);
            r.tr = null;
            queue.add(r);
            chromeTrBroken = true; // fall back to Google for the rest
            continue;
          }
          memCache.set(r.src, r.tr);
          if (r.kind === 'dom') placeDom(r);
        }
        schedulePanel();
        return;
      }
    }
    let res;
    try {
      res = await chrome.runtime.sendMessage({ type: 'translate', texts: srcs, tl });
    } catch (e) {
      // extension reloaded -> this script is orphaned
      if (String(e).includes('context invalidated')) { shutdown(); return; }
      res = { ok: false, err: String(e) };
    }
    if (res && !res.ok && res.wait) {
      // Google says "too many requests": pause everything, then continue.
      pauseUntil = Date.now() + res.wait;
      setStatus(`Google จำกัดการแปลชั่วคราว จะลองใหม่ใน ${Math.ceil(res.wait / 1000)} วินาที`);
      batch.forEach((r) => { r.inflight = false; queue.add(r); });
      clearTimeout(pumpTimer);
      pumpTimer = setTimeout(() => { setStatus(''); pump(); }, res.wait + 500);
      return;
    }
    if (res && !res.ok) console.warn('[qqtr] translate failed:', res.err);
    batch.forEach((r, i) => {
      r.inflight = false;
      if (r.src !== srcs[i] || tl !== S.target) { enqueue(r); return; }
      if (res && res.ok && res.r[i]) {
        r.tr = res.r[i];
        r.failed = 0;
        memCache.set(r.src, r.tr);
        if (r.kind === 'dom') placeDom(r);
      } else {
        r.failed = (r.failed || 0) + 1;
        if (r.failed < 3) setTimeout(() => enqueue(r), 5000 * r.failed);
        else {
          r.tr = '[แปลไม่สำเร็จ: ' + ((res && res.err) || 'unknown') + ']';
          if (r.kind === 'dom') placeDom(r);
        }
      }
    });
    schedulePanel();
  }

  // -------------------------------------------------------------- panel
  let host = null, listEl = null, panelClosed = false, panelRaf = 0;

  function buildPanel() {
    host = document.createElement('div');
    host.id = HOST_ID;
    host.setAttribute('translate', 'no');
    host.style.cssText = 'position:fixed;top:70px;right:16px;z-index:2147483647;';
    const root = host.attachShadow({ mode: 'open' });
    root.innerHTML = `
<style>
  .p{width:380px;height:70vh;min-width:240px;min-height:160px;resize:both;overflow:hidden;display:flex;flex-direction:column;
     background:#fffdf7;color:#222;border:1px solid #ccc;border-radius:10px;box-shadow:0 6px 24px rgba(0,0,0,.2);
     font-family:"Sarabun","Noto Sans Thai","Leelawadee UI","Segoe UI",Tahoma,sans-serif}
  .h{display:flex;align-items:center;gap:6px;padding:6px 10px;background:#2d6a4f;color:#fff;cursor:move;user-select:none;border-radius:10px 10px 0 0}
  .h b{flex:1;font-size:14px}
  .h button{background:transparent;border:0;color:#fff;font-size:16px;cursor:pointer;padding:0 4px}
  .l{flex:1;overflow:auto;padding:10px 14px}
  .it{margin:0 0 14px}
  .o{color:#888;font-size:13px;margin-bottom:3px;font-family:system-ui,sans-serif}
  .t{line-height:1.8}
  .w{color:#aaa}
  .min .l{display:none}
  .min{height:auto!important;resize:none}
</style>
<div class="p"><div class="h"><b>แปลนิยาย</b><button class="m" title="ย่อ/ขยาย">▁</button><button class="x" title="ปิด">✕</button></div><div class="l"></div></div>`;
    const panel = root.querySelector('.p');
    listEl = root.querySelector('.l');
    root.querySelector('.x').onclick = () => { panelClosed = true; host.style.display = 'none'; };
    root.querySelector('.m').onclick = () => panel.classList.toggle('min');
    // drag
    const head = root.querySelector('.h');
    head.addEventListener('mousedown', (e) => {
      if (e.target.tagName === 'BUTTON') return;
      const r = host.getBoundingClientRect();
      const dx = e.clientX - r.left, dy = e.clientY - r.top;
      const move = (ev) => {
        host.style.left = Math.max(0, ev.clientX - dx) + 'px';
        host.style.top = Math.max(0, ev.clientY - dy) + 'px';
        host.style.right = 'auto';
      };
      const up = () => { removeEventListener('mousemove', move, true); removeEventListener('mouseup', up, true); };
      addEventListener('mousemove', move, true);
      addEventListener('mouseup', up, true);
      e.preventDefault();
    });
    document.documentElement.appendChild(host);
  }

  function schedulePanel() {
    if (!panelRaf) panelRaf = requestAnimationFrame(renderPanel);
  }

  function renderPanel() {
    panelRaf = 0;
    const entries = S.mode === 'panel' ? domOrder.concat(canvasOrder) : canvasOrder;
    const show = alive && S.enabled && !panelClosed && entries.length > 0;
    if (!show) { if (host) host.style.display = 'none'; return; }
    if (!host) buildPanel();
    if (!host.isConnected) document.documentElement.appendChild(host);
    host.style.display = '';
    const frag = document.createDocumentFragment();
    for (const r of entries) {
      const it = document.createElement('div');
      it.className = 'it';
      if (S.showOriginal) {
        const o = document.createElement('div');
        o.className = 'o';
        o.textContent = r.src;
        it.appendChild(o);
      }
      const t = document.createElement('div');
      t.className = 't' + (r.tr ? '' : ' w');
      t.textContent = r.tr || '…';
      if (S.fontSize) t.style.fontSize = S.fontSize + 'px';
      it.appendChild(t);
      frag.appendChild(it);
    }
    const top = listEl.scrollTop;
    listEl.replaceChildren(frag);
    listEl.scrollTop = top;
  }

  // ------------------------------------------------------------ observer
  let scanTimer = 0;
  const isOurs = (n) => {
    const e = n.nodeType === 1 ? n : n.parentElement;
    return !!e && (e.localName === TAG || e.id === HOST_ID || e.id === 'qqtr-style' || e.id === 'qqtr-status' || !!e.closest(TAG));
  };
  const mo = new MutationObserver((muts) => {
    let relevant = false;
    for (const m of muts) {
      if (m.type === 'characterData') { if (!isOurs(m.target)) { relevant = true; break; } continue; }
      const nodes = [...m.addedNodes, ...m.removedNodes];
      if (nodes.length && nodes.every(isOurs)) continue;
      if (isOurs(m.target)) continue;
      relevant = true;
      break;
    }
    if (relevant) scheduleScan(500);
  });

  function scheduleScan(ms) {
    clearTimeout(scanTimer);
    scanTimer = setTimeout(() => {
      if (window.requestIdleCallback) requestIdleCallback(scanDom, { timeout: 1000 });
      else scanDom();
    }, ms);
  }

  function start() {
    ensureStyle();
    if (document.body) mo.observe(document.body, { childList: true, subtree: true, characterData: true });
    scheduleScan(0);
    rebuildCanvas();
  }

  function stop() {
    mo.disconnect();
    clearTimeout(scanTimer);
    queue.clear();
    clearDom();
    schedulePanel();
  }

  // ------------------------------------------------------------ settings
  chrome.storage.onChanged.addListener((ch, area) => {
    if (area !== 'sync' || !alive) return;
    const prev = S;
    S = { ...S };
    for (const k in ch) S[k] = ch[k].newValue === undefined ? DEFAULTS[k] : ch[k].newValue;

    if (!S.enabled) { stop(); return; }
    if (!prev.enabled) { panelClosed = false; start(); return; }

    ensureStyle();
    if (S.engine !== prev.engine) { chromeTrBroken = false; pauseUntil = 0; }
    if (S.target !== prev.target || S.engine !== prev.engine) {
      memCache.clear();
      for (const r of canvasRecs.values()) r.tr = null;
      clearDom();
      queue.clear();
      rebuildCanvas();
      scheduleScan(0);
    } else if (S.mode !== prev.mode) {
      clearDom();
      if (S.mode === 'panel') panelClosed = false;
      scheduleScan(0);
    }
    schedulePanel();
  });

  chrome.runtime.onMessage.addListener((msg) => {
    if (msg && msg.type === 'rescan' && S.enabled) {
      panelClosed = false;
      clearDom();
      scheduleScan(0);
      rebuildCanvas();
    }
  });

  // After the extension is reloaded, the old content script keeps running
  // ("orphaned") next to the new one. Two copies moving the same lines
  // around = flicker. The new copy tells the old one to shut down.
  const INSTANCE = Math.random().toString(36).slice(2);
  function shutdown() {
    if (!alive) return;
    alive = false;
    stop();
    if (host) host.remove();
    if (statusEl) statusEl.remove();
  }
  document.addEventListener('qqtr-takeover', (e) => {
    if (e.detail !== INSTANCE) shutdown();
  });
  document.dispatchEvent(new CustomEvent('qqtr-takeover', { detail: INSTANCE }));
  setInterval(() => { if (alive && !chrome.runtime?.id) shutdown(); }, 3000);

  chrome.storage.sync.get(DEFAULTS).then((s) => {
    S = { ...DEFAULTS, ...s };
    if (alive && S.enabled) start();
  });
})();
