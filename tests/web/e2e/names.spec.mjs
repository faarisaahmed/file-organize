// engine/web/names.js childHandle on a byte-exact file system (OPFS): an entry named in NFD is found by the NFC name
// the index stores; fs.js getFile and the organize ops read through it (found by the P13 browser e2e: "Café menu.docx"
// written by macOS in NFD failed every read with NotFoundError in an OPFS-backed folder). Owner: P13 (browser).
import { test, expect } from 'playwright/test';
import { startServer } from '../lib.mjs';

let srv;
test.beforeAll(async () => { srv = await startServer(); });
test.afterAll(async () => { if (srv) await srv.close(); });

test('childHandle finds NFD-named files and folders by their NFC name; ASCII misses stay NotFoundError', async ({ page }) => {
  await page.goto(srv.appUrl + 'engine.json');
  const r = await page.evaluate(async () => {
    const { childHandle } = await import('./engine/web/names.js');
    const { fileAt, dirAt } = await import('./engine/web/organize/fsa-ops.js');
    const root = await navigator.storage.getDirectory();
    try { await root.removeEntry('p13-names', { recursive: true }); } catch { /* none */ }
    const top = await root.getDirectoryHandle('p13-names', { create: true });
    const nfd = 'Cafe\u0301';
    const sub = await top.getDirectoryHandle(nfd + ' notes', { create: true });
    const w = await (await sub.getFileHandle(nfd + ' menu.docx', { create: true })).createWritable();
    await w.write('menu');
    await w.close();
    const nfc = 'Caf\u00e9';
    const out = {};
    // the byte-exact lookup really misses (otherwise this test proves nothing)
    try { await top.getDirectoryHandle(nfc + ' notes'); out.direct = 'found'; } catch (e) { out.direct = e.name; }
    const d = await childHandle(top, nfc + ' notes', 'directory');
    const f = await childHandle(d, nfc + ' menu.docx', 'file');
    out.text = await (await f.getFile()).text();
    try { await childHandle(top, 'missing.txt', 'file'); } catch (e) { out.ascii = e.name; }
    try { await childHandle(d, nfc + ' menu.docx', 'directory'); } catch (e) { out.kind = e.name; }
    // organize: the source of a move and dirAt(create) reuse the existing NFD folder instead of making an NFC twin
    out.fileAt = Boolean(await fileAt(top, `${nfc} notes/${nfc} menu.docx`));
    await dirAt(top, `${nfc} notes`, { create: true });
    out.entries = [];
    for await (const [n] of top.entries()) out.entries.push(n.normalize('NFC'));
    await root.removeEntry('p13-names', { recursive: true });
    return out;
  });
  expect(r).toEqual({ direct: 'NotFoundError', text: 'menu', ascii: 'NotFoundError', kind: 'NotFoundError', fileAt: true, entries: ['Café notes'] });
});
