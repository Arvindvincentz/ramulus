# Work model: Project → Workspace → Agent

[简体中文](../../zh-CN/product/work-model.md) · [Documentation](../index.md)

```text
Host (local | remote)
Project
└── Workspace ── executed by exactly one Host
    └── Agent
        └── child Agent
```

## Entities

| Entity | Key fields | Meaning |
| --- | --- | --- |
| **Host** | `id, name, kind: local\|remote, status: online\|offline` | A machine running the Ramulus Host. The local Host is implicit; adding a remote Host is explicit. |
| **Project** | `id, name, personal?, repo?` | Groups Workspaces. May be empty. A default personal Project holds the personal space (`role: home`) and the Companion's Workspace (`role: companion`). |
| **Workspace** | `id, name, path, host, branch?, primary?, worktree?, role?, unavailable?` | One real directory on one Host. The name is not the branch; the branch is checkout metadata. |
| **Agent** | `id, ws, title, exec, model, effort, profile?, parent?, kids, forkOf?, state, attention?, archived?` | A continuing conversation in one Workspace, run by an executor (`exec`): an external Agent or the built-in `ramulus`. |
| **Conversation** | one transcript per Agent | For an external Agent the native session holds the history. |
| **Scheduled automation** | `workspaceId, revision, enabled, timeZone, cadence, target` | A Workspace rule that sends instructions to an existing Agent or creates an Agent from a template. The Workspace's Host owns its execution grant and calendar. |
| **Run** | `workspaceId, commandId, scheduleId?, agentId?, turnId?, status` | Durable admission and outcome record for interactive and scheduled work. |

**Agent states:** running, idle, pending, waiting, paused, interrupted, failed, done, unknown.
**Attention kinds:** approval, question, failure, review.

## Rules

1. A Workspace belongs to exactly one Project and is executed by exactly one Host. A Project may mix local and remote Workspaces.
2. A Workspace can move to another Project, keeping its files, Agents and history.
3. A directory is registered once. Adding it again offers to open the existing Workspace.
4. An Agent stays in its Workspace for its whole life. Only an unsent draft can be retargeted.
5. A child Agent lives in its parent's Workspace, has its own context, and inherits the parent's executor and model. It can run in the foreground or background and delegate further.
6. A fork is a sibling of its source, never its child, in the same Workspace.
7. Archiving hides an Agent (and its unarchived descendants) as read-only while preserving full history. Settled Agents — including `idle`, `done`, `failed`, `interrupted`, `paused` and `unknown` — can be archived directly; archiving clears unread and non-blocking attention (such as failure notices) while preserving the Agent's state and any unreleased unknown-run safety lock. Archiving is blocked while the Agent or an unarchived descendant is actively running, starting or waiting, has an open permission approval or question, has a queued or held run, or is targeted by an enabled scheduled automation. Restoring an archived child also restores its archived ancestors and requires an unarchived Workspace.
8. A Project can be deleted only when it has no Workspaces.
9. A new-Agent draft submits its first message to the Workspace's Host. The Host creates an Agent and turn when it admits that run. Waiting work has a run record before it has an Agent.

## Scheduling and runs

Plans shows scheduled automations, their run history and active Workbench work. A scheduled automation targets its own Workspace. It uses an IANA time zone and an hourly, daily, weekday or weekly cadence. Its Host continues triggering while the Workbench is closed. After downtime, it can skip missed occurrences or run the most recent eligible occurrence. Repeated local times use their first instant and nonexistent local times are skipped.

The Host shares execution slots between interactive and scheduled work. It records each run's queue, admission and native outcome separately. If a Host cannot confirm an original dispatch, an operator can inspect its evidence and release the block on future work. The original result remains visible as unknown. Native permission requests and questions remain in the Agent conversation.

Identities and these rules are defined in [packages/core](../../../packages/core) and enforced by the Host. [Layering](../architecture/layering.md)
