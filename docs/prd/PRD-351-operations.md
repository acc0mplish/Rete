# PRD-351 · 제한된 네트워크에서의 실제 중계 오류와 복구 안내

#80 #79 #73 · 운영 네트워크·계정·호스트 방화벽에 손대지 않고, 시험용 Linux의 로컬 네트워크에서 UDP만 차단한 조건과 이름 조회 실패, 중계 인증 실패, 버전 오류를 구분한다. 실제 connect_signal의 결과로 한국어·영어 복구 안내를 확인한다. 정책 승인을 받지 않은 새 TCP 전송 경로나 인증 방식, 자동 전환은 추가하지 않는다.

## 조건

1. 격리 Linux 컨테이너는 loopback 하나, 외부 네트워크·호스트 소켓·추가 권한 없이 동작한다. 대상은 시험 프로세스가 직접 만든 127.0.0.1 임시 포트뿐이다. 실제 Rete QUIC·TLS 1.3과 핀 검증, ClientHello·ServerHello를 사용한다. 똑같은 로컬 주소에서 TCP 수신도 열어 UDP 차단 도중 TCP 연결이 성공하고 제품의 TCP 자동 시도가 없는지 확인한다. 준비, 시험, 종료에 시간 제한을 둔다.
2. 먼저 정상 연결을 확인한다. Linux의 시험용 UDP 수신 소켓 하나에만 모든 수신을 거부하는 일시적인 소켓 필터를 설치한다. 네트워크·방화벽 설정, 다른 소켓, 시스템 트래픽은 변경하지 않는다. localhost의 실제 QUIC 연결이 시간 초과되고 서버에 연결이 도달하지 않으며 TCP 대조는 성공한다. 필터 해제 뒤 같은 소켓·인증서로 정상 접속을 다시 확인한다. 설치나 해제 실패·누락을 건너뛰거나 성공으로 처리하지 않는다. 진단은 UDP 차단을 추정으로만 안내한다.
3. 동일한 서버에서 다른 지문은 certMismatch가 되어야 한다. 처음 신뢰로 낮추거나 자동 교체하지 않는다. 다른 프로토콜 버전은 incompatible으로 거부한다. 네트워크가 없는 격리 환경에서만 고정 이름 relay.rete-fixture.invalid에 대한 실제 시스템 이름 조회 실패를 검사한다. 내부 시험용 지문·키·패킷·상세 로그는 공개하지 않는다.
4. 원래 오류 객체는 시험 전용 출력의 각 줄 RETE_DIAG dns {JSON}, RETE_DIAG udp {JSON}, RETE_DIAG trust {JSON}, RETE_DIAG version {JSON}으로 각각 한 번만 전달한다. 다른 로그를 증거로 사용하지 않는다. Chrome에서 실제 RelayDiagnostics에 전달해 한국어·영어 각각 웹·데스크톱 안내를 비교한다. 문구는 기존 moduleText와 정확히 일치해야 하며 원시 오류나 주소·키가 표시되지 않아야 한다. 원인별 안내가 서로 다르고 회복 시 없어져야 한다. 브라우저에서 네트워크 요청이나 기기 설정 변경이 있어서는 안 된다.

## 파일 소유권

- R1은 crates/rete-link/tests/restricted_relay.rs 단독. #![cfg(all(target_os = "linux", feature = "client"))]와 #[ignore = "requires network-isolated Linux diagnostic fixture"]를 사용한다. 시험 함수 이름 restricted_relay_guidance. 명시적인 RETE_ISOLATED_RELAY_TEST=351, /.dockerenv, 루프백 전용 네트워크, UID 1000, 임의 생성한 로컬 주소를 검사한다. R2 모듈은 #[path = "restricted_relay/endpoint.rs"] mod endpoint; 로 가져온다. 실제 LinkConfig와 connect_signal을 사용한다. TCP 대조·시간 제한·실패 분류·신호 승인·거부·출력은 R1 책임이다. 테스트를 위해 운영 코드나 소켓 접근 권한을 바꾸지 않는다.
- R2는 crates/rete-link/tests/restricted_relay/endpoint.rs 단독. 기존 net.rs 단위 시험의 인증서와 quinn 구성 방식을 참고해 pub(super) struct Fixture { pub endpoint: quinn::Endpoint, pub address: std::net::SocketAddr, pub fingerprint: [u8;32], pub tcp: tokio::net::TcpListener, ... } 및 Fixture::new() -> Self (동기, 현재 Tokio 런타임에서), block_udp(&self), restore_udp(&self), async reply(&self, version: u16)를 제공한다. SIGNAL_VERSION은 u16이다. reply는 연결 하나의 신호 버전을 읽고 지정된 버전으로 ServerHello를 보낸다. block은 새로 만든 소켓에서만 고정 거부 규칙을 적용하고 restore는 주어진 소켓의 그 규칙만 해제한다. 기존 libc의 Linux 인터페이스만 사용할 수 있다. 외부 설정·추가 의존성·시스템 접근 금지. 실제 발신·수신 페이로드나 인증 값을 출력하지 않는다.
- R3는 client/tests/browser/check_restricted_relay.py와 restricted-relay.js. Python에서 같은 폴더의 restricted_relays.py parse(lines) 함수를 사용한다. 표준입력의 RETE_DIAG 4줄로 실제 React RelayDiagnostics와 moduleText를 Vite loopback·로컬 Chrome에서 대조한다. 브라우저의 외부 요청과 리디렉션, 캐시·상태 변경을 차단하고 필요한 로컬 Vite 자산만 허용한다. 서비스는 임시 loopback 포트와 전용 프로필, 종료 및 외부 실행 제한을 둔다. 좁은 320px와 200% 확대에서 요약 열기, 내용 대조, 네 종류와 회복·추가 요청 없음을 확인한다. 원문 오류 출력 금지. 성공 시 원인별 개수만 보고한다.
- D1은 client/tests/browser/restricted_relays.py만. parse(lines) -> dict[str,dict]. 네 가지 유형의 정확한 이름·중복·누락·키·수치와 Rust serde 형식을 검사한다. 입력은 원문 진단 줄만, 불필요한 줄·중복 JSON 키·잘못된 형식·비정상 숫자와 4KiB가 넘는 줄은 ValueError로 거부한다. 에러 메시지에 원문을 넣지 않는다. D2는 같은 폴더 test_restricted_relays.py만. 실제 serde와 네 정상 유형 및 음성 사례의 순수 unittest를 작성한다. 둘 다 외부 접속과 스크립트 실행은 하지 않는다.
- 조정자는 현재 Linux ARM64 격리 시험 환경에서 DEV-Cache·Forge 활성화 후 실제 한정 시험을 실행하고 Chrome에서 전달값을 대조한다. 모든 새 파일은 200줄 이하. 제품 코드와 빌드 설정 변경은 없다. TCP 연결 호환성과 성능 및 실제 고객망은 범위 밖이다.

## 독립 검토 보완 · 이 절이 우선

- R1의 DNS 이름은 고정된 relay.rete-fixture.invalid:7383만 허용한다. 테스트 컨테이너에서 실제 시스템 해석을 먼저 검사하고 주소가 하나라도 해석되면 connect_signal 호출 전 실패한다. 외부 DNS 경로나 원격 접속을 사용하지 않는다. R1은 실제 UDP 차단 구간에 서버의 accept가 단 한 번도 완료되지 않는지 비동기로 함께 확인하고 제품이 반환한 오류와 함께 검증한다. TCP 대조 연결의 peer가 보낸 쪽 실제 포트·주소인지 대조한다. 제품의 추가 TCP 연결이 발견되면 실패다. 핀과 서버 인증서가 같은 상태에서 차단 전후 실제 성공 응답을 각각 확인한다.
- 실제 Rust 버전은 crates/rete-proto/src/lib.rs SIGNAL_VERSION: u16 = 10이다. version 진단은 client가 이 값이고 server가 11이어야 한다. DNS·UDP는 모두 정확히 {kind:"serverUnreachable",detail:string}이고 각각 '중계 DNS 조회 실패 (relay.rete-fixture.invalid:7383)'와 '중계 UDP/QUIC 연결 시간 초과 (127.0.0.1:포트)' 접두사, UDP 차단 미단정 안내를 확인한다. trust는 {kind:"certMismatch"}, version은 {kind:"incompatible",client:10,server:11}이다. Python은 JSON 중복·미지 필드·잘못된 타입·다른 원인·표본 바꿔치기를 거부한다. D2는 D1 모듈의 이름과 계약을 실제 검사한다. UI는 모의 오류를 대신 삽입하지 않고 본 시험 출력만 사용한다.
- R2의 TCP·UDP 같은 포트 확보 실패는 제한된 횟수 내 다시 시도한다. 시험 전용 로컬 소켓 각 하나 이외 환경 변경은 하지 않는다. R1·R2의 파일은 같은 Rust 통합 시험이며 Vite·Chrome은 조정자가 별도로 실행한다. 네이티브 오류 진단의 4줄만 추출하며 cargo 성공·단일 시험의 실제 통과 요약·중복 없음은 조정자가 별도로 확인한다.

## 로컬 재현과 확인 범위

1. 별도 Linux 컨테이너에서 소유자 UID 1000, loopback 전용 네트워크, 호스트 소켓 미연결을 확인한다. 추가 권한은 필요 없다. 오프라인 의존성과 Forge가 준비된 외장 캐시를 사용한다. DEV-Cache에서 활성화한 Cargo로 `RETE_ISOLATED_RELAY_TEST=351 cargo test --locked --offline -p rete-link --test restricted_relay -- --ignored --exact restricted_relay_guidance --nocapture --test-threads=1`을 실행한다.
2. 종료 상태가 성공이고 해당 Rust 시험만 한 번 통과한 결과에서 RETE_DIAG로 시작하는 네 줄을 추출한다. 테스트 이름과 같은 줄에 붙으면 이름과 말줄임표만 제외한다. 원시 네트워크 데이터나 운영 로그를 섞지 않는다.
3. client에서 `python3 -B tests/browser/check_restricted_relay.py` 표준입력에 네 줄을 전달한다. 같은 디렉터리의 파서 시험은 client/tests/browser에서 `python3 -B -m unittest test_restricted_relays`로 검증한다.
4. 실제 로컬 양방향 신호 연결, 시험 소켓에서만 UDP 수신 차단 중 TCP 연결 대조, 필터 해제와 복구, 시스템 이름 해석 실패·고정 지문 거부·버전 불일치를 각 세 번 확인했다. 네 원인별 한국어·영어와 웹·데스크톱, 320px에서 100%·200%로 각 8회, 실행당 32개 화면 조합을 검증했다. 운영망, 별도 TCP 전송, 정책 차단 전체, 화면 전송과 성능은 검증 범위 밖이다.
