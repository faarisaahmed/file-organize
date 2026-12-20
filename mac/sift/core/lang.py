"""Programming-language recognition + cheap symbol extraction, driven ONLY by site/app/shared/languages.json
(docs/SPEC.md §6.10.4). Lifted from docs/spikes/web-formats/py/sift_lang.py; the JavaScript twin is
site/app/engine/core/lang.js and the two are line-for-line parallel (vectors: tests/vectors/lang.json).

    det = detector()                         # shared languages.json, cached
    det.detect("foo.h", head_text) -> {"language": "C++", "kind": "code", "type": "programming", "hl": "cpp",
                                       "source": "heuristic"} | None
    det.symbols("Python", text)    -> [{"kind": "function", "name": "main", "line": 12}, ...]
    lang_id("C++") -> "cpp"   (the value stored in files.lang)    resolve_alias("py") -> "python"

`head_text` = the first data["head_bytes"] (16 KiB) of the file decoded as text (UTF-8 with U+FFFD replacement
unless the encoding sniffer said otherwise).
"""
from __future__ import annotations

import json
import re
from typing import Any, Optional

_JS_ONLY_SPACE = re.compile("[\u00a0\u1680\u2000-\u200a\u202f\u205f\u3000\ufeff]")
_ASTRAL = re.compile("[\U00010000-\U0010ffff]")
_NEWLINES = re.compile("\r\n?|[\u2028\u2029]")
_UPPER = re.compile("[A-Z]")
_BLANKS = re.compile("[ \t]+")
_VERSION = re.compile(r"(?:\.[0-9]+)+$")
_DIGITS = re.compile(r"[0-9]+$")
_XML_DECL = re.compile(r"^[ \t\n]*<\?xml[ \t\n]")   # no re.M: ^ = start of text, same as the JS regex without the m flag


def _ascii_lower(s: str) -> str:
    return _UPPER.sub(lambda m: m.group(0).lower(), s)   # NOT str.lower(): must equal the JS ASCII-only version


def normalize(text: str) -> str:
    """Make JS and Python regex engines see the same thing: \\n line ends only, ASCII-only \\s, no astral code points."""
    if text[:1] == "\ufeff":
        text = text[1:]
    return _ASTRAL.sub("\ufffd", _JS_ONLY_SPACE.sub(" ", _NEWLINES.sub("\n", text)))


def _list(v: Any) -> list:
    return [] if v is None else [v] if isinstance(v, str) else v


class Detector:
    def __init__(self, data: dict):
        self.data = data
        self._cache: dict = {}

    @classmethod
    def load(cls, path: str) -> "Detector":
        with open(path, encoding="utf-8") as f:
            return cls(json.load(f))

    def _rx(self, p) -> "re.Pattern":
        """ "pattern" | ["pattern","i"]  ->  compiled regex (always MULTILINE and ASCII) """
        src, flags = (p, "") if isinstance(p, str) else (p[0], p[1])
        key = flags + " " + src
        r = self._cache.get(key)
        if r is None:
            fl = re.M | re.A
            if "i" in flags:
                fl |= re.I
            if "s" in flags:
                fl |= re.S
            r = self._cache[key] = re.compile(src, fl)
        return r

    def _test(self, p, text: str) -> bool:
        return self._rx(p).search(text) is not None

    def _rule_matches(self, rule: dict, text: Optional[str]) -> bool:
        if "any" not in rule and "all" not in rule and "none" not in rule:
            return True   # catch-all
        if text is None:
            return False
        if "any" in rule and not any(self._test(p, text) for p in rule["any"]):
            return False
        if "all" in rule and not all(any(self._test(p, text) for p in group) for group in rule["all"]):
            return False
        if "none" in rule and any(self._test(p, text) for p in rule["none"]):
            return False
        return True

    def _modeline(self, text: str) -> Optional[str]:
        lines = text.split("\n")
        for key in self.data["modelines"]:
            m = self.data["modelines"][key]
            n = m["lines"]
            zone = lines if len(lines) <= n * 2 else lines[:n] + lines[-n:]
            hay = "\n".join(zone)
            for p in m["patterns"]:
                hit = self._rx(p).search(hay)
                if hit:
                    lang = self.data["aliases"].get(_ascii_lower(hit.group(1)))
                    if lang is not None:
                        return lang
        return None

    def _shebang(self, text: str) -> list:
        if not text.startswith("#!"):
            return []
        nl = text.find("\n")
        tokens = [t for t in _BLANKS.split((text if nl < 0 else text[:nl])[2:]) if t != ""]
        if not tokens:
            return []
        base = lambda t: t[t.rfind("/") + 1:]
        script = base(tokens[0])
        if script in self.data["shebang"]["wrappers"]:
            i = 1
            while i < len(tokens) and (tokens[i].startswith("-") or "=" in tokens[i]):
                i += 1
            if i >= len(tokens):
                return []
            script = base(tokens[i])
        script = _VERSION.sub("", script)
        if script == "sh":
            hit = self._rx(self.data["shebang"]["exec_pattern"]).search("\n".join(text.split("\n")[:5]))
            if hit:
                script = hit.group(1)
        interpreters = self.data["interpreters"]
        found = interpreters.get(script)
        if found is None:
            found = interpreters.get(_DIGITS.sub("", script))
        return _list(found)

    def _by_extension(self, base: str):
        """candidates for the longest known (possibly compound) extension: (".d.ts", ["TypeScript"])"""
        lower = _ascii_lower(base)
        i = lower.find(".", 1)                       # a leading dot is part of the name (".bashrc"), not an extension
        if lower.startswith(".") and i < 0:
            i = 0                                    # ...unless the dotfile IS an extension we know (".eslintrc", ".env")
        extensions = self.data["extensions"]
        while i >= 0:
            ext = lower[i:]
            if ext in extensions:
                return ext, _list(extensions[ext])
            i = lower.find(".", i + 1)
        return None, []

    def _result(self, language: str, source: str) -> dict:
        info = self.data["languages"][language]
        return {"language": language, "kind": info["kind"], "type": info["type"], "hl": info.get("hl"), "source": source}

    def detect(self, name: str, head: Optional[str] = None) -> Optional[dict]:
        """source: modeline | filename | shebang | extension | heuristic | default (ambiguous, no rule fired) | content"""
        base = name[max(name.rfind("/"), name.rfind("\\")) + 1:]
        text = None if head is None else normalize(head)

        if text is not None:
            m = self._modeline(text)
            if m is not None:
                return self._result(m, "modeline")

        if base in self.data["filenames"]:
            return self._result(self.data["filenames"][base], "filename")
        for p, lang in self.data["filename_patterns"]:
            if self._test(p, base):
                return self._result(lang, "filename")

        she = [] if text is None else self._shebang(text)
        if len(she) == 1:
            return self._result(she[0], "shebang")

        ext, by_ext = self._by_extension(base)
        cands, source = by_ext, "extension"
        if len(she) > 1:
            both = [l for l in she if l in by_ext]
            cands = both if both else she
            source = "shebang"
        if len(cands) == 1:
            return self._result(cands[0], source)
        if len(cands) == 0:
            if text is not None and _XML_DECL.search(text):
                return self._result("XML", "content")
            return None
        rules = None if ext is None else self.data["rules"].get(ext)
        if rules is not None:
            for rule in rules:
                if rule["language"] in cands and self._rule_matches(rule, text):
                    return self._result(rule["language"], "heuristic")
        return self._result(cands[0], "default")

    def symbols(self, language: str, text: str, max_chars: int = 2000000, max_symbols: int = 1000) -> list:
        """[{kind, name, line}] in source order; text is capped at max_chars, output at max_symbols"""
        spec = self.data["symbols"].get(language)
        if isinstance(spec, str):
            spec = self.data["symbols"].get(spec)
        if spec is None:
            return []
        t = normalize(text[:max_chars] if len(text) > max_chars else text)
        hits = []
        for order, (kind, p) in enumerate(spec):
            for m in self._rx(p).finditer(t):
                if m.group(0) == "":
                    continue
                if m.group(1) is not None:
                    hits.append((m.start(1), order, kind, m.group(1)))
        hits.sort(key=lambda h: (h[0], h[1]))
        out, seen = [], set()
        line, pos = 1, 0
        for at, _order, kind, name in hits:
            line += t.count("\n", pos, at)
            pos = at
            key = (name, line)
            if key in seen:
                continue
            seen.add(key)
            out.append({"kind": kind, "name": name, "line": line})
            if len(out) >= max_symbols:
                break
        return out


_det: "Detector | None" = None


def detector(shared: dict | None = None) -> Detector:
    """Detector over shared languages.json (cached unless a custom `shared` is passed)."""
    global _det
    if shared is not None:
        return Detector(shared["languages"])
    if _det is None:
        from sift.core import shared as _shared
        _det = Detector(_shared.load()["languages"])
    return _det


def lang_id(language: Optional[str], shared: dict | None = None) -> Optional[str]:
    """Linguist name -> files.lang id ('C++' -> 'cpp', 'Objective-C' -> 'objective-c')."""
    if not language:
        return None
    info = detector(shared).data["languages"].get(language)
    if info is None:
        return None
    return info.get("id") or language.lower().replace(" ", "-")


def resolve_alias(value: str, shared: dict | None = None) -> Optional[str]:
    """lang: filter value -> files.lang id ('py' -> 'python', 'c++' -> 'cpp'); None if unknown."""
    data = detector(shared).data
    name = data["aliases"].get(_ascii_lower(value or "").strip())
    if name is None:
        name = data["aliases"].get((value or "").strip().lower())
    return lang_id(name, shared) if name else None


def display_name(lang: Optional[str], shared: dict | None = None) -> Optional[str]:
    """files.lang id -> Linguist display name ('cpp' -> 'C++')."""
    if not lang:
        return None
    data = detector(shared).data
    for name, info in data["languages"].items():
        if info.get("id") == lang:
            return name
    return lang


def detect(name: str, head: Optional[str] = None, shared: dict | None = None) -> Optional[dict]:
    return detector(shared).detect(name, head)
