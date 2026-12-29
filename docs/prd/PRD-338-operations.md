# PRD-338 조직 중계 복구 대기 화면 (#72 #73 #59)
기존 /relay-alerts 5분 표본 조회 불변. 새 관리자 전용 GET /api/management/relay-incidents 쿼리·본문 금지, scopeRevision 인증. 정확히 {scopeRevision,asOf,items:[{pool,affected,failed,confirming,unknown,outage,suspended,lastFailureAt}]}. 두 시간은 서버 UTC ISO 밀리초, lastFailureAt<=asOf. pool 1..65535 정수 오름차순 중복 없음. affected 양의 안전 정수로 나머지 5개 상태(0 이상 안전 정수)의 합. 모든 허용 사업장 내 활성 등록 중 과거 중계 실패 뒤 아직 정상 보고 근거가 부족한 기기만 집계. 한 기기 한 상태. 정지 우선, 수집 장애, 미관측(표본 생략·5분 경과 등), 정상 확인 중, 최신 실패 구분. 중계 번호별 한 행. 운영자 확인·외부 통지·장애 종료 이력·실제 중계 진단은 범위 밖.
B1 client/management/inventory.ts와 relayIncidents.ts, client/src/components/management/contracts.ts 단독. Inventory.getRelayIncidents?(request: LiveInventoryRequest & {readonly scopeRevision: ScopeRevision}): Promise<InventoryResult<RelayIncidentSummary>>. 검증 함수 export function validRelayIncidentSummary(value: unknown): value is RelayIncidentSummary. 추가 필드·합계·정렬·시간·범위 엄격, 세션·취소 패턴 유지.
B2 client/src/components/management/RelayAlerts.tsx, RelayIncidents.tsx, relayIncidents.css 단독. ServiceOperations 안에 별도 관리자 중계 복구 대기 카드. 열기 전 호출 금지. 기존 카드 유지, 세션 교체와 동일 세션 포커스·지연 권한 오류 처리. 조회 시각과 5상태·중계 번호·영향 대수·마지막 실패 시각 KST, 허용 범위 및 보고 간격·2회 조건, 미관측과 복구 확정 차이를 한국어로 표시. KLIC·320px·CSS 200%. data-testid relay-incident-toggle, relay-incident-refresh, relay-incident-row, relay-incident-affected 및 상태 접미사 relay-incident-confirming 등. 빈 상태·오류·재시도 구분.
B3 client/management/relayIncidents.test.ts 신규 단독. 실제 inventory 호출 mock fetch로 계약·불일치·잘못된 합계·범위·권한·취소 등 검사.
메인은 임시 OIDC 및 mTLS, Chrome에서 반복 보고·정상 확인·생략과 수집 장애·조회 오류를 검증한다.
검토 반영. B2 ManagementShell.tsx의 마운트 조건에 신규 메서드 포함. 동일 세션 포커스 점검 시 카드와 조회값 유지, 카드 닫은 뒤 도착한 동일 세션 401/403은 셸에 전달, 세션 교체 시 이전 응답 폐기. 메인 Chrome 모의 지연 오류와 포커스 검증. B1·B3 새 메서드 호출은 기존 relayAlerts.test.ts처럼 client/management/inventory.ts의 inventory 사용.

## 세션 교체 회귀 검증
실제 웹 마운트는 client/management/main.tsx에서 동일 계정이라도 세션 리비전 변경 시 generation을 올려 ManagementShell 전체를 교체한다. 포커스 확인 도중에만 sessionRevision이 비어 있을 수 있으므로 이를 카드 키로 직접 사용하지 않는다.
1. 임시 관리자 세션에서 복구 대기 카드를 열고 창 포커스 재검증을 발생시킨다. 같은 세션의 카드는 열린 채 결과와 감사 조회 횟수가 유지돼야 한다.
2. 재조회 응답을 보류하고 /me 응답 헤더의 세션 리비전만 다른 32자리 16진수로 모의 교체한다. 계정·권한·조직·scopeRevision은 유지한다. 카드가 닫히고 기존 요청이 취소되는지 확인한다. 이전 401을 늦게 전달해도 새 세션은 로그인 화면으로 이동하지 않는다.
3. 같은 세션에서 카드를 닫고 이전 401을 늦게 전달하면 로그인 화면으로 이동한다.

메인 Chrome 실증에서 위 세 경우를 확인했다. 세션 리비전 변경과 지연 응답은 브라우저 안에서 모의했다.
