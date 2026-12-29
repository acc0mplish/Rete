# PRD-290 조직 로그인 및 재인증의 5분 기한 (#55 #74 #73)
서버 시계가 되돌아가도 대기 중인 조직 로그인과 재인증의 기한을 늘리지 않는다. 사용자는 거절된 인증을 새로 시작할 수 있다. 기존 세션·쿠키·MFA·로그아웃·개인 모드와 동일한 실패 응답 원칙 유지.
- W1 integration/management/login-deadline.mjs 신규만. export function createLoginDeadline(now,mono,durationMs) 반환 { expires, active(wall,monotonic) }. Date.now 기준 절대 expires와 performance.now 기준 만료 중 먼저 도달하면 false. active로 관측한 남은 벽시계 시간으로 단조 기한을 축소하되 연장 금지. 정확한 경계, 비정상 숫자·단조 역행과 이미 만료된 경우 이후 항상 false. 소수 단조 시간 보존. 외부 의존성 없음.
- W2 integration/management/auth.mjs만. 로그인 flow 기록 생성 시 W1 사용하며 기존 remember의 expires 유지. callback state 검사 전에 이미 만료된 flow 삭제, 유효한 잘못된 state는 기존처럼 불소비. 교환 전후와 세션 발급 전 기한 재확인. 만료 시 이전 세션 제거·쿠키 발급 금지. remember 정리에서도 flow.active로 양쪽 시간 대조(세션 정리 동작 불변). 실패 HTML은 W4에서 FORBIDDEN import. 일반 403 동일 응답, 상태/nonce/PKCE 및 로그인 300초·세션 1800초 유지.
- W3 integration/management/auth.test.mjs만. 기존 fixture와 모의 시간으로 벽시계가 멈춰도 300초에 교환 전 거절, grant 교환 중 만료 거절·원래 세션 유지, 벽시계 만료 확인 후 역행 재사용 거부, 유효 경계 및 잘못된 state로 유효 flow 소실 없음. 기존 테스트 유지.
- W4 integration/management/login-failure.mjs 신규만. export const FORBIDDEN 정적 한국어 HTML. 기존 로그인 실패·로그인할 수 없습니다.·/auth/login 다시 로그인 링크 유지. 320px viewport, 키보드 접근 가능 제목과 '로그인을 처음부터 다시 시작하세요' 및 계속 실패 시 조직 관리자에게 문의 안내. 실패 원인·계정·세션 정보 노출 금지. 외부 리소스·스타일·스크립트·자동 재시도 없음.
- W5 integration/management/login-deadline.test.mjs 신규만. W1 독립 경계·소수·역행·관측 후 기한 축소·만료 이후 비복원과 잘못된 시각 검증.
- W6 integration/management/README.md만. 조직 로그인 5분 및 재시도 안내, 기존 세션·개인 모드와 원격 제어 한계 명시.
단계 A W3 단독, 원본 해시와 assertion 실패 확인 후 나머지 병렬 배정. 메인 320px 임시 OIDC에서 로그아웃 후 대기 중 콜백 거절과 키보드 재로그인 확인. 독립 검토 후 통합.
검토 반영. W4는 기존 auth.test.mjs forbidden() 정규식에 맞게 HTML의 lang="ko"부터 다시 로그인 링크까지 한 줄 유지. W2는 기존 독립 로그인 흐름과 세션 연결 재인증을 구분한다.
