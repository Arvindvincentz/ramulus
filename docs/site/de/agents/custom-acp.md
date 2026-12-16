---
title: Custom ACP Agents & ACP Registry
description: Installieren Sie verifizierte Agents aus der offiziellen ACP Registry oder binden Sie beliebige lokale ausführbare Programme nach Agent Client Protocol (ACP v1) an.
section: agents
order: 2
---

# Custom ACP Agents & ACP Registry

[English](../../en/agents/custom-acp.md)

Über die 21 integrierten Adapter hinaus implementiert Ramulus die vollständige Spezifikation des **Agent Client Protocol (ACP v1)**, sodass Sie jeden kompatiblen Open-Source-, internen oder experimentellen Coding-Agent in wenigen Sekunden einbinden können.

## Installation aus der offiziellen ACP Registry

Ramulus verbindet sich direkt mit der offiziellen ACP Registry (`https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json`) – ausschließlich über HTTPS, mit begrenzten Weiterleitungen und Größenlimits, SSRF-Schutz gegen private IP-Bereiche, Fail-closed-SHA-256-Prüfung sowie Entpackschutz gegen Zip-Slip- und Realpath-Angriffe.

Binärdownloads erfordern eine SHA-256-Prüfsumme des Anbieters. Mit `custom-add --isolate-home` lassen sich eigene HOME- und XDG-Profile erstellen. Vorhandene eigene Einträge haben Vorrang vor integrierten Adaptern mit derselben ID.

Sie können verifizierte Agents unter **Einstellungen › Agents › ACP Registry** oder per CLI durchsuchen und installieren:

```sh
# Offiziellen ACP-Registry-Katalog durchsuchen
pnpm ramulus agents registry "code"

# Katalogmetadaten gezielt aktualisieren
pnpm ramulus agents registry --refresh

# Agent über verifiziertes Binary, npx oder uvx installieren
pnpm ramulus agents registry-install <registryId> --channel binary
pnpm ramulus agents registry-install <registryId> --channel npx --id my-acp-agent
```

Registry-Einträge, die einem der 21 integrierten Erstklass-Adapter von Ramulus entsprechen, werden automatisch dem funktionsreicheren nativen Adapter zugeordnet, statt einen generischen Duplikateintrag anzulegen.

## Einen lokalen Custom ACP Agent registrieren

Wenn Sie einen internen ACP-Server entwickelt haben oder einen lokalen CLI-Build testen möchten, prüfen Sie zunächst den ACP-`initialize`-Handshake (ohne Prompt und ohne Shell-Interpolation durch `shell: false`) und registrieren Sie ihn anschließend:

```sh
# 1. ACP-initialize-Handshake prüfen, ohne eine Sitzung zu starten
pnpm ramulus agents custom-test /usr/local/bin/my-agent --args "--acp"

# 2. Custom-ACP-Executor auf dem ausgewählten Host registrieren
pnpm ramulus agents custom-add my-agent \
  --name "My Internal Agent" \
  --command /usr/local/bin/my-agent \
  --args "--acp" \
  --env "MY_AGENT_MODE=strict"

# 3. Custom-ACP-Executoren auflisten oder entfernen
pnpm ramulus agents custom-list --json
pnpm ramulus agents custom-remove my-agent
```

Nach der Registrierung erhalten Custom ACP Agents automatisch:

- Isolierte Modell- und Reasoning-Effort-Erkennung (mit Hintergrund-Vorwärmung im Cache `executor-cache.json`)
- Native ACP-Berechtigungsanfragen, Tool-Call-Streaming und Weiterleitung von MCP-Servern
- Native `fork`-Unterstützung, sobald der Server `sessionCapabilities.fork` ankündigt
- Volle Einbindung der integrierten Skills über `ramulus-env` (inklusive kompakter Hinweise nach einer Verdichtung bei `compaction_update`)

## Pfad-Überschreibungen für Binaries

Für jeden integrierten Executor können Sie vor dem Start des Hosts `RAMULUS_AGENT_<ID>_BIN` setzen, um einen eigenen oder Nightly-Build zu testen, ohne Ihren System-`PATH` zu verändern:

```sh
RAMULUS_AGENT_CODEX_BIN=/opt/codex-nightly/bin/codex pnpm host
```
