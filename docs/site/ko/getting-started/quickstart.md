---
title: 빠른 시작
description: npm으로 로컬 PWA를 시작하거나 ramulus.app에서 컴퓨터를 연결하거나 데스크톱 앱을 다운로드하세요. 프로젝트와 Agent는 연결한 컴퓨터에서 실행됩니다.
section: getting-started
order: 2
---

# 빠른 시작

[English](../../en/getting-started/quickstart.md)

[npm으로 로컬 PWA를 시작](#npm)하거나 [ramulus.app](https://ramulus.app)에서 컴퓨터를 연결하거나 데스크톱 앱을 다운로드하세요. 프로젝트와 Agent는 연결한 컴퓨터에서 실행됩니다.

## npm

Node.js 24.x(24.22.2 이상)와 `tar`를 준비하고 [베타 2 실행기](https://github.com/ramulus-ai/ramulus/releases/tag/npm-v0.1.0-beta.2)를 실행하면 브라우저에서 워크벤치가 열립니다.

```sh
npx --yes --ignore-scripts ramulus-ai@beta
```

실행기는 연결된 로컬 Host를 재사용하거나 운영 체제에 맞는 Host를 다운로드하고 검증합니다. macOS(arm64 또는 x64), Windows x64, glibc 기반 Linux x64를 지원합니다. Host가 포그라운드에서 실행되는 동안 터미널을 열어 두세요.

**로컬 PWA 설치**. 설정 → 일반 → Ramulus 설치를 선택하고 브라우저에서 확인하세요. 다음에도 같은 브라우저 프로필과 포트를 사용하세요. `--help`에 `pwa`가 표시되면 `ramulus-ai pwa`를 실행하고 확인하여 백그라운드 Host를 시작할 수 있습니다. Beta 2는 기본적으로 포그라운드에서 실행됩니다.

명령 끝에 `serve`를 추가하면 브라우저를 열지 않고 실행합니다. `app .`을 추가하면 데스크톱 앱에서 현재 폴더를 열거나, 앱이 없으면 설치 프로그램을 실행합니다.

## ramulus.app에서 시작

브라우저나 설치된 PWA에서 [ramulus.app](https://ramulus.app)을 여세요. 초대가 있으면 컴퓨터 연결을 선택하세요. 이 컴퓨터에서 처음 시작한다면 아래 명령을 복사해 로컬 터미널에서 실행하세요.

```sh
npx --yes --ignore-scripts ramulus-ai@beta web --pair
```

열린 로컬 워크벤치에서 프로젝트 폴더를 추가하세요.

- **Beta 2** — 기기 페어링 → 기기 초대 생성에서 권한을 확인하세요. 같은 컴퓨터에서는 **사용자 지정 주소 추가**를 선택하고 로컬 워크벤치 주소(기본값 `http://127.0.0.1:14317`)를 입력하세요. 초대를 만들어 복사한 후 원래 창에서 **컴퓨터 연결 → 초대 / 파일 붙여넣기** 순서로 선택하세요.
- 설정 → 일반에 ramulus.app 연결이 있으면 선택한 후 모든 워크스페이스에 대한 권한을 검토하고 페어링을 승인하세요. 브라우저에서 요청하면 로컬 네트워크 접근을 허용하세요.

주소별로 세션이 저장되므로 앱은 하나만 설치하면 됩니다. 같은 브라우저 프로필에서 필요하면 원래 창을 새로고침하세요. 휴대폰이나 태블릿에서는 [접속 가능한 Host와 페어링](../guides/multi-host-and-relay.md)하세요.

## 데스크톱 또는 Android 앱 다운로드

운영 체제와 프로세서에 맞는 [베타 1 설치 파일](https://github.com/ramulus-ai/ramulus/releases/tag/v0.1.0-beta.1)을 선택하세요. 데스크톱 앱에는 로컬 Host와 CLI가 포함되어 있습니다.

- macOS · Apple Silicon (arm64) / Intel (x64) · `.dmg`
- Windows · x64 · `.exe`
- Linux · x64 · `.AppImage`, `.deb`, `.rpm`
- Android · 서명된 `.apk` · 컴퓨터의 Host와 페어링

macOS 버전은 Apple 공증을 받지 않았고 Windows 설치 파일은 서명되지 않아 운영 체제가 첫 실행을 차단할 수 있습니다. 체크섬과 릴리스 노트는 [GitHub Releases](https://github.com/ramulus-ai/ramulus/releases)에서 확인하세요.

## Linux 포터블 Host · Beta 3

glibc를 사용하는 서버에서 CPU에 맞는 압축 파일과 체크섬을 다운로드하세요. Node가 포함되어 있습니다. 두 파일만 담긴 새 디렉터리에서 다음 명령을 실행하세요.

- [ARM64 (aarch64)](https://github.com/ramulus-ai/ramulus/releases/download/host-v0.1.0-beta.3/ramulus-ai-host-linux-arm64-gnu-0.1.0-beta.3.tar.gz) · [SHA-256](https://github.com/ramulus-ai/ramulus/releases/download/host-v0.1.0-beta.3/ramulus-ai-host-linux-arm64-gnu-0.1.0-beta.3.tar.gz.sha256)
- [x64 (x86_64)](https://github.com/ramulus-ai/ramulus/releases/download/host-v0.1.0-beta.3/ramulus-ai-host-linux-x64-gnu-0.1.0-beta.3.tar.gz) · [SHA-256](https://github.com/ramulus-ai/ramulus/releases/download/host-v0.1.0-beta.3/ramulus-ai-host-linux-x64-gnu-0.1.0-beta.3.tar.gz.sha256)

```sh
sha256sum -c *.tar.gz.sha256 && tar -xzf ./*.tar.gz && cd ramulus-host && ./ramulus-host
```

아래 SSH 명령으로 14317 포트를 전달하세요. 처음 연결할 때 다른 SSH 세션에서 압축을 푼 디렉터리로 이동해 `./ramulus-host pair`를 실행하세요. 개인 컴퓨터에서 비공개 링크를 여세요. npm 단계는 건너뛰세요.

[서버 가이드](https://github.com/ramulus-ai/ramulus/blob/host-v0.1.0-beta.3/scripts/npm/host/README.md) · [GitHub Releases](https://github.com/ramulus-ai/ramulus/releases/tag/host-v0.1.0-beta.3)

## SSH로 Linux 연결

컴퓨터에서 `user@server`를 SSH 접속 대상으로 바꾸세요. 연결한 뒤 위의 Node와 tar가 설치된 Linux x64 서버에서 두 번째 명령을 실행하세요.

```sh
ssh -o ExitOnForwardFailure=yes -L 127.0.0.1:14317:127.0.0.1:14317 user@server
```

```sh
npx --yes --ignore-scripts ramulus-ai@beta --port 14317 serve
```

다른 SSH 세션에서 아래 명령을 실행하세요. 본인 브라우저에서 `http://127.0.0.1:14317/pair#`로 시작하는 일회용 링크만 여세요.

```sh
npx --yes --ignore-scripts ramulus-ai@beta --port 14317 host pair
```

터널을 유지하고 외부에 포트를 열지 마세요. 다음부터 같은 브라우저에서 <http://127.0.0.1:14317>에 접속하세요. Ctrl+C로 포그라운드 서비스를 중지할 수 있습니다.

## 사전 요구 사항

**소스에서 실행하려면** 아래 요구 사항을 확인하고 1단계부터 시작하세요. 이미 Ramulus를 실행했다면 2단계로 이동하세요.

| 항목 | 권장 버전 | 참고 |
| --- | --- | --- |
| **Node.js** | `24.22.2` | Host 런타임 및 빌드 툴체인에 필요 |
| **pnpm** | `10.28.1` | 모노레포 패키지 매니저 (`corepack enable`) |
| **Git** | `2.40+` | 다단계 Worktree 및 diff 워크플로에 필요 |
| **외부 Agent CLI** | 최소 1개 | 예: `claude`, `codex`, `opencode`, `gemini`, `pi` 또는 모든 ACP v1 CLI |
| **Rust 툴체인** *(선택)* | Stable | 네이티브 `ramulus-computer` 드라이버를 소스에서 다시 빌드할 때만 필요 |

## 1. 의존성 설치 및 실행

```sh
git clone https://github.com/ramulus-ai/ramulus.git
cd ramulus

# 워크스페이스 의존성 설치
pnpm install --frozen-lockfile

# Desktop을 실행하고 로컬 Host 자동 시작 (인프로세스 HTTP 핫스왑 지원)
pnpm dev
```

환경에 따라 자주 사용하는 실행 모드는 다음과 같습니다.

| 명령어 | 실행 내용 |
| --- | --- |
| `pnpm dev` | 관리형 로컬 Host에 연결된 Electron Desktop을 실행합니다. |
| `pnpm dev:all` | 2단계 핫 리로드 Host와 Desktop을 함께 실행합니다(`--web` 추가 시 Web/H5도 함께 실행, `--takeover` 추가 시 유휴 관리형 Host 대체). |
| `pnpm host` | Desktop을 열지 않고 포그라운드 로컬 Host 서비스만 실행합니다(헤드리스 Linux 서버에 적합). |
| `pnpm start:web` | Web/H5 PWA 번들을 빌드하고 이를 서빙하는 Host를 시작합니다. `pnpm ramulus host pair`를 실행하면 일회용 브라우저 페어링 링크를 열 수 있습니다. |
| `pnpm ramulus status` | 로컬 Host 연결 가능 여부를 확인하고 승인된 Workspace 목록을 출력합니다. |

## 2. 첫 실행 온보딩 완료

[ramulus.app](https://ramulus.app)의 연결 화면에서 Ramulus를 실행하는 컴퓨터의 Host 주소와 ‘설정 › 기기 페어링’에서 발급한 8자리 코드를 입력하세요. 초대를 붙여 넣거나 나중에 페어링해도 됩니다. 휴대폰에서는 탐색 레이아웃 설정을 건너뜁니다.

컴퓨터에서 처음 시작할 때나 나중에 필요에 따라 다음 설정을 확인하세요.

- **화면 테마 및 타이포그래피** — 라이트/다크 모드를 선택하고, 6종의 OKLCH 팔레트(`neutral`, `ramulus`, `paper`, `rose`, `iris`, `slate`)와 읽기 프리셋(`Balanced`, `Modern Studio`, `Editorial Reading`, `Engineering Dense`, `Large Comfort`) 중 하나를 고릅니다.
- **내비게이션 레일 및 레이아웃** — `54px` 내비게이션 레일 표시 여부와 고정할 목적지(`Workbench`, `Computer`, `History`, `Plans`, `Spec`, `Library`, `Pet`)를 결정합니다.
- **Agent 탐색** — Ramulus가 설정 파일을 변경하지 않고 `PATH`와 표준 설치 경로에서 지원되는 외부 Agent CLI를 자동으로 탐색합니다.
- **권한 설정(macOS / Linux)** — Ramulus Computer, 음성 받아쓰기 또는 LAN 검색을 사용할 계획이라면 화면 기록, 손쉬운 사용, 로컬 네트워크, 마이크 권한을 선택적으로 검토합니다.

## 3. 첫 번째 외부 Agent 연결

이미 터미널에서 Claude Code, Codex, OpenCode, Gemini CLI 등 지원되는 CLI를 사용 중이라면 **추가 로그인이 필요하지 않습니다**. Ramulus가 네이티브 인증 정보를 자동으로 인식합니다.

**설정 › Agents**에서 Agent를 확인하고 설치하거나 로그인할 수 있습니다. 소스를 복제했다면 저장소 디렉터리에서 다음 명령도 사용할 수 있습니다.

```sh
# 감지된 모든 실행기, 버전 및 로그인 준비 상태 목록 조회
pnpm ramulus agents

# 최신 공식 릴리스 확인 및 네이티브 채널을 통한 실행기 설치
pnpm ramulus agents check
pnpm ramulus agents install codex

# 통합 로그인 플로우 실행 또는 SecretVault 자격 증명 바인딩
pnpm ramulus agents login claude
```

## 4. Project를 열고 첫 턴 실행

1. **`⌘O`**(macOS) 또는 **`Ctrl+O`**(Windows/Linux)를 눌러 폴더를 가져오거나, 상위 디렉터리에서 Git 저장소를 스캔하거나, GitHub에서 바로 복제합니다.
2. **`⌘T`**를 눌러 해당 Workspace 안에 새 Agent 초안(draft)을 엽니다. 첫 프롬프트를 전송하기 전까지는 Host에 아무것도 기록되지 않습니다.
3. **실행기(Executor)** 칩, **모델(Model)**, **사고 강도(Thinking Effort) / Fast 티어**, **권한 모드(Permission Mode)**(`Read-only`, `Always ask`, `Auto`, `Full access`)를 선택합니다.
4. 프롬프트를 전송합니다. 외부 Agent가 발생시키는 모든 도구 권한 요청, 확인 질문, 네이티브 계획은 대화 스레드 안에 인라인으로 표시되며, 사용자의 결정이 Agent의 네이티브 프로토콜로 직접 전달됩니다.

## 다음 단계

- [핵심 개념과 작업 모델](work-model.md)에서 Host, Project, Workspace, Worktree, Agent가 어떻게 맞물리는지 살펴보세요.
- [18개 이상의 내장 외부 Agent](../agents/overview.md)에서 모든 내장 어댑터와 Custom ACP를 확인하세요.
- [멀티 Host, 모바일 페어링 및 자체 호스팅 Relay](../guides/multi-host-and-relay.md)에서 휴대폰이나 다른 노트북을 페어링하세요.
