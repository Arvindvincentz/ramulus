---
name: ramulus-ci
description: "Review and commit Ramulus changes, push an authorized branch, check GitHub Actions for a specific revision, investigate failures or retry a failed CI job. Use for verification and push requests or CI status checks."
---

# Commit and check Ramulus CI

Start at the step requested. A status question is read-only. For release tags, packaging rehearsals or publication, use [ramulus-release](../ramulus-release/SKILL.md).

## Prepare and push a branch

1. Identify the requested repository, branch and upstream. Review staged, unstaged and untracked files. Inspect the commits ahead of the target so the push includes only intended work. Keep other tasks' edits, local sessions such as `.pi/`, credentials and verification output out of the commit.
2. Run the requested checks using [ramulus-dev](../ramulus-dev/SKILL.md) and the applicable [acceptance tiers](../ramulus-acceptance/SKILL.md). Investigate failed checks before pushing. Stage only the intended paths or hunks. Inspect `git diff --cached` and `git diff --cached --check`. If unrelated work is staged, preserve it and isolate the intended commit.
3. Commit or push only as requested. Compare the commit with the tested changes. For a push, set `sha` to the reviewed full SHA and `branch` to the verified branch name. For an `origin` push use `git -c push.followTags=false push origin "${sha}:refs/heads/${branch}"` to keep tags out of routine pushes. On divergence, fetch and inspect both histories. Never force a routine push.
4. Confirm the remote SHA with `git ls-remote --heads origin "refs/heads/$branch"`. If the branch advances again, verify ancestry and keep tracking the original SHA. Check remote state before retrying an interrupted push.

For outside contributions, push to the contributor's fork and open a PR targeting `ramulus-ai/ramulus:main`. Inspect changes to workflows and build scripts before approving fork CI. Never run untrusted code with secrets or write privileges. Do not treat permission to push as permission to approve or distribute a release.

## Match the run to the request

Use a task branch and PR for main. Read [branch feedback](../../../.github/workflows/branch.yml), [integration CI](../../../.github/workflows/ci.yml) and [verification coverage](../../../docs/en/engineering/verification.md#what-ci-covers). The [plan](../../../scripts/ci/plan.mjs) selects Rust and native jobs. Check the summary for required jobs and expected skips. Use the GitHub integration or the authenticated GitHub CLI. For a branch push in this repository, set `branch` to the verified target and `sha` to the full pushed commit.

```sh
repo=ramulus-ai/ramulus
gh run list --repo "$repo" --branch "$branch" --commit "$sha" --event push \
  --json databaseId,workflowName,headSha,status,conclusion,url
```

Branch feedback can defer to an open PR on the same head. Inspect the PR’s `CI gate` on the merge result, then the queue’s `merge_group` run and finally the actual main push SHA. Only the last supplies distribution evidence. Keep the required check available on PR and queue events, even for docs-only changes. For a run URL, inspect that run directly. Check the event, workflow, SHA and latest attempt before reporting success. An empty result can mean indexing delay, a path filter or lack of access.

## Diagnose or retry

- For a status request, report the current state. When asked to verify through completion, follow the matching runs to a terminal result or a concrete blocker. Use the job list and failed step logs, for example `gh run view "$run_id" --repo "$repo" --json headSha,attempt,jobs,url`. Redact sensitive log data.
- Separate setup and cache failures from test assertions. Reproduce a code failure using the job command on the same revision. After a fix, check the new SHA. Preserve the original failure when reporting a retry.
- When retrying is in scope, check that the failing job and its dependents are safe to repeat. For a transient CI failure retry just the affected job with `gh run rerun "$run_id" --repo "$repo" --job "$job_id"`. Confirm the new attempt before another action. Stop on a repeated identical failure, a deliberate cancellation or missing access. Route any job with publication effects to the release procedure.

Report the commit, branch, run links, results and outstanding checks. Separate local acceptance from CI and any newer commits on the branch.
