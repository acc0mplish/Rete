# PRD-242 현장 진단에서 미확인으로 보고한 항목 찾기

#67 #68 #69 실제 보고 도구는 확인하지 못한 필드에 unknown을 보낸다. 관리자는 설치 범위·서비스·로그인·그래픽 세션과 권한 중 확인이 필요한 항목을 고른다. 미보고나 지연·수집 장애·정지는 이 집계에서 제외한다. 개인 모드, OS 권한 요청, 서비스 변경, 자동 접속 판정 없음.

- W1 client/src/components/management/platformSignals.ts 단독. 기존 14개 순서 뒤 winInstallUnknown, winServiceUnknown, winTrayUnknown, winSessionUnknown, linuxSessionUnknown, linuxCaptureUnknown, linuxInputUnknown 순서로 추가. 기존 유효성 통과한 해당 OS의 실제 unknown 필드만 각각 매핑. not-applicable 제외. macOS 기존 유지. export function hasUnknownPlatformSignal(item:BulkPreflightItem):boolean 모든 OS에서 위 7개 또는 기존 macScreenUnknown/macInputUnknown 중 하나라도 해당하면 true. 공간·아키텍처 미확인만으로 집계 금지.
- W2 client/src/components/management/PlatformSignalFilter.tsx 단독. SIGNAL_LABELS 신규 7종 한글(윈도우 설치 범위·서비스·트레이·로그인 세션, 리눅스 그래픽 세션·화면 캡처·입력 각 미확인). 전체 items에서 W1 hasUnknownPlatformSignal 활용, data-testid bulk-preflight-unknown-summary '플랫폼 항목 미확인 N대' 기기별 한 번 집계. 보고 자체가 없는 기기와의 차이, 장애·권한 거부로 단정할 수 없음 안내. 기존 KLIC 유지.
- W3 client/tests/management/platformSignals.test.ts 단독. 기존 순서·미확인 단언 업데이트 및 각 필드, 복합, 미보고·정지·오류·공간만 미확인, 새 보고 후 해소 검증. 기존 검사 보존.
- W4 client/tests/management/platformSignalView.test.ts 단독. 실제 SSR 신규 7개 옵션·행 표시와 다중 조건 기기 1회 집계, 미보고 분리, 기존 OS·무요청 검증 유지.
- W5 integration/management/probe-platform-contract.test.mjs 신규 단독. 실제 probePlatform 호출과 validPreflight를 연결해 Windows·Linux·macOS 미확인 필드, Linux 세션 변화와 누락, 공간 측정 실패에도 정상 보고 형식 검증. 외부 명령이나 권한 변경 없음.
- W6 integration/management/README.md 단독. 실제 측정 한계, 미확인 대수의 분모와 누락·오류 차이, 재조회 방법 한 단락.
- 메인 320px Chrome 합성 OIDC·mTLS 세 OS 연속 보고와 필터·이전 상태 제거·요청 수 검증. 실기기 권한 전환·로그오프·캡처·입력은 별도.
