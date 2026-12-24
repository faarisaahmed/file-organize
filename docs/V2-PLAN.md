# Sift v2 plan

Status: **approved scope for v2**. This document is the normative amendment to `docs/SPEC.md` (v1) for everything
it names. Where it is silent, SPEC v1 still applies. `docs/SPEC.md` itself is updated once, at the end, by
W3-SHOWCASE (section 12 lists the amendments it folds in).

Inputs: the five v2 audits in `docs/v2-audit/` (ui-visual, ui-ux, ui-delight, web-power, web-engine) and the
user's design direction, which is binding and overrides any audit recommendation that conflicts with it:

> Sleek, Mac-native, in the spirit of Apple's own apps, Raycast and Things. A translucent sidebar, crisp system
> type, soft layered depth, restrained accent, smooth spring-like micro-animations. Fix "plain and flat",
> "thumbnails and previews", and "landing and first run" decisively. One search field stays the centre.

Contents: 1 Goals · 2 Scope decisions · 3 Visual refresh (tokens, components) · 4 UX changes · 5 New browser
capabilities · 6 Engine upgrades · 7 Contracts and shared core · 8 Mac parity · 9 Privacy and tests ·
10 Seeing the UI (CI) · 11 Work packages and waves · 12 SPEC amendments · 13 Deferred to v2.1 · 14 Risks ·
Appendix A Contrast.

---

## 1. Goals

The user asked: *"make the UI much better and the browser one much more powerful"*. v2 is done when all of
these hold.

**UI much better**
1. It looks like a shipped Mac app: an app mark, a translucent sidebar with sections, a unified toolbar, layered
   surfaces, one line-icon set, clear type hierarchy. Light and dark both have real depth.
2. Media looks rich: sharp, correctly cropped, rounded thumbnails; real image, video, PDF-page and code previews in
   list and grid; an inspector-style preview with a timeline for "said at" and "on screen at" moments; a Quick
   Look-style full-size preview on Space.
3. The landing page and first run feel like a product: a hero with a real screenshot in a Mac window frame,
   feature sections with visuals, a privacy section, and a guided Welcome that shows Sift reading your files.
4. No dead ends: no permanent "download needed", typos and spelling variants still find files, tags and saved
   searches can be renamed and deleted, the first-run examples appear, "Give readable names" works in the demo.
5. Still simple: one search field in the centre. The search field gains a suggestion palette (filters, files,
   recent and saved searches, actions); everything else is reachable from it, the sidebar or a right-click.

**Browser much more powerful**
1. **Search by meaning**, built in, no prompt: "bill from the plumber" finds the plumbing invoice.
2. **Photo search and photo labels** at last (opt-in helper): "dog on a beach", "receipt", "whiteboard".
3. **Better text in photos** (opt-in helper) for screenshots, signs and rotated scans, where Tesseract fails.
4. **Better English speech** (default speech helper): WER 7.6 % instead of 11.7 %, faster.
5. **Faster and smoother indexing**: worker pools sized to the machine, thumbnails never wait behind a big PDF,
   typing stays smooth while indexing. `.mov` screen recordings play in Chrome.

**Unchanged promises**: zero third-party requests at runtime; every model self-hosted on the Pages origin and
hash-checked; network and CSP audits green; each Pages file < 95 MB (build gate), site well under 1 GB; the Mac
app shares the UI and keeps working against HttpEngine; Python and JS shared-core parity vectors stay green.

## 2. Scope decisions

| Item | Decision | Why |
|---|---|---|
| Visual refresh, sidebar, toolbar, components, icons, app mark | **v2** | Binding direction |
| Search suggestion palette (⌘K), filter bar, typing and zero-result states, auto-preview | **v2** | Biggest usability gain per audit |
| Quick Look on Space, inspector preview, custom audio player, timelines | **v2** | Binding direction (thumbnails and previews) |
| Welcome flow, splash, Home v2 (story shelves, first-run card), landing page | **v2** | Binding direction (landing and first run) |
| P0 dead ends D1-D5, B1, B2 | **v2** | Broken promises |
| Context menu, floating selection capsule (2+ files), undo from toast | **v2** | Organize ease |
| Browser history (Back/Forward) via `pushState`, window-wide folder drop | **v2** | Cheap, high value |
| Meaning search: potion-base-8M int8, built in, fused by RRF | **v2** (browser W2, Mac W3) | No transformer embedder fits WASM indexing; 7.7 MB |
| Photo search and labels: TinyCLIP-ViT-39M/16 q8 (MIT) | **v2, browser** | Licence-clean, 97 % of SigLIP's R@1 at 40 % of the bytes |
| Better English speech: Moonshine base + Silero VAD as the default English speech helper | **v2, browser** | WER 11.7 → 7.6 %, 1.6x faster; replaces whisper-tiny.en (no third speech option) |
| Better text in photos: PP-OCRv5 mobile, opt-in | **v2, browser** | Recall 0.95-1.0 where Tesseract gets 0.01-0.7; spike code exists |
| whisper-base (other languages): fp16 encoder | **v2** | +18 MB, WER 11.1 → 9.7 % |
| Engine throughput: adaptive pools, interactive render worker, WASM hashing, in-memory queue counters, typing pauses heavy lanes, 512 px thumbnails | **v2, browser** | Smoother, faster |
| FTS write coalescing (one `UPDATE doc_text` per result) | **v2, both engines** | Halves re-tokenisation; low risk |
| CI perf job (25k/100k synthetic library) | **v2** | Only way to measure without a local browser |
| Natural phrases (dates, type and size words), sort by size/name, smart-title secret rule | **v2, both engines** | Powerful search without syntax |
| Saved searches with counts and "N new" (smart collections) | **v2, both** | Sidebar "Saved searches" |
| WebGPU lane (JSPI/asyncify ORT builds, fp16 files) | **v2.1** | Gains unmeasured; +44 MB runtime; needs a CI bench first |
| SigLIP base, TinyCLIP-8M low-memory fallback, multilingual meaning search | **v2.1** | Size, splitting, not needed for the core promise |
| Similar photos / near-duplicates (pHash, `similar:<id>`), document near-duplicates | **v2.1** | Schema migration in both engines; the CLIP vectors land in v2 so this becomes cheap |
| Index backup/restore, follower tabs, cross-root moves, observer-driven incremental rescan | **v2.1+** | Risky, not visible in the first minutes |
| Cleanup rules ("move all screenshots older than 30 days") | **v2.1** | Needs templates and suggestions design |

**Collections.** SPEC decision 2 stays: a tag is a user collection. The sidebar's "Collections" section shows
**Starred** plus the **automatic collections Sift builds** from categories that exist in the library
(Screenshots, Receipts, Scans, Recordings, Screen recordings, Music). Tags and Saved searches have their own
sections. No new concept, no schema change.

**No new RPC methods in v2.** Everything new travels through existing methods (`search`, `home`, `listModels`,
`getSettings`/`setSettings`, `renameTag`, …), new optional fields, new settings keys and new capability flags. This
keeps the Mac HttpEngine compatible by construction.

---

## 3. Visual refresh

### 3.1 Principles

- **Mac-native first.** System font only, 13 px chrome and 14 px reading text (macOS body size), hairline
  separators, continuous rounded corners, quiet colour. One accent (system-blue family), used for selection,
  focus, primary actions and the match box. Everything else is neutral.
- **Depth by layers, not borders.** Window backdrop → translucent sidebar → opaque content → raised cards →
  floating materials (menus, palette, capsule, Quick Look). Each layer has a token. Borders only where a
  hairline separates two things on the same layer.
- **Hierarchy by size and colour, not bold everywhere.** Titles 500, headings 600, meta in `--text-2`, tertiary in
  `--text-3`. Snippets and "why it matched" in 13 px primary text: they sell the product.
- **Media first.** Real thumbnails and page renders everywhere a file appears. Kind tiles (tinted, with an
  extension or language badge) only when there is nothing to render.
- **Motion that explains.** Spring-like, short, interruptible; transforms and opacity only; all of it disabled by
  `prefers-reduced-motion`.
- **Simple.** One search field in the centre. Nothing is added to the toolbar except the sidebar toggle.

### 3.2 Tokens (final values: `site/app/ui/tokens.css`)

The v1 names keep their meaning so migration is mechanical. Deprecated v1 names stay as aliases until W3-SHEETS
removes them (`--fs-title` 20 px → alias of `--fs-title`, new 17 px; `--fs-pill` → `--fs-micro`; `--r-s` keeps
its name but becomes 6 px).

```css
:root {
  /* type: system font only (CSP font-src 'self' unchanged, no web fonts) */
  --font: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Helvetica Neue", system-ui, "Segoe UI", Roboto, sans-serif;
  --font-display: -apple-system, BlinkMacSystemFont, "SF Pro Display", system-ui, "Segoe UI", Roboto, sans-serif;
  --mono: ui-monospace, "SF Mono", SFMono-Regular, Menlo, Consolas, monospace;
  --fs-display: 28px;   /* Welcome headline, empty library */
  --fs-title1: 22px;    /* Quick Look title, first-run card headline */
  --fs-title: 17px;     /* preview title, sheet titles */
  --fs-headline: 15px;  /* Home section headings, toolbar brand */
  --fs-input: 15px;     /* search field */
  --fs-body: 14px;      /* row titles, reading text, transcript */
  --fs-small: 13px;     /* chrome: sidebar, menus, buttons, chips, snippets, why-it-matched */
  --fs-meta: 12px;      /* meta lines, counts, timestamps */
  --fs-micro: 11px;     /* badges, kbd, sidebar section labels */
  --fw-regular: 400; --fw-medium: 500; --fw-semibold: 600; --fw-bold: 700;
  --lh-tight: 1.2; --lh: 1.4; --lh-read: 1.6;
  --track-title: -0.012em;   /* >= 17 px */
  --track-display: -0.022em; /* >= 22 px */

  /* space: 4 px grid with two half steps */
  --s05: 2px; --s1: 4px; --s15: 6px; --s2: 8px; --s3: 12px; --s4: 16px; --s5: 24px; --s6: 32px; --s7: 48px;

  /* sizes */
  --sidebar-w: 232px;
  --h-toolbar: 52px;
  --h-search: 36px;
  --h-bar: 44px;            /* filter bar, selection capsule */
  --h-control: 28px; --h-control-sm: 22px; --h-control-lg: 36px;
  --h-chip: 26px;
  --h-row: 64px;            /* result row (one density) */
  --h-side-row: 28px;       /* sidebar row */
  --thumb-row: 44px;
  --tile-min: 176px;        /* fluid grid minimum */
  --pane-w: clamp(340px, 34vw, 480px);

  /* radii (continuous corners where supported, see 3.5.1) */
  --r-xs: 4px; --r-s: 6px; --r: 8px; --r-l: 12px; --r-xl: 16px; --r-pill: 999px;

  /* colour: light */
  --bg-window: #ECECEF;                         /* app backdrop behind the sidebar */
  --bg-window-grad: radial-gradient(120% 80% at 0% 0%, rgba(11,103,220,.06), transparent 60%),
                    linear-gradient(180deg, #F2F2F5, #E9E9EE);
  --bg-sidebar: rgba(240,240,244,.66);          /* with --blur; fallback --bg-sidebar-solid */
  --bg-sidebar-solid: #EFEFF2;
  --material: rgba(255,255,255,.80);            /* menus, popovers, palette, capsule, Quick Look chrome */
  --material-solid: #FFFFFF;
  --blur: blur(28px) saturate(180%);
  --bg: #FFFFFF;                                /* content */
  --bg-pane: #FBFBFC;                           /* inspector */
  --bg-sunk: #F4F4F6;                           /* wells: search field, code, thumb placeholder */
  --bg-raised: #FFFFFF;                         /* cards, sheets */
  --bg-hover: rgba(0,0,0,.045);
  --bg-active: rgba(0,0,0,.075);                /* pressed */
  --bg-selected: rgba(11,103,220,.12);          /* selected rows, current why-item */
  --side-selected: rgba(0,0,0,.08);             /* sidebar selection (macOS grey pill) */
  --line: rgba(0,0,0,.09);
  --line-strong: rgba(0,0,0,.15);
  --text: #1D1D1F;      /* 16.8:1 on --bg */
  --text-2: #616167;    /* 6.2:1 on --bg, 5.4:1 on --bg-sidebar-solid */
  --text-3: #8A8A91;    /* 3.4:1: placeholders, tertiary meta only, never essential text */
  --accent: #0058BF;    /* accent text, links, active icons: 6.7:1 */
  --accent-fill: #0B67DC; /* primary button, switches, progress, OCR box, focus: white text 5.3:1 */
  --on-accent: #FFFFFF;
  --accent-weak: rgba(11,103,220,.10);
  --focus: 0 0 0 3px rgba(11,103,220,.35);
  --mark: #FFE38A; --mark-text: #1D1D1F;      /* 13.3:1 */
  --warn: #B4530A; --danger: #C62828; --ok: #1F883D;
  --shadow-1: 0 .5px 1px rgba(0,0,0,.08), 0 1px 2px rgba(0,0,0,.06);
  --shadow-2: 0 0 0 .5px rgba(0,0,0,.08), 0 2px 6px rgba(0,0,0,.06), 0 8px 24px rgba(0,0,0,.08);
  --shadow-3: 0 0 0 .5px rgba(0,0,0,.10), 0 12px 32px rgba(0,0,0,.14), 0 32px 80px rgba(0,0,0,.18);
  --hi: inset 0 .5px 0 rgba(255,255,255,.6);  /* top highlight on materials */
  --scrim: rgba(0,0,0,.22);
  --overlay: rgba(0,0,0,.55);                 /* text over media */

  /* kind tints: icon colour + 12 % tile tint only, never text */
  --k-photo: #0E9384; --k-video: #7A5AF8; --k-audio: #DD2590; --k-doc: #2E90FA; --k-pdf: #D92D20;
  --k-sheet: #099250; --k-slides: #E04F16; --k-code: #475467; --k-archive: #93702A; --k-email: #1570EF;

  /* syntax */
  --syn-keyword: #A626A4; --syn-string: #2F7D32; --syn-fn: #0058BF; --syn-number: #B4530A;
  --syn-type: #0E7490; --syn-comment: #8A8A91;

  /* motion */
  --dur-1: 120ms;   /* hover, press */
  --dur-2: 220ms;   /* popovers, menus, crossfades, palette */
  --dur-3: 340ms;   /* sheets, Quick Look zoom, sidebar slide */
  --ease-out: cubic-bezier(.22,1,.36,1);
  --ease-spring: cubic-bezier(.2,.9,.25,1.04);  /* fallback; see @supports below */
}
@supports (transition-timing-function: linear(0, 1)) {
  :root { /* gentle spring, ~4 % overshoot */
    --ease-spring: linear(0, .07 3.4%, .27 7.6%, .56 13.1%, .84 20.1%, .98 26.6%, 1.03 32.6%, 1.04 38.2%,
                          1.02 47.7%, 1 60.4%, 1);
  }
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg-window: #161618;
    --bg-window-grad: radial-gradient(120% 80% at 0% 0%, rgba(90,169,255,.07), transparent 60%),
                      linear-gradient(180deg, #1B1B1E, #141416);
    --bg-sidebar: rgba(40,40,44,.62);
    --bg-sidebar-solid: #252527;
    --material: rgba(44,44,48,.80);
    --material-solid: #2A2A2D;
    --bg: #1C1C1E;
    --bg-pane: #202023;           /* raised above --bg, never below */
    --bg-sunk: #26262A;           /* wells are LIGHTER than --bg in dark */
    --bg-raised: #2A2A2D;
    --bg-hover: rgba(255,255,255,.06);
    --bg-active: rgba(255,255,255,.10);
    --bg-selected: rgba(90,169,255,.18);
    --side-selected: rgba(255,255,255,.10);
    --line: rgba(255,255,255,.09);
    --line-strong: rgba(255,255,255,.16);
    --text: #F5F5F7;      /* 15.6:1 */
    --text-2: #A6A6AE;    /* 7.0:1 on --bg, 5.9:1 on --bg-raised */
    --text-3: #76767E;
    --accent: #5AA9FF;    /* 6.9:1 */
    --accent-fill: #0A6BE8; /* white text 4.9:1 */
    --on-accent: #FFFFFF;
    --accent-weak: rgba(90,169,255,.16);
    --focus: 0 0 0 3px rgba(90,169,255,.45);
    --mark: #F5C84C; --mark-text: #1C1C1E;    /* amber with dark text, 10.7:1 */
    --warn: #FFB340; --danger: #FF6B60; --ok: #3DD68C;
    --shadow-1: 0 0 0 .5px rgba(255,255,255,.06), 0 1px 2px rgba(0,0,0,.40);
    --shadow-2: 0 0 0 .5px rgba(255,255,255,.10), 0 4px 12px rgba(0,0,0,.40), 0 12px 32px rgba(0,0,0,.35);
    --shadow-3: 0 0 0 .5px rgba(255,255,255,.12), 0 16px 40px rgba(0,0,0,.50), 0 40px 100px rgba(0,0,0,.45);
    --hi: inset 0 .5px 0 rgba(255,255,255,.08);
    --scrim: rgba(0,0,0,.45);
    --overlay: rgba(0,0,0,.60);
    --k-photo: #2ED3B7; --k-video: #9B8AFB; --k-audio: #F670C7; --k-doc: #53B1FD; --k-pdf: #F97066;
    --k-sheet: #3CCB7F; --k-slides: #FF9C66; --k-code: #98A2B3; --k-archive: #D6B36A; --k-email: #528BFF;
    --syn-keyword: #D183E8; --syn-string: #7BD88F; --syn-fn: #5AA9FF; --syn-number: #FFB340;
    --syn-type: #5EEAD4; --syn-comment: #76767E;
  }
}
```

Rules that go with the tokens:
- Filled controls use `color: var(--on-accent)` (never `var(--bg)`).
- `mark { background: var(--mark); color: var(--mark-text); border-radius: var(--r-xs); padding: 0 1px; }`
- Every hover uses `--bg-hover`; every press `--bg-active`; every selection `--bg-selected`.
- Translucency only through `--material`/`--bg-sidebar` + `backdrop-filter: var(--blur)` (and
  `-webkit-backdrop-filter` for WebKit/the Mac app), always inside
  `@supports ((backdrop-filter: blur(1px)) or (-webkit-backdrop-filter: blur(1px)))`; outside it the `*-solid`
  value applies. `color-mix()` is allowed only with a plain fallback declaration before it.

### 3.3 Typography, icons and app mark

- **Type ramp in use:** Welcome headline 28/700 display; Quick Look and first-run headline 22/600; preview and
  sheet titles 17/600 (`--track-title`); Home section headings 15/600; row titles 14/500; reading text and
  transcript 14/1.6; chrome (sidebar, menus, buttons, chips, snippets, why-it-matched) 13/400-500; meta 12/400
  `--text-2`; badges, kbd and sidebar section labels 11/600 `--text-3`. Numbers in columns use
  `font-variant-numeric: tabular-nums`. Sentence case everywhere; no uppercase section titles.
- **Icons:** one hand-drawn SVG sprite (`ui/icons.svg`), 16 px grid, 1.5 px stroke, round caps and joins,
  `currentColor`, SF-Symbols-like geometry (optically centred, 2 px corner radius on boxes). v2 set (52 glyphs):
  search, filter, sliders, home, clock, photo, video, audio, waveform, doc, pdf, code, archive, email, sheet,
  slides, star, star-fill, tag, folder, folder-plus, stack (collections), bookmark (saved), sparkle (smart title,
  meaning), eye (looks like), text (text in photo), trash, reveal, open (arrow up-right), copy, undo, lock, gear
  (a real cog; the v1 "gear" is a sun), sidebar (panel toggle), plus, x, check, chevron-left, chevron-right,
  chevron-down, chevron-up, more (horizontal dots), list, grid, play, pause, warning, offline, info, download,
  arrow-right. Filled variants only for star-fill and play. No text glyphs as controls (`× ‹ › ··· ✓ ◆ ▸`), no CSS
  gradient icons.
- **App mark** (`site/app/icons/icon.svg`, used at 16/20/40/64 px in the app and on the landing page; PNGs 192/512, a maskable
  512, `site/favicon.svg` and `mac/launcher/Sift.icns` come from the same geometry). Chosen by the user on 2026-12-22: a file being
  sifted. A white page with a folded corner, below it the page goes on as slices that fade, and the last slice is yellow, the
  colour of the search highlight. It sits on a continuous-corner square with the gradient `#5B9BFF → #2563F0 → #1537B8`. Dark mode
  uses the same mark. Drawn by `tools/make_icons.py` (`--mac` for the .icns); nothing is edited by hand.

### 3.4 Shell layout

```
┌───────────────────────┬────────────────────────────────────────────────────────────────────┐
│ [mark] Sift      [▯]  │ [‹][›]   [🔍  Search inside your files…                 ⌘K]   ● ⚙    │ toolbar 52 px
│                       ├────────────────────────────────────────────────────────────────────┤
│ ⌂  Home               │ [Type ▾][Date ▾][Folder ▾][Tag ▾][⋯]        23 files  Relevance ▾ ▤▦ ⋯ │ filter bar 44 px
│ ◷  Recents            ├───────────────────────────────────────────┬────────────────────────┤
│ Library               │                                           │ inspector (only when   │
│ ▣  Photos        312  │   results (list or grid) / Home           │ a file is focused)     │
│ ▶  Videos         21  │                                           │ --pane-w               │
│ ♪  Audio          48  │                                           │                        │
│ ▤  Documents     804  │                                           │                        │
│ </> Code        1,204 │                                           │                        │
│ Collections           │                                           │                        │
│ ★  Starred        14  │                                           │                        │
│ ▦  Screenshots   412  │                                           │                        │
│ Tags                  │                                           │                        │
│ #  receipts       37  │                                           │                        │
│ Saved searches        │                                           │                        │
│ ⌕  lease stuff  3 new │                    ╭───────────────────────────────╮               │
│ ───────────────────── │                    │ 3 selected  Tag ★ Rename Move 🗑 ×│ capsule (2+) │
│ [+ Add folder]   🔒   │                    ╰───────────────────────────────╯               │
└───────────────────────┴────────────────────────────────────────────────────────────────────┘
  translucent sidebar     opaque content (--bg); inspector --bg-pane
```

- **Window backdrop** `--bg-window-grad` fills the body. The sidebar is translucent over it (frosted tint in the
  browser; in the Mac app, real window vibrancy, see section 8).
- **Sidebar** 232 px, collapsible (toolbar `sidebar` button, ⌘⌥S / Ctrl+Alt+S; state in `ui.sidebar`). At
  < 1,000 px it is hidden by default and opens as an overlay drawer with `--scrim`; at < 760 px likewise.
- **Toolbar** 52 px, `--bg` with a hairline that appears only when the content below is scrolled. Back/forward
  (in-app history), the search field centred (max 680 px), status, settings. Brand lives in the sidebar header
  (and moves into the toolbar when the sidebar is hidden).
- **Filter bar** 44 px: filter buttons on the left (`#view-chips`), result tools on the right (`#results-tools`):
  count, sort, list/grid, ⋯. Shown on Home (filters only) and on results.
- **Inspector** shown only when a file is focused (`previewId`) and the window is ≥ 1,000 px; never for 0
  results. Results take the full width otherwise. Under 1,000 px the preview is a slide-over (v1 behaviour).
- **Selection capsule** floats 16 px above the bottom, centred over the content, only for 2 or more selected.
- Minimum window 760 × 480 (Mac); phones get the < 760 px layout (sidebar drawer, toolbar collapses status to a
  dot and settings into ⋯, filter bar scrolls horizontally with an edge fade).

### 3.5 Component specs

#### 3.5.1 Base and kit (`ui/base.css`, `ui/css/components.css`)
- Global `button` reset (no border, no background, no padding, `font: inherit`); only classes style controls.
- One focus ring: `:focus-visible { outline: none; box-shadow: var(--focus); }`; inputs also get
  `border-color: var(--accent-fill)`. Opening a sheet focuses the sheet container, not its first control.
- **Continuous corners:** `@supports (corner-shape: superellipse(2))` applies `corner-shape: superellipse(1.6)`
  to `.cont` (cards, thumbnails, tiles, sheets, capsule, app mark) and raises their radius by 30 %. Elsewhere plain
  `border-radius`.
- `.btn` heights sm 22 / md 28 / lg 36, padding 0 10/12/16 px, 13/500, radius `--r-s` (lg `--r`).
  Variants: `.primary` (`--accent-fill`, `--on-accent`, `--shadow-1`, inner `--hi`), `.secondary`
  (`--bg-raised`, 0.5 px `--line-strong` ring via box-shadow, `--shadow-1`), `.ghost` (transparent, hover
  `--bg-hover`), `.danger` (`--danger` text; filled only inside confirmations). Press: `scale(.97)` over `--dur-1`.
- `.icon-btn` 28 × 28 (sm 22), radius `--r-s`, icon 16 px `--text-2`, hover `--bg-hover` and `--text`.
- `.chip` 26 px, padding 0 10 px, 12/500, radius pill, 0.5 px `--line-strong` ring, transparent; hover
  `--bg-hover`; `.on` `--bg-selected` + `--accent` text; count inside in `--text-3` tabular. `.chip.dashed` only for
  partial tags in the tag popover.
- `.badge` 18 px, 11/600, radius `--r-xs`; `.badge.accent` (`--accent-fill`/`--on-accent`) for "3 new".
- `.seg` (segmented) 28 px track `--bg-sunk` with 2 px inset, thumb `--bg-raised` + `--shadow-1`, labels 12/500;
  the thumb slides with `--ease-spring`.
- `.menu` / `.popover`: `--material` + blur, radius `--r-l`, `--shadow-2` + `--hi`, padding 5 px; items 28 px,
  13/400, radius `--r-s`, icon 16 px left, shortcut right in `--text-3`; hover/keyboard-active `--accent-fill`
  background with `--on-accent` text (macOS menu highlight); separators `--line` with 5 px margin. Entrance:
  opacity 0 → 1 and `scale(.97) translateY(-4px)` → none over `--dur-2` `--ease-spring`, origin at the anchor.
- `.field` (text input) 28 px (search 36 px), `--bg-sunk`, radius `--r-s`, transparent border; focus `--bg`,
  `--line-strong` border and `--focus`.
- `.switch` 32 × 18, track `--line-strong` → `--accent-fill`, knob white with `--shadow-1`, spring slide.
- `.check` 16 px custom checkbox (radius `--r-xs`), checked `--accent-fill` with a white `check` glyph.
- `.kbd` 18 px, 11/500, `--bg-sunk`, 0.5 px `--line-strong` ring, radius `--r-xs`.
- `.card` `--bg-raised`, radius `--r-l`, `--shadow-1` + 0.5 px `--line` ring, padding 12/16.
- `.progress` 4 px, radius pill, track `--line`, bar `--accent-fill`; indeterminate shimmer.
- `.skeleton` `--bg-sunk` with a 1.2 s left-to-right highlight; `.fade-in` (opacity over 160 ms).
- `.empty`: 44 px `--bg-sunk` circle with a 20 px icon → title 15/600 → one 13 px `--text-2` sentence → buttons.
- `.section-title` 13/600 `--text`, sentence case; `.side-label` 11/600 `--text-3`.
- `.sheet`: `--bg-raised` (not translucent: sheets hold forms), radius `--r-xl`, `--shadow-3`, max-width 560 px
  (Settings 760 px); title 17/600; entrance `translateY(12px) scale(.98)` → none over `--dur-3` `--ease-spring`;
  scrim `--scrim` with `blur(2px)`.

#### 3.5.2 Kind tiles and badges (`ui/kinds.js`, `.kind-tile` in components.css)
- `kindTile(hitOrFile, size)` returns a tile: size 16 (icon only), 28 (inspector header), 32 (shelves),
  44 (rows), any larger (grid fallback). Radius `--r` (≥ 28 px) or `--r-xs`. Background
  `color-mix(in srgb, var(--k) 12%, transparent)` (fallback `--bg-sunk`), icon colour `var(--k)`.
- Kind → tint: image/screenshot → photo; video/screen recording → video; audio/music → audio;
  document/rtf/pages/epub/html/text → doc; pdf/scan → pdf; spreadsheet/numbers/csv → sheet;
  presentation/key → slides; code/data → code; archive → archive; email → email.
- **Code tiles show the language** (`PY GO KT RS TS JS C C++ C# SW RB PHP SH SQL R JV`, ≤ 3 characters, mono
  11/600) instead of a glyph; extension-less scripts show the language from the shebang. **Document tiles** keep
  the page glyph and add a 9/600 extension badge (`DOCX KEY PAGES EPUB HTML PDF XLSX`). Colour is never the only
  signal: icon or text always differs.

#### 3.5.3 Toolbar and search field (W2-SEARCH)
- Search field: 36 px, max 680 px, radius 10 px, `--bg-sunk`, 15 px text, search icon left, `⌘K` kbd right; on
  focus `--bg`, `--line-strong` border, `--focus`. Placeholder rotates through 3 examples from the user's own
  library (`home.examples`, demo examples in `?demo`), else "Search inside your files". Pills inside: 24 px,
  `--bg-selected`, `--accent` text 12/500, `x` icon.
- Status: a quiet text button, 7 px dot + 12 px `--text-2` label; a `lock` glyph replaces the dot when idle and
  private; click opens Activity. Never mentions downloads. Indexing shows a 2 px `--accent-fill` determinate
  progress line along the toolbar's bottom edge that fades out when done.
- Back/forward icon buttons (in-app history, also wired to the browser's Back/Forward).

#### 3.5.4 Suggestion palette (W2-SEARCH, `views/suggest.js`)
A dropdown attached to the search field (not a separate modal): `--material` + blur, radius `--r-l`,
`--shadow-2`, width = field width, max height 60 vh. Opens on focus with ⌘K, on typing, and on ↓. Sections
(13 px rows, 32 px tall, icon left, hint right, keyboard-active row `--accent-fill`/`--on-accent`):
1. **Filters** from the typed text: type aliases ("pdf" → Only PDFs), tags ("inv" → tag invoices), folders,
   languages ("py" → Python files), dates ("2024" → Taken in 2024, "last" → Last week / Last month), Starred.
2. **Files**: top 5 name or title matches (names tier), opening directly in the preview.
3. **Recent** and **Saved** searches (recent kept in `search.recent`, local only, with "Clear").
4. **Actions** (or only actions after ">"): Add folder, Find duplicates, Give readable names, Undo last change,
   Activity, Settings, Shortcuts, Toggle sidebar. Capability-gated actions are hidden.
↓/↑ move, Enter applies (a filter becomes a pill exactly like a chip click), Esc closes the palette before
clearing the text, Tab moves focus out.

#### 3.5.5 Filter bar (W2-SEARCH left, W2-RESULTS right)
- Left: `Type ▾ · Date ▾ · Folder ▾ · Tag ▾ · Starred · ⋯ (Size, Language, Found in)`. Each is a chip-style
  button that opens a short menu with counts from `facets(q)` (on Home from `home.kinds`/`home.langs`/tags). The
  active state shows on the button (`Type: PDFs ×`). Pills remain the only filter state. Chips that cannot narrow
  anything (count = total, or a kind group equal to a category) are never shown. The v1 "More filters…" popover
  becomes the ⋯ menu (class `.chip-more` kept).
- Right (`#results-tools`): count 13/600 tabular · sort menu (Relevance, Newest; W3-QUERY adds Largest, Name) ·
  list/grid `.seg` · ⋯ (Save search, Copy query). Hidden for 0 results except the count.

#### 3.5.6 Result row (W2-RESULTS)
```
[44 thumb] Title (14/500 --text)                                        12 Jun 2024 (12 --text-3, tabular)
           folder · Python · 0:12 (12 --text-2)                                    [☆] [⋯] on hover
           [icon] Said at 0:10  The spare key is under the green…  (label 12/500 --text-2; snippet 13 --text)
```
- 64 px rows inset 8 px from the list edges, radius `--r`, 2 px apart; hover `--bg-hover`; selected
  `--bg-selected`; keyboard-active also a 2 px `--accent-fill` bar on the left.
- Line 2 shows the language name for code, never the word "code"; the real filename appears here when line 1 is a
  smart title (with a tiny `sparkle` glyph and the tooltip "Sift named this from what's inside"). **No quotes.**
- Snippet 13 px `--text`, 1 line; "+3" as an 11 px `--text-3` badge (clickable: opens the preview at the match
  list). Code reasons show the source line with its line number in `--mono`, never the split-identifier index
  text.
- Thumbnail 44 px, radius `--r`, inner hairline (`inset 0 0 0 .5px var(--line)`); photos/posters `cover`; page
  renders as a 34 × 44 page shape (white, `--shadow-1`) centred in the slot; otherwise the kind tile. Hover shows
  a 16 px `.check` in the thumbnail's top-left corner (always visible on touch and once anything is selected).
- Rows rise 6 px and fade in, staggered 20 ms for the first 8 (reduced motion: none). Skeleton rows after
  150 ms without a result. Thumbnails fade in over 160 ms.

#### 3.5.7 Grid tile (W2-RESULTS)
- Fluid columns: `cols = max(1, floor((w + gap) / (176 + gap)))`, `tileW = floor((w - (cols-1)·gap) / cols)`, gap
  12 px (16 px from 1,200 px). Media box 4:3, radius `--r-l`, `--bg-sunk`, inner hairline; caption below: title
  13/500 one line (full name in `title`), then 12 `--text-3` date or duration.
- Photos `cover`; text-heavy pictures `contain` with 8 px padding (`thumbfit.js`). Video: duration badge
  bottom-right (11/600 white on `--overlay`, radius `--r-xs`, 10 px `play` glyph), no central play disc. PDFs and
  slides: the page render on a soft `--shadow-1` page. **Code and text files: a real mini preview**: the first 10
  lines (from `getText`, ≤ 600 chars, only for visible tiles, cached) in 8 px mono on a `--bg-raised` page with the
  language badge in the corner.
- Match reason on a bottom gradient (`transparent → --overlay`) inside the media box, white 12 px, shown on hover
  and on the active tile. Star top-right on hover in a 24 px `--overlay` chip with blur. Selected:
  `outline: 2px solid var(--accent-fill); outline-offset: 2px`. Only "couldn't read" shows as a status badge; no
  "needs helper" ring.
- Thumbnail size requested by DPR: rows 96, tiles 512 (new engine variant), Quick Look 1024.

#### 3.5.8 Inspector / preview pane (W2-PREVIEW)
- Surface `--bg-pane`, left hairline, no cards inside cards. Order: **header → Why it matched → media → kind
  section → facts → tags → all text**.
- Header: 28 px kind tile · title 17/600 (2 lines max) · right: small primary **Open** (browser: "Open" for types
  the browser can show, "Download" otherwise, tooltip explains the copy), star, ⋯. Meta line 12 `--text-2`:
  `IMG_4821.jpg · 54 KB · Photos › 2024` (root shown only when there is more than one).
- **Why it matched** card (`.card`, padding 8): header "Why it matched" 13/600 + `[ ]` kbd hints; up to 3 items:
  16 px tinted icon · label 12/500 `--text-2` · snippet 13/1.4 `--text`, 2-line clamp, window centred on the
  match; current item `--bg-selected`; "+N more". New reason kinds: `meaning` ("Similar meaning", `sparkle`) and
  `looks` ("Looks like", `eye`).
- Media sits directly on the pane, radius `--r-l`, max height 46 vh. Images: OCR boxes 1.5 px `--accent-fill`,
  `--accent-weak` fill, 2 px outset, radius 3; the box draws itself once on open (250 ms). PDFs: page with hit
  boxes from the text layer, floating pill pager `‹ 2 / 3 ›` (`--material`, `--shadow-2`). Code: `--bg-sunk` well,
  radius `--r-l`, line numbers `--text-3`, `--syn-*` colours, header with language badge, line count, copy.
- **Audio player** (custom; the native element stays hidden as the source): 36 px round play button
  (`--accent-fill`), time 12/500 tabular, 4 px scrubber (`--line-strong` track, `--accent-fill` progress) with 2 px
  match ticks at hit times; ←/→ 5 s, J/K/L.
- **Timeline** (transcripts and video moments): a 44 px timestamp column 12/500 tabular `--text-3` (no brackets,
  no mono), text 14/1.6; hit segments get `mark` plus a 2 px `--accent-fill` bar; the playing segment's time turns
  `--accent`. Video moments: 128 × 72 frames, radius `--r-s`, time bottom-left on `--overlay`, in a horizontal
  strip above the transcript; clicking seeks. Audio and video start 2 s before the match (v1 behaviour kept).
- Facts: two-column grid 12 px, keys `--text-3`, values `--text` (Dimensions, Camera, Taken, Duration, Pages,
  Size, Modified, Location). Tags: 24 px chips, "+ Add tag" ghost chip, suggestions as dashed chips with `plus`
  (the chip is the add action; dismiss is a separate small `x`). For junk names: a one-line suggestion
  "Rename to *2024-03-03 Guest Wi-Fi card.jpg*?" with one click (capability `renameFiles`).
- Multi-selection (2+): 3 stacked thumbnails, "3 files · 1.2 MB · 2 documents, 1 presentation", common and partial
  tags, big Tag / Rename with readable names / Move / Trash buttons.
- Changing file crossfades the content (opacity .4 → 1, 120 ms).

#### 3.5.9 Quick Look (W2-PREVIEW, `views/quicklook.js`)
- Space on a focused result (list, grid, inspector; never while typing) opens a modal dialog (`role="dialog"`,
  `aria-modal="true"`, focus trapped and restored). Mac: when `caps.quickLook` is true, Space keeps calling the
  native Quick Look (Mac-native behaviour); the in-app viewer is the browser's.
- Stage: `--scrim` (dark) with blur(20px); a centred panel max 92 vw × 88 vh, `--material` chrome bar (title,
  `‹ 3 of 23 ›`, Open, close) and the media at the largest fit (1024 px thumbnail first, then the full file for
  images, PDFs page by page, video/audio with the player at the match moment, code/text in a reading well).
- Opens with a FLIP zoom from the thumbnail rect (`--dur-3`, `--ease-spring`); reduced motion: fade. ←/→ (and
  ↑/↓ in grid) move through results; Esc or Space closes.

#### 3.5.10 Sidebar (W1-SHELL, `views/sidebar.js`)
(Later: **Folders**, with the standard places, stands directly under Home and Recents, and Collections shows four rows and
"Show all": `docs/progress/V2-PLACES.md`.)
- Header 52 px: app mark 20 px + "Sift" 15/600 + `sidebar` icon button. Sections with `.side-label` headers
  (click to collapse; state in `ui.sidebarCollapsed`): (no label) Home, Recents · **Library** Photos, Videos,
  Audio, Documents, Code (disclosure: languages with counts) · **Collections** Starred + automatic collections that
  exist · **Tags** (top 8, "Show all") · **Saved searches** (count, `.badge.accent` "N new").
- Rows 28 px, padding 0 8 px, radius `--r-s`, icon 16 px in `--accent`, label 13/500, count 12 `--text-3`
  tabular right-aligned; hover `--bg-hover`; current (the row whose query equals `q`) `--side-selected` with
  `aria-current="page"`.
- Items run queries: Home → `goHome()`; Recents → `setQuery('', {showAll:true, sort:'newest'})`; Photos →
  `type:photos` (groups from `filetypes.json`), Code languages → `lang:<id>`, Starred → `is:favorite`, collections
  → `is:<cat>`, tags → `tag:"<name>"`, saved → its query (and marks it seen in `saved.seenAt`).
- Tags and saved searches: right-click or ⋯ → Rename… (inline field), Delete… (confirm popover); calls
  `renameTag`/`deleteTag`/`renameSaved`/`deleteSaved` (fixes D3).
- Footer: "+ Add folder" (the right picker per capability flags) and a `lock` line "Private · in this browser" /
  "on this Mac" that opens Settings → Privacy.
- Drawer mode (< 1,000 px): slides in from the left over `--scrim` (`--dur-3`, `--ease-spring`), closes on
  item click, Esc or scrim click.

#### 3.5.11 Home v2 (W2-FIRSTRUN)
Max width 960 px, top padding `--s7`. Top to bottom:
1. **First-run card** while the first index runs: "Sift is reading Sift fixtures" 22/600, live counters with a
   count-up (files · photos with text · recordings · languages) from `queue.coverage` and `home`, per-stage bars,
   one line that changes as stages finish ("Text in photos is searchable now. Try *wifi password*"). When the
   queue goes idle it morphs into **All set** with a drawn check and the **Try searching** examples (from
   `home.examples`), which stay until the user has run 5 searches or dismisses them.
2. **Story shelves** (horizontal rows of 120 × 90 cards, `contain` on `--bg-sunk` so pages and screenshots stay
   readable, caption line under each): **Recently added** (`home.added`), **Names Sift fixed** (`is:unnamed`,
   old name struck through → suggested name, button "Rename these N" when `renameFiles`), **Screenshots with
   text** (`is:screenshot has:ocr`, caption = the matched line), **Things you said** (`has:speech`, caption = first
   sentence, play-from-here). Empty shelves are hidden; shelf order is fixed (no reflow while indexing).
3. **Browse**: one row of type chips with counts (Photos 312 · Code 1,204 (Python, Go, …) …).
4. **Saved searches** as cards with live count and "N new"; **Tags** as chips with counts and ⋯.
5. **Cleanup** cards: "63 duplicates · 1.2 GB → Review", "12 files have unclear names → Name them for me".
6. **Folders**: each root with count and state, "+ Add folder" (also a drop target).

#### 3.5.12 Welcome and splash (W2-FIRSTRUN)
- Splash: app mark 64 px with a soft pulse, "Getting Sift ready for offline use. This happens once." and an
  indeterminate `.progress`. Static markup + CSS.
- Welcome sheet (one sheet, three steps, `--r-xl`, 560 px):
  1. **Intro**: headline "Find any file by what's in it" 28/700; a row of four kind glyphs (photo, waveform, video,
     code) that light up in sequence once; a 160 px dashed drop target with a folder icon and the primary
     "Choose a folder"; under it "Not ready? **Look around with sample files →**" (`?demo`, browser).
  2. **What should Sift understand?** Switches with sizes: "What's said in recordings and videos" (speech helper)
     and "What's in your photos" (photo search & labels). Default on (off when `navigator.connection.saveData`).
     One line: "Downloads in the background from this site · 170 MB · nothing is uploaded." Mac: one switch for
     the Mac bundle (speech + meaning).
  3. **Here's what Sift is doing** (4-8 s, live from `queue` events): rows tick as stages start ("Finding files ✓
     1,204", "Reading text in photos…", "Listening to recordings…"), then the sheet closes into Home with the
     first-run card.
  "Restore tags from a backup file…" moves to a quiet footer link.

#### 3.5.13 Selection capsule, context menu, toasts (W3-ACTIONS)
- Capsule: `--material` + blur, radius pill, `--shadow-2`, 44 px: "3 selected" 13/600 · Tag · Star · Rename ·
  Move · Trash · `x` (icon-only below 600 px). Spring in from 12 px below.
- Context menu (right-click, long-press, Shift+F10 or the Menu key on a row/tile/inspector): Open · Open in new
  tab/Download · Quick Look · Reveal (Mac) · Tag… · Rename… · Move… · Trash · Copy path (Mac) · Show everything in
  ‹folder› · Find similar names. Same `.menu` component.
- Toasts: bottom-centre above the capsule, `--material`, radius `--r-l`, `--shadow-2`, 13 px, accent action
  13/600. "Undo" applies directly (the preview sheet stays for History).

### 3.6 Motion

| Moment | Spec |
|---|---|
| Hover, press | `--dur-1`; press `scale(.97)` |
| Menus, popovers, palette | `--dur-2` `--ease-spring`, scale .97 → 1 from the anchor |
| Sheets, Quick Look, sidebar drawer | `--dur-3` `--ease-spring` |
| Results arrive | 6 px rise + fade, 20 ms stagger, first 8 rows |
| Preview change | crossfade .4 → 1 over 120 ms |
| OCR box | draws itself once (250 ms) when the preview opens on a photo match |
| First-run counters | count up over 600 ms; check mark draws once when idle |
| Segmented thumb, switch knob | spring slide |
Only `transform` and `opacity` animate. `prefers-reduced-motion: reduce` keeps the v1 kill switch.

### 3.7 Accessibility
All text ≥ 4.5:1 (Appendix A); `--text-3` only for placeholders and non-essential meta. Results stay an ARIA
listbox with `aria-activedescendant`; sidebar is a `nav` with buttons and `aria-current`; palette is a
`listbox` popup on a `combobox` input (`aria-expanded`, `aria-controls`); Quick Look and the slide-over are real
dialogs; every icon-only control has an accessible name and a tooltip; status is never colour-only (dot + glyph +
text). Touch targets ≥ 28 px (≥ 40 px on `pointer: coarse`).

---

## 4. UX changes

### 4.1 Dead ends fixed (P0)
| # | Fix | Package |
|---|---|---|
| D1 | A model this engine does not offer is never shown or waited on: stages blocked on an unlisted model report `unavailable:<stage>` (not `needs_model`); no "download needed" in the status pill; no 0-byte download buttons; no "needs helper" ring on tiles. The photo helper becomes real (TinyCLIP). | W1-ENGINE, W2-SEARCH, W2-RESULTS, W3-SHEETS |
| D2 | Zero results: per-word correction, then **closest matches** (any word), labelled "No file has all these words. Closest matches:", plus "Remove ‹word›" chips from `result.missing`. | W1-CORE, W2-RESULTS |
| D3 | Rename/delete tags and saved searches (sidebar ⋯, Home ⋯, Settings → Tags with merge). | W1-SHELL, W2-FIRSTRUN, W3-SHEETS |
| D4/B1 | First-run examples: the leader emits a `settings` event after writing `ui.firstRunAt` (Mac `roots.py` too); Home also shows examples when `firstRunAt` is null but examples exist. | W1-ENGINE, W1-CORE, W2-FIRSTRUN |
| D5 | Plurals ("1 duplicate"). | W1-SHELL (`fmt.plural`) and every view |
| B2 | Demo "Give readable names" reads `req.items`. Playwright check. | W3-SHOWCASE |
| B3/B4 | Demo: no failed file in the status, demo video shows poster + timeline instead of "can't play". | W3-SHOWCASE |
| B11 | A single click never raises a bar with Trash: capsule for 2+ only. | W1-SHELL (quick fix), W3-ACTIONS |
| B14 | No curly quotes around smart titles. | W2-RESULTS |

### 4.2 Search
- Suggestion palette (3.5.4). ⌘K focuses the field and opens it; "/" focuses.
- **Typing state:** under 3 characters, never the no-results screen: the palette plus name matches and "Keep typing
  to search inside files". The no-results screen appears only after the query settles (600 ms or Enter).
- **Every hit explains itself:** prefix matches ("harb") get a reason (W1-CORE snippet change).
- **Auto-preview:** in windows ≥ 1,000 px, when a query settles and nothing is focused, the top hit is previewed
  (sets `previewId`, not `selection`).
- **History:** each committed query does `history.pushState({sift:{q, sort, layout, previewId}}, '', location.href)`
  (URL unchanged, SPEC §3.1 privacy rule kept); `popstate` restores; the last query survives a reload via
  `sessionStorage` (tab-local). ⌘[ ⌘] and the toolbar arrows use the same stack.
- Recent searches stored in `search.recent` (max 20, local, never exported, cleared by "Clear" and by wipe;
  `search.rememberRecent` off disables it).
- Meaning search results are fused into the list (RRF); meaning-only hits carry the "Similar meaning" reason.
  Settings → Search → "Also find files with a similar meaning" (`search.meaning`, default on).

### 4.3 Browsing and organizing
- Sidebar (3.5.10) replaces "no sidebar" (SPEC §3.1 amended).
- Filter bar on Home and results (3.5.5); chips that cannot narrow are hidden.
- Context menu, inline row actions (star, ⋯), hover checkboxes; capsule for 2+; multi-selection summary in the
  inspector.
- Window-wide drop: dragging a folder anywhere shows "Drop to add to Sift" (browser handles, Mac
  `droppedPaths`).
- Toast "Undo" applies directly; dedupe shows "Preview · frees 752 bytes" on its primary button; rename shows a
  before/after list animation.

### 4.4 Copy changes
| Now | v2 |
|---|---|
| "Up to date · download needed" | (nothing about downloads in the pill) |
| "Needs the photo helper… Get it" (when unavailable) | hidden; when available but not installed: one Home card, once |
| "Download 0 bytes" | never shown |
| "Open copy" | "Open" or "Download" by type (tooltip: "Opens a copy in a new tab") |
| "Duplicates 1 files (752 bytes)" | "1 duplicate · 752 bytes" |
| "Nothing contains **ha**." (while typing) | "Keep typing to search inside files" |
| "Badly named 12 → Give readable names" | "12 files have unclear names → Name them for me" |
| "Select a file to see why it matched." | (auto-preview; pane hidden when nothing is focused) |
| "Things in photos" / "photo model" / "photo helper" | one name: "Photo search" |
| "Restore tags from a backup file…" on Welcome | quiet footer link |
| `Search inside your files — try "wifi password"…` (hard-coded) | rotating examples from the user's own files |

---

## 5. New browser capabilities

### 5.1 Models (all fetched at build time by `tools/build-site.mjs` from pinned revisions with pinned SHA-256, served from `/file-organize/app/models/<id>/`, never committed)

| id | Feature | Upstream (pinned revision) | Licence | Files on the site | File MB | Default |
|---|---|---|---|---|---|---|
| `potion-base-8M` | Meaning search | `minishlab/potion-base-8M` @ `bf8b0566…` | MIT | `embeddings.int8.bin` (derived from `model.safetensors`), `vocab.txt`, `config.json`, `tokenizer_config.json` | 7.9 | **built in** (`auto`) |
| `tinyclip-39m` | Photo search & labels | `onnx-community/TinyCLIP-ViT-39M-16-Text-19M-YFCC15M-ONNX` @ `3db5c5bb…` | MIT (upstream microsoft/Cream; card has no tag: cite upstream) | `onnx/vision_model_quantized.onnx` + `onnx/text_model_quantized.onnx` (derived by splitting `onnx/model_quantized.onnx`, 84.7 MB), `tokenizer.json`, `preprocessor_config.json`, `config.json` | ≈ 89 | Welcome switch "photos" (on) |
| `moonshine-base` | English speech | `onnx-community/moonshine-base-ONNX` @ `b1e9b6aa…` | MIT (English models only) | `onnx/encoder_model_fp16.onnx` (40.5), `onnx/decoder_model_merged_quantized.onnx` (42.5), `tokenizer.json`, `tokenizer_config.json`, `config.json`, `generation_config.json`, `preprocessor_config.json` | ≈ 87 | Welcome switch "speech" (on) after W3-SPEECH |
| `silero-vad` | Speech segments ("said at") | `onnx-community/silero-vad` @ `e71cae96…` | MIT | `onnx/model.onnx` | 2.2 | with speech |
| `ppocr-v5` | Better text in photos | PP-OCRv5 mobile det + latin rec + PP-OCR cls ONNX (RapidOCR exports; C1 pins an HF mirror or the ModelScope URL used by the web-ocr spike) | Apache-2.0 | det, rec, cls `.onnx` + `rec.chars.json` (derived from the rec model's metadata) | ≈ 28 | opt-in |
| `whisper-base` | Speech in other languages | existing pin | MIT | + `onnx/encoder_model_fp16.onnx` (q8 encoder removed by W3-SPEECH) | ≈ 98 | opt-in |
| `whisper-tiny.en` | Legacy English speech | existing pin | MIT | unchanged | 43.5 | hidden unless installed (after W3-SPEECH) |
| `mobileclip-s0` | — | removed from the catalogue (W2-PHOTOS) | Apple Sample Code | — | — | — |

Excluded on licence grounds: MobileCLIP/MobileCLIP2, Moonshine non-English models, jina-clip-v2, EmbeddingGemma.
Each shipped model gets its licence text in `LICENSES/models/<id>.txt` and an entry in the generated
`LICENSES/THIRD_PARTY.md` (published models only), with a note for derived files ("int8 table quantised from the
published fp32 table", "graph split of the published ONNX model, weights unchanged").

**Pages budget** (file bytes; GitHub Pages gzips `.onnx`/`.wasm`, so transfers are smaller):

| | MB |
|---|---|
| App shell + vendor (incl. ORT JS API for PP-OCR, hash-wasm) | ≈ 43 |
| whisper-tiny.en (legacy) | 43.5 |
| whisper-base with fp16 encoder | ≈ 98 (≈ 121 while both encoders exist, waves 1-3) |
| potion-base-8M int8 | 7.9 |
| tinyclip-39m split | ≈ 89 |
| moonshine-base + silero-vad | ≈ 89 |
| ppocr-v5 | ≈ 28 |
| **Total** | **≈ 400** (gate raised from 600 to 700 MB; per-file gate stays 95 MB) |

### 5.2 Helper flow
- **Built in (browser):** `potion-base-8M` has `"auto": true`: after the first folder is added the engine fetches it
  from this site in the background (hash-checked, cached in `sift-models-v1`), like Tesseract's language data.
  Settings → Helpers lists it as "Meaning search · built in · 7.9 MB" (Remove re-downloads on next use).
- **Welcome switches** (3.5.12): speech and photos, explicit `downloadModels([ids])` of the models the engine's
  stages declare as primary for those features.
- **In-context offers** (once each, dismissible): "Better text in photos (28 MB)" when the library has ≥ 20
  screenshots or text photos; "Speech in other languages (98 MB)" when transcripts look non-English or nearly
  empty. Shown in Activity and in the inspector of an affected file.
- **Settings → Helpers**: every offered helper with size, licence, state, Download/Cancel/Remove.
- The engine lists only catalogue models that a registered stage or provider declares (`models` export, 7.6).
  Roles: `primary` (offered), `optional` (offered, never default), `legacy` (listed only while installed).

### 5.3 How the new features run (browser)
- **Meaning search (W2-MEANING):** a new `embed` stage (lane `embed`, CPU-light) chunks each file's text (7.4) and
  writes 256-d float16 vectors to `embeddings` (`model = 'potion-base-8M@bf8b0566'`). The writer enqueues `embed`
  whenever `content`, `ocr` or `transcript` changes. A `semantic` provider keeps every vector as an int8 matrix in
  its own worker (25k files ≈ 100k chunks ≈ 25 MB, 10-40 ms per query) and answers `candidates(q)` on submitted
  queries only (never while typing). Fusion is RRF (k = 60) inside `search_flow` (7.3), with a cosine floor
  (`semantic.minCos`, start 0.35, tuned on fixtures).
- **Photo search & labels (W2-PHOTOS):** the `labels` stage runs the TinyCLIP vision tower per image (≈ 128 ms with
  4 threads), writes zero-shot labels (the `labels.json` prompt vocabulary; the prompt text-embedding table is
  computed once at runtime with the text tower and cached in IndexedDB, keyed by model revision, so no build-time
  browser is needed) and a 512-d image vector (`col = 'image'`). A `visual` provider holds image vectors in memory
  and embeds the query with the text tower (≈ 12 ms) in a small dedicated worker that may stay loaded.
- **Better text in photos (W3-OCR):** when `ppocr-v5` is installed, photos and screenshots go through PP-OCRv5 (det
  → cls → rec, from the web-ocr spike) instead of Tesseract; video frames and scanned PDFs keep Tesseract.
- **English speech (W3-SPEECH):** Silero VAD segments the audio (also skips silence and music), Moonshine
  transcribes each segment; segment start times give "Said at 0:42". whisper-tiny.en remains as the legacy
  fallback if it is installed and Moonshine is not.

### 5.4 WebGPU and WASM behaviour (v2.0)
- All models run on the vendored ORT WASM SIMD threaded build. `numThreads = min(4, max(1, hardwareConcurrency
  - 1))` when cross-origin isolated, else 1.
- One **heavy** model at a time (TinyCLIP vision, Moonshine/Whisper, PP-OCR share the heavy slot). **Light**
  models (potion table, TinyCLIP text tower ≤ 64 MB) may stay loaded in their own workers.
- Heavy lanes pause for 2 s after every typing-mode search (the leader sees them), and yield between items so
  cancellation stays instant. GPU helpers do not exist in v2.0; `caps.webgpu` stays false.
- v2.1 (section 13): a CI bench times fp16/q4f16 files on `device:'webgpu'` vs WASM on the macOS runner (the probe
  found a real Apple adapter with `shader-f16`, also in workers); if it wins, ship the JSPI (Chrome) and asyncify
  (Safari 26, Firefox 145) ORT builds, loaded only when a GPU helper runs.

---

## 6. Engine upgrades

| Upgrade | Engines | Package |
|---|---|---|
| Providers registry (`engine/web/providers/`), async candidate lists into `search_flow` | browser | W1-ENGINE |
| `StageResult.embeddings` written by the writer; `embed` auto-enqueue; `embed` lane; `coverage.embed` | browser | W1-ENGINE |
| Model catalogue: `feature`, `auto`, `derive` (build), declared models, `unavailable:<stage>` | browser | W1-ENGINE, W1-INFRA |
| Adaptive pools from cores and `deviceMemory` (extract `clamp(cores/3,1,4)`, OCR `clamp(floor(cores/3),1,4)` capped by memory/263 MB, io 4) | browser | W2-SPEED |
| Dedicated interactive render worker (thumbnails, page renders, `imageSize`) | browser | W2-SPEED |
| SHA-256 of files > 8 MB and the quick-hash backfill in a worker with hash-wasm (MIT) | browser | W2-SPEED |
| In-memory queue counters, reconciled by the full query every 30 s; no `queue` events while hidden | browser | W2-SPEED |
| 512 px thumbnail variant (`THUMB_SIZES = [96, 256, 512, 1024]`); engines clamp to the nearest size ≥ request | browser (Mac renders any size already; verify) | W2-SPEED |
| Typing pauses heavy lanes 2 s; `numThreads` rule | browser | W2-SPEED |
| CI perf job (25k/100k synthetic library: names-searchable time, files/min per stage, as-you-type p50/p95 idle and while indexing, rescan, memory) | browser | W2-SPEED |
| FTS write coalescing: derive before writing `doc_text`, one `UPDATE` with content + title + labels, skip when unchanged | both | W3-MAC |
| Meaning search on the Mac (same model, same core, numpy matrix) | Mac | W3-MAC |
| Natural phrases, sort by size/name, smart-title secret rule | both (shared core) | W3-QUERY |

---

## 7. Contracts and shared core (exact)

### 7.1 `engine/contract.js` (W1-CORE)
- `CAPABILITY_FLAGS` appends `'semanticSearch', 'imageSearch'` (order matters; `mac/sift/capabilities.py` mirrors).
  Browser: both from providers (false until W2-MEANING / W2-PHOTOS flip their provider's `capabilities`). Mac:
  `semanticSearch` false until W3-MAC, `imageSearch` false in v2.
- `ReasonKind` adds `'meaning'` and `'looks'`. `Reason` for them: `{kind, col, snippetHtml, charStart?}`
  (`meaning`: `col` is the chunk column, snippet from that chunk; `looks`: `col:'image'`, snippet = escaped query
  text).
- `SearchResult.tier` adds `'closest'`; new field `missing: string[]` (always present, `[]` by default): free-text
  words that occur in no file.
- `Home` adds `kinds: FacetValue[]` (per `filetypes.json` group, raw `type:<group>`, zero counts omitted),
  `langs: FacetValue[]` (top `home.langsMax` = 12), `added: Hit[]` (top `home.addedMax` = 12 by
  `files.first_seen` desc, status ok/offline), and `saved[]` gains `count:number` and `newCount:number` (files
  whose `first_seen` is after `settings['saved.seenAt'][id]`, else after the saved search's `created_at`; computed
  for the first `home.savedCountMax` = 12, others 0).
- `QueueStatus.coverage` adds `embed:number`. `blockedByReason` may hold `unavailable:<stage>`.
- `ModelState` adds `feature:'speech'|'speech-multi'|'photos'|'ocr'|'meaning'|null`, `auto:boolean`,
  `role:'primary'|'optional'|'legacy'`.
- `StageResult` adds `embeddings?: {col:string, charStart:number, charEnd:number, model:string, vec:Uint8Array}[]`
  (`vec` = float16 little-endian, L2-normalised). The writer replaces all rows of that file + model (+ `col` set).
- Thumbnail sizes documented as `96 | 256 | 512 | 1024`.
- `SETTINGS_KEYS` appends: `search.recent` (string[] ≤ 20, default []), `search.rememberRecent` (bool, true),
  `search.meaning` (bool, true), `saved.seenAt` (object id → epoch s, {}), `ui.sidebar` ('auto'|'shown'|'hidden',
  'auto'), `ui.sidebarCollapsed` (string[], []). Defaults and validators in `engine/web/storage.js` and
  `mac/sift/settings.py`. `search.recent` and `saved.seenAt` are excluded from `exportUserData`.

### 7.2 `site/app/shared/constants.json` (W1-CORE)
`search.rrfK 60`, `search.fuseWindow 200`, `search.extraTop 50`, `search.providerTimeoutMs 600`,
`search.closestMax 50`, `semantic.minCos 0.35`, `embed.chunkChars 1000`, `embed.maxChunks 64`, `home.addedMax 12`,
`home.langsMax 12`, `home.savedCountMax 12`, `recent.max 20`.

### 7.3 `core/search_flow` (both ports, W1-CORE)
- `run_search(db, q, opts, extra=None)` / `runSearch(db, q, opts, extra)`. `extra = {lists: [{kind:'meaning'|'looks',
  items:[{id, score, col?, charStart?, charEnd?}]}]}`. Applied only for `sort = relevance` and `tier` `ranked` or
  strict total 0. Steps: drop items failing the compiled filters (`plan.filter_ids(cq, ids)`, new, both ports);
  take the lexical top `fuseWindow`; RRF `score = Σ 1/(k + rank)` over the lexical list and each extra list (top
  `extraTop`); fused order replaces the window; extra-only hits get the extra reason; hits in both keep the lexical
  reason and `moreReasons + 1` (in `closest`, a photo of the looks list matched only by words in its text takes the
  looks reason); `total += extra-only count`. Deterministic tie-break by file id. `core/fuse.{js,py}`
  holds `rrf(lists, k)`.
- **Zero results:** if strict total is 0 and there is at least one positive free-text word: (1) per-word correction
  against the vocab (`core/fuzzy`), re-run, set `corrected` if it finds files; (2) else an OR query of the words
  with the same filters, `tier:'closest'`, up to `closestMax`, plain function words ("a", "on") left out of both unless
  there is nothing else; `missing` = words with zero document frequency.
- **Prefix matches:** every hit of tier `ranked` has a non-null `reason`; snippets highlight tokens that start with a
  prefix term.
- `run_home` adds `kinds`, `langs`, `added`, saved `count`/`newCount` (reads `settings` itself through the db
  adapter; no signature change).

### 7.4 `core/embed` (both ports, W1-ENGINE)
- **Tokenizer:** BERT basic tokenizer (NFD, strip accents, lowercase, split on whitespace and punctuation, CJK
  characters separate) + WordPiece greedy longest match with `##` continuation, words > 100 chars → `[UNK]`. Vocab
  from `vocab.txt`. `[UNK]` ids are dropped (match the model2vec reference; verify). First 512 tokens only.
- **Embed:** mean of the dequantised rows of the token ids, L2-normalised, `Float32Array(256)`; empty → `null`.
- **Int8 table file** (`embeddings.int8.bin`): little-endian; bytes 0-7 magic `SIFTE8\0\0`; u32 version 1; u32
  rows; u32 dims; u32 reserved 0; then `f32 scale[rows]`; then `i8 q[rows*dims]`. Quantisation from the fp32
  `embeddings` tensor of `model.safetensors`: per row `scale = max|x| / 127` (1 if 0), `q = clamp(sign(x) ·
  floor(|x|/scale + 0.5), -127, 127)`. `tools/derive_model.py` (W1-INFRA) and `core/embed.py` (Mac, quantising the
  downloaded fp32 file in memory) implement the same rule; W2-MEANING adds a test that both produce identical bytes.
- **Chunker** `chunks(doc) → [{col, charStart, charEnd, text}]`: columns in order `title` (name identifiers + smart
  title, one chunk), `content`, `ocr`, `transcript`; split at ≤ `chunkChars` code points preferring `\n\n`, then
  `\n`, then sentence end, then space; drop chunks with < 3 word tokens; at most `maxChunks` per file; offsets in
  code points (SPEC §6.9).
- `toF16(vec) → Uint8Array`, `fromF16(bytes) → Float32Array`, `cosine(a, b)`.
- Vectors: `tests/vectors/embed.json` from `tools/gen_vectors_embed.py`, self-contained (a synthetic ~200-token
  vocab and a synthetic table), so CI needs no model download.

### 7.5 Browser providers (W1-ENGINE creates; W2 packages implement)
```js
// site/app/engine/web/providers/<name>.js
export const provider = {
  name: 'semantic',                                   // 'semantic' | 'visual'
  capabilities: { semanticSearch: false },            // merged into engineInfo().capabilities by the leader
  models: [{ id: 'potion-base-8M', role: 'primary' }],
  async init(ctx) {},       // ctx: {db, repo, writer, spawnWorker, ml, models, settings, emit, constants}
  async warm() {},          // called 2 s after boot when idle if the model is installed
  async candidates(q, { terms, text, chips }) { return []; },   // submit mode only; [{id, score, col?, charStart?, charEnd?}]
  onLibrary(ids) {},        // files changed or removed: refresh or drop their vectors
  async close() {},
};
```
`providers/index.js` is the fixed list (`semantic`, `visual`). `search.js` calls every provider whose capability is
on (and, for meaning, `settings['search.meaning']`) in parallel with a `search.providerTimeoutMs` budget, then
calls `runSearch(..., extra)`. A provider that throws or times out contributes nothing. While its optional `cold()`
returns true (the model still has to load) it gets `search.providerColdMs` (5,000) once.

### 7.6 Stages declare models (W1-ENGINE)
Each `engine/web/stages/*.js` `stage` and each provider may export `models: [{id, role}]`. `listModels` returns
catalogue entries that are declared (legacy ones only while installed) with `feature`, `auto`, `role`. A stage
whose declared primary model is not in the catalogue is reported `unavailable:<stage>`.

### 7.7 `models-web.json` schema additions (W1-INFRA; parsed by W1-ENGINE's `ml/catalog.js`)
- Model: `"feature"`, `"auto": true|false`, `"licenceFile": "LICENSES/models/<id>.txt"`, `"upstream"` (URL of the
  model card, for THIRD_PARTY).
- File: `"src"` may be an absolute `https://` URL (build-time source, for models whose files live in two repos).
  `"derive": {"op": "static-int8"|"onnx-extract"|"onnx-meta", "from": "<file name in the same entry or url>",
  "fromSha256": "…", "fromBytes": n, "args": {…}}`: `build-site` fetches `from` (pinned), runs
  `tools/derive_model.py`, and verifies the output's pinned `bytes` and `sha256`. Derived files are served like any
  other file. Source files used only for derivation carry `"serve": false`.

### 7.8 UI store keys and views (W1-SHELL)
- New store keys: `sidebar` (`'shown'|'hidden'`, set by sidebar), `palette` (bool, W2-SEARCH), `quicklook`
  (`FileId|null`, W2-PREVIEW), `firstRun` (object|null, W2-FIRSTRUN). `home` is now set by `ui/homedata.js`
  (W1-SHELL; refreshes on boot, `libraryTick` (debounced 2 s), `roots`, `settings`). `popover.kind` adds
  `'context'` and `'filterbar'`.
- New views registered in `ui/app.js` `VIEWS` (stubs in wave 1, filled later): `sidebar` (W1-SHELL), `suggest`
  (W2-SEARCH), `quicklook` (W2-PREVIEW), `dropzone` (W2-FIRSTRUN), `contextmenu` (W3-ACTIONS). Their CSS files exist
  from wave 1 and are linked in `index.html`.
- Esc order: context menu/popover → palette → Quick Look → sheet → preview (narrow or Home) → selection.
- New slots in `index.html`: `#view-sidebar`, `#results-tools`, `#view-suggest`, `#view-quicklook`,
  `#view-dropzone`, `#view-contextmenu`.
- `ui/kinds.js` (W1-SHELL): `tintOf(kind)`, `badgeOf(hit)`, `kindTile(hit, size)`.
- `ui/format.js` adds `plural(n, one, many)`, `stageLabel(stage)` (incl. `embed` "Understanding meaning"),
  reason labels for `meaning` ("Similar meaning") and `looks` ("Looks like").

---

## 8. Mac parity

| Area | Mac in v2 | Notes |
|---|---|---|
| Whole visual refresh, sidebar, toolbar, palette, filter bar, inspector, Home v2, Welcome, capsule, context menu | **yes** (same UI files) | WKWebView: `-webkit-backdrop-filter`, `color-mix` with fallbacks; tested with Mac capability flags in a FakeEngine spec (W3-MAC) |
| Window vibrancy | **Mac only** | W3-MAC: pywebview `vibrancy=True` where supported; `html.mac-vibrancy` makes the window backdrop transparent so the sidebar shows real NSVisualEffect material; falls back to the CSS look |
| Quick Look on Space | native Quick Look (`caps.quickLook`) | in-app viewer is browser-only |
| Browser history | no-op beyond the in-app stack | |
| Zero-result fallback, prefix reasons, Home additions, saved counts, natural phrases, sort by size/name, smart-title secret rule | **yes** (shared core, both ports, vectors) | |
| Meaning search | **yes, W3-MAC** | same potion model (fp32 safetensors downloaded with consent, quantised in memory with the identical rule), `stages/embed.py`, numpy matrix in the search service, RRF via shared `search_flow` |
| Photo search by description (TinyCLIP) | **no** (`imageSearch:false`) | Mac keeps Apple Vision labels (1,303 labels); CLIP on the Mac via onnxruntime is v2.1 |
| Better text in photos (PP-OCR) | **no** | Apple Vision OCR is better |
| Speech | unchanged (whisper base via whisper.cpp + Silero VAD) | |
| Throughput upgrades | browser only | |
| FTS write coalescing | **yes** (both writers) | |
| Window-wide drop | **yes** (`droppedPaths`) | |
| New settings keys | **yes** | `mac/sift/settings.py` |

---

## 9. Privacy, security and test implications

- **Network:** still zero third-party requests at runtime. New runtime fetches are same-origin model files under
  `/app/models/` (the built-in meaning table fetched automatically after the first folder; everything else on a
  click). The network audit gains a check that the auto fetch is same-origin and happens only after a folder is
  added; the CSP stays byte-identical (`wasm-unsafe-eval` already present, workers same-origin). The landing page
  stays script-free under its strict CSP (CSS-only animation, self-hosted images).
- **README and privacy.html** must say: "Sift also downloads its small built-in meaning-search table (8 MB) from
  its own site after you add a folder; other helpers download only when you switch them on." (W3-SHOWCASE)
- **Local data:** recent searches and `saved.seenAt` live in the local index settings, are excluded from user-data
  export, and are wiped by Wipe. `history.pushState` never changes the URL; only the tab's own session history
  holds the state object.
- **Smart titles never show secrets** (W3-QUERY): a best line matching `password|passcode|pin|iban|card number|cvv`
  is titled by its label only ("Wi-Fi password card").
- **Model integrity:** every file, including derived files, is pinned by size and SHA-256 and re-hashed at load
  (v1 rule). Derived files are deterministic for pinned inputs and pinned tool versions (`requirements-build.txt`).
- **Tests:** Python/JS parity vectors extended (search, home, plan, snippet, fuzzy, fuse, embed, query, dates,
  smarttitle). Each package adds Playwright specs (CI `web` job) and a screenshots set. `web-e2e` gains Moonshine
  speech expectations (W3-SPEECH). `mac-e2e` gains a meaning-search row (W3-MAC). Network and CSP audits must stay
  green on every push.

---

## 10. Seeing the UI (CI only: never launch a browser locally)

The GPU sentinel kills local Chromium. Every visual check goes through GitHub Actions:

```sh
# after W1-INFRA lands (inputs: sets, shots_only):
gh workflow run ci.yml --ref main -f sets=<set,set> -f shots_only=true
gh run list --workflow ci.yml --limit 3        # find the run id
gh run watch <id>
gh run download <id> -n screenshots -D <scratch dir>
```

- `tests/e2e/screenshots.mjs` is a runner; each set is a module `tests/e2e/shots/<set>.mjs`:
  ```js
  export const set = { name: 'search', needs: 'fixtures' /* | 'demo' | 'landing' | 'fake' */,
                       viewport: { width: 1440, height: 900 }, scale: 1 };
  export async function run(t) { /* t.page, t.shoot(name, {themes, fullPage, clip, selector}), t.search(q),
     t.selectHit(q, relPath), t.runQuery(q), t.closeAll(), t.waitThumbs(), t.waitIdle(), t.setViewport(w, h) */ }
  ```
  Output `<out>/<set>/<nn>-<name>-<theme>.png`. A failing step is recorded in `report.json` and never fails the
  job, except the `final` README set (strict: console errors, off-origin requests, PNG ≥ 400 KB).
  `--sets all` runs every non-legacy set; `--sets legacy` runs the v1 audit sets (kept for before/after).
- Dispatch runs get their own concurrency group, so pushes to main no longer cancel them.
- Playwright specs (`tests/web/**/*.spec.mjs`) run in CI on every push; Node tests and pytest may run locally.

---

## 11. Work packages and waves

### 11.0 Rules for every package
1. Read this plan (the sections your brief cites) and SPEC v1 for anything not amended here.
2. **Edit only files you own** (listed in your brief; new files you create inside an owned directory or named in
   your brief are yours). Anything else you need goes under "Requests" in your progress note; never edit it.
3. **Selectors are a contract.** Keep ids, classes and attributes that existing specs use (`#search-input`,
   `#results-list`, `#hit-<id>`, `[role=option]`, `.hit-row`, `.tile`, `.thumb`, `.thumb-l`, `.qpill`, `.qpill-x`,
   `.qpill.scope`, `.chip-more`, `.p11-pop.mf`, `#pv-title`, `.pv-*`, `.selbar`, `.toast`, `.popover`,
   `.organize-sheet`, `.welcome-sheet`, `.welcome-speech`, `.welcome-note`, `.drop-zone`, `.helpers-card`,
   `.activity-sheet`, `.activity-sources`, `.settings-sheet`, `.settings-flash`, `.shortcuts-sheet`, `.model-row`,
   `.model-state`, `.root-card`, `.res-newpill`, `.sheet-status`, `.recovery-dialog`, `.trash-skipped`,
   `.tech-details`, `.view-home .home`, `data-cap`, `data-model`, `data-folder`). Change markup around them freely.
   You may edit only the existing spec files you own.
4. **CSP:** no inline `<script>`/`<style>`/`style=""`; geometry via `element.style`; no `innerHTML` except
   `dom.setMarkedHtml`; no web fonts; no new origins; no `eval`.
5. **Capabilities:** every engine-dependent control has `data-cap`; the UI must work on the Mac HttpEngine
   (check with the FakeEngine and Mac capability flags).
6. **Tokens only** (section 3.2) and the component kit (3.5.1) in CSS; motion respects reduced motion.
7. **Shared core:** change Python and JS together, regenerate vectors (`.venv/bin/python tools/gen_vectors.py`),
   run `node --test "tests/js/**/*.test.mjs"` and `.venv/bin/python -m pytest tests/py -q` locally.
8. **No local browsers.** Playwright runs in CI; screenshots via section 10. Add your own `tests/e2e/shots/<set>.mjs`
   and look at the PNGs before you call the work done.
9. Commit path-limited (`git add -- <paths> && git commit -m "…" -- <paths>`), retry on `index.lock`,
   `git pull --rebase` if the push is rejected, push to `origin main`, never force-push, no attribution lines, no
   personal paths, emails, tokens or model files. Commit and push early and often; keep
   `docs/progress/V2-<ID>.md` current (done, left, requests, CI run ids).
10. After pushing, watch CI (`gh run watch`) and fix anything your change turned red.

### 11.1 Ownership matrix

**Wave 1 (foundation)**

| Package | Owns |
|---|---|
| W1-SHELL | `site/app/ui/{tokens.css,base.css,app.js,store.js,dom.js,format.js,kinds.js*,homedata.js*,icons.svg}`, `site/app/ui/css/{components,shell,sidebar,suggest,quicklook,dropzone,contextmenu}.css*`, `site/app/ui/views/{sidebar,suggest,quicklook,dropzone,contextmenu}.js*`, `site/app/ui/views/selection.js` (2+ rule only), `site/app/index.html`, `site/app/icons/*`, `site/favicon.svg`, `tools/make_icons.py*`, `tests/web/ui/v2-shell.spec.mjs*`, `tests/web/ui/sheets-actions.spec.mjs`, `tests/js/ui/kinds.test.mjs*`, `tests/e2e/shots/shell.mjs*` |
| W1-CORE | `site/app/engine/contract.js`, `site/app/shared/constants.json`, `site/app/engine/web/storage.js`, `mac/sift/{capabilities.py,settings.py}`, `mac/sift/pipeline/roots.py`, core `search_flow`, `plan`, `snippet`, `fuzzy`, `fuse*` (`site/app/engine/core/*.js` and `mac/sift/core/*.py`), `tools/gen_vectors.py`, `tests/vectors/{search,home,plan,snippet,fuzzy,fuse*,matches,facets}.json`, `tests/py/core/{test_vectors,test_core_rules}.py`, `tests/js/core/{vectors,search_flow}.test.mjs`, `tests/js/contract/*.test.mjs` |
| W1-INFRA | `site/app/shared/models-web.json`, `tools/{derive_model.py*,build-site.mjs,vendor.mjs}`, `tools/vendor.d/ml.json`, `requirements-build.txt*`, `LICENSES/THIRD_PARTY.md`, `LICENSES/models/*`, `.github/workflows/ci.yml`, `tests/e2e/screenshots.mjs`, `tests/e2e/shots/{_lib,legacy-final,legacy-audit,legacy-ux,legacy-delight}.mjs*`, `tests/js/tools/*.test.mjs` |
| W1-ENGINE | `site/app/engine/core/embed.js*`, `mac/sift/core/embed.py*`, `tools/gen_vectors_embed.py*`, `tests/vectors/embed.json*`, `tests/js/core/embed.test.mjs*`, `tests/py/core/test_embed.py*`, `site/app/engine/web/{leader,search,writer,scheduler}.js`, `site/app/engine/web/providers/*`, `site/app/engine/web/stages/{index,embed*}.js`, `site/app/engine/web/ml/{catalog,models}.js`, `site/app/engine/web/handlers/models.js`, `tests/web/engine/{providers*,writer}.spec.mjs` |

**Wave 2**

| Package | Owns |
|---|---|
| W2-SEARCH | `ui/views/{topbar,chips,suggest}.js`, `ui/css/{topbar,chips,suggest}.css`, `ui/views/preview/{_query,_search}.js`, `ui/waiting.js`, `tests/web/ui/{main-flow,v2-search*}.spec.mjs`, `tests/e2e/shots/search.mjs*` |
| W2-RESULTS | `ui/views/results.js`, `ui/css/results.css`, `ui/views/preview/_common.js`, `ui/{thumbfit,format,kinds}.js`, `tests/web/ui/{thumbs,main-units,review-ui,v2-results*}.spec.mjs`, `tests/js/ui/*.test.mjs`, `tests/e2e/shots/results.mjs*` |
| W2-PREVIEW | `ui/views/preview.js`, `ui/css/{preview,quicklook}.css`, `ui/views/quicklook.js`, `ui/views/preview/{image,audio,video,code,pdf,doc,sheet,archive,other,_media}.js`, `tests/web/ui/{main-preview,v2-preview*}.spec.mjs`, `tests/e2e/shots/preview.mjs*` |
| W2-FIRSTRUN | `ui/views/{welcome,home,dropzone}.js`, `ui/css/{welcome,home,dropzone}.css`, `ui/homedata.js`, `site/app/index.html` (splash markup only), `site/app/boot.js`, `tests/web/ui/{sheets-welcome,v2-firstrun*}.spec.mjs`, `tests/e2e/shots/firstrun.mjs*` |
| W2-MEANING | `engine/web/providers/semantic.js`, `engine/web/ml/semantic-worker.js*`, `engine/web/stages/embed.js`, `site/app/shared/constants.json`, `tests/web/ml/semantic*.spec.mjs*`, `tests/js/core/embed-derive.test.mjs*`, `tests/e2e/shots/meaning.mjs*` |
| W2-PHOTOS | `engine/web/providers/visual.js`, `engine/web/ml/{labels-worker,clip,client,models,tf,paths}.js`, `engine/web/ml/clip-text-worker.js*`, `engine/web/stages/labels.js`, `site/app/shared/models-web.json`, `tools/gen_clip_labels.mjs`, `tests/web/ml/{labels,photos*}.spec.mjs`, `tests/e2e/shots/photos.mjs*` |
| W2-SPEED | `engine/web/{leader,scheduler,render}.js`, `engine/web/extract/{client,worker}.js`, `engine/web/stages/hash.js`, `tools/vendor.d/core.json`, `LICENSES/THIRD_PARTY.md`, `mac/sift/pipeline/render.py` (only if 512 px needs it), `.github/workflows/ci.yml`, `tests/e2e/perf.mjs*`, `tests/e2e/perf/*`, `tests/web/engine/pools*.spec.mjs*` |

**Wave 3**

| Package | Owns |
|---|---|
| W3-ACTIONS | `ui/views/{selection,tagging,organize,toasts,contextmenu}.js`, `ui/css/{selection,tagging,organize,toasts,contextmenu}.css`, `ui/actions.js`, `tests/web/ui/{sheets-actions,v2-actions*}.spec.mjs`, `tests/e2e/shots/actions.mjs*` |
| W3-SHEETS | `ui/views/{settings,activity,helpers,banners,shortcuts,sidebar}.js`, `ui/css/{settings,activity,helpers,banners,shortcuts,sidebar,components,shell}.css`, `ui/{tokens,base}.css`, `ui/icons.svg`, `ui/dom.js`, `tests/web/ui/{sheets-settings,sheets-states,v2-sheets*}.spec.mjs`, `tests/e2e/shots/sheets.mjs*` |
| W3-OCR | `engine/web/ml/{ocr,ppocr*,ppocr-worker*}.js`, `engine/web/stages/ocr.js`, `tests/web/ml/{ocr,ppocr*}.spec.mjs` |
| W3-SPEECH | `engine/web/ml/{speech-worker,whisper,audio,moonshine*,vad*}.js`, `engine/web/stages/speech.js`, `site/app/shared/models-web.json`, `tests/web/ml/speech.spec.mjs`, `tests/e2e/{web-e2e,rows}.mjs`, `tools/make_fixtures.py`, `tests/js/e2e/rows.test.mjs` |
| W3-MAC | `mac/sift/stages/embed.py*`, `mac/sift/search/service.py`, `mac/sift/media/models.py`, `mac/sift/rpc/models.py`, `mac/sift/capabilities.py`, `site/app/shared/models-mac.json`, `mac/sift/db/{writer,repo}.py`, `mac/sift/pipeline/apply.py`, `site/app/engine/web/writer.js`, `mac/sift/shell/window.py`, `tests/py/**/test_embed_stage.py*`, `tests/py/**/test_fts_coalesce.py*`, `tests/web/ui/v2-mac-caps.spec.mjs*`, `tests/web/engine/writer.spec.mjs`, `site/app/engine/mac/http-engine.js` and `mac/sift/server/media.py` (512 px thumbnails) |
| W3-QUERY | core `query`/`query_parser`, `dates`, `plan`, `smarttitle` (both ports), `site/app/engine/contract.js`, `site/app/engine/web/storage.js`, `mac/sift/settings.py`, `ui/views/results.js` (sort menu only), `tools/gen_vectors.py`, `tests/vectors/{query,dates,plan,smarttitle,naming}.json`, `tests/py/core/test_vectors.py`, `tests/js/core/vectors.test.mjs`, `tests/web/ui/v2-query*.spec.mjs` |
| W3-SHOWCASE | `site/app/engine/demo-engine.js`, `ui/views/topbar.js` (demo chip and placeholder only), `site/{index.html,landing.css,privacy.html,404.html}`, `site/assets/**`*, `site/screenshot.png` (delete), `README.md`, `docs/SPEC.md`, `docs/screenshots/*`, `docs/release-checklist.md`, `tests/audit/landing.test.mjs`, `tests/js/preview/demo-engine.test.mjs`, `tests/web/preview/shoot-demo.mjs`, `tests/web/ui/v2-demo*.spec.mjs`, `tests/e2e/shots/{final,landing,legacy-final}.mjs` |

**Ownership amendments for wave 3 (approved by the main session, 2026-12-22).** These count as owned files under rule 11.0.2,
for the build, review and continue rounds alike:

| Package | Extra files | Limited to |
|---|---|---|
| W3-OCR | `engine/web/ml/client.js` | the `ppocr` heavy lane and `photoText(image, {signal})`; speech and labels behaviour unchanged |
| W3-SPEECH | `engine/web/ml/client.js` | `SPEECH_MODELS`, the choice of speech model and `transcribe()` |
| W3-SPEECH | `engine/web/leader.js` | `MODEL_SUBSTITUTES` |
| W3-SPEECH | `tests/web/ml/units.test.mjs`, `tests/web/engine/core-fixes.spec.mjs`, `tests/audit/network-audit.mjs`, `tests/e2e/perf.mjs` | the speech model ids they pin or download |
| W3-QUERY | core `search_flow` (both ports) | ordering in `_execute`: a sort other than `relevance` is not rescored |
| W3-QUERY | `engine/web/search.js`, `mac/sift/search/service.py` | the check of the `sort` value |
| W3-QUERY | `ui/views/preview/_search.js`, `ui/views/topbar.js` | the places that read, keep or reset `sort` / `ui.sort` |
| W3-QUERY | `tests/py/api/test_api_userdata.py`, `tests/web/ui/v2-results.spec.mjs` | the invalid `ui.sort` example (`sideways`, still E_BAD_REQUEST); the sort menu's exact list (four entries, still exact) |
| W3-OCR | `engine/web/scheduler.js`, `engine/web/leader.js` (start-up / `modelReady` call only), their specs in `tests/web/engine/` | reading photos again with `ppocr-v5`, by the rules below; no other stage, lane or model |
| W3-QUERY | `ui/views/preview/_query.js`, `tests/web/ui/main-units.spec.mjs` | YES: `absorb()` step 1, a natural pill the engine no longer reports becomes plain text again, plus its unit test |
| W3-QUERY | `ui/views/topbar.js` | YES: the tooltip text of natural pills |
| TITLES (separate agent, 2026-12-22) | new `engine/web/retitle.js`, new `mac/sift/pipeline/retitle.py`, their new specs, one start-up call each in `engine/web/leader.js` and the Mac engine's start-up | stored titles are worked out again once after an update, so no old title keeps a password |
| SEARCH-SPEED (separate agent, 2026-12-22, asked for by the user) | core `plan`, `search_flow` (both ports), `engine/web/search.js`, `mac/sift/search/service.py`, `mac/sift/db/connection.py`, `ui/views/preview/_search.js`, the plan and search vectors with `tools/gen_vectors.py`, new `tools/bench_search.py`, own specs; one call in `engine/web/leader.js` | faster search with the SAME results: same files, order, totals, reasons and highlights |
| WINDOWS (separate agent, 2026-12-22, asked for by the user) | new `.github/workflows/windows.yml`, new `tests/windows/**`, `site/app/manifest.webmanifest`, `ui/keys.js`, core `naming` (both ports) and its vectors, `engine/web/organize/**`; elsewhere in `ui/**` only wording and shortcut labels, when the file is clean | the browser app works and is tested on Windows in Chrome and Edge, and installs as an app |
| WINDOWS, finished; texts for W3-SHOWCASE (or the next package that edits these files) | `README.md`, `site/index.html` | put the two texts under "Windows texts" below into the README and the landing page; the facts stay as written, the wording may be fitted to the page |
| W3-ACTIONS | `tests/web/ui/v2-shell.spec.mjs` | the item lists and separator count of "context menu per capability", to the menu of section 3 (the patch in V2-W3-ACTIONS.md); still exact lists |
| W3-QUERY | `tests/py/api/test_api_search.py` | the invalid `sort` example only (`sideways`, still E_BAD_REQUEST) |
| W3-QUERY | `tests/e2e/web-e2e.mjs` (W3-SPEECH's file) | the WhatsApp photo row and its comment: smart title `Photo · 3 Mar 2024 · `; edit it when `git status` shows the file clean, commit at once |
| W3-QUERY | `tests/web/lib.mjs` (FakeEngine) | `ui.sort` accepts `largest` and `name`, still refuses anything else, and orders by them like the real engines (same tie-breaks) |

**No forced renaming (decided by the user, 2026-12-22; it overrides every earlier line in this plan and in SPEC.md about smart titles and
suggested names).** The user did not like it and finds the suggested names poor. Every package keeps to this:

- A file is always shown under its own name: results, grid, preview, quick look, palette, Home, folder pages. The smart title stays in the index
  for searching, and nothing in the UI shows it in place of the name.
- Nothing offers a rename unasked: no "Rename to X?" in the preview, no shelf or card on Home, no rename step in a folder or tidy-up plan.
- The rename field starts with the present name; "Suggest a name" fills in Sift's idea. The sheet for several files opens with nothing ticked.
- Sorting and organizing folders moves files and never changes their names (a number after a name that is taken is the only exception).

**Windows texts** (measured on Windows in Chrome and Edge, `docs/progress/V2-WINDOWS.md`):

- README: "Sift runs on Windows in Chrome or Edge, with nothing to install: open https://faarisaahmed.github.io/file-organize/app/ and choose a
  folder. To give it its own window and a place in the Start menu, open Settings > About and press **Install Sift**." Then as a list: browsers
  don't open all of Documents, Desktop or Downloads, pick a folder inside them (Pictures, Music, Videos and OneDrive open as they are); OneDrive
  folders start with file names only, because reading inside them downloads files that are only online, so Sift asks first; when Sift moves or
  renames a file on Windows, the browser sets its modified date to today and marks it as downloaded from the internet, and undo does not bring
  the old date back; trashed files go to a `_Sift Trash` folder inside your folder, not to the Recycle Bin.
- Landing page: "**On Windows too.** Open Sift in Chrome or Edge and choose a folder. Install it from Settings to get its own window and a place
  in the Start menu. Your files stay on your PC."

- **`client.js` has two editors in one working tree, so take turns: W3-OCR first, W3-SPEECH second.** W3-SPEECH edits it only when
  `git log -- site/app/engine/web/ml/client.js` shows W3-OCR's commit and `git status` shows the file clean. If W3-OCR's build
  round ends without that commit, W3-SPEECH goes ahead. Edit, test and commit it in one short step; never leave it uncommitted.
- W3-SPEECH lands the switch-over (stage roles, bundle flags, substitutes, ids in tests and e2e) as ONE commit, so main never offers a
  model it cannot use. Anyone who already has a Whisper helper keeps working speech with no new download.
- `network-audit.mjs`: swap the ids only. Do not loosen a check.
- W3-SPEECH, commit ce558f6 reviewed by the main session: the change to `declaredModels()`'s use of `MODEL_SUBSTITUTES` in `leader.js` and the
  regenerated `LICENSES/THIRD_PARTY.md` are approved. "No new download" holds for an installed whisper-tiny.en. Accepted exception: a
  whisper-base installed from the first release has the q8 encoder, so it needs a download before NEW recordings are read; old transcripts
  stay. Still to do unless a spec already shows it: an upgrade spec with (1) only whisper-tiny.en installed: still listed, ready and used, nothing
  fetched; (2) only the old whisper-base files installed: speech waits with a clear download offer, no error, transcripts kept.
- W3-QUERY: `largest` and `name` land in both engines and the UI in ONE commit, with the menu entries shown in that same commit, so there is
  never a dead or failing entry. An unknown sort value is still rejected with E_BAD_REQUEST. Both ports stay identical (vectors), and
  each engine has a test that Largest first really orders by size, over more than one page of results.
- `mac/sift/search/service.py` belongs to W3-MAC: W3-QUERY changes only the sort check, when `git status` shows the file clean, and
  commits it at once. W3-MAC keeps that change.
- `demo-engine.js` belongs to W3-SHOWCASE (runs later): it must accept the two new sort values as well.
- W3-QUERY, `absorb()`: only for a result that belongs to exactly this query and carries a `chips` list (a failed, cancelled or superseded search changes
  nothing). The words go back where they stood (`in 2023 report.docx`), the caret stays put, and pills the user picked from a menu or typed as
  `key:value` are never turned into text. Add the key-by-key case to `v2-query.spec.mjs`.
- W3-QUERY, titles: also cover 'WPA key: ...', 'Security code 991', 'Contraseña: ...' and a card number without a label (13 to 19 digits that pass the
  Luhn check), both ports, with vectors. Phone numbers, order numbers and ISBNs must not be caught.
- Stored titles: done (af18b41, 6c6dbdd; docs/progress/V2-TITLES.md). This closes the 'titles already stored' gap in W3-QUERY's reviews. Whoever changes
  the title rules after a release raises `TITLE_RULES` in both `retitle` files.
- W3-OCR, reading photos again (approved 2026-12-22). When `ppocr-v5` becomes ready, finished `ocr` tasks of IMAGES whose producer is Tesseract are
  queued again at `polish` priority, each at most once per install; the mark survives a reload. Photos Tesseract read only because
  the heavy slot was taken go again when it is free. Each rule needs a spec:
  1. The old text stays searchable until the new result is stored. A failure, a cancel, no turn in time, or the helper being removed first
     leaves the old text and the task's `done` state as they were; a second Tesseract reading never replaces the first.
  2. It cannot loop: a photo that gets no turn waits for the slot, it is not queued again and again.
  3. It keeps to pause, the hold while typing and the reading order: new files always go first. Queue in batches, so that 25,000 photos do
     not block the page.
  4. Tags, stars, names and moves made by the user are untouched. Scanned PDFs and video frames are not queued. Nothing happens without the helper.
- Photo titles carry the day without the clock time (W3-QUERY's brief); suggested file names keep the time. `docs/SPEC.md` still shows
  "3 Mar 2024, 14:02" and "10:11" in three places (section 1 table, 11.5 rule 7, 14.3 row): W3-SHOWCASE, its owner, brings them up to date.

`*` = new file. Paths under `ui/` and `engine/` are under `site/app/`.

### 11.2 Wave 1: foundation (4 packages, run in parallel)

#### W1-SHELL: design system and app shell
- **Build:** replace `tokens.css` with section 3.2 (keep deprecated aliases); `base.css` reset, focus ring, window
  backdrop, reduced motion; `css/components.css` with every component of 3.5.1 and the kind tile (3.5.2);
  `css/shell.css` with the layout of 3.4 (sidebar column, toolbar row, filter bar row, body grid, inspector that is
  hidden unless `body[data-pane=open]`, capsule anchor, breakpoints 1,000/760 px, drawer); `index.html` with the new
  structure and slots (7.8), links to all v2 CSS files (create the empty owned ones with an owner header);
  `ui/app.js` registers the new views, toggles `body[data-pane]` from `previewId`, `result` and width, sets
  `body[data-sidebar]`, and implements the new Esc order; `store.js` new keys; `views/sidebar.js` + `css/sidebar.css`
  exactly as 3.5.10 (data from `ui/homedata.js`, which owns the `home` store key: `engine.home()` on boot, on
  `libraryTick` debounced 2 s, on `roots` and `settings`); stub views `suggest`, `quicklook`, `dropzone`
  (`export function mount() {}`); a **basic** `contextmenu` view that renders the `.menu` for
  `popover {kind:'context', args:{ids, anchor}}` with Open, Quick Look, Tag…, Rename…, Move…, Trash, Reveal
  (`data-cap` per item, actions through `ui/actions.js`), which W3-ACTIONS later extends; `ui/kinds.js`; `format.js` additions (7.8); icons (3.3, 52
  glyphs, real cog) with `dom.js` `ICON_NAMES`; app mark `icon.svg`, `favicon.svg`, PNGs via
  `tools/make_icons.py`; `views/selection.js`: the bar shows only for 2+ selected (B11).
- **Relies on:** W1-CORE's `home.kinds/langs/saved.count` (render without counts when absent);
  `controller(ctx).setQuery/goHome` from `views/preview/_search.js` (read-only use).
- **Acceptance:** sidebar renders in light/dark with translucency and a solid fallback; every section works and
  marks the current query; tags/saved rename/delete work; sidebar collapses (button, ⌘⌥S) and becomes a drawer
  under 1,000 px; inspector column hidden when nothing is focused and for 0 results; one click selects a row
  without showing the bar; existing specs green (update `sheets-actions.spec.mjs` for the 2+ rule); no CSP
  violations; Mac capability flags hide "Add folder" variants correctly.
- **Tests:** `tests/web/ui/v2-shell.spec.mjs` (FakeEngine: sections and counts, current-item marking, rename/delete
  tag and saved calls, collapse persistence via `ui.sidebar`, drawer at 900 px, pane hidden/shown, Esc order,
  capsule only for 2+); `tests/js/ui/kinds.test.mjs` (tints, badges, language abbreviations).
- **Screenshots:** `shots/shell.mjs` (fixtures): Home with sidebar light/dark, sidebar collapsed, results with pane
  closed and open, 900 px drawer open, 390 px phone, icon sheet (all 52 glyphs on a test page under
  `tests/e2e/shots/assets/`).

#### W1-CORE: contract and shared core (both ports)
- **Build:** everything in 7.1-7.3: contract flags, reason kinds, shapes, settings keys (web `storage.js`, Mac
  `settings.py`, export exclusions), constants; `search_flow` `extra` fusion with `core/fuse` and
  `plan.filter_ids`; zero-result per-word correction and `closest` tier with `missing`; prefix-match reasons
  (snippet); `run_home` additions; Mac `pipeline/roots.py` emits the settings event after writing `ui.firstRunAt`
  (B1, Mac side). Register `embed.json` as externally generated so the vector checks accept it (generated by
  W1-ENGINE's `tools/gen_vectors_embed.py`).
- **Relies on:** nothing new. W1-ENGINE calls `runSearch(..., extra)` from `search.js`.
- **Acceptance:** Python and JS ports produce byte-identical vectors; `harbor ferry timetabel` over the corpus finds
  the timetable (corrected or closest) with `missing` set correctly; `harb` hits all have reasons; fused results
  are deterministic and keyword queries keep their top hit; `home()` returns the new fields in both engines (web
  via `search.js` unchanged signature, Mac via `search/service.py` unchanged signature); existing vectors unchanged
  except where the new fields appear.
- **Tests:** new vector cases (search fallback, prefix reasons, fusion with filters, home additions, fuse),
  contract tests for the new flags and keys (both `capabilities` lists equal), Mac settings round trip.
- **Screenshots:** none (W2-RESULTS shows the fallback UI).

#### W1-INFRA: models, build, CI and screenshot infrastructure
- **Build:** `models-web.json` entries of 5.1 with pinned revisions, sizes and SHA-256 (download locally into
  `node_modules/.cache/sift-models` to compute them; never commit models): `potion-base-8M` (`auto`, feature
  meaning, derived int8 table), `tinyclip-39m` (feature photos, `bundle:true`, split vision/text via `onnx-extract`;
  confirm the IO names), `moonshine-base` + `silero-vad` (feature speech, `bundle:true`), `ppocr-v5` (feature ocr,
  derived `rec.chars.json`), `whisper-base` gains the fp16 encoder; keep `whisper-tiny.en` (`bundle:true`) and
  `mobileclip-s0` unchanged (W2-PHOTOS removes it). `tools/derive_model.py` (ops `static-int8` per 7.4,
  `onnx-extract`, `onnx-meta`; deterministic) with `requirements-build.txt` (hash-pinned onnx, numpy, protobuf);
  `build-site.mjs`: absolute `src`, `derive` (bootstraps `node_modules/.cache/sift-derive-venv` from
  `requirements-build.txt` with `--require-hashes` only when a derived file is not cached), `serve:false`, dist gate
  700 MB, per-file 95 MB; `vendor.d/ml.json`: the ORT JS API module matching the pinned ORT wasm (for PP-OCR);
  `vendor.mjs`: THIRD_PARTY gains a "Models" section from published entries with `licenceFile` texts;
  `LICENSES/models/*.txt`. `ci.yml`: `workflow_dispatch` inputs `sets` (default `all`) and `shots_only` (default
  true: skip lint/unit/build/web/web-e2e/mac-e2e/network-audit on dispatch), dispatch runs in their own concurrency
  group (`ci-${{ github.ref }}-${{ github.event_name == 'workflow_dispatch' && github.run_id || 'push' }}`),
  model cache key includes `tools/derive_model.py` and `requirements-build.txt`. `screenshots.mjs` becomes the
  runner of section 10 with `--sets`, per-set viewport and `scale` (2 for landing crops), and the shared helpers in
  `shots/_lib.mjs`; move today's sets into `shots/legacy-*.mjs` unchanged in output.
- **Acceptance:** `node tools/build-site.mjs --out dist --models` builds locally with every new file verified;
  `dist` ≈ 400 MB, no file ≥ 95 MB; `vendor --check` green; THIRD_PARTY lists each published model with licence;
  a dispatch with `-f sets=legacy` reproduces the v1 audit PNGs and is not cancelled by a push; network and CSP
  audits green.
- **Tests:** `tests/js/tools/build-site.test.mjs` (derive verification, absolute src, serve:false, gates),
  `vendor.test.mjs` (models section), a Python unit test for `derive_model.py` `static-int8` on a synthetic
  safetensors file (golden bytes).
- **Screenshots:** run `legacy` once to prove the runner; record the run id in the progress note.

#### W1-ENGINE: embed core and browser engine hooks
- **Build:** `core/embed.{js,py}` per 7.4 with self-contained vectors; providers registry and stubs (7.5);
  `search.js` calls providers on submit (timeout, settings `search.meaning`) and passes `extra` to `runSearch`;
  leader: init/warm/close providers, merge provider capabilities into `engineInfo`, emit `settings` after writing
  `ui.firstRunAt` (B1, web side), forward `library` ids to providers; `writer.js`: write
  `StageResult.embeddings` (replace per file + model), enqueue `embed` when `content`/`ocr`/`transcript` change;
  `scheduler.js`: `embed` lane (1 slot, CPU-light, lowest priority), `coverage.embed`, `unavailable:<stage>`;
  `stages/index.js` registers `embed`; `stages/embed.js` stub that skips; `ml/catalog.js` parses `feature`,
  `auto`, `role`; `ml/models.js` + `handlers/models.js`: declared-models listing (7.6) and background fetch of
  `auto` models after the first root (same cache, hash checks, progress events).
- **Relies on:** W1-CORE's `runSearch(..., extra)` and settings keys; W1-INFRA's catalogue entries (until they land
  the declared-model filter simply finds none).
- **Acceptance:** with stub providers the engine behaves exactly as v1 (all existing engine specs green); a test
  provider returning candidates makes "Similar meaning" hits appear through `search()`; embeddings round-trip
  through the writer; Activity no longer reports MobileCLIP as a pending download (it is undeclared → unavailable);
  the potion table downloads once in the background after the first root (when published).
- **Tests:** `tests/web/engine/providers.spec.mjs` (fake provider: fusion through the real leader, timeout,
  setting off, capability merge), writer spec additions (embeddings write/replace, auto-enqueue), embed vectors in
  both ports (`tests/js/core/embed.test.mjs`, `tests/py/core/test_embed.py`).
- **Screenshots:** none.

### 11.3 Wave 2 (7 packages, run in parallel after wave 1)

#### W2-SEARCH: toolbar, search palette, filter bar, history
- **Build:** toolbar (3.5.3) in `topbar.js`/`topbar.css`: centred field, rotating placeholder from
  `home.examples`, quiet status with lock merged and no download wording, 2 px progress line, back/forward;
  suggestion palette (3.5.4) in `views/suggest.js`/`css/suggest.css` (store key `palette`; data from
  `facets`, `listTags`, `roots`, `filetypes.json` aliases, languages, names-tier `search`, `listSaved`,
  `search.recent`); filter bar left side (3.5.5) in `chips.js`/`chips.css` with menus (popover kind
  `filterbar`), hiding non-narrowing chips, "More filters…" folded into ⋯ (`.chip-more` kept); `_search.js`:
  typing state (< 3 chars never yields the no-results state; expose `typing` on the result for W2-RESULTS),
  auto-preview of the top hit at ≥ 1,000 px (sets `previewId` only), `pushState`/`popstate` history + reload
  restore from `sessionStorage`, recent searches (`search.recent`, `search.rememberRecent`), saved search opens
  mark `saved.seenAt`; `waiting.js`: models by `feature`, unavailable stages ignored (D1).
- **Relies on:** W1-SHELL slots/store keys/components; W1-CORE settings keys and `tier`/`missing`.
- **Acceptance:** ⌘K opens the palette; "pdf" offers Only PDFs and Enter makes a pill; "inv" offers a tag; ">"
  shows actions; Esc closes then clears; typing "ha" never shows "Nothing contains"; a settled query previews the
  top hit without a selection bar; browser Back returns to the previous query and stays in Sift; status never says
  "download needed"; works with Mac caps (actions hidden per flag).
- **Tests:** `tests/web/ui/v2-search.spec.mjs` (palette sections and keyboard, filter-bar menus and pills, hidden
  non-narrowing chips, typing state, auto-preview, history back/forward via `page.goBack()`, recents stored and
  cleared); keep `main-flow.spec.mjs` green (update it for the new behaviour).
- **Screenshots:** `shots/search.mjs`: palette empty (recent/saved/actions), palette with "pdf", palette with "inv",
  ">" actions, filter-bar Type menu open, active filter "Type: PDFs ×", typing "ha", indexing progress line, phone
  toolbar; light and dark.

#### W2-RESULTS: result list, grid, empty states
- **Build:** rows (3.5.6) and tiles (3.5.7) in `results.js`/`results.css`: kind tiles and badges via `kinds.js`,
  page-shaped document thumbs, fluid grid, Photos-style tiles, duration badges, reason gradient, code/text mini
  previews (`getText`, visible tiles only, cached), 512 px tile thumbnails by DPR, hover check + star + ⋯ (the ⋯
  opens `popover {kind:'context'}`; W3-ACTIONS renders it), skeletons, staggered rise, thumbnail fade-in; results
  tools in `#results-tools` (count, sort, `.seg` list/grid, ⋯ Save search/Copy query); empty states with the
  `.empty` pattern: typing state ("Keep typing…" with name matches), `closest` tier header + "Remove ‹word›" chips
  from `missing`, did-you-mean, still-reading row, true zero; `_common.js`: `titleOf` without quotes (sparkle
  marker), code reasons as source line + line number, unified `menu()` styling hooks; `format.js` labels
  (`meaning`, `looks`), plurals; `thumbfit.js` updates for 4:3 tiles.
- **Relies on:** W1-SHELL kit, `kinds.js`, slots; W1-CORE `tier:'closest'`, `missing`, new reason kinds; engine
  thumbnail size 512 (W2-SPEED; engines clamp, so request it regardless).
- **Acceptance:** at 1,440 px the grid fills the width (no dead space); code rows show `PY`/`GO` tiles and the
  language on line 2; DOCX/KEY/PAGES rows are distinguishable; no curly quotes anywhere; grid video tiles show a
  duration badge, not a play disc; "harbor ferry timetabel" shows closest matches with a "Remove timetabel" chip;
  0 results hide the pane and the tools; thumbnails are sharp at DPR 2.
- **Tests:** `tests/web/ui/v2-results.spec.mjs` (fluid column maths at 3 widths, kind badges, no quotes, closest
  tier UI and remove-word action, typing state, tools slot, hover check selects, ⋯ sets the context popover);
  update `thumbs.spec.mjs`, `main-units.spec.mjs`, `review-ui.spec.mjs` as needed; `tests/js/ui/thumbfit.test.mjs`.
- **Screenshots:** `shots/results.mjs`: list for `wifi password`, `lang:python` (language tiles), documents query
  (DOCX/KEY/PAGES badges), grid `type:photo,video` at 1,440 and 1,024 px, code grid with mini previews, closest
  matches for `harbor ferry timetabel`, typing `ha`, true zero; light and dark.

#### W2-PREVIEW: inspector, media, Quick Look
- **Build:** 3.5.8 in `preview.js`/`preview.css` and the kind modules: header with Open/Download + star + ⋯, Why
  card first (2-line clamp, centred window, new reason kinds), media without card wrappers, OCR box draw-in, PDF
  hit boxes + floating pager, code well with `--syn-*` and header, custom audio player with match ticks, timeline
  for transcripts and video moments, facts grid, tag chips with add-style suggestions, one-click rename
  suggestion for junk names (`actions.rename`), multi-selection summary, crossfade, no bottom action bar;
  `_media.js`: `canPlay()` becomes a hint (always try `<video>`, fall back only on `error`), so `.mov` plays in
  Chrome; Quick Look (3.5.9) in `views/quicklook.js`/`css/quicklook.css` (store key `quicklook`; native Quick Look
  when `caps.quickLook`).
- **Relies on:** W1-SHELL kit/kinds/store key; W1-CORE reason kinds; `_common.js` helpers (read-only).
- **Acceptance:** for code, PDFs and scans "Why it matched" is visible without scrolling at 900 px height; the
  fixture `.mov` plays in Chrome; audio shows the custom player with ticks at the hit; Space opens Quick Look,
  ←/→ move, Esc returns focus; the large preview is a real dialog; Mac caps keep native Quick Look and Reveal.
- **Tests:** `tests/web/ui/v2-preview.spec.mjs` (section order, why-card first, `.mov` mounts a `<video>` and
  plays or falls back only on `error`, custom player ticks, timeline click seeks, Quick Look open/nav/close and
  focus restore, multi-selection summary, rename suggestion call); keep `main-preview.spec.mjs` green.
- **Screenshots:** `shots/preview.mjs`: text in photo, said in recording (player + timeline), on screen in video
  (moments strip), scanned page, PDF with hit boxes, code, DOCX, multi-selection, Quick Look on a photo and on a
  PDF; light and dark.

#### W2-FIRSTRUN: splash, Welcome, Home v2, window drop
- **Build:** splash (3.5.12) in `index.html` (markup only) + `boot.js` + `welcome.css`; Welcome three steps
  (3.5.12) with the sample-files link (browser), feature switches built from `listModels` (`feature`, `bundle`,
  `role`), live "what Sift is doing" step from `queue` events; Home v2 (3.5.11) reading `store.home` (via
  `homedata.js`, which you now own): first-run card with count-ups morphing into All set + examples (fallback when
  `ui.firstRunAt` is null but examples exist; keep until 5 searches), story shelves, type chips, saved cards with
  counts/new, tags with ⋯ rename/delete, cleanup cards, folders + Add folder; `views/dropzone.js`: window-wide
  folder drop overlay (reuse `welcome.js` `sourcesFromDrop`; Mac `droppedPaths`).
- **Relies on:** W1-CORE Home fields; W1-ENGINE `ModelState.feature/role`; W1-SHELL kit and sidebar.
- **Acceptance:** first browser session shows the first-run card, then examples (B1 regression check); Welcome
  sample link opens `?demo`; switches show real sizes and start the right downloads; Home shelves never reflow
  while indexing; "Rename these N" opens the rename preview with suggestions; dropping a folder on Home adds it;
  dark mode has no white squares.
- **Tests:** `tests/web/ui/v2-firstrun.spec.mjs` (Welcome steps, switches → `downloadModels` ids, sample link,
  first-run card with a FakeEngine queue, morph to All set, examples with null `firstRunAt`, shelves, tag/saved
  rename/delete from Home, dropzone); keep `sheets-welcome.spec.mjs` green.
- **Screenshots:** `shots/firstrun.mjs`: splash, Welcome steps 1-3, Home during first index (3 s, 15 s), Home All
  set with examples, Home after indexing (shelves), phone Welcome and Home; light and dark.

#### W2-MEANING: meaning search in the browser
- **Build:** `stages/embed.js` (declares `potion-base-8M` primary; chunks via `core/embed`; embeds in
  `ml/semantic-worker.js`; returns `StageResult.embeddings` as float16); `providers/semantic.js` (worker holds the
  int8 matrix loaded from `embeddings` at init in pages, appends on `onLibrary`, cosine top-K with
  `semantic.minCos`, `capabilities: {semanticSearch: true}` once working, `warm()` loads the table); tune
  `semantic.minCos` in `constants.json` on fixtures; a test that `tools/derive_model.py static-int8` and
  `core/embed.py` quantisation give identical bytes.
- **Relies on:** W1-ENGINE providers, writer, lane, catalogue; W1-CORE fusion; W1-INFRA potion entry.
- **Acceptance:** over the fixture library, paraphrase queries find their file in the top 3 (add 5 cases, e.g.
  "rental contract" → `Lease agreement - Draft 2.pdf`) with the "Similar meaning" reason; keyword queries keep
  their v1 top hit; typing-mode searches never call the provider; a 25k-chunk query ≤ 40 ms in the worker;
  turning `search.meaning` off removes meaning hits.
- **Tests:** `tests/web/ml/semantic.spec.mjs` (real engine over fixtures in the CI `web` job: paraphrases, keyword
  stability, setting off, stage coverage), Node unit tests for the int8 matrix search and the derive parity.
- **Screenshots:** `shots/meaning.mjs` (fixtures): results for 2 paraphrase queries with the inspector open on a
  "Similar meaning" hit; light and dark.

#### W2-PHOTOS: photo search and labels (TinyCLIP)
- **Build:** labels stage on TinyCLIP vision (`stages/labels.js`, declares `tinyclip-39m` primary; ml worker in
  `labels-worker.js`/`clip.js`/`client.js`): preprocessing per `preprocessor_config.json`, zero-shot labels over
  the `labels.json` prompts with a text-embedding table computed once at runtime and cached in IndexedDB (keyed by
  model revision), calibrated so confidences ≥ 0.6 mean what the categories rules expect; image vector written as
  `embeddings` (`col:'image'`); `ml/clip-text-worker.js` with the text tower (light model);
  `providers/visual.js` (`imageSearch: true`, in-memory image vectors, query text embedding, cosine floor tuned on
  fixtures); remove `mobileclip-s0` from `models-web.json` and its code paths; retire or retarget
  `tools/gen_clip_labels.mjs` (no browser at build time).
- **Relies on:** W1-ENGINE providers/catalogue/declared models; W1-INFRA `tinyclip-39m` entry.
- **Acceptance:** with the helper installed in CI, fixture photos get sensible labels (dog, receipt, screenshot,
  document) and "dog on a beach"-style queries return the right fixture photo with "Looks like"; the Helpers list
  shows "Photo search" with its real size; no "download needed" for an unavailable model ever; memory: vision and
  speech never loaded together.
- **Tests:** `tests/web/ml/photos.spec.mjs` (real engine over fixtures: labels, visual search, cache of the label
  table, provider off when not installed); update `tests/web/ml/labels.spec.mjs`.
- **Screenshots:** `shots/photos.mjs`: grid for a descriptive query, inspector with "Looks like" and labels in the
  facts, Helpers state during the download.

#### W2-SPEED: browser throughput and the perf job
- **Build:** adaptive pools from `hardwareConcurrency` and `deviceMemory` (section 6) with crash-driven shrinking;
  a dedicated interactive render worker for thumbnails, page renders and `imageSize`; SHA-256 > 8 MB and the
  quick-hash backfill in a worker using hash-wasm (vendored, MIT; THIRD_PARTY regenerated); in-memory queue
  counters reconciled every 30 s, no `queue` events while hidden; `numThreads` rule and heavy-lane pause for 2 s
  after typing searches (5.4); 512 px thumbnail variant; CI `perf` job (dispatch input `perf: none|25k|100k`) with
  `tests/e2e/perf.mjs` and a synthetic library generator, output `perf.json` + `perf.md` artifact and a committed
  baseline in `docs/progress/V2-W2-SPEED.md`.
- **Relies on:** W1-ENGINE's leader/scheduler changes (rebase on them).
- **Acceptance:** all engine specs green; perf job runs on 25k and reports every metric; as-you-type p95 while
  indexing ≤ 200 ms at 25k; thumbnails appear during a bulk PDF extraction (spec with a slow-stage fixture);
  indexing throughput improvement reported against a v1 baseline run.
- **Tests:** `tests/web/engine/pools.spec.mjs` (pool sizing table, render worker priority, hashing worker,
  counters vs full query), existing lifecycle/crash specs.
- **Screenshots:** none (perf artifact instead).

### 11.4 Wave 3 (7 packages, run in parallel after wave 2)

#### W3-ACTIONS: selection, context menu, popovers, organize, toasts
- **Build:** floating capsule (3.5.13) for 2+ (`selection.js`/`.css`, icon-only < 600 px); context menu view
  (`contextmenu.js`/`.css`) for `popover {kind:'context'}`, opened by right-click/long-press/Shift+F10/Menu key on
  rows, tiles and the inspector (event delegation on `#results-list` and `.view-preview` using `data-id`);
  tagging popover, Trash confirm, Save search, Rename popovers restyled with the kit; organize sheet restyle,
  rename before/after animation, dedupe primary button with bytes; `actions.js`: toast Undo applies directly
  (History keeps the preview); toasts restyle (bottom-centre, above the capsule).
- **Acceptance:** right-click on a row opens the menu with capability-correct items; long-press works on touch
  emulation; capsule appears for 2+ only and never covers the last row (list gets bottom padding); Undo from a
  toast reverses without a second sheet; dedupe button shows the bytes freed.
- **Tests:** `tests/web/ui/v2-actions.spec.mjs`; update `sheets-actions.spec.mjs`.
- **Screenshots:** `shots/actions.mjs`: capsule with 3 selected, context menu on a row and a tile, tag popover,
  rename preview with animation end state, dedupe sheet, toast with Undo, phone capsule.

#### W3-SHEETS: Settings, Activity, Helpers, banners, shortcuts, design-system polish
- **Build:** Settings as a macOS preferences sheet (left nav on `--bg-pane`, panels): Sources, **Search** (meaning
  toggle, recent searches on/off and Clear), **Tags** (list with counts, rename, merge by renaming onto an existing
  name, delete), Helpers (cards per feature with size, licence, state; built-in meaning table), Reading, Privacy,
  History, About; Activity with per-stage bars, the `embed` stage, `unavailable` stages hidden, never a 0-byte
  download (D1), in-context helper offers; Helpers card/sheet restyle; banners and shortcuts restyle; fold in the
  token/component fixes requested in wave-2 progress notes; remove deprecated token aliases once nothing uses them
  (grep); sidebar polish requests.
- **Acceptance:** all sheets use the kit; Tags panel actions call the engine and update the sidebar live; Activity
  shows no MobileCLIP and no 0-byte buttons; contrast checks pass in both themes.
- **Tests:** `tests/web/ui/v2-sheets.spec.mjs`; update `sheets-settings.spec.mjs`, `sheets-states.spec.mjs`.
- **Screenshots:** `shots/sheets.mjs`: each Settings panel, Activity while indexing and idle, Helpers sheet,
  Shortcuts, a banner; light and dark.

#### W3-OCR: better text in photos (PP-OCRv5 helper)
- **Build:** port the web-ocr spike's PP-OCR (det DB post-process, cls, CTC rec) into `ml/ppocr.js` +
  `ml/ppocr-worker.js` on the vendored ORT JS API; `stages/ocr.js` declares `ppocr-v5` as `optional` and routes
  photos/screenshots to it when installed (video frames and scanned PDFs keep Tesseract), producing the same
  segments/boxes shape; one heavy model at a time.
- **Acceptance:** with the helper installed, rotated, skewed and small-UI fixture images (add generated cases in a
  spec, not in the fixture manifest) are found by their text; boxes align in the inspector; without it, behaviour
  is v1.
- **Tests:** `tests/web/ml/ppocr.spec.mjs` (unit post-processing + real model in CI), `ocr.spec.mjs` stays green.
- **Screenshots:** none required (the inspector already shows OCR boxes; W3-SHOWCASE re-shoots).

#### W3-SPEECH: Moonshine + Silero VAD as the default English speech
- **Build:** `ml/vad.js` (Silero v5, 16 kHz, segment merge/pad rules), `ml/moonshine.js` (encoder fp16, decoder
  q8, per-segment decoding), speech worker routing (Moonshine primary, whisper-tiny.en legacy if installed and
  Moonshine not, whisper-base for other languages with the fp16 encoder); `stages/speech.js` declares models with
  roles; `models-web.json`: whisper-tiny.en `bundle:false`, remove the whisper-base q8 encoder; update `web-e2e`
  speech rows and per-engine expectations (`tools/make_fixtures.py`, `tests/e2e/rows.mjs`).
- **Acceptance:** every speech row of `web-e2e` passes with Moonshine (timestamps within the row tolerance); WER on
  the fixture lecture not worse than whisper-tiny.en; silence-only files produce no hallucinated text.
- **Tests:** `tests/web/ml/speech.spec.mjs` (VAD segmentation units, Moonshine run, fallback routing), `web-e2e`.
- **Screenshots:** none.

#### W3-MAC: Mac parity and shared writer
- **Build:** `stages/embed.py` (same chunker and embedder via `core/embed.py`), potion entry in
  `models-mac.json` (fp32 safetensors + vocab from the pinned upstream, part of the Welcome bundle with consent),
  quantise in memory (7.4), semantic candidates in `search/service.py` (numpy int8 matrix, RRF via `search_flow`
  `extra`), `capabilities.py` `semanticSearch` true when ready; FTS write coalescing in both writers (web
  `writer.js`, Mac `repo.py`/`writer.py`/`pipeline/apply.py`) with identical final rows; pywebview vibrancy and
  minimum window size for the sidebar (`shell/window.py`); a UI spec with Mac capability flags; 512 px thumbnails
  (`site/app/engine/mac/http-engine.js` turns a 512 request into 256 and `mac/sift/server/media.py` allows only
  96/256/1024, so grid tiles are soft at DPR 2: a 182 px tile needs about 364 px; the browser engine has 512).
- **Acceptance:** mac-e2e passes plus a paraphrase row; JS and Python embeddings of the same strings agree (cosine
  ≥ 0.9999); FTS row contents identical before/after coalescing (vectors/corpus); the Mac window shows the
  sidebar with vibrancy on macOS 13+.
- **Tests:** `test_embed_stage.py`, `test_fts_coalesce.py`, `tests/web/ui/v2-mac-caps.spec.mjs` (Mac caps: native
  Quick Look path, Reveal, no browser-only helpers, sidebar footer wording), writer spec update.
- **Screenshots:** none in CI (Mac UI is the same files); attach a note of manual checks only if the user runs them.

#### W3-QUERY: natural phrases, sort, smart-title secret rule (both ports)
- **Build:** dates: "in/from/since <month>", seasons, "N days|weeks|months ago", "since monday", "before/after
  2020", "in 2023", "older than 6 months", "this morning"; type words ("pdfs", "spreadsheets", "slides", "python
  files", "screenshots", "recordings"); size words ("big/huge videos" by per-kind percentile); each becomes a
  removable natural chip; a corpus of phrases that must not become chips. Sort `largest` and `name` (`plan`,
  `ui.sort` values, contract typedef, results sort menu). Smart-title rule: never title by a secret (9).
- **Acceptance:** "pdfs from march", "big videos last summer", "screenshots older than 6 months" produce the
  right chips in both ports; "march madness" stays text; Largest first sorts by size in both engines.
- **Tests:** vectors (query, dates, plan, smarttitle) in both ports; `tests/web/ui/v2-query.spec.mjs`.
- **Screenshots:** none (chips appear in W2-SEARCH shots when re-run).

#### W3-SHOWCASE: demo library, landing page, README, SPEC (runs last in wave 3)
- **Build:** DemoEngine: B2 (`req.items`), new Home fields (kinds, langs, added, saved counts) so the sidebar is full,
  no failed file (B3), demo video with poster + timeline instead of "can't play" (B4), a few meaning and "Looks
  like" reasons, "Sample library · Use my own files" chip in the toolbar instead of the banner (`topbar.js`), demo
  placeholder examples; landing page (`site/index.html`, `landing.css`, no JS, strict CSP): hero with the headline,
  primary "Try it with sample files", secondary "Use it on my folders", text link "Get the Mac app"; a large
  product shot in a CSS Mac window frame (traffic lights, 12 px radius, `--shadow-3`) from a 2x CI screenshot of
  the demo library, light/dark via `<picture>`; a CSS-only typing animation in a hero search bar (reduced motion:
  static); feature sections with tight 2x crops: text in photos, said in recordings, on screen in videos, code by
  language, **Never name a file again** (`IMG_4821.jpg → Guest Wi-Fi card on the fridge`), search by meaning,
  photo search; a privacy strip (3 icons); Browser-or-Mac table refreshed; Mac install in a collapsed `<details>`
  with one command per line; images as WebP (Pillow, locally) ≤ 350 KB hero, ≤ 80 KB per crop; 390 px clean.
  `privacy.html` and README updated (v2 features, helpers table with licences and sizes, the auto meaning table,
  new screenshots from the `final` set, limitations). Fold section 12 into `docs/SPEC.md`.
- **Acceptance:** landing test updated and green (no script, strict CSP, sections, image dimensions and alt
  text); B2 Playwright check passes; README screenshots show v2; SPEC amended; network/CSP audits green.
- **Tests:** `tests/audit/landing.test.mjs`, `tests/js/preview/demo-engine.test.mjs` (B2, home fields),
  `tests/web/ui/v2-demo.spec.mjs` (demo rename plans N files, no failed status, video timeline).
- **Screenshots:** `shots/landing.mjs` (scale 2: hero product shot and crops from `?demo`, landing light/dark/390
  px), `shots/final.mjs` (README set, strict). Shoot after the other wave-3 UI packages land; re-shoot if one lands
  later.

---

## 12. SPEC amendments (folded into `docs/SPEC.md` by W3-SHOWCASE)
§1.3 non-goals (semantic search, photo labels in the browser, near-duplicates now partly in) · §2 decision 9
(semantic search in v2) · §3.1 information architecture (sidebar, toolbar, filter bar, capsule, inspector
visibility) · §3.2 placeholder, typing state, palette · §3.3 chip row → filter bar · §3.4 Home v2 · §3.5 rows,
tiles, empty states, closest tier · §3.6 inspector order, Quick Look · §3.7 capsule, context menu · §3.8 Welcome
steps, Settings panels · §3.10 keys (⌘K palette, ⌘⌥S, Space Quick Look, Shift+F10) · §3.11 tokens, icons, kind
tints (icon **and** tint) · §3.12 palette/dialog ARIA · §3.13 new flags · §3.14 store keys, views, homedata ·
§3.15 landing layout · §6.1-6.5 shapes, flags, settings keys · §6.7 `StageResult.embeddings`, stage `models` ·
§6.10.5 catalogue fields, `derive` · §7.1 `embed` stage · §8.2 `extra` fusion, zero-result fallback, prefix
reasons · §8.7 semantic search · §8.8 Home additions · §10.2 providers, pools, render worker · §10.7 models list ·
§11.5 smart-title secret rule · §13.6 gates · §14.7 screenshots runner.

## 13. Deferred to v2.1
WebGPU lane (bench first: fp16/q4f16 TinyCLIP vision, whisper/moonshine encoders, PP-OCR det on `device:'webgpu'`
vs WASM in CI; then JSPI/asyncify ORT builds, ~44 MB, lazy); SigLIP base or TinyCLIP-8M low-memory fallback;
similar photos and near-duplicates (`similar:<id>`, "More like this", "Keep the best of each"); document
near-duplicates; CLIP on the Mac via onnxruntime; potion-multilingual; cleanup rules and move templates;
cross-root moves; index backup/restore; follower tabs; observer-driven incremental rescan and a 100k design point.

## 14. Risks
| Risk | Mitigation |
|---|---|
| Visual work verified only through CI screenshots | Every package ships a shots set; W1-INFRA makes dispatches uncancellable and fast (`shots_only`) |
| `backdrop-filter`/`color-mix` gaps in older WebKit (Mac on macOS 13) | `@supports` with solid fallbacks; Mac caps spec |
| TinyCLIP's Flickr-trained bias on receipts/screenshots | Calibrate labels on fixtures; the categories rules also use OCR; SigLIP evaluated in v2.1 |
| Moonshine timestamps and long silences | Silero VAD segments; web-e2e speech rows must pass before W3-SPEECH merges |
| Deterministic derived files (onnx versions) | Hash-pinned `requirements-build.txt`; pinned output hashes; build cache keyed on the tool |
| Shared files in later waves (spec files, models-web.json, ci.yml) | Ownership matrix 11.1: one owner per file per wave |
| Auto-download of the meaning table changes the privacy wording | Same-origin only, after a folder is added; README/privacy updated; network audit check |
| Wave-2 UI packages need wave-3 data (context menu, sheets) | Store-level contracts (popover kinds, store keys) fixed in wave 1 |

## Appendix A: contrast (WCAG 2.x, computed for the section 3.2 values)
| Pair | Ratio |
|---|---|
| light `--text` #1D1D1F on `--bg` | 16.83 |
| light `--text-2` #616167 on `--bg` / on `--bg-sidebar-solid` #EFEFF2 / on `--bg-sunk` | 6.15 / 5.36 / 5.65 |
| light `--text-3` #8A8A91 on `--bg` (tertiary only) | 3.43 |
| light `--accent` #0058BF on `--bg` / on sidebar | 6.67 / 5.81 |
| light `--on-accent` on `--accent-fill` #0B67DC | 5.27 |
| light `--mark-text` on `--mark` | 13.31 |
| light `--warn` / `--danger` / `--ok` on `--bg` | 5.02 / 5.62 / 4.52 |
| dark `--text` #F5F5F7 on `--bg` #1C1C1E / on `--bg-raised` | 15.63 / 13.14 |
| dark `--text-2` #A6A6AE on `--bg` / `--bg-pane` / sidebar / `--bg-raised` | 7.04 / 6.72 / 6.33 / 5.92 |
| light `--text-2` on `--bg-pane` #FBFBFC | 5.95 |
| dark `--accent` #5AA9FF on `--bg` / on sidebar #252527 | 6.93 / 6.23 |
| dark `--on-accent` on `--accent-fill` #0A6BE8 | 4.91 |
| dark `--mark-text` on `--mark` #F5C84C | 10.73 |
| dark `--warn` / `--danger` on `--bg` | 9.54 / 6.10 |
