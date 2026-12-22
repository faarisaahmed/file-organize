"""What the scan skips, reads names-only, or indexes (docs/SPEC.md §7.7). Twin: engine/core/exclusions.js
(vectors: exclusions.json).

classify(rel_path, is_dir, root_settings, sensitive_defaults) -> 'skip' | 'names_only' | 'index'
  rel_path: NFC, '/'-separated, relative to the root ('' = the root itself).
  root_settings: {"exclude": [glob], "namesOnly": [glob], "atHome": bool?, "windows": bool?}
  (`windows`: the engine says that the folder is on a Windows computer; its own files and folders are skipped too)
Globs: '*' within one component, '**' across components, '?' one char, matched case-insensitively against the
whole relative path; a glob without '/' also matches any single component (and so everything below it).
SPEC-GAP: 'Library/' is skipped only "inside home"; the root setting `atHome` (true when the root IS the user's
home folder; filled by the scanner) decides whether a top-level 'Library' folder is skipped.
A bundle directory (`.app`, `.photoslibrary` …) classifies as 'index' (one row); the scanner must not walk into
it: `is_bundle(name)` tells it.
"""
from __future__ import annotations

import re
import unicodedata
from functools import lru_cache
from typing import Optional

SKIP_DIRS = frozenset(x.casefold() for x in (
    ".git", ".hg", ".svn", "node_modules", "__pycache__", ".venv", "venv", ".tox", ".cache", "Caches",
    "DerivedData", ".Trash", ".Trashes", ".Spotlight-V100", ".fseventsd", ".DocumentRevisions-V100",
    "_Sift Trash"))
WIN_SKIP_DIRS = frozenset(("$recycle.bin", "system volume information", "appdata", "$windows.~bt", "$windows.~ws",
                           "$winreagent", "msocache", "found.000"))
WIN_SKIP_FILE_GLOBS = ("desktop.ini", "thumbs.db", "ehthumbs*.db", "ntuser.*", "pagefile.sys", "swapfile.sys",
                       "hiberfil.sys", "*.lnk")
BUNDLE_EXTS = frozenset(("app", "photoslibrary", "musiclibrary", "tvlibrary", "imovielibrary", "fcpbundle",
                         "logicx", "bundle", "framework", "xcodeproj", "xcworkspace"))
SKIP_FILE_NAMES = frozenset((".ds_store", "icon\r"))
SKIP_FILE_GLOBS = ("._*", "*.tmp", "*.part", "*.partial", "*.crdownload", "~$*", ".~lock.*")
SENSITIVE_FILE_GLOBS = (".env*", "*.pem", "*.key", "*.p12", "*.pfx", "*.keychain*", "*.kdbx", "*.1pif",
                        "*.agilekeychain", "*.opvault", "id_rsa*", "id_ed25519*", "id_ecdsa*", "*.ovpn",
                        "wallet.dat")
SENSITIVE_DIRS = frozenset((".ssh", ".gnupg", ".aws", ".kube", ".docker", ".password-store"))


def _ext(name: str) -> str:
    i = name.rfind(".")
    return name[i + 1:].casefold() if i > 0 else ""


def is_bundle(name: str) -> bool:
    return _ext(name) in BUNDLE_EXTS


@lru_cache(maxsize=1024)
def _glob_rx(glob: str) -> re.Pattern:
    g = unicodedata.normalize("NFC", glob.strip()).strip("/")
    out = []
    i = 0
    while i < len(g):
        c = g[i]
        if c == "*":
            if g.startswith("**", i):
                i += 2
                if i < len(g) and g[i] == "/":
                    i += 1
                    out.append("(?:.*/)?")
                else:
                    out.append(".*")
                continue
            out.append("[^/]*")
        elif c == "?":
            out.append("[^/]")
        else:
            out.append(re.escape(c))
        i += 1
    return re.compile("".join(out), re.I | re.S)


def glob_match(glob: str, rel_path: str) -> bool:
    """True if `glob` matches rel_path, or (glob without '/') any component, or any ancestor directory."""
    if not glob or not glob.strip().strip("/"):
        return False
    rx = _glob_rx(glob)
    p = unicodedata.normalize("NFC", rel_path).strip("/")
    if rx.fullmatch(p):
        return True
    parts = p.split("/")
    if "/" not in glob.strip().strip("/"):
        return any(rx.fullmatch(c) for c in parts)
    for k in range(1, len(parts)):
        if rx.fullmatch("/".join(parts[:k])):
            return True
    return False


def _fnmatch_ci(glob: str, name: str) -> bool:
    return _glob_rx(glob).fullmatch(name) is not None


def classify(rel_path: str, is_dir: bool, root_settings: Optional[dict] = None,
             sensitive_defaults: bool = True) -> str:
    rs = root_settings or {}
    p = unicodedata.normalize("NFC", rel_path or "").strip("/")
    if not p:
        return "index"
    parts = p.split("/")
    name = parts[-1]
    dirs = parts[:-1] if not is_dir else parts
    # always skipped directories (anywhere on the path)
    for i, comp in enumerate(dirs):
        cf = comp.casefold()
        if cf in SKIP_DIRS or (rs.get("windows") and cf in WIN_SKIP_DIRS):
            return "skip"
        if i == 0 and cf == "library" and rs.get("atHome"):
            return "skip"
        if _ext(comp) == "download":
            return "skip"
        if is_bundle(comp) and (i < len(dirs) - 1 or not is_dir):
            return "skip"                       # inside a bundle: never walked
    if not is_dir:
        if name.casefold() in SKIP_FILE_NAMES:
            return "skip"
        if any(_fnmatch_ci(g, name) for g in SKIP_FILE_GLOBS):
            return "skip"
        if rs.get("windows") and any(_fnmatch_ci(g, name) for g in WIN_SKIP_FILE_GLOBS):
            return "skip"
    for g in rs.get("exclude") or []:
        if glob_match(str(g), p):
            return "skip"
    if sensitive_defaults:
        if any(c.casefold() in SENSITIVE_DIRS for c in dirs):
            return "names_only"
        if not is_dir and any(_fnmatch_ci(g, name) for g in SENSITIVE_FILE_GLOBS):
            return "names_only"
    for g in rs.get("namesOnly") or []:
        if glob_match(str(g), p):
            return "names_only"
    return "index"
