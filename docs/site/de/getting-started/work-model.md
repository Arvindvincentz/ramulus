---
title: Kernkonzepte & Arbeitsmodell
description: Verstehen Sie die Ramulus-Hierarchie Host → Project → Workspace / Worktree → Agent, die Lebenszyklus-Zustände und die Local-first-Transaktionsautorität.
section: getting-started
order: 3
---

# Kernkonzepte & Arbeitsmodell

[English](../../en/getting-started/work-model.md)

Jeder Workflow in Ramulus – ob über Desktop, Mobile, Web/H5, CLI oder einen geplanten Lauf in Plans gestartet – folgt einem klaren, einheitlichen Zuständigkeitsmodell:

```text
Host (lokale oder entfernte Maschine)
└── Project (logische Gruppe, optional Host-übergreifendes CompositeProject)
    └── Workspace (ein reales Verzeichnis oder Git-Worktree auf einem Host)
        └── Agent (eine fortlaufende Konversation & native Sitzung)
            └── Child Agent (delegierte Teilaufgabe im selben oder einem gekoppelten Workspace)
```

## Die fünf Kernentitäten

| Entität | Eigentum & Lebensdauer | Bedeutung |
| --- | --- | --- |
| **Host** | Eine Maschine (standardmäßig `~/.ramulus`) | Der maßgebliche lokale Dienst (`@ramulus/host`), der den SQLite-Zustand (`host.db`), den `SecretVault`, Agent-Prozesse, Terminals, den Plans-Scheduler sowie die Browser- und Computer-Treiber verwaltet. Jede Ressource trägt eine quellenqualifizierte Identität `(hostId, dataEpoch, id)`. |
| **Project** | Logischer Container | Gruppiert zusammengehörige Workspaces – etwa den Haupt-Checkout eines Repositories samt aktiver Worktrees oder mehrere Microservices. Ein integriertes persönliches Project enthält Ihren Home-Workspace und den Workspace Ihres Companions. |
| **Workspace** | Fest an genau einen Host & ein Verzeichnis gebunden | Ein reales Verzeichnis auf der Festplatte (einfacher Ordner, Git-Repository oder gestapeltes Git-Worktree). Jedes Verzeichnis wird nur einmal registriert; erneutes Öffnen springt direkt zum bestehenden Workspace. Workspaces lassen sich ohne Verlust von Dateien oder Agent-Verlauf zwischen Projects verschieben. |
| **Agent** | Lebenslang an einen Workspace gebunden | Eine fortlaufende Konversation auf Basis eines externen Agent-Adapters (`codex`, `claude`, `opencode`, `agy` usw.). Entwürfe neuer Agents bleiben lokal, bis die erste Nachricht abgeschickt wird. |
| **Run & Plan** | Gehören dem Host des Workspaces | Dauerhafte Ausführungsprotokolle für interaktive Durchläufe und zeitgesteuerte Automatisierungen. Plans laufen planmäßig weiter, selbst wenn die Desktop- oder Mobile-Oberfläche geschlossen ist. |

## Lebenszyklus-Zustände & Aufmerksamkeits-Badges

Ramulus zeigt den tatsächlichen Ausführungsstatus transparent an, statt alles hinter einer allgemeinen Ladeanimation zu verbergen:

- **Aktive Zustände**: `pending` (angenommen, startet), `running` (streamt Ausgaben oder führt Tool-Aufrufe aus), `waiting` (wartet auf einen Child-Agent, eine Berechtigungsfreigabe oder eine Rückmeldung des Nutzers).
- **Abgeschlossene/ruhige Zustände**: `idle` (bereit für den nächsten Durchlauf), `done` (ausdrücklich abgeschlossener Subagent bzw. Task), `paused`, `interrupted`, `failed`.
- **Sicherheitszustand – `unknown`**: Erscheint, wenn der Host nach einem Absturz, Neustart oder Verbindungsabbruch nicht bestätigen kann, ob ein externer Befehl abgeschlossen wurde. Ramulus wiederholt mehrdeutige Nebeneffekte niemals stillschweigend, sondern zeigt Befehls-ID und Wiederherstellungsnachweise an, damit Sie den Zustand prüfen und die Sperre gezielt aufheben können.
- **Aufmerksamkeits-Badges**: `approval` (native Berechtigungsanfrage wartet auf Ihre Entscheidung), `question` (der Agent hat eine strukturierte Rückfrage gestellt), `failure` (Fehler im Durchlauf) und `review` (fertige Arbeit steht zur Prüfung bereit).

## Local-first-Clients unter Host-Autorität

1. **Sofortiges lokales Rendering** – Einstellungen, UI-Layout, Entwürfe und IndexedDB-Projektionen bleiben lokal, sodass Desktop, Mobile und Web/H5 beim Start unmittelbar rendern und auch bei kurzen Verbindungsabbrüchen lesbar bleiben.
2. **Der Host besitzt die verbindliche Wahrheit** – Jeder Schreibvorgang läuft über einen idempotenten Host-Befehl mit clientseitig erzeugter `commandId` und einem dauerhaften Beleg innerhalb von SQLite-Transaktionen. Geht eine Antwort unterwegs verloren, stellt der Client über `ramulus receipt get <commandId>` exakt das ursprüngliche Ergebnis wieder her, statt Arbeit zu duplizieren.
3. **Desktop-UI ≠ Host-Prozess** – Das Schließen des Desktop-Fensters lässt den verwalteten Host weiterlaufen, sodass lang laufende Agents, geplante Plans und gekoppelte Mobilgeräte verbunden bleiben. Verwenden Sie **Einstellungen › Host** oder `ramulus host restart --when-idle` für sichere, unterbrechungsfreie Wartung.

## Arbeit verzweigen: Child-Agents vs. Forks

- **Child-Agent** (`delegation` / Subagent): Wird erstellt, um eine abgegrenzte Teilaufgabe parallel zu lösen (optional in einem parallelen Worktree oder auf einem autorisierten Peer-Host). Meldet strukturierte Ergebnisse an den übergeordneten Agent zurück.
- **Fork** (`forkOf`): Eine parallele Konversation, die ab einem bestimmten Punkt abzweigt, damit Sie einen alternativen Lösungsweg erproben können, ohne den ursprünglichen Verlauf zu belasten. Unterstützt natives Protokoll-Forking, wo verfügbar, und sonst nahtloses Forking mit Kontextübernahme.
- **Archivieren**: Abgeschlossene Agents lassen sich schreibgeschützt archivieren, während ihr vollständiger Verlauf in **History** durchsuchbar bleibt. Aktive oder wartende Agents sind vor versehentlichem Archivieren geschützt.
