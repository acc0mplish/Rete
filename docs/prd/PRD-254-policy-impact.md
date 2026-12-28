# PRD-254 기기별 정책 예상 영향과 품질 우선순위 (#65 #127)

관리자는 터미널·클립보드 초안에 기존 로컬 설정을 반영했을 때 마지막 보고 유효값보다 더 제한되는지 확인한다. 기존 초안 비교는 유지한다. 기기 연결 품질의 경우 이미 검증된 정책이 별도로 제공됐을 때 기기·전역 선택보다 우선함을 한영 화면에서 확인한다. 관리 초안·기기 보고를 신뢰한 정책으로 사용하지 않는다. 개인 사용 흐름과 기존 호출 보존. 서버 정책 전달·서명 검증·배포·집행은 후속이다.

- W1 client/src/components/management/policyRuleSources.ts 단독. export type PolicyImpact="stricter"|"looser"|"unchanged"|"unverified" 및 export function policyImpact(item:PolicyPreviewItem):PolicyImpact. localProjection의 action을 item.effective와 비교. 거부 > 승인 필요 > 허용. 미보고 또는 unknown은 unverified. 로컬 거부와 과거 거부가 같으면 unchanged. 입력 불변.
- W2 client/src/components/management/PolicyPreviewResults.tsx 단독. 기존 결과 필터 끝에 stricter, looser, unchanged, unverified 선택지 추가. 기존 초안 비교와 구분해 '로컬 반영 후 제한 강화', '로컬 반영 후 제한 완화', '로컬 반영 후 동일', '로컬 반영 후 미확인'. 기존 출처 필터와 교집합, 새 미리보기 초기화. 전체 4종 대수 요약 data-testid policy-impact-summary, 각 행에 '기기 보고 유효값 대비' dd data-testid policy-impact로 짧은 판정 표시. 로컬 설정 유지 가정이며 실제 적용 여부와 구별. 기존 KLIC 스타일과 마크업 보존.
- W3 client/tests/management/{policyRuleSources,policyPreviewResults}.test.ts 단독. 모든 강도 조합·로컬 거부·미보고·동일·원본 불변·필터 및 요약 SSR 검증. 기존 테스트 유지.
- W4 client/src/components/ConnectionProfile.tsx 단독. desktopConnectionProfile 마지막 선택 인자 verifiedPolicy?: QualitySettings | null. 호출자가 해당 대상에 검증한 입력만 허용한다는 주석과 함께 기존 resolveQuality의 policy로 전달. 정책이 있으면 저장 기기 목록을 읽지 않는다. 기존 source policy 표시를 한영 '조직 정책 품질'과 기기·전역보다 우선한다는 설명으로 명료화. 전환 버튼 없음. 유효하지 않은 정책은 하위 설정으로 복귀 금지. 기존 호출과 OFF 동작 유지. 운영 입력 공급이나 저장 금지.
- W5 client/tests/connection-profile-view.test.ts 단독. 정책 우선권과 한영 안내·버튼 부재·사용자 프리셋 선택 시에도 동일·불량 정책 차단·기기 목록 미열람·정책 없음 호환·입력 불변 검증.
- W6 integration/management/README.md 단독. 관리자 미리보기의 두 비교 기준과 가정·출처·대수·제한 방향 및 미확인 설명. 실제 정책 발행·권한 추정 금지.
- 메인 320px OIDC·mTLS 합성 미리보기에서 로컬 거부·승인·허용·미보고 필터, 기기별 우선과 충돌, 조회자 차단과 추가 요청 없음 확인. 품질 정책 전달은 모의 입력으로 한정한다.

## 표시 계약
W2·W3 행과 요약은 '제한 강화', '제한 완화', '동일', '미확인'. W4·W5 strong 한영 '조직 정책 품질', 'Organization policy quality'로 기존 SSR 문구 기대값을 함께 변경한다.
