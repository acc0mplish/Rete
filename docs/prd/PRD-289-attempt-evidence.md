# PRD-289 단건·일괄 설치본 시도와 점유 감사 대조 (#71 #59 #64)
마지막 상태만 남은 불완전한 점유 이력을 완전한 시도처럼 보여주지 않는다. 설치본 시도 포함 조회에서만 점유·시작·종료 순서와 기록 시각을 검사한다. 일반 조회, 기존 권한, 시계 역행과 만료 감사 유실 시 확인 중 보호, 개인 모드 유지.
- W1 integration/management/registry/attempt-evidence.mjs 신규만. export function createAttemptEvidence(db) 반환 (watch,rows)=>void. rows는 상태 정산 후 DB lease 원본 행 배열. operation_id의 report_lease_audit ordinal순 최대 10행 조회. 시도별 leased(시각 claimed_at 일치), started(started_at 존재 시 시각 일치), 종료 상태(expired/closed/received/checking) 정확한 순서·개수 검증. checking이면서 started_at null일 때 leased→checking 및 leased→expired→checking 둘 다 허용. 모든 감사 시각 정규 ISO, expired는 expires_at 이상, received는 watch.finished_at 일치. checking의 시각 역전 허용. 누락·중복·고아·시도 순서 불일치·큰 정수 등 503 unavailable. 시도 없는 경우에도 고아 검사. 비밀 필드 반환 없음.
- W2 integration/management/registry/watch-attempts.mjs만. W1 연결. 기존 validWatch/validAttempt 및 정산 유지. 행 없어도 감사 확인. settleLease 후 상태가 달라지면 실제 저장된 행을 재조회해 변경된 마지막 상태와 동일성 확인 뒤 W1 검사. 원래 행의 나머지 필드·이전 시도 유지 확인. 최대 3행, 초과와 ERR_OUT_OF_RANGE는 503. 기존 반환 형식과 batch 추가 검사 유지.
- W3 integration/management/watch-attempts.test.mjs만. 단건 시작·수신 완료에서 첫 점유 또는 시작 감사 누락, 시각 변조, 고아·중복, 순서 이상, 만료 정산 중 앞선 감사 결손 각 503과 롤백, 복구 후 조회 확인. 기존 checking 경계 테스트 유지.
- W4 integration/management/batch-attempts.test.mjs만. 마지막 상태를 유지하고 과거 감사만 삭제·시각 변경·중복할 때 전체 일괄 시도 조회 503 및 다른 행 정산·감사 롤백과 복구 재조회. 일반 조회 호환.
- W5 integration/management/attempt-evidence.test.mjs 신규만. W1 독립 SQLite 단위. 시도 3회, 정상 상태별 경로, checking 두 경로·역행, 10행 초과·잘못된 시각·잘못된 시도 번호 등.
- W6 integration/management/README.md만. 조회 범위와 오류·확인 중 보호, 전체 근거 유실 탐지 한계·자동 실행 금지.
단계 A W3 W4 fixture만, 메인 원본 실패 후 나머지 배정. 임시 OIDC mTLS에서 시작 후 첫 점유 감사 삭제·단건/일괄 503 및 복원 확인. 독립 검토 후 통합.
독립 검토 반영. W1은 이전 시도 expired.recorded_at이 다음 claimed_at보다 늦으면 거부한다. 같은 시각 허용. W3 W4 W5는 이 회귀 사례 포함. checking 역행 예외 유지.
