[English](README.md)

# 通过 npm 使用 Ramulus

准备好 Node.js 24.x（最低 24.22.2）和 `tar`，运行 [npm 上的 Ramulus](https://www.npmjs.com/package/ramulus-ai) 即可在浏览器中打开本地工作台。仅需体验测试版时再附加 `@beta`。名为 `ramulus` 的包属于其他项目。想先查看可用命令，可以在末尾加上 `--help`。

```sh
npx --yes --ignore-scripts ramulus-ai
```

工作台和服务器共用一个 npm 包。长期使用可运行 `npm install -g --ignore-scripts ramulus-ai`。桌面版自带命令行工具。

## 把工作台安装为 PWA

安装后，工作台在独立窗口中打开，项目、终端和 Agent 在本地 Host 上运行，也能使用 CLI。需要原生托盘或内嵌浏览器时，可另装[桌面版](https://github.com/ramulus-ai/ramulus/releases)。

在工作台选择「设置 → 通用 → 安装 Ramulus」，按浏览器提示确认。Host 在前台运行时，请保持终端开启。

要在后台运行，先按 Ctrl+C 停止前台 Host，再执行下方命令。已全局安装启动器时，也可运行 `ramulus-ai pwa`。

```sh
npx --yes --ignore-scripts ramulus-ai pwa
```

1. 核对 Host 目录和地址，输入 `y` 启动后台 Host，直接回车可取消。启动器会复用已验证的独立 Host，保留桌面版的运行状态。如果提示正在复用前台 Host，请保留其终端，或停止前台进程后重新执行命令。
2. 配对完成后，在工作台点击「安装」。如果浏览器提供菜单安装方式，可用 [Chrome 的「将网页安装为应用」](https://support.google.com/chrome/answer/9658361?hl=zh-Hans)，或在 macOS 14 及以上版本用 [Safari 的「文件 → 添加到程序坞」](https://support.apple.com/zh-cn/104996)。请在浏览器中确认安装，妥善保管配对链接。
3. 后台 Host 就绪即可关闭终端，之后从应用图标打开 Ramulus。图标需要连接运行中的 Host。此命令不会添加系统登录项，重启电脑后请再次运行 `ramulus-ai pwa`。更换浏览器资料或会话过期时，可在相同环境运行 `ramulus-ai pwa --pair`。

独立 Host 的默认地址为 `http://127.0.0.1:14317`。如果同时安装了桌面版，可用 `ramulus-ai --port 14317 project list` 明确查看 PWA 所连 Host 的项目。如需其他独立目录，请在每条命令前指定相同端口，例如 `ramulus-ai --port 15317 pwa`。更换端口会同时改变默认数据目录和应用来源。以后打开时请使用相同的浏览器资料和端口。

运行 `ramulus-ai service status` 查看状态。用 `ramulus-ai service stop` 或 `ramulus-ai service start` 核对操作，再执行 `ramulus-ai service apply ID` 确认。主动停止后，需要明确启动才能恢复。结果不明时，先用 `ramulus-ai service original ID` 查询原操作。在浏览器卸载应用会保留 Host 和本地数据。

## 从 ramulus.app 连接本机

在电脑上打开 [ramulus.app](https://ramulus.app)，也可以从已安装的网页应用进入。已有运行中的 Host 时，直接用它的设备邀请配对。第一次在这台电脑上使用时，在本机终端运行

```sh
npx --yes --ignore-scripts ramulus-ai pwa --pair
```

核对 Host 目录和地址，按提示确认后台启动。如果复用了前台 Host，请保留原终端。在本机工作台添加项目文件夹。

- 如果「设置 → 通用」中有「连接 ramulus.app」，点击该选项。确认后，浏览器打开一次性邀请。核对电脑和权限，再确认配对。授权允许读取和操作所有当前及未来工作区，包括运行 Agent 和终端。可以在本机「设备配对」中撤销。
- 也可以使用设备邀请。在「设备配对 → 生成设备邀请」中核对权限。只连接本机时，选择「添加自定义地址」，填入本机工作台地址（默认 `http://127.0.0.1:14317`）。生成并复制邀请，回到原窗口选择「配对电脑 → 粘贴邀请码 / 文件」。

快捷连接仅适用于同一台电脑。请在同一浏览器资料中操作，允许浏览器访问本机网络。若原窗口未更新，可刷新或留在完成配对的窗口。配对后，选择「安装 Ramulus」安装已连接的网页应用或查看浏览器操作说明。本机地址与 ramulus.app 各自保存登录状态，选一个安装即可。其他设备请使用可达的局域网、Tailscale 或 Relay 邀请。

要[通过 Web 维护 Host](../../docs/zh-CN/architecture/host-continuity.md#web-维护-host)，请使用托管的独立服务。如果 Host 正在终端前台运行，请先停止它。保留原端口和配置目录，运行 `ramulus-ai service install`，核对目标后用 `ramulus-ai service apply ID` 确认，再在这台电脑上给已配对设备开启维护权限。Web 端更新会切换该配置目录使用的原生服务和随附工作台。全局 npm 启动器和 ramulus.app 各自独立更新。

受管服务可通过 `ramulus-ai service patches status`、`ramulus-ai service patches on` 或 `ramulus-ai service patches off` 查询、开启和关闭补丁。新安装的服务默认启用空闲更新，已有配置保持原选择。`update --install` 替换原有全局安装前，启动器会再次核对 CLI 的签名策略。项目依赖和临时运行仍由包管理器控制。

当 `channels.json` 声明了匹配的 `desktopHostProtocol` 时，原生 Host 包也可供兼容的桌面端直接热更新安装（见[发布范围](../../docs/zh-CN/engineering/releases.md#发布范围scope)）。未匹配桌面协议的版本仍可供独立服务更新器使用。

## 命令与运行环境

在本机运行 `ramulus-ai web` 打开工作台。在服务器上运行 `ramulus-ai --port 14317 serve` 启动独立 Host。迁移旧服务时先停止旧进程，保留原端口和数据目录。没有 Node 的 Linux 机器可选用[便携包](#通过-ssh-连接-linux)。

独立 Host 支持搭载 Apple 芯片或 Intel 处理器的 Mac、Windows x64 和使用 glibc 的 Linux（ARM64 或 x64）。若无法访问 npm 注册表，可从 [GitHub Releases](https://github.com/ramulus-ai/ramulus/releases) 的统一 `v*` 发行版（或 `https://releases.ramulus.dev/channels.json`）下载 `ramulus-ai-<版本号>.tgz`。对照同一版本的 `SHA256SUMS` 核对 SHA-256，再把 `FILE` 替换为实际文件名，运行 `npm install -g --ignore-scripts ./FILE`。

| 命令 | 功能 |
| --- | --- |
| `ramulus-ai` 或 `ramulus-ai web` | 复用通过验证的本机桌面 Host，或启动独立 Host 并打开浏览器工作台。前台运行期间请保留终端。 |
| `ramulus-ai web --pair` | 用新的一次性配对链接打开浏览器。 |
| `ramulus-ai pwa [--pair]` | 仅适用于帮助中列出此命令的版本。复用独立 Host 或确认后台启动，再打开安装与连接设置。 |
| `ramulus-ai onboard` | 选择 Linux 工作站或开发服务器并配对客户端。在私密终端运行 `ramulus-ai connect` 可邀请另一台设备。 |
| `ramulus-ai setup [--browser] [--wlroots] [--install]` | 在 Linux 上获取并校验 Host 运行时，检查虚拟桌面依赖。追加 `--browser` 可一并检查浏览器。使用 `--wlroots` 可改为检查已有 Sway 会话所需的工具。仅指定 `--install` 时会在 Debian 或 Ubuntu 上请求安装系统软件包。 |
| `ramulus-ai serve` | 只启动前台服务，无需浏览器。 |
| `ramulus-ai host pair` | 在另一终端打印私密配对链接。请勿发到聊天或保存到日志。 |
| `ramulus-ai app .` | 用已安装的桌面版打开当前目录，或打开已校验的安装程序。完成安装后重新选择目录。 |
| `ramulus-ai app --download` | 下载、校验对应的安装包，不启动程序。加上 `--dry-run` 只查看文件名。 |
| `ramulus-ai service install` | 准备独立 Host 并核对后台服务启动请求。使用 `ramulus-ai service apply ID` 确认。不会添加系统登录项。 |
| `ramulus-ai service status` | 检查独立服务。使用 `service start`、`service stop` 或 `service restart` 核对操作后再确认。 |
| `ramulus-ai doctor` | 检查本机环境。用 `ramulus-ai cli --help` 查看项目、终端和 Agent 等命令。 |
| `ramulus-ai update` | 查询 `releases.ramulus.dev/channels.json`（自动回退至 GitHub 不可变发行版）。已使用 npm 全局安装时可用 `update --install` 更新。桌面应用单独升级。 |

使用 `ramulus-ai --port 15317 serve` 明确选择独立目录。后续命令前也要指定同一端口。独立数据默认位于 `~/.ramulus-host-preview/14317`。可通过 `RAMULUS_NPM_HOME` 指定独立、私有的绝对目录。独立 Host 仅监听本机。前台模式下按 Ctrl+C 停止。关闭复用服务的客户端会保留已有的服务。第三方 Agent 的账号和用量需要自行配置。

启动器按需获取对应的发行文件，校验大小与 SHA-256 后缓存到 `~/.ramulus-ai`。离线使用时，可将匹配的发行文件放到同一个绝对目录，用 `RAMULUS_NPM_OFFLINE_DIR` 指向该目录。可通过 `RAMULUS_NPM_CACHE` 更改私有缓存路径。解压需要系统 tar。卸载 npm 命令会保留用户数据和运行缓存。请先停止服务再清理其运行文件，升级前备份数据。

如果 `doctor` 提示 `runtime_missing`，请检查独立 Host 是否已经启动。运行 `ramulus-ai serve` 即可按需获取并启动。若你曾主动停止后台服务，请运行 `ramulus-ai service start` 核对启动操作。

桌面下载会通过 `releases.ramulus.dev/channels.json`（离线或不可达时回退到入口包内钉死清单）校验精确的 SHA-256。未安装 Node 的 Windows 设备也可直接运行 `irm https://releases.ramulus.dev/install.ps1 | iex` 完成 SHA-256 校验并启动用户级安装程序（无浏览器 SmartScreen 拦截）。请查看[发行说明](https://github.com/ramulus-ai/ramulus/releases)了解 Apple 公证与 Windows 签名状态。

## 通过 SSH 连接 Linux

在自己的电脑上将 `user@server` 换成 SSH 目标。登录后在服务器运行第二条命令。以下命令适用于使用 glibc 且已安装上述 Node 和 tar 的 Linux 云服务器（ARM64 或 x64）。

```sh
ssh -o ExitOnForwardFailure=yes -L 127.0.0.1:14317:127.0.0.1:14317 user@server
```

```sh
npx --yes --ignore-scripts ramulus-ai --port 14317 serve
```

在另一个 SSH 终端执行以下命令。仅在自己的浏览器打开以 `http://127.0.0.1:14317/pair#` 开头的一次性链接。

```sh
npx --yes --ignore-scripts ramulus-ai --port 14317 host pair
```

保持隧道开启，无需放行公网端口。之后用同一浏览器访问 <http://127.0.0.1:14317>。保持前台服务运行，按 Ctrl+C 停止。

Linux x64 和 ARM64 的独立 Host 内置 Computer。在本地 X11 会话中启动可使用现有桌面。Debian 或 Ubuntu 无头服务器可运行 `ramulus-ai setup --install` 安装可选依赖，再为上面的 `serve` 命令追加 `--virtual-desktop`。在 Computer 中选择显示器即可操作桌面应用。

[Linux 便携版 Host](https://github.com/ramulus-ai/ramulus/releases) 支持 glibc x64 和 ARM64，内置 Node。解压后运行 `./ramulus-host`，首次连接时在另一终端运行 `./ramulus-host pair`。详见[服务器指南](https://github.com/ramulus-ai/ramulus/blob/main/scripts/npm/host/README.zh-CN.md)。

## 开发者工具

使用 [Node SDK](https://github.com/ramulus-ai/ramulus/blob/main/scripts/npm/developer/sdk/README.zh-CN.md) 操作本地 Host，或使用[自托管 Relay](https://github.com/ramulus-ai/ramulus/blob/main/scripts/npm/developer/relay/README.zh-CN.md) 连接远程客户端。开发自定义 ACP Agent 时，可从[项目生成器](https://github.com/ramulus-ai/ramulus/blob/main/scripts/npm/developer/create-plugin/README.zh-CN.md)和[插件 SDK](https://github.com/ramulus-ai/ramulus/blob/main/scripts/npm/developer/plugin-sdk/README.zh-CN.md) 入手。建议将各工具固定到同一版本。
