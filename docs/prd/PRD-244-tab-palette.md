# PRD-244 좁은 창의 입력 대상 표시와 명령 팔레트 전환

#135 같은 기기 코드가 다른 중계에서 열릴 때 320px 창의 활성 탭 중계 번호가 잘린다. #126 명령 팔레트는 선택 빌드에서 유료 잠금 없이 개별 전환할 수 있어야 한다. 기존 개인 연결·설정·기기 검색과 입력 경로 유지. 카탈로그 등록은 #148 별도다.

- W1 client/src/components/TitleBar.tsx 단독. 탭 기능이 켜진 활성 탭의 기존 .tab-close-device 안에 코드와 중계 번호를 유지하고 상태 부분만 span.tab-active-state(구분점 포함)로 분리하여 좁은 폭에서 숨길 수 있게 한다. 기존 접근성 이름·title·중계 구분 유지. 활성 탭이 선택, 순서 변경, 폭 변경 후 보이도록 스크롤 보완. 기존 사용자 스크롤·드래그 방해 최소화.
- W2 client/src/components/tabClose.css 단독. 좁은 화면에서 활성 .tab-close-device 안의 .tab-active-state만 숨기고 탭 제목·아이콘 등은 필요시 축소하여 코드와 중계 번호, 닫기 컨트롤을 우선 표시. 320px 웹의 실제 tabstrip 가용 190px. 기존 스타일 토큰, 넓은 창과 비선택 빌드 유지.
- W3 client/src/lib/local-tool-preferences.ts 및 client/src/modules/local-tools.ts 단독. LocalTool에 ui.palette 추가, rete.ui.palette.v1 독립 저장·갱신. VITE_RETE_PALETTE=1 및 기존 full/controller·소유 모듈 활성 조건(ui.home과 동일한 소유자)에서만 지원. 기존 두 옵션 기본값·동작 유지.
- W4 client/src/components/{LocalToolSettings,SettingsView,HomePalette}.tsx 단독. 팔레트만 포함된 선택 빌드에서도 일반 설정 한영 스위치 data-testid local-tool-palette 제공. W3 훅으로 꺼지면 팔레트와 핫키 제거, 실행 직전 localToolEnabled("ui.palette") 재검사. 기존 기기 검색·빠른 도구와 독립. 꺼진 빌드의 지연 로드·제거 유지.
- W5 client/tests/local-tools.test.ts 및 local-tool-preferences.test.ts 단독. W3·W4 개별 활성화·영속성·소유자 제외와 비활성 프로필·무료 스위치 검증. 기존 시드·배포 경계 보존.
- W6 client/tests/home-palette-integration.test.ts 단독. 실제 HomePalette 로컬 비활성·복구·프로필 경계 및 활성 세션과 설정 액션 회귀 검증. SSR useSyncExternalStore의 서버 스냅샷은 기존 의도대로 유지하고 필요시 테스트 전용 hook seam 사용. 실제 브라우저는 메인이 검증.
- 메인 Chrome 320px·넓은 창 중계별 같은 코드, 전환·정렬, 팔레트 키보드와 설정 및 기존 회귀 검증. 실원격 부하 시험은 별도.
