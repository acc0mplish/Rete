# PRD-64 조직 구성원과 사업장 조회 범위 대조 (#55 #63 #64 #101)

개발용 조직 관리자는 현재 기동 설정에서 어떤 구성원이 어느 사업장의 기기를 볼 수 있는지 확인한다. 관리자에게 전체 사업장이 적용되고 조회자에게는 명시된 사업장만 적용되는 기존 scope 규칙을 사용한다. 팀 주소록·원격 지원·실행 권한을 부여하지 않는다. 외부 IdP 계정 활성 여부나 실시간 동기화로 표현하지 않는다. 초대·편집·승격·자격 변경·개인 모드 변경 없음.

## 조회 계약

- GET /api/management/member-scopes 관리자 사람 세션만. 기존 authorizedMember(...,true)와 scopeRevision, registry.memberScopes(member,params)에서 issuer·subject·id와 관리자 권한 재검사. 본문·중복 키·빈값·기타 키 금지. 선택 쿼리 role=admin|viewer, site=현재 사업장 ID(기존 설정 원문 그대로 대조, 한글·공백·기호 허용), member=정확한 내부 validId, cursor. 미허용/없는 사업장은 동일 404. 범위 검색은 선택한 사업장 기기를 조회할 수 있는 구성원만 포함. 사업장 선택 없으면 배정 0인 조회자도 포함.
- 서버가 복사한 설정 members와 현재 scope를 기준으로 admin 우선, 이후 role 내 id 코드 단위 오름차순. 20건씩 반환. 기존 서명 커서 패턴, 최초 발급 기준 5분, 현재 관리자·조직·scope revision·조건·구성원 결과와 결속. 변조·재시작·다른 조건 사용 시 cursor-expired. 커서에 개인정보 원문 금지.
- 정확히 {scopeRevision,role,siteId,member,counts,items,nextCursor}. 미선택 조건 null. counts={admin,viewer}는 role 전, site·member 적용 후 전체 기준. 각 항목 {id,label,role,siteIds}. admin은 siteIds=null(모든 사업장), viewer는 배정된 정확한 ID 배열(0 가능, 중복 제거·코드 단위 정렬). issuer·subject·연락처·자격 증명·기기 원문·다른 설정 필드 제외. 서비스 주체 미포함. 사용자가 설정한 표시 이름만 사용. 성공은 0건 포함 동일 트랜잭션 member_scope_read_audit(organization_id,actor_hash,recorded_at,returned_count)에 1건. actorHash(access.configured), UTC ISO ms, 0~20, 모두 NOT NULL, STRICT. 검색 조건·조회 대상 저장 금지. 감사 저장 실패·0행은 응답 금지.
- W1 integration/management/{registry.mjs,registry/member-scopes.mjs,server.mjs}. W2 integration/management/{member-scopes.test.mjs,server.test.mjs}. 실제 SQLite로 관리자 sites 설정과 실제 범위 차이, 무배정·동명·한글·필터·다른 관리자 및 위조 주체·조회자·서비스 격리, 20+1·커서, 재시작 후 제거·회수, 감사 실패/IGNORE 검증.
- W3 client/src/components/management/contracts.ts, client/management/{inventory.ts,memberScopes.ts,memberScopes.test.ts}. export type MemberScopeRole="admin"|"viewer". MemberScopeQuery {role:MemberScopeRole|null;siteId:string|null;member:string|null;cursor:string|null}. MemberScopeItem, MemberScopePage. Inventory.listMemberScopes?(query:MemberScopeQuery,request:{scopeRevision:ScopeRevision,signal:AbortSignal}):Promise<InventoryResult<MemberScopePage>>. OrganizationViewProps.memberScopes?: ReactNode. get(...,signal,scopeRevision,true), 엄격한 키·조건 대조, 역할·사이트·개수·정렬·중복·커서 검증, 취소 후 인증 오류 전달.
- W4 client/src/components/management/{ManagementShell.tsx,OrganizationView.tsx,MemberScopes.tsx,memberScopes.css}, client/tests/management/memberScopes.test.ts. 조직 정보 상단 가까이 관리자용 카드. 기존 라이브·preview·세션 가드, 고유 React 키와 refreshVersion. 명시적으로 열면 조회. 내부 ID 검색·역할·사업장 AND 조건 적용, 초기화, 이전·다음, 만료 복구, 0건·오류 안내. 전체 역할별 수치의 기준, 현재 역할 필터에 맞는 건수 표시. 표시 이름과 내부 ID, 본인, 역할, 전체/미배정/사업장 이름 및 동명 ID 구분. session.scope.sites 대조로 미허용 사이트 전체 거부. 상세 ID 목록은 긴 경우 접기. 접기·조건 변경·세션 변경 시 이전 결과·커서 초기화 및 지연 응답 차단. KLIC 계층 390px, 키보드. data-testid=member-scopes-toggle, member-scopes-role, member-scopes-site, member-scopes-id, member-scopes-apply, member-scopes-reset, member-scopes-prev, member-scopes-next, member-scopes-row. 전체 option 빈 값. SSR 및 페이지와 범위 검증.
- 메인 합성 OIDC Chrome 390px, 20+1, 조회자 차단, 설정 재기동 뒤 권한 회수, 감사 저장 실패와 재시도 검증. 관리 테스트·타입 및 최종 SHA 검토 2건.

## 사전 검토 반영

- **P1 · 개인정보** — `server/config.mjs:85`는 `label`에 비어 있지 않은 문자열만 요구. 이메일·전화번호·OIDC subject가 표시 이름으로 설정된 경우의 노출 정책 명시. `id`와 `label`의 개인정보 포함 금지 또는 마스킹 기준 추가.
- **P1 · 인증** — `server.mjs:167`의 서비스 Bearer 차단 이후 라우트 배치 명시. 관리자 쿠키와 서비스 Bearer 혼용 시 401, scope revision 누락·중복·불일치 시 403 검증 추가. 인증·권한 검사를 쿼리 및 커서 검사보다 먼저 수행.
- **P1 · 커서** — 최초 발급 시각 유지 검증에 41건 이상 사용. 2페이지에서 받은 커서도 최초 발급 300초 경과 시 `400 cursor-expired`. 미래 시각·비정규 Base64URL·다른 API 커서 거부 추가. 재기동 후 기존 세션 거부와 재인증 후 기존 커서 거부를 분리 검증.
- **P1 · 감사** — `registry.mjs:48`의 `transact` 사용 명시. INSERT `changes !== 1` 또는 COMMIT 실패 시 롤백 및 `503 unavailable`, 결과·커서 반환 금지. 인증 실패·잘못된 쿼리·만료 커서는 성공 감사 0건. 각 페이지 조회와 재시도 성공은 요청당 정확히 1건 검증.
- **P2 · 세션 격리** — 지연된 401·403은 요청 당시 세션이 현재 세션과 일치할 때만 적용. 재로그인 후 이전 요청의 인증 실패가 새 세션을 종료하지 않는 회귀 검증 추가.
- **W1·W2 — 인증 우선순위 명시.** 재기동 후 이전 세션은 `401`, 이전 revision은 `403`, 새 관리자 세션·현재 revision으로 이전 커서 사용 시 `400 cursor-expired`. 각각 검증. `server.mjs:96–106`.
- **W2·W4 — 빈 사업장 범위 검증 추가.** 기기 0대인 사업장도 필터에 포함. 전체 사업장 0개일 때도 관리자 `null`과 조회자 `[]` 구분. `registry.mjs:267,346`.
- **W3 — 응답 불변식 구체화.** `member` 지정 시 역할별 합계 최대 1, 선택 역할 건수 0이면 빈 페이지와 `nextCursor=null`, `site` 지정 시 조회자 `siteIds`에 해당 ID 필수. 앞뒤 공백·`+`·`&` 포함 사업장 ID 왕복 검증.
- **W4 — 지연 인증 오류 예외 명시.** 접기·조건 변경 후에도 동일 세션의 `401/403`은 `onSelectionAccessError`로 전달. 교체된 세션의 오류만 폐기. 지연 성공 응답과 인증 오류를 분리해 검증. `ManagementShell.tsx:265–274`.
- 최종 결정. 기존 설정의 id와 label은 관리자에게 공개하는 내부 식별자와 표시용 이름이다. 운영자가 이 두 필드에 연락처·외부 계정 식별자·비밀을 넣지 않는 전제다. 이 경로는 두 필드를 그대로 표시한다. 추정 마스킹·설정 스키마 변경·issuer나 subject에서 자동 보충 금지. 테스트는 합성 내부 표시값만 사용한다.
- W2는 실제 서버 재기동 시 이전 revision과 커서 구분을 검증한다. 기존 쿠키 실패와 재로그인 후 권한 회수는 메인 실제 로컬 OIDC Chrome으로 분리 검증. W4는 동일 세션 지연 401/403 처리 기존 셸 가드 사용. 커서 길이 한도 512.
