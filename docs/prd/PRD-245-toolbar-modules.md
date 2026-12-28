# PRD-245 세션 도구 모음 모듈 제외와 로컬 화면 필터 검증

#140 두 검토자가 원격 장치가 지원을 알리면 빌드에서 제외한 마이크·카메라·원격 앱도 도구 모음에 나타날 수 있음을 확인했다. 기존 모듈 등록과 컴파일된 경로를 함께 검사한다. #136 로컬 필터·확대경과 트루컬러 충돌 안내 및 비활성 빌드도 검증한다. 새 entitlement나 카탈로그 변경, 호스트·세션 명령·전송 변경 없음.

- W1 client/src/components/toolbarModules.ts 신설 단독. export function toolbarModuleEnabled(id:ModuleId):boolean. EXCLUDED_MODULE_IDS 제외, moduleUiRegistration(id)?.manifest.defaultEnabled === true 필수, MODULE_ROUTE_DENOMINATOR 소속이면 isModuleRouteActive(id)도 필수. 기존 runtime, ui-registry, route-catalog 사용. 프로필은 실제 생성된 경로가 기준, web-console 기존 활성 경로 유지. 평가 시점 불필요한 로딩 금지.
- W2 client/src/components/SessionView.tsx 단독. W1으로 툴바의 media.mic, media.camera(화면 출력 포함), app.remote(별도 앱·전환), display.extension, clipboard.text-image 및 clipboard.files 힌트, display.virtual, display.privacy, input.gamepad, session.annotation, media.audio, session.host-mute, session.device-action, system.popout 새 창 액션에 해당 모듈 조건 추가. 기존 조건 보존. 안전·읽기 전용 상태·이미 열린 창 복귀·연결 종료·오류 표시와 영상 본체, 명령 코드 변경 금지. 노출된 비활성 액션을 새 기능으로 대체 금지.
- W3 client/tests/toolbar-modules.test.ts 신설 단독. 실제 W1 Vite SSR로 활성 경로, 제외 목록 우선, 경로 없음, 기본 비활성, 미등록, 비경로 모듈, 동적 import 실행 없음 검증.
- W4 client/tests/toolbar-session.test.ts 신설 단독. 실제 SessionView의 SSR 또는 기존 Vite 테스트 격리 방식으로 마이크·카메라·원격 앱 등 상태가 있어도 제외하면 버튼이 안 보이고 정상 빌드는 유지됨을 검증. 제품 추상화 추가 금지. 세션 전송·실기기 접근 없음.
- W5 client/tests/view-filter-view.test.ts 단독. 실제 ViewFilterControls의 AV1 High 선택 또는 인코더 사용 시 한영 충돌 메시지 및 fieldset 비활성 검증. 기존 Vite 훅 seam 참고. 기존 테스트 유지.
- 메인 Chrome에서 선택 빌드 설정·저장·재시작, 두 캔버스의 로컬 필터·확대경·색정확 충돌 및 실제 세션 버튼 검사. 정식 카탈로그 #148 별도. 실원격 호스트에 접속하지 않는다.

## 검토 반영
W2·W4 제외된 모듈의 조작 버튼과 메뉴는 숨기되, 이미 활성인 마이크·카메라·화면 출력·프라이버시·호스트 음소거와 기존 경고·오류는 누락하지 않는다. 필요하면 기존 번역과 상태를 활용한 비조작 텍스트 표시로 보존한다. 비활성 정상 상태에 해당 버튼·텍스트 추가 금지. 제외 상태의 활성 또는 오류 표시도 회귀 검사한다.
