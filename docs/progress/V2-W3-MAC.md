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
- **`shell/window.py`**: vibrancy (macOS 13+) with class `mac-vibrancy`, minimum size 760 x 480. Not seen on a screen yet.
- Tests: `tests/py/pipeline/test_embed_stage.py`, `tests/e2e/test_mac_meaning.py`, `tests/web/ui/v2-mac-caps.spec.mjs`.
  With SIFT_TEST_POTION=<folder with the three model files> the 50-string Python/JavaScript check runs on the real model.

## Requests to other packages (files W3-MAC was not given in its task)
1. `site/app/engine/mac/http-engine.js`: on a `capabilities` event also set `this.capabilities` and `this.info.capabilities`
   (WebEngine does). Until then Settings › Search shows the "similar meaning" switch only after the window is reopened;
   searching itself works at once.
2. 512 px thumbnails: allow 512 in `thumbnailUrl` (same file) and in `mac/sift/server/media.py`. Today 512 becomes 256.
3. `.github/workflows/ci.yml`, job mac-e2e: add `tests/e2e/test_mac_meaning.py` to the pytest line. It is not run in CI now.
4. W3-SHEETS, optional: move the `html.mac-vibrancy` rules from `VIBRANCY_CSS` (shell/window.py) into shell.css.

## Left
- Look at the vibrancy in the real window, light and dark.
