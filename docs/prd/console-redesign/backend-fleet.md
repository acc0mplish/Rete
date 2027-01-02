# 관리 콘솔 1단계 백엔드 매핑 · ORG-01~05

기준: `main` `35ce5526`, `docs/prd/console-redesign/01-shell.md`.
이 문서는 구현이 아니라 소스 대조 기록이다. 관리 서버의 실제 브라우저 라우트는 `integration/management/server.mjs`의 `/api/management` 아래에 선언된 것과 그 위임 모듈만 대상으로 한다. 계약은 `client/management/inventory.ts`와 `client/src/components/management/contracts.ts`를 기준으로 한다.

- **있음**: 라우트와 인벤토리 계약이 모두 존재한다.
- **선택/조건**: 관리자(조직 권한) 전용, 옵션 헤더, 설정·보고 근거가 있을 때만 유효하다.
- **없음**: 위 관리 서버 라우트·인벤토리 계약에 선언이 없다. 다른 제품 표면(데스크톱 앱, `web/` 서비스 등)에 구현이 없다는 뜻은 아니다.

## 공통 게이트

- **경로·요청**: 브라우저 API는 `/api/management`(`server.mjs:34`). 같은 오리진 쿠키 세션과 `X-Rete-Scope-Revision`을 쓴다. 보고 제어·벌크 점검·배정·감시 등 쓰기 라우트는 `Origin` 정확 일치와 JSON `Content-Type`을 요구한다(`server.mjs:504-514, 555-582`; `trust-rollout-route.mjs:7-17`).
- **인증/세션**: `GET /auth/login`, `GET /auth/callback`, `POST /auth/logout`(`server.mjs:118-122, 645-655`; `auth.mjs:338-359`). 세션은 HTTPS 쿠키 기반이며 `GET /api/management/me`가 `X-Rete-Session-Revision`과 `X-Rete-Session-Remaining-Ms`를 반환한다(`server.mjs:689-698`; `auth.mjs:190-200`). 클라이언트는 유효한 세션 revision과 남은 시간이 확인될 때만 세션을 확정한다(`inventory.ts:1051-1070`).
- **권한 판정**: `auth.member(req)` 없음 → 401 `unauthenticated`. 조직 구성원이 아니면 403 `no-membership`(`registry.mjs:393-406`). `permissions.clients`는 항상 true, `permissions.organization`은 관리자만 true(`registry.mjs:544`). 일반 브라우저 조회도 `scopeRevision` 헤더가 현재 값과 다르면 403 `forbidden`(`server.mjs:686-702`). 관리자 전용 라우트는 `permissions.organization`이 없으면 403(`trust-rollout-route.mjs:7-17`).
- **스코프 리비전**: 조직·구성원 ID·역할·허용 사이트로 해시한다(`registry.mjs:401-404`). 사이트 밖 기기는 404 `not-found`로 숨긴다(`registry.mjs:408-412, 641`).
- **브라우저가 아닌 보고 수집**: `POST /api/management/reports`와 보고 명령은 mTLS 클라이언트 인증서 경로이며 브라우저 라우트에서 거부된다(`server.mjs:291, 709-737`).

## ORG-01 · 진입점과 공통 셸

| 상태 | 매핑 | 소스 |
| --- | --- | --- |
| 있음 | OIDC 로그인·콜백·로그아웃과 단일 세션. `/me`는 `organization`, `principal{id,label,role}`, `permissions{clients,organization}`, `scopeRevision`, `scope{sites,groups,os}`, `syncedAt`와 선택적 기능 플래그를 반환한다. | `server.mjs:645-698`; `auth.mjs:283-336`; `inventory.ts:746, 1051-1081`; `contracts.ts:108-137` |
| 있음 | 로그아웃은 세션 revision을 보내면 그 세션만 제거하며 204, 불일치면 409다. 만료·무효 세션은 `/me` 401 또는 남은 시간 0으로 판정된다. | `auth.mjs:117-132, 320-336`; `inventory.ts:1071-1081`; `server.mjs:689-698` |
| 있음 | 기기 목록·상세(`/clients`, `/clients/:id`)은 로그인한 구성원의 사이트 스코프와 `scopeRevision`으로 제한된다. 역할별 탐색의 API 허용·거부는 위 공통 게이트와 각 라우트의 `admin` 인자가 결정한다. | `server.mjs:680-705`; `registry/page.mjs:172-180`; `registry.mjs:628-640` |
| 선택/조건 | 장애·소프트웨어·협업 룸 관련 조회: `GET /api/management/relay-alerts`, `/relay-incidents`, `/software-live`, `/incident-deliveries`는 관리자(조직 권한) 전용이다. `POST /api/management/rooms`는 구성원 스코프를 쓰는 협업 룸 초대·채팅용이며 원격 기기 제어 라우트가 아니다. | `server.mjs:305-329, 347-370`; `server/relay-alerts-route.mjs:6-24`; `registry/live-rooms.mjs:73-95` |
| 없음 | 알림 읽음, 언어·테마 전환, 즉시 잠금을 위한 관리 서버 라우트나 인벤토리 메서드는 없다. 관리 서버의 알림 관련 조회는 위 relay/incident류 별도 라우트뿐이다. | `inventory.ts:1578-1736`; `server.mjs` 라우트 선언 |
| 없음 | 세션 "갱신" 전용 라우트는 없다. 재로그인은 `/auth/login` 콜백으로 새 세션을 만들고, `/me` 재조회가 남은 시간·revision을 다시 확인한다. | `auth.mjs:206-233, 283-314`; `inventory.ts:1051-1070` |

## ORG-02 · 역할별 탐색과 도구막대

| 상태 | 매핑 | 소스 |
| --- | --- | --- |
| 있음 | 역할·조직·사이트·그룹·OS 선택지는 `/me`의 `principal.role`, `permissions`, `scope`에 있다. 현재 위치·직접 URL의 API 허용 여부는 서버의 스코프/권한 검사와 일치해야 한다. | `contracts.ts:102-137`; `registry.mjs:534-577` |
| 있음 | 장치 빠른 검색에 쓸 수 있는 실제 조회는 `GET /api/management/clients?q=...`이며 `scopeRevision`, 사이트 스코프, 커서, 최대 100개 제한을 따른다. 전용 검색 라우트는 없다. | `server.mjs:699-705`; `registry/page.mjs:61-115, 139-170`; `inventory.ts:1003-1025` |
| 선택/조건 | 메뉴·기능 플래그는 `/me`의 `organization`, `permissions`, `bulkPreflightSupported`, `batchWatchSupported`, `reportWatchAuditSupported`, `assetBatchSupported` 등으로 구분한다. 플래그 없는 기능은 계약상 호출하지 않는 것이 안전하다. | `registry.mjs:546-567`; `contracts.ts:108-137` |
| 없음 | 프로필 편집, 알림 읽음, 즉시 잠금의 서버 API는 인벤토리에 없다. 프로필 표시는 `/me`의 `principal`로 제한된다. | `inventory.ts:1578-1736`; `contracts.ts:132` |

## ORG-03 · 장치 표와 그리드·조치 필터

| 상태 | 매핑 | 소스 |
| --- | --- | --- |
| 있음 | `GET /api/management/clients`가 `ClientQuery`를 받아 `ClientPage`를 반환한다. 지원 필터는 `q`, `site`, `group`, `os`, `status`, `reportMode`, `versionSource`, `versionState`, `feature`, `featureStatus`, `policyReport`, `desktopChange`, `preflightChange`, `certificateState`, `assignmentGap`, 정렬 `name|lastReportAt|version`, 방향, `cursor`, `limit`이다. | `registry/page.mjs:12-16, 61-115`; `contracts.ts:768-845`; `inventory.ts:1003-1025` |
| 있음 | `ClientPage`는 `asOf`, `selectionCursor`, `scopeRevision`, `collection`, `siteDiagnostics`, `counts`(`normal`·`delayed`·`long-unreported`·`never-reported`·`pending`), `planned`, `total`, `items`, `nextCursor`와 필터별 집계(`reportModeCounts`, `receiptCounts`, `versionCounts`, `versionSourceCounts`, `featureCounts`)를 반환한다. `selectionCursor`는 `certificateState`·`preflightChange`·`comparePolicy`에만, `featureCounts`는 `query.feature`에만, `versionCounts`는 `hasVersionTargets`에만 해당한다. 실제 0건과 수집 장애·판정 보류는 `collection`·`siteDiagnostics`·`pending`·`counts`를 함께 봐야 구분된다. | `registry/page.mjs:305-358`; `contracts.ts:43-46, 814-845`; `registry/bulk-preflight.mjs:5-15, 38-53` |
| 있음 | 행 필드는 기본 `id`, `name`, `site`, `os`, `version`, `lastReportAt`, `reportState`, 선택적 `versionTarget`, `reportSuspended`이며 `alias`, `group`, `owner`, `tags`는 범위 내 조회자에게도 투영되고 `editVersion`만 관리자에게 투영된다. | `registry.mjs:261-274, 426-433`; `registry/assignments.mjs:141-151`; `contracts.ts:138-159` |
| 선택/조건 | `policyReport`, `assignmentGap`, `desktopChange`, `certificateState`, `preflightChange`는 관리자만 조회 가능하다. 비관리자가 하나라도 지정하면 403이다. `versionState`는 목표 버전 설정이 없는 서버에서 400이다. | `registry/page.mjs:96-100, 177-179`; `contracts.ts:38-41, 768-788` |
| 선택/조건 | 커서는 쿼리·`scopeRevision`·`asOf` 스냅샷에 바인딩되고 수명은 5분이다. 필터를 바꾸면 이전 커서를 쓰지 않아야 하며, 서버는 400 `cursor-expired`로 거절한다. 응답에 새 커서가 없으면 마지막 페이지다. | `registry/page.mjs:17-18, 145-170, 328-329`; `inventory.ts:87-92, 288-292` |
| 선택/조건 | 정책 불일치·권한 필요·기능 미포함은 `featureCounts`와 `policyReport`(관리자) 보고 근거로 구분한다. 버전 미달은 `versionTarget.state=below`와 `versionCounts`로 구분한다. 목록 응답 자체에는 "업데이트 실패" 전용 필드나 필터가 없다. | `registry/page.mjs:274-304`; `contracts.ts:7-14, 47-54` |
| 없음 | 서버가 빈 목록을 0으로 표시하는 것과 수집 장애를 별도 오류로 바꿔 주지는 않는다. 장애·판정 보류 구분은 응답의 `collection`, `siteDiagnostics`, `counts.pending`을 사용해야 하며, 클라이언트가 0건을 정상으로 단정하면 안 된다. | `registry/page.mjs:305-318`; `registry/bulk-preflight.mjs:5-15` |

## ORG-04 · 선택 기기 상세와 변경 이력

`GET /api/management/clients/:id`는 `X-Rete-Scope-Revision`을 요구하고, 상세 응답은 `{scopeRevision, device}`다(`server.mjs:683, 703`; `inventory.ts:1026-1049`). 요청 헤더로 `X-Rete-Policy-Observation`, `X-Rete-Policy-History`, `X-Rete-Desktop-History`, `X-Rete-Report-Certificate`, `X-Rete-Preflight-History`, `X-Rete-Field-Return`, `X-Rete-First-Receipt`를 보낼 수 있다(`inventory.ts:94-115`; `policy-freshness-route.mjs:5-8`).

| 상태 | 매핑 | 소스 |
| --- | --- | --- |
| 있음 | 기본 행 필드: `id`, `name`, `site`, `os`, `version`, `lastReportAt`, `reportState`, 선택적 `versionTarget`·`reportSuspended`. 배정 정보(`alias`·`group`·`owner`·`tags`)는 범위 내 조회자에게도 투영되고 `editVersion`만 관리자에게 투영된다. 최근 보고는 `recentReports`(현재 바인딩, 최신 순, 최대 20건)로 제공된다. | `registry.mjs:261-274, 644-698`; `registry/reports.mjs:7, 241-290`; `contracts.ts:691-729` |
| 있음 | 보고 상태·수집 장애·보고 정지는 `reportState`, `reportSuspended`, `collectionOutage`, `reportRecovery`(관리자, 정상 상태에서만)로 구분한다. 미확인·판정 보류를 `normal`로 합치지 않는다. | `registry.mjs:643-649, 686-687`; `contracts.ts:43-46, 691-710` |
| 있음 | `history`는 배정 변경 이력(`alias`·`group`·`owner`·`tags`)이며 관리자만 관찰값을 받는다. 보고 제어 이력은 `reportControl.events`(최근 20건, 관리자)로 제공된다. 보고 자체의 이력은 `recentReports`다. | `registry/assignments.mjs:162-172`; `registry/report-control.mjs:41-44, 59-66`; `registry.mjs:681, 693-697` |
| 있음 | 상세의 `preflight`는 현재 보고에 포함된 마지막 설치 전 점검이다(`PlatformPreflight`: `arch`, `requiredMiB`, `space`, 플랫폼별 `install/service/tray/session`, macOS `screen/input`, Linux `session/capturePath/capture/input`, `receivedAt`). 보고 근거가 없으면 필드가 없다. | `registry.mjs:653, 686`; `contracts.ts:369-386`; `PlatformChecks.tsx:218-287` |
| 선택/조건 | 선택 헤더는 모두 관리자(조직 권한) 전용이다. 비관리자가 옵션 헤더를 보내면 403이다. `policyHistory`는 `policy` 헤더가 함께 있어야 한다. `policyFreshness`는 관리자·조직 권한·정책 관찰 헤더·유효한 세션 revision이 모두 있을 때만 추가된다. | `policy-freshness-route.mjs:35-80`; `registry.mjs:633-636`; `inventory.ts:84-92` |
| 선택/조건 | 변경·증거 이력: `desktopHistory`·`preflightHistory`·`policyHistory`·`fieldReturn`·`firstReceipt`·`reportCertificate`는 관리자 옵션 헤더로만 조회한다. `featureHistory`는 관리자에게만 `reports.recent`에서 생성된다. `policyReport`·`desktopChange`·`preflightChange`·`certificateState`도 관리자 목록 필터다. | `registry.mjs:633-636, 663-692`; `registry/reports.mjs:241-290`; `registry/page.mjs:177-179` |
| 선택/조건 | 보고 제어는 `POST /api/management/report-controls/:id`의 `suspend|resume`뿐이다. 본문은 `{action, revision}`이고 성공 응답은 `ReportControl`(`id`, `generation`, `suspended`, `revision`, 최근 이벤트)이다. 같은 상태이거나 revision이 다르면 409 `stale-control`, 비관리자 403, 스코프 밖 404다. 이 제어는 관리 보고 수락만 바꾸며 원격 접속·네트워크를 차단하지 않는다. | `server.mjs:504-514`; `server/http.mjs:261-274`; `registry.mjs:756-778`; `registry/report-control.mjs:69-124`; `ReportControlPanel.tsx:50` |
| 없음 | `lastError`는 계약에 있으나 서버 상세는 항상 `{kind:"missing", reason:"not-collected", observedAt:null}`를 반환한다. 따라서 실제 장애 원인·조치 안내를 이 필드에서 얻을 수 없다. 화면의 안내는 `reportState`, `versionTarget`, 기능·정책·preflight 보고를 조합해 파생해야 한다. | `registry.mjs:649, 680`; `contracts.ts:718`; `device-guidance.ts:89-145` |
| 없음 | 디스크 사용량 게이지를 위한 여유/사용/전체 바이트 필드가 없다. `PlatformPreflight`의 `space`(enough/insufficient/unknown)와 `requiredMiB`만 있다. 숫자형 디스크 게이기를 만들려면 별도 필드가 필요하다. | `contracts.ts:369-386`; `PlatformChecks.tsx:278-284` |
| 없음 | 연결 경로·응답 지연·RTT를 기기 상세 계약에 담는 필드가 없다. `DeviceRow`/`DeviceRecord`에 지연·경로 필드가 없고, `integration/management/connection-readiness.mjs`는 루프백 합성 측정 도구이지 관리 HTTP 라우트가 아니다. | `contracts.ts:138-159, 691-729`; `connection-readiness.mjs:121-133` |
| 없음 | 페어링·인증 상태는 부분적으로만 있다. `enrollment.events`(등록·이동·교체·은퇴·재활성·기준선)와 `reportCertificate`(수신·만료 시각)는 관리자에게 제공되며, 인증 비밀·키 원문 필드는 계약에 없다. 인증서 필터 `certificateState`는 관리자 목록 전용이다. 별도 등록 심사·증명 조회는 `/enrollment-reviews/:id`, `/enrollment-proofs/:id` 관리자 라우트다. | `registry.mjs:693-697`; `contracts.ts:678-689, 691-729`; `server.mjs:106-112, 471-502`; `inventory.ts:442-525` |
| 없음 | 데스크톱·가상 화면·창 공유·CLI·E2E 파일 전송·프라이버시·OTP 필수 권한을 개별 변경하는 관리 API는 없다. `terminal`, `clipboard.text-image`, `core.host`는 기능 상태 보고와 정책 미리보기 대상일 뿐이며, 관리 서버 상세 라우트는 위 `suspend|resume` 외의 원격 제어를 노출하지 않는다. | `contracts.ts:7-14, 1163-1197`; `inventory.ts:653-680`; `server.mjs:504-514` |
| 없음 | 관리 서버 브라우저 라우트에는 기기 변경 이력을 하나로 합친 감사 조회가 없다. `history`(배정), `reportControl.events`, `recentReports`를 각각 봐야 한다. 감사 내보내기는 별도 `POST /api/management/audit-preview`, `/audit-export`(관리자·세션 revision 확인)다. | `registry/assignments.mjs:162-172`; `registry.mjs:681, 693-697`; `server/audit-queries.mjs:5-53` |

## ORG-05 · 일괄 사전 점검과 원격 연결 진입

### 있음: 대상 선택과 일괄 사전 점검

- **대상 선택의 서버 근거**: `editVersion`은 관리자 목록·상세에만 투영된다(`registry/assignments.mjs:141-151`; `contracts.ts:142`). `scopeRevision`은 구성원 스코프, `editVersion`은 기기 배정의 세대로 서로 별개다. 선택 행이 바뀌면 클라이언트 선택만 무효화되고 두 revision이 함께 무효가 되지는 않는다. 스코프·세션 변경 시 선택을 버린다. 서버는 스코프 밖 404, 범위 revision 불일치 403, `editVersion` 불일치 409로 거절한다(`registry/bulk-preflight.mjs:82-91`; `server.mjs:699-702`).
- **벌크 사전 점검**: `POST /api/management/preflight-preview` (`server.mjs:555-582`; `inventory.ts:577-617`). 본문은 `{targets:[{id, editVersion}]}`만 허용하며 대상은 1~120개, ID 중복 불가, `editVersion`은 64자리 16진수다(`server/http.mjs:218-239`; `registry/bulk-preflight.mjs:24-36`). 관리자 전용이다.
- **응답**: `{scopeRevision, asOf, items:[{id, generation, os, status, preflight, versionEvidence?}]}`. `status`는 `suspended|outage|never|stale|missing|insufficient|unknown|enough`이며, `preflight`는 보고 근거가 있을 때만 채워진다(`registry/bulk-preflight.mjs:38-53, 76-103`; `contracts.ts:1199-1233`). 선택 헤더 `X-Rete-Version-Evidence: 1`을 보내면 `versionEvidence`가 추가된다(`server.mjs:560-574`; `inventory.ts:588-590`).
- **경계**: 이 라우트는 이름 그대로 미리보기이며, 결과를 저장·실행·감사하지 않는다. 개별 기기 실패를 배열로 반환하지 않고, 대상 존재·스코프·`editVersion` 오류는 요청 단위 404/409다. 재시도·집계·감사 결과를 서버에서 만들지 않는다(`registry/bulk-preflight.mjs:76-103`).

### 있음: 개별 보고 확인과 일괄 재시도

| 상태 | 매핑 | 소스 |
| --- | --- | --- |
| 있음 | 개별 보고 확인: `GET|POST /api/management/report-watches/:id`. POST는 `{action:"start"|"cancel", operationId, revision}`이며, 성공 시 `ReportWatchView`(시계열 상태 `waiting|received|cancelled|expired|interrupted`, `canCancel`, 최대 15분)를 반환한다. 이는 다음 보고를 기다리는 감시이지 기기에 사전 점검을 즉시 실행하는 명령이 아니다. | `server.mjs:106-112, 471-502`; `registry/report-watch.mjs:8, 150-155, 223-243`; `contracts.ts:523-549`; `inventory.ts:526-576` |
| 있음 | `report-watch-audit/:id`는 기기별 감시 감사 페이지를 20건·5분 커서로 반환한다(`operationId`, `state` 필터). 관리자만 조회한다. | `server.mjs:457-463`; `registry/report-watch-audit.mjs:4-7, 72-117`; `inventory.ts:834-845` |
| 있음 | 일괄 감시: `POST /api/management/report-watch-batches` 최대 100개 대상(`operationId`, `editVersion`), `GET /report-watch-batches/:operationId`(성공·대기 상태), `POST /report-watch-batches/:operationId/retries`(부모 스냅샷 확인 후 선택 대상 재감시), `GET /batch-device`, `GET /report-watch-history`(20건 페이지). 모두 관리자 전용이며, 조회·재시도는 생성자 본인 작업만 허용한다. | `server.mjs:96-97, 243-283, 432-445`; `registry/batch-watch.mjs:24-36, 99-103, 111-130, 210-272`; `registry/batch-retry.mjs:106-137`; `registry/batch-history.mjs:41-44, 60-113` |
| 있음 | 일괄 감시의 기기별 상태는 `BatchWatchItem.state`의 `waiting|received|cancelled|expired|interrupted|suspended|busy`로 구분한다. `GET /batch-device`는 대상별 `status`, `lastReportAt`, `lastSequence`를 반환하고 조회 감사를 남긴다. 응답 누락은 `received`가 아니므로 성공으로 합치면 안 된다. | `contracts.ts:570-620`; `registry/batch-device.mjs:45-93`; `server.mjs:440-445` |
| 선택/조건 | 일괄 재시도는 부모 작업의 최근 조회 감사와 120초 이내 `asOf` 스냅샷, 만료·중단·취소 상태와 대상 `generation/watchId`가 일치해야 한다. 일치하지 않으면 409 `stale-watch-batch`이며, 재시도는 새 감시를 만들 뿐 사전 점검을 다시 실행하지 않는다. | `registry/batch-retry.mjs:106-137`; `contracts.ts:556-568` |
| 없음 | 벌크 사전 점검의 "기기별 실패·재시도·감사"를 제공하는 전용 결과/재시도/감사 라우트가 없다. 개별 감시 감사(`report-watch-audit/:id`)와 배치 감시의 내부 쓰기 감사(`report_watch_batch_audit`, `report_watch_device_audit`)는 별개이며, 배치 단위 감사 조회 GET 라우트는 없다. | `registry/bulk-preflight.mjs:76-103`; `registry/batch-watch.mjs:59-66, 171-179`; `registry/batch-device.mjs:22-32, 86` |

### 원격 연결 인계

| 상태 | 매핑 | 소스 |
| --- | --- | --- |
| 있음 | 앱·웹 데스크톱·원격 CLI 진입 전에 쓸 수 있는 관리 API 근거는 세션(`/me`), 기기 상세(`/clients/:id`), 선택 `editVersion`, 일부 응답의 `generation`이다. `generation`은 관리자 상세의 `reportControl.generation`·`enrollment.generation`, `BulkPreflightItem.generation`, 배치 감시·자산 조회 응답에만 있다. | `registry.mjs:693-697`; `contracts.ts:390-400, 691-729, 1215-1222, 1544-1576`; `server.mjs:634-643, 659-662` |
| 선택/조건 | 사전 확인에 쓸 수 있는 보고 근거: preflight의 `screen/input`, `capture/input`, `session`, `service`, `tray`, `space`, 기능 상태, 정책 상태, 보고서 인증서 시각. 이는 "마지막 보고"이며 현재 연결 가능성을 보증하지 않는다. | `contracts.ts:369-386, 678-689`; `PlatformChecks.tsx:231-275` |
| 없음 | 원격 연결 시작, 동의 조회, 대상·현재 권한·세션·세대 재확인, 지원 중단·철회·만료 시 연결 차단을 담당하는 `/api/management` 라우트나 `Inventory` 메서드가 없다. 협업 룸 `POST /api/management/rooms`도 원격 데스크톱/CLI 인계를 반환하지 않는다. | `server.mjs` 라우트 선언; `inventory.ts:1578-1736`; `registry/live-rooms.mjs:73-95` |
| 없음 | 원격 OTP, 가상 화면, 창 공유, CLI, E2E 파일 전송, 프라이버시 화면의 변경·재확인 API가 없다. `auth.mjs`의 `adminMfaRequired`는 관리자 OIDC 로그인 MFA이며 원격 연결 OTP가 아니다. | `auth.mjs:128, 284-288`; `inventory.ts:1578-1736` |
| 없음 | 비관리자 상세 계약에는 `generation`이 노출되지 않는다. 따라서 현장 담당자(viewer)가 관리 API만으로 원격 진입 직전 세대를 재확인할 수 있는 경로가 없다. | `contracts.ts:691-729`; `registry.mjs:693-697` |

## 검증 포인트

소스 대조상 다음 조건을 테스트로 고정해야 한다. 이번 문서 작업에서는 테스트를 실행하지 않았다.

1. 세션: 쿠키 없음 401, 구성원 아님 403 `no-membership`, 잘못된 `X-Rete-Scope-Revision` 403, `/me` revision·잔여 시간 확인, 로그아웃 204/409(`server.mjs:686-698`; `auth.mjs:320-336`).
2. 목록: 관리자 전용 필터를 viewer가 쓰면 403, 필터 변경 뒤 이전 커서 400 `cursor-expired`, 스코프 밖 기기 상세 404(`registry/page.mjs:177-179`; `registry.mjs:641`).
3. 상세: viewer가 옵션 헤더를 보내면 403, `lastError`가 항상 `missing`인지, `recentReports` 상한 20, 관리자 이력 필드의 존재 여부(`policy-freshness-route.mjs:41`; `registry.mjs:634-636, 680`; `registry/reports.mjs:7`).
4. 보고 제어: viewer 403, 같은 상태·stale revision 409 `stale-control`, 성공 시 `suspended`와 revision·이벤트 일치(`registry/report-control.mjs:73-122`).
5. 벌크 사전 점검: 121개·중복·잘못된 `editVersion` 400, 비관리자 403, 스코프 밖 404, `editVersion` 불일치 409 `stale-preflight-preview`, 응답 항목 순서·수·`scopeRevision` 일치(`registry/bulk-preflight.mjs:24-36, 82-103`).
6. 보고 감시: 비관리자 403, 정지 중 시작·대기 중 중복 409, 15분 만료, 배치 100개 초과 400, 재시도 스냅샷 불일치 409, 감사 페이지 상한 20(`registry/report-watch.mjs:8, 150-155, 223-243`; `registry/batch-watch.mjs:24-36`; `registry/report-watch-audit.mjs:4-7`).

기존 테스트 참고(실행하지 않음): `integration/management/report-control.test.mjs`, `integration/management/bulk-preflight.test.mjs`, `integration/management/report-watch-audit.test.mjs`, `integration/management/batch-watch.test.mjs`, `integration/management/batch-retry.test.mjs`, `integration/management/batch-history.test.mjs`, `integration/management/server.test.mjs`, `integration/management/tests/acceptance/preflight.py`, `bulk_preflight.py`, `fleet.py`, `selection.py`, `client/management/inventory.test.ts`, `client/management/bulkPreflight.test.ts`, `client/management/reportWatch.test.ts`.
