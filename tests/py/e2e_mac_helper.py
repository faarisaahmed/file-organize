"""Harness for the Mac end-to-end tests (docs/SPEC.md §14.4, §12.2; P13). Plain helper module, not collected.

`MacApp` runs the real engine as a subprocess (`python -m sift --headless --data-dir <dir> --port 0`, optionally
wrapped in an argv prefix such as `sandbox-exec -p <profile>`), passes the Guard like the UI does (one-time
bootstrap nonce -> session cookie, CSRF token from the templated index.html) and calls the real HTTP RPC API.
Nothing here imports the engine: every answer comes over HTTP from the running app.

`make_library(dst)` copies the generated fixture tree (tools/make_fixtures.py) without manifest.json, keeping
symlinks and mtimes, so the queries in the manifest cannot match the manifest itself.
"""
from __future__ import annotations

import http.client
import json
import os
import re
import shutil
import subprocess
import sys
import threading
import time
import unicodedata
from pathlib import Path
from typing import Any, Optional

from engine_helper import NEW_GROUP, ask_to_end

ROOT = Path(__file__).resolve().parents[2]
MAC = ROOT / "mac"
FIXTURES = ROOT / "tests" / "_generated" / "fixtures"
MAKE_FIXTURES = ROOT / "tools" / "make_fixtures.py"
PY = sys.executable

# OS-level "no network except loopback" profile for the whole app process tree (test_offline.py): every
# non-loopback connect from Python, ffmpeg, whisper.cpp, onnxruntime or Vision is refused by the kernel.
NO_NETWORK_PROFILE = """(version 1)
(allow default)
(deny network-outbound)
(allow network-outbound (remote ip "localhost:*"))
(allow network-outbound (remote unix-socket))
"""


class RpcError(Exception):
    def __init__(self, method: str, status: int, err: dict) -> None:
        super().__init__(f"{method}: HTTP {status} {err.get('code')}: {err.get('message')}")
        self.status, self.code, self.err = status, err.get("code"), err


def ensure_fixtures(speech: bool = True) -> dict:
    """The fixture tree (generated once; regenerated when the generator is newer than the manifest)."""
    man = FIXTURES / "manifest.json"
    if not man.exists() or man.stat().st_mtime < MAKE_FIXTURES.stat().st_mtime:
        args = [PY, str(MAKE_FIXTURES), "--out", str(FIXTURES)] + ([] if speech else ["--no-speech"])
        subprocess.run(args, check=True, capture_output=True, timeout=900)
    return json.loads(man.read_text(encoding="utf-8"))


def make_library(dst: Path) -> Path:
    """Copy the fixtures (minus manifest.json) to `dst`, keeping symlinks as symlinks and file mtimes."""
    shutil.copytree(FIXTURES, dst, symlinks=True, ignore=lambda d, names: ["manifest.json"] if Path(d) == FIXTURES else [])
    for p in sorted(dst.rglob("*"), key=lambda x: -len(x.parts)):     # copy2 keeps file mtimes; fix dirs too
        src = FIXTURES / p.relative_to(dst)
        if p.is_symlink() and os.utime in os.supports_follow_symlinks:        # Windows cannot date a link
            st = os.lstat(src)
            os.utime(p, (st.st_mtime, st.st_mtime), follow_symlinks=False)
    return dst


class MacApp:
    """A headless Sift for Mac with an authenticated RPC client."""

    def __init__(self, data_dir: Path, *, prefix: tuple = (), env: Optional[dict] = None,
                 startup_timeout: float = 60.0) -> None:
        self.data_dir = Path(data_dir)
        self.data_dir.mkdir(parents=True, exist_ok=True)
        e = dict(os.environ, PYTHONUNBUFFERED="1")
        e.pop("SIFT_DATA_DIR", None)
        if env:
            for k, v in env.items():
                if v is None:
                    e.pop(k, None)
                else:
                    e[k] = v
        self.stderr_path = self.data_dir / "e2e-stderr.txt"
        self._stderr = open(self.stderr_path, "ab")
        app = [os.environ["SIFT_WIN_EXE"]] if os.environ.get("SIFT_WIN_EXE") else [PY, "-m", "sift"]   # an installed Sift
        self.proc = subprocess.Popen([*prefix, *app, "--headless", "--data-dir", str(self.data_dir),
                                      "--port", "0"], cwd=str(MAC), stdout=subprocess.PIPE, stderr=self._stderr,
                                     stdin=subprocess.DEVNULL, env=e, creationflags=NEW_GROUP)
        line = self._readline(startup_timeout)
        if not line.startswith("http://127.0.0.1:"):
            self.stop()
            raise RuntimeError(f"engine did not start: {line!r}\n{self.stderr()}")
        self.url = line
        self.port = int(line.split("//", 1)[1].split("/", 1)[0].split(":")[1])
        self.host = f"127.0.0.1:{self.port}"
        nonce = line.split("?t=", 1)[1]
        status, headers, _ = self.request("GET", f"/?t={nonce}")
        assert status == 303, status
        self.cookie = headers["set-cookie"].split(";", 1)[0]
        status, _, html = self.request("GET", "/")
        assert status == 200, status
        m = re.search(rb'<meta name="sift-csrf" content="([^"]+)"', html)
        assert m, "index.html has no CSRF meta"
        self.token = m.group(1).decode()

    def _readline(self, timeout: float) -> str:
        out: list[str] = []
        t = threading.Thread(target=lambda: out.append(self.proc.stdout.readline().decode().strip()), daemon=True)
        t.start()
        t.join(timeout)
        return out[0] if out else ""

    def stderr(self) -> str:
        try:
            return self.stderr_path.read_text(errors="replace")[-4000:]
        except OSError:
            return ""

    # ------------------------------------------------------------------------------------------------ HTTP
    def request(self, method: str, path: str, body: Optional[bytes] = None, headers: Optional[dict] = None,
                timeout: float = 120.0) -> tuple[int, dict, bytes]:
        c = http.client.HTTPConnection("127.0.0.1", self.port, timeout=timeout)
        h = {"Host": f"127.0.0.1:{self.port}"}
        if getattr(self, "cookie", None):
            h["Cookie"] = self.cookie
        h.update(headers or {})
        try:
            c.request(method, path, body=body, headers=h)
            r = c.getresponse()
            return r.status, {k.lower(): v for k, v in r.getheaders()}, r.read()
        finally:
            c.close()

    def rpc(self, method: str, *args: Any, timeout: float = 120.0) -> Any:
        status, _, data = self.request("POST", f"/api/{method}", json.dumps({"args": list(args)}).encode(),
                                       {"X-Sift-Token": self.token, "Content-Type": "application/json"}, timeout)
        j = json.loads(data)
        if not j.get("ok"):
            raise RpcError(method, status, j.get("e") or {})
        return j.get("v")

    # ------------------------------------------------------------------------------------------- workflow
    def download_models(self, ids: list, timeout: float = 900.0) -> list[dict]:
        """The UI's opt-in path: downloadModels(ids), then wait for every model to settle (ready / failed)."""
        self.rpc("downloadModels", ids)
        t0 = time.monotonic()
        while time.monotonic() - t0 < timeout:
            models = self.rpc("listModels")
            if all(m["state"] in ("ready", "failed", "absent") for m in models) and time.monotonic() - t0 > 0.5:
                return models
            time.sleep(0.5)
        raise TimeoutError(f"models did not settle in {timeout}s: {self.rpc('listModels')}")

    def add_root(self, path: Path) -> dict:
        return self.rpc("addRoot", {"source": "path", "path": str(path)})

    def wait_idle(self, timeout: float = 900.0, settle: int = 3) -> dict:
        """Until status().queue has no queued/running work and no scan, `settle` polls in a row."""
        t0 = time.monotonic()
        calm = 0
        q: dict = {}
        while time.monotonic() - t0 < timeout:
            if self.proc.poll() is not None:
                raise RuntimeError(f"engine exited with {self.proc.returncode}\n{self.stderr()}")
            st = self.rpc("status")
            q = st["queue"]
            busy = sum(l["queued"] + l["running"] for l in q["lanes"].values())
            scanning = bool(q["scanning"]) or any(r["state"] == "scanning" for r in st["roots"])
            calm = calm + 1 if (busy == 0 and not scanning and st["roots"]) else 0
            if calm >= settle:
                return st
            time.sleep(1.0)
        raise TimeoutError(f"queue not idle after {timeout}s: {json.dumps(q)[:2000]}")

    def search(self, q: str, **opts: Any) -> dict:
        o = {"mode": "submit", "limit": 50}
        o.update(opts)
        return self.rpc("search", q, o)

    def stop(self, timeout: float = 20.0) -> Optional[int]:
        if self.proc.poll() is None:
            exe = os.environ.get("SIFT_WIN_EXE")
            if exe:                                            # a program without a console: asked the way the installer asks it
                subprocess.run([exe, "--quit"], env=dict(os.environ, SIFT_DATA_DIR=str(self.data_dir)), timeout=40)
            else:
                ask_to_end(self.proc)
            try:
                self.proc.wait(timeout)
            except subprocess.TimeoutExpired:
                self.proc.kill()
                self.proc.wait(5)
        for s in (self.proc.stdout,):
            if s:
                s.close()
        self._stderr.close()
        return self.proc.returncode


def journal_net_log(data_dir: Path) -> list[dict]:
    """The journal's net_log rows (every host contact attempt SocketGuard saw), read after the app stopped."""
    import sqlite3
    conn = sqlite3.connect(f"file:{Path(data_dir) / 'journal.sqlite3'}?mode=ro", uri=True)
    try:
        conn.row_factory = sqlite3.Row
        return [dict(r) for r in conn.execute("SELECT at, host, purpose, allowed FROM net_log ORDER BY at")]
    finally:
        conn.close()


# ------------------------------------------------------------------------------------------- assertions
def box_center_inside(got: list, want: list, margin: float = 0.03) -> bool:
    """OCR boxes are approximate: the centre of the engine's box must fall inside the drawn text's box (+margin)."""
    cx, cy = got[0] + got[2] / 2, got[1] + got[3] / 2
    x, y, w, h = want
    return x - margin <= cx <= x + w + margin and y - margin <= cy <= y + h + margin


def check_entry(app: MacApp, e: dict, top: int = 5) -> tuple[bool, str, dict]:
    """Run one manifest query; -> (ok, message, details). Text queries: the fixture must be in the top `top` with the
    expected reason kind (t within +-2 s, page and line exact, box centre inside the drawn text). Filter-only
    queries (expected reason None) have no relevance order (newest first): the fixture must be in the result set.
    mustNotMatch: the fixture must not be returned at all."""
    t0 = time.monotonic()
    res = app.search(e["query"], limit=200 if (e.get("expect") or {}).get("reasonKind") is None else 50)
    ms = (time.monotonic() - t0) * 1000
    rels = [unicodedata.normalize("NFC", h["relPath"]) for h in res["hits"]]
    want = unicodedata.normalize("NFC", e["file"])      # APFS keeps names as written (NFD here); compare as text
    pos = rels.index(want) if want in rels else -1
    hit = res["hits"][pos] if pos >= 0 else None
    reason = (hit or {}).get("reason") or {}
    info = {"pos": pos, "total": res["total"], "tier": res["tier"], "ms": round(ms, 1), "top": rels[:5],
            "reason": {k: reason.get(k) for k in ("kind", "t", "page", "line", "box", "symbol", "snippetHtml")
                       if reason.get(k) is not None}}
    if e.get("mustNotMatch"):
        return pos == -1, ("not returned" if pos == -1 else f"returned at {pos}"), info
    exp = e["expect"]
    if exp.get("reasonKind") is None:
        return pos >= 0, ("in the result set" if pos >= 0 else "missing from the result set"), info
    if not 0 <= pos < top:
        return False, f"not in top {top} (pos {pos})", info
    problems = []
    if reason.get("kind") != exp["reasonKind"]:
        problems.append(f"reason {reason.get('kind')!r} != {exp['reasonKind']!r}")
    if "<mark>" not in (reason.get("snippetHtml") or ""):
        problems.append("snippet has no <mark>")
    if "t" in exp and (reason.get("t") is None or abs(reason["t"] - exp["t"]) > 2.0):
        problems.append(f"t {reason.get('t')} not within 2 s of {exp['t']}")
    if "page" in exp and reason.get("page") != exp["page"]:
        problems.append(f"page {reason.get('page')} != {exp['page']}")
    if "line" in exp and reason.get("line") != exp["line"]:
        problems.append(f"line {reason.get('line')} != {exp['line']}")
    if "box" in exp and exp["box"] and (not reason.get("box") or not box_center_inside(reason["box"], exp["box"])):
        problems.append(f"box {reason.get('box')} not on the drawn text {exp['box']}")
    return not problems, "; ".join(problems) or f"top {pos + 1}", info
