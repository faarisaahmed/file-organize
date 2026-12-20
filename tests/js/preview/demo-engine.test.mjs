// DemoEngine (site/app/engine/demo-engine.js): interface completeness and content search over the sample library.
// Owner: PREVIEW. Run: node --test tests/js/preview/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DemoEngine, parseQuery, termRanges, isDemoLocation, buildLibrary } from '../../../site/app/engine/demo-engine.js';
import { RPC_METHODS, PAGE_METHODS, SiftError } from '../../../site/app/engine/contract.js';
import { detectEngine, createEngine } from '../../../site/app/engine/index.js';

const engine = () => new DemoEngine({ banner: false });
const top = async (e, q, opts) => (await e.search(q, opts)).hits.map((h) => h.name);

test('implements every engine method of §6.2', () => {
  const e = engine();
  for (const m of [...RPC_METHODS, ...PAGE_METHODS]) assert.equal(typeof e[m], 'function', m);
});

test('sample library is rich: 40-80 files, badly named, every content source present', () => {
  const files = buildLibrary(1797700000);
  assert.ok(files.length >= 40 && files.length <= 80, String(files.length));
  assert.ok(files.filter((f) => f.junkName && f.smartTitle).length >= 20);
  for (const n of ['IMG_4821.jpg', 'Untitled 3.docx', 'recording.m4a', 'final_v2.py']) assert.ok(files.some((f) => f.name === n), n);
  assert.ok(files.some((f) => f.text.ocr && f.kind === 'image'));
  assert.ok(files.some((f) => f.text.transcript && f.segs.transcript.every((s) => typeof s.t === 'number')));
  assert.ok(files.some((f) => f.kind === 'video' && f.segs.ocr && f.segs.ocr.every((s) => typeof s.t === 'number' && s.box)));
  assert.ok(files.some((f) => f.symbols.some((s) => s.name === 'parse_invoice' && s.line === 12)));
});

test('text in a photo: "wifi password" finds IMG_4821.jpg first with a boxed photo_text reason', async () => {
  const r = await engine().search('wifi password');
  assert.equal(r.hits[0].name, 'IMG_4821.jpg');
  assert.equal(r.hits[0].reason.kind, 'photo_text');
  assert.equal(r.hits[0].reason.box.length, 4);
  assert.match(r.hits[0].reason.snippetHtml, /<mark>WiFi<\/mark> <mark>password<\/mark>/);
});

test('words said in a recording carry the moment', async () => {
  const e = engine();
  const r = await e.search('"blue drawer"');
  assert.equal(r.hits[0].name, 'recording.m4a');
  assert.equal(r.hits[0].reason.kind, 'speech');
  assert.equal(r.hits[0].reason.t, 125);
  const said = await e.search('said:passport');
  assert.equal(said.scope, 'transcript');
  assert.deepEqual(said.hits.map((h) => h.name), ['recording.m4a']);
  // unquoted: the reason points at the place where both words are, not the first "drawer"
  const loose = await e.search('blue drawer');
  assert.equal(loose.hits[0].reason.t, 125);
});

test('on-screen text in a video and code symbols', async () => {
  const e = engine();
  const v = await e.search('quota exceeded');
  assert.equal(v.hits[0].reason.kind, 'video_text');
  assert.equal(v.hits[0].reason.t, 41);
  const c = await e.search('parse_invoice');
  assert.equal(c.hits[0].name, 'final_v2.py');
  assert.equal(c.hits[0].reason.symbol, 'parse_invoice');
  assert.equal(c.hits[0].reason.line, 12);
});

test('filters and chips: lang, type, tag, is, natural dates, exclusions', async () => {
  const e = engine();
  const py = await e.search('lang:py');
  assert.deepEqual(py.chips.map((c) => c.label), ['Python']);
  assert.ok(py.hits.length >= 2 && py.hits.every((h) => h.lang === 'python'));
  assert.ok((await e.search('type:photo')).hits.every((h) => h.group === 'photos'));
  assert.equal((await e.search('tag:"holiday 2026"')).chips[0].label, 'Tag: holiday 2026');
  assert.ok((await e.search('is:screenshot')).hits.every((h) => /^Screen ?[Ss]hot/.test(h.name)));
  const nat = await e.search('receipt last month');
  assert.equal(nat.chips[0].natural, true);
  assert.deepEqual(nat.chips[0].span, [8, 18]);
  const all = await top(e, 'lease');
  const ex = await top(e, 'lease -draft');
  assert.ok(ex.length < all.length && !ex.includes('Untitled 3.docx'));
});

test('typing mode: short prefixes search names only, longer ones match prefixes', async () => {
  const e = engine();
  assert.equal((await e.search('re', { mode: 'typing' })).tier, 'names');
  assert.ok((await top(e, 'sardi', { mode: 'typing' })).includes('IMG_5230.jpg'));
});

test('did you mean', async () => {
  const r = await engine().search('pasport');
  assert.equal(r.total, 0);
  assert.equal(r.didYouMean, 'passport');
});

test('matches, getText marks and segments line up with the text', async () => {
  const e = engine();
  const m = await e.matches(1, 'wifi password');
  assert.equal(m.length, 1);
  assert.ok(m[0].box && m[0].snippetHtml.includes('<mark>password</mark>'));
  const rec = (await e.search('"blue drawer"')).hits[0];
  const slice = await e.getText(rec.id, { col: 'transcript', q: '"blue drawer"' });
  assert.equal(slice.marks.length, 1);
  const [a, b] = slice.marks[0];
  assert.equal(Array.from(slice.text).slice(a, b).join(''), 'blue drawer');
  assert.ok(slice.segments.some((s) => s.t === 125 && s.charStart <= a && b <= s.charEnd));
});

test('offsets survive characters that change length when folded (… ß İ)', () => {
  const text = 'Deploying build 4821… Error: storage quota exceeded';
  const [r] = termRanges(text, { words: ['quota', 'exceeded'] }, false);
  assert.equal(Array.from(text).slice(r[0], r[1]).join(''), 'quota exceeded');
});

test('page methods return data: URLs drawn from the sample text; nothing else', async () => {
  const e = engine();
  const thumb = await e.thumbnailUrl(1, { size: 96 });
  assert.match(thumb, /^data:image\/svg\+xml/);
  assert.ok(decodeURIComponent(thumb).includes('sunflower-2291'));
  const vid = (await e.search('quota exceeded')).hits[0];
  assert.ok(decodeURIComponent(await e.frameUrl(vid.id, 41)).includes('storage quota exceeded'));
  const pdf = (await e.search('passport renewal appointment')).hits.find((h) => h.kind === 'pdf');
  assert.ok(decodeURIComponent(await e.pageUrl(pdf.id, 1)).includes('PASSPORT RENEWAL'));
  assert.equal(await e.mediaUrl((await e.search('said:passport')).hits[0].id), null);
});

test('nothing from the computer: folder pickers and downloads are refused or empty', async () => {
  const e = engine();
  const notices = [];
  e.on('notice', (n) => notices.push(n));
  assert.deepEqual(await e.pickFolders(), []);
  assert.equal(notices.length, 1);
  await assert.rejects(e.addRoot({ source: 'path', path: '/x' }), (err) => err instanceof SiftError && err.code === 'E_UNSUPPORTED');
  await assert.rejects(e.downloadModels(['bundle']), (err) => err.code === 'E_UNSUPPORTED');
  await assert.rejects(e.reveal(1), (err) => err.code === 'E_UNSUPPORTED');
});

test('tags, favorites and organize work on the in-memory sample list, and undo restores it', async () => {
  const e = engine();
  await e.tagFiles([1], ['demo tag']);
  assert.deepEqual(await top(e, 'tag:"demo tag"'), ['IMG_4821.jpg']);
  const sugg = await e.suggestNames([1]);
  assert.match(sugg[0].suggested, /^\d{4}-\d\d-\d\d Guest Wi-Fi card on the fridge\.jpg$/);
  const plan = await e.planOrganize({ op: 'rename', ids: [1] });
  const { batchId } = await e.applyPlan(plan.planId, plan.planHash);
  await new Promise((resolve) => e.on('batch', (b) => { if (b.state === 'done') resolve(); }));
  assert.notEqual((await e.getFile(1)).name, 'IMG_4821.jpg');
  await e.recoverBatch(batchId, 'undo');
  assert.equal((await e.getFile(1)).name, 'IMG_4821.jpg');
});

test('supersession: an older search on the same channel rejects', async () => {
  const e = engine();
  const a = e.search('wifi');
  const b = e.search('wifi password');
  await assert.rejects(a, (err) => err.code === 'E_SUPERSEDED');
  assert.ok((await b).total > 0);
});

test('?demo / #demo select the demo engine; plain URLs do not', async () => {
  assert.equal(isDemoLocation({ search: '?demo', hash: '' }), true);
  assert.equal(isDemoLocation({ search: '', hash: '#demo' }), true);
  assert.equal(isDemoLocation({ search: '?q=x', hash: '' }), false);
  const cfg = await detectEngine({ base: 'http://x/app/', location: { search: '?demo', hash: '' }, fetch: async () => { throw new Error('no fetch expected'); } });
  assert.equal(cfg.engine, 'demo');
  const web = await detectEngine({ base: 'http://x/app/', location: { search: '', hash: '' }, fetch: async () => ({ ok: true, json: async () => ({ engine: 'web' }) }) });
  assert.equal(web.engine, 'web');
  const e = await createEngine(cfg, { banner: false });
  assert.equal(e.info.demo, true);
  assert.equal(e.capabilities.organize, true);
});

test('parseQuery scope and phrases', () => {
  assert.equal(parseQuery('said:passport heard:drawer').scope, 'transcript');
  assert.equal(parseQuery('said:passport drawer').scope, null);
  assert.deepEqual(parseQuery('"wifi password"').terms[0].words, ['wifi', 'password']);
});
