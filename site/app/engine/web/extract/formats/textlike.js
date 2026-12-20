// textlike.js (P08; lifted from docs/spikes/web-formats) - extractors for formats that are already text: plain/markdown/code, csv/tsv, json, ipynb, subtitles, xml.
// All take a decoded string (extract.js reads at most TEXT_BYTES and sniffs the encoding) and return { text, title?, meta }.
import { htmlToText } from './html.js';

/** Markdown / plain text: the text is the text.  Title = YAML front-matter title, else first heading, else first line. */
export function extractMarkdown(src) {
  const meta = {};
  let body = src, title = null;
  const fm = /^---\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)\r?\n/.exec(src);
  if (fm) {
    body = src.slice(fm[0].length);
    for (const line of fm[1].split(/\r?\n/)) { const m = /^([A-Za-z_][\w-]*):\s*(.+)$/.exec(line); if (m) meta[m[1].toLowerCase()] = m[2].replace(/^["']|["']$/g, ''); }
    if (meta.title) title = meta.title;
  }
  if (!title) { const h = /^#{1,6}[ \t]+(.+?)[ \t]*#*$/m.exec(body) || /^(.+)\r?\n(?:=+|-+)[ \t]*$/m.exec(body); if (h) title = h[1].trim(); }
  return { text: src, title, meta };
}

/** CSV/TSV: sniff the delimiter, report the header row and column count; text is the file itself (cells are the words). */
export function extractDelimited(src, hint) {
  const firstLines = src.slice(0, 8192).split(/\r?\n/).filter((l) => l.length).slice(0, 10);
  let best = hint || ',', bestScore = -1;
  if (!hint) for (const d of [',', '\t', ';', '|']) {
    const counts = firstLines.map((l) => { let n = 0, q = false; for (const ch of l) { if (ch === '"') q = !q; else if (ch === d && !q) n++; } return n; });
    const min = Math.min(...counts), score = min > 0 ? min * 10 - (Math.max(...counts) - min) : -1;       // present on every line, same count
    if (score > bestScore) { bestScore = score; best = d; }
  }
  const header = [];
  if (firstLines.length) { let cur = '', q = false; for (const ch of firstLines[0]) { if (ch === '"') q = !q; else if (ch === best && !q) { header.push(cur.trim()); cur = ''; } else cur += ch; } header.push(cur.trim()); }
  let rows = 0; for (let i = src.indexOf('\n'); i >= 0; i = src.indexOf('\n', i + 1)) rows++;
  return { text: src, title: null, meta: { delimiter: best === '\t' ? 'tab' : best, columns: header.length, header: header.slice(0, 50), rows } };
}

/** JSON: keep it as text (keys and values are both useful to search), but report the top-level shape. */
export function extractJson(src) {
  const meta = {};
  if (src.length <= 4 << 20) {
    try { const v = JSON.parse(src); meta.valid = true; meta.top = Array.isArray(v) ? `array(${v.length})` : v === null ? 'null' : typeof v; if (v && typeof v === 'object' && !Array.isArray(v)) meta.keys = Object.keys(v).slice(0, 50); } catch { meta.valid = false; }
  }
  return { text: src, title: null, meta };
}

/** Jupyter notebook: markdown + code cells + textual outputs; images and other base64 blobs are dropped. */
export function extractIpynb(src) {
  const nb = JSON.parse(src);
  const join = (x) => (Array.isArray(x) ? x.join('') : typeof x === 'string' ? x : '');
  const out = [], meta = { cells: 0, language: nb.metadata?.kernelspec?.language || nb.metadata?.language_info?.name || null, kernel: nb.metadata?.kernelspec?.display_name || null };
  let title = null;
  const cells = nb.cells || (nb.worksheets || []).flatMap((w) => w.cells || []);                // nbformat 4 / 3
  for (const c of cells) {
    meta.cells++;
    const s = join(c.source ?? c.input);
    if (c.cell_type === 'markdown' && !title) { const h = /^#{1,6}[ \t]+(.+)$/m.exec(s); if (h) title = h[1].trim(); }
    out.push(s);
    for (const o of c.outputs || []) {
      if (o.text) out.push(join(o.text));
      else if (o.data && o.data['text/plain'] && !o.data['image/png'] && !o.data['image/jpeg']) out.push(join(o.data['text/plain']));
      else if (o.ename) out.push(`${o.ename}: ${o.evalue || ''}`);
    }
  }
  return { text: out.join('\n\n'), title, meta };
}

/** SubRip / WebVTT: cue text only (indexes, timestamps, styling tags and NOTE blocks removed); cue times kept in meta. */
export function extractSubtitles(src) {
  const lines = src.replace(/^\ufeff/, '').split(/\r?\n/);
  const cues = [], text = [];
  let i = 0;
  if (/^WEBVTT/.test(lines[0] || '')) { while (i < lines.length && lines[i].trim() !== '') i++; }
  const TIME = /^\s*((?:\d+:)?\d{1,2}:\d{2}[.,]\d{1,3})\s*-->\s*((?:\d+:)?\d{1,2}:\d{2}[.,]\d{1,3})/;
  while (i < lines.length) {
    const m = TIME.exec(lines[i]);
    if (!m) { if (/^(?:NOTE|STYLE|REGION)\b/.test(lines[i])) { while (i < lines.length && lines[i].trim() !== '') i++; } i++; continue; }
    i++;
    const buf = [];
    while (i < lines.length && lines[i].trim() !== '') { buf.push(lines[i].replace(/<[^>]*>|\{\\[^}]*\}/g, '').trim()); i++; }
    const t = buf.join(' ').trim();
    if (t) { cues.push({ start: m[1].replace(',', '.'), end: m[2].replace(',', '.'), text: t }); text.push(t); }
  }
  return { text: text.join('\n'), title: null, meta: { cues: cues.length, first: cues[0]?.start || null, last: cues[cues.length - 1]?.start || null }, cues };
}

/** generic XML (rss, plist, svg, kml...): tags stripped, text nodes and CDATA kept; <title> captured when present. */
export function extractXml(src) {
  const r = htmlToText(src, { xml: true });
  const t = /<(?:[\w.-]+:)?title(?:\s[^>]*)?>([^<]{1,300})<\//.exec(src);
  return { text: r.text, title: t ? htmlToText(t[1], { xml: true }).text : null, meta: {} };
}
