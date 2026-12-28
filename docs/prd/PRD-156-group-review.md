# PRD-156 · 기기 그룹 변경 전 조회 설정과 팀 공유 대조 (#101, #63, #55)

격리된 조직 콘솔에서 관리자가 최대 100대의 변경 전후를 검토할 때 서비스별 설정 수 감소와 증가, 팀 주소록 공유 해제 예상 기기를 찾아 원래 행으로 이동한다. 기존 수동 영향 조회 결과만 사용한다. 사용자 권한·지원 세션·정책 적용·서비스 주체 동일성은 판단하지 않는다. 기기 그룹과 사용자 팀을 구분한다. 저장·승인·서버·개인 모드 변경 없음.

- 변경 기기만 대상으로 자산, 정책, 보고 확인 작업별 설정 수 감소와 증가를 각각 집계한다. 같은 기기가 여러 조건에 해당할 수 있다. 세 항목이 전부 같아도 그룹이 바뀌면 별도 '설정 수 동일'로 표시하고 설정 주체가 같다는 뜻이 아님을 안내한다. 그룹 변경 없는 기기는 별도 집계. 팀 공유 수신 시에만 그룹 변경으로 해제 예정인 공유가 1건 이상인 기기 수를 표시한다. 건수와 대수를 혼동하지 않는다.
- 기존 전체 행·집계·주의 문구를 유지한다. 조건별 details에 기기 ID 버튼을 원래 순서로 표시하고 선택 시 해당 행에 초점 이동. 0대는 비대화형 표시. 모든 버튼 type=button, 폼 제출·통신·URL 변경 금지. 결과 재조회·취소 시 초기화. KLIC 계층, 320px, 키보드 지원.
- 소유권 (client/src/components/management/ 기준)
  - W1 groupReview.ts 순수 함수 export function groupReview(page: GroupImpactPage, includeTeamShares:boolean): readonly GroupReviewBucket[]. export type GroupReviewKey 리터럴 순서 inventoryDown,inventoryUp,policyDown,policyUp,watchesDown,watchesUp,equal,unchanged,shares. export type GroupReviewBucket={readonly key:GroupReviewKey;readonly ids:readonly string[]}. shares 미요청 시 버킷 자체 제외.
  - W2 GroupReview.tsx named export GroupReview({page,includeTeamShares,onJump}) 필수 타입 GroupImpactPage, boolean, (id:string)=>void. groupReview 호출. section.rm-group-review[data-testid=group-review] 안에 안내·버킷. details 또는 0대 p에 data-testid="group-review-키", summary와 p에 이름 및 N대, 기기 버튼은 bdi ID. groupReviewLabels.ts의 groupReviewLabels[key] 사용. ./groupReview.css import.
  - W3 GroupImpact.tsx GroupImpactResults에만 통합. 기존 ul 바로 앞 GroupReview, includeTeamShares===true, 각 li tabIndex=-1과 지역 ref로 해당 행에만 focus. 전역 DOM 검색 금지. 기존 행·동작 유지.
  - W4 client/tests/management/groupReview.test.ts node:test 순수 함수 경계, 혼합 증감, 순서·중복, 동일·미변경·공유 및 100대.
  - W5 client/tests/management/groupReviewView.test.ts Vite SSR GroupImpactResults 통합, 미요청 공유 숨김, 버튼 유형·0대·모든 행·노출 최소화 검증.
  - D1 groupReviewLabels.ts export const groupReviewLabels: Record<GroupReviewKey,string> 한국어 라벨.
  - D2 groupReview.css KLIC 토큰·320px·버튼과 행 포커스.
- 메인 검증은 실제 합성 OIDC·팀 공유와 서비스 조회 전후, 클릭 무통신·초점, 오류·취소, 테스트·타입, 독립 검토와 통합 후 전체 검사.
