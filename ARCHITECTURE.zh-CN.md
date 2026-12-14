# Ramulus 架构

[English](ARCHITECTURE.md) · [产品设计](DESIGN.zh-CN.md) · [文档](docs/zh-CN/index.md)

## 运行路径

```mermaid
flowchart LR
    D["Electron Desktop"] --> UI["Shared React Workbench"]
    M["Capacitor Mobile"] --> UI
    W["Web / H5"] --> UI
    UI --> SDK["Client SDK"]
    CLI["CLI"] --> SDK
    SDK --> H["Host"]
    H --> A["Agents · external Agent adapters"]
```

```text
Electron Desktop / Capacitor Mobile / Web · H5
  → Shared React Workbench
  → Client SDK
  → Host

CLI
  → Client SDK
  → Host
```

Host 是授权、事务、资源归属和执行组合的中心。每个客户端都通过 Client SDK 访问它；任何客户端都不以其他方式与 Host 通信。[客户端](docs/zh-CN/architecture/clients.md)

## 分层

```text
Core
  ← Client SDK
  ← CLI / Workbench UI / Desktop / Mobile / Web

Core
  ← Host use cases
  ← Agents
```

| 层 | 职责 | 不做的事 |
| --- | --- | --- |
| `core` | 纯规则、契约 schema、身份 | 接触 UI、Host、SQLite 或 provider 会话 |
| `client` | 类型化传输、投影、回执匹配 | 执行需授权的写入 |
| `host` | 授权、事务、资源归属、外部副作用 | 渲染 UI |
| `workbench-ui` | 展示、交互、草稿、焦点/IME、阅读器生命周期 | 绕过 Client SDK 访问 Host |
| `desktop` / `mobile` / `web` / `cli` | 平台组装与入口 | 向渲染进程暴露特权能力 |

[分层](docs/zh-CN/architecture/layering.md)

## 改动归属

| 职责 | 包 |
| --- | --- |
| 领域规则、契约 schema、身份与归属模型 | [packages/core](packages/core) |
| Companion 目录、形象包、私有记忆规范、触发器与工作区文件辅助 | [packages/companion](packages/companion) |
| 授权、事务、执行组合、持久化 | [apps/host](apps/host) |
| 内置执行器 Harness *（当前已从产品层面断开，仅在仓库内保留）* | [packages/engine](packages/engine) |
| 外部 Agent 适配器、协议、原生会话 | [packages/agents](packages/agents) |
| HTTP/SSE、命令、读模型、投影 | [packages/client](packages/client) |
| Desktop/Mobile/Web 共享的 React Workbench | [packages/workbench-ui](packages/workbench-ui) |
| 平台外壳 | [apps/desktop](apps/desktop)、[apps/mobile](apps/mobile)、[apps/web](apps/web)、[apps/cli](apps/cli) |
| Relay | [apps/relay](apps/relay)、[packages/relay-transport](packages/relay-transport) |

## Companion 架构

Companion（默认名为 `Ramulus`，支持创建多位专注不同角色的伙伴）是在 Host 权威治理之下、基于外部原生 Agent 运行时的长生命周期个人协作伙伴：

- **单 Companion 严格私有三层 Markdown 记忆（硬不变量）：** 每位 Companion 在其专属目录内维护三层纯净 Markdown 记忆——`MEMORY.md`（`<= 4 KiB` 热索引）、`memory/<topic>.md`（`<= 16 KiB` 主题文件，带 YAML frontmatter：`title`、`updated`、`pinned`、`expires`）及 `memory/.archive/YYYY-MM.md`。记忆**严格归属单个 Companion 实例私有**，绝不跨 Companion 或与 Workbench Agent 共享。会话启动或恢复时由 L0 引导直接注入 `MEMORY.md`，并由 `AGENTS.md` 引导模型自觉通过原生 Agentic Search（`rg`/`grep`/文件读取）检索 `memory/*.md`，不保留后端子串检索或 Markdown 内联 HTML 注释。旁路 SQLite（`companion_memory_stats`、`companion_memory_runs`）被动记录访问热度、执行确定性过期清理与静默低优先级（`P4`）整理、保存原子快照用于一键回滚，并仅在发生高风险冲突（`contradiction`、`pinned_edit`、`mass_delete`、`secret_rejected`）时提示用户。
- **双平面输出与双版本修订分离：** 交互式 `chat`/`cli` 回合既可通过 `companion publish` 主动汇报进展，也可在未调用 publish 时安全兜底发布工具调用后的最终纯文本正文（`fallback_published`），绝不泄露思考过程或工具输出；后台回合（`trigger`、`delegation`、`maintenance`）则严格要求显式 `publish`/`silence`。配置变更拆分为 `runtimeRevision`（触发原生会话硬重建）与 `memoryRevision`（保持温热会话并向下一轮注入紧凑的外部修改差异提示）。
- **清晰的跨子系统边界：** 可复用的 MCP、Skills 与 Connectors 统一归属顶层 **Library**（由 Companion 勾选绑定，不设独立的伙伴市场）；面向用户的定时任务统一归属 **Plans**，响应式监听规则留在 Companion 触发器（`triggers/<slug>.yaml`）；Companion 间委派（Delegation）与带可选只读 `workspaceRef` 的 Worker 在 Host 权限边界内跨主机协作，与 Workbench 的共享标签页直接分栏联动而零会话复制。

[源码组织](docs/zh-CN/architecture/source-organization.md)列出了所有包。
