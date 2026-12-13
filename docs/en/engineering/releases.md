# Releases and app updates

[简体中文](../../zh-CN/engineering/releases.md) · [Documentation](../index.md) · [Verification](verification.md)

Coding agents use [ramulus-release](../../../.agents/skills/ramulus-release/SKILL.md) to distinguish release preparation, packaging rehearsals and authorized publication.

## One source for each release

For daily work, follow the [development and CI workflow](verification.md#daily-workflow). Pushing a branch runs checks without publishing. For a Desktop + Web release, start from a clean checkout of `ramulus-ai/ramulus` at the tip of `origin/main`. Substitute the proposed version in this read-only check.

```sh
pnpm release plan v1.4.0-beta.1
```

The command checks the single origin push destination, working tree, remote main revision and local and remote tag availability. **Verify the main commit before tagging.** [Release verification](../../../.github/workflows/require-ci.yml) runs before Desktop and Mobile tag builds, manual TestFlight uploads and npm staging. It requires a completed, successful `ci.yml` push on `main` for the exact commit and one successful `CI gate` from that run. Staging resolves the annotated `npm-v*` tag separately from the dispatch revision. PR, queue, nightly and manual runs cannot substitute for main. Manual packaging rehearsals remain available on branches.

If CI is pending or failed, the job stops before distribution. Inspect the main run. After a transient failure, rerun CI for that commit, then retry the release run. For a source fix, review the new main SHA and use an unused version. Do not move a published tag. Existing revisions without the gate lack the required evidence. Before pushing a tag, check the following on the same commit.

1. Match the SHA printed by `plan` to a successful [CI run on main](https://github.com/ramulus-ai/ramulus/actions/workflows/ci.yml?query=branch%3Amain) and any applicable Rust checks. Review the [acceptance results](verification.md#acceptance-tiers) and [publication checklist](publication.md).
2. Rehearse the intended package and signing options in Actions using the [scope table](#choose-the-scope). Verify the run's commit and inspect its artifacts. If the release commit changes, repeat these checks for the new SHA.
3. When ready to publish, follow the [Desktop checklist](#desktop-checklist) to push just the reviewed annotated tag. Check the resulting GitHub Release for installers, update manifests, `Ramulus-web.tar.gz` and `ramulus-release.json`. Check the Mobile run separately.

### Stage the same version for the site and Cloud

After publication, verify the Actions run and tag commit. Use an authenticated GitHub CLI, Git and tar with a new destination directory. These steps only prepare files.

```sh
pnpm release stage v1.4.0-beta.1 ../release-v1.4.0-beta.1
. ../release-v1.4.0-beta.1/release.env
```

The script checks out the tag and compares its commit, version, archive and directory SHA-256 digests and page and worker build IDs before writing the environment file. On failure inspect the preserved directory and retry in a new one. Digests check consistency. Verify release provenance separately.

- **Site and docs**. Run `pnpm build` in a disposable site checkout. Its sync step reads docs, branding and URLs from `RAMULUS_SOURCE_DIR`. Preview before deployment.
- **Web workbench**. Install frozen dependencies in the staged source checkout. Cloud can check contracts against `RAMULUS_CORE_DIR` and `RAMULUS_WEB_REVISION`, then stage the build using `RAMULUS_WEB_DIST` and `RAMULUS_WEB_SHA256`. The deployer pins the Cloud revision separately, retains the previous assets and tests old tabs, offline startup and updates. Keep betas in preview.
- **Independent services**. API, Relay, database migrations and store submissions have their own acceptance and recovery steps. Private repositories and deployment credentials stay outside the main build. Retry a failed site or Web deployment from the same tag without republishing Desktop.

## Choose the scope

| Goal | Trigger | Result |
| --- | --- | --- |
| Rehearse packaging | Run [Release Desktop + Web](../../../.github/workflows/release-desktop.yml) manually on the chosen branch and `channel`. Leave both signing options off for an unsigned rehearsal | Workflow artifacts retained for 14 days without publishing a release. Branch previews use `0.0.0` or `0.0.0-beta.0` |
| Desktop beta | Push a tag like `v1.4.0-beta.1` | A prerelease excluded from Latest |
| Desktop stable | Push a tag like `v1.4.0` | A full GitHub Release. Verify the Latest target afterwards |
| Standalone Web | Build and deploy the complete site as described below | Browsers update through a waiting service worker |
| Mobile only | Run Release Mobile or push `mobile-v*` | Separate mobile artifacts. Tag pushes never upload to TestFlight |
| [npm packages](#npm-packages) | Run Verify npm Host platforms manually, then follow the separate `npm-v*` release and staging steps | Pushing the tag alone does not publish to npm. Review and approve the staged packages separately |

**Every `v*` tag push also triggers [Release Mobile](../../../.github/workflows/release-mobile.yml).** Desktop publication runs independently of mobile builds and website deployment.

For signed artifacts, dispatch Release Mobile with `require_signing` enabled. Check the [mobile review checklist](../../../apps/mobile/README.md#ai-sharing-and-store-review) before distribution. Only a manual dispatch targeting `ios` or `all` with `upload_testflight` enabled requests an upload. This also requires iOS signing. Missing signing inputs, failed IPA export, missing upload credentials or a failed transfer fail the requested upload. Confirm processing in App Store Connect separately.

### Rehearse the full release without publishing

Run this command with GitHub CLI, replacing `main` with the target branch. Use the same reviewed commit for the signing rehearsal.

```sh
gh workflow run release-desktop.yml --ref main -f channel=beta
```

With both signing options off, this run requires no signing credentials. Check the four native packaging jobs and Web, then download `ramulus-manifests`. The read-only assembly job checks the Web receipt and Linux driver source revision, requires both Mac architectures, the Windows installer and all three Linux formats, and generates three update manifests. To check the original artifacts, extract each into its own directory named after the artifact, then run `sha256sum -c ramulus-manifests/SHA256SUMS` from their parent directory. These are rehearsal files. Only a tag push can start the separate publishing job.

For signed runs, the workflow checks the required settings before building. This checks their presence and the Windows fingerprint format. The packaging jobs verify the actual signatures and notarization. Both beta and stable tags require Mac and Windows signing.

### Apple signing rehearsal

Wait for an active team in [Certificates, Identifiers & Profiles](https://developer.apple.com/account/resources/). A pending purchase does not grant signing access. Use separate keys for Developer ID Application and Apple Distribution. Verify the public keys against their original certificate requests, then check the team, expiry and private-key pairing in Keychain Access. Keep encrypted backups and passwords outside source control and build logs.

- **Mac.** Run Release Desktop + Web manually on a reviewed revision with only `sign_macos` enabled. This exercises Apple silicon and Intel signing, notarization and ticket checks without Windows credentials. Windows and Linux still build. No release is published. Use `require_signing` to rehearse both signing platforms. Tag builds always require both.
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

4. Verify the immutable release with `gh release verify "npm-v$version"` and each file with `gh release verify-asset "npm-v$version" "$file"`. Test an anonymous download and a fresh Host start. The launcher requires the GitHub files before registry distribution.
5. Publish only `ramulus-ai`, `@ramulus-ai/sdk`, `@ramulus-ai/relay`, `@ramulus-ai/plugin-sdk` and `@ramulus-ai/create-plugin` to npm. For a first beta, run `npm stage publish "$file" --ignore-scripts --access public --tag beta --registry=https://registry.npmjs.org/` on those five verified files. For future versions configure each package to trust only staging from `ramulus-ai/ramulus` and `npm-stage.yml` on GitHub. Run [Stage verified npm packages](../../../.github/workflows/npm-stage.yml) on main for each package. Use `latest` only for stable versions.
6. Inspect `npm stage list --json` and match package names, versions, tags, publishers and checksums. Wait for validation and [approve the batch with 2FA](https://docs.npmjs.com/staged-publishing/). Check each registry tag and SHA-512 integrity against the archive and test a clean install. Check partial results before retrying.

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
2. Check [Release Desktop + Web](../../../.github/workflows/release-desktop.yml) permissions and secrets. The publishing job needs `contents: write`. macOS requires `CSC_LINK`, `CSC_KEY_PASSWORD`, `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD` and `APPLE_TEAM_ID`. Windows requires `WIN_CSC_LINK` and `WIN_CSC_KEY_PASSWORD`. Rehearse the release commit with `require_signing` enabled for both platforms. Use `sign_macos` alone for a Mac signing rehearsal. Manual runs never publish a release.

   Set the Actions repository variable `WIN_SIGNER_SHA256` to the [SHA-256 fingerprint](https://learn.microsoft.com/dotnet/api/system.security.cryptography.x509certificates.x509certificate.getcerthashstring) of the approved Windows leaf certificate, as 64 hex digits without separators. Obtain it from the issuer or a separately verified copy of the public certificate. Confirm the publisher and update the fingerprint when the certificate changes.

   Pushing a release tag always requires signing. Before uploading artifacts, the workflow opens both the ZIP and DMG on each Mac runner and checks the enclosed app’s nested signatures, [Developer ID and team](https://developer.apple.com/documentation/technotes/tn3127-inside-code-signing-requirements/), bundle ID and [stapled notarization ticket](https://developer.apple.com/documentation/security/resolving-common-notarization-issues). On Windows it requires valid [Authenticode signatures](https://learn.microsoft.com/powershell/module/microsoft.powershell.security/get-authenticodesignature) from the approved certificate on both the installer and the main executable in `win-unpacked`. If a draft contains unexpected assets, publication stops for review.
3. Use an annotated tag with a one-line description of the user-visible change. Leave routine subjects unprefixed. For important fixes use the exact lowercase prefix `[important] ` with its trailing space. Reserve this for high-impact changes. Lightweight tags carry no summary and commit titles are ignored.

```sh
tag=v1.4.0-beta.1
pnpm release plan "$tag"
```

Proceed when the remote has no matching tag and HEAD is the release commit. A routine subject could read “Review updates from Settings”.

```sh
git tag -a "$tag" -m "[important] Fix reconnecting to the workbench after sleep"
git for-each-ref --format='%(objecttype) %(refname:short) %(subject)' "refs/tags/$tag"
git rev-parse "$tag^{commit}"
```

Verify the object type is `tag`, read the subject and confirm the commit hash. **The next command starts publication.** Push only this tag.

```sh
git push origin "refs/tags/$tag"
```

4. Wait for macOS arm64 and x64, Windows x64 and Linux x64. The workflow collects their artifacts, generates manifests and publishes the draft. After validating a beta, repeat with a new stable tag such as `v1.4.0`. Keep the beta tag intact.
5. Check prerelease status, installers, manifests and generated notes in GitHub Releases. Add user-facing changes, platforms, compatibility, known issues and recovery advice. The app’s Release notes button opens that tag's page. Editing the page leaves the embedded summary unchanged.
6. On an installed, signed previous version, check for updates, download, choose Later, reopen Settings and verify the version after restart. Confirm a Stable client skips beta releases. Record the workflow URL, commit hash, signing results and outcomes per platform.

## Manifests and reminders

The [version script](../../../apps/desktop/scripts/release-metadata.mjs) extracts the version, importance and up to 160 UTF-16 code units of original summary text. Its `stamp` operation modifies the build checkout's Desktop `package.json`. Leave that step to CI. The workflow supplies the version to Desktop, the bundled Host, CLI and Web. Important manifests prefix `releaseName` as above. The summary is stored in `ramulusSummary`.

| Platform | Stable | Beta | In-app delivery |
| --- | --- | --- | --- |
| macOS | `latest-mac.yml` | `beta-mac.yml` | Both ZIP architectures in one manifest. DMGs support manual installation |
| Windows | `latest.yml` | `beta.yml` | x64 EXE |
| Linux | `latest-linux.yml` | `beta-linux.yml` | x64 AppImage. Use the package manager for DEB and RPM |

Verify `version`, `files[].url`, byte sizes and Base64 SHA-512 hashes. Run `openssl dgst -sha512 -binary "$file" | openssl base64 -A` on the corresponding download. Verify platform signatures separately.

- The [Desktop updater](../../../apps/desktop/src/main/updater.ts) waits at least one minute after startup. Checks are spaced 12 hours apart on Stable and six hours apart on Beta. Automatic installs on quit. Ask mode waits for confirmation after downloading. Manual disables scheduled checks. A seven-day pause suspends background checks and quit-time installation. Manual checks can still download.
- Desktop surfaces routine releases after 24 hours of readiness and important releases immediately upon readiness. Importance neither forces a refresh nor wakes disabled checks. Later suppresses that channel, version and importance combination while preserving the installation policy.
- The [Workbench](../../../packages/workbench-ui/src/shell/UpdateNotice.tsx) shows details in the bottom-right corner. Routine notices can shrink into the toolbar after 20 seconds. Hover, keyboard focus, unsaved files and failed actions prevent automatic collapse. Important notices collapse manually. Phones show notices only on the Workbench list. Settings retains the install or refresh action. Unsaved files block updates through the card.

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

- **Interrupted build or publication.** Check the tag's commit, workflow and draft state. After fixing credentials or infrastructure, rerun the workflow on the same commit. Existing drafts allow replacement uploads of the same name. Publication refuses to overwrite a public release.
- **No update offered.** Check the platform, channel, version ordering, pause status, packaged build and manifest asset names. For Web, check HTTPS, worker registration and waiting state, and that the entry and worker belong to one build.
- **Update did not apply.** Save edits first. Web enables retry after ten seconds waiting for activation. For a faulty release, publish a higher version from a verified fix and document the impact and recovery steps. Desktop disables automatic downgrades. Removing a release cannot undo installations. For Web, restore a complete site build and check existing tabs.
