# PRD-105 조직 관리자 로그인에서 IdP 다중 인증 근거 확인 (#55 #101)
관리자가 조직 로그인에 한해 oidc.requireAdminMfa: true 설정 시 사전에 등록된 관리자에게 IdP의 다중 인증 근거를 요구한다. 생략·false 기존 계약 유지. 다른 형식은 서버 시작 전 거부한다. 이 변경은 인증 방법을 직접 구현하거나 운영 IdP를 변경하지 않는다. 개인 모드·비관리자·서비스·기기 인증 및 복구 절차 불변. 실제 적용 전 공급자 정책과 복구 수단 확인 필요.
- W1 integration/management/auth.mjs, server/config.mjs, server.mjs만. 기존 openid-client 검증 후 tokens.claims()의 issuer+subject 구성원 확인. 활성 정책의 admin만 amr가 비어 있지 않은 문자열들의 배열이고 정확한 소문자 mfa를 포함할 때 허용. 공백·제어 문자 포함, 비문자열·빈 값·문자열 단독, 다른 수단 조합 추론·쿼리·헤더·acr 대체 금지. 기존 일반 403, 새 세션 발급 금지, 화면·로그에 근거와 계정 노출 금지. 세션에는 원문 대신 충족 여부만 추가, 매 요청 현재 관리자 권한 재검증, MFA 없는 조회자 세션이 관리자로 변경되면 거부 및 폐기. startServer 첫 await 전 oidc와 members 및 sites 복사본을 만들어 auth/registry 공통 적용(구성원 동적 조회를 제공하는 createAuth 직접 호출은 유지). createAuth 단독 호출도 정책 검증과 원시값 고정. 기존 TLS·서명·nonce·PKCE·쿠키·로그아웃 유지.
- W2 integration/management/auth.test.mjs만. 기존 합성 서명 fixture 확장, 승인·누락·형식·대소문자·위조·issuer/sub·비회원·일반 계정·세션 역할 변경·정책 고정과 비활성 호환 회귀.
- W3 integration/management/tests/provider/provider.mjs와 tests/acceptance/admin_mfa.py. 합성 로컬 provider의 설정 testAdminMfa:true에서만 u1에 서명한 amr ["pwd","mfa"] 추가. 나머지 subject·기본값 불변. 요청으로 값 변경 불가. 별도 Python Chrome 수용 검사에서 기존 check.py 재사용, 새 브라우저로 정책 활성 서버에 u1 성공/실패를 명시적 기대 옵션으로 구분하고 u2 조회자·미가입 차단 검증. 설정·비밀 출력 금지. 메인이 직접 기동·실행.
- W4 integration/management/server.test.mjs 및 integration/management/README.md만. 시작 설정 형식과 첫 await 이후 원본 oidc와 관리자 역할 변조가 auth/registry 불일치 만들지 않는지 검증. 호환성·활성 방법·합성 provider 한계·운영 전 예비 관리자 및 IdP 복구·기존 인증 요구 유지 문서화. OIDC Core amr, RFC 8176 mfa 근거 링크. 실제 비밀 출력 금지.
- 메인 기존 합성 OIDC·브라우저 세션과 활성 정책의 허용 및 거부, 독립 검토와 통합 검증. 운영 설정·자격·배포 변경 없음.

## 적대 검토 반영
- W3 admin_mfa.py --config /absolute/server.json --expect-admin allow 또는 deny --chrome 조합. check.sign_in은 u1 거부를 지원하지 않으므로 별도 경로로 콜백 403, __Host-rete-session 미발급, /me 401 검증. 기존 sign_in은 성공·outsider에 활용. 테스트용 provider.mjs 내부 토큰 근거 분기를 검증할 수 있는 별도 순수 함수 tests/provider/amr.mjs로 분리하고 integration/management/provider-amr.test.mjs에 u1 전용·기본값·u2·outsider·scale 회귀 추가 가능. 메인도 별도 합성 설정에서 u2와 outsider를 관리자 역할로 두고 서명된 로그인 응답으로 MFA 거부 검증.
- W1 설정값 존재 시 undefined/null 등도 거부. 등록된 정책 활성 시 직접 createAuth에 대한 관리자 역할 변경 및 세션 재사용 금지 확인. W2·W4 각각 지정 파일에 회귀.
