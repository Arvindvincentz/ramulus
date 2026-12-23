---
title: Présentation de Ramulus
description: "Ramulus est un environnement de développement libre pour gérer les agents de programmation, les espaces de travail et les arbres Git sur plusieurs appareils."
section: getting-started
order: 1
---

# Présentation de Ramulus

[English](../en/index.md)

## Puis-je piloter les agents depuis mon téléphone ?

Oui. Associez votre téléphone à l’ordinateur qui exécute Ramulus Host. Confiez des [tâches en parallèle](guides/orchestration.md) à [Codex et Claude Code](agents/overview.md) dans des arbres de travail Git distincts. Vous pouvez examiner les modifications et approuver des commandes sur votre téléphone.

## Où mon code s’exécute-t-il ?

Les interfaces en ligne de commande des agents et les terminaux fonctionnent sur le Host. Gardez cet ordinateur connecté et évitez la mise en veille. Un agent peut transmettre vos instructions, du code et les résultats des outils au [fournisseur du modèle choisi](reference/security-and-privacy.md).

## Comment démarrer ?

Vous pouvez [lancer une PWA locale avec npm](getting-started/quickstart.md#npm), associer un ordinateur depuis [ramulus.app](https://ramulus.app) ou télécharger l’application de bureau.

## Fonctionnalités

- **Orchestration** — Un agent peut déléguer une tâche à un autre espace de travail, puis le destinataire peut la subdiviser. Le graphe d’orchestration ordonne les tâches selon leurs dépendances. Les branches indépendantes peuvent s’exécuter en parallèle.
- **Arborescence** — La barre latérale gauche regroupe les espaces et arbres de travail Git par projet. Chaque agent donne accès à ses sous-agents, ses sessions de navigation et ses terminaux.
- **Affichage fractionné** — La conversation, les modifications et les résultats des tests peuvent rester visibles ensemble. Sur téléphone, les deux volets sont empilés en portrait et juxtaposés en paysage si la largeur le permet.
- **Intégrations natives** — Ramulus prend en charge au moins 21 agents, dont Codex, Claude Code et Gemini CLI, via leurs propres interfaces en ligne de commande et protocoles. Les comptes et procédures d’approbation restent les mêmes.
- **Extensions** — Par défaut, les compétences intégrées se chargent depuis des répertoires privés propres à chaque session. La bibliothèque permet d’attribuer des compétences, des serveurs MCP et des instructions par agent et par espace de travail.
- **Synchronisation native** — Activée par défaut, elle écrit les éléments gérés dans les fichiers de configuration des outils. Les attributions sont consultables à l’avance. Il est possible de vérifier les conflits, de restaurer une sauvegarde ou de désactiver la synchronisation.
- **Navigateur et Computer Use** — Les agents peuvent vérifier des pages Web et manipuler les fenêtres autorisées. L’utilisateur peut reprendre la main.
- **Interface générative (GenUI)** — Des cartes interactives isolées dans la conversation affichent des graphiques, des tableaux comparatifs et des formulaires.

## Choisissez votre parcours

| Objectif | Commencer ici |
| --- | --- |
| Télécharger Ramulus ou le lancer avec npm ou depuis les sources | [Démarrage rapide](getting-started/quickstart.md) |
| Comprendre Host, Project, Workspace, Worktree et Agent | [Concepts clés et modèle de travail](getting-started/work-model.md) |
| Connecter Claude Code, Codex, OpenCode ou un Agent Custom ACP | [Au moins 21 Agents externes intégrés](agents/overview.md) |
| Faire travailler des Agents en parallèle sur des Worktrees Git empilés | [Workbench et Worktrees Git](guides/workbench-and-worktrees.md) |
| Coordonner des DAG multi-agents, des forks et des paquets de contexte | [Orchestration multi-agents](guides/orchestration.md) |
| Appairer votre téléphone ou déployer un Relay E2EE auto-hébergé | [Multi-Host et Relay auto-hébergé](guides/multi-host-and-relay.md) |
| Consulter les options CLI, les codes de sortie et le Pinned Agent Mode | [Référence CLI](reference/cli.md) |
| Examiner les lignes rouges d'autorisation et les garanties de chiffrement | [Sécurité, autorisations et confidentialité](reference/security-and-privacy.md) |

## Code source ouvert et auto-hébergement

Tout le code de Ramulus est disponible sur [GitHub](https://github.com/ramulus-ai/ramulus). Le Host, les clients et le relais sont sous licence [Apache 2.0](https://github.com/ramulus-ai/ramulus/blob/main/LICENSE). Le pilote natif, dérivé de [Cua](https://github.com/trycua/cua), conserve la licence [MIT](https://github.com/ramulus-ai/ramulus/blob/main/native/computer/LICENSE.md). Reliez plusieurs machines par réseau local, Tailscale ou un relais auto-hébergé chiffré de bout en bout.
