---
title: Companion, Plans (Zeitpläne & Webhooks) & Spec
description: Verwandeln Sie den Live-Host-Status mit Companion in einen ausdrucksstarken Begleiter, automatisieren Sie wiederkehrende oder Webhook-gesteuerte Aufgaben in Plans und prüfen Sie Änderungen sauber mit Spec.
section: guides
order: 4
---

# Companion, Plans (Zeitpläne & Webhooks) & Spec

[English](../../en/guides/companion-plans-spec.md)

Über interaktive Coding-Threads hinaus bringt Ramulus drei erstklassige Arbeitsbereiche mit, die Ihre Projekte vor, während und zwischen Coding-Sitzungen strukturiert halten.

## Companion – Ein lebendiger Begleiter auf Basis realer Zustände

Das Standard-Companion heißt **Ramulus**. Statt einer bloßen Spielerei beobachtet Companion reale Host- und Agent-Aktivitäten, besitzt einen eigenen persönlichen Workspace (`role: companion`) und kann Updates vorsortieren, Sie an ausstehende Freigaben erinnern oder Folgeaufgaben im Hintergrund koordinieren.

- **Zustandsgebundene Ausdrücke**: Die Sprite-Zustände von Companion spiegeln die tatsächliche Host-Ausführung wider – ruhig im Leerlauf, konzentriert bei der Arbeit, aufmerksamkeitsbedürftig oder offline.
- **Strikte Vertrauensgrenze**: Companion-Durchläufe werden unter einem eigenen Akteur `companion_turn` mit Isolation nicht vertrauenswürdiger Inhalte und rein menschlichen Freigabeschranken für sensible Aktionen ausgeführt.
- **Geführte Einrichtung & Anpassung**: Gestalten Sie Persönlichkeit, Erinnerungszusammenfassung, Auslöser und Erscheinungsbild von Companion über den geführten Companion-Assistenten.

## Plans – Zeitgesteuerte Automatisierungen & Webhooks

Mit **Plans** führt Ihr Host wiederkehrende oder ereignisgesteuerte Engineering-Workflows selbst dann aus, wenn das Desktop-Fenster geschlossen ist:

- **IANA-zeitzonenfähige Zeitpläne**: Planen Sie stündliche, tägliche, werktagsbasierte oder wöchentliche Läufe für einen bestehenden Agent oder eine frische Agent-Vorlage in einem bestimmten Workspace. Zeitumstellungen werden deterministisch behandelt (doppelte Ortszeiten nutzen den ersten Zeitpunkt; nicht existierende Ortszeiten werden übersprungen).
- **Richtlinien nach Ausfallzeiten**: Legen Sie fest, ob ein Host nach dem Ruhezustand verpasste Durchläufe überspringt oder den jüngsten fälligen Lauf nachholt.
- **Öffentlicher Webhook-Eingang**: In Verbindung mit einem selbst gehosteten Relay (oder dem kommenden Ramulus Cloud) stellen Sie abgegrenzte Webhooks unter `POST /hooks/:publicHookId` bereit, die GitHub-, CI- oder Monitoring-Ereignisse direkt an Ihren lokalen Host weiterleiten, ohne Ihre private IP-Adresse offenzulegen.
- **Geteilte Slots & transparente Run-Historie**: Interaktive und geplante Läufe teilen sich die Ausführungs-Slots des Hosts sauber – mit getrennten Protokollen für Warteschlange, Zulassung und natives Ergebnis.

```sh
# Plans einsehen sowie Runs per CLI auslösen oder prüfen
pnpm ramulus plan list --json
pnpm ramulus run list --limit 20 --json
```

## Spec – Schlanker & erweiterter Spezifikations-Workflow

**Spec** schlägt die Brücke zwischen groben Ideen und sauberen Pull Requests:

- **Dualer Speichermodus**: Verwalten Sie persönliche oder projektübergreifende Specs global oder legen Sie projektbezogene Specs direkt in Ihrem Repository ab, damit Teammitglieder und Agents dieselbe verbindliche Quelle nutzen.
- **Inline-Review an der Planning Boundary**: Entwerfen oder überarbeiten Sie eine Spec gemeinsam mit einem Agent innerhalb eines expliziten `spec`-Geltungsbereichs – prüfen Sie Anforderungen, Architektur-Abwägungen und Aufgaben direkt inline, bevor Sie Änderungen am Implementierungscode freigeben.
- **Wissens-Promotion**: Verifizierte Architekturentscheidungen bleiben unter Host-Autorität von Menschen freigegeben, sodass ungeprüfte Entwürfe niemals stillschweigend etablierte Konventionen überschreiben.
