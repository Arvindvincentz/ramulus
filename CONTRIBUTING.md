# Contributing to Ramulus

Ramulus is a public open-source project maintained collaboratively for long-term use. Bug reports, reproducible examples, documentation fixes, translations, reviews and code are welcome. Follow the [Code of Conduct](CODE_OF_CONDUCT.md). Report vulnerabilities privately through [SECURITY.md](SECURITY.md).

## Propose a change

Search existing issues and PRs first. For a bug, include the version, platform, steps, expected behavior and observed result. Remove personal data from logs and screenshots. For a small fix, open a focused PR directly. For a public API, storage, permission or design change, describe the problem, affected users and alternatives in an issue or draft PR so maintainers can agree on a path.

Use a branch in your fork, or a task branch if you have write access. Target `ramulus-ai/ramulus:main`. A first-time contributor's workflow may wait for maintainer review. Contributors need no signing keys, registry tokens or live provider accounts for ordinary checks.

## Compatibility and review

Protect released SDKs, CLI behavior, plugin interfaces, documented configuration, Host and Client interoperability and durable data. Prefer additive changes. Explain any break, affected versions, migration or deprecation plan and recovery path. Test upgrades and mixed versions where relevant. Keep internal refactors and their callers together.

Maintainers review scope, compatibility, security, licenses, tests and documentation. Ask another maintainer familiar with the affected area to review sensitive changes. Record decisions and unresolved risks in the PR. Before approving fork CI, inspect workflow and build-script changes. Never give untrusted code credentials or a privileged runner. Keep the PR up to date with main and resolve review threads before merging. Release reviewers separately inspect the main revision, signed candidate and changelog before approving distribution.

Before writing code, please read:
- [ARCHITECTURE.md](ARCHITECTURE.md) — runtime path, layering, and package ownership
- [DESIGN.md](DESIGN.md) — visual language, interaction surfaces, and craft standards
- [AGENTS.md](AGENTS.md) — ground rules, i18n parity, and verification discipline
- The `README.md` of the specific app or package you plan to change

## Local Setup

Requirements: **Node 24.22.2** (see `.node-version`) and **pnpm 10.28.1**.

```sh
pnpm install --frozen-lockfile
pnpm dev          # Launch Desktop + local Host
pnpm dev:web      # Launch Web/H5 dev server (run `pnpm host` in another terminal)
```

## Verification Before Opening a PR

Follow the [tiered local vs. online CI workflow](docs/en/engineering/verification.md#local-focused-vs-online-formal-verification). Locally, keep checks focused on what changed and let GitHub Actions run full cross-package and cross-platform verification:

```sh
pnpm doctor:dev       # Optional first-time local toolchain check
pnpm verify:fast      # L1 edit loop: changed-file fast Biome, direct typecheck, vitest --related
pnpm verify:changed   # L1.5 pre-push: incremental checks, affected Turbo, and auto side-checks (add --direct on wide core edits)
```

For `native/computer/`, run `pnpm computer:test --changed` (see the [Rust crate matrix](docs/en/engineering/verification.md#rust-computer-driver-nativecomputer)). Include the [relevant local acceptance results](docs/en/engineering/verification.md#acceptance-tiers) and any untested paths in the PR.

Attach scrubbed visual evidence in the PR whenever it helps verify or explain the change: preferably a short video or screen recording for animations, complex interactions, multi-step interaction flows, or dynamic visual effects; relevant screenshots (and before/after comparisons when fixing visual defects) for frontend, layout, theme, or styling changes; and supporting images whenever they help reviewers understand the context, reproduction, or design faster.

Use a short-lived branch per task. Open a PR to start CI and link the acceptance evidence. Wait for `CI gate` on the PR merge result. If main advances, update the branch and verify the new revision. After merging, check the main push run. See [CI scope and recovery](docs/en/engineering/verification.md#what-ci-covers). Release rehearsals and publication follow the separate [release guide](docs/en/engineering/releases.md).

## Key Engineering Standards

1. **Respect one-way layering:** `core` stays pure; `host` owns authorization, SQLite transactions, and external effects; `client` owns typed transport and projections; `workbench-ui` talks to `host` exclusively through `client`.
2. **Preserve `host.db` forward migrations:** Every `SCHEMA_VERSION` increment in `apps/host/src/storage/db.ts` must include a matching sequential migration in `apps/host/src/storage/migrations.ts` and rollback-safe tests.
3. **Maintain bilingual parity (`en` + `zh-CN`):** Keep user-facing UI strings localized in `packages/i18n` with zero hardcoded prose, and keep English/Simplified Chinese documentation paired.
4. **Keep dependencies license-clean:** Do not add GPL/AGPL/SSPL/proprietary runtime dependencies to workspace packages.
5. **Never commit secrets or personal machine paths:** Keep tests, fixtures, and docs free of real tokens, personal usernames, private IPs, or local machine paths.

## AI Disclosure

When opening or updating a PR, include a best-effort **AI disclosure** section (following [.github/PULL_REQUEST_TEMPLATE.md](.github/PULL_REQUEST_TEMPLATE.md)) listing the agents/runtimes, models, and thinking efforts used across the PR. Write `None` if no AI tools were used.

Because a contribution may involve orchestration graphs, multi-step workflows, subagents, or mid-task switches rather than a single agent, model, and effort setting, include each distinct combination that contributed across planning, implementation, review, verification, or documentation, with a brief role or stage note when helpful. Exhaustive logging of every minor or transient invocation is not required; use `default`, `n/a`, or `unknown` when a setting does not apply or is unavailable, and omit secrets, private endpoints, and personal machine paths. Contributors remain responsible for reviewing, testing, and standing behind the submitted changes.

Preferred presentation order (not strictly enforced):

1. **Flow diagram (`mermaid`)** — preferred when a PR involves orchestration graphs, multi-step workflows, subagents, or runtime/model switches. Pair it with the summary table (or put `agent / model / effort` directly on each node).
2. **Table** — concise default, and sufficient on its own for straightforward or single-agent PRs.
3. **Brief note or omitted** — allowed when impractical, though discouraged if AI meaningfully assisted with the PR.

Example Mermaid flow diagram for a multi-agent PR:

```mermaid
flowchart LR
  plan["Primary · Agent / model / high"] --> impl["Subagent: impl · Agent / model / high"]
  plan --> review["Subagent: review · Agent / model / medium"]
  impl --> verify["Verify & PR · Agent / model / medium"]
  review --> verify
```

## Licensing of Contributions

By submitting a pull request or other contribution to this repository, you agree that your contribution is licensed under the [Apache License 2.0](LICENSE) (Section 5 — Submission of Contributions), or under the MIT License for contributions to `native/computer/`. You retain your rights in your work. No separate CLA or copyright assignment is required.

Submit only work you have authority to contribute. Check employer, client and co-author rights first. Identify any borrowed code, models, fonts or artwork in the PR, with upstream revision, applicable license, changes and required acknowledgments. Preserve original notices and update [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) and the distributed copies. Keep evidence of permission for restricted art private. Keep existing Agent icons intact during attribution updates. Document the source and applicable brand guidelines when adding an integration logo.

Please note that Ramulus trademarks and brand assets (`design/assets/brand/`) are governed separately by [TRADEMARKS.md](TRADEMARKS.md).
