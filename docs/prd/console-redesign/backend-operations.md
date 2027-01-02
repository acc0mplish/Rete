# 2단계 운영 백엔드 연계 지도 (ORG-06–11)

- 기준: `main` `35ce5526`. 관리 서버는 `integration/management/server.mjs`의 `/api/management`, 관리 콘솔은 `client/management/*`, 공용 컴포넌트는 `client/src/components/management/*`다.
- 이 문서는 읽기 전용 분석이다. **관리 API**는 `server.mjs`에 실제 마운트된 경로만 뜻한다. 다음은 별도 계층이므로 관리 API 완료로 계산하지 않는다.
  - 합성 작업 공간: `integration/management/organization/workspace/https-server.mjs`의 `/synthetic/organization/*`
  - 고립된 로컬 정책 어댑터: `integration/management/registry/policy-issued-http.mjs`의 `/local/policy-issued`
  - 데스크톱·웹 앱 빌드 기능: 모듈 레지스트리, 앱 잠금, OTP, 관리형 품질

## 공통 권한과 세션 경계

- `/api/management/me`의 역할은 `admin`과 `viewer`뿐이다. `permissions.clients`는 모든 구성원에게 `true`, `permissions.organization`은 관리자에게만 `true`다(`integration/management/registry.mjs:399-407, 534-577`).
- 범위 요청은 `X-Rete-Scope-Revision`이 현재 값과 정확히 일치해야 한다. 관리자 전용 경로는 `authorizedMember(..., true)`로 `permissions.organization`까지 검사하며 실패 시 `401`/`403`이다(`integration/management/server/trust-rollout-route.mjs:7-17`).
- 쓰기 `POST`는 대부분 동일 `Origin`을 요구하고, 일부는 본문 전후에 권한과 세션을 다시 확인한다. 클라이언트에서 메뉴를 숨기는 것만으로 권한을 대체할 수 없다.
- 아래 기능 중 `syntheticDeviceAudits`, 정책 신선도 의존성, `RETE_TEAM_DIRECTORY=1`, `RETE_INCIDENT_DB`는 선택·환경 조건이다. 조건이 없으면 해당 API·표시가 비활성이거나 `404`/미표시다.

## 요약

| ID | 영역 | 관리 API 범위 | 판정 |
| --- | --- | --- | --- |
| ORG-06 | 그룹과 정책 | 정책 미리보기·충돌·출처·그룹 집계·정책 비교 읽기 | 부분 지원. 실제 발행·배포·롤백 경로 없음 |
| ORG-07 | 구성원과 위임 | 구성원 범위 조회, 팀 주소록 공유, 주소록 디렉터리, 그룹 배정 | 부분 지원. 구성원·역할·위임 변경 API 없음 |
| ORG-08 | 모듈과 설정 | 기기 보고 기반 모듈 상태 읽기만 존재 | 대부분 미지원. 관리 설정 API 없음 |
| ORG-09 | 감사·분석 | 합성 기기 감사 조회·내보내기, 신뢰 교체·중계 장애·서비스 조회 집계 | 부분 지원. 통합 감사·동시 세션·부서 상태·릴레이 지연 없음 |
| ORG-10 | 원격 CLI | 관리 API 없음. 앱의 `terminal`·`automation.cli` 모듈만 존재 | 미지원 |
| ORG-11 | OTP·승인·웹훅 | OIDC 관리자 MFA, 내 로그인 종료, 중계 알림 확인·담당 지정, 장애 통지 이력 읽기 | 부분 지원. OTP·금고·승인 큐·웹훅 설정 없음 |

## ORG-06 · 그룹과 정책 관리

| 확인 항목 | 실제 경로·근거 | 화면 연계 | 권한·제한 / 공백 |
| --- | --- | --- | --- |
| 정책 초안 미리보기 | `POST /api/management/policy-preview`, 선택 헤더 `X-Rete-Policy-Observation: 1`(`server.mjs:583-597`; `registry/policy-preview.mjs:38-65`) | `PolicyPreviewPanel.tsx` → `PolicyPreviewResults.tsx`·`PolicyRuleSources.tsx`. `ManagementShell.tsx:1337-1346`에서 관리자 선택 기기에 표시 | 관리자 전용. 읽기 전용이며 선택 기기 최대 100대. 규칙 충돌과 결정 출처를 표시하지만 초안을 저장하지 않고 배포하지 않는다. 성공 조회마다 로컬 `policy_preview_audit` 기록(`registry.mjs:705-719`, `README.md:11-13`) |
| 그룹 정책 집계·정책 비교 | `GET /api/management/group-health?policy=1[&breakdown=1]`, `GET /api/management/clients?policyReport=...`, `GET /api/management/clients/:id` + `X-Rete-Policy-Observation`/`X-Rete-Policy-History`(`server.mjs:100-105, 451-456`; `registry/page.mjs:172-224`; `registry.mjs:628-701`) | `GroupHealth.tsx`(하위 `GroupPolicySummary.tsx`), `PolicyEvidencePanel.tsx`·`PolicyFreshness.tsx`, `PolicyHistory.tsx`; `GroupVersionReview.tsx`는 `ManagementHome.tsx:461-465`. `ManagementShell.tsx:811-817` | `GROUP_READS`와 정책 필터·헤더는 관리자 전용이다. `policyReport`·정책 헤더 요청은 viewer에게 `403`(`registry/page.mjs:178-179`, `registry.mjs:634-636`). 관측 누락·수집 장애는 미확인/미보고로 남는다. 정책 신선도 사이드카는 `dependencies.policyFreshness`와 `readIssued` 원천이 제공되고 관리자 상세 조건을 만족할 때만 추가된다(`server/policy-freshness-route.mjs:35-80`) |
| 그룹 변경 영향 | `POST /api/management/group-impact`, 선택 헤더 `X-Rete-Team-Book-Impact: 1`; `POST /api/management/assignments`(`server.mjs:598-615`; `registry/assignments.mjs:175-205`) | `GroupImpact.tsx`, `AssignmentEditor.tsx`; 그룹 변경 영향은 자산·정책·보고 감시 접근의 변경 전후 건수를 기본으로 계산하고, 선택 헤더가 있으면 팀 주소록 공유 해제 예상 건수를 추가한다 | 관리자 전용, 동일 사업장·`editVersion` 일치 필요. 영향 조회는 읽기 전용이며 감사만 기록한다. 실제 그룹 이동은 `assignments`가 수행한다 |
| 발행·배포·롤백 | 관리 서버 라우트 없음. 별도 로컬 어댑터 `/local/policy-issued`(`registry/policy-issued-http.mjs:5-64`, `policy-issued.md:3-47`)에 요청·독립 승인·발행·전달·확인 및 `restoreFrom`이 있다 | 관리 콘솔 연계 없음 | `server.mjs`에 마운트되지 않았고 합성 권한(`synthetic-organization-policy`)·프로세스 로컬 흐름에 한정된다. 따라서 “충돌 시 배포 차단”, 버전 배포·롤백의 감사·실패 시 이전 버전 유지·대상 그룹별 활성 정책은 현재 관리 API로 검증할 수 없다. 미리보기의 예상값은 실제 정책 집행·배포 완료가 아니다 |

## ORG-07 · 조직 구성원과 위임 범위

| 확인 항목 | 실제 경로·근거 | 화면 연계 | 권한·제한 / 공백 |
| --- | --- | --- | --- |
| 구성원 범위 조회 | `GET /api/management/member-scopes`(`server.mjs:388-397`; `registry/member-scopes.mjs`; `README.md:734-794`) | `MemberScopes.tsx`; `ManagementShell.tsx:804-810`에서 구성원 범위와 팀 주소록 감사에 연결 | 관리자 전용·읽기 전용. 페이지당 최대 20건, 성공 조회마다 로컬 `member_scope_read_audit` 기록. 팀·역할·사업장·기기 지정 조회는 가능하지만 권한을 변경하지 않는다 |
| 팀 주소록(임시 기기 공유) | `GET/POST /api/management/team-book`; `GET /api/management/team-book-audit`(`server.mjs:371-387, 426-431`; `registry/team-book.mjs:140-210`; `README.md:1048-1098`) | `TeamBook.tsx`, `TeamBookSearch.tsx`, `TeamBookAudit.tsx`, `GrantAuditPair.tsx`; 기기 목록·상세에서 연결(`ManagementShell.tsx:1300-1306, 1380-1383`) | `memberTeams` 설정 시 관리자는 전체 조회·공유/회수, 팀 구성원은 자신의 팀 공유만 조회한다. 공유는 1시간, 팀·기기당 1건, 최대 100건. `POST`는 관리자·동일 Origin·최신 `revision`이 필요하고 `409 stale-team-book`이면 재조회 후 재요청한다. 주소록 복원은 팀 접근 권한을 자동 복원하지 않는다 |
| 팀 디렉터리 | `GET/POST /api/management/team-directory`; `RETE_TEAM_DIRECTORY=1` 필요(`server.mjs:398-425`; `registry/team-directory.mjs:4-53`; `TeamDirectory.tsx:6, 441-490`) | `LiveOrganizationWorkspace.tsx:283`에서 `permissions.organization`이 있을 때만 `TeamDirectory.tsx` 표시 | 관리자 전용, 정확한 `X-Rete-Scope-Revision` 필요. `POST`는 동일 Origin·현재 세션 차수와 삭제/복원 명령만 허용한다. 이는 **주소록 디렉터리 항목**의 삭제·복원이며 조직 구성원·팀 소속·역할 변경이 아니다 |
| 그룹 배정 | `POST /api/management/assignments`(`server.mjs:598-615`; `registry/assignments.mjs:175-205`) | `AssignmentEditor.tsx`, `GroupImpact.tsx` | 관리자 전용. 별칭·그룹·담당자·태그를 변경하며 `operationId`와 `editVersion`으로 충돌을 검사한다. 구성원 역할이나 위임 범위 변경과는 별개다 |
| 구성원·역할·위임 변경 | 관리 서버 라우트 없음. 합성 작업 공간에만 `/synthetic/organization/teams`·`/roles`·`/report-control`·`/vault-policy`·`/duties`(`organization/workspace/https-server.mjs:51-72`) | `TeamPanel.tsx`, `RoleControls.tsx`, `OrganizationAccess.tsx`는 합성 `OrganizationWorkspace.tsx`·`WorkspacePanels.tsx`에서만 조합된다. 프로덕션 빌드는 `RoleControls`를 빈 컴포넌트로 치환한다(`client/management/build.mjs:37-46`) | `/me`의 역할은 `admin`/`viewer`뿐이며(`client/management/workspace/duties.ts:3-29`) 구성원 설정은 시작 설정 `config.members` 기반이다. 구성원 초대·비활성·역할 변경·위임 범위 부여/해제 API가 없다. “위임 관리자”와 “사내직원”의 서버 권한 계약, 위임 축소 시 즉시 세션 회수, 담당 기기 단위 상세 제한은 아직 없다. viewer 상세는 허용 사업장 전체 기준이며 배정 기기 단위가 아니다(`registry.mjs:628-642`) |

## ORG-08 · 모듈 카탈로그와 관리자 설정

| 확인 항목 | 실제 경로·근거 | 화면 연계 | 권한·제한 / 공백 |
| --- | --- | --- | --- |
| 모듈 레지스트리 | 관리 API 없음. `client/src/generated/moduleRegistry.ts`(61개 모듈, 빌드 시 고정), `client/src/modules/ui-registry.ts:1-79`, `client/src/components/ModuleCatalogView.tsx:1-46`의 “공식 레지스트리” | 앱의 모듈 관리 화면. 화면 스스로 “레지스트리 기본값(실시간 상태 아님)”이라고 표시한다 | 읽기 전용 카탈로그이며 조직 강제·사용자 토글 API가 아니다. 관리 콘솔에서 연결된 모듈 카탈로그 화면이 없다. 기기 보고 기반 기능 상태는 `/clients?feature=...`·상세 `profile`/`capabilities`로 일부 보이나, 이는 보고된 관측이지 조직 설정이 아니다(`registry/page.mjs`의 feature 필터, `PolicyFeatures.tsx`) |
| 관리자 설정·테마 | `server.mjs`에 `/settings` 계열 라우트 없음. `/me`는 `syncedAt`·`scopeRevision`만 반환(`registry.mjs:534-577`). 테마는 `prefers-color-scheme`을 따라 `data-rete-theme`만 설정(`client/management/main.tsx:264-279`) | `ManagementShell.tsx`의 언어 전환, 공통 셸의 테마 표시 | 6종 테마 프리셋·저장/초기화, 관리자 설정 화면, 설정 변경 감사, 릴레이·동기화 설정 API가 없다. `syncedAt`은 표시용 읽기 값이다 |
| 보안·앱 잠금·OTP | 관리 API 없음. `client/src/lib/appLockBuild.ts`, `client/src/lib/otpBuild.ts`; 빌드 환경 변수 `RETE_APP_LOCK_MODULE`·`RETE_OTP_MODULE`(`README.md:1179-1220`) | 데스크톱 앱의 빌드·로컬 정책 | macOS `full`/`controller` 빌드 시 결정되는 로컬 기능이다. 관리 콘솔의 설정 항목·조직 강제·감사와 분리되어 있으며, 문서상 실제 키체인 연동·OTP 등록/표시·전송도 미완이다 |
| 릴레이·관리형 품질 | 관리 API 없음. `client/src/lib/managed-quality.ts`, 빌드 환경 변수 `RETE_MANAGED_QUALITY`(`README.md:1222-1233`) | 앱 연결 시작 시 적용 | 빌드·재배포로만 변경된다. 서버가 조직 설정을 저장하거나 감사하는 경로가 없다 |

## ORG-09 · 감사 로그와 리소스 분석

| 확인 항목 | 실제 경로·근거 | 화면 연계 | 권한·제한 / 공백 |
| --- | --- | --- | --- |
| 감사 조회·내보내기 | `POST /api/management/audit-preview`와 `/audit-export`(`server/audit-queries.mjs:5-53`; `server.mjs:292-293`; `audit-export.md:21-49`) | `AuditExportPanel.tsx`; `ManagementShell.tsx:1376-1379`의 기기 상세에서만 표시 | `syntheticDeviceAudits`가 켜지고 `auditQueries`가 있을 때만 라우트가 동작한다(`registry.mjs:363-365, 547`). 관리자 전용, 세션 리비전 결속, 동일 Origin, 미리보기 5분, 조회 창 최대 30일·최대 100행. UI는 항상 최근 24시간 조회(`lastDayAuditQuery`)를 보내고 행 검색·이벤트 범주 필터는 클라이언트에서 처리하며, 필터는 화면에만 적용되고 JSON 내보내기에는 승인된 미리보기 전체가 포함된다(`auditPreview.ts:40-52`, `AuditRowSearch.tsx`, `auditRecordFilter.ts`, `AuditExportPanel.tsx:155-158`). 내보내기는 현재 권한·대상·원본을 다시 확인하고 커밋된 영수증 없이는 payload를 반환하지 않는다 |
| 버전·신뢰 교체 | `GET /api/management/trust-rollout`(`server.mjs:296-298`; `trust-rollout-route.mjs`; `README.md:1304-1330`); `GET /api/management/group-health`의 버전 목표 집계 | `TrustRollout.tsx`(OrganizationView), `GroupHealth.tsx`·`GroupVersionReview.tsx` | 관리자·조직 권한 전용. 상태별 집계(target·previous·unexpected·unreported·stale·suspended·outage)는 보고·결속·수집 장애 기준이며 실제 키 교체 완료·폐기 완료를 뜻하지 않는다. 별도의 전사 “버전 컴플라이언스” 집계 API는 없다 |
| 중계·장애 분석 | `GET /api/management/relay-alerts`, `/relay-incidents`, `/relay-notices`, `/relay-owners`(`server/relay-alerts-route.mjs:6-25`; `relay-notices-route.mjs`; `relay-owners-route.mjs`); `GET /api/management/incident-deliveries`(`server.mjs:347-358`; `server/incident-live.mjs`) | `ServiceOperations`(`RelayAlerts.tsx:94-120`)가 관리자에게 `RelayAlerts`·`RelayIncidents`·`RelayNotices`·`RelayOwners` 표시. `Monitoring.tsx`가 `/incident-deliveries`를 읽어 `IncidentDelivery.tsx`로 표시 | 모두 관리자·조직 권한 전용. `relay-alerts`는 최근 5분 수신 실패 보고 집계이며 **릴레이 지연(latency) 수치가 아니다**. `/incident-deliveries`는 `RETE_INCIDENT_DB`가 있을 때만 읽기 전용으로 진행 중 장애의 통지 시도(기본/예비 경로·결과)를 보여준다. 통합 감사 화면·그룹 단위 감사·시간/기기/그룹/이벤트 서버 필터는 없다 |
| 기타 운영 집계 | `GET /api/management/service-audit-summary`(서비스 조회 감사 최근 24시간, 사업장·작업·결과 필터), `POST /api/management/rooms`(협업 룸 목록·초대·채팅) | `ServiceAuditSummary.tsx`, `LiveRooms.tsx` | 서비스 조회 감사는 관리자 전용이다. 협업 룸은 소속 구성원이 조회·참여할 수 있고 생성은 관리자만 가능하다(`registry/live-rooms.mjs:212-260`). 서비스 조회 감사는 서비스 API 조회 이력만 집계한다. **그룹 동시 세션**과 **부서 상태**를 집계하는 라우트는 없다. `memberTeams`는 설정된 분류 라벨일 뿐 실시간 부서 상태 소스가 아니다 |
| 데이터 없음·지연 처리 | 감사는 합성 기기 감사 활성화 여부, 중계 알림은 최근 5분 보고, 신뢰 교체는 미보고·지연·수집 장애를 별도 상태로 둔다 | 각 컴포넌트가 오류·미확인 상태를 표시 | 0과 “근거 없음/지연/미확인”을 섞지 않는다. 감사 원본·중앙 수집·장기 보관은 범위 밖이며, 로컬 SQLite 기록과 합성 수집에 한정된다 |

## ORG-10 · 관리자 원격 CLI 작업 공간

| 확인 항목 | 실제 경로·근거 | 화면 연계 | 권한·제한 / 공백 |
| --- | --- | --- | --- |
| 원격 CLI 세션·호스트 트리 | 관리 API 라우트 없음. `server.mjs`의 `/api/management` 목록에 CLI 세션·분할·브로드캐스트 경로가 없다 | 관리 콘솔에 원격 CLI 작업 공간 컴포넌트가 없다 | 승인 호스트 트리·검색, 1/2/4분할, 세션 복귀, 입력 포커스, 브로드캐스트, 대상별 감사, 권한 회수 시 세션 종료는 모두 서버 계약이 없다 |
| 기존 앱 기능 | `client/src/generated/moduleRegistry.ts`의 `terminal`(2326행 이하)과 `automation.cli`(3844행 이하, local·optional·기본 비활성). 정책 미리보기는 `terminal` 모듈의 초안·보고 비교를 지원한다(`server.mjs:583-597`; `PolicyPreviewPanel.tsx:78`) | 앱 모듈·정책 미리보기 | 이는 데스크톱/웹 앱의 터미널·자동화 모듈과 정책 관측이다. 관리 세션 로그아웃·권한 회수는 콘솔 세션에만 적용되고 원격 제어·CLI 세션을 종료하지 않는다(`README.md:713`). 정책 “허용” 예상값도 실제 CLI 실행·승인 호스트 접근을 증명하지 않는다 |

## ORG-11 · 관리자 OTP·원격 승인과 웹훅·알림

| 확인 항목 | 실제 경로·근거 | 화면 연계 | 권한·제한 / 공백 |
| --- | --- | --- | --- |
| 관리자 인증·OTP | OIDC 로그인만 존재. 설정 `requireAdminMfa`가 켜지면 관리자 로그인 시 OIDC `amr`에 `mfa`가 있어야 한다(`auth.mjs:50-62, 128-131, 284-288`). 세션은 30분(`auth.mjs:15-16, 298-307`) | `LoginView.tsx`, `MyLogins.tsx`; `GET/POST /api/management/my-logins`(`server.mjs:330-346`) | 관리자 전용 OTP 등록·코드 검증·재인증 단계나 개인 금고용 별도 인증은 없다. `my-logins`는 현재 콘솔 프로세스의 다른 로그인 조회·일괄 종료만 수행하며 원격 제어·CLI 세션은 대상이 아니다. 앱의 `RETE_OTP_MODULE`은 빌드 시 로컬 기능이며 관리 콘솔 인증과 별개다 |
| 개인 금고 | 관리 API 없음. 합성 작업 공간 `POST /synthetic/organization/vault-policy`(`organization/workspace/vault-policy-wire.mjs:3`; `vault-policy-http.mjs:21-88`)만 1Password/Bitwarden 지원 정책 토글을 저장한다 | `VaultPolicyPanel.tsx`는 `WorkspacePanels.tsx:51-53`의 합성 작업 공간에서만 표시되고 `LiveOrganizationWorkspace.tsx`에는 마운트되지 않는다 | 조직의 보관함 정책 불리언 값이며 개인 금고·비밀 저장·OTP 시드·코드 표시가 아니다. 관리자 duty의 합성 세션과 디렉터리 신선도에만 결속된다 |
| 원격 승인 큐 | 일반 승인 큐 API 없음. 기존 직접 명령: `GET/POST /api/management/enrollment-reviews/:id`(사전 승인/철회), `GET/POST /api/management/enrollment-hold`(신규 등록 정지/재개), `POST /api/management/report-controls/:id`(보고 제어)(`server.mjs:106-112, 504-514, 471-503`; `README.md:828-842`) | `EnrollmentReviewPanel.tsx`, `EnrollmentHold.tsx`, `ReportControlPanel.tsx` | 이들은 관리자가 대상·리비전을 확인해 직접 실행하는 명령이다. 역할 기반 승인자 큐, 승인 만료·철회·재승인, 독립 승인 대기 목록은 없다. 정책 발행의 독립 승인은 `/local/policy-issued`의 고립 어댑터에만 있고, 역할 회수는 합성 작업 공간 `/synthetic/organization/roles`에만 있다 |
| 웹훅·알림 | `GET/POST /api/management/relay-notices`(목록·상세·관리자별 확인), `GET/POST /api/management/relay-owners`(담당 조회·지정·해제), `GET /api/management/incident-deliveries`(읽기 전용) | `RelayNotices.tsx`, `RelayOwners.tsx`, `IncidentDelivery.tsx`; `ServiceOperations`는 관리자에게만 렌더링 | 중계 장애 묶음의 확인·담당 지정과 장애 통지 시도 이력만 제공한다. 웹훅 엔드포인트 추가·삭제, 이벤트 마스크 선택, 테스트 전송, 알림 미리보기, 비밀 저장·마스킹 응답 API가 없다. `IncidentDelivery`의 기본/예비 경로 결과는 읽기 전용이며 `RETE_INCIDENT_DB`가 없으면 `404`다. 비밀 원문을 반환하는 API가 없으므로 마스킹은 현재 범위 밖이다 |

## UI 연결 시 지켜야 할 경계

- `ORG-06`은 미리보기·집계를 “배포 성공”으로, `ORG-07`은 합성 `TeamPanel`/`RoleControls`를 프로덕션 위임 관리로, `ORG-09`는 최근 5분 중계 실패 집계를 릴레이 지연으로, `ORG-10`은 앱 `terminal` 모듈을 관리자 원격 CLI로, `ORG-11`은 합성 보관함 정책 토글을 개인 금고나 OTP로 표시하면 안 된다.
- 라우트가 없거나 `/me` 지원 플래그·필수 의존성이 없을 때는 가짜 데이터나 성공 상태를 만들지 말고 비활성·거부·미확인으로 표시한다.
- 관리자 권한은 서버가 검사한다. 401/403/503 응답과 늦은 응답을 성공으로 바꾸지 않고, 이전 세션·이전 범위의 결과를 새 세션에 재사용하지 않는다.
