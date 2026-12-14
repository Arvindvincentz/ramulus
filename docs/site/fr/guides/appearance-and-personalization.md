---
title: Apparence, typographie, GenUI et recherche dans History
description: Personnalisez 6 palettes OKLCH, les codes partageables de Custom Theme Studio, Typography Studio à quatre rôles, les cartes GenUI interactives, la recherche FTS5 dans History et les sauvegardes chiffrées.
section: guides
order: 7
---

# Apparence, typographie, GenUI et recherche dans History

[English](../../en/guides/appearance-and-personalization.md)

Ramulus est conçu pour rester calme et réellement agréable tout au long de journées d'ingénierie de huit heures — en alliant travail chromatique perceptuel et outils pratiques de recherche et de portabilité.

## Six palettes soignées et Custom Theme Studio

Ouvrez **Paramètres › Apparence** (ou changez directement de palette depuis le menu de compte) :

- **Six palettes calibrées en OKLCH** en mode clair et sombre : `neutral` (blanc albâtre net et graphite obsidienne, par défaut), `ramulus` (ivoire céladon et pin botanique profond), `paper` (parchemin d'archive et expresso chaleureux), `rose` (ivoire camélia et prune obsidienne), `iris` (lavande brumeuse et indigo crépusculaire) et `slate` (acier nordique et ardoise de minuit).
- **Transition de vue radiale concentrique** : le changement de palette ou de thème se déploie proprement depuis le contrôle cliqué sur `680ms` (instantané avec `prefers-reduced-motion`).
- **Translucidité à quatre niveaux** : réglez indépendamment la translucidité de l'habillage de fenêtre et celle de la zone de lecture (`0–100%`) tout en préservant un contraste net et un repli sans flou à `0%` ou avec `prefers-reduced-transparency`.
- **Custom Theme Studio** : créez jusqu'à 24 thèmes personnels à partir de trois graines OKLCH (teinte `base`, `accent`, `contrast`), ajustez finement 7 emplacements de surface avec audit de contraste WCAG AA/AAA en direct et correction automatique en un clic, et partagez vos thèmes sous forme de codes compacts `ramulus-theme:v1:...`.

## Typography Studio à quatre rôles

Ouvrez **Paramètres › Typographie** pour personnaliser quatre piles typographiques indépendantes prenant en charge les caractères CJK multiplateformes et les symboles Nerd Font en option :

- **Interface** (`--font-sans`), **Prose et documentation** (`--font-prose`), **Code et diffs** (`--font-mono`) et **Terminal** (`--font-terminal`).
- Choisissez parmi les polices système natives sans surcharge, quatre polices variables embarquées hors ligne (`Inter`, `Newsreader`, `JetBrains Mono`, `Fira Code`) ou vos polices locales — accompagnées de 5 préréglages de style (`Balanced`, `Modern Studio`, `Editorial Reading`, `Engineering Dense`, `Large Comfort`), de largeurs de lecture ajustables (`680px`–`100%`) et du contrôle des ligatures de code.

## Cartes GenUI interactives

Les Agents peuvent émettre des blocs clôturés `genui` afin d'afficher directement dans la conversation des graphiques riches, des galeries visuelles de captures d'écran, des diagrammes de flux et des cartes de choix interactives structurées. Dans les builds Desktop packagées, les scripts d'aperçu non fiables s'exécutent strictement dans un protocole personnalisé isolé `ramulus-sandbox://frame/<token>` muni d'une CSP plafond non contournable (`connect-src 'none'; object-src 'none'; frame-src 'none'`).

## Recherche complète dans History (FTS5 + Multi-Host)

La destination **History** associe des index promus SQLite à une recherche hybride **FTS5** à contenu externe couvrant à la fois les conversations Ramulus et les sessions natives d'Agents diffusées :

```sh
# Rechercher des conversations par mots-clés, Workspace, branche, exécuteur ou fichier modifié
pnpm ramulus history search "relay provisioning" --executor codex --file remote-access.ts

# Inspecter ou exporter en Markdown ou JSON une transcription de session expurgée des secrets
pnpm ramulus history show <session-key-or-agent-id>
pnpm ramulus history export <session-key-or-agent-id> --format markdown --out summary.md
```

## Sauvegardes chiffrées (`.ramulus-backup`)

Protégez l'état de votre Host, vos préférences, votre Library et la mémoire de votre Companion à l'aide de snapshots `.ramulus-backup` chiffrés en **AES-256-GCM** — planifiés localement ou synchronisés vers n'importe quel serveur **WebDAV** dans **Paramètres › Système et données**.
