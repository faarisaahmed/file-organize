// detect.js - detect(blob, name) -> { kind, mime, ext, language?, hl?, encoding?, isText, container?, magicExt?, mismatch? }
//
// Order of evidence (strongest first):
//   1. magic bytes in the first 16 KiB                       (filetypes.js MAGIC + container refinement below)
//   2. container sub-type: zip (docx/xlsx/pptx/odt/epub/iWork/jar/apk...) via its central directory, OLE2 (doc/xls/ppt/msg) via stream names
//   3. text or binary + encoding                              (sniff.js)
//   4. text signatures (svg/html/plist/vcard/mbox/eml/vtt) and programming-language recognition (lang.js, shared languages.json)
//   5. the file extension                                     (filetypes.js EXT_KIND - same table as the Mac engine)
// Reads at most: 16 KiB head, + for zips the central directory (two small slices), + for OLE one 2-4 KiB slice.
// A browser File's own .type is ignored: it is derived from the extension by the OS and empty for most formats.
import { EXT_KIND, EXT_MIME, COMPOUND_EXTS, MAGIC } from './filetypes.js';
import { sniffText, decodeText } from './sniff.js';
import { readZipDirectory } from './zip.js';
import { oleSubtype } from './ole.js';

export const HEAD_BYTES = 16384;
const hexToBytes = (h) => Uint8Array.from(h.match(/../g), (x) => parseInt(x, 16));
const SIGS = MAGIC.map(([offset, hex, mime, kind, ext]) => ({ offset, bytes: hexToBytes(hex), mime, kind, ext }));
const ascii = (b, o, n) => String.fromCharCode(...b.subarray(o, o + n));
const startsWith = (b, sig, off) => { if (off + sig.length > b.length) return false; for (let i = 0; i < sig.length; i++) if (b[off + i] !== sig[i]) return false; return true; };

export function splitExt(name) {
  const base = name.slice(Math.max(name.lastIndexOf('/'), name.lastIndexOf('\\')) + 1).toLowerCase();
  for (const c of COMPOUND_EXTS) if (base.endsWith(c) && base.length > c.length) return c;
  const i = base.lastIndexOf('.');
  return i > 0 ? base.slice(i) : '';
}

const ODF = { text: ['.odt', 'document'], spreadsheet: ['.ods', 'spreadsheet'], presentation: ['.odp', 'presentation'], graphics: ['.odg', 'design'], 'text-template': ['.ott', 'document'], 'spreadsheet-template': ['.ots', 'spreadsheet'], 'presentation-template': ['.otp', 'presentation'] };
const ZIP_EXT_KINDS = new Set(['.docx', '.docm', '.dotx', '.xlsx', '.xlsm', '.xlsb', '.xltx', '.pptx', '.pptm', '.ppsx', '.potx', '.odt', '.ods', '.odp', '.pages', '.numbers', '.key', '.epub', '.jar', '.war', '.ear', '.apk', '.ipa', '.whl', '.egg', '.nupkg', '.vsix', '.crx', '.xpi', '.aar', '.cbz', '.kmz', '.sketch', '.fig', '.xd', '.3mf', '.usdz', '.vsdx', '.idml', '.kra', '.procreate', '.docset', '.apkg', '.ibooks', '.xps', '.oxps', '.drawio', '.afdesign']);

async function zipSubtype(blob, head, ext) {
  // ODF and EPUB put an uncompressed "mimetype" member first: readable straight from the head
  if (head.length > 38 && ascii(head, 30, 8) === 'mimetype' && head[8] === 0) {
    const len = head[18] | (head[19] << 8), mt = ascii(head, 38, Math.min(len, 80));
    if (mt === 'application/epub+zip') return { ext: '.epub', kind: 'ebook', mime: mt };
    const m = /^application\/vnd\.oasis\.opendocument\.([a-z-]+)/.exec(mt);
    if (m && ODF[m[1]]) return { ext: ODF[m[1]][0], kind: ODF[m[1]][1], mime: mt };
  }
  let names;
  try { names = (await readZipDirectory(blob, { maxEntries: 5000, maxDirectoryBytes: 4 << 20 })).entries.map((e) => e.name); } catch { return null; }
  const has = (n) => names.includes(n), any = (p) => names.some((n) => n.startsWith(p));
  const O = 'application/vnd.openxmlformats-officedocument.';
  if (has('[Content_Types].xml')) {
    if (has('word/document.xml')) return { ext: '.docx', kind: 'document', mime: O + 'wordprocessingml.document' };
    if (has('xl/workbook.xml')) return { ext: '.xlsx', kind: 'spreadsheet', mime: O + 'spreadsheetml.sheet' };
    if (has('xl/workbook.bin')) return { ext: '.xlsb', kind: 'spreadsheet', mime: 'application/vnd.ms-excel.sheet.binary.macroenabled.12' };
    if (has('ppt/presentation.xml')) return { ext: '.pptx', kind: 'presentation', mime: O + 'presentationml.presentation' };
    if (any('visio/')) return { ext: '.vsdx', kind: 'design', mime: 'application/vnd.ms-visio.drawing' };
    if (any('Documents/') && any('FixedDocumentSequence')) return { ext: '.xps', kind: 'document', mime: 'application/vnd.ms-xpsdocument' };
    if (has('3D/3dmodel.model')) return { ext: '.3mf', kind: 'design', mime: 'model/3mf' };
  }
  if (has('Index/Document.iwa') || has('Index.zip')) {     // Apple iWork: the three apps share the container; tell them apart by content, then by extension
    if (ext === '.numbers' || any('Index/Tables/')) return { ext: '.numbers', kind: 'spreadsheet', mime: EXT_MIME['.numbers'] };
    if (ext === '.key' || names.some((n) => /^Index\/(Slide|TemplateSlide|MasterSlide)/.test(n))) return { ext: '.key', kind: 'presentation', mime: EXT_MIME['.key'] };
    return { ext: '.pages', kind: 'document', mime: EXT_MIME['.pages'] };
  }
  if (has('META-INF/container.xml')) return { ext: '.epub', kind: 'ebook', mime: 'application/epub+zip' };
  if (has('AndroidManifest.xml') && has('classes.dex')) return { ext: '.apk', kind: 'app', mime: 'application/vnd.android.package-archive' };
  if (names.some((n) => /^Payload\/[^/]+\.app\//.test(n))) return { ext: '.ipa', kind: 'app', mime: 'application/octet-stream' };
  if (has('META-INF/MANIFEST.MF')) return { ext: '.jar', kind: 'archive', mime: 'application/java-archive' };
  if (has('document.json') && has('meta.json') && any('pages/')) return { ext: '.sketch', kind: 'design', mime: 'application/x-sketch' };
  if (has('doc.kml')) return { ext: '.kmz', kind: 'data', mime: 'application/vnd.google-earth.kmz' };
  if (ZIP_EXT_KINDS.has(ext) && EXT_KIND[ext]) return { ext, kind: EXT_KIND[ext], mime: EXT_MIME[ext] || 'application/zip' };
  return null;
}

/** names of the root streams of an OLE2 file, reading only the first directory sectors */
async function oleNames(blob, head) {
  const d = new DataView(head.buffer, head.byteOffset, head.byteLength);
  const ss = 1 << d.getUint16(30, true), dirStart = d.getUint32(48, true);
  if (ss !== 512 && ss !== 4096) return [];
  const off = (dirStart + 1) * ss;
  const buf = new Uint8Array(await blob.slice(off, off + Math.max(2048, ss)).arrayBuffer()), dv = new DataView(buf.buffer);
  const names = [];
  for (let o = 0; o + 128 <= buf.length; o += 128) {
    const len = dv.getUint16(o + 64, true); if (len < 2 || len > 64 || buf[o + 66] === 0) continue;
    let s = ''; for (let i = 0; i < len - 2; i += 2) s += String.fromCharCode(dv.getUint16(o + i, true));
    names.push(s);
  }
  return names;
}

const FTYP_IMAGE = { heic: '.heic', heix: '.heic', hevc: '.heic', heim: '.heic', heis: '.heic', mif1: '.heif', msf1: '.heif', avif: '.avif', avis: '.avif', 'crx ': '.cr3' };

/** refine container formats whose first bytes are shared by many types */
function refine(sig, head, ext) {
  let { mime, kind, ext: mext } = sig;
  if (mime === 'application/ogg') {
    const s = ascii(head, 28, 8);
    if (s.startsWith('OpusHead')) { mime = 'audio/opus'; mext = '.opus'; } else if (s.startsWith('\x01vorbis')) { mime = 'audio/ogg'; } else if (s.startsWith('\x80theora')) { mime = 'video/ogg'; kind = 'video'; mext = '.ogv'; } else if (ext === '.ogv') { kind = 'video'; mime = 'video/ogg'; }
  } else if (mime === 'video/x-matroska') {
    const s = ascii(head, 0, 64);
    if (s.includes('webm')) { mime = 'video/webm'; mext = '.webm'; }
    if (ext === '.mka' || ext === '.weba') { kind = 'audio'; mime = ext === '.weba' ? 'audio/webm' : 'audio/x-matroska'; }
  } else if (mime === 'image/tiff') {
    if (EXT_KIND[ext] === 'image' && ext !== '.tif' && ext !== '.tiff') mext = ext;       // TIFF-based camera raw: CR2 NEF ARW DNG ...
  } else if (mime === 'application/gzip') {
    if (ext === '.svgz') { kind = 'image'; mime = 'image/svg+xml'; }
  }
  return { mime, kind, ext: mext };
}

function magic(head, ext) {
  for (const sig of SIGS) if (startsWith(head, sig.bytes, sig.offset)) return refine(sig, head, ext);
  if (head.length >= 12) {
    const four = ascii(head, 0, 4), sub = ascii(head, 8, 4);
    if (four === 'RIFF') {
      if (sub === 'WEBP') return { mime: 'image/webp', kind: 'image', ext: '.webp' };
      if (sub === 'WAVE') return { mime: 'audio/wav', kind: 'audio', ext: '.wav' };
      if (sub === 'AVI ') return { mime: 'video/x-msvideo', kind: 'video', ext: '.avi' };
    }
    if (four === 'FORM' && (sub === 'AIFF' || sub === 'AIFC')) return { mime: 'audio/aiff', kind: 'audio', ext: '.aiff' };
    if (ascii(head, 4, 4) === 'ftyp') {
      const brands = [sub]; const len = Math.min(((head[0] << 24) | (head[1] << 16) | (head[2] << 8) | head[3]) >>> 0, 64);
      for (let o = 16; o + 4 <= len; o += 4) brands.push(ascii(head, o, 4));
      for (const b of brands) if (FTYP_IMAGE[b]) return { mime: EXT_MIME[FTYP_IMAGE[b]] || 'image/' + FTYP_IMAGE[b].slice(1), kind: 'image', ext: FTYP_IMAGE[b] };
      if (sub === 'qt  ') return { mime: 'video/quicktime', kind: 'video', ext: '.mov' };
      if (sub.startsWith('M4A') || sub.startsWith('M4B') || ext === '.m4a' || ext === '.m4b' || ext === '.m4r') return { mime: 'audio/mp4', kind: 'audio', ext: '.m4a' };
      if (sub.startsWith('3g')) return { mime: 'video/3gpp', kind: 'video', ext: '.3gp' };
      return { mime: 'video/mp4', kind: 'video', ext: '.mp4' };
    }
    if (four === 'BM' + ascii(head, 2, 2) && head[6] === 0 && head[7] === 0 && head[8] === 0 && head[9] === 0) return { mime: 'image/bmp', kind: 'image', ext: '.bmp' };
    if (head[0] === 0x4d && head[1] === 0x5a) return { mime: 'application/vnd.microsoft.portable-executable', kind: 'app', ext: '.exe' };
    if (head[0] === 0xca && head[1] === 0xfe && head[2] === 0xba && head[3] === 0xbe) return head[4] === 0 && head[5] === 0 && head[6] === 0 && head[7] < 20 ? { mime: 'application/x-mach-binary', kind: 'app', ext: '' } : { mime: 'application/java-vm', kind: 'app', ext: '.class' };
    if (head[0] === 0x47 && head.length > 376 && head[188] === 0x47 && head[376] === 0x47) return { mime: 'video/mp2t', kind: 'video', ext: '.ts' };   // MPEG transport stream (NOT TypeScript)
  }
  for (let i = 1; i < Math.min(head.length - 5, 1024); i++) if (head[i] === 0x25 && head[i + 1] === 0x50 && head[i + 2] === 0x44 && head[i + 3] === 0x46 && head[i + 4] === 0x2d) return { mime: 'application/pdf', kind: 'pdf', ext: '.pdf' };   // junk before %PDF-
  return null;
}

/** signatures that only make sense once we know the file is text */
function textSignature(t, ext) {
  const s = t.slice(0, 2048).replace(/^\ufeff/, '').trimStart();
  if (/^(?:<\?xml[^>]*>\s*)?(?:<!--[\s\S]*?-->\s*)*(?:<!DOCTYPE svg[^>]*>\s*)?<svg[\s>]/i.test(s)) return { mime: 'image/svg+xml', kind: 'image', ext: '.svg' };
  if (/^(?:<!--[\s\S]*?-->\s*)*<!DOCTYPE html|^<html[\s>]/i.test(s)) return { mime: 'text/html', kind: 'document', ext: '.html' };
  if (/^<\?xml[^>]*>\s*(?:<\?mso-application progid="Word\.Document"\?>|<w:wordDocument\b)/.test(s)) return { mime: 'application/msword', kind: 'document', ext: '.xml' };
  if (/^BEGIN:VCARD\b/i.test(s)) return { mime: 'text/vcard', kind: 'data', ext: '.vcf' };
  if (/^BEGIN:VCALENDAR\b/i.test(s)) return { mime: 'text/calendar', kind: 'data', ext: '.ics' };
  if (/^WEBVTT(?:[ \t\r\n]|$)/.test(s)) return { mime: 'text/vtt', kind: 'text', ext: '.vtt' };
  if (/^From [^\r\n]+\r?\n(?:[A-Za-z-]+:[^\r\n]*\r?\n(?:[ \t][^\r\n]*\r?\n)*){2}/.test(s)) return { mime: 'application/mbox', kind: 'email', ext: '.mbox' };
  if ((ext === '' || ext === '.eml' || ext === '.emlx' || ext === '.txt' || ext === '.msg') && /^(?:[A-Za-z-]+:[^\r\n]*\r?\n(?:[ \t][^\r\n]*\r?\n)*){3}/.test(s) && /^(?:Received|Return-Path|From|To|Subject|Date|Message-ID|MIME-Version|Delivered-To):/im.test(s) && /^(?:From|Subject|Message-ID):/im.test(s)) return { mime: 'message/rfc822', kind: 'email', ext: '.eml' };
  return null;
}

/**
 * @param {{detect:(name:string, head:string|null)=>any}} lang   createDetector(languages.json) from lang.js
 */
export function createFileDetector(lang, { preferredLegacyEncoding = 'windows-1252' } = {}) {
  /** @param {Blob} blob  @param {string} name */
  async function detect(blob, name) {
    const ext = splitExt(name);
    const head = new Uint8Array(await blob.slice(0, HEAD_BYTES).arrayBuffer());
    const out = { kind: 'other', mime: 'application/octet-stream', ext, language: null, hl: null, encoding: null, isText: false, container: null };

    let m = magic(head, ext);
    if (m) {
      if (m.mime === 'application/zip') {
        out.container = 'zip';
        m = (await zipSubtype(blob, head, ext)) || m;
      } else if (m.mime === 'application/x-ole-storage') {
        out.container = 'ole';
        m = oleSubtype(await oleNames(blob, head)) || { mime: EXT_MIME[ext] || m.mime, kind: EXT_KIND[ext] || 'other', ext };
      } else if (m.mime === 'application/gzip' && (ext === '.tgz' || ext === '.tar.gz')) m = { ...m, ext };
      out.kind = m.kind; out.mime = m.mime;
      if (m.ext && m.ext !== ext) out.magicExt = m.ext;
      // the content disagrees with the name (a .png that is really a zip, a PDF without extension...)
      if (ext && EXT_KIND[ext] && EXT_KIND[ext] !== m.kind && !(m.kind === 'archive' && out.container === 'zip')) out.mismatch = true;
      // generic containers: let a known extension pick the more specific kind (.cbz comic, .whl, .dmg ...)
      if (m.kind === 'archive' && EXT_KIND[ext] && ['ebook', 'app', 'design', 'data'].includes(EXT_KIND[ext]) && out.container === 'zip') out.kind = EXT_KIND[ext];
      // binary property lists are a container too: .webarchive (document), .nib ... keep the extension's kind
      if (m.mime === 'application/x-bplist' && EXT_KIND[ext] && ext !== '.plist') { out.kind = EXT_KIND[ext]; out.mismatch = undefined; }
      return out;
    }

    const sn = sniffText(head, blob.size > head.length, preferredLegacyEncoding);
    if (!sn.isText) {
      out.kind = EXT_KIND[ext] || 'other'; out.mime = EXT_MIME[ext] || out.mime;
      if (blob.size > 512 && (ext === '.dmg' || !EXT_KIND[ext])) {                           // Apple disk image: "koly" trailer in the last 512 bytes
        const tail = new Uint8Array(await blob.slice(blob.size - 512, blob.size - 508).arrayBuffer());
        if (ascii(tail, 0, 4) === 'koly') { out.kind = 'archive'; out.mime = 'application/x-apple-diskimage'; if (ext !== '.dmg') out.magicExt = '.dmg'; }
      }
      return out;
    }
    out.isText = true; out.encoding = sn.encoding;
    const text = decodeText(head, sn.encoding);
    const sig = textSignature(text, ext);
    const l = lang.detect(name, text);
    if (l) { out.language = l.language; out.hl = l.hl; out.languageSource = l.source; }
    if (sig && !(l && l.type === 'programming' && l.source !== 'default')) {
      out.kind = sig.kind; out.mime = sig.mime; if (sig.ext !== ext) out.magicExt = sig.ext;
    } else if (l) {
      // programming languages are always "code"; for markup/data/prose the extension table may know better (.bib -> text, .html -> document)
      out.kind = l.type !== 'programming' && l.kind === 'code' && EXT_KIND[ext] ? EXT_KIND[ext] : l.kind;
      out.mime = EXT_MIME[ext] || 'text/plain';
    } else {
      const k = EXT_KIND[ext];
      out.kind = k && ['text', 'data', 'code', 'document', 'spreadsheet', 'email', 'design'].includes(k) ? k : 'text';
      out.mime = k === out.kind ? EXT_MIME[ext] || 'text/plain' : 'text/plain';
      if (k && k !== out.kind) out.mismatch = true;                                        // e.g. "photo.png" that is really a text file
    }
    return out;
  }
  return { detect };
}
