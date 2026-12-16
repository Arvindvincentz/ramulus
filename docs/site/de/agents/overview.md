---
title: 21+ integrierte externe Agents
description: Native, minimalinvasive Integration für Codex, Claude Code, Antigravity, Pi, OpenCode, Gemini CLI und 15 weitere ACP-v1-Coding-Agents.
section: agents
order: 1
---

# 21+ integrierte externe Agents

[English](../../en/agents/overview.md)

Ramulus behandelt externe Coding-Agents als erstklassige Integrationen. Jeder Adapter startet Ihre installierte CLI direkt und spricht das strukturierte Protokoll, das sie bereits mitbringt – Prompt-Caches, Sitzungsverläufe, native Tool-Freigaben, Reasoning-Steuerungen und native Slash-Befehle bleiben vollständig erhalten.

## Matrix der integrierten Adapter

| Executor-ID | Agent | Protokoll | Befehl | Native Besonderheiten |
| --- | --- | --- | --- | --- |
| `codex` | **Codex** | `app-server` JSON-RPC | `codex app-server` | Native Berechtigungen, Thinking Effort, Fast Tier, native Hooks (6 Ereignisse), Web-Aktivitätsmetadaten, paginiertes Auslesen von Subagent-Transkripten |
| `claude` | **Claude Code** | `stream-json` | `claude --print --input-format stream-json --output-format stream-json ...` | Langlebiger Prozess für warme Prompt-Caches, native Berechtigungsmodi, Modell & Effort, Subagent-Streaming, Agent-spezifische `--settings`-Hooks & MCP |
| `agy` | **Antigravity** | ACP v1 | `agy acp --disable-telemetry` | Natives `_meta.antigravity.systemPrompt.append`, Thinking Effort pro Modellfamilie, natives `fork`, asynchrone Korrelation von Subagent-Transkripten |
| `pi` | **Pi** | RPC | `pi --mode rpc` | Denktiefen pro Modell, strikte Read-only-Durchsetzung via `--tools`, inkrementelle Tool-Deltas, Streamable-HTTP-MCP-Registrierung |
| `opencode` | **OpenCode** | ACP v1 | `opencode acp` | Prozessgebundenes `OPENCODE_CONFIG_CONTENT`, getrenntes Thinking Effort + Fast Tier, natives `fork`, Inline-Subagents |
| `gemini` | **Gemini CLI** | ACP v1 | `gemini --acp` | Isolierte, Agent-eigene Gemini-Home-Erweiterungsansicht für Skills & `AfterAgent`-Hooks, nativer ACP-Modellwechsel |
| `grok` | **Grok Build** | ACP v1 | `grok agent --no-leader stdio` | Native `_meta.rules`-Anweisungen & Skills, `_meta.reasoningEfforts`, `autoMode`/`yoloMode` |
| `copilot` | **GitHub Copilot CLI** | ACP v1 | `copilot --acp --stdio` | `allow_all`-Berechtigungsabbildung (`off`/`auto`/`on`), isolierte Modellkatalog-Erkennung |
| `kiro` | **Kiro** | ACP v1 | `kiro-cli acp` | Isolierte `KIRO_HOME`-Profile, Hintergrund-Vorwärmung der Effort-Stufen, `ask`/`auto`/`full`-Abbildung |
| `kimi` | **Kimi Code** | ACP v1 | `kimi acp` | Isolierte `KIMI_CODE_HOME`-Profile, Inline-Erkennung der Effort-Stufen pro Modell, Highspeed Fast Tier, natives `fork` |
| `codebuddy` | **CodeBuddy** | ACP v1 | `codebuddy --acp` | Vollständige 4-Modi-Berechtigungsabbildung (`read-only`/`ask`/`auto`/`full`), isoliertes `CODEBUDDY_CONFIG_DIR`, Anbindung eigener API-Gateways |
| `hermes` | **Hermes Agent** | ACP v1 | `hermes acp` | Isolierte `HERMES_HOME`-Profile, sitzungsweites `thought_level`, natives `fork`, sauberes Beenden abgekoppelter Daemons |
| `cline` | **Cline** | ACP v1 | `cline --acp` | `auto_approve`-Abbildung, isolierte Modellerkennung, Zusammenfassung schneller Varianten |
| `omp` | **Oh My Pi** | ACP v1 | `omp acp` | `--approval-mode`-Abbildung, Vorwärmung der Effort-Stufen pro Modell, natives `fork` |
| `goose` | **Goose** | ACP v1 | `goose acp` | `approve`/`smart_approve`/`auto`-Abbildung, isolierte XDG-Erkennung, Inline-Abfrage der Effort-Stufen |
| `devin` | **Devin** | ACP v1 | `devin acp` | Parallele Ableitung von Effort und Geschwindigkeitsstufe (`standard`/`fast`/`ultrafast`) pro Familie, `smart`/`bypass`-Modi |
| `qoder` | **Qoder** | ACP v1 | `qodercli --acp` | Isolierte `--config-dir`-Erkennung, Effort-Stufen pro Modell, natives `fork` |
| `deepseek-harness` | **DeepSeek Harness** | ACP v1 | `dsh --profile acp` | `DSH_PERMISSION_MODE`-Abbildung, Inline-Erkennung der Effort-Stufen, Skill-Router-Unterstützung |
| `kilo` | **Kilo** | ACP v1 | `kilo acp` | Lesewerkzeuge per Positivliste und native Verzweigungen |
| `factory-droid` | **Factory Droid** | ACP v1 | `droid exec --output-format acp-daemon` | Auch mit Magpie ist ein Factory-Konto erforderlich |
| `minimax-code` | **MiniMax Code** | ACP v1 | `mcode acp` | Regionale Anmeldung, laufende Steuerung und Zielstatus je nach Laufzeit |

Für den lokalen Magpie-Katalog im Anmeldeassistenten Magpie wählen oder `pnpm ramulus agents login <executor> --method magpie_gateway` ausführen. Kilo unterstützt einen Gateway-Schlüssel. Factory Droid und MiniMax Code benötigen ein lokales Gateway ohne Schlüssel auf dem Host.

## Einheitliche Steuerung über verschiedene Protokolle

### Vier-Modi-Berechtigungsabbildung

Ramulus vereinheitlicht Berechtigungen im Composer und in der CLI auf vier klare Modi (`read-only`, `ask`, `auto`, `full`) und bildet jeden Modus auf das native Gegenstück des externen Agents ab – während `read-only` zusätzlich unabhängig auf allen Host-APIs, Terminals, Worktrees und Delegationspfaden erzwungen wird.

### Orthogonales Thinking Effort & Fast Tier

Verschiedene Agents benennen ihre Reasoning-Optionen uneinheitlich (`effort`, `thought_level`, `thinkingLevel`, `<model>-thinking`, `<model>-fast`, `speed`). Ramulus normalisiert alle Varianten auf zwei klare Bedienelemente im Composer:

- **Thinking Effort**: Geordnete Skala `off → auto → minimal → low → medium → on → high → xhigh → max → ultra` (zeigt ausschließlich Werte, die das gewählte Modell unterstützt).
- **Fast Tier**: Eigener Schalter, sobald ein Modell eine beschleunigte Variante anbietet (z. B. Codex Fast, Anthropic Fast in OpenCode, Devin Fast/Ultrafast oder Kimi Highspeed).

### Ein langlebiger Prozess pro Sitzung

Jede aktive Agent-Konversation hält einen persistenten CLI-Prozess in einer eigenen Unix-Prozessgruppe, damit Prompt-Caches über mehrere Durchläufe hinweg und sitzungsgebundene Freigaben erhalten bleiben. Beim Schließen der Sitzung oder Beenden des Hosts räumt Ramulus die gesamte Prozessgruppe sauber ab, sodass keine verwaisten Kindprozesse oder Pipes zurückbleiben.

## Software-Lebenszyklusverwaltung

Ramulus sucht externe Binaries in strikter Vorrangreihenfolge:

1. Explizite Überschreibung über `RAMULUS_AGENT_<ID>_BIN`
2. Vom Host verwaltete Sandbox-Version (`ramulus_managed`)
3. System-`PATH` und `~/.local/bin`

Neuinstallationen nutzen standardmäßig den offiziellen globalen Kanal des jeweiligen Agents (**Native Global First** – Homebrew, globales npm oder offizieller Installer), während Updates der erkannten Herkunft folgen, damit Ramulus niemals mit Ihrem Paketmanager in Konflikt gerät. Für atomare Versionswechsel oder Rollbacks stehen weiterhin isolierte, vom Host verwaltete Binaries bereit:

```sh
pnpm ramulus agents software
pnpm ramulus agents check
pnpm ramulus agents update claude
pnpm ramulus agents rollback codex <version>
```
