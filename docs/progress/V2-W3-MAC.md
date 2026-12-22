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

## Requests to other packages
- W3-SHEETS, optional: move the `html.mac-vibrancy` rules from `VIBRANCY_CSS` (shell/window.py) into shell.css.
- Owner of contract.js: the comment on EVENTS says the Mac never sends `capabilities`; it does.

## Left
- Look at the four pictures of artifact `mac-window` once a mac-e2e job has run. `test_mac_window.py` itself has not run anywhere yet.

## CI
- Apple silicon runners (macos-15, macos-26) have not taken a job of ours all afternoon, so there is no unit-py or mac-e2e result on one.
- Run 51138094000 (6e529af, web jobs on Linux): lint, unit-js, build, web (602 passed, 2 flaky, neither ours), web-e2e, network-audit green;
  cancelled afterwards to free the queue.
- Run 51142558614 (same code, unit-py and mac-e2e on an Intel Mac): unit-py 1500 passed, 9 failed, all because the Mac is not Apple
  silicon: test_dist_launcher (6, "Bad CPU type"), test_dist_setup (2, "needs an Apple Silicon Mac"), test_whisper_in_sandbox (the whisper
  package does not import). web: 607 passed, 1 failed: W3-SPEECH's `speech.spec.mjs:754` (fetches whisper-tiny.en/preprocessor_config.json
  again; flaky in the run before). mac-e2e: still waiting for a runner.
- The same on an Apple silicon Mac here: `tests/py` 1505 passed, 8 skipped; `test_mac_meaning.py` 4 passed (SIFT_REQUIRE_MODELS=1);
  `tests/js` 170 passed.
