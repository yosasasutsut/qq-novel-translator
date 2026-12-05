// Font-encryption decoder.
// xiaoshuo.qq.com puts scrambled code points in the HTML and uses custom
// fonts (YWHeiTi "fixed" + a per-chapter "Genuine" font) whose glyphs draw
// the real characters. We render each code point with the page's own font,
// then find the reference glyph (Noto Sans SC, same design) that looks the
// same. Result: the real Chinese text.
(() => {
  if (globalThis.QQTRDecoder) return;

  const N = 20;          // full feature grid N x N
  const C = 5;           // coarse grid
  const CELL = 80;       // render cell in px
  const FS = 60;         // render font size
  const COLS = 25;       // cells per row in batch canvas
  const ROWS = 20;       // cells per column -> 500 glyphs per batch
  const REF_FAMILY = 'QQTRRef';
  const CACHE_KEY = 'qqtr-ref-v1';

  const CJK_RE = /[㐀-䶿一-鿿豈-﫿]/;

  let ref = null;        // { chars, full: Float32Array, coarse: Float32Array, ar: Float32Array }
  let refPromise = null;

  function makeCanvas() {
    const c = document.createElement('canvas');
    c.width = CELL * COLS;
    c.height = CELL * ROWS;
    return c.getContext('2d', { willReadFrequently: true });
  }

  // Box-filter resample of the glyph bounding box into an N x N grid.
  function featureFromAlpha(data, stride, ox, oy) {
    let x0 = CELL, y0 = CELL, x1 = -1, y1 = -1;
    for (let y = 0; y < CELL; y++) {
      const row = ((oy + y) * stride + ox) * 4 + 3;
      for (let x = 0; x < CELL; x++) {
        if (data[row + x * 4] > 40) {
          if (x < x0) x0 = x;
          if (x > x1) x1 = x;
          if (y < y0) y0 = y;
          if (y > y1) y1 = y;
        }
      }
    }
    if (x1 < 0) return null;
    const w = x1 - x0 + 1, h = y1 - y0 + 1;
    const f = new Float32Array(N * N);
    for (let ty = 0; ty < N; ty++) {
      const sy0 = Math.floor(y0 + (ty * h) / N);
      const sy1 = Math.max(sy0 + 1, Math.ceil(y0 + ((ty + 1) * h) / N));
      for (let tx = 0; tx < N; tx++) {
        const sx0 = Math.floor(x0 + (tx * w) / N);
        const sx1 = Math.max(sx0 + 1, Math.ceil(x0 + ((tx + 1) * w) / N));
        let sum = 0, cnt = 0;
        for (let y = sy0; y < sy1; y++) {
          const row = ((oy + y) * stride + ox) * 4 + 3;
          for (let x = sx0; x < sx1; x++) { sum += data[row + x * 4]; cnt++; }
        }
        f[ty * N + tx] = sum / cnt;
      }
    }
    return { f, ar: Math.log((w + 2) / (h + 2)) };
  }

  function normalize(v) {
    let m = 0;
    for (let i = 0; i < v.length; i++) m += v[i];
    m /= v.length;
    let n = 0;
    for (let i = 0; i < v.length; i++) { v[i] -= m; n += v[i] * v[i]; }
    n = Math.sqrt(n) || 1;
    for (let i = 0; i < v.length; i++) v[i] /= n;
    return v;
  }

  function coarseOf(f) {
    const c = new Float32Array(C * C);
    const k = N / C;
    for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
      c[Math.floor(y / k) * C + Math.floor(x / k)] += f[y * N + x];
    }
    return c;
  }

  // Render chars with a CSS font family; return per-char features (or null).
  async function renderFeatures(chars, family) {
    const ctx = makeCanvas();
    const out = [];
    const per = COLS * ROWS;
    for (let start = 0; start < chars.length; start += per) {
      const part = chars.slice(start, start + per);
      ctx.clearRect(0, 0, ctx.canvas.width, ctx.canvas.height);
      ctx.font = `${FS}px ${family}`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillStyle = '#000';
      part.forEach((ch, i) => {
        ctx.fillText(ch, (i % COLS) * CELL + CELL / 2, Math.floor(i / COLS) * CELL + CELL / 2);
      });
      const img = ctx.getImageData(0, 0, ctx.canvas.width, ctx.canvas.height);
      part.forEach((ch, i) => {
        const r = featureFromAlpha(img.data, img.width, (i % COLS) * CELL, Math.floor(i / COLS) * CELL);
        if (!r) { out.push(null); return; }
        const coarse = normalize(coarseOf(r.f));
        out.push({ full: normalize(r.f), coarse, ar: r.ar });
      });
      await new Promise((res) => setTimeout(res, 0)); // yield to the page
    }
    return out;
  }

  function b64FromBytes(u8) {
    let s = '';
    for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
    return btoa(s);
  }
  function bytesFromB64(b) {
    const s = atob(b);
    const u8 = new Uint8Array(s.length);
    for (let i = 0; i < s.length; i++) u8[i] = s.charCodeAt(i);
    return u8;
  }

  // Quantize normalized features to int8 for storage.
  function pack(arr) {
    const q = new Int8Array(arr.length);
    for (let i = 0; i < arr.length; i++) q[i] = Math.max(-127, Math.min(127, Math.round(arr[i] * 400)));
    return b64FromBytes(new Uint8Array(q.buffer));
  }
  function unpack(b64, len) {
    const q = new Int8Array(bytesFromB64(b64).buffer);
    const f = new Float32Array(len);
    for (let i = 0; i < len; i++) f[i] = q[i] / 400;
    return f;
  }

  /**
   * opts.fontUrl   URL of ref.woff2
   * opts.charset   string of reference chars
   * opts.storage   { get(key): Promise<value>, set(key, value): Promise } (optional cache)
   */
  function loadReference(opts) {
    if (refPromise) return refPromise;
    refPromise = (async () => {
      const chars = [...opts.charset];
      if (opts.storage) {
        const c = await opts.storage.get(CACHE_KEY);
        if (c && c.n === chars.length) {
          ref = {
            chars,
            full: unpack(c.full, chars.length * N * N),
            coarse: unpack(c.coarse, chars.length * C * C),
            ar: Float32Array.from(c.ar),
          };
          return ref;
        }
      }
      const buf = await (await fetch(opts.fontUrl)).arrayBuffer();
      const face = new FontFace(REF_FAMILY, buf);
      await face.load();
      document.fonts.add(face);
      const feats = await renderFeatures(chars, `"${REF_FAMILY}"`);
      const full = new Float32Array(chars.length * N * N);
      const coarse = new Float32Array(chars.length * C * C);
      const ar = new Float32Array(chars.length);
      feats.forEach((ft, i) => {
        if (!ft) return;
        full.set(ft.full, i * N * N);
        coarse.set(ft.coarse, i * C * C);
        ar[i] = ft.ar;
      });
      ref = { chars, full, coarse, ar };
      if (opts.storage) {
        await opts.storage.set(CACHE_KEY, {
          n: chars.length, full: pack(full), coarse: pack(coarse), ar: Array.from(ar, (v) => +v.toFixed(3)),
        });
      }
      return ref;
    })().catch((e) => { refPromise = null; throw e; });
    return refPromise;
  }

  function bestMatch(q) {
    const R = ref, n = R.chars.length, NN = N * N, CC = C * C;
    // coarse pass: keep top K
    const K = 24;
    const topI = new Int32Array(K).fill(-1);
    const topS = new Float32Array(K).fill(-9);
    for (let i = 0; i < n; i++) {
      let s = 0;
      const o = i * CC;
      for (let j = 0; j < CC; j++) s += q.coarse[j] * R.coarse[o + j];
      if (s > topS[K - 1]) {
        let k = K - 1;
        while (k > 0 && topS[k - 1] < s) { topS[k] = topS[k - 1]; topI[k] = topI[k - 1]; k--; }
        topS[k] = s; topI[k] = i;
      }
    }
    let best = -1, bestS = -9;
    for (let k = 0; k < K; k++) {
      const i = topI[k];
      if (i < 0) continue;
      let s = 0;
      const o = i * NN;
      for (let j = 0; j < NN; j++) s += q.full[j] * R.full[o + j];
      s -= 0.15 * Math.abs(q.ar - R.ar[i]);
      if (s > bestS) { bestS = s; best = i; }
    }
    return { ch: best >= 0 ? R.chars[best] : null, score: bestS };
  }

  const decodeCache = new Map(); // fontKey -> Map(char -> real)

  /**
   * Decode a set of chars rendered with `family` (CSS font-family string).
   * fontKey identifies the font set (changes when the per-chapter font changes).
   * Returns Map(char -> decoded char).
   */
  async function decodeChars(chars, family, fontKey) {
    if (!ref) throw new Error('reference not loaded');
    let map = decodeCache.get(fontKey);
    if (!map) {
      if (decodeCache.size > 20) decodeCache.clear();
      map = new Map();
      decodeCache.set(fontKey, map);
    }
    const todo = [...new Set(chars)].filter((c) => !map.has(c) && CJK_RE.test(c));
    if (todo.length) {
      // make sure the page fonts for these chars are loaded before drawing
      try { await document.fonts.load(`${FS}px ${family}`, todo.join('')); } catch (e) { /* ignore */ }
      const feats = await renderFeatures(todo, family);
      for (let i = 0; i < todo.length; i++) {
        const q = feats[i];
        if (!q) { map.set(todo[i], ''); continue; } // draws nothing -> hidden char
        const m = bestMatch(q);
        map.set(todo[i], m.ch && m.score > 0.6 ? m.ch : todo[i]);
        if (i % 200 === 199) await new Promise((r) => setTimeout(r, 0));
      }
    }
    return map;
  }

  globalThis.QQTRDecoder = { loadReference, decodeChars, CJK_RE, isReady: () => !!ref, clearCache: () => decodeCache.clear() };
})();
