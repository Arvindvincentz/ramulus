# 原生权限、提问、计划与目标

[English](../../en/architecture/native-capabilities.md) · [文档](../index.md) · [Agent 接入](agent-integration.md)

Ramulus 不会在外部 Agent 之上自创权限或计划行为。这些都是 Agent 自己的原生机制，在 Workbench 中呈现，由用户作答。当某个 Agent 对某项能力没有原生机制时，UI 会将其显示为该 Agent 不可用并说明原因；Ramulus 不会模拟它。

## 原则

1. **Agent 提问，用户作答。** 权限请求或提问来自 Agent 的原生协议，在对话中显示为 `approval` 或 `question` 条目，用户的选择通过同一协议发回。没有任何适配器会自动批准。
2. **原生范围，如实标注。** 提供的选项就是 Agent 提供的选项（例如“允许一次”“本次会话内允许”“拒绝”）。标签描述 Agent 真实的作用范围；Ramulus 从不显示 Agent 并不执行的范围。
3. **权限模式映射到原生模式。** 输入框的纯图标权限选择器（只读 / 始终询问 / 自动判断 / 完全访问）选择的是 Agent 自己的模式。Agent 无法表达的选项对该 Agent 禁用，默认权限与偏好记忆也会按原生能力单调向下兼容，不会模拟审批。「设置 › 权限与默认」修改所选 Host 的配置。默认权限、工作区记忆与「完全访问」确认记录由 Host 保存。各客户端读取工作区或 Companion 所属 Host 的策略。定时计划使用「完全访问」时仍需显式确认。
4. **Host 记录，Agent 执行。** Host 保存每个请求、决定、决定人和时间，并负责传达。执行始终在 Agent 内部进行。
5. **挂起的请求不依赖客户端。** 请求在 Host 中等待，直到被回答、被取消或轮次结束，因此任何客户端都可以回答它。

审批卡上的「全开畅行 · 全部项目」经管理员确认后，会在该 Agent 所属的 Host 上应用全开畅行预设。工作台随后从当前会话开始，向确认范围内符合条件的各个 Agent 发送已有的配置命令。如果 CLI 需要在下一轮恢复会话，Host 仍可在本轮代为发送符合条件的单次授权。发送这些答复时，界面不会再次弹出审批卡。问题、MCP 交互确认以及会创建持久规则的选择仍需用户本人处理。

## 各 Agent 的映射

表格描述适配器的对接方式。2026-12-12 在本机探测了 Codex 0.177.1、Claude Code 2.1.341、Pi 1.9.1、OpenCode 2.3.2、Gemini CLI 0.73.0、GitHub Copilot CLI 1.0.125、Cline 3.0.76、Grok Build 1.0.106、Qoder 1.1.110、Goose 1.62.0、Oh My Pi 19.4.11、DeepSeek Harness 0.2.2-rc.5、Devin 3000.17.16、Antigravity 1.5.26、Kiro 3.10.2、Kimi Code 2.8.1、CodeBuddy 2.191.0、Hermes Agent 1.0.2。Kiro 需要登录。握手只能确认协议可达，每项操作仍需以当前运行时和会话的实际支持为准。

| 能力 | Ramulus 内置引擎（`ramulus`） | Codex（`app-server`） | Claude Code（`stream-json`） | ACP Agent（OpenCode、Gemini 等） | Pi（`--mode rpc`） |
| --- | --- | --- | --- | --- | --- |
| 权限请求 | 内置细粒度工具权限策略（`read-only`/`ask`/`auto`/`full`）与 `ApprovalRiskView` | `item/commandExecution/requestApproval`、`item/fileChange/requestApproval`、`item/permissions/requestApproval` | `control_request` `can_use_tool`，配合 `--permission-prompts host` | `session/request_permission`，带 Agent 提供的选项 | 扩展 UI 确认请求 |
| 权限模式 | `read-only`、`ask`、`auto`、`full` | `approval_policy`、`sandbox_mode`（`read-only`、`ask`、`auto`、`full`） | `--permission-mode`（`read-only`、`ask`、`auto`、`full`） | `read-only` 以及实时 ACP `session/set_mode`（`gemini`、`goose`、`qoder`、`devin`、`kimi`、`hermes`，以及 `agy`/`kiro`/`codebuddy` 的 `ask`/`auto` 与实时 `full` 回退，及 `omp`/`cline` 的 `plan` 模式）、实时 ACP `session/set_config_option`（`copilot` `allow_all`、`cline` 布尔 `auto_approve`、`opencode` `mode`）或按档位启动参数/环境变量/会话 `_meta` 并在切换时平滑恢复（`opencode`、`omp`、`deepseek-harness`、`grok` `ask`/`auto`/`full`、`agy`/`kiro`/`codebuddy` `full`） | `read-only`、`auto`（无内置 `ask`/`full` 档位，由自身规则/扩展决定） |
| 向用户提问 | 内置 `ask_user` 工具 | `item/tool/requestUserInput`、`agentMessage.questions` 与 MCP 表单征询 | `AskUserQuestion` 工具与 MCP 表单征询 | 支持时走 ACP `elicitation/create` + `elicitation/complete` 与 `agy` `interaction_` 多选提问 | 扩展 UI 选择/输入/编辑器 |
| 计划 / 待办 | 内置计划输出 | `turn/plan/updated` 与 `item/plan/delta` | `TodoWrite`、已确认的 `TaskCreate`/`TaskUpdate`/`TaskList` 结果与 `ExitPlanMode` | `plan` / `plan_update` / `plan_removed` 会话更新 | — |
| 会话目标 | — | `thread/goal/*` | `/goal` | 以当前会话命令或已核实的网关能力为准，见[会话目标](#会话目标) | 扩展命令和已确认的分支状态 |
| 取消 | `AbortController` | `turn/interrupt` | `control_request` 中断 | `session/cancel` | `abort` |
| 压缩上下文 | 边界安全的非破坏性摘要压缩（支持手动与自动） | `thread/compact/start` | `/compact` | 声明支持时走 `/compact` / `/compress`（`opencode`、`agy`、`copilot`、`devin`、`kimi`、`goose`、`grok`、`hermes` 等） | `compact` |
| 分叉对话 | JSONL 会话复制 | `thread/fork` | `--resume --fork-session` | 支持时使用 `session/fork`（OpenCode、Qoder、Oh My Pi、Antigravity、Kimi Code、Hermes Agent 等）；全部 21 个外部适配器（+ Custom ACP）与上下文携带降级见 [对话分叉与复制上下文](fork-and-context-carry.md) | `clone` / `fork` |
| 多模态附件 | 内联 Data URL / Base64 内容块 | `localImage` 输入块 | `image` 与 PDF `document` 内容块 | 支持时使用 ACP `image` 与 `resource`（`embeddedContext`）内容块 | 图片内容附件 |
| 极速推理档位 | — | `turn/start` 传入 `serviceTier: "fast"` | `fastMode` 标志配置（`supportsFastMode`） | 声明支持时通过独立 `speed` 项（`devin`）、组合 `*-fast` 档位（`opencode`）或 `-fast`/`-highspeed` 兄弟模型折叠接入 | — |
| 原生会话导入 | 本机 JSONL 会话存储 | `thread/list` + `thread/read` | `~/.claude/projects` JSONL 列表 | `session/list` 或按范围读取本地元数据，再通过 `session/load` 加载 | `~/.pi/agent/sessions` 列表 |
| 原生会话标题 | 追加写 JSONL `session_info` + 按需 `generateTitle` + 在线/离线改名 | `thread.name`、`thread/name/updated`、首轮 `thread/sample` + `thread/name/set` | `session_title_changed`、`control_request` `rename_session` 与 `generate_session_title`、尾部 JSONL `custom-title`/`ai-title`/`summary` | `session_info_update`、`session/list` 与受支持版本的 Devin、Cline 原生改名 | `get_state().sessionName`、`set_session_name`、尾部 JSONL `session_info` |
| 子 Agent 可见性 | 原生并行 `spawn_subagent`（`subagent.*` 与隔离子流） | `collabAgentToolCall`、`thread/started`、`subAgentActivity`、子线程实时流与 `thread/read` 回填 | `Agent` / `Task` + `parent_tool_use_id` + `system` `task_*` 前台与后台流 | 全部 18 个内置 ACP Agent（+ Custom ACP）的 `subagent_update`、`subagent_spawned`/`subagent_state_update`、OpenCode `opencode/child-session`、Antigravity 转录追踪（`AgySubagentTracker`）与子 Agent `tool_call` 流 | RPC `parentToolCallId` 与子 Agent 工具流 |

“—”表示未找到原生机制；Workbench 将该能力显示为对该 Agent 不可用。

原生运行时提供相应工具时，适配器就能接收这些事件。具体回合可用的工具取决于 Agent 的配置、模式和模型。

`readOnlyEnforcement` 表示原生限制（`native`）、工具白名单（`tools`）、规划模式（`plan`）或审批兜底（`approval`）。字段缺失时视为未知。审批兜底会拒绝写入、执行命令和无法分类的工具请求，仅能拦截 Agent 提交审批的操作。Host 始终执行自身的只读限制，原生模式冲突时停止当前回合。仅支持自动模式的自定义适配器不能声明只读启动能力。

仅在 MiniMax Code 的版本化 ACP 扩展声明相应方法时，才开放本轮引导与目标状态。排队追问在后续回合执行。支持目标状态不代表能启动自主目标。

## 会话目标

目标属于一个原生会话。原生运行时负责管理目标内容、状态、Token 用量、预算和耗时。计划描述工作步骤。调度任务、编排和自动重试各有独立的生命周期。

| 接入 | 目标入口与原生协议 | 工作台行为 |
| --- | --- | --- |
| Codex | 应用服务器 `thread/goal/*`（`get` / `set` / `clear`）及 `thread/goal/updated` / `cleared` | 完整原生状态、实时计时、用量、预算、行内暂停/继续/清除，以及分屏「编辑目标」实时编辑（`edit` 省略 `status` 以保留暂停状态） |
| Pi | `@schovest/pi-goal` `/goal` 扩展与分支 `goal-state` 记录（`get_entries`） | 投影当前分支已确认状态、实时计时、用量与预算，并通过 Pi RPC 原生执行 `pause`、`resume`（接管续跑回合）、`clear`、`edit` 与 `budget` |
| Grok Build | 内置 `/goal` 与 `_x.ai/session/update` `goal_updated` | 投影原生状态、子代理 Token 累计、回合数与交付物进度说明；原生执行 `pause`、`resume`、`clear` 与 `status` |
| CodeBuddy | 内置 `/goal`、`clientCapabilities._meta["codebuddy.ai"].goalSnapshotReplay` 与 `session_info_update` `_meta["codebuddy.ai/goal*"]` | 投影原生状态、进度、回放摘要与结果；原生执行 `pause`、`resume`、`clear` 与实时目标编辑（`/goal <condition>`） |
| Devin | 内置 `/goal` 与 `_meta["cognition.ai/goal"]` | 运行时上报时投影原生状态与预算；原生执行 `pause`、`resume` 与 `clear` |
| Goose | 内置 `/goal` 与 `/grind` | 保留原生参数及已验证的 `/goal off` / `/grind off` 快捷停止项 |
| Claude Code、Antigravity、OpenCode、Qoder | 内置 `/goal` | 统一收敛至目标输入模式、「已作为目标发送」气泡注脚与原生参数/子命令保留 |
| Hermes Agent | 1.0.2 网关的 `/goal` | 仅在匹配已验证的网关特征或运行时明确支持时提供查询、暂停、继续和清除 |
| GitHub Copilot CLI | `/autopilot` | 统一收敛至目标输入模式与「已通过 `/autopilot` 发送」注脚，保留原生命令与额度单位 |
| Gemini CLI、Kimi Code、Oh My Pi | 本次命令目录中未见目标命令 | 单独处理原生任务和待办 |
| Kiro | 需要登录 | 原生登录后重试 |
| Cline、DeepSeek Harness | 等待期内没有命令公告 | 允许重试并处理后续更新 |
| Ramulus 内置执行器、自定义 ACP | 尚无结构化目标适配 | 按运行时实际声明提供原生命令 |

以上为本地 CLI 探测结果，实际行为以实时会话目录为准。命令发现不能证明实际执行与状态回传。

输入框的 **+** 菜单与命令选择器共用当前目录。选择「会话目标」后，输入框仅编辑目标正文，底栏以细竖线分隔展示克制的「目标」标签。点击标签或按 Esc 可退出并保留正文；目标为空时无法发送。发送后，用户消息气泡只保留干净的目标正文，并在气泡右下方显示安静的「已作为目标发送」（或「已通过 `/autopilot` 发送」/「已通过 `/grind` 发送」）注脚。直接键入命令可查看原生快捷操作并填入参数供确认；清除目标始终需要二次确认。同名的 `goal` 技能仍按技能处理（Pi 可同时暴露 `/skill:goal` 与 `/goal`）。

当结构化目标处于进行中、已暂停或受限状态时，一条同心嵌合的目标托盘无缝叠放在输入框上沿后方，单行展示当前状态、截断的目标正文、实时跳动的耗时计时器以及圆形微按钮（清除、暂停/继续——暂停时高亮圆形播放按钮、以及展开）。按钮严格按运行时实际声明的能力（`NativeGoal.controls` 或 `capabilities.goals`）启用。点击托盘或展开按钮会在右侧分屏打开「编辑目标」标签页（`goal:<agentId>`），提供相对更新时间、撤销与「保存」（`⌘S`/`Ctrl+S`，不支持实时编辑的运行时则呈现只读详情与提示）以及耗时/Token/回合统计；清除目标时分屏标签页自动关闭。目标达成后，输入框托盘自动收起，并在对应完成回合的助手回复底部工具栏内联呈现可点击查看的「✓ 目标已达成 · 用时 N 秒」回执。

Host 只提交一次初始目标，后续变更严格绑定原生会话，在目标完成时记录 `completedTurnId`，并仅接管经授权的原生续跑回合而不重复回显用户消息。适配器在恢复会话时刷新目标，并忽略过期读取结果及其他会话的通知。仅支持命令的接入会在编辑器中突出显示并保留原始命令拼写，绝不根据回复文本推测完成状态。

## 提问

工作台只在适配器声明 `skipPolicy` 时显示“跳过”。跳过整组通过 `agent.answer` 发送 `kind: "question"` 和 `answers: null`。旧 Host 不会声明该能力，也会拒绝此请求。提交空的可选表单仍使用 `{}`。Codex 和保留的内置工具还支持在指定问题标识下使用 `[]` 逐题跳过。遗漏必答题时 Host 会拒绝提交。权限审批和原生撤回的处理方式保持不变。

Host 在提交回答前检查问题标识、选择数量、必填项和有效选项。输入错误时保留问题，多个并发请求分别处理。

Codex 的 `item/tool/requestUserInput` 携带 JSON-RPC 请求标识。即使 `isBlocking` 为假，也要按原请求和问题标识回复。Host 不会在超时后自动选择答案。Codex 可以通过 `serverRequest/resolved` 撤回请求。

支持 `request_user_input_async` 的模型通过 `agentMessage.questions` 发送问题，没有 RPC 请求标识。工作台按顺序展示建议选项，也接受自由输入。回复逐条引用问题并附上答案，在当前回合通过 `turn/steer` 送达，正常结束后通过 `turn/start` 在原线程补答。开始无关的新回合、取消、失败、归档、重置会话或切换执行器都会关闭旧问题。重放的子线程消息只读。旧客户端仍可使用 `agent.answer`，旧 Host 则以普通文本展示这些问题。

Codex 的 RPC 回复保留每道跳过题目的标识，并将对应答案设为空数组。消息回复只包含已回答的问题，全部跳过时关闭卡片，不发送输入也不开启新回合。Claude Code、Pi、MCP 和 ACP 的取消方式见[适配器说明](../../../packages/agents/README.zh-CN.md)。

## 计划

ACP 压缩的进度、明确取消或失败均不会触发成功事件。

来自 Agent 的计划更新渲染为 `plan` 条目。除非 Agent 的协议支持，Ramulus 不会把计划写回 Agent。

## 能力声明

每个适配器在其 `capabilities()` 结果中声明以下能力（见 [Agent 接入](agent-integration.md#适配器契约)）：权限请求类型、权限模式、提问、计划、取消、插话引导（steer）、恢复、分叉、模型目录、模型推理档位、上下文压缩（`compact`）、多模态附件（`attachments`）、极速档位（`fastTier`）、原生会话发现（`nativeSessions`）、原生会话标题与改名回写（`nativeTitles`、`renameNativeSession`）、子 Agent 流式可见性（`subagents`）、原生 `/` 斜杠指令发现（`slashCommands`）、目标状态（`goalState`）、目标控制（`goals`）与原生代码审查（`review`）。工作台根据声明和当前会话目录启用控件。

## 原生会话标题

Ramulus 为 21 个外部适配器与自定义 ACP 保留用户显式指定的标题。原生标题读写能力取决于各运行时。

- **原生标题接收（`session.title`）**：Codex（`thread.name`、启动前缓冲与实时 `thread/name/updated`，以及首轮完成后的 `thread/sample` + `thread/name/set` 原生标题生成并在旧版 CLI 上自动降级）、Claude Code（`system/session_title_changed` 与首轮完成后按需 `generate_session_title`）、Pi（启动与回合后/斜杠指令后的 `get_state().sessionName` 刷新）、ACP 执行器（兼容启动前与回放阶段的 `session_info_update`，将回退型 `<ramulus-library-context>` 后置于用户消息之后，过滤仅含 `_meta`、占位标题、原样首句回显与注入提示词帧，并在声明 `sessionCapabilities.list` 时执行有界多轮重试与无 `cwd` 回退的回合后 `session/list` 同步）以及内置 `@ramulus/engine`（持久化 `session_info` 与首轮按需 `generateTitle`）。`sanitizeNativeTitle()` 与 `titleFromText()` 会统一剥离 Ramulus 与外部运行时注入的提示词封装（`<ramulus-library-context>`、`<ramulus-env-reminder>`、`<carried_context>`、`<interrupted_prior_turns>`、`<environment_context>` 及 L0 环境头），避免前置提示词泄漏进会话标题。Gemini CLI 与 Cline 的 ACP 服务未暴露标题推送或 `session/list`，因此如实声明 `nativeTitles: false`。
- **双向改名回写（`agent.rename` / `/rename`）**：提交时记录 `titleSource: "user"`（防止后续自动/原生标题覆盖用户显式命名），并按协议写回 `thread/name/set`（Codex）、`control_request` `rename_session`（Claude Code）、`set_session_name`（Pi）、`_cognition.ai/session/rename`（Devin 声明 `agentCapabilities._meta["cognition.ai/sessionRename"]` 时）或 `cline history --json update`（Cline 3.0.76 及以上版本）。当支持原生改名的外部会话处于空闲或离线状态时，Host 将 `pendingNativeTitle` 持久化到 SQLite，并在下次恢复会话时自动补写。
- **会话发现与导入**：本地 JSONL 扫描同时读取头部与尾部记录（Claude Code 按 `custom-title` > `ai-title` > `summary` > `agent-name` 优先级、Pi 与 `@ramulus/engine` 的尾部 `session_info`、Codex `session_index.jsonl` 的 `thread_name` 与 v2 `Thread.name`），确保导入和历史检索保留最新原生标题。

## 原生 `/` 指令与代码审查

所有 Agent 执行器均通过 `AgentAdapter.listCommands(cwd, options)`（配合 Host 侧带 TTL 的单飞探测缓存）以及实时会话事件 `commands.updated`（SSE `agent.commands.updated`）暴露原生 `/` 指令与 Skill：

- **Claude Code**：在 `initialize` 响应中读取 `response.commands`（冷探测时使用 `--no-session-persistence` 并禁用 hooks）。
- **Codex**：通过 `skills/list` 发现 Skill（监听 `skills/changed` 刷新），发送时仅从会话可信映射解析结构化 `UserInput.skill` 路径，并通过 `agent.review` 命令接入原生 `review/start`（`delivery: "inline"`）。
- **Pi**：调用 `get_commands` 获取 `extension` / `prompt` / `skill` 指令并保留 `/skill:<slug>` 真实调用文本。
- **全部 18 个内置 ACP 执行器 + Custom ACP**（`opencode`、`gemini`、`grok`、`copilot`、`kiro`、`kimi`、`codebuddy`、`hermes`、`cline`、`omp`、`goose`、`devin`、`qoder`、`deepseek-harness`、`agy`、`kilo`、`factory-droid`、`minimax-code` 与 Custom ACP）：捕获 `available_commands_update`（兼容 `session/new` 响应前提前下发帧）并在支持时清理临时探测会话。
- **内置 `@ramulus/engine`**：合并基于能力门控的 Host 动作与工作区采纳的 Library Skills，并显式注入激活的 Skill 指令。

Host 通过 `GET /api/workspaces/:id/slash-commands` 统一合并会话级 Host 动作（`/compact`、`/review`、`/fork`、`/clear`、`/rename`）、Composer 联动控件（`/model`、`/effort`、`/fast`、`/permissions`）、已采纳的 Library Skills 与原生 Agent 指令，在返回前剥离内部路径字段，且在执行器不具备对应 Host 能力时绝不强行劫持同名原生指令。
