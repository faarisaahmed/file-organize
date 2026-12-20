// extract.js - the extractor registry.
//
//   const fx = await createFormats(languagesJson)
//   fx.detect(file)   -> { kind, mime, ext, language?, hl?, encoding?, isText, container?, magicExt?, mismatch? }
//   fx.extract(file)  -> { text, title, meta, needsOcr, needsTranscription, truncated, method, det, symbols?, pages?, ocrPages?, cues?, error? }
//
// Contract with the engine:
//   * extract() never throws for a bad file: it returns { text:'', error:'...' } with whatever metadata it got.
//   * needsOcr           : the file (or some pages, see ocrPages) has pixels that may contain text -> hand to the OCR stage
//   * needsTranscription : the file has an audio track -> hand to the speech-to-text stage
//   * Every reader is bounded: LIMITS below + a per-call deadline that long loops check.  A hard hang (e.g. a pathological
//     PDF inside pdf.js) is handled one level up: client.js terminates and respawns the worker after `hardTimeoutMs`.
import { createDetector } from './lang.js';
import { createFileDetector, splitExt } from './detect.js';
import { sniffText, decodeText } from './sniff.js';

export const LIMITS = {
  textBytes: 8 << 20,          // text/code/markup: index at most the first 8 MiB (the rest is not read at all)
  htmlBytes: 16 << 20,
  wholeFileBytes: 96 << 20,    // formats that must be read whole (legacy .doc/.xls/.ppt, .rtf, .eml)
  softMs: 20000,               // cooperative deadline per file
};

/** extension -> how it is extracted.  Also the source of the coverage table in FINDINGS.md (tools/coverage.mjs). */
export const METHODS = {
  pdf: ['pdf', 'pdf.js text layer per page; pages without text -> needsOcr + ocrPages'],
  docx: ['docx docm dotx', 'unzip (zip.js) + WordprocessingML walk: body, tables, headers/footers, foot/endnotes, comments, core properties'],
  xlsx: ['xlsx xlsm xltx', 'unzip + SpreadsheetML: sheet names, shared/inline strings, numbers, dates via styles'],
  pptx: ['pptx pptm ppsx potx', 'unzip + DrawingML: slides in presentation order + speaker notes'],
  odf: ['odt ott ods ots odp otp', 'unzip + content.xml / meta.xml'],
  epub: ['epub', 'unzip + OPF spine order + html.js per chapter'],
  doc: ['doc dot', 'OLE2 reader (ole.js) + Word piece table'],
  xls: ['xls xlt', 'OLE2 reader + BIFF8 records (SST, LABELSST, NUMBER, RK, FORMULA)'],
  ppt: ['ppt pps pot', 'OLE2 reader + TextCharsAtom/TextBytesAtom records'],
  rtf: ['rtf', 'RTF group parser (code pages, \\u, destinations)'],
  sheetjs: ['xlsb numbers', 'optional SheetJS bundle, lazy-loaded (xlsb binary records; Numbers cell values)'],
  iwork: ['pages key', 'unzip + IWA (Snappy + protobuf) text storages; embedded preview.jpg for thumbnail/OCR'],
  webarchive: ['webarchive', 'binary plist reader (bplist.js) + html.js on the main resource and sub-frames'],
  bplist: ['plist (binary) + other bplist files', 'binary plist reader: keys and string values'],
  html: ['html htm xhtml mht', 'html.js tokenizer (no DOM, scripts/styles dropped, entities decoded)'],
  markdown: ['md markdown mdown mkd rst adoc org txt text log nfo', 'decoded text; title from front matter / first heading'],
  code: ['(any recognised programming language: 589 in languages.json)', 'decoded text + language + symbols (shared regexes)'],
  delimited: ['csv tsv tab', 'decoded text; delimiter, header row and row count in meta'],
  json: ['json jsonl ndjson geojson', 'decoded text; top-level shape in meta'],
  data: ['yaml yml toml ini cfg conf properties env plist(xml) vcf ics lock', 'decoded text (+ section symbols for TOML/INI)'],
  xml: ['xml rss atom kml gpx xsd svg', 'tags stripped by html.js in XML mode; <title> captured'],
  ipynb: ['ipynb', 'JSON: markdown + code cells + text outputs (base64 images dropped)'],
  subtitles: ['srt vtt', 'cue text without timestamps/markup; cue times kept'],
  eml: ['eml', 'postal-mime: headers, text body (or html.js of the HTML body), attachment names'],
  mbox: ['mbox mbx', 'windowed Blob.slice scan for "From " lines + postal-mime per message'],
  zip: ['zip jar war ear apk ipa whl egg nupkg vsix crx xpi aar cbz kmz docset + unknown zip-based', 'central-directory listing (names, sizes) - nothing inflated'],
  tar: ['tar', 'header walk with Blob.slice - bodies skipped'],
  targz: ['tar.gz tgz', 'DecompressionStream("gzip") + streaming header parse, byte/time budget'],
  gz: ['gz', 'gzip header name + text preview of the first 1 MiB'],
  '7z': ['7z rar', 'optional 7-Zip wasm, lazy-loaded: member names'],
  image: ['png jpg jpeg gif webp bmp avif ico (+ heic/tiff where the browser decodes them)', 'dimensions from header, EXIF (camera, date, GPS) for JPEG; needsOcr'],
  audio: ['mp3 m4a m4b flac ogg oga opus wav aiff aif wma ape wv mka', 'music-metadata tags + duration; needsTranscription'],
  mp4: ['mp4 m4v mov 3gp', 'mp4box.js: duration, tracks, embedded tx3g subtitle text; needsOcr + needsTranscription'],
  video: ['mkv webm avi + other video', 'music-metadata (Matroska/WebM duration + tracks); needsOcr + needsTranscription'],
  none: ['bz2 xz zst dmg iso exe dll so dylib sqlite psd ai sketch fig ttf otf woff ... (everything else)', 'recognised by magic/extension, searchable by name/kind only'],
};

const T = () => performance.now();
const ok = (o) => ({ text: '', title: null, meta: {}, needsOcr: false, needsTranscription: false, truncated: false, ...o });

export async function createFormats(languagesJson, options = {}) {
  const lang = createDetector(languagesJson);
  const fileDetector = createFileDetector(lang, options);
  const nameOf = (file, name) => name ?? file.name ?? '';

  const detect = (file, name) => fileDetector.detect(file, nameOf(file, name));

  /** read up to `max` bytes and decode them in the detected (or sniffed) encoding */
  async function readText(file, det, max) {
    const bytes = new Uint8Array(await file.slice(0, max).arrayBuffer());
    const enc = det.encoding || sniffText(bytes.subarray(0, 65536), file.size > 65536).encoding || 'utf-8';
    return { text: decodeText(bytes, enc), truncated: file.size > max, encoding: enc };
  }
  const whole = async (file) => { if (file.size > LIMITS.wholeFileBytes) throw new Error(`file is ${(file.size / 2 ** 20).toFixed(0)} MB; this format has to be read whole and the limit is ${LIMITS.wholeFileBytes >> 20} MB`); return new Uint8Array(await file.arrayBuffer()); };

  async function run(file, det, name, opt) {
    const ext = det.magicExt && det.container ? det.magicExt : (det.ext || det.magicExt || '');
    const deadline = T() + (opt.softMs ?? LIMITS.softMs);
    const k = det.kind;

    if (k === 'pdf') { const { extractPdf } = await import('./pdfx.js'); return { method: 'pdf', ...(await extractPdf(file, { deadline, onPage: opt.onProgress })) }; }

    if (det.container === 'zip') {
      const o = await import('./office.js');
      if (ext === '.docx' || ext === '.docm' || ext === '.dotx') return { method: 'docx', ...(await o.extractDocx(file)) };
      if (ext === '.xlsx' || ext === '.xlsm' || ext === '.xltx') return { method: 'xlsx', ...(await o.extractXlsx(file)) };
      if (ext === '.pptx' || ext === '.pptm' || ext === '.ppsx' || ext === '.potx') return { method: 'pptx', ...(await o.extractPptx(file)) };
      if (['.odt', '.ods', '.odp', '.ott', '.ots', '.otp'].includes(ext)) return { method: 'odf', ...(await o.extractOdf(file)) };
      if (ext === '.epub') return { method: 'epub', ...(await o.extractEpub(file)) };
      if (ext === '.xlsb' || ext === '.numbers') {
        try { return { method: 'sheetjs', ...(await sheetjs(file)) }; } catch (e) { if (ext !== '.numbers') throw e; }
      }
      if (ext === '.pages' || ext === '.key' || ext === '.numbers') { const { extractIwork } = await import('./iwork.js'); return { method: 'iwork', ...(await extractIwork(file)) }; }
      const { listZip } = await import('./archive.js'); return { method: 'zip', ...(await listZip(file)) };
    }
    if (det.container === 'ole') {
      const l = await import('./legacy.js');
      if (ext === '.doc' || ext === '.dot') return { method: 'doc', ...l.extractDoc(await whole(file)) };
      if (ext === '.xls' || ext === '.xlt') { const u8 = await whole(file); try { return { method: 'xls', ...l.extractXls(u8) }; } catch (e) { if (/password/.test(e.message)) throw e; return { method: 'sheetjs', ...(await sheetjs(file)) }; } }
      if (ext === '.ppt' || ext === '.pps' || ext === '.pot') return { method: 'ppt', ...l.extractPpt(await whole(file)) };
      return { method: 'none' };
    }
    if (det.mime === 'application/rtf') { const { extractRtf } = await import('./legacy.js'); return { method: 'rtf', ...extractRtf(await whole(file)) }; }

    if (k === 'archive') {
      const a = await import('./archive.js');
      if (det.mime === 'application/x-tar') return { method: 'tar', ...(await a.listTar(file)) };
      if (det.mime === 'application/gzip') return ext === '.tgz' || ext === '.tar.gz' ? { method: 'targz', ...(await a.listTarGz(file, { deadline })) } : { method: 'gz', ...(await a.previewGzip(file)) };
      if (det.mime === 'application/x-7z-compressed' || det.mime === 'application/vnd.rar') { if (opt.sevenZip === false) return { method: 'none' }; return { method: '7z', ...(await a.list7z(file)) }; }
      return { method: 'none' };
    }

    if (k === 'image' && det.mime !== 'image/svg+xml') { const { imageMeta } = await import('./media.js'); const meta = await imageMeta(file); return { method: 'image', meta, needsOcr: true }; }
    if (k === 'audio') { const { audioMeta } = await import('./media.js'); const r = await audioMeta(file, det.mime); return { method: 'audio', title: r.title, meta: r.meta, text: r.meta.lyrics || '', needsTranscription: true }; }
    if (k === 'video') {
      const m = await import('./media.js');
      if (det.mime === 'video/mp4' || det.mime === 'video/quicktime' || det.mime === 'video/3gpp') { const r = await m.mp4Meta(file); return { method: 'mp4', title: r.title, meta: r.meta, text: r.cues.map((c) => c.text).join('\n'), cues: r.cues, needsOcr: true, needsTranscription: r.meta.tracks.some((t) => t.type === 'audio') }; }
      try {
        const r = await m.audioMeta(file, det.mime); let text = '', cues;
        if (/matroska|webm/i.test(r.meta.container || '') && r.meta.tracks?.some((t) => /^S_TEXT/.test(t.codec || ''))) {      // embedded text subtitles
          try { const s = await m.mkvSubtitles(file); cues = s.cues; text = s.cues.map((c) => c.text).join('\n'); r.meta.subtitleCues = s.cues.length; } catch { /* listing the track is enough */ }
        }
        return { method: 'video', title: r.title, meta: r.meta, text, cues, needsOcr: true, needsTranscription: !text };
      } catch { return { method: 'video', meta: { unparsed: true }, needsOcr: true, needsTranscription: true }; }   // AVI, MPEG-TS, WMV...: recognised, no metadata reader
    }

    if (det.mime === 'application/x-bplist') {                       // Safari .webarchive = bplist { WebMainResource: { WebResourceData: <html bytes> } }
      const { parseBplist, plistToText } = await import('./bplist.js');
      const root = parseBplist(await whole(file));
      const main = root && root.WebMainResource;
      if (main && main.WebResourceData instanceof Uint8Array) {
        const { htmlToText } = await import('./html.js');
        const parts = [main, ...(root.WebSubframeArchives || []).map((x) => x && x.WebMainResource).filter(Boolean)].filter((r) => /html|xml|text/.test(r.WebResourceMIMEType || 'text/html'));
        const docs = parts.map((r) => htmlToText(decodeText(r.WebResourceData.subarray(0, LIMITS.htmlBytes), (r.WebResourceTextEncodingName || 'utf-8').toLowerCase())));
        return { method: 'webarchive', text: docs.map((x) => x.text).join('\n\n'), title: docs[0]?.title || null, meta: { url: main.WebResourceURL, resources: (root.WebSubresources || []).length } };
      }
      return { method: 'bplist', text: plistToText(root).join('\n') };
    }

    if (det.isText) {
      const t = await import('./textlike.js');
      if (det.kind === 'email') {
        const mail = await import('./mail.js');
        return det.mime === 'application/mbox' ? { method: 'mbox', ...(await mail.extractMbox(file, { deadline })) } : { method: 'eml', ...(await mail.extractEml(await whole(file))) };
      }
      const isHtml = det.language === 'HTML' || det.mime === 'text/html';
      const { text, truncated } = await readText(file, det, isHtml ? LIMITS.htmlBytes : LIMITS.textBytes);
      let r, method;
      if (isHtml) { const { htmlToText } = await import('./html.js'); r = htmlToText(text); method = 'html'; } else if (det.language === 'Jupyter Notebook') { try { r = t.extractIpynb(text); method = 'ipynb'; } catch { r = { text, meta: { invalid: true } }; method = 'code'; } } else if (det.language === 'CSV' || det.language === 'TSV') { r = t.extractDelimited(text, det.language === 'TSV' ? '\t' : undefined); method = 'delimited'; } else if (det.language === 'SubRip Text' || det.language === 'WebVTT' || det.mime === 'text/vtt') { r = t.extractSubtitles(text); method = 'subtitles'; } else if (det.language === 'JSON' || det.language === 'JSON with Comments' || det.language === 'JSON5') { r = t.extractJson(text); method = 'json'; } else if (det.language === 'XML' || det.language === 'SVG' || det.language === 'XML Property List' || det.mime === 'image/svg+xml') { r = t.extractXml(text); method = 'xml'; } else if (det.kind === 'code') { r = { text, title: null, meta: {} }; method = 'code'; } else if (det.kind === 'data') { r = { text, title: null, meta: {} }; method = 'data'; } else { r = t.extractMarkdown(text); method = 'markdown'; }
      const out = { method, ...r, truncated: truncated || !!r.truncated };
      if (det.language) { const syms = lang.symbols(det.language, text); if (syms.length) out.symbols = syms; }
      return out;
    }
    return { method: 'none' };
  }

  let xlsxLib = null;
  async function sheetjs(file) {
    xlsxLib ??= await import('../../vendor/optional/xlsx.js');
    const wb = xlsxLib.read(new Uint8Array(await file.arrayBuffer()), { type: 'array', cellDates: true, dense: true });
    const parts = [];
    for (const n of wb.SheetNames) parts.push(`# ${n}\n` + xlsxLib.utils.sheet_to_csv(wb.Sheets[n], { FS: '\t', blankrows: false }));
    return { text: parts.join('\n\n'), title: wb.Props?.Title || null, meta: { sheets: wb.SheetNames } };
  }

  /**
   * @param {Blob|File} file
   * @param {{name?:string, det?:object, softMs?:number, onProgress?:Function, sevenZip?:boolean}} opt
   */
  async function extract(file, opt = {}) {
    const name = nameOf(file, opt.name);
    const t0 = T();
    let det = opt.det;
    try {
      det ??= await detect(file, name);
      const r = ok(await run(file, det, name, opt));
      r.det = det; r.ms = Math.round((T() - t0) * 10) / 10;
      return r;
    } catch (e) {
      // a broken or protected file must never take the indexer down: report and move on
      return ok({ det: det || { kind: 'other', ext: splitExt(name) }, method: 'error', error: String(e && e.message ? e.message : e), ms: Math.round((T() - t0) * 10) / 10 });
    }
  }

  return { detect, extract, lang, LIMITS, METHODS };
}
