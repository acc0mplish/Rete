# PRD-192 · 그룹의 현재 보고 현황과 지연 후 수신 근거

#72 #64 #59. 20대 중 19대에서 연속 수신해도 1대가 남는 상황을 같은 시각의 그룹 현황으로 확인한다. 지연 후 연속 2회 수신만으로 원인 해소나 경보 종료를 선언하지 않는다. 개인 모드·보고 내용·운영 알림·기존 API 기본 형식은 유지한다.

- 기존 GET group-recoveries에 선택 impact=1 추가. collection=1이고 device 미지정일 때만 허용, 다른 값·중복·조건 누락은 400 invalid-query. 기존 권한과 사업장·그룹 범위를 먼저 확인한다. 지정 요청만 최상위 impact 반환. 수집 장애 시 null, 그 외 {total,normal,delayed,longUnreported,never,suspended,pending}. 그룹 내 전체 현재 등록 기준, phase와 24시간·표시 20건 제한 무관. 정지 우선, 미래 수신 pending, 나머지 기존 reportState 기준. 합계는 total과 일치하고 observing+confirmed는 normal 이하. 기기 지정 조회에서는 현황 미제공.
- W1 integration/management/registry/group-recoveries.mjs 단독. 상기 파싱과 집계, 기존 readGroupRecoveries 시그니처 유지. 기본 조회 그대로, 활성 수집 장애 중 집계 노출 금지.
- W2 integration/management/registry.mjs 및 registry/recovery-impact-audit.mjs. impact 키 있는 요청만 BEGIN IMMEDIATE에서 기존 readGroupRecoveries 성공 후 감사 1건 검증 후 반환. 시작 시 STRICT group_recovery_impact_audit 테이블 생성. 정확한 열 organization_id,actor_hash,site_id,group_id(nullable),recorded_at,returned_count,collection_blocked(0/1). actorHash(access.configured), page.asOf 및 items.length 사용. 동일 트랜잭션에서 asset-lookup.mjs처럼 total_changes 차이·행 재조회로 무시·삭제·추가·변조 시 실패 및 롤백. 기존 읽기 전용 요청 보존. 실패 HTTP 503, 응답에 감사 정보 금지.
- W3 integration/management/group-recovery-impact.test.mjs 단독. 임시 SQLite createRegistry, 20대 지연 후 19대 연속 2회와 남은 1대, 각 상태·그룹·단계·정지·장애·권한·잘못된 쿼리·기존 형식·감사 실패 롤백 및 감사 열 검증. 기존 group-recoveries.test.mjs 참고.
- W4 client/src/components/management/contracts.ts와 client/management/groupRecoveries.ts 단독. GroupRecoveriesQuery.includeImpact?:true, GroupRecoveriesPage.impact?:Readonly<Record<"total"|"normal"|"delayed"|"longUnreported"|"never"|"suspended"|"pending",number>> | null. 경로 마지막 impact=1. 명시 undefined/null/false 및 선행 조건 거부. 요청별 정확한 키, 숫자 안전성·합계·수신 단계와 모순·장애 null 검사. 기존 형식 유지.
- W5 client/src/components/management/GroupRecoveries.tsx 및 integration/management/tests/OUTAGE.md. 기기 미지정 시에만 includeImpact:true 전송. readGroupRecoveries에서 impact 존재 여부·장애 null 확인. 정상 집계는 기존 KLIC dl data-testid group-recovery-impact에 전체·정상·지연·장기 미보고·최초 미보고·정지·보류 대수 표시. 단계와 무관한 조회 시점 현황이며 24시간 수신 근거와 구별, 장애·기기 지정 시 미표시. 감사와 한계 문서화.
- W6 client/management/groupRecoveries.test.ts 및 client/tests/management/groupRecoveries.test.ts. API 형식·오류·집계 모순·권한·렌더링·기본 형식 회귀. W4 W5 계약 참조.
- 메인 HTTPS OIDC mTLS Chrome 320px 정상·장애·기기 조회·감사 실패 확인. 실제 다중 기기 경보 발송과 중앙 감사 수집은 별도.
