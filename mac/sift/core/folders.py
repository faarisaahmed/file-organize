"""Folders: the folder view, suggested destinations and auto-sort rules (docs/progress/V2-W4-FOLDERS-ENGINE.md).
Twin: engine/core/folders.js (vectors: folders.json, tools/gen_vectors_folders.py). Pure: SQL texts and decisions, no I/O.

`base` is the path of a folder as files.folder stores it: '/Users/u/Documents/Taxes' on the Mac, '/<folder name>/Taxes' in the
browser. files.folder compares without case (COLLATE NOCASE), so folders whose names differ only in case are one folder here, as
in the `in:` filter.

- Folder view: plan_folder_counts / plan_folder_gone (files per folder of a subtree, from the index on files.folder; the few rows
  that are not live are counted apart, so no row of `files` is read for the others) -> folder_view.
- Suggested destinations: similar_features (what the chosen files have in common) -> plan_similar (where files like them are) ->
  rank_destinations.
- Auto-sort rules: valid_rules -> plan_rule (one SELECT per rule) -> pick_moves (first rule wins; code projects stay whole).
  They only choose files and folders: the organize planner makes the preview, the executor moves the files.
"""
from __future__ import annotations

import re
import unicodedata
from typing import Any, Optional

from sift.core import naming, plan
from sift.core import shared as _shared
from sift.core.categories import BITS

LIVE = "('ok', 'offline')"
DAY_S = 86400
_RUNS = re.compile(r"[0-9]+|[^0-9]+")
_SAFE_QUERY = re.compile(r"[\w.\-/]+")

# A unary + keeps SQLite off an index: the more selective one is meant (files_status, files_cats, file_tags, files_kind_date),
# not a walk over a whole added folder. GROUP BY draws SQLite to an index as well, hence the + there.

# ------------------------------------------------------------------------------------------------- names


def natural_key(name: str) -> list:
    """Sort key of a folder name as Finder orders it: without case, runs of digits by their value ('Week 2' < 'Week 10')."""
    out: list = []
    for run in _RUNS.findall(naming.name_key(name)):
        if run[0] in "0123456789":
            n = run.lstrip("0")
            out.append((0, len(n), n))
        else:
            out.append((1, 0, run))
    return out


def clean_folder_name(name: Any, windows: bool = False) -> str:
    """A folder name the user typed, cleaned like a file name but without an extension ('Dr. Smith' stays). '' when nothing
    usable is left."""
    s = naming._clean(name if isinstance(name, str) else "", windows)
    s = s[:naming.MAX_STEM_CP].rstrip()
    while s and len(s.encode("utf-8")) > naming.MAX_BYTES:
        s = s[:-1].rstrip()
    if windows and s:
        s = naming.windows_name(s) if naming._win_ends(s) else ""
    return s


def free_folder_name(name: str, taken_keys: Any) -> str:
    """name, or 'name (2)', 'name (3)' ... whose name_key is not taken (a folder has no extension to keep at the end)."""
    out, n = name, 2
    while naming.name_key(out) in taken_keys:
        out = f"{name} ({n})"
        n += 1
    return out


def clean_rel(rel: Any) -> Optional[str]:
    """'a//b/' -> 'a/b' (NFC). None when it is not a path inside the folder ('..', NUL, not a string)."""
    if rel is None:
        return ""
    if not isinstance(rel, str) or "\x00" in rel:
        return None
    parts = [p for p in unicodedata.normalize("NFC", rel).split("/") if p not in ("", ".")]
    return None if ".." in parts else "/".join(parts)


def join_base(base: str, rel: str) -> str:
    return f"{base}/{rel}" if rel else base


def rel_of(folder: str, base: str) -> Optional[str]:
    """The path of `folder` below `base` ('' for base itself), None when it is not in it."""
    a, b = naming.name_key(folder), naming.name_key(base)
    if a == b:
        return ""
    return folder[len(base) + 1:] if a.startswith(b + "/") else None


def folder_query(base: str) -> str:
    """The search text that keeps a search inside this folder."""
    return f"in:{base}" if _SAFE_QUERY.fullmatch(base) else quoted_in(base)


def quoted_in(folder: str) -> str:
    """`in:"…"` for a folder's name or path; a quote in it is doubled (§8.1)."""
    return 'in:"' + folder.replace('"', '""') + '"'


# ------------------------------------------------------------------------------------------------- folder view

def _span(base: str) -> list:
    """Every folder below base: base + '/' <= folder < base + '0' ('0' is the character after '/')."""
    return [base + "/", base + "0"]


def plan_folder_counts(base: str) -> tuple[str, list]:
    """Rows {folder, n} of base and every folder below it that holds files (rows of any status)."""
    return ("SELECT f.folder AS folder, count(*) AS n FROM files f WHERE f.folder = ? GROUP BY f.folder UNION ALL "
            "SELECT f.folder, count(*) FROM files f WHERE f.folder > ? AND f.folder < ? GROUP BY f.folder", [base, *_span(base)])


def plan_folder_gone(base: str) -> tuple[str, list]:
    """The same for the rows that are not live (missing, trashed): few, and found through the index on status."""
    return ("SELECT f.folder AS folder, count(*) AS n FROM files f WHERE f.status <> 'ok' AND f.status <> 'offline' AND "
            "(+f.folder = ? OR (+f.folder > ? AND +f.folder < ?)) GROUP BY +f.folder", [base, *_span(base)])


def folder_view(base: str, rows: list, gone: list, disk: Optional[list] = None, projects: Optional[dict] = None) -> dict:
    """{files, total, folders: [{name, files, total, hasFolders, project}]}: files directly in base, files in it and below, and its
    direct subfolders in natural order. `disk`: the names of the folders on the disk (None: not read), so that folders without a
    file Sift knows are there too (hasFolders None = not known). `projects`: {folder name: kind} of the code projects here."""
    less = {}
    for r in gone:
        k = naming.name_key(r["folder"])
        less[k] = less.get(k, 0) + int(r["n"])
    files = total = 0
    subs: dict[str, dict] = {}
    for r in rows:
        n = int(r["n"]) - less.get(naming.name_key(r["folder"]), 0)
        rel = rel_of(r["folder"], base)
        if n <= 0 or rel is None:
            continue
        total += n
        if rel == "":
            files += n
            continue
        head, _, rest = rel.partition("/")
        s = subs.setdefault(naming.name_key(head), {"name": head, "files": 0, "total": 0, "hasFolders": False})
        s["total"] += n
        if rest:
            s["hasFolders"] = True
        else:
            s["files"] += n
    for name in disk or []:
        subs.setdefault(naming.name_key(name), {"name": name, "files": 0, "total": 0, "hasFolders": None})
    kinds = {naming.name_key(k): v for k, v in (projects or {}).items()}
    out = [dict(s, project=kinds.get(k)) for k, s in subs.items()]
    out.sort(key=lambda s: (natural_key(s["name"]), s["name"]))
    return {"files": files, "total": total, "folders": out}


def _in_folder(base: str, deep: bool) -> tuple[str, list]:
    if deep:
        return "(f.folder = ? OR (f.folder > ? AND f.folder < ?))", [base, *_span(base)]
    return "f.folder = ?", [base]


def plan_folder_total(base: str, deep: bool = False) -> tuple[str, list]:
    w, p = _in_folder(base, deep)
    return f"SELECT count(*) AS n FROM files f WHERE {w} AND f.status IN {LIVE}", p


def plan_folder_files(base: str, sort: str = "name", limit: int = 100, offset: int = 0, deep: bool = False) -> tuple[str, list]:
    """One page of the live files directly in base (deep: in every folder below as well): ids in the order of the search's
    sort values; any other value is 'name'."""
    w, p = _in_folder(base, deep)
    order = plan.ORDERS.get(sort) or plan.ORDERS["name"]
    return (f"SELECT f.id FROM files f WHERE {w} AND f.status IN {LIVE} ORDER BY {order} LIMIT ? OFFSET ?",
            [*p, int(limit), int(offset)])


# ------------------------------------------------------------------------------------------------- suggested destinations

WEIGHTS = {"tag": 4.0, "name": 3.0, "category": 2.0, "type": 1.0}
SCAN_ROWS = 5000                 # at most this many (newest) files per signal: a hint needs no more
CANDIDATES = 40                  # folders kept per signal
MAX_WORDS = 6
MIN_SCORE = 0.3
TRANSIT = frozenset({"downloads", "desktop", "tmp", "temp", "inbox", "untitled folder", "new folder", "_sift trash", ".trash"})
STOP_WORDS = frozenset((
    "about after again also copy draft file files final from have image into last more note notes only other over photo picture "
    "scan scanned screen screenshot shot that their then there this untitled version video voice what when with your recording "
    "document documents page pages januar january february march april june july august september october november december "
    "monday tuesday wednesday thursday friday saturday sunday iphone samsung apple whatsapp signal telegram").split())
CATEGORY_WORDS = {"screenshot": "screenshots", "photo": "photos", "scan": "scans", "receipt": "receipts",
                  "recording": "recordings", "music": "music", "screen-recording": "screen recordings"}


def words_of(text: Optional[str]) -> list[str]:
    """Words of at least four letters, folded, that say something about a file ('Invoice_ACME-0231' -> invoice, acme)."""
    out: list[str] = []
    cur = ""
    for ch in naming.name_key(text or "") + " ":
        if ch.isalpha():
            cur += ch
            continue
        if len(cur) >= 4 and cur not in STOP_WORDS and cur not in out:
            out.append(cur)
        cur = ""
    return out


def _top(counts: dict, need: float, most: int) -> list:
    """Keys by count (ties by name) that at least `need` files have."""
    return [k for k, n in sorted(counts.items(), key=lambda kv: (-kv[1], kv[0])) if n >= need][:most]


def similar_features(files: list, tags: list) -> dict:
    """files: the chosen rows {name, smart_title, ext, cats}; tags: per file, its tag names. What a third of them share (all of
    them, for one file)."""
    need = max(1.0, len(files) / 3)
    ct: dict = {}
    cw: dict = {}
    ce: dict = {}
    cc: dict = {}
    for f, names in zip(files, tags):
        for t in names:
            ct[t] = ct.get(t, 0) + 1
        for w in dict.fromkeys(words_of(naming.split_name(f.get("name") or "")[0]) + words_of(f.get("smart_title"))):
            cw[w] = cw.get(w, 0) + 1
        if f.get("ext"):
            ce[f["ext"]] = ce.get(f["ext"], 0) + 1
        for c, bit in BITS.items():
            if int(f.get("cats") or 0) & bit:
                cc[c] = cc.get(c, 0) + 1
    return {"tags": _top(ct, need, 5), "words": _top(cw, need, MAX_WORDS), "exts": _top(ce, need, 3), "cats": _top(cc, need, 2)}


def _group(inner: str, params: list, ids: list, root_ids: list) -> tuple[str, list]:
    where = f"f.status = 'ok' AND +f.root_id IN ({plan._qs(len(root_ids))}) AND f.id NOT IN ({plan._qs(len(ids))})"
    return (f"SELECT root_id, min(folder) AS folder, count(*) AS n FROM (SELECT f.root_id, f.folder FROM {inner} AND {where} "
            f"ORDER BY f.id DESC LIMIT {SCAN_ROWS}) GROUP BY root_id, folder ORDER BY n DESC, folder LIMIT {CANDIDATES}",
            [*params, *root_ids, *ids])


def plan_similar(feat: dict, ids: list, root_ids: list) -> list:
    """-> [[signal, sql, params]]: rows {root_id, folder, n}, the folders with the most files that share it."""
    out: list = []
    if not root_ids:
        return out
    if feat["tags"]:
        out.append(["tag", *_group("files f WHERE f.id IN (SELECT ft.file_id FROM file_tags ft JOIN tags t ON t.id = ft.tag_id "
                                   f"WHERE t.name IN ({plan._qs(len(feat['tags']))}))", list(feat["tags"]), ids, root_ids)])
    if feat["words"]:
        expr = "{name title} : (" + " OR ".join(f'"{w}"' for w in feat["words"]) + ")"
        out.append(["name", *_group("fts_docs CROSS JOIN files f ON f.id = fts_docs.rowid WHERE fts_docs MATCH ?", [expr],
                                    ids, root_ids)])
    if feat["cats"]:
        mask = sum(BITS[c] for c in feat["cats"])
        out.append(["category", *_group("files f WHERE f.id IN (SELECT c.id FROM files c WHERE c.cats <> 0 AND c.cats & ? <> 0)",
                                        [mask], ids, root_ids)])
    if feat["exts"]:
        out.append(["type", *_group(f"files f WHERE f.ext IN ({plan._qs(len(feat['exts']))})", list(feat["exts"]), ids, root_ids)])
    return out


def plan_totals(folders: list) -> tuple[str, list]:
    """Rows {folder, n}: files directly in each of these folders."""
    return (f"SELECT min(f.folder) AS folder, count(*) AS n FROM files f WHERE f.folder IN ({plan._qs(len(folders))}) "
            f"AND f.status = 'ok' GROUP BY f.folder", list(folders))


def _n(n: int, one: str, many: str) -> str:
    return f"{n:,} {one if n == 1 else many}"


def _reason(signal: str, n: int, feat: dict) -> str:
    if signal == "tag":
        tags = feat["tags"]
        return _n(n, "file", "files") + (f" tagged \u201c{tags[0]}\u201d" if len(tags) == 1 else " with the same tags") + " here"
    if signal == "name":
        return _n(n, "file with a similar name", "files with similar names") + " here"
    if signal == "category":
        c = feat["cats"][0]
        return (_n(n, c.replace("-", " "), CATEGORY_WORDS[c]) if len(feat["cats"]) == 1 and c != "music"
                else _n(n, "similar file", "similar files")) + " here"
    return (_n(n, f"{feat['exts'][0].upper()} file", f"{feat['exts'][0].upper()} files") if len(feat["exts"]) == 1
            else _n(n, "file of this type", "files of these types")) + " here"


def in_project(rel: str, roots: Any) -> bool:
    """Is the folder `rel` a code project or inside one? roots: name_keys of the project folders ('' = everything)."""
    if "" in roots:
        return True
    p = naming.name_key(rel)
    while p:
        if p in roots:
            return True
        p = p.rpartition("/")[0]
    return False


def rank_destinations(feat: dict, found: list, totals: list, ctx: dict, limit: int = 5) -> list:
    """found: [[signal, rows]] of plan_similar; totals: rows of plan_totals; ctx: {bases: {root id: base}, from: [folders the
    chosen files are in], projects: {root id: [project folders]}, inProject: some chosen file is in a project}.
    A folder is as good as the part of its files that are like the chosen ones, a little better with more of them. Folders where
    files only pass through (Downloads, Desktop, the added folder itself) come last, folders inside code projects do not come at
    all unless the files are from one. -> [{rootId, rel, files, count, why, reason, score}], best first."""
    bases = {str(k): v for k, v in ctx["bases"].items()}
    total = {naming.name_key(r["folder"]): int(r["n"]) for r in totals}
    here = {naming.name_key(f) for f in ctx.get("from") or []}
    proj = {str(k): {naming.name_key(p) for p in v} for k, v in (ctx.get("projects") or {}).items()}
    cand: dict[str, dict] = {}
    for signal, rows in found:
        for r in rows:
            key = naming.name_key(r["folder"])
            c = cand.setdefault(key, {"folder": r["folder"], "root": str(r["root_id"]), "by": {}})
            c["by"][signal] = c["by"].get(signal, 0) + int(r["n"])
    out = []
    for key, c in cand.items():
        base = bases.get(c["root"])
        rel = rel_of(c["folder"], base) if base is not None else None
        if rel is None or (len(here) == 1 and key in here):
            continue
        if not ctx.get("inProject") and in_project(rel, proj.get(c["root"], set())):
            continue
        parts = naming.name_key(rel).split("/")
        if parts[0] == "_sift trash":
            continue
        n_all = max(total.get(key, 0), max(c["by"].values()))
        score, why, best = 0.0, "", -1.0
        for signal, n in c["by"].items():
            s = WEIGHTS[signal] * (n / n_all) * (n / (n + 2))
            score += s
            if s > best:
                best, why = s, signal
        if set(words_of(parts[-1])) & {w for t in [*feat["words"], *feat["tags"], *(CATEGORY_WORDS[x] for x in feat["cats"])]
                                       for w in words_of(t)}:
            score += 1.5
        if not rel or parts[-1] in TRANSIT or parts[0] in TRANSIT:
            score *= 0.25
        score = round(score, 6)
        if score < MIN_SCORE:
            continue
        out.append({"rootId": int(c["root"]), "rel": rel, "files": n_all, "count": c["by"][why], "why": why,
                    "reason": _reason(why, c["by"][why], feat), "score": score})
    out.sort(key=lambda d: (-d["score"], -d["files"], d["rel"], d["rootId"]))
    return out[:limit]


# ------------------------------------------------------------------------------------------------- auto-sort rules

MAX_RULES = 50
MAX_AGE_DAYS = 36500
KIND_GROUPS = ("photos", "videos", "audio", "documents", "code", "archives", "other")       # the groups of filetypes.json
TEMPLATES = (None, "{yyyy}", "{yyyy}/{mm}")
_RULE_KEYS = {"id", "name", "enabled", "match", "from", "dest", "template"}
_MATCH_KEYS = {"kinds", "tags", "olderThanDays", "project"}
_RULE_ID = re.compile(r"[A-Za-z0-9_-]{1,40}")


def _text(v: Any, most: int) -> bool:
    return isinstance(v, str) and 0 < len(v) <= most and bool(v.strip()) and "\x00" not in v


def _texts(v: Any, most: int, length: int) -> bool:
    return isinstance(v, list) and 0 < len(v) <= most and all(_text(x, length) for x in v)


def _int(v: Any) -> bool:
    return isinstance(v, int) and not isinstance(v, bool)


def _place(v: Any) -> bool:
    return (isinstance(v, dict) and set(v) <= {"rootId", "rel"} and _int(v.get("rootId")) and v["rootId"] > 0
            and isinstance(v.get("rel", ""), str) and len(v.get("rel", "")) <= 4096 and clean_rel(v.get("rel", "")) is not None)


def rule_problem(r: Any) -> Optional[str]:
    """What is wrong with one rule, in words, or None. Rule: {id, name, enabled, match: {kinds?, tags?, olderThanDays?, project?},
    from?: {rootId, rel} | null, dest: {rootId, rel}, template?: '{yyyy}' | '{yyyy}/{mm}' | null}."""
    if not isinstance(r, dict) or not set(r) <= _RULE_KEYS:
        return "a rule is {id, name, enabled, match, from, dest, template}"
    if not isinstance(r.get("id"), str) or not _RULE_ID.fullmatch(r["id"]):
        return "a rule needs an id"
    if not isinstance(r.get("name"), str) or len(r["name"]) > 80:
        return "a rule needs a name of at most 80 characters"
    if not isinstance(r.get("enabled"), bool):
        return "enabled must be true or false"
    m = r.get("match")
    if not isinstance(m, dict) or not set(m) <= _MATCH_KEYS or not m:
        return "a rule needs something to match: kinds, tags, olderThanDays or project"
    if "kinds" in m and not (_texts(m["kinds"], 20, 40) and all(k in KIND_GROUPS for k in m["kinds"])):
        return "unknown file type"
    if "tags" in m and not _texts(m["tags"], 20, 40):
        return "tags must be a list of tag names"
    if "olderThanDays" in m and not (_int(m["olderThanDays"]) and 1 <= m["olderThanDays"] <= MAX_AGE_DAYS):
        return "olderThanDays must be a number of days"
    if "project" in m and not _text(m["project"], 255):
        return "project must be the name of a code project"
    if r.get("from") is not None and not _place(r["from"]):
        return "from must be {rootId, rel}"
    if not _place(r.get("dest")):
        return "dest must be {rootId, rel}"
    if r.get("template") not in TEMPLATES:
        return "template must be '{yyyy}', '{yyyy}/{mm}' or null"
    if not clean_rel(r["dest"].get("rel", "")) and r.get("template") is None:
        return "choose a folder to move the files to"
    if (naming.name_key(clean_rel(r["dest"].get("rel", "")) or "").split("/")[0]) == "_sift trash":
        return "files can't be sorted into _Sift Trash"
    return None


def valid_rules(v: Any) -> bool:
    """The value of the setting organize.rules: at most 50 good rules with different ids."""
    return (isinstance(v, list) and len(v) <= MAX_RULES and all(rule_problem(r) is None for r in v)
            and len({r["id"] for r in v}) == len(v))


def rule_source(rule: dict) -> dict:
    """{rootId, rel} of the folder a rule looks in: `from`, else the whole added folder its destination is in."""
    src = rule.get("from")
    if src is None:
        return {"rootId": rule["dest"]["rootId"], "rel": ""}
    return {"rootId": src["rootId"], "rel": clean_rel(src.get("rel", "")) or ""}


def plan_rule(rule: dict, base: str, now: float, shared: Optional[dict] = None) -> tuple[str, list]:
    """The files a rule is about, oldest first: rows {id, root_id, folder, kind}. base: the folder of rule_source. Files Sift keeps
    private, and files that are not there now, are never in it."""
    m = rule["match"]
    src = rule_source(rule)
    where = ["+f.root_id = ?", "f.status = 'ok'", "f.sensitivity <> 1", "f.kind NOT IN ('app', 'folder')"]
    params: list = [src["rootId"]]
    if src["rel"]:
        w, p = _in_folder(base, True)
        where.append(w)
        params += p
    if m.get("kinds"):
        groups = _shared.get(shared)["filetypes"]["groups"]
        kinds = [k for g in m["kinds"] for k in groups[g]["kinds"]]
        where.append(f"f.kind IN ({plan._qs(len(kinds))})")
        params += kinds
    if m.get("tags"):
        where.append("f.id IN (SELECT ft.file_id FROM file_tags ft JOIN tags t ON t.id = ft.tag_id "
                     f"WHERE t.name IN ({plan._qs(len(m['tags']))}))")
        params += m["tags"]
    if m.get("olderThanDays"):
        where.append("f.best_date < ?")
        params.append(now - m["olderThanDays"] * DAY_S)
    if m.get("project"):
        where.append("f.kind NOT IN ('code', 'data')")          # the code of a project stays where it is
    return (f"SELECT f.id, f.root_id, f.folder, f.kind FROM files f WHERE {' AND '.join(where)} ORDER BY f.best_date, f.id", params)


def _below(key: str, dest: str) -> bool:
    return key.startswith(dest + "/") if dest else bool(key)


def _settled(key: str, dest: str, template: Optional[str]) -> bool:
    """Is a file in folder `key` where the rule wants it? With a template the files right in the destination still go into their
    year; what is in any folder below the destination stays."""
    return _below(key, dest) or (key == dest and not template)


def pick_moves(rules: list, rows: list, bases: dict, projects: dict, limit: int) -> dict:
    """Which file goes where. rules in order with their rows (plan_rule); bases: {root id: base}; projects: {root id: [{root,
    name}]}. The first rule that is about a file decides, also when the file already is where that rule wants it: in the
    destination, or in a folder below it (a folder the user made there is left alone). Files inside a code project are only
    taken by a rule that names the project. -> {moves: [{id, rule, rootId, rel, template}], more: files past `limit`,
    settled: files already in place}."""
    bases = {str(k): v for k, v in bases.items()}
    roots = {str(k): {naming.name_key(p["root"]) for p in v} for k, v in projects.items()}
    seen: set = set()
    moves: list = []
    more = settled = 0
    for rule, found in zip(rules, rows):
        want = rule["match"].get("project")
        rel = clean_rel(rule["dest"].get("rel", "")) or ""
        dest_root = rule["dest"]["rootId"]
        dest_key = naming.name_key(rel)
        # a rule that empties a folder below its destination ("Documents/Inbox" -> "Documents") moves all it finds there
        src = rule_source(rule)
        out_of = src["rootId"] == dest_root and _below(naming.name_key(src["rel"]), dest_key)
        named: dict = {}
        if want:
            named = {k: {naming.name_key(p["root"]) for p in v if naming.name_key(p["name"]) == naming.name_key(want)}
                     for k, v in ((str(k), v) for k, v in projects.items())}
        for r in found:
            fid, rid = int(r["id"]), str(r["root_id"])
            if fid in seen or rid not in bases:
                continue
            at = rel_of(r["folder"], bases[rid])
            if at is None or in_project(at, named.get(rid, set()) if want else roots.get(rid, set())) != bool(want):
                continue
            seen.add(fid)
            if rid == str(dest_root) and not out_of and _settled(naming.name_key(at), dest_key, rule.get("template")):
                settled += 1
                continue
            if len(moves) >= limit:
                more += 1
                continue
            moves.append({"id": fid, "rule": rule["id"], "rootId": dest_root, "rel": rel, "template": rule.get("template")})
    return {"moves": moves, "more": more, "settled": settled}
