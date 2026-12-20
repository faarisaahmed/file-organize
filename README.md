# Sift

Sift is a private file organizer that searches inside your files. Type what you remember, such as "wifi
password", "spare key" or "invoice march", and Sift finds the file by:

- its name or its text,
- the text in its photos and screenshots,
- the words spoken in its recordings (it shows the moment, for example "Said at 0:10"),
- the text that appears on screen in its videos,
- the functions and classes in its code.

It can also tag, star, rename, move, trash and deduplicate files, and every change can be undone.

Sift comes in two versions that share the same interface:

- **Browser app**: nothing to install. Open https://faarisaahmed.github.io/file-organize/ and choose
  "Open the web app". It runs entirely inside your browser tab, and your files are never uploaded. Works best in
  Chrome or Edge.
- **Mac app** (macOS 13 or newer, Apple Silicon): faster and more capable. It uses Apple's own text recognition
  for photos and a local speech model for recordings.

To try it with sample files first, open https://faarisaahmed.github.io/file-organize/app/?demo. This sample
library runs in your browser and uses nothing from your computer.

| Text in a photo (browser) | Said in a recording (browser) |
|---|---|
| ![Searching "wifi password" finds the photo and outlines the matching line](docs/screenshots/final-1-web-text-in-photo.png) | ![Searching "spare key" finds the voice memo, "Said at 0:10"](docs/screenshots/final-2-web-said-in-recording.png) |
| **On screen in a video (browser)** | **Code search with a language filter (browser)** |
| ![Searching "disk quota" finds the screen recording at 0:10](docs/screenshots/final-3-web-on-screen-in-video.png) | ![Searching "lang:python berth allocation" finds the Python function](docs/screenshots/final-4-web-code-search.png) |

Also see the [landing page](docs/screenshots/final-0-landing.png) and a
[grid of photos and videos](docs/screenshots/final-8-web-grid-photos-videos.png). The Mac app looks the same: see
[text in a photo](docs/screenshots/final-5-mac-text-in-photo.png),
[said in a recording](docs/screenshots/final-6-mac-said-in-recording.png) and
[code search](docs/screenshots/final-7-mac-code-search.png). The screenshots show the real engines indexing the
project's generated test files. The browser screenshots were taken on 20 Dec 2026 from the current code, in Google
Chrome on macOS, by the CI workflow's `screenshots` job. The Mac screenshots were taken earlier that day, before
the last round of small UI fixes. The browser app shows "download needed" because the photo-labels model is not
published on the site yet (see Current limitations).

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
scripts/setup.sh && scripts/run.sh
```

This downloads Sift into `~/Sift` (git is not needed). It then checks that your Mac has what Sift needs and tells
you exactly what to install if anything is missing. It installs Sift's pinned, hash-checked Python packages into
that folder and opens the app. On the first run, choose the folders you want Sift to index.

- **Next time:** run `~/Sift/scripts/run.sh`. If your Mac has Apple's Command Line Tools, setup also puts a
  double-clickable **Sift** app in `~/Applications`.
- **Speech search:** the speech model (about 148 MB on the Mac, 44 MB in the browser) is downloaded only when you
  click Download in the app.
- **Uninstall:** run `~/Sift/scripts/uninstall.sh`, then delete the `~/Sift` folder.

## Privacy

Sift runs only on your computer. Both versions make no analytics, telemetry, tracking, ad or CDN requests, and
neither one ever uploads your files or your search index. The Mac app's interface talks only to its own engine on
`127.0.0.1`, behind a per-launch secret. The browser app loads only from its own site, under a strict Content
Security Policy, and keeps its index in your browser's private storage. The only other network traffic is the
speech-model download. It happens only when you click Download, comes from a fixed address, and every file is
checked against a pinned SHA-256 hash. Automated audits check these promises on every change and against the live
site. The [privacy page](https://faarisaahmed.github.io/file-organize/privacy.html) explains how you can check
them yourself in your browser's developer tools.

## Current limitations

- **No packaged release yet.** The Mac app is installed from source with the Terminal steps above. There is no
  signed or notarized download and no one-line installer. It needs Python 3.10 on the Mac, and Intel Macs are not
  supported.
- **The browser app is less capable than the Mac app.** It reads text in pictures with Tesseract, which is slower
  and less accurate than Apple's Vision. Its speech model (whisper-tiny.en) understands English only and makes
  more mistakes. In tests it heard "coastal erosion" in a long lecture as "coastal irration", so a search for that
  phrase did not find the recording. Photo labels (such as "dog" or "beach") are not available in the browser yet,
  because their model is not published on the site. The browser app is designed for about 25,000 files, the Mac app for about
  200,000.
- **Safari and Firefox** can only index a read-only copy of a folder that you drop in again to refresh. They
  cannot rename, move or trash files. Live folders and organizing need Chrome, Edge or the Mac app.
- **The browser app plays only the formats your browser supports.** For example, Chromium without proprietary
  codecs cannot play the `.mov` screen recording. The transcript, moments and frames are still shown.
- **Organizing has limits.** It works on files only (not folders), on the same drive on the Mac, and within one
  folder source in the browser. It does not write Finder tags.
- **Not in this version:** search by meaning ("photos of a dog on a beach"), faces, places from GPS, and the Photos,
  Mail or Messages libraries.
- **Not yet verified:** whether the macOS folder-access permissions you grant to Sift.app also cover its helper
  processes (ffmpeg, the speech worker). This needs a manual check on a real Mac.

## For developers

The full design is in [docs/SPEC.md](docs/SPEC.md), the single source of truth. Notes for each work package are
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
