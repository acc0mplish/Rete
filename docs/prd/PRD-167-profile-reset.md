# PRD-167 기기별 입력 모드 초기화와 연결 품질 표시 (#144 #127)
매핑 3종 선택 후 앱을 재시작해야만 기존 동작으로 돌아가는 문제를 해소한다. 연결 전 유효 품질에서 누락된 adaptive 값도 구분한다. 두 기능은 각자 기존 선택 빌드만 사용한다. 조직 정책 공급, 주소록 영속화, 권한, 연결, IME 및 키 전송 변경 없음.
- W1 client/src/lib/session.ts 단독. resetModifierMode() 추가. modifierEnabled, canSetModifierMode, 현재 유효 명시 모드일 때만 undefined 복귀, onInputSettingsChange?.(this, "reset-modifier") 후 emit 한 번. 콜백 타입 둘째 인자 선택적 intent?: "reset-modifier". 기존 legacy 값 유지.
- W2 client/src/lib/devices.ts 단독. inputSettingsHandler 반환 함수 선택적 둘째 intent?: "reset-modifier". 명시적 초기화만 별도 처리하고 항상 persist 없이 반환. 활성 시 세션 모드 undefined 및 직전 유효 모드인 경우 baseline 초기화. 같은 중계·코드, 같은 비어있지 않은 hostKey이며 저장 모드가 직전 모드와 같을 때만 해당 기기의 modifierMode 필드만 제거해 메모리 갱신. 후속 재선택 가능. 암묵적 undefined, 다른 세션의 다른 선택은 삭제 금지.
- W3 client/src/components/ModifierPicker.tsx 단독. 기존 fieldset에 매핑 선택 시 기존 설정으로 복귀하는 type button, 한영, 기존 토큰과 키보드 접근. 3개 라디오 및 비활성 조건 보존. 이 세션이 기존 설정을 따르며 기기별 선택은 앱 재시작 시 초기화됨을 명료화. 다른 세션 변경 보장 금지.
- W4 client/tests/modifier-device.test.ts 단독. W2 회귀 테스트 추가. 값·다른 필드 보존, 격리·비활성·경합·암묵적 변경·재선택·쓰기 없음 확인.
- W5 client/src/components/ConnectionProfile.tsx 단독. 유효 품질 줄에 adaptive boolean에 따라 한영 '적응형 켜짐' / '적응형 꺼짐', 'Adaptive on' / 'Adaptive off' 표시. 실제 동적 동작 보장 금지. 기존 출처·선택·차단 유지.
- W6 client/tests/connection-profile-view.test.ts 단독. W5 양 언어·참거짓·유효 출처·차단 SSR 검증 추가.
메인 검증은 합성 Chrome 세션에서 기존 매핑 복귀와 활성 제한, 웹·데스크톱 프론트 빌드 4종, 타입 및 클라이언트 회귀다. 실제 원격 장비 검증 별도.
