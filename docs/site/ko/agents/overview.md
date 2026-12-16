---
title: 21개 이상의 내장 외부 Agent
description: Codex, Claude Code, Antigravity, Pi, OpenCode, Gemini CLI를 비롯한 21개의 코딩 Agent와의 네이티브 저침투 연동 방식을 살펴봅니다.
section: agents
order: 1
---

# 21개 이상의 내장 외부 Agent

[English](../../en/agents/overview.md)

Ramulus는 외부 코딩 Agent를 퍼스트클래스 구성원으로 다룹니다. 모든 어댑터는 사용자 머신에 설치된 CLI를 직접 실행하고 각 CLI가 제공하는 구조화된 유선(wire) 프로토콜로 통신하여 프롬프트 캐시, 세션 기록, 네이티브 도구 승인, 추론 제어 및 네이티브 슬래시 명령을 온전히 보존합니다.

## 내장 어댑터 매트릭스

| Executor ID | Agent | 유선 프로토콜 | 명령어 | 네이티브 주요 기능 |
| --- | --- | --- | --- | --- |
| `codex` | **Codex** | `app-server` JSON-RPC | `codex app-server` | 네이티브 권한, 사고 강도(Thinking Effort), Fast 티어, 네이티브 훅(6종 이벤트), 웹 활동 메타데이터, 페이지네이션 서브에이전트 기록 조회 |
| `claude` | **Claude Code** | `stream-json` | `claude --print --input-format stream-json --output-format stream-json ...` | 프롬프트 캐시를 유지하는 장기 실행 프로세스, 네이티브 권한 모드, 모델 및 사고 강도, 서브에이전트 스트리밍, Agent별 `--settings` 훅 및 MCP |
| `agy` | **Antigravity** | ACP v1 | `agy acp --disable-telemetry` | 네이티브 `_meta.antigravity.systemPrompt.append`, 모델군별 사고 강도, 네이티브 `fork`, 비동기 서브에이전트 기록 상관 매핑 |
| `pi` | **Pi** | RPC | `pi --mode rpc` | 모델별 사고 수준, 엄격한 `--tools` 읽기 전용 강제, 증분 도구 델타, Streamable HTTP MCP 등록 |
| `opencode` | **OpenCode** | ACP v1 | `opencode acp` | 프로세스 범위 `OPENCODE_CONFIG_CONTENT`, 분리된 사고 강도 + Fast 티어, 네이티브 `fork`, 인라인 서브에이전트 |
| `gemini` | **Gemini CLI** | ACP v1 | `gemini --acp` | Skill 및 `AfterAgent` 훅용 격리된 Agent 소유 Gemini 홈 확장 뷰, 네이티브 ACP 모델 전환 |
| `grok` | **Grok Build** | ACP v1 | `grok agent --no-leader stdio` | 네이티브 `_meta.rules` 지침 및 Skill, `_meta.reasoningEfforts`, `autoMode`/`yoloMode` |
| `copilot` | **GitHub Copilot CLI** | ACP v1 | `copilot --acp --stdio` | `allow_all`(`off`/`auto`/`on`) 권한 매핑, 격리된 모델 카탈로그 탐색 |
| `kiro` | **Kiro** | ACP v1 | `kiro-cli acp` | 격리된 `KIRO_HOME` 프로필, 백그라운드 사고 강도 프리워밍, `ask`/`auto`/`full` 매핑 |
| `kimi` | **Kimi Code** | ACP v1 | `kimi acp` | 격리된 `KIMI_CODE_HOME` 프로필, 인라인 모델별 사고 강도 탐색, Highspeed Fast 티어, 네이티브 `fork` |
| `codebuddy` | **CodeBuddy** | ACP v1 | `codebuddy --acp` | 전체 4단계 권한 매핑(`read-only`/`ask`/`auto`/`full`), 격리된 `CODEBUDDY_CONFIG_DIR`, 커스텀 API 게이트웨이 하이드레이션 |
| `hermes` | **Hermes Agent** | ACP v1 | `hermes acp` | 격리된 `HERMES_HOME` 프로필, 세션 수준 `thought_level`, 네이티브 `fork`, 분리 데몬의 깔끔한 회수 |
| `cline` | **Cline** | ACP v1 | `cline --acp` | `auto_approve` 매핑, 격리된 모델 탐색, Fast 변형 통합 |
| `omp` | **Oh My Pi** | ACP v1 | `omp acp` | `--approval-mode` 매핑, 모델별 사고 강도 프리워밍, 네이티브 `fork` |
| `goose` | **Goose** | ACP v1 | `goose acp` | `approve`/`smart_approve`/`auto` 매핑, 격리된 XDG 탐색, 인라인 사고 강도 스윕 |
| `devin` | **Devin** | ACP v1 | `devin acp` | 병렬 모델군 사고 강도 및 속도 티어(`standard`/`fast`/`ultrafast`) 도출, `smart`/`bypass` 모드 |
| `qoder` | **Qoder** | ACP v1 | `qodercli --acp` | 격리된 `--config-dir` 탐색, 모델별 사고 강도, 네이티브 `fork` |
| `deepseek-harness` | **DeepSeek Harness** | ACP v1 | `dsh --profile acp` | `DSH_PERMISSION_MODE` 매핑, 인라인 사고 강도 탐색, Skill 라우터 지원 |
| `kilo` | **Kilo** | ACP v1 | `kilo acp` | 읽기 도구 허용 목록과 네이티브 분기 |
| `factory-droid` | **Factory Droid** | ACP v1 | `droid exec --output-format acp-daemon` | Magpie를 사용해도 Factory 계정 필요 |
| `minimax-code` | **MiniMax Code** | ACP v1 | `mcode acp` | 지역별 로그인 및 런타임이 지원하는 경우 턴 중 지시와 목표 상태 제공 |

로컬 Magpie 모델 목록을 사용하려면 로그인 마법사에서 Magpie를 선택하거나 `pnpm ramulus agents login <executor> --method magpie_gateway` 명령을 실행하세요. Kilo는 게이트웨이 키를 지원합니다. Factory Droid와 MiniMax Code에는 Host에서 키 없이 사용할 수 있는 로컬 게이트웨이가 필요합니다.

## 서로 다른 프로토콜을 아우르는 통합 제어

### 4단계 권한 매핑

Ramulus는 컴포저와 CLI에서 권한을 네 가지 명확한 모드(`read-only`, `ask`, `auto`, `full`)로 정규화하여 각 외부 Agent의 네이티브 권한에 매핑합니다. 동시에 `read-only` 모드는 모든 Host API, 터미널, Worktree 및 위임 경로에서 Host가 독립적으로 강제합니다.

### 직교하는 사고 강도(Thinking Effort)와 Fast 티어

Agent마다 추론 제어를 서로 다른 이름(`effort`, `thought_level`, `thinkingLevel`, `<model>-thinking`, `<model>-fast`, `speed`)으로 노출합니다. Ramulus는 이를 두 가지 깔끔한 컴포저 제어로 정규화합니다.

- **Thinking Effort**: 정렬된 단계 `off → auto → minimal → low → medium → on → high → xhigh → max → ultra`(선택한 모델이 지원하는 값만 표시).
- **Fast Tier**: 모델이 고속 변형(예: Codex Fast, OpenCode의 Anthropic Fast, Devin Fast/Ultrafast, Kimi Highspeed)을 제공할 때마다 표시되는 전용 토글.

### 세션당 하나의 장기 실행 프로세스

활성화된 각 Agent 대화는 독립된 Unix 프로세스 그룹 안에서 단일 영속 CLI 프로세스를 유지하여 멀티 턴 프롬프트 캐시와 세션 범위 승인을 따뜻하게(warm) 유지합니다. 세션이 닫히거나 Host가 종료되면 Ramulus는 전체 프로세스 그룹을 깔끔하게 종료하여 고아 프로세스나 열린 파이프가 남지 않도록 합니다.

## 소프트웨어 수명 주기 관리

Ramulus는 엄격한 우선순위에 따라 외부 바이너리를 탐색합니다.

1. 명시적 오버라이드 `RAMULUS_AGENT_<ID>_BIN`
2. Host가 관리하는 샌드박스 버전(`ramulus_managed`)
3. 시스템 `PATH` 및 `~/.local/bin`

설치는 기본적으로 각 Agent의 공식 글로벌 채널(**Native Global First** — Homebrew, 글로벌 npm 또는 공식 설치 스크립트)을 따르며, 업그레이드는 감지된 출처(provenance)를 존중하므로 기존 패키지 매니저와 충돌하지 않습니다. 원자적 버전 전환이나 롤백이 필요할 때는 샌드박스 관리 바이너리를 사용할 수 있습니다.

```sh
pnpm ramulus agents software
pnpm ramulus agents check
pnpm ramulus agents update claude
pnpm ramulus agents rollback codex <version>
```
