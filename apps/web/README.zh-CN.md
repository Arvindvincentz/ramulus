# @ramulus/web

[English](README.md) · [发版与应用更新](../../docs/zh-CN/engineering/releases.md)

所有来源的共用 HTML 外壳都禁止索引，覆盖配对、邀请、分享和预览入口。以纯文本提供 `/robots.txt`，允许爬虫读取导航页的索引指令。规范网址、分享卡片和公开文档由 ramulus.dev 提供。访问授权仍由 Host 负责。

远程生产构建可内置[签名更新检查](src/worker-policy.ts)。官方托管网页在缓存新外壳和主动激活时核对发布版本、源码提交和本地灰度分组。首次访问与自托管网页跟随部署内容。已经缓存等待激活的版本不能依靠此检查撤回。参见[跨端发布](../../docs/zh-CN/engineering/releases.md#跨端发布修复)。

[托管 Web 流程](../../docs/zh-CN/engineering/releases.md#托管-web)使用未写入发行版本的远程模式 CI 构建。有用户可见的变化时，在 [changes](changes) 添加双语说明。已加载页面从文档读取 `ramulus-web-release`，等待激活的服务工作线程提供自己的元数据。旧标签页在新版就绪时依然显示当前使用的版本。静默更新可在设置中执行。带标签和自托管的构建沿用原来的版本和发布链接。

生产构建会在 `dist/legal/` 写入项目许可、品牌条款、第三方声明、依赖和字体授权文本。独立部署保留整个目录，验证 `/legal/dependencies.txt` 返回原始文本。

Nightly Host 随包提供的同源 Web 和 `nightly.ramulus.app` 单独构建的远程 PWA（`VITE_RAMULUS_WEB_MODE=remote`）都设置 `VITE_RAMULUS_DISTRIBUTION=nightly`，使用 `/manifest-nightly.webmanifest`、`ramulus-nightly-shell-*` 缓存、Nightly 图标及与安装包相同的已验证提交。远程版有独立来源，读取[当前发行索引](../../infra/releases-worker/README.zh-CN.md#nightly)。更新检查拒绝其他渠道，刷新 Web 不会更改 Host 版本。

同源 `/pair#…` 链接先交换会话 Cookie，再启动订阅。配对期间跳过上次目标预取和旧缓存提示。每次从配对链接进入都使用独立的投影与 SSE 命名空间，只有成功后才保存供后续访问复用，键中不含配对码。远程 Relay 和会话视图按需加载。构建清单分别列出首屏模块和离线安装需要的附加依赖。

共享 Workbench 的浏览器 Web/H5 构建产物。

单一构建适配全浏览器：桌面浏览器呈现 Web 形态，手机浏览器呈现 H5 形态，不依赖任何原生特权。详见[客户端](../../docs/zh-CN/architecture/clients.md)。

两个 H5 入口均声明 `interactive-widget=resizes-content`。支持该设置的浏览器会在软键盘弹出时缩小布局视口，让光标保持可见，顶栏无需跟随页面平移。在忽略该设置的浏览器中，工作台仍会跟随视觉视口调整。在 iPhone 和 iPad 上，每次轻点输入框都会在 Safari 平移页面之前通过 `preventScroll` 聚焦，光标仍由系统根据轻点位置放置。

支持两种自动启动模式：
- **同源 Host 模式**：由 Host 直接托管（`/` 或 `/pair#<code>`）时，通过同源 HTTP/SSE 连接该 Host。
- **零安装远程 Relay 模式**：由 `@ramulus/relay` 托管（`<meta name="ramulus-web-mode" content="remote">`）、使用 `VITE_RAMULUS_WEB_MODE=remote` 构建或经通用邀请链接（`/invite#<payload>`）打开时，在浏览器内挂载 `createHostDirectoryStore` + `defaultRouteFetch`（`@ramulus/relay-transport`），无需安装 Tailscale 或原生手机 App 即可经由局域网、Tailscale 或 Relay 端到端加密通信。尚未配对时，入口页提供 PWA 安装、账号登录、电脑上的 npm 启动命令、设备配对、桌面下载与演示。演示按需加载样例数据，仅保存在内存。

在 ramulus.app 中打开“设置 → 我的 Host”，选择已配对的电脑，进入“维护 Host”。目标 Host 检查自己的发布渠道。刷新网页应用和切换 Host 版本相互独立。旧版本需要先在目标电脑升级一次。[开启权限和恢复操作](../../docs/zh-CN/architecture/host-continuity.md#web-维护-host)

需要热更新开发时，请运行 `pnpm dev:web` 并另行启动 `pnpm host` 或 `pnpm dev:host`（自动化验收可直接运行 `pnpm accept:env up` 一键拉起隔离测试端口全栈）。若 Host 使用了自定义端口或主目录，请在 Web 开发服务器侧设置匹配的 `RAMULUS_HOST_URL` 与 `RAMULUS_HOME`。Vite 开发代理会自动使用本机 Host 令牌为本机同源 HTTP、SSE 与 WebSocket 请求鉴权，并在开发态支持通过 `RAMULUS_ACCEPT_FAULT_FILE` 动态注入弱网/断网/断流故障（`pnpm accept:env fault`）。更换 Host 实例导致 SSE 响应中断时，代理会关闭浏览器端的事件流，让客户端立即开始重连。仅在 Vite 开发态与 `fixtures.html` 中（`import.meta.env.DEV`），支持通过 `?skipOnboarding=1&appearance=light|dark|system&locale=zh-CN|en|system&palette=...` 在首帧前预置外观、语言与引导状态；生产构建会完全忽略这些参数。

打开头像菜单或**设置 › 通用**可切换全屏或安装 Ramulus。全屏控件同步跟随浏览器全屏变更事件；安装流程在浏览器支持时呼出原生安装提示，其他设备则展示浏览器菜单指引。通过明文 HTTP 远程访问时，Ramulus 会弹出每设备仅提示一次的 HTTPS 配置引导弹窗（用户关闭后在该设备永久静默，直至在**设置 › 通用**中手动再次打开），列出已配置或 Tailscale Serve 的 HTTPS 地址及局域网明文 HTTP 回退方案。安装前请先在 HTTPS 源地址完成一次配对。[Host HTTPS 配置](../host/README.zh-CN.md#设备访问)

新版 [npm 启动器](../../scripts/npm/README.zh-CN.md#把工作台安装为-pwa)的 `pwa` 和 `web --pair` 会打开本机 Host 的 `/?shortcut=install` 或 `/pair?shortcut=install#<code>`。工作台处理一次该参数，直接打开通用设置中的安装入口。点击安装后才会请求浏览器弹窗。下次正常启动时仍可进入首次使用引导。

在安全的远程网页中，配对完成后可以直接选择「安装 Ramulus」。浏览器支持时会弹出安装确认，否则打开通用设置中的手动安装说明。安装与设备授权相互独立，已安装的应用窗口不会重复显示安装入口。重开远程应用时，如果有已启用且有效的配对，并且没有待处理的配对或令牌轮换，应用会直接进入工作区。仍可手动打开引导。

在本机回环地址的顶层窗口中，用户也可以选择「连接 ramulus.app」。确认后才会向本机 Host 请求一次性邀请。邀请仅保留当前回环地址，通过官方 `/invite#…` 链接进入设备配对，权限为所有工作区的读取与操作。浏览器登录凭据留在本机来源。在空白网页中复制命令后，页面最多等待十分钟。相同浏览器资料中的配对完成且授权写入后，原窗口直接载入已保存的连接，不重复注册。两个来源的 PWA 安装和登录状态各自独立。

运行 `pnpm --filter @ramulus/web test` 执行浏览器客户端测试。工作区验证和 CI 会调用已声明的 `test` 脚本。浏览器行为与真实 Host 连接按[隔离验收指南](../../docs/zh-CN/engineering/verification.md)验证。

运行 `pnpm start:web` 可在 Host 上验证生产构建产物与浏览器配对流程。如需构建合成 UI 夹具页，运行 `pnpm --filter @ramulus/web build:fixtures` 生成 `dist-fixtures/`，再将 `RAMULUS_WEB_DIST` 显式设为该目录的绝对路径即可托管访问。

生产版 HTML 预加载核心模块和当前语言包。常规同源访问会提前发起一次快照请求，在支持超时的环境中限时 30 秒。存储的校验器必须同时匹配查询路径和当前配对范围。远程页面、分享、配对、邀请及带片段的链接跳过这次读取。

Service Worker 校验 HTML 中精确的构建标记。安装入口、远程外壳和已有会话的离线依赖时每批处理 6 项，复用上一版中哈希相同的资源。安装失败会丢弃未完成的缓存。根页面导航先返回缓存，再在后台检查更新；当文档标记变化时通过 `waitUntil` 保持 Worker 存活直至 `registration.update()` 完成。关闭省流模式时，激活后可预热当前语言包、编辑器、新建 Agent 模块及其静态依赖。其他懒加载分包在首次使用时缓存。API、配对和邀请请求绕过 Worker。

关闭旧版标签页或选择「刷新」后，新 Worker 会激活。如果旧分包加载失败，网页版会先确认网络可达，再为新 Worker 的安装与接管预留最多 4 秒，随后尝试重载。离线或有未保存的文件更改时不会自动重载。其他标签页仍可从上一版缓存读取已缓存的带哈希 JS 和 CSS 分包。

更新卡片从 Worker 读取版本、摘要和重要级别。有版本标签时可打开对应的 GitHub 发布说明，未标版本时可查看发布列表。选择「稍后」会在同源标签页中隐藏该构建的提示。「设置 › 关于与更新」仍可刷新和手动检查。激活等待超过 10 秒后可重试。

页面以 `updateViaCache: "none"` 注册 `/sw.js`，无需等待远程外壳模块加载。启动和恢复时会比对文档的 `ramulus-shell` 标记与当前 Worker 的构建标识，即使错过控制器切换事件也能提示刷新。标签页可见且联网时，Nightly 每 15 分钟检查一次，其他渠道每小时检查一次。回到前台或从前进后退缓存恢复时，距上次检查满 5 分钟就会检查。恢复联网后会补检。注册、检查或安装失败后，页面在可见且联网时依次等待 30 秒、2 分钟和 5 分钟重试。

- 入口：`src/main.tsx`。挂载前会消费 PWA `manifest.webmanifest` 主屏快捷入口（`/?shortcut=new|companion|attention`）与系统分享目标（`/?share_title|text|url=...`）、启用多标签页共享 SSE（`sharedSseKey` / `sharedSse: true`）、启动 `store.start()`，并在非配对流程中通过 `preloadSavedConversation` 并行预取上次聚焦的 Agent 或 Companion 会话，同时按启动模式懒加载语言词典（远程 Relay 模式读取 `ramulus.workbench.remote.v1`，同源 Host 模式读取 `ramulus.workbench.v1`，通过 `@ramulus/i18n/runtime` 的 `resolveSavedLocale` + `loadCatalog`），使首屏词典加载与消息拉取并行重叠且零闪烁。在远程 Relay 模式（`src/remote-shell.ts`）下，网络接口变化会同步至 `store.directory.setNetworkType()`。仅带宽估计变化时会保留正在进行的路由确认。非回环源和远程会话在页面隐藏 25 秒后暂停。系统允许后台运行时，正在查看的会话每次有进展都会将连接再保留两分钟。回到前台后恢复订阅并刷新活跃会话。模块加载期间页面绘制与当前主题配色匹配的枝杈标志，Workbench 首次提交后平滑淡出，启动失败时提供一键重载。
- 工作区依赖：`@ramulus/core`、`@ramulus/client`、`@ramulus/workbench-ui`、`@ramulus/i18n`

[源码组织](../../docs/zh-CN/architecture/source-organization.md) · [分层架构](../../docs/zh-CN/architecture/layering.md)

Web 和工作台改动优先查看 PR CI 的 H5 证据。用 `pnpm verify:remote collect <id> --media` 取得画面并逐项审查。按需补验未覆盖的实际场景。
