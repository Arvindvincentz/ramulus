---
title: Solução de Problemas, FAQ e Roadmap
description: Soluções para permissões TCC do macOS, sandboxes no Linux, detecção de Agents no PATH, recuperação de recibos de turnos unknown e FAQ sobre Open-Core vs Ramulus Cloud.
section: reference
order: 3
---

# Solução de Problemas, FAQ e Roadmap

[English](../../en/reference/troubleshooting.md)

## Verificação Rápida de Saúde

Comece qualquer diagnóstico executando o verificador integrado em **Configurações › System Doctor e Dados** ou pelo terminal:

```sh
pnpm ramulus doctor --json
pnpm ramulus status --json
pnpm ramulus agents
```

## Problemas Comuns e Soluções

### 1. CLI de Agent externo não detectada ou desatualizada

- Confirme se o executável está disponível no seu shell de login (`which claude`, `which codex`, `which opencode`).
- Force uma nova varredura de descoberta com `pnpm ramulus agents refresh`.
- Se você instalou uma CLI em um caminho customizado fora do `PATH` padrão ou de `~/.local/bin`, aponte diretamente para ela com `RAMULUS_AGENT_<ID>_BIN=/path/to/binary`.

### 2. Permissões do macOS (Acessibilidade, Gravação de Tela, Rede Local)

- Abra **Configurações › Permissões do Sistema** no Desktop para inspecionar em tempo real os estados das permissões TCC do macOS e ir direto ao painel exato dos Ajustes do Sistema.
- Ao compilar localmente a partir do código-fonte, execute `pnpm --filter @ramulus/desktop setup:mac-cert` uma vez antes de `package:local` para que as permissões TCC do macOS e as ACLs do Keychain permaneçam estáveis entre recompilações, sem pedir confirmação toda vez.

### 3. Erro de sandbox do Electron no Desktop Linux (`zygote` / `SIGTRAP`)

- Em contêineres Linux minimalistas ou ambientes sem namespaces de usuário do Chromium, use o fluxo independente Host + Web/H5 (`pnpm start:web` + `pnpm ramulus host pair`) em vez de desabilitar a sandbox do Electron.

### 4. Agent exibindo estado `unknown` ou CLI retornando código de saída `6`

- O código de saída `6` (`outcome_unknown`) significa que o comando foi enviado, mas a resposta foi perdida antes que a confirmação chegasse.
- **Nunca reexecute às cegas** o comando de mutação. Primeiro inspecione o recibo durável original:

```sh
pnpm ramulus receipt get <command-id> --json
```

- Depois de verificar o que realmente ocorreu no Host, limpe a trava de segurança pelo banner de recuperação no Workbench ou pela CLI.

### 5. Atualizações locais do `host.db` entre versões

- A partir da linha de base de schema `v17` (atualmente `v27`), o Host cria automaticamente um backup rotativo consistente com WAL antes da migração (`VACUUM INTO`) antes de aplicar migrações sequenciais progressivas, com rollback atômico se qualquer etapa falhar. Você não precisa apagar `~/.ramulus` ao atualizar.

## Perguntas Frequentes (FAQ)

### O Ramulus exige conta na nuvem ou assinatura?

Não. O Ramulus Core é **código aberto sob Apache-2.0** (com `native/computer/` sob **MIT**) e roda 100% localmente com suas próprias CLIs de Agents externos, LAN, Tailscale e Relay auto-hospedado em Docker.

### Qual é a diferença entre Ramulus Core e Ramulus Cloud?

- **Ramulus Core (Gratuito, Código Aberto)**: Desktop completo, Mobile, Web/H5, CLI, pelo menos 21 adaptadores de Agents, ACP personalizado, Worktrees, Orquestração, Companion, Plans, Spec, Library, Browser, Computer, Host local e Relay E2EE auto-hospedado de instância única.
- **Ramulus Cloud (Serviço Gerenciado em Breve)**: Cluster global multirregião de Relay E2EE (sem configuração de VPS/domínio), notificações push oficiais APNs/FCM sem configuração, descoberta automática de Hosts vinculada à conta e sincronização/backup E2EE entre dispositivos, Cloud Hosted Sandbox Hosts 24/7 e controles corporativos de SSO/RBAC/Auditoria.

### O Ramulus armazena ou usa meu código ou prompts para treinamento?

O Ramulus Core funciona sem conta Ramulus nem telemetria obrigatória. O Host escolhido armazena projetos e conversas. Dispositivos pareados podem guardar cópias. Agentes podem enviar instruções, código, arquivos, imagens e resultados ao provedor configurado. Consulte a política dele antes de compartilhar dados pessoais ou sigilosos. [Arquitetura de Segurança, Permissões e Privacidade](security-and-privacy.md)

## Downloads e suporte

- [GitHub Releases](https://github.com/ramulus-ai/ramulus/releases) · [Baixar o Ramulus ou executar a partir do código-fonte](../getting-started/quickstart.md)
- [Perguntas e ideias](https://github.com/ramulus-ai/ramulus/discussions) · [GitHub Issues](https://github.com/ramulus-ai/ramulus/issues)
- [Relatar uma vulnerabilidade em particular](https://github.com/ramulus-ai/ramulus/security/advisories/new) · [security@ramulus.dev](mailto:security@ramulus.dev)
