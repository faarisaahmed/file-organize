"""Programming / markup / config language recognition for Sift.  Pure stdlib; pygments is an optional fallback.

    detect_language(path_or_name, head_text=None) -> LangResult(name, type, source) | None

Strategy (measured in experiments/exp_langs.py, see FINDINGS.md):
  1. exact filename      (Dockerfile, Makefile, CMakeLists.txt, .zshrc, go.mod ...)
  2. compound extension  (.d.ts, .blade.php, .tar.gz is handled elsewhere)
  3. AMBIGUOUS extension -> content regex heuristics (.h .m .pl .ts .v .fs .pp .pro .d .cls .t .r ...) with a default
  4. unambiguous extension map (linguist-style, curated)
  5. shebang line        (#!/usr/bin/env -S python3 -u  ->  Python)
  6. vim/emacs modeline  (# vim: ft=ruby   /  -*- mode: python -*-)
  7. optional pygments filename lookup for the long tail (~600 lexers)
  Content-only guessing (pygments.guess_lexer) is NOT used: it measured ~18% accurate on this corpus.

`type` is one of: programming | markup | data | config | prose   (drives kind: code vs data vs text).
"""
from __future__ import annotations

import os
import re
from typing import NamedTuple, Optional


class LangResult(NamedTuple):
    name: str
    type: str    # programming | markup | data | config | prose
    source: str  # filename | extension | heuristic | shebang | modeline | pygments


# name | type | extensions (no dot) | exact filenames | shebang interpreters
_TABLE = r"""
Python|programming|py pyw pyi pyx pxd pxi gyp gypi bzl star|SConstruct SConscript wscript Snakefile BUILD.bazel WORKSPACE Tiltfile|python python2 python3 pypy pypy3 uv
JavaScript|programming|js mjs cjs es6 jsm gs|Jakefile|node nodejs bun deno qjs
TypeScript|programming|mts cts||ts-node tsx
TSX|programming|tsx||
JSX|programming|jsx||
Java|programming|java jav||java
Kotlin|programming|kt kts ktm||kotlin
Scala|programming|scala sbt||scala
Groovy|programming|groovy gvy gy gsh|Jenkinsfile|groovy
Gradle|config|gradle||
C|programming|c||tcc
C++|programming|cpp cc cxx c++ hpp hh hxx h++ ipp tpp inl ino||
C#|programming|csx cake||
Objective-C|programming|||
Objective-C++|programming|mm||
Swift|programming|swift||swift
Go|programming|go||
Go Module|config||go.mod go.sum go.work|
Rust|programming|rs||rust-script
Ruby|programming|rb rake gemspec ru podspec jbuilder rbw|Rakefile Gemfile Guardfile Vagrantfile Podfile Fastfile Brewfile Capfile Berksfile Dangerfile Appraisals|ruby jruby rbx macruby rake
PHP|programming|php php3 php4 php5 phtml phps||php
Perl|programming|pm pod psgi|cpanfile Makefile.PL Build.PL|perl
Raku|programming|raku rakumod p6 pm6||raku perl6
Prolog|programming|prolog yap||swipl yap
Shell|programming|sh bash zsh ksh fish command tool bats|.bashrc .bash_profile .bash_logout .bash_aliases .zshrc .zshenv .zprofile .zlogin .profile .kshrc .envrc PKGBUILD APKBUILD|sh bash zsh ksh dash ash fish
PowerShell|programming|ps1 psm1 psd1||pwsh powershell
Batchfile|programming|bat cmd||
R|programming|rd rsx|.Rprofile|Rscript
R Markdown|prose|rmd qmd||
Julia|programming|jl||julia
MATLAB|programming|matlab||
Lua|programming|lua rockspec nse||lua luajit
Haskell|programming|hs hsc lhs||runhaskell runghc
Elixir|programming|ex exs|mix.lock|elixir
Erlang|programming|erl hrl escript|rebar.config|escript
Clojure|programming|clj cljs cljc edn boot||bb clojure
Common Lisp|programming|lisp lsp cl asd||sbcl clisp
Emacs Lisp|programming|el|.emacs .spacemacs|emacs
Scheme|programming|scm ss sld||guile racket
Racket|programming|rkt rktd||
OCaml|programming|ml mli mll mly||ocaml
F#|programming|fsx fsi||
Dart|programming|dart||dart
Zig|programming|zig zon||
Nim|programming|nim nims nimble||nim
Crystal|programming|cr||crystal
Elm|programming|elm||
D|programming|di||rdmd
V|programming|vv vsh||
Verilog|programming|vh||
SystemVerilog|programming|sv svh||
VHDL|programming|vhd vhdl||
Coq|programming|||
Fortran|programming|f f77 f90 f95 f03 f08 for ftn fpp||
COBOL|programming|cbl cob cpy ccp||
Pascal|programming|pas dpr lpr dfm||
Ada|programming|adb ads ada||
Assembly|programming|asm s nasm a51||
GLSL|programming|glsl vert frag geom tesc tese comp vsh fsh shader glslv||
HLSL|programming|hlsl fx fxh||
Metal|programming|metal||
WebAssembly|programming|wat wast||
Solidity|programming|sol||
Visual Basic .NET|programming|vb vbs bas vba||
Apex|programming|apex trigger||
Tcl|programming|tcl tk||tclsh wish
Awk|programming|awk gawk||awk gawk mawk nawk
sed|programming|sed||sed
Makefile|programming|mk mak make|Makefile makefile GNUmakefile BSDmakefile Makefile.am Makefile.in Kbuild|make
CMake|programming|cmake|CMakeLists.txt|
QMake|config|pri||
Meson|config||meson.build meson_options.txt|
Ninja|config|ninja||
Bazel|config|bazel||
Just|config||justfile Justfile .justfile|just
Dockerfile|config|dockerfile|Dockerfile Containerfile|
Nix|programming|nix||
HCL|config|tf tfvars hcl nomad||
Puppet|config|||puppet
Nginx|config|nginxconf vhost|nginx.conf|
Apache Config|config|htaccess|.htaccess httpd.conf apache2.conf|
SQL|programming|sql ddl dml psql pgsql mysql tsql plsql||
PLpgSQL|programming|plpgsql||
Kusto|programming|kql csl||
GraphQL|data|graphql gql graphqls||
Protocol Buffer|data|proto||
Thrift|data|thrift||
HTML|markup|html htm xhtml shtml xht||
Vue|markup|vue||
Svelte|markup|svelte||
Astro|markup|astro||
CSS|markup|css||
SCSS|markup|scss||
Sass|markup|sass||
Less|markup|less||
Stylus|markup|styl||
XML|data|xml xsd xsl xslt rss atom svg xaml plist wsdl xul kml gpx dtd resx csproj vcxproj fsproj nuspec storyboard xib opml xlf xliff jelly ui qrc pom|.classpath .project|
JSON|data|json geojson webmanifest har avsc topojson jsonld|.babelrc .eslintrc .prettierrc .arcconfig composer.lock Pipfile.lock .watchmanconfig|
JSON with Comments|data|jsonc json5 code-workspace sublime-settings sublime-project sublime-keymap|tsconfig.json jsconfig.json .jshintrc .jscsrc devcontainer.json tslint.json launch.json settings.json|
JSON Lines|data|jsonl ndjson||
Jupyter Notebook|data|ipynb||
YAML|data|yml yaml|.clang-format .clang-tidy .gemrc pubspec.lock CITATION.cff|
TOML|data|toml|Pipfile Cargo.lock poetry.lock uv.lock|
INI|config|ini cfg conf prefs desktop service lektorproject|.gitconfig .editorconfig .npmrc .pylintrc .flake8 setup.cfg buildozer.spec|
Java Properties|config|properties||
Dotenv|config|env|.env .env.local .env.example .env.development .env.production .flaskenv|
Ignore List|config|gitignore dockerignore npmignore|.gitignore .dockerignore .npmignore .eslintignore .prettierignore .hgignore .ignore .gitattributes|
Pip Requirements|config||requirements.txt requirements-dev.txt constraints.txt dev-requirements.txt|
CSV|data|csv||
TSV|data|tsv tab||
Markdown|prose|md markdown mdown mkd mdx|contents.lr|
reStructuredText|prose|rst rest||
AsciiDoc|prose|adoc asciidoc asc||
Org|prose|org||
TeX|markup|tex sty ltx latex dtx ins bbx cbx aux toc||
BibTeX|data|bib bibtex||
Vim Script|programming|vim vimrc|.vimrc _vimrc vimrc .gvimrc gvimrc .exrc|
Diff|data|diff patch||
Gettext Catalog|data|po pot||
Handlebars|markup|hbs handlebars mustache||
Jinja|markup|jinja jinja2 j2 njk||
Liquid|markup|liquid||
ERB|markup|erb rhtml||
EJS|markup|ejs||
Pug|markup|pug jade||
Haml|markup|haml||
Twig|markup|twig||
Blade|markup|||
AppleScript|programming|applescript scpt||osascript
Smalltalk|programming|st||
Haxe|programming|hx hxsl||
GDScript|programming|gd||
Cython|programming|||
Starlark|programming|||
Mermaid|markup|mmd mermaid||
Graphviz (DOT)|data|dot gv||
PlantUML|markup|puml plantuml iuml||
ActionScript|programming|as||
CoffeeScript|programming|coffee cson|Cakefile|coffee
LiveScript|programming|ls||lsc
ReScript|programming|res resi||
Reason|programming|re rei||
PureScript|programming|purs||
Idris|programming|idr lidr||
Agda|programming|agda lagda||
Lean|programming|lean||
Standard ML|programming|sml sig fun||
Odin|programming|odin||
Gleam|programming|gleam||
Mojo|programming|mojo||
Cuda|programming|cu cuh||
OpenCL|programming|cl opencl||
Arduino|programming|pde||
AutoHotkey|programming|ahk||
Gherkin|prose|feature||
Robot Framework|programming|robot||
Text|prose|txt text log|README LICENSE LICENCE COPYING AUTHORS CHANGELOG NOTICE TODO INSTALL NEWS CONTRIBUTORS|
"""

LANG_TYPE: dict[str, str] = {}
EXT_MAP: dict[str, str] = {}       # ".py" -> "Python"
FILENAME_MAP: dict[str, str] = {}  # "Dockerfile" -> "Dockerfile"
INTERP_MAP: dict[str, str] = {}    # "python3" -> "Python"
for _line in _TABLE.strip().splitlines():
    _name, _type, _exts, _files, _interps = (_line.split("|") + ["", "", "", ""])[:5]
    LANG_TYPE[_name] = _type
    for _e in _exts.split():
        EXT_MAP.setdefault("." + _e.lower(), _name)   # first row wins on duplicates
    for _f in _files.split():
        FILENAME_MAP.setdefault(_f, _name)
    for _i in _interps.split():
        INTERP_MAP.setdefault(_i, _name)

# "OpenCL" row claims .cl after Common Lisp did; setdefault keeps Common Lisp. Fine: handled as ambiguous below.

COMPOUND_EXT = {  # checked before single extensions (longest suffix wins)
    ".d.ts": "TypeScript", ".d.mts": "TypeScript", ".d.cts": "TypeScript",
    ".blade.php": "Blade", ".html.erb": "ERB", ".html.j2": "Jinja", ".yml.j2": "Jinja", ".yaml.j2": "Jinja",
    ".xml.j2": "Jinja", ".spec.ts": "TypeScript", ".test.ts": "TypeScript", ".config.js": "JavaScript",
    ".html.twig": "Twig", ".tar.gz": None, ".env.local": "Dotenv",
}
FILENAME_PREFIX = [  # Dockerfile.dev, Makefile.win, requirements-prod.txt
    (re.compile(r"^Dockerfile[.\-_]", re.I), "Dockerfile"),
    (re.compile(r"^(GNU)?[Mm]akefile[.\-_]"), "Makefile"),
    (re.compile(r"^requirements[.\-_].*\.txt$"), "Pip Requirements"),
    (re.compile(r"^\.env\."), "Dotenv"),
    (re.compile(r"^docker-compose.*\.ya?ml$"), "YAML"),
    (re.compile(r"^Jenkinsfile[.\-_]"), "Groovy"),
]


def _rx(p, flags=re.M):
    return re.compile(p, flags)


_OBJC = _rx(r"^\s*(@(interface|implementation|protocol|property|end|class|import)\b|#import\s+[<\"])")
_CPP = _rx(r"^\s*(template\s*<|namespace\s+\w+|class\s+\w+[^;]*[{:]|using\s+(namespace|\w+\s*=)|(public|private|protected)\s*:|#include\s*<(vector|string|map|memory|iostream|algorithm|cstd\w+|c\w+|functional|array|optional|utility)>)|\bstd::\w+|\bconstexpr\b|\bnullptr\b|\bvirtual\b")

# ext -> ordered [(language, regex)] ; first match wins ; last entry with regex None is the default.
AMBIGUOUS: dict[str, list] = {
    ".h": [("Objective-C", _OBJC), ("C++", _CPP), ("C", None)],
    ".m": [("Objective-C", _rx(r"^\s*(@(interface|implementation|protocol|property|end|import)\b|#import\s+[<\"]|#include\s+[<\"])|\bNS[A-Z]\w+\s*\*")),
           ("MATLAB", _rx(r"^\s*(function\b|%[^\n{]|classdef\b|end\s*$)|^\s*\w+\s*=\s*\[|\b(zeros|ones|plot|disp|fprintf|numel|linspace)\(")),
           ("Mathematica", _rx(r"\(\*.*\*\)|^\s*BeginPackage\[|:=")),
           ("Mercury", _rx(r"^:- (module|interface|pred|func)\b")),
           ("Objective-C", None)],
    ".pl": [("Prolog", _rx(r"^\s*:-\s|^[a-z]\w*\([^)]*\)\s*(:-|\.\s*$)")),
            ("Raku", _rx(r"^\s*(use\s+v6|my\s+class\s|unit\s+(module|class))")),
            ("Perl", None)],
    ".pm": [("Raku", _rx(r"^\s*(use\s+v6|unit\s+(module|class))")), ("Perl", None)],
    ".t": [("Perl", _rx(r"^\s*(use\s+(strict|warnings|Test::)|my\s+[\$@%])")),
           ("Raku", _rx(r"^\s*use\s+v6")), ("Turing", _rx(r"^\s*(put|get)\s|:=")), ("Perl", None)],
    ".ts": [("XML", _rx(r"\A\s*(<\?xml|<!DOCTYPE\s+TS|<TS\b)")), ("TypeScript", None)],  # binary MPEG-TS never reaches here (not text)
    ".v": [("Verilog", _rx(r"^\s*(module\s+\w+\s*(#\s*\(|\(|;)|endmodule\b|always\s*@|`(timescale|define|include)\b|(input|output|inout)\s+(wire|reg|\[)|assign\s+\w)")),
           ("Coq", _rx(r"^\s*(Require\s+(Import|Export)|Theorem|Lemma|Proof\.|Qed\.|Definition|Fixpoint|Inductive|From\s+\w+\s+Require)\b")),
           ("V", _rx(r"^\s*(module\s+\w+\s*$|fn\s+(\(|\w)|import\s+\w+\s*$|pub\s+(fn|struct)|struct\s+\w+\s*\{)|:=")),
           ("Verilog", None)],
    ".fs": [("GLSL", _rx(r"^\s*(#version\s+\d|precision\s+(low|medium|high)p|uniform\s+\w+|void\s+main\s*\(|(in|out|varying)\s+vec\d)")),
            ("Forth", _rx(r"^:\s+\S+\s.*;\s*$")),
            ("F#", None)],
    ".pp": [("Pascal", _rx(r"^\s*(unit|program|interface|implementation|uses|begin|procedure|function)\b[^{=>]*;?\s*$", re.M | re.I)),
            ("Puppet", None)],
    ".pro": [("QMake", _rx(r"^\s*(QT|TEMPLATE|TARGET|SOURCES|HEADERS|CONFIG|FORMS|RESOURCES)\s*[+\-*]?=")),
             ("Prolog", _rx(r"^\s*:-\s|:-")), ("IDL", _rx(r"^\s*(pro|function)\s+\w+", re.M | re.I)), ("QMake", None)],
    ".d": [("Makefile", _rx(r"\A[^\n:]+\.(o|obj|d)\s*:")),  # compiler-generated dependency files
           ("DTrace", _rx(r"^\s*(\w+:::?\w*|#pragma\s+D\b|dtrace:::)")),
           ("D", None)],
    ".cls": [("TeX", _rx(r"^\s*\\(NeedsTeXFormat|ProvidesClass|LoadClass|RequirePackage|documentclass)\b")),
             ("Apex", _rx(r"^\s*(public|private|global)\s+(with\s+sharing\s+|without\s+sharing\s+|virtual\s+|abstract\s+)*class\b|@(AuraEnabled|isTest)", re.M | re.I)),
             ("Visual Basic 6.0", _rx(r"^\s*(VERSION\s+\d|Attribute\s+VB_|Option\s+Explicit)", re.M | re.I)),
             ("ObjectScript", _rx(r"^\s*Class\s+[\w.]+\s+Extends\b")),
             ("TeX", None)],
    ".cs": [("Smalltalk", _rx(r"^\s*!\w+.*!\s*$|\bsubclass:\s*#")), ("C#", None)],
    ".r": [("Rebol", _rx(r"^\s*REBOL\s*\[", re.M | re.I)), ("R", None)],
    ".rs": [("XML", _rx(r"\A\s*<\?xml")), ("Rust", None)],
    ".inc": [("PHP", _rx(r"<\?php|<\?=")), ("Assembly", _rx(r"^\s*(%define|%macro|\.macro|equ\b|;)", re.M | re.I)),
             ("C++", _CPP), ("C", _rx(r"^\s*#(define|include|ifndef)\b")), ("PHP", None)],
    ".sc": [("Scala", _rx(r"^\s*(import\s+[\w.]+|object\s+\w+|def\s+\w+|val\s+\w+|case\s+class)\b")), ("SuperCollider", None)],
    ".cl": [("OpenCL", _rx(r"\b(__kernel|kernel\s+void|__global|cl_\w+)\b")), ("Common Lisp", None)],
    ".sql": [("PLpgSQL", _rx(r"\$\$|LANGUAGE\s+plpgsql|RAISE\s+NOTICE", re.M | re.I)), ("SQL", None)],
    ".asc": [("PGP", _rx(r"\A-----BEGIN PGP")), ("AsciiDoc", None)],
    ".md": [("Markdown", None)],
    ".txt": [("Text", None)],
    ".gs": [("JavaScript", None)],
    ".mod": [("XML", _rx(r"\A\s*<")), ("Go Module", _rx(r"^(module|go|require)\s")), ("Modula-2", None)],
    ".st": [("HTML", _rx(r"\A\s*<")), ("Smalltalk", None)],
    ".tsx": [("XML", _rx(r"\A\s*<\?xml")), ("TSX", None)],
    ".yaml": [("YAML", None)], ".yml": [("YAML", None)],
    ".json": [("JSON with Comments", _rx(r"^\s*//|/\*")), ("JSON", None)],
    ".conf": [("Nginx", _rx(r"^\s*(server|http|upstream|location\s+\S+)\s*\{|^\s*worker_processes\b")),
              ("Apache Config", _rx(r"^\s*<(VirtualHost|Directory|IfModule)\b")), ("INI", None)],
    ".cfg": [("INI", None)],
    ".bas": [("Visual Basic .NET", None)],
    ".fx": [("HLSL", None)],
    ".e": [("Eiffel", None)],
    ".l": [("Lex", None)], ".y": [("Yacc", None)],
    ".p": [("OpenEdge ABL", None)],
    ".f": [("Forth", _rx(r"^:\s+\S+\s.*;\s*$")), ("Fortran", None)],
    ".s": [("Assembly", None)],
    ".html": [("Jinja", _rx(r"\{%-?\s*(extends|block|include|for|if)\b")), ("HTML", None)],
}
for _lang in {l for v in AMBIGUOUS.values() for l, _ in v}:
    LANG_TYPE.setdefault(_lang, "programming")
LANG_TYPE.update({"PGP": "data", "Mathematica": "programming"})

_SHEBANG = re.compile(rb"\A#!\s*(\S+)([^\n]*)")
_MODELINE = re.compile(r"(?:vim?|ex):\s*(?:set\s+)?.*?\b(?:ft|filetype|syntax)=(\w+)|-\*-\s*(?:mode:\s*)?([\w+\-]+)\s*(?:;.*)?-\*-", re.I)
_MODELINE_ALIAS = {"sh": "Shell", "bash": "Shell", "zsh": "Shell", "python": "Python", "ruby": "Ruby", "perl": "Perl",
                   "javascript": "JavaScript", "js": "JavaScript", "c": "C", "cpp": "C++", "c++": "C++", "yaml": "YAML",
                   "json": "JSON", "make": "Makefile", "makefile": "Makefile", "dockerfile": "Dockerfile", "conf": "INI",
                   "nginx": "Nginx", "lua": "Lua", "tcl": "Tcl", "vim": "Vim Script", "markdown": "Markdown", "toml": "TOML",
                   "xml": "XML", "html": "HTML", "css": "CSS", "php": "PHP", "go": "Go", "rust": "Rust", "java": "Java",
                   "lisp": "Common Lisp", "emacs-lisp": "Emacs Lisp", "scheme": "Scheme", "sql": "SQL", "r": "R"}


def language_from_shebang(head: bytes) -> Optional[str]:
    """`#!/usr/bin/env -S python3 -u` -> Python ; `#!/bin/sh` -> Shell ; unknown -> None."""
    m = _SHEBANG.match(head)
    if not m:
        return None
    prog = os.path.basename(m.group(1).decode("latin-1"))
    args = m.group(2).decode("latin-1").split()
    if prog == "env":  # skip env flags and VAR=value assignments
        args = [a for a in args if not a.startswith("-") and "=" not in a]
        if not args:
            return None
        prog = os.path.basename(args[0])
    base = re.sub(r"[\d.]+$", "", prog) or prog  # python3.12 -> python
    return INTERP_MAP.get(prog) or INTERP_MAP.get(base)


def _mk(name: str, source: str) -> LangResult:
    return LangResult(name, LANG_TYPE.get(name, "programming"), source)


def detect_language(name: str, head: bytes | str | None = None, *, use_pygments: bool = True) -> Optional[LangResult]:
    """name: file name or path.  head: first ~8-16 KB of the file (bytes or str), only needed for
    ambiguous extensions / extensionless files.  Returns None when it is not a recognised language
    (callers then treat a text file as plain prose)."""
    base = os.path.basename(name)
    lower = base.lower()
    if isinstance(head, str):
        text, raw = head, head.encode("utf-8", "replace")
    elif head is not None:
        raw, text = head, head.decode("utf-8", "replace")
    else:
        raw, text = b"", ""

    # 1. exact filename, then prefix patterns
    if base in FILENAME_MAP:
        return _mk(FILENAME_MAP[base], "filename")
    for rx, lang in FILENAME_PREFIX:
        if rx.search(base):
            return _mk(lang, "filename")
    # 2. compound extension
    for suf, lang in COMPOUND_EXT.items():
        if lower.endswith(suf) and lang:
            return _mk(lang, "extension")
    ext = os.path.splitext(lower)[1]
    # 3. ambiguous extension -> content heuristics
    if ext in AMBIGUOUS:
        rules = AMBIGUOUS[ext]
        if text:
            for lang, rx in rules:
                if rx is None or rx.search(text):
                    return _mk(lang, "heuristic" if rx is not None else "extension")
        return _mk(rules[-1][0], "extension")
    # 4. plain extension
    if ext in EXT_MAP:
        return _mk(EXT_MAP[ext], "extension")
    # 5. shebang (extensionless scripts, or unknown extensions)
    if raw:
        lang = language_from_shebang(raw)
        if lang:
            return _mk(lang, "shebang")
        # 6. modeline in the first / last few lines
        m = _MODELINE.search(text[:400]) or _MODELINE.search(text[-400:])
        if m:
            key = (m.group(1) or m.group(2) or "").lower()
            if key in _MODELINE_ALIAS:
                return _mk(_MODELINE_ALIAS[key], "modeline")
    # dotfile "rc" files that had no exact entry: .foorc is almost always config
    # 7. pygments long tail by filename only (no content guessing)
    if use_pygments and (ext or base):
        try:
            from pygments.lexers import find_lexer_class_for_filename
            from pygments.util import ClassNotFound  # noqa: F401
            cls = find_lexer_class_for_filename(base, text or None)
            if cls is not None and cls.name not in ("Text only", "Text output", "E-mail", "MIME", "HTTP", "Tera Term macro", "Groff", "Roff"):
                return LangResult(PYGMENTS_ALIAS.get(cls.name, cls.name), "programming", "pygments")
        except Exception:
            pass
    return None


# pygments lexer name -> linguist-style name (only where they differ); also used by the experiment for fair scoring
PYGMENTS_ALIAS = {
    "Bash": "Shell", "Docker": "Dockerfile", "Matlab": "MATLAB", "verilog": "Verilog", "systemverilog": "SystemVerilog",
    "vhdl": "VHDL", "Terraform": "HCL", "Protocol Buffer": "Protocol Buffer", "vue": "Vue", "Vue": "Vue", "LessCss": "Less",
    "EmacsLisp": "Emacs Lisp", "NASM": "Assembly", "GAS": "Assembly", "Delphi": "Pascal", "VB.net": "Visual Basic .NET",
    "VimL": "Vim Script", "Nginx configuration file": "Nginx", "INI": "INI", "Properties": "Java Properties",
    "FortranFixed": "Fortran", "Text only": None, "JSON-LD": "JSON", "JavaScript+Genshi Text": "JavaScript",
    "GDScript": "GDScript", "Restructured Text": "reStructuredText", "reStructuredText": "reStructuredText",
    "Transact-SQL": "SQL", "MySQL": "SQL", "PostgreSQL SQL dialect": "SQL", "PL/pgSQL": "PLpgSQL", "ReasonML": "Reason",
    "Standard ML": "Standard ML", "FSharp": "F#", "F#": "F#", "Batchfile": "Batchfile", "QML": "QML", "PowerShell": "PowerShell",
    "Debian Control file": "INI", "Jupyter Notebook": "Jupyter Notebook", "Makefile": "Makefile", "Base Makefile": "Makefile",
    "CMake": "CMake", "GLShader": "GLSL", "Objective-C": "Objective-C", "Coq": "Coq", "Rocq": "Coq", "V": "V",
    "Kusto": "Kusto", "HTML+PHP": "PHP", "PHP": "PHP", "Tera Term macro": None, "Groff": None, "TypoScript": None,
    "markdown": "Markdown", "Markdown": "Markdown", "TOML": "TOML", "YAML": "YAML", "Scdoc": None, "ApacheConf": "Apache Config",
    "Common Lisp": "Common Lisp", "Elixir": "Elixir", "Awk": "Awk", "Ruby": "Ruby", "Perl": "Perl", "Perl6": "Raku",
    "HTML": "HTML", "XML": "XML", "CSS": "CSS", "SCSS": "SCSS", "Sass": "Sass", "SQL": "SQL", "TeX": "TeX", "Diff": "Diff",
    "Python 2.x": "Python", "Python": "Python", "Cython": "Cython", "NumPy": "Python", "GraphQL": "GraphQL",
    "Gradle": "Gradle", "Groovy": "Groovy", "Dotenv": "Dotenv", "Desktop file": "INI", "Apex": "Apex", "Puppet": "Puppet",
    "Prolog": "Prolog", "Logtalk": "Prolog", "Qt Linguist": "XML", "COBOL": "COBOL", "COBOLFree": "COBOL",
    "Fortran": "Fortran", "Pip requirements": "Pip Requirements", "Go mod": "Go Module", "JSON": "JSON", "JSONC": "JSON with Comments",
    "JSON5": "JSON with Comments", "JSONLines": "JSON Lines", "Gitignore": "Ignore List", "D": "D", "Swift": "Swift",
    "S": "R", "Rocq Prover": "Coq", "Nimrod": "Nim", "TASM": "Assembly", "REBOL": "Rebol", "Modula-2": "Modula-2",
    "Visual Prolog": "Visual Prolog", "OpenEdge ABL": "OpenEdge ABL", "Mathematica": "Mathematica", "Octave": "MATLAB",
}


if __name__ == "__main__":
    import sys
    print(f"{len(LANG_TYPE)} languages, {len(EXT_MAP)} extensions, {len(FILENAME_MAP)} filenames, "
          f"{len(INTERP_MAP)} interpreters, {len(AMBIGUOUS)} ambiguous extensions with heuristics")
    for p in sys.argv[1:]:
        with open(p, "rb") as f:
            print(p, "->", detect_language(p, f.read(16384)))
