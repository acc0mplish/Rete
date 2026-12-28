# PRD-193 · 회수된 주소록 공유의 조회자 재조회 방지

#55 #63. 조직 관리자 기기 상세에서 다른 관리자가 공유를 회수하거나 같은 팀으로 재공유한 뒤 기존 공유의 조회자 페이지를 더 열 수 없도록 한다. 일반 구성원 범위 조회는 별도 관리자 권한으로 유지한다. 이미 화면에 표시된 사본에 대한 실시간 푸시 철회나 세션 실행 권한 부여는 범위 밖이다.

- GET member-scopes 옵션 grant는 소문자 UUID v4. role=viewer, 정확한 team(별표·물결 제외), device, generation, site가 모두 필요하고 member/name은 금지한다. cursor 허용. 위반 400 invalid-query, 관리자 우선 검사 403, 유효하지 않게 된 공유나 결속 불일치 404 not-found. 성공 시 지정한 경우만 최상위 grant 원문을 반환한다. 매 페이지 grant를 재확인하고 커서를 해당 grant에 결속한다. 기존 일반 조회·감사 및 개인 모드 보존.
- W1 integration/management/registry/team-book.mjs 및 integration/management/registry.mjs. createTeamBook 반환값에 withActiveGrant 추가해 createMemberScopes에 주입. withActiveGrant({grant,device,generation,siteId,team},operation)에서 transactWithPruning과 activeSnapshot() 재사용, 동일한 grant_id,id,generation,site_id,team_id의 현재 유효 공유가 있어야 operation() 반환, 아니면 fail(404,'not-found'). 검색·감사와 단일 트랜잭션, 중첩 금지. 만료·재할당·벽시계 역전·롤백 보호 유지.
- W2 integration/management/registry/member-scopes.mjs 단독. 상기 grant 파싱·응답·커서 결속 구현. 이름 조건과 충돌하지 않는 태그 있는 커서 조건. W1 withActiveGrant를 주입받아 grant 지정 때만 기존 transact 대신 사용한다. 기존 scope, 기기 세대, 팀, 권한, 감사 검사 유지.
- W3 integration/management/share-grant-readers.test.mjs 및 integration/management/README.md. 임시 SQLite createRegistry로 유효 공유 20+1 페이지, 회수 후 다음 페이지·같은 팀 재공유 이전 grant·이전 cursor 거절, 다른 기기/팀, 만료·재배정, 비관리자·잘못된 쿼리 및 일반 조회 호환·감사 회귀 검증. 실제 범위와 한계 안내.
- W4 client/src/components/management/contracts.ts의 MemberScopeQuery에 readonly grant?:string 및 client/management/memberScopes.ts, client/management/memberScopes.test.ts. 기존 경로 뒤에 grant 추가. 명시 undefined/null, 잘못된 조합 거부. 응답 키·에코 검사, 기존 요청 추가 키 거부 및 회귀 테스트.
- W5 client/src/components/management/MemberScopes.tsx, shareReaders.ts, ShareReaders.tsx. 공유 조회에만 매 페이지 grant:row.grantId 전달, 잘못된 UUID 미전송 및 응답 에코 불일치 거부. 404에서 기존 목록과 페이지 이동을 숨기고 공유를 다시 조회하라는 한국어 안내 data-testid share-readers-stale 제공. 401/403 지연 처리와 기존 스냅샷 보호 유지. 일반 조회 영향 금지.
- W6 client/tests/management/shareReaders.test.ts, shareReaderView.test.ts 단독. 테스트용 grantId UUID로 수정. 첫 페이지·후속 grant 결속 및 부정확한 응답·유효하지 않은 입력·권한 회귀. 기존 검증을 유지한다.
- 메인 임시 OIDC 관리자 두 세션으로 한쪽에서 회수하고 다른 쪽의 다음 페이지가 404와 목록 폐기로 이어지는지 검증한다. 320px, 기존 권한·지연 응답·기본 경로 회귀 확인.
