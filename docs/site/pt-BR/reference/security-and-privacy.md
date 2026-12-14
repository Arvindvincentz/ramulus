---
title: Arquitetura de Segurança, Permissões e Privacidade
description: Como o Ramulus impõe propriedade local-first dos dados, isolamento de atores, limites rígidos de somente leitura, SecretVault no Keychain do sistema e relays Noise criptografados ponta a ponta.
section: reference
order: 2
---

# Arquitetura de Segurança, Permissões e Privacidade

[English](../../en/reference/security-and-privacy.md)

Como o Ramulus coordena repositórios locais, terminais, Agents de IA, navegadores e controle nativo de desktop, a segurança é projetada na **fronteira do Host**, em vez de depender de prompts de interface ou instruções ao LLM.

## Compromissos Fundamentais de Privacidade

1. O Ramulus Core funciona sem conta Ramulus nem telemetria obrigatória. O Host escolhido armazena projetos e conversas. Dispositivos pareados podem guardar cópias. Agentes podem enviar instruções, código, arquivos, imagens e resultados ao provedor configurado. Consulte a política dele antes de compartilhar dados pessoais ou sigilosos.
2. **Zero mutação não autorizada do diretório home**: Skills integradas (`ramulus-env`), preparação da Library do usuário e sondas isoladas de descoberta residem em diretórios privados do Host (`<RAMULUS_HOME>/...`). O Ramulus nunca modifica `~/.claude`, `~/.codex`, `~/.agents` nem seus repositórios Git, a menos que você habilite explicitamente o Native Sync ou execute uma ação Git.
3. **Acesso remoto com criptografia ponta a ponta**: Ao conectar-se por meio de um Relay auto-hospedado (`@ramulus/relay`), todas as requisições HTTP, fluxos SSE, tokens e quadros de mídia são encapsulados em criptografia do **protocolo Noise** verificada contra a chave pública **Ed25519** fixada do Host. Nem mesmo um Relay comprometido consegue decifrar o tráfego.
4. As funções disponíveis processam e-mail, IDs da conta e do dispositivo, Hosts e uso. O relay vê metadados da conexão. Sincronização e compartilhamentos criptografados guardam dados cifrados. Um Host hospedado pode processar texto aberto. Quem tiver o link completo pode ler e copiar. O áudio pode chegar ao Host escolhido ou ao serviço de voz do sistema. Ao ativar notificações, os Hosts conectados recebem tokens e preferências. O gateway e APNs ou FCM podem processar tokens e avisos reduzidos. Desative nas configurações.

## Modelo de Atores e Interceptação Mínima de Limites Rígidos

Toda requisição recebida pelo Host é autenticada como um de cinco atores explícitos:

- **`local-operator`**: Token local de loopback pertencente ao operador humano na máquina do Host.
- **`browser`**: Sessão Web/H5 pareada com elevação adicional (step-up) para alterações privilegiadas.
- **`device`**: Desktop, Mobile ou CLI remoto pareado portando um `DeviceGrant` com escopo restrito (lista de Workspaces permitidos + flags explícitas de capacidade).
- **`agent`**: Token `Ramulus-Agent` vinculado à sessão cujos direitos ativos derivam diretamente do registro do Agent (`permissionMode`, `allowedPeerHostIds` e `scopeFence` opcional).
- **`companion_turn`**: Principal dedicado de baixa confiança para execução do Companion com isolamento de conteúdo não confiável.

Skills fornecem orientação e **não concedem nenhuma permissão**. Independentemente do que um LLM peça à CLI, o Host impõe limites rígidos inegociáveis:

- **Plano de controle exclusivo para humanos**: Responder a prompts nativos de permissão do Agent (`agent.answer`), governança de execução de Hooks e Agendamentos, configurações da Library e Native Sync, promoção de conhecimento / aprovação de Spec, `project.delete`, `emergencyStop` / retomada de handoff / configurações de segurança do Computer e administração de Vault / Peer / Device do Host **nunca** podem ser invocados por um token de Agent.
- **Aplicação rígida de `read-only`**: No modo `read-only`, o Host bloqueia todas as APIs de escrita, terminais, mutações de Worktree e criação de filhos, além de passar a flag mais restritiva de somente leitura de cada Agent externo.
- **Delegação e permissões** Um Agent filho não pode elevar seu `permissionMode` acima do nível do pai nem ampliar a lista `allowedPeerHostIds` do pai.
- **Contenção de processos e sandboxes**: Pontes main/preload do Electron validam a origem do frame principal; guests embarcados do Browser executam em partições isoladas sem Node; iframes GenUI rodam sob `ramulus-sandbox://frame/<token>` com `connect-src 'none'; object-src 'none'; frame-src 'none'`; executores de CLI evitam interpolação de shell (`shell: false`).

## Proteção e Redação de Segredos

- As chaves mestras de criptografia do `SecretVault` residem no Keychain do seu sistema operacional (`dev.ramulus.host.vault`).
- Valores secretos registrados são removidos automaticamente de logs, detalhes de erro de comandos, transcrições exportadas, indexação de busca do History e cargas úteis redigidas de notificações push mobile.

## Relatando uma Vulnerabilidade de Segurança

**Não relate vulnerabilidades em issues ou discussões públicas.**

- [Relatar uma vulnerabilidade em particular](https://github.com/ramulus-ai/ramulus/security/advisories/new) · [security@ramulus.dev](mailto:security@ramulus.dev)
- Inclua a versão afetada, as etapas para reproduzir o problema e o impacto.
- Nosso objetivo é confirmar o recebimento de relatos privados em até **72 horas** e coordenar a divulgação responsável.
