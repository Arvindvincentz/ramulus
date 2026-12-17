---
name: ramulus-plans
version: "1.0.0"
description: "Inspect recurring Ramulus Plans, preview upcoming runs, trigger a run now, and review Run logs."
domain: plans
---

# Ramulus Plans & Scheduled Runs

Plans support hourly, daily, weekday and weekly schedules. An enabled Plan can also be run immediately. There is no one-time future cadence.

## Choose one action

For a preview, stop after the forecast. A run needs separate authorization. Verify the effective time zone and target before changing a schedule. Use the run ID to track execution.

1. List plans for your workspace: `ramulus plan list --workspace <wsId> --json`.
2. Forecast next runs for a cadence: `ramulus plan forecast --workspace <wsId> --cadence daily --hour 9 --json`.
3. Trigger an authorized run: `ramulus plan run <planId> --json` and inspect recent runs via `ramulus run list --workspace <wsId> --json`.
4. Cancel a queued or running run when needed: `ramulus run cancel <runId> --json`.
5. Never attempt to silently elevate `executionPolicy` — schedule execution authorization belongs to the human operator (`403` for `Ramulus-Agent`).

## References
| Task | Read |
| --- | --- |
| Plan lifecycle, schedule syntax, and run inspection | [Plan and run workflows](references/plan-workflows.md) |
| Boundary between Agent automation and human authorization | [Execution policy boundary](references/execution-policy.md) |
