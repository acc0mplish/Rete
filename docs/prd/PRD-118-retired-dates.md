# PRD-118 퇴역 등록부 한국 날짜 조회 (#58 #61 #62 #101)
관리자가 현재 퇴역 상태인 설치본의 마지막 퇴역일을 한국 날짜로 좁혀 등록 이력과 대조한다. 재활성 기기는 제외. 보고·등록·권한 변경 없음. 개인 및 미리보기 기존 경로 유지.
- GET /retired 선택 파라미터 retiredFrom 및 retiredTo, 각각 독립 지정 가능. YYYY-MM-DD 실재하는 날짜(0001~9999), 공백·빈 값·중복·역전·잘못된 형식 400 invalid-query. 고정 UTC+09:00 날짜 양끝 포함. 클라이언트 로컬 시간대 독립. retiredAt만 필터하고 기존 범위 내 이력은 날짜로 자르지 않는다. 기존 q·site 교집합과 정렬, total 및 20개 페이지 전에 적용. 커서에 두 조건 결속, 같은 결과라도 조건 추가·제거·변경은 cursor-expired. 미지정 계약 유지.
- W1 integration/management/registry/retired.mjs 단독. 서버 필터와 커서 구현. UTC 시각 경계는 수치 비교, 연도 보정·윤년과 마지막 날 자정 포함 규칙 주의.
- W2 integration/management/retired.test.mjs 및 README.md 단독. 실제 DB 양끝·시간대·윤년·단일 조건·역전·중복·사업장 및 권한·재활성·이력·20+1과 동일 결과 커서 거부 검증. 관리자 문서 갱신.
- W3 client/src/components/management/contracts.ts RetiredQuery에 readonly retiredFrom?:string 및 retiredTo?:string, client/management/{retired.ts,inventory.ts,retiredDates.test.ts} 단독. retired.ts에서 export function validRetiredDates(query: Pick<RetiredQuery,"retiredFrom"|"retiredTo">):boolean. 무효 요청은 listRetired에서 전송 전 거부. 지정한 필드만 URL 포함. validRetiredPage에서 무효 날짜 조건과 범위 밖 retiredAt 거부. 어댑터 회귀 검사.
- W4 client/src/components/management/{RetiredInventory.tsx,useRetiredInventory.ts,retired.css}, client/tests/management/retired.test.ts 단독. KLIC 320px, 시작일·종료일 type=date data-testid=retired-from 및 retired-to. KST 기준·양끝 포함 및 이력 범위 안내, 유효하지 않으면 오류 표시 및 요청 금지. W3 validRetiredDates 재사용. 수정 중 조회 결과를 새 조건으로 오인하지 않도록 적용된 조건 명시. 적용 시 첫 페이지, 이전·다음·재시도 적용 조건 유지, 초기화 시 모두 해제. 기존 로딩·인증·세대 선택 유지. 회귀 검사.
- 메인 합성 OIDC HTTPS Chrome 320px에서 KST 자정 양끝과 검색·사업장 교집합, 20+1, 초기화·잘못된 요청·권한·세대 이력, 단위·타입 및 독립 검토 두 건.

## 검토 반영
- W3 listRetired 호출 시 요청 조건을 복사하고 URL 생성과 응답 검사에 동일한 스냅샷 사용. 비동기 변경 회귀 검사.
- W4 퇴역일과 이력 표시도 고정 UTC+09:00 적용. 과거 오프셋 변동과 무관하게 필터와 일치하는 날짜를 표시한다.

## 통합 검수 보완
- HTTPS 라우터 validEnrollmentQuery의 퇴역 분기에도 날짜를 허용하고 잘못된 값은 전달 전 거부. 온보딩 경로 격리. 문서는 integration/management/README.md에서 전체 API 경로로 설명.
- 등록 세대 비교는 기존 GenerationComparison을 재사용하고 retired 모드만 고정 UTC+09:00으로 렌더링한다. 별도 비교 컴포넌트를 복제하지 않는다.
