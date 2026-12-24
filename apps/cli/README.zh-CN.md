# @ramulus/cli

[English](README.md)

## 接续会话

运行 `ramulus agent compact [agentId] [--instructions <text>]` 压缩上下文。目标默认为 `RAMULUS_AGENT_ID`。运行中的 Agent 会收到排队回执。如需压缩后继续，用 `ramulus agent send <agentId> --mode queue --text "<下一步>"` 排入一条具体任务，核对两次回执后结束当前轮次。空闲时立即压缩。要让新会话接手，使用 `ramulus agent handoff --workspace <workspaceId> --summary "<目标和下一步>"`，省略 `--target`。

## 先看摘要，需要时展开

```sh
ramulus status
ramulus worktree ps --since 1d
ramulus agent list --workspace current --limit 5
ramulus agent delegate --help --full
```

`worktree ps` 查询所选 Host 上同一仓库的工作树，默认最多显示 10 条。时间筛选基于工作区创建和未归档 Agent 更新，保留活跃或待处理的工作树。可在 `agent list` 和 `worktree ps` 使用 `--workspace branch:main` 选择唯一匹配的工作区。远程目标请显式指定工作区。

日常查看用文本，`--full` 展开详情。脚本默认的 `--json` 保持原有结果。对于声明 `summaryVersion: 2` 的命令，可用 `--json --output-version 2` 或进程变量 `RAMULUS_CLI_OUTPUT_VERSION=2` 请求摘要。确认响应中存在 `viewVersion: 2` 再读取摘要。新列表注意 `total`、`truncated` 和 `omittedAttention`。需要完整字段时使用 `--full --json`，未指定上限的旧列表恢复完整范围。文件、补丁和导出保持原格式。

执行写操作后保存原命令 ID。不要为了改变输出格式重复写入。查阅[任务跟踪](../../docs/site/zh-CN/guides/orchestration.md)了解不同 ID 的用途。

用 `ramulus worktree link <workspaceId> --agent <agentId>` 将已有会话关联到同一项目、同一仓库的另一棵工作树。用 `ramulus worktree link <workspaceId> --clear` 解除关联。会话仍在原目录运行。

### 兼容说明

用 `ramulus commands agent --json` 查询当前版本支持哪些视图。在已绑定的会话中，`ramulus agent delegate "检查本次改动" --permission-mode read-only --wait` 可继承工作区和父 Agent。没有父 Agent 时需指定 `--executor`。套件要求角色时加上 `--profile`，并确认当前版本支持内联等待。脚本可用 `--output-version 1` 覆盖进程级摘要偏好。支持的列表可用 `-q` 取得 ID，接入管道前请核对范围。

在绑定 Agent 的会话中，异步执行 `agent delegate` 或 `assignment apply` 会请求在报告到达时唤醒父 Agent。使用 `--no-wake` 可只保留报告卡片，使用 `--wait` 可在当前轮次等待结果，不另起一轮。事后执行 `assignment wait` 只观察任务，不改变之前的选择。旧版 Host 可能忽略唤醒请求，依赖自动跟进前请检查任务状态。

同一 Host 上的 `agent create`、`agent delegate` 省略 `--permission-mode`，或 `assignment apply` 节点同时省略 `permissionMode` 和 `permission` 时，由 Host 按目标工作区的设置决定权限。稳妥确认、日常顺畅、全开畅行预设对应的初始模式分别为 `ask`、`auto`、`full`。显式 `auto` 仍然有效。发起者权限上限、只读角色、Host 策略和原生能力依然生效。隐式完全访问尚需确认时，回退到 `ask` 或受支持的更低权限。跨 Host 委派沿用受上限约束的 `auto` 回退。

旧版 CLI 已明确发送 `auto` 时维持原行为。旧版 Host 可能拒绝未指定权限的创建请求，或把委派和批量任务默认设为 `auto`。混用版本时可显式指定双方支持的模式。CLI 不会在拒绝后自动更换权限重试。

未知选项现在返回退出码 2。没有绑定工作区时，用 `library target --global` 明确指定全局变更。`agent reports` 每次传入一个 ID，或按协调组过滤。用 `skills get <name>` 只读入口，`--ref <file.md>` 读取单篇参考，`--full` 阅读完整指南。

`ramulus context` 和 `ramulus agent context` 显示当前委派层级。`ramulus graph tree --full` 显示整棵树，`--depth` 仅限制这次查询展示的层数。

运行 `ramulus host status --json` 可查看本机服务状态。若需要在 Agent 活跃时零中断安全重启，请运行 `ramulus host restart --when-idle`（使用 `--cancel-deferred` 取消延迟重启）。若需立即执行经审查的服务变更，运行 `ramulus host review <start|stop|restart>` 检查目标，再用 `ramulus host apply <review-id>` 确认执行；可通过 `ramulus host original <review-id> --json` 查询进度或恢复丢失的确认响应。

上述命令通过本机产品主目录的守护监督进程执行。它们可以查看外部独立启动的 Host，但仅变更由该监督进程托管的实例。显式停止服务会在桌面端重启后继续抑制自动启动。

Ramulus CLI 通过 Client SDK 执行全部 Host 操作。

| 仓库内命令 | 作用 |
| --- | --- |
| `pnpm ramulus status [--json]` | 显示当前所选 Host 及其已授权数据；JSON 输出包含 Workspace ID。 |
| `pnpm ramulus agents` | 列出所选 Host 上的执行器及其就绪状态。 |
| `pnpm ramulus projects` | 显示所选 Host 的 Project、Workspace 与 Agent 层级树。 |
| `pnpm ramulus extensions` | 显示所选 Host 已注册的扩展及其就绪状态。 |
| `pnpm ramulus host pair` | 为本机 Host 生成面向 Web/H5 浏览器的一次性配对链接。 |
| `pnpm ramulus voice status` | 显示 Host 的语音提供方、当前模型与词表数量。 |
| `pnpm ramulus voice terms` | 查看或维护 Host 的语音词表。 |

若本机 Host 使用自定义端口，请将 `RAMULUS_HOST_URL` 设为对应的回环 HTTP 或 HTTPS 源地址；将 `RAMULUS_HOME`（默认为 `~/.ramulus`）设为与 Host 一致的主目录，以便 CLI 读取本机令牌。

Nightly 版本使用独立的 `ramulus-nightly` 命令、`~/.ramulus-nightly` 产品主目录、该主目录下独立的 `spaces/` 目录和回环 `24784` 端口。从 Host 和 CLI 启动时，将 `RAMULUS_HOME` 设为同一产品主目录，以共用本机令牌和服务状态。安装后的 Computer 命令为 `ramulus-computer-nightly`，打包的可执行文件仍叫 `ramulus-computer`。Stable 与 Beta 继续使用 `ramulus` 和 `4317`，并安装 `ramulus-computer`。

## 语音词表

使用 `ramulus voice terms` 查看所选 Host 使用的词表。可通过 `ramulus voice terms add <term> [--alias <list>] [--pronunciation <text>]`、`ramulus voice terms remove <term>`、`ramulus voice terms clear` 与 `ramulus voice terms reset` 追加、移除、清空或恢复词条。可以重复传入 `--alias`，也可以用逗号分隔多个误识别结果。例如，`ramulus voice terms add issue --alias 衣袖 --alias 依修` 会将两种说法都替换为 `issue`。这些命令仅限操作者使用，Pinned Agent Mode 无法读取或修改 Host 的语音设置。词表由 Host 的语音识别与文本归一化层消费，修正后的听写文本才会交给 Agent。

## 定时计划

使用 `ramulus plan forecast --workspace <id> --cadence daily --hour 9 --timezone Asia/Singapore` 预览未来三次运行。支持的周期有每小时（`hourly`）、每天（`daily`）、工作日（`weekdays`）和每周（`weekly`）。使用 `ramulus plan run <id>` 可立即触发已启用的计划。

计划每次新建 Agent 时，`ramulus plan create` 按 `auto`、`ask`、`read-only` 的顺序选择执行器支持的第一个权限模式。可用 `--permission-mode` 明确指定模式。完全访问必须显式选择。唤醒已有 Agent 的计划沿用该 Agent 的设置。

## Companion 头像

用 `ramulus companion avatar catalog` 查看物种、配色与配饰。`avatar create look.rmcompanion --source picture.jpg` 在本地生成默认采用角色抠图的角色包。使用 `--frame blend` 可选用柔边融合。将来源参数改为 `--species otter` 可生成内置角色。`avatar generate candidates --source look.rmcompanion` 在新目录中生成四种形态。用 `avatar inspect <file> --json` 在本地校验，无需连接 Host。瞳孔、主体、构图和动效参数见 `avatar create --help`。

操作者或有写权限的 Companion 主会话可在所属 Host 上使用 `avatar optimize --frame blend --no-apply` 预演元数据更改。将 `--no-apply` 换成 `--backup before.rmcompanion` 可先新建备份再应用。用 `avatar inspect --json` 复核，或用 `avatar import before.rmcompanion` 恢复。操作者可用 `--companion <id>` 指定目标。导入命令的 `--no-apply` 仍会上传自定义素材。

## 连接到其他 Host

`ramulus host capacity` 显示活跃任务数，有任务排队时还会显示排队数。`ramulus host recommend` 显示预估的调度余量。Host 用估算值对候选主机排序，余量为零时仍可派发新任务。脚本可以通过 `--json` 读取数值字段。

操作已配对的 Host 时，请按目标系统的格式传入绝对路径。例如，在 macOS 或 Linux 上执行 `ramulus workspace locate 'D:\Work Trees\demo' --host studio`，CLI 会原样发送 Windows 路径。UNC 共享路径也适用。相对路径仍按本机 CLI 的工作目录解析。

Desktop 与操作者 CLI 共用本机 Host 服务持有的已配对连接记录。在 Desktop 中配对好的 Host 会直接出现在 `ramulus host list` 中，可通过别名或 Host ID 配合 `--host` 指定。

1. 在目标 Host 机器上运行 `ramulus host invite`，并恰好指定一个访问范围参数：`--full-access` 表示全部工作区与 Host 文件，`--all-workspaces` 表示当前及未来所有工作区，或重复 `--workspace <id>` 指定具体工作区。为每项允许的操作传入 `--capability`（其中 `register` 能力必须搭配 `--full-access`）。重复 `--dispatch-workspace <id>` 可在授权范围内允许对指定工作区派发委派 Agent（需配合 `run` 能力）。传入 `--relay` 可允许使用该 Host 已配置的 Relay。
2. 通过私密渠道将邀请发给接收设备。在该设备上运行 `ramulus host add studio --invite-stdin < invitation.txt`，也可从受信任的密钥管理工具通过管道传入。可通过 `--name <device-name>` 在 Host 的授权列表中标识此设备。
3. 配对预览同时显示工作台使用的短指纹和完整 SHA-256 指纹。核对 Host 身份与公钥指纹、工作区、权限及连接路径，然后通过 `ramulus host add --confirm <review-id>` 确认。若确认过程被打断，可用相同的 `review-id` 重试；使用 `ramulus host list` 可找回原始审查详情与 ID。
4. 运行 `ramulus host use studio` 将该已配对 Host 设为后续命令的默认目标。默认路由策略会在已授权路径中按局域网、Tailscale、Relay 顺序尝试。如需指定特定路径，使用 `ramulus host use studio --route <lan|tailscale|relay>`；使用 `--route auto` 恢复自动选择。单次命令可通过 `--host local` 或 `--host studio` 覆盖目标，或运行 `ramulus host use local` 恢复默认本机 Host。

`ramulus host list [--json]` 显示本设备保存的连接与待确认审查。`ramulus host forget studio` 删除本地记录，并在必要时将默认选择切回本机 Host。要终止该设备在原 Host 上的授权，请在原 Host 机器上运行 `ramulus host devices [--json]`，再执行 `ramulus host revoke <grant-id>`。设备授权与本机服务命令始终作用于本机 Host。

本机 Host 将原始配对请求与完成的凭据保存在其加密保险库中，CLI 仅在本地偏好中保留默认 Host ID。在签发授权的 Host 上可使用 `ramulus host device-permissions <id> --capability <cap>` 更新能力列表，或使用 `--clear-dispatch` 移除已有授权中的 Agent 委派权限。邀请输出包含一次性密钥。[Host 设备访问](../host/README.zh-CN.md#设备访问)

对于已授权 Agent 委派的已配对 Host，可通过 `ramulus agent create --profile coordinator --allow-peer <host-id>` 配合常规工作区、执行器与提示词创建本地协调者。该 Agent 随后即可使用 `ramulus agent delegate --target-host <host-id> --workspace <workspace-id>` 并附带任务目标与标题向对端委派任务。

在目标电脑上运行 `ramulus host devices --json` 找到已配对设备。对已拥有完整范围管理权限的设备，使用 `ramulus host device-permissions <id> --host-maintenance on` 开启 [Web 维护 Host](../../docs/zh-CN/architecture/host-continuity.md#web-维护-host)，用 `off` 关闭。单独使用该选项会保留原有权限。旧 Host 需先在本机完成升级。

## 电脑控制输入

运行 `ramulus computer targets --json`，核对应用和窗口 ID，再用 `ramulus computer session open <targetId> --lifecycle task --isolation background_only --json` 创建会话。使用返回的 ID 检查窗口、交接或关闭会话。目标不存在时应报错，不能改用主屏。

持有 `computer.control` 权限的操作者或已配对设备可通过 `ramulus computer control take <target> --json` 获取单个目标的控制租约，并将返回的 `sessionId` 与 `id` 传给底层输入命令（例如 `ramulus computer type <sessionId> --lease-id <id> --text "Hello"`）。完成后运行 `ramulus computer control release <sessionId> --lease-id <id>` 释放控制权。Agent 可继续在不传租约 ID 的情况下使用输入命令，由 Host 按其权限策略自动申请租约。

Linux 下的后台输入取决于目标应用支持的输入通道；当终端模拟器拒绝后台 GUI 输入时，请改用 `ramulus terminal` 执行 shell 命令。

## 录屏

在 macOS 上，先通过 `ramulus computer status --json` 确认 `data.capabilities.targetedRecording`。从 `ramulus computer targets --json` 中选取准确的 ID，或使用已有会话。主屏为 `primary`，其他已连接的屏幕为 `display:<id>`，窗口为 `window:<id>`。

```sh
ramulus computer record start display:2 --fps 60 --quality high --output /path/to/demo.mp4 --json
ramulus computer record stop <sessionId> --json
```

把 `display:2` 换成选中的 ID，用开始时返回的 `data.sessionId` 停止录制。停止结果的 `data.path` 是最终视频路径。默认使用 30 FPS、`standard` 画质和 `h264`。对于高刷新率画面，如果播放端支持 HEVC，可以使用 `--fps 120 --quality high --codec hevc`。请查看 `data.video.averageFps` 了解实测帧率，画面静止时生成的帧较少。

## 管理 Agent 软件、账号与 Host Vault

Agent 软件及账号/保险库命令适用于 `--host local`（通过回环 `Ramulus-Host` 操作者令牌）以及设备授权包含 `manage_software` 或 `manage_auth` 的已配对远程 Host。

- `pnpm ramulus agents` / `pnpm ramulus agents refresh [executor]`：列出或重新探测执行器及其原生安装来源与认证状态。单个执行器的刷新沿用 SDK 超时设置，原生探测失败时命令会报告失败。
- `pnpm ramulus agents software`：查看安装来源、当前版本与最新版本，以及正在进行的软件操作阶段。
- `pnpm ramulus agents check [executor]`：检查单个或全部执行器的官方最新版本。
- `pnpm ramulus agents install <executor> [version]` / `update [executor] [version]` / `rollback <executor> [version]` / `uninstall <executor>` / `cancel <executor>`：执行原生全局优先或受管沙箱模式的软件生命周期操作。
- `pnpm ramulus agents accounts [executor] [--json]` / `login <executor> [--method <id>] [--profile <id>] [--secret-stdin]` / `logout <executor> [provider]` / `profiles [executor]`：查看账号与额度限流、发起统一登录流程、登出或列出隔离账号配置档。
- `pnpm ramulus agents custom-list [--json]` / `custom-add <id> --command <cmd> [--name <name>] [--args ...] [--env K=V] [--icon <slug>] [--isolate-home]` / `custom-test <command> [--args ...]` / `custom-remove <id>`：在所选 Host 上注册、实测（`initialize` 握手）、列出或移除自定义 ACP 执行器。
- `pnpm ramulus agents registry [query] [--refresh] [--json]` / `registry-install <registryId> [--channel binary|npx|uvx] [--id <customId>] [--overwrite]`：浏览官方 ACP Registry 目录并一键安装经过校验的二进制、`npx` 或 `uvx` 形式 ACP Agent。
- `pnpm ramulus vault status|list|add --label <name> --provider <provider> --secret-stdin|verify <id>|remove <id> [--force]`：查看 `SecretVault` 保护等级与本机发现的 AI 服务、通过 stdin 安全录入密钥、在线校验已存凭据或删除凭据（被引用时返回 409 保护，除非传入 `--force`；永不打印明文密钥）。

在 `pnpm ramulus agents login <executor> --method magpie_gateway` 中使用 `kilo`、`factory-droid` 或 `minimax-code`。默认连接所选 Host 上的 `http://127.0.0.1:3425/v1`，可用 `--base-url` 指定其他回环服务。使用这种方式时，`--secret-stdin` 对 Kilo 传入网关密钥，对 Droid 传入 Factory 账号密钥。Droid 和 MiniMax 要求本地网关无需密钥。运行 `pnpm ramulus agents refresh <executor>` 重新加载目录。网关保存后仍可能需要通过 `droid` 登录。执行 `pnpm ramulus agents logout <executor> magpie` 可断开默认网关，保留原生登录和保险库凭据。

## 所见即所得原生能力库管理

操作者可通过 `ramulus library` 直接管理本机外部 Agent 的原生配置：

- **MCP 服务器与路由器**：`ramulus library mcp add <name> (--url <url> | --command <cmd> [--args '...']) [--agents claude,codex] [--local-only] [--direct]`、`mcp show <name>`、`mcp off <name> [--here]`、`mcp on <name>`、`mcp local <name> [--clear]`、`mcp here <name> (--command <cmd> | --clear)`、`mcp router [--on|--off|--connect|--code-mode|--all-tools]`。
- **Skills**：`ramulus library skill hand-over <executor> <name>`、`skill rm-gone`、`skill where [--shared|--agents]`、`skill how [--link|--copy]`、`skill auto-update [--on|--off]`、`remove <id> [--put-back]`。
- **指令集、插件与项目配置**：`ramulus library instructions set <setId>`、`plugin list|import <source>|on <name>|off <name>|update <name>|rm <name>`、`project list|export <workspaceId>|apply <workspaceId> --file <bundle.json>`。

## 历史与全文检索

`history` 命令族（`src/commands/history.ts`）基于 `@ramulus/client` 提供纯 Ramulus 的只读浏览、FTS5 全文检索、对话记录查看、脱敏导出以及搜索索引维护能力：

- `ramulus history list [--bucket all|day|yesterday|week|month|older] [--workspace <id>] [--project <id>] [--branch <name>] [--executor <id>] [--archived|--active] [--has <flag>] [--sort updated|created|turns|cost] [--limit <n>] [--cursor <c>] [--json]`
- `ramulus history search <query> [--workspace <id>] [--project <id>] [--branch <name>] [--executor <id>] [--archived|--active] [--file <path>] [--has <flag>] [--after <t>] [--before <t>] [--sort relevance|updated|created|turns|cost] [--include-aux | --no-aux] [--limit <n>] [--cursor <c>] [--json]`
- `ramulus history show <sessionKey-or-agentId> [--turn <n> | --before-turn <n>] [--limit <n>] [--json]`
- `ramulus history export <sessionKey-or-agentId> [--format markdown|json] [--no-tools] [--reasoning] [--out <file>] [--json]`
- `ramulus history status [--json]` 与 `ramulus history reindex [--target all|ramulus] [--json]`（`reindex` 仅限操作者执行，在 Pinned Agent Mode 下以退出码 `3` 拒绝；`status` 同样受 Host 的 Agent 权限边界约束）。
- `ramulus agent search <query>` 也复用同一 Host FTS5 检索引擎，支持 `--archived`、`--messages` / `--content`、`--file <path>`、`--after <t>` 与 `--before <t>`。

## 统一 CLI、四级帮助与 Pinned Agent Mode

每条 CLI 命令均在声明式 `CommandRegistry`（`src/framework/registry.ts`）中注册，并严格通过 `@ramulus/client` 与 Host 通信（零裸 `fetch()` 调用）。

所有命令族声明于 `src/command-groups.ts`，CLI 按需动态加载所请求命令族的处理模块。根帮助与补全仅读取命令族元数据，全量命令目录查询则加载全部命令族。

- **四级帮助与自省**：`ramulus --help`（`H0`）、`ramulus <family> --help`（`H1`）、`ramulus <family> <subcommand> --help`（`H2`）、`ramulus help <topic>`（`H3`）、`ramulus commands --json`、`ramulus schema <command> --json` 与 `ramulus completion <zsh|bash|fish>`。
- **JSON 信封与确定性退出码**：`--json` 在成功时输出 `{ ok: true, schemaVersion: 1, command, hostId, dataEpoch, data, receipt? }`，在失败时输出 `{ ok: false, schemaVersion: 1, command, error }`。退出码（`src/framework/envelope.ts`）：`0` 成功、`1` 错误、`2` 用法/参数校验失败、`3` 认证失败/无权限/违反 Pinned Agent Mode、`4` 资源未找到、`5` 状态冲突/繁忙/限流/等待超时、`6` 结果未知（`outcome_unknown`，重试前必须先运行 `ramulus receipt get <commandId> --json` 核查）。
- **本地化策略（`src/i18n.ts`）**：面向人类阅读的终端输出会按 `RAMULUS_LOCALE`、`LC_ALL`、`LC_MESSAGES`、`LANG` 解析为英文（`en`，默认）或简体中文（`zh-CN`）；而 `--json`、`--quiet`、机器信封、错误码、退出码以及命令与参数语法无论语言环境如何都严格保持英文与确定性。
- **Pinned Agent Mode**：CLI 使用 Agent 作用域凭据锁定至签发该凭据的 Host。传入远程 `--host`、`--hosts`、`--all-hosts` 或调用仅限操作者的命令都会返回退出码 `3`。经授权的跨 Host 委派必须经由签发 Host 发起。
- **35 个命令族（+ `vault` 扩展）**：`version`、`commands`、`schema`、`context`、`receipt`、`status`、`doctor`、`resolve`、`completion`、`skills`、`profile`、`suite`、`project`（别名 `projects`）、`workspace`、`worktree`、`git`、`agent`、`assignment`、`graph`、`computer`、`browser`、`genui`、`plan`、`run`、`terminal`、`library`、`executors`（别名 `agents`）、`extensions`、`cloud`、`host`（`capacity`、`recommend`、`peer`、`pair`、`invite`、`add`、`devices` 及本机服务控制）、`usage`、`voice`、`companion`、`spec`、`history`，另含 `vault` 扩展（`src/commands/auth-vault-software.ts`，同时承接 `agents`/`executors` 的软件与账号子命令）。

`ramulus agent wait` 可识别已完成的原生子 Agent（`done`）与进入空闲状态的顶层 Agent；它会先读取当前快照，仅在所等待条件尚未满足时才打开事件流。

- 入口：`src/main.ts`
- 工作区依赖：`@ramulus/core`、`@ramulus/client`、`@ramulus/host-service`、`@ramulus/i18n`、`@ramulus/profile`

[Skill + CLI 架构](../../docs/zh-CN/architecture/skill-cli-system.md) · [历史与全链路搜索](../../docs/zh-CN/architecture/history-and-search.md) · [源码组织](../../docs/zh-CN/architecture/source-organization.md) · [分层架构](../../docs/zh-CN/architecture/layering.md)

## 视频工作室

运行 `ramulus computer studio --workspace <id> --input request.json --json`。用 `ramulus schema computer studio --json` 离线查看请求结构。已知工程时使用 `{"action":"get","id":"<project-id>"}`。仅在需要查找工程时用 `list`。用 `import` 导入工作区相对路径的录屏，或用 `scan` 处理 `Video Studio/Inbox` 下的完成清单。[视频工作室技能](../../builtins/skills/ramulus-video-studio/SKILL.md) 包含剪辑和批处理示例。渲染需要 Host 能在 PATH 中找到 FFmpeg 和 FFprobe。返回 processing 表示已排队，请查看最终状态与警告后再使用导出文件。

`get` 和 `list` 的 `--workspace` 也接受 `current` 或唯一匹配的 `branch:<名称>`。写入使用已绑定的工作区或明确的工作区 ID。文本默认显示摘要。当请求结构声明 `summaryVersion: 2` 时，用 `--json --output-version 2` 查询状态。`list` 返回 `data.items` 及同级的 `scope`、`total`、`truncated` 和 `omittedAttention`，默认最多展示十个工程，优先展示失败和待审核的工程。仅 `list` 支持 `--limit`。其他操作在 `data.projects` 中返回状态、时长、数量和可用的导出文件。`scan` 保留全部新导入工程的 ID 及 `data.scan` 统计。单独使用 `--json` 默认仍返回完整数据。剪辑前请用 `get` 加 `--full --json`，即使设置了 `RAMULUS_CLI_OUTPUT_VERSION=2` 也能获取素材、语音和完整时间线。

操作只在 `--input` 中指定。多余的位置参数或重复的 `--input`、`--workspace`、`--host`、`--limit` 会在联系 Host 前被拒绝。摘要仅在工程状态为 `complete` 或 `review` 时显示导出路径。重新分析时，完整结果可能仍包含上次导出的文件，交付前请核对当前状态和版本。

仅在用户要求剪辑或明确交办工作室任务时使用。只读 Agent 可查看工程。工作区内有写权限的 Agent 可导入、分析、保存和渲染获授权的素材。录制控制由本地操作员使用。Agent 不可设置 `agentId`。Companion 和受 Spec 范围限制的会话无法调用工作室。
