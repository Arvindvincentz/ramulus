# Ramulus Computer（`native/computer/`）

[English](README.md)

基于 **MIT 许可证**的 Ramulus 跨平台原生桌面观测与后台输入守护进程。

## 架构

- `ramulus-computer-contract` — 共享工具与线缆协议 Schema。
- `ramulus-computer-core` — 平台无关的会话、授权、捕获、浏览器 CDP 与沙箱脚本引擎。
- `ramulus-computer-macos` — macOS Accessibility、ScreenCaptureKit、CoreGraphics、SkyLight 后台焦点与 AppKit 叠层。
- `ramulus-computer-windows` — Windows Win32、UI Automation、Windows.Graphics.Capture 与分层叠层。
- `ramulus-computer-linux` — Linux X11/MIT-SHM、基于 D-Bus（`zbus`）的 AT-SPI、Wayland 与 xdg-desktop-portal + libei。
- `ramulus-computer-uia` — Windows UI Automation 辅助二进制。
- `ramulus-computer-overlay` 与 `ramulus-computer-motion` — Agent 光标运动曲线与矢量叠层渲染（运行时按系统字体查找，不内嵌 OFL 字体）。
- `ramulus-computer-runtime` — 纯 Rust 驱动运行时（无 UniFFI / MPL-2.0 绑定）。
- `ramulus-media-core` — 基于 `bytes::Bytes` 的零拷贝 `MediaFrame` 分发总线、`RMC2 v2` 64 字节帧头（兼容 v1 32 字节）、统一 `BweController`、`RenditionGraph`、`ResolutionFpsScheduler` 与纯 Rust `rusty-opus` 48 kHz Opus 编码器。
- `ramulus-media-rtc` — 原生 Rust WebRTC 媒体面（`str0m` + `dimpl` + `str0m-rust-crypto`，H.264/HEVC RTP + 漏桶 Pacing + TWCC/NACK/PLI + Opus 音轨 + `control`/`telemetry`/`detail` 三条 SCTP DataChannel + 强制三态隐私策略 `IceDriver`）。
- `ramulus-media-transport` — 一步到位直连二进制 WebSocket 服务（Loopback + LAN + Tailscale 私网动态绑定、Host 签发 30 秒单次 SHA-256 票据、`ramulus-computer-flow-v2` 双确认 `frame_ack`、毫秒级撤权断连）。
- `ramulus-media-browser` — 原生 Rust 浏览器媒体管线（`headless_cdp` 单次解码与 SOF/IHDR 真实尺寸探测、Electron `beginFrameSubscription` 二进制直入、`virtual_display` 原生采集绑定）。
- `ramulus-relay-core` — Host 侧出站 Relay WSS 客户端、与 `@libp2p/noise` 字节级互通的 `Noise_XX_25519_ChaChaPoly_SHA256`、9 字节 `RelayMux` 与 4 级加密前优先级调度器，支持零 UDS 拷贝直入媒体流。
- `ramulus-computer` — 单一自包含守护进程与 CLI 二进制（`serve`、`status`、`stop`、`permissions`、`call`、`list-tools`、`describe`、`revoke`、`manifest`），保持 macOS TCC 责任链归属。
- `helpers/` — 可选的 MIT 许可 Linux 合成器辅助模块（KWin、GNOME Shell Wayland、Hyprland）。

在 macOS 上，目标帧率为 60 FPS 及以上的流会保持 ScreenCaptureKit 按源帧率采集，并在编码前做帧节奏控制；实时流支持按需提高采集帧率。高刷流可在守护进程持有的虚拟显示器上启用 120 Hz 模式，在 macOS 支持对应模式时调整分辨率也会保留当前刷新率。

在 macOS 14 及以上版本中，所需的 ScreenCaptureKit 接口可用时，`daemon.hello` 会声明 `capabilities.targetedRecording`。使用 `start_recording` 定向录制 MP4 时，传入 `record_video: true` 和 `video_options`，后者包含 `target`（`{kind: "display", display_id}` 或 `{kind: "window", window_id, pid}`）、`fps`（30、60、120）、`codec`（`h264`、`hevc`）和 `quality`（`standard`、`high`）。ScreenCaptureKit 按所选画面的实际像素分辨率采集，AVAssetWriter 保留源时间戳和结尾静止时长。该模式生成无声 MP4 和清单，不记录全桌面鼠标日志或逐次操作轨迹。目标或编码器不可用时请求会失败。省略 `video_options` 时仍使用原有轨迹记录器，在 macOS 15 及以上版本中还可同时录制默认显示器。

采集限速暂缓一帧时，媒体循环按该帧的截止时间唤醒，使画面静止前的最后一次变化及时呈现。较新的实时帧可以取代暂缓帧。

交互式桌面查看器发出的无修饰键单击采用更短的指针稳定与按键间隔，并在移动指针前检查受保护提示框边界。带修饰键点击、多击以及需还原光标的操作沿用既定节奏。

实时窗口点击、滚动与拖拽基于当前 WindowServer 窗口坐标框进行换算。在 macOS 标准后台通道上操作非 Chromium 窗口时，无修饰键查看器左键单击采用更短的激活与指针准备间隔，但仍完整执行目标门禁校验与焦点恢复。

无修饰键查看器左键拖拽在同一 macOS 后台通道上采用更短激活间隔与回放节奏：短路径减少中间回放点并在精确落点保留稳定间隔，同时校验目标、在原生拖拽层持续监测窗口 ID 直至释放并恢复焦点。

当 WindowServer 与 Accessibility 确认精确目标窗口已处于最前且为焦点窗口时，上述点击与拖拽路径直接复用焦点。延迟观测模式下的后台像素滚动保留格间间隔，并在最后一格后立即返回且不额外停顿，焦点保护机制依然生效。

macOS 流在 `stream.stats.pipeline` 中上报采集、编码器提交、编码完成与编码往返耗时。窗口几何回退与静态 PNG 压缩分别在采集回调和视频分发循环之外异步运行；若静态刷新尚未就绪而画面重新开始运动，则丢弃该次静态刷新。

当 macOS 编码器输出队列写满时，回调会跳过不可用帧的封装并在下一个关键帧恢复下发；帧率变化仅更新受影响的 VideoToolbox 参数。

每个媒体订阅者都拥有有界队列；一旦某订阅者的队列丢弃了视频帧，它会在恢复容量后的下一个关键帧重新同步，其他订阅者则继续正常接收同一路流。

PCM 音频拥有独立的队列与帧序号。音频延迟或丢包时，视频解码的预测链仍可继续。局部刷新使用 8 字节小端序头部记录裁剪原点与完整画面尺寸，其后为裁剪后的 PNG。

Linux 视频源通过 `libloading` 运行时动态探测系统 `libva.so.2`、`libnvidia-encode.so.1` 与 `libopenh264.so.7`（仅在编码器自检通过后才广告 `"h264"`），在 X11 上采用 `XDamage` 脏区 ROI 局部裁剪，并将 PipeWire 音频编码为 48 kHz Opus，硬件不可用时平滑回退无损帧。Windows 侧 `ramulus-computer-windows` 提供 D3D11 单纹理双路 GPU 缩放、原像素 BGRA ROI 裁剪、WASAPI Loopback → Opus 与 `StreamPipelineStats`。

## 构建与验证分层

`pnpm verify` / `pnpm verify:changed` 仅覆盖 JS/TS 工作区，刻意排除了 `native/computer/`。由于该 Cargo 工作区包含 15 个 crate（约 4,500+ 项单元测试）、未设 `default-members`，且 `[profile.release]` 开启了 `lto = "fat"` 与 `codegen-units = 1`，执行 Cargo 命令时请务必按改动范围收敛：

```sh
# 1. 定向单元测试（始终传入 -p <crate>；迭代时附加测试过滤器）
cargo test --manifest-path native/computer/Cargo.toml -p <crate> [test_filter]

# 2. 守护进程二进制快速编译检查
cargo check --manifest-path native/computer/Cargo.toml -p ramulus-computer

# 3. Debug 守护进程构建（仅在改动 daemon / IPC / runtime / OS 后端代码时执行）
pnpm computer:build
# 运行隔离 Host/Desktop 测试时显式固定 debug 产出品
#（默认查找顺序优先 target/release 而非 target/debug）：
export RAMULUS_COMPUTER_BIN="$PWD/native/computer/target/debug/ramulus-computer"

# 4. 许可证合规审计（仅在 Cargo.toml、Cargo.lock 或 deny.toml 改动时执行）
pnpm computer:check-licenses
```

- **仅改动 TS 侧 Computer 代码**（未触及 `native/computer/`）：跳过全部 Cargo 命令与许可证检查，复用现有二进制（通过 `RAMULUS_COMPUTER_BIN` 或打包暂存时传 `--skip-cargo`）。
- **纯逻辑 Rust 改动**（`contract`、`motion`、`overlay`、`core` 中的纯逻辑、`uia` 策略）：运行定向 `cargo test -p <crate>` + `cargo check -p ramulus-computer`（T0），跳过 `--workspace`、`--release` 与实时 T3 会话。
- **硬件 / 显示服务器 `#[ignore]` 测试**：仅在目标操作系统上修改了对应捕获、叠层或输入路径时选择性运行（`-- --ignored <test_name>`）。非宿主 OS crate 仅编译桩代码，不能作为原生系统行为证据。
- **全工作区与 Release 构建**（`cargo test --workspace`、`cargo build --release`、桌面端发布打包）：仅用于跨 crate 重构、Rust 工具链/工作区依赖升级或发布打包。详见[验证指南](../../docs/zh-CN/engineering/verification.md)。

## 许可证与致谢

驱动采用 [MIT 许可证](LICENSE.md)，源自 [Cua](https://github.com/trycua/cua/tree/d9566517240c77bbeda2415ca0b1c1b7c0e41bfe/libs/cua-driver/rust) 的 Rust 驱动。分发时保留原有版权声明、许可文本和[第三方声明](../../THIRD_PARTY_NOTICES.md)。Hyprland 辅助工具中的上游打包示例针对 Cua 原仓库，不参与 Ramulus 桌面版构建。
