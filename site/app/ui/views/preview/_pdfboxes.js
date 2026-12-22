// Boxes of words in a PDF's text layer (docs/V2-PLAN.md §3.5.8 "hit boxes from the text layer"). Owner: W2-PREVIEW.
// Digital PDFs carry no boxes in the index (only scans do), so the preview asks this worker: pdf.js reads the text
// items of one page and the words to outline are located in them. Runs only in the browser engine (the Mac server
// does not serve vendor/). Started with spawnWorker(), so it inherits the page's CSP: no request leaves the origin.
//
// Messages: {id, file:Blob}              opens the document (kept until the worker is terminated)
//           {id, page, words:string[]}  → {id, boxes:{[word]: [x, y, w, h][]}} normalised, top-left origin, in
//                                         reading order; {id, error} when the page can't be read.
// locate() and pageText() are pure and tested in Node.

const fold = (s) => String(s || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
const isWord = (ch) => ch !== undefined && /[\p{L}\p{N}]/u.test(ch);

/** Text of a page's items folded for matching, with the item and offset of every character. Runs of space collapse. */
export function pageText(items) {
  let text = '';
  const at = [];                       // per char: [item index, char index in item.str] or null for joints
  const space = () => { if (text && !text.endsWith(' ')) { text += ' '; at.push(null); } };
  let prev = null;
  items.forEach((it, i) => {
    if (typeof it.str !== 'string') return;
    if (prev) {
      const gap = it.transform[4] - (prev.transform[4] + (prev.width || 0));
      const sameLine = Math.abs(it.transform[5] - prev.transform[5]) < Math.max(1, (it.height || 10) * 0.3);
      if (prev.hasEOL || !sameLine || gap > Math.max(1, (it.height || 10) * 0.2)) space();
    }
    let k = 0;
    for (const ch of it.str) {
      if (/\s/.test(ch)) space();
      else for (const f of fold(ch)) { text += f; at.push([i, k]); }
      k += ch.length;
    }
    if (it.str || it.hasEOL) prev = it;
  });
  return { text, at };
}

/** Whole-word (or word-prefix) occurrences of `word`: [{item, from, to}[]] pieces per occurrence, in reading order. */
export function locate(items, word, pt = pageText(items)) {
  const w = fold(word).replace(/\s+/g, ' ').trim();
  const out = [];
  if (!w) return out;
  let i = 0;
  while ((i = pt.text.indexOf(w, i)) >= 0) {
    const end = i + w.length;
    if (!(isWord(w[0]) && isWord(pt.text[i - 1]))) {
      const pieces = [];
      for (let k = i; k < end; k++) {
        const a = pt.at[k];
        if (!a) continue;
        const last = pieces[pieces.length - 1];
        const chLen = String.fromCodePoint(items[a[0]].str.codePointAt(a[1])).length;
        if (last && last.item === a[0]) last.to = Math.max(last.to, a[1] + chLen);
        else pieces.push({ item: a[0], from: a[1], to: a[1] + chLen });
      }
      if (pieces.length) out.push(pieces);
    }
    i = end;
  }
  return out;
}

const apply = (m, x, y) => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];

/** Normalised [x, y, w, h] of characters [from, to) of a text item. measure(str) = relative advance width. */
export function pieceBox(it, from, to, viewport, style = {}, measure = (s) => s.length) {
  const full = measure(it.str) || 1;
  const x0 = (measure(it.str.slice(0, from)) / full) * it.width;
  const x1 = (measure(it.str.slice(0, to)) / full) * it.width;
  const [a, b, c, d, e, f] = it.transform;
  const sx = Math.hypot(a, b) || 1;
  const sy = Math.hypot(c, d) || it.height || 1;
  const asc = Number.isFinite(style.ascent) && style.ascent ? Math.min(1, style.ascent) : 0.8;
  const desc = Number.isFinite(style.descent) && style.descent ? Math.max(-0.35, style.descent) : -0.2;
  // corners along the item's own axes (rotated text), then through the page's viewport
  const pt = (u, v) => apply(viewport.transform, e + (a / sx) * u + (c / sy) * v, f + (b / sx) * u + (d / sy) * v);
  const ps = [pt(x0, asc * sy), pt(x1, asc * sy), pt(x0, desc * sy), pt(x1, desc * sy)];
  const xs = ps.map((p) => p[0]); const ys = ps.map((p) => p[1]);
  const clamp = (v) => Math.max(0, Math.min(1, v));
  const l = clamp(Math.min(...xs) / viewport.width); const t = clamp(Math.min(...ys) / viewport.height);
  const r = clamp(Math.max(...xs) / viewport.width); const btm = clamp(Math.max(...ys) / viewport.height);
  return [l, t, r - l, btm - t].map((v) => Math.round(v * 1e5) / 1e5);
}

/** boxes per word for one page's text content. */
export function wordBoxes(tc, words, viewport, measure) {
  const items = tc.items || [];
  const pt = pageText(items);
  const out = {};
  for (const w of words) {
    out[w] = locate(items, w, pt).map((pieces) => {
      // one box per occurrence: the union of its pieces on the first line it touches
      const boxes = pieces.map((p) => pieceBox(items[p.item], p.from, p.to, viewport, (tc.styles || {})[items[p.item].fontName], measure));
      const first = boxes[0];
      const line = boxes.filter((b) => Math.abs(b[1] - first[1]) < first[3] * 0.6);
      const x = Math.min(...line.map((b) => b[0])); const y = Math.min(...line.map((b) => b[1]));
      const r = Math.max(...line.map((b) => b[0] + b[2])); const btm = Math.max(...line.map((b) => b[1] + b[3]));
      return [x, y, r - x, btm - y].map((v) => Math.round(v * 1e5) / 1e5);
    });
  }
  return out;
}

if (typeof WorkerGlobalScope !== 'undefined' && globalThis instanceof WorkerGlobalScope) {
  let doc = null;
  let measure = null;
  const measurer = () => {
    if (!measure) {
      try {
        const cx = new OffscreenCanvas(8, 8).getContext('2d');
        cx.font = '100px Helvetica, Arial, sans-serif';
        measure = (s) => cx.measureText(s).width;
      } catch { measure = (s) => s.length; }
    }
    return measure;
  };
  globalThis.onmessage = async ({ data }) => {
    const { id } = data;
    try {
      if (data.file) {
        doc = import('../../../engine/web/extract/formats/pdfx.js').then((m) => m.openPdf(data.file));
        doc.catch(() => {});
        return;
      }
      const page = await (await doc).getPage(data.page);
      const tc = await page.getTextContent({ includeMarkedContent: false });
      const boxes = wordBoxes(tc, data.words || [], page.getViewport({ scale: 1 }), measurer());
      page.cleanup();
      globalThis.postMessage({ id, boxes });
    } catch (e) { globalThis.postMessage({ id, error: String((e && e.message) || e) }); }
  };
}
