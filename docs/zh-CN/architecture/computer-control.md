# Ramulus Computer 电脑控制体系（V2）

[English](../../en/architecture/computer-control.md) · [Host 扩展](host-extensions.md) · [客户端](clients.md) · [架构](../../../ARCHITECTURE.zh-CN.md)

**Ramulus Computer** 是 Ramulus 的全平台桌面观测、低时延视频串流、移动端手势光标与 Agent 自动化闭环系统。其原生 Rust 驱动引擎位于仓库 `native/computer/`（基于开源项目 [`trycua/cua`](https://github.com/trycua/cua) 的 MIT 许可 `libs/cua-driver/rust` 核心独立 Fork 并演化而来），编译为单一自包含二进制 `ramulus-computer`，通过常驻双通道 IPC 与 `apps/host` 通信，并在同一套 Host 权威契约下贯通本机、局域网/Tailscale 与公网 Relay 连接。

## 命名、商标边界与纯 MIT 许可红线

- **产品与扩展标识：** 产品名称为 **Ramulus Computer**，Host 扩展 ID 为 `computer`（`contractVersion: 1`），二进制为 `ramulus-computer`，环境变量统一使用 `RAMULUS_COMPUTER_*` 前缀，Wayland 窗口几何辅助插件为 `winrects@ramulus`，自适应叠层光标主题为 `ramulus.adaptive`。
- **上游署名与历史债清净：** `native/computer/` 原生 Rust 驱动基于 [`trycua/cua`](https://github.com/trycua/cua) 采用 MIT 许可的 `libs/cua-driver/rust` 核心（基线 `v0.75.2`，Copyright (c) 2025 Cua AI, Inc.）独立 Fork 并重命名演化。所有上游 MIT 版权声明完整保留在 [THIRD_PARTY_NOTICES.md](../../../THIRD_PARTY_NOTICES.md)。Ramulus 为独立开源项目，与 Cua AI, Inc. 无从属或背书关系；同时彻底移除第三方商标、遥测、自更新、UniFFI 绑定（`uniffi.toml`）、外部感知客户端（`perception_client*`）、`CUA_DRIVER_*` 环境变量及 `~/.cua-driver/config.json` 运行时配置依赖。
- **100% Permissive 许可红线：** `native/computer/` 与 `apps/host`（含纯 TS WebRTC 库 `werift` 与 `ws`）中的所有依赖与资源必须严格保持 MIT 兼容（`MIT`、`MIT-0`、`Apache-2.0`、`Apache-2.0 WITH LLVM-exception`、`BSD-2-Clause`、`BSD-3-Clause`、`ISC`、`Zlib`、`BSL-1.0`、`CC0-1.0`、`0BSD`、`Unicode-3.0`、`CDLA-Permissive-2.0`、`OpenSSL`），并通过 `cargo-deny`（`native/computer/deny.toml`）与 `native/computer/scripts/check-licenses.mjs` 自动化门禁校验：

| 保留并重构集成（MIT 兼容核心） | 强制剔除或替换 |
| --- | --- |
| `ramulus-computer-contract`、`ramulus-computer-core`、`ramulus-computer-runtime`、`ramulus-computer-macos`、`ramulus-computer-windows`、`ramulus-computer-linux`、`ramulus-computer-uia`、`ramulus-computer-overlay`、`ramulus-computer-motion`、`ramulus-computer` 守护进程与 CLI | `cua-perception` 与 OmniParser/YOLO 模型（**AGPL-3.0-only**，彻底剔除） |
| 全平台原生后端：macOS（AX、ScreenCaptureKit、VideoToolbox、`CGVirtualDisplay`）、Windows（Win32、UIA、D3D11/WGC、Media Foundation）、Linux（PipeWire、X11 MIT-SHM + `XDamage`、动态加载 `libva`/NVENC、AT-SPI、`winrects@ramulus`） | Cua Spaces 与 `cua-driver-bench`（**FSL-1.1-MIT**，彻底剔除） |
| 常驻 UDS / Windows Named Pipe JSON-RPC 2.0 + 二进制 Media Pipe | `uniffi` 绑定（`uniffi.toml`，**MPL-2.0**，彻底剔除） |
| 纯 MIT/标准库路径解析、Host 下发 `daemon.configure` 与矢量/系统徽章渲染 | `dirs`（传递依赖 `option-ext` 为 **MPL-2.0**，替换）；内嵌 `Inter` 字体（**OFL-1.1**，替换） |
| 纯本地运行、零外部网络遥测 | 遥测、自更新、Skill 下载器与 VNC RFB 模块（全部移除） |

## 运行时归属与系统权限模型

1. **Desktop 内嵌托管模式（macOS / Windows / Linux 桌面端主路径）：**
   - Electron 主进程（`apps/desktop`）直接以子进程方式启动内置 `ramulus-computer serve --embedded --socket <ctrl-socket> --media-socket <media-socket>`（绝不经由 `open(1)` 或 LaunchServices 拉起）。
   - 在 macOS 上，子进程保持在 `Ramulus.app` 的 TCC 责任链内，辅助功能与录屏权限直接归属 Ramulus 单一应用，用户只需授权一次、无需第二个独立驱动 App。
   - Electron 通过 `RAMULUS_COMPUTER_SOCKET` 与 `RAMULUS_COMPUTER_MEDIA_SOCKET` 将私有端点交给本地 Host。应用退出时，在 `before-quit` 的 3,000 ms 预算内完成会话关闭、通过 `virtual_display::restore_windows_on_exit()` 将虚拟屏上存活窗口安全归还主屏，并优雅终止内嵌守护进程。
2. **Headless / 独立 Host 模式（CLI、服务端与无界面开发兜底）：**
   - 当不存在 Desktop 托管的内嵌驱动端点时，`apps/host` 解析 `RAMULUS_COMPUTER_BIN` 或打包路径中的 `ramulus-computer` 二进制自行托管私有守护进程生命周期；无图形会话环境诚实回报 `unsupported` 或 `unavailable`。

## 四个统一架构内核

Ramulus Computer V2 严格避免多端、多网络割裂实现，收口为四个统一内核：

1. **Rust 侧统一 `StreamEngine` 与薄 `NativeVideoSource` 后端（`ramulus-computer-core/src/stream_engine.rs`）：**
   - 唯一一份 `StreamEngine` 负责多订阅者引用计数扇出、VFR 动态节拍（`0–60` / `120` FPS，静止 `0 FPS`）、脏区跳过、**默认 650 ms 静止无损锐化补帧（`LOSSLESS_REFRESH`，可通过 `losslessDelayMs` 在 `50–5000 ms` 间配置）**、画面稳定后按需补发放大区域的 **ROI 高清帧（`ROI_REFRESH`）**、ABR 码率反馈、`geometryEpoch` 原子打标、32 字节 `RMC2` 帧头封包，以及 **30 秒无观看自动释放编码器**（空闲时 `0%` GPU、`< 0.2%` CPU）。
   - 三端 crate 仅实现薄 `NativeVideoSource` Trait：
     - **macOS（`ramulus-computer-macos`）：** 单路持久化 `SCStream`（窗口 `desktopIndependentWindow` 或虚拟屏 `SCDisplay`）与 `damage_watch` 合并；NV12 `CVPixelBuffer` 零拷贝直入 VideoToolbox `VTCompressionSession`（`RealTime = true`、`PrioritizeEncodingSpeedOverQuality = true`、`MaxFrameDelayCount = 0`、`AllowFrameReordering = false`、GPU 缩放、`showsCursor = false`、排除 overlay 窗口）；快速 NV12→PNG（`CompressionType::Fast`、`FilterType::Sub`）；无打扰 `CGVirtualDisplay` 拓扑在会话级 `CGBeginDisplayConfiguration` 事务中锁定全部物理屏幕原始坐标并将虚拟屏停靠在独立外角（1px 角接触、零重叠，支持 `auto` / `bottom_right` / `bottom_left` / `top_right` / `top_left`）；配套 `kCGSessionEventTap` **指针防护（Cursor Guard，`cursor_fence.rs`，按住 `Control+Option` 可主动跨屏）** 拦截实体鼠标误入虚拟屏，配合零抑制（`localEventsSuppressionInterval = 0.0`）原子 `ViewerPointerRestore` 与零睡眠人类直控输入、动态 `resize()` 及级联窗口归还；`cursor.hit_test` 置于 `spawn_blocking` 避免阻塞异步视频管道。
     - **Windows（`ramulus-computer-windows`）：** 进程单例 `ID3D11Device`（`OnceLock` 多线程保护）+ 持久化 `Direct3D11CaptureFramePool` + 事件驱动 `FrameArrived`（`tokio::sync::Notify`，消除 50 ms sleep 轮询）；D3D11 Video Processor GPU 直转 NV12 进入 Media Foundation 硬件 MFT（NVENC / QuickSync / AMF），无硬编时自动回退 WARP + 分块无损帧；Win11 隐藏采集黄框与光标；UIA `pointer_shape.rs` 接入 `cursor.hit_test`。
     - **Linux（`ramulus-computer-linux`）：** Wayland 持久化 PipeWire DMA-BUF/`MemFd` 流或 X11 MIT-SHM + `XDamage` 脏矩形流；通过 `libloading` 动态加载系统 `libva`（VA-API）/ NVENC（零 GPL 静态链接），无硬编时回退分块无损/JPEG 或系统 `libopenh264`；配套重命名插件 `winrects@ramulus`。
2. **传输无关统一协议 `ComputerControlProto` 与 32 字节 `RMC2` 帧头（`packages/core/src/computer.ts`）：**
   - 每帧媒体数据均以严格的 **32 字节小端序 `RMC2` 帧头** 开头（`COMPUTER_FRAME_MAGIC = 0x524d4332`，单帧上限 8 MiB，最大分辨率维度 4096）：
     - `0..4`（`u32 LE`）：`magic`（`0x524d4332`）
     - `4..5`（`u8`）：`version`（`1`）
     - `5..6`（`u8`）：`codec`（`0 = h264_annexb`、`1 = hevc_annexb`、`2 = webp_lossless`、`3 = png_lossless`、`4 = jpeg`）
     - `6..7`（`u8`）：`flags`（`0x01 KEYFRAME`、`0x02 LOSSLESS_REFRESH`、`0x04 ROI_REFRESH`、`0x08 CONFIG_CHANGE`）
     - `7..8`（`u8`）：`reserved`（`0`）
     - `8..12`（`u32 LE`）：`frameSeq`
     - `12..16`（`u32 LE`）：`geometryEpoch`
     - `16..18`（`u16 LE`）：`width`
     - `18..20`（`u16 LE`）：`height`
     - `20..24`（`u32 LE`）：`payloadLen`
     - `24..32`（`u64 LE`）：`captureTsUs`（微秒单调采集时间戳，用于端到端 G2G 时延遥测）
   - Binary WS 与 Relay HTTP 分块流共用数据包分帧 `[u8 packetType][u32_le payloadLen][payload]`：`0x01` 媒体帧（`[32B RMC2 + 编码载荷]`）、`0x02` UTF-8 控制消息 JSON、`0x03` 定长 **20 字节 `cursor.pose` 二进制帧**（`magic 0x50`、`version 1`、`action u8`、`actorIndex u8`、`nx f32 LE`、`ny f32 LE`、`rotationRad f32 LE`、`seq u32 LE`）。
3. **前端单内核渲染与手势引擎（`packages/workbench-ui/src/computer/`）：**
   - `<ComputerCanvas>` 优先申请低延迟硬件解码（`prefer-hardware`，静止稀疏帧先执行无损 `flush()` 再考虑降级软解），并对视频帧与无损补帧统一使用视口匹配画布像素尺寸，彻底消除静止补帧引发的 Canvas 显存反复重分配。如果两秒后仍没有可播放的首帧，前台查看器会在支持时请求关键帧并通过会话检查获取预览；流帧呈现后立即结束预览采集。准时到达的帧立即绘制；突发帧在下一动画帧绘制最新待渲染帧，并及时释放被替换的旧帧。断线重连期间保留最后显示的画面。当更新的帧已经就绪时，会丢弃更早的无损补帧。WebRTC 轨道由浏览器 `<video>` 合成。
   - `<GestureCursorEngine>` 在常规桌面鼠标模式下直接复用零延迟原生 OS 硬件光标（通过 `cursor.hit_test` 动态映射 CSS 形态，绝不隐藏或丢失指针），仅在触控板、直接点触、指针锁定与 Agent 光标场景渲染矢量 SVG 光标；远端主机与指针锁定支持实时 `pointer_down`/`pointer_move`/`pointer_up` 拖拽，本机虚拟屏延迟拖拽提供即时轨迹虚线预览，并在首次点击自动接管后无缝重放该次点击。
4. **直接激活 `native/computer/` 已有核心资产：**
   - 直接复用并激活仓库内已有的 `virtual_display.rs`、`pointer_shape.rs`、`damage_watch.rs` / `damage_settle.rs`、`fast_path`、`batch_tools`（`run_steps`）、QuickJS 沙箱（`run_script`）、`ramulus-computer-overlay` 与 `ramulus-computer-motion`。

## 智能零配置默认值（Smart Auto）与三层渐进式配置

- **Smart Auto 开箱默认行为（`ComputerSettings`）：**
  - **智能无打扰隔离（`mode: "smart"`）：** 单窗口操作默认后台无抢焦投递（`delivery_mode: "background"`）；需要多窗协作或前台渲染的 Agent 任务在 macOS 自动拉起并复用 Agent 专属 `CGVirtualDisplay`（`1440×900` 或匹配当前分屏），会话结束后自动销毁并归还存活窗口。
  - **自适应串流画质（`qualityPreset: "auto"`）：** Host 默认目标为 60 FPS。「高帧流畅」最高请求 120 FPS，「省流」请求 15 FPS。观看端重连后继续使用会话保存的档位。在 macOS 上，「自动」与「高帧流畅」使用采集目标的实际像素，最高 2880×1800，「极致清晰」最高 3840×2400。「高帧流畅」可向守护进程创建的虚拟显示器请求 120 Hz。macOS 会依据可读取的显示器刷新率限制编码帧率，超过 1080p 的 H.264 最高为 60 FPS。传输和客户端刷新节拍也会限制实际显示帧率。
  - **移动端默认手势触控板：** 打开即进入触控板光标跟随模式，首次展示 3 秒微提示、触屏即消。
  - **大白话设备授权开关：** 配对新设备时提供 **查看电脑画面**（`computer.view`）与 **接管操控电脑**（`computer.control`）直观开关。
  - **实时系统权限引导：** 缺少 macOS 辅助功能或录屏权限时弹出 `.dlg.wiz` 引导向导，Daemon 推送 `permissions.changed` 事件后即时点亮绿灯并进入画面。
  - **默认安全护栏：** 密码输入框（`AXSecureTextField` / `UIA_IsPassword`）、钥匙串与密码管理器默认对 Agent 拦截并柔和转交人工 `handoff`。
- **三层渐进式设置体系：**
  - **L1（画布内悬浮控件）**在桌面和平板上提供目标切换、随状态切换的接管或仅观看，以及紧急停止（`⌘⇧.` 或连按三次 Esc）。等待人工交接时，接管操作位于交接横幅中。可从电脑页页眉或工作台查看器工具栏进入沉浸全屏。画面缩放、分辨率、链路、画质、输入和会话工具可以从控制栏菜单打开。录制时，主栏会显示停止录制按钮。手机上的手势工具条保留了便于单手操作的触控和缩放入口。
  - **L2（`Settings › Host › Ramulus Computer`）：** 严格使用 `WizardOptionCard`、`WizardToggleList` 与 `RangeSlider`（零裸 `<select>`）组织为 5 组：工作隔离与虚拟屏、显示与串流体验、移动端与触控手势、Agent 自动化与安全围栏（可视化敏感 App 列表、QuickJS 开关、动作速率上限、自动 `handoff`、自动录屏）、自适应光效光标（带实时互动预览框）。
  - **L3（默认折叠的高级与性能调优抽屉）：** 实时性能诊断仪表盘（`FPS`、`encodeUs`、`decodeMs`、`RTT`、`encoder`、`dropped`、`loss`）、一键恢复默认，以及 `transportLock`、`queueDepth`、码率上下限、关键帧间隔、`RAMULUS_COMPUTER_*` 输入节奏、`fastPath`、`axMaxElements`/`axMaxDepth`、截图编码与 `idleEncoderReleaseS` 微调。

## 移动端手势移动光标与动效系统

移动端（Phone `390×844` / Tablet `820×1180` / 触屏 Web）由 `<GestureCursorEngine>` 与 `ballistics.ts` 统一驱动：

- **三种操控模式：** **手势触控板**（默认全画面隐形相对触控板）、**直接点触**（绝对坐标点按）与 **缩放漫游**（纯观摩防误触）。
- **120 Hz / rAF 物理加速度曲线（`ballistics.ts`）：** 基于手指滑动速度 $v$（$\text{pt/s}$）计算平滑分段 S 型增益：微移精瞄区（$v < 180$）$0.55\times\text{–}0.85\times$、常规巡航区（$180 \le v \le 650$）$1.0\times\text{–}1.4\times$、跨屏速划区（$v > 650$）最高 $2.4\times$，叠加用户灵敏度（`0.5×–2.5×`），并在 `prefers-reduced-motion` 下保持确定响应。
- **完整多点手势文法：**
  - 单指滑动 → 相对移动光标 + 放大 `> 115%` 时边缘 18% 自动推屏；单指轻点/双击 → 左键单击/双击 + 同心水波纹 + 轻震。
  - 单指 `Tap-and-Hold-Drag`（轻点后不抬起再滑）→ `pointer_down` + 抓握胶囊指示 + 边缘自动滚屏，松手抬起 `pointer_up`。
  - 单指原地长按 400 ms → 精密圆镜放大镜（`2.5×`、上偏 `64 px`、`--radius-round`、`--glass-rim`）或右键菜单。
  - 双指轻点 → 右键单击 + 暖琥珀双环 + 中等震动；双指平行滑 → 双轴平滑滚轮 + 惯性动量；双指捏合 → 以指心为锚点 `100%–400%` 缩放 + 毛玻璃比例胶囊。
  - 三指轻点 → 可配（`中键` / `唤出键盘` / `切换模式`）；三指上下滑 → 展开/收起悬浮功能键坞；三指左右扫 → 可配（`前进后退` / `切换标签` / `无`）。
- **原生光标变形与感官工艺：**
  - 进入触控板模式即显示光标。画面、光标叠层和输入坐标以同一视口为基准缩放和平移。当前控制端可按视口的宽高比调整虚拟显示器，软键盘打开期间保持分辨率稳定。
  - 通过 `cursor.hit_test` 复用 `PointerShapeBackend::hit_test`，**完全不移动物理鼠标** 即可返回语义光标形态（`default`、`text`、`pointer`、`grab`、`grabbing`、`ns-resize`、`ew-resize` 等）与命中元素 `elementRect`，前端按元素矩形本地缓存实现零重复查询与瞬间光标变形。
  - 可选 **目标微磁吸** 在低速进入小尺寸可点击元素（`< 36 px`）时提供柔和光晕与轻粘滞阻尼。
  - **触点微光（Touch Halo）**、**点击水波纹（Click Ripple）**、**拖拽状态胶囊（Drag Pill）**、**精密放大镜（Precision Loupe）** 与分级触觉震动（Capacitor `WorkbenchPlatform.haptics` + Web `navigator.vibrate` 兜底）严格沿用 `DESIGN.md` 令牌。
  - **视口跟随与手势防冲突：** 监听 `visualViewport` 实现软键盘智能避让；激活交互态画布标记 `data-computer-swipe-lock="true"`，使 `Shell.tsx` 豁免左边缘滑移以防止误触返回 Hub（同时保留顶栏返回按钮）；**Agent 追焦镜头** 在旁观时柔和追踪 `cursor.pose`，手指触屏即让权。
  - **悬浮功能键坞（`FloatingGestureDock.tsx`）：** 边缘吸附毛玻璃状态胶囊，轻点或三指上滑展开（`--motion-surface: 180ms`），提供快捷操控排、横向滑动桌面键排与 **粘滞修饰键**（`⌘`、`⌃`、`⌥`、`⇧` 单击粘滞下一键、双击常锁）。

## 双通道常驻 IPC 与三路径自适应传输

1. **Daemon ↔ Host 双通道常驻 IPC（`apps/host/src/computer/ipc-client.ts` + `ramulus-computer-core/src/ipc_v2.rs`）：**
   - **Control Channel（UDS / Windows Named Pipe）：** `u32_be length`（上限 16 MiB）+ UTF-8 JSON-RPC 2.0，支持并发乱序请求 `id`、`$/cancel` 取消与服务端主动通知 `notify`（`permissions.changed`、`targets.changed`、`cursor.pose`、`stream.stats`、`damage.event`）。核心方法涵盖 `daemon.hello`、`daemon.configure`、`permissions.status/request`、`targets.list/subscribe`、`display.create/list/resize/remove`、`stream.open/reconfigure/request_idr/close`、`input.pointer/key/text`、`cursor.hit_test` 与 `agent.tool`。
   - **Media Channel（独立二进制 UDS / Named Pipe）：** 发送 `u32_le streamIdLen + utf8 streamId` 握手后持续流式推送原始 `[32B RMC2 帧头][payloadLen]` 数据，彻底零 Base64、零 JSON 开销。订阅者队列丢失视频帧后，只有该订阅者等待新的关键帧。
   - `stream.stats.pipeline` 分别报告 macOS 采集帧率、提交编码帧率、完成编码帧率和平均编码耗时。画面变化通知独立于视频传输，合并至约 30 Hz。macOS 在后台生成静止无损补帧，画面提前恢复运动时会丢弃该补帧。
2. **Host `MediaBroker` 与 `ComputerSessionClient` 三路径自动协商：**
   - **路径 A — 直连 Binary WebSocket + WebCodecs：** 客户端调用已鉴权的 `POST /api/computer/sessions/:id/stream-ticket` 获取一次性、30 秒有效的票据（在 `MediaBroker` 中以 SHA-256 哈希存储）。连接升级时校验 `Origin` 并绑定 `DeviceGrant`。`ramulus-computer-flow-v1` 子协议通过累计确认 `stream.frame_ack` 限制每个观看端尚未确认的媒体数据量。观看端可以附上实测的 60 或 90 FPS 显示上限。Host 只在该观看端独自观看时应用上限，第二个观看端加入后恢复所选采集帧率。拥塞丢帧后从新的关键帧恢复。
   - **路径 B — 局域网 / Tailscale WebRTC（`werift` 纯 TypeScript 实现）：** 通过 `POST /api/computer/sessions/:id/webrtc/offer` 与 `/webrtc/ice` 协商，发送 H.264 Annex-B RTP，并通过 TWCC 和限频的 PLI 处理反馈与关键帧恢复。数据使用可靠的 `control` 通道和无序的 `telemetry` 通道。连接完成后 Host 才订阅采集，未完成的握手在 10 秒后释放。局域网与私网路由不使用公网 STUN。Relay 从 HTTP 启动，经过鉴权准备和[单独同意](viewer-streaming.md)后，可尝试公网 STUN 直连或仅用 TURN 的中继试点。ICE 默认限时 2 秒。浏览器通过视频元素显示画面，截图和暂停保留画面时复制到 Canvas。
   - **路径 C — Relay 与直连回退的 HTTP 串流（基于 `RelayHttpChannel` HTTP 流式传输）：** 路径 C 通过 `GET /api/computer/sessions/:id/stream-http` 分块下发 `[u8 packetType][u32_le payloadLen][payload]`，通过 `POST /api/computer/sessions/:id/control` 上行控制。按字节限制的队列吸收短时突发流量。观看端拥塞时丢弃过期差分帧，并从新的关键帧恢复预测链。普通 HTTP 单人观看时背压可逐级下调至 5 FPS。有效免费权益下的 Relay Lite 最多每 2 秒发送一幅独立画面，不转发局部补帧。第二个观看端加入后，共享采集恢复选定的帧率和码率。
   - 工作台后台标签页释放视频订阅并保留最后一帧。其他观看端可以继续使用共享的采集流。
   - 自动模式下，支持 WebCodecs 的高刷新率观看端在兼容的直连 Host 路由上优先尝试二进制 WebSocket。HTTPS 页面会跳过非回环地址上的明文 WebSocket，即使已锁定 WebSocket。此时自动模式先尝试 WebRTC，失败后使用 HTTP 串流。锁定 WebSocket 时直接在当前路由上回退到 HTTP 串流。二进制观看端会依据带内参数集中的 Profile 与 Level 配置解码器，并在预测链出现缺口时请求关键帧。

## 低时延输入管线、Host 权威与 Workbench 产品界面

- **Viewer 输入**：渲染器根据实际画面区域及其缩放、平移计算指针坐标。留黑区域不会转发点击或滚轮。普通手势在释放时生成点击或拖拽，远程或指针锁定时可实时发送按下、移动与抬起。Client SDK 对三条传输路径的输入保序，合并连续的悬停移动和相邻滚轮增量。WebSocket 和 WebRTC 返回 Host 处理结果。Host 与原生驱动在分发前校验目标身份及几何，Viewer 会显示拒绝原因，且不会重放操作。
- **Host 权威（`ComputerCoordinator` 与 SQLite `SCHEMA_VERSION = 25`）：** 持久化 `computer_sessions`、`computer_audit_events` 与 `computer_settings`（基于 `v17` 基线提供滚动备份与顺序前向迁移）；强制单写者 `ComputerInputLease`、人类毫秒级抢占、`revokeOnDisconnect`、`input_unknown` 确定性撤租并落库审计（`outcome: "unknown"`）、`ComputerSettings.safety` 安全围栏（以及 Companion 轮次可选的 `CompanionTokenPrincipal.computerScope`）、`autoHandoffOnSensitive`（`handoff_waiting` + `computer.handoff.requested`）以及全局急停（立即撤租并向在途调用发送 `$/cancel`）。
- **Workbench 界面与 `ramulus.adaptive` 主题：**
  - 一等分屏标签页 `computer:<sessionId>`（`FLEX_TYPES`），具备工作态呼吸边框（`agent_acting` 呈现品牌/翡翠色呼吸边并遵循 `prefers-reduced-motion`，`human_control` 状态徽标，`emergency_stop` 瞬时冻结回执）。
  - 对话流 `computer_activity` 实况卡（`OrchestrationCards.tsx` / `ComputerLiveCard.tsx`），支持一键「分屏观看」「立即接管」与 Handoff 人工恢复。
  - `.dlg.wiz` 权限与目标选择向导（`ComputerWizard.tsx`）以及 `ComputerAnnotationDock.tsx`（与 `BrowserCaptureDock.tsx` 共享绘制原语），支持在画面上框选批注并连同高清截图、归一化坐标与 `cursor.hit_test` AX 上下文一键交给 Agent。
  - 叠层主题 `ramulus.adaptive` 默认采用与 Workbench 一致的翡翠强调色（`#2f6b55`，通过 `daemon.configure` 动态跟随 6 套主题），物理屏默认 `capture_exclusion = true`，前端以 120 Hz 矢量重绘 60 Hz `cursor.pose`。

## Agent 闭环集成（Skill + CLI + Profile）

遵循 [Skill + CLI 与递归编排](skill-cli-system.md) 体系：

- **统一 `permissionMode` 与硬红线安全围栏（`packages/core/src/agent-access.ts`、`apps/host/src/application/agents/access.ts`）：** 交互式工作区会话（`ask`、`auto`、`full`）在其工作区/同仓库家族可见性范围内（由 `ComputerCoordinator.assertSessionVisible` 统一校验）可观测并操作 Computer 会话（显示器、AX/输入动作、批处理与 QuickJS 脚本；Host 托管的 Browser 自动化独立使用 `ramulus browser` 与 `/api/browser/*` 路由）。`read-only` 会话仅限只读观测（`status`/`targets`/`inspect`/`wait`），阻断会话开关/更新、虚拟屏变更以及全部动作/脚本路由；非代码写领域围栏（`scopeFence`）完全禁止 Computer 访问。所有 Agent 电脑操控始终受**不可松动的硬红线**保护：人类专属控制（`computer.emergencyStop`、`computer.handoff.resume`、`computer.session.resume`、`computer.settings.update`、物理屏隐私幕布以及剪贴板/文件/审批接口）、人类毫秒级抢占租约、`ComputerSettings.safety` 安全围栏（`sensitiveAppBlocklist`、`blockPasswordFields`、`maxActionsPerMinute`、`autoHandoffOnSensitive`、`allowQuickJs`，以及面向 Companion 轮次的 `CompanionTokenPrincipal.computerScope`）。`HostCapacitySnapshot.platform.tags` 自动上报 `computer:ready`、`display:virtual` 与 `encoder:<active>` 用于跨 Host Peer 调度。
- **12 个 `ramulus computer` CLI 命令族（`apps/cli/src/commands/computer.ts`）：** 全部经由 `@ramulus/client` 执行、遵守 Pinned Agent Mode、支持 `--json` 统一信封与确定性退出码（越权/敏感拦截返回 `3`，未知结果返回 `5`，超时返回 `6`）：
  1. `status` · 2. `targets` · 3. `session list|open|close|resume` · 4. `display create|list|resize|remove` · 5. `inspect`（返回紧凑 AX 树、`element_token` 与 `--since <rev>` 增量 diff；按需 `--screenshot` 写会话私有文件并返回 `screenshotPath`，绝不将 Base64 塞入 stdout）· 6. `act`（语义优先 `element_token` / 菜单 / 设值）· 7. `click|type|key|hotkey|scroll|drag` · 8. `batch`（最多 64 步 `run_steps` + 增量 AX diff）· 9. `script`（QuickJS 无网无文件 `run_script`）· 10. `wait`（事件驱动 `damage.event`）· 11. `handoff`（挂起并通过 Host SSE 阻塞等待人类交还）· 12. `record start|stop`（硬件录制 MP4 证据以对接 `ramulus agent report --artifact`）。
- **经由 `ramulus-env` 发现的内置 `ramulus-computer` Skill（`builtins/`）：** `ramulus-computer` 通过零安装 `ramulus-env` 系统 Skill 路由器始终按需可见（顶层提示词开销恒为 `O(1)`，零修改用户主目录与仓库），不再依赖条件物化门控；所有交互式工作区会话以及内置 `builder` / `coordinator` 角色均可直接在各 Suite 中调用虚拟屏完成端到端 GUI 验收，无需额外拆分专职界面验收角色。

### 指定目标录制 MP4

当 `computer status --json` 返回 `data.capabilities.targetedRecording` 时，有 Computer 控制权限的 Agent 可以从 `computer targets --json` 中选取实体显示器、虚拟显示器或单个窗口。Host 从会话解析显示器 ID 或窗口 ID 与进程 PID，macOS 驱动在采集前核验身份。同一时间由一个会话持有录制器。用开始时返回的 `data.sessionId` 停止录制，并读取最终的 `data.path`。

macOS 默认使用 30 FPS、H.264 和标准画质。`--fps 60` 和 `--fps 120` 可请求更高的采集帧率。`--quality high` 会根据编码格式、像素数量和帧率提高码率预算。`--codec hevc` 可提高压缩效率，但需要播放端支持。仅守护进程自建的虚拟显示器可自动切到 120 Hz，实体屏的刷新设置保持不变。无声视频保留画面的实际像素和原始时间间隔，包括静止时长。可对比 `video.targetFps` 与 `video.averageFps`、`video.sourceFrames` 与 `video.frames`。`video.droppedFrames` 只统计编码器来不及接收的帧。驱动不会为达到目标帧率而补帧。

## 端到端性能目标与验收标准

以下为设计目标。实测需分开记录采集、呈现、输入确认和首个对应画面，并注明网络条件与实际载体。详见[中继与 Viewer 串流改造方案](relay-modernization.md)及[Viewer 串流重构提案](viewer-streaming.md)。

| 验收维度 | 本机桌面（macOS / Win / Linux） | 局域网 / Tailscale | 公网 Relay / 移动端 |
| --- | --- | --- | --- |
| **动态帧率（VFR）** | 默认 60 FPS，「流畅」档采集目标为 120 FPS | 默认 60 FPS，显示帧率随设备和网络变化 | 普通 HTTP 按背压调节，Lite 预览上限 0.5 FPS |
| **玻璃到玻璃延迟（G2G）** | `< 22 ms`（`P50 ~12 ms`） | `< 45 ms`（UDP P2P） | `110 ms` 为低延迟网络下的连续视频目标，Lite 单测预览新鲜度 |
| **人类输入反馈** | `< 10 ms` | `< 28 ms` | `RTT` 加排队与处理时间，单列本地预测 |
| **静态文字清晰度** | 默认静止 `650 ms` 触发 `LOSSLESS_REFRESH`（`50–5000 ms` 可配） | 默认 `650 ms` 补发无损帧（最低可配至 `50 ms`） | 当前放大补帧请求仅用于直连 WS，Lite 跳过 |
| **空闲资源占用** | `0%` GPU / `< 0.2%` CPU（30 s 释放编码器） | 同左 | 同左 |
| **Agent 与安全门禁** | AX `< 50 ms`；`batch`/`script` 降 5–10× 轮次；越权/密码框返回退出码 `3`；断线与 `input_unknown` 确定性撤租；覆盖 6 主题明暗与 `390×844` / `820×1180` / `1440×900` 全端验收 | 同 Host 权威 | 手机端实时旁观 + 一键手势接管与交还续跑 |
