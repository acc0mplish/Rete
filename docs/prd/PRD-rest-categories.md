# PRD 나머지 범주 (단계 게이트에서 작성)

- 정본 상태: PRD-modularization.md(Draft 2.0, 2026-12-22 분리)는 유실로 처리한다(2026-12-23). 이 저장소의 PRD-1·2·3이 정본이며, 이 문서는 그 나머지 범주를 담는다.
- 2026-12-23 재작성 절: 본문(PRD-1·2·3)이 의존하는 유실 내용만 부록 E·F, 18장, 20장에 새로 적는다. 이 절들은 원본에 있었다고 주장하지 않는다. 나머지 장은 해당 단계에서 작성한다.
- 게이트 결정 G1~G8 유지. 개명은 2026-12-27 리브랜딩 게이트에서 Rete로 일괄 수행했다(사용자 지시 `개명 rrgo`; 상표·스토어 확인은 사용자 지시로 유예). 게이트 전 식별자는 airhand-*였고, 동결 wire·persisted 식별자와 D1 legacy 앱 식별자는 예외로 유지한다.

## 큰 범주

- 12장 제품·패키징 (UI/UX 규칙, 빌드 프로필과 패키징): 해당 단계에서 작성.
- 13장 빌드·CI: 해당 단계에서 작성. M0 CI 게이트 항목은 M0-19가 소유한다.
- 14장 초기 모듈 카탈로그: 해당 단계에서 작성. 모듈 목록과 kind·roles·platforms는 PRD-1 7장 61종 표가 원본이다.
- 17장 테스트 전략: 해당 단계에서 작성. M0 테스트 항목은 각 M0 이슈의 수용 기준이 원본이다.
- 19장 수용 기준: 해당 단계에서 작성.
- 부록 A (사유 코드 표시), 부록 B (판정 예시): 해당 단계에서 작성.
- 부록 H: PRD-1 부록 H로 이관·동결됐으며 이 문서에 없다.

## 부록 E. 개명 교체 표 (2026-12-23 재작성)

개명 게이트(0장 1항)에서 교체할 식별자다. 2026-12-23에 저장소 코드를 검색해 작성했고, 2026-12-26 사용자 수락으로 기존 미결 행의 값을 확정했다. 선택·근거·영향·소유자는 `docs/prd/M2-decision-record.md`에 기록한다. **2026-12-27 사용자 지시(`개명 rrgo`)로 rename gate를 집행했다.** 상표·스토어 확인은 사용자가 아직 확인하지 않아 사용자 지시로 유예(deferral/waiver)했으며 법적 clearance를 뜻하지 않는다(집행 결과·증거는 `docs/prd/M2-06-rename-gate-report.md`). 이 표의 `현재 식별자` 열은 2026-12-23 게이트 전 기준선이며, 집행 후 legacy 예외는 교체 방식 열에 표시한다. wire 문자열은 교체하지 않는다.

| 대상 | 현재 식별자 (2026-12-23 확인 위치) | 개명 후 값 | 교체 방식 |
|---|---|---|---|
| 제품명 | `Airhand` (client/src-tauri/tauri.conf.json productName), UI 문구 `Airhand` (client/src/locales/en.ts, zh.ts) | `Rete` | 2026-12-27 집행 완료: 표시 이름·UI en·ko 문구를 일괄 치환. 앱 표시 이름도 Rete. zh 리소스는 #39·문자열 가드 기준선 때문에 이번 개명에서는 보존(역사·허용 목록) |
| 앱 식별자 | Tauri `app.airhand.client` (client/src-tauri/tauri.conf.json), Android `app.airhand.android` (android/app/build.gradle.kts namespace·applicationId), iOS 식별자 `airhand.ios`·`airhand_ios` | `app.airhand.*`, App Group `group.app.airhand.ios`, URL scheme `airhand`, `data_path` `airhand` 유지(M2까지; 표시 이름·내부 코드 이름만 Rete) | 결정 A(2026-12-26, `docs/prd/M2-decision-record.md` D1): M2 동안 기존 번들·앱 ID·App Group·URL scheme·저장 컨테이너 유지, 패키지 신원 이주 없음. 2026-12-27 집행 후에도 D1 legacy로 유지 |
| Rust 패키지·라이브러리 | `airhand`·`airhand_lib` (client/src-tauri), `airhand-proto`, `airhand-link`, `airhand-server`, `airhand-web`, `airhand-mobile`, `airhand-android`·`airhand_android` (android/native), `airhand-ios`·`airhand_ios` (ios/native) | `rete`·`rete_lib`, `rete-proto`, `rete-link`, `rete-server`, `rete-web`, `rete-mobile`, `rete-android`·`rete_android`, `rete-ios`·`rete_ios`, `rete-module`, `rete-audit`, `rete-approval`, `rete-entitlement` | 2026-12-27 집행 완료: Cargo.toml·경로·use·바이너리(`rete-server`, `rete-entitlement-tool`, `rete-audit-migrate` 등) 일괄 치환. 역사 문서의 `airhand-*` 경로는 허용 목록 |
| 서버 DB 파일 | `airhand.db` (server/src/codes.rs:480, server/src/main.rs:140) | `rete.db` 기본값(기존 `airhand.db`는 일회성 이주 후 아카이브) | 결정 A(2026-12-26, `docs/prd/M2-decision-record.md` D2): `RETE_DB` 신규 우선 + `AIRHAND_DB` 1개 메이저 fallback, 충돌 fail-closed. D2 구현·자동 이주 반영(최종 CI 증거 M2-07/M2-11 대기) |
| 환경 변수 | `AIRHAND_SERVER`, `AIRHAND_SERVER_FP`, `AIRHAND_UPDATE_REPO`, `AIRHAND_MAX_FILE_SIZE`, `AIRHAND_LISTEN`, `AIRHAND_KEY`, `AIRHAND_CERT`, `AIRHAND_WEB_CERT`, `AIRHAND_WEB_IDENTITY`, `AIRHAND_REQUIRE_HW_TEST` 등 `AIRHAND_*` | `RETE_*` (예: `RETE_SERVER`, `RETE_SERVER_FP`, `RETE_UPDATE_REPO`, `RETE_MAX_FILE_SIZE`, `RETE_LISTEN`, `RETE_KEY`, `RETE_CERT`, `RETE_DB`) | 2026-12-27 집행: 신규 `RETE_*` 우선, legacy `AIRHAND_*`를 1개 메이저 동안 병행 수용(신 이름 우선, 빈 신 이름은 legacy fallback; 0장 env 병행 수용 예외). 서버·감사·빌드·업데이트·웹 변수 포함 |
| 서명·파생 도메인 문자열 | `airhand-approval-v1`, `airhand-approval-poll-v1`, `airhand-approval-register-v1`, `airhand-admin-cert-v1`, `airhand-revocation-v1`, `airhand-policy-v1`, `airhand-entitlement-v1`(상품 토큰, M4에서 확정), `airhand-register-v1`, `airhand-group`, `airhand-update-v1`, `airhand-fixture-*` | `rete-approval-v1`, `rete-approval-poll-v1`, `rete-approval-register-v1`, `rete-admin-cert-v1`, `rete-revocation-v1`, `rete-policy-v1`, `rete-entitlement-v1`, `rete-register-v1`, `rete-group`, `rete-update-v1`, `rete-fixture-*` 등 `rete-*-v1` | 2026-12-27 집행: `rete-*` 신규 primary. wire 문자열 동결 예외가 아니며 게이트 후 1개 메이저 동안 legacy `airhand-*` 도메인을 이중 수용(PRD-1 6장). D6 호환 기간에는 `airhand-update-v1` 봉투·기본판 매니페스트 호환도 유지 |
| 프로토콜 ALPN | `airhand/1` (crates/airhand-proto/src/lib.rs:54), direct ALPN `airhand-direct/1` | 동결(교체 금지): `airhand/1`, `airhand-direct/1` | wire 문자열. 바꾸면 구버전과 핸드셰이크가 깨진다(0장 1항). D4 동결 예외로 유지 |
| Noise prologue·페어링 문자열 | `airhand e2e 9`, `airhand pairing 9`, PAKE `airhand controller`/`airhand host`, 세션 키 레이블, safety-code, persisted DPAPI entropy(PRD-1 0장 1항·M0-22 실측) | 동결(교체 금지) | wire/persisted 동결. D4 예외로 유지하며 바꾸지 않는다 |
| 감사 로그 경로 (M1 설계) | `%ProgramData%\airhand\audit.log`, `/Library/Application Support/airhand/audit.log`, `/var/lib/airhand/audit.log` (PRD-3 형식 동결표) | `%ProgramData%\rete\audit.log`, `/Library/Application Support/rete/audit.log`, `/var/lib/rete/audit.log`, 사용자 프로필 `<user data>/rete/audit.log` | 결정 A(2026-12-26, `docs/prd/M2-decision-record.md` D3): legacy `airhand` 경로에서 일회성 이주, 해시 체인·grants·권한 보존, 충돌 fail-closed. D3 구현·자동 이주 반영(최종 CI 증거 M2-07/M2-11 대기) |
| 내부 식별자 | `airhand.single-instance.{}`, `airhand-clipfiles`, `airhand-virtual-display`, `airhand-privacy-input`, `airhand-truecolor`, `airhand-begin`, `airhand-done` 등 | process-local·test-only 이름은 `rete-*`/`rete.*`(예: `rete-clipfiles`, `rete-virtual-display`, `rete-privacy-input`, `rete-truecolor`, `rete-begin`, `rete-done`). `airhand.single-instance.*`와 persisted OS 식별자는 M2 동안 legacy 유지 | 결정 C(2026-12-26, `docs/prd/M2-decision-record.md` D4): 2026-12-27 집행으로 process-local thread 이름·test-only 마커는 `rete-*`로 교체. wire·persisted 동결 목록과 persisted OS 식별자(Windows service/registry/VDD·`airhand.exe`, macOS helper/device, FUSE/설치 경로, single-instance/DPAPI, `airhand-virtual-display`)는 legacy 유지 |
| 업데이트 설정·자산명 | `AIRHAND_UPDATE_REPO`, Gradle 속성 `airhand.updateRepo`·`airhand.updatePublicKey`·`airhand.repo`, 자산명 규칙 `Airhand_{version}_{profile}_{target}` | `RETE_UPDATE_REPO`/`rete.updateRepo`·`rete.updatePublicKey`·`rete.repo`, canonical `Rete_{version}_{profile}_{target}` + `full` legacy 별칭 `Airhand_<version>_<target>` 및 기존 `Airhand_<version>_<profile>_<target>` 병행 | 결정 A(2026-12-26, `docs/prd/M2-decision-record.md` D6): 프로필 포함 canonical 템플릿 + 1개 메이저 legacy 호환 자산 병행. 2026-12-27 집행 후 Rete 자산 canonical + legacy 호환 자산 유지. `Airhand-update.json` 파일명·기본판 매니페스트 Shape은 호환 기간 유지하고 `rete-update-v1` primary/`airhand-update-v1` 이중 수용 |
| 빌드 서명 설정 | Gradle 속성 `airhand.keystore`·`airhand.keyAlias`·`airhand.keyPassword`·`airhand.keystorePassword`·`airhand.server`·`airhand.serverFp` | `rete.*`/`RETE_*` 신규 우선 + `airhand.*`/`AIRHAND_*` 1개 메이저 fallback | 결정 A(2026-12-26, `docs/prd/M2-decision-record.md` D5): 2026-12-27 집행으로 alias 우선순위 반영. 서명 키·인증서 자료 값·소유 불변 |
| UI·로케일 문자열 | en·ko 리소스의 제품명 문구 | `Rete` | 2026-12-27 집행: en·ko 리소스 일괄 치환. zh 리소스는 #39·문자열 가드 기준선 때문에 보존(역사·허용 목록)하며 로케일 파일 분리는 중국어 제거 이후다(PRD-3 16장) |

## 부록 F. 화이트라벨 빌드 설정 (2026-12-23 재작성, M4 설계·코어 구현, 클라이언트 통합 미결)

화이트라벨 빌드는 고객사별 설치 파일이다. 모듈이 아니므로 모듈 수(61종)에 넣지 않고, 런타임 토큰 검사도 없다. 기능은 기본판과 같다(기능 60종 무료). 기존 프로필(full, controller, agent 등) 위에 브랜드 설정만 얹으며, 브랜드별 코드 분기나 포크는 두지 않는다. 화이트라벨 빌드에서 `ui.branding`은 빌드에 포함된 브랜드 설정을 기본값으로 쓴다. 2026-12-26 수락 결정(`M2-decision-record.md` P2): 이 빌드는 런타임 토큰 없이 빌드에 포함된 브랜드 설정을 유지한다(빌드 라이선스).

브랜드 설정 항목은 빌드 설정 한 곳에서만 읽는다.

| 항목 | 규칙 | 원본 |
|---|---|---|
| 표시 이름 | 앱 제목과 설치 프로그램 이름. 제작사 표시와 실제 앱 식별 정보는 앱 정보 화면에 항상 남긴다 | PRD-1 3장 P8 |
| 아이콘·로고 | 고객사 제공 자산. 외부 이미지 로드는 하지 않는다 | PRD-1 3장 P8 |
| 색상 | 테마 묶음의 색상 값 | PRD-1 `ui.branding` |
| 번들 ID·applicationId | 기본판과 다른 값 | 부록 E 행 참조 |
| 설정·데이터 경로 | 기본판과 분리 | 부록 E 행 참조 |
| 서비스·가상 장치 식별자 | 기본판과 분리 | 부록 E 행 참조 |
| 업데이트 채널과 자산명 | 브랜드 ID와 프로필 ID를 함께 넣는다(G2 프로필 ID 규칙에 브랜드 ID를 더한다) | G2, 부록 E 행 참조 |
| 기본 서버 주소 | 브랜드별 기본값. 사용자가 바꿀 수 있는지는 기본판과 같다 | 본 절 |

규칙(동결):

- 공존: 같은 PC에 기본판과 고객사판이 함께 설치돼도 충돌하지 않는다. 위 식별자는 모두 브랜드별로 달라야 한다.
- 프로토콜: wire 문자열(ALPN `airhand/1`, `airhand-direct/1`, Noise prologue, 페어링 문자열, persisted DPAPI entropy 등 PRD-1 0장 1항·D4의 동결 항목)은 브랜드별로 바꾸지 않는다. 다른 브랜드 빌드끼리도 프로토콜은 호환된다.
- 업데이트: 업데이트 서명 키는 브랜드별로 분리한다. 한 브랜드의 업데이트가 다른 브랜드에 설치되지 않도록 자산명과 앱 식별자에 브랜드 ID를 묶는다.
- 키 보관: 고객사 서명 키는 저장소나 문서에 두지 않는다.
- 계약 전 절차: 고객사 신원 확인과 상표 사용 권한 확인을 계약 전에 끝낸다.
- 표시 규칙: PRD-1 3장 P8을 그대로 적용한다. 앱 정보 화면에 제작사 표시와 MIT 저작권·허가 고지를 유지한다.
- 단계: 구현은 M4다. M2 리브랜딩은 위 식별자를 이 빌드 설정 한 곳에서 읽도록 만드는 것을 전제로 한다(PRD-3 16장 M2). M0 이슈와 일정에는 화이트라벨 작업을 넣지 않는다.

## 18장. 보안 위협 (2026-12-23 재작성)

이 목록은 PRD-1·2·3 본문이 이미 다룬 위협을 모은 것이다. 새 위협은 추가하지 않되, T27–T29는 2026-12-23 상품·화이트라벨 결정에 따라 추가했다. 완화 방법과 원문 위치를 함께 적는다. 잔존 위험은 인정한 항목으로 표시한다.

| 번호 | 위협 | 완화 또는 현재 상태 | 원문 |
|---|---|---|---|
| T1 | 릴레이 메타데이터 누수: 역할·이름·OS, 핸드셰이크 패턴과 길이, 레인 종류·수, file 스트림 바이트, 데이터그램 kind로 모듈 사용이 추론된다 | 잔존 위험으로 인정. 모듈 사용을 숨기는 padding·cover traffic은 별도 결정(미결, 20장) | PRD-1 3장 P5 |
| T2 | IK 재생으로 캡처 시작을 반복 유발하거나 Confirm 전에 호스트 화면을 가리는 DoS | Confirm 전 캡처·커튼 적용 금지. 미확인 핸드셰이크는 rate limit과 집계 감사로만 남긴다 | PRD-1 3장 P7 |
| T3 | IK 재생으로 정상 상대의 페어링 키를 분당 10회 소진시켜 그 상대가 5분씩 거부되는 DoS | 잔존 위험으로 인정. 2026-12-26 결정(`M2-decision-record.md` P11): 현재 5분 거부 규칙과 세션 연속성을 유지한다 | PRD-1 3장 P7 |
| T4 | 미확인 핸드셰이크 자원 고갈로 전체 슬롯이 잠기는 DoS | 호스트 전체 동시 8개 상한, 릴레이·직접연결 출발지 제한으로 완화. 전체 상한 잠금은 잔존 위험으로 수용 | PRD-1 3장 P7 |
| T5 | 틀린 페어링 시도 누적으로 영속 잠금이 걸리는 경로 | 구 호스트에서는 버전이 다른 신 컨트롤러가 올바른 코드를 넣어도 실패로 세어 잠긴다(M0-22 실측, 완화는 M0-14). 잔존 위험으로 인정. 전역 페어링 실패 5회 상한(영속 잠금) | PRD-1 3장 P7 |
| T6 | 조직 키 탈취로 핀 체인이 위조되는 경우 | 위조 탐지 불가. 체인 교체는 관리자 앱의 별도 확인을 요구한다 | PRD-3 9장 |
| T7 | 기기 등록 키의 복제 사용 | 동시 사용을 복제로 탐지해 양쪽 등록을 정지하고 관리자 재등록을 요구한다. 서버 접촉 전제이며 오프라인·자체 호스팅에서는 탐지 불가를 명시한다 | PRD-3 9장 |
| T8 | 승인 위조와 승인 내용 노출 | 관리자 서명으로 위조를 막는다. 서버가 요청 내용을 볼 수 있다는 점은 수용한다 | PRD-1 6장 |
| T9 | 승인 재사용 | grant 1회 소비, 소비 기록은 로컬 감사 저장소에 남아 재시작 뒤에도 유지된다. 파라미터가 바뀌면 무효다 | PRD-1 6장 |
| T10 | 폴링 응답 재생 | 서버가 폴링 nonce를 60초 저장하고 재생 윈도는 60초다. 시각 허용 오차는 30초다 | PRD-1 6장 |
| T11 | 미등록 호스트가 조직 정책을 우회 | 미등록 호스트는 로컬 정책만 적용한다. 조직 자원에 붙는 미등록 기기는 서버 모듈 접근이 거부된다 | PRD-3 9장 |
| T12 | 네트워크 차단으로 stale 상태를 만들어 조직 deny를 푸는 경우 | stale 72시간 뒤에도 비위험 모듈의 기존 deny는 유지된다. 위험 모듈 allow만 거부로 바뀐다. 등록 해제는 조직 서명 해제나 로컬 관리자 재등록으로만 인정한다 | PRD-3 9장 정책 TTL 절 |
| T13 | 옛 정책 번들 재생과 버전 롤백 | audience별 단조 버전을 수신 시점에 소비하고 낮은 버전은 거부한다 | PRD-3 9장 |
| T14 | 상품 토큰(`ui.branding` 전용)이 오프라인에서 폐기를 반영하지 못하는 경우 | 오프라인 폐기는 불가능하다. 토큰은 만료로만 끝나며, 영향은 테마 적용에 한정된다. 폐기 목록은 상품 토큰에 쓰지 않는다 | PRD-3 10장 |
| T15 | 시계 조작, 재설치, VM 스냅샷 복원으로 상품 토큰 만료를 우회하는 경우 | 우회 가능함을 인정한다. 영향은 테마에 한정되며 세션과 무관하다. 단조 시계와 마지막 서버 시각을 함께 기록한다 | PRD-3 10장 |
| T16 | 상품 토큰 복제(`ui.branding` 전용) | 영향은 테마 사용 범위에 한정된다. 2026-12-26 결정(`M2-decision-record.md` P1·P10): 판매 단위는 조직 우선이며, 조직 토큰 + 선택적 기기 바인딩은 후속으로 두고 엄격한 복제 방지는 M4 요구에서 보류한다 | PRD-3 10장 |
| T17 | 직접연결을 이용한 릴레이 쿼터 우회 | 해당 없음. 기능 60종은 전부 무료이며 릴레이 쿼터 과금이 없다(2026-12-23 결정) | PRD-1 0장 10 |
| T18 | 감사 로그 전체 재작성 | 키 없는 해시 체인은 우발 손상과 부분 수정만 탐지한다. 전체 재작성은 탐지하지 못하며, 외부 대조는 조직 수집이 있을 때만 가능하다 | PRD-3 11장 |
| T19 | 감사 기록 불가 상태에서 위험 모듈이 동작하는 경로 | 감사 실패 시 위험 모듈은 `audit_unavailable`로 fail-closed 거부한다. 디스크 가득 등은 복구 UX를 함께 표시한다 | PRD-3 11장 |
| T20 | 모르는 envelope 이벤트 폭주로 감사 저장소가 부풀어 오르는 경우 | 세션당 집계, 이벤트 rate limit 분당 60건(초과분은 집계 레코드 1건) | PRD-3 11장 |
| T21 | 승인 파라미터 과대·중첩으로 인한 처리 부담 | 중첩 깊이 4, 총 크기 16KiB를 넘으면 `temporarily_unavailable`로 거부한다 | PRD-1 6장 |
| T22 | 승인 피로 유도 (모듈을 바꿔가며 반복 요청) | 동시 Pending 2개, 상대별 시간당 10회, 거부 후 cooldown 5분 | PRD-1 6장 |
| T23 | 도청 위험이 큰 mic 모듈의 정책 우회 | mic는 도청 위험 모듈로 분류한다. 정책 TTL 만료 시 거부 대상이다. Exclusive 점유는 선점 없이 `module_busy`로 거부한다 | PRD-3 15장 |
| T24 | 페어링 해제 뒤 terminal 세션 재개 | 페어링 해제 시 해당 키의 terminal을 전부 kill하고, 재페어링해도 resume을 허용하지 않는다. 호스트 재시작 시 복원하지 않는다 | PRD-3 15장 |
| T25 | 재연결 간격에 호스트 화면이 노출되는 경우 | privacy 커튼은 세션 종료 뒤에도 유지한다 | PRD-1 3장 P7 |
| T26 | 감사 기록에 파일명·목적지 등 내용이 남는 경우 | 필드 allowlist(시각, 모듈 ID, 사유 코드, 상대 공개키 해시, 세션 ID, 바이트·시간 요약)로 제한한다 | PRD-3 11장 |
| T27 | 브랜딩을 이용한 사칭: 로고·표시 이름·색상을 다른 제작사나 공식 앱처럼 꾸미거나, 승인 화면·경고 문구·상대 신원을 가려 사용자 동의를 얻는 경우 | P8이 금지 항목(상대 신원, 승인 화면, 세션 표시, 긴급 중지, 경고 문구)의 가림과 변경을 막는다. 제작사 표시, MIT 고지, 실제 앱 식별 정보는 앱 정보 화면에 항상 남긴다. 외부 이미지 로드와 임의 CSS·스크립트를 금지한다 | PRD-1 3장 P8, 부록 F |
| T28 | 고객사 업데이트 서명 키 유출(화이트라벨) | 키는 브랜드별로 분리하고 저장소와 문서에 두지 않는다. 2026-12-26 결정(`M2-decision-record.md` P7): 브랜드별 서명 키를 릴리스 시크릿에 보관하고 제작사가 보관 책임을 진다 | 부록 F |
| T29 | 브랜드 간 업데이트 혼선: 한 브랜드의 업데이트가 다른 브랜드 설치본에 설치되는 경우 | 업데이트 자산명과 앱 식별자에 브랜드 ID를 묶고, 브랜드별 서명 키로 검증한다. 기본판과 고객사판은 식별자가 분리돼 같은 PC에서 충돌하지 않는다 | 부록 F |

## 20장. 열린 결정 (2026-12-23 재작성, 2026-12-26 결정 반영)

이 목록은 PRD-1·2·3 본문이 이미 미결로 적은 항목을 모은 것이다. 2026-12-26 사용자 수락 결정은 `docs/prd/M2-decision-record.md`에 기록했고, 남은 항목은 사용자 결정 전까지 값을 정하지 않는다.

- 가격과 판매 단위(조직·기기·개인). 화이트라벨 빌드의 판매 단위를 포함한다. **결정(2026-12-26, P1): 조직 단위 우선.**
- 상품 토큰 바이트 형식: 2026-12-25 M4에서 canonical CBOR 7원소 배열, 도메인 `rete-entitlement-v1`(legacy `airhand-entitlement-v1` 1개 메이저 이중 수용), Ed25519로 확정했다(PRD-3 10장, `docs/prd/M4-entitlement-design.md`). **결정(2026-12-26, P8): 호스팅 발급·결제·계정 서비스는 보류하고, M4 로컬 발급 도구 + 수동·오프라인 토큰 파일 배포를 사용한다.** 클라이언트 UI·빌드 연동은 M4 구현 항목이다.
- 화이트라벨 빌드에서 `ui.branding`이 토큰 없이도 브랜드를 유지하는지(부록 F). **결정(2026-12-26, P2): 빌드에 포함된 브랜드 설정을 쓰는 빌드 라이선스이며 런타임 토큰 검사가 없다.**
- 코드 서명 인증서 소유자(고객사 또는 제작사). **결정(2026-12-26, P4): 제작사 소유, 고객사 브랜드 서명 허용.** Apple Developer 자격 증명·팀 ID·프로비저닝 시크릿·notary 자격 증명·iOS export method는 외부 제공 대기 항목으로 남는다.
- 앱 스토어 등록 계정 주체(고객사 또는 제작사). **결정(2026-12-26, P5): 제작사 계정 기본, 화이트라벨 고객사 계정 옵션 허용.**
- 지원 플랫폼 범위: 화이트라벨 빌드와 `ui.branding`이 데스크톱만인지 모바일을 포함하는지. **결정(2026-12-26, P3): 데스크톱 Windows·macOS·Linux의 `full`·`controller` 프로필 우선, 모바일은 후속.** 기존 W4/W14 모바일·web plan 배선은 유지하되 M4 우선 출하 범위는 데스크톱이다.
- 보안 업데이트 제공 기한과 계약 종료 뒤 처리(업데이트 채널과 서명 키 폐기 포함). **결정(2026-12-26, P6): 최소 지원 기간을 두고 1개 메이저 업데이트 채널 유지와 서명 키 폐기 절차를 마련한다.** 구체 기간 수치·계약 문구는 계약·릴리스 운영 문서에서 정한다.
- 웹 콘솔의 Controller Web 표기 중 미확인 항목: `media.mic`·`media.camera`·`input.gamepad`·`app.remote`는 공유 프런트엔드에 웹 전용 가드가 없어 실제 동작 여부를 확인해야 한다. `session.direct`는 웹 콘솔이 릴레이 연결만 쓴다는 문서 기술과 맞지 않을 수 있다. **결정(2026-12-26, P9): 확인 전까지 PRD-1 7장 61종 표를 바꾸지 않고 M2-04에서 실제 동작을 검증한다.** 검증 완료 전까지 표를 바꾸지 않는다(검증은 M2-04 소유).
- 조직 서버 실체(원격 승인의 등록·폴링 상대): M1 착수 전 확정(M0-issues 5장). **결정(2026-12-26, #35 A, D35): 설정된 외부 endpoint + `ApprovalTransport` + fixture가 M1 조직 서버 실체이며, 호스팅 프로덕션 서버·HTTP binding은 M1 범위 밖 별도 후속이다.** 프로덕션 서버 구현 완료를 주장하지 않는다.
- 릴레이 접속 분당 상한을 6회보다 올리는 조건: 슬롯 선점 방지가 선행되어야 한다(PRD-1 3장 P7). 미결.
- 페어링 키 IK 재생 소진의 완화 방안(T3): **결정(2026-12-26, P11): 현재 5분 거부 규칙과 세션 연속성을 유지한다.**
- 경계 애매 4건의 식별자와 소유 모듈(`provisional_declarations`): PRD-1 4장은 4건을 식별자로 적지 않았다. E-02. 미결.
- 데스크톱 세션 내 terminal 하위 세션(N7): 도입 시 별도 보안 검토. **결정(2026-12-26, P12): M1·M2 범위 밖.**
- 메타데이터 누수 완화(T1)의 padding·cover traffic 도입 여부: 별도 결정. 미결.
- 중국어 제거 트랙의 소유자와 완료 게이트(M0-26과 M0-issues 7장): [이슈 #39](https://github.com/acc0mplish/Rete/issues/39) — 소유자 Main, 완료 게이트는 제거 완료·로케일 모듈 분리 순서(제거 완료 후)·가드 통과·기준선 불변 diff 0·v5 FAIL 0/WARN 0. M0 완료를 막지 않는다. **결정(2026-12-26, P13): M2와 병렬·비차단.**
- 상표·스토어 확인(개명 게이트 조건): **사용자 소유이며 아직 확인 증거가 없다. 미결.** 이 문서와 저장소 검사는 법적 결론을 내리지 않는다.
