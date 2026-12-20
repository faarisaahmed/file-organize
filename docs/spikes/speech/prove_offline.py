"""
Proof that transcribe.py runs with NO network access once the model file is on disk.

    python prove_offline.py [model_size]

Three independent layers, each must hold:
  1. Kernel-level: the child process runs under macOS `sandbox-exec` with `(deny network*)`.  A control run
     shows the sandbox really blocks an outbound HTTPS request, so a pass is meaningful.
  2. Env-level: HTTP(S)_PROXY / ALL_PROXY point at a dead port and HF_HUB_OFFLINE=1, so any library that
     tried to phone home through a proxy-aware client would fail loudly.
  3. Python-level audit: socket.socket.connect / getaddrinfo are wrapped in the child; any call is recorded
     and fails the test (catches attempts even if they would have been blocked anyway).
It also runs the transcription on a WORKER THREAD (as the app's indexer will) to show whisper.cpp/Metal is
fine off the main thread.
(`sandbox-exec` is deprecated by Apple but still works on macOS 13; it is used here only as a test harness.)
"""
import json
import os
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
SIZE = sys.argv[1] if len(sys.argv) > 1 else "base"
PY = sys.executable
PROFILE = "(version 1)(allow default)(deny network*)"

CHILD = r'''
import json, socket, sys, threading
attempts = []
_connect, _gai = socket.socket.connect, socket.getaddrinfo
def connect(self, addr, *a, **k):
    attempts.append(("connect", repr(addr))); return _connect(self, addr, *a, **k)
def gai(host, *a, **k):
    attempts.append(("getaddrinfo", host)); return _gai(host, *a, **k)
socket.socket.connect, socket.getaddrinfo = connect, gai

sys.path.insert(0, HERE)
import transcribe as T
out = {}
def work():
    try:
        r = T.transcribe(HERE + "/samples/speech60.mp4", HERE + "/models/ggml", model_size=SIZE)
        out.update(ok=True, lang=r["language"], segments=len(r["segments"]), text=T.full_text(r)[:120])
    except Exception as e:
        out.update(ok=False, error=repr(e))
th = threading.Thread(target=work); th.start(); th.join()
out["socket_attempts"] = attempts
out["worker_thread"] = True
print("RESULT " + json.dumps(out))
'''.replace("HERE", repr(str(HERE))).replace("SIZE", repr(SIZE))
# NB: the replace above also rewrites the HERE/SIZE inside the code -> literal paths; that is intended.

CONTROL = r'''
import urllib.request
try:
    urllib.request.urlopen("https://huggingface.co", timeout=10); print("RESULT reachable")
except Exception as e:
    print("RESULT blocked " + type(e).__name__ + ": " + str(e)[:80])
'''


def run(code: str) -> str:
    env = dict(os.environ, HF_HUB_OFFLINE="1", TRANSFORMERS_OFFLINE="1",
               HTTP_PROXY="http://127.0.0.1:9", HTTPS_PROXY="http://127.0.0.1:9", ALL_PROXY="http://127.0.0.1:9",
               http_proxy="http://127.0.0.1:9", https_proxy="http://127.0.0.1:9", all_proxy="http://127.0.0.1:9")
    p = subprocess.run(["/usr/bin/sandbox-exec", "-p", PROFILE, PY, "-c", code],
                       capture_output=True, text=True, env=env, timeout=600)
    line = next((l for l in p.stdout.splitlines() if l.startswith("RESULT ")), None)
    if line is None:
        raise SystemExit(f"child failed rc={p.returncode}\n{p.stderr[-2000:]}")
    return line[7:]


ctrl = run(CONTROL)
print("control (network inside sandbox):", ctrl)
res = json.loads(run(CHILD))
print("transcription inside sandbox:     ", json.dumps(res, ensure_ascii=False))
ok = ctrl.startswith("blocked") and res.get("ok") and res["segments"] > 5 and not res["socket_attempts"]
print("OFFLINE PROOF:", "PASS" if ok else "FAIL")
sys.exit(0 if ok else 1)
