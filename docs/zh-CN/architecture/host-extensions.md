# Host 扩展

[English](../../en/architecture/host-extensions.md) · [架构](../../../ARCHITECTURE.zh-CN.md) · [电脑控制体系](computer-control.md)

扩展声明 ID、能力类型、实现版本与契约版本（`EXTENSION_CONTRACT_VERSION = 1`）。Host 在注册时校验清单，拒绝重复 ID，再把类型化能力交给对应的 Host 服务。客户端通过 Client SDK 读取扩展清单与状态。

| 类型 | 能力 | 执行归属 |
| --- | --- | --- |
| Agent | 原生执行器适配器 | Host 的 Agent 运行时负责接纳命令、权限与会话 |
| Computer | 跨平台 Ramulus Computer（`id: "computer"`）就绪探测、端点发现与 V2 串流/输入后端 | Host 的 `ComputerCoordinator` 与 `MediaBroker` 负责会话、票据、租约、人机交接、急停与审计；桌面端存在时由 Desktop 托管内嵌守护进程生命周期 |

当前注册项是 Host 内置的可信模块。清单版本跟踪接入代码，软件状态单独展示 Agent CLI 或 `ramulus-computer` 守护进程的版本。Agent 软件升级后，新启动的原生进程使用新选定的版本，已运行的会话继续使用现有进程。

## Ramulus Computer 扩展（`id: "computer"`）

`computer` 扩展通过 `PersistentIpcClient`（全双工 Control JSON-RPC 通道 + 独立二进制 Media Pipe，基于 UDS / Windows Named Pipe）将 Host 连接到内置纯 MIT 的 `ramulus-computer` 守护进程。已连接时 `probe()` 直接向常驻 IPC 查询状态与能力，消除每轮子进程冷启开销，仅在未连接时回退为 CLI 探测。完整的 V2 协议、三路径媒体传输与跨端体验见 [Ramulus Computer 电脑控制体系](computer-control.md)。

- **唯一权限权威（`ComputerCoordinator` 与 `MediaBroker`）：** 任何客户端与 Agent 都不直接连接 `ramulus-computer`。所有观测、目标选择、键鼠投递、录屏、人机交接与配置均由 Host 的 `/api/computer/*` 端点统一裁决，并持久化至 SQLite（`computer_sessions`、`computer_audit_events`、`computer_settings`）。
- **细粒度作用域鉴权：** 本机操作者、已配对浏览器、`Ramulus-Device`（受 `computer.view` / `computer.control` 约束）与本机回环 `Ramulus-Agent`（受 `computer.*` 能力与 `AgentGrant.computerScope` 约束）均经 Host 显式鉴权。本机回环 Binary WebSocket 需先申请一次性、30 秒有效的 `stream-ticket` 并通过 `Origin` 校验。
- **单目标单写者租约与人类抢占：** 每个会话/目标同一时间最多存在一份活跃的 `ComputerInputLease`。获授权的人类操作者（`local-operator` 或具备 `computer.control` 的 `DeviceGrant`）可随时毫秒级抢占 Agent 租约。
- **`geometryEpoch` 原子校验与真 `down/up` 透传：** 指针动作携带归一化坐标 `(nx, ny)` 与 `geometryEpoch`。窗口缩放、移动或切换 Space 时递增 `geometryEpoch`，在原生派发前原子拦截过期坐标。
- **断线撤销与 `input_unknown` 安全底线：** WebSocket / WebRTC 控制连接断开会在毫秒级撤销活跃租约（`revokeOnDisconnect`）。一旦守护进程返回 `input_unknown`，Host 立即撤销当前租约并落库 `outcome: "unknown"` 审计记录，必须经由人类重新授权后方可继续输入。
- **全局急停与优雅人机交接：** `emergencyStop` 立即撤销全部活跃租约、通过 `$/cancel` 取消在途 `batch`/`script` 调用、将状态置为 `stopped` 并写入审计记录。遇到密码框或敏感提示时触发 `handoff_waiting`（推送 `computer.handoff.requested`），直至人类完成接管并显式点击交还（`computer.handoff.resume`）。
