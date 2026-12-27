# PRD-47B 홈 명령 팔레트 (#126 #73)

웹/데스크톱 개인 홈에서 단축키 Ctrl/⌘+K와 버튼으로 설정·저장한 기기·열린 데스크톱 세션을 찾는다. #148 동결 레지스트리 편입 전이므로 import.meta.env.VITE_RETE_PALETTE === "1" 빌드에서만 사용한다. 일반 배포 기본 꺼짐. 기존 M0-25 moduleUiRegistration 및 현재 기능 조건으로 행동을 제한한다. 유료 잠금 없음. 새 권한·저장·네트워크 조회·세션 시작 경로 없음. 원격 입력 화면과 조직 콘솔에서 단축키 가로채기 금지.

## 구현 분담

- W2 단독 client/src/lib/palette-actions.ts, client/tests/palette-actions.test.ts. 순수 타입 export type PaletteAction = {id:string;label:string;hint:string} & ({kind:"settings";section:"general"|"server"|"about"|"host"|"updates"} | {kind:"device";server:string;code:string} | {kind:"session";sessionId:string}). export function filterPaletteActions(actions:readonly PaletteAction[],query:string): PaletteAction[] (NFC·대소문자·공백·기기 코드 공백 검색, 안정된 순서, 기존 항목만 반환). export function paletteShortcut(event: Pick<KeyboardEvent,"key"|"ctrlKey"|"metaKey"|"altKey"|"shiftKey"|"repeat"|"isComposing"|"defaultPrevented"|"keyCode">): boolean. Ctrl 또는 Meta 중 하나+K, 반복·IME·229·이미 처리 거부. export function currentPaletteAction(actions:readonly PaletteAction[],chosen:PaletteAction): PaletteAction | null. id와 종류별 실제 대상까지 일치하고 중복 없는 현재 항목만 허용. 테스트 포함.
- W3 단독 client/src/components/{CommandPalette.tsx,commandPalette.css}, client/tests/command-palette.test.ts. named export CommandPalette({actions,lang,onChoose,blocked}) props actions:readonly PaletteAction[], lang:"ko"|"en", onChoose:(action:PaletteAction)=>void, blocked:boolean. W2 사용. 컴포넌트 자체에 열기 버튼과 단축키, native dialog, 검색, 방향키와 Enter·Esc, Tab, 포커스 복원, 빈 결과·현재 선택 접근성, 한영 문구, 390px 기존 토큰 적용. 다른 모달·입력란·편집·blocked·IME·키 반복 중 전역 단축키 무시. 닫기와 동시에 검색어 폐기. 결과가 바뀐 뒤 같은 인덱스로 다른 대상을 실행 금지. 활성화는 명시적 선택 한 번. 부모 이동을 방해하지 않도록 onChoose 전 닫기. SSR/키보드 모델 테스트. CSS는 한정된 클래스만.
- W4 단독 client/src/components/{HomeView.tsx,DeviceList.tsx,HomePalette.tsx}. DeviceList 카드 헤더에서 플래그가 켜진 경우만 HomePalette 사용. 플래그가 꺼진 빌드에는 팔레트 전용 JS·CSS가 남지 않도록 조건부 lazy import. 기존 UI 유지. HomePalette에서 W3 렌더. useLang, useT, 기존 moduleUiRegistration('core.ui-shell') 및 모듈 가시성 검증. 설정은 기존 SettingsView와 같은 노출 조건, store.openSettings 사용. 기기는 선택 중계에 속한 저장 기기만, 기기명과 구분 가능한 코드. 선택 시 DeviceList 검색을 해당 기기로 맞추고 기존 device-open 버튼에 포커스 이동. 추가 Enter로 기존 연결 흐름 사용. 자동 연결·클릭 금지. 비활성·편집 중인 행과 중계 전환 시 오동작 방지. 열린 활성 데스크톱 세션만 store.setView로 이동, 터미널·선택 모듈 액션 없음. 선택 시점에 store.get()으로 홈·confirm·busy·선택 중계·최신 대상·권한 재확인, W2 currentPaletteAction 사용. 단축키가 남지 않게 한다. 한영 지원. 다른 소유 파일 변경 금지.

메인은 기본 및 선택 빌드, 단위 테스트, Chrome 키보드·IME·입력 보호·초점 검증과 독립 검토를 맡는다. 모듈 정식 활성화 및 실제 기기 연결은 후속이다.

## 검토 반영
W4 웹은 console.web, 데스크톱은 core.ui-shell의 등록을 사용한다. 모듈 비활성·제외 시 노출 금지. W3 dialog keydown 전파를 막아 App.tsx 등 배경 Ctrl+Tab/W/F 동작을 차단하고 IME는 선택하지 않는다. 키보드 Enter 선택은 반복 입력이 끝난 keyup에서만 확정하며 같은 항목 유지와 포커스를 재확인한다. 반복·취소·포커스 상실 시 오작동 방지. W4 기기 버튼에서도 반복 Enter로 연결하지 않게 보호한다. 메인은 양 플랫폼 OFF/ON 빌드와 웹 실제 키보드 상호작용을 검증한다.
