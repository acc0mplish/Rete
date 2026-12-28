# PRD-234 일괄 보고 재확인 전 설치본 점유 근거 대조

#59 #71 원래 보고 대기가 취소·만료·중단돼도 설치본의 시작 후 결과가 확인되지 않았으면 새 재확인 작업을 생성하지 않는다. 기존 재확인 작업 ID의 멱등 조회는 그대로 유지한다. 자동 재실행·범용 작업·개인 모드 변경 없음.

- W1 integration/management/registry/retry-lease.mjs 단독 신설. export function createRetryLeaseCheck(db)가 반환하는 check(row,now) 동기 함수. row는 선택된 부모 batch target (watch_id,id,generation,binding), now는 ISO. report_lease 및 report_lease_audit를 watch_id로 각각 정렬 조회. 둘 다 없으면 기존 무점유 허용. 그 외 시도 1~3 연속, 신원 일치, started_at NULL, 각 시도 감사는 순서대로 leased(시각 claimed_at)와 최종 상태 두 건만, 최종 상태는 expired 또는 마지막 closed만 허용. 감사 종료 시각은 점유 시작 이상·now 이하, expired면 expires_at 이상. 검증 불가나 checking·시작 등은 fail(409,'stale-watch-batch'). 같은 트랜잭션 내 읽기 전용.
- W2 integration/management/registry/batch-retry.mjs 및 integration/management/README.md 단독. W1 준비, 신규 생성 직전 기존 선택 대상별 검증 안에서 check(row,now) 적용. 기존 재생 경로 보존. 운영 안내에 설치본 시도와 현장 저널·보고 순번 수동 확인, 점유와 감사 모두 없는 경우의 한계 명시.
- W3 integration/management/batch-retry.test.mjs 단독. 실제 reportLease claim/start 후 취소 또는 시간 만료로 checking인 경우 신규 재확인 409, 혼합 대상 전체 원복·정상 대상 단독 허용·재기동 후 거부. 시작 전 점유 종료는 재확인 가능. 기존 테스트 보존.
- W4 integration/management/retry-lease.test.mjs 신설 단독. 실제 SQLite reconcileReportLease 및 W1 사용. 정상 0~3·closed/expired, 시도/감사만 남은 경우·역전·시각·상태·신원 불일치·누락 검증.
- W5 client/src/components/management/RetryPanel.tsx 및 RetryNotice.tsx 단독. 확인 단계와 거부 안내에 설치본 시도 결과 미확인 시 재확인 차단 가능, 현장 저널 및 보고 순번 수동 대조 안내. 거부 원인 단정 금지, 기존 문구와 동작·KLIC 유지.
- W6 client/tests/management/retryPanel.test.ts 단독. 실제 거부 안내 SSR 검증, 미확인/성공과 구별, 임의 실행 버튼·요청 없음 확인.
- 메인 합성 mTLS와 OIDC Chrome 320px로 시작 후 취소, 재확인 거부 및 기존 정상 흐름 검증. 양쪽 기록 모두 유실된 백업 복구 및 범용 작업은 별도.

## 검토 반영
W1·W4 두 테이블의 operation_id = row.watch_id로 조회한다. row.expires_at은 기존 부모 대상 조회 결과에 포함된 원작업 기한이다. reportLeaseDeadline(claimed_at, row)과 각 expires_at 일치, claimed_at < expires_at, 다음 claimed_at은 직전 expired 감사 recorded_at 이상, 시각은 정규 ISO UTC 밀리초로 검증한다. 이 조건을 독립 SQLite 테스트에 포함한다.
