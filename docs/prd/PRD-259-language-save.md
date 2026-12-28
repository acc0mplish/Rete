# PRD-259 데스크톱 언어 저장 실패와 트레이 조치 안내 (#73)

현재 Tauri 명령은 설정 저장 스레드의 성공 여부를 기다리지 않는다. 저장을 기다리고 실패하면 기존 화면 경고를 표시한다. 웹 저장·개인 기기·프로필·인증·권한 정책 불변. 실제 사용자 설정 파일 접근 금지.

- W1 client/src-tauri/src/lib.rs와 winsvc/ipc.rs 단독. set_language 명령 이름·인자 유지, async Result<(), Problem>. i18n 즉시 변경 및 hub 트레이 갱신 유지. 기존 분리 스레드 대신 set_theme과 같은 spawn_blocking으로 config::save_language 결과·join 실패를 전달하되 상세 경로를 호출자에게 노출하지 않는다. Windows 서비스 모드는 SetLanguage 기존 재연결 대기 동작 유지, ServiceLink의 실제 송신 큐 등록 성공만 확인하고 서비스 핸들이 없거나 채널 종료 시 오류 반환. 다른 IPC 메시지·프로토콜 변경 금지. 서비스 디스크 저장 확인으로 표현하지 않는다. profile-agent 빌드 경계 유지.
- W2 client/src-tauri/src/tray.rs 단독. 기존 attention 메뉴 ID·표시 조건은 유지하고 한영 문구를 원인별로 구분. 서비스 중지, 누락 권한(화면·입력·둘 다), 페어링 일시 중지 순으로 한 가지를 안내, Rete 열기 동작 명시. 연결이 끊긴 서비스의 과거 호스트 상태 사용 금지. 권한 탐지 호출 추가 금지. 기존 매크로와 단위 테스트 확장.
- W3 client/src/lib/backend/tauri.ts 및 client/src/locales/{en,ko}.ts 단독. setLanguage도 기존 savePreference 순차 큐 사용, args 타입 확장. settings.languageSaveFailed에 현재 창은 변경됐으나 일부 환경 설정은 저장되지 않았을 수 있으며 다시 설정하고 재시작 후 확인하라는 간결한 한영 문구. 기존 웹·서비스 부분 성공을 단정하지 않는다.
- W4 client/tests/desktop-language.test.ts 신규 단독. 실제 DesktopConsole의 setLanguage와 savePreference를 테스트 전용 소스 대역 또는 Vite mock으로 호출. 첫 호출 pending 중 두 번째 보류, 첫 호출 거절이 전달돼도 마지막 선택과 다른 설정 저장이 순서대로 진행되는지 확인. 실제 네이티브나 외부 접속 금지. 새 제품 추상화 금지.
- W5 client/src-tauri/src/config.rs 테스트만 단독. 기존 edit_at, put_language, parse로 고유 임시 파일에 ko→en→ko 저장 후 매번 재열어 값과 기존 설정 유지·중복 없음 확인. 잘못된 경로에서 저장 실패 검증. 실제 구성 파일·환경 변경 금지.
- 메인. Rust 테스트와 타입, Chrome 임시 프로필 재시작, 모의 저장 실패 UI 확인. Windows 서비스의 디스크 반영·실제 트레이 조작은 별도 검증이다.

## 사전 검토 반영 (우선)

- W1 Windows 링크 타입은 AgentLink이다. client/src-tauri/src/module_gate/controller_winsvc.rs도 W1 소유에 추가한다. 실제/컨트롤러 양쪽 AgentLink에 동일한 언어 큐 등록 확인 메서드를 둔다. 기존 send 호출 서명과 다른 명령은 유지한다.
- W5 config.rs의 save_language 본문도 단독 소유한다. 기존 edit에서 콜백이 호출되지 않고 Ok가 되는 경로(경로 미확인·동결)는 언어 저장에 한해서 실패로 반환한다. 공용 edit 및 다른 저장 경로 변경 금지. 테스트 전용 TEST_PATH를 현재 테스트 스레드에서만 지정하고 종료 시 원상 복귀한다. 경로가 없을 때 실패도 검증한다.
- W3 settings.languageSaveRetry 키 추가. 영어 'Retry saving language', 한국어 '언어 저장 다시 시도'. 실패 안내는 재시도 버튼을 사용하도록 한다.
- W6 client/src/components/SettingsView.tsx 단독. 저장 실패 경고와 함께 기존 ghost-btn small 스타일의 type=button data-testid language-save-retry 추가. W3 키를 쓰고 changeLanguage(lang)으로 같은 언어를 다시 저장한다. 저장 중 중복 금지. 재시도 성공 시 경고 제거. 실패 시 재시도 가능. 접근성·KLIC 보존. 메인에서 한영 모두 강제 저장 실패·재시도·재시작을 검증한다.
