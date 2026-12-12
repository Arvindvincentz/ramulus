---
title: Schnellstart
description: Sie können eine lokale PWA mit npm starten, einen Computer auf ramulus.app koppeln oder die Desktop-App herunterladen. Projekte und Agents laufen auf dem verbundenen Computer.
section: getting-started
order: 2
---

# Schnellstart

[English](../../en/getting-started/quickstart.md)

Sie können [eine lokale PWA mit npm starten](#npm), einen Computer auf [ramulus.app](https://ramulus.app) koppeln oder die Desktop-App herunterladen. Projekte und Agents laufen auf dem verbundenen Computer.

## npm

Mit Node.js 24.x (ab 24.22.2) und `tar` können Sie über den [Launcher für Beta 2](https://github.com/ramulus-ai/ramulus/releases/tag/npm-v0.1.0-beta.2) die Arbeitsumgebung im Browser öffnen.

```sh
npx --yes --ignore-scripts ramulus-ai@beta
```

Der Launcher nutzt einen bereits verbundenen lokalen Host oder lädt die passende Version herunter und prüft sie. Unterstützt werden macOS (arm64 oder x64), Windows x64 und Linux x64 mit glibc. Lassen Sie das Terminal geöffnet, solange der Host im Vordergrund läuft.

**Lokale PWA installieren.** Wählen Sie **Einstellungen → Allgemein → Ramulus installieren** und bestätigen Sie im Browser. Verwenden Sie dasselbe Browserprofil und denselben Port. Wenn `--help` den Befehl `pwa` auflistet, startet `ramulus-ai pwa` den Host nach Bestätigung im Hintergrund. Beta 2 läuft standardmäßig im Vordergrund.

Fügen Sie am Ende des Befehls `serve` hinzu, um den Host ohne Browser zu starten. Mit `app .` öffnen Sie den aktuellen Ordner in der Desktop-App oder starten das Installationsprogramm.

## Über ramulus.app starten

Öffnen Sie [ramulus.app](https://ramulus.app) im Browser oder als installierte PWA. Wählen Sie **Computer koppeln**, wenn Sie eine Einladung haben. Für den ersten Start auf diesem Computer führen Sie den folgenden Befehl im Terminal aus.

```sh
npx --yes --ignore-scripts ramulus-ai@beta web --pair
```

Fügen Sie im lokalen Fenster den Projektordner hinzu.

- **Beta 2** — Unter **Gerätekopplung → Geräteeinladung erstellen** die Berechtigungen prüfen. Auf demselben Computer unter **Benutzerdefinierte Adresse hinzufügen** die lokale Workbench-Adresse eintragen (Standard `http://127.0.0.1:14317`). Einladung erstellen und kopieren, dann im ursprünglichen Fenster **Computer koppeln → Einladung / Datei einfügen** wählen.
- Falls unter **Einstellungen → Allgemein** die Option **Mit ramulus.app verbinden** erscheint, wählen Sie diese, prüfen Sie den Zugriff auf alle Arbeitsbereiche und bestätigen Sie die Kopplung. Erlauben Sie bei Nachfrage den lokalen Netzwerkzugriff.

Die Adressen speichern getrennte Sitzungen. Eine Installation genügt. Aktualisieren Sie bei Bedarf das ursprüngliche Fenster im selben Browserprofil. Auf Mobilgeräten [koppeln Sie einen erreichbaren Host](../guides/multi-host-and-relay.md).

## Desktop- oder Android-App herunterladen

Wählen Sie das [Installationspaket für Beta 1](https://github.com/ramulus-ai/ramulus/releases/tag/v0.1.0-beta.1) passend zu Betriebssystem und Prozessor. Die Desktop-App enthält den lokalen Host und die CLI.

- macOS · Apple Silicon (arm64) / Intel (x64) · `.dmg`
- Windows · x64 · `.exe`
- Linux · x64 · `.AppImage`, `.deb`, `.rpm`
- Android · signierte `.apk` · mit einem Host auf Ihrem Computer koppeln

Die macOS-Versionen sind von Apple noch nicht notarisiert. Das Windows-Installationsprogramm ist unsigniert. Das System kann den ersten Start blockieren. Prüfsummen und Versionshinweise finden Sie unter [GitHub Releases](https://github.com/ramulus-ai/ramulus/releases).

## Portabler Linux-Host · Beta 3

Lade auf einem Server mit glibc das Archiv für deine CPU und die passende Prüfsumme herunter. Node ist enthalten. Führe die Befehle in einem neuen Verzeichnis mit nur diesen beiden Dateien aus.

- [ARM64 (aarch64)](https://github.com/ramulus-ai/ramulus/releases/download/host-v0.1.0-beta.3/ramulus-ai-host-linux-arm64-gnu-0.1.0-beta.3.tar.gz) · [SHA-256](https://github.com/ramulus-ai/ramulus/releases/download/host-v0.1.0-beta.3/ramulus-ai-host-linux-arm64-gnu-0.1.0-beta.3.tar.gz.sha256)
- [x64 (x86_64)](https://github.com/ramulus-ai/ramulus/releases/download/host-v0.1.0-beta.3/ramulus-ai-host-linux-x64-gnu-0.1.0-beta.3.tar.gz) · [SHA-256](https://github.com/ramulus-ai/ramulus/releases/download/host-v0.1.0-beta.3/ramulus-ai-host-linux-x64-gnu-0.1.0-beta.3.tar.gz.sha256)

```sh
sha256sum -c *.tar.gz.sha256 && tar -xzf ./*.tar.gz && cd ramulus-host && ./ramulus-host
```

Leite Port 14317 mit dem SSH-Befehl unten weiter. Führe beim ersten Mal in einer zweiten SSH-Sitzung im entpackten Ordner `./ramulus-host pair` aus. Öffne den privaten Link auf deinem Computer. Die npm-Schritte entfallen.

[Serveranleitung](https://github.com/ramulus-ai/ramulus/blob/host-v0.1.0-beta.3/scripts/npm/host/README.md) · [GitHub Releases](https://github.com/ramulus-ai/ramulus/releases/tag/host-v0.1.0-beta.3)

## Linux über SSH

Ersetze `user@server` auf deinem Computer durch dein SSH-Ziel. Führe den zweiten Befehl nach der Anmeldung auf dem Linux-x64-Server mit den oben genannten Versionen von Node und tar aus.

```sh
ssh -o ExitOnForwardFailure=yes -L 127.0.0.1:14317:127.0.0.1:14317 user@server
```

```sh
npx --yes --ignore-scripts ramulus-ai@beta --port 14317 serve
```

Führe den folgenden Befehl in einer zweiten SSH-Sitzung aus. Öffne in deinem eigenen Browser nur den Einmallink, der mit `http://127.0.0.1:14317/pair#` beginnt.

```sh
npx --yes --ignore-scripts ramulus-ai@beta --port 14317 host pair
```

Lass den Tunnel offen und den öffentlichen Port geschlossen. Rufe später <http://127.0.0.1:14317> im selben Browser auf. Strg+C beendet den Dienst im Vordergrund.

## Voraussetzungen

**Start aus dem Quellcode** erfordert die folgenden Voraussetzungen und Schritt 1. Wenn Ramulus bereits läuft, fahren Sie mit Schritt 2 fort.

| Anforderung | Empfohlene Version | Hinweise |
| --- | --- | --- |
| **Node.js** | `24.22.2` | Erforderlich für die Host-Laufzeit und die Build-Toolchain |
| **pnpm** | `10.28.1` | Monorepo-Paketmanager (`corepack enable`) |
| **Git** | `2.40+` | Erforderlich für mehrstufige Worktree- und Diff-Workflows |
| **Externe Agent-CLI** | Mindestens 1 | z. B. `claude`, `codex`, `opencode`, `gemini`, `pi` oder jede ACP-v1-CLI |
| **Rust-Toolchain** *(optional)* | Stable | Nur erforderlich, wenn der native Treiber `ramulus-computer` aus dem Quellcode neu gebaut wird |

## 1. Abhängigkeiten installieren und starten

```sh
git clone https://github.com/ramulus-ai/ramulus.git
cd ramulus

# Workspace-Abhängigkeiten installieren
pnpm install --frozen-lockfile

# Desktop starten und den lokalen Host automatisch mitstarten (mit In-Process-HTTP-Hot-Swap)
pnpm dev
```

Übliche Startmodi je nach Umgebung:

| Befehl | Was gestartet wird |
| --- | --- |
| `pnpm dev` | Electron Desktop, verbunden mit dem verwalteten lokalen Host. |
| `pnpm dev:all` | Zweistufiger Hot-Reloading-Host zusammen mit Desktop (ergänzen Sie `--web` für Web/H5 oder `--takeover`, um einen inaktiven verwalteten Host zu übernehmen). |
| `pnpm host` | Lokaler Host-Dienst im Vordergrund ohne Desktop-Oberfläche (ideal für Headless-Linux-Server). |
| `pnpm start:web` | Erstellt das Web/H5-PWA-Bundle und startet einen Host, der es ausliefert. Führen Sie `pnpm ramulus host pair` aus, um einen einmaligen Browser-Pairing-Link zu öffnen. |
| `pnpm ramulus status` | Prüft, ob Ihr lokaler Host erreichbar ist, und gibt die autorisierten Workspaces aus. |

## 2. Ersteinrichtung abschließen

Gib auf [ramulus.app](https://ramulus.app) beim Verbinden die Host-Adresse und den achtstelligen Code ein, den du auf dem Rechner mit Ramulus unter **Einstellungen › Geräte koppeln** erzeugst. Du kannst auch eine Einladung einfügen oder das Gerät später koppeln. Auf dem Smartphone entfällt die Einrichtung der Navigationsleiste.

Prüfe auf dem Rechner beim ersten Start oder später nach Bedarf die folgenden Einstellungen.

- **Erscheinungsbild & Typografie** – Wählen Sie das helle oder dunkle Erscheinungsbild, eine von sechs OKLCH-Farbpaletten (`neutral`, `ramulus`, `paper`, `rose`, `iris`, `slate`) und eine Lesevoreinstellung (`Balanced`, `Modern Studio`, `Editorial Reading`, `Engineering Dense`, `Large Comfort`).
- **Navigationsleiste & Layout** – Legen Sie fest, ob die `54px`-Navigationsleiste sichtbar bleibt und welche Bereiche (`Workbench`, `Computer`, `History`, `Plans`, `Spec`, `Library`, `Pet`) angeheftet sind.
- **Agent-Erkennung** – Ramulus durchsucht automatisch Ihren `PATH` und übliche Installationspfade nach unterstützten externen Agent-CLIs, ohne deren Konfigurationsdateien zu verändern.
- **Berechtigungen (macOS / Linux)** – Prüfen Sie optional die Systemberechtigungen für Bildschirmaufnahme, Bedienungshilfen, Lokales Netzwerk und Mikrofon, falls Sie Ramulus Computer, Spracheingabe oder LAN-Erkennung nutzen möchten.

## 3. Ihren ersten externen Agent verbinden

Wenn Sie Claude Code, Codex, OpenCode, Gemini CLI oder eine andere unterstützte CLI bereits im Terminal verwenden, **ist kein zusätzliches Login erforderlich** – Ramulus übernimmt Ihre native Authentifizierung automatisch.

Unter **Einstellungen › Agents** können Sie Agents prüfen, installieren und sich anmelden. In einem geklonten Repository können Sie auch die folgenden Befehle verwenden.

```sh
# Alle erkannten Executoren, Versionen und Anmeldestatus auflisten
pnpm ramulus agents

# Neueste offizielle Releases prüfen und einen Executor über seinen nativen Kanal installieren
pnpm ramulus agents check
pnpm ramulus agents install codex

# Einheitlichen Login-Ablauf starten oder Zugangsdaten aus dem SecretVault verknüpfen
pnpm ramulus agents login claude
```

## 4. Ein Project öffnen und den ersten Durchlauf starten

1. Drücken Sie **`⌘O`** (macOS) oder **`Ctrl+O`** (Windows/Linux), um einen Ordner zu importieren, ein übergeordnetes Verzeichnis nach Git-Repositories zu durchsuchen oder direkt von GitHub zu klonen.
2. Drücken Sie **`⌘T`**, um einen neuen Agent-Entwurf in diesem Workspace zu öffnen. Auf dem Host wird nichts gespeichert, bevor Sie Ihren ersten Prompt absenden.
3. Wählen Sie **Executor**, **Modell**, **Thinking Effort / Fast Tier** und **Berechtigungsmodus** (`Read-only`, `Always ask`, `Auto` oder `Full access`).
4. Senden Sie Ihren Prompt. Jede Tool-Berechtigungsanfrage, Rückfrage oder native Planung des externen Agents erscheint direkt im Gesprächsverlauf und leitet Ihre Entscheidung unmittelbar über das native Protokoll des Agents zurück.

## Nächste Schritte

- Erfahren Sie in [Kernkonzepte & Arbeitsmodell](work-model.md), wie Hosts, Projects, Workspaces, Worktrees und Agents zusammenspielen.
- Entdecken Sie alle 18 integrierten Adapter und Custom ACP in der [Übersicht externer Agents](../agents/overview.md).
- Koppeln Sie Ihr Smartphone oder einen weiteren Rechner unter [Multi-Host & selbst gehostetes Relay](../guides/multi-host-and-relay.md).
