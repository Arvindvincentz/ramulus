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

请保留此终端。无需管理员权限、系统 Node、桌面应用或系统服务。如果用的是平台专用 npm 包，请准备 Node 24.x，最低版本为 24.22.2，运行下文命令时去掉 `./` 前缀。

## 选择安装方式

同一版本的三种安装方式使用相同的 Host 和 Web 工作台。每台服务器选一种即可。

- **Linux 便携包**内置运行环境和网页资源，x64 和 ARM64 均可离线启动。升级时将新版解压到新目录。
- **`ramulus-ai@beta`** 是通用 npm 启动器，可复用桌面端、用浏览器打开工作台，或执行 `ramulus-ai serve` 启动独立 Host。
- **`@ramulus-ai/host@beta`** 使用同一套 npm 启动器，默认启动独立 Host。两种 npm 入口都需要 Node 和 tar。如果没有缓存或预先准备的离线包，首次使用会下载并校验对应平台的 Host。npm Beta 2 在 Linux 上仅支持 x64。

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
- 如端口占用，请在每条命令前添加 `--port 15321`，并同步修改隧道两端的端口。每个端口使用独立的持久化目录 `~/.ramulus-host-preview/<port>`。可选范围为 1024–65535，桌面版的 4317 除外。
- 如需固定路径，请始终把 `RAMULUS_HOME` 设置为独立于桌面版、仅当前用户可访问的绝对目录。已配置过的 Host 会沿用局域网和中继设置。
- 停止 Host，备份数据目录和工作区，将校验过的新包解压到空目录。沿用原数据目录和端口。确认升级成功前请保留旧程序和对应备份。删除程序会保留用户数据。

依赖与运行工具的许可说明见 [许可目录](legal/)。
