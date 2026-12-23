"""What a scan skipped and what it kept, per root: the data of the review sheet and of the large-folder confirmation
(docs/progress/CODEFOLDERS-MAC.md has the shapes; `rootSkipSummary`, `scanPreview`).

A full walk knows every skipped FOLDER and why, but not how many files are in it (skipped folders are never listed).
`count_files()` counts those afterwards, off the scan thread, once per folder: the counts are kept with the report and
only new folders are counted again (all of them after RECOUNT_S).
The report is one JSON value in the index `settings` table (`scan.report.<rootId>`; the counts in `scan.counts.<rootId>`),
so no schema change is needed.
"""
from __future__ import annotations

import heapq
import os
import threading
import time
from collections import Counter
from typing import Any, Callable, Optional

from sift.core import exclusions, filetypes, projects
from sift.db import repo
from sift.pipeline.scan import WalkResult

TOP = 100                            # rows of the review lists
TOP_DOUBT = 50                       # of them kept for folders skipped by an ambiguous name (build-ambiguous)
TOP_OWN = 20                         # ... and for folders the user excluded (never counted, so never "big")
MAX_COUNTS = 20000
RECOUNT_S = 7 * 86400.0
COUNT_BUDGET_S = 180.0
# reasons in the order their folders are counted (and listed before they are): usually the biggest first
COUNT_ORDER = ("deps", "build-ambiguous", "gitignore", "venv", "build", "ignorefile", "siftignore", "git-exclude",
               "excluded", "cache", "vcs", "system")
# never opened, not even to count: system folders (~/Library, .Trash) and what the user told Sift to leave alone
NEVER_COUNTED = frozenset(("system", "excluded"))
# macOS asks before an app opens these in the home folder: not worth a question for a number (a home folder that is a git
# repository of dotfiles ignores them all)
HOME_ASKS = frozenset(("desktop", "documents", "downloads", "movies", "music", "pictures"))
IGNORE_REASONS = ("gitignore", "git-exclude", "ignorefile", "siftignore")


def _parent(rel: str) -> str:
    return rel.rsplit("/", 1)[0] if "/" in rel else ""


def _rank(reason: str) -> int:
    return COUNT_ORDER.index(reason) if reason in COUNT_ORDER else len(COUNT_ORDER)


def countable(rel: str, reason: str, at_home: bool = False) -> bool:
    """May the counter open this skipped folder? If not, it is not 'uncounted' either: the page would wait for ever."""
    return reason not in NEVER_COUNTED and not (at_home and rel.casefold() in HOME_ASKS)


def exclude_glob(rel: str) -> str:
    """The `exclude` glob for exactly this folder (a glob without '/' names every folder of that name)."""
    return rel if "/" in rel else f"{rel}/**"


def include_glob(rel: str) -> str:
    """The `include` glob for exactly this path (without a slash it would name everything of that name)."""
    return rel if "/" in rel else f"/{rel}"


class _Langs:
    """The language of an extension (or of a name without one), asked once for each. A name with rules of its own
    (requirements.txt, CMakeLists.txt) counts as its extension, as in the browser (fs.js langOf): it must not decide
    for the files that share the extension."""

    def __init__(self) -> None:
        self._c: dict[str, Optional[str]] = {}

    def __call__(self, name: str) -> Optional[str]:
        ext = filetypes.split_ext(name)
        k = f"x.{ext}" if ext else name
        if k not in self._c:
            self._c[k] = filetypes.classify(k)["lang"]
        return self._c[k]


class Tally:
    """What one full walk kept and skipped, by folder, reason and project. `counts` ({skipped folder: files in it}) come
    later. The shapes are the browser engine's (site/app/engine/web/scan.js ScanTally)."""

    def __init__(self, wr: WalkResult) -> None:
        self.rules = wr.rules
        self.skip_dirs = wr.skip_dirs                       # not `wr` itself: a Tally outlives it (the counter thread)
        self.at_home = bool(wr.rules.settings.get("atHome"))
        self.loose = wr.skip_loose
        self.files = len(wr.entries)
        self.names_only = sum(1 for e in wr.entries if e.names_only)
        f = wr.rules.filter
        own: dict[str, list] = {}                           # folder -> [files, its project's Counter of languages]
        per: dict[str, list] = {}                           # project root -> [files, Counter]
        lang_of = _Langs()
        plist = f.projects()
        for e in wr.entries:
            d = _parent(e.rel)
            c = own.get(d)
            if c is None:
                pr = f.project_of(d + "/x" if d else "x") if plist else None
                c = own[d] = [0, None if pr is None else per.setdefault(pr["root"], [0, Counter()])]
            c[0] += 1
            if c[1] is not None:
                c[1][0] += 1
                c[1][1][lang_of(e.name)] += 1
        self.at_root = own.get("", [0])[0]
        self.sum: dict[str, int] = {}                       # folder -> kept files in it and below
        for d, (n, _) in own.items():
            while d:
                self.sum[d] = self.sum.get(d, 0) + n
                d = _parent(d)
        self.projects = [{
            "root": p["root"], "name": p["name"], "kind": p["kind"], "kinds": p["kinds"],
            "branch": p["branch"] or p["detached"] or None, "parent": p["parent"],
            "files": per[p["root"]][0] if p["root"] in per else 0,
            "langs": projects.language_mix(per[p["root"]][1]) if p["root"] in per else []} for p in plist]

    def by_reason(self, counts: dict[str, int]) -> list[dict]:
        by: dict[str, dict] = {}

        def row(why: str) -> dict:
            return by.setdefault(why, {"reason": why, "files": 0, "folders": 0, "uncounted": 0})
        for rel, why in self.skip_dirs:
            r = row(why)
            r["folders"] += 1
            if not countable(rel, why, self.at_home):
                continue
            if rel in counts:
                r["files"] += counts[rel]
            else:
                r["uncounted"] += 1
        for (_, why), n in self.loose.items():
            row(why)["files"] += n
        return sorted(by.values(), key=lambda r: (-r["files"], -r["folders"], r["reason"]))

    def top_included(self) -> list[dict]:
        """Biggest kept folders; one whose files nearly all sit in one sub-folder gives way to that sub-folder."""
        most: dict[str, int] = {}
        for d, n in self.sum.items():
            p = _parent(d)
            if p and n > most.get(p, 0):
                most[p] = n
        big = heapq.nsmallest(TOP, ((-n, d) for d, n in self.sum.items() if most.get(d, 0) < 0.8 * n))
        return [{"rel": d, "files": -n, "exclude": exclude_glob(d)} for n, d in big]

    def top_skipped(self, counts: dict[str, int]) -> list[dict]:
        """The biggest skipped folders. Some rows are kept for those skipped by an ambiguous name in a project: a
        committed vendor/ or target/ is the one thing the rules can get wrong. Some more for what the user excluded:
        those are not counted (files None)."""
        def key(x: tuple) -> tuple:
            return (-(x[2] if x[2] is not None else -1), _rank(x[1]), x[0], x[3])
        rows = [(rel, why, counts.get(rel) if countable(rel, why, self.at_home) else None, False)
                for rel, why in self.skip_dirs]
        rows += [(d, why, n, True) for (d, why), n in self.loose.items() if why not in ("junk", "vcs")]
        doubt = heapq.nsmallest(TOP_DOUBT, (x for x in rows if x[1] == "build-ambiguous"), key=key)
        doubt += heapq.nsmallest(TOP_OWN, (x for x in rows if x[1] == "excluded" and not x[3]), key=key)
        seen = {x[0] for x in doubt}
        rest = heapq.nsmallest(TOP - len(doubt), (x for x in rows if x[3] or x[0] not in seen), key=key)
        out = []
        f = self.rules.filter
        with self.rules.lock:
            for rel, why, n, direct in sorted(doubt + rest, key=key):
                # loose files: 'rel/*' lifts ignore rules only, and at the top it would name files everywhere
                no = why in exclusions.HARD_REASONS or (direct and (not rel or why not in IGNORE_REASONS))
                r = {"rel": rel, "reason": why, "files": n, "direct": direct, "project": None,
                     "include": None if no else f"{rel}/*" if direct else include_glob(rel)}
                if direct:
                    pr = f.project_of(f"{rel}/x" if rel else "x")
                    r["project"] = pr["root"] if pr else None
                else:
                    ex = f.explain(rel, True)
                    r["project"] = ex["project"]
                    r.update({k: ex[k] for k in ("source", "line", "pattern") if ex.get(k) is not None})
                out.append(r)
        return out

    def summary(self, counts: dict[str, int]) -> dict:
        reasons = self.by_reason(counts)
        return {"included": {"files": self.files, "namesOnly": self.names_only},
                "skipped": {k: sum(r[k] for r in reasons) for k in ("files", "folders", "uncounted")},
                "byReason": reasons, "topSkipped": self.top_skipped(counts), "topIncluded": self.top_included(),
                "projects": self.projects}

    def folders(self) -> list[dict]:
        """The top-level folders, for the confirmation of a large folder."""
        skipped = Counter(rel.split("/", 1)[0] for rel, _ in self.skip_dirs if "/" in rel)
        pr = {p["root"]: p for p in self.projects}
        return [{"rel": d, "name": d, "files": n, "skippedFolders": skipped[d], "exclude": exclude_glob(d),
                 "project": pr[d]["name"] if d in pr else None, "kind": pr[d]["kind"] if d in pr else None}
                for d, n in sorted(self.sum.items(), key=lambda kv: (-kv[1], kv[0])) if "/" not in d]


NO_SKIPS = {"files": 0, "folders": 0, "uncounted": 0}
NO_SUMMARY = {"included": {"files": 0, "namesOnly": 0}, "skipped": NO_SKIPS, "byReason": [], "topSkipped": [],
              "topIncluded": [], "projects": []}


def make_report(tally: Tally, counts: dict[str, int], at: float, large: bool) -> dict:
    """What is kept per root: `large` = the folder waits for the user's OK."""
    return {"scannedAt": at, "large": bool(large), "summary": tally.summary(counts),
            "preview": {"files": tally.files, "looseFiles": tally.at_root, "folders": tally.folders()}}


def count_files(path: str, stop: Callable[[], bool], limit: Optional[float] = None) -> Optional[int]:
    """Files below `path` (symlinks count as one and are never followed); None when stopped or past `limit`
    (time.monotonic()). OSError when nothing of it can be read; of a partly readable folder, what was seen counts."""
    n = 0
    failed: Optional[OSError] = None
    stack = [path]
    k = 0
    while stack:
        k += 1
        if k % 32 == 0:
            if stop() or (limit is not None and time.monotonic() > limit):
                return None
            time.sleep(0.0005)                      # the UI and the lanes come first
        try:
            with os.scandir(stack.pop()) as it:
                for e in it:
                    if e.is_dir(follow_symlinks=False):
                        stack.append(e.path)
                    else:
                        n += 1
        except OSError as e:
            if k == 1 or not readable(path):
                raise                               # gone, not readable, or its disk was unplugged
            if not isinstance(e, (FileNotFoundError, NotADirectoryError)):
                failed = failed or e
    if failed is not None and not n:
        raise failed
    return n


def readable(path: str) -> bool:
    try:
        with os.scandir(path) as it:
            next(it, None)
        return True
    except OSError:
        return False


# ------------------------------------------------------------------------------------------------ storage
def _keys(root_id: int) -> tuple[str, str]:
    return f"scan.report.{int(root_id)}", f"scan.counts.{int(root_id)}"


def load(conn: Any, root_id: int) -> tuple[Optional[dict], dict]:
    """-> (report, {"at": when counted, "n": {folder: files}})."""
    r, c = (repo.get_setting(conn, k) for k in _keys(root_id))
    if not isinstance(r, dict) or "summary" not in r or "preview" not in r:
        r = None
    if not isinstance(c, dict) or not isinstance(c.get("n"), dict):
        c = {"at": 0.0, "n": {}}
    return r, c


def save(conn: Any, root_id: int, report: Optional[dict], counts: Optional[dict]) -> None:
    if conn.execute("SELECT 1 FROM roots WHERE id = ?", (int(root_id),)).fetchone() is None:
        return                                      # removed meanwhile
    kr, kc = _keys(root_id)
    if report is not None:
        repo.set_setting(conn, kr, report)
    if counts is not None:
        n = counts["n"]
        if len(n) > MAX_COUNTS:
            n = dict(heapq.nlargest(MAX_COUNTS, n.items(), key=lambda kv: kv[1]))
        repo.set_setting(conn, kc, {"at": counts["at"], "n": n})


def forget(conn: Any, root_id: int) -> None:
    conn.execute("DELETE FROM settings WHERE key IN (?, ?, ?, ?)",
                 (*_keys(root_id), sniffed_key(root_id), settled_key(root_id)))


def sniffed_key(root_id: int) -> str:
    """Set once the text indexed before generated files were names-only has been looked at."""
    return f"scan.sniffed.{int(root_id)}"


def settled_key(root_id: int) -> str:
    """Set once a full pass has applied the ignore files to what was indexed: before that, the first pass that would take
    a large part of the index out asks (Root.attention 'many_ignored')."""
    return f"scan.settled.{int(root_id)}"


class SkipCounter:
    """Counts the files in skipped folders on its own thread, one root at a time; a newer walk of the same root
    replaces the pending one. `update(root_id, tally, counts, done)` stores and publishes each step."""

    def __init__(self, update: Callable[[int, Tally, dict, bool], None], clock: Callable[[], float] = time.time) -> None:
        self._update = update
        self._clock = clock
        self._todo: dict[int, tuple[str, Tally, dict]] = {}
        self._cv = threading.Condition()
        self._stop = threading.Event()
        self._thread: Optional[threading.Thread] = None
        self._current: Optional[int] = None
        self._drop = False
        self._stuck: set[int] = set()       # what is left of these roots cannot be read now (until the next walk)

    def submit(self, root_id: int, root_path: str, tally: Tally, counts: dict) -> None:
        with self._cv:
            self._stuck.discard(root_id)
            self._todo[root_id] = (root_path, tally, counts)
            if self._current == root_id:
                self._drop = True
            self._cv.notify_all()

    def cancel(self, root_id: int) -> None:
        with self._cv:
            self._todo.pop(root_id, None)
            self._stuck.discard(root_id)
            if self._current == root_id:
                self._drop = True

    def stuck(self, root_id: int) -> bool:
        with self._cv:
            return root_id in self._stuck

    def busy(self, root_id: int) -> bool:
        with self._cv:
            return self._current == root_id or root_id in self._todo

    def run_pending(self) -> int:
        n = 0
        while not self._stop.is_set():
            with self._cv:
                if not self._todo:
                    return n
                rid = next(iter(self._todo))
                path, tally, counts = self._todo.pop(rid)
                self._current, self._drop = rid, False
            try:
                self._count(rid, path, tally, counts)
            finally:
                with self._cv:
                    self._current = None
            n += 1
        return n

    def _count(self, rid: int, path: str, tally: Tally, counts: dict) -> None:
        end = time.monotonic() + COUNT_BUDGET_S
        halted = lambda: self._stop.is_set() or self._drop                      # noqa: E731
        wanted = [rel for rel, why in sorted(tally.skip_dirs, key=lambda x: _rank(x[1]))
                  if countable(rel, why, tally.at_home)]
        old = counts["n"]
        fresh = self._clock() - float(counts.get("at") or 0) < RECOUNT_S
        n = {rel: old[rel] for rel in wanted if rel in old} if fresh else {}
        at = float(counts["at"]) if fresh and old else self._clock()
        said = time.monotonic()
        stuck = False
        for rel in wanted:
            if rel in n:
                continue
            try:
                c = count_files(f"{path.rstrip('/')}/{rel}", halted, end)
            except OSError as e:
                if not readable(path):
                    stuck = True                    # the disk was unplugged, or access is gone
                    break
                if not isinstance(e, (FileNotFoundError, NotADirectoryError)):
                    stuck = True                    # not readable: it stays uncounted, not "0 files"
                    continue
                c = 0                               # deleted since the walk
            if halted():
                return
            if c is None:
                stuck = False
                break                               # out of time: the report says it is not exact
            n[rel] = c
            if time.monotonic() - said > 2.0:
                said = time.monotonic()
                self._update(rid, tally, {"at": at, "n": dict(n)}, False)
        self._update(rid, tally, {"at": at, "n": n}, True)
        with self._cv:
            if stuck and not self._drop:
                self._stuck.add(rid)

    def start(self) -> None:
        if self._thread is None:
            self._stop.clear()
            self._thread = threading.Thread(target=self._loop, name="sift-skip-count", daemon=True)
            self._thread.start()

    def _loop(self) -> None:
        while not self._stop.is_set():
            with self._cv:
                if not self._todo:
                    self._cv.wait(timeout=5.0)
            try:
                self.run_pending()
            except Exception as e:  # noqa: BLE001 - the next full pass submits it again
                from sift import log
                log.get("pipeline.skips").warning("counting skipped files failed: %s", log.exc_summary(e))

    def stop(self) -> None:
        self._stop.set()
        with self._cv:
            self._cv.notify_all()
        if self._thread is not None:
            self._thread.join(3)
            self._thread = None
