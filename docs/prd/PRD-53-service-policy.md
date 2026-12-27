# PRD-53 그룹별 정책 보고 차이 조회 (#97 #65 #64 #63 #101)

운영자가 지정 그룹의 설치본이 마지막으로 보고한 로컬 선택과 유효 설정의 차이를 읽기 전용으로 확인한다. 개발용 합성 환경에 한정한다. 정책 배포·원격 실행·영구 자격 발급·사용자 세션·개인 모드·브라우저 UI 변경 없음.

- 별도 단일 권한 policy-evidence:read. GET /api/service/v1/policy-evidence. 기존 serviceInventory와 동일한 device, cursor 선택 조건과 정렬·페이지 20개, 총건수·감사 원자성. registry.servicePolicy(principal, params), registry.servicePolicyDenied(principal). SERVICE_POLICY_PATH, servicePolicyRoute. 기존 서비스 권한·사람 세션으로 접근 금지.
- 응답은 {total,items,nextCursor}. 각 행은 정확히 {id,generation,terminal,clipboard}. terminal과 clipboard(clipboard.text-image)는 각 null 또는 {version,local,effective,receivedAt,different}. different는 local !== effective. 보고 검증과 같은 형식, UTC ISO ms. 두 모듈 모두 있으면 수신 시각 동일. null은 근거 없음. 배포 성공·정책 준수 판단이 아니다.
- 대상은 현재 조직·사업장·그룹과 활성 등록 결속 일치만. policyObservationEligible + 미래 보고 제외. 중단·정지·오래됨·관측 누락·순번/결속 변경은 해당 근거 null. 페이지 커서는 기존 inventory와 같이 5분 고정 최초 발급, 주체·조회·그룹·결속·순번·상태·결과 변화 및 재시작에 무효. 실패와 0건 포함 service_policy_audit에 기록. 감사 실패 시 응답 금지. 비밀·기기 ID·조회 내용 저장 금지.
- W1 integration/management/registry.mjs 및 registry/service-policy.mjs 소유. 기존 projection 패턴과 readMany 사용. W2 server.mjs, server/service-readers.mjs, service-readers.test.mjs 소유. 최소 필드만 노출, 중첩 키 제한, 교차 권한과 입력·감사 검사.
- W3 policy-cli.mjs 및 policy-cli.test.mjs 소유. inventory-cli 공유 함수 재사용, 같은 옵션·고정 로컬 HTTPS·stdin 전용 비밀. 허용 값·행 순서·중복·페이지·중첩 필드·차이 검증. W4 service-policy.test.mjs 소유. 실제 임시 registry로 그룹 이동·다른 주체·다음 보고·정지·만료·커서 20+1 변조/변경·감사 실패·비밀 제외 검증. 모두 integration/management 아래.
- 메인 검증은 관리 테스트와 합성 로컬 HTTPS CLI, 독립 검토 2건, 통합 하네스. 기존 inventory, watches 응답 불변.

## 사전 검토 반영

- **W2 인증** — `serviceReadRoute` 재사용 명시. 권한 간 `id`·`tokenSha256` 중복 금지. Cookie·Origin·중복 Authorization·본문 혼입 거부. 미설정·비GET은 기존대로 404, 감사 제외.
- **W1 재검증** — registry 직접 호출에도 설정된 주체 전 필드·권한·만료 재검증. 위조·교차 권한은 403, 만료는 401. 미식별 주체 감사 필드는 `NULL`.
- **W4 감사 격리** — 성공·0건·거부·잘못된 조회·커서 만료마다 `service_policy_audit`에 정확히 1건 기록. 기존 inventory·watches·사람 감사 테이블 불변 검증. 성공·거부 양쪽 감사 저장 실패 시 503 검증.
- **응답 의미** — 활성 결속 기기는 근거가 없어도 `total`과 `items`에 포함. 단일 모듈 보고 시 누락 모듈만 `null`. 정지 해제 후 기존 보고가 유효하면 근거 복원 여부 명시.
- **W1** — 동일 트랜잭션의 UTC ISO `asOf` 사용. `reportState()`는 미래 시각도 `normal` 처리하므로 별도 상한 검사 필수. 커서에는 전체 대상의 `binding`, `sequence`, `report_control_revision`, 보고 상태와 투영 결과 포함.
- **W2** — `serviceReadRoute()`의 미설정·비GET `404`는 감사 없이 반환됨. 감사 대상 예외 명시. 인증 실패 `401`, 권한 거부 `403`, 입력·커서 오류 `400`, 감사 실패 `503` 고정.
- **W3** — `validPolicyObservation()`과 동일하게 양의 안전 정수 `version`, `local=deny`이면 `effective=deny` 강제. 두 모듈의 `receivedAt` 일치와 `--device` 응답 ID 일치 검증 추가.
- **W4** — 미래 보고, 유효기간 경계와 1ms 초과, 단일 모듈 누락, 정지·해제 왕복, 다음 페이지 대상 변경, 재시작, 최초 발급 5분 만료, 실패 감사 저장 장애를 명시적 검증 항목으로 추가.
- 정지 해제 후 여전히 적격인 최신 보고만 복원. HTTP에서 일치하지 않는 권한은 기존 라우트와 같이 401. registry 감사 장애는 예외, HTTP 503. 그룹은 조회 시점 기준. 감사 컬럼은 service_inventory_audit와 동일 구조, action만 policy-evidence:read.
