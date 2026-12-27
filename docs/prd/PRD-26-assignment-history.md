# PRD-26 · 내 기기 분류 작업 조회와 조회 감사

#71·#64·#97. 관리자가 새로 로그인하거나 창을 닫은 뒤에도 본인이 수행한 분류 작업과 원래 결과를 다시 조회한다. 기존 SQLite 영수증을 읽으며 영수증이 없는 과거 작업을 추정하지 않는다. 서비스 토큰·CLI와 정책 배포는 이번 범위에 포함하지 않는다. 개인 화면과 미리보기는 유지한다.

- GET /api/management/assignment-receipts 는 인증된 조직 관리자와 X-Rete-Scope-Revision을 요구한다. 기존 개별 영수증 경로는 유지한다. 쿼리는 선택적인 device(유효 기기 ID 완전 일치), operationId(기존 소문자 v4 UUID), cursor뿐이다. 중복·빈 값·알 수 없는 키·잘못된 필터는 400 invalid-query, 위조·변경·5분 만료 커서는 400 cursor-expired. 두 필터는 교집합이다.
- 응답 ReceiptPage={scopeRevision,total,items,nextCursor}이고 ReceiptSummary={operationId,completedAt,targetCount,updated,snapshotHash}이다. 대상 ID·세대·순서를 기존 상세처럼 해시한다. 완료 시각 내림차순 후 operationId 오름차순, 페이지당 20건. 커서는 세션 범위·필터·현재 조회 가능 집합에 결속하고 무결성을 검증한다. actor_hash를 기존 발급자·주체·회원 ID 방식으로 대조하며 대상 전부가 현재 설정과 DB의 활성 ID·세대·지문·사업장·binding에 일치해야 한다. 한 대라도 범위 밖이면 작업 전체를 집계 전 제외한다. actor_hash·request_hash·binding은 반환하지 않는다.
- W1 GH-101 integration/management/{registry.mjs,registry/receipts.mjs,registry/receipt-history.mjs,receipt-history.test.mjs}. registry.receipts(member,params)와 기존 registry.receipt(member,id) 조회 성공 시 단일 트랜잭션에서 감사 행을 기록한다. 감사는 서버 UTC, 관리자 ID, 조직 ID, list 또는 detail, 상세일 때 operationId, 반환 건수만 허용한다. 감사 저장 실패 시 응답을 내주지 않는다. 조회 작업은 원래 분류 결과나 등록부를 바꾸지 않는다. 목록은 SQL 조회 수가 기기·영수증 수에 비례하지 않게 한다. 테스트는 다른 관리자·주체 교체·범위 변경·재편입·혼합 대상·필터·페이지·감사 실패와 비밀 미기록 포함.
- W2 GH-101 integration/management/{server.mjs,server.test.mjs}, client/management/{inventory.ts,inventory.test.ts,receiptHistory.ts}. HTTP 및 선택 메서드 listReceipts(query:ReceiptQuery,request:LiveInventoryRequest & {readonly scopeRevision:ScopeRevision}):Promise<InventoryResult<ReceiptPage>> 구현. ReceiptQuery={device:string,operationId:string,cursor:string|null}, 빈 문자열과 null 생략. 조회 응답의 정확한 키, 개수, 중복, 순서, 필터, 시간·UUID·해시·갱신 수·20행 잔여 분량 검사. 모순 503, 권한 오류 우선. 상세는 기존 getReceipt를 사용한다. GH-100 타입과 함께 검사한다.
- W3 GH-100 client/src/components/management/{contracts.ts,ManagementShell.tsx,OrganizationView.tsx,ReceiptHistory.tsx,useReceiptHistory.ts,receiptHistory.css}와 client/tests/management/receiptHistory.test.ts. 실제 관리자 조직 정보에서만 '내 분류 작업' 패널을 열어 조회한다. 기기/작업 ID 필터 적용·초기화, 총계·완료 시각·작업 ID·변경/동일 수·이전/다음·만료 복구. 열람 시 기존 getReceipt로 상세 재검증, 목록 요약과 작업 ID·기기 필터·시각·해시·수량 대조 후 기존 AssignmentReceiptView 재사용. 상세 404 또는 모순이면 결과를 버리고 재조회 안내. 같은 세션의 뒤늦은 401·403은 기존 세션 가드에 전달한다. 필터·페이지·계정·갱신·닫기 전환 시 오래된 결과를 폐기한다. KLIC 390px, 키보드 지원. testid history-toggle, history-device, history-operation, history-apply, history-reset, history-row, history-open, history-next, history-prev.
- W4 GH-101 integration/management/tests/acceptance/receipt_history.py. 신선한 setup.py --config server.json --chrome. 390px 실제 OIDC, 기존 receipts.py/replay와 fleet.py 사용. 관리자 21건 생성 후 재로그인해 20+1 페이지·필터·초기화·상세·원래 결과 대조, 조회자 및 익명 거부·가로 넘침·조회 후 분류 불변 검증. 합성 환경만 사용한다.

조직 관리자용이며 서비스 인증과 다른 관리자 작업 전체 조회는 별개다. 거부된 요청의 통합 보안 감사는 별도 범위다.

## 독립 검토 반영

- W2 목록은 operationId 필터만 검증한다. device 필터는 요약에 대상 ID가 없으므로 W1 서버와 W3 상세 열람 시 대상 목록에서 검증한다. W2는 커서 길이 512 이내와 가능한 잔여 분량, W3은 현재 페이지 번호를 사용한 기대 행 수·다음 커서 유무·커서 반복을 검증한다.
- W1은 GET 성공 감사 대상에 한해 BEGIN IMMEDIATE를 사용하고, POST 재전송 등의 내부 검증을 조회로 중복 기록하지 않는다. 상세 조회 건수는 반환된 작업 1건이다. W4는 재로그인 후 별도 두 번째 페이지에서 기존 21건을 재확인한다.
