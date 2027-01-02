# 콘솔 재설계 백엔드 워크플로 매핑 (ORG-12–ORG-15)

분석 기준은 현재 체크아웃의 `integration/management/` 관리 서버와 `client/management/`·`client/src/` 콘솔 구현이다. 이 문서는 읽기 전용 매핑이며 구현 상태나 검수 통과를 주장하지 않는다. 콘솔은 기준선 UI와 이중 플래그 신규 UI(`ConsoleRoot.tsx`)를 구분해 기록하고, 서버 계약이 확인되지 않은 신규 대상은 미검증으로 남긴다.

표기:

- **실서버**: `integration/management/server.mjs`의 `startServer`에서 실제로 마운트되는 경로와 동작.
- **합성 전용**: 테스트 픽스처(`/synthetic/...`) 또는 별도 모듈에만 있고 실서버 기본 경로에 연결되지 않은 계약.
- **공백**: 요구사항에 대응하는 서버 연산·감사·소유권 전이가 확인되지 않는 항목.

### 기준선 UI와 이중 플래그 신규 UI

| 표면 | 매핑 |
| --- | --- |
| 기준선 UI | 기존 작업 공간 표면. 백엔드 계약은 동일하게 `integration/management/` 실서버와 합성 픽스처를 구분한다. |
| 이중 플래그 신규 UI (`ConsoleRoot.tsx`) | `#/console/support` → `SupportTickets` (6개 상태 필터 + 전체, 소유자 동의·유효 코드 사전 확인), `#/console/rooms` → `LiveRooms`, `#/console/monitoring` → `Monitoring`, `#/console/teams` → `TeamDirectory` |

- 신규 라우트와 클라이언트 측 필터·사전 확인은 **UI 매핑**이며 서버 API가 늘었다는 뜻이 아니다.
- `ConsoleRoot.tsx`의 라우트 존재와 빌드 검사는 UI 증거일 뿐이다. 신규 UI의 실서버 종단간 검수, `TeamDirectory`의 실서버 팀 API, 라우트별 권한·오류 처리 검증은 **미검증**이다.

## ORG-12 · 사내직원·위임 관리자 업무

### 실제 역할·범위 계약

| 항목 | 실제 동작 | 근거 |
| --- | --- | --- |
| 세션 응답 | `GET /api/management/me`는 `organization`, `principal{id,label,role}`, `permissions{clients,organization}`, `scopeRevision`, `scope`, `syncedAt`을 반환한다. `permissions.clients`는 모든 구성원에게 `true`, `organization`은 관리자만 `true`다. | `integration/management/registry.mjs` `me()` |
| 서버 역할 | 설정의 `members[].role`은 `admin` 또는 `viewer`만 허용된다. `me`에는 `duty` 필드가 없다. | `integration/management/server/config.mjs`, `server/README` 3.1절 |
| 범위 | 관리자는 모든 사업장, 조회자는 설정에 배정된 사업장만 읽는다. 인증 범위는 사이트 집합이며 그룹·팀·개별 업무 배정은 인증 범위를 넓히거나 좁히지 않는다. | `integration/management/registry.mjs` `scope()` |
| 범위 리비전 | `scopeRevision`은 프로세스 시작값·조직·구성원 신원·역할·정렬된 허용 사업장을 해시한다. 목록·상세·모니터링·룸·지원 티켓 요청은 `X-Rete-Scope-Revision`이 현재 값과 다르면 403이다. 서버 재기동만으로도 값이 바뀐다. | `integration/management/registry.mjs` `scope()`, `server.mjs` `authorizedMember`, `ticket-routes.mjs` `authorizeStaff` |
| 콘솔의 duty | `workspaceDuty()`는 실서버에서 `admin` 또는 `devices`만 도출한다. `roster`는 반환하지 않는다. `admin`은 역할이 `admin`·`owner`·`manager`이고 `permissions.organization`일 때, `devices`는 `permissions.clients`일 때다. | `client/management/workspace/duties.ts` |
| 담당 기기·상세 | 조회자는 `GET /api/management/clients`와 `GET /api/management/clients/:id`에서 자기 사업장 기기만 읽는다. 조직 정보·보고 제어 등 관리자 전용 필드는 상세에서 관리자에게만 포함된다. | `integration/management/registry.mjs` `list()`, `detail()` |
| 보고 제어 | `POST /api/management/report-controls/:id`와 상세의 `reportControl`은 관리자 전용이다. 조회자는 403이다. | `integration/management/registry.mjs` `controlReport()` |
| 위임·퇴사 | 실서버에는 역할 변경·회수 API가 없다. 설정을 바꾸고 재기동하는 방식이며, 합성 콘솔의 `/synthetic/organization/roles`·역할 회수 저장소는 `server.mjs`에 연결되지 않는다. | `integration/management/server.mjs`, `integration/management/organization/role-withdrawal/`, `organization-role-withdrawal.md` |

### 합성 전용 duty와의 차이

`integration/management/organization/workspace/`의 `admin`·`roster`·`devices` 3역할, `/synthetic/organization/duties`·`/teams`·`/devices`·`/roles`는 별도 HTTPS 픽스처다. `roster`는 팀원 읽기·팀 배정·별칭 편집만 하고 기기 직접 접근은 403이며, `devices`는 기기 목록·상세만 보고 팀·내보내기·보고 제어는 거부된다. 이 계약은 실제 서버의 `admin`/`viewer` 권한과 다른 어휘와 라우트를 사용한다.

### 공백과 위험

- **위임 관리자·사내직원 실서버 계약 없음**: 서버 역할은 관리자와 조회자뿐이다. `SupportTickets.tsx`의 화면 duty와 `roster` 어휘, 신규 UI의 `#/console/teams`(`TeamDirectory`)가 기대는 팀 계약도 실서버에서 확인되지 않았다. ORG-07에서 확정한 서버 계약이 없다면 직원 업무 메뉴·상세·API를 완료로 계산하면 안 된다.
- **기기 배정과 인증 범위 불일치**: 조회자는 배정된 사이트 전체를 읽는다. 개별 기기 담당·팀 배정으로 특정 기기만 허용하는 서버 규칙은 확인되지 않는다.
- **실시간 권한 회수 없음**: 설정 변경은 재기동이 필요하다. 합성 회수 테스트의 탭 차단·지연 응답 폐기 결과를 실서버 권한 회수 증거로 사용할 수 없다.
- **퇴사·지원 소유권**: 지원 티켓의 `ownerId`는 정적 구성원 목록의 ID다. 소유자가 떠나도 티켓을 자동 종료·재배정하지 않으며, 현재 소유자만 인계·종료할 수 있어 관리자 인수 절차가 없다.
- **콘솔 상세 노출**: 실서버 UI는 `canControlReports()`가 참일 때만 기기 상세를 요청한다. 조회자 상세 API는 존재하지만 현재 직원 업무 화면에 연결되어 있지 않다.

## ORG-13·ORG-14 · 지원 티켓 수명주기·동의·대기열

### 표면과 활성 조건

- **실서버**: `RETE_SUPPORT_SITE`가 설정된 경우에만 원 티켓 라우트 묶음이 마운트된다. 이때 `GET /api/support/capabilities`는 `{"enabled":true}`를 반환한다. 공개 정적 포털은 `RETE_SUPPORT_PUBLIC_DIR`까지 함께 있을 때 제공된다.
- 티켓 저장소는 `<config.db>.tickets.sqlite` 단일 파일이며 사이트는 설정된 하나의 지원 사이트다. 서로 다른 사이트의 티켓을 한 기동에서 함께 처리하는 API는 없다.
- 고객 API는 `POST /api/support/ticket` 하나다. 고객은 지원 요청 시 만든 키를 요청 본문에 넣으며, 브라우저 도우미는 이 키를 `sessionStorage`에만 보관하고 URL·쿼리에 넣지 않는다. 직원 API는 `POST /api/management/support-tickets`이고 OIDC 세션 쿠키를 사용한다.
- 직원 요청은 `clients` 권한, 현재 지원 사이트가 세션 범위에 포함됨, `X-Rete-Scope-Revision` 일치, 동일 `Origin`, JSON 본문(최대 4096바이트)을 요구한다. 본문 읽기 전후에 직원 신원을 다시 확인하고 바뀌면 403이다. 공개 접수는 원격 주소별 분당 60회 제한이 있다.
- 인계 대상은 기동 시 구성한 `supportMembers` 집합(관리자 역할 또는 지원 사이트 배정 구성원)에 포함된 다른 구성원이어야 한다. 직원 UI에는 구성원 목록 API가 없고 ID를 직접 입력한다.

### 수명주기 전이

| 전이 | API와 주체 | 사전 조건·소유자 | 결과 | 공백·위험 |
| --- | --- | --- | --- | --- |
| 접수 | `POST /api/support/ticket` `{action:"create", key, topic, name, note, agentCode?}` · 고객 | 지원 사이트 활성. 같은 `key`와 같은 요청은 기존 티켓을 반환하고, 다른 본문은 409. 초대 코드가 없으면 `waiting`, 있으면 초대한 상담원에게 `assigned` | 새 티켓은 `version=1`, 24시간 만료. 초대 코드는 1회용이며 소비된다. 이 단계에서 지원 코드는 발급하지 않는다 | 접수만으로 호스트·원격 세션이 생기지 않는다. 접수 전이가 별도 감사 표에 기록되지 않는다 |
| 초대 | `POST /api/management/support-tickets` `{action:"invite"}` · 직원 | 지원 사이트 범위 직원. 상담원당 100개, 사이트 전체 1000개 활성 초대 한도 | 6자리 초대 코드, 10분 유효. 코드는 고객에게 전달할 수 있는 값이지만 실서버에는 전달 API가 없다 | 초대 코드와 티켓 연결 전 사이에 다른 고객이 먼저 사용할 수 있다 |
| 조회 | 고객 `status(key)` · 직원 `list` | 고객은 키 보유자. 직원은 목록 권한 | 고객은 자기 티켓을 본다. 직원 `list`는 지원 사이트의 모든 티켓을 반환하며, 소유자에게만 이름·메모·지원 코드·동의를, 소유자가 아니면 소유자 ID와 상태 등 메타데이터만 반환한다 | 목록 전용 필터·상태별 건수·페이지 커서 API가 없다. 기준선 UI는 활성/이력으로 나눠 세고, 신규 `#/console/support`는 6개 상태 필터와 전체 보기를 클라이언트에서 적용한다. 서버 `list`는 여전히 전체 티켓을 반환한다 |
| 배정 | `claim` · 권한 있는 직원 | 티켓이 `waiting`, `version` 일치 | `assigned`, `ownerId=요청자`, `version` 증가. 고객이 이미 발급한 지원 코드·동의는 보존한다. 트랜잭션과 버전 비교로 먼저 요청한 한 명만 성공한다 | 관리자·배정 담당자가 타인에게 배정하는 연산은 없다. 자기 배정만 가능하다 |
| 동의 부여·변경 | `POST /api/support/ticket` `{action:"issue", key, permissions}` · 고객 | 살아 있는 상태(`waiting`·`assigned`·`active`)와 정확히 4개의 불리언 필드. `allowMouseKeyboard`는 `allowViewScreen` 없이 참일 수 없다 | `permissions` 교체, 8자리 지원 코드 재발급(5분 유효), `version` 증가. `active`였다면 `assigned`로 내려가 재시작이 필요하다 | 고객만 수행한다. 별도 철회 API는 없고 전체 거짓 `issue`가 동의 철회를 겸하지만 코드를 회전시킨다. 활성 호스트 세션의 실행 범위가 실제로 바뀌는 것은 아니다 |
| 시작 | `start` · 현재 소유자 | `assigned`, 소유자 일치, `version` 일치, 유효한 8자리 코드, `allowViewScreen=true` | `active`, `version` 증가 | 호스트 시작 확인·호스트 명령·세션 ID 부여가 없다. 티켓 상태만 바뀐다 |
| 인계 | `handoff` · 현재 소유자 | `assigned`·`active`, 소유자 일치, `version` 일치, 대상이 됨 | 새 소유자에게 `assigned`, 지원 코드·동의를 지우고 `version` 증가 | 이전 소유자는 응답에서 바로 고객 정보·코드·동의를 잃는다. 새 소유자는 다음 목록/조회부터 본다. 호스트 측 진행 중 세션 종료·새 세션 시작은 별도가 아니다 |
| 취소 | 고객 `cancel(key)` | 살아 있는 상태. 이미 `cancelled`면 같은 티켓 반환, `closed`·`expired`면 409 | `cancelled`, 동의·코드 삭제, `terminal_at` 기록, `version` 증가 | 호스트 반영·세션 중지 없음. 고객 화면은 요청 접수만 확인한다 |
| 종료 | `close` · 현재 소유자 | `assigned`·`active`, 소유자 일치, `version` 일치 | `closed`, 동의·코드 삭제, `terminal_at` 기록, `version` 증가 | 티켓 종료와 독립적인 호스트 종료 확인·중지 영수증이 없다 |
| 만료 | 저장소 유지보수 | 티켓 `expires_at <= now` | 살아 있는 상태를 `expired`로 바꾸고 동의·코드 삭제, `version` 증가 | 다음 고객·직원 요청 때 지연 실행된다. 백그라운드 타이머가 없다 |
| 철회·오프보딩 | 별도 티켓 연산 없음 | 지원 코드·동의를 지우는 경로는 `issue` 재발급, 인계, 취소, 종료, 만료뿐 | 오프보딩 시 활성 티켓을 자동 종료·인계하거나 동의를 지우는 서버 동작은 없다 | 퇴사·배정 축소와 진행 중 지원의 실제 종료를 대조할 계약이 없다 |

### 동의·품질·프라이버시

- **동의는 티켓 단위 기록**이다. 고객이 `issue`로 갱신해야 하며 직원은 직접 바꿀 수 없다. `start`는 화면 보기 동의만 검사한다. 서버가 실제 원격 입력·파일·클립보드를 집행하거나 호스트 권한을 부여하지 않는다.
- **인계 직후 정보 제거**는 서버의 `staffView`가 소유자 일치 여부로 필드를 결정하도록 구현되어 있다. 인계 응답은 요청자(이전 소유자) 기준으로 코드·동의·이름·메모를 숨긴다. 클라이언트도 응답 티켓으로 기존 행을 교체한다.
- **품질 텔레메트리**는 `action:"quality"`로 현재 소유자만, `active` 상태·버전 일치·`allowViewScreen=true`일 때 조회한다. 외부 신뢰 모니터가 원자적으로 교체하는 `RETE_SUPPORT_QUALITY_FILE` 스냅샷이 필요하며, 관측 시각이 15초 미만으로 신선하고 티켓·버전·소유자·사이트가 정확히 맞아야 한다. 대상 값과 관측 값을 분리한다. 파일 미설정·불일치·만료에서는 `{sample:null}` 또는 오류를 반환하며 측정값을 합성하지 않는다.
- **고객 화면**: `CustomerView.tsx`는 티켓 상태·남은 시간·동의 라벨만 렌더링하고 티켓 ID와 8자리 지원 코드를 표시하지 않는다. 다만 코드는 직원 소유자 화면에만 표시되므로, 고객과 코드를 주고받아 대조하는 흐름은 구현되어 있지 않다.
- **권한 없는 직원의 403 처리**: 지원 사이트에 배정되지 않은 구성원도 `capabilities`는 `enabled:true`를 받지만 `list`는 403이다. 기준선 `SupportTickets.tsx`는 401·403을 모두 접근 상실로 보고 세션 재조회를 호출한다. "지원 기능 권한 없음"과 "세션 만료"가 구분되지 않는다. 신규 `#/console/support`에서도 같은 구분이 유지되는지는 미검증이다.

### 호스트 세션·감사 공백

- 티켓 저장소 스키마는 `support_tickets`, `support_invitations`, `support_members`뿐이다. 모든 전이의 행위자·시각·전후 상태를 남기는 감사 테이블이나 이벤트 로그가 없다. 인계·시작·종료의 서버 응답과 감사 결과를 대조할 수 없다.
- `support-consent.mjs`, `support-termination`, `support-assignment`, `support-queue`, `support-preview.mjs`의 동의·증명·종료·호스트 영수증은 **합성 전용**이다. 별도 합성 SQLite 세션 행을 사용하며 실서버 기본 `startServer`의 티켓 경로에 연결되지 않는다. `/api/management/support-list`·`/api/management/support-stop`도 `registry.supportPreview`가 주입될 때만 열리는 미리보기 경로다.
- 따라서 "동의 요청 접수", "티켓 상태 변경", "호스트 실제 반영", "세션 종료 확인"은 서로 다른 계층이며, 현재 실서버에서 확인 가능한 것은 앞의 두 개까지다. ORG-13의 철회·실제 호스트 반영과 ORG-14의 독립적 호스트 시작·종료·감사는 완료로 계산하면 안 된다.
- 티켓 종료는 24시간 뒤 다음 유지보수에서 정리되고, 살아 있는 티켓은 500건, 전체 티켓은 2000건 한도다. 접수 시 같은 키 재전송은 멱등하다. 직원 전이는 `version` 불일치 시 409이며 자동 재시도는 없다. 고객의 `issue` 재전송은 지원 코드를 회전하고 `version`을 올리며 `active` 상태를 `assigned`로 되돌린다. 이미 `cancelled`인 티켓에 대한 고객 `cancel` 재요청은 성공(같은 티켓 반환)한다. 서버는 고객에게 지원 코드를 자동 노출하지 않는다.

### 대기열 화면과의 차이

기준선 `SupportTickets.tsx`는 실서버 `list` 응답을 받아 진행 중/지난 기록 두 묶음과 건수만 표시한다. 이중 플래그 신규 UI의 `#/console/support`는 같은 `list` 응답을 사용하면서 `waiting`·`assigned`·`active`·`cancelled`·`closed`·`expired` 6개 상태 필터와 전체 보기를 제공하고, 시작 전 소유자 여부·화면 보기 동의(`allowViewScreen`)·유효한 8자리 지원 코드를 확인한다. 다만 필터·건수·사전 확인은 클라이언트 계산이며, 서버의 상태별 건수/필터·페이지 커서 API, 전용 대기열 백엔드 라우트, 소유자 외 배정·관리자 재배정은 여전히 없다. `invite`는 구현되어 있지만 고객이 초대 코드를 입력하는 UI는 고객 앱의 접수 본문에 `agentCode=""`로 고정되어 있다. 신규 `#/console/support`의 실서버 종단간 검수는 미검증이다.

## 실시간 모니터링과 협업 룸

### 모니터링 API

| API | 권한·데이터 | 동작 | 공백 |
| --- | --- | --- | --- |
| `GET /api/management/incident-deliveries` | 관리자만(`role=admin`, `permissions.organization=true`, 유효한 사이트 범위). `X-Rete-Scope-Revision` 필수. `RETE_INCIDENT_DB`의 SQLite를 읽기 전용으로 연다 | 조직·허용 사이트의 최근 장애 최대 50건과 각 장애의 전달 시도 `{route,attempt,at,status}`를 반환한다. 환경변수 미설정·파일 없음은 404 | 조회 전용이며 확인·종료·재시도 연산이 없다. 상태 변경·감사 없음. 조회자에게는 노출되지 않는다 |
| `GET /api/management/software-live` | 관리자만. `X-Rete-Scope-Revision` 필수. `RETE_SOFTWARE_POLICY` JSON을 요청마다 읽는다 | 허용 사이트의 현재 설치본별 상태(`reported`·`stale`·`unreported`·`suspended`)와 제품 패치 판정(`approved`·`update-required`·`unknown`)을 반환한다. 정책 미설정·불량·조직 불일치는 404다 | 실서버는 mTLS 보고 `POST /api/management/software-reports`로 저장된 표본만 사용하며 수집기를 제공하지 않는다. 24시간 초과는 `stale`이다 |

`Monitoring.tsx`(기준선 및 신규 `#/console/monitoring`)는 `permissions.organization=true`일 때만 마운트되고 두 GET을 호출해 수동 새로고침한다. 404는 "미지원"으로 숨기고, 401·403은 거부, 409는 범위 만료로 표시한다. 서버 푸시(SSE·WebSocket)가 아니라 요청 시점 조회다. 조회자는 모니터링 패널 자체가 보이지 않는다. 신규 라우트의 실서버 종단간 검수는 미검증이다.

### 협업 룸 API

- **실서버**: `POST /api/management/rooms` 하나가 `action`으로 `list`, `create`, `invite`, `join`, `chat`, `leave`, `end`, `permission`, `remove`, `request-control`, `cancel-control`, `grant-control`, `deny-control`, `reclaim-control`, `point`를 처리한다.
- 인증된 구성원 중 세션 범위에 `RETE_ROOM_SITE`가 포함된 사람만 쓸 수 있다. 환경변수 미설정 시 모든 룸 동작이 403이다. 동일 `Origin`, JSON 본문(최상위 키 1~4개), `X-Rete-Scope-Revision` 일치를 요구한다.
- 방은 생성한 관리자만 만들 수 있고, 생성자가 호스트다. 호스트만 초대·권한 변경·제거·종료·제어 요청 승인·거부·회수할 수 있다. 초대는 5분 유효 1회용이고, 참여한 구성원은 기본적으로 채팅할 수 없으며 호스트가 채팅 권한을 줘야 한다. 방은 1시간 뒤 만료되고 최대 16명·전체 100개·방당 메시지 100개다.
- 제어 요청·승인은 **룸 보드의 발언/포인터 제어**다. `point`는 현재 제어자만 보낼 수 있지만 이는 기기 화면·입력·파일 제어 권한이 아니다. 호스트가 나가면 방이 삭제되고, 구성원이 나가면 미사용 초대가 모두 폐기된다.
- **공백**: 방·초대·메시지·제어 상태는 프로세스 메모리에만 있어 재기동 시 사라진다. 감사 로그·영속 저장·사이트 교차 룸·비인증 게스트가 없다. 실제 `join`은 인증된 조직 구성원만 가능하므로 "게스트 초대"는 계정 없는 외부인 참여가 아니다. `LiveRooms.tsx`(기준선 및 신규 `#/console/rooms`)는 3초 폴링으로 상태를 갱신하며, 호스트가 아닌 조회자도 사이트 배정이 있으면 참여할 수 있다. 신규 라우트의 실서버 종단간 검수는 미검증이다.
- `room-guest.test.mjs`, `room-control.test.mjs`, `room-approval.test.mjs` 등의 게스트·승인·제어 모델은 별도 합성 모듈이며 실서버 `/api/management/rooms`에 연결되지 않는다.

## ORG-15 · 검수·회귀 관점의 판정 경계

### 실제 증거로 볼 수 있는 범위

| 영역 | 확인된 소스·테스트 | 검수 시 추가로 필요한 것 |
| --- | --- | --- |
| 세션·역할·범위 | `integration/management/registry.mjs`, `server.mjs` `authorizedMember`, `integration/management/auth.test.mjs`·`server.test.mjs`의 범위·권한 거부 사례 | 실제 지원 사이트 배정·미배정 구성원의 401/403 구분, 재기동 뒤 이전 탭의 403 처리, 직원 상세 권한 계약 |
| 3역할 업무 | `organization-workspace-duties.test.mjs`, `organization-workspace-authority.test.mjs`, `client/tests/management/organization-workspace-duties.test.ts` — 모두 합성 전용 | **실서버** `admin`/`viewer`에서 위임 관리자·사내직원 역할을 증명할 API와 허용·거부 시나리오. 없으면 기능 통과에서 제외 |
| 지원 티켓 | `integration/management/server/ticket-store.test.mjs`의 상태·버전·동의·인계·만료 단위 검증, `ticket-routes.mjs`·`ticket-quality.mjs` 구현 | `/api/support/ticket`·`/api/management/support-tickets`의 실제 HTTPS 라우트 통합 검사(현재 저장소에서 해당 경로를 호출하는 통합 테스트는 확인되지 않음), 두 고객·두 상담원 동시 요청, 재시작·만료·재사용 경쟁, 감사 |
| 지원 호스트 세션 | `support-consent.test.mjs`, `support-termination*.test.mjs`, `support-assignment*.test.mjs`, `support-channel*.test.mjs` — 합성 `createSyntheticSupport`·합성 큐 | 실서버 티켓 상태와 독립 호스트 시작·종료·영수증의 연결, 종료 요청 뒤 호스트 정리 확인 |
| 모니터링 | `server/incident-live.test.mjs`, `software-live.test.mjs`, `client/tests/management/incident-recovery-proof.test.ts` | 비관리자 403, 기능 미설정 404와 실제 0건의 구분, 보고 도구·사고 저장소의 실제 연결 |
| 협업 룸 | `live-rooms.test.mjs`의 사이트 범위·호스트·초대·권한·제어 검증 | 재기동·권한 변경·감사·비인증 게스트 계약. `room-timeline*`, `room-guest`, `room-control`은 합성 모듈 |
| UI·빌드·라우트 | `client/tests/management/consoleRedesign.test.ts`의 두 플래그 조합 빌드 검사, `ConsoleRoot.tsx`의 `#/console/support`·`#/console/rooms`·`#/console/monitoring`·`#/console/teams` 라우트 매핑 | 신규 UI 라우트별 실서버 종단간 검사, 5너비 × ko/en × light/dark × 관리자/직원 성공·실패 스크린샷, 키보드·터치·확대·포커스, 재시작 후 세션·철회 권한 회귀, `TeamDirectory`의 실서버 팀 API |

### 완료로 계산하지 말아야 할 항목

1. 실서버에 없는 위임 관리자·사내직원 역할, 팀별 업무 범위, 실시간 역할 회수.
2. 지원 티켓 전이의 감사 로그, 관리자 재배정, 전용 대기열 백엔드 라우트·서버 상태별 건수/필터. 신규 UI의 `#/console/support` 라우트와 클라이언트 6상태 필터·소유자/동의/코드 사전 확인은 존재하지만 서버 필터·집계·강제의 증거가 아니다.
3. 고객 동의·지원 코드와 호스트 실제 실행의 연결, 독립적 호스트 시작·종료 확인, 오프보딩 시 진행 중 지원 종료.
4. 지원 티켓과 별개인 합성 지원 세션·채널·품질 모듈의 통과 결과.
5. 영속 룸, 룸 감사, 비인증 게스트, 푸시형 모니터링, 관리자 외 모니터링 접근.
6. `supportPreview`·역할 회수·팀·스코프 기기 픽스처의 `/synthetic/...` 결과.
7. `ConsoleRoot.tsx` 신규 UI 라우트의 실서버 종단간 검수와 `TeamDirectory`의 실서버 팀 API. 라우트·화면 표시는 UI 증거일 뿐 팀·권한·모니터링·룸의 서버 증거를 대체하지 않는다.

### 주요 증거 파일

- 서버 라우팅·활성 조건: `integration/management/server.mjs`, `integration/management/server/ticket-routes.mjs`, `integration/management/server/support-preview.mjs`
- 티켓·권한·모니터링·룸: `integration/management/server/ticket-store.mjs`, `integration/management/server/ticket-quality.mjs`, `integration/management/server/incident-live.mjs`, `integration/management/registry.mjs`, `integration/management/registry/software-live.mjs`, `integration/management/registry/live-rooms.mjs`
- 운영 계약 문서: `integration/management/README.md`, `integration/management/live-ui-contracts.md`, `integration/management/support-ui-contract.md`, `integration/management/support-assignment.md`, `integration/management/support-termination.md`, `integration/management/organization-role-withdrawal.md`
- 콘솔 클라이언트: `client/management/workspace/duties.ts`, `client/src/components/management/console/ConsoleRoot.tsx`, `client/src/components/management/workspace/LiveOrganizationWorkspace.tsx`, `client/src/components/management/workspace/SupportTickets.tsx`, `client/src/components/management/workspace/LiveTicketQuality.tsx`, `client/src/components/management/workspace/Monitoring.tsx`, `client/src/components/LiveRooms.tsx`, `client/src/customer/CustomerView.tsx`, `client/src/lib/supportTicket.ts`
- 테스트: `integration/management/server/ticket-store.test.mjs`, `integration/management/server/incident-live.test.mjs`, `integration/management/software-live.test.mjs`, `integration/management/live-rooms.test.mjs`, `integration/management/organization-workspace-duties.test.mjs`, `integration/management/organization-workspace-authority.test.mjs`, `client/tests/management/consoleRedesign.test.ts`
