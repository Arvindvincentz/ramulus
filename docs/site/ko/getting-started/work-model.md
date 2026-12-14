---
title: 핵심 개념과 작업 모델
description: Ramulus의 Host → Project → Workspace / Worktree → Agent 계층 구조, 수명 주기 상태, 로컬 우선 트랜잭션 권한 모델을 이해합니다.
section: getting-started
order: 3
---

# 핵심 개념과 작업 모델

[English](../../en/getting-started/work-model.md)

Desktop, Mobile, Web/H5, CLI, 예약된 Plan 어디에서 시작하든 Ramulus의 모든 워크플로는 하나의 일관된 소유권 모델을 따릅니다.

```text
Host (로컬 또는 원격 머신)
└── Project (논리적 그룹, 선택적으로 크로스 Host CompositeProject)
    └── Workspace (단일 Host의 실제 디렉터리 또는 Git Worktree)
        └── Agent (하나의 지속적인 대화 및 네이티브 세션)
            └── Child Agent (동일하거나 피어링된 Workspace의 위임된 하위 작업)
```

## 다섯 가지 핵심 엔티티

| 엔티티 | 소유권 및 수명 | 의미 |
| --- | --- | --- |
| **Host** | 단일 머신(기본 경로 `~/.ramulus`) | SQLite 상태(`host.db`), `SecretVault`, Agent 프로세스, 터미널, Plans 스케줄러, Browser 및 Computer 드라이버를 소유하는 로컬 권한 서비스(`@ramulus/host`)입니다. 모든 리소스는 소스 한정 식별자 `(hostId, dataEpoch, id)`를 갖습니다. |
| **Project** | 논리적 컨테이너 | 저장소의 기본 체크아웃과 활성 Worktree들, 또는 여러 마이크로서비스처럼 연관된 Workspace를 묶습니다. 기본 내장 개인 Project에는 Home Workspace와 Companion의 Workspace가 포함됩니다. |
| **Workspace** | 정확히 하나의 Host와 디렉터리에 바인딩 | 디스크의 실제 디렉터리(일반 폴더, Git 저장소 또는 중첩 Git Worktree)입니다. 디렉터리는 한 번만 등록되며, 다시 열면 기존 Workspace로 바로 이동합니다. 파일이나 Agent 기록을 잃지 않고 Workspace를 다른 Project로 옮길 수 있습니다. |
| **Agent** | 수명 동안 하나의 Workspace에 바인딩 | 외부 Agent 어댑터(`codex`, `claude`, `opencode`, `agy` 등)가 뒷받침하는 지속적인 대화입니다. 새 Agent 초안은 첫 메시지가 제출되기 전까지 로컬에만 머뭅니다. |
| **Run & Plan** | Workspace가 속한 Host 소유 | 대화형 턴과 예약 자동화를 모두 기록하는 영속 실행 레코드입니다. Plans는 Desktop이나 Mobile UI를 닫아도 일정에 맞춰 계속 트리거됩니다. |

## Agent 수명 주기 상태 및 주의 배지

Ramulus는 모든 상태를 단순 스피너로 뭉개지 않고 실제 실행 상태를 정직하게 표시합니다.

- **활성 상태**: `pending`(수락됨, 시작 중), `running`(출력 스트리밍 또는 도구 호출 중), `waiting`(자식 Agent, 권한 승인 또는 사용자 질문 대기 중).
- **종료·안정 상태**: `idle`(다음 턴 준비 완료), `done`(명시적으로 완료된 서브에이전트/작업), `paused`, `interrupted`, `failed`.
- **안전 상태 — `unknown`**: 크래시, 재시작 또는 네트워크 응답 유실로 인해 외부 실행 전달 완료 여부를 Host가 확인할 수 없을 때 표시됩니다. Ramulus는 모호한 부수 효과를 임의로 재실행하지 않으며, 대신 명령 ID와 복구 근거를 보여 주어 사용자가 직접 확인하고 잠금을 해제하도록 합니다.
- **주의 배지**: `approval`(결정 대기 중인 네이티브 권한 요청), `question`(Agent의 구조화된 질문), `failure`(턴 오류), `review`(검토 준비가 완료된 작업).

## Host 권한 아래의 로컬 우선 클라이언트

1. **즉각적인 로컬 렌더링** — 환경설정, UI 레이아웃, 초안, IndexedDB 프로젝션은 로컬에 저장되어 Desktop, Mobile, Web/H5가 실행 즉시 화면을 렌더링하며 일시적인 연결 끊김 중에도 읽기 상태를 유지합니다.
2. **Host가 확정된 진실 소유** — 모든 쓰기 작업은 클라이언트가 생성한 `commandId`를 담은 멱등 Host 명령으로 처리되며, SQLite 트랜잭션 안에 영속 영수증(receipt)으로 저장됩니다. 전송 도중 응답이 유실되더라도 클라이언트는 작업을 중복 실행하는 대신 `ramulus receipt get <commandId>`로 정확한 원래 결과를 복구합니다.
3. **Desktop UI ≠ Host 프로세스** — Desktop 창을 닫아도 관리형 Host는 계속 실행되므로 장시간 실행 중인 Agent, 예약된 Plans, 페어링된 모바일 연결이 유지됩니다. 중단 없는 안전한 유지 관리를 위해 **설정 › Host** 또는 `ramulus host restart --when-idle`을 사용하세요.

## 작업 분기하기: Child Agent vs Fork

- **Child Agent**(`delegation` / 서브에이전트): 범위가 지정된 하위 작업을 병렬로 해결하기 위해 생성합니다(선택적으로 형제 Worktree 또는 승인된 피어 Host에서 실행). 구조화된 결과를 부모 Agent에게 보고합니다.
- **Fork**(`forkOf`): 기존 대화 스레드를 오염시키지 않고 대안 구현을 탐색할 수 있도록 특정 턴에서 분기한 형제 대화입니다. 프로토콜이 지원하는 경우 네이티브 포크를, 그 외 환경에서는 매끄러운 컨텍스트 전달 포크를 지원합니다.
- **Archive(보관)**: 안정 상태에 도달한 Agent는 읽기 전용 스토리지로 보관하면서도 **History**에서 전체 검색 가능한 기록을 그대로 유지할 수 있습니다. 실행 중이거나 대기 중인 Agent는 실수로 보관되지 않도록 보호됩니다.
