# 관리 UI 로컬 통합 운영 가이드

로컬 환경에서 선택적으로 켜는 통합 기능의 운영 계약입니다. 모든 통합은 선택 사항이며 기본은 비활성입니다. 통합별로 환경 변수·저장소·인증이 분리되며, 하나를 끄거나 설정하지 않아도 다른 통합은 계속 동작합니다. 이 문서는 제품 배포(shipping) 상태를 주장하지 않습니다. 앱 2개와 포털 4개의 표면 구분은 [제품 표면](../../docs/product-surfaces.md)을 따른다.

## 환경 변수 요약

| 변수 | 적용 범위 | 기본값 | 요구 사항·동작 |
| --- | --- | --- | --- |
| `RETE_MANAGEMENT_ORGANIZATION_WORKSPACE=1` | 관리 UI 빌드 | 꺼짐 | 조직 워크스페이스 표시를 빌드 시 선택적으로 켜는 플래그입니다. |
| `RETE_MANAGEMENT_RECOVERY=1` | 관리 UI 빌드 | 꺼짐 | 복구(recovery) 표시를 빌드 시 선택적으로 켜는 플래그입니다. |
| `RETE_SUPPORT_SITE` | 지원 포털·직원 티켓 | 없음 | 사이트 ID이며 직원 세션 스코프의 허용 사이트와 일치해야 합니다. |
| `RETE_SUPPORT_PUBLIC_DIR` | 지원 포털 | 없음 | Vite로 빌드한 지원 포털 산출물 디렉터리의 절대 경로입니다. |
| `RETE_SUPPORT_QUALITY_FILE` | 지원 품질 텔레메트리 | 없음 | 신뢰된 모니터가 원자적으로 교체하는 JSON 스냅샷 경로이며 공개 디렉터리 밖에 있습니다. |
| `RETE_ROOM_SITE` | 룸 | 없음 | 룸 보드 전용이며 룸 전체 기능은 아닙니다. |
| `RETE_TEAM_DIRECTORY=1` | 팀 디렉터리 | 꺼짐 | `1`일 때만 팀 디렉터리가 켜집니다. |
| `RETE_MOBILE_REPORTS=1` | 모바일 보고 | 꺼짐 | `1`일 때만 켜지며 이 서버 가이드는 모바일 수집기를 제공하지 않습니다. |
| `RETE_INCIDENT_DB` | 사고(incident) | 없음 | 운영자가 준비한 사고 저장소를 설정하며 샘플 데이터는 없습니다. |
| `RETE_SOFTWARE_POLICY` | 소프트웨어 라이브 | 없음 | 조직 정책 JSON 파일 경로이며 이 서버 가이드는 소프트웨어 수집기를 제공하지 않습니다. |
| `RETE_WEB_ORG_ACCOUNTS` | 웹 조직 계정 | 없음 | 관리자가 유지하는 계정 JSON 파일 경로이며 미설정 시에만 꺼지고 명시적 빈 값은 시작을 거부합니다. |
| `RETE_WEB_PRIVATE_ORIGIN` | 웹 조직 계정 | 없음 | 직접 HTTPS 오리진이며 계정 파일 사용 시 필수입니다. |
| `RETE_WEB_PASSWORD` | 웹 조직 계정 | 없음 | 비어 있지 않은 값이며 계정 파일 사용 시 필수입니다. |

## 1. 관리 UI 빌드 표시

`RETE_MANAGEMENT_ORGANIZATION_WORKSPACE=1`과 `RETE_MANAGEMENT_RECOVERY=1`은 관리 UI를 빌드할 때에만 선택적으로 켜는 플래그입니다. 값을 지정하지 않거나 `1`이 아니면 해당 표시는 꺼집니다. 런타임 서비스나 저장소는 만들지 않습니다.

## 2. 지원 포털

- `RETE_SUPPORT_SITE`는 지원 포털과 직원 티켓 라우트가 사용하는 사이트 ID입니다. 직원 세션 스코프의 허용 사이트 목록에 이 값이 있어야 합니다.
- `RETE_SUPPORT_PUBLIC_DIR`은 Vite로 빌드한 지원 포털 산출물이 있는 **절대 경로**입니다. 이 디렉터리를 공개 정적 자산으로 제공하며, 공개 GET 경로는 `/support`, `/support/*`, `/customer`, `/customer/*`, `/support-assets/*`, `/downloads/*`, `/support-icon.svg`, `/icon.svg`입니다.
- 포털 라우트가 켜져 있으면 `GET /api/support/capabilities`는 `{"enabled":true}`를 반환합니다. 공개 티켓 생성 `POST /api/support/ticket`은 설정된 오리진과 일치하는 `Origin`을 요구하며, 원격 주소별 분당 60회로 제한됩니다.
- 지원 티켓은 SQLite `<config.db>.tickets.sqlite`에 저장되며 수명은 24시간입니다. 초대(invite)는 6자리 숫자로 10분간 1회용이고, 코드는 8자리 숫자로 5분간 유효합니다. 인계(handoff) 시 동의(consent)와 코드는 지워집니다.
- 지원 포털을 끄려면 `RETE_SUPPORT_SITE`/`RETE_SUPPORT_PUBLIC_DIR` 설정을 제거합니다.

### 서명된 고객 포털 다운로드

- 고객 빌드는 `client` 디렉터리에서 `VITE_RETE_PORTALS=1 npm run build`로 수행하며, 실제 고객 산출물은 `dist/downloads`에 둡니다. 빌드만으로 배포되지는 않습니다.
- `client/scripts/sign-customer-release.mjs`는 Node 26에서 `node sign-customer-release.mjs <artifact> <platform> <arch> <channel> <version> <keyId> <public-key.pem>`으로 실행합니다. 신뢰된 서명 환경의 표준 입력으로 Ed25519 PKCS8 개인 키를 받아 카탈로그를 표준 출력으로 내보냅니다. 키를 저장·생성하지 않으며 실제 키 자료나 키 생성 명령은 포함하지 않습니다.
- `RETE_CUSTOMER_RELEASE_KEY_FILE`은 `dist` 밖에 있는 PEM 공개 키 파일의 **절대 경로**입니다. `client`에서 실행하는 `node scripts/publish-customer-catalog.ts dist <catalog.json>`과 카탈로그를 제공하는 관리 서버 **모두** 이 변수를 사용하며, 키가 없거나 서명 검증에 실패하면 게시와 서빙은 실패-닫힘(fail closed)입니다.
- 서명 없는 레거시 `downloads.json`은 지원하지 않습니다. 서명된 메타데이터는 지원 페이지 HTML에 포함되므로 페이지와 `dist/downloads` 산출물을 항상 함께 재배포합니다.
- 아티팩트 URL은 동일 출처의 정규 경로 `/downloads/<파일명>`만 허용합니다(절대 URL, 점 세그먼트, 중첩 경로 불가). `role`이 `customer`이고 파일명·확장자·플랫폼·아키텍처·채널·버전·SHA-256·서명이 모두 일치하는 항목만 제공합니다.
- macOS 빌드는 `client`에서 `bash scripts/build-customer-macos.sh <origin> <version> <out.pkg>`를 실행하며, `/customer/`를 여는 고정 HTTPS 오리진용 WebKit 앱을 ad hoc 서명한 고객용 `.pkg`로 만듭니다. HTTP는 로컬 루프백 테스트에만 허용합니다. 프로덕션 Developer ID 서명, 공증(notarization), 자동 배포는 포함하지 않습니다.
- **메타데이터 서명과 OS 서명은 별개입니다.** 카탈로그의 Ed25519 서명은 다운로드 메타데이터의 무결성만 보증하고, `.pkg`의 ad hoc 서명은 macOS 로컬 실행용이며 Developer ID 서명이나 공증을 뜻하지 않습니다. 이 계약은 제품 출시(shipping)나 실제 배포 완료를 주장하지 않습니다.

## 3. 지원 품질 텔레메트리 (`RETE_SUPPORT_QUALITY_FILE`)

활성 상태의 소유된 지원 티켓에 대한 실제 관리자용 읽기 전용 어댑터입니다. 측정값을 임의로 만들지 않으며, **외부 생산자(신뢰된 모니터)가 필수**입니다.

### 스냅샷 파일

- `RETE_SUPPORT_QUALITY_FILE`은 공개 디렉터리 **밖**의 파일을 가리키며, 신뢰된 모니터가 원자적으로 교체하는 크기 제한 JSON 배열이어야 합니다. 서버는 이 파일을 읽기만 합니다.
- 배열의 각 항목은 `{ ticketId, version, ownerId, site, sessionId, observedAt, codec, rttMs, lossPermille, fps, width, height, target: { codec, fps } | null }`입니다.
  - `observedAt`는 epoch 밀리초입니다.
  - 관측값 `codec`은 `av1 | h265 | h264 | av1High | riv` 중 하나입니다.
  - 스냅샷 항목에는 행위자 자격 증명이 포함되지 않습니다.
- 정확한 `ticketId`·`version`·`ownerId`가 현재 활성 티켓과 일치해야 하며, 이로써 인계나 종료 이후의 오래된 샘플을 차단합니다.
- `observedAt`이 현재 시각 기준 15,000ms 미만으로 오래된 경우에만(< 15000ms) 유효하며, 그 이상이면 만료입니다.
- 대상과 관측은 **엄격히 별개**입니다. `target`은 티켓이 요구하는 대상이고, 나머지 측정 필드는 관측된 스트림 값이며 서로 대체하지 않습니다.

### 조회 계약

조회는 `POST /api/management/support-tickets`에 본문 `{ "action": "quality", "id": "<ticketId>", "version": <version> }`으로 요청합니다.

- 기존 OIDC 직원 세션을 사용하며, `x-rete-scope-revision` 헤더가 세션의 스코프 리비전과 일치해야 합니다. 또한 `clients` 권한, 사이트 스코프에 현재 사이트 포함, 설정된 오리진과 정확히 일치하는 `Origin`, `Content-Type: application/json`, 본문 최대 4096바이트를 요구합니다. 본문을 읽기 전후로 직원 신원을 다시 확인하며, 신원이 바뀌었으면 403입니다.
- 응답은 다음과 같습니다.
  - 미설정·사용 불가·만료(신선도 위반)이면 `{"sample":null}`을 반환합니다.
  - 그 밖에는 현재 활성 티켓의 소유자에게만 `{ "sample": { sessionId, observedAt, codec, rttMs, lossPermille, fps, width, height, target } }`를 반환합니다. 응답 샘플에는 `ticketId`·`version`·`ownerId`·`site`가 포함되지 않습니다.
- 오류 응답은 짧은 오류 코드만 포함하며 배정(assignment) 세부정보를 노출하지 않습니다.
- `RETE_SUPPORT_QUALITY_FILE`을 설정하지 않으면 조회는 `{"sample":null}`을 반환합니다.

### 게시 CLI (신뢰된 단일 실행 모니터)

- 신뢰된 모니터는 `integration/management/publish-ticket-quality.mjs`를 한 번 실행해 스냅샷 하나를 게시합니다. 실제 실행 예: `node integration/management/publish-ticket-quality.mjs <절대_경로_기존_티켓_DB> <사이트> <소유자_ID>` (`integration/management` 디렉터리에서 실행할 때는 `node publish-ticket-quality.mjs <절대_경로_기존_티켓_DB> <사이트> <소유자_ID>`).
- 표준 입력(UTF-8)으로 완전한 관측 항목의 JSON 배열을 전달하며 인증 토큰은 전달하지 않습니다. 각 항목은 위 스냅샷 항목과 같은 필드를 모두 갖춘 실제 관측이어야 하고, CLI는 측정값을 계산하거나 합성하지 않습니다.
- 표준 입력은 1 MiB(1,048,576바이트) 이하로 엄격히 제한됩니다. 빈 입력, 잘못된 JSON, 배열이 아닌 JSON은 거부되며, 이때 CLI는 `[]`을 게시해 스냅샷을 비우고 0이 아닌 종료 상태로 끝납니다. 명시적인 `[]` 입력은 정상적인 세션 종료이며 스냅샷을 비우고 성공(0)으로 끝납니다.
- 스냅샷 경로는 `RETE_SUPPORT_QUALITY_FILE`에서 읽습니다. 절대 경로여야 하고, 티켓 DB와 SQLite 사이드카(`-wal`, `-shm`, `-journal`)와 다른 경로여야 합니다.
- DB를 열기 전에 경로를 검증합니다. DB는 심볼릭 링크가 아닌 기존 일반 파일이어야 합니다. 이미 존재하는 사이드카와 출력 파일도 심볼릭 링크가 아닌 일반 파일이어야 합니다. 출력 파일의 부모 디렉터리는 심볼릭 링크가 아닌 기존 디렉터리이면서 현재 사용자 소유의 비공개 디렉터리(그룹·기타 권한 비트 없음)여야 합니다. DB·사이드카·출력 파일·출력 디렉터리의 소유자가 현재 사용자와 다르거나, 파일이 그룹·기타 사용자에게 쓰기 가능하거나, 출력 파일이 하드 링크이거나 DB·사이드카와 같은 inode이면 거부합니다. 출력 경로는 이 스냅샷 전용으로만 씁니다.
- CLI는 `openTicketStore({ filename, site })`로 저장소를 연 뒤 `createTicketQualityPublisher(store, actor, now)`가 반환하는 게시자의 동기 `publish(entries)`를 호출하고 `finally`에서 저장소를 닫습니다. `site`와 `owner-id`는 비어 있지 않아야 합니다. 게시자는 `RETE_SUPPORT_QUALITY_FILE` 스냅샷을 교체하며, 유효하지 않은 항목이면 `false`를 반환하고 스냅샷을 비웁니다.
- 성공 시 표준 출력에 짧은 성공 표시만, 실패 시에는 일반적인 오류 코드만 표준 오류에 기록하며 입력 내용·ID·경로 같은 호출자 데이터는 기록하지 않습니다. 실패 시 종료 상태는 0이 아닙니다.
- 전제와 한계:
  - **스냅샷당 작성자 하나**: 같은 스냅샷 파일에는 신뢰된 작성자가 한 번에 하나만 실행한다고 가정합니다. CLI는 단일 실행이며 여러 작성자 사이의 잠금이나 조정을 제공하지 않습니다.
  - **행위자 범위 전체 교체**: 각 게시는 해당 `site`·`owner-id` 행위자 범위의 스냅샷 전체를 교체합니다. 입력 배열은 그 시점의 전체 관측 집합이어야 하며 병합이 아니므로, 배열에 없는 항목은 사라집니다.
  - **단일 행위자 한계**: 한 실행은 한 행위자의 관측만 게시합니다. 하나의 스냅샷 파일은 사실상 하나의 행위자 범위 전용이며, 다른 행위자가 같은 파일에 게시하면 마지막 게시가 이전 행위자의 관측까지 포함해 스냅샷 전체를 대체합니다.
  - 서버 엔드포인트를 새로 추가하지 않으며, CLI는 기존 조회가 읽는 같은 스냅샷 파일만 게시합니다.

## 4. 룸·팀·모바일·사고

- `RETE_ROOM_SITE`는 룸 **보드 전용**입니다. 공유 보드 제어만 해당하며, 협업 룸은 1시간 동안만 유지되는 임시(ephemeral) 상태이고 게스트 초대는 5분 동안 유효한 1회용입니다. 룸 전체 기능을 제공한다고 간주하지 않습니다.
- `RETE_TEAM_DIRECTORY=1`은 팀 디렉터리를 선택적으로 켜는 플래그입니다. 변수를 제거하거나 `1`이 아니게 두면 꺼집니다. 디렉터리 톰스톤은 7일간 유지되며 접근 권한을 복원하지 않습니다.
- `RETE_MOBILE_REPORTS=1`은 모바일 보고를 선택적으로 켜는 플래그입니다. **이 서버 가이드는 모바일 수집기를 제공하지 않으며**, 운영자가 준비한 실제 보고가 있어야 합니다. 샘플 측정값을 만들지 않습니다.
- `RETE_INCIDENT_DB`는 운영자가 준비한 사고 저장소만 사용합니다. 저장소 경로·내용은 운영자 책임이며 더미 데이터는 포함되지 않습니다.

## 5. 소프트웨어 라이브 (`RETE_SOFTWARE_POLICY`)

- `RETE_SOFTWARE_POLICY`는 조직 정책 JSON 파일의 경로입니다. 스키마는 `{ organizationId, consentRevision, devices: [{ id, generation }], products: [{ productId, approvedVersions: [...] }] }`이며, 장치 최대 4096개, 제품 최대 64개, 제품당 승인 버전 최대 64개입니다.
- 정책 파일은 요청 시마다 읽습니다. 없거나 읽을 수 없으면 404 `software-policy-unavailable`, 형식이 잘못되었으면 `software-policy-invalid`, 조직 ID가 다르면 `software-policy-organization-mismatch`입니다.
- 보고 샘플은 SQLite 테이블 `software_live_samples`에 `(binding, consent_revision)` 키로 저장됩니다. `consentRevision`이 정책과 다르면 409 `software-consent-mismatch`이며, 같은 장치·세대의 보고는 `sequence`가 증가하고 `observedAt`이 감소하지 않아야 합니다.
- 라이브 조회는 관리자(`admin`)만 가능하며 허용 사이트 스코프로 제한됩니다. 상태는 `reported`, `stale`(24시간 초과), `unreported`, `suspended` 중 하나이고, 제품 패치 상태는 `approved`, `update-required`, `unknown`입니다.
- **이 서버 가이드는 소프트웨어 수집기를 제공하지 않습니다.** 등록된 장치의 실제 보고가 있어야 하며, 서버가 측정값을 대신 생성하지 않습니다.
- 통합을 끄려면 `RETE_SOFTWARE_POLICY`를 제거합니다(이 경우 정책 조회는 404 `software-policy-unavailable`).

## 6. 웹 조직 계정 (`RETE_WEB_ORG_ACCOUNTS`)

`RETE_WEB_ORG_ACCOUNTS`를 설정하면 비어 있지 않은 계정 파일 경로여야 하며, 명시적으로 빈 값이면 시작이 거부됩니다. 이 변수를 설정하지 않은 경우에만 통합이 꺼지며(유일한 해제 방법), 개인 모드가 영향을 받지 않고 나머지 두 변수도 요구되지 않습니다.

- 필수 동반 설정은 `RETE_WEB_PRIVATE_ORIGIN`(비어 있지 않고 `0`/`false`/`off`가 아닌 직접 HTTPS 오리진, TLS 연결 필수)과 비어 있지 않은 `RETE_WEB_PASSWORD`입니다.
- 계정 파일은 관리자가 유지하는 심볼릭 링크가 아닌 일반 JSON 파일이며, 공개 `RETE_WEB_ROOT` 밖에 위치하고 Unix에서 사용자 전용 권한이어야 합니다. 파일은 최대 256 KiB이고 계정은 최대 1024개이며, 시작 시 한 번 로드합니다. 각 항목은 `{ id, label, tokenSha256 }`이고 `id`는 128 UTF-8 바이트 이하이면서 제어 문자를 포함할 수 없고 고유해야 합니다. `label`은 256 UTF-8 바이트 이하이고, `tokenSha256`은 토큰의 SHA-256을 나타내는 64자리 16진수이며 고유해야 합니다. 파일에는 평문 토큰을 저장하지 않습니다.
- 액세스 토큰과 비밀번호는 운영자가 실제 값으로 준비합니다. **더미 액세스 토큰이나 자격 증명은 포함되지 않습니다.** 로그인 토큰은 비어 있지 않은 ASCII 256바이트 이하이며 공백·제어 문자를 포함할 수 없습니다.
- 엔드포인트는 `GET /organization/session`, `POST /organization/login`(본문 `{ id, token }`), `POST /organization/logout`(본문 `{}`)입니다. 모든 요청은 TLS와 일치하는 `Host`/`Origin`을 요구하며, POST는 `Origin`이 필수이고 TLS에서는 `https://<host>`와 같아야 합니다.
- 세션은 `__Host-rete_org_session` 쿠키(`Path=/; HttpOnly; Secure; SameSite=Strict`)를 사용하며 수명은 8시간입니다. 세션은 프로세스 메모리에만 있어 재시작 시 사라집니다. 같은 계정의 새 로그인은 이전 세션을 모두 폐기하고 브라우저의 기존 세션도 교체하며, 로그아웃과 만료도 세션을 폐기합니다. 응답에는 `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`가 붙습니다.
- 통합을 끄는 유일한 방법은 `RETE_WEB_ORG_ACCOUNTS`를 제거하는 것입니다. 명시적으로 빈 값으로 설정하면 시작이 거부됩니다.

## 7. 서비스별 분리와 해제

- 각 통합은 자체 환경 변수, 자체 저장소(지원 포털 정적 파일, 지원 티켓 SQLite `<config.db>.tickets.sqlite`, 품질 JSON 스냅샷, `software_live_samples` SQLite 테이블, 조직 계정 파일과 메모리 세션, 사고 저장소)를 사용합니다. 한 통합의 자격 증명이나 파일을 다른 통합과 공유하지 않습니다.
- 해제는 해당 환경 변수를 제거하거나 비우는 방식이지만, `RETE_WEB_ORG_ACCOUNTS`는 변수를 제거해야 합니다. 명시적 빈 값은 시작을 거부합니다. 다른 통합의 동작과 저장 데이터에는 영향을 주지 않습니다.
- 품질 스냅샷은 15,000ms, 소프트웨어 상태는 24시간, 조직 계정 세션은 8시간의 만료 규칙을 각각 독립적으로 적용합니다.
- 이 문서의 어떤 내용도 실제 배포나 출시 완료를 의미하지 않습니다.
