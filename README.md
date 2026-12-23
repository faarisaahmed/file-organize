# Sift

Find any file by what's in it. Sift is a private file organizer that reads inside your files, on your own computer. Type what
you remember, such as "wifi password", "spare key" or "rental contract", and Sift finds the file by:

- its name or its text (PDF, Word, Excel, PowerPoint, Pages, email, e-books, plain text and more),
- the text in its photos, screenshots and scans,
- the words spoken in its recordings (it shows the moment, for example "Said at 0:10"),
- the text that appears on screen in its videos,
- the functions and classes in its code, by programming language,
- what it means, even when the file uses other words,
- what a photo shows, such as "dog on a beach" (browser app; the Mac app knows about 1,300 kinds of things).

Your file names stay as they are; Sift suggests a better one only when you ask. It can also tag, star, rename, move, trash and deduplicate files, and
every change can be undone.

![Searching "wifi password" finds the photo of the card and outlines the matching line](docs/screenshots/text-in-photo.webp)

**Try it now:** [open the sample library](https://faarisaahmed.github.io/file-organize/app/?demo). It runs in your browser and
uses nothing from your computer.

Sift comes in two versions that share the same interface:

- **Browser app**: nothing to install. Open https://faarisaahmed.github.io/file-organize/ and choose "Use it on my folders".
  It runs entirely inside your browser tab, and your files are never uploaded. Works best in Chrome or Edge.
- **Mac app** (macOS 13 or newer, Apple Silicon): faster, for bigger libraries, and it follows your folders. It uses Apple's
  own text recognition for photos and a local speech model for recordings.

| Said in a recording | On screen in a video |
|---|---|
| ![Searching "spare key" finds the voice memo and the sentence, with its time](docs/screenshots/said-in-recording.webp) | ![Searching "disk quota" finds the screen recording and the moment](docs/screenshots/on-screen-in-video.webp) |
| **Code, by language** | **Search by meaning** |
| ![Searching "lang:python berth allocation" finds the Python function](docs/screenshots/code-search.webp) | ![Searching "rental contract" finds the lease agreement](docs/screenshots/meaning-search.webp) |
| **Photo search** | **Name suggestions, only when you ask** |
| ![Searching "dalmatian by the sea" finds the photo of the dog on the beach](docs/screenshots/photo-search.webp) | ![A list of old and new file names to check before renaming](docs/screenshots/readable-names.webp) |

The pictures show the browser app reading the project's generated test files (without the ones that are broken on purpose)
and a few public-domain (CC0) photos. The CI workflow's `screenshots` job takes them. See also
[Home](docs/screenshots/home.webp).

## Use it on Windows

Sift runs on Windows in Chrome or Edge, with nothing to install: open https://faarisaahmed.github.io/file-organize/app/ and
choose a folder. To give it its own window and a place in the Start menu, open Settings > About and press **Install Sift**.

- Browsers don't open all of Documents, Desktop or Downloads: pick a folder inside them. Pictures, Music, Videos and OneDrive
  open as they are.
- OneDrive folders start with file names only. Reading inside them downloads files that are only online, so Sift asks first.
- When Sift moves or renames a file on Windows, the browser sets its modified date to today and marks it as downloaded from the
  internet. Undo does not bring the old date back.
- Trashed files go to a `_Sift Trash` folder inside your folder, not to the Recycle Bin.

## Install and run the Mac app

You need:

- macOS 13 or newer on an Apple Silicon Mac (M1 or later).
- Python 3.10. Use the [python.org 3.10.11 macOS installer](https://www.python.org/downloads/release/python-31011/)
  or `brew install python@3.10`.
- Optional: ffmpeg, for speech and on-screen text in videos (`brew install ffmpeg`, needs
  [Homebrew](https://brew.sh)). Without it, Sift still searches names, documents, photos and code.

Paste this into Terminal:

```sh
mkdir -p ~/Sift && cd ~/Sift
curl -fsSL https://github.com/faarisaahmed/file-organize/archive/refs/heads/main.tar.gz | tar xz --strip-components 1
scripts/setup.sh
scripts/run.sh
```

This downloads Sift into `~/Sift` (git is not needed). It then checks that your Mac has what Sift needs and tells
you exactly what to install if anything is missing. It installs Sift's pinned, hash-checked Python packages into
that folder and opens the app. On the first run, choose the folders you want Sift to index.

- **Next time:** run `~/Sift/scripts/run.sh`. If your Mac has Apple's Command Line Tools, setup also puts a
  double-clickable **Sift** app in `~/Applications`.
- **Speech and meaning search:** the Mac app offers their two models (148 MB and 30 MB) on the first run and downloads them
  only when you agree.
- **Uninstall:** run `~/Sift/scripts/uninstall.sh`, then delete the `~/Sift` folder.

## Helpers

Small models that run on your own device. Sift also downloads its small built-in meaning-search table (8 MB) from its own site after you add a folder; other helpers download only when you switch them on.

| Helper in the browser app | Model | Licence | Size |
|---|---|---|---|
| Text in images | Tesseract (`eng`) | Apache-2.0 | part of the app |
| Meaning search | potion-base-8M | MIT | 8 MB, built in |
| Photo search | TinyCLIP ViT-39M/16 | MIT | 88 MB |
| English speech | Moonshine base + Silero VAD | MIT | 89 MB |
| Speech in other languages | Whisper base | MIT | 98 MB |
| Better text in photos | PP-OCRv5 mobile | Apache-2.0 | 13 MB |

The browser app gets all of them from its own site. The Mac app reads pictures with Apple's Vision, and downloads Whisper base
(148 MB, MIT) and potion-base-8M (30 MB, MIT) from Hugging Face. Every file is checked against a pinned SHA-256 hash.

## Privacy

Sift runs only on your computer. Both versions make no analytics, telemetry, tracking, ad or CDN requests, and neither one
ever uploads your files or your search index. The Mac app's interface talks only to its own engine on `127.0.0.1`, behind a
per-launch secret. The browser app loads only from its own site, under a strict Content Security Policy, and keeps its index
in your browser's private storage. The only other network traffic is the helpers above. Suggested titles never contain a
password, PIN or card number. Automated audits check these promises on every change and against the live site. The
[privacy page](https://faarisaahmed.github.io/file-organize/privacy.html) explains how you can check them yourself in your
browser's developer tools.

## Current limitations

- **No packaged release yet.** The Mac app is installed from source with the Terminal steps above. There is no signed or
  notarized download and no one-line installer. It needs Python 3.10 on the Mac, and Intel Macs are not supported.
- **The browser app is less capable than the Mac app.** It is designed for about 25,000 files, the Mac app for about 200,000.
  Its built-in text recognition (Tesseract) is weak on tilted or noisy photos; the "Better text in photos" helper reads those
  much better, in Latin script. Pictures and recordings that were read before you switched a helper on keep their old text until
  they are read again.
- **Search by meaning understands English best.** It is one small table, not a chatbot: it finds related words, not answers.
- **Photo search by description is only in the browser app.** The Mac app finds photos by Apple Vision's labels instead.
- **Safari and Firefox** can only index a read-only copy of a folder that you drop in again to refresh. They cannot rename, move
  or trash files. Live folders and organizing need Chrome, Edge or the Mac app.
- **The browser app plays only the formats your browser supports.** The transcript, moments and frames are shown for the others.
- **Organizing has limits.** It works on files only (not folders), on the same drive on the Mac, and within one folder source in
  the browser. It does not write Finder tags.
- **Not in this version:** similar photos, faces, places from GPS, use of the graphics card, and the Photos, Mail or Messages
  libraries.
- **Not yet verified:** whether the macOS folder-access permissions you grant to Sift.app also cover its helper processes
  (ffmpeg, the speech worker). This needs a manual check on a real Mac.

## For developers

The full design is in [docs/SPEC.md](docs/SPEC.md), the single source of truth; [docs/V2-PLAN.md](docs/V2-PLAN.md) has the plan of the second
version. Notes for each work package are
in [docs/progress/](docs/progress/).

| Path | What |
|---|---|
| `site/app/` | The app UI and the browser engine. The Mac app serves exactly this directory. |
| `site/app/shared/` | Data both engines use: schema, constants, file types, languages, labels, models |
| `mac/sift/` | The Mac engine (Python 3.10): server, security layer, database, search core, pipeline |
| `scripts/` | `setup.sh`, `run.sh`, `uninstall.sh` (Mac app), `dev.sh`, `test.sh` |
| `tools/` | Vendoring, site build, dev server, vector and fixture generators, URL scanner, lint |
| `tests/` | `py/` (pytest), `js/` (node --test), `web/` (Playwright, plus `*.test.mjs` node unit tests), `e2e/` (both engines end to end), `audit/` (network, CSP, routes), `vectors/` (cross-engine test data) |
| `docs/spikes/` | Read-only reference code from the feasibility spikes |

### Development setup

You need Python **3.10.13**, Node **24** (see `.python-version` and `.nvmrc`) and, optionally, ffmpeg.

```sh
python3.10 -m venv .venv
.venv/bin/pip install --require-hashes --only-binary :all: --no-binary proxy_tools -r requirements.lock.txt
.venv/bin/pip install -r requirements-dev.txt     # pytest etc. (a second call: the lock file is hash-only)
npm ci
npx playwright install chromium          # browsers for tests/web
node tools/vendor.mjs                    # browser-only libraries into site/app/vendor/ (gitignored)
```

### Running

```sh
scripts/dev.sh                     # Mac app window from the clone (SIFT_DEV=1: debug logs, devtools)
scripts/dev.sh --headless          # serve only; prints a one-time URL to open
node tools/build-site.mjs          # build the browser app into dist/
node tools/dev-server.mjs          # serve dist/ (or site/) like GitHub Pages at http://127.0.0.1:8080/file-organize/app/
```

### Tests

```sh
scripts/test.sh                                   # everything available locally (add --fast to skip slow tests)
.venv/bin/python -m pytest tests/py               # Mac engine, ~7 min with slow tests
node --test "tests/js/**/*.test.mjs" "tests/web/**/*.test.mjs" "tests/audit/**/*.test.mjs"
npx playwright test tests/web                     # UI and browser engine in Chromium
.venv/bin/python tools/make_fixtures.py           # generated test media into tests/_generated/ (gitignored)
.venv/bin/python -m pytest tests/e2e/test_mac_e2e.py tests/e2e/test_offline.py   # Mac end to end
SIFT_PW_CHANNEL=chrome npx playwright test tests/e2e/web-e2e.mjs                  # browser end to end
node tests/audit/network-audit.mjs && node tests/audit/csp.mjs                    # privacy audits
.venv/bin/python tools/gen_vectors.py --check     # cross-engine vectors are committed and up to date
```

CI (`.github/workflows/ci.yml`) runs all of these on every push. The site is deployed by
`gh workflow run pages.yml --ref main` or a `v*` tag, and only after its own build and network audit pass.

## Licence

MIT (see [LICENSE](LICENSE)). Third-party licences are listed in [LICENSES/THIRD_PARTY.md](LICENSES/THIRD_PARTY.md).
