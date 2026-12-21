# @ramulus/engine

[English](README.md)

内置直连 Provider 的 Agent 执行器（`id: "ramulus"`）。

> [!NOTE]
> **产品状态：当前已断开（仓库内保留）。** 内置 Agent Harness（`@ramulus/engine`）目前已在产品层面从 `apps/host` 及全部交互表面（Workbench、Onboarding、设置、账号与凭据、Library、CLI 与测试夹具）彻底断开，不对外展示或透出。Ramulus 当前专注于原生外部 Agent CLI 与自定义 ACP Agent（`@ramulus/agents`）。本包代码与单元测试继续完整保留在仓库中，以便未来按需重新接入。

实现共享的 `AgentAdapter` / `AgentSession` 契约，零外部 CLI 依赖。接入后在 Host 内部运行，使用从 Host `SecretVault` 解析的凭据（遵循按 Workspace/Project/Agent 优先级的 `authBindingOverride`）或本地网关（如 Magpie、Ollama、LM Studio）；本包本身不拥有授权决策权。

保留的 `ask_user` 工具支持逐题和整组跳过。跳过整组时返回非错误的工具结果。取消回合仍沿用原有中断流程。

提供 Host 采纳快照时，只有启用 `ramulus-genui` 才会提示使用可视化并公布 `create_genui` 工具。未传快照的独立调用保持原有默认行为。

## 能力

- **双模式助手、渐进式 Skill、Hook 与多模态附件（`src/index.ts`、`src/hooks.ts`）**：自动识别 `"coding"`（Git 仓库，自动加载有界的 `AGENTS.md`）与 `"general"`（日常知识工作），或遵循显式传入的 `StartOptions.assistantMode`。支持 `imageInput: true`、`fileAttachment: true`、`questions: true`（`ask_user`）、`nativeSubagents: true`（带只读隔离与用量汇总的并行 `spawn_subagent`），以及 `skillInjectionMode: "builtin"`（始终注入来自 `library.instructions` 的精简 L0 环境引导，并配合渐进式披露的 `load_skill` + `references/*.md`；其中 `source === "builtin"` 的 Ramulus 内置 Skill 始终保持在每项一行的紧凑 `load_skill` 目录中，绝不整段内联塞入系统提示词，而用户 Library Skill 沿用小体量内联、大体量渐进加载策略）。执行经操作者批准的 Workspace Library Hook（`session-start`、`on-prompt`、`before-tool`、`after-tool`、`turn-end`）。在 JSONL 中持久化轻量的媒体路径引用，并在调用 Provider 时按需水合近期媒体。
- **Provider 适配（`src/providers.ts`）**：带空闲停滞超时、瞬态错误重试退避与预估美元成本统计的流式 SSE 客户端，支持：
  - **Anthropic Messages API**：提示词缓存（`cache_control: ephemeral`）、扩展思考（`effort` -> `thinking.budget_tokens`，保留 `signature` 回放）、原生 PDF `document` 块、工具结果图片以及角色交替合并。
  - **OpenAI 与 OpenAI 兼容网关**：`/v1/chat/completions`、`/v1/models`、`/v1/images/generations`、推理深度发现、为非 OpenAI 推理网关保留 `reasoning_content`、`stream_options` 回退，以及工具图片跟进片段。
  - **Google Gemini**：`streamGenerateContent`（支持多工具 `functionResponse` 批处理）、`thoughtSignature` 保留、JSON Schema 清洗、`thinkingConfig`、`finishReason` 处理、缓存 token 计费、原生 PDF `inlineData` 以及 Imagen 图像生成。
- **内置工具与容错 MCP（`src/tools.ts`、`src/web-tools.ts`、`src/python-tool.ts`、`@ramulus/mcp-client`）**：
  - 符号链接安全且限定在 Workspace 边界内的 `read_file`（含二进制检测与截断页脚）、`read_image`、`read_attachment_section`、`write_file`、`edit_file`（含歧义检测、`replace_all` 与原子多处 `edits` 的安全替换）、`delete_file`、`move_file`、`list_files`、`glob_files`、支持正则/glob/上下文行的 `grep_search`、流式且带进程组回收的 `run_command` 与基于托管 `uv` 的 `run_python`、级联 `web_search`（Tavily / Brave / Exa / SearXNG / DuckDuckGo 回退）、SSRF 加固的 `fetch_url`、`generate_image`、`ask_user`、`update_plan`、`spawn_subagent` 与 `load_skill`。
  - Shell 与 Python 工具在 Host 排空排队输出时会暂停输出管道。恢复已压缩对话或分叉其当前上下文时会直接定位到保留的消息处；选择历史回合时则读取完整记录。读取器与原子重写均按批次处理 JSONL。
  - 对于尚未存储字节偏移量的大型压缩归档，首次恢复时会重建偏移量；一个带校验和的小型 `.jsonl.resume` 文件使新的 Engine 进程在同一文件修订版本上可直接复用该偏移量。当索引缺失、损坏或不可写时，会自动回退到 JSONL 回放。
  - Workspace 文本搜索流式读取 ripgrep 匹配与上下文行，在达到结果上限后的第一条匹配处立即停止；在未安装 ripgrep 的系统上由内置目录遍历器接管。
  - 连续的只读/隔离工具调用与同级子代理以有界并发并行执行，变更类与交互类工具则有序串行执行。细粒度的作用域会话授权（`computePermissionGrant`）与结构化 `ApprovalRiskView` 共同治理 `ask`/`auto`/`full` 模式。
  - 并行容错的 MCP 服务器启动（`Promise.allSettled`）、服务器指令注入、`mcp_list_resources` / `mcp_read_resource`、多模态 MCP 图片内容提取、有界文本输出以及透明单次重连重试。
- **OS 执行沙箱（`src/sandbox.ts`）**：敏感宿主路径防护（`~/.ssh`、`~/.aws`、`~/.gnupg`、`~/.kube`、`~/.docker`、`~/.config/gh`、`~/.config/gcloud`、`~/.npmrc`、`~/.netrc`、`~/.git-credentials`、浏览器配置/Cookie、`<RAMULUS_HOME>/host/vault*`、`<RAMULUS_HOME>/host/token`）、规范化符号链接路径围栏、广泛的密钥环境变量剥离（同时保留作用域限定的 `RAMULUS_AGENT_TOKEN`）、可选网络隔离（`(deny network*)` / `--unshare-net`，无额外依赖包的 `run_python` 默认开启）、如实的沙箱状态与警告上报，以及默认拒绝的 `RAMULUS_ENGINE_REQUIRE_SANDBOX=1` 支持。
- **容错会话持久化（`src/session-store.ts`）**：崩溃容错的 JSONL 会话存储，支持按回合的 `turnIndex` 锚点、保留文件头的原子 `rewrite`、工具调用历史清洗（确保取消/中止后绝不残留悬空 `tool_use`）、边界安全的非破坏性 `compaction` 记录（及自动上下文窗口压缩）、无损回合级 `fork`（`fromTurnIndex` / `fromNativeTurnId`）、基于有界头尾读取与 `(mtimeMs, size)` LRU 缓存的 `listNativeSessions` / `scanAll` / `scanEngineSessions`，以及有界流式 `readNativeHistory` / `readNativeHistoryPage`。读取首页时会构建有界内存回合偏移索引，后续分页在同一文件修订版本上可直接 seek 定位；文件被重写或追加后会在下次读取时自动重建索引。

- 入口：`src/index.ts`
- Workspace 依赖：`@ramulus/core`、`@ramulus/mcp-client`

[源码组织](../../docs/zh-CN/architecture/source-organization.md) · [分层架构](../../docs/zh-CN/architecture/layering.md)
