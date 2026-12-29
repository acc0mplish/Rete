# PRD-358 · 한국어 등록 변경 이력 화면

기준 715d0b1e. #56 #57 조직 관리자만 등록 중지·재개 증거 최근 20건 조회. #73 한국어 안내. 개인 모드·기존 등록·보안·권한 변경 없음. 기존 GET/POST와 별도 GET /api/management/enrollment-hold/history. 현재 관리자 세션 및 기존 단일 scope 전용. 서비스 토큰·쿼리·본문 금지. 한 트랜잭션 안에서 기존 무결성 검증 후 최신 차수부터 연속 내림차순으로 응답. 오류는 기존 GET 규약. 응답은 정확히 {scopeRevision,sequence,events}만. scopeRevision은 요청과 같은 64자리 소문자 hex, sequence는 현재 차수. events 길이는 min(sequence,20). 행은 정확히 {sequence,action,changedAt,approved,proofs,codes}. 차수와 건수는 음이 아닌 안전 정수, 행 차수는 양수, 홀수 pause 짝수 resume. changedAt은 UTC ISO 밀리초. 행은 당시 변경 직전 집계. 주체 해시·키·승인 원문·조직 식별자·revision 노출 금지. 0건과 오류 구분. 백업 전체 복원, 키 폐기·활성 세션 종료 증명 제외.

## 조작과 검증

조직 관리자의 등록 상태 조회 성공 뒤에만 명시적으로 이력 조회. 현재 화면과 동일 차수 및 최신 변경 시각 확인, 불일치 시 이력 숨기고 등록 상태 재조회 안내. KST, 동작과 차수 및 당시 승인·증명·미사용 시험 코드 수, 최근 20건 제한 표시. 닫기·재조회·쓰기·조직/세션 변경 후 과거 응답 폐기, 401/403 기존 처리, 민감한 문구 금지. KLIC 기존 토큰·한글·키보드·320px. data-testid hold-history-load, hold-history-close, hold-history-row, hold-history-error, hold-history-empty. 미리보기와 개인 모드 호출 금지.

정상·잘못된 형식·중복 키·지연 응답과 닫기·다시 조회를 확인한다. 이전 서버에서는 이력만 조회 불가로 안내한다.
