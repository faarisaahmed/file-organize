# PREVIEW – interim preview deploy: progress

Goal: let people SEE the product now, before the real browser engine (P07–P10) and the gated Pages pipeline
(P15) are finished. The shared UI (P11, P12) runs on a `DemoEngine` over built-in sample files.

Live: https://faarisaahmed.github.io/file-organize/app/?demo (the site root sends visitors there while P15's
landing page does not exist).

## Files owned by this package

| Path | What |
|---|---|
| `site/app/engine/demo-engine.js` | `DemoEngine`: the full §6.2 interface over ~55 sample files; in-memory search; SVG thumbnails / pages / frames drawn from the sample text; the "Preview with sample files" banner |
| `.github/workflows/pages.yml` | **interim** Pages deploy (push to main + manual dispatch). **P15 replaces it** with the gated workflow of §13.5 |
| `tests/js/preview/demo-engine.test.mjs` | node unit tests (16) |
| `tests/web/preview/shoot-demo.mjs` | Playwright script: opens the demo (live or local), checks console errors + third-party requests, runs the showcase searches, writes the screenshots |
| `docs/screenshots/preview-*.png` | screenshots of the live preview (1440×900, light and dark) |
| `docs/progress/PREVIEW.md` | this file |

## Done

- `DemoEngine` implements every `RPC_METHODS` + `PAGE_METHODS` name. Sample library: badly named photos,
  screenshots, scans, PDFs, docs, voice memos, podcasts, screen recordings, code in 9 languages, archives. Each
  has the data the real pipeline would produce: smart titles, OCR lines with boxes, transcript segments with
  times, on-screen video text with times and boxes, code symbols with lines, labels, categories, tags, one
  duplicate pair, one password-protected PDF (shows "1 couldn't be read").
- Search really runs in the page: AND of words (prefixes, simple plural/-ing/-ed variants, identifiers like
  `parse_invoice` ↔ "parse invoice"), `"phrases"`, `-exclusions`, field prefixes (`said:`, `name:`, `ocr:`,
  `symbol:`…, with `scope`), filters `type: kind: ext: lang: tag: label: in: is: has: date: before: after:`,
  natural dates (`last week`…, via `core/dates.js parsePeriod`), typing tier `names`, did-you-mean, facets,
  home shelves/examples, `matches` (nearby hits in one segment grouped), `getText` marks/segments,
  supersession per channel. Why-it-matched picks the place where most query words cluster.
- Nothing from the user's computer: `pickFolders` returns `[]` and shows a toast, `addRoot`, `reveal`,
  `downloadModels`, `exportIndex` refuse with `E_UNSUPPORTED`; nothing is stored; no network (data: URLs only).
  Tags, stars, saved searches and organize (rename/move/trash/dedupe + undo) change only the in-memory list.
- Banner "Preview with sample files - nothing from your computer is used" is inserted by `demo-engine.js` into
  `#view-banners` with the existing `.banner.is-info` classes (CSP-safe: DOM only, no inline styles).
- Interim `pages.yml`: `npm ci --ignore-scripts` → `tools/vendor.mjs` (falls back to a build without vendor if
  that fails) → `tools/build-site.mjs --out dist` → interim `dist/index.html` (meta-refresh + links to
  `app/?demo`, generated only when `site/index.html` does not exist) and `dist/404.html` (only when missing) →
  configure-pages / upload-pages-artifact / deploy-pages (pinned SHAs from §13.5). No model downloads.
- Pages enabled with `build_type=workflow`; deploy runs green (build ~20 s, vendoring included, dist ≈ 40 MB).
- Live verification (Playwright, headless Chromium, 1440×900): the site root lands on `app/?demo`; no console
  errors or warnings, no failed requests, 0 requests to any origin other than faarisaahmed.github.io (data: URLs
  only for images); searches "wifi password" (text in a photo, boxed line), "blue drawer" (said at 2:05),
  "quota exceeded" (on screen at 0:41), "lang:python invoice", "type:photo" (grid) all work.
  Screenshots: `docs/screenshots/preview-0{1..6}-*.png`.

## Wiring change in a P00 file (recorded as required)

`site/app/engine/index.js` (P00), 5 lines:
- `detectEngine`: `?demo` / `&demo` / `#demo` in the page URL (or `opts.location`) → `{engine:'demo', base}`
  before `engine.json` is fetched. Because `app.js` only sets up the service worker for `engine === 'web'`, the
  demo never registers the SW.
- `createEngine`: `c.engine === 'demo'` → dynamic import of `./demo-engine.js`.
Note: `?demo=0` also selects the demo (only the presence of the key is checked); harmless.

## SPEC-GAPs

- SPEC-GAP: the spec has no demo/preview mode. `engineInfo()` returns `engine:'web'` plus `demo:true`
  (extra key) so the UI behaves like the browser app; capabilities are Chromium-like with `offline`,
  `serviceWorker`, `exportIndex`, `autoBackupFile` false.
- SPEC-GAP: the UI has no first-class banner for "demo"; the engine injects one DOM node into the banners slot.
  P12 may want a proper `notice`-style info banner (info notices currently become one-time toasts).
- SPEC-GAP: §13.5 wants `pages.yml` on tags `v*` gated by build + network-audit; this interim one deploys every
  push to main. P15 must replace it.

## Not working yet / known limits

- Audio and video do not play in the preview (`mediaUrl` is null for them: there are no real media files); the
  UI shows "This file can't play here", transcripts, frames and timelines still work.
- "Open copy" shows a toast instead of opening a file.
- `https://faarisaahmed.github.io/file-organize/app/` without `?demo` runs the real browser engine, which is
  still being built by P07–P10 (models are not published by this interim workflow).

## How to run

```sh
node --test tests/js/preview/demo-engine.test.mjs          # unit tests
node tools/dev-server.mjs --root site --port 8765          # then open http://127.0.0.1:8765/file-organize/app/?demo
node tests/web/preview/shoot-demo.mjs 'https://faarisaahmed.github.io/file-organize/app/?demo' docs/screenshots
gh run list --workflow pages.yml                            # deploys
```
