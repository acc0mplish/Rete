# M2-06 rename gate 실행 보고서

- 작성일: 2026-12-27
- 사용자 지시: 2026-12-27 "개명 rrgo". 같은 날 사용자는 상표·스토어에 대해
  "상표/스토어는 아직 생각하고 있지도 않음"이라고 밝혔다.
- 상태: **rename gate 집행·로컬 검증 완료(2026-12-27, 사용자 지시) — 최종 CI 검증 대기(pending)**.
  이 보고서는 집행 결과와 legacy 예외를 기록한다. 로컬 통합 검사(14게이트·workspace/client/web 테스트·문서/스캐너 검사)는 통과했고, 최종 CI 실행·플랫폼 산출물 검증은 CI run 결과로 확인한다.
- 문서 기준: main `6c475df` 위 rename-gate 병렬 워커 6개 통합 + main 통합 수정. INVENTORY 재생성·로컬 14게이트·Rust/Client/Web 테스트 완료, 최종 CI 검증 대기. GitHub 이슈 #47의 상태 변경은 main이 별도 코멘트로 기록한다.
- 결정·전제 원본: `docs/prd/M2-decision-record.md` (D1-D7, P1-P13),
  `docs/prd/PRD-rest-categories.md` 부록 E/F·18장·20장,
  `docs/prd/M2-preconditions.md`, `docs/prd/M2-migration-design.md`,
  `docs/prd/PRD-1-module-foundation.md` 0장 1항·6장,
  `docs/prd/PRD-3-policy-entitlement.md` 11장·16장.

## 1. 판정과 요약

- 부록 E 교체 대상 행을 행별로 대조하고 2026-12-27 사용자 지시에 따라
  집행했다. 활성 제품 표시 이름·UI는 `Rete`, Rust 패키지·경로·바이너리는
  `rete-*`, 서버 DB는 `rete.db`, 환경 변수는 `RETE_*`, 서명·파생 도메인은
  `rete-*`, 감사 경로는 `rete` 디렉터리, 업데이트 canonical 자산은
  `Rete_{version}_{profile}_{target}`, 빌드 서명 설정은 `rete.*`/`RETE_*`가
  신규 primary다.
- 동결 wire/persisted 문자열(D4)과 D1 legacy 앱 식별자·저장 컨테이너는
  그대로 유지한다. persisted OS 식별자는 M2 동안 legacy로 유지한다.
- 환경 변수·빌드 서명·업데이트 설정·서명/파생 도메인·업데이트 자산은 1개
  메이저 동안 legacy `airhand`/`AIRHAND` 이름·도메인·자산을 병행 수용/병행
  게시한다.
- **상표·스토어 확인은 사용자 지시에 따른 유예(deferral/waiver)이며 확인이나
  법적 clearance가 아니다.** 사용자는 rename gate를 먼저 지시했고 상표·스토어는
  아직 고려하지 않았다고 밝혔다. 이 보고서는 상표 검색·의견·스토어 확인
  증거를 제출하지 않으며 잔여 위험을 기록한다.
- 검증 상태: 문서 정합 검사(`check_prd_consistency_v5`, `check_appendices`,
  `string_guard`, `m0_gate_report --check`)와 `scripts/ci/check_rename_readiness.py
  --check` preflight 통과(미결 결정 0). INVENTORY 검사는 W1 병합 전이라 이
  worktree에서 실패하며, rename gate 이후 전체 CI·코드 테스트·패키지 산출물
  검사는 pending이다.

## 2. Appendix E 행별 집행 표

| 대상 | 게이트 전 기준선(2026-12-23 확인) | 신규 값 / 집행 조치 | 동결·D1/D4 예외 및 이중 수용 | 상태 |
|---|---|---|---|---|
| 제품명 | `Airhand` (Tauri productName), UI 문구 `Airhand`, 앱 표시 이름 | `Rete`: productName·앱 표시 이름·UI en·ko 문구·현재 사용자 문서(README, docs/*.md)를 Rete 기준으로 갱신. `build-identity.json` 표시 이름은 Rete 기준 | D1 legacy 앱 ID·컨테이너는 유지. 외부 URL/저장소 이름(`sqlpxc/airhand`, `airhand-dock`)은 별도 결정 전까지 역사·외부 이름으로 보존 | 집행 완료(2026-12-27); 코드/CI 증거 pending |
| 앱 식별자 | `app.airhand.client`, `app.airhand.android`, `app.airhand.ios(.broadcast/.tests)`, `group.app.airhand.ios`, URL scheme `airhand`, `data_path` `airhand`, iOS 공유 하위 디렉터리 `Airhand` | 표시 이름·내부 코드 이름만 Rete로 변경. 패키지/번들/application ID·App Group·URL scheme·저장 경로는 변경하지 않음(패키지 신원 이주 N/A) | **D1 legacy 유지**: `app.airhand.*`, `group.app.airhand.ios`, `airhand://`, `data_path = "airhand"`, 기존 컨테이너·iOS `Airhand` 데이터 경로. 새 빌드가 legacy 컨테이너를 읽는지 검증은 M2-07 | 집행 완료(legacy 유지); M2-07 컨테이너 검증 pending |
| Rust 패키지 | `airhand`, `airhand_lib`, `airhand-proto`, `airhand-link`, `airhand-server`, `airhand-web`, `airhand-mobile`, `airhand-module`, `airhand-audit`, `airhand-approval`, `airhand-entitlement`, `airhand-android`/`airhand_android`, `airhand-ios`/`airhand_ios`, 바이너리 `airhand-server`·`airhand-entitlement-tool`·`airhand-audit-migrate`·`airhand-build-identity`·`airhand-white-label-build` | `rete`, `rete_lib`, `rete-proto`, `rete-link`, `rete-server`, `rete-web`, `rete-mobile`, `rete-module`, `rete-audit`, `rete-approval`, `rete-entitlement`, `rete-android`/`rete_android`, `rete-ios`/`rete_ios`; 경로 `crates/rete-*`; 바이너리 `rete-server`, `rete-entitlement-tool`, `rete-audit-migrate`, `rete-build-identity`, `rete-white-label-build` | D4 persisted OS 바이너리/경로(`airhand.exe`, `/usr/bin/airhand`)는 legacy 유지. 역사 문서의 `crates/airhand-*`·`airhand-*` 경로는 허용 목록 | 문서·경로 기준 집행; W1 크레이트 디렉터리 개명 병합 및 INVENTORY 재생성·CI pending |
| 서버 DB | `airhand.db` 기본값, `AIRHAND_DB` override, opt-in `--migrate-db`/`AIRHAND_DB_MIGRATE_FROM` | 기본 `rete.db`. `RETE_DB` 신규 우선 + legacy `AIRHAND_DB` 1개 메이저 fallback. 새 파일이 없고 legacy `airhand.db`가 있으면 최초 기동 시 일회성 자동 이주(키·고정/폐기 코드·`prev_hash`·`user_version`·WAL 보존, legacy는 `.migrated-backup` 아카이브). 둘 다 있으면 fail-closed. `RETE_DB_MIGRATE_FROM`/`RETE_DB_MIGRATE_ALLOW_EMPTY`와 legacy alias 지원 | legacy `airhand.db`는 이주 원본·롤백 이름으로 유지. `AIRHAND_DB`/`AIRHAND_DB_MIGRATE_FROM`/`AIRHAND_DB_MIGRATE_ALLOW_EMPTY`는 1개 메이저 fallback | 구현됨(2026-12-26 main 반영·테스트); rename gate 최종 CI·Docker/롤백 증거 M2-07/M2-11 pending |
| 환경 변수 | `AIRHAND_*` (`AIRHAND_SERVER`, `AIRHAND_SERVER_FP`, `AIRHAND_UPDATE_REPO`, `AIRHAND_MAX_FILE_SIZE`, `AIRHAND_LISTEN`, `AIRHAND_KEY`, `AIRHAND_CERT`, `AIRHAND_WEB_*`, `AIRHAND_DB`, 빌드/서명/업데이트/white-label 변수 등) | `RETE_*` 신규 primary(`RETE_SERVER`, `RETE_SERVER_FP`, `RETE_UPDATE_REPO`, `RETE_MAX_FILE_SIZE`, `RETE_LISTEN`, `RETE_KEY`, `RETE_CERT`, `RETE_WEB_*`, `RETE_DB`, `RETE_PROFILE`, `RETE_BUILD_IDENTITY`, `RETE_WHITE_LABEL_*`, `RETE_ENTITLEMENT_*` 등) | **이중 수용**: legacy `AIRHAND_*`를 1개 메이저 동안 모두 읽고 신 이름 우선. 빈 신 이름은 legacy fallback. 서버·감사·빌드·업데이트·웹·테스트 변수 포함 | alias·문서 집행; D5/서버 단위 테스트 일부 반영. 전체 env 표 전수 테스트·CI pending |
| 서명 도메인 | `airhand-approval-v1`, `airhand-approval-poll-v1`, `airhand-approval-register-v1`, `airhand-admin-cert-v1`, `airhand-revocation-v1`, `airhand-policy-v1`, `airhand-entitlement-v1`, `airhand-register-v1`, `airhand-group`, `airhand-update-v1`, `airhand-fixture-*`, generic `airhand-*-vN`, server space-separated 도메인, web session/cookie | `rete-approval-v1`, `rete-approval-poll-v1`, `rete-approval-register-v1`, `rete-admin-cert-v1`, `rete-revocation-v1`, `rete-policy-v1`, `rete-entitlement-v1`, `rete-register-v1`, `rete-group`, `rete-update-v1`, `rete-fixture-*`, generic `rete-*-vN`, server `rete ...` 도메인, web `rete-web-session\\0`/cookie `rete_auth` | **이중 수용**: 게이트 후 1개 메이저 동안 legacy `airhand-*` 도메인도 검증·수용. D6 호환 기간에는 `Airhand-update.json` 파일명·기본판 매니페스트 Shape과 `airhand-update-v1` 호환 유지. wire 동결이 아님 | 문서·규약 집행; 코드 도메인·이중 수용 테스트 및 CI pending(M2-06/M2-09 조정) |
| 프로토콜 ALPN | `airhand/1`, direct ALPN `airhand-direct/1` | **변경 없음(동결)** | **D4 frozen wire**: `airhand/1`, `airhand-direct/1`은 교체 금지. 구버전과 핸드셰이크 호환 | 동결 유지; 변경 0건(검증은 CI pending) |
| Noise | Noise prologue `airhand e2e 9`, pairing prefix `airhand pairing 9`, PAKE `airhand controller`/`airhand host`, session key labels(`airhand control datagram`, `airhand control`, `airhand video`, `airhand bulk`, `airhand files`, `airhand audio`), safety-code `airhand safety code`, persisted DPAPI entropy(`airhand control code secret v1`, `airhand saved device code v1`, `airhand host identity v1`, `airhand pairing code v1`, `airhand console identity v1`) | **변경 없음(동결)** | **D4 frozen wire/persisted**: Noise/pairing/PAKE/세션 키/safety-code/DPAPI entropy는 교체 금지. persisted 데이터 복호화·구버전 호환 | 동결 유지; 변경 0건(검증은 CI pending) |
| 감사 경로 | `%ProgramData%\\airhand\\audit.log`, `/Library/Application Support/airhand/audit.log`, `/var/lib/airhand/audit.log`, 사용자 프로필 `<user data>/airhand/audit.log` | `%ProgramData%\\rete\\audit.log`, `/Library/Application Support/rete/audit.log`, `/var/lib/rete/audit.log`, 사용자 프로필 `<user data>/rete/audit.log`. 새 경로가 없고 legacy `airhand` 경로가 있으면 일회성 자동 이주(바이트·해시 체인·grants·소비/취소 상태·권한 보존, `audit.lock` 미복사, 두 경로 동시 존재 시 fail-closed) | legacy `airhand` 경로는 이주 원본·롤백 이름으로 유지 | 구현됨(2026-12-26 main 반영·테스트); Windows ACL·롤백·최종 CI M2-07/M2-11 pending |
| 내부 식별자 | `airhand-clipfiles`, `airhand-virtual-display`, `airhand-privacy-input`, `airhand-mic` 등 thread 이름; test-only `airhand-truecolor`, `airhand-begin`, `airhand-done`; `airhand.single-instance.*`; Windows service/install/registry/VDD·`airhand.exe`; macOS helper `app.airhand.awdl`·device 이름 `Airhand Microphone`/`Airhand Camera`/`Airhand Screen`; Linux `/usr/bin/airhand`·FUSE `airhand-clip`; runtime device 이름; `TERM_PROGRAM=Airhand` | process-local thread 이름·test-only 마커·`TERM_PROGRAM`을 `rete-*`/Rete로 교체. UI/log 문구는 Rete 표시 이름을 따른다 | **D4 legacy 유지**: Windows service/display/install/registry/VDD·`airhand.exe`, macOS helper label/program/plist/socket/greeting·bundle ID·device product 이름, Linux install 경로·FUSE, single-instance IPC 이름, DPAPI entropy, `airhand-virtual-display` app-info 값. 단일 instance는 혼합 버전 상호 조정 없음 | process-local/test-only 교체 완료(`f30d50f`+gate); persisted OS 식별자 legacy 유지. allowlist·upgrade/uninstall 테스트 M2-06/M2-07 pending |
| 업데이트 | `Airhand_{version}_{profile}_{target}` canonical, `Airhand_<version>_<target>` `full` alias, `Airhand-update.json`, format `airhand-update-v1`, `AIRHAND_UPDATE_*`/Gradle `airhand.update*` | canonical `Rete_{version}_{profile}_{target}`. `Airhand_<version>_<profile>_<target>`(기존 프로필 자산)와 `full` alias `Airhand_<version>_<target>`를 1개 메이저 동안 byte-identical로 병행 게시. `Airhand-update.json` 파일명·기본판 매니페스트 Shape은 호환 유지, format은 `rete-update-v1` primary + legacy `airhand-update-v1` 이중 수용. 설정은 `RETE_UPDATE_REPO`/Gradle `rete.update*` primary + legacy fallback | legacy 자산군·매니페스트 파일명·`airhand-update-v1`은 호환 기간 유지. `full`은 profile-less legacy alias도 수용. 다른 프로필 자산 대체 금지 | D6 집행(문서·템플릿 기준); 릴리스 노트 병기·제거 게이트·실제 릴리스 산출물 증거 M2-09/M2-11 pending |
| 빌드 서명 | Gradle `airhand.keystore`, `airhand.keyAlias`, `airhand.keyPassword`, `airhand.keystorePassword`, `airhand.server`, `airhand.serverFp`; `AIRHAND_KEYSTORE*`/`AIRHAND_KEY_*`/`AIRHAND_SERVER*` 환경 변수 | Gradle `rete.*`, 환경 `RETE_*` 신규 우선. 키·인증서·keystore 자료와 소유는 값·경로 이동 없음 | legacy `airhand.*`/`AIRHAND_*` 및 기존 `ANDROID_KEYSTORE_*`/`ANDROID_KEY_*` 시크릿 1개 메이저 fallback. 빈 신 값은 legacy fallback | alias 구현(`f30d50f`, 테스트 포함); 실제 패키지 서명·macOS 공증·iOS 서명·CI 증거 M2-10/M2-11 pending |
| UI 로케일 | en·ko·zh 리소스의 제품명 문구 `Airhand` | en·ko 리소스와 앱 표시 이름을 `Rete`로 치환 | zh 리소스는 #39·문자열 가드 기준선 때문에 이번 개명에서 보존(역사·허용 목록). 기존 zh-CN 문서도 미변경. 로케일 파일 분리는 #39 이후 | en·ko 집행 완료; zh는 의도적 보존, 최종 코드/문구 테스트 pending |

## 3. 동결·D1·D4 legacy 예외

- **D1 앱 식별자·컨테이너(변경 금지):** `app.airhand.client`,
  `app.airhand.android`, `app.airhand.ios`, `.broadcast`, `.tests`,
  `group.app.airhand.ios`, URL scheme `airhand`, `data_path = "airhand"`,
  iOS 공유 하위 디렉터리 `Airhand`, 기존 번들/앱 데이터 컨테이너.
  패키지 신원 이주와 컨테이너 이주는 N/A다.
- **D4 동결 wire/persisted 문자열(변경 금지):** ALPN `airhand/1`,
  direct ALPN `airhand-direct/1`, Noise prologue `airhand e2e 9`, pairing
  prefix `airhand pairing 9`, PAKE identity `airhand controller`/`airhand host`,
  session key labels `airhand control datagram`/`airhand control`/`airhand video`/
  `airhand bulk`/`airhand files`/`airhand audio`, safety-code derivation
  `airhand safety code`, persisted DPAPI entropy `airhand control code secret v1`/
  `airhand saved device code v1`/`airhand host identity v1`/`airhand pairing code v1`/
  `airhand console identity v1`.
- **D4 M2 동안 legacy 유지(persisted OS 식별자):** Windows install dir·service·
  service display/description·registry(Uninstall/User/Run/StartupApproved)·
  `airhand.exe`·named pipes·firewall rules·privacy image `airhand-privacy.png`·
  virtual display instance `ROOT\AIRHANDVIRTUALDISPLAY\0000`·record
  `SOFTWARE\Airhand\VirtualDisplay`·settings dir `%ProgramData%\Airhand\VirtualDisplay`;
  macOS helper label `app.airhand.awdl`·program/plist/socket·greeting
  `airhand-awdl 1`·bundle ID `app.airhand.client`·Core Audio UID·crash prefix
  `airhand_*.plist`·device product 이름 `Airhand Microphone`/`Airhand Camera`/
  `Airhand Screen`; Linux `/usr/bin/airhand`·config dir `~/.config/airhand`
  (D1 `data_path`)·FUSE `airhand-clip`/FSName `airhand`·single-instance socket;
  `airhand.single-instance.*`/`Local\Airhand.*`/`Global\Airhand.*`;
  `virtual_device_identifier` `airhand-virtual-display`; `TERM_PROGRAM`는
  process-local 환경으로 Rete로 교체.
- **호환 유지(동결은 아니지만 1개 메이저 예외):** legacy `airhand.db` 이주
  원본·아카이브, legacy `airhand` 감사/grant 경로, legacy `AIRHAND_*` 환경 변수,
  legacy `airhand.*` Gradle 속성, legacy `airhand-*` 서명·파생 도메인,
  legacy `Airhand_*` 업데이트 자산, `Airhand-update.json`,
  `airhand-update-v1`, 기존 `ANDROID_KEYSTORE_*`/`ANDROID_KEY_*` 시크릿.
- **역사·외부 이름(허용 목록):** `sqlpxc/airhand` 저장소 URL·`airhand-dock`
  외부 프로젝트·Android 소스 패키지 경로 `app/airhand/android/...`(D1 앱 ID),
  역사 커밋 기준선 `airhand@f7d4a90`/`airhand@b853424`, M0/M1 역사 문서와
  zh-CN 문서, `docs/ci/budget-history.json`, `docs/architecture.md`의
  Han 문자 포함 라인(`string_guard` 때문에 미변경; `crates/airhand-proto/src/media.rs`
  경로가 남음), `docs/prd/tests`·`docs/prd/INVENTORY.md`의 역사 기준선 문구.

## 4. 이중 수용·병행 규칙

- **환경 변수:** `RETE_*` 신규 우선, legacy `AIRHAND_*` 1개 메이저 fallback.
  빈 신 이름은 legacy 이름으로 fallback한다. 서버(DB/감사/네트워크/제한),
  데스크톱·모바일 빌드/서명/업데이트, 웹 콘솔, white-label/entitlement 변수를
  포함한다.
- **빌드 서명·업데이트 Gradle 속성:** `rete.*`/`RETE_*` 우선, `airhand.*`/
  `AIRHAND_*` fallback. 키·인증서·keystore 자료는 이동하지 않는다.
- **서명·파생 도메인:** `rete-*-v1`/`rete-group`/`rete-fixture-*` 신규 primary,
  legacy `airhand-*` 도메인은 1개 메이저 동안 이중 검증·수용한다.
- **업데이트 자산:** `Rete_{version}_{profile}_{target}` canonical + legacy
  `Airhand_<version>_<profile>_<target>` 및 `full` profile-less alias
  `Airhand_<version>_<target>` 병행 게시(1개 메이저). `Airhand-update.json`
  파일명·기본판 Shape과 `airhand-update-v1` 호환을 유지한다.
- **legacy 제거:** 기록된 제거 게이트 전에는 legacy 자산·변수·도메인·도메인
  검증을 삭제하지 않는다(M2-09/M2-10/M2-11).

## 5. 사용자 상표·스토어 유예(deferral/waiver)

- 2026-12-27 사용자 지시: **"개명 rrgo"**.
- 같은 날 사용자 진술: **"상표/스토어는 아직 생각하고 있지도 않음"**.
- 기록: PRD-1 0장 1항의 rename gate 조건 중 상표·스토어 확인 완료를 사용자가
  아직 확인하지 않았으므로, 사용자 지시로 rename gate를 먼저 집행하고
  상표·스토어 확인은 **사용자 지시 유예/면제(deferral/waiver)**로 기록한다.
- **주장 범위:** 이는 상표 검색·등록·권리 확인, 스토어 목록 이전/신규 결정,
  스토어 메타데이터 확인, 법률 의견이 아니다. 법적 clearance를 주장하지 않는다.
  상표·스토어 잔여 위험은 남아 있으며 `M2-preconditions.md` 3장 체크리스트를
  후속으로 완료해야 한다.

## 6. 증거 명령·테스트·최종 CI

| 검사/증거 | 결과 | 비고 |
|---|---|---|
| `python3 docs/prd/check_prd_consistency_v5.py docs/prd` | PASS — `FAIL 0 / WARN 0` | PRD 정합 |
| `python3 docs/prd/check_appendices.py docs/prd` | PASS — appendix H rows=87, appendix E refs=5, provisional rows=4, fails=0 | 부록 E 4열 헤더·행 파싱 유지 |
| `python3 scripts/string_guard.py` | PASS — 19641 occurrences, baseline 19706, 신규/증가 Han 0 | zh-CN 문서·기존 Han 라인 보존(변경된 Han 라인은 baseline으로 복원, 새 주석은 English) |
| `python3 scripts/ci/m0_gate_report.py --check` / `test_m0_gate_report.py` | PASS — 24 tests OK | M0 보고서 crate 경로 `crates/rete-*` 갱신 |
| `python3 docs/prd/gen_inventory.py --check` | PASS — 미매핑 0, 중복 0, role_code_paths 실재 PASS | INVENTORY 재생성 |
| `python3 -m unittest discover -s docs/prd/tests -v` | PASS — 25 tests OK | PRD 테스트 |
| `python3 scripts/ci/check_identity_single_source.py --check --root .` | PASS — checks 8/8, unexpected 0, frozen 37, allowed 1008 | D1/D4/D6 legacy·zh-string-guard 허용 목록 명시 |
| `python3 scripts/ci/test_identity_single_source.py` | PASS — 28 tests OK | identity checker 계약 |
| `python3 scripts/ci/check_rename_readiness.py --check --fail-on-remaining` | PASS — unallowlisted remaining **0**, legacy-allowed 4772, frozen-wire 253, unresolved appendix E 0/5 | 허용 목록 밖 잔존 0 |
| `python3 scripts/ci/test_rename_readiness.py` | PASS — 31 tests OK | scanner negative/allowlist 테스트 |
| `python3 scripts/ci/run_gates.py --baseline-ref 6c475df --out-dir /tmp/rename-gates` | PASS — **GATES 14/14 passed**, failed none, pending none | 14게이트 전체 |
| `python3 scripts/ci/test_ci_gates.py` | PASS — 33 tests OK | 게이트 violation 재현 포함 |
| `cargo test --workspace --locked` | PASS | 현재 crate workspace(rete-*, rete-server) 전체 |
| `cargo test -p rete-link --no-default-features --locked` | PASS | 4 binaries, 0 failed |
| `cargo test --manifest-path client/src-tauri/Cargo.toml --lib --locked` | PASS — 324 passed, 0 failed, 21 ignored | client Rust lib |
| `cargo test --manifest-path web/Cargo.toml --locked` | PASS — 15 passed, 0 failed | web Rust |
| `cargo check --manifest-path android/native/Cargo.toml --locked --lib` / `ios/native` | PASS | Android/iOS native Rust compile check |
| `cd client && npm test` | PASS — 326 tests, 0 failed | Vite/typecheck/client tests |
| `node --test .github/scripts/sign-update.test.mjs` / `scripts/mobile/white-label-config.test.mjs` | PASS — 13/13, 15/15 | D6·D5 alias/fallback |
| `python3 crates/rete-module/scripts/test_m0_17_harness.py` / `test_registry_bindings.py` | PASS — 27 tests OK / 6 tests OK | harness·registry bindings |
| `python3 scripts/string_guard.py --check-baseline-unchanged 6c475df` | PASS | baseline immutability gate에 포함 |
| Android Gradle JVM unit tests / Xcode build | NOT RUN locally | Android SDK/Xcode unavailable in this environment; CI matrix builds/builds bindings; final platform signing은 M2-10 |
| 최종 CI run | pending at document edit; main records run link after push | 이 문서 작성 시점에는 green을 주장하지 않음 |

## 7. legacy 허용 목록 요약

- **코드 허용 목록(동결·legacy 계약):**
  - D4 동결: ALPN 2종(`airhand/1`, `airhand-direct/1`), Noise/페어링/PAKE/세션
    키/safety-code 문자열, persisted DPAPI entropy 5종.
  - D1 legacy: `app.airhand.*`, `group.app.airhand.ios`, URL scheme `airhand`,
    `data_path` `airhand`, iOS 공유 하위 디렉터리 `Airhand`.
  - D4 persisted OS: Windows service/install/registry/VDD/`airhand.exe`/pipes/
    firewall/privacy image, macOS `app.airhand.awdl`·bundle ID·device product
    이름·Core Audio UID·crash prefix, Linux `/usr/bin/airhand`·`~/.config/airhand`·
    FUSE `airhand-clip`, single-instance/DPAPI, `airhand-virtual-display`.
  - 호환 별칭: legacy `AIRHAND_*`/`airhand.*` 환경·Gradle, legacy
    `airhand-*` 도메인, legacy `Airhand_*` 자산, `Airhand-update.json`,
    `airhand-update-v1`, `airhand.db`/legacy `airhand` 감사 경로,
    `ANDROID_KEYSTORE_*`/`ANDROID_KEY_*` 시크릿, legacy fixture `airhand-fixture-*`.
  - 역사·외부: `sqlpxc/airhand`, `airhand-dock`, Android `app/airhand/android`
    소스 경로, 역사 커밋 기준선 `airhand@f7d4a90`/`airhand@b853424`.
- **문서 허용 목록(역사·의도적 보존):** `docs/prd/M0-*.md`,
  `docs/prd/M1-*.md`, `docs/prd/M2-01-clipboard-files-report.md`,
  `docs/prd/DECISIONS-gate.md`, `docs/ci/budget-history.json`,
  `README.zh-CN.md`, `docs/*.zh-CN.md`, `docs/prd/INVENTORY.md`의 역사
  기준선 문구, `docs/prd/PRD-2-protocol.md`의 `airhand@f7d4a90` 기준선,
  `docs/prd/PRD-rest-categories.md` 부록 E의 게이트 전 `현재 식별자` 열,
  `M2-preconditions.md`/`M2-migration-design.md`의 역사 baseline 설명,
  `docs/prd/gen_inventory.py`의 역사 기준선 문구(`airhand@b853424`)와
  Android 소스 경로, `docs/prd/check_prd_consistency_v5.py`의 legacy 도메인
  리터럴 검사, `docs/architecture.md`의 Han 포함 라인(문자열 가드로 미변경).
- **검색·검증 안내:** `rg -n -i airhand docs README.md` 결과는 0건이 아니다.
  잔존 항목은 위 동결·D1·D4·호환·역사·외부·zh-CN 허용 목록으로 분류한다.
  W1 및 rename-gate 코드 변경이 main에 합류하면
  `python3 scripts/ci/check_rename_readiness.py --check --root .`와
  `rg`/검사 스크립트로 허용 목록 밖 잔존 0건을 재확인하고 이 보고서의
  CI/증거 절을 갱신한다.
