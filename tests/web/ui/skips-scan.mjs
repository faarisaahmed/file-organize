// A made-up code workspace for the code-folder screens (skips.spec.mjs and the screenshot set tests/e2e/shots/skips.mjs):
// what scanPreview and rootSkipSummary answer for it, and how to put it behind the sample-files engine (?demo).
const PROJECTS = [['work-app', 'node', 'main', 8210, 'typescript'], ['client-sites/My Shop', 'php', null, 2877, 'php'], ['game-prototype', 'godot', 'levels', 914, 'gdscript'],
  ['thesis', 'python', 'main', 402, 'python'], ['work-app/packages/ui', 'node', null, 388, 'typescript', 'work-app']];
export const TOP = [['old-backup', 120400, 0, null], ['work-app', 48210, 34, 'node'], ['client-sites', 21877, 12, null], ['game-prototype', 9120, 6, 'godot'], ['thesis', 842, 1, 'python'], ['notes', 61, 0, null]];
export const SCAN = {
  preview: { files: 200514, looseFiles: 4, threshold: 50000, maxFiles: 100000, skipped: { files: 812430, folders: 1204, uncounted: 0 },
    folders: TOP.map(([rel, files, skippedFolders, kind]) => ({ rel, name: rel, files, skippedFolders, exclude: `${rel}/**`, project: kind ? rel : null, kind })) },
  summary: { included: { files: 12650, namesOnly: 12 }, skipped: { files: 640000, folders: 1204, uncounted: 300 }, canCount: true,
    byReason: [{ reason: 'deps', files: 601200, folders: 310, uncounted: 300 }, { reason: 'gitignore', files: 30100, folders: 220, uncounted: 0 },
      { reason: 'build-ambiguous', files: 8600, folders: 41, uncounted: 0 }, { reason: 'vcs', files: 100, folders: 30, uncounted: 0 }, { reason: 'excluded', files: 0, folders: 1, uncounted: 0 }],
    topSkipped: [
      { rel: 'work-app/node_modules', reason: 'deps', files: 401200, direct: false, project: 'work-app', include: 'work-app/node_modules' },
      { rel: 'client-sites/My Shop/vendor', reason: 'deps', files: 52040, direct: false, project: 'client-sites/My Shop', include: 'client-sites/My Shop/vendor' },
      { rel: 'data', reason: 'gitignore', files: 18000, direct: false, project: null, include: '/data', source: '.gitignore', line: 3, pattern: '/data/' },
      { rel: 'work-app/vendor', reason: 'build-ambiguous', files: 812, direct: false, project: 'work-app', include: 'work-app/vendor' },
      { rel: 'work-app/.git', reason: 'vcs', files: 100, direct: false, project: 'work-app', include: null },
      { rel: 'thesis', reason: 'gitignore', files: 9, direct: true, project: 'thesis', include: 'thesis/*', source: 'thesis/.gitignore', line: 1, pattern: '*.aux' },
      { rel: 'old-backup', reason: 'excluded', files: null, direct: false, project: null, include: null }],
    topIncluded: [{ rel: 'work-app', files: 8210, exclude: 'work-app/**' }, { rel: 'client-sites/shop', files: 2877, exclude: 'client-sites/shop' }, { rel: 'game-prototype', files: 914, exclude: 'game-prototype/**' }],
    projects: PROJECTS.map(([root, kind, branch, files, lang, parent = null]) => ({ root, name: root.slice(root.lastIndexOf('/') + 1), kind, kinds: [kind], branch, parent, files, langs: [lang] })) },
};
/** The same summary with every file counted. */
export const counted = (scan = SCAN) => ({ ...scan, summary: { ...scan.summary, skipped: { files: 640900, folders: 1204, uncounted: 0 }, byReason: scan.summary.byReason.map((x) => ({ ...x, uncounted: 0, files: x.reason === 'deps' ? x.files + 900 : x.files })) } });
export const LARGE = { state: 'needs_attention', attention: { reason: 'large_folder', files: 200514 } };

/** In the page: the one folder of the engine becomes this code folder. `root` = patch of its Root, `calls` records engine calls in __calls. */
export async function useScan(page, root = {}, scan = SCAN) {
  await page.evaluate(([o, s]) => {
    const e = __sift.engine;
    if (!globalThis.__calls) {
      globalThis.__calls = [];
      for (const m of ['rescan', 'setRootSettings', 'rootSkipSummary', 'scanPreview']) {
        const f = e[m].bind(e);
        e[m] = (...a) => { __calls.push([m, ...a]); return f(...a); };
      }
    }
    Object.assign(e.state.roots[0], { name: 'Code', lastScanAt: (e.state.roots[0].lastScanAt || 1) + 1, ...o });
    e.state.scans = { [e.state.roots[0].id]: s };
    e.emit('roots', JSON.parse(JSON.stringify(e.state.roots)));
  }, [root, scan]);
}
/** One more state of that folder, as the engine would send it. */
export const setRoot = (page, root) => page.evaluate((o) => {
  const e = __sift.engine;
  Object.assign(e.state.roots[0], o);
  e.emit('roots', JSON.parse(JSON.stringify(e.state.roots)));
}, root);
