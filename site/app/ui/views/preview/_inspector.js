// Building blocks of the inspector and Quick Look (docs/V2-PLAN.md §3.5.8, §3.5.9). Owner: W2-PREVIEW.
// Pure helpers (tested in Node) and small DOM builders without state of their own: which module renders a file, the
// Open/Download rule, "Why it matched" data and snippets, facts, and the multi-selection summary.

import { plainWords } from './_query.js';
import { reasonIcon } from './_common.js';

const KIND_MODULE = {
  image: 'image', design: 'image', pdf: 'pdf', document: 'doc', text: 'doc', ebook: 'doc', email: 'doc',
  presentation: 'doc', code: 'code', data: 'code', audio: 'audio', video: 'video', spreadsheet: 'sheet', archive: 'archive',
};
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** Any text at all in the index for this file. */
export function hasAnyText(f) { const t = f.textStats || {}; return (t.content || 0) + (t.ocr || 0) + (t.transcript || 0) > 0; }

/** Which preview module renders a file (§3.6 table). Unreadable / no text → 'other'. */
export function moduleFor(file) {
  const k = KIND_MODULE[file.kind] || 'other';
  if (k === 'image' || k === 'audio' || k === 'video') return k;
  if (k === 'pdf') return file.pages || hasAnyText(file) ? 'pdf' : 'other';
  return hasAnyText(file) ? k : 'other';
}

/** Lazy import of a preview module by name. */
export const loadModule = (name) => import(`./${name}.js`);

export function absDate(ts) {
  const d = new Date(Number(ts) * 1000);
  if (!Number.isFinite(d.getTime()) || !ts) return '';
  return `${d.getDate()} ${MONTHS[d.getMonth()]} ${d.getFullYear()}, ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/**
 * True when Open shows the file in a browser tab rather than downloading it. Only the BUTTON LABEL depends on it;
 * the engine decides what happens (WebEngine openRule; tests/js/ui/v2-preview.test.mjs keeps the two in step).
 */
export function opensInTab(file) {
  const ext = String(file.ext || '').toLowerCase();
  let t = String(file.mime || '').toLowerCase().split(';')[0].trim();
  if (!t || t === 'application/octet-stream') t = TAB_EXT[ext] || '';
  if (t === 'image/svg+xml' || ext === 'svg' || ext === 'svgz') return false;
  if (/^image\/(jpeg|png|gif|webp|avif|bmp|x-icon|vnd\.microsoft\.icon)$/.test(t)) return true;
  return /^(audio|video)\/[a-z0-9.+-]+$/.test(t) || t === 'application/pdf' || t === 'text/plain' || (ext === 'txt' && (!file.kind || file.kind === 'text'));
}
const TAB_EXT = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp', avif: 'image/avif',
  bmp: 'image/bmp', ico: 'image/x-icon', pdf: 'application/pdf', txt: 'text/plain', mp3: 'audio/mpeg', m4a: 'audio/mp4', aac: 'audio/aac',
  wav: 'audio/wav', flac: 'audio/flac', ogg: 'audio/ogg', opus: 'audio/ogg', mp4: 'video/mp4', m4v: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm' };

/** {label, title} of the Open button. */
export function openLabel(file, caps) {
  if (caps.openWithDefaultApp) return { label: 'Open', title: 'Open (Enter)' };
  return opensInTab(file) ? { label: 'Open', title: 'Opens a copy in a new tab' }
    : { label: 'Download', title: 'Saves a copy. Your browser cannot show this type of file' };
}

/** The query to look up matches with: '' when it only filters (no words to find). */
export function queryOf(store) {
  const res = store.get('result');
  const q = store.get('q') || '';
  return plainWords(store.get('text')).length || (res && res.terms && res.terms.length) ? q : '';
}

/** The hit of the current results for a file, or null. */
export function hitOf(store, id) {
  const res = store.get('result');
  return ((res && res.hits) || []).find((x) => x.id === id) || null;
}

/** Matches to list under "Why it matched"; a hit found another way (meaning, looks, a tag) falls back to its reason. */
export async function whyMatches(engine, store, id, q, limit = 12) {
  if (!q) return [];
  let list = [];
  try { list = (await engine.matches(id, q, { limit })) || []; } catch { list = []; }
  if (list.length) return tidyMatches(list);
  const hit = hitOf(store, id);
  return hit && hit.reason && hit.reason.kind ? [{ ...hit.reason }] : [];
}

/**
 * A name like parse_invoice is indexed as a symbol and again as its parts: keep the matches that point at a line of
 * the file and one without a line at most.
 */
export function tidyMatches(list) {
  const plain = (m) => String(m.snippetHtml || '').replace(/<\/?mark>/g, '');
  const isSymbol = (m) => m.kind === 'code' && (m.col === 'symbols' || m.symbol != null);
  const out = [];
  const lines = new Set();
  const texts = new Set();
  // the same line, found as a symbol and as text, is one row
  const again = (m) => m.kind === 'code' && m.line != null && lines.has(m.line);
  for (const m of [...list].sort((a, b) => Number(isSymbol(a) && a.line == null) - Number(isSymbol(b) && b.line == null))) {
    if (again(m)) continue;
    if (isSymbol(m)) {
      if (m.line == null && (lines.size || texts.has(plain(m)))) continue;
      texts.add(plain(m));
    }
    if (m.kind === 'code' && m.line != null) lines.add(m.line);
    out.push(m);
  }
  return out;
}

/** Trim the text before the first <mark> so the match shows within the first lines of a clamped snippet. */
export function centreMark(el, before = 42) {
  const m = el.querySelector('mark');
  const first = el.firstChild;
  if (!m || !first || first.nodeType !== 3) return el;
  const s = first.data.replace(/\s+/g, ' ');
  if (s.length <= before) { first.data = s; return el; }
  let cut = s.slice(-before);
  const sp = cut.indexOf(' ');
  if (sp >= 0 && sp < before - 8) cut = cut.slice(sp + 1);
  first.data = `…${cut.replace(/^…\s*/, '')}`;
  return el;
}

/** The name column holds the file name and then its parts again ("Invoice.java Invoice java"): keep only the name. */
export function onlyName(el, name) {
  if (!name || !el.textContent.startsWith(name)) return el;
  let left = name.length;
  for (const n of [...el.childNodes]) {
    const len = n.textContent.length;
    if (left <= 0) n.remove();
    else if (len > left && n.nodeType === 3) n.data = n.data.slice(0, left);
    left -= len;
  }
  return el;
}

/** Code-point ranges of `words` (lower case) in a line, for markedNodes. */
export function wordRanges(line, words) {
  const low = line.toLowerCase();
  const out = [];
  if (low.length !== line.length) return out;
  const cp = (i) => Array.from(line.slice(0, i)).length;
  for (const w of words) for (let i = low.indexOf(w); w && i >= 0; i = low.indexOf(w, i + w.length)) out.push([cp(i), cp(i + w.length)]);
  return out.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
}

/** One row of "Why it matched". */
export function whyItem(ui, m, onPick, name = '') {
  const { h, dom, fmt } = ui;
  const snip = h('span', { class: 'pv-why-snip' });
  dom.setMarkedHtml(snip, m.snippetHtml || '');
  if (m.kind === 'filename') onlyName(snip, name); else centreMark(snip);
  return h('button', { type: 'button', class: ['pv-why-item', !snip.textContent.trim() && 'bare'], 'data-kind': m.kind, onclick: onPick },
    reasonIcon(m.kind, { class: 'pv-why-icon' }), h('span', { class: 'pv-why-label' }, fmt.reasonLabel(m)), snip);
}

/** Facts of a file as [key, value] pairs, in display order. */
export function factPairs(f, { fmt, minShow = 0.6, langName = null }) {
  const out = [];
  const labels = (f.labels || []).filter((l) => l.confidence >= minShow).map((l) => l.label);
  if (labels.length) out.push(['Looks like', labels.slice(0, 4).join(', ')]);
  if (f.lang && f.group === 'code' && moduleFor(f) !== 'code') out.push(['Language', langName || f.lang]);
  if (f.width && f.height) out.push(['Dimensions', `${f.width} × ${f.height}`]);
  if (f.duration) out.push(['Duration', fmt.duration(f.duration)]);
  if (f.pages) out.push([f.kind === 'presentation' ? 'Slides' : 'Pages', fmt.count(f.pages)]);
  if (f.takenAt) out.push(['Taken', absDate(f.takenAt)]);
  if (f.camera) out.push(['Camera', f.camera]);
  if (f.gps) out.push(['Location', 'Saved in this file']);
  if (f.mtime) out.push(['Modified', absDate(f.mtime)]);
  if (f.size != null) out.push(['Size', fmt.bytes(f.size)]);
  return out;
}

const KIND_WORD = { image: ['photo', 'photos'], design: ['design', 'designs'], video: ['video', 'videos'], audio: ['recording', 'recordings'],
  pdf: ['PDF', 'PDFs'], document: ['document', 'documents'], presentation: ['presentation', 'presentations'], ebook: ['book', 'books'],
  text: ['text file', 'text files'], spreadsheet: ['spreadsheet', 'spreadsheets'], code: ['code file', 'code files'], data: ['data file', 'data files'],
  archive: ['archive', 'archives'], email: ['email', 'emails'], font: ['font', 'fonts'], app: ['app', 'apps'], folder: ['folder', 'folders'] };

/** "3 files · 1.2 MB · 2 documents, 1 presentation" of a selection. */
export function summarise(files, total, fmt) {
  const kinds = new Map();
  let size = 0;
  for (const f of files) { size += Number(f.size) || 0; kinds.set(f.kind, (kinds.get(f.kind) || 0) + 1); }
  const list = [...kinds].sort((a, b) => b[1] - a[1]);
  const word = ([k, n]) => fmt.plural(n, ...(KIND_WORD[k] || ['other file', 'other files']));
  const shown = list.slice(0, 3).map(word);
  const rest = list.slice(3).reduce((n, x) => n + x[1], 0);
  if (rest) shown.push(`${fmt.count(rest)} more`);
  return { title: fmt.plural(total, 'file'), size: fmt.bytes(size), kinds: shown.join(', ') };
}

/** Tags of a selection: on every file (common) or on some of them (partial), each sorted by use. */
export function splitTags(files) {
  const n = new Map();
  for (const f of files) for (const t of new Set(f.tags || [])) n.set(t, (n.get(t) || 0) + 1);
  const all = [...n].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  return { common: all.filter((x) => x[1] === files.length).map((x) => x[0]), partial: all.filter((x) => x[1] < files.length) };
}
