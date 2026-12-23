// Grid tile fit, page shapes and mini text previews (docs/V2-PLAN.md §3.5.6, §3.5.7). Owner: W2-RESULTS (was P11).
//
// Grid tiles have a 4:3 media box and photos fill it (object-fit: cover). Text-heavy pictures (screenshots, photos or
// scans of documents and cards) lose the text at the left and right edges that way, so they are fitted inside the
// tile instead (contain, on the tile background). Pure functions; results.js / preview/_common.js apply them.
//
//   tileFit(hit) -> 'contain' | 'cover' | 'auto'
//     contain: documents (pdf, presentation, ...), pictures whose match is text in the picture (OCR reasons),
//              screenshots by name, videos whose match is text on screen
//     cover:   anything else that is not a picture or a video
//     auto:    other pictures and videos: decided from the loaded thumbnail (the video's poster) with plainEdges(),
//              so a screen recording's poster (text on a plain window) is not cut at the edges either
//   plainEdges(rgba, w, h) -> boolean
//     true when the picture's outer ring is one plain, unsaturated colour (paper, a window or page background,
//     a card on a plain table): a document-like picture. Photos have varied or coloured edges.
//   isPage(hit) -> boolean                    documents whose thumbnail is a page render: shown as a page, not a photo
//   miniMode(hit) -> 'code' | 'doc' | 'slide' | null    files whose tile shows the start of their text
//   firstSlide(text) -> string                the text of the first slide that has any, without its "# Slide 1" line
//   miniLines(text) -> string[]               the first lines of a file for that tile
//   miniTokens(line) -> [{text, cls}]         a light tint (comments, strings, numbers, keywords) for code lines
import { isScreenshotName } from '../engine/core/categories.js';

const TEXT_REASONS = new Set(['photo_text', 'screenshot_text', 'scan_page', 'video_text']);
const DOC_KINDS = new Set(['pdf', 'presentation', 'document', 'spreadsheet', 'ebook']);
export const EDGE_RING = 2;                 // px of a 32 x 32 sample
export const EDGE_MAX_STD = 14;             // grey levels (0-255)
export const EDGE_MAX_CHROMA = 28;          // mean max(r,g,b) - min(r,g,b) (0-255)
export const SAMPLE = 32;

/** @param {{kind:string, name?:string, reason?:{kind:string}|null}} hit */
export function tileFit(hit) {
  if (!hit) return 'cover';
  if (DOC_KINDS.has(hit.kind)) return 'contain';
  if (hit.kind !== 'image' && hit.kind !== 'video') return 'cover';
  if (hit.reason && TEXT_REASONS.has(hit.reason.kind)) return 'contain';
  if (hit.kind === 'video') return 'auto';
  if (isScreenshotName(hit.name)) return 'contain';
  return 'auto';
}

/** @param {Uint8ClampedArray|Uint8Array} rgba @param {number} w @param {number} h */
export function plainEdges(rgba, w, h) {
  const ring = Math.max(1, Math.min(EDGE_RING, Math.floor(Math.min(w, h) / 4)));
  let n = 0; let sum = 0; let sq = 0; let chroma = 0; let clear = 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (x >= ring && x < w - ring && y >= ring && y < h - ring) continue;
      const i = (y * w + x) * 4;
      if (rgba[i + 3] < 16) { clear++; continue; }          // transparent edge (a logo, a cut-out): plain
      const r = rgba[i]; const g = rgba[i + 1]; const b = rgba[i + 2];
      const grey = (r * 77 + g * 150 + b * 29) >> 8;
      sum += grey; sq += grey * grey; n++;
      chroma += Math.max(r, g, b) - Math.min(r, g, b);
    }
  }
  if (!n) return clear > 0;
  const mean = sum / n;
  const std = Math.sqrt(Math.max(0, sq / n - mean * mean));
  return std <= EDGE_MAX_STD && chroma / n <= EDGE_MAX_CHROMA;
}

/** Sample a loaded <img> (32 x 32) and decide; false when it cannot be read (cover stays). */
export function imageHasPlainEdges(img) {
  try {
    const c = document.createElement('canvas');
    c.width = SAMPLE; c.height = SAMPLE;
    const ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(img, 0, 0, SAMPLE, SAMPLE);
    return plainEdges(ctx.getImageData(0, 0, SAMPLE, SAMPLE).data, SAMPLE, SAMPLE);
  } catch { return false; }
}

/** True for documents whose thumbnail is a render of a page or slide. */
export function isPage(hit) { return Boolean(hit && DOC_KINDS.has(hit.kind)); }

const MINI_CODE = new Set(['code', 'data', 'spreadsheet']);
const MINI_DOC = new Set(['text', 'document', 'ebook', 'email']);
export const MINI_LINES = 10;
export const MINI_CHARS = 600;

/** How a file without a picture previews in the grid: its first lines as 'code' (mono) or 'doc', its first 'slide', or null (kind tile). */
export function miniMode(hit) {
  if (!hit) return null;
  return MINI_CODE.has(hit.kind) ? 'code' : MINI_DOC.has(hit.kind) ? 'doc' : hit.kind === 'presentation' ? 'slide' : null;
}

/** The line that starts a slide in the text of a presentation ("# Slide 3", "# Slide 3: Plan"). */
export const SLIDE_LINE = /^# (Slide \d+(?:: .*)?)$/;

/** The text of the first slide that has any, without its "# Slide 1" line; a text without such lines is one slide. */
export function firstSlide(text) {
  let own = [];
  for (const line of String(text || '').split('\n')) {
    if (!SLIDE_LINE.test(line)) own.push(line);
    else if (own.some((l) => l.trim())) break;
    else own = [];
  }
  return own.join('\n').trim();
}

/** The first `lines` lines of `text` (at most `chars` characters): no leading blank lines, tabs as two spaces. */
export function miniLines(text, lines = MINI_LINES, chars = MINI_CHARS) {
  const out = String(text || '').slice(0, chars).replace(/\r\n?/g, '\n').replace(/\t/g, '  ').replace(/^(?: *\n)+/, '')
    .split('\n').slice(0, lines).map((l) => l.replace(/\s+$/, ''));
  while (out.length && !out[out.length - 1]) out.pop();
  return out;
}

// comments | strings | numbers | keywords of the common languages (no lookbehind: older WebKit cannot parse it)
const MINI_TOKEN = new RegExp([
  /(\/\/.*|\/\*.*?(?:\*\/|$)|#[ !].*|--\s.*|<!--.*?(?:-->|$))/,
  /("""|'''|"(?:[^"\\]|\\.)*"?|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`?)/,
  /(\b\d[\w.]*\b)/,
  /(\b(?:abstract|as|async|await|break|case|catch|class|const|continue|def|default|defer|do|elif|else|end|enum|export|extends|extern|false|final|finally|fn|for|from|func|function|fun|go|if|impl|implements|import|in|interface|is|lambda|let|match|mod|module|mut|namespace|new|nil|none|None|null|package|private|protected|pub|public|raise|return|select|self|static|struct|super|switch|template|this|throw|trait|true|True|False|try|type|typedef|use|using|val|var|void|when|where|while|with|yield|SELECT|FROM|WHERE|INSERT|CREATE|TABLE)\b)/,
].map((r) => r.source).join('|'), 'g');
const MINI_CLS = ['tk-c', 'tk-s', 'tk-n', 'tk-k'];

/** Split one code line into tinted pieces; the pieces joined are always the line itself. */
export function miniTokens(line) {
  const s = String(line || '');
  const out = [];
  let pos = 0;
  for (const m of s.matchAll(MINI_TOKEN)) {
    if (!m[0]) continue;
    if (m.index > pos) out.push({ text: s.slice(pos, m.index), cls: '' });
    out.push({ text: m[0], cls: MINI_CLS[m.slice(1).findIndex((g) => g !== undefined)] || '' });
    pos = m.index + m[0].length;
  }
  if (pos < s.length) out.push({ text: s.slice(pos), cls: '' });
  return out;
}
