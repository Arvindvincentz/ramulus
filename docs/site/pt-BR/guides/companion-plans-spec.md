---
title: Companion, Plans (Agendamentos e Webhooks) e Spec
description: Transforme o estado ao vivo do Host em um companheiro expressivo com Companion, automatize tarefas recorrentes ou disparadas por webhook no Plans e revise mudanças com clareza no Spec.
section: guides
order: 4
---

# Companion, Plans (Agendamentos e Webhooks) e Spec

[English](../../en/guides/companion-plans-spec.md)

Além das conversas interativas de programação, o Ramulus oferece três destinos de primeira classe que mantêm seus projetos organizados antes, durante e entre as sessões de código.

## Companion — Um Companheiro Vivo Baseado em Estado Real

O Companion padrão chama-se **Ramulus**. Longe de ser um enfeite decorativo, o Companion acompanha a atividade real do Host e dos Agents, mantém um Workspace pessoal dedicado (`role: companion`) e pode fazer triagem de atualizações, lembrar você de aprovações pendentes ou coordenar acompanhamentos em segundo plano.

- **Expressões ligadas à realidade**: Os estados visuais do Companion refletem a execução real do Host — repouso calmo, trabalho focado, aguardando atenção ou offline.
- **Fronteira rígida de confiança**: Os turnos do Companion executam sob um ator explícito `companion_turn` com isolamento de conteúdo não confiável e portões de aprovação exclusivamente humanos para ações sensíveis.
- **Criação guiada e personalização**: Personalize a personalidade, o resumo de memória, os gatilhos e a aparência do Companion por meio do assistente guiado do Companion.

## Plans — Automações Agendadas e Webhooks

O **Plans** permite que seu Host execute fluxos de engenharia recorrentes ou orientados a eventos mesmo quando a janela do Desktop estiver fechada:

- **Cadências conscientes de fuso horário IANA**: Agende execuções horárias, diárias, em dias úteis ou semanais direcionadas a um Agent existente ou a um novo modelo de Agent dentro de um Workspace específico. Mudanças de horário de verão são tratadas de forma determinística (horários locais repetidos usam o primeiro instante; horários inexistentes são ignorados).
- **Políticas de recuperação após inatividade**: Escolha se um Host que acorda após suspensão deve ignorar ocorrências perdidas ou executar a ocorrência elegível mais recente.
- **Entrada pública via Webhook**: Quando pareado com um Relay auto-hospedado (ou com o futuro Ramulus Cloud), exponha webhooks com escopo `POST /hooks/:publicHookId` que encaminham eventos do GitHub, CI ou monitoramento diretamente para o seu Host local sem expor seu IP residencial.
- **Slots compartilhados e histórico honesto de Runs**: Execuções interativas e agendadas compartilham os slots de execução do Host de forma organizada, com registros separados de fila, admissão e resultado nativo.

```sh
# Inspecionar Plans e disparar ou revisar Runs pela CLI
pnpm ramulus plan list --json
pnpm ramulus run list --limit 20 --json
```

## Spec — Fluxo Leve e Aprimorado de Especificações

O **Spec** conecta ideias iniciais a pull requests bem estruturados:

- **Armazenamento em modo duplo**: Mantenha Specs pessoais ou entre projetos globalmente, ou armazene Specs com escopo de projeto diretamente dentro do seu repositório para que equipe e Agents compartilhem uma única fonte de verdade.
- **Revisão inline na Fronteira de Planejamento**: Redija ou revise uma Spec com um Agent sob uma cerca de escopo `spec` explícita — revisando requisitos propostos, trade-offs arquiteturais e tarefas inline antes de autorizar edições no código de implementação.
- **Promoção de conhecimento**: Decisões de design verificadas permanecem sob aprovação humana pela autoridade do Host, garantindo que rascunhos não revisados nunca sobrescrevam silenciosamente convenções estabelecidas.
