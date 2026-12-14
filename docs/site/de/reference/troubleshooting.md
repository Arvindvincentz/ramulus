---
title: Fehlerbehebung, FAQ & Roadmap
description: Lösungen für macOS-TCC-Berechtigungen, Linux-Sandboxen, Agent-PATH-Erkennung, Beleg-Wiederherstellung bei unbekannten Durchläufen sowie FAQ zu Open Core vs. Ramulus Cloud.
section: reference
order: 3
---

# Fehlerbehebung, FAQ & Roadmap

[English](../../en/reference/troubleshooting.md)

## Schneller Systemcheck

Beginnen Sie jede Fehlersuche mit der integrierten Systemdiagnose unter **Einstellungen › Systemdiagnose & Daten** oder direkt im Terminal:

```sh
pnpm ramulus doctor --json
pnpm ramulus status --json
pnpm ramulus agents
```

## Häufige Probleme & Lösungen

### 1. Externe Agent-CLI wird nicht erkannt oder ist veraltet

- Prüfen Sie, ob das Programm in Ihrer Login-Shell verfügbar ist (`which claude`, `which codex`, `which opencode`).
- Erzwingen Sie eine neue Erkennung mit `pnpm ramulus agents refresh`.
- Wenn eine CLI außerhalb des Standard-`PATH` oder von `~/.local/bin` installiert wurde, verweisen Sie direkt mit `RAMULUS_AGENT_<ID>_BIN=/path/to/binary` darauf.

### 2. macOS-Berechtigungen (Bedienungshilfen, Bildschirmaufnahme, Lokales Netzwerk)

- Öffnen Sie in Desktop **Einstellungen › Systemberechtigungen**, um den aktuellen macOS-TCC-Berechtigungsstatus einzusehen und direkt zum passenden Bereich der Systemeinstellungen zu springen.
- Wenn Sie lokal aus dem Quellcode bauen, führen Sie vor `package:local` einmalig `pnpm --filter @ramulus/desktop setup:mac-cert` aus, damit macOS-TCC-Berechtigungen und Schlüsselbund-ACLs über Neubauten hinweg stabil bleiben, statt jedes Mal erneut abgefragt zu werden.

### 3. Electron-Sandbox-Fehler unter Linux Desktop (`zygote` / `SIGTRAP`)

- Nutzen Sie in minimalen Linux-Containern oder Umgebungen ohne Chromium-User-Namespaces den eigenständigen Host-+Web/H5-Workflow (`pnpm start:web` + `pnpm ramulus host pair`), statt die Electron-Sandbox zu deaktivieren.

### 4. Agent zeigt Zustand `unknown` oder CLI liefert Exit-Code `6`

- Exit-Code `6` (`outcome_unknown`) bedeutet, dass der Befehl abgeschickt wurde, die Verbindung aber vor Eintreffen der Bestätigung abbrach.
- **Wiederholen Sie schreibende Befehle niemals blind.** Prüfen Sie zuerst den dauerhaften Originalbeleg:

```sh
pnpm ramulus receipt get <command-id> --json
```

- Sobald Sie geklärt haben, was tatsächlich auf dem Host passiert ist, heben Sie die Sicherheitssperre sauber über das Wiederherstellungsbanner in der Workbench oder per CLI auf.

### 5. Lokale `host.db`-Upgrades über Versionen hinweg

- Ab Schema-Basislinie `v17` (aktuell `v27`) erstellt der Host vor jeder sequenziellen Vorwärtsmigration automatisch ein rollierendes, WAL-konsistentes Vorab-Backup (`VACUUM INTO`) und führt bei Fehlern ein atomares Rollback aus. Ein Löschen von `~/.ramulus` ist bei Upgrades nicht erforderlich.

## Häufig gestellte Fragen (FAQ)

### Benötigt Ramulus ein Cloud-Konto oder ein Abonnement?

Nein. Ramulus Core ist **Open Source unter Apache-2.0** (mit `native/computer/` unter **MIT**) und läuft zu 100 % lokal mit Ihren eigenen externen Agent-CLIs, über LAN, Tailscale und ein selbst gehostetes Docker-Relay.

### Worin unterscheiden sich Ramulus Core und Ramulus Cloud?

- **Ramulus Core (kostenlos, Open Source)**: Vollständiges Desktop, Mobile, Web/H5, CLI, 18+ Agent-Adapter, Custom ACP, Worktrees, Orchestrierung, Companion, Plans, Spec, Library, Browser, Computer, lokaler Host sowie ein selbst gehostetes Einzelinstanz-E2EE-Relay.
- **Ramulus Cloud (kommender Managed Service)**: Globales Multi-Region-E2EE-Relay-Cluster (ohne VPS- oder Domain-Einrichtung), offizielle konfigurationsfreie APNs-/FCM-Push-Benachrichtigungen, kontobasierte automatische Host-Erkennung & geräteübergreifender E2EE-Sync/Backup, rund um die Uhr verfügbare gehostete Cloud-Sandbox-Hosts sowie Enterprise-Kontrollen für SSO, RBAC und Audit.

### Speichert Ramulus meinen Code oder meine Prompts oder trainiert Modelle damit?

Ramulus Core benötigt weder ein Ramulus-Konto noch verpflichtende Telemetrie. Der gewählte Host speichert Projekte und Gespräche. Gekoppelte Geräte können Kopien behalten. Agenten können Eingaben, Code, Dateien, Bilder und Ergebnisse an den gewählten Anbieter senden. Prüfe dessen Datenschutzregeln vor der Weitergabe persönlicher oder vertraulicher Daten. [Sicherheit, Berechtigungen & Datenschutzarchitektur](security-and-privacy.md)

## Downloads und Hilfe

- [GitHub Releases](https://github.com/ramulus-ai/ramulus/releases) · [Ramulus herunterladen oder aus dem Quellcode starten](../getting-started/quickstart.md)
- [Fragen und Ideen](https://github.com/ramulus-ai/ramulus/discussions) · [GitHub Issues](https://github.com/ramulus-ai/ramulus/issues)
- [Sicherheitslücke vertraulich melden](https://github.com/ramulus-ai/ramulus/security/advisories/new) · [security@ramulus.dev](mailto:security@ramulus.dev)
