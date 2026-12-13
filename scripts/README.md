# scripts

[简体中文](README.zh-CN.md)

`distribution-notices.mjs` generates the `legal/` directory for each release target from installed production dependencies. Keep the entire directory, including `computer-LICENSE.md`. The `linux-source` target keeps `native/computer/LICENSE.md` in its original location inside the driver source archive. The packaged Markdown links to local licenses and to the brand directory and publication guide at the product checkout’s commit. Source archives without Git metadata and checkouts that have yet to commit the guide use `main`. Version-specific supplements cover missing upstream notices. See the [release checklist](../docs/en/engineering/releases.md).

Repository build, check, package, test and verification scripts. Add a script here when a root `package.json` script needs more than a one-line command.

[Release guide](../docs/en/engineering/releases.md) · `pnpm release plan <tag>` checks the release target. `pnpm release stage <tag> <directory>` prepares one version for the site and Web.

The [CI scripts](ci/) select checks, validate job outcomes, summarize timing and verify the release commit. The [verification guide](../docs/en/engineering/verification.md#what-ci-covers) covers the event matrix and the one-time main rule setup. Run `node --test scripts/ci/*.test.mjs` to exercise the policy without changing GitHub.

`verify.ts` runs the root check (`biome check --error-on-warnings`, architecture boundaries, and lint ratchet) and workspace verification tasks through Turbo. In changed mode it resolves the Git merge base and passes the changed packages and their dependents to Turbo.

`check-architecture.ts` (`pnpm lint:arch`) verifies pnpm catalog and `workspace:*` dependency hygiene, ensures the workspace dependency graph is acyclic, enforces cross-package layering rules ([Layering](../docs/en/architecture/layering.md)), and ratchets Host `application/` runtime imports from infrastructure modules.

`check-lint-ratchet.ts` (`pnpm lint:ratchet`) locks baseline counts for legacy lint debt (`useExhaustiveDependencies`, `noArrayIndexKey`, and production `noNonNullAssertion`) so no new violations enter while `pnpm check` stays strictly zero-warning.

`check-licenses.ts` (`pnpm check:licenses`) verifies that all workspace manifests declare `Apache-2.0` and audits every resolved package in `node_modules/.pnpm` against the repository's SPDX license policy (wired into `pnpm check:ci`).

The same command runs `integration-icons.ts` offline. It checks both file icon sets, the SHA-256 of each Agent and provider SVG (LF line endings), the [source inventory](integration-icons.tsv) and the [attributions](../THIRD_PARTY_NOTICES.md#file-icons-and-integration-artwork). To repeat the source comparison, run `node scripts/integration-icons.ts <directory>`. In that directory, use the extracted `icons/` folders from `material-icon-theme@5.41.0`, `@lobehub/icons-static-svg@1.107.0` and `@lobehub/icons-static-svg@1.80.0` as `material/`, `lobe/` and `lobe-qwen/` respectively. Place the [pinned ACP Registry tree](https://github.com/agentclientprotocol/registry/tree/04610330fb6ad51d21f1ada2366ba0ef7bc9f9c7) in `acp/`.

Also put the [Paseo snapshot](https://github.com/getpaseo/paseo/tree/06cd31178e1c36ac8ec71663a2bbc9d765df5a86) in `paseo/` and [Pi’s original light-background SVG](https://pi.dev/logo-on-light.svg) in `pi/logo-on-light.svg`. Only the paths listed in the inventory are read. The Pi URL is unversioned, so the check pins its SHA-256 and compares the three colors and paths after mapping the original grid to the local 24-unit canvas (`rescaled`).

The remaining comparison types are normalized markup (`svg`), matching paths (`paths`), selected paths (`subset`) and insufficient evidence (`unverified`). The ten unverified Workbench provider files were present in the initial commit on the main branch. Comparing their ordered SVG shape coordinates against Simple Icons 16.40.0, Lobe Icons 1.50.0, 1.80.0, 1.100.0 and 1.107.0 and the pinned ACP Registry yielded no exact matches. This does not establish authorship. For example, the Workbench Groq and OpenRouter files differ from their design counterparts. Obtain the source files or a creator’s account of their origin before changing the records. Review [brand permissions](../docs/en/engineering/publication.md#public-source) separately.

`dev.ts` (`pnpm dev:all`) starts the two-tier hot-reloading Host alongside Desktop (or Web/H5 with `--web`), with optional `--defer-busy` and `--takeover` flags.

`accept-env.ts` (`pnpm accept:env up|status|cli|restart-host|fault|smoke|down`) provisions, exercises, and tears down isolated, test-port acceptance environments (`dev-h5` by default, plus `prod-h5`, `host-only`, and on-demand `desktop` or `multi-host` with `--peers`/`--relay` only when those T3/T5 boundaries are touched) with out-of-repo `RAMULUS_HOME`, stripped outer Ramulus session tokens, `inner-ramulus` CLI shim(s), optional Git workspace seeding, live Dev H5 weak-network/offline/SSE/WebSocket fault injection (`fault`), one-command end-to-end smoke checks (`smoke`), targeted Host/Peer/Relay restart checks, and an automatic idle-TTL watchdog.

`accept-tablet.ts` (`pnpm accept:tablet --env <name> | --url <webUrl> --out <dir> [--json]`) drives an isolated `accept:env` Web/H5 instance through outer `ramulus browser` across the canonical landscape and portrait tablet matrix (`860 × 640`, `1024 × 640`, `1180 × 820`, `820 × 1180`) under coarse touch, Light/Dark, Ramulus palette, and `zh-CN`/`en` locales — asserting zero bottom-left menu overflow, zero topbar collision, zero footer label truncation, in-place Language/Display drill-ins, seamless Navigation rail re-anchoring, toggle-on-reclick dismissal, `medium-sheet` topbar `inert`, and zero console errors while capturing PNG screenshots for visual review.

`accept-mobile.ts` (`pnpm accept:mobile doctor|devices|boot|build|install|launch|connect|open-url|screenshot|ui-tree|tap|swipe|type|key|webview-eval|webview-console|appearance|font-scale|logs|shutdown`) drives Android Emulators (`adb` / `emulator` + Debug WebView CDP over `adb forward`) and iOS Simulators (`xcrun simctl` / `xcodebuild`, bridging `ui-tree`/`tap`/`swipe`/`type`/`key` through outer `ramulus computer` when Simulator.app is open) directly with zero external orchestrator dependencies, connecting to `pnpm accept:env` isolated Hosts via `adb reverse` (Android) or shared loopback (iOS) and one-time `ramulus://invite#...` deep links. Use ONLY when T3 `@ramulus/mobile` native boundaries are touched.
