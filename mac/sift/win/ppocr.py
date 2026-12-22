"""PP-OCRv5 mobile in numpy: the same steps and limits as the browser app (site/app/engine/web/ml/ppocr.js), which explains them.

No Windows calls and no onnxruntime in here: `read(picture, det, cls, rec, chars, resize)` gets the three models as functions
(float32 NCHW array -> array), so the tests run everywhere.
"""
from __future__ import annotations

import math
from typing import Any, Callable, Sequence

import numpy as np

REC_HEIGHT = 48
CLS_WIDTH = 192
DET_PIXELS, DET_LONG, DET_MIN_LONG = 1280 * 1280, 2560, 960
REC_MIN_WIDTH, REC_MAX_WIDTH, REC_BATCH_WIDTH, REC_BATCH = 320, 4800, 6400, 8
FLIP_SCORE, DOUBT, DROP = 0.9, 0.8, 0.6


def _round(v: float) -> int:
    return math.floor(v + 0.5)                      # as JavaScript


def det_size(width: int, height: int, pixels: int = DET_PIXELS, long_max: int = DET_LONG) -> tuple[int, int]:
    long = max(width, height)
    s = min(1.0, long_max / long, math.sqrt(pixels / (width * height)))
    if long < DET_MIN_LONG:
        s = min(2.0, DET_MIN_LONG / long)
    return tuple(max(32, _round(v * s / 32) * 32) for v in (width, height))        # type: ignore[return-value]


def det_input(rgb: np.ndarray) -> np.ndarray:
    x = rgb[:, :, ::-1].astype(np.float32) / 255.0
    x = (x - np.array([0.485, 0.456, 0.406], np.float32)) / np.array([0.229, 0.224, 0.225], np.float32)
    return x.transpose(2, 0, 1)[None]


def _hull(points: np.ndarray) -> list[tuple[float, float]]:
    pts = sorted(set(map(tuple, points.tolist())))

    def half(seq: Any) -> list:
        s: list = []
        for q in seq:
            while len(s) >= 2 and ((s[-1][0] - s[-2][0]) * (q[1] - s[-2][1]) - (s[-1][1] - s[-2][1]) * (q[0] - s[-2][0])) <= 0:
                s.pop()
            s.append(q)
        return s[:-1]
    return half(pts) + half(reversed(pts))


def min_area_rect(hull: Sequence[tuple[float, float]]) -> dict | None:
    if len(hull) < 2:
        return None
    a = np.asarray(hull, np.float64)
    d = np.roll(a, -1, axis=0) - a
    n = np.hypot(d[:, 0], d[:, 1])
    u = d[n > 0] / n[n > 0, None]
    along = u @ a.T                                  # edges x points
    across = np.stack([-u[:, 1], u[:, 0]], 1) @ a.T
    w, h = np.ptp(along, axis=1), np.ptp(across, axis=1)
    i = int(np.argmin(w * h))
    ux, uy = u[i]
    cu, cv = (along[i].min() + along[i].max()) / 2, (across[i].min() + across[i].max()) / 2
    return {"w": float(w[i]), "h": float(h[i]), "ux": float(ux), "uy": float(uy), "cx": float(cu * ux - cv * uy),
            "cy": float(cu * uy + cv * ux)}


def order_quad(c: Sequence[tuple[float, float]]) -> list[tuple[float, float]]:
    s = sorted(c, key=lambda p: p[0])
    tl, bl = (s[0], s[1]) if s[0][1] <= s[1][1] else (s[1], s[0])
    tr, br = (s[2], s[3]) if s[2][1] <= s[3][1] else (s[3], s[2])
    return [tl, tr, br, bl]


def regions(prob: np.ndarray, thresh: float) -> list[list[tuple[int, int, int]]]:
    """8-connected regions of prob > thresh, each as runs (row, first column, end column)."""
    h, w = prob.shape
    mask = np.zeros((h, w + 2), np.int8)
    mask[:, 1:-1] = prob > thresh
    step = np.diff(mask, axis=1)
    ys, x0 = np.nonzero(step == 1)
    x1 = np.nonzero(step == -1)[1]
    runs = list(zip(ys.tolist(), x0.tolist(), x1.tolist()))
    parent = list(range(len(runs)))

    def find(i: int) -> int:
        while parent[i] != i:
            parent[i] = parent[parent[i]]
            i = parent[i]
        return i
    j = 0
    for i, (y, a, b) in enumerate(runs):
        while j < i and (runs[j][0] < y - 1 or (runs[j][0] == y - 1 and runs[j][2] < a)):
            j += 1
        k = j
        while k < i and runs[k][0] == y - 1 and runs[k][1] <= b:
            ri, rk = find(i), find(k)
            parent[max(ri, rk)] = min(ri, rk)
            k += 1
    out: dict[int, list] = {}
    for i, r in enumerate(runs):
        out.setdefault(find(i), []).append(r)
    return list(out.values())


def boxes_from_prob(prob: np.ndarray, sx: float = 1.0, sy: float = 1.0, thresh: float = 0.3, box_thresh: float = 0.6,
                    unclip: float = 1.6, min_size: float = 3) -> list[dict]:
    out = []
    for runs in regions(prob, thresh):
        count = sum(b - a for _, a, b in runs)
        if count < 6:
            continue
        score = sum(float(prob[y, a:b].sum()) for y, a, b in runs) / count
        if score < box_thresh:
            continue
        r = min_area_rect(_hull(np.array([p for y, a, b in runs for p in ((a, y), (b, y), (a, y + 1), (b, y + 1))])))
        if r is None or min(r["w"], r["h"]) < min_size:
            continue
        d = r["w"] * r["h"] * unclip / (2 * (r["w"] + r["h"]))
        a, b = r["w"] / 2 + d, r["h"] / 2 + d

        def corner(u: float, v: float) -> tuple[float, float]:
            return ((r["cx"] + u * r["ux"] - v * r["uy"]) * sx, (r["cy"] + u * r["uy"] + v * r["ux"]) * sy)
        out.append({"pts": order_quad([corner(-a, -b), corner(a, -b), corner(a, b), corner(-a, b)]), "score": score})
    return out


def line_frame(pts: Sequence[tuple[float, float]]) -> dict:
    tl, tr, br, bl = pts
    across, down = max(math.dist(tl, tr), math.dist(bl, br)), max(math.dist(tl, bl), math.dist(tr, br))
    tall = down / max(across, 1e-6) >= 1.5
    a, b = (tr, br) if tall else (tl, tr)
    n = math.dist(a, b) or 1.0
    return {"o": a, "ux": (b[0] - a[0]) / n, "uy": (b[1] - a[1]) / n, "len": down if tall else across,
            "thick": across if tall else down}


def flip_frame(f: dict) -> dict:
    return {**f, "ux": -f["ux"], "uy": -f["uy"], "o": (f["o"][0] + f["len"] * f["ux"] - f["thick"] * f["uy"],
                                                       f["o"][1] + f["len"] * f["uy"] + f["thick"] * f["ux"])}


def crop_line(img: np.ndarray, f: dict) -> np.ndarray:
    """The line upright, REC_HEIGHT high: bilinear, averaged when it shrinks."""
    H, W = img.shape[:2]
    w = min(REC_MAX_WIDTH, max(8, _round(f["len"] * REC_HEIGHT / max(f["thick"], 1e-6))))
    su, sv = f["len"] / w, f["thick"] / REC_HEIGHT
    nu, nv = min(6, max(1, _round(su))), min(6, max(1, _round(sv)))
    u = ((np.arange(w * nu) + 0.5) / nu * su).astype(np.float32)
    v = ((np.arange(REC_HEIGHT * nv) + 0.5) / nv * sv).astype(np.float32)[:, None]
    px = np.clip(f["o"][0] + u * f["ux"] - v * f["uy"] - 0.5, 0, W - 1)
    py = np.clip(f["o"][1] + u * f["uy"] + v * f["ux"] - 0.5, 0, H - 1)
    x0, y0 = px.astype(np.int32), py.astype(np.int32)
    x1, y1 = np.minimum(x0 + 1, W - 1), np.minimum(y0 + 1, H - 1)
    fx, fy = (px - x0)[..., None], (py - y0)[..., None]
    out = ((img[y0, x0] * (1 - fx) + img[y0, x1] * fx) * (1 - fy) + (img[y1, x0] * (1 - fx) + img[y1, x1] * fx) * fy)
    if nu > 1 or nv > 1:
        out = out.reshape(REC_HEIGHT, nv, w, nu, 3).mean(axis=(1, 3))
    return np.clip(np.rint(out), 0, 255).astype(np.uint8)


def flip_crop(c: np.ndarray) -> np.ndarray:
    return c[::-1, ::-1]


def batch_input(crops: Sequence[np.ndarray], width: int) -> np.ndarray:
    out = np.zeros((len(crops), 3, REC_HEIGHT, width), np.float32)
    for k, c in enumerate(crops):
        use = min(c.shape[1], width)
        x0 = (c.shape[1] - use) >> 1
        out[k, :, :, :use] = (c[:, x0:x0 + use, ::-1].astype(np.float32) / 127.5 - 1).transpose(2, 0, 1)
    return out


def ctc_decode(probs: np.ndarray, chars: Sequence[str]) -> tuple[str, float]:
    best = probs.argmax(axis=1)
    keep = (best != 0) & (best != np.concatenate(([0], best[:-1])))
    if not keep.any():
        return "", 0.0
    return "".join(chars[i] for i in best[keep]), float(probs[np.nonzero(keep)[0], best[keep]].mean())


def batches(widths: Sequence[int]) -> list[list[int]]:
    out, cur = [], []
    for i in sorted(range(len(widths)), key=lambda i: widths[i]):
        if cur and (len(cur) >= REC_BATCH or (len(cur) + 1) * max(widths[i], REC_MIN_WIDTH) > REC_BATCH_WIDTH):
            out.append(cur)
            cur = []
        cur.append(i)
    return out + [cur] if cur else out


def reading_order(items: list[dict]) -> list[dict]:
    if len(items) < 2:
        return list(items)
    bins: dict[int, list[float]] = {}
    for it in items:
        f = it["frame"]
        q = _round(math.atan2(f["uy"], f["ux"]) / (math.pi / 2)) % 4
        b = bins.setdefault(q, [0.0, 0.0, 0.0])
        b[0] += f["len"]
        b[1] += f["ux"] * f["len"]
        b[2] += f["uy"] * f["len"]
    main = max(bins.values(), key=lambda b: b[0])
    n = math.hypot(main[1], main[2]) or 1.0
    dx, dy = main[1] / n, main[2] / n
    at = []
    for it in items:
        f = it["frame"]
        cx = f["o"][0] + (f["len"] * f["ux"] - f["thick"] * f["uy"]) / 2
        cy = f["o"][1] + (f["len"] * f["uy"] + f["thick"] * f["ux"]) / 2
        at.append((cy * dx - cx * dy, cx * dx + cy * dy, f["thick"], it))
    rows: list[list] = []
    for a in sorted(at, key=lambda a: a[0]):
        if rows and a[0] - rows[-1][0][0] < 0.5 * min(a[2], rows[-1][0][2]):
            rows[-1].append(a)
        else:
            rows.append([a])
    return [a[3] for r in rows for a in sorted(r, key=lambda a: a[1])]


def join_words(items: list[dict]) -> list[dict]:
    out: list[dict] = []
    end = None
    for it in items:
        f, p = it["frame"], end["frame"] if end else None
        if p and p["ux"] * f["ux"] + p["uy"] * f["uy"] > 0.99:
            small = min(p["thick"], f["thick"])
            x = f["o"][0] - (p["o"][0] + p["len"] * p["ux"])
            y = f["o"][1] - (p["o"][1] + p["len"] * p["uy"])
            gap, drop = x * p["ux"] + y * p["uy"], abs(y * p["ux"] - x * p["uy"])
            if max(p["thick"], f["thick"]) < 1.4 * small and drop < 0.4 * small and -0.5 * small < gap < small:
                line, a, b = out[-1], out[-1]["box"], it["box"]
                n, m = len(line["text"]), len(it["text"])
                line["score"] = (line["score"] * n + it["score"] * m) / (n + m)
                line["text"] = f"{line['text'].strip()} {it['text'].strip()}"
                line["box"] = [min(a[0], b[0]), min(a[1], b[1]), max(a[2], b[2]), max(a[3], b[3])]
                end = it
                continue
        out.append(dict(it))
        end = it
    return out


TILE, TILE_EDGE, TILED_MAX = 1920, 96, 30_000_000        # px: a tile, its overlap, the largest picture read at full size


def tiles(width: int, height: int) -> list[tuple[int, int, int, int]]:
    """[(x0, y0, x1, y1)] covering the picture, TILE_EDGE px of overlap."""
    def cuts(n: int) -> list[tuple[int, int]]:
        k = max(1, math.ceil((n - TILE_EDGE) / (TILE - TILE_EDGE)))
        size = math.ceil((n + (k - 1) * TILE_EDGE) / k)
        return [(min(i * (size - TILE_EDGE), n - size), min(i * (size - TILE_EDGE), n - size) + size) for i in range(k)]
    return [(x0, y0, x1, y1) for y0, y1 in cuts(height) for x0, x1 in cuts(width)]


def detect_tiled(img: np.ndarray, det: Callable) -> list[dict]:
    """detect() at full size: the network sees one tile at a time, the lines are found in the joined map."""
    H, W = img.shape[:2]
    whole = np.zeros((H, W), np.float32)
    for x0, y0, x1, y1 in tiles(W, H):
        w, h = -(-(x1 - x0) // 32) * 32, -(-(y1 - y0) // 32) * 32
        part = np.full((h, w, 3), 255, np.uint8)
        part[:y1 - y0, :x1 - x0] = img[y0:y1, x0:x1]
        prob = det(det_input(part))[0, 0][:y1 - y0, :x1 - x0]
        cut = [TILE_EDGE // 4 if edge else 0 for edge in (y0 > 0, y1 < H, x0 > 0, x1 < W)]      # a tile sees its own rim badly
        ys, xs = slice(cut[0], prob.shape[0] - cut[1]), slice(cut[2], prob.shape[1] - cut[3])
        at = whole[y0 + cut[0]:y1 - cut[1], x0 + cut[2]:x1 - cut[3]]
        np.maximum(at, prob[ys, xs], out=at)
    return boxes_from_prob(whole)


def detect(img: np.ndarray, det: Callable, resize: Callable, **size: int) -> list[dict]:
    """Where text is: [{pts, score}] in pixels of `img` (H x W x 3, uint8, RGB)."""
    H, W = img.shape[:2]
    w, h = det_size(W, H, **size)
    prob = det(det_input(resize(img, w, h)))[0, 0]
    return boxes_from_prob(prob, W / w, H / h)


def _inside(a: Sequence[float], b: Sequence[float]) -> bool:
    """Half of box `a` lies in `b`: a sliver between two words, read a second time."""
    w, h = min(a[2], b[2]) - max(a[0], b[0]), min(a[3], b[3]) - max(a[1], b[1])
    return w > 0 and h > 0 and w * h > 0.5 * (a[2] - a[0]) * (a[3] - a[1])


def read(img: np.ndarray, det: Callable, cls: Callable, rec: Callable, chars: Sequence[str], resize: Callable,
         tiled: bool = False, **size: int) -> list[dict]:
    """[{text, box:[x, y, w, h] 0..1 from the top left, conf 0..1}] in reading order."""
    H, W = img.shape[:2]
    items = []
    for b in detect_tiled(img, det) if tiled else detect(img, det, resize, **size):
        f = line_frame(b["pts"])
        items.append({"pts": b["pts"], "frame": f, "crop": crop_line(img, f), "text": "", "score": 0.0})
    for i in range(0, len(items), REC_BATCH):
        part = items[i:i + REC_BATCH]
        for x, p in zip(part, cls(batch_input([x["crop"] for x in part], CLS_WIDTH))):
            if p[1] > FLIP_SCORE:
                x["crop"], x["frame"] = flip_crop(x["crop"]), flip_frame(x["frame"])

    def recognise(crops: list[np.ndarray]) -> list[tuple[str, float]]:
        out: list = [("", 0.0)] * len(crops)
        for idx in batches([c.shape[1] for c in crops]):
            probs = rec(batch_input([crops[i] for i in idx], max(REC_MIN_WIDTH, *(crops[i].shape[1] for i in idx))))
            if probs.shape[2] != len(chars):
                raise RuntimeError(f"the alphabet has {len(chars)} classes, the model {probs.shape[2]}")
            for k, i in enumerate(idx):
                out[i] = ctc_decode(probs[k], chars)
        return out

    for x, (t, s) in zip(items, recognise([x["crop"] for x in items])):
        x["text"], x["score"] = t, s
    doubt = [x for x in items if x["score"] < DOUBT]
    for x, (t, s) in zip(doubt, recognise([flip_crop(x["crop"]) for x in doubt])):
        if s > x["score"] and t.strip():
            x.update(text=t, score=s, frame=flip_frame(x["frame"]))
    kept = []
    for x in items:
        if x["score"] >= DROP and x["text"].strip():
            xs, ys = [min(1.0, max(0.0, p[0] / W)) for p in x["pts"]], [min(1.0, max(0.0, p[1] / H)) for p in x["pts"]]
            kept.append({"frame": x["frame"], "text": x["text"], "score": x["score"],
                         "box": [min(xs), min(ys), max(xs), max(ys)]})
    kept = [x for x in kept if not (x["score"] < 0.8 and any(_inside(x["box"], y["box"]) for y in kept if y is not x and y["score"] > x["score"]))]
    return [{"text": " ".join(x["text"].split()), "conf": round(x["score"], 3),
             "box": [round(b[0], 5), round(b[1], 5), round(b[2] - b[0], 5), round(b[3] - b[1], 5)]}
            for x in join_words(reading_order(kept)) for b in [x["box"]]]
