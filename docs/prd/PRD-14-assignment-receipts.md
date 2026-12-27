# PRD-14 · 일괄 분류 결과와 저장 응답 유실 복구

[#59](https://github.com/acc0mplish/Rete/issues/59) · [#71](https://github.com/acc0mplish/Rete/issues/71) · [#64](https://github.com/acc0mplish/Rete/issues/64)

## 범위

PRD-5 내부 서비스의 기존 분류 저장을 대상으로 한다. 관리자는 변경한 기기와 값이 이미 같았던 기기를 구분하고 응답 유실 후 쓰기 없이 결과를 확인한다. 실제 클라이언트 명령, 배포·정책 실행, 원격 권한 부여는 포함하지 않는다.

## 계약과 보관

- 기존 POST /api/management/assignments에 선택 헤더 X-Rete-Operation-Id를 추가한다. 지정 시 단일 소문자 UUID v4만 허용한다. 헤더 없는 기존 요청은 동일하게 처리한다. POST 본문과 성공 응답 {updated}는 그대로 유지한다. 기존 Origin, 세션, 권한 범위와 요청 크기·재검증을 모두 유지한다.
- registry.assign(member, body, operationId?)와 registry.receipt(member, operationId)를 제공한다. 성공 시 SQLite 변경·기기별 이력·결과 기록을 한 트랜잭션으로 커밋한다. 작업 ID를 조직 DB 내에서 유일하게 보관한다. 동일 관리자(issuer·subject·회원 ID에 결속)가 같은 ID와 동일한 JSON 직렬화 본문으로 재전송하면 변경 없이 최초 결과를 반환한다. 같은 ID에 다른 본문은 409 stale-assignment, 다른 관리자·결속 변경은 404 not-found다. 최초 요청의 충돌·실패는 작업이 생성되지 않는다.
- GET /api/management/assignment-receipts/{id}는 현재 관리자 권한과 X-Rete-Scope-Revision을 검증하고 자기 작업만 반환한다. 조회자는 403, 없는 작업·타인·현재 범위 밖·이동·퇴역·등록 세대 변경은 404다. 조회 시 모든 대상의 현행 결속과 권한을 재검증하며 일부만 반환하지 않는다. 재시작으로 세션이 바뀌면 재인증 후 조회 가능해야 한다. 서명이나 접속 권한 증명으로 사용하지 않는다.
- 결과는 {operationId, completedAt, updated, targets:[{id,generation,outcome}]}이다. outcome은 updated 또는 unchanged다. 전송 순서대로 표시하며 실제 변경 필드 유무로 판정한다. 서버 내부에는 대상별 결속과 요청·행위자 대조용 해시만 추가 보관한다. 입력 원문·토큰·인증서·태그·담당자·별칭은 결과표나 기록에 남기지 않는다. 내부 개발용 명시 보관으로 자동 삭제는 하지 않는다. 운영 전 보존 정책은 별도 결정이다.

## 화면과 담당

- W1 GH-101 integration/management/registry.mjs와 registry/assignments.mjs, registry/receipts.mjs 및 receipts.test.mjs 담당. 원자성·재기동·권한 회수·교체·응답 재시도·기존 무헤더 호환을 검증한다.
- W2 GH-101 integration/management/server.mjs와 server/ 및 server.test.mjs, client/management/inventory.ts와 inventory.test.ts 담당. UI 계약은 GH-100의 W3가 작성한다. assign(body,scopeRevision,operationId?) 세 번째 인자를 헤더로 보낸다. getReceipt(operationId:string, request:LiveInventoryRequest & {readonly scopeRevision: ScopeRevision}): Promise<InventoryResult<AssignmentReceipt>>를 구현한다. ID·대상·결과 집계가 잘못된 응답은 실패 처리한다.
- W3 GH-100 client/src/components/management/ 계약·화면·KLIC 스타일과 client/tests/management/ 테스트 담당. 실제 어댑터에 getReceipt가 있을 때만 확인 저장 시 crypto.randomUUID()를 한 번 생성한다. 성공 또는 503·응답 유실 뒤 명시적 '분류 결과 확인' 버튼으로 GET만 호출한다. 저장 실패를 완료로 단정하지 않는다. 현재 요청 대상과 순서·ID를 확인하고 새 요청·화면 이탈·권한 변경 시 폐기한다. 401·403은 기존 접근 오류 경로로 보낸다. 기존 다시 조회와 분류 편집 동작을 유지한다. data-testid는 check-receipt, assignment-receipt, receipt-target이다. 브라우저 저장소 및 페이지 URL에 남기지 않는다.
- W4 GH-101 integration/management/tests/acceptance/receipts.py 전용. fleet.py --prepare로 만든 3기기 실제 OIDC에서 변경·동일 결과 조합, 동일 요청 재전송, 상이 본문 차단, 응답 유실 뒤 결과 확인, 조회자 제한과 미로그인 거부를 확인한다. 390px에서 결과표를 확인한다.

## 검토 반영

- 현행 권한과 기존 작업의 모든 설치본 결속을 먼저 검증한다. 다른 회원 또는 기존 대상 결속이 다르면 본문 비교 전에 404다. 동일 결속 작업만 본문을 비교한다. editVersion 대조는 신규 작업에만 적용하며 기존 요청은 서버 재시작과 추가 편집 뒤에도 최초 결과를 반환한다.
- 현재 화면에서는 작업 ID와 대상 ID 순서를 일반 선택 상태와 별도로 유지한다. 저장 직후 자동 목록 재조회와 세션 갱신으로 지우지 않는다. 재인증 복구는 원래 ID를 알고 있는 호출자의 API 사용에 한한다. 화면 이동·신규 저장·계정 교체 시 직전 결과와 대기 응답을 폐기한다. GET 404·503은 결과 미확정으로 표시하고 GET 재시도만 허용한다.
- W4는 커밋 전 요청 차단 후 GET 404와 서버 커밋 후 응답만 유실된 경우를 구분한다. 결과 확인으로 추가 POST·중복 이력이 없고 최초 결과와 일치하는지 확인한다. 별도 관리자·다른 세대 격리와 원자적 롤백은 W1이 검증한다.
