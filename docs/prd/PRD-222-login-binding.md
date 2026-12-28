# PRD-222 · 구성원 제거·재배정 후 조직 로그인 재사용 차단

#55 #74 #64 관리 콘솔이 구성원 제거 또는 내부 ID 재배정을 관측하면 이전 로그인을 되살리지 않는다. 외부 디렉터리 실시간 감지와 웹 제어 키·원격 세션은 별도다. 현재 프로세스의 매핑 대조에 한정한다. 개인 모드, 쿠키·응답 형식, 기존 역할·MFA 판정 유지.

- W1 integration/management/auth.mjs 단독. 로그인 성공 시 내부 member.id 원시값을 session에 복사. 기존 issuer·subject 매핑을 validSession 및 검증된 로그인 콜백에서 대조. 구성원이 사라지면 그 subject의 모든 세션을 removeSession으로 제거. ID 재배정이 확인되면 같은 subject 중 다른 ID 세션을 모두 제거. 새 ID 세션과 타 계정은 유지. 만료된 쿠키로도 매핑 유실을 관측하면 같은 대상 정리. 성공 콜백 전에도 매핑 불일치를 정리하되 검증 실패한 외부 응답으로 정리 금지. 동등 매핑 및 MFA·로그아웃 동작 유지. 저장·전송·로그 추가 금지.
- W2 integration/management/auth.test.mjs 단독. 구성원 복원 후 옛 쿠키 재사용을 가정하는 두 기존 테스트는 재로그인 후 기존 Origin·쿠키·revision·흐름·만료 검사를 그대로 유지하도록 분리. 실제 합성 OIDC에서 복수 쿠키 중 한 건만 제거 관측 후 전부 거부, 내부 ID 변경과 복원, 재배정 시 로그인 콜백, 다른 계정·새 쿠키 격리, 동일 매핑 객체 교체·MFA 보존 검증.
- W3 integration/management/registry.mjs와 registry/console-login-audit.mjs 신규 모듈 단독. 기존 auditConsoleLogin의 단일 insert를 별도 모듈로 분리, 기존 scope와 transact 유지. insert.changes와 total_changes 증가 모두 1, rowid로 5열 모두 일치 확인. 불일치 fail(503,'unavailable'). 기존 SQL 예외·비식별·권한 유지.
- W4 integration/management/server.test.mjs 단독. 기존 my logins HTTPS 검사에 감사 AFTER INSERT 삭제·변조·추가 행 때 GET/POST 모두 503, 다른 로그인과 이전 감사 유지, 이후 정상 회수 검증 추가. 기존 단언 보존.
- W5 integration/management/console-login-audit.test.mjs 신규. 실제 registry.auditConsoleLogin으로 조직·행위자·시각·대수·권한·다른 테이블 부수 쓰기와 롤백, 실패 후 재시도 검증.
- W6 integration/management/README.md 단독. 프로세스 내 매핑 유실 관측 시점·세션 범위·재로그인 및 감사 실패 동작 설명. IdP 삭제 실시간 반영·개인 모드·원격 세션 종료로 확대 해석 금지.
- 메인 합성 OIDC 320px Chrome에서 다른 로그인 회수 감사 삭제 503과 로그인 유지·재시도 확인. 외부 조직 계정·운영 로그인 조작 없음.

적대 검토 반영 · W4 기존 부수 쓰기 트리거는 COMMIT 전 차단되므로 실제 지연 FK 오류도 별도 확인. 임시 fixture에서만 console_login_audit 자체의 action 열이 read만 있는 부모 표를 참조하도록 DEFERRABLE INITIALLY DEFERRED 적용 후 revoke 커밋 실패·세션 유지, 부모 값 추가 후 정상 회수. 실제 schema 변경 금지.
