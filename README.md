# Sift

Sift is a private file organizer with content search. Type what you remember, such as "wifi password",
"said:passport" or "invoice march", and Sift finds the file by its name, its text, the text in its images, the
words spoken in its recordings, or the functions in its code. It can also rename, move, tag and deduplicate
files, and every change can be undone.

Everything happens on your computer. Sift makes no analytics, telemetry or CDN requests. The only network
traffic is an optional download of a speech model, which you start yourself.

Sift runs two ways, with the same interface:

- **Mac app** (macOS 13+, Apple Silicon): a small local Python engine with a native window. It uses
  Apple Vision for text in images and Whisper for speech.
- **Browser app** (Chrome/Edge, with partial support in Safari and Firefox): the same UI, with the engine in Web
  Workers and SQLite in your browser's private storage. Nothing is uploaded.

The full design is in [docs/SPEC.md](docs/SPEC.md). That file is the single source of truth.

## Repository layout

| Path | What |
|---|---|
| `site/app/` | The app UI and the browser engine. The Mac app serves exactly this directory. |
| `site/app/shared/` | Data both engines use: schema, constants, file types, languages, labels, models |
| `mac/sift/` | The Mac engine (Python 3.10): server, security layer, database, search core, pipeline |
| `tools/` | Vendoring, site build, dev server, vector/fixture generators |
| `tests/` | `py/` (pytest), `js/` (node --test), `web/` (Playwright, plus `*.test.mjs` node unit tests), `vectors/` (cross-engine test data) |
| `docs/spikes/` | Read-only reference code from the feasibility spikes |

## Development setup

Requirements: Python **3.10.13**, Node **24** (see `.python-version` and `.nvmrc`), and optionally ffmpeg
(needed for speech and text in videos).

```sh
python3.10 -m venv .venv
.venv/bin/pip install --require-hashes --only-binary :all: --no-binary proxy_tools -r requirements.lock.txt
.venv/bin/pip install -r requirements-dev.txt     # pytest etc. (a second call: the lock file is hash-only)
npm ci
npx playwright install chromium          # browsers for tests/web
node tools/vendor.mjs                    # browser-only libraries into site/app/vendor/ (gitignored)
```

## Running

```sh
scripts/dev.sh                     # Mac app window from the clone (SIFT_DEV=1: debug logs, devtools)
scripts/dev.sh --headless          # serve only; prints a one-time URL to open
node tools/build-site.mjs          # build the browser app into dist/
node tools/dev-server.mjs          # serve dist/ (or site/) like GitHub Pages at http://127.0.0.1:8080/file-organize/app/
```

## Tests

```sh
scripts/test.sh            # everything available locally (add --fast to skip slow tests)
.venv/bin/python -m pytest tests/py
node --test "tests/js/**/*.test.mjs" "tests/web/**/*.test.mjs"
npx playwright test
python tools/gen_vectors.py --check      # cross-engine vectors are committed and up to date
python tools/make_fixtures.py            # generated test media into tests/_generated/ (gitignored)
```

## Licence

MIT (see [LICENSE](LICENSE)). Third-party licences are listed in [LICENSES/THIRD_PARTY.md](LICENSES/THIRD_PARTY.md).
