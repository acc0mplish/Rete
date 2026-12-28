# PRD-169 · 관리 홈에서 첫 보고 미수신과 수신 정지 구분 (#59 #61)
기존 시간 판정은 장애 중 보류될 수 있고 관리 보고 정지와 별개다. 관리자는 현재 필터 결과 전체에서 수신 이력과 관리 보고 정지를 교차 확인하고, 수신 이력 없는 기기만 좁혀 본다. 기존 조회 권한과 선택 해제 경로를 유지한다. 개인·접속·보고 수락·제어 권한 변경 없음.
- GET clients 응답에 선택적 receiptCounts={waiting,suspendedEmpty,received,suspendedReceived}. 모든 조건(status 포함)을 적용한 matching 전체에서 페이지 자르기 전 계산. lastReportAt===null이면 수신 기록 없음, reportSuspended===true이면 정지. 각각 미수신 수락 중·미수신 정지·수신 이력 수락 중·수신 이력 정지. 시간 상태 및 장애와 독립. 등록 예정 제외. 기존 서버 미지원 시 숨김.
- 홈 조회 결과에 KLIC 접이식 '보고 수신 내역'과 미수신 합계 표시. 펼치면 4개 값, 현재 결과 전체 기준, 수신 이력은 실시간 연결·정상 상태를 보장하지 않음 안내. 미수신 두 범주별 버튼만 제공. versionSource=unreported 및 reportMode=accepting 또는 suspended로 좁히며 기존 다른 조건 모두 유지. 0건·이미 같은 조건이면 비활성. 갱신 중 숨김. 자동 선택·추가 요청 금지.
- W1 integration/management/registry/page.mjs 단독. 위 집계 구현. 기존 집계·커서·정렬 보존.
- W2 integration/management/report-mode.test.mjs 단독. 4개 범주 혼합·권한 밖·예정 제외·페이지 공통·status, reportMode, versionSource, 검색 필터·빈 결과·첫 수신 후 변경 회귀.
- W3 client/src/components/management/contracts.ts에 ClientPage.receiptCounts? 읽기 전용 타입과 client/management/reportMode.ts 검증. validReportModePage에서 필드 부재 기존 동작 유지. 존재하면 mode 및 source 집계 필요, 정확한 4키·안전한 비음수 정수 합계 total, 페이지별 관측 하한·요청 모드 및 버전 출처와 모순 금지. 각 모드 및 unreported/보고 존재 대수는 기존 상위 집계 이내. invalid는 false. 401/403 우선 유지.
- W4 client/management/receiptCounts.test.ts 신규. W3 validReportModePage 대상 경계·호환·필터·부분 페이지·모순 검증.
- W5 client/src/components/management/{ManagementHome.tsx,ReceiptCounts.tsx,receiptCounts.css} 단독. named export ReceiptCounts({data,filters,onFiltersChange}) 타입 ClientPage,ClientFilters,ManagementHomeProps["onFiltersChange"]. 조건 충족 시만 표시, 기존 조회 결과 근처. details data-testid receipt-counts, 버튼 receipt-waiting / receipt-suspended-empty. 기존 KLIC 계층·키보드·320px, 특수 문자 및 긴 수치. 기존 선택 해제와 검색 흐름 유지.
- W6 client/tests/management/receiptCountsView.test.ts 신규 Vite SSR W5 노출·미지원·4개 값·0건 및 같은 조건 비활성·비제출 테스트. vite.ssrLoadModule typeof 캐스트.
메인은 320px 합성 Chrome OIDC, 좁히기·권한 범위·선택 해제, 서버·관리 콘솔 회귀와 타입 검증.

## 검토 반영
- W3·W4 부분 페이지도 status=never-reported이면 수신 이력 합계 0, normal/delayed/long-unreported이면 미수신 합계 0을 강제한다. pending은 양쪽 허용. matchesVersionSourcePage가 선행하지만 validReportModePage가 단독 호출돼도 잘못된 상위 집계와 행을 안전하게 처리한다.
