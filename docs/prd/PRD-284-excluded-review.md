# PRD-284 배포 미리보기에서 처음 제외된 기기 재점검 (#70 #66)
후보가 있는 기존 후속 보고 조회에서 처음 제외된 기기의 현재 사유도 확인한다. 원래 후보·단계·분모는 절대 변경하지 않는다. 추가 조회나 설치, 자동 확대, 복구 판정은 없다. 기존 전체 제외 시 조회 비활성 및 개인 모드 유지.
- W1 client/src/components/management/rolloutExclusions.ts 신규만. export function rolloutExclusions(original: BulkPreflightPage, current: BulkPreflightPage): ExclusionRow[] | null. rolloutFollowup 검증과 동일한 전제(필요 시 호출) 및 rolloutPlan 활용. 최초 제외 행만 원래 순서로 {id,generation,before:RolloutReason,after:RolloutReason|null,kind:"candidate"|"same"|"different"|"generation"} 배열 반환. 세대가 바뀌면 generation, after null로 새 사유 노출 금지. 동일 세대일 때 현재 제외 아님은 candidate, 제외 사유 유지·변경은 same·different. 첫 사유와 현재 사유를 비교할 뿐 새 보고를 단정하지 않는다.
- W2 같은 폴더 RolloutRecheck.tsx, RolloutRows.tsx(REASONS export만), 신규 RolloutExclusions.tsx 단독. readRolloutRecheck ready에 result와 별도로 exclusions:ExclusionRow[] 추가, null이면 error. ready에서만 1건 이상일 때 기존 결과와 별도 영역 표시, requestNumber로 초기화. data-testid=rollout-exclusions className=rm-rollout-exclusions, 제목 '최초 제외 기기 재점검'. 기존 후보에 자동 추가하지 않음, 새 보고·설치 성공이나 복구를 보장하지 않음 명시. select rollout-exclusions-filter 값 all/candidate/same/different/generation와 대수, row rollout-exclusions-row에 ID·기존 세대·이전 사유와 현재 사유 또는 '후보 조건 충족'·'등록 세대 변경' 표시. 10행과 더 보기, 선택 시 10행 초기화, 빈 상태. 기존 REASONS 재사용. 기존 후보만 있을 때 UI 유지.
- W3 client/tests/management/rolloutRecheck.test.ts만. 기존 readRolloutRecheck 경유 ready의 exclusions 증거·동일 세대 조건 개선·세대 변경·제외 사유 변경과 원래 후보 고정 검증. 새 함수 직접 import 금지. 원본 assertion 실패 필요.
- W4 client/src/components/management/rolloutFollowup.css만. .rm-rollout-exclusions 아래 KLIC 토큰, 긴 ID·select·ul li·button 줄바꿈 및 초점·320px 대응.
- W5 client/tests/management/rolloutExclusions.test.ts 신규만. 120대 중 8대 제외, 재점검 4종, 순서·세대·범위·잘못된 증거·시각 역전·중복·빈 결과와 입력 불변성 검증.
- W6 integration/management/README.md만. 사용법과 분모 고정·조회 조건·근거 한계 설명.
단계 A W3 단독. 원본 실패 및 해시 확인 후 나머지 병렬. 메인 320px OIDC mTLS 120대 후속 조회와 후보 고정 확인. 독립 검토 후 통합.
검토 반영. 메인이 별도 12대 제외 브라우저 시나리오로 더 보기와 필터·재조회 시 10행 초기화, 빈 결과를 검증한다. W2 더 보기 버튼 testid rollout-exclusions-more.
