# PRD-149 그룹별 로컬 선택과 유효 정책 대조 (#65 #63 #61 #101)
조직 관리자가 사업장·그룹별 최신 수락 보고에서 터미널·클립보드 정책의 로컬 선택과 유효값이 다른 대수 및 근거 없는 대수를 확인한다. 차이는 규정 위반이나 배포 성공을 의미하지 않는다. 개인·미리보기·조회자·서비스·발행 및 집행 경로 변경 없음.
- GET /api/management/group-health?site=ID&policy=1. 기존 group 또는 breakdown=1과 조합 가능, group과 breakdown 병용 금지 유지. 중복·빈값·오류 400 invalid-query. 명시한 경우만 기존 확장 응답 최상위와 breakdown 각 행에 policyCounts:{terminal:{same,different,unknown},clipboard:{same,different,unknown}} 추가. 각각 음이 아닌 안전 정수. 모듈별 합계=total, same+different<=reports.normal. 그룹별 각 열 합계=전체. 기기·세대·시각·개별 정책값 추가 노출 금지.
- W1 integration/management/registry.mjs 및 registry/group-health.mjs, 필요시 새 registry/group-policy.mjs. 기존 관리자 범위·단일 트랜잭션·asOf·정상 보고만 대상. 정상 외 전부 unknown. 현재 결속 최신 report_history와 report_policy_observation 순번·시각·값 대조, verifyLatestPolicyReport 등 재사용. 최신 이력 SQL NULL 이행 예외는 보간 없이 unknown. 누락 모듈 unknown. 손상 및 불일치 503. 동일 시점 일괄 SQL, 그룹/기기별 추가 SQL 금지. 기본 조회 불변.
- W2 integration/management/group-policy.test.mjs 및 server.test.mjs. 실제 SQLite 및 HTTPS 두 모듈·정지·장애·미래·누락·미수집·손상·그룹 이동·0대·사업장 범위·권한·쿼리 호환 회귀.
- W3 client/src/components/management/contracts.ts 및 client/management/groupHealth.ts 단독. GroupHealthQuery.includePolicy?:true, export interface GroupPolicyCounts 위 구조, GroupBreakdownRow.policyCounts?:GroupPolicyCounts. 경로·응답 모드·정확 키·개별/열별 합계·정상 상한·안전 정수 검증.
- W4 client/src/components/management/GroupHealth.tsx 및 GroupBreakdown.tsx 단독. live canCompareGroups 전용 group-health-policy 버튼, 선택 그룹 있으면 단일 group+policy, 전체면 breakdown+policy. 기존 조회와 그룹 비교 모드 유지. 요청 교체·선택 변경·권한 상실·오류 시 잔상 제거. 선택한 그룹도 현재 사업장 범위 일치 확인. 전체/단일 결과와 그룹 카드마다 W6 <GroupPolicySummary counts={...} /> 사용. 전체에만 결과 의미·미확인 설명. 기존 더보기·이동 유지.
- W5 client/management/groupPolicy.test.ts 실제 어댑터 요청·응답·모드·혼입·합계·오류·취소 검증 strict. W6 client/src/components/management/GroupPolicySummary.tsx 및 client/tests/management/groupPolicySummary.test.ts 단독. export function GroupPolicySummary({counts}:{counts:GroupPolicyCounts}) .rm-group-policy data-testid group-policy-summary 에 모듈별 같은 값·다른 값·미확인 대수, D1·D3 import. Vite SSR 검사.
- D1 client/src/components/management/groupPolicyLabels.ts export const groupPolicyLabels={same:"일치",different:"차이",unknown:"미확인"} as const. D2 integration/management/README.md 운영 안내. D3 client/src/components/management/groupPolicySummary.css KLIC. D4 client/tests/management/groupPolicyLabels.test.ts 문구 검증.
- 메인 320px OIDC mTLS 그룹별 교집합 및 정책 보고 갱신·누락·기존 그룹 비교·조회자·미리보기 검증.

## 검토 반영
- W1·W2 요청 범위의 정상 보고 최신 1건만 검증. SQL NULL인 policy_observation은 unknown. 이때도 현재 관측이 있으면 올바른 순번과 전체 스키마 확인 필수. 최신 이력 자체 누락, 손상·불일치 503. 범위 밖·비정상·이전 이력 손상은 제외.
- W3 공통 siteId/groupId 타입과 GroupHealthQuery 구분. 그룹 변경·복구·사전 점검에는 includePolicy 및 includeBreakdown 상속 금지. W4 최상위 집계 안내는 전체·단일 모두 제공, 그룹 카드에 반복하지 않음.
