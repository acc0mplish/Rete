# 콘솔 인수 시험 로컬 픽스처 안내 (#206)

이 문서는 다음 다섯 콘솔 인수 CLI를 로컬 일회용 픽스처에서 재현하기 위한 최소 절차를 설명한다. 모든 절차는 저장소 루트에서 실행한다. 실제 계정·운영 인증서·고객 데이터·사용자 데이터는 사용하지 않으며, 시험용 합성 TLS 키와 고정 테스트 계정만 사용한다.

- `integration/management/tests/acceptance/console_connection_flow.py`
- `integration/management/tests/acceptance/console_support_flow.py`
- `integration/management/tests/acceptance/console_routes_matrix.py`
- `integration/management/tests/acceptance/console_touch_reflow.py`
- `integration/management/tests/acceptance/console_authority_flow.py`

## 1. 준비물

- Node.js 26.x, npm, Python 3, OpenSSL
- Python Playwright와 Chromium. 이미 설치한 Chrome을 쓰려면 각 브라우저 시험 명령에 `--chrome`을 추가한다.
- 로컬 루프백 포트 `30443`(콘솔), `30444`(mTLS 보고), `30449`(시험 IdP)가 비어 있어야 한다.
- 저장소 밖의 존재하지 않는 새 절대 디렉터리. 아래 예시의 `TEST_DIR`은 실행 전에 바꾸며, 실행마다 새 경로를 사용한다.

```sh
npm ci --prefix integration/management
npm ci --prefix client
python3 -m pip install playwright
python3 -m playwright install chromium
```

## 2. 픽스처 생성

기본 `setup.py` 동작(9443/9444/9445, `u1`·`u2`·`outsider`)과 `scale_setup.py`의 규모 시험 동작은 그대로 유지된다. 콘솔 인수 시험 전용 픽스처는 명시적인 `--console-fixture` 옵션으로만 만든다.

```sh
export TEST_DIR=/tmp/rete-console-01
test ! -e "$TEST_DIR"
python3 integration/management/tests/setup.py --console-fixture "$TEST_DIR"
```

생성기는 저장소 밖 새 디렉터리를 `0700`(파일은 `0600`)으로 만들고 기존 합성 CA·서버·IdP·기기 인증서와 키를 만든다. 인증서는 하루 동안 유효하며 시스템 신뢰 저장소를 변경하지 않는다.

`--console-fixture`가 만드는 고정 값:

- 콘솔 출처: `https://console.localhost:30443`
- 보고 포트: `30444`, `report.json`의 endpoint: `https://127.0.0.1:30444/api/management/reports`
- IdP issuer: `https://localhost:30449`, OIDC redirect URI: `https://console.localhost:30443/auth/callback`
- 구성원
  - `u1` → `m1` admin, 사업장 `s1`·`s2`
  - `u2` → `m2` viewer, 사업장 `s1`
  - `u3` → `m3` Second QA admin, 사업장 `s1`·`s2` (`u1`과 같은 사업장 범위)
- `server.json`의 모든 `members[].issuer`와 `oidc.issuer`는 `https://localhost:30449`로 일치한다.
- `provider.json`은 표준 공급자 설정에 `testConsoleFixture: true`만 추가한다. `enableScaleSubjects`와 `testAdminMfa`는 설정하지 않는다.
- OIDC 클라이언트 비밀은 생성기가 임의로 만들어 소유자 전용 `provider.json`에만 기록한다. 값을 명령줄·문서·로그에 남기지 않는다.

시험 IdP는 `testConsoleFixture`가 정확히 `true`이고 issuer가 `https://localhost:30449`, redirect URI가 `https://console.localhost:30443/auth/callback`이며 `enableScaleSubjects`·`testAdminMfa`가 꺼져 있을 때만 이 모드로 동작한다. 조건이 맞지 않으면 기동을 거부한다. 이 모드에서 IdP는 `127.0.0.1:30449`에서만 수신하고 로그인 선택지에 `u3`를 추가하며, `u1`과 `u3`의 서명된 ID 토큰에만 합성 `amr: ["pwd", "mfa"]`와 계정 선택 시점의 `auth_time`(초)을 넣는다. `u2`에는 넣지 않는다. 이로써 실제 `/auth/fresh` 대화형 단계(관리자 재인증)가 시험된다. 표준 모드와 `provider-scale.json` 모드는 기존 listener `9445`, 기존 계정과 claim 동작을 유지한다.

`setup.py --console-fixture`는 감시(incident/software) 저장소, 소프트웨어 정책 파일, 역할 배정, 지원 포털 산출물을 만들지 않는다. 필요한 것은 아래에서 명시적으로 준비한다.

## 3. 빌드

관리 콘솔 UI와 공개 지원·고객 포털을 각각 빌드한다.

```sh
(cd client && VITE_RETE_REDESIGN=1 RETE_MANAGEMENT_ORGANIZATION_WORKSPACE=1 \
  node management/build.mjs "$TEST_DIR/ui")
(cd client && VITE_RETE_PORTALS=1 npm run build)
```

공개 포털 빌드 산출물은 기본적으로 `client/dist`에 생성된다. 지원 포털 시험은 `RETE_SUPPORT_PUBLIC_DIR`가 `support/index.html`과 `customer/index.html`을 포함하는 절대 경로를 가리켜야 한다. 빌드 결과 위치가 다르면 두 파일을 포함하는 디렉터리를 지정한다.

```sh
export RETE_SUPPORT_PUBLIC_DIR="$PWD/client/dist"
test -f "$RETE_SUPPORT_PUBLIC_DIR/support/index.html"
test -f "$RETE_SUPPORT_PUBLIC_DIR/customer/index.html"
```

## 4. 감시·기능 픽스처 (특히 경로·역할 매트릭스용)

`console_routes_matrix.py`의 `monitoring` 경로는 `GET /api/management/incident-deliveries`와 `GET /api/management/software-live`가 모두 정상 응답해야 한다. 서버는 샘플 데이터를 자동 생성하지 않으므로 다음 환경 변수와 최소 픽스처 파일이 필요하다.

- `RETE_INCIDENT_DB`: 존재하는 SQLite 파일의 절대 경로. `workflow_incidents`와 `workflow_attempts` 테이블이 있어야 하며, 빈 테이블도 유효하다. 더미 사고 데이터를 넣지 않는다.
- `RETE_SOFTWARE_POLICY`: 조직 정책 JSON 파일의 절대 경로. 스키마는 `{organizationId, consentRevision, devices, products}`이며 조직 ID는 `server.json`의 `organization.id`(`a`)와 같아야 한다. 이 서버는 소프트웨어 수집기를 제공하지 않으므로 실제 보고가 없으면 장치는 `unreported`로 표시된다. 측정값을 가장하지 않는다.

다음은 빈 감시 저장소와 최소 정책 파일을 만드는 예시다. 비밀값이나 실제 데이터는 없다.

```sh
python3 - "$TEST_DIR" <<'PY'
import json
import pathlib
import sqlite3
import sys

root = pathlib.Path(sys.argv[1])
db = sqlite3.connect(root / "incidents.sqlite")
db.executescript("""
CREATE TABLE IF NOT EXISTS workflow_incidents (
  id TEXT NOT NULL,
  organization TEXT NOT NULL,
  site TEXT NOT NULL,
  source TEXT NOT NULL,
  state TEXT NOT NULL,
  assignee TEXT,
  openedAt INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS workflow_attempts (
  organization TEXT NOT NULL,
  id TEXT NOT NULL,
  route TEXT NOT NULL,
  attempt INTEGER NOT NULL,
  at INTEGER NOT NULL,
  status TEXT NOT NULL
);
""")
db.close()
policy = {
    "organizationId": "a",
    "consentRevision": 1,
    "devices": [
        {"id": "pc1", "generation": 1},
        {"id": "pc2", "generation": 1},
    ],
    "products": [],
}
(root / "software-policy.json").write_text(json.dumps(policy), encoding="utf-8")
PY
```

기능 픽스처를 켜는 서버 환경 변수:

- `RETE_SUPPORT_SITE=s1`: 지원 티켓 라우트와 지원·고객 포털을 켠다. 설정된 사이트여야 한다.
- `RETE_SUPPORT_PUBLIC_DIR`: 빌드한 공개 포털 디렉터리의 절대 경로. 고객·지원 정적 페이지만 켠다.
- `RETE_ROOM_SITE=s1`: 룸 보드 경로를 켠다.
- `RETE_TEAM_DIRECTORY=1`: 팀 디렉터리 경로를 켠다. 정확히 `1`일 때만 켜진다.

매트릭스의 `support`·`rooms`·`teams`·`monitoring` 경로는 각각 위 기능이 꺼져 있으면 정상 표시를 확인할 수 없다. `sites`는 `s1`·`s2`이므로 `s1`은 유효한 지원·룸 사이트다.

## 5. IdP와 서버 기동

저장소 루트에서 별도 터미널 두 곳에 같은 `TEST_DIR`을 지정하고 각각 포그라운드로 실행한다. 서버를 새 터미널에서 시작할 때는 §3의 `RETE_SUPPORT_PUBLIC_DIR` 절대 경로와 콘솔·포털 URL 환경 변수도 함께 지정한다.

시험 IdP:

```sh
node integration/management/tests/provider/provider.mjs "$TEST_DIR/provider.json"
```

준비 확인:

```sh
curl --fail --silent --show-error --noproxy '*' --cacert "$TEST_DIR/ca.pem" \
  https://localhost:30449/.well-known/openid-configuration >/dev/null
```

관리 서버:

```sh
NODE_EXTRA_CA_CERTS="$TEST_DIR/ca.pem" \
RETE_CONSOLE_APP_URL=https://console.localhost:30443/app \
RETE_CONSOLE_WEB_URL=https://console.localhost:30443/web \
RETE_CONSOLE_SUPPORT_URL=https://console.localhost:30443/support/ \
RETE_CONSOLE_CUSTOMER_URL=https://console.localhost:30443/customer/ \
RETE_SUPPORT_SITE=s1 \
RETE_SUPPORT_PUBLIC_DIR="$RETE_SUPPORT_PUBLIC_DIR" \
RETE_ROOM_SITE=s1 \
RETE_TEAM_DIRECTORY=1 \
RETE_INCIDENT_DB="$TEST_DIR/incidents.sqlite" \
RETE_SOFTWARE_POLICY="$TEST_DIR/software-policy.json" \
node integration/management/server.mjs "$TEST_DIR/server.json"
```

- `NODE_EXTRA_CA_CERTS`에는 픽스처 CA 절대 경로를 지정해 서버가 시험 IdP TLS를 검증하게 한다. TLS 검증을 전체 해제하지 않는다.
- `RETE_CONSOLE_APP_URL`·`RETE_CONSOLE_WEB_URL`은 각각 `https://console.localhost:30443/app`·`https://console.localhost:30443/web`, `RETE_CONSOLE_SUPPORT_URL`·`RETE_CONSOLE_CUSTOMER_URL`은 각각 `https://console.localhost:30443/support/`·`https://console.localhost:30443/customer/`로 지정한다. 특히 `RETE_CONSOLE_APP_URL`과 `RETE_CONSOLE_WEB_URL`이 없으면 터미널 호스트 클릭 동작이 실패한다.
- 브라우저와 mTLS 보고 시험은 서버 설정 옆의 `provider.json`·`report.json`과 호스트별 SPKI 핀을 사용한다.
- 위 환경 변수 중 감시·기능 픽스처는 해당 시험에만 필요하지만, 한 픽스처에서 여러 CLI를 실행할 때는 모두 켜 두면 된다.

준비 확인:

```sh
curl --fail --silent --show-error --noproxy '*' --cacert "$TEST_DIR/ca.pem" \
  --resolve console.localhost:30443:127.0.0.1 https://console.localhost:30443/ >/dev/null
```

시험이 끝나면 IdP와 서버를 Ctrl-C 또는 SIGTERM으로 중지하고, 임시 `TEST_DIR`과 빌드 산출물은 폐기한다. 실제 사용자 데이터나 홈 디렉터리의 설정을 수정하지 않는다.

## 6. 시험별 실행과 데이터베이스 요구

모든 CLI는 저장소 루트에서 `--config "$TEST_DIR/server.json"`으로 실행한다. 서버와 IdP가 먼저 기동되어 있어야 한다. `--chrome`은 선택 플래그이며, 설치된 Chrome을 쓰려면 각 명령 끝에 `--chrome`을 덧붙인다. `console_connection_flow.py`, `console_support_flow.py`, `console_touch_reflow.py`, `console_authority_flow.py`는 `--disposable-fixture`가 필수이고, `console_routes_matrix.py`에는 이 옵션이 없다.

### 6.1 `console_connection_flow.py` — 매 실행 새/빈 DB 필수

```sh
python3 integration/management/tests/acceptance/console_connection_flow.py \
  --config "$TEST_DIR/server.json" --disposable-fixture
```

- **DB 요구**: 반드시 새 픽스처의 빈 `fleet.sqlite`에서 실행한다. 시험은 시작 시 연결·승인 요청이 없음을 확인하고, `pc1`의 보고 순번 1·2와 텔레메트리를 직접 전송한다. 기존 연결·승인·보고 이력이 있으면 실패할 수 있다. 같은 픽스처에서 다른 시험보다 먼저 실행하는 것을 권장한다.
- **승인 역할**: 요청자 `u1`/`m1` admin과 독립 승인자 `u3`/`m3` Second QA admin이 모두 필요하다. 승인 결정은 요청자 본인이 할 수 없으므로 두 번째 관리자 역할이 필요하다. `u2`/`m2` viewer는 조회 거부를 확인한다.
- **IdP 조건**: `provider.json`의 `testConsoleFixture: true`가 `u3` 로그인 선택지와 `u1`·`u3`의 `amr`/`auth_time`을 제공해야 한다. `/auth/fresh` 재인증 대화형 단계가 실제로 이 흐름을 사용한다.
- `--disposable-fixture` 필수.

### 6.2 `console_support_flow.py` — 지원 포털 빌드와 사이트 환경 필요

```sh
python3 integration/management/tests/acceptance/console_support_flow.py \
  --config "$TEST_DIR/server.json" --disposable-fixture
```

- **서버 환경**: `RETE_SUPPORT_SITE=s1`과 `RETE_SUPPORT_PUBLIC_DIR`(§3의 빌드 산출물)이 필요하다. 고객 포털(`/customer/`)에서 티켓을 생성하고, `u1`/`m1` admin이 인수·동의·`u3`/`m3` admin에게 인계·종료하는 흐름을 확인한다.
- **네이티브 호스트 현황**: 인증된 실제 호스트(네이티브 호스트 통합)가 아직 없으므로 기본 관리 서버의 직원 티켓 목록은 최상위 `hostStartAvailable: false`를 정확히 반환한다. 시험은 이 능력 값이 boolean인지 확인하고, 실제 동의 발급 뒤 `u1`의 `ticket-start`가 비활성화되며 지역화된 `ticket-host-unavailable` 안내가 표시되는지 검증한다. 이어서 실제 소유자 `u1`의 기존 로컬 직원 작업 요청 헤더·컨텍스트만 재사용한 `start` 요청이 HTTP 503 `host-unavailable`로 거부되고, 최신 목록을 다시 조회했을 때 티켓이 `assigned` 상태, 원래 동의 버전, `consentState: granted`, 유지된 권한, `hostState: none`으로 변하지 않았음을 확인한다. 그 뒤 실제 동의 → `u3`/`m3` 인계(동의·권한 정리, `hostState: none`) → 종료(`hostState: none`, 유령 호스트 중지 없음) → 새 티켓 즉시 시작을 이어서 검증한다.
- **호스트 제공자 분기**: 목록의 `hostStartAvailable`이 `true`인 실제 신뢰 호스트 제공자가 있을 때만 기존 호스트 시작(`starting`)·중지 대기(`stopping`) 흐름과 고객·지원 포털의 대기 상태 복구 검증 2건을 수행한다. 시험은 제공자를 흉내 내지 않으며 물리적 기기 중지 확인을 가장하지 않는다.
- **출력 구분**: 기본 픽스처에서는 호스트 실행을 시험하지 않았음을 명시한다. 예: `PASS console support workflow on disposable local fixture; native host unavailable correctly blocked, host execution NOT TESTED`. 호스트 제공자 분기에서는 `hostStartAvailable=true` 분기를 확인했지만 물리적 호스트 실행은 단정하지 않는다고 출력한다.
- **DB 요구**: 새 DB에서 실행하는 것을 권장한다. 티켓 저장소는 `fleet.sqlite.tickets.sqlite`에 함께 남으므로 기존 티켓이 있으면 목록·상태가 달라질 수 있다.
- **역할**: `u1`·`u3` 관리자와 두 계정의 사업장 `s1` 접근이 필요하다. 기본 `--console-fixture` 구성으로 충족된다.
- `--disposable-fixture` 필수.

### 6.3 `console_routes_matrix.py` — 기능·감시 픽스처와 역할 준비 필요

```sh
python3 integration/management/tests/acceptance/console_routes_matrix.py \
  --config "$TEST_DIR/server.json" --output "$TEST_DIR/routes-admin" --role admin
```

- `--output`은 존재하지 않거나 비어 있는 디렉터리여야 한다. 스크린샷과 `console-routes-matrix.json`이 기록된다. 실행마다 새 출력 디렉터리를 사용한다. `--routes`/`--widths`로 범위를 줄일 수 있지만 전체 기본값 실행이 전체 매트릭스 검증이다. 이 CLI에는 `--disposable-fixture` 옵션이 없다.
- **서버 기능 픽스처**: §4의 `RETE_SUPPORT_SITE=s1`, `RETE_SUPPORT_PUBLIC_DIR`, `RETE_ROOM_SITE=s1`, `RETE_TEAM_DIRECTORY=1`, `RETE_INCIDENT_DB`, `RETE_SOFTWARE_POLICY`가 필요하다. 특히 `monitoring`은 빈 테이블이라도 `workflow_incidents`·`workflow_attempts`가 있는 사고 DB와 조직 ID가 일치하는 소프트웨어 정책 파일 없이는 정상 표시를 확인할 수 없다. `teams`·`rooms`·`support` 경로도 각 기능 플래그가 켜져 있어야 한다. 샘플 사고·소프트웨어 측정값을 꾸며 넣지 않는다.
- **역할별 준비**
  - `--role admin`: `u1`/`m1` admin. 기본 픽스처로 동작하며 `pc1`·`pc2` 두 기기와 승인 큐 경로를 포함한 전체 관리자 경로를 확인한다. 승인 큐가 비어 있어도 정상 표시로 판정하며 가짜 승인 요청을 요구하지 않는다.
  - `--role viewer`: `u2`/`m2` viewer(기본값). 사업장 `s1`의 `pc1`만 보여야 한다.
  - `--role employee`: `u2`/`m2`가 관리 콘솔 접근 권한(`access.set`)에서 `role: "employee"` duty로 배정되어 있어야 한다. 예를 들어 관리자 `u1` 세션에서 `access.set`으로 `m2`를 `role: "employee"`, `sites: ["s1"]`, `devices: [{"id":"pc1","generation":1}]`, `until: null`, `grants: []`로 갱신한다. 요청 본문의 `version`에는 조회한 현재 버전을 넣는다. `employee`는 `pc1`만 보여야 하며 다른 경로는 권한 거부여야 한다. 배정 후 다시 `viewer`로 되돌리려면 갱신된 `version`으로 `role: "viewer"`, `sites: ["s1"]`, `devices: []`, `grants: []`, `until: null`을 적용하거나 새 픽스처를 사용한다.
- **DB 요구**: 빈 DB일 필요는 없지만 새 픽스처에서 역할별로 실행하는 것이 재현에 좋다. 역할 배정은 DB에 남으므로 `employee` 실행 뒤 `viewer` 실행 전에 반드시 복원하거나 새 DB를 사용한다. 매트릭스는 셸 언어·테마를 저장하고 끝에서 원래 값으로 복원한다.

### 6.4 `console_touch_reflow.py` — 팀 디렉터리 기능 필요

```sh
python3 integration/management/tests/acceptance/console_touch_reflow.py \
  --config "$TEST_DIR/server.json" --disposable-fixture
```

- **서버 환경**: `RETE_TEAM_DIRECTORY=1`이 필요하다(팀 디렉터리 경로 확인). §3의 관리 콘솔 UI 빌드(`VITE_RETE_REDESIGN=1`, `RETE_MANAGEMENT_ORGANIZATION_WORKSPACE=1`)가 필요하다.
- **DB 요구**: 새 DB를 권장한다. 이 시험은 셸 설정과 터치·포커스·640 CSS px 리플로우를 확인한다.
- `u1`/`m1` admin이 필요하다. `--disposable-fixture` 필수.

### 6.5 `console_authority_flow.py` — 빈 DB에서도 단독 실행 가능

```sh
python3 integration/management/tests/acceptance/console_authority_flow.py \
  --config "$TEST_DIR/server.json" --disposable-fixture
```

- **DB 요구**: 사전에 기준 감사 행이 있을 필요가 없다. 시험은 `shell.read`와 `shell.save`를 실제로 수행해 자신의 감사 행을 만들고 검증하므로 빈 `fleet.sqlite`에서 단독 실행할 수 있다. 감사 행을 가장해 직접 삽입하지 않는다.
- `u1`/`m1` admin이 필요하다. IdP·서버·관리 UI 빌드가 있으면 된다. `--disposable-fixture` 필수.

## 7. 흔한 실패 원인

- `30443`·`30444`·`30449` 중 하나가 이미 사용 중이면 서버나 IdP가 시작되지 않는다.
- `RETE_CONSOLE_APP_URL`·`RETE_CONSOLE_WEB_URL` 없이 서버를 시작하면 터미널 호스트 클릭 동작이 실패한다. 지원 포털 시험에는 `RETE_CONSOLE_SUPPORT_URL`·`RETE_CONSOLE_CUSTOMER_URL`도 필요하다.
- `setup.py --console-fixture` 없이 만든 픽스처는 `9443/9444/9445`를 사용하므로 새 CLI의 고정 출처·issuer 검사와 맞지 않는다.
- `provider.json`에 `testConsoleFixture: true`를 넣었는데 issuer/redirect가 `30449`/`30443` 쌍이 아니거나 `enableScaleSubjects`·`testAdminMfa`가 함께 켜져 있으면 IdP가 설정 오류로 종료한다.
- `RETE_SUPPORT_PUBLIC_DIR`가 없거나 `support/index.html`·`customer/index.html`이 없는 디렉터리를 가리키면 지원 흐름의 고객 포털이 열리지 않는다.
- `RETE_INCIDENT_DB` 파일이 없거나 테이블이 없으면 매트릭스의 `monitoring` 경로가 오류 상태가 된다. `RETE_SOFTWARE_POLICY`가 없거나 조직 ID가 다르면 소프트웨어 라이브 경로가 오류 상태가 된다.
- `u2`를 `employee`로 배정한 뒤 `viewer`로 되돌리지 않으면 `--role viewer` 매트릭스가 조회자 역할 검사에서 실패한다.
- `console_connection_flow.py`를 이전 실행의 `fleet.sqlite`나 이미 보고한 `pc1` 상태에서 실행하면 연결·승인·보고 순번 가정이 깨진다.

## 8. `console_duty_flow.py` — 모든 viewer 시험 뒤 새 일회용 픽스처 (#198 #203 #206)

```sh
python3 integration/management/tests/acceptance/console_duty_flow.py \
  --config "$TEST_DIR/server.json" --disposable-fixture
```

- **실행 순서**: `viewer` 역할을 확인하는 모든 시험(예: `console_routes_matrix.py --role viewer`) 뒤에, 새로 만든 `--console-fixture`에서 단독 실행한다. 이 시험은 `u2`/`m2`를 `employee`로 배정한 뒤 의도적으로 `disabled`로 남기고 권한을 복원하지 않으므로 기존 `viewer` 픽스처나 DB에서 재실행하지 않는다.
- **사전 조건**: `--disposable-fixture` 필수. `server.json`의 origin은 `https://console.localhost:30443`, OIDC issuer는 인접 `provider.json`과 같은 `https://localhost:30449`, redirect URI는 `https://console.localhost:30443/auth/callback`, `testConsoleFixture`는 `true`여야 한다. 합성 `u1`/`m1` admin과 `u2`/`m2` viewer만 사용하며 브라우저 네트워크는 두 로컬 출처로 제한한다.
- **검증 내용**: 초기 `m2` viewer 버전 0, 승인된 `access.set` 직후 이전 `u2` 세션의 `/me` 401, 새 `employee` 세션의 `pc1` 기기·상세 표시와 `/console/members` 거부(`access.list` 403), 비활성화 후 기존 기기 화면 제거·`disabled`/`pendingRevocation`·`revocationEvents`(기기 1, 사업장 0, 원시 배정 식별자 없음) 및 `access.set`/`console-access` 감사 기록을 확인한다. 실제 `pc1` 호스트 중지나 가짜 중지는 하지 않는다.
- **DB 상태**: 시험 후에도 `m2`는 `disabled`이며 비활성 상태가 남는다. 같은 일회용 DB에서 서버를 재시작해 비활성 유지 여부를 확인할 수 있다. 다른 `viewer` 시험이 필요하면 새 픽스처를 만든다.
