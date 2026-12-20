"""Video indexing helpers for Sift: on-screen text, metadata, subtitles, poster frame, audio.

    probe(path)                         -> dict      (ffprobe metadata, never raises)
    video_text(path, on_progress=None)  -> [{"t_start": s, "t_end": s, "text": str}]
    extract_subtitles(path, info=None)  -> [{"t_start", "t_end", "text", "track", "language"}]
    poster_frame(path, out_jpg)         -> path | None
    extract_audio_wav(path, out_wav)    -> path | None   (16 kHz mono s16le, for a transcriber)

Requires: ffmpeg + ffprobe on disk, pyobjc-framework-Vision, numpy.  No network, no temp
files (frames travel ffmpeg -> pipe -> Vision as raw bytes).  The source file is only read.

How video_text avoids OCRing every frame (all numbers are in FINDINGS.md):
  1. SAMPLE   ffmpeg `fps=1/interval` at <=1920 px long side, rgb24 on a pipe.
              interval = max(1 s, duration / max_samples); videos longer than
              `keyframes_after` s are decoded keyframes-only (-skip_frame nokey).
  2. DIFF     48x27 tile-mean signature per sample (~1-2 ms).  Each tile remembers the last
              value it *held for two samples*.
              - mostly static picture (slides, screen recordings): OCR only when some tile
                has settled on a value different from the last OCRed frame.  A mouse pointer,
                caret or spinner passing through never settles, so it costs nothing.
  3. LAYOUT   - moving picture (>= 2 % of tiles changing: camera footage, a talk with
                captions): run Vision text *detection* on a half-size copy (~10-20 ms) and
                OCR only when the set of text boxes changes, or every `refresh` seconds
                (`refresh_idle` while there is no text at all).
  4. OCR      Vision text *recognition*, accurate level, language correction off.
  5. TRACK    each recognised line is followed across OCRed frames (exact / fuzzy / typed-
              prefix / digits-only-changed matching) so one line = one {t_start, t_end}
              entry instead of one entry per frame.  Lines sharing a lifetime are joined.
"""
from __future__ import annotations

import difflib
import json
import os
import queue
import re
import shutil
import subprocess
import threading
import time
import unicodedata

FFMPEG = shutil.which("ffmpeg") or "/opt/homebrew/bin/ffmpeg"
FFPROBE = shutil.which("ffprobe") or "/opt/homebrew/bin/ffprobe"

# Subtitle codecs ffmpeg can turn into text.  Bitmap ones (PGS/VobSub/DVB) would need OCR.
# Codecs worth handing to VideoToolbox.  Anything else decodes in software; AV1 in particular
# FAILS outright with -hwaccel videotoolbox on an M1 (no hardware AV1, and ffmpeg then picks its
# hwaccel-only native av1 decoder instead of libdav1d).
VT_CODECS = {"h264", "hevc", "prores", "mpeg2video", "mjpeg"}
TEXT_SUB_CODECS = {"subrip", "srt", "ass", "ssa", "mov_text", "webvtt", "text", "ttml", "eia_608", "microdvd", "subviewer", "sami", "realtext", "jacosub", "stl", "vplayer", "pjs", "mpl2"}
BITMAP_SUB_CODECS = {"hdmv_pgs_subtitle", "dvd_subtitle", "dvb_subtitle", "xsub", "dvb_teletext"}


class VideoError(RuntimeError):
    pass


# =============================================================================== probe
def _ratio(s, default=None):
    try:
        a, b = str(s).replace(":", "/").split("/")
        return float(a) / float(b) if float(b) else default
    except Exception:
        return default


def _fnum(x):
    try:
        return float(x)
    except (TypeError, ValueError):
        return None


def _hms(s):  # matroska per-stream DURATION tag "00:00:15.000000000"
    m = re.match(r"(\d+):(\d+):(\d+(?:\.\d+)?)", str(s or ""))
    return int(m[1]) * 3600 + int(m[2]) * 60 + float(m[3]) if m else None


def probe(path, timeout=30) -> dict:
    """ffprobe wrapper.  Always returns a dict; check d["ok"].  ~40-60 ms per file.

    Keys: ok, error, path, container, duration, size_bytes, bit_rate, created,
    created_source, title, tags, has_video, has_audio, video{...}, audio[...],
    subtitles[...], chapters[...], cover_art, location, device.
    video.width/height are DISPLAY dimensions (rotation + pixel aspect applied).
    """
    out = {"ok": False, "error": None, "path": str(path), "has_video": False, "has_audio": False,
           "video": None, "audio": [], "subtitles": [], "chapters": [], "cover_art": False}
    try:
        r = subprocess.run(
            [FFPROBE, "-v", "error", "-print_format", "json", "-show_format", "-show_streams", "-show_chapters", str(path)],
            capture_output=True, timeout=timeout)
    except subprocess.TimeoutExpired:
        out["error"] = "ffprobe timed out"
        return out
    except OSError as e:
        out["error"] = f"ffprobe not runnable: {e}"
        return out
    try:
        d = json.loads(r.stdout.decode("utf-8", "replace") or "{}")
    except json.JSONDecodeError:
        d = {}
    if r.returncode != 0 or not d.get("streams"):
        out["error"] = (r.stderr.decode("utf-8", "replace").strip().splitlines() or ["no streams"])[-1][:300]
        return out

    fmt = d.get("format", {})
    tags = {k.lower(): v for k, v in (fmt.get("tags") or {}).items()}
    out.update(
        container=fmt.get("format_name"), container_long=fmt.get("format_long_name"),
        duration=_fnum(fmt.get("duration")), size_bytes=int(fmt["size"]) if fmt.get("size") else None,
        bit_rate=int(fmt["bit_rate"]) if fmt.get("bit_rate") else None,
        title=tags.get("title"), tags=tags,
        location=tags.get("com.apple.quicktime.location.iso6709") or tags.get("location"),
        device=" ".join(x for x in (tags.get("com.apple.quicktime.make"), tags.get("com.apple.quicktime.model")) if x) or None,
    )

    sub_i = aud_i = 0
    for s in d["streams"]:
        st = {k.lower(): v for k, v in (s.get("tags") or {}).items()}
        disp = s.get("disposition") or {}
        kind = s.get("codec_type")
        if kind == "video":
            if disp.get("attached_pic"):          # cover art in mp3/m4a/mkv, not a real video
                out["cover_art"] = True
                continue
            if out["video"]:                      # keep the first real video stream
                continue
            rot = 0
            for sd in s.get("side_data_list") or []:
                if "rotation" in sd:
                    rot = int(round(float(sd["rotation"])))
            if not rot and st.get("rotate"):      # old ffmpeg / old files
                rot = -int(st["rotate"])
            w, h = int(s.get("width") or 0), int(s.get("height") or 0)
            sar = _ratio(s.get("sample_aspect_ratio"), 1.0) or 1.0
            dw, dh = int(round(w * sar)), h
            if abs(rot) % 180 == 90:
                dw, dh = dh, dw
            fps = _ratio(s.get("avg_frame_rate")) or _ratio(s.get("r_frame_rate"))
            out["video"] = {
                "stream_index": s["index"], "codec": s.get("codec_name"), "profile": s.get("profile"),
                "width": dw, "height": dh, "coded_width": w, "coded_height": h, "rotation": rot,
                "fps": round(fps, 3) if fps else None, "pix_fmt": s.get("pix_fmt"),
                "nb_frames": int(s["nb_frames"]) if str(s.get("nb_frames", "")).isdigit() else None,
                "hdr": s.get("color_transfer") in ("smpte2084", "arib-std-b67"),
                "duration": _fnum(s.get("duration")) or _hms(st.get("duration")),
            }
            out["has_video"] = True
        elif kind == "audio":
            out["audio"].append({
                "stream_index": s["index"], "audio_index": aud_i, "codec": s.get("codec_name"),
                "channels": s.get("channels"), "sample_rate": int(s["sample_rate"]) if s.get("sample_rate") else None,
                "language": st.get("language") if st.get("language") != "und" else None, "title": st.get("title"),
                "duration": _fnum(s.get("duration")) or _hms(st.get("duration")),
            })
            aud_i += 1
            out["has_audio"] = True
        elif kind == "subtitle":
            codec = s.get("codec_name")
            out["subtitles"].append({
                "stream_index": s["index"], "sub_index": sub_i, "codec": codec,
                "language": st.get("language") if st.get("language") != "und" else None, "title": st.get("title"),
                "text_based": codec in TEXT_SUB_CODECS, "forced": bool(disp.get("forced")), "default": bool(disp.get("default")),
            })
            sub_i += 1

    if out["duration"] is None:  # some raw/odd containers only know it per stream
        cands = [x for x in [out["video"] and out["video"]["duration"], *[a["duration"] for a in out["audio"]]] if x]
        out["duration"] = max(cands) if cands else None

    # Creation date: the QuickTime key carries the local timezone (iPhone); creation_time is UTC.
    created, src = None, None
    for key in ("com.apple.quicktime.creationdate", "creation_time", "date", "date_recorded"):
        v = tags.get(key)
        if v and not str(v).startswith(("1904", "1970", "0000")):  # epoch-zero garbage from bad muxers
            created, src = str(v), key
            break
    out["created"], out["created_source"] = created, src  # caller falls back to file mtime if None

    out["chapters"] = [{"t_start": _fnum(c.get("start_time")), "t_end": _fnum(c.get("end_time")),
                        "title": (c.get("tags") or {}).get("title")} for c in d.get("chapters") or []]
    out["ok"] = True
    return out


def keyframe_gap(path, info=None, window=120.0, timeout=30):
    """Median seconds between video keyframes in the first `window` s, from packet flags only
    (no decoding: 30-140 ms even for a 2 h 1080p file).  None if it cannot be determined.

    Used to decide whether keyframes-only decoding of a long video is safe: x264's default GOP
    is 250 frames (8.3 s at 30 fps) and slides that change without a hard cut often get NO
    keyframe of their own, so keyframes-only would miss them entirely."""
    info = info or probe(path)
    if not info.get("has_video"):
        return None
    try:
        r = subprocess.run([FFPROBE, "-v", "error", "-select_streams", f"{info['video']['stream_index']}",
                            "-read_intervals", f"%+{window:g}", "-show_entries", "packet=pts_time,flags",
                            "-of", "csv=p=0", str(path)], capture_output=True, timeout=timeout)
    except (subprocess.TimeoutExpired, OSError):
        return None
    ks = sorted(t for t in (_fnum(l.split(",")[0]) for l in r.stdout.decode("ascii", "replace").splitlines()
                            if ",K" in l) if t is not None)
    gaps = sorted(b - a for a, b in zip(ks, ks[1:]) if b > a)
    if not gaps:
        return None if len(ks) < 1 else window  # single keyframe in the window = effectively none
    return gaps[len(gaps) // 2]


# =========================================================================== subtitles
_TAG = re.compile(r"<[^>]+>|\{\\[^}]*\}")
_SRT_TIME = re.compile(r"(\d+):(\d\d):(\d\d)[,.](\d{1,3})\s*-->\s*(\d+):(\d\d):(\d\d)[,.](\d{1,3})")


def parse_srt(text: str):
    cues, cur, buf = [], None, []

    def flush():
        if cur and buf:
            t = _TAG.sub("", " ".join(buf)).replace("\\N", " ").strip()
            if t:
                cues.append({"t_start": cur[0], "t_end": cur[1], "text": re.sub(r"\s+", " ", t)})

    for line in text.splitlines():
        m = _SRT_TIME.search(line)
        if m:
            flush()
            g = [int(x) for x in m.groups()]
            cur = (g[0] * 3600 + g[1] * 60 + g[2] + g[3] / 1000, g[4] * 3600 + g[5] * 60 + g[6] + g[7] / 1000)
            buf = []
        elif cur is not None:
            s = line.strip()
            if not s:
                flush(); cur, buf = None, []
            else:
                buf.append(s)
    flush()
    return cues


def extract_subtitles(path, info=None, timeout=300):
    """Embedded text subtitle tracks -> [{t_start, t_end, text, track, language}].

    Free, exact, timestamped search content - always prefer it to OCR/transcription.
    Bitmap subtitle tracks (PGS, VobSub, DVB) are skipped: they are images.
    Each track is one ffmpeg call that only demuxes (no video decode).
    Also picks up a sidecar `<name>.srt` / `.vtt` next to the file if present.
    """
    info = info or probe(path)
    cues = []
    for s in info.get("subtitles", []):
        if not s["text_based"]:
            continue
        r = subprocess.run([FFMPEG, "-nostdin", "-hide_banner", "-loglevel", "error", "-i", str(path),
                            "-map", f"0:{s['stream_index']}", "-c:s", "srt", "-f", "srt", "-"],
                           capture_output=True, timeout=timeout)
        if r.returncode != 0:
            continue
        for c in parse_srt(r.stdout.decode("utf-8", "replace")):
            c.update(track=s["sub_index"], language=s["language"])
            cues.append(c)
    base = os.path.splitext(str(path))[0]
    for ext in (".srt", ".vtt", ".en.srt", ".en.vtt"):
        side = base + ext
        if os.path.isfile(side) and os.path.getsize(side) < 5_000_000:
            with open(side, "r", encoding="utf-8", errors="replace") as fh:
                for c in parse_srt(fh.read()):
                    c.update(track="sidecar" + ext, language=None)
                    cues.append(c)
    return cues


# ============================================================================== poster
def poster_frame(path, out_jpg, info=None, width=480, at=None, timeout=60):
    """Write a JPEG thumbnail.  Seeks to 10 % of the duration (capped at 30 s) so we skip
    black intros/fades, then lets ffmpeg's `thumbnail` filter pick the most representative
    of the next 24 frames.  Falls back to the very first frame for odd files.
    Returns out_jpg or None.  (This ffmpeg build has no libwebp, hence JPEG.)"""
    info = info or probe(path)
    if not info.get("ok") or not info.get("has_video"):
        if info.get("cover_art"):  # album art in audio files
            r = subprocess.run([FFMPEG, "-nostdin", "-hide_banner", "-loglevel", "error", "-y", "-i", str(path), "-an",
                                "-frames:v", "1", "-vf", f"scale={width}:-2", "-q:v", "4", str(out_jpg)],
                               capture_output=True, timeout=timeout)
            return str(out_jpg) if r.returncode == 0 and os.path.exists(out_jpg) else None
        return None
    dur = info.get("duration") or 0
    t = at if at is not None else min(dur * 0.10, 30.0)
    vmap = f"0:{info['video']['stream_index']}"
    attempts = [
        # -noaccurate_seek: start at the keyframe before t instead of decoding up to t (a 10 s GOP
        # at 1080p is 300 wasted frames); thumbnail=24 then picks the most typical of 24 frames.
        ["-noaccurate_seek", "-ss", f"{t:.3f}", "-i", str(path), "-map", vmap, "-vf", f"thumbnail=24,scale={width}:-2:flags=bicubic"],
        ["-i", str(path), "-map", vmap, "-vf", f"scale={width}:-2:flags=bicubic"],
    ]
    for a in attempts:
        r = subprocess.run([FFMPEG, "-nostdin", "-hide_banner", "-loglevel", "error", "-y", *a,
                            "-an", "-sn", "-frames:v", "1", "-q:v", "4", str(out_jpg)], capture_output=True, timeout=timeout)
        if r.returncode == 0 and os.path.exists(out_jpg) and os.path.getsize(out_jpg) > 0:
            return str(out_jpg)
    return None


# =============================================================================== audio
def extract_audio_wav(path, out_wav, info=None, audio_index=0, timeout=3600):
    """First audio track -> 16 kHz mono 16-bit PCM WAV (what whisper-family models want).
    Returns out_wav, or None when the file has no audio.  ~32 kB per second of audio."""
    info = info or probe(path)
    if not info.get("ok") or not info.get("has_audio"):
        return None
    r = subprocess.run([FFMPEG, "-nostdin", "-hide_banner", "-loglevel", "error", "-y", "-i", str(path),
                        "-map", f"0:a:{audio_index}", "-vn", "-sn", "-dn", "-ac", "1", "-ar", "16000",
                        "-c:a", "pcm_s16le", str(out_wav)], capture_output=True, timeout=timeout)
    if r.returncode != 0:
        raise VideoError(r.stderr.decode("utf-8", "replace").strip()[-300:])
    return str(out_wav)


def audio_pcm_stream(path, audio_index=0):
    """Same audio as extract_audio_wav but as a Popen whose stdout yields raw s16le 16 kHz mono
    (no temp file).  np.frombuffer(chunk, np.int16) / 32768.0 gives whisper-style float32."""
    return subprocess.Popen([FFMPEG, "-nostdin", "-hide_banner", "-loglevel", "error", "-i", str(path),
                             "-map", f"0:a:{audio_index}", "-vn", "-sn", "-dn", "-ac", "1", "-ar", "16000",
                             "-f", "s16le", "-"], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)


# ========================================================================== video_text
DEFAULTS = dict(
    interval=1.0,          # s between sampled frames for short videos
    max_samples=1800,      # longer than interval*max_samples (30 min) -> interval stretches
    max_ocr=600,           # hard cap on Vision recognition calls per video (token bucket)
    max_side=1920,         # long side of frames handed to OCR; never upscaled.  <1280 loses small text
    keyframes_after=1800,  # s; longer videos are decoded keyframes-only (20-50x less decode work)...
    keyframe_gap_max=4.0,  # ...but only if the median keyframe gap is <= max(2*interval, this)
    hwaccel=True,          # VideoToolbox decode (h264/hevc/prores); ffmpeg falls back to software itself
    gate="smart",          # "smart" (rules below) | "diff" (OCR any changed sample) | "none" (OCR every sample)
    diff_grid=(48, 27),    # tile grid for the change signature (40x40 px tiles at 1080p)
    diff_thresh=2.0,       # grey levels a tile mean must move to count as changed (codec noise is < 1)
    motion_frac=0.02,      # >= this share of tiles changing between samples = "moving picture"
    box_tol=0.012,         # text-box coordinates (0..1) may jitter this much and still be "same layout"
    refresh=5.0,           # s; moving picture: re-OCR at least this often while text is around...
    refresh_idle=15.0,     # ...and this often while neither the detector nor the last OCR saw text
    mixed=True,            # moving inset in a mostly calm picture (screen recording + webcam/video
                           # window): still react to abrupt changes in the calm tiles
    tile_fallback=True,    # retry as 2x2 tiles when Vision returns nothing where text is expected
    grace=1,               # a line may be missed by this many consecutive OCRs before its segment closes
    languages=None,        # e.g. ["en-US", "de-DE"]; None = the user's system languages; [] = Vision auto-detect
    correction=False,      # language correction hurts code/identifiers/URLs
    min_len=2,             # drop lines with fewer alphanumerics than this
    threads=0,             # ffmpeg decoder threads (0 = auto).  Use 2 for a polite background indexer
)

_ALNUM = re.compile(r"[\W_]+", re.UNICODE)


def _norm(s: str) -> str:
    """Matching key: NFKC, lowercase, letters+digits only ('conn. execute (' == 'conn.execute(')."""
    return _ALNUM.sub("", unicodedata.normalize("NFKC", s).lower())


_DIGITS = re.compile(r"\d")


def _iou(a, b):
    ax, ay, aw, ah = a; bx, by, bw, bh = b
    iw = min(ax + aw, bx + bw) - max(ax, bx); ih = min(ay + ah, by + bh) - max(ay, by)
    if iw <= 0 or ih <= 0:
        return 0.0
    inter = iw * ih
    return inter / (aw * ah + bw * bh - inter)


_LATIN_LANGS = {"en", "fr", "it", "de", "es", "pt"}


def _latin_only(langs):
    return bool(langs) and all(l.split("-")[0] in _LATIN_LANGS for l in langs)


def _mostly_non_latin(text):
    """With language correction off, Vision sometimes renders blurry Latin text as Cyrillic
    look-alikes ('COLПTS', 'сотаасаат') whatever recognitionLanguages says."""
    letters = [c for c in text if c.isalpha()]
    return bool(letters) and sum(1 for c in letters if ord(c) > 0x24F) > len(letters) / 2


class _LineTracker:
    """Turns per-frame OCR lines into per-line lifetimes.

    A track is one physical line of text on screen.  It collects every reading OCR gave for
    it and, at the end, reports the reading that was on screen LONGEST - so the half-typed
    version of a line, or the garbled reading from the middle of a crossfade, loses to the
    clean one without any special cases.
    """

    def __init__(self, grace=1, min_len=2, latin_only=False):
        self.grace, self.min_len, self.latin_only = grace, min_len, latin_only
        self.active, self.closed = [], []

    def _match(self, key, box, cands):
        # 1) same row + same left edge and one is a prefix of the other -> text being typed
        # 2) same place and only digits differ                       -> clock / counter / percent
        # 3) fuzzy                                                   -> OCR jitter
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

    def update(self, t, lines):
        """Feed the OCR result of the frame at time t.  Returns True if a line appeared or went missing."""
        changed = False
        by_key = {}
        for tr in self.active:
            by_key.setdefault(tr["key"], []).append(tr)
        seen, pending = set(), []
        for ln in lines:
            key = _norm(ln["text"])
            if len(key) < self.min_len or (key.isdigit() and len(key) <= 3):   # noise, line numbers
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
                tr = {"key": key, "box": ln["box"], "t0": t, "t_cur": t, "missed": 0, "t_miss": None,
                      "readings": {key: [0.0, ln["conf"], ln["text"]]}}   # key -> [seconds on screen, conf, text]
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
    def _touch(tr, t, ln, key, how):
        rd = tr["readings"]
        rd[tr["key"]][0] += t - tr["t_cur"]       # the previous reading held until now
        tr["t_cur"], tr["missed"], tr["t_miss"], tr["box"] = t, 0, None, ln["box"]
        if how == "digits":                       # clock / counter: keep the first reading
            return
        if key in rd:
            rd[key][1] = max(rd[key][1], ln["conf"])
        else:
            rd[key] = [0.0, ln["conf"], ln["text"]]
        tr["key"] = key

    def _close(self, tr, t1):
        t1 = max(t1, tr["t0"])
        tr["readings"][tr["key"]][0] += max(0.0, t1 - tr["t_cur"])
        w, conf, text = max(tr["readings"].values(), key=lambda r: (r[0], r[1], len(r[2])))
        self.closed.append({"t0": tr["t0"], "t1": t1, "text": text, "box": tr["box"]})

    def finish(self, t_end):
        for tr in self.active:
            self._close(tr, tr["t_miss"] if tr["t_miss"] is not None else t_end)
        self.active = []
        groups = {}
        for tr in self.closed:
            groups.setdefault((round(tr["t0"], 3), round(tr["t1"], 3)), []).append(tr)
        out = []
        for (t0, t1), trs in groups.items():
            trs.sort(key=lambda x: (round(x["box"][1], 2), x["box"][0]))
            out.append({"t_start": t0, "t_end": t1, "text": "\n".join(x["text"].strip() for x in trs)})
        out.sort(key=lambda s: (s["t_start"], s["t_end"]))
        return out


def _boxes_differ(a, b, tol=0.012):
    """True if some text box in one set has no counterpart (all 4 coords within tol) in the other.
    Deliberately tight: two slides from one template differ only in line widths."""
    if len(a) != len(b):
        return True
    for x in a:
        if not any(max(abs(x[i] - y[i]) for i in range(4)) <= tol for y in b):
            return True
    return False


def video_text(path, on_progress=None, *, info=None, stats=None, **opts):
    """Text shown on screen in a video -> [{"t_start": s, "t_end": s, "text": str}], sorted.

    on_progress(fraction: float) is called as decoding advances (0..1).  If it returns
    False the scan stops and what was found so far is returned.
    `stats`, if a dict is passed, is filled with counters and timings.
    Raises VideoError if no frame could be decoded; returns [] for files with no video.
    """
    import numpy as np
    from vision_ocr import detect_text_boxes, ocr_raw, ocr_tiled, preferred_languages

    o = {**DEFAULTS, **opts}
    langs = list(o["languages"]) if o["languages"] else (None if o["languages"] == [] else preferred_languages())
    st = stats if stats is not None else {}
    t_wall = time.perf_counter()
    info = info or probe(path)
    if not info.get("ok"):
        raise VideoError(info.get("error") or "unreadable")
    if not info.get("has_video"):
        return []
    v = info["video"]
    dur = info.get("duration") or v.get("duration") or 0.0

    # ---- sampling plan
    interval = max(o["interval"], dur / o["max_samples"]) if dur else o["interval"]
    # Keyframes-only decode is 20-50x cheaper, but only safe when keyframes are dense enough
    # that every on-screen state contains one (phone/camera footage: ~1-2 s GOPs).  Files
    # with sparse keyframes (x264 defaults, many screen recordings) get a full decode instead.
    keyframes_only = False
    if dur and dur > o["keyframes_after"]:
        gap = keyframe_gap(path, info)
        keyframes_only = gap is not None and gap <= max(2 * interval, o["keyframe_gap_max"])
        st["keyframe_gap"] = gap
    scale = min(1.0, o["max_side"] / max(v["width"], v["height"], 1))
    w = max(2, int(round(v["width"] * scale)) // 2 * 2)
    h = max(2, int(round(v["height"] * scale)) // 2 * 2)
    frame_bytes = w * h * 3

    use_hw = bool(o["hwaccel"]) and not keyframes_only and v["codec"] in VT_CODECS

    def ffmpeg_cmd(hw):
        cmd = [FFMPEG, "-nostdin", "-hide_banner", "-loglevel", "error"]
        if o["threads"]:
            cmd += ["-threads", str(o["threads"])]
        if keyframes_only:
            cmd += ["-skip_frame", "nokey"]      # decoder drops everything but keyframes
        elif hw:
            cmd += ["-hwaccel", "videotoolbox"]
        # fps start_time=0 pins output frame n to container time n*interval (the first frame is
        # duplicated if the stream starts late), so timestamps need no parsing.  ffmpeg applies
        # the rotation matrix itself (autorotate), so w/h are display dimensions.
        return cmd + ["-i", str(path), "-map", f"0:{v['stream_index']}", "-an", "-sn", "-dn",
                      "-vf", f"fps=1/{interval:.6f}:start_time=0,scale={w}:{h}:flags=bilinear,format=rgb24",
                      "-f", "rawvideo", "-"]

    proc = subprocess.Popen(ffmpeg_cmd(use_hw), stdout=subprocess.PIPE, stderr=subprocess.PIPE, bufsize=0)

    # Reader thread: lets ffmpeg keep decoding while Vision is busy (bounded -> <= ~50 MB).
    q: queue.Queue = queue.Queue(maxsize=8)
    stop = threading.Event()

    def reader():
        n = 0
        try:
            while not stop.is_set():
                buf = bytearray(frame_bytes)
                mv, got = memoryview(buf), 0
                while got < frame_bytes:
                    k = proc.stdout.readinto(mv[got:])
                    if not k:
                        break
                    got += k
                if got < frame_bytes:
                    break
                while not stop.is_set():
                    try:
                        q.put((n, buf), timeout=0.2)
                        break
                    except queue.Full:
                        pass
                n += 1
        finally:
            while True:
                try:
                    q.put(None, timeout=0.2)
                    break
                except queue.Full:
                    if stop.is_set():
                        break

    err_chunks = []
    th = threading.Thread(target=reader, daemon=True)
    te = threading.Thread(target=lambda: err_chunks.append(proc.stderr.read()), daemon=True)
    th.start(); te.start()

    gx, gy = o["diff_grid"]
    gx, gy = min(gx, w // 8) or 1, min(gy, h // 8) or 1
    tw, thh = w // gx, h // gy
    thr = o["diff_thresh"]
    motion_min = max(8, int(o["motion_frac"] * gx * gy))
    dec = max(1, int(round(max(w, h) / 960)))    # decimation for the cheap layout detector
    tracker = _LineTracker(o["grace"], o["min_len"], _latin_only(langs))
    prev_sig = stable = ref = ocr_sig = activity = None
    ocr_boxes, last_ocr_t, last_ocr_empty, cool = None, -1e9, True, 0.0
    last_n_lines = 0
    cnt = dict(sampled=0, ocr=0, ocr_tiled=0, detected=0, skip_static=0, skip_transient=0, skip_layout=0, skip_budget=0,
               trig_first=0, trig_settled=0, trig_layout=0, trig_refresh=0, trig_tail=0)
    t_ocr = t_det = t_sig = 0.0
    budget_per_s = o["max_ocr"] / dur if dur else 0.0
    last = None                         # (t, buf, was_ocred, pending_change) of the newest sample
    cancelled = False

    def layout(buf_np):
        """Text boxes on a decimated copy of the frame (~10-20 ms)."""
        nonlocal t_det
        t0 = time.perf_counter()
        small = np.ascontiguousarray(buf_np[::dec, ::dec])
        bx = detect_text_boxes(small.tobytes(), small.shape[1], small.shape[0], 3)
        t_det += time.perf_counter() - t0
        cnt["detected"] += 1
        return [b for b in bx if b[3] <= 0.35 and b[2] * b[3] <= 0.3]   # drop texture false positives

    def do_ocr(t_eff, t, buf, buf_np, boxes=None):
        """Recognise one frame and feed the tracker.  Returns True if the text changed."""
        nonlocal t_ocr, ocr_boxes, last_ocr_t, last_ocr_empty, ref, ocr_sig, last_n_lines
        t0 = time.perf_counter()
        lines = ocr_raw(buf, w, h, 3, languages=langs, correction=o["correction"])
        cnt["ocr"] += 1
        if o["gate"] == "smart":
            ocr_boxes = boxes if boxes is not None else layout(buf_np)
            ref, ocr_sig = stable.copy(), prev_sig
        if not lines and o["tile_fallback"] and (last_n_lines >= 1 or len(ocr_boxes or ()) >= 2):
            # Vision's whole-frame "returns nothing" failure (see vision_ocr.ocr_tiled): text was
            # here a moment ago / the detector sees text, yet recognition came back empty.
            lines = ocr_tiled(buf_np, 2, 2, languages=langs, correction=o["correction"])
            cnt["ocr_tiled"] += 1
        t_ocr += time.perf_counter() - t0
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
            if on_progress and dur and on_progress(min(1.0, t / dur)) is False:
                cancelled = True
                break
            over_budget = bool(dur) and cnt["ocr"] >= 30 + budget_per_s * t   # token bucket + small burst
            a = np.frombuffer(buf, np.uint8).reshape(h, w, 3)
            last = [t, buf, False, False]

            if o["gate"] == "none":
                if over_budget:
                    cnt["skip_budget"] += 1
                else:
                    do_ocr(t, t, buf, a); last[2] = True
                continue

            t0 = time.perf_counter()
            # green channel, mean over each tile: robust to codec noise, ~1-2 ms at 1080p
            sig = a[: gy * thh, : gx * tw, 1].reshape(gy, thh, gx, tw).mean(axis=(1, 3), dtype=np.float32)
            t_sig += time.perf_counter() - t0

            if o["gate"] == "diff":      # simple variant: OCR whenever anything differs from the last OCRed frame
                if ref is not None and float(np.abs(sig - ref).max()) < thr:
                    cnt["skip_static"] += 1
                elif over_budget:
                    cnt["skip_budget"] += 1
                else:
                    stable = sig
                    do_ocr(t, t, buf, a); ref = sig; last[2] = True
                continue

            # ---- gate == "smart"
            if prev_sig is None:
                prev_sig, stable, activity = sig, sig.copy(), np.zeros_like(sig)
                cnt["trig_first"] += 1
                do_ocr(t, t, buf, a); last[2] = True
                continue
            moving = np.abs(sig - prev_sig) >= thr          # tiles changing right now
            prev_sig = sig
            n_moving = int(moving.sum())
            np.copyto(stable, sig, where=~moving)           # per-tile: last value that held for 2 samples
            # A tile needs a fresh OCR when it has SETTLED on a value that differs both from its
            # settled value at the last OCR (`ref`) and from what the OCRed frame itself showed
            # there (`ocr_sig`), and it is not a habitual mover (clock digits, a video inset).
            calm = activity < 0.5
            delta = np.minimum(np.abs(stable - ref), np.abs(stable - ocr_sig))
            delta[moving | ~calm] = 0.0
            activity = 0.8 * activity + 0.2 * moving        # per-tile: how often it moves
            in_motion = n_moving >= motion_min

            trigger, boxes = None, None
            if not in_motion:
                # RULE 1 (mostly static picture): a tile settled on a value different from what it
                # had at the last OCR.  A mouse pointer / caret passing through never settles.
                if bool((delta >= thr).any()):
                    trigger = "settled"
                elif n_moving:
                    cnt["skip_transient"] += 1; last[3] = True
                else:
                    cnt["skip_static"] += 1
            else:
                # RULE 2 (moving picture): look at the text-box layout on a decimated frame.
                boxes = layout(a)
                idle = not boxes and last_ocr_empty
                since = t - last_ocr_t
                if ocr_boxes is None or (since >= cool and _boxes_differ(boxes, ocr_boxes, o["box_tol"])):
                    trigger = "layout"
                elif since >= (o["refresh_idle"] if idle else o["refresh"]):
                    trigger = "refresh"
                elif o["mixed"] and float(calm.mean()) >= 0.5 and bool((delta >= 3 * thr).any()):
                    trigger = "settled"                     # UI change in the calm part of a mixed frame
                else:
                    cnt["skip_layout"] += 1; last[3] = True
            if trigger is None:
                continue
            if over_budget:
                cnt["skip_budget"] += 1
                continue
            cnt["trig_" + trigger] += 1
            # Static picture: a settled change was already on screen one sample ago -> back-date it.
            changed = do_ocr(t - interval if (trigger == "settled" and not in_motion) else t, t, buf, a, boxes)
            last[2] = True
            if trigger == "layout":      # spurious layout changes (textures) back off up to `refresh`
                cool = 0.0 if changed else min(o["refresh"], max(interval, cool * 2))

        # The newest sample may hold a change that never got the chance to settle.
        if last and not last[2] and last[3] and not cancelled and o["gate"] == "smart":
            a = np.frombuffer(last[1], np.uint8).reshape(h, w, 3)
            cnt["trig_tail"] += 1
            do_ocr(last[0], last[0], last[1], a)
    finally:
        stop.set()
        if proc.poll() is None:
            proc.kill()
        try:                             # unblock the reader if it is parked on a full queue
            while True:
                q.get_nowait()
        except queue.Empty:
            pass
        th.join(timeout=5); te.join(timeout=5)
        proc.wait()
        for s_ in (proc.stdout, proc.stderr):
            try:
                s_.close()
            except Exception:
                pass

    err = b"".join(e for e in err_chunks if e).decode("utf-8", "replace").strip()
    if cnt["sampled"] == 0 and not cancelled:
        if use_hw:                       # hardware decoder refused the stream: once more in software
            return video_text(path, on_progress, info=info, stats=stats, **{**opts, "hwaccel": False})
        raise VideoError(err[-300:] or "no frames decoded")
    last_t = last[0] if last else 0.0
    end = min(dur, last_t + interval) if dur else last_t + interval
    segs = tracker.finish(end)
    st.update(duration=dur, width=w, height=h, interval=round(interval, 3), keyframes_only=keyframes_only,
              hwaccel=use_hw, segments=len(segs), cancelled=cancelled, **cnt,
              t_ocr=round(t_ocr, 3), t_detect=round(t_det, 3), t_sig=round(t_sig, 3),
              t_total=round(time.perf_counter() - t_wall, 3), warning=err[-200:] or None)
    return segs


if __name__ == "__main__":
    import sys
    for p in sys.argv[1:]:
        i = probe(p)
        print(json.dumps({k: i[k] for k in i if k != "tags"}, indent=1))
        if i["ok"] and i["has_video"]:
            s = {}
            for seg in video_text(p, stats=s):
                print(f"[{seg['t_start']:7.2f} - {seg['t_end']:7.2f}] {seg['text']!r}")
            print(s)
        for c in extract_subtitles(p, i):
            print("SUB", c)
