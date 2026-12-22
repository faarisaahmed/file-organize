# V2 W2-FIRSTRUN: splash, Welcome, Home, drop anywhere

Status: done, review fixes included. CI run 51052212556 (7669d00, contains fb3987e): all 38 specs of this package pass
(11 sheets-welcome, 27 v2-firstrun), none flaky. That `web` job is red on one spec of another package (ml/photos.spec 42).
mac-e2e passed on c60ac9a (run 51040208778). Screenshots: run 50998579553 (1376938), 28 `firstrun` pictures. There are no pictures of the Mac
engine; it is covered by specs and mac-e2e.

## Review fixes
- The sample library (?demo) no longer writes or reads `sift.searches` / `sift.firstRunDone` (same origin as the real
  app); its count lives in memory. The first real folder starts the count again, so a count left over from an earlier
  visit does not hide "All set" and its examples.
- `addSources` goes on after a folder that fails and returns `failed`; it throws only when nothing was added. Welcome,
  Home and the drop overlay name the folders that failed (`failedText`).
- A drop in ?demo shows only the engine's own notice (`saidByDemo`).
- dropzone: a drag from a card that was rebuilt meanwhile no longer blocks the next real drop.
- Specs: demo searches then a real first session, a left-over count, partial failures (browser and Mac), the drop in
  ?demo, the rebuilt card, directory handles in `sourcesFromDrop`, and the splash text during a real service worker install.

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
