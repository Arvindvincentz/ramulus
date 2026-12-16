---
name: ramulus-ci
description: "Review and commit Ramulus changes, push an authorized branch, check GitHub Actions formal CI / Nightly verification for a specific revision, inspect JUnit/smoke artifacts, investigate failures or retry a failed CI job."
---

# Commit and check Ramulus CI

Start at the step requested. A status question is read-only. For release drafts, packaging rehearsals, or publication, use [ramulus-release](../ramulus-release/SKILL.md).

## Role split: local focused vs. online formal CI

- **Local (`ramulus-dev` + `ramulus-acceptance`)**: run fast, focused verification (`pnpm verify:fast` while iterating, `pnpm verify:changed [--direct]` before pushing, `pnpm computer:test --changed` for Rust) plus local product/visual acceptance (`T1–T5`). Do not waste local cycles on full-workspace `pnpm verify` or cross-OS matrices when PR CI will run them formally.
- **Online CI (`ci.yml` + `nightly.yml`)**: provides formal, auditable, full-scope verification — full type-aware Biome + Knip + secrets + licenses + contract tests, transitive package checks, sharded `host` (×3) & `workbench-ui` (×4) suites with GitHub annotations & JUnit failure artifacts, client builds with enforced size budgets, Linux Xvfb Electron boot & preload smoke, isolated Host/H5 + headless browser + standalone CDP tablet + multi-Host/Relay smoke (retaining logs on failure), auto-discovered 15-crate `cargo-nextest` Rust checks across Linux/macOS/Windows, Windows/macOS runtime & SQLite migration guards, mobile native checks, and daily Nightly cold full + Prod-H5 `/pair#<code>` cookie auth + media benchmark + security audits.

## Prepare and push a branch

1. Identify the requested repository, branch and upstream. Review staged, unstaged and untracked files. Inspect the commits ahead of the target so the push includes only intended work. Keep other tasks' edits, local sessions such as `.pi/`, credentials and verification output out of the commit.
2. Run focused local checks using [ramulus-dev](../ramulus-dev/SKILL.md) (`pnpm verify:changed`, or `--direct` on wide shared-contract changes; `pnpm computer:test --changed` for Rust) and the applicable [acceptance tiers](../ramulus-acceptance/SKILL.md). Investigate failed checks before pushing. Stage only the intended paths or hunks. Inspect `git diff --cached` and `git diff --cached --check`. If unrelated work is staged, preserve it and isolate the intended commit.
3. Commit or push only as requested. Compare the commit with the tested changes. For a push, set `sha` to the reviewed full SHA and `branch` to the verified branch name. For an `origin` push use `git -c push.followTags=false push origin "${sha}:refs/heads/${branch}"` to keep tags out of routine pushes. On divergence, fetch and inspect both histories. Never force a routine push.
4. Confirm the remote SHA with `git ls-remote --heads origin "refs/heads/$branch"`. If the branch advances again, verify ancestry and keep tracking the original SHA. Check remote state before retrying an interrupted push.

For outside contributions, push to the contributor's fork and open a PR targeting `ramulus-ai/ramulus:main`. Inspect changes to workflows and build scripts before approving fork CI. Never run untrusted code with secrets or write privileges. Do not treat permission to push as permission to publish a release.

## Match the run to the request

Use a task branch and PR targeting `main` or a `release/*` hotfix branch. Read [integration CI](../../../.github/workflows/ci.yml), [Nightly](../../../.github/workflows/nightly.yml), and [verification coverage](../../../docs/en/engineering/verification.md#what-ci-covers). A plain feature branch push has no CI run. Opening or updating a PR to `main` or `release/*` starts checks on its merge result, including for documentation-only changes. The [planner](../../../scripts/ci/plan.mjs) selects work by impact (add the `test-cross-platform` PR label to opt into both Windows and macOS runtime guards on demand), and PR secret scanning runs incrementally over PR commits while pushes and nightly runs scan full history. Check expected skips and the latest `CI gate` for the reviewed PR head.

When opening or updating a PR, include the tested revision, acceptance summary, and scrubbed visual media where helpful: prefer a short video for animations, complex interactions, multi-step interaction flows, or dynamic visual effects; attach relevant screenshots (or before/after views) for frontend and styling changes; and include supporting images whenever they make the change or review context easier to understand.

Also complete the PR template's `## AI disclosure` section on a best-effort basis with the known agents/runtimes, models, and thinking efforts involved across the PR (write `None` if no AI tools were used). Include distinct combinations from orchestration graphs, workflows, subagents, and runtime/model switches when applicable (with a brief role/stage note where helpful), using `default`, `n/a`, or `unknown` if a setting does not apply or is unavailable. Prefer a compact Mermaid `flowchart LR` (paired with the table, or putting `agent / model / effort` on each node) when multiple agents, graphs, workflows, or switches were involved, falling back to the table for simple or single-agent PRs (a brief note or omitting it is allowed, though discouraged when AI meaningfully assisted). An exhaustive log of every minor or transient call is not required; keep secrets, private endpoints, and personal machine paths out.

```sh
repo=ramulus-ai/ramulus
gh run list --repo "$repo" --workflow ci.yml --commit "$sha" --event pull_request \
  --json databaseId,headSha,status,conclusion,url
```

For an authorized merge, follow the [integration policy](../../../docs/en/engineering/verification.md#merge-policy-and-recovery). If the target branch advances, update the PR branch, review the new head and recheck CI. Confirm the merge and inspect the merged SHA on `main` or `release/*` with `gh run list --repo "$repo" --workflow ci.yml --branch "$target_branch" --commit "$merged_sha" --event push`. Any commit that passes `CI gate` on `main` or `release/*` is eligible for `release.yml` even if newer commits land afterward. For a run URL, inspect that run directly. Check the event, workflow, SHA and latest attempt before reporting success.

## Diagnose or retry

- For a status request, report the current state. When asked to verify through completion, follow the matching runs to a terminal result or a concrete blocker. Use the job list and failed step logs, for example `gh run view "$run_id" --repo "$repo" --json headSha,attempt,jobs,url`, and inspect uploaded failure artifacts (`vitest-junit-*`, `rust-junit-*`, `accept-smoke-logs`, `electron-smoke-logs`) when present. Redact sensitive log data.
- Separate setup, runner-capacity (`infra-capacity`), and cache failures from test assertions. Reproduce a code failure locally using the exact focused command on the same revision. After a fix, check the new SHA. Preserve the original failure when reporting a retry.
- When retrying is in scope, check that the failing job and its dependents are safe to repeat. For a transient CI failure retry just the affected job with `gh run rerun "$run_id" --repo "$repo" --job "$job_id"`. Confirm the new attempt before another action. Stop on a repeated identical failure, a deliberate cancellation or missing access. Route any job with publication effects to the release procedure.

Report the commit, branch, run links, results and outstanding checks. Separate local focused acceptance from online CI and any newer commits on the branch.
