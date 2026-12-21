# Agent 接入

[English](../../en/architecture/agent-integration.md) · [文档](../index.md) · [架构](../../../ARCHITECTURE.zh-CN.md)

Ramulus 以原生、尽可能低侵入的方式接入外部 Agent：它运行 Agent 自己的 CLI，并使用该 CLI 已提供的结构化协议通信。它不嵌入、也不修补 Agent，Agent 保留自己的会话和历史。这一做法参考了所有者的 ramulbot 项目（启动 CLI、通过 stdio 传输 JSON、每种协议一个适配器）。该项目仅作为设计参考；Ramulus 的代码是全新编写的。

## 能力注入

Agent 编排、调度、Companion 及其他 Ramulus 能力优先使用 Agent 自身的原生机制（常规单仓编辑、检索、单树 Git 及原生子代理/计划继续由原生工具完成）。

面向 Ramulus 特有的环境感知与产品操作，系统采用**引导优先的环境注入**、**零安装 `ramulus-env` 系统 Skill 路由器**与**最小硬红线 Host 授权**（详见 [Skill + CLI 架构](skill-cli-system.md)）：

- **场景化紧凑 L0 + 零安装 `ramulus-env`：** 在 Ramulus 中启动的每个 Agent 均自动获得受控上限（默认 350 个估算 token，Companion 主会话为 700 个）的 L0 环境引导头（携带零 I/O 实时 `RamulusEnvContext` 工作区/仓库/资产事实，并按 `GuidanceScenario`：`default`、`spec`、`orchestration`、`browser`、`computer`、`companion` 精准定制），以及常驻 Host 私有会话目录（`<dataDir>/library/agents/<agentId>/...`）的 `ramulus-env` 系统索引 Skill——零修改用户主目录与代码仓，且顶层提示词开销恒为 `O(1)`。`ramulus-env` 与用户工作区 Library 的可选 `ramulus-skills` 路由器彻底隔离，绝不挤占用户技能描述预算或污染 `/` 斜杠命令列表。内置引擎（`@ramulus/engine`）始终通过 `load_skill` 按需渐进加载内置技能；不支持原生系统提示词追加的通用 ACP 执行器会在 `compaction_update` 后自动重新注入紧凑的压缩后提醒。
- **最小硬红线的 Host 唯一权威：** Skill 仅提供指引，加载 Skill 不授予任何权限。所有操作均经 `"$RAMULUS_CLI_BIN"` -> `@ramulus/client` -> Host HTTP/SSE API 执行，受会话绑定的 `Ramulus-Agent` 令牌约束，实时访问权限直接由 Agent 记录（`permissionMode`：`read-only` | `ask` | `auto` | `full`、`allowedPeerHostIds` 与可选 `scopeFence`：`spec`）派生。交互式工作区会话（`ask` / `auto` / `full`）在工作区范围内具备全能力，而 Host 严格守住真正的安全、隔离、治理与防失控红线（人类专属审批与控制面、Pinned Agent Mode、工作区/同仓家族可见性、`read-only` 只读拦截、显式领域围栏、零信任跨机白名单、Companion 隔离与递归单调衰减）。
- **暂不以 MCP 交付 Ramulus 自有能力：** Ramulus 自有能力暂不通过 MCP 分发；用户主动选择的外部 MCP 服务由工作区 Library 管理。

## 负责方

| 关注点 | 负责方 |
| --- | --- |
| 21 个外部 Agent 声明式注册表、自定义 ACP 工厂、官方 ACP Registry 客户端、安装来源检测与原生软件配方、适配器、协议客户端与进程管理 | [packages/agents](../../../packages/agents) |
| 内置直连 Agent Harness *（当前已从 Host 与全部产品表面断开，仅在仓库内保留）* | [packages/engine](../../../packages/engine) |
| Stdio 与 Streamable HTTP MCP 客户端池（供 Host MCP Health / MCP Router 及休眠的 `@ramulus/engine` 使用） | [packages/mcp-client](../../../packages/mcp-client) |
| 准入、授权、SecretVault 凭据保险库、多号隔离档案、统一 AuthSession、软件管理与持久化 | [apps/host](../../../apps/host) |
| 注册表、账号、登录会话、能力声明、条目、命令与事件的共享 schema | [packages/core](../../../packages/core) |
| 桌面 GUI 启动时的登录 Shell PATH 与环境继承 | [packages/host-service](../../../packages/host-service) |

## 已接入的 Agent 与入口

Ramulus 内置 **21 个外部 Agent 适配器**，并支持通过官方 ACP Registry 与自定义清单动态注册 **自定义 ACP Agent**。

> [!NOTE]
> **内置 Agent Harness（`@ramulus/engine` / `executor: "ramulus"`）：** 目前已在产品层面从 `apps/host`、Workbench 执行器选择器、Onboarding、设置 › Agents、设置 › 账号与供应商、Library 目标配置、CLI 与夹具中断开，不再在任何产品界面注册、展示或透出。`packages/engine` 代码与测试继续保留在仓库中以便未来按需重新接入，自定义 ACP 注册仍保留 `"ramulus"` ID 以防冲突。

| Agent | 执行器 id | 入口 | 协议 |
| --- | --- | --- | --- |
| Codex | `codex` | `codex app-server` | 基于 stdio 的 JSON-RPC（`initialize`、`thread/start`/`resume`/`fork`/`compact`、`turn/start`、`turn/interrupt`、审批、`account/login/*`） |
| Claude Code | `claude` | `claude --print --input-format stream-json --output-format stream-json --permission-prompts host` | stream-json，使用 `control_request`/`control_response` 与子 Agent 可见性 |
| OpenCode | `opencode` | `opencode acp` | ACP v1，通过 `@agentclientprotocol/sdk` |
| Gemini CLI | `gemini` | `gemini --acp` | ACP v1 |
| Pi | `pi` | `pi --mode rpc` | JSON-lines RPC（`prompt`、`steer`、`compact`、`fork`、`set_model`） |

Host 还通过声明式注册表与共享 ACP 适配器注册十六个内置外部 CLI，包括 Kiro、Kimi Code、CodeBuddy Code、Hermes Agent、GitHub Copilot CLI、Cline、Grok Build、Qoder、Goose、Oh My Pi、DeepSeek Harness、Devin、Antigravity、Kilo、Factory Droid 和 MiniMax Code。[CLI 入口列表](../../../packages/agents/README.zh-CN.md#其他-acp-agent)

此外，本机操作者（或具备 `admin` 能力的已配对设备）可通过「设置 › Agents」或 `ramulus agents custom-add` / `ramulus agents registry-install` 动态注册**自定义 ACP Agent**（支持本地二进制、`npx`、`uvx` 与无提示词 ACP `initialize` 实时握手验证），或一键浏览并接入官方 **ACP Registry**（`https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json`，二进制渠道默认强制 HTTPS 下载与 fail-closed SHA-256 校验）。内置集成会在 Registry 视图中直接关联，使用户继续享有一等认证探测、多号隔离档案与原生安装配方。

Host 分别刷新模型目录和读取单个模型的推理档位。客户端选中 OpenCode、Antigravity 或 DeepSeek Harness 的模型时，工作区所在的 Host 创建一个临时原生会话，激活该模型并读取它的档位。读取成功的结果可供客户端短时共用，并在刷新执行器时失效。

### 连接本机 Magpie 模型目录

在“设置 → Agent”中选择 Kilo、Factory Droid 或 MiniMax Code，再选择 Magpie。Host 从自己的回环接口读取 `/v1/models`，禁止跟随重定向。Host 按绑定为 `kilo acp`、`droid exec --output-format acp-daemon` 或 `mcode acp` 生成独立的原生配置。能列出模型仅代表目录可访问。Factory Droid 还需要 Factory 账号，可使用原生登录或选填 Factory API 密钥。Host 在 Vault 中保存该密钥，仅通过 `FACTORY_API_KEY` 传入。Kilo 可通过子进程环境接收单独的网关密钥。MiniMax 和 Droid 需使用无需网关密钥的本机服务。

升级时，已有的 `kilo`、`factory-droid` 或 `minimax-code` 自定义定义优先生效。核对账号和原生会话映射后，移除自定义定义即可恢复内置适配器。新建自定义条目可选用独立的 HOME 与 XDG 路径。上游未提供 SHA-256 的 ACP 二进制渠道不可用，另行声明的其他渠道独立处理。

权限、提问、计划、上下文压缩、多模态附件、原生会话与子 Agent 均使用各 Agent 的原生机制。[原生能力](native-capabilities.md)

## 原生全局优先：发现与软件生命周期

Ramulus 优先尊重并衔接本机已有的全局 CLI 与配置，而不是覆盖或架空它们：

1. **登录 Shell 环境继承。** 在 macOS 与 Linux 上，通过 GUI 启动的 Host 在启动阶段有界解析一次用户的登录 Shell `PATH` 与常见工具链目录（`resolveUserShellEnv`，带缓存且失败不阻塞启动），确保 Homebrew、nvm、volta、mise、fnm、cargo、uv 及 `~/.local/bin` 下的 CLI 开箱即被发现。
2. **安装来源识别（Provenance）。** 通过规范化符号链接、包管理器元数据与环境变量覆盖，识别每个已安装二进制的来源：`homebrew`、`package_manager`（`npm`/`pnpm`/`bun`/`yarn`/`uv`/`cargo`）、`native_self_managed`、`standalone_binary`、`ramulus_managed` 或 `custom_override`。
3. **原位安装、更新与平滑升级。** 默认采用各 Agent 官方全局渠道（`native_default`，如 Homebrew 或全局 npm）安装，同时保留 `ramulus_managed` 作为支持原子切换与版本回滚的可选托管策略。更新时严格沿原安装来源原位升级，避免产生双份二进制互相遮蔽。若 Agent 当前有运行中的对话，可通过 `whenIdle: true` 进入 `queued_until_idle`，待对话结束后自动执行升级。
4. **权限与实时流。** 软件管理操作（`check`、`install`、`update`、`rollback`、`uninstall`、`cancel` 以及批量 `checkAll`、`updateAll`）仅限本机回环的 `Ramulus-Host` 令牌或获得 `admin` 能力的远端设备授权调用。阶段进度与脱敏后的日志尾部通过瞬时 SSE `event: software` 实时推送，不污染持久化 SQLite 事件流。

## 账号、Host 凭据保险库、统一登录会话与多号隔离档案

1. **原生复用与本机 AI 服务发现。** 自动识别并复用本机已有的 CLI 登录态、配置文件、云端 IAM 环境与本机模型网关（仅限回环探测，单项预算 600 ms，覆盖 Magpie `127.0.0.1:3425/v1`、Ollama `127.0.0.1:11434/v1`、LM Studio `127.0.0.1:1234/v1`）。
2. **Host 加密凭据保险库（SecretVault）。** 用户添加的 API Key、自定义网关与 MCP 密钥仅保存在 Host 本机的 AES-256-GCM 密文文件 `<dataDir>/vault.enc`（`0o600`）中，主密钥按平台优先级使用 macOS 钥匙串、Linux Secret Service、外部主密钥环境变量或 `0600` 权限保护密钥文件（并通过 `vaultSecurityLevel` 透明展示）。所有密钥动态注册到脱敏器，绝不回传前端或写入快照、SQLite 与日志。
3. **四通道统一 AuthSession。** 所有登录通过统一状态机调度四条通道：原生协议 OAuth/设备码（Codex `account/login/start`、ACP `authenticate`）、无头 CLI 设备码、Host 保险库 API Key/自定义网关保存并绑定，以及严格白名单化的受控登录终端（Auth PTY，仅允许执行该 Agent 固定的登录子命令，绝不开放任意 Shell）。Auth PTY 会自动提取授权链接、设备码与回环端口以提供悬浮快捷操作，并为远端与移动端提供防 SSRF 的回环回调转发（`POST /api/auth-sessions/:id/callback-relay`，严格限制目标为本机检测到的 `127.0.0.1:<port>`）。
4. **按需开启的隔离多号档案。** 默认直接共享本机原生配置目录；当需要公司/个人多账号分离时，可按执行器默认、项目、工作区或单次对话绑定隔离档案（通过 `CODEX_HOME`、`CLAUDE_CONFIG_DIR`、`GEMINI_CLI_HOME` 等原生环境变量切换）：
   - **托管隔离目录**（Host 数据目录下 `0o700` 权限）：默认开启 `cloneBaseConfig: true`（“克隆基础设置与 MCP，仅隔离账号与会话”），复制非敏感配置、MCP 与 Skill，同时严格跳过令牌、凭据与历史会话，降低冷启动心智负担。
   - **挂载自有目录**：允许高级用户挂载已有外部配置目录；在 Ramulus 中移除该档案绝不删除磁盘上的任何文件。
5. **授权边界。** 登录会话、保险库写操作、档案管理与认证绑定仅限本机回环的 `Ramulus-Host` 令牌或获得 `admin` 能力的已配对设备调用。

## 适配器契约

```ts
interface AgentAdapter {
  id: string;                                   // 执行器 id，如 "codex"、"claude"
  probe(signal?: AbortSignal, env?: EnvRecord): Promise<Readiness>;
  capabilities(): AgentCapabilities;            // 见 native-capabilities.md
  start(opts: StartOptions): Promise<AgentSession>;
  resume(ref: NativeRef, opts: StartOptions): Promise<AgentSession>;
  fork?(ref: NativeRef, opts: StartOptions): Promise<AgentSession>;
  listNativeSessions?(cwd: string, opts?: { limit?: number }): Promise<NativeSessionSummary[]>;
  readNativeHistory?(ref: NativeRef): Promise<NativeHistoryTurn[]>;
  startProtocolLogin?(req: ProtocolLoginRequest): Promise<AgentProtocolLoginHandle>;
  switchAccount?(input: { accountId: string; workspaceAccountId?: string | null }): Promise<void>;
  logout?(provider?: string | null): Promise<void>;
}

interface AgentSession {
  ref: NativeRef;                               // { executor, nativeId }
  send(input: TurnInput): Promise<void>;
  cancel(): Promise<void>;
  compact?(): Promise<void>;
  answer(requestId: string, answer: PermissionAnswer | QuestionAnswer): Promise<void>;
  events(): AsyncIterable<AgentEvent>;
  close(): Promise<void>;
}
```

`AgentEvent` 涵盖文本与推理增量、工具调用的开始/更新/结束、子 Agent 生命周期（`subagent.started`/`updated`/`done`）、计划更新、权限请求、提问、Token 与上下文用量（`usage`）、轮次完成，以及类型化错误（`transport_lost`、`auth_required`、`model_unavailable`、`session_expired`）。schema 位于 `@ramulus/core` 中。

## 会话生命周期

1. **发现。** 在 PATH 中查找 CLI，读取其版本和原生登录状态，并报告 `ready`、`needs-login`、`not-installed`、`unsupported`、`error` 之一。登录状态由 Agent 报告，从不另行独立验证。
2. **启动或恢复。** 新 Agent 会启动一个原生会话。重新打开 Agent 时，按原生 id 恢复其原生会话。
3. **轮次。** Host 发送用户的输入；适配器将原生事件映射为 `AgentEvent`；Host 将其持久化，并通过 SSE 推送给客户端。
4. **请求。** 权限请求和阻塞式提问会让 Agent 进入等待状态。处理其他[原生提问](native-capabilities.md#提问)时，Agent 可以继续工作。
5. **取消。** 停止按钮发送 Agent 的原生中断，并清除排队的后续消息。如果 Agent 在 15 秒内未通过 `turn.done` 确认，Host 会关闭该会话并将轮次标记为 `unknown`。
6. **退出与断开。** 如果进程在轮次中途退出，Host 会将该轮标记为 `unknown`（`unknownTurn` 条目）。下次发送时，Host 按原生会话 ID 恢复。第一期保留该轮的未确认状态，供用户核对。
7. **Host 重启。** Host 会将原先运行中的轮次标记为 `unknown`，让未处理的原生请求失效，并在下次发送时恢复原生会话。已完成轮次中的消息提问仍可在原线程补答。仍在内存中排队的后续消息会被清除。
8. **关闭。** 可恢复的会话在空闲十分钟后关闭。Host 退出时关闭会话并终止所管理的进程组。

### 回合契约

当适配器发出 `turn.done` 或 `error` 事件时，当前回合结束：收到 `error` 会使回合失败，但 `transport_lost` 例外，它会将回合标记为 `unknown`，因为 Agent 可能已经执行了操作。在 `transport_lost`、`session_expired` 或 `protocol_error` 之后，Host 会释放该会话，并在下次发送时重新恢复。文本与推理流按 `key` 增量传输；Host 定期落盘并下发携带字段先前长度（`offset`）的瞬时增量，客户端仅在本地副本长度对齐时才应用该增量。

## 存储

对话保存在 Agent 的原生会话存储中。Host 的 SQLite 存储 Ramulus 一侧的内容：Agent 记录、其原生会话引用、推送给客户端的事件日志、权限和提问记录，以及命令回执。

关于命令回执的语义以及响应丢失时的回执恢复机制，请参阅 [Host README](../../../apps/host/README.zh-CN.md#命令与恢复语义)。

## 添加 Agent

使用 ACP 的 Agent 作为 ACP 适配器的配置添加（命令、参数、登录命令）。其他协议各自拥有一个实现 `AgentAdapter` 的适配器。每个适配器都有基于 fixture 的协议测试；针对真实 CLI 的实时检查需显式启用。
