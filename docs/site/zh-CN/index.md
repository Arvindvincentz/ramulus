---
title: Ramulus 简介
description: "Ramulus 是开源的本地优先编程工作台，支持多端分屏、工作区管理和多 Agent 编排。"
section: getting-started
order: 1
---

# Ramulus 简介

[English](../en/index.md)

## 能用手机指挥编程 Agent 吗？

可以。将手机与运行 Ramulus Host 的电脑配对，就能让 [Codex 和 Claude Code](agents/overview.md) 在各自的 Git 工作树里[并行处理任务](guides/orchestration.md)，再用手机审阅代码差异、批准命令。

## 代码在哪里运行？

Agent 的命令行工具和终端在 Host 电脑上运行。请保持这台电脑开机、联网且不休眠。Agent 可能会把提示词、代码和工具输出发给[你配置的模型提供商](reference/security-and-privacy.md)。

## 如何开始使用？

可以[用 npm 启动本地 PWA](getting-started/quickstart.md#npm)，也可以先打开 [ramulus.app](https://ramulus.app) 连接电脑，或下载桌面版。

## 工作台功能

- **任务编排**　Agent 可跨工作区递归委派任务。编排图谱按依赖关系调度，互不依赖的分支可并行执行。
- **项目树**　左侧边栏按项目列出工作区和 Git 工作树。展开 Agent，可查看子 Agent、浏览器会话和终端。
- **分屏**　对话、代码差异和测试输出可同时显示。手机竖屏支持上下双窗格，横屏宽度足够时可左右并排。
- **原生接入**　通过原生 CLI 和协议接入 Codex、Claude Code、Gemini CLI 等 至少 21 款 Agent，沿用已有账号和审批流程。
- **扩展范围**　内置技能默认从会话私有目录加载。资源库中的技能、MCP 服务器和指令可按工作区和 Agent 分配。
- **原生同步**　默认开启，会把托管条目写入原生配置文件。支持预览分配结果、检查冲突、恢复备份和关闭同步。
- **浏览器与 Computer Use**　Agent 可以检查网页、操作获授权的桌面窗口，用户可以随时接手。
- **生成式界面（GenUI）**　对话中的沙箱卡片支持交互式图表、对比表和表单。

## 快速导航

| 你的目标 | 推荐阅读 |
| --- | --- |
| 零安装先在浏览器体验完整工作台 | [即开即用 PWA（`ramulus.app`）](https://ramulus.app) |
| 下载安装包、通过 npm 启动或从源码运行 | [快速开始](getting-started/quickstart.md) |
| 理解 Host、Project、Workspace、Worktree 与 Agent | [核心概念与工作模型](getting-started/work-model.md) |
| 接入 Codex、Claude Code、Antigravity、Pi、omp 或自定义 ACP | [21+ 内置外部 Agent](agents/overview.md) |
| 在多级 Git Worktree 中并行驱动多个 Agent | [Workbench 与 Git Worktree](guides/workbench-and-worktrees.md) |
| 了解递归式多 Agent 编排、DAG 可视性与上下文分叉 | [多 Agent 编排](guides/orchestration.md) |
| 用手机/平板连多台电脑与服务器（现已支持自部署 + 云端演进） | [多 Host 与自建 Relay](guides/multi-host-and-relay.md) |
| 探索主题配色、多端排版与个性化设计 | [外观与个性化定制](guides/appearance-and-personalization.md) |
| 查阅 33 组 CLI 命令、退出码与 Pinned Agent Mode | [CLI 参考手册](reference/cli.md) |
| 审查权限红线、隔离机制与零知识加密保障 | [安全、权限与隐私架构](reference/security-and-privacy.md) |

## 开源与自部署

Ramulus 整套系统都在 [GitHub](https://github.com/ramulus-ai/ramulus) 开源。Host、客户端和中继采用 [Apache 2.0](https://github.com/ramulus-ai/ramulus/blob/main/LICENSE)，原生电脑操作驱动基于 [Cua](https://github.com/trycua/cua) 独立开发，沿用 [MIT](https://github.com/ramulus-ai/ramulus/blob/main/native/computer/LICENSE.md) 许可证。可以通过局域网、Tailscale 或自建端到端加密中继连接多台电脑。
