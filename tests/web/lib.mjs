// Playwright 1.57.0 harness for tests/web (docs/SPEC.md §14, §4). Owner: P00.
//
// Two halves in one file:
//   1. FakeEngine (browser-safe, no imports): the full §6.2 engine interface over canned, fixture-shaped data
//      (the same files tools/make_fixtures.py writes: the WiFi screenshot, the passport voice memo, the invoice
//      PDF, parse_invoice.py, kestrel.ts, Harbour Nights.mp3, the standup video…). P11/P12 test the UI against it.
//   2. Node helpers (dynamic imports only, so this module also loads in the page): startServer, openApp,
//      requestLog, collectErrors, pageKeys.
//
// Use from a spec:
//   import { test, expect } from 'playwright/test';
//   import { startServer, openApp } from '../lib.mjs';
//   let srv; test.beforeAll(async () => { srv = await startServer(); }); test.afterAll(() => srv.close());
//   test('x', async ({ page }) => {
//     const app = await openApp(page, srv, { engine: 'fake', fake: { kind: 'mac' } });
//     await page.evaluate(() => __sift.engine.emit('queue', { ... }));   // push events from the test
//     expect(app.errors).toEqual([]);
//   });
//
// FakeEngine options ({kind, ...} — all optional):
//   kind 'mac'|'web' (default 'mac'): capabilities, unsupported methods and paths follow the engine kind
//   empty: true            first run: no roots, no files (Welcome)
//   files: FakeFile[]      replace the canned files (see FAKE_FILES for the shape)
//   now: seconds           clock for dates and "recent" (default NOW below)
//   rankCap: n             > n matches → tier 'recent' (default 2000)
//   delayMs: n             every call waits n ms (supersession tests: a newer search on the same channel
//                          rejects the older pending one with E_SUPERSEDED)
//   fail: {method: code | {code, message, details}}   that method rejects
//   openApps: {ext: {app, missing?}}   the app kept for a type; noDialogs / cancelDialog: true   the system's app dialog
//   caps: {flag: bool}     capability overrides; queue/notices/models/settings: replace those parts of status()
//   places: true|'windows' the standard folders are told as by the Mac app or the Windows program (engineInfo().places)
//   added: ['Documents', …]  (mac) these folders of /Users/u are added instead of /Users/u itself; other files are left out
//   downloadMs: n          duration of a simulated model download (default 600)
// Instrumentation: engine.calls [{method, args}], engine.emit(type, data), engine.state (mutable data).

export const NOW = 1797700000;                 // 2026-12-19, the vectors' clock (§6.10.6)
const DAY = 86400;

const ERRS = {
  BAD_REQUEST: 'E_BAD_REQUEST', NOT_FOUND: 'E_NOT_FOUND', CONFLICT: 'E_CONFLICT', UNSUPPORTED: 'E_UNSUPPORTED',
  SUPERSEDED: 'E_SUPERSEDED', CANCELLED: 'E_CANCELLED', PLAN_STALE: 'E_PLAN_STALE',
};
const EVENT_TYPES = ['queue', 'library', 'roots', 'models', 'batch', 'notice', 'settings', 'storage', 'update', 'bye',
  'capabilities'];
const MAC_UNSUPPORTED = ['emptySiftTrash'];
const WEB_UNSUPPORTED = ['pickDestination', 'droppedPaths', 'reveal', 'quickLook',
  'openWithApps', 'appIcons', 'openWith', 'openWithRules', 'forgetOpenWith'];
const GROUPS = {
  image: 'photos', video: 'videos', audio: 'audio', pdf: 'documents', document: 'documents', spreadsheet: 'documents',
  presentation: 'documents', text: 'documents', email: 'documents', ebook: 'documents', code: 'code',
  archive: 'archives', design: 'photos', other: 'other',
};
const THUMB_KINDS = ['image', 'video', 'pdf', 'presentation', 'design'];

class FakeError extends Error {
  constructor(code, message, details) { super(message || code); this.name = 'SiftError'; this.code = code; this.details = details || {}; }
  toJSON() { return { code: this.code, message: this.message, details: this.details }; }
}

/**
 * Canned library. Text columns: content (documents/code), ocr (images, scans, on-screen video text), transcript
 * (speech). `segs` are segments rows per column ({charStart, charEnd, page?|t?|tEnd?|line?|box?}).
 * Dates are offsets in days before `now`.
 */
export const FAKE_FILES = [
  { id: 1, rel: 'Desktop/Screenshot 2026-11-02 at 14.03.11.png', kind: 'image', ext: 'png', size: 412318, ago: 47,
    width: 2560, height: 1600, junk: true, title: 'Screenshot: WiFi Password: lighthouse4821', cats: ['screenshot'],
    ocr: 'WiFi Password: lighthouse4821\nNetwork: Harbour-5G\nRouter admin: 192.168.1.1',
    segs: { ocr: [{ charStart: 0, charEnd: 29, box: [0.12, 0.18, 0.46, 0.06] }, { charStart: 30, charEnd: 49, box: [0.12, 0.26, 0.31, 0.05] }] },
    labels: [{ label: 'document', confidence: 0.62, source: 'vision' }] },
  { id: 2, rel: 'Pictures/2026/IMG_4821.JPG', kind: 'image', ext: 'jpg', size: 3145728, ago: 120, width: 4032, height: 3024,
    junk: true, title: 'Dog on the beach, Aug 21, 2026', camera: 'Apple iPhone 15 Pro', gps: true, taken: 120,
    labels: [{ label: 'dog', confidence: 0.94, source: 'vision' }, { label: 'beach', confidence: 0.81, source: 'vision' }],
    suggested: ['pets'], tags: ['holiday 2026'], fav: true, cats: ['photo'] },
  { id: 3, rel: 'Pictures/2026/IMG_4822.HEIC', kind: 'image', ext: 'heic', size: 2211840, ago: 119, width: 4032, height: 3024,
    junk: true, title: 'Sunset, Aug 22, 2026', camera: 'Apple iPhone 15 Pro', gps: true, taken: 119,
    labels: [{ label: 'sunset', confidence: 0.88, source: 'vision' }, { label: 'sea', confidence: 0.71, source: 'vision' }],
    tags: ['holiday 2026'], cats: ['photo'] },
  { id: 4, rel: 'Documents/Invoices/Invoice_March_2026.pdf', kind: 'pdf', ext: 'pdf', size: 88231, ago: 265, pages: 3,
    title: 'Invoice INV-2026-031 — Harbour Design Studio',
    content: 'Invoice INV-2026-031\nHarbour Design Studio\nBilled to: Pelican Logistics\n\nWebsite redesign, phase 2   €980.00\nHosting (12 months)   €260.00\n\nTotal due €1,240.00 by 31 March 2026.\nPayment by bank transfer to the account on page 3.\n\nBank details\nIBAN on request.',
    segs: { content: [{ charStart: 0, charEnd: 140, page: 1 }, { charStart: 140, charEnd: 222, page: 2 }, { charStart: 222, charEnd: 248, page: 3 }] },
    tags: ['receipts', 'tax 2026'], cats: ['invoice'] },
  { id: 5, rel: 'Documents/Scans/scan_0001.pdf', kind: 'pdf', ext: 'pdf', size: 1534112, ago: 300, pages: 2, junk: true,
    title: 'Lease agreement — Rua das Flores 12',
    ocr: 'LEASE AGREEMENT\nRua das Flores 12, 2º Esq., Lisboa\nTenant: A. Silva\nMonthly rent: €1,150\nThe deposit is two months of rent.',
    segs: { ocr: [{ charStart: 0, charEnd: 80, page: 1, box: [0.1, 0.08, 0.8, 0.2] }, { charStart: 80, charEnd: 115, page: 2, box: [0.1, 0.1, 0.7, 0.05] }] },
    cats: ['scan'] },
  { id: 6, rel: 'Code/billing/parse_invoice.py', kind: 'code', ext: 'py', lang: 'python', size: 1822, ago: 15,
    content: '"""Parse supplier invoices into line items."""\nimport re\nfrom dataclasses import dataclass\n\n\n@dataclass\nclass InvoiceLine:\n    description: str\n    amount_cents: int\n\n\ndef parse_invoice(text: str) -> list[InvoiceLine]:\n    """Return the line items of an invoice."""\n    out = []\n    for m in re.finditer(r"^(.+?)\\s+€([\\d,.]+)$", text, re.M):\n        out.append(InvoiceLine(m.group(1).strip(), round(float(m.group(2).replace(",", "")) * 100)))\n    return out\n',
    symbols: [{ name: 'InvoiceLine', line: 7 }, { name: 'parse_invoice', line: 12 }] },
  { id: 7, rel: 'Code/kestrel/src/kestrel.ts', kind: 'code', ext: 'ts', lang: 'typescript', size: 640, ago: 9,
    content: 'import { Scene } from "./scene";\n\nexport function render_kestrel(scene: Scene, fps = 60): void {\n  scene.clear();\n  scene.draw("kestrel", { wings: "spread", fps });\n}\n',
    symbols: [{ name: 'render_kestrel', line: 3 }] },
  { id: 8, rel: 'Code/quota/main.go', kind: 'code', ext: 'go', lang: 'go', size: 512, ago: 30,
    content: 'package main\n\nimport "fmt"\n\n// QuotaExceeded is returned when a project is over its storage quota.\ntype QuotaExceeded struct{ Project string }\n\nfunc main() {\n\tfmt.Println("quota check")\n}\n',
    symbols: [{ name: 'QuotaExceeded', line: 6 }, { name: 'main', line: 8 }] },
  { id: 9, rel: 'Documents/Voice Memos/Voice memo 2026-10-04.m4a', kind: 'audio', ext: 'm4a', size: 98304, ago: 76,
    duration: 6.2, title: 'Voice memo: The passport is in the blue drawer',
    transcript: 'The passport is in the blue drawer next to the lighthouse photo.',
    segs: { transcript: [{ charStart: 0, charEnd: 33, t: 0.4, tEnd: 3.1 }, { charStart: 34, charEnd: 64, t: 3.1, tEnd: 5.9 }] } },
  { id: 10, rel: 'Music/Pelican Brass/Harbour Nights.mp3', kind: 'audio', ext: 'mp3', size: 4718592, ago: 400, duration: 214.0,
    title: 'Harbour Nights — Pelican Brass', content: 'Harbour Nights\nPelican Brass\nLive at the Lighthouse (2024)' },
  { id: 11, rel: 'Movies/standup-demo.mov', kind: 'video', ext: 'mov', size: 15728640, ago: 5, duration: 42.0, width: 1920, height: 1080,
    title: 'Standup demo: deploy the staging server',
    transcript: 'Okay, next we deploy the staging server and check the dashboard.',
    ocr: 'Staging: OK\nBuild 4821 passed',
    segs: { transcript: [{ charStart: 0, charEnd: 41, t: 2.0, tEnd: 5.5 }, { charStart: 42, charEnd: 64, t: 5.5, tEnd: 8.0 }],
      ocr: [{ charStart: 0, charEnd: 11, t: 12.0, box: [0.05, 0.05, 0.3, 0.06] }, { charStart: 12, charEnd: 29, t: 30.0, box: [0.05, 0.85, 0.4, 0.06] }] } },
  { id: 12, rel: 'Documents/Trip Notes.docx', kind: 'document', ext: 'docx', size: 24576, ago: 130,
    title: 'Trip Notes — Algarve', content: 'Trip Notes — Algarve\nCanary docx sentence for the fixture.\nBook the ferry to Ilha Deserta before 10:00.\nPack the snorkel and the blue towel.' },
  { id: 13, rel: 'Documents/Budget 2026.xlsx', kind: 'spreadsheet', ext: 'xlsx', size: 18432, ago: 60,
    content: 'Budget 2026\nRent\t1150\nGroceries\t420\nTransport\t90\nTotal\t1660', cats: ['finance'] },
  { id: 14, rel: 'Documents/Work/Quarterly Review.pptx', kind: 'presentation', ext: 'pptx', size: 2097152, ago: 22, pages: 12,
    title: 'Quarterly Review Q4 2026', content: 'Quarterly Review Q4 2026\nRevenue up 18%\nPelican Logistics renewal signed\nNext: staging migration',
    segs: { content: [{ charStart: 0, charEnd: 24, page: 1 }, { charStart: 25, charEnd: 41, page: 2 }, { charStart: 42, charEnd: 74, page: 3 }] } },
  { id: 15, rel: 'Documents/Receipts/Receipt-Lidl-2026-12-01.pdf', kind: 'pdf', ext: 'pdf', size: 40960, ago: 18, pages: 1,
    title: 'Receipt — Lidl, 1 Dec 2026', content: 'LIDL\nBananas 1.29\nCoffee 4.99\nTOTAL EUR 6.28\n01.12.2026 18:42',
    tags: ['receipts', 'tax 2026'], cats: ['receipt'] },
  { id: 16, rel: 'Documents/Pelican Project Plan.odt', kind: 'document', ext: 'odt', size: 30720, ago: 40,
    content: 'Pelican Project Plan\nMilestone 1: quota service\nMilestone 2: kestrel renderer\nOwner: Ana' },
  { id: 17, rel: 'notes.md', kind: 'text', ext: 'md', size: 300, ago: 1, lang: 'markdown',
    content: '# Notes\n- call the landlord about the deposit\n- renew passport (expires March)\n- lighthouse photo print' },
  { id: 18, rel: 'Downloads/backup-2024.zip', kind: 'archive', ext: 'zip', size: 52428800, ago: 700,
    content: 'backup-2024/contacts.vcf\nbackup-2024/photos/IMG_0001.JPG' },
  { id: 19, rel: 'Downloads/IMG_4821 copy.JPG', kind: 'image', ext: 'jpg', size: 3145728, ago: 110, width: 4032, height: 3024,
    junk: true, title: 'Dog on the beach, Aug 21, 2026', labels: [{ label: 'dog', confidence: 0.94, source: 'vision' }], dupOf: 2, cats: ['photo'] },
  { id: 20, rel: 'Desktop/Untitled.txt', kind: 'text', ext: 'txt', size: 52, ago: 3, junk: true, title: 'Remember the dentist on Tuesday',
    content: 'Remember the dentist on Tuesday at 9:30.' },
  { id: 21, rel: 'Documents/old-contract.pdf', kind: 'pdf', ext: 'pdf', size: 120000, ago: 900, status: 'missing',
    content: 'Service contract 2019' },
  { id: 22, rel: 'Archive/2019/report.pdf', kind: 'pdf', ext: 'pdf', size: 300000, ago: 2500, status: 'offline', content: 'Annual report 2019' },
  { id: 23, rel: '.ssh/id_ed25519', kind: 'other', ext: '', size: 411, ago: 500, namesOnly: true },
  { id: 24, rel: 'Documents/locked.pdf', kind: 'pdf', ext: 'pdf', size: 65536, ago: 80, error: 'E_ENCRYPTED' },
  { id: 25, rel: 'Movies/lecture.webm', kind: 'video', ext: 'webm', size: 734003200, ago: 2, duration: 3600, width: 1280, height: 720,
    pending: true, title: null },
];

const SHELVES = [
  { id: 'screenshots', label: 'Screenshots', query: 'is:screenshot' },
  { id: 'photos', label: 'Photos', query: 'type:photo' },
  { id: 'documents', label: 'Documents', query: 'type:document' },
  { id: 'code', label: 'Code', query: 'type:code' },
  { id: 'audio', label: 'Audio', query: 'type:audio' },
  { id: 'videos', label: 'Videos', query: 'type:video' },
];
const EXAMPLES = [
  { kind: 'screenshot_text', label: 'Text in screenshots', query: 'wifi password' },
  { kind: 'speech', label: 'Words said in recordings', query: 'said:passport' },
  { kind: 'code', label: 'Functions in your code', query: 'parse_invoice' },
  { kind: 'label', label: 'Things in photos', query: 'dog' },
];
const MODELS = {
  mac: [
    { id: 'whisper-base', label: 'Speech recognition', purpose: 'Turns speech in recordings and videos into searchable text',
      bytes: 147951465, downloadBytes: 147951465, host: 'huggingface.co', licence: 'MIT', bundle: true, state: 'absent' },
  ],
  web: [
    { id: 'whisper-tiny.en', label: 'Speech (English)', purpose: 'Turns speech in recordings and videos into searchable text',
      bytes: 43534389, downloadBytes: 65000000, host: 'this site', licence: 'MIT', bundle: true, state: 'absent' },
    { id: 'tesseract-eng', label: 'Text in images', purpose: 'Reads text in screenshots, photos and scans',
      bytes: 4113088, downloadBytes: 9000000, host: 'this site', licence: 'Apache-2.0', bundle: true, state: 'ready' },
    { id: 'mobileclip-s0', label: 'Things in photos', purpose: 'Recognises things in photos (dog, beach, receipt…)',
      bytes: 45000000, downloadBytes: 45000000, host: 'this site', licence: 'Apple Sample Code', bundle: false, state: 'absent' },
  ],
};
const OPEN_APPS = { video: ['QuickTime Player', 'VLC', 'IINA', 'Google Chrome'], audio: ['Music', 'QuickTime Player', 'VLC'],
  image: ['Preview', 'Photos', 'Pixelmator'], pdf: ['Preview', 'Google Chrome', 'Adobe Acrobat Reader'], text: ['TextEdit', 'Google Chrome', 'Xcode'] };
/** A made-up app icon: a coloured tile (a picture of no real app). */
const appIcon = (name) => `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><rect x="2" y="2" width="28" height="28" rx="7" fill="hsl(${[...name].reduce((n, c) => (n * 31 + c.charCodeAt(0)) % 360, 7)} 70% 50%)"/></svg>`)}`;
const DEFAULT_SETTINGS = {
  'ui.sort': 'relevance', 'ui.window': null, 'ui.firstRunAt': null, 'ui.closeHintShown': false,
  'home.examplesDismissed': false, 'reading.ocrLanguages': ['en-US'], 'reading.pauseOnBattery': false,
  'reading.videoTextAuto': true, 'privacy.sensitiveDefaults': true, 'helpers.cardDismissed': false,
  'ui.sidebarCollapsed': [], 'ui.sidebarHidden': [], 'organize.rules': [], 'queue.paused': false, 'queue.pausedUntil': null, 'history.keepDays': 90, 'backup.autoExport': false, 'log.level': 'info',
};
const SETTING_CHECKS = {
  'ui.sort': (v) => ['relevance', 'newest', 'largest', 'name'].includes(v), 'history.keepDays': (v) => Number.isInteger(v) && v >= 1 && v <= 3650,
  'log.level': (v) => ['debug', 'info', 'warning', 'error'].includes(v),
  'reading.ocrLanguages': (v) => Array.isArray(v) && v.length > 0 && v.length <= 20,
};

const cps = (s) => Array.from(s || '');
const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
const fold = (s) => String(s || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

function lev(a, b) {
  const m = a.length, n = b.length;
  if (Math.abs(m - n) > 2) return 3;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[n];
}

/** Tokenise a query into filters and words (a small subset of §8.1, enough for UI tests). */
export function fakeParse(q) {
  const chars = cps(q);
  const out = { words: [], phrases: [], filters: [], chips: [], scope: null, warnings: [] };
  const re = /(-?)(\w+):("([^"]*)"|\S+)|"([^"]*)"|(\S+)/gu;
  const text = chars.join('');
  let m;
  while ((m = re.exec(text))) {
    const start = cps(text.slice(0, m.index)).length;
    const end = start + cps(m[0]).length;
    if (m[2]) {
      const key = m[2].toLowerCase();
      const value = m[4] !== undefined ? m[4] : m[3];
      if (['said', 'heard'].includes(key)) { out.words.push(fold(value)); out.scope = 'transcript'; continue; }
      if (['name', 'filename'].includes(key)) { out.words.push(fold(value)); out.scope = 'name'; continue; }
      if (['type', 'kind', 'ext', 'lang', 'tag', 'in', 'is', 'has', 'label', 'date'].includes(key)) {
        const f = { key: key === 'kind' ? 'type' : key, value, negated: m[1] === '-' };
        out.filters.push(f);
        out.chips.push({ key: f.key, value, label: chipLabel(f.key, value, f.negated), raw: m[0], span: [start, end], natural: false, negated: f.negated });
        continue;
      }
      out.words.push(fold(m[0]));
    } else if (m[5] !== undefined) {
      out.phrases.push(fold(m[5]));
    } else if (/^(today|yesterday)$/i.test(m[6]) || /^last (week|month|year)$/i.test(m[6])) {
      const f = { key: 'date', value: m[6].toLowerCase(), negated: false };
      out.filters.push(f);
      out.chips.push({ key: 'date', value: f.value, label: m[6][0].toUpperCase() + m[6].slice(1).toLowerCase(), raw: m[0], span: [start, end], natural: true, negated: false });
    } else if (!['and', 'or'].includes(m[6].toLowerCase())) {
      out.words.push(fold(m[6]));
    }
  }
  return out;
}

function chipLabel(key, value, negated) {
  const names = { type: 'Type', ext: 'Extension', lang: 'Language', tag: 'Tag', in: 'In', is: 'Is', has: 'Has', label: 'Label', date: 'Date' };
  return `${negated ? 'Not ' : ''}${names[key] || key}: ${value}`;
}

/**
 * The fake engine. Every method is async and rejects with an Error carrying {code, message, details}.
 */
export class FakeEngine {
  constructor(opts = {}) {
    this.opts = { kind: 'mac', now: NOW, rankCap: 2000, delayMs: 0, downloadMs: 600, ...opts };
    this.kind = this.opts.kind;
    this.calls = [];
    this.listeners = new Map();
    this.channels = new Map();
    this.seq = 0;
    this.closed = false;
    this.urls = new Set();
    this.state = this._initialState();
    this.info = null;
    this.capabilities = null;
  }

  _initialState() {
    const o = this.opts;
    const mac = this.kind === 'mac';
    const rootPath = mac ? '/Users/u' : null;
    const rootName = mac ? 'u' : 'My files';
    const roots = o.empty ? [] : [{
      id: 1, kind: mac ? 'path' : 'handle', name: rootName, path: rootPath, state: 'ok', fileCount: 0,
      lastScanAt: o.now - 600, snapshotAt: null, removable: false, volumeName: mac ? 'Macintosh HD' : null, attention: null,
      settings: { exclude: [], namesOnly: [] },
    }];
    const src = o.empty ? [] : clone(o.files || FAKE_FILES);
    const files = src.map((f) => this._file(f, rootPath, rootName, o.now));
    if (roots[0]) roots[0].fileCount = files.length;
    if (roots[0] && o.added) {
      const all = files.splice(0);
      roots.splice(0, 1, ...o.added.map((rel, i) => ({ ...roots[0], id: i + 1, name: rel.split('/').pop(), path: `${rootPath}/${rel}` })));
      for (const r of roots) {
        const mine = all.filter((f) => f.path.startsWith(`${r.path}/`)).map((f) => ({ ...f, rootId: r.id, relPath: f.path.slice(r.path.length + 1) }));
        r.fileCount = mine.length;
        files.push(...mine);
      }
    }
    const tagNames = [...new Set(files.flatMap((f) => f.tags))];
    return {
      roots, files,
      tags: tagNames.map((name, i) => ({ id: i + 1, name })),
      saved: o.empty ? [] : [{ id: 1, name: 'Tax receipts', query: 'tag:receipts tag:"tax 2026"', pinned: true }],
      settings: { ...DEFAULT_SETTINGS, ...(o.settings || {}) },
      models: clone(o.models || MODELS[this.kind] || MODELS.mac),
      notices: clone(o.notices || []),
      batches: [], plans: new Map(), paused: false, dismissed: {}, openApps: clone(o.openApps || {}), offers: new Map(),
      netLog: [{ at: o.now - 3600, host: mac ? 'huggingface.co' : 'this site', purpose: 'model:whisper', allowed: true }],
    };
  }

  _file(f, rootPath, rootName, now) {
    const rel = f.rel;
    const name = rel.split('/').pop();
    const folderRel = rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : '';
    const base = this.kind === 'mac' ? rootPath : '/' + rootName;
    const date = now - f.ago * DAY;
    return {
      id: f.id, rootId: 1, name, relPath: rel, folder: folderRel ? `${base}/${folderRel}` : base, path: `${base}/${rel}`,
      kind: f.kind, group: GROUPS[f.kind] || 'other', ext: f.ext, lang: f.lang || null, size: f.size, date, mtime: date,
      ctime: date - DAY, takenAt: f.taken ? now - f.taken * DAY : null, duration: f.duration ?? null,
      width: f.width ?? null, height: f.height ?? null, pages: f.pages ?? null, smartTitle: f.title === undefined ? null : f.title,
      junkName: Boolean(f.junk), favorite: Boolean(f.fav), status: f.status || 'ok', error: f.error || null,
      pendingDeep: Boolean(f.pending), namesOnly: Boolean(f.namesOnly), gps: Boolean(f.gps), camera: f.camera || null,
      tags: [...(f.tags || [])], labels: clone(f.labels || []), suggestedTags: [...(f.suggested || [])],
      symbols: clone(f.symbols || []), categories: [...(f.cats || [])], dupOf: f.dupOf || null,
      text: { content: f.content || '', ocr: f.ocr || '', transcript: f.transcript || '' }, segs: clone(f.segs || {}),
      mime: { png: 'image/png', jpg: 'image/jpeg', heic: 'image/heic', pdf: 'application/pdf', m4a: 'audio/mp4', mp3: 'audio/mpeg', mov: 'video/quicktime', webm: 'video/webm' }[f.ext] || null,
      lastOpened: null,
    };
  }

  // ------------------------------------------------------------------ plumbing
  /** In the page, openApp sets FakeEngine.ErrorClass = contract.SiftError so `instanceof SiftError` holds. */
  _err(code, message, details) { const C = FakeEngine.ErrorClass || FakeError; return new C(code, message || code, details || {}); }

  async _enter(method, args) {
    this.calls.push({ method, args: clone(args) });
    if (this.closed) throw this._err(ERRS.CANCELLED, 'engine closed');
    const unsupported = this.kind === 'mac' ? MAC_UNSUPPORTED : WEB_UNSUPPORTED;
    if (unsupported.includes(method)) throw this._err(ERRS.UNSUPPORTED, `${method} is not available here`);
    const f = this.opts.fail && this.opts.fail[method];
    if (this.opts.delayMs) await new Promise((r) => setTimeout(r, this.opts.delayMs));
    if (f) {
      const e = typeof f === 'string' ? { code: f } : f;
      throw this._err(e.code, e.message || `${method} failed (fake)`, e.details);
    }
  }

  async _superseding(method, channel, fn) {
    const key = method + '\u0000' + channel;
    const mine = ++this.seq;
    this.channels.set(key, mine);
    // _enter logs a bookkeeping entry synchronously; remove exactly that entry (by identity: overlapping calls may
    // have logged theirs after it, so popping the last entry would drop someone else's)
    const p = this._enter(method, []);
    const entry = this.calls[this.calls.length - 1];
    const drop = () => { const i = this.calls.indexOf(entry); if (i >= 0) this.calls.splice(i, 1); };
    try { await p; } finally { drop(); }
    if (this.channels.get(key) !== mine) throw this._err(ERRS.SUPERSEDED, 'superseded');
    return fn();
  }

  emit(type, data) {
    for (const fn of [...(this.listeners.get(type) || [])]) {
      try { fn(data); } catch (err) { setTimeout(() => { throw err; }); }
    }
  }

  on(type, fn) {
    if (!EVENT_TYPES.includes(type)) throw this._err(ERRS.BAD_REQUEST, `unknown event ${type}`);
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type).add(fn);
    return () => { const s = this.listeners.get(type); if (s) s.delete(fn); };
  }

  async close() { this.closed = true; this.listeners.clear(); }

  _get(id) {
    const f = this.state.files.find((x) => x.id === Number(id));
    if (!f) throw this._err(ERRS.NOT_FOUND, 'no such file', { id });
    return f;
  }

  _library(ids) { this.emit('library', { added: 0, changed: ids.length, removed: 0, ids: ids.length <= 200 ? ids : undefined }); }

  // ------------------------------------------------------------------ info / status
  _caps() {
    const mac = this.kind === 'mac';
    const c = {
      fileInput: !mac, directoryPicker: !mac, nativeFolderDialog: mac, persistentFolderAccess: true, watchFolders: mac,
      snapshotRoots: !mac, organize: true, renameFiles: true, moveFiles: true, systemTrash: mac, siftTrash: !mac,
      revealInFileManager: mac, openWithDefaultApp: mac, openWith: mac, openWithList: mac, quickLook: mac, ocrImages: true, imageLabels: true, videoText: true,
      transcribeAudio: true, pdfPageRender: true, frameExtraction: true, threads: true, webgpu: false, offline: true,
      serviceWorker: !mac, jobsSurviveReload: true, privacyNetLog: true, exportIndex: true, autoBackupFile: !mac,
    };
    return { ...c, ...(this.opts.caps || {}) };
  }

  async engineInfo() {
    await this._enter('engineInfo', []);
    const win = this.opts.places === 'windows';
    const names = ['Desktop', 'Documents', 'Downloads', 'Pictures', win ? 'Videos' : 'Movies', 'Music'];
    return { engine: this.kind, version: '0.1.0', commit: 'fake', capabilities: this._caps(), ...(win ? { platform: 'windows' } : {}),
      ...(this.opts.places ? { places: names.map((name) => ({ id: name.toLowerCase(), name, path: `/Users/u/${name}` })) } : {}),
      limits: { maxFiles: this.kind === 'mac' ? null : 200000, rankCap: this.opts.rankCap } };
  }

  _queue() {
    const lane = (queued, running, done, failed = 0, blocked = 0) => ({ queued, running, done, failed, blocked, ratePerMin: running ? 42 : null, etaSec: queued ? queued * 2 : null });
    const n = this.state.files.length;
    const q = {
      paused: this.state.paused, pauseReason: this.state.paused ? 'user' : null, pausedUntil: null, throttled: false,
      lanes: { light: lane(0, 0, n), heavy: lane(this.opts.empty ? 0 : 3, this.state.paused ? 0 : 1, n - 4, 1, 1) },
      stages: { text: lane(0, 0, n), ocr: lane(1, 0, 5), speech: lane(1, this.state.paused ? 0 : 1, 2, 0, 1), video: lane(1, 0, 1) },
      coverage: { files: n, text: Math.max(0, n - 3), ocr: 5, speech: 2, video: 1, labels: 4 },
      failed: this.state.files.filter((f) => f.error).length, failedByReason: { E_ENCRYPTED: 1 },
      blockedByReason: this.kind === 'mac' ? { 'needs_model:whisper-base': 1 } : { 'needs_model:whisper-tiny.en': 1 },
      current: this.state.paused || this.opts.empty ? null : { lane: 'heavy', fileId: 25, name: 'lecture.webm' },
      scanning: [], keptPrivate: this.state.files.filter((f) => f.namesOnly).length,
    };
    return { ...q, ...(this.opts.queue || {}) };
  }

  async status() {
    await this._enter('status', []);
    const s = { queue: this._queue(), roots: clone(this.state.roots), models: clone(this.state.models),
      notices: clone(this.state.notices), settings: clone(this.state.settings) };
    if (this.kind === 'web') s.storage = { persisted: true, usage: 48 * 1024 * 1024, quota: 20 * 1024 * 1024 * 1024 };
    return s;
  }

  // ------------------------------------------------------------------ roots
  async pickFolders() {
    await this._enter('pickFolders', []);
    return this.kind === 'mac' ? [{ source: 'path', path: '/Users/u/Projects' }] : [{ source: 'files', files: [], name: 'Projects' }];
  }

  async droppedPaths() { await this._enter('droppedPaths', []); return [{ source: 'path', path: '/Users/u/Dropped' }]; }

  async addRoot(src) {
    await this._enter('addRoot', [src && src.source]);
    if (!src || !['path', 'handle', 'files'].includes(src.source)) throw this._err(ERRS.BAD_REQUEST, 'bad root source');
    // the Mac engine expands a leading "~/" (Welcome sends standard folders as "~/<name>")
    const path = src.source === 'path' ? String(src.path || '').replace(/^~\//, this.kind === 'mac' ? '/Users/u/' : '/') : null;
    const name = path ? path.split('/').filter(Boolean).pop() : (src.name || (src.handle && src.handle.name) || 'Folder');
    const same = this.state.roots.find((r) => r.path && path && r.path === path);
    if (same) throw this._err(ERRS.CONFLICT, 'already added', { reason: 'same_root', rootId: same.id });
    const inside = this.state.roots.find((r) => r.path && path && path.startsWith(r.path + '/'));
    if (inside) throw this._err(ERRS.CONFLICT, 'inside an added folder', { reason: 'inside_root', rootId: inside.id, name: inside.name });
    const root = { id: Math.max(0, ...this.state.roots.map((r) => r.id)) + 1, kind: src.source === 'files' ? 'snapshot' : src.source,
      name, path, state: 'scanning', fileCount: 0, lastScanAt: null, snapshotAt: src.source === 'files' ? this.opts.now : null,
      removable: false, volumeName: path ? 'Macintosh HD' : null, attention: null, settings: { exclude: [], namesOnly: [] } };
    this.state.roots.push(root);
    this.emit('roots', clone(this.state.roots));
    return clone(root);
  }

  _root(id) {
    const r = this.state.roots.find((x) => x.id === Number(id));
    if (!r) throw this._err(ERRS.NOT_FOUND, 'no such folder', { rootId: id });
    return r;
  }

  async removeRoot(rootId) {
    await this._enter('removeRoot', [rootId]);
    this._root(rootId);
    this.state.roots = this.state.roots.filter((r) => r.id !== Number(rootId));
    const gone = this.state.files.filter((f) => f.rootId === Number(rootId)).map((f) => f.id);
    this.state.files = this.state.files.filter((f) => f.rootId !== Number(rootId));
    this.emit('roots', clone(this.state.roots));
    this.emit('library', { added: 0, changed: 0, removed: gone.length });
  }

  async reconnectRoot(rootId, src) {
    await this._enter('reconnectRoot', [rootId, src && src.source]);
    const r = this._root(rootId);
    r.state = 'ok';
    this.emit('roots', clone(this.state.roots));
    return clone(r);
  }

  async rescan(rootId, opts = {}) {
    await this._enter('rescan', [rootId, opts]);
    for (const r of this.state.roots) if (rootId == null || r.id === Number(rootId)) { r.lastScanAt = this.opts.now; if (opts.acceptMissing) r.attention = null; if (r.state === 'needs_attention') r.state = 'ok'; }
    this.emit('roots', clone(this.state.roots));
  }

  async setRootSettings(rootId, s = {}) {
    await this._enter('setRootSettings', [rootId, s]);
    const r = this._root(rootId);
    // acceptLarge / a new respectGitignore answer the folder's open question (contract.js Root.attention)
    const why = r.attention && r.attention.reason;
    if ((s.acceptLarge && why === 'large_folder') || (s.respectGitignore === false && why === 'many_ignored')) Object.assign(r, { state: 'ok', attention: null });
    const { acceptLarge, ...rules } = s;
    r.settings = { ...r.settings, ...rules };
    this.emit('roots', clone(this.state.roots));
    return clone(r);
  }

  // Code folders (contract.js SkipSummary / ScanPreview): what this fake can tell from its files; nothing is ever skipped
  async rootSkipSummary(rootId, opts = {}) {
    await this._enter('rootSkipSummary', [rootId, opts]);
    const r = this._root(rootId);
    const files = this.state.files.filter((f) => f.rootId === r.id);
    const zero = { files: 0, folders: 0, uncounted: 0 };
    const tops = this._topFolders(files);
    return { rootId: r.id, scannedAt: r.lastScanAt || null, respectGitignore: (r.settings || {}).respectGitignore !== false,
      included: { files: files.length, namesOnly: 0 }, skipped: zero, byReason: [], topSkipped: [],
      topIncluded: tops.map((t) => ({ rel: t.rel, files: t.files, exclude: t.exclude })), projects: [], ...clone(((this.state.scans || {})[r.id] || {}).summary || {}) };
  }

  async scanPreview(rootId) {
    await this._enter('scanPreview', [rootId]);
    const r = this._root(rootId);
    const files = this.state.files.filter((f) => f.rootId === r.id);
    const folders = this._topFolders(files);
    return { rootId: r.id, needsConfirm: Boolean(r.attention && r.attention.reason === 'large_folder'), scannedAt: r.lastScanAt || null,
      files: files.length, looseFiles: files.length - folders.reduce((n, t) => n + t.files, 0), threshold: 50000, maxFiles: null,
      skipped: { files: 0, folders: 0, uncounted: 0 }, folders, ...clone(((this.state.scans || {})[r.id] || {}).preview || {}) };
  }

  _topFolders(files) {
    const n = new Map();
    for (const f of files) { const i = f.relPath.indexOf('/'); if (i > 0) { const k = f.relPath.slice(0, i); n.set(k, (n.get(k) || 0) + 1); } }
    return [...n].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
      .map(([rel, c]) => ({ rel, name: rel, files: c, skippedFolders: 0, exclude: `${rel}/**`, project: null, kind: null }));
  }

  async listFolders(rootId, rel = '') {
    await this._enter('listFolders', [rootId, rel]);
    this._root(rootId);
    const prefix = rel ? rel.replace(/\/$/, '') + '/' : '';
    const names = new Set();
    for (const f of this.state.files) {
      if (f.rootId !== Number(rootId) || !f.relPath.startsWith(prefix)) continue;
      const rest = f.relPath.slice(prefix.length).split('/');
      if (rest.length > 1 && !rest[0].startsWith('.')) names.add(rest[0]);
    }
    return [...names].sort((a, b) => a.localeCompare(b)).map((name) => ({ name, rel: prefix + name }));
  }

  // Folders: the app's own decisions over this list of files (site/app/engine/demo-folders.js, loaded on first use: the
  // page serves this file as /app/__sift_test__/lib.mjs, Node reads it from tests/web/)
  async _folders() {
    if (!this._fold) this._fold = import(new URL(globalThis.document ? '../engine/demo-folders.js' : '../../site/app/engine/demo-folders.js', import.meta.url).href);
    return this._fold;
  }
  _dirs() { return (this.state.dirs ||= []); }
  async browseFolder(rootId, rel = '') {
    await this._enter('browseFolder', [rootId, rel]);
    return (await this._folders()).browse(this.state.files, this._root(rootId), rel, this._dirs());
  }
  async folderFiles(rootId, rel = '', opts = {}) {
    await this._enter('folderFiles', [rootId, rel, opts]);
    return (await this._folders()).page(this.state.files, this._root(rootId), rel, opts, (f) => this._hit(f, null, 0));
  }
  async suggestDestinations(ids, opts = {}) {
    await this._enter('suggestDestinations', [ids, opts]);
    return (await this._folders()).suggest(this.state.files, this.state.roots, ids, opts);
  }
  async createFolder(rootId, rel, name) {
    await this._enter('createFolder', [rootId, rel, name]);
    const plan = await this._planNewFolder({ dest: { rootId, rel }, name });
    const { batchId } = await this.applyPlan(plan.planId, plan.planHash);
    const made = plan.items[0].dst;
    while (!this._dirs().includes(made)) await new Promise((done) => setTimeout(done, 5));
    return { batchId, rootId, rel: made, name: made.slice(made.lastIndexOf('/') + 1) };
  }
  async _planNewFolder(req) {
    const { rootId, rel = '' } = req.dest || {};
    const want = String(req.name || '').trim();
    if (!want) throw this._err(ERRS.BAD_REQUEST, 'Please give the folder a name.');
    const v = (await this._folders()).browse(this.state.files, this._root(rootId), rel, this._dirs());
    const taken = new Set(v.folders.map((f) => fold(f.name)));
    let name = want;
    for (let n = 2; taken.has(fold(name)); n++) name = `${want} (${n})`;
    const dst = rel ? `${rel}/${name}` : name;
    return this._storePlan('newFolder', [{ seq: 1, id: null, kind: 'newFolder', src: dst, dst, displaySrc: want, displayDst: dst, status: name === want ? 'ok' : 'renamed' }], 0, 0, `New folder \u201c${name}\u201d`);
  }

  async pickDestination() { await this._enter('pickDestination', []); return { path: '/Users/u/Documents/Sorted' }; }

  // ------------------------------------------------------------------ search
  _visible(f, filters) {
    const statusFilter = filters.some((x) => x.key === 'is' && ['missing', 'offline'].includes(x.value));
    if (!statusFilter && f.status === 'missing') return false;
    return true;
  }

  _filterOk(f, flt) {
    const v = fold(flt.value);
    let ok;
    switch (flt.key) {
      case 'type': ok = f.kind === v || f.ext === v || f.group === v || (v === 'photo' && f.group === 'photos') ||
        (v === 'video' && f.kind === 'video') || (v === 'document' && f.group === 'documents') || (v === 'image' && f.kind === 'image'); break;
      case 'ext': ok = f.ext === v.replace(/^\./, ''); break;
      case 'lang': ok = (f.lang || '') === v || (v === 'py' && f.lang === 'python') || (v === 'ts' && f.lang === 'typescript'); break;
      case 'tag': ok = f.tags.some((t) => fold(t) === v); break;
      case 'label': ok = f.labels.some((l) => fold(l.label) === v); break;
      case 'in': {
        if (v.startsWith('/')) {                            // the full path of a folder, as in browseFolder's query
          const r = this.state.roots.find((x) => x.id === f.rootId) || {};
          ok = fold(`${r.path || `/${r.name}`}/${f.relPath}`).startsWith(`${v}/`);
        } else ok = fold(f.relPath).includes(v.replace(/^~\//, ''));
        break;
      }
      case 'is': ok = (v === 'fav' || v === 'favorite' || v === 'starred') ? f.favorite : v === 'screenshot' ? f.categories.includes('screenshot')
        : v === 'missing' ? f.status === 'missing' : v === 'offline' ? f.status === 'offline' : v === 'unnamed' ? f.junkName
          : v === 'duplicate' ? Boolean(f.dupOf || this.state.files.some((x) => x.dupOf === f.id)) : v === 'failed' ? Boolean(f.error) : false; break;
      case 'has': ok = v === 'text' ? Boolean(f.text.content || f.text.ocr) : v === 'speech' ? Boolean(f.text.transcript) : v === 'gps' ? f.gps : false; break;
      case 'date': {
        const age = (this.opts.now - f.date) / DAY;
        ok = v === 'today' ? age < 1 : v === 'yesterday' ? age >= 1 && age < 2 : v === 'last week' ? age < 7 : v === 'last month' ? age < 31
          : v === 'last year' ? age < 366 : /^\d{4}$/.test(v) ? new Date(f.date * 1000).getUTCFullYear() === Number(v) : true;
        break;
      }
      default: ok = true;
    }
    return flt.negated ? !ok : ok;
  }

  /** [{col, kind, text, field}] in display priority (§8.4). */
  _fields(f) {
    const ocrKind = f.kind === 'video' ? 'video_text' : f.categories.includes('screenshot') ? 'screenshot_text'
      : f.kind === 'pdf' ? 'scan_page' : 'photo_text';
    const contentKind = f.kind === 'code' ? 'code' : (f.kind === 'pdf' || f.kind === 'presentation') ? 'page' : f.kind === 'audio' ? 'meta' : 'text';
    return [
      { col: 'name', kind: 'filename', text: f.name },
      { col: 'title', kind: 'title', text: f.smartTitle || '' },
      { col: 'tags', kind: 'tag', text: f.tags.join(' · ') },
      { col: 'labels', kind: 'label', text: f.labels.map((l) => l.label).join(' · ') },
      { col: 'path', kind: 'folder', text: f.folder },
      { col: 'symbols', kind: 'code', text: f.symbols.map((s) => s.name).join(' ') },
      { col: 'content', kind: contentKind, text: f.namesOnly ? '' : f.text.content },
      { col: 'ocr', kind: ocrKind, text: f.namesOnly ? '' : f.text.ocr },
      { col: 'transcript', kind: 'speech', text: f.namesOnly ? '' : f.text.transcript },
    ];
  }

  _terms(p) { return [...p.words, ...p.phrases].filter(Boolean); }

  _matchRanges(text, terms, prefix) {
    const t = fold(text);
    const ranges = [];
    for (const term of terms) {
      const variants = [term, term.replace(/_/g, ' ')];
      for (const v of variants) {
        let i = 0;
        while (v && (i = t.indexOf(v, i)) >= 0) {
          const before = i === 0 || !/[\p{L}\p{N}]/u.test(t[i - 1]);
          const after = t.slice(i + v.length, i + v.length + 1);
          const whole = prefix || !after || !/[\p{L}\p{N}]/u.test(after);
          if (before && (whole || term.length >= 4)) ranges.push([cps(t.slice(0, i)).length, cps(t.slice(0, i + v.length)).length]);
          i += v.length;
        }
      }
    }
    ranges.sort((a, b) => a[0] - b[0]);
    const merged = [];
    for (const r of ranges) { const last = merged[merged.length - 1]; if (last && r[0] <= last[1]) last[1] = Math.max(last[1], r[1]); else merged.push([...r]); }
    return merged;
  }

  _snippet(text, ranges, max = 240) {
    const c = cps(text);
    const first = ranges.length ? ranges[0][0] : 0;
    let start = Math.max(0, first - 60);
    const end = Math.min(c.length, start + max);
    if (end - start < max) start = Math.max(0, end - max);
    let html = start > 0 ? '…' : '';
    let pos = start;
    for (const [a, b] of ranges) {
      if (b <= start || a >= end) continue;
      const s = Math.max(a, start), e = Math.min(b, end);
      html += esc(c.slice(pos, s).join('')) + '<mark>' + esc(c.slice(s, e).join('')) + '</mark>';
      pos = e;
    }
    html += esc(c.slice(pos, end).join('')) + (end < c.length ? '…' : '');
    return html.replace(/\n/g, ' ');
  }

  _reasons(f, terms, prefix, scope) {
    const out = [];
    for (const fld of this._fields(f)) {
      if (!fld.text) continue;
      if (scope === 'transcript' && fld.col !== 'transcript') continue;
      if (scope === 'name' && fld.col !== 'name') continue;
      const ranges = this._matchRanges(fld.text, terms, prefix);
      if (!ranges.length) continue;
      const r = { kind: fld.kind, snippetHtml: this._snippet(fld.text, ranges), col: fld.col === 'symbols' ? 'symbols' : fld.col, charStart: ranges[0][0] };
      const seg = (f.segs[fld.col] || []).find((s) => s.charStart <= ranges[0][0] && ranges[0][0] < s.charEnd);
      if (seg) { for (const k of ['t', 'page', 'box']) if (seg[k] !== undefined) r[k] = seg[k]; }
      if (fld.col === 'content' && f.kind === 'code') r.line = cps(fld.text).slice(0, ranges[0][0]).filter((ch) => ch === '\n').length + 1;
      if (fld.col === 'symbols') {
        const s = f.symbols.find((x) => terms.some((t) => fold(x.name).includes(t)));
        if (s) { r.symbol = s.name; r.line = s.line; }
      }
      if (fld.col === 'tags') r.tag = f.tags.find((t) => terms.some((x) => fold(t).includes(x)));
      if (fld.col === 'labels') r.label = (f.labels.find((l) => terms.some((x) => fold(l.label).includes(x))) || {}).label;
      if (fld.col === 'path') r.folder = f.folder;
      out.push(r);
    }
    return out;
  }

  _hit(f, reasons, score) {
    const reason = reasons && reasons.length ? { ...reasons[0] } : null;
    if (reason) delete reason.charStart;
    return {
      id: f.id, rootId: f.rootId, name: f.name, smartTitle: f.smartTitle, junkName: f.junkName, kind: f.kind, group: f.group,
      ext: f.ext, lang: f.lang, folder: f.folder, relPath: f.relPath, size: f.size, date: f.date, mtime: f.mtime,
      duration: f.duration, width: f.width, height: f.height, favorite: f.favorite, status: f.status, error: f.error,
      pendingDeep: f.pendingDeep, hasThumb: THUMB_KINDS.includes(f.kind) && !f.namesOnly, reason,
      moreReasons: reasons ? Math.max(0, reasons.length - 1) : 0, score: Math.round(score * 1000) / 1000,
    };
  }

  _run(q, opts = {}) {
    const p = fakeParse(q || '');
    const terms = this._terms(p);
    const typing = opts.mode === 'typing';
    const files = this.state.files.filter((f) => this._visible(f, p.filters) && p.filters.every((x) => this._filterOk(f, x)));
    const rows = [];
    for (const f of files) {
      if (!terms.length) { rows.push({ f, reasons: [], score: 0 }); continue; }
      const reasons = this._reasons(f, terms, typing, p.scope);
      const covered = terms.every((t) => reasons.some((r) => fold(r.snippetHtml.replace(/<\/?mark>/g, '')).includes(t) ||
        this._fields(f).some((fl) => fold(fl.text).includes(t))));
      if (!reasons.length || !covered) continue;
      const weight = { filename: 10, title: 8, tag: 7, label: 6, code: 6, folder: 3 }[reasons[0].kind] || 4;
      rows.push({ f, reasons, score: weight + reasons.length * 0.5 + (f.favorite ? 0.5 : 0) - (this.opts.now - f.date) / (DAY * 3650) });
    }
    return { p, terms, rows };
  }

  async search(q, opts = {}) {
    const o = { mode: 'submit', sort: 'relevance', offset: 0, limit: 50, channel: 'main', ...(opts || {}) };
    this.calls.push({ method: 'search', args: [q, clone(o)] });
    return this._superseding('search', o.channel, () => {
      const t0 = Date.now();
      const { p, terms, rows } = this._run(q, o);
      let tier = 'ranked';
      if (o.mode === 'typing' && !p.filters.length && cps(q.trim()).length > 0 && cps(q.trim()).length < 3) tier = 'names';
      if (rows.length > this.opts.rankCap) tier = 'recent';
      let list = tier === 'names' ? rows.filter((r) => r.reasons.some((x) => x.kind === 'filename')) : rows;
      const byDate = (a, b) => b.f.date - a.f.date || a.f.id - b.f.id;
      const byName = (a, b) => { const [x, y] = [a.f.name, b.f.name].map((s) => s.replace(/[A-Z]/g, (c) => c.toLowerCase())); return x < y ? -1 : x > y ? 1 : a.f.id - b.f.id; };
      const chosen = { largest: (a, b) => (b.f.size || 0) - (a.f.size || 0) || b.f.id - a.f.id, name: byName }[o.sort];
      list = [...list].sort(chosen || (o.sort === 'newest' || tier === 'recent' || !terms.length ? byDate : (a, b) => b.score - a.score || byDate(a, b)));
      const page = list.slice(o.offset, o.offset + o.limit);
      let didYouMean = null;
      if (!rows.length && p.words.length) {
        const vocab = new Set(this.state.files.flatMap((f) => this._fields(f).flatMap((x) => fold(x.text).split(/[^\p{L}\p{N}]+/u))).filter((w) => w.length > 3));
        const fixed = p.words.map((w) => { let best = null; for (const v of vocab) if (lev(w, v) <= 2 && (!best || lev(w, v) < lev(w, best))) best = v; return best || w; });
        if (fixed.join(' ') !== p.words.join(' ')) didYouMean = q.replace(new RegExp(p.words.find((w, i) => w !== fixed[i]), 'i'), fixed.find((w, i) => w !== p.words[i]));
      }
      const pending = { text: 0, ocr: 0, speech: 0, video: 0 };
      for (const r of rows) if (r.f.pendingDeep) { pending[r.f.kind === 'video' ? 'video' : 'speech'] += 1; }
      return {
        q, total: list.length, tier, hits: page.map((r) => this._hit(r.f, r.reasons, r.score)), offset: o.offset, limit: o.limit,
        chips: p.chips, scope: p.scope, warnings: p.warnings, terms, corrected: null, didYouMean, pending, tookMs: Date.now() - t0,
      };
    });
  }

  async facets(q, opts = {}) {
    const o = { channel: 'main', ...(opts || {}) };
    this.calls.push({ method: 'facets', args: [q, clone(o)] });
    return this._superseding('facets', o.channel, () => {
      const { p, rows } = this._run(q);
      const count = (keyFn) => {
        const m = new Map();
        for (const r of rows) for (const k of [].concat(keyFn(r.f)).filter(Boolean)) m.set(k, (m.get(k) || 0) + 1);
        return [...m.entries()].sort((a, b) => b[1] - a[1] || String(a[0]).localeCompare(String(b[0])));
      };
      const kinds = count((f) => f.group).map(([v, n]) => ({ value: v, label: v[0].toUpperCase() + v.slice(1), count: n, raw: `type:${v === 'photos' ? 'photo' : v.replace(/s$/, '')}` }));
      const bucket = (f) => { const age = (this.opts.now - f.date) / DAY; return age < 7 ? 'last week' : age < 31 ? 'last month' : age < 366 ? 'last year' : 'older'; };
      const dates = count(bucket).filter(([v]) => v !== 'older').map(([v, n]) => ({ value: v, label: v[0].toUpperCase() + v.slice(1), count: n, raw: v }));
      const folders = count((f) => f.relPath.includes('/') ? f.relPath.split('/')[0] : null).slice(0, 8).map(([v, n]) => ({ value: v, label: v, count: n, raw: `in:${v}` }));
      const langs = count((f) => f.lang).map(([v, n]) => ({ value: v, label: { python: 'Python', typescript: 'TypeScript', go: 'Go', markdown: 'Markdown' }[v] || v, count: n, raw: `lang:${v}` }));
      const tags = count((f) => f.tags).map(([v, n]) => ({ value: v, label: v, count: n, raw: /\s/.test(v) ? `tag:"${v}"` : `tag:${v}` }));
      const cats = count((f) => f.categories).map(([v, n]) => ({ value: v, label: v[0].toUpperCase() + v.slice(1), count: n, raw: `is:${v}` }));
      const withoutChip = p.chips.map((c) => ({ raw: c.raw, count: this._run(cps(q).filter((_, i) => i < c.span[0] || i >= c.span[1]).join('')).rows.length }));
      return { total: rows.length, kinds, dates, folders, langs, tags, cats, withoutChip };
    });
  }

  async home() {
    await this._enter('home', []);
    const files = this.state.files.filter((f) => f.status !== 'missing');
    const recent = [...files].sort((a, b) => b.date - a.date || a.id - b.id).slice(0, 8).map((f) => this._hit(f, null, 0));
    const shelf = (s) => ({ ...s, count: this._run(s.query).rows.length });
    const shelves = files.length ? SHELVES.map(shelf).filter((s) => s.count > 0) : [];
    const docs = shelves.find((s) => s.id === 'documents');
    if (docs) docs.sub = [{ label: 'PDFs', query: 'type:pdf', count: this._run('type:pdf').rows.length }, { label: 'Spreadsheets', query: 'type:spreadsheet', count: this._run('type:spreadsheet').rows.length }];
    const tagCounts = new Map();
    for (const f of files) for (const t of f.tags) tagCounts.set(t, (tagCounts.get(t) || 0) + 1);
    const dups = files.filter((f) => f.dupOf);
    return {
      recent, examples: this.state.settings['home.examplesDismissed'] || !files.length ? [] : EXAMPLES.slice(0, 4), shelves,
      tags: [...tagCounts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([name, count]) => ({ name, count, query: `tag:"${name}"` })),
      saved: this.state.saved.map(({ id, name, query }) => ({ id, name, query })),
      duplicates: { files: dups.length ? dups.length + 1 : 0, bytes: dups.reduce((s, f) => s + f.size, 0), query: 'is:duplicate' },
      unnamed: { files: files.filter((f) => f.junkName).length, query: 'is:unnamed' },
    };
  }

  async matches(id, q, opts = {}) {
    await this._enter('matches', [id, q, opts]);
    const f = this._get(id);
    const p = fakeParse(q || '');
    const out = [];
    for (const fld of this._fields(f)) {
      if (!['content', 'ocr', 'transcript'].includes(fld.col) || !fld.text) continue;
      for (const r of this._matchRanges(fld.text, this._terms(p), false)) {
        const m = { kind: fld.kind, snippetHtml: this._snippet(fld.text, [r], 120), col: fld.col, charStart: r[0] };
        const seg = (f.segs[fld.col] || []).find((s) => s.charStart <= r[0] && r[0] < s.charEnd);
        if (seg) for (const k of ['t', 'page', 'box']) if (seg[k] !== undefined) m[k] = seg[k];
        if (f.kind === 'code') m.line = cps(fld.text).slice(0, r[0]).filter((ch) => ch === '\n').length + 1;
        out.push(m);
      }
    }
    return out.slice(0, (opts && opts.limit) || 5);
  }

  async getFile(id) {
    await this._enter('getFile', [id]);
    const f = this._get(id);
    const stages = { hash: 'done', meta: 'done', text: f.namesOnly ? 'skipped' : f.error ? 'failed' : 'done' };
    if (f.kind === 'image' || f.categories.includes('scan')) stages.ocr = 'done';
    if (f.kind === 'image') stages.labels = 'done';
    if (f.kind === 'audio' || f.kind === 'video') stages.speech = f.pendingDeep ? 'queued' : f.text.transcript ? 'done' : 'blocked';
    if (f.kind === 'video') stages.video = f.pendingDeep ? 'queued' : 'done';
    const dups = this.state.files.filter((x) => x.id !== f.id && (x.dupOf === f.id || f.dupOf === x.id || (f.dupOf && x.dupOf === f.dupOf)));
    return {
      ...this._hit(f, null, 0), path: f.path, mime: f.mime, ctime: f.ctime, takenAt: f.takenAt, pages: f.pages, gps: f.gps,
      camera: f.camera, tags: [...f.tags], labels: clone(f.labels), suggestedTags: f.suggestedTags.filter((t) => !f.tags.includes(t)),
      symbols: clone(f.symbols), categories: [...f.categories], stages,
      duplicates: dups.map((x) => ({ id: x.id, path: x.path })), available: f.status === 'ok',
      unavailableReason: f.status === 'missing' ? 'This file was moved or deleted.' : f.status === 'offline' ? 'The disk with this file is not connected.' : null,
      textStats: { content: cps(f.text.content).length, ocr: cps(f.text.ocr).length, transcript: cps(f.text.transcript).length },
    };
  }

  async getText(id, opts = {}) {
    const o = { col: 'content', offset: 0, limit: 200000, ...(opts || {}) };
    await this._enter('getText', [id, o]);
    const f = this._get(id);
    if (!['content', 'ocr', 'transcript'].includes(o.col)) throw this._err(ERRS.BAD_REQUEST, 'bad column', { col: o.col });
    const all = cps(f.namesOnly ? '' : f.text[o.col]);
    const text = all.slice(o.offset, o.offset + o.limit);
    const end = o.offset + text.length;
    const marks = o.q ? this._matchRanges(all.join(''), this._terms(fakeParse(o.q)), false)
      .filter(([a, b]) => b > o.offset && a < end).map(([a, b]) => [Math.max(a, o.offset) - o.offset, Math.min(b, end) - o.offset]) : [];
    const segments = (f.segs[o.col] || []).filter((s) => s.charEnd > o.offset && s.charStart < end)
      .map((s) => ({ ...s, charStart: Math.max(0, s.charStart - o.offset), charEnd: Math.min(end, s.charEnd) - o.offset }));
    return { text: text.join(''), marks, segments, offset: o.offset, truncated: end < all.length, total: all.length };
  }

  // ------------------------------------------------------------------ page methods (URLs)
  _svg(label, w, h, hue) {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}"><rect width="100%" height="100%" fill="hsl(${hue},45%,82%)"/><text x="50%" y="50%" font-family="sans-serif" font-size="${Math.round(h / 10)}" text-anchor="middle" fill="hsl(${hue},40%,25%)">${esc(label)}</text></svg>`;
    const url = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
    this.urls.add(url);
    return url;
  }

  async mediaUrl(id) { const f = this._get(id); return f.status === 'ok' && ['image'].includes(f.kind) ? this._svg(f.name, 800, 600, f.id * 37 % 360) : null; }
  async mediaBytes() { return null; }
  async thumbnailUrl(id, opts = {}) {
    const f = this._get(id);
    if (!THUMB_KINDS.includes(f.kind) || f.namesOnly) return null;
    const s = [96, 256, 1024].includes(opts && opts.size) ? opts.size : 256;
    return this._svg(f.ext.toUpperCase(), s, Math.round(s * 0.75), f.id * 37 % 360);
  }
  async frameUrl(id, t) { const f = this._get(id); return f.kind === 'video' ? this._svg(`${f.name} @ ${Number(t || 0).toFixed(1)}s`, 640, 360, 210) : null; }
  async pageUrl(id, page, opts = {}) {
    const f = this._get(id);
    if (!f.pages) return null;
    const w = [600, 1200, 2400].includes(opts && opts.width) ? opts.width : 1200;
    return this._svg(`Page ${Math.max(1, page | 0)} of ${f.pages}`, w, Math.round(w * 1.414), 40);
  }
  async releaseUrl(url) { this.urls.delete(url); }

  // ------------------------------------------------------------------ actions
  async open(id) {
    await this._enter('open', [id]);
    const f = this._get(id);
    if (f.status === 'offline') throw this._err('E_OFFLINE', 'The disk with this file is not connected.', { id: f.id });
    if (f.status !== 'ok') throw this._err(ERRS.NOT_FOUND, 'This file was moved or deleted.', { id: f.id });
    if (this.kind === 'mac') {
      // Mac: risky types are revealed instead (§9.7); the UI calls markOpened itself
      const risky = ['html', 'svg', 'command', 'app', 'sh'].includes(f.ext);
      const rule = this.state.openApps[f.ext];
      return { opened: !risky, revealed: risky, ...(rule && rule.missing ? { appGone: rule.app } : {}) };
    }
    // browser "Open copy" (§3.13), done inside engine.open like WebEngine.open: a typed blob in a new tab for images
    // (not SVG/HEIC/TIFF), audio, video, PDF and plain text; everything else downloads and is never navigated to.
    // Also marks the file opened (WebEngine.open does).
    const tab = ['jpg', 'jpeg', 'png', 'gif', 'webp', 'avif', 'bmp', 'pdf', 'txt', 'mp3', 'm4a', 'wav', 'ogg', 'flac', 'mp4', 'm4v', 'mov', 'webm'].includes(f.ext);
    const url = URL.createObjectURL(new Blob([f.text.content || f.name], { type: tab ? (f.mime || 'text/plain') : 'application/octet-stream' }));
    setTimeout(() => URL.revokeObjectURL(url), 60000);
    if (tab) globalThis.open(url, '_blank', 'noopener');
    else {
      const a = globalThis.document.createElement('a');
      a.href = url; a.download = f.name; a.rel = 'noopener'; a.hidden = true;
      globalThis.document.body.appendChild(a); a.click(); a.remove();
    }
    f.lastOpened = this.opts.now;
    return { opened: tab, revealed: false, downloaded: !tab };
  }
  async reveal(id) { await this._enter('reveal', [id]); if (id && typeof id === 'object') this._root(id.rootId); else this._get(id); }
  async quickLook(id) { await this._enter('quickLook', [id]); this._get(id); }
  /** Open with (docs/SPEC.md §9.7): apps per kind of file; the ids are good for the files of the call only, as on the Mac. */
  async openWithApps(ids) {
    await this._enter('openWithApps', [ids]);
    const fs = ids.map((id) => this._get(id));
    const of = (f) => OPEN_APPS[f.kind] || OPEN_APPS.text;
    const names = of(fs[0]).filter((a) => fs.every((f) => of(f).includes(a)));
    const ext = fs.every((f) => f.ext === fs[0].ext) && fs[0].kind !== 'code' ? fs[0].ext : null;
    const rule = ext ? this.state.openApps[ext] : null;
    const first = rule && !rule.missing ? rule.app : fs.every((f) => of(f)[0] === of(fs[0])[0]) ? names[0] : null;
    const list = [...new Set([...(first ? [first] : []), ...[...names].sort()])];
    const apps = list.map((name) => { const id = `app-${this.state.offers.size + 1}`; this.state.offers.set(id, { name, ids: [...ids] }); return { id, name, default: name === first }; });
    return { apps, other: this.opts.noDialogs !== true, ext, always: rule ? rule.app : null };
  }
  async appIcons(appIds) {
    await this._enter('appIcons', [appIds]);
    return Object.fromEntries(appIds.filter((i) => this.state.offers.has(i)).map((i) => [i, appIcon(this.state.offers.get(i).name)]));
  }
  async openWith(ids, app, opts = {}) {
    await this._enter('openWith', [ids, app, opts]);
    if (this.opts.cancelDialog && app === 'other') return { opened: 0, skipped: 0, cancelled: true, app: null, remembered: false };
    const offer = app === 'other' ? { name: 'IINA', ids } : this.state.offers.get(app);
    if (!offer || !ids.every((i) => offer.ids.includes(i))) throw this._err(ERRS.NOT_FOUND, 'This list of apps is out of date. Open the menu again.');
    const f = this._get(ids[0]);
    if (opts.always) this.state.openApps[f.ext] = { app: offer.name };
    return { opened: ids.length, skipped: 0, cancelled: false, app: offer.name, remembered: Boolean(opts.always) };
  }
  async openWithRules() {
    await this._enter('openWithRules', []);
    return Object.entries(this.state.openApps).sort().map(([ext, r]) => ({ ext, app: r.app, missing: Boolean(r.missing), icon: r.missing ? null : appIcon(r.app) }));
  }
  async forgetOpenWith(ext) { await this._enter('forgetOpenWith', [ext]); delete this.state.openApps[ext]; }
  async markOpened(id) { await this._enter('markOpened', [id]); this._get(id).lastOpened = this.opts.now; }
  async prioritize(ids, opts = {}) { await this._enter('prioritize', [ids, opts]); this.emit('queue', this._queue()); }
  async retry(ids) {
    await this._enter('retry', [ids]);
    const failed = this.state.files.filter((f) => f.error && (!ids || ids.includes(f.id)));
    return { requeued: failed.length };
  }
  async pause(opts = {}) {
    await this._enter('pause', [opts]);
    this.state.paused = true;
    const q = this._queue();
    q.pausedUntil = (opts && opts.until) || null;
    this.emit('queue', q);
    return q;
  }
  async resume() { await this._enter('resume', []); this.state.paused = false; const q = this._queue(); this.emit('queue', q); return q; }

  // ------------------------------------------------------------------ tags, favorites, saved searches
  _validTag(name) {
    const n = String(name || '').trim();
    if (!n || cps(n).length > 40 || /["\t\n\r]/.test(n) || n.startsWith('#')) throw this._err(ERRS.BAD_REQUEST, 'Tag names are 1–40 characters, without quotes', { name });
    return n;
  }
  async listTags() {
    await this._enter('listTags', []);
    return this.state.tags.map((t) => ({ id: t.id, name: t.name, count: this.state.files.filter((f) => f.tags.some((x) => fold(x) === fold(t.name))).length }))
      .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
  }
  async tagFiles(ids, names) {
    await this._enter('tagFiles', [ids, names]);
    const clean = names.map((n) => this._validTag(n));
    for (const n of clean) if (!this.state.tags.some((t) => fold(t.name) === fold(n))) this.state.tags.push({ id: Math.max(0, ...this.state.tags.map((t) => t.id)) + 1, name: n });
    for (const id of ids) { const f = this._get(id); for (const n of clean) if (!f.tags.some((t) => fold(t) === fold(n))) f.tags.push(n); }
    this._library(ids);
  }
  async untagFiles(ids, names) {
    await this._enter('untagFiles', [ids, names]);
    for (const id of ids) { const f = this._get(id); f.tags = f.tags.filter((t) => !names.some((n) => fold(n) === fold(t))); }
    this.state.tags = this.state.tags.filter((t) => this.state.files.some((f) => f.tags.some((x) => fold(x) === fold(t.name))));
    this._library(ids);
  }
  async renameTag(oldName, newName) {
    await this._enter('renameTag', [oldName, newName]);
    const n = this._validTag(newName);
    const ids = [];
    for (const f of this.state.files) if (f.tags.some((t) => fold(t) === fold(oldName))) {
      f.tags = [...new Set(f.tags.map((t) => (fold(t) === fold(oldName) ? n : t)))];
      ids.push(f.id);
    }
    this.state.tags = this.state.tags.filter((t) => fold(t.name) !== fold(oldName));
    if (!this.state.tags.some((t) => fold(t.name) === fold(n))) this.state.tags.push({ id: Math.max(0, ...this.state.tags.map((t) => t.id)) + 1, name: n });
    this._library(ids);
  }
  async deleteTag(name) {
    await this._enter('deleteTag', [name]);
    const ids = [];
    for (const f of this.state.files) if (f.tags.some((t) => fold(t) === fold(name))) { f.tags = f.tags.filter((t) => fold(t) !== fold(name)); ids.push(f.id); }
    this.state.tags = this.state.tags.filter((t) => fold(t.name) !== fold(name));
    this._library(ids);
  }
  async setFavorite(ids, on) { await this._enter('setFavorite', [ids, on]); for (const id of ids) this._get(id).favorite = Boolean(on); this._library(ids); }
  async dismissLabel(id, label) {
    await this._enter('dismissLabel', [id, label]);
    const f = this._get(id);
    f.suggestedTags = f.suggestedTags.filter((t) => t !== label);
    (this.state.dismissed[id] ||= []).push(label);
  }
  async listSaved() { await this._enter('listSaved', []); return clone(this.state.saved); }
  async saveSearch(name, query) {
    await this._enter('saveSearch', [name, query]);
    if (this.state.saved.some((s) => fold(s.name) === fold(name))) throw this._err(ERRS.CONFLICT, 'A saved search with this name exists', { name });
    const id = Math.max(0, ...this.state.saved.map((s) => s.id)) + 1;
    this.state.saved.push({ id, name, query, pinned: false });
    return { id };
  }
  async renameSaved(id, name) {
    await this._enter('renameSaved', [id, name]);
    const s = this.state.saved.find((x) => x.id === Number(id));
    if (!s) throw this._err(ERRS.NOT_FOUND, 'no such saved search', { id });
    s.name = name;
  }
  async deleteSaved(id) { await this._enter('deleteSaved', [id]); this.state.saved = this.state.saved.filter((x) => x.id !== Number(id)); }

  // ------------------------------------------------------------------ organize
  _suggest(id) {
    const f = this._get(id);
    if (!f.junkName || !f.smartTitle) return { id: f.id, current: f.name, suggested: null, reason: 'The name already describes the file' };
    const d = new Date(f.date * 1000).toISOString().slice(0, 10);
    const stem = f.smartTitle.replace(/[/:\\]/g, '-').replace(/\s+/g, ' ').trim().slice(0, 60);
    return { id: f.id, current: f.name, suggested: `${d} ${stem}.${f.ext}`, reason: f.kind === 'image' ? 'From the text in the image' : 'From the file contents' };
  }

  async suggestNames(ids) {
    await this._enter('suggestNames', [ids]);
    return ids.map((id) => this._suggest(id));
  }

  /**
   * §11.6 request shapes: rename {items:[{id,newName}]} (an empty newName skips the file; a name taken in the folder
   * gets " (2)", status 'renamed') or legacy {ids, names?}; move {ids, dest:{path}|{rootId, rel}|string, template?};
   * trash {ids}; dedupe {keepId}|{strategy:'oldest'|'newest'|'notDownloads'}|{}; undo {batchId}.
   */
  async planOrganize(req = {}) {
    await this._enter('planOrganize', [req]);
    const op = req.op || 'rename';
    if (!['rename', 'move', 'trash', 'dedupe', 'undo', 'newFolder', 'sort'].includes(op)) throw this._err(ERRS.BAD_REQUEST, 'bad op', { op });
    if (op === 'undo') return this._planUndo(req);
    if (op === 'newFolder') return this._planNewFolder(req);
    const sorted = op === 'sort' ? (await this._folders()).sortMoves(this.state.files, this.state.roots, req, this.state.settings['organize.rules'], this.opts.now) : [];
    let ids;
    let names = req.names || {};
    const fromItems = op === 'rename' && Array.isArray(req.items);
    if (fromItems) {
      ids = req.items.map((i) => Number(i.id));
      names = Object.fromEntries(req.items.map((i) => [Number(i.id), String(i.newName ?? '')]));
    } else if (op === 'dedupe') {
      ids = this._dedupeTrash(req);
    } else ids = op === 'sort' ? sorted.map((m) => m.id) : (req.ids || []).map(Number);
    const items = [];
    let seq = 0, bytes = 0, skipped = 0;
    const skip = (it, reason) => { items.push({ ...it, dst: null, displayDst: null, status: 'skip', reason }); skipped += 1; };
    for (const id of ids) {
      const f = this._get(id);
      seq += 1;
      const auto = sorted.find((m) => m.id === id);
      const base = { seq, id, kind: op === 'dedupe' ? 'trash' : auto ? 'move' : op, src: f.path, displaySrc: f.relPath, ...(auto ? { rule: auto.rule } : {}) };
      if (f.status !== 'ok') { skip(base, 'missing'); continue; }
      let dst = null, status = 'ok';
      if (op === 'rename') {
        let name = fromItems ? names[id].trim() : ((names[id]) || this._suggest(id).suggested || f.name);
        if (!name) { skip(base, 'empty name'); continue; }
        if (name === f.name) { skip(base, 'same name'); continue; }
        if (this.state.files.some((x) => x !== f && x.folder === f.folder && fold(x.name) === fold(name))) {
          const dot = name.lastIndexOf('.');
          name = dot > 0 ? `${name.slice(0, dot)} (2)${name.slice(dot)}` : `${name} (2)`;
          status = 'renamed';
        }
        dst = f.folder + '/' + name;
      } else if (op === 'move' || auto) {
        const d = auto || req.dest;
        const template = auto ? auto.template : req.template;
        // the added folder's own path: what is left of the file's path without its place in it
        const top = f.path.endsWith(`/${f.relPath}`) ? f.path.slice(0, -f.relPath.length - 1) : f.folder.split('/').slice(0, 2).join('/');
        let dir;
        if (d && typeof d === 'object' && d.path) dir = d.path;
        else if (d && typeof d === 'object') dir = top + (d.rel ? '/' + d.rel : '');
        else {
          const dest = d || (this.kind === 'mac' ? '/Users/u/Documents/Sorted' : 'Sorted');
          dir = dest.startsWith('/') ? dest : f.folder.split('/').slice(0, 2).join('/') + '/' + dest;
        }
        if (template) {
          const dt = new Date(f.date * 1000);
          dir += '/' + String(template).replace('{yyyy}', String(dt.getUTCFullYear())).replace('{mm}', String(dt.getUTCMonth() + 1).padStart(2, '0'));
        }
        dst = dir + '/' + f.name;
      }
      bytes += f.size;
      const it = { ...base, dst, displayDst: dst ? dst.split('/').slice(-2).join('/') : null, status };
      if (op === 'dedupe') it.note = 'tags and ☆ move to the kept file';
      items.push(it);
    }
    return this._storePlan(op, items, bytes, skipped);
  }

  _storePlan(op, items, bytes, skipped, title) {
    const n = items.length - skipped;
    const planId = 'P' + String(++this.seq).padStart(25, '0');
    const plan = { planId, planHash: 'fakehash' + this.seq, op, title: title || `${op[0].toUpperCase()}${op.slice(1)} ${n} file${n === 1 ? '' : 's'}`,
      items, totals: { count: n, bytes, skipped },
      warnings: items.some((i) => i.reason === 'missing') ? [{ code: 'missing', message: 'Some files are missing and will be skipped', count: items.filter((i) => i.reason === 'missing').length }] : [],
      expiresAt: this.opts.now + 900 };
    this.state.plans.set(planId, plan);
    return clone(plan);
  }

  /** Ids a dedupe request would trash: {keepId} → the other copies of that file; {strategy} → all but one per group. */
  _dedupeTrash(req) {
    const groups = new Map();
    for (const f of this.state.files) {
      const key = f.dupOf || (this.state.files.some((x) => x.dupOf === f.id) ? f.id : null);
      if (key == null) continue;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(f);
    }
    const out = [];
    for (const members of groups.values()) {
      let keep;
      if (req.keepId != null) {
        keep = members.find((f) => f.id === Number(req.keepId));
        if (!keep) continue;
      } else if (req.strategy === 'newest') keep = [...members].sort((a, b) => b.date - a.date || a.id - b.id)[0];
      else if (req.strategy === 'notDownloads') keep = members.find((f) => !/^Downloads\//.test(f.relPath)) || members[0];
      else keep = [...members].sort((a, b) => a.date - b.date || a.id - b.id)[0];
      for (const f of members) if (f !== keep) out.push(f.id);
    }
    if (req.keepId != null && !out.length) throw this._err(ERRS.NOT_FOUND, 'no duplicates of that file', { keepId: req.keepId });
    return out;
  }

  /** Undo plan of a batch: one item per done op; the last one (when more than one) changed since and is skipped. */
  _planUndo(req) {
    const b = this.state.batches.find((x) => x.id === req.batchId);
    if (!b) throw this._err(ERRS.NOT_FOUND, 'no such batch', { batchId: req.batchId });
    const n = b.counts.done || 1;
    if (b.dir) return this._storePlan('undo', [{ seq: 1, id: null, kind: 'removeFolder', src: b.dir, dst: null, displaySrc: b.dir, displayDst: null, status: 'ok' }], 0, 0, `Undo: ${b.title}`);
    if (b.moved) {
      return this._storePlan('undo', b.moved.map((m, i) => ({ seq: i + 1, id: m.id, kind: 'move', src: m.to, dst: m.from, displaySrc: m.to.split('/').pop(), displayDst: m.fromRel, status: 'ok' })), 0, 0, `Undo: ${b.title}`);
    }
    const items = Array.from({ length: n }, (_, i) => ({ seq: i + 1, id: 100 + i, kind: 'move', src: `/x/new-${i}`, dst: `/x/old-${i}`,
      displaySrc: `new-${i}`, displayDst: `old-${i}`, status: 'ok' }));
    if (n > 1) Object.assign(items[n - 1], { status: 'skip', reason: 'changed since', note: 'changed since, will not be undone', dst: null, displayDst: null });
    return this._storePlan('undo', items, 0, n > 1 ? 1 : 0, `Undo: ${b.title}`);
  }

  async applyPlan(planId, planHash) {
    await this._enter('applyPlan', [planId, planHash]);
    const plan = this.state.plans.get(planId);
    if (!plan || plan.planHash !== planHash) throw this._err(ERRS.PLAN_STALE, 'The preview is out of date', { planId });
    this.state.plans.delete(planId);
    const batchId = 'B' + String(++this.seq).padStart(25, '0');
    const ok = plan.items.filter((i) => i.status !== 'skip');
    const batch = { id: batchId, op: plan.op, state: 'applying', title: plan.title, createdAt: this.opts.now, appliedAt: this.opts.now,
      counts: { total: ok.length, done: 0, skipped: plan.totals.skipped, failed: 0 }, undoOf: null, undoneBy: null, canUndo: false };
    this.state.batches.unshift(batch);
    let done = 0;
    const step = () => {
      if (done < ok.length) {
        const it = ok[done++];
        const f = this.state.files.find((x) => x.id === it.id);
        if (f && it.dst) this._place(f, it.dst, plan.op === 'move' || plan.op === 'sort' ? batch : null);
        if (it.kind === 'newFolder') { this._dirs().push(it.dst); batch.dir = it.dst; }
        if (it.kind === 'removeFolder') this.state.dirs = this._dirs().filter((d) => d !== it.src);
        if (f && it.kind === 'trash') this.state.files = this.state.files.filter((x) => x !== f);
        batch.counts.done = done;
        this.emit('batch', { batchId, state: 'applying', done, total: ok.length, failed: 0 });
        setTimeout(step, 20);
      } else {
        batch.state = 'done';
        batch.canUndo = true;
        this.emit('batch', { batchId, state: 'done', done, total: ok.length, failed: 0 });
        if (ok.some((i) => i.kind === 'newFolder' || i.kind === 'removeFolder')) this.emit('library', { added: 0, changed: 0, removed: 0, folders: true });
        else this._library(ok.map((i) => i.id).filter(Boolean));
      }
    };
    setTimeout(step, 20);
    return { batchId };
  }

  /** Put a file at a full path; one inside the added folder keeps its place there (folder, relPath) right. */
  _place(f, dst, batch) {
    const top = f.path.endsWith(`/${f.relPath}`) ? f.path.slice(0, -f.relPath.length) : null;
    if (batch) (batch.moved ||= []).push({ id: f.id, from: f.path, fromRel: f.relPath, to: dst });
    f.path = dst;
    f.name = dst.split('/').pop();
    if (!top || !dst.startsWith(top)) return;
    f.relPath = dst.slice(top.length);
    f.folder = dst.slice(0, dst.lastIndexOf('/'));
  }

  async listBatches(opts = {}) { await this._enter('listBatches', [opts]); return clone(this.state.batches.slice(0, (opts && opts.limit) || 50)); }

  async recoverBatch(batchId, action) {
    await this._enter('recoverBatch', [batchId, action]);
    const b = this.state.batches.find((x) => x.id === batchId);
    if (!b) throw this._err(ERRS.NOT_FOUND, 'no such batch', { batchId });
    if (!['undo', 'finish', 'leave'].includes(action)) throw this._err(ERRS.BAD_REQUEST, 'bad action', { action });
    this.state.notices = this.state.notices.filter((n) => !(n.data && n.data.batchId === batchId));
    if (action === 'leave') { b.state = 'abandoned'; return null; }
    const planId = 'P' + String(++this.seq).padStart(25, '0');
    const plan = { planId, planHash: 'fakehash' + this.seq, op: action === 'undo' ? 'undo' : b.op, title: action === 'undo' ? `Undo: ${b.title}` : `Finish: ${b.title}`,
      items: [], totals: { count: 0, bytes: 0, skipped: 0 }, warnings: [], expiresAt: this.opts.now + 900 };
    this.state.plans.set(planId, plan);
    return clone(plan);
  }

  async emptySiftTrash(rootId) { await this._enter('emptySiftTrash', [rootId]); return { removed: 2, bytes: 3145728 }; }

  // ------------------------------------------------------------------ models
  async listModels() { await this._enter('listModels', []); return clone(this.state.models); }
  async downloadModels(ids) {
    await this._enter('downloadModels', [ids]);
    const want = ids.includes('bundle') ? this.state.models.filter((m) => m.bundle) : this.state.models.filter((m) => ids.includes(m.id));
    if (!want.length) throw this._err(ERRS.NOT_FOUND, 'no such model', { ids });
    for (const m of want) {
      if (m.state === 'ready') continue;
      m.state = 'downloading';
      m.received = 0;
      m._timer = true;
      const steps = 4;
      for (let i = 1; i <= steps + 2; i++) {
        setTimeout(() => {
          if (!m._timer) return;
          if (i <= steps) { m.received = Math.round((m.downloadBytes * i) / steps); m.state = 'downloading'; }
          else if (i === steps + 1) { m.state = 'verifying'; }
          else { m.state = 'ready'; delete m.received; m.downloadBytes = 0; delete m._timer; }
          const { _timer, ...pub } = m;
          // like both engines, downloadBytes in a progress event is what is still missing (it shrinks)
          if (pub.state === 'downloading') pub.downloadBytes = Math.max(0, m.downloadBytes - (m.received || 0));
          this.emit('models', clone(pub));
        }, (this.opts.downloadMs / (steps + 2)) * i);
      }
    }
  }
  async cancelDownload(id) {
    await this._enter('cancelDownload', [id]);
    const m = this.state.models.find((x) => x.id === id);
    if (!m) throw this._err(ERRS.NOT_FOUND, 'no such model', { id });
    delete m._timer;
    m.state = 'absent';
    delete m.received;
    this.emit('models', clone(m));
  }
  async removeModel(id) {
    await this._enter('removeModel', [id]);
    const m = this.state.models.find((x) => x.id === id);
    if (!m) throw this._err(ERRS.NOT_FOUND, 'no such model', { id });
    m.state = 'absent';
    m.downloadBytes = m.bytes;
    this.emit('models', clone(m));
  }

  // ------------------------------------------------------------------ settings, privacy, data
  async getSettings() { await this._enter('getSettings', []); return clone(this.state.settings); }
  async setSettings(patch) {
    await this._enter('setSettings', [patch]);
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw this._err(ERRS.BAD_REQUEST, 'settings patch must be an object');
    for (const [k, v] of Object.entries(patch)) {
      if (!(k in DEFAULT_SETTINGS)) throw this._err(ERRS.BAD_REQUEST, `unknown setting ${k}`, { key: k });
      const chk = SETTING_CHECKS[k];
      const typeOk = chk ? chk(v) : (DEFAULT_SETTINGS[k] === null || typeof v === typeof DEFAULT_SETTINGS[k] || v === null);
      if (!typeOk) throw this._err(ERRS.BAD_REQUEST, `bad value for ${k}`, { key: k });
    }
    Object.assign(this.state.settings, patch);
    this.emit('settings', clone(this.state.settings));
    return clone(this.state.settings);
  }

  async privacyReport() {
    await this._enter('privacyReport', []);
    const mac = this.kind === 'mac';
    return {
      locations: mac
        ? [{ label: 'Index and settings', path: '~/Library/Application Support/Sift', bytes: 52428800 },
          { label: 'Thumbnails and cache', path: '~/Library/Caches/Sift', bytes: 104857600 },
          { label: 'Logs', path: '~/Library/Logs/Sift', bytes: 204800 }]
        : [{ label: 'Index (this browser)', path: 'Origin private file system', bytes: 41943040 },
          { label: 'Offline app and helpers', path: 'Cache storage', bytes: 9437184 }],
      network: { allowedHosts: mac ? ['huggingface.co', '*.hf.co'] : ['this site'], log: clone(this.state.netLog) },
      guard: mac ? { engine: 'mac', sandbox: { light: 'on', heavy: 'on', render: 'on' }, socketGuard: true, blocked: 0, ffmpegWhitelist: true }
        : { engine: 'web', csp: true, sw: true, crossOriginIsolated: true, violations: 0, sharedOrigin: true },
    };
  }

  async exportUserData(opts = {}) {
    await this._enter('exportUserData', [opts]);
    if (opts && opts.save && this.kind === 'mac') return { path: '~/Downloads/Sift backup 2026-12-19.json' };
    return {
      format: 'sift-userdata', version: 1, exportedAt: this.opts.now,
      tags: this.state.tags.map((t) => t.name), saved: this.state.saved.map(({ name, query }) => ({ name, query })),
      files: this.state.files.filter((f) => f.tags.length || f.favorite).map((f) => ({ relPath: f.relPath, root: 'u', size: f.size, tags: f.tags, favorite: f.favorite })),
      dismissed: clone(this.state.dismissed), settings: clone(this.state.settings),
    };
  }
  async importUserData(doc) {
    await this._enter('importUserData', [doc && doc.format]);
    if (!doc || doc.format !== 'sift-userdata') throw this._err(ERRS.BAD_REQUEST, 'This is not a Sift backup file');
    const files = doc.files || [];
    let matched = 0;
    for (const e of files) {
      const f = this.state.files.find((x) => x.relPath === e.relPath);
      if (f) { matched += 1; f.tags = [...new Set([...f.tags, ...(e.tags || [])])]; f.favorite = f.favorite || Boolean(e.favorite); }
    }
    return { matched, pending: files.length - matched };
  }
  async exportIndex() {
    await this._enter('exportIndex', []);
    return this.kind === 'mac' ? { path: '~/Downloads/Sift index 2026-12-19.sqlite3' } : { blobUrl: this._svg('index', 10, 10, 0), name: 'sift-index-2026-12-19.sqlite3' };
  }
  async wipeAll(confirm) {
    await this._enter('wipeAll', [confirm]);
    if (confirm !== 'DELETE') throw this._err(ERRS.BAD_REQUEST, 'Type DELETE to confirm');
    this.state = { ...this._initialState(), roots: [], files: [], tags: [], saved: [] };
    this.emit('bye', { reason: 'wipe' });
  }
  async dismissNotice(id) {
    await this._enter('dismissNotice', [id]);
    this.state.notices = this.state.notices.filter((n) => n.id !== id);
  }
}

/** Canned notices for state tests (§3.9): pass as `fake.notices`. */
export const FAKE_NOTICES = {
  organizeInterrupted: { id: 'organize_interrupted:B1', level: 'warn', code: 'organize_interrupted', at: NOW - 60,
    message: 'Sift stopped in the middle of “Rename 14 files”. 6 of 14 were done.', data: { batchId: 'B1', done: 6, total: 14 },
    actions: [{ label: 'Undo the 6', method: 'recoverBatch', args: ['B1', 'undo'] }, { label: 'Finish the rest', method: 'recoverBatch', args: ['B1', 'finish'] },
      { label: 'Leave as is', method: 'recoverBatch', args: ['B1', 'leave'] }] },
  indexNewer: { id: 'index_newer', level: 'error', code: 'E_READONLY_INDEX', message: 'This index was made by a newer version of Sift.', at: NOW - 10 },
  needsPermission: { id: 'tcc:1', level: 'warn', code: 'E_TCC_DENIED', message: 'Sift needs permission to read Documents.', at: NOW - 5,
    action: { label: 'Open Privacy settings', method: 'reconnectRoot', args: [1] } },
};

// ======================================================================== Node-side helpers
// (dynamic imports only: this module must stay importable in the page)

/** Repo root (Node only). */
async function repoRoot() {
  const { fileURLToPath } = await import('node:url');
  const path = await import('node:path');
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
}

/**
 * Start the Pages-like static server (tools/dev-server.mjs) on a free port.
 * @param {{root?:'site'|'dist'|string, prefix?:string}} [opts] root defaults to site/ (sources; vendored files are
 *   fetched with tools/vendor.mjs first if missing). Returns {url, appUrl, origin, log, close, ...}.
 */
export async function startServer(opts = {}) {
  const path = await import('node:path');
  const fs = await import('node:fs');
  const ROOT = await repoRoot();
  const root = !opts.root || opts.root === 'site' ? path.join(ROOT, 'site') : opts.root === 'dist' ? path.join(ROOT, 'dist') : path.resolve(opts.root);
  if (root === path.join(ROOT, 'site') && !fs.existsSync(path.join(root, 'app/vendor/manifest.json'))) {
    const { execFileSync } = await import('node:child_process');
    execFileSync(process.execPath, [path.join(ROOT, 'tools/vendor.mjs')], { cwd: ROOT, stdio: 'inherit' });
  }
  const { startStaticServer } = await import((await import('node:url')).pathToFileURL(path.join(ROOT, 'tools/dev-server.mjs')).href);
  const srv = await startStaticServer({ root, prefix: opts.prefix || '/file-organize/', port: opts.port || 0 });
  return { ...srv, close: srv.close, appUrl: srv.url + 'app/' };
}

/**
 * Record every request the page makes. `external()` lists requests that left the server's origin (data:/blob:
 * excluded) — privacy tests assert it is empty.
 */
export function requestLog(page, origin) {
  const entries = [];
  page.on('request', (r) => entries.push({ url: r.url(), method: r.method(), type: r.resourceType() }));
  return {
    entries,
    external: () => entries.filter((e) => !/^(data|blob|about):/.test(e.url) && !(origin && e.url.startsWith(origin))),
    urls: () => entries.map((e) => e.url),
  };
}

/** Console errors and uncaught page errors, as strings. */
export function collectErrors(page) {
  const errors = [];
  page.on('pageerror', (e) => errors.push('pageerror: ' + (e && e.message)));
  page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
  return errors;
}

/**
 * Open the app.
 * @param {import('playwright').Page} page
 * @param {{appUrl:string, origin:string}} srv from startServer()
 * @param {{engine?:'fake'|'web', fake?:object, query?:string, timeout?:number}} [opts]
 *   engine 'fake' (default): engine/index.js is replaced by a module that builds FakeEngine(opts.fake) in the page;
 *   detectEngine reports fake.kind, the service worker is skipped (?sw=0). engine 'web': the real WebEngine.
 * @returns {Promise<{errors:string[], requests:object, ready:boolean}>}
 */
export async function openApp(page, srv, opts = {}) {
  const fs = await import('node:fs');
  const engine = opts.engine || 'fake';
  const errors = collectErrors(page);
  const requests = requestLog(page, srv.origin);
  if (engine === 'fake') {
    const libSrc = fs.readFileSync(new URL(import.meta.url), 'utf8');
    const fakeOpts = JSON.stringify(opts.fake || {});
    await page.route('**/__sift_test__/lib.mjs', (route) => route.fulfill({ status: 200, contentType: 'text/javascript', body: libSrc }));
    await page.route(/\/app\/engine\/index\.js(\?.*)?$/, (route) => route.fulfill({
      status: 200, contentType: 'text/javascript',
      body: `import { FakeEngine } from '../__sift_test__/lib.mjs';
import { SiftError } from './contract.js';
FakeEngine.ErrorClass = SiftError;
const OPTS = ${fakeOpts};
const kind = OPTS.kind || 'mac';
export async function detectEngine() { return { engine: kind, version: '0.1.0', api: 1, base: new URL('../', import.meta.url).href }; }
export async function createEngine() {
  const e = new FakeEngine(OPTS);
  e.info = await e.engineInfo();
  e.capabilities = Object.freeze({ ...e.info.capabilities });
  globalThis.__siftFake = e;
  return e;
}
`,
    }));
  }
  const qs = new URLSearchParams(opts.query || '');
  if (engine === 'fake' && !qs.has('sw')) qs.set('sw', '0');
  const url = srv.appUrl + (qs.toString() ? '?' + qs : '');
  await page.goto(url);
  await page.waitForFunction(() => globalThis.__sift && globalThis.__sift.ready === true, null, { timeout: opts.timeout || 20000 });
  const startErrors = await page.evaluate(() => (globalThis.__sift.errors || []).map((e) => `${e.view || ''} ${e.code || ''} ${e.message || e}`));
  errors.push(...startErrors.map((s) => 'start: ' + s.trim()));
  return { errors, requests, ready: true };
}

/** Registered keyboard shortcuts in the page ([{combo, scope, label, owner}]). */
export async function pageKeys(page) {
  return page.evaluate(async () => {
    const keys = await import(new URL('ui/keys.js', document.baseURI).href);
    return keys.list();
  });
}
