# Releasing

Releases go to npm as `@roor-ai/cli` from GitHub Actions (`.github/workflows/release.yml`) when a version tag is pushed. The workflow uses npm's trusted publishing: GitHub proves to npm which repository and workflow is publishing with a short-lived OIDC token, so no npm token is stored in this repository, and npm attaches provenance to every version.

## Every release

1. Update `version` in `package.json` (and `package-lock.json`: `npm version <x.y.z> --no-git-tag-version`).
2. Commit, then tag and push: `git tag v<x.y.z> && git push origin main v<x.y.z>`.
3. The Release workflow checks the tag matches `package.json`, runs the tests and publishes.

## Once, before the first automated release

Trusted publishing is set up on a package that already exists, so the very first version is published by hand:

1. On a machine signed in to npm as an owner of the `roor-ai` organisation (`npm login`; the account has two-factor authentication), from a clean checkout of the tag: `npm ci && npm publish --access public`.
2. On npmjs.com, open the package's **Settings > Trusted publishing** and add a GitHub Actions publisher: organisation `roor-ai`, repository `roor-cli`, workflow `release.yml`, environment `npm`.
3. In the same settings, set **Publishing access** to "Require two-factor authentication and disallow tokens".
4. In this repository's **Settings > Environments**, create the environment `npm` and limit it to tags `v*`.

From then on, a pushed tag is the only way a version is published.

Requirements on the npm side (read December 2026): npm CLI 11.5.1 or later and Node 22.14 or later in the workflow (it uses Node 24), and `permissions: id-token: write` on the job.
