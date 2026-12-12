---
title: 멀티 Host, 모바일 페어링 및 자체 호스팅 Relay
description: LAN, Tailscale 또는 단일 명령 Docker Noise E2EE Relay를 통해 Desktop, Mobile, Web/H5, CLI를 여러 Host에 연결합니다.
section: guides
order: 6
---

# 멀티 Host, 모바일 페어링 및 자체 호스팅 Relay

[English](../../en/guides/multi-host-and-relay.md)

Ramulus는 첫날부터 **M:N 토폴로지**를 중심으로 설계되어 **하나의 통합 멀티 디바이스 UI**와 **단일 Host 로직**으로 스마트폰·태블릿·데스크톱·H5/Web/PWA·CLI와 여러 Host(노트북, 워크스테이션, 클라우드 서버, 향후 공식 호스트)를 안전하게 연결합니다.

## 모바일·태블릿·`ramulus.app`에서 바로 할 수 있는 일

모든 클라이언트가 동일한 Host 및 `@ramulus/client` 계약을 공유하므로 모바일 앱이나 무설치 즉시 실행 PWA **[`ramulus.app`](https://ramulus.app)**에서도 데스크톱과 동등한 핵심 워크플로를 수행할 수 있습니다.

- **원탭 승인 및 질의 응답** — 도구 권한 승인과 Agent 확인 질문에 즉시 응답.
- **실제 파일 탐색** — 원격 Host의 프로젝트 디렉터리와 소스코드를 직접 열람.
- **다중 포맷 렌더링 & 미리보기** — 코드, Markdown, 문서, HTML / React 결과물을 즉시 렌더링.
- **인터랙티브 GenUI** — Agent가 생성한 차트·비교표·결정 카드를 모바일에서 직접 조작·제출.
- **코드 변경(Diff) 리뷰** — 터치에 최적화된 가상화 Git Diff와 Worktree 변경 사항 검토.
- **재귀적 Orchestration Agent 스케줄링** — 멀티 Agent 오케스트레이션 작업을 직접 시작·분기·추적하고 필요 시 Browser/Computer 화면도 이어받기.

## 세 가지 전송 경로 (자동 페일오버)

페어링된 기기가 원격 Host에 연결할 때 Ramulus는 근접성과 지연 시간 순으로 경로를 자동 결정합니다.

1. **LAN** — 같은 Wi-Fi 또는 로컬 서브넷에서의 사설 네트워크 직접 연결.
2. **Tailscale** — 개인 tailnet을 통한 WireGuard 메시 직접 경로.
3. **자체 호스팅 E2EE Relay(`@ramulus/relay`)** — **Noise 프로토콜**(`@ramulus/relay-transport`)을 사용하는 공용 인터넷 기반 제로 트러스트 암호화 WebSocket 터널입니다. Relay는 불투명한 암호화 프레임만 전달하며 평문 HTTP 요청, 토큰, 대화 기록 또는 화면 스트림을 절대 볼 수 없습니다.

Host별로 경로 우선순위를 언제든 지정할 수 있습니다.

```sh
pnpm ramulus host use studio --route auto      # LAN -> Tailscale -> Relay
pnpm ramulus host use studio --route tailscale # 특정 경로 고정
```

## 다른 기기 또는 휴대폰 페어링하기

모든 초대는 전체 권한이 아니라 최소 권한의 Workspace와 기능 범위로 명시적으로 제한됩니다.

```sh
# 1. Host 머신에서 범위가 지정된 일회용 초대 발급
pnpm ramulus host invite \
  --workspace ws-abc123 \
  --capability read \
  --relay

# 2. 수신 기기(CLI)에서 Host Ed25519 지문을 확인하고 수락
pnpm ramulus host add studio --invite-stdin < invitation.txt
pnpm ramulus host add --confirm <review-id>

# 3. 발급한 Host에서 언제든 페어링된 기기 감사 또는 해지
pnpm ramulus host devices --json
pnpm ramulus host revoke <grant-id>
```

Mobile이나 Desktop UI에서는 **설정 › Host 및 연결**을 열어 QR 코드를 스캔하거나 초대 문자열을 바로 붙여 넣을 수 있습니다.

## 단일 명령 자체 호스팅 Relay (Docker + 자동 HTTPS)

자동 Let's Encrypt TLS(Caddy 경유)와 선택형 무설치 모바일 Web/H5 셸(`https://relay.yourdomain.com/invite#<payload>`)을 갖춘 자체 E2EE Relay를 배포하세요.

```sh
RELAY_DOMAIN=relay.yourdomain.com \
RAMULUS_RELAY_MASTER_SECRET="$(openssl rand -base64 36 | tr '+/' '-_' | tr -d '=')" \
RAMULUS_RELAY_ENROLLMENT_KEY="your-private-enrollment-key" \
docker compose -f apps/relay/docker-compose.yml up -d --build
```

- **무상태 Ed25519 자동 프로비저닝**: 데이터베이스가 필요 없습니다. Host가 자신의 Ed25519 신원 키로 `POST /v1/provision`에 서명하면 Relay가 재시작되어도 유지되는 결정적 자격 증명을 발급받습니다.
- **무설치 Web/H5 액세스**: 어느 브라우저에서나 [ramulus.app](https://ramulus.app)을 열거나(`RAMULUS_RELAY_WEB_DIST` 활성화 포함) Host의 QR 코드를 스캔하면 Tailscale이나 앱 스토어 설치 없이 Noise E2EE 기반 Ramulus PWA로 바로 연결됩니다.
- **Ramulus Cloud Relay**: VPS, 도메인, APNs/FCM 푸시 인증서를 직접 관리하고 싶지 않다면 관리형 멀티 리전 E2EE Relay와 무설정 모바일 푸시를 [Ramulus Cloud](https://ramulus.dev/ko/cloud/)에서 확인하세요.

## 크로스 Host Agent 위임

운영자가 승인한 `PeerHostBinding`(`ramulus host peer add`)이 있으면, 노트북의 코디네이터 Agent가 제로 트러스트 허용 목록(`--allow-peer <host-id>`)을 준수하면서 원격 빌드 서버의 Workspace에 작업을 위임할 수 있습니다.

```sh
pnpm ramulus agent create \
  --profile coordinator \
  --allow-peer host-linux-gpu \
  --workspace ws-local \
  --executor codex
```
