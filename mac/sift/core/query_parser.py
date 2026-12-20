"""Sift query language -> safe SQL + FTS5 MATCH (docs/SPEC.md §8.1). Source of truth for engine/core/query.js.

Lifted from docs/spikes/search/query_parser.py (43 tests) and extended with the §8.1 deltas: the ten FTS columns
of §5.1, `looks:`/`meta:` fields, `tag:` always a filter, filetypes.json groups/typeAliases, languages.json
aliases, best_date / mtime date filters, the is:/has: additions, Chip objects with code-point spans,
`namesMatch`, `sortHint`, `scope`, and the default `f.status IN ('ok', 'offline')`.

SAFETY MODEL (unchanged from the spike)
  * User text never reaches SQL: every value is a bound parameter.
  * User text never reaches FTS5 syntax: each term is emitted as a "double-quoted string" with embedded quotes
    doubled; only this module emits AND/OR/NOT/NEAR, parentheses, '*' and {column}: filters, and column names
    come from a whitelist.
  * Terms with no letter/digit tokenise to nothing in FTS5 and are dropped with a warning.
  * Nothing ever raises.

API
    pq = parse('invoice -draft type:pdf last week', now)     -> ParsedQuery
    cq = compile_query(pq)                                   -> CompiledQuery; cq.to_json()
    build(q, now=..., **kw)                                  -> parse + compile
"""
from __future__ import annotations

import re
import time
import unicodedata
from dataclasses import dataclass, field
from typing import Any, Optional, Union

from sift.core import dates as _dates
from sift.core import lang as _lang
from sift.core import shared as _shared

# --------------------------------------------------------------------------- vocabulary

FTS_TABLE = "fts_docs"
FTS_COLUMNS = ("name", "title", "tags", "labels", "path", "symbols", "meta", "content", "ocr", "transcript")

# user-facing field prefix -> FTS5 column(s)
FIELD_ALIASES: dict[str, tuple[str, ...]] = {
    "name": ("name",), "filename": ("name",), "file": ("name",),
    "title": ("title",),
    "content": ("content",), "body": ("content",), "text": ("content", "ocr"),
    "ocr": ("ocr",), "seen": ("ocr",),
    "transcript": ("transcript",), "said": ("transcript",), "spoken": ("transcript",), "heard": ("transcript",),
    "path": ("path",), "folder": ("path",),
    "symbol": ("symbols",), "sym": ("symbols",), "def": ("symbols",),
    "tags": ("tags",), "looks": ("labels",), "meta": ("meta",),
}
# field prefix -> scope group (§8.1 delta 12)
SCOPE_GROUPS: dict[str, str] = {
    "name": "name", "filename": "name", "file": "name",
    "content": "content", "body": "content",
    "ocr": "ocr", "seen": "ocr",
    "said": "transcript", "transcript": "transcript", "spoken": "transcript", "heard": "transcript",
    "symbol": "symbols", "sym": "symbols", "def": "symbols",
}
FILTER_KEYS = ("type", "kind", "ext", "lang", "language", "tag", "label", "in", "before", "after", "date",
               "modified", "on", "size", "has", "is")
SIZE_UNITS = {"": 1, "b": 1, "k": 10**3, "kb": 10**3, "m": 10**6, "mb": 10**6, "g": 10**9, "gb": 10**9,
              "t": 10**12, "tb": 10**12}          # decimal, like Finder
KIND_LABELS = {
    "document": "Documents", "spreadsheet": "Spreadsheets", "presentation": "Presentations", "pdf": "PDFs",
    "image": "Images", "video": "Videos", "audio": "Audio", "code": "Code", "text": "Text files",
    "data": "Data files", "archive": "Archives", "ebook": "Ebooks", "email": "Emails", "font": "Fonts",
    "design": "Designs", "app": "Apps", "folder": "Folders", "other": "Other files",
}
CATEGORY_BITS = {"screenshot": 1, "photo": 2, "scan": 4, "receipt": 8, "recording": 16, "music": 32,
                 "screen-recording": 64}
CATEGORY_LABELS = {"screenshot": "Screenshots", "photo": "Photos", "scan": "Scans & documents", "receipt": "Receipts",
                   "recording": "Recordings", "music": "Music", "screen-recording": "Screen recordings"}
IS_ALIASES = {"dup": "duplicate", "dupe": "duplicate", "dupes": "duplicate", "duplicates": "duplicate",
              "starred": "favorite", "star": "favorite", "favourite": "favorite", "fav": "favorite",
              "favorites": "favorite", "screenshots": "screenshot", "photos": "photo", "scans": "scan",
              "receipts": "receipt", "recordings": "recording", "screen-recordings": "screen-recording",
              "screenrecording": "screen-recording"}
IS_SQL = {
    "favorite": "f.favorite = 1",
    "duplicate": ("f.content_hash IN (SELECT content_hash FROM files WHERE content_hash IS NOT NULL AND "
                  "status = 'ok' GROUP BY content_hash HAVING COUNT(DISTINCT CASE WHEN inode IS NULL THEN "
                  "'i' || id ELSE root_id || ':' || inode END) > 1)"),
    "untagged": "NOT EXISTS (SELECT 1 FROM file_tags ft WHERE ft.file_id = f.id)",
    "tagged": "EXISTS (SELECT 1 FROM file_tags ft WHERE ft.file_id = f.id)",
    "missing": "f.status = 'missing'",
    "unnamed": "f.junk_name = 1",
    "unreadable": "f.error IS NOT NULL AND f.error <> 'E_DATALESS'",
    "private": "f.sensitivity = 1",
}
IS_LABELS = {"favorite": "Starred", "duplicate": "Duplicates", "untagged": "Untagged", "tagged": "Tagged",
             "missing": "Missing", "unnamed": "Badly named", "unreadable": "Couldn't read", "private": "Private",
             **CATEGORY_LABELS}
HAS_SQL = {
    "text": "(f.has_text = 1 OR f.has_ocr = 1)", "ocr": "f.has_ocr = 1", "speech": "f.has_speech = 1",
    "tags": "EXISTS (SELECT 1 FROM file_tags ft WHERE ft.file_id = f.id)", "gps": "f.gps = 1",
}
HAS_ALIASES = {"transcript": "speech", "audio": "speech", "tag": "tags", "location": "gps"}
HAS_LABELS = {"text": "Has text", "ocr": "Has text in images", "speech": "Has speech", "tags": "Has tags",
              "gps": "Has location"}
STATUS_DEFAULT = "f.status IN ('ok', 'offline')"

_QUOTES = str.maketrans({"\u201c": '"', "\u201d": '"', "\u201e": '"', "\u00ab": '"', "\u00bb": '"',
                         "\u2018": "'", "\u2019": "'"})   # macOS "smart quotes" (same length: spans stay valid)
MAX_QUERY_CHARS = 2000
MAX_TERMS = 64
DEFAULT_NEAR = 10
MIN_PREFIX = 3
_NEAR_RE = re.compile(r"NEAR(?:/(\d{1,3}))?")
_OPERATOR_WORDS = {"OR", "|", "||", "AND", "&&", "&", "NOT"}
_UNITS = ("day", "days", "week", "weeks", "month", "months", "year", "years")

# --------------------------------------------------------------------------- AST


@dataclass
class Term:
    text: str
    phrase: bool = False
    prefix: bool = False
    columns: Optional[tuple] = None
    near: Optional[int] = None
    group: Optional[str] = None      # scope group of the field prefix, or None
    fieldkey: Optional[str] = None   # the typed field prefix ('said'), or None


@dataclass
class Filter:
    key: str            # chip key
    sql: str
    params: list
    chip: dict


@dataclass
class Not:
    child: "Node"


@dataclass
class And:
    children: list


@dataclass
class Or:
    children: list


Node = Union[Term, Filter, Not, And, Or]


@dataclass
class ParsedQuery:
    tree: Optional[Node]
    warnings: list = field(default_factory=list)
    chips: list = field(default_factory=list)
    terms: list = field(default_factory=list)       # positive Term objects
    short: list = field(default_factory=list)       # dropped 1-2 letter prefix terms (names-only search)
    has_missing: bool = False
    q: str = ""                                     # the (cleaned) query text


@dataclass
class CompiledQuery:
    match: Optional[str]
    where: str
    params: list
    names_match: Optional[str]
    names_prefix: Optional[str]
    warnings: list
    chips: list
    terms: list
    sort_hint: str
    scope: Optional[str]
    plain_terms: list = field(default_factory=list)   # positive top-level plain words (fuzzy, exact-name boost)
    q: str = ""
    # §8.3 step 1: the plain_terms that are neither phrases nor prefixes (spell-correction input; not in to_json)
    fuzzy_terms: list = field(default_factory=list)

    def to_json(self) -> dict[str, Any]:
        # SPEC-GAP: §6.8 lists nine keys; `namesPrefix` (the dropped 1-2 letter prefix that plan_names matches
        # with LIKE on doc_text.name, §8.2 step 1) is added so the names tier is fully described by the
        # compiled query in both engines.
        return {"match": self.match, "where": self.where, "params": list(self.params),
                "namesMatch": self.names_match, "namesPrefix": self.names_prefix, "warnings": list(self.warnings),
                "chips": [dict(c) for c in self.chips], "terms": list(self.terms), "sortHint": self.sort_hint,
                "scope": self.scope}

# --------------------------------------------------------------------------- lexer
# token = (kind, value, extra, start, end); kinds: word, phrase, lparen, rparen, neg

_WORD_END = set(' \t\r\n()"')


def _is_space(c: str) -> bool:
    return c in " \t\r\n\f\v" or (c.isspace())


def _lex_tag_value(q: str, i: int) -> tuple[list[str], int]:
    """tag: values: comma-separated items, each a "quoted string" ("" escapes a quote) or a bare run of any
    characters up to whitespace or a comma. Returns (items, end index)."""
    n = len(q)
    items: list[str] = []
    while i < n:
        if q[i] == '"':
            j = i + 1
            buf = []
            while j < n:
                if q[j] == '"':
                    if j + 1 < n and q[j + 1] == '"':
                        buf.append('"')
                        j += 2
                        continue
                    j += 1
                    break
                buf.append(q[j])
                j += 1
            items.append("".join(buf))
            i = j
        else:
            j = i
            while j < n and not _is_space(q[j]) and q[j] != ",":
                j += 1
            if j > i:
                items.append(q[i:j])
            i = j
        if i < n and q[i] == ",":
            i += 1
            continue
        break
    return items, i


def _lex(q: str, typing: bool = False) -> list:
    toks: list = []
    i, n = 0, len(q)
    while i < n:
        c = q[i]
        if _is_space(c):
            i += 1
        elif c == "(":
            toks.append(("lparen", "(", None, i, i + 1)); i += 1
        elif c == ")":
            toks.append(("rparen", ")", None, i, i + 1)); i += 1
        elif c == "-" and i + 1 < n and not _is_space(q[i + 1]) and q[i + 1] != ")" and (
                i == 0 or _is_space(q[i - 1]) or q[i - 1] == "("):
            toks.append(("neg", "-", None, i, i + 1)); i += 1
        elif c == '"':
            start = i
            j = q.find('"', i + 1)
            star, near = False, None
            if j == -1:
                if not typing:
                    i += 1
                    continue
                j, star = n, True
            text = q[i + 1:j]
            i = min(j + 1, n)
            m = re.match(r"~(\d{1,3})", q[i:])
            if m:
                near = int(m.group(1)); i += m.end()
            elif i < n and q[i] == "*":
                star = True; i += 1
            toks.append(("phrase", text, {"near": near, "prefix": star}, start, i))
        else:
            start = i
            m = re.match(r"(?i)tag:", q[i:])
            if m and (i + 4 < n) and not _is_space(q[i + 4]):
                items, j = _lex_tag_value(q, i + 4)
                toks.append(("word", q[i:i + 4], {"tag_values": items}, start, j))
                i = max(j, i + 1)
                continue
            j = i
            fld = None
            while j < n and q[j] not in _WORD_END and not _is_space(q[j]):
                if q[j] == ":" and fld is None and j > i and j + 1 < n and q[j + 1] == '"':
                    k = q.find('"', j + 2)
                    if k == -1:
                        k = n
                    fld = (q[i:j], q[j + 2:k])
                    j = min(k + 1, n)
                    break
                j += 1
            if fld:
                toks.append(("word", fld[0] + ":", {"quoted_value": fld[1]}, start, j))
            else:
                toks.append(("word", q[i:j], None, start, j))
            i = max(j, i + 1)
    return toks

# --------------------------------------------------------------------------- helpers


def fts_quote(s: str) -> str:
    """The ONLY way user text enters a MATCH expression: an FTS5 string literal."""
    return '"' + s.replace('"', '""') + '"'


def _has_token(s: str) -> bool:
    return any(ch.isalnum() for ch in s)


def _parse_size(s: str) -> Optional[int]:
    m = re.fullmatch(r"(\d+(?:\.\d+)?)\s*([a-z]{0,2})", s.strip().lower())
    if not m or m.group(2) not in SIZE_UNITS:
        return None
    return min(int(float(m.group(1)) * SIZE_UNITS[m.group(2)]), 2**62)


def like_escape(s: str) -> str:
    return s.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")


def _in_list(col: str, values: list) -> str:
    if len(values) == 1:
        return f"{col} = ?"
    return f"{col} IN ({', '.join('?' * len(values))})"


def _dedupe(seq: list) -> list:
    out, seen = [], set()
    for x in seq:
        if x not in seen:
            seen.add(x)
            out.append(x)
    return out


def canonical_label(v: str) -> str:
    return re.sub(r"[^a-z0-9]+", "_", v.lower()).strip("_")


def fold(s: str) -> str:
    """case + diacritics folding used for exact-name comparisons."""
    s = unicodedata.normalize("NFKD", s or "")
    return "".join(ch for ch in s if not unicodedata.combining(ch)).casefold()

# --------------------------------------------------------------------------- filters


class _Ctx:
    def __init__(self, now: float, home: Optional[str], shared: dict, warnings: list):
        self.now, self.home, self.shared, self.warnings = now, home, shared, warnings


def _chip(key: str, value: str, label: str, raw: str, span: tuple[int, int], natural: bool = False) -> dict:
    return {"key": key, "value": value, "label": label, "raw": raw, "span": [span[0], span[1]],
            "natural": natural, "negated": False}


def _make_filter(key: str, value: str, ctx: _Ctx, raw: str, span: tuple[int, int],
                 tag_values: Optional[list] = None) -> Optional[Filter]:
    try:
        return _make_filter_unsafe(key, value, ctx, raw, span, tag_values)
    except (ValueError, OverflowError, OSError, TypeError):
        ctx.warnings.append(f"could not understand '{key}:{value}'")
        return None


def _date_label(key: str, value: str) -> str:
    if key == "before":
        return f"Before {value}"
    if key == "after":
        return f"After {value}"
    if key == "on":
        return f"On {value}"
    if key == "modified":
        return f"Modified {value}"
    return value


def _make_filter_unsafe(key: str, value: str, ctx: _Ctx, raw: str, span: tuple[int, int],
                        tag_values: Optional[list]) -> Optional[Filter]:
    key = key.lower()
    sh = ctx.shared
    ft = sh["filetypes"]
    rawv = value.strip()
    v = rawv.lower()
    if key == "tag":
        tags = [unicodedata.normalize("NFC", t.strip()) for t in (tag_values if tag_values is not None
                                                                  else rawv.split(","))]
        tags = _dedupe([t for t in tags if t])
        if not tags:
            ctx.warnings.append("ignored empty filter 'tag:'")
            return None
        if len(tags) == 1:
            sql = ("f.id IN (SELECT ft.file_id FROM file_tags ft JOIN tags t ON t.id = ft.tag_id "
                   "WHERE t.name = ? COLLATE NOCASE)")
        else:
            sql = ("f.id IN (SELECT ft.file_id FROM file_tags ft JOIN tags t ON t.id = ft.tag_id "
                   f"WHERE t.name IN ({', '.join('?' * len(tags))}))")
        return Filter("tag", sql, tags, _chip("tag", ",".join(tags), "Tag: " + ", ".join(tags), raw, span))
    if not v:
        ctx.warnings.append(f"ignored empty filter '{key}:'")
        return None

    if key in ("type", "kind"):
        kinds: list[str] = []
        exts: list[str] = []
        labels: list[str] = []
        for part in [p.strip().lstrip(".") for p in v.split(",") if p.strip()]:
            if key == "kind":
                if part in ft["kinds"]:
                    kinds.append(part)
                    labels.append(KIND_LABELS.get(part, part))
                else:
                    ctx.warnings.append(f"unknown kind '{part}'")
                continue
            alias = ft["typeAliases"].get(part)
            if alias is not None and alias.startswith("kind:"):
                k = alias[5:]
                kinds.append(k)
                labels.append(KIND_LABELS.get(k, k))
            elif alias is not None:
                kinds.extend(ft["groups"][alias]["kinds"])
                labels.append(ft["groups"][alias]["label"])
            elif re.fullmatch(r"[a-z0-9]{1,10}", part):
                exts.append(part)
                labels.append(part.upper())
            else:
                ctx.warnings.append(f"unknown type '{part}'")
        kinds, exts = _dedupe(kinds), _dedupe(exts)
        conds, params = [], []
        if kinds:
            conds.append(_in_list("f.kind", kinds)); params += kinds
        if exts:
            conds.append(_in_list("f.ext", exts)); params += exts
        if not conds:
            return None
        sql = conds[0] if len(conds) == 1 else "(" + " OR ".join(conds) + ")"
        return Filter(key, sql, params, _chip(key, rawv, " or ".join(_dedupe(labels)), raw, span))

    if key == "ext":
        exts = _dedupe([p.strip().lstrip(".") for p in v.split(",") if p.strip().lstrip(".")])
        if not exts:
            return None
        return Filter("ext", _in_list("f.ext", exts), exts,
                      _chip("ext", rawv, ", ".join(e.upper() for e in exts), raw, span))

    if key in ("lang", "language"):
        ids, names = [], []
        for p in [p.strip() for p in v.split(",") if p.strip()]:
            lid = _lang.resolve_alias(p, sh)
            if lid is None:
                lid = p
            ids.append(lid)
            names.append(_lang.display_name(lid, sh) or lid)
        ids = _dedupe(ids)
        if not ids:
            return None
        return Filter("lang", _in_list("f.lang", ids), ids, _chip("lang", rawv, ", ".join(_dedupe(names)), raw, span))

    if key == "label":
        labs = _dedupe([canonical_label(p) for p in v.split(",") if canonical_label(p)])
        if not labs:
            return None
        minc = float(sh["constants"]["labels"]["minIndexConfidence"])
        sql = (f"f.id IN (SELECT file_id FROM file_labels WHERE {_in_list('label', labs)} AND confidence >= ? "
               "AND dismissed = 0)")
        return Filter("label", sql, labs + [minc], _chip("label", rawv, "Looks like: " + ", ".join(labs), raw, span))

    if key == "in":
        p = rawv.rstrip("/")
        if p.startswith("~"):
            if ctx.home is None:
                ctx.warnings.append(f"'~' paths are not available here: '{rawv}'")
                return None
            p = ctx.home.rstrip("/") + p[1:]
        if not p:
            if rawv.startswith("/"):
                p = "/"
            else:
                return None
        label = "In " + (rawv.rstrip("/").rsplit("/", 1)[-1] or rawv)
        if p.startswith("/"):
            if p == "/":
                return Filter("in", "f.folder LIKE ? ESCAPE '\\'", ["/%"], _chip("in", rawv, label, raw, span))
            return Filter("in", "(f.folder = ? OR f.folder LIKE ? ESCAPE '\\')", [p, like_escape(p) + "/%"],
                          _chip("in", rawv, label, raw, span))
        return Filter("in", "(f.folder || '/') LIKE ? ESCAPE '\\'", ["%/" + like_escape(p) + "/%"],
                      _chip("in", rawv, label, raw, span))

    if key in ("before", "after", "date", "modified", "on"):
        col = "f.mtime" if key == "modified" else "f.best_date"
        ckey = "modified" if key == "modified" else "date"
        if key in ("date", "modified", "on") and ".." in v:
            a, _, b = v.partition("..")
            pa = _dates.parse_period(a, ctx.now) if a else None
            pb = _dates.parse_period(b, ctx.now) if b else None
            if (a and not pa) or (b and not pb) or not (pa or pb):
                ctx.warnings.append(f"could not understand date range '{rawv}'")
                return None
            conds, params = [], []
            if pa:
                conds.append(f"{col} >= ?"); params.append(pa[0])
            if pb:
                conds.append(f"{col} < ?"); params.append(pb[1])
            return Filter(ckey, "(" + " AND ".join(conds) + ")", params,
                          _chip(ckey, rawv, _date_label(key, rawv), raw, span))
        per = _dates.parse_period(v, ctx.now)
        if not per:
            ctx.warnings.append(f"could not understand date '{rawv}'")
            return None
        if key == "before":
            return Filter(ckey, f"{col} < ?", [per[0]], _chip(ckey, rawv, _date_label(key, rawv), raw, span))
        if key == "after":
            return Filter(ckey, f"{col} >= ?", [per[0]], _chip(ckey, rawv, _date_label(key, rawv), raw, span))
        return Filter(ckey, f"({col} >= ? AND {col} < ?)", [per[0], per[1]],
                      _chip(ckey, rawv, _date_label(key, rawv), raw, span))

    if key == "size":
        if ".." in v:
            a, _, b = v.partition("..")
            lo = _parse_size(a) if a else None
            hi = _parse_size(b) if b else None
            if (a and lo is None) or (b and hi is None) or (lo is None and hi is None):
                ctx.warnings.append(f"could not understand size '{rawv}'")
                return None
            conds, params = [], []
            if lo is not None:
                conds.append("f.size >= ?"); params.append(lo)
            if hi is not None:
                conds.append("f.size <= ?"); params.append(hi)
            return Filter("size", "(" + " AND ".join(conds) + ")", params, _chip("size", rawv, "Size " + v, raw, span))
        m = re.fullmatch(r"(>=|<=|>|<|=)?(.+)", v)
        op = (m.group(1) if m else None) or "~"
        num = _parse_size(m.group(2)) if m else None
        if num is None:
            ctx.warnings.append(f"could not understand size '{rawv}'")
            return None
        if op == "~":
            return Filter("size", "(f.size BETWEEN ? AND ?)", [int(num * 0.9), int(num * 1.1)],
                          _chip("size", rawv, "Size ~" + v, raw, span))
        return Filter("size", f"f.size {op} ?", [num], _chip("size", rawv, "Size " + v, raw, span))

    if key == "has":
        vv = HAS_ALIASES.get(v, v)
        if vv not in HAS_SQL:
            ctx.warnings.append(f"unknown 'has:{rawv}' (try text, ocr, speech, tags, gps)")
            return None
        return Filter("has", HAS_SQL[vv], [], _chip("has", vv, HAS_LABELS[vv], raw, span))

    if key == "is":
        vv = IS_ALIASES.get(v, v)
        if vv in CATEGORY_BITS:
            return Filter("is", "(f.cats & ?) <> 0", [CATEGORY_BITS[vv]], _chip("is", vv, IS_LABELS[vv], raw, span))
        if vv not in IS_SQL:
            ctx.warnings.append(f"unknown 'is:{rawv}'")
            return None
        return Filter("is", IS_SQL[vv], [], _chip("is", vv, IS_LABELS[vv], raw, span))
    return None

# --------------------------------------------------------------------------- parser


class _Parser:
    def __init__(self, q: str, toks: list, ctx: _Ctx, natural_dates: bool, chips: list):
        self.q = q
        self.toks, self.i = toks, 0
        self.ctx = ctx
        self.natural_dates = natural_dates
        self.chips = chips
        self.nterms = 0
        self.bare: dict[int, Term] = {}
        self.has_missing = False

    @property
    def warnings(self) -> list:
        return self.ctx.warnings

    def peek(self, k: int = 0):
        return self.toks[self.i + k] if self.i + k < len(self.toks) else None

    def parse_expr(self, depth: int = 0) -> Optional[Node]:
        items = []
        while self.peek() is not None:
            if self.peek()[0] == "rparen":
                if depth:
                    break
                self.i += 1
                continue
            node = self.parse_or(depth)
            if node is not None:
                items.append(node)
        if not items:
            return None
        return items[0] if len(items) == 1 else And(items)

    def _is_or(self, t) -> bool:
        return t is not None and t[0] == "word" and t[2] is None and t[1] in ("OR", "|", "||")

    def parse_or(self, depth: int) -> Optional[Node]:
        alts = []
        first = self.parse_unary(depth)
        if first is not None:
            alts.append(first)
        while self._is_or(self.peek()):
            self.i += 1
            nxt = self.peek()
            if nxt is None or nxt[0] == "rparen" or self._is_or(nxt):
                continue
            node = self.parse_unary(depth)
            if node is not None:
                alts.append(node)
        if not alts:
            return None
        return alts[0] if len(alts) == 1 else Or(alts)

    def parse_unary(self, depth: int) -> Optional[Node]:
        t = self.peek()
        if t is None:
            return None
        if t[0] == "neg" or (t[0] == "word" and t[2] is None and t[1] == "NOT"):
            neg_start = t[3]
            self.i += 1
            nxt = self.peek()
            if nxt is None or nxt[0] == "rparen" or self._is_or(nxt):
                return None
            child = self.parse_unary(depth)
            if child is None:
                return None
            if isinstance(child, Not):
                if isinstance(child.child, Filter):
                    child.child.chip["negated"] = False
                return child.child
            if isinstance(child, Filter):
                c = child.chip
                c["negated"] = True
                c["span"][0] = neg_start
                c["raw"] = self.q[neg_start:c["span"][1]]
                c["label"] = "Not " + c["label"]
            return Not(child)
        if t[0] == "lparen":
            self.i += 1
            if depth > 20:
                return None
            node = self.parse_expr(depth + 1)
            if self.peek() is not None and self.peek()[0] == "rparen":
                self.i += 1
            return node
        if t[0] == "rparen":
            return None
        node = self.parse_atom()
        while isinstance(node, Term) and not node.prefix:
            op = self.peek()
            m = _NEAR_RE.fullmatch(op[1]) if (op and op[0] == "word" and op[2] is None) else None
            if not m:
                break
            self.i += 1
            if not self._plain_text_next():
                break
            rhs = self.parse_atom()
            if not isinstance(rhs, Term):
                break
            dist = int(m.group(1)) if m.group(1) else DEFAULT_NEAR
            words = [w for w in (node.text + " " + rhs.text).split() if _has_token(w)]
            node = Term(" ".join(words), near=max(1, dist), columns=node.columns, group=node.group,
                        fieldkey=node.fieldkey)
        return node

    def _plain_text_next(self) -> bool:
        t = self.peek()
        if t is None:
            return False
        if t[0] == "phrase":
            return True
        if t[0] != "word" or t[2] is not None or t[1] in _OPERATOR_WORDS or _NEAR_RE.fullmatch(t[1]):
            return False
        key, sep, _ = t[1].partition(":")
        return not (sep and key.lower() in FILTER_KEYS)

    def _bare_word(self, k: int) -> Optional[tuple]:
        t = self.peek(k)
        if t is not None and t[0] == "word" and t[2] is None:
            return t
        return None

    def _natural_date(self, tok) -> Optional[Filter]:
        lw = tok[1].lower()
        n1, n2 = self._bare_word(0), self._bare_word(1)
        w1 = n1[1].lower() if n1 else None
        w2 = n2[1].lower() if n2 else None
        phrase, used = None, 0
        if lw in ("last", "past") and w1 and w1.isdigit() and w2 in _UNITS:
            phrase, used = f"last-{w1}-{w2}", 2
        elif lw in ("this", "last", "past") and w1 in ("week", "month", "year"):
            phrase, used = f"{lw}-{w1}", 1
        elif lw in ("today", "yesterday"):
            phrase, used = lw, 0
        elif lw in _dates.MONTHS and w1 and re.fullmatch(r"\d{4}", w1) and 1900 <= int(w1) <= 2200:
            phrase, used = f"{lw}-{w1}", 1
        if not phrase:
            return None
        per = _dates.parse_period(phrase, self.ctx.now)
        if not per:
            return None
        end = self.toks[self.i + used - 1][4] if used else tok[4]
        span = (tok[3], end)
        raw = self.q[span[0]:span[1]]
        words = " ".join(raw.split())
        label = words[:1].upper() + words[1:].lower()
        self.i += used
        return Filter("date", "(f.best_date >= ? AND f.best_date < ?)", [per[0], per[1]],
                      _chip("date", phrase, label, raw, span, natural=True))

    def parse_atom(self) -> Optional[Node]:
        tok = self.toks[self.i]
        kind, val, extra, start, end = tok
        self.i += 1
        if kind == "phrase":
            return self._term(val, phrase=True, prefix=extra["prefix"], near=extra["near"])
        if kind != "word":
            return None
        if extra is None and (val in _OPERATOR_WORDS or _NEAR_RE.fullmatch(val)):
            return None
        tok_index = self.i - 1
        if self.natural_dates and extra is None:
            f = self._natural_date(tok)
            if f is not None:
                self.chips.append(f.chip)
                return f
        key, sep, value = val.partition(":")
        lkey = key.lower()
        if sep and key and (lkey in FILTER_KEYS or lkey in FIELD_ALIASES):
            raw = self.q[start:end]
            if lkey in FILTER_KEYS:
                if extra is not None and "tag_values" in extra:
                    f = _make_filter("tag", "", self.ctx, raw, (start, end), tag_values=extra["tag_values"])
                elif extra is not None and "quoted_value" in extra:
                    if lkey == "tag":
                        f = _make_filter("tag", "", self.ctx, raw, (start, end), tag_values=[extra["quoted_value"]])
                    else:
                        f = _make_filter(lkey, extra["quoted_value"], self.ctx, raw, (start, end))
                else:
                    f = _make_filter(lkey, value, self.ctx, raw, (start, end))
                if f is not None:
                    if f.key == "is" and f.chip["value"] == "missing":
                        self.has_missing = True
                    self.chips.append(f.chip)
                return f
            quoted = extra is not None and "quoted_value" in extra
            if quoted:
                value = extra["quoted_value"]
            prefix = (not quoted) and len(value) > 1 and value.endswith("*")
            t = self._term(value.rstrip("*") if prefix else value, phrase=quoted, prefix=prefix,
                           columns=FIELD_ALIASES[lkey], group=SCOPE_GROUPS.get(lkey), fieldkey=lkey)
            if not quoted and t is not None:
                self.bare[tok_index] = t
            return t
        if extra is not None:
            if "tag_values" in extra:      # 'tag:' handled above; unreachable
                return None
            return self._term(val + " " + extra["quoted_value"], phrase=True)
        prefix = len(val) > 1 and val.endswith("*")
        t = self._term(val.rstrip("*") if prefix else val, prefix=prefix)
        if t is not None:
            self.bare[tok_index] = t
        return t

    def _term(self, text: str, phrase: bool = False, prefix: bool = False, near: Optional[int] = None,
              columns: Optional[tuple] = None, group: Optional[str] = None,
              fieldkey: Optional[str] = None) -> Optional[Term]:
        text = text.strip()
        if not _has_token(text):
            if text:
                self.warnings.append(f"ignored '{text}' (nothing searchable in it)")
            return None
        self.nterms += 1
        if self.nterms > MAX_TERMS:
            if self.nterms == MAX_TERMS + 1:
                self.warnings.append(f"query too long: only the first {MAX_TERMS} terms are used")
            return None
        if near is not None:
            words = [w for w in text.split() if _has_token(w)]
            if len(words) >= 2:
                return Term(" ".join(words), near=max(1, near), columns=columns, group=group, fieldkey=fieldkey)
        return Term(text, phrase=phrase, prefix=prefix, columns=columns, group=group, fieldkey=fieldkey)


def _simplify(node):
    if isinstance(node, (And, Or)):
        kids = []
        for c in node.children:
            c = _simplify(c)
            if c is None:
                continue
            if type(c) is type(node):
                kids.extend(c.children)
            else:
                kids.append(c)
        if not kids:
            return None
        return kids[0] if len(kids) == 1 else type(node)(kids)
    if isinstance(node, Not):
        c = _simplify(node.child)
        if c is None:
            return None
        return c.child if isinstance(c, Not) else Not(c)
    return node


def _collect_terms(node, out: list, positive: bool) -> None:
    if isinstance(node, Term):
        if positive:
            out.append(node)
    elif isinstance(node, Not):
        _collect_terms(node.child, out, not positive)
    elif isinstance(node, (And, Or)):
        for c in node.children:
            _collect_terms(c, out, positive)


def drop_terms(pq: ParsedQuery, pred) -> list:
    """Remove the positive Terms for which pred(term) is true. Returns the removed Terms."""
    doomed = [t for t in pq.terms if pred(t)]
    if not doomed:
        return []

    def walk(n):
        if isinstance(n, Term):
            return None if any(n is d for d in doomed) else n
        if isinstance(n, Filter):
            return n
        if isinstance(n, Not):
            c = walk(n.child)
            return None if c is None else Not(c)
        kids = [k for k in (walk(c) for c in n.children) if k is not None]
        return type(n)(kids) if kids else None

    pq.tree = _simplify(walk(pq.tree)) if pq.tree is not None else None
    pq.terms = [t for t in pq.terms if not any(t is d for d in doomed)]
    return doomed


def parse(q: str, now: Optional[float] = None, home: Optional[str] = None, natural_dates: bool = True,
          prefix_last: bool = False, shared: Optional[dict] = None) -> ParsedQuery:
    """Parse user text. Never raises. `now`: unix seconds (local time zone of the process). `home`: the user's
    home folder for '~' paths (None in the browser). `prefix_last`: search-as-you-type (the last bare word
    becomes a prefix unless the query ends in whitespace)."""
    now = time.time() if now is None else float(now)
    sh = _shared.get(shared)
    text = (q or "")[:MAX_QUERY_CHARS].translate(_QUOTES).replace("\x00", " ")
    warnings: list = []
    chips: list = []
    ctx = _Ctx(now, home, sh, warnings)
    toks = _lex(text, typing=prefix_last)
    p = _Parser(text, toks, ctx, natural_dates, chips)
    try:
        tree = _simplify(p.parse_expr())
    except RecursionError:
        tree = None
        warnings.append("query too complex")
    terms: list = []
    _collect_terms(tree, terms, positive=True)
    if prefix_last and text and not text[-1].isspace() and toks:
        last = p.bare.get(len(toks) - 1)
        if last is not None and any(last is t for t in terms) and not last.phrase:
            last.prefix = True
    chips.sort(key=lambda c: c["span"][0])
    pq = ParsedQuery(tree, warnings, chips, terms, has_missing=p.has_missing, q=text)
    pq.short = drop_terms(pq, lambda t: t.prefix and not t.phrase and t.near is None and len(t.text) < MIN_PREFIX)
    return pq

# --------------------------------------------------------------------------- compiler


def _term_match(t: Term) -> str:
    if t.near is not None:
        body = "NEAR(" + " ".join(fts_quote(w) for w in t.text.split()) + f", {int(t.near)})"
    else:
        body = fts_quote(t.text) + ("*" if t.prefix else "")
    if t.columns:
        cols = [c for c in t.columns if c in FTS_COLUMNS]
        return "{" + " ".join(cols) + "}: " + body
    return body


def _pure_text(node) -> bool:
    if isinstance(node, Term):
        return True
    if isinstance(node, Filter):
        return False
    if isinstance(node, Not):
        return _pure_text(node.child)
    return all(_pure_text(c) for c in node.children)


def _match_expr(node) -> Optional[str]:
    if isinstance(node, Term):
        return _term_match(node)
    if isinstance(node, Or):
        parts = [_match_expr(c) for c in node.children]
        return None if any(x is None for x in parts) else "(" + " OR ".join(parts) + ")"
    if isinstance(node, And):
        pos = [_match_expr(c) for c in node.children if not isinstance(c, Not)]
        neg = [_match_expr(c.child) for c in node.children if isinstance(c, Not)]
        if not pos or any(x is None for x in pos + neg):
            return None
        expr = "(" + " AND ".join(pos) + ")"
        if neg:
            expr = "(" + expr + " NOT (" + " OR ".join(neg) + "))"
        return expr
    return None


def _sql_expr(node, params: list) -> str:
    if isinstance(node, Filter):
        params.extend(node.params)
        return node.sql
    if _pure_text(node) and not isinstance(node, Not):
        m = _match_expr(node)
        if m is not None:
            params.append(m)
            return f"f.id IN (SELECT rowid FROM {FTS_TABLE} WHERE {FTS_TABLE} MATCH ?)"
    if isinstance(node, Not):
        return "NOT (" + _sql_expr(node.child, params) + ")"
    if isinstance(node, Term):              # unreachable (a Term is pure text)
        params.append(_term_match(node))
        return f"f.id IN (SELECT rowid FROM {FTS_TABLE} WHERE {FTS_TABLE} MATCH ?)"
    op = " AND " if isinstance(node, And) else " OR "
    return "(" + op.join(_sql_expr(c, params) for c in node.children) + ")"


def _top_level_positive_terms(tree) -> list:
    if tree is None:
        return []
    top = tree.children if isinstance(tree, And) else [tree]
    return [c for c in top if isinstance(c, Term)]


def compile_query(pq: ParsedQuery) -> CompiledQuery:
    tree = pq.tree
    match = None
    where: list[str] = []
    params: list = []
    if tree is not None:
        top = tree.children if isinstance(tree, And) else [tree]
        pos, neg, rest = [], [], []
        for c in top:
            if isinstance(c, Not) and _pure_text(c.child) and _match_expr(c.child) is not None:
                neg.append(_match_expr(c.child))
            elif not isinstance(c, Not) and _pure_text(c) and _match_expr(c) is not None:
                pos.append(_match_expr(c))
            else:
                rest.append(c)
        if pos:
            match = " AND ".join(pos)
            if neg:
                match = "(" + match + ") NOT (" + " OR ".join(neg) + ")"
        else:
            for m in neg:
                where.append(f"f.id NOT IN (SELECT rowid FROM {FTS_TABLE} WHERE {FTS_TABLE} MATCH ?)")
                params.append(m)
        for c in rest:
            where.append(_sql_expr(c, params))
    if not pq.has_missing:
        where.append(STATUS_DEFAULT)
    # names merge / names tier: top-level positive terms that are plain or name-restricted
    plain = [t for t in _top_level_positive_terms(tree)
             if t.near is None and (t.columns is None or t.columns == ("name",))]
    nm = [fts_quote(t.text) for t in plain if len(t.text) >= MIN_PREFIX]
    names_match = " AND ".join(nm) if nm else None
    names_prefix = pq.short[-1].text if pq.short else None
    # UI highlighting words
    words: list[str] = []
    for t in pq.terms + pq.short:
        if t.near is not None:
            words.extend(t.text.split())
        else:
            words.append(t.text)
    seen: set[str] = set()
    terms = []
    for w in words:
        k = w.casefold()
        if k not in seen:
            seen.add(k)
            terms.append(w)
    # scope (§8.1 delta 12)
    scope = None
    if pq.terms:
        groups = {t.group for t in pq.terms}
        if len(groups) == 1 and None not in groups:
            scope = next(iter(groups))
    sort_hint = "newest" if match is None and names_match is None and names_prefix is None else "relevance"
    return CompiledQuery(match=match, where=" AND ".join(where) if where else "1", params=params,
                         names_match=names_match, names_prefix=names_prefix, warnings=list(pq.warnings),
                         chips=pq.chips, terms=terms, sort_hint=sort_hint, scope=scope,
                         plain_terms=[t.text for t in plain if not t.prefix or len(t.text) >= MIN_PREFIX], q=pq.q,
                         fuzzy_terms=[t.text for t in plain if not t.prefix and not t.phrase])


def build(q: str, now: Optional[float] = None, home: Optional[str] = None, natural_dates: bool = True,
          prefix_last: bool = False, shared: Optional[dict] = None) -> CompiledQuery:
    return compile_query(parse(q, now=now, home=home, natural_dates=natural_dates, prefix_last=prefix_last,
                               shared=shared))
