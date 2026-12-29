# PRD-315 중계 연결이 끊긴 뒤 경로별 진단 (#80 #79)
저장한 중계에서 serverLost가 발생하면 기존 연결이 끊긴 사실과 확인할 항목을 보여준다. 세부 문자열로 DNS·인증·UDP 차단을 추측하지 않는다. 개인·웹·데스크톱에 동일 진단. Tailscale 목록 조회는 #56 대기 유지.
A1 coder-medium은 client/tests/relay-diagnostics.test.ts만. serverLost에만 lost 기대값으로 변경, dns 등으로 오인하지 않음과 overlay 유지, 복구, 한영 문구 3종 및 기존 조합 검증. 실제 서버 접속 금지.
A2 implement-med는 client/src/lib/relay-diagnostics.ts와 client/src/locales/ko.ts en.ts만. serverLost는 detail과 무관하게 lost. relayGuide.lost, privateRelay.observed.lost, privateRelay.followUp.lost 추가. 중계 연결 끊김, UDP 차단 단정 금지, Rete 중계 상태와 Tailscale 경로 별도 확인, 기존 지문 보존. 후속 문구에는 UDP, Tailscale 포함. 기존 연결·저장·권한 변경 금지.
A1 RED 후 A2. 320px 모의 데스크톱에서 DERP와 오류 분리, 복구 확인.
검토 반영. A1은 client/tests/relay-diagnostics-view.test.ts도 소유. serverLost의 기대값만 relayGuide.lost로 바꾸고 미지 오류는 기존 유지.
