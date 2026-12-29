# PRD-347 · 조직별 중계 장애의 담당자 지정과 인수인계

#56 #59 #72 · 조직 관리자가 현재 관할하는 기기별 중계 장애를 한 묶음씩 담당자에게 지정하고 해제할 수 있어야 한다. 조직 주체와 기기 바인딩을 매 요청에 재확인한다. 기존 개인별 알림 확인과 장애 복구 판정은 별개다. 이 단계에서 조직 키를 변경하거나 진단 보고만으로 등록 승인을 부여하지 않는다. 외부 통지·단계적 상향·종료 처리는 별도 검증 대상이다.

## 계약

- 기존 PRD-339의 알림 목록·상세·확인 API와 응답을 보존한다. 새 관리자 전용 /api/management/relay-owners 경로만 추가한다. 기존 세션·현재 조직·사업장 범위·X-Rete-Scope-Revision·서비스 토큰 차단을 유지한다. GET은 본문 없이 정확한 pool, revision 쿼리 각 하나만 받는다. pool은 1~65535 정수의 표준 십진수 표기, revision은 소문자 hex 64자이며 현재 범위의 활성 사건 집합과 일치해야 한다.
- 응답은 GET과 POST 모두 정확히 {scopeRevision,pool,revision,assignmentRevision,affected,unassigned,orphaned,owners}. affected는 활성 사건 수(양수)다. owners는 현재도 같은 관리자 신원을 가진 담당자만 [{id,count}] 형태로 담는다. id는 [A-Za-z0-9_-] 1~64자, ASCII 오름차순이며 중복 없이 count가 양수다. unassigned는 지정된 적 없거나 해제된 건수, orphaned는 담당자가 삭제·권한 상실·같은 ID의 다른 주체로 바뀐 건수다. 둘은 음수가 아니다. 모든 수는 안전한 정수이며 합계는 정확히 affected다. 다른 조직·주체·해시·기기 원문은 노출하지 않는다.
- POST는 쿼리 없이 올바른 단일 Origin과 application/json, 중복·추가 키 없는 정확한 {pool,revision,assignmentRevision,ownerId}를 받는다. 숫자 pool, 두 revision은 각각 소문자 hex 64자, ownerId는 정규 관리자 ID 또는 해제용 null이다. 본문 해석 전후 세션·권한을 검사한다. 의도한 조직의 현재 관리자 ID만 지정할 수 있다. 다른 역할·미존재는 동일한 400 invalid-query다. 권한 없는 요청은 기존 접근 오류, 사라진/교체된 사건·기존 담당자 변경은 409 stale-review, 감사·저장·무결성 오류는 503 unavailable이다.
- 서버가 단일 트랜잭션에서 활성 사건을 다시 대조한 뒤 현재 묶음의 사건 모두를 지정 혹은 해제한다. 대상은 기기 바인딩의 사건 UUID다. 같은 풀에 새로 실패한 기기, 복구 뒤 재발, 재등록한 기기는 미지정으로 시작한다. 남은 기기의 담당자는 유지한다. 기존 읽음·장애 상태를 바꾸지 않는다. assignmentRevision은 풀·조직·정렬된 사건별 담당 상태 및 변경 세대에 묶은 불투명 해시다. A→B→A 뒤 과거 요청도 거부한다. 실제 변경 없는 요청은 새 세대로 올리거나 변경 감사를 중복하지 않는다. 과거 revision 재시도는 409 후 재조회한다.
- 담당자 식별은 id와 기존 actorHash를 함께 사용한다. 탈퇴한 주체의 배정은 유지하되 관리자 조회에서는 orphaned로만 집계한다. 다른 주체로 승계하지 않는다. 재시작 후에도 현재 상태·감사 기록을 유지한다. 변경 주체, 시각, 조직·풀, 변경 전후 상태, 사건 및 수량을 검증할 수 있는 별도 영속 기록을 남긴다. 조회도 감사한다. 원문 OIDC subject·issuer·주소·기기명·인증 값은 기록하지 않는다. 무시된 쓰기·행 소실·감사 훼손·부분 저장은 성공으로 처리하지 않는다. DB 전체를 일관되게 되돌린 경우는 외부 원장 필요.

## 파일 소유권

기준 integration/management. S3와 D2 시험을 먼저 고정하고, 조정자가 실패 근거를 기록한 다음 S1·S2 작성을 시작한다. 모든 새 소스 파일은 200줄 이하, 기존 파일은 구조 기준을 지킨다.

- S1은 registry/relay-owners.mjs 및 registry/relay-owner-{audit,store,ledger,state}.mjs 전담. export function createRelayOwners({db,organizationId,members,scope,transact,readScopedDevices,checkActiveBinding,incidents})가 {read(member,params),assign(member,body)}를 반환한다. collectRelayNotices의 현재 조직 범위와 사건 ID를 사용한다. members는 서버의 Map이다. 읽기 감사 테이블 relay_owner_read_audit, 변경 감사 relay_owner_change_audit로 정한다.
- S2는 registry.mjs, registry/relay-alerts.mjs, server.mjs, server/http.mjs, server/relay-alerts-route.mjs 및 server/relay-owners-route.mjs만 담당한다. S1 초기화, registry.relayOwners(member,params) 및 registry.assignRelayOwner(member,body) 연결. export async function relayOwnersRoute(registry,authorize,req,res,path,params,origin). 기존 관리 API 위임과 동일한 인증 절차, 본문 제한과 감사 실패 일관성을 지킨다.
- S3는 relay-owners.test.mjs와 tests/relay-owners-{fixture,integrity}.mjs만 소유한다. 실제 공개 registry API에서 20대·신규 1대·재시작·회복과 재발·탈퇴·동일 ID 재사용·권한·다른 조직·미존재·오래된 양쪽 revision·무변경·읽음 분리·감사 쓰기 거부와 무시를 시험한다. 다른 작업자 fixture는 변경하지 않는다.
- D1은 README.md 해당 절만, D2는 relay-owner-http.test.mjs만 맡는다. D2는 기존 relay-notice-http.test.mjs 방식으로 가짜 HTTP 요청에서 인증 재확인·서비스 토큰·Origin·허용 메서드·중복·초과·잘못된 본문을 검사한다. 쿼리와 대상의 의미 검사는 실제 registry의 역할이다.
- 조정자는 임시 OIDC·HTTPS·mTLS에서 사용자 교체와 실제 목록 갱신을 검증한다. 운영 데이터·실제 계정·외부 전송은 사용하지 않는다.

## 적대 검토 반영

- S3는 두 관리자가 같은 assignmentRevision을 사용해 서로 다르게 요청하면 첫 변경만 성공하고 나머지는 409로 처리되는지, 담당자를 A→B→A로 되돌려도 최초 요청이 거부되는지, 감사 건수가 정확한지를 검사한다. 동기식 DB의 선후 순서를 두 방향으로 검사한다.
- S1은 relay_owner_state에 사건마다 현재 상태(해제 이력 포함)를, relay_owner_change_audit에 변경 요청마다 검증 가능한 정렬된 사건과 전후 상태를 보존한다. 개별 사건의 중복·삭제·다른 사건과의 바꿔치기·부분 변경은 거부한다. 이 세 개 테이블에는 organization_id TEXT와 pool INTEGER를 포함한다. relay_owner_state의 사건 키는 episode_id TEXT다. 조회 감사에는 성공한 GET만 기록한다.
- S3는 별도 tests/relay-owner-faults.mjs도 소유한다. 상태·감사 삭제 및 pool 변조, 다중 사건 중 일부 쓰기만 무시, 지연된 외래키 검사 등으로 유도한 COMMIT 실패와 이에 대한 트랜잭션 원자성을 시험한다. 실패 후 재시작할 때 일관된 마지막 상태만 보인다. 보관 중 불일치가 남았을 때는 시작을 거부하거나 조회 시 503으로 차단한다. 사용자 구성·실데이터는 사용하지 않는다.
