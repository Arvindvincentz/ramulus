# Ramulus

[English](README.md) · [官网](https://ramulus.dev/zh-CN/) · [文档](https://ramulus.dev/zh-CN/docs/) · [打开 ramulus.app](https://ramulus.app) · [云服务](https://ramulus.dev/zh-CN/cloud/) · [架构](ARCHITECTURE.zh-CN.md) · [设计](DESIGN.zh-CN.md)

**不同的 Agent，不同的设备，同一个工作台。**

在电脑上发起任务，用平板审阅改动，再从手机上批准下一步。Ramulus 是本地优先的工作台，支持 Codex、Claude Code、Gemini CLI 等编程 Agent。

## 开始使用

- **npm + 本地 PWA**。在电脑上运行下方命令，浏览器会打开本机工作台。在「设置 → 通用」选择「安装 Ramulus」，确认后就能从应用图标打开。
- **[ramulus.app](https://ramulus.app) + npm**。打开网页版或先安装 PWA，再[用 npm 启动并连接这台电脑](scripts/npm/README.zh-CN.md#从-ramulusapp-连接本机)。如果电脑上已运行 Ramulus，选择「配对电脑」并使用邀请即可。
- **下载 [桌面版或 Android 版](https://ramulus.dev/zh-CN/download/)**。桌面版自带 Host 和 CLI，Android 版与电脑配对。

在装有 Node.js 24.x（最低 24.22.2）和 `tar` 的电脑上运行

```sh
npx --yes --ignore-scripts ramulus-ai
```

前台运行时请保留终端。项目、终端和 Agent 都在你的电脑上运行。

[安装 PWA 与后台运行](scripts/npm/README.zh-CN.md#把工作台安装为-pwa) · [无头 Linux](https://ramulus.dev/zh-CN/download/#portable-linux) · [从源码启动](#本地开发) · [在线演示](https://ramulus.app/?demo=1)

<p>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="design/assets/brand/ramulus-connected-obsidian.webp" />
    <img src="design/assets/brand/ramulus-connected-alabaster.webp" alt="一枝新芽把编程 Agent 和终端连到电脑、平板和手机上的 Ramulus。" width="100%" />
  </picture>
</p>

**一个任务，也能长出许多分支。**

一个 Agent 统筹发版，两个子 Agent 分别跑测试、写发布说明。负责测试的 Agent 还能按平台继续分工。在同一个工作台里，你可以[查看每一层分支](docs/zh-CN/product/work-model.md)。

<p>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="design/assets/brand/ramulus-branches-obsidian.webp" />
    <img src="design/assets/brand/ramulus-branches-alabaster.webp" alt="一扇 Ramulus 窗口长出两扇小窗口，其中一扇又长出新的分支。" width="100%" />
  </picture>
</p>

## 核心特点

- **换台设备，接着做。** 桌面端（macOS、Windows、Linux）、移动端（iOS、Android）、浏览器或 PWA（[ramulus.app](https://ramulus.app)）和命令行都能连接同一台 Host。在电脑、平板和手机上都能查看代码差异、浏览文件、处理审批和操作 GenUI 卡片。[客户端](docs/zh-CN/architecture/clients.md)
- **原生低侵入接入 21+ 外部 Agent。** 直接走各家 CLI 自带的结构化协议接入 **Codex、Claude Code、Antigravity、Pi、Oh My Pi（omp）、OpenCode、Gemini CLI、Kimi Code、Copilot CLI、Kilo、Factory Droid、MiniMax Code** 等主流 Agent，并支持自定义 ACP 与官方 ACP Registry——保留原有订阅登录、Prompt Cache 与原生审批，默认绝不改动 `~/.claude` 或 `~/.codex`。[Agent 接入](docs/zh-CN/architecture/agent-integration.md)
- **递归式多 Agent 编排、自动化与全程可视性。** 围绕 **Project → Workspace / Worktree → Agent** 支持父子递归式 Agent 调度、DAG 依赖拓扑实时可视化（Coordination Graph）、跨 Host 委派、离线定时 **Plans** 与 Webhook 自动化，以及内置 **Browser** 与 基于 MIT 许可 Rust 驱动的 **Computer** 窗口与屏幕控制，让每次执行、审批、变更与自动化轨迹都清晰可见。[工作模型](docs/zh-CN/product/work-model.md) · [Skill + CLI 与编排内核](docs/zh-CN/architecture/skill-cli-system.md)
- **克制细腻的 UI/UX 与 Generative UI（GenUI）探索。** 提供 Alabaster / Obsidian 双外观、6 套 OKLCH 配色、自适应桌面与触控手势体验，并在对话流中内置沙箱 **Generative UI（GenUI）** 交互卡片，让 Agent 直接在电脑、平板和手机上呈现可交互的图表、方案对比与确认表单。[产品设计](DESIGN.zh-CN.md)
- **当下即可自部署打通多 Client × 多 Host，云端调度持续演进。** 现已支持通过 **局域网（LAN / Bonjour）**、**Tailscale** 与一键 Docker 自部署 **Noise 端到端加密 Relay** 高效安全互联（中继全程零明文）；可选的 [Ramulus Cloud](https://ramulus.dev/zh-CN/cloud/) 将提供免运维全球中继与同步，并正在规划云端调度与常驻托管主机。

## 状态

第一阶段正在持续开发中。权威 Host、Client SDK、CLI、多端共享 Workbench（Desktop、Mobile、Web/H5/PWA）、21 个内置外部 Agent 适配器、自定义 ACP Agent 接入、递归编排与 Coordination Graph、Plans / Spec / Companion / Library、Browser 与 MIT Rust Computer 控制以及沙箱 GenUI 交互卡片均已实现。内置 `ramulus` Agent Harness（`packages/engine`）目前已在产品层面断开，不再对外展示或透出，仅作为仓库内保留包留存以备后续重新启用。各客户端与各 Agent 的原生能力见[第一阶段范围](docs/zh-CN/product/phase-1.md)。

Desktop、Mobile、Web/H5/PWA 与 CLI 可以配对多台 Host，通过局域网、Tailscale 和自托管 Relay 连接。Desktop 可独立管理本机 Host，关闭工作台窗口后服务仍可继续运行。计划和运行记录保存在执行任务的 Host。[Host 连接](docs/zh-CN/architecture/clients.md#desktop-与-cli-的-host-连接) · [任务调度](apps/host/README.zh-CN.md#任务调度)

Ramulus 是由多位维护者和社区共同长期维护的开源项目。欢迎[参与贡献](CONTRIBUTING.md)。我们优先保持已发布接口、配置和数据的兼容性，破坏性变更需要说明影响、迁移方法和恢复步骤。自 `v17` 起，Host 对本机 `host.db` 逐版本向前迁移，并保留与 WAL 一致的滚动备份。

## 本地开发

使用 Node 24.22.2 和 pnpm 10.28.1。

```sh
git clone https://github.com/ramulus-ai/ramulus.git
cd ramulus
pnpm install --frozen-lockfile
pnpm dev
```

| 命令 | 用途 |
| --- | --- |
| `pnpm dev` | 打开桌面端并连接本机 Host。没有运行中的 Host 时，桌面端会自动启动它（开发态支持进程内 HTTP/命令热替换）。 |
| `pnpm dev:all` | 同时启动两级热重载 Host 与桌面端（加 `--web` 启动 Web/H5，加 `--takeover` 接管空闲的托管 Host）。 |
| `pnpm host` | 在前台启动 Host。 |
| `pnpm dev:host` | 以两级热重载启动 Host（L1 路由/命令进程内热替换 + L2 优雅重启与执行器预热缓存）。 |
| `pnpm dev:web` | 启动支持热更新的 Web/H5 开发服务器。另开终端启动 Host。 |
| `pnpm start:web` | 构建 Web/H5 并启动提供页面的 Host。随后运行 `pnpm ramulus host pair`，在浏览器打开一次性配对链接。 |
| `pnpm build` | 使用本地构建缓存构建 Desktop 和 Web/H5。 |
| `pnpm ramulus status` | 查看正在运行的 Host。 |

默认数据目录与监听选项见 [Host README](apps/host/README.zh-CN.md)。

### 从开发到发版

1. 用 `pnpm verify:local` 快速检查，查看 `pnpm verify:remote plan`，按[验证指南](docs/zh-CN/engineering/verification.md#日常流程)审查 CI 证据并补验。
2. 推送任务分支，向 `main`（热修向 `release/*`）提交 PR 以启动 [CI](https://github.com/ramulus-ai/ramulus/actions/workflows/ci.yml)。合并前同步最新目标分支、解决审查对话并等待 `CI gate` 通过。详见 [CI 覆盖范围与合并规则](docs/zh-CN/engineering/verification.md#ci-覆盖范围)。
3. 准备发版时，按[公开发布检查](docs/zh-CN/engineering/publication.md)和[发版指南](docs/zh-CN/engineering/releases.md)操作。维护者用 `pnpm release plan beta` 或 `pnpm release plan stable` 预览版本。Actions 将统一版本列车（`vX.Y.Z`：桌面端、5 平台 Host、便携 Linux 与 5 个 npm 包）构建并附带 SLSA 来源证明上传至 GitHub Draft Release；人工审核后点击 **Publish release** 自动锁定不可变发布、经 OIDC 发布 npm 并同步 `releases.ramulus.dev/channels.json` 与官网。

## 仓库结构

| 路径 | 内容 |
| --- | --- |
| [apps/](apps) | 可运行的入口：`host`、`cli`、`desktop`、`mobile`、`web`、`relay` |
| [packages/](packages) | 可复用的工作区包 |
| [builtins/](builtins) | 内置自包含 Skill、Profile、Suite、主题文档与原生桥接辅助工具 |
| [native/](native) | MIT 全平台原生驱动（基于 [`trycua/cua`](https://github.com/trycua/cua) 独立 Fork 演化的 Rust `computer` 驱动与平台辅助模块） |
| [docs/](docs) | 面向官网用户的多语言文档（`site/`）与面向开发者/Agent 的工程架构文档（`en/`、`zh-CN/`） |
| [design/](design) | 产品视觉、品牌与 Agent 素材 |
| [scripts/](scripts) | 仓库的构建、检查、打包、测试和验证脚本 |
| [lint/](lint) | 自定义 Biome GritQL 架构 lint 规则 |
| [fixtures/](fixtures) | 共享的测试夹具 |

各个包的说明见[源码组织](docs/zh-CN/architecture/source-organization.md)。

## 社区与安全

- [提问与讨论](https://github.com/ramulus-ai/ramulus/discussions) · [报告缺陷](https://github.com/ramulus-ai/ramulus/issues/new/choose)
- [官方网站（`ramulus.dev`）](https://ramulus.dev/zh-CN/) · [在线用户文档](https://ramulus.dev/zh-CN/docs/) · [即开即用 Web / PWA（`ramulus.app`）](https://ramulus.app) · [Ramulus Cloud](https://ramulus.dev/zh-CN/cloud/)
- [开发者与架构文档](docs/zh-CN/index.md) · [贡献指南](CONTRIBUTING.md) · [行为准则](CODE_OF_CONDUCT.md)
- [安全策略](SECURITY.md) — 请通过私密通道上报安全漏洞，勿在公开 Issue 中披露
- [品牌政策](TRADEMARKS.md) · [独立发行](docs/zh-CN/engineering/publication.md#独立发行) — 欢迎商用和自托管。独立发行时请使用自己的品牌。

## 许可证

[Apache-2.0](LICENSE) · [`native/computer/`](native/computer) 原生驱动基于 [`trycua/cua`](https://github.com/trycua/cua)（`libs/cua-driver/rust`）独立 Fork 并保持 [MIT](THIRD_PARTY_NOTICES.md) 许可 · [第三方许可声明](THIRD_PARTY_NOTICES.md)
