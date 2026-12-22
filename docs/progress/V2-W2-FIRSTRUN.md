# V2 W2-FIRSTRUN: splash, Welcome, Home, drop anywhere

Status: done. CI run 50982723022 (7f59124): all v2-firstrun and sheets-welcome specs, web-e2e, network audit, mac-e2e
and units green; 28 `firstrun` screenshots checked. That run's `web` job is red on 12 specs outside this package
(sw.spec, main-flow keys, labels, photos, v2-preview, v2-results, v2-search, v2-shell). After it only the step 2 progress text
changed (the size is no longer said twice).

## What exists
- **Splash** (`index.html`, `boot.js`, `css/welcome.css`): 64 px mark, one text line, indeterminate bar. `boot.js`
  writes the first-install line itself; `onPhase` is gone (app.js still passes it, harmlessly).
- **Welcome** (`views/welcome.js`): 1 folder + one helper switch, 2 a switch per feature (only when more than one
  helper is on offer and the switch was not turned off by hand), 3 "Here's what Sift is doing" (4 to 8 s, from `queue`).
  Switches come from `listModels` (`feature`, `bundle`, `role`), start with explicit ids (Mac: `['bundle']`).
- **Home** (`views/home.js`): first-run card → All set, examples (B1), four story shelves, Browse, Saved searches, Tags,
  Tidy up, Folders. Sections keep their elements; `visibleShelves` and `stableOrder` are the no-reflow rules.
- **homedata.js** owns `firstRun` too and exports the pure helpers `queueIdle`, `firstRunStages`, `firstRunCounts`,
  `examplesVisible`. Two localStorage keys: `sift.firstRunDone`, `sift.searches` (a number; no query text).
- **Drop anywhere** (`views/dropzone.js`): overlay, `sourcesFromDrop` / `droppedPaths` → `addSources`.

## Decisions
- Captions of screenshots show only the label of a line that holds a secret ("WiFi Password"), because Home is on
  screen when other people look too.
- Shelf captions and suggested names are looked up on their own search channels, at most every 5 s while busy.
- A folder inside an added folder counts as "already included" when dropped or picked outside the Mac Start flow.
- `sourcesFromDrop` reads loose files before its first await (a DataTransfer is empty after the event).

## Requests
- W2-RESULTS: `showExamples` in `home.js` is unused now; drop its test in `tests/web/ui/main-units.spec.mjs`, then the
  export can go.
- `ui/app.js`: remove the unused `onPhase` callback passed to `setupServiceWorker`.
- `ui/base.css`: `.splash` can move to `css/welcome.css` (its extra rules are there already).
- W2-SEARCH: `history.replaceState` in `_search.js` counts as a second `framenavigated`, so
  `tests/web/engine/sw.spec.mjs:269` ("blocked sessionStorage") sees two navigations (no reload happened).
- W2-MEANING: in web-e2e (fsa) one `embed` task stayed blocked on `needs_model:potion-base-8M` although the model was
  ready, so the queue never got idle (15 min timeout): the unblock on "model ready" can miss a task blocked just then.
