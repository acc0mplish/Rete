# PRD-180 · 조직 관리자 변경 후 접근과 감사 대조

#52 #55 #64 · M2-11 검증 패키지에 기존 개발용 조직 콘솔의 권한 회수 검사를 추가한다. M3 감사·정책 및 M5 진입 조건은 그대로 유지한다. 운영 권한·자격 변경, 외부 IdP, 디렉터리 실시간 동기화와 정책 명령을 다루지 않는다.

- W1 tests/acceptance/access_recheck.py 단독. python3 -B integration/management/tests/acceptance/access_recheck.py --chrome 한 번으로 실행. 외부 설정 인자 없이 매번 비공개 임시 폴더 아래 setup.py로 새 합성 환경 생성, client/management/build.mjs 빌드. provider 9445는 유지하고 server 9443/9444는 같은 SQLite로 두 번 기동. 첫 단계는 기본 설정. 중지 후 생성된 server.json만 u1 viewer s1, u2 admin s1/s2로 바꾼다. 기존 인증 정보 변경 금지. 같은 Chrome 인스턴스와 페이지 유지. 자식 기동 실패·포트 충돌 감지, 타임아웃 및 종료 보장. 기존 check.spki_pin과 인증서 한정, 로그·예외에 쿠키·리비전·비밀 노출 금지.
- W1 호출 순서. from access_browser import before, after 및 from access_audit import verify_audit. page, old_revision = before(browser, origin) 다음 verify_audit(db_path, 1). 서버 재시작 후 after(browser, page, origin, old_revision) 다음 verify_audit(db_path, 2). db_path는 pathlib.Path. 성공 시 PASS PRD-180 출력.
- W2 tests/acceptance/access_browser.py 단독. check.py 공용 함수 사용. before는 폭 390에서 u1 로그인, 전체 기기·관리자 확인, /member-scopes 전체 2명 GET 정확히 한 번 성공, 목록 화면 유지. after는 기존 쿠키 /me 및 /member-scopes 거부, 같은 페이지 u1 재로그인 시 옛 revision 거부, 새 revision에서도 관리자 조회 403, pc1만 조회, pc2 상세 404와 조직 메뉴 숨김 확인. 새 컨텍스트 u2 관리자 로그인 후 두 기기와 역할 교환 확인, 관리자 /member-scopes 전체 2명 성공 한 번. UI에서 자동 감사 조회를 일으키지 않는다. 승인·설정 쓰기 없음. 로그·예외에 원문 금지.
- W3 tests/acceptance/access_audit.py 단독. verify_audit(db_path, stage)에서 SQLite 읽기 전용으로 member_scope_read_audit 열 허용목록과 행 순서·총수·조직·actor_hash·반환 수 2·유효 UTC 시각을 확인한다. 1단계 m1 한 건, 2단계 m1 다음 m2 총 두 건. 실제 해시 계약을 사용한다. 민감값을 출력하지 않는다. 잘못된 단계 거부.
- W4 integration/management/README.md 전용. 전제·실행·증거·제약을 짧게 기록한다. 저장되는 것은 조회 감사다. 역할 변경 자체가 중앙 감사에 남았다는 의미로 해석하지 않는다.
- 메인은 잘못된 감사 데이터 거부와 두 차례의 실제 Chrome 실행, 독립 검토 및 하네스 검증을 담당한다. 외부 CI·실기기·서명은 보류한다.
