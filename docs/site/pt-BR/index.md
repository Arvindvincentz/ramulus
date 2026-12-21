---
title: Introdução ao Ramulus
description: "O Ramulus é um ambiente de desenvolvimento de código aberto para gerenciar agentes de programação, espaços de trabalho e árvores do Git em vários dispositivos."
section: getting-started
order: 1
---

# Introdução ao Ramulus

[English](../en/index.md)

**O Ramulus** executa agentes e terminais no seu computador. Os aplicativos para desktop, iOS, Android e web compartilham projetos e conversas. Todos permitem executar comandos, trabalhar com arquivos, revisar alterações do Git e aprovar ações.

Você pode [iniciar um PWA local com npm](getting-started/quickstart.md#npm), parear um computador em [ramulus.app](https://ramulus.app) ou baixar o aplicativo para desktop. Os projetos e Agents são executados no computador conectado.

## Recursos do ambiente de trabalho

- **Orquestração** — Os agentes podem delegar tarefas de forma recursiva entre espaços de trabalho. O grafo de orquestração define a ordem de execução de acordo com as dependências. Ramos independentes podem ser executados em paralelo.
- **Árvore de projetos** — A barra lateral esquerda agrupa os espaços e as árvores de trabalho do Git por projeto. Cada agente exibe seus subagentes, sessões do navegador e terminais.
- **Tela dividida** — É possível acompanhar a conversa, as alterações e os testes ao mesmo tempo. No celular, os dois painéis ficam um acima do outro na vertical ou lado a lado na horizontal, se houver espaço.
- **Integrações nativas** — O Ramulus integra pelo menos 21 agentes, como Codex, Claude Code e Gemini CLI, por meio das interfaces de linha de comando e dos protocolos de cada um. As contas e os fluxos de aprovação são mantidos.
- **Extensões** — Por padrão, as habilidades integradas são carregadas de diretórios privados de cada sessão. A biblioteca permite atribuir habilidades, servidores MCP e instruções por agente e espaço de trabalho.
- **Sincronização nativa** — Vem ativada por padrão e grava as entradas gerenciadas nos arquivos de configuração das ferramentas. É possível visualizar as atribuições, verificar conflitos, restaurar backups e desativar a sincronização.
- **Navegador e Computer Use** — Os agentes podem verificar páginas da web e operar janelas autorizadas. O usuário pode assumir o controle.
- **Interface generativa (GenUI)** — Cartões interativos em ambiente isolado exibem gráficos, comparações e formulários na conversa.

## Escolha seu caminho

| Objetivo | Comece por aqui |
| --- | --- |
| Baixar o Ramulus ou executá-lo com npm ou a partir do código-fonte | [Início Rápido](getting-started/quickstart.md) |
| Entender Host, Project, Workspace, Worktree e Agent | [Conceitos Fundamentais e Modelo de Trabalho](getting-started/work-model.md) |
| Conectar Claude Code, Codex, OpenCode ou ACP personalizado | [21+ Agents Externos Integrados](agents/overview.md) |
| Executar agentes em paralelo em Git Worktrees empilhados | [Workbench e Git Worktrees](guides/workbench-and-worktrees.md) |
| Coordenar DAGs multiagente, forks e pacotes de contexto | [Orquestração Multiagente](guides/orchestration.md) |
| Parear seu celular ou implantar um Relay E2EE auto-hospedado | [Multi-Host e Relay Auto-Hospedado](guides/multi-host-and-relay.md) |
| Consultar flags da CLI, códigos de saída e Pinned Agent Mode | [Referência da CLI](reference/cli.md) |
| Revisar limites rígidos de autorização e garantias de criptografia | [Segurança, Permissões e Privacidade](reference/security-and-privacy.md) |

## Código aberto e hospedagem própria

Todo o código do Ramulus está disponível no [GitHub](https://github.com/ramulus-ai/ramulus). O Host, os clientes e o serviço de retransmissão usam a licença Apache 2.0. O driver nativo deriva do [Cua](https://github.com/trycua/cua) e mantém a licença MIT. Conecte seus computadores pela rede local, pelo Tailscale ou por um servidor de retransmissão próprio com criptografia de ponta a ponta.
