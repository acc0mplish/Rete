# PRD-271 점유 응답과 실행 시작 직전 이력 대조 (#59 #71)
설치본의 보고 확인 점유가 부분 복원돼 감사와 다를 때 이미 시작했을 수 있는 시도를 다시 승인하지 않는다. 일괄 보고 재확인도 원래 요청 식별값과 보고 순번이 유효해야 한다. 일반 원격 작업·자동 재실행·개인 모드·API 필드·서명 변경 없음.
- W1 integration/management/registry/lease-history.mjs 신규만. export function createLeaseHistoryCheck(db, deadline) 반환 동기 함수 (watch, saved, now). 동일 트랜잭션에서 대기 watch의 세대·기기·binding·baseline_sequence=saved.sequence(안전한 0 이상), 15분 유효 구간과 현재 시각, null 종료 필드 확인. report_watch_audit는 operation_id 기준 정확히 한 건, 대기·시작시각·actor_hash(감사 actor)·기기·세대·binding·null 순번 일치. report_lease 시도 순서 1~3, 동일 결속, 요청 ID isOperationId, 순번 안전 정수로 baseline 초과, started_at null, 모두 expired 또는 맨 끝 leased만 허용. claimed_at은 watch 시작 및 이전 만료 감사 시각 이상·now 이하, expires_at=deadline(claimed_at,watch), leased는 now 미만 만료 불가(같아도 불가). report_lease_audit ordinal 순으로 시도별 leased(점유시각)와 expired인 경우 만료 감사(기한 이상 now 이하) 정확 대조. 고아·누락·추가·시각 역전·비정규 UTC·정수 넘침은 fail(503,'unavailable'). 제한된 행만 읽기. 두 점유 테이블 모두 비었고 watch 정상일 때 첫 점유 허용. 외부 I/O 금지.
- W2 integration/management/registry/report-lease.mjs만. W1 prepare에 reportLeaseDeadline 전달. 기존 settle과 idle 조건 유지. 응답을 실제 승인할 때만 기존 leased 재조회·start transition 직전, 새 점유 INSERT 직전에 W1 호출. settle에서 만료 처리한 경우 DB 최신 행 확인. 시계 역행 checking 보존. 작업 취소·일반 보고를 차단하지 않는다.
- W3 integration/management/report-lease.test.mjs만. 기존 fixture로 대기 감사 변조, 점유 감사 유실·시간·고아·시작 흔적, 이전 시도 결손, 결속 불일치 등에서 점유 재조회·시작·재발급이 503이고 쓰기 원복·재시작 후 거부, 정상 복구 뒤 1회 시작 확인. 기존 테스트 보존.
- W4 integration/management/registry/retry-lease.mjs, registry/batch-retry.mjs만. createRetryLeaseCheck 반환 함수 네 번째 필수 인자 baselineSequence 추가, 호출부가 검증한 watch.baseline_sequence 전달. 0 이상 안전 정수, 각 기존 점유 sequence는 baseline 초과 안전 정수, request_id는 isOperationId. 위반 시 기존 409 stale-watch-batch. 기존 재생 우선·무점유·시간 검증 보존. 시도별 동일 sequence는 허용.
- W5 integration/management/retry-lease.test.mjs 및 batch-retry.test.mjs만. 기존 fixture의 가짜 request-N을 유효 UUID v4로 교체, 네 번째 인자 제공. 잘못된 요청 ID·순번(0, 기준 이하, 범위 초과) 및 재시도 동일 순번, 실제 batch 재확인 차단과 무변경 검증. 기존 조건 약화 금지.
- W6 integration/management/README.md만. 불일치 시 503 점유·409 재확인 차단, 운영자 현장 저널 대조, 두 이력 모두 유실된 경우 감지 한계. 자동 재실행·신뢰 복원 단정 금지.
- 단계 A는 W3·W5 fixture만 작성하고 메인이 기존 제품에서 실패 확인. 이후 단계 B에 W1·W2·W4·W6. 메인 합성 OIDC·mTLS에서 감사 누락 시 재조회·시작 거절, 복구 뒤 한 번만 시작과 취소 후 재확인 거절 확인.

## 독립 검토 반영
- W2 request의 waiting.get 및 latest.get 등 SQLite 안전 정수 초과(ERR_OUT_OF_RANGE)는 503 unavailable로 변환. 기존 settle에서 최종 expired 감사 자체가 없거나 시계가 역행하면 checking으로 전환하고 idle로 응답하는 보수적 처리 유지. 승인까지 이르는 경로의 훼손만 503과 트랜잭션 원복 대상이다.
- W3 기존 만료 감사 누락에 대한 checking/idle과 재시작 이후 미발급을 유지한다. 만료 전 leased의 최초 감사가 유실된 채 만료 처리 후 대체 발급을 요청할 때 503, 기존 leased와 만료 감사 INSERT 모두 원복, 재기동 후에도 동일함을 검증한다.
- W2는 대기 감사 전체 스캔 방지용 인덱스 report_watch_audit(operation_id,ordinal)를 integration/management/registry/report-watch.mjs의 reconcileReportWatch에 추가한다. 테이블 필드 변경 없음.
