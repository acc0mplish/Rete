# PRD-200 · 그룹 지연 후 수신 근거에서 남은 기기 확인

#72 #59 #71 · 조직 관리자 웹의 기존 조회 결과에서 아직 지연 중인 기기와 최초 보고 전 기기를 따로 확인한다. 현재 집계와 최근 24시간 수신 이력을 합산하지 않는다. 목록 진입 시 현재 권한과 상태로 다시 읽는다. 경보 종료·발송·작업 실행·개인 모드 변경은 없다.

- W1 client/src/components/management/recoverySummary.ts 단독. export function recoverySummary(page:GroupRecoveriesPage) 반환 null 또는 {late:number,never:number,matching:number,hidden:number,targets:Array<{status:"delayed"|"long-unreported"|"never-reported",count:number}>}. device 지정·수집 장애·impact 없음은 null. 검증된 페이지 입력. late는 delayed + longUnreported, never는 별도. matching은 phase 대상 counts 합계, hidden은 해당 합계에서 items.length를 뺀 수. targets는 위 순서의 양수만. 정지·미래 시각 제외.
- W2 같은 폴더 RecoveryNextSteps.tsx 단독. export function RecoveryNextSteps({page,onBrowseClients}) 타입 GroupRecoveriesPage 및 선택적 OrganizationViewProps["onBrowseClients"]. W1 null이면 미표시. data-testid group-recovery-next에 현재 지연 합계와 최초 미보고를 따로, 선택 단계에 해당하는 24시간 근거 중 미표시 대수도 구분. 경보 종료 단정 금지. 콜백 있고 targets 있을 때만 현재 기준 재조회로 수가 달라질 수 있음 안내와 각 상태별 기기 보기 org-button type button data-testid group-recovery-browse-STATUS(실제 status 사용). 클릭 시 onBrowseClients(page.siteId,page.groupId,{status,reportMode:"accepting"}). KLIC 기존 스타일, 좁은 폭 준수.
- W3 같은 폴더 GroupHealth.tsx와 GroupRecoveries.tsx. 기존 onBrowseClients를 선택적으로 GroupRecoveries와 패널 및 GroupRecoveriesResults까지 전달, impact dl 바로 뒤 W2 렌더. 기존 404·권한·필터 초기화 보존.
- W4 같은 폴더 contracts.ts 및 ManagementShell.tsx. GroupBrowseFilter 중 status 분기에만 선택 reportMode?:"accepting" 추가. 목록 초기화에서 해당 값이 있을 때만 전달. 기존 status 단독이나 정책·기능·사업장·그룹·권한 확인 보존. API 변경 없음.
- W5 client/tests/management/recoverySummary.test.ts. W1 순수 계산, 20대 중 19대 연속 수신과 지연 1대, 정지·보류·최초 미보고 분리, 20건 상한과 단계, null 조건 검증.
- W6 client/tests/management/recoveryNextSteps.test.ts. Vite SSR 기존 groupRecoveries.test.ts 참고. W2 실제 GroupRecoveriesResults 내 표시 확인, 콜백·장애·기기·0건 및 양수 상태별 버튼과 비표시 수, 렌더링 중 요청 없음 확인.
- 메인 합성 OIDC·mTLS Chrome 320px와 실제 목록 쿼리 대조. 기존 권한과 수집 장애·감사 실패 차단 회귀 검증. 실제 운영 경보·통지와 대량 작업은 별도다.
