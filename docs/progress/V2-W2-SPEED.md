# V2-W2-SPEED: worker pools, hashing worker, counters, perf job

## Done
- **Perf job** (`ci.yml`, `tests/e2e/perf.mjs`, `tests/e2e/perf/library.mjs`): `gh workflow run ci.yml --ref main -f perf=25k -f shots_only=true`
  (optional `-f perf_base=<full SHA>` measures a second commit). Artifacts `perf-head`, `perf-base`.
- **Pools** (`scheduler.js` poolSizes): io 4; extract and OCR a third of the cores, 1 to 4; OCR within a quarter of the reported
  memory at 263 MB per worker. One step smaller after a session that raised `crash_recovered`, one step back after a
  clean one (setting row `engine.poolShrink`). One heavy model at a time as before.
- **Render worker** (`extract/client.js`, `interactive: true`): thumbnails, page renders and image sizes asked for by the page.
  A stage's own page renders stay in the bulk pool. Without the option the client behaves as in v1.
- **Hash worker** (`extract/worker.js`): SHA-256 over 8 MB with hash-wasm 4.13.0 (MIT, self-hosted, WebAssembly embedded), JS
  fallback; the quick-hash backfill too.
- **Counters**: SQLite temp tables kept by temp triggers, so rollbacks and cascades count right; full GROUP BY every 30 s
  (while the user is searching at most every 2 min). No `queue` events while the page is hidden.
- **Claims** read the `tasks_pick` index; v1 sorted the lane's whole queue on every claim. A finished task's slot is refilled in
  the transaction that stores its result. A task's time budget stops while it waits for a worker.
- **Typing** holds OCR, labels, speech and video for 2 s. ORT threads: `ml/tf.js` threadCount already had the rule; tested here.
- **512 px thumbnails** in the browser engine; a request gets the smallest size that is big enough.

## Checks (local, no browser)
- Node specs in tests/web/engine (pools, providers, writer, services, core-fixes, fs, review-web): 99 passed. `node --test`: 217 passed.
  lint_mutations clean; vendor --check, build-site and its URL scan clean.
- Micro benchmark (Node, sqlite-wasm in memory, stages that do nothing, 12,000 files): 143 -> 738 tasks/s, status 21.5 -> 0.4 ms.
  It measures only the scheduler and the writer, not real reading. The old run was stopped at 60 s, unfinished.

## Perf, 25k files (172 MB), 40 minutes, Google Chrome
v1 = 1ec83df, before = 07e778f (v2 without this work), now = b3f7f3d. macOS: 3 cores (runs 50991179017, 51007423313).
Linux: 4 cores (run 51007418432). One run each; the runners are shared machines.

| | macOS v1 | macOS before | macOS now | Linux v1 | Linux now |
| --- | --- | --- | --- | --- | --- |
| Names searchable | 137 s | 120 s | 117 s | 124 s | 87 s |
| meta per active minute | 375 | 284 | 1,657 | 303 | 2,362 |
| text per active minute | 184 | 138 | 445 | 147 | 604 |
| meta done after 40 min | 14,986 | 11,469 | 25,000 (all) | 12,237 | 25,000 (all) |
| text done after 40 min | 7,193 | 5,446 | 11,198 | 5,846 | 18,010 |
| hash done after 40 min | 0 | 0 | 22,675 (all) | 0 | 22,675 (all) |
| As you type, indexing, p50 / p95 | 189 / 353 ms | 242 / 439 ms | 117 / **702** ms | 231 / 386 ms | 123 / **1,482** ms |
| As you type, idle, p50 / p95 | 69 / 160 ms | 53 / 146 ms | 114 / 1,141 ms | 57 / 132 ms | 143 / 1,901 ms |
| Submitted search, idle, p95 | 84 ms | 134 ms | 135 ms | 42 ms | 118 ms |
| New thumbnail, indexing, p50 / p95 | 246 / 491 ms | 283 / 569 ms | 119 / 263 ms | 274 / 525 ms | 90 / 308 ms |
| status(), indexing, p50 / p95 | 314 / 508 ms | 416 / 679 ms | 120 / 402 ms | 368 / 493 ms | 91 / 282 ms |
| Full rescan, nothing changed | 0.85 s | 0.89 s | 2.12 s | 0.94 s | 1.85 s |
| Memory | 15 MB | 42 MB | 55 MB | 15 MB | 62 MB |
| Index storage | 72 MB | 88 MB | 123 MB | 71 MB | 190 MB |

No run emptied the queue in 40 minutes, so "text of every file searchable" and "everything done" have no value yet.

### Target missed: as-you-type p95 <= 200 ms while indexing
- p95 over the whole run is 702 ms (macOS) and 1,482 ms (Linux). It holds only while the index is small: the running p95 passes
  200 ms at about 1,200 s (macOS, about 2,800 texts) and 1,400 s (Linux, about 8,200 texts).
  On macOS it is also above 200 ms for the first 300 s (308 ms at 153 s), with hardly any text indexed: the statement below does
  not explain that part, so the target may need more than that fix there.
- The cause of the later rise is a search statement whose cost grows with the number of matches, not the indexing load: it is as slow when idle.
  v1 hides it by indexing far fewer texts in the same time. The fix is the first request below; core/plan is not mine.

### Open: the unchanged rescan takes about 1 s longer
Not the counter triggers (25,000 upserts cost the same CPU time with and without them). The larger index is likely; not proven.

## CI
- Run 50993425075 (d4a1873, holds all engine code of this work): lint, unit-py, unit-js, build, web-e2e, mac-e2e, network audit
  green. `web`: 455 passed, 2 failed, 4 flaky. The failures are UI specs of other packages, since changed by their owners: v2-preview:266 (ff23f9a)
  and v2-shell:353 (7a610ea). I have not seen a `web` run with both changes yet.
- Two of the flaky ones are engine specs (lifecycle:107, pools "thumbnails appear"): the shared headless Chromium died with SIGSEGV
  just before they started; they passed on the retry. The run of 0c26801, before this work, has two such crashes as well.
- The perf job's first try on this work was dropped by GitHub (no macOS runner free), hence the `perf_runner` input.

## Requests
- **W1-CORE, `core/plan` in both ports (needed for the typing target)**: in planDecorate write `AND +fts_docs.rowid IN (...)`, in planNamesHl
  `AND +rowid IN (...)` (plan.js 147, 157; plan.py 148, 160), and update `tests/vectors/plan.json`. Without the `+` SQLite runs the
  MATCH once per id (about 65 times), and a short prefix rebuilds its whole match list each time. Measured in Node with 18,000 texts of the perf
  library, 43 keystrokes: CPU p50 / p95 126 / 322 ms -> 31 / 49 ms, all 43 results identical. plan.js 182 / plan.py 187 has the same shape (not measured).
  Then run the perf job again.
- **W3-MAC**: the Mac does not render 512 px. `mac/sift/server/media.py` THUMB_SIZES answers 400, `mac/sift/formats/render.py` accepts
  only 96|256|1024, and `http-engine.js` and `demo-engine.js` map other sizes to 256. `mac/sift/pipeline/render.py` needs no change.
- **tools/vendor.mjs**: hash-wasm is a `text` item (package.json is not mine), so THIRD_PARTY.md prints "?" for its version; the
  licence line carries it. A `version` field for licences, or a normal npm dependency, would fix that.
- **fs.js**: backfillQuickHashes is now only the fallback; it can go once every client can hash.
