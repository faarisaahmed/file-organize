"""The Windows program end to end on real Windows (docs/WINDOWS-APP.md §6): the real engine over its real HTTP API.

1. the fixture library is indexed; every fixture that the Mac app finds by its content must be found here as well;
2. pictures of files, privacy, the sandbox of each lane, no network;
3. rename with undo and Recycle Bin with undo, through a preview, on real files.

SIFT_WIN_EXE=<Sift.exe> tests an installed program instead of the source. Speech needs its model: SIFT_WIN_SPEECH=1 downloads it through the
app's own opt-in path, otherwise those rows are skipped and say so. The summary goes to test-results/win-e2e-summary.json.
"""
from __future__ import annotations

import ctypes
import json
import os
import shutil
import sys
import time
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "py"))
from e2e_mac_helper import ROOT, MacApp, check_entry, ensure_fixtures, journal_net_log, make_library  # noqa: E402

WINDOWS = sys.platform == "win32"
pytestmark = pytest.mark.skipif(not WINDOWS, reason="needs Windows")
MANIFEST = ensure_fixtures() if WINDOWS else {"entries": []}
ENTRIES = [{**e, **{k: v for k, v in ((e.get("perEngine") or {}).get("mac") or {}).items() if k in ("query", "expect")}}
           for e in MANIFEST["entries"] if "mac" in e["engines"]]
SPEECH = os.environ.get("SIFT_WIN_SPEECH") == "1"
UNREADABLE = {"photos/IMG_7731.jpg", "docs/Annual report 2023.pdf", "docs/Contract final.docx"}


@pytest.fixture(scope="module")
def run(tmp_path_factory):
    base = tmp_path_factory.mktemp("win-e2e")
    lib = make_library(base / "Library")
    for p in (ROOT / "tests/web/ml/fixtures/photos").glob("*.jpg"):              # CC0 photos without any text
        shutil.copy(p, lib / "photos")
    app = MacApp(base / "data")
    out: dict = {"entries": []}
    try:
        if SPEECH:
            t0 = time.monotonic()
            out["models"] = app.download_models(["bundle"])
            out["downloadSec"] = round(time.monotonic() - t0, 1)
        t0 = time.monotonic()
        root = app.add_root(lib)
        status = app.wait_idle(timeout=900)
        out["indexSec"] = round(time.monotonic() - t0, 1)
        yield {"app": app, "lib": lib, "data": base / "data", "root": root, "status": status, "summary": out}
    finally:
        app.stop()
        print(app.stderr())
        for log in (base / "data").rglob("*.log"):
            print(log.name, log.read_text("utf-8", "replace")[-6000:])
            (ROOT / "test-results").mkdir(exist_ok=True)
            shutil.copy(log, ROOT / "test-results" / f"e2e-{log.name}")
        p = ROOT / "test-results" / "win-e2e-summary.json"
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(json.dumps(out, indent=1, default=str) + "\n", "utf-8")


def _hit(app, rel: str) -> dict:
    name = rel.rsplit("/", 1)[-1]
    for h in app.search(f'name:"{name}"', limit=50)["hits"]:
        if h["relPath"] == rel:
            return h
    raise AssertionError(f"{rel} not indexed")


def test_only_the_damaged_files_fail(run):
    app, q = run["app"], run["status"]["queue"]
    assert {h["relPath"] for h in app.search("is:unreadable", limit=200)["hits"]} == UNREADABLE
    assert q["failed"] == len(UNREADABLE), q["failedByReason"]


@pytest.mark.parametrize("entry", ENTRIES, ids=[f"{e['query']} -> {e['file']}" for e in ENTRIES])
def test_fixture_is_findable(run, entry):
    if entry.get("needs") == "speech" and not SPEECH:
        pytest.skip("the speech model is not installed in this run (SIFT_WIN_SPEECH=1 installs it)")
    ok, msg, info = check_entry(run["app"], entry)
    run["summary"]["entries"].append({"query": entry["query"], "file": entry["file"], "ok": ok, "msg": msg, **info})
    assert ok, f"{entry['query']!r} -> {entry['file']}: {msg}\n{json.dumps(info, indent=1)}"


@pytest.mark.parametrize("query,photo", [("dog on a beach", 1), ("ginger cat on a garden path", 2), ("shop receipt", 3), ("snowy mountains", 4),
                                         ("sunset with palm trees", 5), ("cup of coffee", 6)])
def test_photo_is_found_by_what_it_shows(run, query, photo):
    if not SPEECH:
        pytest.skip("the photo model is not installed in this run (SIFT_WIN_SPEECH=1 installs all helpers)")
    end = time.monotonic() + 30
    while True:                                                                    # the model may still be loading
        r = run["app"].search(query, mode="submit")
        top = [(h["relPath"], (h.get("reason") or {}).get("kind")) for h in r["hits"][:3]]
        if any(p == f"photos/IMG_220{photo}.jpg" and k in ("looks", "label") for p, k in top):
            break
        assert time.monotonic() < end, top
        time.sleep(1)
    run["summary"].setdefault("photos", []).append({"query": query, "ms": r.get("tookMs"), "top": top})


def test_a_photo_that_only_comes_closest_is_no_answer(run):
    for q in ("security deposit", "berth allocation"):
        assert not [h["relPath"] for h in run["app"].search(q, mode="submit")["hits"] if (h.get("reason") or {}).get("kind") == "looks"]


def test_thumbnails_and_pages(run):
    app = run["app"]
    for rel in ("photos/IMG_4821.jpg", "photos/IMG_5520.heic", "docs/Lease agreement - Draft 2.pdf",
                "video/Screen Recording 2024-06-02.mov"):
        h = _hit(app, rel)
        status, headers, body = app.request("GET", f"/thumb/{h['id']}?s=256", timeout=60)
        assert status == 200 and body[:4] == b"RIFF", (rel, status)
    h = _hit(app, "scans/scan0012.pdf")
    status, _, body = app.request("GET", f"/page/{h['id']}/2?w=600", timeout=60)
    assert status == 200 and body[:4] == b"RIFF"
    v = _hit(app, "video/Screen Recording 2024-06-02.mov")
    status, _, body = app.request("GET", f"/frame/{v['id']}?t=11000", timeout=60)
    assert status == 200 and body[:4] == b"RIFF"
    status, headers, body = app.request("GET", f"/media/{v['id']}", headers={"Range": "bytes=0-99"})
    assert status == 206 and len(body) == 100, (status, headers)


def test_private_files_are_names_only(run):
    app = run["app"]
    d = app.rpc("getFile", _hit(app, "private/id_ed25519")["id"])
    assert d["textStats"]["content"] == 0
    assert app.search("FAKE_API_TOKEN")["total"] == 0


def test_readers_ran_in_the_sandbox(run):
    g = run["app"].rpc("privacyReport")["guard"]
    run["summary"]["sandbox"] = g["sandbox"]
    assert g["socketGuard"] is True and g["blocked"] == 0, g
    for lane in ("io", "vision", "video", *(("speech",) if SPEECH else ())):
        assert g["sandbox"].get(lane) == "on", g["sandbox"]


def _apply(app, req: dict) -> dict:
    plan = app.rpc("planOrganize", req)
    return _batch(app, app.rpc("applyPlan", plan["planId"], plan["planHash"])["batchId"])


def _batch(app, bid: str) -> dict:
    for _ in range(100):
        b = next(b for b in app.rpc("listBatches", {"limit": 50}) if b["id"] == bid)
        if b["state"] not in ("running", "applying", "planned", "queued"):
            return b
        time.sleep(0.1)
    raise AssertionError(b)


def _undo(app, bid: str) -> dict:
    return _apply(app, {"op": "undo", "batchId": bid})


def test_rename_and_undo(run):
    app, lib = run["app"], run["lib"]
    h = _hit(app, "docs/Untitled 3.docx")
    b = _apply(app, {"op": "rename", "items": [{"id": h["id"], "newName": "Harbour planning notes.docx"}]})
    assert b["state"] == "done", b
    assert (lib / "docs" / "Harbour planning notes.docx").is_file() and not (lib / "docs" / "Untitled 3.docx").exists()
    assert app.search("canary docx")["hits"][0]["name"] == "Harbour planning notes.docx"
    assert _undo(app, b["id"])["state"] == "done"
    assert (lib / "docs" / "Untitled 3.docx").is_file() and not (lib / "docs" / "Harbour planning notes.docx").exists()


def test_recycle_bin_and_undo(run):
    app, lib = run["app"], run["lib"]
    f = lib / "dupes" / "copy of a.pdf"
    data, h = f.read_bytes(), _hit(app, "dupes/copy of a.pdf")
    b = _apply(app, {"op": "trash", "ids": [h["id"]]})
    assert b["state"] == "done", b
    assert not f.exists()
    assert _undo(app, b["id"])["state"] == "done"
    assert f.read_bytes() == data


def test_a_new_file_is_found_by_itself(run):
    app, lib = run["app"], run["lib"]
    (lib / "docs" / "Late arrival.txt").write_text("The marmalade lighthouse keeper called.", "utf-8")
    end = time.monotonic() + 60
    while time.monotonic() < end:
        if app.search("marmalade lighthouse")["total"] == 1:
            return
        time.sleep(0.5)
    raise AssertionError("the watcher did not see the new file")


def test_a_project_follows_its_gitignore(run):
    """A code project appears, made elsewhere as git does it; later its .gitignore changes."""
    app, lib = run["app"], run["lib"]
    made = lib.parent / "made-elsewhere"
    for rel, text in ((".git/HEAD", "ref: refs/heads/main\n"), (".git/config", "[core]\n\tignorecase = true\n"), (".gitignore", "/Output/\r\n*.tmp\r\n"),
                      ("package.json", '{"name": "x"}'), ("src/kept.js", "// the zeppelin walnut stays\n"), ("output/made.txt", "a zeppelin walnut nobody wrote"),
                      ("src/a.tmp", "zeppelin walnut"), ("node_modules/x/index.js", "// zeppelin walnut"), ("notes/plan.txt", "the zeppelin walnut plan")):
        (made / rel).parent.mkdir(parents=True, exist_ok=True)
        (made / rel).write_bytes(text.encode())
    ctypes.WinDLL("kernel32").SetFileAttributesW(str(made / ".git"), 2)          # hidden, as git for Windows makes it
    (made / "shortcut.lnk").write_bytes(b"zeppelin walnut")
    os.rename(made, lib / "project")

    def found(want: set) -> None:
        end, got = time.monotonic() + 60, None
        while time.monotonic() < end:
            got = {h["name"] for h in app.search('in:project "zeppelin walnut"')["hits"]}
            if got == want:
                return
            time.sleep(0.5)
        raise AssertionError(got)
    found({"kept.js", "plan.txt"})
    (lib / "project" / ".gitignore").write_bytes(b"/output/\r\n/notes/\r\n*.tmp\r\n")
    found({"kept.js"})


def test_nothing_went_online(run):
    rows = journal_net_log(run["data"])
    if SPEECH:
        assert rows and all(r["allowed"] == 1 and r["purpose"] == "model download" for r in rows), rows
    else:
        assert rows == [], rows


def test_only_this_pc_can_reach_the_server_and_no_secret_is_in_the_command_line(run):
    import subprocess
    app = run["app"]
    pid = app.proc.pid
    out = subprocess.run(["netstat", "-ano", "-p", "TCP"], capture_output=True, text=True).stdout
    mine = [line.split() for line in out.splitlines() if line.split()[-1:] == [str(pid)] and "LISTENING" in line]
    assert [m[1] for m in mine] == [f"127.0.0.1:{app.port}"], out[-3000:]
    out = subprocess.run(["netstat", "-ano", "-p", "TCPv6"], capture_output=True, text=True).stdout
    assert not [line for line in out.splitlines() if line.split()[-1:] == [str(pid)]], out[-3000:]
    line = subprocess.run([r"C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe", "-NoProfile", "-Command", f"(Get-CimInstance Win32_Process -Filter 'ProcessId={int(pid)}').CommandLine"],
                          capture_output=True, text=True).stdout
    assert "sift" in line.lower()
    for secret in (app.token, app.url.split("?t=", 1)[1], app.cookie.split("=", 1)[1]):
        assert secret not in line
