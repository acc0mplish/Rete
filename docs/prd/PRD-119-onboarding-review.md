# PRD-119 설치 예정 자산의 공개키 사전 승인 상태 조회 (#57 #58 #61 #101)
관리자가 등록 대기열에서 후보 미설정·승인 대기·승인됨·철회를 구분하고 기존 상세를 열어 최신 상태를 확인한다. 사전 승인은 등록 완료나 접속 권한이 아니다. 개인·미리보기·기존 승인·철회·증명·코드 발급 절차 유지.
- GET /api/management/onboarding 선택 파라미터 review=all|missing|pending|approved|revoked. stage=planned 및 유효한 collection 필수, age 동시 불가. 잘못된 조합·빈 값·중복은 400 invalid-query. 미지정 기존 계약 유지. 지정 시에만 반환 각 행에 reviewState 필수 (all 제외 네 값). 현재 설정 후보 없음은 missing, 나머지는 기존 사전 승인 상세와 동일하게 현재 결속·조직별 지문 철회 우선. 공개키·지문·주체·리비전·코드 등 추가 노출 금지. 전체 counts는 종전 q·site만 적용한 집계. total과 20개 페이지는 추가 상태·수집 장애 교집합. 커서에 질의·결과·해당 후보 결속과 상태 결속. 관리자 및 사업장 범위 유지. 조회만 수행.
- W1 integration/management/{server.mjs,registry.mjs,registry/onboarding.mjs,registry/enrollment-review.mjs} 단독. HTTPS 가드와 DB 읽기 구현. 현재 허용된 후보만 일괄 조회, N+1 방지. 설정 결속 불일치는 안전하게 실패. 기존 권한·트랜잭션 유지.
- W2 integration/management/{server.test.mjs,onboarding-review.test.mjs,README.md} 단독. 실제 DB 네 상태·철회 재사용·승인 변경·다른 사업장·권한·조건 교집합·0건·20+1과 커서 무효·DTO 비노출 및 HTTPS 경로 검증. 한국어 문서.
- W3 client/src/components/management/contracts.ts 및 client/management/{onboarding.ts,onboardingReview.test.ts} 단독. export type OnboardingReview = "all" | "missing" | "pending" | "approved" | "revoked". OnboardingQuery.review?:OnboardingReview, OnboardingItem.reviewState?:Exclude<OnboardingReview,"all">. 요청 조합 검증, 명시한 경우만 URL과 행 키 허용, 일치·집계 상한 및 정확 필드 검증. 어댑터 회귀 검사.
- W4 client/src/components/management/{OnboardingQueue.tsx,useOnboardingQueue.ts,onboarding.css}, client/tests/management/onboarding*.test.ts 단독. stage=planned 및 기존 사전 승인 지원 관리자에만 select data-testid=onboarding-review, 기본 all. 적용 시에만 전송. 다른 단계·초기화에 제거, 기존 dirty 및 페이지·실패 동작 유지. 행에 data-testid=onboarding-review-state로 조회 당시 상태 명시. missing은 상세 버튼 숨김. 기존 counts 안내 보완. 상세는 반드시 별도 최신 조회. 변경 후 목록은 적용을 다시 눌러 갱신하도록 명시, 상세 내 증명·코드 흐름을 닫거나 중단하지 말 것. KLIC 320px 및 회귀 검사.
- 메인 합성 OIDC Chrome 320px 실제 승인·철회 전후 재조회, 20+1, 권한과 기존 대기열·단위·타입·독립 검토 2건.

## 검토 반영
- W1 /me에 onboardingReviewSupported: true를 enrollmentReviewSupported가 true인 경우에만 함께 추가. W2 관리자·조회자·후보 없는 경우의 플래그 회귀 확인.
- W3 ManagementSession.onboardingReviewSupported?: true 추가. W4 기존 사전 승인 조건과 이 플래그가 모두 있을 때만 선택기와 요청 활성화. 구서버는 review 생략, 기존 상세 유지. 호환 검사 포함.
