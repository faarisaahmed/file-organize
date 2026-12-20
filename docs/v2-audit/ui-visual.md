# Sift v2 audit: visual design

Role: UI critic (visual design). Scope: how the shared UI (`site/app/ui`) looks, in light and dark, judged against
premium Mac and web apps (Raycast, Linear, Arc, Apple Photos, Things). I changed no product code. This is a proposal
for a single, consistent visual refresh that stays "nice but simple".

**Evidence**
- CI screenshots job, run 50661415132 (Chrome on macOS, real BrowserEngine, fixture library, 1440x900). The design-audit
  set `audit/a-NN-<scene>-<light|dark>.png` was added to `tests/e2e/screenshots.mjs` for this audit (commit aca3ed4).
  It covers Welcome, Home, text in a photo, said in a recording, on screen in a video, a scanned page, a PDF, a DOCX,
  code, grid, no results, More filters, a 3-file selection, and the Settings, Activity and Shortcuts sheets. From the
  same run I also used the `ux-*` set (indexing, phone 390 px) and the `delight-*` set (landing). The `narrow-900`
  state failed in that run; `ux-17-phone-results` covers narrow layouts instead.
- `docs/screenshots/*.png` (v1 web and Mac sets).
- Every stylesheet: `tokens.css`, `base.css`, `css/*.css` (15 files), `icons.svg`, and the view code where layout is
  set from JS (`views/results.js` tile maths, `views/preview.js` section order, `views/preview/_common.js` titles).

Screenshot names in this report are the files in that artifact (`a-03-…` and so on). To see them again, dispatch CI
`screenshots` and run `gh run download <id> -n screenshots`.

---

## 1. Verdict

v1 is honest, legible, accessible and consistent in its spacing. It does not look broken anywhere. But it looks like a
**well-built web admin page, not a premium app**. Six things cause most of that:

1. **Flat hierarchy.** Almost all text is either 14px/600 or 12px grey. Titles, labels, snippets, section headings and
   metadata compete at the same two levels. The part of the screen that sells the product (*why it matched*, the
   snippet with the highlighted words) is 12px and often below the fold (a-06, a-07, a-09).
2. **Grey sameness in the file icons.** Every file is a grey 40px square holding a 16px glyph. Home "Recent" is eight
   identical `</>` squares (a-02). A list of documents is twelve identical page squares, whether DOCX, KEY, PAGES,
   EPUB or HTML (a-13). Code language detection, a headline feature, is invisible in the list.
3. **Too much chrome.** There are four horizontal bands before and after the content: toolbar (70px), chip row (35px),
   results header (44px) and a full-width selection footer (52px). The footer appears as soon as one file is clicked,
   which is every time you preview something. On top of that, a 40% preview column shows "Select a file…" whenever
   nothing is selected, including when there are zero results (a-10, a-11).
4. **Dark mode is the light theme with the colours inverted, and its surfaces collapse.** `--line` equals
   `--bg-raised` (#2C2C2E on #2C2C2E: 1.00:1), so popovers and cards lose their edges. `--bg-sunk` is *darker* than
   `--bg`, so the search field and preview pane read as holes, not raised surfaces. The match highlight becomes a muddy
   olive. The primary button is pale periwinkle with dark text (a-03 dark, a-04 dark).
5. **Media presentation feels unfinished.** Chrome's stock grey audio pill sits inside a bordered card (a-04). Grid
   tiles are fixed at 160px and left-aligned, leaving about 150px of dead space on the right (a-10). Nearly every tile
   carries a "needs helper" ring. Generated titles are wrapped in curly quotes. The OCR box clips glyphs (a-03).
6. **Too many component variants.** There are two button systems (global `button` in base.css and `.btn` in
   toasts.css), two `.icon-btn` definitions, two menus (`.p11-menu` and `.menu`), and seven pill-like components
   (`.chip`, `.qpill`, `.pill`, `.badge`, `.state-chip`, `.glob-chip`, `.tag-chip`) with heights of 22, 24, 26 and
   28px. Controls drawn with text glyphs (`×`, `‹ ›`, `···`, `✓`, `◆`) and list/grid icons drawn with CSS gradients
   sit next to the SVG sprite. Small mismatches like these add up to the "web page" feel.

There is also one plain bug in the icons: **the Settings "gear" is drawn as a sun** (a circle with 8 rays; see
`i-gear` in `icons.svg`), so in the top bar it reads as a light/dark toggle.

---

## 2. Top recommendations (ranked)

1. **New token set with real elevation in dark mode** (section 3). Translucent hairlines, a lighter (not darker)
   "sunk" surface in dark, a split between `--accent` (text) and `--accent-fill` (buttons) with white text on blue in
   both themes, an amber highlight with dark text in dark mode, and two-layer shadows.
2. **Type scale with a medium weight and a 13px "snippet" size.** Add `--fs-small: 13px` and weight 500. Row titles
   drop from 600 to 500. Snippets and "why it matched" go up to 13px in `--text`. Section headings become 13/600 in
   `--text`, not 12/600 grey. Hierarchy then comes from size and colour, not boldness everywhere.
3. **Tinted kind tiles with extension and language badges.** Each kind gets one hue, used only as a 12% tint behind
   its icon. Code shows the language (`PY`, `GO`, `KT`, `RS`). Documents show the extension (`DOCX`, `KEY`, `PDF`).
   This is the biggest single gain in how quickly a list can be scanned, and it makes "recognises programming
   languages" visible. Icons stay distinct, so colour is never the only signal. This needs a §3.11 amendment.
4. **Merge the chip row and results header into one filter bar.** Show the selection bar only for 2 or more files, as a
   floating capsule. Hide the preview column until a file is focused, and always hide it when there are no results.
   This gives back about 130px of height and about 40% of the width when idle.
5. **Reorder the preview pane:** header (with the actions inside it) → *Why it matched* card → media → kind details →
   facts grid → tags. Remove the card-inside-a-pane wrappers.
6. **Fluid grid with Photos-style tiles.** Tiles fill the width (minimum 168px). Videos get a duration badge, not a
   central play disc. The match reason sits on a bottom gradient inside the image. Drop the "needs helper" glyph on
   tiles. Titles lose their quotes.
7. **A custom slim audio player** with match ticks on the scrubber. Timestamps become a tabular sans column, not mono
   `[0:10]` brackets.
8. **One component kit** (`css/components.css`): buttons (sm/md/lg), icon button, chip, badge, menu, kbd, input,
   segmented control, and one focus ring. Reset the global `button` style in base.css.
9. **Icon sprite from 24 to 36 glyphs:** a real cog, plus x, plus, chevrons, more, list, grid, bookmark, open, copy,
   undo and sliders. Remove every text-glyph control. Use one app mark everywhere (today there are three: ◆ CSS
   diamond, "◆" character, and the landing's magnifier).
10. **Motion and loading polish:** a 200ms sheet/popover entrance, a crossfade when the preview changes, thumbnails
    that fade in, skeleton rows while results load, and a 2px indexing progress line under the toolbar. All of it
    stays off under `prefers-reduced-motion`.

---

## 3. Revised design tokens (exact values)

Replace `site/app/ui/tokens.css` with the following. Names that exist today keep their meaning where possible, so
the migration is mechanical. **New tokens are marked ★.** Contrast figures are WCAG ratios that I computed for these
exact values (appendix A).

```css
:root {
  /* type: system font only (no web fonts, CSP font-src 'self' unchanged) */
  --font: system-ui, -apple-system, "Segoe UI", sans-serif;
  --mono: ui-monospace, "SF Mono", Menlo, monospace;
  --fs-display: 24px;   /* ★ welcome / empty-library headline */
  --fs-title: 18px;     /*   sheet titles, preview title (was 20 sheets / 17 preview) */
  --fs-input: 16px;     /*   search field (was 15) */
  --fs-body: 14px;
  --fs-small: 13px;     /* ★ snippets, why-it-matched, transcript, menu items */
  --fs-meta: 12px;
  --fs-micro: 11px;     /* ★ kbd, badges, extension/language badges (replaces --fs-pill) */
  --fw-regular: 400;    /* ★ */
  --fw-medium: 500;     /* ★ row titles, chips, buttons, labels */
  --fw-bold: 600;       /* ★ headings, counts, primary buttons */
  --lh-tight: 1.25;     /* ★ rows, titles */
  --lh: 1.4;            /* ★ body (base.css 1.35 -> 1.4) */
  --lh-read: 1.6;       /* ★ reading view, transcript */
  --track-title: -0.011em; /* ★ titles >= 18px */

  /* space: 4 px grid, plus the two half steps the CSS already uses as literals */
  --s05: 2px;  /* ★ */
  --s1: 4px;
  --s15: 6px;  /* ★ (replaces ~40 literal 6px values) */
  --s2: 8px;
  --s3: 12px;
  --s4: 16px;
  --s5: 24px;
  --s6: 32px;
  --s7: 48px;  /* ★ empty states, Home top padding */

  /* sizes */
  --h-toolbar: 56px;      /* ★ */
  --h-search: 40px;       /* ★ (was 38) */
  --h-bar: 44px;          /* ★ filter bar, selection capsule */
  --h-control: 30px;      /* ★ buttons, segmented */
  --h-control-sm: 24px;   /* ★ */
  --h-chip: 26px;         /* ★ the only chip height */
  --h-row: 64px;          /* ★ (one density, unchanged) */
  --thumb-row: 44px;      /* ★ (was 40) */
  --tile-min: 168px;      /* ★ fluid grid minimum (was fixed 160) */

  /* radii */
  --r-xs: 4px;   /* ★ kbd, highlight boxes, badges */
  --r-s: 6px;    /*   menu items, small buttons (was 4) */
  --r: 8px;      /*   buttons, inputs, rows, thumbnails */
  --r-l: 12px;   /* ★ cards, media, sheets, popovers, selection capsule */
  --r-pill: 999px;

  /* colour: light */
  --bg: #FFFFFF;                       /* window, results */
  --bg-pane: #FAFAFB;                  /* ★ preview pane, settings nav */
  --bg-sunk: #F4F4F6;                  /*   wells: search field, code, thumb placeholder (was #F5F5F7) */
  --bg-raised: #FFFFFF;                /*   popovers, sheets, why-card */
  --bg-hover: rgba(15,15,20,.045);     /* ★ every hover */
  --bg-selected: rgba(62,99,221,.10);  /* ★ selected rows/items (was accent-weak .12) */
  --line: rgba(15,15,20,.08);          /*   hairlines; translucent so it works on every surface */
  --line-strong: rgba(15,15,20,.14);   /* ★ input and secondary-button borders, chips */
  --text: #18181B;                     /* 17.7:1 on bg */
  --text-2: #5F5F67;                   /* 6.3:1 on bg, 5.9:1 on pane (was #6E6E73, 4.66 on sunk) */
  --text-3: #8A8A93;                   /* ★ placeholders, tertiary meta only (3.4:1; never essential text) */
  --accent: #3451C7;                   /*   links, accent text, active icons (6.7:1) */
  --accent-fill: #3E63DD;              /* ★ primary button, OCR box, toggles, progress (white text 5.2:1) */
  --on-accent: #FFFFFF;                /* ★ text on accent-fill (code today uses var(--bg): replace) */
  --accent-weak: rgba(62,99,221,.10);
  --focus: 0 0 0 3px rgba(62,99,221,.30); /* ★ the one focus ring (box-shadow) */
  --mark: #FFE38A;
  --mark-text: #18181B;                /* ★ */
  --warn: #B4530A;                     /* 5.0:1 */
  --danger: #C62828;
  --ok: #1F883D;
  --shadow-1: 0 1px 2px rgba(15,15,20,.06);                       /* ★ raised cards, segmented thumb */
  --shadow: 0 0 0 1px rgba(15,15,20,.06), 0 4px 12px rgba(15,15,20,.08), 0 16px 40px rgba(15,15,20,.12);
  --scrim: rgba(250,250,251,.60);      /* ★ sheet backdrop (with blur 2px) */
  --overlay: rgba(0,0,0,.55);          /* ★ text over media: duration badge, reason gradient */

  /* kind tints (★, see §4.10). Used ONLY as icon colour + 12% tile tint, never for text */
  --k-photo: #0E9384; --k-video: #7A5AF8; --k-audio: #DD2590; --k-doc: #2E90FA; --k-pdf: #D92D20;
  --k-sheet: #099250; --k-slides: #E04F16; --k-code: #475467; --k-archive: #93702A; --k-email: #1570EF;

  /* syntax (★, replaces the stock hljs palette so code matches the app) */
  --syn-keyword: #A626A4; --syn-string: #2F7D32; --syn-fn: #3451C7; --syn-number: #B4530A;
  --syn-type: #0E7490; --syn-comment: #8A8A93;

  /* motion */
  --dur-1: 120ms;                      /* ★ hover, press, pills */
  --dur-2: 200ms;                      /* ★ sheets, popovers, slide-overs, crossfades */
  --ease: cubic-bezier(.2,.8,.2,1);    /* ★ */
}

@media (prefers-color-scheme: dark) {
  :root {
    --bg: #18181A;
    --bg-pane: #1E1E21;                  /* raised above bg (was #141416, below it) */
    --bg-sunk: #242427;                  /* wells are LIGHTER than bg in dark */
    --bg-raised: #26262A;
    --bg-hover: rgba(255,255,255,.05);
    --bg-selected: rgba(110,140,255,.16);
    --line: rgba(255,255,255,.08);       /* visible on every surface (was = bg-raised) */
    --line-strong: rgba(255,255,255,.14);
    --text: #EDEDF0;                     /* 15.2:1 */
    --text-2: #A0A0AA;                   /* 6.8:1 on bg, 6.3:1 on pane */
    --text-3: #70707A;
    --accent: #93A8FF;                   /* 7.8:1 */
    --accent-fill: #4566EE;              /* white text 4.8:1 (was #7C93FF with dark text) */
    --on-accent: #FFFFFF;
    --accent-weak: rgba(110,140,255,.16);
    --focus: 0 0 0 3px rgba(147,168,255,.38);
    --mark: #F2C94C;                     /* amber with dark text, like Safari find (was olive .32 alpha) */
    --mark-text: #18181A;                /* 11.2:1 */
    --warn: #FFB340;
    --danger: #FF6B60;
    --ok: #3DD68C;
    --shadow-1: 0 1px 2px rgba(0,0,0,.30);
    --shadow: 0 0 0 1px rgba(255,255,255,.07), 0 8px 24px rgba(0,0,0,.45), 0 24px 56px rgba(0,0,0,.35);
    --scrim: rgba(10,10,12,.55);
    --overlay: rgba(0,0,0,.60);
    --k-photo: #2ED3B7; --k-video: #9B8AFB; --k-audio: #F670C7; --k-doc: #53B1FD; --k-pdf: #F97066;
    --k-sheet: #3CCB7F; --k-slides: #FF9C66; --k-code: #98A2B3; --k-archive: #D6B36A; --k-email: #528BFF;
    --syn-keyword: #D183E8; --syn-string: #7BD88F; --syn-fn: #93A8FF; --syn-number: #FFB340;
    --syn-type: #5EEAD4; --syn-comment: #70707A;
  }
}
```

**Migration notes**
- Replace every `color: var(--bg)` on a filled control with `var(--on-accent)`. That covers `button.primary`,
  `.btn.primary`, `.btn.danger`, `.res-newpill` and `.warn-glyph`. This is what makes dark primary buttons white on
  blue.
- `mark { background: var(--mark); color: var(--mark-text); border-radius: var(--r-xs); padding: 0 1px; }`
- `--fs-pill` becomes `--fs-micro`. `--accent` keeps its job for text and icons. Anything filled (OCR box border,
  progress bars, switches, primary buttons, selection rings) moves to `--accent-fill`.
- Every hover that uses `var(--bg-sunk)` or `color-mix(... var(--text) 5–7% ...)` moves to `--bg-hover`. That is
  about 30 places, in 5 different spellings today.

---

## 4. Component changes

### 4.1 Base and focus
- In base.css, **reset** the global `button` (border 0, background none, padding 0, radius `--r`) so only classes
  style buttons. Today every unclassed button gets a border and raised background, which is why controls like
  `.ghost`, `.link`, `.pv-seg` and `.chip-x` all need overrides.
- One focus ring: `:focus-visible { outline: none; box-shadow: var(--focus); }`. Inputs also get
  `border-color: var(--accent-fill)`. The current `outline: 2px; offset 2px` draws a double ring on filled buttons
  (Welcome "Choose a folder", the first Settings tab, the Activity "Done" button). When a sheet opens, focus the sheet
  container, not its first control, so the ring doesn't appear on open.
- Body `line-height: var(--lh)`. Add `font-feature-settings: "tnum"` only where numbers line up in columns (dates,
  counts, times). It is already done for some of them.

### 4.2 Toolbar (topbar.css, topbar.js)
- **One 56px row, one hairline below.** Contents: app mark (20px `icons/icon.svg`, the same mark as the landing page)
  plus "Sift" in 15/600 · search field · status · settings.
- **Search field:** height `--h-search`, radius `--r-l` (10–12px reads as "the" field), `--bg-sunk`, transparent
  border. On focus: `--bg`, `--line-strong` border and `--focus` ring. Text 16px. Shorten the placeholder to
  "Search inside your files"; the examples already live on Home and in the hint chips. Query pills inside the field:
  24px, `--bg-selected` with `--accent` text in 12/500.
- **Status:** drop the bordered pill. Show a quiet text button: 7px dot + 12px `--text-2` text, and a hover background
  only. **Merge the lock icon into it**: show the lock glyph in place of the dot when everything is private and idle.
  Today the standalone lock icon means nothing until you click it. The status also needs copy work:
  "Up to date · download needed" contradicts itself.
- **Indexing progress:** a 2px `--accent-fill` line along the bottom edge of the toolbar, determinate from queue
  counts, fading out when done. Right now, progress during the first minutes is a 12px pill reading
  "Reading photos · 3 left" (ux-02).
- **Settings icon:** a real cog (§4.11).
- **Narrow (<760px):** the brand becomes the mark only, status becomes the dot only, the kbd hint is hidden. In
  ux-17 the status pill is clipped off the right edge.

### 4.3 Filter bar (merge `view-chips` and `.res-head`)
- **One 44px row under the toolbar:**
  `[23 files] [chip] [chip] [chip] [Filters] ——— [Relevance | Newest] [list|grid] [⋯]`.
  "Save search" moves into `⋯`, or becomes a **bookmark** icon button next to the count. The star is already
  overloaded as the file star.
- Count: 13/600 `--text`, tabular.
- **Chips (one component everywhere):** height `--h-chip`, padding 0 10px, 12/500, radius pill, 1px `--line-strong`,
  transparent background. Hover: `--bg-hover`. On: `--bg-selected` background, `--accent` text, transparent border.
  Count inside the chip: `--text-3`, tabular.
  "More filters…" becomes **"Filters"** with a sliders icon and a solid border. Dashed borders mean "partial" in the
  tag popover, so keep them only there.
- **Segmented control:** height 28, `--bg-sunk` track with 2px inset. The selected segment is a `--bg-raised` thumb
  with `--shadow-1` and `--text`; unselected segments are `--text-2`. This is the macOS segmented style, replacing
  the accent-tinted fill. Use sprite list/grid icons, not CSS gradients.
- On a chip row overflow, fade the right edge with a mask, not a hard clip.
- **With 0 results**, hide sort, layout and save. Show the count and chips only.

### 4.4 Result row (results.css, results.js row markup)
Keep the 64px height (one density). The row is restructured like this:

```
[44 thumb]  Title (14/500, --text)                                   12 Jun 2024 (12, --text-3, tabular)
            folder · Python · 0:12  (12/400, --text-2)                                       [★ on hover]
            [glyph] Said at 0:10  The spare key is under the green…  (label 12/500 --text-2, snippet 13 --text)
```

- Rows are **inset 8px** from the list edges, radius `--r`, with 2px between rows. Hover: `--bg-hover`. Selected:
  `--bg-selected`. The keyboard-active row also gets a 2px `--accent-fill` bar at the left (radius 2). Full-bleed
  rectangles give way to the Linear/Raycast "floating row" look.
- **The date gets its own right-aligned column** instead of being buried in line 2. Line 2 shows the language name
  instead of the word "code", and drops the kind word when the tile already shows it.
- **Snippets go up to 13px in `--text`.** Collapse "+1 more" / "+3 more" into a `--fs-micro` count badge ("3") in
  `--text-3`. Labels such as "In code: compute_berth_allocation" should show the symbol in `--mono`, with the snippet
  after a thin gap and no colon pile-up.
- **No quotes around generated titles.** Today `titleOf()` (`views/preview/_common.js:27`) wraps smart titles for
  junk names in `“ ”`. The real filename already appears on line 2, which is enough to show where the name came
  from. The quotes look like a quotation and clutter every row, tile and preview title (a-08, a-10).
- **Thumbnail (44px, radius `--r`):**
  - Pictures and video posters: `cover`, with `box-shadow: inset 0 0 0 1px var(--line)` so white screenshots don't
    melt into the background.
  - Document page renders: a 34x44 **page-shaped** thumbnail, white, `--shadow-1` plus hairline, centred in the
    44px slot. Today a page squashed into a square is a blank white box (a-07, a-13).
  - No render: a **tinted kind tile** (§4.10).

### 4.5 Grid (results.css, results.js `TILE_W/TILE_H`)
- **Fluid columns:** `cols = max(1, floor((w + gap) / (var(--tile-min) + gap)))`, then
  `tileW = floor((w - (cols - 1) * gap) / cols)`. Gap 12px, or 16px at 1200px and wider. Media box is 4:3 with the
  caption below; `TILE_H = tileW * 3/4 + 44`. a-10 has about 150px of dead space on the right at 1440px.
- **Media box:** radius `--r-l`, `--bg-sunk`, inner hairline. Photos `cover`. Text-heavy pictures keep `contain` with
  8px padding (this logic is already in `thumbfit.js` and is good).
- **Caption:** title 13/500, one line, no quotes. Under it, 12 `--text-3` with the date, or the duration for media.
- **Video:** remove the 36px central play disc. Add a **duration badge** bottom-right: 11/600 white on `--overlay`,
  radius `--r-xs`, with a 10px play glyph. This is the Apple Photos convention, and it stops covering the on-screen
  text that matched (a-10: "Error: disk quo▶a exceeded").
- **Match reason:** a bottom gradient inside the media box (`linear-gradient(transparent, var(--overlay))`) with
  white 12px text, shown on hover or when the tile is active. It replaces today's white shadowed box that floats
  over the middle of the picture.
- **Status glyphs:** show only "couldn't read" (warn) as a 20px badge. **Remove the "needs helper" ring** from tiles.
  It is on 7 of 11 tiles in a-10 and says nothing actionable at that size. It belongs in the preview and the Activity
  sheet.
- **Star:** top-right on hover, in a 24px chip with `--overlay` background and a white icon (`backdrop-filter: blur(6px)`).
- **Selected:** `outline: 2px solid var(--accent-fill); outline-offset: 2px` on the media box. The current inset ring
  touches the image.

### 4.6 Preview pane (preview.css, preview.js)
- **Surface:** `--bg-pane`, separated by `--line`. **No card inside the pane:** remove the `.pv-media` border and 8px
  padding, and the white bordered boxes around code and reading text. Media sits directly on the pane at radius
  `--r-l`. Code and reading text sit in `--bg-sunk` wells with radius `--r-l` and no border.
- **Header:** kind icon in a 28px tinted tile · title 18/600 `--track-title`, clamped to 2 lines · on the right, a
  small primary **Open** button (`--h-control-sm`), star, and `⋯`.
  Below the title: one meta line at 12 `--text-2` (`IMG_4821.jpg · 54 KB · Sift fixtures › photos`).
  **Remove the bottom action bar** (the divider plus "Open copy" plus `···`).
- **Order:** header → **Why it matched** → media → kind section (transcript / outline / pages / sheet rows) →
  facts → tags → all text. Today "why it matched" falls below the fold for code (a-09), PDFs (a-07) and scans (a-06),
  which are exactly the cases where users need to know why the file was found.
- **Why-it-matched card:** `--bg-raised`, radius `--r-l`, `--shadow-1` plus hairline, padding 8. Header row:
  "Why it matched" 13/600 with the `[ ]` kbd hints in `--text-3` on the right.
  Each item: 16px tinted kind icon · label 12/500 `--text-2` · snippet 13/1.4 `--text`, **clamped to 2 lines**
  instead of a one-line ellipsis (in a-04 the match itself is cut off by the ellipsis). The current item gets
  `--bg-selected`. Show at most 3 items, then "+N more". Also centre the snippet window on the match; a-04's snippet
  begins with the previous sentence.
- **Facts:** a two-column key/value grid at 12px: `--text-3` keys, `--text` values (Dimensions, Camera, Duration,
  Size, Modified, Location). The lone "0:12" line in a-04 goes away.
- **Tags:** 24px chips. "+ Add tag" is a ghost chip. Suggested tags get a dashed border and an `--accent` "+". Today
  "recordings +  ×" reads as two controls glued together.
- **Pending/helper notes:** one 12px line with an icon, in `--text-2`, link in `--accent`.
- **Multi-selection (2 or more):** show a summary instead of the last file: 3 stacked thumbnails, "3 files · 1.2 MB"
  and the actions.
- **Pane visibility:** show the pane only when a file is focused. Results get the full width otherwise, and the pane
  is never shown for 0 results. Coordinate with the UX critic: auto-focusing the top hit (Spotlight/Raycast style)
  would give the preview something to show straight away.

**Kind-specific sections**
- **Images and scans: OCR boxes.** 1.5px `--accent-fill` border, `--accent-weak` fill, radius 3, **2px outset
  padding** (today the box clips the "1" in "lighthouse4821" in a-03). PDFs with a text layer should box their hits
  too: a-07 highlights nothing on the page.
- **PDF pager:** a floating pill under the page (`‹ 2 / 3 ›`, `--bg-raised`, `--shadow-1`, radius pill). Pages get a
  hairline plus `--shadow-1` on the pane background.
- **Audio: custom slim player** (`views/preview/audio.js`). A 36px round play button (`--accent-fill`, white glyph),
  time at 12/500 tabular, and a 4px scrubber (`--line-strong` track, `--accent-fill` progress) with **2px match ticks**
  at the hit segment times. Keep the native element hidden as the media source. Chrome's grey pill inside a bordered
  card (a-04) is the least finished-looking element in the app.
- **Transcript and video timeline:** a 44px timestamp column at 12/500 tabular `--text-3`, no brackets and no mono.
  Text 14/`--lh-read`. Hit segments get `mark` highlights plus a 2px `--accent-fill` bar, not a full-row tint as
  well (a-04 shows double emphasis today). The playing segment's time turns `--accent`.
- **Video moments:** 128x72 thumbnails, radius `--r-s`, time overlaid bottom-left on `--overlay`.
- **Code:** a `--bg-sunk` well at radius `--r-l`. Line numbers `--text-3`. The code header carries a language badge
  (the §4.10 tile style), "26 lines" and a copy icon button. Colours come from the `--syn-*` tokens.
  Outline: rows at 13px with a mono symbol name and the line number right-aligned in `--text-3`. Today the outline is
  link-blue mono text with "line 12" trailing.

### 4.7 Home (home.css, home.js)
- Max width 880, top padding `--s7`. Section headings 13/600 `--text`, 12px below. "Show all" in `--text-2`, accent
  on hover.
- **Recent:** 6 rows of 44px: tinted tile · title 14/500 (filename beneath it in 12 `--text-2` when the title is a
  smart title) · folder at 12 `--text-2` · date at 12 `--text-3`, right-aligned. **Remove the kind-word column**
  ("code", "audio"); it repeats the icon (a-02). In the `delight` set, the second Recent row's thumbnail renders as
  a 1px sliver (a-02 light) or a white square (dark). It needs the page-shaped thumbnail from §4.4.
- **Shelves:** equal-height tiles. Layout: a 32px tinted rounded-square icon (radius `--r`, not a circle), label
  14/500, and the count *under* the label at 12 `--text-3`. Hover: `--bg-hover`; no accent wash.
  **Move the languages out of the Code shelf** into their own "Languages" line of chips (`Python 3`, `C 1`, `C++ 1`).
  Today they make that one shelf taller than the rest and break the grid.
  Optional later: a mosaic of the last 3 thumbnails as the background of the Photos and Screenshots shelves.
- **Saved and Cleanup lines:** chips, not a run of links. Fix the copy: "Duplicates 1 files (752 bytes)" should read
  "1 duplicate · 752 bytes".
- **Try searching card:** `--bg-raised` with hairline plus `--shadow-1`, radius `--r-l`. Example chips use the §4.3
  chip with the label in `--text-3` and the query in 12/500.

### 4.8 Empty, loading and first-run states
- **One empty-state pattern:** a 40px `--bg-sunk` circle with a 20px icon → title 16/600 → one 13px `--text-2`
  sentence → secondary buttons.
  - No results (a-11): "Nothing contains **qwxzv…**". Offer actions: "Remove filters", "Search names only", and a
    "Did you mean" chip when there is one. Hide the toolbar controls and the preview pane.
  - Empty library: the same pattern with the primary "Choose a folder" button.
- **Loading:** skeleton rows (44px tile and two bars) with a 1.2s shimmer while a query runs past 150ms, instead of a
  blank list. Thumbnails fade in over 160ms once loaded.
- **Welcome sheet (a-01):**
  - Headline at `--fs-display`, with the app mark replacing the CSS "◆" tile.
  - **One large drop target:** a 160px dashed area (`--line-strong`) with a folder icon and the "Choose a folder"
    button inside. Today a button and a thin dashed box sit side by side and compete.
  - Keep the speech/photos checkbox card. Move the footer links (Mac app, restore tags) into one 12px
    `--text-2` line.

### 4.9 Sheets, popovers, menus, toasts, selection bar
- **Sheets and popovers:** radius `--r-l`. No border; the new `--shadow` includes a 1px ring. Entrance over
  `--dur-2` with `--ease`: opacity 0→1, translateY(8px) and scale(.98)→1. Scrim `--scrim` with blur(2px).
  Sheet title 18/600.
- **Section titles:** one style, 12/600 `--text-2`, **sentence case**. Drop the uppercase `.section-title` used in
  Activity and Shortcuts ("SOURCES", "SEARCH TIPS"); Home and the preview already use sentence case.
- **Settings:** nav on `--bg-pane`. The selected tab is `--bg-selected` with `--accent` text in 500, not 600 bold.
  Panel title 18/600.
- **Activity:** status glyphs in kind tints, 4px progress bars. Visible bug: "Download 0 bytes" (a-15). Passed on to
  the engine/UI owners.
- **Menus:** one component replaces `.p11-menu` and `.menu`. Padding 4, radius `--r-l`, items 28px at 13px and
  radius `--r-s`. Hover `--bg-hover`, not `--accent-weak`. The check mark is the sprite `check` icon, not "✓".
  Separators use `--line` with 4px margin.
- **Selection bar:** **only for 2 or more selected.** A floating centred capsule 16px above the bottom: `--h-bar`,
  `--bg-raised`, `--shadow`, radius `--r-l`. Contents: "3 selected" in 13/600 · Tag · Star · Rename · Move · Trash ·
  ×. It replaces the full-width footer that appears for every single click (all a-03…a-09).
- **Toasts:** bottom-centre, stacked above the capsule, radius `--r-l`, `--shadow`, 13px text, accent action in
  13/600.
- **kbd:** 18px tall, `--fs-micro` at 500, `--bg-sunk`, 1px `--line`, 1px bottom edge (not 2px), radius `--r-xs`.

### 4.10 Kind tiles, extension and language badges (needs a SPEC §3.11 amendment)
§3.11 currently says "kinds are told apart by icon, not colour". The amendment: **icon AND a quiet tint**, so the
icon still carries the meaning on its own.

```css
.kind-tile { --k: var(--k-doc); width: var(--thumb-row); height: var(--thumb-row); border-radius: var(--r);
  display: grid; place-items: center; color: var(--k);
  background: color-mix(in srgb, var(--k) 12%, transparent); position: relative; }
.kind-tile[data-kind="photo"] { --k: var(--k-photo); }   /* … one line per kind … */
.kind-badge { position: absolute; bottom: 4px; left: 50%; transform: translateX(-50%);
  font: 600 9px/1 var(--font); letter-spacing: .04em; text-transform: uppercase; color: var(--k); }
.kind-tile.is-code { font: 600 var(--fs-micro)/1 var(--mono); }  /* shows "PY", "GO", "KT", "RS", "SH", "R" */
```

- Code tiles show the 1–3 letter language abbreviation **instead of** the `</>` glyph, on the `--k-code` tint.
  Extension-less scripts show the language detected from the shebang, which makes that detection visible (a-08/09).
- Document tiles keep the page glyph and add a 9px extension badge (`DOCX`, `KEY`, `PAGES`, `EPUB`). These six files
  are indistinguishable in a-13 today.
- Kind-to-tint map: photo/screenshot → photo; video/screen recording → video; audio/music → audio;
  doc/rtf/pages/epub/html → doc; pdf/scan → pdf; xlsx/numbers/csv → sheet; pptx/key → slides; code → code;
  zip/tar → archive; eml → email.
- The same tile appears at 28px in the preview header, 32px on shelves and 16px (icon only) in "why it matched".

### 4.11 Icons (icons.svg)
- Keep 16px, 1.5 stroke and `currentColor`. **Fix `i-gear`**: draw a cog (a toothed ring around the circle). Today it
  is a sun.
- **Add 12 glyphs (24 → 36):** `x`, `plus`, `chevron-left`, `chevron-right`, `chevron-down`, `more` (horizontal
  dots), `list`, `grid`, `bookmark`, `open` (arrow up-right), `copy`, `sliders`.
- **Remove every text-glyph control:** `×` (sheet, toast, chip and banner close), `‹ ›` (pager), `▸`/`▾` (details
  summaries, the twisty), `···` (`.dots`), `✓` (menus), `◆` (welcome and about mark, `.tb-diamond`), and the CSS
  gradient `.glyph-list` and `.glyph-grid`.
- **One app mark:** use `icons/icon.svg` at 20px in the toolbar, 40px in the welcome and about sheets, and on the
  landing page. Today the landing shows a blue magnifier tile while the app shows a rotated square.

### 4.12 Motion
- Every hover and press over `--dur-1`. Sheets, popovers, slide-overs and the preview crossfade over `--dur-2` with
  `--ease`.
- When the previewed file changes, crossfade the content (opacity 0.4→1, 120ms) instead of hard-swapping. Today
  arrowing through results flashes.
- Thumbnails fade in over 160ms. Skeletons are covered in §4.8. The OCR pulse keeps 2 × 300ms but uses the outset box
  so it no longer jitters the glyphs.
- No bounce or spring. The `prefers-reduced-motion` kill switch in base.css stays.

---

## 5. Remove

- Curly quotes around smart titles in rows, tiles and the preview title (`titleOf`, `preview/_common.js:27`).
- The kind-word column on Home Recent. The word "code" in row line 2 (show the language instead).
- The "needs helper" glyph on grid tiles. The 36px central play disc on video tiles.
- The full-width selection footer for one selected file.
- The bottom action bar in the preview (`.pv-actions` row with its divider). Its actions move into the header.
- The standalone lock button in the toolbar (merged into status). The bordered status pill.
- The idle preview column ("Select a file…") and the preview column for 0 results.
- Card-in-pane wrappers: `.pv-media` border and padding, the white bordered `.pv-code` and `.pv-read-text` boxes on
  the grey pane.
- Dashed borders on "More filters…", "+ add" and `.chip-more` (keep dashed only for partial tags in the tag popover).
- Uppercase `.section-title`.
- Text-glyph controls and CSS-gradient icons (§4.11).
- Duplicate component definitions: the base.css global `button` look, the second `.icon-btn`, `.menu` vs
  `.p11-menu`, and `.pill`/`.badge`/`.state-chip`/`.glob-chip`/`.tag-chip` folded into **chip** and **badge**.
- Literal 2px, 6px and 7px spacings, `font-size: 11px` and `16px`/`18px` literals in components (use tokens).

---

## 6. Implementation plan

All of this is UI-layer work. **No engine API changes and no capability-flag changes**, so the Mac HttpEngine and the
BrowserEngine both pick it up. Shared-core parity vectors are unaffected. Keep existing class names and ids where
Playwright specs use them (`#search-input`, `#results-list`, `#hit-<id>`, `.pv-loading`, `.selbar`, `.drop-zone`,
`.welcome-speech`, `.chip-more`); change only where they render.

| Phase | Work | Files |
|---|---|---|
| A. Foundations (about 1 day) | New tokens; base reset; focus ring; `--on-accent` migration; `components.css` (btn, icon-btn, chip, badge, menu, kbd, input, segmented); icons +12 and the cog fix; one app mark; SPEC §3.11 amendment | `tokens.css`, `base.css`, new `css/components.css`, `index.html` (link), `icons.svg`, `docs/SPEC.md` |
| B. Frame (about 1 day) | 56px toolbar; status with lock merged; progress line; merged filter bar; floating selection capsule (2+ selected); preview pane hidden when idle or empty | `topbar.css/js`, `chips.css/js`, `results.css/js` (header), `selection.css/js`, `preview.css` |
| C. Lists and media (1–2 days) | Row restructure with date column; kind tiles and ext/lang badges; page-shaped doc thumbs; fluid grid; video duration badges; reason gradient; no quoted titles | `results.css/js`, `home.css/js`, `preview/_common.js`, `thumbfit.js` |
| D. Preview (1–2 days) | Section reorder; header actions; why-card; facts grid; OCR box outset; PDF hit boxes; custom audio player with match ticks; transcript column; code well and syntax tokens; multi-selection summary | `preview.css/js`, `preview/audio.js`, `video.js`, `code.js`, `pdf.js`, `image.js` |
| E. Secondary surfaces (about 1 day) | Sheets, popovers, menus, toasts; sentence-case section titles; Welcome drop target; empty-state pattern; skeletons; motion | `toasts.css`, `welcome.css/js`, `settings.css`, `activity.css`, `shortcuts.css`, `organize.css`, `home.css`, `results.css` |

**How to verify:** the CI `screenshots` job's `audit/a-*` set (light and dark) gives a before/after for every state
listed here. Re-run it after each phase. Dispatch on a branch ref (for example `ci-audit-shots`) so pushes to main
don't cancel it; the job shares the `ci-<ref>` concurrency group. The network audit and CSP audit are unaffected: no
new origins, no inline styles (geometry stays in `element.style`), no web fonts.

---

## Appendix A: contrast (WCAG 2.x, computed)

| Pair | Ratio |
|---|---|
| v1 light `--text-2` #6E6E73 on `--bg-sunk` #F5F5F7 | 4.66 |
| v1 dark `--line` #2C2C2E vs `--bg-raised` #2C2C2E | **1.00** (invisible) |
| v1 dark primary button text #1C1C1E on #7C93FF | 6.06 (dark-on-pastel, off-convention) |
| new light `--text` on `--bg` | 17.72 |
| new light `--text-2` on `--bg` / on `--bg-pane` | 6.33 / 5.91 |
| new light `--text-3` on `--bg` (placeholder/tertiary only) | 3.42 |
| new light `--accent` text on `--bg` | 6.67 |
| new light `--on-accent` on `--accent-fill` | 5.21 |
| new light `--mark-text` on `--mark` | 14.01 |
| new light `--warn` on `--bg` | 5.02 |
| new dark `--text` on `--bg` | 15.17 |
| new dark `--text-2` on `--bg` / on `--bg-pane` | 6.84 / 6.34 |
| new dark `--text-3` on `--bg` (placeholder/tertiary only) | 3.62 |
| new dark `--accent` text on `--bg` | 7.84 |
| new dark `--on-accent` on `--accent-fill` #4566EE | 4.79 |
| new dark `--mark-text` on `--mark` | 11.17 |
| new dark `--warn` on `--bg` | 9.94 |

## Appendix B: screenshot index (CI run 50661415132, artifact `screenshots/audit/`)

a-01 welcome · a-02 home · a-03 text in photo · a-04 said in recording · a-05 on screen in video · a-06 scanned page ·
a-07 PDF · a-08 DOCX · a-09 code · a-10 grid · a-11 no results · a-12 More filters · a-13 3-file selection ·
a-14 Settings · a-15 Activity · a-16 Shortcuts. Each comes as `-light` and `-dark`. Also from the same run:
ux-02 indexing, ux-17 phone results, delight-02 landing dark.
