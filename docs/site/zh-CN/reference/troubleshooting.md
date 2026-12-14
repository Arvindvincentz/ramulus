---
title: 排障指南、常见问题与路线图
description: 解决 macOS TCC 权限、Linux 沙箱、Agent PATH 探测、unknown 回执恢复等常见问题，以及开源版与 Ramulus Cloud 差异解答。
section: reference
order: 3
---

# 排障指南、常见问题与路线图

[English](../../en/reference/troubleshooting.md)

## 一键健康检查

遇到任何异常，先在 **设置 › 系统诊断与数据** 或终端运行内置诊断：

```sh
pnpm ramulus doctor --json
pnpm ramulus status --json
pnpm ramulus agents
```

## 常见问题排查

### 1. 未探测到外部 Agent CLI 或版本过旧

- 先在你的登录 Shell 中确认命令可执行（`which claude`、`which codex`、`which opencode`）。
- 运行 `pnpm ramulus agents refresh` 强制重新探测。
- 若 CLI 安装在非常规路径（不在 `PATH` 或 `~/.local/bin`），可通过 `RAMULUS_AGENT_<ID>_BIN=/path/to/binary` 直接指定路径。

### 2. macOS 系统权限（辅助功能、录屏、本地网络）

- 在桌面端打开 **设置 › 系统权限**，可直接查看各项 macOS TCC 实时权限状态并一键跳转到对应系统设置面板。
- 如果你在本地从源码自行打包，先运行一次 `pnpm --filter @ramulus/desktop setup:mac-cert` 再执行 `package:local`，可确保多次重打包后 macOS TCC 权限与钥匙串授权保持稳定，无需反复重新勾选。

### 3. Linux 容器环境下桌面端沙箱启动失败（`zygote` / `SIGTRAP`）

- 在不支持 Chromium 用户命名空间的容器或精简 Linux 环境中，请勿关闭 Electron 沙箱；推荐直接改用独立 Host + Web/H5 模式（`pnpm start:web` + `pnpm ramulus host pair`）。

### 4. Agent 显示 `unknown` 状态或 CLI 返回退出码 `6`

- 退出码 `6`（`outcome_unknown`）表示请求已发出，但在收到确认前连接中断。
- **切勿盲目重试**写操作。先通过原命令 ID 查验 Host 的持久化回执：

```sh
pnpm ramulus receipt get <command-id> --json
```

- 确认实际结果后，在 Workbench 恢复提示条或 CLI 中安全解除锁定即可继续。

### 5. 跨版本升级本地 `host.db`

- 从 Schema 基线 `v17`（当前 `v27`）起，每次升级前 Host 都会自动用 `VACUUM INTO` 生成 WAL 一致性滚动备份，再顺序执行前向迁移，失败时自动原子回滚，升级无需手动清空 `~/.ramulus`。

## 常见问题（FAQ）

### 使用 Ramulus 必须注册云账号或付费订阅吗？

不需要。Ramulus Core 基于 **Apache-2.0** 开源（`native/computer/` 为 **MIT**），可 100% 纯本地离线运行，并支持 LAN、Tailscale 与一键 Docker 自建 E2EE Relay，无强制登录。

### 开源版 Ramulus Core 和 Ramulus Cloud 有什么区别？

- **Ramulus Core（免费开源）**：完整桌面端、移动端、Web/H5、CLI、18+ 外部 Agent 适配器、Custom ACP、多级 Worktree、多 Agent 编排、Companion、Plans、Spec、Library、Browser、Computer、本地 Host 以及单机自建 E2EE Relay。
- **Ramulus Cloud（即将推出的托管云服务）**：全球多区域 E2EE Relay 集群（免 VPS 与域名运维）、官方零配置 APNs/FCM 手机推送、账号级多 Host 自动发现与端到端加密跨设备同步/云备份、24h 在线云端托管沙箱 Host，以及面向团队/企业的 SSO/RBAC/集中审计能力。

### Ramulus 会收集或使用我的代码和对话训练模型吗？

使用 Ramulus Core 无需注册 Ramulus 账号，也没有强制遥测。项目和会话保存在你选择的 Host 上，已配对设备可能保留本地副本。外部 Agent 可将提示词、代码、文件、图像和工具输出发送给你配置的服务商。发送个人信息或机密前，请先查看对方的隐私政策。 [安全、权限与隐私架构](security-and-privacy.md)

## 下载与支持

- [GitHub Releases](https://github.com/ramulus-ai/ramulus/releases) · [下载桌面端或从源码启动](../getting-started/quickstart.md)
- [提问与讨论](https://github.com/ramulus-ai/ramulus/discussions) · [GitHub Issues](https://github.com/ramulus-ai/ramulus/issues)
- [私密报告安全漏洞](https://github.com/ramulus-ai/ramulus/security/advisories/new) · [security@ramulus.dev](mailto:security@ramulus.dev)
