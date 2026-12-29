# PRD-300 관리 작업과 점유 이력 대조 (#59 #71 #64)
단건·일괄 보고 확인의 시도 이력을 보여 줄 때 원작업 감사가 없거나 맞지 않으면 전체 503. 실행 여부를 성공으로 추정하거나 재발행하지 않는다.
- A1 integration/management/watch-attempts.test.mjs 및 batch-attempts.test.mjs만. 기존 임시 fixture에 waiting 감사 누락·중복·actor/결속/시각 불일치, terminal 감사 누락·변조, 잘못된 request_id 사례와 일괄 실패 롤백을 추가한다. 정상 취소와 지연 만료·시계 역행 보존.
- A2 integration/management/registry/watch-attempts.mjs만. 읽기 시 검증. request_id는 isOperationId 필수. report_watch_audit 원작업 시작 한 행과 종료 시 정확히 한 행, 순서·id·세대·binding·state·actor·sequence·recorded_at 대조. 시작과 취소는 actor_hash, 나머지 종료는 system. 만료 recorded_at은 expires_at 이상, 역행 interrupted는 finished_at이 시작 시각이고 기록 시각은 그 이전일 수 있다. 다른 정상 종료 시각은 일치. 실제 transition 경로 확인. 기존 시도 감사·기본 조회·권한·트랜잭션 유지. 응답 필드 추가 금지.
A1 후 제품 해시 확인과 assertion RED 기록 뒤 A2. 실행 작업은 기존 보고 확인에 한정한다.
검토 반영. 이번 범위는 시도 조회 진입 시 이미 저장된 원작업 감사이며 같은 조회 중 settle이 새로 쓰는 종료 기록의 즉시 검증은 별도다. 범위 밖 완료 주장 금지.
