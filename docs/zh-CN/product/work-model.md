# 工作模型：Project → Workspace → Agent

[English](../../en/product/work-model.md) · [文档](../index.md)

```text
Host (local | remote)
Project
└── Workspace ── executed by exactly one Host
    └── Agent
        └── child Agent
```

## 实体

| 实体 | 核心字段 | 含义 |
| --- | --- | --- |
| **Host** | `id, name, kind: local\|remote, status: online\|offline` | 运行 Ramulus Host 的一台机器。本地 Host 是隐式存在的；远程 Host 需要显式添加。 |
| **Project** | `id, name, personal?, repo?` | 归集 Workspace，可以为空。默认的个人 Project 包含个人空间（`role: home`）和 Companion 的 Workspace（`role: companion`）。 |
| **Workspace** | `id, name, path, host, branch?, primary?, worktree?, role?, unavailable?` | 某个 Host 上的一个真实目录。名称不是分支；分支是检出元数据。 |
| **Agent** | `id, ws, title, exec, model, effort, profile?, parent?, kids, forkOf?, state, attention?, archived?` | 某个 Workspace 中持续进行的一段对话，由一个执行器（`exec`）运行：外部 Agent 或内置的 `ramulus`。 |
| **对话** | 每个 Agent 一份记录 | 对外部 Agent 而言，历史保存在其原生会话中。 |
| **定时自动化** | `workspaceId, revision, enabled, timeZone, cadence, target` | 在一个 Workspace 中按时间给已有 Agent 发送指令，或以模板新建 Agent。执行授权与日历由该 Workspace 的 Host 管理。 |
| **运行** | `workspaceId, commandId, scheduleId?, agentId?, turnId?, status` | 交互任务和定时任务的持久准入与结果记录。 |

**Agent 状态：** running、idle、pending、waiting、paused、interrupted、failed、done、unknown。
**关注类型：** approval、question、failure、review。

## 规则

1. 一个 Workspace 只属于一个 Project，并且只由一个 Host 执行。一个 Project 可以同时包含本地和远程 Workspace。
2. Workspace 可以移到另一个 Project，其文件、Agent 和历史保持不变。
3. 一个目录只登记一次。再次添加时，会提示打开已有的 Workspace。
4. Agent 在整个生命周期内都留在它的 Workspace 中。只有尚未发送的草稿可以改换目标。
5. 子 Agent 位于父 Agent 的 Workspace 中，拥有自己的上下文，并继承父 Agent 的执行器和模型。它可以在前台或后台运行，并可继续委派。
6. 分叉是其来源的同级，而不是其子级，位于同一个 Workspace 中。
7. 归档会隐藏该 Agent 及其所有尚未归档的后代，清除未读标记和关注提示，并保留只读历史。恢复子 Agent 会一并恢复其已归档的上级，且要求所在 Workspace 未归档。
   - 如果已启用的定时自动化指向待归档的任一 Agent，归档会被阻止。若归档需要停止正在进行的工作，操作者必须有停止权限。
   - Host 会停止正在进行的工作，让待处理的审批和问题过期，取消排队或暂挂的运行，并解除结果未知的运行所占用的锁。
   - 父 Agent 的回合完成后，原生子 Agent 仍可在后台继续工作。归档父 Agent 时，Host 会中断仍在运行的子回合并关闭共享会话。已完成的回合保留原有结果。
8. 只有没有 Workspace 的 Project 才能删除。
9. 新 Agent 草稿把第一条消息提交给 Workspace 的 Host。Host 接纳运行时才创建 Agent 和回合。排队期间可先查看运行记录。

## 定时自动化与运行

计划页面展示定时自动化、运行记录和工作台中的待处理工作。定时自动化的执行目标属于同一个 Workspace，使用 IANA 时区，支持每小时、每天、工作日和每周触发。工作台关闭后，Host 仍可按时间触发。Host 恢复运行后，可按设定跳过错过的触发，或补跑最近一次符合条件的触发。重复的本地时间采用第一次出现的时刻，跳过不存在的本地时间。

Host 为交互任务和定时任务分配同一批执行槽，记录每次运行的排队、准入和原生结果。原派发结果无法确认时，操作员可以查看证据并解除对后续工作的限制，原记录保留为结果未知。原生权限请求与问题仍在 Agent 对话中处理。

身份与这些规则在 [packages/core](../../../packages/core) 中定义，由 Host 负责执行。[分层](../architecture/layering.md)
