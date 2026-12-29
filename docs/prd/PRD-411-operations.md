# PRD-411 · #64 등록 기기의 조직 감사 수집과 누락 대조

## 범위와 검증

M3 로컬 시범. #52 검증 전 실사용자 로그를 읽거나 운영 수집을 켜지 않는다. 기존 관리 통합 환경에 명시적으로 켠 합성 시험용 입력만 추가한다. 기존 mTLS 보고 전용 리스너가 기기 인증서·조직·등록 세대·중지 여부를 검증한다. 일반 웹 포트와 세션 쿠키·Origin·Bearer 경로, 미등록·교체 기기, 꺼진 수집은 차단한다. CMP-24 없이 기기 수집이 가능해야 한다. M5 관리자 검색·내보내기·권한 부여는 열지 않는다.

POST /api/management/device-audits, 요청은 정확히 {id,generation,first,records}다. first는 1부터 시작하는 안전한 정수, records는 순서대로 1~32건. 각 레코드는 정확히 {timestamp,event,module,reason,peer,session,summary,previous,hash}다. PRD-3 11장의 9개 필드와 기존 rete-audit AuditRecord만 사용한다. 시각은 Unix 초, peer·session은 각각 16바이트, previous·hash는 32바이트 소문자 hex다. summary는 null 또는 [bytes,seconds]의 안전한 정수 쌍으로만 받는다. 이벤트 0~9, 10번 로컬 보존 앵커는 이 경로로 수집하지 않는다. 모듈·사유는 기존 등록값과 대조한다. 원문과 임의 필드는 거절한다. 저장 전 canonical CBOR 레코드의 이전 해시와 본문 해시를 확인한다.

조직·등록 ID·세대별 SQLite 트랜잭션. 연속한 체인만 반영하고 단절·역순·중복·부분 재전송을 구별한다. 동일 내용의 재전송은 한 번만 집계한다. 불일치·분기·과거 데이터 변조 시 저장하지 않는다. {accepted,duplicate,next,head}로 응답하며 누락은 409 audit-gap, 충돌은 409 audit-conflict로 처리한다. 저장소 실패는 503 unavailable, 잘못된 입력은 400 invalid-audit다. 현재 저장소의 체인과 별개 보관한 {next,head} 증거 대조는 독립 호출로 검증한다. 실제 외부 검증 주체와 조직별 보존·내보내기·관리자 변경 원장은 후속이다. 기기 로컬 감사 실패와 중앙 지연은 독립이며 로컬 위험 모듈의 기존 거부를 바꾸지 않는다.
