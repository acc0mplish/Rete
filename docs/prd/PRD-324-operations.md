# PRD-324 관리 보고 정지·재개와 제어 이력 저장 검증 (#58 #59 #64)
관리자가 보고 수락을 정지 또는 재개할 때 실제 저장 결과와 이력을 대조한 후에만 성공을 반환한다. 관리 보고 변경은 원격 세션 차단이 아니다. API 계약과 개인 모드 유지.
A1 coder-medium은 integration/management/report-control-integrity.test.mjs 신규만. 임시 SQLite, 공개 createRegistry 경로. 정지·재개 시 report_control의 suspended/revision 변경, 감사 actor·action·시각 변경/삭제/중복 등 부수 쓰기 유발. 503 unavailable과 전체 롤백, 같은 revision 정상 재시도, 최신 이력 확인. report_watch_audit 삽입 뒤 제어 행 변조 및 field_return 삽입 뒤 감사 변조도 검증. 기존 시험 변경 금지. 메인이 원본 해시와 assertion RED 확인 후 A2·A3.
A2 implement-med는 integration/management/registry/report-control.mjs만. 기존 write(saved,actor,body)는 {control,verify} 반환. 요청 검증과 stale 정책 유지. 안전 정수 revision 증가 보장. 제어 행·감사 각 1건 및 total_changes 대조, 실제 저장된 ID·세대·정지·회차와 감사 sequence·binding·동작·시각·actor, 직전 이력에 신규 건을 추가한 최신 20건까지 검증. 저장 직후와 최종 verify() 모두 불일치 503 unavailable. 기존 SQLite ABORT 예외 전달 유지. verify()는 검증한 control을 반환.
A3 implement-xhigh는 integration/management/registry.mjs만. controlReport에서 기존 접근권한·입력 정책 유지, 활성 결속·조직·인증서 사용 근거 확인, A2 {control,verify} 적용, 기존 대기 중단·재개·복구 기록 제거 후 트랜잭션 끝에서 실제 결속과 예상 새 회차·정지 상태를 다시 대조하고 verify() 반환. 기존 verifyStoredReportBinding 등 재사용. 실패 시 롤백.
메인 임시 OIDC·mTLS에서 성공·실패·복구 확인.
검토 반영. A1은 report_recovery 삭제 후 제어 행 또는 감사 행 변경을 유발하는 임시 트리거와 503·전체 롤백·수정 뒤 정상 재시도도 추가한다. 필요 시 report-control-transition.test.mjs를 두 번째 시험 파일로 사용.
