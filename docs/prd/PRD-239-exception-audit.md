# PRD-239 등록 예외 담당자와 변경 이력 대조

#57 #64 예외 저장·인수·해제·담당자 무효화 중 실제 소유자나 감사 기록이 바뀌어도 성공하던 경로를 차단한다. 기존 권한·등록 절차·개인 모드를 유지한다.

- W1 integration/management/registry/access-audit.mjs 단독. 기존 prepareAccessAudit의 허용 목록에 enrollment_exception_audit와 enrollment_exception_queue_audit 추가. 열 순서는 현재 enrollment-exception.mjs INSERT를 따르며 ordinal 제외. 기존 세 표 호환. 기존 인터페이스 보존.
- W2 integration/management/registry/enrollment-exception.mjs 단독. 두 감사 INSERT에 W1 .write 적용. stateWriter UPDATE의 단일 변경(total_changes 차이 1), 전체 최종 열 재조회와 기대값 대조. 시작 시 관리자 갱신·예외 삽입 및 삭제도 예상한 변경 수와 total_changes 차이 검사해 후속 쓰기의 감사 삭제 차단. 실패 시 기존 fail(503,'unavailable'), 원자성과 SQL 오류 전파 보존.
- W3 integration/management/enrollment-exception.test.mjs 단독. 실제 SQLite 저장·인수·해제 시 담당자나 상태 변조, 감사 삭제·변조 시 전체 원복 및 동일 revision 정상 재시도 검증.
- W4 integration/management/exception-history.test.mjs 단독. 변경 이력 조회 감사 삭제·변조, 재기동 시 기존 담당자 무효화 감사 또는 후속 상태 갱신 중 감사 삭제 실패·롤백·재시도 검증.
- W5 integration/management/onboarding-exceptions.test.mjs 단독. 담당 조건 목록 감사 사후 삭제·변조·부수 변경 실패, 이전 상태 보존 및 정상 재조회 검증.
- W6 integration/management/README.md 단독. 감사·소유자 저장 실패 시 재조회와 수동 확인 안내, 이전 감사 독립 검증·실제 설치와의 차이 한 단락.
- 메인 합성 OIDC HTTPS에서 감사 삭제 503과 이전 상태 유지, 정상 재시도 및 320px 조회 확인. 독립 감사 보관과 실제 현장 등록은 별도.
