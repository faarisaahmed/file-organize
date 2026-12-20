# V2 – UI critic (interaction and usability): progress

Task: audit the shared UI (site/app/ui) for interaction and usability; no product code changes. Report:
`docs/v2-audit/ui-ux.md`.

- [x] Read the UI code (views, actions, keys, store, search controller) and the v1 screenshots.
- [x] `tests/e2e/screenshots.mjs --final`: added an interaction audit set (`audit/ux-*.png`, light): indexing
      progress, typing, filter syntax, pill popover, menus, large preview, select all, tag/rename/move/trash/dedupe
      /save flows, Home with tags and saved, keyboard focus, a 390 px phone window. Never fails the job.
- [ ] CI screenshots run downloaded and reviewed.
- [ ] Report written, committed and pushed.

Note for others: pushes to main share CI's concurrency group with workflow_dispatch runs, so any push cancels a
running screenshots job. Dispatch after your push, and check that nobody else pushed in the ~25 minutes it takes.
