# Sift v2 audit: interaction and usability

Role: UI critic, interaction and usability. No product code was changed.
Request: *"make the UI much better and the browser one much more powerful"*. Measured against the original brief:
*very powerful search options, nice but simple UI, very easy to organize and use, no paragraph-long titles.*

Evidence:

- **Code read:** `site/app/ui/` (app, store, keys, actions, every view, the search controller
  `views/preview/_search.js`), plus the capability flags in `engine/contract.js` and `engine/web/web-engine.js`.
- **Screenshots:** CI run 50661415132, the `screenshots` job: real BrowserEngine, the fixture library, Chrome on
  macOS. Three audit sets: the interaction set `audit/ux-*` (added for this audit to `tests/e2e/screenshots.mjs`),
  the design set `audit/a-*` and the first-impression set `audit/delight-*`. CI artifacts expire after 7 days, so
  the key shots are copied to [`docs/v2-audit/ux/`](ux/). They are cited below as **[ux/NN]**.
- **Not captured in this run:** the tag, rename, move, trash, save-search and dedupe-results steps, keyboard focus
  and the phone selection bar. A large preview (Space) left open covered the search field, so those steps timed
  out. The script now closes it (commit after this report). For those flows, the findings below come from the code.

Severity: **P0** = a dead end or a broken promise users will hit. **P1** = high friction on a core job.
**P2** = polish.

---

## 1. Top recommendations (ranked by impact on "very easy" and "very powerful")

1. **Fix the three dead ends first (P0).** (a) The browser says *"Up to date · download needed"* for ever, and
   Activity offers **"Download 0 bytes"** for a photo helper that is not published, so it can never be fetched
   ([ux/08], [ux/09]). (b) A search with a typo or a different spelling ends at *"Nothing contains harbor ferry
   timetabel."* with no suggestion, although "Harbour ferry timetable" exists ([ux/06]). (c) Saved searches and
   tags can never be renamed or deleted: the engine has `renameSaved`, `deleteSaved`, `renameTag` and `deleteTag`,
   but no view calls them.
2. **Make the search field a suggestion box (inline palette).** While you type, show a dropdown under the field
   with matching filters ("pdf" → *Only PDFs*, "last week", "in Taxes", "tag: receipts"), the top 5 files by
   name (instant), saved and recent searches, and actions ("Add folder", "Find duplicates", "Give readable names",
   "Undo"). This one feature solves filter discovery, syntax learning, hidden actions and keyboard power together.
   `⌘K` keeps focusing the field, which then shows the dropdown.
3. **Put a permanent filter bar on Home and on Results:** `Type ▾  Date ▾  Folder ▾  Tag ▾  More ▾`, with counts.
   Today, filters exist only after a search, behind "More filters…", and the chip row repeats chips that cannot
   narrow anything ("Photos 1" when there is 1 file; two different "Photos" chips at once, [ux/05]).
4. **Never show an empty, judgmental screen while the user is still typing.** Two letters gives *"0 files ·
   Nothing contains ha."* ([ux/02]). Show name matches, or a quiet "Keep typing…", until the query settles. When
   the query does settle with 0 results, show the closest matches (OR or fuzzy) instead of a blank page.
5. **Preview the top result automatically** in wide windows, as soon as the query settles. Today 40% of the window
   says *"Select a file to see why it matched."* on every search ([ux/02]–[ux/06]). The answer to "find my
   half-remembered thing" should appear with no click.
6. **Inline actions and a context menu on every result.** Show Tag, Star, Rename and ⋯ on hover, and the full action
   list on right-click or long-press. Add a hover checkbox for multi-select. Show the bottom selection bar only
   for 2 or more files. Today a single click always opens a "1 file selected" bar that repeats what the preview
   offers, and Rename, Move and Trash for one file sit behind the preview's ⋯ ([ux/07]).
7. **A smarter Home:** a first-run progress panel that says what is already searchable; working "Try searching"
   examples (they never appeared in any run); folders with "+ Add folder"; saved searches and tags as cards with
   counts and a ⋯ menu (rename, delete); a Cleanup card with sizes (duplicates, badly named, large, old
   screenshots); "Continue" (recently opened). Recent's middle column currently says "code" or "audio" eight
   times ([ux/01]).
8. **Wire the browser's Back and Forward buttons to the in-app history.** Use `history.pushState` with the query in
   the state object and an unchanged URL. That keeps SPEC §3.1's privacy rule (no queries in URLs or synced
   history). Today, after a few searches, the browser's Back button (or a trackpad swipe) leaves Sift entirely,
   and a reload loses the search.
9. **Drag and drop everywhere.** Drop a folder anywhere in the window to add it (today only the first-run Welcome
   sheet accepts drops). Drop results onto a tag on Home to tag them. Adding a second folder now means finding
   Settings behind an icon that looks like a sun or theme switch.
10. **Phone and narrow widths:** the top bar overflows. The status pill and Settings are cut off off-screen, and the
    page scrolls sideways ([ux/12]). Collapse the status pill to a dot, move Settings into a ⋯ menu, let the chips
    scroll inside their own row, and give the selection bar an icon-only mode.

---

## 2. P0: dead ends and broken promises

| # | What the user sees | Why | Fix |
|---|---|---|---|
| D1 | Status pill: **"Up to date · download needed"** permanently. Tiles and rows show a ◌ glyph ("Needs the photo helper"). Preview: *"Needs the photo helper, a one-time download. **Get it**"*. Activity: *"Things in photos · 0 of 7 photos · needs the photo model · **Download 0 bytes**"* ([ux/08]). The Helpers sheet does not list a photo helper at all ([ux/09]). | `mobileclip-s0` has `publish: false` in `shared/models-web.json`, so the browser can never download it. But `waiting.js` / `hitNeeds()` and Activity still treat its stage as "waiting on a download". | When a model is not offered by this engine, mark the stage "not available in the browser" (or give the browser engine a published, redistributable labels model; that is the engine audit's call). Remove the glyph, the "Get it" link, the pill suffix and the 0-byte button. Never show a download button whose size is 0. |
| D2 | `harbor ferry timetabel` gives *"Nothing contains harbor ferry timetabel."* and "Search tips (?)" ([ux/06]). A US/UK spelling difference plus one typo, and the file is invisible. | Did-you-mean only appears when the engine returns `didYouMean`. Here it returned nothing for a multi-word query. | Zero-result fallback: (1) a per-word correction ("harbour", "timetable"); (2) if still 0, a *closest matches* list (any word, or fuzzy), labelled "No file has all these words. Closest:". Also show *"Remove the word **timetabel** (finds 1)"*, the same pattern as "Remove filter" (`results.js renderEmpty`). |
| D3 | A saved search, once made, stays on Home for ever. A misspelt tag ("recipts") cannot be fixed. | `renameSaved`, `deleteSaved`, `renameTag` and `deleteTag` exist in `RPC_METHODS` on both engines; no view calls them (`grep` shows them only in `banners.js`'s no-notice list). | Home: a ⋯ on each saved chip and each tag chip (Rename…, Delete…). Also a "Tags" panel in Settings that lists tags with counts, rename, merge (rename onto an existing name) and delete. |
| D4 | First run: Home's "Try searching" examples (§3.4, the best teacher of what Sift can do) did not appear in any screenshot, including during the first minutes ([ux/01]; run artifact `audit/a-02-home-*`). | `showExamples()` needs `settings['ui.firstRunAt']`. The web leader writes it when the first root is added, but the UI's settings were read at boot. Likely no `settings` event follows the write, or `home().examples` comes back empty for this library. **Needs a check.** | Refresh settings after `addRoot`, or let `home()` decide visibility itself. Keep examples until the user has run about 5 searches, not for a fixed 7 days. |
| D5 | Grammar: *"Duplicates **1 files** (752 bytes)"* on Home. | `home.js`: `` `Duplicates ${fmt.count(d.files)} files` `` | Use `plural()`. |

---

## 3. Walking the core jobs

### 3.1 First run and adding folders

What works: the Welcome sheet is calm and honest ("Nothing is uploaded, ever."). The speech checkbox gives the real
size (96 MB). Dropping a folder works, and Home starts filling within 3 seconds ([ux/01]).

Friction:

- **Progress is a whisper.** After the folder is added, the sheet closes and a toast says *"Finding files in Sift
  fixtures… Names are searchable in a few seconds."*. After that, the only feedback is a 28-character pill
  ("Reading photos · 3 left"). Shelves pop in and reorder as stages finish ([ux/01] vs run artifacts `audit/ux-02`, `ux-03`), so the
  page moves under the cursor. P1.
  **Proposal:** a first-run card at the top of Home until the first full pass ends, for example:
  *"Reading Sift fixtures: 65 files. ✓ Names and documents are searchable now. Photos: 3 of 7 · Recordings: 2
  of 6 (about 2 min). Keep this tab open."* Show a per-stage bar, and a link per stage to try it ("Search text in
  photos →"). When a heavy stage finishes, toast *"Speech is searchable now: try **said:** …"*. Keep shelf order
  stable (fixed order; reserve space for empty shelves, or fade them in at the end).
- **One folder at a time, and no visible way to add more.** "Choose a folder" picks one. After that, adding a folder
  means Settings → Sources, behind the top-right icon, which is drawn as a circle with rays (`icons.svg#i-gear`)
  and reads as a theme toggle. There is no "Add folder" on Home, and dropping a folder on the main window does
  nothing (only `welcome.js` has a drop handler). P1.
  **Proposal:** a window-wide drop target ("Drop to add to Sift"); "+ Add folder" on Home's folder line; the same
  action in the search dropdown and the ⋯ menu; a real gear glyph.
- **"Restore tags from a backup file…"** is the second action on a first-run screen. Very few first-time users
  need it. Move it to a small link under the sheet, or into Settings → Privacy. P2.

### 3.2 Typing a half-remembered thing and finding it

What works: results arrive as you type (120 ms debounce); four letters already finds "harbour" files by name and
content ([ux/03]); highlights are clear; the kind word "photos" turns into an *Only Photos (4)* chip ([ux/05]); the
→ key accepts the first chip.

Friction:

- **The 1–2 letter state is a dead end.** "ha" gives *"0 files · Nothing contains **ha**."* ([ux/02]). The
  `names` tier hint ("Type 3+ letters to search inside files") never shows because the result is empty. P1.
  **Proposal:** under 3 characters, show the dropdown (rec. 2), with name matches and recent searches, and never
  the no-results page.
- **Partial words lose their explanation.** For "harb", `lib.rs` and `book.epub` are listed with no reason line
  ([ux/03]). For "harbour" the same rows say *"In code: …"* and *"In text: …"*. A result with no "why" looks like
  noise. P1: the engine should return a reason for prefix matches. If it cannot, label them "Matched part of a
  word".
- **No suggestions while typing.** "type:" shows the whole library with no hint of what can follow ([ux/04]).
  Natural phrases work ("last week"), but nothing tells you so. P1. This is the core of rec. 2.
  **Dropdown content, in order:**
  1. *Filters*: from the typed text, `filetypes.json` aliases, facets, `listTags()`, roots and languages. "pdf" →
     Only PDFs (12); "inv" → tag *invoices* (4); "tax" → folder *Taxes* (31); "last" → Last week / Last month;
     "py" → Python files (9).
  2. *Files*: the top 5 name or title matches, each opening directly.
  3. *Saved searches* and *recent searches* (kept in the engine's settings, local only, with a clear-history
     control).
  4. *Actions* (any text, or after ">"): Add folder, Find duplicates, Give readable names, Undo last change,
     Activity, Settings, Shortcuts.
  ↓ moves into the list; Enter applies; Esc closes the dropdown before clearing the text. The dropdown uses the
  same pill model, so "Only PDFs" becomes a pill exactly like a chip click.
- **No answer without a click.** See rec. 5: preview the first result when the query settles (wide windows only;
  narrow windows keep their slide-over on Enter).
- **Smart titles in curly quotes** (*“Build failed: missing semicolon…”*, *“Photo · 1 Jun 2024, 12:…”*) read like
  quotations, and look odd next to real file names. P2. Show the smart title plainly, with a small "auto" marker or
  the real file name under it (as the list rows already do), rather than quotes. Coordinate with the visual
  critic.

### 3.3 Understanding why it matched

What works: every row has a reason line (*Text in photo*, *Said at 0:10*, *In code: …*, *Page 3*) with a snippet.
The preview's "Why it matched" list jumps to the place; `[` and `]` step through matches; the photo shows a box
around the matching line (`docs/screenshots/final-1-web-text-in-photo.png`).

Friction:

- **Raw index text leaks into snippets.** *"In code: Harbour Harbour ferry_timetable_rs ferry timetable rs"*,
  *"In code: compute_berth_allocation Vessel tide_height tide height compute_berth_allocation…"* ([ux/07],
  `final-4-web-code-search.png`): that is the split-identifier search text, not code. *"Details Lantern Waltz Pelican Brass Harbour
  Nights"* is unlabelled metadata. P1.
  **Proposal:** for code, show the source line with its line number (`22  def compute_berth_allocation(…)`). For
  metadata, show labelled fields ("Album: Harbour Nights · Artist: Pelican Brass").
- **"Why it matched" is often below the fold**, under the media and the code outline (`final-4-web-code-search.png` shows it cut off
  behind the selection bar), or hidden in the large preview ([ux/15]). P2. Show a one-line "Why"
  summary in the preview header (the best reason with its jump link), with the full list where it is.
- **Duplicated "why" for recordings:** the transcript already highlights the line, then "Why it matched" repeats
  it, then a lone "0:12" line follows (the facts line holding only the duration) (`docs/screenshots/final-2-web-said-in-recording.png`). P2. Merge them, and drop
  the facts line when its only fact is already in the player.
- **"+1 more"** on a row is not clickable. Make it open the preview scrolled to the match list. P2.

### 3.4 Previewing and playing at the moment

What works (a real strength; keep it): audio and video start 2 s before the spoken or on-screen match, with the
transcript line highlighted; K/J/L and Space (large preview) work; PDF pages and photos are boxed at the match.

Friction:

- **"Open copy"** (browser) does not say what happens. `openFile` opens a new tab for types the browser can show
  and downloads the rest. P1 wording: "Open in new tab" or "Download", decided by kind, with ⌥ for the other.
- **The large preview is not a dialog.** It is a body class (`preview-large`), with no `role="dialog"`, no focus
  trap and no `aria-modal`, although it covers the whole window ([ux/15]). P2 (accessibility).
- **Preview with several files selected** shows only the anchor file ([ux/10]). P1 for organizing.
  **Proposal:** a multi-selection summary ("3 files · 1.2 MB · 2 documents, 1 presentation"), their common and
  partial tags, and big buttons for Tag, Rename 3 with readable names, Move and Trash.
- In the browser `markOpened` is never called (it is gated on `openWithDefaultApp`), so a future "Continue" or
  "recently opened" section would be empty. P2: call it for tab opens and downloads too.

### 3.5 Filtering without syntax

What works: the chips are built from facets; a pill's popover swaps the type, date or size, or excludes it
([ux/14], a good pattern); "More filters…" offers everything without syntax ([ux/11]), including
"Found in: What was said / Text in images & videos", which is powerful.

Friction:

- **Filters only exist after you search.** Home has shelves, but no Type, Date or Folder controls. "More filters…"
  only appears in the chip row of a result, and its key **F** only works when focus is in the results list
  (`chips.js` registers it in the `list` scope), not from the search field where users are. P1 → rec. 3.
- **Chips that cannot narrow anything:** "Photos 1" when there is 1 result (`docs/screenshots/final-1-web-text-in-photo.png`); "Recordings 1" (`docs/screenshots/final-2-web-said-in-recording.png`);
  *Only Photos (4)* next to *Photos 1* (kind group vs. category, same word, [ux/05]). P1. Hide a chip whose count
  equals the total. Name categories distinctly ("Camera photos" vs "All pictures").
- **The More filters popover is long** (8 sections, it scrolls at 900 px height, [ux/11]). The date range needs
  "Apply" while every other option applies at once. Folder lists both the root and its subfolders with no
  hierarchy. P2. With a filter bar, each section becomes its own short dropdown. The date range applies on change.
- **Natural dates are invisible until they happen.** "photos 2024" searches the text "2024" in titles ([ux/05])
  instead of offering *Taken in 2024*. P2: the dropdown should offer "2024 → date: 2024".
- **No sort by size or name** (a v1 non-goal). For cleanup ("what is eating space?") a *Largest first* sort, or a
  Size column in list view, is the single most requested file-manager feature. P2. Engine work is small (ORDER BY
  size), and it is shared-core logic, so both ports are needed.

### 3.6 Tags, collections and saved searches

What works: T tags the selection; the popover autocompletes and shows partial tags dashed; tags are never written
into files (stated in the popover); suggested tags appear in the preview; ☆ Save search names itself from the
query.

Friction:

- **D3**: no rename or delete for tags or saved searches. P0.
- **Suggested tags are a puzzle:** a chip reading *"recordings +   ×"* has two tiny targets inside one pill
  (`docs/screenshots/final-2-web-said-in-recording.png`). P2. Make the chip itself the "add" action (with a ＋ icon before the text), and the × a separate,
  visually lighter control, or move dismissal into a hover menu.
- **Saved searches are second-class on Home:** a single line of quoted chips, with no count and no "new since last
  time". P1 → rec. 7. A saved search is the "collection" users expect: show it as a card with its live count and a
  "3 new" badge (the engine already counts new matches for live refresh).
- **There is no way to see all tags** except More filters → Tag (the first 30). P2: a Tags shelf on Home, and the
  Settings panel from D3.
- Save search uses ⌘S, which in a browser is "Save page". It works because it is intercepted, but it collides
  with muscle memory and is not shown in the UI except in a tooltip. Fine to keep; also add it to the ⋯ and the
  dropdown.

### 3.7 Organizing: rename, move, trash, dedupe and undo

What works: every change is previewed with exact names; skipped files are listed with reasons; trash goes to a
recoverable folder; History keeps 90 days; "Give readable names" exists on Home; the dedupe sheet explains each
strategy ([ux/16]).

Friction:

- **The headline organize feature is a small link:** *"Badly named 12 → Give readable names"* on Home's last line.
  The brief says *"so I don't need to give paragraph long titles to each file"*. P1: make it a Cleanup card on
  Home ("12 files have names like IMG_4821.jpg. Give them readable names →"), offer it in the dropdown, and
  suggest it in the preview of a junk-named file ("Rename to *WiFi password - lighthouse4821.jpg*?" with one
  click).
- **Single-file Rename, Move and Trash** are behind the preview's ⋯ ([ux/07]) or the bottom bar. With inline
  actions (rec. 6), R on a row and right-click → Rename… are equally discoverable.
- **Undo is two steps right after a change:** the toast's *Undo* opens a preview sheet that you then confirm
  (`organize.js reportDone → previewUndo`). The safe preview makes sense from History. Straight after the action,
  the user has just seen the plan. P1: the toast's Undo should apply directly, with the preview kept for History
  and ⌘Z on older batches.
- **The dedupe sheet does not say how much it frees** before "Preview" ([ux/16]; e.g. "1 group · 752 bytes").
  P2: put the count and the bytes on the primary button ("Preview: free 752 bytes").
- **Move (browser) is limited to the same root** (a §1.3 non-goal). The sheet says so ("Pick a folder inside the
  same folder you added."). Fine. Add "New folder…" in the tree if it is missing (not verified in this run).
- **No organizing by rule.** "Very easy to organize" eventually wants "Move all screenshots older than 30 days
  into Screenshots/2024" (a non-goal for v1). A first step that keeps the user in control: *"Organize these N
  results…"* in the results ⋯, opening the move sheet with the date-subfolder template pre-filled. P2.

### 3.8 Keyboard

What works: a complete and well-documented map (`?` sheet); single letters never fire while typing; `[ ]`
matches; J/K/L media; ⌘A in the list; Esc unwinds layers in a sensible order.

Friction:

- **The list scope is hidden.** S, T, R, M, F and G only work after ↓ moves focus into the results. From the search
  field (where focus usually is), F does nothing. P2: let F, and a few others, also work from the search field when
  the text is empty, or make them `Alt+letter` there. The empty preview's hint already says "↑ ↓ to move". Add
  "F for filters".
- **⌘K only focuses the field.** In 2026, users expect ⌘K to open a command palette. With rec. 2, ⌘K focuses the
  field and opens the dropdown with actions. P1 (part of rec. 2).
- **No keyboard path to row actions other than letters**: there is no context menu key (Shift+F10, or the Menu
  key) for the active row. P2 with rec. 6.
- **⌘[ and ⌘]** are the in-app back stack. In Chrome on macOS those keys are also the browser's Back and Forward,
  so they now do different things depending on focus. Rec. 8 makes them agree.

### 3.9 Narrow windows and phones

The 1,000 px slide-over design works on a laptop. Phones were a v1 non-goal, but the public browser app will be
opened on phones, and the first impression matters.

- **The top bar overflows at 390 px** ([ux/12]): the placeholder is truncated, the status pill is cut off ("Up to
  date · down"), Settings is off-screen, and the page scrolls sideways. P1.
- The chip row overflows instead of scrolling inside itself ([ux/13]). The selection bar's six text buttons cannot
  fit (that step was not captured in this run; code: `selection.js` renders text labels at every width). P1.
- Recent rows squeeze the title to "Lecture part …" because the folder and date columns keep their width
  ([ux/12]). P2: stack the meta under the title below 600 px (as result rows already do).
- **Touch:** no long-press, no checkboxes, and ⌘/Shift-click is the only multi-select, so phones and tablets
  cannot select several files. P1 with rec. 6 (hover checkboxes become always-visible on `pointer: coarse`).
- **The preview slide-over covers the search field at under 1,000 px and is not a dialog.** That is fine as a modal
  pattern, but it should be announced as one (`role="dialog"`, focus moved into it and returned on close).

### 3.10 Accessibility (beyond the above)

- **Good:** an ARIA listbox with `aria-activedescendant`; polite live announcements of the result count; dialogs
  for sheets; `:focus-visible` rings; reduced-motion support; capability-hidden controls are really `hidden`.
- **The status pill when idle** is an unlabelled 28 px grey dot. Its accessible name exists ("Activity: up to
  date"), but sighted users get no hint that it opens Activity. P2: show "Activity" on hover or focus, or a small
  label.
- **The lock icon** ("In this browser") is a `role="img"` with a tooltip only, and it is not focusable. Make it a
  button that opens Settings → Privacy ("What Sift stores, and where"). It is the product's main promise. P2.
- **Grid tile captions** are cut off with no full name except through `aria-label`. Add `title` for mouse users.
  P2.
- **Colour-only status:** the busy, ok and warn dots differ by colour (the warn pill also adds a border). P2: add
  the glyph shape used elsewhere (◌ and ⚠).

---

## 4. Designs for the big proposals

### A. Search field with suggestions (inline palette)

```
┌────────────────────────────────────────────────────────────────────┐
│ 🔍  inv▏                                                    ⌘K     │
├────────────────────────────────────────────────────────────────────┤
│ FILTERS   🏷 tag: invoices (4)   📁 in: Invoices (12)   📄 PDFs     │
│ FILES     Invoice.java · code        parse_invoice.py · code       │
│           bundle.zip › invoices/march-kestrel.pdf                  │
│ RECENT    "invoice march"   lang:python invoice                    │
│ ACTIONS   ↳ Find duplicates  ↳ Give readable names  ↳ Add folder…  │
└────────────────────────────────────────────────────────────────────┘
```

- Data: `facets(q)`, `listTags()`, `store.roots`, the `filetypes.json` aliases, `listSaved()`, a local recent list,
  and the names tier of `search()`. No new engine method is needed except storing recent searches (a settings key,
  shared by both ports, `SETTINGS_KEYS` + `DEFAULTS` + parity vectors).
- Mac and browser alike. Capability-gated actions are hidden (no "Give readable names" without `renameFiles`).
- The chip row stays for *refining*; the dropdown is for *composing*.

### B. Filter bar

`Type ▾  Date ▾  Folder ▾  Tag ▾  Starred ☆  More ▾` sits under the field on Home and Results. Each opens a short
list with counts from facets; the active state shows on the button ("Type: PDFs ×"); pills stay the single source
of truth. The "More filters…" sections become the dropdowns. "Found in" belongs in More (power users).

### C. Home v2 (top to bottom)

1. First-run or still-reading card (3.1), replaced by "Try searching" (D4) when idle.
2. **Continue**: the last 4 files opened, then Recent (8), with kind and size instead of a folder word.
3. **Saved** as cards: name, live count, "N new".
4. **Shelves**, in a stable order, with sub-links (as now).
5. **Tags**: cards or chips with counts, with ⋯ Rename / Delete.
6. **Cleanup**: Duplicates (N files, size) · Badly named (N) → Give readable names · Large files (> 100 MB) ·
   Screenshots older than 90 days. Each card has its primary action.
7. **Folders**: each root with its count and state, plus "+ Add folder" (drop target too).

### D. Inline actions, context menu, checkboxes

- A row hover toolbar on the right: ☆ (already there) + Tag + ⋯. Right-click or long-press: Open · Open in new
  tab/Download · Reveal (Mac) · Tag… · Rename… · Move… · Trash · Copy path (Mac) · "Show everything in
  ‹folder›" · "Find similar names".
- A checkbox appears in the thumbnail corner on hover; it is always visible on touch and once anything is selected.
- The selection bar only appears for 2 or more files (or after a checkbox click). The preview handles one file.

### E. Drag and drop

- Window-wide: dragging a folder over the window shows an overlay, "Drop to add to Sift" (browser: FS Access
  handle; Mac: `droppedPaths`). Dragging files shows "Drop to find these in Sift" (a name search).
- Drag result rows onto a Home tag card → tag them; onto a folder in the Move sheet → plan the move.

### F. Progress feedback

- Pill: keep it short, but add a determinate ring (the share done) and the ETA when steady.
- Home card during first run (3.1). Activity: per-stage progress bars, not just counts.
- Results: the "Still reading: 3 photos. Results will update." line exists. Also show it as a subtle row at the top
  of an empty result ("Nothing yet. 3 photos are still being read.").

### G. Browser history

`pushState({q, pills, layout, previewId}, '', location.href)` on each committed query; `popstate` restores it.
The URL never changes, so nothing reaches synced history (SPEC §3.1). Restore the last query from `sessionStorage`
on reload (local to the tab).

---

## 5. Wording fixes

| Now | Problem | Suggested |
|---|---|---|
| "Up to date · download needed" | Unclear what or why; permanent in the browser (D1) | Remove when nothing can be downloaded; else "Speech helper available" |
| "Needs the photo helper, a one-time download. Get it" | Cannot be got (D1) | Hide, or "Not available in the browser" |
| "Download 0 bytes" | Broken (D1) | Never show a 0-byte download |
| "Open copy" | Does not say tab or download | "Open in new tab" / "Download" |
| "Duplicates 1 files (752 bytes)" | Grammar (D5) | "1 duplicate (752 bytes)" |
| "Nothing contains **ha**." | Judgmental mid-typing | "Keep typing to search inside files" + name matches |
| "Keep one of each…" | Not obvious it means duplicates | "Remove duplicates…" (subtitle "keep one of each") |
| "Badly named 12" | Slightly scolding | "12 files with unclear names" |
| "Select a file to see why it matched." | Shown on every search | Auto-preview (rec. 5); otherwise "Pick a result to preview it" |
| "Things in photos" / "photo model" / "photo helper" | Three names for one feature | One name: "Photo labels" |
| "Sift fixtures › photos" | Fine; but the root name is repeated on every preview | Show the root only when there is more than one |

---

## 6. "Make the browser one much more powerful": what the UI must expose

The engine audits cover capability. On the UI side, each new engine power needs a visible entry point, or it
stays invisible like today's hidden power:

- **Search by meaning** (if v2 adds embeddings): a single "Also show similar results" toggle in the field, or a
  section below the exact results headed "Related", labelled as such, so exact matches stay predictable.
- **Photo labels / CLIP** (if a redistributable model ships): appears in the dropdown ("dog" → *Photos that look
  like: dog*), on the Photos shelf, and as "Looks like" facts. Until then, D1.
- **More speech languages:** the Helpers sheet already offers "Speech (many languages)". Surface it where it
  matters: in Activity when a recording yields almost no words, and in the preview of a near-empty transcript
  ("Is this not in English? Get the multi-language speech helper (80 MB)").
- **Scale** (if the 25k-file target rises): virtualised lists already scale. The filter bar and the dropdown are
  the main way to narrow large result sets; "1,000+ matches. Add a word or a chip" becomes "…or pick a filter ▾".

---

## 7. Mac app compatibility

Everything above is pure UI over existing engine methods, except: recent searches (a settings key) and sort by
size (shared-core `plan` and `search_flow`, Python plus the JS port, with parity vectors). Capability flags already
cover the differences: Reveal and Copy path (`revealInFileManager`), Rename and Move (`renameFiles`,
`moveFiles`), Open vs Download (`openWithDefaultApp`), drop handling (`nativeFolderDialog` / `directoryPicker`).
Browser history (G) is a no-op in the Mac shell's webview beyond the in-app stack.

---

## 8. Roadmap

| Priority | Item | Impact | Effort | Main files |
|---|---|---|---|---|
| P0 | D1 unavailable helper treated as "download needed" | trust | S | `ui/waiting.js`, `views/activity.js`, `views/topbar.js` (statusPill), `views/results.js` (pendingGlyph), `views/preview.js` (factsLine) |
| P0 | D2 zero-result fallback + per-word correction | search power | M | engine `core/search_flow` (both ports), `views/results.js` renderEmpty |
| P0 | D3 rename/delete tags and saved searches | organize | S | `views/home.js`, `views/settings.js` |
| P0 | D4 examples on first run; D5 plural | first run | S | `views/home.js`, `views/welcome.js` |
| P1 | Search suggestions dropdown (rec. 2) | discovery, power, keyboard | L | new `views/suggest.js`, `views/topbar.js`, `_search.js`; settings key for recents |
| P1 | Filter bar (rec. 3) + hide non-narrowing chips | filtering without syntax | M | `views/chips.js`, `css/chips.css` |
| P1 | Typing state < 3 chars; reasons for prefix matches | finding | S–M | `views/results.js`; engine reason for prefix hits |
| P1 | Auto-preview the top hit (wide) | finding | S | `views/results.js` / `_search.js` |
| P1 | Inline row actions, context menu, checkboxes, bar for 2 or more only (rec. 6) | organize, touch | M | `views/results.js`, `views/selection.js`, `css/results.css` |
| P1 | Multi-selection summary in the preview | organize | M | `views/preview.js` |
| P1 | Undo from the toast applies directly | organize | S | `views/organize.js` |
| P1 | Clean code and metadata snippets | why it matched | M | engine snippet (both ports), `format.js` |
| P1 | Home v2 (rec. 7) incl. first-run progress card | ease | M | `views/home.js`, `css/home.css` |
| P1 | Browser Back/Forward via pushState (rec. 8) | browser ease | S | `_search.js`, `app.js` |
| P1 | Window-wide drop to add folders (rec. 9); real gear icon | adding folders | S | `views/welcome.js` (extract handler), `app.js`, `icons.svg` |
| P1 | Phone top bar, chips row, selection bar (rec. 10) | mobile | M | `css/topbar.css`, `css/chips.css`, `css/selection.css` |
| P1 | "Open copy" → tab/download wording | clarity | S | `views/preview.js` |
| P2 | Sort by size / Size column | cleanup power | M | shared core (both ports), `views/results.js` |
| P2 | "Why" summary in the preview header; merge the transcript "why" | why it matched | S | `views/preview.js` |
| P2 | Large preview and slide-over as dialogs; idle pill label; lock → Privacy | a11y | S | `views/preview.js`, `views/topbar.js` |
| P2 | Suggested-tag chip redesign; dedupe size on the button; date range without Apply | polish | S | `views/preview.js`, `views/organize.js`, `views/chips.js` |
| P2 | `markOpened` in the browser; "Continue" section | Home | S | `views/preview/_common.js`, `views/home.js` |

S = under a day, M = 1–3 days, L = about a week, for one engineer with tests.

---

## 9. Notes for whoever implements this

- **Screenshots:** `tests/e2e/screenshots.mjs --final` now shoots the interaction set as `audit/ux-*.png`, after the
  design set. Extend it with each new state (dropdown open, filter bar, context menu, checkboxes, phone selection
  bar) and look at the PNGs before calling a change done.
- **CI concurrency:** pushes to `main` cancel a running `workflow_dispatch` screenshots job (same concurrency group,
  `ci-${{ github.ref }}`). With several people pushing, a run on main rarely survives the ~20 minutes it needs.
  This audit dispatched on a temporary branch pointing at main (then deleted it). Consider giving the screenshots
  job its own concurrency group, or `cancel-in-progress: ${{ github.event_name != 'workflow_dispatch' }}`.
- **Screenshot script trap:** at under 1,000 px the preview is a slide-over that covers the search field, and the
  large preview (Space) covers everything. Neither is a `[role=dialog]`, so cleanup that only presses Escape for
  dialogs leaves them open (the design set's `narrow-900` step failed this way in run 50661415132).
