"""Generate the spike's test videos + ground truth (testdata/ground_truth.json).

This Homebrew ffmpeg build has NO drawtext filter (no libfreetype), so all text is
rendered with PIL and piped to ffmpeg as raw frames, or overlaid as transparent PNGs.

Run:  .venv/bin/python make_test_videos.py
"""
from __future__ import annotations

import json
import math
import os
import subprocess
import sys
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

HERE = Path(__file__).resolve().parent
OUT = HERE / "testdata"
OUT.mkdir(exist_ok=True)
FFMPEG = "/opt/homebrew/bin/ffmpeg"
W, H, FPS = 1920, 1080, 30

F_SANS = "/System/Library/Fonts/Helvetica.ttc"
F_MONO = "/System/Library/Fonts/Menlo.ttc"
F_UI = "/System/Library/Fonts/SFNS.ttf"


def font(path, size):
    return ImageFont.truetype(path, size)


def encoder(out, extra_in=(), extra_out=(), fps=FPS, w=W, h=H, gop=None, crf=20):
    """ffmpeg process that takes rgb24 frames on stdin and writes h264 mp4."""
    cmd = [FFMPEG, "-hide_banner", "-loglevel", "error", "-y",
           "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", f"{w}x{h}", "-r", str(fps), "-i", "-",
           *extra_in,
           "-c:v", "libx264", "-preset", "veryfast", "-crf", str(crf), "-pix_fmt", "yuv420p"]
    if gop:
        cmd += ["-g", str(gop), "-keyint_min", str(gop), "-sc_threshold", "0"]
    cmd += [*extra_out, str(out)]
    return subprocess.Popen(cmd, stdin=subprocess.PIPE)


def center_text(draw, text, f, y, fill, w=W):
    tw = draw.textlength(text, font=f)
    draw.text(((w - tw) / 2, y), text, font=f, fill=fill)


# --------------------------------------------------------------------------- 1. titles
def make_titles():
    """6 big title cards, hard cuts, 5 s each = 30 s."""
    cards = [
        ("QUARTERLY REVENUE REPORT", (20, 40, 90), (255, 255, 255)),
        ("Welcome to Lisbon", (240, 240, 235), (20, 20, 20)),
        ("Chapter 3: Photosynthesis", (10, 70, 40), (250, 240, 200)),
        ("Invoice #48213 overdue", (120, 20, 20), (255, 255, 255)),
        ("Marathon training week 7", (250, 200, 60), (30, 30, 30)),
        ("Thanks for watching!", (0, 0, 0), (255, 255, 255)),
    ]
    gt, dur = [], 5.0
    p = encoder(OUT / "titles.mp4")
    f = font(F_SANS, 110)
    for i, (text, bg, fg) in enumerate(cards):
        im = Image.new("RGB", (W, H), bg)
        center_text(ImageDraw.Draw(im), text, f, H / 2 - 70, fg)
        b = im.tobytes()
        for _ in range(int(dur * FPS)):
            p.stdin.write(b)
        gt.append({"text": text, "t_start": i * dur, "t_end": (i + 1) * dur})
    p.stdin.close(); p.wait()
    return gt


# ------------------------------------------------------------------------ 2. slideshow
SLIDES = [
    ("Project Kestrel Roadmap", ["Ship offline sync by March", "Hire two backend engineers", "Reduce cold start below 400 ms"]),
    ("Budget Overview 2026", ["Cloud spend down 18 percent", "Travel budget frozen", "Hardware refresh postponed"]),
    ("Customer Feedback", ["Onboarding is confusing", "Export to spreadsheet requested", "Dark mode praised by reviewers"]),
    ("Security Audit Findings", ["Rotate the staging credentials", "Enable disk encryption everywhere", "Patch the vulnerable image parser"]),
    ("Team Offsite Agenda", ["Kayaking on Thursday morning", "Workshop on estimation", "Dinner at the harbour restaurant"]),
    ("Next Steps", ["Circulate the meeting notes", "Schedule the follow-up review", "Archive the old dashboards"]),
]


def render_slide(title, bullets, n):
    im = Image.new("RGB", (W, H), (248, 248, 250))
    d = ImageDraw.Draw(im)
    d.rectangle([0, 0, W, 150], fill=(35, 60, 120))
    d.text((90, 40), title, font=font(F_SANS, 68), fill=(255, 255, 255))
    for j, b in enumerate(bullets):
        d.ellipse([110, 300 + j * 150, 130, 320 + j * 150], fill=(35, 60, 120))
        d.text((160, 280 + j * 150), b, font=font(F_SANS, 48), fill=(30, 30, 30))
    d.text((W - 200, H - 60), f"Slide {n} of {len(SLIDES)}", font=font(F_SANS, 24), fill=(120, 120, 120))
    return im


def make_slideshow():
    """6 slides x 10 s, 1 s crossfade between them = 60 s."""
    per, fade = 10.0, 1.0
    imgs = [render_slide(t, b, i + 1) for i, (t, b) in enumerate(SLIDES)]
    raw = [im.tobytes() for im in imgs]
    p = encoder(OUT / "slideshow.mp4")
    nper, nfade = int(per * FPS), int(fade * FPS)
    for i in range(len(imgs)):
        for k in range(nper):
            if i > 0 and k < nfade:  # crossfade in from previous slide
                p.stdin.write(Image.blend(imgs[i - 1], imgs[i], (k + 1) / nfade).tobytes())
            else:
                p.stdin.write(raw[i])
    p.stdin.close(); p.wait()
    gt = []
    for i, (t, bl) in enumerate(SLIDES):
        for s in [t, *bl]:
            gt.append({"text": s, "t_start": i * per, "t_end": (i + 1) * per})
    return gt


# ------------------------------------------------------------------------ 3. screenrec
CODE = [
    "import sqlite3",
    "from pathlib import Path",
    "",
    "def build_index(root: Path) -> int:",
    "    conn = sqlite3.connect('sift.db')",
    "    conn.execute('CREATE VIRTUAL TABLE docs USING fts5(body)')",
    "    count = 0",
    "    for path in root.rglob('*.txt'):",
    "        body = path.read_text(errors='ignore')",
    "        conn.execute('INSERT INTO docs VALUES (?)', (body,))",
    "        count += 1",
    "    conn.commit()",
    "    return count",
    "",
    "def search(query: str, limit: int = 20):",
    "    sql = 'SELECT rowid, snippet(docs, 0) FROM docs WHERE docs MATCH ?'",
    "    return conn.execute(sql, (query,)).fetchmany(limit)",
    "",
    "if __name__ == '__main__':",
    "    print(build_index(Path.home() / 'Documents'))",
]
TERM = [
    (30.0, "$ python indexer.py"),
    (33.0, "indexed 18342 files in 41.7 seconds"),
    (36.0, "$ git commit -m 'add fts5 indexer'"),
    (39.0, "[main 9f3c2ab] add fts5 indexer"),
    (48.0, "$ pytest -q tests/test_search.py"),
    (52.0, "17 passed, 2 skipped in 0.84s"),
]
TOAST = (42.0, 45.0, "Backup completed: 2.4 GB uploaded to vault")  # short-lived small text


def make_screenrec():
    """Editor + terminal, 13-14 px text, a line typed char-by-char every 1.5 s, moving mouse, blinking caret,
    a 3 s notification toast. 60 s, GOP 300 (10 s) like a real screen recording."""
    fm, fui = font(F_MONO, 14), font(F_UI, 13)
    TYPE = 1.0                                         # each line is typed char-by-char over 1 s
    line_t = [i * 1.5 + TYPE for i in range(len(CODE))]  # line i fully visible from line_t[i]
    cache = {}

    def base(n_code, partial, n_term, toast):
        key = (n_code, partial, n_term, toast)
        if key in cache:
            return cache[key]
        im = Image.new("RGB", (W, H), (30, 31, 34))
        d = ImageDraw.Draw(im)
        d.rectangle([0, 0, W, 28], fill=(50, 52, 56))
        d.text((12, 6), "indexer.py - sift - Visual Studio Code", font=fui, fill=(200, 200, 200))
        d.rectangle([0, 28, 260, H], fill=(37, 38, 42))
        for j, name in enumerate(["EXPLORER", "  sift/", "    indexer.py", "    search.py", "    README.md", "  tests/", "    test_search.py"]):
            d.text((14, 44 + j * 22), name, font=fui, fill=(170, 175, 185))
        for j in range(n_code):
            d.text((276, 44 + j * 22), f"{j + 1:>3}", font=fm, fill=(110, 115, 125))
            d.text((320, 44 + j * 22), CODE[j], font=fm, fill=(212, 212, 212))
        if partial:  # the line currently being typed
            j = n_code
            d.text((276, 44 + j * 22), f"{j + 1:>3}", font=fm, fill=(110, 115, 125))
            d.text((320, 44 + j * 22), partial, font=fm, fill=(212, 212, 212))
        d.rectangle([260, 720, W, 722], fill=(60, 62, 66))
        d.text((276, 730), "TERMINAL", font=fui, fill=(170, 175, 185))
        for j in range(n_term):
            d.text((276, 760 + j * 22), TERM[j][1], font=fm, fill=(180, 220, 180))
        if toast:
            d.rounded_rectangle([W - 440, 60, W - 20, 120], radius=8, fill=(60, 64, 72))
            d.text((W - 424, 82), TOAST[2], font=fui, fill=(235, 235, 235))
        d.rectangle([0, H - 24, W, H], fill=(0, 100, 180))
        d.text((12, H - 20), "main    Python 3.10.13    UTF-8    Ln 12, Col 5", font=fui, fill=(255, 255, 255))
        cache.clear()
        cache[key] = im
        return im

    p = encoder(OUT / "screenrec.mp4", gop=300, crf=18)
    total = 60 * FPS
    for fi in range(total):
        t = fi / FPS
        n_code = sum(1 for lt in line_t if lt <= t)
        n_term = sum(1 for tt, _ in TERM if tt <= t)
        toast = TOAST[0] <= t < TOAST[1]
        partial = ""
        if n_code < len(CODE):
            frac = (t - (line_t[n_code] - TYPE)) / TYPE
            if frac > 0:
                partial = CODE[n_code][: int(len(CODE[n_code]) * frac)]
        im = base(n_code, partial, n_term, toast).copy()
        d = ImageDraw.Draw(im)
        if int(t * 2) % 2 == 0:  # blinking caret at end of the line being typed
            j = n_code if partial else max(n_code - 1, 0)
            x = 320 + d.textlength(partial or (CODE[j] if n_code else ""), font=fm)
            d.rectangle([x + 1, 44 + j * 22, x + 2, 60 + j * 22], fill=(220, 220, 220))
        mx = 900 + 500 * math.sin(t / 3.0); my = 400 + 250 * math.cos(t / 4.0)  # mouse pointer
        d.polygon([(mx, my), (mx, my + 16), (mx + 11, my + 11)], fill=(255, 255, 255), outline=(0, 0, 0))
        p.stdin.write(im.tobytes())
    p.stdin.close(); p.wait()

    gt = [{"text": c.strip(), "t_start": line_t[i], "t_end": 60.0} for i, c in enumerate(CODE) if c.strip()]
    gt += [{"text": s, "t_start": tt, "t_end": 60.0} for tt, s in TERM]
    gt.append({"text": TOAST[2], "t_start": TOAST[0], "t_end": TOAST[1]})
    return gt


# ----------------------------------------------------------------------------- 4. talk
CAPTIONS = [
    (2.0, 10.0, "Dr. Amara Okafor", "Marine Biologist, Reef Institute"),
    (14.0, 22.0, "Coral bleaching 2019-2024", "Sea surface temperature anomaly"),
    (26.0, 34.0, "Field station: Heron Island", "Latitude 23.44 S"),
    (38.0, 39.5, "BREAKING: funding approved", ""),  # 1.5 s flash
    (44.0, 56.0, "Subscribe for weekly dives", "www.reef-institute.example"),
]
SPEECH = ("Coral reefs support a quarter of all marine species. "
          "Over the last five years our team measured bleaching events at Heron Island. "
          "The results suggest that shading experiments can reduce heat stress significantly.")


def srt_time(t):
    h, r = divmod(t, 3600); m, s = divmod(r, 60)
    return f"{int(h):02d}:{int(m):02d}:{int(s):02d},{int(round((s % 1) * 1000)):03d}"


def make_talk():
    """Camera-like moving, noisy background (high bitrate) + lower-third captions +
    `say` narration (AAC) + embedded subtitle track (mov_text). 60 s."""
    ov_dir = OUT / "_overlays"; ov_dir.mkdir(exist_ok=True)
    inputs, chains, last = [], [], "[bg]"
    for i, (a, b, l1, l2) in enumerate(CAPTIONS):
        im = Image.new("RGBA", (W, H), (0, 0, 0, 0))
        d = ImageDraw.Draw(im)
        d.rectangle([80, 820, 1100, 980], fill=(10, 10, 10, 190))
        d.text((110, 835), l1, font=font(F_SANS, 54), fill=(255, 255, 255, 255))
        if l2:
            d.text((110, 915), l2, font=font(F_SANS, 34), fill=(230, 230, 230, 255))
        fp = ov_dir / f"cap{i}.png"; im.save(fp)
        inputs += ["-i", str(fp)]
        chains.append(f"{last}[{i + 1}:v]overlay=enable='between(t,{a},{b})'[v{i}]")
        last = f"[v{i}]"

    aiff, srt = OUT / "_speech.aiff", OUT / "_talk.srt"
    subprocess.run(["say", "-v", "Daniel", "-o", str(aiff), SPEECH], check=True)
    subs = [(1.0, 5.0, "Coral reefs support a quarter of all marine species."),
            (5.5, 11.0, "Over the last five years our team measured bleaching events at Heron Island."),
            (11.5, 17.0, "The results suggest that shading experiments can reduce heat stress significantly.")]
    srt.write_text("".join(f"{i + 1}\n{srt_time(a)} --> {srt_time(b)}\n{s}\n\n" for i, (a, b, s) in enumerate(subs)))

    n = len(CAPTIONS)
    fc = (f"[0:v]noise=alls=12:allf=t,format=yuv420p[bg];" + ";".join(chains))
    cmd = [FFMPEG, "-hide_banner", "-loglevel", "error", "-y",
           "-f", "lavfi", "-i", f"mandelbrot=s={W}x{H}:r={FPS}:end_scale=0.05",
           *inputs, "-i", str(aiff), "-i", str(srt),
           "-filter_complex", fc, "-map", last, "-map", f"{n + 1}:a", "-map", f"{n + 2}:s",
           "-t", "60", "-c:v", "libx264", "-preset", "veryfast", "-b:v", "8M", "-pix_fmt", "yuv420p",
           "-c:a", "aac", "-b:a", "128k", "-c:s", "mov_text", "-metadata:s:s:0", "language=eng",
           "-metadata", "creation_time=2025-06-14T09:30:00Z", "-metadata", "title=Reef talk",
           str(OUT / "talk.mp4")]
    subprocess.run(cmd, check=True)
    gt = []
    for a, b, l1, l2 in CAPTIONS:
        gt.append({"text": l1, "t_start": a, "t_end": b})
        if l2:
            gt.append({"text": l2, "t_start": a, "t_end": b})
    return gt


# -------------------------------------------------------------------- 5. motion, no text
def make_motion():
    """testsrc2: constant motion AND a burned-in timecode/frame counter that changes every
    frame. Worst case for dedupe: every frame differs and OCR text differs every time."""
    subprocess.run([FFMPEG, "-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i",
                    f"testsrc2=s={W}x{H}:r={FPS}", "-t", "30", "-c:v", "libx264", "-preset", "veryfast",
                    "-crf", "20", "-pix_fmt", "yuv420p", str(OUT / "motion.mp4")], check=True)
    return []


# ------------------------------------------------------------------- 5b. burned-in clock
def make_clock():
    """720p, 20 s: a fixed caption + a burned-in timecode that changes EVERY frame and a
    percentage counter. Tests that volatile digits do not explode into one segment per sample."""
    w, h = 1280, 720
    p = encoder(OUT / "clock.mp4", w=w, h=h)
    f1, f2 = font(F_SANS, 56), font(F_MONO, 40)
    for fi in range(20 * FPS):
        t = fi / FPS
        im = Image.new("RGB", (w, h), (25, 25, 30))
        d = ImageDraw.Draw(im)
        d.text((80, 300), "Camera 2 - Loading Dock", font=f1, fill=(240, 240, 240))
        d.text((80, 60), f"REC 00:00:{int(t):02d}:{fi % FPS:02d}", font=f2, fill=(255, 80, 80))
        d.text((80, 600), f"Upload {int(t * 5)}% complete", font=f2, fill=(200, 200, 200))
        p.stdin.write(im.tobytes())
    p.stdin.close(); p.wait()
    return [{"text": "Camera 2 - Loading Dock", "t_start": 0.0, "t_end": 20.0}]


# -------------------------------------------------------------------- 6. odd containers
def make_containers():
    """Re-wrap the first 15 s of titles.mp4 (3 cards) at 720p into odd containers/codecs."""
    src, sp, srt = OUT / "titles.mp4", OUT / "_speech.aiff", OUT / "_talk.srt"
    base = [FFMPEG, "-hide_banner", "-loglevel", "error", "-y", "-t", "15", "-i", str(src), "-t", "15", "-i", str(sp)]
    vf = ["-vf", "scale=1280:720"]
    jobs = {
        "c_h264_aac.mov": [*vf, "-map", "0:v", "-map", "1:a", "-c:v", "libx264", "-preset", "veryfast", "-c:a", "aac",
                           "-metadata", "creation_time=2024-02-29T12:00:00Z",
                           "-metadata", "com.apple.quicktime.creationdate=2024-02-29T13:00:00+0100"],
        "c_hevc_srt.mkv": ["-i", str(srt), *vf, "-map", "0:v", "-map", "1:a", "-map", "2:s", "-c:v", "libx265", "-preset", "ultrafast",
                           "-x265-params", "log-level=error", "-c:a", "libopus", "-c:s", "srt",
                           "-metadata:s:s:0", "language=eng", "-metadata:s:s:0", "title=English"],
        "c_vp9_opus.webm": [*vf, "-map", "0:v", "-map", "1:a", "-c:v", "libvpx-vp9", "-deadline", "realtime", "-cpu-used", "8",
                            "-b:v", "1M", "-c:a", "libopus"],
        "c_mpeg4_mp3.avi": [*vf, "-map", "0:v", "-map", "1:a", "-c:v", "mpeg4", "-q:v", "4", "-c:a", "libmp3lame"],
        "c_anim.gif": ["-vf", "fps=10,scale=640:360", "-map", "0:v"],
        "c_av1.mp4": [*vf, "-map", "0:v", "-c:v", "libsvtav1", "-preset", "12", "-svtav1-params", "lp=4"],
    }
    for name, args in jobs.items():
        r = subprocess.run([*base, *args, str(OUT / name)], capture_output=True, text=True)
        print("  ", name, "ok" if r.returncode == 0 else "FAILED: " + r.stderr.strip()[-300:])
    # phone-style portrait clip: pixels stored 720x1280 sideways + a 90 degree display matrix
    tmp = OUT / "_rot_src.mp4"
    subprocess.run([FFMPEG, "-hide_banner", "-loglevel", "error", "-y", "-t", "15", "-i", str(src), "-vf",
                    "scale=1280:720,transpose=1", "-c:v", "libx264", "-preset", "veryfast", str(tmp)], check=True)
    r = subprocess.run([FFMPEG, "-hide_banner", "-loglevel", "error", "-y", "-display_rotation", "-90", "-i", str(tmp),
                        "-c", "copy", str(OUT / "c_rotated.mp4")], capture_output=True, text=True)
    print("  ", "c_rotated.mp4", "ok" if r.returncode == 0 else "FAILED: " + r.stderr.strip()[-300:])
    tmp.unlink(missing_ok=True)
    (OUT / "c_audio_only.m4a").unlink(missing_ok=True)
    subprocess.run([FFMPEG, "-hide_banner", "-loglevel", "error", "-y", "-i", str(sp), "-c:a", "aac", str(OUT / "c_audio_only.m4a")])
    (OUT / "c_garbage.mp4").write_bytes(os.urandom(50_000))  # corrupt file: must fail cleanly
    cards = ["QUARTERLY REVENUE REPORT", "Welcome to Lisbon", "Chapter 3: Photosynthesis"]
    return [{"text": c, "t_start": i * 5.0, "t_end": (i + 1) * 5.0} for i, c in enumerate(cards)]


if __name__ == "__main__":
    which = set(sys.argv[1:])
    gt_path = OUT / "ground_truth.json"
    gt = json.loads(gt_path.read_text()) if gt_path.exists() else {}
    steps = [("titles", make_titles, ["titles.mp4"]), ("slideshow", make_slideshow, ["slideshow.mp4"]),
             ("screenrec", make_screenrec, ["screenrec.mp4"]), ("talk", make_talk, ["talk.mp4"]),
             ("motion", make_motion, ["motion.mp4"]), ("clock", make_clock, ["clock.mp4"])]
    for name, fn, files in steps:
        if which and name not in which:
            continue
        print("making", name, flush=True)
        g = fn()
        for f in files:
            gt[f] = g
    if not which or "containers" in which:
        print("making containers", flush=True)
        g = make_containers()
        for f in ["c_h264_aac.mov", "c_hevc_srt.mkv", "c_vp9_opus.webm", "c_mpeg4_mp3.avi", "c_anim.gif", "c_av1.mp4", "c_rotated.mp4"]:
            gt[f] = g
    gt_path.write_text(json.dumps(gt, indent=1))
    for f in sorted(OUT.iterdir()):
        if f.is_file():
            print(f"{f.stat().st_size / 1e6:8.2f} MB  {f.name}")
