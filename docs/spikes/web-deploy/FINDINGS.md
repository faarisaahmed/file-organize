# Spike: web-deploy (GitHub Pages shipping, sub-path, CSP, COI, offline, one UI / two engines)

**Verdict: feasible.** Everything below was run, not assumed. Tests: Playwright 1.57.0 driving
Chromium 143.0.7499.4, Firefox 144.0.2 and WebKit 26.0 (Playwright builds) against a plain static
server that sends no special headers and mounts the site at `/file-organize/` (and at `/`).
Last full run (2026-12-19): 01-subpath 69/69, 02-csp 69/69, 03-network-audit 27/28, then 10/10 for
Firefox after a test-harness fix (see 3.2), 04-offline-update 55/55, 05-engines 75/75, 06-coi 18/18,
07-threads-bench 4/4 (Chromium). Logs are in `work/logs/`, JSON results in `work/results-all/`.

## Recommendation (short)

1. Publish `_site/` with the official three Pages actions (pinned by SHA). Big models/WASM are
   **fetched in CI from a lock file pinned by SHA-256**, cached with `actions/cache`, and never committed.
   Do not use Git LFS (Pages cannot serve it).
2. Layout: **static landing page at the Pages root, the app at `/file-organize/app/`**. The Mac app
   serves the same `site/app/` directory at `/` of its loopback origin. Every URL is relative or built
   with `new URL(x, import.meta.url)`.
3. **One classic service worker (`site/app/sw.js`)** does four jobs: verified atomic precache of the shell,
   cache-on-demand for models, COOP/COEP (the coi-serviceworker trick folded in), and a real CSP header.
   Do not ship `coi-serviceworker` as a second SW. The two would fight over the registration (measured).
4. Keep cross-origin isolation **on, but optional**. It costs one automatic reload on the first visit
   only (60-280 ms on loopback), gives about 2.2x faster WASM inference, and the app falls back to
   single-threaded when the SW is missing or bypassed.
5. CSP goes in a `<meta>` tag, plus three things a meta tag cannot do: start the engine worker from a
   one-line **blob bootstrap** so it inherits the page CSP, have the SW add the CSP **header** to
   documents and workers, and use a JS frame-buster because `frame-ancestors` is ignored in meta.
6. Gate every deploy on the Playwright **network audit** in Chromium, through a logging proxy. It
   fails the build if any request leaves the origin, and it has negative controls that prove it can fail.
7. The seam: `GET ./engine.json` decides the engine. It is a static `{"engine":"browser"}` on Pages and
   a dynamic `{"engine":"http","api":"./api/"}` from the Mac app's Python server. Both engines
   implement `site/app/engine/contract.js`, and the UI hides controls by capability flags (`data-cap`).

## Packages (npm, exact)

| package | version | used for | self-hosted size |
|---|---|---|---|
| playwright | 1.57.0 | tests / CI gate only (devDependency) | n/a |
| onnxruntime-web | 1.31.1 | threads benchmark only (stands in for the real engines) | `ort.wasm.min.mjs` 0.05 MB + `ort-wasm-simd-threaded.mjs` 0.02 MB + `ort-wasm-simd-threaded.wasm` 14.16 MB |
| coi-serviceworker | 0.1.7 | tested and then **not shipped**: its technique is folded into `sw.js` | (4 KB, not needed) |
| comlink | 4.4.2 | evaluated, **not used**: hand-rolled 60-line RPC (`engine/rpc.js`) has events and explicit transferables | (8 KB, not needed) |
| actionlint | 1.7.12 (release binary in `work/bin/`) | workflow validation | n/a |

Pinned GitHub Actions. Every SHA was checked against its tag with `gh api repos/<a>/commits/<tag>`,
and each tag is the latest release as of 2026-12-19:
`actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1` v7.0.1,
`actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce` v7.2.0,
`actions/cache@55cc8345863c7cc4c66a329aec7e433d2d1c52a9` v6.1.0,
`actions/configure-pages@45bfe0192ca1faeb007ade9deae92b16b8254a0d` v6.0.0,
`actions/upload-pages-artifact@184611a949513b20f61dfa428290541c8711cfdf` v5.0.1,
`actions/deploy-pages@368f82528645a54fb793d4d04e342629a3f51346` v5.0.1.

## 1. Deployment

- Workflow: `.github/workflows/pages.yml`. `actionlint 1.7.12` passes cleanly. A negative control
  (`work/bad.yml`, with `pagez: write`) is rejected, which shows the linter really checks the file.
- Build: `node tools/build-site.mjs _site` copies `site/`, runs `tools/vendor-assets.mjs` on
  `assets.lock.json` (download, SHA-256 verify, cache), runs `tools/scan-external-urls.mjs` (fails if a
  third-party URL appears in shipped files), runs `tools/gen-precache.mjs` (writes
  `app/precache-manifest.js`: version hash plus per-file SHA-256), and enforces the 1 GB limit. Measured
  locally: 24 files, 8.06 MB, of which the 8 MB is a toy model. The precache has 18 shell files (0.04 MB)
  and 1 on-demand file.
- Lock entry format: `{dest, url, sha256, bytes}`. For real models, use Hugging Face `resolve/<40-hex commit>/...` URLs.
  Third-party hosts are contacted **only in CI**, never by the running app.
- Enable Pages with "GitHub Actions" as the source. The repo is public and Pages is not enabled yet
  (`GET /repos/faarisaahmed/file-organize/pages` returns 404, checked read-only):
  `gh api -X POST repos/faarisaahmed/file-organize/pages -f build_type=workflow` (201).
  If a site already exists, use `gh api -X PUT ... -f build_type=workflow` instead (204).
  Not executed: the spike does not modify the user's repo.

**Real limits** (from github/docs source `github-pages-limits.md` and the upload-pages-artifact README):

| limit | value |
|---|---|
| published site size | 1 GB (hard, documented) |
| artifact | under 10 GB absolute ("will not even attempt"), recommended under 1 GB |
| deployment time | times out after 10 minutes |
| bandwidth | soft 100 GB/month |
| builds | soft 10/hour, **not applied** to custom Actions workflows |
| file in git | warning over 50 MiB, blocked over 100 MiB. Not relevant to vendored files, which never enter git |
| per-file limit inside a Pages artifact | none documented. **Unverified** whether files over 100 MB are served |
| Git LFS | "Git LFS cannot be used with GitHub Pages sites" (`about-git-large-file-storage.md`) |

What this means for 50-300 MB of models: it fits the 1 GB site limit easily. Bandwidth is the real
constraint. At 100 GB/month, a 300 MB model set covers about 330 full first-time downloads a month,
and a 50 MB set about 2000. The mitigations are already in the design: downloads are opt-in per model,
the SW caches them and they survive app updates, and app updates re-download only the shell (tens of
KB). Keep each model file under about 100 MB (shard or use ONNX external data) to stay clear of the
unverified per-file behaviour. Release assets are not an alternative. They are served from a
different origin (github.com / objects.githubusercontent.com), which breaks the same-origin rule and
`connect-src 'self'`.

Real github.io behaviour, checked with curl against pages.github.com: `cache-control: max-age=600`,
gzip for HTML, `accept-ranges: bytes`, and Range returns 206. The 10-minute cache is why the SW
fetches the shell with `cache:'no-store'` and checks hashes.

## 2. Sub-path correctness (test `tests/01-subpath.mjs`, 69/69 in 3 browsers x 2 mounts)

Verified at `/file-organize/` and at `/`:
- `/file-organize` redirects to `/file-organize/`.
- `engine.json` detection works.
- A module worker plus WASM load via `new URL(..., import.meta.url)`.
- The SW scope equals the app directory.
- Manifest `start_url`/`scope` (`"./"`) and icons resolve.
- `crossOriginIsolated` and a SharedArrayBuffer thread are available after the automatic reload.
- add, index, search and language detection work.
- blob: thumbnails render under the CSP.
- No request goes outside the mount, there are no 4xx responses, and there are no console errors or
  CSP violations.

Rules: there are no root-absolute URLs anywhere. Workers and WASM resolve against `import.meta.url`,
never `self.location`, which is a blob: URL inside the bootstrapped worker. **Import maps do not apply
inside module workers** (measured), and an inline import map needs its sha256 in `script-src`. Use
relative imports instead of import maps.

## 3. Security without headers

### 3.1 CSP in meta (test `tests/02-csp.mjs`, 69/69)
Policy (`site/app/index.html`):
`default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self'; img-src 'self' blob: data:; media-src 'self' blob:; font-src 'self'; connect-src 'self'; worker-src 'self' blob:; manifest-src 'self'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'`

Measured:
- In all 3 browsers the meta CSP blocks cross-origin fetch, WebSocket, EventSource and img.
- `'wasm-unsafe-eval'` allows WASM while `eval`/`new Function` stay blocked. Without it, Chromium and
  WebKit block WASM. **Firefox 144 compiles WASM regardless.**
- `frame-ancestors`, `report-uri` and `sandbox` are **ignored in meta**. Chromium and WebKit warn about
  it. The fix is the frame-buster in `app.js`, and the SW header once installed. Both are tested: the UI
  is not usable inside a cross-origin frame.
- **Worker gap (all 3 browsers):** a worker loaded from a URL does *not* inherit the page's meta CSP and
  can fetch any origin. A blob: worker *does* inherit it. Fix: `browser-engine.js` starts the worker
  from a blob containing `import "<real url>"`, which needs `worker-src blob:`. Once the SW controls the
  page, it adds the CSP header to worker scripts, which covers nested workers too.
- `fetch()` inside a service worker is not restricted by any CSP on Pages. The SW code itself must be
  reviewed, and the audit must observe SW traffic (see 3.2).

### 3.2 Network audit (test `tests/03-network-audit.mjs`)
A full session (landing, app, SW install plus isolation reload, add files, index, search, thumbnails,
on-demand model, idle) is watched by two observers: Playwright request events, and a logging forward
proxy that carries *all* browser traffic (`bypass: '<-loopback>'`). The test fails on any non-origin
request.

Negative controls:
- A rogue sub-worker with no SW: the request really leaves (the canary gets 1 hit, so CSP alone did not
  stop it) and the audit FAILS as intended.
- The same rogue sub-worker under the SW: blocked by the header CSP (0 hits).
- A rogue SW fetch: caught in Chromium (by events and the proxy) and in Firefox (by the proxy).
  **WebKit cannot observe SW requests** (no proxy observer, invisible to events).

Results:
- Chromium 12/12. **Use Chromium for the CI gate.**
- Firefox initially failed because *the browser itself* CONNECTed to `aus5.mozilla.org` (its update
  checker). After adding Firefox prefs that disable update, normandy, safebrowsing and remote-settings
  traffic, it passes 10/10. The app made no third-party request in any browser.
- onnxruntime-web 1.31.1 makes zero third-party requests when imported from `./vendor/ort/` with
  `ort.env.wasm.wasmPaths = new URL('./vendor/ort/', import.meta.url).href` (07, Chromium).

### 3.3 Cross-origin isolation (test `tests/06-coi.mjs`, 18/18; and 07)
- Stock coi-serviceworker 0.1.7 works under the sub-path in all 3 browsers.
- Registering a second SW at the same scope replaces it, so the two scripts fight. That is why the
  unified `sw.js` exists.
- Unified SW: the first visit ends isolated after **exactly one automatic reload**. Medians on loopback,
  tiny shell (no SW / SW without COI / SW with COI reload):

  | browser | no SW | SW, no COI | SW + COI reload |
  |---|---|---|---|
  | Chromium | 32 ms | 56 ms | 116 ms |
  | Firefox | 71 ms | 104 ms | 383 ms |
  | WebKit | 40 ms | 59 ms | 182 ms |

  With a 20 MB precache: 288, 311 and 224 ms.
- There is **no first-load flash**. "Install-first boot" (`boot.js`) shows a splash, waits for the
  precache, reloads once, and only then imports the UI.
- A hard reload (Shift+Reload bypasses the SW) gives a non-isolated, single-threaded start with no
  reload loop. A normal reload restores isolation.
- Blocked SW (e.g. storage disabled): the app starts online-only and single-threaded in 38-56 ms, and
  advertises that through capabilities.
- Firefox private window: the app starts (853 ms) with SW, isolation, threads, IndexedDB and OPFS
  working, quota 10 GB.
- Benefit (07, Chromium, onnxruntime-web WASM, encoder shaped like Whisper-tiny, random weights,
  1500x384 input):

  | setup | inference median |
  |---|---|
  | not isolated | 1045 ms |
  | isolated, 1 thread | 1085 ms |
  | isolated, 2 threads | 551 ms |
  | isolated, 4 threads | 501 ms (**2.17x**) |
  | isolated, 8 threads | 456 ms |

  Session load is 254-297 ms. Conclusion: worth it for OCR and speech-to-text. `COEP: require-corp`
  is used because Safari does not support `credentialless`. It is harmless here because there are no
  cross-origin subresources.

## 4. Offline / PWA (test `tests/04-offline-update.mjs`, 55/55)

| measure | Chromium | Firefox | WebKit |
|---|---|---|---|
| first visit (to controlled + isolated) | 551 ms, 26 requests, 0.07 MB | 5027 ms | 423 ms |
| repeat visit (network touched: `sw.js` + `precache-manifest.js` only) | 80 ms | 1317 ms | 56 ms |

The Firefox numbers come from Playwright's Juggler Firefox and are probably inflated by the harness.

- Offline: the app loads, indexes and searches with the network disabled. The cached 8 MB model is
  served offline, including **Range requests (206)** answered from the cache. A model never downloaded
  fails cleanly. With the server shut down, a brand-new tab still opens the app.
- Update flow:
  - The new version installs in the background and every file is SHA-256-verified. A banner appears in
    all tabs.
  - Before the click, a reload still gets a complete v1. One click gives v2 in **every** open tab
    (`controllerchange` triggers a reload).
  - The old shell cache is deleted, the model cache is kept, and the model is not re-downloaded.
  - Broken deploy (hash mismatch, e.g. Pages still propagating): install is refused, no half-built
    cache is left, and the user stays on a complete v2. The next check installs v3 normally.
- Pitfall found: WebKit's memory cache reused the v1 `ui.js` under the v2 `index.html`. The fix is that
  the SW stores shell responses without ETag/Last-Modified and with `Cache-Control: no-cache`.
- Manifest parses in Chromium with no installability errors (the headless shell cannot show the
  prompt). Icons: 192, 512 and maskable 512.
- Storage: `navigator.storage.persisted()` was false everywhere. Quota: Chromium 0.9 GB (headless
  profile), WebKit 1.0 GB, Firefox 10 GB. **Call `navigator.storage.persist()`** before large model
  downloads and show the quota in the UI.

## 5. One UI, two engines (test `tests/05-engines.mjs`, 75/75 in 3 browsers)

- **Detection:** `fetch(new URL('../engine.json', import.meta.url))`. This is not hostname sniffing
  (local dev is loopback too) and not an injected global. If the file is missing or garbled, the
  browser engine is used. Engines are loaded with a dynamic `import()`, so neither side downloads the
  other's code.
- **Contract:** `engine/contract.js` (JSDoc, no build) defines `addFiles`/`addFolder`,
  `startJob -> {jobId}` with `'job'` events `{id, kind, state, done, total, label}`,
  `cancelJob(id)` followed by a terminal `cancelled` event, `search`, `thumbnail -> MediaRef {url, release()}`,
  `reveal`, and `capabilities`. Capabilities start from `NO_CAPABILITIES` (all false), so a new flag is
  automatically false in an engine that does not know it.
- **BrowserEngine:**
  - A dedicated module Worker, not a SharedWorker: OPFS sync handles are dedicated-worker-only and
    Android Chrome has no SharedWorker.
  - A Web Lock makes the first tab the owner (`primary`). Tested: tab1 primary, tab2 not.
  - Thumbnails are `blob:` object URLs.
  - RPC round trip p50/p95: Chromium 0.03/0.13 ms, Firefox 0.24/1.46 ms, WebKit 0.06/0.14 ms.
- **HttpEngine** (`server/toy-http-engine.mjs` shows what the Python server must do):
  - The window opens `http://127.0.0.1:<port>/#token=<per-launch>`. The token is read from the
    fragment, removed from history, and exchanged via `POST api/session` (Bearer) for an
    `HttpOnly; SameSite=Strict` cookie, so `<img>`, `<video>` (Range) and EventSource work without
    tokens in URLs.
  - All job progress goes over one SSE stream with event ids for replay.
  - Requests with a Host header other than `127.0.0.1:<port>` get 403 (DNS rebinding). A cross-origin
    POST gets 403. Requests without a cookie or with a wrong token get 401.
  - The server sends the CSP as a real header, including `frame-ancestors`. No SW is registered on the
    loopback origin, and `removeServiceWorkers()` cleans up any that exist.
  - Thumbnails are same-origin URLs. Round trip p50/p95 is 1-2 ms / 2-4.5 ms.
- **Capability-driven UI** (tested): the browser engine shows the file input and hides "Add folder..."
  and "Reveal in Finder". The HTTP engine does the reverse. Chromium additionally advertises
  `directoryPicker`, `persistentFolderAccess` and `webgpu`.

## 6. Landing

`site/index.html` is static with no JS, no SW and nothing stored, under a strict meta CSP. It has a few
lines of explanation, "Open the web app" (`./app/`) and "Get the Mac app" (GitHub releases, a
navigation link, allow-listed in the URL scan).

Put the app at `/app/` rather than the root:
- the SW scope then excludes the landing page and the 404 page;
- the Mac app serves exactly the `app/` directory at `/`;
- the landing page never triggers the isolation reload.

## Browser support (measured on Playwright builds; real Safari/iOS not tested)

- **Chromium 143 (Chrome/Edge desktop, primary):** everything. That includes directory picker plus
  persistent folder access, COI threads, offline, and the network-audit gate. `navigator.gpu` exists
  but `requestAdapter()` returned null in headless mode, so WebGPU could not be measured.
- **Firefox 144:** everything except the directory picker. It uses the file input, so there is no
  persistent folder access. It is isolated with threads, works offline and in private windows. WASM is
  not gated by `wasm-unsafe-eval`. No WebGPU in headless mode. The threads benchmark crashed the
  Playwright Firefox page (`Target page ... closed`), so Firefox thread speed-up was not measured.
- **WebKit 26 (Safari proxy):** everything except the directory picker. It is isolated with threads
  and works offline. No WebGPU in headless mode. The network audit cannot see SW-originated requests
  in WebKit, so it gates in Chromium. Real Safari 16/17 on macOS 13 and iOS were **unverified**. From
  documentation, unverified: iOS evicts SW and storage after about 7 days without use unless the app is
  added to the Home Screen, and storage quotas are smaller on phones.
- **SW unavailable / hard reload:** online-only and single-threaded, stated in `capabilities`.

## Pitfalls / what failed

- `coi-serviceworker` plus a separate offline SW is broken by design: the last registered script wins.
  Use one SW.
- Meta CSP does not reach URL-loaded workers (all 3 browsers). Use the blob bootstrap plus the SW
  header. The SW's own `fetch()` is unrestricted, so review `sw.js` like security code.
- Import maps do not work inside workers. Inline import maps need a hash in `script-src`.
- The on-demand model cache answers Range requests by doing `full.blob()` and slicing. Fine for 8 MB
  (tested); untested at 100-300 MB. For large files, prefer whole-file loads, or store models in OPFS
  and read slices from there.
- The Firefox update checker pollutes proxy-based audits. Use the prefs in `tests/03-network-audit.mjs`.
- `pw-install.log` recorded "Playwright does not support chromium on mac13-arm64" for a fresh install
  on this Mac. The shared `../_playwright/chromium-1200` (installed earlier) works. CI on ubuntu-latest
  is unaffected.
- `tests/*` build their own copy of `site/` under `work/`. In the real repo, point the CI gate at the
  `_site/` that is actually uploaded.
- Not done: no live deployment to the real repo (out of scope, as it would modify the user's repo), so
  the over-100 MB per-file behaviour and the real Pages first-visit timing are unverified.

## Files to lift (all commented)

- `.github/workflows/pages.yml`: deploy workflow (pinned actions, asset cache, Chromium audit gate)
- `assets.lock.json`, `tools/vendor-assets.mjs`, `tools/build-site.mjs`, `tools/gen-precache.mjs`,
  `tools/scan-external-urls.mjs`: build and vendoring
- `site/index.html`, `site/landing.css`, `site/404.html`: landing page
- `site/app/index.html` (meta CSP), `site/app/app.js` (bootstrap, frame-buster),
  `site/app/boot.js` (SW registration, install-first boot, update flow), `site/app/sw.js` (the one SW),
  `site/app/manifest.webmanifest`, `site/app/icons/`
- `site/app/engine/{contract.js,index.js,rpc.js,browser-engine.js,http-engine.js}`,
  `site/app/engine/worker/engine-worker.js`: the seam
- `server/static-server.mjs` (Pages-like test server), `server/toy-http-engine.mjs` (the HTTP contract
  the Python server must match)
- `tests/lib.mjs`, `tests/01..07-*.mjs`: run with `node tests/NN-name.mjs [chromium|firefox|webkit]`
  and `PLAYWRIGHT_BROWSERS_PATH=../_playwright`
- `bench/make_model.py`, `bench/bench.{html,js}`: onnxruntime-web self-hosting config and threads bench.
  Uses `bench/.venv` with torch 2.10.0, onnx 1.24.0 and numpy 2.4.0, only to generate the 7.1 MB
  random-weight `encoder.onnx`.
- Do not lift: `work/*.mjs` (debug scratch from the spike).
