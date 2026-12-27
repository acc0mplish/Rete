# PRD-57 현재 관리 기기의 분류 변경 이력 (#63 #64 #61 #101)

조직 관리자가 사업장·그룹 상태를 확인한 뒤 같은 범위의 활성 기기에서 누가 어떤 분류 항목을 변경했는지 최근 순으로 조회한다. PRD-6과 9를 유지한다. 이전·새 값과 그룹명은 저장하거나 노출하지 않는다. 현재 그룹의 구성원이 과거에 다른 그룹에 있을 때 변경한 기록도 포함된다. 특정 그룹으로 들어온 시점이나 이동 방향으로 표현하지 않는다. 읽기 전용이며 권한 위임·원격 명령·개인 모드 변경 없음.

## 계약

- GET /api/management/group-changes?site=ID&group=HASH&field=group&device=ID. site 필수, group·field·device 선택. group은 기존 사업장 그룹 ID, field는 alias/group/owner/tags 중 하나, device 정확한 ID. PRD-56의 동일 권한·scope revision·입력 형식·본문 거부. 중복·빈 키/값·불명 키 400. 없는 사업장·타 사업장 그룹·사라진 그룹은 404. 특정 기기가 범위에 없으면 0건. 그룹 존재는 device나 field 적용 전에 판단. viewer와 서비스 토큰 금지.
- registry.groupChanges(member, params). 기존 readScopedDevices로 조직·사업장·활성·등록 세대·지문·결속 검증. group_label null 제외 후 PRD-6 digest([site,group_label]) 대조는 그룹 지정 시에만. 사업장 전체는 미분류 포함. 현재 결속과 id, generation 모두 일치하는 assignment_history만. 지정한 필드가 포함된 이벤트만, 해당 이벤트에서 변경된 모든 필드를 표시. sequence DESC, 쿼리에서 21건으로 제한, 20건만 제공. 응답 {scopeRevision,asOf,siteId,groupId,field,device,hasMore,items}. 생략한 조건은 null. 각 행은 {id,generation,actorId,receivedAt,fields}. fields는 중복 없는 허용 키 배열, actorId는 당시 기록된 내부 ID(현재 로그인과 동일인 단정 금지), 시간은 UTC ISO ms. 원문 값·결속·sequence·토큰·issuer·subject 미노출. 동일 시각 중복처럼 보이는 별개 이벤트도 보존.
- 0건 포함 성공마다 같은 트랜잭션 group_changes_read_audit(organization_id,actor_hash,recorded_at,returned_count)에 한 행 기록. actorHash(access.configured), recorded_at=asOf. 추가 민감 필드 금지. 1행 미기록 또는 오류 시 결과 반환 금지.
- W1 integration/management/{registry.mjs,registry/group-changes.mjs,server.mjs}. W2 integration/management/{group-changes.test.mjs,server.test.mjs}. 분류 실제 변경 및 동일값 제외, 타 사업장 동명 그룹과 이동, 교체·퇴역, 20+1·동시각 순서, 원문 제외, 권한·입력·감사 저장 실패 검증.
- W3 client/src/components/management/contracts.ts, client/management/{inventory.ts,groupChanges.ts,groupChanges.test.ts}. GroupChangeField, GroupChangesQuery extends GroupHealthQuery {field:GroupChangeField|null,device:string|null}, GroupChangeItem, GroupChangesPage extends GroupChangesQuery. Inventory.getGroupChanges?(query:GroupChangesQuery,request:{scopeRevision:ScopeRevision,signal:AbortSignal}): Promise<InventoryResult<GroupChangesPage>>. 정확한 키·쿼리·필드·페이지 크기·ID·시각·세대 검증, PRD-56과 동일 인증 오류·취소·revision 처리.
- W4 client/src/components/management/{GroupHealth.tsx,GroupChanges.tsx,groupChanges.css}, client/tests/management/groupChanges.test.ts. 기존 GroupHealth 성공 하단에 선택 열기, 필드 선택과 기기 ID 입력 후 명시적 조회(최초 자동 요청 금지). 전체 기본, 필드 option value는 영문 키 전체는 빈 값. 변경한 조건에 과거 결과 미표시. 접기·상위 변경·재조회 시 초기화와 세션별 오류 전달. 시점·현재 소속 기준·20건 한도·추가 존재·0건·오류·404 안내와 각 행, 한글 필드명 및 KLIC 390px. data-testid=group-changes-toggle, group-changes-field, group-changes-device, group-changes-read, group-changes-row, group-changes-more. 결과 SSR·지연 응답 검증.
- 메인 합성 OIDC Chrome으로 두 사업장과 21건, 그룹 이동·범위·기기 검색·오류·초기화 검증, 관리 테스트·타입·독립 검토 2건.

## 독립 사전 검토 반영

- **개인정보** — `assignment_history.fields`는 JSON TEXT. 서버에서 허용 키·중복·비어 있지 않은 배열 검증 후 반환. 손상된 행은 원문 노출 없이 조회 실패 처리.
- **범위** — W2에 사업장 A→B→A 복귀 및 동일 ID 재등록 후 이전 결속 이력 미노출 검증 추가. 그룹 이동과 사업장 이동 구분.
- **감사** — 신규 테이블 `STRICT`, 전 열 `NOT NULL`, `CHECK(returned_count BETWEEN 0 AND 20)` 명시. `returned_count`는 21건 탐색 결과가 아닌 실제 반환 건수. `RAISE(IGNORE)`로 INSERT 0행 발생 시 응답 차단 검증 추가.
- **W1·W2** `field`·`device` 필터를 `LIMIT 21` 전에 적용하도록 명시. 최신 21건 밖에 일치 이벤트가 있는 회귀 사례 추가. 정확히 20건은 `hasMore=false`, 21건부터 `true`.
- **W3** 응답의 네 조회 조건 일치, 각 행의 `device`·`field` 충족, `fields` 비어 있음 금지, `hasMore=true`이면 정확히 20행 검증 추가. 동일 내용 이벤트 중복 허용.
- **W4** `GroupHealth.tsx`의 `HealthInventory`에 `getGroupChanges` 추가. 미지원 시 토글 숨김. 상위 재조회는 접기·조건 초기화, 이력 재조회는 입력 조건 유지·기존 결과 제거로 구분.
- **W4·검증** 조건 변경·접기 후 지연 성공 응답 폐기, 늦은 401/403은 원래 세션에만 전달하는 사례 추가. 동일 시각·동일 내용 이벤트도 별도 행으로 렌더링 검증.
