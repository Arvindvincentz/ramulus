# Ramulus 浏览器架构

[English](../../en/architecture/browser.md) · [文档](../index.md) · [电脑控制体系](computer-control.md)

Ramulus 浏览器为人类用户与 Agent 提供受 Host 授权、全程可观测且具备安全围栏的 Web 应用查看与自动化能力，贯通 Desktop、Web/H5、Mobile 与 CLI。

## 架构与权威边界

```text
Workbench 浏览器窗格 / CLI（`ramulus browser ...`）
  → Client SDK（`packages/client/src/browser-client.ts`）
  → Host BrowserCoordinator（`apps/host/src/browser/coordinator.ts`）
       ├── Desktop 实时桥接（`apps/desktop/src/main/browser.ts` · 隔离 `<webview>` 分区）
       ├── Headless CDP 驱动（`apps/host/src/browser/driver.ts`）
       └── 虚拟显示器 CDP 驱动（通过 `escalate` 升级并联动 Computer 会话）
```

- **唯一 Host 权威**：`BrowserCoordinator`（`apps/host/src/browser/coordinator.ts`，HTTP/WS 路由位于 `apps/host/src/browser/http.ts`）统一管理持久化 `BrowserSession` 生命周期（`br-<id>` / `ramulus://browser/<sessionId>`）、单写者输入租约、人类即时抢占、来源安全围栏与遥测缓冲。
- **三种执行后端（`BrowserBackendKind`）**：
  1. `desktop_bridge`：通过 Electron 主进程浏览器控制器（`apps/desktop/src/main/browser.ts`）实时附着到按配置文件隔离的 `<webview>` 分区。
  2. `headless_cdp`：在无桌面端或偏好后台自动化时，启动或附着到由 Host 托管的无头 Chromium CDP 会话。
  3. `virtual_display_cdp`：在需要 OS 原生文件选择器、Passkey、真实 GPU 渲染或更严格环境隔离时，通过 `ramulus browser escalate` 切换到虚拟显示器完整 Chromium，并关联对应的 `ComputerSession`。

## 通行密钥登录

当网站没有弹出验证框时，可在「浏览器菜单 → 通行密钥登录」中选择其他方式。macOS 的[签名与站点授权](../../../apps/desktop/README.zh-CN.md#通行密钥登录)决定了内嵌浏览器可使用哪些平台认证器。

- **在虚拟屏中打开**会保留浏览器会话和配置名称，并用 Host 上的完整 Chromium 重新打开当前网址。Electron 的 Cookie、页面状态和通行密钥不会被复制。必要时请从网站登录入口重新开始，并在关联的电脑视图中亲自完成系统验证。
- **在系统浏览器中打开**会使用本机浏览器独立登录。原标签页保持打开，登录状态不会同步。

页面跳转和切换至虚拟屏都会保留正在进行的人工接管。确认任务所用的浏览器已登录后，再选择「交还 Agent」。

## 远程浏览器画面

[客户端 SDK](../../../packages/client/src/browser-client.ts) 为当前可见的浏览器会话选择画面传输方式。Host 分别校验查看权限和控制权限。打开串流不会授予输入租约。

| 路径 | 画面传输 | 输入 |
| --- | --- | --- |
| 直连，含同源 Web/H5 | 客户端用会话票据建立二进制 WebSocket（`encodeBrowserFrame` 8 字节视口头 + 原始 JPEG，彻底移除 Base64 JSON）。Electron 桌面 `<webview>` 通过 `/session/stream` 上的 `webContents.beginFrameSubscription(onlyDirty=true)` 以最高 60 FPS 推送脏区帧，`ramulus-media-browser` 负责 `headless_cdp` 单次解码与 `virtual_display` 原生采集绑定。HTTPS 页面连接非回环 HTTP Host 时跳过明文 WS。 | 连接期间通过 WebSocket 发送输入，回退后改用 HTTP。 |
| 非计量 Relay 且支持推流采集 | 有会话读取权限的配对设备请求 `GET /api/browser/sessions/:id/stream-http`。页面变化时，Host 推送二进制 JPEG 帧。 | 输入单独走经过认证的 HTTP 请求，无需等待画面更新。 |
| 计量 Relay 或预算未知 | 客户端每次只请求一张质量为 52 的 JPEG 截图（透传真实像素尺寸与 CSS 视口尺寸），常规间隔为 2.5 秒。首次认证响应若确认当前线路不计量，客户端会尝试切换到推流。 | 连续输入时，从首个操作完成起计时，250 毫秒后请求刷新。如果已有截图请求在途，等它结束后再刷新。 |

当 Relay 预算或采集驱动不支持推流时，[Host](../../../apps/host/src/browser/http.ts) 返回 `204`。如果串流结束、首帧超过 10 秒仍未到达，或推流过程中连续 35 秒没有数据，SDK 会回退到截图。在非计量 Relay 上，回退后每 750 毫秒轮询一次，输入后 50 毫秒触发刷新。授权失败时停止传输。设备被撤权或会话所属工作区变化时，Host 会关闭串流。

[CDP 驱动](../../../apps/host/src/browser/driver.ts) 为同一页面共享一次采集。每个 [Relay 订阅](../../../apps/host/src/browser/live-frames.ts) 在等待传输额度时仅保留最新画面。只有所有接收端都报告积压时，驱动才延迟向 Chrome 确认帧。静止页面通过空包保活。[二进制帧头](../../../packages/core/src/browser-stream.ts) 按 CSS 像素记录页面视口，SDK 从编码图像中单独读取实际图片尺寸。

[BrowserRemoteCanvas](../../../packages/workbench-ui/src/workbench/browser/BrowserRemoteCanvas.tsx) 每次解码一帧，等待解码的画面只保留最新一帧。输入坐标按缩放和平移后实际显示的画面换算，排除四周留白。隐藏标签页或文档时关闭连接并丢弃待绘制的帧，再次可见时重新订阅。浏览器串流只采集页面。打开关联的 [Computer 会话](computer-control.md) 时，显示器采集与权限由 Computer 单独管理。

## 观测、批处理与遥测

- **增量 `@eN` DOM/AX 快照**：`browser snapshot <session>` 通过有界快照采集脚本（`apps/host/src/browser/snapshot-script.ts`）生成紧凑的交互节点引用（`@e1`、`@e2` 等）、单调递增 `revision` 与页面文本摘要；后续传入 `--since <rev>` 仅返回最小结构差异，大幅节省上下文 Token。
- **有界多步批处理**：`browser batch` 单次往返可执行最多 64 步类型化操作（`act`、`navigate`、`wait`、`sleep`），适合多字段表单填写与多步端到端 QA。
- **诊断与开发服务器发现**：`DevServerDiscovery`（`apps/host/src/browser/dev-servers.ts`）自动发现工作区活跃的本地开发服务器；会话内置控制台日志（`error`/`warn`/`info`/`log`/`debug`）、网络请求与失败记录、HAR 轨迹导出；截图直接落盘为临时文件并返回路径而非 Base64。

## 安全围栏与人类接管

- **敏感字段硬围栏**：Host 禁止 Agent 向密码框或支付字段写入凭据（返回退出码 `3`，自动触发人类接管并返回 `error.nextAction`）。
- **全端实时交互接管**：遇到登录、2FA 或验证码时，Agent 调用 `ramulus browser handoff` 暂停写入；人类可在桌面端（`BrowserSurface.tsx`）或 Web/H5 与移动端实时交互画布（`BrowserRemoteCanvas.tsx`）中直接完成操作，随后交还 Agent 继续执行。
- **会话归属与配置文件隔离**：Agent 可在任务结束后关闭临时 `--lifecycle task` 会话，但不得关闭用户自建标签页或命名配置文件。桌面端同时支持多配置文件隔离、Chrome 解压扩展加载，以及本地浏览器 Cookie/书签导入（`apps/desktop/src/main/browser-import.ts`）。

## Workbench UI 与 CLI 入口

- **Workbench UI**（`packages/workbench-ui/src/workbench/browser/`）：全色板自适应的 `BrowserToolbar`、`BrowserSurface`、`BrowserStartPage`、`BrowserCaptureDock`、`BrowserDevToolsPanel`、`BrowserCoPilotDrawer`、`BrowserDialogs` 与 `BrowserRemoteCanvas`。
- **CLI 与 Skill**：`ramulus browser` 命令族（`apps/cli/src/commands/browser.ts`）与内置 `ramulus-browser` Skill（`builtins/skills/ramulus-browser/SKILL.md`）经由 `@ramulus/client` 暴露完整能力。
