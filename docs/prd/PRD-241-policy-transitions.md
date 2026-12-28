# PRD-241 기능 상태와 유효 정책의 연속 보고 변화

#65 #60 조직 관리자 기기 상세에서 같은 모듈의 이번 보고와 직전 순번을 비교한다. 기능 상태와 정책 유효값을 분리한다. 실제 OS 권한 변경·정책 배포·집행을 추정하지 않는다. 개인 모드와 API 유지.

- W1 client/src/components/management/policyTransitions.ts 신설 단독. export type TransitionKind="both"|"feature"|"policy"|"same"|"unknown". export function policyTransitions(rows:readonly PolicyFeatureRow[]): TransitionKind[] 입력 순서와 일대일. policyFeatureRows 전체 입력에서 같은 모듈의 sequence-1만 대조. 두 행의 status·effective 중 하나라도 null, 직전 순번 부재, 이전 수신 시각이 더 늦으면 unknown. 버전만 달라지면 same. 기능 상태와 유효값 변경만 각각 비교. 원본 불변.
- W2 client/src/components/management/PolicyTransitionFilter.tsx 신설 단독. named PolicyTransitionFilter props {value:TransitionKind|"all";onChange:(value:TransitionKind|"all")=>void}. KLIC 기존 필터 label·select data-testid policy-features-change, 전체와 5종. export const transitionLabels로 both '기능·유효 설정 모두 변경', feature '기능 상태만 변경', policy '유효 설정만 변경', same '변화 없음', unknown '비교 불가'.
- W3 client/src/components/management/PolicyFeatures.tsx 단독. 전체 행 W1 계산 후 기존 필터와 교집합. 기존 초기화에 포함. W2 렌더, 각 행 dl 끝에 '직전 순번 대비' dd data-testid policy-features-transition 및 transitionLabels. 안내에 미보고·순번 누락·시각 역전 비교 불가, 정책 버전만 변경은 상태 변화 아님 명시. 기존 문구·표시 유지.
- W4 client/tests/management/policyTransitions.test.ts 신설 단독. 두 모듈·순번 공백·미보고·시간 역전·동시각·버전만 변경·상태 전환·동시 변경·원본 불변 검증.
- W5 client/tests/management/policyFeaturesView.test.ts 단독. 실제 SSR에서 필터와 표시, 연속 보고·누락·기존 권한 격리 검증. 기존 검사 보존.
- W6 integration/management/README.md 단독. 관리자 안내 한 단락. 비교 기준과 한계 명시.
- 메인 합성 OIDC mTLS 320px Chrome에서 필터·새 보고·초기화·권한 및 정지 확인. 실기기 권한 변경 검증 별도.
