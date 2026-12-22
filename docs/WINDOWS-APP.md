# Sift for Windows: plan and state

A native Windows program with the same interface, search and privacy promise as the Mac app. It runs the same Python engine
(`mac/sift`) with a small Windows layer (`mac/sift/win`). Branch: `windows-app`. The state of each step is at the end.

## 1. Decisions

| Topic | Decision | Why |
|---|---|---|
| Engine | The Mac engine, not a second one. Windows code lives in `mac/sift/win/` | One search, one index format, one UI |
| Platform layer | `sift/win/hook.py`, an import hook that is installed only on Windows. It (a) swaps whole Mac-only modules for their Windows twin (`shell.native`, `shell.window`, `shell.single_instance`, `media.vision`, `formats.textutil`, `pipeline.sandbox_exec`) and (b) gives the other `sift.*` modules an `os` whose paths use `/` | Mac modules run unchanged. Few edits in files that other branches are changing |
| Paths inside Sift | `C:/Users/me/Documents/a.txt` in the index, native form at the edge (shell calls, screen) | The shared core, vectors and SQL all split on `/` |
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
- **Merges.** `code-folders` changes `pipeline/{scan,roots,reconcile,watch}.py`; edits there stay at a few lines.

## 3. The sandbox, honestly

Each reader process (documents, photos, speech, video, thumbnails) runs with:

- an **AppContainer token without capabilities**: Windows refuses every network connection, and every file that does not name this
  container in its permissions. That leaves the program's own folder (read), the helpers' folder (read) and one temp folder;
- the file to read arrives as an already open, **read-only handle**: a hijacked reader cannot open a second file of yours;
- a **job object**: ends with Sift, limited memory and number of processes, no clipboard or desktop access.

This is stricter than the Mac's profile, which only denies the network. It is not a virtual machine: a bug in the Windows kernel
could still be used to get out, and the reader can fill its temp folder. If the container cannot be made, the lane runs without it and
Settings > Privacy says "off", as on the Mac.

## 4. Steps

1. Platform layer; the server starts and indexes on Windows.
2. Search end to end: documents, code, text in photos.
3. Window.
4. Organize, Recycle Bin, undo.
5. Speech, video text, photo labels.
6. Installer, uninstall, no-network check.

## 5. What Windows cannot do, or does differently

- No Quick Look: Space opens Sift's own viewer (as in the browser).
- No Apple Vision: labels come from TinyCLIP, a helper to download.
- Spotlight's importers are gone: `.pages` files are found by name and preview, DjVu, HWP and WordPerfect files by name.
- Office thumbnails: only when the file carries a preview picture.
