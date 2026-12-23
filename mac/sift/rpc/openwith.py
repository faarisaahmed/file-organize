"""openWithApps, appIcons, openWith, openWithRules, forgetOpenWith (docs/SPEC.md §6.2, §9.7): open files in an app the user picks.

The page never names an app by its path. `openWithApps` makes the list for some file ids and gives each app a random id that is
good for those files and for a short time; `openWith` takes only such an id, or 'other' for the system's own dialog. The choice for
a type of file ("always") is Sift's alone: it is kept under an internal key of the settings table, which getSettings and
setSettings neither return nor accept, and the Mac's default apps stay as they are.

A file of a type that can run code is opened only after a system alert (the page cannot answer it) and never remembered. So are more
than ASK_FROM files at once. Without a window there is no alert, and such calls are refused.
"""
from __future__ import annotations

import json
import os
import re
import secrets
import stat
import threading
import time
import unicodedata
from typing import Any, Optional

from sift import fsutil, log
from sift.errors import E_BAD_REQUEST, E_DATALESS, E_NOT_FOUND, E_UNSUPPORTED, SiftError
from sift.rpc import files
from sift.search.service import check_id
from sift.words import say

_LOG = log.get("rpc.openwith")
KEY = "open.apps"                   # sift.settings.INTERNAL_KEYS: {ext: {bundle, path, name}}
OTHER = "other"
MAX_FILES = 100
ASK_FROM = 10
MAX_RULES = 500
MAX_LISTS = 32
LIST_SEC = 600.0                    # how long the ids of a list are good
APPS_SEC = 30.0                     # how long macOS' answer for one type is used again
EXT = re.compile(r"[^\s./\\\x00-\x1f]{1,32}")


def _shell() -> Any:
    from sift.shell import openwith
    return openwith


class Offers:
    """The lists Sift has made: app id -> (app, the files it was made for)."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._lists: list[tuple[float, frozenset, dict]] = []
        self._types: dict[tuple, tuple[float, list]] = {}
        self._icons: dict[str, Optional[str]] = {}

    def add(self, ids: list[int], apps: list[dict]) -> list[str]:
        made = {secrets.token_urlsafe(12): a for a in apps}
        with self._lock:
            now = time.monotonic()
            self._lists = [x for x in self._lists if x[0] > now][-(MAX_LISTS - 1):] + [(now + LIST_SEC, frozenset(ids), made)]
        return list(made)

    def get(self, app_id: Any, ids: Optional[list[int]] = None) -> Optional[dict]:
        if not isinstance(app_id, str):
            return None
        with self._lock:
            for until, of, made in self._lists:
                if app_id in made and until > time.monotonic() and (ids is None or of.issuperset(ids)):
                    return made[app_id]
        return None

    def apps_for(self, key: tuple, path: str) -> list[dict]:
        with self._lock:
            hit = self._types.get(key)
        if hit and hit[0] > time.monotonic():
            return hit[1]
        apps = _shell().apps_for(path)
        with self._lock:
            if len(self._types) > 200:
                self._types.clear()
            self._types[key] = (time.monotonic() + APPS_SEC, apps)
        return apps

    def icon(self, app: str) -> Optional[str]:
        if app not in self._icons:
            try:
                self._icons[app] = _shell().icon(app)
            except Exception as e:  # noqa: BLE001 - an app without a picture is still an app
                _LOG.info("app icon: %s", log.exc_summary(e))
                self._icons[app] = None
        return self._icons[app]


OFFERS = Offers()


# ------------------------------------------------------------------------------------------------ files
def _ids(ids: Any) -> list[int]:
    if not isinstance(ids, list) or not ids:
        raise SiftError(E_BAD_REQUEST, "ids must be a list of files")
    out = list(dict.fromkeys(check_id(i) for i in ids))
    if len(out) > MAX_FILES:
        raise SiftError(E_BAD_REQUEST, f"Choose at most {MAX_FILES} files.", {"max": MAX_FILES})
    return out


def _file(ctx: Any, fid: int) -> dict:
    """{path, ext, kind, risky} of a file Sift may hand to an app: there, no link on the way to it, in an added folder, on this disk."""
    path, row = files._local_path(ctx, fid)
    with ctx.read() as c:
        r = c.execute("SELECT f.ext, f.rel_path, r.path AS root FROM files f JOIN roots r ON r.id = f.root_id WHERE f.id = ?", (fid,)).fetchone()
    if r is None or not r["root"]:
        raise SiftError(E_NOT_FOUND, "no such file", {"id": fid})
    nfc = lambda s: unicodedata.normalize("NFC", s)   # noqa: E731
    root, real = os.path.realpath(r["root"]), os.path.realpath(path)
    if nfc(real) != nfc(os.path.join(root, r["rel_path"])) or not nfc(real).startswith(nfc(root).rstrip("/") + "/"):
        raise SiftError(E_NOT_FOUND, "This file was replaced by a link.", {"id": fid})
    st = os.lstat(path)
    if stat.S_ISREG(st.st_mode) and fsutil.is_dataless(st):
        raise SiftError(E_DATALESS, say("This file is in iCloud and not downloaded. Download it first."), {"id": fid})
    return {"id": fid, "path": path, "ext": (r["ext"] or "").lower(), "kind": row.get("kind"),
            "risky": files._native().is_launch_risky(path, row.get("kind"))}


def _files(ctx: Any, ids: list[int]) -> list[dict]:
    """The files that can be opened now; the reason of the first one when there are none."""
    out, first = [], None
    for i in ids:
        try:
            out.append(_file(ctx, i))
        except SiftError as e:
            first = first or e
    if not out:
        raise first or SiftError(E_NOT_FOUND, "no such file")
    return out


def _one_type(fs: list[dict]) -> Optional[str]:
    """The extension a choice can be kept for: all files have it and none can run code."""
    exts = {f["ext"] for f in fs}
    ext = next(iter(exts))
    return ext if len(exts) == 1 and EXT.fullmatch(ext) and not any(f["risky"] for f in fs) else None


# ------------------------------------------------------------------------------------------------ the choice for a type
def _rules(ctx: Any) -> dict[str, dict]:
    with ctx.read() as c:
        return _read_rules(c)


def _read_rules(c: Any) -> dict[str, dict]:
    r = c.execute("SELECT value FROM settings WHERE key = ?", (KEY,)).fetchone()
    try:
        d = json.loads(r["value"]) if r else {}
    except ValueError:
        d = {}
    if not isinstance(d, dict):
        return {}
    return {k: v for k, v in d.items() if isinstance(v, dict) and all(isinstance(v.get(x), str) for x in ("bundle", "path", "name"))}


def _keep(ctx: Any, ext: str, app: Optional[dict]) -> None:
    from sift.db import repo

    def job(c: Any) -> None:
        rules = _read_rules(c)
        rules.pop(ext, None)
        if app is not None and len(rules) < MAX_RULES:
            rules[ext] = {k: app[k] for k in ("bundle", "path", "name")}
        repo.set_setting(c, KEY, rules)
    ctx.write(job)


def rule_for(ctx: Any, ext: str) -> Optional[dict]:
    """{name, path} for a plain Open of this type; path None when the app is gone; None without a choice."""
    if not _shell().LIST or not ext:
        return None
    r = _rules(ctx).get(ext.lower())
    return {"name": r["name"], "path": _shell().find(r["bundle"], r["path"])} if r else None


# ------------------------------------------------------------------------------------------------ methods
def open_with_apps(ctx: Any, ids: list) -> dict:
    """The apps that open all of these files, the one a plain Open uses first."""
    if not _shell().LIST:
        raise SiftError(E_UNSUPPORTED, "Windows shows its own list of apps.")
    ids = _ids(ids)
    fs = _files(ctx, ids)
    rules = _rules(ctx)
    reps: dict[tuple, dict] = {}
    for f in fs:
        reps.setdefault((f["ext"], f["kind"], f["risky"]), f)
    common: Optional[dict[str, dict]] = None
    usual: set = set()
    for key, f in reps.items():
        apps = {a["bundle"] or a["path"]: a for a in OFFERS.apps_for(key, f["path"])}
        rule = rules.get(f["ext"]) if not f["risky"] else None
        mine = _shell().find(rule["bundle"], rule["path"]) if rule else None
        app = _shell().describe(mine) if mine else None
        if app is None:
            d = _shell().default_app(f["path"])
            app = _shell().describe(d) if d else None
        k = app and (app["bundle"] or app["path"])
        if app is not None:
            apps.setdefault(k, app)
        usual.add(k)
        common = apps if common is None else {x: a for x, a in common.items() if x in apps}
    first = next(iter(usual)) if len(usual) == 1 else None
    apps = sorted((common or {}).items(), key=lambda x: (x[0] != first, x[1]["name"].casefold(), x[1]["version"]))
    names = [a["name"] for _, a in apps]
    ext = _one_type(fs)
    return {"apps": [{"id": i, "name": f"{a['name']} ({a['version']})" if names.count(a["name"]) > 1 and a["version"] else a["name"],
                      "default": k == first} for i, (k, a) in zip(OFFERS.add(ids, [a for _, a in apps]), apps)],
            "other": _shell().has_dialogs(), "ext": ext, "always": rules[ext]["name"] if ext in rules else None}


def app_icons(ctx: Any, app_ids: list) -> dict:
    """{app id: data: address or None}; apart from the list because the first icon of an app is slow to get."""
    if not isinstance(app_ids, list) or len(app_ids) > 200:
        raise SiftError(E_BAD_REQUEST, "app ids must be a list")
    out = {}
    for i in app_ids:
        app = OFFERS.get(i)
        if app is not None:
            out[i] = OFFERS.icon(app["path"])
    return out


def _ask(fs: list[dict], app: str) -> bool:
    """The system alert for files that can run code, and for many at once. True: go on."""
    risky = [f for f in fs if f["risky"]]
    if not risky and len(fs) <= ASK_FROM:
        return True
    if not _shell().has_dialogs():
        raise SiftError(E_UNSUPPORTED, "Sift asks before it opens this, and it can only ask in its own window.")
    what = f"“{os.path.basename(fs[0]['path'])}”" if len(fs) == 1 else f"{len(fs)} files"
    text = "It can contain code that runs when it is opened. Open it only if you know where it comes from." if risky and len(fs) == 1 \
        else f"{len(risky)} of them can contain code that runs when it is opened." if risky else f"{app} gets all of them at once."
    return _shell().confirm(f"Open {what} with {app}?", text)


def open_with(ctx: Any, ids: list, app_id: str, opts: dict | None = None) -> dict:
    """{opened, skipped, cancelled, app, remembered}. `app_id`: from openWithApps for these files, or 'other'."""
    opts = opts or {}
    if not isinstance(opts, dict) or not isinstance(opts.get("always", False), bool):
        raise SiftError(E_BAD_REQUEST, "bad options")
    ids = _ids(ids)
    shell = _shell()
    no = {"opened": 0, "skipped": 0, "cancelled": True, "app": None, "remembered": False}
    if not shell.LIST:
        if app_id != OTHER or len(ids) > 1:
            raise SiftError(E_UNSUPPORTED, "Windows opens one file at a time this way.")
        f = _files(ctx, ids)[0]
        if not shell.dialog(f["path"]):
            return no
        _opened(ctx, [f])
        return {**no, "opened": 1, "cancelled": False}
    app = OFFERS.get(app_id, ids) if app_id != OTHER else None
    if app is None and app_id != OTHER:
        raise SiftError(E_NOT_FOUND, "This list of apps is out of date. Open the menu again.")
    fs = _files(ctx, ids)
    if app_id == OTHER:
        if not shell.has_dialogs():
            raise SiftError(E_UNSUPPORTED, "Sift can only ask for an app in its own window.")
        what = f"“{os.path.basename(fs[0]['path'])}”" if len(fs) == 1 else f"{len(fs)} files"
        picked = shell.pick_app(f"Choose an app to open {what}.")
        if picked is None:
            return no
        app = shell.describe(picked)
        if app is None:
            raise SiftError(E_BAD_REQUEST, "This is not an app Sift can open files with.")
    elif shell.describe(app["path"]) is None:
        raise SiftError(E_NOT_FOUND, f"{app['name']} is no longer on this Mac.")
    if not _ask(fs, app["name"]):
        return no
    fs = _files(ctx, [f["id"] for f in fs])                       # a dialog can stay open for minutes
    try:
        shell.open_files([f["path"] for f in fs], app["path"])
    except SiftError as e:
        raise SiftError(e.code, f"{app['name']} could not open {'this file' if len(fs) == 1 else 'these files'}.") from None
    _opened(ctx, fs)
    ext = _one_type(fs) if opts.get("always") else None
    if ext:
        _keep(ctx, ext, app)
    return {"opened": len(fs), "skipped": len(ids) - len(fs), "cancelled": False, "app": app["name"], "remembered": bool(ext)}


def _opened(ctx: Any, fs: list[dict]) -> None:
    now = time.time()
    try:
        ctx.write(lambda c: [c.execute("UPDATE files SET last_opened = ? WHERE id = ?", (now, f["id"])).rowcount for f in fs])
    except SiftError:
        pass                                                      # a read-only index: the files are open all the same


def open_with_rules(ctx: Any) -> list[dict]:
    """The choices for a type, for Settings: [{ext, app, missing, icon}]."""
    if not _shell().LIST:
        return []
    out = []
    for ext, r in sorted(_rules(ctx).items()):
        path = _shell().find(r["bundle"], r["path"])
        out.append({"ext": ext, "app": r["name"], "missing": path is None, "icon": OFFERS.icon(path) if path else None})
    return out


def forget_open_with(ctx: Any, ext: str) -> None:
    if not isinstance(ext, str):
        raise SiftError(E_BAD_REQUEST, "ext must be text")
    _keep(ctx, ext.lower(), None)
    return None


METHODS = {"openWithApps": open_with_apps, "appIcons": app_icons, "openWith": open_with, "openWithRules": open_with_rules,
           "forgetOpenWith": forget_open_with}
