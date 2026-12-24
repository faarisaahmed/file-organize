#!/usr/bin/env python3
"""Generate the MIDI vectors (docs/SPEC.md §6.10.6): mac/sift/core/midi.py is the source of truth, engine/core/midi.js must
give the same answer for every file, broken ones included.

    python tools/gen_vectors_midi.py            write tests/vectors/midi.json
    python tools/gen_vectors_midi.py --check    fail if it differs from a fresh generation

Every file is synthetic. An entry is {name, parts: [[base64, times], ...], out: info | null, text}; the bytes are the parts,
each repeated `times` times. The builders are also used by tests/py/formats/test_midi.py and by
tests/py/pipeline/test_midi_engine.py.
"""
from __future__ import annotations

import argparse
import base64
import json
import random
import struct
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "mac"))

from sift.core import midi  # noqa: E402

OUT = ROOT / "tests" / "vectors" / "midi.json"
END = b"\x00\xff\x2f\x00"


def vlq(n: int) -> bytes:
    out = [n & 0x7F]
    while n := n >> 7:
        out.insert(0, 0x80 | n & 0x7F)
    return bytes(out)


def meta(kind: int, body: bytes | str, delta: int = 0) -> bytes:
    body = body.encode() if isinstance(body, str) else body
    return vlq(delta) + bytes([0xFF, kind]) + vlq(len(body)) + body


def tempo(us: int, delta: int = 0) -> bytes:
    return meta(0x51, us.to_bytes(3, "big"), delta)


def program(n: int, ch: int = 0, delta: int = 0) -> bytes:
    return vlq(delta) + bytes([0xC0 | ch, n])


def note(key: int, ticks: int = 480, ch: int = 0, vel: int = 90, delta: int = 0) -> bytes:
    return vlq(delta) + bytes([0x90 | ch, key, vel]) + vlq(ticks) + bytes([0x80 | ch, key, 0])


def sung(words: list, delta: int = 240, kind: int = 5) -> bytes:
    return b"".join(meta(kind, w, delta if i else 0) for i, w in enumerate(words))


def track(*events: bytes, end: bytes = END) -> bytes:
    b = b"".join(events) + end
    return b"MTrk" + struct.pack(">I", len(b)) + b


def song(*tracks: bytes, fmt: int = 1, division: int = 480) -> bytes:
    return b"MThd" + struct.pack(">IHHH", 6, fmt, len(tracks), division) + b"".join(tracks)


def rmid(data: bytes, before: bytes = b"") -> bytes:
    b = b"RMID" + before + b"data" + struct.pack("<I", len(data)) + data
    return b"RIFF" + struct.pack("<I", len(b)) + b


def waltz() -> bytes:
    """The song of the engine and page tests: found by a track name ("Glockenspiel lead") and by a lyric ("silver lantern")."""
    return song(
        track(meta(3, "Harbour Waltz"), meta(2, "Written for the tests"), meta(0x58, b"\x03\x02\x18\x08"), meta(0x59, b"\x01\x00"),
              tempo(500_000), meta(6, "Second verse", 480 * 8), tempo(400_000)),
        track(meta(3, "Glockenspiel lead"), program(9), *(note(72 + k % 12, 460, delta=20) for k in range(0, 48, 3))),
        track(meta(3, "Low strings"), program(48, 1), *(note(43 + k, 1920, 1) for k in (0, 5, 7, 0))),
        track(meta(3, "Kit"), *(note(k, 240, 9) for k in (36, 42, 38, 42) * 8)),
        track(meta(3, "Words"), sung(["The ", "sil", "ver ", "lan", "tern ", "burns\r", "o", "ver ", "the ", "quay"], 480)))


def cases() -> list[tuple[str, list[tuple[bytes, int]]]]:
    one: list[tuple[str, bytes]] = []
    add = lambda name, data: one.append((name, data))      # noqa: E731
    w = waltz()
    add("waltz", w)
    add("format 0", song(track(meta(3, "Sea Song"), program(73), note(60), note(62), note(64)), fmt=0))
    add("running status", song(track(program(40), b"\x00\x90\x3c\x40\x60\x3c\x00\x00\x40\x40\x60\x40\x00"), fmt=0, division=96))
    add("running status after a meta event", song(track(b"\x00\x90\x3c\x40", meta(1, "hi", 10), b"\x20\x3c\x00"), fmt=0))
    add("format 2, one after another", song(track(tempo(250_000), note(60, 960)), track(note(62, 960)), track(tempo(1_000_000), note(64, 960)), fmt=2))
    for fps in (24, 25, 29, 30):
        add(f"SMPTE {fps}", song(track(tempo(250_000), note(60, 5000), note(61, 777)), fmt=0, division=(256 - fps) << 8 | 40))
    add("SMPTE 23 is unknown", song(track(note(60)), division=(256 - 23) << 8 | 40))
    add("SMPTE without ticks", song(track(note(60)), division=(256 - 25) << 8))
    add("division 0", song(track(note(60)), division=0))
    add("format 3", song(track(note(60)), fmt=3))
    add("tempo changes on two tracks", song(track(tempo(600_000), tempo(300_000, 960), tempo(300_001, 7)), track(tempo(450_000, 480), note(60, 3000))))
    add("tempo changes at one tick: the last counts", song(track(tempo(600_000), tempo(500_000), note(60, 960), tempo(0), tempo(1))))
    add("tempo after the first note", song(track(note(60), tempo(250_000), note(60))))
    add("no tempo", song(track(note(60, 481))))
    add("RMID", rmid(w))
    add("RMID with another chunk before", rmid(w, b"LIST\x03\x00\x00\x00abc\x00"))
    add("RMID without MIDI", rmid(b"nothing here"))
    add("RIFF of another kind", b"RIFF\x10\x00\x00\x00WAVEfmt " + bytes(20))
    add("unknown chunks", w[:14] + b"XFIH\x00\x00\x00\x04abcd" + w[14:] + b"tail")
    add("long header", b"MThd\x00\x00\x00\x08" + w[8:14] + b"\x01\x02" + w[14:])
    add("short header", b"MThd\x00\x00\x00\x04" + w[8:])
    # every instrument, in both groups of names; drums; a program set on another track
    add("all instruments", song(track(*(program(n, n % 9, 1) + note(60, 1, n % 9) for n in range(128)))))
    add("drums only", song(track(program(5, 9), note(36, 10, 9))))
    add("program on another track", song(track(program(19, 3)), track(note(60, 10, 3)), track(program(60, 3, 5), note(61, 10, 3))))
    add("program without notes", song(track(program(19, 3))))
    for sf in (-7, -2, 0, 3, 7, 8):
        add(f"key {sf}", song(track(meta(0x59, bytes([sf & 255, 0])), note(60)), track(meta(0x59, b"\x00\x01"))))
        add(f"minor key {sf}", song(track(meta(0x59, bytes([sf & 255, 1])), note(60))))
    add("strange signatures", song(track(meta(0x58, b"\x00\x02"), meta(0x58, b"\x07"), meta(0x58, b"\x07\x09"), meta(0x58, b"\x0c\x03\x18\x08"), meta(0x59, b"\x00\x07"), note(60))))
    # text
    add("UTF-8 and Latin-1", song(track(meta(3, "Café Noël ☕ 夜曲"), meta(1, "Fr\xfchling".encode("latin-1")), meta(1, b"\x93quoted\x94 \x80"), meta(2, "\ufeffBOM © 2020"))))
    add("control characters", song(track(meta(3, "\x02Two\x03\x00words\x85\u2028\u3000here  "), meta(1, "\x00\x00 "), meta(1, ""), meta(4, "Lead\tvoice"), meta(8, "Patch A"), meta(9, "Port 1"), meta(0x7F, b"\x01secret"))))
    add("astral text", song(track(meta(3, "𝄞" * 299 + "ab"), sung(["𝄞" * 399, "𝄞𝄞", "x"]))))
    for t in ("Track 1", "untitled", "Tempo Track", "song.mid", "Conductor", "x", "12", "IMG_1234", "Sequence-01", "Midi 2", "Track of my tears", "Trac\u212a 1"):
        add(f"title {t!r}", song(track(meta(3, t)), track(note(60))))
    add("a first track with notes names no song", song(track(meta(3, "Piano right"), note(60)), track(meta(3, "Piano left"), note(48))))
    add("same names once", song(track(meta(3, "Lead")), *[track(meta(3, "Lead "), note(60))] * 3))
    # lyrics
    add("lyrics with hyphens", song(track(sung(["Hal-", "le-", "lu-", "jah", "sing", "it", "-", "out", "_", "loud"]))))
    add("lyrics with spaces and hyphens", song(track(sung(["Hal-", "le-", "lu-", "jah ", "one - ", "two -", "three", " a", " b-", " c"]))))
    add("lyrics with line breaks", song(track(sung(["One ", "line\r", "two ", "lines\n", "\r\n", "three\r\nfour", "/five ", "\\six"]))))
    add("lyrics on several tracks", song(track(sung(["So", "pra", "no"])), track(sung(["Al-", "to"], 100)), track(sung(["So", "pra", "no"], 50))))
    add("lyrics in two tempos", song(track(tempo(700_001), tempo(333_333, 1000)), track(sung(["a\r", "b\r", "c\r", "d\r"], 777))))
    kar = song(track(meta(3, "Soft Karaoke")), track(meta(3, "Words"), *(meta(1, t) for t in ("@KMIDI KARAOKE FILE", "@LENGL", "@TThe Paper Boat", "@TNobody At All", "@IMade up", "@V0100")),
                                                    sung(["\\Pa", "per ", "boat", "/on ", "the ", "stream"], kind=1)), track(note(60, 5000)))
    add("karaoke", kar)
    add("karaoke with lyric events too", song(track(meta(1, "@TBoth"), sung(["Pa", "per "], kind=1)), track(sung(["Pa", "per "]))))
    # broken and hostile
    add("empty", b"")
    add("only the magic", b"MThd")
    add("header only", w[:14])
    add("not MIDI", b"RIFX" + bytes(40))
    for n in (15, 21, 22, 30, 47, 90, 140, 200, 333, len(w) - 5, len(w) - 1):
        add(f"cut at {n}", w[:n])
    add("length past the end", w[:18] + b"\xff\xff\xff\xff" + w[22:])
    add("delta of five bytes", song(track(note(60), b"\xff\xff\xff\xff\x7f\x90\x3c\x40"), track(note(62, 960))))
    add("longest delta", song(track(b"\xff\xff\xff\x7f\x90\x3c\x40"), fmt=0))
    add("longest delta, fast", song(track(tempo(1), b"\xff\xff\xff\x7f\x90\x3c\x40"), fmt=0, division=32767))
    add("data without a status", song(track(b"\x00\x3c\x40")))
    add("system message", song(track(note(60), b"\x00\xf8", note(61))))
    add("status byte as data", song(track(note(60), b"\x00\x90\x3c\x90")))
    add("text length past the track", song(track(note(60), b"\x00\xff\x01\x7fabc", end=b"")))
    add("meta event cut after its type", song(track(note(60), b"\x00\xff\x01", end=b"")))
    add("meta event cut after 0xFF", song(track(note(60), b"\x00\xff", end=b"")))
    add("delta without an event", song(track(note(60), b"\x10", end=b"")))
    add("no end of track", song(track(note(60), end=b"")))
    add("events after the end of the track", song(track(note(60), END, note(61, 9999))))
    add("sysex", song(track(b"\x00\xf0\x05\x7e\x7f\x09\x01\xf7", b"\x00\xf7\x02\x01\x02", note(60))))
    out = [(name, [(data, 1)]) for name, data in one]
    # limits, written as repeated parts
    out.append(("too many events", [(song(b"")[:14] + b"MTrk\x00\x7f\xff\xff", 1), (b"\x01\x90\x3c\x40", midi.MAX_EVENTS + 5)]))
    out.append(("as many events as allowed", [(song(b"")[:14] + b"MTrk" + struct.pack(">I", 3 * midi.MAX_EVENTS), 1), (b"\x01\xc0\x05", midi.MAX_EVENTS)]))
    out.append(("too many tracks", [(song(b"")[:14], 1), (track(meta(3, "T")), midi.MAX_TRACKS + 1)]))
    out.append(("too long a file", [(song(b"")[:14] + b"MTrk\x7f\xff\xff\xff\x00\xff\x7f" + vlq(9 << 20), 1), (bytes(1024), 9 << 10)]))
    out.append(("too much text", [(song(b"")[:14] + b"MTrk\x00\x7f\xff\xff", 1), (sung(["la-"]), 90_000)]))
    out.append(("many tempos, many words", [(song(b"")[:14] + b"MTrk\x00\x7f\xff\xff", 1), (tempo(16_777_215, 268_435_455 >> 8) + sung([" word\r"]), 20_000)]))
    # the waltz with bytes changed at random: both languages must still agree
    rnd = random.Random(20261223)
    for i in range(150):
        b = bytearray(kar if i % 2 else w[:420])
        for _ in range(rnd.choice((1, 2, 5, 20))):
            b[rnd.randrange(8 if i % 7 == 0 else 14, len(b))] = rnd.randrange(256)
        out.append((f"changed {i}", [(bytes(b), 1)]))
    return out


def join(parts: list) -> bytes:
    return b"".join(data * n for data, n in parts)


def generate() -> str:
    entries = []
    for name, parts in cases():
        info = midi.parse(join(parts))
        entries.append({"name": name, "parts": [[base64.b64encode(d).decode(), n] for d, n in parts], "out": info,
                        "text": midi.meta_text(info) if info else None})
    return json.dumps({"entries": entries}, sort_keys=True, indent=1, ensure_ascii=False) + "\n"


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--check", action="store_true", help="fail if the committed vectors differ from a fresh generation")
    a = ap.parse_args(argv)
    text = generate()
    if a.check:
        if not OUT.exists() or OUT.read_text(encoding="utf-8") != text:
            print("midi.json is out of date (run python tools/gen_vectors_midi.py)", file=sys.stderr)
            return 1
        print("midi.json up to date")
        return 0
    OUT.write_text(text, encoding="utf-8")
    print(f"wrote {OUT}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
