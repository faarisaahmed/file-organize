# V2 web engine audit (browser power research)

- Status: done. Report: `docs/v2-audit/web-engine.md`.
- Read: `site/app/engine/web/**` (leader, scheduler, writer, fs, db, search, extract and ML clients, stages,
  organize planner), `shared/constants.json`, `shared/schema.sql`, `contract.js`, SPEC §1, §8.7, §10, spike
  search findings.
- No product code changed; no screenshot states were needed (engine-only audit).
- Next: phase 0 CI perf job (report §6) before any tuning.
