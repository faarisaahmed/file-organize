"""Standard MIDI Files (docs/SPEC.md §7.1): what a .mid/.midi/.kar/.rmi file says about itself, for the `meta` stage.
Twin: engine/core/midi.js (vectors: midi.json, made by tools/gen_vectors_midi.py).

    parse(data, more=False) -> dict | None    None: not a readable MIDI file. Never raises on bad bytes.
    meta_text(info) -> str                    the searchable words (doc_text.meta)
    is_midi(file) -> bool                     file: a files row (dict or FileRow); these are never sent to speech-to-text

`parse` reads formats 0, 1 and 2, running status, tempo changes, SMPTE time and the RIFF "RMID" wrapper. The bytes are
untrusted: every step moves forward by at least one byte, lengths are checked against the chunk, and MAX_BYTES,
MAX_EVENTS, MAX_TRACKS and the text limits bound the work. A track that breaks off is kept up to there (`damaged`);
stopping at a limit sets `limited`, and the length is then unknown (null). All times are whole milliseconds computed with
integers, so both languages give the same number.

Text is UTF-8, else Latin-1. Lyrics are put together per track, in time order: "Hal-" "le-" "lu-" "jah" is one word, a
line break in the file (or karaoke's '/' and '\\') starts a line, and in files without any spaces every syllable without a
hyphen is a word. In karaoke files (.kar) the words are text events and '@T' names the song.
"""
from __future__ import annotations

import re
from bisect import bisect_right
from typing import Any, Optional

from sift.core import smarttitle

MIME = "audio/midi"
EXTS = ("mid", "midi", "kar", "rmi")
MAX_BYTES = 8 << 20
MAX_EVENTS = 400_000
MAX_TRACKS = 1024
MAX_MS = 24 * 3600 * 1000            # a longer "piece" is a broken delta time: length unknown
MAX_LIST = 128                       # names, texts, markers: entries of one list
MAX_NAME_CP = 300
RAW_TEXT_CP = 200_000                # text kept while reading
LINE_CP = 400
LYRICS_CP = 20_000
LYRICS_LINES = 1000
META_CP = 40_000
DEFAULT_TEMPO = 500_000              # microseconds per quarter note (120 BPM) until the file says otherwise

GM = (
    "Acoustic Grand Piano", "Bright Acoustic Piano", "Electric Grand Piano", "Honky-tonk Piano", "Electric Piano 1",
    "Electric Piano 2", "Harpsichord", "Clavinet", "Celesta", "Glockenspiel", "Music Box", "Vibraphone", "Marimba",
    "Xylophone", "Tubular Bells", "Dulcimer", "Drawbar Organ", "Percussive Organ", "Rock Organ", "Church Organ",
    "Reed Organ", "Accordion", "Harmonica", "Tango Accordion", "Acoustic Guitar (nylon)", "Acoustic Guitar (steel)",
    "Electric Guitar (jazz)", "Electric Guitar (clean)", "Electric Guitar (muted)", "Overdriven Guitar",
    "Distortion Guitar", "Guitar Harmonics", "Acoustic Bass", "Electric Bass (finger)", "Electric Bass (pick)",
    "Fretless Bass", "Slap Bass 1", "Slap Bass 2", "Synth Bass 1", "Synth Bass 2", "Violin", "Viola", "Cello",
    "Contrabass", "Tremolo Strings", "Pizzicato Strings", "Orchestral Harp", "Timpani", "String Ensemble 1",
    "String Ensemble 2", "Synth Strings 1", "Synth Strings 2", "Choir Aahs", "Voice Oohs", "Synth Voice",
    "Orchestra Hit", "Trumpet", "Trombone", "Tuba", "Muted Trumpet", "French Horn", "Brass Section", "Synth Brass 1",
    "Synth Brass 2", "Soprano Sax", "Alto Sax", "Tenor Sax", "Baritone Sax", "Oboe", "English Horn", "Bassoon",
    "Clarinet", "Piccolo", "Flute", "Recorder", "Pan Flute", "Blown Bottle", "Shakuhachi", "Whistle", "Ocarina",
    "Lead 1 (square)", "Lead 2 (sawtooth)", "Lead 3 (calliope)", "Lead 4 (chiff)", "Lead 5 (charang)",
    "Lead 6 (voice)", "Lead 7 (fifths)", "Lead 8 (bass + lead)", "Pad 1 (new age)", "Pad 2 (warm)",
    "Pad 3 (polysynth)", "Pad 4 (choir)", "Pad 5 (bowed)", "Pad 6 (metallic)", "Pad 7 (halo)", "Pad 8 (sweep)",
    "FX 1 (rain)", "FX 2 (soundtrack)", "FX 3 (crystal)", "FX 4 (atmosphere)", "FX 5 (brightness)", "FX 6 (goblins)",
    "FX 7 (echoes)", "FX 8 (sci-fi)", "Sitar", "Banjo", "Shamisen", "Koto", "Kalimba", "Bagpipe", "Fiddle", "Shanai",
    "Tinkle Bell", "Agogo", "Steel Drums", "Woodblock", "Taiko Drum", "Melodic Tom", "Synth Drum", "Reverse Cymbal",
    "Guitar Fret Noise", "Breath Noise", "Seashore", "Bird Tweet", "Telephone Ring", "Helicopter", "Applause",
    "Gunshot",
)
_MAJOR = ("Cb", "Gb", "Db", "Ab", "Eb", "Bb", "F", "C", "G", "D", "A", "E", "B", "F#", "C#")
_MINOR = ("Ab", "Eb", "Bb", "F", "C", "G", "D", "A", "E", "B", "F#", "C#", "G#", "D#", "A#")

_BLANK = re.compile("[\x00-\x20\x7f-\xa0\u2028\u2029\u3000\ufeff]+")
_BREAK = re.compile(r"\r\n|\r|\n")
_SPACES = " \t\xa0\u3000"
_JUNK = re.compile(r"(?:untitled.*|track ?[0-9]*|tempo(?: track| map)?|conductor(?: track)?|master(?: track)?|"
                   r"control(?: track)?|midi(?: out| file| track)?(?: ?[0-9]+)?|new song|no name|song|title|"
                   r"seq(?:uence)?[- ]?[0-9]*|[0-9]+|.*\.(?:midi?|kar|rmi))", re.I | re.A)


def _get(file: Any, key: str) -> Any:
    return file.get(key) if isinstance(file, dict) else getattr(file, key, None)


def is_midi(file: Any) -> bool:
    mime = _get(file, "mime")
    return mime == MIME if mime else str(_get(file, "ext") or "").lower() in EXTS


def _u32(d: bytes, p: int) -> int:
    return int.from_bytes(d[p:p + 4], "big")


def _vlq(d: bytes, p: int, end: int) -> tuple[int, int]:
    """(value, next position); position -1 when it runs past `end` or is longer than the four bytes allowed."""
    v = 0
    for q in range(p, min(p + 4, end)):
        b = d[q]
        v = v << 7 | b & 0x7F
        if b < 0x80:
            return v, q + 1
    return 0, -1


def _decode(b: bytes) -> str:
    try:
        return b.decode("utf-8")
    except UnicodeDecodeError:
        return b.decode("latin-1")


def clean(s: str, limit: int = MAX_NAME_CP) -> str:
    return _BLANK.sub(" ", s).strip(" ")[:limit].rstrip(" ")


def _body(d: bytes) -> Optional[tuple[int, int]]:
    """(start, end) of the MIDI bytes: the file itself, or the `data` chunk of a RIFF "RMID" file."""
    if d[:4] == b"MThd":
        return 0, len(d)
    if d[:4] != b"RIFF" or d[8:12] != b"RMID":
        return None
    p = 12
    for _ in range(64):
        if p + 8 > len(d):
            return None
        n = int.from_bytes(d[p + 4:p + 8], "little")
        if d[p:p + 4] == b"data":
            return (p + 8, min(len(d), p + 8 + n)) if d[p + 8:p + 12] == b"MThd" else None
        p += 8 + n + (n & 1)
    return None


def _clock(division: int) -> Optional[tuple[int, int, bool]]:
    """(units per tick, units per millisecond, SMPTE?). For the usual division the units per tick are the tempo."""
    if division < 0x8000:
        return (DEFAULT_TEMPO, division * 1000, False) if division else None
    fps, per_frame = 256 - (division >> 8), division & 0xFF
    if not per_frame or fps not in (24, 25, 29, 30):
        return None
    return (1001, 30 * per_frame, True) if fps == 29 else (1000, fps * per_frame, True)


def _lyric_lines(events: list[tuple[int, str]]) -> list[tuple[int, str]]:
    """Syllables [(tick, text)] of one track -> lines [(tick, text)]."""
    spaced = False
    for _, raw in events:
        s = raw.strip("\r\n")
        if s and s != "-" and (s[0] in _SPACES or s[-1] in _SPACES):
            spaced = True
            break
    out: list[tuple[int, str]] = []
    cur, n, at = "", 0, 0

    def flush() -> None:
        nonlocal cur, n
        t = clean(cur, LINE_CP)
        if t:
            out.append((at, t))
        cur, n = "", 0

    for tick, raw in events:
        if raw[:1] in ("/", "\\"):
            flush()
            raw = raw[1:]
        for i, p in enumerate(_BREAK.split(raw)):
            if i or n >= LINE_CP:
                flush()
            if not p or p in ("_", "-"):
                continue
            if not cur:
                at = tick
            elif cur[-1] == "-" and len(cur) > 1 and cur[-2] not in _SPACES and p[0] not in _SPACES:
                cur = cur[:-1]                      # a word sung over several notes
            elif not spaced:
                cur += " "
            p = p[:LINE_CP]
            cur += p
            n += len(p)
    flush()
    return out


def _unique(items: list[str], limit: int = MAX_LIST) -> list[str]:
    seen: dict[str, None] = {}
    for s in items:
        s = clean(s)
        if s and s not in seen and len(seen) < limit:
            seen[s] = None
    return list(seen)


def _bpm(tempo: int) -> int:
    return (120_000_000 + tempo) // (2 * tempo)


def parse(data: bytes, more: bool = False) -> Optional[dict]:
    """`more`: the file is longer than `data` (the caller read MAX_BYTES of it)."""
    if len(data) > MAX_BYTES:
        data, more = data[:MAX_BYTES], True
    span = _body(data)
    if span is None:
        return None
    start, stop = span
    head = _u32(data, start + 4)
    if start + 14 > stop or head < 6:
        return None
    fmt = data[start + 8] << 8 | data[start + 9]
    clock = _clock(data[start + 12] << 8 | data[start + 13])
    if fmt > 2 or clock is None:
        return None
    rate, per_ms, smpte = clock

    limited, damaged = more, False
    events = tracks = notes = 0
    text_left = RAW_TEXT_CP
    last_tick = 0                                   # the end of the longest track (format 2: of all, one after another)
    first_note = -1
    tempos: list[tuple[int, int]] = []              # (tick, microseconds per quarter)
    explicit = False
    played: list[tuple[int, int, int]] = []         # (tick, channel, program or -1 = a note)
    texts: list[tuple[int, int, int, str]] = []     # (type, track, tick, text)
    noted: set[int] = set()                         # tracks with notes
    key = signature = None

    p = start + 8 + head
    while p + 8 <= stop:
        size, chunk = _u32(data, p + 4), data[p:p + 4]
        p += 8
        end = p + size
        cut = end > stop
        if cut:
            end = stop
        if chunk != b"MTrk":
            p = end
            continue
        if tracks == MAX_TRACKS or events >= MAX_EVENTS:
            limited = True
            break
        track, tracks = tracks, tracks + 1
        base = tick = last_tick if fmt == 2 else 0
        if base:
            tempos.append((base, rate))
        q, running, reached, bad = p, 0, base, cut
        while q < end:
            if events >= MAX_EVENTS:
                limited = True
                break
            delta, q = _vlq(data, q, end)
            if q < 0 or q >= end:
                bad = True
                break
            tick += delta
            s = data[q]
            if s >= 0x80:
                q += 1
                if s < 0xF0:
                    running = s
            elif running:
                s = running
            else:
                bad = True
                break
            events += 1
            if s < 0xF0:
                kind, ch = s >> 4, s & 15
                two = kind not in (12, 13)
                if q + 1 + two > end:
                    bad = True
                    break
                a, b = data[q], data[q + 1] if two else 0
                if (a | b) & 0x80:
                    bad = True
                    break
                q += 1 + two
                if kind == 9 and b:
                    notes += 1
                    noted.add(track)
                    if first_note < 0 or tick < first_note:
                        first_note = tick
                    played.append((tick, ch, -1))
                elif kind == 12:
                    played.append((tick, ch, a))
            elif s == 0xFF or s in (0xF0, 0xF7):
                t = -1
                if s == 0xFF:
                    t = data[q] if q < end else -1
                    q += 1
                n, q = _vlq(data, q, end)
                if q < 0 or q + n > end:
                    bad = True
                    break
                at, q = q, q + n
                if t == 0x2F:
                    reached = tick
                    break
                if 1 <= t <= 8:
                    if n and text_left > 0:
                        w = _decode(data[at:q])[:text_left]
                        text_left -= len(w)
                        texts.append((t, track, tick, w))
                elif t == 0x51 and n >= 3 and not smpte:
                    v = data[at] << 16 | data[at + 1] << 8 | data[at + 2]
                    if v:
                        tempos.append((tick, v))
                        explicit = True
                elif t == 0x58 and n >= 2 and signature is None and 0 < data[at] < 100 and data[at + 1] <= 6:
                    signature = f"{data[at]}/{1 << data[at + 1]}"
                elif t == 0x59 and n >= 2 and key is None and data[at + 1] <= 1:
                    sf = (data[at] + 128) % 256 - 128
                    if -7 <= sf <= 7:
                        key = f"{_MINOR[sf + 7]} minor" if data[at + 1] else f"{_MAJOR[sf + 7]} major"
            else:
                bad = True                      # system messages have no place in a file
                break
            reached = tick
        damaged = damaged or (bad and not (cut and more))
        last_tick = max(last_tick, reached)
        p = end
    if not tracks:
        return None

    # the clock: at `ticks[i]` the time is `units[i]` and runs on with `rates[i]` units per tick
    ticks, units, rates = [0], [0], [rate]
    for t, r in sorted(tempos, key=lambda x: x[0]):
        if t == ticks[-1]:
            rates[-1] = r
        else:
            units.append(units[-1] + (t - ticks[-1]) * rates[-1])
            ticks.append(t)
            rates.append(r)

    def ms(t: int) -> int:
        i = bisect_right(ticks, t) - 1
        return (2 * (units[i] + (t - ticks[i]) * rates[i]) + per_ms) // (2 * per_ms)

    total = ms(last_tick)
    tempo = None
    if explicit:
        from_tick = max(first_note, 0)
        now = _bpm(rates[bisect_right(ticks, from_tick) - 1])
        used = [_bpm(r) for i, r in enumerate(rates)
                if ticks[i] < last_tick and (i + 1 == len(ticks) or ticks[i + 1] > from_tick)] or [now]
        tempo = [now, min(used), max(used)]

    program = [0] * 16
    instruments: dict[str, None] = {}
    for _, ch, prog in sorted(played, key=lambda x: x[0]):
        if prog >= 0:
            program[ch] = prog
        else:
            instruments["Drums" if ch == 9 else GM[program[ch]]] = None

    karaoke = any(t == 1 and w[:2] in ("@K", "@T", "@L") for t, _, _, w in texts)
    sung = 5 if any(t == 5 for t, _, _, _ in texts) or not karaoke else 1
    words: dict[int, list[tuple[int, str]]] = {}
    said: dict[int, list[str]] = {k: [] for k in range(1, 9)}
    song: list[str] = []
    first_name = None
    for t, track, tick, w in texts:
        if t == 1 and karaoke and w[:1] == "@":
            if w[:2] == "@T":
                song.append(w[2:])
            if w[:2] in ("@T", "@I"):
                said[1].append(w[2:])
        elif t == sung:
            words.setdefault(track, []).append((tick, w))
        elif not (t == 1 and karaoke):
            said[t].append(w)
            if t == 3 and track == 0 and first_name is None:
                first_name = w
    lyrics: list[list] = []
    left = LYRICS_CP
    verses: set[str] = set()
    for track in sorted(words):
        lines = _lyric_lines(words[track])
        verse = "\n".join(t for _, t in lines)
        if verse in verses:
            continue                                # the same words again on another track
        verses.add(verse)
        for t, line in lines:
            if len(line) > left or len(lyrics) == LYRICS_LINES:
                left = 0
                break
            left -= len(line)
            lyrics.append([ms(t), line])

    title = None
    for w in song[:1] or ([first_name] if first_name and fmt < 2 and (tracks == 1 or 0 not in noted) else []):
        w = clean(w)
        if len(w) >= 2 and not _JUNK.fullmatch(w) and not smarttitle.is_junk(w):
            title = w
    return {
        "format": fmt, "tracks": tracks, "notes": notes, "durationMs": None if limited or not 0 < total <= MAX_MS else total,
        "title": title, "trackNames": _unique(said[3]), "instrumentNames": _unique(said[4] + said[8]),
        "instruments": list(instruments), "lyrics": lyrics, "texts": _unique(said[1]),
        "markers": _unique(said[6] + said[7]), "copyright": _unique(said[2]), "tempo": tempo, "timeSignature": signature,
        "key": key, "limited": limited, "damaged": damaged,
    }


def meta_text(info: dict) -> str:
    facts = ["MIDI"]
    if info["tempo"]:
        facts.append(f"{info['tempo'][0]} BPM")
    facts += [x for x in (info["timeSignature"], info["key"]) if x]
    lines = [info["title"], *info["trackNames"], *info["instrumentNames"], *(t for _, t in info["lyrics"]), *info["texts"],
             *info["markers"], *info["copyright"], ", ".join(info["instruments"]), ", ".join(facts)]
    seen: dict[str, None] = {}
    left = META_CP
    for s in lines:
        if s and s not in seen and len(s) <= left:
            seen[s] = None
            left -= len(s)
    return "\n".join(seen)
