# PRD-243 조직 콘솔 로그아웃 뒤 기존 로그인 흐름 복원 방지

#74 #55 로그인 상태에서 같은 브라우저의 다른 탭이 먼저 시작한 OIDC 재로그인이 로그아웃·세션 회수 이후 뒤늦게 성공하지 않도록 한다. 기존 익명 로그인과 독립 브라우저의 정상 흐름은 유지한다. 관리 콘솔 대상이며 원격 제어 키·개인 페어링·외부 IdP 세션은 별도다.

- W1 integration/management/auth.mjs 단독. /auth/login 최초 await 전 currentSession의 유효한 revision만 선택적으로 flow에 기억. 해당 흐름은 callback의 state 확인·claim 후 토큰 교환 전과 await 직후 로그인 발급 전 모두 요청의 현재 유효 세션 revision과 일치해야 한다. 누락·중복·만료·회수·다른 로그인으로 교체 시 기존 일반 403, Set-Cookie 없음, 해당 흐름 재사용 불가. 기존 익명 시작은 동작 보존. 기존 Origin, MFA, 일회성, 세션 회전·상한 유지. 새 비밀 저장·출력 금지.
- W2 integration/management/auth.test.mjs 단독. begin에 선택 쿠키 인자. 실제 합성 OIDC로 정상 재인증·다른 계정 전환, 로그아웃 후 거부, 교체·누락·중복 시 교환 전 차단 및 재사용 거부, 토큰 교환 중 로그아웃 경쟁(테스트 제공자의 제어된 대기), 독립 로그인과 익명 흐름 유지 검증. 기존 단언 유지.
- W3 integration/management/tests/acceptance/session_lifecycle.py 단독. 합성 Chrome 별도 격리 컨텍스트에서 같은 로그인으로 두 탭을 열고 한쪽에서 /auth/login 시작 후 다른 탭에서 revision이 있는 로그아웃. 대기한 탭의 콜백 403과 /me 401, 새로 시작한 정상 로그인 성공 확인. 기존 시나리오와 쿠키·로그 격리 유지.
- W4 integration/management/README.md 단독. 로그인 상태에서 시작한 흐름이 무효화되는 경우와 새 로그인 절차, 익명 및 원격 제어 경계 한 단락.
- 메인 임시 HTTPS 320px 두 탭 및 회수·복원 검증, 독립 검토. 실제 IdP 디렉터리 동기화·웹 제어자 세션 인계는 미완료.

검토 반영 · W2 기존 세션 만료 직전에 새 재인증을 시작하고 흐름은 유효한 동안 세션만 만료시킨다. 교환 전 403, 추가 토큰 교환 0회·Set-Cookie 없음 및 재사용 차단 검증을 포함한다.
