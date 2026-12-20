// File System Access API on a REAL directory (results/fs-tree, 20k files), plus the fallbacks.
//   node runs/run-fs.mjs [chromium|chromium-new-headless|firefox|webkit]
// Headless browsers cannot click through showDirectoryPicker(), so the real FileSystemDirectoryHandle is obtained
// by dropping the directory on the page through CDP (Input.dispatchDragEvent) -> DataTransferItem.getAsFileSystemHandle().
import { BROWSERS, startServer, save, spike } from './lib.mjs';
import fs from 'node:fs'; import path from 'node:path';
const which = process.argv[2] || 'chromium';
const bname = which.startsWith('chromium') ? 'chromium' : which;
const tree = path.join(spike, 'results', 'fs-tree');
const srv = await startServer(47614);
// chromium          : headless shell. It has no permission UI: read is auto-granted, readwrite auto-DENIED.
// chromium-exp      : same + --enable-experimental-web-platform-features, the only switch that makes the headless
//                     shell grant readwrite (content/browser/file_system_access: "auto-deny write unless ...").
// chromium-new-headless : the full browser in new headless mode (real permission context, cannot click prompts).
let browser, ctx;
{
  browser = await BROWSERS[bname].launch(which === 'chromium-new-headless' ? { channel: 'chromium' } : which === 'chromium-exp' ? { args: ['--enable-experimental-web-platform-features'] }
    // same, but with the experimental File System Access blink feature switched back off: shows move() is not gated by it
    : which === 'chromium-exp-noexpfsa' ? { args: ['--enable-experimental-web-platform-features', '--disable-blink-features=FileSystemAccessAPIExperimental'] } : {});
  ctx = await browser.newContext();
}
const page = await ctx.newPage();
const errors = []; page.on('pageerror', e => errors.push(String(e)));
const out = { which, version: browser.version() };
// every call is raced against a timeout: a permission prompt nobody can click would otherwise hang the run
const TIMEOUT = Number(process.env.STEP_TIMEOUT || 120000);
const api = (name, ...args) => Promise.race([page.evaluate(([n, a]) => window.api[n](...a), [name, args]), new Promise(r => setTimeout(() => r('TIMEOUT after ' + TIMEOUT + ' ms (promise never settled)'), TIMEOUT))]);
const P = (...p) => path.join(tree, ...p);
// pick real file names: nth(dir, i) = i-th file (sorted) of a folder
const nth = (dir, i) => fs.readdirSync(P(dir)).sort()[i];
const step = async (name, fn) => { try { out[name] = await fn(); } catch (e) { out[name] = { threw: String(e.message || e).slice(0, 300) }; } };
const load = async () => { await page.goto(srv.base + 'fsaccess.html'); await page.waitForFunction(() => window.__ready); };
const cdpDrop = async (dir) => {
  const cdp = await ctx.newCDPSession(page);
  const data = { items: [], files: [dir], dragOperationsMask: 1 };
  for (const type of ['dragEnter', 'dragOver', 'drop']) await cdp.send('Input.dispatchDragEvent', { type, x: 50, y: 50, data });
  await page.waitForFunction(() => window.__dropped, null, { timeout: 120000 });
  await page.evaluate(() => { window.__dropped = false; });
  return page.evaluate(() => window.state.drop);
};
try {
  await load();
  out.caps = await api('caps');
  if (bname === 'chromium') {
    if (which !== 'chromium-new-headless') await step('showDirectoryPickerHeadless', () => api('picker'));
    await step('drop', () => cdpDrop(tree));
    await step('permissionRead', () => api('permission', 'read'));
    await step('permissionReadWrite', () => api('permission', 'readwrite'));
    const canWrite = out.permissionReadWrite?.request === 'granted';
    await step('scanNamesOnly', () => api('scan', false));
    await step('scanMetaSerial', () => api('scan', true, 1));
    await step('scanMeta32', () => api('scan', true, 32));
    await step('scanMeta32Again', () => api('scan', true, 32));
    out.known = await api('remember');

    // ---- change detection by (size, lastModified)
    fs.writeFileSync(P('area-00', 'project-0', 'notes', 'brand-new.txt'), 'new file');
    const d0 = 'area-00/project-0/notes';
    fs.appendFileSync(P(d0, nth(d0, 0)), ' appended');                       // size + mtime change
    const same = P(d0, nth(d0, 1)); const body = fs.readFileSync(same); fs.writeFileSync(same, body); fs.utimesSync(same, new Date(), new Date(Date.now() + 5000));  // same size, new mtime
    fs.rmSync(P(d0, nth(d0, 2)));
    await step('rescanDiff', () => api('rescanDiff'));

    // ---- FileSystemObserver (Chrome 133+)
    await step('observe', () => api('observe'));
    if (out.observe === 'observing') {
      fs.writeFileSync(P('area-01', 'project-0', 'notes', 'observer-new.txt'), 'hello');
      const d1 = 'area-01/project-0/notes';
      fs.appendFileSync(P(d1, nth(d1, 0)), 'x');
      fs.renameSync(P(d1, nth(d1, 1)), P(d1, 'renamed-by-node.md'));
      fs.rmSync(P(d1, nth(d1, 2)));
      await page.waitForTimeout(2500);
      out.observerRecords = await api('observed');
    }

    // ---- organize: folders, rename, move, trash, undo  (all verified on disk from Node)
    const d = 'area-02/project-0/notes'; const F = fs.readdirSync(P(d)).sort();   // F[0..6] are used below
    await step('mkdir', () => api('mkdir', 'Sorted/Invoices 2024'));
    out.mkdirOnDisk = fs.existsSync(P('Sorted', 'Invoices 2024'));
    await step('renameInPlace', () => api('move', `${d}/${F[0]}`, `${d}/renamed by sift.md`));
    out.renameOnDisk = fs.existsSync(P(d, 'renamed by sift.md')) && !fs.existsSync(P(d, F[0]));
    await step('moveAcrossFolders', () => api('move', `${d}/${F[1]}`, `Sorted/Invoices 2024/${F[1]}`));
    out.moveOnDisk = fs.existsSync(P('Sorted', 'Invoices 2024', F[1])) && !fs.existsSync(P(d, F[1]));
    const before = fs.statSync(P(d, F[2]));
    await step('moveByCopyFallback', () => api('move', `${d}/${F[2]}`, `Sorted/Invoices 2024/${F[2]}`, true));
    const after = fs.existsSync(P('Sorted', 'Invoices 2024', F[2])) ? fs.statSync(P('Sorted', 'Invoices 2024', F[2])) : null;
    out.copyFallbackOnDisk = { moved: !!after && !fs.existsSync(P(d, F[2])), sameSize: after?.size === before.size, mtimePreserved: after ? Math.abs(after.mtimeMs - before.mtimeMs) < 1000 : null };
    await step('moveCollision', () => api('move', `${d}/${F[3]}`, `Sorted/Invoices 2024/${F[1]}`));       // must not overwrite
    await step('trash', () => api('trash', `${d}/${F[4]}`, 'batch-1'));
    out.trashOnDisk = { inTrash: fs.existsSync(P('_Sift Trash', 'batch-1', d, F[4])), goneFromOrigin: !fs.existsSync(P(d, F[4])) };
    await step('undoTrash', () => api('undo', out.trash));
    out.undoOnDisk = { restored: fs.existsSync(P(d, F[4])), goneFromTrash: !fs.existsSync(P('_Sift Trash', 'batch-1', d, F[4])) };
    await step('trashAgain', () => api('trash', `${d}/${F[5]}`, 'batch-2'));
    await step('scanSkipsTrash', async () => (await api('scan', false)).files);
    await step('emptyTrash', () => api('emptyTrash'));
    out.trashGone = !fs.existsSync(P('_Sift Trash'));
    await step('moveDirectory', () => api('moveDir', 'Sorted', 'Sorted-renamed'));
    await step('hardDelete', () => api('removeFile', `${d}/${F[6]}`));
    out.hardDeleteOnDisk = !fs.existsSync(P(d, F[6]));

    // ---- persist the handle, reload, and see what is left of the permission
    await step('saveHandle', () => api('save'));
    await load();
    await step('loadHandleAfterReload', () => api('load'));
    await step('scanAfterReloadWithoutPrompt', async () => { const r = await api('scan', true, 32); return { files: r.files, ms: r.ms }; });
    await step('readFileAfterReload', async () => (await api('readText', 'area-03/project-0/notes/' + nth('area-03/project-0/notes', 0))).slice(0, 30));

    // ---- fallback C: legacy Entry API (what Firefox/Safari get from a drop) - simulated by hiding getAsFileSystemHandle
    await load();
    await page.evaluate(() => { delete DataTransferItem.prototype.getAsFileSystemHandle; });
    await step('dropLegacyEntries', () => cdpDrop(tree));
    await step('copyDroppedIntoOpfs', () => api('copyToOpfs', 'drop', 2000));
  }
  // ---- fallback B: <input type=file webkitdirectory>
  await load();
  await step('inputWebkitdirectory', async () => { const t = Date.now(); await page.setInputFiles('#dir', tree); await page.waitForFunction(() => window.__input, null, { timeout: 300000 }); return { ...(await page.evaluate(() => window.__input)), totalMs: Date.now() - t }; });
  await step('inputReadable', () => api('inputReadable'));
  await step('copyInputIntoOpfs', () => api('copyToOpfs', 'input', 2000));
} catch (e) { out.error = String(e && e.stack || e); }
out.pageErrors = errors;
await ctx.close(); await browser.close().catch(() => {}); srv.stop();
save(`fs-${which}.json`, out);
console.log(JSON.stringify(out, null, 1));
