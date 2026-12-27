# CMP-20 · #80 TCP 443 전용 중계 호환성 검토

**현재 미지원. 공개 범위는 제한망 진단까지.** 기준 소스 `0377c04`. 기본 중계는 UDP 7383이다. `RETE_RELAY_TRANSPORT`는 미설정 또는 `udp`만 허용한다. 클라이언트의 `호스트:443`도 UDP이며 `tcp://호스트:443`는 DNS 조회 전에 거부된다. 관리 HTTPS와 브라우저 WebSocket은 별도 경로다. [요구사항](https://github.com/acc0mplish/Rete/issues/80) · [배포 안내](../deploy.md)

## 현재 의존성

| 경계 | 소스와 유지할 계약 |
| --- | --- |
| 연결·신호 | [서버 main.rs](../../server/src/main.rs), [broker/mod.rs](../../server/src/broker/mod.rs), [클라이언트 net.rs](../../crates/rete-link/src/net.rs). Quinn UDP Endpoint, rustls TLS 1.3, ALPN `rete/1`, `open_bi/accept_bi` 위 프레임형 CBOR `ClientHello/ServerHello`. `SIGNAL_VERSION=10` 불일치 시 거부. 주소 관측은 UDP 소켓을 공유하므로 TCP 주소를 NAT 펀칭 후보로 광고할 수 없다. |
| 세션 승인·라우팅 | [broker/registry.rs](../../server/src/broker/registry.rs)의 `connect`가 코드·갱신 토큰·한도·호스트 준비 상태를 검사하고 연결 쌍에 세션 ID를 부여한다. [broker/relay.rs](../../server/src/broker/relay.rs)의 `accept_lanes/forward/relay_datagrams`는 `SessionHeader` 또는 데이터그램 세션 ID로 라우팅한다. 연결 소유권·역할·종료, 스트림 수 제한과 파일 바이트 한도를 유지해야 한다. |
| 클라이언트 진입점 | [controller/mod.rs](../../crates/rete-link/src/controller/mod.rs), [host/mod.rs](../../crates/rete-link/src/host/mod.rs)가 `connect_signal`을 호출한다. [데스크톱 호스트](../../client/src-tauri/src/host/mod.rs), [모바일 제어](../../crates/rete-mobile/src/ctl.rs)·[호스트](../../crates/rete-mobile/src/host/mod.rs), [데스크톱 콘솔](../../client/src-tauri/src/console.rs)·[웹 콘솔 서비스](../../web/src/console.rs)가 공유 경로를 사용한다. 웹 배포에서 TCP 443 발신 주체는 콘솔 서비스다. |
| 신뢰성·우선순위 | [lanes.rs](../../crates/rete-link/src/lanes.rs), [transport.rs](../../crates/rete-link/src/transport.rs), [paths.rs](../../crates/rete-link/src/paths.rs), [merge.rs](../../crates/rete-link/src/merge.rs)가 Quinn 연결·스트림 타입에 의존한다. 단방향 `open_uni/accept_uni`, `set_priority`, FIN·`reset/stop`, 프레임별 영상 스트림 취소, 파일 오류 코드 전파가 필요하다. 입력·제어, 벌크·파일, 영상의 큐와 수명 계약을 분리한다. |
| 데이터그램·종단 보안 | [controller/session.rs](../../crates/rete-link/src/controller/session.rs), [host/streams.rs](../../crates/rete-link/src/host/streams.rs), [host/session.rs](../../crates/rete-link/src/host/session.rs), [secure.rs](../../crates/rete-link/src/secure.rs). ACK·손실 보고·Ping/Pong·오디오는 `send_datagram/read_datagram`과 손실 허용 동작에 의존한다. 경로 중복 전송과 수신 인증·중복 제거도 고려한다. 페어링·종단 암호화·Confirm 전 플랫폼 동작 금지·호스트 정책은 그대로 적용해야 한다. |

## 후보와 출시 차단 조건

- **후보**는 운영자가 지정한 전용 TCP 443 리스너 위 TLS와 애플리케이션 다중화다. 별도 전송 식별자와 버전을 예약하고, 신호·레인 열기·데이터·FIN·리셋·데이터그램 레코드의 크기·순서·종료·오류를 먼저 명세한다. 현행 신호 v10 및 빌드별 세션 버전 계약과 독립적으로 전송 버전과 필수 기능을 협상한다. TCP 전용 등록·연결을 명시하고 서버도 양 끝의 전송 지원을 검증한다. QUIC 직접 경로 탐색·광고는 TCP 전용에서 끈다. [프로토콜 상수](../../crates/rete-proto/src/lib.rs)
- **스트림과 데이터그램**은 소켓 교체만으로 호환되지 않는다. 단일 TCP 연결에서 손실된 바이트가 뒤의 입력·영상·오디오를 모두 지연시킬 수 있다. 레인별 상한·우선순위·송신 전 만료/폐기, 지연 초과 시 재동기화와 키프레임 요청을 정의한다. 이미 TCP로 넘긴 바이트는 취소할 수 없다. 다음 프레임의 참조 무효화, 리셋 코드, 느린 수신자 격리, 세션 종료 시 큐 정리와 자원 회수를 검증한다. 단일 연결이 승인된 지연 기준을 넘으면 별도 TLS 연결 분리 설계를 다시 검토한다.
- **TLS 신뢰**가 출시 차단 조건이다. 현재 QUIC은 자체서명 인증서 지문, 고정 핀 또는 주소별 최초 사용 신뢰를 지원한다. TCP 후보는 DNS 이름과 인증서 체인 검증을 기본으로 하고, 조직 CA 또는 명시적 핀을 쓸 경우 배포·회전·폐기 절차를 승인받는다. 전송과 주소별 신뢰 범위를 정하고 기존 UDP 신뢰를 자동 이관하지 않는다. DNS/SNI, TLS 종료 위치, 고정 핀 교체, 기업 TLS 검사와 프록시 허용 범위를 확정해야 한다. 443 허용이 전용 ALPN이나 프록시 CONNECT 허용을 보장하지 않는다. [서버 인증서](../../server/src/tls.rs) · [클라이언트 검증](../../crates/rete-link/src/net.rs)
- **운영 한도**도 검증 전 미결이다. 서버가 현재 소스 IP와 제어 코드로 시도 횟수를 제한한다. 프록시나 로드밸런서가 주소를 합치는 배치에서 출처 신뢰 경계, 한도 적용, 감사와 연결·세션 정리를 확정한다. 별도 리스너 주소, 기존 HTTPS와의 포트 배치, 지원 플랫폼별 신뢰 설정도 확정해야 한다.

## 버전·폴백·권한 매트릭스

| 조건 | 처리 |
| --- | --- |
| 현재 배포 또는 구버전이 섞인 조합 | 현행 UDP 모드만 지원. 신호 버전 불일치는 명시 오류. TCP 전용 요청에서 서버·제어측·호스트 중 하나라도 미지원이면 세션 승인 전에 거부. |
| 세 구성 요소 모두 지원, 명시적 TCP 전용 선택, 동일 전송 버전과 필수 기능 | 지정 중계의 TLS 검증과 기존 세션 승인 통과 후에만 허용. UDP 차단망에서 UDP 송신 없이 화면·입력·재연결 검증. |
| 운영자 미허용, 단말 정책 거부, 네트워크 권한 부족 | 차단 위치에 맞춰 안내. 양 끝의 지정 TCP 443 발신, 중계 인바운드 및 리스너 바인딩 권한을 확인. 웹은 콘솔 서비스 발신 정책 확인. |
| TLS/핀, 전송·신호·세션 버전, 인증·정책 실패 | 구체적 오류 반환. 공개 중계, 다른 전송, 인증 완화로 자동 폴백 금지. UDP 복귀는 정책이 허용하는 운영자의 명시적 선택. |
| 전송 승인 후 세션 권한 | 페어링·Confirm과 기존 호스트/조직 권한을 적용. 보기 전용은 입력 금지. 파일·마이크·터미널 등은 기존 모듈·동의·감사·철회 규칙 적용. 재연결도 기존 인증과 정책 재평가를 거침. |

## 검증·롤아웃

1. **진단**. 양 끝의 UDP만 차단한 시험망과 DNS 실패, 잘못된 핀·만료 인증서·이름 불일치, QUIC 성공 후 신호 응답 지연, 직접 경로만 실패한 경우를 각각 주입한다. UDP 시간 초과는 차단 확정으로 표시하지 않는다. 관리 HTTPS 성공과 중계 도달성도 따로 검증한다.
2. **프로토콜**. 세 구성 요소의 구·신 버전 혼합, 능력 누락, TLS 실패, 권한 거부, 잘못된 길이·세션 ID·역할·중복 레인, 세션 종료 후 트래픽, 프레임 취소·파일 한도와 큐 포화를 검증한다. 허용된 화면·입력·재연결, 보기 전용 입력 차단, Confirm과 권한 철회, 단절 후 입력 해제·화면 복구를 확인한다. 네트워크 캡처로 TCP 전용 실행에 UDP와 외부 중계 접속이 없는지 확인한다.
3. **성능**. 같은 장비·코덱·화면·부하에서 직접 QUIC과 UDP 중계를 기준으로 TCP 후보를 반복 비교한다. RTT·손실·대역폭을 통제하고 파일 전송과 다중 세션을 겹친다. 연결·첫 화면·재연결 시간, 입력-화면 지연 p50/p95/p99, 화면 멈춤·프레임 폐기·오디오 지연, 유효 처리량, 큐·메모리·CPU와 중계 동시 수용량을 기록한다. 승인 기준은 기준선 측정 후 파일럿 전에 확정한다. 이번 검토의 TCP 측정값은 없다. [기존 중계 벤치](../../server/src/broker/tests/relay_bench.rs)
4. **배포**. 진단 공개를 유지한다. 위 차단 조건과 검증을 통과하면 지정 사내 중계와 승인 단말에서 기본 비활성 상태로 파일럿을 연다. 전송별 오류·자원·지연을 확인한 뒤 지원 조합만 확대한다. 기준 초과 또는 보호 회귀 시 후보 등록·신규 세션을 차단하고 기존 후보 세션을 종료한다. 승인된 UDP 설정은 운영자가 복구한다. UDP 차단망에는 TCP 중지 사유를 표시한다.
