// File-name helpers for rename suggestions and organize (docs/SPEC.md §11.5, §11.6). Owner: P01.
// Port of mac/sift/core/naming.py (vectors: tests/vectors/naming.json).
import { casefold, collapseWs, pyLStrip, pyRStrip, pyStrip, cps } from './identifiers.js';
import { isJunk, fmtYmd, mediaTitle, localDt } from './smarttitle.js';

export const MAX_STEM_CP = 120;
export const MAX_BYTES = 255;
const CTRL = /[\x00-\x1f\x7f]/g;
const enc = new TextEncoder();

export function nameKey(name) {
  return casefold((name || '').normalize('NFC'));
}

/** ['report.final', 'pdf'] for 'report.final.pdf'; ['.bashrc', ''] for dotfiles. */
export function splitName(name) {
  name = name || '';
  const i = name.lastIndexOf('.');
  if (i <= 0) return [name, ''];
  return [name.slice(0, i), name.slice(i + 1)];
}

function clean(s) {
  s = (s || '').normalize('NFC');
  s = s.replace(/\u00b7/g, ' ');
  s = s.replace(/[/:\x00]/g, '');
  s = s.replace(CTRL, '');
  s = collapseWs(s);
  s = pyStrip(pyLStrip(s, '.'));
  return s;
}

const utf8Len = (s) => enc.encode(s).length;

/** Strip / : NUL, control characters and leading dots; '·' -> space; collapse spaces; stem ≤ 120 code points;
 * whole name ≤ 255 UTF-8 bytes; extension kept as given. '' when nothing usable is left. */
export function sanitize(name) {
  let [stem, ext] = splitName(clean(name));
  stem = clean(stem);
  ext = clean(ext).replace(/ /g, '');
  if (!stem) return '';
  let a = cps(stem).slice(0, MAX_STEM_CP);
  stem = pyRStrip(a.join(''));
  const suffix = ext ? '.' + ext : '';
  while (stem && utf8Len(stem + suffix) > MAX_BYTES) {
    a = cps(stem);
    stem = pyRStrip(a.slice(0, -1).join(''));
  }
  return stem ? stem + suffix : '';
}

/** '{YYYY-MM-DD} {title}.{ext}' for junk names only; a media-metadata title (§11.5 rule 7) does not repeat the date. */
export function suggestName(file, smartTitle, tz = null) {
  const name = String(file.name || '');
  if (!smartTitle || !isJunk(name)) return null;
  const day = fmtYmd(Number(file.best_date || 0), tz);
  let title = smartTitle;
  if (smartTitle === mediaTitle(file, tz)) title = mediaTitle(file, tz, true) || smartTitle;
  const ext = String(file.ext || '') || splitName(name)[1].toLowerCase();
  const out = sanitize(`${day} ${title}` + (ext ? `.${ext}` : ''));
  return out || null;
}

/** name, or 'stem (2).ext', 'stem (3).ext' … whose nameKey is not in takenKeys. */
export function resolveConflict(name, takenKeys) {
  const taken = takenKeys instanceof Set ? takenKeys : new Set(takenKeys || []);
  if (!taken.has(nameKey(name))) return name;
  const [stem, ext] = splitName(name);
  for (let n = 2; ; n++) {
    const cand = `${stem} (${n})` + (ext ? `.${ext}` : '');
    if (!taken.has(nameKey(cand))) return cand;
  }
}

/** '{yyyy}/{mm}' -> '2024/03' from best_date in tz. Placeholders: yyyy mm dd kind ext. Each path component is
 * sanitized; empty components are dropped. */
export function expandTemplate(tpl, file, tz = null) {
  if (!tpl) return '';
  const d = localDt(Number(file.best_date || 0), tz);
  const vals = {
    yyyy: String(d.year).padStart(4, '0'), mm: String(d.month).padStart(2, '0'), dd: String(d.day).padStart(2, '0'),
    kind: String(file.kind || 'other'), ext: String(file.ext || 'none'),
  };
  const out = tpl.replace(/\{(yyyy|mm|dd|kind|ext)\}/g, (_m, k) => vals[k]);
  return out.split('/').map(clean).filter((p) => p).join('/');
}
