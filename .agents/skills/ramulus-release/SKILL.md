---
name: ramulus-release
description: "Plan, rehearse, verify or publish a Ramulus release for Desktop and Web, Mobile or npm. Use for version tags, signing, artifact checks, deployment handoff and release recovery. Publication needs explicit human authorization."
---

# Release Ramulus

Identify the requested channel, version, commit and destination. Distinguish a readiness check, a packaging rehearsal, a public release and a deployment. A request to prepare a release authorizes preparation only. Keep it read-only unless the user requested a build or other action. Use the [release guide](../../../docs/en/engineering/releases.md) for the commands and the [publication review](../../../docs/en/engineering/publication.md) for distribution checks.

## Establish the candidate

Use the upstream repository and a clean checkout at the current `origin/main`. Use [ramulus-ci](../ramulus-ci/SKILL.md) to confirm the latest successful main push and its unique `CI gate` for the exact revision. Check [acceptance](../ramulus-acceptance/SKILL.md), compatibility, migration and recovery notes, licenses and signing readiness. Keep credentials and private logs out of the public repository. Use `node scripts/release-environments.mjs` for a read-only check with administrator access.

For a tagged Desktop release, run `pnpm release plan beta` or `pnpm release plan stable`. An explicit unused `vMAJOR.MINOR.PATCH[-beta.N]` can select a different version. Review the SHA, changelog, channel and summary with maintainers. In Actions, `operation=plan` performs the same preview on main. A successful preview creates no tag or release.

## Select the operation

- **Hosted Web.** Follow the [independent Web procedure](../../../docs/en/engineering/releases.md#hosted-web) for `ramulus.app`. Use the exact upstream main push, its unique gate and matching `web-candidate-<attempt>` receipt. Check visible changes, bilingual notes, released Host compatibility, PWA upgrade and rollback. Report the loopback preview, verified local backup and frozen digests. Require a maintainer to confirm the exact release in the private checkout. Recovery requires separate human confirmation. Keep Desktop, npm, site, API and Relay independent unless the owner explicitly requests coordination.
- **Packaging rehearsal.** Use the [manual rehearsal](../../../docs/en/engineering/releases.md#rehearse-the-full-release-without-publishing) with `operation=rehearsal`. Leave both signing options off for routine checks. Unsigned builds use faster compilation and compression. Sign once at candidate time. For explicit signing tests on main, `sign_macos` requests signing and notarization and `require_signing` requests both Mac and Windows signing. Match the run SHA, Web receipt, package matrix and checksums. Rehearsals cannot be promoted.
- **Desktop and Web.** Only on an explicit request for a signed candidate, run `pnpm release prepare "$tag" "$summary"` on the reviewed main SHA. Follow the [Desktop checklist](../../../docs/en/engineering/releases.md#desktop-checklist). Candidates require Mac app signing and notarization. With all Windows settings absent, expect an unsigned installer. Configured Windows signing and explicit `require_signing` must pass verification. Report the run link, tag, SHA, per-platform signing status and `candidate.json` digest for human review. Never submit an environment approval, push a Desktop tag, edit a draft or replace assets yourself. The `desktop-release` job creates the annotated tag and publishes the approved bytes. Track the separate public download and updater verification job.
- **Mobile.** [Release Mobile](../../../.github/workflows/release-mobile.yml) is independent. A `mobile-v*` tag only builds. A requested `upload_testflight=true` dispatch on main exports the signed IPA for `testflight` review. Verify the IPA digest and App Store Connect processing separately.
- **npm.** Follow the [npm procedure](../../../docs/en/engineering/releases.md#npm-packages). Verify the annotated `npm-v*` commit and immutable assets. Only stage authorized packages through `npm-staging`. Registry approval with 2FA belongs to a human.
- **Site and Cloud.** Use `pnpm release stage "$tag" "$new_directory"` for local preparation. Dispatch [handoff](../../../.github/workflows/release-handoff.yml) only for an authorized target. Each destination has its own review. Keep betas in preview. A handoff never deploys a service.

## Recover and report

Check the remote tag, draft, run attempt and published assets before retrying. Follow [recovery](../../../docs/en/engineering/releases.md#recovery). Rerun only the failed job with the same artifacts when safe. If main moved, a digest changed or artifacts expired, reassess the new candidate and seek fresh review. Separate published, verified, pending and untested outcomes by destination.
