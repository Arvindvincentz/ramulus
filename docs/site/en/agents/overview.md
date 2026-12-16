---
title: 21+ Built-in External Agents
description: Native low-intrusion integration with Codex, Claude Code, Antigravity, Pi, OpenCode, Gemini CLI, and 15 more ACP v1 coding agents.
section: agents
order: 1
---

# 21+ Built-in External Agents

[简体中文](../../zh-CN/agents/overview.md)

Ramulus treats external coding Agents as first-class citizens. Every adapter launches your installed CLI directly and speaks the structured wire protocol it already provides—preserving prompt caches, session history, native tool approvals, reasoning controls, and native slash commands.

## Built-in Adapter Matrix

| Executor ID | Agent | Wire Protocol | Command | Native Highlights |
| --- | --- | --- | --- | --- |
| `codex` | **Codex** | `app-server` JSON-RPC | `codex app-server` | Native permissions, thinking effort, fast tier, native hooks (6 events), web activity metadata, paged subagent transcript reads |
| `claude` | **Claude Code** | `stream-json` | `claude --print --input-format stream-json --output-format stream-json ...` | Long-lived process keeping prompt cache warm, native permission modes, model & effort, subagent streaming, per-Agent `--settings` hooks & MCP |
| `agy` | **Antigravity** | ACP v1 | `agy acp --disable-telemetry` | Native `_meta.antigravity.systemPrompt.append`, per-family thinking effort, native `fork`, async subagent transcript correlation |
| `pi` | **Pi** | RPC | `pi --mode rpc` | Per-model thinking levels, strict `--tools` read-only enforcement, incremental tool deltas, Streamable HTTP MCP registration |
| `opencode` | **OpenCode** | ACP v1 | `opencode acp` | Process-scoped `OPENCODE_CONFIG_CONTENT`, factored thinking effort + fast tier, native `fork`, inline subagents |
| `gemini` | **Gemini CLI** | ACP v1 | `gemini --acp` | Isolated Agent-owned Gemini home extension view for Skills & `AfterAgent` hooks, native ACP model switch |
| `grok` | **Grok Build** | ACP v1 | `grok agent --no-leader stdio` | Native `_meta.rules` instructions & skills, `_meta.reasoningEfforts`, `autoMode`/`yoloMode` |
| `copilot` | **GitHub Copilot CLI** | ACP v1 | `copilot --acp --stdio` | `allow_all` (`off`/`auto`/`on`) permission mapping, isolated model catalog discovery |
| `kiro` | **Kiro** | ACP v1 | `kiro-cli acp` | Isolated `KIRO_HOME` profiles, background effort pre-warming, `ask`/`auto`/`full` mapping |
| `kimi` | **Kimi Code** | ACP v1 | `kimi acp` | Isolated `KIMI_CODE_HOME` profiles, inline per-model effort discovery, Highspeed fast tier, native `fork` |
| `codebuddy` | **CodeBuddy** | ACP v1 | `codebuddy --acp` | Full 4-mode permission mapping (`read-only`/`ask`/`auto`/`full`), isolated `CODEBUDDY_CONFIG_DIR`, custom API gateway hydration |
| `hermes` | **Hermes Agent** | ACP v1 | `hermes acp` | Isolated `HERMES_HOME` profiles, session-level `thought_level`, native `fork`, clean detached-daemon reaping |
| `cline` | **Cline** | ACP v1 | `cline --acp` | `auto_approve` mapping, isolated model discovery, fast variant folding |
| `omp` | **Oh My Pi** | ACP v1 | `omp acp` | `--approval-mode` mapping, per-model effort pre-warming, native `fork` |
| `goose` | **Goose** | ACP v1 | `goose acp` | `approve`/`smart_approve`/`auto` mapping, isolated XDG discovery, inline effort sweep |
| `devin` | **Devin** | ACP v1 | `devin acp` | Parallel family effort & speed tier (`standard`/`fast`/`ultrafast`) derivation, `smart`/`bypass` modes |
| `qoder` | **Qoder** | ACP v1 | `qodercli --acp` | Isolated `--config-dir` discovery, per-model efforts, native `fork` |
| `deepseek-harness` | **DeepSeek Harness** | ACP v1 | `dsh --profile acp` | `DSH_PERMISSION_MODE` mapping, inline effort discovery, skill router support |
| `kilo` | **Kilo** | ACP v1 | `kilo acp` | Read-tool allowlist and native forks |
| `factory-droid` | **Factory Droid** | ACP v1 | `droid exec --output-format acp-daemon` | A Factory account is required even with Magpie |
| `minimax-code` | **MiniMax Code** | ACP v1 | `mcode acp` | Regional sign-in, steering and goal state when advertised |

To use the local Magpie catalog, select Magpie in the Agent's sign-in wizard or run `pnpm ramulus agents login <executor> --method magpie_gateway`. Kilo supports a gateway key. Factory Droid and MiniMax Code require a keyless gateway on the Host.

## Unified Controls Across Different Protocols

### Four-Mode Permission Mapping

Ramulus normalizes permissions into four clear modes in the composer and CLI (`read-only`, `ask`, `auto`, `full`) and maps each mode to the external Agent's native equivalent while independently enforcing `read-only` across every Host API, terminal, worktree, and delegation route.

### Orthogonal Thinking Effort & Fast Tier

Different Agents expose reasoning controls under incompatible names (`effort`, `thought_level`, `thinkingLevel`, `<model>-thinking`, `<model>-fast`, `speed`). Ramulus normalizes all of them into two clean composer controls:

- **Thinking Effort**: ordered scale `off → auto → minimal → low → medium → on → high → xhigh → max → ultra` (showing only values supported by the selected model).
- **Fast Tier**: dedicated toggle whenever a model offers a high-speed variant (for example Codex Fast, Anthropic Fast on OpenCode, Devin Fast/Ultrafast, or Kimi Highspeed).

### One Long-Lived Process per Session

Each active Agent conversation keeps one persistent CLI process inside its own Unix process group so multi-turn prompt caches and session-scoped approvals stay warm. When a session closes or the Host exits, Ramulus terminates the entire process group cleanly so orphaned sub-processes or pipes are never left behind.

## Software Lifecycle Management

Ramulus discovers external binaries in strict precedence order:

1. Explicit override `RAMULUS_AGENT_<ID>_BIN`
2. Host-managed sandboxed version (`ramulus_managed`)
3. System `PATH` and `~/.local/bin`

Installs default to each Agent's official global channel (**Native Global First** — Homebrew, global npm, or official installer), while upgrades follow the detected provenance so Ramulus never fights your package manager. Sandboxed managed binaries remain available when you want atomic version switching or rollback:

```sh
pnpm ramulus agents software
pnpm ramulus agents check
pnpm ramulus agents update claude
pnpm ramulus agents rollback codex <version>
```
