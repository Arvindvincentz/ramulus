[English](README.md)

# 通过 npm 使用 Ramulus

准备好 Node.js 24.x（最低 24.22.2）和 `tar`，运行 [npm 上的 Ramulus](https://www.npmjs.com/package/ramulus-ai/v/0.1.0-beta.2) 即可在浏览器中打开本地工作台。请保留 `@beta` 标签。名为 `ramulus` 的包属于其他项目。想先查看可用命令，可以在末尾加上 `--help`。

```sh
npx --yes --ignore-scripts ramulus-ai@beta
```

如果希望长期使用，可按需选择一种全局安装方式。桌面版已自带命令行工具。

- **工作台与命令行** · 运行 `npm install -g --ignore-scripts ramulus-ai@beta`，即可使用下文中的 `ramulus-ai` 命令。
- **服务器** · 运行 `npm install -g --ignore-scripts @ramulus-ai/host@beta`，即可使用 `ramulus-host` 命令，默认执行 `serve`。

两个命令共用同一套启动器和独立 Host。需要配合桌面端或在本机打开浏览器时选 `ramulus-ai`。独立服务器可以选 `@ramulus-ai/host`。刚装好的 Linux 机器可以直接用[便携版 Host](#通过-ssh-连接-linux)，它自带 Node 和网页资源，支持离线启动。

独立 Host 支持搭载 Apple 芯片或 Intel 处理器的 Mac、Windows x64 和使用 glibc 的 Linux x64。若无法访问 npm 注册表，可从 [GitHub 下载 Beta 2 压缩包](https://github.com/ramulus-ai/ramulus/releases/tag/npm-v0.1.0-beta.2)，对照 `SHA256SUMS` 核对 SHA-256 后运行 `npm install -g --ignore-scripts ./ramulus-ai-0.1.0-beta.2.tgz`。

| 命令 | 功能 |
| --- | --- |
| `ramulus-ai` 或 `ramulus-ai web` | 复用通过验证的本机桌面 Host，或启动独立 Host 并打开浏览器工作台。前台运行期间请保留终端。 |
| `ramulus-ai web --pair` | 用新的一次性配对链接打开浏览器。 |
| `ramulus-ai serve` | 只启动前台服务，无需浏览器。 |
| `ramulus-ai host pair` | 在另一终端打印私密配对链接。请勿发到聊天或保存到日志。 |
| `ramulus-ai app .` | 用已安装的桌面版打开当前目录，或打开已校验的安装程序。完成安装后重新选择目录。 |
| `ramulus-ai app --download` | 下载、校验对应的安装包，不启动程序。加上 `--dry-run` 只查看文件名。 |
| `ramulus-ai service install` | 准备独立 Host 并核对后台服务启动请求。使用 `ramulus-ai service apply ID` 确认。不会添加系统登录项。 |
| `ramulus-ai service status` | 检查独立服务。使用 `service start`、`service stop` 或 `service restart` 核对操作后再确认。 |
| `ramulus-ai doctor` | 检查本机环境。用 `ramulus-ai cli --help` 查看项目、终端和 Agent 等命令。 |
| `ramulus-ai update` | 查询 GitHub 已锁定的 npm 发行版本。已使用 npm 全局安装时可用 `update --install` 更新。桌面应用单独升级。 |

使用 `ramulus-ai --port 15317 serve` 明确选择独立目录。后续命令前也要指定同一端口。独立数据默认位于 `~/.ramulus-host-preview/14317`。可通过 `RAMULUS_NPM_HOME` 指定独立、私有的绝对目录。独立 Host 仅监听本机。前台模式下按 Ctrl+C 停止。关闭复用服务的客户端会保留已有的服务。第三方 Agent 的账号和用量需要自行配置。

启动器按需获取对应的发行文件，校验大小与 SHA-256 后缓存到 `~/.ramulus-ai`。离线使用时，可将匹配的发行文件放到同一个绝对目录，用 `RAMULUS_NPM_OFFLINE_DIR` 指向该目录。可通过 `RAMULUS_NPM_CACHE` 更改私有缓存路径。解压需要系统 tar。卸载 npm 命令会保留用户数据和运行缓存。请先停止服务再清理其运行文件，升级前备份数据。

在 Beta 2 中，独立 Host 尚未启动时，`doctor` 可能提示 `runtime_missing`。运行 `ramulus-ai serve` 即可按需获取并启动。若你曾主动停止后台服务，请运行 `ramulus-ai service start` 核对启动操作。

桌面下载使用入口包内已核对的指定版本。请查看[发行说明](https://github.com/ramulus-ai/ramulus/releases/tag/v0.1.0-beta.1)了解平台限制，包括 Apple 公证与 Windows 签名缺失。

## 通过 SSH 连接 Linux

在自己的电脑上将 `user@server` 换成 SSH 目标。登录后在服务器运行第二条命令。以下命令适用于已安装上述 Node 和 tar 的 Linux x64 云服务器。

```sh
ssh -o ExitOnForwardFailure=yes -L 127.0.0.1:14317:127.0.0.1:14317 user@server
```

```sh
npx --yes --ignore-scripts @ramulus-ai/host@beta
```

在另一个 SSH 终端执行以下命令。仅在自己的浏览器打开以 `http://127.0.0.1:14317/pair#` 开头的一次性链接。

```sh
npx --yes --ignore-scripts @ramulus-ai/host@beta host pair
```

保持隧道开启，无需放行公网端口。之后用同一浏览器访问 <http://127.0.0.1:14317>。保持前台服务运行，按 Ctrl+C 停止。

[Linux 便携版 Beta 3](https://github.com/ramulus-ai/ramulus/releases/tag/host-v0.1.0-beta.3) 支持 glibc x64 和 ARM64，内置 Node。解压后运行 `./ramulus-host`，首次连接时在另一终端运行 `./ramulus-host pair`。上方 npm Beta 2 的 Linux 包仍只支持 x64。详见[服务器指南](https://github.com/ramulus-ai/ramulus/blob/main/scripts/npm/host/README.zh-CN.md)。

## 开发者工具

使用 [Node SDK](https://github.com/ramulus-ai/ramulus/blob/main/scripts/npm/developer/sdk/README.zh-CN.md) 操作本地 Host，或使用[自托管 Relay](https://github.com/ramulus-ai/ramulus/blob/main/scripts/npm/developer/relay/README.zh-CN.md) 连接远程客户端。开发自定义 ACP Agent 时，可从[项目生成器](https://github.com/ramulus-ai/ramulus/blob/main/scripts/npm/developer/create-plugin/README.zh-CN.md)和[插件 SDK](https://github.com/ramulus-ai/ramulus/blob/main/scripts/npm/developer/plugin-sdk/README.zh-CN.md) 入手。建议将各工具固定到同一版本。
