# PRD-331 사업장별 회수 상태에서 기기 조회 (#58 #71 #73)
퇴역 기기 사업장 집계의 양수 상태에만 해당 기기 조회 버튼을 둔다. 사업장명·ID·상태·대수로 접근성 이름을 구별한다. 권한 있는 기존 조회 안에서만 동작한다. 쿼리와 세대, 날짜를 보존하고 사업장 및 상태만 바꿔 첫 페이지를 조회한다. 미적용 양식 변경이 있으면 버튼을 비활성화하고 적용·초기화를 안내한다. KLIC 기존 스타일 및 좁은 폭, 개인 모드 보존. 서버 변경 없음.
A1 client/src/components/management/retiredDrill.ts 및 RetiredInventory.tsx 단독. export function retiredDrill(filters: Omit<RetiredQuery,"cursor">, draft: Omit<RetiredQuery,"cursor"> | null, rows: NonNullable<RetiredPage["recoverySites"]>, siteId: string, state: RetiredRecoveryState): Omit<RetiredQuery,"cursor"> | null. 필터 필드별 의미 비교(키 순서 무관), 집계·회수 둘 다 true, 기존 사업장 제한과 대상 행·상태 양수 검사. 새 객체로 반환. 입력과 조회를 동기화, 접근 가능할 때만 동작.
A2 같은 디렉터리 RetiredRecoverySites.tsx와 retired.css 단독. 기존 props 외 필수 props canDrill: boolean, onDrill: (siteId: string, state: RetiredRecoveryState) => void. data-testid="retired-drill-pending" 등 상태 접미사 사용. 숫자와 기존 안내 보존, 0은 버튼 없음. canDrill=false면 버튼 disabled 및 안내.
A3 client/tests/management/retiredDrill.test.ts 신규 단독. 순수 함수 계약·상태 3종·변경 중인 양식·무권한 형태·누락·0·불변성 검사.
메인은 OIDC 67대에서 다음 페이지와 변경 중 차단, 사업장·상태 동기화와 첫 페이지, 320px 및 CSS 200% 확인.
검토 반영. 메인은 매회 임시 OIDC·DB와 독립 Chrome 컨텍스트를 사용한다. 외부 출처를 차단하고 실제 프로필·운영 서버는 사용하지 않는다.
