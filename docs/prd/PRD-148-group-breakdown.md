# PRD-148 사업장 안의 그룹별 보고 상태와 미분류 대조 (#61 #63 #72 #70 #101)
조직 관리자가 같은 집계 시점에 선택한 사업장의 모든 활성 그룹과 미분류 기기를 대조하고 해당 기기 목록으로 이동한다. 기존 단일 조회·기능 집계·개인 모드·조회자 유지. 정상 보고가 접속·설치 성공을 의미하지 않는다.
- 기존 관리자 GET /api/management/group-health?site=ID&breakdown=1. group 동시 지정·중복·잘못된 값 400 invalid-query. 명시한 경우만 기존 확장 응답에 breakdown 배열 추가. 행은 정확히 {groupId:string|null,total:number,reports,versions}, 그룹 해시 소문자 hex64 오름차순, 미분류 null은 있으면 마지막 1행. 0대 행 없음. 각 행 reports 7종·versions 4종 PRD-56과 동일. 열별 합계와 미분류 수는 사업장 전체와 정확히 일치. 기기 ID·이름·그룹명 추가 전송 금지.
- W1 integration/management/registry/group-health.mjs 단독 기존 동일 asOf 단일 순회, 동일 우선순위·버전 계산, 추가 SQL 없음.
- W2 integration/management/group-breakdown.test.mjs 및 server.test.mjs 단독 SQLite·HTTPS 권한·교집합·정지·장애·미래·미분류·동명·기기 이동·0건·헤더 및 입력 오류·호환.
- W3 client/src/components/management/contracts.ts 및 client/management/groupHealth.ts 단독. GroupHealthQuery.breakdown?:true와 응답명 충돌 피하려 query.includeBreakdown?:true 사용. export interface GroupBreakdownRow 위 구조. GroupHealth.breakdown?:readonly GroupBreakdownRow[]. GroupBrowseFilter 유니온에 {readonly assignmentGap:"group"} 추가. 경로·응답 요청 모드·정확 키·ID·순서·양수 및 합계·안전 정수·개별/전체 일치 검증. 기존 어댑터 재사용.
- W4 client/src/components/management/GroupHealth.tsx 및 새 GroupBreakdown.tsx 단독. 전체 그룹 선택 시만 기존 조회 옆 명시 버튼 group-health-compare. 기존 요청 교체·오류·세션 검증 유지. 비교 결과 group-breakdown, 행 group-breakdown-row, 이동 group-breakdown-browse, 더 보기 group-breakdown-more. 미분류 먼저, 나머지는 D1 점수 내림차순 동률 서버 순서. 10행씩 더 보기. 7종 보고·정상 중 목표 미달·총계, 미분류·동명 구분, 미분류는 onBrowseClients(siteId,null,{assignmentGap:"group"}), 그룹은 정확 해시 이동. canBrowseUnassigned?:boolean prop true 시만 미분류 이동. 현재 사업장 session.scope.groups와 불일치 시 비교 결과 전체 숨기고 갱신 안내. .rm-group-breakdown 및 D3 CSS import.
- W5 client/management/groupBreakdown.test.ts 단독 실제 어댑터 조합·누락·순서·합계 변조·접근 오류·취소·호환 ES2022 strict.
- W6 client/src/components/management/ManagementShell.tsx 단독. GroupHealth canBrowseUnassigned는 실제 live 관리자·inventory.assign 및 목록 접근 가능 시만 true. GroupBrowseFilter.assignmentGap을 초기 ClientFilters로 전달. 권한 없는 경우 전체 목록으로 확대 이동 금지. 기존 status/feature 이동 보존.
- D1 client/src/components/management/groupAttention.ts export function groupAttention(reports:GroupHealth["reports"]):number 정상 외 6종 합계. D2 integration/management/README.md 운영 안내. D3 client/src/components/management/groupBreakdown.css KLIC. D4 client/tests/management/groupAttention.test.ts 단독.
- 메인 320px OIDC mTLS 11그룹·미분류·이동·기존 흐름 및 전체 하네스 검증.

## 검토 반영
- W6 미분류 이동 직전 및 이동 후 browseValid에서 assignmentGap 지원·권한 재검증. 소실 시 필터 해제로 넓히지 않고 조직 화면 복귀. 전체 기기 요청 0건 확인. 필요시 client/tests/management/groupBrowseAccess.test.ts 소유.
- W4·W6 미분류 이동과 명시 비교 버튼은 live만 허용. GroupHealth에 별도 canCompareGroups?:boolean prop true 시만 버튼 표시. W6 전달. W3 query.includeBreakdown?:true 사용, 응답 키는 breakdown만.
