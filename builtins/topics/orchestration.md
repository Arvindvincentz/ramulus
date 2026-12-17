---
id: orchestration
order: 4
title: "Delegate work and follow the result"
summary: "Choose between a single task, a dependency graph and observing existing work."
relatedFamilies: ["agent", "assignment", "graph"]
relatedSkills: ["ramulus-orchestration"]
---

# Delegate work and follow the result

- Pass a compact `ContextBundle` with file and report references instead of transcripts.
- One scoped task uses `agent delegate`. Parallel writers need separate worktrees. A Suite can select a role for each task.
- Several dependent tasks use `assignment apply`. When human graph review is required, stage the graph and wait for the user to confirm before launching.
- For work already submitted, continue with the returned ID. Check `ramulus assignment --help` for the commands available in this version.

## Which ID do I have?

| ID | Question it answers |
| --- | --- |
| Command | Did the Host accept this request? Use `ramulus receipt get` for a lost acknowledgement. |
| Assignment | How far did this task get? Use `assignment wait` or `assignment show` when available. Older clients can inspect `assignment list`. |
| Agent | Is this session active or asking for help? Use `agent wait` to observe it. |
| Coordination | Which tasks depend on one another? Inspect `graph dag`. |

When a report is already present, check its status and evidence first. An approval request, timeout or idle session alone cannot prove success. See `ramulus help recovery` for uncertain writes.
