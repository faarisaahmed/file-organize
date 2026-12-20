"""Mac end-to-end (docs/SPEC.md §14.4, P13): every fixture is findable by its content through the real app.

The real engine runs headless (`python -m sift --headless --data-dir <tmp> --port 0`) and is driven only through
its HTTP API with the real Guard (bootstrap nonce -> cookie, X-Sift-Token):

1. the speech model is installed through the app's own opt-in path (`downloadModels(['bundle'])`): downloaded
   from the pinned URL into `<data>/models/whisper-base/` (or taken from `SIFT_MODELS_CACHE` when set, §14.4);
2. a copy of the generated fixture library (tools/make_fixtures.py, without manifest.json) is added with
   `addRoot`, and the test waits until `status().queue` is idle (15 min budget);
3. every manifest query for the Mac must find its fixture in the top 5 with the expected why-it-matched kind and
   location (transcript time within 2 s, video frame time, PDF page, code line, OCR box on the drawn text);
   filter-only queries must contain it; privacy queries must not return it;
4. the jump targets behind why-it-matched work: transcript/OCR segments from getText, the video frame at the
   matched time, the matched PDF page, image thumbnails; speech ran in the sandboxed (no network) lane.

If the model can't be installed (no network and no cache), the speech rows are skipped with the reason.
Run: .venv/bin/python -m pytest tests/e2e/test_mac_e2e.py -q   (about a minute on Apple Silicon)
A per-query summary (found, position, reason, time) is written to test-results/mac-e2e-summary.json.
"""
from __future__ import annotations

import json
import os
import sys
import time
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "py"))
from e2e_mac_helper import (FIXTURES, ROOT, MacApp, check_entry, ensure_fixtures, journal_net_log,  # noqa: E402
                            make_library)

pytestmark = pytest.mark.skipif(sys.platform != "darwin", reason="Mac engine")  # all of tests/e2e is slow

MODEL_ID = "whisper-base"
SUMMARY = ROOT / "test-results" / "mac-e2e-summary.json"
EXPECTED_UNREADABLE = {"photos/IMG_7731.jpg", "docs/Annual report 2023.pdf", "docs/Contract final.docx"}


def _manifest() -> dict:
    return ensure_fixtures() if sys.platform == "darwin" else {"entries": []}


MANIFEST = _manifest()
# a row's perEngine.mac (tools/make_fixtures.py) is how the Mac runs it, with the documented reason
MAC_ENTRIES = [{**e, **{k: v for k, v in ((e.get("perEngine") or {}).get("mac") or {}).items() if k in ("query", "expect")}}
               for e in MANIFEST["entries"] if "mac" in e["engines"]]


def _manifest_spec() -> dict:
    return json.loads((ROOT / "site" / "app" / "shared" / "models-mac.json").read_text())


@pytest.fixture(scope="module")
def run(tmp_path_factory):
    base = tmp_path_factory.mktemp("mac-e2e")
    lib = make_library(base / "Library")
    data = base / "data"
    cache = os.environ.get("SIFT_MODELS_CACHE") or None
    app = MacApp(data, env={"SIFT_MODELS_CACHE": cache})
    summary: dict = {"entries": [], "cache": bool(cache)}
    try:
        t0 = time.monotonic()
        models = app.download_models(["bundle"])
        summary["downloadSec"] = round(time.monotonic() - t0, 1)
        model = next(m for m in models if m["id"] == MODEL_ID)
        t0 = time.monotonic()
        root = app.add_root(lib)
        status = app.wait_idle(timeout=900)
        summary["indexSec"] = round(time.monotonic() - t0, 1)
        yield {"app": app, "lib": lib, "data": data, "root": root, "status": status, "model": model,
               "cache": cache, "summary": summary}
    finally:
        app.stop()
        SUMMARY.parent.mkdir(parents=True, exist_ok=True)
        SUMMARY.write_text(json.dumps(summary, indent=1) + "\n")


def _by_rel(app: MacApp, rel: str) -> dict:
    name = rel.rsplit("/", 1)[-1]
    res = app.search(f'name:"{name}"', limit=50)
    for h in res["hits"]:
        if h["relPath"] == rel:
            return h
    raise AssertionError(f"{rel} not indexed")


# ---------------------------------------------------------------------------------------------- the model
def test_speech_model_installed_through_the_opt_in_download(run):
    model = run["model"]
    assert model["state"] == "ready", f"speech model not installed: {model}"
    spec = next(m for m in _manifest_spec()["models"] if m["id"] == MODEL_ID)
    f = spec["files"][0]
    if run["cache"]:
        pytest.skip("SIFT_MODELS_CACHE set: the verified cache copy is used in place (§14.4)")
    p = run["data"] / "models" / MODEL_ID / f["name"]
    assert p.is_file() and p.stat().st_size == f["bytes"], p
    assert oct(p.stat().st_mode & 0o777) == oct(0o600)
    # every host the downloader contacted was allowed by the pinned host rule and logged
    report = run["app"].rpc("privacyReport")
    log = report["network"]["log"]
    assert log, "the download left no net_log entry"
    rule = spec.get("allowedHosts") or _manifest_spec().get("allowedHosts")
    for row in log:
        assert row["allowed"], row
        host = row["host"]
        assert host in rule["exact"] or any(host.endswith(s) for s in rule["suffixes"]), row


# ------------------------------------------------------------------------------------------- the indexing
def test_indexing_finished_with_only_the_corrupt_fixtures_failing(run):
    app = run["app"]
    q = run["status"]["queue"]
    assert not q["paused"], q
    if run["model"]["state"] == "ready":
        assert not q["blockedByReason"], q["blockedByReason"]
    unreadable = {h["relPath"] for h in app.search("is:unreadable", limit=200)["hits"]}
    assert unreadable == EXPECTED_UNREADABLE, unreadable
    for rel in EXPECTED_UNREADABLE:
        h = _by_rel(app, rel)
        assert h["error"] and h["error"].startswith("E_"), h
    assert q["failed"] == len(EXPECTED_UNREADABLE), q["failedByReason"]
    lib_files = sum(1 for p in run["lib"].rglob("*") if p.is_file() or p.is_symlink())
    assert q["coverage"]["files"] >= lib_files - 2, (q["coverage"], lib_files)   # links/loop -> '.' is skipped


@pytest.mark.parametrize("entry", MAC_ENTRIES, ids=[f"{e['query']} -> {e['file']}" for e in MAC_ENTRIES])
def test_fixture_is_findable(run, entry):
    if entry.get("needs") in ("speech", "model:whisper") and run["model"]["state"] != "ready":
        pytest.skip(f"speech model not installed: {run['model'].get('error')}")
    ok, msg, info = check_entry(run["app"], entry)
    run["summary"]["entries"].append({"query": entry["query"], "file": entry["file"], "ok": ok, "msg": msg, **info})
    assert ok, f"{entry['query']!r} -> {entry['file']}: {msg}\n{json.dumps(info, indent=1)}"


# ---------------------------------------------------------------------------- why-it-matched jump targets
def test_transcript_segment_points_at_the_spoken_words(run):
    if run["model"]["state"] != "ready":
        pytest.skip("speech model not installed")
    app = run["app"]
    e = next(e for e in MAC_ENTRIES if e["query"] == "spare key")
    h = _by_rel(app, e["file"])
    sl = app.rpc("getText", h["id"], {"col": "transcript", "q": "spare key"})
    assert "spare key" in sl["text"].lower() and "tomato" in sl["text"].lower(), sl["text"]
    assert sl["marks"], sl
    start = sl["marks"][0][0]
    seg = next(s for s in sl["segments"] if s["charStart"] <= start < s["charEnd"])
    assert abs(seg["t"] - e["expect"]["t"]) <= 2.0, (seg, e["expect"])
    first = next(s for s in sl["segments"] if s["charStart"] == 0)
    assert first["t"] < 2.0, first
    matches = app.rpc("matches", h["id"], "spare key")
    assert matches and matches[0]["kind"] == "speech" and abs(matches[0]["t"] - e["expect"]["t"]) <= 2.0, matches


def test_video_frame_at_the_matched_time_renders(run):
    app = run["app"]
    e = next(e for e in MAC_ENTRIES if e["query"] == "disk quota")
    hit = next(h for h in app.search("disk quota")["hits"] if h["relPath"] == e["file"])
    t = hit["reason"]["t"]
    sl = app.rpc("getText", hit["id"], {"col": "ocr", "q": "disk quota"})
    seg = next(s for s in sl["segments"] if s["charStart"] <= sl["marks"][0][0] < s["charEnd"])
    assert 9.0 <= seg["t"] <= 11.5 and seg.get("tEnd", 20) >= 18.0, seg       # on screen 10-20 s
    status, headers, body = app.request("GET", f"/frame/{hit['id']}?t={int(t * 1000)}", timeout=60)
    assert status == 200 and headers["content-type"] == "image/webp" and body[:4] == b"RIFF", (status, headers)


def test_scanned_page_and_thumbnails_render(run):
    app = run["app"]
    hit = next(h for h in app.search("parking permit")["hits"] if h["relPath"] == "scans/scan0012.pdf")
    assert hit["reason"]["page"] == 2
    status, headers, body = app.request("GET", f"/page/{hit['id']}/2?w=600", timeout=60)
    assert status == 200 and body[:4] == b"RIFF", status
    for rel in ("photos/IMG_4821.jpg", "photos/IMG_5520.heic", "Screenshots/Screenshot 2024-05-01 at 10.00.00.png"):
        h = _by_rel(app, rel)
        assert h["hasThumb"], h
        status, headers, body = app.request("GET", f"/thumb/{h['id']}?s=256", timeout=60)
        assert status == 200 and headers["content-type"] == "image/webp", (rel, status)


def test_code_symbols_and_languages(run):
    app = run["app"]
    detail = app.rpc("getFile", _by_rel(app, "code/harbour_master.py")["id"])
    names = {s["name"]: s["line"] for s in detail["symbols"]}
    assert names.get("compute_berth_allocation") == 22 and names.get("Vessel") == 12, names
    facets = app.rpc("facets", "type:code")
    langs = {f["value"] for f in facets["langs"]}
    assert len(langs) == 5, facets["langs"]           # top 5 of the 21 languages in the library
    assert app.search("type:code", limit=200)["total"] >= 23


def test_private_files_are_names_only(run):
    app = run["app"]
    h = _by_rel(app, "private/id_ed25519")
    d = app.rpc("getFile", h["id"])
    assert d["textStats"]["content"] == 0, d["textStats"]
    status, _, _ = app.request("GET", f"/media/{h['id']}")
    assert status in (403, 404), status
    assert app.search("FAKE_API_TOKEN")["total"] == 0


def test_speech_ran_in_the_no_network_sandbox(run):
    report = run["app"].rpc("privacyReport")
    g = report["guard"]
    assert g["socketGuard"] is True and g["ffmpegWhitelist"] is True
    assert g["blocked"] == 0, g
    for lane in ("speech", "vision", "video"):
        assert g["sandbox"].get(lane) == "on", g["sandbox"]


def test_net_log_has_nothing_but_the_download(run):
    """After the run: the only network the app ever attempted is the opt-in model download."""
    rows = journal_net_log(run["data"])
    if run["cache"]:
        assert rows == [], rows
    else:
        assert rows and all(r["allowed"] == 1 and r["purpose"] == "model download" for r in rows), rows


def test_why_it_matched_lists_each_place_once(run):
    """Both words of "wifi password" are on one OCR line: one "Text in photo" entry, not one per word."""
    app = run["app"]
    h = _by_rel(app, "photos/IMG_4821.jpg")
    ms = app.rpc("matches", h["id"], "wifi password")
    ocr = [m for m in ms if m["col"] == "ocr"]
    assert len(ocr) == 1 and ocr[0]["kind"] == "photo_text" and ocr[0]["snippetHtml"].count("<mark>") == 2, ms
    h = _by_rel(app, "code/harbour_master.py")
    ms = app.rpc("matches", h["id"], "berth allocation")
    assert ms[0]["col"] == "symbols" and ms[0]["symbol"] == "compute_berth_allocation" and ms[0]["line"] == 22, ms


# ------------------------------------------------------------------------------------------- screenshots
SHOOT_JS = r"""
import { chromium } from %(playwright)s;
const conn = %(conn)s;
const out = %(out)s;
const origin = `http://127.0.0.1:${conn.port}`;
const [cname, cval] = conn.cookie.split('=');
const browser = await chromium.launch();
const report = { errors: [], external: [], shots: [] };
async function session(scheme, steps) {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, colorScheme: scheme, deviceScaleFactor: 1 });
  await ctx.addCookies([{ name: cname, value: cval, domain: '127.0.0.1', path: '/', httpOnly: true, sameSite: 'Strict' }]);
  const page = await ctx.newPage();
  page.on('console', (m) => { if (m.type() === 'error' && !/status of 404/.test(m.text())) report.errors.push(`[${scheme}] ${m.text()}`); });
  page.on('pageerror', (e) => report.errors.push(`[${scheme}] pageerror: ${e.message}`));
  page.on('request', (r) => { const u = r.url(); if (!/^(data|blob):/.test(u) && new URL(u).origin !== origin) report.external.push(u); });
  page.on('response', (r) => { if (r.status() >= 400 && !/\/thumb\//.test(r.url())) report.errors.push(`[${scheme}] HTTP ${r.status()} ${r.url()}`); });
  await page.goto(origin + '/');
  await page.waitForFunction(() => globalThis.__sift && globalThis.__sift.ready === true, null, { timeout: 30000 });
  await page.waitForTimeout(1500);
  for (const s of steps) await s(page);
  await ctx.close();
}
const shot = (name) => async (page) => {
  await page.waitForTimeout(1500);
  const p = `${out}/mac-${name}.png`;
  await page.screenshot({ path: p });
  report.shots.push(p);
};
const search = (q, pick) => async (page) => {
  const input = page.locator('#search-input');
  await input.click();
  await page.keyboard.press('Meta+A'); await page.keyboard.press('Backspace');
  await input.pressSequentially(q, { delay: 25 });
  await page.keyboard.press('Enter');
  await page.waitForTimeout(1500);
  const rows = page.locator('[role=option]');
  const n = await rows.count();
  if (!n) report.errors.push(`no results for ${q}`);
  if (pick === null || !n) return;
  let idx = 0;
  if (typeof pick === 'string') {
    idx = -1;
    for (let i = 0; i < n; i++) if ((await rows.nth(i).innerText()).includes(pick)) { idx = i; break; }
    if (idx < 0) { report.errors.push(`no row with ${pick} for ${q}`); idx = 0; }
  }
  await rows.nth(idx).click();
  await page.waitForTimeout(2000);
};
const steps = (s) => [
  shot(`01-home-${s}`),
  search('wifi password', 0), shot(`02-text-in-photo-${s}`),
  search('spare key', 0), shot(`03-said-in-recording-${s}`),
  search('disk quota', 'Deploy the staging'), shot(`04-on-screen-in-video-${s}`),
  search('berth allocation', 0), shot(`05-code-symbol-${s}`),
  search('parking permit', 0), shot(`06-scanned-page-${s}`),
  search('type:photos', null), shot(`07-photos-grid-${s}`),
];
await session('light', steps('light'));
await session('dark', steps('dark'));
await browser.close();
console.log(JSON.stringify(report));
"""


@pytest.mark.skipif(not os.environ.get("SIFT_E2E_SCREENSHOTS"), reason="set SIFT_E2E_SCREENSHOTS=1 (or a directory)")
def test_screenshots_of_the_real_app(run, tmp_path):
    """1440x900 light and dark screenshots of the real UI served by this headless app, with the indexed fixtures
    (Playwright Chromium from the repo's node_modules). Output: docs/screenshots/mac-*.png (or the given dir)."""
    import subprocess
    want = os.environ["SIFT_E2E_SCREENSHOTS"]
    out = Path(want) if want not in ("1", "true", "yes") else ROOT / "docs" / "screenshots"
    out.mkdir(parents=True, exist_ok=True)
    app = run["app"]
    script = tmp_path / "shoot.mjs"
    pw = (ROOT / "node_modules" / "playwright" / "index.mjs").as_uri()
    script.write_text(SHOOT_JS % {"playwright": json.dumps(pw), "out": json.dumps(str(out)),
                                  "conn": json.dumps({"port": app.port, "cookie": app.cookie})})
    r = subprocess.run(["node", str(script)], capture_output=True, text=True, timeout=600, cwd=str(ROOT))
    assert r.returncode == 0, r.stderr[-3000:]
    report = json.loads(r.stdout.strip().splitlines()[-1])
    assert report["external"] == [], report["external"]
    assert report["errors"] == [], report["errors"]
    assert len(report["shots"]) == 14
    for p in report["shots"]:
        assert Path(p).stat().st_size < 400_000, p
