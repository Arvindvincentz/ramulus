---
title: Référence CLI et contrat d'automatisation
description: Vue complète des 33 familles de commandes CLI de Ramulus, de l'enveloppe JSON, des codes de sortie déterministes 0-6, du Pinned Agent Mode et des URI ramulus://.
section: reference
order: 1
---

# Référence CLI et contrat d'automatisation

[English](../../en/reference/cli.md)

Le **CLI `ramulus`** (`@ramulus/cli`) est un client de première classe reposant sur `@ramulus/client` — utilisant exactement le même contrat HTTP/SSE avec le Host que Desktop, Mobile et Web/H5. Il prend en charge aussi bien une sortie terminal localisée pour les humains (`en` / `zh-CN`) que des enveloppes JSON strictement déterministes en anglais pour les scripts et l'auto-orchestration des Agents.

## Utiliser le lanceur npm

Après [installation](../getting-started/quickstart.md#npm), remplacez `ramulus` par `ramulus-ai cli` au début des exemples suivants. Le paquet npm nommé `ramulus` appartient à un autre projet.

```sh
npm install -g --ignore-scripts https://github.com/ramulus-ai/ramulus/releases/download/npm-v0.1.0-beta.2/ramulus-ai-0.1.0-beta.2.tgz
```

Lancez la première commande dans un terminal et les deux autres dans un second terminal. Gardez les liens d’appairage confidentiels.

```sh
ramulus-ai serve
ramulus-ai cli --help
ramulus-ai project list --json
```

### Paquets pour les développeurs

- Automatisation locale · [`@ramulus-ai/sdk`](https://github.com/ramulus-ai/ramulus/blob/main/scripts/npm/developer/sdk/README.md)
- Auto-hébergement · [`@ramulus-ai/relay`](https://github.com/ramulus-ai/ramulus/blob/main/scripts/npm/developer/relay/README.md)
- Agents ACP personnalisés · [`@ramulus-ai/create-plugin`](https://github.com/ramulus-ai/ramulus/blob/main/scripts/npm/developer/create-plugin/README.md) · [`@ramulus-ai/plugin-sdk`](https://github.com/ramulus-ai/ramulus/blob/main/scripts/npm/developer/plugin-sdk/README.md)

## Aide à quatre niveaux et auto-découverte

Ne devinez jamais une option : chaque commande est enregistrée de manière déclarative et entièrement introspectable :

```sh
ramulus --help                         # H0 : familles de commandes principales
ramulus <family> --help                # H1 : sous-commandes d'une famille
ramulus <family> <subcommand> --help   # H2 : options, types et exemples
ramulus help <topic>                   # H3 : guides conceptuels intégrés
ramulus commands --json                # Catalogue complet des commandes lisible par machine
ramulus schema <command> --json        # JSON Schema exact d'une commande
ramulus completion <zsh|bash|fish>     # Scripts d'autocomplétion pour le shell
```

## Familles de commandes (33 familles + `vault`)

| Groupe | Familles de commandes |
| --- | --- |
| **Noyau et introspection** | `version`, `commands`, `schema`, `context`, `receipt`, `status`, `doctor`, `resolve`, `completion` |
| **Projets et code** | `project` (`projects`), `workspace`, `worktree`, `git`, `terminal` |
| **Agents et orchestration** | `agent`, `assignment`, `graph`, `executors` (`agents`), `extensions`, `usage` |
| **Capacités intégrées** | `browser`, `computer`, `genui`, `plan`, `run`, `pet`, `spec`, `history` |
| **Library et identifiants** | `library`, `skills`, `profile`, `suite`, `vault` |
| **Host et multi-appareils** | `host` (`status`, `review`, `apply`, `restart --when-idle`, `pair`, `invite`, `add`, `use`, `list`, `devices`, `revoke`, `peer`, `capacity`, `recommend`) |

## Enveloppe JSON déterministe et codes de sortie

Passez `--json` à n'importe quelle commande pour obtenir un contrat machine stable :

```json
{
  "ok": true,
  "schemaVersion": 1,
  "command": "status",
  "hostId": "h-local",
  "dataEpoch": 1,
  "data": {}
}
```

| Code de sortie | Signification | Recommandation pour l'automatisation |
| --- | --- | --- |
| `0` | Succès (y compris `--help` et `version`) | Poursuivre normalement |
| `1` | Erreur d'exécution, de transport ou `5xx` du Host | Inspecter stderr / `error.message` |
| `2` | Arguments, options ou schéma invalides, ou commande inconnue | Corriger l'invocation de la commande |
| `3` | Échec d'authentification, portée interdite ou violation du Pinned Agent Mode | **Ne pas réessayer** ni tenter de contourner les identifiants |
| `4` | Ressource introuvable (`404`) | Vérifier l'identifiant de ressource ou le Host sélectionné |
| `5` | Conflit, limite de débit, refus de quota/clôture (`busy`, `workspace_busy`) ou expiration d'attente bornée | Le travail en arrière-plan se poursuit en cas de timeout ; inspecter l'état avant d'agir |
| `6` | **`outcome_unknown`** (réponse perdue après l'envoi) | **Toujours inspecter `ramulus receipt get <command-id> --json` avant de réessayer** |

## Pinned Agent Mode

Lorsque le Host lance un Agent externe dans Ramulus, il injecte `RAMULUS_AGENT_TOKEN` et place un shim CLI privé en tête du `PATH` du processus enfant. En **Pinned Agent Mode** :

- Le CLI reste strictement verrouillé sur le Host émetteur et ne lit jamais les jetons locaux de l'opérateur.
- Passer `--host`, `--hosts`, `--all-hosts` ou appeler une commande réservée à l'opérateur échoue immédiatement avec le code de sortie `3`.
- La délégation inter-Host autorisée transite exclusivement par le `PeerHostBinding` vérifié du Host émetteur.

## Grammaire des URI `ramulus://` et variables d'environnement

Collez n'importe quelle URI `ramulus://` dans le Workbench (`⌘K`) ou passez-la à `ramulus resolve <uri>` :

- `ramulus://agent/<id>` · `ramulus://workspace/<id>` · `ramulus://project/<id>`
- `ramulus://plan/<id>` · `ramulus://spec/<id>` · `ramulus://pet/<id>`

Variables d'environnement clés :

| Variable | Rôle |
| --- | --- |
| `RAMULUS_HOME` | Répertoire racine du produit (`~/.ramulus` par défaut) |
| `RAMULUS_HOST_URL` | Origine loopback personnalisée du Host (ex. `http://127.0.0.1:4317`) |
| `RAMULUS_LOCALE` | Surcharger la langue d'affichage du terminal (`en` ou `zh-CN` ; `--json` reste en anglais) |
| `RAMULUS_AGENT_<ID>_BIN` | Surcharger le chemin d'exécutable d'un Agent externe spécifique |
| `RAMULUS_RELAY_URL` | URL WebSocket d'un Relay auto-hébergé |
