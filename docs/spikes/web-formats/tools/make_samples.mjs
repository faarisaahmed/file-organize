// make_samples.mjs - generates every test input used by the browser demo into ./samples  (DEV-TIME ONLY).
//   node tools/make_samples.mjs
// Uses: docx, xlsx (SheetJS), pptxgenjs, pdf-lib, fflate, cfb (npm, dev only) + macOS textutil/say + ffmpeg + 7z + Pillow.
// Writes samples/manifest.json: [{ file, kind, needles:[...] }] - `needles` are words that extraction MUST find.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as docx from 'docx';
import * as XLSX from 'xlsx';
import PptxGenJSmod from 'pptxgenjs';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { zipSync, strToU8 } from 'fflate';
import CFB from 'cfb';
import { chromium } from 'playwright';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const S = path.join(ROOT, 'samples');
fs.mkdirSync(S, { recursive: true });
const P = (n) => path.join(S, n);
const manifest = [];
const M = (file, kind, needles = [], extra = {}) => manifest.push({ file, kind, needles, ...extra });
const run = (cmd, args, opt = {}) => { const r = spawnSync(cmd, args, { encoding: 'utf8', ...opt }); if (r.status !== 0) console.warn(`! ${cmd} ${args.slice(0, 4).join(' ')} failed: ${(r.stderr || '').slice(-300)}`); return r.status === 0; };

// ------------------------------------------------------------------ python part (images, scanned pdf, encodings, archives)
execFileSync('python3', [path.join(ROOT, 'tools/make_samples.py'), S], { stdio: 'inherit' });
for (const [f, k, n] of [['photo.png', 'image', []], ['photo.jpg', 'image', []], ['photo.webp', 'image', []], ['photo.bmp', 'image', []], ['photo.tiff', 'image', []],
  ['photo.gif', 'image', []], ['icon.ico', 'image', []], ['big_24mp.jpg', 'image', []], ['drawing.svg', 'image', ['SVGNEEDLE', 'Sift vector text']],
  ['no_extension_png', 'image', []], ['lying_extension.png', 'text', ['LYINGNEEDLE']], ['scanned.pdf', 'pdf', []],
  ['enc_utf8.txt', 'text', ['Zürich', 'Привет', '日本語']], ['enc_utf8_bom.txt', 'text', ['Zürich', 'façade']], ['enc_utf16le_bom.txt', 'text', ['Zürich', '日本語']],
  ['enc_utf16be_nobom.txt', 'text', ['Zürich']], ['enc_utf16le_nobom.txt', 'text', ['Zürich']], ['enc_cp1252.txt', 'text', ['Zürich', '€uro', 'smörgåsbord']],
  ['enc_latin1.txt', 'text', ['Zürich', 'señor']], ['enc_macroman.txt', 'text', ['Zürich', 'señor']], ['enc_cp1251.txt', 'text', ['Привет', 'кодировки']],
  ['enc_koi8r.txt', 'text', ['Привет', 'кодировки']], ['enc_cp1250.txt', 'text', ['Zażółć', 'gęślą']], ['enc_shiftjis.txt', 'text', ['日本語', '東京都']],
  ['enc_eucjp.txt', 'text', ['日本語', '東京都']], ['enc_gb18030.txt', 'text', ['中文', '北京市']], ['enc_big5.txt', 'text', ['繁體中文', '臺北市']],
  ['enc_euckr.txt', 'text', ['한국어']], ['enc_ascii.txt', 'text', ['Plain ASCII']], ['empty.txt', 'text', []], ['binary_blob.dat', 'data', []],
  ['bundle.zip', 'archive', ['docs/readme.txt', 'src/main.py', '日本語.txt']], ['many_members.zip', 'archive', ['dir49/file19999.txt']], ['zip64.zip', 'archive', ['z64/file2.txt']],
  ['bomb.zip', 'archive', ['zeros.bin']], ['bundle.tar', 'archive', ['docs/readme.txt', 'xxxx/file.txt']], ['bundle.tar.gz', 'archive', ['src/main.py']],
  ['many_members.tgz', 'archive', ['d/f04999.txt']], ['single.txt.gz', 'archive', ['GZNEEDLE']], ['bomb.tar.gz', 'archive', ['zeros.bin']],
  ['app.sqlite', 'data', []], ['binary.plist', 'data', []], ['Info.plist', 'data', ['XMLPLISTNEEDLE']]]) M(f, k, n);

// ------------------------------------------------------------------ Word: docx (docx lib), then doc / rtf / odt via textutil
{
  const { Document, Packer, Paragraph, HeadingLevel, Table, TableRow, TableCell, Header, Footer, TextRun, ExternalHyperlink } = docx;
  const d = new Document({
    title: 'DOCXTITLE Quarterly memo', creator: 'Sift Spike', description: 'spike sample',
    sections: [{
      headers: { default: new Header({ children: [new Paragraph('HEADERNEEDLE confidential')] }) },
      footers: { default: new Footer({ children: [new Paragraph('FOOTERNEEDLE page footer')] }) },
      children: [
        new Paragraph({ text: 'Quarterly memo DOCXNEEDLE', heading: HeadingLevel.HEADING_1 }),
        new Paragraph({ children: [new TextRun('The zebra invoice number is '), new TextRun({ text: '4471', bold: true }), new TextRun('. Café Zürich 東京.')] }),
        new Paragraph({ children: [new ExternalHyperlink({ link: 'https://example.com/LINKNEEDLE', children: [new TextRun('linked words')] })] }),
        new Table({ rows: [new TableRow({ children: [new TableCell({ children: [new Paragraph('CELLNEEDLE-A1')] }), new TableCell({ children: [new Paragraph('CELLNEEDLE-B1')] })] })] }),
        ...Array.from({ length: 40 }, (_, i) => new Paragraph(`Paragraph ${i + 1}: lorem ipsum dolor sit amet, consectetur adipiscing elit.`)),
      ],
    }],
  });
  fs.writeFileSync(P('memo.docx'), await Packer.toBuffer(d));
  M('memo.docx', 'document', ['DOCXNEEDLE', 'zebra invoice number is 4471', 'Café Zürich 東京', 'linked words', 'CELLNEEDLE-A1', 'CELLNEEDLE-B1', 'HEADERNEEDLE', 'FOOTERNEEDLE', 'Paragraph 40'], { title: 'DOCXTITLE Quarterly memo' });

  const html = `<html><head><meta charset="utf-8"><title>Legacy title</title></head><body><h1>LEGACYNEEDLE report</h1>
<p>The walrus contract number is 8823. Café Zürich.</p><table><tr><td>TABLENEEDLE one</td><td>two</td></tr></table>
${Array.from({ length: 30 }, (_, i) => `<p>Legacy paragraph ${i + 1} with some filler words to make it longer.</p>`).join('\n')}</body></html>`;
  fs.writeFileSync(P('_legacy_src.html'), html);
  for (const [fmt, out, kind] of [['doc', 'legacy.doc', 'document'], ['rtf', 'legacy.rtf', 'document'], ['odt', 'legacy.odt', 'document'], ['docx', 'textutil.docx', 'document'], ['webarchive', 'page.webarchive', 'document'], ['wordml', 'legacy_wordml.xml', 'document']])
    if (run('textutil', ['-convert', fmt, '-output', P(out), P('_legacy_src.html')])) M(out, kind, fmt === 'webarchive' ? ['LEGACYNEEDLE'] : ['LEGACYNEEDLE', 'walrus contract number is 8823', 'Café Zürich', 'TABLENEEDLE one', 'Legacy paragraph 30']);
}

// ------------------------------------------------------------------ spreadsheets (SheetJS writer): xlsx, xls (BIFF8), ods, xlsb, csv, tsv
{
  const wb = XLSX.utils.book_new();
  const rows = [['Region', 'Product', 'Units', 'Revenue', 'When'], ['North', 'XLSXNEEDLE widget', 12, 1234.5, new Date(Date.UTC(2024, 2, 9))], ['South', 'gizmo Zürich', 7, 88.25, new Date(Date.UTC(2024, 5, 1))]];
  const ws = XLSX.utils.aoa_to_sheet(rows, { cellDates: true });
  ws.E2.z = 'yyyy-mm-dd'; ws.E3.z = 'yyyy-mm-dd';
  ws.D4 = { t: 'n', f: 'SUM(D2:D3)', v: 1322.75 }; ws['!ref'] = 'A1:E4';
  XLSX.utils.book_append_sheet(wb, ws, 'Sales SHEETNEEDLE');
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([['Note'], ['SECONDSHEET remark with inline text']]), 'Notes');
  for (const [bt, out] of [['xlsx', 'budget.xlsx'], ['biff8', 'budget.xls'], ['ods', 'budget.ods'], ['xlsb', 'budget.xlsb']]) {
    fs.writeFileSync(P(out), XLSX.write(wb, { type: 'buffer', bookType: bt, cellDates: true }));
    M(out, 'spreadsheet', ['XLSXNEEDLE widget', 'gizmo Zürich', 'SHEETNEEDLE', 'SECONDSHEET remark', '1234.5', 'Region'], bt === 'xlsb' ? { note: 'xlsb needs SheetJS' } : {});
  }
  // big sheet for speed: 50,000 rows x 8 columns, mostly shared strings
  const big = [['id', 'name', 'city', 'amount', 'flag', 'note', 'code', 'when']];
  for (let i = 0; i < 50000; i++) big.push([i, `Customer ${i}`, ['Berlin', 'Paris', 'Rome', 'Oslo'][i % 4], i * 1.5, i % 2 === 0, `note ${i % 997}`, 'C' + (i % 311), '2024-01-' + String(1 + (i % 28)).padStart(2, '0')]);
  big.push([50001, 'BIGXLSXNEEDLE last row', 'Lisbon', 1, true, 'end', 'Z', '2024-12-31']);
  const wb2 = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb2, XLSX.utils.aoa_to_sheet(big), 'Big');
  fs.writeFileSync(P('big.xlsx'), XLSX.write(wb2, { type: 'buffer', bookType: 'xlsx', compression: true }));
  M('big.xlsx', 'spreadsheet', ['BIGXLSXNEEDLE last row', 'Customer 49999']);
  fs.writeFileSync(P('people.csv'), 'name,email,city\n"Ada, Countess",ada@example.com,London\nCSVNEEDLE Grace,grace@example.com,"New\nYork"\n');
  fs.writeFileSync(P('people.tsv'), 'name\temail\tcity\nTSVNEEDLE Linus\tlinus@example.com\tHelsinki\n');
  fs.writeFileSync(P('semicolons.csv'), 'name;amount;city\nSEMINEEDLE;12,5;Köln\nx;3,25;Bonn\n');
  M('people.csv', 'spreadsheet', ['CSVNEEDLE Grace', 'Ada, Countess']); M('people.tsv', 'spreadsheet', ['TSVNEEDLE Linus']); M('semicolons.csv', 'spreadsheet', ['SEMINEEDLE']);
}

// ------------------------------------------------------------------ presentations: pptx (pptxgenjs), odp (hand-made), ppt (SYNTHETIC CFB)
{
  const PptxGenJS = PptxGenJSmod.default || PptxGenJSmod;
  const p = new PptxGenJS(); p.title = 'PPTXTITLE Roadmap';
  for (let i = 1; i <= 3; i++) {
    const s = p.addSlide();
    s.addText(`Slide ${i} title PPTXNEEDLE${i}`, { x: 0.5, y: 0.4, w: 9, h: 1, fontSize: 28 });
    s.addText([{ text: `Bullet about llamas ${i}`, options: { bullet: true } }, { text: 'Second bullet Zürich', options: { bullet: true } }], { x: 0.5, y: 1.6, w: 9, h: 2 });
    s.addNotes(`Speaker NOTESNEEDLE${i} remember to mention the budget`);
  }
  fs.writeFileSync(P('roadmap.pptx'), await p.write({ outputType: 'nodebuffer' }));
  M('roadmap.pptx', 'presentation', ['PPTXNEEDLE1', 'PPTXNEEDLE3', 'Bullet about llamas 2', 'Second bullet Zürich', 'NOTESNEEDLE2'], { title: 'PPTXTITLE Roadmap' });

  const odp = `<?xml version="1.0" encoding="UTF-8"?><office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:presentation="urn:oasis:names:tc:opendocument:xmlns:presentation:1.0"><office:body><office:presentation>
<draw:page draw:name="First"><draw:frame><draw:text-box><text:p>ODPNEEDLE title slide</text:p><text:p>Second line<text:line-break/>after break &amp; ampersand</text:p></draw:text-box></draw:frame><presentation:notes><draw:frame><draw:text-box><text:p>ODPNOTES speaker note</text:p></draw:text-box></draw:frame></presentation:notes></draw:page>
<draw:page draw:name="Second"><draw:frame><draw:text-box><text:list><text:list-item><text:p>Bullet<text:s text:c="2"/>spaced<text:tab/>tabbed</text:p></text:list-item></text:list></draw:text-box></draw:frame></draw:page></office:presentation></office:body></office:document-content>`;
  const meta = `<?xml version="1.0" encoding="UTF-8"?><office:document-meta xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:dc="http://purl.org/dc/elements/1.1/"><office:meta><dc:title>ODPTITLE deck</dc:title><dc:creator>Sift Spike</dc:creator></office:meta></office:document-meta>`;
  fs.writeFileSync(P('slides.odp'), zipSync({ mimetype: [strToU8('application/vnd.oasis.opendocument.presentation'), { level: 0 }], 'content.xml': strToU8(odp), 'meta.xml': strToU8(meta) }));
  M('slides.odp', 'presentation', ['ODPNEEDLE title slide', 'after break & ampersand', 'ODPNOTES speaker note', 'tabbed'], { title: 'ODPTITLE deck' });

  // Legacy .ppt: no generator exists on this machine (no PowerPoint/LibreOffice), so this is a SYNTHETIC compound file with the
  // record structure real files use: "PowerPoint Document" stream > Document(1000) > SlideListWithText(4080) > TextHeaderAtom/TextCharsAtom/TextBytesAtom.
  const rec = (ver, inst, type, body) => { const h = Buffer.alloc(8); h.writeUInt16LE((inst << 4) | ver, 0); h.writeUInt16LE(type, 2); h.writeUInt32LE(body.length, 4); return Buffer.concat([h, body]); };
  const hdr = (t) => { const b = Buffer.alloc(4); b.writeUInt32LE(t, 0); return rec(0, 0, 3999, b); };
  const slwt = rec(0xf, 0, 4080, Buffer.concat([
    hdr(0), rec(0, 0, 4000, Buffer.from('PPTNEEDLE legacy title Zürich 東京', 'utf16le')),
    hdr(1), rec(0, 0, 4008, Buffer.from('Body text in a TextBytesAtom about ostriches\rSecond paragraph', 'latin1')),
    Buffer.alloc(40000, 0x41),   // padding so the stream is > 4096 bytes and lives in the regular FAT (as in real files), not the mini-stream
  ].map((x, i) => (i === 4 ? rec(0, 0, 1033, x) : x))));
  const cfb = CFB.utils.cfb_new();
  CFB.utils.cfb_add(cfb, '/PowerPoint Document', rec(0xf, 0, 1000, slwt));
  CFB.utils.cfb_add(cfb, '/Current User', Buffer.alloc(64));
  fs.writeFileSync(P('legacy.ppt'), CFB.write(cfb, { type: 'buffer' }));
  M('legacy.ppt', 'presentation', ['PPTNEEDLE legacy title Zürich 東京', 'about ostriches', 'Second paragraph'], { note: 'synthetic file' });
}

// ------------------------------------------------------------------ PDFs
{
  // 200 pages, standard (non-embedded) Helvetica -> exercises standard_fonts when rendered
  const mk = async (pages, file, title) => {
    const d = await PDFDocument.create(); d.setTitle(title); d.setAuthor('Sift Spike');
    const f = await d.embedFont(StandardFonts.Helvetica);
    for (let i = 1; i <= pages; i++) {
      const pg = d.addPage([595, 842]);
      pg.drawText(`Chapter ${i}  PDFNEEDLE${i}`, { x: 50, y: 790, size: 18, font: f });
      for (let l = 0; l < 45; l++) pg.drawText(`Line ${l + 1} of page ${i}: the quick brown fox jumps over the lazy dog near the riverbank at dawn.`, { x: 50, y: 760 - l * 16, size: 10, font: f });
    }
    fs.writeFileSync(P(file), await d.save());
  };
  await mk(200, 'text_200p.pdf', 'PDFTITLE two hundred pages');
  M('text_200p.pdf', 'pdf', ['PDFNEEDLE1', 'PDFNEEDLE200', 'Line 45 of page 137'], { title: 'PDFTITLE two hundred pages', pages: 200 });
  await mk(3, 'text_3p.pdf', 'small');
  M('text_3p.pdf', 'pdf', ['PDFNEEDLE3'], { pages: 3 });

  // mixed: page 1 has a text layer, page 2 is a scan
  const d = await PDFDocument.create(); const f = await d.embedFont(StandardFonts.Helvetica);
  d.addPage([595, 842]).drawText('MIXEDNEEDLE this page has real text', { x: 50, y: 780, size: 14, font: f });
  const img = await d.embedPng(fs.readFileSync(P('_scan_page.png'))); d.addPage([595, 842]).drawImage(img, { x: 0, y: 0, width: 595, height: 842 });
  fs.writeFileSync(P('mixed.pdf'), await d.save());
  M('mixed.pdf', 'pdf', ['MIXEDNEEDLE'], { pages: 2, ocrPages: [2] });
  manifest.find((m) => m.file === 'scanned.pdf').pages = 3; manifest.find((m) => m.file === 'scanned.pdf').ocrPages = [1, 2, 3];

  // CJK text in a NON-embedded CID font with a predefined CMap -> pdf.js must fetch UniJIS-UTF16-H.bcmap (+ Adobe-Japan1-UCS2) from cMapUrl
  const hex = (s) => Buffer.from(s, 'utf16le').swap16().toString('hex').toUpperCase();
  const content = `BT /F1 24 Tf 72 720 Td <${hex('日本語の請求書')}> Tj 0 -40 Td <${hex('東京都渋谷区')}> Tj ET`;
  const objs = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    '<< /Type /Font /Subtype /Type0 /BaseFont /HeiseiMin-W3 /Encoding /UniJIS-UTF16-H /DescendantFonts [6 0 R] >>',
    '<< /Type /Font /Subtype /CIDFontType0 /BaseFont /HeiseiMin-W3 /CIDSystemInfo << /Registry (Adobe) /Ordering (Japan1) /Supplement 6 >> /FontDescriptor 7 0 R /DW 1000 >>',
    '<< /Type /FontDescriptor /FontName /HeiseiMin-W3 /Flags 6 /FontBBox [-123 -257 1001 910] /ItalicAngle 0 /Ascent 709 /Descent -241 /CapHeight 709 /StemV 69 >>',
  ];
  let pdf = '%PDF-1.4\n'; const off = [];
  objs.forEach((o, i) => { off.push(pdf.length); pdf += `${i + 1} 0 obj\n${o}\nendobj\n`; });
  const xref = pdf.length;
  pdf += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${off.map((o) => String(o).padStart(10, '0') + ' 00000 n \n').join('')}trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  fs.writeFileSync(P('cjk_cmap.pdf'), pdf, 'latin1');
  M('cjk_cmap.pdf', 'pdf', ['日本語の請求書', '東京都渋谷区'], { pages: 1, note: 'needs cMaps' });

  // a PDF as real apps make them: Chromium print-to-PDF (embedded subset fonts, tagged)
  const b = await chromium.launch(); const pg = await b.newPage();
  await pg.setContent(`<html><head><title>CHROMETITLE printed page</title></head><body style="font-family:Georgia"><h1>PRINTNEEDLE heading</h1>${Array.from({ length: 60 }, (_, i) => `<p>Printed paragraph ${i + 1}. Café Zürich naïve — “quoted” text with ligatures: office, affinity, fluffy.</p>`).join('')}</body></html>`);
  fs.writeFileSync(P('chromium_print.pdf'), await pg.pdf({ format: 'A4' })); await b.close();
  M('chromium_print.pdf', 'pdf', ['PRINTNEEDLE heading', 'Printed paragraph 60', 'Café Zürich naïve', 'office, affinity, fluffy'], { title: 'CHROMETITLE printed page' });

  const whole = fs.readFileSync(P('text_3p.pdf')); fs.writeFileSync(P('corrupt.pdf'), Buffer.concat([whole.subarray(0, 700), Buffer.alloc(300, 0x58)]));
  M('corrupt.pdf', 'pdf', [], { expectError: true });
}

// ------------------------------------------------------------------ epub
{
  const ch = (n, body) => strToU8(`<?xml version="1.0" encoding="utf-8"?><html xmlns="http://www.w3.org/1999/xhtml"><head><title>Chapter ${n}</title><style>p{color:red}</style></head><body><h1>Chapter ${n}</h1>${body}</body></html>`);
  fs.writeFileSync(P('book.epub'), zipSync({
    mimetype: [strToU8('application/epub+zip'), { level: 0 }],
    'META-INF/container.xml': strToU8('<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>'),
    'OEBPS/content.opf': strToU8('<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>EPUBTITLE The Sifting</dc:title><dc:creator>A. Author</dc:creator><dc:language>en</dc:language></metadata><manifest><item id="c2" href="text/ch2.xhtml" media-type="application/xhtml+xml"/><item id="c1" href="text/ch1.xhtml" media-type="application/xhtml+xml"/><item id="css" href="s.css" media-type="text/css"/></manifest><spine><itemref idref="c1"/><itemref idref="c2"/></spine></package>'),
    'OEBPS/text/ch1.xhtml': ch(1, '<p>EPUBNEEDLE1 It was a dark &amp; stormy night&#8212;really.</p>'),
    'OEBPS/text/ch2.xhtml': ch(2, '<p>EPUBNEEDLE2 The second chapter mentions a lighthouse.</p>'),
    'OEBPS/s.css': strToU8('p{margin:0}'),
  }));
  M('book.epub', 'ebook', ['EPUBNEEDLE1', 'dark & stormy night—really', 'EPUBNEEDLE2', 'lighthouse'], { title: 'EPUBTITLE The Sifting' });
}

// ------------------------------------------------------------------ text-ish formats
{
  fs.writeFileSync(P('page.html'), `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><title>HTMLTITLE Tricky &amp; page</title>
<style>body { color: red; } .STYLEBAIT { }</style>
<script>var s = "SCRIPTBAIT </p> <b>not text</b>"; if (a < b && c > d) { document.write("<p>WRITEBAIT</p>"); }</script>
<script type="application/ld+json">{"name": "JSONLDBAIT"}</script>
</head><body onload="alert('ATTRBAIT')">
<!-- COMMENTBAIT <p>hidden</p> -->
<h1>HTMLNEEDLE heading</h1><p>First&nbsp;paragraph with &lt;angle&gt; &amp; entities &#233;&#x4e2d; &copy; &hellip; &notanentity;</p><p>Second paragraph</p>
<div>Block one</div><div>Block two<br>after break</div>
<ul><li>Item A<li>Item B (unclosed)</ul>
<img src="x.png" alt="ALTNEEDLE picture of a cat" onerror="alert(1)">
<a href="https://example.com/a?b=1&c=2" title="TITLEATTR tooltip">link text</a>
<textarea>TEXTAREA content &amp; more</textarea>
<template><p>TEMPLATEBAIT</p></template><noscript>NOSCRIPT fallback text</noscript>
<p>Unclosed < bracket and 5 > 3 maths</p>
<svg><text>SVGINLINE label</text><style>.x{fill:red} SVGSTYLEBAIT</style></svg>
<p>In<b>line</b> <i>styles</i> stay joined</p>
</body></html>`);
  M('page.html', 'document', ['HTMLNEEDLE heading', 'First paragraph with <angle> & entities é中 © …', 'Second paragraph', 'Block one', 'Block two', 'after break', 'Item B (unclosed)', 'ALTNEEDLE picture of a cat', 'link text', 'TEXTAREA content & more', '5 > 3 maths', 'Inline styles stay joined', 'NOSCRIPT fallback text'],
    { title: 'HTMLTITLE Tricky & page', absent: ['SCRIPTBAIT', 'STYLEBAIT', 'WRITEBAIT', 'COMMENTBAIT', 'ATTRBAIT', 'TEMPLATEBAIT', 'JSONLDBAIT', 'SVGSTYLEBAIT', 'alert('] });
  fs.writeFileSync(P('notes.md'), '---\ntitle: MDTITLE front matter\ntags: [a, b]\n---\n# MDNEEDLE Heading\n\nSome *emphasis* and a [link](https://example.com).\n\n```js\nconst x = 1;\n```\n');
  M('notes.md', 'text', ['MDNEEDLE Heading', 'emphasis'], { title: 'MDTITLE front matter' });
  fs.writeFileSync(P('config.json'), JSON.stringify({ name: 'JSONNEEDLE', nested: { list: [1, 2, { deep: 'DEEPNEEDLE value' }] } }, null, 2));
  fs.writeFileSync(P('config.yaml'), 'service:\n  name: YAMLNEEDLE\n  ports: [80, 443]\n');
  fs.writeFileSync(P('pyproject.toml'), '[project]\nname = "TOMLNEEDLE"\nversion = "1.0"\n');
  fs.writeFileSync(P('feed.xml'), '<?xml version="1.0"?><rss version="2.0"><channel><title>XMLNEEDLE feed</title><item><title>Post &amp; one</title><description><![CDATA[CDATANEEDLE <b>bold</b> body]]></description></item></channel></rss>');
  M('config.json', 'data', ['JSONNEEDLE', 'DEEPNEEDLE value']); M('config.yaml', 'data', ['YAMLNEEDLE']); M('pyproject.toml', 'data', ['TOMLNEEDLE']);
  M('feed.xml', 'data', ['XMLNEEDLE feed', 'Post & one', 'CDATANEEDLE']);
  fs.writeFileSync(P('analysis.ipynb'), JSON.stringify({ cells: [
    { cell_type: 'markdown', source: ['# IPYNBNEEDLE Analysis\n', 'Intro text'] },
    { cell_type: 'code', source: 'import pandas as pd\ndef load_frame():\n    return pd.DataFrame()\n', outputs: [{ output_type: 'stream', text: ['OUTPUTNEEDLE 42 rows\n'] }, { output_type: 'display_data', data: { 'image/png': 'A'.repeat(50000), 'text/plain': ['<Figure>'] } }] },
  ], metadata: { kernelspec: { language: 'python', name: 'python3', display_name: 'Python 3' } }, nbformat: 4, nbformat_minor: 5 }));
  M('analysis.ipynb', 'code', ['IPYNBNEEDLE Analysis', 'def load_frame', 'OUTPUTNEEDLE 42 rows'], { language: 'Jupyter Notebook', absent: ['AAAAAAAAAA'] });
  fs.writeFileSync(P('captions.srt'), '1\n00:00:01,000 --> 00:00:03,500\nSRTNEEDLE first caption\n\n2\n00:00:04,000 --> 00:00:06,000\n<i>Second</i> caption line\nwraps here\n');
  fs.writeFileSync(P('captions.vtt'), 'WEBVTT\n\nNOTE a comment\n\ncue1\n00:00:01.000 --> 00:00:03.500 align:start\nVTTNEEDLE <v Roger>first caption\n\n00:00:04.000 --> 00:00:06.000\nSecond caption\n');
  M('captions.srt', 'text', ['SRTNEEDLE first caption', 'Second caption line'], { absent: ['-->', '<i>'] }); M('captions.vtt', 'text', ['VTTNEEDLE first caption', 'Second caption'], { absent: ['-->', 'WEBVTT'] });
  fs.writeFileSync(P('server.log'), Array.from({ length: 200 }, (_, i) => `2024-03-09T10:${String(i % 60).padStart(2, '0')}:00Z INFO request ${i} served LOGNEEDLE`).join('\n'));
  M('server.log', 'text', ['LOGNEEDLE']);
  fs.writeFileSync(P('no_extension_text'), 'NOEXTNEEDLE just some notes without any extension\n'); M('no_extension_text', 'text', ['NOEXTNEEDLE']);
  fs.writeFileSync(P('script_no_ext'), '#!/usr/bin/env python3\nprint("SHEBANGNEEDLE")\n'); M('script_no_ext', 'code', ['SHEBANGNEEDLE'], { language: 'Python' });
  fs.writeFileSync(P('contact.vcf'), 'BEGIN:VCARD\nVERSION:3.0\nFN:VCFNEEDLE Person\nEMAIL:p@example.com\nEND:VCARD\n'); M('contact.vcf', 'data', ['VCFNEEDLE Person']);
  fs.writeFileSync(P('meeting.ics'), 'BEGIN:VCALENDAR\nVERSION:2.0\nBEGIN:VEVENT\nSUMMARY:ICSNEEDLE planning\nDTSTART:20240309T100000Z\nEND:VEVENT\nEND:VCALENDAR\n'); M('meeting.ics', 'data', ['ICSNEEDLE planning']);
  // 60 MB text file: must be read in a bounded, streaming way
  const line = 'HUGENEEDLE filler line with enough words to look like a log entry 0123456789\n';
  const fd = fs.openSync(P('huge.txt'), 'w'); const chunk = Buffer.from(line.repeat(13000)); for (let i = 0; i < 60; i++) fs.writeSync(fd, chunk); fs.writeSync(fd, 'TAILNEEDLE at the very end\n'); fs.closeSync(fd);
  M('huge.txt', 'text', ['HUGENEEDLE'], { truncated: true });
}

// ------------------------------------------------------------------ e-mail
{
  const b64 = Buffer.from('ATTACHNEEDLE attached notes file\n').toString('base64');
  const eml = (n, subj, extra = '') => [
    `From: =?UTF-8?B?${Buffer.from('Zoë Sender').toString('base64')}?= <zoe${n}@example.com>`, 'To: Bob <bob@example.com>, carol@example.com',
    `Subject: =?UTF-8?Q?${subj}?=`, `Date: Sat, 09 Mar 2024 10:0${n}:00 +0000`, `Message-ID: <msg${n}@example.com>`, 'MIME-Version: 1.0',
    'Content-Type: multipart/mixed; boundary="outer"', '', '--outer', 'Content-Type: multipart/alternative; boundary="inner"', '',
    '--inner', 'Content-Type: text/plain; charset="iso-8859-1"', 'Content-Transfer-Encoding: quoted-printable', '',
    `EMLNEEDLE${n} plain body with caf=E9 and a soft line=`, ' break.' + extra, '',
    '--inner', 'Content-Type: text/html; charset="utf-8"', 'Content-Transfer-Encoding: base64', '',
    Buffer.from(`<html><body><p>HTMLBODY${n} <b>rich</b> version</p><script>EMLSCRIPTBAIT</script></body></html>`).toString('base64'), '--inner--',
    '--outer', 'Content-Type: text/plain; name="notes.txt"', 'Content-Disposition: attachment; filename="notes.txt"', 'Content-Transfer-Encoding: base64', '', b64, '--outer--', '',
  ].join('\r\n');
  fs.writeFileSync(P('message.eml'), eml(1, 'EMLSUBJECT_caf=C3=A9_invoice'));
  M('message.eml', 'email', ['EMLNEEDLE1 plain body with café and a soft line break.', 'Zoë Sender', 'bob@example.com', 'notes.txt'], { title: 'EMLSUBJECT café invoice', absent: ['EMLSCRIPTBAIT'] });
  fs.writeFileSync(P('archive.mbox'), [1, 2, 3].map((n) => `From zoe${n}@example.com Sat Mar  9 10:0${n}:00 2024\n` + eml(n, `MBOXSUBJECT${n}`, '\r\n>From escaped line').replace(/\r\n/g, '\n')).join('\n'));
  M('archive.mbox', 'email', ['EMLNEEDLE1', 'EMLNEEDLE3', 'MBOXSUBJECT2']);
}

// ------------------------------------------------------------------ 7z, media (say + ffmpeg)
if (run('7z', ['a', '-bso0', '-bsp0', P('bundle.7z'), P('people.csv'), P('notes.md'), P('photo.png')])) M('bundle.7z', 'archive', ['people.csv', 'notes.md', 'photo.png']);
{
  const ff = '/opt/homebrew/bin/ffmpeg';
  const words = 'This is a voice memo about the quarterly budget. The speech needle is pineapple forty two.';
  if (run('say', ['-o', P('_memo.aiff'), words])) {
    const meta = ['-metadata', 'title=AUDIOTITLE Budget memo', '-metadata', 'artist=AUDIOARTIST Sift Singers', '-metadata', 'album=AUDIOALBUM Spike Sessions', '-metadata', 'date=2024', '-metadata', 'genre=Speech', '-metadata', 'track=3'];
    for (const [out, args] of [['memo.mp3', ['-c:a', 'libmp3lame', '-b:a', '96k', '-id3v2_version', '3']], ['memo.m4a', ['-c:a', 'aac', '-b:a', '96k']], ['memo.flac', ['-c:a', 'flac']],
      ['memo.ogg', ['-c:a', 'libvorbis']], ['memo.opus', ['-c:a', 'libopus']], ['memo.wav', ['-c:a', 'pcm_s16le']], ['memo.aiff', ['-c:a', 'pcm_s16be']]])
      if (run(ff, ['-y', '-loglevel', 'error', '-i', P('_memo.aiff'), ...args, ...meta, P(out)])) M(out, 'audio', [], out === 'memo.aiff' ? { tags: { title: 'AUDIOTITLE Budget memo' }, note: 'ffmpeg writes only NAME/(c)/ANNO text chunks into AIFF; artist/album are not in the file' } : { tags: { title: 'AUDIOTITLE Budget memo', artist: 'AUDIOARTIST Sift Singers', album: 'AUDIOALBUM Spike Sessions' } });
    if (run(ff, ['-y', '-loglevel', 'error', '-i', P('memo.mp3'), '-i', P('photo.jpg'), '-map', '0:a', '-map', '1:v', '-c', 'copy', '-id3v2_version', '3', '-disposition:v', 'attached_pic', P('memo_cover.mp3')]))
      M('memo_cover.mp3', 'audio', [], { tags: { title: 'AUDIOTITLE Budget memo', artist: 'AUDIOARTIST Sift Singers', album: 'AUDIOALBUM Spike Sessions' } });   // embedded cover art -> thumbnail
    fs.writeFileSync(P('_subs.srt'), '1\n00:00:00,500 --> 00:00:02,500\nSUBNEEDLE embedded subtitle one\n\n2\n00:00:03,000 --> 00:00:05,000\nSecond embedded cue\n');
    const draw = "drawtext=text='VIDEONEEDLE frame text':fontfile=/System/Library/Fonts/Helvetica.ttc:fontsize=48:fontcolor=white:x=40:y=100";
    const vsrc = ['-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=25:duration=6', '-i', P('_memo.aiff')];
    let vf = ['-vf', draw];
    if (!run(ff, ['-y', '-loglevel', 'error', ...vsrc, ...vf, '-t', '1', '-f', 'null', '-'])) vf = [];   // ffmpeg built without drawtext
    const vmeta = ['-metadata', 'title=VIDEOTITLE Test clip'];
    if (run(ff, ['-y', '-loglevel', 'error', ...vsrc, '-i', P('_subs.srt'), ...vf, '-map', '0:v', '-map', '1:a', '-map', '2:s', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-c:s', 'mov_text', '-shortest', '-movflags', '+faststart', ...vmeta, P('clip.mp4')]))
      M('clip.mp4', 'video', [], { video: { width: 640, height: 360, duration: 5.1 }, subtitles: ['SUBNEEDLE embedded subtitle one'] });
    if (run(ff, ['-y', '-loglevel', 'error', ...vsrc, ...vf, '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', ...vmeta, P('clip_moov_at_end.mov')])) M('clip_moov_at_end.mov', 'video', [], { video: { width: 640, height: 360, duration: 5.1 } });
    if (run(ff, ['-y', '-loglevel', 'error', ...vsrc, ...vf, '-c:v', 'libvpx-vp9', '-b:v', '300k', '-c:a', 'libopus', '-shortest', ...vmeta, P('clip.webm')])) M('clip.webm', 'video', [], { video: { width: 640, height: 360, duration: 5.1 } });
    if (run(ff, ['-y', '-loglevel', 'error', ...vsrc, '-i', P('_subs.srt'), ...vf, '-map', '0:v', '-map', '1:a', '-map', '2:s', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-c:s', 'srt', '-shortest', ...vmeta, P('clip.mkv')]))
      M('clip.mkv', 'video', [], { video: { width: 640, height: 360, duration: 5.1 }, subtitles: ['SUBNEEDLE embedded subtitle one'] });
    if (run(ff, ['-y', '-loglevel', 'error', ...vsrc, ...vf, '-c:v', 'mpeg4', '-c:a', 'mp3', '-shortest', P('clip.avi')])) M('clip.avi', 'video', [], {});
  }
}

// ------------------------------------------------------------------ files borrowed from the Mac-engine spike (made from Apple's own templates / tools there)
const mac = path.resolve(ROOT, '../formats/samples');
for (const [f, kind] of [['iwork.pages', 'document'], ['iwork.key', 'presentation'], ['iwork_template.numbers', 'spreadsheet'], ['generated.numbers', 'spreadsheet'], ['photo_exif.heic', 'image'], ['photo.avif', 'image'],
  ['font.ttf', 'font'], ['macho_binary', 'app'], ['encrypted.pdf', 'pdf'], ['legacy.xls', 'spreadsheet'], ['disk.dmg', 'archive'], ['library.jar', 'archive'], ['encrypted.7z', 'archive'], ['bundle.tar.xz', 'archive'], ['single.txt.bz2', 'archive'], ['video_transport_stream.ts', 'video']]) {
  if (fs.existsSync(path.join(mac, f))) { fs.copyFileSync(path.join(mac, f), P('mac_' + f)); M('mac_' + f, kind, [], { borrowed: true, ...(f.startsWith('encrypted') ? { expectError: true } : {}) }); }   // password-protected: a clear error, not a hang
}

for (const f of fs.readdirSync(S)) if (f.startsWith('_')) fs.rmSync(P(f));
fs.writeFileSync(P('manifest.json'), JSON.stringify(manifest, null, 1));
console.log(`${manifest.length} samples in ${S}`);
