# `releases.ramulus.dev` Cloudflare Worker

[English](README.md) · [Nightly 运维](../../docs/zh-CN/engineering/nightly-builds.md)

该边缘路由提供 Ramulus 正式发版清单和稳定下载地址。

## 路由

- `GET /channels.json`、`GET /stable.json`、`GET /beta.json` 提供渠道元数据，边缘缓存 60 秒，支持跨域请求。优先读取 [.github/workflows/post-release.yml](../../.github/workflows/post-release.yml) 更新的 Cloudflare KV（`RELEASES_KV`），为空时读取最新 GitHub Release 的 `channels.json`。
- `GET /download/{stable|beta}/{target}` 返回 302，指向所选渠道和目标的文件。
  - 桌面端支持 `mac-arm64`、`mac-x64`、`win-x64`、`linux-appimage`、`linux-deb`、`linux-rpm` 和 `linux-driver-source`。
  - 便携 Linux Host 支持 `portable-linux-x64`、`portable-linux-arm64`。
  - 原生 Host 归档支持 `host-darwin-arm64`、`host-darwin-x64`、`host-win32-x64`、`host-linux-x64-gnu` 和 `host-linux-arm64-gnu`。
  - 移动端支持 `android-apk` 和 `ios-testflight`。
- `GET /download/{stable|beta}/{target}.sha256` 根据 `channels.json` 直接生成 `200 text/plain` 响应，格式为 `<sha256>  <文件名>`，无需在 GitHub Releases 上逐个上传校验文件。
- `GET /install.ps1[?channel=stable|beta]` 提供可审阅的 PowerShell 脚本。从 `channels.json` 获取 Windows 安装包，用 `Get-FileHash` 核对 SHA-256 和文件大小，再启动单用户 NSIS 安装程序，避免浏览器下载的网络来源标记提示。
- `GET /v{version}/{filename}` 优先从可选的 `RELEASES_R2` 存储桶读取，否则返回 302 跳转至 GitHub Releases。

## Nightly

Worker 通过可选的 `NIGHTLY_R2` 绑定读取**独立的私有 R2 存储桶**。没有绑定时，下载页显示暂无构建，更新源返回 404。Nightly 请求不会读取正式版 KV 或 GitHub Releases。

- `/nightly/` 提供下载页。通过 `?lang=en` 或 `?lang=zh-CN` 选择英文或简体中文。
- `/nightly/manifest.json` 和 `/nightly/nightly{,-mac,-linux}.yml` 使用 `nightly/index.json` 的第一条发布记录。Worker 核对清单摘要和文件列表，缓存规则应排除这些地址。
- `/nightly/builds/<version>/<file>` 支持 GET、HEAD 和单区间字节请求。只有仍然保留的已发布构建可见。保持存储桶公共开发地址和直连自定义域名关闭。

获批后创建存储桶，在 [wrangler.toml](wrangler.toml) 中启用注释的绑定，并给受保护的 [Nightly 工作流](../../.github/workflows/nightly-build.yml) 配置相同桶名。S3 API 凭据仅授权该专用桶。Worker 无需写入凭据。部署前在仓库根目录运行 `node --test scripts/release-nightly.test.mjs scripts/release-channels.test.mjs`。

## 部署

1. 使用 `wrangler kv namespace create RELEASES_KV` 创建 Cloudflare KV 命名空间，把 ID 写入 `wrangler.toml`。
2. 使用 `wrangler deploy` 部署。
3. 在 GitHub 的 `release` 环境配置 `CLOUDFLARE_ACCOUNT_ID`、`CLOUDFLARE_RELEASES_KV_NAMESPACE_ID` 和具备 KV 写权限的 `CLOUDFLARE_API_TOKEN`，让 `.github/workflows/post-release.yml` 在每次正式发布后自动更新 `channels.json`。

经批准后，将[独立 Web Worker](wrangler.nightly-web.toml) 绑定到 `nightly.ramulus.app` 并使用同一私有桶。先部署独立加密库所需的 Cloud API 迁移及精确匹配的 Nightly OAuth 回调。保留生产和 Beta 站点现有 Worker。Web Worker 核对当前发行索引、清单摘要、`web-assets.json` 及从 `web.tar` 按区间读取的各文件 SHA-256，无需解包。入口页不缓存，只有带内容哈希的资源允许读取保留版本。没有可用发行数据时返回 HTTP 503，未知路径返回 404。

切换指针后从仓库根目录执行 `node scripts/release-nightly-probe.mjs <version> <sha> <manifest-sha256>`，无需写入凭据。它核对三个更新源、每份清单文件的区间 GET 和 ETag、托管 PWA 身份、邀请和回调入口，以及一个入口脚本。探测失败时先核对当前指针，不能据此撤回后来发布的新版本。
