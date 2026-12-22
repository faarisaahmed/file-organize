# V2-W2-SPEED: worker pools, hashing worker, counters, perf job

## Done
- **Perf job** (`ci.yml`, `tests/e2e/perf.mjs`, `tests/e2e/perf/library.mjs`): `gh workflow run ci.yml --ref main -f perf=25k -f shots_only=true`
  (optional `-f perf_base=<full SHA>` measures a second commit). Artifacts `perf-head`, `perf-base`. `perf=5k` installs the photo and
  speech models and reads its library to the end. `perf_runner` picks another machine when no macOS runner is free (`macos-15-intel` is
  several times slower than the others: use it for nothing but itself).
- **Pools** (`scheduler.js` poolSizes): io 4; extract and OCR a third of the cores, 1 to 4; OCR within a quarter of the reported
  memory at 263 MB per worker. One step smaller after a session that raised `crash_recovered`, one step back after a
  clean one (setting row `engine.poolShrink`). One heavy model at a time as before.
- **Render worker** (`extract/client.js`, `interactive: true`): thumbnails, page renders and image sizes asked for by the page.
  A stage's own page renders stay in the bulk pool. Without the option the client behaves as in v1.
- **Hash worker** (`extract/worker.js`): SHA-256 over 8 MB with hash-wasm 4.13.0 (MIT, self-hosted, WebAssembly embedded), JS
  fallback; the quick-hash backfill too.
- **Counters**: SQLite temp tables kept by temp triggers, so rollbacks and cascades count right; full GROUP BY every 30 s
  (every 2 min at most while the user is searching: the count reads every task and would sit between two keystrokes; kept on purpose). No `queue` events while the page is hidden.
- **Claims** read the `tasks_pick` index; v1 sorted the lane's whole queue on every claim. A finished task's slot is refilled in
  the transaction that stores its result. A task's time budget stops while it waits for a worker.
- **Typing** holds OCR, labels, speech and video for 2 s. ORT threads: `ml/tf.js` threadCount already had the rule; tested here.
- **512 px thumbnails** in the browser engine; a request gets the smallest size that is big enough.

## Checks (local, no browser)
- Node specs in tests/web/engine (pools, providers, writer, services, core-fixes, fs, review-web): 99 passed, pools now 25 of 25. `npm run test:js`: 207 passed.
  lint_mutations clean; vendor --check, build-site and its URL scan clean.
- Micro benchmark (Node, sqlite-wasm in memory, stages that do nothing, 12,000 files): 143 -> 738 tasks/s, status 21.5 -> 0.4 ms.
  It measures only the scheduler and the writer, not real reading. The old run was stopped at 60 s, unfinished.

- **After the review**: a stage that a crash fails at once (OCR, labels, speech, video) keeps its slot until its result is stored, so
  a crash fails one file per slot again (spec: writer held, `recover()`; on the old code it finds 5 files instead of 1). Reading runs alongside metadata: after two metadata jobs a waiting
  document goes next (before, no text was searchable until the metadata of all files was read, 13 minutes at 25k).
- **Typing at 25k**: `tuneIndex` (leader.js) gives the index a page cache by memory (32 to 96 MB, 32 after a crash) and the index
  `doc_text_name`: one- and two-letter searches read every name, and without it every page of text with them (5,846 -> 446 pages per
  statement, two statements per key). After a keystroke no lane starts anything for 0.4 s, then the light lanes run one task
  at a time until 2 s have passed.
- Specs go through the leader's own clients: `_pools` (tests only) shows the sizes on a pretended 12-core machine; "thumbnails appear" uses
  the slow-stages fixture and the leader's real client, with every bulk worker taken.

## Perf
v1 = 1ec83df, before = 07e778f (v2 without this work), first = b3f7f3d (this work before the review). One run each; the runners are shared machines.

### 5k files (114 MB), read to the end, Linux, 4 cores (run 51025933572)
| | v1 | af235a7 |
| --- | --- | --- |
| Everything read | 1,032 s (291 files/min) | 504 s (595 files/min) |
| meta / text / hash per active minute | 500 / 301 / 597 | 952 / 592 / 1,790 |
| ocr / speech / labels per active minute | 41 / 15 / no model in v1 | 50 / 17 / 100 |
| As you type, indexing, p50 / p95 | 141 / 261 ms | 65 / 124 ms |
| As you type, idle, p50 / p95 | 78 / 162 ms | 26 / 29 ms |
| New thumbnail, indexing, p50 / p95 | 184 / 1,052 ms | 81 / 153 ms |
| Full rescan, three in a row | 0.35, 0.29, 0.32 s | 0.17, 0.16, 0.14 s |
| Memory | 16 MB | 194 MB (photo and speech models loaded) |

The speech clips are tones, so 17 a minute is the cost of a clip without words. v2 also labels and embeds; v1 does neither.

### 25k files (172 MB), Linux, 4 cores
| | v1 (40 min) | first (40 min) | af235a7 | c60ac9a | 7669d00 | **f0ff42d (now)** |
| --- | --- | --- | --- | --- | --- | --- |
| Run | 51007418432 | 51007418432 | 51025928009 | 51040208030 | 51052197320 | 51065616366 |
| Names searchable | 124 s | 87 s | 89 s | 112 s | 143 s | 101 s |
| Text of every file searchable | not in 40 min | not in 40 min | 3,604 s | 2,991 s | 3,776 s | 2,672 s |
| Files per minute, start to end | | | 416 | 501 | 397 | 561 |
| As you type, indexing, p50 / p95 | 231 / 386 ms | 123 / 1,482 ms | 108 / 2,653 ms | 94 / **191** ms | 107 / 222 ms | 37 / **88** ms |
| of that inside the search, p95 | | | 1,987 ms | 61 ms | 67 ms | 57 ms |
| As you type, idle, p50 / p95 | 57 / 132 ms | 143 / 1,901 ms | 53 / 2,903 ms | 51 / 63 ms | 54 / 63 ms | 51 / 60 ms |
| New thumbnail, indexing, p50 / p95 | 274 / 525 ms | 90 / 308 ms | 96 / 174 ms | 112 / 215 ms | 146 / 264 ms | 30 / 63 ms |
| status(), indexing, p50 / p95 | 368 / 493 ms | 91 / 282 ms | 101 / 813 ms | 117 / 228 ms | 145 / 342 ms | 91 / 255 ms |
| Full rescan (first; then again) | 0.94 s | 1.85 s | 2.5; 2.8, 2.5 s | 1.49; 0.76, 0.77 s | 1.8; 0.87, 0.86 s | 1.24; 0.62, 0.61 s |
| Memory | 15 MB | 62 MB | 79 MB | 79 MB | 79 MB | 78 MB |

- **The typing target (p95 <= 200 ms while indexing) is met on Linux: 88 ms.** What it took: the core/plan change (b58e633, in all columns from af235a7
  on) was not enough; the names index and the larger page cache (c60ac9a) took the search itself from 1,987 to 61 ms; holding new work between
  keystrokes (f0ff42d) took away most of the wait for the busy thread. 7669d00 (one task at a time only) ran on a machine that was a quarter slower in every row.
- Thumbnails gain from the same hold only because the script asks for them right after typing; a p50 of 100 to 150 ms is the figure without it.
- The slower rescan was reading the index again from OPFS: since c60ac9a the second and third rescans in a row are faster than v1's. The first one still
  pays for a cold cache, over an index with the text of all files (v1's had 5,846 of them).

### 25k files, macOS, 3 cores, 40 minutes (v1, before: run 50991179017; first: 51007423313; now = f0ff42d, 80 minutes allowed: 51065606868)
| | v1 | before | first | now |
| --- | --- | --- | --- | --- |
| Names searchable | 137 s | 120 s | 117 s | 141 s |
| meta / text per active minute | 375 / 184 | 284 / 138 | 1,657 / 445 | 629 / 355 |
| text done after 40 min | 7,193 | 5,446 | 11,198 | 12,765 |
| As you type, indexing, p50 / p95 | 189 / 353 ms | 242 / 439 ms | 117 / 702 ms | 47 / **157** ms |
| As you type, idle, p50 / p95 | 69 / 160 ms | 53 / 146 ms | 114 / 1,141 ms | 56 / 100 ms |
| New thumbnail, indexing, p50 / p95 | 246 / 491 ms | 283 / 569 ms | 119 / 263 ms | 50 / 119 ms |
| Full rescan | 0.85 s | 0.89 s | 2.12 s | 2.38 s, then 0.79, 0.79 s |
| Memory | 15 MB | 42 MB | 55 MB | 76 MB |

- **The target is met on macOS too: 157 ms.** The text of all 25,000 files was searchable after 4,202 s (357 files/min); no earlier run finished in its 40 minutes.
- "now" shares the one reading worker of a 3-core machine between metadata and text from the start, so its metadata rate is lower than "first",
  which read no text before all metadata was done.
- The first rescan (2.38 s, cold cache) is still slower than v1's 0.85 s on macOS; repeated ones are not.

## CI
Every engine spec passed in each full `web` run on a Mac, and in the last Linux one; what failed in them are UI and photo specs of other packages.
| Run | Commit | `web` | Failed | Failed first, passed on retry (engine) |
| --- | --- | --- | --- | --- |
| 50999791792 | ff23f9a | 458 passed, 2 failed, 4 flaky | v2-firstrun:578, v2-shell:353 | engine:639, lifecycle:107, pools "thumbnails appear", providers:1111 |
| 50993425075 | d4a1873 | 455 passed, 2 failed, 4 flaky | v2-preview:266, v2-shell:353 | lifecycle:107, pools "thumbnails appear" |
| 51019961859 | 46ec1bd | 466 passed, 3 failed, 3 flaky | v2-results:175, :279, v2-search:654 | pools "thumbnails appear", providers:1153 |
| 51019124559 | 996e04e | 469 passed, 2 failed, 0 flaky | v2-results:175, v2-search:654 | none |
| 51029391386 | dec1e9f (has af235a7) | 473 passed, 1 failed, 1 flaky | ml/photos:42 (`terms`, W2-PHOTOS) | lifecycle:91 |
| 51052212556 | 7669d00 | 482 passed, 1 failed, 2 flaky | ml/photos:42 (same; its owner has changed the spec since) | lifecycle:74, providers:1153 |
| 51058976571 | 1ad335b | 486 passed, 0 failed, 3 flaky | none | lifecycle:74, pools "the leader sizes every pool", providers:1153 |
| 51100305265 (Linux) | 26ec03d | 484 passed, 2 failed, 4 flaky | lifecycle:74, :86 (the tab-crash tests: see below) | live-settings:21, pools "the leader sizes every pool", tabs-wipe:85 |
| 51102489659 (Linux) | 3d5ac3e | 486 passed, 0 failed, 2 flaky; lifecycle in Google Chrome: 5 of 5 | none | pools "the leader sizes every pool" |

- **f0ff42d (nothing starts between keystrokes) and the fix after it are covered by 51102489659**: `web`, `web-e2e`, `network-audit`, lint, build, unit-js and mac-e2e are green.
  unit-py got no Mac there; it passed at f0ff42d (51065718143) and no Python file has changed since.
  Runs 51065718143, 51078263034, 51095701765 and 51100306481 never reached `web`: GitHub had no Mac for their fixtures job.
  So there is no `web` run on a Mac with these changes yet; the last one is 51058976571 (1ad335b).
- **Without a Mac**: `gh workflow run ci.yml --ref main -f shots_only=false -f web_runner=ubuntu-24.04 -f fixtures_run=<run id>` takes the fixtures
  of an earlier run (made on a Mac, kept 3 days) and runs the browser jobs on Linux. The headless shell on Linux never reports a renderer killed
  by CDP `Page.crash` ("Timeout waiting for event crash"), so there the two tab-crash tests are left out of it and all of
  lifecycle.spec runs in Google Chrome instead. unit-py, mac-e2e and screenshots still need a Mac.
- The flaky engine specs have one cause: Playwright's headless Chromium dies with SIGSEGV at address efefefefefeff01f (freed memory of its own
  allocator) while a context closes or just after; whichever spec comes next, or is closing, fails. It hits different specs in each run and none in one of them,
  and it happened before this work (0c26801). Google Chrome in the perf runs never did it. playwright.config.mjs already works
  around one such crash; owner of a fix: whoever owns that file (another Chromium build), not a spec.
- GitHub drops macOS jobs that wait an hour for a runner ("not acquired by Runner"); that ended several runs of today.

## A task stuck on a helper that is ready (found by W2-SEARCH in run 51059198427)
- `modelReady(id)` releases the rows blocked on a helper. A task that was running at that moment and then said "blocked" was stored after the
  release and waited for ever (`embed`: 1 left for 15 min). The scheduler now queues it again when its helper was released after the task
  started; a stage that keeps saying "blocked" with no new release stays blocked, so it cannot loop. Spec: pools "a helper that
  becomes ready while its task runs" (fails without the fix).

## Requests
- **Owner of `tests/web/engine/core-fixes.spec.mjs`**: "scheduler claims and counts only tasks of available files" fails about 1 time in 60 on a busy
  machine. It waits for the third task to *run* and then expects 0 running, but its result may not be stored yet: wait for 3 rows in state 2.
- **core/plan**: done by the main session (b58e633).
- **W3-QUERY or whoever next touches `shared/schema.sql`**: `CREATE INDEX doc_text_name ON doc_text(name)` belongs there. The browser makes it at
  start (leader.js tuneIndex, `IF NOT EXISTS`); the Mac reads the same pages for one- and two-letter searches, from a faster disk.
- **W3-MAC**: the Mac does not render 512 px. `mac/sift/server/media.py` THUMB_SIZES answers 400, `mac/sift/formats/render.py` accepts
  only 96|256|1024, and `http-engine.js` and `demo-engine.js` map other sizes to 256. `mac/sift/pipeline/render.py` needs no change.
- **tools/vendor.mjs**: hash-wasm is a `text` item (package.json is not mine), so THIRD_PARTY.md prints "?" for its version; the
  licence line carries it. A `version` field for licences, or a normal npm dependency, would fix that.
- **fs.js**: backfillQuickHashes is now only the fallback; it can go once every client can hash.
