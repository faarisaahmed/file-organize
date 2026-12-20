// registry.js (P08) - the browser extractor registry, run inside the extract worker (docs/SPEC.md §6.7, §7.1).
// Lifted from docs/spikes/web-formats/site/js/formats/extract.js (114/114 samples in Chromium, WebKit and Firefox) and
// adapted to the v1 contract:
//
//   const fx = createFormats(shared)               shared = {filetypes, languages, constants} (site/app/shared/*.json)
//   await fx.detect(file, name)   -> detection (formats/detect.js)
//   await fx.extract(file, info)  -> ExtractedJS  {text, embeddedTitle, metaText, symbols, symbolDefs:[{name, line,
//        charStart, charEnd}], pages:[{page, charStart, charEnd}], cues:[{start, end, text}], needsOcr, ocrPages,
//        fields:{...files whitelist columns, snake_case}, truncated, method, error}
//
// Offsets in symbolDefs/pages are CODE POINTS into `text` (docs/SPEC.md §6.9), `text` is already capped at
// limits.maxChars code points, and NUL / \x02 / \x03 are blanked to spaces so offsets stay valid. Pages are 1-based.
// Rules shared with the Mac text stage (P03): archive member names go to metaText (reason "meta"); a PDF page with
// fewer than 16 visible characters is a scanned page (ocrPages, at most limits.ocrMaxPagesPerPdf); PDF page texts are
// joined by a blank line; code keeps '\n' line ends so symbol lines match core/segments.
// extract() never throws: a bad file returns {error: 'E_CORRUPT'|'E_ENCRYPTED'|'E_UNSUPPORTED_FORMAT'|'E_TOO_LARGE'|...}.
import { createFileDetector } from './formats/detect.js';
import { sniffText, decodeText } from './formats/sniff.js';
import { symbolsText } from '../../core/identifiers.js';
import { isJunk } from '../../core/smarttitle.js';

const DEFAULT_LIMITS = {
  maxChars: 2000000, plainReadBytes: 33554432, pdfPagesWeb: 1000, archiveMembers: 20000, mboxMessages: 2000,
  zipMemberBytes: 67108864, ocrMaxPagesPerPdf: 200,
};
const HTML_BYTES = 16 << 20;
const WHOLE_FILE_BYTES = 96 << 20;   // formats that must be read whole (legacy .doc/.xls/.ppt, .rtf, .eml, .webarchive)
const SOFT_MS = 25000;               // cooperative deadline per file (the stage budget is timeouts.textSec = 30 s)
const MAX_SYMBOLS = 1000;
const META_KEYS = ['author', 'creator', 'subject', 'keywords', 'description', 'comment', 'company', 'from', 'to', 'cc',
  'artist', 'album', 'albumartist', 'composer', 'genre', 'copyright', 'url'];

const JUNK_TITLE = /^(untitled|microsoft (word|powerpoint|excel) - |document\d*$|presentation\d*$|slide \d+$|title$|.*\.(docx?|pdf|pptx?|xlsx?|indd|qxd|rtf|odt|pages)$)/i;

/** A metadata title worth showing, or '' ('Untitled', 'Microsoft Word - x.doc', 'scan0007' are dropped; Mac clean_title). */
export function cleanTitle(t) {
  if (t == null) return '';
  const s = String(t).replace(/[\x00\x02\x03]/g, ' ').replace(/\s+/g, ' ').trim();
  if (s.length < 2 || JUNK_TITLE.test(s)) return '';
  try { if (isJunk(s)) return ''; } catch { /* keep */ }
  return [...s].slice(0, 300).join('');
}

/** An error with a stage failure code (docs/SPEC.md §6.4). */
export class FormatError extends Error {
  constructor(code, message) { super(message || code); this.code = code; }
}

/** Map any thrown value from a parser to a stage failure code. */
export function codeOf(e) {
  if (e && typeof e.code === 'string' && /^E_[A-Z_]+$/.test(e.code)) return e.code;
  if (e && e.code === 'encrypted') return 'E_ENCRYPTED';
  if (e && e.code === 'corrupt') return 'E_CORRUPT';
  const msg = String((e && e.message) || e || '');
  if (/password|encrypted|DRM/i.test(msg)) return 'E_ENCRYPTED';
  if (/has to be read whole|limit is|too large|more than \d+ bytes|\(limit /i.test(msg)) return 'E_TOO_LARGE';
  return 'E_CORRUPT';
}

const BLANK = /[\x00\x02\x03]/g;
const clean = (s) => (s ? String(s).replace(BLANK, ' ') : '');

/** Cap `s` at `max` code points; returns [text, truncated]. */
export function capCp(s, max) {
  if (s.length <= max) return [s, false];                 // UTF-16 length >= code points
  let cp = 0, i = 0;
  while (i < s.length && cp < max) {
    const c = s.charCodeAt(i);
    i += c >= 0xd800 && c <= 0xdbff && i + 1 < s.length && (s.charCodeAt(i + 1) & 0xfc00) === 0xdc00 ? 2 : 1;
    cp++;
  }
  return i >= s.length ? [s, false] : [s.slice(0, i), true];
}

/** UTF-16 index -> code point index, for many ascending indexes in one pass */
function cpIndexer(s) {
  let lastU = 0, lastCp = 0;
  const astral = /[\ud800-\udfff]/.test(s);
  return (u) => {
    if (!astral) return u;
    if (u < lastU) { lastU = 0; lastCp = 0; }
    for (let i = lastU; i < u && i < s.length; i++) {
      const c = s.charCodeAt(i);
      if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length && (s.charCodeAt(i + 1) & 0xfc00) === 0xdc00) i++;
      lastCp++;
    }
    lastU = u;
    return lastCp;
  };
}

/** Searchable words from a metadata dict (doc_text.meta). */
export function metaTextOf(meta, keys = META_KEYS) {
  const parts = [], seen = new Set();
  for (const k of keys) {
    let v = meta && meta[k];
    if (v == null || v === '' || typeof v === 'boolean' || typeof v === 'object' && !Array.isArray(v)) continue;
    v = Array.isArray(v) ? v.filter((x) => typeof x === 'string' || typeof x === 'number').join(' ') : String(v);
    v = clean(v).trim();
    if (v && !seen.has(v)) { seen.add(v); parts.push(v); }
  }
  return parts.join('\n');
}

const reEscape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Symbol definitions with spans: [{name, line, charStart, charEnd}] in code points of `text` (the first word-bounded
 * occurrence of the name on its line; unique starts, as the segments primary key needs). Same rule as the Mac's
 * sift.formats.symbols.symbol_defs.
 */
export function symbolDefsOf(lang, language, text, maxChars, maxSymbols = MAX_SYMBOLS) {
  if (!language || !text) return [];
  let found;
  try { found = lang.symbols(language, text, maxChars, maxSymbols); } catch { return []; }
  if (!found || !found.length) return [];
  const starts = [0];
  for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) starts.push(i + 1);
  const toCp = cpIndexer(text);
  const out = [], seen = new Set();
  for (const s of found) {
    const line = Number(s.line);
    if (!(line >= 1 && line <= starts.length)) continue;
    const a = starts[line - 1], b = line < starts.length ? starts[line] - 1 : text.length;
    const seg = text.slice(a, b);
    let idx = -1;
    try {
      const m = new RegExp('(?<![\\w$])' + reEscape(s.name) + '(?![\\w$])', 'u').exec(seg);
      idx = m ? m.index : seg.indexOf(s.name);
    } catch { idx = seg.indexOf(s.name); }
    if (idx < 0) continue;
    const u = a + idx;
    const cs = toCp(u), ce = cs + [...s.name].length;
    if (seen.has(cs)) continue;
    seen.add(cs);
    out.push({ name: s.name, line, charStart: cs, charEnd: ce });
  }
  out.sort((x, y) => x.charStart - y.charStart);
  return out;
}

/** cue start/end from the spike's subtitle readers: numbers (seconds) or 'hh:mm:ss.mmm' strings */
export function toSeconds(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  const m = /^\s*(?:(\d+):)?(\d{1,2}):(\d{2})[.,](\d{1,3})\s*$/.exec(String(v || ''));
  if (!m) return null;
  return (Number(m[1] || 0) * 3600) + Number(m[2]) * 60 + Number(m[3]) + Number(m[4].padEnd(3, '0')) / 1000;
}

/** normalise cues to [{start, end, text}] sorted by start; a missing end is the next cue's start (or start + 2 s) */
export function normCues(cues) {
  const list = (cues || []).map((c) => ({ start: toSeconds(c.start), end: toSeconds(c.end), text: clean(c.text).trim() }))
    .filter((c) => c.start != null && c.text);
  list.sort((a, b) => a.start - b.start);
  for (let i = 0; i < list.length; i++) {
    const c = list[i];
    if (c.end == null || !(c.end > c.start)) c.end = i + 1 < list.length && list[i + 1].start > c.start ? list[i + 1].start : c.start + 2;
    c.start = Math.round(c.start * 1000) / 1000; c.end = Math.round(c.end * 1000) / 1000;
  }
  return list;
}

const blankResult = () => ({ text: '', embeddedTitle: '', metaText: '', symbols: '', symbolDefs: [], pages: [], cues: [],
  needsOcr: false, ocrPages: [], fields: {}, truncated: false, method: '', error: null });

/**
 * @param {{filetypes:object, languages:object, constants?:object}} shared
 */
export function createFormats(shared) {
  const L = { ...DEFAULT_LIMITS, ...((shared.constants && shared.constants.limits) || {}) };
  const fd = createFileDetector(shared);
  const lang = fd.lang;
  const T = () => performance.now();

  const detect = (file, name) => fd.detect(file, name ?? file.name ?? '');

  async function readText(file, det, max) {
    const bytes = new Uint8Array(await file.slice(0, max).arrayBuffer());
    const enc = det.encoding || sniffText(bytes.subarray(0, 65536), file.size > 65536).encoding || 'utf-8';
    let text = decodeText(bytes, enc);
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    return { text, truncated: file.size > max, encoding: enc };
  }
  const whole = async (file) => {
    if (file.size > WHOLE_FILE_BYTES) throw new FormatError('E_TOO_LARGE', `this format has to be read whole and the limit is ${WHOLE_FILE_BYTES >> 20} MB`);
    return new Uint8Array(await file.arrayBuffer());
  };
  const names = (r) => ({ metaText: r.text, text: '', title: null, meta: r.meta, truncated: r.truncated });
  const memberNames = (r) => {
    const list = String(r.text || '').split('\n');
    const files = list.filter((n) => n && !n.endsWith('/'));
    return { ...r, text: (files.length ? files : list).join('\n') };
  };

  async function run(file, det, opt) {
    const ext = det.magicExt && det.container ? det.magicExt : (det.ext ? '.' + det.ext.replace(/^\./, '') : (det.magicExt || ''));
    const deadline = T() + (opt.softMs ?? SOFT_MS);
    const k = det.kind;
    if (det.encrypted) throw new FormatError('E_ENCRYPTED', 'password-protected');

    if (k === 'pdf' || (det.mime === 'application/pdf' && k === 'design')) {
      const { extractPdf } = await import('./formats/pdfx.js');
      const r = await extractPdf(file, { deadline, maxPages: L.pdfPagesWeb, maxChars: L.maxChars * 2 });
      return { method: 'pdf', ...r };
    }

    if (det.container === 'zip') {
      const o = await import('./formats/office.js');
      if (['.docx', '.docm', '.dotx'].includes(ext)) return { method: 'docx', ...(await o.extractDocx(file)) };
      if (['.xlsx', '.xlsm', '.xltx'].includes(ext)) return { method: 'xlsx', ...(await o.extractXlsx(file)) };
      if (['.pptx', '.pptm', '.ppsx', '.potx'].includes(ext)) return { method: 'pptx', ...(await o.extractPptx(file)) };
      if (['.odt', '.ods', '.odp', '.ott', '.ots', '.otp'].includes(ext)) return { method: 'odf', ...(await o.extractOdf(file)) };
      if (ext === '.epub') return { method: 'epub', ...(await o.extractEpub(file)) };
      if (ext === '.pages' || ext === '.key' || ext === '.numbers') { const { extractIwork } = await import('./formats/iwork.js'); return { method: 'iwork', ...(await extractIwork(file)) }; }
      if (ext === '.xlsb') return { method: 'none' };     // SheetJS is not shipped (CVEs, docs/SPEC.md §13.1): names + metadata only
      const { listZip } = await import('./formats/archive.js');
      return { method: 'zip', ...names(memberNames(await listZip(file))) };
    }
    if (det.container === 'ole') {
      const l = await import('./formats/legacy.js');
      if (ext === '.doc' || ext === '.dot') return { method: 'doc', ...l.extractDoc(await whole(file)) };
      if (ext === '.xls' || ext === '.xlt') return { method: 'xls', ...l.extractXls(await whole(file)) };
      if (ext === '.ppt' || ext === '.pps' || ext === '.pot') return { method: 'ppt', ...l.extractPpt(await whole(file)) };
      return { method: 'none' };
    }
    if (det.mime === 'application/rtf') { const { extractRtf } = await import('./formats/legacy.js'); return { method: 'rtf', ...extractRtf(await whole(file)) }; }

    if (k === 'archive') {
      const a = await import('./formats/archive.js');
      if (det.mime === 'application/x-tar') return { method: 'tar', ...names(memberNames(await a.listTar(file))) };
      if (det.mime === 'application/gzip') {
        if (ext === '.tgz' || ext === '.tar.gz') return { method: 'targz', ...names(memberNames(await a.listTarGz(file, { deadline }))) };
        const r = await a.previewGzip(file);
        const inner = r.meta && r.meta.originalName ? r.meta.originalName : '';
        const body = inner && r.text.startsWith(inner + '\n') ? r.text.slice(inner.length + 1) : r.text;
        return { method: 'gz', text: body, metaText: inner, title: null, meta: r.meta, truncated: r.truncated };
      }
      return { method: 'none' };
    }

    if (det.mime === 'application/x-bplist') {                     // Safari .webarchive = bplist {WebMainResource: {WebResourceData: <html>}}
      const { parseBplist, plistToText } = await import('./formats/bplist.js');
      const root = parseBplist(await whole(file));
      const main = root && root.WebMainResource;
      if (main && main.WebResourceData instanceof Uint8Array) {
        const { htmlToText } = await import('./formats/html.js');
        const parts = [main, ...(root.WebSubframeArchives || []).map((x) => x && x.WebMainResource).filter(Boolean)]
          .filter((r) => /html|xml|text/.test(r.WebResourceMIMEType || 'text/html'));
        const docs = parts.map((r) => htmlToText(decodeText(r.WebResourceData.subarray(0, HTML_BYTES), (r.WebResourceTextEncodingName || 'utf-8').toLowerCase())));
        return { method: 'webarchive', text: docs.map((x) => x.text).join('\n\n'), title: (docs[0] && docs[0].title) || null, meta: { url: main.WebResourceURL } };
      }
      return { method: 'bplist', text: plistToText(root).join('\n') };
    }

    if (det.isText) {
      const t = await import('./formats/textlike.js');
      if (det.kind === 'email') {
        const mail = await import('./formats/mail.js');
        return det.mime === 'application/mbox' || ext === '.mbox' || ext === '.mbx'
          ? { method: 'mbox', ...(await mail.extractMbox(file, { deadline, maxMessages: L.mboxMessages })) }
          : { method: 'eml', ...(await mail.extractEml(await whole(file))) };
      }
      const isHtml = det.language === 'HTML' || det.mime === 'text/html' || det.mime === 'application/xhtml+xml';
      const { text: raw, truncated } = await readText(file, det, isHtml ? HTML_BYTES : L.plainReadBytes);
      const text = raw.replace(/\r\n?/g, '\n');
      let r, method;
      if (isHtml) { const { htmlToText } = await import('./formats/html.js'); r = htmlToText(text); method = 'html'; }
      else if (det.language === 'Jupyter Notebook') { try { r = t.extractIpynb(text); method = 'ipynb'; } catch { r = { text, meta: { invalid: true } }; method = 'code'; } }
      else if (det.language === 'CSV' || det.language === 'TSV' || ['.csv', '.tsv', '.tab'].includes(ext)) { r = t.extractDelimited(text, det.language === 'TSV' || ext === '.tsv' || ext === '.tab' ? '\t' : undefined); method = 'delimited'; }
      else if (det.language === 'SubRip Text' || det.language === 'WebVTT' || det.mime === 'text/vtt' || ext === '.srt' || ext === '.vtt') { r = t.extractSubtitles(text); method = 'subtitles'; }
      else if (det.language === 'JSON' || det.language === 'JSON with Comments' || det.language === 'JSON5') { r = t.extractJson(text); method = 'json'; }
      else if (det.language === 'XML' || det.language === 'SVG' || det.language === 'XML Property List' || det.mime === 'image/svg+xml') { r = t.extractXml(text); method = 'xml'; }
      else if (det.kind === 'code') { r = { text, title: null, meta: {} }; method = 'code'; }
      else if (det.kind === 'data') { r = { text, title: null, meta: {} }; method = 'data'; }
      else { r = t.extractMarkdown(text); method = 'markdown'; }
      const out = { method, ...r, truncated: truncated || !!r.truncated };
      if (det.language && (method === 'code' || method === 'data' || method === 'markdown')) out.language = det.language;
      if (method !== 'markdown' && method !== 'code' && method !== 'data') out.title = r.title || null;
      else if (method !== 'markdown') out.title = null;
      return out;
    }
    return { method: 'none' };
  }

  /** spike result -> ExtractedJS */
  function finish(r, det) {
    const out = blankResult();
    out.method = r.method || '';
    out.truncated = Boolean(r.truncated);
    let text, pagesCp = [];
    if (r.method === 'pdf' && Array.isArray(r.pages)) {
      // pages joined by a blank line; each page segment covers its own text only (as the Mac's P03)
      const parts = [];
      let cp = 0, total = 0;
      for (let i = 0; i < r.pages.length; i++) {
        const p = clean(r.pages[i]);
        if (i > 0) { parts.push('\n\n'); cp += 2; }
        const n = [...p].length;
        if (total + n > L.maxChars) { out.truncated = true; break; }
        parts.push(p);
        if (n > 0) pagesCp.push({ page: i + 1, charStart: cp, charEnd: cp + n });
        cp += n; total += n;
      }
      text = parts.join('');
      if (text.endsWith('\n\n')) text = text.replace(/\n+$/, '');
    } else {
      text = clean(r.text || '');
    }
    const [capped, cut] = capCp(text, L.maxChars);
    out.text = capped;
    if (cut) out.truncated = true;
    const cappedLen = cut ? [...capped].length : Infinity;
    out.pages = pagesCp.filter((p) => p.charEnd <= cappedLen);
    if (r.method === 'pdf') {
      const ocr = (r.ocrPages || []).map(Number).filter((n) => n >= 1);
      out.ocrPages = ocr.slice(0, L.ocrMaxPagesPerPdf);
      out.needsOcr = out.ocrPages.length > 0;
      if (r.meta && r.meta.pages) out.fields.pages = Number(r.meta.pages);
    } else if (r.needsOcr) out.needsOcr = true;
    out.embeddedTitle = cleanTitle(r.title);
    const metaParts = [];
    if (r.metaText) metaParts.push(clean(r.metaText));
    const mt = metaTextOf(r.meta || {});
    if (mt) metaParts.push(mt);
    let meta = metaParts.join('\n');
    if (meta) { const [m, mcut] = capCp(meta, L.maxChars); meta = m; if (mcut) out.truncated = true; }
    out.metaText = meta;
    if (r.cues && r.cues.length) out.cues = normCues(r.cues);
    const language = r.language || null;
    if (language && out.text) {
      out.symbolDefs = symbolDefsOf(lang, language, out.text, L.maxChars);
      const seen = new Set(), list = [];
      for (const s of out.symbolDefs) if (!seen.has(s.name)) { seen.add(s.name); list.push(s.name); }
      try { out.symbols = list.length ? symbolsText(list) : ''; } catch { out.symbols = list.join(' '); }
    }
    out.det = { kind: det.kind, mime: det.mime, lang: det.lang, ext: det.ext, language: det.language || null };
    return out;
  }

  /**
   * @param {Blob|File} file
   * @param {{name?:string, ext?:string, kind?:string, size?:number, mime?:string}} [info]
   * @param {{softMs?:number}} [opt]
   * @returns {Promise<object>} ExtractedJS (never rejects)
   */
  async function extract(file, info = {}, opt = {}) {
    const name = (info && info.name) || file.name || '';
    let det = null;
    try {
      det = await detect(file, name);
      if (!file.size) { const o = blankResult(); o.method = 'empty'; o.det = { kind: det.kind, mime: det.mime, lang: det.lang, ext: det.ext, language: det.language || null }; return o; }
      const r = await run(file, det, opt);
      if (r.method === 'none') { const o = blankResult(); o.method = 'none'; o.error = 'E_UNSUPPORTED_FORMAT'; o.det = det; return o; }
      return finish(r, det);
    } catch (e) {
      const o = blankResult();
      o.method = 'error';
      o.error = codeOf(e);
      o.message = String((e && e.message) || e).slice(0, 200);
      if (det) o.det = { kind: det.kind, mime: det.mime, lang: det.lang, ext: det.ext, language: det.language || null };
      return o;
    }
  }

  return { detect, extract, lang, limits: L };
}
