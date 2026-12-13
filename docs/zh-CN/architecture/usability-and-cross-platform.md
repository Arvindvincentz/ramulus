# 通用易用性、内置运行时与多端协同改造方案

[English](../../en/architecture/usability-and-cross-platform.md) · [文档](../index.md) · [架构](../../../ARCHITECTURE.zh-CN.md) · [产品设计](../../../DESIGN.zh-CN.md) · [客户端](clients.md) · [Agent 接入](agent-integration.md)

> **发布范围。** 下方 D2 记录离线预装目标。当前安装包内含 uv、uvx 和 ripgrep。在能够随各版本交付对应再分发材料前，Bun 和 Windows 版 MinGit 仍需单独安装。详见[发版说明](../engineering/releases.md)。

本文档汇总对主流桌面 AI 产品（ChatGPT Desktop、Claude Desktop / Cowork、Cherry Studio、LM Studio、Raycast、Perplexity 等）面向一般使用者与多端易用性内置能力的系统调研，并对照 Ramulus 当前代码库逐层审计，形成**本期一次性彻底清零全部痛点**的完整架构设计、改造清单、分波次落地计划与验收门禁。

核心目标有四条：

1. **干净电脑装上即用（零终端依赖）**：建立托管运行时层（Managed Runtime Layer）并修齐全部打包与 `ELECTRON_RUN_AS_NODE` 断链，使非技术用户在没有预装 Node.js、Python、`uv`、`git` 或外部 Agent CLI 的 macOS / Windows / Linux 电脑上，双击安装包即可完整使用内置引擎、MCP、Skills、文档处理、Browser/Computer 界面与 GenUI 渲染。
2. **多端真正开箱即连、可用、可唤醒**：统一 Web / Mobile / Desktop 配对与局域网发现，落地真正的 Capacitor 原生 iOS/Android 工程与 APNs/FCM 后台推送，打通离线发送队列与跨端核心状态连续性，补齐 Windows / Linux 桌面平权与三端正式安装包/自动更新。
3. **内置引擎与文件链路胜任日常知识工作**：让内置 `@ramulus/engine` 从纯编程助手升级为“日常通用 + 编程双模助手”，具备内置联网搜索/网页抓取、完整文档解析（PDF/DOCX/XLSX/PPTX/CSV/音频）、隔离脚本沙箱、非 Git 文件夹一键撤销保护与系统级安全围栏。
4. **降低普通用户心智门槛并清零半成品与细节债**：提供全局快捷键随手入口、桌面托盘常驻、任意消息编辑重发、跨对话 FTS5 全局全文搜索（盘活 History）、人话版权限审批、用量看板、诊断导出，以及全量清理中英文硬编码泄漏。

---

## 一、设计原则与架构不变量

本次改造严格遵守 [ARCHITECTURE.zh-CN.md](../../../ARCHITECTURE.zh-CN.md) 与 [DESIGN.zh-CN.md](../../../DESIGN.zh-CN.md) 的既有边界：

1. **单一 Host 权威与单向依赖**：托管运行时管理、文档抽取、沙箱执行、全局搜索索引、推送注册与撤销快照全部归属 Host 应用层与端口边界；所有端（Desktop / Mobile / Web / CLI）继续只经由 Client SDK 与 Host 通信。
2. **托管优先兜底，不侵入用户全局环境**：内置/按需下载的 `bun`、`uv`、`rg`、`git`、`ffmpeg` 严格隔离在 `<RAMULUS_HOME>/runtimes/` 私有目录下，通过子进程 `PATH` 注入使用，**绝不修改用户的全局 `~/.zshrc`、系统 PATH 或系统级包管理器状态**。
3. **单一支持路径，不留历史兼容包袱**：统一 Web 与 Mobile 配对入口、替换临时 macOS 打包脚本为三端统一构建链、彻底消除占位死页（`History` 实体化、独立 `Extensions` 收敛至 `Library` 并下线、`tab.context` 占位清理），保证每种行为只有一条清晰维护路径。
4. **开发者能力直接可用**：保留工作树（Worktree）、协作套件（Suite）、权限控制、协议、终端、Browser、Computer、Spec 与能力库（Library）等一等入口。
5. **诚实安全与视觉一致**：所有新增引导、配对、环境修复与权限审批均遵循 [DESIGN.zh-CN.md](../../../DESIGN.zh-CN.md#交互载体与引导流规范) 的大圆角、四层通透材质与 `Wizard.tsx` 引导流语法；所有安全边界（沙箱、密钥库、推送脱敏、远程作用域）以真实运行时机制落盘验证。

---

## 二、行业标杆能力对照与 Ramulus 全量痛点总表

### 总体目标架构

```mermaid
flowchart TB
    subgraph Clients["四端客户端 (统一 Client SDK)"]
        D["Desktop (macOS / Win / Linux)\n安装包 · 自动更新 · Tray · 全局浮窗\nDeep Link · 角标 · 一键截屏 · 内置 Chromium"]
        M["Mobile (Capacitor iOS / Android)\n原生工程 · APNs/FCM 推送 · 离线发件箱\n扫码/相机 · 语音输入 · 系统分享 · 生物锁"]
        W["Web / H5 (PWA)\n局域网扫码 · HTTPS 引导 · 提权管理"]
    end

    subgraph Connect["零门槛多端连接层"]
        Pair["二维码与邀请配对"]
        Route["可视化远程路由 (LAN TLS / Tailscale / Relay)"]
        Push["脱敏推送网关 (APNs / FCM)"]
    end

    subgraph Host["Host 权威核心 (apps/host)"]
        RT["Managed Runtime Layer\nbun · uv/uvx · rg · git · ffmpeg\nEnvironment Doctor"]
        Eng["升级版内置 Engine (通用 + 编程双模)\n联网搜索 · 网页抓取 · Python/JS 沙箱\n文档读入 · 图像/语音桥接"]
        Doc["文档与媒体解析管线\nPDF/DOCX/XLSX/PPTX/CSV/Audio\n内容寻址缓存 · 保留扩展名"]
        Safe["安全与容错层\nOS 沙箱 (Seatbelt/bwrap/JobObject)\n非 Git 回合自动 Checkpoint 撤销\nWin DPAPI / macOS Keychain / libsecret"]
        Search["搜索与数据\n对话 items_fts 全局检索 · 用量看板\n导入导出"]
    end

    Clients --> Connect --> Host
    Host --> RT
    Host --> Eng
    Host --> Doc
    Host --> Safe
    Host --> Search
```

### 全量痛点审计矩阵（本期逐项清零）

| 编号 | 痛点领域 | 当前代码库实测问题（含精确路径） | 严重度 | 归属轨道 |
| :-: | :--- | :--- | :-: | :--- |
| **G1** | `ELECTRON_RUN_AS_NODE` 4 处干净机断链 | `apps/host/src/util/cli-shim.ts` 漏设 `ELECTRON_RUN_AS_NODE=1`；`apps/host/src/application/library/mcp-router.ts` 清空环境变量且 `bundle-computer.ts` 漏打 `mcp-code-worker.ts`；`packages/host-service/src/client.ts` Windows 漏查 `.exe`/`PATHEXT`；Electron 不含 `npm` 导致 `packages/agents/src/distribution/npm.ts` 在无系统 `npm` 时直接禁用 `ramulus_managed` | **P0** | 轨道 A |
| **G2** | 缺失内置运行时 (`uv`/`bun`/`rg`/`git`/`ffmpeg`) | `packages/mcp-client/src/stdio.ts`、`apps/host/src/application/library/skills-source.ts`、`apps/host/src/workspace/changes.ts`、`apps/host/src/application/knowledge/git-store.ts` 强依赖系统 PATH 中的 `npx`/`uvx`/`python`/`git`；无 `rg`；无 `.mcpb` 一键扩展包支持；无 Environment Doctor | **P0** | 轨道 A |
| **G3** | HTML/PDF 导出与托管 Browser 渲染未复用 Electron Chromium | 独立渲染与浏览器探测在系统目录查找外部 Chrome/Edge（且缺 Windows `Program Files` 路径），未复用 Desktop 已打包的 Chromium 与托管 Browser 栈（`apps/host/src/browser/`） | **P0** | 轨道 A |
| **G4** | 内置 Engine 仅限编程且丢弃非图片附件 | `packages/engine/src/index.ts` 硬编码 coding agent 提示词、`fileAttachment: false` 直接丢弃所有非图片附件、未向 PATH 注入 `cliShimDir`；`packages/engine/src/tools.ts` 仅 7 个工具，无联网搜索、网页抓取、Python 沙箱、图像/语音能力 | **P0** | 轨道 D |
| **G5** | 附件上传限制过死且无后端文档抽取 | `apps/host/src/storage/attachments.ts` 文件硬限 2 MB、非纯文本存成丢失后缀的 `<sha256>.bin`；`packages/documents` 仅处理 Markdown；后端零 PDF/DOCX/XLSX/PPTX/CSV/音频正文提取与 OCR | **P0** | 轨道 D |
| **G6** | 多端配对极高门槛且默认 `503` | Host 默认只监听 `127.0.0.1:4317`；Desktop 设置页 `Settings.tsx` 仅展示 `ramulus host pair` 命令而未调通已有 `POST /api/pair-codes`；远程邀请路由全靠环境变量（`relay-runtime.ts`），无 UI 且默认空导致 `503`；HTTP LAN 触发安全上下文悬崖；`DeviceGrant` 30 天强过期不续期 | **P0** | 轨道 C |
| **G7** | 无三端正式安装包、签名公证与自动更新 | 仅存 macOS 本地脚本 `apps/desktop/scripts/bundle-computer.ts`（ad-hoc 签名、无 Notarization）；无 `electron-builder`、无 Windows/Linux 安装包、无 `.ico`、无 `electron-updater`、无 CI 发布流 | **P0** | 轨道 B |
| **G8** | Windows / Linux 桌面平权严重滞后 | Windows `apps/host/src/security/vault.ts` 无 DPAPI/Credential Manager 退化为明文 hex `vault.key`；`browser.ts` `lsof` 在 Win 返回空；`shell-env.ts` 在 Win 为空实现；`ramulus_managed` 与多数脚本缺 Win 支持；Linux `node-pty` 缺 prebuild 且隐私提示硬编码 macOS | **P0** | 轨道 B |
| **G9** | Mobile 仅停留在 Web 壳、缺后台推送与降级 Bug | `apps/mobile` 零 `@capacitor/*` 插件、无 `ios/` 与 `android/` 原生工程；**无 APNs/FCM 后台推送**；无离线发送队列、无语音/分享面板/生物锁；`apps/mobile/src/main.ts` 的 `scanQrCode`/`pickMedia` 占位实现吞掉回退逻辑 | **P1** | 轨道 C |
| **G10** | 桌面 OS 级随手入口与常驻能力空白 | 无系统托盘/菜单栏常驻、无关闭进托盘、无开机自启、无全局快捷键 Quick Entry 浮窗、无 Composer 一键截屏、无 Desktop `ramulus://` Deep Link 与单实例锁、无 Dock 角标、无文件关联、无诊断日志一键导出；main 进程无条件拒绝麦克风/摄像头权限 | **P1** | 轨道 B |
| **G11** | Web/H5 与远程端权限断层 + 跨端状态断续 | Web Cookie 遇账户/Auth/Agent 软件全 403；远程 `scope.ts` 未放行 `pet.*`/`project.create`/`schedule.*`/`library.*`/`worktree.*`；打开标签、阅读滚动位置（仅内存）不跨端同步 | **P1** | 轨道 C |
| **G12** | 缺少 OS 级执行沙箱与非 Git 撤销保护 | `packages/engine/src/tools.ts` 的 `run_command` 在宿主机无隔离直跑 shell；非 Git 文件夹无法撤销 AI 文件改动（`changes.ts` 报 `not_git_repo`） | **P1** | 轨道 D |
| **G13** | 首启与对话体验 | 缺任意消息编辑重发、语音 STT/TTS、富文本复制、对话导出（MD/HTML/PDF），以及 `InlineHtmlCard` 内的实时 GenUI 与 React/JSX 交互预览 | **P1** | 轨道 E |
| **G14** | 跨对话全文搜索与用量看板空白 | `items` 消息表无 FTS5 索引；`History` 页是禁用占位；`turn_usage` 已落库却无汇总用量看板；无 ChatGPT/Claude 导入与整库备份 | **P1/P2** | 轨道 F |
| **G15** | 审批提示偏极客、错误处理、占位页与 i18n 泄漏 | ACP/Codex 审批直接吐原始 JSON/命令；缺 `rate_limited` 回合分类与切模型恢复；无应用内帮助/更新日志/反馈；`Extensions` 与 `tab.context` 为占位页；约 230+ 处硬编码中文泄漏到英文界面 | **P1/P2** | 轨道 E / F |

---

## 三、六大改造轨道详细架构设计

### 轨道 A：托管运行时层（Managed Runtime Layer）与干净机器修复

#### A1. 立即修复 `ELECTRON_RUN_AS_NODE=1` 的 4 处断链
1. **CLI Shim (`apps/host/src/util/cli-shim.ts`)**：
   - 运行时动态解析 Node.js（`RAMULUS_NODE_BIN` → 当前 `PATH` → 稳定无版本号路径 → 打包 Electron 兜底），严禁写死带版本号的 Node 安装目录（如 Homebrew Cellar、pnpm `nodejs/<ver>`、nvm、fnm、mise、asdf、Volta、Scoop）以免 Node 或底层依赖库升级后 CLI 立即失效；处于 Electron-as-Node（`Boolean(process.versions.electron)`）时在 POSIX 与 Windows 上显式设置 `ELECTRON_RUN_AS_NODE=1` 并保留动态 `node` 兜底，避免被外部 Agent 调用时误拉起 Electron GUI 窗口。
2. **MCP Router Code Worker (`apps/host/src/application/library/mcp-router.ts` & `apps/desktop/scripts/`)**：
   - 将 `mcp-code-worker.ts` 作为独立 esbuild 入口打包为 `Resources/host/mcp-code-worker.mjs`，运行时通过解析同目录 `.mjs` / `.ts` 加载。
   - 启动 worker 时保持最小环境白名单，但在 Electron 模式下显式保留 `ELECTRON_RUN_AS_NODE: "1"`（并可优先使用托管 `bun`/`node`）。
3. **Windows 可执行文件解析 (`packages/host-service/src/client.ts`)**：
   - 统一复用跨平台 `resolveExecutable()`（与 `packages/agents/src/internal/process.ts` 共享纯规则），在 `win32` 下完整遍历 `PATHEXT`（`.exe`, `.cmd`, `.bat`, `.com`）。
4. **`ramulus_managed` 摆脱系统 `npm` 与 Unix 限制 (`packages/agents/src/distribution.ts`, `distribution/npm.ts`)**：
   - 允许通过托管运行时层的 `bun`（`bun install` / `bun pm`）或随托管运行时附带的 `npm` 执行 lockfile 校验与 `sha512` 私有安装；开放 `win32` (`x64`/`arm64`) 平台支持。

#### A2. 托管运行时管理器 (`packages/core/src/runtime.ts`, `apps/host/src/runtime/`)
在 `<RAMULUS_HOME>/runtimes/` 建立统一的私有工具链目录，并暴露在 `<RAMULUS_HOME>/runtimes/bin/` 作为标准可执行垫片入口：

| 组件 | 获取策略（已锁定） | 体积量级 | 解决的场景 |
| --- | --- | --- | --- |
| **`bun`** | **直接打进安装包**（`Contents/Resources/runtimes/` / `resources/runtimes/`）+ 生成 `npx`/`bunx` 兼容垫片 | ~30–40 MB (压缩后) | 运行全部 JS/TS MCP 服务器、执行 `npx` 命令、驱动 `ramulus_managed` Agent 安装与前端/脚本工具 |
| **`uv` / `uvx`** | **直接打进安装包**（单文件二进制） | ~12–15 MB (压缩后) | 零配置运行全部 Python MCP 服务器、按需自动拉取隔离 Python 解释器与 venv、驱动内置引擎数据分析与 Office 文档脚本 |
| **`rg` (ripgrep)** | **直接打进安装包**（单文件二进制） | ~2 MB | 替换 `packages/engine/src/tools.ts` 的纯 Node 递归 grep、为内置引擎与工作区提供毫秒级全文代码/文档检索 |
| **`git`** | macOS/Linux 优先探测系统 `git`（缺失时按需拉取）；**Windows 直接打进安装包（便携 MinGit）** | ~25 MB (Win) | 保障工作区 Diff、Worktree、Knowledge/Spec 内部快照仓库、GitHub Skills 安装在干净 Windows 上 100% 离线可用 |
| **`ffmpeg`** | 按需静默下载至 `<RAMULUS_HOME>/runtimes/ffmpeg/`（SHA-256 校验 + 镜像加速，不再强依赖 `apt`/`brew`/`winget`） | 按需 | Windows/Linux Computer 屏幕录制与音频/媒体转码 |

**路径解析与注入规则**：
- 统一由 `RuntimeManager.resolveEnv(baseEnv)` 构造子进程环境：
  - 优先级：`显式用户覆盖路径` > `系统已有且版本达标的二进制` > `<RAMULUS_HOME>/runtimes/bin` 托管兜底（`uv`/`bun`/`rg` 支持配置为托管优先以规避用户损坏的旧版本）。
- 覆盖全部子进程入口：`packages/mcp-client/src/stdio.ts`、`packages/agents/src/internal/process.ts`、`packages/agents/src/software/runner.ts`、`apps/host/src/application/library/skills-source.ts`、`apps/host/src/workspace/{changes,worktree}.ts`、`apps/host/src/application/knowledge/git-store.ts`、`packages/engine/src/tools.ts`。
- 所有按需下载走原子临时目录 + SHA-256 校验 + 可断点重试 + 代理继承（尊重 `HTTP_PROXY`/`HTTPS_PROXY`）。

#### A3. 复用 Electron 内置 Chromium 支撑 Browser、GenUI 与 PDF 导出
- 在 Desktop 主进程将内置 Chromium（Desktop 托管浏览器宿主与受控离屏 `webContents.printToPDF` / `capturePage` 桥）暴露给本机 Host，使托管 Browser 自动化（`apps/host/src/browser/`）、GenUI 交互卡片与对话 HTML/PDF 导出在 Desktop 模式下**零外部浏览器依赖**即可运行。
- 在无 Desktop 的独立 Host 模式下，补齐 Windows `Program Files` / `LocalAppData` 的 Chrome/Edge 探测路径与清晰的 Environment Doctor 提示。

#### A4. 已收敛下线 `.mcpb` / `.dxt` 桌面扩展包
- 已移除 `.mcpb` / `.dxt` 桌面扩展包链路，统一由 `Library › MCP` 与 `Library › Market`（官方 MCP Registry、内置 OAuth MCP 精选目录与托管 `bun`/`uv` 运行时）承载全部 MCP 服务安装与管理。

#### A5. 应用内环境医生（Environment Doctor）
- Host 新增 `GET /api/system/doctor` 与 `POST /api/system/runtime/install`：检查托管运行时、外部依赖、Keychain 后端、磁盘空间、网络/Relay 连通性与 OS 权限。
- UI 在 `Settings › System` 展示直观状态卡片，提供一键「安装 / 修复」；当任意 MCP 启动、Skill 克隆或 Agent 安装遇到 `ENOENT` 时，错误卡片自动附带「一键补齐缺失运行时」动作按钮，绝不把裸错误栈甩给普通用户。

---

### 轨道 B：三端桌面打包分发、自动更新、Win/Linux 平权与 OS 级随手入口

#### B1. 三端正式打包链与无感自动更新
- 弃用仅限 macOS 的手写脚本 [bundle-computer.ts](../../../apps/desktop/scripts/bundle-computer.ts) 中的 app 组装逻辑（保留前置构建步骤为统一 `prepare-bundle.ts`），引入 **`electron-builder`** + GitHub Actions / CI 多架构构建矩阵（本期签名、公证、Authenticode 与推送凭证先完成**密钥占位与完整 CI 流程接线**，本地/无凭证时产出未签名可验证构建，凭证填入即刻激活正式签名发布）：
  - **macOS (`arm64` + `x64`)**：`ramulus.icns` + Hardened Runtime + 精确 `entitlements.mac.plist`（含 `com.apple.security.cs.allow-jit`、麦克风/音频/Apple Events/网络权限）+ Developer ID 签名 + **Apple `notarytool` 公证与 stapling** → 产出 `.dmg` 与 `.zip`。
  - **Windows (`x64` + `arm64`)**：生成多分辨率 `ramulus.ico` + **NSIS 一键安装包**（默认 per-user 免 UAC 弹窗，可选全机安装）+ 同时打包 `ramulus-computer.exe` 与 `ramulus-computer-uia.exe` + Authenticode 签名。
  - **Linux (`x64` + `arm64`)**：产出 **AppImage + `.deb` + `.rpm`** + 预编译并校验 `node-pty` / `better-sqlite3` 对应 Electron ABI 产物（消除终端用户 `node-gyp` 编译要求）。
- 接入 **`electron-updater`**：支持 `stable` / `beta` 更新通道、签名校验、后台静默下载、Workbench 顶栏/底栏柔和更新胶囊提示与「重启应用并更新」按钮（更新前优雅排空/重连托管 Host）。

#### B2. Windows 与 Linux 桌面平权
1. **Windows 密钥库保护 (`apps/host/src/security/vault.ts`)**：
   - 增加原生 **Windows DPAPI / Credential Manager** 后端（通过轻量 N-API/Rust helper 或 PowerShell `ProtectedData` 受控调用，绝不留明文密码在命令行参数），消除 Windows 退化为明文 hex `vault.key` 的安全缺口。
2. **Windows 跨平台修复**：
   - `apps/desktop/src/main/browser.ts`：Windows 下使用原生 socket/进程监听枚举替代 `lsof`，恢复本地开发服务器自动发现。
   - `packages/host-service/src/shell-env.ts`：Windows 下合并用户级/系统级环境变量并识别 Git Bash / WSL / 托管运行时路径。
   - `apps/desktop/src/main/index.ts`：Windows 11 支持 `backgroundMaterial: "mica"` 并在不支持版本自动降级为不透明表面，保持四层材质一致。
   - `packages/agents/src/registry.ts`：补齐外部 Agent 的 Windows 安装路径（优先 `ramulus_managed` 跨平台安装与厂商 PowerShell 安装）。
3. **Linux & Windows 权限引导与服务集成**：
   - `apps/host/src/extensions/computer.ts` 与 `ComputerWizard.tsx` 按 `process.platform` 分流呈现 macOS（TCC）、Windows（UIPI/UIA）、Linux（X11/Wayland Portal）真实引导步骤与检测结果。

#### B3. 桌面 OS 级常驻与随手入口
1. **系统托盘 / 菜单栏常驻 (`apps/desktop/src/main/tray.ts`)**：
   - macOS 使用自适应 monochrome Template Icon，Windows/Linux 使用高清托盘图标；动态反映运行中 / 待审批红点状态。
   - 托盘菜单包含：「快速提问（Quick Entry）」「打开主窗口」「查看待审批任务」「本机 Host 状态」「偏好设置」「退出 Ramulus」。
   - 支持「关闭主窗口时保持后台常驻托盘」设置（默认开启，可关闭）与「开机自动启动」（`app.setLoginItemSettings`）。
2. **全局快捷键 Quick Entry 悬浮窗 (`apps/desktop/src/main/quick-entry.ts`)**：
   - 注册可自定义全局快捷键（默认 macOS `Option+Space`、Windows/Linux `Alt+Space`，冲突时自动提示并允许修改）。
   - 呼出轻量毛玻璃悬浮输入框（`--radius-dialog`、Tier 4 悬浮材质、置顶且支持跨桌面空间显示），挂载精简版 Composer：支持直接提问、语音输入、一键附带当前屏幕/应用截屏、选择快速模型/Pet/工作区，并支持一键「展开到主窗口继续」。
3. **一键截屏与屏幕上下文（"Snap to Composer"）**：
   - 在 Composer 附件菜单及全局快捷键中新增「截取区域」与「截取当前窗口」按钮，Desktop 侧调用 `ramulus-computer` 或 Electron `desktopCapturer` 捕获画面并直接以图片芯片附着到当前输入框。
4. **Desktop Deep Link、单实例锁、文件关联与 Dock 角标**：
   - `apps/desktop/src/main/index.ts` 注册 `app.requestSingleInstanceLock()`、`setAsDefaultProtocolClient("ramulus")`、处理 macOS `open-url` 与 Win/Linux `second-instance` 参数，将 `ramulus://pair#`、`ramulus://invite#`、`ramulus://agent/...` 与 `open-file`（文件夹直接作为 Workspace 打开、文件附着到当前草稿）统一转发给 Workbench。
   - 订阅 Store 中全 Host 聚合的 `unread + needsAttention` 计数，实时更新 `app.dock.setBadge()` / `app.setBadgeCount()` / Windows 任务栏角标。
5. **受控媒体权限与一键诊断导出**：
   - 将 `apps/desktop/src/main/index.ts` 的全量媒体权限拒绝改为面向受信任 Workbench 源的精细放行（`microphone` 用于语音输入、`clipboard-sanitized-write` 等），并写入 macOS `Info.plist` 权限说明。
   - 接入 Electron `crashReporter`（默认仅本地落盘崩溃转储）并在 `Settings › System` 新增「导出诊断包 (.zip)」：打包经 `SecretRedactor` 脱敏的 Desktop/Host/Supervisor/Computer 日志、崩溃摘要与 Environment Doctor JSON。

---

### 轨道 C：零门槛多端连接、真原生移动端与跨端连续性

#### C1. 统一的多端配对与远程访问
1. **Desktop UI 端一键扫码（彻底告别命令行配对）**：
   - 在 `Settings › Connect Devices` 重构配对入口为统一的 `Wizard.tsx` 引导流：
     - **同局域网直连（1 秒扫码）**：自动检测 Host 是否已监听局域网；若当前为 `127.0.0.1`，提供「允许局域网设备连接」一键开关（动态绑定或无感重载），直接调用后端已有的 `POST /api/pair-codes` 或创建 `HostInvitation` 并展示大号清晰二维码与可点击链接。
     - 在另一台设备上扫描 Host 的二维码或打开邀请链接即可配对。
2. **可视化远程路由管理（告别手配环境变量）**：
   - 将 `lanOrigin`、`tailscaleOrigin`、`relay` 配置持久化至 Host 设置表（环境变量保留为只读最高优先级覆盖），在 `Settings › Host › Remote Access` 提供清晰配置卡片：
     - **Tailscale 自动检测与一键引导**：本机检测到 `tailscale` 时自动读取 `tailscale status --json` 展示本机 Tailscale DNS 与 HTTPS Serve 一键配置命令/检测状态。
     - **Relay 可视化配置与官方可选托管 Relay**：同步支持官方轻量可选托管 Relay（免自建即可跨公网连接）与完全自建 Relay（可视化填写 URL、一键生成/复制双令牌与路由配置片段）。
3. **修复 HTTP 局域网安全上下文悬崖与 30 天强过期**：
   - 局域网配对二维码扫码链路引入**纯 JS 二维码解码兜底**（如 `jsqr` / WASM ZXing），彻底解决 Safari/iOS WebKit 与非 Chromium 浏览器无 `BarcodeDetector` 的问题。
   - 提供清晰的「本机 HTTPS 一键向导」（自动优先 Tailscale HTTPS，或本地信任证书指引）以解锁 Web/H5 的 PWA 离线与 WebCodecs。
   - `DeviceGrant` 续期机制（`apps/host/src/connections/devices.ts`）：在活跃已配对设备执行 `POST /api/host/session/rotate` 时实行滑动续期（如续期 30 天，同时受 `maxLifetime` 与运营者一键吊销约束），避免用户手机每隔 30 天莫名掉线重配。

#### C2. 真正产品化的原生移动端 (`apps/mobile`)
1. **原生工程与插件全量落地**：
   - 在 `apps/mobile/package.json` 正式安装并锁定 Capacitor 8 及核心官方/社区稳定插件：`@capacitor/core`、`@capacitor/app`、`@capacitor/camera`、`@capacitor/filesystem`、`@capacitor/haptics`、`@capacitor/keyboard`、`@capacitor/local-notifications`、`@capacitor/network`、`@capacitor/preferences`、`@capacitor/push-notifications`、`@capacitor/share`、`@capacitor/splash-screen`、`@capacitor/status-bar`、原生二维码扫码插件、安全存储（Keychain / Keystore）、生物识别锁插件、原生语音听写插件。
   - 初始化并纳入版本管理的 `apps/mobile/ios/` 与 `apps/mobile/android/` 工程，完整配置 `ramulus://` URL Scheme、Universal Links / App Links、相机/相册/麦克风/推送权限文案、自适应图标与启动屏。
   - **立即修复两处桥接降级 Bug**：重构 `apps/mobile/src/main.ts` 的 `scanQrCode` 与 `pickMedia`，仅在原生插件真正注册可用时走原生路径，否则透明回退至浏览器相机扫码（含纯 JS 解码）与 `<input type="file">`。
2. **APNs / FCM 后台推送闭环（Agent 移动端核心刚需）**：
   - Host 新增 `device_push_tokens` 表（关联 `deviceGrantId`、`platform: ios|android`、`token`、`mutedEvents`）与 `POST /api/devices/push-token` 接口。
   - **官方轻量无状态 Push Gateway（可自建替换）**：新增无状态推送转发网关服务（默认对接官方网关，同时允许高级用户配置自建地址；生产 APNs/FCM 凭证先以 CI/部署密钥占位）。Host 在 Agent 进入 **`needs_approval`（待权限审批）**、**`needs_answer`（待用户回答问题）**、**`completed`（长任务完成）** 或 **`failed`（异常中断）** 时，若检测到该设备当前无活跃前台 SSE 连接，即通过 Push Gateway 发送**脱敏推送通知**（仅携带标题、简短无敏感内容摘要与 `hostId`/`agentId` 深链，绝不把对话正文或代码泄露给第三方推送通道）。
   - 用户在锁屏点击推送，原生 App 冷启动或唤醒后通过既有深链机制直达对应 Agent 的审批卡片或结果页。
3. **移动端高频原生体验**：
   - **离线发送发件箱（Outbox Queue）**：解除 [Composer.tsx](../../../packages/workbench-ui/src/workbench/Composer.tsx) 在离线时粗暴禁用发送按钮的限制；断网时允许提交消息写入本地 IndexedDB 队列（展示「等待重连发送」状态，支持编辑/取消），网络恢复后按既有的幂等 `commandId` 顺序可靠投递。
   - **系统分享面板接入（Share Extension / Android `SEND` Intent）**：支持从微信、Safari、相册、文件 App 直接「分享到 Ramulus」，将文本、链接、截图或 PDF 投递到指定对话或默认个人空间。
   - **生物识别解锁**：在 Mobile 设置中提供可选的 Face ID / Touch ID / 指纹启动锁，保护已绑定的远程 Host 控制权。

#### C3. Web/H5、远程端权限平权与跨端状态连续性
1. **远程设备作用域精细化补齐 (`apps/host/src/connections/scope.ts`)**：
   - 新增显式可勾选的授权能力项：`pet`、`plans`、`library`、`projects`、`worktrees`，在生成邀请向导中提供清晰的场景预设（如「我的手机全权控制」「只读监看」「指定项目协作」），消除“自己的手机连自己电脑却不能建项目、配 Pet、改定时任务”的割裂感。
2. **Web/H5 安全提权与多端体验改善**：
   - 为本地 loopback 或经过二次确认（短时效 Step-up Code / 本地确认弹窗）的 Web/H5 会话开放安全的账号、Agent 软件与设备配对管理，在保持防 CSRF / 跨站隔离的前提下消除“浏览器里一半设置点不动”的挫败感。
3. **跨端状态连续性增强**：
   - **阅读锚点同步**：将 `lastReadTurnId` 持久化至 Host（复用既有 `agent.markRead`），在手机与电脑间切换时自动回到上次阅读位置而非重新滚底。
   - **活跃工作区/近期标签快照**：Host 记录最近打开的对话/文件/终端列表，在另一端切换时提供「继续在其他设备上打开的标签」快捷恢复条。

---

### 轨道 D：内置通用能力升级、完整文档解析管线与安全执行沙箱

#### D1. 升级内置 `@ramulus/engine` 为“通用办公 + 编程双模助手”
1. **双模提示词与环境对齐 (`packages/engine/src/index.ts`, `apps/host/src/host.ts`)**：
   - 支持 `assistantMode: "general" | "coding"`（在 Personal Space / 非代码目录默认 `general`，在代码仓库默认 `coding`，用户可在 Composer 随时切换）。
   - `createEngineAdapter` 与外部 Agent 一致，自动将 `cliShimDir` 与托管 `runtimes/bin` 注入环境 `PATH`，确保内置引擎同样能无缝调用 `ramulus` CLI 与内置 Skills。
2. **补齐开箱即用的内置工具集 (`packages/engine/src/tools.ts`)**：
   - **`web_search`**：内置可插拔联网搜索工具（支持默认免 Key 轻搜索源 + 用户在 Accounts 配置 Tavily / Brave / Exa / SearXNG 增强搜索），返回结构化标题、URL、发布时间与摘要片段。
   - **`fetch_url`**：带 SSRF 防护（屏蔽内网/回环/元数据地址）的网页抓取与 Readability 正文转 Markdown 工具，限制响应体积与超时。
   - **`run_python`（隔离数据分析与文档生成工具）**：依托轨道 A 的托管 `uv`，在按需缓存的隔离虚拟环境中执行 Python 脚本（按需预装/拉取 `pandas`、`matplotlib`、`pypdf`、`python-docx`、`openpyxl`、`python-pptx`、`pillow`），让普通用户一句话就能清洗 Excel、画统计图、合并 PDF、生成排版精美的 Word/PPT 文件并直接保存在当前工作区供预览下载。
   - **`generate_image`**：调用用户已配置的 OpenAI Images / Gemini Imagen / 兼容端点生成图片并自动落盘为可预览附件。
   - **`grep_search` 升级**：优先调用轨道 A 内置 `rg`（带 `--json` 与忽略规则），速度与大目录体验提升一个数量级，无 `rg` 时降级为纯 Node 实现。
3. **本地优先的离线语音能力（STT 多模型下载管理 / TTS，不依赖云端 API）**：
   - 在 Host 侧提供统一本地语音转录与朗读抽象端口（`apps/host/src/voice/` + `Settings › Voice & Models`）：
     - **STT（本地离线语音转文字，零云端 API 依赖）**：
       - **即时零体积基线**：支持各端系统原生听写（macOS / iOS / Android Native Speech Recognition）。
       - **内置本地离线 ASR 引擎 + 多模型选择与一键下载管理**：内置轻量推理后端（`whisper.cpp` 与可选 ONNX/Sherpa-ONNX 后端，自动利用 Apple Silicon Metal/CoreML、Windows Vulkan/DirectML、Linux Vulkan/CPU 加速），在设置页提供多档模型选项供用户按设备性能与语言自由下载、切换与清理（例如：**极速轻量** `Whisper Tiny / Base` ~75–145 MB、**均衡推荐** `Whisper Small` ~460 MB、**高精度多语** `Whisper Large-v3-Turbo (q5_0)` ~550 MB、**中文/中英混合优化** `SenseVoice-Small (INT8)` ~230 MB）；模型权重存放在 `<RAMULUS_HOME>/models/stt/`，下载支持断点续传、SHA-256 校验、镜像源切换与进度条展示。
     - **TTS（本地优先消息朗读）**：默认使用系统高质量本地语音（OS Native / Web Speech）支持倍速与逐段播放，可选按需下载轻量本地 TTS 音色模型（如 Kokoro / Piper）。

#### D2. 端到端文件与文档解析管线 (`packages/documents`, `apps/host/src/storage/attachments.ts`)
彻底打通“上传文件 → 后端解析缓存 → 内置 Engine 与外部 Agent 真正读懂”的完整闭环：

1. **升级附件存储 (`apps/host/src/storage/attachments.ts`)**：
   - 将普通文件大小上限提升至 **50 MB**（图片 20 MB，可配置）；**在磁盘上保留经安全白名单清洗后的原始扩展名**（`<sha256>.pdf` / `.docx` / `.xlsx` / `.pptx` / `.csv` / `.mp3` 等，不再统统存成 `.bin`）。
2. **Host 确定性文档抽取服务 (`apps/host/src/storage/document-extractor.ts`)**：
   - 新增 SQLite 表 `attachment_extractions`（按 `content_sha256` + `extractor_version` 缓存，永不重复解析）：
     - **PDF**：提取逐页文本与目录；检测到扫描件/无文本页时自动渲染低成本页面图走多模态视觉输入（或提示 OCR）。
     - **DOCX**：提取结构化 Markdown（标题、段落、表格、列表）。
     - **XLSX / CSV / TSV**：提取每个工作表的表头、行数统计、前 N 行预览与完整结构化文本供分析。
     - **PPTX**：提取每页幻灯片标题、要点、表格与演讲者备注。
     - **音频文件（MP3/M4A/WAV/OGG）**：使用用户已下载的本地离线 STT 模型自动转写带时间戳文本（未下载模型时引导一键选择并下载本地语音模型）。
     - **ZIP / 压缩包**：安全列出内部文件清单与大小（带防 Zip Bomb 限额）。
3. **升级内置 Engine 与外部 Agent 投递**：
   - 内置 Engine 正式开启 **`fileAttachment: true`**：
     - 对 Anthropic / Gemini 等原生支持 PDF 字节块的协议，小体积 PDF 可直传原生文档块，同时提供结构化提取正文兜底；
     - 对所有 DOCX/XLSX/PPTX/CSV/文本/长文档，自动将抽取正文（超长时按预算截断并附带可按页/按节 `read_attachment_section` 工具按需深读！）注入模型上下文。
   - 外部 Agent 投递同时提供**带正确后缀的真实本地路径**及轻量元信息/摘要，不再只给 `.bin` 黑盒路径。

#### D3. OS 级安全执行沙箱与非 Git 自动回合撤销（Checkpoint）
1. **内置 Engine 沙箱执行 (`apps/host/src/security/sandbox.ts`)**：
   - 对 `read_file` / `write_file` / `edit_file` 增加强制工作区路径围栏（越界读写在任何非显式放行场景需经过明确审批卡片）。
   - 对 `run_command` 与 `run_python` 在 `ask` / `auto` 模式下默认套用平台原生轻量沙箱：
     - **macOS**：`sandbox-exec`（Seatbelt Profile），限制写入范围仅限当前工作区 + 私有临时目录，显式拒绝读取 `~/.ssh`、`~/.aws`、`~/.gnupg`、浏览器 Cookie 目录及 `<RAMULUS_HOME>/vault.*`；
     - **Linux**：`bubblewrap (bwrap)` 挂载命名空间隔离（可用时自动启用，缺失时提示并降级为高警戒审批）；
     - **Windows**：Job Object 进程树清理 + 受限访问令牌与路径围栏。
2. **全工作区通用回合快照与一键撤销 (`apps/host/src/workspace/checkpoints.ts`)**：
   - 将 Ramulus 经过验证的“内容寻址人类修改保护 + AI 回合快照”机制下沉为所有工作区的通用能力：
     - 无论当前目录是不是 Git 仓库，只要内置 Engine（或托管写入路径）在某轮对话中准备修改/删除文件，Host 先把变更前原文件按内容寻址存入 `<dataDir>/checkpoints/`，并在 `turn_checkpoints` 记录该轮的 `before` / `after` 清单。
     - 对话每轮卡片底部与右侧 Changes 面板提供**「撤销本轮文件改动」**一键回滚按钮（回滚前检测期间是否有人类手工修改，存在冲突时展示对比确认，绝不静默覆盖用户心血）。

---

### 轨道 E：普通用户心智减负、日常对话人体工学与交互细节收尾

#### E1. 精简首启与新建对话
1. **精简首启引导（6–7 步 → 3 步快速开聊）**：
   - Desktop 新手流收敛为：`欢迎与选择 AI（自动探测本机 Ollama/Magpie/CLI、或一键登录/填 API Key）` → `外观与 Ramulus 伴侣` → `立刻开聊`；文件夹选择、多 Agent 编排与多端配对改为按需触发引导，不再挡在第一句话之前。
2. **新建对话**。[新建对话页](../../../packages/workbench-ui/src/workbench/NewAgent.tsx) 在各工作区直接显示协作套件、角色和权限模式，并提供工作区选择与原生会话导入。

#### E2. 高频日常对话人体工学与 Artifacts 升级
1. **任意消息编辑重发**：
   - 复用 Ramulus 已经完备的 `agent.fork` 与按轮次截断机制：用户点击任意历史用户消息的「编辑并重发」，自动创建轻量内联版本分支，并在该轮下方展示 `< 1 / 2 >` 版本切换器，兼顾 ChatGPT/Claude 的顺手直觉与零历史丢失。
2. **Composer 语音输入（STT）、一键截屏与消息朗读（TTS）**：
   - Composer 右侧集成麦克风听写按钮（实时波形 + 快捷键触发）、截屏/抓窗按钮；每条助手消息操作栏增加「朗读」按钮（支持暂停/倍速）。
3. **富文本复制与整段对话导出**：
   - 复制按钮默认写入 `text/html` + `text/plain` 双格式剪贴板（同时保留「复制 Markdown 源码」二级选项），粘贴进 Word、飞书、Notion、Apple Notes 完美保留标题、粗体、列表与表格。
   - 对话菜单新增「导出对话」：支持下载为 `.md`、独立带样式 `.html`、`.pdf`（复用 Electron / 浏览器打印管线）与 `.json`。
4. **交互式 GenUI 与 React/JSX 产物预览**：
   - 在 [Conversation.tsx](../../../packages/workbench-ui/src/workbench/Conversation.tsx) 中承载实时 GenUI 交互卡片（`ramulus-genui`），并在 [InlineHtmlCard.tsx](../../../packages/workbench-ui/src/workbench/rich/InlineHtmlCard.tsx) 沙箱中内置轻量客户端 JSX/React 运行时（独立 sandbox iframe + 离线捆绑的轻量 React/Preact 与图表辅助库），让 AI 输出的 React 交互组件一键实时预览。

#### E3. 人话版权限审批与智能限流恢复
1. **结构化人话审批卡片 (`packages/core/src/approval.ts`, `Thread.tsx`, `packages/agents/src/{acp,codex,claude,pi}.ts`)**：
   - 所有适配器将原生权限请求映射为统一的人话视图元数据：
     - **风险分级**：`只读读取`（绿）/ `修改工作区文件`（琥珀）/ `运行本机命令`（橙）/ `越界或高危系统操作`（红）；
     - **自然语言摘要**：如“读取项目中的 `report.xlsx`”“修改 2 个文档”“运行命令安装依赖”；
     - **影响预览**：文件改动展示精简 diff，命令展示工作目录与目标；原始 JSON / 命令行折叠进「查看技术详情」。
2. **限流错误分类与恢复 (`packages/agents/src/internal/errors.ts`, `Thread.tsx`)**：
   - 补齐 `rate_limited` 回合失败类型，解析 `retry-after` 秒数，在对话尾部渲染柔和的倒计时自动重试卡片 + 「立即重试」「一键切换备用模型/提供商」按钮。

---

### 轨道 F：全局全文搜索（盘活 History）、用量看板、生态收尾与 i18n 清零

#### F1. 全局对话全文搜索与实体化 `History` 页面
- **Host SQLite FTS5 消息索引 (`apps/host/src/storage/db.ts`)**：
  - 新增 `items_fts`（`trigram` 分词，与 Spec 同源，支持中英文子串与代码标识符模糊匹配），增量触发写入 `user_message`、`assistant_prose`、`tool_summary` 与附件文件名；支持重建索引。
  - 新增 `GET /api/search/global` 统一检索对话正文、Agent 标题、工作区文件与 Spec 文档。
- **盘活 [history.tsx](../../../packages/workbench-ui/src/destinations/history.tsx)**：
  - 移除占位禁用状态，打造真正的「全局历史与搜索中心」：按关键词高亮命中的具体对话片段（点击直达对应轮次并滚动高亮）、按日期/执行器/项目/收藏（星标）筛选、批量归档与一键导出。
  - 将全局消息检索结果同步接入 `⌘K` Command Palette。

#### F2. 数据导入导出、汇总用量看板、占位页清零与 i18n 彻底治理
1. **导入导出与整库备份**：
   - **导入器**：支持导入 ChatGPT 官方导出包（`conversations.json`）与 Claude 官方导出包为只读可检索历史会话，降低老用户迁移成本。
   - **备份与恢复**：在 `Settings › Data` 提供「导出加密备份包（`.ramulus-backup`）」与恢复向导，并支持可选 WebDAV / 本地目录定期备份。
2. **汇总用量与费用看板 (`Settings › Usage`)**：
   - 聚合已落库的 `turn_usage` 数据，按日/周/月、执行器、模型与项目展示 Token 消耗、缓存命中节省与估算费用图表，并支持自定义月度预算提醒阈值。
3. **彻底清理残留占位页与帮助入口**：
   - **收敛并移除独立的 `Extensions` 导航页、`.mcpb`/`.dxt` 桌面扩展包与 Connector（连接器）概念**：将常用远程 OAuth MCP（GitHub / Notion / Linear / Slack / Figma / Sentry / Google Drive / Google Calendar 等）统一并入 `Library › Market` / `Library › MCP` 与 `Pet › Market` 管理，保留 `Library › 插件包` 用于导入 Claude Code / Codex / Pi 原生插件包，不再维护重复的顶级 `Extensions` Tab。
   - **清理 `tab.context` 占位**：移除或按实际上下文检查器落地，不留 `LaterPlaceholder`。
   - **应用内帮助与快捷键**：将快捷键表同时绑定 `?`（非输入框焦点时）与 `⌘/`；在头像菜单与设置页补齐「关于与更新日志」「使用指南」「导出诊断反馈」。
4. **全量清零英文模式硬编码中文**：
   - 清理 `packages/workbench-ui/src/` 中约 230+ 行残余中文硬编码（含 `AuthWizard.tsx`、`use-slash-commands.ts` 等），全部迁移至 `@ramulus/i18n`。
   - 将 Host 侧与 Adapter 侧所有面向用户的文案改为**语言无关的语义 Key 或结构化描述**，由客户端按当前 `locale` 渲染：默认个人空间（`"个人"`/`"个人空间"` → 按系统/用户语言本地化）、本地 AI 服务标签、MCP/Skills Market 精选简介、Agent 安装文案与审批提示。
   - 在 `pnpm check` 中新增针对源码非 catalog 文件的硬编码中文静态 lint 门禁，防回退。

---

## 四、分波次落地计划（本期彻底闭环）

为保证高并发推进且每波都有可独立验收的端到端里程碑，按 **5 个波次（Wave 1 – Wave 5）** 依次落地：

| 波次 | 主题 | 涵盖痛点编号 | 核心交付物 | 完成判据（Gate） |
| :-: | :--- | :--- | :--- | :--- |
| **Wave 1** | **干净机器底座 & 运行时零断链** | G1, G2, G3, G8(部分) | 修齐 `ELECTRON_RUN_AS_NODE` 4 处断链；核心运行时直接打进安装包（`bun`/`uv`/`rg` + Win 便携 `git`）+ 按需 `ffmpeg` + Environment Doctor；Browser 与 PDF 导出复用 Electron Chromium；Windows Vault DPAPI + `lsof`/`shell-env` 修复 | 在无 Node/Python/Git 的干净 macOS & Windows 虚拟机上，托管 Host、CLI shim、内置引擎、`npx`/`uvx` MCP、Git Skills 与 Browser/PDF 导出全链路跑通 |
| **Wave 2** | **内置引擎通用化、文档解析与安全撤销** | G4, G5, G12 | 附件 50MB + 保扩展名 + PDF/DOCX/XLSX/PPTX/CSV 后端抽取与缓存；内置 Engine 双模提示词 + `fileAttachment: true` + 默认免 Key `web_search` + `fetch_url` + 托管 `uv` `run_python`；OS 沙箱（Seatbelt/bwrap/JobObject）；非 Git 自动 Turn Checkpoint 一键撤销 | 零外部 CLI 状态下，拖入真实 PDF + Excel，内置引擎完成分析、联网查证、生成图表与新文档；在非 Git 目录修改文件后一键无损撤销；越界敏感路径读写被沙箱拦截 |
| **Wave 3** | **三端分发、自动更新与桌面 OS 随手入口** | G7, G8(完整), G10 | `electron-builder` 三端安装包（macOS DMG / Win NSIS / Linux AppImage & deb，配齐签名/公证密钥占位 CI）+ `electron-updater`；系统托盘/菜单栏常驻、关窗托盘、开机自启；全局快捷键 Quick Entry 浮窗；一键截屏入框；Desktop `ramulus://` Deep Link + 单实例 + Dock 角标；一键导出脱敏诊断包 | 三端构建产出可安装二进制；托盘常驻、全局快捷键浮窗、截屏入框、Deep Link 唤醒与诊断包导出经真机 Cua/桌面实测通过 |
| **Wave 4** | **零门槛多端配对与真原生移动端** | G6, G9, G11 | Desktop UI 一键扫码配对 + 远程路由可视化配置（含可选官方托管 Relay 与自建）+ `DeviceGrant` 滑动续期；Capacitor `ios/` & `android/` 原生工程与插件全量接线；修复扫码/相册降级 Bug；**官方无状态 Push Gateway + APNs/FCM 脱敏后台推送（凭证占位）**；离线发送发件箱；系统分享接入与生物锁；远程作用域补齐与跨端阅读位同步 | 手机可通过二维码在局域网上与电脑配对；锁屏状态下电脑 Agent 遇审批或完成时手机收到原生推送并点按直达；断网可排队发消息，联网自动投递 |
| **Wave 5** | **对话体验、本地语音与搜索** | G13, G14, G15 | 3 步新手引导；消息编辑重发 + **本地多模型离线 STT 下载管理 & 本地 TTS** + 富文本复制 + 对话导出 + GenUI 与 React Artifact 预览；人话审批卡 + 限流恢复；`items_fts` 全局搜索盘活 `History`；**统一能力库 MCP 市场（移除独立 `Extensions`/Connector/`.mcpb`）**；用量看板 + 导入导出备份 + 全量 i18n 硬编码清零 | 完整普通用户端到端验收脚本（首启 → 传文档问答 → 本地语音输入 → 编辑重发 → 搜索历史 → 手机接力审批 → 导出 PDF）在中/英双语、桌面/平板/手机三端全绿通过 |

---

## 五、验收与证据边界要求

每波次完成后须严格遵循 [验证指南](../engineering/verification.md) 与 `ramulus-acceptance` 规范，拒绝仅靠单元测试或合成夹具宣称完成：

1. **干净环境实测（T5）**：Wave 1 与 Wave 3 必须在**未安装系统 Node/Python/Git/外部 CLI 的隔离环境或容器/虚拟机**中启动打包产物验证，确认无 `ENOENT`、无误拉起 Electron GUI 窗口、无 `vault.key` 明文退化（Windows）。
2. **真机全链路与多端实测（T4/T5）**：Wave 2 需用真实 PDF/DOCX/XLSX 文件跑通内置 Engine 全链路；Wave 4 需在真实 macOS + iOS/Android 设备或模拟器上验证扫码配对、锁屏后台推送与断网恢复队列。
3. **多视口与双主题视觉验收（T3）**：所有新增/改版界面（3 步引导、新建对话页、Quick Entry 浮窗、Environment Doctor、人话审批卡、History 搜索中心、能力库 Market / MCP、Browser / Computer / GenUI 界面与 Usage 看板）均须在 `1440×900`、`820×1180`、`390×844` 与浅/深主题下完成真实截图检查，确认符合大圆角、四层材质与 `prefers-reduced-motion` 规范。
4. **安全边界回归**：验证沙箱阻止读写 `~/.ssh` 与 `<RAMULUS_HOME>/vault.enc`、验证诊断导出与推送负载均不泄露密钥或对话正文、验证 Web/H5 提权不引入 CSRF 漏洞。

---

## 六、已锁定产品与工程决策

以下 6 项核心决策已由项目所有者确认锁定，作为本期各波次实现的统一约束：

| # | 决策主题 | 已锁定口径 |
| :-: | :--- | :--- |
| **D1** | **官方推送中继与可选托管 Relay** | **本期纳入**：提供官方轻量无状态 Push Gateway（仅转发脱敏唤醒信号，支撑 iOS APNs / Android FCM 后台推送）与可选托管 Relay，同时保留完整自建部署与自定义端点能力。 |
| **D2** | **内置运行时包体策略** | **核心直接打进安装包**：将 `bun`、`uv`/`uvx`、`rg`（以及 Windows 便携 `git`）直接随三端安装包内置，保证干净电脑离线开箱即用；`ffmpeg`、按需 Python 依赖与本地语音模型权重走带镜像加速的按需下载。 |
| **D3** | **内置 `web_search` 默认策略** | **免 Key 默认可用**：内置免 API Key 的默认搜索兜底确保零配置开箱可联网，同时在 `Settings › Accounts` 支持配置 Tavily / Brave / Exa / SearXNG 升级搜索质量。 |
| **D4** | **本地离线语音识别（STT）策略** | **纯本地优先，不依赖云端 API**：以「系统原生听写 + 内置本地离线 ASR 引擎（`whisper.cpp` / ONNX）」为主，提供多档本地模型选项（极速轻量 / 均衡推荐 / 高精度多语 / 中文优化）与应用内下载/镜像/切换/清理管理。 |
| **D5** | **`Extensions` 导航项归属** | **已收敛并移除**：删除左侧导航顶级的 `Extensions`（`Plugins`）Tab、`.mcpb`/`.dxt` 桌面扩展包与 Connector 概念；全部 OAuth 与本地 MCP 统一收敛到 `Library › Market` / `Library › MCP` 与 `Pet › Market`，保留 `Library › 插件包` 管理 Claude Code / Codex / Pi 原生插件包。 |
| **D6** | **签名、公证与商店推送凭证** | **CI 密钥占位**：本期打通完整的 macOS 签名/公证、Windows Authenticode、iOS/Android 构建与 APNs/FCM 流水线及环境变量密钥占位，未填生产凭证时产出本地可验证未签名包，凭证就绪后一键激活正式发行。 |

## 待定问题

当前无阻塞开工的未决项；实施过程中如遇到新的范围或交互权衡再随时登记并提请项目所有者确认。
