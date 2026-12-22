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

- **Landing page** (`site/index.html`, `landing.css`, `assets/landing/`): no script, the strict policy as before; hero with a search
  field that types by itself (CSS), the sample library in a Mac window, seven features with 2x pictures, privacy, comparison, Mac
  steps in a closed box. `privacy.html` and README list the helpers with sizes and licences (a test compares the page with
  `models-web.json`). v1 pictures and `tests/web/preview/shoot-demo.mjs` are gone.

## CI
- 51118489946 (690ec70, Linux browsers): all seven `v2-demo` specs green; its red specs are `v2-mac-caps` (W3-MAC).
- 51119261189, 51124989812 (draft branch, since deleted; sets `landing` and `final`): no failed scene, console error, foreign request or
  sideways scrolling at 390 and 768 px. The pictures in the repository come from 51124989812. Mac runners were scarce: several tries were
  dropped by GitHub before one started.

## Requests
1. `.github/workflows/ci.yml`: `runs-on: ${{ inputs.mac_runner || 'macos-15' }}` for the `screenshots` job, as unit-py and mac-e2e have.
2. Smart titles (`core/smarttitle`, both ports): a photo without text can get noise from Tesseract as its title (the CC0 mountain photo
   IMG_2204 becomes "2 s uxt Btn tick ee witout ves"). A line needs a confidence or a share of real words before it is a title.
3. `ui/views/home.js`: in the sample library the card says "Examples from your own files"; with `engine.info.demo` it should say
   "Examples from the sample files".
4. `ui/views/results.js`/`search_flow`: "dog on a beach" shows "Remove dog" although a photo is labelled "dog": `missing` does not count labels.
