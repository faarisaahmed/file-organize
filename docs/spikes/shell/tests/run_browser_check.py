#!/usr/bin/env python3
"""Start the server headless, then drive it with Playwright (Chromium + WebKit).

    .venv/bin/python tests/run_browser_check.py

Needs: pw/node_modules (npm i playwright@1.57.0) and pw/browsers
(PLAYWRIGHT_BROWSERS_PATH=pw/browsers npx playwright install chromium webkit).
"""
import json, os, shutil, signal, subprocess, sys
from pathlib import Path
HERE = Path(__file__).resolve().parent.parent
DATA = HERE / "work" / "pw-appdata"
OUT = HERE / "work" / "pw-shots"
shutil.rmtree(DATA, ignore_errors=True)
p = subprocess.Popen([sys.executable, str(HERE / "run_demo.py"), "--no-window", "--print-bootstrap",
                      "--data-dir", str(DATA), "--index", str(HERE / "work" / "sample")],
                     stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
boot = json.loads(p.stdout.readline())
env = dict(os.environ, PLAYWRIGHT_BROWSERS_PATH=str(HERE / "pw" / "browsers"), PW_NODE_MODULES=str(HERE / "pw" / "node_modules"))
try:
    r = subprocess.run(["node", str(HERE / "tests" / "browser_check.mjs"), str(boot["port"]), str(OUT),
                        boot["more_nonces"][0], boot["more_nonces"][1]], env=env, timeout=240)
    rc = r.returncode
finally:
    p.send_signal(signal.SIGTERM)
    p.wait(10)
    err = p.stderr.read()
    print("server:", err.strip().splitlines()[-1] if err.strip() else "(no log)")
sys.exit(rc)
