"""Recovery after a crash in the middle of a batch (docs/SPEC.md §11.8). Owner: P06.

At startup every batch still in state 'applying' is examined. An op in state 'intent' is resolved **by identity,
never by existence alone** (identity = inode + size, plus the volume UUID when both sides know it):
- rename / move / restore: a file at result_path with the plan-time identity and no such file at src → 'done'
  (post_json captured); src still has that identity → back to 'pending'; the case-only temp name has it → the
  rename is finished (temp → result_path, or the next free suffix), else rolled back to src;
- trash with a NULL result_path ("crash between trash and record"): src still has the identity → 'pending';
  otherwise the volume's Trash folders are searched (top level) for the inode → 'done' with that path; not
  found → 'failed' (needs the user; listed in the notice data);
- mkdir: the temp folder ('.<name>.sift-<seq>') is still there → renamed into place ('done', created) or removed
  when somebody else's folder now holds the name; the folder exists → 'done', created only when its inode is the
  journaled one (otherwise somebody else made it and an undo leaves it alone); else 'pending'.
Then the index is brought in line with every 'done' op of the batch (idempotent), and a notice
`organize_interrupted` (data {batchId, done, total}, actions recoverBatch undo / finish / leave) is returned.
"""
from __future__ import annotations

import os
import time
import unicodedata
from typing import Any

from sift import log
from sift.core import folders, naming
from sift.organize import fsops
from sift.organize.executor import Executor
from sift.organize.planner import FOLDER_KINDS, PlanRec, display
from sift.words import say

_LOG = log.get("organize")


def resolve_batch(env: Any, batch: dict) -> dict:
    """Resolve every 'intent' op of an interrupted batch and fix the index for its done ops. Returns counts."""
    j = env.journal
    bid = batch["id"]
    needs_user: list[str] = []
    for op in j.ops(bid):
        if op["state"] != "intent":
            continue
        try:
            state, extra = _resolve_op(env, op)
        except Exception as e:  # noqa: BLE001
            _LOG.error("organize recovery failed for one op: %s", log.exc_summary(e))
            state, extra = "failed", {"error": "E_INTERNAL"}
        j.set_op(bid, op["seq"], state=state, at=time.time(), **extra)
        if state == "failed":
            needs_user.append(op["src"])
    _fix_index(env, batch)
    return {"needsUser": needs_user}


def _ident_matches(env: Any, path: str | None, pre: dict) -> bool:
    if not path:
        return False
    st = fsops.lstat(path)
    return fsops.same_identity(st, pre, env.volume_uuid(path) if st is not None and pre.get("volumeUuid") else None,
                               check_mtime=False)


def _present(env: Any, path: str | None, pre: dict) -> bool:
    """Identity matches AND the exact name is in its folder's listing: on a case-insensitive volume lstat("Photo.jpg")
    also finds "photo.jpg", which would make both ends of a case-only rename look present."""
    if not _ident_matches(env, path, pre):
        return False
    try:
        names = {unicodedata.normalize("NFC", n) for n in os.listdir(os.path.dirname(path))}
    except OSError:                                     # e.g. ~/.Trash can't be listed without Full Disk Access
        return True
    return unicodedata.normalize("NFC", os.path.basename(path)) in names


def _post(env: Any, path: str) -> dict:
    st = fsops.lstat(path)
    return fsops.ident(st, env.volume_uuid(path)) if st is not None else {}


def _resolve_op(env: Any, op: dict) -> tuple[str, dict]:
    kind, src, res, tmp, pre = op["kind"], op["src"], op["result_path"], op["temp_path"], op["pre"] or {}
    if kind == "mkdir":
        return _resolve_mkdir(op)
    if kind == "newFolder":
        return _resolve_new_folder(op)
    if kind == "removeFolder":
        return ("pending", {"result_path": None}) if os.path.lexists(src) else ("done", {"result_path": src})
    if kind == "trash":
        if res and _present(env, res, pre) and not _present(env, src, pre):
            return "done", {"result_path": res, "post": _post(env, res)}
        if _present(env, src, pre):
            return "pending", {"result_path": None}
        inode = pre.get("inode")
        if inode is not None:
            found = fsops.find_inode(env.trash.dirs(src), int(inode), pre.get("size"),
                                     names=(os.path.basename(src),))
            if found:
                return "done", {"result_path": found, "post": _post(env, found)}
        return "failed", {"error": "E_NOT_FOUND"}
    # rename / move / restore
    if res and _present(env, res, pre) and not _present(env, src, pre):
        return "done", {"post": _post(env, res)}
    if _present(env, src, pre):
        return "pending", {}
    if tmp and _present(env, tmp, pre):
        folder = os.path.dirname(res or tmp)
        want = os.path.basename(res) if res else os.path.basename(src)
        keyf = fsops.key_func(fsops.is_case_sensitive(folder))
        taken = fsops.list_keys(folder, keyf)
        for _ in range(100):
            name = fsops.resolve_conflict(want, taken, keyf)
            target = os.path.join(folder, name)
            try:
                fsops.rename_excl(tmp, target)
                return "done", {"result_path": target, "post": _post(env, target)}
            except FileExistsError:
                taken.add(keyf(name))
            except OSError:
                break
        try:
            fsops.rename_excl(tmp, src)
            return "pending", {}
        except OSError:
            return "failed", {"error": "E_IO"}
    return "failed", {"error": "E_NOT_FOUND"}


def _isdir(path: str | None) -> bool:
    return bool(path) and os.path.isdir(path) and not os.path.islink(path)


def _resolve_mkdir(op: dict) -> tuple[str, dict]:
    """The executor makes the folder as temp_path, journals its inode in post_json, then renames it to src.
    `created` is true only when the folder is provably Sift's (the temp folder, or src with the journaled inode),
    so an undo never removes a folder somebody else made."""
    src, tmp, inode = op["src"], op.get("temp_path"), (op.get("post") or {}).get("inode")
    if _isdir(tmp):
        if not os.path.lexists(src):
            try:
                fsops.rename_excl(tmp, src)
                st = fsops.lstat(src)
                return "done", {"result_path": src, "post": {"created": True, "inode": st.st_ino if st else None}}
            except OSError:
                pass
        fsops.rmdir_if_empty(tmp)
        if _isdir(src):
            return "done", {"result_path": src, "post": {"created": False}}
        return ("pending", {"post": None}) if not os.path.lexists(tmp) else ("failed", {"error": "E_IO"})
    if _isdir(src):
        st = fsops.lstat(src)
        mine = inode is not None and st is not None and st.st_ino == int(inode)
        return "done", {"result_path": src, "post": {"created": True, "inode": st.st_ino} if mine else {"created": False}}
    return "pending", {"post": None}


def _resolve_new_folder(op: dict) -> tuple[str, dict]:
    """Finish what the executor began: its temp folder gets a free name. Otherwise only a folder with the journaled inode is
    ours; any other folder of that name was made by somebody else, and the op has not run."""
    res, tmp, inode = op["result_path"] or op["dst"] or op["src"], op.get("temp_path"), (op.get("post") or {}).get("inode")
    if _isdir(tmp):
        st = fsops.lstat(tmp)
        parent = os.path.dirname(tmp)
        taken = fsops.list_keys(parent, naming.name_key)
        final = os.path.join(parent, folders.free_folder_name(os.path.basename(op["dst"] or res), taken))
        try:
            fsops.rename_excl(tmp, final)
            return "done", {"result_path": final, "post": {"created": True, "inode": st.st_ino}}
        except OSError:
            fsops.rmdir_if_empty(tmp)
    elif _isdir(res) and inode is not None and fsops.lstat(res).st_ino == int(inode):
        return "done", {"result_path": res, "post": {"created": True, "inode": int(inode)}}
    return "pending", {"result_path": None, "post": None}


def _fix_index(env: Any, batch: dict) -> None:
    """Every done op of the batch: the index row follows it (no-op when the executor already did that)."""
    plan = PlanRec(plan_id="", plan_hash="", op=batch["op"], title=batch["title"], ops=[], warnings=[],
                   expires_at=0, created_at=float(batch.get("applied_at") or batch["created_at"]),
                   undo_of=batch.get("undo_of"))
    ex = Executor(env, plan, batch["id"])
    ex.fault = None
    for op in env.journal.ops(batch["id"]):
        if op["state"] != "done" or not op["result_path"] or op["kind"] == "mkdir":
            continue
        if op["kind"] in FOLDER_KINDS:
            pass                                        # no row of the index
        elif op["kind"] == "trash":
            ex.index_trashed(op["file_id"], op["src"], op["result_path"], batch["id"], (op["pre"] or {}).get("keep"))
        else:
            ex.index_moved(op["file_id"], op["src"], op["result_path"], op["kind"], batch_started=plan.created_at)
        ref = (op["pre"] or {}).get("undoOf")
        if ref:
            env.journal.set_op(ref["batch"], int(ref["seq"]), state="undone")
    if ex.userdata_changed:
        env.userdata_changed()


def notice_for(env: Any, batch: dict, needs_user: list[str]) -> dict:
    c = env.journal.op_counts(batch["id"])
    done, total = c["done"], c["total"]
    bid = batch["id"]
    roots = env.roots()
    data = {"batchId": bid, "done": done, "total": total, "failed": c["failed"]}
    if needs_user:
        data["needsAttention"] = [display(p, roots) for p in needs_user[:20]]
    msg = f"Sift stopped in the middle of \u201c{batch['title']}\u201d. {done:,} of {total:,} were done."
    if needs_user:
        msg += (f" {len(needs_user):,} could not be found where Sift left them and need a look"
                + say(" (check the Trash)."))
    else:
        msg += " Nothing was lost."
    return {"id": f"organize_interrupted:{bid}", "level": "warn", "code": "organize_interrupted", "message": msg,
            "data": data, "at": time.time(),
            "actions": [{"label": f"Undo the {done:,}", "method": "recoverBatch", "args": [bid, "undo"]},
                        {"label": f"Finish the remaining {max(0, total - done):,}", "method": "recoverBatch",
                         "args": [bid, "finish"]},
                        {"label": "Leave as is", "method": "recoverBatch", "args": [bid, "leave"]}]}
