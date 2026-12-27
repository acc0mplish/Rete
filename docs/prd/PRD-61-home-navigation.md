# PRD-61 명령 팔레트와 홈 빠른 도구의 탐색 통합 (#126 #143 #140 #73)

개인 홈에서 현재 허용된 동작만 Ctrl/⌘+K로 찾는다. 저장 기기 검색으로 바로 포커스를 이동하고 도구 모음 설정 위치를 찾을 수 있다. 기존 설정과 세션 이동, 개인 모드 유지. 세션 내부 단축키 동작 변경·가로채기, 접속 시작, 새로운 네트워크 호출, 기록 저장, 기본 배포 활성화 없음.

## 소유권과 조건

- W1 client/src/lib/palette-actions.ts, client/tests/palette-actions.test.ts 단독. PaletteAction에 {kind:"home";tool:"search"|"grid";server:string} 유형 추가. currentPaletteAction은 중복 ID 거부와 tool·server 동일성 검사. 기존 검색 유지. 다른 서버 및 같은 ID 다른 동작, 중복·교체 회귀 테스트.
- W2 client/src/components/{HomeQuickTools.tsx,homeToolContext.ts}, client/tests/home-quick-tools.test.ts 소유. 기존 moduleEnabled와 toolContext를 homeToolContext.ts로 이동해 named export, HomeQuickTools는 재사용. moduleEnabled(id: ModuleId), toolContext(state:ReturnType<typeof store.get>,editing:boolean):HomeToolContext. 기존 활성화·이름 편집 보호·버튼·빌드 경계 유지. 순수 home-tools.ts API 변경 없음.
- W3 client/src/components/{HomePalette.tsx,DeviceList.tsx,CommandPalette.tsx} 단독. W2 공유 context + homeTools, canUseHomeTool 사용. 기존 팔레트에서 소유 모듈·프로필·제외 모듈 및 설정 host와 updates 허용 조건을 빠른 도구와 일치시킨다. 기존 일반·서버·정보 설정 유지. core.controller 미지원 시 기기·세션 이동 제외. 선택 시점에 최신 상태와 relay를 재확인한다.
- W3 새 home 동작은 VITE_RETE_PALETTE=1 및 VITE_RETE_HOME=1 둘 다일 때만. 기존 설정 항목 중복 금지. search는 선택 중계 기기가 있고 허용될 때만, 한영 기기 검색/Find devices. DeviceList의 실제 검색 입력란 focus와 select, 현재 값 보존. grid는 기존 권한·showGrid·ops.wall이 모두 참일 때만(현재 기본 제외). 버튼·단축키·실행 모두 이름 편집 중 차단. 이름 편집 중 팔레트 버튼을 누를 때 blur로 편집이 저장되면 안 된다. 기존 ESC·포커스·IME·Enter 보호 유지. 설정 일반 항목은 VITE_RETE_TOOLBAR=1 및 toolbarPreferencesAvailable(api.kind)일 때만 추가 힌트로 도구 모음/Toolbar 검색 지원. 일반 설정으로만 이동, 저장값 변경 금지. UI에 없는 기능을 표시하지 않는다.
- W4 client/tests/home-palette-integration.test.ts 소유. 실제 Vite와 기존 createTestServer 또는 build(write:false)로 플래그 조합·노출·빌드 경계 검증. 가능하면 실제 HomePalette 렌더·동작, 운영 코드에 테스트 전용 export 요구 금지. Web/desktop·프로필 차이, 한영, 편집 중 차단 및 구형 팔레트 회귀는 메인 Chrome과 분담.
- 메인 기본과 선택 빌드 및 Chrome 합성 중계와 저장 기기, 기기 이름 편집, 명시적 키 입력, 단축키 설정 검색, 모듈 제외와 기본 비활성화, CI·독립 검토. 기존 기능 플래그 유지, 동결 모듈 및 실제 연결 프로토콜 수정 금지.

## 독립 검토 반영

- **W3·W4, 10–11행** — `PALETTE=1, HOME=0, TOOLBAR=1`에서도 기존 설정·기기·세션과 Toolbar 검색 유지. `HOME=0`이면 빠른 도구 JS·CSS 미포함 검증. 공유 context는 `HomeQuickTools.tsx`에서 가져오지 않도록 명시.
- **W4, 11–12행** — `RETE_EXCLUDE_MODULES`는 `MODULE_ROUTE_DENOMINATOR` 소속만 허용. `core.controller`, `console.web`, `core.ui-shell`, `system.update`, `ops.wall` 제외 검증은 가상 모듈 fixture로 분리. `ops.wall`은 실제 registry에서 `defaultEnabled: false`이므로 grid 허용 경로도 합성 fixture 사용.
- **W1·W3, 7–10행** — 팔레트 열린 상태에서 relay 변경 시 선택과 pending Enter 무효화 명시. 현재 `HomePalette`의 렌더 시점 `selectedServer` 비교만으로는 재렌더 이후 이전 선택을 구분할 수 없음. Enter keydown과 keyup 사이 relay 변경·기기 삭제·grid 자격 상실 회귀 추가.
- **W3 포커스** — `CommandPalette.close()`의 기존 포커스 복원 완료 후 검색창 `focus()`·`select()` 실행. ESC·취소 시 기존 호출자 복원. 기존 기기 선택 후 검색 실행 시 `paletteDevice` 필터와 검색값 일관성 검증 추가.
- **W3 이름 편집** — `DeviceList.tsx:310`의 `onBlur`가 이름을 저장함. 팔레트 버튼 `pointerdown` 단계에서 포커스 이동 차단 명시. `PALETTE=1, HOME=0`에서도 동일하게 적용.
- **W4 빌드 경계** — `home-quick-tools.test.ts:101`의 external 예외에 `./homeToolContext` 추가. `PALETTE`·`HOME` 4개 조합별 실제 번들 검증. 공유 context와 빠른 도구 UI·CSS 포함 조건 분리.
- **W4 동작 검증** — 실제 렌더 검증을 필수화. Enter `keydown`과 `keyup` 사이 중계 변경·마지막 기기 삭제·권한 상실 시 실행 차단, 검색 결과 0건에서도 검색창 포커스·전체 선택, 이름 편집 중 클릭 시 저장 0건을 Chrome 완료 조건에 추가.
- home-quick-tools.test.ts 수정은 W2만 담당. W4 실제 HomePalette Vite 렌더 우선, 메인은 Chrome 입력과 실제 선택·기본 번들 검증. W3 relay 교체 시 기존 Enter 보호를 유지하며 선택 및 pending 무효화. W1은 currentPaletteAction 순수 함수 및 테스트만 소유.
