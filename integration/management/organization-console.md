# 조직 콘솔 검토 계약과 한계 (PRD-677~682, PRD-693)

## 범위와 기준

이 문서는 `docs/prd/PRD-677-operations.md`부터 `docs/prd/PRD-682-operations.md`까지의 조직 디렉터리, 관리자 복구, 역할 분리, 예약 작업, 등록부 결합, KLIC 검토 화면을 개발자와 운영자가 확인하기 위한 합성 계약이다. 소스는 `integration/management/organization/` 아래의 ESM 순수 Node 26 모듈이고 추가 의존성은 없다. PRD-693은 로컬 OIDC 로그인부터 실제 웹 파서와 KLIC 조직 보기까지 연결한다. 이 문서 자체는 실행 결과나 운영 상태를 뜻하지 않는다.

설치에는 합성 조직 하나만 둔다. 모든 입력은 호출자가 명시적으로 주입한 신뢰된 서버 컨텍스트와 고정 자료다. 검증 범위는 합성 자료와 로컬 요청이다. 기존 `createRegistry`와 `createAuth`의 신원 형식 `{id, issuer, subject, label, role:'admin'|'viewer', sites:string[]}`은 신뢰된 어댑터가 디렉터리 주체와 세션으로 옮긴다. 요청 본문이나 토큰의 역할 주장으로 권한을 높이지 않는다.

디렉터리 주체는 다음 불변 형태를 가진다.

```text
{organizationId, id, issuer, subject, label, role:'admin'|'viewer',
 source:'oidc'|'ldap'|'local', enabled:boolean, permissions:string[],
 sites:string[], groups:string[], revision:string, syncedAt:number}
```

조직·주체 ID와 그룹 ID는 `isDeviceId`, 사업장 ID는 `isSiteId`로 검사한다. 발급자와 주체 문자열은 비어 있으면 안 된다. 시각은 UTC 밀리초 단위의 양의 안전한 정수다. 사이트와 그룹 범위는 리비전이 있는 명시 목록이고 와일드카드가 없다. 그룹 ID는 조직 안에서 유일하며 신뢰된 조회로 정확히 한 사업장에 대응한다. 결합 신원 키는 정확한 `issuer`와 `subject` 조합이며 표시 이름이나 이메일로 합치지 않는다. 그룹과 사이트 범위 둘 다에 대상이 있을 때만 권한이 성립한다. 스냅샷은 필요할 때 깊은 복사 후 동결한다. 실패는 `../registry/validation.mjs`의 `fail(status, code)` 또는 원문 비밀을 남기지 않는 일반 오류로 던지고 `can()`은 불리언만 반환한다.

인증된 행위자는 신뢰된 서버·세션 어댑터에서 얻은 현재 활성 주체와 검증된 `mfa:boolean`을 결합한다. 허용 권한은 정확히 `member.read`, `member.assign`, `member.edit`, `device.read`, `session.run`, `policy.release`, `request.approve`, `export`, `role.manage` 아홉 개다. `admin`은 민감한 검사마다 참인 MFA가 필요하다. `local`은 설치가 제어하는 대체 주체일 뿐 우회가 아니며 모든 명시 권한·사이트·그룹·활성 상태·MFA 조건을 그대로 요구한다. 테스트 클라이언트는 고정 콜백을 쓸 수 있고 외부에 노출되는 경로나 통제되지 않은 권한 상승은 계약에 포함하지 않는다.

## 디렉터리와 동기화 경계

외부 계정은 유효한 공급자 스냅샷으로 활성화된다. `local` 주체는 초기 설정의 `enabled`를 따른다. OIDC와 LDAP 동기화는 `organizationId`, `issuer`, `at`, 완전한 레코드 목록을 받는 전체 스냅샷이다. 조직 불일치, 알 수 없는 필드, 중복 신원·ID·레코드, 잘못된 권한·범위·시각은 `400 invalid-organization-directory`로 거부하고 기존 주체와 발급자 워터마크를 바꾸지 않는다. 발급자별 공급자와 `source`가 다르면 `403 organization-directory-provider-denied`다. LDAP는 신뢰된 `ldapMapping`이 있을 때만 허용하며 역할 이름은 명시 매핑을 통해서만 제한된 권한 집합에 대응한다. 매핑에 없는 역할이나 원시 역할 개수로 권한을 추정하지 않는다.

배치 시각 `at`은 현재 서버 시각보다 미래일 수 없고 5분을 넘지 않아야 하며 발급자별 이전 배치보다 커야 한다. 어기면 `409 organization-directory-sync-time`이다. 유효한 배치에서 빠진 계정이나 `active:false` 계정은 즉시 비활성화된다. 정적 설정에서 `enabled:false`인 LDAP 계정은 계속 비활성이다. 공급자 스냅샷에서 누락되거나 비활성화된 계정은 정적 설정이 활성이고 더 새로운 유효 스냅샷에 활성으로 포함되면 새 `revision`으로 복원된다. 활성 주체의 권한 목록이 바뀌어도 `revision`이 바뀐다. `syncedAt`은 배치 시각이다.

모든 출처(`local` 포함)에서 읽기 외 권한은 `0 <= now - syncedAt <= 300000`(ms)일 때만 유효하다. 읽기 권한 `member.read`와 `device.read`는 신선도 조건 없이 검사하되 관리자 MFA와 활성 상태는 유지한다. 관리자 검토 응답은 오래된 동기화 시각을 숨기지 않고 그대로 보고한다. 동기화 시각 검증은 외부 디렉터리나 운영 계정을 변경하지 않는다.

## 권한 역할 매트릭스

| 주체와 조건 | 허용 범위 | 비고 |
|---|---|---|
| `viewer`, 활성, MFA 선택 | 명시 권한에 있는 조회와 부여된 사이트·그룹 범위 | 쓰기 권한은 별도 명시 목록이 필요하다 |
| `admin`, 활성, `mfa:true` | 같은 범위와 검사 시 민감 작업 | MFA가 없거나 거짓이면 관리자 작업 거부 |
| `local` 주체 | 명시 권한과 범위를 모두 만족할 때만 | 활성·MFA·신선도 조건은 그대로 적용한다 |
| `oidc` 또는 `ldap` 주체 | 현재 동기화된 활성 주체의 권한과 범위 | 요청 본문 역할은 사용하지 않는다 |

| 권한 | 의미 |
|---|---|
| `member.read` | 디렉터리 구성원 검토와 요약 조회 |
| `member.assign` | 구성원 사이트·그룹 배정 확인 |
| `member.edit` | 구성원 정보 편집 확인 |
| `device.read` | 범위 안 기기 목록·검색·상세와 요약 조회 |
| `session.run` | 지원 세션 작업의 대상·행위자 검사 |
| `policy.release` | 정책 배포 작업의 대상·행위자 검사 |
| `request.approve` | 예약 작업 승인 |
| `export` | 기기 내보내기. `device.read`와 최신 동기화가 함께 필요하다 |
| `role.manage` | 관리자 복구 검토와 역할 관련 작업 |

등록부 접근은 디렉터리의 현재 역할을 검사한다. PRD-693 OIDC 연결은 설정과 디렉터리의 현재 역할 및 ID가 일치해야 세션을 허용한다. 등록부 조회 결과는 디렉터리 주체가 `admin`이고 검사한 범위 안일 때만 반환한다.

## 복구 검토

`createRecoveryReview`는 신뢰된 `directory`, `clock`, `authenticate`, `recordAudit` 콜백만 사용한다. 요청자의 `request(requesterRef, targetId, reason)`는 유효한 대상에 대해 10분(600000 ms)짜리 동결 티켓 `{organizationId, targetId, requestedAt, expiresAt}`을 만든다. 요청자는 활성 `admin`이면서 `role.manage`와 신선한 동기화를 갖고 대상의 사이트·그룹을 모두 포함해야 한다. 요청 자체는 권한을 부여하거나 기존 접근을 회수하지 않는다.

`approve(ticket, reviewerRef)`는 요청과 정확한 `issuer`·`subject` 쌍이 다른 독립 검토자를 요구한다. 검토자도 현재 활성 `admin`, `role.manage`, 참인 MFA, 충분한 범위를 만족해야 하며 요청자나 대상 본인이면 거부한다. 티켓은 한 번만 승인되고 만료·철회·세대 변경·세션 가장·콜백 재진입·시계 역행·감사 실패는 영수증 없이 `403 recovery-denied`로 끝난다. `cancel`은 요청자가 대기·승인된 검토를 취소한다.

`finish(approved)`는 감사 기록 전후에 검토자·요청자·대상의 활성 상태, MFA, 현재 범위, 명시 목록, 동기화, 대상 세대를 다시 확인한다. 감사 콜백이 `false`를 반환하거나 던지거나 비동기 결과를 내면 실패다. 성공 결과는 `{..., checkedAt, advisory:true}`인 한 번용 동결 영수증이며 참고용이다. 유일한 관리자는 복구 중에도 기존 접근을 유지하고 다른 사람을 관리자로 승격하지 않는다. `canRetireAdministrator(active, targetId, now)`는 신뢰된 양의 안전 정수 시각(ms)이 없거나 잘못되면 거부한다. 대상과 후임자 모두 5분 이내 동기화된 활성 `admin`이며 `role.manage`가 있어야 한다. 미래 동기화는 거부하며 같은 조직의 다른 관리자 한 명이 대상의 모든 사업장과 그룹을 관리할 수 있어야 한다. 대상의 사업장이나 그룹 목록이 비어 있으면 복구 검토와 관리자 교체를 모두 거부한다. 실제 인증 수단과 운영 계정은 바뀌지 않는다.

## 예약 작업과 실행 직전 재검사

`createOrganizationJobs`는 신뢰된 `resolveActor`, `resolveTarget`, `clock`, `execute`, `recordAudit` 콜백으로 동작한다. 작업 종류는 `session.run`, `policy.release`, `export`, `role.manage`뿐이고 요청은 `{organizationId, deviceId, action, dueAt}`이다. `dueAt`은 현재 시각 이상이며 5분(300000 ms)을 넘지 않아야 하고 어기면 `400 invalid_organization_job`이다. `schedule`은 요청자, 대상의 `id`·`organizationId`·`siteId`·`groupId`·`generation`, 생성 시각을 캡처하고 불투명한 동결 작업 핸들을 돌려준다. 다른 조직의 핸들이나 위조 핸들은 거부한다.

예약 내보내기는 예약 시 요청자에게, 승인 및 실행 감사 전후에는 요청자와 승인자 모두에게 같은 대상의 `export`와 `device.read`를 요구한다.

예약 시 요청자, 승인 시 양쪽 행위자, 실행 시 감사 전후 양쪽 행위자의 `sessionRevision`과 `scopeRevision`은 공백뿐인 값이나 와일드카드가 아닌 문자열이어야 한다. 근거가 없거나 유효하지 않으면 `403 organization_job_actor_denied`로 거부한다. 저장한 값은 공백을 제거하지 않고 그대로 비교한다.

`approve`는 별도의 승인자가 `request.approve`와 작업 권한을 갖고 요청자와 다른 `id` 및 다른 `issuer`·`subject` 조합일 때만 성공한다. 같은 인물의 다른 로그인도 같은 `issuer`·`subject`이므로 승인자가 될 수 없다. 중복 승인은 `409 organization_job_already_approved`, 자기 승인은 `403 organization_job_self_approval`이다.

`run`은 승인 후 `dueAt`에 도달해야 하고 실행 시점에 시계 역행, 5분 권한 수명, 대상의 조직·사업장·그룹·세대, 요청자와 승인자의 `revision`, `scopeRevision`, `sessionRevision`을 다시 확인한다. 조금이라도 달라지면 `409 organization_job_authority_changed`이며 실행하지 않는다. 작업은 점유 즉시 한 번용으로 소비되어 재진입·중복 실행을 막는다. 감사 콜백이 정확히 `true`를 반환하지 않으면 소비된 채 `503 organization_job_audit_failed`다. 감사 뒤에도 재검사한다. 예약과 실행은 호출자가 동기적으로 호출하며 자동 실행 타이머가 없다. `execute`는 동기 합성 콜백이다.

## PRD-693 로컬 OIDC 로그인

`createAuthenticatedOrganizationConsole`은 `requireAdminMfa: true`인 신뢰된 OIDC 설정으로 실제 `createAuth`를 호출한다. 합성 로컬 OIDC 공급자가 서명한 관리자 MFA 로그인을 처리한 뒤 세션 쿠키와 세션 리비전을 검토에 사용한다. 연결 모듈은 로그인 핸들러와 콘솔 객체를 반환한다. 운영 검토 엔드포인트와 자동 가입·권한 부여는 제공하지 않는다.

성공한 콜백에서 발급된 세션을 `createAuth`로 확인하고 세션 리비전에 당시 디렉터리 신원·역할·리비전·권한·사업장·그룹을 연결한다. 연결 표는 프로세스 메모리에 최대 4096건을 유지하며 원본 쿠키를 저장하지 않는다. 세션 만료 또는 연결 누락 시 접근을 거부한다. 처음 콘솔을 열기 전에 계정을 철회하고 복원해도 이전 쿠키는 사용할 수 없다. 관리자는 서명된 MFA 로그인을 새로 거쳐야 한다.

세션 확인 시 현재 설정 구성원과 현재 디렉터리 주체의 발급자·주체, ID, 역할을 대조하고 조직 및 OIDC 출처를 확인한다. 디렉터리 사업장은 신뢰된 설정에 있어야 하며 `viewer`는 설정 구성원에게 배정된 사업장으로 제한된다. 검토 범위는 현재 디렉터리의 명시적 권한·사업장·그룹을 따른다. 이 연결은 실시간 역할 변경 기능을 제공하지 않는다.

## 콘솔 검토 응답과 레지스트리 결합

`createOrganizationConsole`은 신뢰된 `directory`, `authenticate`, `registry`, `inventory`, `clock`을 받는다. `open(req)`은 `authenticate(req)`의 `issuer`, `subject`, `sessionRevision`, `mfa`를 검증한다. 관리자는 참인 MFA가 필요하다. 모든 세션 확인과 작업은 현재 디렉터리 주체를 다시 찾고 세션 도장을 비교한다. 인증·범위·디렉터리 변경 뒤에는 `401 organization-session-changed` 또는 `organization-session-invalid`로 거부한다.

`review(session)` 응답은 정확히 다음 필드만 가진 동결 JSON이다.

```text
{organizationId, principalId, scopeRevision, checkedAt, directorySyncedAt, rows}
```

`organizationId`와 `principalId`는 단순 유효 ID다. `scopeRevision`은 디렉터리 리비전이 아니라 신뢰된 `authenticate(req).sessionRevision`과 같은 비어 있지 않은 문자열이다. `checkedAt`은 양의 정수 밀리초이고 `directorySyncedAt`은 행위자를 포함해 보이는 범위에 적용되는 가장 오래된 동기화 시각이며 `checkedAt` 이하다. `rows`는 최대 200개의 동결 행이며 각 행은 `{id, label, role:'admin'|'viewer', siteCount, groupCount, permissions:string[]}`만 가진다. 발급자·주체·출처·리비전·주소·연락처·사용자 데이터·비밀은 응답에 넣지 않는다.

검토는 활성 `admin`, 참인 MFA, `member.read`를 요구한다. 같은 조직의 활성 주체 중 비어 있지 않은 사이트와 그룹 목록이 모두 행위자 범위에 포함되는 주체만 표시한다. 행의 권한 목록은 행위자가 가진 권한으로 걸러진다. 표시 후보가 200행을 초과하거나 후보에 중복 ID 또는 잘못된 주체가 있으면 렌더링 전에 `409 invalid-directory-snapshot`으로 거부한다. 서버는 행위자 가시 범위 밖의 전체 행을 나열하지 않는다.

`list`, `detail`, `exportRows`는 `device.read` 또는 `export`를 요구하고 `export`는 `device.read`와 5분 이내 동기화도 함께 요구한다. 신뢰된 `inventory` 조회로 기기의 현재 세대·사업장·그룹을 결속하고 그룹 ID가 정확히 한 사업장에 대응하는지 확인한다. 허용 범위 밖 기기와 없는 기기는 같은 `404 not-found`로 응답하고 건수·상세 오류·다른 사업장 식별자를 누설하지 않는다. 첫 조회 뒤 마지막 세션 검증 사이에 권한이나 결속이 바뀌면 이전 결과를 반환하지 않고 `403 forbidden` 또는 `409 organization-scope-changed`로 거부한다. 모든 경로는 읽기 전용이다.

## KLIC 검토 화면 상태

관리자 조직 화면의 검토 표시는 다음 상태를 서로 다른 문구와 상태 요소로 구분한다. 하나의 공통 오류로 합치지 않는다.

| 상태 | 판정 근거 | 표시 처리 |
|---|---|---|
| 범위 변경 | `scopeRevision` 불일치, `409 organization-scope-changed`, 권한이나 명시 범위 변경 | 새 범위로 다시 확인하기 전까지 기존 행을 숨긴다 |
| 인증 만료 | `401` 세션 만료·무효·변경, 관리자 MFA 근거 없음 | 재로그인 안내를 표시하고 기존 행을 숨긴다 |
| 동기화 지연 | `checkedAt - directorySyncedAt > 300000` | 오래된 동기화 시각을 별도로 표시하며 인증 만료와 구분한다 |
| 조직·세션 불일치 | 응답의 `organizationId`나 세션 신원이 현재 검토 기준과 다름 | 이전 행을 즉시 숨기고 새 조직·세션의 행을 섞지 않는다 |

화면은 접근 권한 매트릭스와 접근 제한 표시를 기존 조직 보기에 맞춘다. 계층은 기존 KLIC Original data·flat의 `Primitive → Brand → Semantic → Component` 순서를 따르며 기존 공개 디자인 기준 밖의 새 시각 체계를 만들지 않는다. 구성원 이름과 역할, 사업장·그룹 범위 수, 권한별 허용 여부, 동기화 상태만 표시하고 실행·승격·금고 연결 조작은 추가하지 않는다. 320px과 데스크톱 너비, 키보드 포커스·조작, 한글·영문 입력과 조합 중 Enter·Escape 표시를 별도로 확인해야 한다. 이 Node 계약 시험은 화면 배치와 실제 입력기 동작을 검증하지 않는다.

## 안전한 검증 계획

저장소 루트에서 아래 명령으로 이 범위만 검증한다. Node 26과 기존 클라이언트 의존성, Python Playwright, 설치된 Chrome을 사용한다. 브라우저 검사는 Vite로 테스트 자산을 메모리에 번들링한다. OIDC 검사는 OpenSSL로 합성 TLS 자료를 만들고 루프백에서 서명된 로그인을 처리한다.

```sh
node --test integration/management/organization-*.test.mjs integration/management/organization/*.test.mjs
python3 client/tests/browser/check_organization_access.py
python3 client/tests/browser/organization_access_transport.py
```

첫 브라우저 명령은 320px·1280px 한영 화면과 키보드 동작을 확인한다. 두 번째는 로그인·권한 회수·재로그인에서 얻은 합성 검토 응답을 실제 웹 파서와 KLIC 조직 보기에 전달하고, 이전 행 숨김과 교체 세션 표시를 확인한다. 전송 대상은 제한된 검토 JSON이며 인증서·토큰·계정 원문·그룹 목록·기기 상세는 포함하지 않는다. 실제 OS 입력기 조합은 별도 검증 대상이다.

## 한계

- 합성 조직 하나와 프로세스 메모리 자료만 다룬다. 디렉터리 동기화·작업·세션은 영속 저장이 없고 재시작 후 상태를 보장하지 않는다.
- 운영 OIDC·LDAP 연동, 가입·초대·자동 편성, 운영 API 경로, 실기기와 실사용자 데이터는 범위 밖이다.
- 5분 신선도는 주체의 마지막 동기화 시각을 기준으로 한 검사이며 외부 계정의 실시간 철회를 증명하지 않는다. 이미 표시된 사본은 다음 확인 전까지 남을 수 있다.
- LDAP 권한은 명시 매핑의 상한 안에서만 부여되며 원시 역할 개수나 이름으로 권한을 추정하지 않는다.
- 복구 검토는 참고용 영수증만 만들고 실제 인증 수단, 운영 계정, 역할을 변경하거나 유일한 관리자를 대체하지 않는다.
- 예약 작업은 합성 `execute` 콜백만 호출한다. 실제 원격 작업·파일 전송·금고 연결과 다중 프로세스 동시성은 검증하지 않는다.
- 등록부 결합은 주입된 신뢰 조회 결과만 사용하고 운영 등록부 DB나 기기 접속 상태를 증명하지 않으며 쓰기를 하지 않는다.
- KLIC 렌더링과 키보드 동작은 브라우저 검사 범위다. 실기기와 실제 OS 입력기는 별도 검증 대상이다.
