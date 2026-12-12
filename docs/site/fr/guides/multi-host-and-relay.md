---
title: Multi-Host, appairage mobile et Relay auto-hébergé
description: Connectez Desktop, Mobile, Web/H5 et CLI à plusieurs Hosts via LAN, Tailscale ou un Relay Noise E2EE déployé en une seule commande Docker.
section: guides
order: 6
---

# Multi-Host, appairage mobile et Relay auto-hébergé

[English](../../en/guides/multi-host-and-relay.md)

Dès l'origine, Ramulus repose sur une **topologie M:N** réunissant **une UI multi-appareils unifiée** et **une logique Host unique**, pour relier Desktop, Tablette, iOS/Android, H5/Web/PWA et CLI à plusieurs Hosts (ordinateur, station de travail, serveurs cloud et futurs Hosts hébergés).

## Ce que vous pouvez faire depuis Mobile, Tablette et `ramulus.app`

Tous les clients partageant le même contrat Host et `@ramulus/client`, l'app mobile ou la PWA instantanée **[`ramulus.app`](https://ramulus.app)** offre une vraie parité de travail :

- **Approbations et réponses en un geste** — Validez les permissions natives et répondez aux questions d'agents instantanément.
- **Exploration de fichiers réels** — Parcourez l'arborescence et le code source directement sur votre Host distant.
- **Rendu et aperçus riches** — Lisez code coloré, Markdown, documents et artefacts HTML / React en direct.
- **Generative UI (`GenUI`) interactif** — Manipulez graphiques, comparatifs et cartes de décision directement sur écran tactile.
- **Revue complète des diffs** — Vérifiez les Git Diffs virtualisés et modifications Worktree en mobilité.
- **Orchestration récursive d'Agents** — Lancez, orientez, bifurquez et suivez vos agents coordonnés, ou reprenez la main sur Browser et Computer.

## Trois routes de transport (basculement automatique)

Lorsqu'un appareil appairé se connecte à un Host distant, Ramulus sélectionne automatiquement la meilleure route par ordre de proximité et de latence :

1. **LAN** — Connexion directe sur le même réseau Wi-Fi ou sous-réseau local privé.
2. **Tailscale** — Route maillée WireGuard directe au sein de votre tailnet privé.
3. **Relay E2EE auto-hébergé (`@ramulus/relay`)** — Tunnel WebSocket chiffré zéro confiance sur Internet public reposant sur le **protocole Noise** (`@ramulus/relay-transport`). Le Relay ne fait que transmettre des trames chiffrées opaques et ne voit jamais en clair les requêtes HTTP, jetons, transcriptions ou flux d'écran.

Modifiez la préférence de route à tout moment par Host :

```sh
pnpm ramulus host use studio --route auto      # LAN -> Tailscale -> Relay
pnpm ramulus host use studio --route tailscale # Épingler une route précise
```

## Appairer un autre appareil ou un téléphone

Chaque invitation est explicitement limitée selon le principe du moindre privilège à des Workspaces et des capacités précis — jamais en tout ou rien :

```sh
# 1. Sur la machine Host : émettre une invitation unique à portée limitée
pnpm ramulus host invite \
  --workspace ws-abc123 \
  --capability read \
  --relay

# 2. Sur la machine réceptrice (CLI) : vérifier l'empreinte Ed25519 du Host et confirmer
pnpm ramulus host add studio --invite-stdin < invitation.txt
pnpm ramulus host add --confirm <review-id>

# 3. Auditer ou révoquer les appareils appairés à tout moment depuis le Host émetteur
pnpm ramulus host devices --json
pnpm ramulus host revoke <grant-id>
```

Sur Mobile ou Desktop, ouvrez **Paramètres › Host et connexions** pour scanner le QR code ou coller directement une invitation.

## Déployer un Relay auto-hébergé en une commande (Docker + HTTPS automatique)

Déployez votre propre Relay E2EE avec certificats TLS Let's Encrypt automatiques (via Caddy) et interface Web/H5 mobile sans installation en option (`https://relay.yourdomain.com/invite#<payload>`) :

```sh
RELAY_DOMAIN=relay.yourdomain.com \
RAMULUS_RELAY_MASTER_SECRET="$(openssl rand -base64 36 | tr '+/' '-_' | tr -d '=')" \
RAMULUS_RELAY_ENROLLMENT_KEY="your-private-enrollment-key" \
docker compose -f apps/relay/docker-compose.yml up -d --build
```

- **Provisionnement automatique Ed25519 sans état** : aucune base de données requise. Les Hosts signent `POST /v1/provision` avec leur clé d'identité Ed25519 pour recevoir des identifiants déterministes qui survivent aux redémarrages du Relay.
- **Accès Web/H5 sans installation** : ouvrez [ramulus.app](https://ramulus.app) depuis n'importe quel navigateur (ou activez `RAMULUS_RELAY_WEB_DIST`) pour scanner le QR code d'un Host sur Noise E2EE — sans Tailscale ni installation d'application native.
- **Ramulus Cloud Relay** : vous ne souhaitez pas gérer un VPS, un nom de domaine ou des certificats push APNs/FCM ? Découvrez le Relay E2EE multi-région managé et le push mobile sans configuration dans [Ramulus Cloud](https://ramulus.dev/fr/cloud/).

## Délégation d'Agents entre Hosts

Avec un `PeerHostBinding` approuvé par l'opérateur (`ramulus host peer add`), un Agent coordinateur sur votre ordinateur portable peut déléguer du travail vers un Workspace sur un serveur de build distant tout en respectant des listes blanches zéro confiance (`--allow-peer <host-id>`) :

```sh
pnpm ramulus agent create \
  --profile coordinator \
  --allow-peer host-linux-gpu \
  --workspace ws-local \
  --executor codex
```
