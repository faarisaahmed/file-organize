# V2 – UI critic (interaction and usability): progress

Task: audit the shared UI (site/app/ui) for interaction and usability; no product code changes. Report:
`docs/v2-audit/ui-ux.md`.

- [x] Read the UI code (views, actions, keys, store, search controller) and the v1 screenshots.
- [x] `tests/e2e/screenshots.mjs --final`: added an interaction audit set (`audit/ux-*.png`, light): indexing
      progress, typing, filter syntax, pill popover, menus, large preview, select all, tag/rename/move/trash/dedupe
      /save flows, Home with tags and saved, keyboard focus, a 390 px phone window. Never fails the job.
- [x] CI screenshots run 50661415132 downloaded and reviewed (key shots kept in `docs/v2-audit/ux/`).
- [x] Report written, committed and pushed: `docs/v2-audit/ui-ux.md`.
- [x] Script fix: the interaction audit's cleanup also closes the large preview and the narrow slide-over
      (they covered the search field; the tag/rename/move/trash/save/dedupe steps timed out in run 50661415132).

Note for others: pushes to main share CI's concurrency group with workflow_dispatch runs, so any push cancels a
running screenshots job. Dispatch after your push, and check that nobody else pushed in the ~25 minutes it takes.

2026-12-20 18:11 UTC: dispatched CI run 50661415132 on the temporary branch `ci-audit-shots` (= main at eb7ed5b, all
three audit sets: design `a-*`, interaction `ux-*`, first-impression `delight-*`), so pushes to main cannot cancel it.
Others can fetch it with `gh run download 50661415132 -n screenshots`. The branch was deleted after the run.
