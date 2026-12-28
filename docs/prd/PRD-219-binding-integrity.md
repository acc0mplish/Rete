# PRD-219 · 조직 식별 및 등록 인증서 사용 이력 대조

#56 #58 기존 관리 DB가 조직 식별 행을 잃었을 때 재시작으로 다른 조직이 기존 설치본을 승계할 수 없게 한다. 등록 인증서 사용 이력 저장 누락·교체·퇴역 반영 실패 시 서버를 시작하지 않는다. 기존 SQLite 시작 트랜잭션에서만 동작한다. 개인 모드, 인증 방식, 인증서 발급·변경·삭제, 정상 API 계약에 영향 없음. 외부 최신 증거가 없는 전체 DB 과거 복원이나 모든 변조를 탐지한다고 주장하지 않는다.

- W1 integration/management/registry/binding-integrity.mjs 신규 단독. export function beginBindingCheck(db,organizationId) => (devices) => void. 트랜잭션 진입 직후 DDL 전에 호출. sqlite_schema의 sqlite_ 내부 테이블 외 기존 사용자 테이블이 있다면 organization 테이블과 일치하는 singleton=1 단일 행 필수, 없거나 불일치 시 fail(400,'organization-mismatch'). 새 빈 DB 허용. 기존 installation 모든 행(퇴역 포함)의 fingerprint가 used_certificate에 있어야 한다. 기존 사용 이력과 설치본 id·generation·fingerprint를 메모리에 보존. 반환 함수는 (devices)=>void 로 정의해 커밋 직전에 조직 일치·used_certificate가 이전과 구성 지문 합집합과 정확히 일치·installation이 기존과 구성 ID 합집합이며 구성 등록은 active=1과 동일 세대·지문·assignment 사업장·세대, 미구성 기존 등록은 active=0과 기존 세대·지문 및 assignment 없음, 고아 배정 없음 확인. 한 번씩 테이블 읽기, O(n). 불일치 fail(503,'unavailable'), 민감 값 출력 금지. 기존 이전 버전의 assignment 미생성 DB 지원.
- W2 integration/management/registry.mjs 단독. reconcile 안 DDL 전 const checkBindings=beginBindingCheck(db,config.organization.id), 마지막 반환 직전 checkBindings(config.devices). 기존 트랜잭션 및 오류 보존.
- W3 integration/management/binding-organization.test.mjs 신규. 임시 실제 registry로 조직 행 유실/테이블 유실 시 동일·다른 조직 자동 승계 차단, 신규·정상 재시작, 미배정 구형 DB 호환, 실패 후 DB 유지 검증.
- W4 integration/management/binding-certificate.test.mjs 신규. 실제 registry에서 활성·퇴역 기기 인증서 이력 유실, 사용 지문 저장 무시·교체 도중 이전 지문 삭제·추가 삽입을 트리거로 재현. 롤백·재시도·재사용 거부 검증.
- W5 integration/management/binding-reconcile.test.mjs 신규. 실제 registry에서 퇴역 무시·세대 교체 실패·기기 배정 사업장 변조·고아 배정에 대한 거부와 롤백, 정상 이동·교체·퇴역 재시작 검증.
- W6 integration/management/README.md 단독. 실패 조건·서비스 시작 중단·원본 보존과 독립 확인, DB 삭제나 임의 이력 보완 금지, 전체 과거 복원 탐지 한계 문서화.
- 메인 기존 이전 세대 거부와 OIDC·mTLS 재검증. 외부 신뢰 폐기·세션 종료·독립 증거 보존은 미완료.

적대 검토 반영
- W1 기존 사용자 DB는 installation 및 used_certificate도 필수. 시작 시 사용된 인증서는 동일 ID 활성·동일 세대·동일 지문을 그대로 유지하는 경우에만 구성에 사용 가능하다. 중간 트리거가 사용 이력을 지웠다가 다른 기기에 이전 지문을 쓰는 경우도 시작 스냅샷 기준 거부한다.
- W2 reconcile 반환값에 checkBindings를 포함하고 createEnrollmentCode 호출에 검증 콜백을 전달한다. W2 소유 범위에 registry/enrollment-code.mjs 추가. 초기화 전용 트랜잭션 안에서 initializeEnrollmentCode 실행 후 커밋 전 동일한 검증을 실행한다. 이후 런타임 호출에는 적용하지 않으며 스냅샷을 장기 보관하지 않는다(옵션 객체에 넣지 말고 기본값이 있는 별도 위치 인자로 전달). 두 트랜잭션의 롤백 범위는 독립이다.
- W3 installation 누락·used_certificate 누락 회귀도 검사. W4 이전 지문 삭제 후 같은 트랜잭션의 다른 장치가 재사용하는 경우 검사. W5 enrollment_code_config 갱신 트리거가 사용 이력을 삭제할 때 해당 초기화 트랜잭션 롤백 검증. W6 두 시점 검사 범위와 한계 명시.
