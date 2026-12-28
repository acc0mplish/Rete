# PRD-160 · 설치 예정 자산에서 사업장별 사전 승인 이력 확인 (#101, #57, #64)

관리자가 등록 대기 목록을 떠나지 않고 설치 예정 행에서 해당 기기 ID와 현재 사업장이 모두 일치하는 사전 승인·철회·무효화 기록을 확인한다. 이미 등록된 상세의 기기 ID 전체 조회 동작은 보존한다. 기존 격리 환경의 읽기 API만 사용한다.

- 조직 권한 관리자, enrollmentAuditSupported===true, listEnrollmentAudit 구현, 세션 범위 내 사업장, 유효한 기기 ID, planned 및 generation===null 요건 모두 필요. 후보 미설정도 과거 기록 조회 가능. 모든 stage가 혼합된 목록도 동일하게 행별 판단. 클릭 전에 조회 금지.
- 기존 useEnrollmentAudit에 device와 site를 고정한다. 20건 페이지 이동·첫 페이지 재시도·만료·401/403 및 필터 교차 검사를 유지한다. 다른 사업장으로 넓히지 않는다. 지문 끝 12자리만 표시한다. 이력에는 세대가 없어 현재 후보·승인 효력·등록 완료를 증명하지 못한다고 명시한다. 기존 사이트 전체 이력·상세 조회는 변경하지 않는다.
- 기존 selection에 audit 추가. 한 번에 한 행만 열고 닫기·검색 편집·페이지 전환·세션 갱신·검토/예외 패널 열기 시 이전 내역 제거. 검토/예외 작업 중에는 이력 버튼을 숨겨 입력을 날리지 않는다. 제출·저장·등록·권한 변경 금지. 기존 KLIC 컴포넌트 사용. 좁은 화면과 키보드 지원.
- 소유권 client/src/components/management/ 기준
  - W1 DeviceApprovalHistory.tsx 내부 ApprovalList를 named export로 공유. 기존 props에 siteId?:string 추가. 전달 시 고정 site와 device 적용, 설치 예정 전용 한계 문구, 페이지 버튼 data-testid planned-audit-prev/next. 미전달 기존 동작 보존.
  - W2 PlannedAudit.tsx 신규 named export PlannedAudit({inventory,session,onAccessError,row,open,onToggle}) 타입 EnrollmentAuditReader, ManagementSession, (error:InventoryError)=>void, OnboardingItem, boolean, ()=>void. W4의 canReadPlannedAudit(inventory,session,row) 사용. aria-controls, expanded, type=button data-testid planned-audit-toggle. open일 때만 ApprovalList 마운트, id/사이트/조직/주체/scopeRevision 키. 표시 영역 data-testid planned-audit-panel.
  - W3 OnboardingQueue.tsx 단독. selection 통합, 공개키 승인 앞에 W2 연결. 검토/예외가 열리면 모든 이력 버튼 숨김. 기존 편집·예외·요약 가드 유지. D1이 OnboardingReader 범위 확장.
  - W4 plannedAuditAccess.ts 신규 export function canReadPlannedAudit(inventory:EnrollmentAuditReader,session:ManagementSession,row:OnboardingItem):boolean. 빈 ID·잘못된 형식·빈 사업장 차단. 사업장 ID 원문 일치. 기존 role·권한·지원 조건만 사용.
  - W5 client/tests/management/plannedAudit.test.ts 신규 node:test W4 범위·역할·단계·기기 ID·지원 플래그 경계 검증.
  - W6 client/tests/management/plannedAuditView.test.ts 신규 Vite SSR W2 열림·접힘·권한·비제출·한계 안내·조회 전 비노출 검증. vite.ssrLoadModule 결과 typeof 캐스트.
  - D1 useOnboardingQueue.ts의 OnboardingReader Pick에 listEnrollmentAudit만 추가.
- 메인은 Chrome 320px 합성 OIDC에서 동일 ID 타 사업장 배제, 20+1건, 교체·닫기·기존 상세, 타입 및 독립 검토 2건 검증. 개인 모드·운영 발급 제외.
