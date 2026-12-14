---
title: Conceitos Fundamentais e Modelo de Trabalho
description: Entenda a hierarquia Host → Project → Workspace / Worktree → Agent do Ramulus, os estados de ciclo de vida e a autoridade transacional local-first.
section: getting-started
order: 3
---

# Conceitos Fundamentais e Modelo de Trabalho

[English](../../en/getting-started/work-model.md)

Todo fluxo de trabalho no Ramulus — iniciado pelo Desktop, Mobile, Web/H5, CLI ou por um agendamento no Plans — segue um único modelo claro de propriedade:

```text
Host (máquina local ou remota)
└── Project (grupo lógico, opcionalmente CompositeProject multi-Host)
    └── Workspace (um diretório real ou Git Worktree em um Host)
        └── Agent (uma conversa contínua e sessão nativa)
            └── Child Agent (subtarefa delegada no mesmo Workspace ou em um Workspace pareado)
```

## As Cinco Entidades Fundamentais

| Entidade | Propriedade e Ciclo de Vida | O que representa |
| --- | --- | --- |
| **Host** | Uma máquina (`~/.ramulus` por padrão) | O serviço local autoritativo (`@ramulus/host`) responsável pelo estado SQLite (`host.db`), `SecretVault`, processos de Agents, terminais, agendador do Plans e drivers de Browser e Computer. Cada recurso possui identidade qualificada pela origem `(hostId, dataEpoch, id)`. |
| **Project** | Contêiner lógico | Agrupa Workspaces relacionados — como o checkout principal de um repositório mais seus Worktrees ativos, ou múltiplos microsserviços. Um Project pessoal integrado mantém seu Workspace Home e o Workspace do seu Companion. |
| **Workspace** | Vinculado exatamente a um Host e diretório | Um diretório real no disco (pasta comum, repositório Git ou Git Worktree empilhado). Cada diretório é registrado uma única vez; reabri-lo leva diretamente ao Workspace existente. Você pode mover um Workspace entre Projects sem perder arquivos nem histórico de Agents. |
| **Agent** | Vinculado a um Workspace por toda a vida | Uma conversa contínua sustentada por um adaptador de Agent externo (`codex`, `claude`, `opencode`, `agy`, etc.). Rascunhos de novos Agents permanecem locais até que a primeira mensagem seja enviada. |
| **Run e Plan** | Pertencentes ao Host do Workspace | Registros duráveis de execução tanto para turnos interativos quanto para automações agendadas. O Plans continua disparando no horário previsto mesmo com a interface Desktop ou Mobile fechada. |

## Estados do Ciclo de Vida do Agent e Selos de Atenção

O Ramulus expõe o status real de execução com transparência, em vez de reduzir tudo a um indicador giratório:

- **Estados ativos**: `pending` (admitido, iniciando), `running` (transmitindo saída ou chamadas de ferramenta), `waiting` (aguardando um Agent filho, aprovação de permissão ou resposta do usuário).
- **Estados estabilizados**: `idle` (pronto para o próximo turno), `done` (subagente/tarefa concluída explicitamente), `paused`, `interrupted`, `failed`.
- **Estado de segurança — `unknown`**: Exibido quando uma falha inesperada, reinicialização ou queda de resposta de rede impede o Host de confirmar se um disparo externo foi concluído. O Ramulus nunca reexecuta silenciosamente efeitos colaterais ambíguos; em vez disso, exibe o ID do comando e as evidências de recuperação para que você inspecione e libere explicitamente o bloqueio.
- **Selos de atenção**: `approval` (solicitação nativa de permissão aguardando sua decisão), `question` (o Agent fez uma pergunta estruturada), `failure` (erro de turno) e `review` (trabalho concluído pronto para revisão).

## Clientes Local-First sob Autoridade do Host

1. **Renderização local instantânea** — Preferências, layout da interface, rascunhos e projeções em IndexedDB ficam salvos localmente para que Desktop, Mobile e Web/H5 renderizem imediatamente ao abrir e continuem legíveis durante breves desconexões.
2. **O Host detém a verdade consolidada** — Toda gravação passa por um comando idempotente no Host com um `commandId` gerado pelo cliente e um recibo durável gravado em transações SQLite. Se uma resposta se perder no caminho, o cliente recupera o resultado original exato com `ramulus receipt get <commandId>` em vez de duplicar trabalho.
3. **Interface Desktop ≠ processo do Host** — Fechar a janela do Desktop mantém o Host gerenciado em execução para que Agents de longa duração, agendamentos no Plans e conexões mobile pareadas permaneçam ativos. Use **Configurações › Host** ou `ramulus host restart --when-idle` para manutenção segura sem interrupções.

## Ramificando Seu Trabalho: Agents Filhos vs Forks

- **Agent Filho** (`delegation` / subagent): Criado para resolver uma subtarefa com escopo definido em paralelo (opcionalmente em um Worktree irmão ou em um Peer Host autorizado). Devolve resultados estruturados ao Agent pai.
- **Fork** (`forkOf`): Uma conversa irmã ramificada a partir de um turno existente para explorar uma implementação alternativa sem poluir a conversa original. Suporta fork nativo do protocolo quando anunciado pelo executor e fork contínuo com transporte de contexto em todos os demais.
- **Arquivamento**: Agents estabilizados podem ser arquivados em armazenamento somente leitura preservando o histórico completo pesquisável em **History**. Agents ativos ou em espera são protegidos contra arquivamento acidental.
