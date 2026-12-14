---
title: Companion, Plans (tâches planifiées et webhooks) et Spec
description: Transformez l'état réel du Host en compagnon expressif avec Companion, automatisez des tâches récurrentes ou déclenchées par webhook dans Plans et révisez vos changements avec Spec.
section: guides
order: 4
---

# Companion, Plans (tâches planifiées et webhooks) et Spec

[English](../../en/guides/companion-plans-spec.md)

Au-delà des fils de codage interactifs, Ramulus intègre trois destinations de première classe pour garder vos projets organisés avant, pendant et entre vos sessions de développement.

## Companion — Un compagnon vivant ancré dans l'état réel

Le Companion par défaut s'appelle **Ramulus**. Loin d'être un gadget décoratif, Companion observe l'activité réelle du Host et des Agents, dispose de son propre Workspace personnel (`role: companion`), et peut trier les mises à jour, vous rappeler les approbations en attente ou coordonner des suivis en arrière-plan pour votre compte.

- **Expressions fidèles à l'état** : les animations de Companion reflètent l'exécution réelle du Host — calme au repos, concentré en cours de travail, en attente d'attention ou hors ligne.
- **Frontière de confiance stricte** : les tours de Companion s'exécutent sous un acteur explicite `companion_turn`, avec isolation des contenus non fiables et validations exclusivement humaines pour les actions sensibles.
- **Création et personnalisation guidées** : configurez la personnalité, le résumé de mémoire, les déclencheurs et l'apparence de Companion grâce à l'assistant guidé Companion.

## Plans — Automatisations planifiées et webhooks

**Plans** permet à votre Host d'exécuter des workflows d'ingénierie récurrents ou déclenchés par événement, même lorsque la fenêtre Desktop est fermée :

- **Cadences sensibles aux fuseaux horaires IANA** : planifiez des exécutions horaires, quotidiennes, les jours ouvrés ou hebdomadaires en ciblant un Agent existant ou un nouveau modèle d'Agent dans un Workspace donné. Les passages à l'heure d'été/hiver sont traités de manière déterministe (les heures locales répétées utilisent le premier instant ; les heures inexistantes sont ignorées).
- **Politiques de reprise après veille** : décidez si un Host sortant de veille ignore les occurrences manquées ou exécute la dernière occurrence éligible.
- **Entrée Webhook publique** : associé à un Relay auto-hébergé (ou au futur Ramulus Cloud), exposez des webhooks cloisonnés `POST /hooks/:publicHookId` qui acheminent les événements GitHub, CI ou de supervision directement vers votre Host local sans exposer votre adresse IP personnelle.
- **Créneaux partagés et historique de Runs transparent** : les exécutions interactives et planifiées partagent proprement les créneaux d'exécution du Host, avec un suivi distinct de la file d'attente, de l'admission et du résultat natif.

```sh
# Consulter les Plans et déclencher ou examiner les Runs via le CLI
pnpm ramulus plan list --json
pnpm ramulus run list --limit 20 --json
```

## Spec — Workflow de spécification léger et enrichi

**Spec** fait le lien entre des idées encore floues et des Pull Requests propres :

- **Stockage bi-mode** : conservez vos Specs personnelles ou transversales globalement, ou stockez vos Specs de projet directement dans votre dépôt afin que vos coéquipiers et vos Agents partagent une source de vérité unique.
- **Revue en ligne dans la Planning Boundary** : rédigez ou révisez une Spec avec un Agent sous une clôture de portée explicite `spec` — en passant en revue les exigences, les compromis d'architecture et les tâches en ligne avant d'autoriser la moindre modification du code d'implémentation.
- **Promotion de connaissances** : les décisions de conception validées restent approuvées par un humain sous l'autorité du Host afin qu'aucun brouillon non revu ne vienne écraser silencieusement des conventions établies.
