# W3-SHEETS: settings, activity, helpers, banners, shortcuts, polish

## Done
- Settings: a macOS-preferences sheet (760 px, nav on `--bg-pane`, eight sections, grouped cards). New panels: Search
  (meaning switch, remember recent searches, Clear) and Tags (counts, rename, merge by renaming onto an existing name,
  delete with a confirmation; the sidebar follows through `refreshHome`).
- Helpers: one card per feature from `listModels` `feature`/`role`/`auto`; Silero VAD joins the speech card. The meaning
  table is "Built in". A download button never says 0 bytes (`downloadLabel`).
- Activity: `stageRows()` (pure) decides the rows. Stages the engine cannot run, and stages that wait for a model that is
  not in the list, are hidden (D1). 4 px bars, "Understanding meaning", offers for better text in photos (20 or more
  photos with text) and for speech in other languages; each offer is asked once (`sift.ui` in localStorage).
- Banners and Shortcuts use the kit (`.kbd`, svg icons, no text glyphs). Shortcuts list the palette, the sidebar, Quick
  Look and the file menu.
- Polish: `--text-3` is now 4.5:1 or better on every surface it is used on, `--danger-fill` for filled Delete buttons,
  darker light-mode `--warn`; kit fields inside sheets; the wave-0 placeholder rules are gone.

## Tests
- `tests/web/ui/v2-sheets.spec.mjs` (pure and FakeEngine), updated `sheets-settings` and `sheets-states`.
- `tests/e2e/shots/sheets.mjs`, set name `sheets`.

## Requests for other owners
- `css/welcome.css` uses the old token alias `--fs-pill` once (`.folder-badge`): use `--fs-micro`. The alias stays in
  `tokens.css` until then.
