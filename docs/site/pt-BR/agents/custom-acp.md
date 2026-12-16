---
title: Agents ACP Personalizados e ACP Registry
description: Instale agentes verificados do ACP Registry oficial ou conecte qualquer executável local compatível com o Agent Client Protocol (ACP v1).
section: agents
order: 2
---

# Agents ACP Personalizados e ACP Registry

[English](../../en/agents/custom-acp.md)

Além dos 21 adaptadores integrados, o Ramulus implementa a especificação completa do **Agent Client Protocol (ACP v1)** para que você conecte qualquer Agent de programação compatível — open-source, interno ou experimental — em segundos.

## Instalando pelo ACP Registry Oficial

O Ramulus conecta-se diretamente ao ACP Registry oficial (`https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json`) usando transporte exclusivamente HTTPS, limites rígidos de redirecionamento e tamanho, proteções SSRF contra IPs privados, verificação SHA-256 fail-closed e contenção contra zip-slip / realpath na extração.

Os downloads de binários exigem um SHA-256 do fornecedor. Com `custom-add --isolate-home`, é possível criar perfis HOME e XDG separados. As definições personalizadas existentes têm prioridade sobre os adaptadores integrados com o mesmo ID.

Você pode explorar e instalar Agents verificados em **Configurações › Agents › ACP Registry** ou pela CLI:

```sh
# Pesquisar no catálogo oficial do ACP Registry
pnpm ramulus agents registry "code"

# Forçar atualização dos metadados do catálogo
pnpm ramulus agents registry --refresh

# Instalar um agente via binário verificado, npx ou uvx
pnpm ramulus agents registry-install <registryId> --channel binary
pnpm ramulus agents registry-install <registryId> --channel npx --id my-acp-agent
```

Entradas do registro que correspondem a um dos 21 adaptadores nativos de primeira classe do Ramulus são mapeadas automaticamente para o adaptador nativo mais completo, em vez de criar uma entrada genérica duplicada.

## Registrando um Agent ACP Local Personalizado

Se você criou um servidor ACP interno ou deseja testar um build local de CLI, valide primeiro o handshake `initialize` do ACP (sem prompts e sem interpolação de shell via `shell: false`) e depois registre o executor:

```sh
# 1. Verificar o handshake initialize do ACP sem iniciar uma sessão
pnpm ramulus agents custom-test /usr/local/bin/my-agent --args "--acp"

# 2. Registrar o executor ACP personalizado no Host selecionado
pnpm ramulus agents custom-add my-agent \
  --name "My Internal Agent" \
  --command /usr/local/bin/my-agent \
  --args "--acp" \
  --env "MY_AGENT_MODE=strict"

# 3. Listar ou remover executores ACP personalizados
pnpm ramulus agents custom-list --json
pnpm ramulus agents custom-remove my-agent
```

Uma vez registrados, os Agents ACP personalizados recebem automaticamente:

- Descoberta isolada de modelos e esforços de raciocínio (com pré-aquecimento em segundo plano em cache no arquivo `executor-cache.json`)
- Prompts nativos de permissão ACP, streaming de chamadas de ferramenta e encaminhamento de servidores MCP
- Suporte nativo a `fork` sempre que o servidor anunciar `sessionCapabilities.fork`
- Reconhecimento completo das Skills integradas do `ramulus-env` (além de lembretes compactos pós-compactação em `compaction_update`)

## Sobrescrita de Caminho de Binário

Para qualquer executor integrado, defina `RAMULUS_AGENT_<ID>_BIN` antes de iniciar o Host para testar um build personalizado ou nightly sem alterar o `PATH` do sistema:

```sh
RAMULUS_AGENT_CODEX_BIN=/opt/codex-nightly/bin/codex pnpm host
```
