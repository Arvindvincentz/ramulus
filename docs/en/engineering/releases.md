# Releases and app updates

[简体中文](../../zh-CN/engineering/releases.md) · [Documentation](../index.md) · [Verification](verification.md)

Coding agents use [ramulus-release](../../../.agents/skills/ramulus-release/SKILL.md) to distinguish release preparation, packaging rehearsals and authorized publication.

## One source for each release

Follow the [contribution and CI process](verification.md#daily-workflow). Ordinary branch pushes, PRs, merges and Desktop tag pushes have no publication step. Only maintainers with the appropriate access should request signing or distribution. Fork CI needs no credentials.

From a clean checkout at the tip of `ramulus-ai/ramulus` on `origin/main`, use the pinned toolchain, Git and authenticated GitHub CLI. These checks are read-only.

```sh
pnpm release plan beta
pnpm release plan stable
```

The planner checks the single origin push destination, local and remote tags, exact remote SHA and successful [main CI](../../../.github/workflows/require-ci.yml). The latest `ci.yml` push on main must contain one successful `CI gate` for that SHA. PR, nightly and manual runs cannot authorize distribution. Resolve pending or failed main checks first.

Beta increments the open `-beta.N` series numerically. Stable closes that series. After a stable release both start at the next patch. An explicit higher tag such as `v1.4.0-beta.1` selects a different version. Mobile, Host and npm tags have independent version histories. Review the proposed version, changes since the previous release and full history link. Follow the [Desktop checklist](#desktop-checklist) to proceed.

## Maintainer setup

Keep immutable releases enabled. An administrator can audit environment policies with `node scripts/release-environments.mjs`. For initial setup, `node scripts/release-environments.mjs --create team:release-maintainers` accepts an existing organization team slug or a list of GitHub logins. Replace the example with actual authorized reviewers. The script creates missing environments only and never grants repository access or writes secrets. Manage reviewer rotation in GitHub Settings. Prefer a team with multiple active reviewers, enable prevention of self-review once another reviewer is available, and record who requested and approved each run. An agent must never approve a deployment.

- `unsigned-build` holds no credentials. Store signing secrets only in `release-signing`, restricted to the main branch. Approval for public distribution happens after the build. Keep service and store credentials out of signing jobs.
- `desktop-release`, `testflight`, `npm-staging`, `site-handoff` and `cloud-handoff` each require main and a human reviewer. Check the run, artifact identity, platform evidence, compatibility, notices and [publication review](publication.md) before approving the requested destination. One approval cannot authorize another channel.
- Recheck environment protection and remove stale access when maintainers change. Put only App Store Connect upload credentials in `testflight`. Configure the npm trusted publisher for the staging workflow and its environment.

### Stage the same version for the site and Cloud

After public download verification succeeds, dispatch [Prepare site or Cloud handoff](../../../.github/workflows/release-handoff.yml) from main with `version_tag` and one `target`, either `site` or `cloud`. Each protected job verifies the immutable release, original approval, tag, candidate digest, source CI and Web receipt. Site receives a source archive. Cloud receives the original Web archive. Each artifact includes the candidate record, Web receipt and `SHA256SUMS`. A handoff leaves production unchanged. Keep betas in preview.

For a local checkout and Web files, use a new directory.

```sh
pnpm release stage v1.4.0-beta.1 ../release-v1.4.0-beta.1
. ../release-v1.4.0-beta.1/release.env
```

The script checks out the tag and compares its commit, version, archive and directory SHA-256 digests and page and worker build IDs before writing the environment file. On failure inspect the preserved directory and retry in a new one. Digests check consistency. Verify release provenance separately.

- **Site and docs**. Run `pnpm build` in a disposable site checkout. Its sync step reads docs, branding and URLs from `RAMULUS_SOURCE_DIR`. Preview before deployment.
- **Web workbench**. Install frozen dependencies in the staged source checkout. Cloud can check contracts against `RAMULUS_CORE_DIR` and `RAMULUS_WEB_REVISION`, then stage the build using `RAMULUS_WEB_DIST` and `RAMULUS_WEB_SHA256`. The deployer pins the Cloud revision separately, retains the previous assets and tests old tabs, offline startup and updates. Keep betas in preview.
- **Independent services**. API, Relay, database migrations and store submissions have their own acceptance and recovery steps. Private repositories and deployment credentials stay outside the main build. Retry a failed handoff from the same tag without republishing Desktop. For `ramulus.app`, follow the [hosted Web procedure](#hosted-web) and its separate review.

## Choose the scope

| Goal | Trigger | Result |
| --- | --- | --- |
| Preview | [Release Desktop + Web](../../../.github/workflows/release-desktop.yml) on main with `operation=plan` and `channel=beta` or `stable` | Version, SHA and changelog only |
| Rehearse | `operation=rehearsal` (default) on a branch | Artifacts retained for 14 days using `0.0.0` or `0.0.0-beta.0` |
| Desktop beta or stable | `operation=candidate` on main with the reviewed channel | Mac signing and notarization, optional Windows signing, then `desktop-release` approval. Beta stays out of Latest. Stable becomes Latest |
| Hosted Web | Use the successful upstream Web build and review an isolated preview | Only a human-approved promotion changes `ramulus.app` |
| Standalone Web | Build and deploy the complete site as described below | Browsers update through a waiting service worker |
| [Mobile](../../../.github/workflows/release-mobile.yml) | Manual dispatch or `mobile-v*` | Tag builds are unsigned. TestFlight requires a separate manual request and approval |
| [npm packages](#npm-packages) | Verify platforms, publish immutable `npm-v*` assets, then stage each package | Separate registry approval with 2FA |

Desktop tags do not trigger Mobile. For signed Mobile artifacts dispatch on main with `require_signing=true`. Review the [mobile checklist](../../../apps/mobile/README.md#ai-sharing-and-store-review). Only `ios` or `all` with `upload_testflight=true` requests a signed IPA export. Check its SHA-256 before approving `testflight`. The upload job downloads the same IPA, verifies it again and uploads it to App Store Connect. Confirm processing separately.

### Rehearse the full release without publishing

For a routine packaging check, leave both signing options off. Run this command with GitHub CLI, replacing `main` with the target branch.

```sh
gh workflow run release-desktop.yml --ref main -f operation=rehearsal -f channel=beta
```

With both signing options off, this run requires no signing credentials. Check the four native packaging jobs and Web, then download `ramulus-manifests`. The read-only assembly job checks the Web receipt and Linux driver source revision, requires both Mac architectures, the Windows installer and all three Linux formats, and generates three update manifests. To check the original artifacts, extract each into its own directory named after the artifact, then run `sha256sum -c ramulus-manifests/SHA256SUMS` from their parent directory. These are rehearsal files. Only a candidate with signed and notarized Mac apps can reach the separate approval job.

Unsigned rehearsals build all installer formats. The Computer driver uses optimization level 1, 16 code generation units and no link-time optimization, with a separate Rust cache. The Mac ZIP, Windows installer and Linux DEB and RPM use faster compression. Use a signed candidate for performance and download size measurements. Candidates and explicit signing tests use the normal release settings.

While the native runners compile the Computer driver, the Web job builds the Desktop client and its same-origin Web app in parallel. It saves them in `desktop-clients-<attempt>` for one day before building the separate remote Web archive. Each runner checks the revision, version and file digests before reuse. If the artifact is absent, including on a package-only retry, the runner builds both clients locally. A failed integrity check stops packaging. The intermediate artifact stays out of the release.

Each packaging job starts the staged driver, queries an in-memory SQLite database and runs a command in a terminal. Both Mac jobs target the app's macOS 13 minimum for the driver and check that its Swift search path contains only `/usr/lib/swift`. Unsigned Mac rehearsals repeat the native checks inside the apps from the ZIP and the mounted DMG, and check the Finder background and Applications link.

For unsigned Windows rehearsals, the disposable runner checks that the installer and app are unsigned, installs for the current user, repeats the native checks with the installed Electron executable and uninstalls. This silent test leaves the interactive installer and SmartScreen prompts untested.

Beta and stable candidates always require signed and notarized Mac apps. Leave all three Windows settings unset to ship an unsigned Windows installer. A complete configuration enables Windows signing automatically for candidates. Partial settings, an invalid fingerprint or a failed signature check stop the run. Enabling `require_signing` requires both platforms even when no Windows credentials are configured.

### Apple signing rehearsal

Wait for an active team in [Certificates, Identifiers & Profiles](https://developer.apple.com/account/resources/). A pending purchase does not grant signing access. Use separate keys for Developer ID Application and Apple Distribution. Verify the public keys against their original certificate requests, then check the team, expiry and private-key pairing in Keychain Access. Keep encrypted backups and passwords outside source control and build logs.

- **Mac.** After the reviewed commit passes push CI on `main`, run Release Desktop + Web on that revision with only `sign_macos` enabled. This checks signing, notarization and stapled tickets for the app and DMG on Apple silicon and Intel without Windows credentials. Windows and Linux still build. No release is published. Use `require_signing` to rehearse both signing platforms. Candidates always require both.
- **iPhone and iPad.** Register `dev.ramulus.mobile` and `dev.ramulus.mobile.ShareExtension` in the same team. Assign `group.dev.ramulus.mobile` to both, and enable Push Notifications and Associated Domains for the main app. Use a separate App Store Connect provisioning profile for each target with the same Apple Distribution certificate. Check the domain in the main app entitlements before release. Run Release Mobile with `platform=ios`, `require_signing=true` and `upload_testflight=false` first. Check the [mobile signing inputs](../../../apps/mobile/README.md) separately from APNs delivery credentials.

## npm packages

1. Choose an unused version such as `0.1.0-beta.3`. From one clean commit, run [Verify npm Host platforms](../../../.github/workflows/npm-platforms.yml) with that version. Check all five native jobs, the source revision and each artifact digest. Extract the five tested Host tarballs into a new output directory. Keep their bytes unchanged.

   On Linux x64 and ARM64, keep the portable archives separate from npm staging. The [portable builder](../../../scripts/npm/host/portable.mjs) verifies the tested Host tarball and the pinned Node archive, then adds Node, the complete upstream npm distribution (including npx and dependency notices), licenses and an optional systemd user unit. Review the upstream Node checksums, npm version and licenses whenever `.node-version` changes. Run both smoke tests. The portable test installs a local tool offline and runs it through npx in a real Workbench terminal with a minimal initial PATH. Check SSH forwarding, private pairing, rejection of a reused link and reconnect after restart with a fresh user profile. See the [server guide](../../../scripts/npm/host/README.md).

2. Review the Desktop URLs, sizes and SHA-256 values in `scripts/npm/desktop-assets.json` against the published installers. From the same commit and frozen installation run the commands below. The launcher pins the exact Host archives in the output directory.

```sh
version=0.1.0-beta.3
out=../npm-$version
node --test scripts/npm/*/*.test.mjs
node scripts/npm/pack.mjs developer --version "$version" --out "$out"
node scripts/npm/pack.mjs launcher --version "$version" --out "$out"
(cd "$out" && cp github-only/*.tgz . && shasum -a 256 *.tgz *.tar.gz > SHA256SUMS)
```

3. Inspect licenses and digests for five public npm packages, five native Host archives, the legacy server update and two portable bundles. Native Hosts and the update from `github-only/` are marked `private` for GitHub distribution only. Older server updaters require that exact filename. Test the [launcher](../../../scripts/npm/README.md) with an isolated home and offline directory. Push an annotated `npm-v$version` tag at the verified commit. Upload the top-level archives, portable checksums and `SHA256SUMS` to a draft GitHub release. Verify each digest before publication. Keep npm releases out of Latest and mark betas as prereleases.
   Test `ramulus-ai pwa` on a desktop using a disposable profile and a separate port. Cancel once, then confirm startup. Check the installation control after pairing, terminal exit, reopening with the same origin, `pwa --pair` and an explicit service stop. Verify the normal foreground and headless paths separately.

   **Optional Desktop Host distribution.** The native packer produces `<archive>.desktop-v1.sha256` alongside each eligible `.tgz`. Upload this companion to the draft only for a platform tested with the oldest supported protocol-v1 Desktop. Verify the exact SHA-256 line (lowercase archive digest, two spaces, archive basename, LF), the packaged runtime under Desktop's Electron, startup with existing data, the older Workbench and service controls, reconnect and rollback. Omit the companion for an untested or incompatible target. An ordinary npm release stays independent. A breaking Desktop bridge, Workbench or service protocol change needs a new compatibility version. This declaration authorizes a Host download through the immutable release and leaves Desktop signing and publication separate.

4. Verify the immutable release with `gh release verify "npm-v$version"` and each file with `gh release verify-asset "npm-v$version" "$file"`. Test an anonymous download and a fresh Host start. The launcher requires the GitHub files before registry distribution.
5. Publish only `ramulus-ai`, `@ramulus-ai/sdk`, `@ramulus-ai/relay`, `@ramulus-ai/plugin-sdk` and `@ramulus-ai/create-plugin` to npm. Configure a staging-only trusted publisher for each package using `ramulus-ai/ramulus`, `npm-stage.yml` and `npm-staging`. Run [Stage verified npm packages](../../../.github/workflows/npm-stage.yml) on main for each package. After review, the job rechecks main CI on the annotated tag’s commit and file attestations before staging the original archive. Use `latest` only for stable versions.
6. Inspect `npm stage list --json` and match package names, versions, tags, publishers and checksums. Wait for validation and [approve the batch with 2FA](https://docs.npmjs.com/staged-publishing/). Check each registry tag and SHA-512 integrity against the archive and test a clean install. Check partial results before retrying.

For `ENEEDAUTH`, check the [trusted publisher](https://docs.npmjs.com/trusted-publishers/) for each npm package, including organization, repository, workflow filename, environment and staging permission. Inspect existing staged versions before retrying. Keep personal login tokens out of CI.

## Distribution notices

Run `pnpm check:licenses`, `pnpm computer:check-licenses` and `node --test scripts/distribution-notices.test.mjs` against the frozen installation. The checks evaluate grouped SPDX expressions and pin package exceptions to reviewed versions and license declarations. For any new exception, inspect the original archive, document the grant and add a regression test.

The Web and Mobile builds write `dist/legal/` with the root license, brand terms, third-party notices and `dependencies.txt`. The inventory includes installed production dependencies, available optional dependencies, peers and the bundled fonts. Desktop adds Host, CLI, Electron, Chromium, the Computer driver and its locked Cargo graph, and the staged tools. This conservative inventory can include components absent from a particular platform. Review native platform dependencies and nested third-party assets separately.

- Compare the final Web tree with `node scripts/distribution-notices.mjs web apps/web/dist --verify` before archiving. Preserve `legal/` when deploying the PWA or serving it through another product.
- Check the unpacked Desktop application's `Resources/legal/` or `resources/legal/` and `host/web/legal/`. The builder repeats the comparison after packing. Check that a fresh install retains the files and that `dependencies.txt` includes the four font notices. Verify that the release offers source access for each component whose license requires it.
- Desktop release builds stage the reviewed uv and ripgrep versions. Before extraction, the workflow verifies archive SHA-256 hashes against the build matrix. When changing a version, review the upstream checksums for each target and update the matrix, workflow versions, [tool versions](../../../scripts/distribution-notices.mjs), tests and upstream MIT texts in [scripts/licenses](../../../scripts/licenses). Keep the [uv](https://github.com/astral-sh/uv/blob/0.8.3/LICENSE-MIT) and [ripgrep](https://github.com/BurntSushi/ripgrep/blob/14.1.1/LICENSE-MIT) texts with their respective versions. Check the embedded [PCRE2 license](https://github.com/PCRE2Project/pcre2/blob/pcre2-10.43/LICENCE) against `rg --pcre2-version` and audit both tools’ statically linked dependencies against their release lockfiles. The other supplements come from [clipboard-win](https://github.com/DoumanAsh/clipboard-win/blob/ed27008ae5d1f10cfbb266de039f0fb35fd05a56/LICENSE) and [werift](https://github.com/shinyoshiaki/werift-webrtc/blob/7556adc12bd859cdeed38cad63e53e06a6642b00/NOTICE).
- Use installed Bun and Git or obtain Bun and Windows MinGit through runtime management. Check first use with and without network access. Before resuming offline bundling, review all included components, provide exact corresponding source and build scripts for [MinGit](https://github.com/git-for-windows/git/blob/v2.47.1.windows.1/COPYING), and verify how users can rebuild and relink [Bun](https://github.com/oven-sh/bun/blob/bun-v1.3.13/LICENSE.md) with modified LGPL libraries.

Keep `Ramulus-computer-source.tar.gz` beside the Linux installers on every download mirror. It includes the matching driver source, its Cargo lockfile, the exact Plasma crate and `REBUILD.txt`. The Linux package also includes the original window management protocol XML and the LGPL 2.1 text. Download and extract the source attachment, check `sha256sum -c SHA256SUMS` inside the extracted directory, and follow the instructions to rebuild with a modified crate. Set `RAMULUS_COMPUTER_BIN` to the replacement executable before starting Desktop.

## Desktop checklist

1. Confirm the repository, commit and version. Use the project's pinned Node and pnpm, run `pnpm install --frozen-lockfile` and complete the [relevant acceptance checks](verification.md). Replace the example with an unused version higher than the installed version you intend to update. Numeric components reject leading zeros.
2. Check [Release Desktop + Web](../../../.github/workflows/release-desktop.yml) permissions and secrets. The publishing job needs `contents: write`. macOS requires `CSC_LINK`, `CSC_KEY_PASSWORD`, `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD` and `APPLE_TEAM_ID`. Store signing secrets in `release-signing`. Sign once when building the candidate. Reserve a separate [signing rehearsal](#apple-signing-rehearsal) for testing signing changes or diagnosing failures.

   For optional Windows signing, add `WIN_CSC_LINK` and `WIN_CSC_KEY_PASSWORD` to `release-signing`. Set the Actions repository variable `WIN_SIGNER_SHA256` to the [SHA-256 fingerprint](https://learn.microsoft.com/dotnet/api/system.security.cryptography.x509certificates.x509certificate.getcerthashstring) of the approved Windows leaf certificate, as 64 hex digits without separators. Obtain it from the issuer or a separately verified copy of the public certificate. Confirm the publisher and update the fingerprint when the certificate changes.

   Every candidate requires Mac signing. Each Mac runner signs, notarizes and staples the app for the ZIP updater, then [signs and notarizes the DMG](https://developer.apple.com/documentation/xcode/packaging-mac-software-for-distribution) and staples its own ticket. Only the ZIP needs an update blockmap. Before upload, the workflow checks the DMG’s [Developer ID and team](https://developer.apple.com/documentation/technotes/tn3127-inside-code-signing-requirements/), [stapled ticket](https://developer.apple.com/documentation/security/resolving-common-notarization-issues), Gatekeeper assessment and Applications link. Both enclosed apps must pass nested signature, team, bundle ID, ticket and `syspolicy_check distribution` checks. When Windows signing is enabled, it requires valid [Authenticode signatures](https://learn.microsoft.com/powershell/module/microsoft.powershell.security/get-authenticodesignature) from the approved certificate on both the installer and the main executable in `win-unpacked`. If a draft contains unexpected assets, publication stops for review.
3. Choose one reviewed tag from the plan. Use a single line of up to 160 UTF-16 code units for the in-app summary. Reserve the exact prefix `[important] ` for high-impact updates. **This command requests signing and notarization.** Replace the example with the reviewed tag and text.

```sh
pnpm release prepare v1.4.0-beta.1 "Improve reconnect after sleep"
```

   The command checks the plan again and dispatches `operation=candidate` on main with `channel`, `version_tag`, `revision` and `summary`. The Actions form can also select a version automatically when `version_tag` is empty. Use the full expected main SHA in `revision` to reject a race. No Desktop tag is pushed by hand.

4. Match the run to the reviewed SHA. Check the four packaging jobs, Web receipt, Linux driver source, changelog and `candidate.json` SHA-256 in the assembly summary. The release notes show each platform’s status. In `candidate.json`, `signing.mac` and `signing.win` record verification separately. The legacy `signed` flag is true only when both passed. Verify installation, migration and recovery on the relevant platforms. A human reviewer can reject the run or approve `desktop-release` in Actions.
5. The publishing job rechecks the files, approval, main tip and CI. It creates an annotated tag binding the summary, commit, run and candidate digest, uploads the same files to a draft and compares every asset digest before publication. Only this job has `contents: write`. The read-only verification job downloads the public files anonymously and verifies hashes, all three updater manifests and the stable Latest target. Keep `verification.json` with the run link and results.
6. On a previous installation, check for updates, download, choose Later, reopen Settings and verify the version after restart. Test unsigned Windows installers on a clean machine and check for [SmartScreen warnings](https://learn.microsoft.com/windows/apps/package-and-deploy/smartscreen-reputation). Older installations that verify a specific publisher may reject unsigned updates. Test manual installation in that case. Confirm a Stable client skips beta releases. Record the workflow URL, commit hash, signing results and outcomes per platform.

## Manifests and reminders

The [version script](../../../apps/desktop/scripts/release-metadata.mjs) extracts the version, importance and up to 160 UTF-16 code units of original summary text. Its `stamp` operation modifies the build checkout's Desktop `package.json`. Leave that step to CI. The workflow supplies the version to Desktop, the bundled Host, CLI and Web. Important manifests prefix `releaseName` as above. The summary is stored in `ramulusSummary`.

| Platform | Stable | Beta | In-app delivery |
| --- | --- | --- | --- |
| macOS | `latest-mac.yml` | `beta-mac.yml` | Both ZIP architectures in one manifest. DMGs support manual installation |
| Windows | `latest.yml` | `beta.yml` | x64 EXE |
| Linux | `latest-linux.yml` | `beta-linux.yml` | x64 AppImage. Use the package manager for DEB and RPM |

Verify `version`, `files[].url`, byte sizes and Base64 SHA-512 hashes. Run `openssl dgst -sha512 -binary "$file" | openssl base64 -A` on the corresponding download. Verify each declared platform signature separately.

- The [Desktop updater](../../../apps/desktop/src/main/updater.ts) waits at least one minute after startup. Checks are spaced 12 hours apart on Stable and six hours apart on Beta. Automatic installs on quit. Ask mode waits for confirmation after downloading. Manual disables scheduled checks. A seven-day pause suspends background checks and quit-time installation. Manual checks can still download.
- Desktop surfaces routine releases after 24 hours of readiness and important releases immediately upon readiness. Importance neither forces a refresh nor wakes disabled checks. Later suppresses that channel, version and importance combination while preserving the installation policy.
- The [Workbench](../../../packages/workbench-ui/src/shell/UpdateNotice.tsx) shows details in the bottom-right corner. Routine notices can shrink into the toolbar after 20 seconds. Hover, keyboard focus, unsaved files and failed actions prevent automatic collapse. Important notices collapse manually. Phones show notices only on the Workbench list. Settings retains the install or refresh action. Unsaved files block updates through the card.

## Hosted Web

The hosted PWA has an independent release cycle. It can ship without a Desktop tag, npm release, website change, API migration or Relay rollout. For a coordinated release, match the exact public revision across targets and keep their approvals and recovery separate. The existing tagged Desktop build and handoff remain available for distribution.

1. [CI](../../../.github/workflows/ci.yml) builds a remote Web bundle with neutral version, commit and time fields. Only an upstream main push retains `web-candidate-<attempt>` for 14 days. The [receipt](../../../scripts/ci/web.mjs) records the actual revision, run, attempt, shell ID, SHA-256 of the tree and editorial notes. A private consumer must validate the successful main push, its unique `CI gate`, the Web build and the exact artifact. PRs and forks receive no deployment credentials.
2. Compare the prepared files with the active build after applying the hosting policy. This includes changes from shared packages. A new revision or new notes alone leave production unchanged. Assign a proposed UTC date and sequence (`YYYY.MM.DD.n`) only when preparing a changed build. Freeze both the deployable tree and the previous shell with the combined asset set.
3. Before promoting, review the source range, version, notes, compatibility results, isolated preview and both digests. Test actual released npm and Desktop Hosts through [pairing, restart, reconnect and revocation](../../../apps/web/ci/check-host.mjs). Verify a two-tab upgrade, an uncached older chunk when available, offline startup and recovery. Keep a local backup of the active build and verify the recovery archive. A maintainer must inspect the loopback preview and confirm the exact release ID in the private checkout before publishing. Promote the reviewed files within 24 hours. A changed production base or preview needs another review.
4. Serve the previous entry with both asset sets before switching HTML and the worker together. Retain displaced chunks for at least seven days after promotion. Check the public bytes, cache headers, notices and previous assets. For recovery, obtain separate human approval and restore only the active deployment's matching recovery tree. Preserve the last allocated number and all local data.

### Write Web notes

For a visible change, add one file under [apps/web/changes](../../../apps/web/changes) with a stable, unique lowercase slug ending in `.json`. Use one line per language, each at most 160 UTF-16 code units. Keep the file until it has shipped. Use a new slug for a subsequent change. For example

```json
{
  "level": "feature",
  "en": "Review changes before refreshing.",
  "zh-CN": "刷新前可以查看更新内容。"
}
```

Unpublished entries accumulate across main pushes. The highest level wins. A build with no new entry defaults to `quiet`. Quiet updates remain available in Settings with no floating notice. A `feature` update can collapse into the toolbar. An `important` notice stays visible until the user acts. None force a refresh. Settings reads the installed document and waiting worker separately, and links to the corresponding public changes.

## Standalone Web

Specify a published GitHub version without the leading `v`. Omit the version when there is no corresponding release to link to the release list instead. This command only builds the site.

```sh
VITE_RAMULUS_RELEASE_VERSION=1.4.0 \
RAMULUS_RELEASE_SUMMARY='Improved workbench reconnection' \
RAMULUS_RELEASE_IMPORTANT=false \
pnpm --filter @ramulus/web build
```

Deploy `apps/web/dist` on one HTTPS origin. Upload hashed assets first, then switch the entry document and `sw.js` together. Allow worker script revalidation. Retain older assets for existing tabs, especially lazy chunks they may still need. Avoid partial deployments of only HTML or only the worker.

The [Web updater](../../../apps/web/src/updates.ts) reads the waiting worker's build metadata. It checks every 12 hours while visible and online. Navigation can also discover a deployment. The new build can activate after all old pages close or on Refresh now. Only the confirming tab reloads. Later syncs across same-origin tabs by build ID. Verify with two tabs on the previous release and confirm that updating one leaves the other open.

## Recovery

- **Interrupted build or publication.** Inspect the annotated tag, run ID, candidate digest, visibility and draft. Retry failed jobs only within the same run with the reviewed files. Existing matching uploads are preserved and conflicts stop publication. If only public verification failed, rerun that job alone. If main moved, artifacts expired or a fix is needed, plan and review a new candidate. Preserve used tags and public releases.
- **No update offered.** Check the platform, channel, version ordering, pause status, packaged build and manifest asset names. For Web, check HTTPS, worker registration and waiting state, and that the entry and worker belong to one build.
- **Update did not apply.** Save edits first. Web enables retry after ten seconds waiting for activation. For a faulty release, publish a higher version from a verified fix and document the impact and recovery steps. Desktop disables automatic downgrades. Removing a release cannot undo installations. For Web, restore a complete site build and check existing tabs.
