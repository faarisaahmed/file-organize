# V2 W2-FIRSTRUN: splash, Welcome, Home, drop anywhere

Status: built; CI check and screenshots pending.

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
