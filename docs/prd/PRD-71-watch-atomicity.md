# PRD-71 단건·일괄 보고 확인 작업의 저장과 감사 (#59 #64 #71 #101)
관리자가 보고 확인을 시작·취소하거나 수신을 정지·재개할 때 일부만 저장된 결과를 성공으로 표시하지 않는다. 자격·원격 명령·개인 경로 변경 없음. 기존 권한·오류·응답 계약과 idempotency 유지.
- W1 integration/management/registry/{report-watch,report-control}.mjs만. PRD-70 requireReportWrite를 시작·조건부 그룹 결속·전이·감사·수신 정지/재개와 이벤트에 적용한다. 모든 필수 쓰기는 정확히 1행, 무시되면 일반 오류로 전체 트랜잭션 롤백. 기존 requireWrite 선택 플래그 제거. 정상적인 상태 유지·재전송·미분류는 불필요한 쓰기 없음. 정상 만료 전이 후 충돌 409의 기존 커밋 유지. report 수신 경로 회귀 금지.
- W2 integration/management/registry/{batch-watch,batch-history}.mjs와 필요 시 batch-integrity.mjs만. 묶음 생성·각 대상·start/read/replay 감사에 requireReportWrite. 새 묶음은 최초 응답 전 저장 대상 수·순서·ID·세대·결속을 요청한 원본과 대조, 누락·변경은 오류로 롤백. 기존 묶음 상세/재요청 및 이력은 동일 operation_id의 유일한 start 감사(동일 actor_hash, recorded_at=started_at)의 target_count 1..100과 저장된 대상 수 일치, ordinal 0부터 연속·ID 중복 없음 필수. 불완전하면 상세와 replay는 동일 404, 이력은 묶음 전체 제외, 기존 커서·권한·현재 결속·필터 유지. 시작 감사 없는 과거 자료를 새로 만들어 보완하지 않는다. 관리자별 이력 조회에서 묶음마다 감사 테이블 전체 스캔 금지. 이 방식은 누락 및 구조 오류만 다루며 위변조 증명 아님.
- W3 integration/management/report-watch-atomicity.test.mjs 단독. 단건·수신 제어·그룹·감사 INSERT/UPDATE RAISE(IGNORE), 강제 만료와 취소·정지 경합, 실패 전후 SQLite 상태·감사 비교, 정상 재시도·재시작·동일 작업 ID 보존.
- W4 integration/management/batch-watch-atomicity.test.mjs 단독. 시작·두 번째 대상·start/read/replay 감사 무시, 일괄 조회 중 만료 롤백, COMMIT 실패 및 기존 대상 삭제·순서 누락·중복·시작 감사 누락/중복 등 격리. 정상/제외 대상 혼합과 재요청, 커서 변경. 실제 임시 SQLite 사용.
- 메인은 합성 OIDC 및 mTLS Chrome·HTTPS에서 실패 응답 503, 재조회, 중복 없는 감사·정지·재시작 대조. 코드와 UI 출력에 비밀 추가 금지.

## 독립 검토 반영
- W1 registry/report-recovery.mjs 추가. 수신 제어에서 기존 복구 근거 삭제 후 잔존하면 롤백. 없는 행 삭제 허용. W3 삭제 무시 회귀 포함.
- W2 최초 응답 전 startForBatch가 반환한 watchId·exclusion도 저장값과 일치해야 함. W4 AFTER INSERT 변조 회귀 포함. 기존 묶음의 비제외 대상은 report_watch 참조 존재·actor_hash·대상 ID·세대·결속·시작 시각 모두 확인한다. 불일치 시 상세·재요청 404와 이력 전체 제외, 타인 작업 상태 변경과 감사 추가 없음. W4 검증 포함.
- W2 report_watch_batch_audit에 operation_id 비고유 부분 인덱스 WHERE action = 'start' 추가. W4 EXPLAIN QUERY PLAN으로 시작 감사 검색 인덱스 검증. 시작 감사의 유일성은 해당 operation_id의 모든 start에서 검사하고 이후 소유자 등 대조.
