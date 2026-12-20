"""Shared helpers for the Mac distribution tests (P14: scripts/{setup,run,uninstall}.sh, site/install.sh.tmpl,
mac/launcher/). Every test runs with a temporary HOME, so nothing touches the real ~/Library or ~/Applications."""
from __future__ import annotations

import os
import shutil
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
SCRIPTS = ROOT / "scripts"
LAUNCHER = ROOT / "mac" / "launcher"
VENV_PY = ROOT / ".venv" / "bin" / "python"
SUPPORT_REL = Path("Library") / "Application Support" / "Sift"
IS_MAC = sys.platform == "darwin"


def has_clt() -> bool:
    if not IS_MAC:
        return False
    sys.path.insert(0, str(LAUNCHER))
    try:
        import make_launcher  # type: ignore
        return make_launcher.clt_clang() is not None and make_launcher.sdk_path() is not None
    finally:
        sys.path.remove(str(LAUNCHER))


def env_for(home: Path, **extra: str) -> dict:
    env = dict(os.environ)
    for k in ("SIFT_PYTHON", "SIFT_DATA_DIR", "PYTHONPATH", "PYTHONHOME", "SIFT_INSTALL_URL"):
        env.pop(k, None)
    env["HOME"] = str(home)
    env["SIFT_LAUNCHER_NO_ALERT"] = "1"
    env["SIFT_UNINSTALL_SKIP_SYSTEM"] = "1"
    env.update(extra)
    return env


def fake_app_root(base: Path, *, with_lock: bool = True) -> Path:
    """A minimal Sift folder: the real scripts plus the files setup's preflight looks for."""
    root = base / "app-root"
    (root / "scripts").mkdir(parents=True)
    for name in ("setup.sh", "run.sh", "uninstall.sh"):
        shutil.copy2(SCRIPTS / name, root / "scripts" / name)
    (root / "mac" / "sift").mkdir(parents=True)
    (root / "mac" / "sift" / "__init__.py").write_text("")
    (root / "mac" / "sift" / "__main__.py").write_text("")
    if with_lock:
        shutil.copy2(ROOT / "requirements.lock.txt", root / "requirements.lock.txt")
    return root


def fake_bin(base: Path, scripts: dict[str, str]) -> Path:
    """A directory of fake commands (name -> sh body) to put first on PATH."""
    d = base / "fakebin"
    d.mkdir(exist_ok=True)
    for name, body in scripts.items():
        p = d / name
        p.write_text("#!/bin/sh\n" + body + "\n")
        p.chmod(0o755)
    return d


def bash(script: str, *, env: dict, cwd: Path | None = None, stdin: str | None = None,
         timeout: float = 120) -> subprocess.CompletedProcess:
    return subprocess.run(["/bin/bash", "-c", script], env=env, cwd=cwd, input=stdin, capture_output=True,
                          text=True, timeout=timeout)


def snapshot(*dirs: Path) -> set[str]:
    out: set[str] = set()
    for d in dirs:
        for p in d.rglob("*"):
            out.add(str(p))
    return out


def build_launcher(out: Path) -> Path:
    r = subprocess.run([sys.executable, str(LAUNCHER / "make_launcher.py"), "--out", str(out)], capture_output=True,
                       text=True, timeout=300)
    assert r.returncode == 0, r.stderr
    return out / "Sift.app"


def cdhash(app: Path) -> str:
    r = subprocess.run(["/usr/bin/codesign", "-dvvv", str(app)], capture_output=True, text=True)
    for line in r.stderr.splitlines():
        if line.startswith("CDHash="):
            return line.split("=", 1)[1]
    return ""
