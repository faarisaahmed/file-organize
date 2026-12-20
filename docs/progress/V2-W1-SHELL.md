# V2 W1-SHELL: design system and app shell

Package brief: docs/V2-PLAN.md §11.2 (W1-SHELL), §3 (visual refresh), §7.8 (store keys, views, slots), §11.0 rules.

## Done
- `ui/tokens.css`: the exact §3.2 token block (light + dark, spring easing via `linear()` with a cubic fallback);
  deprecated aliases `--fs-pill` → `--fs-micro`, `--shadow` → `--shadow-2` (`--fs-title` and `--r-s` keep their
  names with the v2 values).
- `ui/base.css`: global button reset, one focus ring (`box-shadow: var(--focus)`), window backdrop
  (`--bg-window-grad`), system font, zero-specificity `.field` look for unclassed text inputs, reduced-motion kill
  switch. Layout moved to `css/shell.css`.
- `css/components.css`: the §3.5.1 kit (btn sm/md/lg primary/secondary/ghost/danger + v1 aliases `btn-sm`,
  `btn-lg`, `danger-ghost`; icon-btn; chip; badge; seg; menu/popover material; field; switch; check; kbd; card;
  sheet; progress; skeleton; fade-in; empty; section-title; side-label), `.cont` continuous corners
  (`@supports corner-shape`), materials inside `@supports backdrop-filter` (with `-webkit-`) and `*-solid`
  fallbacks, and the §3.5.2 `.kind-tile`. Linked after the v1 view sheets so it supersedes their global
  `.btn/.sheet/.popover/.switch` looks; scoped view rules still win.
- `css/shell.css`: §3.4 layout (sidebar column, 52 px toolbar, 44 px filter bar with `#view-chips` |
  `#results-tools`, hidden while both are empty; body grid; inspector only for `body[data-pane=open]` ≥ 1,000 px;
  capsule anchor; drawer < 1,000 px with scrim; phone < 760 px).
- `index.html`: new structure and slots (`#view-sidebar`, `#sidebar-toggle`, `#sidebar-scrim`, `#results-tools`,
  `#view-suggest`, `#view-quicklook`, `#view-dropzone`, `#view-contextmenu`), every v2 stylesheet linked; splash
  untouched.
- `ui/app.js`: VIEWS + sidebar, suggest, quicklook, dropzone, contextmenu; `paneState()` / `bindShell()` keep
  `body[data-pane]` and `body[data-sidebar]` in step; Esc order popover → palette → Quick Look → sheet → drawer →
  preview (narrow or Home) → selection; starts `homedata`.
- `ui/store.js`: keys `sidebar`, `palette`, `quicklook`, `firstRun`; `POPOVER_KINDS` (adds `context`, `filterbar`,
  `sidebar`).
- `ui/homedata.js`: owns `home`; boot (300 ms), `libraryTick` (2 s debounce with a 5 s max wait, so counts move
  during a long index), `roots`, Home-relevant settings. It wraps `engine.home` to note when each call starts; a
  scheduled read is skipped only when `home` was last set from a call that STARTED after the latest trigger (v1
  `views/home.js` re-reading on return), so `home()` is not called twice for one state and a read that began before
  a change never stands in for one after it. Clock and timers are injectable (tests).
- `views/sidebar.js` + `css/sidebar.css` (§3.5.10): header with app mark, sections Home/Recents, Library (+ Code
  languages disclosure), Collections (Starred + automatic `is:<cat>` shelves that exist), Tags (top 8 from
  `listTags()`, Show all), Saved searches (count, "N new" badge); `aria-current="page"` on the row whose query is
  q; ⋯ / right-click menu → inline Rename and Delete confirm (renameTag/deleteTag/renameSaved/deleteSaved, D3);
  opening a saved search writes `saved.seenAt[id]`; footer Add folder (picker per capability flags) and the privacy
  line → Settings › Privacy; toggle via toolbar/header buttons and ⌘⌥S / Ctrl+Alt+S, persisted as `ui.sidebar`;
  section collapse in `ui.sidebarCollapsed` (collapsed section ids, plus `langs-open` when the languages disclosure
  is open; the wave-1 id `langs` is still read as open); drawer under 1,000 px, a modal dialog with a Tab trap.
  Counts render only when `home.kinds` / `home.langs` / `saved[].count` exist. Tags: most used first (count desc,
  then name; both engines' `listTags()` sort by name), top 8 + Show all; the count prefers `home.tags` (live files)
  over `listTags()` (which also counts trashed files). Rows carry `data-key` (normalised query, the spec contract)
  and `data-uid` (type + id/name); exactly one row is current: the clicked one when several share the query (a
  saved `type:photos`), else the first match; rename/focus look rows up by uid. On touch (`hover: none`) the counts
  and "N new" stay visible beside the ⋯ button.
- Stub views `suggest`, `quicklook`, `dropzone` (+ empty owned CSS with an owner header).
- `views/contextmenu.js` (basic): `.menu` for `popover {kind:'context', args:{ids, anchor}}` with Open, Quick Look,
  Tag…, Rename…, Move…, Show in Finder, Trash (`data-cap` per item, actions via `ui/actions.js`); opened by
  right-click on a result/Home row, Shift+F10 or the Menu key. While `views/quicklook.js` exports `STUB` (wave 1)
  Quick Look only opens the preview (no invisible `quicklook` state eating an Esc). W2-PREVIEW: drop `STUB` with the
  stub and Quick Look sets `quicklook` again.
- Toolbar hairline only when scrolled (§3.4): `bindShell` sets `body[data-scrolled]` from content scrolls under
  `.app-body` (not the inspector); the hairline sits under the filter bar when it is shown, else under the toolbar.
- App mark radius: `.app-mark` keeps 22.4 % outside `@supports corner-shape` and `.sb-head .sb-mark` outranks the
  kit's `.cont` (Safari/WKWebView/Firefox clipped the 20 px mark to a circle).
- `ui/kinds.js`: `tintOf`, `iconOf`, `badgeOf`, `langAbbr`, `kindTile(hit, size)`.
- `ui/format.js`: `plural()` (y→ies, s/x/ch→es), `stageLabel()` (embed = "Understanding meaning"), reason labels
  `meaning` / `looks`.
- `ui/icons.svg`: 51 v2 glyphs + v1 `wave` alias = 52 symbols, real cog; `dom.js` `ICON_NAMES` in sync.
- App mark: `tools/make_icons.py` writes `site/app/icons/icon.svg`, `site/favicon.svg` (2.2 KB) and the 192/512
  PNGs from one geometry (`--check` mode).
- `views/selection.js`: the bar shows for 2+ selected only (B11).
- Tests: `tests/js/ui/kinds.test.mjs`; `sheets-actions.spec.mjs` updated for the 2+ rule (+ a B11 test).

## Edits outside the owned list (made in wave 1 to keep CI green; rule 11.0.2 says never: owners please adopt)
- `tests/web/p00-smoke.spec.mjs` (unowned, P00): `VIEW_NAMES` lists the five v2 views.
- `tests/web/ui/review-ui.spec.mjs` (W2-RESULTS, not started yet): UI-2 trashes the single previewed file through
  `actions.trash` and UI-9 selects two rows, because one selected file no longer raises the bar (B11). **W2-RESULTS: please take
  these two changes over as your own** (they follow from B11, which the brief assigned here).

## Tests
- `tests/web/ui/v2-shell.spec.mjs` (FakeEngine, patched in the page for the v2 settings keys and Home counts):
  sections and counts, current item, tag/saved rename and delete, saved.seenAt, ui.sidebar + ⌘⌥S, section
  collapse, drawer at 900 px, body[data-pane], Esc order, bar for 2+, context menu and footer per capability,
  translucent material, 52-symbol sprite, no external requests. Added after review: tag order + Show all with 10 tags
  (and Home counts beating listTags), rows sharing a query (one current row, rename in the right row), the drawer's
  Tab trap, Add folder through the file input only (filechooser → addRoot), Quick Look while stubbed, the scrolled
  hairline, and homedata on a fake clock (boot read, 2 s debounce, 5 s max wait, roots/settings triggers, skip rule
  by start time). The homedata scenario was also run locally in node against the module.
- `tests/e2e/shots/shell.mjs` + `tests/e2e/shots/assets/icon-sheet.html` (design-system sheet: app mark sizes, all
  glyphs, kind tiles at 28/44/72, controls, surfaces, colour). Reviewed run 50682570819: 21 PNGs, no failed step,
  no console errors, no external requests. Fixed after review: fixed-position menus stretched to the right edge
  (v1 `.menu { right: 0 }`), tag counts fall back to `home.tags`, phone toolbar gives the search field the room,
  toasts start right of the sidebar column (they covered its footer). Re-reviewed in run 50685302047.

## Left / ideas
- The languages disclosure lists every language `home.langs` returns (13 on the fixtures); a "Show all" cap like
  Tags could follow if libraries with many languages make it long.

## Requests
- W2-SEARCH (`views/topbar.js`): plan §3.4 puts the brand in the sidebar header; the toolbar's `◆ Sift`
  (`.tb-brand`) should show only while the sidebar is hidden (`body[data-sidebar="hidden"]`). Today both show, so
  wide screenshots have two brands. Not hidden from shell.css because main-flow.spec clicks `.tb-brand`; move that
  click (or keep a Home affordance) when you change it.
- W2-SEARCH: phone layout (< 760 px, §3.4) still shows the settings gear in the toolbar; the plan folds settings into
  a ⋯ menu there (shell.css already hides the status text and lock, so the status is a dot).
- FakeEngine (`tests/web/lib.mjs`, unowned): `DEFAULT_SETTINGS` should know the v2 keys (`ui.sidebar`,
  `ui.sidebarCollapsed`, `saved.seenAt`, `search.recent`, `search.rememberRecent`, `search.meaning`) and `home()`
  could return `kinds`, `langs`, `added`, saved `count`/`newCount` like W1-CORE's engines. The sidebar tolerates
  both (setSettings errors are ignored; counts render only when present); v2-shell.spec patches the fake in the page.
- `site/app/manifest.webmanifest` (unowned): `theme_color` is still the v1 `#3A5BD9`; v2 accent is `#0B67DC`.

## CI runs
- 50682570819 (dispatch, sets=shell): screenshots green, reviewed.
- 50685302047 (dispatch, full, d312ecb): v2-shell 13/13, sheets-actions, review-ui, p00-smoke, main-flow green;
  screenshots green (20 PNGs, max 175 KB, no console errors, no external requests). Still red, not this package:
  `tests/web/engine/providers.spec.mjs` 849/909 (W1-ENGINE) and unit-js `catalog: models-web.json` (W1-INFRA).
- Push runs on 7e5aa9a / 88ec0b8 were cancelled by later pushes of other packages; the unit-js failure in
  50682029548 is W1-INFRA's model catalogue test (`catalog: models-web.json`), not this package.
- Review round 2 (5050b07, 4e7c194, ddb889c): screenshots run 50688584455 (sets=shell) green, 20 PNGs, no failed
  step, no console errors, no external requests; looked at Home/tags, results with the pane (one current row), the
  900 px drawer. Full dispatch 50691723240 on ddb889c: v2-shell 20/20 and sheets-actions, main-flow, p00-smoke,
  review-ui green; network-audit, web-e2e, mac-e2e, build, screenshots green. Still red, not this package:
  unit-js `catalog: models-web.json` (W1-INFRA), web `providers.spec:986` (W1-ENGINE) and
  `organize-opfs.spec:171` (failed twice in this run, passed in 50690071632; engine-only spec, no UI); lifecycle:74,
  thumbs:61 flaky (passed on retry).
