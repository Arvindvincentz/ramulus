---
title: Multi-Agent Orchestration & Context Fork
description: Delegate recursive subagents and DAG task graphs, inspect live topology in Coordination Graph, and fork sessions natively or with context carry.
section: guides
order: 2
---

# Multi-Agent Orchestration & Context Fork

[简体中文](../../zh-CN/guides/orchestration.md)

Ramulus enables structured multi-agent collaboration without brittle prompt-copying or polling loops. Any authorized Agent can break work into delegated child Agents, coordinate dependencies as a DAG, wait cleanly over SSE, and pass compact reference bundles across levels.

## Recursive Delegation & Task DAGs

A coordinator Agent can spawn specialized child Agents—inside the same Workspace, in fresh sibling Git Worktrees, or on an authorized remote Peer Host—while the Host enforces monotonic lineage safety:

- **Delegation depth and permissions** Each child has `depth = parent.depth + 1`. A child’s `permissionMode` and `allowedPeerHostIds` stay within the permissions and Peer Hosts granted to its parent.
- **Reference-first `ContextBundle` handoff**: Instead of bloating context windows with raw transcripts, parents pass structured references (file paths, line ranges, diffs, Spec IDs, and prior child reports).
- **Zero-polling SSE waits**: Agents block cleanly via `ramulus agent wait` rather than wasting turns polling in loops:

```sh
# Wait until all delegated workers settle or require attention (timeout never cancels work)
ramulus agent wait a-worker1 a-worker2 --mode all --until settled --timeout 300s --json

# Collect structured final reports from completed workers
ramulus agent reports a-worker1 --json
ramulus agent reports a-worker2 --json
```

## Follow a delegated task

Start with the ID you already have. Check the commands available in your installed CLI.

```sh
ramulus assignment --help
```

With the npm launcher, replace `ramulus` with `ramulus-ai cli`.

### I have an assignment ID

Set `ASSIGNMENT_ID` to the ID returned when the task was submitted. If the help lists `wait`, follow the existing task.

```sh
ramulus assignment wait "$ASSIGNMENT_ID"
```

If your version has `show`, use it for a one-time check. If neither command is listed, find the exact ID in the visible task list.

```sh
ramulus assignment list
```

A timeout leaves the task outstanding. A request for approval needs a human response. If a report is available, read its conclusion and evidence before marking the task complete.

### I have an Agent ID

An Agent can handle multiple tasks. Use `agent wait` to observe its state. To read the reports for one Agent, set `AGENT_ID` to its ID.

```sh
ramulus agent reports "$AGENT_ID"
```

For independent Agents, look up each ID separately. An idle Agent alone cannot confirm a particular task succeeded.

### I lost the acknowledgement

If the command exited with code 6, keep the original Host and identity. Set `COMMAND_ID` to the original command ID and look up the receipt before taking further action.

```sh
ramulus receipt get "$COMMAND_ID" --json
```

If the outcome remains unknown, keep the original ID and avoid resubmitting the task. A receipt confirms admission or rejection. Follow the task separately to establish the result.

## Coordination Graph

Open the **Coordination Graph** tab in Workbench to inspect live orchestration topology in real time:

- View parent/child trees (`ramulus graph tree`), DAG dependency edges (`ramulus graph dag`), ancestor lineage (`ramulus graph lineage`), and downstream impact (`ramulus graph impact`).
- Spot blocked nodes, pending native permission approvals, or failed workers at a glance and click straight into any node's live conversation.

## Conversation Fork & Copy Context

Need to branch an investigation in two directions or switch executors mid-task without losing progress?

- **Native Protocol Fork**: Whenever an external Agent advertises native session fork support (such as OpenCode, Antigravity, Kimi Code, Qoder, Oh My Pi, or Hermes Agent), Ramulus executes an instant native fork preserving the Agent's own session structure.
- **Context-Carried Fork**: For executors without native fork—or when forking **across different executors** (for example handing off a Claude Code investigation to Codex)—Ramulus builds a structured context-carry capsule so the new sibling Agent picks up immediately with full continuity.
- **Copy Context**: Right-click any turn or conversation to copy a clean, redacted context bundle for pasting into another Agent, Spec, or issue tracker.
