# PRD-187 · 홈 키보드 대상과 잠금 만료 경계

#126 #141 · 명령 팔레트에서 실행 직전 세션이 교체되었거나 잠금 기한이 지난 경우 이전 키 입력이 다른 대상에 적용되지 않아야 한다. 기기 선택 시 기존 열기 버튼에만 초점을 옮긴다. 자동 접속·인증 저장·운영 잠금 활성화 없음.

- W1 client/src/lib/palette-actions.ts 단독. session 분기에 필수 server:string, code:string, instance:number 추가. currentPaletteAction은 sessionId와 세 필드 모두 같은 경우만 허용. filterPaletteActions는 session도 공백 무시 숫자 코드 검색 지원. 중계 주소·인스턴스 값 검색 금지. 기존 기기·설정 동작 유지.
- W2 client/src/components/HomePalette.tsx 단독. session 액션에 실제 server, code와 세션 객체별 안정적인 instance 양의 정수(WeakMap, 같은 ID의 교체 객체는 다른 번호) 공급. sessionId 중복은 모호하므로 모두 제외한다. 활성 데스크톱을 계속 제공하되 같은 코드가 타 중계에도 열리거나 선택 중계와 다르면 hint 뒤에 한국어 '중계 #N' 또는 영어 'Relay #N' 표시. 번호는 TitleBar와 동일하게 모든 열린 세션 server의 중복 제거 후 기본 정렬 1부터. 주소 원문과 세션 객체를 DOM에 노출하지 않는다. 최신 세션 조회와 기존 모듈 조건 유지.
- W3 client/tests/palette-actions.test.ts 및 client/tests/command-palette.test.ts 단독. 필수 필드 반영, 인스턴스와 중계·코드 변경 사이 Enter 거부, 같은 객체의 문구 갱신 허용, 공백 숫자 검색과 주소 비검색 검증. 기존 테스트 보존.
- W4 client/tests/home-palette-integration.test.ts 단독. 기존 Vite SSR로 다른 중계 같은 코드의 세션을 구분하는 힌트, 주소 비노출, 모듈 제외, 정렬 후 번호 유지 검증. 미선택 중계 저장 기기는 제외한다.
- W5 client/src/components/AppLockBoundary.tsx 단독. 기한 경계에서 타이머보다 먼저 도착한 키·포인터·클릭 이벤트가 이전 화면에 전달되지 않게 한다. open 상태에서 capture 단계에서 controller.tick()으로 재확인하고 만료·차단되면 preventDefault와 stopImmediatePropagation. 신뢰된 keydown·pointerdown만 활동 연장, keyup·pointerup·click은 연장하지 않는다. off·잠금 상태 조작 및 기존 타이머·복구·정리 유지. 운영 진입점 미연결 유지.
- 메인 Chrome에서 키보드 설정·검색·초점, Enter 도중 같은 ID 교체 및 만료 시 동작 차단을 검증한다. 실제 원격 연결은 수행하지 않는다.
