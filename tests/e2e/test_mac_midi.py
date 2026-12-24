"""A MIDI file on the real Mac engine, through the page: found by a track name and a lyric, played by the built-in synth.

Runs the "Mac engine" test of tests/web/ui/midi.spec.mjs in Playwright's Chromium. It opens a browser, so it runs only with
SIFT_PAGE_TEST=1 (set in CI, which also installs the browser).
"""
from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "py"))
sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "tools"))
from e2e_mac_helper import ROOT, MacApp  # noqa: E402

pytestmark = [pytest.mark.skipif(sys.platform != "darwin", reason="Mac engine"),
              pytest.mark.skipif(os.environ.get("SIFT_PAGE_TEST") != "1", reason="opens a browser: set SIFT_PAGE_TEST=1")]


def test_midi_through_the_page_on_the_mac_engine(tmp_path):
    import gen_vectors_midi
    songs = tmp_path / "Songs"
    songs.mkdir()
    (songs / "tune.mid").write_bytes(gen_vectors_midi.waltz())
    (songs / "note.txt").write_text("a plain note about the harbour")
    app = MacApp(tmp_path / "data")
    try:
        app.add_root(songs)
        app.wait_idle(timeout=180)
        conn = {"port": app.port, "cookie": app.cookie}
        r = subprocess.run(["node", str(ROOT / "node_modules" / "playwright" / "cli.js"), "test", "tests/web/ui/midi.spec.mjs",
                            "--grep", "Mac engine", "--retries", "0", "--reporter", "list", "--output", str(ROOT / "test-results" / "mac-midi")],
                           cwd=str(ROOT), env=dict(os.environ, SIFT_MAC_PAGE=json.dumps(conn)), capture_output=True, text=True, timeout=240)
        assert r.returncode == 0 and "1 passed" in r.stdout, f"{r.stdout[-6000:]}\n{r.stderr[-2000:]}\n{app.stderr()}"
    finally:
        app.stop()
