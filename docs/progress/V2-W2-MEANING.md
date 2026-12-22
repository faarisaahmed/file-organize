# V2 W2-MEANING: meaning search in the browser

Brief: docs/V2-PLAN.md §5.3, §5.4, §7.3-§7.5, §11.3 W2-MEANING.

Status: built, Node tests green, committed locally. NOT pushed, so no CI run yet: `semantic.spec.mjs` has never run in a browser
and the screenshots have not been taken (see Left).

## Done
- `ml/semantic-worker.js`: one worker. Reads `embeddings.int8.bin` + `vocab.txt` from Cache Storage and re-hashes them against
  models-web.json; embeds documents (core/embed chunks, float16) and queries; `VectorMatrix` holds every stored vector as int8
  plus its norm (cosine error < 0.01). 25,000 chunks: about 10 ms at best, 12 ms median (one run on a busy machine had a
  42 ms median; the unit test checks the fastest run against the 40 ms limit).
- `providers/semantic.js`: owns the worker. `semanticSearch` = the catalogue offers the model. Vectors load in pages of 1,000 once
  the table is installed; onLibrary refreshes changed files; Helpers > Remove frees the worker. `embedFile()` serves the
  stage (the stage context has no text and no worker).
- `stages/embed.js`: once per non-private file, after its text stage when it has one; `run()` blocks with
  `needs_model:potion-base-8M` until the table is ready (`needsModel` is null). Title chunk = words of the file name (not for
  junk names) + smart title, offsets 0, 0. `constants.stageVersions.embed = 1`.
- Beyond the brief:
  - A rename or new smart title changes no text, so the provider compares the stored title vector and queues the file again.
  - Files whose text could not be read are queued too, so an unreadable PDF is found by its name.
  - Searches with operators ("phrase", -word, OR, brackets, said: ocr: symbol: name:) and queries under 3 letters get no
    meaning hits.
  - A file that ranks by its title reports its best passage when one is close enough.
- Tuning (constants.json `semantic`): `minCos` 0.32 (was 0.35), new `relCos` 0.7 (a hit must reach 70 % of the best score).
  Measured on the fixtures plus a 903-document noise corpus: right answers 0.32-0.60, unrelated text mostly under 0.30. With
  filter chips relCos is off and up to 1,000 candidates go to search_flow.
- Tests: `tests/web/ml/semantic-units.test.mjs`, `tests/js/core/embed-derive.test.mjs`; `tests/web/ml/semantic.spec.mjs` for the CI web job.
  That job has no model cache, so the spec fetches the pinned safetensors and makes the table with core/embed.py. Checked
  locally: the pure-Python path gives the published SHA-256.
- Local simulation (fixture texts from the Mac index, real table, real search_flow), 90 manifest queries: none that had a result
  lost its first one. "tidal turbine" had no result and now gets code/tide.lua; 14 queries gain meaning hits below.

## Edits outside my files (they pinned the W1 stub)
- `tests/web/engine/providers.spec.mjs`: dropped `expect(p.stub).toBe(true)`.
- `tests/web/engine/writer.spec.mjs`: the stub it tests is now built in the test.

## Left
- Push (needs the owner's OK), then check the CI run, above all `tests/web/ml/semantic.spec.mjs`, web-e2e and the network/CSP audits.
- `gh workflow run ci.yml --ref main -f sets=meaning -f shots_only=true`, then look at the PNGs.

## For W3-MAC (same results on the Mac)
- `titleText()` / `nameWords()`, `plainWords()`, `searchable()` in providers/semantic.js; offsets 0, 0; `semantic.minCos` and `relCos`
  (off with chips). Read at most 2 x chunkChars x maxChunks characters per column.

## Requests
- ci.yml owner (W2-SPEED): restore the sift-models cache in the `web` job to save the model fetch.
