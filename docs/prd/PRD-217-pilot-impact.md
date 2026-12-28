# PRD-217 · 시험군 보고 부족과 후속 영향

#70 #71 관리자가 최초 시험군에서 목표 재보고가 부족한 기기와 같은 그룹의 후속 검토 대상을 분리한다. 대상은 기존 rolloutFollowup이 만든 최초 후보만 사용한다. 설치·중단·재시도·승인 판단이나 추가 요청, 저장, 개인 모드 변경 없음.

- W1 client/src/components/management/rolloutPilot.ts 단독. export type PilotImpact={gaps:ReadonlySet<string>;affected:ReadonlySet<string>;groups:number}. export function pilotImpact(rows:readonly FollowupRow[]):PilotImpact|null. OS·아키텍처·목표 버전별 독립. 시험군(stage 0) 중 outcome !== met인 ID는 gaps, 해당 그룹의 모든 후속 단계 ID는 affected(후속 목표 충족도 포함), groups는 부족 그룹 수. 행 순서와 무관. 빈 입력·ID 중복·단계 0~3 정수 밖·그룹별 시험군 누락/5대 초과는 null. 원본 수정 금지.
- W2 같은 폴더 RolloutPilot.tsx 단독. export function RolloutPilot({impact,value,onChange}) impact PilotImpact|null, value "all"|"gaps"|"affected", onChange 해당 union 콜백. 기존 KLIC controls 내 label과 select data-testid rollout-pilot-filter, 전체·시험군 목표 미충족·영향받는 후속 후보. data-testid rollout-pilot-summary에 ‘부족 그룹 N개 · 시험군 미충족 N대 · 후속 후보 N대’. 같은 그룹 전체 후속 단계이며 설치 실패·실제 배포 중단·확대 승인 판정 불가 명시. null이면 필터 없이 대조 불가.
- W3 RolloutFollowupView.tsx 단독. 전체 result.rows로 W1 계산, W2 기존 controls 안 단계 필터 바로 다음 배치. 필터 교집합·초기 all·변경 시 10행 복귀, null이면 필터 무시, 전체 분모와 기존 행 순서·상태 보존. 재조회 시 기존 remount 사용.
- W4 client/tests/management/rolloutPilot.test.ts 신규 W1 순수 테스트. 112대 4/5와 107대 영향, 5/5 복귀, 4가지 미충족, 순서·그룹 분리·비정상 경계 검증.
- W5 client/tests/management/rolloutPilotView.test.ts 신규 Vite SSR W2와 실제 RolloutFollowupView 통합. 선택 상태·안내·null·초기 집계·전체 분모 확인.
- W6 integration/management/README.md 단독. 산정 방식과 120대 중 8대 제외·시험군 1대 대기·후속 107대 예시, 사용 한계와 미실행 범위.
- 메인 320px Chrome 합성 OIDC·mTLS에서 120대 대조, 필터 조합, 추가 요청 없음, 마지막 시험군 재보고 시 영향 해제 확인. 실제 15분 게이트·설치 결과와 자동 중단 검증은 별도.
