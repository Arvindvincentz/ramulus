---
title: Al menos 21 Agents externos integrados
description: Integración nativa y de baja intrusión con Codex, Claude Code, Antigravity, Pi, OpenCode, Gemini CLI y otros 15 Agents de programación ACP v1.
section: agents
order: 1
---

# Al menos 21 Agents externos integrados

[English](../../en/agents/overview.md)

Ramulus trata a los Agents externos de programación como ciudadanos de primera clase. Cada adaptador ejecuta directamente el CLI instalado y se comunica mediante el protocolo estructurado que este ya ofrece, conservando las cachés de prompts, el historial de sesiones, las aprobaciones nativas de herramientas, los controles de razonamiento y los comandos de barra nativos.

## Matriz de adaptadores integrados

| ID del ejecutor | Agent | Protocolo de transporte | Comando | Aspectos nativos destacados |
| --- | --- | --- | --- | --- |
| `codex` | **Codex** | `app-server` JSON-RPC | `codex app-server` | Permisos nativos, esfuerzo de razonamiento, Fast tier, hooks nativos (6 eventos), metadatos de actividad web, lectura paginada de transcripciones de subagentes |
| `claude` | **Claude Code** | `stream-json` | `claude --print --input-format stream-json --output-format stream-json ...` | Proceso persistente que mantiene activa la caché de prompts, modos de permiso nativos, modelo y esfuerzo, streaming de subagentes, hooks `--settings` y MCP por Agent |
| `agy` | **Antigravity** | ACP v1 | `agy acp --disable-telemetry` | `_meta.antigravity.systemPrompt.append` nativo, esfuerzo de razonamiento por familia, `fork` nativo, correlación asíncrona de transcripciones de subagentes |
| `pi` | **Pi** | RPC | `pi --mode rpc` | Niveles de razonamiento por modelo, modo de solo lectura estricto mediante `--tools`, deltas incrementales de herramientas, registro MCP por Streamable HTTP |
| `opencode` | **OpenCode** | ACP v1 | `opencode acp` | `OPENCODE_CONFIG_CONTENT` con alcance de proceso, esfuerzo de razonamiento + Fast tier separados, `fork` nativo, subagentes en línea |
| `gemini` | **Gemini CLI** | ACP v1 | `gemini --acp` | Vista aislada del directorio Gemini propia del Agent para Skills y hooks `AfterAgent`, cambio nativo de modelo ACP |
| `grok` | **Grok Build** | ACP v1 | `grok agent --no-leader stdio` | Instrucciones y Skills nativas mediante `_meta.rules`, `_meta.reasoningEfforts`, `autoMode`/`yoloMode` |
| `copilot` | **GitHub Copilot CLI** | ACP v1 | `copilot --acp --stdio` | Mapeo de permisos `allow_all` (`off`/`auto`/`on`), descubrimiento aislado del catálogo de modelos |
| `kiro` | **Kiro** | ACP v1 | `kiro-cli acp` | Perfiles `KIRO_HOME` aislados, precarga en segundo plano del esfuerzo de razonamiento, mapeo `ask`/`auto`/`full` |
| `kimi` | **Kimi Code** | ACP v1 | `kimi acp` | Perfiles `KIMI_CODE_HOME` aislados, detección en línea de esfuerzo por modelo, Fast tier Highspeed, `fork` nativo |
| `codebuddy` | **CodeBuddy** | ACP v1 | `codebuddy --acp` | Mapeo completo de 4 modos de permisos (`read-only`/`ask`/`auto`/`full`), `CODEBUDDY_CONFIG_DIR` aislado, hidratación de pasarelas API personalizadas |
| `hermes` | **Hermes Agent** | ACP v1 | `hermes acp` | Perfiles `HERMES_HOME` aislados, `thought_level` a nivel de sesión, `fork` nativo, cierre limpio de demonios desacoplados |
| `cline` | **Cline** | ACP v1 | `cline --acp` | Mapeo `auto_approve`, descubrimiento aislado de modelos, agrupación de variantes rápidas |
| `omp` | **Oh My Pi** | ACP v1 | `omp acp` | Mapeo `--approval-mode`, precarga de esfuerzo por modelo, `fork` nativo |
| `goose` | **Goose** | ACP v1 | `goose acp` | Mapeo `approve`/`smart_approve`/`auto`, descubrimiento XDG aislado, barrido en línea de esfuerzo |
| `devin` | **Devin** | ACP v1 | `devin acp` | Derivación en paralelo de esfuerzo y nivel de velocidad por familia (`standard`/`fast`/`ultrafast`), modos `smart`/`bypass` |
| `qoder` | **Qoder** | ACP v1 | `qodercli --acp` | Descubrimiento aislado con `--config-dir`, esfuerzo por modelo, `fork` nativo |
| `deepseek-harness` | **DeepSeek Harness** | ACP v1 | `dsh --profile acp` | Mapeo `DSH_PERMISSION_MODE`, detección en línea de esfuerzo, soporte para enrutador de Skills |
| `kilo` | **Kilo** | ACP v1 | `kilo acp` | Lista de herramientas de lectura y bifurcación nativa |
| `factory-droid` | **Factory Droid** | ACP v1 | `droid exec --output-format acp-daemon` | Requiere una cuenta de Factory incluso con Magpie |
| `minimax-code` | **MiniMax Code** | ACP v1 | `mcode acp` | Acceso por región, indicaciones durante el turno y estado del objetivo si están disponibles |

Para usar el catálogo local de Magpie, elige Magpie en el asistente de acceso o ejecuta `pnpm ramulus agents login <executor> --method magpie_gateway`. Kilo admite una clave de pasarela. Factory Droid y MiniMax Code requieren una pasarela local sin clave en el Host.

## Controles unificados entre distintos protocolos

### Mapeo de permisos en cuatro modos

Ramulus normaliza los permisos en cuatro modos claros en el compositor y el CLI (`read-only`, `ask`, `auto`, `full`) y traduce cada modo al equivalente nativo del Agent externo, mientras aplica `read-only` de forma independiente en todas las APIs del Host, terminales, Worktrees y rutas de delegación.

### Esfuerzo de razonamiento y Fast tier ortogonales

Cada Agent expone los controles de razonamiento con nombres incompatibles (`effort`, `thought_level`, `thinkingLevel`, `<model>-thinking`, `<model>-fast`, `speed`). Ramulus los normaliza en dos controles claros en el compositor:

- **Thinking Effort**: escala ordenada `off → auto → minimal → low → medium → on → high → xhigh → max → ultra` (mostrando solo los valores compatibles con el modelo seleccionado).
- **Fast Tier**: interruptor dedicado siempre que un modelo ofrece una variante de alta velocidad (por ejemplo, Codex Fast, Anthropic Fast en OpenCode, Devin Fast/Ultrafast o Kimi Highspeed).

### Un proceso persistente por sesión

Cada conversación activa de Agent mantiene un proceso CLI persistente dentro de su propio grupo de procesos Unix, de modo que las cachés de prompts multiturno y las aprobaciones de sesión sigan calientes. Cuando una sesión se cierra o el Host finaliza, Ramulus termina limpiamente todo el grupo de procesos para que nunca queden subprocesos huérfanos ni tuberías abiertas.

## Gestión del ciclo de vida del software

Ramulus localiza binarios externos siguiendo un orden estricto de precedencia:

1. Anulación explícita `RAMULUS_AGENT_<ID>_BIN`
2. Versión aislada gestionada por el Host (`ramulus_managed`)
3. `PATH` del sistema y `~/.local/bin`

Las instalaciones utilizan por defecto el canal global oficial de cada Agent (**Native Global First** — Homebrew, npm global o instalador oficial), y las actualizaciones respetan el origen detectado para que Ramulus nunca compita con tu gestor de paquetes. Los binarios aislados gestionados siguen disponibles cuando necesitas cambios atómicos de versión o reversión:

```sh
pnpm ramulus agents software
pnpm ramulus agents check
pnpm ramulus agents update claude
pnpm ramulus agents rollback codex <version>
```
