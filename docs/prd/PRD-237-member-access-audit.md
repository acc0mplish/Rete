# PRD-237 구성원 열람·팀 공유 회수 감사 대조

#55 #63 #64 관리자 구성원 조회, 팀 주소록 공유·회수 및 변경 이력 조회에서 감사 저장 뒤 삭제·변경된 행을 성공으로 처리하지 않는다. 회수 실패 시 공유가 아직 유효할 수 있다. 관리자는 최신 조회 후 회수를 다시 확인한다.

- W1 integration/management/registry/access-audit.mjs 신규 단독. export function prepareAccessAudit(db,table) 반환 write(...values):boolean. 내부 Map으로 member_scope_read_audit, team_book_audit_access 두 표는 organization_id,actor_hash,recorded_at,returned_count, team_book_audit는 기존 INSERT 순서 11개 열 고정. 한 건 삽입과 lastInsertRowid 전체 값 엄격 대조. 두 팀 표는 total_changes() 증가 1 필수. 구성원 표는 기존 지연 FK 트랜잭션 검사 보존을 위해 쓰기 직전 최대 rowid(빈 표 0) 뒤 새 행만 최대 2개 조회해 정확히 한 건인지와 rowid·값 검증. 불일치 false, SQL 오류 그대로 전파. 트랜잭션 자체 제어 금지.
- W2 integration/management/registry/member-scopes.mjs 및 registry/team-book-audit.mjs 단독. W1으로 두 조회 감사 쓰기 교체. 기존 오류 메시지·503·권한·조회 범위 유지.
- W3 integration/management/registry/team-book.mjs 및 integration/management/README.md 단독. W1으로 팀 읽기·공유·회수 감사 교체. 기존 오류 메시지 유지. 운영 문서에 감사 실패 시 회수 완료 단정 금지, 재조회와 재시도, 과거 감사 외부 검증 한계 명시.
- W4 integration/management/member-scopes.test.mjs 및 member-device-counts.test.mjs 단독. 감사 삭제·변조·추가 시 일반·기기 및 기기 수 조회 롤백, 정상 재시도 및 기존 관리자 신원으로 강등·삭제된 구성원 조회 거부 검증(변경된 구성으로 새 레지스트리 열기). 기존 FK 검사 보존.
- W5 integration/management/team-book.test.mjs 단독. 감사 삭제·변조·추가 시 공유·회수·읽기 롤백, 실패한 회수의 기존 열람 유지와 재시도 성공 뒤 차단 확인.
- W6 integration/management/team-book-audit.test.mjs 단독. 접근 감사 삭제·변조·부수 변경 실패, 기존 이력 원복 및 재조회 검증.
- 메인 합성 OIDC HTTPS 320px Chrome 구성원 조회와 공유 회수 감사 결함 주입·롤백·재시도 검증. 개인 모드·실제 IdP 변경·외부 감사 저장 및 실시간 역할 동기화 제외.

## 양쪽 검토의 차단 의견 반영 (우선 적용)
- W1 세 표 모두 total_changes() 차이 1 및 전체 열 재조회 필수. 최대 rowid 방안 폐기. 기존 누락·변조·음수 rowid 추가도 차단. 외래키 테스트 때문에 제품 코드에 예외를 두지 않는다.
- W4 기존 두 파일 및 integration/management/member-name.test.mjs, integration/management/member-teams.test.mjs의 지연 FK fixture 단독 소유. 기존 트리거가 다른 표를 쓰면 새 검사가 먼저 차단하므로 별도 공유 테스트 헬퍼 integration/management/tests/member-audit-fk.mjs에서 테스트용 member_scope_read_audit를 기존 4열·rowid와 데이터를 보존하면서 organization_id가 빈 부모 테이블을 참조하는 DEFERRABLE INITIALLY DEFERRED FK로 재구성한다. 준비 시 외래키 제약 위반이 없도록 기존 행을 복사한 후 테스트용 부모 행 제거는 별도 inspect 연결에서 foreign_keys=OFF 잠시 사용하거나 기존 rowid와 다음 rowid를 구분하는 다른 fixture 사용. 실패 후 부모 채워 정상화. 기존 실제 COMMIT 실패 단언 유지. 음수 rowid 부수 삽입 거부 테스트 포함. 다른 테스트 동작 유지.
