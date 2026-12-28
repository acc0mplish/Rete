# PRD-266 중계 연결 실패와 수동 경로 확인 결과 대조 (#80 #79)
설정의 사설망 점검에서 관리자가 Tailscale이나 수동 증상을 선택해도 실제 마지막 오류의 확인 순서를 잃지 않도록 한다. 같은 포트의 TCP 연결은 성공해도 UDP 응답이 없을 때의 실제 진단을 루프백에서 검증한다. 저장·외부 조회·자동 전송 변경·공개 중계 전환·신뢰 완화 금지. #56 대기 중인 기기 목록·등록은 제외한다.
- W1 client/src/lib/relay-diagnostics.ts만. export function relayFollowUp(observed:ReturnType<typeof lastRelayFailure>, symptom:Symptom, overlay:OverlayPath) 반환 "dns"|"udp"|"trust"|"version"|"response"|null. 관측값 없거나 두 선택 모두 unknown이면 null. 수동 증상만 선택했고 dns↔dns, trust↔trust, version↔version으로 동일하면 중복 안내 생략. 그 외에는 관측값 그대로 반환. timeout/udpBlocked와 udp/response는 동일하다고 추정 금지. 타입은 private-relay.ts에서 import type.
- W2 client/src/components/PrivateRelayCheck.tsx만. W1과 moduleText 사용. 기존 안내와 상태·선택 순서 보존. 두 선택 아래 overlayBoundary 앞에 followUp 있을 때만 p aria-live=polite data-testid=relay-follow-up 하나. 새 상태·요청·스타일 금지. 주소·오류 원문 출력 금지.
- W3 client/src/locales/ko.ts, W4 client/src/locales/en.ts 각각 단독. privateRelay.followUp.{dns,udp,trust,version,response} 5개 고정 문구. 마지막 오류 기준임을 명확히. dns는 UDP 차단 판단 전 이름 확인, udp는 TCP·Tailscale 연결만으로 중계 UDP 허용을 확인할 수 없으며 해당 UDP 포트 점검, trust는 경로 변경 전 저장 지문 유지·별도 경로 대조, version은 우회 대신 양쪽 Rete 버전 확인, response는 QUIC 연결 뒤 응답 지연이라 UDP 차단으로 단정하지 말고 중계 상태 점검. 짧은 자연스러운 문장.
- W5 client/tests/relay-diagnostics.test.ts만. 모든 관측값과 수동 증상·overlay 조합, 언어별 비어 있지 않은 서로 다른 5개 조치, 미관측·동일 증상·복구·오판 방지 검증. 실제 클릭 메인.
- W6 crates/rete-link/src/net.rs의 cfg(test)만. 기존 silent_udp_relay_times_out_without_claiming_blocking 테스트에서 TCP와 UDP를 동일 루프백 포트에 바인딩, 실제 TCP 연결 가능 확인, UDP QUIC 도착 후 응답하지 않는 조건에서 시간 초과와 차단 미단정 유지, 접속 중 TCP 자동 대체 연결이 없었음을 검증. 충돌·대기 제한 처리. 기존 DNS·UDP·지문 불일치·버전 불일치 테스트 각각 실제 반환 Problem을 serde_json으로 한 줄씩 println!("RETE_DIAG <dns|udp|trust|version> {}", ...) 하여 --nocapture로 메인 Chrome 검증에 사용. 각자 합성 루프백·가짜 이름 오류만, 키·인증 데이터 출력 금지. 기존 검증 약화·제품 변경 금지.
- 메인 Rust 실제 오류 4개를 웹·데스크톱 설정 Chrome 320px에 전달해 선택 유지, 다시 연결·복구, 요청·저장 0 확인. 실제 조직망 정책·서버 접근 거절·TCP 전송 호환성이나 성능 검증은 별도.

## 사전 검토 반영
W5는 한영 각각 조치의 핵심도 고정한다. W3·W4 및 W5 공통으로 dns는 DNS, udp는 TCP와 Tailscale 및 UDP, trust는 지문/fingerprint, version은 버전/version, response는 QUIC와 UDP 그리고 차단 단정 금지(한국어 '단정할 수 없', 영어 'does not prove')를 포함한다. W6 TCP 검사 대상은 해당 루프백 포트로 한정한다.
