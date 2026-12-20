"""Spike stress test: memory, threads and processes for Vision OCR from Python.

    .venv/bin/python stress_test.py            # runs every scenario, each in a fresh process
    .venv/bin/python stress_test.py loop_pool  # one scenario

Scenarios (each prints one JSON line, the driver collects them in results/stress.json)
  loop_pool      300 x ocr_image on the main thread, autorelease pool per call (shipped code)
  loop_nopool    150 x the same Vision calls WITHOUT a per-call pool (shows why the pool matters)
  loop_analyze   150 x analyze_image (OCR + labels + barcodes + metadata), pool per call
  thread         150 x ocr_image inside one worker thread; results compared with main thread
  gil            is the GIL released while Vision works? (pure-Python counter in another thread)
  pool_threads   ThreadPoolExecutor 1 / 2 / 4 threads: throughput + result equality
  pool_procs     multiprocessing (spawn) 1 / 2 / 4 processes: throughput
  fork           does a fork()ed child survive using Vision after the parent used it?

Memory is the process "physical footprint" (what Activity Monitor shows), read
with proc_pid_rusage, plus RSS for reference.
"""
from __future__ import annotations

import ctypes
import json
import os
import statistics
import subprocess
import sys
import threading
import time
from pathlib import Path

HERE = Path(__file__).parent
INP = HERE / "inputs"
FILES = [str(INP / n) for n in (
    "doc_clean.png", "screenshot_small.png", "photo_rotated_noisy.jpg",
    "doc_clean.heic", "screenshot_retina.png", "doc_12mp.jpg", "multilang.png", "blank.png",
)]

_libproc = ctypes.CDLL("/usr/lib/libproc.dylib")


def mem_mb() -> tuple[float, float]:
    """(phys_footprint_MB, rss_MB) of this process via proc_pid_rusage(RUSAGE_INFO_V2)."""
    buf = (ctypes.c_uint64 * 40)()
    if _libproc.proc_pid_rusage(os.getpid(), 2, ctypes.byref(buf)) != 0:
        return (-1.0, -1.0)
    # struct rusage_info_v2: uuid[16] then uint64 fields; resident_size is field 6, phys_footprint 7
    return (round(buf[2 + 7] / 2**20, 1), round(buf[2 + 6] / 2**20, 1))


def slope_mb_per_100(samples: list[tuple[int, float]]) -> float:
    """least-squares slope of footprint vs iteration, in MB per 100 iterations"""
    xs = [s[0] for s in samples]; ys = [s[1] for s in samples]
    mx, my = statistics.mean(xs), statistics.mean(ys)
    den = sum((x - mx) ** 2 for x in xs) or 1
    return round(100 * sum((x - mx) * (y - my) for x, y in zip(xs, ys)) / den, 2)


def run_loop(fn, n: int, warmup: int = 16) -> dict:
    for i in range(warmup):                      # load models, fill caches
        fn(FILES[i % len(FILES)])
    samples = [(0, mem_mb()[0])]
    t0 = time.perf_counter()
    for i in range(1, n + 1):
        fn(FILES[i % len(FILES)])
        if i % 25 == 0:
            samples.append((i, mem_mb()[0]))
    dt = time.perf_counter() - t0
    fp, rss = mem_mb()
    return {"iterations": n, "seconds": round(dt, 1), "per_image_s": round(dt / n, 3),
            "footprint_start_mb": samples[0][1], "footprint_end_mb": fp, "rss_end_mb": rss,
            "footprint_min_mb": min(s[1] for s in samples), "footprint_max_mb": max(s[1] for s in samples),
            "slope_mb_per_100_iter": slope_mb_per_100(samples), "samples": samples}


# ------------------------------------------------------------------ scenarios
def sc_loop_pool():
    import vision_ocr as V
    return run_loop(lambda p: V.ocr_image(p), 300)


def sc_loop_analyze():
    import vision_ocr as V
    return run_loop(lambda p: V.analyze_image(p), 150)


def sc_loop_nopool():
    """Same Vision calls, but nothing drains autoreleased objects per call."""
    import vision_ocr as V

    def no_pool(path):
        img, orientation, w, h, props = V._load(path)
        req = V._text_request("accurate", None, True, False)
        V._perform(img, orientation, [req])
        return V._text_results(req, 0.0)

    box: dict = {}
    # run in a worker thread: that is where an indexer would live, and a thread
    # has no implicit pool at all
    t = threading.Thread(target=lambda: box.update(run_loop(no_pool, 150)))
    t.start(); t.join()
    return box


def sc_thread():
    import vision_ocr as V
    main = {p: V.ocr_image(p)["text"] for p in FILES}
    box: dict = {}

    def work():
        r = run_loop(lambda p: V.ocr_image(p), 150)
        r["same_text_as_main_thread"] = all(V.ocr_image(p)["text"] == main[p] for p in FILES)
        box.update(r)

    t = threading.Thread(target=work, name="ocr-worker")
    t.start(); t.join()
    return box


def sc_gil():
    """If pyobjc releases the GIL during performRequests, a pure-Python thread
    keeps counting at nearly full speed while OCR runs in another thread."""
    import vision_ocr as V
    V.ocr_image(FILES[0])
    stop = threading.Event()
    count = [0]

    def spin():
        while not stop.is_set():
            count[0] += 1

    # baseline: counter alone for 2 s
    t = threading.Thread(target=spin); t.start(); time.sleep(2.0); stop.set(); t.join()
    alone = count[0] / 2.0
    # counter while OCR runs on the main thread
    stop.clear(); count[0] = 0
    t = threading.Thread(target=spin); t.start()
    t0 = time.perf_counter(); n = 0
    while time.perf_counter() - t0 < 4.0:
        V.ocr_image(FILES[n % len(FILES)]); n += 1
    dt = time.perf_counter() - t0
    stop.set(); t.join()
    during = count[0] / dt
    # and the reverse: how much slower is OCR with a GIL-hogging thread around
    t1 = time.perf_counter()
    for i in range(n):
        V.ocr_image(FILES[i % len(FILES)])
    ocr_alone = (time.perf_counter() - t1) / n
    return {"counter_per_s_alone": round(alone), "counter_per_s_during_ocr": round(during),
            "counter_speed_kept": round(during / alone, 2),
            "ocr_s_with_busy_python_thread": round(dt / n, 3), "ocr_s_alone": round(ocr_alone, 3)}


def _ocr_text(path):  # top-level so multiprocessing can pickle it
    import vision_ocr as V
    return V.ocr_image(path)["text"]


def _worker_init():
    import vision_ocr as V
    V.ocr_image(FILES[0])  # load the model once per worker


def sc_pool_threads():
    from concurrent.futures import ThreadPoolExecutor
    import vision_ocr as V
    work = (FILES * 8)[:64]
    base = [V.ocr_image(p)["text"] for p in FILES]
    expect = (base * 8)[:64]
    out = {}
    for n in (1, 2, 4, 8):
        with ThreadPoolExecutor(n) as ex:
            list(ex.map(_ocr_text, FILES[:n]))
            t = time.perf_counter(); got = list(ex.map(_ocr_text, work)); dt = time.perf_counter() - t
        out[f"threads_{n}"] = {"images_per_s": round(len(work) / dt, 2), "seconds": round(dt, 1),
                               "identical_results": got == expect, "footprint_mb": mem_mb()[0]}
    return out


def sc_pool_procs():
    import multiprocessing as mp
    work = (FILES * 8)[:64]
    out = {}
    ctx = mp.get_context("spawn")
    for n in (1, 2, 4):
        t_start = time.perf_counter()
        with ctx.Pool(n, initializer=_worker_init) as pool:
            pool.map(_ocr_text, FILES[:n])
            startup = time.perf_counter() - t_start
            t = time.perf_counter(); got = pool.map(_ocr_text, work, chunksize=1); dt = time.perf_counter() - t
        out[f"procs_{n}"] = {"images_per_s": round(len(work) / dt, 2), "seconds": round(dt, 1),
                             "pool_startup_s": round(startup, 1), "n_results": len(got)}
    return out


def sc_fork():
    """fork() after Vision was used in the parent. Expected to be unsafe."""
    import vision_ocr as V
    V.ocr_image(FILES[0])
    pid = os.fork()
    if pid == 0:
        try:
            V.ocr_image(FILES[1])
            os._exit(0)
        except BaseException:  # noqa: BLE001
            os._exit(3)
    deadline = time.time() + 30
    while time.time() < deadline:
        done, status = os.waitpid(pid, os.WNOHANG)
        if done:
            if os.WIFSIGNALED(status):
                return {"child": f"killed by signal {os.WTERMSIG(status)}"}
            return {"child": f"exit code {os.WEXITSTATUS(status)}"}
        time.sleep(0.2)
    os.kill(pid, 9); os.waitpid(pid, 0)
    return {"child": "hung for 30 s, killed"}


SCENARIOS = {k[3:]: v for k, v in list(globals().items()) if k.startswith("sc_")}

if __name__ == "__main__":
    if len(sys.argv) > 1:
        name = sys.argv[1]
        res = SCENARIOS[name]()
        print("RESULT " + json.dumps({name: res}), flush=True)
        sys.stdout.flush()
        os._exit(0)  # skip interpreter teardown (see FINDINGS: exit-time SIGTRAP)
    allres = {}
    for name in SCENARIOS:
        t = time.perf_counter()
        p = subprocess.run([sys.executable, __file__, name], capture_output=True, text=True, cwd=HERE)
        line = next((l for l in p.stdout.splitlines() if l.startswith("RESULT ")), None)
        allres.update(json.loads(line[7:]) if line else {name: {"error": p.returncode, "stderr": p.stderr[-600:]}})
        r = dict(allres[name]); r.pop("samples", None)
        print(f"{name} ({time.perf_counter() - t:.0f}s): {json.dumps(r)}", flush=True)
    (HERE / "results").mkdir(exist_ok=True)
    (HERE / "results" / "stress.json").write_text(json.dumps(allres, indent=1))
