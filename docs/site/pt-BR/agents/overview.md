---
title: 21+ Agents Externos Integrados
description: Integração nativa e de baixa intrusão com Codex, Claude Code, Antigravity, Pi, OpenCode, Gemini CLI e mais 15 agentes de programação ACP v1.
section: agents
order: 1
---

# 21+ Agents Externos Integrados

[English](../../en/agents/overview.md)

O Ramulus trata Agents externos de programação como cidadãos de primeira classe. Cada adaptador executa diretamente a CLI instalada na sua máquina e fala o protocolo estruturado que ela já disponibiliza — preservando caches de prompt, histórico de sessão, aprovações nativas de ferramentas, controles de raciocínio e comandos `/` nativos.

## Matriz de Adaptadores Integrados

| ID do Executor | Agent | Protocolo de Transporte | Comando | Destaques Nativos |
| --- | --- | --- | --- | --- |
| `codex` | **Codex** | `app-server` JSON-RPC | `codex app-server` | Permissões nativas, esforço de raciocínio, camada rápida, hooks nativos (6 eventos), metadados de atividade web, leitura paginada de transcrições de subagentes |
| `claude` | **Claude Code** | `stream-json` | `claude --print --input-format stream-json --output-format stream-json ...` | Processo de longa duração mantendo o cache de prompt aquecido, modos nativos de permissão, modelo e esforço, streaming de subagentes, hooks e MCP por Agent via `--settings` |
| `agy` | **Antigravity** | ACP v1 | `agy acp --disable-telemetry` | `_meta.antigravity.systemPrompt.append` nativo, esforço de raciocínio por família, `fork` nativo, correlação assíncrona de transcrições de subagentes |
| `pi` | **Pi** | RPC | `pi --mode rpc` | Níveis de raciocínio por modelo, aplicação estrita de `--tools` somente leitura, deltas incrementais de ferramentas, registro MCP Streamable HTTP |
| `opencode` | **OpenCode** | ACP v1 | `opencode acp` | `OPENCODE_CONFIG_CONTENT` isolado por processo, esforço de raciocínio fatorado + camada rápida, `fork` nativo, subagentes inline |
| `gemini` | **Gemini CLI** | ACP v1 | `gemini --acp` | Visão isolada de extensões Gemini pertencente ao Agent para Skills e hooks `AfterAgent`, troca nativa de modelo via ACP |
| `grok` | **Grok Build** | ACP v1 | `grok agent --no-leader stdio` | Instruções e Skills nativas em `_meta.rules`, `_meta.reasoningEfforts`, `autoMode`/`yoloMode` |
| `copilot` | **GitHub Copilot CLI** | ACP v1 | `copilot --acp --stdio` | Mapeamento de permissões `allow_all` (`off`/`auto`/`on`), descoberta isolada de catálogo de modelos |
| `kiro` | **Kiro** | ACP v1 | `kiro-cli acp` | Perfis `KIRO_HOME` isolados, pré-aquecimento de esforço em segundo plano, mapeamento `ask`/`auto`/`full` |
| `kimi` | **Kimi Code** | ACP v1 | `kimi acp` | Perfis `KIMI_CODE_HOME` isolados, descoberta inline de esforço por modelo, camada rápida Highspeed, `fork` nativo |
| `codebuddy` | **CodeBuddy** | ACP v1 | `codebuddy --acp` | Mapeamento completo dos 4 modos de permissão (`read-only`/`ask`/`auto`/`full`), `CODEBUDDY_CONFIG_DIR` isolado, hidratação de gateway de API personalizado |
| `hermes` | **Hermes Agent** | ACP v1 | `hermes acp` | Perfis `HERMES_HOME` isolados, `thought_level` em nível de sessão, `fork` nativo, limpeza segura de daemons desacoplados |
| `cline` | **Cline** | ACP v1 | `cline --acp` | Mapeamento `auto_approve`, descoberta isolada de modelos, agrupamento de variantes rápidas |
| `omp` | **Oh My Pi** | ACP v1 | `omp acp` | Mapeamento `--approval-mode`, pré-aquecimento de esforço por modelo, `fork` nativo |
| `goose` | **Goose** | ACP v1 | `goose acp` | Mapeamento `approve`/`smart_approve`/`auto`, descoberta XDG isolada, varredura inline de esforço |
| `devin` | **Devin** | ACP v1 | `devin acp` | Derivação paralela de esforço por família e camada de velocidade (`standard`/`fast`/`ultrafast`), modos `smart`/`bypass` |
| `qoder` | **Qoder** | ACP v1 | `qodercli --acp` | Descoberta isolada por `--config-dir`, esforços por modelo, `fork` nativo |
| `deepseek-harness` | **DeepSeek Harness** | ACP v1 | `dsh --profile acp` | Mapeamento `DSH_PERMISSION_MODE`, descoberta inline de esforço, suporte ao roteador de Skills |
| `kilo` | **Kilo** | ACP v1 | `kilo acp` | Lista de ferramentas de leitura permitidas e bifurcação nativa |
| `factory-droid` | **Factory Droid** | ACP v1 | `droid exec --output-format acp-daemon` | Uma conta Factory é necessária mesmo com Magpie |
| `minimax-code` | **MiniMax Code** | ACP v1 | `mcode acp` | Login regional, orientação durante o turno e estado da meta quando disponíveis |

Para usar o catálogo local do Magpie, selecione Magpie no assistente de login ou execute `pnpm ramulus agents login <executor> --method magpie_gateway`. O Kilo aceita uma chave de gateway. O Factory Droid e o MiniMax Code exigem um gateway local sem chave no Host.

## Controles Unificados entre Diferentes Protocolos

### Mapeamento de Permissões em Quatro Modos

O Ramulus padroniza as permissões em quatro modos claros no compositor e na CLI (`read-only`, `ask`, `auto`, `full`) e mapeia cada modo ao equivalente nativo do Agent externo, enquanto impõe `read-only` de forma independente em todas as APIs do Host, terminais, Worktrees e rotas de delegação.

### Esforço de Raciocínio e Camada Rápida Ortogonais

Agents diferentes expõem controles de raciocínio sob nomes incompatíveis (`effort`, `thought_level`, `thinkingLevel`, `<model>-thinking`, `<model>-fast`, `speed`). O Ramulus normaliza todos eles em dois controles limpos no compositor:

- **Thinking Effort (Esforço de Raciocínio)**: escala ordenada `off → auto → minimal → low → medium → on → high → xhigh → max → ultra` (exibindo apenas os valores suportados pelo modelo selecionado).
- **Fast Tier (Camada Rápida)**: alternância dedicada sempre que um modelo oferece uma variante de alta velocidade (por exemplo Codex Fast, Anthropic Fast no OpenCode, Devin Fast/Ultrafast ou Kimi Highspeed).

### Um Processo de Longa Duração por Sessão

Cada conversa ativa de Agent mantém um processo de CLI persistente dentro do seu próprio grupo de processos Unix, garantindo que os caches de prompt entre turnos e as aprovações da sessão permaneçam aquecidos. Quando uma sessão é encerrada ou o Host finaliza, o Ramulus encerra todo o grupo de processos de forma limpa para nunca deixar subprocessos ou pipes órfãos.

## Gerenciamento de Ciclo de Vida de Software

O Ramulus descobre binários externos em ordem estrita de precedência:

1. Sobrescrita explícita `RAMULUS_AGENT_<ID>_BIN`
2. Versão isolada gerenciada pelo Host (`ramulus_managed`)
3. `PATH` do sistema e `~/.local/bin`

As instalações usam por padrão o canal global oficial de cada Agent (**Native Global First** — Homebrew, npm global ou instalador oficial), enquanto as atualizações respeitam a procedência detectada para que o Ramulus nunca entre em conflito com o seu gerenciador de pacotes. Binários gerenciados em sandbox continuam disponíveis quando você precisa de troca atômica de versão ou rollback:

```sh
pnpm ramulus agents software
pnpm ramulus agents check
pnpm ramulus agents update claude
pnpm ramulus agents rollback codex <version>
```
