// DemoEngine (site/app/engine/demo-engine.js): interface completeness and content search over the sample library.
// Owner: W3-SHOWCASE (was PREVIEW). Run: node --test tests/js/preview/demo-engine.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DemoEngine, parseQuery, termRanges, isDemoLocation, buildLibrary, DEMO_QUERIES } from '../../../site/app/engine/demo-engine.js';
import { RPC_METHODS, PAGE_METHODS, SiftError } from '../../../site/app/engine/contract.js';
import { detectEngine, createEngine } from '../../../site/app/engine/index.js';

const engine = () => new DemoEngine();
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
  const e = await createEngine(cfg);
  assert.equal(e.info.demo, true);
  assert.equal(e.capabilities.organize, true);
});

test('parseQuery scope and phrases', () => {
  assert.equal(parseQuery('said:passport heard:drawer').scope, 'transcript');
  assert.equal(parseQuery('said:passport drawer').scope, null);
  assert.deepEqual(parseQuery('"wifi password"').terms[0].words, ['wifi', 'password']);
});

// ---------------------------------------------------------------- v2 (docs/V2-PLAN.md W3-SHOWCASE)
const applied = (e, plan) => new Promise((resolve, reject) => {
  const off = e.on('batch', (b) => { if (b.state === 'done') { off(); resolve(b); } });
  e.applyPlan(plan.planId, plan.planHash).catch(reject);
});

test('B2: "Give readable names" sends items; the plan renames N > 0 files, and Undo and Redo work', async () => {
  const e = engine();
  const ids = (await e.search('is:unnamed', { limit: 100 })).hits.map((h) => h.id);
  const items = (await e.suggestNames(ids)).map((s) => ({ id: s.id, newName: s.suggested || s.current }));
  const plan = await e.planOrganize({ op: 'rename', items });
  assert.ok(plan.totals.count >= 20, String(plan.totals.count));
  assert.equal(plan.totals.count, items.length);
  assert.equal(plan.title, `Rename ${items.length} sample files`);
  assert.equal(new Set(plan.items.map((i) => i.dst)).size, items.length, 'no two files get the same path');
  const wifi = plan.items.find((i) => i.src.endsWith('/IMG_4821.jpg'));
  assert.match(wifi.dst, /\d{4}-\d\d-\d\d Guest Wi-Fi card on the fridge\.jpg$/);
  await applied(e, plan);
  assert.equal((await e.home()).unnamed.files, 0);
  const [batch] = await e.listBatches();
  assert.equal(batch.canUndo, true);
  const undo = await e.planOrganize({ op: 'undo', batchId: batch.id });
  assert.equal(undo.totals.count, items.length);
  await applied(e, undo);
  assert.equal((await e.getFile(1)).name, 'IMG_4821.jpg');
  const list = await e.listBatches();
  assert.equal(list.find((b) => b.id === batch.id).undoneBy, list[0].id);
  const redo = await e.planOrganize({ op: 'undo', batchId: list[0].id });
  await applied(e, redo);
  assert.match((await e.getFile(1)).name, /Guest Wi-Fi card/);
});

test('one edited name, a name that is taken and a name that does not change', async () => {
  const e = engine();
  const [a, b] = [(await e.search('dog', { limit: 5 })).hits[0], (await e.search('name:IMG_5103')).hits[0]];
  const p = await e.planOrganize({ op: 'rename', items: [{ id: a.id, newName: 'Luna.HEIC' }, { id: b.id, newName: 'Luna' }] });
  assert.deepEqual(p.items.map((i) => [i.status, i.dst.split('/').pop()]), [['ok', 'Luna.HEIC'], ['renamed', 'Luna (2).heic']]);
  const same = await e.planOrganize({ op: 'rename', items: [{ id: a.id, newName: a.name }] });
  assert.equal(same.totals.count, 0);
  assert.equal(same.items[0].status, 'skip');
});

test('move takes the shapes the UI sends, Trash and duplicates go to the in-memory Trash and come back', async () => {
  const e = engine();
  const mv = await e.planOrganize({ op: 'move', ids: [1], dest: { rootId: 1, rel: 'Pictures/2025' }, template: null });
  assert.equal(mv.items[0].dst, '/Sample files/Pictures/2025/IMG_4821.jpg');
  const dated = await e.planOrganize({ op: 'move', ids: [1], dest: { path: '/Sample files/Sorted' }, template: '{yyyy}/{mm}' });
  assert.match(dated.items[0].dst, /^\/Sample files\/Sorted\/\d{4}\/\d\d\/IMG_4821\.jpg$/);
  const n = (await e.search('type:photo', { limit: 100 })).total;
  const dd = await e.planOrganize({ op: 'dedupe', strategy: 'notDownloads' });
  assert.equal(dd.totals.count, 1);
  assert.match(dd.items[0].src, /Downloads/);
  await applied(e, dd);
  assert.equal((await e.search('type:photo', { limit: 100 })).total, n - 1);
  const undo = await e.planOrganize({ op: 'undo', batchId: (await e.listBatches())[0].id });
  assert.equal(undo.items[0].kind, 'restore');
  await applied(e, undo);
  assert.equal((await e.search('type:photo', { limit: 100 })).total, n);
});

test('Home fills the sidebar: kinds, languages, recently added, saved searches with counts and "new"', async () => {
  const e = engine();
  const h = await e.home();
  assert.deepEqual(h.kinds.map((k) => k.value), ['photos', 'videos', 'audio', 'documents', 'code', 'archives']);
  for (const k of [...h.kinds, ...h.langs, ...h.saved.map((s) => ({ raw: s.query, count: s.count }))]) {
    assert.ok(k.count > 0, k.raw);
    assert.equal((await e.search(k.raw, { limit: 1 })).total, k.count, k.raw);
  }
  assert.ok(h.langs.length >= 6 && h.langs.some((l) => l.label === 'Python'));
  assert.equal(h.added.length, 12);
  assert.equal(new Set(h.added.map((x) => x.id)).size, 12);
  const fresh = h.saved.find((s) => s.newCount > 0);
  assert.ok(fresh, 'one saved search has something new');
  await e.setSettings({ 'saved.seenAt': { [fresh.id]: Math.floor(Date.now() / 1000) + 1 } });
  assert.equal((await e.home()).saved.find((s) => s.id === fresh.id).newCount, 0);
});

test('B3: every sample file could be read; nothing failed, waits or needs a download', async () => {
  const e = engine();
  const s = await e.status();
  assert.equal(s.queue.failed, 0);
  assert.deepEqual(s.queue.failedByReason, {});
  assert.deepEqual(s.queue.blockedByReason, {});
  assert.ok(Object.values(s.queue.stages).every((l) => l.queued + l.running + l.failed + l.blocked === 0));
  assert.equal((await e.search('is:unreadable')).total, 0);
  assert.ok(s.models.length >= 4 && s.models.every((m) => m.state === 'ready' && m.feature && m.role === 'primary' && m.downloadBytes === 0));
});

test('B4: a video has no player address, but a frame at every moment of its timeline', async () => {
  const e = engine();
  const [v] = (await e.search('quota exceeded')).hits;
  assert.equal(v.kind, 'video');
  assert.equal(await e.mediaUrl(v.id), null);
  const said = await e.getText(v.id, { col: 'transcript' });
  const seen = await e.getText(v.id, { col: 'ocr' });
  for (const seg of [...said.segments, ...seen.segments]) assert.match(await e.frameUrl(v.id, seg.t), /^data:image\/svg/);
});

test('"Similar meaning" and "Looks like": other words for the same thing', async () => {
  const e = engine();
  assert.equal(e._caps().semanticSearch, true);
  assert.equal(e._caps().imageSearch, true);
  const bill = await e.search('what I pay for power');
  assert.equal(bill.hits[0].name, 'download.pdf');
  assert.equal(bill.hits[0].reason.kind, 'meaning');
  assert.ok((await e.getText(bill.hits[0].id, { col: bill.hits[0].reason.col })).text.includes('Electricity bill'));
  const dog = await e.search('puppy by the ocean');
  assert.equal(dog.hits[0].name, 'IMG_5102.HEIC');
  assert.equal(dog.hits[0].reason.kind, 'looks');
  // never while typing, for a quoted phrase or with an exclusion; and the setting turns meaning off
  assert.equal((await e.search('what I pay for power', { mode: 'typing' })).total, 0);
  assert.equal((await e.search('"pay for power"')).total, 0);
  await e.setSettings({ 'search.meaning': false });
  assert.ok((await e.search('what I pay for power')).hits.every((x) => x.reason.kind !== 'meaning'));
});

test('no file with all the words: the closest ones, and which word is nowhere', async () => {
  const r = await engine().search('passport zebra drawer');
  assert.equal(r.tier, 'closest');
  assert.deepEqual(r.missing, ['zebra']);
  assert.equal(r.hits[0].name, 'recording.m4a');
  assert.deepEqual((await engine().search('passport')).missing, []);
});

test('sorts: newest, largest, name; anything else is refused', async () => {
  const e = engine();
  const all = async (sort) => (await e.search('', { sort, limit: 100 })).hits;
  const big = await all('largest');
  assert.ok(big.every((h, i) => !i || big[i - 1].size >= h.size));
  const names = (await all('name')).map((h) => h.name.toLowerCase());
  assert.deepEqual(names, [...names].sort());
  const dates = (await all('newest')).map((h) => h.date);
  assert.deepEqual(dates, [...dates].sort((a, b) => b - a));
  await assert.rejects(e.search('x', { sort: 'sideways' }), (err) => err.code === 'E_BAD_REQUEST');
  assert.equal((await e.setSettings({ 'ui.sort': 'largest' }))['ui.sort'], 'largest');
});

test('why it matched: the place with all the words comes first', async () => {
  const e = engine();
  const [memo] = (await e.search('blue drawer')).hits;
  const [first, second] = await e.matches(memo.id, 'blue drawer');
  assert.deepEqual([first.t, second.t], [125, 4.2]);
  assert.ok(!('_n' in first) && !('_p' in first));
});

test('the example searches of the empty field all find something', async () => {
  const e = engine();
  assert.deepEqual((await e.engineInfo()).examples, [...DEMO_QUERIES]);
  for (const q of DEMO_QUERIES) assert.ok((await e.search(q)).total > 0, q);
});

test('drawn text stays inside its picture and its box', () => {
  for (const f of buildLibrary(1797700000)) {
    for (const s of f.segs.ocr || []) {
      if (!s.box) continue;
      const [x, y, w, h] = s.box;
      assert.ok(x >= 0 && y >= 0 && w > 0 && h > 0 && x + w < 0.99 && y + h < 1, `${f.name} ${s.box}`);
    }
  }
});

test('folders: browse, pages, suggested destinations, new folder and auto-sort, all undoable', async () => {
  const e = engine();
  const top0 = await e.browseFolder(1);
  assert.deepEqual([top0.exists, top0.rel, top0.name, top0.query], [true, '', 'Sample files', 'in:"/Sample files"']);
  assert.ok(top0.folders.length > 1);
  assert.equal(top0.total, top0.files + top0.folders.reduce((n, f) => n + f.total, 0));
  const sub = top0.folders.find((f) => f.files > 1);
  const p = await e.folderFiles(1, sub.rel, { limit: 1, sort: 'largest' });
  assert.deepEqual([p.total, p.hits.length, p.limit], [sub.files, 1, 1]);
  await assert.rejects(e.folderFiles(1, sub.rel, { sort: 'x' }), (x) => x.code === 'E_BAD_REQUEST');
  await assert.rejects(e.browseFolder(1, '../x'), (x) => x.code === 'E_BAD_REQUEST');
  for (const d of await e.suggestDestinations([1])) assert.ok(d.rootId === 1 && d.count > 0 && d.reason && d.rel !== (p.hits[0].relPath || ''), JSON.stringify(d));

  const made = await e.createFolder(1, sub.rel, 'New: one');
  assert.equal(made.rel, `${sub.rel}/New one`);
  assert.equal((await e.createFolder(1, sub.rel, 'new one')).name, 'new one (2)');
  assert.ok((await e.browseFolder(1, sub.rel)).folders.some((f) => f.name === 'New one' && f.total === 0));
  const mv = await e.planOrganize({ op: 'move', ids: [1], dest: { rootId: 1, rel: made.rel } });
  await applied(e, mv);
  assert.equal((await e.planOrganize({ op: 'undo', batchId: made.batchId })).items[0].reason, 'not empty');
  await applied(e, await e.planOrganize({ op: 'undo', batchId: (await e.listBatches())[0].id }));
  await applied(e, await e.planOrganize({ op: 'undo', batchId: made.batchId }));
  assert.ok(!(await e.browseFolder(1, sub.rel)).folders.some((f) => f.name === 'New one'));

  const rule = { id: 'r', name: 'Photos', enabled: true, match: { kinds: ['photos'] }, dest: { rootId: 1, rel: 'All photos' }, template: '{yyyy}' };
  await assert.rejects(e.setSettings({ 'organize.rules': [{}] }), (x) => x.code === 'E_BAD_REQUEST');
  await e.setSettings({ 'organize.rules': [rule] });
  const sort = await e.planOrganize({ op: 'sort' });
  assert.ok(sort.totals.count > 0 && sort.items.every((i) => i.rule === 'r' && i.kind === 'move' && /^All photos\/\d{4}\//.test(i.displayDst)));
  assert.equal((await e.browseFolder(1, 'All photos')).exists, false);                    // a preview changes nothing
  await applied(e, sort);
  assert.equal((await e.browseFolder(1, 'All photos')).total, sort.totals.count);
  assert.equal((await e.planOrganize({ op: 'sort' })).totals.count, 0);
  await applied(e, await e.planOrganize({ op: 'undo', batchId: (await e.listBatches())[0].id }));
  assert.equal((await e.browseFolder(1, 'All photos')).exists, false);
});
