---
title: Agents Custom ACP et ACP Registry
description: Installez des Agents vérifiés depuis l'ACP Registry officiel ou connectez n'importe quel exécutable local conforme à Agent Client Protocol (ACP v1).
section: agents
order: 2
---

# Agents Custom ACP et ACP Registry

[English](../../en/agents/custom-acp.md)

Au-delà des 21 adaptateurs intégrés, Ramulus implémente l'intégralité de la spécification **Agent Client Protocol (ACP v1)** afin de vous permettre de connecter en quelques secondes n'importe quel Agent de codage open source, interne ou expérimental compatible.

## Installer depuis l'ACP Registry officiel

Ramulus se connecte directement à l'ACP Registry officiel (`https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json`) avec un transport HTTPS exclusif, des limites strictes de redirection et de taille, une protection SSRF contre les adresses IP privées, une vérification SHA-256 à échec fermé (*fail-closed*) ainsi qu'un confinement d'extraction contre les attaques zip-slip et les chemins réels (*realpath*).

Le téléchargement d’un binaire exige une somme SHA-256 du fournisseur. Avec `custom-add --isolate-home`, vous pouvez créer des profils HOME et XDG distincts. Les définitions personnalisées existantes restent prioritaires sur les adaptateurs intégrés de même ID.

Vous pouvez parcourir et installer des Agents vérifiés dans **Paramètres › Agents › ACP Registry** ou via le CLI :

```sh
# Rechercher dans le catalogue de l'ACP Registry officiel
pnpm ramulus agents registry "code"

# Forcer l'actualisation des métadonnées du catalogue
pnpm ramulus agents registry --refresh

# Installer un Agent via binaire vérifié, npx ou uvx
pnpm ramulus agents registry-install <registryId> --channel binary
pnpm ramulus agents registry-install <registryId> --channel npx --id my-acp-agent
```

Les entrées du registre qui correspondent à l'un des 21 adaptateurs natifs intégrés de Ramulus sont automatiquement associées à l'adaptateur natif plus riche, évitant ainsi de créer un doublon générique.

## Enregistrer un Agent Custom ACP local

Si vous avez développé un serveur ACP interne ou souhaitez tester une build locale d'un CLI, vérifiez d'abord la poignée de main ACP `initialize` (sans prompt et sans interpolation shell grâce à `shell: false`), puis enregistrez-le :

```sh
# 1. Vérifier la poignée de main ACP initialize sans démarrer de session
pnpm ramulus agents custom-test /usr/local/bin/my-agent --args "--acp"

# 2. Enregistrer l'exécuteur Custom ACP sur le Host sélectionné
pnpm ramulus agents custom-add my-agent \
  --name "My Internal Agent" \
  --command /usr/local/bin/my-agent \
  --args "--acp" \
  --env "MY_AGENT_MODE=strict"

# 3. Lister ou supprimer des exécuteurs Custom ACP
pnpm ramulus agents custom-list --json
pnpm ramulus agents custom-remove my-agent
```

Une fois enregistrés, les Agents Custom ACP bénéficient automatiquement de :

- La découverte isolée des modèles et des niveaux d'effort de réflexion (avec préchauffage en arrière-plan mis en cache dans `executor-cache.json`)
- Les demandes d'autorisation ACP natives, le streaming des appels d'outils et la transmission des serveurs MCP
- La prise en charge native du `fork` dès que le serveur annonce `sessionCapabilities.fork`
- L'accès complet aux Skills intégrés via `ramulus-env` (ainsi que des rappels compacts post-compaction sur `compaction_update`)

## Surcharges de chemin de binaire

Pour n'importe quel exécuteur intégré, définissez `RAMULUS_AGENT_<ID>_BIN` avant de démarrer le Host afin de tester une version personnalisée ou *nightly* sans modifier votre `PATH` système :

```sh
RAMULUS_AGENT_CODEX_BIN=/opt/codex-nightly/bin/codex pnpm host
```
