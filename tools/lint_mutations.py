#!/usr/bin/env python3
"""G3 lint: nothing moves, renames or deletes files outside the organize code (docs/SPEC.md §12 G1/G3). Owner: P15.

    python tools/lint_mutations.py [--root <repo>] [--json]

Fails (exit 1) on:
  Python (mac/, AST based): os.remove/unlink/rmdir/rename/replace/removedirs/renames, shutil.rmtree/move, and the
    pathlib-style method calls .unlink() .rmdir() .rename(x) .replace(x) (one argument: str.replace needs two)
    outside mac/sift/organize/ and the allowlist below; any subprocess call that mentions ffmpeg/ffprobe outside
    mac/sift/ffmpeg.py (every ffmpeg run must get -protocol_whitelist file,pipe there, §12 G1).
  JavaScript (site/app/, not vendor/ or lib/): FileSystemHandle .removeEntry( .move( .createWritable( outside
    site/app/engine/web/organize/ and the allowlist below.
An allowlist entry names a file, optionally the only functions in it that may mutate, and the reason. Every write it
allows is to Sift's own data, cache, temp or model files, never to a user's file.
"""
from __future__ import annotations

import argparse
import ast
import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent

PY_DIRS = ["mac"]
PY_SKIP = ["mac/vendor/", "mac/launcher/"]
PY_ORGANIZE = ["mac/sift/organize/"]
JS_DIRS = ["site/app"]
JS_SKIP = ["site/app/vendor/", "site/app/lib/", "site/app/models/"]
JS_ORGANIZE = ["site/app/engine/web/organize/"]
FFMPEG_HOME = "mac/sift/ffmpeg.py"

OS_FUNCS = {"remove", "unlink", "rmdir", "rename", "replace", "removedirs", "renames"}
SHUTIL_FUNCS = {"rmtree", "move"}
METHODS_ANY_ARGS = {"unlink", "rmdir"}            # Path.unlink(missing_ok=...), Path.rmdir()
METHODS_ONE_ARG = {"rename", "replace"}           # Path.rename(target) / Path.replace(target); str.replace(a, b)
SUBPROCESS_FUNCS = {("subprocess", n) for n in ("run", "Popen", "call", "check_call", "check_output", "getoutput",
                                                "getstatusoutput")} | \
                   {("os", n) for n in ("system", "popen", "execv", "execve", "execvp", "execvpe", "execl", "execle",
                                        "execlp", "execlpe", "spawnv", "spawnve", "spawnvp", "spawnvpe", "posix_spawn",
                                        "posix_spawnp")} | \
                   {("asyncio", "create_subprocess_exec"), ("asyncio", "create_subprocess_shell")}
FF_RE = re.compile(r"ff(?:mpeg|probe)", re.I)

# Sift-owned writes (§12 G3 allowlist). "functions": None = the whole file.
PY_ALLOW: dict[str, dict] = {
    "mac/sift/pipeline/workers.py": {"functions": None, "why": "worker temp dirs and render outputs in Sift's cache"},
    "mac/sift/pipeline/scheduler.py": {"functions": None, "why": "temp dirs of finished jobs in Sift's cache"},
    "mac/sift/pipeline/sandbox_exec.py": {"functions": None, "why": "atomic write of the sandbox profile in Sift's data dir"},
    "mac/sift/media/downloader.py": {"functions": None, "why": "model .part files and their atomic rename into Sift's models dir"},
    "mac/sift/media/models.py": {"functions": None, "why": "Sift's model files and verified markers"},
    "mac/sift/search/userdata.py": {"functions": None, "why": "userdata snapshots in Sift's data dir (keep 14)"},
    "mac/sift/rpc/privacy.py": {"functions": None, "why": "'Delete all Sift data': Sift's own data, cache and log dirs"},
    "mac/sift/paths.py": {"functions": {"clear_tmp", "remove_thumbs_of"}, "why": "Sift's tmp dir and thumbnail cache"},
    # SPEC-GAP (P15): not in the §12 G3 list, found by this lint; each writes only a Sift-owned path.
    "mac/sift/settings.py": {"functions": None, "why": "atomic write of Sift's settings.json"},
    "mac/sift/app.py": {"functions": {"_move_aside"}, "why": "moves a corrupt index.sqlite (+wal/shm) aside in Sift's data dir"},
    "mac/sift/ffmpeg.py": {"functions": None, "why": "removes its own stderr temp file in Sift's tmp dir"},
    "mac/sift/win/wos.py": {"functions": None, "why": "Windows: the `os` handed to the modules above and to the organize code; it only "
                                                      "forwards their calls"},
    "mac/sift/win/recycle.py": {"functions": {"rename"}, "why": "Windows: organize/fsops.rename_excl; removes the Recycle Bin's own note of "
                                                                "a file that was brought back"},
    "mac/sift/win/launcher.py": {"functions": {"_keep_render", "_say_why"}, "why": "previews and notes of readers in Sift's temp folder"},
    "mac/sift/win/textutil.py": {"functions": {"_tar_exe"}, "why": "removes its own log in Sift's temp folder"},
    "mac/sift/shell/single_instance.py": {"functions": None, "why": "Sift's single-instance socket file"},
}
JS_ALLOW: dict[str, dict] = {
    "site/app/engine/web/storage.js": {"calls": {"createWritable", "removeEntry"},
                                       "why": "auto-backup file the user chose for Sift's index; wiping Sift's own OPFS 'sift' dir"},
}
# `.move(` receivers that are not file handles: the UI's action dispatcher (actions.move → organize planning flow).
JS_MOVE_RECEIVER_OK = {"actions"}


def _rel(p: Path, root: Path) -> str:
    return p.relative_to(root).as_posix()


def _under(rel: str, prefixes: list[str]) -> bool:
    return any(rel.startswith(p) for p in prefixes)


class _PyVisitor(ast.NodeVisitor):
    def __init__(self, rel: str) -> None:
        self.rel = rel
        self.func_stack: list[str] = []
        self.hits: list[dict] = []
        self.aliases: dict[str, str] = {}          # local name -> "os.remove" etc. (from os import remove as rm)

    def visit_FunctionDef(self, node: ast.AST) -> None:
        self.func_stack.append(node.name)  # type: ignore[attr-defined]
        self.generic_visit(node)
        self.func_stack.pop()

    visit_AsyncFunctionDef = visit_FunctionDef

    def visit_ImportFrom(self, node: ast.ImportFrom) -> None:
        if node.module in ("os", "shutil", "subprocess", "asyncio"):
            for a in node.names:
                self.aliases[a.asname or a.name] = f"{node.module}.{a.name}"
        self.generic_visit(node)

    def _add(self, node: ast.AST, kind: str, what: str) -> None:
        self.hits.append({"file": self.rel, "line": getattr(node, "lineno", 0), "kind": kind, "call": what,
                          "function": self.func_stack[-1] if self.func_stack else None})

    def visit_Call(self, node: ast.Call) -> None:
        f = node.func
        dotted = None
        if isinstance(f, ast.Attribute) and isinstance(f.value, ast.Name):
            dotted = f"{f.value.id}.{f.attr}"
        elif isinstance(f, ast.Name) and f.id in self.aliases:
            dotted = self.aliases[f.id]
        if dotted:
            mod, _, name = dotted.partition(".")
            if (mod == "os" and name in OS_FUNCS) or (mod == "shutil" and name in SHUTIL_FUNCS):
                self._add(node, "mutation", dotted)
            elif (mod, name) in SUBPROCESS_FUNCS and self.rel != FFMPEG_HOME:
                if any(FF_RE.search(s) for s in _strings_and_names(node)):
                    self._add(node, "ffmpeg", dotted)
        if isinstance(f, ast.Attribute) and not (isinstance(f.value, ast.Name) and f.value.id in ("os", "shutil")):
            if f.attr in METHODS_ANY_ARGS:
                self._add(node, "mutation", "." + f.attr + "()")
            elif f.attr in METHODS_ONE_ARG and len(node.args) == 1 and not node.keywords:
                self._add(node, "mutation", "." + f.attr + "(x)")
        self.generic_visit(node)


def _strings_and_names(node: ast.AST) -> list[str]:
    out: list[str] = []
    for n in ast.walk(node):
        if isinstance(n, ast.Constant) and isinstance(n.value, str):
            out.append(n.value)
        elif isinstance(n, ast.Name):
            out.append(n.id)
        elif isinstance(n, ast.Attribute):
            out.append(n.attr)
    return out


def lint_python(root: Path) -> list[dict]:
    problems: list[dict] = []
    for d in PY_DIRS:
        for p in sorted((root / d).rglob("*.py")):
            rel = _rel(p, root)
            if _under(rel, PY_SKIP) or "/__pycache__/" in rel:
                continue
            try:
                tree = ast.parse(p.read_text("utf-8"), filename=rel)
            except SyntaxError as e:
                problems.append({"file": rel, "line": e.lineno or 0, "kind": "syntax", "call": str(e), "function": None})
                continue
            v = _PyVisitor(rel)
            v.visit(tree)
            for h in v.hits:
                if h["kind"] == "mutation":
                    if _under(rel, PY_ORGANIZE):
                        continue
                    allow = PY_ALLOW.get(rel)
                    if allow and (allow["functions"] is None or h["function"] in allow["functions"]):
                        continue
                problems.append(h)
    return problems


_JS_CALL_RE = re.compile(r"(?:([A-Za-z_$][\w$]*)\s*\??\.\s*)?\b(removeEntry|move|createWritable)\s*\(")


def _strip_js_comments(src: str) -> str:
    """Blank out // and /* */ comments (keeping line numbers); strings are left alone (a mention in a string is
    reported, which errs on the safe side)."""
    out = []
    i, n = 0, len(src)
    quote = None
    while i < n:
        c = src[i]
        if quote:
            out.append(c)
            if c == "\\" and i + 1 < n:
                out.append(src[i + 1])
                i += 2
                continue
            if c == quote:
                quote = None
            i += 1
            continue
        if c in "'\"`":
            quote = c
            out.append(c)
            i += 1
            continue
        if src.startswith("//", i):
            j = src.find("\n", i)
            j = n if j < 0 else j
            i = j
            continue
        if src.startswith("/*", i):
            j = src.find("*/", i + 2)
            j = n if j < 0 else j + 2
            out.append("".join("\n" if ch == "\n" else " " for ch in src[i:j]))
            i = j
            continue
        out.append(c)
        i += 1
    return "".join(out)


def lint_js(root: Path) -> list[dict]:
    problems: list[dict] = []
    for d in JS_DIRS:
        for p in sorted(list((root / d).rglob("*.js")) + list((root / d).rglob("*.mjs"))):
            rel = _rel(p, root)
            if _under(rel, JS_SKIP) or _under(rel, JS_ORGANIZE):
                continue
            src = _strip_js_comments(p.read_text("utf-8"))
            for m in _JS_CALL_RE.finditer(src):
                recv, call = m.group(1), m.group(2)
                if call == "move" and recv is None:
                    continue                      # a bare move(...) function, not a handle method
                if call == "move" and recv in JS_MOVE_RECEIVER_OK:
                    continue
                allow = JS_ALLOW.get(rel)
                if allow and call in allow["calls"]:
                    continue
                line = src.count("\n", 0, m.start()) + 1
                problems.append({"file": rel, "line": line, "kind": "mutation", "call": f".{call}(", "function": None})
    return problems


def run(root: Path = ROOT) -> list[dict]:
    return lint_python(root) + lint_js(root)


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--root", type=Path, default=ROOT)
    ap.add_argument("--json", action="store_true")
    a = ap.parse_args(argv)
    problems = run(a.root.resolve())
    if a.json:
        print(json.dumps(problems, indent=1))
    elif not problems:
        print("lint_mutations: clean (file mutations only in organize code and Sift-owned paths; ffmpeg only via sift/ffmpeg.py)")
    else:
        for h in problems:
            where = f" in {h['function']}()" if h.get("function") else ""
            msg = ("ffmpeg/ffprobe subprocess outside mac/sift/ffmpeg.py" if h["kind"] == "ffmpeg"
                   else "file-mutating call outside the organize code" if h["kind"] == "mutation" else h["kind"])
            print(f"{h['file']}:{h['line']}: {msg}: {h['call']}{where}", file=sys.stderr)
    return 1 if problems else 0


if __name__ == "__main__":
    sys.exit(main())
