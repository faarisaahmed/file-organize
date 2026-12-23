// site/app/ui/kinds.js (docs/V2-PLAN.md §3.5.2): kind tints, language and extension badges, kind tiles.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tintOf, iconOf, badgeOf, langAbbr, langName, sizeClass, kindTile, fileOfName, TINTS, LANG_ABBR, LANG_NAMES } from '../../../site/app/ui/kinds.js';
import { ICON_NAMES } from '../../../site/app/ui/dom.js';

test('tintOf: every kind maps to one of the ten tints (§3.5.2 table)', () => {
  const cases = {
    image: 'photo', design: 'photo', video: 'video', audio: 'audio', document: 'doc', text: 'doc', ebook: 'doc',
    pdf: 'pdf', spreadsheet: 'sheet', presentation: 'slides', code: 'code', data: 'code', archive: 'archive', email: 'email',
  };
  for (const [kind, tint] of Object.entries(cases)) {
    assert.equal(tintOf(kind), tint, kind);
    assert.equal(tintOf({ kind, ext: '' }), tint, `hit ${kind}`);
  }
  assert.equal(tintOf('other'), 'doc');
  assert.equal(tintOf(null), 'doc');
  assert.equal(tintOf({ kind: 'unheard-of' }), 'doc');
  for (const t of Object.values(cases)) assert.ok(TINTS.includes(t));
});

test('tintOf: extensions and categories that read differently (csv/numbers sheet, key slides, scans pdf)', () => {
  assert.equal(tintOf({ kind: 'document', ext: 'csv' }), 'sheet');
  assert.equal(tintOf({ kind: 'spreadsheet', ext: 'numbers' }), 'sheet');
  assert.equal(tintOf({ kind: 'document', ext: 'key' }), 'slides');
  assert.equal(tintOf({ kind: 'document', ext: 'docx', categories: ['scan'] }), 'pdf');
  // media and code keep their tint whatever the category or extension
  assert.equal(tintOf({ kind: 'image', ext: 'pdf', categories: ['scan'] }), 'photo');
  assert.equal(tintOf({ kind: 'code', ext: 'csv' }), 'code');
});

test('iconOf: every tint has a glyph in the sprite', () => {
  for (const t of TINTS) {
    const kind = { photo: 'image', video: 'video', audio: 'audio', doc: 'document', pdf: 'pdf', sheet: 'spreadsheet',
      slides: 'presentation', code: 'code', archive: 'archive', email: 'email' }[t];
    assert.ok(ICON_NAMES.includes(iconOf(kind)), `${t} -> ${iconOf(kind)}`);
  }
});

test('langAbbr: the plan\'s abbreviations, at most 3 characters', () => {
  const want = { python: 'PY', go: 'GO', kotlin: 'KT', rust: 'RS', typescript: 'TS', javascript: 'JS', c: 'C', cpp: 'C++',
    csharp: 'C#', swift: 'SW', ruby: 'RB', php: 'PHP', shell: 'SH', sql: 'SQL', r: 'R', java: 'JV' };
  for (const [id, abbr] of Object.entries(want)) assert.equal(langAbbr(id), abbr, id);
  assert.equal(langAbbr('TypeScript'), 'TS');
  assert.equal(langAbbr(''), '');
  assert.equal(langAbbr(null), '');
  assert.equal(langAbbr('nim'), 'NIM');
  assert.equal(langAbbr('haskell'), 'HS');
  assert.equal(langAbbr('some-new-language'), 'SO');            // unknown: first two letters
  for (const v of Object.values(LANG_ABBR)) assert.ok(v.length >= 1 && v.length <= 3, v);
});

test('badgeOf: code shows the language (else the extension), documents the extension, media nothing', () => {
  assert.deepEqual(badgeOf({ kind: 'code', ext: 'py', lang: 'python' }), { kind: 'lang', text: 'PY' });
  assert.deepEqual(badgeOf({ kind: 'code', ext: 'ts', lang: 'typescript' }), { kind: 'lang', text: 'TS' });
  assert.deepEqual(badgeOf({ kind: 'code', ext: 'hpp', lang: null }), { kind: 'lang', text: 'C++' });
  assert.deepEqual(badgeOf({ kind: 'code', ext: '', lang: 'shell' }), { kind: 'lang', text: 'SH' });    // shebang script
  assert.deepEqual(badgeOf({ kind: 'code', ext: 'cs', lang: 'csharp' }), { kind: 'lang', text: 'C#' });
  assert.deepEqual(badgeOf({ kind: 'code', ext: 'java', lang: 'java' }), { kind: 'lang', text: 'JV' });
  for (const [kind, ext, text] of [['document', 'docx', 'DOCX'], ['presentation', 'key', 'KEY'], ['document', 'pages', 'PAGES'],
    ['ebook', 'epub', 'EPUB'], ['document', 'html', 'HTML'], ['document', 'htm', 'HTML'], ['pdf', 'pdf', 'PDF'], ['spreadsheet', 'xlsx', 'XLSX'],
    ['spreadsheet', 'numbers', 'NUM']]) {
    assert.deepEqual(badgeOf({ kind, ext }), { kind: 'ext', text }, ext);
  }
  assert.deepEqual(badgeOf({ kind: 'text', ext: 'md', lang: 'markdown' }), { kind: 'ext', text: 'MD' });
  assert.equal(badgeOf({ kind: 'image', ext: 'jpg' }), null);
  assert.equal(badgeOf({ kind: 'video', ext: 'mov' }), null);
  assert.equal(badgeOf({ kind: 'document', ext: '' }), null);
  assert.equal(badgeOf({ kind: 'document', ext: 'webarchive' }), null);       // too long for a badge
  assert.equal(badgeOf(null), null);
});

test('sizeClass: the four fixed sizes, anything else is xl', () => {
  assert.equal(sizeClass(16), 's16');
  assert.equal(sizeClass(28), 's28');
  assert.equal(sizeClass(32), 's32');
  assert.equal(sizeClass(44), 's44');
  assert.equal(sizeClass(120), 'sxl');
  assert.equal(sizeClass(undefined), 's44');
});

// ------------------------------------------------------------------ kindTile with a minimal DOM
function fakeDocument() {
  class Node {
    constructor(tag) { this.tagName = tag; this.children = []; this.attrs = {}; this.style = {}; this.dataset = {}; this.className = ''; this.textContent = ''; }
    setAttribute(k, v) { if (k === 'class') this.className = v; else this.attrs[k] = String(v); }
    getAttribute(k) { return k === 'class' ? this.className : (this.attrs[k] ?? null); }
    appendChild(c) { this.children.push(c); return c; }
    get classList() { return { contains: (c) => this.className.split(/\s+/).includes(c) }; }
  }
  return {
    createElement: (t) => new Node(t),
    createElementNS: (_ns, t) => new Node(t),
    createTextNode: (t) => { const n = new Node('#text'); n.textContent = t; n.nodeType = 3; return n; },
  };
}

test('kindTile: tinted tile with the glyph, the language text for code, an extension badge for documents', () => {
  const saved = globalThis.document;
  globalThis.document = fakeDocument();
  try {
    const photo = kindTile({ kind: 'image', ext: 'jpg' }, 44);
    assert.ok(photo.classList.contains('kind-tile') && photo.classList.contains('k-photo') && photo.classList.contains('s44'));
    assert.equal(photo.children[0].tagName, 'svg');
    assert.equal(photo.children[0].children[0].attrs.href, '#i-photo');

    const code = kindTile({ kind: 'code', ext: 'py', lang: 'python' }, 28);
    assert.ok(code.classList.contains('k-code') && code.classList.contains('s28'));
    assert.equal(code.children[0].className, 'kt-lang');
    assert.equal(code.children[0].children[0].textContent, 'PY');

    const doc = kindTile({ kind: 'document', ext: 'docx' }, 32);
    assert.ok(doc.classList.contains('k-doc') && doc.classList.contains('has-ext'));
    assert.equal(doc.children[1].className, 'kt-ext');
    assert.equal(doc.children[1].children[0].textContent, 'DOCX');

    const small = kindTile({ kind: 'pdf', ext: 'pdf' }, 16);                     // no badge at 16 px
    assert.equal(small.children.length, 1);

    const big = kindTile({ kind: 'presentation', ext: 'key' }, 120);
    assert.ok(big.classList.contains('sxl') && big.classList.contains('k-slides'));
    assert.equal(big.style.width, '120px');
    assert.equal(big.style.height, '120px');
  } finally {
    globalThis.document = saved;
  }
});

test('langName: display names match languages.json; unknown ids are capitalised', async () => {
  const { readFile } = await import('node:fs/promises');
  const { languages } = JSON.parse(await readFile(new URL('../../../site/app/shared/languages.json', import.meta.url), 'utf8'));
  const byId = new Map(Object.entries(languages).map(([name, l]) => [l.id, name]));
  for (const [id, name] of Object.entries(LANG_NAMES)) assert.equal(name, byId.get(id), id);
  for (const id of ['python', 'go', 'kotlin', 'rust', 'swift', 'ruby', 'shell', 'java', 'c', 'r', 'cpp', 'csharp', 'markdown', 'emacs-lisp']) assert.equal(langName(id), byId.get(id), id);
  assert.equal(langName(''), '');
  assert.equal(langName(null), '');
});

test('fileOfName: the kind of a file of which only the name is known, as shared/filetypes.json has it', async () => {
  const { readFile } = await import('node:fs/promises');
  const table = JSON.parse(await readFile(new URL('../../../site/app/shared/filetypes.json', import.meta.url), 'utf8')).ext_kind;
  for (const [name, kind] of [['Desktop/Screenshot 1.png', 'image'], ['a/IMG_5102 copy.HEIC', 'image'], ['x.psd', 'design'], ['x.mov', 'video'],
    ['x.m4a', 'audio'], ['x.pdf', 'pdf'], ['x.docx', 'document'], ['x.xlsx', 'spreadsheet'], ['x.key', 'presentation'], ['x.zip', 'archive'], ['x.eml', 'email']]) {
    const f = fileOfName(name);
    assert.equal(f.kind, kind, name);
    assert.equal(table['.' + f.ext], kind, name);
  }
  assert.deepEqual(fileOfName('src/main.py'), { kind: 'code', ext: 'py' });
  for (const n of ['README', '.gitignore', 'v1.2/notes', '', null]) assert.equal(fileOfName(n).kind, 'other', String(n));
});
