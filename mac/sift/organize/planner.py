"""Organize planning: request → Plan (docs/SPEC.md §11.4–§11.6, §11.8). Owner: P06.

Planning never writes to user files. It loads index rows, looks at the disk (lstat, directory listings, volume
probes), decides every destination with conflict suffixes, and returns a `PlanRec` whose `plan_hash` is the hex
SHA-256 of the canonical JSON of `{op, items:[{seq, id, kind, src, dst, pre}]}` (sorted keys, no spaces) over the
ops that will run. The only index write a planner may cause is the purge of a trashed row whose Trash item is gone
(found while planning an undo, §11.6).

Op kinds: `rename`, `move`, `trash`, `mkdir` (a destination folder that does not exist yet, created right before
the first op that needs it) and `restore` (SPEC-GAP: the inverse of `trash`, i.e. moving a file back out of the
Trash; §5.2 lists only rename|move|trash|mkdir, but an undo of a trash needs its own kind so that a redo can call
the Trash API again instead of renaming into ~/.Trash by hand).

Folders (docs/progress/V2-W4-FOLDERS-ENGINE.md): `newFolder` (a folder the user asked for: unlike a mkdir it is an item of the
plan, gets a free name and can be undone) and its inverse `removeFolder`, which only ever removes that same folder, and only
while it is empty. The op `sort` runs the user's auto-sort rules and makes plain `move` ops.
"""
from __future__ import annotations

import hashlib
import json
import os
import sys
import stat
import unicodedata
from dataclasses import dataclass, field
from typing import Any, Callable, Optional

from sift.core import exclusions, folders, naming
from sift.errors import E_BAD_REQUEST, E_CONFLICT, E_NOT_FOUND, E_PLAN_TOO_BIG, SiftError
from sift.organize import fsops, winnames
from sift.words import say

WINDOWS = sys.platform == "win32"         # new names are ones Windows takes (winnames.py)

FILE_KINDS = ("rename", "move", "trash", "restore")
FOLDER_KINDS = ("newFolder", "removeFolder")
OPS = ("rename", "move", "trash", "dedupe", "undo", "newFolder", "sort")
TEMPLATES = (None, "", "{yyyy}/{mm}", "{yyyy}")
CLOUD_MARKERS = (("/Library/Mobile Documents/", "/Library/CloudStorage/") if sys.platform != "win32" else
                 ("/OneDrive/", "/OneDrive - ", "/Dropbox/", "/Google Drive/", "/iCloudDrive/"))
MSG = {
    "in_cloud": say("Some files are in iCloud Drive or another cloud folder; moving them may download them."),
    "outside_root": "These files will leave Sift's search until you add that folder; their tags are kept and come "
                    "back when you do.",
    "large": "This changes more than 1,000 files.",
    "names_only": "Some of these files are private (Sift keeps only their names).",
    "no_trash": say("Some files are on a drive without a Trash, so they will be skipped."),
    "windows_names": "Some names were changed because Windows does not allow them. Each one says why.",
    "sort_more": "More files match than Sift can move at once. Run the rules again after this.",
    "sort_folder_gone": "Some rules were left out: one of their folders is not there.",
    "sort_not_ready": "Some rules were left out: Sift has not finished looking through their folders.",
}
R_DIFFERENT_DRIVE = "different drive: not supported yet"
R_CHANGED = "changed since, will not be undone"


@dataclass
class Op:
    seq: int
    kind: str
    file_id: Optional[int]
    src: str
    folder: Optional[str] = None           # destination folder (rename/move/restore/mkdir: the folder itself)
    want: Optional[str] = None             # desired basename before conflict suffixes
    dst: Optional[str] = None              # planned destination (with suffix when status == 'renamed')
    pre: dict = field(default_factory=dict)
    status: str = "ok"                     # ok | renamed | skip
    reason: Optional[str] = None
    note: Optional[str] = None
    case_only: bool = False
    size: int = 0
    display_src: str = ""
    display_dst: Optional[str] = None
    names_only: bool = False
    outside_root: bool = False
    journal_seq: Optional[int] = None      # finish plans: the seq of the existing journal op
    code: Optional[str] = None             # machine reason for warnings ('no_trash')
    rule: Optional[str] = None             # sort plans: the id of the rule that chose this file
    win_note: str = ""                     # why the name is not the one that was asked for (Windows)

    @property
    def runs(self) -> bool:
        return self.status != "skip"

    def hash_item(self) -> dict:
        return {"seq": self.seq, "id": self.file_id, "kind": self.kind, "src": self.src, "dst": self.dst,
                "pre": self.pre}

    def item(self) -> dict:
        d = {"seq": self.seq, "id": self.file_id, "kind": self.kind, "src": self.src, "dst": self.dst,
             "displaySrc": self.display_src, "displayDst": self.display_dst, "status": self.status}
        if self.reason:
            d["reason"] = self.reason
        win = self.win_note if self.runs else ""
        if self.note or win:
            d["note"] = " ".join(x for x in (self.note, win) if x)
        if win:
            d["changedForWindows"] = True
        if self.rule:
            d["rule"] = self.rule
        return d


@dataclass
class PlanRec:
    plan_id: str
    plan_hash: str
    op: str
    title: str
    ops: list[Op]
    warnings: list[dict]
    expires_at: float
    created_at: float
    undo_of: Optional[str] = None          # undo plans: the batch being undone
    continue_batch: Optional[str] = None   # finish plans: the interrupted batch that continues
    request: dict = field(default_factory=dict)

    def runnable(self) -> list[Op]:
        return [o for o in self.ops if o.runs]

    def to_json(self) -> dict:
        files = [o for o in self.ops if o.kind != "mkdir"]
        run = [o for o in files if o.runs]
        return {"planId": self.plan_id, "planHash": self.plan_hash, "op": self.op, "title": self.title,
                "items": [o.item() for o in files],
                "totals": {"count": len(run), "bytes": int(sum(o.size for o in run)),
                           "skipped": len(files) - len(run)},
                "warnings": list(self.warnings), "expiresAt": self.expires_at}


# --------------------------------------------------------------------------- hashing

def _canon(v: Any) -> Any:
    """JSON.stringify-compatible values: integral floats are written without '.0'."""
    if isinstance(v, bool) or v is None:
        return v
    if isinstance(v, float) and v.is_integer() and abs(v) < 2 ** 53:
        return int(v)
    if isinstance(v, dict):
        return {str(k): _canon(x) for k, x in v.items()}
    if isinstance(v, (list, tuple)):
        return [_canon(x) for x in v]
    return v


def canonical_json(v: Any) -> str:
    return json.dumps(_canon(v), sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def plan_hash(op: str, ops: list[Op]) -> str:
    """§11.6 step 5 over the ops that will run (mkdir ops included: they are part of what apply does)."""
    body = {"op": op, "items": [o.hash_item() for o in ops if o.runs]}
    return hashlib.sha256(canonical_json(body).encode("utf-8")).hexdigest()


# --------------------------------------------------------------------------- roots and display

def root_for(path: str, roots: list[dict]) -> Optional[tuple[dict, str]]:
    """(root, rel) of the deepest indexed root containing `path` (rel '' for the root itself)."""
    best = None
    for r in roots:
        rp = (r.get("path") or "").rstrip("/") or "/"
        if path == rp:
            rel = ""
        elif path.startswith(rp + "/") or rp == "/":
            rel = path[len(rp):].lstrip("/")
        else:
            continue
        if best is None or len(rp) > len((best[0].get("path") or "")):
            best = (r, rel)
    return best


def _link_under(base: str, parts: list[str]) -> bool:
    """True when any existing component of base/parts[0]/parts[1]/... is a symlink (renamex_np would follow it and
    the file would land wherever the link points, while the index row kept the lexical path)."""
    p = base
    for c in parts:
        if c in ("", "."):
            continue
        p = os.path.join(p, c)
        st = fsops.lstat(p)
        if st is None:
            return False                 # this and everything below it will be created by mkdir ops
        if stat.S_ISLNK(st.st_mode):
            return True
    return False


def is_indexed_dest(path: str, roots: list[dict], sensitive: bool,
                    skips: Optional[Callable[[int, str], Optional[bool]]] = None) -> Optional[tuple[dict, str]]:
    """(root, rel) when a file at `path` would be indexed (inside a root and not excluded), else None. `skips`: what the
    root's last scan says about the path, ignore files and build folders included (None: it does not know)."""
    hit = root_for(path, roots)
    if hit is None or not hit[1]:
        return None
    r, rel = hit
    try:
        rs = json.loads(r.get("settings") or "{}")
    except ValueError:
        rs = {}
    if exclusions.classify(rel, False, rs, sensitive) == "skip" or (skips is not None and skips(int(r["id"]), rel)):
        return None
    return hit


def display(path: Optional[str], roots: list[dict]) -> Optional[str]:
    if path is None:
        return None
    hit = root_for(path, roots)
    if hit is not None:
        r, rel = hit
        return f"{r['name']}/{rel}" if rel else str(r["name"])
    home = os.path.expanduser("~")
    if path.startswith(home + "/"):
        return "~/" + path[len(home) + 1:]
    return path


def _in_cloud(path: Optional[str]) -> bool:
    return bool(path) and any(m in path for m in CLOUD_MARKERS)


# --------------------------------------------------------------------------- the planner

class Planner:
    """One planning run. `env` is the Organizer service (reads, roots, trash backend, volumes, journal, tz)."""

    def __init__(self, env: Any, now: float) -> None:
        self.env = env
        self.now = now
        self.roots: list[dict] = env.roots()
        self.sensitive = bool(env.sensitive_defaults())
        self.max_ops = int(env.const("limits.organizeMaxOps", 5000))
        self._keyf: dict[int, Callable[[str], str]] = {}
        self._rename_ok: dict[int, Optional[bool]] = {}
        self._index_names: dict[str, list[tuple[int, str]]] = {}
        self.purge_ids: list[int] = []
        self.notes: list[tuple[str, int]] = []           # more warnings: (code, count)

    # -------------------------------------------------------------- entry
    def build(self, req: Any) -> PlanRec:
        if not isinstance(req, dict):
            raise SiftError(E_BAD_REQUEST, "planOrganize needs a request object")
        op = req.get("op")
        if op not in OPS:
            raise SiftError(E_BAD_REQUEST, "unknown organize op", {"op": op})
        undo_of = None
        if op == "newFolder":
            ops = self._new_folder(req)
        elif op == "sort":
            ops = self._sort(req)
        elif op == "rename":
            ops = self._rename(req)
        elif op == "move":
            ops = self._move(req)
        elif op == "trash":
            ops = self._trash(req)
        elif op == "dedupe":
            ops = self._dedupe(req)
        else:
            batch = self._undo_batch(req.get("batchId"))
            undo_of = batch["id"]
            ops = self._undo(batch)
        rec = self._finish(op, ops, req, undo_of=undo_of)
        if op == "newFolder":
            rec.title = f"New folder \u201c{os.path.basename(rec.ops[0].dst or rec.ops[0].src)}\u201d"
        return rec

    def build_finish(self, batch: dict) -> PlanRec:
        """recoverBatch(id, 'finish'): the pending ops of an interrupted batch, re-checked and re-planned."""
        ops: list[Op] = []
        jops = self.env.journal.ops(batch["id"])
        pending_dirs = {o["src"] for o in jops if o["kind"] == "mkdir" and o["state"] == "pending"}
        for j in jops:
            if j["state"] != "pending":
                continue
            o = Op(seq=int(j["seq"]), kind=j["kind"], file_id=j["file_id"], src=j["src"], pre=dict(j["pre"] or {}),
                   journal_seq=int(j["seq"]))
            if o.kind == "mkdir":
                o.folder = o.src
                ops.append(o)
                continue
            if j["dst"]:
                o.folder, o.want = os.path.dirname(j["dst"]), os.path.basename(j["dst"])
            if o.kind in FOLDER_KINDS:
                ops.append(o)
                continue
            st = fsops.lstat(o.src)
            if not fsops.same_identity(st, o.pre, check_mtime=True):
                self._skip(o, "changed since planning")
            elif o.folder and not os.path.isdir(o.folder) and o.folder not in pending_dirs:
                self._skip(o, "the destination folder is gone")
            else:
                o.size = int(st.st_size) if st else 0
            ops.append(o)
        self._resolve(ops, keep_seqs=True)
        rec = self._finish(batch["op"], ops, {"op": batch["op"], "finish": batch["id"]},
                           undo_of=batch.get("undo_of"), keep_seqs=True, title=batch["title"])
        rec.continue_batch = batch["id"]
        return rec

    # -------------------------------------------------------------- requests
    def _ids(self, raw: Any) -> list[int]:
        if not isinstance(raw, list) or not all(isinstance(i, int) and not isinstance(i, bool) for i in raw):
            raise SiftError(E_BAD_REQUEST, "ids must be a list of integers")
        if len(raw) > self.max_ops:
            raise SiftError(E_PLAN_TOO_BIG, f"Sift can change at most {self.max_ops:,} files at once",
                            {"count": len(raw), "max": self.max_ops})
        seen, out = set(), []
        for i in raw:
            if i not in seen:
                seen.add(i)
                out.append(i)
        return out

    def _base_op(self, kind: str, fid: int, rows: dict[int, dict]) -> Op:
        r = rows.get(fid)
        if r is None:
            o = Op(seq=0, kind=kind, file_id=fid, src="")
            return self._skip(o, "not found")
        o = Op(seq=0, kind=kind, file_id=fid, src=r["path"], size=int(r.get("size") or 0),
               names_only=bool(r.get("sensitivity")))
        if r["status"] != "ok":
            return self._skip(o, str(r["status"]))
        return o

    def _rename(self, req: dict) -> list[Op]:
        items = req.get("items")
        if not isinstance(items, list) or not all(isinstance(x, dict) for x in items):
            raise SiftError(E_BAD_REQUEST, "rename needs items: [{id, newName}]")
        ids = self._ids([x.get("id") for x in items])
        rows = self.env.file_rows(ids)
        ops, seen = [], set()
        for x in items:
            fid = x.get("id")
            if fid in seen:
                continue
            seen.add(fid)
            o = self._base_op("rename", fid, rows)
            if o.runs:
                typed = x["newName"] if isinstance(x.get("newName"), str) else ""
                new = naming.sanitize(typed, WINDOWS)
                o.folder = os.path.dirname(o.src)
                if not new:
                    self._skip(o, "empty name")
                else:
                    o.want = new
                    if WINDOWS and new != naming.sanitize(typed):
                        o.win_note = winnames.note(typed.strip())
            ops.append(o)
        return ops

    def _move(self, req: dict) -> list[Op]:
        ids = self._ids(req.get("ids"))
        tpl = req.get("template")
        if tpl not in TEMPLATES:
            raise SiftError(E_BAD_REQUEST, "template must be '{yyyy}/{mm}', '{yyyy}' or null", {"template": tpl})
        dest = self._dest(req.get("dest"))
        rows = self.env.file_rows(ids)
        return [self._move_op(fid, rows, dest, tpl) for fid in ids]

    def _move_op(self, fid: int, rows: dict[int, dict], dest: str, tpl: Optional[str]) -> Op:
        o = self._base_op("move", fid, rows)
        if o.runs:
            sub = naming.expand_template(tpl, rows[fid], self.env.tz(), WINDOWS) if tpl else ""
            o.folder = os.path.join(dest, sub) if sub else dest
            o.want = rows[fid]["name"]
            if sub and _link_under(dest, sub.split("/")):
                self._skip(o, "that folder is a link")
        return o

    def _new_folder(self, req: dict) -> list[Op]:
        dest = req.get("dest")
        if not isinstance(dest, dict) or "path" in dest:
            raise SiftError(E_BAD_REQUEST, "newFolder needs dest: {rootId, rel}")
        name = folders.clean_folder_name(req.get("name"), WINDOWS)
        if not name:
            raise SiftError(E_BAD_REQUEST, "Please give the folder a name.")
        parent = self._dest(dest)
        if not os.path.isdir(parent):
            raise SiftError(E_NOT_FOUND, "That folder isn't there now.", {"rootId": dest.get("rootId")})
        rel = folders.clean_rel(dest.get("rel")) or ""
        if naming.name_key(rel).split("/")[0] == "_sift trash":
            raise SiftError(E_BAD_REQUEST, "Folders can't be made in _Sift Trash.")
        return [Op(seq=0, kind="newFolder", file_id=None, src=os.path.join(parent, name), folder=parent, want=name,
                   win_note=winnames.note(req["name"].strip()) if WINDOWS and name != folders.clean_folder_name(req["name"]) else "")]

    def _sort(self, req: dict) -> list[Op]:
        """The auto-sort rules (core/folders.py): each file goes where the first rule about it says."""
        rules = req.get("rules")
        if rules is None:
            rules = self.env.sort_rules()
            ids = req.get("ruleIds")
            if ids is not None and not (isinstance(ids, list) and all(isinstance(i, str) for i in ids)):
                raise SiftError(E_BAD_REQUEST, "ruleIds must be a list of rule ids")
            rules = [r for r in rules if (r["enabled"] if ids is None else r["id"] in ids)]
        elif not folders.valid_rules(rules):
            bad = next((p for p in map(folders.rule_problem, rules) if p), None) if isinstance(rules, list) else None
            raise SiftError(E_BAD_REQUEST, bad or "rules must be a list of at most 50 rules with different ids")
        roots = {int(r["id"]): r for r in self.roots}
        use, found, dests, projects = [], [], {}, {}
        gone = unread = 0
        for r in rules:
            src = folders.rule_source(r)
            if src["rootId"] not in roots or r["dest"]["rootId"] not in roots:
                gone += 1
                continue
            try:
                dest = self._dest({"rootId": r["dest"]["rootId"], "rel": folders.clean_rel(r["dest"].get("rel", ""))})
            except SiftError:
                gone += 1
                continue
            projects[src["rootId"]] = pr = self.env.project_list(src["rootId"])
            if pr is None:                     # not scanned yet: Sift does not know which folders are code projects
                projects.pop(src["rootId"])
                unread += 1
                continue
            use.append(r)
            dests[r["id"]] = dest
            found.append(self.env.query(*folders.plan_rule(r, folders.join_base(roots[src["rootId"]]["path"], src["rel"]), self.now)))
        got = folders.pick_moves(use, found, {i: r["path"] for i, r in roots.items()}, projects, self.max_ops)
        self.notes += [("sort_more", got["more"]), ("sort_folder_gone", gone), ("sort_not_ready", unread)]
        rows = self.env.file_rows([m["id"] for m in got["moves"]])
        ops = []
        for m in got["moves"]:
            o = self._move_op(m["id"], rows, dests[m["rule"]], m["template"])
            o.rule = m["rule"]
            ops.append(o)
        return ops

    def _dest(self, dest: Any) -> str:
        if not isinstance(dest, dict):
            raise SiftError(E_BAD_REQUEST, "move needs dest: {path} or {rootId, rel}")
        if isinstance(dest.get("path"), str):
            p = dest["path"]
            if not os.path.isabs(p) or "\x00" in p:
                raise SiftError(E_BAD_REQUEST, "dest.path must be an absolute path")
            p = unicodedata.normalize("NFC", os.path.realpath(os.path.normpath(p)))
            st = fsops.lstat(p)
            if st is not None and not stat.S_ISDIR(st.st_mode):
                raise SiftError(E_BAD_REQUEST, "dest.path is not a folder")
            if st is None and not os.path.isdir(fsops.existing_ancestor(p)):
                raise SiftError(E_BAD_REQUEST, "dest.path is not a folder")
            return p
        rid, rel = dest.get("rootId"), dest.get("rel", "")
        if not isinstance(rid, int) or not isinstance(rel, (str, type(None))):
            raise SiftError(E_BAD_REQUEST, "dest needs {rootId, rel}")
        root = next((r for r in self.roots if int(r["id"]) == rid), None)
        if root is None:
            raise SiftError(E_NOT_FOUND, "no such folder", {"rootId": rid})
        parts = [c for c in (rel or "").split("/") if c not in ("", ".")]
        if any(c == ".." or "\x00" in c for c in parts):
            raise SiftError(E_BAD_REQUEST, "dest.rel may not leave the folder")
        if _link_under(root["path"], parts):
            raise SiftError(E_BAD_REQUEST, "that folder is a link", {"rootId": rid})
        p = os.path.join(root["path"], *parts) if parts else root["path"]
        real_root = os.path.realpath(root["path"])
        real = os.path.realpath(p)
        if real != real_root and not real.startswith(real_root.rstrip("/") + "/"):
            raise SiftError(E_BAD_REQUEST, "dest.rel may not leave the folder", {"rootId": rid})
        return unicodedata.normalize("NFC", p)

    def _trash(self, req: dict) -> list[Op]:
        ids = self._ids(req.get("ids"))
        rows = self.env.file_rows(ids)
        return [self._base_op("trash", fid, rows) for fid in ids]

    def _dedupe(self, req: dict) -> list[Op]:
        keep_id, strategy = req.get("keepId"), req.get("strategy")
        if keep_id is not None:
            if not isinstance(keep_id, int) or isinstance(keep_id, bool):
                raise SiftError(E_BAD_REQUEST, "keepId must be an integer")
            groups = self.env.dupe_groups(keep_id=keep_id)
            if not groups:
                keep = self.env.file_rows([keep_id]).get(keep_id)
                if keep is None:
                    raise SiftError(E_NOT_FOUND, "no such file", {"id": keep_id})
                return []
            plans = [(next(r for r in groups[0] if r["id"] == keep_id), groups[0])]
        elif strategy in ("oldest", "newest", "notDownloads"):
            plans = [(self._pick_keep(g, strategy), g) for g in self.env.dupe_groups()]
        else:
            raise SiftError(E_BAD_REQUEST, "dedupe needs keepId or strategy 'oldest'|'newest'|'notDownloads'")
        ops: list[Op] = []
        n = sum(len(g) - 1 for _, g in plans)
        if n > self.max_ops:
            raise SiftError(E_PLAN_TOO_BIG, f"Sift can change at most {self.max_ops:,} files at once",
                            {"count": n, "max": self.max_ops})
        tags = self.env.tags_of([r["id"] for _, g in plans for r in g])
        for keep, group in plans:
            kst = fsops.lstat(keep["path"])
            keep_info = {"id": keep["id"], "path": keep["path"], "contentHash": keep["content_hash"]}
            keep_tags = {t.casefold() for t in tags.get(keep["id"], [])}
            for r in sorted(group, key=lambda x: (x["best_date"], x["id"])):
                if r["id"] == keep["id"] or self._same_physical(r, keep):
                    continue
                o = Op(seq=0, kind="trash", file_id=r["id"], src=r["path"], size=int(r.get("size") or 0),
                       names_only=bool(r.get("sensitivity")))
                o.pre = {"keep": keep_info}
                if kst is None:
                    self._skip(o, "the file to keep is missing")
                moving = [t for t in tags.get(r["id"], []) if t.casefold() not in keep_tags]
                star = bool(r.get("favorite")) and not bool(keep.get("favorite"))
                o.note = self._union_note(moving, star)
                ops.append(o)
        return ops

    @staticmethod
    def _union_note(tags: list[str], star: bool) -> Optional[str]:
        """'tags home, work and ☆ move to the kept file' (§11.4)."""
        if not tags and not star:
            return None
        if not tags:
            return "\u2606 moves to the kept file"
        items = list(tags) + (["\u2606"] if star else [])
        what = items[0] if len(items) == 1 else ", ".join(items[:-1]) + " and " + items[-1]
        label = "tag" if len(tags) == 1 else "tags"
        return f"{label} {what} {'moves' if len(items) == 1 else 'move'} to the kept file"

    @staticmethod
    def _same_physical(a: dict, b: dict) -> bool:
        return (a.get("inode") is not None and a.get("inode") == b.get("inode")
                and (a.get("root_volume") or None) == (b.get("root_volume") or None))

    @staticmethod
    def _pick_keep(group: list[dict], strategy: str) -> dict:
        by_old = sorted(group, key=lambda r: (r["best_date"], r["id"]))
        if strategy == "oldest":
            return by_old[0]
        if strategy == "newest":
            return sorted(group, key=lambda r: (-r["best_date"], r["id"]))[0]
        for r in by_old:
            if "Downloads" not in r["path"].split("/"):
                return r
        return by_old[0]

    # -------------------------------------------------------------- undo
    def _undo_batch(self, batch_id: Any) -> dict:
        if not isinstance(batch_id, str):
            raise SiftError(E_BAD_REQUEST, "undo needs batchId")
        b = self.env.journal.batch(batch_id)
        if b is None:
            raise SiftError(E_NOT_FOUND, "no such batch", {"batchId": batch_id})
        if self.env.is_running(batch_id):
            raise SiftError(E_CONFLICT, "Sift is still changing these files", {"reason": "batch_running"})
        if b["state"] == "undone":
            raise SiftError(E_BAD_REQUEST, "This was already undone", {"batchId": batch_id})
        if b["state"] not in ("done", "partial", "applying"):
            raise SiftError(E_BAD_REQUEST, "Nothing to undo in this batch", {"batchId": batch_id})
        return b

    def _undo(self, batch: dict) -> list[Op]:
        ops = []
        jops = [j for j in self.env.journal.ops(batch["id"]) if j["state"] == "done" and j["kind"] != "mkdir"]
        rows = self.env.file_rows([j["file_id"] for j in jops if j["file_id"] is not None])
        for j in sorted(jops, key=lambda j: -int(j["seq"])):
            inv = {"rename": "rename", "move": "move", "trash": "restore", "restore": "trash", "newFolder": "removeFolder",
                   "removeFolder": "newFolder"}.get(j["kind"])
            if inv is None or not j["result_path"]:
                continue
            post = dict(j["post"] or {})
            o = Op(seq=0, kind=inv, file_id=j["file_id"], src=j["result_path"], size=int(post.get("size") or 0))
            o.pre = dict(post)
            o.pre["undoOf"] = {"batch": batch["id"], "seq": int(j["seq"])}
            if inv in FOLDER_KINDS:
                if inv == "newFolder":
                    o.folder, o.want = os.path.split(o.src)
                ops.append(o)
                continue
            if inv != "trash":
                o.folder, o.want = os.path.dirname(j["src"]), os.path.basename(j["src"])
            r = rows.get(j["file_id"]) if j["file_id"] is not None else None
            o.names_only = bool(r and r.get("sensitivity"))
            st = fsops.lstat(o.src)
            if st is None and j["kind"] == "trash":
                self._skip(o, say("no longer in the Trash"))
                if r is not None and r["status"] == "trashed" and r["path"] == j["result_path"]:
                    self.purge_ids.append(int(r["id"]))
            elif not fsops.same_identity(st, post, check_mtime=True):
                self._skip(o, "changed since")
                o.note = R_CHANGED
            ops.append(o)
        return ops

    # -------------------------------------------------------------- shared steps
    def _skip(self, o: Op, reason: str) -> Op:
        o.status, o.reason = "skip", reason
        return o

    def _keyf_for(self, folder: str) -> Callable[[str], str]:
        dev = fsops.device_of(folder) or -1
        if dev not in self._keyf:
            self._keyf[dev] = fsops.key_func(fsops.is_case_sensitive(folder))
        return self._keyf[dev]

    def _rename_supported(self, folder: str) -> Optional[bool]:
        dev = fsops.device_of(folder) or -1
        if dev not in self._rename_ok:
            self._rename_ok[dev] = fsops.supports_rename_excl(folder)
        return self._rename_ok[dev]

    def index_names(self, folder: str) -> list[tuple[int, str]]:
        if folder not in self._index_names:
            self._index_names[folder] = self.env.names_in_folder(folder)
        return self._index_names[folder]

    def _preflight_src(self, o: Op) -> None:
        """Plan-time identity of the source (pre = {size, mtime, inode, volumeUuid, quickHash})."""
        st = fsops.lstat(o.src)
        if st is None:
            self._skip(o, "missing")
            return
        if stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode):
            self._skip(o, "folders and links can't be organized yet" if stat.S_ISDIR(st.st_mode) or
                       stat.S_ISLNK(st.st_mode) else "not a regular file")
            return
        from sift import fsutil
        if fsutil.is_dataless(st):
            self._skip(o, say("in iCloud, not downloaded"))
            return
        pre = fsops.ident(st, self.env.volume_uuid(o.src))
        try:
            pre["quickHash"] = fsops.quick_hash(o.src, st.st_size)
        except Exception:  # noqa: BLE001 - unreadable now: still movable, identity is inode+size+mtime
            pre["quickHash"] = None
        o.pre = {**pre, **{k: v for k, v in o.pre.items() if k in ("keep", "undoOf")}}
        o.size = int(st.st_size)

    def _resolve(self, ops: list[Op], keep_seqs: bool = False) -> None:
        """Destinations, conflicts (§11.6 step 3), volumes, Trash support and warnings-relevant flags."""
        assigned: dict[str, set] = {}
        for o in ops:
            if not o.runs or o.kind == "mkdir":
                continue
            if o.kind in FOLDER_KINDS:
                self._resolve_folder(o)
                continue
            if o.kind in ("rename", "move", "trash") and not o.pre.get("undoOf") and not keep_seqs:
                self._preflight_src(o)
                if not o.runs:
                    continue
            if o.kind == "trash":
                if WINDOWS and winnames.ends_badly(o.src):
                    self._skip(o, winnames.R_BIN)
                    continue
                if not self.env.trash.supported(o.src):
                    self._skip(o, say("no Trash on this drive"))
                    o.code = "no_trash"
                continue
            if WINDOWS and o.kind in ("rename", "move") and not o.pre.get("undoOf") and not keep_seqs:
                winnames.fit(o)
            folder, want = o.folder or "", o.want or ""
            if fsops.device_of(o.src) != fsops.device_of(folder):
                self._skip(o, R_DIFFERENT_DRIVE)
                continue
            if self._rename_supported(folder) is False:
                self._skip(o, "this drive doesn't support safe renames")
                continue
            keyf = self._keyf_for(folder)
            src_name = os.path.basename(o.src)
            same_folder = os.path.dirname(o.src) == folder
            if same_folder and unicodedata.normalize("NFC", src_name) == unicodedata.normalize("NFC", want):
                self._skip(o, "already has this name" if o.kind == "rename" else "already there")
                continue
            if folder not in assigned:
                taken = fsops.list_keys(folder, keyf)
                taken |= {keyf(n) for i, n in self.index_names(folder)}
                assigned[folder] = taken
            taken = set(assigned[folder])
            o.case_only = same_folder and keyf(src_name) == keyf(want)
            if o.case_only:
                taken.discard(keyf(src_name))       # only then is the file's own name (and its index row) no conflict
            name = fsops.resolve_conflict(want, taken, keyf)
            if keyf(name) != keyf(want):
                o.case_only = False
                o.status = "renamed"
            assigned[folder].add(keyf(name))
            o.dst = os.path.join(folder, name)

    def _resolve_folder(self, o: Op) -> None:
        if o.kind == "removeFolder":
            why = fsops.folder_problem(o.src, o.pre)
            if why:
                self._skip(o, why)
            return
        if not os.path.isdir(o.folder or ""):
            self._skip(o, "the folder it was in is gone")
        elif self._rename_supported(o.folder) is False:
            self._skip(o, "this drive doesn't support safe renames")
        else:
            name = folders.free_folder_name(o.want, fsops.list_keys(o.folder, naming.name_key))
            o.status = "ok" if name == o.want else "renamed"
            o.dst = os.path.join(o.folder, name)

    def _mkdirs(self, ops: list[Op]) -> list[Op]:
        """Insert one mkdir op per missing destination folder (top-down) before the first op that needs it."""
        out: list[Op] = []
        made: set = set()
        for o in ops:
            if o.runs and o.kind in ("rename", "move", "restore") and o.folder and o.kind != "mkdir":
                missing = []
                p = o.folder
                while p and p != "/" and not os.path.lexists(p) and p not in made:
                    missing.append(p)
                    p = os.path.dirname(p)
                for d in reversed(missing):
                    made.add(d)
                    out.append(Op(seq=0, kind="mkdir", file_id=None, src=d, folder=d))
            out.append(o)
        return out

    def _finish(self, op: str, ops: list[Op], req: dict, *, undo_of: Optional[str] = None, keep_seqs: bool = False,
                title: Optional[str] = None) -> PlanRec:
        if not keep_seqs:
            self._resolve(ops)
            ops = self._mkdirs(ops)
            for i, o in enumerate(ops, 1):
                o.seq = i
        if sum(1 for o in ops if o.kind != "mkdir") > self.max_ops:
            raise SiftError(E_PLAN_TOO_BIG, f"Sift can change at most {self.max_ops:,} files at once",
                            {"count": len(ops), "max": self.max_ops})
        for o in ops:
            o.display_src = display(o.src, self.roots) if o.kind not in ("restore",) else say("Trash")
            if o.kind in ("trash", "removeFolder"):
                o.display_dst = None
            else:
                o.display_dst = display(o.dst or (os.path.join(o.folder, o.want) if o.folder and o.want else None),
                                        self.roots)
            if o.runs and o.kind in ("move", "restore", "rename") and o.dst:
                o.outside_root = is_indexed_dest(o.dst, self.roots, self.sensitive,
                                                 self.env.scan_skips) is None
        files = [o for o in ops if o.kind != "mkdir"]
        run = [o for o in files if o.runs]
        warnings = []

        def warn(code: str, count: int) -> None:
            if count:
                warnings.append({"code": code, "message": MSG[code], "count": count})

        warn("in_cloud", sum(1 for o in run if o.kind in FILE_KINDS and (_in_cloud(o.src) or _in_cloud(o.dst))))
        warn("outside_root", sum(1 for o in run if o.outside_root))
        warn("large", len(run) if len(run) > 1000 else 0)
        warn("names_only", sum(1 for o in run if o.names_only))
        warn("no_trash", sum(1 for o in files if o.code == "no_trash"))
        warn("windows_names", sum(1 for o in run if o.win_note))
        for code, count in self.notes:
            warn(code, count)
        if title is None:
            title = make_title(op, len(run), self.env.journal.batch(undo_of) if undo_of else None)
        h = plan_hash(op, ops)
        from sift.organize.journal import ulid
        return PlanRec(plan_id=ulid(self.now), plan_hash=h, op=op, title=title, ops=ops, warnings=warnings,
                       expires_at=self.now + float(self.env.const("limits.planTtlSec", 1800)), created_at=self.now,
                       undo_of=undo_of, request=dict(req))


def make_title(op: str, n: int, undo_batch: Optional[dict] = None) -> str:
    files = f"{n:,} file" + ("" if n == 1 else "s")
    if op == "rename":
        return f"Rename {files}"
    if op == "move":
        return f"Move {files}"
    if op == "trash":
        return say(f"Move {files} to Trash")
    if op == "dedupe":
        return say(f"Move {n:,} duplicate" + ("" if n == 1 else "s") + " to Trash")
    if op == "undo":
        t = undo_batch["title"] if undo_batch else "the last change"
        return f"Undo \u201c{t}\u201d"
    return f"{op.capitalize()} {files}"
