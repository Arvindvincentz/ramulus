# 第一阶段

[English](../../en/product/phase-1.md) · [文档](../index.md) · [概览](overview.md)

第一阶段围绕全部客户端交付三大支柱能力：

1. **原生 Agent 接入** — 21 个内置外部 Agent 适配器（Codex、Claude Code、Pi 与 18 个内置 ACP v1 适配器）以及自定义 ACP Agent 接入，均通过各自原生协议运行，完整支持原生权限、提问、计划、会话标题、斜杠指令与子 Agent 可见性。内置 `ramulus` Agent Harness（`@ramulus/engine`）当前已从产品层面断开，不再对外展示或透出，仅保留在仓库内以备后续考虑。[Agent 接入](../architecture/agent-integration.md) · [原生能力](../architecture/native-capabilities.md)
2. **完整的 Workbench 与执行闭环** — Project、Workspace、多级 Git Worktree、Agent、多 Agent 编排、内嵌 Ramulus Browser、Ramulus Computer 桌面控制、Spec、History、Plans、Library 与 Companion。
3. **全客户端覆盖与一等双语国际化** — Desktop（Electron）、Mobile（Capacitor iOS/Android）、Web/H5（PWA）与 `ramulus` CLI 共享同一套 Host + Client SDK 契约，支持多 Host 配对（局域网、Tailscale、自托管 Relay）及完整的 `zh-CN` / `en` + `"system"` 本地化。[客户端](../architecture/clients.md) · [国际化架构](../engineering/i18n.md)

## 范围

### Host 与契约

- Host 服务（Hono + SQLite，从 Schema `v17` 基线起支持自动顺序前向迁移，当前为 `v25`）：Project、Workspace、Worktree、Agent、对话、事件日志、权限/提问记录、命令回执、History 检索索引、Spec/Knowledge 索引、Plans 调度器、Library、Companion、Browser 协调器与 Computer 协调器。
- HTTP 命令与 SSE 观察；本地访问令牌；设备/浏览器配对；局域网、Tailscale 与自托管 Relay 多 Host 连接；本机 Host 守护进程（`@ramulus/host-service`）。[客户端](../architecture/clients.md)
- Client SDK：类型化命令、SSE 订阅、多 Host `HostDirectory`、IndexedDB 离线投影以及树和对话的读模型。

### Agent

- 适配器：21 个内置外部 Agent 适配器——Codex（`app-server`）、Claude Code（`stream-json`）、Pi（`rpc`）以及 18 个内置 ACP v1 适配器（OpenCode、Gemini CLI、Copilot CLI、Cline、Grok Build、Qoder、Goose、Oh My Pi、DeepSeek Harness、Devin、Antigravity、Kiro、Kimi Code、CodeBuddy、Hermes Agent、Kilo、Factory Droid 和 MiniMax Code）——外加自定义 ACP Agent（含官方 ACP Registry 安装）。*（内置 `@ramulus/engine` Harness 当前已从 Host 装配与所有 UI/CLI 表面断开，仅在仓库内保留以备后续按需重新接入。）*
- 发现：是否安装、版本、登录状态、模型目录、推理档位、原生斜杠指令与原生会话发现/导入。
- 软件管理：检查官方发行版本，按用户确认安装、升级或回滚 Host 受管的可执行文件。外部可执行文件继续由原有安装方式管理。
- 启动、恢复、发送、流式输出、插话引导/排队、取消、分叉/上下文携带、中途切换执行器、压缩上下文、原生代码审查、回答权限请求/提问、计划更新、子 Agent 可见性、原生会话标题与未知轮次处理。

### Workbench

- 侧边栏：Project → Workspace / 多级 Worktree → Agent 树（支持跨 Host `CompositeProject` 聚合）、筛选、状态分段、新建 Agent ⌘T、打开文件夹 ⌘O。
- 创建：多源 Project/Workspace 导入（本地多选、根目录扫描、GitHub 克隆、新建目录）、带执行器选择器的新 Agent 草稿（首次发送前不落库），以及 Worktree 创建与转移。
- 对话：user/prose/think/tools/edit/plan/approval/question/subagent/delegation/worktree_op/report/genui/fail/unknownTurn/live/note 条目、轮次折叠、回执、停止、后续消息队列以及沙箱 GenUI 交互卡片。
- 输入框：编辑器、执行器选择器、原生模型与推理/极速档位选择器、映射到原生模式的四档权限选择器（只读 / 始终询问 / 自动判断 / 完全访问）、`@file` 提及、图片/文件附件、语音听写与 `/` 斜杠指令。
- 标签页：Agent 对话、新 Agent 草稿、上下文检查器（Context Inspector）、文件查看器、Git 差异 / Worktree 差异、终端（xterm.js）、内嵌 Ramulus Browser（`desktop_bridge`、`headless_cdp`、DevTools、Co-Pilot 与远端画布接管——见[浏览器架构](../architecture/browser.md)）、Ramulus Computer 实时窗口与屏幕串流（见[电脑控制体系](../architecture/computer-control.md)）、编排图谱（Coordination Graph）与项目详情。
- 文件查看器：支持源码高亮与查找（CodeMirror）、Markdown 和静态 HTML 阅读视图、CSV/TSV 表格、图片缩放、音视频播放、PDF 翻页、DOCX 文档、XLSX 工作表和 PPTX 幻灯片文字。
- 右侧边栏：「文件」「变更」（支持暂存、取消暂存、丢弃、提交以及 Worktree Sync/Merge/Push & PR 交付）与「Agent 结构 / 谱系」。

### 外壳与目的地

- 可自定义顺序的导航栏（`Workbench`、`Computer`、`History`、`Plans`、`Spec`、`Library`），外加 `Companion` 项与账号/Host 菜单；⌘1–⌘6（支持自定义快捷键）。
- 目的地侧边栏、带路径导航与 Host 徽章的标题栏、后退/前进、侧边栏切换 ⌘B / ⌘L。
- 窗口组：标签页、向右/向下拆分 ⌘D / ⇧⌘D、拖动以重新排序或拆分、关闭窗口组 ⇧⌘W、重新打开已关闭的标签页。
- 命令面板 ⌘K（支持粘贴任意 ID/URI 直达与中英双语语言搜索）与文件模式 ⌘P。
- 四级响应式外壳（`wide`、`medium-dock`、`medium-sheet`、`mobile` Master–Detail 与可拖拽 `BottomSheet`），覆盖桌面（`1440×900`）、平板（`820×1180`）与手机（`390×844`）。
- 六套精选配色（`neutral`、`ramulus`、`paper`、`rose`、`iris`、`slate`）加自定义主题调色工坊（OKLCH 生成器与分享码）、浅色/深色/跟随系统外观、径向 View Transition 以及四层半透明材质。
- 完整设置页面，按分组组织：偏好设置（通用、外观、字体与排版、语音、编辑器与终端、快捷键）、设备与连接（Host 与连接、配对与对等主机）、AI 与能力（账号、Agents、Agent 权限、用量、电脑控制）、系统与维护（系统诊断与数据、系统权限）与关于。
- 全部目的地均已端到端交付：`Workbench`、`Computer`、`History`、`Plans`、`Spec`、`Library`（Instructions、MCP 服务器、Skills、Profiles、Suites、Hooks 与 Native Sync）与 `Companion`。

### 客户端与国际化

- **Desktop（`apps/desktop`）**：挂载同一共享 Workbench 的 Electron 外壳，内置本机 Host 守护进程、系统托盘/菜单栏、快速入口（Quick Entry）、内嵌 `<webview>` 浏览器控制器与原生更新器。
- **Mobile（`apps/mobile`）**：基于 Capacitor 8.6.0 的 iOS/Android 应用外壳，集成原生生物识别、推送、系统分享、触感反馈与相机能力，以及 Computer 移动端手势光标与 Browser 远端画布接管。
- **Web/H5（`apps/web`）**：由 Host 托管的 Vite PWA 构建，支持离线 Service Worker 预缓存（含懒加载语种分块）与浏览器配对。
- **CLI（`apps/cli`）**：经 `@ramulus/client` 运行的 `ramulus` CLI，支持双语人类终端输出、确定性 `--json` 信封、Pinned Agent Mode 与退出码 `0–6`。
- **国际化（`@ramulus/i18n`）**：在 Workbench、Desktop、Mobile、Web/H5、Host 边界与 CLI 全端提供 `zh-CN`、`en` 与 `"system"` 自动协商。[国际化架构](../engineering/i18n.md)

## 第一阶段之外的范围

Ramulus 已公开开源，由多位维护者与社区共同维护。第一阶段描述产品功能范围。公开 npm 包、移动应用商店和托管服务分别按[发版指南](../engineering/releases.md)审核与分发。自托管 Relay 仍属于第一阶段范围。

## 里程碑

| # | 里程碑 | 完成标准 |
| --- | --- | --- |
| M1 | Core schema + Host + Client SDK | 客户端通过 HTTP/SSE 创建 Project/Workspace、恢复命令回执并观察实时状态 |
| M2 | 原生 Agent 适配器 | 全部 21 个内置外部适配器与自定义 ACP 通过协议测试与可选实机检查（内置 `@ramulus/engine` Harness 当前已从产品表面断开） |
| M3 | 响应式 Workbench、目的地与国际化 | 所有目的地、拆分、命令面板、响应式档位与 `zh-CN`/`en` 双语表面通过验收 |
| M4 | 端到端对话、编排、Browser 与 Computer | 真实 Agent 多轮对话、原生权限/提问、Worktree/DAG 编排、Ramulus Browser 与 Ramulus Computer 稳定运行并在 Host 重启后恢复 |
| M5 | Desktop、Mobile、Web/H5、CLI 与多 Host Relay | 同一套 Workbench 与 Host 契约运行在 Electron Desktop、Capacitor Mobile、Web/H5 PWA、`ramulus` CLI 及配对远端 Host 上 |
