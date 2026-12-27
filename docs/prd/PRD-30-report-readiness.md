# PRD-30 · 등록 설치본의 첫 보고 전 상태 점검

#57·#58·#59·#72. 로컬 개발용 보고 도구에 명시적인 읽기 전용 점검을 제공한다. 조직이 이미 승인한 설치본의 현재 인증서 결속, 정지, 순번 준비 상태와 현 결속의 보고 유무를 확인한다. 조직 가입·신뢰 승인·발급·보고 전송·원격 실행이 아니다. 개인 모드와 기존 보고 주기·기본 인수는 유지한다.

- 보고 전용 mTLS 포트에서만 POST /api/management/report-readiness. 요청은 정확히 {id,generation,localSequence}. 현 보고와 같은 ID와 양의 안전 정수 세대, localSequence는 상태 파일 부재 시 null 또는 1 이상 MAX_SAFE_INTEGER 미만의 정수다. 응답은 정확히 {state,hasReport,collectionOutage}. 두 boolean은 현 결속의 received_at 유무와 사업장 수집 장애 여부다. state 우선순위는 보고 정지 suspended, localSequence=null 이고 서버 순번 0일 때 initial, null 이고 서버 순번 양수이거나 로컬이 서버보다 작으면 behind, 같은 양수면 current, 로컬이 더 크면 ahead. 로컬이 앞서도 이전 요청이 실패했을 수 있으며 자동 조정하지 않는다. 장애 여부와 수신 정지는 별개다. 서버 순번·인증서·원시 설정·다른 설치본 정보는 출력하지 않는다. 점검 직후 상태가 바뀔 수 있어 실제 보고의 모든 재검증을 유지한다.
- W1 integration/management/{registry.mjs,readiness.test.mjs}. registry.reportReadiness(fingerprint,body) 단일 읽기 트랜잭션, 기존 승인 설정과 활성 결속·사업장·세대·지문 일치 확인. 불일치는 같은 403 forbidden. 잘못된 본문 400 invalid-readiness. 보고·감사·순번·시간·이력 변경 없음. 실제 보고는 정지 시 계속 거절한다. 직접 레지스트리 테스트로 상태별, 재등록 시 세대·인증서 교체와 서버 순번 0 및 새 상태 부재 시 initial, 동일 세대 사업장 이동 시 순번 유지와 일치 시 current, 두 경우 모두 hasReport=false, 잘못된 결속, 퇴역, 장애, 부작용 없음 확인.
- W2 integration/management/{server.mjs,server/http.mjs,server.test.mjs}. 보고 전용 경로와 기존 reportBody 수준 크기·시간·JSON 타입 제한. 쿼리와 추가 필드 거절. Cookie·Origin·Authorization 혼용 거절. 인증서 기반 fingerprint만 사용, 브라우저·다른 메서드 404 유지. 현재 보고 계약과 구분, 거부와 정상 테스트.
- W3 integration/management/{report.mjs,report-readiness.mjs,report-readiness.test.mjs,README.md}. node report.mjs CONFIG --check 단독 옵션만 추가, 기존 parseArgs 반환 유지. 기존 로컬 보고 URL·인증서·상태 결속 검사 재사용. 로컬 상태는 안전한 경로의 파일 부재일 때만 null, 존재하나 읽기 실패 또는 심볼릭 링크·불일치는 실패. 상태 파일·잠금·기능 탐색·순번·재시도·보고 자체를 변경하거나 실행하지 않는다. HTTPS 127.0.0.1 보고 포트 고정, 인증서 검증, 리디렉션 금지, 10초 이내와 응답 최대 4096바이트, 올바른 JSON MIME 및 엄격한 DTO. 성공 stdout은 JSON 한 줄로 위 세 필드만, suspended·behind도 점검 성공은 0, 오류는 비영 및 고정 문구만. 진단 한계 및 조치 안내와 단위 테스트 포함.
- W4 integration/management/tests/acceptance/report_readiness.py. --config server.json --chrome 로 신선한 setup.py 시험 환경 및 실행 중인 서버에 대해 실제 CLI·합성 OIDC 관리자·mTLS 통합 검증. 첫 점검 initial, PRD-29 대기 유지와 상태·잠금 미생성, 실제 --init --once 이후 current와 대기 해제, 정지·재개 및 점검 시 파일과 서버의 순번·시간·이력 불변 검증. 다른 시험 인증서 결속과 잘못된 상태 거절. 비밀·원문 출력 및 운영 환경·원본 설정 수정 금지. 임시 시험 파일은 전용 위치에서 정리한다.

한 GH-101 lane에서 독립 작업. 모든 시험은 새 합성 환경에 한한다. 코드에 운영 자격을 넣지 않는다.

## 검토 반영

재등록 이전의 상태 파일은 결속 불일치로 거부한다. 점검의 URL은 설정된 보고 주소의 동일 HTTPS 127.0.0.1 포트를 사용하며 경로만 바꾼다. 상태 파일 부모 디렉터리는 기존 잠금 디렉터리 검사와 동일한 조건을 확인하고 잠금을 생성하지 않는다. 보고 포트에서도 전체 헤더 바이트 제한을 유지하면서 개수에 따른 헤더 누락을 방지한다.
