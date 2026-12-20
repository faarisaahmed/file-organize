"""Benchmark video_text against testdata/ground_truth.json.

    .venv/bin/python bench.py                 # default settings, all test videos
    .venv/bin/python bench.py --gates         # compare gate=none / diff / layout
    .venv/bin/python bench.py --only talk.mp4 --set interval=2 --set gate=diff

Recall definitions
  string recall : a ground-truth string counts as found if its normalised form (lowercase,
                  alphanumerics only) is a substring of some output segment, or fuzzy-matches
                  one output line with ratio >= 0.85.
  token recall  : fraction of distinct ground-truth words (>= 3 alphanumerics) present in
                  the output - this is what a token-based FTS5 search actually needs.
  timing        : for found strings, the earliest matching segment that overlaps the true
                  interval; |t_start - true t_start| is reported (mean / max).
Wall-clock is noisy on a shared machine, so CPU seconds (this process + ffmpeg child) are
reported too.
"""
from __future__ import annotations

import argparse
import difflib
import json
import os
import re
import resource
import sys
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
from video_index import _norm, probe, video_text  # noqa: E402

GT = json.loads((HERE / "testdata" / "ground_truth.json").read_text())
MAIN = ["titles.mp4", "slideshow.mp4", "screenrec.mp4", "mixed.mp4", "talk.mp4", "clock.mp4", "motion.mp4"]
CONTAINERS = ["c_h264_aac.mov", "c_hevc_srt.mkv", "c_vp9_opus.webm", "c_mpeg4_mp3.avi", "c_anim.gif", "c_av1.mp4", "c_rotated.mp4"]


def toks(s):
    return {t for t in re.findall(r"[a-z0-9]+", s.lower()) if len(t) >= 3}


def cpu_now():
    a, b = resource.getrusage(resource.RUSAGE_SELF), resource.getrusage(resource.RUSAGE_CHILDREN)
    return a.ru_utime + a.ru_stime + b.ru_utime + b.ru_stime


def score(segs, truth):
    found, dts, missed = 0, [], []
    seg_lines = [(s, _norm(s["text"]), [_norm(l) for l in s["text"].split("\n")]) for s in segs]
    for g in truth:
        key = _norm(g["text"])
        hits = []
        for s, blob, lines in seg_lines:
            ok = key in blob or any(
                difflib.SequenceMatcher(None, key, l, autojunk=False).ratio() >= 0.85 for l in lines if abs(len(l) - len(key)) <= 0.3 * len(key))
            if ok:
                hits.append(s)
        if not hits:
            missed.append(g["text"])
            continue
        found += 1
        overl = [s for s in hits if s["t_start"] < g["t_end"] and s["t_end"] > g["t_start"]]
        if overl:
            dts.append(abs(min(s["t_start"] for s in overl) - g["t_start"]))
        else:
            dts.append(float("nan"))
    all_out = toks(" ".join(s["text"] for s in segs))
    all_gt = set().union(*[toks(g["text"]) for g in truth]) if truth else set()
    good = [d for d in dts if d == d]
    return dict(found=found, total=len(truth), tok=len(all_gt & all_out), tok_total=len(all_gt),
                dt_mean=sum(good) / len(good) if good else None, dt_max=max(good) if good else None,
                wrong_time=len(dts) - len(good), missed=missed)


def run(name, **opts):
    p = HERE / "testdata" / name
    st = {}
    c0, w0 = cpu_now(), time.perf_counter()
    segs = video_text(str(p), stats=st, **opts)
    wall, cpu = time.perf_counter() - w0, cpu_now() - c0
    sc = score(segs, GT.get(name, []))
    return segs, st, sc, wall, cpu


def row(label, name, st, sc, wall, cpu):
    dur = st["duration"] or 1
    dt = f"{sc['dt_mean']:.2f}/{sc['dt_max']:.2f}" if sc["dt_mean"] is not None else "   -   "
    return (f"{label:<10} {name:<18} {dur:5.0f}s {st['width']}x{st['height']:<5} samp {st['sampled']:>4} det {st['detected']:>3} "
            f"ocr {st['ocr']:>3} ({st['ocr'] / dur * 60:5.1f}/min) segs {st['segments']:>3} | "
            f"str {sc['found']:>2}/{sc['total']:<2} tok {sc['tok']:>3}/{sc['tok_total']:<3} dt {dt} badt {sc['wrong_time']} | "
            f"wall {wall:6.2f}s ({wall / dur * 60:5.1f} s/min) cpu {cpu:6.2f}s ocr {st['t_ocr']:5.2f}s det {st['t_detect']:4.2f}s")


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--gates", action="store_true")
    ap.add_argument("--containers", action="store_true")
    ap.add_argument("--only", action="append")
    ap.add_argument("--set", action="append", default=[], help="key=value override for video_text")
    ap.add_argument("--dump", action="store_true", help="print segments")
    a = ap.parse_args()
    opts = {}
    for kv in a.set:
        k, v = kv.split("=", 1)
        try:
            v = json.loads(v)
        except json.JSONDecodeError:
            pass
        opts[k] = v
    names = a.only or (CONTAINERS if a.containers else MAIN)
    print("load avg", os.getloadavg(), "opts", opts)
    variants = [("none", dict(gate="none")), ("diff", dict(gate="diff")), ("smart", dict(gate="smart"))] if a.gates else [("default", {})]
    for name in names:
        for label, extra in variants:
            try:
                segs, st, sc, wall, cpu = run(name, **{**extra, **opts})
            except Exception as e:  # noqa: BLE001
                print(f"{label:<10} {name:<18} ERROR {type(e).__name__}: {e}")
                continue
            print(row(label, name, st, sc, wall, cpu), flush=True)
            print("            " + " ".join(f"{k}={v}" for k, v in st.items() if k.startswith(("trig_", "skip_", "ocr_")) and v))
            if sc["missed"]:
                print("            missed:", sc["missed"])
            if a.dump:
                for s in segs:
                    print(f"      [{s['t_start']:7.2f}-{s['t_end']:7.2f}] {s['text']!r}")
