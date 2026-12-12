---
title: 快速开始
description: 可以用 npm 启动本地 PWA，也可以先打开 ramulus.app 连接电脑，或下载桌面版。项目和 Agent 都在你连接的电脑上运行。
section: getting-started
order: 2
---

# 快速开始

[English](../../en/getting-started/quickstart.md)

可以[用 npm 启动本地 PWA](#npm)，也可以先打开 [ramulus.app](https://ramulus.app) 连接电脑，或下载桌面版。项目和 Agent 都在你连接的电脑上运行。

## npm

准备好 Node.js 24.x（最低 24.22.2）和 `tar` 后，运行 [Beta 2 启动器](https://github.com/ramulus-ai/ramulus/releases/tag/npm-v0.1.0-beta.2)，即可在浏览器中打开工作台。

```sh
npx --yes --ignore-scripts ramulus-ai@beta
```

启动器会复用已连接的本机 Host，或按需下载并校验对应平台的 Host。支持 macOS（arm64 或 x64）、Windows x64 和使用 glibc 的 Linux x64。Host 在前台运行时，请保持终端开启。

**安装本地 PWA**。在「设置 → 通用」选择「安装 Ramulus」，按浏览器提示确认。下次使用同一浏览器资料和端口。如果 `--help` 列出了 `pwa`，也可运行 `ramulus-ai pwa`，确认后启动后台 Host。Beta 2 默认在前台运行。

在命令末尾加 `serve` 可只启动服务。加 `app .` 可用桌面版打开当前目录，若尚未安装则打开安装程序。

## 从 ramulus.app 开始

在浏览器中打开 [ramulus.app](https://ramulus.app)，也可以先安装为 PWA。已有邀请时，选择「配对电脑」。第一次在这台电脑上使用时，复制下方命令，在本机终端运行。

```sh
npx --yes --ignore-scripts ramulus-ai@beta web --pair
```

浏览器会打开本机工作台，首次使用可以先在这里添加项目文件夹。

- **Beta 2** — 在「设备配对 → 生成设备邀请」中核对权限。只连接本机时，选择「添加自定义地址」，填入本机工作台地址（默认 `http://127.0.0.1:14317`）。生成并复制邀请，回到原窗口选择「配对电脑 → 粘贴邀请码 / 文件」。
- 如果「设置 → 通用」提供「连接 ramulus.app」，可直接点击，核对所有工作区的访问权限后确认配对。浏览器询问时，请允许访问本地网络。

两个地址各自保存登录状态，选一个安装即可。使用同一浏览器资料时，若原窗口未更新，可以刷新。手机和平板请[配对网络可达的 Host](../guides/multi-host-and-relay.md)。

## 下载桌面版或 Android 版

按系统和处理器选择 [Beta 1 安装包](https://github.com/ramulus-ai/ramulus/releases/tag/v0.1.0-beta.1)。桌面版已包含本机 Host 和命令行工具。

- macOS · Apple Silicon (arm64) / Intel (x64) · `.dmg`
- Windows · x64 · `.exe`
- Linux · x64 · `.AppImage`, `.deb`, `.rpm`
- Android · 已签名的 `.apk` · 需与电脑上的 Host 配对

macOS 版本尚未通过 Apple 公证，Windows 安装包尚未签名，系统可能会阻止首次启动。校验值和版本说明见 [GitHub Releases](https://github.com/ramulus-ai/ramulus/releases)。

## Linux 便携版 Host · Beta 3

在使用 glibc 的服务器上，按处理器选择压缩包，另下载对应的校验文件。包内已含 Node。将两个文件放入空目录，然后在该目录执行以下命令。

- [ARM64 (aarch64)](https://github.com/ramulus-ai/ramulus/releases/download/host-v0.1.0-beta.3/ramulus-ai-host-linux-arm64-gnu-0.1.0-beta.3.tar.gz) · [SHA-256](https://github.com/ramulus-ai/ramulus/releases/download/host-v0.1.0-beta.3/ramulus-ai-host-linux-arm64-gnu-0.1.0-beta.3.tar.gz.sha256)
- [x64 (x86_64)](https://github.com/ramulus-ai/ramulus/releases/download/host-v0.1.0-beta.3/ramulus-ai-host-linux-x64-gnu-0.1.0-beta.3.tar.gz) · [SHA-256](https://github.com/ramulus-ai/ramulus/releases/download/host-v0.1.0-beta.3/ramulus-ai-host-linux-x64-gnu-0.1.0-beta.3.tar.gz.sha256)

```sh
sha256sum -c *.tar.gz.sha256 && tar -xzf ./*.tar.gz && cd ramulus-host && ./ramulus-host
```

用下方 SSH 命令转发 14317 端口。首次连接时，另开一个 SSH 终端进入解压目录，运行 `./ramulus-host pair`，在自己电脑上打开私密链接。可以跳过 npm 步骤。

[服务器指南](https://github.com/ramulus-ai/ramulus/blob/host-v0.1.0-beta.3/scripts/npm/host/README.zh-CN.md) · [GitHub Releases](https://github.com/ramulus-ai/ramulus/releases/tag/host-v0.1.0-beta.3)

## 通过 SSH 连接 Linux

在自己的电脑上将 `user@server` 换成 SSH 目标。登录后在服务器运行第二条命令。以下命令适用于已安装上述 Node 和 tar 的 Linux x64 云服务器。

```sh
ssh -o ExitOnForwardFailure=yes -L 127.0.0.1:14317:127.0.0.1:14317 user@server
```

```sh
npx --yes --ignore-scripts ramulus-ai@beta --port 14317 serve
```

在另一个 SSH 终端执行以下命令。仅在自己的浏览器打开以 `http://127.0.0.1:14317/pair#` 开头的一次性链接。

```sh
npx --yes --ignore-scripts ramulus-ai@beta --port 14317 host pair
```

保持隧道开启，无需放行公网端口。之后用同一浏览器访问 <http://127.0.0.1:14317>。保持前台服务运行，按 Ctrl+C 停止。

## 环境要求

**从源码启动**需要满足下列环境要求并执行第 1 步。已经启动 Ramulus 的用户可直接跳到第 2 步。

| 依赖项 | 推荐版本 | 说明 |
| --- | --- | --- |
| **Node.js** | `24.22.2` | Host 运行时与构建工具链所需 |
| **pnpm** | `10.28.1` | Monorepo 包管理器（可用 `corepack enable` 启用） |
| **Git** | `2.40+` | 多级 Git Worktree 与 Diff 交付流所需 |
| **外部 Agent CLI** | 至少 1 个 | 例如 `claude`、`codex`、`opencode`、`gemini`、`pi` 或任意 ACP v1 CLI |
| **Rust 工具链** *（可选）* | Stable | 仅在需要从源码重编译 `ramulus-computer` 原生驱动时需要 |

## 1. 安装依赖并启动

```sh
git clone https://github.com/ramulus-ai/ramulus.git
cd ramulus

# 安装工作区依赖
pnpm install --frozen-lockfile

# 启动桌面端并自动拉起本地 Host（支持进程内 HTTP 热替换）
pnpm dev
```

按使用场景选择常用启动方式：

| 命令 | 启动效果 |
| --- | --- |
| `pnpm dev` | 打开 Electron 桌面端并连接受管本地 Host。 |
| `pnpm dev:all` | 同时启动双层热重载 Host 与桌面端（加 `--web` 同时拉起 Web/H5；加 `--takeover` 接管空闲受管 Host）。 |
| `pnpm host` | 在前台单独启动本地 Host（适合无头 Linux 服务器）。 |
| `pnpm start:web` | 构建 Web/H5 PWA 并由 Host 直接托管，随后执行 `pnpm ramulus host pair` 获取一次性浏览器配对链接。 |
| `pnpm ramulus status` | 检查本地 Host 运行状态并输出已授权的工作区。 |

## 2. 完成首次启动引导（Onboarding）

在 [ramulus.app](https://ramulus.app) 的连接页，填写运行 Ramulus 的电脑上的 Host 地址和「设置 › 设备配对」中生成的 8 位配对码。也可以粘贴邀请，或选择稍后配对。手机端会跳过导航栏布局设置。

在电脑上，首次启动时或之后按需检查以下设置。

- **外观与排版** — 选择亮色或深色模式、6 套 OKLCH 配色方案（`neutral`、`ramulus`、`paper`、`rose`、`iris`、`slate`）以及排版风格预设（均衡、现代工作室、社论阅读、工程高密、舒展大字）。
- **功能栏与布局** — 自定义是否显示 `54px` 左侧目的地导航栏，以及要固定哪些核心入口（`Workbench`、`Computer`、`History`、`Plans`、`Spec`、`Library`、`Pet`）。
- **自动发现本机 Agent** — Ramulus 自动探测你 `PATH` 和常规安装路径下已有的外部 Agent CLI，绝不修改它们原有的配置文件。
- **系统权限（macOS / Linux）** — 若计划使用 Ramulus Computer、语音输入或局域网发现，可按需授予录屏、辅助功能、本地网络与麦克风权限。

## 3. 连接你的第一个外部 Agent

如果你平时已经在终端里登录并使用 Claude Code、Codex、OpenCode、Gemini CLI 等工具，**无需重复配置**——Ramulus 会自动识别并复用它们的原生认证与配置。

你可以在 **设置 › Agents** 中检查、安装或登录 Agent。如果已克隆源码，也可以在仓库目录中运行以下命令。

```sh
# 查看本机探测到的所有执行器、版本与登录就绪状态
pnpm ramulus agents

# 检查官方最新版本，并通过原生官方渠道安装执行器
pnpm ramulus agents check
pnpm ramulus agents install codex

# 发起统一登录流程或绑定 SecretVault 凭据
pnpm ramulus agents login claude
```

## 4. 打开项目并跑通第一轮对话

1. 按 **`⌘O`**（macOS）或 **`Ctrl+O`**（Windows/Linux）导入本地目录、扫描父目录中的多个 Git 仓库，或直接从 GitHub 克隆。
2. 按 **`⌘T`** 在该工作区新建一个 Agent 草稿——发送首条消息前不会在 Host 写入多余空会话。
3. 在输入框底部选择 **执行器（Executor）**、**模型**、**思考深度 / Fast 档位** 与 **权限模式**（`只读`、`每次询问`、`自动` 或 `完全权限`）。
4. 发送任务。外部 Agent 触发的工具权限审批、澄清提问与原生执行计划都会内联呈现在对话流中，你的确认决定会通过该 Agent 的原生协议实时回传。

## 下一步

- 在 [核心概念与工作模型](work-model.md) 中了解 Host、Project、Workspace、Worktree 与 Agent 的边界关系。
- 在 [18+ 内置外部 Agent](../agents/overview.md) 中查阅完整的原生能力支持矩阵。
- 在 [多 Host 与自建 Relay](../guides/multi-host-and-relay.md) 中配对你的手机或远程开发机。
