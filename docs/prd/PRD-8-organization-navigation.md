# PRD-8 · 사업장과 그룹에서 기기 목록 열기

[#61](https://github.com/acc0mplish/Rete/issues/61) · [#63](https://github.com/acc0mplish/Rete/issues/63) · PRD-4 조직 화면 후속

관리자가 조직 화면에서 사업장 또는 그룹을 선택해 해당 설치본만 조회한다. 미리보기와 내부 HTTPS 콘솔이 같은 KLIC UI를 사용한다. 개인 홈·쓰기 권한·인증 계약은 그대로 둔다.

- 현재 세션에서 조직과 기기 조회 권한을 모두 확인한 경우만 진입 동작을 제공한다. 같은 이름이어도 사업장과 그룹 ID로 구분한다. 오류·갱신·잘못된 소속에서는 대상 선택을 허용하지 않는다.
- 새 목록 첫 요청부터 해당 사업장과 선택 그룹으로 제한한다. 검색·상태·OS·페이지·기기 선택을 초기화한다. 임시 필터는 현재 조직·사용자·세션 범위에만 적용한다. URL·history.state·저장소에 사업장이나 그룹 정보를 추가하지 않는다. 일반 메뉴 진입, 로그아웃, 권한 변경, 재로그인에 재사용하지 않는다.
- 키보드로 열고 목록 제목에 초점을 둔다. 뒤로 가면 조직 화면으로 복귀한다. 기존 목록 필터와 초기화 기능을 유지한다. 그룹 접근이 사라지면 이전 데이터를 지우고 권한 범위를 재확인한다.
- W1은 ManagementShell.tsx와 contracts.ts에서 OrganizationViewProps의 선택 속성 onBrowseClients?: (siteId: string, groupId: string | null) => void 및 탐색을 맡는다. W2는 OrganizationView.tsx와 organization.css의 버튼과 KLIC 접근성, W3는 client/tests/management/browser/check_organization.py에서 기존 미리보기의 관리자·조회자·모바일·키보드·뒤로 가기를 검증한다. W4는 client/tests/management/organization.test.ts에서 렌더링과 권한 제한을 검증한다. 독립 검토 2회와 실제 Chrome 인수 후 통합한다.
