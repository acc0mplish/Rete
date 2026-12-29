# PRD-348 · 한국어 조직 콘솔에서 중계 장애 인수인계

#73 #72 #56 · 관리자의 기존 중계 알림에서 장애 묶음별 현재 담당과 담당자가 없는 기기 수를 확인한다. 조직 관리자는 다른 관리자에게 일괄 지정하거나 해제할 수 있다. 읽음·자동 복구·등록 승인과 혼동되지 않도록 한다. 개인 모드, 일반 조회자, 기존 어댑터와 모의 화면에서는 새 API를 자발적으로 호출하지 않는다.

## 동작

- PRD-347 API와 조합한다. 기존 그룹에 '담당 관리'를 노출하고 명시적인 조회 시에만 GET을 보낸다. 중계 번호·전체 건수와 담당자별 건수, 미지정 및 '권한이 바뀐 담당' 건수를 글자로 구분한다. 현재 조직 구성원 화면의 관리자 ID를 입력하는 방법과 본인을 지정하는 기능을 제공한다. 변경 전 전체 대상 건수와 대상 관리자 ID 또는 해제를 명확히 확인하고 취소할 수 있다. 입력·상세 조회만으로 변경하지 않는다. 이미 같은 담당으로 모두 지정된 경우와 미지정만 있을 때의 해제는 억제한다.
- 확인을 마치면 PREVIEW의 pool, revision, assignmentRevision과 확정한 ID 또는 null로 한 번만 POST한다. 새 응답을 반영한다. 지연·재시도·취소·접근 거부·범위 변경을 안전하게 처리한다. 현재 세션의 401·403은 패널 닫힘 후라도 기존 접근 해제 경로를 따른다. 세션이 교체되면 과거 성공 및 오류는 새 상태를 바꾸지 못한다. 미확정 결과·409·형식 오류 뒤에는 이전 담당을 이용해 쓰지 못하며 새 조회를 요구한다. 조회/변경 중 이중 실행 방지와 제한 시간, 상위 목록 변경 시 기존 담당 폐기를 검증한다.
- 기존 KLIC 구성과 토큰, 키보드 접근, 초점과 읽을 수 있는 상태 안내, 긴 ID 줄바꿈을 유지한다. 320px와 200% 확대에서 가로 넘침 없이 사용한다. 기존 알림 확인·상세·페이지 이동·접근 오류 처리는 그대로 유지한다.
- PRD-347 GET 대상은 {pool,revision}, POST는 여기에 assignmentRevision,ownerId를 추가한다. 응답은 정확히 {scopeRevision,pool,revision,assignmentRevision,affected,unassigned,orphaned,owners:[{id,count}]}이다. 기존 PRD-339 값 규칙에 더해 assignmentRevision은 소문자 hex 64자, 관리자 ID [A-Za-z0-9_-] 1~64자, ASCII 오름차순·중복 없는 owners의 건수는 양수, unassigned와 orphaned는 0 이상, affected는 양수이며 모두 안전한 정수이고 총합이 일치한다. 요청 범위와 묶음은 일치해야 한다. POST 지정은 전체 affected가 단일 지정 관리자, 해제는 전체가 unassigned인 경우만 성공으로 인정한다.

## 파일 소유권

기준 client. S6·D4 시험을 먼저 작성해 조정자가 RED를 확인한다. S4·S5는 그 뒤 작업한다. 새 소스 파일은 200줄 이하이며 기존 파일은 구조 기준을 지킨다.

- S4는 src/components/management/relayNoticeTypes.ts, relayOwnerTypes.ts, management/relayNotices.ts, management/relayOwners.ts, management/relayOwnerValidation.ts를 담당한다. relayOwnerTypes.ts에서 RelayOwnerSummary 및 RelayOwnerCommand 타입을 export한다. RelayNoticeInventory에 getRelayOwners?(target: RelayNoticeTarget, request: RelayNoticeRequest): Promise<RelayNoticeResult<RelayOwnerSummary>>와 assignRelayOwner?(command: RelayOwnerCommand, request: RelayNoticeRequest): Promise<RelayNoticeResult<RelayOwnerSummary>>를 추가한다. 기존 relayNoticeMethods 생성자와 함께 제공하며 다른 계약·기존메서드에는 영향을 주지 않는다. 요청 전 형식, 응답·범위·본문 검증은 실제 어댑터에서 수행한다.
- S5는 src/components/management/RelayNotices.tsx, RelayAlerts.tsx, RelayOwners.tsx, RelayOwnerAction.tsx, relayOwners.css를 담당한다. 위 두 메서드를 모두 제공하는 경우에만 관리자 UI를 활성화한다. S4 타입을 활용한다. 기존 알림 패널의 비동기 접근 해제·사이트·세션 교체 규칙을 유지한다.
- S6는 management/relayOwners.test.ts 및 management/relayOwnerReplies.test.ts에서 실제 재고 어댑터 계약·상태·권한·거부·입출력 변조를 검증한다.
- D3는 관리 콘솔 운영자 안내 docs/prd/PRD-348-operator.md만, D4는 management/relayOwnerRequests.test.ts에서 잘못된 대상 ID·요청 키·취소·헤더·신호 전달과 fetch 횟수만 담당한다. S6과 분리한다.
- 조정자는 실제 Chrome·임시 OIDC에서 20→21대, 관리자 간 인수인계, 오래된 승인과 세션 교체, 좁은 화면, 조회자 거부를 대조한다.

## 적대 검토 반영

- S5는 부모 RelayNotices의 active, busy, clear, 확인창 소유권과 시간 제한을 기존 확인과 담당 변경이 공유하도록 한다. 한 시점에 요청과 최종 승인 대상은 각각 하나뿐이다. 닫기, 다른 기기 보기, 상위 재조회, 세션·목록 변경 시 옛 담당·승인은 폐기한다. 부모에 필요한 함수를 분리할 때 같은 디렉터리의 useRelayOwner.ts, RelayNoticeList.tsx를 사용할 수 있다. 기존 승인 동작과 접근 거부 전파를 보존한다.
- S5는 목록의 affected를 GET·POST와 대조하고, 실제 변경을 보낸 경우 assignmentRevision이 바뀌지 않으면 실패시킨다. 응답의 scopeRevision·pool·revision 및 대상 관리자도 대조한다. 앞서 조회한 사용자와 사건이 같을 때만 변경할 수 있다.
- 조정자가 임시 Chrome 하네스로 닫힌 뒤 401·403, 세션 교체 뒤 지연된 200·401, 연속 확인 클릭, 상위 목록 교체 후 기존 담당 승인 폐기, GET 19대와 목록 20대 모순, 바뀌지 않은 변경 세대와 409, 다른 관리자에게 넘긴 뒤 이상 없는 상태를 직접 검증한다. S6는 실제 어댑터의 전후 상태만 확인한다.
