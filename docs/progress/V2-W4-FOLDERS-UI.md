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
- **Files that take long** (`All inside` at the top of a huge library): rows belong to a folder *and* its mode (`sameView`). After
  150 ms without them the controller sets `result` to null, and `renderLead()` shows the subfolders at once and "Loading 12,345
  files…" with placeholders below. The number of files and "This folder is empty" are only said by the folder's own rows. Changes that
  arrive meanwhile are read afterwards (`folderMissed`).
- Where the path bar is 460 px or narrower (a phone, a small window with the preview open) its menu has "Files in this folder" and
  "All files inside" instead of the control. Auto-sort is also an action of the search field (`>auto`).
- `views/folders/_tree.js`: ARIA tree for the sidebar and the destination picker. One level per call, 100 rows of a level with "Show more".
- `views/folders/_drag.js`: files dropped on a tree row, a tile or a crumb become a normal move plan. It runs at once only when there is
  nothing to decide (`isCleanMove`: no renamed or skipped file, no warning, at most 1,000 files), with Undo in the toast. Everything else,
  and a refused browser permission, opens the usual preview.
- `views/folders/_pick.js`: suggested folders with their reason, tree, New folder. Used by the Move sheet (on the Mac with "Other folder…"
  for the system's dialog) and by the rule editor.
- `views/folders/_rules.js`: sheet `rules`. Rules never run by themselves: Preview plans them all and the Organize sheet shows every move.
- FakeEngine (`tests/web/lib.mjs`) has the folder methods through `engine/demo-folders.js`.

## Tests

- `tests/web/ui/folders.test.mjs` (Node: decisions, words, controller), `tests/web/ui/folders.spec.mjs` (Playwright, in CI).
- `tests/web/ui/folders-real.spec.mjs`: the same flow through the page on the real engines, checked against the files themselves (tree, a
  drop, Undo, a new folder, a rule, Undo). The browser engine runs with the other specs; the Mac engine through
  `tests/e2e/test_mac_folders.py` (CI job mac-e2e; it opens a browser, so only with SIFT_PAGE_TEST=1).
- Screenshots: `gh workflow run ci.yml --ref main -f sets=folders -f shots_only=true`.

## State (2026-12-23)

Done, and a review's findings are fixed (c51fa0b, 26d45cf):

- the filter buttons count again when files leave the open folder (`refreshFolder` asks for the facets, without a flicker);
- a folder below the first 60 is drawn, shown and focused when it was just made or just left (`showTile` in `views/folders.js`);
- in the browser a rule stays in one added folder: the "Look in" picker follows "Move to", and a rule across two cannot be saved;
- a level of the tree that could not be read says "Couldn't open. Try again" and is read again when it is opened;
- found by the new page test: rows were built again on every refresh while Sift reads files, which could end a drag before it began.
  Rows that did not change now stay (`refreshFolder` keeps their objects).

Second review (16f22ce and the test fix after it; CI run 51338723856, all jobs green, web jobs on Linux, Mac jobs on Apple silicon):

- "This folder is empty" and the number of files no longer come from the rows of the folder or mode before; loading state (see above);
- further rows, refreshes and late answers are dropped when they belong to another mode of the same folder;
- both modes in the path bar's menu where the control has no room; Auto-sort as an action of the search field.

Notes:

- On Windows the browser gives a moved file today's date, so a drop there always opens the preview with that warning.
- An auto-sort rule leaves files alone that are already in a folder below its destination. With the added folder itself as the
  destination only loose files move, and the editor says so; the starters therefore begin with Pictures, Documents or Archive when there is one.
- Left as is: the preview of a sort shows a general icon for files that are not in the list on screen (plan items carry no kind).
- GitHub often has no free macOS runner (jobs end as "cancelled" after 15 minutes): `gh run rerun <id> --failed` until one is there.
