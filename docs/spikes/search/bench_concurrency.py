"""WAL concurrency + incremental update/delete behaviour on the benchmark DB.
usage: python bench_concurrency.py [db_path] [seconds]

Model under test (what the app should do):
  * ONE writer connection, owned by the background indexer thread, batching ~100 files/transaction
  * each UI/search thread has its OWN read connection
  * journal_mode=WAL, synchronous=NORMAL, busy_timeout=5000
"""
import os
import random
import sqlite3
import statistics as st
import sys
import threading
import time

import gen_corpus
import search as S

DB = sys.argv[1] if len(sys.argv) > 1 else os.path.join(S.HERE, "bench.db")
SECONDS = float(sys.argv[2]) if len(sys.argv) > 2 else 20.0
QUERIES = ["invoice", "budget forecast", "passport", '"of the"', "kubernetes type:video", "receipt tag:taxes",
           "pass*", "meeting -draft lang:python", "the", "xylophonist", "said:password", "tax return in:Taxes"]


def pct(xs, p):
    xs = sorted(xs)
    return xs[min(len(xs) - 1, int(len(xs) * p))]


def reader(stop, lat, errors, seed):
    conn = S.connect(DB, readonly=True)
    rng = random.Random(seed)
    while not stop.is_set():
        q = rng.choice(QUERIES)
        t = time.perf_counter()
        try:
            S.search(conn, q, limit=20, fuzzy=False)
        except sqlite3.Error as e:
            errors.append(repr(e))
        lat.append((time.perf_counter() - t) * 1000)
    conn.close()


def writer(stop, stats, errors, batch=100):
    conn = S.connect(DB)
    n = 0
    t0 = time.perf_counter()
    commits = []
    for rec in gen_corpus.generate(10**9, seed=999):
        if stop.is_set():
            break
        rec["path"] = "/conc" + rec["path"]
        try:
            S.upsert_file(conn, rec)
            n += 1
            if n % batch == 0:
                t = time.perf_counter()
                conn.commit()
                commits.append((time.perf_counter() - t) * 1000)
        except sqlite3.Error as e:
            errors.append(repr(e))
            conn.rollback()
    conn.commit()
    stats.update(docs=n, secs=time.perf_counter() - t0, commit_ms_median=st.median(commits) if commits else 0,
                 commit_ms_max=max(commits) if commits else 0)
    conn.close()


def run(with_writer: bool, n_readers: int = 2):
    stop = threading.Event()
    lats = [[] for _ in range(n_readers)]
    r_err, w_err, w_stats = [], [], {}
    threads = [threading.Thread(target=reader, args=(stop, lats[i], r_err, i)) for i in range(n_readers)]
    if with_writer:
        threads.append(threading.Thread(target=writer, args=(stop, w_stats, w_err)))
    wal0 = os.path.getsize(DB + "-wal") if os.path.exists(DB + "-wal") else 0
    for t in threads:
        t.start()
    wal_max = 0
    t_end = time.time() + SECONDS
    while time.time() < t_end:
        time.sleep(0.25)
        if os.path.exists(DB + "-wal"):
            wal_max = max(wal_max, os.path.getsize(DB + "-wal"))
    stop.set()
    for t in threads:
        t.join()
    lat = [x for l in lats for x in l]
    label = f"{n_readers} readers + 1 writer" if with_writer else f"{n_readers} readers only     "
    print(f"{label}: {len(lat)} searches, median {st.median(lat):.1f} ms, p95 {pct(lat, .95):.1f}, p99 {pct(lat, .99):.1f}, "
          f"max {max(lat):.0f} ms; reader errors {len(r_err)}")
    if with_writer:
        print(f"   writer: {w_stats['docs']} files in {w_stats['secs']:.1f}s = {w_stats['docs'] / w_stats['secs']:.0f} files/s, "
              f"commit median {w_stats['commit_ms_median']:.1f} ms max {w_stats['commit_ms_max']:.0f} ms; "
              f"writer errors {len(w_err)}; WAL peak {wal_max / 1e6:.0f} MB (was {wal0 / 1e6:.0f})")
    for e in (r_err + w_err)[:3]:
        print("   ERROR", e)


def snapshot_isolation():
    """A reader inside a transaction keeps seeing its snapshot while the writer commits."""
    r, w = S.connect(DB, readonly=True), S.connect(DB)
    r.execute("BEGIN")
    before = r.execute("SELECT COUNT(*) FROM fts_docs WHERE fts_docs MATCH '\"zzsnapshotzz\"'").fetchone()[0]
    S.upsert_file(w, {"path": "/conc/snap.txt", "kind": "document", "mtime": time.time(), "content": "zzsnapshotzz"})
    w.commit()
    during = r.execute("SELECT COUNT(*) FROM fts_docs WHERE fts_docs MATCH '\"zzsnapshotzz\"'").fetchone()[0]
    r.execute("COMMIT")
    after = r.execute("SELECT COUNT(*) FROM fts_docs WHERE fts_docs MATCH '\"zzsnapshotzz\"'").fetchone()[0]
    print(f"snapshot isolation: reader saw {before} before, {during} during its open transaction, {after} after -> "
          f"{'OK' if (before, during, after) == (0, 0, 1) else 'UNEXPECTED'}")
    r.close(); w.close()


def two_writers():
    """A second writer does not fail immediately: it waits up to busy_timeout for the lock."""
    a = S.connect(DB)
    a.execute("BEGIN IMMEDIATE")
    S.upsert_file(a, {"path": "/conc/a.txt", "kind": "document", "mtime": 1.0, "content": "writer a"})
    res = {}

    def second():
        b = S.connect(DB)                       # its own connection, created in its own thread
        t = time.perf_counter()
        try:
            b.execute("BEGIN IMMEDIATE")
            S.upsert_file(b, {"path": "/conc/b.txt", "kind": "document", "mtime": 1.0, "content": "writer b"})
            b.commit()
            res["ok"] = (time.perf_counter() - t) * 1000
        except sqlite3.OperationalError as e:
            res["err"] = f"{e} after {(time.perf_counter() - t) * 1000:.0f} ms"
        b.close()
    th = threading.Thread(target=second)
    th.start()
    time.sleep(0.6)
    a.commit()
    th.join()
    print("two writers: second writer", f"waited {res['ok']:.0f} ms then succeeded" if "ok" in res else "FAILED: " + res["err"])
    a.close()


def incremental():
    conn = S.connect(DB)
    rng = random.Random(5)
    ids = [r[0] for r in conn.execute("SELECT id FROM files WHERE path NOT LIKE '/conc/%' ORDER BY id")]
    sample = rng.sample(ids, 1000)
    rows = [dict(r) for r in conn.execute(
        f"SELECT f.path, f.kind, f.mtime, f.size, d.content, d.ocr, d.title FROM files f JOIN doc_text d ON d.file_id = f.id "
        f"WHERE f.id IN ({','.join(map(str, sample))})")]
    chars = sum(len(r["content"]) + len(r["ocr"]) for r in rows)
    # 1) re-index 1000 existing files with changed content (UPSERT -> trigger 'delete' + insert)
    t, c = time.perf_counter(), time.process_time()
    for i, r in enumerate(rows):
        S.upsert_file(conn, dict(r, content=r["content"] + " zzupdatedzz", tags=["zzt"]))
        if i % 100 == 99:
            conn.commit()
    conn.commit()
    print(f"update 1000 files ({chars / 1e6:.1f} MB text): {time.perf_counter() - t:.2f}s wall, {time.process_time() - c:.2f}s cpu")
    n = conn.execute("SELECT COUNT(*) FROM fts_docs WHERE fts_docs MATCH '\"zzupdatedzz\"'").fetchone()[0]
    # 2) tag-only change (re-tokenises the whole doc because FTS5 rows are replaced as a unit)
    t, c = time.perf_counter(), time.process_time()
    fids = [r[0] for r in conn.execute("SELECT id FROM files WHERE path IN (%s)" % ",".join("?" * 200), [r["path"] for r in rows[:200]])]
    for fid in fids:
        S.set_tags(conn, fid, ["zzt", "zznew"])
    conn.commit()
    print(f"re-tag 200 files: {time.perf_counter() - t:.2f}s wall, {time.process_time() - c:.2f}s cpu")
    # 3) delete
    t, c = time.perf_counter(), time.process_time()
    for r in rows:
        S.delete_file(conn, r["path"])
    conn.commit()
    print(f"delete 1000 files: {time.perf_counter() - t:.2f}s wall, {time.process_time() - c:.2f}s cpu")
    left = conn.execute("SELECT COUNT(*) FROM fts_docs WHERE fts_docs MATCH '\"zzupdatedzz\"'").fetchone()[0]
    print(f"   matches for the marker word: {n} after update, {left} after delete")
    # 4) clean up everything this script added, then verify both external-content indexes
    t, c = time.perf_counter(), time.process_time()
    k = conn.execute("DELETE FROM files WHERE path LIKE '/conc/%'").rowcount
    conn.commit()
    print(f"delete {k} files added by the writer test: {time.perf_counter() - t:.2f}s wall, {time.process_time() - c:.2f}s cpu")
    t, c = time.perf_counter(), time.process_time()
    conn.execute("INSERT INTO fts_docs(fts_docs, rank) VALUES('integrity-check', 1)")
    conn.execute("INSERT INTO fts_names(fts_names, rank) VALUES('integrity-check', 1)")
    print(f"FTS5 integrity-check (index == doc_text) passed: {time.perf_counter() - t:.1f}s wall, {time.process_time() - c:.1f}s cpu")
    # the 'integrity-check' INSERTs opened an implicit transaction (Python sqlite3 legacy
    # isolation): commit first, or the checkpoint fails with "database table is locked".
    conn.commit()
    t = time.perf_counter()
    r = conn.execute("PRAGMA wal_checkpoint(TRUNCATE)").fetchone()
    print(f"wal_checkpoint(TRUNCATE): {time.perf_counter() - t:.2f}s -> {tuple(r)}")
    conn.close()


if __name__ == "__main__":
    print(f"sqlite {sqlite3.sqlite_version}, threadsafety={sqlite3.threadsafety}, load avg {os.getloadavg()[0]:.1f}")
    run(with_writer=False)
    run(with_writer=True)
    snapshot_isolation()
    two_writers()
    incremental()
