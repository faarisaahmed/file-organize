// Screenshot set `shell` (docs/V2-PLAN.md §10, §11.2 W1-SHELL): the v2 app shell over the real fixture library.
// Home with the translucent sidebar (light and dark), the sidebar collapsed, results with the inspector closed and
// open, the right-click menu, a tag's sidebar menu, the 900 px drawer, a 390 px phone, and the design-system sheet
// (all icon glyphs, the app mark, the component kit, kind tiles) from tests/e2e/shots/assets/icon-sheet.html.
// Owner: W1-SHELL. CI only: gh workflow run ci.yml --ref main -f sets=shell -f shots_only=true
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const set = { name: 'shell', needs: 'fixtures', viewport: { width: 1440, height: 900 }, scale: 1 };

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../../..');
const UI = path.join(ROOT, 'site/app/ui');

async function sidebarRow(t, key) {
  const row = t.page.locator(`#view-sidebar .sb-row[data-key="${key}"]`).first();
  await row.click();
  await t.page.waitForTimeout(1200);
}

export async function run(t) {
  const { page } = t;
  await t.step('home', async () => {
    await t.closeAll();
    await sidebarRow(t, 'home');
    await page.waitForTimeout(800);
    await t.shoot('home-sidebar');
  });

  await t.step('sidebar-collapsed', async () => {
    await page.locator('#view-sidebar .sb-toggle').click();
    await page.waitForTimeout(700);
    await t.shoot('home-sidebar-collapsed', { themes: ['light'] });
    await page.locator('#sidebar-toggle').click();
    await page.waitForTimeout(700);
  });

  await t.step('languages-open', async () => {
    const disc = page.locator('#view-sidebar .sb-disclose').first();
    if (await disc.count()) {
      if ((await disc.getAttribute('aria-expanded')) !== 'true') await disc.click();
      await page.waitForTimeout(400);
    }
  });

  await t.step('results-pane-closed', async () => {
    await sidebarRow(t, 'type:documents');
    await page.evaluate(() => globalThis.__sift.store.set({ previewId: null }));
    await t.waitThumbs();
    await t.shoot('results-pane-closed');
  });

  await t.step('results-pane-open', async () => {
    await page.locator('#results-list [role=option]').first().click();
    await page.locator('.pv-loading').first().waitFor({ state: 'detached', timeout: 30000 }).catch(() => {});
    await page.waitForTimeout(1500);
    await t.shoot('results-pane-open');
  });

  await t.step('photos-grid', async () => {
    await sidebarRow(t, 'type:photos');
    await page.evaluate(() => globalThis.__sift.store.set({ previewId: null }));
    await t.waitThumbs();
    await t.shoot('photos', { themes: ['dark'] });
  });

  await t.step('context-menu', async () => {
    await sidebarRow(t, 'type:code');
    const row = page.locator('#results-list [role=option]').first();
    const box = await row.boundingBox();
    await page.mouse.click(box.x + 120, box.y + box.height / 2, { button: 'right' });
    await page.locator('.ctx-menu').waitFor({ timeout: 5000 });
    await t.shoot('context-menu', { themes: ['light'] });
    await page.keyboard.press('Escape');
  });

  await t.step('tag-menu', async () => {
    // give two files a tag so the Tags section exists, then open its ⋯ menu
    await page.evaluate(async () => {
      const { engine } = globalThis.__sift;
      const r = await engine.search('type:documents');
      const ids = r.hits.slice(0, 2).map((h) => h.id);
      if (ids.length) await engine.tagFiles(ids, ['receipts']);
      const s = await engine.listSaved();
      if (!s.some((x) => x.name === 'Invoices')) await engine.saveSearch('Invoices', 'invoice');
    });
    await page.waitForTimeout(3000);
    await sidebarRow(t, 'home');
    const item = page.locator('#view-sidebar .sb-item.has-more').first();
    await item.hover();
    await item.locator('.sb-more').click();
    await page.locator('.sb-menu').waitFor({ timeout: 5000 });
    await t.shoot('sidebar-tag-menu', { themes: ['light'] });
    await page.keyboard.press('Escape');
    await t.shoot('sidebar-with-tags');
  });

  await t.step('drawer-900', async () => {
    await t.closeAll();
    await t.setViewport(900, 800);
    await page.waitForTimeout(600);
    await t.shoot('narrow-900', { themes: ['light'] });
    await page.locator('#sidebar-toggle').click();
    await page.waitForTimeout(700);
    await t.shoot('drawer-900');
    await page.keyboard.press('Escape');
    await page.waitForTimeout(500);
  });

  await t.step('phone-390', async () => {
    await t.setViewport(390, 844);
    await page.waitForTimeout(600);
    await t.shoot('phone-home');
    await page.locator('#sidebar-toggle').click();
    await page.waitForTimeout(700);
    await t.shoot('phone-drawer', { themes: ['light'] });
    await page.keyboard.press('Escape');
    await page.waitForTimeout(400);
  });
  await t.setViewport(set.viewport.width, set.viewport.height);

  await t.step('design-sheet', async () => {
    const p = await t.newPage();
    await p.setViewportSize({ width: 1280, height: 1500 });
    await p.setContent(await designSheet(), { waitUntil: 'load' });
    await p.waitForTimeout(300);
    await t.shoot('design-system', { page: p, fullPage: true });
    await p.close();
  });
}

// ------------------------------------------------------------------ design-system sheet
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const ic = (name, cls = 'icon') => `<svg class="${cls}" width="16" height="16" aria-hidden="true"><use href="#i-${name}"/></svg>`;

export async function designSheet() {
  const read = (rel) => readFileSync(path.join(ROOT, rel), 'utf8');
  const css = ['site/app/ui/tokens.css', 'site/app/ui/base.css', 'site/app/ui/css/components.css'].map(read).join('\n');
  const sprite = read('site/app/ui/icons.svg').replace(/<!--[\s\S]*?-->/g, '').replace('<svg ', '<svg class="icon-sprite" ');
  const mark = 'data:image/svg+xml;base64,' + Buffer.from(read('site/app/icons/icon.svg')).toString('base64');
  const { ICON_NAMES } = await import(path.join(UI, 'dom.js'));
  const { tintOf, iconOf, badgeOf } = await import(path.join(UI, 'kinds.js'));

  const glyphs = ICON_NAMES.map((n) => `<div class="glyph">${ic(n, 'icon big')}${ic(n)}<span>${esc(n)}</span></div>`).join('');
  const tile = (hit, size) => {
    const b = badgeOf(hit);
    const sc = [16, 28, 32, 44].includes(size) ? `s${size}` : 'sxl';
    const style = sc === 'sxl' ? ` style="width:${size}px;height:${size}px"` : '';
    const inner = b && b.kind === 'lang' ? `<span class="kt-lang">${esc(b.text)}</span>` : ic(iconOf(hit));
    const ext = b && b.kind === 'ext' && size >= 32 ? `<span class="kt-ext">${esc(b.text)}</span>` : '';
    return `<span class="kind-tile cont k-${tintOf(hit)} ${sc}${ext ? ' has-ext' : ''}"${style}>${inner}${ext}</span>`;
  };
  const samples = [
    { kind: 'image', ext: 'jpg' }, { kind: 'video', ext: 'mov' }, { kind: 'audio', ext: 'm4a' }, { kind: 'document', ext: 'docx' },
    { kind: 'pdf', ext: 'pdf' }, { kind: 'spreadsheet', ext: 'xlsx' }, { kind: 'presentation', ext: 'key' },
    { kind: 'code', ext: 'py', lang: 'python' }, { kind: 'code', ext: 'ts', lang: 'typescript' }, { kind: 'code', ext: 'cpp', lang: 'cpp' },
    { kind: 'code', ext: 'cs', lang: 'csharp' }, { kind: 'code', ext: '', lang: 'shell' }, { kind: 'archive', ext: 'zip' },
    { kind: 'email', ext: 'eml' }, { kind: 'ebook', ext: 'epub' }, { kind: 'document', ext: 'html' },
  ];
  const tiles = (size) => samples.map((s) => `<figure>${tile(s, size)}<figcaption>${esc(s.lang || s.ext || s.kind)}</figcaption></figure>`).join('');
  const sw = (v) => `<div class="sw" style="background:var(${v})">${esc(v.replace('--', ''))}</div>`;

  const body = `
<div class="head"><img src="${mark}" alt=""><div><h1>Sift design system</h1>
<p class="lede">Tokens, component kit, ${ICON_NAMES.length} glyphs and kind tiles, rendered from the shipped CSS and sprite.</p></div></div>
<div class="marks">${[64, 40, 20, 16].map((s) => `<figure><img src="${mark}" width="${s}" height="${s}" alt="">${s}px</figure>`).join('')}</div>
<h2>Icons</h2><div class="glyphs">${glyphs}</div>
<h2>Kind tiles</h2>
<div class="tiles">${tiles(44)}</div><div class="tiles">${tiles(28)}</div><div class="tiles">${tiles(72)}</div>
<h2>Controls</h2>
<div class="cols">
 <div class="row">
  <button class="btn primary">Choose a folder</button><button class="btn">Cancel</button><button class="btn ghost">${ic('plus')}Add tag</button>
  <button class="btn danger">Delete</button><button class="btn sm">Small</button><button class="btn lg primary">Large</button>
  <button class="icon-btn" aria-label="x">${ic('gear')}</button><button class="icon-btn" aria-label="x">${ic('sidebar')}</button>
  <button class="icon-btn" aria-label="x">${ic('more')}</button>
 </div>
 <div class="row">
  <button class="chip">${ic('photo')}Photos <span class="chip-count">312</span></button><button class="chip on">Type: PDFs</button>
  <span class="chip dashed">${ic('plus')}pets</span><span class="badge">+3</span><span class="badge accent">3 new</span>
  <span class="kbd">⌘K</span><span class="kbd">Space</span>
  <div class="seg"><button aria-pressed="true">${ic('list')}</button><button>${ic('grid')}</button></div>
 </div>
 <div class="row">
  <input class="switch" type="checkbox" checked aria-label="on"><input class="switch" type="checkbox" aria-label="off">
  <input class="check" type="checkbox" checked aria-label="on"><input class="check" type="checkbox" aria-label="off">
  <input class="field" placeholder="Search inside your files" aria-label="field">
  <div class="progress" aria-valuenow="60"><span style="width:60%"></span></div>
 </div>
</div>
<h2>Surfaces</h2>
<div class="cols">
 <div class="menu demo" role="menu">
  <button class="menu-item">${ic('open')}<span>Open</span></button>
  <button class="menu-item active">${ic('eye')}<span>Quick Look</span><span class="menu-key">Space</span></button>
  <div class="menu-sep"></div>
  <button class="menu-item">${ic('tag')}<span>Tag…</span><span class="menu-key">T</span></button>
  <button class="menu-item danger">${ic('trash')}<span>Move to Trash</span></button>
 </div>
 <div class="card cont"><p class="section-title">Why it matched</p><p class="lede">Text in photo · <mark>wifi password</mark>: lighthouse4821</p>
  <p class="side-label">Saved searches</p><div class="skeleton">skeleton</div></div>
 <div class="empty"><div class="empty-icon">${ic('search')}</div><p class="empty-title">No file has all these words</p>
  <p class="empty-text">Closest matches are below. Remove a word to widen the search.</p>
  <div class="empty-actions"><button class="btn">Remove “plumber”</button></div></div>
</div>
<h2>Colour</h2>
<div class="swatches">${['--bg-window', '--bg-sidebar-solid', '--bg', '--bg-pane', '--bg-sunk', '--bg-raised', '--material-solid',
    '--accent', '--accent-fill', '--mark', '--warn', '--danger', '--ok', '--k-photo', '--k-video', '--k-audio', '--k-doc',
    '--k-pdf', '--k-sheet', '--k-slides', '--k-code', '--k-archive', '--k-email'].map(sw).join('')}</div>`;
  return read('tests/e2e/shots/assets/icon-sheet.html').replace('/*{{CSS}}*/', css).replace('{{SPRITE}}', sprite).replace('{{BODY}}', body);
}
