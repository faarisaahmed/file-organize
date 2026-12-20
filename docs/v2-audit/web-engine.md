# v2 audit: browser engine power and scale

Scope: `site/app/engine/web/**`, its tests, and how the browser compares with the Mac engine (capability flags,
`WEB_UNSUPPORTED`, README limitations). This audit changes no product code. Every number below is either quoted
from the SPEC/spike findings (marked "measured") or an engineering estimate (marked "est."). No browser was run for
this audit: local browsers are off limits, and the CI perf job proposed in section 6 is how the estimates get checked.

## 1. Summary

The browser engine is careful and correct, with crash accounting, undo, privacy and hashed models. But it is sized
for a cautious v1: **25k files as the design point, at most 2 workers of any kind, one model-heavy lane, one tab,
one folder per organize plan, and no similarity or meaning features.** Its power is limited by five things, in this
order:

1. **Worker pools are small and shared.** One or two extract workers handle meta, text, thumbnails, page renders
   and the image decode for OCR and labels, one job at a time each. A big PDF can therefore hold up thumbnails for
   up to 30 s. OCR (0.7-2.3 s per image, measured) runs at most 2-wide, even on 10-12 core machines.
2. **FTS write amplification (in both engines).** Every `UPDATE doc_text` re-tokenises the whole row, up to
   2,000,000 chars of content, in both FTS tables, because of the external-content trigger in `schema.sql:149`. One
   text result can re-tokenise a large document twice: once for `content`, then again when `setFlags` changes the
   title. Tagging 500 large PDFs re-tokenises all of their content.
3. **The leader is one thread for everything:** search, the writer, `QueueStatus`, scan diffing, quick-hash
   backfill and the SHA-256 of files over 8 MB, which is pure JS, `stages/hash.js`. `computeStatus()` runs a
   `tasks JOIN files GROUP BY` up to twice a second while indexing. At 100k files that is about 700k task rows,
   enough to compete with typing.
4. **Every rescan walks the whole tree.** Each rescan calls `getFile()` on every file. A `FileSystemObserver` event
   only schedules another full walk 3 s later (`fs.js:730-739`); the change records it carries are thrown away.
5. **Missing headline features:** no similar photos or near-duplicates, no photo labels in the browser
   (MobileCLIP's licence blocks publishing it), no search by meaning, a narrow set of natural phrases, no
   cross-folder moves, no index restore, and no second tab.

**Recommended v2 engine plan, in priority order** (details in sections 4 and 5):

| # | Upgrade | User-visible result | Effort | Risk |
|---|---|---|---|---|
| 0 | CI perf harness (Chrome on macOS, 25k/100k synthetic library) | Numbers to gate every change below | S | Low |
| 1 | Throughput foundation: adaptive worker pools, a separate interactive render worker, hashing off the leader (WASM SHA-256), incremental queue counters, coalesced FTS writes | Indexing roughly 1.5-3x faster on 8+ core machines (est.); thumbnails never wait behind extraction; typing stays smooth while indexing | M | Low-Med |
| 2 | Perceptual hashes: "Similar photos", a near-duplicate finder, "More like this" | "312 similar photos in 87 groups → Keep the best of each" | M | Low |
| 3 | A redistributable CLIP model, opt-in | Photo labels in the browser at last; "photos of a dog on a beach"; similar photos by content | L | Med |
| 4 | Search by meaning for text: potion-base-8M (MIT, no neural runtime) in a semantic worker, fused with RRF | "the lease agreement" finds "rental contract.pdf" | L | Med |
| 5 | More natural phrases: dates, type and size words | "pdfs from march", "big videos last summer", "screenshots older than 6 months" | M | Med |
| 6 | Organize: cleanup suggestions, more move templates, cross-folder moves (Chromium) | One-click cleanups from Home; organize across all folders | M-L | Med-High |
| 7 | Scale: observer-driven incremental rescan, raise the design point to 100k after measuring | Larger libraries, cheap rescans | M | Med |
| 8 | Durability and tabs: index backup and restore, PWA `launch_handler` and shortcuts, follower tabs | No re-OCR after browser eviction; a second tab works | M | Med |

## 2. The browser engine today (what was read)

```
page: UI + WebEngine (web-engine.js) + host.js (pickers, decodeAudio, rasterizeSvg)
 └─ leader worker (leader.js), holds Web Lock 'sift-db-leader'
     ├─ sqlite-wasm 3.55 + opfs-sahpool: index.db, journal.db, thumbs.db (db.js); cache_size 32 MB
     ├─ writer (adaptive batches: 1,000 rows idle / 100 rows or 150 ms after a search), search, scheduler, render
     ├─ stage glue runs HERE: hash (SHA-256: crypto.subtle ≤ 8 MB, else JS), quick-hash backfill (100 files / 3 s)
     ├─ extract workers ×1 (<8 cores) or ×2: meta + text + thumbs + page renders + decodeImage, 1 job each
     ├─ tesseract workers ×1 or ×2 (~263 MB each, fast eng)
     ├─ ml worker (MobileCLIP-S0, unpublished) | speech worker (whisper-tiny.en q8 / whisper-base): one at a time
     └─ video worker (mediabunny + WebCodecs)
```

Lanes and concurrency (`scheduler.js:36`): `io 2, extract 1|2, ocr 1|2, ml 1, speech 1, video 1`. The second
value applies from `hardwareConcurrency >= 8` up. `navigator.deviceMemory` is not used. The extract pool is
created with `count: cores >= 8 ? 2 : 1` (`leader.js:297`) and is capped at 4 in `extract/client.js`. Claims take
only the free slots (at most 20) in one urgent write each, so `state=1` always means "running" (crash accounting,
§7.2).

Limits (`shared/constants.json`): `web.designFiles 25000`, `warnFiles 50000`, `maxFiles 100000` (the scan stops
there), `search.rankCap 20000`, `rescanMinIntervalSec 600`, `hashMaxBytesWeb 256 MiB`, `videoTextMaxSecWeb 1200`,
`speechMaxSecWeb 7200`, `pdfPagesWeb 1000`.

## 3. Browser compared with the Mac

| Area | Mac | Browser | Gap and cause |
|---|---|---|---|
| Design size | 200k files | 25k design point, warning at 50k, stops at 100k | single-thread leader, full rescans, status queries (sections 4.3-4.5) |
| Parallelism | 4 readers, writer batches of 200 files / 250 ms | extract 1-2, OCR 1-2, io 2 | conservative pool sizing (4.1) |
| Text in photos | Vision accurate, ~0.2 s/image, 14 languages | tesseract fast eng, 0.7-2.3 s/image (measured), English | engine choice; PP-OCR deferred (5.16) |
| Photo labels | Vision, 1,303 labels | **none in production** (MobileCLIP-S0 is not published: Apple Sample Code License, §16.3 Q1) | licence (5.3) |
| Speech | whisper base, multilingual, Silero VAD | whisper-tiny.en q8 with a silence gate; base is optional | model size; no neural VAD (5.16) |
| Watching | FSEvents hints plus reconcile | FileSystemObserver → full rescan; rescan on focus, at most every 10 min | change records ignored (4.5) |
| Organize | every root, same volume, system Trash | **one root per plan** (`planner.js:22,184,252`), `_Sift Trash/`, Chromium only | policy and FSA (4.9) |
| `WEB_UNSUPPORTED` | — | `pickDestination`, `droppedPaths`, `reveal`, `quickLook` | platform limits; `pickDestination` could become an in-app folder picker over `listFolders` |
| Tabs | one window | one active tab; others show "Use it here" | design decision 24 (4.7) |
| Durability | disk | OPFS; eviction removes everything; user-data JSON backup; `exportIndex` exists but there is **no import** | (4.12) |
| Both engines lack | | similar or near-duplicate photos, search by meaning (the `embeddings` table is reserved), richer natural phrases, cleanup suggestions | |

Capability flags already reserve `webgpu` (always false) and `exportIndex` (true). There are no flags yet for
similarity, meaning or index import; section 7 lists the ones to add.

## 4. What limits power and scale (findings with evidence)

### 4.1 Indexing throughput and parallelism

- **One shared extract pool serves bulk and interactive work.** `extract/client.js` puts `renderThumb`,
  `renderPage`, `imageSize` and `decodeImage` ahead of `meta` and `extract`, but each worker runs one job at a
  time. A thumbnail asked for while the only worker parses a 30 s PDF waits until that job ends or times out. On
  machines with fewer than 8 cores there is exactly one extract worker, and the OCR and labels stages also need it
  (`decodeImage`) before tesseract can start.
- **Pools ignore memory and big core counts.** On a 10-core, 16 GB M1 Pro, OCR, the slowest common stage, runs
  2-wide. A tesseract worker is about 263 MB (comment in `ml/ocr.js`), so 4 workers would be about 1 GB, which
  `deviceMemory >= 8` machines can afford.
- **Per-task overhead for small files (est.).** Each task costs one claim transaction, one RPC round trip, and one
  result job through the writer. Claims take only the free slots, so a 2-wide io lane claims 1-2 rows at a time.
  For a 20k-file code repository, where text extraction takes about a millisecond per file, the fixed cost probably
  dominates. The writer batches the results, but claims go through the urgent path. This needs measuring (section
  6) before any redesign.
- **Hashing runs in the leader.** Files over 8 MB are hashed by `core/sha256.js` in JS, in 4 MB slices, on the
  thread that also runs search and the writer (`stages/hash.js`). The io lane runs two of these at once.

### 4.2 FTS write amplification (shared schema, both engines)

`doc_text` is the external content of `fts_docs` (10 columns) and `fts_names` (trigram). The `AFTER UPDATE`
trigger (`schema.sql:149`) deletes the old row from both FTS tables and inserts the new one. FTS5 must re-tokenise
every column to do that, including `content`, which can hold up to 2M chars. Updates per file:

- `setDoc` → `writeDoc` (content written: full re-tokenisation), then `setFlags` → `UPDATE doc_text SET title,
  labels` when the smart title or category words changed: **a second full re-tokenisation in the same
  transaction** (`writer.js:133-206`).
- Each later stage (ocr, labels, video, speech) and every **tag** change (`writer.js:458`) re-tokenises all of the
  row's content again.

For large documents this probably costs the writer more than anything else (est.: hundreds of ms of wasm per 1 MB
document per update). Because the leader is one thread, that time is taken from typing as well.

### 4.3 One leader thread

Search is synchronous (`search.js` header), and the writer yields between transactions while searches wait. The
following also run on the leader:
- `computeStatus()` (`scheduler.js:304`): a `tasks JOIN files GROUP BY stage, state` plus coverage, failure and
  blocked queries, cached for 400 ms and emitted up to twice a second while indexing.
- scan diffing (`diffScan`), the quick-hash backfill (`leader.js` `quickHashTick`) and the JS SHA-256.
- FTS `optimize` and vocab rebuilds (idle only; fine).

### 4.4 Maximum library size

The 100k hard stop is a guess with no measurement behind it. The 25k design point comes from the web-storage
spike (p95 ≤ 200 ms). The first things to break are, probably: as-you-type latency while the writer re-tokenises
(4.2), status queries (4.3), full rescans (4.5), and `rankCap 20000` for common terms. Storage is not the limit:
OPFS quota is a share of the disk, and thumbs.db is capped at 256 MB.

### 4.5 Cost of incremental rescans

`walkHandle` (`fs.js:94`) walks every directory and calls `getFile()` on every file, 32 at a time, to read size
and mtime. That took 2.2-2.5 s for 20k files (measured), which scales to about 10-12 s of I/O for 100k (est.). It
runs:
- on every leader start,
- on focus, when the last scan is more than 10 minutes old,
- **3 s after any FileSystemObserver event**. The observer callback ignores its records, which carry the changed
  handle, the relative path and a type such as appeared, disappeared, modified or moved. A Downloads folder that
  is being written to therefore triggers a full walk every few seconds.

The quick-hash backfill does 100 files every 3 s, so 100k files take about 50 minutes of background reads.

### 4.6 Memory

The budget is spent sensibly: one model-heavy worker at a time, idle kills after 300 s, workers recycled after 500
jobs, and a 100 MP decode cap. The constraint is that the pool sizes are fixed rather than chosen from
`deviceMemory`. That keeps 8-16 GB machines from going faster, and it also does not protect 4 GB devices (one
extract, one tesseract and one whisper worker can already exceed 600 MB).

### 4.7 Multi-tab

Only one tab runs an engine (`tabs.js`). A second tab shows only "Sift is open in another tab. [Use it here]",
which steals the engine and stops all indexing in the first tab. There is no follower mode, and a second tab cannot
even run a search.

### 4.8 Offline and PWA

Offline works: the service worker precaches the shell, models sit in `sift-models-v1`, and `caps.offline` is true
under a controller. `manifest.webmanifest` is minimal. It has no `launch_handler`, which would reuse the open
window and so avoid the second-tab problem for installed users. It also has no `shortcuts`, no `file_handlers`, and
the UI makes no install prompt.

### 4.9 Organize

- One root per plan: items in other roots are skipped with "in another folder: organize one folder at a time"
  (`planner.js:184,252`). `FileSystemFileHandle.move(destDir, name)` accepts a directory handle from another root,
  so this is a policy limit, not an API limit. "Sift never unlinks a user file" (`fsa-ops.js:5`) still rules out
  copy-and-delete, so moves across drives would fail cleanly.
- The only move templates are `{yyyy}/{mm}` and `{yyyy}`. Deduplication keeps one file by `oldest`, `newest` or
  `notDownloads`.
- There are no suggestions. Automatic organizing was a v1 non-goal.

### 4.10 Saved searches and collections

Saved searches exist and are pinned on Home, and tags act as collections. `home().saved` returns `{id, name,
query}` with **no count and no "new since you last looked"**, so a saved search cannot act as a smart folder.

### 4.11 Duplicates

Only exact duplicates are found: full SHA-256, computed only for files whose size matches another file's
(`stages/hash.js`, `query.js:63`). Edited copies, resized photos, burst shots and re-exported documents are never
found.

### 4.12 Export and backup

The user-data JSON (tags, stars, saved searches) has an auto-backup file in Chromium. `exportIndex` writes the
SQLite file, but **there is nothing to import it**. After eviction, a new profile or a new computer, all OCR and
transcription has to run again, which takes hours for a media-heavy library.

## 5. Proposed engine upgrades

Effort: S ≤ 2 days, M ≤ 1 week, L 2-3 weeks (one engineer-agent). "Both" means the Mac engine must change too:
either shared-core logic in both ports with vectors, or a schema migration.

### 5.1 Adaptive worker pools and a separate render worker (M, Low-Med, browser only)

- Choose concurrency from `hardwareConcurrency` **and** `deviceMemory`:
  - extract: `clamp(cores/3, 1, 4)` bulk workers, plus **1 dedicated interactive worker** for thumbnails, page
    renders and `imageSize`, so bulk jobs never wait in front of interactive ones;
  - ocr: `clamp(floor(cores/3), 1, 4)`, limited to `deviceMemory·1024 / 4 / 263 MB`;
  - io: 4.

  Keep the one-model-heavy rule.
- Shrink pools on a `crash_recovered` notice. A tab crash is the risk here, and crash accounting already
  identifies the file.
- Gain (est.): OCR-heavy libraries index about 1.5-2x faster on 8-12 core machines, and thumbnails stay instant
  during bulk extraction.

### 5.2 Coalesce FTS writes (S for part a, L for part b; both engines, writer and repo ports)

- a) In `applyResult`, compute the derived values (`derive`) **before** writing `doc_text`, and write the stage
  columns, title and labels in **one** `UPDATE`. Skip the update when nothing changed. This halves
  re-tokenisation for text results. The writer is a port of `repo.py`, so the Mac makes the same change. No schema
  change; parity is unaffected because the final rows are identical.
- b) v2.x: move `tags`, `title` and `labels` into a small separate FTS table, so that tagging, starring and title
  changes never re-tokenise content. This needs a migration in both engines and SQL changes in `core/plan` (bm25
  across two tables). Do it only if the perf job shows tagging large documents is slow.

### 5.3 Take load off the leader (M, Low, browser only)

- Hash files over 8 MB in the bulk extract worker using a WASM SHA-256 (for example hash-wasm, MIT, about 20 KB;
  est. 5-10x faster than the JS code). The quick-hash backfill moves there too.
- Make `QueueStatus` incremental: keep per-stage and per-state counters in memory, updated by `applyResult`,
  claims and enqueues, and reconcile them with the full `GROUP BY` every 30 s. Stop emitting `queue` events while
  the page is hidden.
- Optional later step: a read-only search connection is not possible on sahpool (exclusive handles). A second
  thread would need the `opfs` VFS (slower) or a copy, so it is out of scope.

### 5.4 Batch cheap stages (M, Med, browser only)

Add `extractMany(files)` for meta and text on small files (under 256 KB, code and text kinds), claiming up to 20.
Crash accounting would blame the whole batch, so a failed batch retries file by file (bisect). Do this only if the
perf job shows per-task overhead dominates code-heavy libraries.

### 5.5 Similar photos and near-duplicates from perceptual hashes (M, Low, both)

- Compute a **64-bit dHash plus a 64-bit pHash** (DCT of 32×32 grey) from the decode that the thumbnail and OCR
  steps already make (`decodeImage` at 256 px) for images, and from the poster frame for videos (plus duration).
  The cost is a few ms per image (est.) in the extract worker.
- Store the hashes in a new table `image_hashes(file_id PK, dhash INTEGER, phash INTEGER)`, via a schema migration
  in both engines; `migrations/` already exists. The hash function in `core/` takes a grey pixel array, so vectors
  compare the same pixels across ports. Decoders differ slightly, which matches use a Hamming tolerance.
- Search: brute-force Hamming distance over 100k hashes takes milliseconds in JS (est.). Grouping uses 4×16-bit LSH
  bands. Expose this as:
  - query grammar `similar:<fileId>` (a chip such as "Similar to IMG_4821.jpg"), from a "More like this" button
    in the preview;
  - `is:similar` and a Home shelf "Similar photos: N in M groups";
  - a `dedupe` plan with new keep strategies `largest` (most pixels) and `sharpest` (Laplacian variance computed
    with the hash).

  All of these reuse the existing plan → preview → undo flow.
- The Mac computes the same hash with Pillow from the same 256 px decode. The SPEC lists near-duplicate photos as a
  v1 non-goal, so v2 lifts that.

### 5.6 A redistributable CLIP model: labels, photo search by text, similar by content (L, Med, both or browser first)

- MobileCLIP-S0 cannot be published (Apple Sample Code License). Candidates with licences that allow
  redistribution, **to be verified by `tools/vendor.mjs` and recorded in `LICENSES/THIRD_PARTY.md`**:
  - OpenAI CLIP ViT-B/32 (MIT; ONNX conversions exist). q8 is about 88 MB for vision and about 64 MB for text
    (est.), under the 100 MB per-file limit.
  - TinyCLIP (MIT; much smaller, lower accuracy).
  - SigLIP base (Apache-2.0; larger).

  Pick by a quality and size spike.
- One opt-in download gives three features:
  - (1) **photo labels in the browser**, through the existing `labels` stage and zero-shot over `labels.json`
    prompts;
  - (2) **text → photo search** ("dog on a beach"), using image embeddings in the reserved `embeddings` table
    (`col='image'`, float16) and a text-encoder query at search time;
  - (3) **similar photos by content**, which also works where perceptual hashes fail (the same scene from another
    angle).
- Cost (est.): 0.1-0.3 s per image on wasm with 4 threads. It runs in the existing `ml` lane, one model-heavy
  worker at a time.
- The Mac can keep Vision for labels and use the same CLIP model for (2) and (3), or the browser can ship first
  behind a new `imageSearch` capability flag.

### 5.7 Search by meaning for text (L, Med, both)

- The spike already chose **potion-base-8M** (model2vec static embeddings, MIT, 31 MB, 256-d). It measured
  paraphrase MRR 0.93 against 0.00 for bm25 AND, 1,886 chunks/cpu-s and 0.05 ms per query. It needs **no neural
  runtime**: a tokenizer plus a lookup table and a mean. An int8 table would be about 8 MB (est.).
- Embed content, OCR and transcript chunks (about 1,000 chars, at most N per file) in a new `semantic` worker.
  Write float16 vectors to `embeddings` (already in the schema; v1 writes nothing to it). Keep an int8 matrix in
  that worker's memory: 100k chunks × 256 dims ≈ 25 MB, with a brute-force dot product of about 20-40 ms in JS
  (est.) or less with WASM SIMD.
- Fusion: `rrf([bm25_ids, semantic_top10], k=60)` with a cosine floor of 0.35, per the spike. This goes in
  `core/search_flow` (shared: Python first, then the JS port, with vectors). Lexical results stay first-class.
- New capability flag `semanticSearch`. Add the "Found by meaning" reason kind to the contract.

### 5.8 Natural-language queries (M, Med, both: `core/query` and `core/dates` plus vectors)

Today only `today`, `yesterday`, `this|last|past week|month|year`, `last N units` and `<Month> <YYYY>` are
recognised (`query.js:631`). Add:
- dates: a bare month ("march" means the most recent March, only after `in`, `from` or `since`, or next to a type
  word), seasons ("last summer"), "N days|weeks|months ago", "since monday", "before|after 2020", "in 2023",
  "older than 6 months", "this morning".
- types and sizes: "pdfs", "spreadsheets", "slides", "python files", "screenshots", "recordings", "big|huge videos"
  (size above a per-kind percentile), "from my iPhone" (camera).
- Every match becomes a removable natural chip (`natural:true` already exists), which keeps false positives such
  as "march madness" cheap to undo. Add to the vectors a corpus of phrases that must not become chips.

### 5.9 Smarter organize (M for suggestions and templates; L and High risk for cross-root moves)

- **Cleanup suggestions** (`home().suggestions`, engine-computed, each = a query plus a plan request):
  - screenshot piles older than 30 days → `Screenshots/{yyyy}`;
  - installers (`.dmg`, `.pkg`, `.exe`) and archives whose extracted twin folder exists → Trash;
  - exact duplicates; similar bursts (5.5);
  - badly named files → smart-title rename;
  - videos over 1 GB not opened for a year.
- **Templates** (`core/naming`, both ports): `{kind}`, `{category}`, `{camera}`, `{lang}`, `{tag}`,
  `{yyyy}/{mm} {kind}`.
- **Cross-root moves (Chromium):**
  - request readwrite on both roots inside the Apply click;
  - use `fh.move(destDirOfOtherRoot)`, with no copy-and-delete fallback;
  - journal both roots;
  - risk: both permission prompts must fit inside one user activation, and undo must cover two roots. Gate it
    behind a `crossRootMove` capability flag.

### 5.10 Observer-driven incremental rescan (M, Med, browser only)

- Apply `FileSystemObserver` records directly:
  - appeared / modified: `getFile()` that one path, upsert, enqueue;
  - disappeared: mark missing, with move pairing over the same batch;
  - moved: rename the row;
  - unknown or errored: fall back to a full walk.
- Keep the full walk on leader start and at most hourly. Debounce records into writer batches.
- Without the observer (older Chromium), a "names walk" that skips `getFile()` for known paths, plus a rolling
  stat of 5% of known files each pass, keeps focus rescans cheap. The full stat pass catches in-place edits.

### 5.11 Raise the size ceiling (M, Med, browser only)

After 5.2, 5.3 and 5.10, run the perf job at 100k and 250k. Targets: as-you-type p95 ≤ 200 ms **while indexing**,
and focus rescans under 1 s. Then move the design point to 100k, warn at 150k and stop at 250k. Tune `cache_size`
from `deviceMemory` (32 → 64-128 MB on 8 GB or more) and review `rankCap`.

### 5.12 Follower tabs (L, Med, browser only)

- Broker: a SharedWorker (Chromium, Firefox, Safari 16+) hands each new tab a `MessagePort` to the leader tab's
  engine. A follower's `WebEngine` sends the same RPCs over that port; mutating calls are allowed because the
  leader serialises them.
- Leader failover: followers queue on the existing Web Lock, and the first in line opens sahpool when the leader
  tab closes.
- Keep the "Use it here" screen as a fallback where SharedWorker is missing.

### 5.13 PWA upgrades (S, Low)

- `launch_handler: {client_mode: "focus-existing"}`, so installed users never open a second tab.
- `shortcuts` (Search, Add folder).
- An install button driven by `beforeinstallprompt`.
- Optional `file_handlers`, to open a file in Sift and show it with its folder.

### 5.14 Index backup and restore (M, Med, browser first)

- `importIndex(file)`:
  - check `quick_check` and `user_version`, and refuse a newer schema;
  - swap it in for `index.db` (sahpool `importDb`);
  - reconnect roots by name (the user re-picks them; rows are checked by (rel_path, size, mtime) during the next
    scan, and nothing is marked missing until the root is reconnected).
- Extend the Chromium auto-backup to write the index to the chosen folder weekly.
- New flag `importIndex`, and the Welcome sheet gets "Restore index from backup".
- Later: import a Mac index by mapping root paths (the schema is identical). Risky; stretch goal.

### 5.15 Saved searches as smart collections (S, Low, both)

`home().saved[]` gains `count` and `newCount`, counted since a per-saved-search `seen_at` setting (no schema change
if it is kept in `settings`). The UI can then show smart folders with badges. Saved searches can also hold
`similar:` and meaning queries once 5.5 and 5.7 land.

### 5.16 Faster and better speech and OCR (M-L each, browser only)

- **Silero VAD** (MIT, about 2 MB ONNX) before whisper: it skips silence and music, which raises throughput on
  memos and lectures and cuts hallucinations. The Mac already uses it.
- **whisper-base.en** (MIT) as a "Better English speech" option: the "coastal irration" class of error.
- **PP-OCR v5 mobile** (Apache-2.0, about 15 MB est.) spike as "better text reading". It is deferred in the SPEC,
  and is likely faster and more accurate than tesseract on screenshots.
- **WebGPU** (the `webgpu` flag exists): opt-in only, last. It cannot be checked locally (GPU sentinel), and macOS
  CI runners may not expose WebGPU, so test coverage is the main risk.

### 5.17 Document near-duplicates (M, Low-Med, both)

MinHash (128 × 32-bit) over word 5-shingles of `content`, with LSH bands, finds "Report v2.docx" and "Report
final.docx" as near copies. It appears as `similar:<id>` for documents and in the duplicates shelf ("3 near-copies").

## 6. Measurement first: a CI perf job (S-M)

Local browsers are off limits, so every estimate above needs a CI number. Proposal: `tests/e2e/perf.mjs` plus a
`workflow_dispatch` job on macos-15 with Chrome, like the `screenshots` job:
- Generate synthetic libraries on the runner: 25k and 100k files (code, text, small PDFs, generated PNGs with text,
  a few audio clips). Load them by snapshot drop (`setInputFiles` on the directory input), which avoids the native
  picker.
- Record:
  - names searchable (s);
  - files/min per stage;
  - as-you-type p50/p95 **while indexing** and when idle;
  - writer transaction time histogram;
  - `computeStatus` ms;
  - rescan ms (full and incremental);
  - memory from `performance.measureUserAgentSpecificMemory()` (available under COI).
- Upload a JSON and a markdown table as the artifact. Compare against a committed baseline, warn on regressions,
  and never fail on noise.

## 7. Contract and capability additions the UI team should expect

New capability flags (P00 contract, through a SPEC-GAP note): `similarImages`, `imageSearch`, `semanticSearch`,
`crossRootMove`, `importIndex`, `followerTabs`. The Mac sets the flags it supports.

New grammar: `similar:<fileId>`, `is:similar`. New `ReasonKind` values: `meaning` and `similar`.

New shapes:
- `Home.suggestions[]: {id, label, query, count, bytes?, plan:{op, ...}}`
- `Home.saved[].count`, `Home.saved[].newCount`
- `Home.similar: {files, groups, query}`
- dedupe strategies `largest` and `sharpest`
- move templates as listed in 5.9

New RPC: `importIndex(file)`.

## 8. Phased plan

| Phase | Contents | Why first |
|---|---|---|
| 0 (week 1) | CI perf job (6) | Every later step needs numbers and no local browser can run |
| 1 (weeks 1-3) | 5.1 pools and render worker, 5.2a coalesced FTS writes, 5.3 lighter leader, 5.13 PWA, 5.15 smart collections | Cheap and low-risk; makes everything after faster; visible as "snappier" |
| 2 (weeks 3-6) | 5.5 similar photos and near-duplicates, 5.8 natural phrases, 5.9 suggestions and templates | Headline "much more powerful" features, no new model downloads |
| 3 (weeks 6-10) | 5.6 CLIP (labels, photo search by text, similar by content), 5.7 text meaning search | The biggest power jump; needs licence verification and size budgeting |
| 4 (weeks 10+) | 5.10 incremental rescan, 5.11 limit raise, 5.14 index restore, 5.12 follower tabs, 5.9 cross-root, 5.16 VAD, whisper-base.en, PP-OCR, 5.4 batching, 5.17 document near-duplicates | Scale and robustness, gated on the phase 0 numbers |

Pages budget (each file < 100 MB, site well under 1 GB):

| Item | Size (est.) |
|---|---|
| Today: vendor | about 38 MB |
| Today: whisper-tiny.en | 44 MB |
| Today: whisper-base | 80 MB |
| Additions: CLIP B/32 q8 | about 150 MB, two files under 100 MB each |
| Additions: potion-base-8M | 31 MB (or about 8 MB int8) |
| Additions: Silero VAD | 2 MB |
| Additions: PP-OCR | about 15 MB |
| Additions: whisper-base.en | about 80 MB |
| **Total** | **about 440 MB** |

All models are fetched at build time by `tools/vendor.mjs` and never committed. All are opt-in except VAD, which
is small enough to bundle with speech.

## 9. Risks and open questions

- **Model licences** must be confirmed from upstream files at vendoring time: CLIP ViT-B/32 ONNX conversions,
  TinyCLIP, SigLIP, potion-base-8M, PP-OCR v5, Silero VAD. Do not ship anything whose licence is not MIT,
  Apache-2.0, BSD or CC-BY.
- **Memory crashes from bigger pools:** mitigated by `deviceMemory` caps, crash-driven shrinking, and the existing
  crash accounting.
- **Schema migrations in both engines** (5.5, optionally 5.2b) must keep the schema byte-identical and the vectors
  green.
- **Cross-root moves** carry the highest data-safety risk. Keep "never unlink", journal both roots, and add fault
  injection tests like §14.5.
- **Shared origin (§10.9):** more cached models and a backed-up index raise what a hostile same-origin page could
  read. Load-time re-hashing of models stays mandatory, and a dedicated origin (§16.3 Q5) becomes more valuable.
