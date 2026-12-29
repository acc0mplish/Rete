# PRD-343 · 조직 등록 키 교체 시 기기별 적용 보고

#56 #57 #59 #64 · 관리자가 새 조직 키를 아직 보고하지 않은 기기, 이전 키를 쓰는 기기와 예상하지 못한 키를 보고한 기기를 찾는다. 사전 승인·신뢰 변경·폐기 권한에는 영향을 주지 않는다. 이 비교만으로 대기 승인을 허용하거나 이전 키를 폐기하지 않는다. PRD-3 §9의 기존 키 서명과 관리자 앱의 별도 확인, 독립된 중계 인증서 검증 요건을 유지한다.

## 데이터 경계

- 관리 서버 설정 trustRollout은 선택 사항이다. 있으면 정확히 {organizationId, revision, previousKeyId, targetKeyId}다. organizationId는 현재 organization.id와 동일한 1~64자 ASCII 영숫자·밑줄·하이픈이다. revision은 양의 안전 정수다. 두 키 ID는 서로 다른 소문자 16진수 32자로 기존 KeyId 표기를 쓴다. 원본 키와 인증서를 저장하지 않는다. 잘못된 구성은 서버 바인딩과 DB 갱신 전에 거부한다.
- 변경이 없을 때 재시작하면 같은 비교 기준을 유지한다. 같은 DB의 이전 revision보다 낮거나 같은 revision의 다른 키 조합은 거부한다. 비활성화 후 재사용에도 기준선을 보존한다. 설정은 운영자가 승인된 별도 경로에서 제공한다. 별도 저장소의 폐기 원장과 백업 복구 보호는 후속 범위다.
- 기기 mTLS 상태 보고에 선택 항목 trustObservation을 추가한다. 정확한 키는 {organizationId,revision,keyId}다. 형식은 위와 같다. 미설정 상태·다른 조직은 403 forbidden, 다른 revision은 409 invalid-trust-revision, 형식·중복 JSON 필드는 400 invalid-report다. 현재 mTLS 지문·기기 ID·세대·순번과 조직 일치가 필수다. 기존 정상 보고, 다른 관측 자료 동시 전송, 개인 모드와 로그인 동작은 유지한다.
- 실제 보고기 설정 trustSnapshot은 절대 경로인 org-trust-status.json이다. 명시한 POSIX 설치에서만 사용한다. 파일은 정확히 {schemaVersion:1,id,generation,fingerprint,organizationId,revision,keyId,sampledAt}이다. 기존 private-snapshot.mjs 보안 검사를 그대로 사용한다. 각 주기와 단발에서 읽고 전송 직전 0 ≤ 나이 < 30초를 다시 확인한다. 누락·손상·시간 이상·설치본 불일치 때는 이 관측만 생략한다. 원문, 파일 경로, 지문, 세션 키·화면·파일 본문을 전송·기록하지 않는다.
- 최신 보고와 같은 트랜잭션에서 현재 설치 binding·revision·보고 순번·수신 시각·분류를 대조한다. 비교 결과는 target, previous, unexpected 셋이다. 미등록 키의 원문을 저장하지 않는다. 관측이 빠진 다음 보고는 이전 근거를 지운다. 새 revision과 등록 세대 교체에 과거 관측이 승계되지 않는다. DB에서 검증하지 못하는 자료는 적용 완료로 표시하지 않는다. 구성 변경 전 살아 있던 프로세스가 새 기준에 쓰거나 이전 값을 덮어쓰지 못하게 한다.

## 관리 API

- GET /api/management/trust-rollout은 현재 조직 관리자와 정확한 scope revision에 한해 제공한다. 지원하는 쿼리는 선택적인 offset 한 개뿐이다. 생략하면 0, 지정하면 0 이상의 정규 십진수이자 20의 배수인 안전 정수다. 여분·중복·본문은 400, 다른 메서드는 404다. 조회마다 현재 허용 사업장 내 활성 등록부 전체를 ASCII 기기 ID 순으로 정렬한다. 권한과 세대·활성 상태를 재검증하고 감사 쓰기가 실패하면 결과를 제공하지 않는다.
- 응답은 정확히 {scopeRevision,asOf,revision,counts,total,offset,items}다. 미설정이면 revision=null, total=offset=0, counts 전부 0, items=[]이다. 설정됐으면 revision은 양의 안전 정수다. counts는 {target,previous,unexpected,unreported,stale,suspended,outage} 일곱 정수이며 합은 total이다. offset은 total이 0일 때 0만 허용하며 그 외 offset≥total이면 400 invalid-query다. items는 남은 수의 최대 20개다.
- 행은 정확히 {id,site,generation,status,receivedAt}다. site는 사업장 ID 문자열이다. 우선순위는 보고 정지 suspended, 수집 장애 outage, 해당 기준의 근거 없음 unreported, 수신부터 180초 초과 stale, 그 외 target·previous·unexpected다. 시각은 UTC 밀리초 ISO 8601이다. 앞 세 상태는 receivedAt=null이다. 미래 시각 또는 손상된 결합은 503 unavailable로 거부한다. 사전 승인·퇴역·다른 등록 세대는 제외한다. revision이 바뀌면 이전 보고 대조를 중단한다. 실제 신뢰 교체나 무인 접속을 보장하지 않는다.

## 소유권

모든 경로는 integration/management 아래다. 변경한 기능별 단언을 먼저 실행하고, 새 파일은 각각 200줄 이내로 유지한다.

- A1은 registry/trust-rollout.mjs, registry/trust-rollout-store.mjs, registry/trust-rollout-read.mjs만 담당한다. createTrustRollout({db,organizationId,rollout,scope,transact,readScopedDevices,checkActiveBinding,outages})를 내보내 {write(saved,body,receivedAt),read(member,params)}를 반환한다. write는 보고 트랜잭션 종료 직전 다시 호출할 검증 함수를 반환한다. read는 자체 트랜잭션에서 조회와 감사를 처리한다.
- A2는 registry.mjs, registry/validation.mjs, registry/trust-rollout-config.mjs, server.mjs, server/config.mjs, server/http.mjs, server/trust-rollout-route.mjs만 담당한다. 설정과 요청 검증, 배선, 기존 보고의 중복 JSON 키 차단을 담당한다. registry/trust-rollout-config.mjs에서 parseTrustRollout(config)는 검증한 동결 객체 또는 undefined를 반환하고 validTrustObservation(value)는 boolean을 반환한다. A1에 rollout으로 전달하고 read를 registry.trustRollout(member,params)으로 노출한다. 과대 파일은 별도 함수로 나누어 기존 구조 제한을 유지한다.
- A3은 trust-rollout.test.mjs 및 필요 시 tests/trust-rollout-fixture.mjs만 담당한다. createRegistry 공개 경로로 기기별 상태·페이지·기준 변경·역순·조직·정지·수집 장애·감사 실패·기기 교체를 검증한다. 기존 API 단언에서 시작한다.
- D1은 report.mjs, report-preparation.mjs, trust-snapshot.mjs만 맡아 기존 관측을 보존하며 보고기를 연결한다. validTrustObservation(value)를 사용한다.
- D2는 registry/trust-rollout-audit.mjs만 담당한다. createTrustRolloutAudit(db,organizationId)에서 테이블 trust_rollout_read_audit을 만들고 (actor,asOf,revision,offset,returnedCount) => void 함수를 반환한다. actor는 scope(member).configured 객체다. 역할·조직·행위자 해시·조회 시각과 조회 범위만 보관하고 쓰기 건수·내용을 검사한다. A1이 동일 트랜잭션에서 호출한다.
- D4는 README.md의 설정·운영·한계 안내만 담당한다. 별도 시험 담당 두 명은 각각 trust-reporter.test.mjs와 trust-rollout-http.test.mjs만 담당한다.
- 통합 증거는 실제 임시 OIDC·mTLS와 일회 보고 CLI 및 재시작, 누락·세대·조직 불일치·이전 키·다른 키·수집 장애·순번 재사용·읽기 감사 실패다. 독립 검토 2회를 요구한다.

## 독립 검토 반영 · 이 절이 우선

- 이전 revision보다 낮으면 키 조합과 무관하게 거부한다. 동일 revision은 정확히 같은 구성만 가능하다. 비활성화 후 동일 구성을 다시 설정할 때는 과거 적용 상태를 승계하지 않는다. 동일 DB 기준이다. 설정을 폐기 원장이나 배포 권한으로 사용하지 않는다.
- A1은 registry/trust-rollout.mjs에 reconcileTrustRollout(db, organizationId, rollout, startup)도 내보낸다. A2는 createRegistry의 기존 startup과 parseTrustRollout 결과를 reconcile 인자로 전달하고, 기존 단일 트랜잭션 안에서 이 함수를 정확히 한 번 호출한다. 반환된 비공개 토큰은 그대로 createTrustRollout의 추가 필드 token으로 전달한다. 구성 검증과 현재 비교 기준·세대 저장, 구성 충돌 거절이 기존 등록부 재조정과 함께 커밋되거나 롤백된다. 선택 기능이 비어 있는 기존 DB는 기존의 병행 보고가 가능해야 한다.
- trustRollout을 활성화한 프로세스에서는 마지막으로 성공한 서버 시작 식별자를 현재 세대로 취급한다. 조회와 보고 시 DB의 조직·기준·세대를 다시 읽는다. 같은 revision으로 관리자 권한이나 기기 구성이 변하거나 비활성화한 경우에도 이전 프로세스의 조회·쓰기를 차단한다. 이전 핸들에서 표본을 생략해도 새 근거를 지우지 못하게 한다. 사용 중인 DB에 활성 비교가 설정되면 그 전에 열린 미설정 핸들도 동일한 제한을 받는다. 잠금과 오류는 503으로 처리한다. 구성 충돌 후 등록부가 불변인지, 새 구성 이후 이전 핸들이 거절되는지 시험한다. 미등록 기기·이전 지문은 기존 403을 유지한다.
- D1의 보고기 설정 trustSnapshot은 문자열 대신 정확히 {path, organizationId, revision}이다. 형식은 위 기준과 같다. 별도 설정값의 조직과 revision이 일치하지 않는 표본은 생략하고 일반 보고를 유지한다. 현장 시각은 전송하지 않는다. 유효기간은 관측을 읽을 때와 전송 직전 모두 검사한다. 서버·콘솔은 수신 이후 180초를 기준으로 표시한다.
- 서버와 보고기의 운영 기준이 다르면 정상 보고까지 409가 될 수 있다. 그때는 관측 없는 보고 설정으로 원래 경로를 복구하거나 승인한 최신 설정을 배포하고, --check로 상태를 대조한 뒤 새 순번을 사용한다. 응답만으로 서버가 어떤 내용을 저장했는지 추정하지 않으며 같은 순번을 재전송하지 않는다. 운영 문서와 실제 CLI 시험에 이를 포함한다.
- D2의 createTrustRolloutAudit(db,organizationId)는 A1이 reconcile 안에서 호출해 테이블을 준비하고 read 실행 시 사용할 수 있도록 한다. 반환 함수의 revision은 미설정일 때 null이다. 서명·체인 검증 성공이나 실제 폐기 여부는 관측에서 유도하지 않는다. 기존 서비스의 다른 작업에는 이 결정을 전달하지 않는다.
