---
title: Démarrage rapide
description: Vous pouvez lancer une PWA locale avec npm, associer un ordinateur depuis ramulus.app ou télécharger l’application de bureau. Les projets et les Agents s’exécutent sur l’ordinateur connecté.
section: getting-started
order: 2
---

# Démarrage rapide

[English](../../en/getting-started/quickstart.md)

Vous pouvez [lancer une PWA locale avec npm](#npm), associer un ordinateur depuis [ramulus.app](https://ramulus.app) ou télécharger l’application de bureau. Les projets et les Agents s’exécutent sur l’ordinateur connecté.

## npm

Avec Node.js 24.x (à partir de 24.22.2) et `tar`, exécutez le [lanceur de la bêta 2](https://github.com/ramulus-ai/ramulus/releases/tag/npm-v0.1.0-beta.2) pour ouvrir votre environnement de travail dans le navigateur.

```sh
npx --yes --ignore-scripts ramulus-ai@beta
```

Le lanceur réutilise un Host local connecté ou télécharge et vérifie la version adaptée à macOS (arm64 ou x64), Windows x64 ou Linux x64 avec glibc. Gardez le terminal ouvert tant que le Host tourne au premier plan.

**Installez la PWA locale.** Choisissez **Paramètres → Général → Installer Ramulus** et confirmez dans le navigateur. Gardez le même profil et le même port. Si `--help` affiche `pwa`, la commande `ramulus-ai pwa` peut démarrer le Host en arrière-plan après confirmation. La Beta 2 fonctionne au premier plan par défaut.

Ajoutez `serve` à la fin de la commande pour démarrer le Host sans ouvrir de navigateur. Avec `app .`, vous ouvrez le dossier courant dans l’application de bureau ou lancez son programme d’installation.

## Démarrer depuis ramulus.app

Ouvrez [ramulus.app](https://ramulus.app) dans le navigateur ou via la PWA installée. Si vous avez une invitation, choisissez **Associer un ordinateur**. Pour démarrer sur cet ordinateur, copiez cette commande dans son terminal.

```sh
npx --yes --ignore-scripts ramulus-ai@beta web --pair
```

Ajoutez le dossier du projet dans la fenêtre locale.

- **Beta 2** — Vérifiez les droits dans **Appairage des appareils → Créer une invitation d’appareil**. Sur le même ordinateur, choisissez **Ajouter une adresse personnalisée** et saisissez l’adresse locale de l’espace de travail (`http://127.0.0.1:14317` par défaut). Créez et copiez l’invitation, puis choisissez **Associer un ordinateur → Coller l’invitation / le fichier** dans la fenêtre initiale.
- Si **Connecter à ramulus.app** apparaît dans **Paramètres → Général**, sélectionnez cette option, vérifiez les droits sur tous les espaces de travail et confirmez. Autorisez l’accès au réseau local si nécessaire.

Les deux adresses conservent des sessions distinctes. Une seule installation suffit. Dans le même profil, actualisez la fenêtre initiale si nécessaire. Sur téléphone ou tablette, [associez un Host accessible](../guides/multi-host-and-relay.md).

## Télécharger pour ordinateur ou Android

Choisissez le [programme d’installation de la bêta 1](https://github.com/ramulus-ai/ramulus/releases/tag/v0.1.0-beta.1) adapté à votre système et à votre processeur. L’application de bureau inclut le Host local et la CLI.

- macOS · Apple Silicon (arm64) / Intel (x64) · `.dmg`
- Windows · x64 · `.exe`
- Linux · x64 · `.AppImage`, `.deb`, `.rpm`
- Android · fichier `.apk` signé · à associer au Host de votre ordinateur

Les versions macOS ne sont pas encore notariées par Apple et le programme d’installation Windows n’est pas signé. Le système peut bloquer le premier lancement. Consultez les sommes de contrôle et les notes de version sur [GitHub Releases](https://github.com/ramulus-ai/ramulus/releases).

## Host Linux portable · Beta 3

Sur un serveur avec glibc, téléchargez l’archive adaptée au processeur et sa somme de contrôle. Node est inclus. Exécutez ces commandes dans un nouveau dossier contenant uniquement ces deux fichiers.

- [ARM64 (aarch64)](https://github.com/ramulus-ai/ramulus/releases/download/host-v0.1.0-beta.3/ramulus-ai-host-linux-arm64-gnu-0.1.0-beta.3.tar.gz) · [SHA-256](https://github.com/ramulus-ai/ramulus/releases/download/host-v0.1.0-beta.3/ramulus-ai-host-linux-arm64-gnu-0.1.0-beta.3.tar.gz.sha256)
- [x64 (x86_64)](https://github.com/ramulus-ai/ramulus/releases/download/host-v0.1.0-beta.3/ramulus-ai-host-linux-x64-gnu-0.1.0-beta.3.tar.gz) · [SHA-256](https://github.com/ramulus-ai/ramulus/releases/download/host-v0.1.0-beta.3/ramulus-ai-host-linux-x64-gnu-0.1.0-beta.3.tar.gz.sha256)

```sh
sha256sum -c *.tar.gz.sha256 && tar -xzf ./*.tar.gz && cd ramulus-host && ./ramulus-host
```

Redirigez le port 14317 avec la commande SSH ci-dessous. Pour la première connexion, lancez `./ramulus-host pair` dans le dossier extrait via une seconde session SSH. Ouvrez le lien privé sur votre ordinateur. Ignorez les étapes npm.

[Guide du serveur](https://github.com/ramulus-ai/ramulus/blob/host-v0.1.0-beta.3/scripts/npm/host/README.md) · [GitHub Releases](https://github.com/ramulus-ai/ramulus/releases/tag/host-v0.1.0-beta.3)

## Linux via SSH

Sur votre ordinateur, remplacez `user@server` par votre destination SSH. Une fois connecté, exécutez la seconde commande sur le serveur Linux x64 équipé de Node et tar comme indiqué plus haut.

```sh
ssh -o ExitOnForwardFailure=yes -L 127.0.0.1:14317:127.0.0.1:14317 user@server
```

```sh
npx --yes --ignore-scripts ramulus-ai@beta --port 14317 serve
```

Dans une autre session SSH, exécutez la commande suivante. Dans votre navigateur personnel, ouvrez uniquement le lien à usage unique commençant par `http://127.0.0.1:14317/pair#`.

```sh
npx --yes --ignore-scripts ramulus-ai@beta --port 14317 host pair
```

Gardez le tunnel ouvert et le port public fermé. Revenez ensuite sur <http://127.0.0.1:14317> avec le même navigateur. Ctrl+C arrête le service au premier plan.

## Prérequis

**Pour un lancement depuis les sources**, vérifiez les prérequis et suivez l’étape 1. Si Ramulus est déjà ouvert, passez à l’étape 2.

| Prérequis | Version recommandée | Remarques |
| --- | --- | --- |
| **Node.js** | `24.22.2` | Requis pour le runtime du Host et la chaîne de build |
| **pnpm** | `10.28.1` | Gestionnaire de paquets du monorepo (`corepack enable`) |
| **Git** | `2.40+` | Requis pour les workflows de Worktrees multi-niveaux et de diffs |
| **CLI d'Agent externe** | Au moins 1 | ex. `claude`, `codex`, `opencode`, `gemini`, `pi` ou tout CLI ACP v1 |
| **Chaîne d'outils Rust** *(optionnel)* | Stable | Nécessaire uniquement pour recompiler le pilote natif `ramulus-computer` depuis les sources |

## 1. Installer les dépendances et lancer

```sh
git clone https://github.com/ramulus-ai/ramulus.git
cd ramulus

# Installer les dépendances du monorepo
pnpm install --frozen-lockfile

# Lancer Desktop et démarrer automatiquement le Host local (avec rechargement à chaud HTTP en processus)
pnpm dev
```

Modes de lancement courants selon votre environnement :

| Commande | Ce qui est démarré |
| --- | --- |
| `pnpm dev` | Electron Desktop connecté au Host local géré. |
| `pnpm dev:all` | Host à rechargement à chaud à deux niveaux accompagné de Desktop (ajoutez `--web` pour lancer aussi Web/H5, ou `--takeover` pour reprendre un Host géré inactif). |
| `pnpm host` | Service Host local au premier plan sans ouvrir Desktop (idéal pour les serveurs Linux sans écran). |
| `pnpm start:web` | Compile le bundle PWA Web/H5 et démarre un Host qui le sert. Lancez `pnpm ramulus host pair` pour obtenir un lien d'appairage navigateur à usage unique. |
| `pnpm ramulus status` | Vérifie que votre Host local est joignable et affiche les Workspaces autorisés. |

## 2. Terminer l'assistant de premier démarrage

Dans l’écran de connexion de [ramulus.app](https://ramulus.app), saisissez l’adresse du Host et le code à huit caractères généré dans **Paramètres › Appairage des appareils** sur l’ordinateur qui exécute Ramulus. Vous pouvez aussi coller une invitation ou reporter l’appairage. Sur téléphone, la configuration de la barre de navigation est ignorée.

Sur votre ordinateur, vérifiez ces réglages au premier démarrage ou plus tard selon vos besoins.

- **Apparence et typographie** — Choisissez le thème clair ou sombre, sélectionnez l'une des six palettes OKLCH (`neutral`, `ramulus`, `paper`, `rose`, `iris`, `slate`) et adoptez un préréglage de lecture (`Balanced`, `Modern Studio`, `Editorial Reading`, `Engineering Dense`, `Large Comfort`).
- **Rail de destinations et mise en page** — Décidez si le rail de destinations de `54px` reste affiché et quelles destinations (`Workbench`, `Computer`, `History`, `Plans`, `Spec`, `Library`, `Pet`) sont épinglées.
- **Détection des Agents** — Ramulus sonde automatiquement votre `PATH` et les emplacements d'installation standards pour détecter les CLI d'Agents externes pris en charge sans modifier leurs fichiers de configuration.
- **Autorisations (macOS / Linux)** — Passez en revue, si besoin, les autorisations Enregistrement de l'écran, Accessibilité, Réseau local et Microphone si vous comptez utiliser Ramulus Computer, la dictée vocale ou la découverte LAN.

## 3. Connecter votre premier Agent externe

Si vous utilisez déjà Claude Code, Codex, OpenCode, Gemini CLI ou tout autre CLI pris en charge dans votre terminal, **aucune connexion supplémentaire n'est requise** — Ramulus réutilise automatiquement votre authentification native.

Dans **Paramètres › Agents**, vous pouvez vérifier les Agents, les installer ou vous connecter. Si vous avez cloné le dépôt, vous pouvez aussi exécuter les commandes suivantes depuis son répertoire.

```sh
# Lister tous les exécuteurs détectés, leurs versions et leur état de connexion
pnpm ramulus agents

# Vérifier les dernières versions officielles et installer un exécuteur via son canal natif
pnpm ramulus agents check
pnpm ramulus agents install codex

# Lancer un flux de connexion unifié ou associer un identifiant SecretVault
pnpm ramulus agents login claude
```

## 4. Ouvrir un Project et exécuter votre premier tour

1. Appuyez sur **`⌘O`** (macOS) ou **`Ctrl+O`** (Windows/Linux) pour importer un dossier, scanner un répertoire parent à la recherche de dépôts Git ou cloner directement depuis GitHub.
2. Appuyez sur **`⌘T`** pour ouvrir un nouveau brouillon d'Agent dans ce Workspace. Rien n'est écrit sur le Host tant que vous n'avez pas envoyé votre premier prompt.
3. Choisissez une puce **Exécuteur**, un **Modèle**, un niveau **Thinking Effort / Fast Tier** et un **mode d'autorisation** (`Read-only`, `Always ask`, `Auto` ou `Full access`).
4. Envoyez votre prompt. Toute demande d'autorisation d'outil, question de clarification ou plan natif émis par l'Agent externe s'affiche directement dans le fil de conversation et transmet votre décision via le protocole natif de l'Agent.

## Étapes suivantes

- Découvrez comment Hosts, Projects, Workspaces, Worktrees et Agents s'articulent dans [Concepts clés et modèle de travail](work-model.md).
- Explorez les 18 adaptateurs intégrés et Custom ACP dans [Vue d'ensemble des Agents externes](../agents/overview.md).
- Appairez votre téléphone ou un autre ordinateur dans [Multi-Host et Relay auto-hébergé](../guides/multi-host-and-relay.md).
