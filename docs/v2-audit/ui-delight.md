# V2 audit: first impression, onboarding and delight

Author: UI critic (first impression and delight). Scope: the landing page, the boot splash, the Welcome sheet, the
sample library (`?demo`), the first index, Home, smart titles, suggested tags and motion. Question asked: how does Sift
feel to a non-technical person in the first 60 seconds, and what would make it feel polished and impressive while
staying simple? No product code was changed.

## Evidence

All screenshots come from CI run 50661415132 (Google Chrome on macOS, 1440x900, the real BrowserEngine over the
fixture library, plus the DemoEngine for `?demo`). They are in the run's `screenshots` artifact:

- `audit/delight-*.png`: a new first-impression set added for this audit (tests/e2e/screenshots.mjs, commit 92bc92a).
  It covers the whole landing page in light, dark and at 390 px, then the sample library: first paint, dark Home,
  the four example searches, a labels search, the photo grid, badly named files, "Give readable names" and a 390 px
  phone window.
- `audit/a-*.png` and `audit/ux-*.png`: the design and interaction sets from the other critics. I used the Welcome
  sheet, Home after indexing, indexing at 3 s and 15 s, and the phone Welcome.
- `final-*.png` and `docs/screenshots/*.png`: the README set.

Code read: site/index.html, site/landing.css, site/app/index.html, site/app/app.js, ui/views/welcome.js, home.js,
topbar.js (status pill), preview/_common.js (`titleOf`), engine/demo-engine.js, engine/core/smarttitle.js, naming.js,
categories.js (`suggestTags`), core/search_flow.js (`runHome`, `examples`), engine/web/leader.js (`onFirstRoot`).

To download the shots: `gh run download 50661415132 -n screenshots`. Artifacts expire after 7 days. To shoot them
again, dispatch CI on a branch that has no other pushes (see "Process note" at the end).

---

## Verdict in one paragraph

Search works and looks good: the boxed OCR line, the transcript jumping to 2:05 and "Why it matched" are real
wow moments, and the sample library shows them well. Everything around search undersells it. The landing page is a
text document with a hard-to-read screenshot. The Welcome sheet is a plain dialog with a "◆" and a 96 MB checkbox.
During the first index nothing on screen tells you something clever is happening. On a real first run, Home is a list
of file names plus nine grey tiles that read like a file browser, and the "Try searching: examples from your own
files" card, the one element made to delight, never appears in the first session (bug B1). The sample library also has
three visible defects: the flagship "Give readable names" opens "Rename 0 sample files" (B2), the status pill says
"1 couldn't be read" and a sample video says "This file can't play here." Fix those, then spend the polish where the
product is strongest: show what Sift read.

---

## A. Broken or unfinished (fix first)

Ordered by how much they hurt the first minute. "Owner area" names the files involved so the work can be assigned.

| # | What a new user sees | Evidence | Cause | Owner area |
|---|---|---|---|---|
| B1 | **"Try searching" (examples from your own files) never appears in the first browser session.** Home after the first index has no examples, even though the fixtures contain good ones. | ux-01..03, a-02-home | `leader.js` `onFirstRoot` writes `ui.firstRunAt` with `repo.setSetting` but emits no `settings` event and does not refresh `settingsCache`. `home.js` `showExamples()` reads `store.settings['ui.firstRunAt']`, which stays `null` until reload. The Mac (`pipeline/roots.py:213`) also writes it straight into state. Check that it emits too. | web engine (leader.js), Mac roots.py, or a UI fallback: treat a missing firstRunAt as "first run" when `home.examples` is non-empty |
| B2 | **Sample library: "Give readable names" opens "Rename 0 sample files / 0 files / Nothing to change"** while 21 files are selected. This is the feature behind "so I don't need to give paragraph-long titles". | delight-14 | `DemoEngine.planOrganize` reads `req.ids`, but `actions.rename` sends `{op:'rename', items:[{id,newName}]}` (SPEC line 3140; the web planner reads `req.items`). | demo-engine.js |
| B3 | **The status pill leads with bad news.** Sample library: "Up to date · 1 couldn't be read" in every shot. Real first run: "Up to date · download needed", and it never goes away. | delight-04..16, a-02, final-1..8 | Demo: one deliberately encrypted sample file. Web: MobileCLIP-S0 is `publish:false` (licence), so photo-label tasks wait forever and the pill and preview keep saying "Needs the photo helper… Get it", which cannot be fulfilled. | topbar.js `statusPill`; models-web.json; demo-engine.js |
| B4 | **A sample video says "This file can't play here. Open in your player".** In the demo there is no player to open. | delight-09 | DemoEngine has no media for videos. | demo-engine.js / preview media |
| B5 | **The dark-mode Home shows a pure white square** as the thumbnail for a screenshot or slide (light page renders on a dark row). In light mode the same 32 px thumbnails are unreadable grey lines. | web-02-home-dark, delight-05 | `.view-home .thumb` is 32x32 with `object-fit: cover`, so a page render is just a white tile. | home.css |
| B6 | **The landing hero image is stale and unreadable.** It shows the fixture UI scaled to 55%, with "Up to date · 3 couldn't be read" and "Looks like screenshot". The real result is a 90 px tile in a sea of white. In dark mode it is still the light image. | delight-01/02/03 | `site/screenshot.png` = an old final-1. | site/index.html, screenshots |
| B7 | **The phone layout overflows sideways:** the top bar pushes the status pill and the demo banner off-screen (horizontal scroll at 390 px). | delight-15 | topbar flex has no wrap or collapse below ~600 px. | topbar.css, banners.css |
| B8 | **The landing install block is cut off:** the `curl … \| tar xz --strip-components 1` line scrolls inside the `<pre>` (desktop and phone). | delight-01/03 | long line in `<pre>`. | site/index.html |
| B9 | **The search placeholder suggests a search that finds nothing.** `try "wifi password" or "invoice march"` is hard-coded for every library, the sample library included. | all | topbar.js `PLACEHOLDER` | topbar.js |
| B10 | **The sample library's Try-searching card says "Examples from your own files:".** They are sample files. | delight-04 | home.js copy | home.js (use `engine.demo`) |
| B11 | **Opening a search auto-selects the first hit and raises the bottom bar** "1 file selected · Tag · Star · Rename… · Move… · Trash". The first thing a new user sees after their first search is a Trash button. | delight-07..13 | the preview is driven by `selection` | selection.js (show the bar only for an explicit selection or for 2+ files) |
| B12 | **A red "Keep this one, trash the others" link** appears in the preview of a starred holiday photo. Red text in a calm preview reads as an error. | delight-11/12 | preview dupe line uses `--danger` | preview.js / preview.css |
| B13 | **Truncated overlays:** "Text in photo +1 mor", "Looks like: dog +1 m" are cut in grid tiles. | final-1, delight-11 | tile reason chip has no room | results.css |
| B14 | **Smart titles are wrapped in curly quotes everywhere** (“Guest Wi-Fi card on the fridge”). It looks like a quotation or a bug, not a name, and it breaks alignment with real names in lists. | all | `titleOf()` adds `“…”` | preview/_common.js |
| B15 | **Real smart titles can expose secrets and read as noise:** "WiFi Password: lighthouse4821" (a password as the title), "Photo · 1 Jun 2024, 12:…", "Screenshot · 9 Jul 2024, 15:42". | final-1, final-8, ux-01 | smarttitle.js rule 4 (largest OCR line) and mediaTitle | core/smarttitle.js + Python port + vectors |
| B16 | **The demo banner uses " - "** ("Preview with sample files - nothing…") and the topbar placeholder uses "—". Pick one; the rest of the UI uses " · " and "—". | delight-04 | demo-engine.js `showDemoBanner` | demo-engine.js |
| B17 | **Odd suggestion chips in search:** "In quota 1", "Go 1", "Tagged work 1" (folder and language chips with no context). | delight-09/10 | chip labels | chips.js |

B1 and B2 are real bugs in code paths that tests do not cover (no Playwright spec checks the first-session examples
card, and no spec runs demo rename). Both deserve a regression test.

---

## B. The first 60 seconds, walked through

### 0–10 s: landing page (site/index.html)

What works: a clear H1, an honest privacy line, three clear calls to action, a solid comparison table.

What doesn't:
- **No visual proof above the fold.** The hero image is a shrunken full app window (B6). A non-technical visitor
  needs to see in about 2 seconds that a photo of a Wi-Fi card is found by typing "wifi password". At 1440 px the
  readable part of the image (the OCR box) is about 180 px wide.
- **Three equal buttons and no recommended path.** "Try the sample library" is the zero-risk, zero-permission
  path and should be the primary button for first-time visitors. "Open the web app" asks for folder access straight away.
- **"How it finds things" is a table of code-formatted queries.** `kbd` styling (monospace, grey boxes) makes it
  look like a developer tool. It also refers to files a visitor never sees.
- **Below the fold is mostly Mac install instructions** (Python 3.10, Terminal, Homebrew). That is the right content
  for #mac, but it is the longest section on a page whose audience is mostly non-technical.

### 10–20 s: boot

The splash is the text "Starting Sift…" / "Setting up Sift for offline use…" on a blank page (app/index.html
`#splash`). The first visit downloads and verifies the shell, then reloads once. It feels like a broken page for a few
seconds. It needs the app mark, a progress bar or shimmer, and one sentence of reassurance.

### 20–30 s: Welcome (ui/views/welcome.js)

- The sheet floats over a blurred, empty app with a ghost search field, which looks unfinished (web-01, a-01).
- The "◆" glyph in a tinted square (welcome.css `::before`) is the only visual. Nothing shows what will happen
  to the files.
- **There is no way to look around without granting folder access.** Someone who opened /app/ directly never
  learns that the sample library exists. Add "Not ready? **Look around with sample files**" (link to `?demo`).
- **The 96 MB checkbox is ticked by default and phrased as a download.** For a non-technical user "One-time
  download, 96 MB" is the scariest line in the sheet. Phrase it as the benefit ("Also understand speech and photos")
  and say when it happens ("downloads in the background while Sift reads names").
- "Restore tags from a backup file…" is the most prominent link in the footer (accent colour, right-aligned)
  but is irrelevant on first run. Move it to Settings, or make it a quiet text link.
- A close (×) on a first-run sheet leads to an empty Home that says "Nothing to search yet". That is fine, but it
  should offer the sample library too.

### 30–60 s: the first index

ux-01 (3 s), ux-02 (15 s), ux-03 (~25 s): Home quietly fills in and a toast says "Finding files in Sift fixtures…
Names are searchable in a few seconds." The top-right pill cycles "Reading documents · 3 left", "Reading photos ·
3 left", "Reading recordings · 2 left". **The most impressive thing Sift does (reading text in photos, hearing speech)
happens invisibly in an 11 px pill.** Nothing celebrates finishing, and the pill then switches to "download
needed" (B3).

### First search

Excellent (delight-07..10): boxed OCR line, transcript jumping to 2:05, code outline, video frames on a timeline.
The bottom selection bar with Trash spoils it a little (B11).

---

## C. Proposals

Each proposal says what changes, where, and its constraints. **UI only** means it works on both engines with no engine
change. **Shared core** means the Python and JS ports and tests/vectors change together.

### C1. Landing: "show, don't list" (site/index.html, landing.css; static, no JS, CSP-safe)

1. **Hero = three cropped "moments", not a full window.** Replace screenshot.png with three side-by-side cards
   (stacked on phones). Each card shows the query, an arrow, and a tight crop of the result at 100% scale:
   - `wifi password` → crop of the Wi-Fi card photo with the boxed line ("found in a photo")
   - `blue drawer` → transcript line `[2:05] …the passport is in the blue drawer…` ("heard in a recording")
   - `quota exceeded` → the red video frame at 0:41 ("seen in a screen recording")
   Use the DemoEngine's SVG art (it is ours, crisp and on-brand), exported as static `.webp`/`.png` at 2x by the
   screenshots job. Add `<picture>` with `prefers-color-scheme: dark` sources so dark mode gets dark crops.
   Budget: 3 × ≤ 60 KB.
2. **Pure-CSS "typing" animation in the hero search bar** (`@keyframes` on a `steps()` width reveal of
   "wifi password", then the result card fades in). It needs no JS, so the landing CSP stays `default-src 'none'`. Turn
   it off under `prefers-reduced-motion`.
3. **Make "Try the sample library" the primary button** ("Try it with sample files, no setup") and "Use it on my
   folders" the secondary. Keep "Get the Mac app" as a text link under them with a small Apple glyph.
4. **Replace the code-styled examples table with four plain-language tiles:** icon, one sentence ("Type what you
   remember from a screenshot, and Sift finds it"), and the query in quotes, not `kbd`. Add a fifth tile: **"Never name a
   file again"**, showing `IMG_4821.jpg` → `Guest Wi-Fi card on the fridge` and `Untitled 3.docx` → `Lease agreement,
   draft 2`. This answers the original "so I don't need to give paragraph long titles" directly, and nothing on the
   page says it today.
5. **A privacy strip with three icons** (lock: "Nothing leaves your device", no-cloud: "No account, no upload",
   check: "Tested on every change") instead of a paragraph.
6. Move the Mac install details into a collapsed `<details>` under "Get the Mac app" and fix the `<pre>`
   overflow (B8) with one command per line.
7. Refresh the OG and description metadata so a shared link previews the hero crop (still self-hosted, `og:image`
   relative to the origin).

### C2. Boot splash (app/index.html, app.js, base.css; UI only)

Centre the Sift mark with a soft pulse, show one line ("Getting Sift ready for offline use. This happens once.") and a
thin indeterminate bar. It is static markup plus CSS, so no CSP change. On the Mac the splash is shown for under a
second and the same markup works.

### C3. Welcome: three calm steps instead of one dense dialog (welcome.js, welcome.css; UI only)

Keep one sheet, but make it feel like an introduction:

1. **Header illustration** instead of "◆": a small inline SVG strip (from icons.svg glyphs: photo, wave, code, video)
   that animates once, each glyph "lighting up" in sequence (CSS only, reduced-motion aware).
2. **Primary: "Choose a folder"** (unchanged), with the drop zone.
   **New secondary: "Look around with sample files →"** (`?demo`). Show it on the web always. Show it on the Mac too
   if the DemoEngine is reachable there, or hide it with a capability flag (`caps.demoLibrary`) if it is not.
3. **Speech and photos as a benefit line with a toggle** (a switch, not a checkbox): "Also understand speech and
   photos. Sift fetches this once from this site in the background (96 MB). Nothing is uploaded." Use the same
   computed size and the same `bundleInfo()`.
4. Move "Restore tags from a backup file…" to the footer as muted text, or to Settings only.
5. **After a folder is added, don't close the sheet straight away.** Turn it into a 4-second "Here's what Sift
   is doing" step: three rows that tick as stages start ("Finding files ✓ 1,204", "Reading text in photos…",
   "Listening to recordings…"), fed by the existing `queue` events. The sheet then closes into Home with the
   first-run shelf (C4). On the Mac the same step works, and the macOS permission prompts already pause the flow.

### C4. The first-run moment on Home (home.js, home.css; mostly UI only)

Add a **"Sift is reading your files" card** at the top of Home while the first index runs (`ui.firstRunAt` within 24 h,
the queue busy). Show live counters with a gentle count-up animation:
`1,204 files · 86 photos with text · 12 recordings · 340 code files in 9 languages`. Add one line beneath that changes
as stages finish: "Text in photos is searchable now. Try **"wifi password"**" (the query comes from `home.examples`).
When the queue goes idle, morph the card into the **"Try searching" card** with a one-time check animation and the
words "All set. Everything is searchable." It dismisses itself after the first search. This is where the product earns
"impressive": the user sees it read their photos.

Data: the counts come from `home()` shelf counts and `queue.stages` and need no engine change. B1 must be fixed for the
examples to appear.

### C5. Home shelves that tell stories, not types (home.js + `runHome` in core/search_flow.js and Python twin)

Today's shelves (Screenshots, Photos, Scans & documents, Receipts, Recordings, Screen recordings, Music, Code) are
file-type folders under another name: nine grey tiles of equal weight. Proposal: **three to four "story shelves" as
horizontal thumbnail rows** above a compact type-chip row.

| Shelf | Query (existing grammar) | Why it delights | Engine |
|---|---|---|---|
| **Recently added** | sort by `files.first_seen` desc (not mtime; first run = newest files by date, later = truly new) | "Sift noticed my new files" | shared core: the column exists; `home()` adds `added` (8 hits) |
| **Names Sift fixed** | `is:unnamed`, showing `IMG_4821.jpg → Guest Wi-Fi card…` with a strikethrough on the old name | The original request ("no paragraph-long titles") made visible; one-click "Rename these 12" | UI only (uses `smartTitle` + `name`) |
| **Screenshots with text** | `is:screenshot has:ocr` | Large readable thumbnails with the matched line as caption | UI only (the filter exists) |
| **Things you said** | `has:speech`, newest first, caption = first sentence, with a play-from-here button | Voice memos become a readable list | UI only for the query; the caption needs the transcript head in `Hit` (shared core) |
| **On this day** (later) | `date:` same month and day in earlier years | Photo apps taught users to love this | shared core (`dates.js` + Python) |

Visual: each story shelf is one row of 4–6 cards (thumbnail 120x90 with `object-fit: contain` on `--bg-sunk`, so
pages and screenshots stay readable; this fixes B5). Each card has a title and a one-line caption ("Seen: WiFi password…"
/ "Said: the passport is in the blue drawer"). The type shelves shrink to a single row of pill chips with counts
("Photos 9 · Screenshots 3 · Code 24 (Python, Go, …)"). Recent stays, but as a compact list with 40 px thumbnails, and
"Recent" becomes "Recently changed" when the story shelf "Recently added" exists. **Mac:** identical, since `home()` is
shared core. **Capabilities:** "Rename these" hides without `renameFiles` (Safari/Firefox), as today.

### C6. Smart titles that read like a person wrote them (core/smarttitle.js + mac/sift/core/smarttitle.py + vectors)

The sample library promises "Guest Wi-Fi card on the fridge"; the real engine produces "WiFi Password: lighthouse4821"
or "Photo · 3 Mar 2024, 10:11". Closing part of that gap with rules only, no model:

1. **Kind prefix for screenshots and scans:** "Screenshot: Build failed: missing semicolon…", "Scan: Parking permit
   2024". It is already the demo's style, and it tells the user why the title is what it is.
2. **Pick a better OCR line.** Skip lines that look like UI chrome (clock `\d{1,2}:\d{2}`, battery %, URLs, lines of
   ≤ 2 characters per word, tab bars) and prefer a heading-like line (large box, Title Case, 2–8 words).
3. **Never title by a secret.** If the best line matches `password|passcode|pin|iban|card number|cvv`, title by
   its label and drop the value: "WiFi password card" instead of "WiFi Password: lighthouse4821". Privacy-on-screen
   matters even on a private device (screen sharing).
4. **Photos without text:** "Photo, 3 Mar 2024" (no clock, no "·") plus the place when GPS reverse-geocoding is
   offline-capable (the Mac has CoreLocation; the web would need a small bundled city list). Add labels when a label
   model exists ("Dog on the beach, Aug 2026"). On the web that needs a redistributable label model. MobileCLIP-S0's
   Apple licence blocks publishing (see the engine audit), so pick an Apache/MIT CLIP-like model or keep labels Mac-only.
5. **Recordings:** "Voice memo: <first sentence>" rather than the bare sentence, and cut the sentence at a word
   boundary near 50 characters.
6. **UI:** drop the curly quotes (B14). Mark smart titles with a tiny sparkle or "auto" glyph and a tooltip:
   "Sift named this from what's inside. The file is still called IMG_4821.jpg".

All of these are shared-core rules: change both ports and regenerate tests/vectors/smarttitle.json and naming.json.

### C7. Suggested tags that are worth clicking (core/categories.js `suggestTags` + Python twin)

Today the suggestions are mostly the file's own category ("recordings" on a recording, "screenshots" on a screenshot),
which duplicates the shelves. On the web, label-based suggestions never fire (no label model). Proposals:

- **Stop suggesting a category tag** when the category shelf already exists (it adds nothing).
- **Suggest from content keywords** that are already indexed: merchant names on receipts ("Café Pelicano"), "travel" for
  boarding-pass OCR (flight number or booking-reference patterns), "bills" for "amount due/invoice/total due", "work"
  for code repos, the project name from a git root. These are deterministic keyword-to-tag tables in
  `labels.json`/`constants.json`, so parity stays testable.
- **Batch suggestions on Home:** "Tag 14 receipts as **receipts**?" (one click, undoable) is far more useful than one
  chip per file in the preview.
- In the preview, render suggestions as ghost chips with a "+" and the reason on hover ("from the text 'TOTAL EUR'").

### C8. Motion: small, purposeful, under 200 ms (CSS only; respect `prefers-reduced-motion`)

The UI has seven keyframes in total and almost no transitions. Five additions would make it feel alive without noise:

1. **Results arrive with a 6 px rise and fade, staggered 20 ms per row for the first 8 rows** (results.css).
2. **The OCR box draws itself** (stroke-dashoffset or a scale-from-centre over 250 ms) when the preview opens on a
   photo match. The SPEC already allows an "OCR pulse 2 × 300 ms". Make it the signature moment.
3. **A transcript jump:** a 200 ms scroll plus the matched line's background flash (pv-flash exists; use it on
   open, not only on step).
4. **Shelf counters count up** on the first-run card (C4), and a check mark draws once when indexing finishes.
5. **Hover lift on shelf and story cards** (translateY(-1px) plus a shadow token), and a press-down on buttons
   (`scale(.98)`).

Keep the token: add `--ease: cubic-bezier(.2,.8,.2,1)` and `--t-fast: 120ms; --t-med: 220ms` to tokens.css, which
needs a SPEC §3.11 update.

### C9. Sample library storytelling (demo-engine.js, home.js; DemoEngine only)

The sample library is the best salesperson Sift has: rich, consistent files about a person in Lisbon with a dog called
Luna, the Kestrel project, a lease and a holiday. Make it a guided story:

1. **Fix B2, B3 (no failed file in the demo; or label it "1 protected file, by design" in Activity only), B4 and B10.**
2. **Replace the flat blue banner with a "guided tour" card** on the demo Home: "This is the sample library of
   Ana, who never names her files. Try these:" followed by four big tappable cards with the sample's own thumbnail ("A photo of
   the Wi-Fi card → *wifi password*", "A voice memo → *blue drawer*", "A screen recording → *quota exceeded*", "Badly
   named files → *Give them readable names*"). Each tick turns green once tried (store in memory only; the demo
   stores nothing). When all four are done, show: "That's Sift. **Use it on your own folder →**" (link to
   `./app/` without `?demo`; the app opens the Welcome sheet).
3. **A persistent but small "Sample library · Use my own files" chip** in the top bar instead of the 40 px banner
   (on phones the banner currently overflows, B7).
4. **The rename story:** after "Give readable names" applies, show a before/after list animation (old name struck
   through, new name sliding in), then a toast "21 files renamed. Undo". This is the one moment that maps
   one-to-one onto the user's original request.
5. Make the placeholder rotate between the demo's own example queries (B9). In the real app, use `home.examples`.

### C10. Copy polish (small, UI only)

- Status pill: never start with "Up to date ·" followed by a problem. Use "3 files need attention" (warn tone) or say
  nothing. When a helper cannot be fetched on this site, say nothing in the pill and explain it once in Settings
  (B3).
- "Open copy" (web preview button) means nothing to a non-technical user. Use "Open" and explain in a tooltip that the
  browser opens a copy.
- "Badly named 12 → Give readable names" becomes **"12 files have unhelpful names. Name them for me"**.
- "Duplicates 1 files (752 bytes)" has a plural bug ("1 files") and should read "1 duplicate (752 bytes)".
- "Shelves" heading: drop it, or use "Browse". Remove the grey 12 px all-caps-like section titles in favour of 15 px
  semibold (keep the token scale: add `--fs-section: 15px`).

---

## D. Suggested order of work

| Phase | Items | Effort | Risk |
|---|---|---|---|
| **Now (bugs)** | B1 examples in the first session, B2 demo rename, B3 pill, B4 demo video, B11 selection bar, B14 quotes, B9/B10 copy, B7 phone top bar, B8 pre overflow | ~1 day | low; add Playwright checks for B1 and B2 |
| **First impression** | C1 landing hero crops + primary sample button + "never name a file again" tile; C2 splash; C3 Welcome with sample link and the "what Sift is doing" step | 2–3 days | landing must stay no-JS and CSP `default-src 'none'`; crops generated by the screenshots job |
| **Delight** | C4 first-run card, C8 motion, C9 guided sample tour, C5 "Names Sift fixed" + "Screenshots with text" shelves (UI only) | 3–4 days | reduced-motion; Mac shares Home, so test against HttpEngine |
| **Smarter content** | C6 smart-title rules, C7 suggested tags, C5 "Recently added" / "Things you said" / "On this day" | 3–5 days | shared core: both ports + vectors; label model licence for web |

## E. Constraints checked

- **Privacy:** none of the proposals adds a network request. Landing animations are CSS. Hero crops are self-hosted
  images. Reverse geocoding (C6.4) must use a bundled table, never an API.
- **Mac parity:** C3/C4/C5/C8/C10 are shared-UI changes that read existing engine data. The sample-library link hides
  behind a capability flag where unsupported. C6/C7 change shared core, so the Python and JS ports and vectors change
  together.
- **Licences:** web photo labels need a redistributable model (MobileCLIP-S0 is not). Until then the UI must not
  promise "Things in photos" on the web (B3).
- **Pages limits:** hero crops ≤ 200 KB in total. No new models.

## Process note (for anyone shooting screenshots)

CI uses `concurrency: ci-${{ github.ref }}` with `cancel-in-progress`, so **any push to main cancels a running
`workflow_dispatch` screenshots job.** My first dispatch was cancelled after 1.5 minutes by other agents' pushes. A
dispatch on a throwaway branch (as the UX critic did with `ci-audit-shots`) is not cancelled by pushes to main.
