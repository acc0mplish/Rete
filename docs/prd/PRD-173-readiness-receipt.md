# PRD-173 · 수락 응답이 유실된 보고의 준비 점검 (#59 #101 #72)
보고 수락 확인 실패 뒤 --check로 순번을 대조한다. 현재 점검 도구는 중복 키가 있는 응답에서 마지막 값만 받아들이고 완결 여부·로컬 순번과의 모순을 검사하지 않는다. 기존 PRD-30·70에 따라 불명확한 응답은 실패한다. 재시도·보고 전송·상태 저장·서버 변경·인증 변경 없음. 개인 경로 유지.
- W1 integration/management/readiness-reply.mjs 신규 export function parseReadinessReply(bytes, localSequence) 성공 시 {state,hasReport,collectionOutage}, 실패 시 고정 Error('Invalid readiness response'). Buffer 1~4096, 엄격 UTF-8, BOM 거부, 평면 JSON 객체·정확한 세 필드와 두 boolean, 중복 키(escape 포함) 거부. 순서·공백 허용. 기존 watch-transport의 검증 참고. localSequence=null이면 initial/behind/suspended, 양의 안전 정수 MAX_SAFE_INTEGER 미만이면 current/ahead/behind/suspended만. initial은 hasReport=false. 사업장 이동 후 current·behind도 hasReport=false 가능. 수집 장애와 독립.
- W2 integration/management/report-readiness.mjs 단독. 기존 sendReadiness 인자 유지, 요청 시점 localSequence 고정, W1 적용. 기존 설정 경로와 10초 제한·mTLS·단일 POST 유지. HTTP 200, application/json 단일 헤더와 선택적 UTF-8 charset만, 정상 종료 complete===true, 중단·중간 종료·비 Buffer·4096 초과·요청/응답 오류·호출 취소·시간 초과 시 한 번만 실패·정리. 오류에 원문/인증/로컬 경로/취소 원인 미포함. 이미 취소된 경우 전송 없음. 기존 report-ack/watch-transport의 생명주기 참고.
- W3 integration/management/readiness-reply.test.mjs 신규 node:test W1 경계와 실패·유출 없음, 중복 및 이스케이프·BOM·타입·순번 조합·사업장 이동·4096 검증.
- W4 integration/management/report-readiness.test.mjs 단독. 기존 모의 정상 응답에 complete와 적합한 localSequence 적용, 5상태·기존 테스트 보존. 모순·헤더 중복·잘린 응답·최대 크기·청크·오류 처리 검증.
- W5 integration/management/readiness-lifecycle.test.mjs 신규 node:test W2 합성 취소 전/중·응답 전후 오류·조기 종료·기한·중복 완료·민감 정보 미노출·단일 전송 및 정리. 실제 대기·네트워크 없음.
- W6 integration/management/README.md 단독. --check 응답 실패와 순번의 의미·사업장 이동 뒤 current와 수신 이력 분리·다음 주기 및 재전송 금지 안내 보완.
메인 합성 mTLS와 OIDC에서 저장 실패·응답 손실·중복 방지·재시작·점검 무변경 확인. 서버 테스트와 독립 검토 2건.

## 검토 반영
기존 중복 상태·미완료 응답·localSequence=7에서 initial 수락을 합성 전송으로 재현했다. W1/W2에 명시한 엄격 파싱 및 전송 수명주기로 해결한다. W2 및 W5 취소 오류 이름은 AbortError, 시간 초과는 일반 오류로 구분. 모의 요청 destroy는 선택적이다.
