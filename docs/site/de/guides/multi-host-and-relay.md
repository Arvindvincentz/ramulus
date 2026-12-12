---
title: Multi-Host, Mobile-Pairing & selbst gehostetes Relay
description: Verbinden Sie Desktop, Mobile, Web/H5 und CLI über LAN, Tailscale oder ein per Ein-Befehl-Docker bereitgestelltes Noise-E2EE-Relay mit mehreren Hosts.
section: guides
order: 6
---

# Multi-Host, Mobile-Pairing & selbst gehostetes Relay

[English](../../en/guides/multi-host-and-relay.md)

Ramulus ist von Grund auf für eine **M:N-Topologie** mit **einer einheitlichen Multi-Geräte-UI** und **einer Host-Logik** gebaut und verbindet Desktop, Tablet, iOS/Android, H5/Web/PWA und CLI sicher mit mehreren Hosts (Laptop, Workstation, Cloud-Server und künftige verwaltete Hosts).

## Was auf Smartphone, Tablet und `ramulus.app` möglich ist

Da alle Clients denselben Host- und `@ramulus/client`-Vertrag nutzen, bieten die Mobile-App und die ohne Installation nutzbare PWA **[`ramulus.app`](https://ramulus.app)** echte Funktionsparität:

- **Freigaben per Fingertipp** — Bestätigen Sie native Tool-Berechtigungen und Rückfragen sofort.
- **Echte Dateien durchsuchen** — Navigieren Sie durch Projektordner und Quellcode direkt auf dem entfernten Host.
- **Vielfältiges Rendering & Vorschau** — Code, Markdown, Dokumente sowie Live-HTML-/React-Artefakte direkt betrachten.
- **Interaktives Generative UI (`GenUI`)** — Diagramme, Vergleiche und Entscheidungskarten direkt am Touchscreen bedienen.
- **Vollständige Diff-Prüfung** — Virtualisierte Git-Diffs und Worktree-Änderungen bequem unterwegs prüfen.
- **Rekursive Orchestration-Agents steuern** — Multi-Agent-Workflows starten, forken, überwachen und bei Bedarf Browser oder Computer übernehmen.

## Drei Transportrouten (automatisches Failover)

Verbindet sich ein gekoppeltes Gerät mit einem entfernten Host, wählt Ramulus die Route automatisch nach Nähe und Latenz aus:

1. **LAN** – Direkte Verbindung im selben WLAN oder lokalen privaten Subnetz.
2. **Tailscale** – Direkte WireGuard-Mesh-Route über Ihr privates Tailnet.
3. **Selbst gehostetes E2EE-Relay (`@ramulus/relay`)** – Zero-Trust-verschlüsselter WebSocket-Tunnel über das öffentliche Internet auf Basis des **Noise-Protokolls** (`@ramulus/relay-transport`). Das Relay leitet ausschließlich undurchsichtige verschlüsselte Frames weiter und sieht niemals Klartext-HTTP-Anfragen, Tokens, Transkripte oder Bildschirm-Streams.

Die bevorzugte Route lässt sich pro Host jederzeit überschreiben:

```sh
pnpm ramulus host use studio --route auto      # LAN -> Tailscale -> Relay
pnpm ramulus host use studio --route tailscale # Bestimmte Route festlegen
```

## Ein weiteres Gerät oder Smartphone koppeln

Jede Einladung ist nach dem Prinzip minimaler Rechte ausdrücklich auf bestimmte Workspaces und Fähigkeiten begrenzt – niemals „alles oder nichts“:

```sh
# 1. Auf dem Host: eine einmalige Einladung mit definiertem Umfang ausstellen
pnpm ramulus host invite \
  --workspace ws-abc123 \
  --capability read \
  --relay

# 2. Auf dem empfangenden Gerät (CLI): Ed25519-Fingerabdruck des Hosts prüfen und bestätigen
pnpm ramulus host add studio --invite-stdin < invitation.txt
pnpm ramulus host add --confirm <review-id>

# 3. Gekoppelte Geräte jederzeit auf dem ausstellenden Host prüfen oder widerrufen
pnpm ramulus host devices --json
pnpm ramulus host revoke <grant-id>
```

Öffnen Sie in der Mobile- oder Desktop-Oberfläche **Einstellungen › Host & Verbindungen**, um den QR-Code zu scannen oder eine Einladung direkt einzufügen.

## Selbst gehostetes Relay mit einem Befehl (Docker + automatisches HTTPS)

Stellen Sie Ihr eigenes E2EE-Relay mit automatischem Let's-Encrypt-TLS (über Caddy) und optionaler installationsfreier Mobile-Web/H5-Shell (`https://relay.yourdomain.com/invite#<payload>`) bereit:

```sh
RELAY_DOMAIN=relay.yourdomain.com \
RAMULUS_RELAY_MASTER_SECRET="$(openssl rand -base64 36 | tr '+/' '-_' | tr -d '=')" \
RAMULUS_RELAY_ENROLLMENT_KEY="your-private-enrollment-key" \
docker compose -f apps/relay/docker-compose.yml up -d --build
```

- **Zustandsloses Ed25519-Auto-Provisioning**: Keine Datenbank erforderlich. Hosts signieren `POST /v1/provision` mit ihrem Ed25519-Identitätsschlüssel und erhalten deterministische Zugangsdaten, die Relay-Neustarts überdauern.
- **Web/H5-Zugriff ohne Installation**: Öffnen Sie [ramulus.app](https://ramulus.app) in jedem Browser (oder aktivieren Sie `RAMULUS_RELAY_WEB_DIST`), um einen Host-QR-Code direkt über Noise-E2EE zu verbinden – ohne Tailscale oder Store-Installation.
- **Ramulus Cloud Relay**: Sie möchten keinen eigenen VPS, keine Domain und keine APNs-/FCM-Push-Zertifikate verwalten? Verwaltetes Multi-Region-E2EE-Relay und konfigurationsfreier mobiler Push stehen über [Ramulus Cloud](https://ramulus.dev/de/cloud/) bereit.

## Host-übergreifende Agent-Delegation

Mit einem vom Bediener freigegebenen `PeerHostBinding` (`ramulus host peer add`) kann ein koordinierender Agent auf Ihrem Laptop Arbeit an einen Workspace auf einem entfernten Build-Server delegieren und dabei Zero-Trust-Allowlists (`--allow-peer <host-id>`) einhalten:

```sh
pnpm ramulus agent create \
  --profile coordinator \
  --allow-peer host-linux-gpu \
  --workspace ws-local \
  --executor codex
```
