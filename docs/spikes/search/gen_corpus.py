"""Synthetic corpus generator for the search spike.

Yields ~N "extracted file" records with realistic size mix:
  35% images   -> short, noisy OCR text (20-600 chars)
  25% documents-> lognormal body, median ~2.5 KB, tail to ~300 KB
  20% code     -> 0.5-20 KB of pseudo source in several languages
   8% audio    -> time-coded transcript segments (1-40 min of speech)
   5% video    -> transcript segments + sparse on-screen frame text
   7% other    -> no extractable text at all (name/metadata only)

Words are drawn from /usr/share/dict/words with a Zipf distribution (plus a
hand-written head of real stop-words) so posting lists have a realistic shape:
a few terms hit >50% of docs, most terms are rare.

A handful of deterministic "needle" files are planted so that functional
checks (ranking, time-codes, typo tolerance) have known answers.
"""
from __future__ import annotations

import hashlib
import random
import time

import numpy as np

COMMON = (
    "the of and to a in is it you that he was for on are with as I his they be at one have this from or had by "
    "not word but what some we can out other were all there when up use your how said an each she which do their "
    "time if will way about many then them write would like so these her long make thing see him two has look more "
    "day could go come did number sound no most people my over know water than call first who may down side been "
    "now find any new work part take get place made live where after back little only round man year came show "
    "every good me give our under name very through just form sentence great think say help low line differ turn "
    "cause much mean before move right boy old too same tell does set three want air well also play small end put "
    "home read hand port large spell add even land here must big high such follow act why ask men change went "
    "light kind off need house picture try us again animal point mother world near build self earth father"
).split()

DOMAIN = (
    "invoice receipt budget forecast meeting agenda contract tax return passport insurance policy report summary "
    "project proposal schedule deadline payment account balance statement salary travel flight hotel booking "
    "recipe workout doctor appointment prescription warranty manual lecture notes homework thesis draft review "
    "presentation slides customer order shipping tracking password login server database migration deploy "
    "kubernetes docker python javascript function class interface module package release bug feature design"
).split()

LANGS = {
    "python": ("py", ["def", "class", "import", "return", "self", "None", "for", "in", "if", "else", "with", "as"]),
    "javascript": ("js", ["function", "const", "let", "return", "export", "import", "async", "await", "if", "else"]),
    "typescript": ("ts", ["function", "const", "interface", "return", "export", "import", "type", "async", "await"]),
    "swift": ("swift", ["func", "let", "var", "struct", "class", "return", "guard", "import", "if", "else"]),
    "go": ("go", ["func", "package", "import", "return", "struct", "type", "if", "else", "for", "range"]),
    "rust": ("rs", ["fn", "let", "mut", "impl", "struct", "use", "pub", "match", "if", "else"]),
    "c": ("c", ["int", "void", "struct", "return", "include", "static", "if", "else", "for", "while"]),
    "sql": ("sql", ["select", "from", "where", "join", "group", "order", "insert", "update", "create", "table"]),
}
DOC_EXTS = ["pdf", "pdf", "pdf", "docx", "txt", "md", "pages", "html", "rtf", "epub"]
IMG_EXTS = ["jpg", "jpg", "png", "png", "heic", "webp"]
AUD_EXTS = ["m4a", "mp3", "wav"]
VID_EXTS = ["mp4", "mov", "mkv"]
OTHER = [("zip", "archive"), ("dmg", "archive"), ("bin", "other"), ("psd", "image"), ("sketch", "other")]
TAGS = ["receipts", "work", "personal", "taxes", "travel", "school", "family", "ideas", "todo", "archive",
        "health", "house", "car", "recipes", "screenshots", "meetings"]
FOLDERS = ["Documents", "Documents/Taxes/2023", "Documents/Work/Reports", "Desktop", "Downloads",
           "Pictures/Screenshots", "Pictures/2022/Lisbon", "Pictures/2024", "Movies", "Music/Memos",
           "Projects/sift/src", "Projects/website/lib", "Projects/thesis", "Documents/School/CS101"]


class Vocab:
    """Zipfian sampler over ~60k words."""

    def __init__(self, rng: np.random.Generator, size: int = 60000):
        with open("/usr/share/dict/words") as fh:
            words = [w.strip() for w in fh if 3 <= len(w.strip()) <= 12 and w.strip().isalpha()]
        r = random.Random(7)
        r.shuffle(words)
        seen = set()
        vocab = []
        for w in COMMON + DOMAIN + [w.lower() for w in words]:
            if w not in seen:
                seen.add(w)
                vocab.append(w)
        self.words = np.array(vocab[:size], dtype=object)
        ranks = np.arange(1, len(self.words) + 1, dtype=np.float64)
        p = 1.0 / ranks ** 1.05
        self.cdf = np.cumsum(p / p.sum())
        self.rng = rng

    def sample(self, n: int) -> list[str]:
        idx = np.searchsorted(self.cdf, self.rng.random(n))
        return self.words[np.minimum(idx, len(self.words) - 1)].tolist()

    def text(self, n_words: int) -> str:
        w = self.sample(n_words)
        # sentence-ish punctuation every ~14 words
        for i in range(13, len(w), 14):
            w[i] = w[i] + "."
        return " ".join(w)


def _ocr_noise(r: random.Random, s: str, rate: float = 0.02) -> str:
    subs = {"o": "0", "l": "1", "i": "l", "e": "c", "s": "5", "a": "o", "m": "rn"}
    out = []
    for ch in s:
        if ch in subs and r.random() < rate:
            out.append(subs[ch])
        else:
            out.append(ch)
    return "".join(out)


def _code(r: random.Random, v: Vocab, lang: str, n_lines: int) -> str:
    kw = LANGS[lang][1]
    words = v.sample(n_lines * 6)
    wi = iter(words)
    lines = []
    for i in range(n_lines):
        a, b, c, d, e, f = (next(wi) for _ in range(6))
        style = r.random()
        if style < 0.25:
            ident = f"{a}_{b}_{c}"                      # snake_case
            lines.append(f"{kw[0]} {ident}({d}, {e}):  # {f}")
        elif style < 0.5:
            ident = a + b.capitalize() + c.capitalize()  # camelCase
            lines.append(f"    {r.choice(kw)} {ident} = {d}.{e}({f});")
        elif style < 0.7:
            lines.append(f"    {r.choice(kw)} {a} {r.choice(['==', '!=', '<', '>='])} {r.randint(0, 999)} {{ {b}({c}) }}")
        elif style < 0.85:
            lines.append(f"    // {a} {b} {c} {d} {e} {f}")
        else:
            lines.append(f"    {r.choice(kw)} {a}.{b}[{r.randint(0, 64)}] + \"{c} {d}\"")
    return "\n".join(lines)


def _segments(r: random.Random, v: Vocab, minutes: float):
    """Speech segments: [(t_start, t_end, text)], ~150 wpm, 2-6 s each."""
    t, out = 0.0, []
    end = minutes * 60
    n_est = int(end / 3.5) + 8
    lens = [r.randint(5, 14) for _ in range(n_est)]
    words = v.sample(sum(lens))
    wi = 0
    for n in lens:
        if t >= end:
            break
        dur = n / 2.5 + r.random() * 0.6
        out.append((round(t, 2), round(t + dur, 2), " ".join(words[wi:wi + n])))
        wi += n
        t += dur + r.random() * 0.8
    return out


def needles(now: float):
    """Deterministic files with known content, for functional checks."""
    day = 86400
    return [
        dict(path="/Users/u/Documents/notes.txt", kind="document", title="",
             content="Agenda. The quarterly budget forecast for the zanzibar office is attached. "
                     "Follow up with finance about headcount.", mtime=now - 3 * day, tags=["work"]),
        dict(path="/Users/u/Pictures/2024/IMG_4821.heic", kind="image",
             ocr="Guest WiFi  Network: CasaAzul  Password: tangerine-walrus-42", mtime=now - 9 * day, tags=[]),
        dict(path="/Users/u/Music/Memos/New Recording 12.m4a", kind="audio", duration=190.0,
             segments=[(0.0, 4.1, "okay quick note to self before i forget"),
                       (118.2, 124.9, "also i still need to book the dentist"),
                       (125.0, 131.5, "remember to renew the passport before the trip to lisbon"),
                       (131.9, 136.0, "and pick up the dry cleaning on thursday")],
             mtime=now - 40 * day, tags=[]),
        dict(path="/Users/u/Movies/screen-recording-0412.mov", kind="video", duration=300.0,
             segments=[(2.0, 7.0, "welcome everyone to the infrastructure sync"),
                       (58.0, 66.0, "so on this slide you can see the rollout phases")],
             frames=[(1.0, "Infra Sync  Agenda"), (61.0, "SLIDE 3: Kubernetes migration plan  Phase 1 staging"),
                     (121.0, "SLIDE 4: Rollback strategy")],
             mtime=now - 200 * day, tags=["work", "meetings"]),
        dict(path="/Users/u/Projects/sift/src/finance.py", kind="code", lang="python",
             content="import math\n\ndef calculate_compound_interest(principal, rate, years):\n"
                     "    \"\"\"Return the compounded amount.\"\"\"\n"
                     "    return principal * math.pow(1 + rate, years)\n\n"
                     "class LoanAmortizationSchedule:\n    def monthlyPayment(self):\n        pass\n",
             mtime=now - 2 * day, tags=[]),
        # filename-vs-content ranking: 'xylophonist' in a NAME here, in CONTENT elsewhere
        dict(path="/Users/u/Documents/xylophonist contract.pdf", kind="document", title="Agreement",
             content="This agreement is made between the parties.", mtime=now - 400 * day, tags=[]),
        dict(path="/Users/u/Documents/misc-2.pdf", kind="document", title="",
             content="We hired a xylophonist for the wedding. " + "Lorem ipsum dolor sit amet. " * 40,
             mtime=now - 30 * day, tags=[]),
        dict(path="/Users/u/Documents/Taxes/2023/scan0007.pdf", kind="document", title="Form 1040",
             content="", ocr="Acme Plumbing Supplies  RECEIPT  Total $412.77  Thank you",
             mtime=now - 300 * day, tags=["receipts", "taxes"]),
        # exact duplicates (same hash)
        dict(path="/Users/u/Downloads/boarding pass.pdf", kind="document", content="Boarding pass LIS to SFO seat 23A",
             mtime=now - 12 * day, tags=["travel"], hash="dupdupdup1"),
        dict(path="/Users/u/Downloads/boarding pass (1).pdf", kind="document", content="Boarding pass LIS to SFO seat 23A",
             mtime=now - 12 * day, tags=[], hash="dupdupdup1"),
        dict(path="/Users/u/Documents/Résumé Zoë.docx", kind="document", title="Curriculum Vitae",
             content="Experienced café manager, naïve Bayes enthusiast.", mtime=now - 60 * day, tags=["personal"]),
    ]


def generate(n: int = 100_000, seed: int = 1234, now: float | None = None):
    """Yield dict records. Keys: path, folder, name, ext, kind, lang, size, mtime, hash,
    title, tags(list), content, ocr, segments [(t0,t1,text)], frames [(t,text)], duration."""
    now = now or time.time()
    r = random.Random(seed)
    v = Vocab(np.random.default_rng(seed))

    def finish(d):
        path = d["path"]
        folder, _, name = path.rpartition("/")
        ext = name.rpartition(".")[2].lower() if "." in name else ""
        d.setdefault("folder", folder)
        d.setdefault("name", name)
        d.setdefault("ext", ext)
        for k in ("title", "content", "ocr"):
            d.setdefault(k, "")
        d.setdefault("lang", None)
        d.setdefault("tags", [])
        d.setdefault("segments", [])
        d.setdefault("frames", [])
        d.setdefault("duration", None)
        body = d["content"] + d["ocr"] + "".join(s[2] for s in d["segments"])
        d.setdefault("hash", hashlib.blake2b((path + body[:200]).encode(), digest_size=8).hexdigest())
        d.setdefault("size", max(200, len(body) * r.randint(1, 40)))
        return d

    for d in needles(now):
        yield finish(d)

    for i in range(n - len(needles(now))):
        x = r.random()
        folder = "/Users/u/" + r.choice(FOLDERS)
        mtime = now - abs(r.gauss(0, 500)) * 86400
        tags = r.sample(TAGS, r.choice([0, 0, 0, 1, 1, 2]))
        d = dict(mtime=mtime, tags=tags)
        if x < 0.35:      # image with OCR
            ext = r.choice(IMG_EXTS)
            name = r.choice([f"IMG_{r.randint(1000, 9999)}", f"Screenshot 2024-{r.randint(1, 12):02d}-{r.randint(1, 28):02d} at {r.randint(8, 22)}.{r.randint(10, 59)}.{r.randint(10, 59)}",
                             f"scan{r.randint(1, 999):04d}", f"photo-{i}"]) + r.choice(["", "", f" ({i})", f"-{i}"])
            n_words = min(120, max(0, int(r.lognormvariate(2.6, 0.9))))
            ocr = v.text(n_words) if n_words else ""
            if r.random() < 0.4:
                ocr += f" TOTAL ${r.randint(1, 900)}.{r.randint(0, 99):02d} {r.randint(1, 12):02d}/{r.randint(1, 28):02d}/20{r.randint(18, 25)}"
            d.update(path=f"{folder}/{name}.{ext}", kind="image", ocr=_ocr_noise(r, ocr))
        elif x < 0.60:    # document
            ext = r.choice(DOC_EXTS)
            n_words = min(50000, max(30, int(r.lognormvariate(6.0, 1.2))))  # median ~400 words ~2.5KB
            w = v.sample(3)
            name = r.choice([f"{w[0]} {w[1]}", f"{w[0]}_{w[1]}_{r.randint(1, 30)}", f"Untitled {r.randint(1, 400)}", f"doc{i}", f"{w[0]}-final-v{r.randint(1, 9)}"])
            d.update(path=f"{folder}/{name}{r.choice(['', '', f' {i}'])}.{ext}", kind="document",
                     title=" ".join(v.sample(r.randint(2, 7))).title() if r.random() < 0.7 else "",
                     content=v.text(n_words))
        elif x < 0.80:    # code
            lang = r.choice(list(LANGS))
            ext = LANGS[lang][0]
            n_lines = min(2500, max(8, int(r.lognormvariate(4.3, 0.9))))  # median ~75 lines
            w = v.sample(2)
            d.update(path=f"{folder}/{w[0]}_{w[1]}{r.choice(['', '', f'_{i}'])}.{ext}", kind="code", lang=lang, content=_code(r, v, lang, n_lines))
        elif x < 0.88:    # audio
            minutes = min(60, max(0.3, r.lognormvariate(1.6, 0.9)))        # median ~5 min
            d.update(path=f"{folder}/{r.choice(['New Recording', 'Voice Memo', 'lecture', 'call'])} {r.randint(1, 999)}.{r.choice(AUD_EXTS)}",
                     kind="audio", segments=_segments(r, v, minutes), duration=minutes * 60)
        elif x < 0.93:    # video
            minutes = min(90, max(0.2, r.lognormvariate(1.8, 1.0)))
            frames = [(float(t), _ocr_noise(r, v.text(r.randint(2, 14))))
                      for t in range(1, int(minutes * 60), 10) if r.random() < 0.35]
            d.update(path=f"{folder}/{r.choice(['clip', 'Screen Recording', 'MVI', 'talk'])}_{r.randint(1, 9999)}.{r.choice(VID_EXTS)}",
                     kind="video", segments=_segments(r, v, minutes * 0.7), frames=frames, duration=minutes * 60)
        else:             # no text
            ext, kind = r.choice(OTHER)
            w = v.sample(2)
            d.update(path=f"{folder}/{w[0]}-{w[1]}-{i}.{ext}", kind=kind)
        yield finish(d)


if __name__ == "__main__":
    t = time.time()
    n = chars = 0
    kinds = {}
    for d in generate(100_000):
        n += 1
        c = len(d["content"]) + len(d["ocr"]) + sum(len(s[2]) for s in d["segments"]) + sum(len(f[1]) for f in d["frames"])
        chars += c
        k = kinds.setdefault(d["kind"], [0, 0])
        k[0] += 1
        k[1] += c
    print(f"{n} docs, {chars / 1e6:.1f} MB text, generated in {time.time() - t:.1f}s")
    for k, (cnt, c) in kinds.items():
        print(f"  {k:9s} {cnt:6d} files  {c / 1e6:7.1f} MB  avg {c / max(cnt, 1):8.0f} chars")
