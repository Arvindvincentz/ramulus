# 发版与应用更新

[English](../../en/engineering/releases.md) · [文档首页](../index.md) · [验收](verification.md)

编码 Agent 使用 [ramulus-release](../../../.agents/skills/ramulus-release/SKILL.md) 区分发版准备、打包演练和经授权的正式发布。

## 一次发布，一个来源

日常开发按[开发与 CI 流程](verification.md#日常流程)操作，推送分支只做检查和构建，不会发版。准备发布桌面端和 Web 时，使用干净的 `ramulus-ai/ramulus` 工作区，确认当前提交与 `origin/main` 最新提交一致。把版本号换成本次计划值，执行以下只读检查。

```sh
pnpm release plan v1.4.0-beta.1
```

命令检查唯一的 origin 推送目标、工作区、远端 main 提交和本地及远端同名标签。**打标签前先核实主干提交。** [发布校验](../../../.github/workflows/require-ci.yml)在桌面和移动端标签构建、手动上传 TestFlight 以及 npm 暂存前执行。它要求该提交在 `main` 上由推送触发的 `ci.yml` 已成功结束，并且对应运行中唯一的 `CI gate` 成功。npm 暂存会单独解析 `npm-v*` 附注标签指向的提交。PR、队列、夜间和手动运行均不能替代主干记录。分支仍可手动演练打包。

若主干 CI 尚未完成或失败，工作流会在分发前停止。先查看主干记录。遇到临时故障时重跑相同提交的 CI，通过后再重试发布。若修复了源码，重新审核新的主干 SHA 并选择未用过的版本号。不要移动已发布的标签。缺少上述检查的旧提交无法提供所需证据。推送标签前，针对同一提交完成以下核对。

1. 用 `plan` 输出的 SHA 确认 [main 分支 CI](https://github.com/ramulus-ai/ramulus/actions/workflows/ci.yml?query=branch%3Amain) 和适用的 Rust 检查已通过。核对[验收结果](verification.md#验收分级)和[公开发布检查](publication.md)。
2. 按[发布范围](#先选发布范围)在 Actions 演练打包和签名，确认工作流使用的提交并检查产物。待发布提交发生变化时，按新 SHA 重新核对。
3. 决定发布后，按[桌面发版清单](#桌面发版清单)只推送本次核对过的附注标签。发布后检查 GitHub Release 中的安装包、更新清单、`Ramulus-web.tar.gz` 和 `ramulus-release.json`，另行核对移动端运行结果。

### 把同一个版本交给官网和 Cloud

发布后先核对 Actions 运行和标签提交。使用已登录的 GitHub CLI、Git 和 tar，指定一个不存在的目录。下面的步骤只准备文件。

```sh
pnpm release stage v1.4.0-beta.1 ../release-v1.4.0-beta.1
. ../release-v1.4.0-beta.1/release.env
```

脚本按标签检出源码，比对提交、版本、压缩包与目录的 SHA-256、页面和 Worker 的构建标识，再生成环境文件。校验失败时保留现场，核查来源后用新目录重试。校验值只能证明内容一致，仍要确认发布来源可信。

- **官网和文档**。在独立的官网检出目录执行 `pnpm build`。同步脚本从 `RAMULUS_SOURCE_DIR` 读取对应版本的文档、品牌资源和链接。预览后再部署。
- **网页工作台**。在上述源码目录安装锁定依赖后，Cloud 可用 `RAMULUS_CORE_DIR` 和 `RAMULUS_WEB_REVISION` 做契约检查。使用 `RAMULUS_WEB_DIST` 和 `RAMULUS_WEB_SHA256` 暂存同一构建。由部署方单独固定 Cloud 提交和上一版资源，验证旧标签页、离线启动和更新。测试版只用于预览。
- **独立服务**。API、Relay、数据库迁移和商店上传各自验收与回滚。主仓不读取私有仓库和部署凭据。官网或 Web 部署中断时，复用该标签重试对应环节，无需重新发布桌面端。

## 先选发布范围

| 目标 | 操作 | 结果 |
| --- | --- | --- |
| 试打包 | 手动运行 [Release Desktop + Web](../../../.github/workflows/release-desktop.yml)，选择分支和 `channel`。无签名演练时关闭两个签名选项 | 生成保留 14 天的构建产物，不公开发布。分支预览版本为 `0.0.0` 或 `0.0.0-beta.0` |
| 桌面测试版 | 推送 `v1.4.0-beta.1` 形式的标签 | 创建预发布版本，不设为 Latest |
| 桌面稳定版 | 推送 `v1.4.0` 形式的标签 | 创建正式 GitHub Release，发布后核对 Latest 指向 |
| 独立部署 Web | 按下文构建、部署完整站点 | 浏览器通过等待中的 Service Worker 更新 |
| 只构建移动端 | 运行 Release Mobile 或推送 `mobile-v*` 标签 | 单独生成移动端产物。推送标签不会上传至 TestFlight |
| [npm 包](#npm-包) | 手动运行 Verify npm Host platforms，再按独立流程发布 `npm-v*` 版本并暂存待审包 | 单独推送标签不会发布到 npm。暂存的包还需单独审核批准 |

**推送任意 `v*` 标签也会触发 [Release Mobile](../../../.github/workflows/release-mobile.yml)。** 桌面发布、移动构建和网站部署各自独立。

需要签名产物时，手动运行 Release Mobile 并启用 `require_signing`。分发前完成[移动端上架核验](../../../apps/mobile/README.zh-CN.md#ai-共享与上架核验)。仅在手动运行时选择 `ios` 或 `all` 并启用 `upload_testflight` 才会请求上传，此选项同时要求 iOS 签名。缺少签名配置、IPA 导出失败、缺少上传凭据或传输失败都会使本次上传任务失败。在 App Store Connect 另行确认处理结果。

### 演练完整流程，保留产物供检查

用 GitHub CLI 运行下面的命令。将 `main` 换成目标分支名，签名演练时使用同一个经过核对的提交。

```sh
gh workflow run release-desktop.yml --ref main -f channel=beta
```

两个签名选项都关闭时无需提供签名凭据。先检查四组原生打包和 Web 构建结果，再下载 `ramulus-manifests`。只读汇总任务会比对 Web 回执和 Linux 驱动源码的提交，确认 Mac 两种架构、Windows 安装程序和 Linux 三种格式齐全，再生成三份更新清单。如需复核，将每个产物解压到与其同名的目录，在这些目录的上一级执行 `sha256sum -c ramulus-manifests/SHA256SUMS`。演练文件仅供检查。只有推送标签才会触发独立的公开发布任务。

需要签名时，工作流在构建前检查所需配置是否齐全，以及 Windows 证书指纹格式是否正确。实际签名和公证由打包任务验证。测试版和稳定版标签都要求 Mac 和 Windows 签名。

### Apple 签名演练

先在[证书、标识符和描述文件](https://developer.apple.com/account/resources/)中确认团队已生效。购买仍在处理时，签名权限尚未开放。Developer ID Application 和 Apple Distribution 分别使用独立密钥。比对证书与原申请的公钥，再用钥匙串访问核对团队、有效期和私钥配对。加密备份和密码须保存在源码与构建日志之外。

- **Mac** 在已核对的提交上手动运行 Release Desktop + Web，仅启用 `sign_macos`，即可验证 Apple 芯片和 Intel 两种架构的签名、公证及凭证，无需 Windows 证书。Windows 和 Linux 仍会构建。手动演练不会公开发布。若要同时验证两个平台的签名，启用 `require_signing`。标签发布始终要求两个平台的签名。
- **iPhone 和 iPad** 在同一团队注册 `dev.ramulus.mobile` 和 `dev.ramulus.mobile.ShareExtension`，两者都加入 `group.dev.ramulus.mobile`，主应用另启用推送通知和关联域名。使用同一张 Apple Distribution 证书，为两个目标各生成一份 App Store Connect 描述文件。发布前核对主应用授权文件中的域名。先用 `platform=ios`、`require_signing=true` 和 `upload_testflight=false` 运行 Release Mobile。分别核对[移动端签名配置](../../../apps/mobile/README.zh-CN.md)和 APNs 推送凭据。

## npm 包

1. 选择尚未使用的版本号，例如 `0.1.0-beta.3`。从干净的同一提交运行 [Host 多平台验证](../../../.github/workflows/npm-platforms.yml)，输入该版本号。核对五个原生平台任务、源提交和每个构建产物的摘要。把验证过的五个 Host 压缩包提取到新的输出目录，保留原始文件内容。

   Linux x64 和 ARM64 便携包单独发布，不进入 npm 暂存流程。[便携包构建器](../../../scripts/npm/host/portable.mjs) 核验已测试的 Host 压缩包和固定版本的 Node 压缩包，再加入 Node、完整的上游 npm 发行目录（含 npx 和依赖声明）、许可文件和可选的 systemd 用户服务。更新 `.node-version` 时同步核对上游 Node 摘要、npm 版本和许可。运行两种安装方式的冒烟测试。便携版测试从精简的 PATH 启动，离线安装本地工具，并在真实工作台终端通过 npx 运行。用全新的用户目录检查 SSH 转发、私密配对、重复链接拒绝和重启后重连。详见[服务器指南](../../../scripts/npm/host/README.zh-CN.md)。

2. 对照已发布的桌面安装包，核对 `scripts/npm/desktop-assets.json` 中的地址、大小和 SHA-256。使用同一提交和锁定的依赖执行下列命令。启动器会记录输出目录中各个 Host 压缩包的校验值。

```sh
version=0.1.0-beta.3
out=../npm-$version
node --test scripts/npm/*/*.test.mjs
node scripts/npm/pack.mjs developer --version "$version" --out "$out"
node scripts/npm/pack.mjs launcher --version "$version" --out "$out"
(cd "$out" && cp github-only/*.tgz . && shasum -a 256 *.tgz *.tar.gz > SHA256SUMS)
```

3. 核对五个公开 npm 包、五个原生 Host 文件、旧服务器更新文件和两个便携包的许可及摘要。原生 Host 和 `github-only/` 中的旧版更新文件均标记为 `private`，仅用于 GitHub 下载。旧版更新器按文件名查找后者。使用独立用户目录和离线文件测试[启动器](../../../scripts/npm/README.zh-CN.md)，再将附注标签 `npm-v$version` 推到已验证的提交。把输出目录顶层的所有压缩包、便携包校验文件和 `SHA256SUMS` 上传到 GitHub 发行草稿，逐个核对后发布。npm 版本不设为 Latest，测试版标为预发布。
   在桌面电脑上用临时目录和独立端口测试 `ramulus-ai pwa`。先取消一次，再确认启动。核对配对后的安装入口、退出终端、从同一地址重新打开、`pwa --pair` 重新配对和明确停止服务。另行验证常规前台和无图形界面启动。

4. 用 `gh release verify "npm-v$version"` 验证锁定的发行版本，用 `gh release verify-asset "npm-v$version" "$file"` 逐个验证文件。测试匿名下载和 Host 首次启动。启动器依赖 GitHub 上的文件，确认可用后再分发到 npm。
5. npm 仅发布 `ramulus-ai`、`@ramulus-ai/sdk`、`@ramulus-ai/relay`、`@ramulus-ai/plugin-sdk` 和 `@ramulus-ai/create-plugin`。首次发布测试版时，仅对这五个已验证的包运行 `npm stage publish "$file" --ignore-scripts --access public --tag beta --registry=https://registry.npmjs.org/`。后续可为每个包配置可信发布者，仅允许 GitHub 仓库 `ramulus-ai/ramulus` 的 `npm-stage.yml` 提交待审核版本。在 main 上逐个运行[提交已验证的 npm 包](../../../.github/workflows/npm-stage.yml)。仅稳定版使用 `latest`。
6. 从 `npm stage list --json` 核对包名、版本、标签、发布者和校验值。等待验证结束后[使用双重验证批量批准](https://docs.npmjs.com/staged-publishing/)。逐个检查注册表标签、SHA-512 完整性与原始压缩包是否一致，并测试全新安装。若部分失败，先核对各项结果再重试。

## 随包许可与声明

锁定依赖安装后运行 `pnpm check:licenses`、`pnpm computer:check-licenses` 和 `node --test scripts/distribution-notices.test.mjs`。检查会解析带括号的 SPDX 表达式，并按版本和许可声明匹配已审查的例外。新增例外时核查原始发布包，记录授权依据，补充回归测试。

Web 和移动端构建会在 `dist/legal/` 写入根许可、品牌条款、第三方声明和 `dependencies.txt`。清单涵盖已安装的生产依赖、可用的可选依赖、对等依赖及内置字体。桌面端还会包含 Host、CLI、Electron、Chromium、Computer 驱动及锁定的 Cargo 依赖图和随包工具。这份清单可能包含当前平台未用到的组件。平台原生依赖和嵌套的第三方素材需要另行核查。

- 归档前运行 `node scripts/distribution-notices.mjs web apps/web/dist --verify` 比对最终 Web 目录。部署 PWA 或嵌入其他产品时保留 `legal/`。
- 检查解包后的桌面应用中 `Resources/legal/` 或 `resources/legal/` 以及 `host/web/legal/`。打包器在打包后再次比对。全新安装后检查这些文件和 `dependencies.txt` 中四个字体的声明。逐项确认需要提供源码的组件在本次发版中有对应获取渠道。
- 桌面发布包仅预装已审查的 uv 和 ripgrep 版本。工作流在解压前按构建矩阵核对压缩包的 SHA-256。升级时逐一复核上游公布的各平台校验值，并同步修改矩阵、工作流版本、[工具版本](../../../scripts/distribution-notices.mjs)、测试和 [scripts/licenses](../../../scripts/licenses) 中的上游 MIT 文本。分别保留相应版本的 [uv](https://github.com/astral-sh/uv/blob/0.8.3/LICENSE-MIT) 和 [ripgrep](https://github.com/BurntSushi/ripgrep/blob/14.1.1/LICENSE-MIT) 许可。通过 `rg --pcre2-version` 核对内嵌的 [PCRE2 许可](https://github.com/PCRE2Project/pcre2/blob/pcre2-10.43/LICENCE)，按两种工具各自的发布锁文件复核静态链接依赖。其他补充材料来自 [clipboard-win](https://github.com/DoumanAsh/clipboard-win/blob/ed27008ae5d1f10cfbb266de039f0fb35fd05a56/LICENSE) 和 [werift](https://github.com/shinyoshiaki/werift-webrtc/blob/7556adc12bd859cdeed38cad63e53e06a6642b00/NOTICE)。
- 使用已安装的 Bun 和 Git，或通过运行时管理获取 Bun 和 Windows 版 MinGit。分别验证有网和离线时的首次使用。恢复离线预装前核查全部内含组件，为 [MinGit](https://github.com/git-for-windows/git/blob/v2.47.1.windows.1/COPYING) 提供准确对应的源码和构建脚本，验证用户能够用修改后的 LGPL 程序库重新构建和链接 [Bun](https://github.com/oven-sh/bun/blob/bun-v1.3.13/LICENSE.md)。

每个下载镜像都应在 Linux 安装包旁保留 `Ramulus-computer-source.tar.gz`。归档包含同版本驱动源码、Cargo 锁文件、构建时实际使用的 Plasma crate 和 `REBUILD.txt`。Linux 安装包也附带原始窗口管理协议 XML 和 LGPL 2.1 全文。下载并解压源码附件，在解压目录内运行 `sha256sum -c SHA256SUMS`，按说明修改 crate 并重新构建。启动桌面端前将 `RAMULUS_COMPUTER_BIN` 设为替换后的可执行文件路径。

## 桌面发版清单

1. 核对仓库、提交及版本。使用项目指定的 Node 和 pnpm，运行 `pnpm install --frozen-lockfile`，完成[对应范围的验收](verification.md)。下方示例版本须换为高于目标用户当前版本、未使用过的版本。数字段禁止前导零。
2. 核对 [Release Desktop + Web](../../../.github/workflows/release-desktop.yml) 的发布权限与密钥。发布任务需要 `contents: write`。macOS 需要 `CSC_LINK`、`CSC_KEY_PASSWORD`、`APPLE_ID`、`APPLE_APP_SPECIFIC_PASSWORD` 和 `APPLE_TEAM_ID`，Windows 需要 `WIN_CSC_LINK` 和 `WIN_CSC_KEY_PASSWORD`。在待发布的提交上勾选 `require_signing` 演练双平台签名。只演练 Mac 签名时，单独勾选 `sign_macos`。手动运行均不会公开发布。

   将 Actions 仓库变量 `WIN_SIGNER_SHA256` 设为已核准的 Windows 签名终端证书的 [SHA-256 指纹](https://learn.microsoft.com/dotnet/api/system.security.cryptography.x509certificates.x509certificate.getcerthashstring)，使用不带分隔符的 64 位十六进制字符串。从签发机构或独立核验过的公开证书副本获取指纹。更换证书时重新核对发布者身份并更新指纹。

   推送发版标签始终要求签名。上传产物前，各 Mac 构建机分别打开 ZIP 和 DMG，检查其中应用的嵌套代码签名、[Developer ID 和团队标识](https://developer.apple.com/documentation/technotes/tn3127-inside-code-signing-requirements/)、应用标识及[随附的公证票据](https://developer.apple.com/documentation/security/resolving-common-notarization-issues)。Windows 安装程序和 `win-unpacked` 中的主程序都必须具有来自核准证书的有效 [Authenticode 签名](https://learn.microsoft.com/powershell/module/microsoft.powershell.security/get-authenticodesignature)。草稿中如有额外附件，发布会暂停，等待排查。
3. 创建附注标签。首行用一句话说明用户能感受到的变化。普通更新不加前缀，重要修复使用精确的小写前缀 `[important] `，末尾有一个空格。不要用它提高普通功能曝光率。轻量标签没有摘要，提交标题不会被当成更新说明。

```sh
tag=v1.4.0-beta.1
pnpm release plan "$tag"
```

确认远端没有同名标签，且 HEAD 就是要发布的提交，再执行以下命令。常规版本可将示例标题换为「可在设置中查看更新详情」。

```sh
git tag -a "$tag" -m "[important] 修复设备唤醒后工作台无法重新连接的问题"
git for-each-ref --format='%(objecttype) %(refname:short) %(subject)' "refs/tags/$tag"
git rev-parse "$tag^{commit}"
```

核对输出的对象类型为 `tag`，检查摘要和提交哈希。**下一条命令会触发正式发布流程**，只推送本次标签。

```sh
git push origin "refs/tags/$tag"
```

4. 等待 macOS arm64、macOS x64、Windows x64、Linux x64 全部通过。工作流汇总产物、生成清单并公开草稿。测试版验证通过后，用同样的步骤创建新的正式标签，例如 `v1.4.0`，不要移动测试标签。
5. 在 GitHub Releases 核对预发布标识、安装包、清单和自动生成的发布说明。补充用户能理解的改动、适用平台、兼容性、已知问题与恢复建议。应用里的「查看更新说明」会打开该标签页面。编辑页面正文不会改动已打包的摘要。
6. 用上一版已安装且签名的客户端检查更新，验证下载、稍后、重新进入设置和重启后的版本。用稳定版客户端确认不会收到测试版。保留工作流地址、提交哈希、签名验证结果和各平台实测结论。

## 清单与通知

[版本脚本](../../../apps/desktop/scripts/release-metadata.mjs) 从标签提取版本、重要级别和最多 160 个 UTF-16 代码单元的原文摘要。它会修改构建副本中的桌面 `package.json`，无需在日常工作区手工运行 `stamp`。工作流将版本传给桌面、随附 Host、CLI 和 Web。重要更新的清单 `releaseName` 带有上述前缀，摘要写入 `ramulusSummary`。

| 平台 | 稳定版清单 | 测试版清单 | 应用内更新文件 |
| --- | --- | --- | --- |
| macOS | `latest-mac.yml` | `beta-mac.yml` | 同一清单包含两种架构的 ZIP。DMG 用于手动安装 |
| Windows | `latest.yml` | `beta.yml` | x64 EXE |
| Linux | `latest-linux.yml` | `beta-linux.yml` | x64 AppImage。DEB 和 RPM 使用系统包管理器 |

核对清单的 `version`、`files[].url`、字节数和 Base64 编码的 SHA-512。对下载的对应文件可运行 `openssl dgst -sha512 -binary "$file" | openssl base64 -A`。校验和不能替代系统签名验证。

- [桌面更新器](../../../apps/desktop/src/main/updater.ts) 启动至少一分钟后按需检查。稳定版间隔 12 小时，测试版 6 小时。自动模式在退出时安装，下载后提醒模式等用户确认，手动模式关闭定时检查。暂停七天会暂停后台检查和退出安装。手动检查仍可下载。
- 普通桌面版本下载就绪 24 小时后才提醒，重要版本就绪即提醒。重要标记不会触发远程强制刷新，也不会唤醒已停止的检查。选择「稍后」只隐藏该频道、版本和级别的提醒，保留原来的安装策略。
- [工作台](../../../packages/workbench-ui/src/shell/UpdateNotice.tsx) 在右下角显示详情。常规提醒可在 20 秒后缩到顶栏，悬停、键盘焦点、未保存文件和操作失败会阻止自动收起。重要提醒可手动收起。手机仅在工作台列表显示。设置页保留安装或刷新操作，未保存文件会阻止通过卡片执行更新。

## 独立部署 Web

用已发布的 GitHub 版本号，不带前导 `v`。没有对应发布时省略版本变量，链接会指向发布列表。以下命令仅构建站点。

```sh
VITE_RAMULUS_RELEASE_VERSION=1.4.0 \
RAMULUS_RELEASE_SUMMARY='改进了工作台重新连接的体验' \
RAMULUS_RELEASE_IMPORTANT=false \
pnpm --filter @ramulus/web build
```

通过 HTTPS 同源部署 `apps/web/dist`。先上传带哈希的静态文件，再切换入口文档和 `sw.js`，确保 Worker 脚本能重新验证。为旧标签页保留旧资源，尤其是尚未加载的懒加载文件。不要只替换 Worker 或只替换 HTML。

[Web 更新器](../../../apps/web/src/updates.ts) 读取等待中 Worker 的构建信息。页面在线且可见时按 12 小时间隔补查，部署后导航也可能发现更新。等待中的版本可以在全部旧页面关闭后生效，或点「立即刷新」主动激活。只有主动确认的标签页会刷新。「稍后」按构建标识在同源标签页间同步。验收时保留两个旧标签页，确认其中一个更新时，另一个没有被刷新。

## 出错时

- **构建或发布中断**。先核对标签的提交、工作流和草稿状态。修复凭证或构建环境后，在同一提交重跑工作流。已有草稿允许重新上传同名产物，已公开的版本会拒绝覆盖。
- **用户没收到更新**。检查平台、频道、版本大小、暂停时间、是否使用打包版，以及清单与产物是否同名。Web 另查 HTTPS、Worker 注册、等待状态和入口文件是否来自同一构建。
- **更新未生效**。先保存文件。Web 等待激活超过 10 秒会允许重试。若发布包含缺陷，用已验证的修复提交发布更高版本，说明影响和恢复办法。桌面禁止自动降级，撤下发布不能回退已安装版本。Web 需要恢复整套站点产物，并验证旧标签页仍可用。
