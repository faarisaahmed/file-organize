"""Sift.app launcher (mac/launcher/, docs/SPEC.md §13.3): built with the Command Line Tools only, path-free, ad-hoc
signed, reproducible (setup.sh compares cdhashes), and it runs the install named by launch-target in-process."""
from __future__ import annotations

import json
import os
import plistlib
import shutil
import subprocess
from pathlib import Path

import pytest

from dist_helper import (IS_MAC, LAUNCHER, ROOT, SCRIPTS, SUPPORT_REL, VENV_PY, build_launcher, cdhash, env_for,
                         has_clt)

pytestmark = pytest.mark.skipif(not (IS_MAC and has_clt()), reason="needs macOS with the Command Line Tools")


@pytest.fixture(scope="module")
def app(tmp_path_factory) -> Path:
    return build_launcher(tmp_path_factory.mktemp("launcher"))


def stub(app: Path) -> Path:
    return app / "Contents" / "MacOS" / "Sift"


def test_bundle_identity_and_signature(app):
    with open(app / "Contents" / "Info.plist", "rb") as f:
        info = plistlib.load(f)
    assert info["CFBundleIdentifier"] == "local.sift.app"
    assert info["CFBundleExecutable"] == "Sift"
    assert info["CFBundleName"] == "Sift"
    assert info["LSMinimumSystemVersion"] == "13.0"
    assert info["NSHighResolutionCapable"] is True
    assert info["CFBundleIconFile"] == "Sift"
    assert (app / "Contents" / "Resources" / "Sift.icns").stat().st_size > 1000
    for key in ("NSDocumentsFolderUsageDescription", "NSDesktopFolderUsageDescription",
                "NSDownloadsFolderUsageDescription", "NSRemovableVolumesUsageDescription"):
        assert "Sift" in info[key]
    r = subprocess.run(["/usr/bin/codesign", "--verify", "--strict", "--verbose=2", str(app)], capture_output=True,
                       text=True)
    assert r.returncode == 0, r.stderr
    d = subprocess.run(["/usr/bin/codesign", "-dvvv", str(app)], capture_output=True, text=True).stderr
    assert "Signature=adhoc" in d
    assert "Identifier=local.sift.app" in d
    arch = subprocess.run(["/usr/bin/lipo", "-archs", str(stub(app))], capture_output=True, text=True).stdout.split()
    assert arch == ["arm64"]


def test_stub_contains_no_install_paths(app):
    data = stub(app).read_bytes()
    for needle in (b"/Users/", b"/opt/homebrew", b"pyenv", b".venv", b"libpython3", b"Python.framework", str(ROOT).encode(),
                   str(Path.home()).encode()):
        assert needle not in data, needle
    assert b"/Library/Application Support/Sift/launch-target" in data


def test_build_is_reproducible(app, tmp_path):
    """setup.sh replaces ~/Applications/Sift.app only when the cdhash changes, so the same sources must give the
    same signature (otherwise every update would make macOS ask for folder access again)."""
    again = build_launcher(tmp_path)
    assert cdhash(again) and cdhash(again) == cdhash(app)


def test_info_plist_is_copied_unchanged(app):
    assert (app / "Contents" / "Info.plist").read_bytes() == (LAUNCHER / "Info.plist").read_bytes()


def test_without_launch_target_explains_setup(app, tmp_path):
    r = subprocess.run([str(stub(app))], env=env_for(tmp_path), capture_output=True, text=True, timeout=30)
    assert r.returncode == 1
    assert "isn't set up on this Mac yet" in r.stderr
    assert "install.sh | bash" in r.stderr


def test_moved_install_is_explained(app, tmp_path):
    support = tmp_path / SUPPORT_REL
    support.mkdir(parents=True)
    (support / "launch-target").write_text(str(tmp_path / "gone" / "scripts" / "run.sh") + "\n")
    r = subprocess.run([str(stub(app))], env=env_for(tmp_path), capture_output=True, text=True, timeout=30)
    assert r.returncode == 1
    assert "moved or was deleted" in r.stderr


PROBE = r'''
import json, os, sys
from Foundation import NSBundle
json.dump({"exe": sys.executable, "prefix": sys.prefix, "argv": sys.argv[1:], "cwd": os.getcwd(),
           "bundle": str(NSBundle.mainBundle().bundleIdentifier()), "pythonpath": os.environ.get("PYTHONPATH"),
           "path": os.environ.get("PATH"), "pid": os.getpid()},
          open(os.environ["PROBE_OUT"], "w"))
sys.exit(int(os.environ.get("PROBE_RC", "0")))
'''


def install_with_probe(home: Path, base: Path) -> Path:
    """An install whose `sift` package is a probe, using the real run.sh and (read-only) the repo's venv."""
    root = base / "install"
    (root / "scripts").mkdir(parents=True)
    shutil.copy2(SCRIPTS / "run.sh", root / "scripts" / "run.sh")
    (root / "mac" / "sift").mkdir(parents=True)
    (root / "mac" / "sift" / "__init__.py").write_text("")
    (root / "mac" / "sift" / "__main__.py").write_text(PROBE)
    (root / ".venv").symlink_to(ROOT / ".venv")
    support = home / SUPPORT_REL
    support.mkdir(parents=True)
    (support / "launch-target").write_text(str(root / "scripts" / "run.sh") + "\n")
    return root


@pytest.mark.skipif(not VENV_PY.exists(), reason="needs the repo .venv")
def test_runs_python_in_process_with_the_bundle_identity(app, tmp_path):
    home = tmp_path / "home"
    root = install_with_probe(home, tmp_path)
    out = tmp_path / "probe.json"
    r = subprocess.run([str(stub(app)), "-psn_0_12345", "--browser", "two words"],
                       env=env_for(home, PROBE_OUT=str(out), PATH="/usr/bin:/bin"), capture_output=True, text=True,
                       timeout=60)
    assert r.returncode == 0, r.stderr
    p = json.loads(out.read_text())
    assert p["exe"] == str(root / ".venv" / "bin" / "python")
    assert p["prefix"] == str(root / ".venv")                 # the venv is active
    assert p["argv"] == ["--browser", "two words"]            # -psn_ dropped, the rest passed through
    assert p["bundle"] == "local.sift.app"                    # same process as the stub: macOS sees "Sift"
    assert p["cwd"] == str((root / "mac").resolve())
    assert p["pythonpath"] == str((root / "mac").resolve())
    assert "/opt/homebrew/bin" in p["path"].split(":")        # Finder's minimal PATH gets Homebrew (ffmpeg)


@pytest.mark.skipif(not VENV_PY.exists(), reason="needs the repo .venv")
def test_nonzero_exit_is_reported(app, tmp_path):
    home = tmp_path / "home"
    install_with_probe(home, tmp_path)
    r = subprocess.run([str(stub(app))], env=env_for(home, PROBE_OUT=str(tmp_path / "p.json"), PROBE_RC="3"),
                       capture_output=True, text=True, timeout=60)
    assert r.returncode == 3
    assert "stopped unexpectedly (exit code 3)" in r.stderr


def test_falls_back_to_exec_run_sh_without_libpython(app, tmp_path):
    """A Python without a shared library cannot run in-process; the stub then execs run.sh with the arguments."""
    home = tmp_path / "home"
    root = tmp_path / "install"
    (root / "scripts").mkdir(parents=True)
    log = tmp_path / "args.txt"
    run_sh = root / "scripts" / "run.sh"
    run_sh.write_text(f'''#!/bin/bash
if [ "$1" = "--print-launch-config" ]; then
  echo "python=/usr/bin/true"; echo "libpython="; echo "cwd=/"; exit 0
fi
printf '%s\\n' "$@" > "{log}"
exit 7
''')
    run_sh.chmod(0o755)
    (home / SUPPORT_REL).mkdir(parents=True)
    (home / SUPPORT_REL / "launch-target").write_text(f"{run_sh}\n")
    r = subprocess.run([str(stub(app)), "-psn_0_1", "--headless"], env=env_for(home), capture_output=True, text=True,
                       timeout=30)
    assert r.returncode == 7
    assert log.read_text().split("\n")[:1] == ["--headless"]


def test_run_sh_refusal_reaches_the_user(app, tmp_path):
    """An install whose setup never finished: the real run.sh refuses and says what to run."""
    home = tmp_path / "home"
    root = tmp_path / "install"
    (root / "scripts").mkdir(parents=True)
    shutil.copy2(SCRIPTS / "run.sh", root / "scripts" / "run.sh")
    (home / SUPPORT_REL).mkdir(parents=True)
    (home / SUPPORT_REL / "launch-target").write_text(f"{root / 'scripts' / 'run.sh'}\n")
    r = subprocess.run([str(stub(app))], env=env_for(home), capture_output=True, text=True, timeout=30)
    assert r.returncode == 1
    assert "not set up" in r.stderr and "setup.sh" in r.stderr


def test_make_launcher_check_reports_ready():
    r = subprocess.run(["/usr/bin/env", "python3", str(LAUNCHER / "make_launcher.py"), "--check"],
                       capture_output=True, text=True, timeout=60)
    assert r.returncode == 0, r.stdout + r.stderr


def test_built_bundle_is_gitignored():
    r = subprocess.run(["git", "check-ignore", "-q", str(LAUNCHER / "Sift.app" / "Contents" / "MacOS" / "Sift")],
                       cwd=ROOT, capture_output=True)
    assert r.returncode == 0, "mac/launcher/Sift.app must never be committed (§4: built by release.yml)"
    assert os.access(LAUNCHER / "make_launcher.py", os.R_OK)
