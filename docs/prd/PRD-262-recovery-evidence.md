# PRD-262 정상 보고 기기와 지연 후 수신 근거 대조
#72 #59. 조직 관리자가 20대 중 19대의 두 번째 수신을 확인할 때 최근 지연 근거 없이 정상인 기기와 아직 지연 중인 기기를 구분한다. 같은 장애 소속이나 원인 해소를 추론하지 않는다.
- 전체 그룹의 동일 조회 기준 정상 = 24시간 내 지연 후 첫 수신만 + 연속 두 번 + 해당 기간 지연 후 수신 근거 없음. 선택 단계나 목록 상한과 무관한 서버 counts와 impact.normal 사용. 기존 미보고·정지·보류 대조 유지. 단건, 수집 장애, impact 없음에는 숨긴다.
- 다른 단계의 양수 대수 및 필터 해제(단계 선택 중이면 0건이어도 가능)를 버튼으로 제공한다. 같은 사업장·그룹을 새로 읽고 단계 선택기를 맞춘다. 조회 중 이전 근거 제거, 읽기 실패·권한 회수·감사 실패 기존 경로 유지. 무변경 GET, 개인 모드 및 API 계약 보존. 기존 KLIC org-button과 dl 사용.
- W1 client/src/components/management/recoverySummary.ts만. 별도 named export recoveryBreakdown(page: GroupRecoveriesPage) 반환 null 또는 { normal, observing, confirmed, withoutEvidence } 숫자. 음수·불일치(근거 합이 정상 초과) 방어. 기존 함수 계약 유지.
- W2 client/src/components/management/RecoveryNextSteps.tsx만. W1 함수 사용, optional onPhase?: (phase: GroupRecoveriesPage["phase"]) => void 추가. 대조 data-testid group-recovery-breakdown, 버튼 group-recovery-show-observing, group-recovery-show-confirmed, group-recovery-show-all. 현재 단계 버튼 제외, 콜백 없으면 버튼 숨김. 재조회 안내.
- W3 client/src/components/management/GroupRecoveries.tsx만. Results에 W2와 같은 optional onPhase prop 전달 및 패널에서 연결. 기존 read 사용.
- W4 client/tests/management/recoverySummary.test.ts만. W1 수치·경계·숨김·단계·상한 검증.
- W5 client/tests/management/recoveryNextSteps.test.ts만. 기존 렌더 방식으로 W2 표시·숨김·버튼 조합 검증. 실제 클릭은 메인.
- W6 integration/management/README.md만. 기존 관련 단락에 운영 예시, 범위·한계·재조회 설명 간결히 추가.
- 메인 합성 Chrome 320px에서 단계 재조회와 단건·감사 실패 검증, 관리 테스트와 타입 검사. 실경보 및 작업 재시도 검증 별도.
