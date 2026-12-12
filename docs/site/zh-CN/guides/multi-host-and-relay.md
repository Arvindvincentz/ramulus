---
title: 多 Host、移动端配对与自建 E2EE Relay
description: 用一套统一多端 UI 与一套 Host 逻辑，通过 LAN、Tailscale 或一键 Docker 自建 Noise E2EE Relay，打通桌面端、平板、手机（iOS/Android）、即开即用 PWA ramulus.app、CLI 与多台主机。
section: guides
order: 6
---

# 多 Host、移动端配对与自建 E2EE Relay

[English](../../en/guides/multi-host-and-relay.md)

从第一天起，Ramulus 就围绕 **M:N 多端多主机拓扑**设计：用**一套统一的多端适配 UI** 与**一套权威 Host 逻辑**，把你的**桌面端、平板、手机（iOS/Android）、H5/Web/PWA 与 CLI**，和多台运行着 **Codex、Claude Code、Antigravity、Pi、Oh My Pi（omp）等 18+ Agent** 的主机（笔记本、工作室电脑、自有云主机 / Linux GPU 服务器，以及后续规划的官方托管主机）高效安全地连在一起。

**在同一台电脑上使用网页或 PWA**。先按 [npm 快速开始](../getting-started/quickstart.md#npm) 启动本机工作台。若想继续使用已安装的 ramulus.app，选择「连接 ramulus.app」（如果有），核对电脑和授权范围后确认配对。仅含回环地址的邀请只适用于这台电脑。手机和平板需要能从该设备访问的地址或中继。

## 在手机、平板与 `ramulus.app` 上你能做什么

因为所有客户端共享同一套权威 Host 与 `@ramulus/client` 契约，切到手机 App 或免安装即开即用的云端托管 PWA **[`ramulus.app`](https://ramulus.app)** 时，你拿到的依然是**高度等同的完整工作台**，而不只是简单的审批遥控器：

- **秒级审批与提问回复** — 外部 Agent 申请工具权限或需要澄清时，原生审批卡直达指尖。
- **直接浏览工作区文件** — 随时查看任意已配对 Host 上的目录结构与源码文件。
- **多格式渲染与实时预览** — 清晰浏览代码高亮、Markdown、文档以及沙箱内渲染的 HTML / React 产物。
- **交互式 Generative UI（GenUI）** — Agent 输出的图表、方案对比与交互表单在手机和平板上也能直接点选并提交。
- **完整审阅代码变更（Diff）** — 触控优化的虚拟化 Git Diff 与 Worktree 改动对比，随时随地放心审查。
- **随时调度递归式 Orchestration Agent** — 直接发起、继续、分叉和追踪多 Agent 编排任务，必要时还能接管托管浏览器或虚拟桌面。

## 三级传输路由（直连优先 · 自动择优切换）

已配对设备连接远程 Host 时，默认按就近低延迟顺序自动选择已授权通道，同时确保全程高效加密、中继零明文：

1. **LAN（局域网直连，~1 ms）** — 同一内网直连，Apple 平台支持 Bonjour（`_ramulus._tcp`）自动发现。
2. **Tailscale** — 直接走你的私有 WireGuard 组网路由，跨家里的工作站与远程云主机点对点直连。
3. **自托管端到端加密 Relay（`@ramulus/relay`）** — 基于 **Noise 协议**（`@ramulus/relay-transport` / `ramulus-relay-v2` 单连接多路复用与小包内联）建立公网端到端加密 WebSocket 隧道。Relay 仅转发密文帧，永远看不到明文 HTTP 请求、凭据、对话记录、文件内容或桌面串流画面。

可随时按 Host 切换或固定路由策略：

```sh
pnpm ramulus host use studio --route auto      # LAN -> Tailscale -> Relay 自动择优
pnpm ramulus host use studio --route tailscale # 指定走 Tailscale 路由
```

## 配对其他设备、平板与手机

每份设备邀请都遵循最小权限原则，明确限定允许访问的工作区与能力集：

```sh
# 1. 在 Host 机器上签发一次性作用域邀请
pnpm ramulus host invite \
  --workspace ws-abc123 \
  --capability read \
  --relay

# 2. 在接收设备（CLI）校验 Host Ed25519 指纹并确认配对
pnpm ramulus host add studio --invite-stdin < invitation.txt
pnpm ramulus host add --confirm <review-id>

# 3. 随时在签发端 Host 审计或吊销已配对设备
pnpm ramulus host devices --json
pnpm ramulus host revoke <grant-id>
```

在桌面端、平板、手机端或 `ramulus.app` 打开 **设置 › Host 与连接**，扫码或粘贴邀请文本即可完成配对。

## 一键 Docker 部署自建 Relay（现在即可打通多 Client × 多 Host）

无需等待任何云端付费上线，今天就能用自己的 VPS 通过 Caddy 自动签发 Let's Encrypt TLS 证书，并可选托管 `@ramulus/web` 零安装远程网页端（`https://relay.yourdomain.com/invite#<payload>`）：

```sh
RELAY_DOMAIN=relay.yourdomain.com \
RAMULUS_RELAY_MASTER_SECRET="$(openssl rand -base64 36 | tr '+/' '-_' | tr -d '=')" \
RAMULUS_RELAY_ENROLLMENT_KEY="your-private-enrollment-key" \
docker compose -f apps/relay/docker-compose.yml up -d --build
```

- **无状态 Ed25519 自动签发**：无需部署数据库。Host 用自身的 Ed25519 公钥签名调用 `POST /v1/provision` 换取确定性凭证，Relay 重启后所有已配对 Host 与设备自动恢复。
- **即开即用 Web / H5 / PWA 网页直连**：在任意手机、平板或电脑浏览器直接打开官方托管的 [ramulus.app](https://ramulus.app)（或在自建 Relay 启用 `RAMULUS_RELAY_WEB_DIST`），扫码即可通过 Noise 端到端加密直连你的本机或云主机 Host，无需安装 Tailscale 或原生商店版。
- **Ramulus Cloud 免运维与规划中的云端调度**：如果不想自己买 VPS、配域名或折腾 APNs/FCM 推送证书，或期待合上笔记本也能 24/7 运行的云端托管主机与云端调度，可前往 [Ramulus Cloud](https://ramulus.dev/zh-CN/cloud/) 了解最新路线与预约内测。开源自部署与官方 Cloud 共享同一客户端，随时自由切换。

## 跨 Host 递归式 Agent 委派调度

在源 Host 上由人工审核添加 `PeerHostBinding`（`ramulus host peer add`）后，本机协调者 Agent 即可在零信任白名单（`--allow-peer <host-id>`）约束下，向远程构建机或自有云主机的工作区递归派发子任务：

```sh
pnpm ramulus agent create \
  --profile coordinator \
  --allow-peer host-linux-gpu \
  --workspace ws-local \
  --executor codex
```
