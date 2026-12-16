---
title: 21+ 内置外部 Agent
description: 原生、低侵入接入 Codex、Claude Code、Antigravity、Pi、OpenCode、Gemini CLI 以及另外 15 个 ACP v1 编程 Agent。
section: agents
order: 1
---

# 21+ 内置外部 Agent

[English](../../en/agents/overview.md)

Ramulus 将外部编程 Agent 视为一等公民。每个适配器都会直接启动你本机安装的 CLI，并通过其自带的结构化协议通信——完整保留原生提示词缓存、会话历史、权限审批、思考深度控制与原生斜杠命令。

## 内置适配器矩阵

| 执行器 ID | Agent | 通信协议 | 启动命令 | 原生能力亮点 |
| --- | --- | --- | --- | --- |
| `codex` | **Codex** | `app-server` JSON-RPC | `codex app-server` | 原生权限审批、思考深度与 Fast 档、6 类原生 Hook、Web 检索元数据、子 Agent 分页读取 |
| `claude` | **Claude Code** | `stream-json` | `claude --print --input-format stream-json --output-format stream-json ...` | 单会话常驻进程保持 Prompt Cache 温热、原生权限模式、模型与 Effort、子 Agent 流式输出、独立 `--settings` Hook 与 MCP |
| `agy` | **Antigravity** | ACP v1 | `agy acp --disable-telemetry` | 原生 `_meta.antigravity.systemPrompt.append`、分模型家族思考深度、原生 `fork`、异步子 Agent 转录追踪 |
| `pi` | **Pi** | RPC | `pi --mode rpc` | 精确每模型思考档位、`--tools` 严格只读隔离、增量工具输出、Streamable HTTP MCP 注册 |
| `opencode` | **OpenCode** | ACP v1 | `opencode acp` | 进程级 `OPENCODE_CONFIG_CONTENT`、思考深度 + Fast 档解耦、原生 `fork`、内联子 Agent |
| `gemini` | **Gemini CLI** | ACP v1 | `gemini --acp` | 独立 Agent 私有 Gemini 扩展目录承载 Skills 与 `AfterAgent` Hook、原生 ACP 模型切换 |
| `grok` | **Grok Build** | ACP v1 | `grok agent --no-leader stdio` | 原生 `_meta.rules` 指令与技能注入、`_meta.reasoningEfforts`、`autoMode`/`yoloMode` |
| `copilot` | **GitHub Copilot CLI** | ACP v1 | `copilot --acp --stdio` | `allow_all`（`off`/`auto`/`on`）权限映射、隔离目录模型发现 |
| `kiro` | **Kiro** | ACP v1 | `kiro-cli acp` | 独立 `KIRO_HOME` 多配置档隔离、后台 Effort 预热、`ask`/`auto`/`full` 映射 |
| `kimi` | **Kimi Code** | ACP v1 | `kimi acp` | 独立 `KIMI_CODE_HOME` 配置档、同会话模型 Effort 探测、Highspeed 极速档、原生 `fork` |
| `codebuddy` | **CodeBuddy** | ACP v1 | `codebuddy --acp` | 完整 4 档权限映射（`read-only`/`ask`/`auto`/`full`）、`CODEBUDDY_CONFIG_DIR` 隔离、自定义网关 API Key 内存注入 |
| `hermes` | **Hermes Agent** | ACP v1 | `hermes acp` | 独立 `HERMES_HOME` 配置档、会话级 `thought_level`、原生 `fork`、后台守护进程干净回收 |
| `cline` | **Cline** | ACP v1 | `cline --acp` | `auto_approve` 映射、隔离模型发现、Fast 变体折叠 |
| `omp` | **Oh My Pi** | ACP v1 | `omp acp` | `--approval-mode` 映射、模型 Effort 预热、原生 `fork` |
| `goose` | **Goose** | ACP v1 | `goose acp` | `approve`/`smart_approve`/`auto` 映射、隔离 XDG 探测、在线 Effort 扫描 |
| `devin` | **Devin** | ACP v1 | `devin acp` | 并行推导家族 Effort 与速度档（`standard`/`fast`/`ultrafast`）、`smart`/`bypass` 模式 |
| `qoder` | **Qoder** | ACP v1 | `qodercli --acp` | 隔离 `--config-dir` 探测、模型 Effort 支持、原生 `fork` |
| `deepseek-harness` | **DeepSeek Harness** | ACP v1 | `dsh --profile acp` | `DSH_PERMISSION_MODE` 映射、在线 Effort 探测、Skill 路由支持 |
| `kilo` | **Kilo** | ACP v1 | `kilo acp` | 只读工具白名单与原生分叉 |
| `factory-droid` | **Factory Droid** | ACP v1 | `droid exec --output-format acp-daemon` | 使用 Magpie 时仍需 Factory 账号 |
| `minimax-code` | **MiniMax Code** | ACP v1 | `mcode acp` | 分区登录，按运行时声明提供本轮引导与目标状态 |

要使用本机 Magpie 模型目录，可在 Agent 登录向导中选择 Magpie，或运行 `pnpm ramulus agents login <executor> --method magpie_gateway`。Kilo 支持网关密钥。使用 Factory Droid 或 MiniMax Code 时，请在 Host 上选用免密钥的本地网关。

## 跨协议的统一交互控制

### 四档权限模式映射

Ramulus 在输入框和 CLI 中将权限统一为四个清晰档位：`read-only`（只读）、`ask`（每次询问）、`auto`（自动）与 `full`（完全权限）。系统会将所选档位精准映射到各个外部 Agent 的原生权限参数，并在 Host 层对 `read-only` 模式做硬性兜底拦截（禁止任何写 API、终端、Worktree 变更与子 Agent 创建）。

### 正交的思考深度（Thinking Effort）与极速档（Fast Tier）

不同 Agent 对思考强度和速度档位的命名各异（如 `effort`、`thought_level`、`<model>-thinking`、`<model>-fast`、`speed` 等）。Ramulus 将它们归一为两个正交控件：

- **思考深度**：统一按升序排列 `off → auto → minimal → low → medium → on → high → xhigh → max → ultra`，只展示当前模型真实支持的选项。
- **Fast 极速档**：当所选模型存在高速变体（如 Codex Fast、OpenCode Anthropic Fast、Devin Fast/Ultrafast、Kimi Highspeed）时自动折合为独立开关，避免模型列表冗长。

### 单会话常驻进程与进程组回收

每个活跃 Agent 对话维持一个独立常驻 CLI 进程并归属单独 Unix 进程组，从而在多轮交互中保留 Prompt Cache 与会话级授权。关闭会话或退出 Host 时，Ramulus 会按进程组完整清理子进程与管道，避免僵尸进程残留。

## 软件生命周期管理（Native Global First）

可执行文件按严格优先级解析：

1. 显式环境变量覆盖 `RAMULUS_AGENT_<ID>_BIN`
2. Host 受管沙箱版本（`ramulus_managed`）
3. 系统 `PATH` 与 `~/.local/bin`

安装默认优先走各 Agent 官方全局渠道（Homebrew / 全局 npm / 官方安装器），升级沿检测到的来源原地执行，不与你的包管理器冲突；若需要原子切换或版本回滚，也可使用 Host 受管版本：

```sh
pnpm ramulus agents software
pnpm ramulus agents check
pnpm ramulus agents update claude
pnpm ramulus agents rollback codex <version>
```
