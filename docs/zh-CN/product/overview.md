# 产品概览

[English](../../en/product/overview.md) · [文档](../index.md)

## 目标

Ramulus 通过一套权威 Host 契约与一套响应式多端 Workbench UI，连接用户的全部设备（手机、平板、电脑、自有云主机、多 Host 拓扑及未来官方托管主机）与多种外部编程 Agent，提供统一的编排、管理与交互体验。

- **原生外部 Agent 接入。** 内置 21+ 外部 Agent 适配器（涵盖 Codex、Claude Code、Antigravity、Pi、Oh My Pi、OpenCode、Gemini CLI 等）与自定义 ACP 接入，直接走各自原生 CLI 协议，保留原生权限审批、提问、计划、会话与缓存。[原生能力](../architecture/native-capabilities.md)
- **递归式编排、自动化与过程可视性。** 基于 Project → Workspace / Worktree → Agent 支持递归子 Agent 委派、DAG 依赖、Coordination Graph 拓扑可视、跨执行器分叉、Host 后台 Plans / Webhook 自动化，以及内置 Browser 与 Computer 执行面。[工作模型](work-model.md) · [Skill + CLI 与编排内核](../architecture/skill-cli-system.md)
- **统一多端 UI/UX 与 Generative UI。** Desktop、Tablet、Mobile（iOS/Android）、Web/H5/PWA（含即开即用的云端托管 PWA `ramulus.app`）与 CLI 共享同一套 Host 与 Client SDK 契约，在移动端与网页端同样提供高度等同的审批、文件浏览、多格式渲染、Git Diff 审查、编排调度与沙箱内联 GenUI 交互卡片。[客户端](../architecture/clients.md)
- **直连优先的加密多 Host 互联。** 当下支持通过 LAN、Tailscale 与自托管 Noise E2EE Relay 打通多 Client × 多 Host；可选的托管云服务与规划中的云端调度作为单向延伸叠加，不限制本地与自部署使用。

## 阶段

[第一阶段](phase-1.md)交付原生外部 Agent 接入、共享多端 Workbench（外壳、响应式布局、全目的地标签页与 GenUI 卡片）、带拓扑可视性的递归编排、自动化执行面及多 Host 端到端加密互联。
