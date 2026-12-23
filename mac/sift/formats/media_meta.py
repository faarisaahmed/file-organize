"""Media and container metadata for the meta stage (docs/SPEC.md §7.1; owner P03).

    image_meta(path)          Pillow + pillow-heif, header only (no pixel decode): size, EXIF date/camera/GPS, XMP/IPTC
    midi_meta(path)           sift.core.midi: length, title and the searchable words of a MIDI file
    audio_meta(path)          mutagen tags + duration (ffprobe for tag-less WAV/AIFF when available)
    video_meta(path)          ffprobe through sift.ffmpeg: duration, size, tracks, creation time, GPS, subtitle streams
    embedded_subtitles(path)  first text subtitle track as cues, through sift.ffmpeg (-f srt)
    sidecar_subtitles(path)   <stem>.srt / <stem>.vtt next to a video, as cues
    parse_subtitles(text)     SRT / WebVTT -> [(start_s, end_s, text)]
    font_meta(path)           sfnt `name` table (family, style, full name, designer ...)
    bundle_meta(path)         Info.plist of a .app-style package
    meta_text(meta)           the searchable words for doc_text.meta
    exif_time(s, offset)      EXIF 'YYYY:MM:DD HH:MM:SS' -> unix seconds (local time unless an offset is given)

Lifted from docs/spikes/formats/sift_media.py and sift_extract.x_font / x_bundle. Every file is opened through
sift.fsutil (or checked right before a subprocess); ffmpeg/ffprobe run only through sift.ffmpeg, which forces
`-protocol_whitelist file,pipe` so playlists or references inside a file can never reach the network.
"""
from __future__ import annotations

import calendar
import datetime as _dt
import os
import plistlib
import re
import struct
import sys
import time
from typing import Any, Optional

from sift import fsutil
from sift.errors import SiftError

_heif_registered = False


def register_heif() -> None:
    global _heif_registered
    if not _heif_registered:
        try:
            import pillow_heif
            pillow_heif.register_heif_opener()
        except Exception:
            pass
        _heif_registered = True


def _ratio(v) -> Optional[float]:
    try:
        return float(v)
    except Exception:
        try:
            return v[0] / v[1]
        except Exception:
            return None


def _dms_to_deg(dms, ref) -> Optional[float]:
    try:
        d, m, s = (_ratio(x) for x in dms)
        deg = d + m / 60.0 + s / 3600.0
        if str(ref).upper().startswith(("S", "W")):
            deg = -deg
        return round(deg, 6)
    except Exception:
        return None


_EXIF_DATE = re.compile(r"(\d{4}):(\d{2}):(\d{2})[ T](\d{2}):(\d{2}):(\d{2})")
_OFFSET = re.compile(r"([+-])(\d{2}):?(\d{2})")


def exif_time(s: Any, offset: Any = None) -> Optional[float]:
    """'2024:03:03 10:11:12' (+ optional '+01:00') -> unix seconds. Without an offset the wall-clock time is taken
    in the machine's local time zone (cameras store local time)."""
    m = _EXIF_DATE.match(str(s or "").strip())
    if not m:
        return None
    y, mo, d, h, mi, se = (int(x) for x in m.groups())
    if y < 1900 or not (1 <= mo <= 12 and 1 <= d <= 31 and h < 24 and mi < 60 and se < 61):
        return None
    om = _OFFSET.fullmatch(str(offset or "").strip())
    try:
        if om:
            sign = 1 if om.group(1) == "+" else -1
            delta = sign * (int(om.group(2)) * 3600 + int(om.group(3)) * 60)
            return float(calendar.timegm((y, mo, d, h, mi, min(se, 59), 0, 0, 0)) - delta)
        if sys.platform == "win32":                       # its mktime knows no year before 1970
            from sift.win.localtime import timestamp
            return timestamp(_dt.datetime(y, mo, d, h, mi, min(se, 59)))
        return float(time.mktime((y, mo, d, h, mi, min(se, 59), 0, 0, -1)))
    except (OverflowError, ValueError):
        return None


def iso_time(s: Any) -> Optional[float]:
    """ISO-8601 from a media container ('2024-06-02T10:00:00.000000Z', '2024-06-02T10:00:00+0100') -> unix
    seconds; a value without a zone is UTC (QuickTime/Matroska convention)."""
    v = str(s or "").strip()
    if not v:
        return None
    v = v.replace("Z", "+00:00")
    v = re.sub(r"([+-]\d{2})(\d{2})$", r"\1:\2", v)
    v = re.sub(r"\.(\d{6})\d+", r".\1", v)
    try:
        t = _dt.datetime.fromisoformat(v.replace(" ", "T", 1) if "T" not in v and len(v) > 10 else v)
    except ValueError:
        return None
    if t.tzinfo is None:
        t = t.replace(tzinfo=_dt.timezone.utc)
    ts = t.timestamp()
    return ts if ts > 0 else None


def _clean(s) -> Optional[str]:
    if s is None:
        return None
    if isinstance(s, bytes):
        s = s.decode("utf-8", "replace")
    s = str(s).replace("\x00", "").strip()
    return s or None


def camera_name(make: Optional[str], model: Optional[str]) -> Optional[str]:
    """files.camera: 'Apple' + 'iPhone 13' -> 'Apple iPhone 13'; 'Canon' + 'Canon EOS R5' -> 'Canon EOS R5'."""
    make, model = _clean(make), _clean(model)
    if make and model:
        first = make.split()[0].lower()
        if model.lower().startswith(first):
            return model[:120]
        return f"{make} {model}"[:120]
    one = model or make
    return one[:120] if one else None


# ----------------------------------------------------------------------------------------------- images
def image_meta(path: str) -> dict[str, Any]:
    from PIL import Image
    register_heif()
    Image.MAX_IMAGE_PIXELS = None        # header only here; decoding is bounded elsewhere
    out: dict[str, Any] = {}
    with fsutil.open_file(path) as fh, Image.open(fh) as im:
        out["width"], out["height"] = im.size
        out["format"] = im.format
        if getattr(im, "n_frames", 1) > 1:
            out["frames"] = im.n_frames
        try:
            exif = im.getexif()
        except Exception:
            exif = None
        if exif:
            orient = exif.get(0x0112)
            if orient:
                try:
                    out["orientation"] = int(orient)
                    if int(orient) in (5, 6, 7, 8):      # stored sideways: report the displayed size
                        out["width"], out["height"] = out["height"], out["width"]
                except (TypeError, ValueError):
                    pass
            for tag, key in ((0x010F, "camera_make"), (0x0110, "camera_model"), (0x0131, "software"),
                             (0x013B, "artist"), (0x8298, "copyright"), (0x010E, "description")):
                v = _clean(exif.get(tag))
                if v and len(v) < 2000:
                    out[key] = v
            try:
                sub = exif.get_ifd(0x8769)
            except Exception:
                sub = {}
            raw_taken = sub.get(0x9003) or sub.get(0x9004) or exif.get(0x0132)
            taken = exif_time(raw_taken, sub.get(0x9011) or sub.get(0x9010))
            if taken is not None:
                out["taken_at"] = taken
                out["date"] = str(raw_taken)[:10].replace(":", "-")
            for tag, key in ((0xA434, "lens"), (0xA433, "lens_make")):
                v = _clean(sub.get(tag))
                if v:
                    out[key] = v
            try:
                gps = exif.get_ifd(0x8825)
            except Exception:
                gps = {}
            if gps and 2 in gps and 4 in gps:
                lat = _dms_to_deg(gps.get(2), gps.get(1, "N"))
                lon = _dms_to_deg(gps.get(4), gps.get(3, "E"))
                if lat is not None and lon is not None and not (lat == 0 and lon == 0):
                    out["gps"] = True                  # coordinates are never stored (§5.1)
        info = getattr(im, "info", {}) or {}
        for k in ("Title", "Description", "Author", "Comment", "comment", "Software", "Copyright"):
            v = info.get(k)
            v = _clean(v) if isinstance(v, (str, bytes)) else None
            if v and len(v) < 2000:
                out.setdefault(k.lower(), v)
        xmp = info.get("xmp") or info.get("XML:com.adobe.xmp")
        if xmp:
            if isinstance(xmp, bytes):
                xmp = xmp.decode("utf-8", "replace")
            kw = re.findall(r"<dc:subject>.*?</dc:subject>", xmp, re.S)
            if kw:
                words = re.findall(r"<rdf:li[^>]*>([^<]+)</rdf:li>", kw[0])
                if words:
                    out["keywords"] = words[:50]
            t = re.search(r"<dc:title>.*?<rdf:li[^>]*>([^<]+)</rdf:li>", xmp, re.S)
            if t:
                out.setdefault("title", t.group(1).strip()[:300])
        if im.format in ("JPEG", "TIFF"):
            try:
                from PIL import IptcImagePlugin
                iptc = IptcImagePlugin.getiptcinfo(im) or {}
                kws = iptc.get((2, 25))
                if kws:
                    kws = kws if isinstance(kws, list) else [kws]
                    out.setdefault("keywords", [k for k in (_clean(k) for k in kws) if k][:50])
                cap = _clean(iptc.get((2, 120)))
                if cap:
                    out.setdefault("description", cap[:2000])
            except Exception:
                pass
    cam = camera_name(out.get("camera_make"), out.get("camera_model"))
    if cam:
        out["camera"] = cam
    return out


# ----------------------------------------------------------------------------------------------- audio
def audio_meta(path: str) -> dict[str, Any]:
    import mutagen
    out: dict[str, Any] = {}
    with fsutil.open_file(path) as fh:
        f = mutagen.File(fh, easy=True)
        if f is None:
            return out
        info = f.info
        for attr, key in (("length", "duration_s"), ("bitrate", "bitrate"), ("sample_rate", "sample_rate"),
                          ("channels", "channels")):
            v = getattr(info, attr, None)
            if v:
                out[key] = round(float(v), 3) if attr == "length" else int(v)
        out["codec"] = type(f).__name__
        if f.tags:
            for key in ("title", "artist", "album", "albumartist", "genre", "date", "composer", "comment",
                        "description"):
                try:
                    v = f.tags.get(key)
                except Exception:
                    v = None
                if v:
                    v = v if isinstance(v, list) else [v]
                    out[key] = "; ".join(str(x) for x in v)[:4000]
        fh.seek(0)
        try:
            raw = mutagen.File(fh)
            tags = (raw.tags if raw is not None else None) or {}
            for k in list(tags.keys()):
                ks = str(k)
                if ks.startswith("COMM") and "comment" not in out:
                    out["comment"] = "; ".join(str(x) for x in tags[k].text)[:4000]
                elif ks.startswith("TXXX:") and ks[5:].lower() in ("comment", "description") and "comment" not in out:
                    out["comment"] = "; ".join(str(x) for x in tags[k].text)[:4000]
                elif ks == "\xa9cmt" and "comment" not in out:
                    out["comment"] = "; ".join(map(str, tags[k]))[:4000]
        except Exception:
            pass
    if not any(k in out for k in ("title", "artist", "album", "comment")) and out.get("codec") in ("WAVE", "AIFF"):
        # mutagen reads only the ID3 chunk of WAV/AIFF; RIFF INFO tags need ffprobe
        try:
            v = video_meta(path)
            for k in ("title", "artist", "album", "comment", "genre", "date"):
                if v.get(k):
                    out[k] = v[k]
            if not out.get("duration_s") and v.get("duration_s"):
                out["duration_s"] = v["duration_s"]
        except Exception:
            pass
    return out


def midi_meta(path: str) -> dict[str, Any]:
    """{duration_s, title, text}; {} when the file is no readable MIDI file. At most midi.MAX_BYTES are read."""
    from sift.core import midi
    data = fsutil.read_head(path, midi.MAX_BYTES + 1)
    info = midi.parse(data)
    if info is None:
        return {}
    ms = info["durationMs"]
    return {"duration_s": ms / 1000 if ms else None, "title": info["title"], "text": midi.meta_text(info)}


def audio_cover(path: str, limit: int = 20 << 20) -> Optional[bytes]:
    """Embedded cover art (JPEG/PNG bytes) for thumbnails, or None."""
    import mutagen
    try:
        with fsutil.open_file(path) as fh:
            raw = mutagen.File(fh)
        if raw is None:
            return None
        pics = getattr(raw, "pictures", None)
        if pics:
            return pics[0].data[:limit] if len(pics[0].data) <= limit else None
        tags = raw.tags or {}
        for k in tags.keys():
            if str(k).startswith("APIC"):
                d = tags[k].data
                return d if len(d) <= limit else None
        if "covr" in tags and tags["covr"]:
            d = bytes(tags["covr"][0])
            return d if len(d) <= limit else None
    except Exception:
        return None
    return None


# ----------------------------------------------------------------------------------------------- video
_ISO6709 = re.compile(r"([+-]\d+(?:\.\d+)?)([+-]\d+(?:\.\d+)?)(?:([+-]\d+(?:\.\d+)?))?")
_TEXT_SUB_CODECS = {"subrip", "srt", "ass", "ssa", "webvtt", "mov_text", "text", "tx3g", "microdvd", "subviewer",
                    "subviewer1", "sami", "realtext", "jacosub", "mpl2", "pjs", "vplayer", "stl", "ttml"}


def video_meta(path: str, timeout: float = 30.0) -> dict[str, Any]:
    """ffprobe (~75 ms per file). Raises FileNotFoundError when ffprobe is absent, SiftError(E_CORRUPT) when it
    cannot read the file."""
    from sift import ffmpeg
    j = ffmpeg.probe(os.path.abspath(path), timeout=timeout)
    fmt = j.get("format", {}) or {}
    out: dict[str, Any] = {}
    try:
        if fmt.get("duration") not in (None, "N/A"):
            out["duration_s"] = round(float(fmt["duration"]), 3)
    except (TypeError, ValueError):
        pass
    out["container"] = fmt.get("format_name")
    tags = {str(k).lower(): v for k, v in (fmt.get("tags") or {}).items()}
    streams = j.get("streams", []) or []
    vstreams = [s for s in streams if s.get("codec_type") == "video"
                and not (s.get("disposition") or {}).get("attached_pic")]
    astreams = [s for s in streams if s.get("codec_type") == "audio"]
    sstreams = [s for s in streams if s.get("codec_type") == "subtitle"]
    if vstreams:
        v = vstreams[0]
        w, h = v.get("width"), v.get("height")
        rot = (v.get("tags") or {}).get("rotate") or next(
            (sd.get("rotation") for sd in v.get("side_data_list", []) or [] if "rotation" in sd), None)
        try:
            if rot is not None and int(float(rot)) % 180 != 0 and w and h:
                w, h = h, w
        except (TypeError, ValueError):
            pass
        out["width"], out["height"] = w, h
        out["video_codec"] = v.get("codec_name")
        if "duration_s" not in out:
            try:
                out["duration_s"] = round(float(v.get("duration")), 3)
            except (TypeError, ValueError):
                pass
        for s in vstreams:
            tags.update({str(k).lower(): val for k, val in (s.get("tags") or {}).items() if str(k).lower() not in tags})
    elif astreams and "duration_s" not in out:
        try:
            out["duration_s"] = round(float(astreams[0].get("duration")), 3)
        except (TypeError, ValueError):
            pass
    out["has_video"] = bool(vstreams)
    out["has_audio"] = bool(astreams)
    if astreams:
        out["audio_codec"] = astreams[0].get("codec_name")
    if sstreams:
        out["subtitle_streams"] = [{"index": s.get("index"), "codec": s.get("codec_name"),
                                    "language": (s.get("tags") or {}).get("language"),
                                    "text": (s.get("codec_name") or "") in _TEXT_SUB_CODECS} for s in sstreams]
    for key in ("title", "artist", "album", "comment", "description", "genre", "date", "make", "model",
                "com.apple.quicktime.make", "com.apple.quicktime.model", "com.apple.quicktime.software",
                "com.apple.quicktime.title", "com.apple.quicktime.description"):
        if tags.get(key):
            out.setdefault(key.rsplit(".", 1)[-1], str(tags[key])[:4000])
    ct = tags.get("com.apple.quicktime.creationdate") or tags.get("creation_time") or tags.get("date")
    taken = iso_time(ct) if ct else None
    if taken is not None:
        out["taken_at"] = taken
    loc = tags.get("com.apple.quicktime.location.iso6709") or tags.get("location") or tags.get("location-eng")
    if loc and _ISO6709.match(str(loc)):
        out["gps"] = True
    cam = camera_name(out.get("make"), out.get("model"))
    if cam:
        out["camera"] = cam
    return out


_TS = re.compile(r"(?:(\d+):)?(\d{1,2}):(\d{2})[,.](\d{1,3})")


def _ts(s: str) -> Optional[float]:
    m = _TS.fullmatch(s.strip())
    if not m:
        return None
    h, mi, se, ms = m.groups()
    return int(h or 0) * 3600 + int(mi) * 60 + int(se) + int(ms.ljust(3, "0")) / 1000.0


_TAGS = re.compile(r"<[^>]+>|\{\\[^}]*\}")


def parse_subtitles(text: str, max_cues: int = 50_000) -> list[tuple[float, float, str]]:
    """SRT or WebVTT -> [(start, end, text)] (markup like <i> or {\\an8} removed, lines of a cue joined by a
    space)."""
    cues: list[tuple[float, float, str]] = []
    blocks = re.split(r"\n\s*\n", text.replace("\r\n", "\n").replace("\r", "\n").lstrip("\ufeff"))
    for b in blocks:
        lines = [ln for ln in b.split("\n") if ln.strip()]
        for i, ln in enumerate(lines):
            if "-->" in ln:
                a, _, rest = ln.partition("-->")
                start, end = _ts(a), _ts(rest.strip().split()[0] if rest.strip() else "")
                if start is None or end is None:
                    break
                body = " ".join(_TAGS.sub("", x).strip() for x in lines[i + 1:])
                body = re.sub(r"\s+", " ", body).strip()
                if body:
                    cues.append((start, max(end, start), body))
                break
        if len(cues) >= max_cues:
            break
    return cues


def embedded_subtitles(path: str, meta: dict, timeout: float = 60.0) -> list[tuple[float, float, str]]:
    """Cues of the first text subtitle track (bitmap PGS/VobSub tracks are not OCRed in v1)."""
    from sift import ffmpeg
    all_subs = meta.get("subtitle_streams") or []
    idx = next((i for i, s in enumerate(all_subs) if s.get("text")), None)   # 0:s:<n> counts subtitle streams
    if idx is None:
        return []
    cp = ffmpeg.run(["-map", f"0:s:{idx}", "-f", "srt", "pipe:1"], input_path=os.path.abspath(path), timeout=timeout)
    if cp.returncode != 0 or not cp.stdout:
        return []
    return parse_subtitles(cp.stdout.decode("utf-8", "replace"))


def sidecar_subtitles(path: str, limit: int = 8 << 20) -> tuple[list[tuple[float, float, str]], Optional[str]]:
    """(cues, sidecar name) from '<stem>.srt' / '<stem>.vtt' (also '<stem>.<lang>.srt') in the same folder."""
    from sift.formats.detect import decode_text
    folder, name = os.path.split(path)
    stem = name.rsplit(".", 1)[0] if "." in name else name
    try:
        entries = sorted(os.listdir(folder or "."))
    except OSError:
        return [], None
    lowstem = stem.lower()
    cands = [e for e in entries if e.lower() in (lowstem + ".srt", lowstem + ".vtt")]
    cands += [e for e in entries if e not in cands and e.lower().startswith(lowstem + ".")
              and e.lower().endswith((".srt", ".vtt")) and e.count(".") == stem.count(".") + 2]
    for c in cands:
        try:
            with fsutil.open_file(os.path.join(folder, c)) as fh:
                data = fh.read(limit)
        except (SiftError, OSError):
            continue
        cues = parse_subtitles(decode_text(data)[0])
        if cues:
            return cues, c
    return [], None


# ------------------------------------------------------------------------------------------------------- svg
def svg_meta(path: str, limit: int = 1 << 20) -> dict[str, Any]:
    """<title>/<desc> and the declared size of an SVG (regex over the first MB; nothing referenced is loaded)."""
    import html as _html
    with fsutil.open_file(path) as fh:
        raw = fh.read(limit)
    if raw[:2] == b"\x1f\x8b":                         # .svgz
        import gzip
        import io as _io
        try:
            with gzip.GzipFile(fileobj=_io.BytesIO(raw)) as g:
                raw = g.read(limit)
        except (OSError, EOFError):
            return {}
    s = raw.decode("utf-8", "replace")
    out: dict[str, Any] = {}
    for key, tag in (("title", "title"), ("description", "desc")):
        m = re.search(rf"<(?:\w+:)?{tag}\b[^>]*>(.*?)</(?:\w+:)?{tag}\s*>", s, re.S | re.I)
        if m:
            v = " ".join(_html.unescape(re.sub(r"<[^>]+>", " ", m.group(1))).split())
            if v:
                out[key] = v[:500]
    root = re.search(r"<svg\b[^>]*>", s, re.I)
    if root:
        for k in ("width", "height"):
            m = re.search(rf'\b{k}\s*=\s*["\']\s*([\d.]+)\s*(px)?\s*["\']', root.group(0))
            if m:
                try:
                    out[k] = int(float(m.group(1)))
                except ValueError:
                    pass
    return out


# ----------------------------------------------------------------------------------------------- fonts, bundles
def font_meta(path: str, limit: int = 40 << 20) -> dict[str, Any]:
    """sfnt `name` table (English names only); ttf/otf/ttc."""
    with fsutil.open_file(path) as fh:
        data = fh.read(limit)
    offsets = [0]
    if data[:4] == b"ttcf":
        n = struct.unpack(">I", data[8:12])[0]
        offsets = list(struct.unpack(f">{min(n, 16)}I", data[12:12 + 4 * min(n, 16)]))
    names: dict[int, list] = {}
    for base in offsets:
        num = struct.unpack(">H", data[base + 4:base + 6])[0]
        for i in range(min(num, 64)):
            tag, _, off, _length = struct.unpack(">4sIII", data[base + 12 + 16 * i: base + 28 + 16 * i])
            if tag != b"name":
                continue
            _, count, str_off = struct.unpack(">HHH", data[off:off + 6])
            for j in range(min(count, 2000)):
                pid, _eid, lid, nid, ln, o = struct.unpack(">6H", data[off + 6 + 12 * j: off + 18 + 12 * j])
                if nid not in (0, 1, 2, 4, 8, 9) or not ((pid == 3 and lid == 0x409) or pid == 0 or (pid == 1 and lid == 0)):
                    continue
                raw = data[off + str_off + o: off + str_off + o + ln]
                s = raw.decode("utf-16-be" if pid in (0, 3) else "mac_roman", "replace").strip()
                if s and s not in names.setdefault(nid, []):
                    names[nid].append(s)
    key = {0: "copyright", 1: "family", 2: "style", 4: "full_name", 8: "manufacturer", 9: "designer"}
    out: dict[str, Any] = {key[k]: (v[0] if len(v) == 1 else v) for k, v in names.items() if v}
    title = (names.get(4) or names.get(1) or [None])[0]
    if title:
        out["title"] = title
    return out


def bundle_meta(path: str) -> dict[str, Any]:
    """.app and friends: name / identifier / version from Info.plist (read through fsutil)."""
    for rel in ("Contents/Info.plist", "Info.plist", "Resources/Info.plist"):
        p = os.path.join(path, rel)
        try:
            with fsutil.open_file(p) as fh:
                info = plistlib.loads(fh.read(4 << 20))
        except (SiftError, OSError):
            continue
        except Exception:
            return {}
        if not isinstance(info, dict):
            return {}
        out = {k: str(info.get(v))[:500] for k, v in (
            ("name", "CFBundleName"), ("display_name", "CFBundleDisplayName"), ("identifier", "CFBundleIdentifier"),
            ("version", "CFBundleShortVersionString"), ("copyright", "NSHumanReadableCopyright")) if info.get(v)}
        if out.get("display_name") or out.get("name"):
            out["title"] = out.get("display_name") or out.get("name")
        return out
    return {}


# ----------------------------------------------------------------------------------------------- text
_TEXT_KEYS = ("title", "artist", "album", "albumartist", "composer", "genre", "comment", "description", "camera",
              "lens", "software", "copyright", "author", "keywords", "date", "family", "style", "full_name",
              "designer", "manufacturer", "name", "display_name", "identifier", "version")


def meta_text(meta: dict) -> str:
    """Searchable words from a metadata dict (doc_text.meta, weighted below body text)."""
    parts: list[str] = []
    seen: set[str] = set()
    for k in _TEXT_KEYS:
        v = meta.get(k)
        if not v or isinstance(v, bool):
            continue
        s = " ".join(map(str, v)) if isinstance(v, (list, tuple)) else str(v)
        s = s.replace("\x02", "").replace("\x03", "").strip()
        if s and s not in seen:
            seen.add(s)
            parts.append(s)
    return "\n".join(parts)


__all__ = ["image_meta", "midi_meta", "audio_meta", "audio_cover", "video_meta", "embedded_subtitles", "sidecar_subtitles",
           "parse_subtitles", "svg_meta", "font_meta", "bundle_meta", "meta_text", "exif_time", "iso_time", "camera_name",
           "register_heif"]
