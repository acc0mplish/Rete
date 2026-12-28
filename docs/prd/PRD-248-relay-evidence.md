# PRD-248 중계 실패 기록과 사설망 자가 점검 분리 (#80 #79)

현재 설정 목록의 중계별 마지막 오류를 사용자가 고른 증상이나 Tailscale 경로와 대조할 수 있게 한다. 기존 웹 사설망 자가 점검을 데스크톱의 저장된 중계 목록에도 제공한다. 편집 폼에는 기존 수동 점검만 유지한다. 주소·상세 오류·계정 정보 복제, 상태 저장·외부 요청·전송 변경 금지. #56 선행 미완료로 #79 기기 조회·등록 보류. 기존 개인 설정과 KLIC 스타일 유지.

- W1 client/src/lib/relay-diagnostics.ts 단독. export function lastRelayFailure(problem: Problem | null | undefined)로 기존 relayDiagnosis 결과 중 dns, udp, trust, version, response만 같은 문자열로 반환한다. null과 unknown은 null. serverUnreachable의 비문자열 detail은 예외 없이 unknown 처리. 추측 금지.
- W2 client/src/components/{SettingsView,PrivateRelayCheck}.tsx 단독. 저장된 중계 목록에서 두 플랫폼 모두 각 행의 r.problem을 optional problem?: Problem | null로 전달한다. connected 상태는 null, connecting 상태는 이전 오류 허용. 유효 주소에 한해 paths 문단 다음 수동 선택 앞에 lastRelayFailure로 판정한 privateRelay.observed.키 번역을 별도 p role=status로 노출. 오류 해소 즉시 제거. 수동 선택과 독립. 편집 중인 주소로 오류 전파 금지. 기존 RelayDiagnostics 보존. 목록에 새 요청·저장·버튼 추가 금지.
- W3 client/src/locales/ko.ts, W4 client/src/locales/en.ts 각각 단독. privateRelay.observed.dns, udp, trust, version, response 추가. 각각 '마지막 중계 오류'에 해당하는 짧은 문구와 DNS 이름 조회 실패, UDP/QUIC 시간 초과(차단 미확정), 인증서 또는 보안 연결 확인 실패(기존 지문 유지), 버전 불일치, QUIC 연결 후 Rete 응답 지연을 구분한다. Tailscale·TCP 전환 가능 여부 추론 금지.
- W5 client/tests/relay-diagnostics.test.ts 단독. 마지막 오류 판정 전체, 알 수 없는 상세·잘못된 타입·외부 오류 배제 검증.
- W6 client/tests/private-relay-view.test.ts 단독. 기존 검사 유지. 양 언어·웹·데스크톱의 유효 주소별 오류 5종, 정보 누출 금지, 미상·무효 주소에서 미표시, 수동 선택 기본값 검증.
- 메인. Chrome 320px 중계별 격리·복구·입력 유지 확인, 타입과 관련 회귀 검증. 실제 차단망과 TCP 호환성 검증은 별도다. 신규 테스트 제목 영어 또는 한국어.
