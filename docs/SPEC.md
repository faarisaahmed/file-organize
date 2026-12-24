# Sift: definitive specification (v1 with the v2 amendments)

Status: **approved for implementation** (revision 2, after the contracts / feasibility / product review).
Date: 2026-12-19. This file is the single source of truth.
Several engineers implement it **in parallel without talking to each other**, so every place where two
modules meet is pinned here exactly. If code and this file disagree, this file wins; if this file is
ambiguous, the owner of the *callee* side decides and documents the decision in a code comment
starting with `SPEC-GAP:`.

Inputs: three design proposals (UX, engine, trust) and twelve feasibility spikes. The spike notes and the
code worth lifting are copied into `docs/spikes/<spike>/` (the scratch directory they came from is
temporary). Every technology choice below cites the spike that measured it. CPU-time figures are used where
wall time was distorted by machine load during the spikes.

**v2 (2026-12-22).** The paragraphs that start with "**v2**" in a quoted block at the top of a section amend it: where they
and the v1 text below them disagree, the v2 paragraph wins. They come from [V2-PLAN.md](V2-PLAN.md), which keeps the reasons,
the pixel values and the work packages of the second version.

Conventions: MUST / SHOULD / MAY as in RFC 2119. Paths are relative to the repo root. "Mac" means the
full desktop version (Python engine), "browser" means the GitHub Pages version (Web Workers + WASM).
"Both" means both. `docs/spikes/X/file` is called *spike ref X/file*.

---

## Table of contents

1. Product scope
2. Decisions (where the proposals disagreed)
3. User interface (shared by both versions)
4. Repository layout and ownership
5. Data model
6. Contracts (engine interface, modules, plug-ins, shared data)
7. Indexing pipeline
8. Search
9. Mac HTTP API
10. Browser engine
11. Organize
12. Privacy guarantees: enforcement and tests
13. Dependencies, vendoring, setup, launcher, CI and Pages
14. Test plan
15. Work packages
16. Defaults chosen and questions for the user

---

## 1. Product scope

Sift ("working name") is a private file organizer whose main feature is search over **what is inside
files**: document text, text in photos and video frames, speech, photo labels, code language and symbols,
and metadata. Organizing is light and mostly virtual (tags, star, saved searches, automatic categories).
The only actions that change files on disk are Rename, Move and Trash; each is previewed, journaled and
undoable.

### 1.1 The user's request, phrase by phrase

| Phrase in the request | v1 feature | Mac | Browser |
|---|---|---|---|
| "very useful file organizer" | Tags (a tag *is* a collection), star, saved searches, automatic categories (`is:screenshot` ...), duplicate finder ("Keep one of each…"), Rename / Move / Trash with preview, journal and undo, "Badly named" cleanup | all (Move: same drive only in v1) | all; Rename/Move/Trash only in Chromium (File System Access API) |
| "very powerful search options" | One search box; free text with stemming, phrases, prefix, OR, NOT, NEAR, field prefixes, filters (`type: kind: ext: lang: tag: label: in: date: on: before: after: modified: size: has: is:`), natural dates ("last week"), suggestion chips, "Found in" scope (name / document text / text in images / what was said / code), typo correction, substring on names, "did you mean" | all | all |
| "Nice but simple ui" | One window, one search field, results with a reason line, a preview pane, home shelves with "Try searching" examples from the user's own files; no sidebar; six Settings sections; capability flags hide what an engine can't do | same UI | same UI |
| "detect text in photos" | OCR of images and scanned PDF pages, with the matched line outlined in the preview | Apple Vision, accurate level, 14 languages, built in | tesseract.js (English) built in |
| "or videos" | On-screen text in video frames with timestamps; embedded subtitles | ffmpeg + VideoToolbox + Vision smart gate, automatic (needs Homebrew ffmpeg, §16.3 Q3) | mediabunny + WebCodecs + tesseract, automatic for videos up to 20 min (longer with one click in the preview) |
| "keep everything safe and private" | Zero third-party requests at runtime; files never uploaded; localhost-only server with token/Host/Origin checks; nothing changes files except previewed, journaled, undoable actions; deletes go to Trash; private-file defaults; export and wipe | yes | yes (shared-origin caveat, §10.9) |
| "have audio to text tools for better search" | Speech-to-text of audio and video audio tracks with "Said at 2:05" moments; one-time model download, offered pre-ticked on the Welcome sheet | whisper.cpp `base` on Metal + Silero VAD; 148 MB; multilingual | whisper-tiny.en via transformers.js; ≈ 58 MB (44 MB model + 14 MB runtime); optional multilingual `base` |
| "allow tons of file formats" | ~400 extensions detected; text from PDF, Office (docx/xlsx/pptx/doc/xls/ppt), OpenDocument, iWork, RTF, HTML, EPUB, email (eml/mbox), notebooks, archives (member names), data files, subtitles, fonts; metadata from images (EXIF incl. HEIC), audio tags, video tracks | spike formats | spike web-formats |
| "recognize programming languages" | Language detection for ~590 programming languages from one shared `languages.json` (GitHub Linguist v9.8.2 + overrides); code symbols indexed and split (`parseInvoice` → parse invoice); `lang:` filter; syntax-highlighted preview | `sift_lang.py` | `lang.js` (identical output on 3,713 files) |
| "be very easy to organize and use" | Automatic categories and smart titles, suggestion chips instead of syntax, one-click tag suggestions, selection bar, ⌘Z undo | yes | yes |
| "so I don't need to give paragraph long titles to each file" | Smart titles shown in place of junk names (from embedded title, top OCR line, first spoken sentence, main code symbol, or a metadata title such as "Photo · 3 Mar 2024 · iPhone 13" that is never empty for media); findable by content so names stop mattering; `is:unnamed` + previewed batch rename to `YYYY-MM-DD Title.ext` | yes | yes |

### 1.2 Parity table (what differs, and why)

| Area | Mac app | Browser, Chromium (Chrome/Edge/Arc) | Browser, Safari / Firefox | Why (spike) |
|---|---|---|---|---|
| Files | Any folder or drive, indexed in place, live watching (FSEvents hint + reconcile) | Folder picker; handle persisted; rescan on focus (≤ every 10 min) + FileSystemObserver hints | **Snapshot mode**: `<input webkitdirectory>` / folder drop, read-only, re-drop to refresh | web-storage: no FS Access API outside Chromium |
| Text in photos | Vision accurate, ~0.2 s/image | tesseract fast-eng 0.7–2.3 s/image | same | ocr, web-ocr |
| Photo labels | Vision, 1,303 labels, built in | v2: TinyCLIP-39M q8 (MIT), 168 prompts, 88 MB opt-in; also photo search | same | ocr, web-ocr |
| Speech | whisper.cpp base, 7–43× realtime, multilingual | whisper-tiny.en, ~4–7× realtime; multilingual base 80 MB optional | same; WebKit: ogg/opus/webm audio skipped | speech, web-speech |
| Video text | any codec ffmpeg decodes; automatic; needs Homebrew ffmpeg | WebCodecs; automatic ≤ 20 min | Firefox: no HEVC; WebKit: no AV1 | video, web-ocr |
| Search by meaning | **not in v1** (v1.1, both versions) | not in v1 | not in v1 | search (browser port unmeasured; cut for scope) |
| Rename / Move / Trash | all indexed roots, **same volume only** in v1; system Trash | inside one root; `_Sift Trash/` folder in that root | **not available** | web-storage |
| Open / Reveal / Quick Look | default app (risky types revealed, not run), Finder, native Quick Look | images/audio/video/PDF/plain text open as a copy in a new tab; every other type downloads; in-app preview | same, only while the dropped folder is still in this page session | shell, review |
| Index location | `~/Library/Application Support/Sift/` | OPFS (rebuildable cache) + user-data snapshot in `journal.db` | same; WebKit private window = memory only; Safari deletes site data after 7 days without a visit | web-storage |
| Tabs | one window | one active tab; other tabs offer "Use it here" | same | web-storage |
| Origin | `127.0.0.1:<random port>`, Sift only | `faarisaahmed.github.io`, **shared with the owner's other Pages sites** (§10.9, §16.3 Q5) | same | review (`gh api`) |
| Design size | 200k files (p95 ≤ 100 ms for 4+ letters) | 25k files design point, warn at 50k, scan stops at 100k (p95 ≤ 200 ms) | same | search, web-storage |

Everything else is identical: layout, shortcuts, query language, chips, categories, smart titles, ranking,
schema, preview behaviour and visuals. The SQL schema is byte-identical (web-storage: 37/37 queries gave
identical totals and top 10 between sqlite-wasm and native).

### 1.3 Non-goals for v1

> **v2.** Now in: search by meaning (both versions), photo search by description and photo labels in the browser, better text in
> photos in the browser (PP-OCRv5, opt-in), better English speech in the browser, natural phrases, sort by size and name, a
> sidebar. Still out, planned for v2.1: WebGPU, near-duplicate photos and documents, multilingual meaning search, photo search by
> description on the Mac (it keeps Apple Vision's labels), index backup, cleanup rules, moves between folders in the browser.
> Everything else in this list stays out.

- Search by meaning (both versions; v1.1; the `embeddings` table is kept so v1.1 needs no migration); free-text
  CLIP image search ("dog on a beach"); WebGPU paths; PP-OCR "better text reading" in the browser (v1.1).
- Moving files between volumes (Mac) or between roots (browser); transcoding media for playback; using Sift in
  two browser tabs at once; whisper `tiny` on the Mac.
- Faces/people, near-duplicate photos, place names from GPS (only `has:gps`), maps.
- Photos library (PhotoKit), Mail, Messages; reading iCloud "dataless" placeholders (name + metadata only).
- Automatic or scheduled organizing, rule engines, folder moves/renames (files only: folders, bundles and
  symlinks are skipped with "folders and links can't be organized yet"; dataless iCloud files are skipped at plan
  time and at apply), permanent delete,
  writing Finder tags or any metadata into files, cross-root moves in the browser, organize in Safari/Firefox.
- A separate "collections" concept, tag colours/hierarchy, sort by name/size, themes, density settings.
- Bitmap subtitle OCR (PGS/VobSub), HDR tone mapping, handwriting-specific OCR, speaker diarisation,
  whisper small/large models.
- Telemetry, crash reporting, auto-update, any cloud feature, sync between Mac and browser indexes
  (JSON export/import covers moving between them).
- Windows/Linux desktop builds, mobile-optimised UI, multiple libraries, plugins.
- ffmpeg.wasm (GPL), 7z-wasm (LGPL + unRAR restriction), SheetJS 0.18.5 (CVEs); index encryption.
- Signed/notarized .app or DMG; bundling a static ffmpeg (Homebrew ffmpeg is required for audio/video on Mac).

### 1.4 Targets

| | Mac (200k files) | Browser (25k files) |
|---|---|---|
| Names searchable after adding a folder | ≤ 15 s (scan 30–41k files/s, shell) | ≤ 5 s for 20k files (FS Access scan 2.2–2.5 s) |
| Document text searchable | ~30 min idle M1 | ~1–3 min for text-only libraries (500–645 docs/s index) |
| As-you-type p95, 4+ letters | ≤ 100 ms CPU | ≤ 200 ms |
| Rare/mid term ranked with snippets, median / p95 | ≤ 10 / 30 ms | ≤ 15 / 60 ms |
| Common term | ≤ 50 / 90 ms | ≤ 60 / 150 ms |
| 3-letter prefix while typing | ≤ 50 / 300 ms | ≤ 100 / 400 ms |
| Filter-only | ≤ 10 / 40 ms | ≤ 10 / 40 ms |

---

## 2. Decisions

> **v2** amends three decisions. **1:** there is a sidebar (§3.1); every item in it still only runs a query, so the one mental
> model stays. **2** stands: tags are the user's collections; the sidebar's "Collections" are Starred and the automatic
> categories. **9:** semantic search is in (§8.7). New: **no new RPC methods**; v2 travels through existing methods, new optional
> fields, settings keys and capability flags, so the Mac's HttpEngine and the browser stay compatible by construction.

Each line: the choice, the alternative rejected, and why.

1. **Search-first IA with no sidebar (UX)** over a three-pane library sidebar (engine/trust). Every view
   (home shelves, categories, tags, saved searches, duplicates) is a query shown as pills; one mental model
   and one back stack. The request asks for "nice but simple".
2. **No separate collections (UX)**; tags are collections. Engine/trust kept both; two overlapping concepts
   add UI and schema for no findability gain. The export format has no `collections` field.
3. **Physical organize = Rename, Move, Trash, Dedupe only (UX + trust safety)**; no rule engine (trust's
   "Tidy rules"). "Select all results → Move to folder with `{yyyy}/{mm}`" covers the rule use case.
4. **Every physical change is previewed (user rule) including Trash.** UX wanted Trash without a dialog;
   the user's rule says "previewed". Trash shows a compact confirmation popover listing the files; Enter
   confirms; an Undo toast follows.
5. **Plan → preview → apply with `plan_hash` (trust).** Apply is refused unless it carries the hash of the plan
   the user saw. Write-ahead journal in a **separate journal database** (trust), so rebuilding/wiping the index
   never loses undo history. Batch ids are ULIDs so `_Sift Trash/<batch>` folders never collide after the
   browser evicts its storage.
6. **Schema: engine proposal's ten-column search document** (`labels` and `meta` columns added to the search
   spike's eight) with bm25 weights 10/6/5/2/2/3/1.5/1/0.8/0.6. User tags (strong intent) and machine labels
   (weak evidence) must not share a weight.
7. **`files.kind` is the 18-kind fine taxonomy of `filetypes.json`** (web-formats, agrees with Mac
   `sift_detect.py` on 114/114); the UI and `type:` use 7 coarse groups mapped in `filetypes.json`.
8. **Python is the source of truth for shared logic; JS must match JSON vectors** (engine). Extractors are not
   vector-tested; they have recall floors.
9. **Semantic search moves to v1.1 for both versions (review)**, over "Mac v1 opt-in": the user did not ask
   for it, it broke parity, and it added a lane, a model, a 128 MB matrix, fusion and two UI states. The
   `embeddings` table stays in the schema.
10. **Tesseract is part of the browser app (lazy, same-origin), not an opt-in download (UX/engine)**: 6 MB
    loaded on first image like pdf.js; models that need a decision (speech, labels) are opt-in.
11. **One ONNX Runtime build in the browser**: the plain `ort-wasm-simd-threaded` build of
    `onnxruntime-web@1.31.0-dev.20260914-8d85527a0` (the version transformers.js 4.3.2 pins; 14.3 MB, 653 MB
    RSS in web-speech) for whisper and TinyCLIP. The asyncify build (26.9 MB, WebGPU only) is
    not shipped. PP-OCR is deferred to v1.1, so no second runtime exists.
12. **Mac HTTP API is RPC-shaped (`POST /api/<method>`)** mirroring the engine contract 1:1, plus a few
    GET routes for media and SSE. One generic HttpEngine, one dispatch table, a trivially complete route
    inventory test. Engine proposal's per-resource REST was rejected as more surface for no benefit.
13. **Ids are integers (JS numbers) at every boundary**, not strings: SQLite rowids, safe below 2^53.
14. **Reason line shows content first**: display priority symbols > content > ocr > transcript > labels >
    tags > title > meta > path > name; line 1 already highlights name matches. (UX listed name first,
    which hides the "why" whenever the name also matches.)
15. **Snapshot mode does not copy file contents into OPFS (trust)**; extracted text and thumbnails survive,
    previews of originals need a re-drop. Copying duplicated sensitive bytes and ran at 42 files/s in Firefox.
16. **Worker sandbox on Mac denies network only**, proven only for a one-shot whisper.cpp subprocess. P02's
    first-week lane test (R15) runs every lane through the exact wrapper; a lane that fails runs unsandboxed and
    the Privacy pane says so. Independently of the sandbox, every ffmpeg/ffprobe call goes through one wrapper
    with `-protocol_whitelist file,pipe` (§12).
17. **`quick_hash` uses SHA-256** (truncated), not the shell spike's blake2b: the browser's `crypto.subtle`
    has no blake2b, and cross-engine import matching needs identical values.
18. **Mac install = Terminal one-liner (UX) that downloads a release tarball with `curl`** (pinned tag, SHA-256
    templated into `install.sh`), not `git clone`: no Command Line Tools needed. The `Sift.app` stub is built
    once in CI on macos-14, ad-hoc signed, shipped inside the tarball and never rebuilt on the user's Mac, so
    its code identity (and the TCC grants tied to it) survives updates. No auto-update.
19. **Pages deploys from `v*` tags (trust)**, gated by the network audit; CI on every push/PR.
20. **Browser video text is automatic for ≤ 20 min videos (UX)**; it needs no download (tesseract).
21. **Browser thumbnails and video frames live in a separate sahpool database `thumbs.db` as BLOBs**
    (web-storage: per-file OPFS overhead dominates; SQLite blobs avoid it).
22. **Search orchestration is shared core code (review)**: tier choice, name-substring merge, fuzzy and
    did-you-mean, facets post-processing, home shelves and matches live in `core/search_flow.{py,js}` over a
    tiny synchronous `db.all(sql, params)` adapter, vector-tested against a committed corpus. Writing it twice
    (Mac API + browser engine) without vectors was the largest parity risk.
23. **Thumbnails, page renders and video frames are rendered on demand in a render worker, never as queued
    tasks (review)**: tasks are keyed `(file_id, stage)` and could not express sizes; PDFium is not
    thread-safe, so nothing is decoded in the Mac server process.
24. **One active browser tab (review)** over leader/follower forwarding: other tabs show "Sift is open in
    another tab. [Use it here]". Removes BroadcastChannel forwarding and two unverified Safari risks.
25. **Organize moves stay on one volume in v1 (review)**: cross-volume copy/verify/trash is refused at
    planning ("different drive: not supported yet").
26. **Trashed files keep their index row (`status='trashed'`) until purged (review)**, so undoing a Trash
    restores tags, star and extracted text.
27. **The browser app stays at the user's URL (user decision)** although that origin is shared with the
    owner's other Pages sites; Sift limits what it stores and wipes, discloses the risk, and asks the user
    (§10.9, §16.3 Q5) whether to move to a dedicated origin.
28. **Closing the Mac window keeps Sift reading while work is pending (review)**; ⌘Q / Dock → Quit end it.
29. **On battery the Mac throttles instead of pausing (review)**; heavy lanes pause only in Low Power Mode,
    below 20% battery or at serious/critical thermal state.
30. **ffmpeg stays the Mac audio/video decoder** (speech and video spikes). The review proposed AVFoundation as
    the default decoder; no spike measured it, so it is risk R14 and part of §16.3 Q3, not a v1 choice.
31. **Did-you-mean works on porter stems and shows a real word (review)**: candidates come from `vocab`
    (stems), the typed word is stemmed by SQLite itself through a temporary FTS5 table, and the displayed
    correction is the surface form read back with `snippet()` (§8.3). Verified on SQLite 3.39.5.

---
## 3. User interface (shared by both versions)

The UI is plain ES modules + CSS in `site/app/`, no framework, no build step. GitHub Pages serves it at
`/file-organize/app/`; the Mac app serves the **same directory** at `/` of `http://127.0.0.1:<port>/`.
The UI never checks the user agent; it reads `engine.capabilities` (§6.5; `createEngine` sets
`engine.capabilities = engine.info.capabilities`) and hides what is unavailable.

### 3.1 Information architecture

> **v2.** Left to right: a translucent **sidebar** (232 px: Home, Recents; Library with counts per type and the code languages;
> Collections; Tags; Saved searches with a count and "N new"; "+ Add folder" and the privacy line), then the content: a 52 px
> **toolbar** (back, forward, the search field in the middle, status, settings, ⋯), a 44 px **filter bar** (filters left; count,
> sort and list/grid right) and the results or Home. The **inspector** (preview pane) shows only while a file is focused and the
> window is at least 1,000 px wide. The selection bar became a floating **capsule**, for two or more files. Under 1,000 px the
> sidebar is a drawer and the preview a slide-over; phones get the layout below 760 px. ⌘⌥S (Ctrl+Alt+S) toggles the sidebar
> (`ui.sidebar`). The minimum Mac window stays 760 × 480; the Mac window has real vibrancy behind the sidebar on macOS 13+.
> The back stack also drives the browser's Back and Forward (`history.pushState` with the **unchanged** URL): queries still never
> reach the address bar. The sample library (`?demo`) shows a chip "Sample library · Use my own files" in the toolbar.

```
Window (min 760×480)
├── Top bar: [◆ Sift] [search field: pills + input ................ ⌘K] [status pill + lock] [⚙]
├── Chip row: up to 6 suggestion chips from facets of current results · "More filters…"
├── Main
│   ├── empty query → Home: Recent (8) + Shelves
│   └── query       → Results (list or grid) | Preview pane (40% width, min 360 px)
├── Selection bar (bottom; only when ≥ 1 selected): N selected · Tag · Star · Rename… · Move… · Trash · Reveal · ×
└── Sheets (modal overlays): Welcome · Activity · Settings · Shortcuts · Organize preview · Helpers download
    Toasts (bottom-left) · Banners (top of main, one at a time, highest severity first)
```

There is no sidebar and no folder browser. `in:Taxes` is a filter reached by clicking a folder name in a
result's meta line ("Show everything in Taxes"). ⌘[ / ⌘] move through an in-app back stack of query states;
**the stack is never written to the URL** (queries stay out of browser history and sync). Clicking **◆ Sift**
pushes the current query onto the back stack, clears `q` and shows Home.

Under 1,000 px window width the preview becomes a slide-over from the right (→/Enter opens, ←/Esc closes).

### 3.2 The search field and pills

> **v2.** Placeholder: up to three searches that find something in the user's own files (`home.examples`) in turn, else "Search
> inside your files"; the sample library uses `info.examples`. **Suggestion palette** (`views/suggest.js`): under the field, on
> ⌘K, on typing and on ↓: filters read from the typed text, five name or title matches, recent (`search.recent`) and saved
> searches, and actions (only actions after ">"). ↓↑ move, Enter applies, Esc closes it before it clears the text. **Typing
> state:** the no-results screen appears only once the search has settled (600 ms or Enter); before that "Keep typing to search
> inside files". **Auto-preview:** in a window of at least 1,000 px the top hit of a settled search is previewed (`previewId`,
> not a selection). **Natural phrases** (§8.1) cover types, sizes and languages too, not only dates.

- A flex container holding **pills** followed by a plain `<input>` (not contenteditable).
- Source of truth: the query string `q`. The UI keeps `pills: Chip[]` and `text: string`;
  `q = pills.map(p => p.raw).join(' ') + (text ? ' ' + text : '')`.
- After every search result arrives, chips whose `raw` span lies inside `text` (spans are given in
  code points by the engine, §6.1 `Chip`) are moved out of `text` into `pills`. Typing `type:pdf ` therefore
  becomes a pill within one debounce.
- Backspace at caret 0 selects the last pill; a second Backspace removes it. Clicking a pill opens a small
  popover with alternatives for its key (Type: Images / Videos / …; Date: presets) and "Remove".
- **Natural date pills** (`chip.natural === true`, e.g. "last week") render with a dotted outline and tooltip
  "Sift read this as a date". Removing one puts the words back into `text` wrapped in double quotes
  (`"last week"`), which the parser treats as a phrase, not a date.
- Kind words ("photos", "recordings") are not converted. If the engine returns a `kind` facet matching a
  typed kind word, that chip is moved to the first slot and highlighted ("Only Photos (34)").
- Placeholder: `Search inside your files — try "wifi password" or "invoice march"`.
- 1–2 characters: names-only search; faint hint below: "Searching names. Type 3+ letters to search inside files."
- Timing: input debounce `constants.typing.debounceMs` (120 ms) → `search(q, {mode:'typing'})`; after
  `settleMs` (600 ms) idle or Enter → `search(q, {mode:'submit'})` plus `facets(q)`. Both use the default
  channel `'main'`; supersession is keyed on **(method, channel)** (§8.9), so a newer `search` supersedes only
  older `search` calls and a newer `facets` only older `facets` calls. Previous results stay on screen until
  new ones arrive (no empty flash).
- **Scope pill**: when `result.scope` is set (every positive word carries the same field prefix, §8.1), the
  prefixed words are shown as plain words plus one pill "In: what was said" (labels: `name` "In: file names",
  `content` "In: document text", `ocr` "In: text in images & videos", `transcript` "In: what was said",
  `symbols` "In: code"). Removing the pill strips the prefixes from `text`.
- "Copy query" (⋯ menu) copies `q`. Pasting raw syntax produces pills after the next result.
- Did-you-mean: if `result.corrected` is set, show above results: "Showing results for **passport lisbon**.
  Search instead for *pasport lisbn*" (link re-runs with `{noCorrect:true}`). If `result.didYouMean` is set
  (results exist but few), show "Did you mean **…**?".

### 3.3 Suggestion chip row

> **v2.** Replaced by the **filter bar**: Type, Date, Folder, Tag, Starred and ⋯ (Size, Language, Found in). Each opens a short
> menu with counts from `facets(q)` (on Home from `home()`), shows its active value, and writes a pill: pills stay the only filter
> state. A filter that cannot narrow anything is not shown.

At most 6 chips, then "More filters…". Built **only** from `facets(q)` (§8.8), in this order:
1. kinds present (if more than one), count desc: "Photos 34";
2. one date bucket that splits results usefully: Today / This week / This month / This year / Older;
3. top folder if it holds ≥ 30% of hits: "In Downloads 9";
4. top language if code is among hits: "Python 5";
5. top tag or category: "Tagged home 2", "Screenshots 3".
Above `rankCap` hits only (1) is shown. Tab accepts the first chip. A chip click appends its `raw` filter
to `q` (as a pill) and re-runs.

**More filters… (F)**: popover with Type, Date (presets + from/to), Size (presets), Folder (list of roots and
their top folders), Tag, Language, **Found in** (Anywhere · File name · Document text · Text in images & videos ·
What was said · Code: rewrites every free-text word `w` / phrase `"a b"` in `text` to `name:w`, `content:w`,
`ocr:w`, `said:w` or `symbol:w`; Anywhere removes prefixes), Starred.
Each control only writes query syntax; there is no other filter state.

### 3.4 Home (empty query)

> **v2.** Top to bottom: the **first-run card** (live progress; "All set" and the examples when the queue is idle, until five
> searches have been made or it is dismissed); **story shelves** of picture cards: Recently added (`home.added`), Names Sift
> fixed, Screenshots with text, Things you said; one row of types; saved searches as cards with a count and "N new"; tags; tidy
> up ("12 files have unclear names", "Name them for me", duplicates); folders. Empty shelves are hidden and the order is fixed.

```
Try searching                                                   [×]  (first 7 days; examples from YOUR files)
  Text in a screenshot: "quota exceeded" · Said in a recording: "blue drawer" · Code: "parse_invoice"
Recent                                                          (8 rows, newest mtime first)
  ▸ "Lease agreement - Draft 2"       Untitled 3.docx      2 h ago
  ▸ "OK so the wifi password is…"     recording.m4a        yesterday
                                                              Show all →  (empty query, sort newest)
Shelves
  ☆ Starred 14   Screenshots 412   Photos 3,120   Scans & documents 88   Receipts 37
  Recordings 20   Screen recordings 9   Music 61   Code 1,204 (Python 610 · TypeScript 311 · …)
  Tags: home 22 · taxes-2024 41 · work 130 · +5
  Saved: "receipts 2024" · "lease stuff"       (none yet: "Save a search with ☆ to keep it here.")
  Cleanup: Duplicates 63 files (1.2 GB) · Badly named 412 → Give readable names   (each only if > 0)
```
Each shelf item runs its query: `is:favorite`, `is:screenshot`, `is:photo`, `is:scan`, `is:receipt`,
`is:recording`, `is:screen-recording`, `is:music`, `type:code`, `lang:python`, `tag:"home"` (tag queries are
always quoted by `home()`), a saved search's query, `is:duplicate`, `is:unnamed`. "Give readable names" runs
`is:unnamed`, selects all loaded rows and calls `actions.rename(ids)` (§3.14), which opens the Rename
organize preview filled from `suggestNames`. "Try searching" items run their `query`; the row is shown while
`now − settings['ui.firstRunAt'] < 7 days` and `home.examplesDismissed` is false; × sets it true. Empty
shelves are hidden. Data comes from `home()` (§6.2).

### 3.5 Results

> **v2.** Rows are 64 px with a 44 px thumbnail; smart titles have no quotes, the real file name moves to line 2, and code reasons
> show the source line with its number. **Every** hit has a reason. New reasons: `meaning` ("Similar meaning") and `looks` ("Looks
> like"). Tiles are fluid from 176 px and 4:3; code and text show their first lines. Sort: Relevance, Newest, Largest first, Name
> (`SORT_VALUES`). When no file has all the words, `tier:'closest'` lists files with some of them under "No file has all these
> words. Closest matches:", with a "Remove" chip for each word that is in no file (`result.missing`).

```
12 files        ☆ Save search    Relevance | Newest    ▤ ▦        "3 new matches ↑" (pill, when present)
┌────┐ Router sticker - "WiFi Password: …"                           ☆ ◌
│img │ IMG_4821.jpg · Downloads · 3 Mar 2024
└────┘ [T] Text in photo: "WiFi ‹password›: 7Hq…"   +2 more
...
Still reading: 1,240 photos, 6 recordings. Results will update.        (only when relevant)
```

**Row anatomy** (list mode, 64 px tall, 40 px thumbnail, `role="option"`):

| Part | Content | Rules |
|---|---|---|
| Thumbnail | if `hit.hasThumb`: `<img src=await engine.thumbnailUrl(id, {size:96})>`; else, or on `null` / load error, the kind icon | lazy; only for rows in view; never retried for the same id until a `library` event lists it |
| Line 1 (14 px, semibold) | `hit.smartTitle` (in quotes) if `hit.junkName`, else `hit.name` | query words highlighted by UI-side case-insensitive match of `result.terms` |
| Line 2 (12 px, `--text-2`) | filename (only when line 1 is a smart title) · folder (last path component, clickable → adds `in:"<folder>"`) · relative date (`hit.date`) · duration for media | |
| Line 3 (reason line) | reason icon + reason label + snippet (`hit.reason.snippetHtml`, inserted with `setMarkedHtml`, §3.12) + "+N more" (`hit.moreReasons`) | label from table below |
| Right edge | star (hover/selected/starred), status glyph: ◌ `hit.pendingDeep`, ⚠ `hit.error` non-null (tooltip = §6.4 label), ⏏ `hit.status === 'offline'` | glyphs have `aria-label` + tooltip |

**Reason labels** (UI maps `reason.kind`, §6.1, to these strings):

| `reason.kind` | Label | Click in preview |
|---|---|---|
| `filename` | "Filename" | none |
| `title` | "Title" | none |
| `tag` | "Tag: receipts" (first matching tag) | none |
| `label` | "Looks like: receipt" | none |
| `folder` | "Folder: Taxes/2023" | none |
| `code` | "In code: `parse_invoice`" (if `reason.symbol`), else "In code, line 42" | scroll to `reason.line` |
| `page` | "Page 3" | render page `reason.page` |
| `text` | "In text" | scroll to first highlight |
| `meta` | "Details" | none |
| `photo_text` | "Text in photo" | outline `reason.box` |
| `screenshot_text` | "Text in screenshot" | outline `reason.box` |
| `scan_page` | "Page 2 (scanned)" | render page |
| `video_text` | "On screen at 0:41" | seek to `t − 1 s`, show frame |
| `speech` | "Said at 2:05" | cue player at `t − 2 s` |

**Grid mode** (▦, 160 px tiles, caption = line 1, reason line on hover/focus) is chosen automatically when the
query has a chip `type:` resolving to the `photos` or `videos` group, or `is:photo|screenshot|screen-recording`,
or ≥ 80% of the first page's hits are in group `photos`/`videos`. Otherwise list. **G** overrides the automatic
choice for the current query only (stored in the back-stack entry, not in settings). There is no `ui.layout`
setting.

**Save search** (☆, shown when `q` is non-empty; also ⌘S and the ⋯ menu) calls `actions.saveSearch()` (P12).

**Sorting**: Relevance | Newest only. Empty and filter-only queries default to Newest.

**Paging**: 50 rows per fetch (`limit:50`), virtual scrolling, up to 1,000 rows; then a final row
"12,400 matches. Add a word or a chip to narrow down."

**Live updates**: on a `library` event (§6.3) the open query is re-run quietly at most every 5 s. New ids
not in the current list are **not inserted**; a pill "N new matches ↑" appears; clicking it (or scrolling
to top) applies the new result. Changed rows already shown update in place.

**Partial-results line**: shown when `result.pending` has any non-zero count and the query has text words:
"Still reading: 1,240 photos, 6 recordings. Results will update."

**Short-prefix and typing**: see §3.2.

### 3.6 Preview pane

> **v2.** Order: title and Open, star, ⋯; **why it matched**; media; the kind's own part; facts; tags; all text. Sound has a player
> with a tick at every match; recordings and videos share a **timeline** of what was said and shown. **Quick Look**
> (`views/quicklook.js`): Space opens the file large, arrows move through the results; on the Mac Space keeps the native one. With
> two or more files selected the pane sums them up. A file that has no playable address (the sample library) shows its frame and
> timeline, and nothing about playing.

Skeleton (all kinds):
```
Title (smart title or filename)                                        [☆]
filename · size · date (taken/modified) · folder path (each segment clickable → in:)
┌ media area (kind-specific) ┐
Why it matched   ← up to 5 of engine.matches(id, q); [ and ] step; click = jump
Facts line: labels ≥ 0.6 / language ("Python, detected from shebang") / pages / duration / camera
Tags  [chip ×] [chip ×] [+ add]     Suggested: [receipts +]         (one click; × dismisses)
[Open] [Reveal] [⋯ Rename… · Move… · Trash · Save search · Copy path (Mac) · Show all text · Copy query]
```
On selection the UI calls `engine.prioritize([id])` (P0, §7.4) and `engine.markOpened(id)` only on Open.
"+ add" calls `actions.tag([id], anchorEl)`; Rename…/Move…/Trash call `actions.rename([id])`,
`actions.move([id])`, `actions.trash([id], anchorEl)`; a suggested tag click calls `engine.tagFiles([id],[name])`
and × calls `engine.dismissLabel(id, name)` (§3.14). Open shows the toast "Shown in Finder" through
`actions.toast()` when `open()` returns `revealed:true`.

All media URLs come from the **async** URL methods of §6.2 (`await engine.mediaUrl(id)` etc.); the preview
calls `engine.releaseUrl(url)` for each URL when it unmounts.

**Text with highlights**: `getText(id, {col, q})` returns raw text plus `marks` (code-point ranges, §6.1
`TextSlice`); the preview builds text nodes and `<mark>` elements itself with `cpSlice` (from
`engine/core/cp.js`), never `innerHTML`. `[` / `]` step through `marks`.

| Kind (group) | Media area | Why-it-matched click |
|---|---|---|
| image | image fitted (`mediaUrl(id)`, or `thumbnailUrl(id,{size:1024})` if not displayable, e.g. HEIC in Chromium); matched OCR line(s) get a 2 px `--accent` outline + 15% fill positioned from `box` (normalised x,y,w,h, top-left origin, EXIF rotation applied) | pulse box (2 × 300 ms), scroll into view |
| pdf / scanned pdf | page image `pageUrl(id, n, {width:1200})`; ‹ n/N › | jump to page |
| document / text / ebook / email | reading view from `getText(id, {q})` (max 70ch), all `marks` highlighted, scrolled to first; Mac: Space = native Quick Look | scroll to occurrence |
| code | highlight.js view with line numbers, language badge, collapsible symbol outline (`file.symbols`) | scroll to `reason.line`, flash |
| audio | `<audio src=mediaUrl(id)>` cued at first hit − 2 s; transcript list `[2:05] text…`: one row per `TextSlice.segments` entry of `getText(id,{col:'transcript', q})`, row text = `cpSlice(text, charStart, charEnd)`, rows overlapping a mark highlighted, "▶ Play from here" | seek + play |
| audio (MIDI) | the same player bar over a small Web Audio synth (`preview/midi.js`, `preview/_synth.js`): the page reads the notes with `mediaBytes` and `core/midi`; oscillators and noise only (no sound font, no download, no request); the audio device is opened at the first play and closed with the preview. Below: title, tempo, time, key, tracks, instruments; the lyrics as a timeline | seek + play |
| video | `<video>` with poster = frame at first hit; **moment strip** of up to 8 hit frames (`frameUrl(id, t)`), timeline list mixing speech rows (♪) and on-screen text rows (T); for videos longer than `limits.videoTextMaxSecWeb` without on-screen text yet (browser): button "Read on-screen text (≈ N min)" → `prioritize([id], {include:['video']})` | seek (1 s pre-roll) |
| spreadsheet | sheet names + matched rows as "Sheet1 · row text…" lines | expand row |
| archive | member list, matches first (max 500 shown) | highlight member |
| other / unreadable | large kind icon + "Sift can find this by name, folder, date and tags. It couldn't read inside: *<reason>*." | none |

**Playback fallback**: before mounting `<audio>`/`<video>` the preview checks
`document.createElement(tag).canPlayType(file.mime)`; if it returns `''` (e.g. mkv, avi, wmv, ogg/opus in
WKWebView/Safari, AMR) the media element is not shown; the transcript, moments and frames still are, plus
"This file can't play here. [Open in your player]" (Mac: `open(id)`; browser: "Open copy" rules of §3.13,
which download it). Moment clicks then only scroll the transcript.

If `file.status` is `offline` → "Connect *Backup SSD* to open this file."; snapshot root without live
files → "Drop the folder again to play or open the original." (thumbnail and text still shown).

### 3.7 Selection, tagging and organize UI

> **v2.** One selected file raises no bar; the capsule (Tag, Star, Rename, Move, Trash, ×) appears for two or more. A **file menu**
> opens on right-click, long press, Shift+F10 and the Menu key on rows, tiles, Home cards and in the inspector. A toast's **Undo**
> applies directly (`undoBatch`); ⌘Z and History keep the preview sheet. Renames are edited in place in the preview list.

- Click selects; ⌘-click toggles; Shift-click range; ⌘A selects all loaded rows.
- Selection bar: `N selected · Tag · Star · Rename… · Move… · Trash · Reveal · ×`; buttons whose capability
  is false are hidden (Safari/Firefox: Tag and Star only).
- **Tag (T)**: popover with autocompleting input (`listTags()`); Enter adds; existing tags of the selection
  show as chips with a dashed outline when only some selected files have them. No colours, no hierarchy.
- **Rename… (R)**: one file → rename popover (P12) with one field prefilled with `suggestNames([id])[0].suggested`
  (or the current name if none); Enter = plan + apply (the field *is* the preview). Several files → Organize preview
  sheet with old → new per row, each editable with a checkbox.
- **Move… (M)**: Mac → `pickDestination()` (native folder dialog); browser → folder tree of the same root
  (`listFolders(rootId, rel)`). Optional "Put into subfolders by date ({yyyy}/{mm})" checkbox. Then the
  Organize preview sheet.
- **Trash (⌘⌫)**: compact confirmation popover listing up to 10 names "+ N more" with button
  "Move N to Trash" (Enter). Its plan is computed when the popover opens; items the planner skips (e.g.
  `no_trash` volumes) are listed with the reason. Then toast "Moved N files to Trash · Undo" for 10 s.
- **Duplicates**: preview of a file in a duplicate group shows "Also at: Downloads/x.pdf, Desktop/x (1).pdf"
  and "Keep this one, trash the others" → Organize preview (`{op:'dedupe', keepId}`). The results header of an
  `is:duplicate` query shows **"Keep one of each…"** with Keep the oldest / Keep the newest / Keep the one not
  in Downloads → one plan over all groups (`{op:'dedupe', strategy}`). The preview lists tags/star that move
  onto the kept file.
- **Organize preview sheet**: title ("Rename 14 files" / "Move 214 files" / "Move 18 files to Trash"),
  totals line, list of rows `src → dst` with conflict badges (`(2)` suffix, skipped reasons), warnings
  (§11.6), primary button naming the action and count, secondary Cancel, footnote "You can undo this from
  History." Apply calls `applyPlan(plan.planId, plan.planHash)`; progress via `batch` events.
- **Undo**: ⌘Z or toast → `planOrganize({op:'undo', batchId})` → preview sheet (one click) → apply. Items
  changed since Sift moved them are listed as "changed since, will not be undone" (§11.8).
- **Recovery dialog** (after a crash; from the `notice` with `code:'organize_interrupted'`, using
  `notice.data = {batchId, done, total}` and `notice.actions`): "Organizing was interrupted after 211 of 412
  files. Nothing was lost. [Undo the 211] [Finish the remaining 201] [Leave as is]" — every action calls
  `recoverBatch(batchId, 'undo'|'finish'|'leave')`; undo and finish open the returned plan in the preview.

### 3.8 Sheets

> **v2.** Welcome has three steps: choose a folder (or look around with the sample files), choose what Sift should understand
> (speech, photos: switches with sizes, on by default unless the browser asks to save data; the Mac has one switch for its
> bundle), and what Sift is doing now. Settings has the sections Sources, Search, Tags, Helpers, Reading,
> Privacy, History and About. Helpers has one card per feature; the meaning table is listed as built in. A helper this engine does not
> offer is never shown or waited for, and a button never offers 0 bytes.

**Welcome (first run, Mac)**:
```
Make your files searchable by what's inside them.
Sift reads files where they are, on this Mac. Nothing is uploaded and nothing is moved.
☑ Desktop  ☑ Documents  ☑ Downloads  ☑ Pictures  ☑ Movies  ☐ Music   [+ Add another folder…]
…or drop folders here                     (macOS will ask once for each of these.)
☑ Also turn speech into searchable text (one-time download, 148 MB from huggingface.co)
Photos app: select photos → File → Export → Export Unmodified Originals → a folder in Pictures.
Sift will pick them up.
                                                                    [Start]
```
On Start the UI calls `addRoot({source:'path', path})` for each ticked standard folder in turn (the server
probes access on a worker thread, so each macOS prompt appears while the sheet reads "macOS is asking about
**Documents**…"); a denial marks the root `needs_permission` and does not block. The standard folders are sent
as `~/Desktop` etc. (the engine expands `~/`, §6.2); `E_CONFLICT` `same_root` counts as already added. If the speech box is ticked
it then calls `downloadModels(['bundle'])`, which runs in parallel with scanning. Home appears immediately.
Dropping folders on the sheet calls `droppedPaths()` (§6.2) and `addRoot` for each returned source.

**Welcome (first run, browser)**:
```
Make your files searchable by what's inside them.
Files stay in this browser. Nothing is uploaded, ever.
[Choose a folder]        …or drop files and folders here
Tip: pick a specific folder like Documents/Taxes or Pictures/Phone.
☑ Also turn speech into searchable text (one-time download, 58 MB from this site)
Works best in Chrome or Edge. For whole-Mac search, get the Mac app →
Restore tags from a backup file…
```
Safari/Firefox add before the button: "This browser can read a copy of a folder, but can't watch it or
change it. Drop the folder again any time to pick up new files." Safari also shows: "Safari deletes a
website's data after 7 days without a visit. Export your tags (Settings → Privacy) to keep them." Chromium
requests **read** access only. The download size shown is computed, never hard-coded:
`models-web.json` bytes of the bundle + bytes of lazy precache entries it needs that are not yet cached (the ORT
wasm, ≈ 14 MB). "Restore tags from a backup file…" opens a file input and calls `importUserData`.

**Helpers card** (top of Home): shown when the first scan of the first root finishes, the speech bundle is not
ready or downloading, `helpers.cardDismissed` is false, and the index holds ≥ 1 audio or video file. Text
counts them: "44 recordings and 12 videos could be searched by what's said. One-time download: 148 MB from
huggingface.co (fixed, verified versions). After that, everything stays offline. [Download 148 MB] [Not now]"
(browser: "… 58 MB from this site"). If photo labels are published (§16.3 Q1) the browser card adds "and what's
in photos" and the Photo labels size. "Not now" sets `helpers.cardDismissed`; the models stay in Settings →
Helpers. Before any download the browser engine calls `navigator.storage.persist()`.
Bundles are `models-mac.json` / `models-web.json` entries with `bundle: true` for the platform (§6.10.5).

**Activity** (click status pill):
```
Reading your files                                               [Pause ▾]
 ✓ Names and dates          31,204 files
 ✓ Documents and code        8,902 files
 ◐ Text in photos            3,881 of 5,121   ≈ 6 min      now: IMG_5520.HEIC
 ○ Speech                    0 of 44 recordings  needs the speech model · [Download 148 MB]
 ○ Text in videos            0 of 12 videos      needs ffmpeg: brew install ffmpeg   (Mac, only when missing)
 ⚠ Couldn't read             12 files [Show] (password-protected 7 · damaged 3 · unsupported codec 2) [Retry]
 🔒 Kept private              3 files [Show]
 ☁ Only in iCloud            2,140 files: Sift finds them by name   (Mac, when E_DATALESS > 0)
Sources
 Documents   Live           18,220 files
 Backup SSD  Not connected  (files stay searchable; previews need the drive)
```
ETAs appear only after 30 s of steady throughput, rounded (≈ 6 min, ≈ 2 h). Pause menu: 1 hour / until
tomorrow / until resumed. [Show] runs `is:unreadable` / `is:private`; the iCloud count is
`queue.failedByReason.E_DATALESS`, shown on its own line and excluded from "Couldn't read".

**Settings** — exactly six sections:

| Section | Contents |
|---|---|
| Sources | roots with state (Live / Snapshot · date / Needs permission / Not connected / Needs your attention), file counts, [Add folder] [Remove] (removes index entries, never files), "Skip these folders" and "Names only" lists (exclusions, §7.7) |
| Helpers | each model: one-sentence unlock, size, source host, licence, state, [Download]/[Cancel]/[Remove] |
| Reading | Mac: text-in-photo languages (first system language + English default; "Also read Chinese / Japanese / Korean" puts it first); "Pause reading photos and recordings on battery" (`reading.pauseOnBattery`, off); both: "Read on-screen text in videos automatically" (`reading.videoTextAuto`, on); browser: English only (one line says so) |
| Privacy | "What leaves this device: nothing. Sift makes no network connections except the helper downloads you start." "Keep likely-secret files names-only (.env, keys, .ssh, …)" (`privacy.sensitiveDefaults`, on, both; changing it rescans, §6.10.2, §7.7), data locations and sizes (`privacyReport()`), storage chip state (browser), browser only: "This site's address is shared with other projects by the same author; see privacy.html" (§10.9), browser Chromium only: "Keep a backup of my tags in a file…" (`backup.autoExport`, §10.8), [Export tags & saved searches] [Import] [Delete all Sift data…] (typed `DELETE`; the dialog also says macOS's own Quick Look thumbnail cache is not cleared by Sift). **Technical details ▸** (collapsed): Mac "Python network attempts" log + per-lane sandbox status + blocked count; browser CSP / service worker / isolation rows + "requests to other sites this session"; [Export full index] |
| History | organize batches (90 days) with Undo; browser: "Empty Sift Trash (412 MB)" per root (typed confirm) |
| About | version, commit, licences (`LICENSES/`, Linguist attribution), Mac: "To update, run the install command again" + the command; browser: "Get the Mac app" |

**Shortcuts (?)**: the keyboard table (§3.10) + a short search-tips list.

### 3.9 State catalogue

Every blocked or denied state has one plain-language explanation and one primary action.

| State | Trigger | What the user sees | Primary action |
|---|---|---|---|
| Empty library | no roots | Welcome sheet | Choose folders |
| Indexing | tasks pending | status pill + "Still reading" line + ◌ on rows | none (Pause in Activity) |
| No results | 0 hits | "Nothing contains **xyz**." then: did-you-mean; one "Remove *Photos* filter (finds 6)" button per pill (counts from `facets`'s `withoutChip`); "Still reading … This might change."; "Search tips (?)" | first suggestion |
| Too short | 1–2 chars | names-only + hint | keep typing |
| Mac folder denied (TCC) | `E_TCC_DENIED` on probe/scan | root "macOS blocked access"; sheet: "Sift can't read Documents because access was turned off. Open System Settings → Privacy & Security → Files and Folders → Sift, and turn on Documents." Indexed files stay searchable | [Open Privacy Settings] (`reconnectRoot`) |
| Mac subfolder unreadable | EPERM mid-scan | directory skipped; **its existing rows keep their state** (§7.6); counted under "Couldn't read" | none |
| Root needs attention | > 20% (and > 50) of a root's files vanished in one pass, or volume UUID changed (§7.6) | banner "Most of *Documents* seems to be gone. Was it moved, or is a drive missing?" — nothing is marked missing until the user answers | [Check again] (`rescan`) · [They were deleted] (`rescan(rootId, {acceptMissing:true})`) |
| Browser reconnect needed | handle permission `prompt`, or the root handle throws `NotFoundError` (folder renamed/moved) | banner "Reconnect *Documents* to see changes and open files." | [Reconnect] (`reconnectRoot` in the click; on NotFoundError it re-picks) |
| Browser permission refused | denied | persistent banner | [Reconnect] |
| Browser folder blocked (Chromium) | `showDirectoryPicker` refuses a system-sensitive folder (home, and on some versions Desktop/Documents/Downloads; P07 records the pinned list, R16); the engine reports it as `E_PERMISSION` with `details.reason: 'refused'` from `pickFolders` and the UI maps that to this state. Chromium refuses every folder under `~/Library`, so iCloud Drive cannot be a browser root (use the Mac app) | "Chrome doesn't let websites open your whole *Documents* folder. Pick a folder inside it, or use the Mac app for whole-Mac search." | [Choose a folder] |
| Browser large folder | scan passes `web.warnFiles` (50k) | banner "58,000 files: this may get slow in a browser. The Mac app handles 200k+." | none |
| Browser too many files | scan reaches `web.maxFiles` (100k) | scan stops, what is indexed stays: "Sift stopped at 100,000 files. Pick a smaller folder or use the Mac app." | [Choose another folder] |
| Browser ML needs reload | no service-worker controller (first visit before reload, Shift-reload, SW unavailable): ML lanes do not start (§10.6) | Activity rows "Text in photos: reload Sift to enable" | [Reload] |
| Can't play here | `canPlayType(mime) === ''` (§3.6) | transcript + frames; "This file can't play here." | [Open in your player] |
| ffmpeg missing (Mac) | `capabilities.videoText === false` | Activity rows Speech and Text in videos: "needs ffmpeg: brew install ffmpeg" (speech decoding and video both use ffmpeg, §7.1) | none (copyable command) |
| Snapshot root (Safari/Firefox) | root kind `snapshot` | source tagged "Snapshot · 3 Mar"; organize hidden; Settings → Sources: "Live folders and file changes need Chrome, Edge or the Mac app." | Drop folder again (`reconnectRoot` with files → diff) |
| WebKit private window | OPFS throws | banner "Private window: Sift works, but forgets everything when you close it." | none |
| Storage chip (browser) | `persisted()` | status-bar chip: **Saved** / **May be cleared by the browser** / **Not saved**; click → quota, usage, "Your tags would be lost. Export now." | Export |
| Export reminder (browser) | tags changed, `backup.autoExport` off, and no export for 7 days (3 days on Safari) | banner | [Export tags] |
| Storage nearly full | usage/quota > 80% | banner with numbers | [Manage storage] → Settings |
| Mac disk low | free < 5 GB | banner "Indexing paused: less than 5 GB free." | none |
| Model needed | stage blocked on model | Activity row + in-context ("Transcript not available. [Get speech model]") | [Download] |
| Model downloading / verifying / preparing | job events | card "62 of 148 MB" + Cancel; "Checking download…"; "Preparing speech model (first time only, ~30 s)" | Cancel |
| Download failed | `E_DOWNLOAD` / `E_HASH_MISMATCH` | "Download stopped at 62 MB: connection lost." / "The download didn't match the expected file, so it was discarded." | Try again |
| Offline when downloading | network error | "You're offline. This needs a one-time download; try again when connected." | none |
| Drive not connected | root `offline` | ⏏ on rows; preview text + "Connect *Backup SSD* to open this file." | none |
| File missing | `status='missing'` | hidden from results (shown with `is:missing`); preview "This file was moved or deleted." | none |
| Couldn't read | stage failed | ⚠; preview reason (password-protected / damaged / not supported / codec not supported in this browser / took too long) | Retry (Activity) |
| Engine recovering | worker crash | nothing unless 3 in 5 min: toast "Sift had trouble reading *X* and skipped it." | none |
| Mac backend gone | SSE closed without `bye` and `status()` fails 3× | full window "Sift stopped working. Your files are fine. [Restart Sift]" | Restart (`location.reload()` after relaunch hint) |
| Second tab (browser) | Web Lock held by another tab (§10.4) | full-window "Sift is open in another tab." | [Use it here] (steals; the other tab then shows this screen) |
| Update ready (browser) | new SW verified | toast "A new version of Sift is ready. [Reload]"; deferred while a batch runs | Reload |
| Old browser | no module workers / OPFS / WASM SIMD | static page "This browser can't run Sift. Use a recent Chrome, Edge, Safari or Firefox, or the Mac app." | links |
| Paused (user/power) | `queue.paused` | pill "Paused" (amber) with reason: user, Low Power Mode, battery below 20%, Mac too hot, disk nearly full | Resume |
| Window closed with work pending (Mac) | close button while the queue is not idle (§9.8) | window hides, Dock icon stays; one-time toast on next show: "Sift keeps reading in the background. Quit from the Dock or press ⌘Q." | none |
| Quit with work pending (Mac) | ⌘Q / Dock → Quit while the queue is not idle | the quit proceeds (⌘Q cannot be intercepted reliably, shell spike); on next launch a toast: "Picking up where Sift left off: 1,240 photos to read." | none |

**Status pill** (≤ 28 chars): "Up to date" (10 s after finishing, then lock icon only) · "Finding files… 12,408" ·
"Reading photos · 1,240 left" · "Reading · 2,310 left" (the stage word is dropped when the text would pass 28)
· "Paused" · browser with heavy work: "Keep this tab open · ≈25 min" (work continues while the tab is hidden;
closing it stops work) · "1 drive not connected" · "Up to date · 12 unread". A lock icon next to it reads "On this Mac" /
"In this browser" (tooltip).

### 3.10 Keyboard

> **v2.** ⌘K focuses the search field and opens the palette; "/" focuses it. ⌘⌥S (Ctrl+Alt+S) shows or hides the sidebar. Space is
> Quick Look on both versions. Shift+F10 and the Menu key open the file menu. Esc closes, in this order: menu or popover, palette,
> Quick Look, sheet, preview (narrow window or Home), selection.

Same keys in both; outside macOS the browser uses Ctrl for ⌘. Single-letter keys work only when focus is in
the results list or preview, never while typing. `?` shows the table.

Each key is registered by exactly one package (column "Owner"); `keys.register` throws on a duplicate combo
in the same scope, so a double registration fails the wave-0/1 smoke test.

| Key | Action | Owner (module) |
|---|---|---|
| ⌘K or / | focus search field (select all) | P11 `views/topbar.js` |
| Esc | in field: clear text, then pills, then blur (the input's own keydown, not `keys.register`); elsewhere: close the topmost of popover → sheet → preview slide-over → selection | P00 `ui/app.js` (via store keys `popover`, `sheet`, `previewId`, `selection`) |
| ↓ / ↑ | move through results (↓ from field enters list) | P11 `views/results.js` |
| Enter | open file (Mac: default app; risky types revealed) | P11 `views/results.js` |
| Space | Mac: native Quick Look; browser: large in-app preview | P11 `views/preview.js` |
| → / ← | open / close preview slide-over (narrow windows) | P11 `views/preview.js` |
| [ / ] | previous / next match inside preview | P11 `views/preview.js` |
| ⌘↵ | Reveal in Finder (Mac) | P11 `views/results.js` |
| S | Star | P11 `views/results.js` |
| T / R / M | Tag / Rename / Move (`actions.tag/rename/move` on the selection, or the previewed file) | P12 `views/selection.js` |
| ⌘⌫ | Trash (with confirmation popover) | P12 `views/selection.js` |
| ⌘Z | undo last organize batch | P12 `views/organize.js` |
| ⌘S | save current search | P12 `views/selection.js` |
| F | More filters… | P11 `views/chips.js` |
| G | toggle list/grid | P11 `views/results.js` |
| ⌘[ / ⌘] | back / forward through searches | P11 `views/topbar.js` |
| ⌘, | Settings | P12 `views/settings.js` |
| ? | Shortcuts sheet | P12 `views/shortcuts.js` |
| K or ⌥Space / J / L | media: play-pause / −5 s / +5 s | P11 `views/preview.js` |

### 3.11 Visual language (design tokens)

> **v2.** `ui/tokens.css` is the reference (final values in V2-PLAN.md §3.2): system fonts only, one blue accent, layered shadows,
> translucent materials with solid fallbacks, light and dark. Icons are one 16 px stroke set (`ui/icons.svg`). Each kind has an
> icon **and** a tint (`ui/kinds.js`), so a kind is never told by colour alone. Motion uses `transform` and `opacity` only, and
> stops under `prefers-reduced-motion`.

`site/app/ui/tokens.css` defines exactly these custom properties; components use only tokens.

- **Type**: `--font: system-ui, -apple-system, "Segoe UI", sans-serif`; `--mono: ui-monospace, "SF Mono", Menlo, monospace`.
  Scale: `--fs-title: 20px` (sheet titles) · `--fs-input: 15px` (search input) · `--fs-body: 14px` (primary) ·
  `--fs-meta: 12px` · `--fs-pill: 11px`. Weights 400/600. Line height 1.35. No web fonts.
- **Spacing**: 4 px grid: `--s1:4px --s2:8px --s3:12px --s4:16px --s5:24px --s6:32px`. Row padding 12/16;
  pane gutters 16.
- **Radii**: `--r: 8px` (cards, inputs, sheets), `--r-pill: 999px`, `--r-s: 4px` (thumbnails).
- **Colours** (light / dark, dark via `prefers-color-scheme: dark`):

| Token | Light | Dark | Use |
|---|---|---|---|
| `--bg` | #FFFFFF | #1C1C1E | window |
| `--bg-sunk` | #F5F5F7 | #141416 | preview pane, home shelves |
| `--bg-raised` | #FFFFFF | #2C2C2E | popovers, sheets |
| `--line` | #E5E5EA | #2C2C2E | hairlines (1 px) |
| `--text` | #1D1D1F | #F2F2F7 | primary text |
| `--text-2` | #6E6E73 | #A1A1A6 | meta, reason labels |
| `--accent` | #3A5BD9 | #7C93FF | focus ring, selection, OCR box, primary buttons |
| `--accent-weak` | rgba(58,91,217,.12) | rgba(124,147,255,.18) | selected row background, OCR box fill |
| `--mark` | #FFE38A | rgba(255,214,10,.32) | `<mark>` match highlight (only warm colour; text keeps `--text`) |
| `--warn` | #B25000 | #FF9F0A | paused, couldn't read |
| `--danger` | #C62828 | #FF6961 | trash counts in previews |
| `--ok` | #1F883D | #32D74B | "Up to date" dot only |

- Shadows only on popovers/sheets: `--shadow: 0 8px 24px rgba(0,0,0,.18)`.
- **Icons**: one hand-made SVG sprite `ui/icons.svg`, 24 glyphs, 16 px, 1.5 px stroke, `currentColor`: search,
  filter, photo, video, audio, doc, pdf, code, archive, email, sheet, star, tag, folder, trash, reveal, lock,
  gear, play, text, wave, warning, offline, check. Kinds are told apart by icon, not colour.
- **Motion**: 120 ms ease-out (slide-overs, pills); OCR pulse 2 × 300 ms; all disabled under
  `prefers-reduced-motion: reduce`.
- One density. Mac window size stored in Sift settings (`ui.window`), because saved application state is
  disabled for privacy.
- **CSP rules for the frontend**: no inline `<script>`/`<style>`, no `style=""` in HTML, no `eval`/`new Function`.
  Geometry set from JS via `element.style.x` (allowed).

### 3.12 Accessibility and safe rendering

> **v2.** All text is at least 4.5:1. The palette is a `listbox` popup of the `combobox` input; the sidebar is a `nav` with
> `aria-current`; Quick Look and the slide-over are dialogs that hold and give back the focus. Every icon button has a name and a
> tooltip. Targets are at least 28 px, 40 px on touch screens.

- Results: ARIA `listbox` with `aria-activedescendant`; rows are `option`s with an accessible name =
  line 1 + reason label. Result count and "N new matches" announced in one polite live region.
- Every glyph has a text alternative; focus rings always visible (2 px `--accent`, offset 2 px); all actions
  reachable by keyboard; transcript rows and moment-strip frames are `<button>`s.
- Contrast: all text ≥ 4.5:1 including `--text-2` on `--bg-sunk`.
- **Snippet HTML**: only `Reason.snippetHtml` / `Match.snippetHtml` (≤ 240 code points) are HTML: escaped
  text where only `<mark>` and `</mark>` occur. `ui/dom.js` `setMarkedHtml(el, html)` MUST verify that, after
  removing exactly `<mark>` and `</mark>`, the string contains no `<`; otherwise it sets `textContent`.
  Nothing else uses `innerHTML`. Long text (`getText`) is always raw text + `marks` (§6.1 `TextSlice`), and
  `ui/dom.js` `markedNodes(text, marks) → DocumentFragment` builds it with text nodes.
- SVG files are never inlined; previews use `<img>` of a `blob:`/same-origin URL with `type image/svg+xml`.

### 3.13 Capability flags in the UI

> **v2.** Two more flags: `semanticSearch` (the meaning switch in Settings; "Similar meaning") and `imageSearch` ("Looks like";
> browser only in v2). `quickLook` decides between the native and the built-in viewer.

Every control that depends on a capability carries `data-cap="<flag>"`; `applyCapabilities(root, caps)` (in
`engine/contract.js`) sets `hidden` on elements whose flag is false. Mapping:

| Flag (false →) | Hidden / changed |
|---|---|
| `nativeFolderDialog` | "Add another folder…" opens nothing; browser uses `directoryPicker` or `fileInput` instead |
| `directoryPicker` | "Choose a folder" becomes `<input webkitdirectory>` + drop zone (snapshot mode copy) |
| `organize` | Rename…, Move…, Trash in selection bar, ⋯ menu, keyboard R/M/⌘⌫, Duplicates "trash the others", History undo buttons |
| `systemTrash` vs `siftTrash` | wording "Trash" vs "Sift Trash folder"; "Empty Sift Trash" only with `siftTrash` |
| `revealInFileManager` | Reveal, ⌘↵ |
| `openWithDefaultApp` | Open says "Open copy" (browser): images except SVG, audio, video, PDF and plain text open in a new tab from a blob created with that explicit type; **every other type downloads** (`<a download>` of an `application/octet-stream` blob) and is never navigated to (an HTML/SVG/XML file opened in a tab would run inside Sift's origin) |
| `openWithList` | the "Open with" submenu, the arrow beside Open and Settings › Opening |
| `openWith` | with `openWithList` false: one item "Open with…" for the system's dialog; both false: nothing |
| `quickLook` | Space opens in-app large preview instead |
| `transcribeAudio` / `videoText` / `ocrImages` / `imageLabels` | related Activity rows and Helpers entries |
| `snapshotRoots` | snapshot wording and "Drop the folder again" |
| `watchFolders` | "Live" wording vs "Snapshot" |
| `privacyNetLog` | network log list (Mac) |
| `serviceWorker` | storage chip, update toast, CSP/SW status rows (browser) |
| `exportIndex` | "Export full index" in Privacy → Technical details |
| `autoBackupFile` | "Keep a backup of my tags in a file…" in Privacy |
| `pdfPageRender` / `frameExtraction` | page images / moment strip fall back to text-only |

### 3.14 UI modules and state

> **v2.** New views: `sidebar`, `suggest`, `quicklook`, `dropzone`, `contextmenu`, each with its CSS file in `ui/css/`. New modules:
> `ui/homedata.js` (the one place that loads `home()`), `ui/kinds.js`. New store keys: `sidebar`, `palette`, `quicklook`,
> `firstRun`; `popover.kind` adds `context` and `filterbar`.

- `ui/app.js` (P00): boot → `detectEngine()` → `createEngine()` → `applyCapabilities` → `status()` and
  `getSettings()` into the store → subscribe to every `EVENTS` type (table below) → mount views from a
  **fixed import list** of view modules (each exports `mount(ctx)`); `ctx = {engine, store, keys, dom, fmt,
  actions}` (`fmt` = `ui/format.js`, `actions` = `ui/actions.js`). It also owns Esc (§3.10) and shows the
  "Sift stopped working" screen when `store.backend === 'gone'`.
- `ui/store.js` (P00): tiny observable store. State keys (exact; owner = the only package that `set`s it):

| Key | Shape | Set by |
|---|---|---|
| `q`, `pills`, `text` | string, `Chip[]`, string | P11 topbar |
| `result`, `facets`, `newMatches` | `SearchResult|null`, `Facets|null`, number | P11 results/chips |
| `home` | `Home|null` | P11 home |
| `selection` | `Set<FileId>` | P11 results (P12 clears it after an action) |
| `previewId` | `FileId|null` | P11 results/preview |
| `layout` | `'list'|'grid'` (current query only) | P11 results |
| `sort` | `'relevance'|'newest'` | P11 results |
| `back`, `forward` | arrays of `{q, sort, layout}` | P11 topbar |
| `sheet`, `sheetArgs` | `null|'welcome'|'activity'|'settings'|'shortcuts'|'organize'|'helpers'`; per sheet: welcome `{}`, activity `{}`, settings `{section?:'sources'|'helpers'|'reading'|'privacy'|'history'|'about'}`, shortcuts `{}`, helpers `{}`, organize `{plan:Plan}` | P12 (P11 only through `actions`) |
| `popover` | `null|{kind:'tag'|'trash'|'save'|'rename'|'filters'|'pill', anchor:DOMRect|null, args:object}` | P12 for tag/trash/save/rename, P11 for filters/pill |
| `toasts` | `{id, message, action?:{label, run:() => void}, ms}[]` | P12 (`actions.toast`) |
| `info` | `engineInfo()` result | P00 app.js |
| `queue`, `roots`, `models`, `notices`, `storage`, `settings`, `batch`, `update` | from `status()` / events | P00 app.js |
| `libraryTick` | `{n:number, ids:FileId[]|null}` (n increments per `library` event) | P00 app.js |
| `backend` | `'ok'|'gone'` | P00 app.js |

  Exception: P00 `ui/app.js` may set `popover`, `sheet`, `previewId` (narrow windows) and `selection` to
  null/empty for Esc (§3.10).

  Event → store mapping in `ui/app.js`: `queue`→`queue`; `library`→`libraryTick`; `roots`→`roots`;
  `models`→ replace the entry with the same id in `models`; `batch`→`batch`; `notice`→ append to `notices`
  (same id replaces); `settings`→`settings`; `storage`→`storage`; `update`→`update`; `bye`→`backend:'gone'`
  unless reason is `'restart'`. API: `get(k)`, `set(patch)` (unknown keys throw), `on(k, fn) → unsubscribe`.
  Views communicate only through the store, `actions` and the engine.
- `ui/actions.js` (stub→P12): cross-view actions P11 calls; every function returns a Promise and handles its
  own errors with a toast. Exact exports: `tag(ids, anchorEl?)`, `rename(ids)` (1 id → rename popover with one
  prefilled field, Enter = plan + apply; several → plan + organize sheet), `move(ids)`, `trash(ids, anchorEl?)`, `dedupe(req)` (`{keepId}` or
  `{strategy}`), `undoLast()`, `saveSearch()`, `toast(message, action?)`, `openSheet(name, args?)`.
- `ui/keys.js` (P00): `register(combo, handler, {scope:'global'|'list'}) → unregister`; throws `Error('duplicate
  key …')` if the combo is already registered in that scope.
- `ui/dom.js` (P00): `h(tag, attrs, ...children)`, `setMarkedHtml(el, html)`, `markedNodes(text, marks)`,
  `icon(name)`.
- `ui/format.js` (stub→P11; P00 creates it with these exports returning `String(x)`): `bytes(n) → '1.2 GB'`,
  `duration(sec) → 'm:ss'|'h:mm:ss'`, `relDate(ts, now) → '2 h ago'|'yesterday'|'3 Mar 2024'`, `eta(sec) →
  '≈ 6 min'`, `count(n) → '3,120'`, `reasonLabel(reason) → string` (§3.5 table), `errorLabel(code) → string`
  (§6.4 labels).

### 3.15 GitHub Pages site and first run

URL map (`https://faarisaahmed.github.io/file-organize/`):

| Path | What |
|---|---|
| `/file-organize/` | landing page: static HTML + CSS, **no JS**, strict meta CSP, never registers the SW |
| `/file-organize/app/` | the web app (`site/app/`); SW scope `/file-organize/app/` |
| `/file-organize/app/models/<id>/…` | opt-in models, CI-fetched from `models-web.json`, SHA-256 pinned, each file < 95 MB |
| `/file-organize/privacy.html` | how each privacy claim is enforced and how to check it in DevTools |
| `/file-organize/install.sh` | Mac installer (text), templated by CI with the release tag and the release tarball's SHA-256 |
| `/file-organize/404.html` | links to landing and app |

Landing layout (v2; `site/index.html`, `landing.css`, no script, CSP `default-src 'none'; style-src 'self'; img-src 'self'`):
1. **Hero:** "Find any file by what's in it.", one sentence, "Try it with sample files" (`#try-demo`, `./app/?demo`), "Use it on
   my folders" (`#open-web`, `./app/`), a text link "Get the Mac app" (`#get-mac`); a search field that types three searches with
   CSS alone (still under reduced motion); a 2x picture of the sample library in a Mac window drawn with CSS.
2. **Features**, each with a tight 2x crop of the inspector: text in photos, said in recordings (2:05), on screen in videos
   (0:41), code by language; "Never name a file again"; search by meaning; photo search.
3. **Private by design:** three promises and a link to `privacy.html`. 4. **Browser or Mac?** table. 5. **Get the Mac app**
   (`#mac`): the steps in a closed `<details>`, one command per box, long ones wrap.
Pictures are WebP in `site/assets/landing/`, a light and a dark one each (`<picture>`), hero at most 350 KB, crops at most 80 KB.
They come from the CI screenshot set `landing` through `docs/screenshots/make_images.py` (§14.7).
`tests/audit/landing.test.mjs` holds all of this.

`privacy.html` additionally states the shared-origin caveat of §10.9 in plain words.

Browser first run: `app/index.html` loads `app.js` (frame-buster first, §10.1) → `boot.js` registers `sw.js`,
shows a splash ("Getting ready…"), waits for the verified precache, reloads exactly once (cross-origin
isolation), then imports the UI (install-first boot, web-deploy). If the SW is unavailable the app starts
online-only and single-threaded, and the ML lanes stay off (§10.6).

---

## 4. Repository layout and ownership

Package ids: **P00** foundation (wave 0) · P01 js-core · P02 mac-pipeline · P03 mac-formats · P04 mac-media ·
P05 mac-api · P06 mac-organize · P07 web-engine · P08 web-formats · P09 web-ml · P10 web-organize ·
P11 ui-main · P12 ui-sheets (wave 1) · P13 integration-e2e · P14 mac-distribution · P15 pages-deploy (wave 2).
Full descriptions in §15.

Ownership rules:
- In wave 1 a file may be **created or edited only by its owner**. A path ending in `/` means the package owns
  everything inside that directory that is not listed separately.
- Files marked **stub→Pxx** are created by P00 with the exact exports from §6 and bodies that throw
  `E_NOT_IMPLEMENTED` (or return empty values where noted); ownership transfers to Pxx at the start of wave 1.
- Registration never edits a shared list: Python discovers modules by directory (§6.6, §6.7); JS imports
  the fixed stub list P00 creates.
- Wave-2 packages may edit any file, but only to integrate, and each such edit is recorded in the PR
  description.
- Nobody but P00 edits `package.json`, `package-lock.json`, `requirements.txt`, `site/app/shared/*` (except the
  two models files) or `site/app/engine/contract.js`. A wave-1 package that needs a change there writes
  `SPEC-GAP:` in its PR, and P13 applies it.

```
/                                            
├── README.md                                P00   what it is, setup/run, links to SPEC
├── LICENSE                                  P00   MIT (default; see §16)
├── .gitignore                               P00   existing + dist/, site/app/vendor/, site/app/models/, test-results/, .playwright/
├── .nvmrc  (24)  .python-version (3.10.13)  P00
├── package.json  package-lock.json          P00   every npm pin, exact versions (§13.1)
├── playwright.config.mjs                    P00   Playwright 1.57.0 config: specs tests/web/**/*.spec.mjs and tests/e2e/web-*.mjs (each spec starts its own server via tests/web/lib.mjs)
├── requirements.txt                         P00   every Python pin, exact == (§13.1)
├── requirements-dev.txt                     P00   pytest==8.4.2, pytest-timeout==2.4.0, httpx==0.28.1 (installed together with the union in P00 step 1, §13.1)
├── requirements.lock.txt                    P00   hash-locked (pip-compile --generate-hashes) from the P00 step-1 venv; used by setup and CI
├── LICENSES/                                P00   THIRD_PARTY.md (generated by tools/vendor.mjs), linguist-MIT.txt, silero-MIT.txt
├── docs/
│   ├── SPEC.md                              P00   (this file; later edits by P13 only)
│   ├── spikes/<key>/                        —     read-only reference copies of the spike code (§4.2)
│   └── release-checklist.md                 P15
├── site/                                    ← GitHub Pages publishes the BUILD of this directory (dist/, §13.6)
│   ├── index.html  landing.css  privacy.html  404.html  favicon.svg  assets/landing/   P15
│   ├── install.sh.tmpl                      P14   CI substitutes @TAG@ and @SHA256@ (release tarball) → dist/install.sh
│   └── app/                                 ← the Mac app serves exactly this directory at "/"
│       ├── index.html                       P00   meta CSP, <link>s for every ui/css/*.css, <script type=module src=app.js>
│       ├── app.js                           P00   bootstrap (§10.1): detectEngine → (web: boot.js) → ui/app.js
│       ├── boot.js                          stub→P07  setupServiceWorker (install-first boot, web-deploy)
│       ├── sw.js                            stub→P07  service worker (precache, models cache, COOP/COEP, CSP)
│       ├── engine.json                      P00   {"engine":"web"}  (the Mac server answers GET /engine.json itself)
│       ├── manifest.webmanifest  icons/     P00
│       ├── lib/hljs/                        P00   committed highlight.js 11.13.0 core + grammars + 2 themes (needed by both engines)
│       ├── vendor/                          (gitignored) browser-only libraries, produced by tools/vendor.mjs (§13.2)
│       ├── models/                          (gitignored) browser models, produced by tools/build-site.mjs --models
│       ├── shared/                          data used by both engines (§6.10)
│       │   ├── schema.sql  journal.sql      P00
│       │   ├── constants.json               P00
│       │   ├── filetypes.json               P00   (from docs/spikes/web-formats/site/shared/filetypes.json + groups)
│       │   ├── languages.json               P00   generated by tools/build_languages.mjs, committed
│       │   ├── labels.json                  P00   label → category/tag-suggestion map
│       │   ├── models-mac.json              stub→P04 (P00 writes the full content of §6.10.5)
│       │   ├── models-web.json              stub→P09 (P00 writes the full content of §6.10.5)
│       │   └── migrations/.keep             P00   (empty in v1)
│       ├── engine/
│       │   ├── contract.js                  P00   types (JSDoc), CAPABILITY_FLAGS, NO_CAPABILITIES, applyCapabilities, ERR, EVENTS, RPC_METHODS, PAGE_METHODS, MAC_UNSUPPORTED, WEB_UNSUPPORTED
│       │   ├── index.js                     P00   detectEngine(), createEngine()
│       │   ├── rpc.js                       P00   wire protocol for page ↔ workers (§10.3)
│       │   ├── mac/http-engine.js           P00   complete generic HTTP client of §9
│       │   ├── core/                        pure functions, no DOM, run in Node and workers, vector-tested
│       │   │   ├── lang.js  filetypes.js    P00   (lang.js lifted from web-formats; filetypes.js = ext/name → kind/mime/group)
│       │   │   ├── cp.js                    P00   code-point helpers cpLength, cpSlice, utf16ToCp, cpToUtf16 (§6.9)
│       │   │   ├── query.js  dates.js  plan.js  snippet.js  segments.js  fuzzy.js  rank.js
│       │   │   ├── identifiers.js  categories.js  smarttitle.js  naming.js
│       │   │   ├── search_flow.js  exclusions.js  derive.js                        stub→P01 (all in these three lines)
│       │   │   └── sha256.js                P00   streaming SHA-256 + quickHash() over Blob/File
│       │   └── web/                         browser engine only
│       │       ├── worker-boot.js           P00   spawnWorker(url, opts): blob-bootstrapped module worker (CSP inheritance)
│       │       ├── web-engine.js  host.js   stub→P07
│       │       ├── leader.js  db.js  writer.js  scheduler.js  fs.js  search.js  tabs.js  storage.js  render.js   P07 (leader.js started as a P00 placeholder)
│       │       ├── handlers/core.js         stub→P07
│       │       ├── handlers/organize.js     stub→P10
│       │       ├── handlers/models.js       stub→P09
│       │       ├── stages/index.js          P00   fixed list: hash, meta, text, ocr, labels, video, speech
│       │       ├── stages/hash.js           stub→P07
│       │       ├── stages/meta.js  text.js  stub→P08
│       │       ├── stages/ocr.js  labels.js  video.js  speech.js   stub→P09
│       │       ├── extract/client.js        stub→P08 (§6.7)
│       │       ├── extract/                 P08   extract worker, watchdog, formats/*.js, image decode, thumbnail/page render
│       │       ├── ml/client.js             stub→P09 (§6.7)
│       │       ├── ml/                      P09   tesseract, TinyCLIP, whisper, video frames, model fetcher
│       │       └── organize/                P10   FSA rename/move, _Sift Trash, journal, recovery
│       └── ui/
│           ├── app.js  store.js  keys.js  dom.js   P00
│           ├── tokens.css  base.css  icons.svg     P00
│           ├── format.js                    stub→P11 (§3.14)
│           ├── actions.js                   stub→P12 (§3.14)
│           ├── css/                         one file per view below, same owner as the view (P00 creates empty files)
│           ├── views/topbar.js  chips.js  home.js  results.js  preview.js   stub→P11
│           ├── views/preview/               P11   one module per kind (image, pdf, doc, code, audio, video, sheet, archive, other)
│           └── views/selection.js  tagging.js  organize.js  welcome.js  activity.js  settings.js
│               helpers.js  banners.js  toasts.js  shortcuts.js                  stub→P12
├── mac/
│   ├── sift/                                Python package; `python -m sift` starts the app
│   │   ├── __init__.py  __main__.py  app.py P00   (app.py: startup/shutdown order, §9.10)
│   │   ├── paths.py  settings.py  constants.py  errors.py  events.py  log.py  capabilities.py  net.py  P00
│   │   ├── fsutil.py  ffmpeg.py             P00   safe open (O_NOFOLLOW, regular file, dataless check); the only ffmpeg/ffprobe runner (§12)
│   │   ├── db/__init__.py  connection.py  migrate.py  writer.py  repo.py   P00
│   │   ├── core/__init__.py  query_parser.py  dates.py  plan.py  snippet.py  segments.py  fuzzy.py
│   │   │   rank.py  identifiers.py  categories.py  smarttitle.py  naming.py  lang.py  filetypes.py
│   │   │   search_flow.py  exclusions.py  derive.py   P00
│   │   ├── server/__init__.py  http.py  security.py  sse.py  dispatch.py      P00
│   │   ├── server/media.py                  P05   /media with Range; /thumb /frame /page served from the render worker's cache
│   │   ├── shell/__init__.py  window.py  native.py  single_instance.py  signals.py   P00 (lifted from shell spike)
│   │   ├── rpc/__init__.py  system.py       P00   (system.py: engineInfo, status, dismissNotice)
│   │   ├── rpc/roots.py  queue.py           P02
│   │   ├── rpc/search.py  files.py  tags.py  saved.py  settings_rpc.py  privacy.py   P05
│   │   ├── rpc/models.py                    P04
│   │   ├── rpc/organize.py                  P06
│   │   ├── pipeline/                        P02   __init__ (register), scan, reconcile, watch, identity, scheduler, apply (writer-side StageResult), workers, render, power, maintenance, sandbox.sb, sandbox_exec.py
│   │   ├── stages/__init__.py  base.py      P00   Stage interface + discovery
│   │   ├── stages/hash.py                   P02
│   │   ├── stages/meta.py  text.py          P03
│   │   ├── stages/ocr.py  labels.py  video.py  speech.py   P04
│   │   ├── extractors/__init__.py  base.py  P00   registry + discovery + Extracted type
│   │   ├── extractors/*.py (all others)     P03
│   │   ├── formats/                         P03   detect, media_meta, render (thumbnails, QuickLook, PDF pages, video frames), symbols, iwork, textutil
│   │   ├── media/                           P04   vision, video_text, speech, vad, downloader
│   │   ├── search/                          P05   service (core.search_flow on readers + supersession), userdata (export/import/snapshot/pending)
│   │   └── organize/                        P06   planner, executor, fsops, trash, journal, recovery
│   ├── vendor/silero_vad_v6.onnx            P00   1,245,151 bytes, sha256 4cbf549b8326f60f80f2536d9eefeb450a9abe83365a098031c89719f1be17d2 (MIT; from faster-whisper 1.2.1 wheel)
│   └── launcher/                            P14   make_launcher.py, stub.m (path-free: reads launch-target), Info.plist, icon; Sift.app is built by release.yml, never committed
├── scripts/
│   ├── setup.sh  run.sh  uninstall.sh       P14
│   ├── dev.sh                               P00   run Mac app from the clone with SIFT_DEV=1 (logs to stderr, devtools)
│   └── test.sh                              P00   runs every available test suite locally
├── tools/
│   ├── vendor.mjs                           P00   reads tools/vendor.d/*.json, writes site/app/vendor/, LICENSES/THIRD_PARTY.md
│   ├── vendor.d/core.json                   P00   sqlite-wasm
│   ├── vendor.d/formats.json                stub→P08
│   ├── vendor.d/ml.json                     stub→P09
│   ├── build-site.mjs                       P00   site/ + vendor + models → dist/; precache manifest; size gates (§13.6)
│   ├── dev-server.mjs                       P00   serves dist/ (or site/) under /file-organize/ with NO special headers, like Pages
│   ├── build_languages.mjs  lang_overrides.mjs  linguist/{languages.yml,heuristics.yml,LICENSE}   P00
│   ├── gen_vectors.py  gen_labels.py        P00   tests/vectors/*.json from mac/sift/core; shared/labels.json
│   ├── make_fixtures.py                     P00   writes tests/_generated/fixtures/ (§14.3)
│   ├── lint_mutations.py                    P15   CI: forbids file-mutating calls outside allowed modules and ffmpeg/ffprobe calls outside sift/ffmpeg.py (§12)
│   └── scan_external_urls.mjs               P15   CI: no third-party URLs in dist/ (from web-deploy)
├── tests/
│   ├── vectors/*.json  vectors/corpus.json  P00   (§6.10.6)
│   ├── py/conftest.py  py/core/  py/db/  py/server/   P00
│   ├── py/engine_helper.py                  P00   plain helper module (Engine, MAC, NOW, ROOT) that test modules import; not a conftest
│   ├── py/pipeline/                         P02
│   ├── py/formats/                          P03
│   ├── py/media/                            P04
│   ├── py/api/                              P05
│   ├── py/organize/                         P06
│   ├── js/core/                             P01   node --test ("tests/js/**/*.test.mjs"), vectors
│   ├── web/core/                            P01   search_flow vectors against sqlite-wasm in Chromium
│   ├── js/contract/                         P00
│   ├── web/lib.mjs                          P00   Playwright 1.57.0 harness: dev server, page helpers, request log
│   ├── web/p00-smoke.spec.mjs               P00   smoke: the UI boots on the real worker engine and the FakeEngine, every view mounts, nothing leaves the origin
│   ├── web/engine/                          P07
│   ├── web/formats/                         P08
│   ├── web/ml/                              P09   (incl. ml/units.test.mjs: node --test unit tests of the ML helpers)
│   ├── web/organize/                        P10
│   ├── web/ui/                              P11, P12 (file prefix main-* / sheets-*)
│   ├── e2e/                                 P13   (incl. test_offline.py)
│   └── audit/                               P15   network audit, CSP, route inventory checks run in CI
└── .github/workflows/ci.yml  pages.yml  live-audit.yml  release.yml   P15
```

### 4.1 What is published and what is served

- **GitHub Pages** publishes `dist/`, built by `node tools/build-site.mjs --models` from `site/` (everything
  except `install.sh.tmpl`, which becomes `dist/install.sh`), plus `site/app/vendor/` and
  `site/app/models/` (both fetched at build time with pinned SHA-256), plus the generated
  `dist/app/precache-manifest.js`. Pages URL root = `dist/`.
- **The Mac app** serves `site/app/` from the clone at `http://127.0.0.1:<port>/`. It never serves
  `site/app/vendor/`, `site/app/models/`, `boot.js` or `sw.js` (Guard answers 404 for these paths) and
  answers `GET /engine.json` dynamically. The landing page is not served by the Mac app.

### 4.2 Spike reference copies (`docs/spikes/`)

Copied from the spikes: each `FINDINGS.md` and the source worth lifting. Personal paths were scrubbed;
no models, media, node_modules or virtualenvs were copied. These copies are **reference only**: lift code into the
owned paths above, then edit it there.

| Spike | What it proved | Lift into |
|---|---|---|
| `docs/spikes/shell/` | localhost server + Guard, pywebview window, native dialogs, single instance, FSEvents watcher, Sift.app stub, security tests | `mac/sift/server/`, `mac/sift/shell/`, `mac/sift/pipeline/watch.py`, `mac/launcher/`, `tests/py/server/` |
| `docs/spikes/formats/` | Mac detection, 102/102 extraction samples, thumbnails, worker isolation | `mac/sift/formats/`, `mac/sift/extractors/`, `mac/sift/pipeline/workers.py` |
| `docs/spikes/ocr/` | Vision OCR + labels via pyobjc, leak fix, worker | `mac/sift/media/vision.py`; `results/classify_labels_macos13.txt` → `labels.json` |
| `docs/spikes/search/` | schema, query parser (+tests), ranking, snippets, fuzzy, semantic (v1.1 only), benchmarks | `site/app/shared/schema.sql`, `mac/sift/core/` |
| `docs/spikes/speech/` | whisper.cpp Metal, Silero VAD, pinned downloads, offline proof | `mac/sift/media/speech.py`, `vad.py`, `downloader.py` |
| `docs/spikes/video/` | ffmpeg + VideoToolbox frame sampling, smart gate, Vision on frames | `mac/sift/media/video_text.py` |
| `docs/spikes/web-storage/` | sqlite-wasm + sahpool, Web Locks, FS Access / snapshot, storage, vectors | `site/app/engine/web/{db,leader,tabs,fs,storage}.js` |
| `docs/spikes/web-formats/` | browser extract worker, own parsers, `languages.json`, `filetypes.json`, `sift_lang.py` | `site/app/engine/web/extract/`, `engine/core/lang.js`, `mac/sift/core/lang.py`, `tools/build_languages.mjs` |
| `docs/spikes/web-ocr/` | tesseract, PP-OCR (v1.1), MobileCLIP, image decode, video frames | `site/app/engine/web/ml/`, `extract/` image decode |
| `docs/spikes/web-speech/` | whisper-tiny.en in a worker, audio decode, model caching | `site/app/engine/web/ml/whisper.js` |
| `docs/spikes/web-deploy/` | Pages sub-path, meta CSP, SW install-first boot, COI, network audit, pinned Pages workflow | `site/app/{boot,sw}.js`, `engine/{contract,rpc,index}.js`, `tools/build-site.mjs`, `.github/workflows/pages.yml`, `tests/audit/` |

---

## 5. Data model

One SQL schema, byte-identical in both engines: `site/app/shared/schema.sql`. It uses only features of SQLite
**3.34+**. Mac: stdlib `sqlite3` linked to system SQLite 3.39.5 (FTS5 and trigram verified; built with
`OMIT_LOAD_EXTENSION`, so no extensions). Browser: `@sqlite.org/sqlite-wasm` 3.55.0-build1.

**Banned** (break on one engine or corrupt external-content FTS): `INSERT OR REPLACE` / `REPLACE` on `doc_text`;
`STRICT` tables; `contentless_delete`; `remove_diacritics` on the trigram tokenizer; `RETURNING` (3.35);
`unixepoch()` (3.38) and `->>` (3.38) in shared SQL; loadable extensions; `PRAGMA recursive_triggers`.

Conventions: times are **unix seconds as REAL** (UTC); booleans are INTEGER 0/1; ids are INTEGER rowids; paths
are stored **NFC-normalised** with `/` separators; `rel_path` is relative to the root (browser has no absolute
paths); text offsets are **Unicode code points** (Python `str` index; JS code must convert from UTF-16 indexes,
§6.9).

### 5.1 `site/app/shared/schema.sql` (index database, `user_version = 1`)

```sql
-- Sift index schema v1. Shared verbatim by the Mac engine (system SQLite 3.39.5) and the
-- browser engine (sqlite-wasm 3.55.0). Requires SQLite >= 3.34. See docs/SPEC.md §5.
-- Applied once inside one transaction by db.migrate; then PRAGMA user_version = 1.

-- 1. Roots: folders the user added -----------------------------------------------------------
CREATE TABLE roots (
    id            INTEGER PRIMARY KEY,
    kind          TEXT    NOT NULL,            -- 'path' (Mac) | 'handle' (browser FS Access) | 'snapshot' (browser)
    path          TEXT,                        -- Mac: absolute path of the folder; NULL in the browser
    name          TEXT    NOT NULL,            -- display name (folder basename); browser makes it unique ('Photos', 'Photos 2')
    volume_uuid   TEXT,                        -- Mac: volume UUID (never st_dev); NULL in browser
    volume_name   TEXT,
    removable     INTEGER NOT NULL DEFAULT 0,
    state         TEXT    NOT NULL DEFAULT 'ok', -- ok|scanning|needs_permission|needs_attention|offline|removed
    added_at      REAL    NOT NULL,
    last_scan_at  REAL,
    snapshot_at   REAL,                        -- snapshot roots: when the files were dropped
    file_count    INTEGER NOT NULL DEFAULT 0,  -- maintained by the writer
    settings      TEXT    NOT NULL DEFAULT '{}' -- JSON: {"exclude":[glob..], "namesOnly":[glob..]}
);
CREATE UNIQUE INDEX roots_path ON roots(path) WHERE path IS NOT NULL;

-- 2. Files: one row per indexed file. All structured filters hit this table. -------------------
CREATE TABLE files (
    id            INTEGER PRIMARY KEY,         -- == rowid of every FTS table
    root_id       INTEGER NOT NULL REFERENCES roots(id) ON DELETE CASCADE,
    rel_path      TEXT    NOT NULL,            -- 'Taxes/2023/scan0007.pdf' (NFC, '/' separated)
    path          TEXT    NOT NULL UNIQUE,     -- Mac: absolute path; browser: '/' || roots.name || '/' || rel_path (browser root names are unique)
    folder        TEXT    NOT NULL COLLATE NOCASE, -- parent directory of path (in: filter), no trailing '/'
    name          TEXT    NOT NULL,            -- basename incl. extension
    name_key      TEXT    NOT NULL,            -- casefold(NFC(name)) for conflict checks
    ext           TEXT    NOT NULL DEFAULT '', -- lower-case, no dot; compound exts allowed ('tar.gz')
    kind          TEXT    NOT NULL,            -- 18-kind taxonomy of filetypes.json (document, image, code, ...)
    mime          TEXT,
    lang          TEXT,                        -- programming language id from languages.json, lower-case ('python')
    size          INTEGER NOT NULL DEFAULT 0,
    mtime         REAL    NOT NULL,            -- modification time
    ctime         REAL,                        -- birth time when known (Mac st_birthtime)
    taken_at      REAL,                        -- EXIF DateTimeOriginal / media creation time
    best_date     REAL    NOT NULL,            -- COALESCE(taken_at, ctime<mtime ? ctime : mtime) used by date: filters and sort
    inode         INTEGER,                     -- Mac only
    quick_hash    TEXT,                        -- hex sha256(size||first64K||mid64K||last64K)[:32]  (§7.6)
    content_hash  TEXT,                        -- hex sha256 of whole file (duplicates), computed lazily
    duration      REAL,                        -- seconds, audio/video
    width         INTEGER,
    height        INTEGER,
    pages         INTEGER,                     -- paged documents
    gps           INTEGER NOT NULL DEFAULT 0,  -- 1 if location metadata present (has:gps); coordinates are never stored
    embedded_title TEXT,                       -- title stored inside the file (PDF/Office/ID3/HTML <title>); source of doc_text.title
    camera        TEXT,                        -- EXIF make + model ('Apple iPhone 13'), NULL if none
    audio_tags    INTEGER NOT NULL DEFAULT 0,  -- audio file has artist or album tags
    audio_track   INTEGER,                     -- video: 1 has an audio track, 0 has none, NULL unknown
    subtitles     INTEGER NOT NULL DEFAULT 0,  -- 1 if a text subtitle track (embedded or sidecar .srt/.vtt) was read
    has_text      INTEGER NOT NULL DEFAULT 0,  -- doc_text.content non-empty
    has_ocr       INTEGER NOT NULL DEFAULT 0,  -- doc_text.ocr non-empty
    has_speech    INTEGER NOT NULL DEFAULT 0,  -- doc_text.transcript non-empty
    cats          INTEGER NOT NULL DEFAULT 0,  -- category bitmask (§11.3): 1 screenshot,2 photo,4 scan,8 receipt,16 recording,32 music,64 screen_recording
    smart_title   TEXT,                        -- §11.5
    junk_name     INTEGER NOT NULL DEFAULT 0,  -- name matches the junk-name pattern (IMG_1234, Untitled 3, ...)
    favorite      INTEGER NOT NULL DEFAULT 0,
    last_opened   REAL,                        -- set by markOpened (ranking boost)
    sensitivity   INTEGER NOT NULL DEFAULT 0,  -- 0 normal, 1 names_only (exclusion rule or private-file default)
    status        TEXT    NOT NULL DEFAULT 'ok', -- ok|missing|offline|trashed (never 'error'; see error)
    error         TEXT,                        -- last failed stage's code (E_*), for ⚠ and is:unreadable; NULL when none
    missing_since REAL,
    first_seen    REAL    NOT NULL,
    indexed_at    REAL,                        -- last time the text stage finished
    UNIQUE (root_id, rel_path)
);
CREATE INDEX files_best_date   ON files(best_date);
CREATE INDEX files_kind_date   ON files(kind, best_date);
CREATE INDEX files_mtime       ON files(mtime);
CREATE INDEX files_ext         ON files(ext);
CREATE INDEX files_lang        ON files(lang) WHERE lang IS NOT NULL;
CREATE INDEX files_folder      ON files(folder);
CREATE INDEX files_size        ON files(size);
CREATE INDEX files_content     ON files(content_hash) WHERE content_hash IS NOT NULL;
CREATE INDEX files_quick       ON files(size, quick_hash) WHERE quick_hash IS NOT NULL;
CREATE INDEX files_inode       ON files(root_id, inode) WHERE inode IS NOT NULL;
CREATE INDEX files_cats        ON files(cats) WHERE cats <> 0;
CREATE INDEX files_fav         ON files(favorite) WHERE favorite = 1;
CREATE INDEX files_status      ON files(status) WHERE status <> 'ok';
CREATE INDEX files_name_key    ON files(root_id, folder, name_key);

-- 3. Tags (user-made; a tag is a collection) and machine labels --------------------------------
CREATE TABLE tags (
    id     INTEGER PRIMARY KEY,
    name   TEXT NOT NULL UNIQUE COLLATE NOCASE, -- 1..40 chars, trimmed, no leading '#'
    created_at REAL NOT NULL
);
CREATE TABLE file_tags (
    file_id INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
    tag_id  INTEGER NOT NULL REFERENCES tags(id)  ON DELETE CASCADE,
    added_at REAL NOT NULL,
    PRIMARY KEY (file_id, tag_id)
) WITHOUT ROWID;
CREATE INDEX file_tags_tag ON file_tags(tag_id, file_id);

CREATE TABLE file_labels (               -- Vision / CLIP labels and suggested tags
    file_id    INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
    label      TEXT    NOT NULL,          -- canonical label id from labels.json ('receipt', 'dog')
    confidence REAL    NOT NULL,          -- 0..1
    source     TEXT    NOT NULL,          -- 'vision' | 'mobileclip' (any CLIP model) | 'rule'
    dismissed  INTEGER NOT NULL DEFAULT 0,-- user dismissed it as a tag suggestion
    PRIMARY KEY (file_id, label)
) WITHOUT ROWID;
CREATE INDEX file_labels_label ON file_labels(label, confidence);

-- 4. The search document: one row per file, external content of both FTS tables --------------
--    Columns in bm25 weight order (constants.json search.bm25Weights = 10,6,5,2,2,3,1.5,1,0.8,0.6).
CREATE TABLE doc_text (
    file_id     INTEGER PRIMARY KEY REFERENCES files(id) ON DELETE CASCADE,
    name        TEXT NOT NULL DEFAULT '', -- basename with separators split: 'IMG_4821.jpg' -> 'IMG_4821.jpg IMG 4821 jpg'
    title       TEXT NOT NULL DEFAULT '', -- DERIVED, written only by repo.set_flags: files.embedded_title || ' ' || files.smart_title
    tags        TEXT NOT NULL DEFAULT '', -- DERIVED, written only by the tag helpers: user tags, space-joined
    labels      TEXT NOT NULL DEFAULT '', -- DERIVED, written only by repo.set_flags: labels.json words of file_labels rows
                                          -- with confidence >= labels.minIndexConfidence, then category words ('screenshot receipt')
    path        TEXT NOT NULL DEFAULT '', -- folder path relative to root, separators -> spaces
    symbols     TEXT NOT NULL DEFAULT '', -- code identifiers, split (getUserName -> getUserName get user name)
    meta        TEXT NOT NULL DEFAULT '', -- camera model, artist/album, author, email from/to/subject, sheet names, archive members
    content     TEXT NOT NULL DEFAULT '', -- document text / source code (capped, §7.8)
    ocr         TEXT NOT NULL DEFAULT '', -- text seen in images / scanned pages / video frames (segments)
    transcript  TEXT NOT NULL DEFAULT ''  -- speech-to-text (segments)
);

CREATE VIRTUAL TABLE fts_docs USING fts5(
    name, title, tags, labels, path, symbols, meta, content, ocr, transcript,
    content='doc_text', content_rowid='file_id',
    tokenize='porter unicode61 remove_diacritics 2'
);
CREATE VIRTUAL TABLE fts_names USING fts5(
    name, title, tags, path,
    content='doc_text', content_rowid='file_id',
    tokenize='trigram'
);

CREATE TRIGGER doc_text_ai AFTER INSERT ON doc_text BEGIN
    INSERT INTO fts_docs(rowid, name, title, tags, labels, path, symbols, meta, content, ocr, transcript)
    VALUES (new.file_id, new.name, new.title, new.tags, new.labels, new.path, new.symbols, new.meta, new.content, new.ocr, new.transcript);
    INSERT INTO fts_names(rowid, name, title, tags, path)
    VALUES (new.file_id, new.name, new.title, new.tags, new.path);
END;
CREATE TRIGGER doc_text_ad AFTER DELETE ON doc_text BEGIN
    INSERT INTO fts_docs(fts_docs, rowid, name, title, tags, labels, path, symbols, meta, content, ocr, transcript)
    VALUES ('delete', old.file_id, old.name, old.title, old.tags, old.labels, old.path, old.symbols, old.meta, old.content, old.ocr, old.transcript);
    INSERT INTO fts_names(fts_names, rowid, name, title, tags, path)
    VALUES ('delete', old.file_id, old.name, old.title, old.tags, old.path);
END;
CREATE TRIGGER doc_text_au AFTER UPDATE ON doc_text BEGIN
    INSERT INTO fts_docs(fts_docs, rowid, name, title, tags, labels, path, symbols, meta, content, ocr, transcript)
    VALUES ('delete', old.file_id, old.name, old.title, old.tags, old.labels, old.path, old.symbols, old.meta, old.content, old.ocr, old.transcript);
    INSERT INTO fts_names(fts_names, rowid, name, title, tags, path)
    VALUES ('delete', old.file_id, old.name, old.title, old.tags, old.path);
    INSERT INTO fts_docs(rowid, name, title, tags, labels, path, symbols, meta, content, ocr, transcript)
    VALUES (new.file_id, new.name, new.title, new.tags, new.labels, new.path, new.symbols, new.meta, new.content, new.ocr, new.transcript);
    INSERT INTO fts_names(rowid, name, title, tags, path)
    VALUES (new.file_id, new.name, new.title, new.tags, new.path);
END;

-- 5. Time/page-coded segments: offsets only, the text lives in doc_text ------------------------
CREATE TABLE segments (
    file_id     INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
    col         TEXT    NOT NULL,          -- 'content' | 'ocr' | 'transcript' | 'symbol' (code definitions; offsets into doc_text.content)
    char_start  INTEGER NOT NULL,          -- code points into doc_text.<col> ('symbol': into doc_text.content)
    char_end    INTEGER NOT NULL,
    t_start     REAL,                      -- seconds (speech segment / video frame)
    t_end       REAL,
    page        INTEGER,                   -- 1-based page (PDF pages, scanned pages)
    line        INTEGER,                   -- 1-based source line ('symbol' rows only)
    box         TEXT,                      -- OCR line box JSON [x,y,w,h] normalised 0..1, top-left origin, orientation applied
    symbol      TEXT,                      -- 'symbol' rows: the defined name ('parse_invoice')
    PRIMARY KEY (file_id, col, char_start)
) WITHOUT ROWID;

-- 6. Did-you-mean vocabulary (rebuilt by maintenance; §8.3) ----------------------------------
--    Terms are PORTER STEMS ('invoic'); never shown to users. The display word is read back with snippet().
CREATE VIRTUAL TABLE fts_docs_vocab USING fts5vocab(fts_docs, 'row');
CREATE TABLE vocab (
    id    INTEGER PRIMARY KEY,              -- 1 = most frequent (assigned in descending doc frequency)
    term  TEXT    NOT NULL,                 -- porter stem
    docs  INTEGER NOT NULL
);
CREATE INDEX vocab_term ON vocab(term);
CREATE VIRTUAL TABLE vocab_tri USING fts5(term, content='vocab', content_rowid='id', tokenize='trigram');

-- 7. Indexing tasks (§7) ---------------------------------------------------------------------
CREATE TABLE tasks (
    file_id     INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
    stage       TEXT    NOT NULL,           -- hash|meta|text|ocr|labels|video|speech
    state       INTEGER NOT NULL DEFAULT 0, -- 0 queued, 1 running, 2 done, 3 failed, 4 skipped, 5 blocked (reason in error)
    priority    INTEGER NOT NULL,           -- 0 (most urgent) .. 7
    args        TEXT,                       -- JSON stage arguments, e.g. {"pages":[3,4,9]} for ocr of scanned PDF pages
    version     INTEGER NOT NULL DEFAULT 1, -- stage implementation version that produced the result
    producer    TEXT,                       -- e.g. 'vision-13.5', 'tesseract-7-fast-eng', 'whisper-base'
    attempts    INTEGER NOT NULL DEFAULT 0,
    not_before  REAL    NOT NULL DEFAULT 0, -- retry backoff
    cost        REAL    NOT NULL DEFAULT 1, -- estimated seconds (size/duration based), for ETAs
    sort_key    REAL    NOT NULL DEFAULT 0, -- within a priority: -best_date (newest first)
    error       TEXT,                       -- failed/skipped: E_* code; blocked: 'needs_model:<id>' | 'needs_redrop' | 'needs_ffmpeg'
    updated_at  REAL    NOT NULL,
    PRIMARY KEY (file_id, stage)
) WITHOUT ROWID;
CREATE INDEX tasks_pick  ON tasks(state, stage, priority, sort_key) WHERE state IN (0, 5);
CREATE INDEX tasks_state ON tasks(stage, state);

-- 8. Saved searches -----------------------------------------------------------------------------
CREATE TABLE saved_searches (
    id          INTEGER PRIMARY KEY,
    name        TEXT NOT NULL UNIQUE COLLATE NOCASE,
    query       TEXT NOT NULL,              -- raw query string, re-parsed on every run
    pinned      INTEGER NOT NULL DEFAULT 1, -- shown on Home
    created_at  REAL NOT NULL
);

-- 9. Semantic vectors (reserved for v1.1; nothing writes this table in v1) ---------------------
CREATE TABLE embeddings (
    id          INTEGER PRIMARY KEY,
    file_id     INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
    col         TEXT    NOT NULL,
    char_start  INTEGER NOT NULL,
    char_end    INTEGER NOT NULL,
    model       TEXT    NOT NULL,           -- 'potion-base-8M@bf8b0566'
    vec         BLOB    NOT NULL            -- float16 little-endian, 256 dims, L2-normalised
);
CREATE INDEX embeddings_file ON embeddings(file_id);

-- 10. Key/value settings and activity ----------------------------------------------------------
CREATE TABLE settings (
    key    TEXT PRIMARY KEY,
    value  TEXT NOT NULL                     -- JSON
) WITHOUT ROWID;

CREATE TABLE activity (                     -- user-visible events (couldn't read, downloads, scans); pruned at 2,000 rows
    id      INTEGER PRIMARY KEY,
    at      REAL NOT NULL,
    kind    TEXT NOT NULL,                  -- 'scan_done'|'stage_failed'|'model_ready'|'root_offline'|...
    file_id INTEGER,
    data    TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX activity_at ON activity(at);
```

`thumbs.db` (browser only; Mac keeps thumbnails as files in the cache dir) — separate database file so
thumbnail churn never bloats the index:

```sql
-- site/app/shared/schema.sql does NOT contain this; it lives in engine/web/db.js as THUMBS_SQL.
CREATE TABLE thumbs (
    file_id  INTEGER NOT NULL,
    variant  TEXT    NOT NULL,     -- 's96' | 's256' | 's1024' | 'f<ms>' (video frame) | 'p<n>w<width>' (page)
    mime     TEXT    NOT NULL,     -- image/webp or image/jpeg
    bytes    BLOB    NOT NULL,
    at       REAL    NOT NULL,
    PRIMARY KEY (file_id, variant)
) WITHOUT ROWID;
```

### 5.2 `site/app/shared/journal.sql` (journal database, `user_version = 1`)

The organize journal and network log live in their own database so wiping or rebuilding the index never loses
undo history.

```sql
CREATE TABLE batches (
    id          TEXT PRIMARY KEY,           -- ULID (26 chars, Crockford base32)
    op          TEXT NOT NULL,              -- rename|move|trash|dedupe|undo
    state       TEXT NOT NULL,              -- planned|applying|done|partial|failed|undone|abandoned
    plan_hash   TEXT NOT NULL,              -- hex sha256 of canonical plan JSON (§11.6)
    title       TEXT NOT NULL,              -- "Rename 14 files"
    undo_of     TEXT REFERENCES batches(id) ON DELETE SET NULL,
    root_id     INTEGER,                    -- browser: single root; Mac: NULL
    created_at  REAL NOT NULL,
    applied_at  REAL,
    finished_at REAL,
    counts      TEXT NOT NULL DEFAULT '{}'  -- {"total":n,"done":n,"skipped":n,"failed":n}
);
CREATE TABLE ops (
    batch_id    TEXT    NOT NULL REFERENCES batches(id) ON DELETE CASCADE,
    seq         INTEGER NOT NULL,           -- execution order
    kind        TEXT    NOT NULL,           -- rename|move|trash|restore|mkdir (restore = inverse of trash;
                                            -- mkdir rows: Mac only, never PlanItems; the browser never journals mkdir)
    file_id     INTEGER,                    -- index id at plan time (may be stale later)
    src         TEXT    NOT NULL,           -- Mac: absolute path; browser: rel path inside root
    dst         TEXT,                       -- planned destination (NULL for trash)
    result_path TEXT,                       -- exact final location, written WITH state 'intent' before executing
                                            -- (Mac trash: filled after trashItemAtURL returns; §11.6)
    temp_path   TEXT,                       -- two-step intermediate (§11.7): browser `.<name>.sift-<batch6>-<seq>.tmp`,
                                            -- Mac `.<name>.sift-<seq:04d>`
    pre_json    TEXT    NOT NULL,           -- {"size":..,"mtime":..,"inode":..,"volumeUuid":..,"quickHash":..} at plan time;
                                            -- may add "keep":{"id","path","contentHash"} (dedupe) and
                                            -- "undoOf":{"batch","seq"} (undo)
    post_json   TEXT,                       -- same keys for the file at result_path, captured right after the op (undo checks this)
    state       TEXT    NOT NULL DEFAULT 'pending', -- pending|intent|done|skipped|failed|undone
    error       TEXT,
    at          REAL,
    PRIMARY KEY (batch_id, seq)
) WITHOUT ROWID;
CREATE INDEX ops_state ON ops(state) WHERE state = 'intent';

CREATE TABLE userdata (                     -- durable copy of the user's own data (§5.6 format), rewritten
    id      INTEGER PRIMARY KEY CHECK (id = 1), -- 5 s after the last tag/favorite/saved-search/dismiss change
    at      REAL NOT NULL,
    doc     TEXT NOT NULL                    -- JSON userdata document
);

CREATE TABLE net_log (                      -- Mac only: every outbound connection attempt
    id      INTEGER PRIMARY KEY,
    at      REAL NOT NULL,
    host    TEXT NOT NULL,
    purpose TEXT NOT NULL,                  -- 'model:whisper-base' | 'blocked'
    allowed INTEGER NOT NULL,
    bytes   INTEGER
);
```

### 5.3 Pragmas

| Pragma | Mac index | Mac journal | Browser index (sahpool) | Browser journal / thumbs |
|---|---|---|---|---|
| `journal_mode` | WAL | WAL | TRUNCATE (web-storage: fastest with sahpool) | TRUNCATE |
| `synchronous` | NORMAL | FULL + `fullfsync=ON` + `checkpoint_fullfsync=ON` | NORMAL | journal FULL, thumbs OFF |
| `foreign_keys` | ON | ON | ON | ON |
| `busy_timeout` | 5000 | 5000 | — (single connection) | — |
| `cache_size` | -65536 (64 MB) | -2000 | -32768 | -2000 |
| `temp_store` | MEMORY | MEMORY | MEMORY | MEMORY |
| `secure_delete` | ON (old extracted text zeroed) | ON | ON | OFF |
| `mmap_size` | not set (no-op on system SQLite) | — | — | — |

Browser: `installOpfsSAHPoolVfs({name:'sift-pool', directory:'/sift/pool', initialCapacity:12})` (three
databases, their journals and an export need more than the default slots).

Mac files are created `0600` before SQLite opens them (`paths.ensure_private_file`), and the process sets
`umask 077` first thing. Mac readers: a pool of `constants.mac.readers` (4) read-only connections
(`file:…?mode=ro`, `uri=True`, `check_same_thread=False`, one per request thread); one writer connection owned by
the writer thread (§7.3).

### 5.4 Migrations

- `PRAGMA user_version` holds the schema version. `db.migrate(conn, sql_dir)` applies, in order, `schema.sql`
  for version 0 → 1, then files `migrations/NNN.sql` (none in v1; the directory `site/app/shared/migrations/` is
  created empty with a `.keep`), each in one transaction that ends with `PRAGMA user_version = N`.
- A database with `user_version` higher than the app knows is opened read-only, and the UI shows "This index was
  made by a newer version of Sift." Never downgrade.
- Index is a cache: if migration fails or the index is corrupt, the engine renames/drops it (Mac
  `index.sqlite3.broken-<ts>`), rebuilds after showing a notice (`index_rebuilt`), and re-imports user data (tags,
  favorites, saved searches, dismissed labels) from the journal database's `userdata` row (§5.2), which both
  engines rewrite 5 s after every user-data change. On the Mac the re-import is `userdata.restore_if_needed()`
  (P05, §6.6), called from `sift.search.register` at startup after an index rebuild.
- "Corrupt" (Mac) means only a corruption `sqlite3.DatabaseError` on open ("file is not a database", "database
  disk image is malformed") or a `PRAGMA quick_check` that does not answer `ok`. Other open errors (unable to open,
  disk I/O, locked) are startup errors: they are reported and never move the index aside.
- `settings` key `schema.fts_tokenizer_version` = 1; changing tokenizer options requires a full FTS rebuild
  (`INSERT INTO fts_docs(fts_docs) VALUES('rebuild')`), never an in-place edit.

### 5.5 Storage locations

**Mac** (`mac/sift/paths.py`; everything overridable by `SIFT_DATA_DIR` for tests; dirs `0700`, files `0600`):

| Path | Contents | Backed up by Time Machine | Wiped by "Delete all Sift data" |
|---|---|---|---|
| `~/Library/Application Support/Sift/index.sqlite3` (+`-wal`,`-shm`) | index | **no** (backup-exclude xattr set on all three files at creation) | yes |
| `~/Library/Application Support/Sift/journal.sqlite3` | organize journal, user-data copy, net log | yes | yes (after warning that undo history is lost) |
| `~/Library/Application Support/Sift/settings.json` | settings that must exist before the DB opens (port, window, log level) | yes | yes |
| `~/Library/Application Support/Sift/userdata/YYYY-MM-DD.json` | daily export of tags/favorites/saved searches/dismissed labels; keep 14 | yes | yes |
| `~/Library/Application Support/Sift/models/<id>/` | downloaded models | no (`com.apple.metadata:com_apple_backup_excludeItem` set) | yes |
| `~/Library/Application Support/Sift/app/` | the installed release + `.venv` (install.sh) | yes | no (uninstall removes) |
| `~/Library/Caches/Sift/thumbs/<id % 256 hex>/<id>-<variant>.webp` | thumbnails, frames, page renders | no | yes |
| `~/Library/Caches/Sift/tmp/` (0700) | worker scratch, ffmpeg/whisper stderr files (deleted after each task), cleared at start | no | yes |
| `~/Library/Logs/Sift/sift.log` | rotated 5 × 2 MB; never contains file text or queries (paths only at DEBUG) | no | yes |
| `~/Library/WebKit/local.sift.app/` | WKWebView data of the window (private mode keeps it near-empty) | — | yes |
| `~/Applications/Sift.app` | launcher stub | — | no (`scripts/uninstall.sh` removes it) |
| `~/Library/Application Support/Sift/launch-target` | one line: the absolute path of `scripts/run.sh` the stub execs (§13.3) | yes | no |

Folder access is granted per folder by macOS (TCC) the first time Sift reads Desktop/Documents/Downloads or a
removable/network volume. Full Disk Access is never requested.

**Browser** (OPFS, origin `https://faarisaahmed.github.io`, app scope `/file-organize/app/`):

| OPFS path | Contents |
|---|---|
| `/sift/pool/` | opfs-sahpool VFS directory (opaque file names) holding `index.db`, `journal.db`, `thumbs.db` |
| `/sift/handles` | not a file: FileSystemDirectoryHandles are stored in IndexedDB `sift` store `handles` (key = root id); the auto-backup file handle (§10.8) in store `backup` |
| Cache Storage `sift-shell-<version>` | app shell (SW) |
| Cache Storage `sift-models-v1` | opt-in models (written by the P09 fetcher, served by the SW) |
| localStorage `sift.lastExportAt`, `sift.ui` | tiny UI prefs; no file data |

Wipe touches **only Sift-named storage** (the origin is shared, §10.9): close DBs → `sahpool.removeVfs()` →
delete OPFS directory `/sift` → `indexedDB.deleteDatabase('sift')` → delete caches whose name starts with
`sift-` → unregister only the registration whose `scope` ends with `/file-organize/app/` → remove only
localStorage keys starting with `sift.` → reload. Never `localStorage.clear()`, never other caches or
databases. Users' folders and `_Sift Trash` are never touched by wipe (the wipe dialog says so and links
"Empty Sift Trash" first).

### 5.6 Export / import format

`exportUserData(opts?)` returns, and `importUserData()` accepts, one JSON document (UTF-8, `.sift.json`).
On the Mac the UI calls `exportUserData({save:true})`, which writes `~/Downloads/Sift tags YYYY-MM-DD.sift.json`
(suffix ` (2)` on conflict) and returns `{path}` (WKWebView does not handle blob downloads); the browser calls it
without `save` and downloads the returned document as a blob.

```json
{
  "format": "sift-userdata",
  "version": 1,
  "exportedAt": "2026-12-19T10:00:00Z",
  "engine": "mac",
  "tags": [{"name": "taxes-2024", "createdAt": 1797000000.0}],
  "savedSearches": [{"name": "receipts 2024", "query": "is:receipt date:2024", "pinned": true}],
  "files": [
    {"relPath": "Taxes/2023/scan0007.pdf", "rootName": "Documents", "path": "/Users/u/Documents/Taxes/2023/scan0007.pdf",
     "size": 182044, "quickHash": "9f2c…", "contentHash": null,
     "tags": ["taxes-2024"], "favorite": true, "dismissedLabels": ["receipt"]}
  ],
  "settings": {"reading.ocrLanguages": ["en-US"], "ui.sort": "relevance"}
}
```
- Only files that carry user data (tag, favorite, dismissed label) are listed. `path` is present only for Mac
  exports.
- Import matches each entry to an indexed file by: (1) exact `path` (Mac), (2) `rootName` + `relPath`,
  (3) `size` + `quickHash` (browser: `quick_hash` of new rows is backfilled by the leader in the background,
  never for names-only files, §7.6, so a pending entry may match on a later retry); unmatched entries are kept in
  `settings` key `import.pending` (each entry gets
  `"origin":"import"` and `"at"`) and retried after each scan for 30 days. Import never overwrites: tags are
  unioned, favorite is OR-ed.
- Organize moves whose destination is outside every root or excluded (§11.6 warning `outside_root`) copy the
  moved files' entries into `import.pending` with `"origin":"organize"` and the new `path`; those entries never
  expire, so adding that folder later brings the tags back.
- The `userdata` row of the journal database (§5.2) and the Mac daily snapshot files use the same format.
- `exportIndex()` (Mac, browser): copies the index database file (Mac: `VACUUM INTO`; browser: sahpool
  export) for debugging/backup; never automatic.

---
## 6. Contracts

> **v2.** `Home` adds `kinds`, `langs`, `added`, and `saved[].count` / `newCount` (files first seen after
> `settings['saved.seenAt'][id]`, else after the search was saved). `SearchResult.tier` adds `'closest'`; `missing: string[]` is
> always present. `ReasonKind` adds `'meaning'` (`col`, `charStart` = the chunk) and `'looks'` (`col:'image'`). `sort` is one of
> `SORT_VALUES`. `QueueStatus.coverage` adds `embed`; `blockedByReason` may hold `unavailable:<stage>`. `ModelState` adds
> `feature`, `auto`, `role` (`primary` offered, `optional` never on by default, `legacy` listed only while installed).
> Thumbnail sizes are 96, 256, 512, 1024 (`THUMB_SIZES`; the nearest size at or above the asked one). An engine over sample files
> says `info.demo: true` and may give `info.examples`.

### 6.1 Shared data shapes

Written as JSDoc typedefs in `site/app/engine/contract.js` (P00). Python returns the **same JSON** (camelCase
keys) from every RPC handler. "?" means the key may be absent; `null` is used only where written.

```js
/** @typedef {number} FileId   SQLite rowid */

/** @typedef {{key:string, value:string, label:string, raw:string, span:[number,number],
 *             natural:boolean, negated:boolean}} Chip
 *  key: 'type'|'kind'|'ext'|'lang'|'tag'|'in'|'date'|'modified'|'size'|'has'|'is'|'label'
 *       (`date:`, `on:`, `before:`, `after:` and bare date phrases all give key 'date', each with its own raw)
 *  raw: the exact query text of the filter ('type:pdf', 'last week', '-tag:old', 'tag:"tax 2023"')
 *  span: [start, end) in code points of the query string; natural: came from a bare date phrase */

/** @typedef {{kind:ReasonKind, snippetHtml:string, col:string, t?:number, page?:number, line?:number,
 *             box?:[number,number,number,number], symbol?:string, tag?:string, label?:string, folder?:string}} Reason
 *  ReasonKind: 'filename'|'title'|'tag'|'label'|'folder'|'code'|'page'|'text'|'meta'|'photo_text'
 *            |'screenshot_text'|'scan_page'|'video_text'|'speech'
 *  snippetHtml: escaped text; the only markup is <mark>…</mark> (§3.12); ≤ 240 code points of text */

/** @typedef {{id:FileId, rootId:number, name:string, smartTitle:string|null, junkName:boolean,
 *   kind:string, group:string, ext:string, lang:string|null, folder:string, relPath:string,
 *   size:number, date:number, mtime:number, duration:number|null, width:number|null, height:number|null,
 *   favorite:boolean, status:'ok'|'missing'|'offline', error:string|null, pendingDeep:boolean,
 *   hasThumb:boolean, reason:Reason|null, moreReasons:number, score:number}} Hit
 *  group: coarse UI group from filetypes.json (photos|videos|audio|documents|code|archives|other)
 *  date: files.best_date; error: files.error (E_* code of the last failed stage) or null;
 *  pendingDeep: any ocr/speech/video/labels task queued, running or blocked (not failed);
 *  hasThumb: this file's kind CAN have a thumbnail (image, video, pdf, presentation, design) and it is not
 *  names-only — not "a thumbnail exists" */

/** @typedef {{q:string, total:number, tier:'ranked'|'recent'|'names', hits:Hit[], offset:number, limit:number,
 *   chips:Chip[], scope:null|'name'|'content'|'ocr'|'transcript'|'symbols', warnings:string[], terms:string[],
 *   corrected:string|null, didYouMean:string|null,
 *   pending:{text:number, ocr:number, speech:number, video:number}, tookMs:number}} SearchResult
 *  tier: defined for EVERY query that is not in the names tier (text, filter-only and empty alike): 'recent' iff
 *  total > rankCap (rows ordered newest first; UI shows "Showing newest of 41,200 matches"), otherwise 'ranked'
 *  (filter-only and empty queries are still ordered newest first; only the label follows the count). The
 *  vectors (tests/vectors/search.json, §6.10.6) follow this rule. tier 'names': short-prefix/typing
 *  names-only mode (§8.2 step 1). terms: plain words for UI-side highlighting;
 *  scope: §8.1 (all positive words share one field prefix) */

/** @typedef {{value:string, label:string, count:number, raw:string}} FacetValue
 *  @typedef {{total:number, kinds:FacetValue[], dates:FacetValue[], folders:FacetValue[], langs:FacetValue[],
 *   tags:FacetValue[], cats:FacetValue[], withoutChip:{raw:string, count:number}[]}} Facets */

/** @typedef {{recent:Hit[], examples:{kind:ReasonKind, label:string, query:string}[],
 *   shelves:{id:string, label:string, query:string, count:number,
 *   sub?:{label:string, query:string, count:number}[]}[], tags:{name:string, count:number, query:string}[],
 *   saved:{id:number, name:string, query:string}[], duplicates:{files:number, bytes:number, query:string},
 *   unnamed:{files:number, query:string}}} Home
 *  examples: ≤ 4 "Try searching" items (§8.8); tags[].query is always quoted: 'tag:"taxes-2024"' */

/** @typedef {Reason & {charStart:number}} Match   charStart: code point in doc_text.<col> */

/** @typedef {Hit & {path:string, mime:string|null, ctime:number|null, takenAt:number|null, pages:number|null,
 *   gps:boolean, camera:string|null, tags:string[], labels:{label:string, confidence:number, source:string}[],
 *   suggestedTags:string[], symbols:{name:string, line:number}[], categories:string[],
 *   stages:Object<string,'queued'|'running'|'done'|'failed'|'skipped'|'blocked'>,
 *   duplicates:{id:FileId, path:string}[], available:boolean, unavailableReason:string|null,
 *   textStats:{content:number, ocr:number, transcript:number}}} FileDetail
 *  path: Mac absolute path; browser '/<root name>/<relPath>'; textStats: code point lengths;
 *  symbols: from segments rows with col 'symbol' (symbol, line), in line order */

/** @typedef {{text:string, marks:[number,number][], segments:{charStart:number, charEnd:number, t?:number,
 *   tEnd?:number, page?:number, line?:number, box?:number[]}[], offset:number, truncated:boolean,
 *   total:number}} TextSlice
 *  text: RAW text (never HTML) = cpSlice(doc_text.<col>, offset, offset+limit).
 *  marks: only when `q` was given: [start, end) code-point ranges RELATIVE TO `text` of every match of q's
 *  positive terms in that column (from FTS5 highlight() of the whole column, then clipped to the slice).
 *  segments: rows of `segments` for that column overlapping the slice, offsets relative to `text`.
 *  total: code-point length of the whole column. */

/** @typedef {{source:'path', path:string} | {source:'handle', handle:FileSystemDirectoryHandle}
 *           | {source:'files', files:File[], name:string}} RootSource
 *  returned by pickFolders() and droppedPaths(); accepted by addRoot() */

/** @typedef {{id:number, kind:'path'|'handle'|'snapshot', name:string, path:string|null,
 *   state:'ok'|'scanning'|'needs_permission'|'needs_attention'|'offline'|'removed', fileCount:number,
 *   lastScanAt:number|null, snapshotAt:number|null, removable:boolean, volumeName:string|null,
 *   attention:null|{vanished:number, reason:'many_vanished'|'volume_changed'},
 *   settings:{exclude:string[], namesOnly:string[]}}} Root */

/** @typedef {{queued:number, running:number, done:number, failed:number, blocked:number,
 *   ratePerMin:number|null, etaSec:number|null}} LaneStatus
 *  @typedef {{paused:boolean, pauseReason:null|'user'|'lowpower'|'battery'|'thermal'|'disk',
 *   pausedUntil:number|null, throttled:boolean, lanes:Object<string,LaneStatus>, stages:Object<string,LaneStatus>,
 *   coverage:{files:number, text:number, ocr:number, speech:number, video:number, labels:number},
 *   failed:number, failedByReason:Object<string,number>, blockedByReason:Object<string,number>,
 *   current:{lane:string, fileId:FileId, name:string}|null, scanning:{rootId:number, found:number}[],
 *   keptPrivate:number}} QueueStatus
 *  pauseReason 'battery' = on battery below 20%; 'lowpower' = macOS Low Power Mode; throttled = on battery
 *  (fewer workers, background QoS). failed / failedByReason exclude E_DATALESS (reported in
 *  failedByReason.E_DATALESS only) and blocked tasks. blockedByReason keys: 'needs_model:<id>',
 *  'needs_redrop', 'needs_ffmpeg'. queued/running/blocked counts, etaSec and idle consider only tasks of files
 *  with status 'ok' (browser: and a live root); tasks of missing/offline/trashed files are parked, are not
 *  counted as work, and resume when the file returns. */

/** @typedef {{id:string, label:string, purpose:string, bytes:number, downloadBytes:number, host:string,
 *   licence:string, bundle:boolean, state:'absent'|'downloading'|'verifying'|'preparing'|'ready'|'failed',
 *   received?:number, error?:string}} ModelState
 *  downloadBytes: what a download would fetch now (browser: model + lazy runtime files not yet cached) */

/** @typedef {{seq:number, id:FileId|null, kind:string, src:string, dst:string|null,
 *   displaySrc:string, displayDst:string|null, status:'ok'|'renamed'|'skip', reason?:string,
 *   note?:string}} PlanItem
 *  note: e.g. dedupe 'tags home, work and ☆ move to the kept file'; undo 'changed since, will not be undone'
 *  kind: rename|move|trash|restore ('restore' = the inverse of trash, in undo plans, both engines; displaySrc
 *  'Trash'). mkdir is never a PlanItem: the Mac journals mkdir ops of its own (§5.2), the browser creates
 *  folders inside the op that needs them and never journals mkdir. Two-step temp names: §11.7.
 *  rootId (browser only, optional): the plan's single root (one root per plan), for the readwrite request inside
 *  the Apply click even when no item has a file id; the Mac omits it.
 *  @typedef {{planId:string, planHash:string, op:'rename'|'move'|'trash'|'dedupe'|'undo', title:string,
 *   items:PlanItem[], totals:{count:number, bytes:number, skipped:number},
 *   warnings:{code:string, message:string, count:number}[], expiresAt:number, rootId?:number}} Plan */

/** @typedef {{id:string, op:string, state:string, title:string, createdAt:number, appliedAt:number|null,
 *   counts:{total:number, done:number, skipped:number, failed:number}, undoOf:string|null,
 *   undoneBy:string|null, canUndo:boolean}} Batch */

/** @typedef {{label:string, method:string, args:any[]}} NoticeAction
 *  @typedef {{id:string, level:'info'|'warn'|'error', code:string, message:string,
 *   action?:NoticeAction, actions?:NoticeAction[], data?:object, at:number}} Notice
 *  'organize_interrupted': data {batchId, done, total, failed, needsAttention} (needsAttention: display paths,
 *  ≤ 20; may be empty),
 *  actions = recoverBatch undo/finish/leave */

/** @typedef {{locations:{label:string, path:string, bytes:number}[],
 *   network:{allowedHosts:string[], log:{at:number, host:string, purpose:string, allowed:boolean}[]},
 *   guard:MacGuard|WebGuard}} PrivacyReport
 *  @typedef {{engine:'mac', sandbox:Object<string,'on'|'off'>, socketGuard:boolean, blocked:number,
 *   ffmpegWhitelist:boolean}} MacGuard        sandbox: per lane (§7.3)
 *  @typedef {{engine:'web', csp:boolean, sw:boolean, crossOriginIsolated:boolean, violations:number,
 *   sharedOrigin:boolean}} WebGuard           violations: securitypolicyviolation events this session */

/** @typedef {{code:string, message:string, details?:object}} SiftErrorShape */
```

### 6.2 Engine interface

One interface, two implementations: `HttpEngine` (Mac, `engine/mac/http-engine.js`, P00) and `WebEngine`
(browser, `engine/web/web-engine.js`, P07). **Every method is `async`** (returns a Promise) in both engines,
including the URL methods (HttpEngine resolves them immediately without a request; WebEngine may wait for a
render, §10.2), and rejects with a `SiftError` (`{code, message, details}`, `instanceof Error`). `createEngine`
sets `engine.info = await engineInfo()` and `engine.capabilities = engine.info.capabilities`.

`contract.js` exports these exact lists (a contract test checks them against the table):
- `RPC_METHODS`: every method below whose "Kind" is `rpc`. These names are the Mac RPC names (§9.2) and the
  page ↔ leader worker RPC names (§10.3).
- `PAGE_METHODS`: Kind `page` — implemented in the page by each engine, never sent over RPC
  (`on`, `close`, `releaseUrl`, `mediaUrl`, `mediaBytes`, `thumbnailUrl`, `frameUrl`, `pageUrl`).
- `MAC_UNSUPPORTED = ['emptySiftTrash']` and `WEB_UNSUPPORTED = ['pickDestination', 'droppedPaths', 'reveal',
  'quickLook', 'openWithApps', 'appIcons', 'openWith', 'openWithRules', 'forgetOpenWith']`: the engine answers `E_UNSUPPORTED` without a request (HttpEngine) or in the page (WebEngine).
- The Mac dispatch test asserts `set(handlers) == set(RPC_METHODS) − set(MAC_UNSUPPORTED)`; the browser test
  asserts the same for the leader's merged handler table with `WEB_UNSUPPORTED`.

| Method | Kind | Args | Returns | Notes / capability |
|---|---|---|---|---|
| `engineInfo()` | rpc | | `{engine:'mac'|'web', version, commit, capabilities, limits:{maxFiles, rankCap}, places?}` | cached as `engine.info`; `places` (Mac and Windows program): `[{id, name, path}]` of Desktop, Documents, Downloads, Pictures, Movies or Videos, Music, worked out without opening them; `limits.maxFiles` is `null` on the Mac (no cap) |
| `status()` | rpc | | `{queue:QueueStatus, roots:Root[], models:ModelState[], notices:Notice[], settings:object, storage?:{persisted, usage, quota}}` | |
| `pickFolders()` | rpc | | `RootSource[]` (`[]` if cancelled) | must be called inside a click (browser user activation; WebEngine runs the picker in the page). Mac: native multi-select dialog |
| `droppedPaths()` | rpc | | `RootSource[]` | Mac only: after a drop on the window the page calls it with no args; the server reads pywebview's `_dnd_state` (§9.6) |
| `addRoot(src)` | rpc | `RootSource` | `Root` | Mac probes access off-thread; `E_TCC_DENIED` → root saved as `needs_permission` (not thrown). Mac: a `path` starting with `~/` is expanded to the current user's home by the engine (the UI does not know the home folder). Overlaps (§7.6): a folder inside an existing root → `E_CONFLICT` `details:{reason:'inside_root', rootId, name}`; an already-included folder → `E_CONFLICT` `{reason:'same_root', rootId}` (the Welcome sheet treats it as already added); a parent of existing roots absorbs them (their rows move to the new root, ids kept) |
| `removeRoot(rootId)` | rpc | | `void` | deletes index rows only |
| `reconnectRoot(rootId, src?)` | rpc | browser snapshot: `{source:'files', files}`; NotFoundError recovery: `{source:'handle', handle}` | `Root` | browser: `requestPermission` (click); Mac: opens Privacy pane, then rescans; requeues `needs_redrop` tasks when files are given |
| `rescan(rootId?, opts?)` | rpc | `{acceptMissing?:boolean}` | `void` | `acceptMissing` clears `needs_attention` and lets the pass mark vanished files missing (§7.6) |
| `setRootSettings(rootId, s)` | rpc | `{exclude?, namesOnly?}` | `Root` | re-evaluates exclusions |
| `listFolders(rootId, rel?)` | rpc | | `{name, rel}[]` | move-destination tree (both engines) |
| `pickDestination()` | rpc | | `{path}|null` | Mac only (`nativeFolderDialog`) |
| `search(q, opts?)` | rpc | `{mode:'typing'|'submit', sort:'relevance'|'newest', offset=0, limit=50, channel='main', noCorrect?}` | `SearchResult` | superseded calls reject `E_SUPERSEDED` (§8.9). `offset`/`limit`: any finite number is accepted and clamped (`offset ≥ 0`, `limit ≤ 200`, `offset + limit ≤ 1000`) |
| `facets(q, opts?)` | rpc | `{channel='main'}` | `Facets` | supersedes only older `facets` calls on that channel |
| `home()` | rpc | | `Home` | |
| `matches(id, q, opts?)` | rpc | `{limit=5}` | `Match[]` | ordered by display priority then position |
| `getFile(id)` | rpc | | `FileDetail` | |
| `getText(id, opts?)` | rpc | `{col='content'|'ocr'|'transcript', offset=0, limit=200000, q?}` | `TextSlice` | raw text, never HTML; `marks` when `q` is given; `limit` above 200000 is capped at 200000; non-integer or negative `offset`/`limit` → `E_BAD_REQUEST` |
| `mediaUrl(id)` | page | | `string|null` | Mac `/media/<id>`; browser blob URL of the original (null when unavailable) |
| `mediaBytes(id, max)` | page | bytes | `Uint8Array|null` | the first `max` bytes of the original (MIDI preview); null when unavailable. The browser's policy lets no script read a blob URL, so this reads the file itself |
| `thumbnailUrl(id, opts?)` | page | `{size:96|256|1024}` | `string|null` | the UI calls it only when `hit.hasThumb`. Mac: `/thumb/<id>?s=<size>` (the server renders on demand, waits ≤ `render.waitSec`, else 404 → UI shows the kind icon). Browser: resolves after the render (≤ `render.waitSec`) to a blob URL, or null |
| `frameUrl(id, t)` | page | seconds | `string|null` | `frameExtraction`; Mac `/frame/<id>?t=<ms>` |
| `pageUrl(id, page, opts?)` | page | `{width=1200}` | `string|null` | `pdfPageRender`; Mac `/page/<id>/<n>?w=<px>` |
| `releaseUrl(url)` | page | | `void` | revokes blob URLs (no-op on Mac) |
| `open(id)` | rpc | | `{opened:boolean, revealed:boolean, downloaded?:boolean}` | Mac: risky types are revealed instead (§9.7); the app the user chose in Sift for this type is used, and when that is gone the default app, with its name in `appGone`; browser: "Open copy" rules (§3.13) run in the page |
| `openWithApps(ids)` | rpc | 1 to 100 ids | `{apps:{id, name, default}[], other:boolean, ext:string|null, always:string|null}` | `openWithList`. Apps that open all of the files, the one a plain Open uses first. `id`: random, good for these files for 10 minutes; never a path. `ext`: the type a choice can be kept for; `always`: the app kept for it |
| `appIcons(appIds)` | rpc | ids of a list | `{[id]: string|null}` | `openWithList`; `data:` addresses. Apart from the list because the first icon of an app is slow |
| `openWith(ids, appId, opts?)` | rpc | an id of a list made for these files, or `'other'` = the system's dialog; `{always?:boolean}` | `{opened, skipped, cancelled, app, remembered}` | `openWith`. Rules in §9.7. Windows: `'other'` and one file only |
| `openWithRules()` / `forgetOpenWith(ext)` | rpc | | `{ext, app, missing, icon}[]` / `void` | the choices for a type (Settings › Opening) |
| `reveal(id)` | rpc | `id`: a file, or `{rootId, rel}` for a folder (an added folder or one inside it) | `void` | `revealInFileManager` |
| `quickLook(id)` | rpc | | `void` | `quickLook` |
| `markOpened(id)` | rpc | | `void` | sets `last_opened` |
| `prioritize(ids, opts?)` | rpc | `{include?:string[]}` | `void` | P0 for all pending stages of these files; `include` (e.g. `['video']`) also enqueues those stages at P0 ignoring duration limits (§7.1); the task args this writes are Mac `{forced:true}`, browser `{force:true}` (stages accept both, §6.7) |
| `retry(ids?)` | rpc | omit = all failed | `{requeued:number}` | |
| `pause(opts?)` | rpc | `{until?:number|null}` (null/absent = until resumed) | `QueueStatus` | persisted in `queue.paused` / `queue.pausedUntil` (`setSettings` on those keys behaves like `pause()`/`resume()`, §6.10.2) |
| `resume()` | rpc | | `QueueStatus` | |
| `listTags()` | rpc | | `{id, name, count}[]` | |
| `tagFiles(ids, names)` | rpc | | `void` | creates tags as needed; names validated (§11.1), `E_BAD_REQUEST` otherwise; unknown ids are skipped silently and a tag is never left with 0 files (none is created when no id exists) |
| `untagFiles(ids, names)` | rpc | | `void` | deletes tags that end with 0 files |
| `renameTag(oldName, newName)` | rpc | | `void` | merges if the target exists |
| `deleteTag(name)` | rpc | | `void` | |
| `setFavorite(ids, on)` | rpc | | `void` | unknown ids are skipped silently |
| `dismissLabel(id, label)` | rpc | | `void` | hides a tag suggestion (label id or rule tag name) |
| `listSaved()` | rpc | | `{id, name, query, pinned}[]` | |
| `saveSearch(name, query)` | rpc | | `{id}` | `E_CONFLICT` if the name exists |
| `renameSaved(id, name)` / `deleteSaved(id)` | rpc | | `void` | |
| `suggestNames(ids)` | rpc | | `{id, current, suggested:string|null, reason:string}[]` | §11.5 |
| `planOrganize(req)` | rpc | §11.6 | `Plan` | `organize` |
| `applyPlan(planId, planHash)` | rpc | | `{batchId}` | progress via `batch` events; WebEngine first calls `requestPermission({mode:'readwrite'})` on the root handle in the page, inside the click |
| `listBatches(opts?)` | rpc | `{limit=50}` | `Batch[]` | 90 days |
| `recoverBatch(batchId, action)` | rpc | `'undo'|'finish'|'leave'` | `Plan|null` | |
| `emptySiftTrash(rootId)` | rpc | | `{removed:number, bytes:number}` | `siftTrash`; the only permanent delete, of Sift's own trash folder |
| `listModels()` | rpc | | `ModelState[]` | |
| `downloadModels(ids)` | rpc | ids or `['bundle']` | `void` | progress via `models` events |
| `cancelDownload(id)` / `removeModel(id)` | rpc | | `void` | |
| `getSettings()` | rpc | | `object` (§6.10.2 keys) | |
| `setSettings(patch)` | rpc | | `object` | validates keys and types; `E_BAD_REQUEST` otherwise; side effects in §6.10.2 |
| `privacyReport()` | rpc | | `PrivacyReport` | |
| `exportUserData(opts?)` | rpc | `{save?:boolean}` | userdata JSON (§5.6), or Mac with `save:true`: `{path}` | |
| `importUserData(doc)` | rpc | | `{matched:number, pending:number}` | |
| `exportIndex()` | rpc | | Mac `{path}` (written to ~/Downloads); browser `{blobUrl, name}` | `exportIndex` |
| `wipeAll(confirm)` | rpc | the string `'DELETE'` | `void` | Mac quits after wiping: the orderly shutdown runs without the 5 s `os._exit` watchdog (or with one long enough to cover deletion), and deletion completes before the quit is requested (§9.10); browser reloads (Sift-named storage only, §5.5) |
| `dismissNotice(id)` | rpc | | `void` | |
| `on(type, handler)` | page | | `() => void` unsubscribe | see §6.3 |
| `close()` | page | | `void` | |

### 6.3 Events

Delivered by SSE on the Mac (§9.4) and by leader-worker messages in the browser (§10.3). `contract.js`
exports `EVENTS`.

| Type | Data | Rate |
|---|---|---|
| `queue` | `QueueStatus` | ≤ 2/s, plus one on every pause/resume |
| `library` | `{added:number, changed:number, removed:number, ids?:FileId[]}` (ids only if ≤ 200) | debounced 1 s |
| `roots` | `Root[]` | on change |
| `models` | `ModelState` | on state change; progress ≤ 4/s |
| `batch` | `{batchId, state, done, total, failed}` | ≤ 4/s |
| `notice` | `Notice` | on raise |
| `settings` | full settings object | on change |
| `storage` | `{persisted, usage, quota}` | browser, on change / every 60 s |
| `update` | `{version}` | browser: new SW verified |
| `capabilities` | `{capabilities}` | browser (v2): the engine's flags changed after `engineInfo()`, e.g. a search provider turned on; `engine.capabilities` is already updated |
| `bye` | `{reason:'quit'|'wipe'|'restart'|'lost'}` | Mac: before shutdown; `'lost'` is emitted locally by `http-engine.js` after 3 failed SSE reconnects plus 3 failed `status()` calls (§9.4) |

### 6.4 Error codes (`ERR` in contract.js, `sift.errors` in Python)

| Code | HTTP (Mac) | Meaning |
|---|---|---|
| `E_BAD_REQUEST` | 400 | invalid args; also undo of a batch that is already undone ("This was already undone", no `details.reason`, §11.8) |
| `E_AUTH` | 403 | Guard rejected (host/origin/cookie/token) |
| `E_NOT_FOUND` | 404 | unknown id / method |
| `E_CONFLICT` | 409 | name exists, batch running, root overlap (`details.reason`: `'name_exists'|'batch_running'|'inside_root'|'same_root'`) |
| `E_PLAN_STALE` | 409 | plan expired or `planHash` mismatch |
| `E_FILE_CHANGED` | 409 | preflight found the file changed since planning |
| `E_PLAN_TOO_BIG` | 413 | > 5,000 ops |
| `E_TOO_LARGE` | 413 | Mac RPC body over the limit (1 MB; 10 MB for `importUserData`), §9.2; also a stage failure code (below) |
| `E_UNSUPPORTED` | 501 | capability is false on this engine |
| `E_NOT_IMPLEMENTED` | 501 | stub (wave 0 only) |
| `E_TCC_DENIED` | 403 | macOS blocked folder access |
| `E_PERMISSION` | 403 | browser handle permission not granted; `details.reason: 'refused'` from `pickFolders` when Chromium blocks a system folder (§3.9) |
| `E_OFFLINE` | 409 | root/volume not connected |
| `E_NO_SPACE` / `E_QUOTA` | 507 | disk / browser quota full |
| `E_DOWNLOAD` | 502 | model download failed (`details.received`) |
| `E_HASH_MISMATCH` | 502 | downloaded file did not match pinned SHA-256 |
| `E_TIMEOUT` | 504 | stage or call exceeded its budget |
| `E_CANCELLED` | 499 | cancelled by user |
| `E_SUPERSEDED` | 499 | a newer search on the same channel started |
| `E_READONLY_INDEX` | 409 | index from a newer version (§5.4): opened read-only, every write answers this and no indexing service starts |
| `E_INTERNAL` | 500 | bug; message is generic, details logged |

Stage failure codes stored in `files.error` / `tasks.error` and shown in Activity: `E_ENCRYPTED`
("password-protected"), `E_CORRUPT` ("damaged"), `E_UNSUPPORTED_FORMAT` ("not supported"), `E_CODEC` ("codec
not supported in this browser"), `E_TOO_LARGE` ("too large"), `E_TIMEOUT` ("took too long"), `E_DATALESS`
("in iCloud, not downloaded"; never counted as "Couldn't read"), `E_IO` ("couldn't open"). The UI labels come
from `format.errorLabel(code)`. A model that is missing at run time (removed or not yet verified after the task
was queued) fails the task with `E_IO` and `details.reason: 'model_missing'`, which is retryable.

### 6.5 Capabilities

> **v2.** `CAPABILITY_FLAGS` ends with `semanticSearch`, `imageSearch`, in this order in both engines. Browser: both, from its
> providers. Mac: `semanticSearch` once the meaning model is there; `imageSearch` is false.

`contract.js` exports `CAPABILITY_FLAGS` (this list, in this order), `NO_CAPABILITIES` (all false) and
`applyCapabilities(root, caps)`. A flag is true when the feature exists on this engine and platform, even if it
still needs a model download (model state is separate).

| Flag | Mac | Chromium | Safari/Firefox |
|---|---|---|---|
| `fileInput` | false | true | true |
| `directoryPicker` | false | true | false |
| `nativeFolderDialog` | true | false | false |
| `persistentFolderAccess` | true | true | false |
| `watchFolders` | true | true (focus rescan + observer) | false |
| `snapshotRoots` | false | false (true only if FS Access is missing) | true |
| `organize` / `renameFiles` / `moveFiles` | true | true | false |
| `systemTrash` | true | false | false |
| `siftTrash` | false | true | false |
| `revealInFileManager` / `openWithDefaultApp` / `quickLook` | true | false | false |
| `openWith` / `openWithList` | true (Windows program: `openWith` only) | false | false |
| `ocrImages` | true | true | true |
| `imageLabels` | true | true | true |
| `videoText` | true if ffmpeg present | true (WebCodecs) | true if `VideoDecoder` exists |
| `transcribeAudio` | true if ffmpeg present | true | true |
| `pdfPageRender` / `frameExtraction` | true (frames need ffmpeg) | true | true |
| `threads` | true | `crossOriginIsolated` | `crossOriginIsolated` |
| `webgpu` | false | false (v1 never uses it) | false |
| `offline` | true | SW active | SW active |
| `serviceWorker` | false | true | true |
| `jobsSurviveReload` | true | true | true |
| `privacyNetLog` | true | false | false |
| `exportIndex` | true | true | true |
| `autoBackupFile` | false (daily snapshots instead) | true (`showSaveFilePicker`) | false |

The UI test fake (`FakeEngine`) uses the same values as the engines; in particular `autoBackupFile` is false for
the Mac kind and true for the browser kind (Chromium).

### 6.6 Python module contracts (Mac)

Only public functions are listed; everything else is private to its owner. All Python is 3.10, type-annotated,
`from __future__ import annotations`.

**P00 foundation**
- `sift.paths`: `harden_process()`, `data_dir()`, `cache_dir()`, `log_dir()`, `models_dir()`, `tmp_dir()`,
  `thumb_path(file_id:int, variant:str) -> Path` (variants, same names as the browser's `thumbs.variant`: `'s96'`,
  `'s256'`, `'s1024'`, `'f<ms>'` video frame, `'p<n>w<width>'` PDF page; file
  `cache_dir()/thumbs/<id % 256 as 2 hex>/<id>-<variant>.webp`), `index_db() -> Path`, `journal_db() -> Path`,
  `static_dir() -> Path` (repo `site/app`), `shared_dir() -> Path` (repo `site/app/shared`),
  `ensure_private_dir(p)`, `ensure_private_file(p)`.
- `sift.constants`: `C: dict` (parsed `constants.json`), `get(dotted:str, default=None)`.
- `sift.fsutil`: `open_regular(path:str) -> int` (fd; `O_RDONLY|O_NOFOLLOW|O_CLOEXEC`, then `fstat` must be a
  regular file and `st_flags & SF_DATALESS == 0`, else `SiftError('E_DATALESS'|'E_IO')`), `is_dataless(st) ->
  bool`, `read_head(path, n) -> bytes`. **Every** read of a user file in Python (quick_hash, hash, extractors,
  render, `/media`, organize preflight) goes through `open_regular` (or checks `is_dataless(os.lstat(p))`
  immediately before handing the path to a library or subprocess).
- `sift.ffmpeg`: the only module allowed to start ffmpeg/ffprobe (CI-enforced, §12). `find() -> (ffmpeg, ffprobe)
  | None` (`$SIFT_FFMPEG`, `PATH`, `/opt/homebrew/bin`, `/usr/local/bin`); `probe(path) -> dict` (ffprobe JSON);
  `run(args:list[str], *, input_path:str, timeout:float, stdout=PIPE) -> CompletedProcess`. Both always pass
  `-nostdin -protocol_whitelist file,pipe` before the input (and never `-enable_drefs`), use argument lists (no
  shell), and write stderr to a file in `tmp_dir()` that is deleted after the call. `-safe 1` is a concat-demuxer
  option: ffprobe always gets it, ffmpeg gets it only together with `-f concat` (ffmpeg 7/8 reject it for other
  inputs).
- `sift.errors`: `class SiftError(Exception): code, message, details`; constants `E_*`; `http_status(code) -> int`.
- `sift.events`: `class EventBus: publish(type:str, data) -> None; subscribe(maxsize=256) -> Subscription`
  (`Subscription.get(timeout) -> (type, data)|None`, `.close()`); slow subscribers drop oldest `queue` events
  first. Module singleton `bus`.
- `sift.settings`: `DEFAULTS` (§6.10.2), `class Settings: get(key), all() -> dict, update(patch) -> dict`
  (validates, persists to `settings` table / `settings.json` boot keys, publishes `settings`).
- `sift.log`: `setup(level)`; `redact(path) -> str` (basename only unless DEBUG).
- `sift.db.connection`: `open_writer(path) -> sqlite3.Connection`, `class ReaderPool(path, size): read() ->
  contextmanager[Connection]`, `open_journal(path) -> Connection` (FULL sync), `apply_pragmas(conn, profile)`.
- `sift.db.migrate`: `migrate(conn, sql_path:Path, migrations_dir:Path) -> int` (returns user_version).
- `sift.db.writer`: `class Writer(conn)`: `start()`, `stop(timeout)`, `submit(fn:Callable[[Connection], T], *,
  urgent=False) -> Future[T]` (runs `fn` inside the next transaction; `urgent` goes to the head of the queue and
  forces a commit within 50 ms), `flush() -> None`. Batches: ≤ `mac.writer.batchFiles` (200) items or
  `mac.writer.batchMs` (250 ms). Exceptions in one `fn` roll back only that item (SAVEPOINT per item).
- `sift.db.repo` (all take a connection; called inside writer jobs or readers):
  `upsert_file(conn, rec:dict) -> int`, `set_doc(conn, file_id, **cols)` (INSERT … ON CONFLICT DO UPDATE only;
  raises if `cols` contains `title`, `labels` or `tags`, which are derived), `set_segments(conn, file_id, col,
  segs:list[dict])` (delete+insert for that col), `set_labels(conn, file_id, labels, source)` (replaces that
  source's rows, keeps `dismissed`), `set_flags(conn, file_id)`, `enqueue(conn, file_id, stages:dict[str,int],
  args:dict[str,dict]|None=None)` (stage → priority; `ON CONFLICT` resets to queued if version changed or file
  changed), `size_collisions(conn, file_id) -> list[int]` (ids of other `status='ok'` rows with the same size > 0
  and no `content_hash`), `mark_missing(conn, ids, at)`, `delete_files(conn, ids)`,
  `move_file_row(conn, file_id, root_id, rel_path, path, status='ok')`, tag/favorite/saved helpers
  (`tag_files`, `untag_files`, `list_tags`, `rename_tag`, `delete_tag`, `set_favorite`, `dismiss_label`,
  `saved_*`), `get_setting/set_setting`, `add_activity(conn, kind, file_id, data)`, `file_row(conn, id) -> FileRow`.
  **`set_flags(conn, file_id)` is the only writer of derived values.** It reads the `files` row, `doc_text`,
  `segments` and `file_labels`, then writes in one statement each: `files.best_date` (= `COALESCE(taken_at,
  MIN(COALESCE(ctime, mtime), mtime))`), `has_text/has_ocr/has_speech`, `cats` (`core.categories.compute_cats`), `junk_name`
  (`core.smarttitle.is_junk(name)`), `smart_title` (`core.smarttitle.smart_title`), and `doc_text.title` =
  `trim(coalesce(embedded_title,'') || ' ' || coalesce(smart_title,''))`, `doc_text.labels` = the `words` of
  every `file_labels` row with `confidence >= labels.minIndexConfidence` (via `labels.json`), then the category
  words of `cats` (`screenshot photo scan receipt recording music screen-recording`). It never reads its own
  previous output. Stages never write `doc_text.title`/`labels`/`tags`. The computation is the pure function
  `core.derive.derive` (§6.8); `set_flags` only reads its inputs and writes its outputs.
- `sift.core.*`: §6.8 (pure, no I/O except `lang`/`filetypes` loading JSON once).
- `sift.server.http`: `create_app(state:AppState) -> Starlette` (static files from `static_dir()`, `/engine.json`,
  `/api/*` via dispatch, `/api/events` SSE, mounts `sift.server.media.routes` if importable); wrapped in `Guard`.
- `sift.server.security`: `Secrets`, `Guard(app, port, secrets, on_reject)`, `APP_CSP`, `MEDIA_CSP`,
  `BASE_HEADERS` (lifted from shell spike with the changes in §9.6).
- `sift.server.dispatch`: `discover() -> dict[str, Handler]` imports every module in `sift.rpc`, merges each
  module's `METHODS: dict[str, Callable[..., Any]]`; duplicate names raise at startup. `call(state, method, args)`.
- `sift.server.sse`: `events_endpoint(request)` (§9.4).
- `sift.shell.window`: `run_window(url:str, state) -> None` (pywebview 6.2.1; blocks main thread), `open_browser(url)`.
  `sift.shell.native`: `pick_folders() -> list[str]`, `pick_destination() -> str|None`, `reveal(path)`,
  `open_default(path) -> bool`, `quick_look(paths)`, `open_privacy_settings(kind)`, `to_trash(path) -> str`
  (returns Trash location; NSFileManager `trashItemAtURL`), `trash_supported(path) -> bool` (the volume of `path`
  has a Trash), `volume_info(path) -> dict`.
  `sift.shell.single_instance`: `acquire() -> bool`, `notify_existing() -> None`. `sift.shell.signals`: `install(on_quit)`.
- `sift.app`: `class AppState` (fields: `settings, writer, readers, journal, bus, services: dict, caps, version,
  port, secrets`; method `shutdown(reason='quit', exit_watchdog=True)`: the orderly shutdown of §9.10 step 7,
  idempotent, bounded by a 5 s `os._exit` watchdog unless `exit_watchdog=False`, which `wipeAll` uses, §9.10),
  `main(argv) -> int`. Startup order in §9.10. Packages with `register(state)` in their
  `__init__.py` are registered in this fixed order: `sift.pipeline`, `sift.formats`, `sift.media`,
  `sift.search`, `sift.organize` (P00 creates each `__init__.py` with an empty `register`; ownership transfers).
- `sift.stages.base` / `sift.extractors.base`: §6.7.
- `sift.capabilities`: `compute(state) -> dict` (static Mac table; `videoText`, `transcribeAudio` and
  `frameExtraction` = `sift.ffmpeg.find() is not None`).

**Services** (registered into `state.services[name]` by the owner's `register(state)`; handlers in other
packages call them only through this dict):

| Name | Owner | Methods |
|---|---|---|
| `roots` | P02 | `list() -> list[Root]`, `add(src) -> Root`, `remove(id)`, `reconnect(id)`, `rescan(id|None, accept_missing=False)`, `set_settings(id, s) -> Root`, `list_folders(root_id, rel) -> list`, `pick() -> list[RootSource]` (native dialog), `dropped() -> list[RootSource]`, `scanning() -> list[{rootId, found}]`, `on_dirty(root_id, dirs:set[str])` (watcher → incremental pass), `run_pending(max_jobs=100) -> int` (runs queued scan jobs synchronously; tests and the scan thread) |
| `scheduler` | P02 | `status() -> QueueStatus`, `prioritize(ids, include=None)`, `retry(ids|None) -> int`, `pause(until)`, `resume()`, `enqueue(ids, stages:dict[str,int])` (stage → priority), `pending_counts() -> dict`, `model_ready(model_id)`, `render(file_id:int, variant:str, timeout_s:float) -> Path|None` (cache hit → path; else sends the job to the render worker at the head of its queue and waits), `sandbox_status() -> {lane: 'on'|'off'}` (`MacGuard.sandbox`), `wake()` (wake the lanes after new work), `idle() -> bool` (no queued or running work of `status='ok'` files), `ffmpeg_changed() -> int` (re-find ffmpeg; `needs_ffmpeg` tasks → queued) |
| `models` | P04 | `list() -> list[ModelState]`, `download(ids)`, `cancel(id)`, `remove(id)`, `is_ready(id) -> bool`, `path(id) -> Path` (calls `scheduler.model_ready(id)` when a model becomes ready) |
| `organizer` | P06 | `plan(req) -> Plan`, `apply(plan_id, plan_hash) -> str`, `batches(limit)`, `recover(batch_id, action)`, `pending_recovery() -> list`, `prune(older_than:float)` |
| `userdata` | P05 | `export() -> dict`, `import_(doc) -> dict`, `snapshot()` (writes the journal `userdata` row and the daily file), `retry_pending()` (called by P02 after each scan), `add_pending(entries, origin) -> int` (parks entries in `import.pending`, origin `'import'|'organize'`, §5.6), `schedule()` (debounced snapshot 5 s after the last change), `flush()` (runs a scheduled snapshot now; at quit), `restore_if_needed()` (§5.4: re-imports the journal `userdata` row after an index rebuild; called from `sift.search.register` at startup) |

### 6.7 Plug-in interfaces (stages and extractors)

> **v2.** `StageResult.embeddings?: {col, charStart, charEnd, model, vec}[]` (`vec` = float16 little-endian, length 1); the writer
> replaces the rows of that file and model. A browser stage may declare `models: [{id, role}]`; a stage whose primary model is not
> in the catalogue counts as `unavailable:<stage>`. Search **providers** (`engine/web/providers/`: `semantic`, `visual`) give
> `candidates(q, …)` for submitted searches only; one that fails or is late adds nothing.

**Stages (Mac)**: `mac/sift/stages/base.py` (P00):
```python
@dataclass
class FileRow:              # every column of `files` plus:
    id: int; root_id: int; path: str; rel_path: str; name: str; ext: str; kind: str; mime: str | None
    lang: str | None; size: int; mtime: float; ...       # all files columns, same names
    abspath: str                                          # == path on Mac
    root_kind: str                                        # roots.kind

@dataclass
class StageResult:
    doc: dict[str, str] | None = None        # doc_text columns to set: name, path, symbols, meta, content, ocr,
                                             # transcript (NEVER title, labels, tags: derived by set_flags)
    files: dict[str, object] | None = None   # files columns to set (whitelist: kind, mime, lang, ctime, taken_at,
                                             # duration, width, height, pages, gps, embedded_title, camera,
                                             # audio_tags, audio_track, subtitles, content_hash, quick_hash)
    segments: dict[str, list[dict]] | None = None  # col -> [{char_start,char_end,t_start?,t_end?,page?,line?,box?,symbol?}]
    labels: list[dict] | None = None         # [{label, confidence, source}] (canonical ids); [] = "this stage found
                                             # no labels": clears the labels of the sources the stage owns (Mac
                                             # 'vision', browser 'mobileclip'); None/absent leaves labels alone
    enqueue: dict[str, int] | None = None    # OVERRIDES only: stage -> priority, applied after the generic rule below
    enqueue_args: dict[str, dict] | None = None    # stage -> tasks.args, e.g. {'ocr': {'pages': [3, 4, 9]}}
    skip: str | None = None                  # reason code: task state = skipped ('private': private-key block, below)
    error: dict | None = None                # {code, message, retry: bool}; the writer sets files.error = code on final failure
    producer: str | None = None

class Stage:
    name: str            # unique; equals the module name
    lane: str            # 'io' | 'vision' | 'speech' | 'video'
    version: int         # bump => done rows re-queued at P7 (constants.json stageVersions mirrors it)
    priority: int        # default priority (§7.4)
    requires: tuple[str, ...] = ()   # stages that must be done/skipped first
    needs_model: str | None = None   # models-mac.json id; task is 'blocked' until ready
    needs_ffmpeg: bool = False       # task is 'blocked' ('needs_ffmpeg') while sift.ffmpeg.find() is None
    isolated: bool = True            # run() executes in the lane's worker process
    def applies(self, f: FileRow) -> bool: ...
    def priority_for(self, f: FileRow) -> int: return self.priority
    def cost(self, f: FileRow) -> float: return 1.0
    def timeout(self, f: FileRow) -> float: return 30.0      # speech/video: §7.5 duration-scaled formula
    def run(self, f: FileRow, ctx: "StageContext", args: dict | None) -> StageResult: ...   # plain data in/out
```
`StageContext` (provided by P02): `settings: dict` (snapshot), `model_path(id) -> str|None`, `tmp_dir: str`,
`deadline: float`, `cancelled() -> bool`, `log`, and optionally `limits` (the `constants.json` limits).
`Stage.applies(f)` sees only the file row, never settings: a stage whose work depends on a setting decides in
`run()` (e.g. the browser video stage returns `skip='disabled'` when `reading.videoTextAuto` is off).
`prioritize` writes task args Mac `{forced:true}`, browser `{force:true}`; stages accept both spellings. Discovery: `sift.stages.discover() -> dict[str, Stage]` imports
every module in `mac/sift/stages/` except `base` and `__init__`, and collects its module-level `STAGE` instance.

**Private-key drop (both engines, §7.7)**: a stage that finds a `-----BEGIN … PRIVATE KEY-----` block returns
`skip='private'` with its text columns emptied (or returns the raw text, which the writer also detects). The
writer then sets `files.sensitivity = 1`, clears the file's `doc_text` text columns and its `segments`, records
activity `'kept_private'`, and (Mac) marks the task row state 2 with error `'private_key'`, so later passes keep
the file names-only until its content changes.

**Who enqueues what (both engines, the writer side: P02 `pipeline/apply.py`, P07 `writer.js`)** — in the same
transaction that applies a `StageResult`:
1. apply `files` (whitelist), `doc`, `segments`, `labels` via `repo.*`, then `repo.set_flags(file_id)`;
2. for **every discovered stage** `S` with no task row for this file (or a row reset by a content change) whose
   `requires` are all done/skipped and `S.applies(file_row_after_step_1)` is true: enqueue at
   `S.priority_for(f)`; `blocked` instead of queued when `S.needs_model` is not ready (`'needs_model:<id>'`), when
   `S.needs_ffmpeg` and ffmpeg is missing (`'needs_ffmpeg'`), or when the file is in a snapshot root whose live
   `File` objects are gone (`'needs_redrop'`, browser);
3. apply `StageResult.enqueue` overrides (priority changes, or stages whose `applies()` cannot see the reason, e.g.
   text found scanned pages → `{'ocr': 2}` with `enqueue_args {'ocr': {'pages': [...]}}` stored in `tasks.args`).
`hash` is enqueued by the writer, not by `applies()`: after any upsert that sets `size`, for the file and every id
in `repo.size_collisions(conn, file_id)` that has no done `hash` task. The scan inserts rows and enqueues `meta`
only; everything after that follows rule 2.

**Stages (browser)**: each module listed in `engine/web/stages/index.js` exports `stage`:
```js
export const stage = {
  name: 'text', lane: 'extract' /* 'io'|'extract'|'ocr'|'ml'|'video'|'speech' */, version: 1, priority: 1,
  requires: ['meta'], needsModel: null /* models-web.json id */,
  applies(file) { return true },        // file: row object, snake_case columns as in SQL
  priorityFor(file) { return this.priority },
  cost(file) { return 1 },
  timeoutMs(file) { return 30000 },     // speech/video: §7.5 formula
  async run(file, ctx, args) { return /* StageResult, same keys as Python (camelCase → snake_case is NOT done:
                                          keys are the Python names) */ }
};
```
`ctx` (built by P07 for each task): `{getFile(): Promise<File>, extract: ExtractClient, ml: MlClient, host:
HostRpc, settings, signal: AbortSignal, modelUrl(id): string|null, limits?}` (`limits` = `constants.json`
limits). A browser `StageResult` may carry `offsets: 'cp'`: its segment offsets are already code points, so the
writer does not convert them from UTF-16 (§6.9). The speech stage is satisfied by any installed whisper model
(`whisper-tiny.en` or `whisper-base`).

**Browser module contracts between P07, P08, P09 and P10** (P00 creates each file as a stub with exactly these
exports; ownership as in §4):
```js
// engine/web/extract/client.js (P08) — runs in the leader; owns 1–2 extract workers with a watchdog
export function createExtractClient({spawnWorker, count, limits, timeouts?, workerUrl?, maxJobsPerWorker?,
                                     idleKillMs?}) → {           // every method takes a last opts {signal?, timeoutMs?}
  extract(file:File, info:{name, ext, kind, size, mime}, opts?) → Promise<ExtractedJS>,   // never rejects except E_CANCELLED/E_TIMEOUT
  meta(file, info, opts?) → Promise<{kind, mime, lang, ext, fields, metaText, cues, error}>,   // the meta stage
  renderThumb(file, info, size:96|256|1024, opts?) → Promise<{mime, bytes:Uint8Array}|null>,
  renderPage(file, info, page:number, width:number, opts?) → Promise<{mime, bytes}|null>,
  decodeImage(file, info, maxSide:number, opts?) → Promise<ImageBitmap|null>,   // EXIF-rotated, null if > limits.webImageMaxPixels
  imageSize(file, info, opts?) → Promise<{width, height}|null>,                  // header only, no decode
  stats() → {workers, busy, queued, ...counters},
  close() }
// limits: the leader's constants limits, sent to every worker; maxJobsPerWorker recycles a worker (default 500);
// idleKillMs stops idle workers (render.idleKillSec); timeouts overrides the per-method watchdogs.
// ExtractedJS = {text, embeddedTitle, metaText, symbols, symbolDefs:[{name, line, charStart, charEnd}],
//   pages:[{page, charStart, charEnd}], cues:[{start, end, text}], needsOcr, ocrPages:number[], fields:{...files
//   whitelist columns, snake_case}, truncated, method, error}

// engine/web/ml/client.js (P09) — runs in the leader; owns ocr, ml, speech and video workers
export function createMlClient({spawnWorker, host, modelUrl, settings}) → {
  ocr(image:ImageBitmap, opts:{lang:'eng'}) → Promise<{text, lines:[{text, box:[x,y,w,h], conf}]}>,
  labels(image:ImageBitmap) → Promise<{label, confidence}[]>,           // E_UNSUPPORTED if the model is absent
  transcribe(file:File, info:{duration, mime}, opts:{signal}) → Promise<{text, segments:[{start, end, text}], language}>,
  videoText(file, info, opts:{signal, maxSamples, maxOcr}) → Promise<{frames:[{t, lines:[{text, box}]}]}>,
  frameAt(file, info, t:number, width:number) → Promise<{mime, bytes}|null>,
  listModels() → ModelState[], downloadModels(ids, {signal}) → Promise<void>, cancelDownload(id), removeModel(id),
  isReady(id) → boolean,
  on(type:'modelReady'|'models', fn) → unsubscribe,      // 'modelReady' (id) after verify; 'models' (ModelState)
  close() }

// engine/web/handlers/{core,organize,models}.js — merged by leader.js into one table (duplicates throw)
export const handlers = { methodName: async (ctx, ...args) => result };
// leader ctx (P07): {db, journal, thumbs, writer, scheduler, fs, settings, shared, emit(type, data), extract, ml,
//   host, now()}; db/journal/thumbs expose all(sql, params) → rows, run(sql, params), tx(fn).
//   fs (P07): getRootHandle(rootId), getFile(fileRow) → File, listDir(rootId, rel), isSnapshotLive(rootId).
//   scheduler (P07): modelReady(id), prioritize(ids, include), enqueue(ids, stages) (stages = {stage: priority}).
//   Also relied on by organize.js (P10): ctx.repo, ctx.notices, ctx.readonly, db.get(sql, params) → row|null,
//   fs.rootRow(rootId), fs.idle(), fs.rescan(rootId), scheduler.cancelFiles(ids).
// core.js (P07): every RPC method of §6.2 except those below. organize.js (P10): suggestNames, planOrganize,
// applyPlan, listBatches, recoverBatch, emptySiftTrash. models.js (P09): listModels, downloadModels,
// cancelDownload, removeModel (thin wrappers over ctx.ml).
```
The leader subscribes `ml.on('modelReady', id => scheduler.modelReady(id))` and `ml.on('models', s => emit('models',
s))`; `status().models` = `ml.listModels()`. Renders for `thumbnailUrl`/`pageUrl` go through
`engine/web/render.js` (P07: thumbs.db cache → `extract.renderThumb`/`renderPage`; frames → `ml.frameAt`).

**Extractors (Mac)**: `mac/sift/extractors/base.py` (P00):
```python
@dataclass
class DetectInfo: kind: str; mime: str | None; ext: str; lang: str | None; encoding: str | None; size: int

@dataclass
class Limits: max_chars: int; plain_read_bytes: int; pdf_pages: int; archive_members: int; mbox_messages: int;
              zip_member_bytes: int; timeout_s: float

@dataclass
class Extracted:
    text: str = ''; embedded_title: str = ''; meta_text: str = ''; symbols: str = ''
    symbol_defs: list[tuple[str, int, int, int]] | None = None   # (name, line, char_start, char_end) into text
    pages: list[tuple[int, int, int]] | None = None   # (page, char_start, char_end) into text
    cues: list[tuple[float, float, str]] | None = None  # subtitles -> transcript column with t segments
    needs_ocr: bool = False; ocr_pages: list[int] | None = None   # scanned pages to OCR
    fields: dict = field(default_factory=dict)  # files whitelist columns: pages,width,height,duration,taken_at,gps,ctime,camera,audio_tags,subtitles
    truncated: bool = False; method: str = ''; error: str | None = None    # error = E_* code

class Extractor:
    name: str; exts: frozenset[str]; kinds: frozenset[str] = frozenset(); mimes: frozenset[str] = frozenset()
    priority: int = 0                    # highest applicable wins
    def accepts(self, info: DetectInfo) -> bool: ...   # default: ext in exts or kind in kinds or mime in mimes
    def extract(self, path: str, info: DetectInfo, limits: Limits) -> Extracted: ...
```
Registry (`sift/extractors/__init__.py`, P00): `discover()` imports each module in the package and collects its
`EXTRACTORS: list[Extractor]`; `pick(info) -> Extractor|None`; `extract(path, info, limits) -> Extracted`
(never raises: exceptions become `Extracted(error='E_CORRUPT', method=name)`). Runs inside the io lane worker
process (spawn context, `nice 10`), as in `docs/spikes/formats/sift_worker.py`.

**Extracted → StageResult (the text stage, both engines)**: `text` → `doc.content`; `symbols` → `doc.symbols`;
`meta_text` → `doc.meta`; `embedded_title` → `files.embedded_title`; `symbol_defs` → `segments['symbol']` rows
`{char_start, char_end, line, symbol:name}`; `pages` → `segments['content']` rows with `page`; `cues` →
`doc.transcript` (cue texts joined by `\n`) + `segments['transcript']` with `t_start/t_end` and
`files.subtitles = 1`; `ocr_pages` → `enqueue {'ocr': 2}` + `enqueue_args {'ocr': {'pages': ocr_pages}}`;
`fields` → `files` (whitelist).

**Extractors (browser)**: P08 owns both the registry and the extractors; `extract()` returns `ExtractedJS` (above,
the web-formats shape plus `symbolDefs` and `embeddedTitle`), converted to a `StageResult` by `stages/text.js` with
the same mapping.

### 6.8 Shared logic: Python (source of truth) and JS ports

P00 writes the Python modules (lifting and extending `docs/spikes/search/query_parser.py` and `search.py`);
P01 ports them to JS. Equality is checked only through `tests/vectors/*.json` (§6.10.6). Names: Python
snake_case, JS camelCase; JSON shapes identical.

| Python (`mac/sift/core/`) | JS (`engine/core/`) | Function(s) |
|---|---|---|
| `query_parser.py` | `query.js` | `parse(q, now, home=None, natural_dates=True, prefix_last=False) -> ParsedQuery`; `compile_query(pq) -> CompiledQuery`; `build(q, **kw)`. `CompiledQuery.to_json()` = `{match, where, params, namesMatch, warnings, chips, terms, sortHint, scope}` |
| `dates.py` | `dates.js` | `parse_period(s, now) -> [start, end) | None` (local time; tests set `TZ=Europe/Lisbon`) ; `bucket(ts, now) -> 'today'|'week'|'month'|'year'|'older'` |
| `plan.py` | `plan.js` | `plan_count(cq) -> (sql, params)`; `plan_page(cq, total, opts) -> (sql, params, tier)`; `plan_names(cq, opts) -> (sql, params)`; `plan_seg_cols(ids) -> (sql, params)` (returns rows `{file_id, col}` of `SELECT DISTINCT file_id, col FROM segments WHERE file_id IN (…)`); `plan_decorate(cq, ids, seg_cols:dict[int, set[str]]) -> (sql, params)` (full `highlight()` of content/ocr/transcript only for ids whose `seg_cols` contains that column, or `'symbol'` for content); `plan_segments(ids, cols) -> (sql, params)`; `plan_facets(cq) -> list[(facet, sql, params)]` |
| `rank.py` | `rank.js` | `rescore(rows, cq, now) -> rows` (§8.5) |
| `snippet.py` | `snippet.js` | `escape_marked(s) -> html` (`\x02`→`<mark>`, `\x03`→`</mark>`, everything else HTML-escaped); `trim_snippet(html, max_cp=240)`; `marks_of(marked_text) -> (text, [[start,end],…])` (strips markers, returns code-point ranges; used by `getText`); `make_reason(row, cq) -> Reason|None`; `more_reasons(row) -> int`. `row` = `{id, kind, ext, cats, folder, rel_path, tags:list[str], hl:{<col>: marked text or snippet for every FTS column that has a marker}, full:set[str] (columns whose `hl` is a full highlight), segments:{<col>: [{char_start,char_end,t_start,t_end,page,line,box,symbol}] sorted by char_start}}` |
| `segments.py` | `segments.js` | `locate(marked_full_text, col, segs, kind) -> list[{charStart, t?, page?, line?, box?, symbol?}]`: code-point offset of each `\x02`; `ocr`/`transcript`: bisect `segs` by `char_start` → `t`/`page`/`box`; `content`: bisect only segments with `page` → `page`; **code** (`kind == 'code'`): `line = 1 + count('\n' before the marker)`, never bisected; `symbols` column hit: `symbol` = the marked token, `line` = the `'symbol'` segment whose `symbol` equals it case-insensitively (first in line order) |
| `fuzzy.py` | `fuzzy.js` | `stem_sql(terms) -> list[(sql, params)]` (creates once per connection `temp.sift_stem` fts5 table with the `fts_docs` tokenizer and `temp.sift_stem_v` fts5vocab, inserts the terms one row each, reads back each row's stem); `known_sql(term) -> (sql, params)` (`SELECT 1 FROM fts_docs WHERE fts_docs MATCH ? LIMIT 1` with the quoted term); `candidates_sql(stem) -> (sql, params)`; `pick(stem, rows) -> str|None` (Damerau-Levenshtein on stems ≤ 1 for ≤ 5 letters, ≤ 2 otherwise; ties → higher `docs`); `surface_sql(stem) -> (sql, params)` (`SELECT snippet(fts_docs, -1, char(2), char(3), '', 1) FROM fts_docs WHERE fts_docs MATCH ? LIMIT 1`; the display word is the lower-cased text between the **first** `\x02`/`\x03` pair) |
| `identifiers.py` | `identifiers.js` | `split_identifier(s) -> list[str]`; `symbols_text(names) -> str`; `name_text(filename) -> str`; `path_text(rel_folder) -> str` |
| `categories.py` | `categories.js` | `compute_cats(file, labels, doc) -> int` (§11.3); `suggest_tags(file, labels, tags, dismissed, folder_tags) -> list[str]` (§11.1). Inputs: `file` = `{kind, ext, name, mime, width, height, camera, taken_at, duration, audio_tags, audio_track}`; `labels` = `[{label, confidence}]`; `doc` = `{ocr_len, transcript_words, ocr_text_head (first 4,000 cp of ocr), video_ocr_ratio, has_text_layer}`; `tags` = current tag names; `dismissed` = dismissed label ids/tag names; `folder_tags` = `{count:int, tags:{name: files_with_tag}}` for the other files in the same folder |
| `smarttitle.py` | `smarttitle.js` | `is_junk(name) -> bool`; `smart_title(file, doc, segments, labels, tz) -> str|None` (§11.5). Inputs: `file` = `{name, ext, kind, embedded_title, best_date, duration, camera, cats}`; `doc` = `{content_head (first 4,000 cp), ocr, transcript_head (first 4,000 cp)}`; `segments` = `{ocr: [...with box], symbol: [...]}`; `labels` as above; `tz` = IANA zone for dates |
| `naming.py` | `naming.js` | `name_key(name)`; `sanitize(name) -> str`; `suggest_name(file, smart_title, tz) -> str|None`; `resolve_conflict(name, taken_keys:set) -> str`; `expand_template(tpl, file, tz) -> str` |
| `derive.py` | `derive.js` | `derive(file, doc, segments, labels, shared, tz) -> {best_date, has_text, has_ocr, has_speech, cats, junk_name, smart_title, doc_title, doc_labels}`: the pure part of `repo.set_flags` (§6.6); the browser writer (P07) calls `derive.js` the same way |
| `exclusions.py` | `exclusions.js` | `classify(rel_path, is_dir, root_settings, sensitive_defaults:bool) -> 'skip'|'names_only'|'index'` (§7.7, the always-skipped list, bundles, names-only rules and the root's globs; glob syntax: `*` within a component, `**` across components, matched case-insensitively against NFC `/` paths) |
| `search_flow.py` | `search_flow.js` | The whole search orchestration over a synchronous adapter `db` with `db.all(sql, params) -> list[dict]` and `db.check()` (raises/throws `E_SUPERSEDED` when a newer call on the channel exists): `run_search(db, q, opts, now, shared) -> SearchResult`; `run_facets(db, q, now, shared) -> Facets`; `run_home(db, now, shared, settings) -> Home`; `run_matches(db, id, q, limit, now, shared) -> list[Match]`; `run_get_text(db, id, col, offset, limit, q, now, shared) -> TextSlice`. `shared` = parsed `constants`, `filetypes`, `languages`, `labels` JSON. Implements §8.2–§8.8 exactly; vectors in `search.json` / `facets.json` / `home.json` / `matches.json` / `gettext.json` over `tests/vectors/corpus.json` |

JS core modules are dependency-free ES modules usable in Node 24 (`node --test`) and in workers; they never
touch the DOM, `fetch` or storage. Shared JSON is passed in by the caller (`loadShared()` in P07/P11).
`search_flow` touches a database only through the `db` adapter it is given: Python passes a reader connection
wrapper (P05 `search/service.py`), the browser leader passes its sqlite-wasm wrapper (P07 `search.js`). Its JS
vectors run against sqlite-wasm in Chromium (`tests/web/core/`, P01) because Node has no spike-verified SQLite
with FTS5; all other JS vectors run in Node.

### 6.9 Text offsets across engines

All offsets in the database and in JSON are **Unicode code points**. JS must never use UTF-16 indexes for
stored offsets: `engine/core/cp.js` (P00) exports `cpLength(s)`, `cpSlice(s, start, end)`, `utf16ToCp(s, i)` and
`cpToUtf16(s, cp)` (re-exported by `segments.js`); the browser writer converts before inserting and the UI uses
them for `marks` and segments. Vectors include astral characters (emoji, CJK extension B) to catch mistakes.

### 6.10 Shared data files (`site/app/shared/`, P00 unless noted)

#### 6.10.1 `constants.json`

```json
{
  "schemaVersion": 1,
  "search": {
    "bm25Weights": [10, 6, 5, 2, 2, 3, 1.5, 1, 0.8, 0.6],
    "rankCap": 20000, "minPrefix": 3, "rescoreTopN": 200, "pageSize": 50, "maxRows": 1000,
    "snippetTokens": 24, "symbolSnippetTokens": 12, "snippetMaxChars": 240, "matchesLimit": 5,
    "recency": {"boost": 0.3, "halfLifeDays": 60}, "favorite": 1.3, "openedRecently": {"factor": 1.15, "days": 30},
    "exactName": 1.5, "unavailable": 0.7, "namesMerge": {"limit": 20, "scoreFactor": 0.9},
    "fuzzy": {"minResultsBeforeCorrect": 1, "didYouMeanBelow": 3, "didYouMeanRatio": 10, "maxCandidates": 200, "minLetters": 4},
    "facets": {"top": 5, "folderShare": 0.3},
    "reasonPriority": ["symbols", "content", "ocr", "transcript", "labels", "tags", "title", "meta", "path", "name"]
  },
  "home": {"recentCount": 8, "examplesMax": 4, "examplesDays": 7, "examplesScanFiles": 20, "tagsShown": 5},
  "labels": {"minIndexConfidence": 0.3, "minShowConfidence": 0.6, "minSuggestConfidence": 0.6, "maxPerFile": 8,
             "maxSuggestions": 3, "folderTagShare": 0.5, "folderTagMinFiles": 2},
  "vocab": {"minLen": 3, "minDocs": 2, "noDigits": true, "rebuildAfterChanges": 2000},
  "limits": {
    "maxChars": 2000000, "plainReadBytes": 33554432, "pdfPagesMac": 3000, "pdfPagesWeb": 1000,
    "archiveMembers": 20000, "mboxMessages": 2000, "zipMemberBytes": 67108864,
    "ocrMinPixels": 40000, "ocrMaxPagesPerPdf": 200,
    "speechMaxSecMac": 10800, "speechMaxSecWeb": 7200, "videoTextMaxSecWeb": 1200, "videoMaxSamples": 1800, "videoMaxOcr": 600,
    "hashMaxBytesWeb": 268435456, "organizeMaxOps": 5000, "planTtlSec": 1800,
    "webAudioMaxSec": 1200, "webImageMaxPixels": 100000000
  },
  "timeouts": {"textSec": 30, "ocrSecMac": 30, "ocrSecWeb": 60, "labelsSec": 30, "hashSecPerGB": 10,
               "mediaBaseSec": 120, "mediaPerSecMac": 1.0, "mediaPerSecWeb": 4.0},
  "render": {"waitSec": 10, "idleKillSec": 300},
  "stageVersions": {"hash": 1, "meta": 1, "text": 1, "ocr": 1, "labels": 1, "video": 1, "speech": 1},
  "priorities": {"user": 0, "metaText": 1, "ocrScreens": 2, "hashLabels": 3, "ocrPhotos": 4, "speech": 5, "video": 6, "polish": 7},
  "retry": {"maxAttempts": 3, "backoffBaseSec": 30, "backoffFactor": 4},
  "missing": {"purgeDays": 30, "massShare": 0.2, "massMin": 50},
  "typing": {"debounceMs": 120, "settleMs": 600, "liveRefreshMs": 5000},
  "mac": {"readers": 4, "writer": {"batchFiles": 200, "batchMs": 250}, "reconcileEveryMin": 15,
          "fsevents": {"quietMs": 750, "maxMs": 5000}, "speechIdleKillSec": 300, "minFreeBytes": 5000000000,
          "battery": {"pauseBelowPercent": 20, "pollSec": 60}},
  "web": {"writer": {"idleRows": 1000, "activeRows": 100, "activeMs": 150, "userIdleMs": 5000},
          "rescanMinIntervalSec": 600, "designFiles": 25000, "warnFiles": 50000, "maxFiles": 100000,
          "exportReminderDays": 7, "exportReminderDaysSafari": 3, "speechIdleKillSec": 300,
          "batteryPauseBelow": 0.2, "lockStealRetrySec": 10, "autoBackupDebounceSec": 60},
  "userdata": {"snapshotDebounceSec": 5, "dailyKeep": 14},
  "ui": {"chipsMax": 6, "historyDays": 90, "toastMs": 10000, "gridShare": 0.8}
}
```

#### 6.10.2 Settings keys (`DEFAULTS`; same keys both engines; unknown keys rejected)

> **v2.** New keys: `search.recent` (at most 20, `[]`), `search.rememberRecent` (true), `search.meaning` (true), `saved.seenAt`
> (`{}`), `ui.sidebar` (`auto`, `shown`, `hidden`), `ui.sidebarCollapsed` (`[]`), `ui.sidebarHidden` (`[]`: folders taken out of the sidebar, never exported). `ui.sort` takes the four `SORT_VALUES`.
> `search.recent` and `saved.seenAt` are never exported.

| Key | Default | Engines |
|---|---|---|
| `ui.sort` | `"relevance"` | both |
| `ui.window` | `null` (`{w,h,x,y}`) | Mac |
| `ui.firstRunAt` | `null` (set when the first root is added) | both |
| `ui.closeHintShown` | `false` (the "keeps reading in the background" toast was shown) | Mac |
| `home.examplesDismissed` | `false` | both |
| `reading.ocrLanguages` | first system language + `"en-US"` | Mac (browser fixed `["eng"]`) |
| `reading.pauseOnBattery` | `false` (on battery the Mac throttles; true = heavy lanes pause on battery) | Mac |
| `reading.videoTextAuto` | `true` | both |
| `privacy.sensitiveDefaults` | `true` (§7.7) | both |
| `helpers.cardDismissed` | `false` | both |
| `queue.paused` | `false` | both |
| `queue.pausedUntil` | `null` (with `queue.paused:true`, null = until resumed) | both |
| `history.keepDays` | `90` | both |
| `backup.autoExport` | `false` (Chromium: rewrite a user-chosen backup file, §10.8) | browser |
| `log.level` | `"info"` | Mac |

`import.pending`, `open.apps` (§9.7) and `schema.fts_tokenizer_version` are internal keys of the `settings` table, not settings:
`getSettings`/`setSettings` neither return nor accept them.

`setSettings` side effects (both engines): changing `privacy.sensitiveDefaults` starts a full rescan that
re-applies the names-only rules (§7.7); turning `reading.videoTextAuto` on enqueues the `video` stage for videos
without a completed `video` task; writing `queue.paused` / `queue.pausedUntil` behaves like `pause()` / `resume()`
(same persistence, `queue` event and lane wake-up).

#### 6.10.3 `filetypes.json`

The web-formats file (`docs/spikes/web-formats/site/shared/filetypes.json`: keys `schema, kinds,
compound_exts, ext_kind, ext_mime`) plus one new key:
```json
"groups": {
  "photos":    {"label": "Photos",    "kinds": ["image"]},
  "videos":    {"label": "Videos",    "kinds": ["video"]},
  "audio":     {"label": "Audio",     "kinds": ["audio"]},
  "documents": {"label": "Documents", "kinds": ["document","pdf","text","ebook","email","spreadsheet","presentation"]},
  "code":      {"label": "Code",      "kinds": ["code","data"]},
  "archives":  {"label": "Archives",  "kinds": ["archive"]},
  "other":     {"label": "Other",     "kinds": ["font","design","app","folder","other"]}
},
"typeAliases": {
  "image":"photos","images":"photos","photo":"photos","photos":"photos","picture":"photos","pictures":"photos","pic":"photos","pics":"photos","img":"photos",
  "video":"videos","videos":"videos","movie":"videos","movies":"videos","clip":"videos",
  "audio":"audio","music":"audio","sound":"audio","recording":"audio","recordings":"audio",
  "document":"documents","documents":"documents","doc":"documents","docs":"documents",
  "code":"code","source":"code","script":"code","scripts":"code",
  "archive":"archives","archives":"archives","zip":"archives","other":"other",
  "pdf":"kind:pdf","spreadsheet":"kind:spreadsheet","sheet":"kind:spreadsheet","sheets":"kind:spreadsheet",
  "presentation":"kind:presentation","slides":"kind:presentation","ebook":"kind:ebook","email":"kind:email","mail":"kind:email",
  "text":"kind:text","data":"kind:data","font":"kind:font","design":"kind:design","app":"kind:app"
}
```
`type:X` resolves through `typeAliases`: a group name → `f.kind IN (<group kinds>)`; `kind:K` → `f.kind = K`;
anything else matching `[a-z0-9]{1,10}` → `f.ext = X`.

#### 6.10.4 `languages.json` and `labels.json`

- `languages.json`: generated by `node tools/build_languages.mjs` from `tools/linguist/` (GitHub Linguist
  v9.8.2: `languages.yml` sha256 `bd94f41e98cbba24ccd0aa4349fa785a908e0a00dafdca878b14ba3d14f2b0ef`,
  `heuristics.yml` sha256 `c86dd93b15b7ce8bbe29a820711a21cbe9db2353742a495e751cc3a5c466f062`, `LICENSE` sha256
  `7717070c5a8c85440ff2312930bb30dd19002ab5bc235c9800042767f6f5242f`; copies are in
  `docs/spikes/web-formats/linguist/`) and `tools/lang_overrides.mjs`. Keys: `schema, generated_from,
  regex_contract, head_bytes, modelines, shebang, languages, extensions, filenames, filename_patterns,
  interpreters, aliases, rules, symbols`. Committed (212 KB). `aliases` replaces the parser's `LANG_ALIASES`.
  `lang` ids stored in `files.lang` are the lower-cased Linguist names with spaces → `-` (`objective-c`, `c++` →
  `cpp` via overrides, `shell`).
- `labels.json`: maps engine-specific labels to canonical labels and categories:
```json
{
  "schema": 1,
  "canonical": {
    "receipt":    {"words": "receipt", "cats": 8, "suggestTag": "receipts"},
    "document":   {"words": "document paper", "cats": 0, "suggestTag": null},
    "screenshot": {"words": "screenshot", "cats": 1, "suggestTag": null},
    "whiteboard": {"words": "whiteboard", "cats": 0, "suggestTag": "whiteboard"},
    "dog":        {"words": "dog", "cats": 0, "suggestTag": "dogs"}
  },
  "vision":     {"document": "document", "receipt": "receipt", "dog": "dog", "...": "..."},
  "mobileclip": {"a receipt": "receipt", "a screenshot": "screenshot", "a whiteboard": "whiteboard", "...": "..."}
}
```
P00 generates it with `tools/gen_labels.py` (P00) from `docs/spikes/ocr/results/classify_labels_macos13.txt` (1,303
Vision labels: every label maps to itself unless renamed) and `docs/spikes/web-ocr/site/lib/label-vocab.js`
(168 MobileCLIP prompts, mapped to the same canonical ids). Only canonical ids are stored in `file_labels`.
`suggestTag` is **hand-curated** in `tools/gen_labels.py` (a literal dict, reviewed in the P00 PR) for exactly these
40 canonical labels and null for all others: receipt→receipts, document→documents, invoice→invoices,
whiteboard→whiteboard, handwriting→notes, menu→menus, ticket→tickets, map→maps, diagram→diagrams,
chart→charts, book→books, poster→posters, sign→signs, dog→dogs, cat→cats, bird→birds, horse→horses,
food→food, cake→food, drink→drinks, car→cars, bicycle→bikes, airplane→travel, train→travel, beach→beach,
mountain→mountains, snow→snow, sunset→sunsets, forest→nature, flower→flowers, garden→garden,
building→architecture, church→architecture, bridge→architecture, city→city, concert→concerts,
sport→sports, baby→family, wedding→wedding, birthday→birthday. Labels missing from a source vocabulary are
simply never produced by that engine.

#### 6.10.5 `models-mac.json` (→P04) and `models-web.json` (→P09)

> **v2.** Model fields: `feature`, `auto` (fetched after the first folder is added), `role`, `licenceFile`, `upstream`. A file may
> have `derive` (built by `tools/derive_model.py` from a pinned source: int8 table, graph split, metadata) with its own pinned size
> and SHA-256; `serve: false` marks a file that is only a source. Every model on the site has a licence that allows redistribution,
> kept in `LICENSES/models/` and in the generated `LICENSES/THIRD_PARTY.md`.

Schema: `{"schema":1, "models":[{id, label, purpose, licence, bundle, files:[{name, url, sha256, bytes}], host}]}`.
Every URL pins a commit/revision; downloads verify size and SHA-256 and are discarded on mismatch.

`models-mac.json`:

| id | files (url pinned at revision) | bytes | sha256 | bundle |
|---|---|---|---|---|
| `whisper-base` | `https://huggingface.co/ggerganov/whisper.cpp/resolve/5359861c739e955e79d9a303bcbc70fb988958b1/ggml-base.bin` | 147,951,465 | `60ed5bc3dd14eea856493d334349b405782ddcaf0028d4b5df4088345fba2efe` | yes |

(whisper `tiny` and the potion-base-8M semantic model are not in v1.)

Silero VAD is not a download: it ships in `mac/vendor/silero_vad_v6.onnx` (§4). Mac downloads send
`User-Agent: sift-model-downloader`, no cookies and no auth. Host rule (`models-mac.json` `"allowedHosts"`:
`{"exact":["huggingface.co"], "suffixes":[".hf.co", ".huggingface.co"], "maxRedirects":3, "https":true}`): the
first request goes to `huggingface.co`; each redirect target must be HTTPS and its hostname must end in one of
the suffixes (the speech spike saw `us.aws.cdn.hf.co`; the host varies by region). **Integrity comes from size +
SHA-256**, not from the host list. Every host contacted is written to `net_log`.

`models-web.json` — browser models are served **from the app's own origin** (`/file-organize/app/models/<id>/…`);
the `url` below is where CI fetches them at build time. HF URLs use `resolve/main` in the spikes; P09 MUST
replace `main` with the commit hash shown by `https://huggingface.co/api/models/<repo>` at implementation time and
keep the SHA-256 values below (the build fails if they differ).

Full content of `models-web.json` `models` (P00 writes it verbatim; `base` + (`src` or `name`) = CI fetch source, `name` = served
path under `app/models/<id>/`):

```json
[
 {"id":"whisper-tiny.en","label":"Speech (English)","purpose":"Turns speech in recordings and videos into searchable text","licence":"MIT","bundle":true,
  "host":"this site","base":"https://huggingface.co/onnx-community/whisper-tiny.en/resolve/main/","files":[
  {"name":"onnx/encoder_model_quantized.onnx","bytes":10124993,"sha256":"e93ec822f16a8fd264e7de972ad17d615ea7334b75a52d54c50c2e18dd503a25"},
  {"name":"onnx/decoder_model_merged_quantized.onnx","bytes":30718858,"sha256":"c0592d0749413c960569e1c7fb806b060d5d18f3ebad4a95cbf9a77dc6e9be52"},
  {"name":"tokenizer.json","bytes":2405679,"sha256":"5eb60cec1e77aeeb6869a2bb5a8e01a84c3fe5d072d75369343021fe6f5310d0"},
  {"name":"tokenizer_config.json","bytes":282662,"sha256":"93879c3dccdd4b976f709acd85b44778873f30c275e67026f30ca1e4c975230c"},
  {"name":"config.json","bytes":2197,"sha256":"251ea843b5901a99efa58c0b99b8052c6019aa3e7d2baf46693a1128ff606233"},
  {"name":"generation_config.json","bytes":1646,"sha256":"7b2e8451ed5f118e75fdd991409d72119d21d2fef1eba9723f68fb9c57fe5dc9"},
  {"name":"preprocessor_config.json","bytes":339,"sha256":"a6a76d28c93edb273669eb9e0b0636a2bddbb1272c3261e47b7ca6dfdbac1b8d"}]},
 {"id":"whisper-base","label":"Speech (many languages)","purpose":"Speech in languages other than English","licence":"MIT","bundle":false,
  "host":"this site","base":"https://huggingface.co/onnx-community/whisper-base/resolve/main/","files":[
  {"name":"onnx/encoder_model_quantized.onnx","bytes":23201314,"sha256":"5862993336bf33acd23736071aae2b32261d3b1b2f37780194460d4ef974dd46"},
  {"name":"onnx/decoder_model_merged_quantized.onnx","bytes":53693315,"sha256":"fa3ef9902734ce5ae6f9ef2bdb2ba9a6c4b5785b09f4f420ce036573dc9d090b"},
  {"name":"tokenizer.json","bytes":2480466,"sha256":"27fc476bfe7f17299480be2273fc0608e4d5a99aba2ab5dec5374b4482d1a566"},
  {"name":"tokenizer_config.json","bytes":282682,"sha256":"2e036e4dbacfdeb7242c7d4ec4149f4a16e86026048f94d1637e3a8ee9c6a573"},
  {"name":"config.json","bytes":2243,"sha256":"f4d0608f7d918166da7edb3e188de5ef1bfe70d9802e785d271fd88111e9cf4b"},
  {"name":"generation_config.json","bytes":3832,"sha256":"61070cf8de25b1e9256e8e102ded49d8d24a8369ed36ef84fdf21549e68125a0"},
  {"name":"preprocessor_config.json","bytes":339,"sha256":"a6a76d28c93edb273669eb9e0b0636a2bddbb1272c3261e47b7ca6dfdbac1b8d"}]},
 {"id":"tinyclip-39m", "...": "v2: see site/app/shared/models-web.json and docs/V2-PLAN.md §5.1"}
]
```
`"publish": false` entries are built and tested locally but skipped by `build-site.mjs` for Pages (and absent
from the browser's model list) until §16.3 Q1 is answered. PP-OCR (`ppocr-v5-latin`) is deferred to v1.1 and
not listed. Entries with `"sha256": null` are filled by P09 in wave 1 (hash of the pinned file, or of the deterministic
generator output); `tools/build-site.mjs` refuses to publish an entry with a null hash. P09 MUST also replace
`resolve/main` with the repository commit hash (`GET https://huggingface.co/api/models/<repo>` → `sha`) and keep
the SHA-256 values; the build fails if a fetched file's hash differs. The label table (168 prompts × 512-d text
embeddings) is made once in the browser by TinyCLIP's text tower and kept in IndexedDB (v2). `whisper-base.en` is not shipped.

Tesseract `eng` (tessdata_fast 4.1.0; source `eng.traineddata` pinned at sha256
`7d4322bd2a7749724879683fc3912cb542f19906c83bcc1a52132556427170b2`, unchanged; the gzipped
`eng.traineddata.gz` that is served is 1,962,155 bytes, sha256
`440ae25b13cf07bf03b5ddf1e2cd6197f6c688c2eda2b8f04484ba4e124f89c5`) is **app code**, vendored by
`tools/vendor.d/ml.json` into `site/app/vendor/tesseract/lang/` and precached lazily (not an opt-in model).

#### 6.10.6 Test vectors (`tests/vectors/`, generated by `python tools/gen_vectors.py`, P00)

All with fixed `now = 1797700000.0` (2026-12-19 18:26:40 UTC), `TZ=Europe/Lisbon`, `home = "/Users/u"`.

| File | Entries | Content |
|---|---|---|
| `query.json` | ≥ 250 | `{q, opts:{prefixLast, naturalDates, home}, out: CompiledQuery.to_json()}` incl. every grammar row of §8.1, every Chip key (incl. `kind`, `modified`, and `before:`/`after:`/`on:` → `date`), `tag:` values with `-`, `.`, `#`, spaces (quoted) and unicode, `is:unnamed|unreadable|private`, `scope` cases, hostile input (quotes, `\x00`, 2,000 chars, 64+ terms, FTS keywords as words, SQL-looking text), unicode |
| `dates.json` | ≥ 80 | `{s, out:[start,end]|null}` |
| `plan.json` | ≥ 60 | `{q, opts, total, out:{count:[sql,params], page:[sql,params,tier], names, decorate, facets}}` |
| `rank.json` | ≥ 40 | `{rows, q, out:[ids in order, scores to 6 dp]}` |
| `snippet.json` | ≥ 60 | escape_marked / trim / marks_of / make_reason cases incl. `<script>` in text, `\x02` in user text (stripped at index time), code hits (line by newline count, symbol + line from `'symbol'` segments) |
| `segments.json` | ≥ 40 | locate cases incl. astral characters, code line counting, page bisect ignoring `'symbol'` rows |
| `fuzzy.json` | ≥ 40 | `{stem, rows, out}` for `pick` |
| `identifiers.json` | ≥ 80 | split / name_text / path_text |
| `categories.json` | ≥ 60 | `{file, labels, doc, out}` for compute_cats; `{file, labels, tags, dismissed, folderTags, out}` for suggest_tags |
| `smarttitle.json` | ≥ 80 | `{file, doc, segments, labels, out:{title, junk}}` incl. every junk pattern of §11.5 (WhatsApp, PHOTO-, Screenshot_, CleanShot, image0, document (3), GMT…_Recording) and the media metadata fallback |
| `exclusions.json` | ≥ 80 | `{relPath, isDir, rootSettings, sensitiveDefaults, out}` incl. bundles, `._*`, `*.part`, `.ssh/` contents, globs |
| `quickhash.json` | ≥ 12 | `{size, bytesB64 (or a seeded generator spec for large sizes), out}` covering sizes 0, 1, 64 KiB ± 1, 192 KiB ± 1, 1 MiB, odd sizes |
| `derive.json` | ≥ 60 | `{file, doc, segments, labels, out}` for `derive` (§6.8) |
| `corpus.json` | 1 corpus | ~400 synthetic files: complete `files` rows, `doc_text` rows (derived columns already filled by `derive`), `segments`, `file_labels`, `tags`, `file_tags`, `saved_searches`, `settings`; both harnesses insert it as-is into a fresh DB created from `schema.sql`, then run `INSERT INTO vocab …` exactly as maintenance does (§7.8) |
| `search.json` | ≥ 120 | `{q, opts, out: SearchResult minus tookMs}` over `corpus.json` incl. every tier, names merge, sort newest, paging, corrected / didYouMean, scope |
| `facets.json` | ≥ 40 | `{q, out: Facets}` over the corpus |
| `home.json` | ≥ 4 | `{settings, out: Home}` over the corpus |
| `matches.json` | ≥ 40 | `{id, q, out: Match[]}` |
| `gettext.json` | ≥ 30 | `{id, col, offset, limit, q, out: TextSlice}` incl. astral characters and marks clipped at slice edges |
| `naming.json` | ≥ 60 | sanitize / suggest / conflict / template |
| `lang.json` | ≥ 300 | `{name, headB64, out}` from the web-formats code samples |
| `filetypes.json` | ≥ 150 | `{name, headB64, out}` |
| `e2e-queries.json` | 60 | queries for the cross-engine parity test (§14.4) with expected fixture names |

---
## 7. Indexing pipeline

### 7.1 Stages

> **v2.** New stage **`embed`** (after `text`, and again when the text, the text in pictures or the transcript changes): splits the
> text into chunks (`core/embed`), writes 256-number vectors to `embeddings`. In the browser `labels` runs TinyCLIP (labels and
> an image vector), `ocr` uses PP-OCRv5 for photos while it is installed (scanned pages and video frames stay with Tesseract), and
> `speech` uses Silero VAD and Moonshine, or whisper-base for other languages. Private files get no vectors.

| Stage | Applies to | Lane | Mac implementation (owner) | Browser implementation (owner) | Output |
|---|---|---|---|---|---|
| scan | roots | — | `os.scandir` walk without following symlinks, 30–41k files/s (P02) | FS Access walk 2.2–2.5 s / 20k files; `webkitdirectory` list (P07) | `files` rows (name, path, size, mtime, inode, kind by extension), `doc_text.name/path`, `meta` task |
| `meta` | every file not names-only | io | detect + metadata (EXIF via Pillow, mutagen, `sift.ffmpeg.probe` for video ~75 ms) (P03) | `filetypes.js`/sniff, exifr, music-metadata, mp4box (P08) | kind/mime/lang, dates, dimensions, duration, gps, camera, audio_tags, audio_track, embedded_title, `meta` text, embedded subtitles → transcript + segments + `subtitles=1`. MIDI (`audio/midi`: .mid .midi .kar .rmi, RIFF RMID): `core/midi` in both engines (at most 8 MB and 400,000 events of a file; vectors `tests/vectors/midi.json` from `tools/gen_vectors_midi.py`) → duration, embedded_title, `meta` text with track names, lyrics, markers, copyright, instruments, tempo, key |
| `text` | documents, pdf, text, code, data, email, ebook, spreadsheet, presentation, archive (member names) | io | `sift.extractors` in the io worker (P03) | extract worker with watchdog (P08) | content, symbols, symbol defs, embedded title, page segments; scanned pages → `ocr` override with `args.pages` |
| `hash` | enqueued by the writer for size collisions (§6.7), > 0 bytes | io | SHA-256 streaming, 677 MB/s (P02) | `crypto.subtle` ≤ 256 MB; larger: skipped (`quick_hash` only) (P07) | `content_hash` |
| `ocr` | images with width×height ≥ 40,000 px; scanned PDF pages from `args.pages` (≤ 200 per PDF) | vision / ocr | Vision accurate, tiling + small-text upscale (P04) | tesseract.js 7 fast eng (P09) | `ocr` text + segments (page, box) |
| `labels` | images | vision / ml | Vision classify → `labels.json` (P04) | TinyCLIP-39M if installed (v2, W2-PHOTOS) | `file_labels` (then `set_flags` writes `doc_text.labels` and cats) |
| `speech` | audio but not MIDI (notes, no sound; also not with `include`); video with `audio_track = 1` (or NULL) and `subtitles = 0`; duration ≤ `limits.speechMaxSecMac` / `speechMaxSecWeb` (unless `prioritize` `include`) | speech | whisper.cpp base Metal + Silero VAD, chunks ≤ 28 s, `no_context`; audio decoded by `sift.ffmpeg` (`needs_ffmpeg`) (P04) | whisper-tiny.en q8 via transformers.js, 30 s windows; decode per §7.5 memory budgets (P09) | `transcript` + segments (t) |
| `video` | video, when `reading.videoTextAuto` (browser: duration ≤ `limits.videoTextMaxSecWeb`); otherwise only via `prioritize(ids, {include:['video']})` | video | ffmpeg + VideoToolbox, smart gate, 1 s interval, max 1,800 samples / 600 OCR calls, Vision (`needs_ffmpeg`) (P04) | mediabunny + WebCodecs at 1 fps, frame-difference gate, tesseract (P09) | `ocr` (time-coded) + segments (t, box) |

**Rendering is not a stage** (decision 23): thumbnails (`s96`, `s256`, `s1024`), PDF pages (`p<n>w<width>`) and video
frames (`f<ms>`) are produced on request. Mac: `scheduler.render(file_id, variant, timeout)` (P02) sends the job
to the **render worker** (a sandboxed spawn process like the others, one job at a time, killed after
`render.idleKillSec` idle) which calls `sift.formats.render.render(path, file_row, variant) -> (mime, bytes) |
None` (P03: Pillow / pillow_heif / pypdfium2 / `sift.ffmpeg` / QuickLook) and writes the webp into
`thumb_path(id, variant)`; nothing is decoded in the server process. Browser: `engine/web/render.js` (P07) checks
`thumbs.db`, else calls `extract.renderThumb` / `extract.renderPage` / `ml.frameAt` and stores the result.
Names-only files are never rendered.

Mac thumbnail cache lifetime: the cached renders of a file under `cache_dir()/thumbs` are deleted when its
`files` row is deleted (`removeRoot`, purge of missing/trashed rows), when its content changes (§7.6) and when it
becomes names-only (§7.7). A cache hit also requires the cached file to be newer than the row's `first_seen`,
because file ids can be reused after a delete.

A stage that produces nothing (no text layer, silent audio) finishes as `done` with empty output. A file whose
content is not readable by any extractor gets `skip` (`E_UNSUPPORTED_FORMAT`) and stays findable by name, folder,
date and tags.

### 7.2 Task states

`tasks.state`: 0 queued → 1 running → 2 done | 3 failed | 4 skipped; 5 blocked (`tasks.error` holds the reason:
`needs_model:<id>`, `needs_ffmpeg`, `needs_redrop`). Transitions:
- Scheduler claims up to 20 queued rows per lane (`state=1`, `updated_at=now`) in one short write.
- Result committed by the writer: `done`/`skipped` with `producer`, `version`; failure: `attempts+1`; if
  `error.retry` and `attempts < 3` → queued with `not_before = now + 30 × 4^attempts`; else `failed` and
  `files.error = code`. A later `done` of any stage of that file clears `files.error` only if no other task of the
  file is `failed`. `files.status` never changes because a stage failed.
- `E_DATALESS` (Mac) → `skipped`, previous results kept, `files.error = 'E_DATALESS'`; never counted as failed.
- Model becomes ready → its `needs_model:<id>` rows → queued (one UPDATE). ffmpeg found at start →
  `needs_ffmpeg` rows → queued. `reconnectRoot` with files → that root's `needs_redrop` rows → queued.
- **Orderly stop** (Mac shutdown §9.10, browser `pagehide`/lock loss): running workers are terminated and their
  rows go back to queued **without** `attempts+1`; then the engine writes `settings['session.clean'] = 1`.
- **Start** (Mac) / leader start (browser): if `session.clean` is not 1, every `state=1` row is a crash suspect:
  `attempts+1` and back to queued (Mac: a poison file fails after 3 attempts); **browser:** a suspect row of stage
  `speech`, `video`, `ocr` or `labels` fails at once with `E_TOO_LARGE` (a tab crash takes the UI with it, so the
  user should see it once, not three times). Then `session.clean` is set to 0 for the new session.
- Stage version bump (`constants.json stageVersions` > `tasks.version` for done rows) → re-queued at P7 by the
  maintenance job (one pass per start).
- A version that changed the result only for some types of file says so in `constants.json stageChanges`
  (`{<stage>: {<version>: {mimes, exts, drop}}}`): at start only done rows of these files are re-queued, and their rows of
  the `drop` stages are deleted; every other done row just gets the new number. `meta` 2 = MIDI files (they were not read
  before, and waited for the speech model).
- File content changed (§7.6) → `meta`, `text` and applicable deep stages reset to queued at P1; **old text
  stays searchable until the new result replaces it in one transaction**.

### 7.3 Lanes, workers and the single writer

| Lane | Mac | Browser |
|---|---|---|
| io | writer thread + `ExtractWorker` child process (multiprocessing **spawn**, `nice 10`, timeout per `Stage.timeout`, restarted after a timeout or 500 files) | extract worker (P08), 2 instances when `hardwareConcurrency ≥ 8` |
| render | one child process, on demand (§7.1) | extract worker / video worker calls (§7.1) |
| vision | one child process, one per-thread `VNSequenceRequestHandler`, `options=None` (the spike's leak fix) | ocr worker pool: 1, or 2 when ≥ 8 cores; labels in the ml worker |
| speech | one child process (pywhispercpp), killed after 300 s idle | speech worker, terminated after 300 s idle |
| video | one child process, ffmpeg `-threads 2` | video worker (needs WebCodecs) |

- **Never fork** after pyobjc/Vision/Metal is loaded: all children use the spawn context.
- **Mac sandbox** (`pipeline/sandbox.sb` + `pipeline/sandbox_exec.py`, P02): every child is started through
  `multiprocessing.set_executable(<venv>/bin/python wrapped by sandbox_exec.py>)`, which execs
  `sandbox-exec -f sandbox.sb python …`; the profile is `(version 1)(allow default)(deny network*)`. IPC between
  the main process and children is **pipes only** (`multiprocessing.Pipe` / spawn's inherited fds); no Manager,
  Listener or AF_UNIX socket (the profile denies those). **P02's first-week test** (`tests/py/pipeline/
  test_sandbox.py`, R15) starts each lane through the exact wrapper and runs Vision OCR, ffmpeg with
  `-hwaccel videotoolbox`, textutil, bsdtar, hdiutil, QLThumbnailGenerator and whisper, and asserts a TCP connect
  to 1.1.1.1:443 fails with `EPERM`. A lane whose check fails is started unsandboxed; `privacyReport().guard.sandbox`
  reports it per lane. File-write restrictions are added only if the same test proves Vision works under them
  (risk R1).
- **Single writer (Mac)**: lanes send `StageResult`s to `Writer.submit`; batches ≤ 200 items or 250 ms (median
  commit 72 ms in the spike, readers unaffected). User actions use `urgent=True`.
- **Single writer (browser)**: the leader worker is the only connection. Adaptive transactions: ≤ 1,000 rows when
  the user has not searched for 5 s, else ≤ 100 rows or 150 ms; it drains pending search requests before each
  write transaction (otherwise a 1,000-row transaction blocks a search ~1.5 s).

### 7.4 Priorities (lower first; within a level newest `best_date` first)

| P | What |
|---|---|
| 0 | every pending stage of files the user previewed/opened (`prioritize`) |
| 1 | `meta`, then `text`, for new or changed files |
| 2 | `ocr` for screenshots (cats bit 1 by name/size heuristics before OCR), PNGs and scanned PDF pages |
| 3 | `hash` for size collisions; `labels` |
| 4 | `ocr` for camera photos (`files.camera` not null) |
| 5 | `speech`, shortest duration first |
| 6 | `video` |
| 7 | version re-runs |

### 7.5 Pause, power, limits and memory

- `pause({until})` stops claiming new tasks in all lanes (running ones finish). `until` null/absent = until
  resumed. Persisted as `queue.paused` + `queue.pausedUntil`; a pause with `pausedUntil` in the past is cleared at
  start.
- **Mac power** (P02 `pipeline/power.py`): on battery (`pmset -g batt`, polled every 60 s) the engine
  **throttles**: vision 1 worker at background QoS (`os.setpriority` + `nice 15`), speech and video 1 at a time
  (`queue.throttled = true`). Heavy lanes (vision, speech, video) **pause** only when `NSProcessInfo
  isLowPowerModeEnabled` (`pauseReason:'lowpower'`), battery < 20% and discharging (`'battery'`),
  `thermalState` serious/critical (`'thermal'`), or `reading.pauseOnBattery` is on and the Mac is on battery
  (`'battery'`). All lanes pause when free disk < 5 GB (`'disk'`). Scan, meta and text never pause for power.
- **Browser**: work runs while a Sift tab is open, **including while it is hidden** (dedicated workers keep
  running). Heavy lanes pause only on user Pause or when `navigator.getBattery()` (where available) reports
  discharging below 20% (`'battery'`).
- **Per-file budgets** (`Stage.timeout`): text 30 s; OCR 30 s per image/page (browser 60 s); labels 30 s; hash
  10 s per GB; **speech and video: `timeouts.mediaBaseSec + duration × mediaPerSecMac` (Mac, 1.0) or
  `× mediaPerSecWeb` (browser, 4.0)**, e.g. a 2 h video gets 2 h 2 min on the Mac. Speech skips files longer than
  `limits.speechMaxSecMac` (3 h) / `speechMaxSecWeb` (2 h); video caps in `constants.limits`.
- **Browser memory budgets** (a dedicated worker shares the tab's renderer process, so an out-of-memory error kills
  the UI too):
  - only one model-heavy lane (speech, labels) runs at a time; tesseract (≤ 2 workers × 263 MB) may run beside it;
  - audio is decoded with Web Audio (`host.call('decodeAudio')`, page side) only when `duration ≤
    limits.webAudioMaxSec` (20 min, by metadata); longer audio is demuxed and decoded with mediabunny +
    WebCodecs `AudioDecoder` in the speech worker in 30 s windows; on WebKit, opus/vorbis/webm audio is skipped
    (`E_CODEC`) before any decode (the spike saw WebKit's AudioDecoder crash or hang on them);
  - images: `extract.imageSize` reads dimensions from the header; anything over `limits.webImageMaxPixels`
    (100 MP) is not decoded (`E_TOO_LARGE`: names, EXIF and tags only);
  - crash accounting as in §7.2 (one tab crash → `E_TOO_LARGE`).
- Extraction caps: `maxChars` 2,000,000 code points of content per file (truncated flag set); plain text read
  ≤ 32 MiB; PDFs ≤ 3,000 pages Mac / 1,000 browser; archives ≤ 20,000 member names; mbox ≤ 2,000 messages; zip
  member inflate ≤ 64 MiB each.

### 7.6 Change detection and identity

- **Mac**: FSEvents via watchdog 6.0.0 marks directories dirty (quiet 750 ms, max 5 s); `reconcile(dirs)` is the
  truth. Full reconcile at launch and every 15 min (no-op over 30k files: 1.0 s). iCloud placeholders
  (`SF_DATALESS`, checked before **every** read, `sift.fsutil`) get name + metadata only, `E_DATALESS`, never read;
  a file evicted later keeps its previous results.
- **Browser Chromium**: rescan on tab focus (≥ 10 min since the last) and on `reconnectRoot`; `FileSystemObserver`
  hints when available. **Snapshot**: re-drop → same diff.
- **Unchanged**: `(size, mtime, inode)` equal (browser: `(size, lastModified)`) → nothing.
- **Changed**: recompute `quick_hash` = hex of SHA-256 over `size (8 bytes little-endian) || first 64 KiB ||
  middle 64 KiB (from size//2, only if size > 192 KiB) || last 64 KiB (only if size > 64 KiB)`, truncated to 32 hex
  chars (both engines; `engine/core/sha256.js` and `sift.pipeline.identity`; vectors `quickhash.json`). Same size
  and quick_hash → update mtime only. Different → re-queue meta/text/deep stages at P1. Browser: the scan inserts
  new rows without `quick_hash`; the leader backfills it in the background (never for names-only files).
- **Detection** (`meta`): both engines let content beat the extension where the extension lies or is missing:
  extension-less text/HTML and PDF/PNG content under another extension are detected by content (Mac
  `sift.formats.detect`; browser deep detection in `filetypes.js`/sniff, matching the Mac).
- **Moves/renames**: a path that disappeared and a new path that appeared in the same reconcile pass are paired
  by `(volume_uuid, inode)` first (Mac; never `st_dev`, which changes between mounts), then by `(size,
  quick_hash)` among rows *already known to be gone* (avoids the quadratic match on identical small files). A
  pair keeps its `files.id` (tags, favorites, extracted text survive) via `repo.move_file_row`.
- **Moved onto a path that has a row**: proven only when a gone row has the same inode, size and time as the file now at
  that path (Mac: one name, no hard link, the root's volume; browser: same size, `quick_hash` and time). The path's own row
  is `missing` → the moved file's row takes the path over, the old row is deleted, and its tags wait in `import.pending` for
  the rest of its 30 days, matched by content only. The path's own file was there until now (Finder's Replace; an editor's
  save by rename looks the same) → the path keeps its row and gets the tags, star and dismissed labels of the file that came, whose
  own row is deleted.
- **Missing — guarded**: before any file is marked missing the root must pass its probe (folder exists, same
  `volume_uuid`, readable; browser: handle resolves and permission is granted). Rows under a directory that could
  not be listed (EPERM, EIO, NotFoundError mid-walk) **keep their state**. If the pass would mark more than
  `missing.massShare` (20%) **and** more than `missing.massMin` (50) of the root's files missing, or the volume UUID
  differs, nothing is marked: the root goes to `needs_attention` (`Root.attention`) and the user decides (§3.9;
  `rescan(rootId, {acceptMissing:true})` applies the pass). Otherwise unpaired disappeared files →
  `status='missing'`, `missing_since=now`; hidden from results; deleted from the index after 30 days. Files on a
  disconnected volume → `status='offline'` (root state `offline`), kept indefinitely and still searchable. The
  browser treats `NotFoundError` on the root handle itself as `needs_permission` (reconnect), never as deletion.
- **Overlapping roots** (`addRoot`): Mac canonicalises with `realpath` and compares `(volume_uuid, inode)` of
  directories: a folder inside an existing root → `E_CONFLICT inside_root` ("Already included in Documents"); the
  same folder → `same_root`; a parent of existing roots → those roots are absorbed (`repo.move_file_row` per row:
  new `root_id`, new `rel_path`, ids kept; child root rows deleted). Browser: refuse when `await
  existing.resolve(newHandle)` is non-null or `isSameEntry` is true; absorb when `newHandle.resolve(existing)` is
  non-null (paths rewritten to `/<new root>/<rel>`). Snapshot roots are never merged.
- Organize actions update rows themselves (§11) so the following reconcile sees no change.

### 7.7 Exclusions and private files

Implemented once in `core/exclusions.{py,js}` (vectors `exclusions.json`). Always skipped (not indexed at all):
`.git/ .hg/ .svn/ node_modules/ __pycache__/ .venv/ venv/ .tox/ .cache/ Caches/ DerivedData/ .Trash/ .Trashes/
.Spotlight-V100/ .fseventsd/ .DocumentRevisions-V100/ Library/` (inside home), `_Sift Trash/`, macOS bundles
(`.app .photoslibrary .musiclibrary .tvlibrary .imovielibrary .fcpbundle .logicx .bundle .framework .xcodeproj
.xcworkspace` — the bundle itself is one `files` row with kind `app`/`design`, its contents are not walked),
Safari `*.download` bundles (skipped entirely), files named `.DS_Store`, `Icon\r`, `._*` (AppleDouble), `*.tmp`,
`*.part`, `*.partial`, `*.crdownload`, `~$*`, `.~lock.*`, and anything matching the root's `exclude` globs.

**Symlinks are never followed**, in scan or extraction: the walk uses `DirEntry.is_file(follow_symlinks=False)` /
`is_dir(follow_symlinks=False)`; a symlink becomes a names-only row of kind `other` and is never read, rendered or
served (`/media` refuses it); `sift.fsutil.open_regular` opens with `O_NOFOLLOW` and re-checks that the target is a
regular file. Browser FS Access and `webkitdirectory` never expose symlinks as such.

**Names only** (`sensitivity=1`: row with name/path/size/dates, no content read, no OCR/speech, no thumbnail) when
`privacy.sensitiveDefaults` is on: `.env*`, `*.pem *.key *.p12 *.pfx *.keychain* *.kdbx *.1pif *.agilekeychain
*.opvault`, `id_rsa* id_ed25519* id_ecdsa*` and anything in `.ssh/ .gnupg/ .aws/ .kube/ .docker/ .password-store/`,
`*.ovpn`, `wallet.dat`, plus the root's `namesOnly` globs. Changing `privacy.sensitiveDefaults` starts a full
rescan that re-applies these rules (§6.10.2).

**Private-key drop**: any stage whose output contains `-----BEGIN` + `PRIVATE KEY-----` makes the file names-only.
The stage returns `skip='private'` with its text columns emptied (or the raw text, which the writer also detects);
the writer sets `files.sensitivity = 1`, clears the file's text and segments, records activity `'kept_private'`,
and (Mac) marks the task row state 2 with error `'private_key'`, so later passes keep the file names-only until
its content changes (§6.7). Activity shows "Kept private: 3 files" (`is:private`).

### 7.8 Startup and incremental flow

1. Open DBs, migrate, recover running tasks (§7.2), run organize recovery check (§11.8).
2. For each root: state probe (exists? permission? volume mounted, same UUID?) → reconcile.
3. Scheduler loop per lane: pick → run → submit result → repeat; idle lanes wait on a condition signalled by
   `enqueue`, model-ready and resume.
4. Maintenance (P02, Mac; P07, browser): vocab rebuild after ≥ 2,000 changed docs or 10 min idle (`DELETE FROM
   vocab; INSERT INTO vocab(term, docs) SELECT term, doc FROM fts_docs_vocab WHERE length(term) >= 3 AND doc >= 2
   AND term NOT GLOB '*[0-9]*' ORDER BY doc DESC; INSERT INTO vocab_tri(vocab_tri) VALUES('rebuild')`);
   `INSERT INTO fts_docs(fts_docs) VALUES('optimize')` when idle after large batches (Mac: once per day max);
   prune `activity` (2,000 rows), missing files (30 days), journal history (90 days, `organizer.prune`; also
   purges the index rows of files trashed by pruned batches, §11.6), daily userdata snapshot
   (`services['userdata'].snapshot()`), and `userdata.retry_pending()` after each scan.

---

## 8. Search

### 8.1 Grammar

> **v2.** Plain words can be filters: dates ("from march", "last summer", "3 weeks ago", "older than 6 months"), types ("pdfs",
> "screenshots", "python files") and sizes ("big videos": the largest quarter of that kind). Each becomes one chip whose `raw` is
> the whole phrase; the same phrase in quotes is plain text. `tests/vectors/query.json` lists what is read and what is not.

Everything is optional; nothing ever raises. Implemented by `core/query_parser.py` (source of truth). The spike
parser (`docs/spikes/search/query_parser.py`, 43 tests) is extended by P00 with the deltas listed after the table.

| Syntax | Meaning | Example |
|---|---|---|
| `word word` | all words (implicit AND), stemmed, diacritics folded, any column | `invoice march` |
| `"a b"` | phrase | `"wifi password"` |
| `word*` | prefix | `budg*` |
| `-word`, `NOT word` | exclude | `invoice -draft` |
| `a OR b`, `a \| b` | either (binds tighter than AND) | `cat OR dog` |
| `( … )` | grouping | `(cat OR dog) beach` |
| `"a b"~8`, `a NEAR b`, `NEAR/5` | proximity | `passport NEAR lisbon` |
| `field:word` | restrict to a column: `name: filename: file: title: content: body: text:(content+ocr) ocr: seen: said: transcript: spoken: heard: path: folder: symbol: sym: def: tags:`(the tags text column) `looks:`(labels column) `meta:`; also `field:"a b"` | `said:passport`, `symbol:parse_invoice` |
| `type:` | group, kind or extension (§6.10.3) | `type:photos`, `type:pdf`, `type:docx` |
| `kind:` | exact kind | `kind:presentation` |
| `ext:a,b` | extensions | `ext:jpg,png` |
| `lang:` | programming language (Linguist aliases) | `lang:py` |
| `tag:a,b` | **always a filter**: has any of the tags (exact name, case-insensitive); repeat = all; quote names containing spaces, commas or punctuation | `tag:receipts tag:"tax 2023" tag:taxes-2024` |
| `label:` | machine label ≥ `minIndexConfidence` (filter on `file_labels`) | `label:dog` |
| `in:` | folder component anywhere, or absolute/`~` prefix (Mac) / `/<root>/…` (browser). In `in:"…"` a quote that belongs to the folder's name is doubled (`""`); when no quote ends the value that way, the first one does. A straight or curly apostrophe finds both | `in:Taxes`, `in:~/Documents`, `in:"5"" disks"` |
| `date:` `on:` | `best_date` within period; ranges with `..` | `date:2023-05`, `date:last-week`, `date:2023..2024-06`, `date:7d` |
| `modified:` | same, on `mtime` | `modified:today` |
| `before:` `after:` | `best_date` before start / on-or-after start | `before:2024-01` |
| `size:` | `>10mb`, `<=500kb`, `1mb..5mb`, `10mb` (±10%) | `size:>100mb` |
| `has:` | `text ocr speech tags gps` | `has:speech` |
| `is:` | `favorite starred duplicate untagged tagged missing unnamed unreadable private screenshot photo scan receipt recording music screen-recording` | `is:screenshot`, `is:unnamed` |
| bare date phrases | `today yesterday this week/month/year last week/month/year last N days`, month names with year (`march 2024`) → `date:` chip with `natural:true` | `invoice last week` |
| quoted date phrase | stays text | `"last week"` |

Deltas from the spike parser (P00 implements, vectors capture):
1. FTS columns become the 10 of §5.1; `looks:` (labels) and `meta:` field prefixes added. `tag:` is **always a
   filter**: `f.id IN (SELECT ft.file_id FROM file_tags ft JOIN tags t ON t.id = ft.tag_id WHERE t.name = ?
   COLLATE NOCASE)` per value (comma values OR-ed inside one subquery with `t.name IN (?, …)`); the value is the
   bare token up to whitespace/comma (any characters, incl. `- . # é`) or a double-quoted string (`""` escapes a
   quote; tag names cannot contain `"`, §11.1). `tags:` stays the text column.
2. Kind handling uses `filetypes.json` groups/typeAliases; `KIND_ALIASES`/`EXT_FAMILIES` removed.
3. `LANG_ALIASES` come from `languages.json` `aliases` (lower-cased).
4. Date filters use `f.best_date`; `modified:` uses `f.mtime`.
5. `is:` adds categories (`(f.cats & ?) <> 0` with the bit as parameter), `missing` (`f.status = 'missing'`),
   `unnamed` (`f.junk_name = 1`), `unreadable` (`f.error IS NOT NULL AND f.error <> 'E_DATALESS'`), `private`
   (`f.sensitivity = 1`); every query **without** `is:missing` gets `f.status IN ('ok', 'offline')` appended to
   `where` (so `trashed` rows never appear).
6. `has:gps` → `f.gps = 1`. `label:x` → `f.id IN (SELECT file_id FROM file_labels WHERE label = ? AND confidence >= ?
   AND dismissed = 0)`.
7. Chips become `Chip` objects with code-point `span` and `raw` (§6.1); one chip per filter node; `negated` set for
   `-key:value`.
8. `home=None` (browser) makes `~` paths a warning.
9. `CompiledQuery` adds `namesMatch` (trigram MATCH over `fts_names` for the positive plain terms, used for
   substring/typo name hits: each term ≥ 3 chars quoted, AND-joined; None if none) and `sortHint`
   (`'newest'` when there is no text).
10. `prefix_last` (typing mode) keeps the spike behaviour; terms shorter than `minPrefix` (3) are dropped from
    the content MATCH and searched in `fts_names` only (`tier:'names'`).
11. Chips: `before:`, `after:`, `on:`, `date:` and natural phrases get key `date`; `modified:` key `modified`;
    `kind:` key `kind`.
12. `scope`: when the query has ≥ 1 positive plain term and **every** positive plain term/phrase carries a field
    prefix from the same group (`name` ← name/filename/file; `content` ← content/body; `ocr` ← ocr/seen;
    `transcript` ← said/transcript/spoken/heard; `symbols` ← symbol/sym/def), `scope` is that group, else null.

### 8.2 Execution (`core/search_flow.run_search`, shared by both engines; SQL from `core/plan`)

> **v2.** `run_search(…, extra)` takes candidate lists from meaning and photo search, drops those the filters refuse, and joins them
> with the word matches by reciprocal rank fusion (`core/fuse`, k = 60; only for sort by relevance). A file found both ways keeps
> its word reason. **No result:** first each word is corrected against the vocabulary; else files with any of the words
> (`tier:'closest'`, at most 50), and `missing` names the words that are in no file. Prefix matches have a reason too.

Let `M = cq.match`, `W = cq.where`, `P = cq.params`. `db.check()` is called before every statement after the
first (§8.9).

1. **Typing with a short last word** (< 3 chars, `mode:'typing'`) or a query with no `M` but with `namesMatch`:
   names tier — `plan_names`: `SELECT f.id FROM fts_names JOIN files f ON f.id = fts_names.rowid WHERE fts_names
   MATCH ? AND W ORDER BY f.best_date DESC LIMIT ? OFFSET ?` (prefix `LIKE` on `doc_text.name` when < 3 chars).
2. **No text at all** (filters only / empty): `SELECT f.id FROM files f WHERE W ORDER BY f.best_date DESC LIMIT ?
   OFFSET ?` and `SELECT count(*) FROM files f WHERE W` (≤ 10 ms in both engines). Rows are always newest first;
   `tier` is `'ranked'` if `total ≤ rankCap`, else `'recent'` (the same rule as step 3, so `type:pdf` with 26 results
   is not labelled "Showing newest of …"). `limit = 0` (count only) and the empty query apply the same rule, and the
   cross-engine vectors follow it.
3. **Text query**:
   - count first: `SELECT count(*) FROM fts_docs JOIN files f ON f.id = fts_docs.rowid WHERE fts_docs MATCH ? AND W`.
   - if `total ≤ rankCap` (20,000): `tier:'ranked'` — `SELECT f.id, bm25(fts_docs, 10,6,5,2,2,3,1.5,1,0.8,0.6) AS
     s FROM fts_docs JOIN files f ON f.id = fts_docs.rowid WHERE fts_docs MATCH ? AND W ORDER BY s LIMIT ?` with
     `LIMIT = max(rescoreTopN, offset+limit)`, then `rank.rescore` on the top 200 and slice.
   - else `tier:'recent'` — same query ordered by `f.best_date DESC` without bm25 (the short-prefix fix).
   - `sort:'newest'` always orders by `best_date DESC` (count still first).
   - **name substring merge**: if `namesMatch` and `offset = 0` and `tier = 'ranked'`, ids from step 1's SQL
     (`search.namesMerge.limit` 20) that are not already in the page are appended after rescoring, in step-1
     order, each with score = lowest score on the page × `namesMerge.scoreFactor` (0.9); `total` is increased by
     the number appended (finds `IMG_48` substrings and typos in names that porter tokens miss). Their `reason` is
     `filename` built from `highlight(fts_names, 0, …)`.
4. **Decorate** the page ids: `plan_seg_cols(ids)` → `seg_cols`; then `plan_decorate(cq, ids, seg_cols)`: one
   query reading `files` columns and, per FTS column, `highlight(fts_docs, col, char(2), char(3))` for short
   columns (name, title, tags, labels, path) and `snippet(fts_docs, col, char(2), char(3), '…', 24)` (symbols:
   12 tokens) for long ones, plus full `highlight()` of `ocr`/`transcript` when `seg_cols[id]` contains that
   column and of `content` when it contains `content` or `symbol` (to locate timestamps/pages/boxes/lines, §8.6).
   It runs with `WHERE fts_docs MATCH ? AND fts_docs.rowid IN (…ids…)`; then `plan_segments(ids, cols)` loads
   the segment rows needed. Ids without an FTS match (filter-only, names tier, names merge) get only `files`
   columns and a `filename` reason when `namesMatch` hits.
5. `snippet.make_reason(row, cq)` (row shape in §6.8) picks the first column in `reasonPriority` that has a
   marker and builds `Reason` (`escape_marked` then `trim_snippet`); `moreReasons` = number of other columns
   with markers.
6. `pending` counts: `SELECT stage, count(*) FROM tasks WHERE state IN (0,1,5) AND stage IN
   ('text','ocr','speech','video') GROUP BY stage` (cached 2 s).

### 8.3 Fuzzy / did-you-mean

Terms are compared as **porter stems** (decision 31); a user never sees a stem.
1. After a text search with `total < fuzzy.minResultsBeforeCorrect` (1) and `noCorrect` not set, take each
   positive plain term (not phrase, not prefix, ≥ `fuzzy.minLetters` (4) letters, no digits).
2. **Known?** `known_sql(term)`: `SELECT 1 FROM fts_docs WHERE fts_docs MATCH '"term"' LIMIT 1` (SQLite applies
   the same tokenizer). Known terms are left alone.
3. **Stem** each unknown term with `stem_sql`: a per-connection `CREATE VIRTUAL TABLE IF NOT EXISTS
   temp.sift_stem USING fts5(t, tokenize='porter unicode61 remove_diacritics 2')` plus `CREATE VIRTUAL TABLE IF
   NOT EXISTS temp.sift_stem_v USING fts5vocab(temp, sift_stem, 'instance')`; `DELETE FROM temp.sift_stem`,
   insert the terms (one row each, rowid = term index), read `SELECT doc, term FROM temp.sift_stem_v`. Works on
   read-only connections (verified on SQLite 3.39.5 with `mode=ro`).
4. **Candidates**: `candidates_sql(stem)` = `SELECT v.term, v.docs FROM vocab_tri t JOIN vocab v ON v.id =
   t.rowid WHERE vocab_tri MATCH ? LIMIT 200` (the stem's trigrams OR-joined); `fuzzy.pick(stem, rows)`
   (Damerau-Levenshtein between stems).
5. **Display word**: `surface_sql(picked)` = `SELECT snippet(fts_docs, -1, char(2), char(3), '', 1) FROM fts_docs
   WHERE fts_docs MATCH '"picked"' LIMIT 1`; the correction is the lower-cased text between the first pair of
   markers ("invoic" → "invoices"; verified on SQLite 3.39.5). No row → no correction for that term.
6. If every unknown term got a correction, re-run with the corrected words and set `corrected` (the query text
   with words replaced).
7. If `0 < total < fuzzy.didYouMeanBelow` (3): for the same terms (known or not), a pick whose `docs` ≥
   `didYouMeanRatio` (10) × the term's own doc count (0 if unknown) sets `didYouMean`.
- Typos in file names are covered by the trigram `fts_names` merge (§8.2.3).

### 8.4 Ranking weights

bm25 column weights `name 10, title 6, tags 5, labels 2, path 2, symbols 3, meta 1.5, content 1, ocr 0.8,
transcript 0.6` (`constants.search.bm25Weights`). Rationale: names and user intent first; machine-derived text
(OCR errors, ASR errors) last.

### 8.5 Rescore (top 200 only; `rank.rescore`)

`score = -bm25` (higher better), then multiplied by:
- recency: `1 + 0.3 × 0.5^(age_days / 60)` where `age = now − best_date`;
- `1.3` if favorite; `1.15` if `last_opened` within 30 days;
- `1.5` if any positive plain term equals the file's name stem (case/diacritics-insensitive) or the whole query
  equals the stem;
- `0.7` if `status <> 'ok'`.
Ties broken by `best_date DESC`, then `id DESC`. The vectors fix the exact floating-point order (6 dp).

### 8.6 Snippets and locating hits

- Markers `\x02`/`\x03` are used inside SQL; any `\x02`/`\x03` in extracted text is removed at index time.
- `escape_marked`: HTML-escape `& < > " '`, then replace markers with `<mark>`/`</mark>`; unbalanced markers are
  closed. Output only ever contains `<mark>` tags (UI checks again, §3.12).
- `locate` (§6.8): code-point offset of each `\x02` in a full `highlight()`; ocr/transcript → bisect that
  column's segments → `t`/`page`/`box`; content → page segments only; **code content → line by counting `\n`
  before the marker**; a hit in the `symbols` column → `symbol` + its definition line from `'symbol'` segments.
  The reason kind is then: ocr + video → `video_text`; ocr + image with cats bit 1 → `screenshot_text`; ocr + pdf
  page → `scan_page`; other image ocr → `photo_text`; transcript → `speech`; content + page → `page`; content or
  symbols in code → `code`; other content → `text`; tags → `tag`; labels → `label`; path → `folder`; title →
  `title`; meta → `meta`; name → `filename`.
- `matches(id, q)`: same machinery for one file, up to 5 hits across columns ordered by reason priority then
  position.

### 8.7 Semantic search

**v2, both engines.** Model: potion-base-8M (MIT), a static table of 256 numbers per word piece; `core/embed` (tokenizer, int8
table, chunker) is one algorithm in two ports with vectors (`tests/vectors/embed.json`). A submitted search is embedded and
compared with every chunk held in memory (browser: its own worker; Mac: numpy); matches above `semantic.minCos` go to `extra`
(§8.2). Never while typing; `search.meaning` turns it off. In the browser the 8 MB table is **built in**: fetched from Sift's own
site after the first folder is added. On the Mac it is part of the bundle the user agrees to (30 MB from Hugging Face).

**Photo search, browser.** TinyCLIP-ViT-39M (MIT): one vector per picture at indexing; the search text goes through the text half
of the model. Hits say "Looks like". Needs the Photo search helper (88 MB). The Mac finds photos by Apple Vision's labels.

### 8.8 Facets and Home

> **v2.** `run_home` also gives `kinds` (order of the groups, empty ones left out), `langs` (top 12), `added` (12 files first seen
> most recently) and the counts of the first 12 saved searches.

`run_facets(q)` runs the compiled query's id set (capped: if `total > rankCap`, only `kinds` is computed) and
groups: `kinds` by group (label from filetypes groups, raw `type:<group>`), `dates` by `dates.bucket` (raw
`date:today|this-week|this-month|this-year` / `before:<start of this year>`), `folders` (top 5 by count, value =
`files.folder`, label = its last component, raw `in:"<last two components>"` — or the last component when there
is only one), `langs` (top 5, `lang:<id>`, label from `languages.json`), `tags` (top 5, raw `tag:"<name>"`),
`cats` (one entry per set bit, label "Screenshots" etc., raw `is:<name>`). `withoutChip`: for each chip in the
query, the total when that chip's `raw` text is removed (used by the no-results state). Budget: ≤ 30 ms for ≤ 20k
hits (Mac); the UI waits at most 300 ms then shows no chips.

`run_home()`: `recent` = 8 newest `best_date` rows with `status IN ('ok','offline')`; shelves in the order of §3.4
with counts (empty ones omitted; Code `sub` = top 3 languages); `tags` = top 5 by count, `query`
`tag:"<name>"`; `saved` = pinned saved searches; `duplicates` = count of rows in hash groups minus one per group
and their bytes; `unnamed` = `count(*) WHERE junk_name = 1`. **`examples`** (≤ `home.examplesMax`): for each kind
in the order `screenshot_text|photo_text` (ocr of images), `speech` (transcript), `code` (symbols), `video_text`
(ocr of videos): among the `home.examplesScanFiles` (20) newest files with that column non-empty, take the
first pair of consecutive words in the column's first 2,000 code points that are both alphabetic, ≥ 4 letters
and not in the fixed English stopword list defined in `search_flow` (identical in both ports), or for code the
first symbol name ≥ 6 letters; keep the example only if `run_search` of the quoted pair (or symbol) returns that file in its top 5;
label "Text in a screenshot", "Said in a recording", "Code", "On screen in a video".

### 8.9 Supersession, cancellation, concurrency

- Each `search`/`facets` call carries `channel` (default `'main'`). Supersession is keyed on **(method,
  channel)**: a newer `search` on a channel abandons older `search` calls on it, a newer `facets` abandons older
  `facets` calls; the two never cancel each other. Abandoned calls reject `E_SUPERSEDED` (UI ignores those).
  Mac (P05 `search/service.py`): per-(method, channel) sequence number; `db.check()` compares it, and a running
  SQLite statement is interrupted with `conn.interrupt()` on its reader connection. Browser (P07 `search.js`):
  the leader's `db.check()` compares the sequence number between statements.
- Mac searches run on the reader pool, never on the writer; the browser leader prioritises reads (§7.3).

### 8.10 Result shape

`SearchResult` (§6.1). Hard limits: `limit ≤ 200`, `offset + limit ≤ 1,000`; any finite `offset`/`limit` is
accepted and clamped to them (`offset ≥ 0`), never rejected.

---

## 9. Mac HTTP API

Starlette 1.7.0 + uvicorn 0.54.0 (`ws='none'`, `access_log=False`, `lifespan='off'` with explicit
startup/shutdown in `sift.app`), bound to **127.0.0.1 only** on a random free port (or `settings.json` `port`),
inside a pywebview 6.2.1 window (fallback: default browser). All responses carry `Cache-Control: no-store`.

### 9.1 Routes (complete inventory; `tests/audit/test_routes.py` fails if the app exposes anything else)

| Method | Path | Auth | Purpose |
|---|---|---|---|
| GET | `/?t=<nonce>` | nonce | bootstrap: sets session cookie, 303 → `/` |
| GET | `/` and static files under `site/app/` (except `vendor/ models/ boot.js sw.js`) | cookie | UI; `index.html` templated with `<meta name="sift-csrf" content="…">` |
| GET | `/engine.json` | cookie | `{"engine":"mac","version":"…","api":1}` |
| POST | `/api/<method>` | cookie + `X-Sift-Token` | RPC (§9.2) |
| GET | `/api/events` | cookie | SSE (§9.4) |
| GET | `/media/{id}` | cookie | original file bytes with Range (§9.5) |
| GET | `/thumb/{id}?s=96|256|1024` | cookie | thumbnail webp from `scheduler.render(id, 's<size>', render.waitSec)`; 404 if none or not ready in time |
| GET | `/frame/{id}?t=<ms>` | cookie | video frame webp, `scheduler.render(id, 'f<ms>', …)` (t rounded to 100 ms) |
| GET | `/page/{id}/{n}?w=<px>` | cookie | PDF page webp, `scheduler.render(id, 'p<n>w<px>', …)` (w ∈ 600, 1200, 2400) |

Drag-and-drop uses the ordinary RPC `POST /api/droppedPaths` (no separate route).

### 9.2 RPC

- Request: `POST /api/search` with JSON body `{"args": ["invoice march", {"mode":"submit"}]}` (positional args
  exactly as in §6.2). Max body 10 MB (`importUserData`), others 1 MB; a larger body answers 413 `E_TOO_LARGE`.
- `engineInfo().limits.maxFiles` is `null` on the Mac. With a newer-version (read-only) index (§5.4) every write
  method answers `E_READONLY_INDEX` and no indexing service (scan, watcher, scheduler) is started.
- Success: `200 {"ok": true, "v": <return value>}`.
- Error: status from §6.4 and `{"ok": false, "e": {"code": "E_NOT_FOUND", "message": "No file with id 42", "details": {}}}`.
- Unknown method → 404 `E_NOT_FOUND`. Wrong arg count/type → 400 `E_BAD_REQUEST`.
- Handlers are synchronous Python functions run in a thread pool (`anyio.to_thread.run_sync`, limiter 8);
  long work is started in the background and reported by events.
- `PAGE_METHODS` (§6.2) are not RPCs: `http-engine.js` resolves `mediaUrl`, `thumbnailUrl`, `frameUrl`, `pageUrl`
  without a request (`/thumb/{id}?s=…` etc.; a 404 from `/thumb` makes the UI fall back to the kind icon),
  and answers `MAC_UNSUPPORTED` methods with `E_UNSUPPORTED` itself.

Examples:
```
POST /api/search   {"args":["wifi password type:photos",{"mode":"submit","limit":50}]}
→ 200 {"ok":true,"v":{"q":"wifi password type:photos","total":1,"tier":"ranked","hits":[{"id":812,"name":"IMG_4821.jpg",
       "smartTitle":"Router sticker","junkName":true,"kind":"image","group":"photos",…,"reason":{"kind":"photo_text",
       "snippetHtml":"WiFi <mark>Password</mark>: 7Hq…","col":"ocr","box":[0.12,0.40,0.51,0.06]},"moreReasons":0}],
       "chips":[{"key":"type","value":"photos","label":"Photos","raw":"type:photos","span":[14,25],"natural":false,"negated":false}],…}}
POST /api/tagFiles {"args":[[812,813],["home"]]}                        → 200 {"ok":true,"v":null}
POST /api/planOrganize {"args":[{"op":"trash","ids":[812]}]}             → 200 {"ok":true,"v":{"planId":"01J…","planHash":"9c…",…}}
POST /api/applyPlan {"args":["01J…","00ff…"]}                             → 409 {"ok":false,"e":{"code":"E_PLAN_STALE",…}}
```

Python handler modules (`mac/sift/rpc/*.py`) export `METHODS = {"search": search, …}`; each handler signature is
`def search(ctx: RpcContext, q: str, opts: dict | None = None) -> dict`. `RpcContext` (P00): `state: AppState`,
`read()` (reader connection context manager), `write(fn, urgent=True) -> result` (blocks on the writer future),
`services`, `bus`, `settings`.

### 9.3 Method → owner map (Mac)

| Module | Owner | Methods |
|---|---|---|
| `rpc/system.py` | P00 | engineInfo, status (composes services), dismissNotice |
| `rpc/roots.py` | P02 | pickFolders, droppedPaths, addRoot, removeRoot, reconnectRoot, rescan, setRootSettings, listFolders, pickDestination |
| `rpc/queue.py` | P02 | prioritize, retry, pause, resume |
| `rpc/search.py` | P05 | search, facets, home, matches (thin wrappers over `search/service.py` → `core.search_flow`) |
| `rpc/files.py` | P05 | getFile, getText (`core.search_flow.run_get_text`), open, reveal, quickLook, markOpened |
| `rpc/openwith.py` | | openWithApps, appIcons, openWith, openWithRules, forgetOpenWith |
| `rpc/tags.py` | P05 | listTags, tagFiles, untagFiles, renameTag, deleteTag, setFavorite, dismissLabel |
| `rpc/saved.py` | P05 | listSaved, saveSearch, renameSaved, deleteSaved |
| `rpc/settings_rpc.py` | P05 | getSettings, setSettings |
| `rpc/privacy.py` | P05 | privacyReport, exportUserData, importUserData, exportIndex, wipeAll |
| `rpc/models.py` | P04 | listModels, downloadModels, cancelDownload, removeModel |
| `rpc/organize.py` | P06 | suggestNames, planOrganize, applyPlan, listBatches, recoverBatch |
| — | — | `emptySiftTrash` (`MAC_UNSUPPORTED`) is not registered on Mac; `http-engine.js` answers `E_UNSUPPORTED` |

### 9.4 Server-sent events

`GET /api/events` → `text/event-stream`. Each event: `event: <type>\ndata: <json>\n\n`. A comment `: ping` every
15 s. On connect the server sends `status` snapshot events (`queue`, `roots`, `models`). The client
(`http-engine.js`) uses `EventSource` (cookie auth), reconnects automatically; after 3 failed reconnects plus 3
failed `status()` calls it raises the "Sift stopped working" state. On shutdown the server sends `bye`.

### 9.5 Media with Range

`/media/{id}`: resolves `files.path` (must still be inside a known root; `realpath` must not escape it; symlinks
are refused), checks `status='ok'` and `sensitivity=0`, opens with `sift.fsutil.open_regular` (dataless → 409
`E_DATALESS`), serves bytes with `Accept-Ranges: bytes`, single range `bytes=a-b` → 206 with `Content-Range`,
invalid → 416, chunked reads of 1 MiB (`MediaResponse`). Headers: **allowlist** (shell spike): `Content-Type`
from `files.mime` only for `image/*` except `image/svg+xml`, `audio/*`, `video/*`, `application/pdf` and
`text/plain`; **everything else** is served as `application/octet-stream` with `Content-Disposition:
attachment`; plus `Content-Security-Policy: MEDIA_CSP` (`sandbox; default-src 'none'; style-src 'unsafe-inline';
img-src data:; media-src 'self'`), `X-Content-Type-Options: nosniff`. SVG previews use `/thumb` (rasterised),
never `/media`.

### 9.6 Security (Guard, lifted from `docs/spikes/shell/sift_shell/security.py`)

One pure-ASGI middleware wraps everything:
1. `Host` must equal `127.0.0.1:<port>` (DNS rebinding).
2. `Origin`, when present, must equal `http://127.0.0.1:<port>`.
3. `Sec-Fetch-Site`, when present, must be `same-origin` or `none`.
4. Session: bootstrap `GET /?t=<nonce>` (one-time, 60 s, 32 random bytes) sets `sift_<port>=<session>; Path=/;
   HttpOnly; SameSite=Strict` and redirects to `/` (the nonce never stays in history). Everything else needs the
   cookie; `/api/*` POSTs additionally need `X-Sift-Token: <csrf>` (a different secret templated into
   `index.html`). Preflight `OPTIONS` is never answered (405).
5. Response headers on everything: `Content-Security-Policy` (`APP_CSP` for the app, `MEDIA_CSP` for media),
   `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `Cross-Origin-Resource-Policy: same-origin`,
   `Cross-Origin-Opener-Policy: same-origin`, `X-Frame-Options: DENY`, `Permissions-Policy: camera=(), microphone=(),
   geolocation=(), usb=(), payment=()`, `Cache-Control: no-store`.

`APP_CSP` (changed from the spike: no frames at all):
`default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' blob: data:; media-src 'self' blob:;
font-src 'self'; connect-src 'self'; frame-src 'none'; worker-src 'none'; object-src 'none'; base-uri 'none';
form-action 'none'; frame-ancestors 'none'`.

Secrets live in memory only, per launch. The window URL with the nonce is passed to pywebview directly; the
browser fallback opens it with `open` (`/usr/bin/open`, not a shell). Rejections are logged as counts by reason,
never with request contents. pywebview runs with `private_mode=True`, no `evaluate_js` (incompatible with the
CSP; drag-drop: the page's drop handler calls the `droppedPaths` RPC with an empty body and the server reads the
paths pywebview recorded in its `_dnd_state` hook), devtools only with `SIFT_DEV=1`.
`NSUserDefaults ApplePersistenceIgnoreState=YES` (no window state restore with file names).

### 9.7 Native integration (P00 `sift.shell.native`, lifted from the shell spike)

- Open: `NSWorkspace openURL` for safe kinds. Risky types (`app command tool sh bash zsh py rb pl js jar pkg dmg
  workflow scpt terminal webloc inetloc fileloc url desktop exe bat msi`, and any file with the executable bit
  not in a document kind) are **revealed** instead (`{opened:false, revealed:true}` → toast "Shown in Finder").
- Open with (`sift.shell.openwith`, `rpc/openwith.py`): the list is `NSWorkspace URLsForApplicationsToOpenURL:`, opening is
  `openURLs:withApplicationAtURL:configuration:completionHandler:`; no shell.
  - The page never sends or receives the path of an app. An app is named by a random id from a list the engine made for the same
    files; "Other…" is an `NSOpenPanel` for apps only.
  - Files: the checks of Open, and also: the real path lies in the added folder, no link on the way, not an online-only file.
  - A risky type (above) is opened only after an `NSAlert`, which the page cannot answer, and an app is never remembered for it; a
    plain Open still reveals it. More than 10 files at once are asked about in the same way; more than 100 are refused. `--headless`
    has no dialogs, so these calls answer `E_UNSUPPORTED` there.
  - "Always use" is a choice inside Sift; macOS' default apps are never changed. It is kept under the internal settings key
    `open.apps`, which `getSettings`/`setSettings` neither return nor accept, and is not exported.
  - Windows (`sift.win.openwith`): `SHOpenWithDialog`, one file at a time; nothing is remembered.
- Reveal: `NSWorkspace activateFileViewerSelectingURLs`. Quick Look: `qlmanage -p` in a subprocess (no shell).
- Trash: `NSFileManager trashItemAtURL:resultingItemURL:` (records the resulting URL for undo). **No fallback**
  (Send2Trash returns no resulting path, so undo would be impossible). `trash_supported(path) -> bool` probes a
  volume with `URLForDirectory:NSTrashDirectory appropriateForURL:create:NO` at plan time; unsupported volumes
  (SMB, some FAT/exFAT, read-only) give the plan warning `no_trash` and those items are skipped. If
  `trashItemAtURL` fails at apply time the op is `failed` and the file is untouched (never unlinked).
- Folder dialogs: `NSOpenPanel` on the main thread via pywebview `create_file_dialog(FOLDER_DIALOG,
  allow_multiple=True)`.

### 9.8 Single instance, signals, lifecycle

- `single_instance.acquire()` takes `flock` on `data_dir()/sift.lock`; a second launch sends "show" to the first
  over a Unix socket in `data_dir()` (0600) and exits 0.
- Signals: SIGINT/SIGTERM via `PyObjCTools.MachSignals` → orderly shutdown (§9.10).
- **Closing the window while the queue is not idle hides it** (decision 28): the `closing` handler returns
  `False` (cancel) and calls `window.hide()`; Sift keeps running with its Dock icon; on the next show the
  one-time toast of §3.9 appears (`ui.closeHintShown`). Re-showing: launching Sift.app again (the single-instance
  "show" message) or clicking the Dock icon (an `applicationShouldHandleReopen:hasVisibleWindows:` hook installed
  on pywebview's app delegate via pyobjc). ⌘Q / Dock → Quit / SIGTERM run the orderly shutdown (§9.10). When the
  queue is idle, closing the window quits. Risk R13: if pywebview 6.2.1 cannot tell ⌘Q from the close button
  (both reach `closing`, shell spike), the `applicationShouldTerminate:` hook sets `state.quitting = True` first;
  if neither hook works, closing always quits (v0 behaviour) and the status pill says "Keep Sift open to finish
  reading". There is no menu-bar agent in v1.

### 9.9 Logging

`~/Library/Logs/Sift/sift.log`, rotated 5 × 2 MB, 0600. INFO never contains queries, extracted text, full paths
or exception messages: exceptions are logged as type + `E_*` code + file id at INFO, with the message only at
DEBUG (`E_INTERNAL` details likewise). whisper native logs and ffmpeg stderr go to files in
`~/Library/Caches/Sift/tmp/` (0700), deleted after each task. `SIFT_DEV=1` logs to stderr at DEBUG. The log-scan
test (§12) also scans `tmp/` after the e2e run.

### 9.10 Startup and shutdown order (`sift.app.main`)

1. `harden_process()` (umask 077), parse args (`--browser`, `--port`, `--data-dir`), single instance.
2. Logging, settings.json, open index (migrate) and journal, `Writer.start()`, `ReaderPool`.
3. `register(state)` for pipeline, formats, media, search, organize (fixed order); `organizer.pending_recovery()`
   → notice.
4. Start uvicorn on a thread (port chosen, socket bound before the window opens).
5. Start pipeline (`services['roots']` reconcile + scheduler lanes).
6. `run_window(url)` on the main thread (blocks), or `open_browser(url)` + wait for signal.
7. Shutdown (`AppState.shutdown(reason, exit_watchdog=True)`; the `closing` hook when quitting, signals,
   `wipeAll`): publish `bye`, stop scheduler (running worker tasks are terminated and requeued **without**
   `attempts+1`, then `session.clean = 1`, §7.2), stop server, `userdata.flush()`, `Writer.flush()`/`stop()`,
   `PRAGMA wal_checkpoint(TRUNCATE)`, close DBs, release lock. Budget 5 s, then `os._exit(0)`.
   **`wipeAll`** runs the orderly shutdown with `exit_watchdog=False` (or arms its own watchdog long enough to
   cover deletion), deletes the data, and only then requests the quit, so deletion is never cut short.

---

## 10. Browser engine

### 10.1 Boot sequence

1. `app/index.html` (meta CSP from web-deploy, below) loads `app.js`.
2. `app.js` first runs the web-deploy **frame-buster**: if `window.top !== window.self` it renders "Sift can't run
   inside another page." and stops (meta CSP ignores `frame-ancestors`; the SW header is absent on first visit and
   Shift-reload). Then `detectEngine()` (`fetch('./engine.json')`; Mac server answers `mac`, the static file says
   `web`).
3. `web`: `import('./boot.js')` → `setupServiceWorker({coi:true})` (install-first boot: first visit waits ≤ 10 s
   for the verified precache, reloads once; `?coi=0` disables COOP/COEP).
4. `createEngine()` → `new WebEngine()` → spawns the leader worker via `spawnWorker('./engine/web/leader.js')`
   (blob bootstrap so the page CSP is inherited — a meta CSP does **not** govern dedicated workers loaded from a
   URL on a header-less host; the SW also adds the CSP header to worker scripts).
5. The leader requests the Web Lock (§10.4); `engineInfo()` → `applyCapabilities` → `ui/app.js` mounts views.

Meta CSP of `app/index.html` (web-deploy, verified):
`default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self'; img-src 'self' blob: data:; media-src
'self' blob:; font-src 'self'; connect-src 'self'; worker-src 'self' blob:; manifest-src 'self'; frame-src 'none';
object-src 'none'; base-uri 'none'; form-action 'none'`.
The SW adds the same policy plus `frame-ancestors 'none'` as a real header on documents and worker scripts.

### 10.2 Worker topology

> **v2.** The size of the reading and Tesseract pools follows the cores and the memory; thumbnails and page pictures for the screen
> have their own render worker; large files are hashed in a worker. One heavy model works at a time (speech, photos or PP-OCR);
> the small ones for search may stay loaded. Heavy work waits 2 s after each keystroke in the search field.

```
page (UI + WebEngine + host.js)
 └── leader worker (leader.js, module, blob-bootstrapped)   — runs only in the tab holding the Web Lock
      ├── sqlite-wasm 3.55.0 + opfs-sahpool: index.db, journal.db, thumbs.db
      ├── scheduler + writer + search (core/search_flow) + render + handlers (core/organize/models)
      ├── extract worker ×1–2 (P08)  — formats, image decode, thumbnails and page renders (OffscreenCanvas)
      ├── ocr worker ×1–2 (P09)      — tesseract.js 7 (fast eng)
      ├── ml worker (P09)            — TinyCLIP labels and image vectors (ORT wasm), only if the model is installed
      ├── speech worker (P09)        — transformers.js 4.3.2 + whisper; terminated after 300 s idle
      └── video worker (P09)         — mediabunny + WebCodecs frame sampling, frameAt
```
Nested workers are spawned with the same blob bootstrap. Web Audio (`decodeAudioData`) and SVG rasterisation are
not available in workers: the leader calls the page via `host.call('decodeAudio', {fileId|bytes})` (only within
the §7.5 budget) and `host.call('rasterizeSvg', …)`; `host.js` (P07) implements those plus `pickFolders` and
permission prompts. ML lanes (ocr, ml, speech, video) start only when `navigator.serviceWorker.controller` is
non-null (§10.6).

### 10.3 RPC wire format (`engine/rpc.js`, P00; from web-deploy)

- Request `{t:'req', id, method, params}` (params = positional args array); response `{t:'res', id, ok:true, v}` or
  `{t:'res', id, ok:false, e:{code, message, details}}`; event `{t:'evt', type, data}`; cancel `{t:'cancel', id}`.
- `createRpc(port, handlers) -> {call(method, params, {transfer, signal}), on(type, fn), emit(type, data),
  close()}`; `port` = Worker, `self` or MessagePort. Transferables passed explicitly (`ArrayBuffer`,
  `ImageBitmap`; `File` is structured-cloned).
- Same format between page ↔ leader and leader ↔ sub-workers.

### 10.4 One active tab

The leader worker requests `navigator.locks.request('sift-db-leader', {mode:'exclusive', ifAvailable:true})`.
- Granted: it opens sahpool and serves this tab.
- Not available: the tab shows only "Sift is open in another tab. [Use it here]" and no engine runs. "Use it
  here" requests the lock with `steal:true`. The old tab's lock request is aborted: its leader closes its
  databases and stops its workers, and that tab shows the same screen. The new leader opens sahpool with retries
  (backoff 250 ms → 2 s, for `web.lockStealRetrySec` = 10 s; the old tab, if frozen, may still hold the sync access
  handles); if it still fails: "Close the other Sift tab, then [Try again]".
- `pagehide`: the leader resets running tasks (§7.2 orderly stop) and releases the lock.
There is no BroadcastChannel forwarding and no follower mode (decision 24).

### 10.5 File access

- **Chromium**: `showDirectoryPicker({mode:'read', id:'sift'})` (read-only; Rename/Move/Trash call
  `requestPermission({mode:'readwrite'})` on the page inside the click of each Apply, and Sift never asks for
  persistent readwrite, §10.9). Handles stored in IndexedDB `sift/handles`. On start: `queryPermission`; `prompt` →
  root `needs_permission` + Reconnect banner; `NotFoundError` on the root handle → `needs_permission` with
  "Reconnect" re-picking the folder (§7.6). Walk with `entries()` (2.2–2.5 s for 20k files), skipping
  exclusions (`core/exclusions.js`), stopping at `web.maxFiles` (§3.9). File reads via `handle.getFile()` per task.
  The picker refuses some system-sensitive folders (home; on some versions Desktop/Documents/Downloads): P07
  records which ones the pinned Chromium refuses in week 1 (R16); `pickFolders` reports a refusal as
  `E_PERMISSION` with `details.reason: 'refused'` and the UI shows the §3.9 state. Chromium refuses every folder
  under `~/Library`, so iCloud Drive cannot be a browser root (use the Mac app).
- **Safari/Firefox (snapshot)**: `<input type=file webkitdirectory multiple>` or folder drop
  (`DataTransferItem.webkitGetAsEntry`). The `File` objects live only in this page session (kept in a Map
  `rootId → Map<relPath, File>` in the page and forwarded to the leader). Index rows, text and thumbnails persist
  in OPFS; contents are not copied (§2 decision 15). After reload, tasks needing content are `blocked
  'needs_redrop'` (§7.2) and previews of originals say "Drop the folder again". Re-drop diffs by `(relPath,
  size, lastModified)` and requeues them.
- Drag-and-drop of individual files (not folders) creates a snapshot root named "Dropped files <date>".

### 10.6 Service worker (`sw.js`, P07; from web-deploy)

- Classic SW, scope `/file-organize/app/`. `importScripts('./precache-manifest.js')` (generated: `{version,
  files:[{url, sha256, bytes, lazy}]}`).
- Install: fetch every non-lazy precache entry with `cache:'reload'` (or `cache:'no-store'`, equivalent for
  bypassing the HTTP cache), verify SHA-256, put in
  `sift-shell-<version>`; any mismatch fails the install. Lazy app code (pdf.js, tesseract core/lang, the ORT
  simd-threaded wasm, mediabunny, hljs grammars) is cached on first use, verified.
- Fetch: same-origin GET only; cache-first for the shell. **Models** (`/file-organize/app/models/…`): a request
  that hits `sift-models-v1` is answered from the cache **whatever its headers** (transformers.js loads through
  this path); a cache miss is fetched from the network **only** if the request carries `X-Sift-Model-Download: 1`
  (set only by the P09 fetcher), otherwise the SW answers 403. The SW adds COOP `same-origin`, COEP
  `require-corp` (unless `?coi=0`), CORP, and the CSP header to documents and worker scripts.
- Update: new SW installs in the background, waits; page shows "A new version of Sift is ready. [Reload]"; on click
  → `postMessage('skipWaiting')` to the waiting SW, all tabs reload (`controllerchange`). Deferred while a batch
  is applying.
- The page CSP blocks third-party requests from the page and from blob-bootstrapped workers; the SW returns
  `Response.error()` for any cross-origin request it sees. **Library workers created from a URL** (tesseract's
  worker, ORT/emscripten pthread workers) are covered only by the SW's CSP header, so **ML lanes start only when
  `navigator.serviceWorker.controller` is non-null**; otherwise Activity shows "reload to enable" (§3.9). The
  network audit also runs once with the SW bypassed (§12.1).

### 10.7 Models in the browser

> **v2.** One exception to "only on explicit click": `potion-base-8M` (`auto`, 8 MB) is fetched from this site after the first folder
> is added. The rest is downloaded when the user switches it on:
>
> | Model | For | Licence | Size | Offered |
> |---|---|---|---|---|
> | potion-base-8M | meaning search | MIT | 7.9 MB | built in |
> | tinyclip-39m | photo search and labels | MIT | 88.4 MB | Welcome switch |
> | moonshine-base + silero-vad | English speech | MIT | 89.2 MB | Welcome switch |
> | whisper-base | speech in other languages | MIT | 97.8 MB | Settings, Helpers |
> | ppocr-v5 | better text in photos | Apache-2.0 | 13.3 MB | Settings, Helpers |
> | whisper-tiny.en | the v1 speech model | MIT | 43.5 MB | only listed while installed |

- Download only on explicit click: `downloadModels(ids)` → leader → P09 fetcher: for each file, `fetch(url,
  {headers: {'X-Sift-Model-Download':'1'}})` from `./models/<id>/<name>`, stream-hash SHA-256, compare, `cache.put`
  into `sift-models-v1`; on mismatch delete and `E_HASH_MISMATCH`. `navigator.storage.persist()` requested first.
  The lazy ORT wasm is fetched (and verified by the SW) in the same flow so the shown size is the true total.
- **Every load re-verifies**: before a model is used in a session, P09 re-hashes its cached files (≈ 0.2 s for
  44 MB) because other same-origin pages could have replaced them (§10.9); a mismatch deletes the entry and the
  model state becomes `absent`.
- transformers.js 4.3.2, the configuration measured in web-speech:
  ```js
  env.allowLocalModels = false; env.allowRemoteModels = true;
  env.remoteHost = new URL('./', APP_BASE_URL).href;   // https://<origin>/file-organize/app/ — our own origin
  env.remotePathTemplate = 'models/{model}/';
  env.useBrowserCache = false;                           // the SW serves sift-models-v1; no second cache
  env.useWasmCache = false;
  env.backends.onnx.wasm.wasmPaths = { mjs: APP_BASE_URL + 'vendor/transformers/ort-wasm-simd-threaded.mjs',
                                       wasm: APP_BASE_URL + 'vendor/transformers/ort-wasm-simd-threaded.wasm' };
  env.backends.onnx.wasm.numThreads = self.crossOriginIsolated ? 4 : 1;
  ```
  (`APP_BASE_URL` is computed from `import.meta.url` of the module, never `self.location`, which is a blob: URL in
  bootstrapped workers.) `localModelPath` is never used (4.3.2 breaks with an absolute URL and double-fetches
  with a relative one). P09 tests model loading with the network fully blocked after download.
- tesseract.js 7: `workerPath`, `corePath`, `langPath` all under `./vendor/tesseract/`; `workerBlobURL:false`;
  `cacheMethod:'none'` (the SW caches); never the jsDelivr defaults.

### 10.8 Storage durability

- On first root, `navigator.storage.persist()`; the storage chip reflects `persisted()`.
- Quota checks before downloads and every 60 s (`storage` event); at > 80% usage a banner.
- **User data survives index loss**: the leader rewrites the `userdata` row of `journal.db` (FULL sync) 5 s after
  any tag/favorite/saved/dismiss change; a corrupt or rebuilt `index.db` is re-populated from it (§5.4).
- **Eviction removes everything of the origin at once** (OPFS and IndexedDB together), so it cannot be detected
  from inside. Instead: (a) Safari users are told up front (Welcome) that data is kept only 7 days after the last
  visit; (b) export reminders (§3.9); (c) **auto backup file** (Chromium, `backup.autoExport`, opt-in in
  Settings → Privacy): the user picks a file once with `showSaveFilePicker({suggestedName:'Sift tags.sift.json'})`;
  Sift rewrites it with `createWritable()` `web.autoBackupDebounceSec` (60 s) after user-data changes while
  readwrite permission on that file handle is granted (else a banner asks to re-confirm); (d) the Welcome sheet
  always offers "Restore tags from a backup file…", and when a picked root contains `_Sift Trash/journal/`
  Sift offers "Restore from _Sift Trash" (§11.8).

### 10.9 Shared origin (the GitHub Pages address)

The app runs at `https://faarisaahmed.github.io/file-organize/app/`; the browser's security boundary is the
**origin** `https://faarisaahmed.github.io`, which also serves the account owner's other Pages sites (≥ 10 at
review time, some loading CDN scripts). Script on any page of that origin can read OPFS, IndexedDB and Cache
Storage, replace caches, and unregister or shadow Sift's service worker. CSP and the network audit do not protect
against that. v1 therefore (decision 27):
- stores nothing outside the Sift-named stores (`/sift` OPFS, `sift` IndexedDB, `sift-*` caches, `sift.*`
  localStorage) and wipes only those (§5.5);
- never requests persistent readwrite access to user folders (readwrite is requested per Apply; read access to
  folders may persist at the browser's discretion);
- re-verifies model hashes on every load (§10.7) and shell files on SW install;
- states the risk in plain words in `privacy.html` and in Settings → Privacy ("This site's address is shared
  with other projects by the same author. If you don't trust those pages, use the Mac app or a Sift build on its
  own address.");
- asks the user (§16.3 Q5) whether to serve the app from a dedicated origin (a separate GitHub account/org
  `<name>.github.io` or a custom domain on Pages), keeping this URL as a landing page that links there. Moving
  needs no code change beyond `tools/build-site.mjs --base`.

---
## 11. Organize

### 11.1 Tags, favorites, saved searches (virtual; never touch files)

- Tags: 1–40 characters after trim and NFC, no leading `#`, no `"`, no control characters, case-insensitive unique
  (`COLLATE NOCASE`), display case of first creation. `tagFiles` writes `file_tags`, then updates `doc_text.tags`
  (space-joined) so tags are also searchable as words. No colours, no hierarchy. A tag with 0 files is deleted.
  `tagFiles` and `setFavorite` skip unknown ids silently; `tagFiles` never leaves a tag with 0 files (no tag is
  created when none of the ids exists).
  Every tag/favorite/saved/dismiss change schedules the `userdata` snapshot (§5.2, 5 s debounce).
- Favorite = star; `is:favorite`; ranking ×1.3.
- Saved searches store the raw query; re-parsed on every run (natural dates stay relative). ☆ / ⌘S opens a name
  popover prefilled with the query text minus filters.
- **Tag suggestions** (`core.categories.suggest_tags`, shown in the preview as one-click chips, max 3, both
  engines, `FileDetail.suggestedTags`), in this order, skipping names already tagged or dismissed:
  1. labels with confidence ≥ 0.6 whose `labels.json` entry has `suggestTag` (§6.10.4);
  2. category rules (work without labels, so also in the public browser build): cats bit receipt → `receipts`,
     screenshot → `screenshots`, scan → `scans`, recording → `recordings`;
  3. folder rule: a tag carried by ≥ 50% (`labels.folderTagShare`) of the other files in the same folder, when
     that folder has ≥ 2 such files (`labels.folderTagMinFiles`).
  × on a suggestion calls `dismissLabel(id, name)` (stored as `file_labels` row `source='rule'`, `dismissed=1`,
  `confidence 0` for rule/folder suggestions).

### 11.2 Collections

Not a separate concept (decision 2): a tag is a collection; Home shows tags with counts.

### 11.3 Automatic categories (`files.cats` bitmask, `core/categories.py`)

Inputs are exactly the `file`, `labels`, `doc` fields listed for `compute_cats` in §6.8; recomputed by
`set_flags` after every stage.

| Bit | `is:` | Rule |
|---|---|---|
| 1 | `screenshot` | image and (name matches `^(Screen ?Shot|Screenshot|Screenshot_|Capture d’écran|Bildschirmfoto|Schermafbeelding|CleanShot) ` (or `Screenshot_\d`) or (PNG, `camera` null, width/height equal to a common display size ×1/×2/×3) or label `screenshot` ≥ 0.6) |
| 2 | `photo` | image with `camera` or `taken_at`, and not bit 1 |
| 4 | `scan` | pdf with no text layer (`has_text_layer` false) and OCR text, or image with label `document` ≥ 0.6 and `ocr_len` ≥ 200, or name matches `^(scan|Scan|SCAN|Scanned)` |
| 8 | `receipt` | label `receipt` ≥ 0.6, or (bit 4 or bit 2) and `ocr_text_head` matches ≥ 2 of `total`, `subtotal`, `tax|vat|iva`, `cash|card|visa|mastercard`, a currency amount `\d+[.,]\d{2}` |
| 16 | `recording` | audio and (`transcript_words` ≥ 20, or name matches `^(New Recording|Recording|Voice Memo|REC)`, or ext in `m4a amr 3gp opus` with `audio_tags = 0`) |
| 32 | `music` | MIDI (never `recording`), audio with `audio_tags = 1`, or duration 60–900 s with `transcript_words` < 20 and the speech task done |
| 64 | `screen-recording` | video and (name matches `^(Screen Recording|Bildschirmaufnahme|Enregistrement de l’écran)` or `video_ocr_ratio` ≥ 0.5) |

`video_ocr_ratio` (`core/derive`, both ports) is covered time: the union of the video's OCR segments'
`[t_start, t_end]` intervals (the video stages write one segment per tracked line; `t_end` missing → `t_start + 1`
s), divided by `min(duration, limits.videoMaxSamples)` seconds (the union's span when the duration is unknown),
clamped to [0, 1]. Text that stays on screen for most of a recording therefore gives a ratio near 1.

Category words are written into `doc_text.labels` by `set_flags` (§6.6) so plain words find them.

### 11.4 Duplicates

Exact duplicates only: `content_hash` (SHA-256) shared by ≥ 2 rows with `status='ok'`, **excluding pairs that
are the same physical file** (same root volume UUID and inode on the Mac; overlapping roots cannot exist, §7.6).
The `hash` stage runs only for size collisions. `is:duplicate` lists them; Home shows "Duplicates N files (size)"
counting all but one per group.
- `{op:'dedupe', keepId}`: trash every other file of `keepId`'s group.
- `{op:'dedupe', strategy:'oldest'|'newest'|'notDownloads'}`: one plan over every group; per group keep the
  oldest / newest `best_date` file, or the first file whose path has no `Downloads` component (ties → oldest).
- The plan **unions the tags and star** of the trashed copies onto the kept file and shows it in each item's
  `note`; the executor copies each copy's tags and star onto the kept file right after **that** copy is trashed
  (index writes only, no file op). When every copy is trashed the result is the full union; copies that were
  skipped keep theirs and add nothing. Undo restores the copies' rows with their own tags and leaves the union on
  the kept file.
- **Before trashing each copy** the executor re-hashes both the kept file and the copy with full SHA-256
  (677 MB/s); if they differ, or the kept file is missing, the item is `skipped` (`E_FILE_CHANGED`).
- Browser files > 256 MB get no content hash and are never offered for dedupe.

### 11.5 Smart titles and rename suggestions

> **2026-12-22, decided by the user:** files are always shown under their own names; smart titles are for searching only, and a new name is
> suggested only when asked for (V2-PLAN.md section 11, "No forced renaming").

> **v2.** A title never holds a secret: a line with a password, PIN, card number, IBAN or the like gives only its label ("Wi-Fi
> password card"). Photo titles have the day, suggested file names also the time.

- `is_junk(name)`: stem matches (case-insensitive) `^(IMG|DSC|DSCN|DSCF|PXL|MVIMG|VID|MOV|GOPR|DJI|P\d{3,})[_-]?\d{3,}`,
  `^(Screen ?Shot|Screenshot|Screen Recording) \d{4}-\d{2}-\d{2}`, `^Screenshot_\d{8}[-_]\d{6}`,
  `^CleanShot \d{4}-\d{2}-\d{2}`, `^WhatsApp (Image|Video|Audio) \d{4}-\d{2}-\d{2} at `, `^(PHOTO|VIDEO|AUDIO)-\d{4}-\d{2}-\d{2}-`,
  `^GMT\d{8}-\d{6}_Recording`, `^(Untitled|untitled|Document|Unbenannt|Sans titre)( ?\d+)?$`,
  `^(New Recording|Recording)( \d+)?$`, `^(scan|Scan)[_ -]?\d*$`, `^[0-9a-f]{8}-[0-9a-f]{4}-`, `^\d{6,}$`,
  `^(download|file|image|photo|video|audio|doc|document)\d*( ?\(\d+\))?$`, `^(final|draft|copy|new)([ _-]?(v?\d+|final|copy))*$`.
- `smart_title(file, doc, segments, labels, tz)` (first that yields 3–80 chars after cleanup; whitespace
  collapsed; trailing punctuation removed; Title Case not applied):
  1. `file.embedded_title`, unless it is itself junk or equals the stem;
  2. code: the first `'symbol'` segment in line order → `"parse_invoice (Python)"`;
  3. document: first non-empty line of content with ≥ 3 words;
  4. image: the OCR line with the largest box area that reads like words, i.e. not OCR noise from a
     photo's shapes (`readable` in both ports; screenshot: the top-most such line);
  5. audio/video: first transcript sentence of ≥ 4 words (cut at 60 chars on a word boundary + `…`);
  6. labels: top 2 labels ≥ 0.6 joined (`"dog, beach"`);
  7. **media metadata title (never None for image/audio/video)**: image `"Photo · 3 Mar 2024 · iPhone 13"`
     (`"Screenshot · …"` for cats bit 1; camera part omitted when null), audio `"Recording · 2 min · 5 Jun 2024"`
     (`"Audio"` when not a recording), video `"Video · 0:41 · 2 Jun 2024"` — date = `best_date` in `tz`, English
     month abbreviations;
  else None. Shown (in quotes) only when `junk_name`; always indexed via `doc_text.title`.
- `suggest_name(file, smart_title, tz)`: only for junk names; `"{YYYY-MM-DD} {title}.{ext}"` with `best_date` in
  `tz`; when the title came from rule 7 the date is not repeated (`"2024-03-03 Photo 14.02 iPhone 13.jpg"`); title
  sanitized (`sanitize`: strip `/ : \0`, control chars, leading dots, `·` → space; collapse spaces; ≤ 120 chars
  stem, ≤ 255 UTF-8 bytes total, extension kept lower-case as is). None only if no smart title.

### 11.6 Plan → preview → apply

`planOrganize(req)` requests:
```js
{op:'rename', items:[{id, newName}]}                   // newName validated by sanitize(); empty → skip
{op:'move',   ids, dest:{path} | {rootId, rel}, template?:'{yyyy}/{mm}' | '{yyyy}' | null}
{op:'trash',  ids}
{op:'dedupe', keepId} | {op:'dedupe', strategy:'oldest'|'newest'|'notDownloads'}   // §11.4
{op:'undo',   batchId}                                 // §11.8
```
Planning (pure, no writes to user files):
1. Load rows; refuse rows with `status <> 'ok'` (item `skip`, reason `missing`/`offline`), > 5,000 ops →
   `E_PLAN_TOO_BIG`. Folders, bundles and symlinks are skipped with reason "folders and links can't be organized
   yet"; dataless sources (iCloud, not downloaded) are skipped at plan time and again at apply (preflight, step a).
2. Compute destinations: rename = same folder + new name; move = dest folder + optional template
   (`expand_template` with `best_date`); trash = none (Mac Trash / browser `_Sift Trash/<batchId>/<rel_path>`).
   Mac: a destination on another volume than the source → item `skip`, reason `different drive: not supported
   yet` (decision 25); a source on a volume where `trash_supported` is false → trash items `skip` with warning
   `no_trash`.
3. Conflicts: compare `name_key` (casefold+NFC; the browser always assumes a case-insensitive filesystem; Mac
   records `case_sensitive` per volume via `pathconf(_PC_CASE_SENSITIVE)`) against existing names in the destination
   folder (from disk listing at plan time; Mac: also the index, except rows already `missing`) and other ops in the plan →
   ` (2)`, ` (3)` … suffix (`status:'renamed'`). The file's own name counts as taken, except in a case-only rename.
   Same source and destination → `skip`. Case-only rename → two ops (`temp_path`).
4. Warnings (shown in the preview): `in_cloud` (iCloud Drive folder: may download), `outside_root` (Mac move
   destination not indexed or excluded: "These files will leave Sift's search until you add that folder; their
   tags are kept and come back when you do", §5.6), `large` (> 1,000 files), `names_only` (private files
   involved), `no_trash` (volume without a Trash: those files are skipped).
5. `planHash` = hex SHA-256 of canonical JSON (`JSON.stringify` with sorted keys, no spaces) of
   `{op, items:[{seq, id, kind, src, dst, pre}]}` over the ops that will run (Mac `mkdir` ops included, items
   skipped at plan time excluded), where `pre` = `{size, mtime, inode?, volumeUuid?, quickHash}` (undo: `pre` =
   the original op's `post_json`, §11.8). `pre` (and the journal's `pre_json`) may also carry `keep:{id, path,
   contentHash}` (dedupe: the kept file) and `undoOf:{batch, seq}` (undo: the op being undone). The plan is stored in memory (Mac) / leader memory
   (browser) for 30 min (`planTtlSec`); `planId` = ULID.

`applyPlan(planId, planHash)`: refuses unknown/expired plans or hash mismatch (`E_PLAN_STALE`), refuses while another
batch is applying (`E_CONFLICT`). Then:
1. Insert `batches` (state `applying`) and all `ops` (state `pending`) in one FULL-sync transaction (Mac) / one
   journal transaction (browser) **before any file is touched**. Browser also writes
   `_Sift Trash/journal/<batchId>.json` (ops + planned paths) into the root.
2. For each op in `seq` order:
   a. preflight (`lstat`/`getFile`; Mac via `sift.fsutil`): size and mtime (and inode, Mac) equal to `pre`, not
      dataless; else op `skipped` (`E_FILE_CHANGED` / `E_DATALESS`);
   b. **decide the exact final name now**: re-list the destination name keys and pick `dst` or the next free
      ` (n)` suffix; write `result_path` = that exact path together with `state='intent'` and commit (FULL
      sync) — Mac trash: `result_path` stays NULL until step d;
   c. execute with no-overwrite semantics (§11.7). Mac `renamex_np(…, RENAME_EXCL)` returning `EEXIST` → back to
      b with the next suffix (up to ` (99)`, then `failed`); browser probe-then-move likewise;
   d. capture `post_json` = `{size, mtime, inode, volumeUuid}` (browser `{size, lastModified}`) of the file at
      `result_path` (Mac trash: `result_path` = the URL `trashItemAtURL` returned), set `done` with both;
   e. update the index row: rename/move → `repo.move_file_row(id, root, rel, path)` (a `missing` row at that path is deleted
      first; its tags wait in `import.pending`, matched by content only); **trash → the row is kept**
      with `status='trashed'`, `path = result_path`, `rel_path = '_Sift Trash/<batchId>/<orig rel_path>'`
      (unique per batch on both engines); emit `batch`.
   Moves to an `outside_root` destination: the moved files' user data is copied to `import.pending`
   (`origin:'organize'`, never expires, §5.6) and their rows are deleted after the op.
3. Batch `done` (or `partial` if anything skipped/failed). Undo toast offered.

Trashed rows are hidden from every query (`status IN ('ok','offline')` default, §8.1) and purged when their batch
is pruned (90 days), when `emptySiftTrash` removes that batch folder (browser), or when the Mac finds the Trash
item gone while planning an undo.

### 11.7 Execution primitives

| Primitive | Mac (P06, `organize/fsops.py`) | Browser (P10, `organize/fsa-ops.js`) |
|---|---|---|
| rename / move (same volume) | `renamex_np(src, result_path, RENAME_EXCL)` via ctypes (`libSystem`), parent dirs created with `os.makedirs(exist_ok=True)` (journaled `mkdir` op, never a PlanItem) | missing folders are created inside the op that needs them (never journaled as `mkdir`); probe destination with `getFileHandle(name)` (must throw NotFoundError), then `fileHandle.move(destDirHandle, name)` (Chromium; R2: if `move()` overwrites, move to a unique temp name first, re-probe, final move; the residual time-of-check race is listed in the preview footnote) |
| case-only rename | `src → .<name>.sift-<seq:04d>` (EXCL) → final (EXCL) | same two steps via `.<name>.sift-<batch6>-<seq>.tmp` (`batch6` = last 6 characters of the batch id; also the R2 temp name) |
| cross-volume move (Mac) | **refused at planning in v1** (decision 25) | not offered (single root) |
| trash | `NSFileManager trashItemAtURL` → `result_path` = returned URL; failure → op `failed`, file untouched | move to `_Sift Trash/<batchId>/<rel_path>` |
| restore (undo trash; op/PlanItem kind `restore`, `displaySrc` 'Trash') | `renamex_np(result_path, original, EXCL)` (suffix on conflict) | move back from `_Sift Trash` |

Nothing in Sift unlinks a user file. The only unlinks are of Sift's own temp names and, on explicit typed
confirmation, `_Sift Trash/<batch>` folders (`emptySiftTrash`). `tools/lint_mutations.py` (§12) enforces this.

### 11.8 Journal, undo and recovery

- Undo = `planOrganize({op:'undo', batchId})`: inverse ops in reverse order (`rename`/`move`: result_path → src;
  `trash`: restore), previewed like any plan. **Each item's `pre` is the original op's `post_json`**, so preflight
  checks the file Sift left at `result_path`, not whatever is there now: a mismatch (moved away, replaced, edited)
  makes the item `skip` with note "changed since, will not be undone". A restored trash item gets its old row back
  in place (`repo.move_file_row(id, …, status='ok')`), with tags, star and extracted text. The undo batch has
  `undo_of` set; the original becomes `undone`. Undo of an undo is allowed (redo). Undo of a batch that is already
  undone → `E_BAD_REQUEST` "This was already undone" (no `details.reason`). Same for `recoverBatch(id, 'undo')`.
- History keeps 90 days (`history.keepDays`); older batches are pruned from the journal (`undo_of` references are
  set NULL by the foreign key, so pruning never fails; the files are untouched).
- **Recovery** at startup (Mac) / leader start (browser): any batch in `applying` → notice
  `organize_interrupted` (`data:{batchId, done, total, failed, needsAttention}`, §6.1). An op in `intent` is resolved **by identity, never by
  existence alone**:
  - Mac: if a file at `result_path` has `(volume_uuid, inode, size)` equal to `pre_json` and `src` is gone →
    `done` (capture `post_json`); if `src` still has that identity → `pending`; trash ops with NULL `result_path`:
    search `~/.Trash` and `/Volumes/<vol>/.Trashes/<uid>` (top level) for the inode → `done` with that path, else
    `failed` (needs the user; listed in the dialog);
  - browser: compare `(size, lastModified)` of the file at `result_path` / `src` with `pre_json`;
  - case-only temp present → finish or roll back to `src`.
  Then the user chooses (dialog §3.7): `recoverBatch(id, 'undo'|'finish'|'leave')` → plan → preview → apply.
- Browser eviction: "Restore from _Sift Trash" reads `_Sift Trash/journal/*.json` + batch folders even when OPFS
  is empty.

### 11.9 Rules

No rule engine in v1 (decision 3).

---

## 12. Privacy guarantees: enforcement and tests

| # | Promise (as shown to users) | Enforcement | Automated test |
|---|---|---|---|
| G1 | "Your files never leave your device." | Mac: server binds 127.0.0.1; `SocketGuard` (P00, `sift/net.py`, below) patches `socket.socket.connect`/`create_connection`/`getaddrinfo` in the main process to refuse every non-loopback destination unless inside `allow_network(purpose, host_rule)` (used only by the model downloader); workers run under a no-network sandbox profile where R15 proved it (per-lane status shown); **every ffmpeg/ffprobe call goes through `sift.ffmpeg` with `-protocol_whitelist file,pipe`** (no `-enable_drefs`; `-safe 1` is always passed to ffprobe and to ffmpeg only with the concat demuxer, since ffmpeg 7/8 reject it for other inputs), so HLS playlists, ffconcat files and mov external references inside user files cannot open URLs even in an unsandboxed lane; extractors never fetch external resources (HTML/SVG/Office external images are ignored). Browser: CSP `connect-src 'self'`; SW rejects cross-origin; ML lanes only under the SW (§10.6); no third-party URL in the build. The Mac Privacy pane says "Python network attempts" (SocketGuard sees only Python sockets), not "all network" | `tests/py/server/test_net_fs_ffmpeg.py` (SocketGuard, `sift.ffmpeg` args); `tests/py/formats/test_no_fetch.py` (P03: fixtures `net/clip.mp4` = HLS playlist and `net/list.ffconcat` pointing at a local listener, `net/remote.svg` and `net/remote.pptx` with external image links; meta, text and render must cause **zero** listener hits); `tests/audit/network-audit.mjs` (§12.1); `tools/scan_external_urls.mjs` on `dist/`; `lint_mutations.py` fails on any `ffmpeg`/`ffprobe` subprocess outside `sift/ffmpeg.py` |
| G2 | "No account, no tracking." | no analytics/telemetry code; no third-party fonts/CDNs; `Referrer-Policy: no-referrer` | URL scan + network audit |
| G3 | "Nothing is moved, renamed or deleted unless you say so, and you can undo it." | only `mac/sift/organize/` and `site/app/engine/web/organize/` may call file-mutating APIs on user files; plan/preview/hash; journal | `tools/lint_mutations.py` (P15; forbids `os.remove os.unlink os.rmdir shutil.rmtree shutil.move os.rename os.replace pathlib unlink/rename/replace/rmdir`, `removeEntry`, `.move(`, `createWritable` outside those dirs; allowlist for Sift-owned writes: `mac/sift/pipeline/workers.py`, `scheduler.py`, `sandbox_exec.py`, `mac/sift/media/downloader.py`, `models.py`, `mac/sift/search/userdata.py`, `mac/sift/rpc/privacy.py`, the thumbnail helper in `mac/sift/paths.py` (Sift's own data/cache/tmp paths), the browser auto-backup `createWritable` in `site/app/engine/web/storage.js`, and the organize writes); fault-injection tests §14.5 |
| G4 | "Deletes go to the Trash." | Mac `trashItemAtURL`; browser `_Sift Trash` | organize tests assert files are in Trash / `_Sift Trash` and restorable |
| G5 | "Downloads happen only when you click, from fixed, verified versions." | models only via `downloadModels`; pinned URLs + size + SHA-256 (the integrity guarantee); Mac redirects only to HTTPS hosts under `.hf.co` / `.huggingface.co`, ≤ 3 hops, every host logged; browser SW fetches model files from the network only with the download header; models re-verified on every load (browser) | `tests/py/media/test_downloader.py` (hash mismatch, size mismatch, redirect to a non-HF host refused, > 3 redirects refused, `us.aws.cdn.hf.co`-style host accepted, cancel/resume); live smoke download (non-gating, `live-audit.yml`); network audit asserts **zero** model requests during a full session without clicking Download, and exactly the pinned files after clicking |
| G6 | "Private files stay private." | names-only defaults (§7.7), PRIVATE KEY drop, symlinks never followed, logs without content, `secure_delete=ON`, 0600/0700 permissions, index excluded from Time Machine | `tests/py/pipeline/test_exclusions.py` (incl. a symlink to a fixture `.ssh/id_ed25519` and a symlink loop), file/dir permissions in `tests/py/server/test_security.py` and `tests/py/db/test_migrate.py`, log-scan test (no fixture text in `~/Library/Logs/Sift` or `Caches/Sift/tmp`) |
| G7 | "Other apps and websites can't read your index." (**Mac only**; the browser version states the shared-origin caveat instead, §10.9) | Guard (Host/Origin/Sec-Fetch-Site/cookie/token), random port, no CORS | `tests/py/server/test_security.py` (lifted: DNS rebinding, cross-origin fetch, `<img>` probes, missing token, other local user) and `tests/audit/test_routes.py` |
| G8 | "Opening a file can't run it inside Sift." | browser "Open copy" allowlist (§3.13), Mac `/media` allowlist + sandbox CSP (§9.5), SVG only rasterised | `tests/web/ui/main-open-copy.spec.mjs` (P11: opening hostile `.html`/`.svg`/`.xml` fixtures downloads them and creates no same-origin document); `test_security.py` media cases |

`SocketGuard` lives in `mac/sift/net.py` (P00): `install()`, `allow_network(purpose:str, host_rule:dict)`
context manager (rule shape = `models-mac.json` `allowedHosts`) that records every host to `net_log`,
`blocked_count()`. It is installed in `sift.app.main` before anything
imports a networking library.

### 12.1 Network audit (CI; `tests/audit/network-audit.mjs`, P15)

Playwright 1.57.0 (Chromium gating; Firefox and WebKit informative) loads the built `dist/` from
`tools/dev-server.mjs` on `127.0.0.1:<random>` with a request log covering page, workers, SW
(`context.on('request')` + `serviceWorker` routes) and a catch-all route that **aborts** any request not to the
test origin and records it. Session: landing → app → add the fixture folder (FS Access via a test-only
`showDirectoryPicker` shim that returns an OPFS directory populated with fixtures) → wait for indexing → 20
searches → preview of every kind → tag, rename, undo → export → reload offline (`context.setOffline(true)`) and
search again. A second run repeats the session with the service worker bypassed (`serviceWorkers:'block'`) to
prove the ML lanes stay off and nothing else leaks. Assertions: 0 requests outside the origin; 0 requests to
`/app/models/` before clicking Download; after clicking Download (speech), exactly the 7 pinned files (plus the
lazy ORT wasm under `/app/vendor/`); offline session works. The OPFS-backed picker shim is used **only** for this
audit; organize safety tests use a real directory (§14.5). **Negative controls**: the
same harness run against a page that embeds a third-party image, a worker `fetch('https://example.com')`, and a
model request without the header must each be detected (so the audit can't silently pass). A `live-audit.yml` job
runs the same audit against the deployed Pages URL weekly and after each deploy.

### 12.2 Mac app checks

- `tests/e2e/test_offline.py` (P13, wave 2): run the full Mac indexing of the fixtures with `SocketGuard` in strict
  mode (any non-loopback connect raises) and assert success with models pre-placed.
- `tests/py/pipeline/test_sandbox.py` (P02): every lane started through the real wrapper cannot open a TCP
  connection to 1.1.1.1:443 (expects `EPERM`) and can still do its work (§7.3, R15).

---

## 13. Dependencies, vendoring, setup, launcher, CI and Pages

### 13.1 Pinned dependencies

**Python** (`requirements.txt`, P00; each pin was verified on Python 3.10.13 / macOS 13.5.2 arm64 in some spike,
wheels only, but the **union was never installed together**: P00's first step installs `requirements.txt` +
`requirements-dev.txt` into a fresh 3.10.13 venv with `--only-binary :all:`, runs every lifted spike self-test
(shell security tests, the query parser tests, formats `run_all.py`, the Vision self-test, speech
`prove_offline.py`) and only then commits; a pin that conflicts is changed in this section by P00 with the
reason):
```
# server and window (shell spike)
starlette==1.7.0
uvicorn==0.54.0
anyio==4.16.0
h11==0.16.0
click==8.5.1
idna==3.22
exceptiongroup==1.3.2
typing_extensions==4.16.0
pywebview==6.2.1
bottle==0.13.5
proxy_tools==0.1.0
watchdog==6.0.0
pyobjc-core==12.2.2
pyobjc-framework-Cocoa==12.2.2
pyobjc-framework-Quartz==12.2.2
pyobjc-framework-Security==12.2.2
pyobjc-framework-UniformTypeIdentifiers==12.2.2
pyobjc-framework-WebKit==12.2.2
pyobjc-framework-QuickLookThumbnailing==12.2.2
pyobjc-framework-Vision==12.2.2
pyobjc-framework-CoreML==12.2.2
# formats (formats spike: 102/102 samples)
filetype==1.2.0
chardet==7.7.0
charset-normalizer==3.5.3
pypdfium2==5.15.2
pypdf==7.4.2
pillow==12.3.0
pillow_heif==1.8.1
mutagen==1.48.1
selectolax==1.0.2
olefile==0.47
xlrd==2.0.2
striprtf==0.0.35
cramjam==2.11.0
Pygments==2.21.0
# speech (speech spike)
pywhispercpp==1.5.1
onnxruntime==1.23.2
numpy==2.2.6
```
(`tokenizers`/`safetensors` for semantic search and `Send2Trash` are not in v1.)
Transitive pins (requests, tqdm, platformdirs from pywhispercpp; onnxruntime's deps) are resolved once by P00 (step
1) with `pip-compile --generate-hashes` into `requirements.lock.txt`, which install uses with `--require-hashes
--only-binary :all:`. Licence notes: `mutagen` is GPL-2.0-or-later and `pillow_heif` bundles LGPL/GPL codecs; both
are used unmodified. The Mac app does not redistribute them (the user's own venv); the Windows program contains them, so
the GPL applies to passing it on — recorded in `LICENSES/THIRD_PARTY.md`. ffmpeg/ffprobe: Homebrew (`/opt/homebrew/bin`), not bundled.

**npm** (`package.json`, P00; exact versions, `npm ci`; nothing from npm runs in the shipped app except the vendored
files):

| Package | Version | Used for | Shipped files (via vendor.mjs) |
|---|---|---|---|
| `@sqlite.org/sqlite-wasm` | 3.55.0-build1 | browser DB | `vendor/sqlite/` (sqlite3.mjs, sqlite3.wasm, opfs-sahpool) |
| `pdfjs-dist` | 6.5.438 | PDF text + page render | `vendor/pdfjs/` (pdf.min.mjs, worker, cmaps, standard_fonts, wasm, iccs) |
| `music-metadata` | 13.6.2 | audio tags (bundled with esbuild) | `vendor/music-metadata.js` |
| `mp4box` | 2.6.0 | MP4/MOV metadata | `vendor/mp4box.js` |
| `postal-mime` | 4.2.1 | email | `vendor/postal-mime.js` |
| `entities` | 8.1.0 | HTML entities | `vendor/entities.js` |
| `fflate` | 0.8.4 | inflate fallback | `vendor/fflate.js` |
| `highlight.js` / `@highlightjs/cdn-assets` | 11.13.0 | code preview (both engines) | `site/app/lib/hljs/` (committed) |
| `exifr` | 7.1.3 | EXIF | `vendor/exifr.js` |
| `libheif-js` | 1.23.7 | HEIC decode (browser) | `vendor/libheif/` |
| `utif` | 3.1.0 | TIFF decode | `vendor/utif.js` |
| `tesseract.js` / `tesseract.js-core` | 7.0.0 / 7.0.0 | OCR | `vendor/tesseract/` (worker, cores simd/relaxedsimd, lang/eng.traineddata.gz) |
| `mediabunny` | 1.66.8 | video demux + WebCodecs | `vendor/mediabunny.min.mjs` |
| `@huggingface/transformers` | 4.3.2 | whisper, TinyCLIP | `vendor/transformers/` (+ its pinned `onnxruntime-web@1.31.0-dev.20260914-8d85527a0` **`ort-wasm-simd-threaded.{mjs,wasm}`** only; no asyncify/jspi builds) |
| `esbuild` | 0.28.2 | vendoring bundles (dev only) | — |
| `js-yaml` | 5.6.1 | build_languages (dev only) | — |
| `playwright` | **1.57.0 exactly** (newer versions do not install browsers on macOS 13 arm64) | tests | — |

Not shipped: SheetJS 0.18.5 (known CVEs; `.xlsb`/`.numbers` cell values are not extracted in the browser in v1,
names + metadata only), 7z-wasm (licence), ffmpeg.wasm (GPL), mammoth/jszip (own parsers are faster and smaller),
coi-serviceworker/comlink (own SW and RPC).

### 13.2 Vendoring (`tools/vendor.mjs`, P00)

- Inputs: `package-lock.json` (integrity-checked by `npm ci`) and manifests `tools/vendor.d/*.json`, each
  `{"name":"formats", "items":[{"from":"node_modules/pdfjs-dist/build/pdf.min.mjs","to":"pdfjs/pdf.min.mjs"},
  {"bundle":"music-metadata","entry":"node_modules/music-metadata/lib/index.js","to":"music-metadata.js",
  "format":"esm"}, {"url":"https://github.com/tesseract-ocr/tessdata_fast/raw/4.1.0/eng.traineddata",
  "sha256":"7d4322bd2a7749724879683fc3912cb542f19906c83bcc1a52132556427170b2","to":"tesseract/lang/eng.traineddata.gz",
  "gzip":true}], "licenses":[{"package":"pdfjs-dist","file":"LICENSE"}]}`.
- Output: `site/app/vendor/**` (gitignored) + `site/app/vendor/manifest.json` (`{file, sha256, bytes, from}`) +
  `LICENSES/THIRD_PARTY.md`. esbuild with `legalComments:'none'`, `minify:true`, `format:'esm'`, `target:'es2022'`;
  outputs are deterministic for pinned inputs.
- `npm run vendor` = `node tools/vendor.mjs`; `npm run vendor -- --check` fails if any output differs from
  `manifest.json` (CI).
- After vendoring, `tools/scan_external_urls.mjs` must find no runtime reference to a non-origin URL in vendored
  code paths that can execute (known string constants in libraries, e.g. jsDelivr defaults in tesseract.js, are
  allow-listed only if the code path is disabled by configuration and the network audit proves it).

### 13.3 Mac setup and run

- **`scripts/setup.sh`** (P14) — first a **preflight that changes nothing** and prints every missing item in plain
  words with the exact fix, then exits 1 if any required item is missing:
  - macOS ≥ 13 and arm64 ("Sift needs an Apple Silicon Mac with macOS 13 or newer.");
  - Python 3.10 (`pyenv which python3.10`, `/opt/homebrew/bin/python3.10`,
    `/Library/Frameworks/Python.framework/Versions/3.10/bin/python3.10`): "Python 3.10 not found. Install the
    python.org 3.10.11 macOS installer (python.org/downloads/release/python-31011/) or run `brew install
    python@3.10`, then run this again.";
  - free disk ≥ 2 GB;
  - optional: ffmpeg ("Speech and text in videos need ffmpeg: `brew install ffmpeg` (requires Homebrew from
    brew.sh). You can add it later.").
  No Command Line Tools, git or clang are needed. Then: creates `.venv` in the app directory, `pip install
  --require-hashes --only-binary :all: -r requirements.lock.txt`, writes
  `~/Library/Application Support/Sift/launch-target` (absolute path of this copy's `scripts/run.sh`), copies the
  prebuilt `mac/launcher/Sift.app` to `~/Applications/Sift.app` **only if** its `codesign -dv` cdhash differs from
  the installed one (so plain updates keep the same code identity and TCC grants), prints the run command.
- `scripts/run.sh` (P14): `exec .venv/bin/python -m sift "$@"` from `mac/` on `PYTHONPATH`.
- `scripts/dev.sh` (P00): same with `SIFT_DEV=1`. `scripts/uninstall.sh` (P14): quits Sift, removes the four data
  paths of §3.15 and `~/Applications/Sift.app`, after a typed `yes`.
- **One-liner** (`dist/install.sh`, templated from `site/install.sh.tmpl`, P14):
  `curl -fsSL https://faarisaahmed.github.io/file-organize/install.sh | bash` → downloads
  `https://github.com/faarisaahmed/file-organize/releases/download/<tag>/sift-mac-<tag>.tar.gz` with `curl`,
  verifies its SHA-256 against the value templated by CI, unpacks into a temp dir, moves it to
  `~/Library/Application Support/Sift/app` (keeping the previous copy as `app.prev` until setup succeeds), runs
  `scripts/setup.sh`. Re-running updates to the newest release. Uninstall instructions printed at the end.
- **Launcher** (`mac/launcher/`, P14; from the shell spike): `stub.m` compiled by **CI on macos-14**
  (`release.yml`, P15) into `Sift.app` (`CFBundleIdentifier local.sift.app`, `LSMinimumSystemVersion 13.0`,
  `NSHighResolutionCapable`, icon), ad-hoc signed (`codesign -s -`), and shipped inside the release tarball at
  `mac/launcher/Sift.app`. The stub contains **no paths**: it reads `~/Library/Application
  Support/Sift/launch-target` and execs that script, so the same signed bundle works for every install and the
  TCC prompts say "Sift". Developers without the release can run `python mac/launcher/make_launcher.py` (needs
  Xcode CLT). Double-clickable; also `open -a Sift`.

### 13.4 Running the browser version locally

`npm ci && npm run vendor && node tools/build-site.mjs && node tools/dev-server.mjs` → `http://127.0.0.1:8080/file-organize/`
(`--models` additionally fetches models).

### 13.5 GitHub Actions

`ci.yml` (every push and PR, `ubuntu-24.04` + `macos-14` where noted; actions pinned by SHA as in
`docs/spikes/web-deploy/.github/workflows/pages.yml`):

| Job | Runner | Steps |
|---|---|---|
| lint | ubuntu | `node --check` all JS, `python -m compileall mac`, `tools/lint_mutations.py`, `actionlint` |
| unit-py | macos-14 | Python 3.10, `pip install -r requirements.lock.txt -r requirements-dev.txt`, `pytest tests/py -m "not slow"` |
| unit-js | ubuntu | `npm ci`, `node --test "tests/js/**/*.test.mjs" "tests/web/**/*.test.mjs"` (Node 24 rejects a bare directory argument) |
| build | ubuntu | `npm run vendor -- --check`, `node tools/build-site.mjs --models`, size gates, upload `dist` artifact |
| web-e2e | ubuntu | Playwright 1.57.0 with **`channel:'chrome'`** (Google Chrome installed by `npx playwright install chrome`; the bundled Chromium has no H.264/AAC decoders, web-ocr) for the media fixtures, bundled Chromium for the rest (+ Firefox/WebKit non-gating) on `dist`: `tests/web/**`, `tests/e2e/web-*.mjs` |
| web-organize-real | macos-14 | P10 safety tests and R2 against a **real temp directory on APFS** in headed Chromium with readwrite granted (`tests/web/organize/real-dir.spec.mjs`; how the grant is automated is R2's first-week check; if it cannot be automated the job is informative and R2 is signed off manually per release in `docs/release-checklist.md`) |
| network-audit | ubuntu | `tests/audit/network-audit.mjs` (gating; with and without SW) |
| mac-e2e | macos-14 | fixtures + Mac engine e2e (`tests/e2e/test_mac_e2e.py`, `test_offline.py`; speech tests skipped unless models cached) |

`pages.yml` (on tags `v*` and manual dispatch): needs build + network-audit green; `configure-pages` →
`upload-pages-artifact` (path `dist`) → `deploy-pages`; permissions `pages: write, id-token: write, contents:
read`; concurrency group `pages`. Pinned SHAs: checkout `3d3c42e5aac5ba805825da76410c181273ba90b1` (v7.0.1),
setup-node `8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce` (v7.2.0), cache `55cc8345863c7cc4c66a329aec7e433d2d1c52a9`
(v6.1.0), configure-pages `45bfe0192ca1faeb007ade9deae92b16b8254a0d` (v6.0.0), upload-pages-artifact
`184611a949513b20f61dfa428290541c8711cfdf` (v5.0.1), deploy-pages `368f82528645a54fb793d4d04e342629a3f51346`
(v5.0.1). Models are cached with `actions/cache` keyed by the hash of `models-web.json`.

`live-audit.yml`: weekly + after `pages.yml`: network audit against the live URL, plus the non-gating live Mac
model download smoke test (`tests/py/media/test_downloader.py -m live`) on macos-14.

`release.yml` (on tags `v*`, macos-14): builds `Sift.app` from `mac/launcher/stub.m` (ad-hoc signed), assembles
`sift-mac-<tag>.tar.gz` (repo files needed at runtime: `mac/`, `site/app/` minus `vendor/` and `models/`,
`scripts/`, `requirements.lock.txt`, `LICENSES/`, the built `Sift.app`), uploads it to the GitHub Release, and
passes its SHA-256 to `pages.yml`, which renders `dist/install.sh` with `--tag`, `--sha256`.

### 13.6 `tools/build-site.mjs` (P00) and Pages limits

> **v2.** Step 3 fetches, for every `models-web.json` entry without `"publish": false`, each file from `src` (a name below `base`, or a
> full `https://` address) and checks its bytes and SHA-256. A file with **`derive`** (`op`, `args`, `from`, `fromBytes`, `fromSha256`)
> is made here by `tools/derive_model.py` (`static-int8`, `onnx-extract`, `onnx-meta`) from a pinned source, in a venv installed from the
> hash-pinned `requirements-build.txt`, and its own bytes and SHA-256 must match too. A file with **`"serve": false`** is only a source:
> fetched and checked, never published. An entry with **`"publish": false`** is left out altogether (`--unpublished` keeps it, for local
> test builds). `dist/app/shared/models-web.json` is the **served view** of the catalogue: without `base`, `src`, `derive` and `serve`,
> without the `serve:false` files and the `publish:false` entries, so the published site names no third-party host for its models. The gates of step 5
> hold (file < 95 MB, `dist/` < 700 MB, shell < 3 MB gzip); all models together are about 400 MB.

1. Copy `site/` → `dist/` (excluding `install.sh.tmpl`; `dist/install.sh` rendered with `--tag`/`--sha256`).
   `--base <path>` (default `/file-organize/`) sets the sub-path, so moving to a dedicated origin (§10.9) is a
   build flag.
2. Copy `site/app/vendor/` (must exist and pass `--check`).
3. With `--models`: for each `models-web.json` entry, fetch `base + (src||name)` (or run the generator), verify
   bytes + SHA-256, write `dist/app/models/<id>/<name>`.
4. Generate `dist/app/precache-manifest.js` (`self.SIFT_PRECACHE = {version, files:[{url, sha256, bytes, lazy}]}`)
   for everything under `dist/app/` except `models/`; `version` = short commit + content hash.
5. Gates: every file < 95 MB (GitHub limit 100 MB), total `dist/` < 700 MB (Pages limit 1 GB), shell (non-lazy
   precache) < 3 MB gzip, no source maps, no third-party URLs (`scan_external_urls.mjs`).
6. Write `dist/.nojekyll`.

---
## 14. Test plan

Runners: `pytest` (Python), `node --test` (pure JS), Playwright **1.57.0** (browser), all from the repo root.
Node 24 rejects a bare directory for `node --test`, so the pure-JS command (in `npm test`, `scripts/test.sh` and
CI) is `node --test "tests/js/**/*.test.mjs" "tests/web/**/*.test.mjs"`. `npm test` = that command `&& npx playwright test`; `scripts/test.sh` (P00) runs everything
available locally. Slow tests are marked (`@pytest.mark.slow`, Playwright tag `@slow`).

### 14.1 Unit tests per package

| Package | Must cover (minimum) |
|---|---|
| P00 | P00 step 1 (union install + spike self-tests, §13.1); migrations on empty DB in both engines (schema applies on stdlib sqlite3 and sqlite-wasm); triggers keep FTS in sync on insert/update/delete (`integrity-check` command); pruning a batch referenced by `undo_of` succeeds (ON DELETE SET NULL); repo helpers incl. `set_flags` (never reads its own output: running it twice gives the same row) and `set_doc` refusing derived columns; `size_collisions`; Writer batching, urgent ordering, per-item rollback; Guard (lifted `test_security.py`); SocketGuard incl. suffix host rule; `sift.ffmpeg` always injects the whitelist args; `sift.fsutil` refuses symlinks, non-regular files and (mocked) dataless flags; dispatch discovery/duplicate detection and `set(handlers) == RPC_METHODS − MAC_UNSUPPORTED` once all packages land (skipped while stubs remain); settings validation; all `core/*` against vectors incl. `search_flow` over `corpus.json`; `gen_vectors.py` determinism; fixture generator produces every file in its manifest; `rpc.js` round trip, cancel, transfer; `http-engine.js` against a stub server; `applyCapabilities`; `keys.register` throws on duplicates; `ui/app.js` maps every EVENTS type into the store |
| P01 | every `tests/vectors/*.json` file except lang/filetypes passes byte-for-byte (`match/where/params`, chips, scope, SQL strings, orders, derive outputs); `search_flow.js` vectors (`search/facets/home/matches/gettext.json`) against sqlite-wasm in Chromium (`tests/web/core/`); code-point helpers with astral chars; no DOM/global use (run in Node) |
| P02 | scan exclusions via `core.exclusions`, bundles, `._*`/`*.part`/`*.crdownload`, symlinks never followed (symlink to fixture `.ssh/id_ed25519`, symlink loop); names-only rules; reconcile: add/modify/delete/move (inode pairing, quick_hash pairing among gone rows only), offline volume, dataless before every read (fake flag); **mass-missing guard**: unlistable subfolder keeps rows, > 20% vanish → `needs_attention`, volume UUID change, `acceptMissing`; overlapping roots (inside → `E_CONFLICT`, parent absorbs children with ids kept); quick_hash vs `quickhash.json`; writer enqueue rule (applies() after each stage, overrides, `hash` for both rows of a size collision, `tasks.args` pages); scheduler priorities, claim/requeue, backoff, blocked→queued on model ready / ffmpeg / re-drop; orderly stop requeues without `attempts+1`, crash suspects get `+1`; poison file fails after 3 attempts without blocking; duration-scaled timeouts; power: throttle on battery, pause on Low Power Mode / < 20% / thermal / `pauseOnBattery` (mocked `pmset`); disk pause; worker timeout kill + restart; render worker (cache hit, render, timeout → None); **sandbox lane test** `test_sandbox.py` (R15) |
| P03 | the formats spike's 102 samples + fixtures: detection kind agreement with `filetypes.json`; each extractor's text contains its canary; `embedded_title`, `symbol_defs` (name + line) for ≥ 10 languages; meta fields (EXIF date, GPS flag, camera, audio_tags, audio_track, subtitles, duration); encrypted/corrupt → codes; caps (`maxChars`, archive members); `formats.render` for image/HEIC/PDF page/video frame + QuickLook fallback; `test_no_fetch.py` (G1 fixtures) |
| P04 | Vision OCR finds fixture text with boxes; labels mapped via labels.json; OCR of `args.pages` only; video_text finds on-screen text with timestamps ±1 s; speech on `say` fixtures (skip if model absent) with segment times; VAD chunking ≤ 28 s; downloader: resume, size+hash verify, HF suffix host rule, > 3 redirects refused, cancel; `scheduler.model_ready` called on ready |
| P05 | search tiers through `search/service.py` (names / ranked / recent), supersession keyed on (method, channel) and `conn.interrupt`, a `facets` call never cancels a `search`; matches; getText returns raw text + marks (no HTML) incl. astral characters; media Range (206/416, allowlist: html/svg/xml served as attachment, symlink and path escape refused, dataless → 409); `/thumb` `/frame` `/page` via `scheduler.render` incl. **two concurrent `/page` requests on two PDFs** without decoding in the server process; userdata export (`save:true` writes to Downloads) / import round trip and matching rules, `import.pending` organize entries never expire, journal `userdata` snapshot after tag changes; wipe |
| P06 | plan conflicts (case-insensitive keys, NFC/NFD), suffix rules, case-only two-step, plan hash/expiry/stale, preflight changed-file skip, final name decided and journaled before executing, renamex_np EXCL never overwrites, cross-volume destinations skipped, `no_trash` volumes skipped, trash + restore with the row kept as `trashed` and restored with tags, undo uses `post_json` (file replaced at `result_path` → skipped), dedupe re-hash before trash + tag/star union + strategies, recovery by identity for every intent state incl. "suffix chosen at execution" and "crash between trash and record", **fault injection** §14.5 |
| P07 | single active tab (lock, "Use it here" steal, old tab stops, sahpool open retry with `initialCapacity:12`), sahpool open/migrate, adaptive writer with `derive.js`, writer enqueue rule (same cases as P02), search via `core/search_flow` with supersession, render.js cache, FS Access walk + exclusions + `maxFiles` stop, root `NotFoundError` → reconnect, overlapping handles (`resolve`/`isSameEntry`), snapshot diff and `needs_redrop` blocking/requeue, mass-missing guard, permission states, crash accounting (§7.2), storage persist/estimate, userdata row rewrite and index rebuild from it, export/import, **Sift-only wipe** (a foreign cache, IndexedDB database, localStorage key and SW registration on the same origin survive), SW install/verify/update/offline, model rule (cache hit served without header, miss without header → 403), ML lanes off without SW controller |
| P08 | ExtractClient contract; browser extraction of every fixture kind (canary present), `symbolDefs`, `embeddedTitle`; watchdog kill on a hanging file; kinds agree with `filetypes.json` vectors, `lang.js` vectors; `imageSize` without decode and > 100 MP refused; thumbnails and page renders (HEIC, TIFF, PDF); stage results shape |
| P09 | MlClient contract; tesseract finds image fixture text; TinyCLIP labels on fixture photos; whisper-tiny.en transcribes the `say` fixture (WER ≤ 25% on the canary sentence) and loads with the network fully blocked after download; long audio via 30 s WebCodecs windows; WebKit opus/webm skip; only one model-heavy lane at a time; video text with WebCodecs at 1 fps; `frameAt`; model fetcher verifies hashes, refuses mismatches, re-verifies on load |
| P10 | FSA move/rename/trash into `_Sift Trash`, journal JSON written before ops, final name journaled before `move()`, undo with `post_json` check, recovery by `(size, lastModified)` after page close mid-batch, "Restore from _Sift Trash" with empty OPFS, `move()` overwrite probe (R2) — on a **real APFS directory** (`web-organize-real` job), OPFS only as a smoke fallback |
| P11 | pills/chips round trip of `q`, natural date pill removal → quoted phrase, scope pill + Found in rewrite, grid auto rule, results keyboard navigation and ARIA, live-update "N new matches", preview per kind with jump-to-match (box outline, seek), `getText` marks rendered with text nodes only, playback fallback when `canPlayType` is empty, "Open copy" allowlist (G8), `setMarkedHtml` rejects any tag other than `<mark>`, every key of §3.10 owned by P11 registered once |
| P12 | `actions.js` API used by a fake P11 caller; every state in §3.9 renders with its action; Welcome (Mac folders incl. Pictures/Movies, speech checkbox → `downloadModels(['bundle'])`, drop → `droppedPaths`), browser Welcome (computed download size, restore from backup); Helpers card trigger rule; selection bar per capability; organize preview → apply → undo toast; Trash popover with skipped items; dedupe "Keep one of each…"; recovery dialog from `Notice.data/actions`; settings sections incl. Technical details disclosure and auto backup; helpers download flow (progress, cancel, failure); shortcuts sheet |

### 14.2 Cross-engine vectors

`python tools/gen_vectors.py --check` (CI) regenerates vectors and fails if they changed without being committed.
`node --test "tests/js/core/**/*.test.mjs"` (part of `node --test "tests/js/**/*.test.mjs" "tests/web/**/*.test.mjs"`) must pass all vectors. Any change to `mac/sift/core/` requires regenerated vectors in
the same PR.

### 14.3 Fixture generator (`tools/make_fixtures.py`, P00)

`python tools/make_fixtures.py [--out tests/_generated/fixtures] [--no-speech]` writes real files plus
`manifest.json` (`[{file, kind, query, expect:{reasonKind, t?, page?}, engines:["mac","web"], needs?:"ocr"|"speech"|"video"|"model:whisper"}]`).
Deterministic (fixed seeds, fixed dates via `os.utime`). Dependencies: Pillow, pillow_heif, mutagen (already
pinned), ffmpeg, `say` on macOS (else `espeak-ng` if installed, else speech fixtures are skipped and marked).
Fonts: first of `/System/Library/Fonts/Supplemental/Arial.ttf`, `/System/Library/Fonts/Helvetica.ttc`,
`/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf`, else `ImageFont.load_default(size=48)`.

| Fixture | How | Query that must find it | Expected reason |
|---|---|---|---|
| `photos/IMG_4821.jpg` | Pillow: router-sticker image with "WiFi Password: lighthouse4821", EXIF camera + DateTimeOriginal 2024-03-03 | `wifi password` | photo_text (box) |
| `Screenshots/Screenshot 2024-05-01 at 10.00.00.png` | Pillow: 2560×1600 UI mock with "Quota exceeded for project pelican" | `quota exceeded` / `is:screenshot` | screenshot_text |
| `photos/IMG_5520.heic` | pillow_heif: text "Harbour ferry timetable" | `ferry timetable` | photo_text |
| `scans/scan0007.pdf` | Pillow `save('pdf')` of an image of a receipt ("TOTAL 42.50 VAT CARD") — no text layer | `total vat` / `is:receipt` | scan_page (page 1) |
| `docs/Lease agreement - Draft 2.pdf` | hand-written minimal PDF writer (text layer, 3 pages; "security deposit" on page 2) | `security deposit` | page 2 |
| `docs/Untitled 3.docx`, `budget.xlsx`, `deck.pptx`, `notes.odt`, `memo.rtf`, `page.html`, `book.epub`, `mail.eml` | zip + XML templates / plain writers, each with a unique canary sentence | canary words | text (smart title for `Untitled 3`) |
| `code/*` | ≥ 20 languages from the web-formats code samples (`.py .ts .js .go .rs .rb .java .kt .swift .c .cpp .cs .php .sh .sql .lua .r .scala .hs .ex`, plus a shebang-only script and a `Makefile`) each defining `parse_invoice`-style unique symbols | `lang:python parse invoice`, `symbol:render_kestrel` | code (symbol, line) |
| `audio/New Recording 12.m4a` | `say -v Samantha "The passport is in the blue drawer next to the lighthouse photo"` → ffmpeg AAC | `passport drawer` | speech (t ≈ 0–4 s) |
| `audio/voice note.webm` | same speech, Opus in WebM (`engines:["web"]`; used when the Chrome channel is unavailable) | `passport drawer` | speech |
| `audio/song.mp3` | ffmpeg sine + mutagen ID3 (artist "Pelican Brass", album "Harbour Nights") | `pelican brass` / `is:music` | meta |
| `video/Screen Recording 2024-06-02.mov` | Pillow frames: blank 0–10 s, "Error: disk quota exceeded" 10–20 s; ffmpeg H.264 + `say` audio track "deploy the staging server" | `disk quota` (t ≈ 10–20 s), `staging server` | video_text, speech |
| `video/clip.webm` | same frames, VP9, no audio | `disk quota` | video_text |
| `subs/movie.mkv` + `movie.srt` | ffmpeg with an embedded subtitle track ("meet me at the old observatory") | `observatory` | speech (from subtitles, t) |
| `archives/bundle.zip` | members `invoices/march-kestrel.pdf`, `readme.txt` | `march kestrel` | meta (archive member) |
| `private/.env`, `private/id_ed25519` | text with an OpenSSH private-key header built at runtime by concatenation (`'-----BEGIN ' + 'OPENSSH PRIVATE KEY-----'`) and an obviously fake body, so no literal key block is committed to the public repo (secret scanning) | `PRIVATE KEY` must **not** match content; `name:id_ed25519` finds the name | — |
| `links/key-link` → `../private/id_ed25519`, `links/loop` → `.` | symlinks (skipped where the filesystem has none) | never read; `name:key-link` finds a names-only row | — |
| `net/clip.mp4`, `net/list.ffconcat`, `net/remote.svg`, `net/remote.pptx` | an HLS playlist renamed `.mp4`, an ffconcat file, an SVG and a pptx with external image links, all pointing at `http://127.0.0.1:<test port>/` (port substituted by the test) | used by `test_no_fetch.py` (G1): zero listener hits | — |
| `misc/WhatsApp Image 2024-03-03 at 10.11.12.jpeg` | Pillow photo, no text, EXIF camera | `is:unnamed` | smart title "Photo · 3 Mar 2024 · …" |
| `dupes/a.pdf`, `dupes/copy of a.pdf` | identical bytes | `is:duplicate` → both | — |
| `misc/IMG_0001.JPG` vs `misc/img_0001.jpg` | case-variant names (only on case-sensitive temp dirs; else skipped) | organize conflict tests | — |

### 14.4 End-to-end (P13): every fixture findable in BOTH engines

- `tests/e2e/test_mac_e2e.py`: start the Mac engine headless (`python -m sift --headless --data-dir <tmp>
  --port 0`, no window; prints the bootstrap URL on stdout), add the fixture folder via RPC, wait until
  `status().queue` is idle (timeout 15 min; speech/video require models in `SIFT_MODELS_CACHE`, else those rows
  are skipped with a reason), then run every manifest query and assert the fixture is in the top 5 with the expected
  reason kind (and `t` within ±2 s, `page` exact).
- `tests/e2e/web-e2e.mjs`: Playwright (Chrome channel for media rows, §13.5) on `dist/` via `dev-server.mjs`,
  fixture folder provided through the test `showDirectoryPicker` shim (OPFS-backed; indexing reads only) and,
  separately, through `setInputFiles` on the snapshot input (Firefox/WebKit path); models installed through the
  real UI flow (served locally from the build). Same manifest assertions for every row whose `engines` includes
  `web`.
- `tests/e2e/test_offline.py`: §12.2.
- Parity: `tests/vectors/e2e-queries.json` (60 queries over fixtures + synthetic corpus). For **filter-only**
  queries both engines must return the same set of `relPath`s; for text queries, the same top-1 fixture and
  ≥ 80% overlap of the top-10 `relPath` sets (extractors differ slightly between engines).
- `--headless` is a P00 flag of `sift.app.main` (server only; used by tests and CI).

### 14.5 Organize fault injection (P06, P10)

- Mac: env `SIFT_FAULT=<batchSeq>:<phase>` (`before_intent|after_intent|after_op|after_done`) makes the executor
  `os._exit(137)` at that point; the test restarts the app, runs recovery, applies `finish` and `undo` in turn and
  checks invariants: no file lost (multiset of SHA-256 over root + Trash unchanged), no overwrite, no unrelated
  file moved, journal states consistent. Extra cases: **suffix chosen at execution** (destination name created
  by the test between plan and apply, crash after the op) and **crash between trash and record** (recovery finds
  the item in `~/.Trash` by inode). Run for each op kind on APFS (tmp dir) and APFS case-sensitive (`hdiutil
  create -fs "Case-sensitive APFS" -size 64m`; marked slow; CI macos-14 runs both).
- Browser: Playwright closes the page between ops, reopens, and checks the same invariants against a real APFS
  temp directory (`web-organize-real`, §13.5). The production executor contains only an inert check of
  `globalThis.__SIFT_ORGANIZE_FAULT__` (unset outside tests). The module that sets it
  (`tests/web/organize/fixtures/fault.js`, `?fault=<seq>:<phase>` / `?pause=…`) exists only under `tests/` and is
  loaded through the test-only page hook (`window.__SIFT_TEST__`), never by the built site. Phases are the Mac's
  four plus `at_temp` (inside a two-step move, the file at its temp name).

### 14.6 Security tests

`tests/py/server/test_security.py` (P00, lifted): wrong Host, rebinding Host, cross-origin Origin, `Sec-Fetch-Site:
cross-site` probes for `/media`, `/thumb`, missing cookie, missing/wrong token, replayed nonce, OPTIONS, path
traversal on static and media, symlink escape, html/svg served as attachment with sandbox CSP. `tests/audit/
test_routes.py` (P15): route inventory equals §9.1. `tests/audit/csp.mjs` (P15): app pages have the exact CSP;
inline script/style injection attempts are blocked; landing page has no script; with the SW bypassed, the app
framed by a cross-origin page refuses to start (frame-buster, §10.1).

### 14.7 Screenshots (P13)

`tests/e2e/screenshots.mjs`: Playwright, Chromium, 1280×800, light and dark, fixtures only (never real user data):
welcome (web, Mac via the Mac server), home (with Try searching), results list, results grid, preview of image
(with OCR box), PDF page, code, audio transcript, video moment strip, can't-play fallback, no-results with
suggestions, activity, each Settings section, organize preview, trash popover + undo toast, recovery dialog,
reconnect banner, needs-attention banner, second-tab screen, snapshot mode, storage chip menu.
Output `test-results/screenshots/<state>-<theme>.png` (CI artifact). P15 uses `results-wifi-light.png` (cropped
to ≈120 KB) as `site/screenshot.png`.

**v2.** The runner takes **sets** (`tests/e2e/shots/<set>.mjs`; `--sets`), in the `screenshots` job of a manual run:
`gh workflow run ci.yml --ref main -f sets=landing,final -f shots_only=true`. `landing` pictures the sample library at 2x for the
landing page, and the page itself; `final` (strict: a console error, a foreign request, a failed scene or a file of 400 KB or more
fails it) is the README's set, from the real browser engine over the generated fixtures. `docs/screenshots/make_images.py` turns
both into WebP. The v1 sets are kept as `legacy-*`. `site/screenshot.png` is gone.

### 14.8 Performance (slow)

- Mac: `docs/spikes/search/gen_corpus.py` → 200k synthetic docs; assert §1.4 targets (CPU time).
- Browser: 25k synthetic docs in Chromium; assert §1.4 browser targets.

---

## 15. Work packages

Wave 0 is one engineer; wave 1 packages run in parallel with strictly disjoint ownership (§4); wave 2 integrates.
"Done" for every package = its §14.1 tests pass in CI, no `E_NOT_IMPLEMENTED` left in its files, `SPEC-GAP:`
notes listed in the PR.

| Id | Title | Wave | Depends on | Owns (§4 is authoritative) |
|---|---|---|---|---|
| P00 | Foundation | 0 | — | repo skeleton and every stub; `site/app/{index.html,app.js,engine.json,manifest.webmanifest,icons/,lib/hljs/}`, `site/app/shared/*`, `engine/{contract,index,rpc}.js`, `engine/mac/http-engine.js`, `engine/core/{lang,filetypes,cp,sha256}.js`, `engine/web/{worker-boot.js,stages/index.js}`, `ui/{app,store,keys,dom}.js`, `ui/{tokens.css,base.css,icons.svg}`; `mac/sift/` top-level modules incl. `fsutil.py`, `ffmpeg.py`, `db/`, `core/` (all, incl. `search_flow`, `derive`, `exclusions`), `server/{http,security,sse,dispatch}.py`, `shell/`, `rpc/system.py`, `stages/{__init__,base}.py`, `extractors/{__init__,base}.py`, `mac/vendor/`; `requirements*.txt`, `requirements.lock.txt`, `package*.json`; `tools/` (except `gen_clip_labels.mjs`, `lint_mutations.py`, `scan_external_urls.mjs`, `vendor.d/formats.json`, `vendor.d/ml.json`); `tests/vectors/`, `tests/py/{conftest.py,core,db,server}/`, `tests/js/contract/`, `tests/web/lib.mjs`; `scripts/{dev,test}.sh`; README, LICENSE |
| P01 | JS core ports | 1 | P00 | `engine/core/{query,dates,plan,snippet,segments,fuzzy,rank,identifiers,categories,smarttitle,naming,search_flow,exclusions,derive}.js`; `tests/js/core/`, `tests/web/core/` |
| P02 | Mac pipeline | 1 | P00 | `mac/sift/pipeline/`, `mac/sift/stages/hash.py`, `mac/sift/rpc/{roots,queue}.py`; `tests/py/pipeline/` |
| P03 | Mac formats | 1 | P00 | `mac/sift/formats/` (incl. `render.py`), `mac/sift/extractors/*.py` except base/__init__, `mac/sift/stages/{meta,text}.py`; `tests/py/formats/` |
| P04 | Mac media (Vision, video, speech, models) | 1 | P00 | `mac/sift/media/`, `mac/sift/stages/{ocr,labels,video,speech}.py`, `mac/sift/rpc/models.py`, `site/app/shared/models-mac.json`; `tests/py/media/` |
| P05 | Mac API (search service, files, tags, media endpoints, privacy, userdata) | 1 | P00 | `mac/sift/server/media.py`, `mac/sift/search/`, `mac/sift/rpc/{search,files,tags,saved,settings_rpc,privacy}.py`; `tests/py/api/` |
| P06 | Mac organize | 1 | P00 | `mac/sift/organize/`, `mac/sift/rpc/organize.py`; `tests/py/organize/` |
| P07 | Browser engine | 1 | P00 | `site/app/{boot,sw}.js`, `engine/web/{web-engine,host,leader,db,writer,scheduler,fs,search,tabs,storage,render}.js`, `engine/web/handlers/core.js`, `engine/web/stages/hash.js`; `tests/web/engine/` |
| P08 | Browser formats | 1 | P00 | `engine/web/extract/` (incl. `client.js`), `engine/web/stages/{meta,text}.js`, `tools/vendor.d/formats.json`; `tests/web/formats/` |
| P09 | Browser ML (OCR, labels, speech, video, models) | 1 | P00 | `engine/web/ml/` (incl. `client.js`), `engine/web/stages/{ocr,labels,video,speech}.js`, `engine/web/handlers/models.js`, `site/app/shared/models-web.json`, `tools/vendor.d/ml.json`, `tools/gen_clip_labels.mjs`; `tests/web/ml/` |
| P10 | Browser organize | 1 | P00 | `engine/web/organize/`, `engine/web/handlers/organize.js`; `tests/web/organize/` |
| P11 | UI main (search, results, home, preview) | 1 | P00 | `ui/format.js`, `ui/views/{topbar,chips,home,results,preview}.js`, `ui/views/preview/`, their `ui/css/*.css`; `tests/web/ui/main-*` |
| P12 | UI sheets (welcome, activity, settings, organize UI, states, actions) | 1 | P00 | `ui/actions.js`, `ui/views/{selection,tagging,organize,welcome,activity,settings,helpers,banners,toasts,shortcuts}.js`, their `ui/css/*.css`; `tests/web/ui/sheets-*` |
| P13 | Integration + e2e | 2 | P01–P12 | `tests/e2e/` (incl. `test_offline.py`, `screenshots.mjs`); SPEC-GAP fixes in any file (recorded) |
| P14 | Mac distribution | 2 | P02–P06, P13 | `scripts/{setup,run,uninstall}.sh`, `site/install.sh.tmpl`, `mac/launcher/` |
| P15 | Pages deploy, CI, landing, audits | 2 | P07–P12, P13 | `.github/workflows/{ci,pages,live-audit,release}.yml`, `site/{index.html,landing.css,privacy.html,404.html,favicon.svg}` (v1 also `screenshot.png`; v2: `site/assets/landing/`), `tools/{lint_mutations.py,scan_external_urls.mjs}`, `tests/audit/`, `docs/release-checklist.md` |

Wave-1 packages code against the contracts in §6 and the P00 stubs; they test with their own fakes (e.g. P11/P12
against `tests/web/lib.mjs` `FakeEngine`, which P00 provides with canned fixture-shaped data; P05 against a
DB filled by `repo` helpers and `corpus.json`, not by P02/P03; P07 against stub `ExtractClient`/`MlClient`
objects with the §6.7 shapes). Two CI jobs depend on wave-2 files (`release.yml`, `web-organize-real`) and are
added by P15.

**P00 deliverables in detail** (everything other packages build on; ~1.5 weeks for one engineer):
1. **Dependency union first** (§13.1): fresh 3.10.13 venv, install, spike self-tests, `requirements.lock.txt`.
2. Repo skeleton per §4 with every stub file and its exact exports; `.gitignore`, README, LICENSE, `.nvmrc`,
   `.python-version`; `package.json`/lock and `requirements.txt` with all pins (§13.1); `scripts/dev.sh`,
   `scripts/test.sh`.
3. `site/app/shared/*` complete (schema.sql, journal.sql, constants.json, filetypes.json with groups, languages.json
   regenerated from `tools/linguist/`, labels.json via `tools/gen_labels.py` with the curated `suggestTag` list,
   models-*.json per §6.10.5).
4. Python: `paths, constants, errors, events, settings, log, capabilities, net (SocketGuard), fsutil, ffmpeg`,
   `db/*` incl. `Writer` and `repo.set_flags`, `core/*` (lift + deltas §8.1, plus `search_flow`, `derive`,
   `exclusions`) with vectors and `corpus.json`, `server/{http,security,sse,dispatch}`, `rpc/system.py`,
   `shell/*` (lift from shell spike), `stages/{__init__,base}`, `extractors/{__init__,base}`, `app.py` with
   `--headless`, empty `register()`s.
5. JS: `contract.js` (typedefs, method lists, capabilities, errors, events), `index.js`, `rpc.js`,
   `mac/http-engine.js` (complete), `core/{lang,filetypes,cp,sha256}.js`, `web/worker-boot.js`,
   `web/stages/index.js`, stubs for `extract/client.js`, `ml/client.js`, `handlers/*.js`, UI skeleton (`app.js`,
   `ui/{app,store,keys,dom}.js` complete, stubs of `format.js`, `actions.js` and every view rendering a
   placeholder), tokens, base.css, icons.svg, `index.html`.
6. Tools: `vendor.mjs` (+ `vendor.d/core.json`), `build-site.mjs`, `dev-server.mjs`, `build_languages.mjs`,
   `gen_vectors.py`, `gen_labels.py`, `make_fixtures.py`; `tests/web/lib.mjs` with `FakeEngine`; vectors committed.
7. Smoke: `scripts/dev.sh` opens the Mac window showing the placeholder UI through the Guard; `dev-server`
   serves the web placeholder UI with the worker RPC answering `engineInfo`; all `keys.register` calls of the
   stubs succeed (no duplicates).

---

## 16. Defaults chosen, risks, and questions for the user

### 16.1 Defaults chosen (change any by editing this section)

| Topic | Default |
|---|---|
| Product name | "Sift" (working name; appears in UI, bundle id `local.sift.app`, data folders) |
| Repo licence | MIT |
| Mac folders preselected on first run | Desktop, Documents, Downloads, Pictures, Movies (Music offered, unticked) |
| Speech model offer | pre-ticked checkbox on both Welcome sheets |
| ffmpeg on Mac | Homebrew (`brew install ffmpeg` suggested by setup's preflight); speech and video text wait (`needs_ffmpeg`) with a visible Activity row if missing |
| Photo labels in the public browser build | v2 publishes TinyCLIP-39M (MIT) instead of Apple's MobileCLIP; Settings → Helpers offers it as "Photo search" |
| Mac speech model | whisper `base` (148 MB) only |
| Browser speech | English (`whisper-tiny.en`); multilingual `whisper-base` optional |
| Deploy trigger | tags `v*` (CI on every push) |
| Browser organize | Chromium only, within one folder, `_Sift Trash` |
| Mac organize | same volume only |
| Semantic search, PP-OCR | v1.1 |
| Browser address | `https://faarisaahmed.github.io/file-organize/` (shared origin; §10.9, Q5) |
| Mac window close | hides while work is pending; ⌘Q quits |
| Battery | throttle, don't pause (Low Power Mode / < 20% / hot → pause) |
| Telemetry | none, ever |

### 16.2 Risks to verify early (owner)

| Id | Risk | Check | Fallback |
|---|---|---|---|
| R1 | Vision may fail under a write-restricted sandbox profile (P02/P04) | `test_sandbox.py` | network-deny-only profile (default) |
| R2 | Chromium `FileSystemFileHandle.move()` may overwrite an existing destination on a real local folder (P10) | week-1 test on a real APFS directory (`web-organize-real`) | temp name + probe + move; residual race in the preview footnote |
| R3 | `renamex_np(RENAME_EXCL)` on exFAT / case-only renames (P06) | probe at plan time on the destination volume | two-step via temp; refuse organize on volumes that fail the probe |
| R4 | Whether a readwrite grant on a real directory can be automated in Playwright (P10/P15) | week 1 | manual R2 sign-off per release |
| R9 | Homebrew ffmpeg absent for many users (P14) | setup preflight | features wait with a visible fix; Q3 |
| R10 | `say`/`espeak-ng` absent in CI (P00) | generator skip markers | speech e2e only on macOS runner |
| R11 | Large libraries in the browser beyond 50k files (P07) | perf test | warn at 50k, stop at 100k; recommend the Mac app |
| R12 | **TCC grant inheritance and stability** (P14, first week; P02 assists): do spawned venv-python workers under `sandbox-exec`, and ffmpeg/textutil/bsdtar children, inherit Sift.app's Documents grant? Does replacing app files (not the stub) keep the grant? | manual: grant Documents to Sift.app, read a Documents file from each worker type; update the app dir and re-check | read files in the main process and pass file descriptors to workers over the pipe |
| R13 | pywebview 6.2.1: telling the close button from ⌘Q, hiding the window, Dock reopen hook (P00 shell, P13) | first week of P00 | closing always quits; pill says "Keep Sift open to finish reading" |
| R14 | AVFoundation (pyobjc-framework-AVFoundation 12.2.2) as an ffmpeg-free decoder for m4a/mp3/wav/aac/mov/mp4/HEVC — not measured by any spike | v1.1 spike, only if Q3 says so | Homebrew ffmpeg |
| R15 | Sandboxed multiprocessing lanes (wrapper via `set_executable`, pipes-only IPC; Vision, VideoToolbox ffmpeg, textutil, hdiutil, QLThumbnailGenerator, whisper under the profile) (P02, first week) | `test_sandbox.py` | that lane runs unsandboxed, shown in Privacy; ffmpeg whitelist still applies |
| R16 | Which folders the pinned Chromium refuses in `showDirectoryPicker` (P07, first week) | manual + Playwright | the §3.9 "folder blocked" state |
| R17 | `env.useBrowserCache=false` with SW-served models in transformers.js 4.3.2 (spike used `true`) (P09) | network-blocked load test | `useBrowserCache=true` with the cache name `sift-models-v1` |

### 16.3 Questions only the user can answer

1. **Apple MobileCLIP weights**: no longer a question. v2 uses TinyCLIP-39M, which is under the MIT licence
   (docs/V2-PLAN.md §5.1, §5.3).
2. **Licence** for the public repository: MIT (default), Apache-2.0, or something else?
3. **ffmpeg on the Mac**: speech and text-in-videos need it. Keep requiring Homebrew's ffmpeg (default; simplest,
   but many non-developers lack Homebrew), bundle a static LGPL ffmpeg build in the release (≈ 80 MB more, no
   Homebrew), or fund a spike of macOS's built-in AVFoundation as the decoder for common formats (R14)?
4. **Name**: keep "Sift" as the product name (window title, landing page, `Sift.app`, data folder names)?
5. **Browser address**: `faarisaahmed.github.io` is shared by all of your Pages sites, so any of them (or a
   script they load) could read what Sift stores in the browser. Keep the browser app at
   `faarisaahmed.github.io/file-organize/` with the documented caveat (default), or serve it from an address used
   only by Sift (a separate GitHub account/organisation `<name>.github.io`, or a custom domain such as
   `sift.example.com` on Pages) with the current URL as a landing page?
