# PRD-252 잠금 경계의 즉시 숨김과 유휴 상한 강화 (#141)

기존 AppLockBoundary가 보호하는 창 안에서 키보드로 즉시 숨길 수 있어야 한다. 해제에는 새 본인 확인이 필요하다. 조직 유휴 상한이 강화되면 기존 인증이나 열린 화면이 유지되지 않아야 한다. 개인 모드 기본값·KLIC 계층 유지. PRD-186의 운영 진입점 미연결 유지. 모의 인증기·우회·저장소·외부 요청·OS 전역 키 등록을 추가하지 않는다. 운영 OS 인증기와 복구, 조직 정책 수신, 다른 창과 원격 입력은 별도다.

- W1 client/src/lib/appLockController.ts 단독. 반환 객체에 tightenIdleLimit(maxIdleMs:number) 추가. 이미 armed인 open/locked에 한해 1000~86400000 안전 정수의 더 짧은 상한을 적용한다. 즉시 locked, 새 idleMs, 진행 중 도전 무효, 새 검증 필수. 동일·더 긴 값은 현 상태 유지, 만료는 확인. off 상태에 강제 상한이 도착하면 차단, blocked는 유지. 잘못된 값이나 시계 역행은 blocked. 기존 발행 생략 조건에 idleMs 반영. 재진입·복구·비동기 결과 안전, 기존 API 유지.
- W2 client/src/lib/appLockShortcut.ts 신규 및 client/src/components/AppLockBoundary.tsx 단독. export function isAppLockShortcut(event: KeyboardEvent): boolean. Ctrl+Shift+KeyL 정확한 물리 조합만, Alt·Meta·AltGraph 제외. 열린 화면과 검증 대기 중 window capture keydown에서 신뢰된 이벤트만 소비, 기본 동작·전파 차단 후 즉시 controller.hide(). 반복도 소비. 조합 중에도 보호 우선. off는 리스너 없음. 일치 keyup은 수정자 먼저 놓아도 해제할 때까지 소비. 숨김 이후 키를 놓기 전 재인증해도 해당 반복/해제가 콘텐츠로 새지 않게 한다. 기존 유휴·숨김·해제 정리 보존.
- W3 client/src/components/AppLockScreen.tsx 단독. blocked가 아닐 때 기존 레이아웃에 한영 설명 추가. 이 창에서 Ctrl+Shift+L로 즉시 숨기면 다시 본인 확인이 필요하다는 문구. 전역 키·원격 세션 중단 주장 금지.
- W4 client/tests/appLockController.test.ts 단독. 상한 강화·동일·완화·잘못된 값·역행·동일 시각 locked 변경 알림·검증/복구 경합·이후 재인증 기한·비활성 차단 검증.
- W5 client/tests/appLockBoundary.test.ts 및 client/tests/appLockShortcut.test.ts 신규 단독. 기존 SSR 비노출 유지, 안내 한영·blocked 제외, 물리 키 조합과 다른 조합·반복·IME 판정 검증. helper 자체는 신뢰 여부와 이벤트 종류를 검사하지 않고 W2 경계가 처리한다.
- 메인 Chrome 320px에서 사용자 입력과 합성 이벤트 구분, 주소록·히스토리 제거, 대기 중 검증 폐기, 재인증, 보스 키 해제와 상한 강화 확인. 제품 배포·실제 비밀번호·OS 권한 변경 금지.

## 사전 검토 반영

W2 TabCloseDialog의 window capture 등록보다 먼저 잠금 단축키를 처리한다. 부모가 이미 열린 상태로 마운트되어도 동작하도록 useInsertionEffect에서 키 리스너만 등록·정리하고 이 효과 안에서 상태를 변경하지 않는다. 기존 모달 컴포넌트 수정 금지. 메인이 실제 guardTabCloseKeys를 사용하는 모달과 열린 명령 팔레트 상태도 확인한다. 키를 누른 상태에서 포커스를 잃어 keyup이 유실된 경우 이후의 새로운 일반 비반복 KeyL은 정상 처리한다.
