# TITLES: stored titles are worked out again once after an update

Status: built in both engines (af18b41). One gap needs a change in a shared core file, see "Open".

## Why
The first release could use a password as a title. The rule is fixed (W3-QUERY), but a stored title is only derived again when its file is.

## What
- `site/app/engine/web/retitle.js` and `mac/sift/pipeline/retitle.py`, started by one line each in `engine/web/leader.js` and `mac/sift/app.py`.
- Over the whole index, once per `TITLE_RULES`, with the writer's own derive code (`setFlags` / `set_flags`) and stored text only: no file is
  opened, so offline files and folders without permission are done too.
- Mark: settings row `titles.refresh` = `{rules, after, upTo}`, then `{rules, done}`, written in the same transaction as the batch. A restart goes
  on from `after`; files added later (id > `upTo`) are not touched; an index without files gets the finished mark at once.
- Batches of about 30 ms (8 ms within 5 s of a search in the browser) through the single writer, not urgent, with a pause after each.
- **After a change of `core/smarttitle` that must reach stored titles: raise `TITLE_RULES` in both files** (a test keeps them equal). 2 = the rules
  with secrets hidden, c02c1d4 included. Rules changed before the next release tag need no new number for users of the first release.

## Where a title is stored
| Copy | How it is refreshed |
|---|---|
| `files.smart_title` (rows, Home, preview, suggested names: all read live) | `setFlags` |
| `doc_text.title` | `setFlags` |
| `fts_docs`, `fts_names` | triggers of `doc_text` |
| `embeddings` row of the title | deleted in the same transaction; the `embed` task is queued again |
| vectors in memory | browser: `library` change; Mac: `on_vectors` |
| `vocab` (did you mean) | rebuilt by maintenance, which counts the changed documents |

Not copies: settings, saved searches, the journal, user-data backups, thumbnails, `localStorage`.

## Tests
`tests/web/engine/retitle.test.mjs` (Node), `tests/web/engine/retitle-leader.spec.mjs` (browser, CI), `tests/py/pipeline/test_retitle.py`.

25,000 synthetic files (15,000 titles changed) on a busy Mac: browser engine in Node, index in memory: 14.6 s, longest block 43 ms; Mac engine,
index on disk: 159 s in the background, longest batch 58 ms, an urgent write waits 112 ms at most. OPFS was not measured.

## Open
- **Title stored inside a file** (PDF, HTML, Office, audio): `core/derive` puts the raw `embedded_title` in front of the smart title in
  `doc_text.title`. A PDF titled "WiFi Password: ..." shows the label, but a search for the password still matches the title column and shows it in the
  highlight. This also holds for newly read files. The fix is in `core/derive` and `core/smarttitle`, which this package does not own.
- A file the user renamed to a suggested name that held a password keeps that name.

## CI
- Run 51141804568 (692162d, holds af18b41, Linux): lint, build, unit-js, web (with `retitle-leader.spec`), web-e2e and network-audit pass. unit-py and
  mac-e2e were still waiting for a Mac runner; `test_retitle.py` and its neighbours pass on a Mac here.

## Update (main session)
- The open item about titles stored inside a file (`embedded_title` in `doc_title`) is fixed in 6c6dbdd, with six vectors in `derive.json`. `TITLE_RULES`
  stays 2: no release carries it yet. Raise it for any later change to the title rules.
