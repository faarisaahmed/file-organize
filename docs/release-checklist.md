# Release checklist (docs/SPEC.md §13.5, §16). Owner: P15.

A release is a version tag `vX.Y.Z` on `main`. The tag starts `release.yml` (Mac tarball on the GitHub Release) and
`pages.yml` (site build → network audit → deploy; `dist/install.sh` rendered with the tag and the tarball's SHA-256).
`live-audit.yml` then audits the deployed site.

Before tagging
- [ ] CI is green on the commit (`gh run list --workflow ci.yml --branch main`): lint, unit-py, unit-js, build, web,
      web-e2e, mac-e2e, network-audit.
- [ ] `node tools/build-site.mjs --models` passes its gates locally (file < 95 MB, dist < 600 MB, shell < 3 MB gzip,
      external-URL scan clean). Any new host in `tools/scan_external_urls.mjs` ALLOW has a reason and file patterns.
- [ ] `python tools/lint_mutations.py` is clean; any new allowlist entry writes only Sift-owned paths.
- [ ] R2 (browser organize on a real APFS folder, `tests/web/organize/organize-real.spec.mjs` headed, readwrite
      granted): signed off here if the grant could not be automated in CI.
      Signed off by: ________ on ________ (Chromium version ______)
- [ ] Landing page (`site/index.html`) facts still true: comparison table, Mac setup steps, sizes.
- [ ] `site/screenshot.png` still matches the UI (regenerate from `docs/screenshots/web-03-text-in-photo-light.png`).

Tag and watch
```sh
git tag -a vX.Y.Z -m "Sift vX.Y.Z" && git push origin vX.Y.Z
gh run watch $(gh run list --workflow release.yml --limit 1 --json databaseId -q '.[0].databaseId')
gh run watch $(gh run list --workflow pages.yml --limit 1 --json databaseId -q '.[0].databaseId')
```

After the deploy
- [ ] `live-audit.yml` ran after the deploy and is green (0 requests off the origin, exactly the 7 pinned speech
      files after Download, CSP checks).
- [ ] https://faarisaahmed.github.io/file-organize/ landing loads; "Open the web app" starts the real engine;
      "Try the sample library" (`app/?demo`) works; `install.sh` is served and its SHA-256 matches the release asset.
- [ ] On a clean Mac: `curl -fsSL https://faarisaahmed.github.io/file-organize/install.sh | bash` installs and opens Sift.

Deploying `main` without a release (e.g. to show the current app): `gh workflow run pages.yml --ref main`. The same
build, audit and deploy gates apply; no `install.sh` is published.
