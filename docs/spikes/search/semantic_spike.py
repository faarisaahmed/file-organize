"""Local "search by meaning" spike: which embedder, which vector store, how to blend with bm25.

    python semantic_spike.py models     # quality (40 paraphrase queries) + speed + size of each embedder
    python semantic_spike.py vectors    # brute-force numpy vs sqlite-vec at 100k / 1M vectors
    python semantic_spike.py offline    # prove the chosen model loads with networking disabled

All downloads land in ./.cache/hf (HF_HOME is forced below) - nothing is written to ~.
The embedder classes at the top are liftable as-is.
"""
from __future__ import annotations

import os
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
os.environ.setdefault("HF_HOME", os.path.join(HERE, ".cache", "hf"))
os.environ.setdefault("HF_HUB_DISABLE_TELEMETRY", "1")
os.environ.setdefault("TOKENIZERS_PARALLELISM", "false")

import numpy as np  # noqa: E402

# =========================================================================== embedders (liftable)


class AppleSentenceEmbedder:
    """NLEmbedding.sentenceEmbedding (macOS 11+; en/es/fr/de/it/pt on 13.5). 512-d. No download.
    pip: pyobjc-framework-NaturalLanguage"""
    name, dim = "apple-nlembedding-sentence", 512

    def __init__(self, lang: str = "en"):
        import NaturalLanguage as NL
        self.emb = NL.NLEmbedding.sentenceEmbeddingForLanguage_(lang)
        if self.emb is None:
            raise RuntimeError(f"no sentence embedding for {lang}")

    def embed(self, texts: list) -> np.ndarray:
        out = np.zeros((len(texts), self.dim), dtype=np.float32)
        for i, t in enumerate(texts):
            v = self.emb.vectorForString_(t)
            if v is not None:
                out[i] = np.asarray(v, dtype=np.float32)
        return _l2(out)


class StaticEmbedder:
    """model2vec / 'potion' static embeddings WITHOUT the model2vec package: a token->vector table,
    mean-pooled.  Needs only numpy + tokenizers + safetensors.  No neural network runs at query time."""

    def __init__(self, model_dir: str, name: str = "potion"):
        from safetensors.numpy import load_file
        from tokenizers import Tokenizer
        self.name = name
        self.tok = Tokenizer.from_file(os.path.join(model_dir, "tokenizer.json"))
        self.tok.no_padding()
        self.tok.no_truncation()
        self.table = load_file(os.path.join(model_dir, "model.safetensors"))["embeddings"].astype(np.float32)
        self.dim = self.table.shape[1]
        self.unk = self.tok.token_to_id("[UNK]")

    def embed(self, texts: list, max_tokens: int = 512) -> np.ndarray:
        out = np.zeros((len(texts), self.dim), dtype=np.float32)
        for i, enc in enumerate(self.tok.encode_batch(texts, add_special_tokens=False)):
            ids = [t for t in enc.ids[:max_tokens] if t != self.unk]
            if ids:
                out[i] = self.table[ids].mean(axis=0)
        return _l2(out)


class OnnxEmbedder:
    """Sentence-transformer exported to ONNX (all-MiniLM-L6-v2, bge-small...). onnxruntime + tokenizers."""

    def __init__(self, onnx_path: str, tokenizer_json: str, name: str, pooling: str = "mean", threads: int = 4,
                 max_tokens: int = 256):
        import onnxruntime as ort
        from tokenizers import Tokenizer
        self.name, self.pooling = name, pooling
        self.tok = Tokenizer.from_file(tokenizer_json)
        self.tok.enable_truncation(max_length=max_tokens)
        self.tok.enable_padding()
        so = ort.SessionOptions()
        so.intra_op_num_threads = threads
        so.add_session_config_entry("session.intra_op.allow_spinning", "0")   # be a good citizen in a desktop app
        self.sess = ort.InferenceSession(onnx_path, so, providers=["CPUExecutionProvider"])
        self.inputs = {i.name for i in self.sess.get_inputs()}
        self.dim = self.sess.get_outputs()[0].shape[-1]

    def embed(self, texts: list, batch: int = 16) -> np.ndarray:
        outs = []
        for i in range(0, len(texts), batch):
            enc = self.tok.encode_batch(texts[i:i + batch])
            ids = np.array([e.ids for e in enc], dtype=np.int64)
            mask = np.array([e.attention_mask for e in enc], dtype=np.int64)
            feed = {"input_ids": ids, "attention_mask": mask}
            if "token_type_ids" in self.inputs:
                feed["token_type_ids"] = np.zeros_like(ids)
            h = self.sess.run(None, feed)[0]                      # (B, T, D)
            if self.pooling == "cls":
                v = h[:, 0]
            else:
                m = mask[..., None].astype(np.float32)
                v = (h * m).sum(1) / np.maximum(m.sum(1), 1)
            outs.append(v.astype(np.float32))
        return _l2(np.vstack(outs))


def _l2(x: np.ndarray) -> np.ndarray:
    n = np.linalg.norm(x, axis=1, keepdims=True)
    return x / np.maximum(n, 1e-9)

# =========================================================================== vector search (liftable)


def topk_cosine(matrix: np.ndarray, q: np.ndarray, k: int = 30):
    """Brute force. `matrix` rows and `q` are L2-normalised float32 -> cosine = dot product."""
    scores = matrix @ q
    k = min(k, len(scores))
    idx = np.argpartition(-scores, k - 1)[:k]
    idx = idx[np.argsort(-scores[idx])]
    return idx, scores[idx]


def rrf(rankings: list, k: int = 60, weights: list | None = None) -> list:
    """Reciprocal rank fusion. rankings: lists of ids, best first -> fused list of (id, score).
    Needs no score calibration between bm25 (unbounded, negative) and cosine (0..1)."""
    weights = weights or [1.0] * len(rankings)
    score = {}
    for w, ranking in zip(weights, rankings):
        for rank, doc_id in enumerate(ranking, 1):
            score[doc_id] = score.get(doc_id, 0.0) + w / (k + rank)
    return sorted(score.items(), key=lambda kv: -kv[1])

# =========================================================================== evaluation data

DOCS = [
    "Invoice #4471 from Acme Plumbing Supplies for repairing the kitchen sink leak. Total due $412.77.",
    "Boarding pass. Passenger: J. Doe. Flight TP 237 Lisbon to San Francisco. Seat 23A. Gate B12.",
    "Lease agreement for the apartment at 14 Elm Street. Monthly rent $1,850, security deposit due on signing.",
    "Recipe: slow-cooked beef stew with carrots, potatoes and red wine. Simmer for three hours.",
    "Meeting notes: the team agreed to migrate the cluster to Kubernetes in three phases starting in March.",
    "Lab results: cholesterol 190 mg/dL, blood glucose normal, vitamin D slightly low. Follow up in six months.",
    "Your car insurance policy renews on May 1. Annual premium $1,120. Coverage includes collision and theft.",
    "Lecture 7: introduction to neural networks, backpropagation and gradient descent.",
    "Warranty card for the Bosch dishwasher, valid for two years from the date of purchase.",
    "Voice memo: remember to renew the passport before the trip, and book the dentist.",
    "Tax return 2023, form 1040, adjusted gross income and deductions for home office.",
    "Wedding photo album: ceremony on the beach at sunset, family portraits, first dance.",
    "Resume: software engineer with five years of experience in Python, distributed systems and databases.",
    "Electricity bill for October: 420 kWh consumed, amount due $96.40, pay by November 15.",
    "Workout plan: Monday squats and lunges, Wednesday bench press, Friday deadlifts and pull-ups.",
    "Screenshot of the error: connection refused when the app tries to reach the database server on port 5432.",
    "Itinerary: three nights at Hotel Miramar in Barcelona, check-in June 4, breakfast included.",
    "Birthday party invitation for Emma turning six, Saturday at 2 pm at the trampoline park.",
    "Quarterly budget forecast: marketing spend up 12%, headcount flat, revenue target $4.2M.",
    "Vaccination record for the dog: rabies booster given, next due in one year. Vet: Dr. Patel.",
    "Password reset instructions for the home WiFi router, admin page at 192.168.1.1.",
    "Thesis draft chapter 3: methodology, survey design, and statistical analysis of the responses.",
    "Mortgage statement: principal balance $312,000, interest rate 3.4%, next payment due on the 1st.",
    "Podcast transcript: how sleep affects memory and learning, interview with a neuroscientist.",
    "Function parse_csv reads a comma separated file and returns a list of dictionaries.",
    "Concert tickets: two seats for the symphony orchestra, Friday 8 pm, row F.",
    "Garden plan: plant tomatoes and basil in the raised bed, water every two days.",
    "Performance review: exceeded expectations, promoted to senior analyst, salary increase of 8%.",
    "School report card: mathematics A, science B+, history A-, teacher comments on participation.",
    "User manual for the espresso machine: descaling procedure and cleaning the milk frother.",
    "Flight delay compensation claim submitted to the airline for the cancelled connection in Frankfurt.",
    "Minutes of the homeowners association: roof repair approved, new parking rules discussed.",
    "Prescription: amoxicillin 500 mg three times a day for seven days.",
    "Slides: onboarding new employees, company values, benefits and vacation policy.",
    "Bank statement: checking account, direct deposit of salary, withdrawals at ATM.",
    "Driver's license scan, expires 2027, class C.",
    "Chat log: planning the surprise farewell dinner for Marco at the Italian restaurant.",
    "Research paper on climate change impact on coral reef bleaching in the Pacific.",
    "Receipt from the hardware store: paint, brushes, sandpaper and masking tape, $58.12.",
    "Yoga class schedule: beginners on Tuesday evening, advanced on Saturday morning.",
]
# (query, index of the right document) - phrased the way people remember things, with little word overlap
QUERIES = [
    ("bill from the plumber", 0), ("plane ticket to california", 1), ("rental contract for my flat", 2),
    ("how to cook a meat casserole", 3), ("container orchestration rollout decision", 4), ("blood test report", 5),
    ("auto coverage renewal", 6), ("deep learning class notes", 7), ("guarantee for kitchen appliance", 8),
    ("reminder about travel document expiring", 9), ("IRS filing", 10), ("pictures from the marriage ceremony", 11),
    ("my CV", 12), ("power utility charges", 13), ("gym exercise routine", 14), ("can't connect to postgres", 15),
    ("where am I staying in Spain", 16), ("kid's party invite", 17), ("financial projections for next quarter", 18),
    ("pet shots", 19), ("how to change the wireless network login", 20), ("dissertation research methods", 21),
    ("home loan balance", 22), ("talk about rest and the brain", 23), ("code that loads spreadsheet rows", 24),
    ("classical music event", 25), ("growing vegetables", 26), ("annual appraisal and raise", 27),
    ("children's grades", 28), ("coffee maker instructions", 29), ("refund request for cancelled trip", 30),
    ("condo board meeting", 31), ("antibiotics dosage", 32), ("new hire orientation deck", 33),
    ("paycheck deposits", 34), ("ID card photo", 35), ("goodbye meal for a coworker", 36),
    ("global warming ocean study", 37), ("DIY supplies purchase", 38), ("stretching lessons timetable", 39),
]
# exact-token lookups: names, numbers, identifiers - where lexical search is already perfect
KEYWORD_QUERIES = [
    ("amoxicillin", 32), ("TP 237", 1), ("parse_csv", 24), ("form 1040", 10), ("Miramar", 16), ("4471", 0),
    ("192.168.1.1", 20), ("Dr. Patel", 19), ("port 5432", 15), ("Bosch", 8), ("Elm Street", 2), ("row F", 25),
    ("Marco", 36), ("kWh", 13), ("$58.12", 38),
]


def metrics(rankings: list, queries: list | None = None) -> dict:
    """rankings[i] = doc indices for queries[i], best first."""
    queries = queries or QUERIES
    r1 = r3 = mrr = 0.0
    for (q, gold), ranking in zip(queries, rankings):
        ranking = list(ranking)
        pos = ranking.index(gold) + 1 if gold in ranking else None
        r1 += pos == 1
        r3 += pos is not None and pos <= 3
        mrr += 1.0 / pos if pos else 0.0
    n = len(queries)
    return {"r@1": round(r1 / n, 2), "r@3": round(r3 / n, 2), "mrr": round(mrr / n, 2)}


def bm25_rankings(queries: list, op: str = "AND") -> list:
    """FTS5 baseline with the app's tokenizer. op='AND' is what the app runs (all words required);
    op='OR' is the most generous lexical baseline (any word)."""
    import sqlite3
    c = sqlite3.connect(":memory:")
    c.execute("CREATE VIRTUAL TABLE d USING fts5(t, tokenize='porter unicode61 remove_diacritics 2')")
    c.executemany("INSERT INTO d(rowid, t) VALUES (?, ?)", list(enumerate(DOCS)))
    out = []
    for q, _ in queries:
        words = [w for w in q.split() if any(ch.isalnum() for ch in w)]
        match = f" {op} ".join('"' + w.replace('"', '""') + '"' for w in words)
        out.append([r[0] for r in c.execute("SELECT rowid FROM d WHERE d MATCH ? ORDER BY rank", (match,))])
    return out


def dir_size_mb(path: str) -> float:
    total = 0
    for root, _, files in os.walk(path):
        for f in files:
            total += os.path.getsize(os.path.join(root, f))      # follows the HF cache symlinks to the blobs
    return total / 1e6


def rss_mb() -> float:
    import resource
    return resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / 1e6      # bytes on macOS


def fetch(repo: str, files: list) -> str:
    """One-time model download into ./.cache/hf. Returns the local snapshot dir."""
    from huggingface_hub import snapshot_download
    return snapshot_download(repo, allow_patterns=files)

# =========================================================================== experiments


def run_models():
    sets = (("paraphrase", QUERIES), ("keyword", KEYWORD_QUERIES))
    lex = {name: bm25_rankings(qs, "AND") for name, qs in sets}
    for name, qs in sets:
        print(f"{'bm25 AND (what the app runs)':36s} {name:10s} {metrics(lex[name], qs)}")
        print(f"{'bm25 OR  (any word)':36s} {name:10s} {metrics(bm25_rankings(qs, 'OR'), qs)}")
    chunk = " ".join(DOCS)[:1000]                         # ~1000-char chunk, ~200 tokens
    chunks = [chunk[i:] + chunk[:i] for i in range(0, 200, 2)]   # 100 distinct chunks
    sentences = [d[:100] for d in DOCS] * 3               # 120 short strings (~100 chars, OCR-line sized)

    def evaluate(make, label, size_mb, query_prefix=""):
        try:
            t = time.perf_counter()
            m = make()
            load = time.perf_counter() - t
            d = m.embed(DOCS)
            print(f"{label}")
            for name, qs in sets:
                q = m.embed([query_prefix + x for x, _ in qs])
                rankings = [list(np.argsort(-s)) for s in q @ d.T]
                # hybrid as the app would do it: strict lexical hits + top-10 semantic neighbours, fused by RRF
                fused = [[i for i, _ in rrf([a, list(r[:10])])] for a, r in zip(lex[name], rankings)]
                print(f"    {name:10s} semantic only {metrics(rankings, qs)}   RRF(bm25 AND, semantic) {metrics(fused, qs)}")
            m.embed(chunks[:4])                           # warm up
            cpu, wall = time.process_time(), time.perf_counter()
            m.embed(chunks)
            wall, cpu = time.perf_counter() - wall, time.process_time() - cpu
            cpu2 = time.process_time()
            m.embed(sentences)
            cpu2 = time.process_time() - cpu2
            t = time.process_time()
            for x, _ in QUERIES:
                m.embed([x])
            q_ms = (time.process_time() - t) / len(QUERIES) * 1000
            print(f"    dim {m.dim}, load {load:.2f}s, 1000-char chunks: {len(chunks) / cpu:.0f}/cpu-s ({len(chunks) / wall:.0f}/s wall), "
                  f"100-char strings: {len(sentences) / cpu2:.0f}/cpu-s, query {q_ms:.2f} cpu-ms, "
                  f"model files {size_mb:.0f} MB, peak RSS so far {rss_mb():.0f} MB")
        except Exception as e:                            # keep going: report what failed
            print(f"{label:42s} FAILED: {type(e).__name__}: {e}")

    evaluate(AppleSentenceEmbedder, "Apple NLEmbedding sentence (en, 512d)", 0)

    for repo, label in (("minishlab/potion-base-8M", "potion-base-8M (static, 256d)"),
                        ("minishlab/potion-retrieval-32M", "potion-retrieval-32M (static, 512d)")):
        try:
            p = fetch(repo, ["model.safetensors", "tokenizer.json", "config.json"])
            evaluate(lambda p=p, label=label: StaticEmbedder(p, label), label, dir_size_mb(p))
        except Exception as e:
            print(f"{label:42s} DOWNLOAD FAILED: {type(e).__name__}: {e}")

    onnx = [
        ("sentence-transformers/all-MiniLM-L6-v2", "onnx/model.onnx", "all-MiniLM-L6-v2 ONNX fp32 (384d)", "mean", ""),
        ("sentence-transformers/all-MiniLM-L6-v2", "onnx/model_qint8_arm64.onnx", "all-MiniLM-L6-v2 ONNX int8 (384d)", "mean", ""),
        ("Xenova/bge-small-en-v1.5", "onnx/model_quantized.onnx", "bge-small-en-v1.5 ONNX int8 (384d)", "cls",
         "Represent this sentence for searching relevant passages: "),
    ]
    for repo, fn, label, pooling, prefix in onnx:
        try:
            p = fetch(repo, [fn, "tokenizer.json"])
            size = (os.path.getsize(os.path.join(p, fn)) + os.path.getsize(os.path.join(p, "tokenizer.json"))) / 1e6
            evaluate(lambda p=p, fn=fn, label=label, pooling=pooling: OnnxEmbedder(
                os.path.join(p, fn), os.path.join(p, "tokenizer.json"), label, pooling, threads=1), label, size, prefix)
        except Exception as e:
            print(f"{label:42s} DOWNLOAD FAILED: {type(e).__name__}: {e}")


def _timeit(fn, reps):
    """-> (min wall ms, cpu ms per call). min-wall approximates an idle machine; cpu sums all BLAS threads."""
    best, cpu0 = 1e9, time.process_time()
    for _ in range(reps):
        t = time.perf_counter()
        fn()
        best = min(best, (time.perf_counter() - t) * 1000)
    return best, (time.process_time() - cpu0) / reps * 1000


def run_vectors():
    import apsw
    import sqlite_vec
    rng = np.random.default_rng(0)
    BLOCK = 65536
    for n, dim, with_vec in ((100_000, 256, True), (100_000, 384, True), (1_000_000, 256, True)):
        m = _l2(rng.standard_normal((n, dim), dtype=np.float32))
        q = _l2(rng.standard_normal((1, dim), dtype=np.float32))[0]
        exact = set(topk_cosine(m, q, 30)[0].tolist())
        f32 = _timeit(lambda: topk_cosine(m, q, 30), 10)
        print(f"numpy float32  {n:>9,d} x {dim}: {f32[0]:7.2f} ms/query min-wall ({f32[1]:7.1f} cpu-ms), {m.nbytes / 1e6:6.0f} MB RAM")

        # float16 storage (half the RAM / disk). numpy has no fast f16 BLAS -> upcast block by block.
        h = m.astype(np.float16)

        def f16q():
            s = np.concatenate([h[i:i + BLOCK].astype(np.float32) @ q for i in range(0, n, BLOCK)])
            return np.argpartition(-s, 29)[:30]
        t16 = _timeit(f16q, 3)
        ov16 = len(exact & set(f16q().tolist())) / 30
        print(f"numpy float16  {n:>9,d} x {dim}: {t16[0]:7.2f} ms/query min-wall ({t16[1]:7.1f} cpu-ms), {h.nbytes / 1e6:6.0f} MB RAM, top-30 overlap {ov16:.2f}")
        del h

        # int8 scalar quantisation (quarter the RAM)
        q8 = np.clip(np.round(m * 127), -127, 127).astype(np.int8)

        def i8q():
            s = np.concatenate([q8[i:i + BLOCK].astype(np.float32) @ q for i in range(0, n, BLOCK)])
            return np.argpartition(-s, 29)[:30]
        t8 = _timeit(i8q, 3)
        ov8 = len(exact & set(i8q().tolist())) / 30
        print(f"numpy int8     {n:>9,d} x {dim}: {t8[0]:7.2f} ms/query min-wall ({t8[1]:7.1f} cpu-ms), {q8.nbytes / 1e6:6.0f} MB RAM, top-30 overlap {ov8:.2f}")
        del q8

        # filtered search (e.g. type:image): restrict to a candidate id subset
        sub = np.sort(rng.choice(n, n // 10, replace=False))
        tf = _timeit(lambda: topk_cosine(m[sub], q, 30), 3)
        print(f"numpy float32  {n:>9,d} x {dim}: {tf[0]:7.2f} ms/query min-wall when pre-filtered to 10% of rows (fancy-index copy + matmul)")

        if with_vec:
            # sqlite-vec needs load_extension -> apsw (the stdlib sqlite3 on this Mac is built with OMIT_LOAD_EXTENSION)
            path = os.path.join(HERE, "tmp", f"vec_{n}_{dim}.db")
            os.makedirs(os.path.dirname(path), exist_ok=True)
            for e in ("", "-wal", "-shm"):
                if os.path.exists(path + e):
                    os.remove(path + e)
            c = apsw.Connection(path)
            c.enable_load_extension(True)
            c.load_extension(sqlite_vec.loadable_path())
            c.execute("PRAGMA journal_mode=WAL")
            c.execute("PRAGMA synchronous=NORMAL")
            c.execute(f"CREATE VIRTUAL TABLE v USING vec0(embedding float[{dim}] distance_metric=cosine)")
            t, cpu = time.perf_counter(), time.process_time()
            c.execute("BEGIN")
            c.executemany("INSERT INTO v(rowid, embedding) VALUES (?, ?)", ((i, m[i].tobytes()) for i in range(n)))
            c.execute("COMMIT")
            ins, ins_cpu = time.perf_counter() - t, time.process_time() - cpu
            c.execute("PRAGMA wal_checkpoint(TRUNCATE)")
            qb = q.tobytes()
            rows = []
            knn = _timeit(lambda: rows.append(c.execute("SELECT rowid, distance FROM v WHERE embedding MATCH ? AND k = 30", (qb,)).fetchall()), 3)
            same = len(set(r[0] for r in rows[-1]) & exact) / 30
            print(f"sqlite-vec vec0 {n:>8,d} x {dim}: {knn[0]:7.2f} ms/query min-wall ({knn[1]:7.1f} cpu-ms), insert {ins:5.1f} s wall / {ins_cpu:5.1f} cpu-s, "
                  f"db {os.path.getsize(path) / 1e6:6.0f} MB, top-30 overlap with numpy {same:.2f}")
            c.close()
            for e in ("", "-wal", "-shm"):
                if os.path.exists(path + e):
                    os.remove(path + e)
        del m
        print()


def run_offline():
    """Load + embed with the network forbidden (HF offline flags + a socket kill-switch)."""
    import socket
    os.environ["HF_HUB_OFFLINE"] = "1"

    def deny(*a, **k):
        raise RuntimeError("network access attempted")
    socket.socket.connect = deny
    socket.create_connection = deny
    base = os.path.join(os.environ["HF_HOME"], "hub", "models--minishlab--potion-base-8M", "snapshots")
    snap = os.path.join(base, sorted(os.listdir(base))[0])
    m = StaticEmbedder(snap, "potion-base-8M")
    v = m.embed(["plane ticket to california", DOCS[1], DOCS[3]])
    print("offline OK:", m.name, v.shape, "cos(query, boarding pass) = %.3f, cos(query, recipe) = %.3f" % (v[0] @ v[1], v[0] @ v[2]))
    a = AppleSentenceEmbedder()
    v = a.embed(["plane ticket to california", DOCS[1], DOCS[3]])
    print("offline OK:", a.name, v.shape, "cos(query, boarding pass) = %.3f, cos(query, recipe) = %.3f" % (v[0] @ v[1], v[0] @ v[2]))


if __name__ == "__main__":
    what = sys.argv[1] if len(sys.argv) > 1 else "models"
    {"models": run_models, "vectors": run_vectors, "offline": run_offline}[what]()
