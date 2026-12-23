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

Next: the pictures of the landing page and the README are from before "No forced renaming" (guessed names, a rename prompt): make them
again with docs/screenshots/make_images.py from the first run with these fixes, then commit docs/screenshots/v2/.
