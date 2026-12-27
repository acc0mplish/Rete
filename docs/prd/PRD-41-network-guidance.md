# PRD-41 중계 연결 실패 안내 (#80, #73)

개인·조직 사용자가 설정의 서버별 오류에서 확인 순서를 찾는다. 웹 콘솔 접속 성공과 중계 서버의 UDP/QUIC 연결, 기기 간 직접 연결은 별개다. 기존 상태만 사용한다. 외부 조회, 재시도, 자동 전환, 인증서 변경, 계정·등록·보고 변경, TCP 폴백과 Tailscale 연동은 범위 밖이다. #79는 #56 선행 게이트를 유지한다.

## 구현 계약

- W1 단독 client/src/lib/relay-diagnostics.ts 및 client/tests/relay-diagnostics.test.ts. export function relayDiagnosis(problem: Problem | null | undefined) returns "dns" | "udp" | "trust" | "version" | "response" | "unknown" | null. certMismatch, incompatible 우선. serverUnreachable에서 net.rs 현행 고정 접두부에 한해 DNS, UDP/QUIC 시간 초과, 인증서/TLS, 연결 후 응답 시간 초과를 구분. 미상 serverUnreachable 및 serverLost는 unknown, 관련 없는 종류와 빈 값은 null. 세션 serverTimeout은 제외. export function relayDraftHint(address: string) returns "scheme" | "port443" | null. :// 입력과 validServer가 허용한 포트 숫자 443만 해당. IPv6, 공백, 잘못된 값, 원문 안쪽 문자열 오탐 방지 테스트.
- W2 단독 client/src/locales/en.ts 및 ko.ts. moduleStrings, koModuleStrings에 relayGuide.summary, relayGuide.dns, relayGuide.udp, relayGuide.trust, relayGuide.version, relayGuide.response, relayGuide.unknown, relayGuide.desktop, relayGuide.web, relayGuide.scheme, relayGuide.port443 추가. 짧은 한영 점검 안내. DNS 주소 및 사내 DNS 확인, UDP 시간 초과는 차단 단정 금지, 지문은 관리자와 독립 대조하고 핀 유지, 호환 버전과 서버 상태 확인. desktop과 web은 각각 관리 HTTPS, 중계 UDP/QUIC, 직접 연결의 독립성 및 TCP 전용 미지원 설명. web은 콘솔에서 중계로 나가는 경로임을 명시. scheme은 host:port와 [IPv6]:port 형식, port443은 443도 UDP이고 TCP 전환 안 됨.
- W3 단독 client/src/components/SettingsView.tsx, RelayDiagnostics.tsx 및 필요시 relayDiagnostics.css. named exports RelayDiagnostics({problem,lang,web}) 및 RelayDraftHint({address,lang}) with Problem|null|undefined, ModuleLang, boolean, string. W1 반환값 null이면 숨김. moduleText 사용. 서버 오류 옆에 키보드 접근 가능한 details/summary와 해당 안내 및 desktop 또는 web 설명 표시. 기존 오류·재시도·주소·선택·저장·삭제·핀 동작 보존. 새 안내에 원문/입력값 복제 금지. ServerForm에 입력 힌트 연결. 기존 설정 토큰과 KLIC 계층 준수, 모바일 줄바꿈. 새 요청·로그 금지.
- W4 단독 client/tests/relay-diagnostics-view.test.ts. 실제 컴포넌트 Vite SSR, 한영, details, 웹/데스크톱 구분, 원문 미복제, 비해당 숨김, 초안 전환 테스트. 번역 문구 하드코딩 대신 moduleText 비교.

메인 검수는 타입 검사, 서버 설정·다국어·진단 테스트, 좁은 화면 확인, 두 독립 검토와 하네스 통합이다. 실제 제한망 시험과 TCP 실현성 승인은 별도다.

## 적대 검토 반영 (우선 적용)

- W2 소유 기존 problem.certMismatch 한영 문구에서 server_trust 삭제 유도 제거. 독립 경로로 새 지문을 확인하기 전 삭제·교체 금지. relayGuide.trust는 지문 불일치를 단정하지 않고 인증서와 호환성 점검, 독립 대조를 안내한다.
- W1 일반 QUIC/TLS 실패도 trust 분류 가능하나 지문 불일치로 단정하지 않는다. net.rs 일반 TLS 실패와 명시적 certMismatch를 각각 테스트. W3 기존 problemText로 개별 오류 차이를 보존한다.
