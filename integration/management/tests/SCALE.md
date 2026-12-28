# GH-101 · 조직 기기 목록 규모 검사

#61, PRD-4 A7 로컬 검증. 등록 기기 1,202대와 서로 다른 인증 운영자 20명으로 목록 응답 p95 2초 이하를 검증한다. 내부 개발 서비스와 합성 데이터 전용이다.

## 실행

저장소 루트에서 실행한다. Node.js 26.x, npm, Python 3, OpenSSL을 사용한다. Python Playwright와 Chromium은 활성화한 Python 환경에 설치한다. 이미 설치한 Chrome을 쓰려면 Chromium 설치를 생략하고 벤치마크 명령에 `--chrome`을 추가한다.

```sh
npm ci --prefix integration/management
npm ci --prefix client
python3 -m pip install playwright
python3 -m playwright install chromium

# 모든 터미널에서 같은 값을 사용한다. 실행마다 존재하지 않는 새 절대 경로를 지정한다.
export TEST_DIR=/tmp/rete-fleet-scale-01
python3 integration/management/tests/scale_setup.py "$TEST_DIR"
(cd client && node management/build.mjs "$TEST_DIR/ui")
```

별도 터미널 두 곳에서 동일한 `TEST_DIR`을 지정한 뒤 다음 프로세스를 각각 포그라운드로 실행한다. 로컬 포트 9443–9445가 비어 있어야 한다.

```sh
node integration/management/tests/provider/provider.mjs "$TEST_DIR/provider-scale.json"
```

```sh
node integration/management/server.mjs "$TEST_DIR/server-scale.json"
```

양쪽 준비 상태를 확인하고 벤치마크를 실행한다. 종료 후 두 프로세스를 Ctrl+C로 종료한다.

```sh
curl --fail --silent --show-error --noproxy '*' --cacert "$TEST_DIR/ca.pem" \
  https://localhost:9445/.well-known/openid-configuration >/dev/null &&
curl --fail --silent --show-error --noproxy '*' --cacert "$TEST_DIR/ca.pem" \
  --resolve console.localhost:9443:127.0.0.1 https://console.localhost:9443/ >/dev/null &&
python3 integration/management/tests/acceptance/fleet_scale.py --config "$TEST_DIR/server-scale.json"
```

## 측정과 판정

- `scale_setup.py`는 기존 `setup.py`로 TLS·OIDC 픽스처를 만들고, 기본 기기 2대에 합성 기기 1,200대를 추가한다. 실제 서버가 별도 SQLite DB에 등록한다. 보고 도구는 실행하지 않는다. 모든 기기의 초기 상태는 미보고다.
- `scale_setup.py`는 `server-scale.json`에 두 사업장의 합성 관리자 20명을 구성한다. 별도 `provider-scale.json`의 `enableScaleSubjects: true` 설정은 고정 계정 `scale-operator-01`부터 `scale-operator-20`까지 활성화한다. 일반 `provider.json`은 기본 계정 `u1`, `u2`, `outsider`를 사용한다.
- 운영자마다 새 Playwright 브라우저 컨텍스트에서 미인증 `/me`의 401과 OIDC 콜백을 확인한다. 로그인 후 세션 쿠키가 적용된 `/me` 응답에서 설정된 principal ID와 관리자 역할을 확인한다. principal ID, 스코프 리비전, Secure·HttpOnly 세션 쿠키가 각각 20개씩 고유해야 한다. 사전 검사에서 목록 페이지를 모두 순회해 정확한 등록 ID와 집계를 확인한다.
- 10라운드마다 독립 세션 20개가 장벽에서 함께 출발한다. 각 요청은 실제 서버에 세션 쿠키와 권한 리비전을 보내고 기본 정렬의 첫 50행을 읽는다. 요청 시작부터 응답 본문 수신까지 신규 TCP/TLS 연결을 포함해 측정한다. 부하 요청은 로컬 시험 CA로 인증서를 검증한다. 로그인·사전 순회·JSON 검증 시간은 측정에서 제외한다.
- JSON 결과에 검증된 principal·리비전·쿠키의 개수, 호스트 정보, 등록 대수, 요청 수, 오류율 및 nearest-rank p95를 기록한다. 각 응답의 HTTP 상태·스코프·등록 및 미보고 집계·페이지 크기·기기 ID를 확인한다. 200개 요청 모두 유효하고 반올림 전 p95가 2,000ms 이하여야 성공한다. 실패는 종료 코드에 반영한다. 비교 시 결과와 함께 머신 CPU·RAM 및 Node.js 버전을 남긴다.

## 기기 상세 화면에서 목록으로 돌아가기

위 절차로 새 규모 테스트 환경을 준비하고 두 서버를 실행한 뒤, 테스트 데이터를 변경하기 전에 다음 명령을 실행한다.

```sh
python3 -B integration/management/tests/acceptance/detail_return.py --config "$TEST_DIR/server-scale.json" --chrome
```

화면 너비 320px와 1280px에서 각각 필터를 적용한 목록의 두 번째 페이지에서 기기를 선택한다. 상세 화면에서 목록으로 돌아왔을 때 선택한 기기가 그대로 유지되고 스크롤 위치와 키보드 포커스가 복원되는지 확인한다. 취소한 요청의 응답이 뒤늦게 도착해도 현재 화면이 바뀌지 않는지 확인한다.
