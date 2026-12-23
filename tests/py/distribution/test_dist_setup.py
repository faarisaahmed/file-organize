"""scripts/setup.sh and scripts/run.sh (docs/SPEC.md §13.3): a preflight that changes nothing and names every missing
item with its fix, the launch-target, and the cdhash rule for ~/Applications/Sift.app.

Functions are tested by sourcing setup.sh (it only runs main() when executed). The full install (network, ~450 MB)
runs only with SIFT_TEST_FULL_SETUP=1."""
from __future__ import annotations

import os
import shutil
import stat
import subprocess
from pathlib import Path

import pytest

from dist_helper import (IS_MAC, ROOT, SCRIPTS, SUPPORT_REL, bash, build_launcher, cdhash, env_for, fake_app_root,
                         fake_bin, has_clt, snapshot)

pytestmark = pytest.mark.skipif(not IS_MAC, reason="macOS scripts")

PY310_MSG = ("Python 3.10 not found. Install the python.org 3.10.11 macOS installer "
             "(python.org/downloads/release/python-31011/) or run `brew install python@3.10`, then run this again.")
MAC_MSG = "Sift needs an Apple Silicon Mac with macOS 13 or newer."
FFMPEG_MSG = ("Speech and text in videos need ffmpeg: `brew install ffmpeg` (requires Homebrew from brew.sh). "
              "You can add it later.")


@pytest.mark.parametrize("name", ["setup.sh", "run.sh", "uninstall.sh"])
def test_scripts_parse_and_are_executable(name):
    p = SCRIPTS / name
    assert os.access(p, os.X_OK)
    r = subprocess.run(["/bin/bash", "-n", str(p)], capture_output=True, text=True)
    assert r.returncode == 0, r.stderr


def test_no_personal_paths_in_scripts():
    for p in [SCRIPTS / "setup.sh", SCRIPTS / "run.sh", SCRIPTS / "uninstall.sh", ROOT / "site" / "install.sh.tmpl"]:
        text = p.read_text()
        assert "/Users/" not in text, p


def test_check_on_this_mac_passes_and_changes_nothing(tmp_path):
    home = tmp_path / "home"
    home.mkdir()
    root = fake_app_root(tmp_path)
    before = snapshot(tmp_path)
    r = subprocess.run([str(root / "scripts" / "setup.sh"), "--check"], env=env_for(home), capture_output=True,
                       text=True, timeout=120)
    assert r.returncode == 0, r.stdout + r.stderr
    assert "nothing is changed yet" in r.stdout
    assert "Python 3.10" in r.stdout
    assert snapshot(tmp_path) == before                       # no .venv, no launch-target, no Sift.app


def test_every_missing_item_is_listed_at_once_and_nothing_changes(tmp_path):
    home = tmp_path / "home"
    home.mkdir()
    root = fake_app_root(tmp_path)
    fb = fake_bin(tmp_path, {
        "sw_vers": 'echo 12.7.1',
        "df": 'printf "Filesystem 1024-blocks Used Available Capacity Mounted\\n/dev/x 100 99 1048576 99%% /\\n"',
    })
    before = snapshot(tmp_path)
    env = env_for(home, PATH=f"{fb}:{os.environ['PATH']}", SIFT_PYTHON="/nonexistent/python3.10")
    r = subprocess.run([str(root / "scripts" / "setup.sh")], env=env, capture_output=True, text=True, timeout=120)
    assert r.returncode == 1
    assert MAC_MSG in r.stdout
    assert "SIFT_PYTHON is set to /nonexistent/python3.10" in r.stdout
    assert "Sift needs 2 GB free (about 1 GB free now)" in r.stdout
    assert "Nothing was changed." in r.stdout
    assert snapshot(tmp_path) == before


def test_intel_mac_is_refused(tmp_path):
    root = fake_app_root(tmp_path)
    fb = fake_bin(tmp_path, {"uname": 'if [ "$1" = "-m" ]; then echo x86_64; else echo Darwin; fi',
                             "sysctl": 'echo 0'})
    env = env_for(tmp_path, PATH=f"{fb}:{os.environ['PATH']}")
    r = subprocess.run([str(root / "scripts" / "setup.sh"), "--check"], env=env, capture_output=True, text=True,
                       timeout=120)
    assert r.returncode == 1
    assert MAC_MSG in r.stdout


def test_rosetta_shell_on_apple_silicon_is_accepted(tmp_path):
    root = fake_app_root(tmp_path)
    fb = fake_bin(tmp_path, {"uname": 'if [ "$1" = "-m" ]; then echo x86_64; else echo Darwin; fi',
                             "sysctl": 'echo 1'})
    env = env_for(tmp_path, PATH=f"{fb}:{os.environ['PATH']}")
    r = subprocess.run([str(root / "scripts" / "setup.sh"), "--check"], env=env, capture_output=True, text=True,
                       timeout=120)
    assert MAC_MSG not in r.stdout


def test_missing_python_message_is_the_spec_text(tmp_path):
    root = fake_app_root(tmp_path)
    r = bash(f'source "{root}/scripts/setup.sh"; python_candidates() {{ echo /nonexistent/python3.10; }}; '
             'preflight && echo rc=0 || echo "rc=$?"', env=env_for(tmp_path))
    assert PY310_MSG in r.stdout
    assert "rc=1" in r.stdout


def test_wrong_python_version_is_not_accepted(tmp_path):
    other = shutil.which("python3.11") or shutil.which("python3.13") or "/usr/bin/false"
    root = fake_app_root(tmp_path)
    r = bash(f'source "{root}/scripts/setup.sh"; python_candidates() {{ echo "{other}"; }}; preflight && echo rc=0 || echo "rc=$?"',
             env=env_for(tmp_path))
    assert PY310_MSG in r.stdout
    assert "rc=1" in r.stdout


def test_ffmpeg_is_optional(tmp_path):
    root = fake_app_root(tmp_path)
    r = bash(f'source "{root}/scripts/setup.sh"; find_ffmpeg() {{ :; }}; rc=0; preflight || rc=$?; echo "rc=$rc ff=$HAVE_FFMPEG"',
             env=env_for(tmp_path))
    assert FFMPEG_MSG in r.stdout
    assert "rc=0 ff=0" in r.stdout


def test_incomplete_folder_is_refused(tmp_path):
    root = fake_app_root(tmp_path, with_lock=False)
    r = subprocess.run([str(root / "scripts" / "setup.sh"), "--check"], env=env_for(tmp_path), capture_output=True,
                       text=True, timeout=120)
    assert r.returncode == 1
    assert "This Sift folder is incomplete" in r.stdout


def test_sudo_is_refused(tmp_path):
    root = fake_app_root(tmp_path)
    fb = fake_bin(tmp_path, {"id": 'if [ "$1" = "-u" ]; then echo 0; else /usr/bin/id "$@"; fi'})
    env = env_for(tmp_path, PATH=f"{fb}:{os.environ['PATH']}")
    r = subprocess.run([str(root / "scripts" / "setup.sh"), "--check"], env=env, capture_output=True, text=True,
                       timeout=120)
    assert r.returncode == 1
    assert "not with sudo" in r.stdout


def test_unknown_option(tmp_path):
    r = subprocess.run([str(SCRIPTS / "setup.sh"), "--bogus"], env=env_for(tmp_path), capture_output=True, text=True)
    assert r.returncode == 2


def test_launch_target_is_private_and_points_at_run_sh(tmp_path):
    home = tmp_path / "home"
    root = fake_app_root(tmp_path)
    r = bash(f'source "{root}/scripts/setup.sh"; write_launch_target', env=env_for(home))
    assert r.returncode == 0, r.stderr
    support = home / SUPPORT_REL
    target = support / "launch-target"
    assert target.read_text() == f"{root.resolve()}/scripts/run.sh\n"
    assert stat.S_IMODE(target.stat().st_mode) == 0o600
    assert stat.S_IMODE(support.stat().st_mode) == 0o700
    assert [p.name for p in support.iterdir()] == ["launch-target"]          # no temp file left behind


def test_run_sh_explains_missing_setup(tmp_path):
    root = fake_app_root(tmp_path)
    r = subprocess.run([str(root / "scripts" / "run.sh")], env=env_for(tmp_path), capture_output=True, text=True)
    assert r.returncode == 1
    assert "not set up" in r.stderr and "setup.sh" in r.stderr


@pytest.mark.skipif(not (ROOT / ".venv" / "bin" / "python").exists(), reason="needs the repo .venv")
def test_run_sh_launch_config(tmp_path):
    root = fake_app_root(tmp_path)
    (root / ".venv").symlink_to(ROOT / ".venv")
    r = subprocess.run([str(root / "scripts" / "run.sh"), "--print-launch-config"],
                       env=env_for(tmp_path, PATH="/usr/bin:/bin"), capture_output=True, text=True)
    assert r.returncode == 0, r.stderr
    cfg = dict(line.split("=", 1) for line in r.stdout.splitlines())
    real = root.resolve()
    assert cfg["python"] == f"{real}/.venv/bin/python"
    assert cfg["cwd"] == cfg["pythonpath"] == f"{real}/mac"
    assert cfg["libpython"] and Path(cfg["libpython"]).is_file()
    assert cfg["path"].split(":")[:2] == ["/usr/bin", "/bin"] and "/opt/homebrew/bin" in cfg["path"].split(":")


# --- ~/Applications/Sift.app ------------------------------------------------------------------------------------

needs_clt = pytest.mark.skipif(not has_clt(), reason="needs the Command Line Tools to build Sift.app")


@pytest.fixture(scope="module")
def built_app(tmp_path_factory) -> Path:
    return build_launcher(tmp_path_factory.mktemp("built"))


def install(root: Path, home: Path, body: str = "install_launcher") -> subprocess.CompletedProcess:
    # register_app is stubbed: temporary bundles must not end up in the LaunchServices database
    return bash(f'source "{root}/scripts/setup.sh"; register_app() {{ echo "registered $1"; }}; {body}',
                env=env_for(home))


@needs_clt
def test_launcher_installed_then_kept_when_unchanged(tmp_path, built_app):
    home = tmp_path / "home"
    root = fake_app_root(tmp_path)
    shutil.copytree(built_app, root / "mac" / "launcher" / "Sift.app", symlinks=True)
    r = install(root, home)
    assert r.returncode == 0, r.stderr
    assert "Sift.app installed" in r.stdout
    dest = home / "Applications" / "Sift.app"
    assert f"registered {dest}" in r.stdout
    assert cdhash(dest) == cdhash(built_app)
    assert subprocess.run(["/usr/bin/codesign", "--verify", "--strict", str(dest)]).returncode == 0
    ino = (dest / "Contents" / "MacOS" / "Sift").stat().st_ino
    r = install(root, home)
    assert "already up to date" in r.stdout
    assert (dest / "Contents" / "MacOS" / "Sift").stat().st_ino == ino      # untouched: TCC grants survive


@needs_clt
def test_launcher_replaced_when_signature_differs(tmp_path, built_app):
    home = tmp_path / "home"
    root = fake_app_root(tmp_path)
    src = root / "mac" / "launcher" / "Sift.app"
    shutil.copytree(built_app, src, symlinks=True)
    install(root, home)
    # A different launcher build (here: the same bundle re-signed with an extra resource) has another cdhash.
    (src / "Contents" / "Resources" / "extra.txt").write_text("v2")
    subprocess.run(["/usr/bin/codesign", "--force", "--sign", "-", "--identifier", "local.sift.app", str(src)],
                   check=True, capture_output=True)
    assert cdhash(src) != cdhash(built_app)
    r = install(root, home)
    assert "Sift.app updated" in r.stdout
    dest = home / "Applications" / "Sift.app"
    assert cdhash(dest) == cdhash(src)
    assert not (home / "Applications" / ".Sift.app.new").exists()


@needs_clt
def test_foreign_app_with_the_same_name_is_left_alone(tmp_path, built_app):
    home = tmp_path / "home"
    root = fake_app_root(tmp_path)
    shutil.copytree(built_app, root / "mac" / "launcher" / "Sift.app", symlinks=True)
    other = home / "Applications" / "Sift.app" / "Contents"
    other.mkdir(parents=True)
    import plistlib
    with open(other / "Info.plist", "wb") as f:
        plistlib.dump({"CFBundleIdentifier": "com.example.other"}, f)
    r = install(root, home)
    assert "belongs to another app" in r.stdout
    with open(other / "Info.plist", "rb") as f:
        assert plistlib.load(f)["CFBundleIdentifier"] == "com.example.other"


@needs_clt
def test_tampered_launcher_is_not_installed(tmp_path, built_app):
    home = tmp_path / "home"
    root = fake_app_root(tmp_path)
    src = root / "mac" / "launcher" / "Sift.app"
    shutil.copytree(built_app, src, symlinks=True)
    with open(src / "Contents" / "MacOS" / "Sift", "ab") as f:
        f.write(b"\0tampered")
    r = install(root, home)
    assert "damaged" in r.stdout
    assert not (home / "Applications" / "Sift.app").exists()


def test_no_launcher_and_no_developer_tools_points_to_run_sh(tmp_path):
    home = tmp_path / "home"
    root = fake_app_root(tmp_path)
    r = install(root, home, 'has_clt() { return 1; }; install_launcher /usr/bin/python3')
    assert r.returncode == 0
    assert "no developer tools" in r.stdout and "scripts/run.sh" in r.stdout
    assert not (home / "Applications").exists()


@needs_clt
def test_clone_without_prebuilt_launcher_builds_one(tmp_path):
    home = tmp_path / "home"
    root = fake_app_root(tmp_path)
    shutil.copytree(ROOT / "mac" / "launcher", root / "mac" / "launcher",
                    ignore=shutil.ignore_patterns("Sift.app", "__pycache__"))
    (root / "site" / "app" / "icons").mkdir(parents=True)
    r = install(root, home, 'install_launcher /usr/bin/python3')
    assert r.returncode == 0, r.stdout + r.stderr
    assert "building one" in r.stdout
    assert (home / "Applications" / "Sift.app" / "Contents" / "MacOS" / "Sift").is_file()


@needs_clt
def test_clone_builds_the_app_again_when_an_update_changed_its_sources(tmp_path, built_app):
    home = tmp_path / "home"
    root = fake_app_root(tmp_path)
    src = root / "mac" / "launcher"
    shutil.copytree(ROOT / "mac" / "launcher", src, ignore=shutil.ignore_patterns("Sift.app", "__pycache__"))
    shutil.copytree(built_app, src / "Sift.app", symlinks=True)
    os.utime(src / "stub.m", (1, 1))
    dest = home / "Applications" / "Sift.app"
    body = "install_launcher /usr/bin/python3"
    assert "Sift.app installed" in install(root, home, body).stdout
    (src / "Sift.icns").write_bytes((src / "Sift.icns").read_bytes() + b"new icon")
    r = install(root, home, body)                                            # a release: its Sift.app is the one to use
    assert "already up to date" in r.stdout
    (root / ".git").mkdir()
    r = install(root, home, body)
    assert "building it again" in r.stdout and "Sift.app updated" in r.stdout, r.stdout + r.stderr
    assert (dest / "Contents" / "Resources" / "Sift.icns").read_bytes().endswith(b"new icon")
    r = install(root, home, body)
    assert "building it again" not in r.stdout and "already up to date" in r.stdout


# --- the real thing (network) -----------------------------------------------------------------------------------

@pytest.mark.slow
@pytest.mark.skipif(os.environ.get("SIFT_TEST_FULL_SETUP") != "1", reason="set SIFT_TEST_FULL_SETUP=1 (downloads ~450 MB)")
def test_full_setup_into_a_fresh_clone(tmp_path):
    home = tmp_path / "home"
    home.mkdir()
    clone = tmp_path / "clone"
    subprocess.run(["git", "clone", "-q", "--depth", "1", f"file://{ROOT}", str(clone)], check=True)
    try:
        r = subprocess.run([str(clone / "scripts" / "setup.sh")], env=env_for(home), capture_output=True, text=True,
                           timeout=3600)
    finally:   # setup registered the temporary bundle with LaunchServices; take it out again
        lsr = ("/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/"
               "lsregister")
        subprocess.run([lsr, "-u", str(home / "Applications" / "Sift.app")], capture_output=True)
    assert r.returncode == 0, r.stdout[-3000:] + r.stderr[-3000:]
    assert (home / "Applications" / "Sift.app" / "Contents" / "MacOS" / "Sift").is_file()
    assert "Sift is ready." in r.stdout
    assert (home / SUPPORT_REL / "launch-target").read_text().strip() == f"{clone.resolve()}/scripts/run.sh"
    h = subprocess.run([str(clone / "scripts" / "run.sh"), "--help"], env=env_for(home), capture_output=True,
                       text=True, timeout=120)
    assert h.returncode == 0 and "--headless" in h.stdout
