// xml.js (P08; lifted from docs/spikes/web-formats) - a tiny, allocation-light XML walker for well-formed machine-written XML (OOXML, ODF, OPF, plist...).
// Not a validating parser: no DTDs, no entity expansion beyond the 5 predefined + numeric (so no "billion laughs").
//   walkXml(xml, { open(tag, attrSrc, selfClosing), close(tag), text(str) })   tag includes its prefix ("w:p")
//   xmlAttr(attrSrc, 'r:id')  ->  decoded value | null

const NAMED = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
export const decodeXmlText = (s) => (s.indexOf('&') < 0 ? s : s.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|amp|lt|gt|quot|apos);/g, (m, e) => {
  if (e[0] !== '#') return NAMED[e];
  const cp = e[1] === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
  return cp > 0 && cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff) ? String.fromCodePoint(cp) : '\ufffd';
}));

export function xmlAttr(src, name) {
  let from = 0;
  for (;;) {
    const i = src.indexOf(name + '=', from);
    if (i < 0) return null;
    const before = i === 0 ? 32 : src.charCodeAt(i - 1);
    if (before === 32 || before === 9 || before === 10 || before === 13) {
      const q = src[i + name.length + 1], e = src.indexOf(q, i + name.length + 2);
      return e < 0 ? null : decodeXmlText(src.slice(i + name.length + 2, e));
    }
    from = i + 1;
  }
}

export function walkXml(xml, h) {
  const n = xml.length;
  let i = 0;
  while (i < n) {
    const lt = xml.indexOf('<', i);
    if (lt < 0) break;
    if (lt > i && h.text) h.text(xml.slice(i, lt));
    const c = xml.charCodeAt(lt + 1);
    if (c === 33) {                                                       // comment, CDATA, DOCTYPE
      if (xml.startsWith('<!--', lt)) { const e = xml.indexOf('-->', lt + 4); i = e < 0 ? n : e + 3; continue; }
      if (xml.startsWith('<![CDATA[', lt)) { const e = xml.indexOf(']]>', lt + 9); if (h.text) h.text(xml.slice(lt + 9, e < 0 ? n : e).replace(/&/g, '&amp;')); i = e < 0 ? n : e + 3; continue; }
    }
    const gt = xml.indexOf('>', lt + 1);
    if (gt < 0) break;
    i = gt + 1;
    if (c === 63 || c === 33) continue;                                   // <?pi?>  <!DOCTYPE>
    if (c === 47) { if (h.close) h.close(xml.slice(lt + 2, gt).trimEnd()); continue; }
    const self = xml.charCodeAt(gt - 1) === 47;
    let sp = lt + 1; while (sp < gt) { const ch = xml.charCodeAt(sp); if (ch === 32 || ch === 9 || ch === 10 || ch === 13 || ch === 47) break; sp++; }
    const tag = xml.slice(lt + 1, sp);
    if (h.open) h.open(tag, xml.slice(sp, self ? gt - 1 : gt), self);
    if (self && h.close) h.close(tag);
  }
}

/** first text content of <tag>...</tag> (for small metadata parts) */
export function xmlFirst(xml, tag) {
  const m = new RegExp('<' + tag + '(?:\\s[^>]*)?>([^<]*)</' + tag + '>').exec(xml);
  return m ? decodeXmlText(m[1]).trim() || null : null;
}
