# Host 执行层与进程连续性架构

[English](../../en/architecture/host-execution-layer.md) · [文档首页](../index.md) · [Host 稳定性与恢复](host-continuity.md) · [客户端](clients.md)

**状态 · Phase 0、Phase 1、Phase 2 及全栈运行面加固均已实现；Phase 3A（macOS 稳定签名 Helper）待后续排期。** Ramulus 坚持“瘦 Electron Desktop + 独立常驻 Host + 统一 `@ramulus/client` 契约”的核心架构（[架构概览](../../../ARCHITECTURE.zh-CN.md)）。本文档定义下沉在 `apps/host` 之下的薄执行面边界，确保本机与远端 Host 在 macOS、Linux、Windows 及 Portable Linux 环境下均可安全应对重启、独立升级与并发交接。

## 核心架构原则

1. **坚持 Host 独立于 Electron 主进程之外。** Desktop、Mobile、Web/H5、CLI 与 Peer Host 全部经由 `@ramulus/client` 走统一 HTTP/SSE/WebSocket/Relay 协议。关闭 Desktop 可彻底释放 Chromium 内存，同时受管 Host 继续服务远端客户端、Plans、Companion Triggers 与 Relay 路由。
2. **坚持 `apps/host` 为唯一控制面与 SQLite 写者。** 执行层常驻守护与侧车进程不保存业务状态、不打开 `host.db`、不判定 `DeviceGrant` 或 `AgentPrincipal` 权限，也不向客户端暴露网络端口。
3. **执行层与 `host.db` Schema 零耦合。** 临时运行时 Socket、HMAC 密钥与守护进程元数据全部隔离在 `<RAMULUS_HOME>/host-service/` 私有目录中，不给 SQLite 迁移增加额外耦合。
4. **全平台强制优雅降级。** 在任意受限环境（沙箱容器、Portable Linux / UserLAnd、显式关闭或隔离单测）中，一旦独立执行守护不可用，Host 自动回退为进程内直跑，并在 System Doctor 中透明上报当前模式。

## 分层拓扑

```mermaid
flowchart TD
    Clients["Desktop / Mobile / Web-H5 / CLI / Peer Host"]
    SDK["@ramulus/client (HTTP + SSE + WebSocket + Relay)"]
    Host["apps/host (控制面 · 唯一 SQLite 写者 · 授权与回执)"]
    Sup["packages/host-service Supervisor (生命周期 · 租约 · 升级)"]
    Holder["PTY Execution Holder (极薄常驻进程 · VT 模式追踪 · 零业务状态)"]
    Pty["受管 PTY 会话池 + 单调 Scrollback"]
    Relay["Agent Process Relay (Phase 2 · ACK 游标与完整重放)"]
    Sidecars["运行时遥测 · 卡死看门狗 · 剪枝 Watcher · Worktree Service Proxy"]

    Clients --> SDK
    SDK --> Host
    Sup -. "启停 / 预检 / 升级" .-> Host
    Host <--> |"本机私有 IPC (HMAC + hostId/dataEpoch)"| Holder
    Holder --> Pty
    Holder -.-> Relay
    Host -. "故障隔离 · 闲置退出" .-> Sidecars
```

## 多 Host、远端与多系统设计约束

### 多 Host 与多主目录隔离

| 维度 | 硬性不变量 | 实现契约 |
| --- | --- | --- |
| **同机多 `RAMULUS_HOME` 并存** | 生产 `~/.ramulus`、开发环境与自动化隔离测试目录永不冲突 | 所有规范 Socket、Windows Named Pipe 与系统服务标签均按 `homeHash = sha256(realpath(dir)).slice(0, 12)` 命名空间隔离 |
| **多台远端 Host 互不牵连** | `CompositeProject` 中 Host B 重启或升级绝不影响 Host A 与 Host C | Execution Holder 严格限定为单机单主目录私有层；`HostDirectory` 按授权源独立管理每个 Host |
| **时间线与回滚安全** | 恢复旧备份或重置主目录后绝不能认领旧时间线的活进程 | 每次 Holder 握手强校验 `(hostId, dataEpoch, protocolVersion)`；若 `hostId` 或 `dataEpoch` 变化，Holder 拒绝认领、清理旧时间线 PTY 并重新绑定 |
| **跨 Host 编排一致性** | 远端 Peer Host 重启期间不重复派发任务、不丢失汇报 | 上游 Host 继续按原始 `commandId` 查询 `GET /api/receipts/:id` 对账；目标 Host 重启后以同一授权身份继续产出结果 |
| **新旧版本混合兼容** | 新客户端连接老远端 Host，或老客户端连接新 Host 均保持兼容 | Execution Holder 与侧车状态仅作为增量诊断信息上报（System Doctor 的 `runtime.pty_holder`），对 `@ramulus/client` 与终端 WebSocket 帧协议零破坏 |

### 远端 Host 全部署形态适配

1. **Desktop 托管本地 Host**（macOS / Windows / Linux 桌面安装包）：复用 Electron 内置 Node 与同级 `Resources/host/pty-holder.mjs`，在 Desktop 退出后继续存活。
2. **独立版与 npm 远端 Host**（`ramulus-ai`、systemd/launchd 服务、SSH 服务器、前台 `pnpm host`）：严禁依赖 Electron、AppKit、WindowServer 或图形登录会话。PTY Holder 随 `host/main.mjs` 打包发布，并将 `node-pty` 外部化至 `host/node_modules`。
3. **Portable Linux、容器、WSL2 与 Android UserLAnd ARM64**：不假设存在 `systemd --user` 或 `dbus`。Holder 以独立进程组后台运行；若原生 PTY 或 Holder 启动受限，自动降级为进程内直跑，绝不阻断 Host 启动。
4. **LAN、Tailscale Serve 与 Relay 远端客户端（Web/H5 与 Mobile）**：PTY Holder 仅在 Host 本机环回通信，不增加远端网络开销。当远端 Host 通过 `/api/host/maintenance` 升级或重启时，新 Host 接管全部存活 PTY 及其精确 `id`、元数据与单调 UTF-16 `cursor`，浏览器与手机断线重连后无损续接终端输出。

### 多操作系统平台矩阵

| 能力模块 | macOS（打包 Desktop） | macOS（独立版 / SSH） | Linux（桌面 / 服务器） | Portable Linux / UserLAnd / WSL2 | Windows |
| --- | --- | --- | --- | --- | --- |
| **本机私有 IPC** | Unix Domain Socket（`<= 96` UTF-8 字节；超长路径哈希落盘至本人 `0o700` 目录 `/tmp/ramulus-<uid>/`） | 同左 | Unix Domain Socket（`0o700` 目录 + `0o600` 文件） | 同左（强校验目录属主与权限） | Named Pipe `\\.\pipe\<prefix>-<uidHash>-<homeHash>` |
| **端点原子交接** | 先 bind 私有 `.p<hex>.sock` → 独占 `link` → 仅凭 `ECONNREFUSED`/`ENOENT` 判死 → 原子 `rename`；退出绝不删规范路径 | 同左 | 同左 | 同左 | 内核独占 Named Pipe（`EADDRINUSE` 失败关闭）+ 句柄退出自动回收 |
| **防父进程退出误杀** | 独立进程组（Phase 3A 进一步引入稳定签名 Helper + 非持久化 `launchd` 任务） | 独立进程组；绝不接管 Aqua 图形会话 | 独立进程组（不依赖 systemd） | 独立进程组；零 `systemd`/`dbus` 依赖 | `detached: true` + `windowsHide: true` + 解除父进程 stdio 引用 |
| **PTY 后端** | PTY Holder 内置 `node-pty`（`RAMULUS_PTY_HOLDER=auto\|off`） | 同左 | 同左 | 同左（异常时自动回退进程内） | PTY Holder 内置 ConPTY（保留 `\r` 提交与代理对安全截断） |

## 分阶段实施路线图

### Phase 0 · 原子 IPC 端点交接协议（已实现）

实现位于 [ipc-endpoint.ts](../../../packages/host-service/src/ipc-endpoint.ts)（`@ramulus/host-service/ipc-endpoint`），并已接入 [agent-socket.ts](../../../apps/host/src/agent-socket.ts)、[computer.ts](../../../apps/desktop/src/main/computer.ts) 与 [daemon-manager.ts](../../../apps/host/src/computer/daemon-manager.ts)：

- **POSIX 端点所有权核心不变量**：
  - 只有正在将自己发布到规范 Unix Socket 路径上的服务端进程才可替换该目录项，且必须先通过实际 `connect()` 证明旧端点已死亡。
  - 仅 `ECONNREFUSED`、`ENOENT` 或 `ENOTSOCK` 可证明旧端点已死；已连接、超时、`EPERM` 或 `EACCES` 一律视为存活或不可判定并拒绝覆盖（抛出 `IpcEndpointOccupiedError`）。
  - 服务端先在同目录 bind 私有临时路径 `.p<hex>.sock`（`0o600`），尝试独占 `linkSync`；遇 `EEXIST` 且确认旧端点已死时，复核 inode 一致后以单次系统调用 `renameSync` 原子替换；**`close()` 退出时绝不 `unlink` 规范路径**。
  - 外部原生守护启动器（`ramulus-computer`）统一改用 `reclaimDeadUnixSocket()`，防止在启动前误删仍在运行或慢退出的活跃 socket。
- **Windows 契约**：`resolveCanonicalIpcEndpoint()` 生成按用户与主目录隔离的确定性 Named Pipe，`listenAtomicIpcServer()` 依靠内核独占语义，不做 POSIX 文件路径删除。

### Phase 1 · 独立 PTY Execution Holder（已实现）

实现跨越 [pty-holder-protocol.ts](../../../packages/host-service/src/pty-holder-protocol.ts)（`@ramulus/host-service/pty-holder`）、[pty-holder-daemon.ts](../../../apps/host/src/workspace/pty-holder-daemon.ts)、[pty-holder-client.ts](../../../apps/host/src/workspace/pty-holder-client.ts)、[terminals.ts](../../../apps/host/src/workspace/terminals.ts) 与 [host.ts](../../../apps/host/src/host.ts)：

- **懒启动、启动即认领、空闲自动退出**：
  - Host 启动时（`apps/host/src/main.ts` 默认 `RAMULUS_PTY_HOLDER=auto`），若当前 `RAMULUS_HOME` 已存在活跃 Holder 端点，立即连接并认领跨重启存活的 PTY（按当前有效 Workspace 过滤并清理孤儿终端）。
  - 若启动时无运行中的 Holder，绝不空跑常驻进程，直到首次调用 `terminals.create()` 才按需拉起。
  - 当 Holder 内无任何保留终端且空闲超过阈值（`RAMULUS_PTY_HOLDER_IDLE_EXIT_MS`，默认 5 分钟）时自动干净退出，避免未用终端的主目录常驻额外内存。
- **双向 HMAC 认证与时间线防串台**：
  - 每个主目录在 `<RAMULUS_HOME>/host-service/holder/pty-holder.key` 以原子 `wx` + `0o600` 生成 32 字节随机密钥，连接双方执行挑战-响应 HMAC-SHA256 校验（`timingSafeEqual`）。
  - 握手携带 `(hostId, dataEpoch, instanceId)`：同时间线 Host 重启可无缝接管活跃终端；若 `dataEpoch` 变化，Holder 强制执行时间线重置并清理旧进程。
- **优雅脱离与显式关闭分离**：
  - `host.close()` 在健康 Holder 模式下调用 `terminals.detachAll()`，仅断开 IPC 连接而不杀死活跃 PTY。
  - 用户或 API 显式触发的 `terminals.close(id)`、`closeByWorkspace(workspaceId)`、`closeByAgent(agentId)` 仍会立即通知 Holder 终止对应 PTY。
  - `observeLocalActivity()` 在终端由持久化 Holder 托管时不再将活跃终端计入 `busyJobs`，从而避免空闲门控升级或 `pnpm dev:host` 重载因打开了终端标签页而被卡死（回退进程内模式时仍正常计入 `busyJobs`）。
- **多端终端连续性与 VT 状态安全**：
  - [pty-vt-state.ts](../../../packages/host-service/src/pty-vt-state.ts)（`@ramulus/host-service/pty-vt`）让 `pty-holder-daemon.ts` 彻底摆脱 `@ramulus/core` 运行时依赖，同时追踪 DEC/xterm/kitty 模式（`?1049h`、`?2004h`、`?1h`、`?1004h`、`?25l`、鼠标追踪 `?9`/`?1000`/`?1002`/`?1003` 与 `?1006`/`?1016`、`modifyOtherKeys`、Kitty 键盘栈），并在历史重放时剥离终端设备查询序列（`DA1`/`DA2`/`DSR`/`DECRQM`/`OSC ?`/`DCS`），防止重连客户端把陈旧应答串注入当前 shell 提示符。
  - [terminal-ws.ts](../../../apps/host/src/workspace/terminal-ws.ts) 与 [terminal-stream.ts](../../../packages/core/src/terminal-stream.ts) 引入单一 **尺寸主权者（Size Claimant）**（区分显式 `claim` 与被动 `update`，并向后兼容旧版 5 字节 resize 帧），防止手机或未聚焦标签页在旁观时把桌面端全屏 TUI 挤乱；点击/聚焦/输入后立即无感夺权。
  - 可选开启的终端内原生 Agent 活跃状态钩子（[terminal-activity-hooks.ts](../../../packages/host-service/src/terminal-activity-hooks.ts)、`ramulus terminal hooks status|install|uninstall` 与绑定单个终端的 `Ramulus-Terminal-Activity` 最小权限令牌 `POST /api/terminals/:id/activity`）可在终端标签页与会话列表中展示 `Agent 处理中` / `等待输入` / `已完成` 状态点，并支持 `Ctrl-C`/`Esc` 清状态与聚焦自动消未读。
- **可观测性与打包**：
  - `GET /api/system/doctor` 暴露 `runtime.pty_holder`、`runtime.agent_holder` 与 `runtime.event_loop` 健康检查项。
  - 桌面打包与独立/npm Host 构建在 `host/main.mjs` 同级打包 `host/pty-holder.mjs`（`external: ["node-pty"]`）与纯 Node `host/agent-holder.mjs`（`external: []`），一并纳入 `host/build-manifest.json` 摘要与 `verify-packaged-host.mjs` 校验。
  - 随时可通过 `RAMULUS_PTY_HOLDER=off` 或 `RAMULUS_AGENT_HOLDER=off` 切回进程内执行。

### Phase 2 · 外部 Agent Process Relay 与 ACK 游标（已实现）

实现跨越 [agent-relay-cursor.ts](../../../packages/host-service/src/agent-relay-cursor.ts)、[agent-relay-protocol.ts](../../../packages/host-service/src/agent-relay-protocol.ts)（`@ramulus/host-service/agent-relay`）、[agent-holder-daemon.ts](../../../apps/host/src/agents/agent-holder-daemon.ts) 与 [agent-holder-client.ts](../../../apps/host/src/agents/agent-holder-client.ts)：

- **递增行日志与未闭合 Item 保留水位（`RelayedAgentAckCursor`）**：
  - `agent-holder-daemon` 基于 Phase 0 原子 IPC（`agent-holder.sock` / Windows Named Pipe `ramulus-agent-*`）、双向 HMAC-SHA256 认证与 `(hostId, dataEpoch)` 时间线校验，跨 Host 重启常驻托管长生命周期 stdio/NDJSON 子进程。
  - `RelayedAgentAckCursor` 与 `JsonLineItemAckFloor` 严格区分 `ackedSeq`（已接收）与 `keepFrom`（当前尚未闭合的流式 tool-call / item 起始序号），并在 Host 确认持久化落盘（`durable()`）后才推进释放水位；Host 重启重连时通过 `replay` 从 `keepFrom` 完整重放未闭合 item，避免丢尾或把半个工具调用劈成两半。
  - 遇到高水位背压（`askAck`）时执行受控强制截断，并显式记录受影响的 `cutKeys`。

### 运行面可靠性与传输层加固（已实现）

- **跨平台文件监听与 Git 并发限流**：[watcher.ts](../../../apps/host/src/workspace/watcher.ts) 在 Linux 下改用按忽略规则先剪枝的目录级监听（规避 Node JS 层 `fs.watch({ recursive: true })` 打爆 inotify）、限制异步 `lstat` 并发上限为 32、在 `.git` 内执行一次性金丝雀探针并在失败或超限时自动进入指数退避轮询（`5s -> 60s`），同时提供带代际栅栏的异步关闭屏障（`dropWorkspaceAsync` / `closeAsync`）。[git-limiter.ts](../../../apps/host/src/workspace/git-limiter.ts) 统一限制 Host 并发 `git` 子进程数（默认 4）并记录排队/执行延迟指标。
- **事件循环监控、主线程卡死看门狗与按需资源遥测**：[event-loop.ts](../../../apps/host/src/runtime/event-loop.ts) 持续采集 `monitorEventLoopDelay` 分位延迟；[hang-watchdog.ts](../../../packages/host-service/src/hang-watchdog.ts) 通过独立 `worker_threads` + `SharedArrayBuffer` 原子心跳与阻塞调用槽为 Host 与 Electron 主进程提供假死落盘诊断（系统休眠自动挂起防误报）；[resource-telemetry.ts](../../../apps/host/src/runtime/resource-telemetry.ts)（`GET /api/runtime/telemetry`）实现无订阅零空转、固定角色分组与 `(pid, startTimeMs)` 防 PID 复用误判的有界遥测。
- **Worktree Service Proxy 与命令输出旁路中心**：[service-proxy.ts](../../../apps/host/src/workspace/service-proxy.ts) 将 `<service>--<branch>--<project>.localhost`（含 RFC 63 字符哈希截断与 IPv4/IPv6 环回探活）的 HTTP 与 WebSocket 升级请求安全反代至已注册的本机回环服务端口（`/api/service-proxy/routes`）。[command-output-hub.ts](../../../apps/host/src/agents/command-output-hub.ts) 提供按需节流的运行中命令输出旁路订阅（`GET /api/agents/:id/commands/:toolUseId/output`）与 UTF-8 安全的 64 KiB 传输边界裁剪（`capWireToolOutput`）。
- **客户端 3 秒回前台探活与 RelayMux 通道级溢出隔离**：[store.ts](../../../packages/client/src/store.ts) 在 `visibilitychange -> visible` 时立即执行 3 秒超时 `GET /api/health` 探活以快速唤醒被系统挂起的僵死连接，并对失败的静默历史追赶实施 `1s -> 30s` 指数退避。[mux.ts](../../../packages/relay-transport/src/mux.ts) 对单条虚拟通道缓冲溢出执行通道级隔离复位（`RelayChannelOverflowError` + `MUX_FRAME.reset`），保证单通道阻塞绝不拖垮共享同一物理 Relay/Peer 链路的兄弟通道。

### Phase 3 · macOS 稳定签名 Helper（规划中）

- **Phase 3A（仅 macOS 打包 Desktop）**：在打包钩子构建与主应用共享 Bundle ID、Team ID 及按架构对齐 Mach-O `LC_UUID` 的 `Contents/Helpers/Ramulus Host.app`，运行时 APFS 克隆到 `<RAMULUS_HOME>/host-service/macos-helper-<cdhash>/app.noindex/` 并通过带 `AssociatedBundleIdentifiers` 的非持久化 `launchd` 任务拉起，保障自动更新后 macOS TCC（文件夹/完全磁盘访问）与局域网权限不漂移。

## 验收矩阵

- **Socket 所有权竞态（POSIX 与 Windows）**：验证活跃端点触发 `IpcEndpointOccupiedError`、绝不删除活跃或不可判定端点、死亡端点单次 `rename` 原子替换，以及慢退出旧服务端在交接完成后执行 `close()` 绝不误删新服务端 socket。
- **跨 Host 重启 PTY 保活**：启动真实 PTY 运行持续输出进程，针对同一 `RAMULUS_HOME` 重启 Host 进程，确认新 Host 立即认领同一终端 `id`、进程 PID 不变、scrollback 游标连续、后续 `write`/`resize`/`signal`/`rename`/`close` 均正常，并验证 `dataEpoch` 变化时强制时间线清理。
- **降级与打包一致性**：验证 `RAMULUS_PTY_HOLDER=off` 与 Holder 入口故障时无缝回退进程内 PTY，以及 `host/pty-holder.mjs` 打包与 manifest 校验通过。

## 待定问题

- Phase 1 后续是否需要提供同协议（`PTY_HOLDER_PROTOCOL_VERSION = 1`）的可选薄 Rust PTY Holder 二进制，以进一步压缩低内存 Linux ARM64 / VPS 的常驻内存占用？
- Phase 2 中首批接入 Process Relay 的外部 Agent 适配器清单，以及单回合帧缓冲上限应如何兼顾弱网/慢迁移与内存压力？
- Phase 3A 的 macOS 最低系统版本下限，以及本地自签名开发证书场景下的启用门控策略如何界定？
