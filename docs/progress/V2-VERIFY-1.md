# V2 visual verification, round 1

Judged every CI screenshot against docs/V2-PLAN.md §3 and the user's design direction.

Fixed:

- Videos have Sift's own player bar (ticks at the matches, sound, full screen) instead of the browser's black controls; in Quick
  Look it floats over the film and goes while the film plays.
- A row's snippet keeps the match in sight; code rows say "Line 4"; a file name is not followed by its index words.
- Rename has one icon (a pencil) everywhere; the 16 px tile of a code file is an icon.
- "Screenshots with text" shows the real file name under the line that was read.
- No second "Photos" chip next to Type: Photos.
- Landing page: check marks in the comparison.

- The pictures of the landing page and the README are made again: the files' own names, no rename prompt.

CI on 2de19f1: runs 51378827433 (push) and 51378828008 (dispatched, with all screenshot sets) are green. Several Mac jobs had to
be started again because GitHub had no runner for them; no test was skipped or changed for it.

docs/screenshots/v2/ comes from run 51378828008 (docs/screenshots/make_v2.py).

Open:

- A suggested name can be nonsense when text recognition reads a landscape as text (organize-rename: IMG_2204.jpg). It is only a
  suggestion, and nothing is ticked.
- Screenshot script: firstrun `all-set` fails when all sets run together (earlier sets use up the five searches after which the
  card hides); the light full landing page can be taken before two pictures are drawn.
- The comparison table of the landing page scrolls sideways on a phone.
- pptx and key files show a tile, not a page.
- The live site changes only with the next deploy (pages.yml).
