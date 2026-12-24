# V2-VERIFY-2: second look at the pictures

Pictures: `docs/screenshots/v2/`, made by the CI screenshots job and `docs/screenshots/make_v2.py`.

## Changed
- Search: with no file that has all words, photos that look like the description come first and say so. Both ports, with a vector.
- Video: the still film stands at a match on screen (two seconds before one that is said).
- Presentations: slides as cards in the preview, the first slide in results (browser; the Mac text has no slide marks and reads as text).
- A selection of photos shows the photos; a label two models gave is said once; a title match has its own icon.
- Recent searches read as words ("Photos or Videos"), not as query syntax.
- Previews of moves show the kind of every file, also of files that are not in the results.
- Menus and the narrow sidebar let less colour through; no cut-off privacy text in a narrow window.
- Landing page on a phone: the comparison is stacked, no sideways scrolling.
- Sample files with a day in their name are from that day.
- Screenshot job: waits for the pictures of the page; the first-run card shows after other sets too; new scenes (photo selection, deck in Quick Look).
- `make_v2.py`: small coloured things keep their colour.

## Open
- Suggested names from text in photos can be nonsense when a landscape is read as text. Nothing is ticked by default.
- The waveforms of recordings are decorative. Real ones need the bytes in the page, which the CSP does not allow (kept as it is).
- The live site changes only with the next deploy (`pages.yml`: a `v*` tag or a manual run).
