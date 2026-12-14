---
title: 보안, 권한 및 프라이버시 아키텍처
description: Ramulus가 로컬 우선 데이터 소유권, 액터 격리, 읽기 전용 레드라인, OS 키체인 SecretVault, Noise 종단간 암호화 릴레이를 강제하는 방식을 설명합니다.
section: reference
order: 2
---

# 보안, 권한 및 프라이버시 아키텍처

[English](../../en/reference/security-and-privacy.md)

Ramulus는 로컬 저장소, 터미널, AI Agent, 브라우저, 네이티브 데스크톱 제어를 조율하므로, 보안을 UI 프롬프트나 LLM 지침에 맡기지 않고 **Host 경계**에서 강제하도록 설계했습니다.

## 핵심 프라이버시 약속

1. Ramulus Core는 계정과 필수 원격 측정 없이 사용할 수 있습니다. 프로젝트와 대화는 선택한 Host에 저장되며 페어링된 기기에도 사본이 남을 수 있습니다. 외부 Agent는 입력, 코드, 파일, 이미지 및 도구 출력을 설정한 공급자에게 보낼 수 있습니다. 개인정보나 기밀을 공유하기 전에 해당 정책을 확인하세요.
2. **동의 없는 홈 디렉터리 변경 없음**: 내장 Skill(`ramulus-env`), 사용자 Library 스테이징, 격리된 탐색 프로브는 모두 Host 전용 디렉터리(`<RAMULUS_HOME>/...`) 안에 위치합니다. 사용자가 Native Sync를 명시적으로 켜거나 Git 작업을 실행하지 않는 한 `~/.claude`, `~/.codex`, `~/.agents` 또는 Git 저장소를 절대 수정하지 않습니다.
3. **종단간 암호화 원격 액세스**: 자체 호스팅 Relay(`@ramulus/relay`)를 통해 연결할 때 모든 HTTP 요청, SSE 스트림, 토큰, 미디어 프레임은 Host의 고정된 **Ed25519** 공개 키로 검증된 **Noise 프로토콜** 암호화로 감싸집니다. 설령 Relay가 침해되더라도 트래픽을 복호화할 수 없습니다.
4. 사용 가능한 클라우드 기능은 로그인 이메일, 계정과 기기 ID, 연결된 Host 및 사용량을 처리합니다. 중계는 연결 정보를 볼 수 있습니다. 암호화 동기화와 공유는 암호문을 저장하며 호스팅된 Host는 평문을 처리할 수 있습니다. 전체 공유 링크가 있으면 누구나 읽고 저장할 수 있습니다. 음성은 선택한 Host나 시스템 음성 서비스로 전송될 수 있습니다. 푸시를 켜면 연결된 Host에 기기 토큰과 설정이 전송됩니다. 게이트웨이와 APNs 또는 FCM이 토큰과 최소한의 알림을 처리합니다. 설정에서 끌 수 있습니다.

## 액터 모델 및 최소 하드 레드라인 차단

Host에 도착하는 모든 요청은 다섯 가지 명시적 액터 중 하나로 인증됩니다.

- **`local-operator`**: Host 머신의 인간 운영자가 소유한 로컬 루프백 토큰.
- **`browser`**: 특권 변경 시 추가 승격 인증이 적용되는 페어링된 Web/H5 세션.
- **`device`**: 범위가 지정된 `DeviceGrant`(Workspace 허용 목록 + 명시적 기능 플래그)를 보유한 원격 페어링 Desktop, Mobile 또는 CLI.
- **`agent`**: Agent 레코드(`permissionMode`, `allowedPeerHostIds` 및 선택적 `scopeFence`)에서 실시간 권한을 직접 도출하는 세션 바인딩 `Ramulus-Agent` 토큰.
- **`companion_turn`**: 신뢰되지 않은 콘텐츠 격리가 적용되는 전용 저신뢰 Companion 실행 주체.

Skill은 지침만 제공할 뿐 **어떠한 권한도 부여하지 않습니다**. LLM이 CLI에 무엇을 요청하든 Host는 다음 하드 레드라인을 강제합니다.

- **인간 전용 제어 평면**: 네이티브 Agent 권한 요청 응답(`agent.answer`), Hook 및 스케줄 실행 거버넌스, Library 설정 및 Native Sync, 지식 승격 / Spec 승인, `project.delete`, Computer `emergencyStop` / 핸드오프 재개 / 안전 설정, Host Vault / Peer / Device 관리는 Agent 토큰으로 **절대** 호출할 수 없습니다.
- **강력한 `read-only` 강제**: `read-only` 모드에서는 각 외부 Agent에 가장 엄격한 읽기 전용 플래그를 전달할 뿐만 아니라, Host 자체가 모든 변경 API, 터미널, Worktree 수정, 자식 Agent 생성을 차단합니다.
- **위임 깊이와 권한** 자식 Agent는 부모의 권한보다 높은 `permissionMode`를 사용하거나 부모의 `allowedPeerHostIds` 범위를 확장할 수 없습니다.
- **프로세스 및 샌드박스 격리**: Electron 메인/프리로드 브리지는 메인 프레임 오리진을 검증하고, 내장 Browser 게스트는 Node가 제거된 격리 파티션에서 실행되며, GenUI iframe은 `connect-src 'none'; object-src 'none'; frame-src 'none'` 정책이 적용된 `ramulus-sandbox://frame/<token>` 아래에서 실행되고, CLI 러너는 셸 보간을 회피합니다(`shell: false`).

## 비밀 보호 및 마스킹

- `SecretVault`의 마스터 암호화 키는 OS 키체인(`dev.ramulus.host.vault`)에 보관됩니다.
- 등록된 비밀 값은 로그, 명령 오류 상세, 내보낸 대화 기록, History 검색 인덱스, 마스킹된 모바일 푸시 페이로드에서 자동으로 제거됩니다.

## 보안 취약점 제보

**보안 취약점을 공개 이슈나 토론에 보고하지 마세요.**

- [취약점 비공개 신고](https://github.com/ramulus-ai/ramulus/security/advisories/new) · [security@ramulus.dev](mailto:security@ramulus.dev)
- 영향을 받는 버전, 재현 단계 및 영향을 알려 주세요.
- 비공개 제보는 **72시간** 이내에 접수 확인을 목표로 하며, 책임 있는 공개 절차를 함께 조율합니다.
