# V2 W3-SHOWCASE: sample library, landing page, README, privacy page, SPEC amendments

Brief: docs/V2-PLAN.md §4.1 (B2-B4), §11.4 W3-SHOWCASE, §12.

## Done
- **Sample library** (`site/app/engine/demo-engine.js`): new drawn pictures (photos, pages, screens; text sits in its box), every
  Home field (types, languages, recently added, saved searches with "new"), no failed file, meaning and "Looks like" hits (a table
  of related words stands in for the models), closest matches, four sort orders. Organize works on the in-memory list: rename by
  `items` (B2), move with the shapes the UI sends, duplicates, Trash, Undo and Redo.
- **Toolbar** (`views/topbar.js`): chip "Sample library · Use my own files" instead of the banner (on a phone in the ⋯ menu); the
  placeholder goes through the sample library's own searches.
- **SPEC** (§12 of the plan): a quoted "v2" paragraph on top of every amended section; release checklist.
- Tests: `tests/js/preview/demo-engine.test.mjs`, `tests/web/ui/v2-demo.spec.mjs`, `tests/audit/landing.test.mjs`.
- Screenshot sets `landing` (2x, sample library and the landing page) and `final` (strict, README).
  `docs/screenshots/make_images.py` makes the WebP files and writes their sizes into `site/index.html`.

## Left
- Pictures from the CI run, then the landing page, README and privacy page with them.
