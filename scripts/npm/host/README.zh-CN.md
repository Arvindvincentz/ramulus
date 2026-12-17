[English](README.md)

# Ramulus Host

在自己的机器上运行 Host、浏览器工作台、命令行、终端和搜索工具。项目和 Agent 账号都留在服务器上。请用同一用户安装 Git 和所需的 Agent 命令行。

## Linux 免装 Node 和 npm

使用 glibc Linux 的便携包 `.tar.gz`。aarch64 选 `arm64`，x86_64 选 `x64`。从同一次发行中下载对应的校验文件。在空目录中将 `ARCHIVE` 换成下载的文件名。

```sh
sha256sum -c ARCHIVE.sha256 && tar -xzf ARCHIVE
cd ramulus-host
./ramulus-host
```

请保留此终端。无需管理员权限、系统 Node、桌面应用或系统服务。

## 已安装 Node 的服务器

也可以使用[通用启动器](https://github.com/ramulus-ai/ramulus/blob/main/scripts/npm/README.zh-CN.md)。在支持的平台上安装 Node 24.x（最低 24.22.2）和 tar 后，运行 `npx --yes --ignore-scripts ramulus-ai --port 14317 serve`。首次使用会按需下载并校验运行环境。配对时在另一个终端执行 `npx --yes --ignore-scripts ramulus-ai --port 14317 host pair`。Linux 需使用 glibc，支持 ARM64 和 x64。以下命令以便携包为例。

## 内置工具

便携版 Beta 3 自带 Node、`uv`、`uvx` 和 `rg`。从便携版 Beta 4 开始，还包含 npm 和 npx。新版工作台终端以交互式非登录 Shell 启动，继承 Host 的工具路径。个人交互式 Shell 配置仍可修改该路径。也可以在 SSH 中进入解压目录，运行以下命令检查工具。

```sh
./bin/npm --version
./bin/npx --version
./bin/uvx --version
./bin/rg --version
```

这些命令不会修改系统 PATH。获取新的 npm 包或 Python 包可能需要联网。请将 Git 和需要的 Agent 命令行装在解压目录之外，方便升级时保留。

## 从自己的电脑连接

1. 在**自己的电脑**上运行以下命令，将 `user@server` 替换成 SSH 别名或地址。保持隧道开启。新目录默认只监听本机回环地址，云防火墙无需放行 14317 端口。

   ```sh
   ssh -N -o ExitOnForwardFailure=yes -L 127.0.0.1:14317:127.0.0.1:14317 user@server
   ```

2. 在**服务器**的另一个终端进入相同目录，运行 `./ramulus-host pair`。在自己电脑的浏览器里打开一次性私密链接。请勿将链接写入聊天、日志或共享终端。
3. 重连时恢复同一隧道，在原浏览器打开 <http://127.0.0.1:14317>。仅在会话过期、授权被撤销或浏览器丢失数据时重新配对。要让其他设备访问部分项目，请按需创建限定工作区和权限的邀请，保留自己的私密链接。

## 持续运行

如果云服务器上已有运行中的 systemd 用户管理器，可将解压目录放在 `~/.local/opt/ramulus-host`。先按 Ctrl+C 停止前台 Host。如需在用户登录时启动，请先检查包内服务文件，再从该目录执行以下命令。

```sh
mkdir -p ~/.config/systemd/user
cp -i ramulus-host.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now ramulus-host.service
systemctl --user status ramulus-host.service
```

运行 `systemctl --user disable --now ramulus-host.service` 可关闭服务和自启。最后一次退出登录后能否继续运行取决于服务器的用户管理器和 linger 策略。UserLAnd 或没有 systemd 的系统可以使用已有的 tmux 等持久终端。Android 可能回收 Linux 会话。重新执行原启动命令后再连接即可。同一数据目录只用一个进程管理器。

## 排查与升级

- 在服务器运行 `./ramulus-host status` 或 `./ramulus-host doctor`。项目命令见 `./ramulus-host cli --help`。
- 如端口占用，请在每条命令前添加 `--port 15321`，并同步修改隧道两端的端口。默认情况下每个端口使用独立的持久化目录 `~/.ramulus-host-preview/<port>`，与桌面版数据分开。可选范围为 1024–65535，桌面版的 4317 和 Nightly 桌面版的 24784 除外。
- 如需固定路径，请始终把 `RAMULUS_HOME` 设置为私有绝对目录，不得与两个桌面版的数据目录或 `~/Ramulus` 工作区重叠。已配置过的 Host 会沿用局域网和中继设置。
- 停止 Host，备份数据目录和工作区，将校验过的新包解压到空目录。沿用原数据目录和端口。确认升级成功前请保留旧程序和对应备份。删除程序会保留用户数据。

依赖与运行工具的许可说明见 [许可目录](legal/)。

## Nightly 包版本

Desktop Nightly 会将匹配的 Host、CLI 与 Web 编入相同的 `MAJOR.MINOR.PATCH-nightly.N` 版本和源代码提交。Nightly Host 压缩包不会作为 npm 发行版发布；npm 发行版仍遵循稳定版和测试版的版本规则。

独立 Nightly Host 使用命令 `ramulus-host-nightly`，默认监听 `127.0.0.1:24317`，数据保存在 `~/.ramulus-host-nightly/<port>`。即使显式指定相同端口，两个渠道仍使用独立目录。Linux 便携版解压至 `ramulus-host-nightly/`。按上文操作时，请替换命令、隧道端口及目录，并使用独立的 `ramulus-host-nightly.service`。
