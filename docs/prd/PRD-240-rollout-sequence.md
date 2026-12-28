# PRD-240 단계별 재보고 근거 부족과 영향 기기

#70 #71 최초 배포 후보의 OS·보고 도구 아키텍처·목표별로 가장 먼저 추가 확인이 필요한 단계와 이후 후보를 구분한다. 전체 후보 고정, 실제 설치 시작·실패율·서명·15분 판정·정책 집행·승인·자동 확대 없음. 기존 시험군 필터와 개인 모드 유지.

- W1 client/src/components/management/rolloutSequence.ts 신설. export function rolloutSequence(rows:readonly FollowupRow[]): SequenceImpact|null 및 export type SequenceImpact={groups:number; gaps:ReadonlySet<string>; affected:ReadonlySet<string>}. 원래 전체 후보에서 그룹별 stageEvidence 재사용. shortfall>0 또는 unresolved>0인 가장 이른 단계의 met 외 ID만 gaps, 해당 그룹의 모든 이후 단계 ID만 affected, 이런 그룹 수 groups. 39/40에 below 한 대만이면 해당 단계 통과가 아닌 수치 부족 없음, waiting 한 대면 추가 확인. 중복 ID, 빈 목록, 알 수 없는 outcome, 잘못된 단계·누락 및 5·20·40·나머지(전체 최대 120) 분할 위반은 null. 입력 순서 독립, 불변.
- W2 client/src/components/management/RolloutSequence.tsx 신설. named RolloutSequence props {impact:SequenceImpact|null;value:"all"|"gaps"|"affected";onChange:(value:"all"|"gaps"|"affected")=>void}. 기존 KLIC RolloutPilot 스타일. select data-testid rollout-sequence-filter 전체·첫 확인 단계 미충족 기기·이후 후보, 요약 data-testid rollout-sequence-summary '확인 필요 그룹 N개 · 우선 확인 N대 · 이후 후보 N대'. 첫 부족 또는 미확인 단계 기준과 실제 설치 실패·확대 승인 아님 안내. null이면 비교 불가만.
- W3 client/src/components/management/RolloutFollowupView.tsx 단독. 전체 result.rows 기준 W1 계산 및 W2를 기존 필터 옆에 연결. 기존 단계·시험군·결과·버전·검색 조건과 교집합, 변경 시 10건으로 초기화, 기존 분모 유지. null이면 새 필터 미적용.
- W4 client/tests/management/rolloutSequence.test.ts 신설. W1 112대 4/5→107, 19/20→87, 39/40 below와 waiting 구분, 중복·누락·순서·다중 그룹·최종 단계와 상한 검증.
- W5 client/tests/management/rolloutSequenceView.test.ts 신설. Vite SSR 실제 RolloutFollowupView에서 요약과 선택지, 잘못된 분할 비교 불가, 기존 분모·표시 10개·네트워크 요청 없음 검증.
- W6 integration/management/README.md 단독. 운영 안내에 첫 확인 단계와 후속 영향, 19/20과 39/40, 미확인 우선, 실제 배포 판정 한계 한 단락.
- 메인 합성 120대 OIDC mTLS Chrome 320px, 8대 제외, 107대와 87대 변화 및 필터 확인.
