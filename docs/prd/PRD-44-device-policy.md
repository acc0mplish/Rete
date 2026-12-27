# PRD-44 기기별 정책 보고 근거와 기능 제한 점검 (#60 #62 #65 #101)

관리자가 기기 상세에서 단말이 보고한 터미널·클립보드의 로컬 설정과 유효 설정, 버전, 수신 시각을 확인한다. 기능 상태와 구분한다. 정책 발행·강제·실행 권한을 의미하지 않는다. 개인·미리보기·조회자의 정책 조회는 추가하지 않는다. 기존 일반 상세 응답은 동일하다.

## 계약과 소유권

- W1 단독 integration/management/{registry.mjs,server.mjs,registry/policy-filter.mjs}. 기존 GET clients/:id에서만 X-Rete-Policy-Observation 단일 헤더 값 1로 선택 요청. 잘못된 값·중복 400 invalid-query. 기존 인증·revision 검사 유지. registry.detail(member,id,includePolicy=false)에서 명시적 true일 때만 admin 검사(비관리자 403, 범위 밖 404), 같은 트랜잭션에서 device.policyEvidence 추가. {terminal: Entry|null, "clipboard.text-image": Entry|null} 정확한 두 필드. Entry는 {version,local,effective,receivedAt} (PRD-25 스키마와 서버 수신 ISO 문자열). 기존 policyObservationEligible 및 readMany 재사용. 현재 활성 결속·순번, 정상·비정지·장애 없음만 노출. 미보고·비적격은 양쪽 null, 누락 모듈은 해당 null. 무헤더 일반 요청은 필드 부재. 기존 목록/미리보기/서비스 권한 불변.
- W2 단독 integration/management/{policy-detail.test.mjs,server.test.mjs}. 실제 임시 registry로 범위·비관리자·일반 응답 불변, 모듈 누락과 값, 새 보고 누락·정지·만료·장애 시 숨김 테스트. HTTP 헤더 단일/중복/오류/무헤더/비관리자 및 scope revision 검증. 합성 데이터만.
- W3 단독 client/src/components/management/{contracts.ts,ManagementShell.tsx}, client/management/{inventory.ts,policyEvidence.ts,policyEvidence.test.ts}. export type PolicyEvidence, DeviceRecord.policyEvidence?: PolicyEvidence, Inventory.getDevice 요청 includePolicy?: true. 기존 policyAvailable인 실제 조직 관리자 상세에서만 includePolicy:true를 전달, callback 의존성·범위 및 권한 변경 시 이전 값 노출 방지. inventory는 이때만 위 헤더 전송. 기본 요청에 예상 밖 필드, 잘못된 구조·추가 키·모순·비정상/정지/장애 또는 lastReportAt 불일치의 비null 값은 503 unavailable. 구형 서버 필드 부재는 숨김 허용. 401/403 기존 유지. 테스트 포함.
- W4 단독 client/src/components/management/{DeviceDetail.tsx,PolicyEvidencePanel.tsx,detail.css}, client/tests/management/policyEvidence.test.ts. 기존 상세 기능 다음에 device.policyEvidence가 있고 갱신 중이 아닐 때만 data-testid=policy-evidence 섹션. 두 모듈별 한글 로컬/유효 설정·정책 버전·수신 시각 또는 미확인. 보고 기준이며 실제 집행·실행 권한을 보장하지 않음을 명시. 기존 기능 상태 영역은 reportedStatus별로 짧은 점검 안내 제공(미포함, 정책 차단, 권한 필요, 해당 없음), 정책이 원인이라고 추측 금지. 과거 보고 구분 보존. 기존 KLIC 토큰·390px·SSR 회귀 검증. W3의 계약에 맞출 것.
- 메인은 로컬 OIDC·mTLS 합성 보고와 Chrome, 단위 테스트, 독립 검토 2건, 통합을 검증한다. 운영 키·실기기 설정 변경 없음.

## 검토 반영

W3 추가 단독 소유 client/src/components/management/ReportControlPanel.tsx. 확인 후 정지·재개 요청을 보내는 순간 기존 상세 객체의 정책 근거를 숨긴다. 409·결과 미확인에서도 유지하고 새 상세 조회 성공 후에만 복원한다. 기존 결과 미확인 문구·수동 재조회·접근 오류 보존. 기존 상세 객체를 직접 변형하지 않는다. W3은 ManagementShell에서 상세 표시용으로 정책 근거가 제거된 복사본을 전달할 수 있다. W4는 갱신 중에도 근거를 렌더하지 않는다. 메인이 합성 Chrome에서 409 및 미확인, 재조회 회귀를 검증한다.
