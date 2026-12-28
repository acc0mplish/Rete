# PRD-201 · 설치본 보고 점유와 감사 저장 대조

#59 #71 · 설치본 보고 확인 작업의 점유·시작·만료·종료·수신·확인 중 변경을 감사 행과 한 쌍으로 검증하고, 시작 응답 없이 만료된 세 번째 점유를 관리자가 구별한다. 범용 작업 실행, 재시도 정책, 외부 발송, 원격 제어, 개인 모드 변경 없음.

- W1 integration/management/registry/lease-write.mjs 단독. export function prepareLeaseWrite(db)가 동기 함수 (expected, write) 반환. expected는 report_lease의 실제 11개 열 이름과 값 전부 및 recorded_at 추가. 기존 트랜잭션 안에서 total_changes() 전후 차이 정확히 2, write() 한 번만 실행해 돌려받은 SQLite 감사 INSERT 결과의 changes 1, lastInsertRowid로 감사 행 operation_id·attempt·state·recorded_at, PK로 점유 11개 값 전부 확인. 불일치 시 일반 Error, 민감값 금지. 트랜잭션 생성·종료하지 않는다. SQL 미리 준비.
- W2 integration/management/registry/report-lease.mjs 단독. createReportLease에서 W1 준비. 최초 및 후속 claim INSERT와 transition UPDATE 모두 W1으로 감싼다. 콜백 안 기존 requireReportWrite로 점유 변경 1건 확인 후 audit.run 결과 반환. expected는 기존 열 형식, 갱신은 lease 원본에 변경값 덮어쓰기, recorded_at: now. 기존 상태·멱등성·시계·한도 처리 보존.
- W3 integration/management/report-lease.test.mjs 단독. 기존 fixture 활용. AFTER 트리거로 점유/감사 삭제·변조·추가 쓰기 시 claim, start, 취소, 보고 수락 및 만료 후 다음 claim 경로 롤백과 트리거 제거 후 재시도·재시작 상태 확인. 시작 응답 후 만료는 checking 유지. 운영 코드 편집 금지.
- W4 client/src/components/management/{WatchAttempts,BatchAttempts}.tsx 단독. 최신 attempt===3 및 state expired일 때만 data-testid watch-attempt-limit에 같은 확인 작업의 점유 3회 한도 도달과 현장 저널·예정 보고 순번 수동 대조 안내. 일괄 요약에도 해당 기기 1대 이상이면 data-testid batch-attempt-limit에 대상 대수와 수동 대조 안내. checking과 분리, 설치본 실행·성공·실패 단정 금지. 기존 KLIC와 한글 문구 보존. 버튼·요청 없음.
- W5 client/tests/management/attemptLimit.test.ts 단독. Vite SSR W4 실제 두 컴포넌트의 1·2·3차 만료 및 3차 checking/started/received, 제외·무시도와 혼합 기기 수, 버튼 없음 검증. 기존 watchAttempts.test.ts 참고.
- W6 integration/management/README.md 단독. 기존 점유 절에 트랜잭션 내 검증·불일치 시 롤백·한도 도달과 checking 구분 및 재기동 후 현장 대조 방법 명시. 기존 이력 전체 무결성이나 범용 작업 지원 주장 금지.
- 메인 합성 OIDC·mTLS에서 감사 저장 결함과 재기동, 관리자 웹 320px, 관리 서버·콘솔·타입 검사 및 독립 검토 2건 확인.
