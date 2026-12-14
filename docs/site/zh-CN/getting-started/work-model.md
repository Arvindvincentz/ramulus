---
title: 核心概念与工作模型
description: 理解 Ramulus 的 Host → Project → Workspace / Worktree → Agent 层次、生命周期状态与本地优先事务权威。
section: getting-started
order: 3
---

# 核心概念与工作模型

[English](../../en/getting-started/work-model.md)

在 Ramulus 中，无论任务来自桌面端、移动端、Web/H5、CLI 还是 Plans 定时计划，都遵循同一套清晰的对象归属模型：

```text
Host（本地或远程机器）
└── Project（逻辑分组，支持跨 Host 的 CompositeProject）
    └── Workspace（某台 Host 上的一个真实目录或 Git Worktree）
        └── Agent（持续对话线程与原生会话）
            └── Child Agent（在同工作区或受权对等工作区中委派的子任务）
```

## 五大核心实体

| 实体 | 归属与生命周期 | 含义 |
| --- | --- | --- |
| **Host** | 一台机器（默认 `~/.ramulus`） | 权威本地服务（`@ramulus/host`），统一拥有 SQLite 状态库（`host.db`）、`SecretVault`、Agent 进程、终端、Plans 调度器、Browser 与 Computer 驱动。多 Host 环境下所有资源均带来源限定标识 `(hostId, dataEpoch, id)`。 |
| **Project** | 逻辑项目容器 | 用来归类相关工作区（如同一仓库的主目录与多个 Worktree，或同项目的多个服务）。内置个人项目包含你的 Home 空间与 Companion 专属工作区。 |
| **Workspace** | 严格归属一台 Host 与一个目录 | 磁盘上的真实目录（普通文件夹、Git 仓库或叠层 Worktree）。同一路径只注册一次，重复打开会跳转到已有工作区；工作区可在 Project 间自由移动且保留全部文件与对话历史。 |
| **Agent** | 终身归属一个 Workspace | 由某个外部执行器（`codex`、`claude`、`opencode`、`agy` 等）驱动的持续对话。尚未发送首条消息的草稿仅保留在本地，不污染 Host。 |
| **Run 与 Plan** | 由工作区所属 Host 托管 | 记录交互对话与定时任务的准入和结果。即使关闭桌面端或手机端，Host 仍会按 IANA 时区计划持续触发 Plans。 |

## Agent 生命周期状态与提醒标记

Ramulus 诚实地反映执行状态，而不是把一切都简化成转圈动画：

- **进行中状态**：`pending`（已准入待启动）、`running`（正在流式输出或调用工具）、`waiting`（等待子 Agent、等待工具审批或等待你回答问题）。
- **已结算状态**：`idle`（本轮完成，可继续发消息）、`done`（子任务明确完结）、`paused`、`interrupted`、`failed`。
- **安全保护态 `unknown`**：当网络中断或进程异常导致 Host 无法确认外部副作用是否成功提交时，Agent 会进入 `unknown` 状态并锁定后续写入。Ramulus 绝不静默重放有歧义的操作，而是保留命令 ID 与证据供你检查后手动解除锁定。
- **Attention 提醒类型**：`approval`（原生权限审批）、`question`（Agent 发起提问）、`failure`（轮次错误）与 `review`（产物待审查）。

## 本地优先客户端与 Host 权威边界

1. **本地状态优先渲染** — 偏好设置、窗口布局、输入草稿与 IndexedDB 投影都保存在客户端本地，因此桌面端、移动端与 Web/H5 冷启动即可秒开，并在短时断网期间保持可读。
2. **Host 掌握提交权威** — 每次写操作都携带客户端生成的 `commandId`，在 Host 的 SQLite 事务边界内落盘持久化回执（Receipt）。即使响应在半路丢失，客户端也能通过 `ramulus receipt get <commandId>` 精准找回原结果，避免重复执行。
3. **桌面窗口关闭 ≠ Host 停止** — 关闭 Desktop 窗口后，受管 Host 仍在后台运行，确保长耗时 Agent、Plans 定时任务与手机端远程连接不断线。需要维护重启时，可在 **设置 › Host** 或终端执行 `ramulus host restart --when-idle` 实现零中断延迟重启。

## 并行与分支：子 Agent vs Fork

- **子 Agent（Child Agent / Delegation）**：用于把明确的子任务并行拆出去执行（可在同目录、兄弟 Worktree 或已授权的远程 Peer Host 上执行），完成后向父 Agent 回传结构化报告。
- **会话分叉（Fork）**：在某个历史轮次上创建同级兄弟会话，用来探索另一套实现方案而不污染主线。执行器声明原生支持时优先走协议级 Native Fork，其余执行器自动无缝回退为上下文携带分叉（Context-Carried Fork）。
- **归档（Archive）**：已结算的 Agent 可随时归档为只读记录，仍可在 **History** 中全文检索；正在运行、等待审批或被定时任务引用的 Agent 会受保护防止误归档。
