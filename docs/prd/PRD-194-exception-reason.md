# PRD-194 · 편입 대기 자산의 등록 예외 사유별 조회

#57 #58. 조직의 등록 대기 목록에서 기기 식별·승인 대기·네트워크·설치·기타 사유를 조치 상태나 내 담당 조건과 함께 찾는다. 예정 자산을 실제 등록 기기 수에 넣지 않는다. 개인 사용·등록 승인·인증서·코드 발급·자동 재시도 변경 없음.

- GET onboarding 선택 reason=identity|approval|network|installation|other. stage=planned, collection 지정, exception=all|blocked|ready|scheduled|mine 필수. none과 동시 지정·중복·빈칸·기타 위반 400 invalid-query. reason 미지정 시 기존 응답 그대로. 지정 시 최상위 reason을 정확히 에코하고 해당 사유인 설정된 행만 반환. 기존 counts 유지. exceptionCounts는 기존 검색·사업장·수집·승인 조건과 사유 적용 후 exception 적용 전 집계(none=0). total은 최종 교집합. 권한·감사·결속 유지. 커서는 결과가 같아도 조건이 바뀌면 거부한다.
- W1 integration/management/registry/onboarding.mjs 단독. 상기 파싱·집계·페이지·커서·응답. 기존 검증과 전체 원본 예외 snapshot, auditQueue 유지.
- W2 integration/management/server.mjs와 registry.mjs 및 README.md 단독. HTTP 사전 검증과 /me onboardingReasonSupported:true를 기존 onboardingExceptionSupported와 같은 조건에서만 제공한다. 관리자 사용법과 집계·감사의 범위 문서화.
- W3 integration/management/onboarding-exceptions.test.mjs 단독. 실 DB로 사유 5종, 미설정 제외, 담당·조치·승인·수집 교집합, 잘못된 조합, 20+1 커서 조건 변경, 조회자 및 감사 검증. 기존 테스트 보존.
- W4 client/src/components/management/contracts.ts 및 client/management/{onboarding.ts,onboardingExceptions.ts} 단독. ManagementSession.onboardingReasonSupported?:true, OnboardingQuery 및 OnboardingPage에 readonly reason?: NonNullable<EnrollmentExceptionCommand["reason"]>. URL 마지막 reason. 명시 undefined/null 포함 잘못된 값·조합, 응답 키·에코·행 누락/혼입·none 양수·모순 집계 차단. 기존 요청 호환.
- W5 client/src/components/management/{OnboardingQueue.tsx,OnboardingExceptions.tsx,useOnboardingQueue.ts} 단독. 기존 예외 조회 가능하고 신규 플래그가 true이며 예외 선택이 빈 값·none이 아닐 때만 KLIC select data-testid onboarding-reason, 빈 값 전체 사유, exceptionReasons 재사용. dirty·페이지·새로고침·기존 상세 폐기 원칙, 예외 해제/none·단계 변경·초기화·지원 변경 시 사유 삭제. 사유 적용 후 집계임을 명시. scopeOnboardingPage의 기존 인자 뒤에 선택적 reason 추가, 지원 여부·응답 에코·행 일치 검증. 기본 동작 보존.
- W6 client/management/onboardingExceptions.test.ts와 client/tests/management/onboardingReason.test.ts 단독. URL·엄격 검증·집계·기본 호환, scopeOnboardingPage(page,session,cursors,exception,reason?) Vite SSR로 미지원·불일치 응답 거절 확인.
- 메인 320px Chrome 합성 OIDC로 사유·담당·재시도 교집합, 초기화, 구 서버·오류 복구 검증. 100대 운영 편입 시험은 별도다.
