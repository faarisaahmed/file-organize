#!/usr/bin/env python3
"""Search speed: build invented libraries, compare the results of two versions of the search, time both.

    python tools/bench_search.py build <index> [--profile real|harsh|books] [--files 25000] [--seed 5]
    python tools/bench_search.py compare <index> [<index> ...] [--base <git rev>] [--ports py,js] [--queries 340]
    python tools/bench_search.py time <index> [--base <git rev>] [--ports py,js] [--rounds 7] [--best]

`compare` runs a few hundred queries through the search code of --base (default HEAD, exported with `git archive`
into a temporary folder) and through the working tree, on the same index, and compares everything a caller sees: ids,
order, scores, totals, tier, reasons, highlights, corrections, missing words, warnings, chips, facets. Only `tookMs`
is left out. It exits with 1 when one byte differs. `time` runs the two versions in turns, query by query, so a busy
machine slows both; it prints the median and the 95th percentile per kind of query. On a very busy machine --best takes
the fastest round of each query: what the search costs when nothing is in its way.

Ports: `py` is mac/sift/core over the system SQLite, as the Mac app reads it (one read-only connection); `js` is
site/app/engine/core over the vendored sqlite-wasm in Node, with the whole index in memory: it shows the work, not the
cost of the browser's storage (that is tests/e2e/perf.mjs, in CI).

Everything is made from a seed: the words are invented and no real file, name or index is ever read. Nothing is
written except the index you ask for (the database is opened read-only for compare and time).
"""
from __future__ import annotations

import argparse
import itertools
import json
import math
import os
import random
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
NOW = 1766400000.0
HOME = "/L"
KINDS = [("pdf", "pdf", 18), ("docx", "document", 10), ("txt", "text", 14), ("jpg", "image", 25), ("png", "image", 6),
         ("py", "code", 12), ("ts", "code", 6), ("m4a", "audio", 3), ("mp4", "video", 3), ("xlsx", "spreadsheet", 3)]
LANG = {"py": "python", "ts": "typescript"}
HEAD = ["the", "report", "invoice", "meeting", "project", "lease", "harbour", "budget", "python", "design", "photo",
        "notes", "passport", "password"]
ACCENTED = ["karbé", "lönura", "señoda", "façulo", "naïvor", "Žilka", "Øresta", "東京会議", "🎉"]
TAGS = ["taxes-2024", "work", "home stuff", "café", "c#", "kids", "to read"]


# ------------------------------------------------------------------------------------------------- building an index
def invented_words(rnd: random.Random, n: int) -> list[str]:
    syl = [a + b for a in "b c d f g h k l m n p r s t v w".split() for b in "a e i o u ar en il on".split()]
    return list(dict.fromkeys("".join(rnd.choice(syl) for _ in range(rnd.choice((2, 2, 3, 3, 4)))) for _ in range(n)))


def build(path: Path, profile: str, files: int, seed: int) -> None:
    """real: every file has its own topic, so most words sit in few files and a common one in about a third of them.
    harsh: one steep word list for all, common words are in 80% of the files that have text.
    books: like real, and one text in thirty is as long as a book (0.2 to 1.5 million characters)."""
    sys.path.insert(0, str(ROOT / "mac"))
    from sift.core import identifiers, plan, shared as shared_mod
    from sift.db import connection, migrate
    if path.exists():
        sys.exit(f"{path} is there already: remove it first")
    rnd = random.Random(seed)
    W = invented_words(rnd, 40000 if profile == "harsh" else 70000)
    W[:0] = HEAD
    W[60:60] = ACCENTED
    power = 0.95 if profile == "harsh" else 0.8
    cum = list(itertools.accumulate(1 / (i + 3) ** power for i in range(len(W))))
    topics = [rnd.sample(W[200:], 60) for _ in range(300)]

    def words(n: int, topic: list[str] | None = None) -> str:
        if topic is None or profile == "harsh":
            return " ".join(rnd.choices(W, cum_weights=cum, k=n))
        own = n // 2
        out = rnd.choices(topic, k=own) + rnd.choices(W, cum_weights=cum, k=n - own)
        rnd.shuffle(out)
        return " ".join(out)

    c = connection.open_writer(path)
    migrate.migrate(c, shared_mod.shared_dir() / "schema.sql", shared_mod.shared_dir() / "migrations")
    labels = list(shared_mod.load()["labels"]["canonical"])[:40]
    c.execute("BEGIN")
    c.execute("INSERT INTO roots(id, kind, path, name, added_at, state) VALUES (1, 'path', '/L', 'L', ?, 'ok')", (NOW,))
    c.executemany("INSERT INTO tags(id, name, created_at) VALUES (?, ?, ?)", [(i, t, NOW) for i, t in enumerate(TAGS, 1)])
    top, sub = W[:300], W[100:160]
    top[250:260] = [w.capitalize() for w in top[20:30]]      # folders that differ only in case
    exts, weights = [k[:2] for k in KINDS], [k[2] for k in KINDS]

    def insert(table: str, row: dict) -> None:
        c.execute(f"INSERT INTO {table}({', '.join(row)}) VALUES ({', '.join('?' * len(row))})", list(row.values()))

    for i in range(1, files + 1):
        ext, kind = rnd.choices(exts, weights)[0]
        topic = rnd.choice(topics)
        rel = f"{rnd.choice(top)}/{rnd.choice(sub)}" + (f"/{rnd.choice(topic)}" if rnd.random() < .3 else "")
        junk = rnd.random() < (.7 if kind == "image" else .15)
        name = f"IMG_{i}.{ext}" if junk else f"{words(rnd.choice((1, 2, 3)), topic)} {i}.{ext}"
        date = NOW - rnd.random() ** 2 * 1.2e8
        status = rnd.choices(("ok", "offline", "missing", "trashed"), (94, 3, 2, 1))[0]
        cats = rnd.choice((0, 1, 2, 2, 4, 8)) if kind == "image" else (16 if kind == "audio" else 0)
        long = kind in ("pdf", "document", "text", "code", "spreadsheet")
        content = words(int(min(9000, rnd.lognormvariate(5.6, 1.1))), topic) if long and rnd.random() < .95 else ""
        if profile == "books" and content and kind != "spreadsheet" and rnd.random() < 1 / 30:
            content = words(int(35000 * 7 ** rnd.random()), topic)
        ocr = words(rnd.randint(5, 80), topic) if (kind == "image" and rnd.random() < .5) or (kind == "video" and rnd.random() < .3) else ""
        speech = words(rnd.randint(50, 1500), topic) if kind == "audio" else ""
        title = words(4, topic) if rnd.random() < .4 else ""
        symbols = [f"{a}_{b}" if ext == "py" else a + b.capitalize() for a, b in
                   (rnd.sample(topic, 2) for _ in range(rnd.randint(1, 12)))] if kind == "code" else []
        tag_ids = rnd.sample(range(1, len(TAGS) + 1), rnd.choice((1, 1, 2))) if rnd.random() < .08 else []
        labs = rnd.sample(labels, 2) if kind == "image" and rnd.random() < .6 else []
        insert("files", dict(
            id=i, root_id=1, rel_path=f"{rel}/{name}", path=f"/L/{rel}/{name}", folder=f"/L/{rel}", name=name,
            name_key=name.casefold(), ext=ext, kind=kind, lang=LANG.get(ext), size=int(rnd.lognormvariate(11, 2)), mtime=date,
            best_date=date, inode=i, content_hash=f"h{i if rnd.random() < .95 else i // 7}", has_text=int(bool(content)),
            has_ocr=int(bool(ocr)), has_speech=int(bool(speech)), cats=cats, smart_title=title or None, junk_name=int(junk),
            favorite=int(rnd.random() < .02), last_opened=NOW - rnd.random() * 9e6 if rnd.random() < .05 else None,
            sensitivity=int(rnd.random() < .01), status=status, error="E_PARSE" if rnd.random() < .01 else None, first_seen=date,
            gps=int(rnd.random() < .05)))
        insert("doc_text", dict(
            file_id=i, name=identifiers.name_text(name), title=title, tags=" ".join(TAGS[t - 1] for t in tag_ids),
            labels=" ".join(x.replace("_", " ") for x in labs), path=identifiers.path_text(rel),
            symbols=identifiers.symbols_text(symbols), meta=words(3) if rnd.random() < .2 else "", content=content, ocr=ocr,
            transcript=speech))
        c.executemany("INSERT INTO file_tags(file_id, tag_id, added_at) VALUES (?, ?, ?)", [(i, t, NOW) for t in tag_ids])
        c.executemany("INSERT INTO file_labels(file_id, label, confidence, source) VALUES (?, ?, ?, 'vision')",
                      [(i, x, round(.4 + rnd.random() * .6, 3)) for x in labs])
        rows = []
        for col, text, step in (("content", content if kind == "pdf" else "", 2500), ("ocr", ocr, 60), ("transcript", speech, 90)):
            for n, a in enumerate(range(0, len(text), step)):
                rows.append((i, col, a, min(len(text), a + step), n * 4.0 if col == "transcript" else None,
                             n + 1 if col == "content" else None, None,
                             "[0.1,0.1,0.5,0.05]" if col == "ocr" else None, None))
        for n, s in enumerate(symbols):
            rows.append((i, "symbol", n * 11, n * 11 + len(s), None, None, n + 1, None, s))
        c.executemany("INSERT INTO segments(file_id, col, char_start, char_end, t_start, page, line, box, symbol) "
                      "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)", rows)
        todo = [("meta", 2), ("text", 2)] + ([("ocr", rnd.choice((0, 2, 2, 5)))] if kind in ("image", "pdf") else [])
        c.executemany("INSERT INTO tasks(file_id, stage, state, priority, updated_at) VALUES (?, ?, ?, 3, ?)",
                      [(i, s, st, NOW) for s, st in todo])
    c.execute("COMMIT")
    for sql, params in plan.plan_vocab():
        c.execute(sql, params)
    c.execute("PRAGMA wal_checkpoint(TRUNCATE)")
    c.close()
    print(f"built {path.name}: {profile}, {files} files, {path.stat().st_size >> 20} MB")


# ------------------------------------------------------------------------------------------------------- the queries
def query_set(index: Path, count: int) -> list[dict]:
    """Varied queries over the words this index holds: [{kind, fn, q, opts?, extra?}], the same for every version."""
    import sqlite3
    c = sqlite3.connect(f"file:{index.as_posix()}?mode=ro", uri=True)
    rnd = random.Random(11)
    terms = [r[0] for r in c.execute("SELECT term FROM vocab WHERE length(term) > 4 ORDER BY docs DESC, term")]
    n = len(terms)
    common = HEAD[:10] + ["the", "photo"]
    # stems are not words: read real ones back from the names and titles
    seen = [w for r in c.execute("SELECT title FROM doc_text WHERE title <> '' ORDER BY file_id LIMIT 3000") for w in r[0].split()]
    seen = [w for w in dict.fromkeys(seen) if len(w) > 4 and w.isascii()]
    names = [r[0] for r in c.execute("SELECT name FROM files WHERE junk_name = 0 ORDER BY id LIMIT 400")]
    folders = [r[0] for r in c.execute("SELECT folder FROM files GROUP BY folder ORDER BY count(*) DESC, folder LIMIT 30")]
    symbols = [r[0] for r in c.execute("SELECT DISTINCT symbol FROM segments WHERE symbol IS NOT NULL ORDER BY symbol LIMIT 200")]
    texts = [r[0].split() for r in c.execute("SELECT content FROM doc_text WHERE length(content) > 200 ORDER BY file_id LIMIT 200")]
    labels = [r[0] for r in c.execute("SELECT DISTINCT label FROM file_labels ORDER BY label LIMIT 6")]
    nfiles = c.execute("SELECT max(id) FROM files").fetchone()[0]
    c.close()
    pick = rnd.choice
    word = lambda: pick(seen)  # noqa: E731
    out: list[dict] = []

    def add(kind: str, q: str, extra: object = None, **opts: object) -> None:
        out.append({"kind": kind, "fn": "search", "q": q, "opts": {"mode": "submit", "limit": 50, **opts}, "extra": extra})

    def typo(w: str) -> str:
        i = rnd.randrange(1, len(w) - 1)
        return pick((w[:i] + w[i + 1:], w[:i] + w[i + 1] + w[i] + w[i + 2:], w[:i] + "q" + w[i + 1:], w + w[-1]))

    filters = ["type:pdf", "type:photos", "type:code", "ext:txt", "ext:zzz", "kind:audio", "lang:python", "tag:work", 'tag:"home stuff"',
               "tag:café,kids", "is:favorite", "is:untagged", "is:tagged", "is:duplicate", "is:unnamed", "is:missing",
               "is:unreadable", "is:private", "is:receipt", "is:screenshot", "has:text", "has:speech", "has:tags", "has:gps",
               "size:>1mb", "size:<20kb", "date:2025", "date:this-week", "before:2024", "after:2025-06", "modified:2025",
               f"in:{folders[0].rsplit('/', 2)[1]}", f'in:"{folders[1]}"', f"in:~/{folders[2][3:]}",
               "-type:pdf", "-tag:work", "-in:" + folders[3].rsplit("/", 1)[1], f"label:{labels[0]}", "(type:pdf OR type:code)"]
    # typing, key by key
    for w in ["report", "invoice meet", word(), word() + " " + word()[:3], names[3].rsplit(".", 1)[0], "IMG_12", "karbé", "type:pdf bud"]:
        for i in range(1, len(w) + 1):
            q = w[:i]
            if q.strip():
                last = q.split(" ")[-1]
                add("one or two letters" if len(last) < 3 else "as you type", q, mode="typing")
    for q in "a t z é 1 _ 東".split():
        add("one or two letters", q, mode="typing")
        add("one or two letters", q)
    for q in ("t", "re", "in"):
        add("one or two letters", q, mode="typing", sort=pick(("largest", "name")), offset=50)
        add("one or two letters", f"{q} type:pdf", mode="typing")
    # words
    for w in common:
        add("common word", w)
    for _ in range(14):
        add("word", word())
        add("two words", f"{word()} {pick(common)}")
        add("two words", f"{pick(common)} {pick(common)}")
        add("rare word", pick(terms[n // 2:]))
    for w in ACCENTED + ["karbe", "LONURA", "zilka"]:
        add("accents", w)
    for _ in range(10):
        t = pick(texts)
        i = rnd.randrange(len(t) - 3)
        add("phrase", '"' + " ".join(t[i:i + 2]) + '"')
        add("phrase", '"' + " ".join(t[i:i + 3]) + '"')
        add("phrase", f"{t[i]} NEAR {t[i + 2]}")
        add("three words", f"{word()} {pick(common)} {pick(common)}")
        add("name", pick(names))
        add("name", "name:" + pick(names).split(" ")[0])
        add("code symbol", pick(symbols))
        add("code symbol", "symbol:" + pick(symbols)[:7])
    add("name", "IMG_12")
    add("name", "jpg")
    # typos and nothing found
    for _ in range(12):
        add("typo", typo(word()))
        add("typo", f"{typo(word())} {pick(common)}")
    for q in ("zzqqxv", "budget qqzzy", f"{word()} qqzzy {word()}", "zzqqxv qqzzy", "type:pdf zzqqxv", '"qqzzy budget"', "the qqzzy invoice on a"):
        add("nothing found", q)
        add("nothing found", q, mode="typing")
        add("nothing found", q, noCorrect=True)
    # filters alone, with a common and with a rarer word
    for f in filters:
        add("filter alone", f)
        add("common word + filter", f"{pick(common)} {f}")
        add("word + filter", f"{word()} {f}")
    for f in rnd.sample(filters, 12):
        add("two filters", f"{pick(common)} {f} {pick(filters)}")
        add("as you type + filter", f"{f} {pick(common)[:4]}", mode="typing")
    # operators and scopes
    for q in (f"{word()} OR {word()}", f"(report OR {word()}) type:pdf", f"invoice -{word()}", "report -the", "-report", f"-{word()} type:pdf",
              f"said:{word()}", "said:meeting", "seen:report", f"seen:{word()}", "title:report", f"title:{word()}", "content:invoice",
              "meta:budget", "looks:abacus", f"path:{word()}", "folder:report", "budg*", f"{word()[:4]}* report", "invoice OR type:code",
              "said:report type:audio", "invoices last year", "pdfs from march", "big videos", "large pdfs report",
              "photos from last summer", "in 2024 report", "() -", '"', "report )", "a the of", ""):
        add("operators", q)
    # sorts and pages
    for sort in ("newest", "largest", "name"):
        for q in ("report", "type:pdf", "", "invoice type:pdf", word(), "budget qqzzy"):
            for offset in (0, 50, 150):
                add("sorted", q, sort=sort, offset=offset)
    for q in ("report", word(), "invoice type:code", "type:photos"):
        for offset, limit in ((50, 50), (190, 50), (900, 200), (0, 200), (0, 1), (5000, 50)):
            add("later page", q, offset=offset, limit=limit)
    # with candidates of the meaning and photo search
    for q in ("report", f"{word()} {word()}", "invoice type:pdf", "budget qqzzy", "zzqqxv", word(), "type:photos the"):
        lists = [{"kind": k, "items": [dict(id=rnd.randint(1, nfiles), score=round(rnd.random(), 4), col="content", charStart=0, charEnd=40)
                                       for _ in range(60)]} for k in ("meaning", "looks")]
        add("with meaning", q, {"lists": lists})
        add("with meaning", q, {"lists": lists[:1]}, offset=50)
    asked = [x["q"] for x in out if x["opts"]["mode"] == "submit" and not x["opts"].get("offset") and not x["opts"].get("sort")]
    facets = [{"kind": "facets, no filter" if ":" not in q else "facets, filter", "fn": "facets", "q": q} for q in dict.fromkeys(asked)]
    while len(out) < count:
        add("two words", f"{word()} {word()[:5]}")
        add("word + filter", f"{word()} {pick(filters)}")
    return out + facets


# ------------------------------------------------------------------------------------------------------- the workers
JS_WORKER = r"""
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { createInterface } from 'node:readline';
const [src, root, index] = process.argv.slice(-3);
const mod = (p) => import(pathToFileURL(p).href);
const { warn, error } = console; console.warn = console.error = () => {};
const wasm = readFileSync(`${root}/site/app/vendor/sqlite/sqlite3.wasm`);
const sqlite3 = await (await mod(`${root}/site/app/vendor/sqlite/sqlite3.mjs`)).default({ print() {}, printErr() {},
  instantiateWasm(i, ok) { WebAssembly.instantiate(wasm, i).then((r) => ok(r.instance, r.module)); return {}; } });
console.warn = warn; console.error = error;
const bytes = new Uint8Array(readFileSync(index));
bytes[18] = bytes[19] = 1;                                     // a WAL file cannot be opened from memory
const raw = new sqlite3.oo1.DB(':memory:', 'c');
const p = sqlite3.wasm.allocFromTypedArray(bytes);
const rc = sqlite3.capi.sqlite3_deserialize(raw.pointer, 'main', p, bytes.length, bytes.length, sqlite3.capi.SQLITE_DESERIALIZE_RESIZEABLE);
if (rc) throw new Error(`deserialize ${rc}`);
const { Db } = await mod(`${src}/site/app/engine/web/db.js`);
const db = new Db(raw, { name: 'index', sqlite3 });
db.exec('PRAGMA cache_size=-65536; CREATE INDEX IF NOT EXISTS doc_text_name ON doc_text(name)');
const sf = await mod(`${src}/site/app/engine/core/search_flow.js`);
const j = (n) => JSON.parse(readFileSync(`${src}/site/app/shared/${n}.json`, 'utf8'));
const shared = { constants: j('constants'), filetypes: j('filetypes'), languages: j('languages'), labels: j('labels') };
const ad = { all: (s, q) => db.all(s, q || []), check() {} };
console.log('ready');
for await (const line of createInterface({ input: process.stdin })) {
  const { fn, q, opts, extra, now, home, quiet } = JSON.parse(line);
  const t = performance.now();
  const out = fn === 'facets' ? sf.runFacets(ad, q, now, shared, { home }) : sf.runSearch(ad, q, { ...opts, home }, now, shared, extra || undefined);
  const ms = performance.now() - t;
  delete out.tookMs;
  console.log(JSON.stringify({ ms, out: quiet ? null : out }));
}
"""


def py_worker(index: str) -> None:
    """Runs with the `mac` folder of the version under test on sys.path."""
    import inspect
    from sift.core import search_flow as sf
    from sift.db import connection
    c = connection.open_reader(index)

    class Db:
        def all(self, sql: str, params: object = ()) -> list:
            return c.execute(sql, list(params or [])).fetchall()

        def check(self) -> None:
            pass

    print("ready", flush=True)
    db = Db()
    assert "extra" in inspect.signature(sf.run_search).parameters
    for line in sys.stdin:
        r = json.loads(line)
        t = time.perf_counter()
        if r["fn"] == "facets":
            out = sf.run_facets(db, r["q"], r["now"], None, {"home": r["home"]})
        else:
            out = sf.run_search(db, r["q"], {**r["opts"], "home": r["home"]}, r["now"], None, r["extra"])
        ms = (time.perf_counter() - t) * 1000
        out.pop("tookMs", None)
        print(json.dumps({"ms": ms, "out": None if r.get("quiet") else out}), flush=True)


class Worker:
    def __init__(self, port: str, src: Path, index: Path) -> None:
        env = dict(os.environ, TZ="America/New_York")
        if port == "py":
            env["PYTHONPATH"] = str(src / "mac")
            cmd = [sys.executable, str(Path(__file__).resolve()), "worker", str(index)]
        else:
            cmd = ["node", "--input-type=module", "-e", JS_WORKER, "--", str(src), str(ROOT), str(index)]
        self.p = subprocess.Popen(cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True, env=env, cwd=src)
        if self.p.stdout.readline().strip() != "ready":
            sys.exit(f"the {port} worker of {src} did not start")

    def send(self, item: dict, quiet: bool = False) -> None:
        self.item = item
        self.p.stdin.write(json.dumps({**item, "opts": item.get("opts"), "extra": item.get("extra"), "now": NOW, "home": HOME,
                                       "quiet": quiet}) + "\n")
        self.p.stdin.flush()

    def answer(self) -> dict:
        line = self.p.stdout.readline()
        if not line:
            sys.exit(f"a worker stopped at {self.item['q']!r}")
        return json.loads(line)

    def ask(self, item: dict, quiet: bool = False) -> dict:
        self.send(item, quiet)
        return self.answer()

    def close(self) -> None:
        self.p.stdin.close()
        self.p.wait()


def export(rev: str, tmp: Path) -> Path:
    dst = tmp / "base"
    dst.mkdir()
    ar = subprocess.run(["git", "-C", str(ROOT), "archive", rev, "mac/sift", "site/app/engine", "site/app/shared"], check=True, stdout=subprocess.PIPE)
    subprocess.run(["tar", "-x", "-C", str(dst)], input=ar.stdout, check=True)
    return dst


def first_difference(a: object, b: object, at: str = "") -> str:
    if isinstance(a, dict) and isinstance(b, dict):
        for k in sorted({*a, *b}):
            if a.get(k) != b.get(k) or (k in a) != (k in b):
                return first_difference(a.get(k), b.get(k), f"{at}.{k}")
    if isinstance(a, list) and isinstance(b, list):
        for i, (x, y) in enumerate(itertools.zip_longest(a, b)):
            if x != y:
                return first_difference(x, y, f"{at}[{i}]")
    return f"{at}: {json.dumps(a, ensure_ascii=False)[:200]} -> {json.dumps(b, ensure_ascii=False)[:200]}"


# ------------------------------------------------------------------------------------------------- compare and time
def pct(v: list[float], p: float) -> float:
    s = sorted(v)
    return s[min(len(s) - 1, max(0, math.ceil(p / 100 * len(s)) - 1))]


def compare(a: argparse.Namespace, base: Path) -> int:
    bad = 0
    for index in a.index:
        items = query_set(index, a.queries)
        outs: dict[str, list] = {}
        for port in a.ports.split(","):
            old, new = Worker(port, base, index), Worker(port, ROOT, index)
            n = {"search": 0, "facets": 0}
            diffs = 0
            for it in items:
                old.send(it), new.send(it)
                x, y = old.answer()["out"], new.answer()["out"]
                n[it["fn"]] += 1
                outs.setdefault(port, []).append(y)
                if json.dumps(x, sort_keys=True) != json.dumps(y, sort_keys=True):
                    diffs += 1
                    if diffs <= 10:
                        print(f"  {port} {it['fn']} {it['q']!r} {it.get('opts') or ''}\n    {first_difference(x, y)}")
            old.close()
            new.close()
            bad += diffs
            print(f"{index.name} {port}: {n['search']} searches, {n['facets']} facet counts, {diffs} differences")
        if len(outs) == 2:
            two = [it for it, x, y in zip(items, *outs.values()) if x != y]
            print(f"{index.name}: py and js give {'the same results' if not two else f'{len(two)} different results, first {two[0]}'}")
            if a.cross:
                bad += len(two)
    return 1 if bad else 0


def timing(a: argparse.Namespace, base: Path) -> int:
    mid = 0 if a.best else 50
    for index in a.index:
        items = query_set(index, 0)
        kinds: dict[str, list[dict]] = {}
        for it in items:
            kinds.setdefault(it["kind"], []).append(it)
        rnd = random.Random(3)
        items = [x for v in kinds.values() for x in rnd.sample(v, min(len(v), a.per_kind))]
        for port in a.ports.split(","):
            old, new = Worker(port, base, index), Worker(port, ROOT, index)
            ms: dict[str, tuple[list, list]] = {}
            slow: list[tuple[float, float, str]] = []
            for it in items:                                   # not counted: cold caches
                old.ask(it, True), new.ask(it, True)
            for it in items:
                pair: tuple[list, list] = ([], [])
                for r in range(a.rounds):
                    for w in ((0, 1) if r % 2 else (1, 0)):
                        pair[w].append((old, new)[w].ask(it, True)["ms"])
                both = ms.setdefault(it["kind"], ([], []))
                for w in (0, 1):
                    both[w].append(pct(pair[w], mid))
                slow.append((pct(pair[1], mid), pct(pair[0], mid), f"{it['fn']} {it['q']!r}"))
            old.close()
            new.close()
            print(f"\n{index.name}, {port}: ms per query, {'fastest' if a.best else 'median'} of {a.rounds} rounds in turns\n")
            print("| Kind of query | n | base p50 | base p95 | now p50 | now p95 |\n| --- | --- | --- | --- | --- | --- |")
            for k, (o, w) in ms.items():
                print(f"| {k} | {len(o)} | {pct(o, 50):.1f} | {pct(o, 95):.1f} | {pct(w, 50):.1f} | {pct(w, 95):.1f} |")
            print("\nSlowest now (ms, base ms):")
            for x, y, q in sorted(slow, reverse=True)[:8]:
                print(f"  {x:.1f}  {y:.1f}  {q}")
            print("Slower than the base:")
            worse = sorted(((x - y, x, y, q) for x, y, q in slow if x > y * 1.15 and x - y > 1.0), reverse=True)
            for _, x, y, q in worse[:12]:
                print(f"  {x:.1f}  {y:.1f}  {q}")
            print(f"  {len(worse)} of {len(slow)}")
    return 0


def main() -> int:
    if sys.argv[1:2] == ["worker"]:
        py_worker(sys.argv[2])
        return 0
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    sub = ap.add_subparsers(dest="cmd", required=True)
    b = sub.add_parser("build")
    b.add_argument("index", type=Path)
    b.add_argument("--profile", choices=("real", "harsh", "books"), default="real")
    b.add_argument("--files", type=int, default=25000)
    b.add_argument("--seed", type=int, default=5)
    for name in ("compare", "time"):
        s = sub.add_parser(name)
        s.add_argument("index", type=Path, nargs="+")
        s.add_argument("--base", default="HEAD")
        s.add_argument("--ports", default="py,js")
        s.add_argument("--queries", type=int, default=340)
        s.add_argument("--rounds", type=int, default=7)
        s.add_argument("--per-kind", type=int, default=14)
        s.add_argument("--best", action="store_true", help="time: the fastest round of a query, not the median (a busy machine)")
        s.add_argument("--cross", action="store_true", help="a difference between the two ports counts as well")
    a = ap.parse_args()
    if a.cmd == "build":
        build(a.index, a.profile, a.files, a.seed)
        return 0
    a.index = [p.resolve() for p in a.index]
    tmp = Path(tempfile.mkdtemp(prefix="sift-bench-"))
    try:
        base = export(a.base, tmp)
        return compare(a, base) if a.cmd == "compare" else timing(a, base)
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


if __name__ == "__main__":
    sys.stdout.reconfigure(line_buffering=True)
    sys.exit(main())
