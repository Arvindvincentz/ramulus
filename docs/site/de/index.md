---
title: Einführung in Ramulus
description: "Ramulus ist eine quelloffene Arbeitsumgebung für Coding-Agenten, Arbeitsbereiche und Git-Worktrees auf mehreren Geräten."
section: getting-started
order: 1
---

# Einführung in Ramulus

[English](../en/index.md)

## Kann ich Coding-Agenten vom Smartphone aus steuern?

Ja. Koppeln Sie Ihr Smartphone mit dem Rechner, auf dem Ramulus Host läuft. Lassen Sie [Codex und Claude Code](agents/overview.md) in getrennten Git-Worktrees [parallel arbeiten](guides/orchestration.md). Am Smartphone können Sie Änderungen prüfen und Befehle freigeben.

## Wo läuft mein Code?

Die Kommandozeilenprogramme der Agenten und die Terminals laufen auf dem Host. Lassen Sie ihn verbunden und deaktivieren Sie den Ruhezustand. Ein Agent kann Prompts, Code und Werkzeugausgaben an den [gewählten Modellanbieter](reference/security-and-privacy.md) senden.

## Wie fange ich an?

Sie können [eine lokale PWA mit npm starten](getting-started/quickstart.md#npm), einen Computer auf [ramulus.app](https://ramulus.app) koppeln oder die Desktop-App herunterladen.

## Funktionen der Arbeitsumgebung

- **Orchestrierung** — Agenten können Teilaufgaben über Arbeitsbereiche hinweg weiterdelegieren. Der Orchestrierungsgraph legt die Reihenfolge anhand von Abhängigkeiten fest. Unabhängige Zweige können parallel laufen.
- **Projektbaum** — Die linke Seitenleiste ordnet Arbeitsbereiche und Git-Worktrees nach Projekt. Unter jedem Agenten stehen seine Unteragenten, Browsersitzungen und Terminals.
- **Geteilte Ansicht** — Gespräch, Diff und Testergebnisse lassen sich gleichzeitig anzeigen. Auf dem Smartphone stehen zwei Bereiche im Hochformat untereinander und bei ausreichender Breite im Querformat nebeneinander.
- **Native Anbindung** — Ramulus unterstützt mindestens 21 Agenten wie Codex, Claude Code und Gemini CLI über ihre eigenen Kommandozeilen und Protokolle. Bestehende Konten und Freigabeverfahren bleiben erhalten.
- **Erweiterungen** — Integrierte Skills werden standardmäßig aus privaten Sitzungsverzeichnissen geladen. In der Bibliothek lassen sich Skills, MCP-Server und Anweisungen nach Arbeitsbereich und Agent zuweisen.
- **Native Synchronisierung** — Die standardmäßig aktive Funktion schreibt verwaltete Einträge in die Konfigurationsdateien der Werkzeuge. Sie unterstützt Vorschau, Konfliktprüfung und Wiederherstellung von Sicherungen und lässt sich abschalten.
- **Browser und Computer Use** — Agenten können Webseiten prüfen und freigegebene Fenster bedienen. Nutzer können die Steuerung übernehmen.
- **Generative UI (GenUI)** — Interaktive Diagramme, Vergleiche und Formulare laufen in isolierten Karten im Gespräch.

## Wählen Sie Ihren Einstieg

| Ziel | Hier starten |
| --- | --- |
| Ramulus herunterladen, mit npm oder aus dem Quellcode starten | [Schnellstart](getting-started/quickstart.md) |
| Host, Project, Workspace, Worktree & Agent verstehen | [Kernkonzepte & Arbeitsmodell](getting-started/work-model.md) |
| Claude Code, Codex, OpenCode oder Custom ACP verbinden | [21+ integrierte externe Agents](agents/overview.md) |
| Parallele Agents auf gestapelten Git-Worktrees betreiben | [Workbench & Git-Worktrees](guides/workbench-and-worktrees.md) |
| Multi-Agent-DAGs, Forks und Kontextpakete koordinieren | [Multi-Agent-Orchestrierung](guides/orchestration.md) |
| Smartphone koppeln oder selbst gehostetes E2EE-Relay bereitstellen | [Multi-Host & selbst gehostetes Relay](guides/multi-host-and-relay.md) |
| CLI-Flags, Exit-Codes und Pinned Agent Mode nachschlagen | [CLI-Referenz](reference/cli.md) |
| Sicherheitsgrenzen und Verschlüsselungsgarantien prüfen | [Sicherheit, Berechtigungen & Datenschutz](reference/security-and-privacy.md) |

## Open Source und eigener Betrieb

Der gesamte Quellcode von Ramulus ist auf [GitHub](https://github.com/ramulus-ai/ramulus) verfügbar. Host, Clients und Relay stehen unter [Apache 2.0](https://github.com/ramulus-ai/ramulus/blob/main/LICENSE). Der native Treiber ist ein Fork von [Cua](https://github.com/trycua/cua) unter der [MIT](https://github.com/ramulus-ai/ramulus/blob/main/native/computer/LICENSE.md)-Lizenz. Verbinden Sie mehrere Rechner über LAN, Tailscale oder ein selbst gehostetes Relay mit Ende-zu-Ende-Verschlüsselung.
