"""Media metadata for search: image EXIF (incl. HEIC/AVIF), audio tags, video container info.

    image_meta(path)  -> dict   Pillow (+ pillow-heif for HEIC/HEIF/AVIF). Header-only: does not decode pixels.
    audio_meta(path)  -> dict   mutagen (mp3, m4a/m4b, flac, ogg, opus, wav, aiff, wma, ape, ...). No subprocess.
    video_meta(path)  -> dict   ffprobe JSON (duration, codecs, size, fps, creation time, GPS, has_audio, subtitles)
    meta_text(meta)   -> str    flatten the searchable values ("FUJIFILM X-T5 2026-05-04 Lisbon ...") for the FTS index

All values are JSON-serialisable. Dates are ISO-8601 strings. GPS is decimal degrees (lat, lon), altitude in metres.
"""
from __future__ import annotations

import json
import re
import subprocess
from typing import Any, Optional

FFPROBE = "/opt/homebrew/bin/ffprobe"

_heif_registered = False


def _register_heif():
    global _heif_registered
    if not _heif_registered:
        try:
            import pillow_heif
            pillow_heif.register_heif_opener()   # also covers AVIF when libheif has the decoder; Pillow >= 11.3 reads AVIF natively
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


def _exif_date(s) -> Optional[str]:
    """'2026:05:04 18:22:10' -> '2026-05-04T18:22:10'"""
    m = re.match(r"(\d{4}):(\d{2}):(\d{2})[ T](\d{2}):(\d{2}):(\d{2})", str(s or ""))
    return f"{m[1]}-{m[2]}-{m[3]}T{m[4]}:{m[5]}:{m[6]}" if m else None


def _clean(s) -> Optional[str]:
    if s is None:
        return None
    if isinstance(s, bytes):
        s = s.decode("utf-8", "replace")
    s = str(s).replace("\x00", "").strip()
    return s or None


def image_meta(path: str) -> dict[str, Any]:
    from PIL import Image
    _register_heif()
    Image.MAX_IMAGE_PIXELS = 400_000_000  # do not raise DecompressionBombError for big panoramas (we never decode here)
    out: dict[str, Any] = {}
    with Image.open(path) as im:
        out["width"], out["height"] = im.size
        out["format"] = im.format
        out["mode"] = im.mode
        if getattr(im, "n_frames", 1) > 1:
            out["frames"] = im.n_frames
        try:
            exif = im.getexif()
        except Exception:
            exif = None
        if exif:
            orient = exif.get(0x0112)
            if orient:
                out["orientation"] = int(orient)
                if int(orient) in (5, 6, 7, 8):           # stored sideways: report the displayed size
                    out["width"], out["height"] = out["height"], out["width"]
            for tag, key in ((0x010F, "camera_make"), (0x0110, "camera_model"), (0x0131, "software"), (0x013B, "artist"),
                             (0x8298, "copyright"), (0x010E, "description")):
                v = _clean(exif.get(tag))
                if v:
                    out[key] = v
            dt = _exif_date(exif.get(0x0132))
            try:
                sub = exif.get_ifd(0x8769)
            except Exception:
                sub = {}
            taken = _exif_date(sub.get(0x9003)) or _exif_date(sub.get(0x9004)) or dt
            if taken:
                out["taken_at"] = taken
                if sub.get(0x9011):
                    out["taken_at_offset"] = _clean(sub.get(0x9011))
            for tag, key in ((0xA434, "lens"), (0xA433, "lens_make")):
                v = _clean(sub.get(tag))
                if v:
                    out[key] = v
            for tag, key in ((0x829D, "f_number"), (0x920A, "focal_length_mm"), (0xA405, "focal_length_35mm")):
                v = _ratio(sub.get(tag)) if sub.get(tag) is not None else None
                if v:
                    out[key] = round(v, 2)
            if sub.get(0x829A) is not None:
                e = _ratio(sub.get(0x829A))
                if e:
                    out["exposure_s"] = e
                    out["exposure"] = f"1/{round(1 / e)}" if e < 1 else f"{e:g}s"
            if sub.get(0x8827) is not None:
                try:
                    iso = sub.get(0x8827)
                    out["iso"] = int(iso[0] if isinstance(iso, (tuple, list)) else iso)
                except Exception:
                    pass
            try:
                gps = exif.get_ifd(0x8825)
            except Exception:
                gps = {}
            if gps and 2 in gps and 4 in gps:
                lat = _dms_to_deg(gps.get(2), gps.get(1, "N"))
                lon = _dms_to_deg(gps.get(4), gps.get(3, "E"))
                if lat is not None and lon is not None and not (lat == 0 and lon == 0):
                    out["gps"] = {"lat": lat, "lon": lon}
                    if 6 in gps:
                        alt = _ratio(gps.get(6))
                        if alt is not None:
                            below = gps.get(5) in (1, b"\x01")
                            out["gps"]["alt_m"] = round(-alt if below else alt, 1)
        # PNG tEXt/iTXt chunks, GIF comments, XMP title/keywords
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
                out.setdefault("title", t.group(1).strip())
            r = re.search(r'xmp:Rating="(\d)"|<xmp:Rating>(\d)</xmp:Rating>', xmp)
            if r:
                out["rating"] = int(r.group(1) or r.group(2))
        if im.format in ("JPEG", "TIFF"):
            try:
                from PIL import IptcImagePlugin
                iptc = IptcImagePlugin.getiptcinfo(im) or {}
                kws = iptc.get((2, 25))
                if kws:
                    kws = kws if isinstance(kws, list) else [kws]
                    out.setdefault("keywords", [_clean(k) for k in kws][:50])
                cap = _clean(iptc.get((2, 120)))
                if cap:
                    out.setdefault("description", cap)
            except Exception:
                pass
    return out


def audio_meta(path: str) -> dict[str, Any]:
    import mutagen
    out: dict[str, Any] = {}
    f = mutagen.File(path, easy=True)
    if f is None:
        return out
    info = f.info
    for attr, key in (("length", "duration_s"), ("bitrate", "bitrate"), ("sample_rate", "sample_rate"), ("channels", "channels")):
        v = getattr(info, attr, None)
        if v:
            out[key] = round(float(v), 3) if attr == "length" else int(v)
    out["codec"] = type(f).__name__
    if f.tags:
        for key in ("title", "artist", "album", "albumartist", "genre", "date", "composer", "tracknumber", "comment", "description", "lyrics"):
            try:
                v = f.tags.get(key)
            except Exception:
                v = None
            if v:
                v = v if isinstance(v, list) else [v]
                out[key] = "; ".join(str(x) for x in v)[:4000]
    if True:
        # EasyID3/EasyMP4 do not expose comments, lyrics or cover art: open again without `easy`
        try:
            raw = mutagen.File(path)
            tags = raw.tags or {}
            for k in list(tags.keys()):
                ks = str(k)
                if ks.startswith("COMM") and "comment" not in out:
                    out["comment"] = "; ".join(str(x) for x in tags[k].text)[:4000]
                elif ks.startswith("TXXX:") and ks[5:].lower() in ("comment", "description") and "comment" not in out:
                    out["comment"] = "; ".join(str(x) for x in tags[k].text)[:4000]   # ffmpeg writes comments as TXXX:comment
                elif ks.startswith("USLT") and "lyrics" not in out:
                    out["lyrics"] = str(tags[k].text)[:20000]
                elif ks == "\xa9cmt" and "comment" not in out:
                    out["comment"] = "; ".join(map(str, tags[k]))[:4000]
                elif ks == "\xa9lyr" and "lyrics" not in out:
                    out["lyrics"] = "; ".join(map(str, tags[k]))[:20000]
            out["has_cover"] = bool(any(str(k).startswith("APIC") for k in tags.keys()) or "covr" in tags
                                    or getattr(raw, "pictures", None))
        except Exception:
            pass
    if not any(k in out for k in ("title", "artist", "album", "comment")) and type(f).__name__ in ("WAVE", "AIFF"):
        # mutagen only reads the ID3 chunk of WAV/AIFF; RIFF INFO tags (what ffmpeg and most recorders write) need ffprobe
        try:
            v = video_meta(path)
            for k in ("title", "artist", "album", "comment", "genre", "date"):
                if v.get(k):
                    out[k] = v[k]
        except Exception:
            pass
    return out


def audio_cover(path: str) -> Optional[bytes]:
    """Embedded cover art bytes (JPEG/PNG) for thumbnails, or None."""
    import mutagen
    try:
        raw = mutagen.File(path)
        if raw is None:
            return None
        pics = getattr(raw, "pictures", None)
        if pics:
            return pics[0].data
        tags = raw.tags or {}
        for k in tags.keys():
            if str(k).startswith("APIC"):
                return tags[k].data
        if "covr" in tags and tags["covr"]:
            return bytes(tags["covr"][0])
    except Exception:
        return None
    return None


_ISO6709 = re.compile(r"([+-]\d+(?:\.\d+)?)([+-]\d+(?:\.\d+)?)(?:([+-]\d+(?:\.\d+)?))?")


def video_meta(path: str, timeout: float = 20.0) -> dict[str, Any]:
    """ffprobe: ~70-80 ms CPU per file (process spawn). Also used for audio files mutagen cannot open."""
    r = subprocess.run([FFPROBE, "-v", "error", "-print_format", "json", "-show_format", "-show_streams", path],
                       capture_output=True, timeout=timeout)
    if r.returncode != 0:
        raise RuntimeError("ffprobe: " + r.stderr.decode("utf-8", "replace")[:200])
    j = json.loads(r.stdout)
    fmt = j.get("format", {})
    out: dict[str, Any] = {}
    if fmt.get("duration"):
        out["duration_s"] = round(float(fmt["duration"]), 3)
    if fmt.get("bit_rate"):
        out["bitrate"] = int(fmt["bit_rate"])
    out["container"] = fmt.get("format_name")
    tags = {k.lower(): v for k, v in (fmt.get("tags") or {}).items()}
    vstreams = [s for s in j.get("streams", []) if s.get("codec_type") == "video" and not s.get("disposition", {}).get("attached_pic")]
    astreams = [s for s in j.get("streams", []) if s.get("codec_type") == "audio"]
    sstreams = [s for s in j.get("streams", []) if s.get("codec_type") == "subtitle"]
    if vstreams:
        v = vstreams[0]
        out["width"], out["height"] = v.get("width"), v.get("height")
        out["video_codec"] = v.get("codec_name")
        try:
            n, d = v.get("avg_frame_rate", "0/1").split("/")
            if float(d):
                out["fps"] = round(float(n) / float(d), 3)
        except Exception:
            pass
        rot = (v.get("tags") or {}).get("rotate") or next((sd.get("rotation") for sd in v.get("side_data_list", []) if "rotation" in sd), None)
        if rot:
            out["rotation"] = int(float(rot))
        for s in vstreams:
            tags.update({k.lower(): val for k, val in (s.get("tags") or {}).items() if k.lower() not in tags})
    out["has_video"] = bool(vstreams)
    out["has_audio"] = bool(astreams)          # -> needs_transcription
    if astreams:
        out["audio_codec"] = astreams[0].get("codec_name")
        out["audio_languages"] = sorted({(s.get("tags") or {}).get("language") for s in astreams} - {None, "und"})
    if sstreams:                               # embedded subtitles = free transcript (ffmpeg -map 0:s:0 -f srt -)
        out["subtitle_streams"] = [{"index": s["index"], "codec": s.get("codec_name"), "language": (s.get("tags") or {}).get("language")} for s in sstreams]
    for key in ("title", "artist", "album", "comment", "description", "genre", "date", "encoder", "make", "model",
                "com.apple.quicktime.make", "com.apple.quicktime.model", "com.apple.quicktime.software"):
        if tags.get(key):
            out[key.rsplit(".", 1)[-1]] = str(tags[key])[:4000]
    ct = tags.get("com.apple.quicktime.creationdate") or tags.get("creation_time")
    if ct:
        out["taken_at"] = ct.replace("Z", "+00:00") if ct.endswith("Z") else ct
    loc = tags.get("com.apple.quicktime.location.iso6709") or tags.get("location") or tags.get("location-eng")
    if loc:
        m = _ISO6709.match(loc)
        if m:
            out["gps"] = {"lat": float(m.group(1)), "lon": float(m.group(2))}
            if m.group(3):
                out["gps"]["alt_m"] = float(m.group(3))
    return out


def embedded_subtitles(path: str, stream_index: int = 0, timeout: float = 60.0, max_chars: int = 2_000_000) -> str:
    """Text of an embedded subtitle track (mkv/mp4/mov): a transcript without running speech-to-text."""
    r = subprocess.run([FFPROBE.replace("ffprobe", "ffmpeg"), "-v", "error", "-i", path, "-map", f"0:s:{stream_index}", "-f", "srt", "-"],
                       capture_output=True, timeout=timeout)
    srt = r.stdout.decode("utf-8", "replace")
    lines = [ln for ln in srt.splitlines() if ln.strip() and not ln.strip().isdigit() and "-->" not in ln]
    return re.sub(r"<[^>]+>", "", "\n".join(lines))[:max_chars]


_TEXT_KEYS = ("title", "artist", "album", "albumartist", "composer", "genre", "comment", "description", "lyrics", "camera_make",
              "camera_model", "make", "model", "lens", "software", "copyright", "author", "keywords", "date", "taken_at")


def meta_text(meta: dict) -> str:
    """Searchable words from a metadata dict (goes into its own FTS column, weighted below the body text)."""
    parts = []
    for k in _TEXT_KEYS:
        v = meta.get(k)
        if not v:
            continue
        parts.append(" ".join(map(str, v)) if isinstance(v, (list, tuple)) else str(v))
    return " \n".join(parts)


if __name__ == "__main__":
    import sys
    for p in sys.argv[1:]:
        low = p.lower()
        try:
            if low.endswith((".mp3", ".m4a", ".flac", ".ogg", ".opus", ".wav", ".aiff", ".aif")):
                print(p, audio_meta(p))
            elif low.endswith((".mp4", ".mov", ".mkv", ".webm", ".ts", ".avi")):
                print(p, video_meta(p))
            else:
                print(p, image_meta(p))
        except Exception as e:
            print(p, "ERR", type(e).__name__, e)
