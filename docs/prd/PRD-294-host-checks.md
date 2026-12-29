# PRD-294 macOS 권한별 점검 보고와 잠금 상태 안내 (#68 #81 #59)
조직 관리자가 한 주기에 호스트 상태와 화면 기록·입력 제어를 따로 확인한다. 기존 단일 기능 보고에 권한 세부 정보를 자동 추가하지 않는다. 앱 내 개인 점검·권한 요청·설정·잠금·접속 변경 금지. 새 모드는 실행 프로세스 기준이며 false는 미확인, 거부·재시작 필요로 추정 금지.
- W1 client/src-tauri/src/feature_status/stream.rs만. 새 --watch-host-checks ID GENERATION. 기존 --watch-feature-status와 같은 검증·macOS full·30초·중단 규칙. 새 모드만 기존 한 줄 JSON 최상위에 checks:{screen:boolean,input:boolean} 추가. 단 한번의 probe로 snapshot과 checks 생성. None 발행 금지. 단위 테스트 포함.
- W2 integration/management/host-stream.mjs만. createHostStream(input,binding,signal,hostChecks=false). true면 checks 필수, 아니면 금지. 정확한 두 불리언과 core.host 일관성 필수(둘 다 true iff available). take 반환 형식 유지. reader.checks(features)는 상세 모드에서 current(features)일 때만 동결된 {screen,input} 각 true→'granted', false→'unknown' 반환, 그 외 undefined. 이전 표본 재사용 금지.
- W3 integration/management/report.mjs만. CONFIG --foreground --host-checks 두 플래그 순서 자유. parseArgs 결과 기존 --host-stream 결과에 hostChecks:true 추가. runReporter 옵션 hostChecks=false(boolean 필수), true이면 hostStream과 유효 preflightProbe 필수. CLI 전달, reader 4번째 인수 전달. 새 모드만 전송 직전 current 확인 후 reader.checks(reportFeatures)가 있을 때만 body.preflight에 screen,input 덮어쓰기. 없으면 전송 생략·고정 오류. 기존 플랫폼/취소·순번·근거·개인 모드 보존.
- W4 integration/management/feature-refresh.test.mjs만. 기존 fixture로 parseArgs, 구성 거부, 새 모드 권한 조합 전환과 전송 본문·공간 정보·순번, 기존 모드 격리 검증.
- W5 integration/management/host-stream.test.mjs만. W2 조합·불일치·모드 혼합·오염·만료·대체·종료 검증.
- W6 integration/management/README.md만. 새 명시적 파이프와 preflightProbe·사전 동의·호환 바이너리 확인·모드 차이와 한계. 실제 설정 변경 금지.
- W7 client/src/components/management/PlatformChecks.tsx만. 현재 macOS 보고에만 data-testid="mac-support-scope" 문단 추가. 기존 KLIC mgmt-detail__muted. 화면 기록 미허용/미확인일 때 화면부터 재확인, 화면 허용+입력 미허용/미확인 시 입력 별도 확인, 둘 다 허용도 잠금·로그인·정책 확인. 재실행 필요 우선. 실제 지원 허가나 무인 접속 가능 단정 금지. 기존 설명 보존.
- W8 client/tests/management/platformChecks.test.ts만. W7 16조합과 과거/타 OS 격리 확인.
W4·5·8 먼저. 메인이 제품 해시 보존과 실패 확인 후 나머지 병렬. 메인 실제 full 바이너리와 임시 mTLS·OIDC 320px에서 두 주기 확인. 권한 변경·재실행·접속 직전 재판정은 검증 별도.
W7·8 보완. 기존 macReportNext와 동일한 행동 안내를 반복하지 않는다. 새로운 한 줄에는 지원 범위 판정만 표시. 재실행 우선 “재실행 후 판정”, 화면 미확인 “화면 시청·입력 조작 판단 보류”, 화면만 허용 “화면 기록 허용 보고 · 입력 조작 판단 보류”, 모두 허용 “두 권한 허용 보고 · 잠금 상태와 접속 정책 별도 확인”. 따옴표 안 문구 그대로 사용. 기존 안내·과거 보고 유지.
검토 반영. W4 순번 저장 중 표본 교체로 전송 생략·고정 오류 1회·저장된 순번 유지·새 표본 복구 검증. W7·8 AX 또는 이벤트 게시 가능을 함께 보는 입력 신호이므로 허용을 손쉬운 사용 승인으로 표시하지 않는다. macOS 입력 항목 이름은 ‘입력 제어’. 손쉬운 사용은 설정 안내에서만 사용한다.
W7 추가 소유 client/src/components/management/PreflightCompare.tsx 및 PreflightHistory.tsx의 동일한 macOS 입력 라벨도 입력 제어로 통일. W8 기존 재실행 테스트도 새 라벨 기준 유지.
