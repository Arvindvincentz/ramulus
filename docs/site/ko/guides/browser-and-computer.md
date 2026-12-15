---
title: Ramulus Browser 및 Computer 제어
description: Ramulus Browser로 웹 페이지를 자동화하고 Ramulus Computer로 기존 창이나 디스플레이를 제어하세요.
section: guides
order: 5
---

# Ramulus Browser 및 Computer 제어

[English](../../en/guides/browser-and-computer.md)

코딩 Agent의 작업은 터미널 테스트에서 끝나지 않습니다. Ramulus는 **Ramulus Browser**와 **Ramulus Computer**를 Host에 직접 통합하여 사용자와 Agent 모두가 실제 UI를 검사하고, 시각적 버그를 재현하며, 여러 뷰포트의 레이아웃을 검증하고, 로그인이나 네이티브 OS 대화 상자를 매끄럽게 인계할 수 있게 합니다.

## Ramulus Browser

Host가 환경에 따라 두 가지 브라우저 백엔드 중 하나를 사용합니다.

- **`desktop_bridge`** — Desktop 내부의 샌드박스 Electron `<webview>` 게스트(`persist:ramulus-browser-*` 파티션, 게스트 프리로드 제거, Node 접근 차단)로 DevTools, 실시간 요소 검사, 로컬 개발 서버 탐색, 쿠키/북마크 가져오기를 지원합니다.
- **`headless_cdp`** — 헤드리스 서버, 자동 UI 검사, DOM/콘솔/네트워크 텔레메트리 및 스크린샷을 위한 빠르고 격리된 Chromium CDP 세션입니다.

Workbench UI와 `ramulus browser` CLI 모두에서 다음 핵심 기능을 사용할 수 있습니다.

- **간결한 `@eN` 대화형 스냅샷** 및 배치 액션(`click`, `type`, `select`, `wait`, `screenshot`, 콘솔·네트워크 캡처).
- **Co-Pilot 및 모바일 캔버스 핸드오프**: Agent가 페이지를 조작하는 과정을 실시간으로 지켜보거나, 대화형 로그인·2FA·시각적 확인이 필요할 때 Desktop이나 Mobile에서 즉시 제어권을 넘겨받을 수 있습니다.

## Ramulus Computer (MIT Rust 네이티브 드라이버)

**Ramulus Computer**(`native/computer/`, [`trycua/cua`](https://github.com/trycua/cua)의 `libs/cua-driver/rust` 코어를 기반으로 한 독립 MIT 포크)는 Agent와 페어링된 원격 기기에 macOS, Windows, Linux 네이티브 앱을 구조적이고 안전하게 제어할 수 있는 수단을 제공합니다.

- **대상 선택**: `ramulus computer targets --json`을 실행하고 앱, 제목, ID로 창을 확인하세요. 화면 전체를 공유해야 하는 경우에만 디스플레이를 선택하세요.
- **백그라운드 우선 접근성(AX) 입력**: 포그라운드 입력에 손대기 전에 네이티브 접근성 트리를 검사하고 스냅샷 바인딩 토큰, 메뉴 또는 정확한 창 지오메트리로 먼저 동작합니다.
- **3경로 실시간 미디어 스트리밍**: Desktop, Web/H5, Phone에서 최대 120 FPS(H.264 / WebSocket / ABR HTTP)로 창이나 디스플레이를 보고 조작할 수 있으며, 전용 **모바일 제스처 커서**를 지원합니다.
- **강력한 안전 가드레일**:
  - `geometryEpoch` 가드를 갖춘 리스(lease) 기반 인간/Agent 제어권 전환(`ramulus computer control take` / `release`).
  - 비밀번호·민감 입력 필드 자동 차단 및 물리 디스플레이 프라이버시 커튼(인간 전용 토글).
  - 인간 운영자에게만 엄격히 예약된 즉각적 **긴급 정지(Emergency Stop)** 및 **인간 핸드오프(Human Handoff)** 재개.
  - 감사 가능한 GUI 자동화 검증을 위한 MP4 세션 녹화.

### 업스트림 오픈소스 크레딧

`native/computer/`의 크로스 플랫폼 Rust 드라이버는 [`trycua/cua`](https://github.com/trycua/cua)(`libs/cua-driver/rust`, MIT License, Copyright (c) 2025 Cua AI, Inc.)의 독립적인 MIT 포크에서 출발했으며, 그 위에 Ramulus의 스트리밍·리스 제어·Workbench 계층을 통합했습니다. 전체 업스트림 MIT 저작권 고지는 [`THIRD_PARTY_NOTICES.md`](https://github.com/ramulus-ai/ramulus/blob/main/THIRD_PARTY_NOTICES.md)에 보존되어 있습니다. Ramulus는 독립적인 오픈소스 프로젝트이며 Cua AI, Inc.와 제휴하거나 공식 보증을 받지 않습니다.
