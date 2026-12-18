[简体中文](../../zh-CN/engineering/nightly-recovery.md) · [Nightly build guide](nightly-builds.md)

# Nightly recovery and evidence

Nightly keeps three evidence stages separate:

| Stage | Required evidence | What it proves |
| --- | --- | --- |
| Regression | A fresh, successful full `Nightly` run on `main`, with every required job and matrix entry present. An explicit `Nightly audit-only marker` identifies an unchanged-source audit run. | The source passed the required checks. Audit-only success does not qualify a build. |
| Verified | A successful `Verify Nightly <regression_id>.<attempt> <sha>` job. | The exact source's platform set, manifests, provenance and digests passed verification. |
| Publicly checked | Successful `Distribute Nightly <regression_id>.<attempt> <sha>` and `Check Nightly <regression_id>.<attempt> <sha>` jobs. | Distribution completed and the public download paths passed their probes. Distribution success alone does not establish availability. |

## Scheduled checks

`Nightly` starts at 03:23, 11:23 and 19:23 Singapore time. It runs the full matrix when `main` advances or when build history confirms a missing packaging trigger. Otherwise unchanged source needs only dependency audits. The audit-only marker makes that intentional scope visible to qualification and alerts. A missing marker, unexpected job, absent shard or unknown result is incomplete evidence and raises an alert.

`Nightly CI Alert` listens for completed Nightly and Nightly Build runs. It also has an independent 08:00, 16:00 and 00:00 SGT schedule. The watchdog checks the corresponding slot (the previous evening at midnight) and opens or updates **Nightly deadline missed** if no known result was recorded by that time. It closes that issue only after a later deadline check finds a clear result. Status API errors and unknown evidence fail the watchdog job.

## Automatic recovery

The alert workflow retries failed jobs once on the first failed scheduled regression at the current `main` revision when every cause is a known setup or artifact transfer step, or a job cancelled before a runner was assigned. A failed gate check must have a matching upstream failure. A cancelled run, failed test, failed audit or unknown failure needs review. The next attempt still needs complete qualification evidence.

The 14-day report separates successful, failed and incomplete automatic Desktop, Host and Android packaging jobs by target. It excludes skipped jobs and manual builds. A platform build alone does not prove public availability.

A failed Nightly Build may be retried automatically up to three total run attempts. Recovery requires all of the following:

- The original full regression still qualifies by its exact run ID and attempt.
- The regression SHA is still the current `main` tip.
- The failed run is the latest attempt and has concrete failed-job evidence.
- The retry limit has not been reached.

Recovery uses GitHub's **Re-run failed jobs** operation. It does not dispatch a new packaging request or allocate a second version. If distribution already succeeded and the public check failed, only the failed public check is eligible for retry. The successful distribution job is preserved. This also lets a pending recovery finish after a later unchanged-source audit-only Nightly run.

Recovery stops when the source is superseded, the exact regression evidence is unavailable or invalid, required API evidence is unknown, or the retry limit is reached. A withdrawn or already distributed build is not sent through distribution again. Review the alert and the distribution repository index history before taking any manual recovery action.

Each deadline check also looks back past audit-only runs to the most recent full regression at the current commit. Only failed automatic builds with a known pre-signing failure or a failed public check after verified distribution are eligible. Cancellation, unknown failures, signing failures, and an uncertain index switch require review. A later manual build blocks the scheduled retry. GitHub can omit successful prerequisites on a partial rerun. A missing receipt can be recovered only from an earlier attempt of that same run. A later explicit result takes precedence.

For an intentional rebuild of the same commit, select protected distribution and enter the exact live version in `replace_version`. Allocation and publication both require that version to match the current index and its highest published version. A competing switch or withdrawal invalidates the request. Leave the input empty for ordinary recovery.

## Triage

1. Open the source `Nightly` run and verify its event, branch, full SHA, latest attempt and complete job matrix. An audit-only run is identified by its marker and is not a substitute for a full regression.
2. Open the linked `Nightly Build` run. Check `Verify`, `Distribute`, and `Check Nightly` separately. The exact job names include the regression ID, attempt and full SHA.
3. For a public-check failure, inspect the public manifest and each probed download/update path. The status report must continue to show the download as unverified until the exact public-check job succeeds.
4. For a stopped automatic retry, confirm whether `main` advanced, whether the maximum attempt count was reached, and whether the failed evidence was incomplete. Resolve source or workflow failures and rerun qualification.
5. If a maintainer manually dispatches `Nightly Build`, select the exact successful full Nightly run ID and attempt. Distribution remains opt-in, and the `nightly-distribution` environment, repository setting, signing requirements and protected credentials remain in force. Internal unsigned rehearsals do not count as public downloads.

Use **Re-run failed jobs** only after reviewing the failed attempt and the current source. Avoid **Re-run all jobs** after distribution succeeded, because a successful publication must not be replayed to repair a public probe. Never republish a withdrawn version.
