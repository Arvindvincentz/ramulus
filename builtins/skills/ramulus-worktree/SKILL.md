---
name: ramulus-worktree
version: "1.0.0"
description: "Git Worktree topology discovery, atomic create/reconcile, zero-side-effect conflict checks, diffing, merging, and safe cleanup."
domain: worktree
---

# Ramulus Worktree & Cross-Worktree Coordination

Each Git Worktree is a first-class Ramulus Workspace sharing a canonical `gitCommonDir` (`repoKey`). Use sibling Worktrees whenever multiple Agents edit code in parallel.

## Decision Flow
1. Choose one read. Use `ramulus workspace locate` for an uncertain local path, `ramulus worktree list` for Git topology or `ramulus worktree ps` for progress when available. Add `--since 1d` to focus on recent Agent activity and new workspaces.
2. **Transfer & continue in a new worktree (default when moving work off Main)**: `ramulus worktree transfer --new-worktree <feat/...> [--carry-changes copy|move] [--prompt <next>] --json` (creates the worktree, carries conversation context & optional dirty changes, and leaves a clickable transfer card in Main).
3. In a bound workspace use `ramulus worktree create <branch>` for an independent checkout. To delegate a new isolated task, use `ramulus agent delegate "Fix the tests" --new-worktree fix/tests --json` directly. For an existing worktree pass its workspace ID instead.
4. Prefer `ramulus worktree create` over raw `git worktree add` so the Host records the creator. For an existing sibling checkout, use `ramulus worktree adopt <path>` if unregistered, then `ramulus worktree link <workspaceId> --agent <agentId>` to show an existing conversation there. `--clear` removes the link. Linking preserves the Agent's working directory and history. Use transfer to run in the target checkout.
5. Review cross-worktree output without touching any working tree:
   - `ramulus worktree diff <baseWs> <targetWs> --stat --json`
   - `ramulus worktree check-conflicts <sourceWs> --into <targetWs> --json`
6. Deliver locally via `ramulus worktree sync` / `ramulus worktree merge` (or remotely via `ramulus git push` / `ramulus git pr create --title <t> --json`), and remove via `ramulus worktree remove <workspaceId> [--children cascade|reparent|block] [--keep-branch]`.

## References
| Task | Read |
| --- | --- |
| Multi-worktree parallel fan-out / fan-in playbook | [Parallel fan-out](references/parallel-fanout-fanin.md) |
| Zero-side-effect merge-tree conflict checks & merging | [Conflict check and merge](references/conflict-check-and-merge.md) |
| Destination fence & unknown operation reconciliation | [Worktree reconcile](references/worktree-reconcile.md) |
