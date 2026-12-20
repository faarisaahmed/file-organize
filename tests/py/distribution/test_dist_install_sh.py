"""site/install.sh.tmpl (docs/SPEC.md §13.3), rendered by the real tools/build-site.mjs renderInstallSh and run the way
`curl … | bash` runs it (script on stdin), against fake release tarballs served from file:// URLs."""
from __future__ import annotations

import hashlib
import json
import shutil
import subprocess
import tarfile
from pathlib import Path

import pytest

from dist_helper import IS_MAC, ROOT, SUPPORT_REL, env_for

TEMPLATE = ROOT / "site" / "install.sh.tmpl"
NODE = shutil.which("node")

pytestmark = [pytest.mark.skipif(not IS_MAC, reason="macOS installer"),
              pytest.mark.skipif(NODE is None, reason="needs node to render the template")]

FAKE_SETUP = r'''#!/bin/bash
# fake setup.sh: records how it was called; FAKE_SETUP_RC decides the outcome
ROOT="$(cd "$(dirname "$0")/.." && pwd -P)"
cat > "$ROOT/stdin.txt"
echo "$ROOT" > "$ROOT/setup-ran"
mkdir -p "$ROOT/.venv"; echo "$(cat "$ROOT/VERSION")" >> "$ROOT/.venv/history"
exit "${FAKE_SETUP_RC:-0}"
'''


def render(tag: str, sha: str) -> str:
    js = ("import {renderInstallSh} from './tools/build-site.mjs'; import fs from 'node:fs';"
          "const [t, s] = process.argv.slice(1);"
          "process.stdout.write(renderInstallSh(fs.readFileSync('site/install.sh.tmpl', 'utf8'), t, s));")
    r = subprocess.run([NODE, "--input-type=module", "-e", js, tag, sha], cwd=ROOT, capture_output=True, text=True,
                       timeout=60)
    assert r.returncode == 0, r.stderr
    return r.stdout


def tarball(base: Path, tag: str, *, top_dir: bool = True) -> tuple[Path, str]:
    src = base / f"src-{tag}"
    tree = src / f"sift-mac-{tag}" if top_dir else src
    (tree / "scripts").mkdir(parents=True)
    (tree / "VERSION").write_text(tag)
    (tree / "scripts" / "setup.sh").write_text(FAKE_SETUP)
    (tree / "scripts" / "setup.sh").chmod(0o755)
    (tree / "scripts" / "uninstall.sh").write_text("#!/bin/bash\n")
    out = base / f"sift-mac-{tag}.tar.gz"
    with tarfile.open(out, "w:gz") as tf:
        for p in sorted(src.iterdir()):
            tf.add(p, arcname=p.name)
    return out, hashlib.sha256(out.read_bytes()).hexdigest()


def install(home: Path, script: str, url: Path, **env: str) -> subprocess.CompletedProcess:
    return subprocess.run(["/bin/bash"], input=script, env=env_for(home, SIFT_INSTALL_URL=f"file://{url}", **env),
                          capture_output=True, text=True, timeout=120)


def app_dir(home: Path) -> Path:
    return home / SUPPORT_REL / "app"


def test_template_has_both_placeholders_and_renders_to_valid_bash(tmp_path):
    text = TEMPLATE.read_text()
    assert "@TAG@" in text and "@SHA256@" in text
    out = render("v1.2.3", "a" * 64)
    assert "@TAG@" not in out and "@SHA256@" not in out
    assert 'local tag="v1.2.3"' in out
    assert "https://github.com/faarisaahmed/file-organize/releases/download/$tag/sift-mac-$tag.tar.gz" in out
    assert 'local sha256="' + "a" * 64 + '"' in out
    p = tmp_path / "install.sh"
    p.write_text(out)
    assert subprocess.run(["/bin/bash", "-n", str(p)]).returncode == 0
    assert out.rstrip().endswith('main "$@"')           # a truncated download runs nothing


def test_fresh_install(tmp_path):
    home = tmp_path / "home"
    home.mkdir()
    tgz, sha = tarball(tmp_path, "v1.0.0")
    r = install(home, render("v1.0.0", sha), tgz)
    assert r.returncode == 0, r.stdout + r.stderr
    app = app_dir(home)
    assert (app / "VERSION").read_text() == "v1.0.0"
    assert (app / "setup-ran").read_text().strip() == str(app.resolve())
    assert (app / "stdin.txt").read_text() == ""        # setup never reads the rest of the piped script
    assert not (home / SUPPORT_REL / "app.prev").exists()
    assert not (home / SUPPORT_REL / "app.new").exists()
    assert "uninstall.sh" in r.stdout and "Download verified" in r.stdout


def test_tarball_without_top_directory(tmp_path):
    home = tmp_path / "home"
    tgz, sha = tarball(tmp_path, "v1.0.0", top_dir=False)
    r = install(home, render("v1.0.0", sha), tgz)
    assert r.returncode == 0, r.stderr
    assert (app_dir(home) / "VERSION").read_text() == "v1.0.0"


def test_wrong_checksum_changes_nothing(tmp_path):
    home = tmp_path / "home"
    home.mkdir()
    tgz, _ = tarball(tmp_path, "v1.0.0")
    r = install(home, render("v1.0.0", "0" * 64), tgz)
    assert r.returncode == 1
    assert "not the published release" in r.stderr
    assert list(home.iterdir()) == []


def test_failed_download(tmp_path):
    home = tmp_path / "home"
    r = install(home, render("v1.0.0", "0" * 64), tmp_path / "missing.tar.gz")
    assert r.returncode == 1
    assert "download failed" in r.stderr


def test_update_reuses_packages_and_drops_previous_copy(tmp_path):
    home = tmp_path / "home"
    t1, s1 = tarball(tmp_path, "v1.0.0")
    t2, s2 = tarball(tmp_path, "v1.1.0")
    assert install(home, render("v1.0.0", s1), t1).returncode == 0
    r = install(home, render("v1.1.0", s2), t2)
    assert r.returncode == 0, r.stderr
    app = app_dir(home)
    assert (app / "VERSION").read_text() == "v1.1.0"
    assert (app / ".venv" / "history").read_text().split() == ["v1.0.0", "v1.1.0"]   # same .venv carried over
    assert not (home / SUPPORT_REL / "app.prev").exists()


def test_failed_setup_puts_the_previous_copy_back(tmp_path):
    home = tmp_path / "home"
    t1, s1 = tarball(tmp_path, "v1.0.0")
    t2, s2 = tarball(tmp_path, "v1.1.0")
    assert install(home, render("v1.0.0", s1), t1).returncode == 0
    r = install(home, render("v1.1.0", s2), t2, FAKE_SETUP_RC="1")
    assert r.returncode == 1
    assert "previous Sift was put back" in r.stderr
    app = app_dir(home)
    assert (app / "VERSION").read_text() == "v1.0.0"
    assert (app / ".venv" / "history").exists()
    assert not (home / SUPPORT_REL / "app.prev").exists()


def test_failed_first_setup_keeps_the_download_for_a_retry(tmp_path):
    home = tmp_path / "home"
    tgz, sha = tarball(tmp_path, "v1.0.0")
    r = install(home, render("v1.0.0", sha), tgz, FAKE_SETUP_RC="1")
    assert r.returncode == 1
    assert "run the install command again" in r.stderr
    assert (app_dir(home) / "VERSION").exists()


def test_no_temp_files_left(tmp_path):
    home = tmp_path / "home"
    tmpdir = tmp_path / "tmp"
    tmpdir.mkdir()
    tgz, sha = tarball(tmp_path, "v1.0.0")
    r = install(home, render("v1.0.0", sha), tgz, TMPDIR=str(tmpdir))
    assert r.returncode == 0
    assert list(tmpdir.iterdir()) == []


def test_build_site_refuses_unrendered_values():
    js = ("import {renderInstallSh} from './tools/build-site.mjs'; import fs from 'node:fs';"
          "const t = fs.readFileSync('site/install.sh.tmpl', 'utf8'); const out = [];"
          "for (const [tag, sha] of [['latest', 'a'.repeat(64)], ['v1.0.0', 'xyz']]) {"
          "  try { renderInstallSh(t, tag, sha); out.push('ok'); } catch { out.push('refused'); } }"
          "process.stdout.write(JSON.stringify(out));")
    r = subprocess.run([NODE, "--input-type=module", "-e", js], cwd=ROOT, capture_output=True, text=True, timeout=60)
    assert json.loads(r.stdout) == ["refused", "refused"]
