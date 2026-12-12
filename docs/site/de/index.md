---
title: Einführung in Ramulus
description: Local-first-Workbench zum nativen Verbinden, Orchestrieren und Verwalten von über 18 externen KI-Coding-Agents auf Desktop, Web, Mobile und CLI.
section: getting-started
order: 1
---

# Einführung in Ramulus

[English](../en/index.md)

**Ramulus** wurde vom ersten Tag an dafür entworfen, **alle Ihre Geräte**—Smartphone, Tablet, Laptop, Desktop, eigene Cloud-Server, mehrere Hosts und künftige verwaltete Maschinen—mit **Codex, Claude Code, Antigravity, Pi, Oh My Pi (omp) und über 18 externen Agents** über **eine einheitliche Multi-Geräte-UI** und **eine Host-Logik** zu verbinden.

Verfügbar für **Desktop (macOS / Windows / Linux)**, **iOS & Android**, **H5 / Web / PWA** und **CLI** sowie sofort startbar als gehostete Instant-PWA unter **[`ramulus.app`](https://ramulus.app)**. Neben nativer Integration bietet Ramulus rekursive Agent-Orchestrierung, Automatisierung mit voller Sichtbarkeit, durchdachtes UI/UX sowie interaktive **Generative UI (GenUI)**-Karten.

## Warum Ramulus

- **Native, minimalinvasive Agent-Integration** – Erstklassige Adapter für **18 integrierte externe Agents** (Codex, Claude Code, Antigravity, Pi, OpenCode, Gemini CLI, Grok Build, GitHub Copilot CLI, Kiro, Kimi Code, CodeBuddy, Hermes Agent, Cline, Oh My Pi, Goose, Devin, Qoder und DeepSeek Harness) sowie **Custom ACP Agents** und die offizielle **ACP Registry**. Ramulus verändert niemals `~/.claude`, `~/.codex` oder Ihre Repositories, sofern Sie Native Sync nicht ausdrücklich aktivieren.
- **Eine Host-Autorität, vier Client-Oberflächen** – Jeder Client – Electron Desktop, Capacitor iOS/Android Mobile, Vite PWA Web/H5 und die `ramulus`-CLI – spricht über dasselbe typisierte `@ramulus/client`-SDK per HTTP und Server-Sent Events (SSE) mit dem **Host**.
- **Echte Orchestrierung statt Chat-Tabs** – Strukturieren Sie Ihre Arbeit nach `Project → Workspace / Worktree → Agent`, starten Sie rekursive Child-Agents und DAGs, visualisieren Sie Abhängigkeiten im Coordination Graph, verzweigen Sie Unterhaltungen nativ oder mit Kontextübernahme und planen Sie unbeaufsichtigte Läufe in Plans.
- **Integrierte Ausführungsoberflächen** – Inspizieren und automatisieren Sie Web-Apps mit **Ramulus Browser** (`@eN`-Snapshots, Co-Pilot, Übergabe auf der mobilen Zeichenfläche) und steuern Sie native GUI-Anwendungen auf virtuellen HiDPI-Displays über den MIT-lizenzierten Rust-Treiber **Ramulus Computer**.
- **Standardmäßig local-first und privat** – Ihr Code, Ihre Transkripte, die SQLite-Datenbank (`host.db`) und der durch den OS-Schlüsselbund geschützte `SecretVault` bleiben auf Ihrer Maschine. Der Fernzugriff läuft über LAN, Tailscale oder ein selbst gehostetes, per Noise Ende-zu-Ende-verschlüsseltes Relay, bei dem der Relay-Server niemals Klartextdaten sieht.

## Wählen Sie Ihren Einstieg

| Ziel | Hier starten |
| --- | --- |
| Ramulus herunterladen, mit npm oder aus dem Quellcode starten | [Schnellstart](getting-started/quickstart.md) |
| Host, Project, Workspace, Worktree & Agent verstehen | [Kernkonzepte & Arbeitsmodell](getting-started/work-model.md) |
| Claude Code, Codex, OpenCode oder Custom ACP verbinden | [18+ integrierte externe Agents](agents/overview.md) |
| Parallele Agents auf gestapelten Git-Worktrees betreiben | [Workbench & Git-Worktrees](guides/workbench-and-worktrees.md) |
| Multi-Agent-DAGs, Forks und Kontextpakete koordinieren | [Multi-Agent-Orchestrierung](guides/orchestration.md) |
| Smartphone koppeln oder selbst gehostetes E2EE-Relay bereitstellen | [Multi-Host & selbst gehostetes Relay](guides/multi-host-and-relay.md) |
| CLI-Flags, Exit-Codes und Pinned Agent Mode nachschlagen | [CLI-Referenz](reference/cli.md) |
| Sicherheitsgrenzen und Verschlüsselungsgarantien prüfen | [Sicherheit, Berechtigungen & Datenschutz](reference/security-and-privacy.md) |

## Open Core & Projektstatus

Ramulus Core ist Open Source auf [GitHub (`ramulus-ai/ramulus`)](https://github.com/ramulus-ai/ramulus) unter der **Apache License 2.0** (der plattformübergreifende native Treiber unter `native/computer/` ist ein unabhängiger **MIT**-Fork von [`trycua/cua`](https://github.com/trycua/cua)). Öffnen Sie die installationsfreie Web/H5-Workbench jederzeit unter [ramulus.app](https://ramulus.app) oder tragen Sie sich auf [ramulus.dev](https://ramulus.dev/de/#waitlist) für signierte Installer und **Ramulus Cloud** (verwaltetes Multi-Region-E2EE-Relay, konfigurationsfreier mobiler Push, geräteübergreifender E2EE-Sync und gehostete Sandbox-Hosts) ein.
