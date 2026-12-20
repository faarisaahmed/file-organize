// office.js (P08; lifted from docs/spikes/web-formats) - text extraction from the zip+XML office formats, with nothing but zip.js + xml.js (+ html.js for EPUB):
//   docx/docm/dotx, xlsx/xlsm/xltx, pptx/pptm/ppsx, OpenDocument odt/ods/odp, epub.
// Rationale (measured in FINDINGS.md): mammoth (396 KB) only does docx, SheetJS (329 KB+) only sheets; for SEARCH we need
// the words, sheet names, slide notes, headers/footers and the document title - about 250 lines here cover all of them.
// Every member is inflated through readZipEntry() with a byte cap, so a hostile archive cannot blow up memory.
import { openZip } from './zip.js';
import { walkXml, xmlAttr, xmlFirst, decodeXmlText } from './xml.js';
import { htmlToText } from './html.js';

const PART_CAP = 64 << 20;          // one XML part may inflate to at most 64 MiB (constants limits.zipMemberBytes, docs/SPEC.md §7.5)
const TEXT_CAP = 8 << 20;           // stop collecting after ~8 M characters of text per document

class Sink {
  constructor(cap = TEXT_CAP) { this.parts = []; this.len = 0; this.cap = cap; this.truncated = false; }
  add(s) { if (this.len >= this.cap) { this.truncated = true; return false; } this.parts.push(s); this.len += s.length; return true; }
  get full() { return this.len >= this.cap; }
  toString() { return this.parts.join('').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim(); }
}

async function coreProps(zip) {
  const meta = {};
  const core = await zip.text('docProps/core.xml', 1 << 20);
  if (core) for (const [k, tag] of [['title', 'dc:title'], ['author', 'dc:creator'], ['subject', 'dc:subject'], ['keywords', 'cp:keywords'], ['description', 'dc:description'], ['modifiedBy', 'cp:lastModifiedBy'], ['created', 'dcterms:created'], ['modified', 'dcterms:modified']]) {
    const v = xmlFirst(core, tag); if (v) meta[k] = v;
  }
  const app = await zip.text('docProps/app.xml', 1 << 20);
  if (app) for (const [k, tag] of [['application', 'Application'], ['pages', 'Pages'], ['words', 'Words'], ['slides', 'Slides'], ['company', 'Company']]) { const v = xmlFirst(app, tag); if (v) meta[k] = v; }
  return meta;
}

// ------------------------------------------------------------------------------------------------ WordprocessingML
function wordXmlToText(xml, sink) {
  let inT = false, skip = 0;                                             // skip: inside deleted text / field codes / mc:Fallback duplicates
  walkXml(xml, {
    open(tag, attrs, self) {
      if (tag === 'w:t') inT = !self;
      else if (tag === 'w:tab') sink.add('\t');
      else if (tag === 'w:br' || tag === 'w:cr') sink.add('\n');
      else if (tag === 'w:noBreakHyphen') sink.add('-');
      else if ((tag === 'mc:Fallback' || tag === 'w:del' || tag === 'w:instrText' || tag === 'w:delText') && !self) skip++;
    },
    close(tag) {
      if (tag === 'w:t') inT = false;
      else if (tag === 'w:p') sink.add('\n');
      else if (tag === 'w:tc') sink.add('\t');
      else if (tag === 'mc:Fallback' || tag === 'w:del' || tag === 'w:instrText' || tag === 'w:delText') skip--;
    },
    text(s) { if (inT && skip === 0) sink.add(decodeXmlText(s)); },
  });
}

export async function extractDocx(blob) {
  const zip = await openZip(blob);
  const sink = new Sink();
  const names = zip.entries.map((e) => e.name);
  const order = ['word/document.xml', ...names.filter((n) => /^word\/(header|footer)\d*\.xml$/.test(n)).sort(), 'word/footnotes.xml', 'word/endnotes.xml', 'word/comments.xml'];
  for (const part of order) {
    if (!zip.has(part) || sink.full) continue;
    const xml = await zip.text(part, PART_CAP);
    if (part !== 'word/document.xml') sink.add('\n');
    wordXmlToText(xml, sink);
  }
  const meta = await coreProps(zip);
  return { text: sink.toString(), title: meta.title || null, meta, truncated: sink.truncated };
}

// ------------------------------------------------------------------------------------------------ SpreadsheetML
const BUILTIN_DATE_FMT = new Set([14, 15, 16, 17, 18, 19, 20, 21, 22, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 45, 46, 47, 50, 51, 52, 53, 54, 55, 56, 57, 58]);
/** Excel serial date -> ISO string (1900 date system, with its famous leap-year bug) */
function serialToIso(v, date1904) {
  const ms = Math.round((v - (date1904 ? -1462 : 0) - 25569) * 86400000);
  const d = new Date(ms);
  if (isNaN(d)) return String(v);
  const iso = d.toISOString();
  return v % 1 === 0 ? iso.slice(0, 10) : iso.slice(0, 19).replace('T', ' ');
}

export async function extractXlsx(blob, { maxRowsPerSheet = 200000 } = {}) {
  const zip = await openZip(blob);
  const sink = new Sink();
  const meta = await coreProps(zip);
  // shared strings: <si><t>..</t></si> or rich runs <si><r><t>..</t></r>..</si>; phonetic runs <rPh> are skipped
  const shared = [];
  const sst = await zip.text('xl/sharedStrings.xml', PART_CAP);
  if (sst) {
    let cur = null, inT = false, ph = 0;
    walkXml(sst, {
      open(tag, a, self) { if (tag === 'si') cur = ''; else if (tag === 't') inT = !self; else if (tag === 'rPh' && !self) ph++; },
      close(tag) { if (tag === 'si') { shared.push(cur ?? ''); cur = null; } else if (tag === 't') inT = false; else if (tag === 'rPh') ph--; },
      text(s) { if (inT && ph === 0 && cur !== null) cur += decodeXmlText(s); },
    });
  }
  // which cell styles are dates?
  const dateStyle = [];
  const styles = await zip.text('xl/styles.xml', PART_CAP);
  if (styles) {
    const custom = new Map();
    let inXfs = false;
    walkXml(styles, {
      open(tag, a) {
        if (tag === 'numFmt') custom.set(Number(xmlAttr(a, 'numFmtId')), xmlAttr(a, 'formatCode') || '');
        else if (tag === 'cellXfs') inXfs = true;
        else if (tag === 'xf' && inXfs) {
          const id = Number(xmlAttr(a, 'numFmtId') || 0), code = custom.get(id);
          dateStyle.push(code !== undefined ? /[dmyhs]/i.test(code.replace(/"[^"]*"|\[[^\]]*\]|\\./g, '')) && !/^[#0?,. %E+-]+$/.test(code) : BUILTIN_DATE_FMT.has(id));
        }
      },
      close(tag) { if (tag === 'cellXfs') inXfs = false; },
    });
  }
  // workbook -> sheet names in order, via relationships
  const wb = await zip.text('xl/workbook.xml', PART_CAP) || '';
  const rels = await zip.text('xl/_rels/workbook.xml.rels', 1 << 20) || '';
  const target = new Map();
  walkXml(rels, { open(tag, a) { if (tag === 'Relationship') target.set(xmlAttr(a, 'Id'), xmlAttr(a, 'Target')); } });
  const sheets = [];
  let date1904 = false;
  walkXml(wb, { open(tag, a) {
    if (tag === 'sheet') { const t = target.get(xmlAttr(a, 'r:id')) || ''; sheets.push({ name: xmlAttr(a, 'name') || '', path: t.startsWith('/') ? t.slice(1) : 'xl/' + t, state: xmlAttr(a, 'state') }); } else if (tag === 'workbookPr') date1904 = xmlAttr(a, 'date1904') === '1' || xmlAttr(a, 'date1904') === 'true';
  } });
  meta.sheets = sheets.map((s) => s.name);
  let cells = 0, rows = 0;
  for (const sh of sheets) {
    if (sink.full) break;
    sink.add(`\n# ${sh.name}\n`);
    const xml = await zip.text(sh.path, PART_CAP);
    if (!xml) continue;
    let type = '', style = 0, inV = false, inIs = false, first = true, rowN = 0, val = '';
    walkXml(xml, {
      open(tag, a, self) {
        if (tag === 'row') { first = true; rowN++; } else if (tag === 'c') { type = xmlAttr(a, 't') || 'n'; style = Number(xmlAttr(a, 's') || 0); val = ''; } else if (tag === 'v') inV = !self; else if (tag === 't' && type === 'inlineStr') inIs = !self;
      },
      close(tag) {
        if (tag === 'v') inV = false; else if (tag === 't') inIs = false;
        else if (tag === 'c') {
          if (val === '' || rowN > maxRowsPerSheet) return;
          let out = val;
          if (type === 's') out = shared[Number(val)] ?? '';
          else if (type === 'b') out = val === '1' ? 'TRUE' : 'FALSE';
          else if (type === 'n' && dateStyle[style]) out = serialToIso(Number(val), date1904);
          else if (type === 'n' && val.length > 15) out = String(Number(val));               // 1234.5000000000002 -> 1234.5
          else out = decodeXmlText(val);
          if (out !== '') { sink.add((first ? '' : '\t') + out); first = false; cells++; }
        } else if (tag === 'row') { if (!first) { sink.add('\n'); rows++; } }
      },
      text(s) { if (inV || inIs) val += s; },
    });
  }
  meta.cells = cells; meta.rows = rows;
  return { text: sink.toString(), title: meta.title || null, meta, truncated: sink.truncated };
}

// ------------------------------------------------------------------------------------------------ PresentationML
function drawingXmlToText(xml, sink) {
  let inT = false, fld = 0;
  walkXml(xml, {
    open(tag, a, self) { if (tag === 'a:t') inT = !self; else if (tag === 'a:br') sink.add('\n'); else if (tag === 'a:fld' && !self) fld++; },
    close(tag) { if (tag === 'a:t') inT = false; else if (tag === 'a:p') sink.add('\n'); else if (tag === 'a:fld') fld--; else if (tag === 'a:tc') sink.add('\t'); },
    text(s) { if (inT && fld === 0) sink.add(decodeXmlText(s)); },                               // a:fld = slide number / date placeholders
  });
}
const relTargets = (xml) => { const out = []; walkXml(xml || '', { open(tag, a) { if (tag === 'Relationship') out.push({ id: xmlAttr(a, 'Id'), type: xmlAttr(a, 'Type') || '', target: xmlAttr(a, 'Target') || '' }); } }); return out; };
const resolve = (base, target) => { if (target.startsWith('/')) return target.slice(1); const parts = base.split('/'); parts.pop(); for (const seg of target.split('/')) { if (seg === '..') parts.pop(); else if (seg !== '.') parts.push(seg); } return parts.join('/'); };

export async function extractPptx(blob) {
  const zip = await openZip(blob);
  const sink = new Sink();
  const meta = await coreProps(zip);
  const pres = await zip.text('ppt/presentation.xml', PART_CAP) || '';
  const rels = new Map(relTargets(await zip.text('ppt/_rels/presentation.xml.rels', 1 << 20)).map((r) => [r.id, r.target]));
  let slides = [];
  walkXml(pres, { open(tag, a) { if (tag === 'p:sldId') { const t = rels.get(xmlAttr(a, 'r:id')); if (t) slides.push(resolve('ppt/presentation.xml', t)); } } });
  if (slides.length === 0) slides = zip.entries.map((e) => e.name).filter((n) => /^ppt\/slides\/slide\d+\.xml$/.test(n)).sort((a, b) => parseInt(a.slice(16), 10) - parseInt(b.slice(16), 10));
  meta.slides = slides.length;
  let n = 0;
  for (const path of slides) {
    if (sink.full) break;
    n++;
    const xml = await zip.text(path, PART_CAP);
    if (!xml) continue;
    sink.add(`\n# Slide ${n}\n`);
    drawingXmlToText(xml, sink);
    const relPath = path.replace(/([^/]+)$/, '_rels/$1.rels');
    const notes = relTargets(await zip.text(relPath, 1 << 20)).find((r) => r.type.endsWith('/notesSlide'));
    if (notes) { const nx = await zip.text(resolve(path, notes.target), PART_CAP); if (nx) { sink.add('Notes: '); drawingXmlToText(nx, sink); } }
  }
  return { text: sink.toString(), title: meta.title || null, meta, truncated: sink.truncated };
}

// ------------------------------------------------------------------------------------------------ OpenDocument (odt / ods / odp)
export async function extractOdf(blob) {
  const zip = await openZip(blob);
  const sink = new Sink();
  const meta = {};
  const m = await zip.text('meta.xml', 1 << 20);
  if (m) for (const [k, tag] of [['title', 'dc:title'], ['author', 'dc:creator'], ['subject', 'dc:subject'], ['description', 'dc:description'], ['created', 'meta:creation-date'], ['modified', 'dc:date'], ['application', 'meta:generator']]) { const v = xmlFirst(m, tag); if (v) meta[k] = v; }
  const xml = await zip.text('content.xml', PART_CAP);
  if (xml === null) throw new Error('content.xml missing (encrypted or not OpenDocument)');
  let depthP = 0, skip = 0, sheets = 0, pages = 0, cell = 0;
  walkXml(xml, {
    open(tag, a, self) {
      if (tag === 'text:p' || tag === 'text:h') { if (!self) depthP++; } else if (tag === 'text:s') sink.add(' '.repeat(Math.min(Number(xmlAttr(a, 'text:c') || 1), 100)));
      else if (tag === 'text:tab') sink.add('\t'); else if (tag === 'text:line-break') sink.add('\n');
      else if (tag === 'table:table-cell') { if (!self) cell++; } else if (tag === 'table:table') { sheets++; const nm = xmlAttr(a, 'table:name'); if (nm) sink.add(`\n# ${nm}\n`); } else if (tag === 'draw:page') { pages++; sink.add(`\n# Slide ${pages}${xmlAttr(a, 'draw:name') ? ': ' + xmlAttr(a, 'draw:name') : ''}\n`); } else if (tag === 'presentation:notes' && !self) sink.add('Notes: ');
      else if ((tag === 'text:tracked-changes' || tag === 'office:automatic-styles' || tag === 'office:font-face-decls') && !self) skip++;
    },
    close(tag) {
      if (tag === 'text:p' || tag === 'text:h') { depthP--; sink.add(cell > 0 ? ' ' : '\n'); } else if (tag === 'table:table-cell') { cell = Math.max(0, cell - 1); sink.add('\t'); } else if (tag === 'table:table-row') sink.add('\n');
      else if (tag === 'text:tracked-changes' || tag === 'office:automatic-styles' || tag === 'office:font-face-decls') skip--;
    },
    text(s) { if (depthP > 0 && skip === 0) sink.add(decodeXmlText(s)); },
  });
  if (sheets) meta.tables = sheets; if (pages) meta.slides = pages;
  return { text: sink.toString().replace(/ \t/g, '\t').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n'), title: meta.title || null, meta, truncated: sink.truncated };
}

// ------------------------------------------------------------------------------------------------ EPUB
export async function extractEpub(blob) {
  const zip = await openZip(blob);
  const container = await zip.text('META-INF/container.xml', 1 << 20);
  let opfPath = null;
  if (container) walkXml(container, { open(tag, a) { if (tag.endsWith('rootfile') && !opfPath) opfPath = xmlAttr(a, 'full-path'); } });
  if (!opfPath) opfPath = zip.entries.map((e) => e.name).find((n) => n.endsWith('.opf'));
  if (!opfPath) throw new Error('no OPF package document');
  if (zip.has('META-INF/encryption.xml') && /EncryptedData/.test(await zip.text('META-INF/encryption.xml', 1 << 20) || '') && zip.has('META-INF/rights.xml')) throw new Error('DRM-protected EPUB');
  const opf = await zip.text(opfPath, 8 << 20) || '';
  const meta = {};
  for (const [k, tag] of [['title', 'dc:title'], ['author', 'dc:creator'], ['language', 'dc:language'], ['publisher', 'dc:publisher'], ['description', 'dc:description'], ['date', 'dc:date'], ['identifier', 'dc:identifier']]) { const v = xmlFirst(opf, tag); if (v) meta[k] = v; }
  const items = new Map(), spine = [];
  walkXml(opf, { open(tag, a) {
    const t = tag.includes(':') ? tag.slice(tag.indexOf(':') + 1) : tag;
    if (t === 'item') items.set(xmlAttr(a, 'id'), { href: xmlAttr(a, 'href') || '', type: xmlAttr(a, 'media-type') || '' }); else if (t === 'itemref') spine.push(xmlAttr(a, 'idref'));
  } });
  const sink = new Sink();
  let chapters = 0;
  for (const id of spine) {
    if (sink.full) break;
    const it = items.get(id);
    if (!it || !/x?html|xml/.test(it.type)) continue;
    const html = await zip.text(resolve(opfPath, decodeURIComponent(it.href.split('#')[0])), 32 << 20);
    if (html === null) continue;
    chapters++;
    sink.add(htmlToText(html).text + '\n\n');
  }
  meta.chapters = chapters;
  return { text: sink.toString(), title: meta.title || null, meta, truncated: sink.truncated };
}
