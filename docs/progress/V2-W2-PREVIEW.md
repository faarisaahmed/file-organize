# V2 W2-PREVIEW: inspector and Quick Look

Spec: docs/V2-PLAN.md §3.5.8, §3.5.9, §4.4 (.mov). Status: done.

## Done
- `ui/views/preview.js`: header (kind tile, title, Open/Download, star, more), meta line, **Why it matched** card
  first (3 rows, "+N more", snippet centred on the match, the source line for code), media, rename suggestion, facts
  grid, tags, duplicates, "All text". Crossfade on file change. Several files: `preview/_multi.js`.
- `preview/_inspector.js`: pure helpers shared by the inspector and Quick Look.
- Kind modules: outline boxes that draw once; PDF page with a floating pager and hit boxes from the text layer
  (`preview/_pdfboxes.js`, a worker with the page's CSP; browser engine only); code well with `--syn-*` colours;
  custom audio player with match ticks; timeline; video always mounted (the "can't play" note comes with the
  element's `error` event); 128 x 72 moments.
- `ui/views/quicklook.js`: modal, largest fit, arrows, Space/Esc, focus trap and restore, zoom from the thumbnail.
  The Mac app keeps the native Quick Look.
- Tests: `tests/js/ui/v2-preview.test.mjs`, `tests/web/ui/v2-preview.spec.mjs`, `tests/web/ui/main-preview.spec.mjs`
  (updated for v2). Screenshots: `tests/e2e/shots/preview.mjs` (`-f sets=preview`).

## Requests
- Engine (web): a public method that hands the UI a file's Blob. `preview/pdf.js` uses the private `_call('_original')`
  behind a type check to feed the text-layer worker.
- W3-MAC: digital PDFs carry no word boxes in the index and the Mac server does not serve `vendor/`, so the Mac app
  shows the matching page without outlines. Boxes in `matches()` for digital PDFs would be drawn as they are.

## CI
- Run 50999791792 (commit ff23f9a, all jobs + `sets=preview`): every preview and Quick Look spec passes; lint, unit,
  build, mac-e2e, web-e2e, network-audit and screenshots green; 29 screenshots, no console errors, no outside requests.
- The `web` job of that run has two failures outside this package: `v2-shell.spec.mjs` "inspector: hidden until a file
  is focused" (expects the pane closed after a search; W2-SEARCH now previews the first result) and
  `v2-firstrun.spec.mjs` "Home shelves" (caption without the secret).
- After that run only two small edits: code matches on one line share a row in "Why it matched"; the Tab guards of
  Quick Look are no longer `aria-hidden`.

## Left
- Presentations show their text with "# Slide n" headings as indexed; browsers have no slide renderer for a cover.
