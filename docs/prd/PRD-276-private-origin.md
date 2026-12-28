# PRD-276 조직 신뢰 상태 및 웹 제어기 전용 HTTPS 출처 제한 (#56 #83 #74)
CMP-23 신뢰 상태 API와 같은 서버가 제공하는 페이지 및 웹소켓을 한 HTTPS 출처로 제한하는 선택 설정이다. 선행 조직 신원·인계·Serve는 구현하거나 완료 처리하지 않는다. 기존 개인 모드는 환경 변수 미설정 시 그대로 유지한다.
- W1 web/src/private_origin.rs 단독. pub struct PrivateOrigin, pub fn parse(raw: &str) -> anyhow::Result<Self> (연관 함수), pub fn permits(&self, tls: bool, path: &str, headers: &axum::http::HeaderMap) -> bool. 설정은 정규 https://소문자ASCII-DNS[:port] 또는 IPv4/대괄호 IPv6 정규 표기 하나만. localhost 허용. DNS 라벨·길이·숫자 끝 라벨 검사. 포트 1..65535 선행 0 및 기본 443 명시 금지. 경로·쿼리·조각·사용자 정보·공백·목록 금지. TLS 필수, 단일 Host 일치 필수. /ws는 단일 Origin 완전 일치 필수. 일반 요청은 Origin 없어도 허용하되 있으면 일치. 전달 헤더를 신뢰하지 않는다. 오류는 입력값을 노출하지 않는다. mod gate; #[cfg(test)] mod tests; 선언한다.
- W2 web/src/main.rs 단독. mod private_origin; 시작 초기에 std::env::var_os("RETE_WEB_PRIVATE_ORIGIN") 존재 시 비 UTF8 및 빈 값도 거부, PrivateOrigin::parse, 비어있지 않은 기존 RETE_WEB_PASSWORD 필수. http::router 구성 뒤 설정 시 origin.protect(router) 적용. 선택 설정 시 HTTP 열라는 로그 금지. 설정 없으면 기존 동작. 환경 설명 추가.
- W3 web/tests/private_origin.py 단독. 표준 라이브러리로 argv[1] 바이너리를 임시 루트·합성 암호·외부망 없는 loopback에서 실행하는 독립 회귀 테스트. 기존 RETE_* 상속 제거. 실패 시 자격 정보 출력 금지. 잘못된 설정과 암호 누락 시 기동 거부, TLS GET Origin 생략 및 인증·신뢰 상태 정상, 평문 차단 및 쿠키 미발급, 잘못된 Host 및 forwarded 위장, /ws 없음·중복·다른 Origin 차단, 유효한 인증 WSS 101, 설정 없는 개인 HTTP GET 보존. 서버 종료·timeout 처리. 먼저 잘못된 설정 기동 시 명확한 assertion 실패.
- W4 web/src/private_origin/gate.rs 단독. impl super::PrivateOrigin { pub fn protect(self, router: axum::Router) -> axum::Router } 최외곽 from_fn_with_state 미들웨어로 실제 crate::http::Conn.tls, req.uri().path(), headers를 permits에 전달. 거절은 인증 이전 403 no-store, 쿠키·본문·입력 로그 없음. 기존 인증·보안 헤더·upgrade 보존.
- W5 web/src/private_origin/tests.rs 단독. W1 메서드 단위 테스트로 정상 DNS, IPv4·IPv6, 포트, 비정규 설정 거절, Host 및 Origin 누락·반복·다중·다른 값·TLS·전달 헤더와 일반 GET 차이 확인.
- W6 web/private-origin.md 단독. 한국어 설정과 신뢰 상태 API·WSS·개인 모드 차이 및 한계, 직접 TLS 전제와 인증 유지. 공개 배포·조직 사용자 인증·Serve·QR·회수 지원 주장 금지.
단계 A는 W3만 수행한다. 원본 빌드에서 메인이 assertion 실패를 확인한 뒤 단계 B 나머지를 병렬 배정한다. cargo fmt 검사, web 테스트와 실제 임시 HTTPS 서버 검증, 독립 검토 2인 이후 통합한다.

## 검토 반영
W4는 permits 호출 전에 URI에 scheme 또는 authority가 있거나 경로가 / 로 시작하지 않으면 거절한다. W3은 불일치 absolute-form 요청도 403인지 확인한다. W3의 정상 WSS 시험은 합성 로컬 중계 주소만 사용한다. W1의 숫자 끝 라벨 제한은 DNS 마지막 라벨이 전부 숫자이거나 0x 뒤에 16진수만 오는 경우에 해당한다. W5 같은 기준을 사용한다.
