"""Deep file type detection for the Mac meta/text stages (docs/SPEC.md §7.1, §6.7; owner P03).

    det = detect(path)            # -> Detected(kind, mime, ext, lang, encoding, subtype, container, ...)
    det.info()                    # -> sift.extractors.base.DetectInfo for the extractor registry

Lifted from docs/spikes/formats/sift_detect.py (102/102 samples, 36/36 routing cases) with two changes:
  * the extension table is site/app/shared/filetypes.json (`ext_kind`/`ext_mime`, through sift.core.filetypes)
    so kinds agree with the browser (decision 7), and
  * languages come from site/app/shared/languages.json through sift.core.lang (identical to the browser's
    lang.js) instead of the spike's sift_langs.py.

Order of evidence: directory/bundle -> magic bytes (`filetype` + own table) -> ZIP central directory / OLE2
streams -> text sniff (BOM, NUL, UTF-8, control bytes, chardet with a Western re-rank) + content signatures ->
language -> extension. Magic beats the extension when they disagree (`ext_mismatch=True`), except inside known
families (camera RAW are TIFF, m4a is MP4, .ai is PDF, generic zips with a specific extension ...).

Reads at most HEAD_BYTES through sift.fsutil (never follows symlinks, refuses iCloud placeholders), plus the zip
central directory / OLE directory and a 512-byte tail for .dmg. Never writes anything.
"""
from __future__ import annotations

import os
import stat as _stat
import struct
import zipfile
from dataclasses import asdict, dataclass, field
from typing import Optional

import filetype

from sift import fsutil
from sift.core import filetypes as _ft
from sift.core import lang as _lang
from sift.core import shared as _shared
from sift.errors import E_DATALESS, SiftError
from sift.words import say

HEAD_BYTES = 16384
TEXTUAL_KINDS = ("code", "data", "text")

# directory bundles ("packages") that Finder shows as one file; filetypes.json wins when it knows the extension
BUNDLE_KIND = {".app": "app", ".rtfd": "document", ".pages": "document", ".numbers": "spreadsheet",
               ".key": "presentation", ".photoslibrary": "other", ".xcodeproj": "code", ".xcworkspace": "code",
               ".playground": "code", ".framework": "app", ".bundle": "app", ".kext": "app", ".plugin": "app",
               ".pkg": "app", ".mpkg": "app", ".sparsebundle": "archive", ".band": "audio", ".logicx": "audio",
               ".fcpbundle": "video", ".imovielibrary": "video", ".tvlibrary": "video", ".musiclibrary": "audio",
               ".scriptd": "code", ".workflow": "code", ".download": "other", ".graffle": "design",
               ".sketch": "design", ".xcassets": "design", ".lproj": "data", ".dsym": "app", ".appex": "app",
               ".prefpane": "app", ".saver": "app", ".qlgenerator": "app", ".mdimporter": "app",
               ".docset": "document", ".epub": "ebook", ".textbundle": "text", ".notebook": "code",
               ".vmwarevm": "other", ".pvm": "other", ".utm": "other", ".theater": "other", ".nib": "data",
               ".storyboardc": "data", ".webarchive": "document"}

# (offset, bytes, mime, kind): signatures the `filetype` package does not know (spike-measured)
_SIGS = [
    (0, b"bplist00", "application/x-bplist", "data"),
    (0, b"\xcf\xfa\xed\xfe", "application/x-mach-binary", "app"), (0, b"\xce\xfa\xed\xfe", "application/x-mach-binary", "app"),
    (0, b"\xfe\xed\xfa\xcf", "application/x-mach-binary", "app"), (0, b"\xfe\xed\xfa\xce", "application/x-mach-binary", "app"),
    (0, b"\x7fELF", "application/x-executable", "app"),
    (0, b"\x00asm", "application/wasm", "app"),
    (0, b"dex\n", "application/x-dex", "app"),
    (0, b"!<arch>\n", "application/x-archive", "archive"),
    (0, b"\x28\xb5\x2f\xfd", "application/zstd", "archive"), (0, b"\x04\x22\x4d\x18", "application/x-lz4", "archive"),
    (0, b"xar!", "application/x-xar", "archive"),
    (0, b"\x1f\x9d", "application/x-compress", "archive"),
    (0, b"SQLite format 3\x00", "application/vnd.sqlite3", "data"),
    (0, b"PAR1", "application/vnd.apache.parquet", "data"), (0, b"ARROW1", "application/vnd.apache.arrow.file", "data"),
    (0, b"\x89HDF\r\n\x1a\n", "application/x-hdf5", "data"), (0, b"\x93NUMPY", "application/x-npy", "data"),
    (0, b"Obj\x01", "application/avro", "data"), (0, b"ORC", "application/x-orc", "data"),
    (0, b"%!PS", "application/postscript", "document"),
    (0, b"%PDF-", "application/pdf", "pdf"),
    (0, b"{\\rtf", "application/rtf", "document"),
    (0, b"8BPS", "image/vnd.adobe.photoshop", "design"),
    (0, b"fig-kiwi", "application/x-figma", "design"), (0, b"fig-jam", "application/x-figma", "design"),
    (0, b"gimp xcf", "image/x-xcf", "design"),
    (0, b"BLENDER", "application/x-blender", "design"),
    (0, b"\x06\x06\xed\xf5\xd8\x1d\x46\xe5\xbd\x31\xef\xe7\xfe\x74\xb7\x1d", "application/x-indesign", "design"),
    (0, b"AC10", "image/vnd.dwg", "design"),
    (0, b"glTF", "model/gltf-binary", "design"),
    (0, b"\xff\x0a", "image/jxl", "image"), (0, b"\x00\x00\x00\x0cJXL \r\n\x87\n", "image/jxl", "image"),
    (0, b"qoif", "image/qoi", "image"),
    (0, b"icns", "image/icns", "image"),
    (0, b"OggS", "audio/ogg", "audio"),
    (0, b"MThd", "audio/midi", "audio"),
    (0, b"caff", "audio/x-caf", "audio"),
    (0, b".snd", "audio/basic", "audio"),
    (0, b"wOFF", "font/woff", "font"), (0, b"wOF2", "font/woff2", "font"), (0, b"OTTO", "font/otf", "font"),
    (0, b"ttcf", "font/collection", "font"), (0, b"\x00\x01\x00\x00\x00", "font/ttf", "font"), (0, b"true", "font/ttf", "font"),
    (0, b"ITSF", "application/vnd.ms-htmlhelp", "ebook"),
    (60, b"BOOKMOBI", "application/x-mobipocket-ebook", "ebook"),
    (0, b"AT&TFORM", "image/vnd.djvu", "ebook"),
    (0, b"!BDN", "application/vnd.ms-outlook-pst", "email"),
    (0, b"Rar!\x1a\x07", "application/vnd.rar", "archive"),
    (0, b"MSCF", "application/vnd.ms-cab-compressed", "archive"),
    (0, b"\xed\xab\xee\xdb", "application/x-rpm", "archive"),
    (257, b"ustar", "application/x-tar", "archive"),
]
_OLE = b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1"

_MIME_PREFIX_KIND = (("image/", "image"), ("video/", "video"), ("audio/", "audio"), ("font/", "font"))
_MIME_KIND = {
    "application/pdf": "pdf", "application/epub+zip": "ebook", "application/rtf": "document",
    "application/msword": "document", "application/vnd.ms-excel": "spreadsheet",
    "application/vnd.ms-powerpoint": "presentation",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "document",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "spreadsheet",
    "application/vnd.openxmlformats-officedocument.presentationml.presentation": "presentation",
    "application/vnd.oasis.opendocument.text": "document", "application/vnd.oasis.opendocument.spreadsheet": "spreadsheet",
    "application/vnd.oasis.opendocument.presentation": "presentation", "application/vnd.oasis.opendocument.graphics": "design",
    "application/zip": "archive", "application/x-tar": "archive", "application/gzip": "archive",
    "application/x-bzip2": "archive", "application/x-xz": "archive", "application/x-7z-compressed": "archive",
    "application/x-rar-compressed": "archive", "application/vnd.rar": "archive", "application/x-unix-archive": "archive",
    "application/x-compress": "archive", "application/x-lzip": "archive", "application/vnd.ms-cab-compressed": "archive",
    "application/x-deb": "archive", "application/x-rpm": "archive", "application/zstd": "archive",
    "application/x-lz4": "archive", "application/x-msdownload": "app", "application/x-executable": "app",
    "application/x-mach-binary": "app", "application/wasm": "app", "application/x-shockwave-flash": "app",
    "application/java-archive": "archive", "application/x-sqlite3": "data", "application/vnd.sqlite3": "data",
    "application/x-nintendo-nes-rom": "app", "application/font-sfnt": "font", "application/font-woff": "font",
    "application/vnd.ms-fontobject": "font", "application/x-google-chrome-extension": "archive",
    "application/postscript": "document", "application/dicom": "image", "application/x-mobipocket-ebook": "ebook",
    "image/vnd.adobe.photoshop": "design",
}
_COMPRESSED = ("application/gzip", "application/x-bzip2", "application/x-xz", "application/zstd")


@dataclass
class Detected:
    path: str
    name: str
    ext: str                        # lower-case, no dot, compound aware ('tar.gz'); '' if none (files.ext form)
    size: int
    mtime: float
    kind: str                       # one of filetypes.json kinds
    mime: Optional[str]             # best mime guess (None when nothing is known)
    lang: Optional[str] = None      # files.lang id ('python'), textual kinds only
    language: Optional[str] = None  # Linguist display name ('Python')
    is_text: bool = False
    encoding: Optional[str] = None  # python codec name for text files
    container: Optional[str] = None  # 'zip' | 'ole' | 'bundle' | None
    subtype: Optional[str] = None   # docx xlsx pptx odt epub iwork jar doc xls ppt msg rtf pdf html eml ...
    magic_mime: Optional[str] = None
    ext_mismatch: bool = False
    source: str = ""                # bundle | magic | container | text | extension | unknown | special | error
    birthtime: Optional[float] = None
    notes: list = field(default_factory=list)

    def as_dict(self) -> dict:
        return asdict(self)

    def info(self):
        from sift.extractors.base import DetectInfo
        return DetectInfo(kind=self.kind, mime=self.mime, ext=self.ext, lang=self.lang, encoding=self.encoding,
                          size=self.size)


# ----------------------------------------------------------------------------- text sniffing / decoding
_BOMS = ((b"\xef\xbb\xbf", "utf-8-sig"), (b"\xff\xfe\x00\x00", "utf-32"), (b"\x00\x00\xfe\xff", "utf-32"),
         (b"\xff\xfe", "utf-16"), (b"\xfe\xff", "utf-16"))
_TEXT_CTRL = bytes(set(range(32)) - {9, 10, 13, 12, 27, 8})   # control bytes that do not occur in text


def _utf16_nobom(sample: bytes) -> Optional[str]:
    """ASCII-heavy UTF-16 without BOM: every other byte is NUL."""
    n = len(sample) & ~1
    if n < 8:
        return None
    even = sample[0:n:2].count(0)
    odd = sample[1:n:2].count(0)
    half = n // 2
    if odd > 0.6 * half and even < 0.1 * half:
        return "utf-16-le"
    if even > 0.6 * half and odd < 0.1 * half:
        return "utf-16-be"
    return None


# chardet / charset-normalizer confuse the Western single-byte code pages on short files (cp1252, latin-1 and
# mac_roman came back as cp1250 in the spike: "naïve" -> "naďve"), so those winners are re-ranked with a tiny
# plausibility score, ties going to the preferred legacy code page.
PREFERRED_LEGACY_ENCODING = "cp1252"
_RERANK = {"cp1250", "cp1252", "latin_1", "iso8859_1", "iso8859_2", "iso8859_15", "iso8859_16", "iso8859_3",
           "iso8859_4", "iso8859_10", "iso8859_14", "mac_roman", "mac_latin2", "mac_iceland", "cp437", "cp850",
           "cp858", "cp852", "hp_roman8"}


_SINGLE_BYTE_PREFIXES = ("cp125", "iso8859_", "koi8", "mac_", "cp86", "cp85", "cp437", "tis_620", "latin_1")


def _cp1252_punctuation_only(sample: bytes) -> bool:
    try:
        t = sample.decode("cp1252")
    except UnicodeDecodeError:
        return False
    return not any(ord(ch) >= 0x80 and ch.isalpha() for ch in t)


def _plausibility(text: str) -> float:
    """Higher is better: penalises what a wrong single-byte decode produces (symbols inside words, an upper-case
    accented letter right after a lower-case letter, C1 control characters)."""
    bad = 0.0
    prev = " "
    n = len(text)
    for i, ch in enumerate(text):
        o = ord(ch)
        if o >= 0x80:
            if o < 0xA0:
                bad += 2
            else:
                nxt = text[i + 1] if i + 1 < n else " "
                if ch.isalpha():
                    if (ch.isupper() or not ch.islower()) and prev.islower():
                        bad += 1
                    elif ch.isupper() and nxt.islower() and prev.isalpha() and prev.isupper() is False:
                        bad += 0.5
                elif prev.isalpha() and nxt.isalpha() and ch not in "\u2019\u2018\u00b7\u00ad":
                    bad += 1
                elif ch in "\u00a4\u00a6\u00a8\u00ac\u00af\u00b8\u00b9\u00b3\u00be\u00d7\u00f7\u02c7\u02d8\u02db\u02dd\u2021\u2030":
                    bad += 0.5
        prev = ch
    return -bad


def _pick_single_byte(sample: bytes, detected: str) -> str:
    cands: list[str] = []
    for enc in (PREFERRED_LEGACY_ENCODING, detected, "mac_roman", "cp1250"):
        if enc not in cands:
            cands.append(enc)
    best_enc, best_score = detected, None
    for enc in cands:
        try:
            score = _plausibility(sample.decode(enc))
        except (UnicodeDecodeError, LookupError):
            continue
        if best_score is None or score > best_score:     # strict >: earlier candidate wins ties
            best_enc, best_score = enc, score
    return best_enc


def _detect_legacy(sample: bytes) -> Optional[str]:
    """8-bit / multibyte legacy encodings -> normalised python codec name, or None."""
    import codecs
    enc = None
    try:
        import chardet
        enc = chardet.detect(sample).get("encoding")
    except Exception:
        enc = None
    if enc is None:
        try:
            from charset_normalizer import from_bytes
            best = from_bytes(sample).best()
            enc = best.encoding if best else None
        except Exception:
            enc = None
    if enc is None:
        return None
    try:
        return codecs.lookup(enc).name.replace("-", "_")
    except LookupError:
        return None


def sniff_text(sample: bytes) -> tuple[bool, Optional[str]]:
    """(is_text, encoding) from the head of a file."""
    if not sample:
        return True, "utf-8"
    for bom, enc in _BOMS:
        if sample.startswith(bom):
            return True, enc
    if b"\x00" in sample:
        enc = _utf16_nobom(sample)
        return (True, enc) if enc else (False, None)
    try:
        sample.decode("utf-8")
        return True, "utf-8"
    except UnicodeDecodeError as e:
        if e.start >= len(sample) - 4:       # multibyte char cut by the head boundary
            try:
                sample[:e.start].decode("utf-8")
                return True, "utf-8"
            except UnicodeDecodeError:
                pass
    ctrl = sum(sample.count(bytes([c])) for c in _TEXT_CTRL)
    if ctrl > max(2, len(sample) // 50):     # > 2% control bytes -> binary
        return False, None
    enc = _detect_legacy(sample[:65536])
    if enc is None:
        return False, None
    if enc in _RERANK:
        enc = _pick_single_byte(sample[:16384], enc)
    elif enc.startswith(_SINGLE_BYTE_PREFIXES) and _cp1252_punctuation_only(sample[:16384]):
        # English text whose only 8-bit bytes are cp1252 punctuation (smart quotes, dashes, the euro sign) comes
        # back as cp1255/cp862 from chardet; a real Hebrew/Cyrillic/Greek text has non-ASCII *letters* in cp1252
        enc = PREFERRED_LEGACY_ENCODING
    return True, enc


def decode_text(data: bytes, encoding: Optional[str] = None) -> tuple[str, str]:
    """Decode a whole text file (detection on the first 64 KB only). Never raises."""
    if encoding is None:
        ok, encoding = sniff_text(data[:65536])
        if not ok or not encoding:
            encoding = "utf-8"
    try:
        return data.decode(encoding), encoding
    except (UnicodeDecodeError, LookupError):
        if encoding.replace("_", "-").lower() in ("utf-8", "utf8", "utf-8-sig"):
            return data.decode("utf-8", "replace"), "utf-8"
        try:
            return data.decode(encoding, "replace"), encoding
        except LookupError:
            return data.decode("cp1252", "replace"), "cp1252"


# ----------------------------------------------------------------------------- container refinement
def zip_subtype(zf: zipfile.ZipFile, ext: str) -> tuple[str, str, str]:
    """(subtype, mime, kind) from an open zip's central directory. Inflates nothing but the tiny stored
    `mimetype` member used by EPUB / OpenDocument. `ext` has no dot."""
    names = zf.namelist()
    nset = set(names)
    if "mimetype" in nset and zf.getinfo("mimetype").file_size < 200:
        mt = zf.read("mimetype").decode("ascii", "replace").strip()
        if mt == "application/epub+zip":
            return "epub", mt, "ebook"
        if mt.startswith("application/vnd.oasis.opendocument."):
            t = mt.rsplit(".", 1)[-1].split("-")[0]
            kind = {"text": "document", "spreadsheet": "spreadsheet", "presentation": "presentation"}.get(t, "design")
            return {"text": "odt", "spreadsheet": "ods", "presentation": "odp"}.get(t, "odf"), mt, kind
        if "sparkler" in mt:
            return "xd", mt, "design"
        if mt == "application/x-krita":
            return "kra", mt, "design"
    if "[Content_Types].xml" in nset:
        for prefix, sub, mime, kind in (
                ("word/", "docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document", "document"),
                ("xl/", "xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "spreadsheet"),
                ("ppt/", "pptx", "application/vnd.openxmlformats-officedocument.presentationml.presentation", "presentation"),
                ("visio/", "vsdx", "application/vnd.ms-visio.drawing", "design")):
            if any(n.startswith(prefix) for n in names):
                return sub, mime, kind
        if any(n.startswith("3D/") for n in names):
            return "3mf", "model/3mf", "design"
    if any(n.startswith("Index/") and n.endswith(".iwa") for n in names) or "Index.zip" in nset:
        kind = {"numbers": "spreadsheet", "key": "presentation", "pages": "document", "nmbtemplate": "spreadsheet",
                "kth": "presentation", "template": "document"}.get(ext)
        if kind is None:   # Keynote has slide archives; Pages and Numbers share member names
            slides = any(n.startswith(("Index/Slide", "Index/MasterSlide", "Index/TemplateSlide")) for n in names)
            kind = "presentation" if slides else "document"
        mime = {"spreadsheet": "application/x-iwork-numbers-sffnumbers",
                "presentation": "application/x-iwork-keynote-sffkey"}.get(kind, "application/x-iwork-pages-sffpages")
        return "iwork", mime, kind
    if nset & {"index.xml", "index.apxl", "index.xml.gz", "index.apxl.gz"}:
        kind = {"numbers": "spreadsheet", "key": "presentation"}.get(ext, "document")
        return "iwork", "application/x-iwork", kind
    if "document.json" in nset and "meta.json" in nset:
        return "sketch", "application/x-sketch", "design"
    if "AndroidManifest.xml" in nset:
        return "apk", "application/vnd.android.package-archive", "app"
    if any(n.startswith("Payload/") and ".app/" in n for n in names[:50]):
        return "ipa", "application/x-ios-app", "app"
    if "META-INF/MANIFEST.MF" in nset:
        return "jar", "application/java-archive", "archive"
    if "doc.kml" in nset:
        return "kmz", "application/vnd.google-earth.kmz", "data"
    if "content.xml" in nset and "META-INF/manifest.xml" in nset:
        return "odt", "application/vnd.oasis.opendocument.text", "document"
    if ext == "cbz":
        return "cbz", "application/vnd.comicbook+zip", "ebook"
    return "zip", "application/zip", "archive"


def _zip_subtype_path(path: str, ext: str) -> tuple[Optional[str], Optional[str], Optional[str]]:
    try:
        with fsutil.open_file(path) as fh, zipfile.ZipFile(fh) as zf:
            return zip_subtype(zf, ext)
    except SiftError:
        raise
    except (zipfile.BadZipFile, OSError, KeyError, RuntimeError, ValueError, NotImplementedError, EOFError):
        return None, None, None


def _fib_encrypted(ole) -> bool:
    """Word 97-2003: FIB flags (WordDocument offset 0x0A) bit fEncrypted (0x0100) = password-protected (RC4/CryptoAPI
    encryption or XOR obfuscation; MS-DOC 2.5.2). The FIB itself is never encrypted."""
    with ole.openstream("WordDocument") as st:
        fib = st.read(12)
    return len(fib) >= 12 and fib[:2] == b"\xec\xa5" and bool(int.from_bytes(fib[10:12], "little") & 0x0100)


def word_encrypted(path: str) -> bool:
    """True for a password-protected legacy Word (.doc) file; False for anything else or an unreadable file."""
    try:
        import olefile
        with fsutil.open_file(path) as fh:
            with olefile.OleFileIO(fh) as ole:
                return ole.exists("WordDocument") and _fib_encrypted(ole)
    except SiftError:
        raise
    except Exception:
        return False


def _ole_subtype(path: str, ext: str) -> tuple[str, str, str]:
    doc_encrypted = False
    try:
        import olefile
        with fsutil.open_file(path) as fh:
            with olefile.OleFileIO(fh) as ole:
                streams = {"/".join(s) for s in ole.listdir(streams=True, storages=True)}
                if "WordDocument" in streams:
                    try:
                        doc_encrypted = _fib_encrypted(ole)
                    except Exception:
                        doc_encrypted = False
    except SiftError:
        raise
    except Exception:
        streams = set()
    if "EncryptedPackage" in streams:        # password-protected OOXML (docx/xlsx/pptx) is an OLE container
        return "encrypted", "", ""
    if doc_encrypted:                        # password-protected Word 97-2003 (.doc)
        return "encrypted", "", ""
    if "WordDocument" in streams:
        return "doc", "application/msword", "document"
    if "Workbook" in streams or "Book" in streams:
        return "xls", "application/vnd.ms-excel", "spreadsheet"
    if "PowerPoint Document" in streams:
        return "ppt", "application/vnd.ms-powerpoint", "presentation"
    if any(s.startswith("__substg1.0_") or s.startswith("__properties_version1.0") for s in streams):
        return "msg", "application/vnd.ms-outlook", "email"
    if "VisioDocument" in streams:
        return "vsd", "application/vnd.visio", "design"
    by_ext = {"doc": ("doc", "application/msword", "document"), "dot": ("doc", "application/msword", "document"),
              "xls": ("xls", "application/vnd.ms-excel", "spreadsheet"),
              "ppt": ("ppt", "application/vnd.ms-powerpoint", "presentation"),
              "pps": ("ppt", "application/vnd.ms-powerpoint", "presentation"),
              "msg": ("msg", "application/vnd.ms-outlook", "email"), "msi": ("msi", "application/x-msi", "app"),
              "pub": ("pub", "application/x-mspublisher", "document")}
    return by_ext.get(ext, ("ole", "application/x-ole-storage", "other"))


def text_signature(text: str) -> Optional[tuple[str, str, str]]:
    """(subtype, mime, kind) for text formats recognisable from content, regardless of extension."""
    s = text.lstrip("\ufeff \t\r\n")[:2048]
    low = s[:512].lower()
    if s.startswith("From ") and s.count("\n") > 1 and ":" in s.split("\n", 2)[1]:
        return "mbox", "application/mbox", "email"
    if low.startswith("begin:vcard"):
        return "vcard", "text/vcard", "data"
    if low.startswith("begin:vcalendar"):
        return "ical", "text/calendar", "data"
    if s.startswith("{\\rtf"):
        return "rtf", "application/rtf", "document"
    if low.startswith("<!doctype html") or low.startswith("<html"):
        return "html", "text/html", "document"
    if low.startswith("<?xml") or low.startswith("<svg"):
        if "<svg" in s[:2048].lower():
            return "svg", "image/svg+xml", "image"
        if "<!doctype html" in low or "<html" in low:
            return "html", "application/xhtml+xml", "document"
        if "<!doctype plist" in low or "<plist" in low:
            return "plist", "application/x-plist", "data"
        if "<w:worddocument" in low or 'progid="word.document"' in low:
            return "wordml", "application/msword", "document"
        return "xml", "application/xml", "data"
    hdr = s.split("\n\n", 1)[0].split("\r\n\r\n", 1)[0]
    if len(hdr) < 1900 or "\n" in hdr:
        keys = {ln.split(":", 1)[0].strip().lower() for ln in hdr.splitlines()[:40] if ":" in ln and not ln[:1].isspace()}
        if len(keys & {"from", "to", "subject", "date", "message-id", "received", "mime-version", "return-path",
                       "delivered-to"}) >= 3:
            return "eml", "message/rfc822", "email"
    return None


def _kind_from_mime(mime: Optional[str]) -> Optional[str]:
    if not mime:
        return None
    if mime in _MIME_KIND:
        return _MIME_KIND[mime]
    for pre, kind in _MIME_PREFIX_KIND:
        if mime.startswith(pre):
            return kind
    return None


def _is_mpeg_ts(head: bytes) -> bool:
    return len(head) >= 377 and head[0] == 0x47 and head[188] == 0x47 and head[376] == 0x47


def _extra_magic(head: bytes) -> tuple[Optional[str], Optional[str]]:
    for off, sig, mime, kind in _SIGS:
        if head[off:off + len(sig)] == sig:
            return mime, kind
    if head[:4] == b"RIFF" and head[8:12] == b"RMID":
        return "audio/midi", "audio"
    if head[:4] == b"FORM" and head[8:12] in (b"AIFF", b"AIFC"):
        return "audio/aiff", "audio"
    if head[:4] == b"\xca\xfe\xba\xbe" and len(head) >= 8:
        n = struct.unpack(">I", head[4:8])[0]    # Mach-O universal (few archs) vs Java class (major >= 45)
        return ("application/x-mach-binary", "app") if n < 40 else ("application/java-vm", "app")
    if _is_mpeg_ts(head):
        return "video/mp2t", "video"
    return None, None


def _ext_tables() -> tuple[dict, dict]:
    ft = _shared.load()["filetypes"]
    return ft["ext_kind"], ft["ext_mime"]


def _ext_lookup(ext: str) -> tuple[Optional[str], Optional[str]]:
    """filetypes.json kind/mime for an extension without the dot (compound exts fall back to their last part)."""
    if not ext:
        return None, None
    ek, em = _ext_tables()
    kind, mime = ek.get("." + ext), em.get("." + ext)
    if "." in ext:
        last = "." + ext.rsplit(".", 1)[1]
        kind, mime = kind or ek.get(last), mime or em.get(last)
    return kind, mime


def _set_lang(d: Detected, name: str, text: Optional[str]) -> Optional[str]:
    """Fill d.language/d.lang from languages.json; returns the language's kind (code/data/text/...)."""
    res = _lang.detect(name, text)
    if res is None:
        return None
    d.language = res["language"]
    d.lang = _lang.lang_id(res["language"])
    return res["kind"]


def detect(path: str, head: Optional[bytes] = None, st: Optional[os.stat_result] = None) -> Detected:
    """Classify one file. Raises SiftError(E_DATALESS) for iCloud placeholders (the caller skips the file);
    every other odd case (unreadable, special file) returns a Detected with a note."""
    name = os.path.basename(path.rstrip("/"))
    ext = _ft.split_ext(name)
    try:
        st = st or os.lstat(path)
    except OSError as e:
        k, m = _ext_lookup(ext)
        return Detected(path, name, ext, 0, 0.0, k or "other", m, source="error", notes=[f"stat: {e.strerror}"])
    d = Detected(path, name, ext, st.st_size, st.st_mtime, "other", None,
                 birthtime=getattr(st, "st_birthtime", None))
    ext_kind, ext_mime = _ext_lookup(ext)
    dotted = "." + ext.rsplit(".", 1)[-1] if ext else ""

    # 1. directories / bundles
    if _stat.S_ISDIR(st.st_mode):
        d.size = 0
        bk = BUNDLE_KIND.get(dotted.lower())
        if bk is not None or (ext_kind and dotted):
            d.kind = ext_kind or bk or "other"
            d.container, d.source, d.mime = "bundle", "bundle", "application/x-apple-bundle"
            if ext in ("pages", "numbers", "key"):
                d.subtype = "iwork"
            elif ext == "rtfd":
                d.subtype, d.mime = "rtfd", "text/rtfd"
            elif ext == "webarchive":
                d.subtype = "webarchive"
        else:
            d.kind, d.mime, d.source = "folder", "inode/directory", "directory"
        return d
    if _stat.S_ISLNK(st.st_mode) or not _stat.S_ISREG(st.st_mode):
        d.source, d.notes = "special", ["not a regular file"]
        return d
    if fsutil.is_dataless(st):
        raise SiftError(E_DATALESS, say("file is in iCloud and not downloaded"))

    if head is None:
        try:
            head = fsutil.read_head(path, HEAD_BYTES)
        except SiftError as e:
            if e.code == E_DATALESS:
                raise
            d.source = "error"
            d.notes.append(f"read: {e.code}")
            d.kind, d.mime = ext_kind or "other", ext_mime
            return d

    # 2. magic
    magic_mime = magic_kind = None
    if head[:8] == _OLE:
        d.container = "ole"
        d.subtype, magic_mime, magic_kind = _ole_subtype(path, ext)
        if d.subtype == "encrypted":
            magic_mime, magic_kind = ext_mime or "application/x-ole-storage", ext_kind or "other"
    else:
        magic_mime, magic_kind = _extra_magic(head)
        if magic_mime is None:
            try:
                k = filetype.guess(head)
            except Exception:
                k = None
            if k is not None:
                magic_mime = k.mime
                magic_kind = _kind_from_mime(magic_mime)
        if magic_mime is None and ext in ("dmg", "sparseimage") and st.st_size > 512:
            try:
                with fsutil.open_file(path) as f:
                    f.seek(-512, os.SEEK_END)
                    if f.read(4) == b"koly":
                        magic_mime, magic_kind = "application/x-apple-diskimage", "archive"
            except (OSError, SiftError):
                pass
    # 3. zip container
    if head[:4] in (b"PK\x03\x04", b"PK\x05\x06"):
        d.container = "zip"
        sub, mime, kind = _zip_subtype_path(path, ext)
        if sub:
            d.subtype, magic_mime, magic_kind = sub, mime, kind
            if sub == "zip" and ext_kind in ("archive", "app", "ebook", "design", "data", "document",
                                             "spreadsheet", "presentation") and ext != "zip":
                # a generic zip with a specific extension (.whl .xpi .cbz .kmz .ipa ...): keep the extension's meaning
                magic_kind = ext_kind if ext_kind in ("archive", "app", "ebook", "design", "data") else "archive"
        else:
            # a damaged zip-based file keeps its extension's meaning (memo.docx stays a document, so the text stage
            # reports E_CORRUPT for it instead of listing an archive)
            if ext_kind and ext_kind != "other" and ext_mime:
                magic_mime, magic_kind = ext_mime, ext_kind
            else:
                magic_mime, magic_kind = "application/zip", "archive"
            d.notes.append("zip central directory unreadable")
    d.magic_mime = magic_mime

    if magic_mime:
        d.mime, d.kind = magic_mime, magic_kind or ext_kind or "other"
        d.source = "container" if d.container else "magic"
        if magic_mime == "application/pdf":
            d.subtype = "pdf"
            if ext_kind == "design":            # .ai files are PDF-compatible
                d.kind = "design"
        elif magic_mime == "application/rtf":
            d.subtype = "rtf"
        if magic_mime == "image/tiff" and ext_kind == "image" and ext_mime:
            d.mime = ext_mime                   # camera RAW files are TIFF containers
        if magic_mime in ("video/mp4", "audio/mp4", "video/quicktime", "video/x-m4v", "video/3gpp", "audio/x-m4a",
                          "audio/ogg", "application/ogg", "video/ogg", "video/webm", "video/x-matroska",
                          "audio/x-wav", "audio/wav") \
                and ext_kind in ("audio", "video"):
            d.kind = ext_kind                   # .m4a is MP4, .oga/.ogv are Ogg, .weba is WebM, .mka is Matroska
            d.mime = ext_mime or magic_mime
        if magic_mime == "application/x-bplist" and ext == "webarchive":
            d.kind, d.mime, d.subtype = "document", "application/x-webarchive", "webarchive"
        if magic_mime in _COMPRESSED and ext_kind in ("image",) and ext == "svgz":
            d.kind, d.mime, d.subtype = "image", "image/svg+xml", "svgz"
        if magic_mime in _COMPRESSED and ext_kind == "archive":
            d.mime = ext_mime or magic_mime
        if magic_mime == "application/postscript" and ext_kind in ("design", "image"):
            d.kind = ext_kind
        if magic_mime in ("application/vnd.sqlite3",) and ext_kind == "data":
            d.mime = magic_mime
        if d.container == "ole" and d.subtype == "ole" and ext_kind:
            d.kind = ext_kind
        if ext_kind and d.kind != ext_kind and ext not in ("", "ts") and not (d.container == "zip" and d.subtype == "zip"):
            fam = {d.kind, ext_kind}
            same_family = fam <= {"archive", "app"} or (fam <= {"design", "image", "pdf", "document"}
                                                        and ext in ("ai", "eps", "psd", "psb"))
            if not same_family:
                d.ext_mismatch = True
                d.notes.append(f"extension .{ext} suggests {ext_kind}, content is {d.mime}")
        elif ext_kind == "image" and d.kind == "image" and ext_mime and d.mime and ext_mime != d.mime \
                and not (d.subtype or "").startswith(("heic", "heif", "avif")):
            d.ext_mismatch = True                # a JPEG named .png
            d.notes.append(f"extension .{ext} suggests {ext_mime}, content is {d.mime}")
        return d

    # 4. no magic: text or unknown binary
    is_text, enc = sniff_text(head)
    if is_text:
        d.is_text, d.encoding = True, enc
        try:
            text = head.decode(enc or "utf-8", "replace")
        except LookupError:
            text = head.decode("utf-8", "replace")
        d.source = "text"
        if st.st_size == 0:
            d.kind = ext_kind or "text"
            d.mime = ext_mime or ("text/plain" if d.kind in TEXTUAL_KINDS else None)
            d.notes.append("empty file")
            _set_lang(d, name, None)
            if d.kind not in TEXTUAL_KINDS:
                d.lang = d.language = None
            return d
        lang_kind = _set_lang(d, name, text)
        sig = text_signature(text)
        programming = lang_kind == "code"
        if ext_kind and ext_kind not in ("image", "video", "audio", "pdf", "archive", "font", "presentation", "app"):
            # the extension is a textual format we know (filetypes.json wins, so both engines agree)
            d.kind = ext_kind
            d.mime = ext_mime or (sig[1] if sig else None) or ("text/plain" if d.kind == "text" else None)
            if sig and (sig[2] == ext_kind or ext_kind in TEXTUAL_KINDS):
                d.subtype = sig[0]
            if ext == "svgz" or (ext_kind == "image" and sig and sig[0] == "svg"):
                d.subtype = "svg"
        elif sig and not (programming and sig[0] in ("xml", "eml")):
            d.subtype, d.mime, d.kind = sig
            if ext_kind:
                d.ext_mismatch = True
                d.notes.append(f"extension .{ext} suggests {ext_kind}, content is {d.mime}")
        elif lang_kind:
            d.kind = lang_kind
            d.mime = (ext_mime if ext_mime and ext_mime.startswith(("text/", "application/")) else None) or \
                ("text/plain" if lang_kind == "text" else None)
            if ext_kind:
                d.ext_mismatch = True
                d.notes.append(f"extension .{ext} suggests {ext_kind}, content is plain text")
        else:
            d.kind, d.mime = "text", "text/plain"
            if ext_kind:
                d.ext_mismatch = True
                d.notes.append(f"extension .{ext} suggests {ext_kind}, content is plain text")
        if d.language == "Jupyter Notebook":
            d.subtype = "ipynb"
        if d.kind not in TEXTUAL_KINDS:
            d.lang = None if d.language != "Jupyter Notebook" else d.lang
        return d

    # 5. unknown binary -> extension
    d.source = "extension" if ext_kind else "unknown"
    d.kind = ext_kind or "other"
    d.mime = ext_mime
    if d.kind in TEXTUAL_KINDS and ext != "ts":
        d.ext_mismatch = True
        d.kind = "other"
        d.notes.append(f"extension .{ext} suggests text, content is binary")
    if ext == "ts":   # binary .ts that did not match the MPEG-TS sync pattern
        d.kind, d.mime = "video", "video/mp2t"
    return d


__all__ = ["Detected", "detect", "sniff_text", "decode_text", "text_signature", "zip_subtype", "word_encrypted",
           "HEAD_BYTES", "TEXTUAL_KINDS", "BUNDLE_KIND"]
