// html.js (P08; lifted from docs/spikes/web-formats) - HTML / XHTML / XML -> plain text, safely, inside a Worker.
//
// DOMParser does not exist in workers, and we would not want it anyway: this is a single-pass tokenizer that only ever
// produces a string.  Nothing is parsed into a DOM, no URL is fetched, no script or event handler can run.
//   * <script> <style> <template> <head>-only metadata and comments are dropped (their text is never searchable noise)
//   * block-level tags become line breaks, <td>/<th> become tabs, inline tags vanish ("In<b>line</b>" stays "Inline")
//   * character references are decoded with the WHATWG table (vendor/entities.js, 24 KB)
//   * <title>, <meta name=description|keywords|author>, img alt text and <html lang> are captured
// Input size is the caller's business (extract.js caps it); cost is linear, ~60 MB/s in Chromium.
import { decodeHTML } from '../../../../vendor/entities.js';

const BLOCK = new Set('address article aside blockquote body br caption dd details dialog div dl dt fieldset figcaption figure footer form h1 h2 h3 h4 h5 h6 header hgroup hr li main nav ol option p pre section summary table tbody tfoot thead title tr ul'.split(' '));
const CELL = new Set(['td', 'th']);
const SKIP = new Set(['script', 'style', 'template']);                 // raw text we never want
const RCDATA = new Set(['textarea', 'title']);                         // text until the matching close tag, entities decoded
const decode = (s) => (s.indexOf('&') < 0 ? s : decodeHTML(s));

/** value of attribute `name` inside a start tag's attribute source (no regex backtracking on hostile input) */
function attr(src, name) {
  const re = new RegExp('(?:^|[\\s"\'/])' + name + '\\s*=\\s*(?:"([^"]*)"|\'([^\']*)\'|([^\\s"\'>]+))', 'i');
  const m = re.exec(src);
  return m ? decode(m[1] ?? m[2] ?? m[3] ?? '') : null;
}

/**
 * @param {string} html
 * @param {{xml?:boolean}} opt  xml:true = no HTML-specific element rules (used for generic XML, RSS, plist...)
 * @returns {{text:string, title:string|null, meta:Record<string,string>}}
 */
export function htmlToText(html, { xml = false } = {}) {
  const out = [];
  const meta = {};
  let title = null, i = 0;
  const n = html.length;
  const push = (s) => { if (s) out.push(s); };
  while (i < n) {
    const lt = html.indexOf('<', i);
    if (lt < 0) { push(decode(html.slice(i))); break; }
    if (lt > i) push(decode(html.slice(i, lt)));
    const c = html.charCodeAt(lt + 1);
    if (c === 33 /* ! */) {
      if (html.startsWith('<!--', lt)) { const e = html.indexOf('-->', lt + 4); i = e < 0 ? n : e + 3; continue; }
      if (html.startsWith('<![CDATA[', lt)) { const e = html.indexOf(']]>', lt + 9); push(html.slice(lt + 9, e < 0 ? n : e)); i = e < 0 ? n : e + 3; continue; }
      const e = html.indexOf('>', lt + 2); i = e < 0 ? n : e + 1; continue;                      // <!DOCTYPE ...>
    }
    if (c === 63 /* ? */) { const e = html.indexOf('>', lt + 2); i = e < 0 ? n : e + 1; continue; }   // <?xml ...?>
    const closing = c === 47 /* / */;
    const ns = lt + (closing ? 2 : 1), c2 = html.charCodeAt(ns);
    if (!((c2 >= 65 && c2 <= 90) || (c2 >= 97 && c2 <= 122))) { push('<'); i = lt + 1; continue; }   // "a < b", "5 > 3": a literal "<"
    // find the end of the tag, honouring quoted attribute values
    let j = ns, q = 0;
    for (; j < n; j++) { const ch = html.charCodeAt(j); if (q) { if (ch === q) q = 0; } else if (ch === 34 || ch === 39) q = ch; else if (ch === 62) break; }
    if (j >= n) { i = n; break; }                                                                 // unterminated tag at EOF: drop it
    let k = ns; while (k < j) { const ch = html.charCodeAt(k); if (ch === 32 || ch === 9 || ch === 10 || ch === 13 || ch === 12 || ch === 47) break; k++; }
    let tag = html.slice(ns, k).toLowerCase();
    const colon = tag.indexOf(':'); if (colon >= 0) tag = tag.slice(colon + 1);                    // xhtml:p, svg:text
    const attrs = closing ? '' : html.slice(k, j);
    i = j + 1;
    if (!xml && !closing) {
      if (SKIP.has(tag) || RCDATA.has(tag)) {
        const re = new RegExp('</' + tag + '[\\s/>]', 'ig'); re.lastIndex = i;
        const m = re.exec(html), end = m ? m.index : n;
        if (RCDATA.has(tag)) { const t = decode(html.slice(i, end)); if (tag === 'title') { if (title === null) title = t.replace(/\s+/g, ' ').trim(); } else push('\n' + t + '\n'); }
        if (m) { const e = html.indexOf('>', m.index); i = e < 0 ? n : e + 1; } else i = n;
        continue;
      }
      if (tag === 'meta') {
        const name = (attr(attrs, 'name') || attr(attrs, 'property') || '').toLowerCase(), content = attr(attrs, 'content');
        if (content && ['description', 'keywords', 'author', 'og:title', 'og:description', 'date', 'generator'].includes(name)) meta[name] = content;
      } else if (tag === 'img' || tag === 'area' || tag === 'input') { const alt = attr(attrs, 'alt'); if (alt) push(' ' + alt + ' '); } else if (tag === 'html') { const l = attr(attrs, 'lang'); if (l) meta.lang = l; }
    }
    if (xml) push(closing ? '\n' : ' ');
    else if (CELL.has(tag)) push('\t');
    else if (BLOCK.has(tag)) push('\n');
  }
  // collapse whitespace: runs of spaces -> one space, runs of blank lines -> one line break
  const text = out.join('').replace(/[ \t\u00a0\f\v]+/g, (m) => (m.indexOf('\t') >= 0 ? '\t' : ' ')).replace(/[ \t]*\r?\n[ \t\n\r]*/g, '\n').trim();
  return { text, title, meta };
}
