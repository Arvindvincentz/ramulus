---
title: Présentation de Ramulus
description: Environnement de travail local-first pour connecter, orchestrer et gérer nativement plus de 18 Agents de codage IA externes sur Desktop, Web, Mobile et CLI.
section: getting-started
order: 1
---

# Présentation de Ramulus

[English](../en/index.md)

**Ramulus** a été pensé dès le premier jour pour relier **tous vos appareils**—téléphone, tablette, ordinateur, serveurs cloud auto-hébergés, plusieurs Hosts et futures machines hébergées—avec **Codex, Claude Code, Antigravity, Pi, Oh My Pi (omp) et plus de 18 Agents externes** grâce à **une UI multi-appareils unifiée** et **une logique Host unique**.

Disponible sur **Desktop (macOS / Windows / Linux)**, **iOS & Android**, **H5 / Web / PWA** et **CLI**, ainsi que via la PWA cloud sans installation **[`ramulus.app`](https://ramulus.app)**. Il réunit intégration native, orchestration récursive d'agents, automatisation et visibilité complète, soin UI/UX et cartes interactives **Generative UI (GenUI)**.

## Pourquoi Ramulus

- **Intégration native et peu intrusive des Agents** — Adaptateurs de première classe pour **18 Agents externes intégrés** (Codex, Claude Code, Antigravity, Pi, OpenCode, Gemini CLI, Grok Build, GitHub Copilot CLI, Kiro, Kimi Code, CodeBuddy, Hermes Agent, Cline, Oh My Pi, Goose, Devin, Qoder et DeepSeek Harness), plus les **Agents Custom ACP** et l'**ACP Registry** officiel. Ramulus ne modifie jamais `~/.claude`, `~/.codex` ni vos dépôts, sauf si vous activez explicitement Native Sync.
- **Une seule autorité Host, quatre surfaces clientes** — Chaque client — Electron Desktop, Capacitor iOS/Android Mobile, Vite PWA Web/H5 et le CLI `ramulus` — communique avec le **Host** via le même SDK typé `@ramulus/client` en HTTP et Server-Sent Events (SSE).
- **Une véritable orchestration, pas de simples onglets de chat** — Organisez votre travail selon `Project → Workspace / Worktree → Agent`, lancez des Agents enfants récursifs et des DAG, visualisez les dépendances dans le Coordination Graph, effectuez des forks natifs ou avec transfert de contexte, et planifiez des exécutions autonomes dans Plans.
- **Surfaces d'exécution intégrées** — Inspectez et automatisez des applications web avec **Ramulus Browser** (snapshots `@eN`, Co-Pilot, reprise de contrôle depuis le canevas mobile) et pilotez des applications GUI natives sur des écrans virtuels HiDPI grâce au pilote Rust **Ramulus Computer** sous licence MIT.
- **Local-first et privé par défaut** — Votre code, vos transcriptions, votre base SQLite (`host.db`) et votre `SecretVault` adossé au trousseau du système restent sur votre machine. L'accès distant fonctionne en LAN, via Tailscale ou par un Relay auto-hébergé chiffré de bout en bout par le protocole Noise, où le serveur relais ne voit jamais le trafic en clair.

## Choisissez votre parcours

| Objectif | Commencer ici |
| --- | --- |
| Télécharger Ramulus ou le lancer avec npm ou depuis les sources | [Démarrage rapide](getting-started/quickstart.md) |
| Comprendre Host, Project, Workspace, Worktree et Agent | [Concepts clés et modèle de travail](getting-started/work-model.md) |
| Connecter Claude Code, Codex, OpenCode ou un Agent Custom ACP | [Plus de 18 Agents externes intégrés](agents/overview.md) |
| Faire travailler des Agents en parallèle sur des Worktrees Git empilés | [Workbench et Worktrees Git](guides/workbench-and-worktrees.md) |
| Coordonner des DAG multi-agents, des forks et des paquets de contexte | [Orchestration multi-agents](guides/orchestration.md) |
| Appairer votre téléphone ou déployer un Relay E2EE auto-hébergé | [Multi-Host et Relay auto-hébergé](guides/multi-host-and-relay.md) |
| Consulter les options CLI, les codes de sortie et le Pinned Agent Mode | [Référence CLI](reference/cli.md) |
| Examiner les lignes rouges d'autorisation et les garanties de chiffrement | [Sécurité, autorisations et confidentialité](reference/security-and-privacy.md) |

## Open Core et état du projet

Ramulus Core est open source sur [GitHub (`ramulus-ai/ramulus`)](https://github.com/ramulus-ai/ramulus) sous licence **Apache License 2.0** (le pilote natif multiplateforme sous `native/computer/` étant un fork de [`trycua/cua`](https://github.com/trycua/cua) sous licence **MIT**). Ouvrez le Workbench Web/H5 sans installation à tout moment sur [ramulus.app](https://ramulus.app), ou rejoignez la liste d'attente sur [ramulus.dev](https://ramulus.dev/fr/#waitlist) pour les installateurs signés et **Ramulus Cloud** (Relay E2EE multi-région managé, notifications push mobiles sans configuration, synchronisation E2EE multi-appareils et Hosts sandbox hébergés).
