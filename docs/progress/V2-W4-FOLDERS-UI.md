# W4-FOLDERS-UI: browsing and organizing folders in the interface

Builds on the engine methods of `V2-W4-FOLDERS-ENGINE.md` (`browseFolder`, `folderFiles`, `suggestDestinations`, `createFolder`, plans
`newFolder` and `sort`, setting `organize.rules`). No new capability flags: browsing is there when the engine has `browseFolder`; what
changes files follows `organize` and `moveFiles`.

## How it works

- **A folder is a search.** The folder view is the query that is exactly one folder filter (`in:/Users/u/Docs`, the engine's own
  `listing.query`), shown as the pill "In Docs". So the one search field stays the centre: typed words search inside that folder,
  removing the pill searches everywhere, and Back, reload and saved searches work as before. A saved search of a folder opens it.
- `store.folder` = `{rootId, rel, name, query, deep, listing}` while the query contains that filter. The search controller
  (`views/preview/_search.js`) has `openFolder(place, {keep, query, push})`, `setFolderDeep(on)`, `folderOpen()`, `refreshFolder()`. While the
  folder itself is open the rows come from `folderFiles` in the shape of a search result with a `folder` mark (pages of 100, at most
  20,000 rows); changes on the disk are applied in place, without the "new matches" pill.
- `views/folders.js`: path bar (enclosing folder, crumbs, "This folder | All inside", New folder, more), folder status with its action,
  subfolder tiles in `#results-lead` (inside the results' scroller: 60 first, then 200 at a time; pictures are read for tiles in view, two
  folders at a time), empty states, the New folder popover, drop targets. Keys: Mod+Up, N; arrows go field -> folders -> files.
- `views/folders/_tree.js`: ARIA tree for the sidebar and the destination picker. One level per call, 100 rows of a level with "Show more".
- `views/folders/_drag.js`: files dropped on a tree row, a tile or a crumb become a normal move plan. It runs at once only when there is
  nothing to decide (`isCleanMove`: no renamed or skipped file, no warning, at most 1,000 files), with Undo in the toast. Everything else,
  and a refused browser permission, opens the usual preview.
- `views/folders/_pick.js`: suggested folders with their reason, tree, New folder. Used by the Move sheet (on the Mac with "Other folder…"
  for the system's dialog) and by the rule editor.
- `views/folders/_rules.js`: sheet `rules`. Rules never run by themselves: Preview plans them all and the Organize sheet shows every move.
- FakeEngine (`tests/web/lib.mjs`) has the folder methods through `engine/demo-folders.js`.

## Tests

`tests/web/ui/folders.test.mjs` (Node: decisions, words, controller), `tests/web/ui/folders.spec.mjs` (Playwright, in CI),
screenshots: `gh workflow run ci.yml --ref main -f sets=folders -f shots_only=true`.

## State (2026-12-23)

Done. On 86590f3 (dispatch 51282826822) the Playwright suite, web-e2e, the network audit, lint, build and the Node tests pass; the
screenshots (dispatch 51288202754) were looked at in light and dark. Push runs often ended without a result that day, because GitHub had
no free macOS runner: the Python tests were run locally with CI's command (1853 passed).

- An auto-sort rule leaves files alone that are already in a folder below its destination. With the added folder itself as the
  destination only loose files move, and the editor says so; the starters therefore begin with Pictures, Documents or Archive when there is one.
- Left as is: the preview of a sort shows a general icon for files that are not in the list on screen (plan items carry no kind).
