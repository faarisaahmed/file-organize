// File-name helpers for rename suggestions and organize (docs/SPEC.md §11.5, §11.6). Owner: P01.
// Port of mac/sift/core/naming.py (vectors: tests/vectors/naming.json).
// `windows`: the engine says whether the names are for Windows (this module never looks at the platform). Windows and the
// browsers on it refuse < > : " / \ | ? * and control characters, a dot or space at the end, and device names (CON, NUL,
// COM1 ...) with any extension. Without the flag nothing here changes: a Mac keeps the names it allows.
import { casefold, collapseWs, pyLStrip, pyRStrip, pyStrip, cps } from './identifiers.js';
import { isJunk, fmtYmd, mediaTitle, localDt } from './smarttitle.js';

export const MAX_STEM_CP = 120;
export const MAX_BYTES = 255;
const CTRL = /[\x00-\x1f\x7f]/g;
const WIN_CHARS = /[<>:"/\\|?*\x00-\x1f]/g;
const WIN_DEVICE = /^(?:con|prn|aux|nul|conin\$|conout\$|clock\$|(?:com|lpt)[1-9\u00b9\u00b2\u00b3])$/i;
const WIN_FILES = new Set(['desktop.ini', 'thumbs.db']);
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

const winEnds = (s) => s.replace(/^ +/, '').replace(/[. ]+$/, '');
const winReserved = (s) => WIN_DEVICE.test(s.split('.')[0].replace(/ +$/, '')) || WIN_FILES.has(s.toLowerCase());

// measured (tests/windows/facts.spec.mjs): hidden at 12 characters, shown at 14
const winTilde = (s) => s.includes('~') && (s.startsWith('~') || s.endsWith('~') || s.length <= 13);

/** What Windows (or a browser on it) refuses in this file or folder name: {chars: the forbidden characters in order of
 * appearance, ends: it starts with a space or ends with a dot or space, reserved: a name Windows keeps for itself,
 * tilde: it looks like a short 8.3 name or a temporary file, which browsers on Windows neither list nor make}. */
export function windowsProblems(name) {
  name = name || '';
  const bare = name.replace(WIN_CHARS, '');
  const kept = winEnds(bare);
  return { chars: [...new Set(name.match(WIN_CHARS) || [])].join(''), ends: kept !== bare, reserved: winReserved(kept), tilde: winTilde(kept) };
}

/** The nearest name Windows accepts, for one file or folder: forbidden characters, spaces at the start and dots and spaces
 * at the end are left out, a reserved name gets a '_' ('con.txt' -> 'con_.txt'), '~' becomes '-' where browsers on Windows
 * hide it ('a~1.txt'). A name that is fine is returned as it is;
 * '_' when nothing is left of a name that had something. */
export function windowsName(name) {
  let kept = winEnds((name || '').replace(WIN_CHARS, ''));
  if (winReserved(kept)) {
    const first = kept.split('.')[0];
    kept = `${first.replace(/ +$/, '')}_${kept.slice(first.length)}`;
  }
  if (winTilde(kept)) kept = kept.replace(/~/g, '-');
  return kept || (name ? '_' : '');
}

/** windowsName for every part of a '/'-separated path. */
export function windowsPath(rel) {
  return (rel || '').split('/').map(windowsName).join('/');
}

/** The name cut at the end of its stem to at most maxUnits UTF-16 units (as Windows counts); the extension stays. '' when
 * fewer than 8 characters of a longer stem would be left. */
export function shortenName(name, maxUnits) {
  if (name.length <= maxUnits) return name;
  const [stem, ext] = splitName(name);
  const suffix = ext ? '.' + ext : '';
  const a = cps(stem);
  while (a.length && a.join('').length + suffix.length > maxUnits) a.pop();
  const cut = a.join('').replace(/[. ]+$/, '');
  return cps(cut).length >= 8 ? cut + suffix : '';
}

function clean(s, windows = false) {
  s = (s || '').normalize('NFC');
  if (windows) s = s.replace(WIN_CHARS, '');
  s = s.replace(/\u00b7/g, ' ');
  s = s.replace(/[/:\x00]/g, '');
  s = s.replace(CTRL, '');
  s = collapseWs(s);
  s = pyStrip(pyLStrip(s, '.'));
  return s;
}

const utf8Len = (s) => enc.encode(s).length;

/** Strip / : NUL, control characters and leading dots; '·' -> space; collapse spaces; stem ≤ 120 code points;
 * whole name ≤ 255 UTF-8 bytes; extension kept as given; with `windows` a name Windows accepts. '' when nothing usable is
 * left. */
export function sanitize(name, windows = false) {
  if (windows && splitName(name)[1] && !clean(splitName(name)[0], true)) return '';     // '???.txt': an extension alone is no name
  let [stem, ext] = splitName(clean(name, windows));
  stem = clean(stem, windows);
  ext = clean(ext, windows).replace(/ /g, '');
  if (!stem) return '';
  let a = cps(stem).slice(0, MAX_STEM_CP);
  stem = pyRStrip(a.join(''));
  const suffix = ext ? '.' + ext : '';
  while (stem && utf8Len(stem + suffix) > MAX_BYTES) {
    a = cps(stem);
    stem = pyRStrip(a.slice(0, -1).join(''));
  }
  if (!stem) return '';
  if (!windows) return stem + suffix;
  return winEnds(stem + suffix) ? windowsName(stem + suffix) : '';     // '...' and the like are nothing usable, not '_'
}

/** '{YYYY-MM-DD} {title}.{ext}' for junk names only; a media-metadata title (§11.5 rule 7) does not repeat the date. */
export function suggestName(file, smartTitle, tz = null, windows = false) {
  const name = String(file.name || '');
  if (!smartTitle || !isJunk(name)) return null;
  const day = fmtYmd(Number(file.best_date || 0), tz);
  let title = smartTitle;
  if (smartTitle === mediaTitle(file, tz)) title = mediaTitle(file, tz, true) || smartTitle;
  const ext = String(file.ext || '') || splitName(name)[1].toLowerCase();
  const out = sanitize(`${day} ${title}` + (ext ? `.${ext}` : ''), windows);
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
export function expandTemplate(tpl, file, tz = null, windows = false) {
  if (!tpl) return '';
  const d = localDt(Number(file.best_date || 0), tz);
  const vals = {
    yyyy: String(d.year).padStart(4, '0'), mm: String(d.month).padStart(2, '0'), dd: String(d.day).padStart(2, '0'),
    kind: String(file.kind || 'other'), ext: String(file.ext || 'none'),
  };
  const out = tpl.replace(/\{(yyyy|mm|dd|kind|ext)\}/g, (_m, k) => vals[k]);
  return out.split('/').map((p) => clean(p, windows)).filter((p) => p).map((p) => (windows ? windowsName(p) : p)).join('/');
}
