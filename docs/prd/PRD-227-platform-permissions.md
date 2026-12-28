# PRD-227 · 일괄 점검에서 화면 기록과 입력 제어 권한 구분

#67 #68 #69 조직 관리자가 macOS 화면 기록과 입력 제어 각각의 거부·재실행 필요·미확인을 구별한다. 목록 각 행에서 플랫폼 점검 필터에 해당하는 조건을 전부 표시한다. 필터는 보고 상태만 나타내며 운영체제 권한 요청, 설치·복구·재실행, 접속 판단, 추가 요청 및 개인 모드 변경은 없다.

- W1 client/src/components/management/platformSignals.ts 단독. 기존 8개 순서 유지 후 macScreenDenied, macScreenRestart, macScreenUnknown, macInputDenied, macInputRestart, macInputUnknown 순서로 추가. 기존 copyPreflight 통과·공간 상태 일치 macos의 screen과 input을 각각 denied, restart-required, unknown 매핑. granted는 추가 없음. 정지·장애·지연·누락 제외 유지.
- W2 PlatformSignalFilter.tsx 단독. export const SIGNAL_LABELS로 변경. macOS 화면 기록 또는 입력 제어 뒤 ‘허용 안 됨’, ‘재실행 필요’, ‘미확인’ 표시. 재실행 필요는 보고 시점 상태이고 현재 권한이나 실제 동작을 보장하지 않는다고 안내. 기존 KLIC와 Windows·Linux 안내 유지.
- W3 BulkPreflight.tsx 단독. 기존 플랫폼 필터와 같은 platformSignalsFor(item) 및 W2 SIGNAL_LABELS로 조건이 있는 행의 dl에만 dt 플랫폼 점검 항목, dd data-testid bulk-preflight-row-signals 전체 조건을 순서대로 한글 표시. 빈 조건을 정상·허용으로 추정하지 않는다. 기존 동작 보존.
- W4 client/tests/management/platformSignals.test.ts 단독. 기존 순서·macOS 제외 단언을 새 범위에 맞게 갱신하고 16조합, 잘못된 값·혼합 OS·정지·누락·상태 불일치·재보고 변화 검증. 기존 Windows/Linux 검증 보존.
- W5 client/tests/management/platformSignalView.test.ts 단독. 실제 SSR 기존 목록에 신규 6개 옵션·대수 확인, 복합 조건 기기별 표시·미표시 및 재실행 안내, 타 플랫폼 기존 동작과 무요청 검증.
- W6 integration/management/README.md 단독. 3개 플랫폼 점검 조건과 사용자 설치·승인 대기·권한 재실행 근거 차이, 중복 집계와 무요청 설명.
- 메인 합성 OIDC·mTLS 320px에서 두 기기 OS 변경과 권한 보고 변경, 이전 조건 제거·필터 교집합·초기화 및 요청 수 확인. 실제 OS의 권한 변경·로그인 전환·캡처·입력은 별도.
