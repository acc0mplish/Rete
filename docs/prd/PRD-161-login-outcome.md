# PRD-161 · 내 로그인 종료 응답 유실과 확인 취소 (#55, #74, #101)

같은 조직 콘솔에서 본인의 다른 로그인을 종료한 직후 패널을 닫으면 응답이 폐기된다. 서버에서 이미 성공했을 가능성이 있다. 종료 실패나 성공을 추정하지 않고 같은 세션에서 현재 상태 재조회를 안내한다. 기존 세션·권한·감사·회수 대상 및 개인 모드 보존. 제어 키 발급이나 원격 제어 회수는 범위 밖이다.

- 종료 확인 POST 시작 시 ManagementShell 메모리에 현재 myLoginsSession별 미확인 표시만 설정한다. 확인 대기·취소·일반 GET에는 새 표시를 만들지 않는다. 진행 중에는 처리 중 안내. 닫기·재열기·같은 세션 재검증으로 응답이 폐기되거나 통신/503 오류 뒤에는 미확인 안내 유지. 이전 자료와 확인 버튼은 폐기한다. 세션/계정 변경 시 숨기고 초기화한다. 저장소·URL·로그 노출 금지. 새로고침으로 문서 자체를 다시 불러오는 경우는 제외한다.
- POST 정상 응답, 이후 명시적 GET 정상 응답이면 표시 해제. GET은 현재 상태만 보여 주며 이전 종료 성공을 추론하지 않는다. 재조회 실패·중단은 표시 유지. 409는 기존 stale 처리와 /me 재검증 및 재조회 안내로 전환, 401·403 처리는 기존대로. 늦은 응답 무시. 자동 GET/POST·재시도 금지.
- 접힌 상태와 펼친 상태 모두 data-testid="my-logins-uncertain" role=status로 종료 결과 미확인 및 현재 상태 다시 조회 안내. 취소 시 원래 종료 버튼으로 키보드 포커스 복원. 일반 닫기, 조회 시 불필요한 포커스 이동 금지. 기존 KLIC 계층과 320px 유지.
- W1 client/src/components/management/ManagementShell.tsx만. MyLogins에 uncertain:boolean, onRevokeStart:()=>void 전달. 기존 onRead, onStale에서 해제. myLoginsSession 식별자·언마운트 경계 준수.
- W2 client/src/components/management/MyLogins.tsx만. 위 props는 기존 단독 SSR 호출 호환을 위해 optional. 확인 POST 직전 콜백 호출 및 상태 문구·취소 초점 복원. 503/통신 실패 중복 안내 방지. 기존 호출자 보호.
- W3 client/tests/management/myLogins.test.ts만. 미확인 접힘·기본·비노출 SSR 회귀 추가. 기존 검사 유지.
- W4 integration/management/tests/acceptance/login_outcome.py 신규. check_login_outcome(browser,expect) 함수, 기존 session_lifecycle.ORIGIN과 check.sign_in 사용. 별도 합성 u1 컨텍스트 2개, 320px, 취소 시 포커스와 POST 0, 실제 POST 200 본문 파싱 후 페이지 안에서 전달 보류, 패널 닫기 및 재열기 미확인, 늦은 응답 무시, 명시적 GET으로 0건 확인 및 표시 제거, 타 로그인 401·현재 유지, POST 1회. 서버 원문 변조 없음. 계정·세션 원문 출력 금지.
- W5 integration/management/tests/acceptance/session_lifecycle.py만. 기존 시나리오 끝에 W4 함수 별도 실행. main 내부 지연 import, 기존 로컬 전용 보장과 실패 단계 구분. 기존 u1 세션 잔류 여부 검토 후 격리.
- 메인은 실제 합성 OIDC 및 기존 감사 실패·409 경합·같은 쿠키 탭·조회자 격리와 타입·독립 검토를 검증한다. 실제 계정이나 운영 세션 조작 금지.

## 검토 반영 (우선)
- W1 세션 재검증 중 일시적으로 식별자가 없으면 미확인을 유지하고, 다른 실제 식별자로 바뀐 경우에만 폐기한다. 기존 권한 오류 차단 유지.
- W4는 기존 u1 수명주기와 분리하기 위해 합성 u2 조회자 컨텍스트 두 개를 사용한다. 두 컨텍스트 모두 기존 로컬 origin과 issuer만 허용하고 service worker 차단. 첫 로그인 후 다른 로그인 0개, 두 번째 로그인 후 1개를 실제로 확인한 뒤에만 종료 요청한다. 값이 다르면 중단. finally에 생성한 컨텍스트의 합성 로그인 자체만 정리한다. 실제 성공 200 후 본문 전달을 지연하고 원문·리비전 출력 금지. Playwright CSP상 문자열 wait_for_function 대신 evaluate 함수 또는 locator 사용.
- W5 기존 시나리오 종료 뒤 W4 호출만 담당. u1 세션 정리를 위한 추가 회수 금지.
