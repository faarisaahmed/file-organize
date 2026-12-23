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
- 51161771272 (79563ed): network-audit red, because it reads the three landing links in a fixed order. The page now has them in that
  order (the primary button is on the right, on top on phones); the audit is unchanged.
- 51164623262 (436b9e0; browsers on Linux, pictures on a Mac): lint, unit-js, build, network-audit (with the CSP audit), web-e2e and
  screenshots green, no failed scene, console error, foreign request or sideways scrolling at 390 and 768 px. `web` was red in the
  first attempt (`speech.spec.mjs` "only whisper-tiny.en", W3-SPEECH) and green in the second.
- mac-e2e is green in the second attempt of 51164623262. unit-py got no Mac there; see 51212565774. `tests/audit` in Python passes locally.
- Mac runners were scarce: several tries were dropped by GitHub before one started.

- All pictures up to 51164623262 showed the old app icon (4b812b4 changed it).
- 51200556802 (5ee7aed, every set): the pictures with the new icon. Its one error was this package's own check ("rental contract"
  ends in closest matches while the broken test files are there); that check now holds only for `sets=landing,final`. Set
  `landing`: no failed scene, no foreign request, 0 px sideways scroll.
- 51220078025 (528ca52, `landing,final`): **all pictures in the repository come from it.** New icon, no broken files, "rental
  contract" and "dalmatian by the sea" as real hits. No failed scene, console error or foreign request; 0 px sideways scroll.
  GitHub dropped three tries before it (no free Mac).
- 51212565774 (9b9e635, the last commit with code): unit-py, mac-e2e, lint, unit-js, build, network-audit (with the CSP audit), web
  and web-e2e are green. Its screenshots job got no Mac; 51220078025 stands in for it. In 51213013938 (same commit) `web` is red
  on `speech.spec.mjs:754` only, a spec that fails now and then (W3-SPEECH).
- 51223500992 (9ebb3e5, this package's last change to the site): lint, unit-js, unit-py, build, network-audit, web (one flaky: `speech.spec.mjs:754`) and
  web-e2e green; mac-e2e got no Mac (green on 9b9e635; only the landing page, its test, README and pictures changed since). 51223514125: the
  landing page with the Windows text, light, dark and 390 px, no error.
- Live audit: red in 51180539254 and 51191433114 (service worker, before cc15afd was deployed); green in 51199153603 and, after the
  deploy of cfd2451, in 51216073336. The final pictures need one more deploy.

## Decisions
- The Windows texts of plan §11 are in the README ("Use it on Windows") and on the landing page, under the comparison.
- The rename sheet says "Rename N files" in the sample library too; the list carries the note "Sample library: only this list
  changes" and History says "Rename N sample files". The brief had "sample" in the sheet's title; the title belongs to
  `views/organize.js`, which is shared with the real library.
- README pictures leave out the three test files that are broken on purpose and IMG_2204 (request 2 below), but only when the run
  has no other set over the fixtures. A README search that ends in "Closest matches" fails its scene.

## Requests
1. `.github/workflows/ci.yml`: `runs-on: ${{ inputs.mac_runner || 'macos-15' }}` for the `screenshots` job, as unit-py and mac-e2e have.
2. Smart titles (`core/smarttitle`, both ports): a photo without text can get noise from Tesseract as its title (the CC0 mountain photo
   IMG_2204 becomes "2 s uxt Btn tick ee witout ves"). A line needs a confidence or a share of real words before it is a title.
3. `ui/views/home.js`: in the sample library the card says "Examples from your own files"; with `engine.info.demo` it should say
   "Examples from the sample files".
4. `ui/views/results.js`/`search_flow`: "dog on a beach" shows "Remove dog" although a photo is labelled "dog": `missing` does not count labels.
