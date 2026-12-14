---
title: Aparência, Tipografia, GenUI e Busca no Histórico
description: Personalize 6 paletas OKLCH, códigos compartilháveis do Custom Theme Studio, Typography Studio de quatro papéis, cartões interativos GenUI, busca FTS5 no Histórico e backups criptografados.
section: guides
order: 7
---

# Aparência, Tipografia, GenUI e Busca no Histórico

[English](../../en/guides/appearance-and-personalization.md)

O Ramulus foi projetado para ser calmo e genuinamente agradável durante jornadas de oito horas de engenharia — unindo precisão perceptual de cores com ferramentas práticas de busca e portabilidade.

## Seis Paletas Curadas e Custom Theme Studio

Abra **Configurações › Aparência** (ou troque de paleta diretamente pelo popover da conta):

- **Seis paletas calibradas em OKLCH** nos modos Claro e Escuro: `neutral` (branco alabastro nítido e grafite obsidiana, padrão), `ramulus` (marfim-celadon e pinho botânico profundo), `paper` (pergaminho de arquivo e expresso quente), `rose` (marfim-camélia e ameixa-obsidiana), `iris` (lavanda suave e índigo crepuscular) e `slate` (aço nórdico e ardósia meia-noite).
- **Transição Radial Concêntrica**: Trocar de paleta ou aparência expande suavemente a partir do controle clicado em `680ms` (instantâneo sob `prefers-reduced-motion`).
- **Translucidez em Quatro Níveis**: Ajuste de forma independente a vibrância da moldura da janela e a translucidez do palco de leitura (`0–100%`), preservando contraste nítido e fallbacks sem desfoque em `0%` ou sob `prefers-reduced-transparency`.
- **Custom Theme Studio**: Crie até 24 temas pessoais a partir de três sementes OKLCH (tom `base`, `accent`, `contrast`), refine 7 espaços de superfície individuais com auditoria de contraste WCAG AA/AAA ao vivo e correção automática em um clique, e compartilhe temas com códigos compactos `ramulus-theme:v1:...`.

## Typography Studio de Quatro Papéis

Abra **Configurações › Tipografia** para ajustar quatro pilhas independentes de fontes com suporte multiplataforma a CJK e símbolos Nerd Font opcionais:

- **Interface** (`--font-sans`), **Prosa e Docs** (`--font-prose`), **Código e Diffs** (`--font-mono`) e **Terminal** (`--font-terminal`).
- Escolha entre pilhas nativas do sistema operacional sem sobrecarga, quatro fontes variáveis offline incluídas (`Inter`, `Newsreader`, `JetBrains Mono`, `Fira Code`) ou fontes locais do sistema — combinadas com 5 predefinições de estilo (`Balanced`, `Modern Studio`, `Editorial Reading`, `Engineering Dense`, `Large Comfort`), larguras de leitura ajustáveis (`680px`–`100%`) e controle de ligaduras de código.

## Cartões Interativos GenUI

Agents podem emitir blocos cercados `genui` para renderizar gráficos avançados, galerias visuais de capturas de tela, diagramas de fluxo e cartões interativos estruturados de escolha diretamente nas conversas. Nos builds empacotados do Desktop, scripts de pré-visualização não confiáveis executam estritamente dentro de um protocolo customizado isolado `ramulus-sandbox://frame/<token>` com CSP teto intransponível (`connect-src 'none'; object-src 'none'; frame-src 'none'`).

## Busca Full-Stack no Histórico (FTS5 + Multi-Host)

O destino **History** combina índices promovidos no SQLite com busca híbrida **FTS5** de conteúdo externo tanto em conversas do Ramulus quanto em sessões nativas transmitidas dos Agents:

```sh
# Pesquisar conversas por palavras-chave, Workspace, branch, executor ou arquivo alterado
pnpm ramulus history search "relay provisioning" --executor codex --file remote-access.ts

# Inspecionar ou exportar uma transcrição de sessão redigida em Markdown ou JSON
pnpm ramulus history show <session-key-or-agent-id>
pnpm ramulus history export <session-key-or-agent-id> --format markdown --out summary.md
```

## Backups Criptografados (`.ramulus-backup`)

Proteja o estado do seu Host, Preferências, Library e memória do Companion com snapshots `.ramulus-backup` criptografados com **AES-256-GCM** — agendados localmente ou sincronizados com qualquer servidor **WebDAV** em **Configurações › Sistema e Dados**.
