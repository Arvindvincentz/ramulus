---
title: Companion, Plans(스케줄 및 웹훅) 및 Spec
description: Companion으로 실시간 Host 상태를 생동감 있는 동반자로 표현하고, Plans에서 주기적·웹훅 기반 작업을 자동화하며, Spec으로 변경 사항을 깔끔하게 검토합니다.
section: guides
order: 4
---

# Companion, Plans(스케줄 및 웹훅) 및 Spec

[English](../../en/guides/companion-plans-spec.md)

대화형 코딩 스레드 외에도 Ramulus는 코딩 세션 전·중·후로 프로젝트를 체계적으로 정리해 주는 세 가지 퍼스트클래스 목적지를 기본 제공합니다.

## Companion — 실제 상태에 기반한 살아 있는 동반자

기본 Companion의 이름은 **Ramulus**입니다. 단순 장식이 아니라 실제 Host와 Agent 활동을 관찰하고 전용 개인 Workspace(`role: companion`)를 유지하며, 업데이트를 분류하고 대기 중인 승인을 알려 주거나 백그라운드 후속 조치를 대신 조율합니다.

- **실제 상태 기반 표정**: Companion 스프라이트 상태는 실제 Host 실행 상태(차분한 유휴, 집중 작업, 주의 대기, 오프라인)를 반영합니다.
- **엄격한 신뢰 경계**: Companion 턴은 신뢰되지 않은 콘텐츠 격리와 민감 작업에 대한 인간 전용 승인 게이트가 적용된 명시적 `companion_turn` 액터로 실행됩니다.
- **가이드 생성 및 맞춤 설정**: 가이드 Companion 마법사를 통해 Companion의 성격, 메모리 요약, 트리거, 외형을 자유롭게 설정할 수 있습니다.

## Plans — 예약 자동화 및 웹훅

**Plans**를 사용하면 Desktop 창이 닫혀 있는 동안에도 Host가 주기적 또는 이벤트 기반 엔지니어링 워크플로를 실행할 수 있습니다.

- **IANA 시간대 인식 주기**: 특정 Workspace 내 기존 Agent 또는 새 Agent 템플릿을 대상으로 매시간, 매일, 평일, 매주 실행을 예약합니다. 서머타임 전환도 결정적으로 처리됩니다(중복 로컬 시각은 첫 번째 시점 사용, 존재하지 않는 로컬 시각은 건너뜀).
- **다운타임 복구 정책**: 절전 후 깨어난 Host가 놓친 실행을 건너뛸지, 가장 최근의 유효 실행을 수행할지 선택할 수 있습니다.
- **공개 웹훅 수신(Public Webhook Ingress)**: 자체 호스팅 Relay(또는 출시 예정인 Ramulus Cloud)와 페어링하면 홈 IP를 노출하지 않고도 GitHub, CI 또는 모니터링 이벤트를 로컬 Host로 직접 연결하는 범위 한정 `POST /hooks/:publicHookId` 웹훅을 열 수 있습니다.
- **공유 슬롯 및 정직한 Run 기록**: 대화형 실행과 예약 실행은 Host 실행 슬롯을 깔끔하게 공유하며, 대기열·수락·네이티브 결과 레코드를 분리해 기록합니다.

```sh
# CLI로 Plans 조회 및 Run 트리거·검토
pnpm ramulus plan list --json
pnpm ramulus run list --limit 20 --json
```

## Spec — 경량 및 확장 사양 워크플로

**Spec**은 모호한 아이디어와 깔끔한 Pull Request 사이의 간극을 메웁니다.

- **이중 모드 저장소**: 개인/크로스 프로젝트 Spec은 전역에 보관하고, 프로젝트 범위 Spec은 코드 저장소 내부에 직접 저장해 팀원과 Agent가 단일 진실 공급원(source of truth)을 공유할 수 있습니다.
- **Planning Boundary 인라인 리뷰**: 명시적인 `spec` 범위 울타리 아래에서 Agent와 함께 Spec을 초안 작성·수정하며, 실제 구현 코드 편집을 승인하기 전에 요구 사항, 아키텍처 트레이드오프, 작업 목록을 인라인으로 검토합니다.
- **지식 승격(Knowledge Promotion)**: 검증된 설계 결정은 Host 권한 아래 인간의 승인을 거쳐 유지되므로, 검토되지 않은 초안이 확정된 규칙을 임의로 덮어쓰지 않습니다.
