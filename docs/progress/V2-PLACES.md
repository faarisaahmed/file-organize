# PLACES: the standard folders in the sidebar

The section **Folders** stands directly under Home and Recents and starts with the folders people know from Finder. It builds on the
folder tree of `V2-W4-FOLDERS-UI.md`; there is no second list of folders.

## What is listed

- Order: Desktop, Documents, Downloads, Pictures, Movies (Windows: Videos), Music, then the other added folders as they were added.
  Each standard folder has its own line icon, a whole external drive that was added has a drive.
- **Mac app and Windows program**: a standard folder that is not in Sift is a muted row without a count. A click asks "Add Documents to
  Sift?"; Add goes the usual way (`addRoot`, with its question for very large folders) and opens the folder.
- **Three or more missing** (`MANY`): they stay together under one quiet last row, **More folders**, closed at first. A person with one
  added folder sees two rows, not five grey ones. With one or two missing they stand in their place.
- A standard folder **inside an added one** (the home folder was added) is that subfolder, and is not listed a second time below its
  parent. One that is left out of the added folder has no row.
- **Hide from sidebar** (right-click, Shift+F10) puts a row under More folders, where "Show in sidebar" brings it back. The setting is
  `ui.sidebarHidden`; the folder stays in Sift. When a folder is removed from Sift its entry goes too.
- **Browser**: added folders only, icon and order by the standard names.
- Collections shows four rows and "Show all" when there are more than five; the open one always has its row. The setting
  `ui.sidebarCollapsed` keeps `more-open` and `collections-all`; what people collapsed before stays as it was.

## Nothing is read before Add

`engineInfo().places` (`rpc/system.py`) has the paths. They come from the home folder's path and, for a link in the home folder, from the
link itself. No standard folder is opened or listed, so macOS has no reason to ask. Whether a folder exists is only found out by Add.

## Left out

- **iCloud Drive**: its folder has a permission of its own in macOS, and nobody could check here, with a real account, that no question
  appears. "Add folder" still takes it.
- **External drives that are not added**: the Mac engine hears nothing when a drive comes or goes, so the list would need polling, and
  disk images would stand in it.
- Tabs, copy and paste of files, network places, Applications.

## Code and tests

- `views/folders/_places.js`: which rows there are (pure), icons, the question. `_tree.js` has the option `layout` (rows of the first
  level, More folders); the destination picker does not use it. `reveal` also takes `{rootId, rel}` ("Show in Finder" for a folder).
- `tests/web/ui/places.test.mjs` (Node), `places.spec.mjs` (page), `folders-real.spec.mjs` with `tests/e2e/test_mac_folders.py` (the real
  Mac app with a home folder of its own), `tests/py/api/test_api_privacy.py`, `tests/win/test_win_platform.py`.
- Pictures: set `places`.
- Not covered by a test: the macOS question itself (CI machines answer it on their own).
