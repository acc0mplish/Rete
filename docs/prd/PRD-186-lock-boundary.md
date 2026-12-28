# PRD-186 · 앱 잠금 시 개인 화면 분리

#141 #143 · PRD-66 엔진을 재사용한다. 검증 대기·실패·복구·정책 오류일 때 주소록·기록과 빠른 도구를 DOM에서 제거한다. 검증 성공만 다시 표시한다. 운영 검증기와 복구 경로가 준비되기 전에는 개인 앱 기본 진입점에 연결하지 않는다. 시험 전용 우회나 비밀 저장을 제품에 넣지 않는다. OS 인증·별도 창·원격 입력 중단은 후속이다.

- W1 client/src/lib/appLockController.ts 단독. export function createAppLockController(inputs:LockInputs, verify:()=>Promise<boolean>, recover:()=>Promise<void>, now:()=>number). 반환 객체는 안정적인 getSnapshot():LockState, subscribe(fn:()=>void):()=>void, unlock():Promise<void>, recover():Promise<void>, hide():void, tick():void, activity():void. resolveLockPolicy, startLock, stepLock 사용. 순수 생성, 타이머 없음. 중복 unlock 무시, hide·recover 후 이전 응답 무효, 실패·예외·시계 오류 시 미노출. recover는 잠금 상태로 전환하고 복구 요청만 하며 자동 해제 금지. 복구 요청 중 unlock·중복 복구 금지. 비정상 시계는 blocked. off와 blocked에서는 검증기·복구 호출 안 함. 컨트롤러 외부로 비밀·오류 전달 금지.
- W2 client/src/components/AppLockBoundary.tsx 단독. named export AppLockBoundary({controller,lang,children}) 각각 ReturnType<typeof createAppLockController>, "ko"|"en", ReactNode. useSyncExternalStore로 현재 컨트롤러만 구독하고 canReveal일 때만 children 반환. 다른 상태는 W3 AppLockScreen에 lang, blocked:boolean, pending:boolean, onUnlock:()=>void, onRecover:()=>void 전달. open 기한 기준 타이머로 tick, 신뢰된 키·포인터 활동, hidden·pagehide 시 hide. 교체·해제 시 hide 및 정리, off 부작용 금지. 별도 전역 상태·구체 인증기 없음. StrictMode 및 오래된 비동기 응답 고려. now는 호출자가 performance.now()를 정수 밀리초로 제공한다.
- W3 client/src/components/AppLockScreen.tsx 단독. named export AppLockScreen 위 props. .app-lock-screen 영역과 data-testid app-lock-screen, app-lock-unlock 및 app-lock-recover 버튼. 한영, 접근 가능한 제목·상태·키보드 초점, 개인정보·입력 칸 없음. blocked는 관리자 확인 안내와 조작 금지, pending은 중복 검증 금지. ./appLockScreen.css import. 버튼 type=button.
- W4 client/src/components/appLockScreen.css 단독. .app-lock-screen 범위만. KLIC 및 기존 테마 변수, 작은 폭과 고대비 초점, 긴 문구 및 버튼 대응.
- W5 client/tests/appLockController.test.ts 단독. W1 공개 계약. 독립 시계·비동기 중복과 실패·숨김·복구 경합·유휴 만료·정책 강제와 오류·off·구독 해제 검증.
- W6 client/tests/appLockBoundary.test.ts 단독. 기존 Vite SSR 패턴으로 W1 W2 연결. off·잠금·열림·blocked·검증 중·재잠금 시 자식 마운트 및 비밀 텍스트 부재, 한영과 재확인·복구 버튼 검사. 잠금 경계가 off·open 외에 자식을 렌더링하지 않음 확인. Vite 모듈 반환 타입 명시.
- 메인은 실제 Chrome 합성 홈·빠른 도구, 인증 중 취소와 재확인·유휴·초점·320px, 빌드 미포함 및 타입을 확인한다.

## 검수 보완

- 유휴 타이머가 늦게 실행되거나 열린 컨트롤러를 뒤늦게 마운트해도 만료된 자식의 최초 렌더링을 막는다. 컨트롤러의 canRender()는 off만 즉시 허용하고 open은 유효한 단조 시각과 기한을 다시 검사한다. 상태를 변경하지 않는다. 경계는 canReveal과 canRender를 함께 확인한다.
- 잠금 문구는 앱 잠김 / App locked. 실패한 인증 및 복구가 다시 시도 가능한 상태로 돌아가는지 확인한다.
