---
title: Dépannage, FAQ et feuille de route
description: Solutions pour les autorisations TCC macOS, les bacs à sable Linux, la détection du PATH des Agents, la reprise de reçu sur tour inconnu et la FAQ Open-Core vs Ramulus Cloud.
section: reference
order: 3
---

# Dépannage, FAQ et feuille de route

[English](../../en/reference/troubleshooting.md)

## Contrôle rapide de santé

Commencez tout diagnostic en lançant l'outil intégré dans **Paramètres › Diagnostic système et données** ou depuis le terminal :

```sh
pnpm ramulus doctor --json
pnpm ramulus status --json
pnpm ramulus agents
```

## Problèmes courants et solutions

### 1. CLI d'Agent externe non détecté ou obsolète

- Vérifiez que l'exécutable est accessible dans votre shell de connexion (`which claude`, `which codex`, `which opencode`).
- Forcez une nouvelle détection via `pnpm ramulus agents refresh`.
- Si vous avez installé un CLI dans un emplacement personnalisé hors du `PATH` standard ou de `~/.local/bin`, pointez directement vers lui avec `RAMULUS_AGENT_<ID>_BIN=/path/to/binary`.

### 2. Autorisations macOS (Accessibilité, Enregistrement de l'écran, Réseau local)

- Ouvrez **Paramètres › Autorisations système** dans Desktop pour consulter en direct l'état des autorisations TCC macOS et accéder directement au bon panneau des Réglages Système.
- Lorsque vous compilez localement depuis les sources, exécutez une fois `pnpm --filter @ramulus/desktop setup:mac-cert` avant `package:local` afin que les autorisations TCC macOS et les ACL du trousseau restent stables d'une recompilation à l'autre sans redemander l'accès à chaque fois.

### 3. Erreur de bac à sable Electron sur Linux Desktop (`zygote` / `SIGTRAP`)

- Dans des conteneurs Linux minimaux ou des environnements dépourvus d'espaces de noms utilisateur Chromium, utilisez plutôt le workflow autonome Host + Web/H5 (`pnpm start:web` + `pnpm ramulus host pair`) au lieu de désactiver le bac à sable d'Electron.

### 4. Un Agent affiche l'état `unknown` ou le CLI renvoie le code de sortie `6`

- Le code de sortie `6` (`outcome_unknown`) signifie que la commande a été envoyée, mais que la réponse s'est perdue avant réception de la confirmation.
- **Ne relancez jamais aveuglément** la commande de mutation. Inspectez d'abord le reçu durable d'origine :

```sh
pnpm ramulus receipt get <command-id> --json
```

- Une fois que vous avez vérifié ce qui s'est réellement passé sur le Host, levez proprement le verrou de sûreté depuis le bandeau de reprise du Workbench ou via le CLI.

### 5. Mises à niveau locales de `host.db` entre versions

- Depuis la base de schéma `v17` (actuellement `v27`), le Host crée automatiquement une sauvegarde tournante cohérente WAL avant migration (`VACUUM INTO`) avant d'appliquer les migrations séquentielles, avec annulation atomique en cas d'échec d'une étape. Vous n'avez pas besoin d'effacer `~/.ramulus` lors d'une mise à niveau.

## Foire aux questions (FAQ)

### Ramulus nécessite-t-il un compte cloud ou un abonnement ?

Non. Ramulus Core est **open source sous licence Apache-2.0** (avec `native/computer/` sous licence **MIT**) et fonctionne à 100 % en local avec vos propres CLI d'Agents externes, en LAN, via Tailscale et avec un Relay Docker auto-hébergé.

### Quelle est la différence entre Ramulus Core et Ramulus Cloud ?

- **Ramulus Core (gratuit, open source)** : Desktop, Mobile, Web/H5 et CLI complets, au moins 21 adaptateurs d'Agents, Custom ACP, Worktrees, Orchestration, Companion, Plans, Spec, Library, Browser, Computer, Host local et Relay E2EE auto-hébergé mono-instance.
- **Ramulus Cloud (service managé à venir)** : cluster Relay E2EE mondial multi-région (sans VPS ni configuration de domaine), notifications push officielles APNs/FCM sans configuration, découverte automatique des Hosts au niveau du compte et synchronisation/sauvegarde E2EE multi-appareils, Hosts sandbox hébergés 24h/24 et 7j/7 dans le cloud, ainsi que contrôles SSO/RBAC/Audit pour les entreprises.

### Ramulus stocke-t-il mon code ou mes prompts, ou entraîne-t-il des modèles dessus ?

Ramulus Core fonctionne sans compte Ramulus ni télémétrie obligatoire. Le Host choisi conserve projets et conversations. Les appareils associés peuvent garder des copies. Les agents peuvent envoyer instructions, code, fichiers, images et résultats au fournisseur configuré. Consultez sa politique avant de partager des données personnelles ou confidentielles. [Sécurité, autorisations et architecture de confidentialité](security-and-privacy.md)

## Téléchargements et aide

- [GitHub Releases](https://github.com/ramulus-ai/ramulus/releases) · [Télécharger Ramulus ou le lancer depuis les sources](../getting-started/quickstart.md)
- [Questions et idées](https://github.com/ramulus-ai/ramulus/discussions) · [GitHub Issues](https://github.com/ramulus-ai/ramulus/issues)
- [Signaler une faille en privé](https://github.com/ramulus-ai/ramulus/security/advisories/new) · [security@ramulus.dev](mailto:security@ramulus.dev)
