---
title: Introdução ao Ramulus
description: Workbench local-first para conectar, orquestrar e gerenciar nativamente mais de 18 Agents externos de programação com IA no desktop, web, mobile e CLI.
section: getting-started
order: 1
---

# Introdução ao Ramulus

[English](../en/index.md)

**Ramulus** foi construído desde o primeiro dia para conectar **todos os seus dispositivos**—celular, tablet, computador, servidores em nuvem próprios, múltiplos Hosts e futuras máquinas gerenciadas—com **Codex, Claude Code, Antigravity, Pi, Oh My Pi (omp) e mais de 18 Agents externos** por meio de **uma UI unificada multidispositivo** e **uma única lógica Host**.

Disponível para **Desktop (macOS / Windows / Linux)**, **iOS e Android**, **H5 / Web / PWA** e **CLI**, além da PWA instantânea hospedada na nuvem em **[`ramulus.app`](https://ramulus.app)**. Une integração nativa, orquestração recursiva de agentes, automação com visibilidade total, UI/UX refinada e cartões interativos de **Generative UI (GenUI)**.

## Por que o Ramulus

- **Integração nativa e de baixa intrusão com Agents** — Adaptadores de primeira classe para **18 Agents externos integrados** (Codex, Claude Code, Antigravity, Pi, OpenCode, Gemini CLI, Grok Build, GitHub Copilot CLI, Kiro, Kimi Code, CodeBuddy, Hermes Agent, Cline, Oh My Pi, Goose, Devin, Qoder e DeepSeek Harness), além de **Agents ACP personalizados** e do **ACP Registry** oficial. O Ramulus nunca altera `~/.claude`, `~/.codex` nem seus repositórios, a menos que você ative explicitamente o Native Sync.
- **Uma única autoridade de Host, quatro superfícies de cliente** — Cada cliente — Electron Desktop, Capacitor iOS/Android Mobile, Vite PWA Web/H5 e a CLI `ramulus` — comunica-se com o **Host** usando o mesmo SDK tipado `@ramulus/client` sobre HTTP e Server-Sent Events (SSE).
- **Orquestração real, não abas de chat** — Organize o trabalho em `Project → Workspace / Worktree → Agent`, crie Agents filhos recursivos e DAGs, visualize dependências no Coordination Graph, faça fork de conversas nativamente ou levando contexto e agende execuções autônomas no Plans.
- **Superfícies de execução integradas** — Inspecione e automatize aplicações web com o **Ramulus Browser** (snapshots `@eN`, Co-Pilot, handoff de canvas mobile) e controle apps GUI nativos em monitores virtuais HiDPI com o driver **Ramulus Computer** em Rust licenciado sob MIT.
- **Local-first e privado por padrão** — Seu código, transcrições, banco SQLite (`host.db`) e `SecretVault` protegido pelo Keychain do sistema operacional permanecem na sua máquina. O acesso remoto funciona por LAN, Tailscale ou um Relay auto-hospedado com criptografia ponta a ponta via Noise, em que o servidor de relay nunca vê tráfego em texto claro.

## Escolha seu caminho

| Objetivo | Comece por aqui |
| --- | --- |
| Baixar o Ramulus ou executá-lo com npm ou a partir do código-fonte | [Início Rápido](getting-started/quickstart.md) |
| Entender Host, Project, Workspace, Worktree e Agent | [Conceitos Fundamentais e Modelo de Trabalho](getting-started/work-model.md) |
| Conectar Claude Code, Codex, OpenCode ou ACP personalizado | [18+ Agents Externos Integrados](agents/overview.md) |
| Executar agentes em paralelo em Git Worktrees empilhados | [Workbench e Git Worktrees](guides/workbench-and-worktrees.md) |
| Coordenar DAGs multiagente, forks e pacotes de contexto | [Orquestração Multiagente](guides/orchestration.md) |
| Parear seu celular ou implantar um Relay E2EE auto-hospedado | [Multi-Host e Relay Auto-Hospedado](guides/multi-host-and-relay.md) |
| Consultar flags da CLI, códigos de saída e Pinned Agent Mode | [Referência da CLI](reference/cli.md) |
| Revisar limites rígidos de autorização e garantias de criptografia | [Segurança, Permissões e Privacidade](reference/security-and-privacy.md) |

## Open Core e Status do Projeto

O Ramulus Core é open source no [GitHub (`ramulus-ai/ramulus`)](https://github.com/ramulus-ai/ramulus) sob a **Apache License 2.0** (com o driver nativo multiplataforma em `native/computer/` licenciado sob **MIT**, fork independente de [`trycua/cua`](https://github.com/trycua/cua)). Abra o Workbench Web/H5 sem instalação a qualquer momento em [ramulus.app](https://ramulus.app), ou entre na lista de espera em [ramulus.dev](https://ramulus.dev/pt-BR/#waitlist) para instaladores assinados e **Ramulus Cloud** (Relay E2EE gerenciado multirregião, notificações push mobile sem configuração, sincronização E2EE entre dispositivos e Hosts sandbox hospedados).
