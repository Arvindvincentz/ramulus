---
title: Início Rápido
description: Os projetos e Agents são executados no computador conectado.
section: getting-started
order: 2
---

# Início Rápido

[English](../../en/getting-started/quickstart.md)

Você pode [iniciar um PWA local com npm](#npm), parear um computador em [ramulus.app](https://ramulus.app) ou baixar o aplicativo para desktop.

## npm

Com Node.js 24.x (a partir de 24.22.2) e `tar`, execute o [iniciador do npm](https://www.npmjs.com/package/ramulus-ai) para abrir o ambiente de trabalho no navegador.

```sh
npx --yes --ignore-scripts ramulus-ai
```

O iniciador reutiliza um Host local conectado ou baixa e verifica a versão para macOS (arm64 ou x64), Windows x64 ou Linux (arm64 ou x64) com glibc. Mantenha o terminal aberto enquanto o Host estiver em primeiro plano.

**Instale o PWA local.** Selecione **Configurações → Geral → Instalar o Ramulus** e confirme no navegador. Use o mesmo perfil e a mesma porta nas próximas vezes. Para executar em segundo plano, pare o Host em primeiro plano com Ctrl+C, execute `npx --yes --ignore-scripts ramulus-ai pwa` e confira o endereço antes de confirmar.

Acrescente `serve` ao fim do comando para iniciar o Host sem abrir o navegador. Use `app .` para abrir a pasta atual no aplicativo para desktop ou iniciar o instalador.

## Começar pelo ramulus.app

Abra [ramulus.app](https://ramulus.app) no navegador ou no PWA instalado. Se já tiver um convite, selecione **Parear um computador**. Para começar neste computador, copie o comando a seguir e execute-o no terminal.

```sh
npx --yes --ignore-scripts ramulus-ai pwa --pair
```

Confira o endereço do Host e confirme a inicialização em segundo plano se solicitado. Se o Host já estiver em primeiro plano, mantenha o terminal dele aberto. Adicione a pasta do projeto na janela local. Após o pareamento, você pode instalar o Ramulus ou consultar as instruções do navegador.

- Se a opção **Conectar ao ramulus.app** aparecer em **Configurações → Geral**, selecione-a, confira o acesso a todos os espaços de trabalho e confirme. Permita o acesso à rede local se solicitado.
- Confira as permissões em **Pareamento de dispositivos → Criar convite de dispositivo**. No mesmo computador, escolha **Adicionar endereço personalizado** e insira o endereço local da área de trabalho (por padrão, `http://127.0.0.1:14317`). Crie e copie o convite e escolha **Parear um computador → Colar convite / arquivo** na janela original.

Cada endereço mantém sua própria sessão. Basta instalar um deles. No mesmo perfil, atualize a janela original se necessário. Em celulares ou tablets, [pareie um Host acessível](../guides/multi-host-and-relay.md).

## Baixar para desktop ou Android

Escolha o [instalador][desktop] para seu sistema e processador. O aplicativo para desktop inclui o Host local e a CLI.

- macOS · Apple Silicon (arm64) / Intel (x64) · `.dmg`
- Windows · x64 · `.exe`
- Linux · x64 · `.AppImage`, `.deb`, `.rpm`
- [Android][android] · arquivo `.apk` assinado · emparelhe o aplicativo com o Host do computador

O sistema pode bloquear a primeira execução se a versão para macOS não tiver notarização da Apple ou o instalador para Windows não estiver assinado. Veja as somas de verificação e as notas da versão em [GitHub Releases](https://github.com/ramulus-ai/ramulus/releases).

## Host portátil para Linux

O [Host portátil][linux] para Linux com glibc inclui o Node. Baixe o `.tar.gz` para sua CPU e o arquivo `.sha256` correspondente da mesma versão em uma pasta vazia.

- [ARM64 (aarch64)][linux-arm64] · `ramulus-ai-host-linux-arm64-gnu-*.tar.gz` · [SHA-256][linux-arm64.sha256]
- [x64 (x86_64)][linux-x64] · `ramulus-ai-host-linux-x64-gnu-*.tar.gz` · [SHA-256][linux-x64.sha256]

```sh
sha256sum -c *.tar.gz.sha256 && tar -xzf ./*.tar.gz && cd ramulus-host && ./ramulus-host
```

Encaminhe a porta 14317 com o comando SSH abaixo. Na primeira conexão, execute `./ramulus-host pair` na pasta extraída em outra sessão SSH. Abra o link privado no seu computador. Pule as etapas do npm.

[Guia do servidor](https://github.com/ramulus-ai/ramulus/blob/main/scripts/npm/host/README.md)

[desktop]: https://ramulus.dev/pt-BR/download/
[android]: https://ramulus.dev/pt-BR/download/#mobile
[linux]: https://ramulus.dev/pt-BR/download/#portable-linux
[linux-arm64]: https://releases.ramulus.dev/download/stable/portable-linux-arm64
[linux-arm64.sha256]: https://releases.ramulus.dev/download/stable/portable-linux-arm64.sha256
[linux-x64]: https://releases.ramulus.dev/download/stable/portable-linux-x64
[linux-x64.sha256]: https://releases.ramulus.dev/download/stable/portable-linux-x64.sha256

## Linux via SSH

No computador, substitua `user@server` pelo destino SSH. Depois de se conectar, execute o segundo comando no servidor Linux (arm64 ou x64) com Node e tar conforme indicado acima.

```sh
ssh -o ExitOnForwardFailure=yes -L 127.0.0.1:14317:127.0.0.1:14317 user@server
```

```sh
npx --yes --ignore-scripts ramulus-ai --port 14317 serve
```

Em outra sessão SSH, execute o comando abaixo. No seu navegador pessoal, abra apenas o link de uso único que começa com `http://127.0.0.1:14317/pair#`.

```sh
npx --yes --ignore-scripts ramulus-ai --port 14317 host pair
```

Mantenha o túnel aberto e a porta pública fechada. Depois, acesse <http://127.0.0.1:14317> no mesmo navegador. Ctrl+C encerra o serviço em primeiro plano.

## Pré-requisitos

**Para executar o código-fonte**, confira os pré-requisitos e siga a etapa 1. Se o Ramulus já estiver em execução, pule para a etapa 2.

| Requisito | Versão Recomendada | Observações |
| --- | --- | --- |
| **Node.js** | `24.22.2` | Necessário para o runtime do Host e a toolchain de build |
| **pnpm** | `10.28.1` | Gerenciador de pacotes do monorepo (`corepack enable`) |
| **Git** | `2.40+` | Necessário para fluxos de Worktree multinível e diffs |
| **CLI de Agent Externo** | Pelo menos 1 | ex.: `claude`, `codex`, `opencode`, `gemini`, `pi` ou qualquer CLI ACP v1 |
| **Toolchain Rust** *(opcional)* | Stable | Necessária apenas ao recompilar o driver nativo `ramulus-computer` a partir do código-fonte |

## 1. Instale as dependências e inicie

```sh
git clone https://github.com/ramulus-ai/ramulus.git
cd ramulus

# Instalar dependências do workspace
pnpm install --frozen-lockfile

# Iniciar o Desktop e subir automaticamente o Host local (com hot-swap HTTP no processo)
pnpm dev
```

Modos de inicialização comuns conforme sua configuração:

| Comando | O que inicia |
| --- | --- |
| `pnpm dev` | Electron Desktop conectado ao Host local gerenciado. |
| `pnpm dev:all` | Host com hot-reload em dois níveis junto com o Desktop (adicione `--web` para rodar também o Web/H5 ou `--takeover` para substituir um Host gerenciado ocioso). |
| `pnpm host` | Serviço Host local em primeiro plano sem abrir o Desktop (ideal para servidores Linux headless). |
| `pnpm start:web` | Compila o pacote PWA Web/H5 e inicia um Host que o serve. Execute `pnpm ramulus host pair` para abrir um link único de pareamento no navegador. |
| `pnpm ramulus status` | Verifica se o Host local está acessível e exibe os Workspaces autorizados. |

## 2. Conclua o Onboarding inicial

Na tela de conexão de [ramulus.app](https://ramulus.app), informe o endereço do Host e o código de oito caracteres gerado em **Configurações › Parear dispositivos** no computador que executa o Ramulus. Você também pode colar um convite ou parear depois. No celular, a etapa de configuração da barra de navegação é ignorada.

No computador, confira estas configurações ao iniciar ou mais tarde, conforme necessário.

- **Aparência e Tipografia** — Escolha o modo Claro ou Escuro, selecione uma das seis paletas OKLCH (`neutral`, `ramulus`, `paper`, `rose`, `iris`, `slate`) e escolha uma predefinição de leitura (`Balanced`, `Modern Studio`, `Editorial Reading`, `Engineering Dense`, `Large Comfort`).
- **Barra de Destinos e Layout** — Defina se a barra de destinos de `54px` permanece visível e quais destinos (`Workbench`, `Computer`, `History`, `Plans`, `Spec`, `Library`, `Companion`) ficam fixados.
- **Descoberta de Agents** — O Ramulus verifica automaticamente o seu `PATH` e os locais padrão de instalação em busca de CLIs de Agents externos suportados, sem modificar seus arquivos de configuração.
- **Permissões (macOS / Linux)** — Opcionalmente, revise as permissões de Gravação de Tela, Acessibilidade, Rede Local e Microfone caso planeje usar o Ramulus Computer, ditado por voz ou descoberta em LAN.

## 3. Conecte seu primeiro Agent externo

Se você já usa Claude Code, Codex, OpenCode, Gemini CLI ou qualquer outra CLI suportada no seu terminal, **nenhum login adicional é necessário** — o Ramulus aproveita sua autenticação nativa automaticamente.

Em **Configurações › Agents**, você pode verificar e instalar Agents ou fazer login. Se você clonou o repositório, também pode executar os comandos a seguir na pasta dele.

```sh
# Listar todos os executores detectados, versões e status de login
pnpm ramulus agents

# Verificar os lançamentos oficiais mais recentes e instalar um executor pelo canal nativo
pnpm ramulus agents check
pnpm ramulus agents install codex

# Iniciar um fluxo unificado de login ou vincular uma credencial do SecretVault
pnpm ramulus agents login claude
```

## 4. Abra um Project e execute seu primeiro turno

1. Pressione **`⌘O`** (macOS) ou **`Ctrl+O`** (Windows/Linux) para importar uma pasta, escanear um diretório pai em busca de repositórios Git ou clonar diretamente do GitHub.
2. Pressione **`⌘T`** para abrir um novo rascunho de Agent dentro desse Workspace. Nada é gravado no Host até você enviar seu primeiro prompt.
3. Escolha o chip de **Executor**, **Modelo**, **Esforço de Raciocínio / Camada Rápida** e **Modo de Permissão** (`Read-only`, `Always ask`, `Auto` ou `Full access`).
4. Envie seu prompt. Qualquer solicitação de permissão de ferramenta, pergunta de esclarecimento ou plano nativo emitido pelo Agent externo aparece diretamente no fio da conversa e repassa sua decisão de volta pelo protocolo nativo do Agent.

## Próximos passos

- Entenda como Hosts, Projects, Workspaces, Worktrees e Agents se articulam em [Conceitos Fundamentais e Modelo de Trabalho](work-model.md).
- Explore todos os 21 adaptadores integrados e o ACP personalizado em [Visão Geral de Agents Externos](../agents/overview.md).
- Pareie seu celular ou outro notebook em [Multi-Host e Relay Auto-Hospedado](../guides/multi-host-and-relay.md).
