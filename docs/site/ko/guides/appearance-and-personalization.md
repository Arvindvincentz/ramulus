---
title: 화면 테마, 타이포그래피, GenUI 및 History 검색
description: 6종의 OKLCH 팔레트, Custom Theme Studio 공유 코드, 4역할 Typography Studio, 대화형 GenUI 카드, FTS5 History 검색 및 암호화 백업을 맞춤 설정합니다.
section: guides
order: 7
---

# 화면 테마, 타이포그래피, GenUI 및 History 검색

[English](../../en/guides/appearance-and-personalization.md)

Ramulus는 8시간에 걸친 엔지니어링 세션 동안에도 차분하고 쾌적하게 작업할 수 있도록 설계되었으며, 지각 색채 설계에 실용적인 검색·이식성 도구를 결합했습니다.

## 6종의 큐레이션 팔레트 및 Custom Theme Studio

**설정 › 화면 테마**를 열거나 계정 팝오버에서 팔레트를 즉시 전환할 수 있습니다.

- **라이트·다크 모드를 모두 지원하는 6종의 OKLCH 보정 팔레트**: `neutral`(알라바스터 화이트 & 옵시디언 그라파이트, 기본값), `ramulus`(청자 아이보리 & 딥 보태니컬 파인), `paper`(아카이벌 양피지 & 웜 에스프레소), `rose`(카멜리아 아이보리 & 옵시디언 플럼), `iris`(미스트 라벤더 & 트와일라잇 인디고), `slate`(노르딕 스틸 & 미드나잇 슬레이트).
- **동심원 방사형 뷰 전환(Concentric Radial View Transition)**: 팔레트나 테마를 전환하면 클릭한 컨트롤에서 바깥쪽으로 `680ms` 동안 부드럽게 확장됩니다(`prefers-reduced-motion` 환경에서는 즉시 전환).
- **4단계 반투명 조절**: 창 크롬 바이브런시와 읽기 스테이지 반투명도(`0–100%`)를 독립적으로 미세 조정할 수 있으며, `0%` 또는 `prefers-reduced-transparency` 설정 시 선명한 대비와 무블러 폴백을 유지합니다.
- **Custom Theme Studio**: 세 가지 OKLCH 시드(`base` 색조, `accent`, `contrast`)로 최대 24개의 개인 테마를 만들고, 실시간 WCAG AA/AAA 대비 감사와 원클릭 자동 보정 기능으로 7개의 표면 슬롯을 세밀하게 조정한 뒤 간결한 `ramulus-theme:v1:...` 코드로 공유할 수 있습니다.

## 4역할 Typography Studio

**설정 › 타이포그래피**에서 크로스 플랫폼 CJK와 선택형 Nerd Font 기호를 지원하는 4개의 독립 글꼴 스택을 구성할 수 있습니다.

- **UI 크롬**(`--font-sans`), **산문 및 문서**(`--font-prose`), **코드 및 Diff**(`--font-mono`), **터미널**(`--font-terminal`).
- 오버헤드가 없는 네이티브 OS 글꼴 스택, 4종의 내장 오프라인 가변 글꼴(`Inter`, `Newsreader`, `JetBrains Mono`, `Fira Code`) 또는 로컬 시스템 글꼴 중에서 선택하고, 5가지 스타일 프리셋(`Balanced`, `Modern Studio`, `Editorial Reading`, `Engineering Dense`, `Large Comfort`), 조절 가능한 읽기 폭(`680px`–`100%`), 코드 합자(ligature) 옵션을 조합할 수 있습니다.

## 대화형 GenUI 카드

Agent는 펜스드 `genui` 코드 블록을 출력해 풍부한 차트, 시각 스크린샷 쇼케이스, 흐름도, 구조화된 대화형 선택 카드를 대화 안에 인라인으로 렌더링할 수 있습니다. 패키징된 Desktop 빌드에서 신뢰되지 않은 미리보기 스크립트는 우회 불가능한 상한 CSP(`connect-src 'none'; object-src 'none'; frame-src 'none'`)가 적용된 격리 커스텀 프로토콜 `ramulus-sandbox://frame/<token>` 내부에서만 실행됩니다.

## 풀스택 History 검색 (FTS5 + 멀티 Host)

**History** 목적지는 SQLite 승격 인덱스와 외부 콘텐츠 **FTS5** 하이브리드 검색을 결합하여 Ramulus 대화와 스트리밍된 네이티브 Agent 세션을 아울러 검색합니다.

```sh
# 키워드, Workspace, 브랜치, 실행기 또는 수정된 파일로 대화 검색
pnpm ramulus history search "relay provisioning" --executor codex --file remote-access.ts

# 민감 정보가 마스킹된 세션 대화 기록 조회 또는 Markdown/JSON 내보내기
pnpm ramulus history show <session-key-or-agent-id>
pnpm ramulus history export <session-key-or-agent-id> --format markdown --out summary.md
```

## 암호화 백업 (`.ramulus-backup`)

**설정 › 시스템 및 데이터**에서 **AES-256-GCM**으로 암호화된 `.ramulus-backup` 스냅샷으로 Host 상태, 환경설정, Library, Companion 메모리를 보호하고, 로컬에 예약 저장하거나 임의의 **WebDAV** 서버와 동기화할 수 있습니다.
