# V2-W3-MAC: Mac parity and shared writer

## Done
- **FTS write coalescing, both engines** (commit 9a3660c): `mac/sift/db/repo.py` `set_flags(conn, id, doc)`,
  `mac/sift/pipeline/apply.py`, `site/app/engine/web/writer.js` `setFlags(db, id, doc)`. Derive first, then one `doc_text`
  statement with only the columns that differ; none when nothing differs. The v1 writer is kept as a reference inside
  `tests/py/db/test_fts_coalesce.py` and `tests/web/engine/writer.spec.mjs`: over every file of the vectors corpus the
  `files`, `doc_text`, `segments` and `file_labels` rows and the FTS index (fts5vocab instances) are the same.
- **potion-base-8M on the Mac**: `models-mac.json` (pinned revision, bytes, SHA-256, MIT, in the Welcome bundle, never on its
  own). `vocab.txt` and `config.json` use `/raw/` URLs: `/resolve/` redirects small files to huggingface.co itself, which
  the downloader's host rule refuses for a redirect.
- **`stages/embed.py`**: io lane, priority 8, vectors of name + title, content, ocr, transcript (float16). Runs after the
  text stage, again when those texts change (`repo.requeue_embed`), and once for libraries indexed before
  (`apply.backfill_embed`). Private files keep none.
- **Meaning search**: `search/service.py` (`VectorMatrix`, `MeaningIndex`, `meaning_query`), `media/models.py` (feature, auto,
  role; tells the search service and the capability when the model comes or goes), `capabilities.refresh`.
- **`shell/window.py`**: vibrancy (macOS 13+) with class `mac-vibrancy`, minimum size 760 x 480. `tests/py/server/test_window.py`.
- Tests: `tests/py/pipeline/test_embed_stage.py`, `tests/e2e/test_mac_meaning.py`, `tests/web/ui/v2-mac-caps.spec.mjs`.
  With SIFT_TEST_POTION=<folder with the three model files> the 50-string Python/JavaScript check runs on the real model.

## Second round (review)
- **512 px thumbnails**: `server/media.py`, `formats/render.py`, `paths.py` (render, cache name, cleanup) and `http-engine.js`, which
  takes the sizes from `contract.THUMB_SIZES`; the contract test compares them with the server's list.
- **`http-engine.js`** replaces `engine.capabilities` and `engine.info` on a `capabilities` event, before the listeners run.
- **`MeaningIndex`**: a model removed and ready again while the first load still runs is loaded when that load ends (`_end`), a search in
  between waits for it, and an old load never loads again after a quit.
- **Tests**: `tests/py/server/test_window.py` (support check, material, minimum size), the vibrancy styles in `v2-mac-caps.spec.mjs`
  (page see-through behind the wide sidebar only; the drawer and the content keep their background), `tests/e2e/test_mac_window.py`
  (the real window, light and dark, 1200 and 760 px; only with SIFT_WINDOW_TEST=1, set in CI; screenshots in artifact `mac-window`).
- **ci.yml**: mac-e2e runs `test_mac_meaning.py` (SIFT_REQUIRE_MODELS=1: a missing model fails, it does not skip) and the window test;
  input `mac_runner` (macos-15, macos-15-intel or macos-26) for unit-py and mac-e2e.

## Third round (review)
- **No tint in the first pictures**: GitHub's Mac images have "Reduce transparency" on (`com.apple.universalaccess reduceTransparency = 1`),
  and macOS then draws a plain colour. With the setting off (CI only, on the runner) the sidebar takes the colour of the window behind it.
- **Desktop colour at the content's top corners**: `apply_vibrancy` made the window non-opaque with a clear background, so the desktop
  showed bare where the material does not reach. The window now stays opaque with the system window colour; the material needs no hole.
- **`test_mac_window.py`**: a small library is added first (no Welcome sheet over the window), each view is pictured over an orange and a blue
  window; the sidebar's pixels must change with it, the content's must not, the content's corners no more than the sidebar's. CI runs it
  with "Reduce transparency" on (`plain`) and off (`material`, SIFT_WINDOW_MATERIAL=1: a Mac without material fails).
- **`test_mac_meaning.py`**: the part before the click runs without SIFT_MODELS_CACHE, so the cache can be set.
- **ci.yml**: mac-e2e runs the real-model Python/JavaScript checks of `test_embed_stage.py` on the files the app has just downloaded
  (SIFT_KEEP_MODEL, SIFT_TEST_POTION; a missing model fails). New dispatch input `mac_only`: unit-py, mac-e2e and the quick Linux jobs.

## Requests to other packages
- W3-SHEETS, optional: move the `html.mac-vibrancy` rules from `VIBRANCY_CSS` (shell/window.py) into shell.css.
- Owner of contract.js: the comment on EVENTS says the Mac never sends `capabilities`; it does.

## CI
- Run 51173902925 (96011cd, macos-26, Apple silicon; the code of the third round): all green. unit-py 1509 passed, 43 skipped. mac-e2e 104
  passed, 1 skipped; the real-model Python/JavaScript checks 3 passed; the window test passed with "Reduce transparency" on and off.
  Change between the orange and the blue window, of 255: sidebar 25 (light) and 45 (dark); content and small-window corners 0.
  Pictures looked at: tinted sidebar, no desktop at the corners.
- Run 51170256758 (temporary branch, since deleted; window test only, macos-15, Apple silicon and Intel): green, the same numbers. The old
  window.py passes there as well: the corner glitch was seen on macOS 26 only, and the test has not been run against the old code on 26.
- Run 51141804568 (692162d, macos-26, Apple silicon): mac-e2e green: 104 passed, 1 skipped, and the window test. Its pictures showed the two
  findings of the third round.
- Run 51134883319 (3dffe6d, macos-15, Apple silicon): unit-py green, 1486 passed, 43 skipped.
- Run 51148892641 (a29f35d): web jobs green (615 passed, 3 flaky, none ours). unit-py ran on an Intel Mac: 9 failures, all because it is not
  Apple silicon (launcher, setup, whisper). mac-e2e there ran into the 45 minute limit while installing ffmpeg on the Intel Mac; no test ran.
- Apple silicon runners are often short: a job may wait long or be dropped by GitHub ("not acquired by Runner"). Dispatch again.
