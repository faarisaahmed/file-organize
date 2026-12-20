# V2 planner (progress)

Task: write the v2 plan from the five v2 audits and the user's binding design direction (sleek, Mac-native).

- [x] Read docs/v2-audit/{ui-visual,ui-ux,ui-delight,web-power,web-engine}.md, SPEC §3/§4/§6/§8, the UI and web
      engine module layout, CI workflow, screenshots script, vendoring and build tooling.
- [x] Checked model repos (file lists, sizes, revisions, licences) for potion-base-8M, TinyCLIP-39M/16 ONNX,
      moonshine-base ONNX, silero-vad; PP-OCRv5 ONNX source left to W1-INFRA to pin.
- [x] Computed WCAG contrast for the new token values (plan Appendix A).
- [x] docs/V2-PLAN.md: goals, scope decisions, final tokens and component specs, UX changes, browser models and
      helper flow, WebGPU/WASM behaviour, engine upgrades, exact contract additions, Mac parity, privacy/tests,
      CI screenshot workflow, 18 work packages in 3 waves with a per-wave ownership matrix.
