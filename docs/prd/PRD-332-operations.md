# PRD-332 언어 설정 저장 확인과 재시작 (#73)
저장소가 쓰기를 조용히 무시하거나 읽기를 거부하면 저장 완료로 오인한다. 선택 즉시 UI 반영과 데스크톱 동기화를 보존하고 실패 시 기존 경고·재시도를 사용한다. 외부 서비스, 실제 사용자 프로필, 운영 설정, 자격 증명 접근 금지.
B1 client/src/lib/i18n.ts 단독. setItem 직후 동일 Storage에서 해당 키를 읽어 선택값과 일치해야 로컬 성공. 예외·누락·다른 값이면 실패, 네이티브 호출 여부와 반환 의미 보존.
B2 client/tests/language-readback.test.ts 신규 단독. Node 테스트로 조용히 무시, 다른 값, 읽기 예외, 웹·desktop과 재시도 및 재로드 확인. 글로벌 오염 금지.
B3 client/tests/browser/check_language_restart.py 신규 단독. client에서 python3 -B tests/browser/check_language_restart.py 실행. Vite localhost 임시 포트에서 실제 SettingsView를 웹 모드로 마운트, Python Playwright Chrome 신규 TemporaryDirectory 전용 프로필로 영→한 저장, 브라우저 종료 및 같은 임시 프로필 재시작 한글 유지, storage 쓰기 무시 시 영어 변경 경고와 재시도 후 재시작 영어 유지. 외부 호출 차단, 로컬 고정 Vite만 사용. 시간 제한·자원 정리, 비밀 미출력. 추가 의존성 금지. 네이티브 앱 검증으로 간주하지 않는다.
검토 반영. 하나의 고정 origin을 유지한다. 새 프로세스마다 저장값 반대 locale을 설정하고 실제 UI 선택, 문서 lang 및 rete.language 원문을 함께 확인한다. Vite configFile:false, envFile:false, 프록시·HMR·WebSocket 비활성화. 외부 요청·리디렉션 차단, 외부 주소를 인자로 받지 않는다.
