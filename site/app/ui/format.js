// Formatting helpers (docs/SPEC.md §3.14, docs/V2-PLAN.md §7.8). Owner: W2-RESULTS (was P11).
// Pure functions: no DOM, no globals except the clock default, so they run in Node, workers and the page.
// Exact exports of §3.14: bytes, duration, relDate, eta, count, reasonLabel, errorLabel. Extra exports below them
// (plural, pendingLine, folderLabel) are shared by the P11 views. v2: stageLabel, the 'meaning' and 'looks' reason
// labels, plural() keeps working without a `many` form ("1 duplicate" / "3 duplicates", D5).

import { BLOCKED, ONLINE_ONLY } from './words.js';
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** '3,120' (en-US grouping, no locale lookup so output is identical everywhere). */
export function count(n) {
  const v = Number(n);
  if (!Number.isFinite(v)) return '0';
  const neg = v < 0;
  const s = String(Math.round(Math.abs(v)));
  const out = s.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return neg ? '-' + out : out;
}

/** '1.2 GB' (decimal units, like Finder): one decimal below 10, whole numbers above. */
export function bytes(n) {
  const v = Number(n);
  if (!Number.isFinite(v) || v <= 0) return '0 bytes';
  if (v < 1000) return `${Math.round(v)} ${Math.round(v) === 1 ? 'byte' : 'bytes'}`;
  const units = ['KB', 'MB', 'GB', 'TB', 'PB'];
  let x = v / 1000;
  let i = 0;
  while (x >= 999.5 && i < units.length - 1) { x /= 1000; i++; }
  const txt = x < 9.95 ? (Math.round(x * 10) / 10).toFixed(1).replace(/\.0$/, '') : String(Math.round(x));
  return `${txt} ${units[i]}`;
}

/** 'm:ss' below an hour, else 'h:mm:ss'. Negative / missing → '0:00'. */
export function duration(sec) {
  let s = Math.floor(Number(sec));
  if (!Number.isFinite(s) || s < 0) s = 0;
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  const ss = String(r).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
}

function dayStart(d) { return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime(); }

/**
 * Relative date of a unix timestamp in seconds: 'just now' · '12 min ago' · '2 h ago' · 'yesterday' · '3 days ago'
 * · '3 Mar' (this year) · '3 Mar 2024'. `now` is in seconds too (defaults to the clock).
 */
export function relDate(ts, now) {
  const t = Number(ts);
  if (!Number.isFinite(t) || t <= 0) return '';
  const n = Number.isFinite(Number(now)) && now != null ? Number(now) : Date.now() / 1000;
  const diff = n - t;
  const d = new Date(t * 1000);
  const nd = new Date(n * 1000);
  const days = Math.round((dayStart(nd) - dayStart(d)) / 86400000);
  if (diff >= 0) {
    if (diff < 45) return 'just now';
    if (diff < 3600) return `${Math.max(1, Math.round(diff / 60))} min ago`;
    if (days === 0) return `${Math.max(1, Math.floor(diff / 3600))} h ago`;
    if (days === 1) return 'yesterday';
    if (days < 7) return `${days} days ago`;
  }
  const base = `${d.getDate()} ${MONTHS[d.getMonth()]}`;
  return d.getFullYear() === nd.getFullYear() && diff >= 0 ? base : `${base} ${d.getFullYear()}`;
}

/** '≈ 6 min', '≈ 2 h'; '' for unknown. */
export function eta(sec) {
  const s = Number(sec);
  if (sec == null || !Number.isFinite(s) || s < 0) return '';
  if (s < 90) return '≈ 1 min';
  if (s < 3600 * 1.5) return `≈ ${Math.round(s / 60)} min`;
  return `≈ ${Math.round(s / 3600)} h`;
}

/** '1 photo' / '3 photos' / '1,204 files' (plural = singular + 's' unless given; 'y' after a consonant → 'ies'). */
export function plural(n, one, many) {
  const v = Number(n);
  const word = String(one ?? '');
  const other = many || (/[^aeiou]y$/i.test(word) ? word.slice(0, -1) + 'ies' : /(s|x|z|ch|sh)$/i.test(word) ? word + 'es' : word + 's');
  return `${count(v)} ${v === 1 ? word : other}`;
}

/** Plain-language name of a pipeline stage (Activity, first-run card, Welcome step 3). */
const STAGE_LABELS = {
  scan: 'Finding files', hash: 'Checking for duplicates', meta: 'Reading details', text: 'Reading documents',
  ocr: 'Reading text in photos', labels: 'Recognising photos', video: 'Reading text in videos',
  speech: 'Listening to recordings', thumb: 'Making previews', embed: 'Understanding meaning',
};
export function stageLabel(stage) {
  const k = String(stage || '');
  if (STAGE_LABELS[k]) return STAGE_LABELS[k];
  return k ? k[0].toUpperCase() + k.slice(1) : '';
}

/** Last `parts` path components of a folder path ('/Users/u/Taxes/2023' → 'Taxes/2023'). */
export function folderLabel(folder, parts = 1) {
  const segs = String(folder || '').split('/').filter(Boolean);
  if (!segs.length) return '';
  return segs.slice(-Math.max(1, parts)).join('/');
}

/** The snippet of a Reason or Match, as shown. Two models can give a photo the same label: "receipt receipt" says it once. */
export function reasonHtml(reason) {
  const html = String((reason && reason.snippetHtml) || '');
  if (!reason || reason.kind !== 'label') return html;
  const bare = (w) => w.replace(/<\/?mark>/g, '').toLowerCase();
  return html.split(' ').filter((w, i, all) => !i || bare(w) !== bare(all[i - 1])).join(' ');
}

/** The label next to a snippet: "Looks like: dog" + "dog" says the same word twice, so the snippet keeps it. */
export function reasonLead(reason) {
  const said = String((reason && reason.snippetHtml) || '').replace(/<[^>]*>/g, '').toLowerCase();
  const word = reason && { label: reason.label, tag: reason.tag }[reason.kind];
  return word && said.includes(String(word).toLowerCase()) ? { label: 'Looks like', tag: 'Tag' }[reason.kind] : reasonLabel(reason);
}

/** Reason label (§3.5 table) for a Reason or Match. */
export function reasonLabel(reason) {
  if (!reason || !reason.kind) return '';
  const r = reason;
  switch (r.kind) {
    case 'filename': return 'Filename';
    case 'title': return 'Title';
    case 'tag': return r.tag ? `Tag: ${r.tag}` : 'Tag';
    case 'label': return r.label ? `Looks like: ${r.label}` : 'Looks like';
    case 'folder': return r.folder ? `Folder: ${folderLabel(r.folder, 2)}` : 'Folder';
    case 'code':
      if (r.symbol) return `In code: ${r.symbol}`;
      return r.line != null ? `In code, line ${r.line}` : 'In code';
    case 'page': return r.page != null ? `Page ${r.page}` : 'In text';
    case 'text': return 'In text';
    case 'meta': return 'Details';
    case 'photo_text': return 'Text in photo';
    case 'screenshot_text': return 'Text in screenshot';
    case 'scan_page': return r.page != null ? `Page ${r.page} (scanned)` : 'Scanned page';
    case 'video_text': return r.t != null ? `On screen at ${duration(r.t)}` : 'On screen';
    case 'speech': return r.t != null ? `Said at ${duration(r.t)}` : 'Said in a recording';
    case 'meaning': return 'Similar meaning';
    case 'looks': return 'Looks like';
    default: return String(r.kind);
  }
}

const ERROR_LABELS = {
  // stage failure codes (§6.4)
  E_ENCRYPTED: 'password-protected',
  E_CORRUPT: 'damaged',
  E_UNSUPPORTED_FORMAT: 'not supported',
  E_CODEC: 'codec not supported in this browser',
  E_TOO_LARGE: 'too large',
  E_TIMEOUT: 'took too long',
  get E_DATALESS() { return ONLINE_ONLY; },
  E_IO: "couldn't open",
  // engine errors that can reach a toast
  E_BAD_REQUEST: 'not a valid request',
  E_AUTH: 'not allowed',
  E_NOT_FOUND: 'not found',
  E_CONFLICT: 'already exists',
  E_PLAN_STALE: 'the preview is out of date',
  E_FILE_CHANGED: 'changed since the preview',
  E_PLAN_TOO_BIG: 'too many files at once',
  E_UNSUPPORTED: 'not available here',
  E_NOT_IMPLEMENTED: 'not available yet',
  get E_TCC_DENIED() { return BLOCKED; },
  E_PERMISSION: 'permission needed',
  E_OFFLINE: 'drive not connected',
  E_NO_SPACE: 'disk full',
  E_QUOTA: 'browser storage full',
  E_DOWNLOAD: 'download failed',
  E_HASH_MISMATCH: "download didn't match",
  E_CANCELLED: 'cancelled',
  E_SUPERSEDED: 'replaced by a newer search',
  E_READONLY_INDEX: 'index from a newer version',
  E_INTERNAL: 'something went wrong',
};

/** Plain-language label of an error code (§6.4). Unknown codes → "couldn't read". */
export function errorLabel(code) {
  return ERROR_LABELS[code] || "couldn't read";
}

const PENDING_WORDS = [['text', 'document'], ['ocr', 'photo'], ['speech', 'recording'], ['video', 'video']];

/**
 * 'Still reading: 1,240 photos, 6 recordings. Results will update.' or '' when nothing is pending (§3.5). `stages`
 * (QueueStatus.stages): files that wait for something, such as a helper nobody downloaded, are not being read.
 */
export function pendingLine(pending, stages = null) {
  if (!pending) return '';
  const left = (k) => (Number(pending[k]) || 0) - (Number(stages && stages[k] && stages[k].blocked) || 0);
  const parts = PENDING_WORDS.filter(([k]) => left(k) > 0).map(([k, w]) => plural(left(k), w));
  return parts.length ? `Still reading: ${parts.join(', ')}. Results will update.` : '';
}
