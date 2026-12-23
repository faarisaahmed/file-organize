// detect.js (P08; lifted from docs/spikes/web-formats/site/js/formats/detect.js) - deep type detection in the extract
// worker for the browser `meta` stage (docs/SPEC.md §7.1).
//
//   const d = createFileDetector(shared)            shared = {filetypes, languages} (site/app/shared/*.json)
//   await d.detect(blob, name) -> {ext, kind, mime, lang, language, hl, encoding, isText, container, magicExt?, mismatch?,
//                                 encrypted?}
//
// Order of evidence (strongest first):
//   1. magic bytes in the first 16 KiB (MAGIC + container refinement below)
//   2. container sub-type: zip (docx/xlsx/pptx/odt/epub/iWork/jar/apk...) via its central directory, OLE2 (doc/xls/ppt/msg)
//      via stream names (an OLE file holding an `EncryptedPackage` stream is a password-protected OOXML file)
//   3. text or binary + encoding (sniff.js)
//   4. text signatures (svg/html/plist/vcard/mbox/eml/vtt) and programming-language recognition (core/lang.js)
//   5. the file extension (shared/filetypes.json, the same table core/filetypes.js classify() and the Mac use)
// Agreement with tests/vectors/filetypes.json (name-based classify): an empty file, or a file whose content is
// not decisive, gets exactly classify()'s kind/mime/lang. Content overrides the extension only on evidence (magic bytes,
// a container sub-type, a text signature for extension-less files, or text content behind an unknown/binary
// extension); `mismatch` is set when content and extension disagree. Same rule as the Mac's sift.formats.detect.
// Reads at most: 16 KiB head, + for zips the central directory (two small slices), + for OLE one 2-4 KiB slice.
// A browser File's own .type is ignored: it is derived from the extension by the OS and empty for most formats.
import { sniffText, decodeText } from './sniff.js';
import { readZipDirectory } from './zip.js';
import { oleSubtype } from './ole.js';
import { classify, splitExt as coreSplitExt } from '../../../core/filetypes.js';
import { createDetector, langId } from '../../../core/lang.js';

// Magic signatures: [offset, hex, mime, kind, ext].  First match wins; containers (zip / ole / riff / ftyp / ebml / ogg) are refined in detect.js.
export const MAGIC = [
  [0, '25504446', 'application/pdf', 'pdf', '.pdf'],
  [0, '504b0304', 'application/zip', 'archive', '.zip'], [0, '504b0506', 'application/zip', 'archive', '.zip'], [0, '504b0708', 'application/zip', 'archive', '.zip'],
  [0, 'd0cf11e0a1b11ae1', 'application/x-ole-storage', 'other', ''],
  [0, '89504e470d0a1a0a', 'image/png', 'image', '.png'], [0, 'ffd8ff', 'image/jpeg', 'image', '.jpg'], [0, '474946383761', 'image/gif', 'image', '.gif'], [0, '474946383961', 'image/gif', 'image', '.gif'],
  [0, '49492a00', 'image/tiff', 'image', '.tiff'], [0, '4d4d002a', 'image/tiff', 'image', '.tiff'], [0, '00000100', 'image/x-icon', 'image', '.ico'], [0, '38425053', 'image/vnd.adobe.photoshop', 'design', '.psd'],
  [0, 'ff0a', 'image/jxl', 'image', '.jxl'], [0, '0000000c4a584c200d0a870a', 'image/jxl', 'image', '.jxl'], [0, '69636e73', 'image/icns', 'image', '.icns'], [0, '716f6966', 'image/qoi', 'image', '.qoi'],
  [0, '494433', 'audio/mpeg', 'audio', '.mp3'], [0, 'fffb', 'audio/mpeg', 'audio', '.mp3'], [0, 'fff3', 'audio/mpeg', 'audio', '.mp3'], [0, 'fff2', 'audio/mpeg', 'audio', '.mp3'],
  [0, '664c6143', 'audio/flac', 'audio', '.flac'], [0, '4d546864', 'audio/midi', 'audio', '.mid'], [0, '2321414d52', 'audio/amr', 'audio', '.amr'], [0, '63616666', 'audio/x-caf', 'audio', '.caf'],
  [0, '4f676753', 'application/ogg', 'audio', '.ogg'], [0, '1a45dfa3', 'video/x-matroska', 'video', '.mkv'],
  [0, '3026b2758e66cf11', 'video/x-ms-asf', 'video', '.asf'], [0, '464c5601', 'video/x-flv', 'video', '.flv'], [0, '000001ba', 'video/mpeg', 'video', '.mpg'], [0, '000001b3', 'video/mpeg', 'video', '.mpg'],
  [0, '1f8b', 'application/gzip', 'archive', '.gz'], [0, '425a68', 'application/x-bzip2', 'archive', '.bz2'], [0, 'fd377a585a00', 'application/x-xz', 'archive', '.xz'], [0, '28b52ffd', 'application/zstd', 'archive', '.zst'],
  [0, '377abcaf271c', 'application/x-7z-compressed', 'archive', '.7z'], [0, '526172211a07', 'application/vnd.rar', 'archive', '.rar'], [257, '7573746172', 'application/x-tar', 'archive', '.tar'],
  [0, '4d534346', 'application/vnd.ms-cab-compressed', 'archive', '.cab'], [0, '78617221', 'application/x-xar', 'archive', '.xar'], [0, '213c617263683e0a', 'application/x-archive', 'archive', '.ar'],
  [0, 'edabeedb', 'application/x-rpm', 'archive', '.rpm'], [0, '04224d18', 'application/x-lz4', 'archive', '.lz4'],
  [0, '53514c69746520666f726d6174203300', 'application/vnd.sqlite3', 'data', '.sqlite'], [0, '62706c6973743030', 'application/x-bplist', 'data', '.plist'],
  [0, '50415231', 'application/vnd.apache.parquet', 'data', '.parquet'], [0, '894844460d0a1a0a', 'application/x-hdf5', 'data', '.h5'], [0, '934e554d5059', 'application/x-npy', 'data', '.npy'],
  [0, '0001000000', 'font/ttf', 'font', '.ttf'], [0, '4f54544f', 'font/otf', 'font', '.otf'], [0, '74746366', 'font/collection', 'font', '.ttc'], [0, '774f4646', 'font/woff', 'font', '.woff'], [0, '774f4632', 'font/woff2', 'font', '.woff2'],
  [0, 'cffaedfe', 'application/x-mach-binary', 'app', ''], [0, 'cefaedfe', 'application/x-mach-binary', 'app', ''], [0, 'feedfacf', 'application/x-mach-binary', 'app', ''], [0, 'feedface', 'application/x-mach-binary', 'app', ''],
  [0, '7f454c46', 'application/x-elf', 'app', ''], [0, '0061736d', 'application/wasm', 'app', '.wasm'], [0, '6465780a', 'application/x-dex', 'app', '.dex'],
  [0, '7b5c727466', 'application/rtf', 'document', '.rtf'], [0, '25215053', 'application/postscript', 'document', '.ps'],
  [0, '41542654464f524d', 'image/vnd.djvu', 'ebook', '.djvu'], [60, '424f4f4b4d4f4249', 'application/x-mobipocket-ebook', 'ebook', '.mobi'],
  [0, '67696d7020786366', 'image/x-xcf', 'design', '.xcf'], [0, '676c5446', 'model/gltf-binary', 'design', '.glb'], [0, '424c454e444552', 'application/x-blender', 'design', '.blend'], [0, '41433130', 'image/vnd.dwg', 'design', '.dwg'],
];

let EXT_KIND = {}, EXT_MIME = {};          // set by createFileDetector from shared/filetypes.json (dotted keys)
const TEXTUAL = ['code', 'data', 'text'];
const TEXT_OK_KINDS = ['text', 'data', 'code', 'document', 'spreadsheet', 'email', 'design', 'presentation', 'ebook'];

export const HEAD_BYTES = 16384;
const hexToBytes = (h) => Uint8Array.from(h.match(/../g), (x) => parseInt(x, 16));
const SIGS = MAGIC.map(([offset, hex, mime, kind, ext]) => ({ offset, bytes: hexToBytes(hex), mime, kind, ext }));
const ascii = (b, o, n) => String.fromCharCode(...b.subarray(o, o + n));
const startsWith = (b, sig, off) => { if (off + sig.length > b.length) return false; for (let i = 0; i < sig.length; i++) if (b[off + i] !== sig[i]) return false; return true; };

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
  // a damaged zip (no readable central directory) named .docx/.pages/… keeps the kind of its extension below, as the
  // Mac detect does: it is a broken document (E_CORRUPT in the text stage), not a generic archive
  try { names = (await readZipDirectory(blob, { maxEntries: 5000, maxDirectoryBytes: 4 << 20 })).entries.map((e) => e.name); } catch { names = []; }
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
      if (sub === 'RMID') return { mime: 'audio/midi', kind: 'audio', ext: '.rmi' };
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

/** dotted extension ('.tar.gz', '.pdf', '') of a file name, with the shared compound-extension list */
export function splitExt(name, shared) {
  const e = coreSplitExt(name, shared);
  return e ? '.' + e : '';
}

/**
 * @param {{filetypes:object, languages:object}} shared
 * @param {{preferredLegacyEncoding?:string}} [opts]
 */
export function createFileDetector(shared, { preferredLegacyEncoding = 'windows-1252' } = {}) {
  EXT_KIND = shared.filetypes.ext_kind; EXT_MIME = shared.filetypes.ext_mime;
  const lang = createDetector(shared.languages);
  const extKindOf = (ext) => {
    if (!ext) return null;
    if (EXT_KIND[ext]) return EXT_KIND[ext];
    if (ext.indexOf('.', 1) > 0) return EXT_KIND['.' + ext.split('.').pop()] || null;     // compound: last part
    return null;
  };
  const extMimeOf = (ext) => (ext ? EXT_MIME[ext] || (ext.indexOf('.', 1) > 0 ? EXT_MIME['.' + ext.split('.').pop()] : null) || null : null);

  /** @param {Blob} blob  @param {string} name */
  async function detect(blob, name) {
    const base = classify(name, null, shared);                       // name only: the vector-tested answer
    const ext = splitExt(name, shared);
    const out = { ext: base.ext, kind: base.kind, mime: base.mime, lang: base.lang, language: null, hl: null, encoding: null,
      isText: false, container: null };
    if (!blob || !blob.size) return out;                              // empty file: the name is all there is
    const head = new Uint8Array(await blob.slice(0, HEAD_BYTES).arrayBuffer());
    const extKind = extKindOf(ext);

    let m = magic(head, ext);
    if (m) {
      if (m.mime === 'application/zip') {
        out.container = 'zip';
        m = (await zipSubtype(blob, head, ext)) || m;
      } else if (m.mime === 'application/x-ole-storage') {
        out.container = 'ole';
        const names = await oleNames(blob, head);
        if (names.includes('EncryptedPackage')) {                      // password-protected OOXML (docx/xlsx/pptx)
          out.encrypted = true;
          m = { mime: extMimeOf(ext) || m.mime, kind: extKind || 'other', ext };
        } else {
          m = oleSubtype(names) || { mime: extMimeOf(ext) || m.mime, kind: extKind || 'other', ext };
        }
      } else if (m.mime === 'application/gzip' && (ext === '.tgz' || ext === '.tar.gz')) m = { ...m, ext };
      out.kind = m.kind; out.mime = m.mime; out.lang = null;
      if (m.ext && m.ext !== ext) out.magicExt = m.ext;
      // the content disagrees with the name (a .png that is really a zip, a PDF without extension...)
      if (ext && extKind && extKind !== m.kind && !(m.kind === 'archive' && out.container === 'zip')) out.mismatch = true;
      // generic containers: let a known extension pick the more specific kind (.cbz comic, .whl, .dmg ...)
      if (m.kind === 'archive' && extKind && ['ebook', 'app', 'design', 'data'].includes(extKind) && out.container === 'zip') { out.kind = extKind; out.mismatch = undefined; }
      // binary property lists are a container too: .webarchive (document), .nib ... keep the extension's kind
      if (m.mime === 'application/x-bplist' && extKind && ext !== '.plist') { out.kind = extKind; out.mismatch = undefined; }
      // PDF-based design files (Illustrator .ai) stay design files
      if (m.kind === 'pdf' && extKind === 'design') { out.kind = 'design'; out.mismatch = undefined; }
      // TIFF-based camera raw and PostScript-family documents keep the extension's kind
      if (m.mime === 'image/tiff' && extKind === 'image') out.mismatch = undefined;
      if (m.kind === 'other' && extKind) { out.kind = extKind; out.mismatch = undefined; }
      return out;
    }

    const sn = sniffText(head, blob.size > head.length, preferredLegacyEncoding);
    if (!sn.isText) {
      if (blob.size > 512 && (ext === '.dmg' || !extKind)) {                                  // Apple disk image: "koly" trailer in the last 512 bytes
        const tail = new Uint8Array(await blob.slice(blob.size - 512, blob.size - 508).arrayBuffer());
        if (ascii(tail, 0, 4) === 'koly') { out.kind = 'archive'; out.mime = 'application/x-apple-diskimage'; if (ext !== '.dmg') out.magicExt = '.dmg'; }
      }
      out.lang = TEXTUAL.includes(out.kind) ? out.lang : null;
      return out;
    }
    out.isText = true; out.encoding = sn.encoding;
    const text = decodeText(head, sn.encoding);
    const sig = textSignature(text, ext);
    const l = lang.detect(name, text);
    if (l) { out.language = l.language; out.hl = l.hl; out.languageSource = l.source; }
    const strongCode = l && l.type === 'programming' && l.source !== 'default';
    const lt = Boolean(l && TEXTUAL.includes(l.kind));
    const lid = lt ? langId(shared.languages, l.language) : null;
    if (extKind === null || TEXTUAL.includes(extKind)) {
      if (base.kind !== 'other') {
        if (lt) out.lang = lid;                                     // the name decided the kind; content refines the language
      } else if (sig && !strongCode) {                              // nothing in the name: content decides
        out.kind = sig.kind; out.mime = sig.mime; out.lang = TEXTUAL.includes(sig.kind) ? lid : null;
        if (sig.ext !== ext) out.magicExt = sig.ext;
      } else if (lt) { out.kind = l.kind; out.lang = lid; }
      else { out.kind = 'text'; out.lang = null; }
    } else if (!TEXT_OK_KINDS.includes(extKind) && !(extKind === 'image' && sig && sig.kind === 'image')) {
      // the extension promises a binary format but this is text (a "photo.png" that is really a text file)
      out.kind = sig ? sig.kind : (lt ? l.kind : 'text');
      out.mime = sig ? sig.mime : null;
      out.lang = TEXTUAL.includes(out.kind) ? lid : null;
      out.mismatch = true;
    } else {
      out.lang = null;                                              // document/spreadsheet/email/...: no language (as classify)
    }
    return out;
  }
  return { detect, lang };
}
