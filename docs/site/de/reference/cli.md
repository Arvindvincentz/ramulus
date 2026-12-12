---
title: CLI-Referenz & Automatisierungsvertrag
description: Vollständiger Überblick über die 33 CLI-Befehlsfamilien von Ramulus, das JSON-Envelope-Format, deterministische Exit-Codes 0-6, Pinned Agent Mode und ramulus://-URIs.
section: reference
order: 1
---

# CLI-Referenz & Automatisierungsvertrag

[English](../../en/reference/cli.md)

Die **`ramulus`-CLI** (`@ramulus/cli`) ist ein vollwertiger Client auf Basis von `@ramulus/client` – sie nutzt exakt denselben Host-HTTP/SSE-Vertrag wie Desktop, Mobile und Web/H5. Sie unterstützt sowohl lokalisierte Terminalausgaben für Menschen (`en` / `zh-CN`) als auch strikt deterministische englische JSON-Envelopes für Skripte und die Selbstorchestrierung von Agents.

## Den npm-Starter verwenden

Nach der [Installation](../getting-started/quickstart.md#npm) ersetzen Sie in den folgenden Beispielen den Befehl `ramulus` durch `ramulus-ai cli`. Das npm-Paket `ramulus` gehört zu einem anderen Projekt.

```sh
npm install -g --ignore-scripts https://github.com/ramulus-ai/ramulus/releases/download/npm-v0.1.0-beta.2/ramulus-ai-0.1.0-beta.2.tgz
```

Führen Sie den ersten Befehl in einem Terminal aus und die beiden anderen in einem zweiten. Geben Sie den Kopplungslink nicht weiter.

```sh
ramulus-ai serve
ramulus-ai cli --help
ramulus-ai project list --json
```

### Entwicklerpakete

- Lokale Automatisierung · [`@ramulus-ai/sdk`](https://github.com/ramulus-ai/ramulus/blob/main/scripts/npm/developer/sdk/README.md)
- Selbsthosting · [`@ramulus-ai/relay`](https://github.com/ramulus-ai/ramulus/blob/main/scripts/npm/developer/relay/README.md)
- Eigene ACP-Agenten · [`@ramulus-ai/create-plugin`](https://github.com/ramulus-ai/ramulus/blob/main/scripts/npm/developer/create-plugin/README.md) · [`@ramulus-ai/plugin-sdk`](https://github.com/ramulus-ai/ramulus/blob/main/scripts/npm/developer/plugin-sdk/README.md)

## Vierstufige Hilfe & Selbsterkennung

Sie müssen keine Flags erraten – jeder Befehl ist deklarativ registriert und direkt abfragbar:

```sh
ramulus --help                         # H0: Befehlsfamilien der obersten Ebene
ramulus <family> --help                # H1: Unterbefehle einer Familie
ramulus <family> <subcommand> --help   # H2: Flags, Typen und Beispiele
ramulus help <topic>                   # H3: Integrierte Konzeptleitfäden
ramulus commands --json                # Vollständiger maschinenlesbarer Befehlskatalog
ramulus schema <command> --json        # Exaktes JSON Schema eines Befehls
ramulus completion <zsh|bash|fish>     # Tab-Vervollständigungsskripte für die Shell
```

## Befehlsfamilien (33 Familien + `vault`)

| Gruppe | Befehlsfamilien |
| --- | --- |
| **Kern & Introspektion** | `version`, `commands`, `schema`, `context`, `receipt`, `status`, `doctor`, `resolve`, `completion` |
| **Projekte & Code** | `project` (`projects`), `workspace`, `worktree`, `git`, `terminal` |
| **Agents & Orchestrierung** | `agent`, `assignment`, `graph`, `executors` (`agents`), `extensions`, `usage` |
| **Integrierte Fähigkeiten** | `browser`, `computer`, `genui`, `plan`, `run`, `pet`, `spec`, `history` |
| **Library & Zugangsdaten** | `library`, `skills`, `profile`, `suite`, `vault` |
| **Host & Multi-Geräte** | `host` (`status`, `review`, `apply`, `restart --when-idle`, `pair`, `invite`, `add`, `use`, `list`, `devices`, `revoke`, `peer`, `capacity`, `recommend`) |

## Deterministisches JSON-Envelope & Exit-Codes

Übergeben Sie `--json` an einen beliebigen Befehl, um einen stabilen Maschinenvertrag zu erhalten:

```json
{
  "ok": true,
  "schemaVersion": 1,
  "command": "status",
  "hostId": "h-local",
  "dataEpoch": 1,
  "data": {}
}
```

| Exit-Code | Bedeutung | Empfehlung für die Automatisierung |
| --- | --- | --- |
| `0` | Erfolg (einschließlich `--help` und `version`) | Normal fortfahren |
| `1` | Laufzeit-, Transport- oder Host-`5xx`-Fehler | stderr / `error.message` prüfen |
| `2` | Ungültige Argumente, Flags, Schema oder unbekannter Befehl | Befehlsaufruf korrigieren |
| `3` | Authentifizierungsfehler, unzulässiger Geltungsbereich oder Verstoß gegen den Pinned Agent Mode | **Nicht wiederholen** und keine Zugangsdaten-Überschreibung versuchen |
| `4` | Ressource nicht gefunden (`404`) | Ressourcen-ID oder Host-Auswahl prüfen |
| `5` | Konflikt, Rate-Limit, Kontingent-/Bereichsablehnung (`busy`, `workspace_busy`) oder begrenztes Warte-Timeout | Hintergrundarbeit läuft bei Timeout weiter; Zustand vor dem nächsten Schritt prüfen |
| `6` | **`outcome_unknown`** (Antwort nach dem Versand verloren) | **Vor jeder Wiederholung immer `ramulus receipt get <command-id> --json` prüfen** |

## Pinned Agent Mode

Startet der Host einen externen Agent innerhalb von Ramulus, injiziert er `RAMULUS_AGENT_TOKEN` und stellt einen privaten CLI-Shim an den Anfang des `PATH` des Kindprozesses. Im **Pinned Agent Mode**:

- bleibt die CLI strikt an den ausstellenden Host gebunden und liest niemals lokale Bediener-Tokens,
- schlagen `--host`, `--hosts`, `--all-hosts` sowie ausschließlich für Bediener bestimmte Befehle sofort mit Exit-Code `3` fehl,
- läuft autorisierte Host-übergreifende Delegation ausschließlich über das verifizierte `PeerHostBinding` des ausstellenden Hosts.

## `ramulus://`-URI-Grammatik & Umgebungsvariablen

Fügen Sie eine beliebige `ramulus://`-URI in die Workbench (`⌘K`) ein oder übergeben Sie sie an `ramulus resolve <uri>`:

- `ramulus://agent/<id>` · `ramulus://workspace/<id>` · `ramulus://project/<id>`
- `ramulus://plan/<id>` · `ramulus://spec/<id>` · `ramulus://pet/<id>`

Wichtige Umgebungsvariablen:

| Variable | Zweck |
| --- | --- |
| `RAMULUS_HOME` | Produkt-Stammverzeichnis (standardmäßig `~/.ramulus`) |
| `RAMULUS_HOST_URL` | Benutzerdefinierte Loopback-Adresse des Hosts (z. B. `http://127.0.0.1:4317`) |
| `RAMULUS_LOCALE` | Sprache der Terminaloberfläche überschreiben (`en` oder `zh-CN`; `--json` bleibt Englisch) |
| `RAMULUS_AGENT_<ID>_BIN` | Pfad zur ausführbaren Datei eines bestimmten externen Agents überschreiben |
| `RAMULUS_RELAY_URL` | WebSocket-URL eines selbst gehosteten Relays |
