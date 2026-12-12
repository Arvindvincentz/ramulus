---
title: Ramulus 简介
description: 像枝杈一样连起手机、平板、电脑、云主机与多台 Host，用一套统一多端 UI 与一套 Host 逻辑原生接入并递归式调度 Codex、Claude Code、Antigravity、Pi、Oh My Pi（omp）等 18+ 编程 Agent。
section: getting-started
order: 1
---

# Ramulus 简介

[English](../en/index.md)

**Ramulus** 从第一天起的目标，就是像“枝杈（ramulus）”一样**把你的全部设备与所有编程 Agent 连成一体**——无论是你的**手机、平板、电脑、自有云主机、多台 Host，还是后续规划中的官方托管机器**，都通过**一套统一的多端适配 UI** 与**一套权威 Host 逻辑**流畅协作。

全面支持 **Desktop（macOS / Windows / Linux）**、**iOS & Android**、**H5 / Web / PWA** 与 **CLI**，也可以直接打开官方云端托管的即开即用 PWA **[`ramulus.app`](https://ramulus.app)**，免安装即刻上手。

## 为什么选择 Ramulus

- **原生连接各家 Agent，零锁定、低侵入** — 内置 **18+ 外部编程 Agent 适配器**，原生覆盖 **Codex、Claude Code、Antigravity、Pi、Oh My Pi（omp）、OpenCode、Gemini CLI、Kimi Code、GitHub Copilot CLI** 等主流工具，并支持 **Custom ACP** 与官方 **ACP Registry** 一键安装。直接走各自原生结构化协议，完整保留原有订阅登录、Prompt Cache、思考深度与原生权限审批，默认绝不改动 `~/.claude` 或 `~/.codex`。
- **一套统一多端 UI，手机与网页同样高度等同** — Desktop、平板、手机（iOS/Android）、Web/H5/PWA（`ramulus.app`）与 CLI 共用同一套 Host 与 `@ramulus/client` 契约。桌面端能力强大、功能完整；切到手机或平板浏览器同样不是“简陋遥控器”，可以**秒级审批权限与提问、直接浏览工作区文件、多格式渲染预览（代码/Markdown/文档/HTML & React 产物）、直接交互沙箱 GenUI 卡片、完整审阅 Git Diff 代码变更，并随时发起与调度编排 Agent**。
- **递归式 Agent 调度、自动化与全程可视性** — 以 `Project → Workspace / Worktree → Agent` 组织并行工程，支持**递归式子 Agent 委派**、DAG 依赖在 **Coordination Graph** 实时可视化、原生或跨执行器分叉（Fork）、跨 Host 委派，以及关闭窗口依然持续运行的 **Plans** 定时与 Webhook 自动化，让每次调用、审批与改动轨迹清晰透明。
- **克制细腻的 UI/UX 与 Generative UI（GenUI）探索** — Alabaster 亮色与 Obsidian 深色双外观、6 套精心调校的 OKLCH 配色、自适应桌面与触控手势体系，并在对话流内支持沙箱 **Generative UI（GenUI）** 交互卡片，让 Agent 直接在电脑、平板与手机上输出可交互的图表、方案对比与确认表单。
- **内置浏览器与虚拟桌面闭环** — 通过 **Ramulus Browser**（`@eN` 快照、Co-Pilot 与移动端画布接管）检查操作 Web 应用；通过 MIT 开源 Rust 驱动 **Ramulus Computer** 在虚拟 HiDPI 屏上后台驱动原生桌面应用。
- **现在就能自部署打通多 Client × 多 Host，云端调度持续演进** — 代码、SQLite 状态（`host.db`）和系统钥匙串保护的 `SecretVault` 始终由你本地掌控；跨设备访问自动按 **局域网（LAN / Bonjour）→ Tailscale → 自建 Noise E2EE Relay** 择优加密传输，中继节点全程零明文。

## 快速导航

| 你的目标 | 推荐阅读 |
| --- | --- |
| 零安装先在浏览器体验完整工作台 | [即开即用 PWA（`ramulus.app`）](https://ramulus.app) |
| 下载安装包、通过 npm 启动或从源码运行 | [快速开始](getting-started/quickstart.md) |
| 理解 Host、Project、Workspace、Worktree 与 Agent | [核心概念与工作模型](getting-started/work-model.md) |
| 接入 Codex、Claude Code、Antigravity、Pi、omp 或自定义 ACP | [18+ 内置外部 Agent](agents/overview.md) |
| 在多级 Git Worktree 中并行驱动多个 Agent | [Workbench 与 Git Worktree](guides/workbench-and-worktrees.md) |
| 了解递归式多 Agent 编排、DAG 可视性与上下文分叉 | [多 Agent 编排](guides/orchestration.md) |
| 用手机/平板连多台电脑与服务器（现已支持自部署 + 云端演进） | [多 Host 与自建 Relay](guides/multi-host-and-relay.md) |
| 探索主题配色、多端排版与个性化设计 | [外观与个性化定制](guides/appearance-and-personalization.md) |
| 查阅 33 组 CLI 命令、退出码与 Pinned Agent Mode | [CLI 参考手册](reference/cli.md) |
| 审查权限红线、隔离机制与零知识加密保障 | [安全、权限与隐私架构](reference/security-and-privacy.md) |

## 开源当下可用 · Ramulus Cloud 持续演进

Ramulus 核心代码已在 [GitHub（`ramulus-ai/ramulus`）](https://github.com/ramulus-ai/ramulus) 基于 **Apache License 2.0** 协议开源（跨平台原生驱动 `native/computer/` 基于 [`trycua/cua`](https://github.com/trycua/cua) 独立 Fork 并保持 **MIT** 协议）。你今天就能免费自部署打通多 Client × 多 Host，也可随时打开即开即用的云端托管 PWA [ramulus.app](https://ramulus.app)，或前往 [Ramulus Cloud](https://ramulus.dev/zh-CN/cloud/) 了解免运维全球 E2EE 中继、零配置推送、跨设备 E2EE 同步以及规划中的云端调度与常驻云主机。
