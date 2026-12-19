# 客户端

[English](../../en/architecture/clients.md) · [文档](../index.md) · [架构](../../../ARCHITECTURE.zh-CN.md)

所有客户端共享同一套 Host 与 Client SDK 契约。

| 客户端 | 应用 | 外壳 | UI |
| --- | --- | --- | --- |
| Desktop | [apps/desktop](../../../apps/desktop) | Electron（main、preload、renderer） | 共享 React Workbench |
| Mobile | [apps/mobile](../../../apps/mobile) | Capacitor iOS/Android | 共享 React Workbench |
| Web / H5 | [apps/web](../../../apps/web) | 浏览器 | 共享 React Workbench |
| CLI | [apps/cli](../../../apps/cli) | 供操作者和获授权的 Agent 工作流使用的终端入口 | — |

## 共享 Workbench

[packages/workbench-ui](../../../packages/workbench-ui) 由 Desktop、Mobile 和 Web/H5 挂载。各外壳注入一个平台适配器，用来处理彼此不同的部分（窗口控制、原生文件和文件夹选择器、打开外部应用、设备功能、触觉震动反馈）。Workbench 只通过 Client SDK 访问 Host。

针对 Ramulus Computer 会话，桌面与移动各端共享同一套 SDK 与渲染手势内核：
- **`ComputerSessionClient`（`packages/client/src/computer-client.ts`）**：按连接路由自动协商最低时延传输通道——**Path A** 本机回环 Binary WebSocket（通过一次性 `stream-ticket`）+ WebCodecs、**Path B** 局域网/Tailscale WebRTC（`playoutDelayHint = 0` 视频轨 + 可靠 `"control"` 与不可靠 `"telemetry"` 双 DataChannel，ICE 超时 2 秒自动回退 Binary WS）、以及 **Path C** 经 `RelayHttpChannel` 的 Relay ABR HTTP 流式传输（`GET .../stream-http` + `POST .../control`），并在断线重连时自动请求 IDR 恢复。
- **`<ComputerCanvas>` 与 `<GestureCursorEngine>`（`packages/workbench-ui/src/computer/`）**：统一渲染 WebCodecs/WebRTC/静止无损补帧画面，并驱动桌面直控以及移动端触控板加速度光标、原生光标变形、圆镜放大镜、悬浮手势键坞与粘滞修饰键。详见 [Ramulus Computer 电脑控制体系](computer-control.md)。

## 桌面内容窗口

一个 Electron 主进程管理完整工作台和内容浮窗。稳定标识用于跨重启识别窗口，当前可信主帧用于识别 IPC 调用者。窗口登记表独立跟踪就绪状态、最近焦点、导航目标和交接，排除托盘、采集和登录专用窗。版本化本地清单保存几何、启动策略和最近窗口，并保留上一份快照供恢复。清单不包含会话正文和凭据。

各渲染进程使用 Client SDK 和各自的本地视图状态。交接消息携带短时标识，接收前检查 Host 身份、数据代次和授权。本地归属变更不会创建 Agent、启动另一终端或将 Host 命令视为已成功。参阅[桌面使用说明](../../../apps/desktop/README.zh-CN.md#多窗口)和[工作台状态](../../../packages/workbench-ui/README.zh-CN.md#桌面窗口状态)。

## Desktop 与 CLI 的 Host 连接

Desktop 为本机服务和每台已配对的 Host 分别维护设备授权、连接和投影。工作区、Agent 和计划的操作始终发往所属 Host。单一来源断开时，其他连接继续工作，该来源保留仍在授权期限内的轻量缓存和本地草稿。Desktop 使用系统密钥库保护设备凭据、注册恢复信息和轻量目录。本机 Host API 停止时仍可操作本机服务管理入口。

Desktop 和 CLI 可以用邀请通过局域网、Tailscale 或自托管 Relay 配对。自动模式依次选择路径，并在切换时重新校验 Host 身份与设备授权。Relay 在客户端和 Host 之间转发加密流量。连接切换续接观察流，原命令及回执始终归原 Host。 [Host 设置](../../../apps/host/README.zh-CN.md#设备访问) · [CLI](../../../apps/cli/README.zh-CN.md)

[Host 稳定性与恢复提案](host-continuity.md) 说明本机和已配对 Host 的故障隔离、重启引导、发送核对与数据库升级方案。

## Web 与 H5

- **同一个构建。** Web 和 H5 是同一个浏览器构建：桌面浏览器得到 Web，手机或平板浏览器得到 H5。
- **由 Host 提供。** Host 在同源提供构建好的 Web/H5 资源和 API。开发期间，Vite 开发服务器将 API 和 SSE 请求代理到该 Host。浏览器使用这个单 Host 连接。
- **身份验证。** Host 在首次启动时生成一个随机访问令牌，并以仅所有者可访问的权限保存在其数据目录中。Desktop 和 CLI 在本地读取该令牌。浏览器通过打开一次性链接（`/pair#<code>`，由 `ramulus host pair` 或“设置 › 被其他设备连接”显示）完成配对；Host 将该代码换成一个 HttpOnly、`SameSite=Lax` 的会话 cookie，保证 PWA 独立启动与一次性链接跳转不丢会话。未配对的请求会被拒绝。
- **PWA App Shell。** `apps/web/public/manifest.webmanifest` 与 `apps/web/public/sw.js` 提供桌面安装清单与轻量静态外壳缓存，并严格绕过 `/api/*`、`/pair`、SSE 事件流与非 `GET` 请求。
- **全屏与应用安装。** 头像菜单和「设置 › 通用」提供浏览器支持的全屏操作和 PWA 安装指引。通过 HTTP 访问时，安装设置会查找已配置的 HTTPS 地址，或指向同一个 Host 的私有 Tailscale Serve 地址。浏览器需要在 HTTPS 地址重新配对。 [Host HTTPS 配置](../../../apps/host/README.zh-CN.md#设备访问)
- **本机与 ramulus.app 配对。** [npm 启动器](../../../scripts/npm/README.zh-CN.md#从-ramulusapp-连接本机)在同源浏览器完成配对后打开安装设置。顶层回环页面可经用户确认创建只含当前回环地址的一次性设备邀请。ramulus.app 在核对权限后接收所有工作区的读取与操作授权，无法借用本机的会话 Cookie，也没有管理权限。同一浏览器资料中等待的空白工作台在设备注册完成后加载已持久化的连接。手机和平板使用可从该设备访问的邀请。
- **远程目录浏览。** 浏览器没有系统目录弹窗时，Workbench 通过受授权约束的 Host 目录浏览接口（`GET /api/host/fs/list`，仅对本机操作者以及拥有 `full` 完全访问权限且具备 `admin` 能力的远程设备开放）提供可视化目录选择，并保留手动输入路径回退。

## 移动端（Capacitor）

- **多 Host 远程外壳。** `apps/mobile` 通过 `startMobileWorkbench()` 在 `createHostDirectoryStore` 与 `platform.remoteHosts` 之上挂载共享 Workbench，将 `HostBindingsDocument` 写入原生安全存储（缺失时退回 `localStorage`），并支持扫码配对、粘贴邀请码与 `appUrlOpen` 深链（`ramulus://pair#...`、`ramulus-invite:...`）。
- **原生系统集成。** Capacitor 桥接层统一同步沉浸式 `StatusBar` 图标极性与配色/全屏预览栏色（`setSystemChrome`）、原生 `WindowInsets` 安全区（`setNativeSafeAreaInsets`）、`Keyboard` 弹起收起动画帧（`dispatchNativeKeyboardEvent`）、`Haptics`（`selection`/`impact`/`notify`）、`LocalNotifications`、`Camera`/`Share`/`Clipboard`，以及后进先出的 Android 物理返回栈（`ramulus:back-navigation` → `api.handleBackNavigation()`）。

## 响应式布局与输入模型

Desktop、Tablet 与 Phone 共享同一套 Workbench，由**三轴设备与输入模型**（`packages/workbench-ui/src/shell/environment.ts`——分离 `FormFactor` 物理形态、`RuntimeHost` 宿主外壳与实时 `InputModality` 指针/悬停/虚拟或外接键盘状态）及**严格单调的协作布局求解器**（`packages/workbench-ui/src/shell/context.ts`）共同驱动。显示大小（`prefs.zoom`）保存在当前设备。Electron 通过原生 `webFrame.setZoomFactor` 缩放，并补偿 macOS 窗口控制按钮的位置。Web/H5 和 Capacitor 使用 `:root` CSS `zoom`，同时换算视口尺寸和安全区。手机可在「更多」调整显示大小，点击百分比恢复默认。字号可独立设置。统一软键盘控制器（`packages/workbench-ui/src/shell/keyboard.ts`）覆盖所有触控档位，防止 iOS 顶栏漂移、去重原生 Capacitor 键盘高度，并在键盘弹起时锁定平板稳定高度，避免 iPad 弹键盘误触矮屏横屏退化：

- **宽屏双停靠（`w ≥ 1040px`，覆盖桌面 `1440 × 900` 与横屏平板 PWA/H5 `1180 × 820` / `1133 × 744` / `1280 × 800`）**：固定窄导航栏（`54px`，绝不为长文案或新语言加宽，靠短文案与单行省略号兜底）、左侧栏（底限 `232px`）、主舞台（底限 `480px`，舒适宽 `560px`）与右侧栏（底限 `248px`）可同时停靠。在 `1040px` 至偏好宽度之和之间，左右侧栏按比例温和向底限让渡，再柔和压缩主舞台；拖拽条下限与求解器底限严格一致，避免窄偏好宽度导致面板永久卡死在浮层状态。对于上报桌面 UA 的大屏触控平板（如 ≥ 10 英寸 Android Chrome 桌面版模式，具备 `pointer: coarse` 且 `hover: none`），在 `wide` 档位仍稳定识别为 `formFactor: "tablet"`。
- **中屏互斥单停靠（`860px ≤ w < 1040px`，如横屏平板 H5 `1024 × 640` / `860 × 640` 或放大后的横屏 iPad）**：保留左侧导航栏，同时最多停靠一侧面板（主舞台零遮挡）。打开另一侧面板时当前停靠面板平滑让位，同时保留桌面双停靠意图，拉宽回 `≥ 1040px` 时自动恢复双侧停靠，并支持触控平板左右边缘滑出抽屉。
- **平板对称抽屉（`720px ≤ w < 860px`，如竖屏平板 `820 × 1180` 或横屏分屏）**：保留左侧导航栏，主舞台独享完整阅读宽度；左右面板均以带统一半透明遮罩、边缘滑动手势与内侧大圆角的对称毛玻璃抽屉滑出，互斥展示并支持遮罩/Esc 关闭（抽屉展开时顶栏变暗控件同步设为 `inert` 防止误触）。设置页同步采用从根列表进入的单栏 `push` 导航。
- **横屏平板 H5 与 PWA 专项适配**：横屏平板兼具桌面级宽度（`860–1280px`）、受限的垂直高度预算（H5 浏览器扣除地址栏与标签栏后常仅 `600–768px`，弹出软键盘后进一步降至 `340–480px`）以及粗指针触控热区（`≥ 44 × 44px`）。根节点同步缩放后的 `data-vh-band`（`tight ≤ 640`、`compact ≤ 780`、`tall > 780`），统筹协调侧栏、弹窗与传送门浮层的纵向节奏；左下角账号菜单（`AvatarMenu`）将全屏/安装应用等 H5/PWA 快捷操作合并为单行胶囊、在虚拟键盘平板上自动隐藏「快捷键」、在同心卡片浮层内以原地钻取承载**语言**与**显示与缩放**子视图（不弹出错位漂移的次级侧浮层）、支持再次轻点头像干净收起，并在切换左侧导航栏或跨档缩放显示大小时自动重锚至新的触发器（`.sb-dock` / `.rail-foot` / `.topbar`）而不中断。「屏幕圆角避让」默认关闭。选择「自动」后，已安装的平板 PWA（`standalone` / `minimal-ui` / `window-controls-overlay`）会为屏幕圆角预留空间（`--sab-eff`、`--corner-bl-x`）。所有模式均在冷启动首帧写入与侧栏一致的 `<meta name="theme-color">`，避免状态栏闪色。浮层定位器（`place()`）同步感知 `visualViewport.offsetTop`，防止平板 H5 视口平移时浮层偏移。
- **原生移动端（`w < 720px`，或矮屏横屏 `w ≤ 900px && h ≤ 500px`）**：切换为移动原生外壳：Master–Detail 推入栈（`Hub ↔ Detail`）、统一五格底部悬浮毛玻璃导航栏（`工作台 · Companion · [+] 新建 · 电脑 · 更多`，`规划` 下的计划/历史收拢至「更多」顶部精选入口）、独立 `+` 新建一级主页面（顶栏目标工作区切换、Worktree/终端/浏览器/工作区快捷入口与拇指区常驻新建输入框）、精简待办优先的工作台 Hub（含工作区范围切换、轻量工作区横滑条、分段状态筛选条、内联排序与已归档入口、下拉刷新、左右滑动操作行与长按上下文面板）、极简三槽详情顶栏与「已打开内容」底部 Sheet、纯 GPU `translateY` 驱动的多停靠点 `BottomSheet`（`ui/BottomSheet.tsx`）、虚拟键盘回车自动换行的输入栏、终端与鉴权 PTY 辅助键栏（`TerminalAccessoryBar`），以及跟手返回。手机详情页的左缘起点在 Android 为 24–60 像素，iOS Capacitor 或独立网页为 0–34 像素，其他浏览器为 20–48 像素。新建页与会话正文还支持从中部横滑。详见[触控导航与手势](touch-gestures.md)。桌面多窗组分栏在移动端无损保留并投影为上限 2 格的自适应分屏（竖屏手机上下分屏、宽屏矮横屏左右分屏、`640–719px` 方屏折叠屏展开态支持上下与左右四向分屏），配套紧凑分屏顶栏、支持拖至贴边松手合屏的胶囊分割条，以及软键盘弹起时自动将非聚焦窗格折叠为可点击展开的恢复条。
- **触控拖拽、迟滞与触控质感**：统一 Pointer 触控拖拽协调器（`packages/workbench-ui/src/shell/touch-drag.ts`）区分拖拽和静止长按菜单。可拖拽行通常等待 `460ms`，其他行通常等待 `420ms`。舞台标签按住 `45ms` 后即可移动起拖，拖到溢出标签栏的边缘并停留时，标签栏会继续滚动。侧边栏条目和 Hub 卡片向右横拉即可起拖，检查器里的文件、变更和 Agent 条目向左横拉即可起拖。这些条目也支持按住 `140ms` 后拖动，已有的滑动行操作优先。直接上下滑动仍可滚动列表。取消拖拽或落点无效时，若上下文未变，恢复临时收起的入口。已打开标签抽屉中的条目仍在按住 `240ms` 后起拖。从浮层抽屉（平板 `medium-sheet` 左右抽屉、手机 Inspector 抽屉与已打开标签抽屉）拖起条目时自动收起抽屉露出舞台热区，且桌面与触控均支持将文件/变更/Agent 直接拖入输入框插入原子 `@file`/`@agent` 引用胶囊。缩窄跨档时应用 `8px` 防抖迟滞。非移动端主舞台宽 `≤ 600px` 且高 `≥ 460px` 时横向分栏纵向堆叠。全部 `:hover` 规则严格隔离在 `@media (hover: hover) and (pointer: fine)` 内，配套四级 `:active` 按压反馈体系、混合设备 `(hover: none), (pointer: coarse)` 悬停操作显现规则与 `≥ 44 × 44px` 粗指针触控热区（`styles/touch.css`）。

## 平台边界

- Electron：特权工作留在 main/preload 中；渲染进程只获得范围窄、类型化的能力。
- Capacitor：原生功能来自插件，经由平台适配器暴露。
- 浏览器：没有特权适配器。
