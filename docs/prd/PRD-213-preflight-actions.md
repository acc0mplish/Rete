# PRD-213 · 일괄 설치 전 점검에서 현장 후속 조치 구분

#71 #66 관리자가 중복 집계되는 현장 사유와 별도로 각 설치본을 한 번씩 세고, 공간이 충분해도 운영체제 조치가 필요한 기기를 찾는다. 서버의 기존 읽기 전용 결과만 사용한다. 배포·복구·작업 성공·접속 가능 여부 판정, 재시도 대상 자동 선택, 요청 추가, 개인 모드 변경 금지.

- W1 client/src/components/management/preflightActions.ts 신규 단독. export type PreflightAction = "evidence"|"space"|"platform"|"unknown"|"none". export function preflightAction(item:BulkPreflightItem):PreflightAction 및 export function actionCounts(items:readonly BulkPreflightItem[]):Record<PreflightAction,number>. 우선순위는 점검 근거 없음(null 또는 suspended/outage/never/stale/missing), 공간 부족, OS 조치(windows/macos/linux), 진단 미확인, 해당 사유 없음. 기존 checkReasons 사용, 중복 사유 하나만 집계.
- W2 같은 폴더 PreflightActions.tsx 신규 단독. export function PreflightActions({items,value,onChange}) props readonly BulkPreflightItem[], PreflightAction|"all", (value:PreflightAction|"all")=>void. W1 전체 배타 집계 data-testid bulk-preflight-action-summary, 선택 data-testid bulk-preflight-action, 전체 all과 각 값 별 대수. export const actionLabels 키별 한글 '점검 근거 확인', '설치 공간 확보', '운영체제 조치', '진단 정보 확인', '해당 사유 없음'. 우선순위·다른 사유 상세 확인 및 설치 성공 판단 불가 안내. 기존 KLIC 스타일 재사용.
- W3 같은 폴더 BulkPreflight.tsx 단독. W2를 기존 전체 요약 다음에 배치. action 기본 all, 전체 초기화 포함. W1으로 기존 조건과 교집합, 표시 행 dl에 후속 조치와 W2 actionLabels 값 data-testid bulk-preflight-row-action. 원래 사유 모두 유지. 새 조회 시 조건 초기화, 기존 선택·배포 미리보기 불변.
- W4 client/tests/management/preflightActions.test.ts 신규 W1 테스트. 미보고·장애·정지·지연·누락·공간·3개 OS·복합·정보 미확인·사유 없음·100건 합계와 순서 보존.
- W5 client/tests/management/preflightActionsView.test.ts 신규 W2 Vite SSR 테스트. 선택 상태, 0 포함 전체 분포·우선순위 안내·전체 행 분류와 기존 복합 사유 표시 검증.
- W6 integration/management/README.md 단독. 분류 순서와 중복 집계 차이, 필터 교집합·초기화·한계 기술.
- 메인 Chrome 320px 합성 OIDC 및 Windows/Linux 보고 변경 전후, 복합 사유 중복 방지, 교집합과 초기화·추가 요청 없음 확인. 실제 설치·복구와 작업별 재시도는 미검증.
