# Spec 架构设计

[English](../../en/architecture/spec.md) · [文档](../index.md) · [架构](../../../ARCHITECTURE.zh-CN.md) · [产品设计](../../../DESIGN.zh-CN.md)

**Spec** 是 Ramulus 导航栏中的工程规范工作台。它的整体模型保持极致极简：**磁盘纯文本 Markdown 是唯一事实真相，Host 仅维护 1 张 SQLite 表（`specs`），前端全面复用 Workbench 既有的 `FileView` 与划词交接（`SelectionHandoffBar`），实施与独立验收直接交由原生多 Agent 编排与 Git Worktree 完成**。

- **零繁文缛节、保留实用结构**：既可以单文件 `spec.md` 快速起稿，也可以用结构化四件套（`proposal.md`、`design.md`、`spec.md`、`tasks.md`）搭配轻量 YAML frontmatter 与 `- [ ]` 任务清单——彻底移除 OpenSpec 增量合并流程、独立批注/索引表和内建 Git 快照仓库。
- **两态生命周期**：每个 Spec 只有 `active`（进行中）与 `archived`（已归档）两种状态，归档与删除严格仅限人类操作员执行。
- **项目与全局存储统一经 `specfs_` 读写**：同时支持 **Host 托管存储**（绑定项目零仓库污染 / 跨项目全局共享）与 **仓库原位存储**（`specs/<slug>/`），所有文件读写统一复用 Workspace 文件接口。

## 工程闭环与职责边界

```mermaid
flowchart LR
    Code["代码库与 Git"] -->|"上下文与源码锚点"| Spec["Spec（Markdown 文件 + 单张 SQLite 表）"]
    Spec -->|"划词交接 / 修订（Planning Boundary）"| Spec
    Spec -->|"实施（Worktree / Agent / Suite）"| Exec["Workbench / 编排 / Worktree"]
    Exec -->|"代码提交与测试证据"| Code
    Spec -->|"独立验收（只读 Reviewer）"| Verify["勾选任务与记录验收结论"]
    Verify -->|"人类归档"| Archived["已归档 Spec"]
```

为避免与 Ramulus 既有能力重叠，相邻模块边界清晰明确：

| 模块 | 职责定位 | 真相存放 | 消费对象 |
| --- | --- | --- | --- |
| **Library › Instructions** | 必须遵守的行为规则与工程约束（如 `AGENTS.md`） | Library 配置 / 采用快照 | 注入给运行中的 Agent |
| **Companion Memory** | 关于用户个人偏好、习惯与跨项目杂记的轻量私人记忆 | Companion 工作区 `memory/*.md` | Companion 与用户 |
| **Spec** | 具体需求/重构的提案、设计、验收标准与任务清单 | 磁盘 Markdown（`specs/<slug>/` 或 `<dataDir>/specs/...`） | 人类编辑 + Agent 规划、实施与独立验收 |
| **Plans** | 周期性自动化任务与手动运行 | Host SQLite | 运行态调度 |

---

## 单表数据模型与存储

Spec 在 Host 中仅维护 1 张 SQLite 表 `specs`（`apps/host/src/storage/db.ts`，schema `v32` `consolidate_spec_model`），仅缓存轻量元数据（`title`、`status`、`linkedAgentIds`、`coordinationId`、`taskTotal`、`taskDone`、`lastVerify`、`updatedAt`）；磁盘 Markdown 始终是持久化事实真相。

### 作用域与存储方式

| `scope` | `storageKind` | 物理路径 | 典型场景 |
| --- | --- | --- | --- |
| **`project`** | **`managed`** | `<dataDir>/specs/projects/<projectId>/<slug>/` | 绑定项目但对目标 Git 仓库零污染的个人/草案 Spec |
| **`project`** | **`in_repo`** | `<workspacePath>/specs/<slug>/` | 随代码库提交、团队共享，并经 `repoKey` 在同仓 Worktree 间共享 |
| **`global`** | **`managed`** | `<dataDir>/specs/global/<slug>/` | 跨仓库架构 RFC 与全局工程规范 |

### 统一文件层（`specfs_<specId>`）与自动同步

- **仓库内 Spec（`in_repo`）**直接将所属 `workspaceId`（或选中的同仓 Worktree 工作副本）传给 `FileView` 与 `/api/workspaces/:id/file`，天然共享 Workbench 文件会话、乐观并发控制（`expectedVersion`）、Markdown/Mermaid 预览与 `SelectionHandoffBar`。
- **Host 托管 Spec（`managed`）**（以及 CLI 与受围栏约束的 Agent 写入）经虚拟工作区标识 `specfs_<specId>`（对齐 `companionfs_<companionId>`）路由，由 `apps/host/src/server.ts` 中的 `specFileSystemRoot` 执行 `realpath` 路径围栏与单文件防逃逸保护。
- 每次对 `specfs_<specId>` 或仓库内 Spec 目录执行写入、新建、重命名或删除时，`invalidateWorkspaceFiles` 会自动调用 `syncSpecFromDisk` / `syncInRepoSpecsForWorkspace` 刷新 `title`、`taskTotal`、`taskDone` 并广播 `spec.upserted`，无需后台 FTS 索引器或手动重建索引。

---

## 轻量两层校验与独立验收体系

### 第 1 层：4 条非阻塞静态校验（`GET /api/specs/:id/validate`）

`@ramulus/spec`（`validateSpec`）直接基于磁盘 Markdown 按需运行纯函数校验，绝不阻断编辑：

1. **内容非空检查（`thin_content`）**：正文总词数少于 8 词时给出提醒。
2. **Mermaid 语法预检（`invalid_mermaid`）**：检查 `mermaid` 代码块的图表类型头、引号配对与禁用 HTML 标签。
3. **相对文档链接与源码锚点检查（`broken_link`）**：校验 Spec 内部相对 `.md` 链接及工作区源码锚点（如 `[service.ts](apps/host/src/application/spec/service.ts#L1-L40)`）的文件存在性与行号越界。
4. **验收标准与清单完备性（`missing_acceptance` / `unchecked_tasks`）**：缺少验收章节或任务项时提示补充；归档时若仍有未勾选任务则给出非阻塞提醒。

### 第 2 层：一键独立 Reviewer 验收（`spec.dispatch` `mode: "verify"`）

- 点击 **验收（Verify）**（或执行 `ramulus spec dispatch <spec-id> --mode verify`）会派发独立的只读 Reviewer Agent（`profile: "reviewer"`，`scopeFence: { kind: "spec", specId, allowCodeWrite: false }`）。
- Reviewer 在无法修改业务代码的前提下核对实现与测试证据，逐项调用 `ramulus spec task check <spec-id> <task-key> --done` 勾选已验证任务，并通过 `ramulus spec verify-record <spec-id> --outcome passed|issues|blocked --summary "..."` 将结论写入 `specs.data.lastVerify`（0 新增 SQLite 表）。

---

## Planning Boundary 与派发权限边界

- **硬规划围栏（`AgentScopeFence`）**：`revise` 与 `verify` 会话自动挂载 `scopeFence: { kind: "spec", specId, allowCodeWrite: false }`。Host 允许其读取代码库、仅读写 `specfs_<specId>` 内文档，但严格拒绝写入业务工作区源码（返回 `403`）。
- **人类专属生命周期操作**：归档（`spec.update` 置为 `archived`）与删除（`spec.delete`）对 `Ramulus-Agent` 令牌始终拒绝（`403` / CLI 退出码 `3`）。
- **三种实施派发目标（`mode: "implement"`）**：
  1. **隔离 Worktree Agent（`worktree_agent`）**：自动创建同仓独立 Worktree 并以 `allowCodeWrite: true` 启动实施 Agent。
  2. **当前工作区单 Agent（`single_agent`）**：直接在目标 Workspace 启动实施 Agent。
  3. **编排 Suite（`suite`）/ 预填草稿（`draft`）**：将 Spec 目标、任务清单与 `ContextRef`（`kind: "spec"`）打包为引用优先的 `ContextBundle`，派发给内置 `spec-driven` Suite 或生成预填提示词草稿。

---

## 全栈分层与协议契约

| 包 / 应用 | 职责 |
| --- | --- |
| **`@ramulus/core`** | `Spec`、`SpecVerifyRecord`、`SpecFilesResponse`、`SpecValidationReport`、`SpecSearchHit`、`specFsWorkspaceId`、简化 `SpecFence`、6 个 `spec.*` 命令与 2 个 `spec.*` SSE 事件 |
| **`@ramulus/spec`** | 纯 Markdown/Frontmatter/标题/任务/Mermaid/链接解析、2 套脚手架模板（`standard` / `single`）、4 条 `validateSpec` 规则与实施/验收/修订提示词构建 |
| **`apps/host`** | 单张 `specs` SQLite 表（v31 迁移）、`SpecService`、5 条只读查询路由（`/api/specs`、`/api/specs/search`、`/api/specs/:id`、`/api/specs/:id/files`、`/api/specs/:id/validate`）及 `specfs_<specId>` 文件围栏与自动同步 |
| **`packages/client`** | `client.specs` 类型化查询、延迟 `specs` 快照水合、`spec.upserted`/`spec.removed` 增量 SSE 归约及 `specfs_` 写入权限判断 |
| **`apps/cli`** | 精简 `ramulus spec` 命令族（`list`、`show`、`create`、`read`、`save`、`validate`、`task check`、`status`、`dispatch`、`verify-record`、`delete`、`search`） |
| **`builtins/` 与 `packages/profile`** | 内置 `ramulus-spec` Skill（经 `ramulus-env` 按需发现）、`spec-driven` Suite 与 L0 `activeSpecCount` 环境事实 |
| **`packages/workbench-ui`** | 紧凑的 [SpecViews.tsx](../../../packages/workbench-ui/src/destinations/SpecViews.tsx)、[spec.tsx](../../../packages/workbench-ui/src/destinations/spec.tsx) 与 [SpecWizards.tsx](../../../packages/workbench-ui/src/destinations/spec/SpecWizards.tsx)，直接内嵌 [FileView.tsx](../../../packages/workbench-ui/src/workbench/FileView.tsx) 并复用 `SelectionHandoffBar`（优先置顶 `linkedAgentIds`） |

### Host 命令、查询与 SSE 事件

| 命令（6 个） | 查询（5 条 GET 路由） | SSE 事件（2 个） |
| --- | --- | --- |
| `spec.create`、`spec.update`、`spec.delete`、`spec.task.toggle`、`spec.dispatch`、`spec.verify.record` | `GET /api/specs`、`GET /api/specs/search`、`GET /api/specs/:id`、`GET /api/specs/:id/files`、`GET /api/specs/:id/validate` | `spec.upserted`、`spec.removed` |

---

## Workbench UI/UX 与多端响应式布局

所有界面遵循 [DESIGN.zh-CN.md](../../../DESIGN.zh-CN.md)，并与 Plans 页保持统一的空态视觉语言：

- 还没有 Spec 时，主区显示 **新建 Spec**，侧栏保留快捷入口。有了 Spec 后，侧栏按项目和全局分组，提供搜索、范围和状态筛选，并显示任务进度和验收状态。筛选无结果时可以 **清除筛选**。Spec 目录中没有 Markdown 文件时，可以直接 **新建 Markdown 文件**。
- 手机上尚未选中 Spec 时，主区显示列表。点标题打开文档，再点文档上方的标题即可切换 Spec。
- **中间主舞台**：顶部精简单行 Spec 顶栏（标题、`进行中`/`已归档` 徽章、仓库内 Worktree 工作副本切换、主按钮 **实施**、次按钮 **验收**，以及收起修订/归档/恢复/删除的 `⋯` 菜单），下方直接内嵌 `<FileView>`（通过 `embedded.headerLeading` 将 `proposal.md · design.md · spec.md · tasks.md` 与 `+` 新建文件直接融入预览/源码工具条，消除重复路径栏）。正文任意划词均呼出 `SelectionHandoffBar`，并自动置顶关联该 Spec 的 Agent。
- **右侧 Inspector**：仅保留 2 个高频页签——**校验（Checks）**（4 条静态校验结果 + 最近一次独立验收结论 + 一键验收/刷新检查）与 **Agent（Agents）**（关联的修订、实施与验收 Agent 列表，点击直达）。
- **全尺寸响应式（桌面 `1440×900`、横屏平板 `1024×640` / `860×640`、竖屏平板 `820×1180`、手机 `390×844`）**：窄屏下自动将次级操作收进 `⋯` 菜单，同时保持阅读、编辑、静态校验与派发流程顺畅可达。
