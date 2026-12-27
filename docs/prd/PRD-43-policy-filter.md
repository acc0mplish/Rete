# PRD-43 조직 전체 목록에서 보고된 정책 찾기 (#61 #65 #62 #101)

조직 관리자는 기기 목록의 현재 페이지 밖에서도 단말이 보고한 터미널·클립보드 유효 설정을 찾고 기존 기기 상세로 이동한다. 보고값은 정책 발행·집행 증명이 아니다. 기존 정책 미리보기와 동일한 가시성만 허용한다. 신규 명령, 설정 변경, 개인 화면·서비스 토큰 권한 변경 없음.

## 계약 및 분담

- W1 서버 단독 integration/management/registry.mjs, registry/page.mjs, server/http.mjs, 필요시 registry/policy-filter.mjs (모두 integration/management 하위). GET clients 선택적 단일 policyReport 쿼리. 정확히 terminal 또는 clipboard.text-image 뒤에 콜론과 allow, approval_required, deny, unknown 중 하나. 중복·빈 값·그 외 400. 유효 요청은 admin만 허용, 나머지 403. 기존 기본 응답 그대로, 필터 요청 시에만 페이지 최상위에 동일 문자열 policyReport와 각 행에 동일 문자열 policyReport 추가. 허가된 현재 기기만 대상으로 policyObservations.readMany 일괄 사용. 현재 세대·결속·최신 순번의 normal 보고이며 정지·사업장 장애가 없을 때만 effective 사용. 나머지와 미보고는 unknown. 원본, local, 버전, 키 노출 금지. site/group/q/os 이후 reportModeCounts 이전 필터링. 이후 모든 집계·페이지·사업장 기기 진단과 total은 필터 반영. planned 0. 기존 장애 collection은 기존 범위 유지. cursor에 조건 및 결과 스냅샷 결속. 기본 요청 조회 비용 유지.
- W2 단독 integration/management/policy-filter.test.mjs. 실제 임시 registry와 validClientQuery 테스트. 유효/오류/중복·admin과 viewer·사업장 격리·현재 보고와 결측·기능별 차이·정지/장애·후속 보고 누락 및 커서·복합 필터/집계·기본 응답 불변 검증. 합성 데이터만 사용.
- W3 단독 client/src/components/management/contracts.ts, client/management/inventory.ts, client/management/policyFilter.test.ts 및 필요시 client/management/policyFilter.ts. contracts.ts에 export const POLICY_REPORTS (8개 조합 readonly tuple), export type PolicyReport, ClientFilters와 ClientQuery에 policyReport?: PolicyReport | null, DeviceRow와 ClientPage에 policyReport?: PolicyReport. export function matchesPolicyPage(filters: Pick<ClientFilters,"policyReport">, page: ClientPage): boolean. 요청 시 허용 값, 페이지 및 모든 행 일치, planned 0을 검증. 미요청은 예상 밖 정책 값 거절. clientQuery에서 null 생략. inventory.listClients 직렬화 및 불일치 실패 처리. 기본, 조합, 무시된 조건, 잘못된 행 테스트.
- W4 단독 client/src/components/management/{ManagementShell.tsx,ManagementHome.tsx,querySelection.ts,useFleetSelection.ts,PolicyReportFilter.tsx} 및 client/tests/management/policyFilter.test.ts. canAssign && inventory.previewPolicy 가능한 조직 관리자만 기존 필터 영역에서 KLIC 기반 select(data-testid=policy-report-filter) 제공. 기본 전체와 한글 8개 선택지, 보고값의 한계와 미확인 의미 명시. 기존 필터·목록/상세 이동·초기화·선택 초기화 준수. 기존 reportMode와 같이 일반 조회와 전체 선택의 매 페이지에서 W3 matchesPolicyPage 검증하고 실패 시 선택 해제. 권한 없는 상태로 필터 유지·요청 금지. SSR 또는 선택 회귀 테스트 추가. 신규 CSS 필요시 기존 필터 클래스 재사용.
- 작업자는 위 소유 파일만 변경한다. 메인이 테스트와 좁은 화면 확인, 독립 검토 및 통합 수행. 개발용 관리 서버 대상. 실제 배포·기기 강제 집행은 범위 밖이다.

## 적대 검토 반영 (우선)

- W1 커서 asOf는 원래 정렬용으로 고정하지만 정책 가시성은 매 요청 현재 시각 기준으로 재판정. 3분 경과 등 결과 변경 시 400 cursor-expired. 비관리자 정책 요청은 커서 검증보다 403 우선.
- W2 3분 경과에 따른 커서 만료, 관리자 커서의 비관리자 정책 요청 403, 필터 변경·제거 후 커서 400 테스트 추가.
- W3 contracts.ts에 export const POLICY_UNAVAILABLE = {ok:false,error:{status:503,code:"unavailable",policyMismatch:true}} as const 및 해당 503 InventoryError에 선택적 policyMismatch?: true 추가. inventory와 W4 모두 미요청 응답의 예상 밖 값 포함 모든 정책 불일치에 이 결과를 사용. 기존 일반 장애 처리 불변.
- W4 일반 목록과 전체 선택 모든 페이지에서 불일치 시 POLICY_UNAVAILABLE 사용. 미요청이어도 해당 오류면 기존 선택 해제. 활성 필터 오류에도 선택 해제. 일반 및 후속 페이지 불일치와 권한 소실 요청 차단, 선택 해제 회귀 검증 필수. W4 단위 검증 보완으로 메인이 합성 Chrome에서 실제 UI 검증.
