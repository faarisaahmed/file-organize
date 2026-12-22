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

## Perf tables
Pending: baseline run 50991179017 (v1 = 1ec83df, v2 before this work = 07e778f), then a run on the commit with this work.

## Requests
- **W3-MAC**: the Mac does not render 512 px. `mac/sift/server/media.py` THUMB_SIZES answers 400, `mac/sift/formats/render.py` accepts
  only 96|256|1024, and `http-engine.js` and `demo-engine.js` map other sizes to 256. `mac/sift/pipeline/render.py` needs no change.
- **tools/vendor.mjs**: hash-wasm is a `text` item (package.json is not mine), so THIRD_PARTY.md prints "?" for its version; the
  licence line carries it. A `version` field for licences, or a normal npm dependency, would fix that.
- **fs.js**: backfillQuickHashes is now only the fallback; it can go once every client can hash.
