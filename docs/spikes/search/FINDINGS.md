# Search spike: SQLite FTS5 core, query language, fuzzy matching, semantic search (Mac app)

**Verdict: feasible with the Python standard library alone.** `sqlite3` in pyenv Python 3.10.13 links
`/usr/lib/libsqlite3.dylib`, which is macOS's own **SQLite 3.39.5**. It has FTS5, the trigram tokenizer,
bm25, snippet/highlight, fts5vocab and dbstat. It does **not** have `load_extension` (built with
`OMIT_LOAD_EXTENSION`). The whole core (schema, ranked search with snippets, time-coded hits,
substring and typo fallbacks, the query language) runs on that build. Semantic search is cheap enough
to ship as an opt-in v1 feature. It needs a 31 MB static-embedding model, uses numpy for brute-force
search and needs no extension.

**Timing caveat.** The machine ran other spikes and browsers the whole time, with a load average of
12-32. Wall-clock numbers are inflated 3-7x. Every latency below is **CPU time**
(`time.process_time`) unless it says "wall". CPU time is the better guide to an idle Mac.

## Files to lift

| file | what it is |
|---|---|
| `schema.sql` | Production schema with comments explaining each choice: `files` + tags, `doc_text` (the one copy of the text), `fts_docs` (word index, external content), `fts_names` (trigram index over short fields), `segments` (time and page codes), `vocab`/`vocab_tri` (did-you-mean), `embeddings`, `saved_searches`. |
| `query_parser.py` | Stdlib-only parser that turns the user's query language into a FTS5 MATCH string plus a parameterised SQL WHERE. It never raises. It returns UI "chips" and warnings. |
| `test_query_parser.py` | 46 unittest cases, including a seeded fuzz test (random junk, stray quotes, operators, SQL/FTS injection attempts). Run `python test_query_parser.py`. Result: **46 OK**. |
| `search.py` | `connect()`, `init_db()`, `upsert_file()`, `delete_file()`, `set_tags()`, `rebuild_vocab()`, `search()`, `name_search()`, `suggest_terms()`, `locate_hits()`. `python search.py` runs a demo on an in-memory DB with planted files. |
| `semantic_spike.py` | Embedder classes you can lift: `StaticEmbedder` (recommended; needs only numpy + tokenizers + safetensors), `OnnxEmbedder`, `AppleSentenceEmbedder`. Also `topk_cosine()`, `rrf()` and the evaluation harness. |
| `gen_corpus.py`, `bench_*.py`, `tmp/*.py` | Corpus generator and benchmarks. The raw logs are in `tmp/*.log` and `bench.db.*.json`. |

`bench.db` (719 MB) is the 100k-document benchmark index. Rebuild it with `python bench_build.py 100000`.

## Packages

- **Core search:** Python stdlib only (`sqlite3`, `re`, `datetime`, `bisect`, `html`).
- **Semantic search (recommended path), verified working:** `numpy==2.2.6`, `tokenizers==0.23.3`, `safetensors==0.8.0`.
  `huggingface_hub==2.8.0` was used only to fetch the model. The app can fetch the 3 files with a plain HTTPS GET instead.
- Installed and evaluated, **not recommended**:
  - `apsw==3.54.0.0`: bundles SQLite 3.54.0 and allows load_extension. Index CPU time matches the stdlib (see below).
  - `sqlite-vec==0.1.9`: needs apsw, and is slower than numpy at 1M vectors.
  - `onnxruntime==1.23.2`: about 70x slower than the static model.
  - `pyobjc-framework-NaturalLanguage==12.2.2` (with `pyobjc-core==12.2.2`): poor quality.
  - `model2vec==0.13.0`: not needed, because `StaticEmbedder` reimplements it in about 20 lines.
- `pysqlite3-binary` has **no macOS wheels** (`pip download` reports "from versions: none"). Its sdist `pysqlite3` needs a compiler and an amalgamation. Rejected.

## Corpus used

`gen_corpus.py` produced 100k records, 99,015 distinct files and **314 MB of text**:
- 35% images with short noisy OCR text
- 25% documents (lognormal size, median about 2.5 KB, tail to 300 KB)
- 20% code
- 8% audio and 5% video with time-coded transcript segments (1.33M segments in total)
- 7% with no text at all

Words follow a Zipf distribution over /usr/share/dict/words plus real stop-words. Known "needle" files are planted for the functional checks.

## Index build and size (100k docs, 314 MB text)

| metric | value |
|---|---|
| Index CPU time (files + doc_text + 2 FTS tables via triggers + segments, batches of 500) | **105.8 cpu-s**: 945 docs/cpu-s, 3.0 MB text/cpu-s. Grows linearly (14 / 35 / 57 / 79 / 106 cpu-s at 20k steps). |
| Same, wall time on the loaded machine | 704 s (load average about 30) |
| FTS5-only inserts, 10k docs, stdlib vs apsw | 2.7 cpu-s vs 2.7 cpu-s: no difference |
| `rebuild_vocab()` (561k terms) / `optimize` / `VACUUM` | 8.9 / 3.4 / 3.7 cpu-s |
| **DB size** | **741 MB = 2.36x the text**: doc_text 374 MB (the text itself), fts_docs 195 MB, segments 56, vocab + vocab_tri 58, fts_names 22, files + indexes 33 |

Index design variants, measured on 20k docs (66.7 MB text). Index size is shown as a percentage of text size.

| variant | size | decision |
|---|---|---|
| Word index, external content or contentless | 64% | **chosen**: external content, so snippet() and highlight() work |
| Regular FTS5 table that stores its own copy of the text | 175% | rejected (stores the text twice) |
| No porter stemming | 63% | porter kept (invoice = invoices) |
| `prefix='2 3'` | 132% | **rejected**: +114% size for less than 1.5x faster short prefixes; ranking dominates the cost |
| `detail=column` / `detail=none` | 32% / 16% | rejected: they lose phrases and NEAR |
| Trigram over ALL text, detail=full / detail=none | 326% / 36% | rejected, see the substring section |
| Trigram over name, title, tags, path only | 8% | **chosen** (`fts_names`) |
| Chunk-level FTS over segments vs an offsets table | 20% vs 18% | **offsets table**: no second index |

Contentless (`content=''`) cannot run snippet() or highlight(). On 3.39 it also cannot delete without
the original values (`contentless_delete` needs 3.43). External content, with `doc_text` as the single
copy of the text, is the right trade.

## Query latency (final code, 100k docs, CPU ms, from `tmp/query2.log`)

"full" means ranked top 30 with snippets.

| query | median | p95 |
|---|---|---|
| rare term / mid term (df 300-3k) / common term (df 10k-60k) | 1.7 / 3.2 / 25.8 | 6.4 / 7.9 / 44 |
| stop-word, 84k hits (tiered ranking) | 62.6 | 99 |
| 2-term AND (mid+mid / common+common) | 7.7 / 16.5 | 22 / 37 |
| "phrase" 2 words / 3 words | 1.6 / 0.9 | 55 / 137 |
| NEAR/10 | 6.0 | 83 |
| prefix 3 / 4 / 5 chars | 27 / 14.5 / 5.7 | 169 / 79 / 51 |
| OR (3 mid terms) / AND NOT | 6.5 / 24 | 18 / 38 |
| column filter `name:` / `said:` | 0.23 / 12 | 0.6 / 23 |
| common term + type:/lang:/ext:/tag:/in:/date/size/has:/is:duplicate | 13-26 | 22-43 |
| filter-only (type:image, tag:x tag:y, in:Taxes ext:pdf size:>1mb, is:untagged ...) | 0.15-8 (is:duplicate 35) | |
| empty query (newest files) | 0.8 | |
| decorating one page of 30 (snippets, matched fields, time codes) | 2.6 | 5.6 |
| as-you-type, 1 / 2 / 3 / 4 / 6 letters typed | 41 / 53 / 27 / 10 / 3 | 50 / 105 / 191 / 72 / 7 |
| facet `GROUP BY kind` for a common term | 8 | 17 |

Broad queries: ranking all 84k hits for "the" costs 237 cpu-ms. `search()` counts first (COUNT is
about 100x cheaper than ranking). Above `RANK_CAP=20000` hits it bm25-ranks only the matches in short
fields, then lists the rest newest-first. That brings "the" down to 94 cpu-ms. Worst case measured:
`pro* type:image` (9.8k hits, prefix + filter + snippets) at **313 cpu-ms**. Debounce as-you-type
(about 120 ms) and cancel stale queries with `Connection.interrupt()`.

Ranking: per-column bm25 weights are name 10, title 6, tags 5, path 2, symbols 3, content 1, ocr 0.8,
transcript 0.6. They are set once with `INSERT INTO fts_docs(fts_docs, rank) VALUES('rank', 'bm25(...)')`.
Then `ORDER BY rank` costs the same as an explicit bm25() call (30.5 vs 27.1 cpu-ms). When the query
has filters and no prefix, filtering first and then ranking is faster (5 vs 24 ms for
`passport type:image`). In the demo, the planted needles rank first: a filename match beats a body
match, and a code symbol match beats a random mention.

## Substring, typos and short queries

- **Substring / typo matches on names** use the trigram index `fts_names`. A 6-character substring
  takes 0.35 ms median (p95 70). A typo in a name (trigram OR + overlap check) takes 16 ms.
  Example: `xylofonist contrct` finds `xylophonist contract.pdf`.
- **Content typos** go through "did you mean". `vocab_tri` is a trigram index over the 561k distinct
  index terms (31 MB index + 28 MB `vocab` table), plus a capped edit distance. `suggest_terms` takes 24 ms median
  (p95 105). A full search including the correction takes 8.7 ms median (p95 51).
  Examples: `pasport lisbn` becomes passport lisbon; `amortiz` becomes amort*.
- **Substring inside content.** A trigram index over all text gave 2.6-11.5 cpu-ms per query on 20k
  docs, but costs 326% of the text size, about 1 GB at 100k. `LIKE '%x%'` over all doc_text costs
  438 cpu-ms at 100k. Neither is shipped. Instead, `expand_substring` (0.09 ms) maps a fragment to
  vocabulary terms that contain it.
- **Queries shorter than 3 characters** (`MIN_PREFIX=3`) never touch the content index. Running a
  2-letter prefix on content would cost 234 cpu-ms. They go to a `LIKE` scan over `files.name`
  (0.24 ms median, p95 9.6) and are sorted newest first.

## Time-coded hits (transcripts, video frame text, PDF pages)

The `segments` table stores `(file_id, col, char_start, char_end, t_start, t_end, page)` and **no
text**: 1.33M segments take 56 MB. To find the moment for a hit, `locate_hits()` runs highlight() on
the matched column, reads the marker offsets and bisects into `char_start`. Cost: 2.6 ms for a page
of 30 results, 5.9 ms for the 10 longest transcripts. The demo shows
`renew passport` -> `New Recording 12.m4a`, "transcript at 2:05". Offsets are Python string (code
point) indexes, and `locate_hits` counts positions in the decoded highlight() string, so both stay in
code points. Keep it that way if this is ported to JS, where string lengths are UTF-16.

## Incremental updates and concurrency (WAL, `bench_concurrency.py`, `tmp/concurrency.log`)

Model under test: **one writer connection owned by the indexer thread**, committing every
100-500 files. Each UI or search thread has its own read connection. Settings:
`journal_mode=WAL, synchronous=NORMAL, busy_timeout=5000`.

- 2 readers alone vs 2 readers + 1 writer: **0 errors**. Reader latency was unchanged within noise
  (wall median 131 vs 150 ms with heavy queries on the saturated box). The writer ran at 127 files/s
  wall, with commits median 72 ms and max 217 ms. The WAL peaked at 69 MB.
- Snapshot isolation works: a reader inside a transaction does not see the writer's commit until it ends.
- A second writer does not fail. It waits on busy_timeout (700 ms in the test) and then succeeds.
- Updating 1000 files (2.5 MB text) costs 1.15 cpu-s. Re-tagging 200 files costs 0.10 cpu-s; the
  whole FTS row is re-tokenised. Deleting 1000 files costs 0.88 cpu-s and the deleted files leave no
  matches behind. Deleting from `files` cascades to `doc_text` and the triggers. FTS5
  `integrity-check` passes after all of this (8.4 cpu-s at 100k).

## Query language (`query_parser.py`)

Free text (implicit AND, stemmed), `"exact phrase"`, `budg*`, `-word` / `NOT`, `OR` / `|`,
`( )`, `"a b"~8` / `NEAR` / `NEAR/5`, and field prefixes `name: title: content: ocr: said: path: symbol:`.

Filters compile to SQL on `files`. Any filter can be negated, for example `-type:image`.
- `type:/kind:` with synonyms. `type:pdf`, `type:spreadsheet` and similar map to sets of extensions.
- `ext:pdf,jpg`, `lang:py`, `tag:x` (repeat it to require all tags; use a comma to accept any).
- `in:Taxes`, `in:~/Documents`.
- `before:2024-01`, `after:2023`, `date:last-week`, `date:2023..2024-06`, `date:7d`.
- `size:>10mb`, `size:1mb..5mb`.
- `has:text|ocr|speech|tags`, `is:duplicate|untagged|favorite`.
- Bare words `today`, `yesterday`, `last week`, `this month`, `last 30 days`.

**Safety:** every user value is a bound parameter. Every term reaches FTS5 as a double-quoted string
with its quotes doubled. Only the module itself writes operators and column names (from a
whitelist). Terms with no letters or digits are dropped with a warning. Stray quotes, a lone `(` or
`OR` at the ends, unknown `key:` (treated as text) and smart quotes are all tolerated. The fuzz test
plus the `tangerine" OR (` demo case show it never raises and never leaks syntax. The parser returns
chips such as `Type: video` so the UI can render the filters as removable pills.

## Semantic search ("search by meaning")

Evaluation: 40 short documents, 40 paraphrase queries that share almost no words with their target,
and 15 keyword queries. Plain bm25 AND scores **MRR 0.00** on the paraphrases (bm25 OR: 0.27).
Speeds are on the loaded machine.

| embedder | download | dim | paraphrase MRR | +20k distractor chunks | ~1000-char chunks embedded | query |
|---|---|---|---|---|---|---|
| Apple NLEmbedding sentence (macOS 13.5, en) | 0 (built into the OS) | 512 | 0.42 | not tested | 5/cpu-s | 12 ms |
| **potion-base-8M (static, model2vec format)** | **31 MB** | 256 | **0.93** | **0.86** (r@3 0.90) | **1886/cpu-s** | **0.05 ms** |
| potion-retrieval-32M (static) | 131 MB | 512 | 0.91 | 0.90 (r@3 0.95) | 691/cpu-s | 0.31 ms |
| all-MiniLM-L6-v2 ONNX int8 | 23 MB | 384 | 0.97 | not tested | 21/cpu-s | 1.8 ms |
| all-MiniLM-L6-v2 ONNX fp32 | 91 MB | 384 | 0.97 | not tested | 8/cpu-s | 4.6 ms |
| bge-small-en-v1.5 ONNX int8 | 35 MB | 384 | 0.96 | not tested | 9/cpu-s | 3.5 ms |

- **Pick potion-base-8M.** Its quality is close to MiniLM at about 90x the speed. 100k chunks take
  about 1 cpu-minute, against about 80 for MiniLM int8. It needs no neural runtime: a token-to-vector
  table, mean-pooled. Get three files from `huggingface.co/minishlab/potion-base-8M`:
  `model.safetensors`, `tokenizer.json`, `config.json`.
- **Offline is proven** (`python semantic_spike.py offline`): with `HF_HUB_OFFLINE=1` and the socket
  connect calls monkeypatched to raise, the model still loaded and embedded. `StaticEmbedder` reads
  files from a directory; it never touches the network itself.
- **Cosine threshold:** with 20k distractors, the gold document's cosine had a median of 0.44 and the
  best distractor's a median of 0.24 (max 0.43). Show semantic-only results above about **0.35**.
- **Blending:** use reciprocal rank fusion, `rrf([bm25_ids, semantic_top10], k=60)`. Lexical hits
  stay first-class: keyword queries kept MRR 1.0 after fusion. Semantic adds results only when
  lexical results are weak or empty.
- **Apple NLEmbedding works from pyobjc on 13.5**, but it is the worst on both quality and speed. Rejected.

Vector store (`tmp/semantic_vectors.log`, `tmp/vec_1thread.log`):
- **numpy brute force, float32 matrix in RAM.** 100k x 256 takes **5.8 cpu-ms per query single-threaded**
  (102 MB RAM). 1M x 256 takes 94 cpu-ms single-threaded (1 GB RAM).
- To filter (for example type:image), slice the rows first: 10% of 1M took 296 ms wall.
- Store float16 blobs in `embeddings.vec` and upcast **once** at load. Computing in float16 or int8
  per query is 5-15x slower in numpy.
- **sqlite-vec 0.1.9** gave identical results but is itself brute force. At 1M x 256 it took
  915 cpu-ms per query and made a 1 GB DB. It also needs apsw, because the stdlib sqlite3 cannot load
  extensions. Rejected.

**v1 recommendation:** ship it as an opt-in "Search by meaning" toggle. The first use triggers the
one-time 31 MB download into an app-owned folder. Embed chunks of about 1000 characters from
content, OCR and transcripts in the background, after the lexical pass. Keep the vectors in an
in-memory numpy matrix.

## Pitfalls found

1. **The stdlib SQLite is the OS's**: `/usr/lib/libsqlite3.dylib`, 3.39.5 on macOS 13.5.
   - The version changes with macOS, so test on the minimum supported macOS.
   - Nothing in `schema.sql` needs more than 3.34. `trigram remove_diacritics` and `contentless_delete` are **not** available.
   - If a newer engine is ever needed, `apsw==3.54.0.0` is a drop-in alternative with its own SQLite, at the same index CPU cost.
2. **Never use `INSERT OR REPLACE` on `doc_text`.** REPLACE does not fire the delete trigger, which
   silently corrupts the external-content index. Use `ON CONFLICT DO UPDATE` (done in `upsert_file`).
3. **Python sqlite3 opens transactions implicitly.** FTS "command" inserts such as integrity-check
   open one, and a following `PRAGMA wal_checkpoint` then fails with "database table is locked".
   Commit first. This was found and fixed in `bench_concurrency.py` during this resume.
4. **Threading model.** Apple's build is THREADSAFE=2 and Python reports `threadsafety=1`. Use one
   connection per thread and never share one. Use exactly one writer.
5. **No `prefix=` index.** It doubles the index for little gain. Instead, block 1-2 letter prefixes
   from the content index and use the tiered ranking for very broad queries.
6. **Stop-words are not removed** (FTS5 has no stop-word list). Broad queries are handled by
   COUNT-first plus tiered ranking.
7. **Snippet markers:** highlight uses the private markers `\x02` / `\x03`. Escape the HTML **first**,
   then turn the markers into `<mark>` (`to_html`). This avoids XSS from file contents in the web UI.
8. Pseudo-words from the synthetic corpus can appear in "did you mean" (`pas5port`). `rebuild_vocab()` currently
   keeps every term of 3 or more characters. On real data, add `AND doc >= 2 AND term NOT GLOB '*[0-9]*'`.

## For the browser version (not measured here)

The schema and the SQL that `query_parser` emits are plain FTS5. They should run unchanged on the
official sqlite-wasm build, which includes FTS5; the web-storage spike covers that build. Two things
would need porting to JS, and neither was done:
- The parser, about 830 lines of Python. It is pure logic plus a regex lexer, with no dependencies.
- The `StaticEmbedder`: a tokenizer.json WordPiece tokenizer plus a table lookup.
