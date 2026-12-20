"""Child process for the §14.5 fault-injection tests: open the same data dir, plan, optionally create files
between planning and applying, apply. With SIFT_FAULT=<seq>:<phase> the executor ends this process with
os._exit(137) at that point.

    python crash_child.py <spec.json>
spec: {"base", "files", "trash", "req", "between": [[rel, content], ...]}
"""
from __future__ import annotations

import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from org_helpers import Env  # noqa: E402


def main() -> int:
    spec = json.load(open(sys.argv[1]))
    env = Env(spec["base"], spec["files"], spec["trash"]).open()
    plan = env.plan(spec["req"])
    for rel, content in spec.get("between") or []:
        with open(env.path(rel), "w") as f:
            f.write(content)
    b = env.apply(plan, timeout=60)
    env.close()
    print(json.dumps({"batch": b["id"], "state": b["state"]}))
    return 0


if __name__ == "__main__":
    sys.exit(main())
