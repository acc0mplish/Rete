# 제품 표면: 앱 2개, 포털 4개

[← README](../README.md)

이 문서는 `main` 기준으로 제품 표면을 **앱 2개와 포털 4개**로 고정한다. 기능을 추가할 때는 아래 표면 안에 넣고, 다섯 번째 앱이나 포털을 만들기 전에 사용자 결정을 받는다.

표면 수를 세는 기준은 **설치해서 실행하는 앱**과 **브라우저 또는 WebView가 여는 포털 진입점**이다. 한 앱 안의 UI 모드, 한 포털 안의 역할 화면, 데스크톱 앱에 포함된 같은 화면은 새 표면으로 세지 않는다.

## 요약

| 구분 | 이름 | 대상 | 진입점 | 제공 경로 |
|---|---|---|---|---|
| 앱 1 | Rete 데스크톱 앱 | 일반 사용자 | `client/src-tauri/`, `client/index.html`, `client/src/main.tsx` | 설치형 데스크톱 앱 (Windows·macOS·Linux) |
| 앱 2 | Rete Customer | 고객 | `client/scripts/customer.swift` | macOS WebKit 앱, 고정 오리진의 `/customer/`만 표시 |
| 포털 1 | 사용자 포털·웹 콘솔 | 일반 사용자 | `client/index.html`, `client/src/main.tsx` | `web/` 서비스의 `/` |
| 포털 2 | 고객지원 포털 | 고객·지원 | `client/support/index.html`, `client/src/support/main.tsx` | 관리 서버의 `/support/` |
| 포털 3 | 고객 클라이언트(고객 포털) | 고객 | `client/customer/index.html`, `client/src/customer/main.tsx` | 관리 서버의 `/customer/` |
| 포털 4 | 사내 직원·관리자 포털(조직 관리 콘솔) | 사내 직원·관리자 | `client/management/index.html`, `client/management/main.tsx` | 관리 서버의 `/` |

## 앱 2개

### 앱 1: Rete 데스크톱 앱

- 소스: `client/src-tauri/`(Rust·Tauri)와 `client/src/`(React UI), 진입 HTML은 `client/index.html`.
- 호스트와 컨트롤러를 함께 제공하는 일반 사용자용 설치 앱이다. Windows, macOS, Linux를 대상으로 한다.
- Pro·Simple UI 모드와 설정 화면은 이 앱 안의 모드이며 별도 앱이 아니다.
- 데스크톱 앱은 포털 1과 같은 콘솔 UI를 쓰지만, 앱 빌드에서는 `VITE_RETE_PORTALS`의 지원·고객 진입 HTML을 포함하지 않는다.
- 프로젝트 설정: `client/package.json`, `client/src-tauri/tauri.conf.json`.

### 앱 2: Rete Customer

- 소스: `client/scripts/customer.swift`. macOS WebKit `WKWebView` 래퍼이며 창 제목은 `Rete Customer`다. 마지막 창 크기를 기억해 다음 실행에 복원한다.
- 고정 오리진의 `/customer/`만 연다. 허용 오리진은 경로·쿼리·프래그먼트가 없는 HTTPS 오리진이거나 로컬 시험용 `http://127.0.0.1:<port>`다. 같은 오리진의 `/customer/` 밖으로 이동하는 탐색은 취소한다.
- 웹 데이터 저장소는 비영속(`nonPersistent`)이다.
- 빌드: `client` 디렉터리에서 `bash scripts/build-customer-macos.sh <origin> <version> <out.pkg>`. 앱 아이콘은 `client/scripts/customer-icon.png`에서 생성한 `AppIcon.icns`를 번들에 포함한다.
- 이 스크립트는 ad hoc 서명한 `.pkg`를 만든다. 카탈로그의 Ed25519 메타데이터 서명과 OS 서명은 별개이며, 프로덕션 Developer ID 서명·공증·자동 배포를 뜻하지 않는다. 자세한 계약은 [관리 UI 로컬 통합 운영 가이드](../integration/management/live-ui-contracts.md) 2절을 따른다.

## 포털 4개

### 포털 1: 사용자 포털·웹 콘솔 `/`

- 진입점: `client/index.html`, `client/src/main.tsx`. 데스크톱 앱과 같은 콘솔 UI를 쓰고 백엔드만 웹용으로 바꾼다.
- 제공: `web/` 크레이트가 빌드 산출물 디렉터리를 정적 서빙한다. 기본 루트는 `../client/dist`이고 경로는 `RETE_WEB_ROOT`로 바꾼다.
- 기본 경로: `/`. Docker 이미지 `ghcr.io/sqlpxc/rete-web`은 이 포털 1만 빌드·제공한다.
- 조직 웹 계정을 설정하면 같은 서비스에서 `/organization/session`, `/organization/login`, `/organization/logout` 경로를 제공한다. 이는 포털 1 안의 조직 뷰어 기능이지 별도 포털이 아니다.
- 빌드: `client` 디렉터리에서 `npm run build`.

### 포털 2: 고객지원 포털 `/support/`

- 진입점: `client/support/index.html`, `client/src/support/main.tsx`, 화면은 `client/src/support/SupportView.tsx`.
- 대상: 지원 요청을 보내려는 고객과 지원 안내가 필요한 고객. 정보 중심의 고객지원 포털로, 이용 안내·진행 절차·자주 묻는 질문·요청 접수·고객용 앱 다운로드를 한 화면에 제공한다.
- 빌드: 데스크톱이 아닌 웹 빌드에서 `VITE_RETE_PORTALS=1 npm run build`를 실행할 때만 `support/index.html`이 함께 생성된다. 기본 `npm run build`에는 이 진입점이 없다.
- 제공: 관리 서버(`integration/management/server.mjs`)가 `RETE_SUPPORT_SITE`와 `RETE_SUPPORT_PUBLIC_DIR`을 모두 설정했을 때 공개 정적 경로로 제공한다. `/support`는 `/support/`로 이동한다.
- API: 공개 기능 확인은 `GET /api/support/capabilities`, 고객 지원 요청 생성은 `POST /api/support/ticket`이다.
- 데스크톱 앱의 Pro 화면에서 사이드바 `고객지원 포털`로 같은 화면을 앱 안에 띄울 수 있다. 이는 포털 2의 재사용이며 별도 표면이 아니다.

### 포털 3: 고객 클라이언트(고객 포털) `/customer/`

- 진입점: `client/customer/index.html`, `client/src/customer/main.tsx`, 화면은 `client/src/customer/CustomerView.tsx`.
- 대상: 원격 지원을 요청하기 전에 도움 유형과 허용 권한을 고르고 요청 상태를 확인하는 고객. 애플리케이션 중심의 고객 클라이언트로, 도움 유형 선택·지원 요청·권한 동의라는 실제 동작에 집중한다. 고객이 숫자를 읽어 주는 지원 번호 표시를 두지 않는다. 지원 포털의 이용 안내·FAQ·다운로드 목록을 반복하지 않는다.
- 빌드: 포털 2와 같은 `VITE_RETE_PORTALS=1 npm run build`에서 `customer/index.html`이 함께 생성된다.
- 제공: 포털 2와 같은 관리 서버 공개 포털 경로다. `/customer`는 `/customer/`로 이동한다.
- 앱 2(Rete Customer)는 이 경로를 전용 WebView로 연다.
- 데스크톱 앱의 Pro 화면에서 사이드바 `고객 클라이언트`로 같은 화면을 앱 안에 띄울 수 있다. 이는 포털 3의 재사용이며 별도 표면이 아니다.
- 포털 2와 포털 3은 고객용 공개 포털이지만 역할이 다르다. 지원 요청·다운로드 화면을 포털 3으로 합치거나, 고객 요청·권한 화면을 포털 2로 합치지 않는다. 두 화면 사이의 이동은 `client/src/lib/portalHandoff.ts`로 `topic`과 `lang`만 전달한다.

### 포털 4: 사내 직원·관리자 포털(조직 관리 콘솔) `/`

- 진입점: `client/management/index.html`, `client/management/main.tsx`. 메인 콘솔 Vite 빌드와 별개인 React 앱이다.
- 대상: 조직 관리자(`관리자`)와 현장 담당 구성원(`구성원`). 두 역할은 같은 조직 관리 콘솔 안의 작업 공간·메뉴 차이며 별도 포털이 아니다.
- 빌드: `client` 디렉터리에서 `node management/build.mjs <빈 출력 폴더>`. 출력 폴더가 비어 있지 않으면 실패한다.
- 제공: `integration/management/server.mjs`의 `config.ui`에 빌드 산출물의 절대 경로를 지정한다. 서버는 브라우저 포트의 `/`와 `/assets/*`만 관리 콘솔 정적 경로로 서빙한다.
- 경로 주의: 관리 콘솔은 **관리 서버 루트 `/`**에서 제공된다. `/management/` 경로는 없다. 사용자 포털 1의 `/`는 `web/` 서비스의 별도 오리진이므로 두 루트를 같은 서비스로 오해하지 않는다.
- 인증·역할: OIDC 직원 세션을 사용한다. 지원 티켓의 직원 조회·처리 API는 `/api/management/support-tickets`다.
- 관련 문서: [조직 관리 통합 환경 안내](../integration/management/README.md), [관리 UI 로컬 통합 운영 가이드](../integration/management/live-ui-contracts.md).

## 운영 경계

- **공개 포털은 선택 기능이다.** 관리 서버에서 `RETE_SUPPORT_SITE` 또는 `RETE_SUPPORT_PUBLIC_DIR`을 제거하면 `/support/`, `/customer/` 공개 경로와 지원 티켓 라우트가 꺼진다. `RETE_SUPPORT_PUBLIC_DIR`은 절대 경로여야 하며, 공개 경로는 `/support`, `/support/*`, `/customer`, `/customer/*`, `/support-assets/*`, `/downloads/*`, `/support-icon.svg`, `/icon.svg`다.
- **공개 포털 서버는 정적 호스팅만 맡는다.** 티켓·동의·다운로드는 다른 모듈이 제공하고, `integration/management/server/public-portals.mjs` 자체는 접근 권한을 부여하지 않는다.
- **웹 빌드 플래그 기본값은 꺼짐이다.** `VITE_RETE_PORTALS=1`은 데스크톱이 아닌 웹 빌드에만 적용된다. 기본 웹 빌드와 표준 `web` Docker 이미지는 포털 1의 단일 `index.html` 진입만 가진다.
- **포털 2·3의 배포 산출물은 포털 4와 별개다.** 지원·고객 진입 HTML과 자산, 서명된 고객 다운로드 카탈로그(`RETE_CUSTOMER_RELEASE_KEY_FILE`, `client/scripts/publish-customer-catalog.ts`)는 `VITE_RETE_PORTALS=1` 빌드 산출물 디렉터리에 두고 관리 서버의 `RETE_SUPPORT_PUBLIC_DIR`로 제공한다. 관리 콘솔은 `node management/build.mjs` 산출물을 `config.ui`로 따로 제공한다.
- **이 문서는 출시 상태를 주장하지 않는다.** 선택 통합의 동작·저장소·인증 계약은 각 운영 문서를 따른다.

## 소스 위치

| 표면 | 주요 소스 |
|---|---|
| 앱 1 | `client/src-tauri/`, `client/index.html`, `client/src/main.tsx`, `client/src/` |
| 앱 2 | `client/scripts/customer.swift`, `client/scripts/build-customer-macos.sh` |
| 포털 1 | `client/index.html`, `client/src/main.tsx`, `client/src/lib/backend/`, `web/src/` |
| 포털 2 | `client/support/index.html`, `client/src/support/`, `client/vite.config.ts`의 `portalInputs` |
| 포털 3 | `client/customer/index.html`, `client/src/customer/`, `client/vite.config.ts`의 `portalInputs` |
| 포털 4 | `client/management/`, `client/src/components/management/`, `integration/management/server.mjs`, `integration/management/server/http.mjs` |
| 데스크톱 내 재사용 | `client/src/components/SupportHub.tsx`, `client/src/components/HomeView.tsx` |

## 변경 규칙

- 새 앱·포털·최상위 진입 HTML을 추가하려면 먼저 사용자 결정을 받고 이 문서의 표를 함께 갱신한다.
- 새 화면은 가능한 한 위 표면 중 하나에 붙인다. 같은 화면을 데스크톱에 넣는 것은 표면 추가가 아니다.
- 라우트, 빌드 플래그, 서빙 경로, 담당 서버가 바뀌면 이 문서와 관련 테스트·운영 가이드를 같이 고친다.
- 관리 서버의 `/`는 관리 콘솔, `web/` 서비스의 `/`는 사용자 포털이다. 문서에서 `/`만 쓰지 말고 어느 서비스인지 적는다.
