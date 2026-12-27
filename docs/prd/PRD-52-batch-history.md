# PRD-52 일괄 보고 확인 작업 찾기 (#71 #64 #59 #63 #101)

기존 조직 관리자는 정기 보고 확인 작업 ID를 잃으면 목록에서 찾을 수 없다. 관리자 본인의 작업을 기기 ID로 검색하고 기존 결과 조회에 연결한다. 분류·태그·작업 결과가 아니라 조회 시점의 기기 결속과 원작업의 대상을 대조한다. 원격 실행·재시도·배포·권한 부여·개인 모드 변경·브라우저 영속화 없음.

## API 계약

- 기존 브라우저 조직 인증과 scope revision을 요구하는 GET /api/management/report-watch-history. query는 device(정확한 기기 ID), cursor만 선택 허용. 미지·중복·빈 값·본문은 400 invalid-query, 잘못된 커서는 400 cursor-expired. 비관리자 403, 미인증·서비스 토큰 거부. GET 이외는 기존 라우트 규칙을 따른다.
- registry.watchBatchHistory(member,params:URLSearchParams). 반환 {scopeRevision,total,items,nextCursor}. 각 항목은 정확히 {operationId,startedAt,targetCount,snapshotHash}. UUIDv4, 서버 UTC ISO ms, 1~100대, 기존 snapshotHash와 같은 64자 소문자 hex. startedAt 내림차순, 동률 operationId 오름차순. 페이지 20건, nextCursor 없으면 null. 전체 작업에 현재 작업자 actorHash·조직·관리자 범위·활성 기기·등록 세대·결속 모두 일치해야 노출한다. 대상 중 하나라도 벗어나면 전체 작업 제외. 기기 필터는 일치한 작업을 좁히는 조건이며 나머지 대상 권한을 생략하지 않는다. 분류 변경만으로 작업이 소실되면 안 된다.
- 기존 receipt-history 등 하네스 패턴대로 무결성 검증된 5분 커서, 주체·범위·검색·결과 스냅샷 결속, 첫 발급 시각 유지. 조회 성공마다 별도 report_watch_history_audit에 actor_hash, recorded_at, returned_count 저장. 원문 검색·기기·비밀값은 기록하지 않는다. 0건 포함 동일 트랜잭션, 감사 실패 시 응답 금지. 보고 확인 상태 변경 및 기존 단건 감사 호출 금지.

## 단독 소유권

- W1 integration/management/{registry/batch-history.mjs,registry/batch-watch.mjs,registry.mjs,server.mjs}. 위 계약 구현. 현재 범위의 기기 일괄 조회로 대상별 DB 왕복 회피. 기존 API·세션 응답 불변.
- W2 integration/management/{batch-history.test.mjs,server.test.mjs}. 실제 임시 registry로 관리자 간 격리, 기기 필터, 동일 시각 20+1, 변조·만료·검색·결속/재시작 변경 커서, 권한 축소와 다른 대상 교체, 0건·감사 실패 원자성, 결과 조회 부작용 없음. HTTPS 합성 라우트 접근·본문·잘못된 쿼리 회귀. 기존 테스트 유지.
- W3 client/src/components/management/contracts.ts, client/management/{inventory.ts,batchHistory.ts,batchHistory.test.ts}. BatchHistoryQuery {device:string|null;cursor:string|null}, BatchHistoryItem, BatchHistoryPage, BatchHistoryResult=InventoryResult<BatchHistoryPage>, Inventory.listWatchBatches?(query:BatchHistoryQuery,request:LiveInventoryRequest & {readonly scopeRevision:ScopeRevision}):Promise<BatchHistoryResult>. 기존 GET 도우미와 리뷰된 오류·취소 규칙 활용. 요청 검증, 엄격한 페이지·행 키와 값·정렬·중복·개수와 커서 형식, scopeRevision 대조. cursor는 기존 receipt-history 형식 base64url payload.서명(43자), 최대 512자. 테스트 포함.
- W4 client/src/components/management/{BatchWatch.tsx,BatchHistory.tsx,batchWatch.css}, client/tests/management/batchHistory.test.ts. 기존 일괄 보고 확인 안에 명시적으로 여는 내 작업 목록과 기기 ID 검색·초기화·20개 이전/다음·만료 복구·오류 안내. data-testid=batch-history-toggle, batch-history-device, batch-history-apply, batch-history-row, batch-history-open, batch-history-next. 각 작업의 시작 시각·대상 수·ID와 결과 보기. 결과 보기는 기존 단건 GET만 사용. 기존 미확인 작업 ID 및 POST 경계·필터 보존, 미확인 중 다른 작업 열기 금지. 접기·권한/범위 변경·조회 중 이전 결과·지연 응답 격리, 401/403 접근 오류 전달. 상세 404나 불일치 때 기존 기록을 신뢰하지 않는다. KLIC 계층·키보드·390px·한국어. 기존 확장 API가 없으면 숨김. 렌더 및 상태 회귀 테스트.
- 메인 검수는 서버·관리 UI·어댑터·합성 OIDC 브라우저 20+1과 독립 검토 2건이다. 팀 주소록 권한 위임과 실제 재시도 명령은 별도다.

## 검토 반영 (우선)

- W4 미확인 ID가 있으면 수동 입력과 이력에서 모두 다른 ID 조회 차단. 기존 reducer의 방어 동작 보존, 같은 ID GET 성공 또는 같은 ID 404 뒤 별도 명시 해제로만 새 시작 허용. 이력 선택 후 상세 응답은 scopeRevision, operationId, startedAt, items.length와 targetCount, snapshotHash 대조. 불일치·404면 상세와 이력 모두 무효화하고 미확인 ID 보존. 이전 비동기 응답으로 무효화가 취소되지 않게 한다.
- W3 get의 statusOnlyAuthErrors 옵션 또는 동일 동작 사용. W4 401/403은 취소·접기 후라도 기존 세션별 onAccessError에 전달, 이전 세션은 기존 셸 가드가 차단. 선택/목록 입력 변경 후 과거 조건 결과를 새 검색으로 오인하지 않도록 구분한다.
