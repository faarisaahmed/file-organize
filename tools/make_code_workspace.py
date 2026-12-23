#!/usr/bin/env python3
"""Synthetic code workspace for the code-folders work (docs/progress/CODEFOLDERS-measure.md). Owner: CODEFOLDERS.

    python tools/make_code_workspace.py generate [--out DIR] [--scale small|200k|1m|<files>] [--seed N] [--fill]
    python tools/make_code_workspace.py measure DIR [--engines mac,web] [--full] [--json OUT]

`generate` writes a realistic "WORKSPACE" folder of ~32 code projects in many languages plus ordinary personal
folders, and next to it (outside the folder, so no scan sees them):
    DIR.labels.tsv      one line per planned entry: rel <TAB> expect <TAB> reason <TAB> kind
    DIR.manifest.json   totals per expect / reason / top-level folder, the projects (name, path, languages,
                        branch, markers) and sentinel paths per reason
`expect` is what a code-folder-aware scan SHOULD do with the entry (the oracle, docs/SPEC.md §7.7 + the
code-folders brief): 'index', 'names_only' or 'skip'; `reason` says why ('vcs', 'deps', 'venv', 'cache', 'build',
'build-ambiguous', 'gitignore', 'git-exclude', 'ignorefile', 'siftignore', 'bundle-inner', 'symlink', 'minified',
'generated', 'lockfile', 'longline', 'sensitive', 'source', 'doc', 'config', 'asset', 'asset-unmanaged',
'personal', 'tracked-ambiguous'). An entry inside a skipped folder carries the OUTERMOST skip reason.
'tracked-ambiguous' marks real, git-tracked source in a folder with an ambiguous name (dotfiles/bin, Rails bin/):
a pure name rule would drop it, a gitignore-aware one keeps it. `kind` is file | symlink | bundle (a bundle row =
one entry, its insides are 'bundle-inner').

Content: source, docs, configs, lockfiles, minified/generated files and the gitignore files are real (small);
the bulk (dependencies, caches, build outputs, .git objects, venv site-packages) is EMPTY unless --fill, so 1M
entries fit in a few GB. Images are a 1x1 PNG. Deterministic for a given --seed and --scale. .git folders are
minimal but valid (HEAD, config, refs, objects), so `git check-ignore` / `git status --ignored` work in them.

Scales (files, approximate): small ~40k, 200k, 1m; or a number of files. The default out dir is
<system temp>/sift-code-workspace-<scale>. `measure` runs the CURRENT engines' scan over DIR and compares what
they keep with the labels: the Mac `pipeline.scan.walk` directly (and with --full the whole add-root pass with
reconcile + DB writes, via tests/py/pipeline/pl_helpers), and the browser `walkHandle` (Chromium handles) and
`walkFiles` (Safari/Firefox snapshot) from site/app/engine/web/fs.js under node with node-fs-backed mocks.
"""
from __future__ import annotations

import argparse
import json
import os
import random
import shutil
import subprocess
import sys
import tempfile
import time
from collections import Counter, defaultdict
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]
PNG_1PX = bytes.fromhex("89504e470d0a1a0a0000000d4948445200000001000000010806000000"
                        "1f15c4890000000d49444154789c6360000002000154a24f5d0000000049454e44ae426082")
SCALES = {"small": 40_000, "200k": 200_000, "1m": 1_000_000}
WORDS = ("alpha bravo cedar delta ember frost grove harbor iris jade kite lumen maple nova onyx pixel quartz "
         "raven sable tide umber vale willow xenon yarrow zephyr atlas beacon cobalt drift echo flint glade halo "
         "index jolt karma lotus mesa nimbus orbit prism quill relay spark tango ultra vortex wave yield zinc").split()
NPM = ("react react-dom lodash axios express chalk commander debug semver uuid yargs zod typescript tslib rxjs "
       "@babel/core @babel/parser @babel/types @types/node @types/react eslint prettier webpack vite rollup esbuild "
       "postcss autoprefixer tailwindcss jest vitest @jest/core ms minimist glob rimraf mkdirp fs-extra "
       "graceful-fs picomatch micromatch braces fill-range to-regex-range is-number source-map acorn "
       "@vue/runtime-core svelte next nuxt date-fns dayjs classnames clsx immer redux zustand").split()
PYPKGS = ("numpy pandas requests urllib3 certifi idna charset_normalizer six setuptools pip wheel pydantic "
          "fastapi starlette uvicorn click jinja2 markupsafe pytest pluggy attrs packaging yaml torch "
          "scipy matplotlib pillow tqdm rich typing_extensions anyio sniffio h11").split()
GEMS = "rails actionpack activerecord activesupport rack puma nokogiri bundler rake thor i18n concurrent-ruby".split()
PHP = "laravel/framework symfony/console symfony/http-kernel monolog/monolog guzzlehttp/guzzle nesbot/carbon".split()

BUNDLE_EXTS = ("app", "photoslibrary", "musiclibrary", "tvlibrary", "imovielibrary", "fcpbundle", "logicx",
               "bundle", "framework", "xcodeproj", "xcworkspace")   # = core/exclusions BUNDLE_EXTS


class Plan:
    """Collects planned entries; `f` scales the bulk. Labels come from a context stack: inside a skip context
    every entry is skip with the outermost skip reason."""

    def __init__(self, f: float, seed: int, fill: bool):
        self.f = f
        self.rng = random.Random(seed)
        self.fill = fill
        self.items: list[tuple] = []          # (rel, data|None, expect, reason, kind, target)
        self.dirs: list[str] = []             # empty dirs to create
        self.ctx: list[tuple[str, str]] = []
        self.projects: list[dict] = []

    # ------------------------------------------------------------------ scaling and names
    def n(self, base: float, lo: int = 1) -> int:
        return max(lo, int(round(base * self.f)))

    def r(self, a: int, b: int) -> int:
        return self.rng.randint(a, b)

    def word(self) -> str:
        return self.rng.choice(WORDS)

    def ident(self, k: int = 2, sep: str = "_") -> str:
        return sep.join(self.word() for _ in range(k))

    def hexs(self, k: int) -> str:
        return "%0*x" % (k, self.rng.getrandbits(4 * k))

    # ------------------------------------------------------------------ labels
    def push(self, expect: str, reason: str):
        if self.ctx and self.ctx[-1][0] == "skip":
            self.ctx.append(self.ctx[-1])
        else:
            self.ctx.append((expect, reason))
        return self

    def __enter__(self):
        return self

    def __exit__(self, *a):
        self.ctx.pop()

    def label(self, expect: str, reason: str) -> tuple[str, str]:
        if self.ctx and self.ctx[-1][0] == "skip":
            return self.ctx[-1]
        return expect, reason

    def file(self, rel: str, data=None, expect: str = "index", reason=None) -> None:
        """reason None = the enclosing context's label (or index/source); inside a skip context always skip."""
        if self.ctx and (self.ctx[-1][0] == "skip" or reason is None):
            e, r = self.ctx[-1]
        elif reason is None:
            e, r = "index", "source"
        else:
            e, r = expect, reason
        self.items.append((rel, data, e, r, "file", None))

    def bulk(self, rel: str) -> None:
        """A file whose content does not matter (deps, caches, outputs): empty unless --fill."""
        self.file(rel, (b"// generated filler\n" if self.fill else None))

    def symlink(self, rel: str, target: str) -> None:
        e, r = self.label("names_only", "symlink")
        self.items.append((rel, None, e, r, "symlink", target))

    def bundle(self, rel: str, inner: list[tuple[str, bytes]]) -> None:
        e, r = self.label("index", "bundle")
        self.items.append((rel, None, e, r, "bundle", None))
        with self.push("skip", "bundle-inner"):
            for sub, data in inner:
                self.file(f"{rel}/{sub}", data)

    def empty_dir(self, rel: str) -> None:
        self.dirs.append(rel)


# ---------------------------------------------------------------------------------------------- content
def src(p: Plan, ext: str, name: str) -> bytes:
    fn = p.ident()
    cls = "".join(w.title() for w in (p.word(), p.word()))
    k = p.r(2, 99)
    t = {
        "py": f'"""{name}: {p.word()} helpers."""\n\n\ndef {fn}(x):\n    return x * {k}\n\n\nclass {cls}:\n'
              f'    def run(self):\n        return {fn}({k})\n',
        "js": f"// {name}\nexport function {fn}(x) {{\n  return x * {k};\n}}\n\nexport class {cls} {{}}\n",
        "ts": f"// {name}\nexport function {fn}(x: number): number {{\n  return x * {k};\n}}\n\n"
              f"export interface {cls} {{ id: string }}\n",
        "tsx": f"import React from 'react';\n\nexport function {cls}() {{\n  return <div>{p.word()} {k}</div>;\n}}\n",
        "rs": f"/// {name}\npub fn {fn}(x: i64) -> i64 {{\n    x * {k}\n}}\n\npub struct {cls};\n",
        "go": f"package {p.word()}\n\n// {cls} does {p.word()}.\nfunc {cls}(x int) int {{\n\treturn x * {k}\n}}\n",
        "java": f"package com.example;\n\npublic class {cls} {{\n    public int {fn}(int x) {{ return x * {k}; }}\n}}\n",
        "kt": f"package com.example\n\nfun {fn}(x: Int): Int = x * {k}\n\nclass {cls}\n",
        "rb": f"# {name}\nclass {cls}\n  def {fn}(x)\n    x * {k}\n  end\nend\n",
        "php": f"<?php\n\nnamespace App;\n\nclass {cls}\n{{\n    public function {fn}($x) {{ return $x * {k}; }}\n}}\n",
        "ex": f"defmodule {cls} do\n  def {fn}(x), do: x * {k}\nend\n",
        "dart": f"// {name}\nint {fn}(int x) => x * {k};\n\nclass {cls} {{}}\n",
        "cpp": f"#include \"{p.word()}.hpp\"\n\nint {fn}(int x) {{ return x * {k}; }}\n",
        "hpp": f"#pragma once\n\nint {fn}(int x);\nstruct {cls} {{ int v = {k}; }};\n",
        "c": f"#include <stdio.h>\n\nint {fn}(int x) {{ return x * {k}; }}\n",
        "hs": f"module {cls} where\n\n{fn} :: Int -> Int\n{fn} x = x * {k}\n",
        "zig": f"pub fn {fn}(x: i64) i64 {{\n    return x * {k};\n}}\n",
        "tf": f"resource \"aws_s3_bucket\" \"{fn}\" {{\n  bucket = \"{p.word()}-{k}\"\n}}\n",
        "elm": f"module {cls} exposing ({fn})\n\n{fn} : Int -> Int\n{fn} x =\n    x * {k}\n",
        "cs": f"using UnityEngine;\n\npublic class {cls} : MonoBehaviour\n{{\n    void Update() {{ }}\n}}\n",
        "gd": f"extends Node2D\n\nfunc {fn}(x):\n\treturn x * {k}\n",
        "swift": f"import Foundation\n\nstruct {cls} {{\n    func {fn}(_ x: Int) -> Int {{ x * {k} }}\n}}\n",
        "sh": f"#!/bin/sh\n# {name}\necho \"{p.word()} {k}\"\n",
        "vue": f"<template><div>{p.word()}</div></template>\n<script setup>\nconst {fn} = {k}\n</script>\n",
        "svelte": f"<script>\n  let {fn} = {k};\n</script>\n<p>{{{fn}}}</p>\n",
        "css": f".{p.word()} {{ color: #{p.hexs(6)}; margin: {k}px; }}\n",
        "html": f"<!doctype html>\n<title>{p.word()}</title>\n<h1>{p.word()} {k}</h1>\n",
        "md": f"# {p.word().title()} {p.word()}\n\nNotes about {p.word()} and {p.word()}, item {k}.\n",
        "json": json.dumps({"name": p.word(), "value": k}) + "\n",
        "toml": f"[{p.word()}]\nvalue = {k}\n",
        "yaml": f"{p.word()}:\n  value: {k}\n",
        "ipynb": json.dumps({"cells": [{"cell_type": "code", "source": [f"import pandas as pd\n{fn} = {k}"]}],
                             "nbformat": 4, "nbformat_minor": 5}) + "\n",
        "tscn": f"[gd_scene format=3]\n\n[node name=\"{cls}\" type=\"Node2D\"]\n",
        "ino": f"void setup() {{}}\nvoid loop() {{ delay({k}); }}\n",
        "tex": f"\\documentclass{{article}}\n\\begin{{document}}\n{p.word()} {k}\n\\end{{document}}\n",
    }.get(ext)
    if t is None:
        t = f"{name} {p.word()} {k}\n"
    return t.encode()


def minified(p: Plan, n: int = 6000) -> bytes:
    parts = []
    while sum(map(len, parts)) < n:
        parts.append(f"function {p.ident(1)}{p.r(0, 999)}(a,b){{return a+b*{p.r(1, 9)}}}var {p.word()}=")
    return ("!" + ";".join(parts) + "\n").encode()


def sourcemap(p: Plan) -> bytes:
    return json.dumps({"version": 3, "sources": ["src/index.ts"], "mappings": "AAAA," * 800}).encode()


def generated(p: Plan, ext: str, tool: str) -> bytes:
    hdr = {"go": f"// Code generated by {tool}. DO NOT EDIT.\n// source: api/{p.word()}.proto\n\npackage api\n",
           "py": f"# -*- coding: utf-8 -*-\n# Generated by the protocol buffer compiler.  DO NOT EDIT!\n"
                 f"# source: {p.word()}.proto\n",
           "dart": "// GENERATED CODE - DO NOT MODIFY BY HAND\n\npart of 'model.dart';\n",
           "ts": f"/* eslint-disable */\n// This file was automatically generated by {tool}.\n// @generated\n",
           "swift": f"// Generated using {tool} — https://github.com/SwiftGen/SwiftGen\n",
           "cs": "// <auto-generated>\n//     This code was generated by a tool.\n// </auto-generated>\n"}.get(ext, "// @generated\n")
    body = "".join(f"\n// field {p.ident()} = {i}" for i in range(p.r(20, 60)))
    return (hdr + body + "\n").encode()


def longline(p: Plan) -> bytes:
    rows = ",".join(f"[{p.r(0, 9999)},{p.r(0, 9999)},\"{p.word()}\"]" for _ in range(1500))
    return f"export const DATA = [{rows}];\n".encode()


def lockfile(p: Plan, kind: str) -> bytes:
    if kind == "npm":
        pk = {f"node_modules/{n}": {"version": f"{p.r(0, 9)}.{p.r(0, 20)}.{p.r(0, 9)}", "integrity": "sha512-" + p.hexs(40)}
              for n in p.rng.sample(NPM, 20)}
        return json.dumps({"name": p.word(), "lockfileVersion": 3, "packages": pk}, indent=2).encode()
    lines = [f"{n} {p.r(0, 9)}.{p.r(0, 20)}.{p.r(0, 9)} sha256:{p.hexs(64)}" for n in p.rng.sample(NPM, 15)]
    return ("# lockfile (" + kind + ")\n" + "\n".join(lines) + "\n").encode()


# ---------------------------------------------------------------------------------------------- building blocks
def git_dir(p: Plan, proj: str, branch: str = "main", exclude: str = "", objects: float = 120) -> None:
    g = f"{proj}/.git"
    with p.push("skip", "vcs"):
        p.file(f"{g}/HEAD", f"ref: refs/heads/{branch}\n".encode())
        p.file(f"{g}/config", b"[core]\n\trepositoryformatversion = 0\n\tfilemode = true\n\tbare = false\n"
                              b"[remote \"origin\"]\n\turl = git@example.invalid:me/" + proj.split("/")[-1].encode()
                              + b".git\n")
        p.file(f"{g}/description", b"Unnamed repository; edit this file 'description' to name the repository.\n")
        p.file(f"{g}/info/exclude", ("# git ls-files --others --exclude-from=.git/info/exclude\n" + exclude).encode())
        for h in ("applypatch-msg", "commit-msg", "pre-commit", "pre-push", "pre-rebase", "prepare-commit-msg",
                  "post-update", "pre-receive", "update", "fsmonitor-watchman", "push-to-checkout"):
            p.file(f"{g}/hooks/{h}.sample", b"#!/bin/sh\nexit 0\n")
        p.file(f"{g}/refs/heads/{branch}", (p.hexs(40) + "\n").encode())
        p.file(f"{g}/refs/remotes/origin/{branch}", (p.hexs(40) + "\n").encode())
        p.empty_dir(f"{g}/refs/tags")
        p.file(f"{g}/logs/HEAD", f"0000 {p.hexs(40)} Me <me@example.invalid> 1700000000 +0000\tcommit\n".encode())
        p.file(f"{g}/packed-refs", b"# pack-refs with: peeled fully-peeled sorted\n")
        for _ in range(p.r(1, 3)):
            h = p.hexs(40)
            p.bulk(f"{g}/objects/pack/pack-{h}.pack")
            p.bulk(f"{g}/objects/pack/pack-{h}.idx")
        p.empty_dir(f"{g}/objects/info")
        for _ in range(p.n(objects * p.rng.uniform(0.5, 1.5))):
            h = p.hexs(40)
            p.bulk(f"{g}/objects/{h[:2]}/{h[2:]}")


def gitignore(p: Plan, rel: str, lines: list[str]) -> None:
    p.file(rel, ("\n".join(lines) + "\n").encode(), "index", "config")


def node_modules(p: Plan, base: str, pkgs: float = 60, depth: int = 3, pnpm: bool = False) -> None:
    """A node_modules tree: packages with lib files, nested node_modules (npm2-style deep chains), .bin symlinks."""
    nm = f"{base}/node_modules"
    with p.push("skip", "deps"):
        names = [p.rng.choice(NPM) + ("" if i < len(NPM) else f"-{i}") for i in range(p.n(pkgs))]
        for nm_name in dict.fromkeys(names):
            root = f"{nm}/.pnpm/{nm_name.replace('/', '+')}@{p.r(1, 9)}.{p.r(0, 9)}.0/node_modules/{nm_name}" \
                if pnpm else f"{nm}/{nm_name}"
            _npm_pkg(p, root, depth)
        p.file(f"{nm}/.package-lock.json", lockfile(p, "npm"))
        for b in ("tsc", "eslint", "vite", "jest")[: p.r(1, 4)]:
            p.symlink(f"{nm}/.bin/{b}", f"../{b}/bin/{b}.js")


def _npm_pkg(p: Plan, root: str, depth: int) -> None:
    p.bulk(f"{root}/package.json")
    p.bulk(f"{root}/README.md")
    p.bulk(f"{root}/LICENSE")
    p.bulk(f"{root}/index.js")
    for _ in range(p.r(2, 14)):
        sub = p.rng.choice(("lib", "dist", "cjs", "esm", "src", "build", "lib/internal"))
        nm = p.ident(1) + str(p.r(0, 99))
        p.bulk(f"{root}/{sub}/{nm}.js")
        if p.rng.random() < 0.5:
            p.bulk(f"{root}/{sub}/{nm}.d.ts")
        if p.rng.random() < 0.3:
            p.bulk(f"{root}/{sub}/{nm}.js.map")
    if depth > 0 and p.rng.random() < 0.35:
        for _ in range(p.r(1, 3)):
            _npm_pkg(p, f"{root}/node_modules/{p.rng.choice(NPM)}-{p.r(0, 9)}", depth - 1)


def venv(p: Plan, rel: str, py: str = "3.11", pkgs: float = 25, conda: bool = False) -> None:
    """A Python virtualenv (pyvenv.cfg marker) or a conda env (conda-meta marker)."""
    with p.push("skip", "venv"):
        if conda:
            for i in range(p.n(pkgs / 2)):
                p.bulk(f"{rel}/conda-meta/{p.rng.choice(PYPKGS)}-{i}.{p.r(0, 9)}-py_0.json")
            p.file(f"{rel}/conda-meta/history", b"==> 2024-01-01 <==\n")
        else:
            p.file(f"{rel}/pyvenv.cfg", f"home = /usr/local/bin\ninclude-system-site-packages = false\n"
                                        f"version = {py}.4\n".encode())
        for b in ("python", f"python{py}", "pip", "activate", "activate.fish"):
            p.bulk(f"{rel}/bin/{b}")
        sp = f"{rel}/lib/python{py}/site-packages"
        for i in range(p.n(pkgs)):
            pk = p.rng.choice(PYPKGS) + (f"_{i}" if i >= len(PYPKGS) else "")
            for _ in range(p.r(3, 18)):
                m = p.ident(1) + str(p.r(0, 99))
                sub = p.rng.choice(("", "core/", "utils/", "_vendor/", "tests/"))
                p.bulk(f"{sp}/{pk}/{sub}{m}.py")
                p.bulk(f"{sp}/{pk}/{sub}__pycache__/{m}.cpython-{py.replace('.', '')}.pyc")
            for meta in ("METADATA", "RECORD", "WHEEL", "top_level.txt"):
                p.bulk(f"{sp}/{pk}-{p.r(0, 9)}.{p.r(0, 9)}.dist-info/{meta}")
        p.bulk(f"{rel}/include/site/python{py}/greenlet/greenlet.h")


def many(p: Plan, rel_dir: str, base: float, ext: str, kind: str = "src", lo: int = 1, names=None,
         expect: str = "index", reason=None) -> None:
    for i in range(p.n(base, lo)):
        nm = (names[i % len(names)] + (str(i // len(names)) if i >= len(names) else "")) if names else \
            f"{p.ident(2, '_' if ext in ('py', 'rs', 'rb', 'ex', 'go', 'c', 'cpp', 'hpp', 'zig', 'hs') else '-')}{i}"
        rel = f"{rel_dir}/{nm}.{ext}" if ext else f"{rel_dir}/{nm}"
        if kind == "bulk":
            p.file(rel, b"// generated filler\n" if p.fill else None, expect, reason)
        elif kind == "png":
            p.file(rel, PNG_1PX, expect, reason)
        elif kind == "asset":
            p.file(rel, None, expect, reason)
        else:
            p.file(rel, src(p, ext, nm), expect, reason)


def project(p: Plan, rel: str, langs: list[str], branch=None, markers=()) -> None:
    p.projects.append({"name": rel.split("/")[-1], "path": rel, "languages": langs, "branch": branch,
                       "markers": list(markers)})


# ---------------------------------------------------------------------------------------------- the projects
def proj_next(p: Plan, P: str) -> None:
    project(p, P, ["TypeScript", "CSS"], "main", ["package.json", ".git"])
    git_dir(p, P)
    gitignore(p, f"{P}/.gitignore", ["node_modules/", "/.next/", "/out/", "/coverage", ".turbo", ".env*.local",
                                     "*.log", "npm-debug.log*", "/build"])
    p.file(f"{P}/package.json", src(p, "json", "package"), "index", "config")
    p.file(f"{P}/tsconfig.json", src(p, "json", "tsconfig"), "index", "config")
    p.file(f"{P}/next.config.js", src(p, "js", "next.config"))
    p.file(f"{P}/README.md", src(p, "md", "README"), "index", "doc")
    p.file(f"{P}/package-lock.json", lockfile(p, "npm"), "names_only", "lockfile")
    p.file(f"{P}/.env.example", b"API_URL=\n", "names_only", "sensitive")
    p.file(f"{P}/.env.local", b"API_KEY=sk-test-123\n", "skip", "gitignore")
    p.file(f"{P}/npm-debug.log", b"0 info it worked\n", "skip", "gitignore")
    for d in ("app", "components", "lib", "hooks", "app/dashboard", "app/settings"):
        many(p, f"{P}/src/{d}", 8, p.rng.choice(("tsx", "ts")))
    many(p, f"{P}/public/images", 12, "png", "png", reason="asset")
    p.file(f"{P}/src/lib/generated/graphql.ts", generated(p, "ts", "graphql-codegen"), "names_only", "generated")
    node_modules(p, P, 70, 4)
    with p.push("skip", "build"):
        for sub in ("cache/webpack/client-production", "server/app", "static/chunks", "static/css"):
            many(p, f"{P}/.next/{sub}", 40, "js", "bulk")
    with p.push("skip", "build-ambiguous"):
        many(p, f"{P}/out/_next/static", 20, "js", "bulk")
        many(p, f"{P}/build", 6, "js", "bulk")
    with p.push("skip", "cache"):
        many(p, f"{P}/.turbo/cache", 15, "tar.zst", "bulk")
        many(p, f"{P}/coverage/lcov-report", 20, "html", "bulk")
        p.bulk(f"{P}/coverage/lcov.info")


def proj_fastapi(p: Plan, P: str) -> None:
    project(p, P, ["Python"], "dev", ["pyproject.toml", ".git"])
    git_dir(p, P, "dev")
    gitignore(p, f"{P}/.gitignore", ["__pycache__/", "*.py[cod]", ".venv/", "build/", "dist/", "*.egg-info/",
                                     ".mypy_cache/", ".pytest_cache/", ".ruff_cache/", "htmlcov/", ".coverage",
                                     ".coverage.*", ".env"])
    p.file(f"{P}/pyproject.toml", src(p, "toml", "pyproject"), "index", "config")
    p.file(f"{P}/poetry.lock", lockfile(p, "poetry"), "names_only", "lockfile")
    p.file(f"{P}/README.md", src(p, "md", "README"), "index", "doc")
    p.file(f"{P}/.env", b"DATABASE_URL=postgres://u:p@localhost/db\n", "skip", "gitignore")
    for d in ("src/pocket_api", "src/pocket_api/routes", "src/pocket_api/models", "tests"):
        many(p, f"{P}/{d}", 9, "py")
        with p.push("skip", "cache"):
            many(p, f"{P}/{d}/__pycache__", 9, "cpython-311.pyc", "bulk")
    venv(p, f"{P}/.venv", "3.11", 40)
    with p.push("skip", "cache"):
        many(p, f"{P}/.mypy_cache/3.11/pocket_api", 40, "data.json", "bulk")
        many(p, f"{P}/.pytest_cache/v/cache", 3, "txt", "bulk")
        p.bulk(f"{P}/.ruff_cache/0.4.1/{p.hexs(16)}")
        p.file(f"{P}/.ruff_cache/CACHEDIR.TAG", b"Signature: 8a477f597d28d172789f06886806bc55\n")
        many(p, f"{P}/htmlcov", 15, "html", "bulk")
        p.file(f"{P}/.coverage", None, "skip", "gitignore")
    with p.push("skip", "build"):
        many(p, f"{P}/src/pocket_api.egg-info", 1, "txt", "bulk", names=["PKG-INFO", "SOURCES", "top_level"])
    with p.push("skip", "build-ambiguous"):
        many(p, f"{P}/build/lib/pocket_api", 20, "py", "bulk")
        p.bulk(f"{P}/dist/pocket_api-0.3.0-py3-none-any.whl")
        p.bulk(f"{P}/dist/pocket_api-0.3.0.tar.gz")


def proj_rust(p: Plan, P: str) -> None:
    project(p, P, ["Rust"], "main", ["Cargo.toml", ".git"])
    git_dir(p, P)
    gitignore(p, f"{P}/.gitignore", ["/target", "**/*.rs.bk"])
    p.file(f"{P}/Cargo.toml", src(p, "toml", "Cargo"), "index", "config")
    p.file(f"{P}/Cargo.lock", lockfile(p, "cargo"), "names_only", "lockfile")
    for d in ("src", "src/vm", "src/parser", "benches", "tests", "examples"):
        many(p, f"{P}/{d}", 8, "rs")
    with p.push("skip", "build-ambiguous"):
        for prof in ("debug", "release"):
            for _ in range(p.n(30)):
                crate = f"{p.ident(1)}-{p.hexs(16)}"
                p.bulk(f"{P}/target/{prof}/deps/lib{crate}.rlib")
                p.bulk(f"{P}/target/{prof}/deps/{crate}.d")
                p.bulk(f"{P}/target/{prof}/.fingerprint/{crate}/lib-{crate.split('-')[0]}")
                p.bulk(f"{P}/target/{prof}/.fingerprint/{crate}/invoked.timestamp")
                if p.rng.random() < 0.3:
                    p.bulk(f"{P}/target/{prof}/build/{crate}/output")
                    p.bulk(f"{P}/target/{prof}/build/{crate}/out/bindings.rs")
            for _ in range(p.n(25)):
                p.bulk(f"{P}/target/{prof}/incremental/rustbox-{p.hexs(13)}/s-{p.hexs(20)}/{p.hexs(8)}.o")
        p.file(f"{P}/target/CACHEDIR.TAG", b"Signature: 8a477f597d28d172789f06886806bc55\n")


def proj_go(p: Plan, P: str) -> None:
    project(p, P, ["Go"], "main", ["go.mod", ".git"])
    git_dir(p, P)
    gitignore(p, f"{P}/.gitignore", ["/bin/", "*.exe", "*.test", "coverage.out"])
    p.file(f"{P}/go.mod", b"module example.invalid/gopher-cli\n\ngo 1.22\n", "index", "config")
    p.file(f"{P}/go.sum", lockfile(p, "gosum"), "names_only", "lockfile")
    for d in ("cmd/gopher", "internal/store", "internal/http", "pkg/client"):
        many(p, f"{P}/{d}", 7, "go")
    for nm in ("user", "billing", "events"):
        p.file(f"{P}/api/{nm}.proto", f"syntax = \"proto3\";\nmessage {nm.title()} {{}}\n".encode(), "index", "source")
        p.file(f"{P}/api/{nm}.pb.go", generated(p, "go", "protoc-gen-go"), "names_only", "generated")
        p.file(f"{P}/api/{nm}_grpc.pb.go", generated(p, "go", "protoc-gen-go-grpc"), "names_only", "generated")
    p.file(f"{P}/internal/store/mock_store.go", generated(p, "go", "MockGen"), "names_only", "generated")
    with p.push("skip", "build-ambiguous"):
        for mod in ("github.com/spf13/cobra", "golang.org/x/sys/unix", "google.golang.org/protobuf/proto",
                    "github.com/stretchr/testify/assert"):
            many(p, f"{P}/vendor/{mod}", 25, "go", "bulk")
        p.file(f"{P}/vendor/modules.txt", b"# github.com/spf13/cobra v1.8.0\n")
        p.bulk(f"{P}/bin/gopher")
        p.bulk(f"{P}/bin/gopher-linux-amd64")


def proj_maven(p: Plan, P: str) -> None:
    project(p, P, ["Java"], "master", ["pom.xml", ".git"])
    git_dir(p, P, "master")
    gitignore(p, f"{P}/.gitignore", ["target/", ".idea/", "*.iml"])
    p.file(f"{P}/pom.xml", b"<project><modelVersion>4.0.0</modelVersion></project>\n", "index", "config")
    for d in ("main/java/com/example/ledger", "main/java/com/example/ledger/api", "test/java/com/example/ledger"):
        many(p, f"{P}/src/{d}", 10, "java")
    p.file(f"{P}/src/main/resources/application.yml", src(p, "yaml", "app"), "index", "config")
    with p.push("skip", "build-ambiguous"):
        many(p, f"{P}/target/classes/com/example/ledger", 60, "class", "bulk")
        many(p, f"{P}/target/test-classes/com/example/ledger", 20, "class", "bulk")
        many(p, f"{P}/target/surefire-reports", 20, "xml", "bulk")
        p.bulk(f"{P}/target/ledger-service-1.0.jar")
    with p.push("skip", "gitignore"):
        many(p, f"{P}/.idea", 1, "xml", "bulk", names=["workspace", "misc", "modules", "vcs"])
        p.bulk(f"{P}/ledger-service.iml")


def proj_mcmod(p: Plan, P: str) -> None:
    """A Minecraft mod (Gradle): many texture/model assets that ARE source, plus run/ and build/ junk."""
    project(p, P, ["Java", "JSON"], "1.20.x", ["build.gradle", ".git"])
    git_dir(p, P, "1.20.x", objects=400)
    gitignore(p, f"{P}/.gitignore", ["# gradle", ".gradle/", "build/", "out/", "# minecraft", "run/", "logs/",
                                     "*.launch", "# idea", ".idea/", "*.iml"])
    p.file(f"{P}/build.gradle", b"plugins { id 'net.minecraftforge.gradle' version '6.+' }\n", "index", "config")
    p.file(f"{P}/settings.gradle", b"rootProject.name = 'blockymod'\n", "index", "config")
    p.file(f"{P}/gradle.properties", b"org.gradle.jvmargs=-Xmx3G\n", "index", "config")
    p.file(f"{P}/gradlew", b"#!/bin/sh\n# gradle wrapper\n", "index", "source")
    p.bulk(f"{P}/gradle/wrapper/gradle-wrapper.jar")
    many(p, f"{P}/src/main/java/com/me/blockymod", 30, "java")
    A = f"{P}/src/main/resources/assets/blockymod"
    many(p, f"{A}/textures/block", 150, "png", "png", reason="asset")
    many(p, f"{A}/textures/item", 120, "png", "png", reason="asset")
    many(p, f"{A}/models/block", 150, "json", reason="asset")
    many(p, f"{A}/models/item", 120, "json", reason="asset")
    many(p, f"{A}/blockstates", 150, "json", reason="asset")
    many(p, f"{A}/sounds", 30, "ogg", "asset", reason="asset")
    many(p, f"{A}/lang", 1, "json", names=["en_us", "de_de", "fr_fr", "ja_jp"], reason="asset")
    many(p, f"{P}/src/generated/resources/data/blockymod/loot_tables/blocks", 100, "json", reason="asset")
    with p.push("skip", "cache"):
        many(p, f"{P}/.gradle/8.4/fileHashes", 1, "bin", "bulk", names=["fileHashes", "resourceHashesCache"])
        many(p, f"{P}/.gradle/caches/transforms-3/{p.hexs(32)}", 150, "jar", "bulk")
    with p.push("skip", "build-ambiguous"):
        many(p, f"{P}/build/classes/java/main/com/me/blockymod", 60, "class", "bulk")
        many(p, f"{P}/build/resources/main/assets/blockymod/textures/block", 150, "png", "bulk")
        many(p, f"{P}/build/tmp/compileJava", 2, "bin", "bulk")
        p.bulk(f"{P}/build/libs/blockymod-1.0.jar")
    with p.push("skip", "gitignore"):
        many(p, f"{P}/run/saves/New World/region", 60, "mca", "bulk")
        many(p, f"{P}/run/config", 25, "toml", "bulk")
        many(p, f"{P}/run/logs", 20, "log.gz", "bulk")
        many(p, f"{P}/run/mods", 10, "jar", "bulk")


def proj_unity(p: Plan, P: str) -> None:
    project(p, P, ["C#", "ShaderLab"], "main", [".git", "ProjectSettings/ProjectVersion.txt"])
    git_dir(p, P, objects=500)
    gitignore(p, f"{P}/.gitignore", ["/[Ll]ibrary/", "/[Tt]emp/", "/[Oo]bj/", "/[Bb]uild/", "/[Bb]uilds/",
                                     "/[Ll]ogs/", "/[Uu]ser[Ss]ettings/", "*.csproj", "*.sln", "*.pidb.meta",
                                     "sysinfo.txt", "crashlytics-build.properties"])
    p.file(f"{P}/ProjectSettings/ProjectVersion.txt", b"m_EditorVersion: 2022.3.10f1\n", "index", "config")
    many(p, f"{P}/ProjectSettings", 1, "asset", names=["TagManager", "InputManager", "QualitySettings"],
         reason="config")
    p.file(f"{P}/Packages/manifest.json", src(p, "json", "manifest"), "index", "config")
    p.file(f"{P}/Packages/packages-lock.json", lockfile(p, "npm"), "names_only", "lockfile")
    for d, ext, k, base in (("Scripts", "cs", "src", 60), ("Scripts/AI", "cs", "src", 25),
                            ("Textures", "png", "png", 200), ("Audio", "wav", "asset", 60),
                            ("Models", "fbx", "asset", 80), ("Materials", "mat", "asset", 80),
                            ("Prefabs", "prefab", "asset", 100), ("Scenes", "unity", "asset", 6)):
        names = [f"{p.ident(2, '')}{i}" for i in range(p.n(base))]
        for nm in names:
            rel = f"{P}/Assets/{d}/{nm}.{ext}"
            if k == "src":
                p.file(rel, src(p, ext, nm))
            elif k == "png":
                p.file(rel, PNG_1PX, "index", "asset")
            else:
                p.file(rel, None, "index", "asset")
            p.file(rel + ".meta", f"fileFormatVersion: 2\nguid: {p.hexs(32)}\n".encode(), "index", "asset")
    p.file(f"{P}/Assets/Scripts/Generated/InputActions.cs", generated(p, "cs", "Unity Input System"),
           "names_only", "generated")
    with p.push("skip", "gitignore"):
        for _ in range(p.n(900)):
            h = p.hexs(32)
            p.bulk(f"{P}/Library/Artifacts/{h[:2]}/{h}")
        many(p, f"{P}/Library/ScriptAssemblies", 20, "dll", "bulk")
        many(p, f"{P}/Library/PackageCache/com.unity.textmeshpro@3.0.6/Scripts/Runtime", 80, "cs", "bulk")
        many(p, f"{P}/Library/ShaderCache", 120, "bin", "bulk")
        many(p, f"{P}/Temp/Bee", 60, "dag", "bulk")
        many(p, f"{P}/Logs", 10, "log", "bulk")
        many(p, f"{P}/UserSettings", 3, "asset", "bulk")
        many(p, f"{P}", 1, "csproj", "bulk", names=["Assembly-CSharp", "Assembly-CSharp-Editor"])
    with p.push("skip", "build-ambiguous"):
        many(p, f"{P}/obj/Debug", 30, "cache", "bulk")


def proj_godot(p: Plan, P: str) -> None:
    project(p, P, ["GDScript"], "jam", [".git", "project.godot"])
    git_dir(p, P, "jam")
    gitignore(p, f"{P}/.gitignore", [".godot/", "/android/", "export_presets.cfg", "*.translation"])
    p.file(f"{P}/project.godot", b"config_version=5\n[application]\nconfig/name=\"Jam\"\n", "index", "config")
    many(p, f"{P}/scripts", 25, "gd")
    many(p, f"{P}/scenes", 20, "tscn")
    many(p, f"{P}/assets/sprites", 160, "png", "png", reason="asset")
    many(p, f"{P}/assets/sfx", 60, "ogg", "asset", reason="asset")
    with p.push("skip", "gitignore"):
        many(p, f"{P}/.godot/imported", 220, "ctex", "bulk")
        many(p, f"{P}/.godot/editor", 10, "cfg", "bulk")


def proj_ios(p: Plan, P: str) -> None:
    project(p, P, ["Swift", "Objective-C"], "main", ["SwiftNotes.xcodeproj", "Podfile", ".git"])
    git_dir(p, P)
    gitignore(p, f"{P}/.gitignore", ["xcuserdata/", "build/", "DerivedData/", "Pods/", "Carthage/Build/",
                                     "*.xcuserstate"])
    p.bundle(f"{P}/SwiftNotes.xcodeproj", [("project.pbxproj", b"// !$*UTF8*$!\n{}\n"),
                                           ("project.xcworkspace/contents.xcworkspacedata", b"<Workspace/>\n"),
                                           ("xcuserdata/me.xcuserdatad/xcschemes/xcschememanagement.plist", b"")])
    p.file(f"{P}/Podfile", b"platform :ios, '16.0'\npod 'Alamofire'\n", "index", "config")
    p.file(f"{P}/Podfile.lock", lockfile(p, "pods"), "names_only", "lockfile")
    p.file(f"{P}/Cartfile.resolved", lockfile(p, "carthage"), "names_only", "lockfile")
    for d in ("SwiftNotes", "SwiftNotes/Views", "SwiftNotes/Models", "SwiftNotesTests"):
        many(p, f"{P}/{d}", 10, "swift")
    many(p, f"{P}/SwiftNotes/Assets.xcassets/AppIcon.appiconset", 12, "png", "png", reason="asset")
    p.file(f"{P}/SwiftNotes/Generated/Strings.swift", generated(p, "swift", "SwiftGen"), "names_only", "generated")
    with p.push("skip", "deps"):
        for pod in ("Alamofire", "SnapKit", "Kingfisher", "Firebase", "GoogleUtilities", "nanopb"):
            many(p, f"{P}/Pods/{pod}/Sources", 30, "swift", "bulk")
        p.bulk(f"{P}/Pods/Manifest.lock")
        many(p, f"{P}/Carthage/Build/iOS/Realm.framework/Headers", 40, "h", "bulk")
    many(p, f"{P}/Carthage/Checkouts/Realm/Sources", 8, "swift", reason="source")   # tracked checkouts
    with p.push("skip", "build-ambiguous"):
        many(p, f"{P}/build/Release-iphoneos/SwiftNotes.build/Objects-normal/arm64", 50, "o", "bulk")


def proj_rails(p: Plan, P: str) -> None:
    project(p, P, ["Ruby", "JavaScript"], "main", ["Gemfile", ".git"])
    git_dir(p, P)
    gitignore(p, f"{P}/.gitignore", ["/.bundle", "/log/*", "!/log/.keep", "/tmp/*", "!/tmp/.keep", "/storage/*",
                                     "/public/assets", "/node_modules", "/vendor/bundle", ".byebug_history",
                                     "/config/master.key"])
    p.file(f"{P}/Gemfile", b"source 'https://rubygems.org'\ngem 'rails', '~> 7.1'\n", "index", "config")
    p.file(f"{P}/Gemfile.lock", lockfile(p, "gem"), "names_only", "lockfile")
    for d in ("app/models", "app/controllers", "app/views/posts", "app/helpers", "config", "db/migrate", "test"):
        many(p, f"{P}/{d}", 8, "rb")
    for b in ("rails", "rake", "setup", "dev"):   # tracked bin/ scripts in a project: real source
        p.file(f"{P}/bin/{b}", f"#!/usr/bin/env ruby\n# bin/{b}\nrequire_relative '../config/boot'\n".encode(),
               "index", "tracked-ambiguous")
    p.file(f"{P}/log/.keep", b"", "index", "config")
    p.file(f"{P}/tmp/.keep", b"", "index", "config")
    p.file(f"{P}/config/master.key", b"0123456789abcdef0123456789abcdef\n", "skip", "gitignore")
    with p.push("skip", "deps"):
        for gem in GEMS:
            many(p, f"{P}/vendor/bundle/ruby/3.2.0/gems/{gem}-{p.r(1, 7)}.{p.r(0, 9)}.0/lib/{gem}", 18, "rb", "bulk")
        many(p, f"{P}/vendor/bundle/ruby/3.2.0/specifications", 12, "gemspec", "bulk")
    node_modules(p, P, 15, 2)
    with p.push("skip", "gitignore"):
        many(p, f"{P}/log", 3, "log", "bulk", names=["development", "test", "production"])
        many(p, f"{P}/tmp/cache/bootsnap/compile-cache-iseq", 80, "bin", "bulk")
        many(p, f"{P}/public/assets", 25, "js", "bulk")
        p.file(f"{P}/.bundle/config", b"BUNDLE_PATH: \"vendor/bundle\"\n")


def proj_laravel(p: Plan, P: str) -> None:
    project(p, P, ["PHP", "Blade"], "main", ["composer.json", ".git"])
    git_dir(p, P)
    gitignore(p, f"{P}/.gitignore", ["/node_modules", "/public/build", "/public/hot", "/storage/*.key", "/vendor",
                                     ".env", ".phpunit.result.cache"])
    p.file(f"{P}/composer.json", src(p, "json", "composer"), "index", "config")
    p.file(f"{P}/composer.lock", lockfile(p, "composer"), "names_only", "lockfile")
    p.file(f"{P}/artisan", b"#!/usr/bin/env php\n<?php\n// artisan\n", "index", "source")
    for d in ("app/Http/Controllers", "app/Models", "routes", "database/migrations", "tests/Feature"):
        many(p, f"{P}/{d}", 8, "php")
    many(p, f"{P}/resources/views", 12, "blade.php")
    with p.push("skip", "build-ambiguous"):
        for pk in PHP:
            many(p, f"{P}/vendor/{pk}/src", 45, "php", "bulk")
        p.file(f"{P}/vendor/autoload.php", b"<?php // autoload\n")
        many(p, f"{P}/vendor/composer", 1, "php", "bulk", names=["autoload_classmap", "autoload_real",
                                                                  "ClassLoader", "installed"])
    with p.push("skip", "gitignore"):
        many(p, f"{P}/public/build/assets", 10, "js", "bulk")
    gitignore(p, f"{P}/storage/framework/views/.gitignore", ["*", "!.gitignore"])
    many(p, f"{P}/storage/framework/views", 30, "php", "bulk", expect="skip", reason="gitignore")


def proj_phoenix(p: Plan, P: str) -> None:
    project(p, P, ["Elixir"], "main", ["mix.exs", ".git"])
    git_dir(p, P)
    gitignore(p, f"{P}/.gitignore", ["/_build/", "/cover/", "/deps/", "/doc/", "erl_crash.dump", "*.ez",
                                     "/assets/node_modules/", "/priv/static/assets/"])
    p.file(f"{P}/mix.exs", src(p, "ex", "mix"), "index", "config")
    p.file(f"{P}/mix.lock", lockfile(p, "mix"), "names_only", "lockfile")
    for d in ("lib/chat", "lib/chat_web/live", "lib/chat_web/components", "test/chat"):
        many(p, f"{P}/{d}", 8, "ex")
    with p.push("skip", "build"):
        for env in ("dev", "test"):
            many(p, f"{P}/_build/{env}/lib/chat/ebin", 40, "beam", "bulk")
            many(p, f"{P}/_build/{env}/lib/phoenix/ebin", 40, "beam", "bulk")
    with p.push("skip", "build-ambiguous"):
        for dep in ("phoenix", "phoenix_live_view", "ecto", "plug", "jason", "telemetry"):
            many(p, f"{P}/deps/{dep}/lib", 25, "ex", "bulk")
    node_modules(p, f"{P}/assets", 12, 2)


def proj_flutter(p: Plan, P: str) -> None:
    project(p, P, ["Dart"], "main", ["pubspec.yaml", ".git"])
    git_dir(p, P)
    gitignore(p, f"{P}/.gitignore", [".dart_tool/", ".packages", "build/", ".flutter-plugins",
                                     ".flutter-plugins-dependencies", "/ios/Pods/", "**/android/.gradle"])
    p.file(f"{P}/pubspec.yaml", src(p, "yaml", "pubspec"), "index", "config")
    p.file(f"{P}/pubspec.lock", lockfile(p, "pub"), "names_only", "lockfile")
    for d in ("lib", "lib/models", "lib/screens", "lib/widgets", "test"):
        many(p, f"{P}/{d}", 8, "dart")
    for nm in ("habit", "streak", "reminder"):
        p.file(f"{P}/lib/models/{nm}.g.dart", generated(p, "dart", "json_serializable"), "names_only", "generated")
        p.file(f"{P}/lib/models/{nm}.freezed.dart", generated(p, "dart", "freezed"), "names_only", "generated")
    with p.push("skip", "cache"):
        many(p, f"{P}/.dart_tool/build/generated", 60, "dart", "bulk")
        p.file(f"{P}/.dart_tool/package_config.json", b"{}\n")
    with p.push("skip", "build-ambiguous"):
        many(p, f"{P}/build/app/intermediates/merged_assets", 80, "bin", "bulk")
        many(p, f"{P}/build/app/outputs/flutter-apk", 2, "apk", "bulk")
    with p.push("skip", "deps"):
        many(p, f"{P}/ios/Pods/Flutter", 30, "h", "bulk")
    with p.push("skip", "cache"):
        many(p, f"{P}/android/.gradle/8.0/checksums", 10, "bin", "bulk")
    many(p, f"{P}/android/app/src/main/kotlin/com/me/habits", 3, "kt")


def proj_cpp(p: Plan, P: str) -> None:
    project(p, P, ["C++", "CMake"], "main", ["CMakeLists.txt", ".git"])
    git_dir(p, P)
    gitignore(p, f"{P}/.gitignore", ["build/", "cmake-build-*/", "out/", "*.o", "compile_commands.json", ".cache/"])
    p.file(f"{P}/CMakeLists.txt", b"cmake_minimum_required(VERSION 3.20)\nproject(raytracer CXX)\n", "index", "config")
    many(p, f"{P}/src", 25, "cpp")
    many(p, f"{P}/include/rt", 20, "hpp")
    many(p, f"{P}/third_party/stb", 1, "h", names=["stb_image", "stb_image_write", "stb_truetype"],
         reason="source")
    many(p, f"{P}/scenes", 10, "json", reason="asset")
    with p.push("skip", "build"):
        many(p, f"{P}/cmake-build-debug/CMakeFiles/raytracer.dir/src", 50, "cpp.o", "bulk")
        many(p, f"{P}/cmake-build-release/CMakeFiles/raytracer.dir/src", 50, "cpp.o", "bulk")
        p.bulk(f"{P}/cmake-build-debug/CMakeCache.txt")
    with p.push("skip", "build-ambiguous"):
        many(p, f"{P}/build/CMakeFiles/raytracer.dir/src", 50, "cpp.o", "bulk")
        p.bulk(f"{P}/build/compile_commands.json")
        many(p, f"{P}/out/renders", 20, "ppm", "bulk")
    with p.push("skip", "cache"):
        many(p, f"{P}/.cache/clangd/index", 60, "idx", "bulk")


def proj_misc_langs(p: Plan, ws: str) -> None:
    P = f"{ws}/haskell-parser"
    project(p, P, ["Haskell"], "main", ["stack.yaml", "package.yaml", ".git"])
    git_dir(p, P)
    gitignore(p, f"{P}/.gitignore", [".stack-work/", "*.cabal", "dist-newstyle/"])
    p.file(f"{P}/stack.yaml", b"resolver: lts-22.0\n", "index", "config")
    p.file(f"{P}/stack.yaml.lock", lockfile(p, "stack"), "names_only", "lockfile")
    p.file(f"{P}/package.yaml", b"name: parser\n", "index", "config")
    many(p, f"{P}/src/Parser", 12, "hs")
    with p.push("skip", "cache"):
        many(p, f"{P}/.stack-work/dist/x86_64-osx/ghc-9.6.3/build/Parser", 60, "hi", "bulk")
        many(p, f"{P}/.stack-work/install/x86_64-osx", 30, "conf", "bulk")
    with p.push("skip", "gitignore"):
        many(p, f"{P}/dist-newstyle/build", 20, "o", "bulk")

    P = f"{ws}/zig-synth"
    project(p, P, ["Zig"], "main", ["build.zig", ".git"])
    git_dir(p, P)
    gitignore(p, f"{P}/.gitignore", ["zig-cache/", ".zig-cache/", "zig-out/"])
    p.file(f"{P}/build.zig", src(p, "zig", "build"), "index", "config")
    p.file(f"{P}/build.zig.zon", b".{ .name = \"synth\" }\n", "index", "config")
    many(p, f"{P}/src", 12, "zig")
    with p.push("skip", "cache"):
        many(p, f"{P}/zig-cache/o/{p.hexs(32)}", 60, "o", "bulk")
        many(p, f"{P}/.zig-cache/h", 40, "txt", "bulk")
    with p.push("skip", "gitignore"):
        many(p, f"{P}/zig-out/bin", 2, "bin", "bulk")

    P = f"{ws}/infra-terraform"
    project(p, P, ["HCL"], "main", [".git", "main.tf"])
    git_dir(p, P)
    gitignore(p, f"{P}/.gitignore", ["**/.terraform/*", "*.tfstate", "*.tfstate.*", "crash.log", "*.tfvars",
                                     "!example.tfvars"])
    for nm in ("main", "variables", "outputs", "providers"):
        p.file(f"{P}/{nm}.tf", src(p, "tf", nm))
    many(p, f"{P}/modules/vpc", 4, "tf")
    p.file(f"{P}/.terraform.lock.hcl", lockfile(p, "terraform"), "names_only", "lockfile")
    p.file(f"{P}/example.tfvars", b"region = \"eu-west-1\"\n", "index", "config")
    p.file(f"{P}/prod.tfvars", b"db_password = \"hunter2\"\n", "skip", "gitignore")
    p.file(f"{P}/terraform.tfstate", b"{\"version\": 4}\n", "skip", "gitignore")
    with p.push("skip", "cache"):
        for prov in ("aws/5.31.0", "random/3.6.0", "null/3.2.2"):
            p.bulk(f"{P}/.terraform/providers/registry.terraform.io/hashicorp/{prov}/darwin_arm64/terraform-provider")
        many(p, f"{P}/.terraform/modules/vpc", 30, "tf", "bulk")

    P = f"{ws}/elm-todo"
    project(p, P, ["Elm"], "main", ["elm.json", ".git"])
    git_dir(p, P)
    gitignore(p, f"{P}/.gitignore", ["elm-stuff/"])
    p.file(f"{P}/elm.json", src(p, "json", "elm"), "index", "config")
    many(p, f"{P}/src", 10, "elm")
    with p.push("skip", "cache"):
        many(p, f"{P}/elm-stuff/0.19.1", 40, "elmi", "bulk")


def proj_nuxt(p: Plan, P: str) -> None:
    project(p, P, ["Vue", "TypeScript"], "main", ["package.json", ".git"])
    git_dir(p, P)
    gitignore(p, f"{P}/.gitignore", [".output", ".data", ".nuxt", ".nitro", ".cache", "dist", "node_modules",
                                     "logs", "*.log", ".env", ".env.*", "!.env.example"])
    p.file(f"{P}/package.json", src(p, "json", "package"), "index", "config")
    p.file(f"{P}/nuxt.config.ts", src(p, "ts", "nuxt.config"))
    p.file(f"{P}/pnpm-lock.yaml", lockfile(p, "pnpm"), "names_only", "lockfile")
    for d in ("pages", "components", "composables", "server/api"):
        many(p, f"{P}/{d}", 8, p.rng.choice(("vue", "ts")))
    node_modules(p, P, 80, 1, pnpm=True)
    with p.push("skip", "build"):
        many(p, f"{P}/.nuxt/dist/client/_nuxt", 50, "js", "bulk")
        many(p, f"{P}/.nuxt/types", 15, "d.ts", "bulk")
    with p.push("skip", "gitignore"):
        many(p, f"{P}/.output/public/_nuxt", 40, "js", "bulk")
        many(p, f"{P}/.output/server/chunks", 40, "mjs", "bulk")


def proj_svelte(p: Plan, P: str) -> None:
    project(p, P, ["Svelte", "TypeScript"], "feat/charts", ["package.json", ".git"])
    git_dir(p, P, "feat/charts")
    gitignore(p, f"{P}/.gitignore", ["/.svelte-kit", "/build", "/package", ".pnp.*", ".yarn/*", "!.yarn/patches",
                                     "!.yarn/plugins", "!.yarn/releases", "!.yarn/sdks", "!.yarn/versions",
                                     "node_modules", "vite.config.js.timestamp-*"])
    p.file(f"{P}/package.json", src(p, "json", "package"), "index", "config")
    p.file(f"{P}/svelte.config.js", src(p, "js", "svelte.config"))
    p.file(f"{P}/yarn.lock", lockfile(p, "yarn"), "names_only", "lockfile")
    p.file(f"{P}/.yarnrc.yml", b"nodeLinker: pnp\n", "index", "config")
    p.file(f"{P}/.yarn/releases/yarn-4.1.0.cjs", minified(p, 9000), "names_only", "minified")
    for d in ("src/routes", "src/routes/charts", "src/lib/components"):
        many(p, f"{P}/{d}", 10, p.rng.choice(("svelte", "ts")))
    with p.push("skip", "deps"):
        many(p, f"{P}/.yarn/cache", 180, "zip", "bulk")
    with p.push("skip", "gitignore"):
        p.file(f"{P}/.pnp.cjs", minified(p, 20000))
        p.file(f"{P}/.pnp.loader.mjs", minified(p, 4000))
        many(p, f"{P}/.yarn/install-state", 1, "gz", "bulk")
    with p.push("skip", "build"):
        many(p, f"{P}/.svelte-kit/generated/client/nodes", 30, "js", "bulk")
        many(p, f"{P}/.svelte-kit/output/client/_app/immutable/chunks", 40, "js", "bulk")
    with p.push("skip", "build-ambiguous"):
        many(p, f"{P}/build/_app/immutable", 30, "js", "bulk")


def proj_parcel_game(p: Plan, P: str) -> None:
    project(p, P, ["JavaScript"], "main", ["package.json", ".git"])
    git_dir(p, P)
    gitignore(p, f"{P}/.gitignore", ["node_modules", "dist", ".parcel-cache"])
    p.file(f"{P}/package.json", src(p, "json", "package"), "index", "config")
    p.file(f"{P}/package-lock.json", lockfile(p, "npm"), "names_only", "lockfile")
    many(p, f"{P}/src", 15, "js")
    many(p, f"{P}/src/assets/sprites", 120, "png", "png", reason="asset")
    many(p, f"{P}/src/assets/levels", 40, "json", reason="asset")
    p.file(f"{P}/src/assets/levels/tilemap-data.js", longline(p), "names_only", "longline")
    node_modules(p, P, 40, 3)
    with p.push("skip", "cache"):
        many(p, f"{P}/.parcel-cache", 80, "", "bulk")
    with p.push("skip", "build-ambiguous"):
        for i in range(p.n(6)):
            p.file(f"{P}/dist/index.{p.hexs(8)}.js", minified(p, 3000))
            p.file(f"{P}/dist/index.{p.hexs(8)}.js.map", sourcemap(p))


def proj_data(p: Plan, P: str) -> None:
    project(p, P, ["Jupyter Notebook", "Python"], "main", ["environment.yml", ".git"])
    git_dir(p, P)
    gitignore(p, f"{P}/.gitignore", ["envs/", "data/raw/", "data/interim/", ".ipynb_checkpoints/", "*.parquet",
                                     "!data/samples/*.parquet", "mlruns/"])
    p.file(f"{P}/environment.yml", b"name: analysis\ndependencies:\n  - python=3.11\n  - pandas\n", "index", "config")
    many(p, f"{P}/notebooks", 18, "ipynb")
    many(p, f"{P}/src/analysis", 10, "py")
    many(p, f"{P}/data/samples", 4, "parquet", "asset", reason="asset")
    many(p, f"{P}/data/processed", 6, "csv", "asset", reason="asset")
    many(p, f"{P}/reports/figures", 20, "png", "png", reason="asset")
    venv(p, f"{P}/envs/analysis", "3.11", 50, conda=True)
    with p.push("skip", "gitignore"):
        many(p, f"{P}/data/raw", 60, "csv", "bulk")
        many(p, f"{P}/data/interim", 30, "parquet", "bulk")
        many(p, f"{P}/notebooks/.ipynb_checkpoints", 18, "ipynb", "bulk")
        many(p, f"{P}/mlruns/0/{p.hexs(32)}/metrics", 40, "", "bulk")
    many(p, f"{P}/data/processed", 2, "parquet", "asset", expect="skip", reason="gitignore")


def proj_legacy(p: Plan, P: str) -> None:
    project(p, P, ["JavaScript", "CSS", "HTML"], "master", ["bower.json", "package.json", ".git"])
    git_dir(p, P, "master")
    gitignore(p, f"{P}/.gitignore", ["bower_components/", "jspm_packages/", "node_modules/"])
    p.file(f"{P}/bower.json", src(p, "json", "bower"), "index", "config")
    p.file(f"{P}/package.json", src(p, "json", "package"), "index", "config")
    p.file(f"{P}/Gruntfile.js", src(p, "js", "Gruntfile"))
    many(p, f"{P}/js", 12, "js")
    many(p, f"{P}/css", 8, "css")
    many(p, f"{P}", 6, "html", reason="source")
    for nm in ("jquery-3.7.1", "bootstrap", "app.bundle", "vendor.bundle"):
        p.file(f"{P}/js/lib/{nm}.min.js", minified(p), "names_only", "minified")
        p.file(f"{P}/js/lib/{nm}.min.js.map", sourcemap(p), "names_only", "minified")
    p.file(f"{P}/css/bootstrap.min.css", b".a{color:red}" * 600, "names_only", "minified")
    with p.push("skip", "deps"):
        for pk in ("jquery", "bootstrap", "angular", "moment", "lodash"):
            many(p, f"{P}/bower_components/{pk}/dist", 20, "js", "bulk")
        for pk in ("npm/systemjs@0.21.6", "github/components/jquery@3.3.1"):
            many(p, f"{P}/jspm_packages/{pk}", 20, "js", "bulk")
    node_modules(p, P, 25, 3)


def proj_monorepo(p: Plan, P: str) -> None:
    project(p, P, ["TypeScript", "MDX"], "main", ["package.json", "pnpm-workspace.yaml", ".git"])
    git_dir(p, P, objects=600)
    gitignore(p, f"{P}/.gitignore", ["node_modules", "dist", ".turbo", "coverage", "*.tsbuildinfo",
                                     "/test-results/", "/playwright-report/", "/e2e/ms-playwright/"])
    p.file(f"{P}/package.json", src(p, "json", "package"), "index", "config")
    p.file(f"{P}/pnpm-workspace.yaml", b"packages:\n  - 'packages/*'\n  - 'apps/*'\n", "index", "config")
    p.file(f"{P}/pnpm-lock.yaml", lockfile(p, "pnpm"), "names_only", "lockfile")
    p.file(f"{P}/turbo.json", src(p, "json", "turbo"), "index", "config")
    node_modules(p, P, 150, 2, pnpm=True)
    for pk in ("ui", "core", "utils", "config", "icons"):
        R = f"{P}/packages/{pk}"
        p.file(f"{R}/package.json", src(p, "json", "package"), "index", "config")
        many(p, f"{R}/src", 14, p.rng.choice(("ts", "tsx")))
        p.file(f"{R}/tsconfig.tsbuildinfo", minified(p, 2000), "skip", "gitignore")
        node_modules(p, R, 8, 0)
        with p.push("skip", "build-ambiguous"):
            many(p, f"{R}/dist", 14, "js", "bulk")
            many(p, f"{R}/dist", 14, "d.ts", "bulk")
        with p.push("skip", "cache"):
            many(p, f"{R}/.turbo", 1, "log", "bulk", names=["turbo-build"])
    for app in ("web", "docs"):
        R = f"{P}/apps/{app}"
        p.file(f"{R}/package.json", src(p, "json", "package"), "index", "config")
        gitignore(p, f"{R}/.gitignore", [".next/", "/generated/", "!/generated/README.md", "next-env.d.ts"])
        many(p, f"{R}/app", 20, "tsx")
        many(p, f"{R}/content", 25, "mdx", reason="doc")
        p.file(f"{R}/next-env.d.ts", b"/// <reference types=\"next\" />\n", "skip", "gitignore")
        p.file(f"{R}/generated/README.md", b"# generated\nRun `pnpm gen`.\n", "skip", "gitignore")  # parent excluded
        with p.push("skip", "gitignore"):
            many(p, f"{R}/generated", 20, "ts", "bulk")
        node_modules(p, R, 10, 0)
        with p.push("skip", "build"):
            many(p, f"{R}/.next/cache/webpack", 80, "pack", "bulk")
            many(p, f"{R}/.next/server/chunks", 40, "js", "bulk")
    with p.push("skip", "deps"):
        for b in ("chromium-1091/chrome-mac", "firefox-1429/firefox", "webkit-1944"):
            many(p, f"{P}/e2e/ms-playwright/{b}", 40, "dylib", "bulk")
    many(p, f"{P}/e2e/tests", 10, "ts")
    with p.push("skip", "gitignore"):
        many(p, f"{P}/test-results", 20, "png", "bulk")
        many(p, f"{P}/playwright-report/data", 20, "zip", "bulk")
    with p.push("skip", "cache"):
        many(p, f"{P}/.turbo/cache", 60, "tar.zst", "bulk")


def proj_gitignore_lab(p: Plan, P: str) -> None:
    """Hand-labelled gitignore semantics (ripgrep / git): nesting, negation, anchoring, dir-only, **, classes,
    'a parent directory excluded cannot be re-included', .git/info/exclude, .ignore, .siftignore."""
    project(p, P, ["TypeScript", "Python"], "lab", [".git", "package.json"])
    git_dir(p, P, "lab", exclude="scratch/\n*.swp\n")
    gitignore(p, f"{P}/.gitignore", [
        "# comment line", "", "*.log", "!keep.log", "/out/", "data/**/*.csv", "!data/samples/*.csv",
        "tmp/", "docs/_build", "**/generated/", "secret.txt", "\\#literal.txt", "logs/", "!logs/important.txt",
        "*.py[co]", "/root-only.txt", "nested/deep/**", "!nested/deep/keep.md", "build-*", "trailing-space.txt\\ ",
        "Thumbs.db", "**/cache/**/*.bin", "!*.md.bak",
    ])
    p.file(f"{P}/.ignore", b"notes-private/\n", "index", "config")
    p.file(f"{P}/.siftignore", b"big-assets/\n*.psd\n", "index", "config")
    p.file(f"{P}/package.json", src(p, "json", "package"), "index", "config")
    L = [  # (rel, expect, reason)
        ("app.log", "skip", "gitignore"), ("keep.log", "index", "source"), ("sub/keep.log", "index", "source"),
        ("sub/deeper/other.log", "skip", "gitignore"),
        ("out/report.txt", "skip", "gitignore"), ("src/out/report.ts", "index", "source"),
        ("data/2024/q1/a.csv", "skip", "gitignore"), ("data/top.csv", "skip", "gitignore"),
        ("data/samples/s.csv", "index", "source"), ("data/2024/notes.md", "index", "doc"),
        ("tmp/x.txt", "skip", "gitignore"), ("src/tmp/y.txt", "skip", "gitignore"), ("src/files/tmp", "index", "source"),
        ("docs/_build/index.html", "skip", "gitignore"), ("docs/guide.md", "index", "doc"),
        ("src/generated/api.ts", "skip", "gitignore"), ("generated/top.ts", "skip", "gitignore"),
        ("secret.txt", "skip", "gitignore"), ("src/secret.txt", "skip", "gitignore"),
        ("#literal.txt", "skip", "gitignore"),
        ("logs/a.txt", "skip", "gitignore"), ("logs/important.txt", "skip", "gitignore"),  # parent dir excluded
        ("src/mod.pyc", "skip", "gitignore"), ("src/mod.py", "index", "source"),
        ("root-only.txt", "skip", "gitignore"), ("src/root-only.txt", "index", "source"),
        ("nested/deep/a/b.txt", "skip", "gitignore"), ("nested/deep/keep.md", "index", "doc"),
        ("nested/shallow.txt", "index", "source"),
        ("build-output/x.js", "skip", "gitignore"), ("build-notes.md", "skip", "gitignore"),
        ("trailing-space.txt ", "skip", "gitignore"), ("trailing-space.txt", "index", "source"),
        ("pics/Thumbs.db", "skip", "gitignore"),
        ("a/cache/b/c/d.bin", "skip", "gitignore"), ("a/cache/d.bin", "skip", "gitignore"),
        ("a/cache/readme.txt", "index", "source"),
        ("scratch/try.py", "skip", "git-exclude"), ("src/.main.ts.swp", "skip", "git-exclude"),
        ("notes-private/todo.md", "skip", "ignorefile"),
        ("big-assets/hero.png", "skip", "siftignore"), ("design/mock.psd", "skip", "siftignore"),
        ("packages/core/src/index.ts", "index", "source"),
        ("packages/core/fixtures/a.bin", "skip", "gitignore"), ("packages/core/fixtures/golden.bin", "index", "source"),
        ("packages/core/local-only/x.ts", "skip", "gitignore"), ("packages/core/src/local-only/y.ts", "index", "source"),
        ("packages/core/app.log", "skip", "gitignore"), ("packages/core/keep.log", "index", "source"),
        ("packages/core/debug.log", "index", "source"),       # nested !debug.log overrides the root *.log
        ("src/__snapshots__/a.snap", "skip", "gitignore"), ("src/components/b.snap", "skip", "gitignore"),
        ("tests/c.snap", "index", "source"),
    ]
    gitignore(p, f"{P}/packages/core/.gitignore", ["fixtures/*.bin", "!fixtures/golden.bin", "/local-only/",
                                                    "!debug.log"])
    gitignore(p, f"{P}/src/.gitignore", ["*.snap"])
    p.file(f"{P}/packages/core/package.json", src(p, "json", "package"), "index", "config")
    for rel, e, r in L:
        ext = rel.rsplit(".", 1)[-1] if "." in rel.split("/")[-1] else "txt"
        p.file(f"{P}/{rel}", src(p, ext, rel), e, r)


def proj_ml(p: Plan, P: str) -> None:
    """Python with oddly named virtualenvs and tool caches v1 does not know."""
    project(p, P, ["Python"], "main", ["requirements.txt", "setup.py", ".git"])
    git_dir(p, P)
    gitignore(p, f"{P}/.gitignore", ["py311/", ".direnv/", "env/", "wandb/", "checkpoints/", "outputs/",
                                     ".nox/", ".tox/", "*.egg-info/"])
    p.file(f"{P}/requirements.txt", b"torch==2.2.0\nnumpy\n", "index", "config")
    p.file(f"{P}/setup.py", src(p, "py", "setup"))
    p.file(f"{P}/.envrc", b"layout python3\n", "index", "config")
    many(p, f"{P}/ml_exp", 20, "py")
    many(p, f"{P}/configs", 10, "yaml", reason="config")
    p.file(f"{P}/ml_exp/proto/messages_pb2.py", generated(p, "py", "protoc"), "names_only", "generated")
    p.file(f"{P}/ml_exp/proto/messages_pb2_grpc.py", generated(p, "py", "grpcio-tools"), "names_only", "generated")
    venv(p, f"{P}/py311", "3.11", 60)
    venv(p, f"{P}/.direnv/python-3.11.4", "3.11", 30)
    venv(p, f"{P}/env", "3.10", 20)
    with p.push("skip", "cache"):
        many(p, f"{P}/.nox/tests-3-11/lib/python3.11/site-packages/nox", 30, "py", "bulk")
        many(p, f"{P}/.tox/py311/log", 5, "log", "bulk")
    with p.push("skip", "build"):
        many(p, f"{P}/ml_exp.egg-info", 1, "txt", "bulk", names=["PKG-INFO", "SOURCES", "requires"])
    with p.push("skip", "gitignore"):
        for run in range(p.n(12)):
            d = f"{P}/wandb/run-2024{p.r(1000, 9999)}-{p.hexs(8)}/files"
            for k in range(8):          # a fixed number per run: the run count scales, not both
                p.bulk(f"{d}/{p.ident(1)}-{k}.json")
        many(p, f"{P}/checkpoints", 10, "pt", "bulk")
        many(p, f"{P}/outputs/2024-05-01", 30, "png", "bulk")


def proj_dotfiles(p: Plan, P: str) -> None:
    project(p, P, ["Shell", "Lua"], "main", [".git"])
    git_dir(p, P)
    gitignore(p, f"{P}/.gitignore", ["nvim/plugin/packer_compiled.lua", ".netrwhist"])
    p.file(f"{P}/install.sh", src(p, "sh", "install"))
    many(p, f"{P}/zsh", 6, "zsh", reason="config")
    many(p, f"{P}/nvim/lua/me", 8, "lua")
    for b in ("git-cleanup", "mkproj", "backup-photos", "tmux-sessionizer", "ports"):   # real tracked scripts
        p.file(f"{P}/bin/{b}", src(p, "sh", b), "index", "tracked-ambiguous")
    p.file(f"{P}/nvim/plugin/packer_compiled.lua", generated(p, "lua", "packer.nvim"), "skip", "gitignore")


def proj_tarball(p: Plan, P: str) -> None:
    """An unzipped npm package download: no .git, package.json marker, committed dist/."""
    project(p, P, ["JavaScript"], None, ["package.json"])
    p.file(f"{P}/package.json", src(p, "json", "package"), "index", "config")
    p.file(f"{P}/README.md", src(p, "md", "README"), "index", "doc")
    many(p, f"{P}/src", 10, "js")
    with p.push("skip", "build-ambiguous"):
        many(p, f"{P}/dist", 10, "js", "bulk")
        p.file(f"{P}/dist/some-lib.min.js", minified(p))


def proj_archive(p: Plan, P: str) -> None:
    """An old project without git: node_modules, build/, Gruntfile."""
    project(p, P, ["JavaScript", "SCSS"], None, ["package.json", "Gruntfile.js"])
    p.file(f"{P}/package.json", src(p, "json", "package"), "index", "config")
    p.file(f"{P}/Gruntfile.js", src(p, "js", "Gruntfile"))
    many(p, f"{P}/src/js", 15, "js")
    many(p, f"{P}/src/scss", 10, "scss")
    many(p, f"{P}/src/img", 30, "png", "png", reason="asset")
    node_modules(p, P, 50, 4)
    with p.push("skip", "build-ambiguous"):
        many(p, f"{P}/build/js", 15, "js", "bulk")
        many(p, f"{P}/build/img", 30, "png", "bulk")


def proj_hugo(p: Plan, P: str) -> None:
    project(p, P, ["Markdown", "HTML"], "main", [".git", "hugo.toml"])
    git_dir(p, P)
    gitignore(p, f"{P}/.gitignore", ["/public/", "/resources/_gen/", ".hugo_build.lock"])
    p.file(f"{P}/hugo.toml", b"baseURL = 'https://example.invalid/'\n", "index", "config")
    many(p, f"{P}/content/posts", 40, "md", reason="doc")
    many(p, f"{P}/layouts/_default", 6, "html")
    many(p, f"{P}/static/img", 25, "png", "png", reason="asset")
    with p.push("skip", "gitignore"):
        many(p, f"{P}/public/posts", 40, "html", "bulk")
        many(p, f"{P}/resources/_gen/images", 50, "webp", "bulk")


def unmanaged_assets(p: Plan, P: str) -> None:
    """Extracted game files for modding: no project markers, lots of real-looking assets (kept: user files)."""
    for d, ext, base in (("meshes/armor", "nif", 700), ("meshes/clutter", "nif", 600),
                         ("textures/armor", "dds", 900), ("textures/landscape", "dds", 700),
                         ("sound/fx", "wav", 400), ("interface", "swf", 100), ("scripts", "pex", 300)):
        many(p, f"{P}/{d}", base, ext, "asset", reason="asset-unmanaged")
    many(p, f"{P}/scripts/source", 100, "psc", reason="asset-unmanaged")
    p.file(f"{P}/readme.txt", b"Extracted with BSA Browser.\n", "index", "asset-unmanaged")


def personal(p: Plan, ws: str) -> None:
    """Ordinary folders with ambiguous names (build, dist, out, target, vendor, bin, obj, deps): never skipped."""
    with p.push("index", "personal"):
        many(p, f"{ws}/Personal/House/build", 60, "jpg", "asset")
        many(p, f"{ws}/Personal/House/build/permits", 6, "pdf", "asset")
        many(p, f"{ws}/Personal/Writing/out", 25, "md")
        many(p, f"{ws}/Personal/Writing/drafts", 15, "md")
        many(p, f"{ws}/Personal/Portfolio/dist", 12, "pdf", "asset")
        many(p, f"{ws}/Personal/Fitness/target", 10, "csv", "asset")
        many(p, f"{ws}/Personal/Business/vendor", 30, "pdf", "asset")
        many(p, f"{ws}/Personal/Business/deps", 4, "xlsx", "asset")
        many(p, f"{ws}/Personal/3D/obj", 20, "obj", "asset")
        many(p, f"{ws}/Personal/Scripts/bin", 6, "sh")
        many(p, f"{ws}/Personal/Taxes/2024", 10, "pdf", "asset")
        many(p, f"{ws}/out", 8, "md")             # a top-level 'out' folder of notes in the workspace itself
        many(p, f"{ws}/build", 5, "txt")          # ... and 'build' (house build notes)
        p.file(f"{ws}/README.md", src(p, "md", "README"))
        p.file(f"{ws}/todo.txt", b"- tidy WORKSPACE\n")


PROJECTS = [  # (relative path, builder)
    ("clients/acme-web", proj_next), ("pocket-api", proj_fastapi), ("rustbox", proj_rust),
    ("gopher-cli", proj_go), ("clients/ledger-service", proj_maven), ("mods/blocky-mod", proj_mcmod),
    ("games/starfall-unity", proj_unity), ("games/godot-jam", proj_godot), ("swift-notes", proj_ios),
    ("ruby-blog", proj_rails), ("clients/php-shop", proj_laravel), ("phoenix-chat", proj_phoenix),
    ("flutter-habits", proj_flutter), ("raytracer-cpp", proj_cpp), ("nuxt-portfolio", proj_nuxt),
    ("svelte-dash", proj_svelte), ("games/parcel-game", proj_parcel_game), ("data-notebooks", proj_data),
    ("archive/legacy-jquery-site", proj_legacy), ("monorepo-platform", proj_monorepo),
    ("gitignore-lab", proj_gitignore_lab), ("ml-experiments", proj_ml), ("dotfiles", proj_dotfiles),
    ("Downloads-unzipped/some-lib-1.2.0", proj_tarball), ("archive/old-site-2019", proj_archive),
    ("cv-site", proj_hugo),
]


def build_plan(f: float, seed: int, fill: bool) -> Plan:
    p = Plan(f, seed, fill)
    for rel, fn in PROJECTS:
        fn(p, rel)
    proj_misc_langs(p, "")
    unmanaged_assets(p, "mods/skyrim-extracted")
    personal(p, "")
    # normalise: no leading '/' (proj_misc_langs / personal were given ws='')
    seen, items = set(), []
    for it in p.items:                  # drop the rare random-name duplicates (first one wins)
        rel = it[0].lstrip("/")
        if rel not in seen:
            seen.add(rel)
            items.append((rel,) + it[1:])
    # a folder with a bundle extension (Realm.framework in Carthage/Build ...) is ONE entry to the scan: label it
    # like its first file unless the plan made it an explicit bundle
    from_bundle = {}
    for rel, _d, e, r, kind, _t in items:
        parts = rel.split("/")
        for k in range(1, len(parts)):
            if parts[k - 1].rsplit(".", 1)[-1].lower() in BUNDLE_EXTS and "." in parts[k - 1]:
                b = "/".join(parts[:k])
                if b not in seen and b not in from_bundle:
                    from_bundle[b] = (b, None, e, r if e == "skip" else "bundle", "bundle", None)
                break
    p.items = items + list(from_bundle.values())
    p.dirs = [d.lstrip("/") for d in p.dirs]
    for pr in p.projects:
        pr["path"] = pr["path"].lstrip("/")
    return p


def solve_factor(target: int, seed: int) -> float:
    a, b = len(build_plan(1.0, seed, False).items), len(build_plan(3.0, seed, False).items)
    slope = (b - a) / 2.0
    f = max(0.05, 1.0 + (target - a) / slope)
    for _ in range(3):   # refine (rounding makes it slightly non-linear)
        n = len(build_plan(f, seed, False).items)
        f = max(0.05, f * target / max(n, 1))
    return f


# ---------------------------------------------------------------------------------------------- writing
def write_plan(p: Plan, out: Path, threads: int = 8) -> None:
    dirs = {str(Path(rel).parent) for rel, *_ in p.items} | set(p.dirs)
    for d in sorted(dirs):
        (out / d).mkdir(parents=True, exist_ok=True)

    def w(chunk):
        for rel, data, _e, _r, kind, target in chunk:
            path = out / rel
            if kind == "symlink":
                try:
                    os.symlink(target, path)
                except FileExistsError:
                    pass
            elif kind == "bundle":
                path.mkdir(parents=True, exist_ok=True)
            else:
                with open(path, "wb") as fh:
                    if data:
                        fh.write(data)

    items = p.items
    step = 2000
    with ThreadPoolExecutor(threads) as ex:
        list(ex.map(w, [items[i:i + step] for i in range(0, len(items), step)]))


def manifest(p: Plan, out: Path, scale: str, seed: int, f: float) -> dict:
    by_expect, by_reason, by_top = Counter(), Counter(), defaultdict(Counter)
    sentinels = defaultdict(list)
    for rel, _d, e, r, kind, _t in p.items:
        by_expect[e] += 1
        by_reason[f"{e}:{r}"] += 1
        by_top[rel.split("/")[0] if "/" in rel else "."][e] += 1
        s = sentinels[f"{e}:{r}"]
        if len(s) < 12 and (not s or p.rng.random() < 0.02 or len(s) < 3):
            s.append(rel)
    return {"dir": str(out), "scale": scale, "seed": seed, "factor": round(f, 4), "entries": len(p.items),
            "expect": dict(by_expect), "reasons": dict(sorted(by_reason.items(), key=lambda kv: -kv[1])),
            "topLevel": {k: dict(v) for k, v in sorted(by_top.items())}, "projects": p.projects,
            "sentinels": dict(sentinels)}


def cmd_generate(a) -> int:
    target = SCALES.get(a.scale) or int(float(a.scale.lower().replace("k", "e3").replace("m", "e6")))
    out = Path(a.out or Path(tempfile.gettempdir()) / f"sift-code-workspace-{a.scale}")
    if out.exists() and any(out.iterdir()):
        # only ever replace a folder this tool made (its manifest sits next to it)
        if not (a.force and Path(f"{out}.manifest.json").is_file()):
            print(f"{out} exists and is not empty (--force replaces it only if this tool made it)", file=sys.stderr)
            return 2
        shutil.rmtree(out)
    t0 = time.time()
    f = solve_factor(target, a.seed)
    p = build_plan(f, a.seed, a.fill)
    t1 = time.time()
    out.mkdir(parents=True, exist_ok=True)
    write_plan(p, out)
    t2 = time.time()
    m = manifest(p, out, a.scale, a.seed, f)
    m["planSeconds"], m["writeSeconds"] = round(t1 - t0, 2), round(t2 - t1, 2)
    Path(f"{out}.manifest.json").write_text(json.dumps(m, indent=1))
    with open(f"{out}.labels.tsv", "w", encoding="utf-8") as fh:
        for rel, _d, e, r, kind, _t in p.items:
            fh.write(f"{rel}\t{e}\t{r}\t{kind}\n")
    print(json.dumps({k: m[k] for k in ("dir", "entries", "expect", "factor", "planSeconds", "writeSeconds")}))
    return 0


# ---------------------------------------------------------------------------------------------- measuring
def load_labels(root: Path) -> dict:
    lab = {}
    with open(f"{root}.labels.tsv", encoding="utf-8") as fh:
        for line in fh:
            rel, e, r, kind = line.rstrip("\n").split("\t")
            lab[rel] = (e, r, kind)
    return lab


def compare(found: dict, labels: dict) -> dict:
    """found: {rel: names_only(bool)} -> confusion against the oracle."""
    kept = Counter()
    wrongly_kept = Counter()
    wrongly_dropped = Counter()
    mode = Counter()
    for rel, no in found.items():
        e, r, _k = labels.get(rel, ("?", "unlabelled", "?"))
        kept[e] += 1
        mode["names_only" if no else "index"] += 1
        if e == "skip":
            wrongly_kept[r] += 1
    for rel, (e, r, _k) in labels.items():
        if e != "skip" and rel not in found:
            wrongly_dropped[r] += 1
    top = Counter()
    for rel in found:
        if labels.get(rel, ("?",))[0] == "skip":
            parts = rel.split("/")
            top["/".join(parts[:2]) if len(parts) > 2 else parts[0]] += 1
    should = sum(1 for v in labels.values() if v[0] != "skip")
    no_ok = sum(1 for rel, no in found.items() if no and labels.get(rel, ("?",))[0] == "names_only")
    no_all = sum(1 for v in labels.values() if v[0] == "names_only")
    return {"kept": sum(kept.values()), "keptAs": dict(mode), "keptByOracle": dict(kept),
            "oracleKeeps": should, "oracleNamesOnly": no_all, "namesOnlyMatched": no_ok,
            "wronglyKeptByReason": dict(wrongly_kept.most_common()),
            "wronglyDroppedByReason": dict(wrongly_dropped.most_common()),
            "wronglyKeptTopFolders": dict(top.most_common(12))}


def raw_walk(root: Path) -> dict:
    t = time.perf_counter()
    files = dirs = 0
    stack = [str(root)]
    while stack:
        d = stack.pop()
        with os.scandir(d) as it:
            for e in it:
                if e.is_dir(follow_symlinks=False):
                    dirs += 1
                    stack.append(e.path)
                else:
                    files += 1
    return {"files": files, "dirs": dirs, "seconds": round(time.perf_counter() - t, 2)}


def measure_mac(root: Path, labels: dict, full: bool) -> dict:
    sys.path.insert(0, str(REPO / "mac"))
    from sift.core import exclusions
    from sift.pipeline import scan
    calls = Counter()
    orig = exclusions.ScanFilter.classify

    def counting(self, *a, **k):
        calls["n"] += 1
        return orig(self, *a, **k)

    out = {}
    rs = scan.effective_settings(str(root), {})
    for i in range(2):                         # run 1 warms the OS cache; report both
        t = time.perf_counter()
        res = scan.walk(str(root), rs, True)
        out[f"walkSeconds{i + 1}"] = round(time.perf_counter() - t, 2)
    exclusions.ScanFilter.classify = counting
    t = time.perf_counter()
    scan.walk(str(root), rs, True)
    out["walkSecondsCounted"] = round(time.perf_counter() - t, 2)
    exclusions.ScanFilter.classify = orig
    t = time.perf_counter()
    for rel in list(labels)[:200000]:
        res.rules.filter.classify(rel, False)
    out["classifyMicros"] = round((time.perf_counter() - t) / min(len(labels), 200000) * 1e6, 2)
    out["classifyCalls"] = calls["n"]
    out["entries"] = len(res.entries)
    out["listedDirs"] = len(res.listed)
    out["skippedDirs"] = res.skipped_dirs
    found = {e.rel: e.names_only for e in res.entries}
    out["vsOracle"] = compare(found, labels)
    if full:
        out["full"] = measure_mac_full(root)
    return out


def measure_mac_full(root: Path) -> dict:
    """The whole add-root pass (walk + reconcile + batched DB writes) on a throwaway index, as the tests build it."""
    sys.path.insert(0, str(REPO / "mac"))
    sys.path.insert(0, str(REPO / "tests" / "py" / "pipeline"))
    import pl_helpers as H
    data = Path(tempfile.mkdtemp(prefix="sift-measure-"))
    try:
        st = H.new_state(data)
        try:
            _sched, roots = H.make_pipeline(st, start=False)
            t = time.perf_counter()
            r = roots.add({"source": "path", "path": str(root)})
            roots.run_pending()
            asked = (roots.list()[0]["attention"] or {}).get("reason") == "large_folder"
            if asked:                           # > scan.confirmFiles new files: the user says yes
                roots.rescan(r["id"], accept_large=True)
                roots.run_pending()
            st.writer.flush()
            secs = time.perf_counter() - t
            t = time.perf_counter()
            roots.count_skipped()
            count_secs = time.perf_counter() - t
            n = H.q1(st, "SELECT COUNT(*) AS n FROM files")["n"]
            tasks = H.q1(st, "SELECT COUNT(*) AS n FROM tasks")
            row = H.q1(st, "SELECT state FROM roots")
            return {"seconds": round(secs, 2), "askedLarge": asked, "countSkippedSeconds": round(count_secs, 2),
                    "skipped": roots.list()[0]["skipped"], "fileRows": n, "taskRows": tasks["n"] if tasks else None,
                    "rootState": row and row["state"], "rootId": r.get("id") if isinstance(r, dict) else None,
                    "dbBytes": sum(f.stat().st_size for f in data.glob("index.sqlite3*"))}
        finally:
            H.close_state(st)
    finally:
        shutil.rmtree(data, ignore_errors=True)


NODE_MEASURE = r"""
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
const [repo, root, outFile, mode, maxFiles] = process.argv.slice(1);
const { walkHandle, walkFiles } = await import(pathToFileURL(path.join(repo, 'site/app/engine/web/fs.js')));
const ex = await import(pathToFileURL(path.join(repo, 'site/app/engine/core/exclusions.js')));
let calls = 0, iterSteps = 0, getFiles = 0, dirsListed = 0;
const count = ex.ScanFilter.prototype.classify;
ex.ScanFilter.prototype.classify = function classify(...a) { calls++; return count.apply(this, a); };
// FileSystemDirectoryHandle / FileSystemFileHandle stand-ins over node:fs (one await per entry, like the browser)
function fileH(p, name) { return { kind: 'file', name, async getFile() { getFiles++; const s = await fsp.lstat(p); return { size: s.size, lastModified: s.mtimeMs, text: () => fsp.readFile(p, 'utf8') }; } }; }
function dirH(p, name) {
  return { kind: 'directory', name, async getFileHandle(n) { return fileH(path.join(p, n), n); }, async getDirectoryHandle(n) { return dirH(path.join(p, n), n); }, async *entries() {
    dirsListed++;
    const d = await fsp.opendir(p);
    for await (const e of d) { iterSteps++; const c = path.join(p, e.name); yield [e.name, e.isDirectory() ? dirH(c, e.name) : fileH(c, e.name)]; }
  } };
}
const res = {};
const o = { settings: { exclude: [], namesOnly: [] }, sensitive: true,
            maxFiles: maxFiles === 'inf' ? Infinity : Number(maxFiles) };
let r;
const t0 = performance.now();
if (mode === 'handle') {
  r = await walkHandle(dirH(root, path.basename(root)), o);
} else {
  // a webkitdirectory selection hands over EVERY file (the browser lists node_modules too) before Sift sees it
  const tl = performance.now();
  const files = [];
  const stack = [''];
  const top = path.basename(root);
  while (stack.length) {
    const rel = stack.pop();
    for (const e of fs.readdirSync(path.join(root, rel), { withFileTypes: true })) {
      const r2 = rel ? rel + '/' + e.name : e.name;
      if (e.isDirectory()) stack.push(r2);
      else if (!e.isSymbolicLink()) { const s = fs.lstatSync(path.join(root, r2)); files.push({ name: e.name, size: s.size, lastModified: s.mtimeMs, webkitRelativePath: top + '/' + r2, text: () => fsp.readFile(path.join(root, r2), 'utf8') }); }
    }
  }
  res.fileListSeconds = (performance.now() - tl) / 1000;
  res.fileListLength = files.length;
  const t1 = performance.now();
  r = await walkFiles(files, null, o);
  res.walkFilesSeconds = (performance.now() - t1) / 1000;
}
res.seconds = (performance.now() - t0) / 1000;
res.files = r.files.length; res.truncated = r.truncated; res.failedDirs = r.failedDirs.length;
res.classifyCalls = calls; res.dirsListed = dirsListed; res.iterSteps = iterSteps; res.getFileCalls = getFiles;
fs.writeFileSync(outFile, r.files.map((f) => f.rel + '\t' + (f.sens ? 1 : 0)).join('\n'));
console.log(JSON.stringify(res));
"""


def measure_web(root: Path, labels: dict) -> dict:
    out = {}
    tmp = Path(tempfile.mkdtemp(prefix="sift-measure-web-"))
    try:
        for mode, mx in (("handle", "100000"), ("handle", "inf"), ("snapshot", "inf")):
            of = tmp / f"{mode}-{mx}.tsv"
            cp = subprocess.run(["node", "--input-type=module", "--max-old-space-size=8192", "-e", NODE_MEASURE,
                                 str(REPO), str(root), str(of), mode, mx], capture_output=True, text=True)
            if cp.returncode != 0:
                out[f"{mode}-{mx}"] = {"error": cp.stderr[-2000:]}
                continue
            res = json.loads(cp.stdout.strip().splitlines()[-1])
            found = {}
            for line in of.read_text(encoding="utf-8").splitlines():
                rel, s = line.rsplit("\t", 1)
                found[rel] = s == "1"
            res["vsOracle"] = compare(found, labels)
            out[f"{mode}-max{mx}"] = {k: (round(v, 2) if isinstance(v, float) else v) for k, v in res.items()}
    finally:
        shutil.rmtree(tmp, ignore_errors=True)
    return out


def cmd_measure(a) -> int:
    root = Path(os.path.realpath(a.dir))
    labels = load_labels(root)
    res = {"dir": str(root), "labels": len(labels),
           "oracle": dict(Counter(v[0] for v in labels.values())), "rawWalk": raw_walk(root)}
    engines = a.engines.split(",")
    if "mac" in engines:
        res["mac"] = measure_mac(root, labels, a.full)
    if "web" in engines:
        res["web"] = measure_web(root, labels)
    txt = json.dumps(res, indent=1)
    if a.json:
        Path(a.json).write_text(txt)
    print(txt)
    return 0


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    sub = ap.add_subparsers(dest="cmd", required=True)
    g = sub.add_parser("generate")
    g.add_argument("--out")
    g.add_argument("--scale", default="small", help="small | 200k | 1m | a number of files (e.g. 500k)")
    g.add_argument("--seed", type=int, default=7)
    g.add_argument("--fill", action="store_true", help="write filler content into the bulk files too")
    g.add_argument("--force", action="store_true", help="replace an --out this tool generated before")
    m = sub.add_parser("measure")
    m.add_argument("dir")
    m.add_argument("--engines", default="mac,web")
    m.add_argument("--full", action="store_true", help="also time the Mac add-root pass with DB writes")
    m.add_argument("--json")
    a = ap.parse_args(argv)
    return cmd_generate(a) if a.cmd == "generate" else cmd_measure(a)


if __name__ == "__main__":
    sys.exit(main())
