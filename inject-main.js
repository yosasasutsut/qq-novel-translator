// Runs in the page's MAIN world at document_start.
// Some readers (e.g. weread.qq.com) draw the chapter text onto <canvas>,
// so there is no DOM text for any translator to read. We wrap fillText to
// capture what is drawn and hand it to the isolated content script.
(() => {
  if (window.__qqtrHooked) return;
  window.__qqtrHooked = true;

  const ids = new WeakMap();
  let nextId = 1;
  let buf = [];
  let timer = 0;

  const idOf = (c) => {
    if (!c) return 0;
    let i = ids.get(c);
    if (!i) { i = nextId++; ids.set(c, i); }
    return i;
  };

  const flush = () => {
    timer = 0;
    const items = buf;
    buf = [];
    if (items.length) window.postMessage({ __qqtr: 'canvas', items }, '*');
  };
  const push = (it) => {
    buf.push(it);
    if (!timer) timer = setTimeout(flush, 150);
  };

  const hook = (proto) => {
    if (!proto) return;
    const origFill = proto.fillText;
    if (origFill) {
      proto.fillText = function (text, x, y, ...rest) {
        try {
          const s = text == null ? '' : String(text);
          if (s.trim()) {
            let fx = x, fy = y;
            if (this.getTransform) {
              const t = this.getTransform();
              fx = t.a * x + t.c * y + t.e;
              fy = t.b * x + t.d * y + t.f;
            }
            const m = /(\d+(?:\.\d+)?)px/.exec(this.font || '');
            push({ t: 'f', c: idOf(this.canvas), x: fx, y: fy, s, f: m ? parseFloat(m[1]) : 16 });
          }
        } catch (e) { /* never break the page */ }
        return origFill.call(this, text, x, y, ...rest);
      };
    }
    const origClear = proto.clearRect;
    if (origClear) {
      proto.clearRect = function (x, y, w, h) {
        try {
          const c = this.canvas;
          // A full-canvas clear means a new page is about to be drawn.
          if (c && w >= c.width * 0.9 && h >= c.height * 0.9) push({ t: 'c', c: idOf(c) });
        } catch (e) { /* ignore */ }
        return origClear.call(this, x, y, w, h);
      };
    }
  };

  hook(window.CanvasRenderingContext2D && CanvasRenderingContext2D.prototype);
  hook(window.OffscreenCanvasRenderingContext2D && OffscreenCanvasRenderingContext2D.prototype);
})();
