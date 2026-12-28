# PRD-199 · 제한망 복구 안내와 사내 중계 주소 구분

#80 #79 · 관리 HTTPS, 중계 인증 거부, 버전 불일치, 정책 거부를 사용자가 직접 구별해 다음 조치를 확인한다. 이름 조회 실패를 선택한 경우 입력한 중계가 IP라면 그 IP 자체의 DNS 조회를 요구하지 않는다. 웹·데스크톱 기존 사설망 점검 안에서만 동작한다.

- W1 client/src/lib/private-relay.ts · symptoms 끝에 management, relayAuth, version, policy 순서로 추가. export function relayAddressKind(address:string): "name" | "ipv4" | "ipv6" | null. 현재 relayPort 검증을 재사용하고 호스트 외부 노출 금지. 공백 정리 후 대괄호 IPv6, 정규 IPv4, 이름 구분. 기존 허용 범위 보존.
- W2 client/src/components/PrivateRelayCheck.tsx · 유효한 포트 문단 바로 다음 별개 문단에 privateRelay.address.name 또는 ipv4 또는 ipv6 번역을 표시. 주소 원문·호스트 노출 금지. 증상 dns이고 숫자 IP면 기존 advice.dns 대신 privateRelay.advice.literalDns 표시. 기존 초기화·접근성·KLIC 유지.
- W3 client/src/locales/ko.ts, W4 client/src/locales/en.ts · privateRelay.option. 및 privateRelay.advice. 뒤 management(관리 HTTPS 실패, 콘솔 주소·인증서 확인, 중계 UDP와 별도), relayAuth(중계 인증 거절, 관리자에게 권한·인증 설정 확인, 비밀값 공유 금지), version(승인된 호환 클라이언트와 서버 버전 확인), policy(정책 거절, 관리자 확인, 공개 중계 우회 금지). privateRelay.address.name, ipv4, ipv6 입력 유형과 확인할 점 한 문장씩. 주소로 Tailscale 연결 상태를 단정하지 않는다. privateRelay.advice.literalDns 는 IP 자체의 DNS 조회 불필요, 실패한 다른 이름과 IP·포트 확인. 짧은 현지어 안내.
- W5 client/tests/private-relay.test.ts · 정확한 허용 목록, 주소 유형과 무효 입력 검증.
- W6 client/tests/private-relay-view.test.ts · 선택지, 한영 문구 구분·누락 및 주소별 렌더링, 무효 주소·개인 정보 비노출 검증.
- 메인 Chrome에서 320px 수동 진단, 포트와 주소 변경, 외부 요청·저장·제출 없음 확인. 네트워크 자동 탐색·접속, Tailscale 기기 선택, 전송 방식 변경, 실제 차단망 검증은 범위 밖이다.
