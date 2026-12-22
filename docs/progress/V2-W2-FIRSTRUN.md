# V2 W2-FIRSTRUN: splash, Welcome, Home, drop anywhere

Status: built; the last fix is being confirmed in CI. Run 50999791792 (ff23f9a, contains 1376938): one spec of this package failed
("Home shelves": a date in front of a masked name was dropped), fixed after it; all others passed, and so did web-e2e,
mac-e2e, network audit and units. Also red there: v2-shell "inspector: hidden until a file is focused" (not this
package). Screenshots of 1376938: run 50998579553, 28 `firstrun` pictures; the first-run card stays at the same place.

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
- No text on Home shows a secret, because Home is on screen when other people look too: captions, smart titles, suggested
  names and quotes keep only the label ("WiFi Password", `maskSecret` / `maskName`). The rename preview shows the full
  name. Names the user gave are left alone. The thumbnail is not masked: a picture with large text can still be read.
- The Helpers card (`helpers.js`) is hidden while the first-run card reads (`home.css`): its coming and going moved the
  page. The first-run card says that helpers are downloading; the card is back once everything is read.
- First index: the story shelves are decided together (`comingShelves`), when every folder is listed, `home` was read
  after that (`homeReadAt`) and text in pictures is queued. Before that only Recently added shows.
- A "Things you said" card opens the preview and plays from the quoted sentence (`playFrom`; no hook in W2-PREVIEW).
- The first-run card counts "audio files" (recordings and music), so it does not contradict Recordings in the sidebar.
- Card widths: 120 x 90 in Recently added; 140 (screenshots), 160 (names) and 180 px (quotes) elsewhere, all 90 px high,
  because file names and sentences cannot be read at 120 px.
- Shelf captions and suggested names are looked up on their own search channels, at most every 5 s while busy.
- A folder inside an added folder counts as "already included" when dropped or picked outside the Mac Start flow.
- `sourcesFromDrop` reads loose files before its first await (a DataTransfer is empty after the event).

## Requests
- W2-RESULTS: `showExamples` in `home.js` is unused now; drop its test in `tests/web/ui/main-units.spec.mjs`, then the
  export can go.
- `site/app/app.js` line 20: remove the unused `onPhase` callback passed to `setupServiceWorker`.
- `ui/base.css`: `.splash` can move to `css/welcome.css` (its extra rules are there already).
- W2-SEARCH: `history.replaceState` in `_search.js` counts as a second `framenavigated`, so
  `tests/web/engine/sw.spec.mjs:269` ("blocked sessionStorage") sees two navigations (no reload happened).
- W2-MEANING: in web-e2e (fsa) one `embed` task stayed blocked on `needs_model:potion-base-8M` although the model was
  ready, so the queue never got idle (15 min timeout): the unblock on "model ready" can miss a task blocked just then.
