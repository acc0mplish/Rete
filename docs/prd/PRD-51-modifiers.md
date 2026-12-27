# PRD-51A 기기별 Ctrl·Command 매핑 (#144 #127 #133 #73)

기존 물리 Ctrl·Meta 교환 기능에 명시적 모드를 추가한다. VITE_RETE_MODIFIER=1 선택 빌드, full/controller, 웹 console.web 또는 데스크톱 core.ui-shell 및 core.input의 등록·defaultEnabled·제외 조건 확인. 화면에서 명시적으로 선택하기 전 기존 동작 유지. 프로토콜·IME·기기 인증·권한·세션 단축키 캡처 조건 변경 금지. 키 입력 내용 기록 금지.

- W1 단독 client/src/lib/{api.ts,devices.ts,actions.ts}, client/src-tauri/src/{devices.rs,config.rs}, client/tests/modifier-device.test.ts. api.ts export type ModifierMode = "strict" | "swap" | "hybrid" 및 SavedDevice.modifierMode?: ModifierMode. 기존 기기 저장소에만 optional modifier_mode 보존. Rust는 모르는 값·필드 누락을 기존 동작으로 처리, 빈 값 기록 금지. 기존 swap_ctrl_command 키를 임의로 변환하지 않는다. 기기 키는 중계와 코드 모두 일치. 기존 연결 갱신·터미널 저장·별칭 변경 시 보존, 기기 삭제 시 제거. rememberInputSettings에서 W2의 s.modifierMode가 유효하고 선택 빌드일 때만 반영. legacy swap을 바꾸는 OFF 빌드와 호환되고 기존 파일과 테스트 유지. 웹은 기존 메모리 저장만 사용. 합성 TS·Rust 재시작·손상값·중계 격리 테스트. 실제 설정 파일 접근 금지.
- W2 단독 client/src/lib/{session.ts,modifier-mode.ts}, client/src/components/{SessionView.tsx,ModifierPicker.tsx}, client/tests/{modifier-mode.test.ts,input.test.ts}. W1 타입 사용. RemoteSession.modifierMode?: ModifierMode, setModifierMode(mode) 제공. 현재 주체의 데스크톱 세션에서만, Windows·Mac·Linux 호스트에만 허용. null 미지·모바일·미지원은 기존 동작. strict는 물리 키 유지, swap은 좌우 Ctrl과 Meta 교환, hybrid는 제어기 OS와 호스트 중 한 쪽만 Mac일 때 교환. 선택값 없으면 기존 mac + swapCtrlCommand에 따르고 기존 값을 UI에 표시. 기존 shouldSwapCtrlCommand 콜백을 활용해 조합 도중 매핑 고정 보존, 새 후킹 금지. 변경 시 기존 onInputSettingsChange와 emit. 시스템 단축키 팝업 안에 한영 라디오 3개와 현재 유효 동작 설명. 연결 중 제어 가능한 경우만 편집. 기존 토글은 지원하지 않는 환경과 OFF 빌드에 유지. 빌드 OFF 신규 모드 실행 코드·전용 문구 제거, 저장 필드 호환은 유지. 회귀 테스트는 IME·누른 상태 모드 변경·좌우 키·기존 토글 포함.
- 메인이 타입·기기 저장·빌드·합성 세션 확인. 실기기 한글 입력과 각 OS 예약 조합은 별도다.

## 검토 반영 (우선)
- W2 core.input은 호스트 전용으로 판정식에서 제외한다. full/controller, 웹 console.web 또는 데스크톱 core.ui-shell과 core.controller가 모두 등록·기본 활성·빌드 제외 아님, 실제 지원 호스트와 일반 desktop 세션일 때만 사용한다.
- W1·W2 ON이면 유효한 명시 모드 우선, 최초 선택 전에는 라디오 미선택과 legacy 실제 동작 별도 설명. 현재 동작과 같은 값을 처음 선택해도 저장한다. OFF에서는 기존 swapCtrlCommand만 사용하고 명시 모드는 보존한다. ON 복귀 시 명시 모드 우선. OFF에서 legacy만 변경해도 명시값이 지워지지 않는지 테스트한다.
- W1 loadDevices 비동기 병합 시 같은 중계·코드의 현재 명시값 우선, 현재 값 누락 시 로드된 값을 보존한다. 다른 기기 및 서로 다른 확인된 hostKey 간 이전 금지. W2는 모드 미선택 세션의 기존 동작을 유지하고 자동 승격하지 않는다.

## 인벤토리 검증 후 범위 조정 (최우선)

실제 생성기가 주소록 필드 동결 16개와 shared_fields 미매핑을 판정했다. 네이티브 modifier_mode 추가는 취소한다. 기존 16개 구조와 검사기, 동결 원문은 그대로 유지한다. W1의 이번 Rust 변경만 제거한다. 현재 앱 실행 중에만 동일 중계·기기·호스트에 명시 모드를 기억한다. JS 메모리 선택값은 네이티브 저장 요청에서 제거하고 외부 로드 데이터의 임의 modifierMode도 채택하지 않는다. 모드 변경만으로 파일 쓰기를 유발하지 않는다. 기존 마우스·swapCtrlCommand 저장 유지. 별도 디스크·localStorage 우회 저장 금지. W2 UI에 앱을 다시 시작하면 초기화됨을 한영으로 표시한다. 재시작 후 보존은 정식 스키마·모듈 승인 이후다.
