# V2-SEARCH-SPEED: fast searches, the same results

Base for every comparison: 5ad105d. Tool: `tools/bench_search.py` (`build`, `compare`, `time`), invented words only.

## Done (both engines unless named)
- **Words with a filter**: `CROSS JOIN` from the word list to the files, so the text match runs once and not once per file.
- **Filter counts**: one statement that finds the files once and counts them every way; before six, each with its own match.
- **Long documents**: `snippet()`/`highlight()` of a text over 8,000 characters only when it holds a word (bm25 with one weight),
  and the reason is made from the part around the first mark. Over 100,000 characters the first match is looked for in the first 6,000, then 64,000
  characters (a temporary table), then in all of it; below that the whole text is faster.
- **Names**: the page and the total from one pass. On the Mac also the index `doc_text_name`, which the browser already had.
- **First search**: warmed up once in the background after the first Home. On the Mac the reader used last is lent again.
- **Mac readers**: `mmap_size` 1 GB (reads only). With it, a disk error in the middle of a read ends the app instead of one search.
- **Browser**: the counts of waiting tasks are kept for 2 s, as on the Mac.
- **Interface** (`_search.js`): a letter searches at once while no search is on its way, otherwise after about the time searches take
  lately, at most `debounceMs`. The last 12 answers are kept in memory: a deleted letter shows its rows at once and a fresh search checks
  them. A submitted search that takes over 200 ms (the meaning model still loads) shows plain rows meanwhile, never an empty list.

## The results are the same
`compare`, old and new on the same index: ids, order, scores, totals, tier, reasons, highlights, corrections, chips, facets.

| Index | Searches | Filter counts | Differences, Mac | Differences, browser | Mac against browser |
| --- | --- | --- | --- | --- | --- |
| real, 25,000 files | 571 | 364 | 0 | 0 | 0 |
| harsh, 25,000 files (few, very common words) | 568 | 364 | 0 | 0 | 0 |
| books, 1,500 files (texts up to 245,000 words) | 570 | 365 | 0 | 0 | 0 |

On the way it found one difference, fixed: which spelling is shown for folders that differ only in case. All three were compared on the final
code (9b9e635).
Vectors: only SQL text in `plan.json` changed.

## Speed
Milliseconds, p50 / p95, 10 queries per kind, fastest of 5 rounds in turns. **The machine was busy (load 15 to 30)**, so this is the cost
of a search with little in its way, not a promise for every key press.

| real, 25,000 files | Mac before | Mac now | Browser engine before | Browser engine now |
| --- | --- | --- | --- | --- |
| one or two letters | 25 / 47 | 12 / 24 | 20 / 34 | 13 / 30 |
| as you type | 19 / 51 | 11 / 31 | 15 / 39 | 14 / 38 |
| as you type + filter | 35 / 1,578 | 24 / 66 | 30 / 84 | 27 / 82 |
| common word | 44 / 56 | 25 / 31 | 27 / 35 | 26 / 31 |
| common word + filter | 35 / 471 | 19 / 26 | 25 / 65 | 22 / 30 |
| two words | 38 / 57 | 16 / 31 | 27 / 36 | 19 / 36 |
| two filters | 26 / 59 | 13 / 54 | 18 / 72 | 15 / 73 |
| typo | 33 / 53 | 16 / 26 | 23 / 32 | 19 / 31 |
| nothing found | 26 / 235 | 3 / 26 | 4 / 31 | 4 / 30 |
| filter counts, filter | 10 / 3,193 | 6 / 24 | 20 / 91 | 12 / 32 |

Mac: final code. Browser engine: sqlite-wasm in Node with the index in memory, so the work and not the browser's storage; the quieter of two
runs, one commit before the last. Slower than before by more than 15% and 1 ms: Mac 0 of 240 on real, 6 of 192 on harsh; browser engine 4 of 240
(14 in the noisier run) on real, 2 of 192 on harsh.
Long documents (books, Mac, one commit before the last): three words 1,755 / 3,885 -> 97 / 240, as you type 262 / 747 -> 60 / 204.

**The real browser** (`perf.mjs`, Linux, 4 cores, storage and page messages included). Its library is the hardest case: nearly every file holds every word.
| | before | now |
| --- | --- | --- |
| 5k: as you type, idle | 26 / 31 | 24 / 29 |
| 5k: submitted, idle | 42 / 59 | 45 / 58 |
| 5k: as you type, indexing | 24 / 49 | 20 / 50 |
| 25k: as you type, idle | 79 / 99 | 74 / 96 |
| 25k: submitted, idle | 122 / 138 | 117 / 132 |
| 25k: as you type, indexing | 54 / 167 | 45 / 149 |

5k: run 51212557883, both machines read the library in 470 s. 25k: before from run 51203415864, now from 51212562173, because CI's machines differ
by a third and these two were equally slow (names after 182 and 187 s). On its faster machines the old code measured 53 to 58 / 75 to 84 idle; the
final code has not run on one. So in the browser a plain word gains little; filters, filter counts and long documents gain (table above).
**Key to rows on screen** (`v2-search-speed.spec.mjs`, Linux runner, test engine that takes 20 ms): 49 to 65 / 67 to 100 ms in five runs,
so the page adds about 30 to 80. Before, the wait alone was 120 ms.

## Targets at 25,000 files
| | Mac (engine) | Browser |
| --- | --- | --- |
| as you type, p95 under 50 ms | met without a filter: 31 (55 on harsh); with `is:duplicate` 66 | not met on the hardest library: 96 with messages |
| submitted, p95 under 100 ms | met on real (54 at most); on harsh 107 with `is:duplicate` and 206 for a later page | not met on the hardest library: 132 |
| key to rows under 100 ms | about 60 to 110, added up from two measurements, not measured on a Mac | not met at 25k on that library |

Machines: a busy Mac and a 4-core CI runner; nothing was measured on an idle one. What is left there is counting, ranking and sorting every
file that holds the word. Doing less of it would change totals or order.

## Still slow
- `is:duplicate` with words (60 to 80 ms): its subquery runs in every statement (`query_parser`, not in this package).
- Very common words: ranking reads every matching file; a shorter way would change scores.
- Whole books on nearly every row: up to 240 ms. `snippet()` has to read the text to pick the same passage.
- Settled results (meaning, photos, corrections) still come `settleMs` 600 after the last letter.
- CI: 9b9e635 is green on Linux and the Mac (run 51212565774; its screenshot job was cancelled). `test_fixtures.py` failed at times on the busy Mac
  and passed when run again.
