---
title: Custom ACP Agent 및 ACP Registry
description: 공식 ACP Registry에서 검증된 Agent를 설치하거나 모든 커스텀 로컬 Agent Client Protocol(ACP v1) 실행 파일을 연결합니다.
section: agents
order: 2
---

# Custom ACP Agent 및 ACP Registry

[English](../../en/agents/custom-acp.md)

21개 내장 어댑터 외에도 Ramulus는 **Agent Client Protocol(ACP v1)** 사양 전체를 구현하여 호환되는 오픈소스, 사내 전용 또는 실험적 코딩 Agent를 몇 초 만에 연결할 수 있습니다.

## 공식 ACP Registry에서 설치하기

Ramulus는 공식 ACP Registry(`https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json`)에 직접 연결하며, HTTPS 전용 전송, 리다이렉트·크기 제한, 사설 IP SSRF 차단, 실패 시 차단(fail-closed) 방식의 SHA-256 무결성 검증, zip-slip 및 realpath 압축 해제 격리를 적용합니다.

바이너리를 다운로드하려면 배포자가 제공한 SHA-256이 필요합니다. `custom-add --isolate-home` 옵션으로 HOME과 XDG 프로필을 별도로 만들 수 있습니다. 기존 사용자 정의 항목이 같은 ID의 기본 어댑터보다 우선합니다.

**설정 › Agents › ACP Registry** 또는 CLI에서 검증된 Agent를 탐색하고 설치할 수 있습니다.

```sh
# 공식 ACP Registry 카탈로그 검색
pnpm ramulus agents registry "code"

# 카탈로그 메타데이터 강제 새로고침
pnpm ramulus agents registry --refresh

# 검증된 바이너리, npx 또는 uvx 채널로 Agent 설치
pnpm ramulus agents registry-install <registryId> --channel binary
pnpm ramulus agents registry-install <registryId> --channel npx --id my-acp-agent
```

Ramulus의 21개 내장 퍼스트클래스 어댑터 중 하나에 해당하는 레지스트리 항목은 중복된 일반 항목을 만들지 않고 더 풍부한 네이티브 어댑터로 자동 매핑됩니다.

## 커스텀 로컬 ACP Agent 등록하기

직접 만든 내부 ACP 서버나 로컬 CLI 빌드를 테스트하려면 먼저 ACP `initialize` 핸드셰이크를 검증한 뒤(`shell: false`로 셸 보간 없이 프롬프트 없이 테스트) 등록하세요.

```sh
# 1. 세션을 시작하지 않고 ACP initialize 핸드셰이크 검증
pnpm ramulus agents custom-test /usr/local/bin/my-agent --args "--acp"

# 2. 선택한 Host에 커스텀 ACP 실행기 등록
pnpm ramulus agents custom-add my-agent \
  --name "My Internal Agent" \
  --command /usr/local/bin/my-agent \
  --args "--acp" \
  --env "MY_AGENT_MODE=strict"

# 3. 커스텀 ACP 실행기 조회 또는 제거
pnpm ramulus agents custom-list --json
pnpm ramulus agents custom-remove my-agent
```

등록을 마치면 Custom ACP Agent는 다음 기능을 자동으로 얻습니다.

- 격리된 모델 및 사고 강도 탐색(`executor-cache.json`에 캐시되는 백그라운드 프리워밍 포함)
- 네이티브 ACP 권한 요청, 도구 호출 스트리밍 및 MCP 서버 전달
- 서버가 `sessionCapabilities.fork`를 알리는 경우 네이티브 `fork` 지원
- 완전한 `ramulus-env` 내장 Skill 인식(`compaction_update` 시 간결한 압축 후 리마인더 포함)

## 바이너리 경로 오버라이드

모든 내장 실행기는 Host를 실행하기 전에 `RAMULUS_AGENT_<ID>_BIN`을 설정하면 시스템 `PATH`를 건드리지 않고도 커스텀 빌드나 나이틀리 빌드를 테스트할 수 있습니다.

```sh
RAMULUS_AGENT_CODEX_BIN=/opt/codex-nightly/bin/codex pnpm host
```
