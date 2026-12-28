# PRD-233 그룹 보고 장애에서 정지 기기 분리 확인

#59 #72 조직 관리자 그룹 복구 화면에서 보고 정지와 수신 시각 보류를 지연 기기로 오인하지 않게 한다. 현재 범위에서 보고 정지 기기를 바로 조회한다. 보고 재개·경보 종료·전송 및 개인 모드 변경은 없다.

- W1 client/src/components/management/contracts.ts 및 ManagementShell.tsx 단독. GroupBrowseFilter에 별도 분기 {readonly reportMode:"suspended"} 추가. status가 없는 이 분기는 기존 사업장·그룹 범위와 기본 필터에 reportMode suspended만 적용. 이전 필터·권한 검증 유지.
- W2 client/src/components/management/RecoveryNextSteps.tsx 단독. 기존 summary 유효할 때만 impact.suspended 양수면 정지 중 보고를 지연과 별도 확인하도록 안내. 콜백 있으면 org-button type button data-testid group-recovery-browse-suspended '보고 정지 기기 보기 (N대)' 버튼으로 onBrowseClients(page.siteId,page.groupId,{ reportMode:"suspended" }). 기존 재조회 안내는 이 버튼만 있어도 한 번 표시. impact.pending 양수면 data-testid group-recovery-clock에 조회 시각 이후 수신 N대의 서버 시각·수집 기록 확인 후 재조회 안내, 링크 없음. 기존 동작 및 KLIC 준수.
- W3 client/tests/management/recoveryNextSteps.test.ts 단독. 기존 혼합 결과와 정지 단독·시각 보류 단독·콜백 없음·장애·기기 지정·0대·렌더 시 요청 없음 회귀. 기존 검증 의도 유지.
- W4 integration/management/group-recovery-impact.test.mjs 단독. 실제 레지스트리 동일 사업장·그룹의 정지 수와 reportMode=suspended 목록 동일성, 다른 그룹 제외·정지 해제 후 재조회 검증. 기존 서버 API 사용.
- W5 client/tests/management/recoverySummary.test.ts 단독. 정지와 시각 보류만 남은 경우와 연속 수신 19대·정지 1대 및 정상 재개 시 지연 대상과 이력 독립 검증. 기존 함수 반환 변경 없음.
- W6 integration/management/README.md 단독. 그룹 장애 대응에서 정지·보류·지연 구분과 조회 시점, 경보 종료 한계 한 단락.
- 메인 합성 OIDC·mTLS Chrome 320px 실제 목록 요청의 사업장·그룹·보고 정지 조건, 지연 조건 혼입 없음, 기존 조회 링크 검증. API·DB 변경 없음.
