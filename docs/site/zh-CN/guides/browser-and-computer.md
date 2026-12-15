---
title: Ramulus Browser 与 Computer 桌面控制
description: 通过 Ramulus Browser 操作网页，或通过 Ramulus Computer 控制已有窗口和显示器。
section: guides
order: 5
---

# Ramulus Browser 与 Computer 桌面控制

[English](../../en/guides/browser-and-computer.md)

工程验证不止停留在命令行测试。Ramulus 将 **Ramulus Browser** 与 **Ramulus Computer** 原生整合在 Host 之中，让你和你的 Agent 都能直接查看渲染界面、复现视觉缺陷、跨视口验收布局，并在需要登录或人工确认时无缝接管。

## Ramulus Browser（托管浏览器）

Host 根据运行环境选择以下两种浏览器后端之一：

- **`desktop_bridge`**：桌面端内置的沙箱 Electron `<webview>`（独立 `persist:ramulus-browser-*` 分区、剥离 preload、零 Node 权限），支持 DevTools、隔离世界元素拾取、本地开发服务器自动发现与 Cookie/书签导入。
- **`headless_cdp`**：适合无头服务器、自动化界面回归、DOM/控制台/网络抓包与截图的轻量隔离 CDP 会话。

Workbench 与 `ramulus browser` CLI 共享以下能力：

- 紧凑的 **`@eN` 交互快照** 与批量动作执行（点击、输入、等待、截图、Console 与 Network 遥测）。
- **Co-Pilot 与移动端画布接管**：实时观看 Agent 操作网页；遇到登录、二次验证或需要人工核验时，从桌面端或手机端一键接管并在完成后交回。

## Ramulus Computer（MIT 开源 Rust 原生驱动）

**Ramulus Computer**（`native/computer/`，基于 [`trycua/cua`](https://github.com/trycua/cua) 的 `libs/cua-driver/rust` 核心独立 Fork 并保持 MIT 许可）为 Agent 与远程配对设备提供跨 macOS、Windows 与 Linux 的结构化原生界面控制：

- **先选择目标**：运行 `ramulus computer targets --json`，通过应用、标题和 ID 核对窗口。只有需要共享全部内容时才选择整块屏幕。
- **后台无障碍（AX）优先**：优先通过快照绑定的无障碍元素令牌、原生菜单和精确窗口坐标执行操作，尽量避免切前台输入。
- **三路低延迟实时串流**：支持最高 120 FPS（H.264 / WebSocket / ABR HTTP）画面传输，在桌面端、Web/H5 与手机端（配备专属**移动端手势光标**）查看并操控选定窗口或显示器。
- **硬性安全护栏**：
  - 租约制控制权管理（`ramulus computer control take` / `release`）与 `geometryEpoch` 几何防误点守卫。
  - 密码/敏感输入框自动拦截，以及仅限人类开关的物理屏隐私幕布。
  - 仅限人类操作者触发的 **紧急停止（Emergency Stop）** 与 **人工交接恢复**。
  - 支持 MP4 操作录像，用于可审计的端到端 GUI 验收。

### 上游开源致谢

`native/computer/` 下的跨平台 Rust 驱动基于开源项目 [`trycua/cua`](https://github.com/trycua/cua)（`libs/cua-driver/rust`，MIT License，Copyright (c) 2025 Cua AI, Inc.）独立 Fork 演化，并在其上整合了 Ramulus 的三路低时延串流、租约安全控制与 Workbench 交互层。完整的上游 MIT 版权声明保留于 [`THIRD_PARTY_NOTICES.md`](https://github.com/ramulus-ai/ramulus/blob/main/THIRD_PARTY_NOTICES.md)。Ramulus 为独立开源项目，与 Cua AI, Inc. 无从属或背书关系。
