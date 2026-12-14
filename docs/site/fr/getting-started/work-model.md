---
title: Concepts clés et modèle de travail
description: Comprenez la hiérarchie Host → Project → Workspace / Worktree → Agent de Ramulus, les états du cycle de vie et l'autorité transactionnelle local-first.
section: getting-started
order: 3
---

# Concepts clés et modèle de travail

[English](../../en/getting-started/work-model.md)

Chaque workflow dans Ramulus — qu'il soit lancé depuis Desktop, Mobile, Web/H5, le CLI ou une tâche planifiée dans Plans — repose sur un modèle de responsabilité unique et clair :

```text
Host (machine locale ou distante)
└── Project (groupe logique, éventuellement CompositeProject multi-Host)
    └── Workspace (un répertoire réel ou Worktree Git sur un Host)
        └── Agent (une conversation continue et une session native)
            └── Child Agent (sous-tâche déléguée dans le même Workspace ou sur un Workspace pair)
```

## Les cinq entités fondamentales

| Entité | Propriété et durée de vie | Ce qu'elle représente |
| --- | --- | --- |
| **Host** | Une machine (`~/.ramulus` par défaut) | Le service local faisant autorité (`@ramulus/host`) qui possède l'état SQLite (`host.db`), le `SecretVault`, les processus Agent, les terminaux, le planificateur Plans, ainsi que les pilotes Browser et Computer. Chaque ressource porte une identité qualifiée par sa source `(hostId, dataEpoch, id)`. |
| **Project** | Conteneur logique | Regroupe des Workspaces liés — comme le checkout principal d'un dépôt avec ses Worktrees actifs, ou plusieurs microservices. Un Project personnel intégré rassemble votre Workspace d'accueil et celui de votre Companion. |
| **Workspace** | Lié à exactement un Host et un répertoire | Un répertoire réel sur disque (dossier simple, dépôt Git ou Worktree Git empilé). Un répertoire n'est enregistré qu'une seule fois ; le rouvrir ramène au Workspace existant. Vous pouvez déplacer un Workspace entre Projects sans perdre vos fichiers ni l'historique des Agents. |
| **Agent** | Lié à un seul Workspace pour toute sa durée de vie | Une conversation continue portée par un adaptateur d'Agent externe (`codex`, `claude`, `opencode`, `agy`, etc.). Les brouillons de nouveaux Agents restent locaux jusqu'à l'envoi du premier message. |
| **Run & Plan** | Détenus par le Host du Workspace | Enregistrements d'exécution durables pour les tours interactifs comme pour les automatisations planifiées. Les Plans continuent de se déclencher à l'heure prévue même lorsque l'interface Desktop ou Mobile est fermée. |

## États du cycle de vie d'un Agent et badges d'attention

Ramulus expose l'état réel de l'exécution en toute transparence, au lieu de tout réduire à un simple indicateur de chargement :

- **États actifs** : `pending` (admis, démarrage en cours), `running` (diffusion de sortie ou appels d'outils en cours), `waiting` (en attente d'un Agent enfant, d'une approbation d'autorisation ou d'une réponse utilisateur).
- **États stabilisés** : `idle` (prêt pour le tour suivant), `done` (sous-agent ou tâche explicitement terminé), `paused`, `interrupted`, `failed`.
- **État de sûreté — `unknown`** : affiché lorsqu'un plantage, un redémarrage ou une réponse réseau perdue empêche le Host de confirmer qu'une commande externe a bien abouti. Ramulus ne rejoue jamais silencieusement des effets de bord ambigus ; il affiche l'identifiant de commande et les éléments de reprise afin que vous puissiez vérifier la situation et lever explicitement le verrou.
- **Badges d'attention** : `approval` (demande d'autorisation native en attente de votre décision), `question` (question structurée posée par l'Agent), `failure` (erreur de tour) et `review` (travail terminé prêt à être relu).

## Clients local-first sous autorité du Host

1. **Rendu local instantané** — Les préférences, la mise en page de l'interface, les brouillons et les projections IndexedDB restent locaux afin que Desktop, Mobile et Web/H5 s'affichent immédiatement au démarrage et demeurent consultables lors de brèves déconnexions.
2. **Le Host détient la vérité validée** — Chaque écriture passe par une commande Host idempotente dotée d'un `commandId` généré côté client et d'un reçu durable enregistré dans une transaction SQLite. Si une réponse se perd en cours de route, le client récupère le résultat exact d'origine via `ramulus receipt get <commandId>` au lieu de dupliquer l'action.
3. **Interface Desktop ≠ processus Host** — Fermer la fenêtre Desktop laisse le Host géré actif afin que les Agents en cours d'exécution, les Plans programmés et les connexions mobiles appairées continuent de fonctionner. Utilisez **Paramètres › Host** ou `ramulus host restart --when-idle` pour une maintenance sûre et sans interruption.

## Ramifier votre travail : Agents enfants vs Forks

- **Agent enfant** (`delegation` / sous-agent) : créé pour résoudre une sous-tâche délimitée en parallèle (éventuellement dans un Worktree frère ou sur un Host pair autorisé). Il renvoie un rapport structuré à son parent.
- **Fork** (`forkOf`) : conversation sœur créée à partir d'un tour existant pour explorer une piste d'implémentation alternative sans polluer le fil d'origine. Prend en charge le fork natif du protocole lorsqu'il est exposé, et un fork transparent avec transfert de contexte dans tous les autres cas.
- **Archivage** : les Agents stabilisés peuvent être archivés en lecture seule tout en conservant un historique intégralement interrogeable dans **History**. Les Agents actifs ou en attente sont protégés contre tout archivage accidentel.
