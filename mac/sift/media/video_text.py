"""Text shown on screen in videos: ffmpeg (+ VideoToolbox) frame sampling, a cheap "smart" change gate, Apple
Vision OCR and a line tracker. Owner: P04 (docs/SPEC.md §7.1). Lifted from docs/spikes/video/video_index.py
(86/88 strings on the spike's 7 test videos, hits within 0-1 s); ffmpeg now runs through `sift.ffmpeg` (frames
streamed with `sift.media.ffstream`), Vision through `sift.media.vision`.

    probe(path) -> dict                      (video stream, display size, duration; never raises)
    video_text(path, ...) -> (lines, stats)  lines: [{"t_start", "t_end", "text", "box"}] one per tracked line
    to_doc(lines) -> (ocr_text, segments)    doc_text.ocr + segments rows (char offsets, t, box)

Algorithm (spike FINDINGS): 1 sample per `interval` = max(1 s, duration / max_samples) at <= 1920 px, rgb24 on a
pipe; 48x27 tile-mean signature per sample. Mostly static picture: OCR only when a tile SETTLED on a new value
(a moving cursor never settles). Moving picture (>= 2 % of tiles changing): Vision text DETECTION on a half-size
copy, OCR when the box layout changes or every 5 s while text is around (15 s when none). OCR: accurate level,
language correction OFF (it mangles code, identifiers and URLs); 2x2 tile retry when Vision returns nothing
where text was. Token-bucket cap of `max_ocr` recognitions (+30 burst). Videos longer than 30 min decode
keyframes-only when keyframes are dense enough (else a full hardware decode). AV1 never uses VideoToolbox.
"""
from __future__ import annotations

import difflib
import queue
import re
import sys
import threading
import time
import unicodedata
from typing import Any, Callable, Optional

from sift import ffmpeg
from sift.errors import E_CANCELLED, E_CODEC, E_CORRUPT, E_IO, SiftError
from sift.media.ffstream import FFStream

VT_CODECS = {"h264", "hevc", "prores", "mpeg2video", "mjpeg"}

DEFAULTS = dict(
    interval=1.0,          # s between sampled frames for short videos
    max_samples=1800,      # longer than interval*max_samples (30 min) -> interval stretches
    max_ocr=600,           # cap on Vision recognition calls per video (token bucket, +30 burst)
    max_side=1920,         # long side of frames handed to OCR; never upscaled (< 1280 loses small text)
    keyframes_after=1800,  # s; longer videos may decode keyframes-only ...
    keyframe_gap_max=4.0,  # ... only if the median keyframe gap is <= max(2*interval, this)
    hwaccel=True,          # VideoToolbox decode for VT_CODECS; software retry when it decodes nothing
    gate="smart",          # "smart" | "diff" | "none"
    diff_grid=(48, 27),
    diff_thresh=2.0,
    motion_frac=0.02,
    box_tol=0.012,
    refresh=5.0,
    refresh_idle=15.0,
    mixed=True,
    tile_fallback=True,
    grace=1,
    correction=False,
    min_len=2,
    threads=2,             # ffmpeg decoder threads: polite background indexer (§7.3)
)


def _ratio(s: Any, default: Optional[float] = None) -> Optional[float]:
    try:
        a, b = str(s).replace(":", "/").split("/")
        return float(a) / float(b) if float(b) else default
    except Exception:  # noqa: BLE001
        return default


def _fnum(x: Any) -> Optional[float]:
    try:
        v = float(x)
        return v if v == v else None
    except (TypeError, ValueError):
        return None


def _hms(s: Any) -> Optional[float]:
    m = re.match(r"(\d+):(\d+):(\d+(?:\.\d+)?)", str(s or ""))
    return int(m[1]) * 3600 + int(m[2]) * 60 + float(m[3]) if m else None


def probe(path: str, timeout: float = 30.0) -> dict:
    """ffprobe (through sift.ffmpeg) -> {ok, error, duration, has_video, has_audio, video:{stream_index, codec,
    width, height (DISPLAY: rotation + SAR applied), fps, duration}}. Never raises."""
    out: dict = {"ok": False, "error": None, "has_video": False, "has_audio": False, "video": None, "duration": None}
    try:
        d = ffmpeg.probe(path, timeout=timeout)
    except SiftError as e:
        out["error"] = e.code
        return out
    except (OSError, ValueError) as e:
        out["error"] = type(e).__name__
        return out
    if not d.get("streams"):
        out["error"] = "no streams"
        return out
    fmt = d.get("format") or {}
    out["duration"] = _fnum(fmt.get("duration"))
    for s in d["streams"]:
        st = {k.lower(): v for k, v in (s.get("tags") or {}).items()}
        disp = s.get("disposition") or {}
        kind = s.get("codec_type")
        if kind == "video":
            if disp.get("attached_pic") or out["video"]:
                continue
            rot = 0
            for sd in s.get("side_data_list") or []:
                if "rotation" in sd:
                    try:
                        rot = int(round(float(sd["rotation"])))
                    except (TypeError, ValueError):
                        rot = 0
            if not rot and st.get("rotate"):
                try:
                    rot = -int(st["rotate"])
                except (TypeError, ValueError):
                    rot = 0
            w, h = int(s.get("width") or 0), int(s.get("height") or 0)
            sar = _ratio(s.get("sample_aspect_ratio"), 1.0) or 1.0
            dw, dh = int(round(w * sar)), h
            if abs(rot) % 180 == 90:
                dw, dh = dh, dw
            fps = _ratio(s.get("avg_frame_rate")) or _ratio(s.get("r_frame_rate"))
            out["video"] = {"stream_index": int(s["index"]), "codec": s.get("codec_name"), "width": dw, "height": dh,
                            "fps": round(fps, 3) if fps else None,
                            "duration": _fnum(s.get("duration")) or _hms(st.get("duration"))}
            out["has_video"] = dw > 0 and dh > 0
        elif kind == "audio":
            out["has_audio"] = True
    if out["duration"] is None and out["video"]:
        out["duration"] = out["video"]["duration"]
    out["ok"] = True
    return out


def keyframe_gap(path: str, info: dict, window: float = 120.0, timeout: float = 60.0) -> Optional[float]:
    """Median seconds between keyframes in the first `window` s, or None. Decodes keyframes only (-skip_frame
    nokey) at 16x16 into `framemd5` lines, whose pts give the keyframe times (sift.ffmpeg cannot run ffprobe
    packet queries; this costs well under a second even for 1080p)."""
    v = info.get("video") or {}
    if not v:
        return None
    st = FFStream(["-map", f"0:{v['stream_index']}", "-an", "-sn", "-dn", "-t", f"{window:g}", "-vf", "scale=16:16",
                   "-fps_mode", "passthrough", "-f", "framemd5", "pipe:1"], input_path=path, timeout=timeout,
                  pre_input=["-skip_frame", "nokey"])
    try:
        data = st.read(4 << 20)
    finally:
        st.close()
    tb = None
    ts: list[float] = []
    for line in data.decode("ascii", "replace").splitlines():
        if line.startswith("#tb"):
            r = _ratio(line.split(":", 1)[1].strip())
            tb = r if r else tb
        elif line and not line.startswith("#") and tb:
            parts = [p.strip() for p in line.split(",")]
            if len(parts) >= 3:
                pts = _fnum(parts[2])
                if pts is not None:
                    ts.append(pts * tb)
    ts.sort()
    gaps = sorted(b - a for a, b in zip(ts, ts[1:]) if b > a)
    if not gaps:
        return None if not ts else window
    return gaps[len(gaps) // 2]


# ============================================================================================ tracker
_ALNUM = re.compile(r"[\W_]+", re.UNICODE)
_DIGITS = re.compile(r"\d")


def _norm(s: str) -> str:
    """Matching key: NFKC, lowercase, letters+digits only."""
    return _ALNUM.sub("", unicodedata.normalize("NFKC", s).lower())


def _iou(a, b) -> float:
    ax, ay, aw, ah = a
    bx, by, bw, bh = b
    iw = min(ax + aw, bx + bw) - max(ax, bx)
    ih = min(ay + ah, by + bh) - max(ay, by)
    if iw <= 0 or ih <= 0:
        return 0.0
    inter = iw * ih
    return inter / (aw * ah + bw * bh - inter)


def _mostly_non_latin(text: str) -> bool:
    """With correction off, Vision sometimes reads blurry Latin text as Cyrillic look-alikes ('COLПTS')."""
    letters = [c for c in text if c.isalpha()]
    return bool(letters) and sum(1 for c in letters if ord(c) > 0x24F) > len(letters) / 2


class LineTracker:
    """Per-frame OCR lines -> per-line lifetimes. A track collects every reading OCR gave for one physical line
    and reports the one on screen LONGEST (so half-typed or mid-crossfade readings lose)."""

    def __init__(self, grace: int = 1, min_len: int = 2, latin_only: bool = False) -> None:
        self.grace, self.min_len, self.latin_only = grace, min_len, latin_only
        self.active: list[dict] = []
        self.closed: list[dict] = []

    def _match(self, key: str, box, cands: list[dict]):
        best, best_r = None, 0.0
        masked = _DIGITS.sub("0", key)
        for tr in cands:
            tb, tk = tr["box"], tr["key"]
            same_row = abs((tb[1] + tb[3] / 2) - (box[1] + box[3] / 2)) < 0.6 * max(tb[3], box[3])
            if same_row and abs(tb[0] - box[0]) < 0.02:
                if min(len(tk), len(key)) >= 3 and (tk.startswith(key) or key.startswith(tk)):
                    return tr, "prefix"
            if same_row and _iou(tb, box) > 0.5 and masked != key and _DIGITS.sub("0", tk) == masked:
                return tr, "digits"
            la, lb = len(tk), len(key)
            if min(la, lb) / max(la, lb) < 0.7:
                continue
            sm = difflib.SequenceMatcher(None, tk, key, autojunk=False)
            if sm.quick_ratio() < 0.82:
                continue
            r = sm.ratio()
            if r >= 0.82 and r > best_r:
                best, best_r = tr, r
        return (best, "fuzzy") if best else (None, None)

    def update(self, t: float, lines: list[dict]) -> bool:
        """Feed the OCR result of the frame at time t. True if a line appeared or went missing."""
        changed = False
        by_key: dict[str, list[dict]] = {}
        for tr in self.active:
            by_key.setdefault(tr["key"], []).append(tr)
        seen: set[int] = set()
        pending = []
        for ln in lines:
            key = _norm(ln["text"])
            if len(key) < self.min_len or (key.isdigit() and len(key) <= 3):
                continue
            if self.latin_only and _mostly_non_latin(ln["text"]):
                continue
            hit = next((tr for tr in by_key.get(key, ()) if id(tr) not in seen), None)
            if hit is None:
                pending.append((ln, key))
                continue
            seen.add(id(hit))
            self._touch(hit, t, ln, key, "exact")
        rest = [tr for tr in self.active if id(tr) not in seen]
        for ln, key in pending:
            tr, how = self._match(key, ln["box"], [x for x in rest if id(x) not in seen])
            if tr is None:
                tr = {"key": key, "box": list(ln["box"]), "t0": t, "t_cur": t, "missed": 0, "t_miss": None,
                      "readings": {key: [0.0, ln.get("conf", 0.0), ln["text"]]}}
                self.active.append(tr)
                changed = True
            else:
                self._touch(tr, t, ln, key, how)
            seen.add(id(tr))
        still = []
        for tr in self.active:
            if id(tr) in seen:
                still.append(tr)
                continue
            tr["missed"] += 1
            changed = True
            if tr["t_miss"] is None:
                tr["t_miss"] = t
            if tr["missed"] > self.grace:
                self._close(tr, tr["t_miss"])
            else:
                still.append(tr)
        self.active = still
        return changed

    @staticmethod
    def _touch(tr: dict, t: float, ln: dict, key: str, how: str) -> None:
        rd = tr["readings"]
        rd[tr["key"]][0] += t - tr["t_cur"]
        tr["t_cur"], tr["missed"], tr["t_miss"], tr["box"] = t, 0, None, list(ln["box"])
        if how == "digits":
            return
        if key in rd:
            rd[key][1] = max(rd[key][1], ln.get("conf", 0.0))
        else:
            rd[key] = [0.0, ln.get("conf", 0.0), ln["text"]]
        tr["key"] = key

    def _close(self, tr: dict, t1: float) -> None:
        t1 = max(t1, tr["t0"])
        tr["readings"][tr["key"]][0] += max(0.0, t1 - tr["t_cur"])
        _w, _conf, text = max(tr["readings"].values(), key=lambda r: (r[0], r[1], len(r[2])))
        self.closed.append({"t0": tr["t0"], "t1": t1, "text": text, "box": tr["box"]})

    def finish(self, t_end: float) -> list[dict]:
        """-> [{t_start, t_end, text, box}] one per tracked line, ordered by time then reading order."""
        for tr in self.active:
            self._close(tr, tr["t_miss"] if tr["t_miss"] is not None else t_end)
        self.active = []
        out = [{"t_start": round(float(c["t0"]), 3), "t_end": round(float(c["t1"]), 3),
                "text": " ".join(c["text"].split()), "box": [round(float(x), 5) for x in c["box"]]}
               for c in self.closed if c["text"].strip()]
        out.sort(key=lambda s: (s["t_start"], s["t_end"], round(s["box"][1], 2), s["box"][0]))
        return out


def _boxes_differ(a, b, tol: float = 0.012) -> bool:
    if len(a) != len(b):
        return True
    for x in a:
        if not any(max(abs(x[i] - y[i]) for i in range(4)) <= tol for y in b):
            return True
    return False


def to_doc(lines: list[dict]) -> tuple[str, list[dict]]:
    """Tracked lines -> (doc_text.ocr, segments rows {char_start, char_end, t_start, t_end, box}); lines that share
    a lifetime stay together, one '\\n' between lines; offsets in code points (§6.9)."""
    parts: list[str] = []
    rows: list[dict] = []
    pos = 0
    for ln in lines:
        text = ln["text"]
        if not text:
            continue
        if parts:
            pos += 1
        rows.append({"char_start": pos, "char_end": pos + len(text), "t_start": float(ln["t_start"]),
                     "t_end": float(ln["t_end"]), "box": list(ln["box"])})
        parts.append(text)
        pos += len(text)
    return "\n".join(parts), rows


# ============================================================================================ video_text
def video_text(path: str, *, languages: Optional[list[str]] = None, cancelled: Optional[Callable[[], bool]] = None,
               on_progress: Optional[Callable[[float], None]] = None, info: Optional[dict] = None,
               timeout: float = 3600.0, stats: Optional[dict] = None, **opts: Any) -> list[dict]:
    """On-screen text -> [{t_start, t_end, text, box}]. Raises SiftError E_CODEC when no frame decodes,
    E_CORRUPT for unreadable files, E_CANCELLED when `cancelled()` turns true, E_TIMEOUT (or E_IO) when ffmpeg was
    stopped by its time limit (or failed to run) before the end of the video - never a partial result. [] for files
    without video."""
    import numpy as np
    from sift.media import vision as V

    o = {**DEFAULTS, **opts}
    langs = list(languages) if languages else V.pick_languages(None)
    st = stats if stats is not None else {}
    t_wall = time.perf_counter()
    info = info or probe(path)
    if not info.get("ok"):
        raise SiftError(info.get("error") if info.get("error") in (E_IO, "E_DATALESS") else E_CORRUPT,
                        "the video could not be read")
    if not info.get("has_video"):
        return []
    v = info["video"]
    dur = float(info.get("duration") or v.get("duration") or 0.0)

    interval = max(o["interval"], dur / o["max_samples"]) if dur else o["interval"]
    keyframes_only = False
    if dur and dur > o["keyframes_after"]:
        try:
            gap = keyframe_gap(path, info)
        except SiftError:
            gap = None
        keyframes_only = gap is not None and gap <= max(2 * interval, o["keyframe_gap_max"])
        st["keyframe_gap"] = gap
    scale = min(1.0, o["max_side"] / max(v["width"], v["height"], 1))
    w = max(2, int(round(v["width"] * scale)) // 2 * 2)
    h = max(2, int(round(v["height"] * scale)) // 2 * 2)
    frame_bytes = w * h * 3
    use_hw = bool(o["hwaccel"]) and sys.platform == "darwin" and not keyframes_only and v.get("codec") in VT_CODECS

    pre: list[str] = []
    if o["threads"]:
        pre += ["-threads", str(int(o["threads"]))]
    if keyframes_only:
        pre += ["-skip_frame", "nokey"]
    elif use_hw:
        pre += ["-hwaccel", "videotoolbox"]
    # fps start_time=0 pins output frame n to container time n*interval; ffmpeg applies rotation itself
    args = ["-map", f"0:{v['stream_index']}", "-an", "-sn", "-dn",
            "-vf", f"fps=1/{interval:.6f}:start_time=0,scale={w}:{h}:flags=bilinear,format=rgb24",
            "-f", "rawvideo", "pipe:1"]
    stream = FFStream(args, input_path=path, timeout=timeout, pre_input=pre)

    q: "queue.Queue[Any]" = queue.Queue(maxsize=8)       # bounded: <= ~50 MB of 1080p frames in flight
    stop = threading.Event()

    def reader() -> None:
        n = 0
        try:
            while not stop.is_set():
                buf = bytearray(frame_bytes)
                if stream.readinto(memoryview(buf)) < frame_bytes:
                    break
                while not stop.is_set():
                    try:
                        q.put((n, buf), timeout=0.2)
                        break
                    except queue.Full:
                        pass
                n += 1
        except (OSError, ValueError):
            pass
        finally:
            while True:
                try:
                    q.put(None, timeout=0.2)
                    break
                except queue.Full:
                    if stop.is_set():
                        break

    th = threading.Thread(target=reader, name="sift-video-reader", daemon=True)
    th.start()

    gx, gy = o["diff_grid"]
    gx, gy = min(gx, w // 8) or 1, min(gy, h // 8) or 1
    tw, thh = max(1, w // gx), max(1, h // gy)
    thr = o["diff_thresh"]
    motion_min = max(8, int(o["motion_frac"] * gx * gy))
    dec = max(1, int(round(max(w, h) / 960)))
    tracker = LineTracker(o["grace"], o["min_len"], V.latin_only(langs))
    prev_sig = stable = ref = ocr_sig = activity = None
    ocr_boxes, last_ocr_t, last_ocr_empty, cool = None, -1e9, True, 0.0
    last_n_lines = 0
    cnt = dict(sampled=0, ocr=0, ocr_tiled=0, detected=0, skip_static=0, skip_transient=0, skip_layout=0,
               skip_budget=0)
    budget_per_s = o["max_ocr"] / dur if dur else 0.0
    last: Optional[list] = None
    was_cancelled = False

    def layout(buf_np) -> list:
        small = np.ascontiguousarray(buf_np[::dec, ::dec])
        bx = V.detect_text_boxes(small.tobytes(), small.shape[1], small.shape[0], 3)
        cnt["detected"] += 1
        return [b for b in bx if b[3] <= 0.35 and b[2] * b[3] <= 0.3]     # drop texture false positives

    def do_ocr(t_eff: float, t: float, buf, buf_np, boxes=None) -> bool:
        nonlocal ocr_boxes, last_ocr_t, last_ocr_empty, ref, ocr_sig, last_n_lines
        if cnt["ocr"] >= o["max_ocr"] + 30:
            cnt["skip_budget"] += 1
            return False
        lines = V.ocr_raw(buf, w, h, 3, languages=langs, correction=o["correction"])
        cnt["ocr"] += 1
        if o["gate"] == "smart":
            ocr_boxes = boxes if boxes is not None else layout(buf_np)
            ref, ocr_sig = stable.copy(), prev_sig
        if not lines and o["tile_fallback"] and (last_n_lines >= 1 or len(ocr_boxes or ()) >= 2):
            lines = V.ocr_tiled(buf_np, 2, 2, languages=langs, correction=o["correction"])
            cnt["ocr_tiled"] += 1
        last_ocr_t, last_ocr_empty, last_n_lines = t, not lines, len(lines)
        return tracker.update(t_eff, lines)

    try:
        while True:
            item = q.get()
            if item is None:
                break
            n, buf = item
            t = n * interval
            cnt["sampled"] += 1
            if cancelled is not None and cancelled():
                was_cancelled = True
                break
            if on_progress is not None and dur:
                try:
                    on_progress(min(1.0, t / dur))
                except Exception:  # noqa: BLE001
                    pass
            over_budget = bool(dur) and cnt["ocr"] >= 30 + budget_per_s * t
            a = np.frombuffer(buf, np.uint8).reshape(h, w, 3)
            last = [t, buf, False, False]

            if o["gate"] == "none":
                if over_budget:
                    cnt["skip_budget"] += 1
                else:
                    do_ocr(t, t, buf, a)
                    last[2] = True
                continue

            sig = a[: gy * thh, : gx * tw, 1].reshape(gy, thh, gx, tw).mean(axis=(1, 3), dtype=np.float32)

            if o["gate"] == "diff":
                if ref is not None and float(np.abs(sig - ref).max()) < thr:
                    cnt["skip_static"] += 1
                elif over_budget:
                    cnt["skip_budget"] += 1
                else:
                    stable = sig
                    do_ocr(t, t, buf, a)
                    ref = sig
                    last[2] = True
                continue

            if prev_sig is None:
                prev_sig, stable, activity = sig, sig.copy(), np.zeros_like(sig)
                do_ocr(t, t, buf, a)
                last[2] = True
                continue
            moving = np.abs(sig - prev_sig) >= thr
            prev_sig = sig
            n_moving = int(moving.sum())
            np.copyto(stable, sig, where=~moving)
            calm = activity < 0.5
            delta = np.minimum(np.abs(stable - ref), np.abs(stable - ocr_sig))
            delta[moving | ~calm] = 0.0
            activity = 0.8 * activity + 0.2 * moving
            in_motion = n_moving >= motion_min

            trigger, boxes = None, None
            if not in_motion:
                if bool((delta >= thr).any()):
                    trigger = "settled"
                elif n_moving:
                    cnt["skip_transient"] += 1
                    last[3] = True
                else:
                    cnt["skip_static"] += 1
            else:
                boxes = layout(a)
                idle = not boxes and last_ocr_empty
                since = t - last_ocr_t
                if ocr_boxes is None or (since >= cool and _boxes_differ(boxes, ocr_boxes, o["box_tol"])):
                    trigger = "layout"
                elif since >= (o["refresh_idle"] if idle else o["refresh"]):
                    trigger = "refresh"
                elif o["mixed"] and float(calm.mean()) >= 0.5 and bool((delta >= 3 * thr).any()):
                    trigger = "settled"
                else:
                    cnt["skip_layout"] += 1
                    last[3] = True
            if trigger is None:
                continue
            if over_budget:
                cnt["skip_budget"] += 1
                continue
            changed = do_ocr(t - interval if (trigger == "settled" and not in_motion) else t, t, buf, a, boxes)
            last[2] = True
            if trigger == "layout":
                cool = 0.0 if changed else min(o["refresh"], max(interval, cool * 2))

        if last and not last[2] and last[3] and not was_cancelled and o["gate"] == "smart":
            a = np.frombuffer(last[1], np.uint8).reshape(h, w, 3)
            do_ocr(last[0], last[0], last[1], a)
    finally:
        stop.set()
        try:
            while True:
                q.get_nowait()
        except queue.Empty:
            pass
        stream.close()
        th.join(timeout=5)

    if was_cancelled:
        raise SiftError(E_CANCELLED, "cancelled")
    if stream.error is not None and not (isinstance(stream.error, SiftError) and stream.error.code == E_CANCELLED):
        # ffmpeg did not finish (its time limit, or it could not run): the frames sampled so far cover only part of
        # the video. StageResult has no truncation flag (§6.7), so the partial text is NOT reported as the video's
        # text: E_TIMEOUT is retried, anything else is E_IO.
        if isinstance(stream.error, SiftError):
            raise stream.error
        raise SiftError(E_IO, "ffmpeg could not run")
    if cnt["sampled"] == 0:
        if use_hw:
            return video_text(path, languages=langs, cancelled=cancelled, on_progress=on_progress, info=info,
                              timeout=timeout, stats=stats, **{**opts, "hwaccel": False})
        raise SiftError(E_CODEC, stream.stderr_tail or "no frames decoded")
    last_t = last[0] if last else 0.0
    end = min(dur, last_t + interval) if dur else last_t + interval
    segs = tracker.finish(end)
    st.update(duration=dur, width=w, height=h, interval=round(interval, 3), keyframes_only=keyframes_only,
              hwaccel=use_hw, segments=len(segs), **cnt, t_total=round(time.perf_counter() - t_wall, 3))
    return segs


__all__ = ["probe", "keyframe_gap", "video_text", "to_doc", "LineTracker", "DEFAULTS"]
