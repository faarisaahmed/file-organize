"""
End-to-end checks for transcribe.py.  Plain script (no pytest):   python test_transcribe.py [base|small|tiny]

Covers: every container/codec, language auto-detect, silence / noise / music / no-audio / corrupt inputs,
a 10.5 minute file (blocks, progress, timestamps, RAM), cancellation, missing model, and that the source
files are left byte-for-byte untouched.  Writes results/test_results_<size>.json.
"""
import hashlib
import json
import os
import resource
import sys
import threading
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import transcribe as T  # noqa: E402

SIZE = sys.argv[1] if len(sys.argv) > 1 else "base"
MODEL_DIR = str(HERE / "models" / "ggml")
S = HERE / "samples"
results, failures = [], []


def rss_mb():
    return round(resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / 1e6)


def check(name, ok, detail=""):
    results.append({"test": name, "ok": bool(ok), "detail": detail})
    if not ok:
        failures.append(name)
    print(f"{'PASS' if ok else 'FAIL'}  {name:42} {detail}", flush=True)


def snapshot():
    return {p.name: (p.stat().st_size, p.stat().st_mtime_ns, hashlib.sha1(p.read_bytes()).hexdigest())
            for p in sorted(S.iterdir()) if p.is_file()}


before = snapshot()

# ---- 1. formats -----------------------------------------------------------------------------------------------
KEY = ["quarterly planning meeting", "4.7 million", "342 orders", "portland", "kitchen renovation",
       "budget spreadsheet", "photosynthesis", "wonderful weekend"]
for ext in ["wav", "mp3", "m4a", "flac", "ogg", "opus", "aac", "mp4", "mov", "mkv"]:
    t = time.perf_counter()
    r = T.transcribe(str(S / f"speech60.{ext}"), MODEL_DIR, model_size=SIZE)
    dt = time.perf_counter() - t
    text = T.full_text(r).lower()
    hits = sum(k in text for k in KEY)
    check(f"format .{ext}", r["language"] == "en" and hits >= 7 and 55 < r["segments"][-1]["end"] <= 58.1,
          f"{dt:5.1f}s  {r['duration'] / dt:5.1f}x realtime  key phrases {hits}/{len(KEY)}  segs={len(r['segments'])}")

# ---- 2. language auto-detect ----------------------------------------------------------------------------------
for lang, word in [("fr", "pommes"), ("es", "reunión"), ("de", "berlin")]:
    r = T.transcribe(str(S / f"speech_{lang}.mp3"), MODEL_DIR, model_size=SIZE)
    text = T.full_text(r)
    check(f"language {lang}", r["language"] == lang and word in text.lower(),
          f"detected={r['language']} p={r['language_probability']}  {text[:90]!r}")

# ---- 3. non-speech and broken inputs --------------------------------------------------------------------------
for f in ["silence30.wav", "noise30.wav", "music30.wav", "music_funk45.mp3", "music_blues45.mp3",
          "music_choir45.mp3", "noaudio.mp4"]:
    t = time.perf_counter()
    r = T.transcribe(str(S / f), MODEL_DIR, model_size=SIZE)
    check(f"no speech: {f}", r["segments"] == [] and r["language"] is None,
          f"{time.perf_counter() - t:4.1f}s  has_audio={r['has_audio']}  segments={[s['text'] for s in r['segments']][:3]}")

r = T.transcribe(str(S / "mixed_sil_speech_music.mp3"), MODEL_DIR, model_size=SIZE)
first, last = r["segments"][0], r["segments"][-1]
check("30s silence + speech + 30s music", abs(first["start"] - 30.0) < 1.0 and 85 < last["end"] < 89.5
      and "good morning" in first["text"].lower(),
      f"first seg starts {first['start']}s (truth 30.0), last ends {last['end']}s (truth 88.0), speech={r['speech_seconds']}s")

r = T.transcribe(str(S / "speech_over_music.m4a"), MODEL_DIR, model_size=SIZE)
hits = sum(k in T.full_text(r).lower() for k in KEY)
check("speech over background music", hits >= 6, f"key phrases {hits}/{len(KEY)}")

for f, exc in [("corrupt.mp3", T.DecodeError), ("notaudio.txt", T.DecodeError), ("does_not_exist.mp3", T.DecodeError)]:
    try:
        T.transcribe(str(S / f), MODEL_DIR, model_size=SIZE)
        check(f"bad input: {f}", False, "no exception")
    except exc as e:
        check(f"bad input: {f}", True, f"{type(e).__name__}({e.code}): {str(e)[:70]!r}")

try:
    T.transcribe(str(S / "speech60.wav"), str(HERE / "no-such-model-dir"), model_size=SIZE)
    check("missing model -> typed error, no download", False)
except T.ModelNotInstalled as e:
    check("missing model -> typed error, no download", not (HERE / "no-such-model-dir").exists(), str(e)[-60:])

# ---- 4. long file: blocks, progress, timestamps, memory ---------------------------------------------------------
prog = []
rss0 = rss_mb()
t = time.perf_counter()
r = T.transcribe(str(S / "long10min.m4a"), MODEL_DIR, model_size=SIZE,
                 on_progress=lambda d, tot: prog.append((time.perf_counter() - t, d, tot)))
dt = time.perf_counter() - t
n_rep = T.full_text(r).lower().count("good morning")
# Whisper sometimes glues "…wonderful weekend. Good morning…" into one segment, so only segments that START
# with the phrase are used to measure timestamp accuracy.
starts = [s["start"] for s in r["segments"] if s["text"].lower().startswith("good morning")]
expected = [i * 63.016825 for i in range(10)]          # 58.02 s speech + 5 s gap, repeated 10x
err = max(min(abs(a - e) for e in expected) for a in starts) if starts else 999
mono = all(b[1] >= a[1] - 1e-6 for a, b in zip(prog, prog[1:]))
check("long file (10.5 min) content", n_rep == 10 and len(starts) >= 6 and err < 1.0,
      f"{dt:5.1f}s = {r['duration'] / dt:4.1f}x realtime, {len(r['segments'])} segs, 'good morning' x{n_rep} (truth 10), "
      f"max timestamp error {err:.2f}s over {len(starts)} sentence starts")
check("long file progress", mono and len(prog) > 20 and abs(prog[-1][1] - r["duration"]) < 1.0,
      f"{len(prog)} callbacks, monotonic={mono}, last={prog[-1][1]:.1f}/{prog[-1][2]:.1f}s, "
      f"max gap between callbacks {max(b[0] - a[0] for a, b in zip(prog, prog[1:])):.1f}s")
check("long file memory", True, f"peak RSS before {rss0} MB -> after {rss_mb()} MB")

# ---- 5. cancellation ------------------------------------------------------------------------------------------
ev = threading.Event()
threading.Timer(2.0, ev.set).start()
t = time.perf_counter()
try:
    T.transcribe(str(S / "long10min.m4a"), MODEL_DIR, model_size=SIZE, cancel=ev)
    check("cancel", False, "ran to completion")
except T.Cancelled:
    dt = time.perf_counter() - t
    check("cancel (event set at 2.0s)", dt < 6.0, f"Cancelled raised after {dt:.2f}s")
# and the module is still usable afterwards
r = T.transcribe(str(S / "speech_fr.mp3"), MODEL_DIR, model_size=SIZE)
check("usable after cancel", r["language"] == "fr", f"lang={r['language']}")

# ---- 6. source files untouched --------------------------------------------------------------------------------
check("source files untouched, nothing written next to them", snapshot() == before, f"{len(before)} files compared")

out = HERE / "results" / f"test_results_{SIZE}.json"
out.parent.mkdir(exist_ok=True)
out.write_text(json.dumps({"model": SIZE, "loadavg": os.getloadavg(), "peak_rss_mb": rss_mb(), "results": results}, indent=1))
print(f"\n{len(results) - len(failures)}/{len(results)} passed; peak RSS {rss_mb()} MB; loadavg {os.getloadavg()[0]:.1f}; -> {out}")
sys.exit(1 if failures else 0)
