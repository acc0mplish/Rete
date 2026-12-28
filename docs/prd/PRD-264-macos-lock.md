# PRD-264 macOS 조직 콘솔 잠금 (#141 #65)
조직 관리 빌드에서 앱 시작부터 메인 콘솔을 보호한다. 인증 완료 전 App과 보기 필터를 렌더링하지 않는다. 잠기면 앱 하위 DOM 전체를 제거하고 분리 창을 처음부터 금지한다. 기존 세션을 종료하거나 네트워크 접근을 통제하는 기능은 아니다. 기본 개인 빌드는 변경하지 않는다. 배포·실제 인증창 실행·실사용자 자격 변경 금지.
- W1 client/src-tauri/build.rs, client/src-tauri/src/app_lock.m 단독. macOS 비 agent에서만 기존 cc와 ARC·blocks로 Objective-C 컴파일, LocalAuthentication 프레임워크 연결. C 함수 int rete_verify_device_owner(void) 매번 새 LAContext, LAPolicyDeviceOwnerAuthentication으로 Touch ID 또는 OS 암호 본인 확인, 사전 가능 여부 검사. 백그라운드 호출 전용, 세마포어 최대 60초 대기, 취소·시간초과·실패 0, 성공만 1. 컨텍스트 무효화, 늦은 콜백 안전, 비밀·로그 없음. 사용자 입력창 직접 구현 금지.
- W2 client/src-tauri/src/lib.rs 및 새 src/app_lock.rs 단독. macOS 비 agent main 웹뷰만 허용하는 tauri command verify_app_owner (인자 없이 invoke, bool 반환). spawn_blocking에서 W1 C 함수 호출. 동시 호출은 거부, 완료·취소 후 자원 정리. 타 플랫폼 컴파일 보존. 가능하면 실제 인증 없는 권한·중복 검증 테스트.
- W3 client/vite.config.ts 및 새 client/src/lib/appLockBuild.ts 단독. export function appLockLimit(raw:string|undefined, platform:string|undefined, profile:string|null, excluded:readonly string[]):number|null. 미설정 null, 설정 시 TAURI_ENV_PLATFORM=macos, full/controller, core.ui-shell 포함, ASCII 정수 초 1~86400만 허용, ms 반환. process.env.RETE_APP_LOCK_IDLE_SECONDS 직접 읽어 Vite define __RETE_APP_LOCK_MS__ 숫자 또는 null. 잘못된 값은 원문 없는 빌드 오류. 과금 없음.
- W4 client/src/main.tsx, 새 client/src/components/ManagedAppLock.tsx 및 client/src/lib/session.ts 단독. typeof __RETE_APP_LOCK_MS__ 가드, 모듈 내 declare const. null/미정의면 기존 동작, 활성인 경우에만 lazy import하여 기본 내보내기 ManagedAppLock으로 App과 ActiveViewFilter 모두 감쌈. Suspense 잠금 로드 실패 시 내용 노출 금지. controller는 mount당 안정적으로 하나, orgMaxIdleMs 전달, userIdleMs null, performance.now 정수. verify는 @tauri-apps/api/core invoke('verify_app_owner')===true만 성공. 복구는 OS 계정 암호 대체 인증·관리자 도움과 재시도 방법을 한영 안내하고 잠금 유지. useLang 또는 getLang. 잠긴 중 Ctrl+Shift+L과 기존 pagehide 보존. 활성 빌드 canPopOut은 모든 모드 false. OFF 트리셰이킹.
- W5 client/tests/appLockBuild.test.ts 단독. W3 파서 경계와 플랫폼·프로필·모듈 제외·오류 비노출 검증. Node --test.
- W6 client/tests/managedAppLock.test.ts 단독. 기존 Vite SSR 패턴으로 W4 ManagedAppLock(필수 props children, idleMs:number) 최초 렌더 시 주소록·기록 미노출, 정책 오류 차단, 한영 잠금 표시 검증. 실제 invoke·OS 실행 금지.
- 메인 macOS 컴파일, 실제 앱 진입점 합성 Chrome·Tauri 모의 인증으로 잠금·복구와 개인 빌드 대조. 실사용자 인증·실제 배포 검증 전에는 #141 종료 보류. #65 원격 전달은 별도.

## 독립 검토 반영
- W1 build.rs에서 cargo:rustc-check-cfg=cfg(rete_managed_app_lock) 및 rerun-if-env-changed=RETE_APP_LOCK_IDLE_SECONDS, 미설정이면 ObjC 컴파일·링크·cfg 전부 생략. 설정 시 1~86400 정규 십진수 초, macOS 비 agent 확인 후에만 cargo:rustc-cfg=rete_managed_app_lock. W2 모듈과 명령 등록 모두 #[cfg(rete_managed_app_lock)]로 제한. 빌드 담당자는 Vite와 Cargo에 동일 변수를 전달해야 한다.
- W4 기존 AppLockBoundary의 구독·이벤트·타이머 정리와 컨트롤러의 늦은 인증 폐기를 그대로 사용, 임의 재구현 금지. 초기 렌더·재잠금 후 인증 취소는 메인이 검증한다. 인증 오류·호출 불가 시 계속 잠금. 복구 안내는 window.alert로 가능. W3 0 접두 거부. W6 잘못된 숫자 상한에 차단 확인.

## 로컬 검증 및 운영 경계
- 빌드 시 macOS full/controller의 프런트엔드와 네이티브 빌드 양쪽에 같은 RETE_APP_LOCK_IDLE_SECONDS 값을 제공한다. 예를 들어 300은 5분이다. 개별 산출물 혼용 금지. 끄려면 변수를 양쪽에서 제거한 뒤 다시 빌드한다.
- 개인 기본값은 기능 제외다. 활성 상태에서는 OS 인증이 불가능하면 계속 잠긴다. 복구 안내로 macOS 암호 대체 인증 또는 관리자 지원을 제공한다. 계정 암호는 Rete에 입력하지 않는다.
- 합성 시험은 실제 OS 인증 성공이나 실기기에서 잠자기 후의 화면 은폐를 증명하지 않는다. 관리 배포 전 별도 확인한다. 네이티브 인증 가드의 메인 창 제한·중복 거부·해제만 OS 호출 없이 시험한다.

## 네이티브 명령 인벤토리 변경
실제 추가한 조건부 verify_app_owner 1개를 core.ui-shell에 귀속한다. Tauri 명령 분모 36→37, 기존 명령 소유권·모듈 수·권한·과금·다른 분모는 보존한다. 인벤토리와 시드·바인딩·CI 및 테스트를 함께 갱신하고 이전 집합과 정확히 대조한다.
