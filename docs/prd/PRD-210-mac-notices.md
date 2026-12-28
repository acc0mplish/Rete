# PRD-210 · macOS 설치본에서 직접 여는 오프라인 고지

#76 #52 · 앱의 설정 → 앱 정보 경로를 유지하고, 기본·화이트라벨 macOS 앱 번들 안의 Contents/Resources/rete-package-notices.html도 사용자에게 제공한다. Finder에서 패키지 내용 보기로 열며 앱 실행이나 인터넷이 필요 없다. 브랜드 UI와 독립된 동일 원문이다. 릴리스 전 실제 .app 리소스를 검증한다. 외부 배포·서명·공증·사용자 응용 프로그램 변경은 없다.

- W1 client/scripts/white-label-tauri.mjs, mac-notices.mjs와 client/src-tauri/tauri.notices.conf.json. export function macNoticeConfigs(clientDir,{args,env,platform}) 반환 config 절대경로 문자열 배열. build이고 실제 macOS 대상(isMacBuildTarget, iOS 제외), RETE_PACKAGE_NOTICES==="1" 또는 기존 client/public/rete-package-notices.html 스테이징일 때만 추가. 기본 및 브랜드의 기존 override·프로필 plist 다음 tauriArgs로 전달. 정적 JSON bundle.resources에 "../dist/rete-package-notices.html" → "rete-package-notices.html" 매핑. 일반 개발·다른 OS·미지정 로컬 빌드 보존.
- W2 client/scripts/mac-notices.test.mjs. 임시 폴더 기반 대상·비대상·스테이징·생성·기본·브랜드·추가 설정 순서와 실제 JSON 매핑 회귀. CLI/외부 실행 금지.
- W3 scripts/ci/check_macos_notices.py. 명령 --bundle-dir (Tauri bundle/macos 경로) --profile full|controller|agent. 디렉터리 안 직속 .app 정확히 하나(브랜드 이름 독립). 디렉터리 자체와 앱·Contents·Resources·파일의 심링크/잘못된 유형 거부. generate_sbom.package_notices(ROOT,profile,"macos")와 크기 및 바이트 동일성 확인. 오류 시 0 아닌 종료, 출력에 본문 금지. 번들 변경 금지.
- W4 scripts/ci/test_check_macos_notices.py. W3 CLI로 실제 생성 고지·기본/공백 포함 브랜드·프로필 상이·변조·누락·여러 앱·경로별 symlink 거부 테스트. 임시 디렉터리만.
- W5 .github/workflows/release.yml. 기존 macOS 기본 앱은 명시 서명 스크립트 전, 브랜드 앱은 산출물 수집 전 W3 실행. 기존 dist 대조·서명·게시와 다른 OS 유지. macOS 제출·실행 금지.
- W6 docs/building.md. 실제 Finder 경로와 인터넷 차단 검증, CLI 사용법, 앱 정보 및 오프라인 대체 경로, 미포함 개발 빌드·서명 한계. 기본과 브랜드 구분.
- 메인 실제 로컬 Tauri macOS 앱 기본·브랜드를 별도 임시 폴더로 복사, 네트워크를 차단한 브라우저로 번들 내 파일을 열고 생성 원문 대조. 사용자 권한·전역 설치·서명 키·외부 서비스 변경 금지.

실제 macOS Tauri 빌드에서 전달하는 darwin 값을 고지 생성·검증 인수에서만 macos로 변환한다. 이전 macos 입력과 웹·다른 OS 경계는 그대로 둔다. 스테이징과 로컬 생성 모두 검사한다.
