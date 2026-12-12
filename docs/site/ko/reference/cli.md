---
title: CLI 레퍼런스 및 자동화 계약
description: Ramulus의 33개 CLI 명령 패밀리, JSON 엔벨로프, 결정적 종료 코드 0-6, Pinned Agent Mode, ramulus:// URI를 종합 정리합니다.
section: reference
order: 1
---

# CLI 레퍼런스 및 자동화 계약

[English](../../en/reference/cli.md)

**`ramulus` CLI**(`@ramulus/cli`)는 `@ramulus/client` 위에 구축된 퍼스트클래스 클라이언트로, Desktop, Mobile, Web/H5와 완전히 동일한 Host HTTP/SSE 계약을 사용합니다. 현지화된 사용자용 터미널 출력(`en` / `zh-CN`)과 스크립팅 및 Agent 자체 오케스트레이션을 위한 엄격히 결정적인 영문 JSON 엔벨로프를 모두 지원합니다.

## npm 실행기 사용

[빠른 시작](../getting-started/quickstart.md#npm)에 따라 설치한 후 아래 예제의 첫 단어 `ramulus`를 `ramulus-ai cli`로 바꾸세요. npm의 `ramulus` 패키지는 다른 프로젝트입니다.

```sh
npm install -g --ignore-scripts https://github.com/ramulus-ai/ramulus/releases/download/npm-v0.1.0-beta.2/ramulus-ai-0.1.0-beta.2.tgz
```

첫 번째 명령을 실행한 뒤 다른 터미널에서 나머지 두 명령을 실행하세요. 페어링 링크는 공유하지 마세요.

```sh
ramulus-ai serve
ramulus-ai cli --help
ramulus-ai project list --json
```

### 개발자 패키지

- 로컬 자동화 · [`@ramulus-ai/sdk`](https://github.com/ramulus-ai/ramulus/blob/main/scripts/npm/developer/sdk/README.md)
- 자체 호스팅 · [`@ramulus-ai/relay`](https://github.com/ramulus-ai/ramulus/blob/main/scripts/npm/developer/relay/README.md)
- 사용자 지정 ACP 에이전트 · [`@ramulus-ai/create-plugin`](https://github.com/ramulus-ai/ramulus/blob/main/scripts/npm/developer/create-plugin/README.md) · [`@ramulus-ai/plugin-sdk`](https://github.com/ramulus-ai/ramulus/blob/main/scripts/npm/developer/plugin-sdk/README.md)

## 4단계 도움말 및 자체 탐색

플래그를 추측할 필요가 없습니다. 모든 명령은 선언적으로 등록되어 있으며 스스로 구조를 조회할 수 있습니다.

```sh
ramulus --help                         # H0: 최상위 명령 패밀리
ramulus <family> --help                # H1: 패밀리 내 하위 명령
ramulus <family> <subcommand> --help   # H2: 플래그, 타입 및 예시
ramulus help <topic>                   # H3: 내장 개념 가이드
ramulus commands --json                # 기계 판독 가능한 전체 명령 카탈로그
ramulus schema <command> --json        # 단일 명령의 정확한 JSON Schema
ramulus completion <zsh|bash|fish>     # 셸 탭 자동 완성 스크립트
```

## 명령 패밀리 (33개 패밀리 + `vault`)

| 그룹 | 명령 패밀리 |
| --- | --- |
| **코어 및 자체 조회** | `version`, `commands`, `schema`, `context`, `receipt`, `status`, `doctor`, `resolve`, `completion` |
| **프로젝트 및 코드** | `project` (`projects`), `workspace`, `worktree`, `git`, `terminal` |
| **Agent 및 오케스트레이션** | `agent`, `assignment`, `graph`, `executors` (`agents`), `extensions`, `usage` |
| **내장 기능** | `browser`, `computer`, `genui`, `plan`, `run`, `pet`, `spec`, `history` |
| **Library 및 자격 증명** | `library`, `skills`, `profile`, `suite`, `vault` |
| **Host 및 멀티 디바이스** | `host` (`status`, `review`, `apply`, `restart --when-idle`, `pair`, `invite`, `add`, `use`, `list`, `devices`, `revoke`, `peer`, `capacity`, `recommend`) |

## 결정적 JSON 엔벨로프 및 종료 코드

어느 명령에나 `--json`을 전달하면 안정적인 기계 계약을 출력합니다.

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

| 종료 코드 | 의미 | 자동화 지침 |
| --- | --- | --- |
| `0` | 성공 (`--help` 및 `version` 포함) | 정상 진행 |
| `1` | 런타임, 전송 또는 Host `5xx` 오류 | stderr / `error.message` 확인 |
| `2` | 잘못된 인자, 플래그, 스키마 또는 알 수 없는 명령 | 명령 호출 수정 |
| `3` | 인증 실패, 금지된 범위 또는 Pinned Agent Mode 위반 | **재시도 금지** 및 자격 증명 우회 시도 금지 |
| `4` | 리소스를 찾을 수 없음 (`404`) | 리소스 ID 또는 선택된 Host 확인 |
| `5` | 충돌, 속도 제한, 할당량/울타리 거부(`busy`, `workspace_busy`) 또는 제한 대기 타임아웃 | 타임아웃 시에도 백그라운드 작업은 계속됨 — 조치 전 상태 확인 |
| `6` | **`outcome_unknown`** (전달 후 응답 유실) | **재시도 전에 반드시 `ramulus receipt get <command-id> --json`으로 확인** |

## Pinned Agent Mode

Host가 Ramulus 내부에서 외부 Agent를 실행할 때 `RAMULUS_AGENT_TOKEN`을 주입하고 자식 프로세스의 `PATH` 앞에 전용 CLI 심(shim)을 추가합니다. **Pinned Agent Mode**에서는 다음 규칙이 적용됩니다.

- CLI는 토큰을 발급한 Host에만 엄격히 고정되며 로컬 운영자 토큰을 절대 읽지 않습니다.
- `--host`, `--hosts`, `--all-hosts`를 전달하거나 운영자 전용 명령을 호출하면 즉시 종료 코드 `3`으로 실패합니다.
- 승인된 크로스 Host 위임은 오직 발급 Host의 검증된 `PeerHostBinding`을 통해서만 라우팅됩니다.

## `ramulus://` URI 문법 및 환경 변수

`ramulus://` URI를 Workbench(`⌘K`)에 붙여 넣거나 `ramulus resolve <uri>`에 전달해 바로 이동할 수 있습니다.

- `ramulus://agent/<id>` · `ramulus://workspace/<id>` · `ramulus://project/<id>`
- `ramulus://plan/<id>` · `ramulus://spec/<id>` · `ramulus://pet/<id>`

주요 환경 변수:

| 변수 | 용도 |
| --- | --- |
| `RAMULUS_HOME` | 제품 홈 디렉터리(기본값 `~/.ramulus`) |
| `RAMULUS_HOST_URL` | 커스텀 루프백 Host 오리진(예: `http://127.0.0.1:4317`) |
| `RAMULUS_LOCALE` | 터미널 UI 로케일 오버라이드(`en` 또는 `zh-CN`; `--json`은 영문 유지) |
| `RAMULUS_AGENT_<ID>_BIN` | 특정 외부 Agent의 실행 파일 경로 오버라이드 |
| `RAMULUS_RELAY_URL` | 자체 호스팅 Relay WebSocket URL |
