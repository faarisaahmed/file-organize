#!/usr/bin/env python3
"""Generate the code-folder core vectors (docs/progress/CODEFOLDERS-CORE.md). Owner: CODEFOLDERS-CORE.

    python tools/gen_vectors_codefolders.py            write tests/vectors/ignore.json and projects.json
    python tools/gen_vectors_codefolders.py --check    fail if they differ from a fresh generation

exclusions.json stays with tools/gen_vectors.py; its gen_exclusions() appends `exclusions_extra()` from here
(classify_why, generated_name, sniff_generated and whole-tree ScanFilter walks).
Every `out` comes from the Python core (mac/sift/core/{ignore,projects,exclusions}.py); the JS ports must match.
The gitignore cases are also checked against real git by tests/py/core/test_codefolders_core.py.
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "mac"))

from sift.core import exclusions, ignore, projects  # noqa: E402

OUT = ROOT / "tests" / "vectors"


def dumps(obj) -> str:
    return json.dumps(obj, sort_keys=True, indent=1, ensure_ascii=False) + "\n"


# ------------------------------------------------------------------------------------------------- trees
def listing(paths: list) -> dict:
    """['a/b.txt', 'c/'] -> {dir: sorted child names (folders with '/')} for every folder (root '')."""
    kids: dict[str, set] = {"": set()}
    for p in paths:
        is_dir = p.endswith("/")
        parts = p.strip("/").split("/")
        for k in range(len(parts)):
            d = "/".join(parts[:k])
            last = k == len(parts) - 1
            name = parts[k] + ("/" if (not last or is_dir) else "")
            kids.setdefault(d, set()).add(name)
            if not last or is_dir:
                kids.setdefault("/".join(parts[:k + 1]), set())
    return {d: sorted(v) for d, v in kids.items()}


def walk_tree(e: dict) -> dict:
    """The reference walk over a vector tree with ScanFilter (the JS test has the same loop)."""
    tree = listing(e["paths"])
    texts = e.get("texts", {})
    f = exclusions.ScanFilter(e.get("settings") or {}, e.get("sensitive", True), root_name=e.get("rootName", ""),
                              root_in_repo=e.get("rootInRepo", False))
    verdicts: dict = {}
    entered: dict = {}
    stack = [""]
    while stack:
        d = stack.pop()
        names = tree.get(d, [])
        files = {}
        for w in f.wanted(d, names):
            full = f"{d}/{w}" if d else w
            if full in texts:
                files[w] = texts[full]
        r = f.enter(d, names, files)
        entered[d] = r["skip"]
        if r["skip"]:
            continue
        for n in reversed(names):
            is_dir = n.endswith("/")
            rel = (f"{d}/" if d else "") + n.rstrip("/")
            v, why = f.classify(rel, is_dir)
            verdicts[rel + ("/" if is_dir else "")] = [v, why]
            if is_dir and v != "skip" and not exclusions.is_bundle(n.rstrip("/")):
                stack.append(rel)
    out = {"verdicts": verdicts, "entered": entered, "projects": f.projects()}
    if e.get("explain"):
        out["explain"] = [f.explain(p, d) for p, d in e["explain"]]
    if e.get("queries"):
        out["queries"] = [list(f.classify(p, d)) for p, d in e["queries"]]
    if e.get("projectOf"):
        out["projectOf"] = [(lambda pr: pr["root"] if pr else None)(f.project_of(p)) for p in e["projectOf"]]
    return out


# ------------------------------------------------------------------------------------------------- ignore.json
LAB_GITIGNORE = """# comment line

*.log
!keep.log
/out/
data/**/*.csv
!data/samples/*.csv
tmp/
docs/_build
**/generated/
secret.txt
\\#literal.txt
logs/
!logs/important.txt
*.py[co]
/root-only.txt
nested/deep/**
!nested/deep/keep.md
build-*
trailing-space.txt\\ 
Thumbs.db
**/cache/**/*.bin
!*.md.bak
"""
LAB_FILES = [
    "#literal.txt", "a/cache/b/c/d.bin", "a/cache/d.bin", "a/cache/readme.txt", "app.log", "big-assets/hero.png",
    "build-notes.md", "build-output/x.js", "data/2024/notes.md", "data/2024/q1/a.csv", "data/samples/s.csv",
    "data/top.csv", "design/mock.psd", "docs/_build/index.html", "docs/guide.md", "generated/top.ts", "keep.log",
    "logs/a.txt", "logs/important.txt", "nested/deep/a/b.txt", "nested/deep/keep.md", "nested/shallow.txt",
    "notes-private/todo.md", "out/report.txt", "package.json", "packages/core/app.log", "packages/core/debug.log",
    "packages/core/fixtures/a.bin", "packages/core/fixtures/golden.bin", "packages/core/keep.log",
    "packages/core/local-only/x.ts", "packages/core/package.json", "packages/core/src/index.ts",
    "packages/core/src/local-only/y.ts", "pics/Thumbs.db", "root-only.txt", "scratch/try.py", "secret.txt",
    "src/.main.ts.swp", "src/__snapshots__/a.snap", "src/components/b.snap", "src/files/tmp", "src/generated/api.ts",
    "src/mod.py", "src/mod.pyc", "src/out/report.ts", "src/root-only.txt", "src/secret.txt", "src/tmp/y.txt",
    "sub/deeper/other.log", "sub/keep.log", "tests/c.snap", "tmp/x.txt", "trailing-space.txt", "trailing-space.txt ",
    "notes.md.bak", "x.pyo", "deep/er/generated/z.ts",
]
LAB_IGNORES = [
    {"dir": "", "kind": "gitignore", "text": LAB_GITIGNORE},
    {"dir": "", "kind": "git-exclude", "text": "# git ls-files --others --exclude-from=.git/info/exclude\nscratch/\n*.swp\n"},
    {"dir": "src", "kind": "gitignore", "text": "*.snap\n"},
    {"dir": "packages/core", "kind": "gitignore",
     "text": "fixtures/*.bin\n!fixtures/golden.bin\n/local-only/\n!debug.log\n"},
]

# single patterns: (pattern, [(path, is_dir), ...])
WILD = [
    ("*.txt", [("a.txt", False), ("d/a.txt", False), ("a.txt", True), ("a.txtx", False), (".txt", False)]),
    ("foo", [("foo", False), ("foo", True), ("a/foo", False), ("a/foo/b", False), ("foobar", False), ("Foo", False)]),
    ("/foo", [("foo", False), ("a/foo", False), ("foo", True)]),
    ("foo/", [("foo", True), ("foo", False), ("a/foo", True), ("a/foo/x", False)]),
    ("a/b", [("a/b", False), ("x/a/b", False), ("a/b", True), ("a/b/c", False)]),
    ("a/*/b", [("a/x/b", False), ("a/b", False), ("a/x/y/b", False)]),
    ("a/**/b", [("a/b", False), ("a/x/b", False), ("a/x/y/b", False), ("b", False), ("x/a/b", False)]),
    ("**/b", [("b", False), ("a/b", False), ("a/c/b", True), ("ab", False)]),
    ("**/foo/**/bar", [("foo/bar", False), ("x/foo/y/z/bar", False), ("foo/barx", False)]),
    ("a/**", [("a", True), ("a/x", False), ("a/x/y", False), ("b/a/x", False)]),
    ("**", [("x", False), ("x/y", True)]),
    ("a**b", [("ab", False), ("axxb", False), ("a/b", False)]),
    ("**foo", [("foo", False), ("xfoo", False), ("x/foo", False)]),
    ("foo/**/", [("foo/x", True), ("foo/x", False), ("foo", True)]),
    ("[abc].txt", [("a.txt", False), ("d.txt", False), ("ab.txt", False)]),
    ("[!abc].txt", [("a.txt", False), ("d.txt", False)]),
    ("[^abc].txt", [("a.txt", False), ("d.txt", False)]),
    ("[a-c]x", [("bx", False), ("dx", False), ("-x", False)]),
    ("[z-a]x", [("zx", False), ("ax", False)]),
    ("[]]x", [("]x", False), ("ax", False)]),
    ("[!]]x", [("]x", False), ("ax", False)]),
    ("[a-]x", [("ax", False), ("-x", False), ("bx", False)]),
    ("[[:digit:]]*", [("1abc", False), ("abc", False)]),
    ("[[:upper:][:digit:]]?", [("A1", False), ("9z", False), ("a1", False)]),
    ("[[:bogus:]]x", [("ax", False), ("[x", False)]),
    ("[unclosed", [("[unclosed", False), ("u", False)]),
    ("[a/b]", [("a", False), ("/", False)]),
    ("x[!a]y", [("x/y", False), ("xby", False)]),
    ("\\*", [("*", False), ("a", False)]),
    ("\\[x]", [("[x]", False), ("x", False)]),
    ("trail\\", [("trail\\", False), ("trail", False)]),
    ("\\!bang", [("!bang", False), ("bang", False)]),
    ("\\#hash", [("#hash", False)]),
    ("#comment", [("#comment", False)]),
    ("x\\ ", [("x ", False), ("x", False)]),
    ("y  ", [("y", False), ("y  ", False)]),
    ("?", [("a", False), ("ab", False), ("ä", False), ("😀", False)]),
    ("a?c", [("abc", False), ("a/c", False)]),
    ("*/x", [("a/x", False), ("a/b/x", False), ("x", False)]),
    ("ä*", [("äpfel", False), ("a\u0308pfel", False), ("Äpfel", False)]),
    ("日本*", [("日本語.txt", False), ("d/日本", False)]),
    ("😀?", [("😀x", False), ("😀😀", False)]),
    ("a.(b)+c$", [("a.(b)+c$", False), ("aXbbc", False)]),
    ("{a,b}", [("{a,b}", False), ("a", False)]),
    ("/", [("x", False)]),
    ("!", [("!", False)]),
    ("Foo.LOG", [("foo.log", False), ("Foo.LOG", False)]),
    # more than two stars: matched without a regex (ignore._Linear)
    ("*a*b*c", [("abc", False), ("xaybzc", False), ("cba", False), ("aabbcc", True), ("abcd", False), ("a/b/c", False)]),
    ("*a*a*a*a*a*a*b", [("a" * 40, False), ("a" * 40 + "b", False), ("d/" + "a" * 6 + "b", False), ("aaaaab", False)]),
    ("/**/x*y*/z*", [("xy/z", False), ("a/b/xaya/zz", False), ("a/xy/b/z", False), ("a/x/y/z", False), ("a/xy/z", True)]),
    ("a/**/b/**/*c", [("a/b/c", False), ("a/1/2/b/3/xc", False), ("a/1/b", False), ("a/bc", False), ("a/b/b/cc", False)]),
    ("a/**/b*/**", [("a/b", True), ("a/b/x", False), ("a/q/bx/y/z", False), ("a/q/b", False), ("a/q/x/y", False)]),
    ("**/*/**/k", [("k", False), ("a/k", False), ("a/b/k", False), ("a/kk", False)]),
    ("*[a-c]*[!x]*?.\\*", [("a1z.*", False), ("ax.*", False), ("bxyz.*", False), ("bxyz.q", False), ("b😀ä.*", False)]),
    ("*.a*.b*.c/", [("1.a2.b3.c", True), ("1.a2.b3.c", False), ("1.a2.b3.c/x", False), (".a.b.c", True)]),
    ("***x***y**z*", [("xyz", False), ("1x2y3z4", False), ("x/y/z", False)]),
]
LINES = ["", "   ", "#x", "\\#x", "!x", "\\!x", "!", "/", "x/", "/x/", "a/b/", "x\\ ", "x   ", "x\\  ", "x\r",
         "**/a", "a/**", "[x", "\\", "x\\", "[[:alpha:]]", "[[:nope:]]", "!/a/", "\ufeffx", "a\tb", "Ä/"]
PRECEDENCE = {
    "paths": ["a.log", "keep.log", "sub/a.log", "sub/b.tmp", "sub/inner/c.tmp", "sub/inner/keep.tmp", "x.psd",
              "d/x.psd", "d/y.bin", "z.bin", "w.sift"],
    "files": [
        {"dir": "", "kind": "gitignore", "text": "*.log\n*.bin\n!z.bin\n"},
        {"dir": "", "kind": "git-exclude", "text": "*.tmp\nw.sift\n"},
        {"dir": "", "kind": "ignorefile", "text": "!keep.log\n"},
        {"dir": "", "kind": "siftignore", "text": "*.psd\n!w.sift\n"},
        {"dir": "sub", "kind": "gitignore", "text": "!a.log\n"},
        {"dir": "sub/inner", "kind": "gitignore", "text": "!keep.tmp\n"},
        {"dir": "d", "kind": "ignorefile", "text": "!x.psd\ny.bin\n"},
    ],
    "repos": [{"dir": "", "ignoreCase": False}],
}
NESTED = {
    "paths": ["a.log", "inner/a.log", "inner/b.tmp", "inner/deep/c.tmp", "plain/a.log", "plain/b.tmp",
              "inner/x.ign", "other/x.ign"],
    "files": [
        {"dir": "", "kind": "gitignore", "text": "*.log\n"},
        {"dir": "", "kind": "ignorefile", "text": "*.ign\n"},
        {"dir": "inner", "kind": "gitignore", "text": "*.tmp\n"},
        {"dir": "plain", "kind": "gitignore", "text": "*.tmp\n"},
    ],
    "repos": [{"dir": "", "ignoreCase": False}, {"dir": "inner", "ignoreCase": False}],
}


def tree_case(name: str, files: list, repos: list, paths: list, root_in_repo: bool = False) -> dict:
    t = ignore.IgnoreTree(root_in_repo=root_in_repo)
    for r in repos:
        t.mark_repo(r["dir"], r["ignoreCase"])
    for f in files:
        t.add(f["dir"], f["kind"], f["text"])
    cases = []
    for p in paths:
        is_dir = p.endswith("/")
        cases.append([p.rstrip("/"), is_dir])
    # every folder on the way, as folders
    dirs = sorted({"/".join(c[0].split("/")[:k]) for c in cases for k in range(1, len(c[0].split("/")))})
    cases += [[d, True] for d in dirs if [d, True] not in cases]
    return {"fn": "tree", "name": name, "files": files, "repos": repos, "rootInRepo": root_in_repo, "cases": cases,
            "out": [t.ignored(p, d) for p, d in cases], "outCheck": [t.check(p, d) for p, d in cases]}


def gen_ignore() -> list:
    res = []
    for line in LINES:
        r = ignore.parse_line(line)
        res.append({"fn": "parse_line", "line": line,
                    "out": None if r is None else {k: v for k, v in r.items() if not k.startswith("_")}})
    res.append({"fn": "parse", "text": "\ufeff# c\n*.a\r\n\n!b/\n  \n\\#c \nd\\ \n",
                "out": [{k: v for k, v in r.items() if not k.startswith("_")}
                        for r in ignore.parse("\ufeff# c\n*.a\r\n\n!b/\n  \n\\#c \nd\\ \n")]})
    for text in ("[core]\n\tignorecase = true\n", "[core]\n\tignoreCase=TRUE ; x\n", "[core]\n\tignorecase = false\n",
                 "[user]\n\tignorecase = true\n", "", "[core]\n\tbare = false\n[core]\n\tignorecase = yes\n",
                 "[core \"x\"]\n\tignorecase = true\n"):
        res.append({"fn": "git_ignore_case", "text": text, "out": ignore.git_ignore_case(text)})
    repo = [{"dir": "", "ignoreCase": False}]
    for pat, paths in WILD:
        res.append(tree_case(f"wild {pat}", [{"dir": "", "kind": "gitignore", "text": pat + "\n"}], repo,
                             [p + ("/" if d else "") for p, d in paths]))
    res.append(tree_case("wild ignorecase", [{"dir": "", "kind": "gitignore", "text": "Foo.LOG\n[A-C]x\n*Q*Ä*Z\n"}],
                         [{"dir": "", "ignoreCase": True}], ["foo.log", "FOO.LOG", "bx", "Bx", "dx", "1q2ä3z", "1Q2Ä3Z", "qz"]))
    res.append(tree_case("lab", LAB_IGNORES, repo, LAB_FILES))
    res.append(tree_case("lab, ignore case", LAB_IGNORES, [{"dir": "", "ignoreCase": True}],
                         ["APP.LOG", "Keep.log", "OUT/x", "Logs/important.txt", "SRC/A.SNAP"]))
    res.append(tree_case("precedence", PRECEDENCE["files"], PRECEDENCE["repos"], PRECEDENCE["paths"]))
    res.append(tree_case("nested repos", NESTED["files"], NESTED["repos"], NESTED["paths"]))
    res.append(tree_case("no repo", NESTED["files"], [], NESTED["paths"]))
    res.append(tree_case("root in repo", NESTED["files"], [], NESTED["paths"], root_in_repo=True))
    res.append(tree_case("subfolder files", [{"dir": "a/b", "kind": "gitignore", "text": "/c\nd/\n*.x\n!keep.x\n"}],
                         repo, ["a/b/c", "a/b/z/c", "a/c", "a/b/d/", "a/b/d", "a/b/q/d/e", "a/b/k.x", "a/b/m/keep.x",
                                "a/k.x"]))
    return res


# ------------------------------------------------------------------------------------------------ projects.json
DETECT = [
    ["package.json", "src/", "README.md"], ["Cargo.toml", "Cargo.lock", "src/", ".git/", "target/"],
    ["go.mod", "go.sum", "main.go"], ["pom.xml", "src/"], ["build.gradle.kts", "settings.gradle.kts", "gradlew"],
    ["App.xcodeproj/", "Podfile", "Podfile.lock", "Pods/"], ["Assets/", "ProjectSettings/", "Packages/", "Game.sln"],
    ["Assets/", "notes.txt"], ["Game.uproject", "Source/"], ["project.godot", ".godot/"], ["Gemfile", "bin/"],
    ["composer.json", "vendor/"], ["mix.exs", "deps/", "_build/"], ["CMakeLists.txt", "src/"], ["Makefile", "main.c"],
    ["pyproject.toml", "src/"], ["requirements.txt", "train.py"], ["pubspec.yaml", "lib/"], ["stack.yaml", "app/"],
    ["build.zig"], ["main.tf", "outputs.tf", "variables.tf"], ["variables.tf", "outputs.tf"], ["elm.json"],
    ["hugo.toml", "content/"], [".git/", "zsh/", "bin/"], [".git"], ["App.csproj", "Program.cs"],
    ["DESCRIPTION", "NAMESPACE", "R/"], ["DESCRIPTION"], [".classpath", ".project", "src/"],
    ["PACKAGE.JSON"], ["package.json/"], ["Photos/", "IMG_0001.jpg", "notes.txt"], [],
    ["WORKSPACE/", "notes.md"], ["WORKSPACE", "BUILD.bazel"], ["deno.json"], ["Package.swift", "Sources/"],
    ["Makefile", "thesis.tex", "build/"], ["Makefile", ".git/", "main.c"], ["requirements.txt", "Makefile", "main.tf"],
    [".git/", "requirements.txt", "train.py"], ["environment.yml", "data.csv"], ["Makefile", "CMakeLists.txt"],
    ["GNUmakefile", "configure.ac"], ["package.json", "main.tf"], ["makefile", ".git"],
    ["setup.py", "package.json", ".git/", "Makefile"], ["b.cabal", "a.cabal"], ["a.cabal", "b.cabal"],
]
HEADS = ["ref: refs/heads/main\n", "ref: refs/heads/feat/charts\n", "ref: refs/remotes/origin/x", "",
         "3f2a9c1b0d4e5f60718293a4b5c6d7e8f9012345\n", "nonsense", None, "ref:   refs/heads/dev  \n", "ABCDEF1"]
MIXES = [({"Python": 10, "JavaScript": 3, "Markdown": 1}, 3, 0.05), ({"A": 5, "B": 5, "C": 5, "D": 5}, 3, 0.05),
         ({"Go": 100, "Shell": 2}, 3, 0.05), ({}, 3, 0.05), ({"x": 0, "": 4, "y": 2}, 3, 0.05),
         ({"Rust": 9, "TOML": 1}, 1, 0.0), ({"C#": 40, "ShaderLab": 30, "HLSL": 1}, 5, 0.02)]


def gen_projects() -> list:
    res = [{"fn": "detect", "names": n, "out": projects.detect(n)} for n in DETECT]
    res += [{"fn": "parse_git_head", "text": t, "out": projects.parse_git_head(t)} for t in HEADS]
    res += [{"fn": "language_mix", "counts": c, "limit": lim, "minShare": ms, "out": projects.language_mix(c, lim, ms)}
            for c, lim, ms in MIXES]
    node = projects.detect(["package.json"])
    unity = projects.detect(["Assets/", "ProjectSettings/"])
    for pr, name in ((node, "dist"), (node, "DIST"), (node, "target"), (unity, "library"), (None, "build"),
                     (projects.detect([".git/"]), "bin"), (projects.detect(["go.mod"]), "bin")):
        res.append({"fn": "is_output", "project": pr, "name": name, "out": projects.is_output(pr, name)})
    return res


# -------------------------------------------------------------------------------------------- exclusions extra
WHY = [
    ("proj/node_modules/x/index.js", False, {}), ("site-packages/x.py", False, {}), ("a/.venv/bin/python", False, {}),
    ("a/.direnv/python-3.11/lib/x.py", False, {}), ("a/.mypy_cache/x.json", False, {}), ("x/.gradle/caches/x", False, {}),
    ("x/.next/server/a.js", False, {}), ("x/cmake-build-debug/CMakeCache.txt", False, {}),
    ("x/pocket_api.egg-info/PKG-INFO", False, {}), ("x/vendor/bundle/ruby/x.rb", False, {}),
    ("x/vendor/autoload.php", False, {}), ("Carthage/Build/x", False, {}), ("Carthage/Checkouts/x", False, {}),
    (".yarn/cache/x.zip", False, {}), (".yarn/releases/yarn.cjs", False, {}), ("proj/build/out.js", False, {}),
    ("proj/target/debug/x", False, {}), ("x/coverage/index.html", False, {}), ("x/.git", False, {}),
    ("x/.git", True, {}), ("x/.hg/store", False, {}), ("a/b.pyc", False, {}), ("a/.coverage", False, {}),
    ("a/tsconfig.tsbuildinfo", False, {}), ("package-lock.json", False, {}), ("a/Cargo.lock", False, {}),
    ("a/go.sum", False, {}), ("a/jquery.min.js", False, {}), ("a/app.js.map", False, {}), ("level1.map", False, {}),
    ("a/user.pb.go", False, {}), ("a/messages_pb2.py", False, {}), ("a/habit.g.dart", False, {}),
    ("a/x.freezed.dart", False, {}), ("Lock.json", False, {}), ("a/YARN.LOCK", False, {}),
    ("proj/node_modules/x", True, {"include": ["proj/node_modules"]}),
    ("proj/node_modules/x/y.js", False, {"include": ["proj/node_modules"]}),
    ("proj/node_modules/x/y.js", False, {"include": ["other"]}),
    ("proj/.git/config", False, {"include": ["proj/.git"]}),
    ("proj/node_modules/x/y.js", False, {"include": ["proj/node_modules"], "exclude": ["proj/node_modules/x"]}),
    ("a/package-lock.json", False, {"include": ["a"]}), ("a/.env", False, {"include": ["a"]}),
    ("a/package-lock.json", False, {"namesOnly": ["a"]}), ("a/.ssh/id_rsa", False, {"include": ["a"]}),
    ("Library/x", False, {"atHome": True, "include": ["Library"]}), ("x.app/Contents/y", False, {"include": ["x.app"]}),
    ("a/.DS_Store", False, {"include": ["a"]}), ("a/.Trash/x", False, {"include": ["a"]}),
    ("node_modules", True, {"respectGitignore": False}), ("", True, {}),
    # an include lifts only the rule of the path it names
    ("proj/data/node_modules/x.js", False, {"include": ["proj/data"]}),
    ("proj/data/.venv/x.py", False, {"include": ["proj"]}), ("proj/data/a.pyc", False, {"include": ["proj/data"]}),
    ("proj/node_modules/a/node_modules/b/x.js", False, {"include": ["proj/node_modules"]}),
    ("proj/node_modules/a/node_modules/b/x.js", False, {"include": ["node_modules"]}),
    ("proj/node_modules/a/x.js", False, {"include": ["proj/node_modules/a"]}),
    ("proj/node_modules/a/x.js", False, {"include": ["proj/**"]}),
    ("proj/node_modules/a/x.js", False, {"include": ["proj/*"]}), ("node_modules/x.js", False, {"include": ["*", "**"]}),
    ("proj/node_modules/a/x.js", False, {"include": ["proj/node_modules/**"]}),
    ("proj/node_modules/a/x.js", False, {"include": ["/proj/NODE_MODULES/"]}),
    ("proj/node_modules/a/x.js", False, {"include": ["proj/node_*"]}),
    ("a/package-lock.json", False, {"include": ["a/package-lock.json"]}), ("a/x.min.js", False, {"include": ["*.min.js"]}),
    ("a/x.min.js", False, {"include": ["a/*"]}), ("a/b.pyc", False, {"include": ["*.pyc"]}),
    ("a/vendor/bundle/x.rb", False, {"include": ["a/vendor"]}),
    ("a/vendor/bundle/x.rb", False, {"include": ["a/vendor/bundle"]}),
    ("a/array-min.js", False, {}), ("a/manifest.toml", False, {}),
]
# one long line: about 3,500 characters a person wrote, and 3,500 a minifier wrote
PROSE = ("Dear Sam, thank you for the letter you sent in March; I've been meaning to reply. We moved house (again!) in 2024, "
         "and the well-known baker's shop on the corner closed. ") * 21
MINIFIED = "!function(e,t){var n=t(1),r=n.a;for(var i=0;i<r.length;i++){if(r[i]&&r[i].b>2)return e.c(r[i],\"x y\")}}(this,q);" * 32
BLOB = "QUJDREVG0123abcd/+" * 200
HEAD_TEXTS = [
    ("a.go", "// Code generated by protoc-gen-go. DO NOT EDIT.\npackage api\n"),
    ("a.ts", "/* eslint-disable */\n// This file was automatically generated by x.\n// @generated\n"),
    ("a.dart", "// GENERATED CODE - DO NOT MODIFY BY HAND\n"), ("a.cs", "// <auto-generated>\n// x\n"),
    ("a.swift", "// Generated using SwiftGen\n"), ("a.py", "# Generated by Django 4.2 on 2024-01-01\n"),
    ("a.py", "import os\n" * 9 + "# DO NOT EDIT\n"), ("a.py", "import os\nprint('hi')\n"),
    ("README.md", "Generated by a tool. DO NOT EDIT.\n"), ("a.txt", "x" * 5000), ("a.js", "x" * 2999 + "\n"),
    ("a.js", "x" * 3000), ("a.js", "short\n" + "y" * 4000 + "\n"), ("a.json", "😀" * 2000), ("a.json", "😀" * 3000),
    ("a.c", "/* regenerated by hand */\n"), ("a.c", "// autogenerated\n"), ("a.c", "// auto-generated file\n"),
    ("a.c", "// Do Not Edit\n"), ("a.c", "// generatedby x\n"), ("a.js", ""), ("a.js", None), ("Makefile", "# DO NOT EDIT\n"),
    ("a.LOG", "DO NOT EDIT\n"), ("a.c", "// ÉDIT: do not editer\n"),
    # hand-written files that mention generation stay
    ("thumbs.py", '"""Thumbnails generated by ffmpeg are cached here."""\n'),
    ("thumbs.js", "/**\n * Thumbnails generated by ffmpeg are cached here.\n * Do not edit the cache.\n */\n"),
    ("setup.sh", "# The config file is auto-generated on first run\n"),
    ("a.js", "// Please do not modify this without asking Sam\n"),
    ("settings.py", '"""\nDjango settings.\n\nGenerated by \'django-admin startproject\' using Django 4.2.\n"""\n'),
    ("build.gradle", "/*\n * This file was generated by the Gradle 'init' task.\n */\n"),
    ("App.kt", "/*\n * This file was generated by the Gradle 'init' task.\n */\n"),
    ("skip.js", "// Skip files marked @generated or DO NOT EDIT.\nexport const RX = /@generated/;\n"),
    ("skip.py", "# Generated code lives in gen/.\n# Do not edit it.\nimport gen\n"),
    ("gen.py", "# Generated files are written to out/. Do not edit.\n"),
    ("gen.go", "// Package gen writes files that start with \"Code generated by gen. DO NOT EDIT.\"\npackage gen\n"),
    ("tmpl.py", "HEADER = '// Code generated by gen. DO NOT EDIT.'\n"), ("a.py", "DO_NOT_EDIT = 1  # do not edit\n"),
    ("a.py", "# do not edit\n# generated by the build\n"), ("a.rs", "// This file is @generated by cargo-x.\n"),
    ("a.py", "\ufeff# -*- coding: utf-8 -*-\r\n# Generated by the protocol buffer compiler.  DO NOT EDIT!\r\n"),
    ("a.js", "/* @generated SignedSource<<abc>> */\n"), ("a.js", "/** @generated */\n"), ("a.js", "// @generated files go here\n"),
    # a bare "Generated" that is a person's note, or a word in a name, claims nothing
    ("ids.js", "// Generated: ids below come from the DB.\n// Do not change.\n"),
    ("ids.py", "# Auto-generated, then fixed by Sam.\n# Do not edit.\n"), ("ids.py", "# generated-ids are listed here.\n# Do not edit.\n"),
    ("ids.py", "# Generated (see the wiki)\n# Do not edit.\n"), ("ids.ts", "// generated.ts imports this. Do not edit.\n"),
    ("a.py", "# Generated. Do not edit.\n"), ("a.py", "# Generated - do not edit\n"), ("a.py", "# AUTOGENERATED: please do not modify\n"),
    ("a.py", "# Generated code: rebuild with make.\n# Do not edit.\n"),
    # OpenAPI clients
    ("PetApi.java", "/*\n * Petstore\n * A sample.\n *\n * The version of the OpenAPI document: 1.0.0\n * \n *\n * NOTE: This class is auto "
                    "generated by OpenAPI Generator (https://example.invalid).\n * https://example.invalid\n * Do not edit the class manually.\n */\n"
                    "package a;\n"),
    ("schema.ts", "/**\n * This file was auto-generated by openapi-typescript.\n * Do not make direct changes to the file.\n */\n\nexport interface paths {}\n"),
    ("Pet.java", "/* This class holds pets.\n * Do not edit the class manually. */\n"),
    ("a.css", "/* This file is automatically generated. Do not edit this file directly, run make css. */\n"),
    ("a.lua", "-- Auto-generated by packer.nvim; do not modify by hand\n"), ("a.php", "<?php\n\n# WARNING: THIS FILE IS AUTOGENERATED\n# DO NOT EDIT\n"),
    ("a.rb", "# GENERATED FILE \u2014 DO NOT EDIT\n"), ("a.h", "/***** Automatically generated file, do not change by hand *****/\n"),
    ("a.swift", "// swiftlint:disable all\n// Generated using SwiftGen \u2014 https://example.invalid\n"),
    ("a.cs", "// <auto-generated/>\n"), ("a.cs", "// <auto-generated> headers are detected here\n"),
    ("a.js", "// " + " " * 600 + "@generated\n"),
    # long lines: data and documents never; hand-written code around an embedded blob stays
    ("plot.ipynb", '{"cells": "' + "A" * 4000 + '"}'), ("t.csv", "1," * 2000), ("p.html", "<p>" + "x" * 4000),
    ("i.svg", "<svg " + "x" * 4000), ("d.xml", "x" * 4000), ("d.sql", "x" * 4000), ("d.yaml", "x" * 4000), ("noext", "x" * 4000),
    ("icon.js", "export const a = 1;\n" * 12 + "const logo = '" + "A" * 4000 + "';\n"),
    ("vendor.js", "/*!\n * lib v1\n * (c) someone\n */\n" + "x" * 4000 + "\n//# sourceMappingURL=vendor.js.map\n"),
    ("chunks.js", ("y" * 3000 + "\nvar a;\n") * 6), ("chunks.js", ("y" * 3000 + "\nvar a;\nvar b;\nvar c;\n") * 6),
    # hand-written code generators: the header is in a string, or below code
    ("gen.py", "OUT = [\n    '# Code generated by gen.py. DO NOT EDIT.',\n]\n\ndef main():\n    pass\n"),
    ("codegen.rb", "LINES = [\n  '# This file is generated. Do not edit.',\n]\n"),
    ("gen.js", "const out = [\n  '# Generated by gen.js. Do not edit.',\n  '// @generated',\n];\n"),
    ("gen.py", 'HEADER = """\\\n# Code generated by gen.py. DO NOT EDIT.\n"""\n'),
    ("gen.ts", "export const header = `\n// Code generated by gen.ts. DO NOT EDIT.\n`;\n"),
    ("gen.ts", "/* templates */ export const header = `\n// @generated\n`;\n"),
    ("gen.sh", "cat > out.go <<EOF\n// Code generated by gen.sh. DO NOT EDIT.\n# This file is generated. Do not edit.\nEOF\n"),
    ("cache.py", "import json\n# This file is generated by the scraper, do not edit it.\nCACHE = 'x.json'\n"),
    ("a.js", "'@generated'\n"),
    # ... and real headers stay found: VB's own comment marker, preambles, block comments
    ("Form1.vb", "'------------\n' <auto-generated>\n'     This code was generated by a tool.\n' </auto-generated>\n"),
    ("Model.vb", "' This file is generated by T4. Do not edit.\nPublic Class A\n"),
    ("a.js", "'use strict';\n// Code generated by x. DO NOT EDIT.\n"), ("a.h", "#ifndef A_H\n#define A_H\n// Generated by x. Do not edit.\n"),
    ("a.php", "<?php\ndeclare(strict_types=1);\n/** @generated */\n"), ("a.sh", "#!/bin/sh\n# Generated by x. Do not edit.\n"),
    ("a.c", "/*\n   Copyright someone\n * Generated by x. Do not edit.\n */\nint a;\n"), ("a.lua", "-- @generated\n"),
    # long lines a person wrote stay, in any language; minified code and blobs do not
    ("prompts.py", 'SYSTEM = """' + PROSE + '"""\n'), ("letter.ts", "export const letter = `" + PROSE + "`;\n"),
    ("prompts.js", 'export default "' + PROSE.replace(". ", ".\\n\\n") + '";\n'), ("c.py", "# " + PROSE + "\nx = 1\n"),
    ("about.vue", "<template>\n  <p>" + PROSE.replace("letter", '<a href="https://example.invalid/x">letter</a>') + "</p>\n</template>\n"),
    ("brief.py", 'T = "' + "Liebe Gro\u00dfmutter, wie geht es dir? Wir haben im Garten \u00c4pfel gepfl\u00fcckt. " * 45 + '"\n'),
    ("zh.js", "export const t = '" + "\u4f60\u597d\u4e16\u754c\uff0c\u4eca\u5929\u5929\u6c14\u5f88\u597d\u3002" * 280 + "';\n"),
    ("mixed.js", "const logo = '" + BLOB + "';\nconst letter = '" + PROSE + "';\n"),
    ("c.py", "# " + BLOB + "\nx = 1\n"), ("c.clj", ";; " + BLOB + "\n(def x 1)\n"), ("c.vb", "' " + BLOB + "\n"),
    ("app.js", MINIFIED), ("app.js", ";" + MINIFIED), ("app.js", "/*! lib v1 | (c) someone */" + MINIFIED + "\n"),
    ("app.js", "/**\n * @license MIT\n */" + MINIFIED + "\n"), ("app.js", "/**\n * lib\n **/ " + MINIFIED[:3010] + "\nvar a;\n"),
    ("app.js", "/* a */ /* b */\n/*! c */" + MINIFIED[:3000]), ("site.css", "#nav{color:red}" * 250), ("site.css", "*{margin:0}" * 300),
    ("logo.py", "LOGO = '" + BLOB + "'\n"), ("app.js", "var a=1;\n//# sourceMappingURL=data:application/json;base64," + BLOB + "\n"),
    ("table.c", "int t[] = {" + "0x1f, 0x2e, " * 300 + "};\n"), ("emoji.js", "const e = '" + "\U0001f600" * 3000 + "';\n"),
]

CODE_WS_PATHS = [
    # personal folders with ambiguous names: kept
    "Personal/House/build/plan.jpg", "Personal/Writing/out/draft.md", "Personal/Fitness/target/run.csv",
    "Personal/Business/vendor/invoice.pdf", "Personal/Scripts/bin/backup.sh", "build/old.txt", "out/x.txt",
    # node app with git
    "acme-web/package.json", "acme-web/.git/HEAD", "acme-web/.git/config", "acme-web/.git/info/exclude",
    "acme-web/.gitignore", "acme-web/src/index.ts", "acme-web/src/build/helper.ts", "acme-web/build/main.js",
    "acme-web/dist/main.js", "acme-web/node_modules/react/index.js", "acme-web/.next/cache/x",
    "acme-web/npm-debug.log", "acme-web/package-lock.json", "acme-web/.env.local", "acme-web/coverage/lcov.info",
    "acme-web/public/vendor.min.js", "acme-web/scratch/notes.md",
    # rust
    "rustbox/Cargo.toml", "rustbox/Cargo.lock", "rustbox/.git/HEAD", "rustbox/src/main.rs",
    "rustbox/target/debug/rustbox", "rustbox/target/CACHEDIR.TAG",
    # dotfiles: git only, bin kept
    "dotfiles/.git/HEAD", "dotfiles/.gitignore", "dotfiles/bin/git-cleanup", "dotfiles/zsh/.zshrc",
    "dotfiles/nvim/plugin/packer_compiled.lua",
    # go: bin + vendor
    "gopher/go.mod", "gopher/go.sum", "gopher/main.go", "gopher/bin/gopher", "gopher/vendor/github.com/x/y.go",
    "gopher/api/user.pb.go",
    # python with odd venvs
    "ml/setup.py", "ml/requirements.txt", "ml/.git/HEAD", "ml/py311/pyvenv.cfg", "ml/py311/lib/python3.11/x.py",
    "ml/env/pyvenv.cfg", "ml/env/bin/python", "ml/envs/analysis/conda-meta/history", "ml/envs/analysis/lib/x.py",
    "ml/ml_exp/model.py", "ml/ml_exp.egg-info/PKG-INFO", "ml/.mypy_cache/3.11/x.json", "ml/build/lib/x.py",
    "ml/notebooks/env/readme.md",
    # unity
    "starfall/Assets/Scripts/Player.cs", "starfall/ProjectSettings/ProjectVersion.txt", "starfall/Library/x.asset",
    "starfall/Temp/x", "starfall/obj/Debug/x", "starfall/Packages/manifest.json", "starfall/Starfall.sln",
    "starfall/bin/x.dll",
    # monorepo with a nested package
    "mono/package.json", "mono/.git/HEAD", "mono/packages/ui/package.json", "mono/packages/ui/dist/index.js",
    "mono/packages/ui/src/index.ts", "mono/packages/ui/src/dist/keep.ts", "mono/tools/dist/script.js",
    # nested repo inside a repo
    "mono/vendor-repo/.git/HEAD", "mono/vendor-repo/a.log", "mono/vendor-repo/readme.md",
    # a project folder without git: .gitignore not applied, outputs skipped
    "oldsite/package.json", "oldsite/.gitignore", "oldsite/secret.cfg", "oldsite/build/app.js", "oldsite/src/a.js",
    # bundles, junk, sensitive
    "swift/App.xcodeproj/project.pbxproj", "swift/Podfile", "swift/Pods/Alamofire/x.swift", "swift/App/main.swift",
    "swift/build/x.o", ".DS_Store", "keys/.ssh/id_ed25519", "creds/.aws/credentials",
    # siftignore and .ignore
    "lab/.git/HEAD", "lab/.siftignore", "lab/.ignore", "lab/big-assets/hero.png", "lab/design/a.psd",
    "lab/notes-private/todo.md", "lab/src/a.ts", "lab/out/x.txt", "lab/src/out/y.ts", "lab/package.json",
    "lab/dist/keep/x.js", "lab/dist/other.js",
    # an empty folder and a Pods project marker
    "empty/", "ios/Pods/Pods.xcodeproj/project.pbxproj", "ios/Pods/Alamofire/x.swift", "ios/Runner/main.swift",
]
# (the reviewer's cases) venv known only by its marker, nested skips below an include, git's word on build folders
REVIEW_PATHS = [
    "proj/package.json", "proj/.git/HEAD", "proj/.gitignore", "proj/src/a.ts",
    "proj/data/table.txt", "proj/data/raw.log", "proj/data/node_modules/x/index.js", "proj/data/env/pyvenv.cfg",
    "proj/data/env/lib/site.py", "proj/data/.venv/lib/x.py", "proj/data/package-lock.json", "proj/data/api.pb.go",
    "proj/data/__pycache__/x.pyc", "proj/data/sub/package.json", "proj/data/sub/dist/x.js", "proj/data/sub/.gitignore",
    "proj/data/sub/secret.cfg", "proj/data/sub/README.md",
    "py311/pyvenv.cfg", "py311/lib/python3.11/site.py", "py311/lib/python3.11/deep/x.py",
    # the repo's .gitignore leaves build/ and dist/ alone: they are committed, keep them; target/, vendor/ never
    "rust/Cargo.toml", "rust/.git/HEAD", "rust/.gitignore", "rust/target/x.txt", "rust/target/y.rs", "rust/src/main.rs",
    "tracked/package.json", "tracked/.git/HEAD", "tracked/.gitignore", "tracked/build/webpack.config.js",
    "tracked/dist/index.js", "tracked/coverage/lcov.info", "tracked/pkg/a/package.json", "tracked/pkg/a/build/x.js",
    "norules/package.json", "norules/.git/HEAD", "norules/.gitignore", "norules/build/x.js",
    "goapp/go.mod", "goapp/.git/HEAD", "goapp/.gitignore", "goapp/vendor/x/y.go", "goapp/bin/setup.sh",
    # weak markers do not make a project
    "Thesis/Makefile", "Thesis/thesis.tex", "Thesis/build/thesis.pdf", "Thesis/obj/model.obj", "Thesis/coverage/map.png",
    "Course/requirements.txt", "Course/build/notes.md", "Course/dist/handout.pdf",
    "GitThesis/.git/HEAD", "GitThesis/Makefile", "GitThesis/build/thesis.pdf",
]
REVIEW_TEXTS = {
    "proj/.gitignore": "/data/\n*.log\n", "proj/data/sub/.gitignore": "secret.cfg\n", "proj/.git/HEAD": "ref: refs/heads/main\n",
    "rust/.gitignore": "!*.txt\n", "tracked/.gitignore": "node_modules/\n", "norules/.gitignore": "# nothing yet\n\n",
    "goapp/.gitignore": "*.test\n",
}
REVIEW_QUERIES = [["py311", True], ["py311/lib", True], ["py311/lib/python3.11/site.py", False], ["rust/target", True],
                  ["rust/target/x.txt", False], ["rust/target/y.rs", False], ["proj/data/raw.log", False],
                  ["proj/data/node_modules/x/index.js", False], ["proj/data/env/lib/site.py", False],
                  ["proj/data/sub/dist/x.js", False], ["proj/data/sub/secret.cfg", False], ["proj/data/table.txt", False]]

# nested repos and '!' lines overturn what an outer .gitignore says about folders below them
NESTED_PATHS = ["outer/.git/HEAD", "outer/.gitignore", "outer/env/x.txt", "outer/logs/a/b.txt", "outer/inner/.git/HEAD",
                "outer/inner/env/pyvenv.cfg", "outer/inner/env/lib/x.py", "outer/inner/logs/a.txt", "outer/sub/.gitignore",
                "outer/sub/env/pyvenv.cfg", "outer/sub/env/x.py", "outer/sub/logs/a.txt", "outer/sub/node_modules/a/b/x.js"]
NESTED_TEXTS = {"outer/.gitignore": "env/\nlogs/\n", "outer/sub/.gitignore": "!env/\n!logs/\n"}

# an include lifts an outer ignore rule, but does not turn it into git's word that the build output below is committed
BUILD_PATHS = [
    "a/.git/HEAD", "a/.gitignore", "a/package.json", "a/data/package.json", "a/data/dist/x.js", "a/data/src/a.ts",
    "a/data/sub/package.json", "a/data/sub/build/x.js", "a/data/own/package.json", "a/data/own/.gitignore", "a/data/own/dist/x.js",
    "b/.git/HEAD", "b/.gitignore", "b/web/package.json", "b/web/dist/x.js", "b/web/build/x.js", "b/web/out/committed.js",
    "b/web/src/a.ts", "b/own/package.json", "b/own/.gitignore", "b/own/dist/x.js", "b/keep/package.json", "b/keep/.gitignore",
    "b/keep/dist/x.js",
    "a/repo/.git/HEAD", "a/repo/.gitignore", "a/repo/package.json", "a/repo/dist/x.js",
]
BUILD_TEXTS = {"a/.gitignore": "data/\nrepo/\n", "a/data/own/.gitignore": "*.log\n", "a/repo/.gitignore": "*.log\n",
               "b/.gitignore": "dist/\nbuild/\n", "b/own/.gitignore": "*.log\n", "b/keep/.gitignore": "!dist/\n"}
BUILD_QUERIES = [["a/data/dist", True], ["a/data/dist/x.js", False], ["a/data/sub/build", True], ["a/data/own/dist", True],
                 ["b/web/dist", True], ["b/web/build/x.js", False], ["b/web/out", True], ["b/own/dist", True],
                 ["b/keep/dist", True], ["a/repo/dist", True]]

CODE_WS_TEXTS = {
    "acme-web/.git/HEAD": "ref: refs/heads/main\n",
    "acme-web/.git/config": "[core]\n\tignorecase = true\n",
    "acme-web/.git/info/exclude": "scratch/\n",
    "acme-web/.gitignore": "*.LOG\n/dist/\n.env*\n!/public/\n",
    "rustbox/.git/HEAD": "3f2a9c1b0d4e5f60718293a4b5c6d7e8f9012345\n",
    "dotfiles/.git/HEAD": "ref: refs/heads/main\n",
    "dotfiles/.gitignore": "nvim/plugin/packer_compiled.lua\n",
    "ml/.git/HEAD": "ref: refs/heads/exp/lr\n",
    "mono/.git/HEAD": "ref: refs/heads/main\n",
    "mono/vendor-repo/.git/HEAD": "ref: refs/heads/main\n",
    "oldsite/.gitignore": "secret.cfg\n",
    "lab/.git/HEAD": "ref: refs/heads/lab\n",
    "lab/.siftignore": "big-assets/\n*.psd\n!dist/keep/\n",
    "lab/.ignore": "notes-private/\n",
}


def _under(top: str, paths: list, texts: dict) -> tuple:
    return [f"{top}/{p}" for p in paths], {f"{top}/{k}": v for k, v in texts.items()}


# findings of the review before the merge (docs/progress/CODEFOLDERS-FIXES.md)
ENV = ["pyvenv.cfg", "bin/pip", "include/x.h", "lib/python3.11/site-packages/x.py", "lib64/y"]
ENV_PATHS = [f"myapp/{p}" for p in ENV + [".git/HEAD", "app.py", "README.md", "src/lib/a.py"]] + \
    [f"tracked/{p}" for p in ENV + [".git/HEAD", ".gitignore", "setup.py", "Scripts/x.ps1"]] + \
    [f"dot/{p}" for p in ENV + [".gitignore", "CACHEDIR.TAG", ".lock", "main.py", "pkg/m.py"]] + \
    [f"docs/{p}" for p in ENV + ["thesis.tex"]] + [f"py311/{p}" for p in ENV + [".gitignore", "CACHEDIR.TAG", ".lock"]] + \
    [f"env/{p}" for p in ENV] + ["mini/conda-meta/a.json", "mini/LICENSE.txt", "mini/bin/python", "mini/pkgs/a/b.py",
                                 "cproj/conda-meta/a.json", "cproj/package.json", "cproj/pkgs/a/b.py", "cproj/ssl/c.cnf",
                                 "cproj/src/i.js"]
ENV_TEXTS = {"tracked/.gitignore": "__pycache__/\n/lib/\n", "dot/.gitignore": "# Created by venv\n*\n", "py311/.gitignore": "*\n"}
OFF_PATHS = ["svc/.git/HEAD", "svc/.gitignore", "svc/go.mod", "svc/bin/deploy.sh", "svc/vendor/x.go", "svc/a.log",
             "web/.git/HEAD", "web/.gitignore", "web/package.json", "web/build/webpack.config.js", "web/dist/index.js",
             "web/coverage/lcov.info", "web/data/package.json", "web/data/dist/x.js", "kept/.git/HEAD", "kept/.gitignore",
             "kept/Cargo.toml", "kept/target/notes.txt", "norepo/.gitignore", "norepo/package.json", "norepo/dist/x.js",
             "out/.git/HEAD", "out/.gitignore", "out/in/.git/HEAD", "out/in/.gitignore", "out/in/package.json", "out/in/build/x.js"]
OFF_TEXTS = {"svc/.gitignore": "*.log\n", "web/.gitignore": "node_modules/\n/coverage/\n/data/\n", "kept/.gitignore": "!/target/\n",
             "norepo/.gitignore": "*.log\n", "out/.gitignore": "in/\n", "out/in/.gitignore": "*.log\n"}
ANCHOR_PATHS = [".gitignore", "data/a.csv", "x.log", "p0/.git/HEAD", "p0/.gitignore", "p0/data/big.csv", "p0/x.log",
                "p1/.git/HEAD", "p1/.gitignore", "p1/data/big.csv", "node_modules/a.js", "p1/node_modules/a.js"]
ANCHOR_TEXTS = {k: "/data/\n*.log\n" for k in (".gitignore", "p0/.gitignore", "p1/.gitignore")}
HOME_PATHS = [".git/HEAD", ".gitignore", ".zshrc", "Documents/a.txt", "code/p/.git/HEAD", "code/p/.gitignore", "code/p/x.log"]
HOME_TEXTS = {".gitignore": "*\n!.zshrc\n", "code/p/.gitignore": "*.log\n"}
ZIP_PATHS = [".gitignore", "data/x.csv", "a.log", "src/a.py", "src/.gitignore", "src/b.bak"]
ZIP_TEXTS = {".gitignore": "data/\n*.log\n", "src/.gitignore": "*.bak\n"}
REVIEW_SCANS = [
    {"name": "projects that are also virtualenvs", "paths": ENV_PATHS, "texts": ENV_TEXTS, "settings": {},
     "queries": [["myapp/lib/python3.11/site-packages/x.py", False], ["tracked/bin/pip", False], ["cproj/pkgs/a", True]]},
    {"name": "projects that are also virtualenvs, include", "paths": ENV_PATHS, "texts": ENV_TEXTS,
     "settings": {"include": ["myapp/bin", "py311"]}},
    {"name": "a root that is also a virtualenv", "paths": ENV + ["app.py", "src/x.py"], "settings": {}, "rootName": "app"},
    {"name": "a virtualenv added on purpose", "paths": ENV, "settings": {}, "rootName": "env"},
    {"name": "committed build folders", "paths": OFF_PATHS, "texts": OFF_TEXTS, "settings": {}},
    {"name": "committed build folders, gitignore off", "paths": OFF_PATHS, "texts": OFF_TEXTS,
     "settings": {"respectGitignore": False}},
    *({"name": f"include {g}", "paths": ANCHOR_PATHS, "texts": ANCHOR_TEXTS, "settings": {"include": [g]}}
      for g in ("data", "/data", "/data/", "/data/**", "/x.log", "/p1/data", "/node_modules", "//data")),
    {"name": "dotfiles in the home folder", "paths": HOME_PATHS, "texts": HOME_TEXTS, "settings": {}, "rootName": "u"},
    {"name": "dotfiles by info/exclude", "paths": HOME_PATHS[:1] + HOME_PATHS[2:] + [".git/info/exclude"], "settings": {},
     "texts": {".git/info/exclude": "/*\n", "code/p/.gitignore": "*.log\n"}},
    {"name": "a list of what may stay", "paths": [".git/HEAD", ".gitignore", "a/x.txt", "a/x.bin"], "settings": {},
     "texts": {".gitignore": "*\n!*/\n!*.txt\n"}},
    dict(zip(("paths", "texts"), _under("home", HOME_PATHS, HOME_TEXTS)), name="dotfiles below the root", settings={}),
    {"name": "everything in a .siftignore", "paths": [".siftignore", "a/x.txt"], "texts": {".siftignore": "*\n"}, "settings": {}},
    {"name": "an unpacked copy", "paths": ZIP_PATHS, "texts": ZIP_TEXTS, "settings": {}},
    {"name": "an unpacked copy, gitignore off", "paths": ZIP_PATHS, "texts": ZIP_TEXTS, "settings": {"respectGitignore": False}},
    dict(zip(("paths", "texts"), _under("sub", ZIP_PATHS, ZIP_TEXTS)), name="an unpacked copy below the root", settings={}),
]


def exclusions_extra() -> list:
    res = []
    for rel, is_dir, rs in WHY:
        for sd in ((True, False) if (".env" in rel or ".ssh" in rel) else (True,)):
            res.append({"fn": "classify_why", "relPath": rel, "isDir": is_dir, "rootSettings": rs,
                        "sensitiveDefaults": sd, "out": list(exclusions.classify_why(rel, is_dir, rs, sd))})
    for name in ("yarn.lock", "Pipfile.lock", "app.min.js", "app.MIN.JS", "x.css.map", "x.map", "x_pb2_grpc.py",
                 "zz_generated.deepcopy.go", "notes.txt", "Manifest.toml", "lockfile"):
        res.append({"fn": "generated_name", "name": name, "out": exclusions.generated_name(name)})
    for name, head in HEAD_TEXTS:
        res.append({"fn": "sniff_generated", "name": name, "head": head, "out": exclusions.sniff_generated(name, head)})
    scans = [
        {"name": "code workspace", "paths": CODE_WS_PATHS, "texts": CODE_WS_TEXTS, "settings": {}, "rootName": "WORKSPACE",
         "explain": [["acme-web/npm-debug.log", False], ["acme-web/dist", True], ["acme-web/build", True],
                     ["lab/design/a.psd", False], ["ml/py311", True], ["acme-web/src/index.ts", False]],
         "queries": [["acme-web/dist/main.js", False], ["rustbox/target/debug/rustbox", False],
                     ["acme-web/public/vendor.min.js", False], ["lab/notes-private/todo.md", False],
                     ["mono/packages/ui/dist/index.js", False], ["Personal/House/build/plan.jpg", False]],
         "projectOf": ["acme-web/src/index.ts", "mono/packages/ui/src/index.ts", "mono/tools/dist/script.js",
                       "mono", "Personal/x", "", "mono/vendor-repo/readme.md"]},
        {"name": "gitignore off", "paths": CODE_WS_PATHS, "texts": CODE_WS_TEXTS,
         "settings": {"respectGitignore": False}, "rootName": "WORKSPACE"},
        {"name": "include and exclude", "paths": CODE_WS_PATHS, "texts": CODE_WS_TEXTS, "rootName": "WORKSPACE",
         "settings": {"include": ["acme-web/dist", "starfall/Library", "ml/py311", "lab/design"],
                      "exclude": ["Personal/Business"], "namesOnly": ["rustbox/src"]}},
        {"name": "sensitive off", "paths": CODE_WS_PATHS, "texts": CODE_WS_TEXTS, "settings": {}, "sensitive": False},
        {"name": "root is a project in a repo", "rootInRepo": True, "rootName": "app", "settings": {},
         "paths": ["package.json", ".gitignore", "a.log", "src/x.ts", "dist/y.js", "build/z.js", "pyvenv.cfg",
                   "lib/x.py"],
         "texts": {".gitignore": "*.log\n"}},
        {"name": "root with a .gitignore and no .git", "rootName": "app", "settings": {},
         "paths": ["package.json", ".gitignore", "a.log", "src/x.ts"], "texts": {".gitignore": "*.log\n"}},
        {"name": "lab", "rootName": "gitignore-lab", "settings": {},
         "paths": ["package.json", ".git/HEAD", ".gitignore", ".ignore", ".siftignore", "src/.gitignore",
                   "packages/core/.gitignore"] + LAB_FILES,
         "texts": {".gitignore": LAB_GITIGNORE, ".git/info/exclude": LAB_IGNORES[1]["text"],
                   "src/.gitignore": "*.snap\n", "packages/core/.gitignore": LAB_IGNORES[3]["text"],
                   ".ignore": "notes-private/\n", ".siftignore": "big-assets/\n*.psd\n", ".git/HEAD": "ref: refs/heads/lab\n"}},
    ]
    for name, inc in (("review", None), ("review, include data", ["proj/data"]), ("review, include data/**", ["proj/data/**"]),
                      ("review, include by name", ["env", "target", "node_modules"]), ("review, include *", ["proj/*"])):
        scans.append({"name": name, "paths": REVIEW_PATHS, "texts": REVIEW_TEXTS, "rootName": "WS",
                      "settings": {"include": inc} if inc else {}, "queries": REVIEW_QUERIES,
                      "explain": [["proj/data/table.txt", False], ["proj/data", True], ["py311/lib", True]]})
    scans.append({"name": "include the loose files of a folder", "rootName": "WS", "settings": {"include": ["p/*"]},
                  "paths": ["p/.git/HEAD", "p/.gitignore", "p/package.json", "p/a.log", "p/b.pyc", "p/data/x.csv",
                            "p/dist/y.js", "p/target/z", "p/sub/c.log", "p/sub/data/w.csv"],
                  "texts": {"p/.gitignore": "*.log\ndata/\n/dist/\n"}, "explain": [["p/data", True]],
                  "queries": [["p/data/x.csv", False], ["p/dist/y.js", False], ["p/a.log", False]]})
    scans.append({"name": "nested repos and re-includes", "paths": NESTED_PATHS, "texts": NESTED_TEXTS, "settings": {}})
    for name, st in (("build below an include, none", {}), ("build below an include", {"include": ["a/data", "a/repo", "b/web", "b/own", "b/keep"]}),
                     ("build below an include, deep", {"include": ["a/data", "a/data/sub", "b"]}),
                     ("build named by an include", {"include": ["a/data", "a/data/dist", "b/web/dist"]}),
                     ("build below an include, gitignore off", {"include": ["a/data", "b/web"], "respectGitignore": False})):
        scans.append({"name": name, "paths": BUILD_PATHS, "texts": BUILD_TEXTS, "settings": st, "queries": BUILD_QUERIES})
    scans += REVIEW_SCANS
    for e in scans:
        if e["name"] == "lab":
            e["paths"] = e["paths"] + [".git/info/exclude"]
        res.append({"fn": "scan", **e, "out": walk_tree(e)})
    return res


GENERATED = {"ignore.json": gen_ignore, "projects.json": gen_projects}


def generate() -> dict:
    return {name: dumps({"entries": fn()}) for name, fn in GENERATED.items()}


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--check", action="store_true")
    a = ap.parse_args(argv)
    files = generate()
    bad = []
    for name, text in files.items():
        path = OUT / name
        if a.check:
            if not path.exists() or path.read_text(encoding="utf-8") != text:
                bad.append(name)
        else:
            path.write_text(text, encoding="utf-8")
    if bad:
        print("out of date (run python tools/gen_vectors_codefolders.py): " + ", ".join(bad), file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
