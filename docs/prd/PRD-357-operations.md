# PRD-357 · 조직 등록 변경 이력 조회

기준 715d0b1e. #56 #57 조직 관리자만 등록 중지·재개 증거 최근 20건 조회. #73 한국어 안내. 개인 모드·기존 등록·보안·권한 변경 없음. 기존 GET/POST와 별도 GET /api/management/enrollment-hold/history. 현재 관리자 세션 및 기존 단일 scope 전용. 서비스 토큰·쿼리·본문 금지. 한 트랜잭션 안에서 기존 무결성 검증 후 최신 차수부터 연속 내림차순으로 응답. 오류는 기존 GET 규약. 응답은 정확히 {scopeRevision,sequence,events}만. scopeRevision은 요청과 같은 64자리 소문자 hex, sequence는 현재 차수. events 길이는 min(sequence,20). 행은 정확히 {sequence,action,changedAt,approved,proofs,codes}. 차수와 건수는 음이 아닌 안전 정수, 행 차수는 양수, 홀수 pause 짝수 resume. changedAt은 UTC ISO 밀리초. 행은 당시 변경 직전 집계. 주체 해시·키·승인 원문·조직 식별자·revision 노출 금지. 0건과 오류 구분. 백업 전체 복원, 키 폐기·활성 세션 종료 증명 제외.

## 검증

초기·21건 이상·재시작·권한 상실·원장 누락과 변조·미지원 요청·응답 필드 검사. 기존 상태 조회와 쓰기 회귀 확인.
