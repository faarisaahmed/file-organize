"""Gitignore-style ignore files: .gitignore, .git/info/exclude, .ignore and .siftignore (docs/SPEC.md §7.7,
docs/progress/CODEFOLDERS-CORE.md). Twin: engine/core/ignore.js (vectors: tests/vectors/ignore.json).

Semantics are git's (gitignore(5) + wildmatch), combined the way ripgrep combines them:
  - blank lines and '#' comments are skipped; '\\#' and '\\!' are literal; trailing spaces are dropped unless
    escaped ('\\ '); a CR before the newline and a UTF-8 BOM are dropped.
  - '!' re-includes; a trailing '/' matches directories only; a '/' at the start or in the middle anchors the
    pattern to the ignore file's folder, otherwise it matches the name at any depth below that folder.
  - '*' and '?' never cross '/'; '[...]' classes ('!'/'^' negation, ranges, [:alpha:]-style names) never match '/';
    '**/' leading, '/**/' inner and '/**' trailing match any number of folders; other '**' act as '*';
    '\\x' is a literal x. A malformed pattern (unclosed '[', unknown [:class:], trailing '\\') never matches.
  - Within one file the LAST matching line wins. Across files of one kind the DEEPEST file with a matching line
    wins. Across kinds: .siftignore > .ignore > .gitignore > .git/info/exclude (ripgrep: .rgignore > .ignore >
    .gitignore > exclude).
  - .gitignore and .git/info/exclude apply only inside a git repository (a folder with '.git', or the whole root
    with root_in_repo=True: also a root with a .gitignore and no .git, see exclusions.ScanFilter), and stop at the nearest repository root (an outer repo's .gitignore does not reach
    into a nested repo). .ignore and .siftignore apply anywhere.
  - A path inside an ignored folder is ignored (a '!' line cannot re-include it): `ignored()` checks the
    ancestors; a top-down walk that prunes ignored folders gets the same answer from `check()` alone.
  - Matching is case-sensitive unless the repository says core.ignorecase = true (macOS and Windows git do).
Ignore files above the scanned root and git's global excludesFile are not read (the browser cannot see them); the Mac
engine adds those above a root that lies inside a repository (pipeline/scan.py RootIgnores).
"""
from __future__ import annotations

import re
import unicodedata
from typing import Optional

IGNORE_FILES = (".siftignore", ".ignore", ".gitignore")
KIND_OF_FILE = {".siftignore": "siftignore", ".ignore": "ignorefile", ".gitignore": "gitignore",
                ".git/info/exclude": "git-exclude"}
PRIORITY = ("siftignore", "ignorefile", "gitignore", "git-exclude")
GIT_KINDS = frozenset(("gitignore", "git-exclude"))

_POSIX = {
    "alnum": ((48, 57), (65, 90), (97, 122)), "alpha": ((65, 90), (97, 122)), "blank": ((32, 32), (9, 9)),
    "cntrl": ((0, 31), (127, 127)), "digit": ((48, 57),), "graph": ((33, 126),), "lower": ((97, 122),),
    "print": ((32, 126),), "punct": ((33, 47), (58, 64), (91, 96), (123, 126)),
    "space": ((9, 13), (32, 32)), "upper": ((65, 90),), "xdigit": ((48, 57), (65, 70), (97, 102)),
}


def _cp(c: int) -> str:
    return f"\\U{c:08x}" if c > 0xFFFF else f"\\u{c:04x}"


def _lit(ch: str) -> str:
    return re.escape(ch)


def _class(p: str, i: int) -> Optional[tuple[str, int]]:
    """p[i] == '['. -> (regex, index after ']') or None when malformed."""
    n = len(p)
    j = i + 1
    neg = j < n and p[j] in "!^"
    if neg:
        j += 1
    ranges: list[tuple[int, int]] = []
    first = True
    while True:
        if j >= n:
            return None
        c = p[j]
        if c == "]" and not first:
            j += 1
            break
        first = False
        if c == "[" and j + 1 < n and p[j + 1] == ":":
            k = p.find(":]", j + 2)
            if k >= 0:
                cls = _POSIX.get(p[j + 2:k])
                if cls is None:
                    return None
                ranges.extend(cls)
                j = k + 2
                continue
        if c == "\\":
            j += 1
            if j >= n:
                return None
            c = p[j]
        lo = ord(c)
        j += 1
        if j + 1 < n and p[j] == "-" and p[j + 1] != "]":
            j += 1
            h = p[j]
            if h == "\\":
                j += 1
                if j >= n:
                    return None
                h = p[j]
            j += 1
            ranges.append((lo, ord(h)) if ord(h) >= lo else (lo, lo))   # git: a reversed range keeps its start
        else:
            ranges.append((lo, lo))
    body = "".join(_cp(a) if a == b else f"{_cp(a)}-{_cp(b)}" for a, b in ranges)
    if neg:
        return f"[^/{body}]", j
    return (f"(?!/)[{body}]" if body else "(?!)"), j


# the parts of a pattern that match any number of characters
_STAR, _FOLDERS, _REST = "[^/]*", "(?:.*/)?", ".*"
_ANY = (_STAR, _FOLDERS, _REST)
STARS_MAX = 2                       # a regex tries every way to split the text between more of them: _Linear does not


def _tokens(p: str) -> Optional[list[str]]:
    """A gitignore pattern body (no '!', no leading or trailing '/') -> its parts as regex sources, each matching one
    character or being one of _ANY; None when the pattern is malformed."""
    out: list[str] = []
    i, n = 0, len(p)
    while i < n:
        c = p[i]
        if c == "*":
            j = i
            while j < n and p[j] == "*":
                j += 1
            if j - i >= 2 and (i == 0 or p[i - 1] == "/") and (j == n or p[j] == "/"):
                if j == n:
                    out.append(_REST)
                    i = j
                else:
                    out.append(_FOLDERS)
                    i = j + 1
            else:
                out.append(_STAR)
                i = j
        elif c == "?":
            out.append("[^/]")
            i += 1
        elif c == "[":
            r = _class(p, i)
            if r is None:
                return None
            out.append(r[0])
            i = r[1]
        elif c == "\\":
            if i + 1 >= n:
                return None
            out.append(_lit(p[i + 1]))
            i += 2
        else:
            out.append(_lit(c))
            i += 1
    return out


def wild_to_regex(p: str) -> Optional[str]:
    """A gitignore pattern body -> regex source for a full match, or None."""
    t = _tokens(p)
    return None if t is None else "".join(t)


class _Linear:
    """A pattern with more than STARS_MAX stars, matched in time (text x pattern) at most: it follows every way to match
    at once (the set of places in the pattern reached so far) instead of trying them one after the other. Same answers
    as the regex of the pattern."""

    def __init__(self, tokens: list[str], flags: int) -> None:
        self.n = len(tokens)
        self.any = [t if t in _ANY else None for t in tokens]
        self.rx = [None if a else re.compile(t, flags) for t, a in zip(tokens, self.any)]
        run, best = "", ""                           # the longest plain text in it: names without that never match
        for t, a in zip(tokens, self.any):
            run = "" if a or len(t) > 2 or t == "." or (len(t) == 2 and t[0] != "\\") else run + t[-1]
            best = run if len(run) > len(best) else best
        self.must = "" if flags & re.I else best

    def _reach(self, i: int, states: set) -> None:
        """Place i, and those after it that need no character. n + 1 + i = inside the folders of part i."""
        while i not in states:
            states.add(i)
            if i >= self.n or self.any[i] is None:
                return
            if self.any[i] == _FOLDERS:
                states.add(self.n + 1 + i)
            i += 1

    def fullmatch(self, text: str) -> bool:
        if self.must not in text:
            return False
        states: set[int] = set()
        self._reach(0, states)
        for ch in text:
            now: set[int] = set()
            for i in states:
                if i > self.n:                       # some folder's name goes on, or ends here
                    now.add(i)
                    if ch == "/":
                        self._reach(i - self.n, now)
                elif i < self.n:
                    a = self.any[i]
                    if a is None:
                        if self.rx[i].fullmatch(ch):
                            self._reach(i + 1, now)
                    elif a == _REST or (a == _STAR and ch != "/"):
                        self._reach(i, now)
            if not now:
                return False
            states = now
        return self.n in states


def ignores_all(text: str) -> bool:
    """An ignore file that leaves out everything but what it names ('*', then '!.zshrc'): a made-up file and a made-up
    folder beside it are both ignored."""
    f = IgnoreFile("", "gitignore", text)
    return all((r := f.match("\u00b7", d)) is not None and not r["negated"] for d in (False, True))


def _trim_trailing_spaces(s: str) -> str:
    end = len(s)
    i = 0
    last = 0                                    # index after the last non-space (escaped spaces count)
    while i < end:
        if s[i] == "\\" and i + 1 < end:
            i += 2
            last = i
        elif s[i] == " ":
            i += 1
        else:
            i += 1
            last = i
    return s[:last]


def parse_line(line: str) -> Optional[dict]:
    """One line -> {pattern, negated, dirOnly, anchored, valid, body} or None (blank / comment)."""
    line = unicodedata.normalize("NFC", line)
    if line.endswith("\r"):
        line = line[:-1]
    if not line or line.startswith("#"):
        return None
    raw = _trim_trailing_spaces(line)
    s = raw
    if not s:
        return None
    neg = s.startswith("!")
    if neg:
        s = s[1:]
    dir_only = s.endswith("/")
    if dir_only:
        s = s[:-1]
    if not s:
        return None
    anchored = "/" in s
    if s.startswith("/"):
        s = s[1:]
    if not s:
        return None
    t = _tokens(s)
    return {"pattern": raw, "negated": neg, "dirOnly": dir_only, "anchored": anchored, "valid": t is not None,
            "body": s, "_tokens": t}


def parse(text: str) -> list[dict]:
    """The rules of one ignore file, each with its 1-based line number."""
    if text.startswith("\ufeff"):
        text = text[1:]
    out = []
    for no, line in enumerate(text.split("\n"), 1):
        r = parse_line(line)
        if r is not None:
            r["line"] = no
            out.append(r)
    return out


class IgnoreFile:
    """The compiled rules of one ignore file whose folder is `base` ('' = the root)."""

    def __init__(self, base: str, kind: str, text: str, source: Optional[str] = None, ignore_case: bool = False):
        self.base = base.strip("/")
        self.kind = kind
        self.source = source if source is not None else self.base
        flags = re.S | (re.I if ignore_case else 0)
        self.rules = []
        for r in parse(text):
            t = r["_tokens"]
            if t is None:
                continue
            slow = sum(1 for x in t if x in _ANY) > STARS_MAX
            self.rules.append((r["negated"], r["dirOnly"], r["anchored"],
                               _Linear(t, flags) if slow else re.compile("".join(t), flags), r))
        fast = [r for r in self.rules if not isinstance(r[3], _Linear)]
        self._slow = len(fast) < len(self.rules)
        name_all = [r[3].pattern for r in fast if not r[2]]
        path_all = [r[3].pattern for r in fast if r[2]]
        name_files = [r[3].pattern for r in fast if not r[2] and not r[1]]
        path_files = [r[3].pattern for r in fast if r[2] and not r[1]]

        def comb(lst):
            return re.compile("|".join(f"(?:{x})" for x in lst), flags) if lst else None
        self._quick = {True: (comb(name_all), comb(path_all)), False: (comb(name_files), comb(path_files))}

    def match(self, rel: str, is_dir: bool):
        """The last rule matching `rel` (root-relative, below base), or None."""
        sub = rel[len(self.base) + 1:] if self.base else rel
        name = sub.rsplit("/", 1)[-1]
        qn, qp = self._quick[bool(is_dir)]
        quick = (qn is not None and qn.fullmatch(name)) or (qp is not None and qp.fullmatch(sub))
        if not quick and not self._slow:
            return None
        for neg, dir_only, anchored, rx, r in reversed(self.rules):
            if (dir_only and not is_dir) or (not quick and not isinstance(rx, _Linear)):
                continue
            if rx.fullmatch(sub if anchored else name):
                return r
        return None


def _parent(rel: str) -> str:
    i = rel.rfind("/")
    return rel[:i] if i >= 0 else ""


def _ancestors(d: str) -> list[str]:
    """d and its ancestors, deepest first, ending with ''."""
    out = []
    while True:
        out.append(d)
        if not d:
            return out
        d = _parent(d)


def git_ignore_case(config_text: Optional[str]) -> bool:
    """core.ignorecase from a .git/config text (git's default: false)."""
    if not config_text:
        return False
    section = ""
    for line in config_text.split("\n"):
        s = line.strip()
        if not s or s[0] in "#;":
            continue
        if s.startswith("["):
            section = s[1:s.find("]")].strip().lower() if "]" in s else ""
            continue
        if section == "core" and "=" in s:
            k, v = s.split("=", 1)
            if k.strip().lower() == "ignorecase":
                return v.split("#")[0].split(";")[0].strip().lower() in ("true", "yes", "on", "1")
    return False


class IgnoreTree:
    """Every ignore file seen under one root. Feed it top-down (a folder's files before its children are asked
    about): `mark_repo(dir)` for a folder holding '.git', then `add(dir, kind, text)` per ignore file."""

    def __init__(self, root_in_repo: bool = False):
        self.root_in_repo = bool(root_in_repo)
        self.files: dict[str, dict[str, IgnoreFile]] = {}
        self.repos: dict[str, bool] = {}       # repo root -> ignore_case
        self._chains: dict[str, tuple] = {}
        self._dirs: dict[str, Optional[dict]] = {}

    def _reset(self):
        self._chains.clear()
        self._dirs.clear()

    def mark_repo(self, d: str, ignore_case: bool = False) -> None:
        self.repos[d.strip("/")] = bool(ignore_case)
        self._reset()

    def forget(self, d: str) -> None:
        """Drop what was added for the folder d (before it is listed again)."""
        d = d.strip("/")
        self.files.pop(d, None)
        self.repos.pop(d, None)
        self._reset()

    def has_gitignore(self, d: str, under: Optional[str] = None) -> bool:
        """True when a .gitignore with at least one rule covers the children of d (up to its repo root). `under`: only
        ignore files in that folder or below."""
        chain = self._chain(d.strip("/"))
        if not (self.root_in_repo or any(r for _, _, r in chain)):
            return False
        for _d, fs, is_repo in chain:
            if under is not None and _d != under and not _d.startswith(under + "/"):
                return False
            if fs and "gitignore" in fs and fs["gitignore"].rules:
                return True
            if is_repo:
                return False
        return False

    def _repo_ignore_case(self, d: str) -> bool:
        for a in _ancestors(d):
            if a in self.repos:
                return self.repos[a]
        return False

    def add(self, d: str, kind: str, text: str, source: Optional[str] = None) -> None:
        d = d.strip("/")
        if kind not in PRIORITY:
            raise ValueError(f"unknown ignore kind {kind!r}")
        if source is None:
            name = next((f for f, k in KIND_OF_FILE.items() if k == kind), kind)
            source = f"{d}/{name}" if d else name
        self.files.setdefault(d, {})[kind] = IgnoreFile(d, kind, text, source, self._repo_ignore_case(d))
        self._reset()

    def _chain(self, d: str) -> tuple:
        """((dir, files-or-None, is_repo), ...) for d and its ancestors that hold ignore files or a repo."""
        c = self._chains.get(d)
        if c is None:
            c = tuple((a, self.files.get(a), a in self.repos) for a in _ancestors(d)
                      if a in self.files or a in self.repos)
            self._chains[d] = c
        return c

    def check(self, rel: str, is_dir: bool, under: Optional[str] = None) -> Optional[dict]:
        """The deciding rule for `rel` itself (ancestors not considered) -> None or
        {"ignored": bool, "kind", "source", "line", "pattern"}. `under`: only ignore files in that folder or below."""
        rel = rel.strip("/")
        if not rel:
            return None
        chain = self._chain(_parent(rel))
        if not chain:
            return None
        any_git = self.root_in_repo or any(r for _, _, r in chain)
        found: dict[str, tuple] = {}
        saw_git = False
        for _d, fs, is_repo in chain:
            if fs and (under is None or _d == under or _d.startswith(under + "/")):
                for kind, f in fs.items():
                    if kind in found or (kind in GIT_KINDS and (not any_git or saw_git)):
                        continue
                    r = f.match(rel, is_dir)
                    if r is not None:
                        found[kind] = (f, r)
            saw_git = saw_git or is_repo
        for kind in PRIORITY:
            if kind in found:
                f, r = found[kind]
                return {"ignored": not r["negated"], "kind": kind, "source": f.source, "line": r["line"],
                        "pattern": r["pattern"]}
        return None

    def ignored(self, rel: str, is_dir: bool) -> Optional[dict]:
        """Like check(), but a path inside an ignored folder is ignored by that folder's rule."""
        rel = rel.strip("/")
        if not rel:
            return None
        parts = rel.split("/")
        for k in range(1, len(parts)):
            d = "/".join(parts[:k])
            if d not in self._dirs:
                self._dirs[d] = self.check(d, True)
            v = self._dirs[d]
            if v is not None and v["ignored"]:
                return v
        return self.check(rel, is_dir)
