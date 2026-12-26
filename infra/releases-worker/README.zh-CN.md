# `releases.ramulus.dev` Cloudflare Worker

[English](README.md) · [Nightly 运维](../../docs/zh-CN/engineering/nightly-builds.md)

该边缘路由提供 Ramulus 正式发版清单和稳定下载地址。

## 路由

- `GET /channels.json`、`GET /stable.json`、`GET /beta.json` 提供渠道元数据，边缘缓存 60 秒，支持跨域请求。优先读取 [.github/workflows/post-release.yml](../../.github/workflows/post-release.yml) 更新的 Cloudflare KV（`RELEASES_KV`），为空时读取最新 GitHub Release 的 `channels.json`。
- `GET /download/{stable|beta}/` 跳转到 `ramulus.dev` 对应渠道的下载页。
- `GET /download/{stable|beta}/{target}` 返回 302，指向所选渠道和目标的文件。
  - 桌面端支持 `mac-arm64`、`mac-x64`、`win-x64`、`linux-appimage`、`linux-deb`、`linux-rpm` 和 `linux-driver-source`。
  - 便携 Linux Host 支持 `portable-linux-x64`、`portable-linux-arm64`。
  - 原生 Host 归档支持 `host-darwin-arm64`、`host-darwin-x64`、`host-win32-x64`、`host-linux-x64-gnu` 和 `host-linux-arm64-gnu`。
  - 移动端支持 `android-apk` 和 `ios-testflight`。
- `GET /download/{stable|beta}/{target}.sha256` 根据 `channels.json` 直接生成 `200 text/plain` 响应，格式为 `<sha256>  <文件名>`，无需在 GitHub Releases 上逐个上传校验文件。附件名为 `<filename>.sha256`。
- 发行域名上的 `GET /install.sh[?channel=stable|beta]` 和精确路径 `ramulus.dev/install.sh` 提供 [Linux 安装器](linux-install.mjs)。两种 glibc 架构共用一份清单快照。发行信息缺失或不一致时返回 503。请与包含 Linux 向导的版本一起启用该路由。参阅[客户端说明](../../scripts/npm/host/README.zh-CN.md#引导安装与配对)。
- `GET /install.ps1[?channel=stable|beta]` 提供可审阅的 PowerShell 脚本。从 `channels.json` 获取 Windows 安装包，用 `Get-FileHash` 核对 SHA-256 和文件大小，再启动单用户 NSIS 安装程序，避免浏览器下载的网络来源标记提示。
- `GET /v{version}/{filename}` 优先从可选的 `RELEASES_R2` 存储桶读取，否则返回 302 跳转至 GitHub Releases。
- `GET /policy-v1.json` 和 `HEAD /policy-v1.json` 从独立的 KV 键读取[签名发布策略](../../docs/zh-CN/engineering/releases.md#签名发布策略)，缓存 60 秒。未配置时返回 404。Worker 不持有签名密钥，也不会根据发版元数据合成策略。

[直装版前端补丁](../../docs/zh-CN/engineering/releases.md#直装版前端补丁)通过 `GET` 或 `HEAD` 访问 `/frontend/v1/{desktop|android}/{stable|beta|nightly}/{shell}/index.json` 和 `/frontend/v1/assets/{sha256}.gz`。签名指针不缓存，按摘要寻址的 gzip 文件以不可变二进制原样返回，不设置内容编码。Worker 仅读取 KV。各通道签名私钥仅保存在对应的受保护环境中。

## Nightly

官网只将 `ramulus.dev/nightly` 和 `ramulus.dev/nightly/` 两个路径重定向到官网各语言的 Nightly 下载页（`ramulus.dev/download/nightly/`）。其余路径仍由原官网 Worker 处理。

每个 Worker 实例只在 GitHub 地址对应的当前 15 秒窗口内复用已校验的索引。下个窗口必须重新读取，撤回后也遵循这一规则。刷新失败不会延长窗口。核对当前索引中的版本和源码提交后，可按摘要复用最多十份已校验的清单。重试索引时使用指向同一分支的完整 Git 引用。

边缘缓存按 SHA-256 保存不可变的清单、Web 资源目录、Web 文件和完整的桌面更新源，最长一天。两个 Worker 在使用缓存前都会按照已授权的摘要核对内容。缓存缺失或损坏时必须重新读取并校验。索引更新后，已撤回的版本立即失去资格。安装包和分段响应仍由代理流式传输。

下载和 Web 服务读取 GitHub 时，如果连接失败或收到 502、503、504 响应且 `Retry-After` 缺失或指定零秒，就在 250 毫秒后重试。若两个原始索引地址都遇到这类故障，再等 250 毫秒，通过 GitHub Contents API 读取同一个时间窗口内 `main` 分支上的同一文件。这次匿名读取受 API 配额限制，仍须通过相同的索引校验。构建产物只重试一次。遇到正数或无法识别的退避时间、意外重定向或无效内容时，停止恢复。

Nightly、正式版和测试版的公网探测遇到暂时性 GET 故障时，每次读取最多重试两次，整轮探测累计最多重试三次。服务端要求等待不超过 60 秒时按要求退避，超出上限或无法识别时探测失败。重试保留原始字节范围和重定向策略，不会重复执行分发步骤。

下载和 Web 服务都只读访问 [Nightly 发行仓库](https://github.com/ramulus-ai/nightly)。只在该仓库启用 Nightly 分发，无需 R2 或新的 Cloudflare 写入密钥。发布任务向草稿上传文件，读回核验 SHA-256，公开不可变预发行，再按文件版本有条件地更新主分支的 `nightly/index.json`。标签指向发行仓库，源码提交记录在清单与发行说明中。

- `/nightly/` 将浏览器导航重定向到官网同一下载页。非浏览器探测和 `?view=basic` 仍能访问服务端渲染的下载列表。`manifest.json` 和三个更新源只读取当前已核验的版本。
- `/nightly/builds/<version>/<file>` 支持 GET、HEAD 和单区间请求。服务在内部跟随 GitHub 下载跳转，客户端仍按原有域名、摘要和签名校验。
- 回退后，缓存传播可能有短暂延迟。索引切换不会删除已公开的 GitHub 附件，清理前仍可通过直链下载。针对严重问题，请另行评估移除相应发行的必要性。

## 部署

1. 使用 `wrangler kv namespace create RELEASES_KV` 创建 Cloudflare KV 命名空间，把 ID 写入 `wrangler.toml`。
2. 新建命名空间时，先核对两个通道的快照并写入 `channels.json`。分发脚本在索引缺失或读取失败时会停止。使用 `wrangler deploy` 部署。
3. 在 GitHub 的 `release` 环境配置 `CLOUDFLARE_ACCOUNT_ID`、`CLOUDFLARE_RELEASES_KV_NAMESPACE_ID` 和具备 KV 读写权限的 `CLOUDFLARE_API_TOKEN`，让 `.github/workflows/post-release.yml` 在每次正式发布后自动更新 `channels.json`。

经批准后，将[独立 Web Worker](wrangler.nightly-web.toml) 绑定到 `nightly.ramulus.app`。先部署独立加密库所需的 Cloud API 迁移及精确匹配的 Nightly OAuth 回调。保留生产和 Beta 站点现有 Worker。Web Worker 核对当前发行索引、清单摘要、`web-assets.json` 及从 `web.tar` 按区间读取的各文件 SHA-256，无需解包。入口页不缓存，只有带内容哈希的资源允许读取保留版本。没有可用发行数据时返回 HTTP 503，未知路径返回 404。

切换指针后从仓库根目录执行 `node scripts/release-nightly-probe.mjs <version> <sha> <manifest-sha256>`，无需写入凭据。它核对三个更新源、每份清单文件的区间 GET 和 ETag、托管 PWA 身份、邀请和回调入口，以及一个入口脚本。探测失败时先核对当前指针，不能据此撤回后来发布的新版本。
