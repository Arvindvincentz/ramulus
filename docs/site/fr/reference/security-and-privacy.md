---
title: Sécurité, autorisations et architecture de confidentialité
description: Comment Ramulus garantit la propriété locale des données, l'isolation des acteurs, les lignes rouges en lecture seule, le SecretVault adossé au trousseau du système et les relais chiffrés de bout en bout par Noise.
section: reference
order: 2
---

# Sécurité, autorisations et architecture de confidentialité

[English](../../en/reference/security-and-privacy.md)

Parce que Ramulus coordonne des dépôts locaux, des terminaux, des Agents IA, des navigateurs et le contrôle natif du bureau, la sécurité est appliquée à la **frontière du Host** plutôt que confiée aux invites de l'interface ou aux consignes données au LLM.

## Engagements fondamentaux de confidentialité

1. Ramulus Core fonctionne sans compte Ramulus ni télémétrie obligatoire. Le Host choisi conserve projets et conversations. Les appareils associés peuvent garder des copies. Les agents peuvent envoyer instructions, code, fichiers, images et résultats au fournisseur configuré. Consultez sa politique avant de partager des données personnelles ou confidentielles.
2. **Aucune modification non sollicitée de votre répertoire personnel** : les Skills intégrés (`ramulus-env`), le staging de la Library utilisateur et les sondes de découverte isolées résident dans des répertoires privés du Host (`<RAMULUS_HOME>/...`). Ramulus ne modifie jamais `~/.claude`, `~/.codex`, `~/.agents` ni vos dépôts Git, sauf si vous activez explicitement Native Sync ou déclenchez une action Git.
3. **Accès distant chiffré de bout en bout** : lors d'une connexion via un Relay auto-hébergé (`@ramulus/relay`), toutes les requêtes HTTP, les flux SSE, les jetons et les trames média sont encapsulés dans un chiffrement **protocole Noise** vérifié contre la clé publique **Ed25519** épinglée du Host. Même un Relay compromis ne peut pas déchiffrer le trafic.
4. Les fonctions disponibles traitent e-mail, identifiants de compte et d’appareil, Hosts et utilisation. Le relais voit les métadonnées de connexion. Les partages et la synchronisation chiffrés conservent du texte chiffré. Un Host hébergé peut traiter les données en clair. Toute personne ayant le lien complet peut lire et copier le contenu. Le Host choisi ou le service vocal du système peut recevoir le son. Les notifications activées transmettent jetons et préférences aux Hosts connectés. La passerelle et APNs ou FCM peuvent traiter les jetons et des avis réduits. Désactivez-les dans les réglages.

## Modèle d'acteurs et interception minimale sur les lignes rouges

Chaque requête parvenant au Host est authentifiée sous l'un des cinq acteurs explicites suivants :

- **`local-operator`** : jeton loopback local détenu par l'opérateur humain sur la machine Host.
- **`browser`** : session Web/H5 appairée avec élévation ponctuelle pour les opérations privilégiées.
- **`device`** : client Desktop, Mobile ou CLI distant appairé détenant un `DeviceGrant` à portée limitée (liste blanche de Workspaces + indicateurs de capacités explicites).
- **`agent`** : jeton `Ramulus-Agent` lié à une session dont les droits en direct découlent directement de l'enregistrement de l'Agent (`permissionMode`, `allowedPeerHostIds` et `scopeFence` optionnel).
- **`companion_turn`** : principal d'exécution dédié à faible niveau de confiance pour Companion, avec isolation des contenus non fiables.

Les Skills fournissent des directives et **n'accordent aucune autorisation**. Quoi qu'un LLM demande au CLI d'exécuter, le Host fait respecter des lignes rouges infranchissables :

- **Plan de contrôle réservé aux humains** : la réponse aux demandes d'autorisation natives d'un Agent (`agent.answer`), la gouvernance d'exécution des Hooks et des tâches planifiées, les paramètres Library et Native Sync, la promotion de connaissances / l'approbation de Spec, `project.delete`, l'`emergencyStop` / la reprise après passation / les réglages de sécurité de Computer, ainsi que l'administration du Vault, des Peers et des Devices du Host ne peuvent **jamais** être invoqués par un jeton d'Agent.
- **Application stricte du mode `read-only`** : en mode `read-only`, le Host bloque toutes les API de mutation, les terminaux, les modifications de Worktrees et les lancements d'Agents enfants, en plus de transmettre à chaque Agent externe son option de lecture seule la plus stricte.
- **Délégation et autorisations** Un Agent enfant ne peut ni élever son `permissionMode` au-delà de celui du parent ni étendre la liste `allowedPeerHostIds` de ce dernier.
- **Confinement des processus et bacs à sable** : les ponts Electron main/preload vérifient l'origine de la fenêtre principale ; les invités Browser embarqués s'exécutent dans des partitions isolées sans Node ; les iframes GenUI tournent sous `ramulus-sandbox://frame/<token>` avec `connect-src 'none'; object-src 'none'; frame-src 'none'` ; les lanceurs CLI évitent toute interpolation shell (`shell: false`).

## Protection des secrets et masquage automatique

- Les clés maîtresses de chiffrement du `SecretVault` résident dans le trousseau de votre système d'exploitation (`dev.ramulus.host.vault`).
- Les valeurs secrètes enregistrées sont automatiquement masquées dans les journaux, les détails d'erreur de commande, les transcriptions exportées, l'indexation de recherche History et les charges utiles expurgées des notifications push mobiles.

## Signaler une vulnérabilité de sécurité

**Ne signalez pas de vulnérabilité dans des issues ou discussions publiques.**

- [Signaler une faille en privé](https://github.com/ramulus-ai/ramulus/security/advisories/new) · [security@ramulus.dev](mailto:security@ramulus.dev)
- Précisez la version concernée, les étapes de reproduction et les conséquences.
- Nous nous engageons à accuser réception des signalements privés sous **72 heures** et à coordonner une divulgation responsable.
