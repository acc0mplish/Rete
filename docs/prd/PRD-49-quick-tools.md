# PRD-49B 홈 빠른 도구 (#143 #73)

개인용 웹·데스크톱 홈에 고정 배치한 빠른 도구로 기존 설정과 기기 검색·세션 그리드에 접근한다. VITE_RETE_HOME=1에서만 활성. 팔레트 검색·세션 도구와 역할을 분리한다. 사용자 지정 명령·자동 연결·프로세스 실행·저장·네트워크 요청 없음. 기존 개인·조직 화면·연결·기기 데이터 유지.

- W3 단독 client/src/lib/home-tools.ts 및 client/tests/home-tools.test.ts. export type HomeTool = "search" | "grid" | "general" | "server" | "host" | "updates". export type HomeToolContext = {platform:"web"|"desktop"; enabled:(id:ModuleId)=>boolean; hasDevices:boolean; grid:boolean; host:boolean; updates:boolean; blocked:boolean}. export function homeTools(ctx:HomeToolContext): HomeTool[] 고정 순서. UI 소유 모듈(web console.web / desktop core.ui-shell) 미등록 시 빈 목록. search는 core.controller와 현재 중계 기기, grid는 ops.wall과 showGrid 조건, general과 server는 양 플랫폼, host는 core.host와 데스크톱 호스트 API 가용, updates는 system.update와 데스크톱 업데이트 활성일 때만 표시. export function canUseHomeTool(ctx:HomeToolContext, tool:HomeTool):boolean 은 현재 노출 및 !blocked. 가시성·차단·플랫폼·중복/순서 단위 테스트.
- W4 단독 client/src/components/{HomeView.tsx,HomeQuickTools.tsx,homeQuickTools.css} 및 client/tests/home-quick-tools.test.ts. 플래그로 lazy import, 꺼진 빌드 전용 JS·CSS 없음. 홈 DeviceList 바로 위에 작고 간결한 한영 버튼 그리드와 기존 아이콘, 포커스, 390px 대응. 기존 홈 토큰·KLIC 계층 준수. W3에 moduleUiRegistration과 EXCLUDED_MODULE_IDS 및 기존 showGrid·SettingsView 조건 제공. click 시 store.get()으로 현재 홈, confirm, draft.busy, savingServers, 선택 중계와 대상 상태 재검증. search는 기존 .device-search input 포커스, grid는 store.setView("grid"), 나머지는 store.openSettings(section)만 호출. 저장·기기 연결·추가 조회 금지. 숨긴 모듈 버튼·키보드 우회 없음. SSR 등의 회귀 테스트 포함. 플래그 OFF 홈 레이아웃 유지.
- 메인이 Chrome에서 390px 렌더와 실제 설정 이동·검색 및 비활성 방지를 확인한다. 정식 모듈 편입은 별도다.

## 검토 반영
W3·W4 현재 ops.wall은 defaultEnabled=false이므로 실제 grid 빠른 도구는 숨긴다. 기존 세션 탭 동작 변경 금지. EXCLUDED_MODULE_IDS 외에 플랫폼 등록, defaultEnabled, BUILD_PROFILE full/controller 또는 해당 기반 테스트 빌드만 허용. controller에서는 host 숨김. 프로필 미확인 시 보수적으로 숨김. 기기 이름 편집 중에는 빠른 도구 비활성화 및 pointerdown 기본 동작 차단으로 blur 저장을 유발하지 않는다. Tab으로 편집기를 벗어날 때 기존 저장 동작은 변경하지 않는다. 메인이 포인터·키보드와 편집 중 차단을 확인한다.
