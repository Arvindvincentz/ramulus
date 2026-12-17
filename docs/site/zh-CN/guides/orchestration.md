---
title: 多 Agent 编排与会话分叉
description: 委派递归子 Agent 与 DAG 任务图，在 Coordination Graph 中实时透视拓扑，并灵活使用原生 Fork 与上下文携带分叉。
section: guides
order: 2
---

# 多 Agent 编排与会话分叉

[English](../../en/guides/orchestration.md)

Ramulus 为多 Agent 协作提供结构化原语，告别脆弱的手工复制上下文和死循环轮询。受权 Agent 可以把复杂任务拆解为递归子 Agent 与 DAG 依赖图，通过 SSE 挂起等待结果，并以轻量引用包传递上下文。

## 递归委派与任务 DAG

协调者 Agent 可以在当前工作区、新建的兄弟 Git Worktree 或已授权的远程 Peer Host 上派生专业子 Agent，同时 Host 全程强制单调安全约束：

- **委派层级与权限** 子 Agent 的层级为 `depth = parent.depth + 1`。子 Agent 的权限档位不得高于父 Agent，跨主机派发范围也只能是父 Agent 获准访问的主机。
- **引用优先的 `ContextBundle` 交接**：父子交接时传递紧凑的结构化引用（文件路径、行范围、Diff、Spec 标识、前置子报告），而不是把整段冗长聊天记录层层拷贝导致上下文爆炸。
- **零轮询 SSE 等待**：Agent 通过 `ramulus agent wait` 挂起等待，而非循环耗费轮次轮询：

```sh
# 等待所有子 Worker 结算或需要人工介入（超时退出码 5 绝不会取消后台任务）
ramulus agent wait a-worker1 a-worker2 --mode all --until settled --timeout 300s --json

# 汇总各子 Worker 的结构化报告
ramulus agent reports a-worker1 --json
ramulus agent reports a-worker2 --json
```

## 追踪已委派的任务

先看手里有什么 ID，再查当前版本支持哪些命令。

```sh
ramulus assignment --help
```

如果通过 npm 启动，请将示例中的 `ramulus` 换成 `ramulus-ai cli`。

### 我有任务 ID

将 `ASSIGNMENT_ID` 设为提交时返回的任务 ID。如果帮助里列出了 `wait`，可以继续等待这项任务。

```sh
ramulus assignment wait "$ASSIGNMENT_ID"
```

如果当前版本有 `show`，可以用它查看一次状态。若两个命令都没有，请从可见的任务列表中查找完全匹配的 ID。

```sh
ramulus assignment list
```

等待超时后，任务可能仍在运行。遇到审批请求时，需要由用户处理。已有报告时，先核对结论和证据，再判断任务是否完成。

### 我有 Agent ID

同一个 Agent 可以处理多项任务。用 `agent wait` 观察会话状态。要查询某个 Agent 的报告，将 `AGENT_ID` 设为它的 ID。

```sh
ramulus agent reports "$AGENT_ID"
```

查询多个独立 Agent 时，分别使用各自的 ID。仅凭 Agent 空闲无法判断某项任务是否成功。

### 提交后没有收到确认

如果命令返回退出码 6，请保持原来的 Host 和身份，将 `COMMAND_ID` 设为原命令 ID，先查询回执。

```sh
ramulus receipt get "$COMMAND_ID" --json
```

如果结果仍然未知，保留原 ID，避免重复提交。回执可确认请求是否受理，实际执行结果还需跟踪任务。

## Coordination Graph 拓扑视图

在 Workbench 中打开 **Coordination Graph** 标签页，实时掌握整个多 Agent 执行网络：

- 同时提供 CLI 查询：`ramulus graph tree`（父子树）、`ramulus graph dag`（依赖图）、`ramulus graph lineage`（血缘链路）与 `ramulus graph impact`（下游影响面）。
- 一眼定位阻塞节点、待审批权限或失败任务，点击节点直接切入对应 Agent 对话流。

## 会话分叉（Fork）与复制上下文

想在某个节点尝试两条技术方案，或中途切换另一种外部执行器继续推进？

- **协议级原生 Fork**：对于声明支持原生分叉的执行器（如 OpenCode、Antigravity、Kimi Code、Qoder、Oh My Pi、Hermes Agent），Ramulus 直接调用原生会话分叉，完整保留底层状态。
- **上下文携带分叉（Context-Carried Fork）**：对于未提供原生 Fork 的执行器，或**跨执行器切换**（例如把 Claude Code 的调研结果交给 Codex 实现），Ramulus 会自动组装结构化上下文胶囊，让新兄弟会话无缝续接。
- **右键 Copy Context**：在任意对话轮次右键复制干净脱敏的上下文摘要，便于粘贴给其他 Agent、Spec 文档或 Issue。
