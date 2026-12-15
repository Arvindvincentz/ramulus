---
title: Ramulus Browser et contrôle Computer
description: Automatisez les pages web avec Ramulus Browser et contrôlez les fenêtres et écrans existants avec Ramulus Computer.
section: guides
order: 5
---

# Ramulus Browser et contrôle Computer

[English](../../en/guides/browser-and-computer.md)

Les Agents de codage ne s'arrêtent pas aux tests dans le terminal. Ramulus intègre directement **Ramulus Browser** et **Ramulus Computer** au Host afin que vous et vos Agents puissiez inspecter des interfaces réelles, reproduire des bugs visuels, vérifier des mises en page selon plusieurs résolutions et reprendre la main en douceur sur une connexion ou une boîte de dialogue système.

## Ramulus Browser

Le Host utilise l’un des deux moteurs de navigateur suivants :

- **`desktop_bridge`** — Invités `<webview>` Electron isolés dans Desktop (partitions `persist:ramulus-browser-*`, preloads invités dépouillés, aucun accès Node) avec DevTools, inspection d'éléments en direct, découverte des serveurs de développement locaux et import de cookies/favoris.
- **`headless_cdp`** — Sessions Chromium CDP rapides et isolées pour les serveurs sans écran, les contrôles d'interface automatisés, la télémétrie DOM/console/réseau et les captures d'écran.

Fonctionnalités clés disponibles dans l'interface Workbench comme via le CLI `ramulus browser` :

- **Snapshots interactifs compacts `@eN`** et actions groupées (`click`, `type`, `select`, `wait`, `screenshot`, capture console et réseau).
- **Co-Pilot et reprise sur canevas mobile** : regardez un Agent piloter une page en temps réel ou prenez la main immédiatement depuis Desktop ou Mobile lorsqu'une connexion interactive, une 2FA ou une vérification visuelle requiert une action humaine.

## Ramulus Computer (pilote natif Rust sous licence MIT)

**Ramulus Computer** (`native/computer/`, licence MIT, fork indépendant du cœur `libs/cua-driver/rust` de [`trycua/cua`](https://github.com/trycua/cua)) offre aux Agents et aux appareils distants appairés un contrôle structuré et sûr des applications natives macOS, Windows et Linux :

- **Choisir la cible** : exécutez `ramulus computer targets --json` et vérifiez l’application, le titre et l’identifiant de la fenêtre. Ne choisissez un écran que pour partager tout son contenu.
- **Saisie Accessibilité (AX) en arrière-plan d'abord** : inspectez les arbres d'accessibilité natifs et agissez via des jetons liés aux snapshots, des menus natifs ou des coordonnées de fenêtre exactes avant d'envisager toute saisie au premier plan.
- **Diffusion média en direct à trois voies** : observez et pilotez une fenêtre ou un écran jusqu'à 120 FPS (H.264 / WebSocket / ABR HTTP) depuis Desktop, Web/H5 ou téléphone avec un **curseur gestuel mobile** dédié.
- **Garde-fous de sécurité stricts** :
  - Contrôle par bail humain/Agent (`ramulus computer control take` / `release`) avec protections `geometryEpoch`.
  - Blocage automatique des champs de mot de passe et données sensibles, et rideau de confidentialité de l'écran physique (activable uniquement par un humain).
  - **Arrêt d'urgence** instantané et reprise après **passation humaine** strictement réservés aux opérateurs humains.
  - Enregistrement de sessions MP4 pour une vérification visuelle auditable de l'automatisation GUI.

### Attribution open source

Le pilote natif Rust sous `native/computer/` provient d'un fork indépendant sous licence MIT de [`trycua/cua`](https://github.com/trycua/cua) (`libs/cua-driver/rust`, Copyright (c) 2025 Cua AI, Inc.), sur lequel Ramulus ajoute ses couches de streaming, de baux de contrôle et de Workbench. L'ensemble des mentions de copyright MIT d'origine est conservé dans [`THIRD_PARTY_NOTICES.md`](https://github.com/ramulus-ai/ramulus/blob/main/THIRD_PARTY_NOTICES.md). Ramulus est un projet indépendant, sans affiliation ni approbation de Cua AI, Inc.
