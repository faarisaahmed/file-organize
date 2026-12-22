"""The pure part of repo.set_flags (docs/SPEC.md §6.6, §6.8): every DERIVED value of a file from its inputs.
Twin: engine/core/derive.js (vectors: derive.json). It never reads its own previous output.

derive(file, doc, segments, labels, shared, tz) -> {best_date, has_text, has_ocr, has_speech, cats, junk_name,
                                                    smart_title, doc_title, doc_labels}
  file: the files row (dict, snake_case); doc: {content, ocr, transcript} (missing = '');
  segments: {col: [segment rows]}; labels: [{label, confidence, source, dismissed}];
  optional file/doc key `speech_done` (bool: the speech task is done) — SPEC-GAP, see categories.compute_cats.
"""
from __future__ import annotations

import re
from typing import Any, Optional

from sift.core import categories as _cats
from sift.core import shared as _shared
from sift.core import smarttitle as _st

HEAD = 4000
_WORDS = re.compile(r"[^\W_]+", re.U)


def best_date(file: dict) -> float:
    """COALESCE(taken_at, MIN(COALESCE(ctime, mtime), mtime))."""
    if file.get("taken_at") is not None:
        return float(file["taken_at"])
    mtime = float(file.get("mtime") or 0.0)
    ctime = file.get("ctime")
    return min(float(ctime) if ctime is not None else mtime, mtime)


def video_ocr_ratio(file: dict, segments: dict, shared: Optional[dict] = None) -> float:
    """Share of the video's sampled time covered by on-screen text (§11.3 screen-recording input; both ports).

    The video stages write one OCR segment per tracked line spanning [t_start, t_end], so the ratio is covered
    time: the union of the OCR segments' [t_start, t_end] intervals (t_end missing -> t_start + 1 s) divided by
    min(duration, limits.videoMaxSamples seconds), or by the union's span when the duration is unknown; clamped
    to [0, 1]."""
    if file.get("kind") != "video":
        return 0.0
    spans = []
    for s in (segments or {}).get("ocr") or []:
        if s.get("t_start") is None:
            continue
        a = float(s["t_start"])
        b = float(s["t_end"]) if s.get("t_end") is not None else a + 1.0
        spans.append((a, max(a, b)))
    if not spans:
        return 0.0
    spans.sort()
    covered = 0.0
    cur_a, cur_b = spans[0]
    for a, b in spans[1:]:
        if a <= cur_b:
            cur_b = max(cur_b, b)
        else:
            covered += cur_b - cur_a
            cur_a, cur_b = a, b
    covered += cur_b - cur_a
    dur = float(file.get("duration") or 0.0)
    max_samples = float(_shared.C(shared, "limits.videoMaxSamples", 1800))
    denom = min(dur, max_samples) if dur > 0 else max(b for _, b in spans) - spans[0][0]
    if denom <= 0:
        return 0.0
    return max(0.0, min(1.0, covered / denom))


def derive(file: dict, doc: dict, segments: dict, labels: list, shared: Optional[dict] = None,
           tz: Optional[str] = None) -> dict:
    sh = _shared.get(shared)
    doc = doc or {}
    segments = segments or {}
    labels = [l for l in labels or [] if l.get("source") != "rule" or float(l.get("confidence") or 0) > 0]
    content = str(doc.get("content") or "")
    ocr = str(doc.get("ocr") or "")
    transcript = str(doc.get("transcript") or "")
    bd = best_date(file)
    has_text = 1 if content.strip() else 0
    has_ocr = 1 if ocr.strip() else 0
    has_speech = 1 if transcript.strip() else 0
    cat_doc = {
        "ocr_len": len(ocr),
        "transcript_words": len(_WORDS.findall(transcript)),
        "ocr_text_head": ocr[:HEAD],
        "video_ocr_ratio": video_ocr_ratio(file, segments, sh),
        "has_text_layer": bool(has_text) and file.get("kind") == "pdf",
        "speech_done": bool(file.get("speech_done") or doc.get("speech_done")),
    }
    cat_file = {k: file.get(k) for k in ("kind", "ext", "name", "mime", "width", "height", "camera", "taken_at",
                                         "duration", "audio_tags", "audio_track")}
    active = [l for l in labels if not l.get("dismissed")]
    cats = _cats.compute_cats(cat_file, active, cat_doc, sh)
    junk = 1 if _st.is_junk(str(file.get("name") or "")) else 0
    st_file = dict(file)
    st_file["best_date"] = bd
    st_file["cats"] = cats
    st_doc = {"content_head": content[:HEAD], "ocr": ocr, "transcript_head": transcript[:HEAD]}
    title = _st.smart_title(st_file, st_doc, segments, active, tz, sh)
    # the title index and its highlight never hold a secret: an embedded title that gives one away is left out
    embedded = str(file.get("embedded_title") or "")
    doc_title = (("" if _st._spoken_secret(_st.clean(embedded)) else embedded) + " " + str(title or "")).strip()
    min_idx = float(sh["constants"]["labels"]["minIndexConfidence"])
    canon = sh["labels"]["canonical"]
    words: list[str] = []
    for l in sorted(active, key=lambda l: (-float(l.get("confidence") or 0), str(l.get("label")))):
        if float(l.get("confidence") or 0) >= min_idx:
            entry = canon.get(l.get("label"))
            w = entry["words"] if entry else str(l.get("label") or "").replace("_", " ")
            if w and w not in words:
                words.append(w)
    words.extend(_cats.cat_names(cats))
    return {"best_date": bd, "has_text": has_text, "has_ocr": has_ocr, "has_speech": has_speech, "cats": cats,
            "junk_name": junk, "smart_title": title, "doc_title": doc_title, "doc_labels": " ".join(words)}
