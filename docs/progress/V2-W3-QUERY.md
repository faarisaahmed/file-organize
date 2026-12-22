# W3-QUERY: natural phrases, sort by size and name, titles without secrets

Status: done in both ports. Phrases and titles: 10021ba. Sort by size and name (engines, settings, menu): 3d34269.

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
- **Titles, review round 2**: the secret words also match as plurals (`Passwords`, `PINs`, `IBANs`, `CVVs`), joined (`WiFiPassword`, `CreditCardNumber`,
  `wifipwd`), numbered (`password1:`, `PIN4821`) and short (`Wifi pass:`, `Card num:`, `Card #:`). `pin`, `iban` stay whole words ("Spinning class",
  "Ibanez"); `pass` alone counts only after a Wi-Fi word, before `:`/`=` or with a code as its line, never as a ticket ("Boarding pass: ..."). A plural on
  its own line covers every line below it, `Password 1` the next one; "the password for the guest wifi is ..." gives only the label too.
  45 new texts in `SECRET_OCR`/`SECRET_TEXT`; 40,000 random titles agree between the ports. Not covered: "WPA key", and a card number with no label.
- Vectors: `NATURAL` and `NOT_NATURAL` lists in `tools/gen_vectors.py`. 40,000 random phrases and titles agree between the ports.
- **Sort**: `largest` (size, then newest id) and `name` (file name, ASCII case ignored) in `core/plan` `ORDERS`; `search_flow` rescores only
  relevance; both search services, the `ui.sort` validators and the UI take the four values of `contract.js` `SORT_VALUES` and refuse
  others with E_BAD_REQUEST. Menu: Relevance, Newest, Largest first, Name. Vectors run three pages of each in both engines
  (`search.json`), `test_vectors.py` walks every page. Closest matches (no file has all words) stay best first in every sort, as before.

## CI
- Run 51113741641 (d6777dd, holds 10021ba): all six `v2-query` phrase tests pass on Linux Chromium, unit-js, lint, build and network-audit pass.
  Its red tests are other packages' (`v2-shell` context menu, `speech` whisper-tiny.en download, web-e2e "passport drawer"), except the
  web-e2e photo title row, which this package changed. The row now expects `Photo · 3 Mar 2024 · `. No Mac runner was free: unit-py and mac-e2e did not run there.
- Run 51116887966 (3d34269, Linux): all seven `v2-query` tests, the results menu test and the web-e2e photo row pass; lint, build, unit-js and
  network-audit pass. Still red, not from this package: `v2-shell` menu list (changed since in 690ec70), three `v2-mac-caps` tests and the
  web-e2e "passport drawer" row (both below). unit-py and mac-e2e were still waiting for a Mac runner.
- Run 51126003505 (ff228e2, the title fix): web (all specs), web-e2e, network-audit, lint, build and unit-js pass on Linux. unit-py and mac-e2e
  still wait for a Mac runner. The same two suites pass on a local Mac at ff228e2: 1536 passed, 8 skipped (`tests/py tests/audit`) and
  100 passed, 1 skipped (`test_mac_e2e.py test_offline.py`).

## For others
- **Titles already stored** in an index keep the old text (a password may be in one) until the file is derived again; nothing forces that
  after an update. Needs a one-time re-derive in both engines (writer/migration owners).
- `ui/views/topbar.js`: the tooltip of a natural chip says "Sift read this as a date"; it can now be a type or a size.
- `_query.js` `absorb()`: a natural chip the engine no longer reports (`in 2023 ` typed, then `report.docx`) stays as a pill although the
  words are searched as text; it should go back into the text.
- **W3-MAC**: `tests/web/ui/v2-mac-caps.spec.mjs` line 38 waits for `result.query`; the field is `q`, so the three tests that search time out.
- **W3-SPEECH**: "passport drawer" fails because the speech model writes "Drora" for "drawer" in `New Recording 12.m4a` (DEBUG line of the run).
