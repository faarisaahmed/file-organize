// Photo search in the real browser engine (docs/V2-PLAN.md §5.3, §11.3 W2-PHOTOS): the real app indexes the generated
// fixture library plus a few CC0 photos (fixtures/photos, camera names, no text), first without the "Photo search"
// helper, then with it: labels, "Looks like" results, a restart, and removing it again. Owner: W2-PHOTOS.
import { copyFileSync, mkdirSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { test, expect } from 'playwright/test';
import { PHOTOS, ensureModels } from './_setup.mjs';
import { setupSite, guardNetwork, collectErrors, openRealApp, fillOpfsFolder, waitIdle, runQuery } from '../e2e/setup.mjs';

const CLIP = 'tinyclip-39m';
/**
 * [query, the photo it must find in the first three results]. It must be found by what it shows: 'looks', or 'label' for a
 * word that equals one of the photo's labels. The UI calls both "Looks like".
 */
const SHOWN = ['looks', 'label'];
const LOOKS = [
  ['dalmatian', 'photos/IMG_2201.jpg'], ['tropical sunset', 'photos/IMG_2205.jpg'],
  ['snowy mountains', 'photos/IMG_2204.jpg'], ['shop receipt', 'photos/IMG_2203.jpg'],
  ['dog on a beach', 'photos/IMG_2201.jpg'], ['ginger cat on a garden path', 'photos/IMG_2202.jpg'],
  ['sunset with palm trees', 'photos/IMG_2205.jpg'], ['cup of coffee', 'photos/IMG_2206.jpg'],
];
/** Searches for words that are in files: photos that merely come closest must not join them. */
const KEYWORDS = ['security deposit', 'quota exceeded', 'lobster pots', 'berth allocation'];
const looks = (r) => r.hits.filter((h) => h.reason && h.reason.kind === 'looks').map((h) => h.relPath);

let env;
test.beforeAll(async () => {
  test.setTimeout(10 * 60000);
  await ensureModels([CLIP, 'potion-base-8M']);
  env = await setupSite({ models: [CLIP, 'potion-base-8M'] });
  for (const f of readdirSync(PHOTOS).filter((n) => n.endsWith('.jpg'))) {
    const rel = `photos/${f}`;
    mkdirSync(path.join(env.fxDir, 'photos'), { recursive: true });
    copyFileSync(path.join(PHOTOS, f), path.join(env.fxDir, rel));
    env.files.push({ rel, size: statSync(path.join(PHOTOS, f)).size, lastModified: Date.now() });
  }
});
test.afterAll(async () => { if (env) await env.close(); });

test('without the helper nothing changes; with it photos are labelled and found by what they show', async ({ browser }) => {
  test.setTimeout(14 * 60000);
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, serviceWorkers: 'allow' });
  const net = await guardNetwork(context, env.srv.origin);
  await context.addInitScript(() => { window.__SIFT_TEST__ = {}; });
  const page = await context.newPage();
  const errors = collectErrors(page);
  const log = (s) => console.log(`[photos] ${s}`);
  const sql = (q) => page.evaluate((s) => globalThis.__sift.engine._call('_query', [s]), q);
  const imageSearch = () => page.evaluate(() => globalThis.__sift.engine.capabilities.imageSearch);
  const model = () => page.evaluate(async (id) => (await globalThis.__sift.engine.listModels()).find((m) => m.id === id), CLIP);
  const clipRequests = () => net.all.filter((r) => r.url.includes(`/app/models/${CLIP}/`)).length;
  const idle = async () => { const s = await waitIdle(page, { timeoutMs: 9 * 60000, log }); expect(s.timedOut).toBeFalsy(); return s; };
  const findsAll = async (label) => {
    for (const [q, file] of LOOKS) {
      await expect.poll(async () => {
        const r = await runQuery(page, q, { mode: 'submit' });
        log(`${label} ${q}: ${r.hits.slice(0, 4).map((h) => `${h.relPath} (${h.reason ? h.reason.kind : '-'})`).join(' | ')} ${r.ms} ms`);
        const i = r.hits.findIndex((h) => h.relPath === file);
        if (i < 0 || i > 2) return `rank ${i + 1}`;
        const kind = r.hits[i].reason && r.hits[i].reason.kind;
        return SHOWN.includes(kind) ? 'found' : `reason ${kind}`;
      }, { message: `${q} -> ${file}`, timeout: 30000 }).toBe('found');
    }
  };
  try {
    await openRealApp(page, env.srv);
    await fillOpfsFolder(page, 'Sift fixtures', env.files, env.fxDir);
    await page.evaluate(() => globalThis.__sift.engine.addRoot({ source: 'handle', handle: window.__e2eFolder }));
    const s0 = await idle();

    // not installed: offered, never fetched, nothing labelled, no result of its kind
    expect(await model()).toMatchObject({ label: 'Photo search', state: 'absent', role: 'primary', feature: 'photos' });
    expect(Object.keys(s0.blockedByReason)).toContain(`needs_model:${CLIP}`);
    expect(clipRequests()).toBe(0);
    expect(await imageSearch()).toBe(false);
    expect((await sql('SELECT count(*) AS n FROM file_labels'))[0].n).toBe(0);
    const plain = {};
    for (const q of KEYWORDS) plain[q] = await runQuery(page, q, { mode: 'submit' });
    for (const [q] of LOOKS) expect(looks(await runQuery(page, q, { mode: 'submit' })), q).toEqual([]);

    await page.evaluate((id) => globalThis.__sift.engine.downloadModels([id]), CLIP);
    await expect.poll(async () => (await model()).state, { timeout: 120000 }).toBe('ready');
    await expect.poll(imageSearch).toBe(true);
    await idle();

    const rows = await sql("SELECT f.rel_path AS file, l.label, l.confidence AS c FROM file_labels l JOIN files f ON f.id = l.file_id ORDER BY 1, 3 DESC");
    log(rows.map((r) => `${r.file}: ${r.label} ${r.c}`).join(' | '));
    const best = (file) => rows.find((r) => r.file === file);
    for (const [file, label] of [['IMG_2201', 'dog'], ['IMG_2202', 'cat'], ['IMG_2203', 'receipt'], ['IMG_2204', 'mountain'], ['IMG_2206', 'coffee']]) {
      expect(best(`photos/${file}.jpg`), file).toMatchObject({ label });
      expect(best(`photos/${file}.jpg`).c, file).toBeGreaterThanOrEqual(0.6);
    }
    expect((await runQuery(page, 'is:receipt')).hits.map((h) => h.relPath)).toContain('photos/IMG_2203.jpg');
    const vec = (await sql("SELECT count(*) AS n, min(length(vec)) AS a, max(length(vec)) AS b, sum(f.sensitivity) AS hidden, count(DISTINCT model) AS models FROM embeddings e JOIN files f ON f.id = e.file_id WHERE col = 'image'"))[0];
    expect(vec).toMatchObject({ a: 1024, b: 1024, hidden: 0, models: 1 });
    expect(vec.n).toBeGreaterThanOrEqual(10);

    await findsAll('first');
    // "a" and "on" bring in no files
    const beach = await runQuery(page, 'dog on a beach', { mode: 'submit' });
    expect(await page.evaluate(async () => (await globalThis.__sift.engine.search('dog on a beach', { mode: 'submit', channel: 'terms' })).terms)).toEqual(['dog', 'beach']);
    expect(beach.hits.filter((h) => h.reason && h.reason.kind === 'filename').map((h) => h.relPath)).not.toContain('dupes/a.pdf');
    // shapes that OCR takes for letters never name a photo ("np cg y | , 4"): its labels do
    const title = (await sql("SELECT smart_title AS t FROM files WHERE rel_path = 'photos/IMG_2201.jpg'"))[0].t;
    log(`title of IMG_2201: ${title}`);
    expect(title).toMatch(/\bdog\b/);
    for (const [q] of LOOKS) {
      expect(looks(await runQuery(page, q, { mode: 'typing', channel: 'typing' })), q).toEqual([]);
      expect(looks(await runQuery(page, `"${q}"`, { mode: 'submit' })), q).toEqual([]);
    }
    expect(looks(await runQuery(page, 'type:pdf dog on a beach', { mode: 'submit' }))).toEqual([]);
    for (const q of KEYWORDS) {
      const r = await runQuery(page, q, { mode: 'submit' });
      expect(looks(r), q).toEqual([]);
      expect(r.hits[0].relPath, q).toBe(plain[q].hits[0].relPath);
    }

    // a restart searches the stored vectors: no picture is read and nothing is downloaded again
    const runs = async () => (await sql("SELECT count(*) AS n, max(updated_at) AS at FROM tasks WHERE stage = 'labels' AND state = 2"))[0];
    const before = await runs();
    await page.reload();
    await page.waitForFunction(() => globalThis.__sift && globalThis.__sift.ready === true && globalThis.__sift.engine.info, null, { timeout: 60000 });
    await expect.poll(imageSearch, { timeout: 60000 }).toBe(true);
    // the very first search waits for the text tower to load (search.providerColdMs): nobody has to search twice
    const cold = await runQuery(page, 'dalmatian', { mode: 'submit' });
    log(`first search after the restart: ${cold.ms} ms`);
    expect(looks(cold)).toContain('photos/IMG_2201.jpg');
    await findsAll('restart');
    expect(await runs()).toEqual(before);

    // removed: the search goes back to what it was
    await page.evaluate((id) => globalThis.__sift.engine.removeModel(id), CLIP);
    await expect.poll(imageSearch).toBe(false);
    expect(looks(await runQuery(page, 'dog on a beach', { mode: 'submit' }))).toEqual([]);
    expect(net.external()).toEqual([]);
    expect(errors).toEqual([]);
  } finally { await context.close(); }
});
