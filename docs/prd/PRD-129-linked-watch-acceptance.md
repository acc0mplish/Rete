# PRD-129 원작업 연결 정기 보고 재대기 인수 시나리오

이 문서는 운영 인수 시나리오다. 구현·시험이 완료됐다거나 화면이 준비됐다고 주장하지 않는다. 이번 범위는 서버 저장, HTTPS/웹 어댑터, 명령 생성기이며 화면 확인 버튼과 이력 탐색은 다음 단계다. 실제 합성 OIDC+HTTPS와 mTLS 재생·충돌 검증은 메인 실행 항목이다.

## 공통 전제

- 합성 관리자(OIDC/HTTPS)와 합성 기기(mTLS)만 사용한다. 실제 클라이언트 전송, 원격 실행, 개인 경로 변경은 하지 않는다.
- 부모 작업은 기존 배치 시작으로 생성됐고, PRD-128 재대조 결과가 해당 부모 작업·현재 페이지와 결속되어 있다.
- 요청 본문은 `{operationId,snapshotHash,asOf,targets:[{id,generation,watchId,state,status,lastSequence}]}`만 포함한다. `targets`는 부모의 재대조 선택 순서이며 1~100개, 중복이 없다.
- 요청은 `POST /api/management/report-watch-batches/:parentOperationId/retries`로 보내며 기존 시작과 같은 Origin·관리자·scopeRevision·JSON·본문 이후 재인증을 거친다. 조회 모드 헤더와 쿼리는 이용하지 않는다.

## 시나리오 A. 합성 관리자 정상 재대기

1. 합성 관리자가 부모 배치의 재대조 결과로 `buildWatchRetry`를 실행해 원작업과 선택 기기를 결속한 본문을 만든다. `changed` 결과가 하나라도 있거나 결과가 비었거나 부적격이면 생성기는 `null`을 반환한다.
2. 새 UUIDv4 `operationId`(부모 ID와 다름), 소문자 SHA256 `snapshotHash`, 후속 조회 ISO UTC 밀리초 `asOf`, 부모 순서의 선택 부분집합을 담아 요청한다.
3. 기대 결과:
   - 200과 기존 기본 `BatchWatchPage`를 받는다. 새 작업 ID, 선택한 부분집합만, 부모와 같은 순서, 각 대상의 새 `watchId`(부모 선택 watch 재사용 금지)가 보인다.
   - SQLite에 새 작업·새 watch·`report_watch_batch_retry(operation_id,parent_operation_id,parent_snapshot_hash,checked_at)`가 보존된다. 한 트랜잭션과 한 `now` 기준이며 새 작업 시작 감사와 부모 읽기 감사가 남는다.
   - 선택하지 않은 기기의 watch와 기존 이력은 바뀌지 않는다.
4. 형식 오류(필수 필드·타입·UUIDv4·해시·시각·개수·중복·상태/누락된 `lastSequence` 규칙 위반, 조회 모드 헤더/쿼리)는 400 `invalid-watch-batch`다. 범위 밖·타인·결속되지 않은 부모/대상은 404다.
5. UI 버튼으로 이 요청을 보낸다고 간주하지 않는다. 합성 클라이언트가 어댑터 메서드를 직접 호출한다.

## 시나리오 B. 합성 재생과 충돌

1. 시나리오 A의 성공 요청과 응답을 기록한다.
2. 시간이 지나고 대상 기기의 후속 보고가 수신된 뒤에도 같은 `operationId`와 같은 부모·같은 본문을 다시 보낸다.
3. 기대 결과:
   - 부모와 자식의 전체 권한·결속·링크를 다시 확인한 뒤 기존 자식(같은 ID, 세대, 순서, 제외 없음, 부모와 다른 유효 `watchId`)을 재생 응답한다. 새 watch를 만들지 않고 기존 자식에 대한 replay 감사만 남긴다. 기존 watch 상태 전이 감사는 유지된다.
   - 요청 해시에는 retry 도메인·부모·본문 값이 고정 순서로 포함된다.
4. 다음 충돌은 성공으로 처리하지 않는다.
   - 같은 `operationId`에 다른 본문·부모를 보내면 409 `stale-watch-batch`다.
   - replay 요청 ID를 일반 배치 시작에 쓰거나, 일반 시작 ID를 retry에 쓰면 거부된다.
   - 재생 시 자식의 ID·세대·순서·제외 없음·새 `watchId`가 요청 또는 부모와 다르면 응답과 replay 감사를 내주지 않는다.
   - 권한·결속·링크가 재생 시점에 깨졌으면 기존 자식을 그대로 내주지 않는다.

## 시나리오 C. 부적격 및 저장 실패 롤백

1. 정상 후보 요청을 만든 뒤 다음 중 하나를 일으킨다.
   - `snapshotHash` 불일치, 선택 순서/대상 불일치, 결속된 `asOf`·주체의 기존 배치 read 감사 또는 선택 대상별 `report_watch_device_audit` 부재.
   - `asOf`가 생성 시점 기준 0~120초 밖이거나 ISO UTC 밀리초가 아님.
   - 대상의 현재 상태·세대·`watchId`·`lastSequence` 불일치, `finishedAt > asOf`, `asOf` 이후 수신 존재, 현재 결속의 최신 ordinal watch가 부모 watch가 아님.
   - 대상이 현재 정지·장애·대기 상태이거나 더 새 작업이 존재함.
2. 기대 결과:
   - 어느 한 대상이라도 부적격이면 전체를 롤백하고 409 `stale-watch-batch`를 반환한다. 부분 성공·일부 대상만 새 대기는 없다.
   - 새 작업, 새 watch, retry 행, 새 작업 시작 감사, 부모 읽기 감사가 남지 않는다. 기존 부모와 기기 상태는 요청 전과 같다.
3. 저장 단계가 실패하거나 저장 결과가 무시되는 경우 503을 반환하고 동일하게 전체를 롤백한다. 반쯤 저장된 watch·retry·감사가 남지 않는다.
4. 기존 조회·일반 배치 시작 계약은 그대로 유지된다. 재시도 후 화면 이력 탐색이나 확인 버튼이 동작한다고 가정하지 않는다.
