# PRD-163 · 최초 시험군과 후속 단계별 목표 재보고 대조 (#101, #70, #71)

관리자가 후속 보고 목록을 좁혀도 최초 OS·보고 도구 아키텍처·목표 버전·단계에 고정된 분모로 목표 충족 보고 부족과 확인 대상을 찾는다. 기존 검증된 RolloutFollowup만 사용한다. 실제 설치 실행, 승인·자동 확대, 전송·저장, 개인 모드 변경 없음.

- 최초 후보 그룹별 stage 0은 전원, 이후는 95% 초과의 제안 기준이다. 필요 대수는 stage 0에서 N, 이후 floor(95*N/100)+1. met만 충족이고 부족은 max(0,필요-충족). 필터·더 보기·최초 제외는 분모에 영향 없음. 19/20은 1대 부족, 39/40은 수치상 부족 없음. 0대는 산정하지 않는다.
- below는 설치 오류로 단정하지 않는다. waiting, unverified, changed는 각각 별도 기존 사유와 함께 합계 '추가 확인'으로 표시한다. 39/40이어도 미확인 한 대를 숨기지 않는다. 수치 충족은 승인 아님. 최초 조회는 설치 시작이 아니므로 15분, 실제 실패율, 패키지·서명·세션·보류·취소는 판정할 수 없고 다음 단계 자동 확대 없음. 수치 비교 문구와 제한을 한국어로 명시한다.
- 모든 단계 요약 유지, 해당 그룹·단계를 선택해 기기 목록을 좁힌다. 기존 결과·버전 변화·ID 검색과 교집합. 전체 복귀 시 단계만 해제. 변경 시 10건으로 초기화. 후속 재조회 시 상태 폐기. KLIC·320px·비제출·키보드 접근성.
- 소유권 client/src/components/management/ 기준
  - W1 rolloutStageEvidence.ts export function stageEvidence(rows:readonly FollowupRow[]): {total:number;met:number;required:number;shortfall:number;unresolved:number}|null. 빈 배열, 섞인 그룹·단계, 중복 ID, 잘못된 단계는 null. export function stageKey(row:FollowupRow):string JSON.stringify([row.os,row.arch,row.target,row.stage]).
  - W2 RolloutStageEvidence.tsx named export RolloutStageEvidence({rows}) readonly FollowupRow[] 단일 단계. W1 호출, data-testid rollout-stage-evidence, .rm-stage-evidence, 부족과 추가 확인 명시. 비교 불가 처리. named export RolloutStageNotice() 전체 공통 한계 안내. ./rolloutStageEvidence.css import.
  - W3 RolloutFollowupView.tsx W1 stageKey 사용. 기존 각 li 안 W2 단계 요약, 전체에 W2 안내 1개. W4를 기존 controls 안 첫 항목으로 연결. 단계 값 state는 string, 전체 빈 문자열. 검색·결과·변화 필터와 교집합 및 페이지 초기화. 기존 stage summary·테스트 ID 유지.
  - W4 RolloutStageFilter.tsx named export RolloutStageFilter({stages,value,onChange}) stages:ReadonlyMap<string,readonly FollowupRow[]>, value:string, onChange:(value:string)=>void. label과 native select data-testid rollout-stage-filter. 전체 value="", 단계별 map key value, OS_LABELS·아키텍처·목표·시험군 또는 후속 N단계 포함. 비어 있는 단계 제외. 단순 목록 보기만 변경.
  - W5 client/tests/management/rolloutStageEvidence.test.ts node:test 순수 함수 기준, 경계, 그룹·단계, 비정상 입력 검증.
  - W6 client/tests/management/rolloutStageView.test.ts Vite SSR 기존 RolloutFollowupView 통합 검증, 수치·추가 확인·단계 선택지·한계 문구. vite.ssrLoadModule typeof 캐스트.
  - D1 rolloutStageEvidence.css KLIC. 메인은 Chrome 합성 320px OIDC mTLS, 무통신·필터·재조회 및 타입, 독립 검토 2건, 통합 재검증.
