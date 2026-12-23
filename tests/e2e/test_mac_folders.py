"""The folder views on the real Mac engine, through the page and down to the disk (W4-FOLDERS-UI).

Starts the headless app over a small folder and runs the "Mac engine" test of tests/web/ui/folders-real.spec.mjs in
Playwright's Chromium: open the tree, drop a file on a folder, make a folder, sort with a rule, and undo it all.
It opens a browser, so it runs only with SIFT_PAGE_TEST=1 (set in CI, which also installs the browser).
"""
from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "py"))
from e2e_mac_helper import ROOT, MacApp  # noqa: E402

pytestmark = [pytest.mark.skipif(sys.platform != "darwin", reason="Mac engine"),
              pytest.mark.skipif(os.environ.get("SIFT_PAGE_TEST") != "1", reason="opens a browser: set SIFT_PAGE_TEST=1")]

# the same tree as in folders-real.spec.mjs
TREE = {"Inbox/letter.txt": "Dear harbour master", "Inbox/notes.txt": "Notes about the lighthouse", "Inbox/list.txt": "rope, paint, lamp",
        "Inbox/tool.py": 'print("lamp")\n', "Papers/old.txt": "An old paper"}


def test_folders_through_the_page_on_the_mac_engine(tmp_path):
    cabinet = tmp_path / "Cabinet"
    for rel, text in TREE.items():
        p = cabinet / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(text, encoding="utf-8")
    app = MacApp(tmp_path / "data")
    try:
        app.add_root(cabinet)
        app.wait_idle(timeout=180)
        _page(app, "Mac engine", {"dir": str(cabinet)})
    finally:
        app.stop()


def _page(app: MacApp, name: str, more: dict) -> None:
    """Run the test of folders-real.spec.mjs with this name on the running app."""
    conn = {"port": app.port, "cookie": app.cookie, **more}
    r = subprocess.run(["node", str(ROOT / "node_modules" / "playwright" / "cli.js"), "test", "tests/web/ui/folders-real.spec.mjs",
                        "--grep", name, "--retries", "0", "--reporter", "list", "--output", str(ROOT / "test-results" / "mac-folders")],
                       cwd=str(ROOT), env=dict(os.environ, SIFT_MAC_PAGE=json.dumps(conn)), capture_output=True, text=True, timeout=240)
    assert r.returncode == 0 and "1 passed" in r.stdout, f"{r.stdout[-6000:]}\n{r.stderr[-2000:]}\n{app.stderr()}"


def test_standard_folders_in_the_sidebar_on_the_mac_engine(tmp_path):
    """A home folder of its own with some of the standard folders (docs/progress/V2-PLACES.md)."""
    home = tmp_path / "home"
    for rel in ("Desktop/a.txt", "Documents/plan.txt", "Documents/Letters/one.txt", "Downloads/b.txt", "Pictures/c.txt", "Movies/d.txt"):
        p = home / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(f"The text of {rel}", encoding="utf-8")
    app = MacApp(tmp_path / "data", env={"HOME": str(home)})
    try:
        _page(app, "standard folders on the Mac app", {"home": str(home)})
    finally:
        app.stop()
