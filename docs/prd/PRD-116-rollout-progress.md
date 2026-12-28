# PRD-116 목표 미달 기기 후속 버전 추적 (#70 #61 #101)
최초 후보와 후속 보고를 대조할 때 목표 미달 중 버전 하락·동일·상승을 구분한다. 업데이트 성공·실패나 롤백 원인 단정 금지. 기존 최초 단계와 판정 유지, 추가 통신·저장·실행 없음.
- W3 client/src/components/management/rolloutProgress.ts 및 client/tests/management/rolloutProgress.test.ts만. export type RolloutProgress = "lower" | "same" | "higher" | "unknown"; export function rolloutProgress(row:FollowupRow):RolloutProgress|null. outcome이 below 아닌 행은 null. validVersion 검사 후 before 대비 after SemVer 우선순위로 비교, 메타데이터 무시, 임의 길이 숫자 정밀도·프리릴리스 순서 보존, 누락·무효 unknown. 기존 비교 구현 있으면 재사용. 경계 회귀 검사.
- W4 client/src/components/management/RolloutFollowupView.tsx 및 rolloutFollowup.css, client/tests/management/rolloutProgressView.test.ts만. 최초 전체 중 미달 하락·동일·상승·비교 불가 대수 요약, 해당 행에 표시. 후속 결과 below 선택 시에만 추가 select data-testid=rollout-progress-filter 값 all/lower/same/higher/unknown. testid rollout-progress-summary, rollout-progress-row. 기기 검색과 교집합·10개씩 더 보기 초기화·다른 결과 선택 시 초기화. 원래 단계별 합계 유지, 기준과 빌드 메타데이터 제외 안내, KLIC 320px. SSR 회귀 검사.
- 메인 합성 OIDC·mTLS Chrome, 2인 독립 검토.

## 검토 반영
- 메인 Chrome에서 미달 11대 이상, 검색 교집합, 더 보기 초기화, 다른 결과 선택 후 미달 복귀 시 all 복원 검증.
