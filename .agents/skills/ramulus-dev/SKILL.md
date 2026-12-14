---
name: ramulus-dev
description: "Set up, run or change Ramulus from this repository. Use for local development, debugging, focused tests, lint and choosing incremental or full workspace verification before a commit."
---

# Develop Ramulus

## Work with contributors

Follow [CONTRIBUTING.md](../../../CONTRIBUTING.md). Ramulus is a public, collaboratively maintained open-source project. Check the issue and related PRs before changing shared contracts. Keep private implementation changes focused. For released APIs, configuration, data and mixed Host and Client versions, cover compatibility, migration and recovery in tests and docs. Keep sensitive reports private.

## Select the working tree

Read [AGENTS.md](../../../AGENTS.md), [ARCHITECTURE.md](../../../ARCHITECTURE.md), [DESIGN.md](../../../DESIGN.md) and the relevant package README. Check `git status --short --branch` and the staged diff before editing. Keep concurrent work intact. When the checkout contains unrelated changes, verify the intended patch on its actual base in an isolated worktree if those changes can affect the result.

Use the Node version in [`.node-version`](../../../.node-version) and the `packageManager` in [package.json](../../../package.json). In a fresh checkout or after dependency changes, run `pnpm install --frozen-lockfile` from the root. Investigate a lockfile mismatch before regenerating it.

## Run the relevant surface

Use the [development commands](../../../README.md#develop-locally) for interactive work. `pnpm dev` opens Desktop and can start the local Host. `pnpm dev:all --web` starts Web with the Host or connects to an existing one. Check which Host owns the port before testing. Leave shared services running.

For disposable tests, use [ramulus-acceptance](../ramulus-acceptance/SKILL.md) to start an isolated Host and client. Verify the running source revision and data root. Keep the outer automation tools separate from the inner test CLI.

## Verify the change

- During edits, run the affected test file and use `pnpm lint` for lint-only feedback. For a Host test, for example, run `pnpm --filter @ramulus/host test src/host.test.ts`.
- Before committing, use `pnpm verify:changed`. It includes the root check and compares against the merge base with `origin/main` or local `main`. Use `TURBO_SCM_BASE=HEAD` only for edits since the current commit. Append `--dry=json` to inspect the selection.
- When asked for full verification, or for broad changes to shared contracts or tooling, run `pnpm verify`. Add `--force` for an uncached run when needed. Report cache hits and skips. Run any explicitly requested lint command too.
- Web declares its own test suite. Run documentation links and CI/release/runtime-pin contract tests separately (`node --test scripts/ci/*.test.mjs scripts/release*.test.mjs scripts/distribution-notices.test.mjs scripts/npm/*/*.test.mjs` and `pnpm --filter @ramulus/i18n test src/docs-i18n.test.ts`) as described in the [coverage table](../../../docs/en/engineering/verification.md#what-ci-covers). Follow the [Rust guidance](../../../docs/en/engineering/verification.md#rust-computer-driver-nativecomputer) for native changes. Check actual product behavior at the applicable acceptance tiers.

Report what changed, the source and checks, and any remaining limitations. When the request includes committing, pushing or following Actions, continue with [ramulus-ci](../ramulus-ci/SKILL.md).
