# PRD-48B 세션 단축키 프리셋과 안내 (#133 #73)

Windows 데스크톱의 기존 시스템 단축키 메뉴에 사무·게임·지원 이름과 현재 모드별 안내를 붙인다. 전송 동작은 기존 RemoteSession.shortcutMode가 단일 기준이다. VITE_RETE_KEYS=1 선택 빌드에서만 노출. 별도 키 후킹·키 기록·새 권한·네트워크 호출 없음. 기존 OS·브라우저 제한과 긴 Esc 해제 보존. 운영 모듈 등록은 별도다.

- W3 단독 client/src/lib/shortcut-presets.ts 및 client/tests/shortcut-presets.test.ts. export const SHORTCUT_PRESETS = [{id:"office",mode:"local"},{id:"game",mode:"fullscreen"},{id:"support",mode:"focus"}] as const. export function shortcutGuide(mode: ShortcutMode, lang:"ko"|"en"): {title:string; behavior:string; limitation:string; release:string}. 모드별 이름·동작·제약·해제 방법 한영. 사무는 시스템 단축키 캡처 없음, 게임은 전체 화면에서만, 지원은 화면 클릭·포커스 때 캡처 요청. OS 예약 조합(예: Ctrl+Alt+Del) 전송 보장 금지. 일반 키와 시스템 단축키 구분. 긴 Esc, 전환은 현재 연결만. 기존 모드 타입과 일대일 매핑 테스트.
- W4 단독 client/src/components/{SystemShortcuts.tsx,ShortcutPresetPicker.tsx,shortcutPreset.css} 및 client/tests/shortcut-preset-view.test.ts. 기존 ShortcutPicker에서 플래그 활성, core.ui-shell 등록, 기존 WINDOWED 환경과 실제 desktop 모드, iOS 제외인 경우에만 W3 기반 프리셋 UI로 기존 라디오를 대체한다. 기존 모드명도 표시한다. 기본 빌드 및 미지원 환경 기존 동작 보존. 현재 모드를 s.shortcutMode에서 직접 표시하고 변경은 s.setShortcutMode만 사용. canCaptureKeyboard가 false면 선택 차단 및 현재 캡처가 불가함을 명시. 프리셋별 제약과 긴 Esc 안내를 선택 전에 제공. 현재 프로필의 단축키 안내를 접근 가능한 details로 세션 메뉴 안에 표시. 기존 토큰·한영·좁은 화면, 키보드 접근성. OFF 빌드 JS와 CSS 제거를 위해 조건부 lazy import. 실제 컴포넌트 SSR 회귀 검증. 기존 세션 구독과 팝업 포커스·입력 경계 보존.
- 메인이 빌드, 합성 세션 전환·키보드·한영 안내를 검증한다. Windows WebView 실기기 검증은 별도다.

## 검토 반영
W4 import.meta.env.RETE_DESKTOP과 VITE_RETE_KEYS === "1" 모두 컴파일 조건으로 사용. 플래그가 켜진 웹 빌드에서도 프리셋 코드·CSS 제외. SystemShortcuts 재바인딩 시 세션 변경도 구분. 메인이 합성 세션과 실제 keyboard-lock.ts bind를 사용해 focus → local → fullscreen, 캡처 불가·복구, 세션 교체 시 기존 구독 해제 및 선택 모드 보존을 검증한다.
