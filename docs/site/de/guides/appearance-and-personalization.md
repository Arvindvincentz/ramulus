---
title: Erscheinungsbild, Typografie, GenUI & History-Suche
description: Passen Sie 6 OKLCH-Paletten, Share-Codes aus dem Custom Theme Studio, das vierstufige Typography Studio, interaktive GenUI-Karten, FTS5-History-Suche und verschlüsselte Backups an.
section: guides
order: 7
---

# Erscheinungsbild, Typografie, GenUI & History-Suche

[English](../../en/guides/appearance-and-personalization.md)

Ramulus ist so gestaltet, dass es sich auch bei achtstündigen Entwicklungssitzungen ruhig und angenehm anfühlt – es verbindet perzeptuelle Farbgestaltung mit praxisnahen Werkzeugen für Suche und Portabilität.

## Sechs kuratierte Paletten & Custom Theme Studio

Öffnen Sie **Einstellungen › Erscheinungsbild** (oder wechseln Sie Paletten direkt über das Konto-Popover):

- **Sechs OKLCH-kalibrierte Paletten** für helles und dunkles Erscheinungsbild: `neutral` (klares Alabasterweiß & Obsidian-Graphit, Standard), `ramulus` (Seladon-Elfenbein & tiefes Piniengrün), `paper` (Archivpergament & warmes Espresso), `rose` (Kamelien-Elfenbein & Obsidian-Pflaume), `iris` (Nebel-Lavendel & Dämmerungs-Indigo) und `slate` (nordischer Stahl & Mitternachtsschiefer).
- **Konzentrische radiale Übergangsanimation**: Beim Wechseln der Palette oder des Modus breitet sich die Änderung in `680ms` sauber vom angeklickten Bedienelement aus (sofortiger Wechsel bei aktiviertem `prefers-reduced-motion`).
- **Vierstufige Transluzenz**: Regeln Sie die Transparenz des Fensterrahmens und der Lesefläche unabhängig voneinander (`0–100%`) bei konstant klarem Kontrast und ohne Weichzeichner bei `0%` oder `prefers-reduced-transparency`.
- **Custom Theme Studio**: Erstellen Sie bis zu 24 eigene Themes aus drei OKLCH-Ausgangswerten (`base`-Farbton, `accent`, `contrast`), stimmen Sie 7 einzelne Flächen-Slots mit Live-WCAG-AA/AAA-Kontrastprüfung und Ein-Klick-Korrektur ab und teilen Sie Themes als kompakte `ramulus-theme:v1:...`-Codes.

## Typography Studio mit vier Rollen

Öffnen Sie **Einstellungen › Typografie**, um vier unabhängige Schriftstapel mit plattformübergreifender CJK-Unterstützung und optionalen Nerd-Font-Symbolen festzulegen:

- **UI-Oberfläche** (`--font-sans`), **Fließtext & Dokumentation** (`--font-prose`), **Code & Diffs** (`--font-mono`) und **Terminal** (`--font-terminal`).
- Wählen Sie zwischen schlanken nativen System-Stacks, vier offline mitgelieferten variablen Schriftarten (`Inter`, `Newsreader`, `JetBrains Mono`, `Fira Code`) oder lokal installierten Systemschriften – kombiniert mit 5 Stilvoreinstellungen (`Balanced`, `Modern Studio`, `Editorial Reading`, `Engineering Dense`, `Large Comfort`), anpassbarer Lesebreite (`680px`–`100%`) und Steuerung von Code-Ligaturen.

## Interaktive GenUI-Karten

Agents können abgegrenzte `genui`-Blöcke ausgeben, um aussagekräftige Diagramme, visuelle Screenshot-Galerien, Ablaufdiagramme und strukturierte interaktive Auswahlkarten direkt im Gesprächsverlauf darzustellen. In paketierten Desktop-Builds laufen nicht vertrauenswürdige Vorschauskripte strikt innerhalb eines isolierten benutzerdefinierten Protokolls `ramulus-sandbox://frame/<token>` mit nicht umgehbarer Obergrenzen-CSP (`connect-src 'none'; object-src 'none'; frame-src 'none'`).

## Vollständige History-Suche (FTS5 + Multi-Host)

Der Bereich **History** kombiniert promovierte SQLite-Indizes mit einer hybriden **FTS5**-Suche über externe Inhalte – sowohl für Ramulus-Konversationen als auch für gestreamte native Agent-Sitzungen:

```sh
# Konversationen nach Stichwörtern, Workspace, Branch, Executor oder geänderter Datei durchsuchen
pnpm ramulus history search "relay provisioning" --executor codex --file remote-access.ts

# Bereinigtes Sitzungstranskript anzeigen oder als Markdown bzw. JSON exportieren
pnpm ramulus history show <session-key-or-agent-id>
pnpm ramulus history export <session-key-or-agent-id> --format markdown --out summary.md
```

## Verschlüsselte Backups (`.ramulus-backup`)

Sichern Sie Ihren Host-Zustand, Ihre Einstellungen, Ihre Library und den Companion-Speicher mit **AES-256-GCM**-verschlüsselten `.ramulus-backup`-Snapshots – lokal zeitgesteuert oder mit einem beliebigen **WebDAV**-Server synchronisiert unter **Einstellungen › System & Daten**.
