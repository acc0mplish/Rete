# PRD-76 보고 확인 상태별 조회와 후속 확인 대상 검색 (#97 #71 #72 #101)
서비스 운영자가 CLI에서 상태별 작업을 조회하고 조직 관리자가 본인의 일괄 보고 확인 이력에서 같은 조건으로 작업을 찾는다. 명령 전송·재시도·자동 선택 없음. 기존 날짜와 권한 기준을 보존한다.
- 서비스 GET /api/service/v1/report-watches의 선택 쿼리 state=waiting|received|expired|interrupted|cancelled|attention. attention은 expired, interrupted, cancelled만 포함한다. 기존 device·operationId와 AND. 그룹·서비스 계정·기기 결속 검사와 기존 timeTransition 이후, 페이지 분할 전 필터. 응답 구조와 정렬 불변. 20행 페이지 및 total은 일치 건수. 기존 전체 projected 및 선택 state를 커서에 결속. 원래 작업 상태·감사 전이 변경 금지. 기존 서비스 조회 감사 유지.
- 관리자 GET /api/management/report-watch-history에도 선택 state를 추가한다. 위 값과 suspended, busy를 허용하고 관리자 attention에는 이 두 제외 대상도 포함한다. 선택하면 응답 최상위에만 state를 그대로 추가하고 생략하면 기존 구조 그대로. 기존 관리자·전체 결속·무결성 검사 후 device와 state가 같은 대상 행에서 일치할 때만 묶음을 포함한다. 제외는 원래 exclusion을 기준으로, watch는 조회 시각에 timeTransition 적용. 만료 판정만 하고 원본 작업 변경 금지. 각 묶음의 targetCount·snapshotHash는 원본 전체 기준. 상세도 원본 전체로 열며 검색 시점과 달라질 수 있음을 안내한다. 상태 필터를 적용한 경우 커서에는 상태 조건과 일치 대상 ID·판정 상태도 포함한다. 미필터 동작과 조회 감사 유지.
- 공통 빈 값·중복·기타 값 거절. 필터 변경·제거 및 검색 결과 변경 시 cursor-expired. 미필터 응답·페이지·권한 호환. W1 integration/management/registry/service-watches.mjs 및 service-watches.test.mjs. W2 integration/management/watch-cli.mjs, watch-cli.test.mjs, README.md 및 필요 시 service-filter-cli.test.mjs. --state, parseServiceArgs의 필터 기능 사용, 응답 행의 상태 일치 검증, 다른 명령에 옵션 전파 금지. W1·W2 각각 경계·쿼리·응답·20+1·오류 검사.
- W3 integration/management/registry/{batch-history,batch-integrity}.mjs 및 integration/management/batch-history.test.mjs 또는 별도 batch-history-state.test.mjs. 단일 SQL 조인으로 현재 묶음 행에 상태 필드를 더하되 기존 응답에 내부 필드 누출 금지. 같은 대상 매칭·혼합·20+1·시간 경계·시계 역행·권한·분리·부작용 없음 검증.
- W4 client/src/components/management/{BatchHistory.tsx,contracts.ts,batchWatch.css}, client/management/{inventory.ts,batchHistory.ts,batchHistory.test.ts}, client/tests/management/batchHistory.test.ts. BatchHistoryQuery와 BatchHistoryPage에 선택 state 추가. 누락형 기존 요청/응답 유지, 지정 시 응답과 대조. KLIC 390px 접근 가능한 select data-testid=batch-history-state 전체(빈 값) 및 8개 조건. 검색 버튼·초기화·페이지·만료 복구·변경 시 기존 결과와 상세 제거·인증 전달 유지. 전체 작업에서 해당 조건의 기기가 포함된 작업을 찾는다는 점과 조회 후 변화 가능성 표시. 테스트 포함.
- 메인이 합성 Chrome·OIDC·mTLS, 서비스 CLI에서 대조하고 전체 관리 테스트·타입·검토 진행.

## 검토 반영
- W1·W3 timeTransition은 만료 시 expired, 시작 전으로 시계가 역행하면 interrupted로 판정한다. 둘 다 읽기 전용이며 attention과 상태 적용 커서에 반영한다.
- W4 BatchWatch.tsx도 소유한다. 이력에서 열 때는 동일 작업이어도 행 필터를 초기화해 전체 결과를 표시한다. 작업 ID를 직접 재조회할 때 기존 필터 보존은 유지한다. 동일 작업 재열기 회귀 포함.
