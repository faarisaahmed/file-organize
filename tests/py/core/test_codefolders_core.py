"""Code-folder core: core/ignore.py, core/projects.py and the ScanFilter in core/exclusions.py against
tests/vectors/{ignore,projects}.json, real git, and the synthetic code workspace's oracle
(docs/progress/CODEFOLDERS-CORE.md). Owner: CODEFOLDERS-CORE.
"""
from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import unicodedata
from collections import Counter
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[3]
VEC = ROOT / "tests" / "vectors"
sys.path.insert(0, str(ROOT / "tools"))

from sift.core import exclusions, ignore, projects  # noqa: E402


def load(name):
    return json.loads((VEC / name).read_text(encoding="utf-8"))["entries"]


def strip_private(r):
    return None if r is None else {k: v for k, v in r.items() if not k.startswith("_")}


def build_tree(e) -> ignore.IgnoreTree:
    t = ignore.IgnoreTree(root_in_repo=e["rootInRepo"])
    for r in e["repos"]:
        t.mark_repo(r["dir"], r["ignoreCase"])
    for f in e["files"]:
        t.add(f["dir"], f["kind"], f["text"])
    return t


def test_vectors_are_fresh():
    import gen_vectors_codefolders
    for name, text in gen_vectors_codefolders.generate().items():
        assert (VEC / name).read_text(encoding="utf-8") == text, f"{name}: run python tools/gen_vectors_codefolders.py"


@pytest.mark.parametrize("e", load("ignore.json"), ids=lambda e: f"{e['fn']}:{e.get('name', e.get('line', ''))!r}"[:60])
def test_ignore_vectors(e):
    if e["fn"] == "parse_line":
        assert strip_private(ignore.parse_line(e["line"])) == e["out"]
    elif e["fn"] == "parse":
        assert [strip_private(r) for r in ignore.parse(e["text"])] == e["out"]
    elif e["fn"] == "git_ignore_case":
        assert ignore.git_ignore_case(e["text"]) == e["out"]
    else:
        t = build_tree(e)
        assert [t.ignored(p, d) for p, d in e["cases"]] == e["out"], e["name"]
        assert [t.check(p, d) for p, d in e["cases"]] == e["outCheck"], e["name"]


def test_projects_vectors():
    for e in load("projects.json"):
        if e["fn"] == "detect":
            assert projects.detect(e["names"]) == e["out"], e["names"]
        elif e["fn"] == "parse_git_head":
            assert projects.parse_git_head(e["text"]) == e["out"], e["text"]
        elif e["fn"] == "language_mix":
            assert projects.language_mix(e["counts"], e["limit"], e["minShare"]) == e["out"], e["counts"]
        else:
            assert projects.is_output(e["project"], e["name"]) == e["out"], e


# ------------------------------------------------------------------------------------------- against real git
def _git_cases():
    out = []
    for e in load("ignore.json"):
        if e["fn"] != "tree" or e["rootInRepo"] or [r["dir"] for r in e["repos"]] != [""]:
            continue
        if any(f["kind"] not in ("gitignore", "git-exclude") for f in e["files"]):
            continue
        out.append(e)
    return out


def _can_exist(rel):
    """Windows has no names with these characters, and none that end with a space or a dot."""
    return sys.platform != "win32" or not any(c in '*?<>|":\\' for c in rel) and not any(x.endswith((" ", ".")) for x in rel.split("/"))


@pytest.mark.skipif(shutil.which("git") is None, reason="git not installed")
@pytest.mark.parametrize("e", _git_cases(), ids=lambda e: e["name"][:40])
def test_ignore_matches_git(e, tmp_path):
    files = [p for p, d in e["cases"] if not d]
    dirs = {p for p, d in e["cases"] if d}
    prefixes = {"/".join(p.split("/")[:k]) for p, _ in e["cases"] for k in range(1, len(p.split("/")))}
    ok = [p for p in files if p and p not in dirs and p not in prefixes and "/" != p
          and unicodedata.normalize("NFC", p) == p]
    # git's wildmatch is byte-wise ('?' would match one byte of 'ä'); Sift matches characters, like ripgrep
    if any(c in f["text"] for f in e["files"] for c in "?["):
        ok = [p for p in ok if p.isascii()]
    ok = [p for p in ok if _can_exist(p)]
    seen = set()                                    # the test folder may be case-insensitive (APFS)
    ok = [p for p in ok if not (p.casefold() in seen or seen.add(p.casefold()))]
    if not ok:
        pytest.skip("no creatable files")
    repo = tmp_path / "r"
    repo.mkdir()
    subprocess.run(["git", "init", "-q", str(repo)], check=True)
    subprocess.run(["git", "-C", str(repo), "config", "core.ignorecase",
                    "true" if e["repos"][0]["ignoreCase"] else "false"], check=True)
    for f in e["files"]:
        if f["kind"] == "git-exclude":
            (repo / ".git" / "info").mkdir(parents=True, exist_ok=True)
            (repo / ".git" / "info" / "exclude").write_text(f["text"], encoding="utf-8")
        else:
            d = repo / f["dir"] if f["dir"] else repo
            d.mkdir(parents=True, exist_ok=True)
            (d / ".gitignore").write_text(f["text"], encoding="utf-8")
    for p in ok:
        fp = repo / p
        fp.parent.mkdir(parents=True, exist_ok=True)
        fp.write_bytes(b"x")
    r = subprocess.run(["git", "-C", str(repo), "-c", "core.quotepath=off", "ls-files", "-z", "-o", "-i",
                        "--exclude-standard"], capture_output=True, check=True)
    git_ignored = {unicodedata.normalize("NFC", x) for x in r.stdout.decode("utf-8").split("\0") if x}
    t = build_tree(e)
    mine = {p for p in ok if (lambda v: v is not None and v["ignored"])(t.ignored(p, False))}
    assert mine == git_ignored & set(ok), (sorted(mine - git_ignored), sorted((git_ignored & set(ok)) - mine))


# ------------------------------------------------------------------------------------------------ unit checks
def test_classify_is_backwards_compatible():
    for e in load("exclusions.json"):
        if e["fn"] == "classify":
            assert exclusions.classify(e["relPath"], e["isDir"], e["rootSettings"], e["sensitiveDefaults"]) == e["out"]


def test_scan_filter_incremental_and_explain():
    f = exclusions.ScanFilter({}, True, root_name="WS")
    assert f.missing_ancestors("a/b") == ["", "a", "a/b"]
    f.enter("", ["a/", "notes.txt"])
    assert f.missing_ancestors("a/b") == ["a", "a/b"]
    assert f.wanted("a", ["package.json", ".gitignore", ".git/", "x/"]) == [".gitignore", ".git/HEAD", ".git/config",
                                                                            ".git/info/exclude"]
    f.enter("a", ["package.json", ".gitignore", ".git/", "dist/", "src/"],
            {".gitignore": "*.log\ndist/\n", ".git/HEAD": "ref: refs/heads/main\n"})
    assert f.classify("a/dist", True) == ("skip", "build-ambiguous")
    assert f.classify("a/x.log", False) == ("skip", "gitignore")
    ex = f.explain("a/x.log", False)
    assert ex == {"verdict": "skip", "reason": "gitignore", "source": "a/.gitignore", "line": 1, "pattern": "*.log",
                  "project": "a"}
    # a path deep below, never walked: ancestors are checked
    assert f.classify("a/dist/sub/x.js", False) == ("skip", "build-ambiguous")
    assert f.classify("a/src/deep/y.log", False) == ("skip", "gitignore")
    assert f.projects()[0]["branch"] == "main" and f.projects()[0]["name"] == "a"
    # a virtualenv is found when it is listed, not by its name
    assert f.wanted("a/src/myenv", ["pyvenv.cfg", "lib/"]) == []
    assert f.enter("a/src/myenv", ["pyvenv.cfg", "lib/"]) == {"skip": "venv", "project": None}
    # with gitignore off only .siftignore hides anything; .gitignore is read for what git keeps (committed build folders)
    g = exclusions.ScanFilter({"respectGitignore": False})
    assert g.wanted("", [".gitignore", ".siftignore", ".git/"]) == [".siftignore", ".gitignore", ".git/HEAD",
                                                                    ".git/config", ".git/info/exclude"]
    g.enter("", [".gitignore", ".siftignore", ".git/", "x.log", "y.psd"], {".gitignore": "*.log\n", ".siftignore": "*.psd\n"})
    assert g.classify("x.log", False) == ("index", None)
    assert g.classify("y.psd", False) == ("skip", "siftignore")


def test_marker_skipped_folders_are_remembered():
    f = exclusions.ScanFilter({})
    f.enter("", ["py311/", "a.txt"])
    f.enter("py311", ["pyvenv.cfg", "lib/"])
    assert f.classify("py311", True) == ("skip", "venv")
    assert f.classify("py311/lib/python3.11/site.py", False) == ("skip", "venv")
    assert f.missing_ancestors("py311/lib/python3.11") == []            # a watcher never lists it again
    assert f.enter("py311/lib", ["site.py"]) == {"skip": "venv", "project": None}   # nor by entering blindly
    assert f.classify("py311/lib/site.py", False) == ("skip", "venv")
    assert f.missing_ancestors("node_modules/x") == [] and f.missing_ancestors("b/c") == ["b", "b/c"]
    # the environment was deleted and the folder is an ordinary one now
    assert f.enter("py311", ["notes.txt"]) == {"skip": None, "project": None}
    assert f.classify("py311/notes.txt", False) == ("index", None)
    # and the other way round: a folder walked before becomes an environment
    f.enter("w", ["lib/", "package.json"])
    f.enter("w/lib", ["x.py"])
    assert f.classify("w/lib/x.py", False) == ("index", None) and [p["root"] for p in f.projects()] == ["w"]
    f.enter("w", ["lib/", "pyvenv.cfg"])
    assert f.classify("w/lib/x.py", False) == ("skip", "venv") and f.projects() == []


def test_entering_again_replaces_the_old_rules():
    f = exclusions.ScanFilter({})
    f.enter("", [".git/", ".gitignore", "package.json", "logs/"], {".gitignore": "*.log\nlogs/\n"})
    assert f.classify("a.log", False)[0] == "skip" and f.classify("logs/x.txt", False)[0] == "skip"
    f.enter("", [".git/", "logs/"])
    assert f.classify("a.log", False) == ("index", None) and f.classify("logs/x.txt", False) == ("index", None)
    assert f.projects()[0]["kind"] == "git"


def test_single_paths_agree_with_the_walk():
    """Whatever the walk decides, classify() of the same path alone says the same, also below skipped folders."""
    import gen_vectors_codefolders as g
    for e in load("exclusions.json"):
        if e["fn"] != "scan":
            continue
        tree, texts = g.listing(e["paths"]), e.get("texts") or {}
        f = exclusions.ScanFilter(e["settings"], e.get("sensitive", True), root_name=e.get("rootName", ""),
                                  root_in_repo=e.get("rootInRepo", False))
        for d in sorted(tree, key=lambda x: (x.count("/") if x else -1, x)):
            for a in f.missing_ancestors(d):            # what the watcher does for one folder
                names = tree[a]
                files = {w: texts[(a + "/" if a else "") + w] for w in f.wanted(a, names)
                         if (a + "/" if a else "") + w in texts}
                f.enter(a, names, files)
        out = e["out"]
        closed = {d for d, why in out["entered"].items() if why} | \
                 {p[:-1] for p, v in out["verdicts"].items() if p.endswith("/") and v[0] == "skip"}
        for p in e["paths"]:
            q = p.rstrip("/")
            parts = q.split("/")
            above = [a for a in ("/".join(parts[:k]) for k in range(1, len(parts))) if a in closed]
            got = f.classify(q, p.endswith("/"))
            if above:
                assert got[0] == "skip", (e["name"], p, got)
            elif q not in closed and p in out["verdicts"]:
                assert list(got) == out["verdicts"][p], (e["name"], p)


def _enter_missing(f, tree, texts, d):
    """What the watcher does for one folder: a single call, stopping at the first folder that is skipped."""
    for a in f.missing_ancestors(d):
        pre = a + "/" if a else ""
        if f.enter(a, tree[a], {w: texts[pre + w] for w in f.wanted(a, tree[a]) if pre + w in texts})["skip"]:
            break


def test_one_call_of_missing_ancestors_is_enough():
    """A fresh filter, one folder: after one missing_ancestors() its children get the walk's answer. Also when the
    folders were entered in any order before."""
    import gen_vectors_codefolders as g
    n = 0
    for e in load("exclusions.json"):
        if e["fn"] != "scan":
            continue
        tree, texts, out = g.listing(e["paths"]), e.get("texts") or {}, e["out"]

        def new():
            return exclusions.ScanFilter(e["settings"], e.get("sensitive", True), root_name=e.get("rootName", ""),
                                         root_in_repo=e.get("rootInRepo", False))
        shared = new()
        for d in sorted(tree, reverse=True):
            fresh = new()
            for f in (fresh, shared):
                _enter_missing(f, tree, texts, d)
                assert f.missing_ancestors(d) == [], (e["name"], d)
                for c in tree[d]:
                    rel = (d + "/" if d else "") + c
                    want = out["verdicts"].get(rel)
                    if want is not None and out["entered"].get(rel.rstrip("/")) is None:
                        assert list(f.classify(rel.rstrip("/"), c.endswith("/"))) == want, (e["name"], rel)
                    elif want is None:              # the walk never got here
                        assert f.classify(rel.rstrip("/"), c.endswith("/"))[0] == "skip" or \
                            any(exclusions.is_bundle(x) for x in d.split("/")), (e["name"], rel)
                    n += 1
    assert n > 500


def test_missing_ancestors_looks_past_an_ignore_rule_that_may_be_overturned():
    f = exclusions.ScanFilter({})
    f.enter("", ["outer/"])
    f.enter("outer", [".git/", ".gitignore", "inner/", "env/"], {".gitignore": "env/\n"})
    assert f.missing_ancestors("outer/env/x") == []                     # every folder above is known: final
    assert f.missing_ancestors("outer/inner/env") == ["outer/inner", "outer/inner/env"]
    assert f.missing_ancestors("outer/inner/node_modules/a/b") == ["outer/inner"]   # nothing brings that back
    f.enter("outer/inner", [".git/", "env/"])
    assert f.enter("outer/inner/env", ["pyvenv.cfg", "lib/"])["skip"] == "venv"
    assert f.classify("outer/inner/env/x.py", False) == ("skip", "venv")


def test_is_included_names_the_path_itself():
    inc = {"include": ["proj/gen/api.js", "proj/data", "*.min.js"]}
    assert exclusions.is_included("proj/gen/api.js", inc) and exclusions.is_included("x/a.min.js", inc)
    assert not exclusions.is_included("proj/data/x.js", inc) and not exclusions.is_included("a.js", {"include": ["*"]})


def test_sift_itself_is_not_generated():
    """Hand-written code is never flagged: this repository's own sources are the sample."""
    listed = subprocess.run(["git", "-C", str(ROOT), "ls-files", "-z", "mac", "tools", "tests", "site/app/engine",
                             "site/app/ui"], capture_output=True, check=False).stdout.decode().split("\0")
    flagged = []
    for rel in listed:
        p = ROOT / rel
        if rel and "/lib/" not in rel and "fixtures" not in rel and p.is_file():
            if exclusions.sniff_generated(p.name, p.read_bytes()[:65536].decode("utf-8", "replace")):
                flagged.append(rel)
    assert flagged == []


def test_sniff_generated_reads_only_the_start():
    assert exclusions.sniff_generated("a.go", "package x\n" * 12 + "// Code generated by x. DO NOT EDIT.\n") is None
    assert exclusions.sniff_generated("a.go", "// Code generated by x. DO NOT EDIT.\npackage x\n") == "generated"


# ------------------------------------------------------------------------------- the synthetic workspace oracle
KNOWN = {("ml-experiments/.envrc", "names_only")}   # .env* stays names-only: direnv files often hold secrets


def _walk(ws: Path, settings: dict):
    f = exclusions.ScanFilter(settings, True, root_name=ws.name)
    got, stack = {}, [""]
    while stack:
        rd = stack.pop()
        d = ws / rd if rd else ws
        ents = list(os.scandir(d))
        names = [e.name + ("/" if e.is_dir(follow_symlinks=False) else "") for e in ents]
        files = {}
        for w in f.wanted(rd, names):
            try:
                files[w] = (d / w).read_text(encoding="utf-8")
            except OSError:
                pass
        r = f.enter(rd, names, files)
        if r["skip"]:
            got[rd] = ("skip", r["skip"])
            continue
        for e in ents:
            rel = f"{rd}/{e.name}" if rd else e.name
            is_dir = e.is_dir(follow_symlinks=False)
            v = f.classify(rel, is_dir)
            if is_dir and v[0] != "skip" and not exclusions.is_bundle(e.name):
                stack.append(rel)
                continue
            if not is_dir and v[0] == "index" and not e.is_symlink():
                with open(e.path, encoding="utf-8", errors="replace") as fh:
                    g = exclusions.sniff_generated(e.name, fh.read(65536))
                if g:
                    v = ("names_only", g)
            got[rel] = v
    return got, f


def _verdict(got, rel):
    parts = rel.split("/")
    for k in range(len(parts), 0, -1):
        v = got.get("/".join(parts[:k]))
        if v is not None and (k == len(parts) or v[0] == "skip" or exclusions.is_bundle(parts[k - 1])):
            return "skip" if k < len(parts) else v[0]
    return "missing"


@pytest.fixture(scope="module")
def workspace(tmp_path_factory):
    out = tmp_path_factory.mktemp("cw") / "ws"
    subprocess.run([sys.executable, str(ROOT / "tools" / "make_code_workspace.py"), "generate", "--out", str(out),
                    "--scale", "small"], check=True, capture_output=True)
    return out


def test_scan_filter_matches_the_workspace_oracle(workspace):
    got, f = _walk(workspace, {})
    bad = Counter()
    for line in Path(str(workspace) + ".labels.tsv").read_text(encoding="utf-8").splitlines():
        rel, expect, reason, kind = line.split("\t")
        if kind == "symlink" or not _can_exist(rel):
            continue
        v = _verdict(got, rel)
        if v != expect and (rel, v) not in KNOWN:
            bad[(expect, reason, v)] += 1
    assert not bad, bad.most_common(10)
    manifest = json.loads(Path(str(workspace) + ".manifest.json").read_text(encoding="utf-8"))
    mine = {p["root"]: p for p in f.projects()}
    for p in manifest["projects"]:
        assert p["path"] in mine, p["path"]
        assert mine[p["path"]]["branch"] == p["branch"], p["path"]


# ------------------------------------------------------------------------------------------- review findings (CF-R*)
def _walked(paths, texts=None, settings=None, **kw):
    """What the reference walk keeps (files) and why the rest is skipped."""
    import gen_vectors_codefolders as g
    out = g.walk_tree({"paths": paths, "texts": texts or {}, "settings": settings or {}, **kw})
    kept = {p for p, v in out["verdicts"].items() if not p.endswith("/") and v[0] != "skip"
            and not any(out["entered"].get(p[:i]) for i, c in enumerate(p) if c == "/")}
    why = {p.rstrip("/"): v[1] for p, v in out["verdicts"].items() if v[0] == "skip"}
    return kept, {**why, **{d: r for d, r in out["entered"].items() if r}}


def test_a_project_that_is_also_a_virtualenv_is_kept():
    env = ["pyvenv.cfg", "bin/pip", "include/x.h", "lib/python3.11/site-packages/x.py"]
    for own in ([".git/HEAD", "app.py"], ["pyproject.toml"], ["report.docx"], ["notes.txt"]):
        kept, why = _walked([f"myapp/{p}" for p in env + own])
        assert {f"myapp/{p}" for p in own if not p.startswith(".git/")} <= kept, own
        assert why["myapp/lib"] == why["myapp/bin"] == why["myapp/include"] == "venv" and "myapp" not in why
    # `python3.13 -m venv .` and uv write a .gitignore of '*' into the folder: it is about the environment
    kept, _ = _walked([f"myapp/{p}" for p in env + [".git/HEAD", ".gitignore", "CACHEDIR.TAG", "app.py", "src/m.py"]],
                      {"myapp/.gitignore": "# Created by venv\n*\n"})
    assert {"myapp/app.py", "myapp/src/m.py"} <= kept and not [p for p in kept if "/lib/" in p]
    # an ordinary environment is skipped whole, whatever it is called and whoever made it
    for extra in ([], [".gitignore", "CACHEDIR.TAG", ".lock"], ["share/man/x.1", "lib64/x", "pip-selfcheck.json"]):
        kept, why = _walked([f"py311/{p}" for p in env + extra] + [f"env/{p}" for p in env])
        assert not kept and why["py311"] == why["env"] == "venv"
    kept, why = _walked(["mini/conda-meta/x.json", "mini/LICENSE.txt", "mini/bin/python", "mini/ssl/x.pem"])
    assert not kept and why["mini"] == "venv"


def test_gitignore_off_never_hides_more():
    paths = ["svc/.git/HEAD", "svc/.gitignore", "svc/go.mod", "svc/bin/deploy.sh", "web/.git/HEAD", "web/.gitignore",
             "web/package.json", "web/build/webpack.config.js", "web/dist/index.js", "web/coverage/x.html",
             "kept/.git/HEAD", "kept/.gitignore", "kept/Cargo.toml", "kept/target/notes.txt"]
    texts = {"svc/.gitignore": "*.log\n", "web/.gitignore": "node_modules/\n/coverage/\n", "kept/.gitignore": "!/target/\n"}
    on, _ = _walked(paths, texts)
    off, why = _walked(paths, texts, {"respectGitignore": False})
    assert {"svc/bin/deploy.sh", "web/build/webpack.config.js", "web/dist/index.js", "kept/target/notes.txt"} <= on
    assert on <= off and why["web/coverage"] == "build-ambiguous"


def test_gitignore_off_keeps_at_least_what_it_keeps_when_on():
    for e in load("exclusions.json"):
        if e["fn"] == "scan":
            args = {k: v for k, v in e.items() if k in ("rootName", "rootInRepo", "sensitive")}
            on, _ = _walked(e["paths"], e.get("texts"), {**e["settings"], "respectGitignore": True}, **args)
            off, _ = _walked(e["paths"], e.get("texts"), {**e["settings"], "respectGitignore": False}, **args)
            assert on <= off, (e["name"], sorted(on - off))


def test_include_with_a_leading_slash_names_one_folder():
    paths = [".gitignore", "data/a.csv", "x.log"]
    texts = {".gitignore": "/data/\n*.log\n"}
    for p in ("p0", "p1"):
        paths += [f"{p}/.git/HEAD", f"{p}/.gitignore", f"{p}/data/big.csv", f"{p}/x.log"]
        texts[f"{p}/.gitignore"] = "/data/\n*.log\n"
    def data(include):
        return {p for p in _walked(paths, texts, {"include": [include]})[0] if p.endswith((".csv", ".log"))}
    assert data("/data") == data("/data/") == data("/data/**") == {"data/a.csv"}
    assert data("/p1/data") == data("p1/data") == {"p1/data/big.csv"} and data("/x.log") == {"x.log"}
    assert data("data") == {"data/a.csv", "p0/data/big.csv", "p1/data/big.csv"}         # a bare name still means any
    assert exclusions.is_included("a.js", {"include": ["/a.js"]}) and not exclusions.is_included("p/a.js", {"include": ["/a.js"]})


def test_a_root_whose_gitignore_ignores_everything():
    home = [".git/HEAD", ".gitignore", ".zshrc", "Documents/a.txt", "code/p/.git/HEAD", "code/p/.gitignore", "code/p/x.log"]
    texts = {".gitignore": "*\n!.zshrc\n", "code/p/.gitignore": "*.log\n"}
    kept, _ = _walked(home, texts)
    assert kept == {".gitignore", ".zshrc", "Documents/a.txt", "code/p/.gitignore"}
    kept, _ = _walked(home[:1] + home[2:] + [".git/info/exclude"], {".git/info/exclude": "/*\n", **texts})
    assert "Documents/a.txt" in kept
    # a list of what may stay is a rule like any other; so is a repository like that below the root
    kept, _ = _walked([".git/HEAD", ".gitignore", "a/x.txt", "a/x.bin"], {".gitignore": "*\n!*/\n!*.txt\n"})
    assert kept == {"a/x.txt"}
    kept, _ = _walked([f"home/{p}" for p in home], {f"home/{k}": v for k, v in texts.items()})
    assert kept == {"home/.zshrc"}
    kept, _ = _walked([".siftignore", "a/x.txt"], {".siftignore": "*\n"})                # Sift's own file is meant for Sift
    assert not kept


def test_a_gitignore_at_the_root_counts_without_git():
    paths = [".gitignore", "data/x.csv", "a.log", "src/a.py", "src/.gitignore", "src/b.tmp2"]
    texts = {".gitignore": "data/\n*.log\n", "src/.gitignore": "*.tmp2\n"}
    assert _walked(paths, texts)[0] == {".gitignore", "src/a.py", "src/.gitignore"}
    assert "sub/a.log" in _walked([f"sub/{p}" for p in paths], {f"sub/{k}": v for k, v in texts.items()})[0]
    f = exclusions.ScanFilter()
    f.enter("", [".gitignore", "a.log"], {".gitignore": "*.log\n"})
    assert f.classify("a.log", False)[0] == "skip"
    f.enter("", ["a.log", "p/"])
    f.enter("p", [".gitignore", "a.log"], {".gitignore": "*.log\n"})
    assert f.classify("p/a.log", False) == ("index", None)                               # it went away again


def test_patterns_with_many_stars_take_no_time():
    import time
    name, path = "a" * 200, "/".join(["a" * 60] * 8)
    for pat, sub in (("*a" * 12 + "*b", name), ("**/" + "*a" * 12 + "*b", path), ("/" + "*a*/" * 8 + "b", path),
                     ("**/a*/" * 6 + "b", path), ("*[ab]" * 10 + "*c", name)):
        f = ignore.IgnoreFile("", "gitignore", pat + "\n")
        t = time.perf_counter()
        assert f.match(sub, False) is None and f.match(sub[:-1] + "x", False) is None
        assert time.perf_counter() - t < 0.5, pat
    f = ignore.IgnoreFile("", "gitignore", "*a*b*c*d\n!x*a*b*c*d\n/s/**/*t*u*v\n")
    assert f.match("1a2b3c4d", False)["negated"] is False and f.match("x1a2b3c4d", False)["negated"] is True
    assert f.match("s/m/n/t_u_v", False)["line"] == 3 and f.match("s/tuv", False)["line"] == 3
    assert f.match("s/m/t_u/v", False) is None and f.match("abc", False) is None
