---
title: 문제 해결, FAQ 및 로드맵
description: macOS TCC 권한, Linux 샌드박스, Agent PATH 감지, unknown 턴 영수증 복구 및 오픈 코어와 Ramulus Cloud FAQ를 안내합니다.
section: reference
order: 3
---

# 문제 해결, FAQ 및 로드맵

[English](../../en/reference/troubleshooting.md)

## 빠른 상태 점검

문제를 진단할 때는 먼저 **설정 › 시스템 닥터 및 데이터** 또는 터미널에서 내장 시스템 닥터를 실행하세요.

```sh
pnpm ramulus doctor --json
pnpm ramulus status --json
pnpm ramulus agents
```

## 자주 발생하는 문제 및 해결 방법

### 1. 외부 Agent CLI가 감지되지 않거나 구버전으로 표시됨

- 로그인 셸에서 실행 파일이 정상적으로 잡히는지 확인하세요(`which claude`, `which codex`, `which opencode`).
- `pnpm ramulus agents refresh`로 새 탐색 프로브를 강제 실행하세요.
- 표준 `PATH`나 `~/.local/bin` 밖의 커스텀 경로에 CLI를 설치했다면 `RAMULUS_AGENT_<ID>_BIN=/path/to/binary`로 경로를 직접 지정하세요.

### 2. macOS 권한 (손쉬운 사용, 화면 기록, 로컬 네트워크)

- Desktop에서 **설정 › 시스템 권한**을 열면 실시간 macOS TCC 권한 상태를 확인하고 해당 시스템 설정 창으로 바로 이동할 수 있습니다.
- 소스에서 로컬로 빌드할 때는 `package:local` 전에 `pnpm --filter @ramulus/desktop setup:mac-cert`를 한 번 실행해 두면, 다시 빌드할 때마다 매번 재승인을 묻지 않고 macOS TCC 권한과 키체인 ACL이 안정적으로 유지됩니다.

### 3. Linux Desktop Electron 샌드박스 오류 (`zygote` / `SIGTRAP`)

- Chromium 사용자 네임스페이스가 없는 경량 Linux 컨테이너나 환경에서는 Electron 샌드박스를 끄는 대신 독립 Host + Web/H5 워크플로(`pnpm start:web` + `pnpm ramulus host pair`)를 사용하세요.

### 4. Agent가 `unknown` 상태를 표시하거나 CLI가 종료 코드 `6`을 반환함

- 종료 코드 `6`(`outcome_unknown`)은 명령이 전달되었지만 확인 응답이 도착하기 전에 연결이 끊어졌음을 뜻합니다.
- 변경 명령을 **절대 무작정 재실행하지 마세요**. 먼저 원래의 영속 영수증을 확인하세요.

```sh
pnpm ramulus receipt get <command-id> --json
```

- Host에서 실제로 일어난 결과를 확인한 뒤 Workbench 복구 배너나 CLI에서 안전 잠금을 깔끔하게 해제하세요.

### 5. 버전 간 로컬 `host.db` 업그레이드

- 스키마 기준선 `v17`(현재 `v27`)부터 Host는 순차 전방 마이그레이션을 적용하기 전에 롤링 WAL 일관 사전 백업(`VACUUM INTO`)을 자동으로 생성하며, 어느 단계라도 실패하면 원자적으로 롤백합니다. 업그레이드할 때 `~/.ramulus`를 삭제할 필요가 없습니다.

## 자주 묻는 질문 (FAQ)

### Ramulus를 사용하려면 클라우드 계정이나 구독이 필요한가요?

아니요. Ramulus Core는 **Apache-2.0 오픈소스**(`native/computer/`는 **MIT**)이며, 사용자가 보유한 외부 Agent CLI, LAN, Tailscale, 자체 호스팅 Docker Relay와 함께 100% 로컬에서 동작합니다.

### Ramulus Core와 Ramulus Cloud의 차이점은 무엇인가요?

- **Ramulus Core (무료, 오픈소스)**: Desktop, Mobile, Web/H5, CLI 전체 기능, 21개 이상의 Agent 어댑터, Custom ACP, Worktree, 오케스트레이션, Companion, Plans, Spec, Library, Browser, Computer, 로컬 Host, 단일 인스턴스 자체 호스팅 E2EE Relay.
- **Ramulus Cloud (출시 예정 관리형 서비스)**: 글로벌 멀티 리전 E2EE Relay 클러스터(VPS/도메인 설정 불필요), 공식 무설정 APNs/FCM 푸시 알림, 계정 수준 자동 Host 검색 및 E2EE 디바이스 간 동기화·백업, 24/7 클라우드 호스팅 샌드박스 Host, 엔터프라이즈 SSO/RBAC/감사 제어.

### Ramulus가 내 코드나 프롬프트를 저장하거나 학습에 사용하나요?

Ramulus Core는 계정과 필수 원격 측정 없이 사용할 수 있습니다. 프로젝트와 대화는 선택한 Host에 저장되며 페어링된 기기에도 사본이 남을 수 있습니다. 외부 Agent는 입력, 코드, 파일, 이미지 및 도구 출력을 설정한 공급자에게 보낼 수 있습니다. 개인정보나 기밀을 공유하기 전에 해당 정책을 확인하세요. [보안, 권한 및 프라이버시 아키텍처](security-and-privacy.md)

## 다운로드 및 지원

- [GitHub Releases](https://github.com/ramulus-ai/ramulus/releases) · [데스크톱 앱 다운로드 또는 소스에서 실행](../getting-started/quickstart.md)
- [질문 및 아이디어](https://github.com/ramulus-ai/ramulus/discussions) · [GitHub Issues](https://github.com/ramulus-ai/ramulus/issues)
- [취약점 비공개 신고](https://github.com/ramulus-ai/ramulus/security/advisories/new) · [security@ramulus.dev](mailto:security@ramulus.dev)
