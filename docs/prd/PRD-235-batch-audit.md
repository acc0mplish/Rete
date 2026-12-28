# PRD-235 일괄 확인 연결과 감사 기록 대조

#71 #64 관리자가 원작업·재확인 작업을 오갈 때 관련 감사가 사라지거나 재확인 연결이 후속 저장 중 바뀌면 성공으로 처리하지 않는다. 기존 트랜잭션과 권한·기한·멱등성 정책 보존. 개인 모드·프로토콜·외부 감사 전송 변경 없음.

- W1 integration/management/registry/batch-write.mjs 단독 신설. export function prepareBatchWrite(db,table,columns) 가 write(...values)를 반환. 내부 고정 테이블·열만 허용(아래 W2/W3 네 표). INSERT와 rowid 재조회 준비, requireReportWrite, total_changes() 전후 차이 정확히 1, lastInsertRowid로 입력 모든 열과 엄격 일치. 불일치 일반 Error(민감값 없음). 트랜잭션 직접 열지 않음. 감사 ordinal은 자동 생성.
- W2 integration/management/registry/batch-watch.mjs 및 batch-retry.mjs 단독. W1 사용. report_watch_batch_audit [operation_id,actor_hash,recorded_at,action,target_count] 시작·조회·재생·연결 모두, report_watch_batch_retry [operation_id,parent_operation_id,parent_snapshot_hash,checked_at] 생성. 기존 matchesLink 등 검증 보존.
- W3 integration/management/registry/batch-device.mjs 및 batch-history.mjs 단독. W1 사용. report_watch_device_audit [operation_id,actor_hash,id,generation,recorded_at], report_watch_history_audit [actor_hash,recorded_at,returned_count]. 기존 오류 처리와 권한 유지.
- W4 integration/management/batch-retry.test.mjs 및 batch-links.test.mjs 단독. 실제 SQLite AFTER 트리거로 부모 감사가 자식 연결 삭제, 연결 삽입 부수 변경, 연관 조회 감사 삭제·변경 시 전체 원복 및 정상 재시도 검증.
- W5 integration/management/batch-watch-atomicity.test.mjs 및 batch-device.test.mjs 단독. 시작·조회·재생·기기별·이력 감사 삭제 또는 변조 시 실패와 롤백, 정상 재시도 검증. 기존 단위 테스트 의도 유지.
- W6 integration/management/README.md 단독. 일괄 확인 조회와 신규 재확인 연결의 커밋 전 감사 검증, 실패 시 기존 작업 ID 조회와 수동 대조, 외부 체크포인트 미지원 한 단락.
- 메인 HTTPS 합성 OIDC 320px Chrome에서 연관 조회의 감사 저장 후 삭제 재현, 503 및 전체 롤백과 후속 정상 탐색·재생 확인. 과거 감사 전체의 독립 무결성은 별도다.

## 두 검토자의 차단 의견 반영 (앞선 인터페이스보다 우선)
- W1 export function createBatchWrites(db) 반환 {prepare, verify}. prepare(table,columns)는 앞의 prepareBatchWrite(db,table,columns)와 동일한 write 함수를 준비한다. 호출마다 즉시 검증하고 verify 안에서 실행 중이면 행별 검증 함수를 모은다. verify(operation)는 동기 콜백을 한 번 실행하고 반환 직전 수집한 rowid와 전체 값 재대조 후 콜백 결과를 반환한다. 중첩 거부, finally에서 수집 상태 폐기, 전역 상태 금지. verify 외 단독 쓰기도 즉시 검증한다.
- W2 createBatchWatch에서 const writes = createBatchWrites(db) 한 번 생성. 매개변수 transact를 rawTransact로 별칭 변경하고 const transact = operation => rawTransact(() => writes.verify(operation))로 모든 흐름에 적용. createBatchDevice 네 번째 인자 및 createBatchRetry 옵션 writes 전달. 두 파일은 writes.prepare(table,columns) 사용.
- W3 createBatchDevice(db, outages, reportWatches, writes) 네 번째 인자 필수. writes.prepare 사용. batch-history는 마지막 단일 쓰기이므로 createBatchWrites(db).prepare 사용.
- W4 자식 report_watch_batch INSERT의 AFTER 트리거가 부모의 선행 기기 감사를 삭제해도 반환 직전 차단·롤백되는 회귀 필수. 대상 기기 감사는 기존과 구별하여 같은 트랜잭션에서 추가된 행 삭제.
