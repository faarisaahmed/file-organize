# Spike "shell": local server, native window, file access, security

Machine: macOS 13.5.2 (22G91), arm64, 8 cores / 16 GB. Python 3.10.13 (pyenv, **non-framework**, `Py_ENABLE_SHARED=1`), Node v24.18.0, clang 14.0.3 (CLT).
Everything below was run. The machine was busy with other spikes the whole time (load average 14-24 on 8 cores), so absolute timings are pessimistic; ratios are what matter.

## Verdict

Feasible, all five areas work. Use **Starlette + uvicorn** in a background thread, **pywebview 6.2.1** (WKWebView) on the main thread, SSE for progress, a cookie + header token scheme, and FSEvents-as-hint + stat-reconcile-as-truth for change detection.

## What to lift

| File | What it is |
|---|---|
| `sift_shell/security.py` | `Guard` ASGI middleware (Host / Origin / Sec-Fetch-Site / token / CSP), `Secrets` (one-time nonce, session, csrf) |
| `sift_shell/server.py` | `bind_localhost()`, `Hub` (thread -> SSE), `MediaResponse` (Range, 1 MiB chunks), id-only `/media/{id}`, `ServerThread` (bounded stop) |
| `sift_shell/paths.py` | app-data dirs, `umask 077`, 0700/0600 helpers, `open_private_db()` |
| `sift_shell/native.py` | open / reveal / Quick Look / thumbnails / Trash-with-undo-path / osascript folder picker / access probing |
| `sift_shell/single_instance.py` | flock + SIGUSR1 "come to front" |
| `sift_shell/watcher.py` | ignore rules, `scan()`, `quick_hash()`, `volume_info()`, `reconcile()` (tags follow files), `DirtyDirWatcher` |
| `run_demo.py` | launcher: startup order, window, browser fallback, all exit paths, CSP-safe JS eval + drag-drop, in-process Quick Look panel |
| `make_launcher.py` | builds `Sift.app` (compiled stub), `Sift (script).app`, `Sift.command` with CLT only |
| `tests/test_security.py` | 26 attack tests against the real server over a socket (stdlib only) |
| `tests/browser_check.mjs` + `tests/run_browser_check.py` | Playwright (Chromium + WebKit): screenshots, video seek, hostile-page attacks, DNS rebinding |
| `bench/bench_servers.py`, `bench/range_tuning.py`, `bench/bench_watch.py` | the measurements quoted here |
| `evidence/` | WKWebView snapshot + report, Playwright screenshots, raw benchmark output |

Run:

```
.venv/bin/python run_demo.py --index work/sample            # native window
.venv/bin/python run_demo.py --index work/sample --browser  # default browser fallback
.venv/bin/python tests/test_security.py                     # 26 tests, ~5 s
.venv/bin/python tests/run_browser_check.py                 # needs pw/ (see section 5)
.venv/bin/python make_launcher.py && open dist/Sift.app
```

## Packages (installed cleanly, pinned in `requirements.txt`, re-verified in a fresh venv: 19 packages, 60 MB, security tests pass)

```
starlette==1.7.0   uvicorn==0.54.0   pywebview==6.2.1   watchdog==6.0.0   Send2Trash==2.2.0
anyio==4.16.0  h11==0.16.0  click==8.5.1  idna==3.22  exceptiongroup==1.3.2  typing_extensions==4.16.0
bottle==0.13.5  proxy_tools==0.1.0                      (pywebview deps; bottle is not started by us)
pyobjc-core==12.2.2  pyobjc-framework-Cocoa==12.2.2  pyobjc-framework-Quartz==12.2.2
pyobjc-framework-Security==12.2.2  pyobjc-framework-UniformTypeIdentifiers==12.2.2  pyobjc-framework-WebKit==12.2.2
```

No `websockets`, no `httptools`/`uvloop`, no `sse-starlette`, no FastAPI/pydantic needed. Node side (dev only): `playwright@1.57.0`.

**Pitfall: `python3` is not always 3.10.13.** pyenv picks it from `~/.python-version`, so it is 3.10.13 under `$HOME` (including the project dir) but **3.11.7** elsewhere (e.g. `/private/tmp`, and cwd `/` when Finder launches an app). Create the venv with `~/.pyenv/versions/3.10.13/bin/python3 -m venv` and always start the app through the venv's absolute interpreter path.

---

## 1. Server: Starlette + uvicorn

Same mini-app (JSON, Range file, SSE) in each stack, `bench/bench_servers.py`, load average ~20:

| stack | import ms | cold start to first response ms | RSS idle MB | JSON req/s (1 conn) | 200 MB download MB/s | 1 MiB Range ms | SSE first event ms | SIGTERM exit ms |
|---|---|---|---|---|---|---|---|---|
| Starlette + uvicorn (default) | 377 | 891 | 30.7 | 124 | **17** | 85.7 | 9 | 196 |
| Starlette + uvicorn, **1 MiB chunks** | 377 | 568 | 30.7 | 174 | **303** | 22.0 | 10 | 195 |
| FastAPI + uvicorn | 2335 | 2532 | 43.8 | 54 | 11 | 119.7 | 12 | 184 |
| Flask + waitress | 629 | 1170 | 31.3 | 216 | 247 | 11.8 | 2 | 17 |
| stdlib ThreadingHTTPServer | 139 | 327 | 17.6 | 431 | 470 | 7.1 | 1 | 5 |

All four returned correct 206 / suffix-range / 416 and delivered 20/20 SSE events with JSON served concurrently.

Why Starlette + uvicorn:
- `FileResponse` implements Range, multi-range, `If-Range`, ETag, 416 itself (tested: `test_33_range_requests`). stdlib needs ~25 lines of hand-written Range parsing in a security-sensitive endpoint.
- SSE is an async generator; a long-lived stream costs no thread. waitress pins one worker thread per SSE stream and per in-flight video request.
- One pure-ASGI middleware wraps every route, so no endpoint can be left unprotected.
- `uvicorn.Server.run(sockets=[sock])` accepts a pre-bound socket (no port race) and `should_exit = True` stops it from another thread.
- FastAPI adds pydantic (+13 MB RSS, 6x import time) and this version pulls in `opentelemetry-api`; nothing in a private single-user UI API needs it.
- Flask + waitress is a legitimate runner-up (faster file streaming out of the box). Not chosen because of thread-per-stream SSE.

**Must-do: raise `FileResponse.chunk_size`.** Starlette's default 64 KiB chunk costs a thread hop per chunk. `bench/range_tuning.py`: default 15-21 MB/s and 22-74 ms per 1 MiB Range; with `chunk_size = 1 MiB` 297-532 MB/s and 8-11.5 ms. `MediaResponse` in `server.py` does this.

SSE over WebSocket: SSE needs no extra package, `EventSource` reconnects by itself and sends the cookie; uvicorn is started with `ws="none"`, so there is no WebSocket surface to secure (an upgrade attempt is not answered with 101: `test_16`).

Other server pitfalls hit:
- **Starlette 1.x removed `on_startup=`** (`TypeError`); use `lifespan=`.
- uvicorn's graceful shutdown waits for open responses. Send the SSE streams a "bye" event *before* `should_exit` (shutdown went from 2313 ms to 259-267 ms with an open SSE stream), and set `timeout_graceful_shutdown=2` as the bound for half-played videos.
- `access_log=False`: the access log would record the bootstrap URL.
- Install signal handlers before anything slow; a SIGTERM that lands before they exist kills the process with exit -15 (seen in the test suite until fixed). Harmless for data (flock auto-releases, WAL is crash-safe) but not "clean".

## 2. Native window: pywebview on pyenv Python works

**Verified: a real WKWebView window opens with the non-framework pyenv build.** Evidence in `evidence/wkwebview-report.json` and `evidence/wkwebview-window.png` (an in-process `WKWebView.takeSnapshot`, no Screen Recording permission needed): view hierarchy `WebKitHost` (WKWebView subclass) in an `NSWindow`, page JS ran, 7 files listed through the secured API, SSE connected, cookie invisible to JS, `eval` blocked by CSP, an H.264 video played and seeked to 15 s through the cookie-authenticated Range endpoint (2 Range requests server-side, 0 rejects).

Measured: server startup 27-163 ms; GUI loop start -> page loaded 811-1509 ms; shutdown 111-332 ms.

| Capability | Result |
|---|---|
| Folder picker | `window.create_file_dialog(webview.FileDialog.FOLDER)` from a worker thread: an `NSOpenPanel` (dirs only) appeared and returned `None` on cancel. Browser mode: `osascript -e 'POSIX path of (choose folder ...)'` (`native.pick_folder_osascript`, not exercised interactively). |
| Drag and drop with real paths | **Works, but not the documented way** (see pitfall 1). Verified with a synthetic `NSDraggingInfo` driving WKWebView's real drag entry points: the page got a `drop` event (names only) and Python got the real folder path and file path. A physical Finder drag was not possible in this headless run: do one manual check. |
| Open in default app | `open <path>`: rc 0, 157-203 ms. |
| Reveal in Finder | `open -R <path>`: rc 0, 181-315 ms. |
| Quick Look | (a) `qlmanage -p <path>` as a child process: works, also in browser mode. (b) in-process `QLPreviewPanel` (Quartz, already installed with pywebview): visible with the right item, 660-909 ms warm, 6.7 s the first time ever. Prefer (b) in the native window: it is the Finder-style panel and belongs to our app. |
| Thumbnails for any Quick Look type | `qlmanage -t -s 256 -o dir file`: 117-969 ms per call, **18-24 ms per file when batched** (20 files per process). Worked for png, mp4, pdf, m4a, svg, txt, html. |
| Trash | `NSFileManager.trashItemAtURL_resultingItemURL_error_` (pyobjc): 153-175 ms, **returns the path inside the Trash**, which undo needs: a second `dup.txt` was renamed `dup.txt 18-21-47-201.txt` in the Trash. Moving it back from that path restored the file. `send2trash` works (1-8 ms) but returns nothing, so keep it only as the fallback. |
| Clean shutdown | Red button, Cmd-Q, SIGINT, SIGTERM, `POST /api/quit` all ran the full cleanup (indexer joined, WAL truncated to 0 bytes, lock released, no non-daemon threads left). See pitfall 2. |
| Single instance | Second launch: exit code 3 after 1.1-1.8 s (interpreter start + imports under load; take the lock before importing the server stack to cut this), first instance logged "raising the existing window". No token on disk. |
| Browser fallback | With `import webview` forced to fail: logged the fallback, opened a `http://127.0.0.1:<port>/?t=<nonce>` URL, second launch made the first open a fresh one-time URL, `POST /api/quit` exited with code 0. Rendering in a real browser verified with Playwright Chromium and WebKit. |

### pywebview pitfalls (all hit, all worked around in `run_demo.py`)

1. **`window.evaluate_js()`, `window.dom` and DOM event handlers are incompatible with a strict CSP.** pywebview wraps every script in JS `eval("...")`; with `script-src 'self'` it raises `EvalError: Refused to evaluate a string as JavaScript because 'unsafe-eval' is not an allowed source`. The documented drag-and-drop recipe (`window.dom.document.events.drop += ...` then `pywebviewFullPath`) is built on it and fails. Do not add `'unsafe-eval'`. Instead:
   - Python -> page: use SSE. For tests, `BrowserView.instances[window.uid].evaluate_js("JSON.stringify(expr)", True)` calls `WKWebView.evaluateJavaScript` directly, which is exempt from page CSP (`js()` helper).
   - Drag-drop: set `webview.dom._dnd_state["num_listeners"] = 1` so pywebview's native `performDragOperation_` records dropped file URLs; the page's own `drop` handler POSTs `/api/dropped` with no paths; the server drains `_dnd_state["paths"]`. The page never supplies a path. This uses a private attribute: pin `pywebview==6.2.1` and keep the self-test.
   - Do not use `js_api`: everything goes over HTTP, which the Guard already protects.
2. **Cmd-Q, the Quit menu item and Ctrl-C never return from `webview.start()`.** They end in `NSApp.terminate_()` -> C `exit()`; `finally:` and `atexit` do not run (first SIGINT test exited in 66 ms with no cleanup). The one hook that fires on every path is `window.events.closing`; put the cleanup there and keep `finally` as a backstop.
3. Python `signal.signal` handlers do not run while the main thread sits in the Cocoa run loop. Use `PyObjCTools.MachSignals.signal(SIGTERM/SIGUSR1, ...)`. SIGTERM -> exit took 179 ms.
4. A non-daemon helper thread (pywebview runs `webview.start(func)` in one) keeps the process alive after the window is gone if it is sleeping; wait on `window.events.closed` instead of `time.sleep`. An exception in that thread also strands the window, so wrap it in `try/finally: window.destroy()`.
5. `private_mode=True` (default) does not use a non-persistent store: it uses the default data store and clears it at the next start. WebKit writes to `~/Library/WebKit/<id>/` and `~/Library/Caches/<id>/WebKit/` (`<id>` = bundle id, or `python` when unbundled).
6. Harmless stderr noise on every launch: `+[CATransaction synchronize] called within transaction`.

### Two privacy leaks found on disk and closed

- **WebKit's NetworkCache stored a user file.** With `Cache-Control: private, max-age=0, must-revalidate` on `/media`, a record containing the response to `/media/3` appeared under `~/Library/Caches/local.sift.app/WebKit/NetworkCache/`. With **`Cache-Control: no-store`** on media (and everything else) the cache holds only its salt file; video play and seek still work. Apply the same to thumbnails.
- **"Resume" state.** A bundled app wrote `~/Library/Saved Application State/local.sift.app.savedState/` (window metadata). `window.setRestorable_(False)` alone did not stop it; `NSUserDefaults.standardUserDefaults().registerDefaults_({"ApplePersistenceIgnoreState": True, "NSQuitAlwaysKeepsWindows": False})` before the app starts did (in-memory only, nothing written).

### Double-clickable launcher (no full Xcode)

`make_launcher.py` builds three, all tested:

| Launcher | Identity while running | Notes |
|---|---|---|
| **`Sift.app`, compiled stub (recommended)** | `NSRunningApplication.localizedName = "Sift"`, `NSBundle.mainBundle().bundleIdentifier() = "local.sift.app"`, `sys.prefix` = the venv | 52 KB C stub, `clang` from CLT, `dlopen(libpython3.10.dylib)` + `Py_BytesMain` with `argv[0]` = venv python (activates the venv through `pyvenv.cfg`). Ad-hoc signed with `codesign -s -`. Launched through LaunchServices (`open`), rendered and played video. Needs a shared-library or framework Python: this pyenv build qualifies. |
| `Sift (script).app` | name "Sift", **bundle id `None`** (the process image is python) | Shell script that `exec`s the venv python. Fallback if clang or libpython is missing. |
| `Sift.command` | Terminal | Simplest; a Terminal window stays open. |

Without a bundle the Dock and menu bar say "python" (`lsappinfo`: `LSDisplayName="python"`). Paths are baked into the stub: re-run `make_launcher.py` if the project moves. No icon was made (add `Contents/Resources/Sift.icns` + `CFBundleIconFile`).

### macOS privacy (TCC) - NOT measured

I did not touch `~/Documents`, `~/Desktop`, `~/Downloads` or the Photos library: the first access puts a consent dialog on the user's screen and records a permanent decision, which a spike must not do. What follows is expected Ventura behaviour, to be confirmed once by hand with the real app:

- First read of Desktop, Documents, Downloads, a removable volume, a network volume, or a third-party cloud folder under `~/Library/CloudStorage` shows one prompt per location: "Sift would like to access files in your Documents folder". The read call **blocks** until answered. `~/Pictures`, `~/Movies`, `~/Music` themselves do not prompt.
- Denial surfaces as `PermissionError` with **`errno.EPERM`** ("Operation not permitted"), distinct from POSIX `EACCES`. `native.probe_access()` maps this to `tcc_denied` / `posix_denied` / `missing` / `not_a_directory` (the last three verified; `tcc_denied` is by construction only).
- Who gets named in the prompt depends on the launcher. Compiled-stub `Sift.app`: expected "Sift", granted per bundle id + ad-hoc signature, so **rebuilding the stub makes macOS ask again**. Script app or `.command`: expected `python3.10` or Terminal, a grant shared with everything else run by that interpreter. This is the main reason to ship the stub.
- `Info.plist` carries `NSDocumentsFolderUsageDescription`, `NSDesktopFolderUsageDescription`, `NSDownloadsFolderUsageDescription`, `NSRemovableVolumesUsageDescription`, `NSNetworkVolumesUsageDescription` (text shown in the prompt).
- Graceful handling: never scan at startup before the user picked a folder; probe right after the pick, on a worker thread, so the prompt has context; on `tcc_denied` keep the folder listed as "needs permission" with a button that opens `x-apple.systempreferences:com.apple.preference.security?Privacy_FilesAndFolders`; on `EPERM` mid-scan skip the directory and continue (`scan()` does). macOS does not re-prompt after a denial. Offer Full Disk Access (`?Privacy_AllFiles`) only as an optional shortcut.
- Photos: the scanner treats `*.photoslibrary` as one opaque item and never descends. Reading inside it needs its own Photos permission; indexing it properly means PhotoKit (`pyobjc-framework-Photos`, not installed) or asking the user to export.
- iCloud "optimised storage" placeholders: reading one downloads it. Check `st_flags & 0x40000000` (SF_DATALESS) and index name/metadata only. Not tested here.

## 3. Security

Three per-launch secrets, in memory only: a **one-time nonce** (60 s, the only secret ever in a URL), a **session** secret in an `HttpOnly; SameSite=Strict` cookie named `sift_<port>`, and a **csrf** secret templated into `<meta>` and sent as `X-Sift-Token`. Cookies are needed because `<img>`, `<video>` and `EventSource` cannot send headers.

`Guard` checks, in order, for every request: `Host == 127.0.0.1:<port>` (not `localhost`); `Origin`, if present, equals our origin; `Sec-Fetch-Site`, if present, is `same-origin` or `none`; no `OPTIONS` (no CORS, ever), only GET/HEAD/POST; session cookie (constant-time compare), or the nonce on `GET /?t=`; `/api/*` additionally needs the csrf header (except the read-only SSE stream) and POST must be `application/json`. Rejections return a bare `403 forbidden` with no hint of which check failed.

Proof:
- `tests/test_security.py`: **26 tests pass** (hand-built requests over a socket). Covers: no token on `/`, API, media, static, SSE -> 403; wrong/one-time/foreign-host nonce; right secret under the wrong cookie name; token in query string not accepted; 9 foreign `Host` values x 4 paths with *valid* credentials -> 403; missing/duplicate `Host`; 9 foreign `Origin` values x 4 requests with valid credentials -> 403, and the app keeps running after cross-origin `POST /api/quit`; `Sec-Fetch-Site: cross-site|same-site` -> 403; preflight -> 403 and no `Access-Control-*` header anywhere; form-encoded and `text/plain` POST; PUT/DELETE/PATCH/TRACE/CONNECT; 26 traversal spellings against `/media` and `/static`; an indexed file swapped for a symlink to `/etc/passwd` -> 404; Range semantics; hostile `.html`/`.svg`; CSP contents; 0700/0600 on the data dir, db, `-wal`, `-shm`, lock; listening socket is exactly `127.0.0.1:<port>` (LAN address and `::1` refuse); secrets absent from argv and from the log; single instance; clean exit.
- `tests/browser_check.mjs` in real Chromium 143 and WebKit 26: a hostile page in the **same browser profile** (so the cookie is in the jar) tried credentialed `fetch` (cors and no-cors), a forged-header fetch, form-style and JSON POST to `/api/quit`, `<img>`, `<video>`, `<script>`, `<iframe>`, `EventSource`. From a cross-site origin and from **another port on 127.0.0.1** (same-site, so `SameSite=Strict` does not help and the cookie is sent): every attempt failed, the server stayed up, rejects were counted as `origin` and `fetch-site`. DNS rebinding simulated in Chromium (`rebind.attacker.test` -> 127.0.0.1): `403 forbidden`. The app page made zero requests to any other origin.

Design points worth keeping:
- **Media by integer id only.** `/media/{file_id:int}` looks the path up in the index; no client string is ever joined into a path. It re-`stat`s with `follow_symlinks=False` and requires a regular file. Same rule for open/reveal/trash/Quick Look endpoints.
- **User files can be hostile.** `/media` responses carry `Content-Security-Policy: sandbox; default-src 'none'; ...` and `nosniff`. Only `image/*`, `video/*`, `audio/*`, `application/pdf`, `text/plain` are served inline; everything else (`.html`, `.js`, office files) is `application/octet-stream` + `attachment`. Verified in both engines: navigating to an indexed `evil.html` triggered a download and did not render; navigating to `evil.svg` (served as `image/svg+xml` so `<img>` works) did not run its script. PDFs get a non-sandbox CSP because built-in viewers do not run in a sandboxed document.
- **"Open" must not execute.** `open` on `.command`, `.app`, `.pkg`, `.jar`, an extensionless executable etc. runs it. `native.open_default()` reveals such files in Finder instead (`is_launch_risky`).
- The one-time nonce means a URL left in browser history is dead (`nonce_reuse_fresh_profile_status: 403`). Python's `webbrowser` on macOS pipes the URL to `osascript` on stdin, so it is not in any argv. `app.js` scrubs `?t=` with `history.replaceState`.
- App CSP: `default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' blob: data:; media-src 'self' blob:; font-src 'self'; connect-src 'self'; frame-src 'self'; worker-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'`. Consequence for the frontend: no inline `<script>`, no inline `<style>`, no `style=""` attributes set from HTML, no `eval`/`new Function` (rules out some template libraries). Setting `element.style.x` from JS is allowed.
- Also sent: `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `Cross-Origin-Resource-Policy: same-origin`, `Cross-Origin-Opener-Policy: same-origin`, `X-Frame-Options: SAMEORIGIN`, `Permissions-Policy`, `Cache-Control: no-store`; `Server`/`Date` headers suppressed.
- The listening socket is `set_inheritable(False)` so ffmpeg/qlmanage children do not hold it.

Limits: none of this stops another process running as the same macOS user (it can read the database file directly); that is outside what a localhost app can defend. `Sec-Fetch-Site` needs Safari/WKWebView 16.4+ (this machine has 16.6-era WebKit 18615); on older WebKit the Origin, cookie and CORP checks still apply.

### Where data lives

| Path | Mode | Contents |
|---|---|---|
| `~/Library/Application Support/Sift/` | 0700 | `index.sqlite3` (+`-wal`, `-shm`), undo log, settings, `instance.lock`, `models/` |
| `~/Library/Caches/Sift/` | 0700 | thumbnails, extracted frames: regenerable, not in Time Machine |
| `~/Library/Logs/Sift/` | 0700 | `sift.log` 0600, rotated |

`os.umask(0o077)` first thing in `main()`; pre-create the db file 0600 before SQLite opens it (verified: SQLite gives `-wal`/`-shm` the same mode); `chmod` existing dirs because `makedirs(mode=)` does not repair them. `PRAGMA secure_delete=ON` so removed extracted text is zeroed. Extracted text is as sensitive as the files: thumbnails and frames deserve the same 0600 and `no-store`.

### Never log

The nonce, session and csrf secrets; any URL with a query string; cookies or request headers; file contents, OCR text, transcripts, image labels; search queries; tag and collection names; full file paths at default level (log the integer file id, paths only at an explicit debug level); exception messages that embed any of these (log the exception type and file id). Keep uvicorn `access_log=False`. Rejections are counted by fixed reason code only.

## 4. Change detection: FSEvents as hint, reconcile as truth

`watchdog 6.0.0` picks `FSEventsObserver`; start 1.3 ms; one recursive stream per root.

What the events look like (`bench/bench_watch.py`), first event 2-33 ms after the change:

| Action | Events delivered |
|---|---|
| create | `created`, `modified` + parent dir `modified` |
| rename / move inside root | `moved src -> dst` + dir `modified` |
| editor atomic save (temp + rename over) | `created tmp`, `modified tmp`, `moved tmp -> target`: 7 events, none says "target modified" |
| move **out** of the root | `deleted` (indistinguishable from a delete) |
| move **into** the root | `created` |
| rename a folder holding 40 files | 44 `moved` events (watchdog synthesises one per child) |
| create 1000 files | 3002 events |
| `.git/`, `node_modules/`, `.DS_Store` | delivered like anything else: filter in the handler |
| unmount a watched volume | **no event at all** |
| anything while the app is closed | nothing |

So event types are not trustworthy; treat events as "this directory is dirty". `DirtyDirWatcher` debounces (0.75 s quiet, 5 s max) and hands the dirty directories to `reconcile(only_dirs=...)`.

Measured:
- Index updated **0.78-0.91 s** after a create / move / delete (the debounce dominates; the reconcile of the dirty dirs took 0.5-1.3 ms). 2000 new files: index consistent after 2.6 s, reconcile 223 ms.
- Full scan (`os.scandir`, no symlinks, junk pruned): **30,600-41,600 files/s**. No-op reconcile of 30,000 files against SQLite: **1.0 s**. With 150 changes: 0.92-1.25 s. One-directory partial reconcile: 3.6 ms.
- So: full reconcile at startup and every 10-15 minutes (catches everything missed while closed or dropped), watcher hints in between. Extrapolated, not measured: ~10 s for 300k files.
- Hashing 200 MB: **sha256 677-901 MB/s**, blake2b 193-258, md5 246. Use sha256 for full-file duplicate detection. `quick_hash` (size + first/middle/last 64 KiB): 0.3 ms for small files, 1.4-1.8 ms for a 200 MB file.

Identity (what `reconcile()` does; tags reference the row id, so a move is an in-place `UPDATE path`):

| Case | inode | Handling | Verified |
|---|---|---|---|
| rename / move, same volume | kept | match vanished row by inode + size | tag followed; not re-extracted (`dirty=0`) |
| folder rename | kept | same, 4 of 4 rows | all tags followed |
| atomic save | **new** | same path = same row; mark dirty | tag kept, `dirty=1` |
| copy | new | new row | copy did not take the original's tags |
| cross-volume move (copy + delete) | new | match by `(size, quick_hash)` among rows already gone; if the copy was indexed first, fold it into the old row when the original vanishes (15 min window, only if the new row has no tags) | tag followed in both orders |
| delete | - | row becomes `missing`, kept with its tags; purge only after a grace period | yes |

Pitfalls found while building it:
- Hash matching against *all* rows is quadratic when many files are identical (2000 one-byte files: the pass did not finish in 15 s). Only rows already known to be gone are candidates now.
- A partial reconcile query `WHERE root_id=? AND path>=? AND path<?` made SQLite pick the `(root_id, ino)` index and scan the whole root: 132 ms. Dropping `root_id` from that query: 3.6 ms.

Junk (in `watcher.py`): dirs `.git`, `node_modules`, `__pycache__`, `.venv`, `Caches`, `DerivedData`, `.Trash`, `.Spotlight-V100`, `.fseventsd`, ...; files `.DS_Store`, `._*`, `~$*`, `.~lock.*`, `*.tmp`, `*.part`, `*.crdownload`, ...; bundles (`.app`, `.photoslibrary`, `.xcodeproj`, `.framework`, `.pkg`, ...) are indexed as **one item** and never descended (verified: `Thing.app` indexed once, its `Info.plist` not). Symlinks are never followed. Note the list also treats `.pages`/`.numbers`/`.key`/`.rtfd` as single items: correct when they are packages; modern iWork files are flat zips and are unaffected.

External / unmounted drives (24 MB ExFAT disk image mounted inside the spike dir):
- Unmounting while watched succeeded (134 ms); FSEvents holds nothing open. **No event announces it**: poll `root_state()` every few seconds, or subscribe to `NSWorkspaceDidMountNotification` / `DidUnmount` (not tested).
- After unmount a naive scan sees an empty directory (0 files) and would mark everything deleted. `root_state()` compares the **volume UUID** and returned `different_volume`; `reconcile()` touched nothing; both rows stayed `present`. For `/Volumes/X` the mount point disappears and it returns `offline` instead.
- **`st_dev` is not stable**: after another image was mounted in between, the same volume came back as 16777239 instead of 16777237. Volume UUID and inode numbers were unchanged. Store `(volume_uuid, inode)`, never `st_dev`. Inode stability on ExFAT/FAT across remounts held here but is not guaranteed by those filesystems: the hash fallback covers it.
- The watcher kept delivering events after remount at the same path, with no re-subscribe.
- UI: an offline root's files should stay searchable, marked "drive not connected", with open/preview disabled (`/media` already returns 404 when the file is unreachable).

## 5. Playwright

**The current Playwright does not run on this Mac.** `playwright@1.66.1` and `1.65.2`: `ERROR: Playwright does not support chromium on mac13-arm64` (`install --dry-run` misleadingly succeeds). From the registry of each release:

| Version | Chromium on mac13-arm64 | WebKit on mac13-arm64 |
|---|---|---|
| 1.62.1 and later | no | no |
| 1.58.2 - 1.61.1 | yes (1.61.1 = build 1228) | no |
| **1.57.0** | yes (build 1200, Chromium 143.0.7499.4) | yes (frozen build 2140, reports 26.0) |

Installed **`playwright@1.57.0`** into `pw/` with `PLAYWRIGHT_BROWSERS_PATH=pw/browsers` and `npm_config_cache` inside the spike dir: browsers downloaded in 122 s, **870 MB** on disk (chromium 326 MB, headless shell 200 MB, webkit 342 MB, ffmpeg 2.5 MB), `node_modules` 13 MB.

Works: both engines loaded the page through the bootstrap URL, screenshots in 180-226 ms (`evidence/chromium-app.png`, `evidence/webkit-app.png`), video play + seek, downloads, multi-origin attack pages. Browser launch 5.5 s (Chromium) and 14.8 s (WebKit) on this loaded machine; page ready in 2.4 s.

Notes for implementers:
- Pin exactly: `npm i -D --save-exact playwright@1.57.0`; a caret range will pull a version that cannot install.
- Test harness needs a nonce per browser context (`run_demo.py --print-bootstrap` prints several; test-only flag).
- In Playwright WebKit, `page.screenshot()` injects an inline `<style>` that our CSP blocks: one `style-src-elem` violation and a console error per screenshot (also with `caret: 'initial'`). Harmless; do not assert "zero CSP violations" after a WebKit screenshot. Chromium is unaffected.
- Playwright's WebKit (26.0) is newer than the system WKWebView (Safari 16.6 era). For "what the user really sees", use the in-process `takeSnapshot` in `run_demo.py --evidence DIR`, which captures the actual WKWebView.

## Not done / not verified

- A physical drag from Finder (synthetic drag only) and an interactive folder pick (dialog opened and was cancelled programmatically).
- Every TCC statement in section 2 (deliberately not triggered).
- `NSWorkspace` mount notifications; iCloud dataless files; network volumes; a real USB drive (disk image only).
- App icon, notarisation/Gatekeeper (the app is built locally and never quarantined, so not needed for this user).
- PDF rendered inside an `<iframe>` in WKWebView (the PDF is served with the right headers; rendering was not checked).
- Side effects of this spike outside its directory: two Finder windows opened by the reveal test were left open; test files sent to the Trash were restored or removed again; pip's own self-upgrade wheel went to the default pip cache before `PIP_CACHE_DIR` was set.
