# @ramulus/mobile

[English](README.md)

基于 Capacitor 9 构建的 Ramulus iOS、iPadOS 与 Android 客户端外壳。

以远程 Host 优先模式通过 `createHostDirectoryStore` 挂载 `@ramulus/workbench-ui`，并经由 `WorkbenchPlatform` 及模块化生命周期桥接接入原生 Capacitor 插件。

应用进入后台 25 秒后会暂停空闲的 Host 事件流。系统允许后台运行时，正在查看的会话每次有进展都会将连接再保留两分钟。回到前台后，客户端从已应用的游标恢复订阅并刷新活跃会话。SDK 负责发现可用路由。应用只为超过心跳窗口仍无活动的在线 Host 安排定时检查。

## 架构与源码模块

- `src/main.ts`：入口运行时（`startMobileWorkbench`、`createMobilePlatform`、`createMobileDeviceAdapter`、`installMobileLifecycleHooks`、`createMobileBindingsStorage`、`createMobileRemoteHosts`）。
  - **并行冷启动、精简绑定与推送预取**：`src/bootstrap.ts` 将 `catalogReady` 传入 `startMobileWorkbench`，使已保存 Host 绑定读取、`store.start()`、通过 `preloadSavedConversation` 预取选中工作区或 Companion 的当前会话以及推送深链目标（`agentId`/`companionId`）预取与懒加载 i18n 词典完全并行执行，待词典就绪后挂载 `<Workbench>`。Host 绑定与令牌剥离 `CachedHostTree` 后优先保存在可选的 `SecureStoragePlugin` 中，不可用时回退至 Preferences 或 localStorage。精简树与快照 ETag 由 `HostDirectory` 统一持久化于 IndexedDB（`ramulus-tree-v1`）。
  - **诚实回退探测**：仅当 `Capacitor.Plugins` 中存在 `CapacitorBarcodeScanner` 或 `BarcodeScanner` 时才挂载 `device.scanQrCode`；仅当存在 `Camera`（`@capacitor/camera`）时才挂载 `device.pickMedia`。缺省时不挂载对应方法，使 `HostConnections.tsx` 能够平滑回退至浏览器相机 / JS 二维码解码器，并让 `Composer.tsx` 回退至 `<input type="file">`。
  - 扫码和拍照只请求相机权限。授权后继续原操作，拒绝后显示应用设置指引，取消后直接返回。相册独立可用。原生选择器一次只处理一个请求，以免覆盖尚未返回的回调。
- `src/push.ts`：原生推送通知桥接（`installMobilePushBridge`、`extractPushNotificationDeepLink`、`createHostDirectoryPushTargets`）。首次自动权限申请会等待支持接收推送令牌的 Host 建立连接；桥接捕获 APNs/FCM 令牌后通过 `client.registerPushToken?.({ platform, token, deviceLabel })` 注册至各已连接远程 Host，并将通知点击路由至深链路由器。Agent、Companion 与 Plan 目标会作为与渠道无关的数据进行校验，并解析为本安装的 Scheme；旧 Host 的 `ramulus://` 目标链接继续受支持，外部 URL 与 OAuth/系统链接仍遵循各自渠道规则。
- `src/biometrics.ts`：生物识别应用锁（`isBiometricLockEnabled`、`setBiometricLockEnabled`、`probeBiometricCapability`、`verifyBiometricUnlock`、`createBiometricResumeGate`）。将用户开关持久化于 `ramulus.mobile.biometricLock`，安全探测 `NativeBiometric` / `BiometricAuth`，在前台恢复时执行解锁校验，同时绝不锁死缺少生物识别硬件或原生插件的设备。
- `src/share-intake.ts`：系统入站分享接收（`parseIncomingShareUrl`、`parseSendIntentResult`、`formatIncomingShareText`、`installMobileShareIntake`）。解析来自 iOS Share Extension 的 `ramulus://share#...` URL 与 Android `ACTION_SEND` / `ACTION_SEND_MULTIPLE` Intent，派发 `ramulus:share-intake` 事件并将分享的文本、链接与媒体填入 Workbench 草稿。
- `src/bootstrap.ts` + `index.html`：通过 `@ramulus/workbench-ui/vite-boot` 与 `@ramulus/web` 共享的首屏枝杈标志与加载失败重载恢复机制。
- `capacitor.config.ts`：官方 Capacitor 9 `CapacitorConfig` 配置（Stable 使用 `appId: "dev.ramulus.mobile"`，Nightly 构建标志会切换为 `dev.ramulus.mobile.nightly`；`webDir: "dist"`、`SystemBars`、`Keyboard.resize = "none"`、有界原生启动屏回退与 `ios.allowsLinkPreview = false`）。
- `android/app/src/main/java/dev/ramulus/mobile/RamulusNativeChromePlugin.java`：第一方 Android 原生插件，负责全屏边缘到边缘 `WindowInsets`、帧同步 `WindowInsetsAnimationCompat` 输入法动画追踪（`adjustNothing`）、系统栏与 WebView 画布着色以及 `WebView` 字体缩放/滚动条归一化（`setTextZoom(100)`）。
- `ios/App/App/RamulusNativeChromePlugin.swift`：第一方 iOS/iPadOS 原生插件（`RamulusBridgeViewController` + `RamulusNativeChrome`），负责 `WKWebView.scrollView` 偏移锁定、携带真实系统时长与 UIKit 弹簧曲线（`easing`）的 `UIKeyboardWillChangeFrameNotification` 重叠高度追踪、实时安全区更新、`UIAccessibility.isReduceTransparencyEnabled` 降低透明度无障碍桥接（`getAccessibilityPreferences` / `accessibilityChanged`，兼容 iOS 15–17.3 WKWebView）以及原生窗口/状态栏着色。

## 原生 Capacitor 9 插件矩阵

二进制导出按 192 KiB 分块流式写入 Filesystem 桥接；关闭系统分享面板后即删除临时文件。在应用启动、恢复或导出完成时，外壳每小时最多检查一次导出缓存，回收超过 24 小时的文件并将旧导出裁剪至 128 MiB 以内，同时保护正在进行的分享并为近期接收方保留至少一小时读取窗口；操作系统自身也会管理缓存目录。

每次导出使用独立的临时目录，让分享面板显示原文件名，同时隔离同名文件。设备无法访问签名地址时，工作区下载可使用可读流。文件系统桥接与直连下载一样按 192 KiB 分块写入。读取中断时会删除未完成的导出文件，并且不会打开分享面板。

运行时桥接均会安全探测 `Capacitor.Plugins`，确保 Web 预览与 Vitest 单元测试无需原生二进制即可运行。原生 iOS/Android 构建使用 Capacitor `9.2.0`，集成能力如下：

| 能力 | Capacitor 插件包 | 原生插件键名 |
| --- | --- | --- |
| 生命周期、返回键与 URL | `@capacitor/app` | `App` |
| 外部链接 | `@capacitor/browser` | `Browser` |
| 相机与相册选择 | `@capacitor/camera` | `Camera` |
| 剪贴板读写 | `@capacitor/clipboard` | `Clipboard` |
| 文件导出与存储 | `@capacitor/filesystem` + `@capacitor/share` | `Filesystem`、`Share` |
| 触觉反馈 | `@capacitor/haptics` | `Haptics` |
| 键盘动画 | `@capacitor/keyboard` + 第一方 `RamulusNativeChrome`（iOS 与 Android） | `Keyboard` / `RamulusNativeChrome` |
| 本地提醒 | `@capacitor/local-notifications` | `LocalNotifications` |
| 网络连通性 | `@capacitor/network` | `Network` |
| 偏好存储 | `@capacitor/preferences` | `Preferences` |
| APNs / FCM 后台推送 | `@capacitor/push-notifications` | `PushNotifications` |
| 屏幕方向锁定 | `@capacitor/screen-orientation` | `ScreenOrientation` |
| 系统出站分享面板 | `@capacitor/share` | `Share` |
| 启动屏 | `@capacitor/splash-screen` | `SplashScreen` |
| 系统栏与状态栏 / 全面屏适配 | Capacitor 9 `SystemBars` + `@capacitor/status-bar` + `RamulusNativeChrome` | `RamulusNativeChrome` / `SystemBars` / `StatusBar` |
| 原生二维码扫描 | `@capacitor/barcode-scanner`（或 `@capacitor-mlkit/barcode-scanning`） | `CapacitorBarcodeScanner` / `BarcodeScanner` |
| 可选：Keychain / Keystore | 可选社区插件（注册时同步探测） | `SecureStoragePlugin` |
| 可选：生物识别应用锁 | 可选社区插件（注册时同步探测） | `NativeBiometric` / `BiometricAuth` |
| 可选：Android `ACTION_SEND` | 可选社区插件（注册时同步探测） | `SendIntent` |

## 本地开发与 Capacitor 同步

iOS 和 iPadOS 的最低版本为 16。运行 Xcode 前先执行 `pnpm --filter @ramulus/mobile cap:sync`，使 Swift Package Manager 使用当前安装的 Capacitor 源码。Android 构建使用 JDK 21、Gradle 9.8.2 和 SDK 37，最低 API 级别仍为 26。

```sh
# 1. 运行单元测试与类型检查
pnpm --filter @ramulus/mobile test
pnpm --filter @ramulus/mobile typecheck

# 2. 构建 Web 产出品至 apps/mobile/dist/
pnpm --filter @ramulus/mobile build

# 3. 将 dist/ 与原生插件同步至 ios/ 和 android/
pnpm --filter @ramulus/mobile cap:sync

# 4. 可复现地构建 Android Debug/Release APK
pnpm --filter @ramulus/mobile build:android -- --out-dir <output-dir>

# 5. 打开原生 IDE 工程
pnpm --filter @ramulus/mobile cap:ios
pnpm --filter @ramulus/mobile cap:android

# 6. 项目内置模拟器 T3 验收（仅触及原生桥/系统栏/输入法/深链时使用）
pnpm accept:mobile doctor --json
pnpm accept:mobile boot --platform android --json
pnpm accept:mobile connect --platform android --accept-name <task> --root <accept-root> --open --json
```

iOS 系统启动屏、Capacitor Storyboard 与 Android 启动 Drawable 均与 HTML 入口居中对齐同一枚枝杈标志（iOS 为 48 pt，Android 为 48 dp）。iOS 在文档完成首绘后释放原生遮罩，Android 在入口加载完成后释放 pre-draw 闸门，HTML 启动层在 Workbench 首次提交后淡出；开启「减弱动态效果」时标志保持静止并跳过淡出动画。

原生与 PWA 图标及启动图资产通过 `pnpm --filter @ramulus/mobile generate:icons`（`scripts/generate-icons.ts`）确定性生成。

## 原生工程（`ios/` 与 `android/`）

- **iOS（`ios/App/`）**：
  - `App/Info.plist`：声明 `ramulus://`（`CFBundleURLTypes`）、允许私网直连 HTTP Host 的 `NSAppTransportSecurity`（`NSAllowsLocalNetworking`）与 `NSLocalNetworkUsageDescription`、相机/相册/麦克风/语音识别/面容 ID 权限用途说明以及 `remote-notification` 后台模式。
  - `App/*.lproj/InfoPlist.strings` 为相机、面容 ID、本地网络、麦克风、相册与语音识别提供全部十种受支持语言的权限说明。
  - `App/App.entitlements`：声明 `aps-environment`、与 `ShareExtension` 共享的 App Group `group.dev.ramulus.mobile` 以及 Associated Domains 配置（`applinks:ramulus.app`）。
  - `App/AppDelegate.swift`：将自定义 URL Scheme、Universal Links 与 APNs 注册回调桥接进 Capacitor。
  - `App/RamulusNativeChromePlugin.swift` + `App/SceneDelegate.swift`：第一方 `RamulusBridgeViewController` + `RamulusNativeChrome` 桥接，实现 UIKit 同步键盘动画曲线、`WKWebView` 滚动偏移锁定、安全区更新与系统栏着色。
  - `ShareExtension/Info.plist` + `ShareExtension/ShareViewController.swift`：接收来自 iOS 系统分享面板的文本、URL、图片与文件，并通过 `ramulus://share#...` 转发给主应用。
- **Android（`android/`）**：
  - `app/src/main/AndroidManifest.xml`：声明 `INTERNET`、`ACCESS_NETWORK_STATE`、`ACCESS_LOCAL_NETWORK`、`CAMERA`、`RECORD_AUDIO`、`MODIFY_AUDIO_SETTINGS`、`POST_NOTIFICATIONS`、`USE_BIOMETRIC`、`android:windowSoftInputMode="adjustNothing"`、按渠道隔离的 `ramulus://` / `ramulus-nightly://` 深链、正式版专用的 App Links（仅在 `app/src/official/AndroidManifest.xml` 声明 `https://ramulus.app/{pair,invite}`）以及 `ACTION_SEND` / `ACTION_SEND_MULTIPLE` 分享接收。
  - `RamulusLocalNetworkPlugin` 在 Android 17（API 37）及以上版本首次使用局域网路径时申请本地网络权限。若拒绝，可在 Android 的 Ramulus 应用权限中允许访问后重试。关闭 Relay 时，请确认设备与 Host 在同一可信局域网，且邀请中的地址仍可达。地址变更后可重新生成邀请。明文 HTTP 不加密流量，配对时仍须验证 Host 身份。
  - `app/src/main/res/values/styles.xml` 与 `values-night/styles.xml`：与默认浅色（`#FFFFFF`）和深色（`#18191E`）配色背景一致的启动与窗口底色。
  - `app/src/main/res/values-*/strings.xml` 与 `app/src/main/res/xml/locales_config.xml`：通过 `AndroidManifest.xml` 中的 `android:localeConfig="@xml/locales_config"` 声明原生单应用 10 语种支持（`en`、`zh-CN`、`zh-TW`、`ja`、`ko`、`es`、`fr`、`de`、`pt-BR`、`ru`），并与本地化的 iOS `.lproj/InfoPlist.strings`、Android 通知渠道、生物识别弹窗及系统分享导入草稿协同工作。
  - `app/build.gradle`：配置 `applicationId "dev.ramulus.mobile"`、`minSdk 26`、`targetSdk 37`、Release 构建的 R8 混淆与资源裁剪（及可选 `-PsplitAbi=true`）、按 `google-services.json` 存在与否条件启用 FCM，以及基于环境变量的发布签名与自动未签名回退。Nightly 构建变体使用 `dev.ramulus.mobile.nightly`、`Ramulus Nightly` 和 `ramulus-nightly://`；Stable 仍使用 `dev.ramulus.mobile` 与 `ramulus://`。仅当当前构建变体包含 Firebase 应用资源时，Android 桥接才会暴露推送通知能力。

## 移动端更新检测

使用 `-PramulusDirectApk=true` 构建的 Android 直装 APK 和 Android Nightly 可在非计费网络接收[签名界面修复](../../docs/zh-CN/engineering/releases.md#直装版前端补丁)。安装包须内置对应公钥。原生加载器校验私有目录中的文件，沿用原有 Capacitor 来源，保留 APK 内置资源用于恢复。在「设置 → 关于与更新」关闭「自动更新界面」，下次冷启动会使用原始界面。该设置与完整 APK 下载相互独立。单独构建 Play 应用包时不传直装参数。Play 安装和 iOS 不使用此加载器。

内置公钥的客户端会在提示和交接前，针对实际 iOS 或 Android 版本核对[签名灰度策略](../../docs/zh-CN/engineering/releases.md#跨端发布修复)。仅直接分发的 Android Nightly 支持在非计费且非漫游的网络下自动预下载 APK。签名规则须开启 `prefetch`。在「设置 → 关于与更新」选择「有更新时提醒」可关闭自动下载。用户手动检查不会启动下载，后台下载不会打开安装器。已跳过、已取消或已预下载的版本不会再次自动下载。

原生应用启动后会检查更新，回到前台或恢复联网时按五分钟冷却时间补检，在前台且联网时每六小时检查一次。自动检查 Nightly 清单时，若网络请求失败或返回 502、503、504，应用会在一分钟后仍处于前台且联网时补查一次。服务端要求等待更久或等待时间格式不受支持时跳过补查。也可在「设置 → 关于与更新」手动检查或重试。正式版和测试版使用 `channels.json` 中对应移动平台的版本。Android Nightly 根据全局构建序号检查 `nightly/manifest.json` 中标记为已签名的 Android 安装包。

「稍后」会在本次使用期间隐藏提醒。「跳过此版本」会让这台设备在重启应用后也不再提醒该版本。这两种情况下仍可在设置中更新。发布下一版时会再次提醒。

Android 优先打开已发布的 Google Play 链接。直接下载 APK 时，`RamulusApkUpdate` 桥接插件会在你点击下载后把相应的官方安装包交给系统下载管理器。Android 10 及以上版本保存到公共下载目录，Android 8 和 9 由系统管理存放位置。更新卡片显示进度，下载停滞时可以取消后重试。回到应用时，Ramulus 会根据保存的下载任务编号检查进度，在打开文件前校验大小和 SHA-256。重新检查更新时可以恢复同一下载任务，不会自动启动其他应用。

Nightly 下载成功后会在前台打开 Android 安装界面。系统可能会询问是否允许安装此来源的应用，最终由你确认安装。只有 Nightly 声明了安装权限。无法打开安装界面时，Ramulus 会打开系统下载列表，并在更新卡片上显示文件名。其他 Android 版本直接下载 APK 后会打开系统下载列表。iOS 正式版优先打开 App Store，测试版优先打开 TestFlight。检查或下载失败时，仍可进入当前渠道的[官网下载页](https://ramulus.dev/zh-CN/download/#mobile)。

## AI 共享与上架核验

仅原生 iOS 应用询问 AI 共享权限。首次配对可操作的 Host 时，选择「配对并允许」可授权本机配对的所有 Host 将任务内容发送给各自配置的第三方 AI 服务。选择「仅配对」则保持共享关闭。本设备会记住选择，覆盖现有及以后的连接，重启或更换模型后仍然有效。可在「设置 → 我的 Host」更改。未选择时，旧连接和仅通过 Cloud 添加的连接默认关闭共享。关闭共享后，本设备会阻止新的 AI 任务和重试，不弹出授权对话框。仍可查看内容、停止任务和停用定时任务。关闭共享不会撤回已上传的文件，也不会停止已运行或已安排的任务。Host 设备授权和 Agent 原生审批保持独立。

提交每个发行版本前，按实际部署记录以下核验结果。

退出账号后检查「设置 → 关于」的隐私政策链接，与登录页和账号设置中的链接对照。公开站点默认使用 [ramulus.dev](https://ramulus.dev/privacy/) 的本地化页面。账号界面可使用 Cloud 部署提供的隐私政策地址。另行核实正式配对域名，两个原生工程仍使用 `ramulus.app` 作为关联链接域名。

1. 主应用和分享扩展分别打包 `PrivacyInfo.xcprivacy`。主应用用 `CA92.1` 声明 [Preferences](https://capacitorjs.com/docs/apis/preferences)，两个目标均用 `C617.1` 声明[文件时间戳](https://capacitorjs.com/docs/apis/filesystem)，扩展用其清理共享目录。检查 Xcode 归档隐私报告和所有 SDK。项目未预填 `ITSAppUsesNonExemptEncryption`，需按实际加密实现和销售地区完成 [Apple 出口合规](https://developer.apple.com/help/app-store-connect/manage-app-information/overview-of-export-compliance/)核验。
2. 按实际收集、传输、用途、保留、删除和关联身份情况逐项核对商店披露和公开隐私政策。检查账号、付款、诊断日志、消息、文件、相机与相册、录音及 Host 或系统语音识别、设备标识和推送。设备令牌、设备名称及偏好可注册到各已连接 Host。核对 APNs、FCM、推送网关和 [AI 服务商](https://developer.apple.com/app-store/review/guidelines/#privacy)实际接收的数据。测试拒绝和关闭权限后的行为。
3. 使用测试账号验证应用内账号设置的隐私政策链接及[删除账号](https://developer.apple.com/help/app-review/guideline-reference/5-1-1-account-deletion)流程，包括输入 `DELETE`、服务端删除、会话失效及保留例外。核实 [Google Play](https://support.google.com/googleplay/android-developer/answer/13327111) 提交的公开网页可在未安装应用时发起删除请求。
4. 构建生成 `dist/legal/`。在本目录执行 `node scripts/verify-package.mjs <包路径>`，核对 .app、APK 或 AAB 中的许可文件和 iOS 清单。结合 SwiftPM 锁定版本和 Android 工作流产物 `android-release-dependencies.txt`（Gradle `:app:dependencies --configuration releaseRuntimeClasspath`）核对原生组件许可及再分发条款。即使未配置 FCM，插件仍依赖 ML Kit 条码扫描和 Firebase Messaging。按启用的功能和 SDK 版本核对 [ML Kit 条款](https://developers.google.com/ml-kit/terms)、[ML Kit 数据披露](https://developers.google.com/ml-kit/android-data-disclosure)和 [Firebase 数据披露](https://firebase.google.com/docs/android/play-data-disclosure)。

## 签名、APNs / FCM 与发布 CI

发布构建由 [`.github/workflows/release-mobile.yml`](../../.github/workflows/release-mobile.yml) 在 `main` 或 `release/*` 上通过 `workflow_dispatch` 触发，并传入与主线 `vX.Y.Z` 对齐的 `version`。

推送标签只构建产物。默认构建未签名的 Android 发布版 APK 和 iOS 模拟器应用。签名时在 `main` 上手动启用 `require_signing`。分发前检查签名后的 APK 和 AAB 或 iOS 归档。iOS 归档的两个目标均使用工作流运行序号作为构建号，需核对商店发行版本和构建号。

Android Nightly 构建由 [`.github/workflows/nightly-android.yml`](../../.github/workflows/nightly-android.yml) 提供，并使用固定提交和全局 `X.Y.Z-nightly.N` 版本。它会打包一个通用 APK，命名为 `Ramulus-Nightly-<version>-android.apk`，并在 `SHA256SUMS` 中记录 APK 的 SHA-256。独立的应用 ID 和 URL Scheme 允许它与 Stable 并行运行；全局 Nightly 序号作为 Android `versionCode`，后续构建即可升级同一安装。

已签名的 Nightly 构建使用受保护的 `nightly-signing` 环境和持久 Android 密钥库。请在该 GitHub Environment 中设置 `ANDROID_NIGHTLY_CERT_SHA256` 变量，填入签名证书的小写 SHA-256 指纹。工作流会逐次核对已签名 APK 的指纹，并将指纹随构建产物一并提供，以防密钥意外变更导致无法升级。未签名演练包不能升级已签名安装。

仅在手动运行、启用 `upload_testflight` 且选择 `ios` 或 `all` 时，工作流才会导出并上传 IPA。该操作要求 iOS 签名、通过校验的导出产物及 App Store Connect 凭据。签名密钥放在 `release-signing` 环境，上传凭据仅放在 `mobile-store` 环境。维护者批准后，独立任务核对 IPA 的 SHA-256 再上传。另行核实处理结果。

- **Android 签名与 FCM**：
  - `ANDROID_KEYSTORE_BASE64`、`ANDROID_KEYSTORE_PASSWORD`、`ANDROID_KEY_ALIAS`、`ANDROID_KEY_PASSWORD`
  - `ANDROID_GOOGLE_SERVICES_JSON_BASE64`（可选，用于 FCM 的 Firebase `google-services.json`）
- **iOS 签名与 TestFlight**
  - `APPLE_TEAM_ID`、`APPLE_CERTIFICATE_BASE64`（Apple Distribution P12），受密码保护的证书还需 `APPLE_CERTIFICATE_PASSWORD`
  - `APPLE_PROVISIONING_PROFILE_BASE64` 对应 `dev.ramulus.mobile`，`APPLE_SHARE_EXTENSION_PROVISIONING_PROFILE_BASE64` 对应 `dev.ramulus.mobile.ShareExtension`。使用配套的 App Store 描述文件。
  - 仅上传时需要 `APP_STORE_CONNECT_API_KEY`（Base64 编码的 P8）、`APP_STORE_CONNECT_KEY_ID`、`APP_STORE_CONNECT_ISSUER_ID`

APNs 投递凭据在推送网关单独配置。发布工作流无需访问网关私钥。

## 脚本与依赖

- 脚本：`dev`、`build`、`preview`、`cap:sync`、`cap:ios`、`cap:android`、`build:android`、`generate:icons`、`typecheck`、`test`
- 工作区依赖：`@ramulus/core`、`@ramulus/client`、`@ramulus/workbench-ui`、`@ramulus/i18n`

[源码组织](../../docs/zh-CN/architecture/source-organization.md) · [分层架构](../../docs/zh-CN/architecture/layering.md)
