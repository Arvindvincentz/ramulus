# 发版与应用更新

[English](../../en/engineering/releases.md) · [文档首页](../index.md) · [验收](verification.md)

编码 Agent 使用 [ramulus-release](../../../.agents/skills/ramulus-release/SKILL.md) 区分发版准备、打包演练和经授权的正式发布。

## 一次发布，一个来源

按[贡献和 CI 流程](verification.md#日常流程)开发。普通分支推送、PR、合并和桌面端标签推送都不会发布。签名和分发由具备权限的维护者发起。来自 fork 的 CI 无需凭据。

使用项目指定的工具链、Git 和已登录的 GitHub CLI，在与 `ramulus-ai/ramulus` 的 `origin/main` 最新提交一致的干净工作区中执行以下只读检查。

```sh
pnpm release plan beta
pnpm release plan stable
```

预览命令检查唯一的 origin 推送目标、本地及远端标签、远端提交以及[主干 CI](../../../.github/workflows/require-ci.yml)。该 SHA 在 main 上最近一次推送触发的 `ci.yml` 必须成功，且有且仅有一个成功的 `CI gate`。PR、夜间和手动运行均不能作为发布凭据。请先解决等待中或失败的主干检查。

测试版按数字递增当前的 `-beta.N` 序号。稳定版结束该测试系列。稳定版发布后，两种频道都从下一个补丁版本开始。可用 `v1.4.0-beta.1` 这样的更高版本显式指定目标。移动端、Host 和 npm 标签各自独立。核对建议版本、上次发布以来的改动及完整历史链接，再按[桌面发版清单](#桌面发版清单)继续。

## 维护者配置

保持发行版本不可变。管理员可用 `node scripts/release-environments.mjs` 只读检查环境策略。首次配置可运行 `node scripts/release-environments.mjs --create team:release-maintainers`，将示例替换为已有组织团队的短名称或多个获授权的 GitHub 登录名。脚本只补建缺少的环境，不授予仓库权限，也不写入密钥。轮换复核人在 GitHub 设置中完成。优先选择有多位活跃复核人的团队，有其他复核人时启用禁止自行审批，并记录每次运行的发起人和批准人。Agent 不得代替人审批。

- `unsigned-build` 不存放凭据。签名密钥仅放在限 main 分支使用的 `release-signing` 环境。公开分发在构建完成后审批。签名任务不读取服务部署或商店上传凭据。
- `desktop-release`、`testflight`、`npm-staging`、`site-handoff` 和 `cloud-handoff` 均限 main 分支且分别要求人工复核。批准前核实运行记录、产物标识、平台证据、兼容性、许可声明和[公开发布检查](publication.md)。各渠道独立授权。
- 维护者变动时复查环境保护并清理过期权限。`testflight` 仅存放 App Store Connect 上传凭据。为 npm 可信发布配置暂存工作流及其环境。

### 把同一个版本交给官网和 Cloud

公开下载验证通过后，在 main 上运行[官网或 Cloud 交接](../../../.github/workflows/release-handoff.yml)，填写 `version_tag`，每次选择一个 `target`，即 `site` 或 `cloud`。对应的受保护任务校验不可变发行版本、原始审批、标签、候选摘要、源码 CI 与 Web 回执。官网取得源码归档，Cloud 取得原始 Web 归档。两者都带候选记录、Web 回执及 `SHA256SUMS`。交接不会部署生产服务，测试版仅供预览。

如需在本地检出源码并准备 Web 文件，请使用新目录。

```sh
pnpm release stage v1.4.0-beta.1 ../release-v1.4.0-beta.1
. ../release-v1.4.0-beta.1/release.env
```

脚本按标签检出源码，比对提交、版本、压缩包与目录的 SHA-256、页面和 Worker 的构建标识，再生成环境文件。校验失败时保留现场，核查来源后用新目录重试。校验值只能证明内容一致，仍要确认发布来源可信。

- **官网和文档**。在独立的官网检出目录执行 `pnpm build`。同步脚本从 `RAMULUS_SOURCE_DIR` 读取对应版本的文档、品牌资源和链接。预览后再部署。
- **网页工作台**。在上述源码目录安装锁定依赖后，Cloud 可用 `RAMULUS_CORE_DIR` 和 `RAMULUS_WEB_REVISION` 做契约检查。使用 `RAMULUS_WEB_DIST` 和 `RAMULUS_WEB_SHA256` 暂存同一构建。由部署方单独固定 Cloud 提交和上一版资源，验证旧标签页、离线启动和更新。测试版只用于预览。
- **独立服务**。API、Relay、数据库迁移和商店上传各自验收与回滚。主仓不读取私有仓库和部署凭据。交接中断时可复用该标签重试，无需重新发布桌面端。`ramulus.app` 需要按[托管 Web 流程](#托管-web)单独复核。

## 先选发布范围

| 目标 | 触发方式 | 结果 |
| --- | --- | --- |
| 预览 | 在 main 运行 [Release Desktop + Web](../../../.github/workflows/release-desktop.yml)，设置 `operation=plan` 和 `channel=beta` 或 `stable` | 只生成版本、提交和变更说明 |
| 演练 | 在分支运行默认的 `operation=rehearsal` | 使用 `0.0.0` 或 `0.0.0-beta.0`，保留产物 14 天 |
| 桌面测试版或稳定版 | 在 main 使用 `operation=candidate` 和已审核的频道 | Mac 必须签名和公证，Windows 可选签名，之后由 `desktop-release` 审批。测试版不设为 Latest，稳定版设为 Latest |
| 托管 Web | 使用上游主分支成功构建的 Web 产物，检查隔离预览 | 只有人工批准的发布才会更新 `ramulus.app` |
| 独立 Web | 按下文构建并部署完整站点 | 浏览器通过等待激活的服务工作线程更新 |
| [移动端](../../../.github/workflows/release-mobile.yml) | 手动触发或推送 `mobile-v*` | 标签构建不签名。TestFlight 需单独手动申请并审批 |
| [npm 包](#npm-包) | 验证各平台，发布不可变的 `npm-v*` 附件，再逐包暂存 | 注册表另行双重验证审批 |

桌面端标签不会触发移动端。签名构建需在 main 手动启用 `require_signing=true`。先核对[移动端清单](../../../apps/mobile/README.zh-CN.md)。仅在选择 `ios` 或 `all` 且启用 `upload_testflight=true` 时请求导出签名 IPA。批准 `testflight` 前核对 SHA-256。上传任务重新下载并核验同一个 IPA，再上传到 App Store Connect。处理结果需另行确认。

### 演练完整流程，保留产物供检查

日常打包检查请关闭两个签名选项。用 GitHub CLI 运行下面的命令，将 `main` 换成目标分支名。

```sh
gh workflow run release-desktop.yml --ref main -f operation=rehearsal -f channel=beta
```

两个签名选项都关闭时无需提供签名凭据。先检查四组原生打包和 Web 构建结果，再下载 `ramulus-manifests`。只读汇总任务会比对 Web 回执和 Linux 驱动源码的提交，确认 Mac 两种架构、Windows 安装程序和 Linux 三种格式齐全，再生成三份更新清单。如需复核，将每个产物解压到与其同名的目录，在这些目录的上一级执行 `sha256sum -c ramulus-manifests/SHA256SUMS`。演练文件仅供检查。只有 Mac 应用通过签名与公证的候选包才会进入独立审批任务。

无签名演练保留所有安装包格式。Computer 驱动使用独立的 Rust 缓存，优化级别为 1，使用 16 个代码生成单元，关闭链接时优化。Mac ZIP、Windows 安装程序及 Linux DEB 和 RPM 使用更快的压缩设置。请用签名候选包衡量运行性能和下载大小。候选包和专门的签名演练都使用正常发布配置。

各平台编译 Computer 驱动时，Web 任务并行构建桌面客户端及其内置的同源 Web 应用，将两者保存为 `desktop-clients-<attempt>`（保留一天），再单独构建远程 Web 归档。各平台复用前会核对提交、版本和文件摘要。若本次尝试没有这份产物（例如单独重跑打包任务），对应平台会自行构建这两个客户端。完整性校验失败会中止打包。中间产物不随版本发布。

每个打包任务都会启动待打包的原生驱动，查询内存中的 SQLite 数据库，并在终端里运行命令。两个 Mac 任务都按桌面应用支持的最低版本 macOS 13 构建驱动，并检查 Swift 搜索路径是否只有 `/usr/lib/swift`。Mac 无签名演练还会分别用 ZIP 中的应用和挂载后 DMG 中的应用重复原生检查，核对 Finder 背景和「应用程序」链接。

Windows 无签名演练会在临时构建机上确认安装器和应用都未签名，为当前用户安装应用，用安装后的 Electron 可执行文件重复原生检查，再卸载应用。静默测试不覆盖交互式安装界面和 SmartScreen 提示。

测试版和稳定版候选包都要求 Mac 应用签名和公证。Windows 三项配置全部留空时，工作流生成无签名的安装程序。配置齐全时，候选包会自动启用 Windows 签名。配置不全、指纹格式错误或验签失败都会中止流程。勾选 `require_signing` 后，两个平台都必须签名，缺少 Windows 凭据时也会中止。

### Apple 签名演练

先在[证书、标识符和描述文件](https://developer.apple.com/account/resources/)中确认团队已生效。购买仍在处理时，签名权限尚未开放。Developer ID Application 和 Apple Distribution 分别使用独立密钥。比对证书与原申请的公钥，再用钥匙串访问核对团队、有效期和私钥配对。加密备份和密码须保存在源码与构建日志之外。

- **Mac** 在已核对的提交通过 `main` 推送触发的 CI 后，针对该提交手动运行 Release Desktop + Web，仅启用 `sign_macos`，即可验证 Apple 芯片和 Intel 两种架构的应用及 DMG 的签名、公证和随附票据，无需 Windows 证书。Windows 和 Linux 仍会构建。手动演练不会公开发布。若要同时验证两个平台的签名，启用 `require_signing`。候选包始终要求两个平台的签名。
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

   **可选的桌面端 Host 分发。** 原生打包工具会在符合条件的 `.tgz` 旁生成 `<archive>.desktop-v1.sha256`。只有在最早受支持的协议 v1 桌面端上验证通过的平台，才将对应的校验文件附加到发行草稿。核对 SHA-256 行的原始字节（小写归档摘要、两个空格、归档文件名、LF 换行），验证桌面端 Electron 中的运行时、保留原有数据启动、旧版工作台和服务控制、重连及回退。未经测试或不兼容的平台不附加声明。普通 npm 发布仍可独立进行。桌面桥接、工作台或服务协议如有不兼容变更，需要使用新的兼容版本。此声明允许通过不可变发行版本下载 Host，桌面端仍单独签名和发布。

4. 用 `gh release verify "npm-v$version"` 验证锁定的发行版本，用 `gh release verify-asset "npm-v$version" "$file"` 逐个验证文件。测试匿名下载和 Host 首次启动。启动器依赖 GitHub 上的文件，确认可用后再分发到 npm。
5. npm 仅发布 `ramulus-ai`、`@ramulus-ai/sdk`、`@ramulus-ai/relay`、`@ramulus-ai/plugin-sdk` 和 `@ramulus-ai/create-plugin`。为每个包配置只能暂存的可信发布者，指定 `ramulus-ai/ramulus`、`npm-stage.yml` 和 `npm-staging`。在 main 上逐个运行[提交已验证的 npm 包](../../../.github/workflows/npm-stage.yml)。复核人批准后，任务重查附注标签对应提交的主干 CI 和文件证明，再暂存原始归档。仅稳定版使用 `latest`。
6. 从 `npm stage list --json` 核对包名、版本、标签、发布者和校验值。等待验证结束后[使用双重验证批量批准](https://docs.npmjs.com/staged-publishing/)。逐个检查注册表标签、SHA-512 完整性与原始压缩包是否一致，并测试全新安装。若部分失败，先核对各项结果再重试。

遇到 `ENEEDAUTH` 时，逐包核对 npm 的[可信发布者](https://docs.npmjs.com/trusted-publishers/)配置，包括组织、仓库、工作流文件名、环境名称和暂存权限。复核已有暂存结果后再重试，不要把个人登录令牌放入 CI。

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
2. 核对 [Release Desktop + Web](../../../.github/workflows/release-desktop.yml) 的发布权限与密钥。发布任务需要 `contents: write`。macOS 需要 `CSC_LINK`、`CSC_KEY_PASSWORD`、`APPLE_ID`、`APPLE_APP_SPECIFIC_PASSWORD` 和 `APPLE_TEAM_ID`。签名密钥放在 `release-signing` 环境。正常发布只在构建候选包时签名一次。测试签名配置变更或排查故障时，可单独做[签名演练](#apple-签名演练)。

   如需为 Windows 签名，在 `release-signing` 中添加 `WIN_CSC_LINK` 和 `WIN_CSC_KEY_PASSWORD`，将 Actions 仓库变量 `WIN_SIGNER_SHA256` 设为已核准的 Windows 签名终端证书的 [SHA-256 指纹](https://learn.microsoft.com/dotnet/api/system.security.cryptography.x509certificates.x509certificate.getcerthashstring)，使用不带分隔符的 64 位十六进制字符串。从签发机构或独立核验过的公开证书副本获取指纹。更换证书时重新核对发布者身份并更新指纹。

   候选包始终要求 Mac 签名。各 Mac 构建机先为 ZIP 更新包中的应用签名、公证并附加票据，再单独[为 DMG 签名和公证](https://developer.apple.com/documentation/xcode/packaging-mac-software-for-distribution)，并附加磁盘映像自己的票据。只有 ZIP 需要差分更新文件。上传前，工作流核验 DMG 的 [Developer ID 和团队标识](https://developer.apple.com/documentation/technotes/tn3127-inside-code-signing-requirements/)、[随附的公证票据](https://developer.apple.com/documentation/security/resolving-common-notarization-issues)、Gatekeeper 评估结果及“应用程序”链接。ZIP 和 DMG 内的应用都必须通过嵌套签名、团队标识、应用标识、公证票据和 `syspolicy_check distribution` 检查。启用 Windows 签名时，Windows 安装程序和 `win-unpacked` 中的主程序都必须具有来自核准证书的有效 [Authenticode 签名](https://learn.microsoft.com/powershell/module/microsoft.powershell.security/get-authenticodesignature)。草稿中如有额外附件，发布会暂停，等待排查。
3. 从预览结果中选择已审核的标签。应用内摘要只能写一行，最多 160 个 UTF-16 代码单元。仅在影响重大的更新中使用精确前缀 `[important] `。**以下命令会请求签名与公证。** 请替换示例标签和摘要。

```sh
pnpm release prepare v1.4.0-beta.1 "改善设备唤醒后的重连体验"
```

   命令重新核对预览，并在 main 上用 `channel`、`version_tag`、`revision`、`summary` 发起 `operation=candidate`。也可使用 Actions 表单，留空 `version_tag` 由工作流计算版本。将预期的主干完整 SHA 填入 `revision` 可防止提交变化。无需手动推送桌面端标签。

4. 核对运行记录和审核过的 SHA，检查四个打包任务、Web 回执、Linux 驱动源码、变更说明和汇总中的 `candidate.json` SHA-256。发行说明会列出各平台的签名状态。`candidate.json` 中的 `signing.mac` 和 `signing.win` 分别记录验签结果。仅在两者都通过时，原有的 `signed` 字段才为 `true`。在相关平台验证安装、迁移及恢复。人工复核人可在 Actions 拒绝本次运行或批准 `desktop-release`。
5. 发布任务复核文件、审批、主干最新提交与 CI，创建绑定摘要、提交、运行编号和候选校验值的附注标签，把同一批文件上传至草稿，逐项校验摘要后公开。仅这个任务具有 `contents: write` 权限。只读回验任务匿名下载公开文件，核验哈希、三份更新清单以及稳定版 Latest 指向。请保留 `verification.json`、运行链接与结果。
6. 用已安装的上一版客户端检查更新，验证下载、稍后、重新进入设置和重启后的版本。在干净的 Windows 系统中测试无签名安装程序，留意 [SmartScreen 警告](https://learn.microsoft.com/windows/apps/package-and-deploy/smartscreen-reputation)。校验特定发布者的旧版客户端可能拒绝无签名更新，此时需测试手动安装。用稳定版客户端确认不会收到测试版。保留工作流地址、提交哈希、签名验证结果和各平台实测结论。

## 清单与通知

[版本脚本](../../../apps/desktop/scripts/release-metadata.mjs) 从候选信息提取版本、重要级别和最多 160 个 UTF-16 代码单元的原文摘要。它会修改构建副本中的桌面 `package.json`，无需在日常工作区手工运行 `stamp`。工作流将版本传给桌面、随附 Host、CLI 和 Web。重要更新的清单 `releaseName` 带有上述前缀，摘要写入 `ramulusSummary`。

| 平台 | 稳定版清单 | 测试版清单 | 应用内更新文件 |
| --- | --- | --- | --- |
| macOS | `latest-mac.yml` | `beta-mac.yml` | 同一清单包含两种架构的 ZIP。DMG 用于手动安装 |
| Windows | `latest.yml` | `beta.yml` | x64 EXE |
| Linux | `latest-linux.yml` | `beta-linux.yml` | x64 AppImage。DEB 和 RPM 使用系统包管理器 |

核对清单的 `version`、`files[].url`、字节数和 Base64 编码的 SHA-512。对下载的对应文件可运行 `openssl dgst -sha512 -binary "$file" | openssl base64 -A`。另行验证各平台声明的签名。

- [桌面更新器](../../../apps/desktop/src/main/updater.ts) 启动至少一分钟后按需检查。稳定版间隔 12 小时，测试版 6 小时。自动模式在退出时安装，下载后提醒模式等用户确认，手动模式关闭定时检查。暂停七天会暂停后台检查和退出安装。手动检查仍可下载。
- 普通桌面版本下载就绪 24 小时后才提醒，重要版本就绪即提醒。重要标记不会触发远程强制刷新，也不会唤醒已停止的检查。选择「稍后」只隐藏该频道、版本和级别的提醒，保留原来的安装策略。
- [工作台](../../../packages/workbench-ui/src/shell/UpdateNotice.tsx) 在右下角显示详情。常规提醒可在 20 秒后缩到顶栏，悬停、键盘焦点、未保存文件和操作失败会阻止自动收起。重要提醒可手动收起。手机仅在工作台列表显示。设置页保留安装或刷新操作，未保存文件会阻止通过卡片执行更新。

## 托管 Web

托管的 PWA 可以独立发布，无需桌面标签、npm 发版、官网变更、API 迁移或 Relay 发布。需要联合发布时，核对各目标使用相同的公开仓库提交，分别审批并保留各自的恢复方式。原有的桌面标签构建和交接流程继续用于版本分发。

1. [CI](../../../.github/workflows/ci.yml) 构建远程模式的 Web 文件，固定版本、提交和时间占位值。只有上游 main 推送才会留存 `web-candidate-<attempt>`，有效期 14 天。[构建凭据](../../../scripts/ci/web.mjs) 记录实际提交、工作流运行及尝试次数、外壳 ID、文件树 SHA-256 和编辑过的更新说明。私有侧必须核验成功的 main 推送、唯一通过的 `CI gate`、Web 构建和指定产物。PR 与 fork 不接触部署凭据。
2. 应用托管配置后，将待发布文件与线上版本比较，共享包带来的变化也会进入比较。只有提交或说明变化时，生产版本保持不变。文件发生变化时才在准备阶段按 UTC 日期和当日序号分配候选版本 `YYYY.MM.DD.n`。同时冻结新版和使用前一版外壳的恢复包，两者都包含新旧静态资源。
3. 发布前核对提交范围、版本、说明、兼容性结果、隔离预览和两份摘要。通过真实的 npm 与桌面已发布 Host 检查[配对、重启、重连和撤销](../../../apps/web/ci/check-host.mjs)。验证双标签页升级、未缓存的旧资源（如有）、离线启动和恢复。在本地备份线上版本并核验恢复包。维护者必须检查本机预览，在私有仓库的本地检出目录中人工确认本次发布的标识，并在 24 小时内发布核验过的文件。线上基线或预览发生变化后需要重新审核。
4. 先让旧入口同时提供两代资源，再一起切换 HTML 和服务工作线程。被替换的资源在发布后至少保留七天。核对公网文件内容、缓存响应头、许可声明和旧资源。回退需要单独的人工批准，只允许恢复当前部署对应的上一版，同时保留已分配的最大序号和所有本地数据。

### 编写 Web 更新说明

有用户可见的变化时，在 [apps/web/changes](../../../apps/web/changes) 下添加一个文件。使用唯一且稳定的小写短文件名，以 `.json` 结尾。每种语言用一行，各不超过 160 个 UTF-16 代码单元。发布前保留该文件，后续变化使用新文件名。例如

```json
{
  "level": "feature",
  "en": "Review changes before refreshing.",
  "zh-CN": "刷新前可以查看更新内容。"
}
```

多次 main 推送中尚未发布的说明会一起展示，按最高级别提醒。没有新说明时默认为 `quiet`，仅在设置中提供更新操作，不弹出浮动卡片。`feature` 提醒可以自动收起到顶栏，`important` 提醒会持续显示，直到用户操作。所有级别都不会强制刷新。设置页分别从已加载的文档和等待激活的服务工作线程读取版本，并提供对应的公开代码变更链接。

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

- **构建或发布中断**。先核对附注标签、运行编号、候选摘要、公开状态和草稿。仅在同一次运行、同一批审核过的文件下重试失败任务。已存在且内容一致的附件会保留，冲突则停止。公开后仅回验失败时只重跑验证任务。若主干变化、产物过期或需要修复，重新规划候选版本并复核。保留已使用的标签和公开版本。
- **用户没收到更新**。检查平台、频道、版本大小、暂停时间、是否使用打包版，以及清单与产物是否同名。Web 另查 HTTPS、Worker 注册、等待状态和入口文件是否来自同一构建。
- **更新未生效**。先保存文件。Web 等待激活超过 10 秒会允许重试。若发布包含缺陷，用已验证的修复提交发布更高版本，说明影响和恢复办法。桌面禁止自动降级，撤下发布不能回退已安装版本。Web 需要恢复整套站点产物，并验证旧标签页仍可用。
