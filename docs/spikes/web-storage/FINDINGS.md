# Spike: web-storage (browser search index, storage, file access)

**Verdict: feasible.** Use the official `@sqlite.org/sqlite-wasm` build with the **`opfs-sahpool` VFS** in a dedicated
module Worker. Run the **same `schema.sql` and the same SQL** as the Mac app. Write the query-language parser twice
(Python + JS) and test both against one shared JSON test-vector file. Do **not** use Pyodide. Coordinate tabs with
**Web Locks leader election + BroadcastChannel**. Use the File System Access API on Chromium. On Safari and Firefox,
fall back to a read-only `<input webkitdirectory>` snapshot and copy file content into OPFS.

All runs used Playwright 1.57.0 against `tools/server.mjs`: a plain static server that sends **no** COOP/COEP/CSP
headers and mounts the site at `/file-organize/`. Browsers were Chromium 143.0.7499.4 (headless shell),
Firefox 144.0.2 and WebKit 26.0. The machine was heavily loaded during runs (loadavg 12–32, because other spikes ran in
parallel), so absolute timings are pessimistic.

## 1. SQLite + FTS5 in the browser

| Item | Result |
|---|---|
| Package | `@sqlite.org/sqlite-wasm@3.55.0-build1` (SQLite 3.55.0) |
| Self-hosted files | `sqlite3.wasm` 909 KB (415 KB gz), `sqlite3-bundler-friendly-*.mjs` 674 KB (185 KB gz), `sqlite3-opfs-async-proxy.js` 32 KB (needed only for the `opfs` VFS, which cannot be used here), plus a 1-line `sqlite3.mjs` re-export. About 1.6 MB in total. |
| Compiled in (checked via `pragma compile_options` + live queries) | `ENABLE_FTS5`, `porter unicode61 remove_diacritics 2`, **trigram** tokenizer (substring + LIKE), `bm25()` with column weights, `snippet()`, `highlight()`, prefix `*`, phrase, AND/OR/NOT, `NEAR`, column filters, `fts5vocab`, JSON, math, RTREE, dbstat, session. |
| `opfs-sahpool` on the header-less server | **Works in Chromium, Firefox, and WebKit with a persistent profile.** Data survives a reload in all three. `crossOriginIsolated=false`, no SharedArrayBuffer. |
| `opfs` VFS (the SAB one) | **Not registered** without COOP/COEP in any browser. With COOP/COEP added (a GitHub Pages setup cannot do this) it works in Chromium. |
| WebKit with an ephemeral context (= private browsing) | OPFS `getDirectory()` itself throws `UnknownError: ... transient reason`, so sahpool fails. **Fallback needed: the `memory` VFS, plus "your index won't be saved" UI.** |
| Init | Module init takes 37–63 ms (Chromium) and 139 ms (Firefox). Opening an empty DB takes 112–182 ms. Reopening a 100k-file DB takes 27 ms. |

### Benchmark (synthetic corpus, `pyengine/gen_corpus.py`, real Python schema, Chromium, sahpool, journal=truncate, batch 1000)

| | 20k docs | 100k docs |
|---|---|---|
| Text indexed | 61.9 MB | 313.9 MB |
| Build (upsert all) | 40.0 s (501 docs/s) | 154.9 s (645 docs/s) |
| Finalize (vocab table for infix + `optimize` + `ANALYZE`) | 9.1 s | 33.5 s |
| DB size | 163.5 MB | 782 MB (doc_text 396, fts_docs 195, segments 63, vocab_tri 31, fts_names 22) |
| `navigator.storage.estimate().usage` | 163 MB | 1.08 GB |
| WASM heap (never shrinks) | 91 MB | 109 MB |
| Peak renderer RSS | 596 MB | 667 MB |
| Export the whole DB file (`pool.exportFile`) | 0.08 s | 0.24 s (a valid "SQLite format 3" file) |
| Export user data (tags/favorites/saved searches as JSON keyed by path) | 0.12 s, 0.78 MB | 0.67 s, 3.86 MB |

Median query latency (ms). Each query does ranked search, counts the total, and builds snippets. The 20k row also lists
the native Python/sqlite 3.54.1 time on the same queries:

| Query | 20k wasm | 20k native | 100k wasm |
|---|---|---|---|
| term `zanzibar` (1 hit) | 3.4 | 0.3 | 1.1 |
| term `passport` (2.5k / 12.8k hits) | 52 | 8.5 | 41 |
| `the` (17k / 84k hits) | 92 | 228 | 127 |
| phrase `"quarterly budget forecast"` | 2.7 | 0.3 | 1.7 |
| prefix `kube*` | 59 | 24 | 100 |
| prefix `inv*` | 84 | 305 | 333 |
| **prefix `pa*` (11.6k / 57k hits)** | **642** | **3987** | **4634** |
| boolean `(kubernetes OR docker) deploy -python` | 69 | 16 | 37 |
| NEAR `"passport lisbon"~8` | 5.2 | 1.0 | 16 |
| field `said:passport` | 98 | 51 | 48 |
| text+filters `meeting type:audio after:2025` | 37 | 164 | 68 |
| filter-only `type:video` | 1.2 | 0.4 | 2.1 |
| trigram filename substring `creenshot 2024-0` | 11 | 134 | 64 |
| infix inside words via `vocab_tri` (`ubernet`) | 1.2 | 33 | 1.6 |

**Parity: for all 37 queries, wasm and native returned the same totals and the same top 10.** The data came from the
same JSONL, the schema from the same `schema.sql`, and the compiled queries from `site/_bench/query-vectors.json`
(produced by the Python parser).

Journal and batch variants (5k docs, Chromium). Transactions of 1000–2000 rows are what matters.

| journal / sync | docs/s |
|---|---|
| truncate / normal | 781 |
| delete / full | 780 |
| persist / normal | 795 |
| memory / off (unsafe) | 992 |
| wal (+`locking_mode=EXCLUSIVE`) | 611 |
| truncate, batch 100 | 453 |
| truncate, batch 2000 | 1052 |
| memory VFS (no persistence) | 1457 |

**Use `journal_mode=TRUNCATE`, `synchronous=NORMAL`, and transactions of about 1000 rows.**

### Pitfalls
- **Short prefixes are the only slow query.** `pa*` takes 4.6 s at 100k docs, natively too, because the cost is ranking
  57k hits. Fixes: do not run `x*` on fewer than 3 characters while the user is typing (use name-trigram or `vocab`
  completion instead), or skip bm25 when the count exceeds `RANK_CAP` (already in `db-worker.js`). `schema.sql` documents
  that `prefix='2 3'` cost +114% index size for less than 1.5x speed-up.
- sahpool works **only in a dedicated Worker**, not in a SharedWorker or on the main thread. It holds an **exclusive**
  sync access handle per file. A second tab that opens the same pool fails with *"Access Handles cannot be created if
  there is another open Access Handle"* (Chromium) or *"No modification allowed"* (Firefox). See section 1b.
- OPFS pool files have opaque names. The user cannot browse the DB in Finder, so **export** is the backup path.
- A `<meta>` CSP in the page **does not govern dedicated Workers** on a header-less host. In the caps test, a fetch
  from the worker to a second origin went through (`evilHits: 2`), while the same fetch from the page was blocked.
  The network-audit test (Playwright request log) is the real guard. Never let worker code build URLs from data.
- The tested `wa-sqlite@1.0.0` (npm) build was vendored but **not benchmarked**, because the official build met every
  requirement. The npm `wa-sqlite` 1.0.0 is old. If wa-sqlite is ever needed, use its GitHub releases.

### 1b. Two tabs: Web Locks leader election (`site/db-worker.js`, `site/tabs.js`, `runs/run-tabs.mjs`)
Every tab starts the DB worker. The worker that gets `navigator.locks.request('sift-db-leader')` opens the database.
The others become followers and forward requests over a `BroadcastChannel`. Results:

| | Chromium | Firefox |
|---|---|---|
| Follower search works, and leader sees follower writes | yes | yes |
| Median latency, leader / follower | 6.6 / 6.7 ms | 31 / 45 ms |
| Failover after closing the leader tab | 136 ms | 481 ms |
| In-flight follower requests during failover | 5/5 answered (171 ms) | 5/5 answered (1000 ms) |
| Third tab joins, reload keeps data | yes | yes |

WebKit multi-tab is **unverified**: the run used an ephemeral context, where OPFS is unavailable. Web Locks and
BroadcastChannel exist in WebKit 26. SharedWorker is not an option, because sahpool cannot run in a SharedWorker and
Chrome Android has no SharedWorker.

## 2. Sharing logic with the Mac app: use option (a)

- **(a) Same `schema.sql` + same SQL, parser written in JS and Python against shared vectors. Recommended.** It is
  proven above: identical totals and top-10s on 37 queries. Only FTS5 features from SQLite 3.34+ are used (the Mac
  venv has 3.54.1, wasm has 3.55.0). `tools/make_vectors.py` already writes `query-vectors.json` =
  `[{q, match, where, params, warnings}]` from `pyengine/query_parser.py` (43 unit tests pass). A JS port of the parser
  must reproduce exactly those `match/where/params`. `db-worker.js` is already a 1:1 port of `search.py`
  `upsert_file/_run/_decorate`. The JS parser port itself was **not written in this spike**. It is about 900 lines of
  Python to port.
- **(b) Pyodide. Rejected.** Measured with `pyodide@314.0.8` (Python 3.14.2) in Chromium (`site/py-worker.js`,
  `runs/run-py.mjs`):
  - Pyodide's `sqlite3` is **SQLite 3.39.0, with FTS5 and trigram working**.
  - The unchanged `search.py` and `query_parser.py` ran fine: 2,500 docs indexed in 5.45 s (about 460 docs/s), and
    queries took 1.5–21 ms.
  - The cost is **13.5 MB** self-hosted (`pyodide.asm.wasm` 9.6 MB / 3.5 MB gz, `python_stdlib.zip` 2.5 MB,
    `pyodide.asm.mjs` 1.25 MB, lock 0.12 MB) and **3.4–3.7 s startup on every page load**. sqlite-wasm starts in
    about 50 ms.
  - Persistence is the dealbreaker. Python's sqlite3 sees only Emscripten MEMFS. `mountNativeFS('/opfs', opfsRoot)` +
    `syncfs()` persisted a 23.5 MB DB (187–269 ms) and reopened it after a reload. However, it **copies whole files
    and keeps the entire DB in the wasm32 heap**. That cannot work for a 160–780 MB index (4 GB heap cap, and a full
    rewrite on every sync).
  - No third-party requests, as long as `loadPackage()` is never called. That call is the only path that defaults to
    the jsDelivr CDN.

## 3. File access (`site/fs.js`, `site/fsaccess.js`, `runs/run-fs.mjs`, tree of 20,000 files / 421 folders)

| Capability | Chromium 143 | Firefox 144 | WebKit 26 (Safari) |
|---|---|---|---|
| `showDirectoryPicker`, drop `getAsFileSystemHandle` | yes | **no** | **no** |
| `FileSystemObserver` | yes (appeared/modified/moved/disappeared all reported) | no | no |
| `FileSystemFileHandle.move()` | yes (rename + cross-folder) | exists (OPFS only) | exists (OPFS only) |
| `createWritable()` | yes | yes | **no**: write only in a worker via `createSyncAccessHandle` |
| `<input webkitdirectory>` / `webkitGetAsEntry` | yes | yes | yes |

Measured on Chromium:
- **Scan.** Names only: 0.57 s (35k files/s). With size and lastModified (one `getFile()` per file, 32 concurrent):
  2.2–2.5 s (about 8.5k files/s). Concurrency barely helps compared with serial (2.5 s).
- **Revisit diff by (size, mtime).** Scan 1.96 s plus diff 7 ms. Added, changed and removed files were all detected
  correctly.
- **Handles in IndexedDB.** After a reload the handle loads. In the real-permission-context run (new headless):
  `read` = granted, **`readwrite` = `prompt`**. `requestPermission({mode:'readwrite'})` needs a user gesture on each
  visit unless the user picks Chrome's "Allow on every visit". The headless shell auto-grants read and auto-denies
  readwrite. readwrite was only testable with `--enable-experimental-web-platform-features`.
- **Organize.**
  - `mkdir`, rename in place, and move across folders all go through `move()` and were checked on disk.
  - Name collisions become `name (2).ext`, so nothing is overwritten.
  - The copy+verify+delete fallback works but **loses mtime**.
  - **Directory handles have no `move()`** (`h.move is not a function`). Moving a folder means a recursive file-by-file
    move.
- **Trash.** Deleting moves the file to `_Sift Trash/<batch-id>/<original relative path>`. Undo moves it back.
  The scan skips `_Sift Trash`. "Empty trash" is `removeEntry(TRASH, {recursive:true})`. All of this was verified on
  disk.
- **Fallbacks.**
  - With `<input webkitdirectory>` there is no re-scan, no write access and no persistence: the `File` objects die
    with the page.
  - Listing 20k files took 2.6 s (Chromium), 27 s total including Playwright upload in Firefox, and 16–24 s in WebKit.
  - To keep previews working after a reload, content **must be copied into OPFS**. `site/opfs-copy-worker.js` does
    this with sync access handles in 1 MB slices, and it works in all 3 engines. Copying 2,000 small files (1.15 MB)
    took 9.8 s in Chromium (205 files/s), 15.2 s in WebKit (131 files/s) and **47.7 s in Firefox (42 files/s)**.
    Read-back after a reload worked everywhere.
  - Per-file OPFS overhead dominates. **Store small files' content in pack files or SQLite blobs, not one OPFS file
    each.** Copy only what is needed for previews, plus thumbnails.
  - The old main-thread `createWritable` copy timed out in Firefox (90 s) and threw in WebKit. Do not use it.

## 4. Storage limits, durability, backup, wipe (`site/storage.js`, `runs/run-storage.mjs`)

| | Chromium (persistent profile) | Firefox | WebKit |
|---|---|---|---|
| `estimate().quota` | 596,798 MB (about 60% of disk); 1.09 GB in an incognito-like context | 497,331 MB; 10.7 GB ephemeral | 20,616 MB; 1.05 GB ephemeral |
| `persist()` | false (Chromium decides by engagement, install or bookmark; headless has none) | **true** (permission pre-granted in the test via pref; real Firefox prompts) | false |

- **Delete all data.** `deleteAllData()` in `site/storage.js` removes every OPFS entry, every IndexedDB database, Cache
  Storage and localStorage, and unregisters service workers. It worked in all 3 engines. It must be called after
  `db-worker.js` `wipe()` closes the sahpool handles. `estimate()` lags afterwards (Chromium still reported 10 MB and
  WebKit 15 MB right after deletion, while the entries were gone).
- **Eviction (from documentation, not measured).** Safari deletes all script-writable storage (OPFS, IndexedDB, Cache)
  of a site after **7 days of Safari use with no interaction on that site**, unless the site is installed to the Home
  Screen/Dock. Chromium and Firefox evict best-effort origins LRU-first under storage pressure, but not if `persist()`
  was granted. The browser index must therefore be treated as a **rebuildable cache**.
- **Backup.**
  - Tags, collections and saved searches are the user's work. Export them as `sift-userdata` JSON keyed by path
    (measured at 3.86 MB for 50k tagged files, 0.67 s). Prompt for export periodically.
  - Re-import matches files by path and reports any that are missing.
  - The full DB export is a standard SQLite file (0.24 s for 782 MB), so the Mac app can open it.
- Store thumbnails in OPFS as pack files written from a worker, since Safari has no `createWritable`.

## No third-party requests
Every run recorded all requests with Playwright. `thirdParty: []` for caps, bench (20k and 100k), tabs, fs, Pyodide,
copy fallback, storage and WebKit-persistent. All SQLite assets load from `./vendor/sqlite/` through
`new URL(..., import.meta.url)`, and the Pyodide `indexURL` is pinned to `./vendor/pyodide/`. The only non-same-origin
request in any run was the deliberate "evil" probe in `caps.html?evil=` (see the CSP pitfall).

## Files to lift
- `site/db-worker.js`: DB worker, with sahpool open/PRAGMAs, upsert/search/snippets ported from search.py, export/import, user-data export, wipe, and leader election + forwarding.
- `site/db-client.js`: page-side promise RPC.
- `site/schema.sql`: byte-identical to `pyengine/schema.sql`.
- `site/fs.js`: scan, diff, handle persistence, permissions, move/rename, trash/undo/empty, fallbacks.
- `site/opfs-copy-worker.js`: cross-browser OPFS writes.
- `site/storage.js`: `deleteAllData()`.
- `tools/vendor.mjs`: copies prebuilt files from node_modules.
- `tools/server.mjs`: a Pages-like static server.
- `runs/lib.mjs`: Playwright request recorder.
- `pyengine/query_parser.py` + `tools/make_vectors.py` → `site/_bench/query-vectors.json`: the shared vector format.

Re-run with `PLAYWRIGHT_BROWSERS_PATH=../_playwright node runs/run-{caps,bench,tabs,fs,py,copy,storage,caps-webkit-persistent}.mjs`.
Raw results are in `results/*.json`.
