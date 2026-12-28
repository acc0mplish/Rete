# PRD-207 · 현장 macOS 권한 설정 이동과 관리 보고 구분

#68 #60 #59 · 실행 중인 macOS 데스크톱 설정에서 사용자가 권한을 직접 점검한 뒤 미확인 항목의 시스템 설정을 연다. 기존 홈의 openPermission은 권한 요청도 수행하므로 재사용하지 않는다. 새 경로는 고정 설정 페이지만 열며 권한 요청·승인·자동 재검사·보고나 원격 명령이 없다. 기존 개인 경로, 시작 시 동작과 서버 계약은 유지한다.

- W1 client/src-tauri/src/lib.rs 단독. macOS full에서만 Action::ReviewPermission { pane: PermissionPane } 추가. 기존 app_action에서 CONSOLE 창과 실행 중 호스트에만 허용. do_action에서 W2 host::macos::review_privacy_settings(PrivacyPane::ScreenRecording 또는 Accessibility) 호출, 기존 OpenPermission 분기와 분리. controller·agent·다른 OS 컴파일 보존. 단위 검사에서 명령 역직렬화, 허용 창·호스트와 거부 분기 확인. 실제 창이나 권한 API 호출 금지. 전체 포맷 금지.
- W2 client/src-tauri/src/host/macos.rs 단독. pub fn review_privacy_settings(pane:PrivacyPane) 고정 screen/input 매핑으로 기존 open_pane만 호출. 요청·탐지·임의 URL 없음. 두 anchor 순수 매핑 검사만 수행. 기존 open_privacy_settings 불변.
- W3 client/src/lib/api.ts, client/src/components/SettingsView.tsx 및 client/src/locales/{ko,en}.ts 단독. HostAction에 {cmd:"reviewPermission";pane:"screen"|"input"}. 기존 macOS 실행 호스트 가드 아래 MacPermissionCheck에 onReview={pane=>localHost.run({cmd:"reviewPermission",pane})} 전달, 존재성 확인. macPermission.reviewScreen, reviewInput, reviewHint, reviewFailed 한영 추가. 시스템 설정 이동·사용자 결정·변경 후 다시 검사, 전송 실패 수동 이동 안내. 열림·허용 성공 단정 금지.
- W4 client/src/components/{MacPermissionCheck.tsx,macPermissionCheck.css} 및 client/tests/mac-permission-view.test.ts. 선택 onReview?:(pane:"screen"|"input")=>Promise<void>. 수동 완료 후 미확인 항목만 버튼 data-testid mac-review-screen 또는 mac-review-input, 클릭으로만 호출. 확인 후 이동 안내와 IPC 실패 문구, 지연·중복·종료 처리. 재검사 시 안내·버튼 제거. 자동 검사·API 호출 없음. 기존 검사 버튼·결과·보기 전용 유지. KLIC·320px·한영·SSR 초기 무호출 확인.
- W5 client/src/components/management/PlatformChecks.tsx. mac-local-guidance 안 data-testid mac-report-next 문단 추가. 이전 보고 우선, 현재 재실행 필요 보고, 화면 기록 미허용/미확인, 입력만 미허용/미확인, 두 권한 모두 허용 보고 구분. 현장 조치 순서와 수동 재확인 안내. 화면·입력 실행 가능 단정 금지. 관리자 동작으로 로컬 검사를 실행하지 않는다고 명시. 기존 문구 보존.
- W6 client/tests/management/macGuidance.test.ts 단독. W5 16개 조합 및 과거 상태, 다른 OS 숨김, 관리자 측 버튼·링크 없음 검증. W5 안내 키워드 역사=이전 보고, 재실행=재실행, 화면=화면 기록, 입력=입력, 둘 다 허용=허용.
- 메인 Chrome 모의 Tauri와 합성 mTLS·OIDC, Rust 실제 컴파일·검사, 독립 검토. 설정 창 실제 열기·사용자 권한 변경 금지. 실기기 시청·입력 또는 OS 권한 변경은 검증하지 않는다.

## 동결된 앱 명령 계약 반영

기존 Action 21종을 유지한다. 위 W1·W3의 별도 reviewPermission 명령 설계를 폐기한다. 기존 openPermission의 pane에 macOS full 전용 reviewScreen·reviewInput 두 값을 추가하고 이 두 값에만 현장 창·호스트 검사를 적용한다. 이전 버전이 새 값을 거부하도록 하며, 요청용 기존 screen·input 값이나 임의 플래그로 대체하지 않는다. 검토용 두 값은 권한을 요청하는 기존 함수에 전달하지 않는다.
