# PRD-5 · 개인 사용을 유지하는 조직 인증과 기기 관리

기준은 PRD-4 통합본 `7966bf4`다. 관리자가 조직 계정으로 로그인하고, 승인한 설치본의 마지막 보고를 같은 KLIC 목록과 상세에서 확인한다. 조직 서버 없이도 Rete를 계속 쓸 수 있어야 한다.

## 1. 사용자 경계

- **개인**은 기존 데스크톱과 개인용 웹 루트에서 조직 가입 없이 직접 연결하고 내 기기·주소록을 그대로 사용한다. 조직 가입 유도, 조직 서버 탐색, 자동 편입, 백그라운드 보고를 추가하지 않는다. 개인용 웹 비밀번호를 조직 계정으로 인정하지 않는다.
- **같은 사람이 개인과 조직을 병행**해도 브라우저 로그인으로 이 PC가 등록되지 않는다. 담당자가 특정 설치본을 사전 승인하고 사용자가 전용 보고 도구를 명시적으로 시작한 경우만 전송한다. 종료하면 전송이 멈춘다. 기존 개인 기록은 이관하지 않는다. 조직 탈퇴·기기 회수로 개인 사용을 막지 않는다.
- **조직**은 설치당 한 곳이다. 관리자는 모든 사업장, 조회자는 지정한 사업장만 읽는다. 조회 권한은 원격 제어·입력·파일 전송 권한을 부여하지 않는다. 첫 운영자와 설치본은 서버 관리자가 별도 설정 파일로 사전 배정한다. 계정과 기기 제거는 설정 교체 후 재시작으로 적용하고 기존 세션과 기기 보고를 차단한다.
- 개인용 계정 동기화나 개인 클라우드 저장은 이번 범위에서 제외한다. 설정 없는 개인 모드의 네트워크 송신 0건은 **조직 관리 경로**에 한정한다.

## 2. 제품과 검증의 경계

M2 승인 보류와 M3 정책·감사 증거 미확인을 유지한다. #55·#56·#57·#58·#59·#61·#62를 닫거나 M5를 활성화하지 않는다. 별도 실행하는 통합 환경에서 실제 HTTPS·OIDC·SQLite·클라이언트 보고를 연결한다. 기본 웹·데스크톱의 진입점, 빌드, 배포, 릴레이 규격은 그대로 둔다. 실서비스 전에는 조직 서명 기반 일회성 등록, 자동 키 회전, IdP 제거 동기화, 감사 수집과 복구, 부하 시험 및 기존 게이트를 별도로 충족한다.

## 3. 연결 계약 v1

`integration/management/` 아래 Node 26 ESM, 단일 프로세스, HTTPS 루프백, SQLite. 브라우저와 보고 수신은 **서로 다른 TLS 포트**를 사용한다. 브라우저 포트는 클라이언트 인증서를 요구하지 않는다. 보고 포트는 지정 CA로 mTLS를 강제한다. 인증서, 비밀, DB, 빌드 폴더는 저장소 밖 별도 경로로 운영한다. 아래 필드는 합성 예시다. 파일 경로는 절대 경로다.

~~~json
{"origin":"https://console.localhost:9443","reportPort":9444,"tls":{"cert":"/private/server.pem","key":"/private/server.key","deviceCa":"/private/devices.pem"},"db":"/private/fleet.sqlite","ui":"/private/console","organization":{"id":"a","label":"가온"},"oidc":{"issuer":"https://localhost:9445","ca":"/private/idp-ca.pem","clientId":"test-console","clientSecret":"example-only"},"sites":[{"id":"s1","label":"서울"}],"members":[{"issuer":"https://localhost:9445","subject":"u1","id":"m1","label":"관리자","role":"admin","sites":["s1"]}],"devices":[{"id":"pc1","name":"업무 PC","site":"s1","fingerprint":"64 lowercase hex SHA256 of certificate DER","generation":1}]}
~~~

1. W1 `auth.mjs` exports async createAuth(config). 반환 객체는 async handle(req,res)로 GET /auth/login, GET /auth/callback, POST /auth/logout을 처리하고 처리 여부 boolean을 반환한다. member(req)는 동기적으로 유효한 설정 member 또는 null을 반환한다. OIDC authorization code + PKCE S256, state·nonce·브라우저 결속, 정확한 issuer와 subject, ID 토큰 검증을 openid-client 6으로 구현한다. 인증 실패·미소속은 고정 오류로 종료한다. HTTPS 전용, HttpOnly·Secure·SameSite=Lax 호스트 쿠키, 짧은 일회성 흐름과 최대 30분 세션, POST 로그아웃 Origin 확인 및 서버 세션 폐기. 토큰·비밀·코드를 저장하거나 기록하지 않는다.
2. W2 `registry.mjs` exports createRegistry(config). 동기 메서드는 me(member), list(member, URLSearchParams), detail(member,id), report(fingerprint,body), close()다. 성공은 PRD-4 contracts.ts의 ManagementSession, ClientPage, {scopeRevision,device}, {accepted:true} 순서, 실패는 throw Object.assign(new Error(),{status,code})다. 승인된 설치본은 최초 보고 전에도 표시한다. 미보고 OS·버전은 unknown·미보고로 분리한다. SQLite에 조직 ID, 기기 ID, 세대, 인증서 지문과 마지막 수신 상태를 보존한다. DB 조직 변경·세대 역행·같은 세대의 키 변경·중복 결속을 거절한다. 제거한 기기는 목록·상세·보고에서 차단하고 재사용은 새 세대만 허용한다.
3. W3 `server.mjs`는 `node integration/management/server.mjs CONFIG`로 실행한다. 설정을 검증하고 W1·W2를 연결한다. 브라우저 포트 GET /api/management/me, /clients, /clients/:id는 회원 확인 후 W2 메서드를 호출한다. 접두사는 공통이다. 목록 쿼리는 q,site,group,os,status,sort,direction,cursor,limit이다. sort는 name,lastReportAt,version을 허용한다. 미등록·범위 밖은 같은 404, 비인증은 401, 오류는 {code}만 반환한다. 정적 화면은 / 및 /assets/만 제공한다. API·인증 no-store, CSP, 경로 탈출 방지, Host 검증, 요청 크기·시간 제한, 로그 비밀 제거를 적용한다.
4. 보고 포트 POST /api/management/reports는 인증서 지문을 TLS 계층에서 취한다. 요청은 JSON {id,generation,sequence,os,version}만 받는다. sequence는 양의 안전 정수, os는 windows,macos,linux다. 서버가 시각을 부여한다. 세대 불일치·위조·역순·중복은 갱신 없이 거부한다. 인증서 키, 사용자명, 호스트명, IP, 주소록, 제어 코드, 화면·파일은 보고하지 않는다. W5 `report.mjs` 실행은 `node integration/management/report.mjs CONFIG [--init] [--once]`다. 설정은 {endpoint,ca,cert,key,id,generation,state}이며 endpoint는 위 HTTPS 전체 URL이다. 명시적 실행만 허용하고 실행 호스트 OS와 소스 트리 `client/package.json` 버전을 읽는다. 별도 도구이며 데스크톱 바이너리 통합과 설치본 버전 측정은 범위 밖이다. 전송 전 순번을 디스크에 기록한다. 단발 또는 60초 전후 분산 보고, TLS 검증, 타임아웃, 종료 신호를 지원한다.
5. W4 `client/management/`는 관리 전용 정적 빌드다. client에서 node management/build.mjs OUT으로 생성한다. KLIC ManagementShell을 사용하고 시험 시나리오 제어와 fixture를 포함하지 않는다. Inventory가 동일 출처 API를 호출하고 AbortSignal을 전달한다. 세션·권한 변경 시 이전 응답과 상세를 폐기한다. 미보고 OS를 기존 계약과 목록·상세에 반영하고 개인 홈을 변경하지 않는다.

## 4. 배정과 인수

각 행은 독립 worktree다. W1~W4는 Sol, W5~W8은 deep에 배정한다. 공통 기준은 이 문서다. 메인은 소유 범위와 합본 검증, Astra 두 명은 사전 검토와 후보 SHA별 독립 검토를 맡는다.

| 작업 | 소유 경로 | 인수 |
|---|---|---|
| W1 | auth.mjs, package.json, package-lock.json, auth.test.mjs | OIDC 로그인, 일회성 검증·세션 만료·로그아웃 |
| W2 | registry.mjs, registry.test.mjs, registry/ | 등록부·범위·페이지·재시작·세대·중복 거절 |
| W3 | server.mjs, server.test.mjs, server/ | 분리된 TLS 포트, 설정 검증, 정적·API 경계 |
| W4 | client/management/, 기존 관리 컴포넌트 경로 | 실제 로그인·목록·상세·로그아웃, 개인 빌드 격리 |
| W5 | report.mjs, report.test.mjs | 개인 기본 무전송, 동의한 설치본의 TLS 보고·재시작 |
| W6 | tests/provider/ | 독립 로컬 시험용 OIDC 공급자. 실제 서명·인가 코드 교환, 시험 전용 키 |
| W7 | tests/acceptance/ | Python Playwright·HTTPS 인수 시험. 로그인·범위·수신·회수·로그아웃 |
| W8 | README.md, tests/setup.py | 로컬 시험 설정 생성, 실행·중단·개인과 조직 병행·복구 안내 및 한계 |

메인은 별도 임시 CA와 시험 계정으로 두 사업장의 가입자와 비가입자를 분리한다. 로컬 시험 IdP와 실제 OIDC 클라이언트의 교환, 등록 전후·권한 회수·이전 세대·미승인 인증서·서비스 재시작, 네트워크 실패 시 개인 기능 독립성을 검증한다. 고객 IdP 및 운영 장비 실측과 구분한다. 사용자 비밀을 저장소에 넣거나 외부에 전송하지 않는다.

## 5. 적대검토 반영 · 워커 공통 확정 사항

- 로컬 시험은 콘솔 `console.localhost`, 시험 IdP `localhost`, 보고 `127.0.0.1`을 사용한다. 서버 인증서 SAN은 DNS `console.localhost`와 IP `127.0.0.1`을 포함한다. 실제 연동은 관리자가 구성한 신뢰된 HTTPS issuer를 허용하며 콘솔과 다른 호스트도 사용할 수 있다. 포트만 다른 동일 호스트에 개인 서비스와 콘솔을 두지 않는다. 로컬 시험 리스너는 127.0.0.1에만 바인딩한다. 브라우저의 루프백 이름 해석과 발급한 시험 인증서 신뢰를 시험 프로필에만 한정한다. TLS 전체 검증 해제 금지. W1은 oidc.ca를 사용하며 W3는 기동 전 NODE_EXTRA_CA_CERTS를 해당 CA로 지정하는 구성을 허용한다. OIDC 클라이언트 자격 증명은 저장소 밖 소유자 전용 설정 파일(0600)에 둔다.
- W1은 issuer·subject 쌍을 비교한다. client_secret_basic, scope=openid, 필수 서명 ID 토큰, PKCE와 nonce를 사용한다. 로그인 성공 후 /로 복귀하며 미소속은 403이다. 세션은 __Host- 쿠키로 유지한다. W3는 회원 중복, issuer 불일치, 잘못된 참조·역할을 거부한다. role은 admin 또는 viewer다. 관리자에게는 전체 사업장, 조회자에게는 명시한 사업장만 허용한다. 그룹과 설치 예정은 이 단계에서 빈 목록·0이다.
- W2 me의 scopeRevision은 기동별 임의값·조직·계정·역할·사업장을 결속한다. W4는 목록·상세 GET에 X-Rete-Scope-Revision 헤더를 보내고 W3는 me(member)의 현재 값과 다르면 403으로 거부한다. W4는 계정 전환, 탭 재활성화, 로그아웃 통지 시 응답·선택·상세를 폐기하고 재검증한다. 로그아웃은 서버 응답과 기존 세션 무효화를 확인한다. 이전 쿠키 재사용은 401이다. 오류는 {code}와 HTTP 상태로 판별한다. 미보고 OS는 unknown이다. 회원과 기기 ID는 ASCII 영숫자·밑줄·하이픈 1~64자로 제한한다.
- W2는 회수 이력, 최고 세대와 사용한 모든 인증서 지문을 영속화한다. 재등록에는 증가한 세대 및 새 인증서 둘 다 필요하다. 보고와 순번 초기화는 같은 트랜잭션에서 처리한다. 미승인·세대 오류 403, 중복 및 역순 409, 입력 오류 400, 정상 보고 200. W5는 state 잠금과 원자적 순번 저장을 사용한다. 새 세대 최초 실행은 --init을 명시하고 상태 손실 시 새 키와 세대로 재등록한다. 재시작은 --init 없이 실행한다.
- W6는 `node integration/management/tests/provider/provider.mjs CONFIG`로 저장소 루트에서 실행한다. JSON은 {issuer,cert,key,clientId,clientSecret,redirectUri}이며 redirectUri는 콘솔 origin + /auth/callback이다. GET /.well-known/openid-configuration 200이면 준비 완료다. 시험 전용 계정 선택 HTML에 button[data-subject="u1"], u2, outsider를 둔다. node:crypto의 일회성 RS256 시험 키, JWKS와 표준 OIDC 교환을 구현한다. 외부 접속·제품 번들·고객 정보 사용 금지.
- W7은 `python3 integration/management/tests/acceptance/check.py --config FILE --output DIR --chrome`으로 수행한다. FILE은 W3 JSON, u1 관리자·u2 조회자·미소속 outsider, 사이트 s1·s2, pc1·pc2, 기기 이름 Office-One·Office-Two를 사용한다. pc1 보고는 같은 디렉터리 report.json으로 실행한다. pc2는 미보고다. 각 호스트의 시험 인증서 공개키 핀을 사용한 전용 Chromium 프로필로 범위를 제한한다. W3 설정 파일과 같은 디렉터리 provider.json이 W6 설정이다. 전역 인증서 변경 금지. W7은 저장소 루트에서 실행하며 이미 시작한 양쪽 서버를 사용한다.
