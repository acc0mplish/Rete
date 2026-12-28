# PRD-231 조직 등록부와 팀 주소록 공유 수 대조

#56 #63 조직 관리자는 팀 주소록을 열 때 조회 시점 전체 현행 등록 기기 중 유효 공유가 있는 기기와 없는 기기의 수를 확인한다. 정지된 보고 기기도 등록 유지 시 포함, 계획·퇴역·세대 불일치 제외. 공유별 건수와 기기 수를 구분한다. 팀 공유는 접속 권한이 아니다.

- W1 integration/management/registry.mjs 및 registry/team-book.mjs 단독. readScopedDevices 주입. teamBook(member, body, includeCoverage=false) 세번째 인자가 true이면 관리자 GET만 허용(조회자 403, 쓰기 400). 같은 트랜잭션에서 readScopedDevices(access.allowed)와 유효 items의 siteId/id/generation 대조. 불일치 실패. page.coverage = {registered, shared, unshared} 고유 기기 수, 기존 read 감사 실패 시 응답 차단. 기본 응답 보존.
- W2 integration/management/server.mjs 및 README.md 단독. GET /team-book 선택 헤더 X-Rete-Team-Coverage: 1 하나만 허용, 중복·오류·POST 사용 400. 있을 때만 registry.teamBook(member, undefined, true). 기존 인가·쿼리 제한 보존. 문서에 조회 시점·범위·한계 명시.
- W3 client/src/components/management/contracts.ts 및 client/management/teamBook.ts 단독. TeamBookPage.coverage? 위 3개 number, request.includeCoverage?: true. 관리자 GET만 요청 헤더 추가. 미요청 응답·잘못된 키/수·고유 기기 수 또는 합계 불일치 거부. 구버전 서버가 요청 헤더 무시해 coverage 생략하면 기존 페이지 허용, 0으로 추정 금지.
- W4 client/src/components/management/TeamBook.tsx 단독. 관리자 조직 권한의 목록 GET만 includeCoverage:true. data-testid team-book-registry KLIC 기존 단락으로 '등록 기기 N대 · 공유 N대 · 미공유 N대' 표시. 조회 시점, 검색 전 전체, 접속 권한 아님 안내. target·조회자·미지원·범위 밖 행·합계 오류 시 숨김. 기존 스냅샷 만료·무효화 준수.
- W5 integration/management/team-book.test.mjs 단독. 요청 생략, 관리자 외 거부, 빈 공유·한 기기 두 팀·회수·세대 교체 또는 이동, 감사 실패 회귀.
- W6 client/management/teamBook.test.ts 단독. 요청 헤더와 응답 엄격성, 구버전 생략 허용, 조회자/쓰기 거부, 숫자·중복 검증.
- 메인 임시 OIDC HTTPS 320px Chrome 관리자·조회자 격리와 필터 독립, 헤더 검증. 개인 모드 변경·배포 없음. 개별 미공유 기기 검색은 별도.
