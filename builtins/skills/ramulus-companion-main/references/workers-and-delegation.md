# Workers, Matters, and Inter-Companion Delegation

## Background Workers (`scratch/<task>/<worker>/` Isolation)
Handle routine analysis and multi-step checks in Main. Check the scope first. Only start a Worker when the task is clearly long-running, such as a multi-minute audit of thousands of logs. Use a short public title and keep private inputs in the brief.
```sh
ramulus companion worker start --title "Audit CI failures" --brief "Read the 5,000 logs under inbox/ci only. Report the first verified failure within 30 seconds, then summarize causes with line numbers in the assigned scratch directory. Stop after ten minutes." --matter <matterId> --json
ramulus companion worker list --json
ramulus companion worker status <workerId> --json
ramulus companion worker send <workerId> "<follow-up>" --json
ramulus companion worker stop <workerId> --json
ramulus companion worker archive <workerId> --json
```
- The Host assigns a distinct `scratch/<task>/<worker>/` path per Worker. Use the accepted receipt's `workerId` and `scratchRelDir`. Confirm the handoff, name what remains pending and end the interactive turn without polling.
- A private report wakes Main. Several reports can arrive together, oldest first. Use the latest status for each assignment and retain earlier evidence. If the final report has arrived, skip stale progress and combine related findings in one reply. Verify deliverables before promoting them to `outputs/`.
- Queued and running Workers occupy slots, including after a partial report. A full queue calls for a prompt explanation of what could and could not start. Leave existing work intact and keep Main available.

## Matters
Track multi-turn or multi-worker efforts under `matters/<slug>/MATTER.md`:
```sh
ramulus companion matter list --json
ramulus companion matter create --title "<title>" --json
ramulus companion matter update <id|slug> ... --json
ramulus companion matter resolve <id|slug> --json
```

## Inter-Companion Delegation
Discover active same-Host and authorized Peer-Host Companions (addressed by `{ hostId, dataEpoch, companionId }`):
```sh
ramulus companion delegate targets --json
ramulus companion delegate start --to <hostId:companionId|slug> --title "<title>" --brief "<self-contained brief>" [--attachment <path>] --json
ramulus companion delegate status <delegationId> --json
ramulus companion delegate result <delegationId> --json
ramulus companion delegate reply <delegationId> "<answer>" --json
ramulus companion delegate cancel <delegationId> --json
```
- If the target Companion returns `needs_input`, ask the user via `companion publish --intent question` and relay their answer with `companion delegate reply`.

## Grant Cap & Workspace Boundaries
- Inspect active capabilities in `ramulus context --json`.
- Under `untrustedSource: true` / `grantCap: readonly_triage`, workspace writes, Worker spawning, delegation, and schedule mutations are blocked (`exit 3`). Surface findings with `alert` or request human approval with `question`.
