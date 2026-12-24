# Sift for Windows: plan and state

A native Windows program with the same interface, search and privacy promise as the Mac app. It runs the same Python engine
(`mac/sift`) with a small Windows layer (`mac/sift/win`). Branch: `windows-app`. Section 4 has the state of each step.

## 1. Decisions

| Topic | Decision | Why |
|---|---|---|
| Engine | The Mac engine, not a second one. Windows code lives in `mac/sift/win/` | One search, one index format, one UI |
| Platform layer | `sift/win/hook.py`, an import hook that is installed only on Windows. It (a) swaps whole Mac-only modules for their Windows twin (`shell.native`, `shell.window`, `shell.single_instance`, `media.vision`, `formats.textutil`, `pipeline.sandbox_exec`) and (b) gives the other `sift.*` modules an `os` whose paths use `/` | Mac modules run unchanged. Few edits in files that other branches are changing |
| Paths inside Sift | `/C:/Users/me/Documents/a.txt` in the index, native form at the edge (shell calls, screen) | The shared core, vectors and SQL all split on `/` |
| `os` for Windows | `sift/win/wos.py`: long paths (`\\?\`), binary mode, `pread`, sharing that never blocks other programs, a 63-bit file id, junctions count as links, online-only files count as "dataless" | One place for every file-system difference |
| Text in photos | PP-OCRv5 (the browser's model) through onnxruntime, shipped in the installer (13 MB) | Same result on every PC. Windows.Media.Ocr depends on installed language packs and is weak on tilted photos |
| Documents | Python readers for `.doc`, `.ppt`, `.rtf`, `.webarchive`, `.mobi`, Word 2003 XML; `tarfile` and Windows' own `tar.exe` for archives | No Office needed |
| Speech | whisper.cpp (the Mac's model and code, CPU build) | Same transcripts, same model file |
| Photo labels | TinyCLIP through onnxruntime, a download with consent | As in the browser |
| Audio and video | An LGPL ffmpeg inside the installer, pinned by hash | A Windows user has no Homebrew |
| Untrusted files | Every reader runs in an AppContainer inside a job object. Sift opens the file and hands over a read-only handle | See section 3 |
| Window | pywebview with WebView2; without WebView2 the default browser opens and Sift says why | WebView2 is part of Windows 11 and nearly every Windows 10 |
| Data | `%LOCALAPPDATA%\Sift`, access for the user and SYSTEM only | |
| Delivery | PyInstaller folder + Inno Setup, per user, no admin rights, x64 | |

## 2. Risks

- **No Windows PC here.** Everything is tested on GitHub's Windows Server runners. Section 5 lists what needs a real PC.
- **Not code-signed.** SmartScreen shows "Windows protected your PC" for a new unsigned installer. The download page must say so
  plainly and give the SHA-256. Sift never tells anyone to switch protection off.
- **Antivirus.** PyInstaller programs are sometimes flagged by mistake. A folder build (not one file) lowers the risk.
- **WebView2 is Edge.** It has its own background requests; Sift starts it with those switched off and a rule that only
  `127.0.0.1` resolves.
- **Merges.** A new use of `os` in the Mac engine can lack a Windows part and fail only when the line runs.
  `tests/win/test_win_platform.py` looks at every `os.…` the engine uses.

## 3. The sandbox, honestly

Each reader process (documents, photos, speech, video, thumbnails) runs with:

- an **AppContainer token without capabilities**: Windows refuses every network connection, and every file that does not name this
  container in its permissions. That leaves the program's own folder (read), the helpers' folder (read) and one temp folder;
- the file to read arrives as an already open, **read-only handle**: a hijacked reader cannot open a second file of yours;
- a **job object**: ends with Sift, limited memory and number of processes, no clipboard or desktop access.

This is stricter than the Mac's profile, which only denies the network. It is not a virtual machine: a bug in the Windows kernel
could still be used to get out, and the reader can fill its temp folder.

A reader proves at the start that it works inside. When it does not answer, it is asked a second time inside. Only when that fails as
well, or the container cannot be made, does this kind of file get read without the sandbox; Settings > Privacy then says "off", as on
the Mac. The build stops when one of the five readers of the finished program does not work in the sandbox (`tools/win_build.py check`),
and on both test systems all five are "on".

## 4. State

| Step | State on GitHub's Windows Server 2022 and 2025 |
|---|---|
| Server, index, watching folders | works |
| Search in documents, code, text in photos and scans; code folders follow their `.gitignore` | works |
| Window: light, dark, small screens, one instance, keys, menu | works |
| Closing the window while files are being read hides it; shutdown, sign-out and Task Manager end Sift at once and in order | works (tested with the messages Windows sends, not with a real shutdown) |
| Clicking the icon next to the clock; dragging files in; the folder dialog | built, not tested by a machine or a person |
| A drive that is ejected: Sift lets go of it, and watches it again when it is back | works with a virtual disk |
| Rename, move, Recycle Bin, undo | works |
| Speech, text in videos, search by meaning, photo search | works, after the helpers are downloaded (one switch, 263 MB) |
| Installer, uninstaller (keeps the data unless told otherwise), no connection without a click | works |
| Release, signature, updates | not begun. There is no automatic update; a newer installer installs over the old one |

The installer is 106 MB, the installed program 350 MB. On those machines the first start shows the welcome page after 4 to 14 seconds,
later starts after about 2 to 3 seconds. Each run of the workflow `windows-app` keeps the installer, the logs and the pictures of every
step (artifacts `Sift-Setup-x64` and `windows-app-installed-…`, 14 days).

"No connection" is measured by listing the open connections of Sift and its web view about twice a second while the program is used
with the helpers switched off. A connection shorter than that could be missed; the web view's own services are switched off by its start
arguments, which the test reads back from the running process.

Without WebView2, Sift says so, then opens in the default browser.

Words that differ from the Mac's are in one place for the page (`site/app/ui/words.js`) and one for the engine (`mac/sift/words.py`).

## 5. What Windows cannot do, or does differently

- No Quick Look: Space opens Sift's own viewer (as in the browser).
- "Open with…" in the file menu shows Windows' own dialog, for one file at a time. A list inside Sift would mean calling the shell's COM
  objects by hand, so there is no submenu and no "Always use". The dialog does not change the default app.
- No Apple Vision: labels and photo search come from TinyCLIP, a helper to download with one click. Without it photos are found by name,
  date, place and the text on them.
- Spotlight's importers are gone: `.pages` files are found by name and preview; DjVu, HWP and WordPerfect files by name.
- Office thumbnails: only when the file carries a preview picture. Sift does not start Windows' preview handlers: they are other
  programs' code and may fetch what a document links to.
- Documents, Pictures and the other standard folders are asked from Windows, so they are right when OneDrive has moved them.
- New names are ones Windows takes. The preview shows the changed name with the reason, in the words of the browser version. A file whose
  name already ends in a dot or a space (Windows' own programs read another name there) is listed, renamed and moved, but not opened and
  not put into the Recycle Bin; Sift says why.
- The installer uses its own folder. With `/DIR=` it refuses a folder that holds other files, and an update deletes exactly the files on
  the old version's list (`sift-files.txt`), never a whole folder.
- Files that are only online in OneDrive are found by name. Sift checks the file's attributes first and never opens them.

## 6. Tests and measurements

Workflow `.github/workflows/windows-app.yml`, by hand or by a push to this branch. Its parts:

| Job | What it proves |
|---|---|
| `unit` | the shared Python tests plus `tests/win` (paths, Recycle Bin, sandbox, watcher, access rights). `tests/py/win_tests.py` lists every test that only makes sense on a Mac, each with its reason |
| `e2e` | the real server on a real folder: every fixture found by its content, speech, photo search, rename and undo, Recycle Bin and undo, thumbnails, listens on 127.0.0.1 only; with the helpers, downloaded as a click does it |
| `build`, `installed` | the installer; then on fresh Windows Server 2022 and 2025: install without admin rights, the same end-to-end tests, the real window used with keys, screenshots, no connection to another computer, dark mode, no WebView2, uninstall, install again |
| `measure` (by hand only) | search speed on an invented library of 25,000 files; text readers compared |

### Text in pictures: PP-OCRv5 or Windows' own reader

`tests/win/ocr_compare.py`, GitHub's Windows Server 2025 (4 virtual cores), words found of words shown:

| Picture | PP-OCRv5 | Windows.Media.Ocr |
|---|---|---|
| photos and screenshots of the fixtures (4) | 47 of 47 | 47 of 47 |
| plain page; tilted 12 and 30 degrees; white on a colour | 76 of 76 | 76 of 76 |
| on its side, upside down | 38 of 38 | 0 of 38 |
| dark and noisy | 19 of 19 | 0 of 19 |
| handwriting font | 19 of 19 | 6 of 19 |
| 13 px letters on a very large picture | 19 of 19 | 18 of 19 |
| German / Polish | 10 of 10 / 4 of 9 | 10 of 10 / 0 of 9 |
| time per picture | 0.3 to 1.4 s | 0.01 to 0.2 s |

Windows' reader is much faster but only knows the languages that are installed (here: English) and gives up on turned pictures. PP-OCRv5 stays.
Polish letters are its weak point.

### Search speed

`tools/bench_search.py`, 25,000 files, same machine: the median of every kind of query is between 0.5 and 20 ms, 95 of 100 are below 66 ms.

### What still needs a real Windows 10 or 11 PC

GitHub has only Windows Server. Not tested on a person's PC:

- any of it on a physical PC with a person in front of it;
- the SmartScreen warning and what antivirus programs say about the installer;
- OneDrive: online-only files, "Documents" moved by OneDrive (the attribute check is tested with made-up attributes only);
- several screens and screen scaling, a laptop's battery saver, sleep;
- dragging files into and out of the window with a mouse;
- a real USB stick (a virtual disk stands in for it) and network drives, which do not say when they are about to go;
- a real shutdown or sign-out with Sift at work;
- a first start on a slow disk, a library of 100,000 real files;
- Windows on ARM.

## 7. Build

On Windows, Python 3.10 and Inno Setup 6:

```
python -m pip install --no-deps --require-hashes -r requirements-win.lock.txt
python tools/win_build.py fetch icon app check installer
```

`fetch` gets FFmpeg, PP-OCRv5 and the photo model's word list, each from a pinned address and checked by SHA-256. The icon has one source,
`site/app/icons/icon-512.png`. The result is `build/win/Sift-Setup-<version>-x64.exe`.

The installer is **not code-signed**. Windows shows "Windows protected your PC" for it, because it does not know the maker. The download
page must say so before the click, give the SHA-256 of the file and say how to compare it (`Get-FileHash`). It must not tell anyone to
switch protection off. A certificate, or publishing through the Microsoft Store, would remove the warning.
