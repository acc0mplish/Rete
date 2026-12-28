# PRD-117 그룹 한정 보고 정지·미보고 기기 조회 (#97 #59 #64 #101)
운영자가 기존 inventory:read 범위에서 보고 정지, 최초 보고 대기, 이전 보고 보유 기기를 대조한다. 현재 등록 결속 기준. 지연·온라인·수집 장애 여부나 재개 가능성을 단정하지 않는다. 개인 경로·관리자 UI·권한·토큰·설정 변경 없음.
- GET /api/service/v1/inventory 선택 조건 reportStatus=suspended|never|reported. 기존 행 reportSuspended가 true면 과거 보고와 무관하게 suspended. false이고 lastReportAt이 null이면 never, 나머지 reported. 응답 모양 고정. 기존 device, versionState, 권한 있는 feature·featureStatus와 교집합, 그룹 및 결속 제한과 전체 스냅샷 유지. 필터 후 total과 20행 페이지. 커서에 선택 조건 결속, 변경·제거·추가하면 cursor-expired, 미지정 기존 계약 보존. 빈 값·중복·잘못된 값 400 invalid-query. 성공·오류·거부 감사와 저장 실패 차단 유지. 다른 서비스 API에는 확장 금지.
- W1 integration/management/registry/service-inventory.mjs 단독. 위 서버 구현.
- W2 integration/management/service-inventory.test.mjs 또는 새 service-report-status.test.mjs 단독. 실제 DB 권한·그룹·정지 과거 보고 유무·미보고·보고·교집합·20+1과 0건·커서·오류 감사·저장 실패 검사.
- W3 integration/management/inventory-cli.mjs 및 README.md 단독. --report-status 선택값 지정 시에만 parseArgs에 reportStatus. 기존 readPage의 featureStatus 뒤 reportStatus 선택 인자 추가. 요청값·응답 행 일치 검증하고 CLI 실행과 연결. 기존 stdin·로컬 HTTPS·오류 비노출과 다른 명령 옵션 격리 유지. 한글 문서에 조건과 상태 경계·페이지 안내.
- W4 integration/management/service-report-cli.test.mjs 및 tests/acceptance/service_inventory.mjs 단독. CLI 파싱·응답 불일치·잘못된 값·다른 명령 거부, 합성 HTTPS 실제 CLI로 never 20+1, 빈 결과, 커서 필터 변경 거부, 감사와 비밀 비노출 검증. 운영 자격 사용 금지. 기존 acceptance 유지.
- 메인 관리 단위·합성 HTTPS 및 독립 검토 두 건.
