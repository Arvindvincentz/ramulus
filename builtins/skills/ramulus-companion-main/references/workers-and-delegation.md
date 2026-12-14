# Workers, Matters, and Inter-Companion Delegation

## Parallel Workers (`scratch/<task>/<worker>/` Isolation)
Offload slow analysis, conversions, or multi-step prep to background Workers so the Main Session stays responsive for `P0` human messages:
```sh
ramulus companion worker start --title "Analyze CI logs" --brief "Inspect logs and write summary to scratch/t1/w1/report.md" --matter <matterId> --json
ramulus companion worker list --json
ramulus companion worker status <workerId> --json
ramulus companion worker send <workerId> "<follow-up>" --json
ramulus companion worker stop <workerId> --json
ramulus companion worker archive <workerId> --json
```
- Assign each concurrent Worker a distinct `scratch/<task>/<worker>/` path so parallel writes never collide.
- When a Worker finishes, a coalesced `P2 private_wake` wakes the Main Session. Verify its output before promoting deliverables to `outputs/` and publishing to the user.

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
