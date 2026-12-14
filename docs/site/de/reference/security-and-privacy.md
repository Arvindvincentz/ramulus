---
title: Sicherheit, Berechtigungen & Datenschutzarchitektur
description: Wie Ramulus lokale Datenhoheit, Akteursisolation, Read-only-Schranken, den durch den OS-Schlüsselbund geschützten SecretVault und Noise-E2EE-Relays durchsetzt.
section: reference
order: 2
---

# Sicherheit, Berechtigungen & Datenschutzarchitektur

[English](../../en/reference/security-and-privacy.md)

Da Ramulus lokale Repositories, Terminals, KI-Agents, Browser und native Desktop-Steuerung koordiniert, ist Sicherheit konsequent an der **Host-Grenze** verankert – statt sich auf UI-Abfragen oder LLM-Anweisungen zu verlassen.

## Zentrale Datenschutzversprechen

1. Ramulus Core benötigt weder ein Ramulus-Konto noch verpflichtende Telemetrie. Der gewählte Host speichert Projekte und Gespräche. Gekoppelte Geräte können Kopien behalten. Agenten können Eingaben, Code, Dateien, Bilder und Ergebnisse an den gewählten Anbieter senden. Prüfe dessen Datenschutzregeln vor der Weitergabe persönlicher oder vertraulicher Daten.
2. **Keine ungefragten Änderungen im Home-Verzeichnis**: Integrierte Skills (`ramulus-env`), das Staging der Benutzer-Library und isolierte Erkennungssonden liegen ausschließlich in privaten Host-Verzeichnissen (`<RAMULUS_HOME>/...`). Ramulus verändert niemals `~/.claude`, `~/.codex`, `~/.agents` oder Ihre Git-Repositories, sofern Sie Native Sync nicht ausdrücklich aktivieren oder eine Git-Aktion ausführen.
3. **Ende-zu-Ende-verschlüsselter Fernzugriff**: Bei Verbindungen über ein selbst gehostetes Relay (`@ramulus/relay`) werden alle HTTP-Anfragen, SSE-Streams, Tokens und Medien-Frames mit dem **Noise-Protokoll** verschlüsselt und gegen den angehefteten **Ed25519**-Public-Key des Hosts geprüft. Selbst ein kompromittiertes Relay kann keinen Datenverkehr entschlüsseln.
4. Verfügbare Cloudfunktionen verarbeiten E-Mail-Adresse, Konto- und Gerätekennungen, Hosts und Nutzung. Das Relay sieht Verbindungsmetadaten. Verschlüsselte Synchronisierung und Freigaben speichern Chiffretext. Ein gehosteter Host kann Klartext verarbeiten. Wer den vollständigen Link besitzt, kann Daten lesen und kopieren. Sprachdaten können den gewählten Host oder den Sprachdienst des Systems erreichen. Bei aktivierten Benachrichtigungen erhalten verbundene Hosts Geräte-Token und Einstellungen. Gateway und APNs oder FCM können Token und reduzierte Hinweise verarbeiten. Push lässt sich in den Einstellungen deaktivieren.

## Akteursmodell & minimale harte Sicherheitsgrenzen

Jede beim Host eingehende Anfrage wird als einer von fünf expliziten Akteuren authentifiziert:

- **`local-operator`**: Lokales Loopback-Token des menschlichen Bedieners auf der Host-Maschine.
- **`browser`**: Gekoppelte Web/H5-Sitzung mit zusätzlicher Bestätigung (Step-up-Elevation) für privilegierte Änderungen.
- **`device`**: Entfernt gekoppelter Desktop-, Mobile- oder CLI-Client mit einem abgegrenzten `DeviceGrant` (Workspace-Allowlist + explizite Fähigkeits-Flags).
- **`agent`**: Sitzungsgebundenes `Ramulus-Agent`-Token, dessen aktuelle Rechte unmittelbar aus dem Agent-Datensatz abgeleitet werden (`permissionMode`, `allowedPeerHostIds` und optionales `scopeFence`).
- **`companion_turn`**: Eigener Ausführungsakteur mit geringer Vertrauensstufe für Companion und Isolation nicht vertrauenswürdiger Inhalte.

Skills liefern Anleitung und **verleihen keinerlei Berechtigungen**. Unabhängig davon, wozu ein LLM die CLI auffordert, setzt der Host harte Sicherheitsgrenzen durch:

- **Rein menschliche Steuerungsebene**: Das Beantworten nativer Agent-Berechtigungsanfragen (`agent.answer`), die Steuerung von Hooks und Zeitplänen, Library-Einstellungen & Native Sync, Wissens-Promotion / Spec-Freigabe, `project.delete`, Computer-`emergencyStop` / Fortsetzung nach Übergabe / Sicherheitseinstellungen sowie die Verwaltung von Host-Vault, Peers und Geräten können **niemals** mit einem Agent-Token aufgerufen werden.
- **Harte `read-only`-Durchsetzung**: Im Modus `read-only` blockiert der Host sämtliche schreibenden APIs, Terminals, Worktree-Änderungen und das Starten von Child-Agents – zusätzlich zur Übergabe des strengsten Read-only-Flags an den jeweiligen externen Agent.
- **Delegation und Berechtigungen** Untergeordnete Agents dürfen weder den `permissionMode` noch die Liste `allowedPeerHostIds` des übergeordneten Agents erweitern.
- **Prozess- & Sandbox-Isolation**: Electron-Main/Preload-Brücken prüfen die Herkunft des Haupt-Frames; eingebettete Browser-Gäste laufen in isolierten Partitionen ohne Node-Zugriff; GenUI-iFrames laufen unter `ramulus-sandbox://frame/<token>` mit `connect-src 'none'; object-src 'none'; frame-src 'none'`; CLI-Runner verzichten vollständig auf Shell-Interpolation (`shell: false`).

## Schutz & Bereinigung von Geheimnissen

- Die Master-Verschlüsselungsschlüssel des `SecretVault` liegen im Schlüsselbund Ihres Betriebssystems (`dev.ramulus.host.vault`).
- Registrierte Geheimnisse werden automatisch aus Logs, Befehlsfehlermeldungen, exportierten Transkripten, dem History-Suchindex und bereinigten mobilen Push-Nutzdaten entfernt.

## Sicherheitslücken melden

**Melden Sie Sicherheitslücken niemals in öffentlichen Issues oder Diskussionen.**

- [Sicherheitslücke vertraulich melden](https://github.com/ramulus-ai/ramulus/security/advisories/new) · [security@ramulus.dev](mailto:security@ramulus.dev)
- Nenne die betroffene Version, die Schritte zum Reproduzieren und die Auswirkungen.
- Wir streben eine Eingangsbestätigung privater Meldungen innerhalb von **72 Stunden** an und koordinieren eine verantwortungsvolle Offenlegung.
