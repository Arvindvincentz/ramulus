# Ramulus 内置能力目录

[English](README.md)

所有随产品发布的内置 Skill、Profile、Suite、L3 CLI 离线帮助主题以及编译内嵌原生技能包的唯一权威来源。

```text
builtins/
├── skills/                         # 19 个自包含内置 Skill（16 个通用 `ramulus-env` Skill + 3 个角色隔离的 `ramulus-companion-*` Skill）
├── profiles/                       # 5 个可独立复用的内置角色 Profile（PROFILE.md，与全部 5 种 RoleArchetype 一一对应，覆盖日常与工程任务）
├── suites/                         # 7 个通用协作范式内置编排 Suite（SUITE.md + orchestration.yaml + 引用优先 `requiresProfiles`/`requiresSkills` + 可选本地覆盖/模板）
├── topics/                         # 9 个离线 L3 CLI 帮助主题（`ramulus help <topic>`）
└── native/
    └── ramulus-computer-mcp/       # 由 `ramulus-computer-core` 通过 `include_str!` 编译内嵌的 MCP 技能包
```

## 三层能力包与能力路由模型

Ramulus 将 Agent 能力组织为三层可组合包，并配合 Host 级路由层统一调度（**Skill · Profile · Suite · Capability Routing**）：

1. **Skill（`SKILL.md`）**：单一可复用能力或工作流（附带可选的 `references/*.md` L2 参考指南）。
2. **Profile（`PROFILE.md`）**：可复用的自包含 Agent 角色，定义 `access`（`workspace` | `read-only`）、`archetype`、`category`、`whenToUse`、`starters`、`preferHeterogeneousFrom`、`requiredHostTags`、捆绑 Skill/MCP 以及 `nativeSubagentEligible`。既可在单 Agent 对话中独立使用，也可在多个 Suite 间按引用复用。
3. **Suite（`SUITE.md` + `orchestration.yaml`）**：通用协作范式与团队拓扑，定义 `requiresProfiles`、可选 `requiresSkills`、可选套件私有 `profiles/` 覆盖、`delegationRules`、`worktreePolicy`、`acceptanceGates`、`category`、`whenToUse`、`starters`、可选 `sharedSkills/` 以及只读 `templates/`。导出支持引用优先模式（`manifest.json` 记录 `requiresProfiles` 便于移植）与自包含模式（`--bundle` 内嵌所引用的 Profile 与 Skill）。
4. **能力路由（`LibrarySettings.capabilityRouting`）**：由操作者按 `RoleArchetype` 配置的执行器绑定（以及可选的单 Suite 角色覆盖），运行时由 Host 确定性解析。

### 用户偏好优先原则（零隐式覆盖）

内置 Suite 与内置 Profile **绝不**硬编码 `executor`、`model` 或 `effort`。每份内置 `SUITE.md`、`orchestration.yaml` 与 `PROFILE.md` 均留空 `executor`、`model` 与 `effort`（`null`），确保：

- 单执行器环境（`<= 1` 个就绪执行器）同样可完整使用全部 7 套范式 Suite，并原样保留用户选定的 `executor`、`model`、`effort`、`fast` 与 `authBindingOverride`。
- 多执行器环境可按 `RoleArchetype` 或单 Suite 覆盖路由不同角色，而不会在未经操作者显式设置的情况下擅自覆盖用户的默认模型或思考强度。

### 5 种角色原型（`RoleArchetype`）

| 角色原型 | 定位 | 独立内置 Profile |
| --- | --- | --- |
| **`planner`** | 拆解目标、统筹 DAG/Worktree/跨 Host 协作、校验门禁并汇总交付 | `coordinator`（`workspace`） |
| **`scout`** | 只读调研、代码库/文档/数据/历史分析、方案权衡与规划边界内 Spec 起草修订 | `researcher`（`read-only`） |
| **`builder`** | 边界清晰的功能实现、测试优先排障、界面验收以及本机/对等 Host 构建测试 | `builder`（`workspace`） |
| **`critic`** | 独立代码与文稿评审、事实核查、对抗式风险/安全审计与门禁把关 | `reviewer`（`read-only`） |
| **`chronicler`** | 日常与技术写作、编辑润色、摘要提炼、方案提案与翻译 | `writer`（`workspace`） |

### 4 种 Suite 分类（`SuiteCategory`）

| 分类 | 侧重方向 | 内置范式 Suite |
| --- | --- | --- |
| **`delivery`** | 目标驱动收敛循环、Spec 驱动交付（`ramulus spec`）、并行扇出与分阶段流水线 | `goal-driven`、`spec-driven`、`parallel-fanout`、`pipeline` |
| **`quality`** | 多方案竞争比武（Bakeoff），配合异构评测与人工拍板 | `bakeoff` |
| **`knowledge`** | 多视角并行调研、决策综合与对抗式风险/安全评议会 | `council` |
| **`multi-host`** | 本地开发与对端 Host 远程构建/测试卸载协同 | `cross-host` |

## 7 套通用范式 Suite（`builtins/suites/`）

> **引用优先组合与精简角色拓扑**：全部 7 套内置范式 Suite 严格通过 `requiresProfiles` 组合 5 个独立内置 Profile（每套仅 3–4 个角色、零套件私有角色副本，并按需通过 `requiresSkills` 引用内置 Skill，例如 `spec-driven` 引用 `ramulus-spec`）。

| 分类 | 标识（Slug） | 协作模式 | Worktree 策略 | 入口 Profile | 组合引用的 Profile（`requiresProfiles`） | 关键门禁 / Skill / 模板 |
| --- | --- | --- | --- | --- | --- | --- |
| `delivery` | `goal-driven` | `hub-spoke` | `optional` | `coordinator` *（引用）* | `coordinator`、`researcher`、`builder`、`reviewer` | 配额 `3/5/12`；门禁：`goal-achieved` |
| `delivery` | `spec-driven` | `pipeline-dag` | `parallel-writes-require-worktree` | `coordinator` *（引用）* | `coordinator`、`researcher`、`builder`、`reviewer` | `requiresSkills: [ramulus-spec]`；配额 `3/6/13`；`coordinator -> builder` `defaultGate: human`；门禁：`spec-approved`（`requiredProfile: researcher`，`humanApprovalRequired: true`）、`spec-verified`（`requiredProfile: reviewer`） |
| `delivery` | `parallel-fanout` | `worktree-fanout` | `parallel-writes-require-worktree` | `coordinator` *（引用）* | `coordinator`、`researcher`、`builder`、`reviewer` | 配额 `3/6/12`；门禁：`tracks-delivered`、`review-signoff`；模板：`AGENTS.md` |
| `delivery` | `pipeline` | `pipeline-dag` | `optional` | `coordinator` *（引用）* | `coordinator`、`researcher`、`builder`、`reviewer` | 配额 `2/4/8`；门禁：`verification-passed` |
| `knowledge` | `council` | `council` | `none` | `coordinator` *（引用）* | `coordinator`、`researcher`、`reviewer`、`writer` | 配额 `2/6/10`；`coordinator -> writer` `defaultGate: human`；门禁：`council-verified` |
| `quality` | `bakeoff` | `worktree-fanout` | `parallel-writes-require-worktree` | `coordinator` *（引用）* | `coordinator`、`builder`、`writer`、`reviewer` | 配额 `2/5/8`；门禁：`benchmark-verdict`（`requiredProfile: reviewer`，`humanApprovalRequired: true`） |
| `multi-host` | `cross-host` | `cross-host-hybrid` | `optional` | `coordinator` *（引用）* | `coordinator`、`builder`、`reviewer` | 配额 `2/5/8`；`coordinator -> builder/reviewer` `allowedScopes: [cross-host, ...]`；门禁：`remote-verification-reported` |

## 5 个独立内置 Profile（`builtins/profiles/`）

每个内置 Profile 均附带 `category`、`whenToUse` 与可点击的 `starters`，与 5 种 `RoleArchetype` 一一对应，可直接用于日常知识工作与软件工程的单 Agent 对话，也可跨 Suite 复用或以 Git/目录包形式分发。

| 标识（Slug） | `archetype` | `access` | `category` | 路由 / 标签约束 | 角色定位 |
| --- | --- | --- | --- | --- | --- |
| `coordinator` | `planner` | `workspace` | `delivery` | — | 通用团队负责人：拆解目标、跨工作树与对等 Host 委派任务、核查报告与门禁 |
| `researcher` | `scout` | `read-only` | `knowledge` | — | 只读调研、分析与规划者：代码库、文档、数据、权衡计划与规划边界内 Spec 修订 |
| `builder` | `builder` | `workspace` | `delivery` | — | 聚焦构建与执行者：功能实现、测试优先排障、界面验收以及本机/对等 Host 测试构建 |
| `reviewer` | `critic` | `read-only` | `quality` | `preferHeterogeneousFrom: [builder, writer]` | 独立审查与审计员：审查 diff、测试、安全与架构风险边界、文稿与事实出处 |
| `writer` | `chronicler` | `workspace` | `knowledge` | — | 写作者与编辑：起草、润色、总结并翻译文章、技术文档、备忘录、邮件与提案 |

## 19 个内置 Skill（`builtins/skills/`）

### 16 个通用 `ramulus-env` 系统 Skill

启用的通用 Skill 自动暂存到私有 `<skillsRoot>/ramulus-env/.skills/` 目录，支持原生发现的执行器逐项加载。

- `ramulus-browser`（`browser`）：内置浏览器审查、导航、DOM/控制台/网络读取与页面捕获
- `ramulus-computer`（`computer`）：优先后台操作已有窗口、无障碍树审查、批量 GUI 操作、QuickJS 脚本、等待、人工接管与 MP4 录屏，macOS 可指定 HiDPI 屏幕或窗口，最高请求 120 FPS
- `ramulus-computer-live`（按可用性提供）在用户明确要求时进行实时引导和协作。
- `ramulus-video-studio` 供用户明确要求的视频剪辑、字幕、教程制作和导出使用。普通开发任务、截图和单纯录屏无需调用。剪辑请求不授权新录制。
- `ramulus-core`（`core`）：身份自查、`context --json`、CLI 自省、规范退出码与退出码 6 回执恢复
- `ramulus-genui`（`genui`）：遵循 Ramulus 主题系统的交互式内联 HTML 卡片（`::genui{...}`）
- `ramulus-help`（`help`）：只读产品概念指南（工作模型、原生能力与 Ramulus 能力边界、多 Host）
- `ramulus-history`（`orchestration`）：只读搜索与查阅历史 Ramulus Agent 对话
- `ramulus-library`（`library`）：查阅、校验、导出与导入 Skill、Profile、Suite 及能力库条目
- `ramulus-native-cli`（`core`）按任务选择 GitHub、Android 和 Xcode 工具，说明如何使用可选的第三方工具 AXe 操作模拟器，并引导用户配置。
- `ramulus-orchestration`（`orchestration`）：递归委派、任务 DAG、引用优先 `ContextBundle`、图谱查询、报告与 SSE 等待
- `ramulus-plans`（`plans`）：查阅、触发与审阅周期/一次性计划及运行日志
- `ramulus-settings`（`core`）查看或调整工作台外观、编辑偏好和 Agent 会话设置。
- `ramulus-spec`（`spec`）：查阅、起草、在规划边界内修订、校验与追踪 Spec 和 Change
- `ramulus-workspace-ops`（`workspace-ops`）：工作区文件与变更查看、目录派发以及带 SSE 等待的 Host 托管终端
- `ramulus-worktree`（`worktree`）：Worktree 拓扑发现、无副作用冲突预览与原子创建/合并/对账

### 3 个角色隔离的 Companion Skill

不会暴露给非 Companion 会话，仅按当前激活的 `CompanionTurnRole` 精确挂载：

- `ramulus-companion-main`（`companion`）：双平面发布、进度与里程碑汇报、后台工作器、跨 Companion 委派与记忆门控
- `ramulus-companion-worker`（`companion`）：异步工作器执行与 `scratch/<task>/<worker>/` 写入隔离
- `ramulus-companion-delegate`（`companion`）：隔离的跨 Companion 委派执行与结构化委派回报

## 新增 Ramulus 能力（两步贡献契约）

支持原生发现的执行器逐项展示启用的通用 Skill。模型按任务直接读取完整指南和引用，`ramulus-env` 提供备用索引。每项简短描述都会占用上下文。用户 Library 的同名 Skill 优先，可选的 `ramulus-skills` 路由独立运行。 内置指南无需安装，不改动用户主目录或仓库。

向 Agent 开放新的 Ramulus 能力或工作流只需两步：

1. **在 `builtins/skills/<feature>/SKILL.md` 编写自包含 Skill**（可附带 `references/*.md` L2 参考文档），提供清晰的触发 `description` 与精确 CLI/API 契约，并通过 `@ramulus/profile` 校验。
2. **仅当该能力拥有独立 UI 入口时，在 `packages/profile/src/resolver.ts` 补充 2–3 行场景引导**（并在 Host 启动入口传入 `guidanceScenario` 与 `envContext`）。

切勿仅仅为了让 Agent 感知某个内置功能而引入能力隐藏开关、`ELEVATED_CAPS` 闸门或要求用户手动安装 Skill。

## 加载与打包

- **运行时加载器**：`@ramulus/profile`（`ProfileCatalog` 与 `topics.ts`）按 `RAMULUS_BUILTINS_DIR` 环境变量覆盖 → 打包应用同级/父级目录（`Contents/Resources/builtins`）→ 仓库根目录（`builtins/`）顺序解析。
- **桌面端与 CLI 打包**：`apps/desktop/scripts/bundle-computer.ts` 将 `skills/`、`profiles/`、`suites/` 与 `topics/` 同步至 `Contents/Resources/builtins/`，与打包后的 `host/main.mjs` 和 `cli/main.mjs` 并列存放。
- **Rust 原生驱动**：`native/computer/crates/ramulus-computer-core/src/mcp_skills.rs` 在编译期通过 `include_str!` 嵌入 `native/ramulus-computer-mcp/{SKILL,README}.md`。
- **自动化校验**：`skills/`、`profiles/` 与 `suites/` 下的每个能力包均受 `@ramulus/profile` 单测（`validatePackageDirectory`）检验，确保 YAML frontmatter、`sha256` 内容摘要、L1/L2 token 预算、全部 5 个 Profile 与 7 套范式 Suite 零告警/零错误（含零硬编码 `executor`/`model`/`effort`），以及零可执行脚本与符号链接。

> 注：面向本仓库自身开发的 Agent 技能按外部编码 Agent 约定单独存放于 `.agents/skills/`（并软链至 `.claude/skills/`），不随 Ramulus 产品能力目录分发。

[Skill + CLI 架构](../docs/zh-CN/architecture/skill-cli-system.md) · [源码组织](../docs/zh-CN/architecture/source-organization.md)
