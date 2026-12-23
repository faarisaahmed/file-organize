"""Code projects: which folders are project roots, what kind, which build-output folders they own, the git branch
and the language mix (docs/progress/CODEFOLDERS-CORE.md). Twin: engine/core/projects.js (vectors:
tests/vectors/projects.json).

detect(names) looks at ONE folder listing: `names` are the folder's children, directories with a trailing '/'
('src/', '.git/', 'App.xcodeproj/'), files without. It returns None for an ordinary folder, or
  {"kind": primary kind, "kinds": [every kind found], "markers": [the children that matched], "outputs": [folder
   names that are build output / dependency stores when they are DIRECT children of this folder], "repo": bool}
A folder whose only marker is '.git' is a project of kind 'git' with no outputs (dotfiles repos keep bin/).
Weak markers (Makefile, requirements.txt, environment.yml, *.tf) also sit in personal folders (a thesis with a LaTeX
Makefile), so alone they make no project; next to '.git' they name the kind but own no outputs; next to a real marker
they count fully.
"""
from __future__ import annotations

import re
from typing import Iterable, Optional

# (marker, kind): a plain name matches a FILE child, 'name/' a DIRECTORY child, '*' = any characters; names are
# compared case-insensitively;
# '+' joins markers that must all be present. Order = priority of the primary kind (weak ones last, before git).
MARKERS: tuple[tuple[str, str], ...] = (
    ("Assets/+ProjectSettings/", "unity"), ("*.uproject", "unreal"), ("project.godot", "godot"),
    ("Cargo.toml", "rust"), ("go.mod", "go"), ("pom.xml", "maven"),
    ("build.gradle", "gradle"), ("build.gradle.kts", "gradle"), ("settings.gradle", "gradle"),
    ("settings.gradle.kts", "gradle"), ("gradlew", "gradle"), ("build.sbt", "sbt"), ("project.clj", "clojure"),
    ("deps.edn", "clojure"), ("*.sln", "dotnet"), ("*.csproj", "dotnet"), ("*.fsproj", "dotnet"),
    ("*.vbproj", "dotnet"), ("*.xcodeproj/", "xcode"), ("*.xcworkspace/", "xcode"), ("Package.swift", "swift"),
    ("Podfile", "cocoapods"), ("Cartfile", "carthage"), ("pubspec.yaml", "dart"), ("mix.exs", "elixir"),
    ("rebar.config", "erlang"), ("stack.yaml", "haskell"), ("cabal.project", "haskell"), ("*.cabal", "haskell"),
    ("package.yaml", "haskell"), ("build.zig", "zig"), ("elm.json", "elm"), ("composer.json", "php"),
    ("Gemfile", "ruby"), ("*.gemspec", "ruby"), ("package.json", "node"), ("deno.json", "deno"),
    ("deno.jsonc", "deno"), ("bower.json", "node"), ("pyproject.toml", "python"), ("setup.py", "python"),
    ("setup.cfg", "python"), ("Pipfile", "python"),
    ("CMakeLists.txt", "cmake"), ("meson.build", "meson"), ("configure.ac", "make"), ("Project.toml", "julia"), ("DESCRIPTION+NAMESPACE", "r"),
    ("*.Rproj", "r"), ("hugo.toml", "hugo"), ("hugo.yaml", "hugo"),
    ("WORKSPACE", "bazel"), ("MODULE.bazel", "bazel"), ("flake.nix", "nix"), (".classpath+.project", "eclipse"),
    ("requirements.txt", "python"), ("environment.yml", "python"), ("Makefile", "make"), ("GNUmakefile", "make"),
    ("main.tf", "terraform"), ("*.tf", "terraform"),
    (".git/", "git"), (".git", "git"),
)
WEAK_MARKERS = frozenset(("requirements.txt", "environment.yml", "Makefile", "GNUmakefile", "main.tf", "*.tf"))

# Folder names (compared case-insensitively) that are generated output or dependency stores when they are DIRECT
# children of a project root of that kind; '*' = every kind except 'git'. Unique names (node_modules, .next,
# target-like caches with a dot ...) are in exclusions.SOFT_DIRS instead and need no project.
OUTPUTS: dict[str, tuple[str, ...]] = {
    "*": ("coverage",),
    "unity": ("Library", "Temp", "Logs", "obj", "Build", "Builds", "UserSettings", "MemoryCaptures"),
    "unreal": ("Binaries", "Intermediate", "Saved", "DerivedDataCache"),
    "rust": ("target",), "go": ("bin", "vendor"), "maven": ("target",), "gradle": ("build", "out", "bin"),
    "sbt": ("target",), "clojure": ("target",), "dotnet": ("bin", "obj"), "xcode": ("build",),
    "cocoapods": ("Pods",), "dart": ("build",), "elixir": ("deps",), "haskell": ("dist",), "php": ("vendor",),
    "node": ("build", "dist", "out"), "python": ("build", "dist"), "cmake": ("build", "out"),
    "meson": ("build", "builddir"), "make": ("build", "obj"), "hugo": ("public", "resources"),
    "eclipse": ("bin",),
}
KIND_LABELS = {
    "unity": "Unity", "unreal": "Unreal", "godot": "Godot", "rust": "Rust", "go": "Go", "maven": "Maven",
    "gradle": "Gradle", "sbt": "Scala", "clojure": "Clojure", "dotnet": ".NET", "xcode": "Xcode", "swift": "Swift",
    "cocoapods": "CocoaPods", "carthage": "Carthage", "dart": "Flutter/Dart", "elixir": "Elixir",
    "erlang": "Erlang", "haskell": "Haskell", "zig": "Zig", "elm": "Elm", "php": "PHP", "ruby": "Ruby",
    "node": "JavaScript", "deno": "Deno", "python": "Python", "cmake": "CMake", "meson": "Meson", "make": "Make",
    "julia": "Julia", "r": "R", "terraform": "Terraform", "hugo": "Hugo", "bazel": "Bazel", "nix": "Nix",
    "eclipse": "Eclipse", "git": "Git",
}
# Output names that people also use for hand-written, committed folders (build scripts, a published dist/): when the
# repo has a .gitignore that does not ignore them, git's word is taken and they are kept (exclusions.ScanFilter).
TRUST_GIT = frozenset(("build", "dist", "out", "bin", "obj", "coverage", "public", "resources"))


def _has(marker: str, files: dict, dirs: dict) -> Optional[str]:
    """The child (as listed) that satisfies one marker, or None."""
    is_dir = marker.endswith("/")
    m = marker[:-1] if is_dir else marker
    pool = dirs if is_dir else files
    if "*" in m or "?" in m:
        rx = re.compile(".*".join(re.escape(x) for x in m.casefold().split("*")), re.S)
        hits = [cf for cf in pool if rx.fullmatch(cf)]      # the first in sorted order: listing order varies
        return pool[min(hits)] + ("/" if is_dir else "") if hits else None
    orig = pool.get(m.casefold())
    return None if orig is None else orig + ("/" if is_dir else "")


def detect(names: Iterable[str]) -> Optional[dict]:
    files: dict[str, str] = {}
    dirs: dict[str, str] = {}
    for n in names:
        if n.endswith("/"):
            dirs.setdefault(n[:-1].casefold(), n[:-1])
        else:
            files.setdefault(n.casefold(), n)
    kinds: list[str] = []
    markers: list[str] = []
    strong = False                                  # a marker that is neither weak nor '.git'
    for marker, kind in MARKERS:
        hits = [_has(m, files, dirs) for m in marker.split("+")]
        if all(hits):
            strong = strong or (kind != "git" and marker not in WEAK_MARKERS)
            if kind not in kinds:
                kinds.append(kind)
            for h in hits:
                if h not in markers:
                    markers.append(h)
    if not strong and "git" not in kinds:
        return None
    outs: list[str] = []
    for k in kinds + ["*"] if strong else []:
        for o in OUTPUTS.get(k, ()):
            if o not in outs:
                outs.append(o)
    return {"kind": kinds[0], "kinds": kinds, "markers": markers, "outputs": outs,
            "repo": ".git" in files or ".git" in dirs}


def is_output(project: Optional[dict], name: str) -> bool:
    """True when `name` (a direct child folder of the project root) is one of the project's output folders."""
    if not project:
        return False
    cf = name.casefold()
    return any(o.casefold() == cf for o in project["outputs"])


def parse_git_head(text: Optional[str]) -> dict:
    """.git/HEAD -> {"branch": name or None, "detached": abbreviated commit or None}."""
    s = (text or "").strip()
    if s.startswith("ref:"):
        ref = s[4:].strip()
        return {"branch": ref[11:] if ref.startswith("refs/heads/") else ref, "detached": None}
    if len(s) >= 7 and all(c in "0123456789abcdef" for c in s.lower()):
        return {"branch": None, "detached": s[:7].lower()}
    return {"branch": None, "detached": None}


def language_mix(counts: dict, limit: int = 3, min_share: float = 0.05) -> list[str]:
    """{language: files} -> the main languages, most files first (ties by name), each with at least `min_share`
    of the counted files; at most `limit`. None/'' keys are ignored."""
    items = [(k, int(v)) for k, v in (counts or {}).items() if k and int(v) > 0]
    total = sum(v for _, v in items)
    if not total:
        return []
    items.sort(key=lambda kv: (-kv[1], kv[0]))
    return [k for k, v in items if v / total >= min_share][:max(0, limit)]
