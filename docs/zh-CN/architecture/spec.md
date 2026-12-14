# Spec 架构设计

[English](../../en/architecture/spec.md) · [文档](../index.md) · [架构](../../../ARCHITECTURE.zh-CN.md) · [产品设计](../../../DESIGN.zh-CN.md)

**Spec** 是 Ramulus Rail 中「文档」分组下的核心工程规范工作台：它不是孤立的 Markdown 阅读器或重型流程表单，而是以**纯文本文件为事实真相、Host 索引与权限为权威底座、原生多 Agent 编排与 Worktree 为执行引擎**的工程规划与交付闭环。

- **通用 + 增强、轻量化、不教条**：既能零门槛挂载任意 Markdown 提案、RFC 或 ADR，也能按需演进为结构化的变更契约、行内批注修订、规划边界保护、任务与 Worktree/DAG 联动及归档合并工作流。
- **全局 + 项目双模式存储**：原生支持**项目仓库原位存储**与**全局托管存储（绑定单项目零污染 / 跨项目全局共享）**，两种模式统一索引、平滑流转。

## 工程闭环与职责边界

```mermaid
flowchart LR
    Code["代码库与 Git 历史"] -->|"源码锚点与上下文"| Spec["Spec (轻量通用 + 增强变更契约)"]
    Spec -->|"Planning Boundary 批注修订 -> 批准实施"| Exec["Workbench / Orchestration / Worktree"]
    Exec -->|"代码提交、验收证据与任务回报"| Code
    Exec -->|"Spec 归档与变更摘要"| Archive["Spec Archive & Main Specs"]
```

为避免与 Ramulus 已有能力职责重叠，文档域与相邻模块的边界明确如下：

| 模块 | 职责定位 | 真相存放 | 消费对象 |
| --- | --- | --- | --- |
| **Library › Instructions** | 必须遵守的行为规则与工程约束（如 `AGENTS.md`） | Library 配置 / 显式采用快照 | 按配置注入给执行中的 Agent |
| **Companion Memory** | 关于**用户个人偏好、习惯与跨项目杂记**的轻量私人记忆 | Companion 工作区 `MEMORY.md` 与 `memory/*.md` | Companion 与用户 |
| **Spec** | 关于**具体需求/重构的提案、契约、设计与任务拆解**，有明确生命周期 | 项目目录或全局托管目录（Markdown） | 人类审阅批注 + Agent 规划与实施 |
| **Plans** | 定时周期与单次自动化任务调度 | Host SQLite | 运行态调度 |

---

## 全局 + 项目双模式存储与身份模型

所有 Spec 来源都建立在统一的 `KnowledgeSource`（`domain: "spec"`）抽象之上，以磁盘上的纯文本 Markdown/YAML 为持久化真相，绝不把内容锁进专有数据库。

### 三种挂载范围（Scope）

| 范围 (`scope`) | 物理存放位置 | 绑定关系 | 典型场景 |
| --- | --- | --- | --- |
| **`project`（项目原位模式）** | 目标 `Workspace` 内的显式子目录（如 `docs/specs`、`openspec`、`ramulspec`） | 绑定到 `workspaceId`（并经 `repoKey` 关联同一 Git 仓库的全部 Worktree） | 随代码库一起 Git 提交、PR 评审与团队共享 |
| **`global_bound`（全局托管 · 绑定项目）** | Host 全局知识根目录 `<dataDir>/knowledge/spec/repos/<repoKey>/<slug>/`（或用户指定的外部独立 Git Store） | 弱绑定到 `projectId` / `repoKey` / 主 `workspaceId` | 为开源仓库、第三方代码或受限公司主仓撰写个人 Spec，**对目标仓库 100% 零污染** |
| **`global_shared`（全局独立 · 跨项目共享）** | Host 全局知识根目录 `<dataDir>/knowledge/spec/global/<slug>/`（或外部独立 Git Store） | 不归属单一仓库；可显式关联多个 `projectIds` / `workspaceIds` | 跨仓库系统演进 Spec 与跨项目架构 RFC |

### 关键规则

1. **Git Worktree 拓扑去重与分支切换**：
   - 复用 `WorkspaceGitTopology`（[model.ts](../../../packages/core/src/model.ts) 中的 `repoKey` 与 `gitCommonDir`）。同一个 Git 仓库派生的多个 Agent Worktree 在 Spec 侧栏中自动聚合在主仓库维度下展示，不重复列出多份副本。
   - 当某个 Spec 变更正在特定 Worktree 分支中编辑或执行时，顶部提供轻量的 **工作副本切换器（Working Copy Switcher）**，允许用户按需切换查看该 Worktree 下的实时文件版本。
2. **内建 Git 快照与外部独立 Git Store**：
   - Host 全局托管目录 `<dataDir>/knowledge/` 默认初始化为**内建本地 Git 仓库**（全部 Git 命令沿用 stripped `GIT_*` 安全隔离）。
   - **安全双提交保护边界（不误伤人类手写）**：每当 AI 执行 Spec 批量修订或归档写入前，如果目标目录存在人类尚未提交的手动编辑，Host 先自动打一条 `human checkpoint` 本地提交；AI 落盘后再打一条结构化提交（含 `Ramulus-Action`、`Ramulus-Source`、`Ramulus-Agent` trailers）。由此每一次 AI 改动都具备原子 Diff 对比与一键无损回滚能力，人类常规编辑则不会制造碎片 commit。
   - 用户也可将全局知识根目录指向自定义外部 Git 目录，或直接为内建仓库配置标准 Git `remote` 实现私有云/跨机器同步备份。
3. **多 Host 权威归属（单源权威、零脑裂）**：
   - 严格沿用 Ramulus 既有的 **Originating Host Authority（创建方 Host 单一权威）** 与客户端 `HostDirectory` 聚合模型：
     - **`project` 与 `global_bound`**：权威 Host 固定为**目标 `Workspace` 所在 Host**——贴近源码执行本地文件读写，零跨网扫描开销且保持对目标仓库目录零污染。
     - **`global_shared`**：权威 Host 为**创建时选定的 Host**（Desktop / 本地 CLI 默认为 Local Host；Mobile / Web 默认为当前主连接 Host）。
   - **客户端统一聚合与离线缓存**：`HostDirectory` 按源限定身份（`hostId + dataEpoch + id`）将所有在线 Host 的 Spec 来源聚合在同一视图中，并通过 IndexedDB 缓存支持离线查阅。
4. **全局发布到项目（Promote to Project）**：
   - `global_bound` 下的个人 Spec 草稿成熟后，用户可显式触发「发布到项目仓库」，选择目标相对路径，预览写入与冲突 Diff 后一次性同步落盘。
5. **严格路径围栏与并发安全**：
   - 所有文件访问均通过 `normalizeRelativePath` 与 `realpath` 包含性检查，拒绝 `.git`、符号链接逃逸和越界写入。
   - 写入命令统一携带可选乐观并发校验 `expectedDigest`（文件当前 `sha256`）。当人类编辑器与后台 Agent 同时修改同一文件时，Host 拒绝静默覆盖并返回 `conflict` 错误与最新内容摘要。

---

## 共享文档底座：`@ramulus/documents` 与可重建索引

文档解析、链接提取、批注定位与分块检索能力统一沉淀在 `@ramulus/documents` 中（`@ramulus/spec -> @ramulus/core, @ramulus/documents`）。

### `@ramulus/documents` 纯函数职责

`@ramulus/documents` 不接触文件系统、SQLite 或 React，只提供可测试、确定性的纯函数：

1. **容错 Frontmatter 编解码**：解析与无损更新 YAML frontmatter（保留未触及字段、注释与正文换行风格）。
2. **Markdown 结构解析（单一真相源）**：统一输出：
   - 稳定标题树 `DocHeading[]`（含层级、行号区间与确定性 slug）；
   - 交互式任务项 `DocTask[]`（含行号、勾选状态、标题文本、可选显式任务 ID 如 `[#T1]`）；
   - Mermaid 代码块元数据（用于语法预检与渲染）；
   - 准确的中英文混排字数估算。
3. **链接与源码锚点提取**：
   - 相对文档链接（`./foo.md#section`、`../bar.md`）与 `[[doc]]` 引用；
   - **源码证据锚点（`DocCodeAnchor`）**：识别指向工作区源码的相对路径链接与行号范围（如 `[service.ts#L12-L48](apps/host/src/application/knowledge/service.ts#L12-L48)`），用于分屏源码直达与行号校验。
4. **健壮的行内批注锚点算法**：
   - 每条批注同时保存 `lineStart`/`lineEnd`、精确选区 `quote` 及前后文窗口 `prefix`/`suffix`（各 48 字符）。
   - 文档被轻微修订后，通过「原行精确匹配 → 上下文模糊重定位 → 标记 `orphaned`」三步重附着，绝不静默丢弃批注或错误飘移到无关段落。
5. **语义分块（Heading Chunking）**：按标题层级切分文档节段，用于 FTS5 精确片段命中与 Agent 按节精读（降低 token 消耗）。

### Host 可重建 SQLite 索引引擎

- Host 使用内置的 `better-sqlite3` 构建本地可重建索引：
  - 全文搜索使用 **SQLite FTS5 `trigram` 分词器**，无需外部搜索引擎即可同时获得优秀的中英文子串与代码标识符检索体验，并结合标题/路径/正文的 BM25 权重排序。
  - 文件变更监控（`fs.watch` + 250 ms 防抖）结合 `content_sha256` 跳过未变文件，实现毫秒级增量重索引；索引损坏或删除后可从磁盘文件无损重建。

---

## Spec 架构：通用 + 增强的轻量化工作台

Spec 的设计信条是 **「零门槛开始，按复杂度渐进增强，绝不强加教条流程」**。

### 通用与增强的双层兼容模型

| 层级 | 适用对象 | 最小文件形态 | 具备能力 |
| --- | --- | --- | --- |
| **L1 · 通用模式（Generic）** | 任意挂载目录下的普通 Markdown 文档（RFC、ADR、设计草稿、需求单） | 任意 `.md` 文件 | 阅读、编辑、全文搜索、源码跳转、行内批注、交给 Agent 修订、直接派发给 Agent、关联 Worktree/会话 |
| **L2 · 增强变更模式（Enhanced）** | 用户通过向导创建的变更，或自动探测到的结构化变更目录（如 `changes/<slug>/`、`specs/<domain>/`、`archive/`，亦兼容 `openspec/` 布局） | **Quick Change**：单文件 `changes/<slug>/spec.md`<br>**Structured Change**：按需拆出 `proposal.md`、`design.md`、`specs/<domain>/spec.md`（Delta）、`tasks.md` | 三段视图（变更 / 规范 / 归档）、轻量生命周期、任务进度追踪与 DAG 联动、软性结构检查、Delta 可视化合并归档 |

- **平滑升格（Zero-friction Upgrade）**：任何 Quick Change 或普通 Markdown 文档都可以随时一键「展开为结构化变更」，系统仅创建所需补充文件，绝不要求新建一个简单修复就先填满四个模板。
- **柔和校验（Soft Lint）**：结构校验器会提示可改进项（如缺少验收标准、任务未勾选完成、Delta 引用了不存在的主规范章节），以清晰可读的检查清单呈现，绝不以硬报错阻断人类编辑。

### 轻量生命周期与状态流转

```mermaid
stateDiagram-v2
    [*] --> draft: 新建草稿 / 导入文档
    draft --> review: 提交审阅 / 发起行内批注
    review --> draft: 退回大幅重写
    review --> approved: 人类显式批准
    approved --> implementing: 派发 Agent / Worktree / Suite
    implementing --> verifying: 任务完成 / 收到执行回报
    verifying --> implementing: 验收退回继续修改
    verifying --> archived: 合并 Delta 并归档
    draft --> archived: 快速归档 (可选)
    draft --> abandoned: 放弃
    review --> abandoned: 放弃
```

- 除 `approved` 与 `archived` 必须由人类显式确认外，其余状态支持结合任务勾选进度与关联 Run 状态自动建议流转，也可由人类随时手动切换。

### 行内批注与修订闭环（Inline Review）

1. **干净的存储边界**：行内批注线程（`SpecCommentThread`）持久化在 Host SQLite（按 `sourceId + relativePath` 索引），绝不往用户的 Markdown 文件里塞自定义 HTML 注释垃圾。
2. **PR 级评审体验**：在阅读视图中划选任意文本、表格或代码块即可创建批注（支持标注类别：`question` / `change_request` / `decision`）。
3. **批量修订流**：
   - 用户审完文档后点击「交给 Agent 修订（N 条未解决批注）」；
   - Host 将所有 `open` 批注及其上下文段落组装为结构化修订指令，在 **Planning Boundary** 约束下交给协作 Agent；
   - Agent 修订目标 Spec 文件并通过 `ramulus spec comment reply` 回写逐条处理说明；
   - 用户在 **Revision Diff** 视图中核对修改，逐条或一键标记 `resolved`。

### Planning Boundary（规划边界硬围栏）

讨论与修订 Spec 时，最常见的问题是 Agent 越界直接修改业务代码。Ramulus 在 Host 授权层从根源解决：

- 在 Ramulus 统一的 `permissionMode` 权限模型下，为 Spec 协作会话附加可选的 `Agent.scopeFence`（`kind: "spec"`）：
  - `allowedSourceIds` 与 `allowedRelativePrefixes` 限定只允许写入目标 Spec / Change 路径；
  - `allowCodeWrite: false`（规划期硬约束）与 `permissionMode`（及各外部执行器的原生只读/受限权限模式）和 Host 文件写入围栏协同生效，确保规划 Agent **只能读代码、写 Spec，不能改源码**。
- 只有当人类在桌面端或移动端显式点击「批准并实施」后，才创建或委派具备业务写权限的实施 Agent / Worktree。

### Tasks ↔ Agent / Worktree / Orchestration DAG 联动

- **稳定任务映射**：Spec 文档中的任务项通过 `spec_task_links` 与具体执行对象绑定（`agentId`、`workspaceId`（Worktree）、`coordinationId` / `assignmentId`、`status`）。
- **三种一键派发方式**（通过 `.dlg.wiz` 引导选择）：
  1. **单 Agent 实施**：在当前 Workspace 或自动创建隔离 Git Worktree 中启动单个原生 Agent。
  2. **Suite 编排 DAG 实施**：自动将 Spec 的目标、关键决策、约束、验收标准及文档引用组装为 Reference-first `ContextBundle`（`ContextRef` 支持 `kind: "spec"`），默认派发给内置 **`spec-driven`**（规格驱动）Suite 执行（也支持切换 `parallel-fanout`、`goal-driven` 或 `pipeline`）。
  3. **带上下文的新建草稿**：将 Spec 引用注入 Workbench 的 NewAgent Draft，由用户自由微调执行器、模型与指令后再发送。
- **内置 `spec-driven`（规格驱动）Suite（`builtins/suites/spec-driven/`）**：将普通对话与 Spec 页面派发打通为同一套契约先行工作流（声明 `requiresSkills: [ramulus-spec]`）。在普通会话中选用时，`coordinator` 先协同 `researcher` 在 Planning Boundary 内起草并校验 Spec（`ramulus spec create/save/validate/comments`），在 `spec-approved` 人工审批门（`builder` 委派 `defaultGate: human`）暂停等待人类确认后再写业务代码；若从 Spec 页面的「批准并实施 → Suite 编排 DAG」启动，Host 会附带 `allowCodeWrite: true` 与已批准上下文，直接进入多 Worktree 并发实现（`parallel-writes-require-worktree`）、独立评审（`spec-verified`）与 `ramulus spec task check` 逐项勾选。
- **Delta 合并与归档**：
  - 归档前自动生成 **Delta Spec → 主 Specs** 的可视化预览 Diff，同时汇总该变更关联的 Commits、Worktree 与 Agent Reports。
  - 确认归档后，原子完成变更目录归档与主规范更新（支持幂等 `commandId` 与失败回滚）。

---

## 全栈分层、数据持久化与协议契约

### 包职责与依赖边界

| 层 / 包 | 职责 |
| --- | --- |
| **`@ramulus/core`** | `KnowledgeSource`、`SpecChange`、`SpecCommentThread`、`SpecTaskLink`、`ContextRef`（`spec`）、`AgentScopeFence`（`spec`）与全部 Command/Event Zod Schema |
| **`@ramulus/documents`** | 纯 Markdown/Frontmatter/TOC/Task/Link/CodeAnchor 解析、批注模糊重附着、语义分块与断链诊断规则 |
| **`@ramulus/spec`** | Spec 目录发现（通用 + 结构化）、Quick/Structured Change 模型、状态机推导、Soft Lint 校验、Delta 合并算法与 `ContextBundle` 组装 |
| **`apps/host`** | 文件系统围栏与监听、SQLite 持久化与 FTS5 索引、`KnowledgeService`、HTTP/SSE 路由、权限鉴权 |
| **`packages/client`** | Typed Query/Command 方法、`ResourceCache` + IndexedDB 离线投影、SSE 增量合入与乐观回滚 |
| **`apps/cli`** | `ramulus spec` 命令族（经 `@ramulus/client`，遵守 Pinned Agent Mode 与退出码 `0–6`） |
| **`builtins/` 与 `packages/profile`** | 统一内置目录与加载器：内置 Skill（`ramulus-spec`）、角色 Profile（`researcher`）、内置 Suite（`spec-driven`）与 L3 Help 专题（`spec`） |
| **`packages/workbench-ui`** | `destinations/spec.tsx` 完整三端实现、复用增强版 `KnowledgeMarkdownView` / `SourcePreview` / `Wizard.tsx` |

### SQLite 表结构设计（`apps/host/src/storage/db.ts`）

清晰区分**权威业务元数据表**与**可重建索引表**：

#### 权威业务元数据表

- `knowledge_sources (id, domain, scope, host_id, project_id, workspace_id, repo_key, root_path, label, created_at, updated_at, data)`
- `spec_changes (id, source_id, slug, mode, status, segment, rel_path, updated_at, data)`
- `spec_comments (id, source_id, rel_path, change_id, status, created_at, updated_at, data)`
- `spec_task_links (id, source_id, change_id, task_key, updated_at, data)`

#### 可随时全量重建的索引表（派生自磁盘文件）

- `doc_entries (id, source_id, rel_path, title, content_sha256, size_bytes, mtime_ms, word_count, indexed_at, data)`
- `doc_links (source_id, from_path, to_raw, to_resolved_path, kind, line, label, broken)`
- `doc_code_anchors (source_id, from_path, target_workspace_id, target_path, line_start, line_end, source_line, label, broken, reason)`
- `doc_fts`（FTS5 虚拟表：`USING fts5(entry_id UNINDEXED, source_id UNINDEXED, domain UNINDEXED, rel_path, title, headings, body, tokenize='trigram')`）

### Host Command、Query 与 SSE 契约

全部写操作均走统一幂等 `Command`（带客户端 `commandId` 与收据恢复机制）：

| 分组 | Commands（写操作） | Queries（读操作） | SSE 增量事件 |
| --- | --- | --- | --- |
| **Source** | `knowledge.source.mount`、`knowledge.source.update`、`knowledge.source.unmount`、`knowledge.source.promote`、`knowledge.source.reindex`、`knowledge.history.rollback` | `GET /api/knowledge/sources`、`GET /api/knowledge/search`、`GET /api/knowledge/sources/:id/history`、`GET /api/knowledge/sources/:id/promote-preview` | `knowledge.source.upserted`、`knowledge.source.removed`、`doc.index.updated` |
| **Spec** | `spec.change.create`、`spec.change.updateStatus`、`spec.change.upgradeMode`、`spec.doc.save`、`spec.comment.add`、`spec.comment.reply`、`spec.comment.resolve`、`spec.reviseWithAgent`、`spec.task.toggle`、`spec.task.dispatch`、`spec.change.archive` | `GET /api/spec/sources/:id/tree`、`GET /api/spec/changes/:id`、`GET /api/spec/sources/:id/doc`、`GET /api/spec/changes/:id/validate`、`GET /api/spec/changes/:id/archive-preview`、`GET /api/spec/comments` | `spec.change.upserted`、`spec.change.removed`、`spec.comment.upserted`、`spec.task.upserted` |

---

## CLI 命令族与按需注入 Skill

延续 [skill-cli-system.md](skill-cli-system.md) 与 [apps/cli](../../../apps/cli) 的架构：全部 CLI 命令经 `@ramulus/client` 访问 Host（零裸 `fetch`），统一注册到声明式 `CommandRegistry`，支持 `--json` 统一信封、遵守 Pinned Agent Mode 与退出码 `0–6`，并接入**引导优先的环境注入体系**（每个 Agent 自动获得携带实时 `activeSpecChangeCount` 事实的紧凑 L0 引导与 `O(1)` 零安装 `ramulus-env` 发现能力；专属 Spec 修订会话再叠加 `guidanceScenario: "spec"` 与 `spec` `scopeFence` 硬围栏）。

- **会话上下文环境变量**：Host 在派发 Spec 协作 Agent 时注入 `RAMULUS_SPEC_SOURCE_ID` 与 `RAMULUS_SPEC_CHANGE_ID`，Agent 调用子命令时可省略重复 ID 参数。
- **操作员 vs Agent 权限边界**：`mount`、`unmount`、`promote`、`rollback`、`archive` 等高影响命令在 Pinned Agent Mode 下默认拒绝（退出码 `3`），仅允许人类操作员通过 CLI / Workbench 执行。

### `ramulus spec` 命令族（`apps/cli/src/commands/spec.ts`）

- **来源与版本**：`sources`、`mount`、`unmount`、`promote`、`history <source-id>`、`rollback <source-id> <commit>`
- **浏览与检索**：`list [--source <id>] [--seg changes|specs|archive]`、`show <change-or-path> [--section <slug>]`、`search <query> [--source <id>]`
- **创建与编辑**：`create <title-or-slug> [--mode generic|quick|structured] [--source <id>]`、`save <path> --file|- [--expected-digest <sha>]`、`status <change-id> [--set <state>]`、`upgrade <change-id>`、`validate <change-id>`
- **批注与修订**：`comments <change-or-path> [--open]`、`comment add`、`comment reply <thread-id>`、`comment resolve <thread-id>`、`revise <change-id>`
- **任务与归档**：`task check <change-id> <task-key> [--done|--undone]`、`task dispatch <change-id>`、`archive-preview <change-id>`、`archive <change-id>`

### 内置 Skill、H3 主题与 Profile 联动

- **`ramulus-spec` Skill（`builtins/skills/ramulus-spec/`）**：通过 Host 私有 `RAMULUS_SKILLS_DIR` 下的 `ramulus-env` 始终按需可见；专属 Spec 行内批注修订会话额外注入 `guidanceScenario: "spec"` 并附带 Planning Boundary（`allowCodeWrite: false`）硬围栏。
- **H3 主题文档（`builtins/topics/spec.md`）**：驱动 `ramulus help spec`，供 L3 按需自省查阅。
- **内置 Profile（`researcher`）**：代码只读 + 在规划边界内受 `spec` 围栏约束的 Spec 起草与修订（`nativeSubagentEligible: true`）。

---

## Workbench UI/UX 与三端响应式设计

界面严格遵循 [DESIGN.zh-CN.md](../../../DESIGN.zh-CN.md) 的温和同心圆几何、四层半透明材质体系、六套主题自适应与交互表面匹配原则。

### 引导向导与交互表面选型

| 流程 | 交互表面 | 设计要点 |
| --- | --- | --- |
| **挂载 / 新建 Spec 来源** | `.dlg.wiz` 多步向导（`WizardOptionCard`） | 第 1 步用可视化卡片选择「项目仓库内」或「全局托管（绑定项目零污染 / 跨项目共享）」；第 2 步选目录或自动识别结构 |
| **批准并派发 Spec 实施** | `.dlg.wiz` 选择向导 | 用 `WizardOptionCard` 选择实施形态（单 Agent + Worktree / Suite 编排 DAG / 填充草稿）与执行器/模型，清晰展示将被注入的 `ContextBundle` 文件引用 |
| **新建单页 / 重命名** | `formDialog` | 保持单字段键盘直达与回车提交 |
| **归档合并 / 发布至项目仓库** | 带 Diff 预览的确认弹层（`.dlg.wiz`） | 清晰展示将写入或修改的目标路径与 Diff，绝不静默写盘 |

### Spec 三栏工作台

- **左侧栏（Sidebar）**：顶部搜索框 + **范围切换胶囊（`全部` / `全局` / `项目`）** + `变更 | 规范 | 归档` 分段控件；树结构分 **「全局 Spec」** 与 **「项目」**（`Project → Repo（Worktree 去重）→ 条目`），每条变更右侧显示紧凑的任务完成进度环与状态圆点。
- **中间主舞台（Tier 2 不透明阅读纸面）**：面包屑、模式徽章（`全局` / `项目` + 工作副本切换器）、状态流转胶囊、视图切换（`阅读 | 源码 | 修订 Diff`），以及明确的主行动按钮（规划态突出「交给 Agent 修订」，审阅通过后突出「批准并实施」）；正文由 [KnowledgeMarkdownView.tsx](../../../packages/workbench-ui/src/destinations/knowledge/KnowledgeMarkdownView.tsx) 渲染，支持划选批注胶囊、源码锚点分屏跳转与任务清单状态联动。
- **右侧 Inspector**：`文件`（文件列表与软校验提示）、`批注`（行内批注线程与一键打包交给 Agent 修订）、`执行`（关联 Agent、Worktree、编排图谱入口与归档历史）。

### 三端响应式与离线体验

- **Desktop（`1440×900`）**：完整三栏协作，并原生支持与 Workbench 标签页自由分屏（左 Spec，右源码或 Agent 对话）。
- **Tablet（`820×1180`）**：遵循互斥单停靠与毛玻璃侧滑抽屉，保持主舞台舒适阅读区与触控友好的划选批注交互。
- **Phone（`390×844`）**：原生 Master–Detail 栈 + 顶部胶囊工具栏 + 可拖拽 `BottomSheet` 承载文件与批注面板，重点优化移动端审阅 Spec Proposal、添加行内批注与一键批准启动远端 Host 实施。
- **弱网与离线**：Client SDK 将最近打开的 Spec 文档与变更状态缓存在本地 IndexedDB；离线或远端 Host 瞬断时仍可顺畅阅读和起草本地批注/编辑草稿，恢复连接后按 `commandId` 与 `expectedDigest` 安全同步。
