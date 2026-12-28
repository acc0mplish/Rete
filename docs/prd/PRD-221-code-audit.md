# PRD-221 · 개발 등록 코드 발급과 소비 감사 대조

#57 #64 관리자가 발급된 것으로 확인한 코드와 일회 소비 기록이 적어도 해당 SQLite 트랜잭션에서 감사와 일치해야 한다. 기존 승인·검증·인증·요청 제한·시계·오류 계약 및 SQL 예외 유지. 암호 알고리즘 변경, 운영 키 접근, 코드 원문 저장·로그, 개인 모드 변경 없음.

- W1 integration/management/registry/enrollment-code-writes.mjs 신규. export function createCodeWrites(db) 반환 {record,writeOne}. record(result,now,review=null,actor=null) 기존 enrollment-code.mjs의 감사 6열 및 null 처리, ISO 시각 그대로. 발급·소비·실패 모두 insert 한 건과 total_changes 증가 1, rowid로 6열 전체 확인. writeOne(statement,...params)는 바로 전후 total_changes와 run.changes가 모두 1인지 검사하고 run 결과 반환. record도 writeOne 사용 후 run 결과 반환. 불일치 fail(503,'unavailable'), 기존 SQL 예외는 유지. 원문 로그 금지.
- W2 integration/management/registry/enrollment-code.mjs 단독. 기존 audit/record를 W1으로 교체. 코드 INSERT와 소비 UPDATE는 writeOne. 발급 시 기존 활성 행이 있을 때만 writeOne으로 해당 행 무효화 후 삽입. 발급 후 활성 행이 정확한 대상·revision·verified_at·actor·만료와 일치하는지 확인, 소비 후 현재 id 활성 행 없음 확인. 실패 시 같은 트랜잭션 롤백. 기존 검증·서명·메시지·만료·시계·초기화 유지. 실패 감사도 W1 사용.
- W3 integration/management/enrollment-code.test.mjs 단독. 기존 fixture로 issued·consumed·failed 감사 IGNORE·삭제·변조·추가 쓰기 실패와 롤백, 정상 재시도·이미 소비한 코드 재사용 거부, 기존 단언 유지. 실제 키 사용·출력 금지.
- W4 integration/management/enrollment-code-storage.test.mjs 신규. 실제 임시 registry와 합성 fixture로 코드 행 INSERT 누락·사후 변경, 교체 무효화 무시, 소비 UPDATE 변조/삭제에 대한 503·롤백과 정상 재시도 확인. 기존 테스트 도우미 참고. 원문 노출 금지.
- W5 integration/management/enrollment-code-writes.test.mjs 신규. W1 임시 SQLite 단위 검사. 기록 6열과 빈 값, 타 테이블 부수 쓰기·누락·SQL 예외, 한 트랜잭션 내 이전 변경량 분리. 실제 코드 불필요.
- W6 integration/management/README.md 단독. 개발 전용, 성공과 실패 감사·저장 오류 시 상태 확인 및 재시도, 일회 표시·운영 발급과 차이, 요청 제한 명시.
- 메인 임시 HTTPS·OIDC에서 감사 누락 시 응답과 롤백, 승인된 합성 코드 재시도·소비·재사용 거부 검증. 운영 등록과 중앙 감사는 별도.
