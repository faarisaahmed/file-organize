"""File type detection for Sift:  detect(path) -> Detected(kind, mime, ext, language, ...)

Does NOT trust the extension alone. Order of evidence:
  1. directory?            -> macOS bundle/package by extension (.app, .rtfd, .pages, .photoslibrary ...) or "folder"
  2. magic bytes           -> `filetype` (pure python, 0 system libs) + a small table of extra signatures it lacks
  3. container refinement  -> ZIP central directory (docx/xlsx/pptx/odt/epub/iWork/jar/apk/sketch...), OLE2 streams (doc/xls/ppt/msg)
  4. text sniff            -> BOM, NUL bytes, strict UTF-8, control-char ratio, charset-normalizer; then
                              content signatures for text formats (RFC822 mail, mbox, vCard, iCal, RTF, SVG, HTML, XML, JSON)
  5. language              -> sift_langs.detect_language (filename, extension, shebang, heuristics)
  6. extension / mimetypes -> fallback only, and to pick between formats that share a container
Magic beats extension when they disagree (photo.png that is really a JPEG -> image/jpeg, ext_mismatch=True).

Reads at most HEAD_BYTES (+ a 512-byte tail for .dmg, + zip central directory when the file is a zip).
Measured: 0.34 ms CPU per file on average (see FINDINGS.md); a zip adds one central-directory read.
"""
from __future__ import annotations

import mimetypes
import os
import stat as _stat
import struct
import zipfile
from dataclasses import asdict, dataclass, field
from typing import Optional

import filetype

import sift_langs

HEAD_BYTES = 16384

KINDS = ("document", "spreadsheet", "presentation", "pdf", "image", "video", "audio", "code", "text", "data",
         "archive", "ebook", "email", "font", "design", "app", "folder", "other")

# ----------------------------------------------------------------------------- extension -> kind (fallback + tie-break)
_EXT_KIND_SRC = {
    "document": "doc docx docm dot dotx rtf rtfd odt ott pages wpd wps abw sxw hwp hwpx webarchive mht mhtml html htm xhtml "
                "xps oxps ps eps tex gdoc pub",
    "spreadsheet": "xls xlsx xlsm xlsb xlt xltx ods ots numbers csv tsv tab gsheet sxc dif slk",
    "presentation": "ppt pptx pptm pps ppsx pot potx odp otp key gslides sxi",
    "pdf": "pdf",
    "image": "jpg jpeg jpe jfif png gif bmp tif tiff webp heic heif avif jxl ico icns svg svgz psb tga pcx ppm pgm pbm "
             "exr hdr dds jp2 j2k cr2 cr3 nef nrw arw srf sr2 dng raf orf rw2 pef srw x3f raw 3fr erf kdc mos mrw qoi",
    "video": "mp4 m4v mov avi mkv webm wmv flv f4v mpg mpeg m2v 3gp 3g2 mts m2ts vob ogv mxf asf rm rmvb divx dv",
    "audio": "mp3 m4a m4b m4r aac wav wave aif aiff aifc flac ogg oga opus wma amr ape wv mka mid midi caf au ra dsf "
             "mpc tta ac3 dts spx weba",
    "ebook": "epub mobi azw azw3 kfx fb2 lit lrf djvu djv cbz cbr cb7 ibooks",
    "email": "eml emlx msg mbox mbx pst ost olm",
    "font": "ttf otf ttc otc woff woff2 eot pfb pfm afm dfont fon",
    "design": "psd ai sketch fig xd indd idml afdesign afphoto afpub xcf kra cdr dwg dxf blend obj stl fbx gltf glb 3mf "
              "skp step stp iges igs f3d 3ds dae usdz usd usda usdc procreate clip pxm pxd svgz drawio vsd vsdx graffle "
              "excalidraw",
    "archive": "zip tar gz tgz bz2 tbz tbz2 xz txz zst tzst lz lz4 lzma z 7z rar jar war ear cab iso img dmg sparseimage "
               "sparsebundle cpio ar deb rpm xar whl egg nupkg vsix crx xpi apkg aar lzh lha arj ace br sit sitx",
    "app": "app exe msi dll so dylib a o bin com apk ipa pkg mpkg appimage class dex pyc pyo wasm sys ko elf out "
           "framework kext bundle plugin prefpane saver qlgenerator mdimporter xpc appex",
    "data": "json jsonl ndjson geojson yaml yml toml xml plist ini cfg conf properties env sqlite sqlite3 db db3 mdb accdb "
            "parquet feather arrow avro orc h5 hdf5 hdf npy npz pkl pickle mat sav dta rds rdata nc bson msgpack "
            "vcf vcard ics ical kml kmz gpx lock sql dump bak log har dat rec dbf fits xsd dtd",
    "text": "txt text md markdown mdown mkd rst adoc asciidoc org nfo readme me 1st srt vtt ass ssa sub lrc bib "
            "log out err rmd qmd textile wiki",
}
EXT_KIND: dict[str, str] = {}
for _k, _v in _EXT_KIND_SRC.items():
    for _e in _v.split():
        EXT_KIND.setdefault("." + _e, _k)
# things where the more specific row above should lose to a later one
EXT_KIND.update({".log": "text", ".sql": "code", ".svg": "image", ".tex": "code", ".vcf": "data", ".ts": "code",
                 ".obj": "design", ".key": "presentation", ".numbers": "spreadsheet", ".pages": "document"})

# compound extensions (checked first)
COMPOUND_EXTS = (".tar.gz", ".tar.bz2", ".tar.xz", ".tar.zst", ".tar.lz", ".tar.lz4", ".tar.z", ".user.js", ".d.ts")

# extra mime types python's mimetypes table lacks
for _m, _e in [("image/heic", ".heic"), ("image/heif", ".heif"), ("image/avif", ".avif"), ("image/webp", ".webp"),
               ("image/jxl", ".jxl"), ("audio/flac", ".flac"), ("audio/opus", ".opus"), ("audio/mp4", ".m4a"),
               ("video/x-matroska", ".mkv"), ("video/webm", ".webm"), ("application/x-iwork-pages-sffpages", ".pages"),
               ("application/x-iwork-numbers-sffnumbers", ".numbers"), ("application/x-iwork-keynote-sffkey", ".key"),
               ("application/epub+zip", ".epub"), ("text/markdown", ".md"), ("application/toml", ".toml"),
               ("application/yaml", ".yaml"), ("application/yaml", ".yml"), ("application/x-ipynb+json", ".ipynb"),
               ("application/x-7z-compressed", ".7z"), ("application/vnd.rar", ".rar"), ("font/ttf", ".ttf"),
               ("font/otf", ".otf"), ("font/woff", ".woff"), ("font/woff2", ".woff2"), ("application/x-apple-diskimage", ".dmg"),
               ("application/vnd.sqlite3", ".sqlite"), ("application/x-webarchive", ".webarchive"),
               ("image/vnd.adobe.photoshop", ".psd"), ("application/x-sketch", ".sketch"), ("application/x-figma", ".fig"),
               ("text/x-log", ".log"), ("application/jsonl", ".jsonl"), ("text/vtt", ".vtt"), ("application/x-subrip", ".srt")]:
    mimetypes.add_type(_m, _e)

# directory bundles ("packages") that Finder shows as one file
BUNDLE_KIND = {".app": "app", ".rtfd": "document", ".pages": "document", ".numbers": "spreadsheet", ".key": "presentation",
               ".photoslibrary": "other", ".xcodeproj": "code", ".xcworkspace": "code", ".playground": "code",
               ".framework": "app", ".bundle": "app", ".kext": "app", ".plugin": "app", ".pkg": "app", ".mpkg": "app",
               ".sparsebundle": "archive", ".band": "audio", ".logicx": "audio", ".fcpbundle": "video", ".imovielibrary": "video",
               ".tvlibrary": "video", ".musiclibrary": "audio", ".scriptd": "code", ".workflow": "code", ".download": "other",
               ".graffle": "design", ".sketch": "design", ".xcassets": "design", ".lproj": "data", ".dSYM": "app",
               ".appex": "app", ".prefpane": "app", ".saver": "app", ".qlgenerator": "app", ".mdimporter": "app",
               ".docset": "document", ".epub": "ebook", ".textbundle": "text", ".notebook": "code", ".vmwarevm": "other",
               ".pvm": "other", ".utm": "other", ".theater": "other", ".nib": "data", ".storyboardc": "data"}

# ----------------------------------------------------------------------------- magic signatures `filetype` does not cover
# (offset, bytes, mime, kind)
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
    (0, b"gimp xcf", "image/x-xcf", "design"),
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
    "application/msword": "document", "application/vnd.ms-excel": "spreadsheet", "application/vnd.ms-powerpoint": "presentation",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "document",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "spreadsheet",
    "application/vnd.openxmlformats-officedocument.presentationml.presentation": "presentation",
    "application/vnd.oasis.opendocument.text": "document", "application/vnd.oasis.opendocument.spreadsheet": "spreadsheet",
    "application/vnd.oasis.opendocument.presentation": "presentation", "application/vnd.oasis.opendocument.graphics": "design",
    "application/zip": "archive", "application/x-tar": "archive", "application/gzip": "archive", "application/x-bzip2": "archive",
    "application/x-xz": "archive", "application/x-7z-compressed": "archive", "application/x-rar-compressed": "archive",
    "application/vnd.rar": "archive", "application/x-unix-archive": "archive", "application/x-compress": "archive",
    "application/x-lzip": "archive", "application/vnd.ms-cab-compressed": "archive", "application/x-deb": "archive",
    "application/x-rpm": "archive", "application/zstd": "archive", "application/x-lz4": "archive",
    "application/x-msdownload": "app", "application/x-executable": "app", "application/x-mach-binary": "app",
    "application/wasm": "app", "application/x-shockwave-flash": "app", "application/java-archive": "archive",
    "application/x-sqlite3": "data", "application/vnd.sqlite3": "data", "application/x-nintendo-nes-rom": "app",
    "application/font-sfnt": "font", "application/font-woff": "font", "application/vnd.ms-fontobject": "font",
    "application/x-google-chrome-extension": "archive", "application/postscript": "document",
    "application/dicom": "image", "application/x-mobipocket-ebook": "ebook", "image/vnd.adobe.photoshop": "design",
}
# languages that are *data* or *prose* rather than code, for the kind facet
_DATA_LANGS = {"JSON", "JSON with Comments", "JSON Lines", "YAML", "TOML", "XML", "INI", "Java Properties", "Dotenv",
               "Ignore List", "Pip Requirements", "Go Module", "Diff", "Gettext Catalog", "BibTeX", "PGP", "Graphviz (DOT)"}
_PROSE_LANGS = {"Markdown", "reStructuredText", "AsciiDoc", "Org", "Text", "R Markdown", "Gherkin"}
_SPREADSHEET_LANGS = {"CSV", "TSV"}
_DOC_LANGS = {"HTML"}  # design decision: saved web pages are documents; language stays "HTML" so `lang:html` still works


@dataclass
class Detected:
    path: str
    name: str
    ext: str                       # lower-case, with dot, compound aware (".tar.gz"); "" if none
    size: int
    mtime: float
    kind: str                      # one of KINDS
    mime: str                      # best mime guess ("application/octet-stream" if unknown)
    language: Optional[str] = None  # "Python", "YAML", ... (only for text files)
    lang_type: Optional[str] = None
    is_text: bool = False
    encoding: Optional[str] = None  # python codec name for text files
    container: Optional[str] = None  # "zip" | "ole" | "bundle" | None
    subtype: Optional[str] = None  # finer key for the extractor registry: docx xlsx pptx odt epub iwork jar doc xls ppt msg ...
    magic_mime: Optional[str] = None
    ext_mismatch: bool = False     # content says something else than the extension
    source: str = ""               # which evidence decided: magic | container | text | extension | bundle
    notes: list = field(default_factory=list)

    def as_dict(self):
        return asdict(self)


# ----------------------------------------------------------------------------- text sniffing / decoding
_BOMS = ((b"\xef\xbb\xbf", "utf-8-sig"), (b"\xff\xfe\x00\x00", "utf-32"), (b"\x00\x00\xfe\xff", "utf-32"),
         (b"\xff\xfe", "utf-16"), (b"\xfe\xff", "utf-16"))
_TEXT_CTRL = bytes(set(range(32)) - {9, 10, 13, 12, 27, 8})  # control bytes that do not occur in text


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


# charset-normalizer (and chardet) cannot reliably tell the Latin single-byte code pages apart on short files:
# measured here, cp1252 / latin-1 / mac_roman text all came back as cp1250 ("naïve" -> "naďve").
# So when the winner is in this family we re-rank a few candidates with a tiny plausibility score and
# break ties in favour of the user's preferred legacy code page (cp1252 for Western locales).
PREFERRED_LEGACY_ENCODING = "cp1252"   # make this a setting: cp1250 for pl/cs/hu users
# only these (Western + Central-European Latin) are re-ranked; Turkish/Baltic/Greek/Cyrillic picks are trusted as-is
_RERANK = {"cp1250", "cp1252", "latin_1", "iso8859_1", "iso8859_2", "iso8859_15", "iso8859_16", "iso8859_3", "iso8859_4",
           "iso8859_10", "iso8859_14", "mac_roman", "mac_latin2", "mac_iceland", "cp437", "cp850", "cp858", "cp852",
           "hp_roman8"}


def _plausibility(text: str) -> float:
    """Higher is better. Penalises what a wrong single-byte decode produces: symbols inside words,
    an upper-case accented letter right after a lower-case letter (R'Z'sum'Z'), C1 control characters."""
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
                        bad += 1          # sumZ-caron, naIve ...
                    elif ch.isupper() and nxt.islower() and prev.isalpha() and prev.isupper() is False:
                        bad += 0.5
                elif prev.isalpha() and nxt.isalpha() and ch not in "\u2019\u2018\u00b7\u00ad":
                    bad += 1              # symbol sandwiched inside a word
                elif ch in "\u00a4\u00a6\u00a8\u00ac\u00af\u00b8\u00b9\u00b3\u00be\u00d7\u00f7\u02c7\u02d8\u02db\u02dd\u2021\u2030":
                    bad += 0.5            # characters that are rare in real prose
        prev = ch
    return -bad


def _pick_single_byte(sample: bytes, detected: str) -> str:
    cands = []
    for enc in (PREFERRED_LEGACY_ENCODING, detected, "mac_roman", "cp1250"):
        if enc not in cands:
            cands.append(enc)
    best_enc, best_score = detected, None
    for enc in cands:
        try:
            score = _plausibility(sample.decode(enc))
        except (UnicodeDecodeError, LookupError):
            continue
        if best_score is None or score > best_score:   # strict > : earlier candidate wins ties
            best_enc, best_score = enc, score
    return best_enc


def sniff_text(sample: bytes) -> tuple[bool, Optional[str]]:
    """(is_text, encoding). `sample` is the head of the file. Cheap: only falls through to charset-normalizer
    for 8-bit legacy encodings (latin-1, cp1252, shift_jis, gb18030, koi8-r ...)."""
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
            return True, "utf-8"
    ctrl = sum(sample.count(bytes([c])) for c in _TEXT_CTRL)
    if ctrl > max(2, len(sample) // 50):     # > 2% control bytes -> binary
        return False, None
    enc = _detect_legacy(sample[:65536])
    if enc is None:
        return False, None
    if enc in _RERANK:
        enc = _pick_single_byte(sample[:16384], enc)   # pure-python scoring: 16 KB is plenty and keeps it ~10 ms
    return True, enc


LEGACY_DETECTOR = "chardet"   # "chardet" | "charset_normalizer"  (see experiments/exp_encoding.py for the comparison)


def _detect_legacy(sample: bytes) -> Optional[str]:
    """8-bit / multibyte legacy encodings. Returns a normalised python codec name or None."""
    import codecs
    enc = None
    if LEGACY_DETECTOR == "chardet":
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


def decode_text(data: bytes, encoding: Optional[str] = None) -> tuple[str, str]:
    """Decode a whole text file. Detection runs on the first 64 KB only (fast for huge logs); never raises."""
    if encoding is None:
        ok, encoding = sniff_text(data[:65536])
        if not ok or not encoding:
            encoding = "utf-8"
    try:
        return data.decode(encoding), encoding
    except (UnicodeDecodeError, LookupError):
        if encoding.replace("_", "-") in ("utf-8", "utf8"):
            # head was valid utf-8 but the tail is not (mixed file): keep going, mark bad bytes
            return data.decode("utf-8", "replace"), "utf-8"
        try:
            return data.decode(encoding, "replace"), encoding
        except LookupError:
            return data.decode("cp1252", "replace"), "cp1252"


# ----------------------------------------------------------------------------- container refinement
def _zip_subtype(path: str, ext: str) -> tuple[Optional[str], Optional[str], Optional[str]]:
    """(subtype, mime, kind) from the ZIP central directory. Reads names only, never inflates member data
    (except the tiny stored `mimetype` member used by EPUB / OpenDocument)."""
    try:
        with zipfile.ZipFile(path) as z:
            names = z.namelist()
            nset = set(names)
            if "mimetype" in nset and z.getinfo("mimetype").file_size < 200:
                mt = z.read("mimetype").decode("ascii", "replace").strip()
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
                if any(n.endswith(".nuspec") for n in names):
                    return "zip", "application/zip", "archive"
            if any(n.startswith("Index/") and n.endswith(".iwa") for n in names) or "Index.zip" in nset:
                kind = {".numbers": "spreadsheet", ".key": "presentation", ".pages": "document",
                        ".nmbtemplate": "spreadsheet", ".kth": "presentation", ".template": "document"}.get(ext)
                if kind is None:
                    # extension missing / wrong: Keynote is recognisable by its slide archives; Pages and Numbers share
                    # their member names, so an extension-less Numbers file is reported as "document".
                    slides = any(n.startswith(("Index/Slide", "Index/MasterSlide", "Index/TemplateSlide")) for n in names)
                    kind = "presentation" if slides else "document"
                mime = {"spreadsheet": "application/x-iwork-numbers-sffnumbers", "presentation": "application/x-iwork-keynote-sffkey"}.get(
                    kind, "application/x-iwork-pages-sffpages")
                return "iwork", mime, kind
            if "index.xml" in nset or "index.apxl" in nset or "index.xml.gz" in nset or "index.apxl.gz" in nset:
                return "iwork", "application/x-iwork", {".numbers": "spreadsheet", ".key": "presentation"}.get(ext, "document")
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
            if ext == ".cbz":
                return "cbz", "application/vnd.comicbook+zip", "ebook"
    except (zipfile.BadZipFile, OSError, KeyError, RuntimeError, ValueError, NotImplementedError):
        return None, None, None
    return "zip", "application/zip", "archive"


def _ole_subtype(path: str, ext: str) -> tuple[str, str, str]:
    try:
        import olefile
        with olefile.OleFileIO(path) as ole:
            streams = {"/".join(s) for s in ole.listdir(streams=True, storages=True)}
    except Exception:
        streams = set()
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
    by_ext = {".doc": ("doc", "application/msword", "document"), ".dot": ("doc", "application/msword", "document"),
              ".xls": ("xls", "application/vnd.ms-excel", "spreadsheet"), ".ppt": ("ppt", "application/vnd.ms-powerpoint", "presentation"),
              ".pps": ("ppt", "application/vnd.ms-powerpoint", "presentation"), ".msg": ("msg", "application/vnd.ms-outlook", "email"),
              ".msi": ("msi", "application/x-msi", "app"), ".pub": ("pub", "application/x-mspublisher", "document")}
    return by_ext.get(ext, ("ole", "application/x-ole-storage", "other"))


def _text_signature(head: bytes, text: str) -> Optional[tuple[str, str, str]]:
    """(subtype, mime, kind) for text formats recognisable from content, regardless of extension."""
    s = text.lstrip("\ufeff \t\r\n")[:2048]
    low = s[:512].lower()
    if s.startswith("From ") and "\n" in s and (":" in s.split("\n", 2)[1] if s.count("\n") > 1 else False):
        return "mbox", "application/mbox", "email"
    if low.startswith("begin:vcard"):
        return "vcard", "text/vcard", "data"
    if low.startswith("begin:vcalendar"):
        return "ical", "text/calendar", "data"
    if s.startswith("{\\rtf"):
        return "rtf", "application/rtf", "document"
    if s.startswith("%PDF-"):
        return "pdf", "application/pdf", "pdf"
    if low.startswith("<!doctype html") or low.startswith("<html"):
        return "html", "text/html", "document"
    if low.startswith("<?xml") or low.startswith("<svg"):
        if "<svg" in low or "<svg" in s[:2048].lower():
            return "svg", "image/svg+xml", "image"
        if "<!doctype html" in low or "<html" in low:
            return "html", "application/xhtml+xml", "document"
        if "<!doctype plist" in low or "<plist" in low:
            return "plist", "application/x-plist", "data"
        if "<w:worddocument" in low or 'progid="word.document"' in low:
            return "wordml", "application/msword", "document"   # Word 2003 XML -> textutil reads it
        return "xml", "application/xml", "data"
    # RFC 822 message: several "Header-Name: value" lines incl. at least two well-known ones, before the first blank line
    hdr = s.split("\n\n", 1)[0].split("\r\n\r\n", 1)[0]
    if len(hdr) < 1900 or "\n" in hdr:
        keys = {ln.split(":", 1)[0].strip().lower() for ln in hdr.splitlines()[:40] if ":" in ln and not ln[:1].isspace()}
        if len(keys & {"from", "to", "subject", "date", "message-id", "received", "mime-version", "return-path", "delivered-to"}) >= 3:
            return "eml", "message/rfc822", "email"
    return None


def _split_ext(name: str) -> str:
    low = name.lower()
    for c in COMPOUND_EXTS:
        if low.endswith(c) and len(low) > len(c):
            return c
    base, ext = os.path.splitext(low)
    if base.startswith(".") and not ext and base.count(".") == 1:
        return ""  # dotfile like ".zshrc": no extension
    return ext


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
    if head[:4] == b"FORM" and head[8:12] in (b"AIFF", b"AIFC"):
        return "audio/aiff", "audio"
    if head[:4] == b"\xca\xfe\xba\xbe" and len(head) >= 8:
        # Mach-O universal binary (nfat_arch is small) vs Java class file (major version >= 45)
        n = struct.unpack(">I", head[4:8])[0]
        return ("application/x-mach-binary", "app") if n < 40 else ("application/java-vm", "app")
    if _is_mpeg_ts(head):
        return "video/mp2t", "video"
    return None, None


def detect(path: str, head: Optional[bytes] = None, st: Optional[os.stat_result] = None) -> Detected:
    """Classify one file. Never raises for unreadable/odd files: returns kind="other" with a note."""
    name = os.path.basename(path.rstrip("/"))
    ext = _split_ext(name)
    try:
        st = st or os.stat(path)
    except OSError as e:
        return Detected(path, name, ext, 0, 0.0, "other", "application/octet-stream", source="error", notes=[f"stat: {e}"])
    d = Detected(path, name, ext, st.st_size, st.st_mtime, "other", "application/octet-stream")

    # 1. directories / bundles
    if _stat.S_ISDIR(st.st_mode):
        d.size = 0
        if ext in BUNDLE_KIND or os.path.splitext(name)[1] in BUNDLE_KIND:
            d.kind = BUNDLE_KIND.get(ext) or BUNDLE_KIND[os.path.splitext(name)[1]]
            d.container, d.source, d.mime = "bundle", "bundle", "application/x-apple-bundle"
            if ext in (".pages", ".numbers", ".key"):
                d.subtype = "iwork"
            elif ext == ".rtfd":
                d.subtype = "rtfd"
        else:
            d.kind, d.mime, d.source = "folder", "inode/directory", "directory"
        return d
    if not _stat.S_ISREG(st.st_mode):
        d.source, d.notes = "special", ["not a regular file"]
        return d

    if head is None:
        try:
            with open(path, "rb") as f:
                head = f.read(HEAD_BYTES)
        except OSError as e:
            d.source = "error"; d.notes.append(f"read: {e}")
            d.kind = EXT_KIND.get(ext, "other")
            return d

    ext_mime = mimetypes.guess_type(name)[0]
    ext_kind = EXT_KIND.get(ext) or EXT_KIND.get(os.path.splitext(ext)[1] if ext.count(".") > 1 else ext)

    # 2. magic
    magic_mime = magic_kind = None
    if head[:8] == _OLE:
        d.container = "ole"
        d.subtype, magic_mime, magic_kind = _ole_subtype(path, ext)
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
        if magic_mime is None and ext in (".dmg", ".sparseimage") and st.st_size > 512:
            try:
                with open(path, "rb") as f:
                    f.seek(-512, os.SEEK_END)
                    if f.read(4) == b"koly":
                        magic_mime, magic_kind = "application/x-apple-diskimage", "archive"
            except OSError:
                pass
    # 3. zip container
    is_zip = head[:4] == b"PK\x03\x04" or head[:4] == b"PK\x05\x06"
    if is_zip:
        d.container = "zip"
        sub, mime, kind = _zip_subtype(path, ext)
        if sub:
            d.subtype, magic_mime, magic_kind = sub, mime, kind
            if sub == "zip" and ext_kind in ("archive", "app", "ebook", "design", "data", "document", "spreadsheet", "presentation") \
                    and ext not in (".zip",):
                # generic zip with a specific extension (.whl .xpi .cbz .kmz .ipa ...): keep the extension's meaning
                magic_kind = ext_kind if ext_kind in ("archive", "app", "ebook", "design", "data") else "archive"
        else:
            magic_mime, magic_kind = "application/zip", "archive"
            d.notes.append("zip central directory unreadable")
    d.magic_mime = magic_mime

    if magic_mime:
        d.mime, d.kind = magic_mime, magic_kind or ext_kind or "other"
        d.source = "container" if d.container else "magic"
        if magic_mime == "application/pdf":
            d.subtype = "pdf"
        elif magic_mime == "application/rtf":
            d.subtype = "rtf"
        # formats that share magic: let the extension pick the precise mime
        if magic_mime in ("image/tiff",) and ext_kind == "image" and ext_mime:
            d.mime = ext_mime            # camera RAW files are TIFF containers
        if magic_mime == "application/pdf" and ext == ".ai":
            d.kind = "design"
        if magic_mime in ("video/mp4", "audio/mp4", "video/quicktime", "video/x-m4v", "video/3gpp") and ext_kind in ("audio", "video"):
            d.kind = ext_kind            # .m4a/.m4b are MP4 containers
            d.mime = ext_mime or magic_mime
        if magic_mime in ("audio/ogg", "application/ogg", "video/ogg") and ext_kind in ("audio", "video"):
            d.kind = ext_kind; d.mime = ext_mime or magic_mime
        if magic_mime == "video/webm" and ext in (".weba",):
            d.kind = "audio"
        if magic_mime == "video/x-matroska" and ext == ".mka":
            d.kind = "audio"
        if magic_mime == "application/x-bplist" and ext == ".webarchive":
            d.kind, d.mime, d.subtype = "document", "application/x-webarchive", "webarchive"
        if magic_mime in ("application/gzip", "application/x-bzip2", "application/x-xz", "application/zstd") and ext == ".svgz":
            d.kind, d.mime = "image", "image/svg+xml"
        if ext_kind and d.kind != ext_kind and ext not in ("", ".ts") and not (d.container == "zip" and d.subtype == "zip"):
            # disagreement between content and extension
            same_family = {d.kind, ext_kind} <= {"archive", "app"} or {d.kind, ext_kind} <= {"design", "image", "pdf", "document"} and ext in (".ai", ".eps", ".psd", ".psb")
            if not same_family:
                d.ext_mismatch = True
                d.notes.append(f"extension {ext} suggests {ext_kind}, content is {d.mime}")
        return d

    # 4. no magic: text or unknown binary
    is_text, enc = sniff_text(head)
    if is_text:
        d.is_text, d.encoding = True, enc
        try:
            text = head.decode(enc or "utf-8", "replace")
        except LookupError:
            text = head.decode("utf-8", "replace")
        if st.st_size == 0:
            d.kind = ext_kind if ext_kind in ("text", "code", "data") else "text"
            d.mime, d.source = ext_mime or "text/plain", "extension" if ext_kind else "text"
            d.notes.append("empty file")
            lang = sift_langs.detect_language(name, None)
            if lang:
                d.language, d.lang_type = lang.name, lang.type
            return d
        sig = _text_signature(head, text)
        lang = sift_langs.detect_language(name, text)
        if lang:
            d.language, d.lang_type = lang.name, lang.type
        if sig and not (lang and lang.type == "programming" and lang.source != "pygments" and sig[0] in ("xml", "eml")):
            d.subtype, d.mime, d.kind = sig
            d.source = "text"
            if sig[0] in ("html", "xml", "svg", "plist") and not d.language:
                d.language, d.lang_type = ("HTML", "markup") if sig[0] == "html" else ("XML", "data")
            if ext_kind and ext_kind != d.kind and ext_kind not in ("text", "code", "data", "document") and ext:
                d.ext_mismatch = True
                d.notes.append(f"extension {ext} suggests {ext_kind}, content is {d.mime}")
            return d
        d.source = "text"
        if lang:
            if lang.name in _SPREADSHEET_LANGS:
                d.kind = "spreadsheet"
            elif lang.name in _DOC_LANGS:
                d.kind = "document"
            elif lang.name in _DATA_LANGS or lang.type == "data":
                d.kind = "data"
            elif lang.name in _PROSE_LANGS or lang.type == "prose":
                d.kind = "text"
            else:
                d.kind = "code"
            if lang.name == "Text":
                d.mime = "text/plain"
            elif ext_mime and ext_mime.startswith(("text/", "application/")):
                d.mime = ext_mime
            else:   # e.g. mimetypes maps .ts -> video/mp2t; never use a media mime for a text file
                d.mime = "text/x-" + lang.name.lower().replace(" ", "-").replace("+", "p").replace("#", "sharp")
            if lang.name == "Jupyter Notebook":
                d.kind, d.subtype = "code", "ipynb"
        else:
            d.kind = ext_kind if ext_kind in ("text", "data", "code", "spreadsheet", "document", "email") else "text"
            d.mime = ext_mime if (ext_mime and (ext_mime.startswith("text/") or ext_kind in ("data", "spreadsheet", "email"))) else "text/plain"
        if ext_kind in ("image", "video", "audio", "pdf", "archive", "font", "presentation") and ext not in (".svg", ".ts"):
            d.ext_mismatch = True
            d.notes.append(f"extension {ext} suggests {ext_kind}, content is plain text")
            d.kind = "text" if not lang else d.kind
        return d

    # 5. unknown binary -> extension
    d.source = "extension" if ext_kind else "unknown"
    d.kind = ext_kind or "other"
    d.mime = ext_mime or "application/octet-stream"
    if d.kind in ("text", "code") and ext not in (".ts",):
        # extension claims text but content is binary
        d.ext_mismatch = True
        d.kind = "other"
        d.notes.append(f"extension {ext} suggests text, content is binary")
    if ext == ".ts":  # binary .ts that did not match the MPEG-TS sync pattern
        d.kind, d.mime = "video", "video/mp2t"
    return d


if __name__ == "__main__":
    import sys
    for p in sys.argv[1:]:
        r = detect(p)
        print(f"{r.name:32} kind={r.kind:12} mime={r.mime:45} lang={r.language} sub={r.subtype} enc={r.encoding} "
              f"src={r.source}{' MISMATCH' if r.ext_mismatch else ''}")
