# PRD-362 · 지원하지 않는 중계 전송 방식의 복구 안내

기준 94c7a961. #80 #73 서버 주소에 전송 스킴을 넣으면 네이티브 중계가 DNS 전에 반환하는 Problem::Failed의 고정 상세 문구를 한국어와 영어로 안내한다. 실제 crates/rete-link/src/net.rs의 전체 문자열과 kind=failed가 정확히 일치하는 경우만 relayDiagnosis 'transport'로 분류한다. 다른 실패와 임의 접두·접미 값, 일반 연결 오류는 기존 처리한다. 일반 오류 본문 problemText와 웹·데스크톱 RelayDiagnostics에서 같은 현지화 문구를 사용한다. host:port 또는 [IPv6]:port 형식, UDP/QUIC 필요, TCP 443 전용 전송 미지원과 자동 전환 없음이 분명해야 한다. 초안 힌트는 유지한다. 실제 중계 시도 전의 입력 오류이므로 lastRelayFailure에는 남기지 않는다. 설정 자동 변경·공개 서버 전환·통신 동작 수정 없음.

Rust 원본과 테스트 벡터를 대조한다. 한국어·영어 전환, 표시 화면과 잘못된 상세 문자열, 기존 오류·버전·신뢰 안내 유지 여부를 확인한다. TCP 중계 구현 및 처리량 검증은 별도다.
