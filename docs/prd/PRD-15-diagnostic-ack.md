# PRD-15 · 사업장 진단 확인과 담당자 인수

[#72](https://github.com/acc0mplish/Rete/issues/72) · [#64](https://github.com/acc0mplish/Rete/issues/64) · [사업장 진단](PRD-13-site-diagnostics.md)

내부 조직 콘솔에서 관리자가 해당 사업장의 명확한 진단 범위를 보고 확인한 뒤 자신을 담당자로 지정한다. 보고 지연과 수집 장애를 분리하고 확인 또는 인수로 진단을 숨기거나 복구로 처리하지 않는다. 외부 알림·실제 기기 조작·자동 종료는 범위 밖이다.

- 필터와 무관한 사업장 전체 상태는 현재 권한 내에서 서버가 계산한다. GET /api/management/site-reviews/{siteId}는 조직 관리자만 허용한다. 없는 사업장·범위 밖·현재 이상 없음은 404다. 응답 SiteReview는 {siteId, cause, affected, revision, acknowledgedBy, acknowledgedAt, owner, claimedAt}이다. cause는 기존 collection-outage 또는 report-delay, affected는 1 이상 정수, revision은 서버가 만든 불투명 64자 소문자 hex다. 나머지 네 필드는 초기 null, 내부 회원 ID와 서버 UTC 수신 시각으로 채운다.
- POST /api/management/site-reviews/{siteId}는 정확한 Origin·Host·세션·관리자·X-Rete-Scope-Revision과 application/json 및 본문 4096바이트 한도를 검증하며 본문 수신 후 재확인한다. 본문은 {action:"acknowledge" 또는 "claim",revision} 두 필드만 허용한다. 타인 지정은 허용하지 않는다. GET과 POST 모두 쿼리를 거부하고 보고 포트에서는 제공하지 않는다. 성공 응답은 같은 SiteReview다. registry.siteReview(member,siteId), registry.reviewSite(member,siteId,body)로 구현한다.
- 서버는 기존 수신 판정과 사업장 결속을 사용해 최초 조회와 쓰기 직전에 대상 범위를 다시 계산한다. 장애 시 영향 대상은 해당 사업장 전체, 개별 보고 문제는 지연·장기·최초 미보고만이다. 진단 기준은 사업장·원인·장애 확인 시각·해당 설치본의 결속과 상태·개별 지연에서는 해당 보고 순번까지 결정적 순서로 고정한다. 정상인 다른 기기의 보고와 분류 변경은 영향을 주지 않는다. 장애 선언이 해제됐다가 다시 선언되거나 설치본 이동·재등록 후 이전 확인이 부활해서는 안 된다.
- 상태는 미확인 → 확인 → 담당 인수 순이다. 확인 전 인수, 오래된 revision, 타인이 이미 인수한 상태의 재인수는 409다. 현재 revision으로 같은 행위자가 완료한 동작을 다시 요청하면 기록을 중복하지 않는다. revision은 동작 전후 달라진다. SQLite에서 상태와 행위·기준 해시·행위자·시각 기록을 같은 트랜잭션으로 보관한다. 동일 기준은 재기동에도 보존하고 이전 기준 이력은 보존하되 새 진단으로 승계하지 않는다.
- 기존 사업장 진단 항목에서 '사업장 전체 확인' 버튼을 누르면 GET으로 전체 진단의 원인·영향 수와 확인자·담당 상태를 먼저 보여 준다. 검색 결과의 부분 집계와 구분한다. 별도 버튼으로 확인하거나 직접 인수한다. 조회자와 미리보기에는 쓰기·확인 UI를 제공하지 않는다. 409·404·실패 시 재조회만 제공하며 성공을 추정하지 않는다. 401·403은 현재 세션의 기존 접근 오류 처리로 보낸다. 갱신·조건 변경·화면 이탈·계정 변경 시 이전 결과 폐기. KLIC 접근성·390px를 유지한다.
- W1 GH-101 integration/management/registry.mjs, registry/reviews.mjs, reviews.test.mjs 담당. W2 GH-101 server.mjs, server/, server.test.mjs와 client/management/inventory.ts, inventory.test.ts 담당. W3 GH-100 client/src/components/management/ 및 client/tests/management/ 계약·UI·렌더 검사 담당. W4 GH-101 integration/management/tests/acceptance/reviews.py 담당. 기본 setup.py의 운영자·조회자와 390px에서 실제 확인, 인수, 데이터 변경 후 409·재조회, 조회자 접근 거부를 검증한다.
- 계약은 Inventory의 선택 메서드 getSiteReview(siteId:string, request: LiveInventoryRequest & {readonly scopeRevision: ScopeRevision})와 reviewSite(siteId:string, body:{action:"acknowledge"|"claim", revision:string}, request: LiveInventoryRequest & {readonly scopeRevision: ScopeRevision})다. 둘 다 Promise<InventoryResult<SiteReview>>를 반환한다. 오류는 409 stale-review를 InventoryError에 보강한다. data-testid는 open-site-review, site-review, acknowledge-site, claim-site, reload-site-review다.

## 검토 반영

- 경로의 {siteId}는 원래 사업장 ID의 UTF-8을 패딩 없는 정규 base64url로 표현한다. 응답 siteId는 원래 문자열이다. 서버는 복호화 뒤 재인코딩 일치·UTF-8 유효성을 확인한다. 설정 ID나 다른 API를 변경하지 않는다.
- SQLite에 사업장별 장애 선언 세대를 저장한다. 기동 시 장애 시작·해제·확인 시각 변경·사업장 제거를 감지하고 새 세대를 부여한다. 기준 해시에 선언 세대와 현재 assignment.binding을 포함한다. 선언이 끊긴 적 없는 동일 설정 재기동은 유지한다. 확인·인수 행위자는 issuer, subject, 회원 ID 결합 해시로 비교한다.
- 쓰기는 관리자 권한 검증 → 현재 진단 재계산 → 진단 없음 404 → revision 대조 409 → 상태 전이 순이다. 현재 revision으로 원래 확인자가 재확인하거나 담당자가 재인수하면 기존 정보를 그대로 반환한다. 그 외 이미 완료된 동작은 409이며 다른 관리자의 최초 인수는 허용한다. 확인 후 인수 이전의 원래 확인자와 시각은 변경하지 않는다. 동일 revision 동시 인수 시 하나만 성공한다.
- W1은 동시 인수·재기동·이동 및 장애 재선언·회원 교체·감사 기록 실패 시 롤백을 검사한다. W4는 fleet.py --prepare의 server-fleet.json으로 s1의 두 기기 중 하나를 정상화한 뒤 이전 revision 409를 확인한다. 전체 정상화 후 404도 확인한다. 커밋 직후 POST 응답 유실과 GET 재조회 복구를 확인하며 자동 POST는 금지한다.
- 409는 기존 InventoryError의 다른 소비자에 영향을 주지 않도록 SiteReviewResult = InventoryResult<SiteReview> | {readonly ok:false; readonly error:{readonly status:409;readonly code:"stale-review"}}로 한정한다. 두 메서드 모두 Promise<SiteReviewResult>다. W2는 필요시 UI 타입을 type-only로 가져온다.
