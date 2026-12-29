# PRD-525 합성 소프트웨어 조회

저장소 루트에서 Node.js 26.x, 로컬 의존성, Python Playwright, 설치된 Chrome, OpenSSL을 준비한다. 관리 콘솔 README 4절의 방식으로 저장소 밖 새 디렉터리를 사용한다. 아래 경로는 실제 경로로 바꾼다.

```sh
TEST_DIR=/private/tmp/rete-prd525
python3 integration/management/tests/setup.py "$TEST_DIR" &&
  (cd client && node management/build.mjs "$TEST_DIR/ui") &&
  python3 integration/management/tests/acceptance/software_console.py --config "$TEST_DIR/server.json"
```

실행기가 루프백 포트 9443–9445에서 시험 IdP와 관리 HTTPS 서버를 순차 기동한다. 포트는 비워 둔다. 임시 DB와 인증서 공개키 핀을 사용한다. 기본 서버로 관리자 조회 404를 확인하고, 의존성으로 활성화한 서버에서 실제 OIDC 관리자 조회와 조회자 403을 확인한다. 기기 세대 1의 설치 버전과 승인 결과, 미보고 상세와 보고 거절 구분, 잘못된 범위 헤더 거절, 로그아웃 시 화면 제거를 검사한다.

서버의 합성 응답과 클라이언트 리더 계약은 별도 명령으로 확인한다.

```sh
(cd client && node --test tests/management/software-preview-reader.test.ts)
```

실행기는 합성 자료 조회만 요청한다. 수집기, 설치 및 재부팅 동작은 포함하지 않는다.

조회 요청은 `/me` 응답의 `X-Rete-Session-Revision`과 현재 `X-Rete-Scope-Revision`을 함께 전송한다. 로그인 헤더가 없거나 중복되거나 형식이 틀리면 400, 같은 관리자가 다른 탭에서 다시 로그인해 이전 헤더와 새 쿠키가 섞이면 409로 거절한다.
