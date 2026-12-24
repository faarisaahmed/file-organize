// Kind tiles and badges (docs/V2-PLAN.md §3.5.2). Owner: W2-RESULTS (was W1-SHELL).
// A kind tile stands in for a file when there is nothing to render: tinted square, kind glyph, and for code the
// language abbreviation (PY, TS, C++ …) instead of a glyph; documents keep the page glyph and add an extension badge.
// Colour is never the only signal: the glyph or text always differs. Pure helpers (tintOf, iconOf, badgeOf,
// langAbbr, langName) run in Node; kindTile needs a document.
import { h, icon } from './dom.js';

/** Tint name (CSS class k-<tint>, token --k-<tint>) per file kind (filetypes.json kinds). */
const KIND_TINT = Object.freeze({
  image: 'photo', design: 'photo', video: 'video', audio: 'audio',
  document: 'doc', text: 'doc', ebook: 'doc', pdf: 'pdf', spreadsheet: 'sheet', presentation: 'slides',
  code: 'code', data: 'code', archive: 'archive', email: 'email',
  font: 'doc', app: 'archive', folder: 'doc', other: 'doc',
});
/** Extensions whose tint differs from their kind's (csv/numbers read as sheets, key as slides, scans as pdf). */
const EXT_TINT = Object.freeze({ csv: 'sheet', tsv: 'sheet', numbers: 'sheet', key: 'slides', pdf: 'pdf', eml: 'email', msg: 'email' });
/** Category names that change the tint of a non-media file (FileDetail.categories): a scan reads as a PDF. */
const CAT_TINT = Object.freeze({ scan: 'pdf' });

const TINT_ICON = Object.freeze({
  photo: 'photo', video: 'video', audio: 'audio', doc: 'doc', pdf: 'pdf', sheet: 'sheet', slides: 'slides',
  code: 'code', archive: 'archive', email: 'email',
});

export const TINTS = Object.freeze(Object.keys(TINT_ICON));

/** Language id (languages.json `id`) → ≤ 3-character badge. */
export const LANG_ABBR = Object.freeze({
  python: 'PY', go: 'GO', kotlin: 'KT', rust: 'RS', typescript: 'TS', tsx: 'TS', javascript: 'JS', jsx: 'JS',
  c: 'C', cpp: 'C++', csharp: 'C#', swift: 'SW', ruby: 'RB', php: 'PHP', shell: 'SH', bash: 'SH', zsh: 'SH',
  'shell-script': 'SH', sql: 'SQL', plsql: 'SQL', tsql: 'SQL', plpgsql: 'SQL', r: 'R', java: 'JV',
  'objective-c': 'OC', 'objective-c++': 'OC', scala: 'SC', dart: 'DA', lua: 'LUA', perl: 'PL', haskell: 'HS',
  elixir: 'EX', erlang: 'ERL', clojure: 'CLJ', zig: 'ZIG', julia: 'JL', matlab: 'M', powershell: 'PS',
  batchfile: 'BAT', css: 'CSS', scss: 'CSS', less: 'CSS', vue: 'VUE', svelte: 'SV', json: '{}', yaml: 'YML',
  toml: 'TML', xml: 'XML', markdown: 'MD', makefile: 'MK', dockerfile: 'DKR', groovy: 'GVY', 'f#': 'F#',
  fsharp: 'F#', ocaml: 'ML', nim: 'NIM', crystal: 'CR', assembly: 'ASM', 'vim-script': 'VIM', 'emacs-lisp': 'EL', dotenv: 'ENV',
});
/** Language id → display name where capitalising the id is not enough (names as in shared/languages.json). */
export const LANG_NAMES = Object.freeze({
  typescript: 'TypeScript', tsx: 'TSX', javascript: 'JavaScript', cpp: 'C++', csharp: 'C#', php: 'PHP', sql: 'SQL',
  plsql: 'PLSQL', tsql: 'TSQL', plpgsql: 'PLpgSQL', 'objective-c': 'Objective-C', matlab: 'MATLAB', powershell: 'PowerShell',
  css: 'CSS', scss: 'SCSS', json: 'JSON', yaml: 'YAML', toml: 'TOML', xml: 'XML', html: 'HTML', fsharp: 'F#',
  ocaml: 'OCaml', 'vim-script': 'Vim script', graphql: 'GraphQL', hcl: 'HCL', tex: 'TeX', csv: 'CSV', cmake: 'CMake', ini: 'INI',
});

/** Display name of a language id ('python' → 'Python', 'cpp' → 'C++'), '' when there is none. */
export function langName(lang) {
  const id = String(lang || '').trim().toLowerCase();
  if (!id) return '';
  return LANG_NAMES[id] || id.split('-').filter(Boolean).map((w) => w[0].toUpperCase() + w.slice(1)).join(' ');
}

/** Extension → language badge, for code files whose language is unknown. */
const EXT_LANG = Object.freeze({
  py: 'PY', pyw: 'PY', go: 'GO', kt: 'KT', kts: 'KT', rs: 'RS', ts: 'TS', tsx: 'TS', mts: 'TS', cts: 'TS',
  js: 'JS', jsx: 'JS', mjs: 'JS', cjs: 'JS', c: 'C', h: 'C', cpp: 'C++', cc: 'C++', cxx: 'C++', hpp: 'C++',
  hh: 'C++', cs: 'C#', swift: 'SW', rb: 'RB', php: 'PHP', sh: 'SH', bash: 'SH', zsh: 'SH', sql: 'SQL', r: 'R',
  java: 'JV', m: 'OC', mm: 'OC', scala: 'SC', dart: 'DA', lua: 'LUA', pl: 'PL', hs: 'HS', ex: 'EX', exs: 'EX',
  erl: 'ERL', clj: 'CLJ', zig: 'ZIG', jl: 'JL', ps1: 'PS', bat: 'BAT', css: 'CSS', scss: 'CSS', vue: 'VUE',
  svelte: 'SV', json: '{}', yaml: 'YML', yml: 'YML', toml: 'TML', xml: 'XML', md: 'MD',
});
/** Document-like kinds that get an extension badge. */
const EXT_BADGE_KINDS = new Set(['document', 'pdf', 'spreadsheet', 'presentation', 'ebook', 'text', 'email']);
/** Badge text where the extension itself is not the best one (a badge has room for five characters). */
const EXT_NAMES = Object.freeze({ htm: 'HTML', xhtml: 'HTML', markdown: 'MD', jpeg: 'JPG', numbers: 'NUM' });

const ext = (hit) => String((hit && hit.ext) || '').replace(/^\./, '').toLowerCase();

/** Kinds of the common extensions, for a file of which only the name is known. */
const NAME_KINDS = Object.entries({
  image: 'jpg jpeg png gif heic heif webp avif tif tiff bmp svg dng cr2 cr3 nef arw raf', design: 'psd ai sketch fig xd indd afdesign afphoto',
  video: 'mov mp4 m4v mkv webm avi', audio: 'mp3 m4a wav aac flac ogg opus aif aiff', pdf: 'pdf', spreadsheet: 'xlsx xls numbers ods csv tsv',
  presentation: 'pptx ppt key odp', document: 'docx doc pages odt rtf', text: 'txt md', email: 'eml msg', ebook: 'epub mobi',
  archive: 'zip gz tar tgz 7z rar dmg', data: 'json yaml yml toml xml',
}).flatMap(([kind, exts]) => exts.split(' ').map((e) => [e, kind]));
const KIND_OF_EXT = new Map(NAME_KINDS);

/** {kind, ext} from a file name or path, for kindTile when there is no Hit ('a/IMG_1.JPG' → image). */
export function fileOfName(path) {
  const m = /[^/\\]\.([^./\\]+)$/.exec(String(path || ''));
  const e = m ? m[1].toLowerCase() : '';
  return { kind: KIND_OF_EXT.get(e) || (EXT_LANG[e] ? 'code' : 'other'), ext: e };
}

/** Tint of a kind ('image' → 'photo'); `hitOrKind` may be a Hit/FileDetail or a kind string. */
export function tintOf(hitOrKind) {
  if (!hitOrKind) return 'doc';
  if (typeof hitOrKind === 'string') return KIND_TINT[hitOrKind] || 'doc';
  const e = ext(hitOrKind);
  const kind = hitOrKind.kind;
  if (kind === 'image' || kind === 'video' || kind === 'audio' || kind === 'code') return KIND_TINT[kind];
  for (const c of hitOrKind.categories || []) if (CAT_TINT[c]) return CAT_TINT[c];
  if (EXT_TINT[e] && (kind === 'document' || kind === 'spreadsheet' || kind === 'presentation' || kind === 'pdf' ||
    kind === 'email' || kind === 'text' || !kind)) return EXT_TINT[e];
  return KIND_TINT[kind] || 'doc';
}

/** Icon name (ui/icons.svg) for a kind or hit. */
export function iconOf(hitOrKind) {
  return TINT_ICON[tintOf(hitOrKind)] || 'doc';
}

/** ≤ 3-character language badge for a language id, or '' when unknown. */
export function langAbbr(lang) {
  const id = String(lang || '').trim().toLowerCase();
  if (!id) return '';
  if (LANG_ABBR[id]) return LANG_ABBR[id];
  const clean = id.replace(/[^a-z0-9+#]/g, '');
  if (!clean) return '';
  return (clean.length <= 3 ? clean : clean.slice(0, 2)).toUpperCase();
}

/**
 * Badge of a file: {kind:'lang', text:'PY'} for code (language, else extension), {kind:'ext', text:'DOCX'} for
 * documents, null otherwise.
 */
export function badgeOf(hit) {
  if (!hit) return null;
  const e = ext(hit);
  if (hit.kind === 'code' || hit.kind === 'data' || (hit.lang && hit.kind !== 'text' && !EXT_BADGE_KINDS.has(hit.kind))) {
    const t = langAbbr(hit.lang) || EXT_LANG[e] || (e && e.length <= 3 ? e.toUpperCase() : '');
    return t ? { kind: 'lang', text: t } : null;
  }
  if (EXT_BADGE_KINDS.has(hit.kind) && e) {
    const t = EXT_NAMES[e] || e.toUpperCase();
    return /^[A-Z0-9]{2,5}$/.test(t) ? { kind: 'ext', text: t } : null;
  }
  return null;
}

/** Size class of a tile: 16, 28, 32, 44, else 'xl' (geometry set on the element). */
export function sizeClass(size) {
  const n = Number(size) || 44;
  return [16, 28, 32, 44].includes(n) ? `s${n}` : 'sxl';
}

/**
 * The tile element: <span class="kind-tile k-<tint> s<size>"> with the kind glyph (or the language text) and, for
 * documents ≥ 32 px, the extension badge. Sizes other than 16/28/32/44 get width/height in px.
 * @param {object} hit Hit or FileDetail (kind, ext, lang, categories?)
 * @param {number} [size]
 */
export function kindTile(hit, size = 44) {
  const tint = tintOf(hit);
  const n = Number(size) || 44;
  const sc = sizeClass(n);
  const badge = badgeOf(hit);
  const label = hit && hit.kind ? `${hit.kind}${badge ? ' ' + badge.text : ''}` : null;
  const el = h('span', { class: ['kind-tile', 'cont', `k-${tint}`, sc, badge && badge.kind === 'ext' && n >= 32 && 'has-ext'],
    'aria-hidden': 'true', 'data-kind': (hit && hit.kind) || null, 'data-label': label });
  if (sc === 'sxl') { el.style.width = `${n}px`; el.style.height = `${n}px`; }
  if (badge && badge.kind === 'lang' && n >= 24) el.appendChild(h('span', { class: 'kt-lang' }, badge.text));
  else el.appendChild(icon(iconOf(hit)));
  if (badge && badge.kind === 'ext' && n >= 32) el.appendChild(h('span', { class: 'kt-ext' }, badge.text));
  return el;
}
