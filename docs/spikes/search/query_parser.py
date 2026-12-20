"""Sift query language -> safe SQL + FTS5 MATCH.  Stdlib only.

USER SYNTAX (Gmail/Spotlight-like; everything is optional, nothing ever raises)
    budget forecast              both words (implicit AND), stemmed, any field
    "budget forecast"            exact phrase
    budg*                        prefix
    -draft   NOT draft           exclude
    cat OR dog   cat | dog       either (OR binds tighter than the implicit AND)
    ( ... )                      grouping
    "passport lisbon"~8          words within 8 tokens of each other (FTS5 NEAR)
    passport NEAR lisbon         same, distance 10;  NEAR/5 sets the distance
    name:invoice title:"q3 plan" content:foo ocr:total said:passport path:taxes symbol:parse
                                 restrict a word/phrase to one indexed field
  Filters (structured, compiled to SQL on the files table):
    type:image kind:code         image|video|audio|document|code|archive|other (+ synonyms: photo, movie, ...)
                                 type:pdf / type:spreadsheet / type:presentation map to extension sets
    ext:pdf  ext:jpg,png         extension(s)
    lang:python                  programming language (aliases: py, js, ts, ...)
    tag:receipts tag:"tax 2023"  has this tag (repeat = must have all; comma = any)
    in:Taxes  in:~/Documents     folder name anywhere in the path / path prefix
    before:2024-01 after:2023    modified before the START of / on-or-after the START of the period
    date:2023-05  date:last-week date:2023..2024-06  date:7d
    size:>10mb size:<=500kb size:1mb..5mb
    has:text has:ocr has:speech has:tags
    is:duplicate is:untagged is:favorite
    -type:image                  any filter can be negated
  Bare date phrases are recognised as filters when unquoted (natural_dates=True):
    today, yesterday, this week|month|year, last week|month|year, last 30 days

SAFETY MODEL
  * User text never reaches SQL: every value is a bound parameter.
  * User text never reaches FTS5 *syntax*: each term is emitted as a "double-quoted
    string" with embedded quotes doubled; only this module emits AND/OR/NOT/NEAR,
    parentheses, '*' and {column}: filters, and column names come from a whitelist.
  * Terms with no letter/digit (e.g. "---", "&") tokenise to nothing in FTS5 and
    are dropped with a warning instead of producing surprising matches.

API
    pq = parse('invoice -draft type:pdf last week')        -> ParsedQuery (tree, warnings, chips)
    cq = compile_query(pq)                                 -> CompiledQuery(match, where, params, ...)
    SELECT ... FROM fts_docs JOIN files f ON f.id = fts_docs.rowid
     WHERE fts_docs MATCH :cq.match AND <cq.where>         (see search.py)
"""
from __future__ import annotations

import calendar
import datetime as dt
import os
import re
from dataclasses import dataclass, field
from typing import Optional, Union

# --------------------------------------------------------------------------- vocabulary

FTS_TABLE = "fts_docs"
FTS_COLUMNS = ("name", "title", "tags", "path", "symbols", "content", "ocr", "transcript")

# user-facing field prefix -> FTS5 column(s)
FIELD_ALIASES = {
    "name": ("name",), "filename": ("name",), "file": ("name",),
    "title": ("title",),
    "content": ("content",), "body": ("content",), "text": ("content", "ocr"),
    "ocr": ("ocr",), "seen": ("ocr",),
    "transcript": ("transcript",), "said": ("transcript",), "spoken": ("transcript",), "heard": ("transcript",),
    "path": ("path",), "folder": ("path",),
    "symbol": ("symbols",), "sym": ("symbols",), "def": ("symbols",),
}

KINDS = ("image", "video", "audio", "document", "code", "archive", "other")
KIND_ALIASES = {
    "image": "image", "images": "image", "photo": "image", "photos": "image", "picture": "image",
    "pictures": "image", "pic": "image", "pics": "image", "img": "image",
    "video": "video", "videos": "video", "movie": "video", "movies": "video", "clip": "video",
    "audio": "audio", "music": "audio", "sound": "audio", "recording": "audio", "recordings": "audio",
    "document": "document", "documents": "document", "doc": "document", "docs": "document",
    "code": "code", "source": "code", "script": "code", "scripts": "code",
    "archive": "archive", "archives": "archive", "zip": "archive",
    "other": "other",
}
# type: values that are really extension families
EXT_FAMILIES = {
    "pdf": ("pdf",),
    "spreadsheet": ("xlsx", "xls", "csv", "tsv", "numbers", "ods"),
    "sheet": ("xlsx", "xls", "csv", "tsv", "numbers", "ods"),
    "presentation": ("pptx", "ppt", "key", "odp"),
    "slides": ("pptx", "ppt", "key", "odp"),
    "ebook": ("epub", "mobi", "azw3"),
    "markdown": ("md", "markdown"),
}
LANG_ALIASES = {
    "py": "python", "python3": "python", "js": "javascript", "node": "javascript", "ts": "typescript",
    "rb": "ruby", "rs": "rust", "golang": "go", "c++": "cpp", "cxx": "cpp", "c#": "csharp", "cs": "csharp",
    "sh": "shell", "bash": "shell", "zsh": "shell", "objc": "objective-c", "kt": "kotlin", "yml": "yaml",
    "md": "markdown", "tex": "latex",
}
SIZE_UNITS = {"": 1, "b": 1, "k": 10**3, "kb": 10**3, "m": 10**6, "mb": 10**6, "g": 10**9, "gb": 10**9,
              "t": 10**12, "tb": 10**12}          # decimal, like Finder
MONTHS = {m.lower(): i for i, m in enumerate(calendar.month_name) if m}
MONTHS.update({m.lower(): i for i, m in enumerate(calendar.month_abbr) if m})

FILTER_KEYS = {"type", "kind", "ext", "lang", "language", "tag", "in", "before", "after", "date", "modified", "on",
               "size", "has", "is"}
_QUOTES = str.maketrans({"\u201c": '"', "\u201d": '"', "\u201e": '"', "\u00ab": '"', "\u00bb": '"',
                         "\u2018": "'", "\u2019": "'"})   # macOS "smart quotes"
MAX_QUERY_CHARS = 2000
MAX_TERMS = 64
DEFAULT_NEAR = 10
_NEAR_RE = re.compile(r"NEAR(?:/(\d{1,3}))?")
_OPERATOR_WORDS = {"OR", "|", "||", "AND", "&&", "&", "NOT"}

# --------------------------------------------------------------------------- AST


@dataclass
class Term:
    text: str
    phrase: bool = False            # came from "..."
    prefix: bool = False            # trailing *
    columns: Optional[tuple] = None  # FTS columns to restrict to
    near: Optional[int] = None      # NEAR distance; text is then space separated words
    expand: Optional[list] = None   # [(text, is_prefix)] alternatives set by the search layer
                                    # (typo correction / as-you-type); emitted INSTEAD of text


@dataclass
class Filter:
    key: str                        # canonical: kind|ext|lang|tag|in|date|size|has|is
    sql: str                        # SQL boolean over alias f (files), '?' placeholders
    params: list
    label: str                      # for UI chips, e.g. "Type: image"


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
    chips: list = field(default_factory=list)       # human readable filter labels
    terms: list = field(default_factory=list)       # positive Term objects (for fuzzy fallback / highlighting)


@dataclass
class CompiledQuery:
    match: Optional[str]            # bind as parameter of  fts_docs MATCH ?   (None -> no text search)
    where: str                      # SQL boolean over alias f; '1' when empty
    params: list                    # parameters for `where`
    warnings: list
    chips: list
    terms: list

# --------------------------------------------------------------------------- lexer

_WORD_END = set(' \t\r\n()"')


def _lex(q: str, typing: bool = False):
    """-> list of (kind, value, extra).  kinds: word, phrase, lparen, rparen, neg.
    An unterminated quote is a phrase-prefix while typing ("budget fore -> "budget fore"*),
    otherwise the stray quote character is ignored and the words after it are ordinary terms."""
    toks = []
    i, n = 0, len(q)
    while i < n:
        c = q[i]
        if c.isspace():
            i += 1
        elif c == "(":
            toks.append(("lparen", "(", None)); i += 1
        elif c == ")":
            toks.append(("rparen", ")", None)); i += 1
        elif c == "-" and i + 1 < n and not q[i + 1].isspace() and q[i + 1] != ")" and (
                i == 0 or q[i - 1].isspace() or q[i - 1] == "("):
            toks.append(("neg", "-", None)); i += 1
        elif c == '"':
            j = q.find('"', i + 1)
            star, near = False, None
            if j == -1:                                   # unterminated quote
                if not typing:
                    i += 1                                # stray: skip the quote char only
                    continue
                j, star = n, True
            text = q[i + 1:j]
            i = min(j + 1, n)
            m = re.match(r"~(\d{1,3})", q[i:])            # "a b"~5
            if m:
                near = int(m.group(1)); i += m.end()
            elif i < n and q[i] == "*":
                star = True; i += 1
            toks.append(("phrase", text, {"near": near, "prefix": star, "field": None}))
        else:
            j = i
            fld = None
            while j < n and q[j] not in _WORD_END:
                if q[j] == ":" and fld is None and j > i and j + 1 < n and q[j + 1] == '"':
                    # key:"quoted value"
                    k = q.find('"', j + 2)
                    if k == -1:                           # key:"unterminated -> value runs to the end
                        k = n
                    fld = (q[i:j], q[j + 2:k])
                    j = min(k + 1, n)
                    break
                j += 1
            if fld:
                toks.append(("word", fld[0] + ":", {"quoted_value": fld[1]}))
            else:
                toks.append(("word", q[i:j], None))
            i = max(j, i + 1)
    return toks

# --------------------------------------------------------------------------- dates


def _start_of_day(d: dt.datetime) -> dt.datetime:
    return d.replace(hour=0, minute=0, second=0, microsecond=0)


def _add_months(d: dt.datetime, k: int) -> dt.datetime:
    y, m = divmod(d.year * 12 + (d.month - 1) + k, 12)
    return d.replace(year=y, month=m + 1, day=1)


def parse_period(s: str, now: dt.datetime) -> Optional[tuple]:
    """Tolerant wrapper: any out-of-range date (year 9999 + 1 day, ...) is simply 'not understood'."""
    try:
        return _parse_period(s, now)
    except (ValueError, OverflowError, OSError):
        return None


def _parse_period(s: str, now: dt.datetime) -> Optional[tuple]:
    """'2023' | '2023-05' | '2023-05-17' | today | yesterday | this/last week|month|year |
    7d 2w 3m 1y (the past N units, up to now) | jan / january / jan-2024  ->  (start, end) datetimes, end exclusive."""
    s = re.sub(r"[\s_]+", "-", s.strip().lower())
    today = _start_of_day(now)
    m = re.fullmatch(r"(\d{4})(?:[-/.](\d{1,2}))?(?:[-/.](\d{1,2}))?", s)
    if m:
        y, mo, d = int(m.group(1)), m.group(2), m.group(3)
        try:
            if d:
                a = dt.datetime(y, int(mo), int(d)); return a, a + dt.timedelta(days=1)
            if mo:
                a = dt.datetime(y, int(mo), 1); return a, _add_months(a, 1)
            if 1900 <= y <= 2200:
                return dt.datetime(y, 1, 1), dt.datetime(y + 1, 1, 1)
        except ValueError:
            return None
        return None
    if s == "today":
        return today, today + dt.timedelta(days=1)
    if s == "yesterday":
        return today - dt.timedelta(days=1), today
    m = re.fullmatch(r"(this|last|past)-?(week|month|year)", s)
    if m:
        which, unit = m.groups()
        if unit == "week":                       # ISO weeks, Monday start
            a = today - dt.timedelta(days=today.weekday())
            if which == "this":
                return a, a + dt.timedelta(days=7)
            if which == "last":
                return a - dt.timedelta(days=7), a
            return today - dt.timedelta(days=7), today + dt.timedelta(days=1)
        if unit == "month":
            a = today.replace(day=1)
            if which == "this":
                return a, _add_months(a, 1)
            if which == "last":
                return _add_months(a, -1), a
            return today - dt.timedelta(days=30), today + dt.timedelta(days=1)
        a = today.replace(month=1, day=1)
        if which == "this":
            return a, a.replace(year=a.year + 1)
        if which == "last":
            return a.replace(year=a.year - 1), a
        return today - dt.timedelta(days=365), today + dt.timedelta(days=1)
    m = re.fullmatch(r"(?:(?:last|past)-?)?(\d{1,4})-?(d|day|days|w|week|weeks|m|mo|month|months|y|year|years)", s)
    if m:
        k, u = int(m.group(1)), m.group(2)[0]
        days = k * {"d": 1, "w": 7, "m": 30, "y": 365}[u]
        try:
            return today - dt.timedelta(days=days), today + dt.timedelta(days=1)
        except OverflowError:
            return None
    m = re.fullmatch(r"([a-z]{3,9})(?:-(\d{4}))?", s)
    if m and m.group(1) in MONTHS:
        mo = MONTHS[m.group(1)]
        y = int(m.group(2)) if m.group(2) else (now.year if mo <= now.month else now.year - 1)
        a = dt.datetime(y, mo, 1)
        return a, _add_months(a, 1)
    return None


def _ts(d: dt.datetime) -> float:
    return d.timestamp()


def _parse_size(s: str) -> Optional[int]:
    m = re.fullmatch(r"(\d+(?:\.\d+)?)\s*([a-z]{0,2})", s.strip().lower())
    if not m or m.group(2) not in SIZE_UNITS:
        return None
    return min(int(float(m.group(1)) * SIZE_UNITS[m.group(2)]), 2**62)      # must fit a SQLite INTEGER


def _like_escape(s: str) -> str:
    return s.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")

# --------------------------------------------------------------------------- filters


def _make_filter(key: str, value: str, now: dt.datetime, home: str, warnings: list) -> Optional[Filter]:
    """Return a Filter, or None (with a warning) when the value cannot be understood."""
    try:
        return _make_filter_unsafe(key, value, now, home, warnings)
    except (ValueError, OverflowError, OSError):       # belt and braces: a filter must never crash a search
        warnings.append(f"could not understand '{key}:{value}'")
        return None


def _make_filter_unsafe(key: str, value: str, now: dt.datetime, home: str, warnings: list) -> Optional[Filter]:
    key = key.lower()
    raw = value.strip()
    v = raw.lower()
    if not v:
        warnings.append(f"ignored empty filter '{key}:'")
        return None

    if key in ("type", "kind"):
        kinds, exts = [], []
        for part in filter(None, v.split(",")):
            if part in KIND_ALIASES:
                kinds.append(KIND_ALIASES[part])
            elif part in EXT_FAMILIES:
                exts.extend(EXT_FAMILIES[part])
            elif re.fullmatch(r"\.?[a-z0-9]{1,10}", part):
                exts.append(part.lstrip("."))            # type:docx -> extension
            else:
                warnings.append(f"unknown type '{part}'")
        conds, params = [], []
        if kinds:
            conds.append(f"f.kind IN ({','.join('?' * len(kinds))})"); params += kinds
        if exts:
            conds.append(f"f.ext IN ({','.join('?' * len(exts))})"); params += exts
        if not conds:
            return None
        return Filter("kind", "(" + " OR ".join(conds) + ")", params, f"Type: {v}")

    if key == "ext":
        exts = [p.lstrip(".") for p in v.split(",") if p.lstrip(".")]
        if not exts:
            return None
        return Filter("ext", f"f.ext IN ({','.join('?' * len(exts))})", exts, f"Extension: {', '.join(exts)}")

    if key in ("lang", "language"):
        langs = [LANG_ALIASES.get(p, p) for p in v.split(",") if p]
        return Filter("lang", f"f.lang IN ({','.join('?' * len(langs))})", langs, f"Language: {', '.join(langs)}")

    if key == "tag":
        tags = [p.strip() for p in raw.split(",") if p.strip()]
        if not tags:
            return None
        sql = (f"f.id IN (SELECT ft.file_id FROM file_tags ft JOIN tags t ON t.id = ft.tag_id "
               f"WHERE t.name IN ({','.join('?' * len(tags))}))")      # tags.name is COLLATE NOCASE
        return Filter("tag", sql, tags, f"Tag: {', '.join(tags)}")

    if key == "in":
        p = raw.rstrip("/")
        if p.startswith("~"):
            p = home.rstrip("/") + p[1:]
        if p.startswith("/"):                             # absolute: this folder or anything below it
            return Filter("in", "(f.folder = ? OR f.folder LIKE ? ESCAPE '\\')", [p, _like_escape(p) + "/%"],
                          f"In: {raw}")
        if not p:
            return None
        # relative: the folder name(s) appear as whole path component(s) anywhere
        return Filter("in", "(f.folder || '/') LIKE ? ESCAPE '\\'", ["%/" + _like_escape(p) + "/%"], f"In: {raw}")

    if key in ("before", "after", "date", "modified", "on"):
        if key in ("date", "modified", "on") and ".." in v:
            a, _, b = v.partition("..")
            pa = parse_period(a, now) if a else None
            pb = parse_period(b, now) if b else None
            if (a and not pa) or (b and not pb) or not (pa or pb):
                warnings.append(f"could not understand date range '{raw}'")
                return None
            conds, params = [], []
            if pa:
                conds.append("f.mtime >= ?"); params.append(_ts(pa[0]))
            if pb:
                conds.append("f.mtime < ?"); params.append(_ts(pb[1]))
            return Filter("date", "(" + " AND ".join(conds) + ")", params, f"Date: {raw}")
        p = parse_period(v, now)
        if not p:
            warnings.append(f"could not understand date '{raw}'")
            return None
        if key == "before":
            return Filter("date", "f.mtime < ?", [_ts(p[0])], f"Before: {raw}")
        if key == "after":
            return Filter("date", "f.mtime >= ?", [_ts(p[0])], f"After: {raw}")
        return Filter("date", "(f.mtime >= ? AND f.mtime < ?)", [_ts(p[0]), _ts(p[1])], f"Date: {raw}")

    if key == "size":
        if ".." in v:
            a, _, b = v.partition("..")
            lo, hi = _parse_size(a) if a else None, _parse_size(b) if b else None
            if (a and lo is None) or (b and hi is None) or (lo is None and hi is None):
                warnings.append(f"could not understand size '{raw}'")
                return None
            conds, params = [], []
            if lo is not None:
                conds.append("f.size >= ?"); params.append(lo)
            if hi is not None:
                conds.append("f.size <= ?"); params.append(hi)
            return Filter("size", "(" + " AND ".join(conds) + ")", params, f"Size: {raw}")
        m = re.fullmatch(r"(>=|<=|>|<|=)?(.+)", v)
        op, num = m.group(1) or "~", _parse_size(m.group(2))
        if num is None:
            warnings.append(f"could not understand size '{raw}'")
            return None
        if op == "~":                                     # size:10mb -> within +-10%
            return Filter("size", "(f.size BETWEEN ? AND ?)", [int(num * 0.9), int(num * 1.1)], f"Size: ~{raw}")
        return Filter("size", f"f.size {op} ?", [num], f"Size: {raw}")      # op comes from the regex whitelist

    if key == "has":
        table = {
            "text": "(f.has_text = 1 OR f.has_ocr = 1)", "ocr": "f.has_ocr = 1",
            "speech": "f.has_speech = 1", "transcript": "f.has_speech = 1", "audio": "f.has_speech = 1",
            "tags": "EXISTS (SELECT 1 FROM file_tags ft WHERE ft.file_id = f.id)",
            "tag": "EXISTS (SELECT 1 FROM file_tags ft WHERE ft.file_id = f.id)",
        }
        if v not in table:
            warnings.append(f"unknown 'has:{raw}' (try text, ocr, speech, tags)")
            return None
        return Filter("has", table[v], [], f"Has: {v}")

    if key == "is":
        table = {
            "duplicate": "f.content_hash IN (SELECT content_hash FROM files WHERE content_hash IS NOT NULL "
                         "GROUP BY content_hash HAVING COUNT(*) > 1)",
            "untagged": "NOT EXISTS (SELECT 1 FROM file_tags ft WHERE ft.file_id = f.id)",
            "tagged": "EXISTS (SELECT 1 FROM file_tags ft WHERE ft.file_id = f.id)",
            "favorite": "f.favorite = 1",
        }
        v = {"dup": "duplicate", "duplicates": "duplicate", "dupe": "duplicate", "starred": "favorite",
             "favourite": "favorite", "fav": "favorite"}.get(v, v)
        if v not in table:
            warnings.append(f"unknown 'is:{raw}' (try duplicate, untagged, favorite)")
            return None
        return Filter("is", table[v], [], f"Is: {v}")

    return None  # unreachable: key is checked against FILTER_KEYS by the caller

# --------------------------------------------------------------------------- parser


def _has_token(s: str) -> bool:
    """True if FTS5 unicode61 would produce at least one token."""
    return any(ch.isalnum() for ch in s)


class _Parser:
    def __init__(self, toks, now, home, natural_dates, warnings, chips):
        self.toks, self.i = toks, 0
        self.now, self.home, self.natural_dates = now, home, natural_dates
        self.warnings, self.chips = warnings, chips
        self.nterms = 0
        self.bare = {}          # token index -> Term made from a bare word (for prefix_last)

    def peek(self, k=0):
        return self.toks[self.i + k] if self.i + k < len(self.toks) else None

    def parse_expr(self, depth=0) -> Optional[Node]:
        items = []
        while self.peek() is not None:
            if self.peek()[0] == "rparen":
                if depth:
                    break
                self.i += 1                               # stray ')': ignore
                continue
            node = self.parse_or(depth)
            if node is not None:
                items.append(node)
        if not items:
            return None
        return items[0] if len(items) == 1 else And(items)

    def _is_or(self, t):
        return t is not None and t[0] == "word" and t[2] is None and t[1] in ("OR", "|", "||")

    def parse_or(self, depth) -> Optional[Node]:
        alts = []
        first = self.parse_unary(depth)
        if first is not None:
            alts.append(first)
        while self._is_or(self.peek()):
            self.i += 1
            nxt = self.peek()
            if nxt is None or nxt[0] == "rparen" or self._is_or(nxt):
                continue                                   # dangling OR: ignore
            node = self.parse_unary(depth)
            if node is not None:
                alts.append(node)
        if not alts:
            return None
        return alts[0] if len(alts) == 1 else Or(alts)

    def parse_unary(self, depth) -> Optional[Node]:
        t = self.peek()
        if t is None:
            return None
        if t[0] == "neg" or (t[0] == "word" and t[2] is None and t[1] == "NOT"):
            self.i += 1
            nxt = self.peek()
            if nxt is None or nxt[0] == "rparen" or self._is_or(nxt):
                return None                                # dangling NOT / '-'
            child = self.parse_unary(depth)
            if child is None:
                return None
            return child.child if isinstance(child, Not) else Not(child)   # --x == x
        if t[0] == "lparen":
            self.i += 1
            if depth > 20:                                 # pathological nesting: flatten
                return None
            node = self.parse_expr(depth + 1)
            if self.peek() is not None and self.peek()[0] == "rparen":
                self.i += 1                                # missing ')' is fine too
            return node
        if t[0] == "rparen":
            return None
        node = self.parse_atom()
        # infix NEAR between two text terms:  a NEAR b   a NEAR/5 b
        while isinstance(node, Term) and not node.prefix:
            op = self.peek()
            m = _NEAR_RE.fullmatch(op[1]) if (op and op[0] == "word" and op[2] is None) else None
            if not m:
                break
            self.i += 1                                    # consume the operator
            if not self._plain_text_next():
                break                                      # stray NEAR: dropped
            rhs = self.parse_atom()
            if not isinstance(rhs, Term):
                break
            dist = int(m.group(1)) if m.group(1) else DEFAULT_NEAR
            words = [w for w in (node.text + " " + rhs.text).split() if _has_token(w)]
            node = Term(" ".join(words), near=max(1, dist), columns=node.columns)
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

    def parse_atom(self) -> Optional[Node]:
        kind, val, extra = self.toks[self.i]
        self.i += 1
        if kind == "phrase":
            return self._term(val, phrase=True, prefix=extra["prefix"], near=extra["near"])
        if kind != "word":
            return None
        if extra is None and (val in _OPERATOR_WORDS or _NEAR_RE.fullmatch(val)):
            return None                                    # explicit AND / stray operator: nothing to search
        tok_index = self.i - 1
        # --- natural date phrases:  today | yesterday | this/last/past week|month|year | last 30 days
        if self.natural_dates and extra is None:
            lw = val.lower()
            phrase, used = None, 0
            n1, n2 = self.peek(), self.peek(1)
            w1 = n1[1].lower() if n1 and n1[0] == "word" and n1[2] is None else None
            w2 = n2[1].lower() if n2 and n2[0] == "word" and n2[2] is None else None
            if lw in ("last", "past") and w1 and w1.isdigit() and w2 in ("day", "days", "week", "weeks", "month", "months", "year", "years"):
                phrase, used = f"{w1}{w2[0]}", 2
            elif lw in ("this", "last", "past") and w1 in ("week", "month", "year"):
                phrase, used = f"{lw}-{w1}", 1
            elif lw in ("today", "yesterday"):
                phrase, used = lw, 0
            if phrase:
                f = _make_filter("date", phrase, self.now, self.home, self.warnings)
                if f:
                    self.i += used
                    f.label = "Date: " + " ".join([val] + [self.toks[self.i - used + k][1] for k in range(used)]).lower()
                    self.chips.append(f.label)
                    return f
        # --- key:value
        key, sep, value = val.partition(":")
        lkey = key.lower()
        if sep and key and (lkey in FILTER_KEYS or lkey in FIELD_ALIASES):
            quoted = extra is not None
            if quoted:
                value = extra["quoted_value"]
            if lkey in FILTER_KEYS:
                f = _make_filter(lkey, value, self.now, self.home, self.warnings)
                if f:
                    self.chips.append(f.label)
                return f
            prefix = (not quoted) and len(value) > 1 and value.endswith("*")
            t = self._term(value.rstrip("*") if prefix else value, phrase=quoted, prefix=prefix,
                           columns=FIELD_ALIASES[lkey])
            if not quoted:
                self.bare[tok_index] = t
            return t
        if extra is not None:                              # unknown key with quoted value: search it as text
            return self._term(val + " " + extra["quoted_value"], phrase=True)
        prefix = len(val) > 1 and val.endswith("*")
        t = self._term(val.rstrip("*") if prefix else val, prefix=prefix)
        self.bare[tok_index] = t
        return t

    def _term(self, text, phrase=False, prefix=False, near=None, columns=None) -> Optional[Term]:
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
            if len(words) < 2:
                near = None
            else:
                return Term(" ".join(words), near=max(1, near), columns=columns)
        return Term(text, phrase=phrase, prefix=prefix, columns=columns)


def parse(query: str, *, now: Optional[dt.datetime] = None, home: Optional[str] = None,
          natural_dates: bool = True, prefix_last: bool = False) -> ParsedQuery:
    """Parse user text. Never raises on any input string.

    prefix_last=True is for search-as-you-type: if the query does not end in whitespace
    and its last token is a bare word, that word becomes a prefix term (budg -> budg*)."""
    now = now or dt.datetime.now()
    home = home or os.path.expanduser("~")
    q = (query or "")[:MAX_QUERY_CHARS].translate(_QUOTES).replace("\x00", " ")
    warnings, chips = [], []
    toks = _lex(q, typing=prefix_last)
    p = _Parser(toks, now, home, natural_dates, warnings, chips)
    tree = p.parse_expr()
    tree = _simplify(tree)
    terms = []
    _collect_terms(tree, terms, positive=True)
    if prefix_last and q and not q[-1].isspace() and toks:
        last = p.bare.get(len(toks) - 1)
        if last is not None and any(last is t for t in terms):   # still in the tree, positive, not merged into NEAR
            last.prefix = True
    return ParsedQuery(tree, warnings, chips, terms)


def _simplify(node):
    """Flatten nested And/Or, drop empties."""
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


def drop_terms(pq: ParsedQuery, pred) -> list:
    """Remove the positive Terms for which pred(term) is true from the tree. Returns the removed Terms.
    Used by the search layer for 1-2 letter prefixes, which are too broad to send to the content index."""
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


def _collect_terms(node, out, positive):
    if isinstance(node, Term):
        if positive:
            out.append(node)
    elif isinstance(node, Not):
        _collect_terms(node.child, out, not positive)
    elif isinstance(node, (And, Or)):
        for c in node.children:
            _collect_terms(c, out, positive)

# --------------------------------------------------------------------------- compiler


def fts_quote(s: str) -> str:
    """The ONLY way user text enters a MATCH expression: an FTS5 string literal."""
    return '"' + s.replace('"', '""') + '"'


def _term_match(t: Term) -> str:
    if t.expand:
        alts = [fts_quote(a) + ("*" if pfx else "") for a, pfx in t.expand]
        body = alts[0] if len(alts) == 1 else "(" + " OR ".join(alts) + ")"
    elif t.near is not None:
        body = "NEAR(" + " ".join(fts_quote(w) for w in t.text.split()) + f", {int(t.near)})"
    else:
        body = fts_quote(t.text) + ("*" if t.prefix else "")
    if t.columns:
        cols = [c for c in t.columns if c in FTS_COLUMNS]          # whitelist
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
    """MATCH text for a pure-text subtree, or None if FTS5 cannot express it
    (FTS5 NOT is binary: a negation needs a positive sibling inside an AND)."""
    if isinstance(node, Term):
        return _term_match(node)
    if isinstance(node, Or):
        parts = [_match_expr(c) for c in node.children]
        return None if any(p is None for p in parts) else "(" + " OR ".join(parts) + ")"
    if isinstance(node, And):
        pos = [_match_expr(c) for c in node.children if not isinstance(c, Not)]
        neg = [_match_expr(c.child) for c in node.children if isinstance(c, Not)]
        if not pos or any(p is None for p in pos + neg):
            return None
        expr = "(" + " AND ".join(pos) + ")"
        if neg:
            expr = "(" + expr + " NOT (" + " OR ".join(neg) + "))"
        return expr
    return None                                             # bare Not


def _sql_expr(node, params: list) -> str:
    """Any subtree as a SQL boolean over alias f. Text parts become rowid sub-selects."""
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
    op = " AND " if isinstance(node, And) else " OR "
    return "(" + op.join(_sql_expr(c, params) for c in node.children) + ")"


def compile_query(pq: ParsedQuery) -> CompiledQuery:
    """Split the tree into (one ranked MATCH expression) AND (SQL filters)."""
    tree = pq.tree
    if tree is None:
        return CompiledQuery(None, "1", [], pq.warnings, pq.chips, pq.terms)
    top = tree.children if isinstance(tree, And) else [tree]
    pos, neg, rest = [], [], []
    for c in top:
        if isinstance(c, Not) and _pure_text(c.child) and _match_expr(c.child) is not None:
            neg.append(_match_expr(c.child))
        elif not isinstance(c, Not) and _pure_text(c) and _match_expr(c) is not None:
            pos.append(_match_expr(c))
        else:
            rest.append(c)
    params: list = []
    where = []
    match = None
    if pos:
        match = " AND ".join(pos)
        if neg:
            match = "(" + match + ") NOT (" + " OR ".join(neg) + ")"
    else:
        for m in neg:                                       # only exclusions: no ranked MATCH possible
            where.append(f"f.id NOT IN (SELECT rowid FROM {FTS_TABLE} WHERE {FTS_TABLE} MATCH ?)")
            params.append(m)
    for c in rest:
        where.append(_sql_expr(c, params))
    return CompiledQuery(match, " AND ".join(where) if where else "1", params, pq.warnings, pq.chips, pq.terms)


def build(query: str, **kw) -> CompiledQuery:
    """parse + compile in one call."""
    return compile_query(parse(query, **kw))


if __name__ == "__main__":
    import sys
    cq = build(" ".join(sys.argv[1:]) or 'invoice -draft "acme corp" type:pdf,image size:>1mb last week')
    print("MATCH :", cq.match)
    print("WHERE :", cq.where)
    print("PARAMS:", cq.params)
    print("CHIPS :", cq.chips)
    print("WARN  :", cq.warnings)
