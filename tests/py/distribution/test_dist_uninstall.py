"""scripts/uninstall.sh (docs/SPEC.md §13.3): quits Sift, then removes the four data paths of §3.15 and
~/Applications/Sift.app after a typed "yes"; never touches anything else."""
from __future__ import annotations

import os
import shutil
import subprocess
import time
from pathlib import Path

import pytest

from dist_helper import IS_MAC, SCRIPTS, SUPPORT_REL, env_for, fake_app_root

pytestmark = pytest.mark.skipif(not IS_MAC, reason="macOS scripts")


def populate(home: Path) -> list[Path]:
    paths = [home / SUPPORT_REL, home / "Library" / "Caches" / "Sift", home / "Library" / "Logs" / "Sift",
             home / "Library" / "WebKit" / "local.sift.app", home / "Applications" / "Sift.app",
             home / "Library" / "Caches" / "local.sift.app",
             home / "Library" / "Saved Application State" / "local.sift.app.savedState"]
    for p in paths:
        (p / "sub").mkdir(parents=True)
        (p / "sub" / "f").write_text("x")
    (home / SUPPORT_REL / "index.sqlite3").write_text("db")
    (home / SUPPORT_REL / "models" / "whisper").mkdir(parents=True)
    os.chmod(home / SUPPORT_REL / "models", 0o500)          # read-only dir: still removed
    return paths


def bystanders(home: Path) -> list[Path]:
    keep = [home / "Documents" / "mine.txt", home / "Library" / "Caches" / "SiftOther" / "f",
            home / "Library" / "Application Support" / "Other" / "f", home / "Applications" / "Other.app" / "f"]
    for p in keep:
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text("keep")
    return keep


def run(home: Path, answer: str, script: Path = SCRIPTS / "uninstall.sh") -> subprocess.CompletedProcess:
    return subprocess.run([str(script)], env=env_for(home), input=answer, capture_output=True, text=True, timeout=60)


def test_anything_but_yes_removes_nothing(tmp_path):
    paths = populate(tmp_path)
    for answer in ("", "no\n", "y\n", "YES\n"):
        r = run(tmp_path, answer)
        assert r.returncode == 1
        assert "Nothing was removed." in r.stdout
        assert all(p.exists() for p in paths)


def test_yes_removes_all_sift_data_and_nothing_else(tmp_path):
    paths = populate(tmp_path)
    keep = bystanders(tmp_path)
    r = run(tmp_path, "yes\n")
    assert r.returncode == 0, r.stderr
    assert "Sift was removed." in r.stdout
    for p in paths:
        assert not p.exists(), p
    for p in keep:
        assert p.read_text() == "keep"
    assert "never" not in r.stderr


def test_lists_what_it_will_remove(tmp_path):
    populate(tmp_path)
    r = run(tmp_path, "no\n")
    assert str(tmp_path / SUPPORT_REL) in r.stdout
    assert str(tmp_path / "Applications" / "Sift.app") in r.stdout
    assert "Your own files and folders are not touched." in r.stdout


def _spawn(argv0: str) -> subprocess.Popen:
    return subprocess.Popen(["/bin/bash", "-c", f'exec -a "{argv0}" /bin/sleep 30'])


def _wait_gone(p: subprocess.Popen, timeout: float = 15) -> bool:
    t0 = time.monotonic()
    while time.monotonic() - t0 < timeout:
        if p.poll() is not None:
            return True
        time.sleep(0.1)
    return False


def test_quits_a_running_sift_first(tmp_path):
    populate(tmp_path)
    p = _spawn("python -m sift")
    try:
        time.sleep(0.2)
        (tmp_path / SUPPORT_REL / "sift.lock").write_text(str(p.pid))
        r = run(tmp_path, "yes\n")
        assert r.returncode == 0, r.stderr
        assert "Quitting Sift" in r.stdout
        assert _wait_gone(p)
    finally:
        if p.poll() is None:
            p.kill()


def test_does_not_kill_an_unrelated_process_with_a_stale_pid(tmp_path):
    populate(tmp_path)
    p = _spawn("not-the-app")
    try:
        time.sleep(0.2)
        (tmp_path / SUPPORT_REL / "sift.lock").write_text(str(p.pid))
        r = run(tmp_path, "yes\n")
        assert r.returncode == 0
        assert "Quitting Sift" not in r.stdout
        assert p.poll() is None
    finally:
        p.kill()


def test_clone_is_left_in_place_and_named(tmp_path):
    home = tmp_path / "home"
    populate(home)
    clone = fake_app_root(tmp_path)
    (home / SUPPORT_REL / "launch-target").write_text(f"{clone.resolve()}/scripts/run.sh\n")
    r = run(home, "yes\n", clone / "scripts" / "uninstall.sh")
    assert r.returncode == 0
    assert (clone / "scripts" / "setup.sh").is_file()
    assert str(clone.resolve()) in r.stdout and "left in place" in r.stdout
    assert r.stdout.count("left in place") == 1


def test_uninstall_from_the_installed_copy_removes_it(tmp_path):
    """install.sh puts the app at ~/Library/Application Support/Sift/app; its own uninstall.sh deletes it too."""
    home = tmp_path / "home"
    populate(home)
    app = home / SUPPORT_REL / "app"
    (app / "scripts").mkdir(parents=True)
    shutil.copy2(SCRIPTS / "uninstall.sh", app / "scripts" / "uninstall.sh")
    (app / ".venv" / "bin").mkdir(parents=True)
    (home / SUPPORT_REL / "launch-target").write_text(f"{app}/scripts/run.sh\n")
    r = run(home, "yes\n", app / "scripts" / "uninstall.sh")
    assert r.returncode == 0, r.stderr
    assert not (home / SUPPORT_REL).exists()
    assert "left in place" not in r.stdout


def test_nothing_installed(tmp_path):
    r = run(tmp_path, "yes\n")
    assert r.returncode == 0
    assert "already gone" in r.stdout
