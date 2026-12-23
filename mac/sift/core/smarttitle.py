"""Junk-name detection and smart titles (docs/SPEC.md §11.5). Twin: engine/core/smarttitle.js
(vectors: smarttitle.json). Dates use English month abbreviations in the given IANA time zone."""
from __future__ import annotations

import datetime as dt
import math
import re
from typing import Any, Optional

from sift.core import dates as _dates

JUNK_PATTERNS = [re.compile(p, re.I) for p in (
    r"^(?:IMG|DSC|DSCN|DSCF|PXL|MVIMG|VID|MOV|GOPR|DJI|P\d{3,})[_-]?\d{3,}",
    r"^(?:Screen ?Shot|Screenshot|Screen Recording) \d{4}-\d{2}-\d{2}",
    r"^Screenshot_\d{8}[-_]\d{6}",
    r"^CleanShot \d{4}-\d{2}-\d{2}",
    r"^WhatsApp (?:Image|Video|Audio) \d{4}-\d{2}-\d{2} at ",
    r"^(?:PHOTO|VIDEO|AUDIO)-\d{4}-\d{2}-\d{2}-",
    r"^GMT\d{8}-\d{6}_Recording",
    r"^(?:Untitled|untitled|Document|Unbenannt|Sans titre)(?: ?\d+)?$",
    r"^(?:New Recording|Recording)(?: \d+)?$",
    r"^(?:scan|Scan)[_ -]?\d*$",
    r"^[0-9a-f]{8}-[0-9a-f]{4}-",
    r"^\d{6,}$",
    r"^(?:download|file|image|photo|video|audio|doc|document)\d*(?: ?\(\d+\))?$",
    r"^(?:final|draft|copy|new)(?:[ _-]?(?:v?\d+|final|copy))*$",
)]
MONTHS = ("Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec")
DOC_KINDS = ("document", "pdf", "text", "ebook", "email", "spreadsheet", "presentation")
_TRAIL = re.compile(r"[\s.,;:!?\-\u2013\u2014_·•|/\\]+$")
_LEAD = re.compile(r"^[\s\-\u2013\u2014_·•|#*>]+")
_WORD = re.compile(r"[^\W_]+(?:['\u2019][^\W_]+)*", re.U)
# A title is shown everywhere, so it never holds a secret (docs/V2-PLAN.md section 9). ASCII case folding only (twin: /i).
# 'password' and 'cardnumber' count inside a longer word too (WiFiPassword, passwords, password1); 'pin' and 'iban' do not
# (spinning, Ibanez). A digit may follow any of them: it is an index (password1:) or the value itself (PIN4821).
_SECRET = re.compile(
    r"(pass(?:w[o0]r[dt]|wd|code|phrase)s?(?!less)|cardnumbers?|(?<![a-z0-9])(?:pass[ _-](?:word|code|phrase)s?(?![a-z])"
    r"|(?:wi-?fi|wlan|user|admin|my)?(?:pass|pwds?)(?![a-z])|pin(?:codes?|s)?(?![a-z])|ibans?(?![a-z])|iban(?=[a-z]{2} ?[0-9])"
    r"|card[ _-]?(?:numbers?|nums?|nr|nos?\.?)(?![a-z])|card ?#(?=[^a-z0-9]*(?:[0-9]{4}|$))|cv[vc]2?s?(?![a-z])))", re.I | re.A)
_WIFI = re.compile(r"(?:wi-?fi|(?<![a-z0-9])(?:wi fi|wlan|wireless|network|ssid))(?:(?![a-z0-9])|(?=pass|pwd))", re.I | re.A)
_SECRET_VALUE = re.compile(
    r" ?(?:codes?|numbers?)? ?(?:(?:is|are|was) |[=:#\uff1a] ?|[\-\u2013\u2014] )[^ ]|[ (]?[^ ]*[0-9]"
    r"|(?: ?\([^)]*\)| (?:for|to|of|on)(?: [^ :=\uff1a]+){1,5})(?: (?:is|are|was) | ?[:=\uff1a] ?)[^ ]", re.I | re.A)
_SECRET_FIRST = re.compile(r"(?<![a-z0-9])(?:is|are|was) [a-z' -]*$", re.I | re.A)      # '<value> is the wifi password'
# 'pass' alone is mostly a ticket or a result: it counts after a Wi-Fi word, before ':' or '=', or with a code as its line
_PASS_AFTER = re.compile(r"(?<![a-z0-9])(?:wi[ -]?fi|wlan|wireless|router|login|admin)[ _-]$", re.I | re.A)
_PASS_SET = re.compile(r" ?[0-9]{0,2} ?[:=\uff1a]", re.A)
_PASS_CODE = re.compile(r" [^ ]*[0-9][^ ]*", re.A)
_PASS_OTHER = re.compile(r"(?<![a-z0-9])(?:boarding|bus|day|season|ski|lift|gate|travel|train|rail|metro|tram|ferry|museum|city|park|parking"
                         r"|press|hall|gym|festival|event|concert|weekend|weekly|monthly|annual|mountain|tests?|checks?)[ -]$", re.I | re.A)
# the same secrets by other names, looked for when no word above gives a value: a password in other languages, a Wi-Fi key,
# a security or door code (the last two only with a value or alone on their line), and a card number without any label
_WORD_ABROAD = re.compile(
    r"contrase(?:[\u00f1\u00d1]|n\u0303?)as?(?![a-z])|kennw(?:o|[\u00f6\u00d6])rt(?:er)?|wachtwoord(?:en)?|mots? de passe|palavras?[ -]passe|(?<![a-z0-9])senhas?(?![a-z])"
    r"|\u5bc6\u7801|\u5bc6\u78bc|\u30d1\u30b9\u30ef\u30fc\u30c9|\ube44\ubc00\ubc88\ud638", re.I | re.A)
_VALUE_ABROAD = re.compile(
    r" (?:es|son|is|ist|sind|lautet|est|sont|[\u00e9\u00c9]) [^ ]|(?: [^ :=\uff1a]+){1,5} ?[:=\uff1a] ?[^ ]", re.I | re.A)
_WIFI_KEY = re.compile(
    r"(?<![a-z0-9])(?:wpa[23]?|wep|wi[ -]?fi|wlan|wireless|network|router)[ _-]?(?:psk |security |network )?keys?(?![a-z])"
    r"|(?<![a-z0-9])wpa[23]?[ -]?psk(?= ?[:=\uff1a])", re.I | re.A)
_CODE = re.compile(r"(?<![a-z0-9])(?:security|access|entry|door|gate|alarm) ?codes?(?![a-z])", re.I | re.A)
# 13 to 19 digits in the groups cards are printed in, or in one piece with the length of a card that starts so
_CARD = re.compile(
    r"(?<![0-9+])(?:[2-6][0-9]{3}(?:[ .-][0-9]{4}){3}(?:[ .-]?[0-9]{1,3})?|3[0-9]{3}[ .-][0-9]{6}[ .-][0-9]{4,5}|4[0-9]{3}(?:[ .-][0-9]{3}){3}"
    r"|4[0-9]{12}|3[068][0-9]{12}|3[47][0-9]{13}|[2-6][0-9]{15}|[4-6][0-9]{16,18})(?![0-9])", re.A)
_CARD_NOT = re.compile(
    r"(?<![a-z])(?:orders?|invoice|tracking|parcel|shipment|booking|ref|reference|serial|isbn|ean|imei|tel|telephone|phone|mobile|whatsapp|fax|call)"
    r"(?: ?(?:no|nr|number|id))?[ .:=#\uff1a]*$", re.I | re.A)
_INDEX = re.compile(r" ?[0-9]{1,2}(?![0-9])", re.A)
_PIN_WORD = re.compile(r"[^A-Za-z]*(?:codes?|numbers?|no\.?)?[^A-Za-z]*", re.I | re.A)


def stem_of(name: str) -> str:
    i = (name or "").rfind(".")
    return name[:i] if i > 0 else (name or "")


def is_junk(name: str) -> bool:
    stem = stem_of(name or "").strip()
    return any(p.search(stem) for p in JUNK_PATTERNS)


_EPOCH = dt.datetime(1970, 1, 1, tzinfo=dt.timezone.utc)


def local_dt(ts: float, tz: Optional[str] = None) -> dt.datetime:
    if tz:
        try:
            from zoneinfo import ZoneInfo
            return (_EPOCH + dt.timedelta(seconds=ts)).astimezone(ZoneInfo(tz))      # fromtimestamp: no year before 1970 on Windows
        except Exception:
            pass
    return _dates._local(ts)


def fmt_ymd(ts: float, tz: Optional[str] = None) -> str:
    d = local_dt(ts, tz)
    return f"{d.year:04d}-{d.month:02d}-{d.day:02d}"


def fmt_day(ts: float, tz: Optional[str] = None) -> str:
    d = local_dt(ts, tz)
    return f"{d.day} {MONTHS[d.month - 1]} {d.year}"


def fmt_clock(sec: float) -> str:
    s = int(round(sec))
    h, rem = divmod(s, 3600)
    m, s = divmod(rem, 60)
    return f"{h}:{m:02d}:{s:02d}" if h else f"{m}:{s:02d}"


def fmt_minutes(sec: float) -> str:
    if sec < 60:
        return f"{int(round(sec))} s"
    return f"{max(1, int(round(sec / 60)))} min"


def clean(s: Optional[str]) -> str:
    if not s:
        return ""
    s = re.sub(r"\s+", " ", s.replace("\x02", "").replace("\x03", "")).strip()
    s = _LEAD.sub("", s)
    s = _TRAIL.sub("", s)
    return s.strip()


def _ok(s: str) -> bool:
    return 3 <= len(s) <= 80


def _words(s: str) -> int:
    return len(_WORD.findall(s or ""))


def _readable(s: str) -> bool:
    """Does an OCR line read like words? Stray shapes in a photo come out as "np cg y | , 4" or "IR ee ee ae": such a line
    never names the file. At least two words, and half of all, must have 3 letters (not one letter repeated), be a
    number of 2 digits or hold a letter of another script; one of them must have 4 characters."""
    toks = _WORD.findall(s or "")
    good = [t for t in toks if any(ord(c) >= 0x370 for c in t) or re.fullmatch(r"[0-9]{2,}", t)
            or (len(t) >= 3 and len(set(t.casefold())) >= 2)]
    return (len(good) >= 2 and 2 * len(good) >= len(toks)
            and any(len(t) >= 4 or any(ord(c) >= 0x370 for c in t) for t in good))


def _named_secret(text: str) -> Optional[tuple[str, str, bool, bool]]:
    """The first secret named in a line -> (label, rest of the line after the word, does the line hold its value?, is the
    word a plural?), or None. 'pin' counts in capitals, with a value after it or alone on its line ('Pin this message' is a
    sentence), 'card no' only the last two ways ('this card no longer works'), 'pass' as said at _PASS_AFTER."""
    for m in _SECRET.finditer(text):
        w = re.sub(r"[ _-]", "", m.group(1).lower())
        before = text[:m.start()]
        rest = text[m.end():]
        digit = bool(re.search(r"[0-9]", rest))
        given = bool(_SECRET_VALUE.match(rest) or _SECRET_FIRST.search(before))
        many = w.endswith("s") and not w.endswith("pass")
        if ((w.startswith("pin") and not m.group(1).startswith("PIN")) or w.startswith("cardno")) and not (
                digit or given) and not _PIN_WORD.fullmatch(before + rest):
            continue
        if w == "pass" and not (
                _PASS_AFTER.search(before)
                or (_PASS_SET.match(rest) and not _PASS_OTHER.search(before) and "fail" not in text.lower())
                or (not re.search(r"[A-Za-z0-9]", before) and _PASS_CODE.fullmatch(rest))):
            continue
        if "passcode" in w:
            return "Passcode", rest, given, many
        if "pass" in w or "pwd" in w:
            return ("Wi-Fi password" if _WIFI.search(text) else "Password"), rest, given, many
        if w.startswith("pin"):
            return "PIN code", rest, given or digit, many
        return ("Bank account (IBAN)" if w.startswith("iban") else "Payment card"), rest, given or digit, many
    return None


def _luhn(digits: str) -> bool:
    """The check digit of a card number."""
    total = 0
    for i, c in enumerate(reversed(digits)):
        n = int(c) * (1 + i % 2)
        total += n - 9 if n > 9 else n
    return total % 10 == 0


def _other_secret(text: str) -> Optional[tuple[str, str, bool, bool]]:
    """Like _named_secret, for the names at _WORD_ABROAD. A card number must have the right check digit and must not follow
    a word like 'order' or 'tel'. Digits after its 16 can be a date or a CVV ('4111 1111 1111 1111 12/29')."""
    for m in _CARD.finditer(text):
        digits = re.sub(r"[ .-]", "", m.group(0))
        if (_luhn(digits) or (digits != m.group(0) and _luhn(digits[:16]))) and not _CARD_NOT.search(text[:m.start()]):
            return "Payment card", m.group(0), True, False
    for rx, label in ((_WORD_ABROAD, "Password"), (_WIFI_KEY, "Wi-Fi password"), (_CODE, "Security code")):
        m = rx.search(text)
        if not m:
            continue
        rest = text[m.end():]
        abroad = rx is _WORD_ABROAD
        given = bool(_SECRET_VALUE.match(rest) or (abroad and _VALUE_ABROAD.match(rest)))
        if abroad or given or _bare_label(rest):
            w = m.group(0).lower()
            return "Wi-Fi password" if abroad and _WIFI.search(text) else label, rest, given, w.endswith("s") or w.startswith("mots")
    return None


def _secret_label(text: str) -> Optional[tuple[str, str, bool, bool]]:
    """The secret a line names, one with its value first."""
    text = text or ""
    got = _named_secret(text)
    if got and got[2]:
        return got
    other = _other_secret(text)
    return other if other and (other[2] or not got) else got


def _bare_label(rest: str) -> bool:
    """Nothing but an index ('Password 1') and punctuation after the word: its value is on the next line."""
    return not re.search(r"[^\s.,:;=#*\-\u2013\u2014\uff1a]", _INDEX.sub("", rest, count=1) if _INDEX.match(rest) else rest)


def _hold(got: Optional[tuple[str, str, bool, bool]], held: Optional[tuple[str, bool]]) -> Optional[tuple[str, bool]]:
    """The label that covers the next line after a line without a title -> (label, does it stay?). A plural on its own line
    ('Passwords:') heads a list, so it covers every line below it."""
    if got and _bare_label(got[1]):
        return got[0], got[3]
    return held if held and held[1] else None


def _spoken_secret(text: str) -> Optional[str]:
    """The label when the text gives a secret away ('the wifi password is ...', 'PIN 4821'), else None: a title like
    'Password policy for employees' is no secret."""
    got = _secret_label(text)
    return got[0] if got and got[2] else None


def media_title(file: dict, tz: Optional[str] = None, for_name: bool = False) -> Optional[str]:
    """§11.5 rule 7. Titles carry the day, not the clock time. for_name=True drops the date and keeps the clock with '.',
    so names suggested for the photos of one day differ (used by naming.suggest_name)."""
    kind = file.get("kind")
    ts = float(file.get("best_date") or 0)
    sep = " " if for_name else " \u00b7 "
    if kind == "image":
        head = "Screenshot" if int(file.get("cats") or 0) & 1 else "Photo"
        d = local_dt(ts, tz)
        clock = f"{d.hour:02d}:{d.minute:02d}"
        parts = [head, clock.replace(":", ".") if for_name else fmt_day(ts, tz)]
        if file.get("camera"):
            parts.append(str(file["camera"]))
        return sep.join(parts)
    if kind == "audio":
        head = "Recording" if int(file.get("cats") or 0) & 16 else "Audio"
        parts = [head]
        if file.get("duration"):
            parts.append(fmt_minutes(float(file["duration"])))
        if not for_name:
            parts.append(fmt_day(ts, tz))
        return sep.join(parts)
    if kind == "video":
        parts = ["Video"]
        if file.get("duration"):
            c = fmt_clock(float(file["duration"]))
            parts.append(c.replace(":", ".") if for_name else c)
        if not for_name:
            parts.append(fmt_day(ts, tz))
        return sep.join(parts)
    return None


def _first_sentence(text: str, min_words: int = 4, cut: int = 60) -> Optional[str]:
    """The first sentence of at least min_words words, cut to `cut`; the label alone when it gives a secret away."""
    held = None
    for sent in re.split(r"(?<=[.!?])\s+|\n+", text or ""):
        s = clean(sent)
        if _words(s) >= min_words:
            secret = held[0] if held else _spoken_secret(s)
            if secret:
                return secret
            if len(s) > cut:
                piece = s[:cut]
                sp = piece.rfind(" ")
                if sp > 10:
                    piece = piece[:sp]
                s = clean(piece) + "\u2026"
            return s
        if s:                                         # 'Password:' and its value in the next sentence
            held = _hold(_secret_label(s), held)
    return None


def _box_area(b: Any) -> float:
    if isinstance(b, str):
        import json
        try:
            b = json.loads(b)
        except ValueError:
            return 0.0
    if not isinstance(b, (list, tuple)) or len(b) < 4:
        return 0.0
    return float(b[2]) * float(b[3])


def _box_top(b: Any) -> float:
    if isinstance(b, str):
        import json
        try:
            b = json.loads(b)
        except ValueError:
            return math.inf
    if not isinstance(b, (list, tuple)) or len(b) < 4:
        return math.inf
    return float(b[1])


def smart_title(file: dict, doc: dict, segments: dict, labels: list, tz: Optional[str] = None,
                shared: Optional[dict] = None) -> Optional[str]:
    """First rule of §11.5 that yields 3–80 characters. SPEC-GAP: rule 2 needs the language display name;
    it is taken from optional `file.lang` (languages.json id), else the symbol alone."""
    doc = doc or {}
    segments = segments or {}
    kind = file.get("kind")
    name = str(file.get("name") or "")
    # 1. embedded title
    et = clean(file.get("embedded_title"))
    if et and not is_junk(et) and et.casefold() != stem_of(name).casefold() and _ok(et):
        return _spoken_secret(et) or et
    # 2. code: first symbol in line order
    if kind == "code":
        syms = sorted([s for s in segments.get("symbol") or [] if s.get("symbol")],
                      key=lambda s: (s.get("line") or 0, s.get("char_start") or 0))
        if syms:
            sym = str(syms[0]["symbol"])
            lang_name = None
            if file.get("lang"):
                from sift.core import lang as _lang
                lang_name = _lang.display_name(str(file["lang"]), shared)
            t = clean(f"{sym} ({lang_name})" if lang_name else sym)
            if _ok(t):
                return t
    # 3. document: first non-empty line with ≥ 3 words
    if kind in DOC_KINDS:
        held = None                                  # the label of a secret whose value is on the next line
        for line in str(doc.get("content_head") or "").split("\n"):
            t = clean(line)
            if t and _words(t) >= 3:
                secret = held[0] if held else _spoken_secret(t)
                if secret:
                    return secret
                if _ok(t):
                    return t
                break
            if t:
                held = _hold(_secret_label(t), held)
    # 4. image: OCR line with the largest box (screenshots: the top-most line) that reads like words
    if kind == "image":
        ocr = str(doc.get("ocr") or "")
        shot = int(file.get("cats") or 0) & 1
        segs = [(s, clean(ocr[int(s["char_start"]):int(s["char_end"])])) for s in segments.get("ocr") or []
                if s.get("box") is not None]
        # a line that names a secret is titled by its label alone, and so is the line below a label without a value
        labels_of: dict[int, str] = {}
        held = None
        for s, t in sorted(segs, key=lambda st: st[0]["char_start"]):
            got = _secret_label(t)
            if got:
                labels_of[id(s)] = got[0]
                held = _hold(got, held) or (None if got[2] else (got[0], False))
            elif t:
                if held:
                    labels_of[id(s)] = held[0]
                held = _hold(None, held)
        lines = []
        for s, t in segs:
            label = labels_of.get(id(s))
            if label:
                card = " card" if not shot and label in ("Wi-Fi password", "Password", "Passcode") else ""
                lines.append((s, label + card))
            elif _readable(t) and _ok(t):
                lines.append((s, t))
        if lines:
            if shot:
                lines.sort(key=lambda st: (_box_top(st[0].get("box")), st[0]["char_start"]))
            else:
                lines.sort(key=lambda st: (-_box_area(st[0].get("box")), st[0]["char_start"]))
            return lines[0][1]
    # 5. audio/video: first transcript sentence with ≥ 4 words
    if kind in ("audio", "video"):
        t = _first_sentence(str(doc.get("transcript_head") or ""))
        if t and _ok(t):
            return t
    # 6. labels
    from sift.core import shared as _shared
    min_c = float(_shared.C(shared, "labels.minShowConfidence", 0.6))
    top = sorted([l for l in labels or [] if float(l.get("confidence") or 0) >= min_c and not l.get("dismissed")],
                 key=lambda l: (-float(l["confidence"]), str(l["label"])))[:2]
    if top:
        t = clean(", ".join(str(l["label"]).replace("_", " ") for l in top))
        if _ok(t):
            return t
    # 7. media metadata
    return media_title(file, tz)
