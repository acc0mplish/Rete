# PRD-75 조직 기기 분류 저장과 이전 그룹 작업 조회 회수 (#63 #64 #97 #101)
PRD-74의 확인 이후 실제 분류 저장 경로에서 변경·이력·영수증·과거 그룹 작업 조회 범위 회수를 같은 트랜잭션으로 보장한다. 개인 경로·외부 자격·원격 명령·권한 모델 변경 없음.
- W1 integration/management/registry/{assignments,service-watches}.mjs. operationId 유무와 무관하게 모든 대상 현재 설치 세대·지문·권한·editVersion을 대조한다. 실제 변경 시 assignment UPDATE·필요한 tags UPSERT·history INSERT 각각 정확히 한 행, 무시 시 일반 오류로 전체 롤백. 그룹이 실제로 바뀔 때만 기존 report_watch_scope의 해당 binding 행이 트리거로 모두 제거됐는지 확인한다. 삭제가 무시되면 롤백. 원래 없으면 허용. 서비스 watch 조회 감사 INSERT도 1행 필수, 무시 시 기존 API 503. receipts의 currentBinding(scope,id,generation) 콜백에 세 번째 인자를 추가하고 저장된 세대까지 일치해야 현재 binding 반환. 변경 없는 대상과 동일 요청 재전송은 기존 동작 유지.
- W2 integration/management/registry/{receipts,receipt-history}.mjs. 영수증 INSERT 1행 필수. 저장된 영수증 구조를 공통 검증하고 상세·replay·이력에서 같은 기준을 적용한다. 유효한 operation UUID·완료 UTC ISO 밀리초·소유 주체·요청 해시 형식·updated=변경 행 수, targets 1..100개, 정확히 {id,generation,binding,outcome}, ID 및 결속 유일, 양의 안전 정수 세대, updated/unchanged만 허용. 기존 발급 binding 형식과 현재 결속 대조. W1 콜백의 3번째 인자에 generation 전달. 잘못된 JSON·범위 초과 SQLite INTEGER·결속 불일치 시 상세/재요청 404(기존 작업 ID를 새로 생성하지 않음), 목록 전체가 아닌 해당 영수증만 제외. 정상 409 충돌·커서 만료·권한 검사 보존. 보호 범위는 구조와 현재 결속이며 과거 위변조 탐지나 서명으로 표시하지 않는다.
- W3 integration/management/assignment-atomicity.test.mjs 단독. 실제 SQLite에 무시된 분류·태그·이력·이전 범위 삭제·서비스 watch 조회 감사, COMMIT 실패, 두 번째 대상 실패 시 전체 롤백, 그룹 A→B→A 과거 범위 회수, 동일 그룹·별칭만 수정·미분류·재시도·지문 불일치 및 operationId 없는 경로 검증.
- W4 integration/management/receipt-integrity.test.mjs 단독. 영수증 저장 무시와 재시도, 손상된 JSON·객체·대상 누락/중복·잘못된 결과/개수·안전 범위 초과·세대 변조, 재시작 후 상세/이력/재전송 거절과 정상 자료 보존·커서 변경을 임시 DB로 검사한다.
- 메인은 합성 OIDC·HTTPS와 서비스 CLI로 그룹 변경 실패 및 실제 이동 뒤 조회 범위와 과거 작업 회수 여부를 대조한다. 기존 PRD-74 화면 회귀도 확인한다.

## 검토 반영 (우선 적용)
- W1 기존 분류에서 생성하는 binding은 randomUUID이므로 저장 전 isOperationId로 형식 확인한다. 불량이면 409 stale-assignment. W2도 동일 검증. W1 currentBinding(scope,id,generation)은 일치 시 {binding,site} 반환, 불일치 null. W2는 전체 대상의 동일 사업장을 상세·재전송·목록에서 검증한다. W3/W4 각 회귀 포함.
- W2 신규 영수증에 nullable target_count INTEGER 열을 멱등 추가하고 새 저장에는 실제 대상 수 필수. 이전 열 없는 DB는 이관하되 과거 NULL 행은 개수를 추정하지 않고 기존 구조와 결속 기준으로 검증한다. 새 행에서 unchanged 한 건만 제거해도 거부한다. updated와 target_count 모두 정수 범위 초과 시 SQL CASE 등으로 잘못된 행만 격리하며 overflow를 legacy NULL로 간주하지 않는다. 유효한 updated는 Number 유지.
- W4 21건 이상 같은 프로세스에서 손상 직전 유효 커서 확인 후 손상에 따른 커서 무효화와 정상 새 목록 확인. 재시작 검사는 별도. 타 사업장 대상 혼합과 과거 NULL 호환·새 대상 누락 회귀 포함.
