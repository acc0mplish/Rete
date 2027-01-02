# 콘솔 운영 런북 (정책·일회용 핸드오프·웹훅)

코드 기준 운영 요약이다. 로컬 준비나 보고 수락이 실제 배포·원격 세션·웹훅 수신 성공을 보장하지 않는다.

## 1. 활성화(opt-in)와 적용 범위

- 콘솔 게이트웨이는 `server.mjs`가 항상 연다. 콘솔 전용 서버 활성 플래그는 없다.
- 정책 수신은 리포터 JSON의 `consolePolicy: true`가 유일한 opt-in이다. 기본값은 `false`이며 boolean만 허용한다.
- 웹훅은 서버 환경변수 `RETE_CONSOLE_WEBHOOKS_JSON`이 있을 때 수신·저장한다. 전달 루프는 이 값이 비어 있지 않거나 기존 `.console.sqlite`에 `queued`/`delivering`이 있을 때만 시작한다.
- 일회용 핸드오프 목적지는 `RETE_CONSOLE_APP_URL`, `RETE_CONSOLE_WEB_URL`(HTTPS)로 켠다. 없으면 `connection.list`의 destinations에서 빠지고 열기 시 `503 destination-unavailable`이다.
- 서버 권한 검사는 전부 서버에서 한다. 콘솔 API는 OIDC 관리자 세션(`role=admin`, `organization` 권한), 동일 Origin(`config.origin`), JSON, 세션·scope revision 헤더를 확인한다. 기기 API는 클라이언트 인증서 mTLS만 허용하고 Cookie/Origin/Authorization을 거부한다.
- 기기·정책·동의 범위는 `organization.id`, 기기 `id`, `generation`, `binding`, `site`, `groupId`, `editVersion`이다. 그룹·사이트·신원·generation 변경이나 정책 내용 변경은 기존 전달을 stale로 만든다.
- 정책이 지원하는 module은 `terminal`, `clipboard.text-image`뿐이고 action은 `deny`/`approval_required`/`allow`, mode는 `enforce`/`recommend`다. 정책 id는 전달 내 유일해야 하며 알 수 없는 키·값은 거부된다.

## 2. 리포터 실행·mTLS·보고 순번

- 실행 형태: `node report.mjs CONFIG --check`, `--once [--init]`, `--foreground`, `--watch-once`. `--watch-once`는 단독이며 POSIX 전용이다. `--foreground --host-stream` 또는 `--foreground --host-checks`는 macOS 주기 보고에서 기능 소스 없이만 쓴다.
- 설정 필수값: `endpoint`, `ca`, `cert`, `key`, `state`, `id`, `generation`. `endpoint`는 정확히 `https://127.0.0.1/api/management/reports`여야 한다. `ca`/`cert`/`key`/`state`는 절대 경로여야 한다.
- state 경로는 디렉터리로 끝나면 안 된다. state 디렉터리는 소유자 소유이고 group/world 쓰기 비트가 없어야 한다. `<state>.lock`은 소유자 소유의 빈 일반 파일(`0600`, 링크 1)이어야 하고 `-journal`/`-wal`/`-shm` 사이드카가 없어야 한다. 같은 state로 리포터를 중복 실행하지 않는다.
- mTLS: report 리스너는 127.0.0.1에만 바인딩되고 `requestCert`+`rejectUnauthorized`로 클라이언트 인증서를 요구한다. 서버 인증서는 `console.localhost`와 IP `127.0.0.1`을 포함해야 하며, `tls.deviceCa`는 CA 인증서여야 한다. 기기 지문은 제출된 인증서 DER의 SHA-256이다.
- state 파일의 순번은 `id`·`generation`·인증서 지문에 결합된다. 각 주기는 전송 전에 순번을 1 증가시켜 저장한다. 전송 수락 여부가 불명확해도 다음 주기는 새 순번을 쓴다.
- `--init`은 `--once`와 함께만 쓰며 순번을 0에서 다시 시작해 첫 저장값을 1로 만든다. 기존 등록/기기 상태와의 일치를 확인하지 않고 습관적으로 `--init` 하지 않는다. 순번 대조는 `--check`로 한다.
- 보고가 수락된 뒤에만 `consolePolicy` 교환이 실행된다. 이 교환은 pull 후 `received` 확인만 보내며, 적용(`applied`)이나 관찰값(observations)은 별도 receipt로 보고된다.
- 정책 교환만 실패하면 보고는 이미 수락되었을 수 있다. 로그 `보고는 수락되었으나 콘솔 정책 확인에 실패했습니다.`가 나오며, 단독 `--once`는 종료코드 1이고 `--watch-once`는 보고가 수락되었으면 종료코드 0이다. 주기 실행은 다음 주기에 다시 시도한다.
- `--check`는 보고를 새로 보내지 않고 준비 점검 결과 JSON을 출력한다. 실패 시 종료코드 1이다. 수락 불명확·취소 후에는 `--check`로 순번을 대조하고, `--once`를 무작정 재전송하지 않는다.

## 3. 정책 수신·확인·적용·관찰값

- 정책 endpoint는 같은 origin의 `/api/management/console/policy`이며 mTLS 본문이다. pull은 `{action:"pull", id, generation, sequence}`, receipt는 `{action:"receipt", id, generation, sequence, deliveryId, revision, outcome, observations}` 형식이다.
- 전달은 `deliveryId`(UUID), `revision`(1 이상 증가), `issuedAt`, `expiresAt`(발급 후 5분 이내), 정책 배열로 구성된다. 응답 크기는 64KiB 이하이고 정확한 키만 허용된다.
- `received`는 수신 확인(ack)일 뿐 적용 완료가 아니다. 서버의 pull 응답에 `receipt: null`이면 pending이므로 `received` receipt(observations 없음)를 보낸다. 응답에 `received`/`applied`/`rejected`가 이미 있으면 리포터는 중복 ack를 보내지 않는다.
- `applied`는 별도 기기 receipt이며, 정책별로 정확히 하나의 observation이 필요하다. observation은 `{id, version, local, effective}`이고 `id`/`version`은 해당 정책과 정확히 일치해야 한다. `local`은 `allow`/`deny`, `effective`는 `deny`/`approval_required`/`allow`이며 `local=deny`면 `effective`도 `deny`여야 한다.
- `rejected`는 observations가 비어 있어야 한다. 개수·id·version이 다르면 `409 observation-mismatch`다.
- pending이면서 전달이 아직 유효하면 pull은 같은 delivery/revision을 `receipt: null`로 다시 준다. `received` 이후에는 `received`, 종료 상태(`applied`/`rejected`) 이후에는 그 값을 준다.
- 정책 내용·scope·generation이 바뀌거나 전달 TTL(5분)이 지나면 다음 pull이 revision을 올려 새 delivery를 발급한다. 이전 delivery의 receipt는 `stale-delivery`, `stale-revision`, `stale-scope`, `delivery-expired`, `delivery-not-active`로 거절된다.
- binding `sequence`는 pull/receipt/동의 요청의 `sequence`와 같아야 한다. 요청 `sequence`가 binding의 `sequence`보다 낮으면 `stale-sequence`, 높으면 `sequence-mismatch`다. 순서가 다르면 receipt를 적용하지 말고 최신 binding 기준으로 다시 pull한다.
- `unverified` 상태의 기존 delivery는 재사용되지 않고 새 revision이 발급된다. 이 상태의 receipt는 `invalid-transition`이다.
- 상태 전이는 `pending→received→applied|rejected`다. `received`를 다시 보내거나 종료 상태 뒤에 receipt를 보내면 `duplicate-receipt`, `pending`에서 `received` 외 outcome을 보내면 `invalid-transition`이다.

## 4. 일회용 핸드오프·승인·기기 동의

- 요청은 관리자 OIDC 세션과 actor가 필요하며 `mode`(`desktop`/`terminal`)와 `client`(`app`/`web`)를 지정한다. 요청 TTL은 120초이고, 기기 scope·`generation`·신선한 텔레메트리·정책 일치·모드 권한이 맞아야 생성된다.
- 승인은 요청자와 다른 관리자 actor가 해야 한다. 자기 요청을 자가 승인하면 `403 forbidden`이고, 승인 철회는 승인자 본인만 할 수 있다. 요청자·승인자 모두 OIDC 관리자 세션이 필요하며, 승인 결정과 철회는 아래의 5분 fresh-MFA 조건도 필요하다.
- `connection.open`은 요청을 만든 원래 운영자와 같은 세션 revision에서만 가능하다(다른 actor나 세션 revision이면 `403`). `approved`, 기기 동의 `allowed`, 승인자 존재, 승인자≠운영자, 신선한 동의, 현재 정책·기기 자격을 모두 만족해야 한다. 한 번만 열리며 재시도는 `already-opened`다.
- 기기 동의는 mTLS `/api/management/console/consent`에서 기기 인증서·`id`·`generation`·`sequence`가 binding과 일치해야 한다. 기기는 `poll`로 요청을 받고 `allow`/`deny`/`revoke`를 보낸다.
- 동의 `allow` 조건: 정지 아님, 보고 있음, paired, 텔레메트리 관측 5분 이내이며 미래로 5분 이상 치우치지 않음, auth verified, 오류 없음, route direct/relay, 정책 존재·generation 일치, `applied_version == policy.version`, 모드 권한 충족.
- 정책 `requireOtp=true`이면 승인과 동의 순서가 제한된다. 승인이 먼저 완료되어 있어야 기기가 동의(`allow`)할 수 있고, 아니면 `409 approval-required`다. `requireOtp=false`이면 승인과 동의 순서는 무관하다. 두 경우 모두 승인과 동의가 모두 완료되어야 요청이 `approved`가 된다.
- 동의 시각은 열기 시 120초 이내여야 하며 scope·generation·정책 version이 일치해야 한다. 아니면 `consent-stale`이다. 동의 뒤 정책 version/권한이 바뀌면 `permissions-changed`로 철회된다.
- 기기 `deny`는 `rejected`/`host-denied`, 기기 `revoke`는 `revoked`/`host-revoked`로 끝낸다. 요청 만료는 `expired`, 열기 전 운영자 취소는 `cancelled`(열린 뒤 cancel은 `released`)다. 기기 정지·신원 변경·scope 변경·정책 불일치·세션 무효화 시 서버가 `revoked`로 정리한다.
- 승인 결정(`approval.decide`)과 승인 철회(`approval.revoke`)는 5분 이내 fresh-MFA(step-up, `stepUp.verified`)를 요구하며, 충족하지 못하면 `403 fresh-mfa-required`다. 기기 동의(`consent`)와 열기(`connection.open`) 경로는 이 코드에서 `stepUp.verified`를 검사하지 않는다. 기기 동의는 mTLS 기기 인증을, 열기는 운영자 세션을 전제하며, OIDC 관리자 인증/MFA 정책은 인증 계층이 판정한다. `webhook.test`도 별도로 5분 이내 fresh MFA를 요구하며 미충족 시 `403 fresh-mfa-required`다.
- 콘솔 승인 배지(`badges.approval`)는 조직 관리자에게만 제공되며, `approval.list`가 반환한 최대 100개의 대기 항목 중 `canDecide === true`인 항목 수만 센다. 자신의 요청(own), 요청자/승인자를 식별할 수 없는 항목(unidentified), 종료·이력 항목(history)은 제외된다. 배지 조회(`shell.read`)에는 fresh MFA(step-up)가 필요 없지만, 승인 결정(`approval.decide`)과 철회(`approval.revoke`)에는 5분 이내 fresh MFA가 필요하다. 승인 테이블이 없거나 이 배지를 지원하지 않으면 `badges.approval` 키를 생략하고, 지원되는 조회에서 실제 대기 항목이 0개이면 `0`으로 표시한다(누락과 유효한 0을 구분).
- 이 콘솔 승인 배지는 정책의 `approval_required`나 기기 동의(`consent`)와 별개다. `approval_required`는 정책 적용 결과이고 기기 동의는 mTLS 기기와의 핸드오프 동의 상태이며, 승인 배지는 관리자가 결정할 수 있는(`canDecide === true`) 대기 승인 요청 수만 나타낸다.
- 열기는 서버에서 셸을 실행하지 않는다. 클라이언트용 목적지 URL(`origin` 필드)만 반환하고 `opened_at`을 기록한다. 원격 세션 시작 성공이나 실시간 셸 유지를 보장하지 않으므로 UI/보고에서 "실시간 연결됨"으로 단정하지 않는다.
- `release`는 열린 승인 요청에만 가능하며 `released`로 기록한다. 열기 전에는 `cancel`한다. 두 경우 모두 감사 이벤트를 남기고, 철회 상태는 재열기로 되돌리지 않는다.

## 5. 웹훅 allowlist·전달·목록·재요청

- 서버 전용 allowlist 환경변수는 `RETE_CONSOLE_WEBHOOKS_JSON`이며 JSON 배열(1~50개)이다. 각 원소의 키는 `id`, `label`, `url`, 선택 `secret`이다. 예: `[{"id":"<id>","label":"<label>","url":"<https-url>","secret":"<optional>"}]`. 실제 URL·비밀값은 문서/로그에 남기지 않는다.
- `id`는 `[A-Za-z0-9_-]{1,64}`, `label`은 trim 후 1~128자, `url`은 HTTPS만 가능하고 userinfo·쿼리·프래그먼트·역슬래시·공백/제어문자 금지(2048자 이하), `secret`은 선택이며 1024자 이하 제어문자 금지다. 항목 하나라도 잘못되거나 id가 중복되면 전체가 미설정으로 취급된다.
- URL·secret은 서버에만 있고 API에는 id·label·마스킹 host만 나온다. secret이 있으면 원문 본문의 HMAC-SHA256을 기본 헤더 `x-webhook-signature: sha256=<hex>`로 보낸다. 없으면 서명 헤더가 없다.
- 이벤트: `connection.requested`, `connection.approved`, `connection.revoked`, `policy.publish`, `policy.rollback`, `access.set`, `jobs.start`, `jobs.cancel`. endpoint는 이벤트 구독을 저장해야 활성화된다.
- 저장·삭제는 `version` 낙관적 동시성으로 `409 stale-version`을 낼 수 있다. 목적지 env가 바뀌면 version이 오르고 변경 전 queued는 `destination-changed`로 실패한다. 비활성화는 `endpoint-disabled`, 구독 해제는 `unsubscribed`, 삭제는 `endpoint-deleted`로 대기 건을 실패시킨다.
- outbox는 조직당 pending 최대 200건이다. 완료(`sent`/`failed`) 기록은 최근 200건만 유지되고 목록은 최근 50건이다. pending이 가득 차면 일반 enqueue는 `failed`/`queue-full` receipt를 남기고, test 요청은 `409 queue-full`이다.
- 전달은 HTTP POST 1회 시도다. claim 시 `queued→delivering`, lease는 60초다. 2xx이고 본문 소비·정산에 성공하면 `sent`, 3xx는 `redirect`, 그 밖의 HTTP/TLS/DNS/timeout/큰 응답/잘못된 응답은 `failed`다.
- 정산 실패 시에도 HTTP 요청과 claim을 다시 하지 않는다. 정산은 최초 시도를 포함해 총 3회까지 새 트랜잭션으로 시도하며, 모두 실패하면 `settle_failed` 경고를 남긴다. lease가 끝났거나 프로세스 종료·정산 실패로 남은 `delivering`은 다음 claim(또는 만료된 lease를 본 정산)에서 `failed`/`claim-expired`가 된다. 수신처가 이미 받았는지 알 수 없다. exactly-once가 아니며 리시버는 delivery id/auditId로 중복을 제거해야 한다.
- 실패·수락 불명확 건을 자동 재전송하지 않는다. 이 코드에는 임의 실패 delivery를 수동 재전송하는 API도 없다. `webhook.list`는 상태·코드·사유와 `destinationChanged`를 보여줄 뿐이다.
- `webhook.test`는 관리자 + 5분 이내 fresh MFA(`verified`, `expiresAt`이 now 초과·now+5분 이하), `confirmed:true`, UUIDv4 `requestId`가 필요하다. 대기열에 넣기만 하며 즉시 발송을 보장하지 않는다.
- `webhook.test` 재요청의 멱등성은 같은 actor·`requestId`에 대해 24시간 이내 요청 표시(`console_webhook_test_requests`)와 해당 delivery 행이 모두 보관되어 있을 때만 성립한다. fresh MFA와 현재 version을 충족하고 endpoint/destination hash/event/version이 같으면 새 발송 없이 기존 delivery를 반환한다. 값이 다르면 `request-mismatch`, 값이 같아도 요청 표시가 24시간을 넘으면 `request-expired`다. 요청 표시는 남아 있지만 완료(`sent`/`failed`) 기록 200건 보관 정리로 delivery가 사라졌으면 `request-retired`이고, 반대로 요청 표시만 24시간 뒤 정리되고 delivery가 남아 있으면 역시 `request-retired`다. 둘 다 없을 때만 새 test로 접수한다.
- env를 지우거나 URL/secret을 바꾼 채 재시작하면 대기 delivery가 `destination-changed`로 실패할 수 있다. 재시작 전 env를 보존하고, 종료 시 in-flight 정산은 최초 시도를 포함해 총 3회 시도 후 실패할 수 있으며 HTTP 요청은 다시 보내지 않음을 전제로 한다.

## 6. 로컬 제한 테스트와 실제 배포 준비

- 로컬 테스트는 loopback과 엄격한 경로 검증에 묶여 있다. reporter는 `https://127.0.0.1/api/management/reports`만 허용하고 report 리스너도 127.0.0.1에만 바인딩된다. 원격 배치에서 이 조건을 어떻게 제공할지는 별도 운영 설계·검증이 필요하며, 이 코드가 자동으로 보장하지 않는다.
- 로컬에서도 사설 CA 체인, `console.localhost`+`127.0.0.1` 서버 인증서, CA:TRUE 기기 CA, 기기별 클라이언트 인증서, 정확한 지문·`id`·`generation`·`sequence` binding, state 권한과 단일 락이 모두 필요하다. `config.db`가 `:memory:`면 재시작 시 콘솔 원장이 사라진다.
- 실제 배포 전 확인: 영속 DB와 `.console.sqlite` 백업/복구 절차, OIDC 관리자 2인 승인 체계와 세션 만료·철회, 기기 mTLS 인증서 회전·신뢰 저장소, 방화벽/호스트 헤더·Origin 일치, `RETE_CONSOLE_APP_URL`/`RETE_CONSOLE_WEB_URL` HTTPS 목적지, 웹훅 allowlist 유효성·수신처 중복 처리, 서버 시계.
- 정책 배포는 `consolePolicy:true` 설정·실제 보고 수락·정책 pull/ack 확인·기기 applied/관찰값 확인을 각각 관찰한 뒤에만 완료로 표기한다. 로컬 성공만으로 운영 릴리스 성공을 주장하지 않는다.

## 7. 진단

- 리포터: `--check`의 JSON/종료코드, state 파일·락 상태, `보고는 수락되었으나 콘솔 정책 확인에 실패했습니다.`, 수락 불명확·취소 로그(`--check`로 순번 대조)를 본다. 주기 실행은 다음 주기에 새 순번으로 재시도한다.
- 정책/동의: 409 코드 `stale-delivery`, `stale-revision`, `stale-scope`, `delivery-expired`, `delivery-not-active`, `invalid-transition`, `duplicate-receipt`, `observation-mismatch`, `stale-sequence`, `sequence-mismatch`, `not-paired`, `stale-telemetry`, `auth-required`, `device-unavailable`, `policy-mismatch`, `permission-required`, `approval-required`, `consent-stale`, `revoked`, `expired`. `stale-*`/`delivery-expired`는 최신 pull 후 재보고한다.
- 웹훅: `webhook.list`의 최근 상태·`reason`(`claim-expired`, `destination-changed`, `endpoint-disabled`, `endpoint-deleted`, `unsubscribed`, `queue-full`, `http-error`, `timeout`, `tls-error`, `redirect`, `response-too-large` 등)을 본다. 서버 경고 `RETE_WEBHOOK_DELIVERY_ERROR`는 전달 루프의 허용된 상수 category(`claim_failed`, `handlers_unavailable`, `loop_error`, `settle_failed`)만 그대로 쓰고 그 밖의 값은 `unknown`으로 바꿔 60초당 1회만 내며 URL·secret을 포함하지 않는다. 실패·불명 건은 자동 재전송되지 않으므로 수신처 로그와 delivery id를 대조한다.
- 연결: 관리자는 대기 승인 목록을, 원래 운영자는 같은 세션에서 `connection.status`의 state/opened를 확인한다. 상태 전이와 거절은 콘솔 감사(`console_audit` 테이블; `connection.requested/approved/rejected/consent.*/revoked/expired/cancelled/released/opened`, `device-policy.*`, `webhook.*`, `console.denied`)로 추적한다.

## 8. 백업·롤백·철회 감사 보존

- 콘솔 원장은 `${config.db}.console.sqlite`이고, 기기·조직 원장은 `${config.db}`다. 백업은 서버를 정상 종료한 상태에서 두 DB를 함께 받고, 리포터 state·인증서·리포터/서버 설정·`RETE_CONSOLE_WEBHOOKS_JSON`·목적지 env도 비밀값을 보호해 보관한다.
- 롤백은 서버를 먼저 정상 종료하고 코드/설정만 되돌리는 것을 우선한다. `.console.sqlite`의 감사·연결·정책 receipt/event·웹훅 delivery 테이블을 삭제·초기화하지 않는다.
- DB 백업 시점으로 되돌려야 하면 백업 이후의 철회·해지 감사와 요청 상태를 먼저 보존해 병합한다. 해지된 요청이 롤백으로 다시 활성화되지 않도록 하고, `console_audit`와 `connection.revoked`/`consent.revoked`/`approval-revoked` 기록을 롤백 후에도 확인한다.
- 게이트웨이는 철회 같은 terminal 전이에서 오류가 나도 커밋한다. 롤백 점검에서 이 감사 행이 남아 있는지 확인한다. 재시작 후 `delivering`은 lease 만료 시 `claim-expired`로 실패할 수 있고 자동 재전송되지 않는다.
- 웹훅 env를 바꾸거나 제거한 롤백은 대기 건을 `destination-changed`로 실패시킬 수 있으므로, 대기 건이 있으면 기존 allowlist를 유지할지 먼저 결정한다.
