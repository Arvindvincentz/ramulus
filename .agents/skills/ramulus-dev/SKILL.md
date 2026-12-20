---
name: ramulus-dev
description: "Run or debug Ramulus with lightweight local feedback, shared resource limits and remote verification."
---

# Develop Ramulus

## Work with contributors

Follow [CONTRIBUTING.md](../../../CONTRIBUTING.md). Ramulus is a public, collaboratively maintained open-source project. Check the issue and related PRs before changing shared contracts. Keep private implementation changes focused. For released APIs, configuration, data and mixed Host and Client versions, cover compatibility, migration and recovery in tests and docs. Keep sensitive reports private.

## Select the working tree and check environment

Read [AGENTS.md](../../../AGENTS.md), [ARCHITECTURE.md](../../../ARCHITECTURE.md), [DESIGN.md](../../../DESIGN.md) and the relevant package README. Check `git status --short --branch` and the staged diff before editing. Keep concurrent work intact. When the checkout contains unrelated changes, verify the intended patch on its actual base in an isolated worktree if those changes can affect the result.

Run `pnpm doctor:dev` to verify pinned Node ([`.node-version`](../../../.node-version)) and pnpm ([package.json](../../../package.json)) versions plus optional surface toolchains (Rust/nextest, Chrome, Android SDK, Xcode simctl). In a fresh checkout or after dependency changes, run `pnpm install --frozen-lockfile` from the root. Investigate a lockfile mismatch before regenerating it.

## Run the relevant surface

Use the [development commands](../../../README.md#develop-locally) for interactive work. `pnpm dev` opens Desktop and can start the local Host. `pnpm dev:all --web` starts Web with the Host or connects to an existing one. Check which Host owns the port before testing. Leave shared services running.

For disposable tests, use [ramulus-acceptance](../ramulus-acceptance/SKILL.md) to start an isolated Host and client (`pnpm accept:env up`). Verify the running source revision and data root. Keep the outer automation tools separate from the inner test CLI.

## Choose the smallest useful check

1. Run `pnpm verify:local` and inspect the changed files. Use `--test <workspace-relative-path>` for one relevant test. Check the staged patch separately. Report deferred files.
2. Run `pnpm verify:remote plan` to preview the branch impact against local `origin/main`. Uncommitted edits affect the preview only. A local-only request does not authorize uploading the work.
3. Use [ramulus-ci](../ramulus-ci/SKILL.md) for existing PR CI and authorized remote checks. Let Actions handle type checks, package suites, sharded Host and Workbench tests, Rust builds, client bundles and repeatable acceptance.
4. Apply [ramulus-acceptance](../ramulus-acceptance/SKILL.md) to the actual evidence. Cover missing workflows with a scoped run. Record the version, environment, commands, results and open gaps.

## Local reproduction

For ordinary heavy local reproduction, check `pnpm verify:budget` first. The [verification guide](../../../docs/en/engineering/verification.md#daily-workflow) describes the shared slots. `pnpm accept:env` and `pnpm accept:mobile` run outside that coordinator, so acceptance environments can be started while a verification slot is occupied. Do not clear a live slot or run an unbounded substitute when waiting. Use one exact test for a failure, or `pnpm computer:test -p <crate> -- <filter>` for a Rust regression. For an explicit offline request, `pnpm verify:fast` can include related tests and type checks. `pnpm verify:changed --direct` still runs whole packages. Reserve full verification for explicit requests.
