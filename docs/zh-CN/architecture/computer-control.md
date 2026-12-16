# Ramulus Computer 电脑控制体系（V2）

[English](../../en/architecture/computer-control.md) · [Host 扩展](host-extensions.md) · [客户端](clients.md) · [架构](../../../ARCHITECTURE.zh-CN.md)

**Ramulus Computer** 是 Ramulus 的全平台桌面观测、低时延视频串流、移动端手势光标与 Agent 自动化闭环系统。其原生 Rust 驱动引擎位于仓库 `native/computer/`（基于开源项目 [`trycua/cua`](https://github.com/trycua/cua) 的 MIT 许可 `libs/cua-driver/rust` 核心独立 Fork 并演化而来），编译为单一自包含二进制 `ramulus-computer`，通过常驻双通道 IPC 与 `apps/host` 通信，并在同一套 Host 权威契约下贯通本机、局域网/Tailscale 与公网 Relay 连接。

## 命名、商标边界与纯 MIT 许可红线

- **产品与扩展标识：** 产品名称为 **Ramulus Computer**，Host 扩展 ID 为 `computer`（`contractVersion: 1`），二进制为 `ramulus-computer`，环境变量统一使用 `RAMULUS_COMPUTER_*` 前缀，Wayland 窗口几何辅助插件为 `winrects@ramulus`，自适应叠层光标主题为 `ramulus.adaptive`。
- **上游署名与历史债清净：** `native/computer/` 原生 Rust 驱动基于 [`trycua/cua`](https://github.com/trycua/cua) 采用 MIT 许可的 `libs/cua-driver/rust` 核心（基线 `v0.75.2`，Copyright (c) 2025 Cua AI, Inc.）独立 Fork 并重命名演化。所有上游 MIT 版权声明完整保留在 [THIRD_PARTY_NOTICES.md](../../../THIRD_PARTY_NOTICES.md)。Ramulus 为独立开源项目，与 Cua AI, Inc. 无从属或背书关系；同时彻底移除第三方商标、遥测、自更新、UniFFI 绑定（`uniffi.toml`）、外部感知客户端（`perception_client*`）、`CUA_DRIVER_*` 环境变量及 `~/.cua-driver/config.json` 运行时配置依赖。
- **100% Permissive 许可红线：** `native/computer/` 与 `apps/host`（含纯 Rust WebRTC `str0m` + `dimpl` + `str0m-rust-crypto`、纯 Rust `rusty-opus` BSD-3-Clause 与 `ws`）中的所有依赖与资源必须严格保持 MIT 兼容（`MIT`、`MIT-0`、`Apache-2.0`、`Apache-2.0 WITH LLVM-exception`、`BSD-2-Clause`、`BSD-3-Clause`、`ISC`、`Zlib`、`BSL-1.0`、`CC0-1.0`、`0BSD`、`Unicode-3.0`、`Unlicense`），并通过 `cargo-deny`（`native/computer/deny.toml`）与 `native/computer/scripts/check-licenses.mjs` 自动化门禁校验：

| 保留并重构集成（MIT 兼容核心） | 强制剔除或替换 |
| --- | --- |
| `ramulus-computer-contract`、`ramulus-computer-core`、`ramulus-computer-runtime`、`ramulus-computer-macos`、`ramulus-computer-windows`、`ramulus-computer-linux`、`ramulus-computer-uia`、`ramulus-computer-overlay`、`ramulus-computer-motion`、`ramulus-media-core`、`ramulus-media-rtc`、`ramulus-media-transport`、`ramulus-media-browser`、`ramulus-relay-core`、`ramulus-computer` 守护进程与 CLI | `cua-perception` 与 OmniParser/YOLO 模型（**AGPL-3.0-only**，彻底剔除）；JS `werift`（已退役并由原生 Rust `str0m` 取代） |
| 全平台原生后端：macOS（AX、ScreenCaptureKit、VideoToolbox）、Windows（Win32、UIA、D3D11/WGC、Media Foundation）、Linux（PipeWire、X11 MIT-SHM + `XDamage`、动态加载 `libva`/NVENC、AT-SPI、`winrects@ramulus`） | Cua Spaces 与 `cua-driver-bench`（**FSL-1.1-MIT**，彻底剔除） |
| 常驻 UDS / Windows Named Pipe JSON-RPC 2.0 + 二进制 Media Pipe | `uniffi` 绑定（`uniffi.toml`，**MPL-2.0**，彻底剔除） |
| 纯 MIT/标准库路径解析、Host 下发 `daemon.configure` 与矢量/系统徽章渲染 | `dirs`（传递依赖 `option-ext` 为 **MPL-2.0**，替换）；内嵌 `Inter` 字体（**OFL-1.1**，替换） |
| 纯本地运行、零外部网络遥测 | 遥测、自更新、Skill 下载器与 VNC RFB 模块（全部移除） |

## 运行时归属与系统权限模型

1. **Desktop 内嵌托管模式（macOS / Windows / Linux 桌面端主路径）：**
   - Electron 主进程（`apps/desktop`）直接以子进程方式启动内置 `ramulus-computer serve --embedded --socket <ctrl-socket> --media-socket <media-socket>`（绝不经由 `open(1)` 或 LaunchServices 拉起）。
   - 在 macOS 上，子进程保持在 `Ramulus.app` 的 TCC 责任链内，辅助功能与录屏权限直接归属 Ramulus 单一应用，用户只需授权一次、无需第二个独立驱动 App。
   - Electron 通过 `RAMULUS_COMPUTER_SOCKET` 与 `RAMULUS_COMPUTER_MEDIA_SOCKET` 将私有端点交给本地 Host。应用退出时，在 `before-quit` 的 3,000 ms 预算内关闭会话并终止内嵌守护进程。
2. **Headless / 独立 Host 模式（CLI、服务端与无界面开发兜底）：**
   - 当不存在 Desktop 托管的内嵌驱动端点时，`apps/host` 解析 `RAMULUS_COMPUTER_BIN` 或打包路径中的 `ramulus-computer` 二进制自行托管私有守护进程生命周期；无图形会话环境诚实回报 `unsupported` 或 `unavailable`。

## 四个统一架构内核

Ramulus Computer V2 严格避免多端、多网络割裂实现，收口为四个统一内核：

1. **统一 Rust 媒体内核（`ramulus-media-core`、`ramulus-media-rtc`、`ramulus-media-transport`）与薄 `NativeVideoSource` 后端（`ramulus-computer-core/src/stream_engine.rs`）：**
   - 唯一一份零拷贝 `StreamEngine` + `SubscriberHub` 调度器负责按订阅者能力掩码按需开关无损 PNG 与音频编码、`RenditionGraph`（单次 OS 采集 → 最多 2 路按需硬编 + 零额外编码预览 Tap + 10 秒空闲释放）、`ResolutionFpsScheduler`（macOS Smooth 动态将 Retina H.264 `2880×1800` 缩放至 `1728×1080@120` 并保留 HEVC `2880×1800@120`，带 1.5 秒防抖）、统一 `BweController`（220 ms 稳定高 RTT 零误降级）、原像素 BGRA 清晰细节补帧（`LOSSLESS_REFRESH`/`ROI_REFRESH`/`CLEAR_DETAIL`，SIMD BGRA→RGB）、原子 `geometryEpoch` 打标、`RMC2 v2` 64 字节帧头（兼容 v1 32 字节），以及 **30 秒空闲编码器释放**。
   - 三端 crate 仅实现薄 `NativeVideoSource` Trait：
     - **macOS（`ramulus-computer-macos`）：** 单路持久化 `SCStream` 与 `damage_watch` 合并；NV12 `CVPixelBuffer` 零拷贝直入 VideoToolbox（含按需第二档硬编）；非阻塞 `SCStream` 音频直编 `rusty-opus` 48 kHz 立体声 64 kbps + DTX；原始分辨率 4:4:4 BGRA ROI 裁剪 + 四像素展开 NEON/AVX2 RGB 转换。显示器输入使用全局逻辑坐标，画面采集和录屏不会切换显示模式。
     - **Windows（`ramulus-computer-windows`）：** 进程单例 `ID3D11Device` + 持久化 `Direct3D11CaptureFramePool` + 事件驱动 `FrameArrived`；D3D11 VideoProcessor 单纹理双路 GPU 缩放进入 Media Foundation 硬件 MFT，补齐原像素 BGRA ROI、WASAPI Loopback → Opus 与 `StreamPipelineStats`；UIA `pointer_shape.rs` 接入 `cursor.hit_test`。
     - **Linux（`ramulus-computer-linux`）：** Wayland 持久化 PipeWire DMA-BUF/`MemFd` 流或 X11 MIT-SHM + `XDamage` 脏区 ROI 裁剪；通过 `libloading` 运行时动态加载系统 `libva.so.2` / `libnvidia-encode.so.1` / `libopenh264.so.7`（仅首帧自检通过后才广告 `"h264"`），PipeWire 音频编码为 Opus，配套 `winrects@ramulus` GNOME 辅助模块。
2. **传输无关统一协议 `ComputerControlProto` 与 `RMC2 v2` 64 字节帧头（`packages/core/src/computer.ts`、`ramulus-media-core/src/frame.rs`）：**
   - 媒体帧使用小端序 `RMC2` 帧头（`COMPUTER_FRAME_MAGIC = 0x524d4332`，同时兼容 v1 32 字节与 v2 64 字节扩展头，携带 `sourceKind`、`renditionId`、`extFlags`、`baseFrameSeq`、`regionRev`、`encodeUs`、`captureToSendUs`、`viewportWidth`、`viewportHeight`、`scrollX`、`scrollY` 与 `zoomX1000`）。
   - Binary WS 与 Relay HTTP 分块流共用数据包分帧 `[u8 packetType][u32_le payloadLen][payload]`：`0x01` 媒体帧、`0x02` UTF-8 控制 JSON、`0x03` 定长 20 字节 `cursor.pose` 二进制帧与 `0x04` 音频帧。
3. **前端单内核渲染与手势引擎（`packages/workbench-ui/src/computer/`）：**
   - `<ComputerCanvas>` 通过 Dedicated Worker + `OffscreenCanvas`（`computer-decode-worker.ts`，不支持环境自动平滑回退主线程 `VideoDecoder`）在独立线程完成 H.264/HEVC 解码与绘制，落地三层防残影合成器（Layer 0 硬件视频 / Worker 离屏画布 / WebRTC `<video>`；Layer 1 原始像素清晰细节画布，任意新运动帧或几何/代次变化立即清零防残影；Layer 2 光标与批注），支持 WebRTC 原生 Opus 音轨与 WebCodecs Opus 解码（`computer-audio.ts`），并在真实呈现后回传 `markFramePresented`。
   - `<GestureCursorEngine>` 在常规桌面鼠标模式下直接复用零延迟原生 OS 硬件光标，仅在触控板、直接点触、指针锁定与 Agent 光标场景渲染矢量 SVG 光标，并在首次点击自动接管后无缝重放该次点击。
   - L3 默认折叠的高级调优抽屉（`ComputerSettingsSection.tsx`）提供完整双语（`zh-CN`/`en` 及全 10 语种）全阶段实时诊断 HUD，展示传输通道、渲染管线、分辨率、FPS/RTT/码率/丢帧、6 阶段耗时条（采集、编码、排队、网络、解码、呈现）与本地化 `limiterReason`。
4. **直接激活 `native/computer/` 已有核心资产：**
   - 直接复用并激活仓库内已有的 `display.rs`、`pointer_shape.rs`、`damage_watch.rs` / `damage_settle.rs`、`fast_path`、`batch_tools`（`run_steps`）、QuickJS 沙箱（`run_script`）、`ramulus-computer-overlay` 与 `ramulus-computer-motion`。

## 目标选择与升级

运行 `ramulus computer targets --json`，按应用、标题、PID 和 ID 核对目标窗口。使用 `ramulus computer session open <targetId> --lifecycle task --json` 打开会话。选择显示器会共享整块屏幕，只在确实需要时使用。工作台会恢复已有会话；没有会话时，会提示选择目标。目标消失时应刷新列表并重新确认，不能自动改用主屏。

旧版本可以分配独立显示器，或将浏览器会话切换到关联的桌面。当前版本已移除创建、调整和移除这类显示器、找回光标及切换浏览器后端的操作。请将 Host、驱动、CLI 和客户端一并升级。升级前先用原版本结束录屏并关闭旧会话。已停用会话的数据库记录仍保留在磁盘上，但不会恢复或显示为可用目标。请为已有窗口新开会话，网页任务则使用[浏览器](browser.md)。

原来的 `smart` 输入模式会解析为 `background_only`。如果旧策略要求使用独立显示器，升级后「应用访问边界」会设为「禁止 Agent 访问」。如需恢复访问，请在「设置 → AI 与能力 → 电脑控制 → 应用访问边界」中选择其他策略。伙伴有此限制时，需要在该伙伴的设置中复核并重新开启电脑访问权限。其他设置与审计记录均保留。

## 输入方式与三层渐进式配置

- **默认行为（`ComputerSettings`）：**
  - **后台输入（`mode: "background_only"`）：** 优先通过窗口级无障碍接口执行操作。应用要求切换到前台时，请求人工接管。Host 不会在打开会话时移动所选窗口。
  - **自适应串流画质（`qualityPreset: "auto"`）：** Host 默认目标为 60 FPS。「高帧流畅」最高请求 120 FPS，「省流」请求 15 FPS。观看端重连后继续使用会话保存的档位。在 macOS 上，「自动」与「高帧流畅」使用采集目标的实际像素，最高 2880×1800，「极致清晰」最高 3840×2400。macOS 会依据可读取的显示器刷新率限制编码帧率，超过 1080p 的 H.264 最高为 60 FPS。传输和客户端刷新节拍也会限制实际显示帧率。
  - **移动端默认手势触控板：** 打开即进入触控板光标跟随模式，首次展示 3 秒微提示、触屏即消。
  - **大白话设备授权开关：** 配对新设备时提供 **查看电脑画面**（`computer.view`）与 **接管操控电脑**（`computer.control`）直观开关。
  - **实时系统权限引导：** 缺少 macOS 辅助功能或录屏权限时弹出 `.dlg.wiz` 引导向导，Daemon 推送 `permissions.changed` 事件后即时点亮绿灯并进入画面。
  - **默认安全护栏：** 密码输入框（`AXSecureTextField` / `UIA_IsPassword`）、钥匙串与密码管理器默认对 Agent 拦截并柔和转交人工 `handoff`。
- **三层渐进式设置体系：**
  - **L1（画布内悬浮控件）**在桌面和平板上提供目标切换、随状态切换的接管或仅观看，以及紧急停止（`⌘⇧.` 或连按三次 Esc）。等待人工交接时，接管操作位于交接横幅中。可从电脑页页眉或工作台查看器工具栏进入沉浸全屏。画面缩放、分辨率、链路、画质、输入和会话工具可以从控制栏菜单打开。录制时，主栏会显示停止录制按钮。手机上的手势工具条保留了便于单手操作的触控和缩放入口。
  - **L2（`设置 › AI 与能力 › 电脑控制`）：** 严格使用 `WizardOptionCard`、`WizardToggleList` 与 `RangeSlider`（零裸 `<select>`）组织为 6 组：Agent 输入方式、实时推流与传输、移动端与触控手势、Agent 自动化与安全围栏（可视化敏感 App 列表、QuickJS 开关、动作速率上限、自动 `handoff`、自动录屏）、实时共在模式（`ComputerSettings.live`：显式 `enabled` 开关、`defaultSubMode`、`clickPacing`、全局急停快捷键/双击 Esc、`physicalPreemptThresholdPx`、`blackoutMode` 与 `customRedactedRects`、`allowRealtimeModelDirect`、`voiceBargeIn`、`aiVisionMaxFps`/`aiVisionMaxEdge`），以及自适应光效光标（带实时互动预览框）。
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
  - 进入触控板模式即显示光标。画面、光标叠层和输入坐标以同一视口为基准缩放和平移。调整查看器大小只改变本地显示效果。
  - 通过 `cursor.hit_test` 复用 `PointerShapeBackend::hit_test`，**完全不移动物理鼠标** 即可返回语义光标形态（`default`、`text`、`pointer`、`grab`、`grabbing`、`ns-resize`、`ew-resize` 等）与命中元素 `elementRect`，前端按元素矩形本地缓存实现零重复查询与瞬间光标变形。
  - 可选 **目标微磁吸** 在低速进入小尺寸可点击元素（`< 36 px`）时提供柔和光晕与轻粘滞阻尼。
  - **触点微光（Touch Halo）**、**点击水波纹（Click Ripple）**、**拖拽状态胶囊（Drag Pill）**、**精密放大镜（Precision Loupe）** 与分级触觉震动（Capacitor `WorkbenchPlatform.haptics` + Web `navigator.vibrate` 兜底）严格沿用 `DESIGN.md` 令牌。
  - **视口跟随与手势防冲突：** 监听 `visualViewport` 实现软键盘智能避让；激活交互态画布标记 `data-computer-swipe-lock="true"`，使 `Shell.tsx` 豁免左边缘滑移以防止误触返回 Hub（同时保留顶栏返回按钮）；**Agent 追焦镜头** 在旁观时柔和追踪 `cursor.pose`，手指触屏即让权。
  - **悬浮功能键坞（`FloatingGestureDock.tsx`）：** 边缘吸附毛玻璃状态胶囊，轻点或三指上滑展开（`--motion-surface: 180ms`），提供快捷操控排、横向滑动桌面键排与 **粘滞修饰键**（`⌘`、`⌃`、`⌥`、`⇧` 单击粘滞下一键、双击常锁）。

## 双通道常驻 IPC 与三路径自适应传输

1. **Daemon ↔ Host 双通道常驻 IPC（`apps/host/src/computer/ipc-client.ts` + `ramulus-computer-core/src/ipc_v2.rs`）：**
   - **Control Channel（UDS / Windows Named Pipe）：** `u32_be length`（上限 16 MiB）+ UTF-8 JSON-RPC 2.0，支持并发乱序请求 `id`、`$/cancel` 取消与服务端主动通知（`permissions.changed`、`targets.changed`、`cursor.pose`、`stream.stats`、`damage.event`、`media.rtc.*`、`media.direct.*`、`media.audit.batch`、`media.relay.status`）。核心方法涵盖 `daemon.hello`（声明 `capabilities.media`）、`daemon.configure`、`permissions.*`、`targets.*`、`display.*`、`stream.*`、`input.*`、`cursor.hit_test`、`agent.tool`、`media.rtc.*`、`media.direct.*`、`media.ticket.*`、`media.browser.*`、`media.lease.sync/revoke` 与 `media.relay.configure/status`。
   - **Media Channel（独立二进制 UDS / Named Pipe）：** 仅在存在 Node 侧 HTTP/回退订阅者时按需连接；Direct Rust WS 与原生 Rust WebRTC 直接在进程内零拷贝订阅 `StreamEngine` 的 `SubscriberHub`，媒体字节不经过 UDS。
   - **人类租约输入快路径（`RAMULUS_RUST_INPUT_FASTPATH`、`lease_fastpath.rs`）：** Host 将活跃人类租约同步至 Rust（`media.lease.sync`），使经由 Direct Rust WS 或 WebRTC DataChannel 到达的高频指针/键盘输入在 Rust 原地微秒级校验并直入有序 `SessionInputQueue`，每 250 ms 批量上报审计（`media.audit.batch`）。Agent/Pet 自主操作严格禁止进入快路径，始终走 Host 安全围栏。抢占、超时、断连、设备撤权或急停瞬时失效租约并仅释放该租约按下的键位。
2. **Host `MediaBroker` 与 `ComputerSessionClient` 三路径自动协商：**
   - **路径 A — 一步到位直连 Rust Binary WebSocket（`ramulus-media-transport`）+ WebCodecs Worker：** 鉴权调用 `POST /api/computer/sessions/:id/stream-ticket` 签发 30 秒单次票据（SHA-256 同步注册至 Rust 与 Host 回退），并返回跟随 Host `RemoteAccess` 动态绑定的 `directCandidates`（Loopback、LAN、Tailscale）。Client SDK 在 1.5 秒预算内并发探测候选地址（HTTPS 页面自动过滤非回环明文 `ws://`），失败平滑回退 Host WS/HTTP。支持 `ramulus-computer-flow-v2` 双确认 `frame_ack`（`receivedFrameSeq` + 呈现后 `presentedFrameSeq`）、60–120 Hz 光标直出与毫秒级撤权断连（Close `4403`）。
   - **路径 B — 原生 Rust WebRTC（`ramulus-media-rtc` / `str0m` + `rusty-opus`）：** 彻底替代旧版 JS `werift`。通过 `POST /api/computer/sessions/:id/webrtc/offer` 与 `/webrtc/ice` 委托至 `media.rtc.offer/ice/close`，实现 H.264/HEVC RTP 漏桶平滑发送、TWCC/GCC 反馈直连 `BweController`、NACK/RTX、250 ms 合并 PLI、原生 48 kHz Opus 音轨（较 PCM16 降幅 ≥ 95%）及 `control`、`telemetry`、`detail` 三条 SCTP DataChannel。三态 `IcePolicy`（`LanOnly` / `PublicDirect` / `ManagedTurnRelayOnly`）在 Rust Socket 驱动层强制执行，中继模式零 host/srflx 候选泄露。
   - **路径 C — Relay ABR HTTP 与有序输入批处理（`POST /api/computer/sessions/:id/control-batch`）：** 通过 `GET /api/computer/sessions/:id/stream-http` 分块下发媒体并支持单批最多 16 条有序离散输入批处理（合并悬停移动与滚轮，遇 `input_unknown`/`lease_inactive`/`target_lost`/`stale_epoch` 立即截断）。启用 `RAMULUS_RUST_RELAY_MUX=1` 时，`ramulus-relay-core` 在 Rust 侧终止 Noise XX 与 9 字节 `RelayMux`，提供 4 级加密前优先级调度与零 UDS 拷贝媒体直入。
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

## 双模式架构：后台模式与实时共在模式（Live Co-Presence）

Ramulus Computer 在同一套 Host 权威契约下，将无人值守的桌面自动化与面向用户的实时共在协作清晰划分为两种会话模式：

| 维度 | 后台模式（`ramulus-computer`，默认） | 实时共在模式（`ramulus-computer-live`，显式开启） |
| --- | --- | --- |
| **会话模式** | `mode: "background"`，`isolationMode: "background_only"` | `mode: "live"`，`liveSubMode: "guide"`（默认只读屏幕引导标注）或 `"act"`（经用户明确授权的前台直控） |
| **启用门控** | 所有交互式工作区会话（`ask` / `auto` / `full`）默认可用 | **双门控（Dual-Gate）**：需人类操作员显式开启 `ComputerSettings.live.enabled === true`，且在 `BuiltinSkillsPolicy` 中启用 `ramulus-computer-live` |
| **核心场景** | 窗口级后台 AX 操作、QuickJS `script`、`batch`、自动化 QA、定向 MP4 录制 | 实时语音与屏幕共在协作、防捕获桌面引导叠层标注、帧锚定动作与 `observeAfter`、一键 `handoff-bg` 转交后台 |
| **安全护栏** | Host 安全围栏（`sensitiveAppBlocklist`、密码框阻断、动作限速、`handoff`） | 继承全部后台围栏，并叠加 OS 级全局急停（`CommandOrControl+Shift+.` / 双击 Esc）、物理抢占、隐私涂黑区像素遮罩、`DisplayFrameFence` 与语音插话打断 |

- **双门控开关（`ComputerSettings.live.enabled` + `BuiltinSkillsPolicy`）：** 实时共在模式默认关闭（`ComputerSettings.live.enabled: false`），仅允许人类操作员通过 `computer.settings.update` 开启。关闭状态下打开 `live` 会话或调用实时叠层/打断等写接口会安全闭环拒绝，返回 `403 computer_live_disabled`（CLI 退出码 `3`）。与此同时，`BuiltinSkillsPolicy` 独立控制 `ramulus-computer-live` 是否物化到 `ramulus-env`（专用的 `computer_live` 启动入口在 Live 模式开启时保持该 Skill 激活）。Skill 仅提供操作引导，不授予任何权限。
- **OS 级全局急停与物理抢占（`ramulus-computer-core/src/global_safety.rs` 与 `lease_fastpath.rs`）：**
  - Ramulus 注入的每条合成系统输入事件都会打上 `RAMULUS_INJECT_TAG` 标记（`0x5241_4D55_4C55_5301`，macOS 写入 `CGEventSourceUserData`、Windows 写入 `dwExtraInfo`、Linux 使用对应事件源标记），确保底层物理事件监听器绝不会把合成输入误判为人工操作。
  - `DoubleEscDetector`（在 `doubleEscEmergencyStop: true` 时检测 400 ms 窗口内连续两次物理 `Escape` 按下）与 Electron OS 级 `globalShortcut` 控制器（`apps/desktop/src/main/computer-live-safety.ts`，默认 `CommandOrControl+Shift+.`）触发 `GlobalSafetyEvent::EmergencyStop`，在 Rust 侧直接截断全部被追踪的 Agent 租约（`LeaseFastPathTable::revoke_all_agent_leases`）并释放按下中的键位与鼠标按键，无需等待 Node.js Host 往返；同时桌面端无焦点悬浮胶囊（`apps/desktop/src/main/live-capsule.ts`）在不抢占当前应用焦点的前提下呈现 Guide/Act 状态、语音波形、`handoff-bg` 与紧急停止按钮。
  - `PhysicalPreemptMonitor` 持续监测物理鼠标位移（阈值 `physicalPreemptThresholdPx`，默认 `16` px）、物理鼠标按键与键盘按键，触发 `GlobalSafetyEvent::PhysicalPreempt`（`LeaseFastPathTable::preempt_lease`）、将 `session.preempted` 置为 `true` 并广播 `session.mode_changed`。Agent 自主租约在 Rust 中仅用于亚毫秒级安全切断与按键释放追踪，严格禁止进入人类输入快路径执行表。
- **隐私涂黑区像素级遮罩（`ramulus-computer-core/src/blackout.rs`）：** Host 通过 `privacy.blackout.sync` 下发策略（`BlackoutMode`：默认 `"exclude_and_mask"`，可选 `"mask_only"` 或 `"off"`），合并 `ComputerSettings.safety.sensitiveAppBlocklist` 与最多 16 个用户自定义归一化矩形 `ComputerSettings.live.customRedactedRects`。`BlackoutMasker` 在硬件视频编码、截图、`AiVisionHub` 取帧与录屏**之前**，以不透明常量像素物理覆写 BGRA/RGBA（`#18181C` 炭黑底色 + 斜纹 + 2 px 边框）与 NV12 缓冲区（含所有相交的 2×2 UV 色度块统一覆写为中性色度 `(128, 128)`），绝不读取或 Alpha 混合原始敏感像素。
- **桌面实时引导叠层（`ramulus-computer-overlay/src/annotations.rs`）：** 线程安全 `AnnotationRegistry`（每会话最多 64 条、按 ID 幂等更新、默认 5 秒 / 最长 60 秒 TTL、过时几何代次自动清理）通过 `tiny-skia` 在防捕获物理叠层（`capture_exclusion = true`）上绘制 6 种归一化标注原语（`circle`、`rect`、`arrow`、`label`、`highlight`，以及用于 `clickPacing: "confirm"` 的倒计时 `confirm_ring`），让人眼清晰看到引导而绝不污染录制视频与 AI 视觉帧。
- **`AiVisionSubscriber`、`DisplayFrameFence`、H.264 SEI 帧锚点与 AX 裁剪（`ai_vision.rs`、`sei.rs`、`ax_prune.rs`）：**
  - `AiVisionHub` / `AiVisionSubscriber` 在完成隐私涂黑后按画面脏区变化、`aiVisionMaxFps`（`1..15`，默认 `5`）、`aiVisionMaxEdge`（`768 | 1024 | 1280`，默认 `1024`）与 `heartbeat_ms` 心跳兜底接入长度固定为 2 的环形缓冲区，并为每帧附带单调递增的 `FrameAnchor` 元数据（`frameSeq`、`captureTsUs`、`geometryEpoch`、`displayId` 与光标坐标）。
  - `DisplayFrameFence` 在执行视觉坐标动作前校验 `(observedFrameSeq, expectedGeometryEpoch, maxAgeUs)`；一旦窗口几何变更、出现更新帧覆盖或帧锚点超时，立即返回结构化 `StaleFrameNack`（`stale_frame_nack`，CLI 退出码 `5`）拒绝盲目误点。
  - `ramulus-media-rtc/src/sei.rs` 将 25 字节小端序 `SeiFrameAnchor` 封装到 H.264 Annex-B `user_data_unregistered` SEI NAL 单元（NAL 类型 `6`、`payloadType = 5`、UUIDv5 `4abd1049-99e9-5d8c-a341-6546d2927bcb`，完整实现 ITU-T H.264 EPB 防竞争转义），使 WebRTC 观看端穿越抖动缓冲与硬件解码后仍能精确还原帧锁锚点。
  - `ax_prune.rs` 提供 9 步语义无障碍树裁剪与增量 `AxTreeDiff` 管线，输出紧凑的语义定位上下文。
- **引擎直连工具、`observeAfter`、流式语音打断与 `RealtimeSessionAdapter`：**
  - 内置引擎 `@ramulus/engine` 通过常驻 HTTP keep-alive 连接提供直连 `computer_action` 工具（`packages/engine/src/computer-tool.ts`，消除 shell 与 CLI 冷启动开销），并支持在动作上附带 `observeAfter`（`mode: "none" | "ax_diff" | "frame" | "both"`、`settleMs`、`maxEdge`），单回合内直接内联返回 `ComputerActionObserveResult`（增量 AX diff 与稳定后涂黑帧锚点），同时记录逐阶段 `ComputerLoopTelemetryEntry` 时延遥测（`GET /api/computer/telemetry` 与 `/api/computer/sessions/:id/telemetry`）。
  - Host 流式语音管线（`apps/host/src/voice/streaming-stt.ts` 与 `vad.ts`，WebSocket `/api/voice/stream`）基于 20 ms 16 kHz PCM16 语音活动检测（`VoiceActivityDetector`，支持自适应底噪 + 过零率检测或可插拔 `SileroVadBackend`），可在 `< 100 ms` 内（默认连续 2 帧 = 40 ms）触发 `speech_start` 与 `barge_in`，并衔接进程内 `SherpaOnlineRecognizerBackend`（`sherpa-onnx-online` Zipformer/Paraformer）、滑动窗口离线回退或纯 VAD 降级模式；开启 `ComputerSettings.live.voiceBargeIn` 时，说话起音即下发 `voice.barge_in`（`POST /api/computer/sessions/:id/barge-in`）即时打断播报与队列动作。
  - `RealtimeSessionAdapter`（`packages/engine/src/realtime-shared.ts`）面向 `gemini_live`、`openai_realtime` 与 `open_vlm` 提供统一双向流式会话适配接口及能力协商（`native_realtime_stream` 与 `standard_live_fallback`，受 `ComputerSettings.live.allowRealtimeModelDirect` 管控），协同音频/视觉帧输入、结构化 Computer 工具派发与亚百毫秒级插话取消。

## Agent 闭环集成（Skill + CLI + Profile）

遵循 [Skill + CLI 与递归编排](skill-cli-system.md) 体系：

- **统一 `permissionMode` 与硬红线安全围栏（`packages/core/src/agent-access.ts`、`apps/host/src/application/agents/access.ts`）：** 交互式工作区会话（`ask`、`auto`、`full`）在其工作区/同仓库家族可见性范围内（由 `ComputerCoordinator.assertSessionVisible` 统一校验）可观测并操作 Computer 会话（显示器、AX/输入动作、批处理与 QuickJS 脚本；Host 托管的 Browser 自动化独立使用 `ramulus browser` 与 `/api/browser/*` 路由）。`read-only` 会话仅限只读观测（`status`/`targets`/`inspect`/`wait`/`live frame`/`live telemetry`），阻断会话开关/更新、移动窗口与启动应用以及全部动作/脚本/实时写操作路由；非代码写领域围栏（`scopeFence`）完全禁止 Computer 访问。所有 Agent 电脑操控始终受**不可松动的硬红线**保护：人类专属控制（`computer.emergencyStop`、`computer.handoff.resume`、`computer.session.resume`、`computer.settings.update`、物理屏隐私幕布以及剪贴板/文件/审批接口）、人类毫秒级抢占租约、`ComputerSettings.safety` 与 `ComputerSettings.live` 安全围栏（`sensitiveAppBlocklist`、`blockPasswordFields`、`maxActionsPerMinute`、`autoHandoffOnSensitive`、`allowQuickJs`、`live.enabled`、`blackoutMode`，以及面向 Companion 轮次的 `CompanionTokenPrincipal.computerScope`）。`HostCapacitySnapshot.platform.tags` 自动上报 `computer:ready` 与 `encoder:<active>` 用于跨 Host Peer 调度。
- **`ramulus computer` CLI 命令族（`apps/cli/src/commands/computer.ts`）：** 全部经由 `@ramulus/client` 执行、遵守 Pinned Agent Mode、支持 `--json` 统一信封与确定性退出码（越权/未开启 Live/敏感拦截返回 `3`，`stale_frame_nack`/`stale_epoch`/`physical_preempt`/超时返回 `5`，未知结果返回 `6`）：
  1. `status` · 2. `targets` · 3. `session list|open|update|attach-browser|close|resume`（提供 `open` 别名，并支持 `--mode background|live --live-sub-mode guide|act`）· 4. `display windows|move-window|launch` · 5. `inspect`（返回紧凑 AX 树、`element_token` 与 `--since <rev>` 增量 diff；按需 `--screenshot` 写会话私有文件并返回 `screenshotPath`，绝不将 Base64 塞入 stdout）· 6. `act`（语义优先 `element_token` / 菜单 / 设值）· 7. `click|move|type|key|hotkey|scroll|drag`（全部动作子命令与 `act` 均支持可选 `--observe-after none|ax_diff|frame|both`、`--settle-ms`、`--max-edge`、`--observed-frame-seq` 与 `--expected-geometry-epoch`，回传帧写入私有临时文件并返回 `framePath`）· 8. `batch`（最多 64 步 `run_steps` + 增量 AX diff）· 9. `script`（QuickJS 无网无文件 `run_script`）· 10. `wait`（事件驱动 `damage.event`）· 11. `handoff`（挂起并通过 Host SSE 阻塞等待人类交还）· 12. `record start|stop`（硬件录制 MP4 证据以对接 `ramulus agent report --artifact`）· 13. `live open|annotate|clear|mode|handoff-bg|barge-in|frame|telemetry`（实时共在会话打开、归一化引导叠层标注、清理、模式切换与转交后台、语音插话打断、涂黑 AI 视觉帧抓取与循环时延遥测）。
- **经由 `ramulus-env` 发现的内置 `ramulus-computer` 与 `ramulus-computer-live` Skill（`builtins/`）：** `ramulus-computer`（默认后台自动化）与 `ramulus-computer-live`（显式开启的实时语音/屏幕共在与桌面引导）均通过零安装 `ramulus-env` 系统 Skill 路由器按需可见（顶层提示词开销恒为 `O(1)`，零修改用户主目录与仓库），并受 `BuiltinSkillsPolicy` 统一配置；所有交互式工作区会话以及内置 `builder` / `coordinator` 角色均可直接在各 Suite 中通过指定窗口完成端到端 GUI 验收，无需额外拆分专职界面验收角色。

### 指定目标录制 MP4

当 `computer status --json` 返回 `data.capabilities.targetedRecording` 时，有 Computer 控制权限的 Agent 可以从 `computer targets --json` 中选取已连接的显示器或单个窗口。Host 从会话解析显示器 ID 或窗口 ID 与进程 PID，macOS 驱动在采集前核验身份。同一时间由一个会话持有录制器。用开始时返回的 `data.sessionId` 停止录制，并读取最终的 `data.path`。

macOS 默认使用 30 FPS、H.264 和标准画质。`--fps 60` 和 `--fps 120` 可请求更高的采集帧率。`--quality high` 会根据编码格式、像素数量和帧率提高码率预算。`--codec hevc` 可提高压缩效率，但需要播放端支持。录屏不会改变显示器的刷新率。无声视频保留画面的实际像素和原始时间间隔，包括静止时长。可对比 `video.targetFps` 与 `video.averageFps`、`video.sourceFrames` 与 `video.frames`。`video.droppedFrames` 只统计编码器来不及接收的帧。驱动不会为达到目标帧率而补帧。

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
