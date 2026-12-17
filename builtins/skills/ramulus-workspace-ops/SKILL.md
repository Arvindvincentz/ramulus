---
name: ramulus-workspace-ops
version: "1.0.0"
description: "Workspace file/change inspection, directory dispatch, and Host-managed Terminal execution with SSE wait."
domain: workspace-ops
---

# Ramulus Workspace & Terminal Operations

Use this Skill to inspect Workspace metadata, Git changes/diffs, locate paths, or drive Host-managed Terminals deterministically.

## Decision Flow
1. Locate which Project/Workspace/Worktree owns any path: `ramulus workspace locate [path] --json`.
2. Inspect Git status or diff through the Host projection: `ramulus workspace changes <wsId> --json` and `ramulus workspace diff <wsId> --path <file> --json`.
3. Prefer Host-managed Terminals for long-running dev servers or shared observable logs:
   - List existing terminals first: `ramulus terminal list --workspace <wsId> --json` (or `--all --running`).
   - Open or reuse a named terminal: `ramulus terminal open --name dev-server --reuse --cmd "pnpm dev" --json`.
   - Send input, control keys, or signals: `ramulus terminal send <termId> --key ctrl-c` or `--signal SIGTERM`.
   - Wait without polling: `ramulus terminal wait <termId> --pattern "Listening on" --from-end --timeout 60s --json`.
   - Read a bounded tail with `ramulus terminal read <termId> --tail-lines 40 --strip-ansi --json`. Continue from the returned cursor with `--since`. A quiet terminal alone does not prove success.
4. Always close task-owned temporary terminals when done; never kill user-owned or other tasks' terminals (Host enforces ownership).

## References
| Task | Read |
| --- | --- |
| Project/Workspace creation, locate, files, changes, diff | [Workspace inspection](references/workspace-inspection.md) |
| Terminal lifecycle, send, read, and SSE pattern/exit wait | [Terminal workflows](references/terminal-workflows.md) |
