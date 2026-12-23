---
title: Ramulus 소개
description: "Ramulus는 여러 기기에서 코딩 에이전트, 워크스페이스, Git 워크트리를 관리하는 오픈 소스 개발 환경입니다."
section: getting-started
order: 1
---

# Ramulus 소개

[English](../en/index.md)

## 휴대폰으로 코딩 에이전트에 작업을 맡길 수 있나요?

네. Ramulus Host를 실행하는 컴퓨터와 휴대폰을 페어링하세요. [Codex와 Claude Code](agents/overview.md)에 서로 다른 Git 작업 트리에서 [병렬로 작업을 맡기고](guides/orchestration.md) 휴대폰으로 변경 사항을 검토하고 명령을 승인할 수 있습니다.

## 코드는 어디서 실행되나요?

에이전트 CLI와 터미널은 Host 컴퓨터에서 실행됩니다. 연결을 유지하고 절전 모드를 꺼 두세요. 에이전트가 프롬프트, 코드, 도구 출력을 [설정한 모델 제공업체](reference/security-and-privacy.md)에 보낼 수 있습니다.

## 어떻게 시작하나요?

[npm으로 로컬 PWA를 시작](getting-started/quickstart.md#npm)하거나 [ramulus.app](https://ramulus.app)에서 컴퓨터를 연결하거나 데스크톱 앱을 다운로드하세요.

## 워크벤치 기능

- **작업 관리** — 에이전트는 여러 워크스페이스에 걸쳐 작업을 재귀적으로 위임할 수 있습니다. 오케스트레이션 그래프에서 의존 관계에 따라 실행 순서를 정하며 독립된 작업은 병렬로 실행됩니다.
- **프로젝트 트리** — 왼쪽 사이드바에 프로젝트별로 워크스페이스와 Git 워크트리가 표시됩니다. 각 에이전트 아래에는 하위 에이전트, 브라우저 세션, 터미널이 있습니다.
- **분할 화면** — 대화, 코드 차이, 테스트 출력을 함께 볼 수 있습니다. 휴대폰에서는 두 창이 세로 화면에서 위아래로, 너비가 충분한 가로 화면에서 좌우로 배치됩니다.
- **네이티브 연동** — Codex, Claude Code, Gemini CLI 등 21개 이상의 에이전트를 각 도구의 CLI와 프로토콜로 연결합니다. 기존 계정과 승인 절차를 그대로 사용합니다.
- **확장 기능 범위** — 내장 스킬은 기본적으로 세션 전용 디렉터리에서 불러옵니다. 라이브러리에서 워크스페이스와 에이전트별로 스킬, MCP 서버, 지침을 할당할 수 있습니다.
- **네이티브 동기화** — 기본으로 활성화되며 관리 대상 항목을 각 도구의 설정 파일에 기록합니다. 할당 미리 보기, 충돌 확인, 백업 복원, 동기화 끄기를 지원합니다.
- **브라우저와 Computer Use** — 에이전트가 웹페이지를 검사하고 허용된 창을 조작할 수 있습니다. 사용자가 언제든지 직접 제어할 수 있습니다.
- **생성형 UI(GenUI)** — 대화 안에서 샌드박스로 격리된 카드에 대화형 차트, 비교표, 양식을 표시합니다.

## 시작 경로 선택

| 목표 | 바로가기 |
| --- | --- |
| 설치 파일 다운로드 또는 npm이나 소스 코드로 실행 | [빠른 시작](getting-started/quickstart.md) |
| Host, Project, Workspace, Worktree 및 Agent 이해하기 | [핵심 개념과 작업 모델](getting-started/work-model.md) |
| Claude Code, Codex, OpenCode 또는 Custom ACP 연결하기 | [21개 이상의 내장 외부 Agent](agents/overview.md) |
| 중첩 Git Worktree에서 여러 Agent 병렬 실행하기 | [Workbench, 화면 분할 및 Git Worktree](guides/workbench-and-worktrees.md) |
| 멀티 Agent DAG, 포크 및 컨텍스트 번들 조율하기 | [멀티 Agent 오케스트레이션 및 컨텍스트 포크](guides/orchestration.md) |
| 모바일 기기 페어링 또는 자체 호스팅 E2EE Relay 배포하기 | [멀티 Host, 모바일 페어링 및 자체 호스팅 Relay](guides/multi-host-and-relay.md) |
| CLI 플래그, 종료 코드 및 Pinned Agent Mode 확인하기 | [CLI 레퍼런스 및 자동화 계약](reference/cli.md) |
| 권한 레드라인 및 암호화 보장 검토하기 | [보안, 권한 및 프라이버시 아키텍처](reference/security-and-privacy.md) |

## 오픈 소스와 자체 호스팅

Ramulus의 전체 소스 코드는 [GitHub](https://github.com/ramulus-ai/ramulus)에 공개되어 있습니다. Host, 클라이언트, 릴레이는 [Apache 2.0](https://github.com/ramulus-ai/ramulus/blob/main/LICENSE) 라이선스이며 [Cua](https://github.com/trycua/cua)에서 포크한 네이티브 드라이버는 [MIT](https://github.com/ramulus-ai/ramulus/blob/main/native/computer/LICENSE.md) 라이선스입니다. LAN, Tailscale 또는 직접 호스팅하는 종단 간 암호화 릴레이로 여러 컴퓨터를 연결할 수 있습니다.
