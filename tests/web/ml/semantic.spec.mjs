// Meaning search in the real browser engine (docs/V2-PLAN.md §5.3, §11.3 W2-MEANING): the real app and service worker index
// the generated fixture library (an OPFS folder), fetch the built-in potion table from this server after the folder is
// added, and submitted searches find files by meaning. No speech model is installed here, so the queries below need
// only documents, code, names and on-screen text. Owner: W2-MEANING.
//
// The table comes from the model cache (node_modules/.cache/sift-models). When it is not there (CI's web job), beforeAll
// fetches the pinned model.safetensors + vocabulary once with tools/build-site.mjs fetchModels and makes the int8 table with
// mac/sift/core/embed.py: its bytes must have the SHA-256 that tools/derive_model.py gave the published table, so this is
// also the parity check of both quantisers on the real model.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, expect } from 'playwright/test';
import { fetchModels } from '../../../tools/build-site.mjs';
import { CATALOG, ROOT, setupSite, guardNetwork, collectErrors, openRealApp, fillOpfsFolder, engineState, waitIdle, runQuery, modelAvailable } from '../e2e/setup.mjs';

const MODEL = 'potion-base-8M';
const EMBED_PY = 'import sys\nsys.path.insert(0, sys.argv[1])\nfrom sift.core import embed\n' +
  "t = embed.quantize_safetensors(open(sys.argv[2], 'rb').read())\n" +
  "open(sys.argv[3], 'wb').write(embed.write_table(t.scale, t.q, t.rows, t.dims))\n";

/** query -> the file it must find in the top 3 as 'Similar meaning' (no word of the query is in the file). */
const PARAPHRASES = [
  ['rental contract', 'docs/Lease agreement - Draft 2.pdf'],
  ['seafood traps inventory', 'docs/Stock count.numbers'],
  ['dessert', 'docs/Caf\u00e9 menu.docx'],
  ['yearly financial summary', 'docs/Annual report 2023.pdf'],       // an unreadable PDF: found by its name
  ['boat schedule', 'docs/page.html'],
];
/** Keyword searches of tests/e2e (web-e2e rows): their first result does not depend on meaning search. */
const KEYWORDS = ['quota exceeded', 'security deposit', 'canary docx', 'canary xlsx', 'harbour planning', 'quayside bandstand', 'lobster pots',
  'creme brulee', 'march kestrel', 'berth allocation', 'lang:python parse invoice', 'ferry timetable change'];

const nfc = (s) => String(s).normalize('NFC');
const meaning = (r) => r.hits.filter((h) => h.reason && h.reason.kind === 'meaning');

let env;
test.beforeAll(async () => {
  test.setTimeout(5 * 60000);
  if (!modelAvailable(MODEL)) {
    const out = mkdtempSync(path.join(os.tmpdir(), 'sift-potion-'));
    const python = existsSync(path.join(ROOT, '.venv/bin/python')) ? path.join(ROOT, '.venv/bin/python') : 'python3';
    try {
      await fetchModels(out, { spec: { models: CATALOG.models.filter((m) => m.id === MODEL) },
        derive: ({ srcPath, outPath }) => execFileSync(python, ['-c', EMBED_PY, path.join(ROOT, 'mac'), srcPath, outPath], { stdio: 'inherit' }) });
    } finally { rmSync(out, { recursive: true, force: true }); }
  }
  env = await setupSite({ models: [MODEL] });
});
test.afterAll(async () => { if (env) await env.close(); });

test('paraphrases, keyword stability, typing, the setting, coverage, a restart', async ({ browser }) => {
  test.setTimeout(12 * 60000);
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, serviceWorkers: 'allow' });
  const net = await guardNetwork(context, env.srv.origin);
  await context.addInitScript(() => { window.__SIFT_TEST__ = {}; });
  const page = await context.newPage();
  const errors = collectErrors(page);
  const modelRequests = () => net.all.filter((r) => r.url.includes('/app/models/')).map((r) => r.url);
  try {
    await openRealApp(page, env.srv);
    expect(await page.evaluate(() => globalThis.__sift.engine.capabilities.semanticSearch)).toBe(true);
    await fillOpfsFolder(page, 'Sift fixtures', env.files, env.fxDir);
    expect(modelRequests().filter((u) => u.includes(MODEL))).toEqual([]);            // nothing is fetched before a folder
    await page.evaluate(() => globalThis.__sift.engine.addRoot({ source: 'handle', handle: window.__e2eFolder }));
    const idle = await waitIdle(page, { timeoutMs: 8 * 60000, log: (s) => console.log(`[meaning] ${s}`) });
    expect(idle.timedOut).toBeFalsy();
    expect(idle.models.find((m) => m.id === MODEL)).toMatchObject({ state: 'ready' });

    // every readable file reached the embed stage, also the ones whose text could not be read
    const n = await page.evaluate(async () => {
      const q = (sql) => globalThis.__sift.engine._call('_query', [sql]).then((r) => r[0].n);
      return { files: await q('SELECT count(*) AS n FROM files'), hidden: await q('SELECT count(*) AS n FROM files WHERE sensitivity = 1'),
        vectors: await q('SELECT count(*) AS n FROM embeddings'),
        hiddenVectors: await q('SELECT count(*) AS n FROM embeddings e JOIN files f ON f.id = e.file_id WHERE f.sensitivity = 1') };
    });
    console.log(`[meaning] ${JSON.stringify(n)}`);
    expect(n.hidden).toBeGreaterThan(0);
    expect(n.hiddenVectors).toBe(0);
    expect(n.vectors).toBeGreaterThan(n.files);
    await expect.poll(async () => (await engineState(page)).coverage.embed, { timeout: 30000 }).toBe(n.files - n.hidden);

    const paraphrases = async (label) => {
      for (const [q, file] of PARAPHRASES) {
        await expect.poll(async () => {                                             // vectors reach the matrix within a second or two
          const r = await runQuery(page, q, { mode: 'submit' });
          const i = r.hits.findIndex((h) => nfc(h.relPath) === nfc(file));
          console.log(`[meaning] ${label} ${q}: ${r.hits.slice(0, 4).map((h) => `${h.relPath} (${h.reason ? h.reason.kind : '-'})`).join(' | ')} ${r.ms} ms`);
          return i >= 0 && i < 3 ? r.hits[i].reason.kind : `rank ${i + 1}`;
        }, { message: `${q} -> ${file}`, timeout: 15000 }).toBe('meaning');
      }
    };
    await paraphrases('first');
    const lease = (await runQuery(page, 'rental contract')).hits.find((h) => h.relPath.includes('Lease agreement'));
    expect(lease.reason.snippetHtml).toMatch(/landlord|tenant/i);                    // the passage, not only the title
    expect(lease.reason.col).toBe('content');

    // filters still hold, operators ask for exact words, typing never asks for meaning
    const chips = await runQuery(page, 'type:presentation rental contract', { mode: 'submit' });
    expect(meaning(chips).every((h) => h.kind === 'presentation')).toBe(true);
    for (const q of ['"rental contract"', 'content:tenancy', 'ocr:"rental contract"']) expect(meaning(await runQuery(page, q)), q).toEqual([]);
    for (const [q] of PARAPHRASES) expect(meaning(await runQuery(page, q, { mode: 'typing', channel: 'typing' })), q).toEqual([]);

    const on = {};
    for (const q of KEYWORDS) on[q] = await runQuery(page, q, { mode: 'submit' });
    await page.evaluate(() => globalThis.__sift.engine.setSettings({ 'search.meaning': false }));
    for (const q of KEYWORDS) {
      const off = await runQuery(page, q, { mode: 'submit' });                       // v1 results
      expect(off.hits.length, q).toBeGreaterThan(0);
      expect(meaning(off), q).toEqual([]);
      expect([on[q].hits[0].relPath, on[q].hits[0].reason && on[q].hits[0].reason.kind], q)
        .toEqual([off.hits[0].relPath, off.hits[0].reason && off.hits[0].reason.kind]);
    }
    for (const [q, file] of PARAPHRASES) {
      const r = await runQuery(page, q, { mode: 'submit' });
      expect(meaning(r), q).toEqual([]);
      expect(r.hits.some((h) => nfc(h.relPath) === nfc(file)), q).toBe(false);
    }
    await page.evaluate(() => globalThis.__sift.engine.setSettings({ 'search.meaning': true }));

    // after a restart the vectors come from the index: nothing is fetched or embedded again
    const before = modelRequests().filter((u) => !u.startsWith('blob:')).length;
    await page.reload();
    await page.waitForFunction(() => globalThis.__sift && globalThis.__sift.ready === true && globalThis.__sift.engine.info, null, { timeout: 60000 });
    await paraphrases('restart');
    expect(modelRequests().length).toBe(before);
    expect(net.external()).toEqual([]);
    expect(errors).toEqual([]);
  } finally { await context.close(); }
});
