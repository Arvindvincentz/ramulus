---
name: ramulus-release
description: "Plan, rehearse, prepare, verify or recover a Ramulus release across the unified vX.Y.Z train (Desktop, Host, Portable Linux, npm CLI/SDKs, releases.ramulus.dev), hosted Web (ramulus.app / beta.ramulus.app), website (ramulus.dev), and Mobile (iOS/Android). Public promotion needs explicit human action."
---

# Release Ramulus

Identify the requested track, scope, channel, version, commit and destination. Distinguish a read-only readiness check, an unsigned packaging rehearsal, a Draft Release candidate, and public promotion. A request to prepare a release authorizes building a Draft candidate only — never click **Publish release**, approve `mobile-store`, or promote `ramulus.app` production yourself. Use the [release guide](../../../docs/en/engineering/releases.md) for commands and [publication review](../../../docs/en/engineering/publication.md) for distribution checks.

## Establish the candidate

Development verification, PR receipts and visual artifacts cannot qualify a release. Use only the protected revision and existing release checks.

Use the upstream repository (`ramulus-ai/ramulus`) and a clean checkout on `main` or a `release/*` hotfix branch. Confirm the commit passed `.github/workflows/ci.yml`'s `CI gate` using [ramulus-ci](../ramulus-ci/SKILL.md) (advancing `main` later does not invalidate an already-verified commit, and `release/*` hotfix branches are first-class). Check [acceptance](../ramulus-acceptance/SKILL.md), compatibility, SQLite migration/recovery notes, `scripts/runtime-pins.json`, licenses and signing readiness. Keep credentials and private logs out of the repository.

Run a read-only version & changelog preview:

```sh
pnpm release plan beta
pnpm release plan stable
pnpm release plan beta --scope host-npm
```

An explicit unused `vMAJOR.MINOR.PATCH[-beta.N]` selects a specific version. A preview creates no tag, Draft, or release.

## Select the operation

- **Packaging rehearsal (`scope=rehearsal`).** Dispatch [Release](../../../.github/workflows/release.yml) on any branch with `scope=rehearsal` (signing flags off by default for fast unsigned builds). Use `sign_macos=true` or `require_signing=true` on `main`/`release/*` only when explicitly rehearsing signing certificates. Rehearsals never create a Draft Release.
- **Unified release candidate (`scope=full` or `scope=host-npm`).** Only on explicit maintainer request, run `pnpm release prepare <beta|stable|vX.Y.Z> "<summary>" [--scope full|host-npm]` (or dispatch `release.yml`).
  - `scope=full` builds and signs Desktop (**both `beta` and `stable`** enforce Apple Developer ID signing + notarization + stapling on macOS; Windows unsigned by default with verified `install.ps1` / per-user NSIS UX, or signed when configured; Linux + LGPL driver source), 5 native Host archives, 2 Portable Linux archives, and `ramulus-ai` (while validating the 4 developer SDKs without cluttering GitHub Releases with SDK tarballs or per-file `.sha256` sidecars), generates SLSA build provenance attestations (`actions/attest-build-provenance`), assembles `channels.json` + updater manifests + `SHA256SUMS`, and creates/updates a **GitHub Draft Release (`vX.Y.Z`)** with a human-first Download Table and asset guide.
  - `scope=host-npm` skips Desktop installer packaging to ship a fast Host + Portable Linux + npm patch under the same `vX.Y.Z` namespace with `desktopHostProtocol` declared in `channels.json` so compatible Desktop clients update their local Host directly.
  - Report the workflow URL, Draft Release URL, tag, SHA, per-platform signing status, and any verification notes. Leave clicking **Publish release** strictly to a human maintainer.
- **Post-release distribution (`post-release.yml`).** When a maintainer publishes the Draft Release, GitHub seals it as immutable and automatically triggers [Post-Release Distribution](../../../.github/workflows/post-release.yml) on `refs/tags/vX.Y.Z` under the tag-protected `release` environment:
  1. Verifies `ramulus-ai-<ver>.tgz` against `SHA256SUMS`, packs the 4 pure-JS developer SDKs directly from the immutable release tag, and publishes all 5 public npm packages via OIDC Trusted Publishing (`npm publish --provenance`, no `NPM_TOKEN`, idempotent skip if already published).
  2. Syncs `channels.json` (deriving `stable.json` / `beta.json` in memory) to Cloudflare KV (`releases.ramulus.dev`) when configured and triggers the `ramulus.dev` deploy hook.
  3. Verifies npm dist-tags and GitHub Release checksums.
- **Hosted Web (`ramulus.app` & `beta.ramulus.app`).** Continuous independent track (`YYYY.MM.DD.n`). `ci.yml` uploads `web-candidate-<attempt>` (credential-free) on `main` pushes with bilingual `apps/web/changes/*.json` notes. Preview on `https://beta.ramulus.app` across real devices, verify released Host compatibility and two-tab upgrade, and leave production promotion and rollback to a human maintainer.
- **Website (`ramulus.dev`).** Independent Cloudflare Pages/Workers deployment reading `https://releases.ramulus.dev/channels.json` dynamically and syncing `docs/site/` from the repository. No manual `site-handoff` archive is required.
- **Mobile (`release-mobile.yml`).** Asynchronous store track sharing the same `vX.Y.Z` version string (passed via `version` input; no `mobile-v*` tags). Dispatch `release-mobile.yml` on `main` or `release/*` with `require_signing=true`; set `upload_testflight=true` only on explicit request and leave `mobile-store` environment approval to a human.

## Recover and report

Check the GitHub Release state (draft vs immutable), `post-release.yml` run, npm registry versions, and `releases.ramulus.dev/channels.json` before retrying.
- If a Draft Release has a defect before publication, fix on the branch and re-run `release.yml` to replace the Draft cleanly.
- If `post-release.yml` failed mid-way (e.g., transient npm or Cloudflare error), re-run `post-release.yml` via `workflow_dispatch` on the exact published tag (`gh workflow run post-release.yml --ref vX.Y.Z -f tag=vX.Y.Z`) — npm publishing and Cloudflare KV updates are idempotent.
- If a published release has a bug, never delete or move `v*` tags; ship a higher patch version from `main` or a `release/*` hotfix branch.
- Always separate published, verified, pending, and untested outcomes per surface.
