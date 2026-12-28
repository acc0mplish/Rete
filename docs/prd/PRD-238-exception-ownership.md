# PRD-238 편입 대기 자산의 담당별 재시도 준비 현황

#57 #58 관리자가 등록 예외에서 내 담당·다른 담당자의 사유와 재시도 준비 상태를 동시에 좁힌다. 설치 예정 자산이며 실제 등록·담당 변경·재실행·개인 모드 변경 없음.

GET /onboarding 선택 ownership=mine|others. stage=planned, collection 지정, exception=all|blocked|ready|scheduled 필수. 기존 exception=mine 단독 유지, ownership과 mine/none 동시·중복·빈값·잘못된 값 400. reason과 함께 사용 가능. 설정된 예외 중 기존 state.mine 기준으로 좁히고 그 뒤 exceptionCounts 집계(none=0, mine이면 mine=active, others면 mine=0), 마지막으로 기존 exception 적용. counts 보존. 요청 시에만 최상위 ownership 에코. 커서에 별도 태그 결속. 기존 감사 유지.
- W1 integration/management/registry/onboarding.mjs 단독. 위 파싱·결과·커서 구현.
- W2 integration/management/server.mjs, integration/management/registry.mjs, integration/management/README.md 단독. HTTP 사전 검증과 /me onboardingOwnershipSupported:true를 기존 onboardingReasonSupported와 같은 조건에서 제공. 운영 문서.
- W3 integration/management/onboarding-exceptions.test.mjs 단독. 실 DB 두 담당자, 사유·상태·담당 교집합, 미설정 제외, 동일 결과라도 커서 조건 교환 거부, 조회자·감사·오류 회귀.
- W4 client/src/components/management/contracts.ts 및 client/management/{onboarding.ts,onboardingExceptions.ts} 단독. ManagementSession.onboardingOwnershipSupported?:true, OnboardingQuery와 OnboardingPage에 readonly ownership?: "mine" | "others". URL·명시 undefined/null·조건·에코·행·집계 엄격 검증. 기존 동작 보존.
- W5 client/src/components/management/{OnboardingQueue.tsx,OnboardingExceptions.tsx,useOnboardingQueue.ts} 단독. 지원 플래그 true 및 허용 예외 선택에서만 기존 KLIC select data-testid onboarding-ownership, 전체 담당(빈값)·내 담당(mine)·다른 담당자(others). 변경 시 이전 결과 폐기, 적용·페이지·초기화 유지. 단계 변경·허용 외 예외·미지원 시 제거. 집계 적용 범위 안내. scopeOnboardingPage 마지막 reason 뒤 선택 ownership 추가, 에코·지원·행 및 담당 집계 재검증.
- W6 client/management/onboardingOwnership.test.ts 및 client/tests/management/onboardingOwnership.test.ts 신설 단독. W4 요청 및 응답·집계 엄격성, W5 scopeOnboardingPage(page,session,cursors,exception,reason?,ownership?) Vite SSR 정상·오류와 미지원 검증.
- 메인 합성 OIDC HTTPS Chrome 320px에서 담당·사유·상태·초기화, 기존 오류와 페이지 검증. 실제 100대 등록률 시험은 별도.
