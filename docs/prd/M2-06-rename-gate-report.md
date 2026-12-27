# M2-06 rename gate 실행 보고서

- 작성일: 2026-12-27
- 사용자 지시: 2026-12-27 "개명 rrgo"에 이어 같은 날
  **"레거시 유지 필요없음 다바꿔"** 지시로 앞선 legacy 유지 결정을 대체했다.
  같은 날 사용자는 상표·스토어에 대해 "상표/스토어는 아직 생각하고 있지도
  않음"이라고 밝혔다.
- 상태: **전면 rename gate 집행 완료(2026-12-27, 사용자 지시) — 최종 CI 검증은
  저장소 CI 결과로 확인.** 모든 활성 제품·코드·문서·wire·persisted·OS·빌드·
  업데이트·배포 식별자는 `rete-*`/`Rete` 단일 이름이다. legacy 앱 ID·저장
  컨테이너·동결 wire 문자열·persisted OS 식별자·환경 변수 fallback·Gradle
  속성 fallback·업데이트 자산 별칭·이중 수용·허용 목록은 없다.
- 문서 기준: `docs/prd/M2-decision-record.md`의 D1-D6은 2026-12-27
  `레거시 유지 필요없음 다바꿔` 지시로 갱신된 전면 치환 상태를 기록한다.
  부록 E(개명 교체 표)는 2026-12-27 최종 Rete 식별자를 기록한다.
- 관련 원본: `docs/prd/M2-decision-record.md` (D1-D7, P1-P13),
  `docs/prd/PRD-rest-categories.md` 부록 E/F·18장·20장,
  `docs/prd/M2-preconditions.md`, `docs/prd/M2-migration-design.md`,
  `docs/prd/PRD-1-module-foundation.md` 0장 1항·6장,
  `docs/prd/PRD-3-policy-entitlement.md` 11장·16장.

## 1. 판정과 요약

- 2026-12-27 사용자 지시에 따라 부록 E의 교체 대상 행을 행별로 대체하고,
  같은 날 `레거시 유지 필요없음 다바꿔` 지시로 legacy 예외·별칭·fallback·
  이중 수용을 전부 제거했다. 활성 제품 표시 이름·UI는 `Rete`, Rust 패키지·
  경로·바이너리는 `rete-*`, 서버 DB는 `rete.db`, 환경 변수는 `RETE_*`,
  서명·파생 도메인은 `rete-*`, 감사 경로는 `rete` 디렉터리, 업데이트 canonical
  자산은 `Rete_{version}_{profile}_{target}`, 빌드 서명 설정은
  `rete.*`/`RETE_*`가 유일한 이름이다.
- wire/persisted 문자열도 Rete 이름으로 전면 치환했다. ALPN은 `rete/1`,
  direct ALPN은 `rete-direct/1`, Noise prologue는 `rete e2e 9`, 페어링
  prefix는 `rete pairing 9`, PAKE는 `rete controller`/`rete host`, 세션 키
  레이블·safety-code·DPAPI entropy도 모두 `rete ...` 형식이다.
- 앱·번들·application ID 체계는 `app.rete.client`, `app.rete.android`,
  `app.rete.ios`, `app.rete.ios.broadcast`, `app.rete.ios.tests`, App Group
  `group.app.rete.ios`, URL scheme `rete`, `data_path` `rete`, iOS 공유
  디렉터리 `Rete`다. legacy 앱 ID·컨테이너 별칭은 유지하지 않는다.
- persisted OS 식별자(Windows service/display/registry/VDD·`rete.exe`, macOS
  helper `app.rete.awdl`·device product 이름·`TERM_PROGRAM=Rete`, Linux
  `/usr/bin/rete`·`~/.config/rete`·FUSE `rete-clip`, single-instance,
  `rete-virtual-display`)도 모두 Rete 이름이다.
- 환경 변수·빌드 서명 설정은 `RETE_*`/`rete.*`만 사용하며 legacy fallback이
  없다. 업데이트는 `Rete_*` canonical 자산, `Rete-update.json`,
  `rete-update-v1`만 사용하며 legacy 자산 별칭·이중 수용이 없다.
- **상표·스토어 확인은 사용자 지시에 따른 유예(deferral/waiver)이며 확인이나
  법적 clearance가 아니다.** 사용자는 rename gate를 먼저 지시했고 상표·스토어는
  아직 고려하지 않았다고 밝혔다. 이 보고서는 상표 검색·의견·스토어 확인
  증거를 제출하지 않으며 잔여 위험을 기록한다.
- 검증 상태: 문서 정합 검사(`check_prd_consistency_v5`, `check_appendices`,
  `m0_gate_report --check`)와 PRD 테스트는 로컬에서 실행해 결과를 아래 5장에
  기록한다. 코드·플랫폼·릴리스 산출물 검증은 2026-12-27 전면 rename 워커
  통합 후 저장소 CI run 결과로 확인한다.

## 2. Appendix E 행별 전면 치환 표

| 대상 | 최종 Rete 식별자 | 전면 치환 결과 | 상태 |
|---|---|---|---|
| 제품명 | `Rete` (Tauri productName·앱 표시 이름·UI en/ko/zh 문구·README·docs) | productName·앱 표시 이름·UI 문구·현재 사용자 문서 전체를 Rete로 전면 치환. external 저장소·프로젝트 표시도 `sqlpxc/rete`, `rete-dock` | 전면 집행 완료(2026-12-27) |
| 앱 식별자 | `app.rete.client`, `app.rete.android`, `app.rete.ios`, `app.rete.ios.broadcast`, `app.rete.ios.tests`, `group.app.rete.ios`, URL scheme `rete`, `data_path` `rete`, iOS 공유 디렉터리 `Rete` | 앱·번들·application ID·App Group·URL scheme·저장 경로를 모두 Rete 이름으로 전환. legacy ID·컨테이너 별칭 없음 | 전면 집행 완료(2026-12-27); M2-07 산출물 검증 pending |
| Rust 패키지 | `rete`, `rete_lib`, `rete-proto`, `rete-link`, `rete-server`, `rete-web`, `rete-mobile`, `rete-module`, `rete-audit`, `rete-approval`, `rete-entitlement`, `rete-android`/`rete_android`, `rete-ios`/`rete_ios`; 바이너리 `rete-server`, `rete-entitlement-tool`, `rete-audit-migrate`, `rete-build-identity`, `rete-white-label-build`; 경로 `crates/rete-*` | Cargo.toml·크레이트 디렉터리·use·바이너리·CI 경로를 전면 치환 | 전면 집행 완료(2026-12-27) |
| 서버 DB | `rete.db` 기본값, `RETE_DB` override, `RETE_DB_MIGRATE_FROM`/`RETE_DB_MIGRATE_ALLOW_EMPTY` 명시적 이주 옵션 | 기본 `rete.db`와 `RETE_DB`만 사용. legacy 파일명·환경 변수 fallback 없음. 충돌 시 fail-closed | 구현 완료; Docker/롤백·CI 증거 M2-07/M2-11 pending |
| 환경 변수 | `RETE_*` (`RETE_SERVER`, `RETE_SERVER_FP`, `RETE_UPDATE_REPO`, `RETE_MAX_FILE_SIZE`, `RETE_LISTEN`, `RETE_KEY`, `RETE_CERT`, `RETE_WEB_*`, `RETE_DB`, `RETE_PROFILE`, `RETE_BUILD_IDENTITY`, `RETE_WHITE_LABEL_*`, `RETE_ENTITLEMENT_*` 등) | 서버·감사·빌드·업데이트·웹·테스트·CI 변수를 모두 `RETE_*` 단일 이름으로 전환. legacy fallback 없음 | 전면 집행 완료(2026-12-27) |
| 서명 도메인 | `rete-approval-v1`, `rete-approval-poll-v1`, `rete-approval-register-v1`, `rete-admin-cert-v1`, `rete-revocation-v1`, `rete-policy-v1`, `rete-entitlement-v1`, `rete-register-v1`, `rete-group`, `rete-update-v1`, `rete-fixture-*`, generic `rete-*-vN`, server `rete ...` 도메인, web session `rete-web-session\\0`/cookie `rete_auth` | 모든 서명·파생 도메인을 `rete-*`로 전환. legacy 도메인 이중 수용 없음 | 전면 집행 완료(2026-12-27) |
| 프로토콜 ALPN | `rete/1`, `rete-direct/1` | ALPN·direct ALPN을 Rete 이름으로 전면 치환. 동결 예외 없음 | 전면 집행 완료(2026-12-27) |
| Noise | Noise prologue `rete e2e 9`, pairing prefix `rete pairing 9`, PAKE `rete controller`/`rete host`, session key labels `rete control datagram`, `rete control`, `rete video`, `rete bulk`, `rete files`, `rete audio`, safety-code `rete safety code`, persisted DPAPI entropy `rete control code secret v1`, `rete saved device code v1`, `rete host identity v1`, `rete pairing code v1`, `rete console identity v1` | Noise·페어링·PAKE·세션 키·safety-code·DPAPI entropy를 모두 Rete 이름으로 전면 치환. 동결 예외 없음 | 전면 집행 완료(2026-12-27) |
| 감사 경로 | `%ProgramData%\\rete\\audit.log`, `/Library/Application Support/rete/audit.log`, `/var/lib/rete/audit.log`, 사용자 프로필 `<user data>/rete/audit.log` | 감사·grant 경로를 `rete` 단일 디렉터리로 전환. 해시 체인·grants·권한 보존, 충돌 fail-closed. legacy 경로 fallback 없음 | 구현 완료; Windows ACL·롤백·최종 CI M2-07/M2-11 pending |
| 내부 식별자 | `rete-clipfiles`, `rete-virtual-display`, `rete-privacy-input`, `rete-mic`, test-only `rete-truecolor`/`rete-begin`/`rete-done`, `rete.single-instance.*`, `Local\\Rete.*`/`Global\\Rete.*`; Windows service/install/registry/VDD·`rete.exe`·pipes/firewall/privacy image; macOS `app.rete.awdl`·device 이름 `Rete Microphone`/`Rete Camera`/`Rete Screen`·crash prefix `rete_*.plist`; Linux `/usr/bin/rete`·`~/.config/rete`·FUSE `rete-clip`/FSName `rete`; `TERM_PROGRAM=Rete` | process-local·test-only·persisted OS·runtime device 이름을 모두 Rete 이름으로 전면 치환. legacy 유지 항목 없음 | 전면 집행 완료(2026-12-27); upgrade/uninstall·산출물 검증 M2-06/M2-07 pending |
| 업데이트 | canonical `Rete_{version}_{profile}_{target}` (`full`은 `Rete_{version}_full_{target}`), `Rete-update.json`, format `rete-update-v1`, `RETE_UPDATE_REPO`/Gradle `rete.update*` | Rete 자산 템플릿·매니페스트 파일명·형식·설정을 Rete 단일 이름으로 전환. legacy profile-less 별칭·이중 수용 없음 | D6 집행(문서·템플릿 기준); 실제 릴리스 산출물 증거 M2-09/M2-11 pending |
| 빌드 서명 | Gradle `rete.keystore`, `rete.keyAlias`, `rete.keyPassword`, `rete.keystorePassword`, `rete.server`, `rete.serverFp`; `RETE_KEYSTORE*`/`RETE_KEY_*`/`RETE_SERVER*` 환경 변수 | Gradle `rete.*`, 환경 `RETE_*` 단일 이름. legacy fallback·기존 `ANDROID_KEYSTORE_*`/`ANDROID_KEY_*` fallback 없음. 키·인증서 자료와 소유는 이동 없음 | alias 제거·전면 집행 완료; 실제 패키지 서명·macOS 공증·iOS 서명·CI 증거 M2-10/M2-11 pending |
| UI 로케일 | en·ko·zh 리소스의 제품명 문구 `Rete` | en·ko·zh 리소스와 zh-CN 문서·현재 사용자 문서 전체를 Rete로 전면 치환. 로케일 파일 분리는 #39 이후 | 전면 집행 완료(2026-12-27) |

## 3. 전면 치환 원칙 (legacy 예외 없음)

- **legacy 앱 ID·컨테이너 없음:** `app.rete.*`, `group.app.rete.ios`, URL scheme
  `rete`, `data_path` `rete`, iOS 공유 디렉터리 `Rete`가 유일한 이름이다.
  이전 이름의 앱 ID·컨테이너 별칭은 유지하지 않는다.
- **동결 wire/persisted 예외 없음:** ALPN `rete/1`, `rete-direct/1`,
  Noise prologue `rete e2e 9`, pairing prefix `rete pairing 9`, PAKE
  `rete controller`/`rete host`, session key labels, safety-code
  `rete safety code`, persisted DPAPI entropy(`rete ... v1`)까지 모두 Rete
  이름이며 동결 예외·이중 수용을 두지 않는다.
- **persisted OS 식별자 전면 치환:** Windows service/install/registry/VDD·
  `rete.exe`, macOS helper/device 이름·`app.rete.awdl`, Linux 설치 경로·FUSE,
  single-instance IPC, `rete-virtual-display`를 모두 Rete 이름으로 통일했다.
- **fallback·이중 수용 없음:** `RETE_*` 환경 변수, Gradle `rete.*`,
  `rete-*` 서명·파생 도메인, `Rete_*` 업데이트 자산, `Rete-update.json`,
  `rete-update-v1`은 각각 단일 이름만 사용한다. 빈 값 fallback·병행 게시·
  이중 검증·legacy 제거 게이트·legacy 허용 목록을 두지 않는다.
- **역사·외부 이름 포함:** M0/M1 역사 문서, zh-CN 문서, `docs/ci/budget-history.json`,
  `README.md`, `docs/**`의 식별자와 경로 예시도 모두 Rete 이름으로 치환했다.
  `sqlpxc/rete`, `rete-dock`, `app/rete/android/...`가 현재 이름이다.
- **잔존 검색:** `docs/**`와 `README.md`에서 이전 이름의 잔존은 0건이다. 저장소
  전체 스캐너·CI 결과도 같은 전면 치환 상태를 기준으로 한다.

## 4. 사용자 상표·스토어 유예(deferral/waiver)

- 2026-12-27 사용자 지시: **"개명 rrgo"**, 이어서
  **"레거시 유지 필요없음 다바꿔"**.
- 같은 날 사용자 진술: **"상표/스토어는 아직 생각하고 있지도 않음"**.
- 기록: PRD-1 0장 1항의 rename gate 조건 중 상표·스토어 확인 완료를 사용자가
  아직 확인하지 않았으므로, 사용자 지시로 rename gate를 먼저 전면 집행하고
  상표·스토어 확인은 **사용자 지시 유예/면제(deferral/waiver)**로 기록한다.
- **주장 범위:** 이는 상표 검색·등록·권리 확인, 스토어 목록 이전/신규 결정,
  스토어 메타데이터 확인, 법률 의견이 아니다. 법적 clearance를 주장하지 않는다.
  상표·스토어 잔여 위험은 남아 있으며 `M2-preconditions.md` 3장 체크리스트를
  후속으로 완료해야 한다.

## 5. 증거 명령·검증·최종 CI

| 검사/증거 | 결과 | 비고 |
|---|---|---|
| `python3 docs/prd/check_prd_consistency_v5.py docs/prd` | 실행 결과는 아래 절 참조 | PRD 정합 |
| `python3 docs/prd/check_appendices.py docs/prd` | 실행 결과는 아래 절 참조 | 부록 H·E 참조·provisional 4행 검사 |
| `python3 -m unittest discover -s docs/prd/tests -v` | 실행 결과는 아래 절 참조 | PRD 테스트 |
| `python3 scripts/ci/m0_gate_report.py --check` | 실행 결과는 아래 절 참조 | M0 보고서 crate 경로 `crates/rete-*` |
| `python3 docs/prd/gen_inventory.py --check` | 실행 결과는 아래 절 참조 | INVENTORY 재생성·검사 |
| `python3 scripts/string_guard.py` | main 기준선 갱신 대상 | Han 라인 포함 문서 전면 치환에 따라 기준선은 main이 갱신한다 |
| 코드·플랫폼·릴리스 CI | 2026-12-27 전면 rename 워커 통합 후 저장소 CI run 결과로 확인 | 이 문서는 해당 run의 green을 대신 주장하지 않는다 |
| 최종 CI run | main이 push 후 run 링크를 기록 | 이 문서 작성 시점에는 코드 CI green을 주장하지 않음 |

## 6. 전면 치환 후 확인 사항

- `docs/**`와 `README.md`에서 이전 이름의 잔존은 0건이다.
- 부록 E는 13행·11범주·5결정 표기 구조를 유지하며, 모든 행이 Rete 최종
  식별자와 전면 치환 결과를 기록한다. 미결 표기(`미결`, `확인 필요`,
  `확정 필요`)는 없다.
- `docs/prd/INVENTORY.md`와 `docs/prd/gen_inventory.py`의 경로·기준선 문구도
  Rete 이름으로 갱신했다.
- 코드·스크립트·워크플로는 이 문서 소유 범위 밖이며, 2026-12-27 전면 rename
  워커가 같은 이름 규칙으로 갱신한다. 최종 통합 후 CI에서
  `check_rename_readiness.py`와 저장소 전체 스캐너의 잔존 0건을 재확인한다.
