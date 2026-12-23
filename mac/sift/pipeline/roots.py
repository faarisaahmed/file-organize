"""The roots service `services['roots']` (docs/SPEC.md §6.2 roots methods, §6.6, §7.6, §7.8). Owner: P02.

Folders the user added, their state, scans and live watching:
- `add(src)`: '~' / '~/...' expanded to the current user's home (the Welcome sheet sends those), realpath + NFC, access probe (TCC denial -> saved as `needs_permission`, not thrown), overlap rules
  (inside an existing root -> E_CONFLICT inside_root; the same folder -> same_root; a parent of existing roots
  absorbs them: rows move to the new root with their ids kept), then a background scan and an FSEvents watch;
- one scan thread runs reconcile passes from a de-duplicating job queue: full passes (add, launch, every
  `mac.reconcileEveryMin`, rescan, settings change) and partial ones (FSEvents dirty directories);
- partial passes and the watcher share the ScanFilter of the last full walk (`_rules`); when an ignore file or a
  project marker changed, or a project came or went, a partial pass queues a full one;
- every full walk leaves a report of what it skipped and why (pipeline/skips.py: `skip_summary`, `preview`);
- a folder with more than `confirm_files()` new files after the skips waits in `needs_attention` (reason
  'large_folder', no new file indexed, the rows it had are kept up to date) until `acceptLarge` (setRootSettings or
  rescan), or until settings make it smaller. An absorbed folder's OK does not count for its parent. Files that arrive
  while the folder is watched count from the last full pass (`_base`), so a big copy seen in pieces asks too;
- the first pass whose ignore files would take a large part of the index out (an index from before they counted, an
  absorbed folder) keeps those rows and asks ('many_ignored'): `acceptMissing` takes them out, respectGitignore off keeps
  them;
- offline roots are polled every minute and rescanned when they come back;
- removing (or absorbing) a root while its pass runs stops that pass (its own stop event), and a pass that ends
  after its root is gone never re-watches the folder (`_root_lock` orders remove's unwatch against the watch).
"""
from __future__ import annotations

import json
import os
import threading
import time
import unicodedata
from collections import OrderedDict
from typing import Any, Callable, Optional

from sift import constants, log
from sift.db import repo
from sift.errors import E_BAD_REQUEST, E_CONFLICT, E_NOT_FOUND, SiftError
from sift.pipeline import apply as A
from sift.pipeline import identity, scan, skips
from sift.pipeline.reconcile import ASK_FULL, ReconcileEnv, Stats, reconcile_root, under

_LOG = log.get("pipeline.roots")
OFFLINE_POLL_S = 60.0
MAX_GLOBS = 500
MAX_EXCLUDES = 5000                  # the large-folder question lists every top-level folder: all may be unticked
MAX_GLOB_LEN = 4096                  # a whole relative path (the review lists hand them out)
COUNT_WAIT_MAX_S = 10.0
GLOB_KEYS = ("exclude", "namesOnly", "include")
ROOT_COLS = ("id, kind, path, name, volume_uuid, volume_name, removable, state, added_at, last_scan_at, snapshot_at, "
             "file_count, settings")


def _nfc(s: str) -> str:
    return unicodedata.normalize("NFC", s)


def _settings_of(row: dict) -> dict:
    try:
        s = json.loads(row.get("settings") or "{}")
    except ValueError:
        s = {}
    if not isinstance(s, dict):
        s = {}
    out: dict = {k: [str(x) for x in s.get(k) or []] for k in GLOB_KEYS}
    out["respectGitignore"] = s.get("respectGitignore", True) is not False
    # internal: absorbed folders that had "Respect .gitignore" off (scan.RootFilter); not part of the API's settings
    out["gitignoreOff"] = [str(x) for x in s.get("gitignoreOff") or []] if out["respectGitignore"] else []
    return out


def _public(s: dict) -> dict:
    return {k: v for k, v in s.items() if k != "gitignoreOff"}


def _accepted_large(row: dict) -> bool:
    """The user agreed to index this folder however large it is."""
    try:
        s = json.loads(row.get("settings") or "{}")
    except ValueError:
        return False
    return isinstance(s, dict) and s.get("acceptLarge") is True


def _dump_settings(s: dict, accepted: bool) -> str:
    s = s if s.get("gitignoreOff") else _public(s)
    return json.dumps({**s, "acceptLarge": True} if accepted else s)


def _below(pre: str, glob: str, key: str) -> str:
    """The glob of a folder that is now the sub-folder `pre` of another one. '/data' as an include is one path."""
    g = glob.strip("/")
    one = "/" in g or (key == "include" and glob.strip().startswith("/"))
    return f"{pre}/{g}" if one else f"{pre}/**/{g}"


def confirm_files() -> int:
    """More new files than this (after the skips): ask before indexing them."""
    return int(constants.get("scan.confirmFiles", 50000) or 50000)


class _Job:
    __slots__ = ("root_id", "full", "dirs", "accept_missing", "accept_ignored")

    def __init__(self, root_id: int, full: bool, dirs: Optional[set[str]] = None, accept_missing: bool = False,
                 accept_ignored: bool = False):
        self.root_id = root_id
        self.full = full
        self.dirs = set(dirs or ())
        self.accept_missing = accept_missing
        self.accept_ignored = accept_ignored


class RootsService:
    def __init__(self, state: Any, scheduler: Any, *, native: Any = None, watcher: Any = None,
                 volume_info: Callable[[str], dict] = identity.volume_info,
                 clock: Callable[[], float] = time.time, watch: bool = True) -> None:
        self.state = state
        self.scheduler = scheduler
        self.clock = clock
        self._native = native
        self._volume_info = volume_info
        self._watch_enabled = watch
        self._watcher = watcher
        self._jobs: "OrderedDict[int, _Job]" = OrderedDict()
        self._cv = threading.Condition()
        self._stop = threading.Event()
        self._thread: Optional[threading.Thread] = None
        self._timer_thread: Optional[threading.Thread] = None
        self._attention: dict[int, dict] = {}
        self._job_stops: dict[int, threading.Event] = {}    # root id -> stop event of its running pass
        self._root_lock = threading.Lock()                  # remove/absorb vs. a finished pass re-watching
        self._gone: set[int] = set()                        # roots removed/absorbed (ids may be reused by add)
        self._scanning: dict[int, int] = {}
        self._scan_skips: dict[int, dict] = {}              # what the running full walk skipped so far
        self._rules: dict[int, scan.RootRules] = {}         # the filter of each root's last full walk
        self._reports: dict[int, tuple[Optional[dict], dict]] = {}      # root id -> (skip report, folder counts)
        self._tallies: dict[int, skips.Tally] = {}
        self._base: dict[int, int] = {}                     # files each root had after its last finished full pass
        self._report_lock = threading.Lock()
        self._counter = skips.SkipCounter(self._counted, clock)
        self._count_live = False                            # start(threads=True): count on its own thread
        self._running: Optional[int] = None
        self._last_full = 0.0
        self._last_offline_poll = 0.0
        self.passes = 0

    # ================================================================== plumbing
    def _read(self, fn: Callable[[Any], Any]) -> Any:
        with self.state.readers.read() as c:
            return fn(c)

    def _write(self, fn: Callable[[Any], Any], urgent: bool = False, timeout: float = 300.0) -> Any:
        return self.state.writer.run(fn, urgent=urgent, timeout=timeout)

    def native(self) -> Any:
        if self._native is None:
            from sift.shell import native
            self._native = native
        return self._native

    def _sensitive(self) -> bool:
        try:
            return bool(self.state.settings.get("privacy.sensitiveDefaults"))
        except Exception:  # noqa: BLE001
            return True

    def _rows(self) -> list[dict]:
        return self._read(lambda c: [dict(r) for r in c.execute(f"SELECT {ROOT_COLS} FROM roots ORDER BY id")])

    def _row(self, root_id: Any) -> dict:
        if not isinstance(root_id, int) or isinstance(root_id, bool):
            raise SiftError(E_BAD_REQUEST, "rootId must be an integer")
        r = self._read(lambda c: c.execute(f"SELECT {ROOT_COLS} FROM roots WHERE id = ?", (root_id,)).fetchone())
        if r is None:
            raise SiftError(E_NOT_FOUND, "no such folder", {"rootId": root_id})
        return dict(r)

    def to_json(self, row: dict) -> dict:
        rid = int(row["id"])
        st = row["state"]
        if rid in self._scanning:
            st = "scanning"
        rep = self._report(rid)[0]
        att = self._attention.get(rid) if row["state"] == "needs_attention" else None
        if att is None and row["state"] == "needs_attention":
            att = {"reason": "large_folder", "files": rep["preview"]["files"]} if rep and rep["large"] else \
                {"vanished": 0, "reason": "many_vanished"}
        if att is not None and att["reason"] == "large_folder" and _accepted_large(row):
            st = "scanning"                          # answered: the pass that adds the files is queued
        return {"id": rid, "kind": row["kind"], "name": row["name"], "path": row["path"], "state": st,
                "fileCount": int(row["file_count"] or 0), "lastScanAt": row["last_scan_at"],
                "snapshotAt": row["snapshot_at"], "removable": bool(row["removable"]),
                "volumeName": row["volume_name"], "attention": att if st != "scanning" else None,
                "settings": _public(_settings_of(row)), "skipped": rep["summary"]["skipped"] if rep else None}

    def _held(self, row: dict) -> bool:
        """A very large folder waits for the user's OK: its new files are not indexed before."""
        rep = self._report(int(row["id"]))[0]
        return row["state"] == "needs_attention" and bool(rep and rep["large"]) and not _accepted_large(row)

    # ================================================================== what the scan skipped
    def _report(self, rid: int) -> tuple[Optional[dict], dict]:
        got = self._reports.get(rid)
        if got is None:
            got = self._read(lambda c: skips.load(c, rid))
            with self._report_lock:
                got = self._reports.setdefault(rid, got)
        return got

    def _store_report(self, rid: int, report: dict, counts: Optional[dict]) -> None:
        """Keep and save the report; only written when it says something new (a pass runs every 15 minutes)."""
        old, old_counts = self._report(rid)
        with self._root_lock:
            if rid in self._gone:
                return
            with self._report_lock:
                self._reports[rid] = (report, counts if counts is not None else old_counts)
        same = old is not None and {**old, "scannedAt": 0} == {**report, "scannedAt": 0}
        new_counts = counts if counts is not None and counts != old_counts else None
        if not same or new_counts is not None:
            self._write(lambda c: skips.save(c, rid, None if same else report, new_counts))

    def _counted(self, rid: int, tally: skips.Tally, counts: dict, done: bool) -> None:
        old = self._report(rid)[0] or {"scannedAt": self.clock(), "large": False}
        self._store_report(rid, skips.make_report(tally, counts["n"], old["scannedAt"], old["large"]),
                           counts if done else None)
        self._publish_roots()

    def _walked(self, row: dict, wr: scan.WalkResult) -> Optional[dict]:
        """A full walk ended and nothing is written yet: report it, and hold a folder with very many new files."""
        rid = int(row["id"])
        tally = skips.Tally(wr)
        counts = self._report(rid)[1]
        large = False
        if not _accepted_large(row) and tally.files > confirm_files():
            # files the index does not have count (by path, or moved: by inode); its rows the rules skip now do not make
            # room for others. What came in pieces since the last finished pass is new too
            rows = self._read(lambda c: c.execute("SELECT rel_path, inode FROM files WHERE root_id = ? AND status IN "
                                                  "('ok', 'offline')", (rid,)).fetchall())
            paths, inodes = {r["rel_path"] for r in rows}, {r["inode"] for r in rows} - {None}
            new = sum(1 for e in wr.entries if e.rel not in paths and e.inode not in inodes)
            large = new + max(0, len(rows) - self._base.get(rid, len(rows))) > confirm_files()
        self._store_report(rid, skips.make_report(tally, counts["n"], self.clock(), large), None)
        self._rules[rid] = wr.rules
        self._tallies[rid] = tally
        self._counter.submit(rid, row["path"], tally, counts)
        return {"reason": "large_folder", "files": tally.files} if large else None

    def _news(self, row: dict, n: int) -> Any:
        """A partial pass found n unknown paths: go on (None), leave them out (the root waits for the answer), or let a
        full pass ask first."""
        if _accepted_large(row):
            return None
        rid = int(row["id"])
        if self._held(row):
            rep = self._report(rid)[0] or {}
            return {"reason": "large_folder", "files": rep["preview"]["files"]}
        have = int(row["file_count"] or 0)
        return ASK_FULL if have + n > min(have, self._base.get(rid, have)) + confirm_files() else None

    def _projects_moved(self, rid: int, path: str, dirs: set[str]) -> bool:
        """After a partial pass: did a project come or go (a clone, a deleted repository)? Only a full pass can count and
        list those. A repository that was listed again may just have another branch now (.git/HEAD): that is noted here."""
        tally, rules = self._tallies.get(rid), self._rules.get(rid)
        if tally is None or rules is None:
            return False
        with rules.lock:
            now = {p["root"]: p["branch"] or p["detached"] or None for p in rules.filter.projects()}
        if set(now) != {p["root"] for p in tally.projects} or any(
                p["root"] and under(p["root"], dirs) and not os.path.isdir(os.path.join(path, p["root"]))
                for p in tally.projects):
            return True
        if any(now[p["root"]] != p["branch"] for p in tally.projects):
            tally.projects = [{**p, "branch": now[p["root"]]} for p in tally.projects]
            rep = self._report(rid)[0]
            if rep is not None:
                self._store_report(rid, {**rep, "summary": {**rep["summary"], "projects": tally.projects}}, None)
        return False

    def _held_rules_changed(self, row: dict, dirs: set[str]) -> bool:
        """Nothing of a folder that waits for the user's OK is indexed, but a new .gitignore or .siftignore in it may have
        made it small: list the changed folders again, only to see whether their rules are others now."""
        rules = self._rules.get(int(row["id"]))
        if rules is None:
            return False
        return scan.walk(row["path"], rules.settings, rules.sensitive, only_dirs=dirs, stop=self._stop,
                         rules=rules).rules_changed

    def _drop_generated(self, rid: int) -> None:
        """Generated files that have their text but should not: indexed by a version that did not know them, or named by an
        `include` that was taken back (set_settings asks for it). Once per folder, after a full pass; the text in the index
        is looked at, no file is read."""
        key = skips.sniffed_key(rid)
        if "text" not in self.scheduler.env.stages or self._read(lambda c: repo.get_setting(c, key)):
            return
        settings = _settings_of(self._row(rid))
        after, more = 0, True
        while more:
            if self._stop.is_set():
                return
            ids, after = self._read(lambda c, a=after: A.generated_with_text(c, rid, settings, a))
            if ids:
                self._write(lambda c, ids=ids: A.reread_text(c, ids, self.scheduler.env))
            more = after > 0

        def done(c: Any) -> None:
            r = c.execute("SELECT settings FROM roots WHERE id = ?", (rid,)).fetchone()
            if r is not None and _settings_of(dict(r)) == settings:         # else: changed meanwhile, look again
                repo.set_setting(c, key, True)
        self._write(done)

    def _can_count(self, row: dict) -> bool:
        """Can the files in skipped folders be counted now, or as soon as the queued pass has walked the root?"""
        rid = int(row["id"])
        with self._cv:
            if rid in self._jobs or rid in self._scanning or self._running == rid:
                return True
        return rid in self._tallies and not self._counter.stuck(rid)

    def count_skipped(self) -> int:
        """Count the files in skipped folders now (tests; start() does it on a thread)."""
        return self._counter.run_pending()

    def skip_summary(self, root_id: Any, opts: Any = None) -> dict:
        """rootSkipSummary: what the last scan skipped and why. {countMs}: wait that long for the counts of the files in
        skipped folders."""
        row = self._row(root_id)
        rid = int(row["id"])
        ms = (opts or {}).get("countMs") if isinstance(opts, dict) else None
        if isinstance(ms, (int, float)) and not isinstance(ms, bool) and self._count_live:
            # the page calls again until `uncounted` is 0: go on where the last run stopped, never answer at once
            end = time.monotonic() + max(0.0, min(COUNT_WAIT_MAX_S, ms / 1000.0))
            while time.monotonic() < end:
                rep, counts = self._report(rid)
                if rep is None or not rep["summary"]["skipped"]["uncounted"] or not self._can_count(row):
                    break
                tally = self._tallies.get(rid)
                if tally is not None and not self._counter.busy(rid):
                    self._counter.submit(rid, row["path"], tally, counts)
                time.sleep(0.05)
        can = self._can_count(row)
        rep = self._report(rid)[0]
        s = rep["summary"] if rep else skips.NO_SUMMARY
        return {"rootId": rid, "scannedAt": rep["scannedAt"] if rep else None,
                "respectGitignore": _settings_of(row)["respectGitignore"], **s,
                "canCount": can or not s["skipped"]["uncounted"]}

    def project_list(self, root_id: int) -> Optional[list[dict]]:
        """The code projects of the last full walk (contract CodeProject); None before the first one."""
        rep = self._report(int(root_id))[0]
        return rep["summary"]["projects"] if rep else None

    def preview(self, root_id: Any) -> dict:
        """scanPreview: the breakdown by top-level folder shown before a very large folder is indexed."""
        row = self._row(root_id)
        rep = self._report(int(row["id"]))[0]
        return {"rootId": int(row["id"]), "needsConfirm": self._held(row), "scannedAt": rep["scannedAt"] if rep else None,
                "threshold": confirm_files(), "maxFiles": None,
                "skipped": rep["summary"]["skipped"] if rep else skips.NO_SKIPS,
                **(rep["preview"] if rep else {"files": 0, "looseFiles": 0, "folders": []})}

    def skips_path(self, root_id: int, rel: str, is_dir: bool) -> Optional[bool]:
        """The watcher asks for every event: would the scan skip this path? None = not known (no full walk yet, or
        the filter is busy)."""
        rules = self._rules.get(int(root_id))
        if rules is None or not rules.lock.acquire(blocking=False):
            return None
        try:
            if is_dir and rules.marked(rel):
                return False                         # skipped for something in it, which may be gone: list it again
            return rules.classify(rel, is_dir)[0] == "skip"
        finally:
            rules.lock.release()

    def _publish_roots(self) -> None:
        try:
            self.scheduler.notifier.roots(self.list())
        except Exception as e:  # noqa: BLE001
            _LOG.warning("roots event failed: %s", log.exc_summary(e))

    # ================================================================== service API (§6.6)
    def list(self) -> list[dict]:
        return [self.to_json(r) for r in self._rows()]

    def scanning(self) -> list[dict]:
        out = []
        for rid, n in sorted(self._scanning.items()):
            out.append({"rootId": rid, "found": n, **self._scan_skips.get(rid, {})})
        return out

    def pick(self) -> list[dict]:
        return [{"source": "path", "path": p} for p in (self.native().pick_folders() or []) if isinstance(p, str)]

    def dropped(self) -> list[dict]:
        take = getattr(self.state, "take_dropped", None)
        if take is None:
            return []
        out = []
        for p in take() or []:
            if not isinstance(p, str) or not os.path.isabs(p):
                continue
            real = os.path.realpath(p)
            if os.path.isdir(real):
                out.append({"source": "path", "path": _nfc(real)})
        return out

    def add(self, src: Any) -> dict:
        if not isinstance(src, dict) or src.get("source") != "path" or not isinstance(src.get("path"), str):
            raise SiftError(E_BAD_REQUEST, "addRoot needs {source:'path', path}")
        raw = src["path"]
        if raw == "~" or raw.startswith("~/"):
            # the Welcome sheet sends '~/Desktop' etc. (the UI does not know the home folder): the current user's
            # home only; '~otheruser' stays rejected below (not absolute)
            raw = os.path.expanduser(raw)
            if raw.startswith("~"):
                raise SiftError(E_BAD_REQUEST, "the folder path must be absolute")
        if not raw or not os.path.isabs(raw) or "\x00" in raw:
            raise SiftError(E_BAD_REQUEST, "the folder path must be absolute")
        real = _nfc(os.path.realpath(raw))
        probe = self.native().probe_access(real)
        pstate = probe.get("state")
        if pstate == "missing":
            raise SiftError(E_NOT_FOUND, "that folder does not exist")
        if pstate == "not_a_directory":
            raise SiftError(E_BAD_REQUEST, "that is not a folder")
        denied = pstate in ("tcc_denied", "posix_denied")
        rows = [r for r in self._rows() if r["kind"] == "path" and r["path"]]
        children = self._overlaps(real, rows)
        vol = self._volume_info(real) or {}
        now = self.clock()
        name = os.path.basename(real.rstrip("/")) or (vol.get("name") or "/")
        state = "needs_permission" if denied else "ok"
        # what a sub-folder was told goes for that sub-folder only; its "index it however large" is not carried over
        merged: dict = {**{k: [] for k in GLOB_KEYS}, "respectGitignore": True, "gitignoreOff": []}
        for ch in children:
            pre = _nfc(os.path.relpath(ch["path"], real))
            old = _settings_of(ch)
            merged["gitignoreOff"] += [f"{pre}/{p}" for p in old["gitignoreOff"]] if old["respectGitignore"] else [pre]
            for key in GLOB_KEYS:
                merged[key] += [_below(pre, g, key) for g in old[key]]

        def ins(c: Any) -> int:
            cur = c.execute("INSERT INTO roots(kind, path, name, volume_uuid, volume_name, removable, state, added_at, "
                            "settings) VALUES ('path', ?, ?, ?, ?, ?, ?, ?, ?)",
                            (real, name, vol.get("uuid"), vol.get("name"), 1 if vol.get("removable") else 0, state,
                             now, _dump_settings(merged, False)))
            return int(cur.lastrowid)
        try:
            rid = self._write(ins, urgent=True)
        except Exception as e:
            if "UNIQUE" in str(e):
                r = next((x for x in rows if x["path"] == real), None)
                raise SiftError(E_CONFLICT, "that folder is already included",
                                {"reason": "same_root", "rootId": int(r["id"]) if r else None}) from None
            raise
        with self._root_lock:
            self._gone.discard(rid)                  # a reused id of a removed root
            self._forget_scan(rid)
        for ch in children:
            self._absorb(rid, real, ch)
        try:
            st = self.state.settings
            if st.get("ui.firstRunAt") is None:
                out = st.update({"ui.firstRunAt": now})
                # B1 (docs/V2-PLAN.md §4.1): the page must learn about the first run at once (Home's first-run card and
                # examples read ui.firstRunAt). sift.settings.Settings publishes its own `settings` event; any other
                # settings store (no bus of its own) gets one published here.
                bus = getattr(self.state, "bus", None)
                if getattr(st, "_bus", None) is None and bus is not None:
                    bus.publish("settings", out if isinstance(out, dict) else st.all())
        except Exception as e:  # noqa: BLE001
            _LOG.warning("could not set ui.firstRunAt: %s", log.exc_summary(e))
        if not denied:
            self._scanning[rid] = 0                  # shown as 'scanning' until the first pass finishes
            self._queue(_Job(rid, True))
        self._watch(rid, real)
        self._publish_roots()
        return self.to_json(self._row(rid))

    def _ident(self, path: str) -> Optional[tuple]:
        try:
            st = os.stat(path)
        except OSError:
            return None
        return (st.st_dev, st.st_ino)

    def _overlaps(self, real: str, rows: list[dict]) -> list[dict]:
        """§7.6 overlapping roots. Directories are compared by identity (device+inode at this moment, which also
        catches case and firmlink spellings) and by canonical path. Raises E_CONFLICT for the same folder or a
        folder inside an existing root; returns the existing roots that lie inside `real` (to absorb)."""
        new_id = self._ident(real)
        anc = identity.ancestors(real)
        anc_ids = {self._ident(a) for a in anc} - {None}
        children = []
        for r in rows:
            rp = r["path"]
            rid = self._ident(rp)
            if rp == real or (new_id is not None and rid == new_id):
                raise SiftError(E_CONFLICT, f"Already added as {r['name']}",
                                {"reason": "same_root", "rootId": int(r["id"])})
            if rp in anc or (rid is not None and rid in anc_ids):
                raise SiftError(E_CONFLICT, f"Already included in {r['name']}",
                                {"reason": "inside_root", "rootId": int(r["id"]), "name": r["name"]})
            r_anc = identity.ancestors(rp)
            if real in r_anc or (new_id is not None and new_id in {self._ident(a) for a in r_anc}):
                children.append(r)
        return children

    def _absorb(self, new_id: int, new_path: str, child: dict) -> None:
        """A parent of an existing root absorbs it: every row moves to the new root (new rel_path, ids kept, so
        tags, favorites and extracted text survive), then the child root row is deleted."""
        cid = int(child["id"])
        prefix = _nfc(os.path.relpath(child["path"], new_path))
        with self._root_lock:
            self._gone.add(cid)
            self._cancel_jobs(cid)
            self._stop_pass(cid)
            self._unwatch(cid)
            self._forget_scan(cid)
        while True:
            rows = self._read(lambda c: [dict(r) for r in c.execute(
                "SELECT id, rel_path, path, status FROM files WHERE root_id = ? LIMIT 500", (cid,))])
            if not rows:
                break

            def mv(c: Any, rows: list = rows) -> None:
                for r in rows:
                    repo.move_file_row(c, int(r["id"]), new_id, f"{prefix}/{r['rel_path']}", r["path"], r["status"])
            self._write(mv)
        self._write(lambda c: (c.execute("DELETE FROM roots WHERE id = ?", (cid,)), skips.forget(c, cid)))
        self._attention.pop(cid, None)
        self._scanning.pop(cid, None)

    def remove(self, root_id: Any) -> None:
        row = self._row(root_id)
        rid = int(row["id"])
        with self._root_lock:
            self._gone.add(rid)
            self._cancel_jobs(rid)
            self._stop_pass(rid)                     # a pass of this root that is running stops at its next check
            self._unwatch(rid)
            ids = self._read(lambda c: [int(r["id"]) for r in c.execute("SELECT id FROM files WHERE root_id = ?",
                                                                        (rid,))])
            n = len(ids)
            self._write(lambda c: (c.execute("DELETE FROM roots WHERE id = ?", (rid,)), skips.forget(c, rid)),
                        urgent=True)
            self._forget_scan(rid)
        A.drop_thumbs(ids)                           # ids are reused: renders must not outlive their rows
        self._attention.pop(rid, None)
        self._scanning.pop(rid, None)
        self.scheduler.notifier.library(removed=int(n))
        self._publish_roots()
        self.scheduler.wake()

    def _forget_scan(self, rid: int) -> None:
        self._counter.cancel(rid)
        self._rules.pop(rid, None)
        self._tallies.pop(rid, None)
        self._base.pop(rid, None)
        self._scan_skips.pop(rid, None)
        with self._report_lock:
            self._reports.pop(rid, None)

    def reconnect(self, root_id: Any, src: Any = None) -> dict:
        row = self._row(root_id)
        rid = int(row["id"])
        if row["state"] == "needs_permission":
            probe = self.native().probe_access(row["path"])
            if probe.get("state") in ("tcc_denied", "posix_denied"):
                try:
                    self.native().open_privacy_settings("removable" if row["removable"] else "files")
                except Exception as e:  # noqa: BLE001
                    _LOG.warning("could not open the Privacy pane: %s", log.exc_summary(e))
        self._queue(_Job(rid, True))
        self._watch(rid, row["path"])
        return self.to_json(self._row(rid))

    def rescan(self, root_id: Any = None, accept_missing: bool = False, accept_large: bool = False) -> None:
        rows = [self._row(root_id)] if root_id is not None else self._rows()
        for row in rows:
            rid = int(row["id"])
            if accept_large and not _accepted_large(row):
                s = _dump_settings(_settings_of(row), True)
                self._write(lambda c, s=s, rid=rid: c.execute("UPDATE roots SET settings = ? WHERE id = ?", (s, rid)),
                            urgent=True)
            # the answer is to the question that is open: files that vanished meanwhile are asked about on their own
            ignored = row["state"] == "needs_attention" and \
                (self._attention.get(rid) or {}).get("reason") == "many_ignored"
            self._queue(_Job(rid, True, accept_missing=bool(accept_missing) and not ignored,
                             accept_ignored=bool(accept_missing) and ignored))
        if accept_large:
            self._publish_roots()                    # the question is gone

    def set_settings(self, root_id: Any, s: Any) -> dict:
        row = self._row(root_id)
        if not isinstance(s, dict) or set(s) - {*GLOB_KEYS, "respectGitignore", "acceptLarge"}:
            raise SiftError(E_BAD_REQUEST,
                            "root settings are {exclude?, namesOnly?, include?, respectGitignore?, acceptLarge?}")
        cur = _settings_of(row)
        before = set(cur["include"])
        for key in ("respectGitignore", "acceptLarge"):
            if key in s and not isinstance(s[key], bool):
                raise SiftError(E_BAD_REQUEST, f"{key} must be true or false")
        if s.get("respectGitignore", cur["respectGitignore"]) != cur["respectGitignore"]:
            cur["respectGitignore"] = s["respectGitignore"]
            cur["gitignoreOff"] = []                 # a new answer for the whole folder
        for key in GLOB_KEYS:
            if key not in s:
                continue
            v = s[key]
            if not isinstance(v, list) or len(v) > (MAX_EXCLUDES if key == "exclude" else MAX_GLOBS) or not all(
                    isinstance(g, str) and 0 < len(g.strip()) <= MAX_GLOB_LEN and "\x00" not in g for g in v):
                raise SiftError(E_BAD_REQUEST, f"{key} must be a list of glob patterns")
            cur[key] = list(dict.fromkeys(_nfc(g) for g in v))   # not trimmed: a folder name may end with a space
        rid = int(row["id"])
        doc = _dump_settings(cur, s.get("acceptLarge", _accepted_large(row)))

        def job(c: Any) -> None:
            c.execute("UPDATE roots SET settings = ? WHERE id = ?", (doc, rid))
            if before - set(cur["include"]):         # the next full pass drops the text of generated files it named
                c.execute("DELETE FROM settings WHERE key = ?", (skips.sniffed_key(rid),))
        self._write(job, urgent=True)
        if set(cur["include"]) - before:
            self._write(lambda c: A.reread_included(c, rid, cur, self.scheduler.env))
        self._queue(_Job(rid, True))
        self._publish_roots()
        return self.to_json(self._row(rid))

    def list_folders(self, root_id: Any, rel: Any = None) -> list[dict]:
        row = self._row(root_id)
        if rel is None:
            rel = ""
        if not isinstance(rel, str) or "\x00" in rel or rel.startswith("/"):
            raise SiftError(E_BAD_REQUEST, "rel must be a relative folder path")
        rel = _nfc(rel).strip("/")
        if any(p in ("..", ".") for p in rel.split("/") if rel):
            raise SiftError(E_BAD_REQUEST, "rel must stay inside the folder")
        base = os.path.realpath(row["path"])
        target = os.path.realpath(os.path.join(base, rel)) if rel else base
        if target != base and not target.startswith(base.rstrip("/") + "/"):
            raise SiftError(E_BAD_REQUEST, "rel must stay inside the folder")
        settings = scan.effective_settings(row["path"], _settings_of(row))
        try:
            return scan.list_subfolders(row["path"], rel, settings, self._sensitive(), self._rules.get(int(row["id"])))
        except OSError:
            return []

    # ================================================================== scan thread
    def _queue(self, job: _Job) -> None:
        with self._cv:
            cur = self._jobs.get(job.root_id)
            if cur is None:
                self._jobs[job.root_id] = job
            elif job.full:
                cur.full = True
                cur.dirs.clear()
                cur.accept_missing = cur.accept_missing or job.accept_missing
                cur.accept_ignored = cur.accept_ignored or job.accept_ignored
            elif not cur.full:
                cur.dirs |= job.dirs
            self._cv.notify_all()

    def _cancel_jobs(self, root_id: int) -> None:
        with self._cv:
            self._jobs.pop(root_id, None)

    def _stop_pass(self, root_id: int) -> None:
        ev = self._job_stops.get(root_id)
        if ev is not None:
            ev.set()

    def on_dirty(self, root_id: int, dirs: set[str]) -> None:
        self._queue(_Job(int(root_id), False, set(dirs)))

    def run_pending(self, max_jobs: int = 100) -> int:
        """Process queued jobs synchronously (tests and the scan thread)."""
        n = 0
        while n < max_jobs and not self._stop.is_set():
            with self._cv:
                if not self._jobs:
                    break
                _, job = self._jobs.popitem(last=False)
            self._run_job(job)
            n += 1
        return n

    def _env(self, stop: Optional[threading.Event] = None) -> ReconcileEnv:
        return ReconcileEnv(read=self._read, write=lambda fn: self._write(fn), apply_env=self.scheduler.env,
                            sensitive_defaults=self._sensitive,
                            volume_uuid=lambda p: (self._volume_info(p) or {}).get("uuid"),
                            now=self.clock, stop=stop if stop is not None else self._stop)

    def _run_job(self, job: _Job) -> Optional[Stats]:
        try:
            row = self._row(job.root_id)
        except SiftError:
            return None
        rid = int(row["id"])
        if row["kind"] != "path" or not row["path"]:
            return None
        before = row["state"]
        if not job.full and self._held(row) and not row["file_count"]:
            # nothing of it is indexed before the user agrees
            if self._held_rules_changed(row, job.dirs):
                self._queue(_Job(rid, True))
            return None
        self._running = rid
        if job.full:
            self._scanning[rid] = 0
            self._publish_roots()
            self.scheduler.notifier.queue(force=True)
        last_pub = [0.0]

        def progress(n: int, wr: scan.WalkResult) -> None:
            self._scanning[rid] = n
            by = {k: {"files": f, "folders": d, "uncounted": d} for k, (f, d) in wr.skip_by.items()}
            self._scan_skips[rid] = {"skipped": {k: sum(r[k] for r in by.values())
                                                 for k in ("files", "folders", "uncounted")}, "byReason": by}
            now = time.monotonic()
            if now - last_pub[0] >= 0.5:
                last_pub[0] = now
                self.scheduler.notifier.queue()

        stats: Optional[Stats] = None
        stop = threading.Event()                     # set by stop() (shutdown) or by remove/absorb of this root
        self._job_stops[rid] = stop
        if self._stop.is_set():
            stop.set()
        try:
            stats = reconcile_root(self._env(stop), row, only_dirs=None if job.full else job.dirs,
                                   accept_missing=job.accept_missing,
                                   accept_ignored=job.accept_ignored or self._settled(rid),
                                   progress=progress if job.full else None,
                                   rules=self._rules.get(rid), on_walk=lambda wr: self._walked(row, wr),
                                   on_new=lambda n: self._news(row, n))
        except Exception as e:  # noqa: BLE001 - the next periodic pass retries
            _LOG.error("reconcile of root %s failed: %s", rid, log.exc_summary(e))
        finally:
            self._job_stops.pop(rid, None)
            self._scanning.pop(rid, None)
            self._scan_skips.pop(rid, None)
            self._running = None
        self.passes += 1
        inval = getattr(self.scheduler, "_invalidate", None)
        if inval is not None:
            inval()
        if stats is None:
            self._publish_roots()
            return None
        if job.full and not stats.stopped and stats.walked and not stats.kept_ignored:
            self._settle(rid)
        if stats.attention:
            self._attention[rid] = stats.attention
        elif stats.state == "ok" and job.full and not stats.stopped:
            self._attention.pop(rid, None)           # only a full pass settles a mass-missing decision
            self._base[rid] = self._row_count(rid)
        if not job.full and not stats.stopped:
            if stats.rules_changed or stats.needs_full or self._projects_moved(rid, row["path"], job.dirs):
                self._queue(_Job(rid, True))         # .gitignore, package.json ... changed: judge every folder again
        if stats.state == "offline":
            self._unwatch(rid)                       # watched again by the full pass that finds it back
        elif not job.full and self._watch_lost(rid):
            self._queue(_Job(rid, True))
        lib_changed = stats.changed + stats.moved + stats.back + stats.private + stats.touched
        self.scheduler.notifier.library(added=stats.added, changed=lib_changed, removed=stats.missing + stats.removed,
                                        ids=stats.ids)
        if stats.added or stats.changed or stats.moved:
            self.scheduler.maintenance.note_changes(stats.added + stats.changed + stats.moved)
        if job.full or stats.state != before:
            self._publish_roots()
        if job.full:
            self._after_scan(rid, row, stats, before)
        self.scheduler.wake()
        return stats

    def _settled(self, rid: int) -> bool:
        return bool(self._read(lambda c: repo.get_setting(c, skips.settled_key(rid))))

    def _settle(self, rid: int) -> None:
        def job(c: Any) -> None:
            if c.execute("SELECT 1 FROM roots WHERE id = ?", (rid,)).fetchone() is not None:
                repo.set_setting(c, skips.settled_key(rid), True)
        if not self._settled(rid):
            self._write(job)

    def _row_count(self, rid: int) -> int:
        r = self._read(lambda c: c.execute("SELECT file_count FROM roots WHERE id = ?", (rid,)).fetchone())
        return int(r["file_count"] or 0) if r is not None else 0

    def _after_scan(self, rid: int, row: dict, stats: Stats, before: str) -> None:
        if stats.state == "offline" and before != "offline":
            self._write(lambda c: repo.add_activity(c, "root_offline", None, {"rootId": rid}))
        elif stats.state == "ok" and not stats.stopped:
            try:
                self._drop_generated(rid)
            except Exception as e:  # noqa: BLE001 - removed meanwhile, or the next full pass does it
                _LOG.warning("looking for generated text failed: %s", log.exc_summary(e))
        if stats.state == "ok" and (stats.added or stats.missing or stats.changed):
            self._write(lambda c: repo.add_activity(c, "scan_done", None, {
                "rootId": rid, "added": stats.added, "changed": stats.changed, "missing": stats.missing}))
        if stats.state == "ok" or (stats.attention or {}).get("reason") in ("large_folder", "many_ignored"):
            with self._root_lock:                    # not for a root removed/absorbed while this pass ran
                if rid not in self._gone and self._read(
                        lambda c: c.execute("SELECT 1 FROM roots WHERE id = ?", (rid,)).fetchone()) is not None:
                    self._watch(rid, row["path"])
        ud = (getattr(self.state, "services", None) or {}).get("userdata")
        if ud is not None and hasattr(ud, "retry_pending"):
            try:
                ud.retry_pending()
            except Exception as e:  # noqa: BLE001
                _LOG.warning("userdata.retry_pending failed: %s", log.exc_summary(e))

    def _loop(self) -> None:
        while not self._stop.is_set():
            with self._cv:
                if not self._jobs:
                    self._cv.wait(timeout=5.0)
            if self._stop.is_set():
                return
            try:
                self.run_pending(max_jobs=1)
            except Exception as e:  # noqa: BLE001
                _LOG.error("scan loop error: %s", log.exc_summary(e))

    def _timer_loop(self) -> None:
        every = float(constants.get("mac.reconcileEveryMin", 15)) * 60.0
        while not self._stop.wait(5.0):
            now = time.monotonic()
            try:
                if now - self._last_full >= every:
                    self._last_full = now
                    self.rescan(None)
                if now - self._last_offline_poll >= OFFLINE_POLL_S:
                    self._last_offline_poll = now
                    for r in self._rows():
                        if r["state"] == "offline" and r["path"] and os.path.isdir(r["path"]):
                            self._queue(_Job(int(r["id"]), True))
            except Exception as e:  # noqa: BLE001
                _LOG.warning("roots timer error: %s", log.exc_summary(e))

    # ================================================================== watching
    def _watch(self, rid: int, path: str) -> None:
        if not self._watch_enabled:
            return
        try:
            if self._watcher is None:
                from sift.pipeline.watch import DirtyDirWatcher
                self._watcher = DirtyDirWatcher(self.on_dirty, skips=self.skips_path)
            if rid not in self._watcher.watching():
                self._watcher.watch(rid, path)
        except Exception as e:  # noqa: BLE001
            _LOG.info("could not watch root %s: %s", rid, log.exc_summary(e))

    def _watch_lost(self, rid: int) -> bool:
        lost = getattr(self._watcher, "lost", None)
        return lost is not None and bool(lost(rid))

    def _unwatch(self, rid: int) -> None:
        if self._watcher is not None:
            try:
                self._watcher.unwatch(rid)
            except Exception:  # noqa: BLE001
                pass

    # ================================================================== lifecycle
    def start(self, threads: bool = True) -> None:
        """Startup flow §7.8 step 2: every root is probed and reconciled; watching starts as passes finish."""
        self._stop.clear()
        for r in self._rows():
            self._queue(_Job(int(r["id"]), True))
        self._last_full = time.monotonic()
        self._last_offline_poll = time.monotonic()
        if threads:
            self._count_live = True
            self._counter.start()
            self._thread = threading.Thread(target=self._loop, name="sift-scan", daemon=True)
            self._thread.start()
            self._timer_thread = threading.Thread(target=self._timer_loop, name="sift-roots-timer", daemon=True)
            self._timer_thread.start()

    def stop(self) -> None:
        self._stop.set()
        for ev in list(self._job_stops.values()):
            ev.set()
        with self._cv:
            self._cv.notify_all()
        if self._watcher is not None:
            try:
                self._watcher.stop()
            except Exception:  # noqa: BLE001
                pass
        self._counter.stop()
        for t in (self._thread, self._timer_thread):
            if t is not None:
                t.join(3)
