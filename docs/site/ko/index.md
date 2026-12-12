---
title: Ramulus 소개
description: 데스크톱, 웹, 모바일, CLI 전반에서 18개 이상의 외부 AI 코딩 Agent를 네이티브로 연결하고 오케스트레이션하는 로컬 우선 워크벤치입니다.
section: getting-started
order: 1
---

# Ramulus 소개

[English](../en/index.md)

**Ramulus**는 처음부터 가지(ramulus)처럼 **스마트폰·태블릿·데스크톱·자체 클라우드 서버·멀티 Host·향후 공식 관리형 머신**까지 모든 기기와 **Codex·Claude Code·Antigravity·Pi·Oh My Pi(omp) 등 18+ 외부 Agent**를 **하나의 통합 멀티 디바이스 UI**와 **단일 Host 로직**으로 연결하기 위해 설계되었습니다.

**Desktop(macOS / Windows / Linux)**, **iOS / Android**, **H5 / Web / PWA**, **CLI**를 모두 지원하며 클라우드에서 바로 호스팅되는 무설치 PWA **[`ramulus.app`](https://ramulus.app)**도 즉시 실행할 수 있습니다. 네이티브 연동은 물론 재귀적 오케스트레이션, 자동화와 실행 가시성, 정제된 UI/UX, 샌드박스 **Generative UI(GenUI)**까지 하나로 제공합니다.

## Ramulus를 선택하는 이유

- **네이티브·저침투 Agent 연동** — **18개의 내장 외부 Agent**(Codex, Claude Code, Antigravity, Pi, OpenCode, Gemini CLI, Grok Build, GitHub Copilot CLI, Kiro, Kimi Code, CodeBuddy, Hermes Agent, Cline, Oh My Pi, Goose, Devin, Qoder, DeepSeek Harness)를 위한 퍼스트클래스 어댑터와 **Custom ACP Agent** 및 공식 **ACP Registry**를 지원합니다. 사용자가 Native Sync를 명시적으로 활성화하지 않는 한 `~/.claude`, `~/.codex` 또는 코드 저장소를 절대 수정하지 않습니다.
- **단일 Host 권한, 네 가지 클라이언트 표면** — Electron Desktop, Capacitor iOS/Android Mobile, Vite PWA Web/H5, `ramulus` CLI 등 모든 클라이언트가 동일한 타입 안전 `@ramulus/client` SDK를 통해 HTTP 및 Server-Sent Events(SSE)로 **Host**와 통신합니다.
- **단순 채팅 탭이 아닌 진짜 오케스트레이션** — `Project → Workspace / Worktree → Agent` 구조로 작업을 구성하고, 재귀 자식 Agent와 DAG를 생성하며, Coordination Graph에서 의존성을 시각화하고, 대화를 네이티브 방식이나 컨텍스트 전달 방식으로 포크(Fork)하며, Plans에서 무인 실행을 예약할 수 있습니다.
- **내장 실행 환경** — **Ramulus Browser**(`@eN` 스냅샷, Co-Pilot, 모바일 캔버스 핸드오프)로 웹 앱을 검사·자동화하고, MIT 라이선스의 Rust 기반 **Ramulus Computer** 드라이버로 가상 HiDPI 디스플레이에서 네이티브 GUI 앱을 제어합니다.
- **기본값부터 로컬 우선과 프라이버시 보장** — 코드, 대화 기록, SQLite 데이터베이스(`host.db`), OS 키체인 기반 `SecretVault`는 모두 사용자 머신에 유지됩니다. 원격 액세스는 LAN, Tailscale 또는 중계 서버가 평문 트래픽을 절대 볼 수 없는 자체 호스팅 Noise 종단간 암호화 Relay를 통해 동작합니다.

## 시작 경로 선택

| 목표 | 바로가기 |
| --- | --- |
| 설치 파일 다운로드 또는 npm이나 소스 코드로 실행 | [빠른 시작](getting-started/quickstart.md) |
| Host, Project, Workspace, Worktree 및 Agent 이해하기 | [핵심 개념과 작업 모델](getting-started/work-model.md) |
| Claude Code, Codex, OpenCode 또는 Custom ACP 연결하기 | [18개 이상의 내장 외부 Agent](agents/overview.md) |
| 중첩 Git Worktree에서 여러 Agent 병렬 실행하기 | [Workbench, 화면 분할 및 Git Worktree](guides/workbench-and-worktrees.md) |
| 멀티 Agent DAG, 포크 및 컨텍스트 번들 조율하기 | [멀티 Agent 오케스트레이션 및 컨텍스트 포크](guides/orchestration.md) |
| 모바일 기기 페어링 또는 자체 호스팅 E2EE Relay 배포하기 | [멀티 Host, 모바일 페어링 및 자체 호스팅 Relay](guides/multi-host-and-relay.md) |
| CLI 플래그, 종료 코드 및 Pinned Agent Mode 확인하기 | [CLI 레퍼런스 및 자동화 계약](reference/cli.md) |
| 권한 레드라인 및 암호화 보장 검토하기 | [보안, 권한 및 프라이버시 아키텍처](reference/security-and-privacy.md) |

## 오픈 코어 및 프로젝트 현황

Ramulus Core는 [GitHub(`ramulus-ai/ramulus`)](https://github.com/ramulus-ai/ramulus)에서 **Apache License 2.0**으로 오픈소스 공개되어 있습니다(`native/computer/` 하위 크로스 플랫폼 네이티브 드라이버는 [`trycua/cua`](https://github.com/trycua/cua)의 독립 포크로 **MIT** 라이선스 적용). 설치 없이 브라우저에서 바로 쓰는 웹/H5 워크벤치는 [ramulus.app](https://ramulus.app)에서 열 수 있으며, 서명된 설치 파일과 **Ramulus Cloud**(관리형 멀티 리전 E2EE Relay, 무설정 모바일 푸시, 디바이스 간 E2EE 동기화, 호스팅 샌드박스 Host) 얼리 액세스는 [ramulus.dev](https://ramulus.dev/ko/#waitlist) 대기자 명단에서 신청할 수 있습니다.
