"""PP-OCRv5 (what Sift uses) against Windows' own text reader (Windows.Media.Ocr) on the same pictures: docs/WINDOWS-APP.md §6.

    python tests/win/ocr_compare.py [folder with the fixtures]      prints a table; words found of words shown
"""
from __future__ import annotations

import io
import json
import re
import subprocess
import sys
import tempfile
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "mac"))
PS = r'''
param($list)
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$null = [Windows.Storage.StorageFile,Windows.Storage,ContentType=WindowsRuntime]
$null = [Windows.Media.Ocr.OcrEngine,Windows.Foundation,ContentType=WindowsRuntime]
$null = [Windows.Graphics.Imaging.BitmapDecoder,Windows.Graphics,ContentType=WindowsRuntime]
$as = ([System.WindowsRuntimeSystemExtensions].GetMethods() | ? { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1' })[0]
function Await($op, $type) { $t = $as.MakeGenericMethod($type).Invoke($null, @($op)); $null = $t.Wait(-1); $t.Result }
$engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
$out = @{ language = $engine.RecognizerLanguage.LanguageTag; languages = @([Windows.Media.Ocr.OcrEngine]::AvailableRecognizerLanguages | % LanguageTag); max = [Windows.Media.Ocr.OcrEngine]::MaxImageDimension; results = @{} }
foreach ($p in Get-Content -Encoding UTF8 $list) {
  $f = Await ([Windows.Storage.StorageFile]::GetFileFromPathAsync($p)) ([Windows.Storage.StorageFile])
  $s = Await ($f.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])
  $d = Await ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($s)) ([Windows.Graphics.Imaging.BitmapDecoder])
  $b = Await ($d.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
  $w = [Diagnostics.Stopwatch]::StartNew()
  try { $r = Await ($engine.RecognizeAsync($b)) ([Windows.Media.Ocr.OcrResult]); $text = $r.Text } catch { $text = '' }
  $out.results[$p] = @{ text = $text; ms = $w.ElapsedMilliseconds }
}
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$out | ConvertTo-Json -Depth 5
'''


def words(s: str) -> list[str]:
    return re.findall(r"\w{2,}", s.lower())


def samples(fx: Path, tmp: Path) -> list[tuple[str, Path, str]]:
    """(name, png, the words on it)"""
    from PIL import Image, ImageDraw, ImageEnhance, ImageFilter, ImageFont
    from sift.formats import media_meta
    media_meta.register_heif()
    font = lambda n, f="arial.ttf": ImageFont.truetype(f"C:/Windows/Fonts/{f}", n)  # noqa: E731
    out = []

    def add(name: str, im: "Image.Image", text: str) -> None:
        p = tmp / f"{len(out):02d}.png"
        im.convert("RGB").save(p)
        out.append((name, p, text))
    for rel, text in (("photos/IMG_4821.jpg", "WiFi Password lighthouse4821 Network Harbour 5G"),
                      ("photos/IMG_5520.heic", "Harbour ferry timetable Departures 08 00 10 30 13 15"),
                      ("Screenshots/Screenshot 2024-05-01 at 10.00.00.png", "Quota exceeded for project pelican Your storage limit was reached at 09 58"),
                      ("Screenshots/Screenshot 2024-07-09 at 16.42.10.png", "Inbox Builds Deployments Settings Build failed missing semicolon in checkout js line 214 Pipeline 1182 stopped after minutes")):
        with Image.open(fx / rel) as im:
            add(rel.rsplit("/", 1)[1], im, text)
    lines = ["Invoice 20417 for the harbour office", "Payment due within thirty days", "Contact: maria@example.org", "Total 1,284.50 EUR"]

    def page(size: int, color: str = "black", back: str = "white", w: int = 1400, h: int = 700, face: str = "arial.ttf", text: list = lines) -> "Image.Image":
        im = Image.new("RGB", (w, h), back)
        for i, line in enumerate(text):
            ImageDraw.Draw(im).text((90, 80 + i * int(size * 2.1)), line, font=font(size, face), fill=color)
        return im
    text = " ".join(lines)
    add("plain page", page(44), text)
    add("tilted 12 degrees", page(44).rotate(12, expand=True, fillcolor="white", resample=Image.BICUBIC), text)
    add("tilted 30 degrees", page(44).rotate(30, expand=True, fillcolor="white", resample=Image.BICUBIC), text)
    add("on its side", page(44).rotate(90, expand=True), text)
    add("upside down", page(44).rotate(180), text)
    add("dark and noisy", ImageEnhance.Brightness(ImageEnhance.Contrast(page(44, "#555", "#999")).enhance(0.6)).enhance(0.35).filter(ImageFilter.GaussianBlur(1.2)), text)
    add("white on a colour", page(44, "white", "#d9822b"), text)
    add("13 px letters", page(13, w=3600, h=2000), text)
    add("handwriting font", page(48, face="segoesc.ttf"), text)
    de = ["Prüfungsgebühr überwiesen", "Straße gesperrt bis März", "Größe und Gewicht ändern"]
    pl = ["Zażółć gęślą jaźń", "Świadectwo ukończenia szkoły", "Płatność przyjęta dziś"]
    add("German", page(44, text=de), " ".join(de))
    add("Polish", page(44, text=pl), " ".join(pl))
    return out


def main() -> int:
    fx = Path(sys.argv[1]) if len(sys.argv) > 1 else ROOT / "tests/_generated/fixtures"
    from sift.win import vision
    with tempfile.TemporaryDirectory() as t:
        tmp = Path(t)
        rows = samples(fx, tmp)
        (tmp / "list.txt").write_text("\n".join(str(p) for _, p, _ in rows), "utf-8")
        (tmp / "ocr.ps1").write_text(PS, "utf-8-sig")
        r = subprocess.run([r"C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File",
                            str(tmp / "ocr.ps1"), str(tmp / "list.txt")], capture_output=True, timeout=300)
        try:
            theirs = json.loads(r.stdout.decode("utf-8", "replace"))
        except ValueError:
            print("Windows.Media.Ocr did not run:", r.stderr.decode("utf-8", "replace")[-1500:])
            theirs = {"results": {}}
        print("Windows.Media.Ocr:", {k: v for k, v in theirs.items() if k != "results"})
        vision.ocr(vision.load_image(str(rows[0][1])))                       # load the model first
        print(f"{'picture':42} {'Sift':>14} {'Windows':>14}")
        total = [0, 0, 0]
        for name, p, text in rows:
            want = words(text)
            t0 = time.perf_counter()
            mine = words(vision.ocr(vision.load_image(str(p)))["text"])
            ms = (time.perf_counter() - t0) * 1000
            w = theirs["results"].get(str(p)) or {"text": "", "ms": 0}
            a, b = (sum(x in set(got) for x in want) for got in (mine, words(w["text"])))
            total = [total[0] + a, total[1] + b, total[2] + len(want)]
            print(f"{name[:42]:42} {a:3}/{len(want):<3}{ms:5.0f} ms {b:3}/{len(want):<3}{w['ms']:5.0f} ms")
        print(f"{'words read':42} {total[0]:3}/{total[2]:<3}         {total[1]:3}/{total[2]:<3}")
    return 0


if __name__ == "__main__":
    sys.stdout = io.TextIOWrapper(sys.stdout.buffer, "utf-8")
    sys.exit(main())
