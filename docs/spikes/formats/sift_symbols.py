"""Cheap code-symbol extraction for search (function / class / type names). No parsing, no compiler.

    extract_symbols(text, language) -> list[str]         (ordered, de-duplicated, capped)

Two back-ends, measured in experiments/exp_symbols.py:
  * regex   - per-language-family definition patterns. Fast (MB/s), good recall on *definitions*.
  * pygments- lex and keep Name.Function / Name.Class tokens. ~10-50x slower, misses languages whose
              lexers do not tag definitions (JS arrow fns, Go methods ...) and tags some *calls*.
Recommendation: regex first; fall back to pygments only for languages without a regex family.

Also: `split_identifier("fetchInvoiceById") -> ["fetch", "Invoice", "By", "Id"]` so that a search for
"invoice" finds camelCase / snake_case symbols (feed both the raw symbol and the parts to FTS).
"""
from __future__ import annotations

import re

MAX_SYMBOLS = 500
MAX_CODE_BYTES = 2_000_000  # do not regex-scan beyond this (minified bundles etc.)

_ID = r"[A-Za-z_$][\w$]*"


def _c(p, flags=re.M):
    return re.compile(p, flags)


# Each family: list of regexes whose group(1) is the symbol name.
_FAMILIES: dict[str, list[re.Pattern]] = {
    "python": [_c(r"^[ \t]*(?:async[ \t]+)?def[ \t]+(\w+)"), _c(r"^[ \t]*class[ \t]+(\w+)")],
    "js": [
        _c(r"^[ \t]*(?:export[ \t]+)?(?:default[ \t]+)?(?:async[ \t]+)?function\*?[ \t]+(" + _ID + ")"),
        _c(r"^[ \t]*(?:export[ \t]+)?(?:default[ \t]+)?(?:abstract[ \t]+)?class[ \t]+(" + _ID + ")"),
        _c(r"^[ \t]*(?:export[ \t]+)?(?:declare[ \t]+)?(?:interface|type|enum|namespace|module)[ \t]+(" + _ID + ")"),
        _c(r"^[ \t]*(?:export[ \t]+)?(?:const|let|var)[ \t]+(" + _ID + r")[ \t]*(?::[^=\n]+)?=[ \t]*(?:async[ \t]*)?(?:\([^)\n]*\)|" + _ID + r")[ \t]*(?::[^=\n]+)?=>"),
        _c(r"^[ \t]+(?:public[ \t]+|private[ \t]+|protected[ \t]+|static[ \t]+|async[ \t]+|readonly[ \t]+|get[ \t]+|set[ \t]+)*(?!if\b|for\b|while\b|switch\b|catch\b|return\b|function\b|constructor\b)(" + _ID + r")[ \t]*(?:<[^>\n]*>)?\([^)\n]*\)[ \t]*(?::[ \t]*[^{\n]+)?\{"),
    ],
    "c": [
        # function definition: return type ... name(args) {   (not ending in ;)
        _c(r"^(?!\s*(?:if|for|while|switch|return|else|do|sizeof|typedef)\b)[A-Za-z_][\w \t\*&:<>,~\[\]]*?[ \t\*&]~?(" + _ID + r"(?:::~?\w+)*)[ \t]*\([^;{}]*\)[ \t]*(?:const|noexcept|override|final|[ \t])*(?:->[^{;]+)?\{"),
        _c(r"^[ \t]*(?:typedef[ \t]+)?(?:class|struct|union|enum(?:[ \t]+class)?|namespace|interface|record)[ \t]+(" + _ID + ")"),
        _c(r"^[ \t]*#[ \t]*define[ \t]+(" + _ID + r")\("),
        _c(r"^[ \t]*@(?:interface|implementation|protocol)[ \t]+(\w+)"),      # Objective-C
        _c(r"^[ \t]*[-+][ \t]*\([^)]*\)[ \t]*(\w+)"),                         # Objective-C method (first selector part)
    ],
    "java": [
        _c(r"^[ \t]*(?:(?:public|private|protected|internal|static|final|abstract|sealed|partial|data|open|override|suspend|inline|virtual|async|readonly)[ \t]+)*(?:class|interface|enum|record|struct|object|trait|@interface)[ \t]+(" + _ID + ")"),
        _c(r"^[ \t]+(?:(?:public|private|protected|internal|static|final|abstract|synchronized|override|virtual|async|sealed|native|default)[ \t]+)+[\w<>\[\],.? \t]*?[ \t](" + _ID + r")[ \t]*\([^)\n]*\)[ \t]*(?:throws[ \t]+[\w., \t]+)?(?:\{|=>|$)"),
        _c(r"^[ \t]*(?:(?:public|private|protected|internal|override|suspend|inline|open|abstract|final)[ \t]+)*(?:fun|def)[ \t]+(?:<[^>]+>[ \t]*)?(?:\w+\.)?(" + _ID + ")"),
    ],
    "go": [_c(r"^func[ \t]+(?:\([^)]*\)[ \t]*)?(\w+)"), _c(r"^type[ \t]+(\w+)")],
    "rust": [_c(r"^[ \t]*(?:pub(?:\([^)]*\))?[ \t]+)?(?:async[ \t]+|const[ \t]+|unsafe[ \t]+|extern[ \t]+\"[^\"]*\"[ \t]+)*fn[ \t]+(\w+)"),
             _c(r"^[ \t]*(?:pub(?:\([^)]*\))?[ \t]+)?(?:struct|enum|trait|union|mod|type|macro_rules!)[ \t]+(\w+)")],
    "ruby": [_c(r"^[ \t]*def[ \t]+(?:self\.)?([\w]+[?!=]?)"), _c(r"^[ \t]*(?:class|module)[ \t]+([\w:]+)")],
    "php": [_c(r"^[ \t]*(?:(?:public|private|protected|static|final|abstract)[ \t]+)*function[ \t]+&?(\w+)"),
            _c(r"^[ \t]*(?:final[ \t]+|abstract[ \t]+)?(?:class|interface|trait|enum)[ \t]+(\w+)")],
    "swift": [_c(r"^[ \t]*(?:(?:public|private|fileprivate|internal|open|static|class|final|override|mutating|@\w+)[ \t]+)*func[ \t]+(\w+)"),
              _c(r"^[ \t]*(?:(?:public|private|fileprivate|internal|open|final|indirect)[ \t]+)*(?:class|struct|enum|protocol|extension|actor)[ \t]+(\w+)")],
    "shell": [_c(r"^[ \t]*(?:function[ \t]+)?([A-Za-z_][\w\-]*)[ \t]*\(\)[ \t]*\{?"), _c(r"^[ \t]*function[ \t]+([A-Za-z_][\w\-]*)")],
    "powershell": [_c(r"^[ \t]*(?:function|filter|class)[ \t]+([\w\-]+)", re.M | re.I)],
    "r": [_c(r"^[ \t]*([\w.]+)[ \t]*(?:<-|=)[ \t]*function\b")],
    "lua": [_c(r"^[ \t]*(?:local[ \t]+)?function[ \t]+(?:[\w.]+[.:])?(\w+)"), _c(r"^[ \t]*(?:local[ \t]+)?(\w+)[ \t]*=[ \t]*function\b")],
    "haskell": [_c(r"^(\w[\w']*)[ \t]*::"), _c(r"^(?:data|newtype|type|class)[ \t]+(\w+)")],
    "ml": [_c(r"^[ \t]*let[ \t]+(?:rec[ \t]+)?(?!\(\))(\w+)"), _c(r"^[ \t]*(?:type|module|and)[ \t]+(?:'\w+[ \t]+)?(\w+)")],
    "elixir": [_c(r"^[ \t]*def(?:p|macro|macrop|guard)?[ \t]+(\w+[?!]?)"), _c(r"^[ \t]*defmodule[ \t]+([\w.]+)")],
    "erlang": [_c(r"^([a-z]\w*)\([^)]*\)[ \t]*(?:when[^-]*)?->")],
    "lisp": [_c(r"^[ \t]*\((?:defn-?|defun|defmacro|defmethod|defgeneric|defmulti|defrecord|defprotocol|deftype|defclass|define)[ \t]+\(?([^\s()\[\]]+)")],
    "julia": [_c(r"^[ \t]*(?:function|macro)[ \t]+(?:\w+\.)?(\w+!?)"), _c(r"^[ \t]*(?:mutable[ \t]+)?(?:struct|module|abstract[ \t]+type)[ \t]+(\w+)")],
    "zig": [_c(r"^[ \t]*(?:pub[ \t]+)?(?:export[ \t]+|inline[ \t]+)?fn[ \t]+(\w+)"), _c(r"^[ \t]*(?:pub[ \t]+)?const[ \t]+(\w+)[ \t]*=[ \t]*(?:packed[ \t]+|extern[ \t]+)?(?:struct|enum|union)")],
    "dart": [_c(r"^[ \t]*(?:abstract[ \t]+)?(?:class|mixin|enum|extension)[ \t]+(\w+)"),
             _c(r"^[ \t]*(?:@\w+[ \t]+)?(?:static[ \t]+)?[\w<>\[\],? \t]+?[ \t](\w+)[ \t]*\([^;{]*\)[ \t]*(?:async\*?[ \t]*)?(?:\{|=>)")],
    "sql": [_c(r"^[ \t]*create[ \t]+(?:or[ \t]+replace[ \t]+)?(?:temp(?:orary)?[ \t]+)?(?:unique[ \t]+)?(?:materialized[ \t]+)?(?:table|view|index|function|procedure|trigger|type|schema)[ \t]+(?:if[ \t]+not[ \t]+exists[ \t]+)?[`\"\[]?([\w.]+)", re.M | re.I)],
    "fortran": [_c(r"^[ \t]*(?:(?:pure|elemental|recursive|real|integer|logical|double[ \t]+precision|complex|character)[\w()*=, \t]*[ \t]+)?(?:program|module|subroutine|function)[ \t]+(\w+)", re.M | re.I)],
    "pascal": [_c(r"^[ \t]*(?:class[ \t]+)?(?:procedure|function|constructor|destructor)[ \t]+(?:\w+\.)?(\w+)", re.M | re.I)],
    "make": [_c(r"^([A-Za-z0-9_][\w.\-/]*)[ \t]*:(?!=)")],
    "verilog": [_c(r"^[ \t]*(?:module|task|function(?:[ \t]+\w+)?|class|interface|package)[ \t]+(\w+)")],
    "vb": [_c(r"^[ \t]*(?:(?:Public|Private|Friend|Protected|Shared|Overrides|Overridable)[ \t]+)*(?:Sub|Function|Class|Module|Structure|Interface|Enum|Property)[ \t]+(\w+)", re.M | re.I)],
    "proto": [_c(r"^[ \t]*(?:message|service|enum|rpc|type|input|interface|union|scalar)[ \t]+(\w+)")],
    "tf": [_c(r"^[ \t]*(?:resource|data|module|variable|output|provider)[ \t]+\"([^\"]+)\"(?:[ \t]+\"([^\"]+)\")?")],
    "css": [_c(r"(?:^|[\s,{}])([.#][A-Za-z_][\w\-]*)(?=[^{}]*\{)")],
    "markdown": [_c(r"^#{1,6}[ \t]+(.+?)[ \t]*#*$")],
    "vim": [_c(r"^[ \t]*fu(?:nction)?!?[ \t]+(?:\w:)?([\w#]+)")],
    "perl": [_c(r"^[ \t]*sub[ \t]+(\w+)"), _c(r"^[ \t]*package[ \t]+([\w:]+)")],
    "matlab": [_c(r"^[ \t]*function[ \t]+(?:\[?[^\]=\n]*\]?[ \t]*=[ \t]*)?([A-Za-z]\w*)"), _c(r"^[ \t]*classdef[ \t]+(?:\([^)]*\)[ \t]*)?(\w+)")],
    "tcl": [_c(r"^[ \t]*proc[ \t]+([\w:]+)")],
    "awk": [_c(r"^[ \t]*function[ \t]+(\w+)")],
    "cobol": [_c(r"^[ \t]*PROGRAM-ID\.[ \t]*([\w\-]+)", re.M | re.I), _c(r"^[ \t]{7}([A-Z0-9][A-Z0-9\-]*)[ \t]+SECTION\.", re.M | re.I)],
    "prolog": [_c(r"^([a-z]\w*)\([^)]*\)[ \t]*:-")],
    "tex": [_c(r"\\(?:section|subsection|chapter|newcommand|renewcommand|label)\*?\{\\?([^}]+)\}")],
}

LANG_FAMILY = {
    "Python": "python", "Cython": "python", "Starlark": "python", "GDScript": "python", "Mojo": "python",
    "JavaScript": "js", "TypeScript": "js", "TSX": "js", "JSX": "js", "Vue": "js", "Svelte": "js", "Astro": "js", "CoffeeScript": "js",
    "C": "c", "C++": "c", "Objective-C": "c", "Objective-C++": "c", "GLSL": "c", "HLSL": "c", "Metal": "c", "Arduino": "c", "D": "c", "Cuda": "c", "OpenCL": "c", "Solidity": "c",
    "Java": "java", "C#": "java", "Kotlin": "java", "Scala": "java", "Groovy": "java", "Apex": "java", "Gradle": "java",
    "Go": "go", "V": "go", "Rust": "rust", "Ruby": "ruby", "Crystal": "ruby", "PHP": "php", "Swift": "swift",
    "Shell": "shell", "PowerShell": "powershell", "R": "r", "Lua": "lua", "Haskell": "haskell", "Elm": "haskell", "PureScript": "haskell",
    "OCaml": "ml", "F#": "ml", "Standard ML": "ml", "Elixir": "elixir", "Erlang": "erlang",
    "Clojure": "lisp", "Common Lisp": "lisp", "Emacs Lisp": "lisp", "Scheme": "lisp", "Racket": "lisp",
    "Julia": "julia", "Zig": "zig", "Dart": "dart", "SQL": "sql", "PLpgSQL": "sql", "Fortran": "fortran", "Pascal": "pascal",
    "Makefile": "make", "Verilog": "verilog", "SystemVerilog": "verilog", "Visual Basic .NET": "vb",
    "Protocol Buffer": "proto", "GraphQL": "proto", "Thrift": "proto", "HCL": "tf",
    "CSS": "css", "SCSS": "css", "Less": "css", "Markdown": "markdown", "Vim Script": "vim", "TeX": "tex", "Nim": "python",
    "Perl": "perl", "Raku": "perl", "MATLAB": "matlab", "Tcl": "tcl", "Awk": "awk", "COBOL": "cobol", "Prolog": "prolog",
}
# Nim uses `proc name`: patch in
_FAMILIES["python"].append(_c(r"^[ \t]*(?:proc|func|method|iterator|template|macro)[ \t]+(\w+)"))
# Scala/Kotlin `object X`, `case class X`
_FAMILIES["java"].append(_c(r"^[ \t]*(?:case[ \t]+)?(?:class|object)[ \t]+(" + _ID + ")"))

_STOP = {"if", "for", "while", "switch", "return", "else", "do", "main_", "new_", "function", "catch", "try", "sizeof"}


def _dedupe(seq):
    seen, out = set(), []
    for s in seq:
        if s and s not in seen and s not in _STOP and len(s) < 120:
            seen.add(s); out.append(s)
            if len(out) >= MAX_SYMBOLS:
                break
    return out


def symbols_regex(text: str, language: str) -> list[str] | None:
    """None => no regex family for this language (caller may fall back to pygments)."""
    fam = LANG_FAMILY.get(language)
    if fam is None:
        return None
    text = text[:MAX_CODE_BYTES]
    found = []  # (pos, name) so that output keeps source order across patterns
    for rx in _FAMILIES[fam]:
        for m in rx.finditer(text):
            for g in m.groups():
                if g:
                    found.append((m.start(), g.split("::")[-1] if fam == "c" else g))
    found.sort()
    return _dedupe(n for _, n in found)


def symbols_pygments(text: str, language: str | None = None, filename: str | None = None) -> list[str]:
    from pygments.lexers import get_lexer_by_name, get_lexer_for_filename
    from pygments.token import Name
    from pygments.util import ClassNotFound
    lexer = None
    try:
        if filename:
            lexer = get_lexer_for_filename(filename, text)
    except ClassNotFound:
        pass
    if lexer is None and language:
        try:
            lexer = get_lexer_by_name(language.lower().replace(" ", ""))
        except ClassNotFound:
            return []
    if lexer is None:
        return []
    keep = (Name.Function, Name.Class, Name.Namespace)
    out = []
    for tok, val in lexer.get_tokens(text[:MAX_CODE_BYTES]):
        if tok in Name.Function or tok in Name.Class:
            out.append(val.strip())
    return _dedupe(out)


def extract_symbols(text: str, language: str, filename: str | None = None) -> list[str]:
    r = symbols_regex(text, language)
    if r is None:
        try:
            r = symbols_pygments(text, language, filename)
        except Exception:
            r = []
    return r


_SPLIT = re.compile(r"[A-Z]+(?=[A-Z][a-z])|[A-Z]?[a-z]+|[A-Z]+|\d+")


def split_identifier(name: str) -> list[str]:
    """fetchInvoiceById -> [fetch, Invoice, By, Id];  rb_is_full -> [rb, is, full];  HTTPServer2 -> [HTTP, Server, 2]"""
    return _SPLIT.findall(name)


def symbol_search_text(symbols: list[str]) -> str:
    """Text to put in an FTS column: every symbol plus its sub-words (so `invoice` matches fetchInvoiceById)."""
    words = []
    for s in symbols:
        words.append(s)
        parts = split_identifier(s)
        if len(parts) > 1:
            words.extend(p for p in parts if len(p) > 1)
    return " ".join(words)


if __name__ == "__main__":
    import sys
    from sift_langs import detect_language
    for p in sys.argv[1:]:
        raw = open(p, "rb").read()
        lang = detect_language(p, raw[:16384])
        print(p, lang.name if lang else None, extract_symbols(raw.decode("utf-8", "replace"), lang.name if lang else ""))
