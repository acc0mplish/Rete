# PRD-448 · #83 Tailscale Serve 사설 진입과 출처 검증

## 범위와 검증

공식 [Tailscale Serve 문서](https://tailscale.com/docs/features/tailscale-serve)에 따라 로컬 합성 요청에서 사설 HTTPS 진입을 검증한다. 공개 Funnel과 검증 불가 상태를 허용하지 않는다. loopback 백엔드·설정된 사설 출처·단일 Host와 브라우저 WebSocket의 정확한 HTTPS Origin을 요구한다. Origin 없는 일반 GET 탐색과 /ws를 구분한다. 전달 헤더만으로 권한을 주지 않는다. 기존 TLS 검증을 낮추거나 실제 Serve·Funnel을 구성하지 않는다. 로그인·기기 승인·등록 제어자·Rete 비밀번호·호스트 동의는 별도로 확인한다. 링크용 값에는 인증값·승인 정보·제어 코드·쿼리·조각을 넣지 않는다. 개인용 HTTPS와 UDP 불통 상태도 구별한다.
