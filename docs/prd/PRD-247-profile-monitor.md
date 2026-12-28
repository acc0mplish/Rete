# PRD-247 기기별 품질 프로필 활성 조건과 분리 창 복원 (#127 #86)

연결 카드와 기기 목록은 현재 선택 빌드와 등록된 제어기·UI 모듈을 모두 확인한다. 저장 화면이 빠졌을 때 이전 화면 정보가 남아 있더라도 최신 유효 화면 안에서 복원한다. 개인 기본 접속·배율·화면 배치 형식·수동 창 열기·기존 CSS 유지. 조직 정책을 임의 주입하지 않는다. 조직 정책 공급과 실제 여러 모니터에서의 좌표 검증은 미완료로 남긴다.

- W1 client/src/components/{ConnectionProfile,ConnectCard,DeviceList}.tsx 단독. profilesRegistered(platform, profile, excluded)로 변경. VITE_RETE_PROFILES=1 유지, 호출부에서 virtual:rete-module-routes의 BUILD_PROFILE, EXCLUDED_MODULE_IDS 전달. full/controller만 core.controller 및 웹 console.web 또는 데스크톱 core.ui-shell 등록·기본 활성·제외 없음 확인. 과금·인증 의존 금지. 기존 OFF 동작 보존.
- W2 client/tests/connection-profile-view.test.ts 단독. W1 인수 필수로 변경, 프로필과 모듈 제외 조합, 서로 다른 기기 품질·오래된 값 무시 및 기존 OFF 제거 검증. 기존 테스트 유지.
- W3 client/src/lib/monitor-layout.ts 단독. 브라우저에서 승인된 최신 유효 화면 목록이 있으면 오래된 win.screen을 폴백으로 쓰지 않는다. 화면 정보 없음·권한 거절은 기존 동작. 네이티브는 유효한 availableMonitors 목록이 있으면 해당 목록에서만 동일 ID의 최신 작업영역을 선택한다. 목록 밖 기존 currentMonitor·primaryMonitor 등으로 이동 금지. 유효 후보가 없을 때 안전하게 실패. 좌표·크기·배율 유효성 검사, 비정상 값 이동·저장 금지. 혼합 DPI, 음수 원점, 기존 프레임 보정, active 검사 유지. 권한 변경 금지.
- W4 client/tests/monitor-geometry.test.ts 단독. 브라우저 목록에서 현재·저장 화면 제거, 좌표가 같은 작업영역 축소, 권한 거절, 네이티브 위치·크기 API 모의로 제거된 화면·잘못된 배율·유효 후보·혼합 배율·작업 취소 확인. 기존 테스트 유지. 네이티브 모의는 실제 API 호출 없이 테스트 내부에서 소스 변환 또는 Vite 로더 사용.
- 메인. 타입·연결 프로필·모니터 회귀 및 Chrome 합성 재연결·화면 제거 검증. 테스트 제목은 영어나 한국어.

## 검토 반영
- W2에 client/tests/tab-capacity.test.ts 단독 소유 추가. configFile:false SSR에서 신규 virtual:rete-module-routes 정적 import를 기존 fixture에 맞게 제공한다. 기존 검증 조건 유지.
- W3·W4 네이티브 모니터 목록이 비어 있어도 기존 currentMonitor 등 유효한 대체 화면이 있으면 기존 동작을 유지한다. 비어 있지 않으나 모두 비정상이면 이동하지 않는다.
