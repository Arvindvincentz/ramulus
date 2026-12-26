---
name: ramulus-worktree
version: "1.1.0"
description: "Isolate edits with worktree create. Move this conversation with worktree transfer. Check conflicts."
domain: worktree
nativeTools: [gh]
---

# Ramulus Worktree & Cross-Worktree Coordination

Use native Git for ordinary work in one checkout. For parallel writes or edits that could overlap unrelated changes, isolate the work in a sibling checkout. Each Git worktree is a Ramulus Workspace sharing a repository key. Check that the workspace is a Git repository and writable before creating or moving work. Keep read-only tasks observational.

For GitHub PRs, check `gh auth status` on the workspace Host. If GitHub CLI is missing, point to **Settings → Native CLI tools** for the official download. Use the Compare link when available. Never expose credentials.

## Choose by intent

1. **Inspect** with one relevant read. Use `ramulus workspace locate` for an uncertain path, `ramulus worktree list` for topology or `ramulus worktree ps` for progress. Reuse an existing checkout assigned to this task.
2. **Open a worktree** with `ramulus worktree create <branch> --json`. Verify the returned workspace, path and branch. Run further local commands in that path. The current conversation stays in its original workspace.
3. **Continue this conversation elsewhere** with `ramulus worktree transfer --new-worktree <branch> --json`. Verify the transfer receipt and link the destination. Leave local edits in place unless the user requests `--carry-changes copy|move`. For authorized parallel delegation use `ramulus agent delegate "Fix the tests" --new-worktree fix/tests --json` or target an existing workspace. Give each concurrent writer its own checkout.
4. Prefer `ramulus worktree create` over raw `git worktree add` so the Host records the creator. For an existing sibling checkout, use `ramulus worktree adopt <path>` if unregistered, then `ramulus worktree link <workspaceId> --agent <agentId>` to show an existing conversation there. `--clear` removes the link. Linking preserves the Agent's working directory and history. Use transfer to run in the target checkout.
5. Review cross-worktree output without touching any working tree:
   - `ramulus worktree diff <baseWs> <targetWs> --stat --json`
   - `ramulus worktree check-conflicts <sourceWs> --into <targetWs> --json`
6. Only when authorized, deliver locally via `ramulus worktree sync` / `ramulus worktree merge` (or remotely via `ramulus git push` / `ramulus git pr create --title <t> --json`), and remove via `ramulus worktree remove <workspaceId> [--children cascade|reparent|block] [--keep-branch]`.

## References
| Task | Read |
| --- | --- |
| Multi-worktree parallel fan-out / fan-in playbook | [Parallel fan-out](references/parallel-fanout-fanin.md) |
| Zero-side-effect merge-tree conflict checks & merging | [Conflict check and merge](references/conflict-check-and-merge.md) |
| Destination fence & unknown operation reconciliation | [Worktree reconcile](references/worktree-reconcile.md) |
