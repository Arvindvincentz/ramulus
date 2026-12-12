---
title: Referência da CLI e Contrato de Automação
description: Visão completa das 33 famílias de comandos da CLI do Ramulus, envelope JSON, códigos de saída determinísticos de 0 a 6, Pinned Agent Mode e URIs ramulus://.
section: reference
order: 1
---

# Referência da CLI e Contrato de Automação

[English](../../en/reference/cli.md)

A **CLI `ramulus`** (`@ramulus/cli`) é um cliente de primeira classe sobre `@ramulus/client` — utilizando exatamente o mesmo contrato HTTP/SSE do Host que o Desktop, Mobile e Web/H5. Ela suporta tanto saída localizada para leitura humana no terminal (`en` / `zh-CN`) quanto envelopes JSON estritamente determinísticos em inglês para scripts e auto-orquestração de Agents.

## Usar o inicializador do npm

Após a [instalação](../getting-started/quickstart.md#npm), substitua `ramulus` por `ramulus-ai cli` no início dos exemplos a seguir. O pacote `ramulus` no npm pertence a outro projeto.

```sh
npm install -g --ignore-scripts https://github.com/ramulus-ai/ramulus/releases/download/npm-v0.1.0-beta.2/ramulus-ai-0.1.0-beta.2.tgz
```

Execute o primeiro comando em um terminal e os outros dois em outro. Mantenha os links de pareamento em sigilo.

```sh
ramulus-ai serve
ramulus-ai cli --help
ramulus-ai project list --json
```

### Pacotes para desenvolvedores

- Automação local · [`@ramulus-ai/sdk`](https://github.com/ramulus-ai/ramulus/blob/main/scripts/npm/developer/sdk/README.md)
- Hospedagem própria · [`@ramulus-ai/relay`](https://github.com/ramulus-ai/ramulus/blob/main/scripts/npm/developer/relay/README.md)
- Agentes ACP personalizados · [`@ramulus-ai/create-plugin`](https://github.com/ramulus-ai/ramulus/blob/main/scripts/npm/developer/create-plugin/README.md) · [`@ramulus-ai/plugin-sdk`](https://github.com/ramulus-ai/ramulus/blob/main/scripts/npm/developer/plugin-sdk/README.md)

## Ajuda em Quatro Níveis e Autodescoberta

Nunca adivinhe flags — todo comando é registrado declarativamente e pode ser inspecionado:

```sh
ramulus --help                         # H0: Famílias de comandos de nível superior
ramulus <family> --help                # H1: Subcomandos dentro de uma família
ramulus <family> <subcommand> --help   # H2: Flags, tipos e exemplos
ramulus help <topic>                   # H3: Guias conceituais integrados
ramulus commands --json                # Catálogo completo de comandos legível por máquina
ramulus schema <command> --json        # JSON Schema exato para um comando
ramulus completion <zsh|bash|fish>     # Scripts de autocompletar para o shell
```

## Famílias de Comandos (33 Famílias + `vault`)

| Grupo | Famílias de Comandos |
| --- | --- |
| **Núcleo e Introspecção** | `version`, `commands`, `schema`, `context`, `receipt`, `status`, `doctor`, `resolve`, `completion` |
| **Projects e Código** | `project` (`projects`), `workspace`, `worktree`, `git`, `terminal` |
| **Agents e Orquestração** | `agent`, `assignment`, `graph`, `executors` (`agents`), `extensions`, `usage` |
| **Capacidades Integradas** | `browser`, `computer`, `genui`, `plan`, `run`, `pet`, `spec`, `history` |
| **Library e Credenciais** | `library`, `skills`, `profile`, `suite`, `vault` |
| **Host e Multidispositivo** | `host` (`status`, `review`, `apply`, `restart --when-idle`, `pair`, `invite`, `add`, `use`, `list`, `devices`, `revoke`, `peer`, `capacity`, `recommend`) |

## Envelope JSON Determinístico e Códigos de Saída

Informe `--json` em qualquer comando para obter um contrato de máquina estável:

```json
{
  "ok": true,
  "schemaVersion": 1,
  "command": "status",
  "hostId": "h-local",
  "dataEpoch": 1,
  "data": {}
}
```

| Código de Saída | Significado | Orientação para Automação |
| --- | --- | --- |
| `0` | Sucesso (incluindo `--help` e `version`) | Prosseguir normalmente |
| `1` | Erro de execução, transporte ou `5xx` do Host | Inspecionar stderr / `error.message` |
| `2` | Argumentos, flags ou schema inválidos, ou comando desconhecido | Corrigir a invocação do comando |
| `3` | Falha de autenticação, escopo proibido ou violação do Pinned Agent Mode | **Não repetir** nem tentar sobrescrever credenciais |
| `4` | Recurso não encontrado (`404`) | Verificar ID do recurso ou Host selecionado |
| `5` | Conflito, limite de taxa, rejeição de cota/cerca (`busy`, `workspace_busy`) ou timeout de espera limitada | O trabalho em segundo plano continua após o timeout; inspecione o estado antes de agir |
| `6` | **`outcome_unknown`** (resposta perdida após o disparo) | **Sempre inspecione `ramulus receipt get <command-id> --json` antes de tentar novamente** |

## Pinned Agent Mode

Quando o Host inicia um Agent externo dentro do Ramulus, ele injeta `RAMULUS_AGENT_TOKEN` e adiciona um shim privado da CLI no início do `PATH` do processo filho. No **Pinned Agent Mode**:

- A CLI fica travada estritamente ao Host emissor e nunca lê tokens locais do operador.
- Passar `--host`, `--hosts`, `--all-hosts` ou comandos exclusivos do operador falha imediatamente com código de saída `3`.
- A delegação autorizada entre Hosts passa exclusivamente pelo `PeerHostBinding` verificado do Host emissor.

## Gramática de URIs `ramulus://` e Variáveis de Ambiente

Cole qualquer URI `ramulus://` no Workbench (`⌘K`) ou passe-a para `ramulus resolve <uri>`:

- `ramulus://agent/<id>` · `ramulus://workspace/<id>` · `ramulus://project/<id>`
- `ramulus://plan/<id>` · `ramulus://spec/<id>` · `ramulus://pet/<id>`

Principais variáveis de ambiente:

| Variável | Finalidade |
| --- | --- |
| `RAMULUS_HOME` | Diretório home do produto (`~/.ramulus` por padrão) |
| `RAMULUS_HOST_URL` | Origem loopback customizada do Host (ex.: `http://127.0.0.1:4317`) |
| `RAMULUS_LOCALE` | Sobrescreve o idioma da interface de terminal (`en` ou `zh-CN`; `--json` permanece em inglês) |
| `RAMULUS_AGENT_<ID>_BIN` | Sobrescreve o caminho do executável de um Agent externo específico |
| `RAMULUS_RELAY_URL` | URL WebSocket do Relay auto-hospedado |
