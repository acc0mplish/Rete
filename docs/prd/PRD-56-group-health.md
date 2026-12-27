# PRD-56 조직 화면에서 사업장·그룹 상태 확인 (#61 #63 #70 #71 #72 #101)

조직 관리자는 사업장 또는 해당 사업장 내 그룹을 고른 뒤 실제 활성 등록 기기의 보고 상태와 버전 목표를 확인하고 같은 범위의 기기 목록으로 이동한다. 조회 전용이다. 접속 가능 판정, 알림 전송, 업데이트 실행, 개인 모드와 기존 조회자 권한 변경 없음.

## 계약

- 관리자 사람 세션 전용 GET /api/management/group-health?site=ID&group=HASH. site 필수 validId, group 선택 64자 소문자 hex. 중복·빈값·기타 키·본문 거부. scopeRevision과 authorizedMember(...,true), registry.groupHealth(member,params)에서 권한 재검사. 미허용·없는 사업장, 타 사업장 그룹, 사라진 그룹 모두 동일 404 not-found. 허용 사업장에 0대이면 정상. 서비스 토큰 불가.
- 동일 읽기 트랜잭션에서 현재 범위·결속·세대에 맞는 기존 rows, asOf UTC ISO ms 사용. siteId와 group.id 두 값 모두 정확히 일치. 같은 라벨 병합 금지. 사업장 전체에는 미분류도 포함한다. 반환은 정확히 {scopeRevision,asOf,siteId,groupId,total,unassigned,reports,versions}. groupId 미선택 null, 그룹 조회 시 unassigned=0. 기기 ID나 이름, 원문 분류, 개인 정보 반환 금지.
- reports = {suspended,outage,never,delayed,longUnreported,normal}. 각각 보고 정지 최우선, 사업장 장애 시 남은 모두 outage, 나머지 기존 reportState에 따라 1대당 한 번만 센다. 미래 보고는 delayed에 넣지 않고 별도 pending 키 추가해 7개로 고정. versions={below,met,unknown,unconfigured}는 normal만 대상으로 계산, 기존 versionTarget이 없으면 unconfigured. 보고 합계=total, 버전 합계=normal. 이 수치는 온라인/배포 가능 여부를 뜻하지 않는다.
- W1 integration/management/{registry.mjs,registry/group-health.mjs,server.mjs} 소유. W2 integration/management/{group-health.test.mjs,server.test.mjs} 소유. 실제 임시 registry로 동일 라벨, 그룹 이동, 보고 지연·미래·장애·정지 우선순위, 버전, 0대, 관리자·조회자·입력·HTTP 검사.
- W3 client/src/components/management/contracts.ts와 client/management/{inventory.ts,groupHealth.ts,groupHealth.test.ts}. GroupHealthQuery = {siteId:string,groupId:string|null}. GroupHealth extends GroupHealthQuery. Inventory.getGroupHealth?(query:GroupHealthQuery,request:{scopeRevision: ScopeRevision,signal:AbortSignal}): Promise<InventoryResult<GroupHealth>>. OrganizationViewProps.groupHealth?: ReactNode. get(...,signal,scopeRevision,true), checkRevision, 정확한 필드·시간·ID 대조와 합계·안전 정수 검증. 401/403 취소 후 전달 유지.
- W4 client/src/components/management/{ManagementShell.tsx,OrganizationView.tsx,GroupHealth.tsx,groupHealth.css}, client/tests/management/groupHealth.test.ts. 조직 카드에 명시적 사업장 선택·그룹 선택(기본 전체)·조회·재조회, 성공 후 기존 onBrowseClients(siteId,groupId) 연결. KLIC 계층, 390px 대응. data-testid=group-health-site, group-health-group, group-health-read, group-health-result, group-health-browse. 사업장 변경 시 그룹 초기화. 조건 변경과 새 요청 때 이전 결과·이동 제거. 이전 응답 격리, 늦은 인증 오류는 해당 세션에 전달. 404는 조직 새로고침 안내. 권한·세션 준비·preview 가드와 key는 ServiceAuditSummary 패턴. 적어도 결과 SSR 및 지연 응답 테스트.
- 메인 관리 테스트·타입 검사·합성 OIDC mTLS Chrome 동일 라벨/목록 이동·권한·좁은 화면 확인. 최종 SHA 독립 검토 2건.

## 독립 사전 검토 반영

- **집계 우선순위 명문화.** `reportSuspended === true`, `outages.has(row.site.id)`, `lastReportAt !== null && lastReportAt > asOf`, 기존 `reportState` 순으로 판정. 미래 보고는 기존 `reportState`에서 `normal`로 처리되므로 별도 판정 필수. `reports` 계약도 처음부터 7개 키로 통일. (`registry/bulk-preflight.mjs:4`)
- **그룹 존재 판정 명문화.** 동일 트랜잭션의 현재 활성 `rows`에서 `row.site.id`와 `row.group?.id` 동시 일치가 0건이면 그룹 조회 404. 사업장 단독 조회만 0건 허용. 마지막 기기 이동·퇴역 회귀 사례 추가. (`registry.mjs:281,328`)
- **응답 격리 검증 보강.** 같은 `scopeRevision`에서도 그룹 이동 가능. A→B→A 재선택과 동일 조건 재조회에서 최신 요청만 결과·이동 허용. 이전 세션의 늦은 401/403은 폐기하고 현재 세션의 늦은 인증 오류만 전달. (`ManagementShell.tsx:243–252`)
- **계약** — `reports`를 `pending` 포함 7개 키로 단일 정의. 정지·장애·미래 보고 순으로 우선 판정. 기존 `reportState()`는 미래 보고를 `normal`로 분류하므로 명시적 분기 필요. `registry/bulk-preflight.mjs:4`
- **UI** — 그룹 선택지를 `session.scope.groups.filter(group => group.siteId === siteId)`로 제한. 사업장 미선택 시 그룹·조회 비활성화. `OrganizationView.tsx:458`
- **UI** — 결과에 `asOf`, 미분류 수, 보고 7개 항목, 정상 보고 기기 기준 버전 4개 항목 표시 명시. 목록 이동 시 기존 상태별 집계와 차이 가능성 안내.
- **서버 검증** — 180초·900초 경계 및 직후, 정지와 장애 중첩, 장애와 미래 보고 중첩, 버전 목표 전체 미설정·OS별 미설정, 누락·중복·불일치 `X-Rete-Scope-Revision` 추가.
- **클라이언트 검증** — `unassigned <= total`, 그룹 조회 시 `unassigned === 0`, 잘못된 합계·추가 필드·응답 범위 불일치 거부 명시. 이전 요청의 늦은 성공·404 무시, 동일 세션의 늦은 401/403 전달, 교체된 세션의 인증 오류 무시 각각 검증.
- 기존 reportDelayMs 값이 기준. 사업장 기본 미선택, 전체 그룹 option 값은 빈 문자열. 사업장·그룹 선택 option 값은 ID. 서버와 adapter는 그룹 total=0 성공을 금지한다. reports 키는 suspended,outage,pending,never,delayed,longUnreported,normal.
