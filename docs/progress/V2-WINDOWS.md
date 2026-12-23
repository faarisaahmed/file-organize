# V2 WINDOWS: the browser app on Windows, in Chrome and Edge

Measured on GitHub's `windows-latest` with Playwright's Chromium 143 and the installed Edge 159 and Google Chrome 159. No physical
Windows PC was used.

## What a browser does with Windows folders (`tests/windows/facts.spec.mjs`)
- **Refused**: the user folder, Desktop, Documents, Downloads, AppData, whole drives, C:\Users, Windows, Program Files, ProgramData.
  Open as they are: Pictures, Music, Videos, OneDrive, any folder inside Documents.
- **Never listed**: desktop.ini, Thumbs.db, reserved names (CON, nul.txt), names that end in a dot or space, .lnk/.url/.scf, names
  that start or end with `~`, short names with a `~`. Listed: $RECYCLE.BIN, System Volume Information, NTUSER.DAT.
- **Junctions** look like plain folders: the same file can be seen twice, a loop has no end.
- **Online-only files** (OneDrive) show size and date without a download and give no sign that they are online only. Reading downloads.
- **Paths**: files past 259 and folders past about 247 characters cannot be made or listed.
- **`move()`** replaces an existing file without a word, refuses a file that is open elsewhere, and gives **every** moved or renamed file
  today's modified date and the mark "downloaded from the internet" (Zone.Identifier), whatever its extension.
- **Installing** works in all three. `beforeinstallprompt` fires and the manifest has no installability error.

## Done
- **Names** (`core/naming`, both ports, vectors): a `windows` parameter. Every name Sift suggests, renames to, creates or restores is valid
  on Windows; the preview says what was changed and why. Names on a Mac are as before.
- **Paths**: the room in a folder is measured with Sift's own empty files; a name is shortened to fit, or skipped with the reason. A file
  so deep that no temp name fits beside it goes through `_Sift Trash/`.
- **Organizing** (`engine/web/organize`): a file open in another program is left alone and the others go on; two "copies" that are one file
  behind a link are never trashed; after a crash, files the browser has dated now are recognised at Sift's own journaled places by
  size and "not older than the change" (before, such a file was marked failed while it sat at a hidden temp name).
- **Dates**: the preview and the rename box say that the browser changes the modified date and adds the download mark.
- **Reading** (`engine/web/fs.js`, `core/exclusions`): system entries left out, loops stop, OneDrive (and similar) folders start by name only
  with "Read them too", folders that could not be opened are named in a banner.
- **Words and keys**: Ctrl, Del, Start menu, Sift Trash, Quick view; AltGr counts as typing; Alt+Space is left to Windows. Segoe UI.
- **High contrast**: `ui/css/contrast.css`.
- **Installing**: complete manifest, "Install Sift" in Settings > About and as a search command, only where the browser offers it.
- **Chrome and Edge 159, on every system**: after "delete everything" the app stayed without cross-origin isolation. These browsers keep one
  copy of the tab's sessionStorage for the isolated page and one for the page before it, so the old reload guard came back. A finished
  first install now always gets its reload, at most three per tab (`boot.js`).
- **Virus scanners**: Sift waits when one holds a file or Sift's own journal file for a moment.

## Tests
- `.github/workflows/windows.yml` (by hand and weekly): `unit`, `disk`, `web`, `web-e2e`, `facts` (only by hand).
- `tests/windows/disk.spec.mjs` works on a real NTFS disk. `desktop.spec.mjs` answers the real Windows folder dialog and the browser's
  questions through UI Automation, and opens the installed window.
- Headless Edge and Chrome never answer the question for write access. There, changing files is tested in a window only: one rename and its undo.
  Everything else that changes a real disk runs in Chromium.

## Runs on real Windows
- **51210463156** (e9b611d): every job green. unit: 191 JavaScript tests, 583 Python vectors. disk: Chromium 10 passed; Edge and Chrome 5
  passed, 5 left out (see above). web: Chromium 653 passed, 5 of them only on the second try, 4 skipped; Edge 566 passed (ui, engine,
  organize). web-e2e: 3 passed in each of Chromium, Edge and Chrome.
- Pictures: artifacts `windows-screens-chromium`, `-msedge`, `-chrome` of that run (kept 30 days).
- Measurements: 51209386784 (`facts`, all three browsers).

## Limits
- The modified date and the download mark cannot be avoided from a page. Undo does not bring the date back. Office may open such a file
  in Protected View.
- Hidden, protected and too deep files cannot be found, and Sift cannot list the ones the browser hides without a sign.
- Three groups of Python vectors (dates before 1970, old summer times, the generator) fail on Windows and are left out. They
  concern a native program only; the browser uses the JavaScript twin.
