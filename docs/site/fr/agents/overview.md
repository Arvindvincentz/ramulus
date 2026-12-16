---
title: Au moins 21 Agents externes intégrés
description: Intégration native et peu intrusive avec Codex, Claude Code, Antigravity, Pi, OpenCode, Gemini CLI et 15 autres Agents de codage ACP v1.
section: agents
order: 1
---

# Au moins 21 Agents externes intégrés

[English](../../en/agents/overview.md)

Ramulus traite les Agents de codage externes comme des citoyens de première classe. Chaque adaptateur lance directement le CLI installé sur votre machine et dialogue via le protocole structuré qu'il fournit déjà — en préservant les caches de prompts, l'historique de session, les approbations d'outils natives, les contrôles de raisonnement et les commandes slash natives.

## Matrice des adaptateurs intégrés

| ID d'exécuteur | Agent | Protocole | Commande | Points forts natifs |
| --- | --- | --- | --- | --- |
| `codex` | **Codex** | JSON-RPC `app-server` | `codex app-server` | Autorisations natives, effort de réflexion, Fast Tier, hooks natifs (6 événements), métadonnées d'activité web, lecture paginée des transcriptions de sous-agents |
| `claude` | **Claude Code** | `stream-json` | `claude --print --input-format stream-json --output-format stream-json ...` | Processus persistant gardant le cache de prompts chaud, modes d'autorisation natifs, modèle et effort, streaming des sous-agents, hooks `--settings` par Agent et MCP |
| `agy` | **Antigravity** | ACP v1 | `agy acp --disable-telemetry` | `_meta.antigravity.systemPrompt.append` natif, effort de réflexion par famille, `fork` natif, corrélation asynchrone des transcriptions de sous-agents |
| `pi` | **Pi** | RPC | `pi --mode rpc` | Niveaux de réflexion par modèle, application stricte en lecture seule via `--tools`, deltas d'outils incrémentaux, enregistrement MCP Streamable HTTP |
| `opencode` | **OpenCode** | ACP v1 | `opencode acp` | `OPENCODE_CONFIG_CONTENT` isolé au processus, effort de réflexion factorisé + Fast Tier, `fork` natif, sous-agents intégrés |
| `gemini` | **Gemini CLI** | ACP v1 | `gemini --acp` | Vue d'extensions Gemini isolée dédiée à l'Agent pour les Skills et hooks `AfterAgent`, changement de modèle ACP natif |
| `grok` | **Grok Build** | ACP v1 | `grok agent --no-leader stdio` | Instructions et Skills via `_meta.rules` natif, `_meta.reasoningEfforts`, `autoMode`/`yoloMode` |
| `copilot` | **GitHub Copilot CLI** | ACP v1 | `copilot --acp --stdio` | Correspondance d'autorisations `allow_all` (`off`/`auto`/`on`), découverte isolée du catalogue de modèles |
| `kiro` | **Kiro** | ACP v1 | `kiro-cli acp` | Profils `KIRO_HOME` isolés, préchauffage en arrière-plan des niveaux d'effort, correspondance `ask`/`auto`/`full` |
| `kimi` | **Kimi Code** | ACP v1 | `kimi acp` | Profils `KIMI_CODE_HOME` isolés, découverte en ligne des efforts par modèle, Fast Tier Highspeed, `fork` natif |
| `codebuddy` | **CodeBuddy** | ACP v1 | `codebuddy --acp` | Correspondance complète des 4 modes d'autorisation (`read-only`/`ask`/`auto`/`full`), `CODEBUDDY_CONFIG_DIR` isolé, hydratation de passerelle API personnalisée |
| `hermes` | **Hermes Agent** | ACP v1 | `hermes acp` | Profils `HERMES_HOME` isolés, `thought_level` par session, `fork` natif, nettoyage propre des démons détachés |
| `cline` | **Cline** | ACP v1 | `cline --acp` | Correspondance `auto_approve`, découverte isolée des modèles, regroupement des variantes rapides |
| `omp` | **Oh My Pi** | ACP v1 | `omp acp` | Correspondance `--approval-mode`, préchauffage des efforts par modèle, `fork` natif |
| `goose` | **Goose** | ACP v1 | `goose acp` | Correspondance `approve`/`smart_approve`/`auto`, découverte XDG isolée, balayage en ligne des niveaux d'effort |
| `devin` | **Devin** | ACP v1 | `devin acp` | Dérivation parallèle par famille de l'effort et du niveau de vitesse (`standard`/`fast`/`ultrafast`), modes `smart`/`bypass` |
| `qoder` | **Qoder** | ACP v1 | `qodercli --acp` | Découverte isolée via `--config-dir`, efforts par modèle, `fork` natif |
| `deepseek-harness` | **DeepSeek Harness** | ACP v1 | `dsh --profile acp` | Correspondance `DSH_PERMISSION_MODE`, découverte en ligne des efforts, prise en charge du routeur de Skills |
| `kilo` | **Kilo** | ACP v1 | `kilo acp` | Liste des outils de lecture autorisés et bifurcation native |
| `factory-droid` | **Factory Droid** | ACP v1 | `droid exec --output-format acp-daemon` | Un compte Factory est requis même avec Magpie |
| `minimax-code` | **MiniMax Code** | ACP v1 | `mcode acp` | Connexion par région, guidage en cours de tour et état de l’objectif selon les capacités annoncées |

Pour utiliser le catalogue local de Magpie, choisissez Magpie dans l’assistant de connexion ou lancez `pnpm ramulus agents login <executor> --method magpie_gateway`. Kilo accepte une clé de passerelle. Factory Droid et MiniMax Code exigent une passerelle locale sans clé sur le Host.

## Contrôles unifiés à travers des protocoles hétérogènes

### Correspondance des quatre modes d'autorisation

Ramulus normalise les autorisations en quatre modes lisibles dans le compositeur et le CLI (`read-only`, `ask`, `auto`, `full`) et associe chaque mode à l'équivalent natif de l'Agent externe, tout en appliquant indépendamment `read-only` sur toutes les API du Host, les terminaux, les Worktrees et les routes de délégation.

### Thinking Effort et Fast Tier orthogonaux

Les différents Agents exposent leurs réglages de raisonnement sous des noms incompatibles (`effort`, `thought_level`, `thinkingLevel`, `<model>-thinking`, `<model>-fast`, `speed`). Ramulus les unifie en deux contrôles clairs dans le compositeur :

- **Thinking Effort** : échelle ordonnée `off → auto → minimal → low → medium → on → high → xhigh → max → ultra` (n'affichant que les valeurs prises en charge par le modèle sélectionné).
- **Fast Tier** : sélecteur dédié dès qu'un modèle propose une variante haute vitesse (par exemple Codex Fast, Anthropic Fast sur OpenCode, Devin Fast/Ultrafast ou Kimi Highspeed).

### Un processus persistant par session

Chaque conversation d'Agent active conserve un processus CLI persistant dans son propre groupe de processus Unix afin que les caches de prompts multi-tours et les approbations de session restent chauds. À la fermeture d'une session ou à l'arrêt du Host, Ramulus termine proprement l'ensemble du groupe de processus pour ne laisser aucun sous-processus ni tube orphelin.

## Gestion du cycle de vie logiciel

Ramulus détecte les binaires externes selon un ordre de priorité strict :

1. Surcharge explicite `RAMULUS_AGENT_<ID>_BIN`
2. Version isolée gérée par le Host (`ramulus_managed`)
3. `PATH` système et `~/.local/bin`

Les installations utilisent par défaut le canal global officiel de chaque Agent (**Native Global First** — Homebrew, npm global ou installateur officiel), tandis que les mises à jour respectent la provenance détectée afin que Ramulus n'entre jamais en conflit avec votre gestionnaire de paquets. Les binaires isolés gérés par le Host restent disponibles si vous souhaitez basculer de version de manière atomique ou revenir en arrière :

```sh
pnpm ramulus agents software
pnpm ramulus agents check
pnpm ramulus agents update claude
pnpm ramulus agents rollback codex <version>
```
