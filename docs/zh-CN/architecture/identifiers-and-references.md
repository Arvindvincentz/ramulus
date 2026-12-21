# 标识符、引用、指令与协议标记统一体系

[English](../../en/architecture/identifiers-and-references.md) · [文档首页](../index.md) · [架构](../../../ARCHITECTURE.zh-CN.md)

Ramulus 覆盖多个交互界面——工作台对话线程、Companion 对话流、历史记录预览、Spec 文档、多 Agent 编排图、CLI 命令以及跨 Host 深链。Agent 与外部运行时会在 Markdown 正文、汇报与转录中频繁产出实体 ID、原生会话 ID（Native Session ID）、跨界面引用链接、块级指令以及系统/运行时协议标签。

本文档定义跨越 `@ramulus/core`、`@ramulus/client`、`@ramulus/host`、`@ramulus/cli`、`@ramulus/profile` 与 `@ramulus/workbench-ui` 的统一语法契约、解析管线、Store 实时归属规则、UI 胶囊渲染、多出口降级以及教导 AI 规范输出的策略。

## 1. 标识符全集分类

### 1.1 Ramulus 实体 ID 与多 Host 作用域

Host 生成的实体 ID 采用短类型前缀加 12 位小写字母数字后缀（`<prefix>-<id>` 或 `<prefix>_<id>`）。多 Host 客户端投影会用 `<sourceKey>~<encodeURIComponent(rawId)>` 包装远端资源 ID。

| 实体类型 | 常见前缀 / 写法 | 规范 `ramulus://` URI | 默认导航目标 |
| --- | --- | --- | --- |
| Agent 对话 | `a-` | `ramulus://agent/[<hostId>/]<agentId>` | 工作台 `agent:<id>` 标签页 |
| Ramulus 会话 | `ramulus:<agentId>` | `ramulus://session/ramulus/<agentId>[?host=<hostId>]` | 工作台 `agent:<id>` 标签页（或历史预览） |
| 原生会话（Native Session） | `native:[<hostId>:]<exec>:<nativeId>`、`<exec>:<nativeId>`、`custom:<slug>:<nativeId>`、裸 `nativeId` | `ramulus://session/native/<exec>/<encodedNativeId>[?host=<hostId>]` | 已托管时直达关联 Agent/Companion 标签页；否则跳转至 History 按 `nativeId` 检索 |
| Workspace / Worktree | `w-`、`companionfs_*`、`hostfs_*` | `ramulus://workspace/<workspaceId>`（别名 `worktree`） | 打开对应工作区活跃 Agent 或新建草稿 |
| Project | `p-` | `ramulus://project/<projectId>` | 工作台 `project:<id>` 标签页 |
| 协作编排图（Coordination） | `cord-`、`coord-` | `ramulus://coordination/<coordinationId>`（别名 `coord`、`graph`） | 工作台 `graph:<id>` 标签页 |
| 委派任务（Assignment） | `asgn-`、`asg-` | `ramulus://assignment/<assignmentId>`（别名 `asgn`） | 打开承接 Agent 或编排图 |
| 结构化报告（Report） | `rep-` | `ramulus://report/<reportId>[?assignment=<assignmentId>]` | 打开汇报 Agent 或编排图 |
| 跨 Agent 提问 | `xq-` | `ramulus://question/<questionId>` | 打开目标 Agent 或编排图 |
| Worktree 操作 | `wtop-` | `ramulus://worktree-op/<operationId>`（别名 `wtop`） | 打开目标工作区或关联 Agent |
| Companion | `companion-`、`cmsg-`、`cturn-`、`trig-`、`cw-`（或 Companion slug） | `ramulus://companion/[<hostId>/]<companionId>` | Companion 主对话界面 |
| Companion 事项（Matter） | `cm-`（或 Matter slug） | `ramulus://matter/<slugOrId>[?companion=<companionId>]` | Companion 事项视图 |
| Spec 变更 / 文档 | `spc-`、`ks-` | `ramulus://spec/<sourceId>/<relPath>[?change=<changeId>]` | Spec 界面 |
| 计划（Plan / Schedule） | `s-` | `ramulus://plan/<scheduleId>`（别名 `plans`） | Plans 界面 |
| 计划运行（Run） | `r-` | `ramulus://run/<runId>[?plan=<scheduleId>]`（别名 `runs`） | Plans 运行详情 |
| 电脑控制会话 | `cs-` | `ramulus://computer/<sessionId>[?host=<hostId>]` | 工作台 `computer:<id>` 标签页 |
| 浏览器会话（Browser） | `br-` | `ramulus://browser/<sessionId>[?host=<hostId>]` | 工作台 `browser:<id>` 标签页 |
| 终端（Terminal） | `term-` | `ramulus://terminal/<terminalId>[?workspace=<workspaceId>]`（别名 `term`） | 工作台 `term:<id>` 标签页 |
| Library 条目 | `lib-` | *（已分类实体前缀，在 Library 中打开）* | Library 界面 |
| 交付物（Artifact） | `cart-`、`artifact:<name>` | `ramulus://artifact/<nameOrId>`（别名 `artifact:<name>`） | Artifact 预览弹窗 / 文件查看器 |
| 工作区文件 / Diff | 相对路径、`file://`、`vscode://file/...` | `ramulus://file/<workspaceId>/<path>[#L<line>[-L<end>]]`、`ramulus://diff/<workspaceId>[/<path>]` | 分屏文件 / Diff 视图 |
| GenUI 交互视图 | `gen_` | `::genui{id="<id>" title="..."}` | 内联沙箱 GenUI 卡片 |
| Host / 配对 / 分享 | `h-` / Host ID | `ramulus://host/<hostId>`、`ramulus://pair#...`、`ramulus://invite#...`、`ramulus://share#...` | Host 设置 / 配对向导 / 分享收件箱 |

### 1.2 Native Session ID（一等公民身份）

外部 Agent 运行时各自维护原生会话 ID（如 Claude Code / Codex / Antigravity / Grok 的 UUID、`thread_*`、`ses_*`、`pi-rpc-*`，或包含 `:` / `/` 的自定义 ACP 会话 ID）。Ramulus 在 4 处追踪原生会话：

1. **当前托管会话**：`agent.nativeRef` 与 `companion.nativeRef`。
2. **中途切换执行器保留的历史原生会话**：`agent.nativeSessions[]`。
3. **投影出来的原生子 Agent**：`agent.nativeSubagent.nativeId`。
4. **未导入的外部磁盘 / ACP 会话**：Host 侧 `native_sessions_cache`，可通过 `native:<hostId>:<executor>:<nativeId>`、`native:<executor>:<nativeId>`、`<executor>:<nativeId>` 或 `ramulus://session/native/<executor>/<encodedNativeId>` 寻址。

`@ramulus/core` 提供单一权威纯函数 `parseSessionIdentifier`，统一兼容 `custom:<slug>`、含冒号/斜杠的 `nativeId` 以及多 Host `source~encoded` 前缀，由 Host 历史服务、CLI `ramulus history`、Client SDK 和 Workbench UI 共同复用。其内置的 `KNOWN_EXECUTOR_IDS` 集合识别 26 个执行器 ID（`claude`、`codex`、`pi`、`ramulus`、`opencode`、`gemini`、`copilot`、`kiro`、`kimi`、`codebuddy`、`hermes`、`cline`、`grok`、`grok-build`、`qoder`、`goose`、`omp`、`deepseek-harness`、`kilo`、`factory-droid`、`minimax-code`、`devin`、`agy`、`amp`、`auggie`、`qwen-code`），涵盖21 个外部适配器、保留的 `ramulus` ID 及已识别的别名或外部 ID，并可通过 `knownExecutors` 扩展动态注册的执行器。

## 2. 分层解析与渲染管线

```text
原始文本（Agent 回复 / Companion 消息 / 历史预览 / Spec / 上下文包）
  │
  ├─► 1. 协议包装标签扫描（@ramulus/core · 代码围栏免疫）
  │     拆分 Ramulus 与外部运行时注入的 XML / 注释标签：
  │       • hide：纯启动引导噪声
  │       • collapse：有价值的运行时上下文（<carried_context>、<system-reminder>、
  │                   <task-notification>、<teammate-message>、<turn_aborted>、本地命令）
  │       • callout：受保护的人工笔记区块（<!-- ramulus:human:start --> ... <!-- ramulus:human:end -->）
  │
  ├─► 2. 流式防闪烁与块级指令注册表（@ramulus/core + marked）
  │     • 流式输出半截 `::directive{...` 与 `[标签](ramulus://...` 时自动静默稳定不闪烁
  │     • 通用 `::name{k="v"}` 块级指令解析（内建 `::genui{...}`，可扩展）
  │     • 第三方私有标记归一化（如 Codex `\uE200visualize\uE202...\uE201`）
  │
  ├─► 3. 行内引用与实体解析（@ramulus/core + workbench-ui HostStore 索引）
  │     • 显式链接：`[名称](ramulus://...)`、`[交付物](artifact:...)`
  │     • 显式会话键：`ramulus:<agentId>`、`native:[<host>:]<exec>:<id>`、`<knownExec>:<id>`
  │     • 经 Store 校验的裸实体 ID 与裸 Native Session ID
  │       （严格校验是否真实存在于当前 HostStore，确保普通代码与随机 UUID 零误报）
  │
  ├─► 4. 统一胶囊视觉与跨界面路由（@ramulus/workbench-ui）
  │     • 渲染大圆角 `.inline-material` 胶囊芯片，配 16×16 精致 duotone 图标、执行器徽标、
  │       实时语义状态点、悬浮完整信息与一键分屏跳转
  │     • Native Session 三级归属解析：
  │         HostStore 已托管 Agent/Companion → History 原生会话预览 → 静默态兜底徽章（支持复制）
  │
  └─► 5. 单一来源的多出口降级（@ramulus/core）
        剪贴板纯文本、富文本 HTML 导出、TTS 语音播报与 Companion/History 单行预览全部复用同一降级器，
        彻底消除 `::genui`、私有标记或 XML 标签泄漏。
```

## 3. 多场景兼容与零误报边界

- **显式规范链接始终识别**：`[名称](ramulus://...)` 与 `[文件](artifact:...)` 在 `DOMPurify` 中通过白名单钩子安全保留在 `data-ramulus-href` 上（配合可键盘聚焦的 `href="#"`），绝不放行危险可执行协议。
- **裸 ID 严格校验，绝不误伤正文**：
  - 围栏代码块（`` ``` `` / `~~~`）与 `<pre>` 内的任何 ID 与标签均保持原样不改写。
  - 行内 `<code>` 与普通正文中的裸前缀 ID（`a-xxx`、`w-xxx`、`asgn-xxx`、`cord-xxx`、`rep-xxx`、`spc-xxx`、`s-xxx`、`r-xxx`、`cs-xxx`、`br-xxx`、`term-xxx`、`companion-xxx`、`@a-xxx`、`@w-xxx`）以及裸 Native Session ID（如 UUID / `thread_*`），**仅在实时 `HostStore` 索引中确切命中时才升级为可点击胶囊**；未命中时保持原始字面文本。
  - 显式会话键（`ramulus:<id>`、`native:<exec>:<id>`、`native:<host>:<exec>:<id>`、`custom:<slug>:<id>` 及内置已知执行器的 `<knownExecutor>:<id>`）始终按会话引用解析，未命中已托管对话时也呈现带执行器身份与复制能力的静默胶囊，点击可跳转 History 预览。
- **权限边界诚实**：遵循 `ramulus-history` 规则，未导入的 `native:*` 对 Agent Token 仍返回 `403`（退出码 `3`）；人类用户在 Workbench UI 中以操作者身份点击原生会话胶囊时可直接预览或导入。

## 4. 协议包装标签的呈现策略

| 标签 / 标记 | 来源 | 默认 UI 策略 | 纯文本 / 语音 / 预览 |
| --- | --- | --- | --- |
| `<ramulus-library-context>`、`<ramulus-env-reminder>` | Ramulus 降级注入 | `hide`（隐藏） | 剥离 |
| `<environment_context>`、`<permissions instructions>`、`<INSTRUCTIONS>`、`<user_instructions>`、`<collaboration_mode>`、`<local-command-caveat>` | 外部 CLI 启动引导 | `hide`（隐藏） | 剥离 |
| `<carried_context ...>` | Ramulus 分叉 / 切换执行器 | `collapse`（大圆角可展开折叠条） | 保留精简摘要 / 语音剥离 |
| `<system-reminder>`、`<task-notification>`、`<teammate-message>`、`<turn_aborted>` | 外部运行时协议通知 | `collapse`（安静的轮廓折角折叠条） | 保留精简标签或剥离 |
| `<command-name>` / `<command-message>` / `<command-args>` / `<local-command-stdout>` | 原生 CLI 斜杠命令 | `collapse`（紧凑命令折叠条） | 保留命令标签 |
| `<!-- ramulus:human:start[:id] --> ... <!-- ramulus:human:end -->` | 受保护人工批注 | `callout`（受保护人工笔记卡片） | 保留内部正文 |

## 5. 教导 AI 规范输出

遵循 Ramulus 引导优先原则（[Skill + CLI 与递归编排](skill-cli-system.md)）：

- **L0 环境引导保持精炼（严格 默认 350 个估算 token，Companion 主会话为 700 个）**：仅增加一行简明指引，鼓励在面向用户的回复中用标准 Markdown 链接 `[名称](ramulus://...)` 引用 Ramulus 对象。
- **完整规范沉淀在 Skill 参考文档**：新增 `builtins/skills/ramulus-core/references/identifiers-and-links.md`，并在 `ramulus-core`、`ramulus-orchestration`、`ramulus-history` 与 `ramulus-companion-main` 中交叉引用，明确列出所有 `ramulus://` URI、会话键写法及“严禁编造 ID”原则。
- **教导规范与广泛兼容并重**：AI 按规范输出 `[审查子任务](ramulus://agent/a-xxx)` 时可获得最佳语义标题与可移植性；当外部模型或旧消息输出裸 ID、`@a-xxx`、`native:claude:xxx` 或 `artifact:report.pdf` 时，渲染层同样能优雅解析并渲染。

## 6. 包职责划分

| 分层 | 核心文件 | 职责 |
| --- | --- | --- |
| `@ramulus/core` | `src/identifiers.ts` | 内置执行器集合、多 Host 作用域工具、Session ID 统一解析/格式化、实体前缀分类、`ramulus://` URI 解析/格式化、通用 `::directive{...}` 解析、协议标签扫描器及统一多出口降级 |
| `@ramulus/host` | `src/application/history/service.ts` | 复用 `parseSessionIdentifier` 处理历史预览与导出（原生支持 `custom:<slug>`） |
| `@ramulus/cli` | `src/commands/history.ts` | 复用 `parseSessionIdentifier` 与 `formatSessionKey` 处理 `ramulus history` 命令 |
| `@ramulus/profile` 与 `builtins/skills` | `src/resolver.ts`、`builtins/skills/ramulus-core/references/identifiers-and-links.md` | 在 L0 token 预算内教导 AI 输出规范 `ramulus://` 引用 |
| `@ramulus/workbench-ui` | `src/model/ramulus-entities.ts`、`src/model/ramulus-navigation.ts`、`src/markdown.tsx`、`src/workbench/UserMessageContent.tsx`、`src/shell/Palette.tsx`、`src/workbench/Sidebar.tsx`、`src/workbench/EntityIdChip.tsx`、`src/workbench/rich/ProtocolEnvelopeBlock.tsx`、`src/workbench/Right.tsx`、`src/workbench/GraphInspector.tsx`、`src/workbench/CarriedContextCard.tsx`、`src/workbench/OrchestrationCards.tsx`、`src/workbench/preview/DocumentPreview.tsx`、`src/destinations/SpecViews.tsx`、`src/destinations/history/*`、`src/destinations/plans-views.tsx`、`src/companion/CompanionSettingsView.tsx`、`src/workbench/export-chat.ts` | 实时 `HostStore` + History 缓存实体与原生会话索引、执行器品牌化胶囊芯片与右键菜单（打开 / 分屏打开 / 复制 ID / 复制 `ramulus://` 链接）、`⌘K` 与侧栏任意 ID/URI 粘贴直达、用户气泡/文档预览/知识库/编排/Companion/计划全域统一渲染与路由、协议标签折叠卡以及导出/通知/语音干净降级 |
| `@ramulus/desktop` & `@ramulus/mobile` & `@ramulus/relay` | `apps/desktop/src/main/deep-links.ts`、`apps/mobile/src/main.ts`、`apps/relay/src/push-gateway.ts` | 桌面/移动端 OS 级深链与推送网关统一委派 `@ramulus/core` 的 `parseRamulusUri`，覆盖全部 `ramulus://` 实体、原生会话与 `ramulus://plan/` / `ramulus://run/` |
| `@ramulus/cli` | `apps/cli/src/commands/introspection.ts`、`history.ts`、`agents-orchestration.ts` | 新增 `ramulus resolve <id-or-uri> [--offline] [--json]`；`history`、`agent show/context/send/read` 与 `--ref` 均原生兼容 `ramulus://` URI、多 Host 作用域与自定义 ACP 原生会话键 |
