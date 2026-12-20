#!/usr/bin/env python3
"""Generate test videos (native ffmpeg) + ground truth for the text-in-video part of the spike.

site/fixtures/video/
  slides.mp4   1920x1080 60 s 30 fps H.264+AAC: 10 slides x 6 s, plus an always-moving "webcam" box (frames never identical)
  screen.mp4   1920x1080 60 s 30 fps H.264: screen recording with SMALL text: an editor gaining one line every 2 s (30 s),
               then 5 "browser pages" x 6 s; a moving cursor block
  truth.json   {"slides.mp4": [{t_start, t_end, text}], ...}   one entry per on-screen line
  codecs/      5 s 640x360 clips in many container/codec combinations (what can the browser decode?)
ffmpeg here has no drawtext filter, so all text is rendered with PIL and frames are assembled with the concat demuxer.
"""
import json, os, subprocess, sys, shutil, tempfile
from PIL import Image, ImageDraw, ImageFont

OUT = sys.argv[1]; FF = "/opt/homebrew/bin/ffmpeg"
os.makedirs(OUT + "/codecs", exist_ok=True)
F = "/System/Library/Fonts/"
font = lambda n, s: ImageFont.truetype(F + n, s)
tmp = tempfile.mkdtemp(prefix="vid", dir=os.path.dirname(os.path.abspath(OUT)))
truth = {}

def run(args):
    subprocess.run([FF, "-hide_banner", "-loglevel", "error", "-y"] + args, check=True)

def concat(states, name):   # states: [(png_path, seconds)]
    p = f"{tmp}/{name}.txt"
    with open(p, "w") as f:
        for png, dur in states: f.write(f"file '{png}'\nduration {dur}\n")
        f.write(f"file '{states[-1][0]}'\n")
    return p

# ---------------- slides ----------------
SLIDES = [
 ("Project Kestrel Kickoff", ["Launch window opens 14 September", "Budget approved: 240,000 euros", "Team of nine engineers"]),
 ("Customer Research Findings", ["Interviewed 37 small bakeries", "Invoices are still printed on paper", "Top request: offline mode"]),
 ("Architecture Overview", ["SQLite database with full text search", "Background indexing in web workers", "No data leaves the device"]),
 ("Milestone Timeline", ["Alpha release on 3 October", "Public beta in early December", "Version 1.0 ships in February"]),
 ("Performance Benchmarks", ["Cold start under 800 milliseconds", "Indexes 5,000 documents per minute", "Memory ceiling of 512 megabytes"]),
 ("Security and Privacy", ["Encryption keys stay in the keychain", "Zero third party analytics", "Independent audit by Halvorsen Labs"]),
 ("Pricing Proposal", ["Free tier for personal libraries", "Studio plan at 12 dollars monthly", "Lifetime licence for 199 dollars"]),
 ("Known Risks", ["Whisper model download is 75 megabytes", "Safari lacks folder access", "Battery drain on older laptops"]),
 ("Hiring Plan", ["One designer starting in November", "Two contractors for localisation", "Summer internship programme"]),
 ("Questions and Next Steps", ["Send feedback to the planning channel", "Review meeting every Thursday", "Thank you for listening"]),
]
gt = []; states = []
for i, (title, bullets) in enumerate(SLIDES):
    im = Image.new("RGB", (1920, 1080), (250, 248, 242)); d = ImageDraw.Draw(im)
    d.rectangle([0, 0, 1920, 16], fill=(210, 90, 40))
    d.text((140, 150), title, font=font("HelveticaNeue.ttc", 84), fill=(25, 25, 30))
    for j, b in enumerate(bullets):
        d.ellipse([150, 392 + j * 130, 174, 416 + j * 130], fill=(210, 90, 40))
        d.text((210, 370 + j * 130), b, font=font("HelveticaNeue.ttc", 54), fill=(50, 50, 58))
    foot = f"Slide {i+1} of 10"
    d.text((140, 990), foot, font=font("HelveticaNeue.ttc", 28), fill=(120, 120, 128))
    png = f"{tmp}/slide{i}.png"; im.save(png); states.append((png, 6))
    for line in [title] + bullets + [foot]: gt.append({"t_start": i * 6, "t_end": i * 6 + 6, "text": line})
truth["slides.mp4"] = gt
# animated 320x180 test pattern bottom-right = "speaker webcam"; sine tone as audio track
run(["-f", "concat", "-safe", "0", "-i", concat(states, "slides"), "-f", "lavfi", "-i", "testsrc2=s=320x180:r=30:d=60",
     "-f", "lavfi", "-i", "sine=frequency=220:duration=60",
     "-filter_complex", "[0:v]fps=30,format=yuv420p[b];[b][1:v]overlay=W-w-40:H-h-40[v]", "-map", "[v]", "-map", "2:a",
     "-t", "60", "-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "96k",
     "-movflags", "+faststart", f"{OUT}/slides.mp4"])

# ---------------- screen recording with small text ----------------
CODE = [
 "import sqlite3, hashlib, pathlib", "", "def fingerprint(path: pathlib.Path) -> str:",
 "    digest = hashlib.sha256()", "    with path.open('rb') as handle:",
 "        for chunk in iter(lambda: handle.read(65536), b''):", "            digest.update(chunk)",
 "    return digest.hexdigest()", "", "def index_folder(root, database='catalog.db'):",
 "    conn = sqlite3.connect(database)", "    conn.execute('CREATE VIRTUAL TABLE IF NOT EXISTS docs USING fts5(name, body)')",
 "    for item in pathlib.Path(root).rglob('*.txt'):", "        conn.execute('INSERT INTO docs VALUES (?, ?)', (item.name, item.read_text()))",
 "    conn.commit()", "    return conn.total_changes",
]
PAGES = [
 ("Ferry timetable changes from Monday", ["The 07:15 departure from Port Ellery is withdrawn until further notice.", "A replacement coach leaves the terminal car park at 07:40.", "Season tickets remain valid on the replacement service.", "Enquiries: 0161 555 0142 or timetable@harbourlink.example"]),
 ("Recipe: slow roasted tomato soup", ["Halve 900 grams of plum tomatoes and roast for 45 minutes.", "Add two cloves of garlic, smoked paprika and a pinch of sugar.", "Blend with 500 millilitres of vegetable stock until smooth.", "Serve with toasted sourdough and a spoon of yoghurt."]),
 ("Order confirmation #A-48213", ["Mechanical keyboard, brown switches, quantity 1, 89.00", "USB-C docking station, quantity 2, 134.50", "Shipping to 27 Larkspur Avenue, Bristol", "Estimated delivery Wednesday 19 June"]),
 ("Release notes version 4.2.1", ["Fixed a crash when importing calendars with recurring events.", "Search now understands quoted phrases and wildcards.", "Reduced memory usage while generating thumbnails.", "Updated translations for Norwegian and Portuguese."]),
 ("Lab results summary", ["Haemoglobin 14.1 g/dL within the reference range.", "Cholesterol 5.3 mmol/L slightly above target.", "Vitamin D 62 nmol/L adequate.", "Follow up appointment in twelve weeks."]),
]
gt = []; states = []
mono = font("Menlo.ttc", 15); ui = font("SFNS.ttf", 13)
visible = [c for c in CODE]
for s in range(15):          # 0..30 s: editor, one more line every 2 s
    im = Image.new("RGB", (1920, 1080), (40, 44, 52)); d = ImageDraw.Draw(im)
    d.rectangle([0, 0, 1920, 30], fill=(33, 37, 43)); d.text((16, 8), "indexer.py - catalog - Editor", font=ui, fill=(170, 176, 190))
    d.rectangle([0, 1056, 1920, 1080], fill=(33, 37, 43)); d.text((16, 1061), "Python 3.10  UTF-8  LF  Ln %d, Col 1" % (s + 2), font=ui, fill=(150, 156, 170))
    for k in range(s + 2):
        d.text((24, 50 + k * 22), f"{k+1:>3}", font=mono, fill=(92, 99, 112))
        d.text((70, 50 + k * 22), CODE[k], font=mono, fill=(171, 178, 191))
    png = f"{tmp}/ed{s}.png"; im.save(png); states.append((png, 2))
for k in range(16):
    if CODE[k]: gt.append({"t_start": max(0, (k - 1) * 2), "t_end": 30, "text": CODE[k]})
gt.append({"t_start": 0, "t_end": 30, "text": "indexer.py - catalog - Editor"})
for i, (head, lines) in enumerate(PAGES):   # 30..60 s: browser pages, 6 s each
    im = Image.new("RGB", (1920, 1080), (255, 255, 255)); d = ImageDraw.Draw(im)
    d.rectangle([0, 0, 1920, 72], fill=(240, 241, 244)); d.rounded_rectangle([220, 18, 1500, 54], 18, fill="white")
    url = f"https://intranet.example/notices/{i+1}"
    d.text((240, 28), url, font=ui, fill=(70, 70, 76))
    d.text((360, 150), head, font=font("Supplemental/Georgia Bold.ttf", 30), fill=(20, 20, 24))
    for j, ln in enumerate(lines): d.text((360, 220 + j * 30), ln, font=font("Supplemental/Georgia.ttf", 16), fill=(40, 40, 46))
    png = f"{tmp}/pg{i}.png"; im.save(png); states.append((png, 6))
    for line in [head] + lines + [url]: gt.append({"t_start": 30 + i * 6, "t_end": 36 + i * 6, "text": line})
truth["screen.mp4"] = gt
# moving 10x16 cursor block so that consecutive frames are never bit-identical
run(["-f", "concat", "-safe", "0", "-i", concat(states, "screen"), "-f", "lavfi", "-i", "color=c=0x4d9de0:s=10x16:r=30:d=60",
     "-filter_complex", "[0:v]fps=30,format=yuv420p[b];[b][1:v]overlay=x='900+500*sin(t)':y='700+200*cos(t*1.3)'[v]", "-map", "[v]",
     "-t", "60", "-c:v", "libx264", "-preset", "veryfast", "-crf", "22", "-pix_fmt", "yuv420p", "-movflags", "+faststart", f"{OUT}/screen.mp4"])

# ---------------- codec / container matrix (5 s, 640x360, big text that changes each second) ----------------
states = []
for s in range(5):
    im = Image.new("RGB", (640, 360), (18, 52, 86)); d = ImageDraw.Draw(im)
    d.text((40, 60), "CODEC SAMPLE", font=font("HelveticaNeue.ttc", 64), fill="white")
    d.text((40, 180), f"second {s} token Q{s*7+13}", font=font("HelveticaNeue.ttc", 48), fill=(255, 220, 120))
    png = f"{tmp}/c{s}.png"; im.save(png); states.append((png, 1))
src = concat(states, "codec"); base = ["-f", "concat", "-safe", "0", "-i", src, "-vf", "fps=30,format=yuv420p", "-t", "5"]
C = OUT + "/codecs/"
MATRIX = [
 ("h264.mp4",        ["-c:v", "libx264", "-preset", "veryfast"]),
 ("h264.mov",        ["-c:v", "libx264", "-preset", "veryfast"]),
 ("h264.mkv",        ["-c:v", "libx264", "-preset", "veryfast"]),
 ("h264.m4v",        ["-c:v", "libx264", "-preset", "veryfast"]),
 ("hevc_hvc1.mp4",   ["-c:v", "libx265", "-preset", "veryfast", "-tag:v", "hvc1", "-x265-params", "log-level=error"]),
 ("hevc_hvc1.mov",   ["-c:v", "libx265", "-preset", "veryfast", "-tag:v", "hvc1", "-x265-params", "log-level=error"]),
 ("hevc.mkv",        ["-c:v", "libx265", "-preset", "veryfast", "-x265-params", "log-level=error"]),
 ("vp9.webm",        ["-c:v", "libvpx-vp9", "-b:v", "0", "-crf", "34", "-deadline", "realtime", "-cpu-used", "8"]),
 ("vp8.webm",        ["-c:v", "libvpx", "-b:v", "600k", "-deadline", "realtime"]),
 ("vp9.mkv",         ["-c:v", "libvpx-vp9", "-b:v", "0", "-crf", "34", "-deadline", "realtime", "-cpu-used", "8"]),
 ("av1.mp4",         ["-c:v", "libsvtav1", "-preset", "10", "-svtav1-params", "lp=2"]),
 ("av1.webm",        ["-c:v", "libsvtav1", "-preset", "10", "-svtav1-params", "lp=2"]),
 ("mpeg4.avi",       ["-c:v", "mpeg4", "-q:v", "4"]),
 ("mpeg4.mp4",       ["-c:v", "mpeg4", "-q:v", "4"]),
 ("prores.mov",      ["-c:v", "prores_ks", "-profile:v", "1", "-pix_fmt", "yuv422p10le"]),
]
for name, enc in MATRIX:
    try: run(base[:-2] + enc + ["-t", "5", C + name])
    except Exception as e: print("FAILED", name, e)
# 10-bit HEVC like an iPhone HDR clip
try: run(base[:6] + ["-vf", "fps=30,format=yuv420p10le", "-c:v", "libx265", "-preset", "veryfast", "-tag:v", "hvc1", "-x265-params", "log-level=error", "-t", "5", C + "hevc10bit_hvc1.mov"])
except Exception as e: print("FAILED hevc10", e)

json.dump(truth, open(f"{OUT}/truth.json", "w"), indent=1)
shutil.rmtree(tmp)
for root, _, files in os.walk(OUT):
    for n in sorted(files): print(f"{os.path.getsize(os.path.join(root, n))/1e6:8.2f} MB  {os.path.relpath(os.path.join(root, n), OUT)}")
