# PRD-283 기능 보고와 유효 정책의 변경 전후 대조 (#60 #65)
관리자가 기능 상태와 유효 설정이 어떤 값에서 무엇으로 바뀌었는지, 비교할 수 없다면 어느 근거가 빠졌는지 기기 상세에서 바로 본다. 현재 조직 관리 조회 범위·기존 필터·개인 모드 보존. 실제 집행 또는 OS 권한을 추론하지 않는다.
- W1 client/src/components/management/policyTransitions.ts만. export function policyDeltas(rows: readonly PolicyFeatureRow[]) 반환 각 행 순서대로 {kind:TransitionKind,previous:PolicyFeatureRow|null,reason:"no-previous"|"gap"|"clock"|"current-missing"|"previous-missing"|null} 배열. 같은 모듈의 정확히 직전 순번만 비교. 없으면 같은 모듈 더 낮은 순번 존재 시 gap 아니면 no-previous. 다음 우선순위 시각 역전·유효하지 않은 시각, 현재 상태 또는 유효 설정 누락, 직전 상태 또는 유효 설정 누락. 비교 불가면 unknown·previous null, 가능하면 reason null 및 직전 행. 버전만 변경되면 same. 기존 policyTransitions는 이 결과의 kind로 위임, 기존 API 유지.
- W2 같은 폴더 PolicyFeatures.tsx만. 필터 전 전체 목록에서 W1로 계산 후 기존 transition 레이블 및 필터 유지. 각 행 dl에 '변경 전후' dd className=mgmt-policy-features__delta data-testid=policy-features-delta. 비교 가능 시 '순번 4 → 5', '기능 현장 권한 필요 → 정책 차단', '유효 설정 승인 필요 → 허용', '정책 버전 4 → 5'처럼 기존 한글 라벨로 전후 값 표시. 버전 누락은 미확인. 비교 불가면 사유만 표시 '직전 보고 없음'·'중간 순번 누락'·'수신 시각 대조 불가'·'현재 보고 근거 부족'·'직전 보고 근거 부족'. 과거 값 재사용 금지.
- W3 client/tests/management/policyFeaturesView.test.ts만. 실제 상세 SSR에 연속 순번 전후 값, 공백과 누락 등 비교 불가 사유·값 미표시, 조회 제한·갱신 시 미노출 검증. 기존 테스트 유지.
- W4 client/src/components/management/policyFeatures.css만. delta 안의 각 span 한 줄 단위, 긴 값 줄바꿈, KLIC 토큰·320px 유지. W2는 네 항목 각각 span 사용.
- W5 client/tests/management/policyDeltas.test.ts 신규만. W1 사유 우선순위·다른 모듈 격리·동일 시각·버전만 변경·필터 이전 계산·입력 불변성 및 기존 API 일치 검증.
- W6 integration/management/README.md만. 전후 값과 사유, 필터 기준, 권한·실제 집행 판단 한계 설명.
단계 A W3만, 메인이 원본 해시와 실패를 확인하면 나머지 병렬 배정. 합성 320px OIDC mTLS에서 필터로 직전 행이 숨겨져도 대조 및 새 보고 갱신 확인. 실제 OS 설정 변경은 하지 않는다.

## 검토 반영
no-previous는 '조회 범위 내 직전 보고 없음'으로 표시하고 W3에서 가장 오래된 행이 1보다 큰 순번이어도 이 문구를 확인한다. 시각 역전은 SSR, 잘못된 시각은 단위 검사로 확인한다.
