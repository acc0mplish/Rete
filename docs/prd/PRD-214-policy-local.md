# PRD-214 · 로컬 거부를 반영한 정책 예상값과 권한 필요 보고

#65 관리자가 터미널·클립보드 초안에 보고된 로컬 설정을 함께 적용했을 때 예상되는 제한과 결정 출처를 확인한다. #60 기기 상세에서 권한이 필요한 모듈과 같은 순번의 유효 설정을 구별한다. 두 화면의 현재 보고·가정·실제 집행을 분리한다. 서버 요청·저장·승인·발행·개인 모드 변경 없음. KLIC 기존 구성 사용.

- W1 client/src/components/management/policyRuleSources.ts 단독. export function localProjection(item:PolicyPreviewItem):{action:PolicyAction;sources:(RuleSource|"local")[]}|null. 검증된 기존 응답에서 observation 없거나 local 또는 effective unknown이면 null. 로컬 deny면 deny, allow면 proposed 유지. 이 합성 결과와 값이 같은 조직·그룹·기기·로컬을 순서대로 모두 반환. 보고된 effective로 초안을 덮어쓰지 않는다.
- W2 같은 폴더 PolicyRuleSources.tsx 단독. PolicyRuleSourceFields 내 기존 표시 보존하고 ‘로컬 반영 예상값’ dd data-testid policy-local-projection 거부·승인 필요·허용·미확인. 확인 가능할 때만 data-testid policy-local-sources 결정 출처 모두 한글. PolicySourceFilter에 전체 기준 로컬 반영 예상값 4종 대수 data-testid policy-local-summary 및 로컬 설정 유지 가정, 실제 집행·권한 판단 불가 안내. 기존 선택·집계 보존.
- W3 client/tests/management/policyRuleSources.test.ts와 policyRuleSourcesView.test.ts 단독. 합성 강도 조합, 거부 동률, 미보고, 예전 보고 유효값과 차이, 요약 및 한글 SSR 검증.
- W4 client/src/components/management/PolicyFeatures.tsx 단독. 기존 모듈·판정과 교집합으로 기능 보고 상태 select data-testid policy-features-status. all, available, permission-required, policy-blocked, not-included, missing(null 전용). 기존 reportedFeatureLabels 사용. 초기화 포함, 전체 요약 기준 불변. 권한 필요 보고가 실제 OS 권한 변경이나 정책 거부의 증거는 아님을 안내.
- W5 client/tests/management/policyFeaturesView.test.ts 단독. W4 새 필터와 모든 상태 옵션·기존 행, 미보고 및 안내를 SSR로 검증. 기존 테스트 유지.
- W6 integration/management/README.md 단독. 양쪽 동작·한계·로컬 거부 동률·미보고 설명.
- 메인 합성 OIDC·mTLS 320px Chrome에서 로컬 거부·승인·미보고, 기능 보고 조건 교집합·초기화, 조회자 격리, 이전 요청 수 유지 검증. 실제 권한 변경과 정책 배포는 별도.
