# PRD-303 보고 확인 시작·종료 감사의 즉시 검증 (#59 #71 #64)
조회 시 이미 저장된 기록 검증을 넘어 새 작업 생성·취소·수신·만료·중단을 기록하는 그 트랜잭션에서 감사 삭제·교체·추가 쓰기를 감지하고 되돌린다.
- A1 integration/management/report-watch-atomicity.test.mjs만. 기존 fixture와 AFTER 트리거로 시작·종료 감사 삭제, 변조·중복·작업 자체 변경 및 만료 조회 중 실패와 복구 확인. 기존 무시된 INSERT 예외 계약 유지.
- A2 integration/management/registry/report-watch.mjs만. 기존 requireReportWrite 보존. start와 transition의 작업 본체·범위·감사 쓰기 전후 SELECT total_changes() 차이가 정상 직접 쓰기 수와 일치해야 함. 이 범위에 finishLease가 만드는 정상 쓰기를 합산하지 말 것. finishLease 뒤에도 해당 작업과 신규 감사의 실제 저장 값을 기대 필드 전체로 재확인. 시작 시 optional scope 포함. 불일치 503 unavailable, 기존 예외·시간 역행과 지연 만료 의미·응답 유지. 신규 DB 구조·개별 커밋 없음.
A1 assertion RED 뒤 A2. 실제 원격 작업 실행과 별도.
