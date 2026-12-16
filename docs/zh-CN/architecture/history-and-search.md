# 历史与全链路搜索架构设计

[English](../../en/architecture/history-and-search.md) · [文档](../index.md) · [架构](../../../ARCHITECTURE.zh-CN.md) · [产品设计](../../../DESIGN.zh-CN.md) · [对话分叉与复制上下文](fork-and-context-carry.md)

本文档定义 Ramulus 覆盖 Host SQLite 存储、Client SDK、多 Host 联邦、共享 Workbench 界面与 CLI 的纯 Ramulus **历史与全链路搜索**架构。

该架构以一套精简、低开销的检索与索引内核承接四个核心目标：

1. **纯净的 Ramulus 历史中枢**：在桌面、平板、手机三端以统一会话流，浏览、实时分面筛选（时间、项目、工作区、分支、执行器、Host）与全文检索 **Ramulus 全量会话（活跃 + 已归档）**——**彻底取消后台扫描外部 Agent CLI 目录**（如 `~/.claude`、`~/.codex`、`~/.pi` 等）。
2. **真·只读不启进程**：浏览、筛选、搜索与预览历史严格基于 Host SQLite（`agents`、`turns`、`items`、`conv_fts_docs`、`conv_fts`、`conv_fts_aux`），绝不派生外部 Agent 子进程，绝不碰外部目录，也不在 SQLite 中囤积重复的外部 CLI 日志缓存。
3. **一套 Host FTS5 内核驱动四大入口**：同一套基于双层无内容 SQLite FTS5 `trigram` 与混合排序的检索引擎，同时服务 **History 目的地**、**会话内全量查找（`⌘F`）**、**命令面板（`⌘K`）** 与 **CLI（`ramulus history` / `ramulus agent search`）**。
4. **检索到行动的闭环与严格权限边界**：命中片段支持零副作用只读预览、精准定位轮次以及一键复用（在工作台打开、恢复归档、分叉、复制上下文、导出 Markdown/JSON），全程强制执行最小权限围栏与敏感信息脱敏。外部 CLI 会话仅在用户显式点击按工作区导入时按需发现（`GET /api/workspaces/:id/native-sessions?unimported=1` + `agent.importNativeSession`）。

---

## 一、模块职责边界与架构硬不变量

### 模块职责分工

| 模块 | 职责定位 | 数据真相 | 与 History 的关系 |
| :--- | :--- | :--- | :--- |
| **Workbench 侧栏** | 当前活跃工作的操作树（`Project → Workspace → Agent`） | 活跃 `HostStore` 投影 | 聚焦当下工作；归档后的 Agent 移出主树，在 History 中持续可查可恢复 |
| **History** | 跨时间、跨项目、跨 Host 的会话回忆、全文检索、只读预览与复用 | Host SQLite（`agents`/`turns`/`items`）+ 可重建无内容 FTS5 索引 | 读多写少；所有写操作统一走标准 Host 命令（`agent.archive`、`agent.archiveBatch`、`agent.fork`、`agent.importNativeSession`） |
| **Plans** | 定时自动化定义与 `WorkRun` 调度队列 | `schedules` / `work_runs` | 定时触发产生的 Agent 会话自带 `scheduleId`，在 History 中支持 `has:schedule` 筛选 |
| **Spec** | 结构化工程规范与变更提案 | Markdown 文件 + `doc_fts` | 由 Spec 知识子系统索引与管理 |
| **Browser History** | 内嵌浏览器访问记录 | 本地 `ui-store`（`browserData.history`） | 独立于 Agent 会话历史 |

### 架构硬不变量

1. **零后台外部目录扫描**：History 不再运行任何针对外部 Agent 目录（`~/.claude`、`~/.codex`、`~/.pi` 等）的后台扫描器，也不在 SQLite 中维护 `native_sessions_cache` 或 `native_fts*` 表。外部原生会话仅在用户主动打开工作区导入弹窗时按单个工作区按需查询（`GET /api/workspaces/:id/native-sessions?unimported=1`）。
2. **单向分层与 Host 权威**：索引构建、脱敏、排序与权限校验全部归属 `apps/host`。客户端仅通过 `@ramulus/client` 访问，绝不直接触碰 SQLite。
3. **流式热路径零阻塞**：`Repo.checkpointItem()`（流式中间态刷盘）**绝不写 FTS5**。仅在定稿态 `saveItem()` 与 `saveAgent()` 元数据变更时更新索引；全量重建以每片 200 个 Agent 礼貌让出事件循环。
4. **双层无内容 FTS5（消除冗余正文膨胀）**：`conv_fts`（主倒排表：标题、元数据、用户/助手正文、计划、错误、紧凑 Diff 摘要）与 `conv_fts_aux`（辅倒排表：思考过程与非读/搜工具输出）均采用 `content='', contentless_delete=1, tokenize='trigram'`。完整正文仅在 `items` 事实表存一份，`conv_fts_docs` 仅存轻元数据与 `text_hash`。
5. **最小权限围栏与强制脱敏**：远程 `DeviceGrant` 与 `Ramulus-Agent` 令牌严禁越界读取未授权工作区或超出 `agentVisible` 范围的会话；所有进入 FTS5 索引与搜索片段的文本必须先经过 `sanitizeHistoryText()` 清洗脱敏，杜绝凭证泄露。
6. **衍生索引完全可重建**：`conv_fts_docs`、`conv_fts` 与 `conv_fts_aux` 均为衍生索引，本机操作者可随时通过 `POST /api/history/reindex` 无损重建，不影响事实真相表。

---

## 二、总体架构与包级职责

```mermaid
flowchart TB
    subgraph Sources["Host 事实数据源"]
        DB["Host SQLite\nagents / turns / items / turn_usage / reports"]
    end

    subgraph HostEngine["apps/host 历史与检索引擎"]
        Sanitizer["清洗与脱敏管线\nANSI 剥离 · Data-URI 剔除 · redact()"]
        ConvIdx["ConversationSearchIndexer\nconv_fts_docs + conv_fts + conv_fts_aux (无内容 trigram)"]
        HistSvc["HistoryService\n单表列表/分面 · 双层召回 · 智能零命中回退 · 鉴权"]
    end

    subgraph OnDemand["按工作区显式导入 (无后台扫描)"]
        ImportAPI["GET /api/workspaces/:id/native-sessions?unimported=1\n+ POST /api/commands (agent.importNativeSession)"]
    end

    subgraph Transport["HTTP / SSE 与 Client SDK"]
        API["Host 路由\n/api/history/* · /api/agents/:id/search · aroundTurn"]
        Dir["HostDirectory 多 Host 联邦\n6s 并行扇出 · 多路归并 · 离线 IDB 降级"]
    end

    subgraph Surfaces["四大消费入口"]
        HistUI["History 目的地\n桌面 / 平板 / 手机 · 实时分面 · 只读预览 · 复用动作"]
        InChat["会话内查找 (Cmd+F)\n全会话检索 · aroundTurn 跳转 · 虚拟列表定位 · CSS.highlights"]
        Palette["命令面板 (Cmd+K)\n防抖历史命中 · Shift+Cmd+F 全局直达"]
        CLI["CLI 与内置 Skill\nramulus history · ramulus agent search · ramulus-history"]
    end

    DB -->|"定稿 saveItem / saveAgent"| Sanitizer
    Sanitizer --> ConvIdx
    ImportAPI -->|"用户显式导入"| DB

    DB --> HistSvc
    ConvIdx --> HistSvc
    HistSvc --> API --> Dir

    Dir --> HistUI
    Dir --> InChat
    Dir --> Palette
    API --> CLI
```

### 包级职责分工

| 包 | 核心职责 | 严禁越界 |
| :--- | :--- | :--- |
| **`packages/core`** | Zod 契约与路由常量（`src/history.ts`）、纯函数查询解析器（`branch:`、`file:`、`exec:`、`has:`、`after:` 等）、时间桶计算与高亮区间提取（`src/history-query.ts`）、`agent.archiveBatch` 与幂等 `agent.importNativeSession` 参数（`src/commands.ts`）、`archivedAgentTotal` / `hasNewer` / `newestTurnIndex` / `history.index.updated`（`src/events.ts`）、升级 `AgentSearchHit`（`src/orchestration.ts`）。 | 纯规则与契约，不碰文件系统、SQLite、React |
| **`packages/agents`** | 提供按需 `listNativeSessions` / `readNativeHistory`，仅在用户主动导入外部 CLI 会话至工作区时调用。 | 绝不被 History 后台自动扫描 |
| **`apps/host`** | SQLite `v26` 表结构与迁移（`src/storage/db.ts`、`src/storage/migrations.ts`、`src/storage/repo.ts`）、`src/application/history/`（`indexer.ts`、`list-page.ts`、`service.ts`、`export.ts`）、`src/history-routes.ts`、增强 `/api/agents/:id/conversation`（`aroundTurn`/`afterTurn`）与 `/api/search/agents`、`GET /api/workspaces/:id/native-sessions?unimported=1`、`snapshotAgents(200)` 归档窗口、幂等 `importNativeSession`、单事务 `agent.archiveBatch` 与权限校验（`scope.ts`、`access.ts`）。 | 负责权威存储、鉴权与脱敏，不渲染 UI |
| **`packages/client`** | `HostClient.history`、`listNativeSessions`、`searchConversation`、`agentById`、`conversation(..., { aroundTurn, afterTurn })`、`searchAgents` 归档与正文参数（`src/host-client.ts`）；`HostStore.loadConversationAroundTurn` / `loadNewerTurns` / `returnToLatestTurns` 与 `history:` 缓存失效（`src/store.ts`）；多 Host 扇出与 IDB 离线降级（`src/host-directory.ts`、`src/history-federation.ts`）。 | 仅做类型化传输与本地投影 |
| **`packages/workbench-ui`** | 模块化 `src/destinations/history/`（`HistoryPage.tsx`、`HistorySidebar.tsx`、`HistoryFilterBar.tsx`、`HistoryList.tsx`、`HistoryPreview.tsx`、`QuickHistoryImport.tsx`、`store.ts`、`history.css`）、升级 `Conversation.tsx` + `Thread.tsx`（`ThreadViewHandle.scrollToEntry`、`CSS.highlights`）、升级 `Palette.tsx` 与 `shortcuts.ts`（`conversation-find`、`search-history`）。 | 仅通过 `@ramulus/client` 通信 |
| **`apps/cli`** | `src/commands/history.ts`（`list`、`search`、`show`、`export`、`status`、`reindex`）以及 `src/commands/agents-orchestration.ts` 中升级后的 `ramulus agent search`。 | 通过 `@ramulus/client` 通信，遵守统一 CLI Envelope |
| **`packages/i18n` 与 `builtins/skills`** | 补齐 History、会话内查找与命令面板双语文案；提供只读 `builtins/skills/ramulus-history/SKILL.md`。 | 加载 Skill 不授予任何额外权限 |

---

## 三、统一领域契约、查询语言与混合排序

### 核心契约（`packages/core/src/history.ts`）

- **确定性会话键（`HistorySessionKey`）**：`ramulus:<agentId>`（多 Host 场景下由 `HostDirectory` 施加 Host 作用域）。
- **`HistorySessionSummary`**：包含 `origin`（`"ramulus"`）、`hostId`、`hostName`、可选 `cachedOffline`、项目/工作区/分支/`repoKey` 归属、`agentId`、可选 `nativeRef` 来源标记、`title`、`preview`、`executor`、`model`、`state`、`attention`、`archived`/`archivedAt`/`pinned`、谱系关联（`parentId`、`forkOf`、`forkMode`、`scheduleId`、`coordinationId`、`profile`）、统计（`turnCount`、`inputTokens`、`outputTokens`、`costUsd`）、`modifiedFiles`（最多 16 项，来自提权列 `agents.modified_files`）、`flags`（`HistoryHasFlag[]`）与时间戳。
- **`HistoryMatchSnippet` 与 `HistorySearchHit`**：每条命中包含 `session`、综合 `score`、`matchCount`、`matchedFields` 与最多 4 条 `snippets`。每条片段携带脱敏纯文本 `text`（最长约 240 字符）及由 `extractSnippetWithHighlights()` 计算的精确 UTF-16 `highlights: [start, end][]`（`HighlightRange`），前端纯文本切分渲染 `<mark>`，零 HTML 注入风险。
- **`HistoryFacets` 与 `HistoryHostState`**：`HistorySessionsResponse` 与 `HistorySearchResponse` 均返回实时分面统计（`total`、`byTime`、`byLifecycle`、`byProject`、`byWorkspace`、`byExecutor`、`byHost`）与各 Host 状态（`online` | `offline` | `degraded`、重建状态、`cachedFallbackCount`）。
- **单会话查找、索引状态与导出**：定义 `ConversationSearchResponse`、`HistoryIndexStatus`、`HistoryExportResult` 以及瞬态 SSE 事件 `HistoryIndexStreamEvent`（`type: "history.index.updated"`，`scope: "ramulus"`）。

### 结构化查询解析器（`packages/core/src/history-query.ts`）

`parseHistoryQuery(raw, now, tzOffsetMin)` 将用户输入解析为结构化 AST，并与前端筛选胶囊通过 `formatHistoryQuery()` 双向同步：

| 语法 | 示例 | 语义 |
| :--- | :--- | :--- |
| 空格分隔多词 | `sqlite 锁 超时` | 多词 **`AND`**（必须同时命中所有正向词） |
| 双引号精确短语 | `"outcome_unknown" receipt` | 引号内连续短语匹配并与其他词 `AND` |
| 排除词 | `worktree -merge` | 排除包含该词或短语的记录 |
| 空间 / 项目 / 工作区 | `in:ramulus`、`project:p1`、`ws:api`、`workspace:ws-1` | 按项目或工作区名称/ID 过滤 |
| 分支 | `branch:feat/history` | 按工作区 Git 分支子串过滤 |
| Host | `host:studio` | 按 Host 名称或 ID 过滤 |
| 执行器 / 模型 | `exec:claude`、`by:codex`、`agent:pi`、`model:sonnet` | 按执行器 ID 或模型子串过滤 |
| 生命周期 / 状态 | `is:archived`、`is:active`、`status:failed`、`state:running` | 筛选归档态或运行状态 |
| 文件路径 | `file:storage/repo.ts`、`path:db.ts` | 反查修改或提及该路径的会话（优先命中 `agents.modified_files` 提权列） |
| 内容特征 | `has:diff`、`has:error`、`has:tool`、`has:plan`、`has:attachment`、`has:fork`、`has:report`、`has:schedule` | 按会话内容特征过滤 |
| 时间范围 | `after:7d`、`since:24h`、`after:2026-11-01`、`before:2026-12-01`、`until:2w` | 支持相对时长（`h`/`d`/`w`/`m`）与调用方时区 ISO 日期（`YYYY-MM-DD`） |
| 辅助范围 | `scope:reasoning`、`scope:tools` | 显式纳入或限定思考过程与工具输出 |

容错策略：未闭合引号自动补齐；无法识别的 `key:value`（如 URL 或错误码 `ERR:500`）退化为普通检索词，绝不中断用户输入。

### 智能双层 Trigram + 短词混合召回与排序

SQLite FTS5 `trigram` 对 >= 3 码点的中文、英文、路径、驼峰与下划线代码子串召回极快，但无法覆盖 1–2 字符短词（如 `AI`、`TS`、`锁`）。`HistoryService` 通过三条路径覆盖全部查询：

1. **包含长词（`longTerms.length > 0`）**：将所有 >= 3 码点的正向词安全转义并用 FTS5 `AND` 拼接（`buildFts5MatchExpr`），并采用**主索引优先、有界逆序 `rowid` 召回**（利用 FTS5 原生 `ORDER BY rowid DESC LIMIT` 逆序倒排遍历），保证 `app`、`const`、`return` 等超高频宽词稳定在 10ms 内返回：
   - **Pass 1（`{title meta}`）**：优先召回标题、分支与文件路径命中，防止正文宽词把标题命中挤出候选窗口。
   - **Pass 2（主倒排表 `conv_fts`）**：在有界逆序窗口内召回标题、元数据与主对话正文（`user_message`、`agent_message`、`error`、`plan`、`agent_report` 等），仅关联轻元数据表进行 BM25 精排，零正文冗余回表。
   - **Pass 3（辅倒排表 `conv_fts_aux` —— 智能零命中回退 + 显式开启）**：
     - 当显式传入 `includeReasoning=1` / `includeToolOutput=1`（或 `scope:reasoning` / `scope:tools`）时，Pass 3 与主索引并行合并。
     - 当默认未显式传参时，只要 Pass 1+2 已有命中即**跳过辅索引**（避免长尾噪声与多余扫描）；若主索引返回 **0 命中**，则自动回退检索 `conv_fts_aux`，确保搜生僻报错栈、终端输出或思考关键词无需手动切换开关即可命中。
     - 当显式传入 `includeReasoning=0` / `includeToolOutput=0` 时，即使主索引 0 命中也严格排除对应辅类型。
   - 仅对最终胜出的一页会话批量从 `items` 事实表回水合对应条目的正文用于生成片段与 UTF-16 高亮；多词跨文档交集按最长/最高选择性词优先，并将缩窄后的会话集合下推至后续词的 SQL 查询。
2. **纯短词查询（`longTerms.length === 0 && shortTerms.length > 0`）**：扫描轻量会话元数据表（`agents`），并按时间倒序受控扫描最多 **3,000** 条 `conv_fts_docs`（按需从 `items` 水合正文），标记 `shortQueryFallback: true`（触顶时置 `truncated: true`）向前端诚实提示。
3. **纯结构化筛选（无自由词）**：完全跳过 FTS5，直接走单表 SQLite 聚合与游标分页（`list-page.ts` 中的 `selectHistoryPage`），搭配按数据库维护的 8 项分面 LRU 缓存（任何写操作或跨时间桶边界自动失效）。

**相关性打分与会话聚合**：
- 主倒排表 `conv_fts` 采用 BM25 列权重：`title = 8.0`、`meta = 4.0`、`content = 1.5`；辅倒排表 `conv_fts_aux` 统一乘以权重 `0.6`。
- **精确标题与完整标题短语加权**：标题与检索词完全一致额外 `+3.0`，标题完整包含检索串额外 `+1.5`。
- 命中文档按会话键聚合：
  - `sessionScore = maxItemScore + 0.15 * ln(1 + totalMatchCount) + titleBoost`
  - 当 `sort === "relevance"` 时叠加温和的时间衰减加权，使近期高相关会话微浮在前且不淹没高相关历史会话：
    `finalScore = sessionScore * (1 + 0.25 / (1 + ageDays / 14))`
- 每条会话保留分布在不同轮次的最多 4 条最高分片段，并在应用层对脱敏纯文本计算精确 UTF-16 `highlights`。

---

## 四、SQLite `v26` 存储演进与增量索引（`apps/host`）

`apps/host/src/storage/db.ts` 定义 `SCHEMA_VERSION = 26`（从 `v17+` 按序自动前向迁移，附带 WAL 一致性滚动备份与失败原子回滚）。`v26` 迁移彻底删除遗留的外部原生扫描表（`native_sessions_cache`、`native_fts_docs`、`native_fts`、`native_fts_aux`），将对话索引升级为轻元数据表 `conv_fts_docs` + 无内容双层 `conv_fts` / `conv_fts_aux`，新增 `agents.modified_files` 与 `doc_fts_map`，并将超限历史 `events` 表裁剪至 32 MiB 字节预算。

### `agents` 表提权列与复合索引

`agents` 表在保留 JSON `data` 的同时提权高频历史查询列：

- 提权列：`executor`、`state`、`archived`、`archived_at`、`pinned`、`title`、`native_executor`、`native_id`、`turn_count`、`has_diff`、`has_error`、`modified_files`（由 `saveItem` 增量维护的最多 32 个去重修改文件路径 JSON 数组）、`created_at`、`updated_at`、`last_seq`。
- 复合与部分索引：`agents_workspace`、`agents_archived_state`、`agents_updated_desc`、`agents_archived_updated`、`agents_ws_updated`、`agents_exec_updated`，以及用于 O(log N) 导入去重的部分索引 `agents_native_ref ON agents(native_executor, native_id) WHERE native_id IS NOT NULL`。

### 轻量元数据表 + 无内容双层 FTS5 虚拟表

Ramulus 对话采用**无内容可删除（Contentless-Delete）双层 FTS5** 虚拟表（`content='', contentless_delete=1, tokenize='trigram'`，并启用 `automerge=8`）搭配瘦身元数据表——不在 `conv_fts_docs` 中重复存储任何长正文，并将高噪声辅助内容（`reasoning`、`tool_call` 输出）与主正文倒排表彻底隔离：

- `conv_fts_docs`（`rowid`、`doc_key`、`agent_id` 级联删除、`workspace_id`、`turn_id`、`turn_idx`、`item_id`、`kind`、`field_hint`、`context_label`、`created_at`、`title`、`meta`、`text_hash`、`has_primary`、`has_aux`），配索引 `conv_fts_docs_agent`、`conv_fts_docs_ws_created`、`conv_fts_docs_created`。
- `conv_fts USING fts5(title, meta, content, content='', contentless_delete=1, tokenize='trigram')`。
- `conv_fts_aux USING fts5(aux, content='', contentless_delete=1, tokenize='trigram')`。

无内容可删除 FTS5 在磁盘上直接消除了数百 MB 的冗余正文拷贝，同时完整保留 O(log N) `DELETE FROM <fts> WHERE rowid = ?`、`bm25()`、`{title meta}` 列过滤与原生 `ORDER BY rowid DESC LIMIT` 逆序扫描能力。Host 周期维护按分片事件循环滴答执行有界 FTS5 增量 `merge` 与 `PRAGMA incremental_vacuum`。

### `ConversationSearchIndexer`（`apps/host/src/application/history/indexer.ts`）

- **强制清洗与脱敏（`sanitizeHistoryText`）**：进入 FTS5 前统一剥离 ANSI 转义码（`stripAnsi`）、将超大 base64 data-URI 替换为 `[DATA_URI_OMITTED]`、执行 `@ramulus/agents` `redact()`，并额外清除 PEM 私钥块与常见令牌（`gh*`、`hf_`、`npm_`）。
- **18 种 `Item` 与虚拟 `agent_meta` 提取**：
  - `agent_meta`：将 Agent `title`、工作区名/分支、执行器/模型/Profile 与活跃 `Goal` 写入 `title` + `meta`。
  - `user_message` / `agent_message`（仅在 `streaming === false` 定稿后）：正文限 32 KiB 入 `content`；引用路径与附件名入 `meta`。
  - `tool_call`（`status === "running"` 时跳过）：`title` 入 `title`；`toolKind`、`locations` 与 `diffs` 路径入 `meta`；紧凑 Diff 摘要限 1.5 KiB 入 `content`；仅非 `read`/`search` 工具（或失败工具）的剥离 ANSI 输出按 1.5 KiB 头 + 768 B 尾入 `conv_fts_aux`（跳过整文件读取/检索倾倒，绝不回读溢出大日志文件）。
  - 覆盖 `error`、`agent_report`、`note`、`question`、`cross_question`、`plan`、`delegation`、`worktree_op`、`computer_activity`、`subagent`、`follow_up`（跳过 `withdrawn` 与 `admitted`）、`fork_marker`、`carried_context`（标题与文件入 `title`/`meta`，摘要限 2 KiB 入 `aux` 以免翻倍索引父对话）及定稿态 `reasoning`（限 3 KiB 入 `conv_fts_aux`）；瞬态 `permission_request` 不入历史索引以免在记录中留痕。
- **热路径隔离与后台分片重建**：`Repo.checkpointItem()` 绝不触发索引写入，流式或运行中条目在开启 SQLite `SAVEPOINT` 之前即快速跳过；仅在 `saveItem()` 定稿和 `saveAgent()` 元数据变更时随事务同步增量更新（并通过 `text_hash` 跳过未变更文档的重复写入）。全量 `reindex()` 按每片 200 个 Agent 让出事件循环并广播瞬态 SSE `history.index.updated`；Schema `v26` 升级及损坏自愈均在后台异步触发重建，绝不阻塞 Host 启动。

### 冷启动 `GET /api/snapshot` 归档窗口

`Repo.snapshotAgents(200)` 默认下发**全部未归档 Agent** 与**最近更新的 200 条已归档 Agent**，并附带按权限裁剪后的 `snapshot.archivedAgentTotal`。超出 200 条窗口的更早归档会话依然可随时打开：客户端通过 `GET /api/agents/:id` 或 `GET /api/agents/:id/conversation`（对已归档会话或 `includeAgent=1` 自动附带 `agent` 摘要）按需水合。

---

## 五、按需手动导入本地外部 CLI 会话

外部 CLI 会话（Claude Code、Codex、Pi、Antigravity、Grok Build 及 ACP 执行器）**绝不在后台扫描**，也不会落盘到 History 的 SQLite 缓存表。当用户从 History 目的地（顶部筛选栏、来源菜单、空态引导）或新建对话历史弹窗显式打开**导入本地会话**时：

- **磁盘优先快速发现与单适配器超时收敛**：`GET /api/workspaces/:id/native-sessions?scope=workspace|all&unimported=1&refresh=1` 对磁盘可读执行器（`claude`、`codex`、`pi`、`grok`、`agy`）零子进程直读，对较慢的 ACP 子进程适配器强制施加基于 `AbortController` 的单适配器超时上限（多适配器聚合 `3.5s`，显式指定单执行器 `10s`），按 `(workspaceId, scope, executor, profileId, limit)` 短时内存缓存，并在 `unimported=1` 时自动过滤已绑定至 `agents` 或 `agent_native_sessions` 的会话。跨目录 `scope=all` 仅限本机操作者与全量范围 `DeviceGrant` 调用（受限授权与 `Ramulus-Agent` 令牌返回 `403`）。
- **手动输入 Session ID 导入**：支持切换至**手动输入 ID** 模式，直接指定执行器、原生会话 ID 以及可选标题与原始工作目录（`sourceCwd`）导入任意本地外部会话。
- **幂等 `agent.importNativeSession`**：支持可选参数 `restoreIfArchived`（默认 `true`）与 `sourceCwd`，按 `(workspaceId, executor, nativeId)` 去重：
  - 目标工作区已有活跃 Agent → 直接返回 `{ agentId, alreadyExisted: "true", restored: "false" }`，绝不重复创建；
  - 已有归档 Agent 且 `restoreIfArchived: true` → 单事务恢复该 Agent 及归档祖先并返回 `{ agentId, alreadyExisted: "true", restored: "true" }`；
  - 已有归档 Agent 且 `restoreIfArchived: false` → 直接返回 `{ agentId, alreadyExisted: "true", restored: "false" }`。
- 导入完成后即成为一等 Ramulus Agent，并自动纳入 `conv_fts` / `conv_fts_aux` 全文索引。

---

## 六、Host 接口、命令、Client SDK 与多 Host 联邦

### Host 路由与命令清单

| 接口 / 命令 | 主要参数 | 返回契约 | 说明 |
| :--- | :--- | :--- | :--- |
| `GET /api/history/sessions` | `bucket`、`after`、`before`、`projectId`、`workspaceId`、`branch`、`executor`、`lifecycle`、`state`、`has`、`sort`、`limit`（1–100）、`cursor`、`tzOffsetMin` | `HistorySessionsResponse` | 单表游标分页 Ramulus 会话列表 + 实时 `facets` 与 `hostStates`（`cache-control: no-store`） |
| `GET /api/history/search` | `q`、同上全部筛选参数、`includeReasoning`、`includeToolOutput` | `HistorySearchResponse` | 双层 FTS5 + 短词检索，返回会话聚合命中、精确 `HighlightRange` 片段与 `facets` |
| `GET /api/history/export` | `key`（`ramulus:<agentId>`）、`format=markdown\|json`、`includeTools`、`includeReasoning`、`download=1` | `HistoryExportResult`（JSON）或附件下载流（`download=1`） | 导出脱敏后的 Markdown 或 JSON 对话记录 |
| `GET /api/history/status` | — | `HistoryIndexStatus` | 查询 Ramulus 索引会话/文档数、重建状态、时间戳与最近错误 |
| `POST /api/history/reindex` | `{ target?: "all" \| "ramulus" }` | `{ started, status }` | 仅本机操作者可用；分片重建衍生 `conv_fts*` 索引 |
| `GET /api/agents/:id/search` | `q`、`scope=all\|messages\|tools\|errors\|reasoning`、`limit` | `ConversationSearchResponse` | 单会话全量历史查找（突破客户端分页上限） |
| `GET /api/agents/:id` | — | `Agent` | 按需水合超出冷启动 200 条窗口的已归档 Agent |
| `GET /api/agents/:id/conversation` | `beforeTurn`、`limit`、`sinceSeq`、**`aroundTurn`**、**`afterTurn`**、`includeAgent` | `Conversation`（含 `hasNewer`、`newestTurnIndex`、可选 `agent`） | 双向窗口加载，支持从搜索或 `⌘F` 精准跳入长对话任意中间轮次 |
| `GET /api/search/agents` | `q`、`workspaceId`、`projectId`、`state`、`attention`、`executor`、**`includeArchived`**、**`includeMessages`**、`limit` | `AgentSearchHit[]` | 底层接入 `HistoryService` FTS5，支持归档会话与 `matchedIn: "message"` |
| `GET /api/workspaces/:id/native-sessions` | `scope`（`workspace`\|`all`）、`executor`、`profileId`、`limit`、`unimported`、`refresh` | `NativeSessionSummary[]` | 显式按需、磁盘优先且带单适配器超时保护的外部 CLI 会话发现（`scope=all` 仅限本机操作者/全量授权） |
| `POST /api/commands`（`agent.archiveBatch`） | `{ agentIds: Id[] (1–200), archived: boolean }` | `Receipt`（含 `succeededIds`、`blocked`、`succeededCount`、`blockedCount`、`affectedCount`、`affectedIds`） | 单事务批量归档/恢复，逐条校验 `getAgentArchiveBlocker` 与归档工作区/祖先规则 |
| `POST /api/commands`（`agent.importNativeSession`） | `{ workspaceId, nativeRef, title?, permissionMode?, restoreIfArchived?, sourceCwd? }` | `Receipt`（含 `agentId`、`alreadyExisted`、`restored`） | 按 `(workspaceId, executor, nativeId)` 幂等导入外部 CLI 会话 |

### 多 Host 联邦检索与双向轮次跳转

```mermaid
sequenceDiagram
    participant UI as "Workbench 界面"
    participant Dir as "HostDirectory (packages/client)"
    participant H1 as "本地 / 在线 Host"
    participant H2 as "离线 / 超时 Host"
    participant IDB as "客户端 IndexedDB 缓存"

    UI->>Dir: "history.search(q, filters)"
    par "并行扇出 (单 Host 6s 超时)"
        Dir->>H1: "GET /api/history/search?q=..."
        H1-->>Dir: "HistorySearchResponse (online)"
    and "离线或超时 Host"
        Dir--xH2: "已断开 / 超过 6s 超时"
        Dir->>IDB: "offlineFallbackSearch() (最多扫描 40 条缓存对话)"
        IDB-->>Dir: "离线缓存命中 (cachedOffline: true)"
    end
    Dir-->>UI: "多路归并命中 + CompositeProject 分面 + 诚实 hostStates"

    UI->>Dir: "loadConversationAroundTurn(agentId, targetTurnIndex)"
    Dir->>H1: "GET /api/agents/:id/conversation?aroundTurn=N&limit=30&maxBytes=3145728"
    H1-->>Dir: "中间窗口页 (hasNewer: true, newestTurnIndex)"
    Note over Dir,IDB: "浏览历史时保留最近回合的缓存"
    UI->>Dir: "loadNewerTurns(agentId) / returnToLatestTurns(agentId)"
    Dir->>H1: "GET /api/agents/:id/conversation?afterTurn=M 或尾部最新页"
    H1-->>Dir: "恢复尾部实时流 (hasNewer: false)"
```

- **声明式缓存失效（`packages/client/src/store.ts`）**：`HostStore` 收到 `agent.upserted`、`workspace.upserted` 或瞬态 SSE `history.index.updated` 时，自动按前缀失效 `ResourceCache` 中的 `history:` 键。
- **诚实离线降级（`packages/client/src/history-federation.ts`）**：离线或超过 `HOST_HISTORY_FANOUT_TIMEOUT_MS = 6_000` 超时的 Host 绝不被静默隐藏，会在 `hostStates` 中如实标注 `offline` 或 `degraded`，并从客户端 IndexedDB 降级检索最多 40 条缓存对话（标记 `cachedOffline: true`）。

---

## 七、权限边界矩阵

所有 History 路由严格沿用 `apps/host/src/connections/scope.ts` 与 `apps/host/src/application/agents/access.ts` 的授权模型：

| 接口 / 操作 | 本机操作者（`Ramulus-Host`） | 远程设备（`DeviceGrant` / `Ramulus-Device`） | Agent 令牌（`Ramulus-Agent`） |
| :--- | :--- | :--- | :--- |
| `GET /api/history/sessions` 与 `/search` | 全部 Ramulus 会话 | 需要 `read`；严格按授权工作区过滤 | 严格限定在 `agentVisible` 的 Ramulus 会话 |
| `GET /api/agents/:id/search`、`/api/agents/:id`、`aroundTurn` | 允许 | 需要 `read` 且所属工作区可见 | 需要 `agentVisible` |
| `GET /api/history/export` | 允许 | 需要 `read` 且目标 Agent 在授权范围内 | 仅允许导出 `agentVisible` 的 Ramulus 会话 |
| `GET /api/history/status` | 允许 | 需要 `read` | **严格拒绝（`403`）** |
| `POST /api/history/reindex` | 允许 | **严格拒绝（`403`）**——仅限本机运维 | **严格拒绝（`403`）** |
| `agent.archiveBatch` | 允许 | 需要 `operate` 且全部目标 Agent 可见 | 遵循既有 `agent.archive` 权限规则 |

---

## 八、工作台入口、CLI 与内置 Skill

### 四大集成入口

1. **History 目的地（`packages/workbench-ui/src/destinations/history/`）与新建对话历史弹窗**：
   - 拆分为 `HistorySidebar`（胶囊搜索框与语法提示气泡、本地最近搜索、时间/项目/工作区/执行器四维实时分面、Host 来源、刷新与本机重建搜索索引 / 导入本地会话操作）、`HistoryFilterBar`（双向筛选胶囊、已归档/含 Diff/含错误/包含工具输出与思考开关、**导入本地会话**入口、排序与批量模式切换）、`HistoryList`（带 `<mark>` 命中片段跳转的会话卡片流、离线与重建提示横幅、批量归档/恢复工具条）、`HistoryPreview`（无 Composer、零唤醒的只读预览面板）、`WorkspaceHistoryDialog`（新建对话栏直接复用 `history.sessions` / `history.search` 的毫秒级工作区/项目历史选择器，支持当前工作区/整个项目与活跃/已归档筛选、键盘导航及一键前往完整历史页）以及 `QuickHistoryImport`（支持单工作区/本机全部目录发现、执行器筛选与手动输入 Session ID 的本地会话导入器）。
   - 三端响应式适配：桌面端（`wide >= 1040`）双栏列表 + 预览；平板端（`720–1039`）侧滑预览面板；手机端（`< 720`）底部 `BottomSheet` 筛选 + Master–Detail 详情页。
   - 还没有会话时，支持导入的设备会在主区显示 **导入本地会话**。搜索无结果时可以 **清除筛选**。手机上点搜索框旁的筛选按钮，即可在底部面板中选择分组和 Host 来源。
   - 完整复用闭环：在工作台打开并跳到命中轮次、恢复归档、分叉、复制上下文与导出 Markdown/JSON。
2. **会话内全量查找（`⌘F`，`Conversation.tsx` + `Thread.tsx`）**：
   - 在 `packages/workbench-ui/src/state/shortcuts.ts` 正式注册为 `conversation-find`。
   - 全部轮次已在内存时零延迟本地匹配；存在未加载旧轮次（`conv.hasMore`）时调用 `GET /api/agents/:id/search` 展示全会话真实总命中数。
   - 通过 `ThreadViewHandle.scrollToEntry` 修复虚拟列表跳转，跳往未加载轮次时调用 `loadConversationAroundTurn` 并显示“回到最新”胶囊；支持范围筛选（`all` / `messages` / `tools` / `errors` / `reasoning`）、自动展开包含命中的折叠块，以及基于 CSS Custom Highlight API（`ramulus-find` / `ramulus-find-active`）的词级行内高亮与老环境降级。
3. **命令面板（`⌘K`，`Palette.tsx`）与全局快捷键**：
   - 150ms 防抖异步查询 `api.host.client.history.search()`，在 `⌘K` 中直接展示活跃/归档 Ramulus 会话命中及摘要片段，回车直达对应轮次或只读预览，并支持一键跳转完整 History 搜索。
   - 全局快捷键 `search-history`（默认 `⇧⌘F`，`web-safe` 预设为 `⌥⇧⌘F`）一键进入 History 并聚焦搜索框。
4. **CLI（`apps/cli/src/commands/history.ts`）与内置 Skill（`builtins/skills/ramulus-history/SKILL.md`）**：
   - `ramulus history list | search | show | export | status | reindex` 完整遵循既有 JSON Envelope 与退出码约定（`reindex` 为 `operatorOnly`，在 Pinned Agent Mode 下以退出码 `3` 拒绝）。
   - `ramulus agent search` 支持 `--archived`、`--messages` / `--content`、`--file`、`--after`、`--before`，底层复用同一 FTS5 索引。
   - `builtins/skills/ramulus-history/SKILL.md` 指导 Agent 在自身授权工作区范围内只读检索过往决策、分支与文件变更讨论。
