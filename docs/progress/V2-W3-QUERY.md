# W3-QUERY: natural phrases, sort by size and name, titles without secrets

Status: phrases and titles done in both ports. Sort: core plans and vectors done, the switch-over (engines + UI, one commit) is next.

## Done
- **Phrases** (`core/dates`, `core/query`): `in/from/since <month>`, `this/last <season>`, `<season> 2023`, `N days|weeks|months|years ago`,
  `since/from <weekday>`, `last <weekday>`, `in/from/since/before/after <year>`, `from 2021 to 2023`, `in the last week`,
  `older/newer than ...`, `this morning`; `pdfs`, `spreadsheets`, `slides`, `presentations`, `screenshots`, `recordings`,
  `screen recordings`, `<language> files|scripts`, `pdf|text|audio|video|image|zip files`; `big|large|huge` + a plural kind or `files`.
- `big`/`large` = the largest quarter of that kind, `huge` = the largest twentieth (at least one file). One chip ("Big videos").
- `after 2020` means the same as `after:2020` (2020 included), so one label never has two meanings.
- Each chip's `raw` is the whole phrase and never depends on its neighbours, so the field may put chips before words. For that reason
  `march pdfs` is ONE chip ("PDFs from March 2026"); `pdfs march` reads `march` as a word; `photos`/`videos` without a size word stay
  words (the "Only Photos" suggestion is unchanged).
- A query that holds a file name (`report.docx`) is looked up as typed: no new phrase is read in it.
- While typing, a month at the end already filters but shows no chip until its year can no longer follow (a pause or another word).
- **Titles** (`core/smarttitle`): a line naming a password, passcode, PIN, IBAN, card number or CVV gives only the label
  ("Wi-Fi password card"); the line below a label without a value counts too. Document, recording and embedded titles do the same when
  they give the value away ("Password policy for employees" is kept). Photo titles have the day only; suggested file names keep the time.
- Vectors: `NATURAL` and `NOT_NATURAL` lists in `tools/gen_vectors.py`. 40,000 random phrases and titles agree between the ports.

## Left
- Sort switch-over in one commit: settings validators, contract, `search_flow`, both search services, `_search.js`, `topbar.js`, menu.

## For others
- **W3-SPEECH** (`tests/e2e/web-e2e.mjs` line 62): the WhatsApp photo's title is now `Photo · 3 Mar 2024 · ...`; the row still expects
  `Photo · 3 Mar 2024, 10:11 · `. web-e2e fails on that row until it is changed.
- **Titles already stored** in an index keep the old text (a password may be in one) until the file is derived again; nothing forces that
  after an update. Needs a one-time re-derive in both engines (writer/migration owners).
- `ui/views/topbar.js`: the tooltip of a natural chip says "Sift read this as a date"; it can now be a type or a size.
- `_query.js` `absorb()`: a natural chip the engine no longer reports (`in 2023 ` typed, then `report.docx`) stays as a pill although the
  words are searched as text; it should go back into the text.
