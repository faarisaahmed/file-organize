# Release checklist (docs/SPEC.md §13.5, §16). Owner: W3-SHOWCASE (was P15).

A release is a version tag `vX.Y.Z` on `main`. The tag starts `release.yml` (Mac tarball on the GitHub Release) and
`pages.yml` (site build → network audit → deploy; `dist/install.sh` rendered with the tag and the tarball's SHA-256).
`live-audit.yml` then audits the deployed site.

Before tagging
- [ ] CI is green on the commit (`gh run list --workflow ci.yml --branch main`): lint, unit-py, unit-js, build, web,
      web-e2e, mac-e2e, network-audit.
- [ ] `node tools/build-site.mjs --models` passes its gates locally (file < 95 MB, dist < 700 MB, shell < 3 MB gzip,
      external-URL scan clean). Any new host in `tools/scan_external_urls.mjs` ALLOW has a reason and file patterns.
- [ ] `python tools/lint_mutations.py` is clean; any new allowlist entry writes only Sift-owned paths.
- [ ] R2 (browser organize on a real APFS folder, `tests/web/organize/organize-real.spec.mjs` headed, readwrite
      granted): signed off here if the grant could not be automated in CI.
      Signed off by: ________ on ________ (Chromium version ______)
- [ ] Landing and privacy pages (`site/index.html`, `site/privacy.html`) and README facts still true: comparison table, Mac setup
      steps, helper sizes and licences (`site/app/shared/models-web.json`, `models-mac.json`).
- [ ] The pictures still match the UI. When it changed: `gh workflow run ci.yml --ref main -f sets=landing,final -f shots_only=true`,
      download the `screenshots` artifact into an empty folder, `.venv/bin/python -I docs/screenshots/make_images.py <folder>`, look at
      them, run `node --test tests/audit/landing.test.mjs`, commit `site/assets/landing/`, `site/index.html` and `docs/screenshots/`.
- [ ] `node tools/vendor.mjs --check` is clean: every shipped model has its licence in `LICENSES/THIRD_PARTY.md`.

Tag and watch
```sh
git tag -a vX.Y.Z -m "Sift vX.Y.Z" && git push origin vX.Y.Z
gh run watch $(gh run list --workflow release.yml --limit 1 --json databaseId -q '.[0].databaseId')
gh run watch $(gh run list --workflow pages.yml --limit 1 --json databaseId -q '.[0].databaseId')
```

After the deploy
- [ ] `live-audit.yml` ran after the deploy and is green (0 requests off the origin, no model but the built-in
      meaning table before a helper is switched on, exactly the pinned files after it, CSP checks).
- [ ] https://faarisaahmed.github.io/file-organize/ landing loads with its pictures; "Use it on my folders"
      starts the real engine; "Try it with sample files" (`app/?demo`) works and shows the "Sample library" chip; `install.sh` is served and its SHA-256 matches the release asset.
- [ ] On a clean Mac: `curl -fsSL https://faarisaahmed.github.io/file-organize/install.sh | bash` installs and opens Sift.

Deploying `main` without a release (e.g. to show the current app): `gh workflow run pages.yml --ref main`. The same
build, audit and deploy gates apply; no `install.sh` is published.
