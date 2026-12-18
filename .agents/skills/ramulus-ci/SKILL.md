---
name: ramulus-ci
description: "Review and commit Ramulus changes, push an authorized branch, plan, dispatch and collect remote checks, check GitHub Actions formal CI / Nightly verification for a specific revision, inspect JUnit/smoke artifacts, investigate failures or retry a failed CI job."
---

# Commit and check Ramulus CI

Start at the step requested. A status question is read-only. For release drafts, packaging rehearsals, or publication, use [ramulus-release](../ramulus-release/SKILL.md).

## Remote checks

- Use `pnpm verify:local` and `pnpm verify:remote plan`. For PRs, use the existing CI on the current merge result. Prefer an early draft when opening a PR is authorized. A status request never dispatches.
- For an authorized remote check on an already pushed, clean upstream task branch, run `pnpm verify:remote run --scope auto`. For gaps choose a specific scope such as `--scope visual --scenario library`. Check existing coverage first. Fork contributors use PR CI. If development dispatch is unavailable, retain the PR path.
- Track `pnpm verify:remote status <id> --wait 120` and resume by ID after timeout. Collect with `pnpm verify:remote collect <id> --media` into private temporary storage. Verify the receipt, head, actual tested SHA, baseline, attempt, job results and scenario coverage. View all relevant media. A development report has no merge or publication authority.
- On unknown dispatch, check the same request and Actions history before retry. Never silently switch to a full local run. Report failed, unavailable or expired evidence separately. Use the [verification guide](../../../docs/en/engineering/verification.md#daily-workflow) for recovery.

## Prepare and push a branch

1. Identify the requested repository, branch and upstream. Review staged, unstaged and untracked files. Inspect the commits ahead of the target so the push includes only intended work. Keep other tasks' edits, local sessions such as `.pi/`, credentials and verification output out of the commit.
2. Run lightweight checks and identify the applicable [acceptance tiers](../ramulus-acceptance/SKILL.md). Resolve local failures. Complete the remaining acceptance against the submitted revision before merge. Stage only the intended paths or hunks. Inspect `git diff --cached` and `git diff --cached --check`. If unrelated work is staged, preserve it and isolate the intended commit.
3. Commit or push only as requested. Compare the commit with the tested changes. For a push, set `sha` to the reviewed full SHA and `branch` to the verified branch name. For an `origin` push use `git -c push.followTags=false push origin "${sha}:refs/heads/${branch}"` to keep tags out of routine pushes. On divergence, fetch and inspect both histories. Never force a routine push.
4. Confirm the remote SHA with `git ls-remote --heads origin "refs/heads/$branch"`. If the branch advances again, verify ancestry and keep tracking the original SHA. Check remote state before retrying an interrupted push.

For outside contributions, push to the contributor's fork and open a PR targeting `ramulus-ai/ramulus:main`. Inspect changes to workflows and build scripts before approving fork CI. Never run untrusted code with secrets or write privileges. Do not treat permission to push as permission to publish a release.

## Match the run to the request

Use a task branch and PR targeting `main` or a `release/*` hotfix branch. Read [integration CI](../../../.github/workflows/ci.yml), [Nightly](../../../.github/workflows/nightly.yml), and [verification coverage](../../../docs/en/engineering/verification.md#what-ci-covers). A plain feature branch push has no CI run. Opening or updating a PR to `main` or `release/*` starts checks on its merge result, including for documentation-only changes. The [planner](../../../scripts/ci/plan.mjs) selects work by impact (add the `test-cross-platform` PR label to opt into both Windows and macOS runtime guards on demand), and PR secret scanning runs incrementally over PR commits while pushes and nightly runs scan full history. Check expected skips and the latest `CI gate` for the reviewed PR head.

Include the tested revision and acceptance summary. A draft can start CI with visual evidence pending. Before marking ready and again before merging, follow [PR visual evidence](../../../docs/en/engineering/verification.md#pr-visual-evidence).

1. Compare `plan.visualReview` with the actual diff. Review the changed feature, including missing states from [acceptance](../ramulus-acceptance/SKILL.md). Keep temporary Actions links under Verification.
2. For visible changes, run `pnpm pr:visual prepare` with explicit files and captions. Inspect the complete preview, final media, source revisions and privacy. Only for authorized PR edits, use `pnpm pr:visual publish` with the reviewed digest or attach in GitHub's editor. Use trusted tooling outside untrusted PR checkouts. A capture or upload blocker leaves the PR pending.
3. Run `pnpm pr:visual check --pr NUMBER`. Verify the media actually illustrates the change. Recheck after head updates and preserve original capture revisions when reusing unaffected media. On partial or uncertain writes inspect the live PR, prepare again and review the remaining uploads. Keep the separate advisory workflow distinct from `CI gate`.

Also complete the PR template's `## AI disclosure` section on a best-effort basis with the known agents/runtimes, models, and thinking efforts involved across the PR (write `None` if no AI tools were used). Include distinct combinations from orchestration graphs, workflows, subagents, and runtime/model switches when applicable (with a brief role/stage note where helpful), using `default`, `n/a`, or `unknown` if a setting does not apply or is unavailable. Prefer a compact Mermaid `flowchart LR` (paired with the table, or putting `agent / model / effort` on each node) when multiple agents, graphs, workflows, or switches were involved, falling back to the table for simple or single-agent PRs (a brief note or omitting it is allowed, though discouraged when AI meaningfully assisted). An exhaustive log of every minor or transient call is not required; keep secrets, private endpoints, and personal machine paths out.

```sh
repo=ramulus-ai/ramulus
gh run list --repo "$repo" --workflow ci.yml --commit "$sha" --event pull_request \
  --json databaseId,headSha,status,conclusion,url
```

For an authorized merge, follow the [integration policy](../../../docs/en/engineering/verification.md#merge-policy-and-recovery). If the target branch advances, update the PR branch, review the new head and recheck CI. Confirm the merge and inspect the merged SHA on `main` or `release/*` with `gh run list --repo "$repo" --workflow ci.yml --branch "$target_branch" --commit "$merged_sha" --event push`. Any commit that passes `CI gate` on `main` or `release/*` is eligible for `release.yml` even if newer commits land afterward. For a run URL, inspect that run directly. Check the event, workflow, SHA and latest attempt before reporting success.

## Diagnose or retry

- For a status request, report the current state. When asked to verify through completion, follow the matching runs to a terminal result or a concrete blocker. Use the job list and failed step logs, for example `gh run view "$run_id" --repo "$repo" --json headSha,attempt,jobs,url`, and inspect uploaded failure artifacts (`vitest-junit-*`, `rust-junit-*`, `acceptance-<run>-<attempt>`, `electron-smoke-logs`) when present. Redact sensitive log data.
- Separate setup, runner-capacity (`infra-capacity`), and cache failures from test assertions. Reproduce a code failure locally using the exact focused command on the same revision. After a fix, check the new SHA. Preserve the original failure when reporting a retry.
- When retrying is in scope, check that the failing job and its dependents are safe to repeat. For a transient CI failure retry just the affected job with `gh run rerun "$run_id" --repo "$repo" --job "$job_id"`. Confirm the new attempt before another action. Stop on a repeated identical failure, a deliberate cancellation or missing access. Route any job with publication effects to the release procedure.

Report the commit, branch, run links, results and outstanding checks. Separate local focused acceptance from online CI and any newer commits on the branch.
