# PRD 나머지 범주 (M2 범위 작성)

- 정본 상태: PRD-modularization.md(Draft 2.0, 2026-12-22 분리)는 유실로 처리한다(2026-12-23). 이 저장소의 PRD-1·2·3이 정본이며, 이 문서는 그 나머지 범주를 담는다.
- 2026-12-23 재작성 절: 본문(PRD-1·2·3)이 의존하는 유실 내용만 부록 E·F, 18장, 20장에 새로 적는다. 이 절들은 원본에 있었다고 주장하지 않는다.
- 2026-12-27 M2-E01 작성 절: M2 확산에 필요한 최소 내용으로 12장(제품·패키징), 13장(빌드·CI), 14장(초기 모듈 카탈로그), 17장(테스트 전략), 19장(M2 수용 기준)을 작성했다. PRD-1·2·3 원문은 복제하지 않고 참조하며, 사용자 결정 전 값이 필요한 항목은 값을 창작하지 않고 `docs/prd/M2-decision-record.md` §7 결정 추적표에 빈 값으로 둔다.
- 게이트 결정 G1~G8 유지. 개명은 2026-12-27 리브랜딩 게이트에서 Rete로 전면 수행했다(사용자 지시 `개명 rrgo`; 상표·스토어 확인은 사용자 지시로 유예). wire·persisted·OS·빌드·업데이트 식별자를 모두 legacy 예외 없이 Rete 이름으로 치환했다.

## 문서 범위

- 12장 제품·패키징: M2 프로필 패키징·설치/제거·프로필 교체·서명/공증 전제. 값이 미정인 플랫폼·포맷은 사용자 결정 대기로 표시한다.
- 13장 빌드·CI: 프로필 빌드·19셀 매트릭스·릴리스 파이프라인·서명/공증 단계·프로필 단계 M2 전환 규칙. M0 CI 게이트 항목은 M0-19, CI 게이트 원문은 `docs/ci/CI_GATES.md`가 원본이다.
- 14장 초기 모듈 카탈로그: PRD-1 7장 61종 표·매니페스트 표를 원본으로 가리키는 절이다. 표를 복제하지 않는다.
- 17장 테스트 전략: M0/M1 테스트는 각 이슈·`M1-gate-report.md`가 원본이며, 이 장은 M2 계약·산출물·마이그레이션 테스트 전략만 다룬다.
- 19장 수용 기준: PRD-3 16장 M2 행·게이트와 M2 진입 전제·범위 완료를 참조로 연결하며 PRD-1/2/3 원문을 복제하지 않는다.
- 부록 A (사유 코드 표시), 부록 B (판정 예시): 해당 단계에서 작성한다.
- 부록 H: PRD-1 부록 H로 이관·동결됐으며 이 문서에 없다.

## 12장. 제품·패키징 (M2 범위)

- 원본: 제품 원칙·프로필 정의는 PRD-1 0장 3항(G2)·2장·3장(P8)·7장, 단계·게이트는 PRD-3 16장 M2, 화이트라벨 설정은 이 문서 부록 F, 제품 결정은 `docs/prd/M2-decision-record.md` §4·§7이다. UI/UX 상세 규칙은 PRD-1 3장 P8과 기존 UI 문서를 참조하고 여기서 복제하지 않는다.
- 기준: M2는 **확산** 단계다. 기본판은 단일 full 바이너리(G2)이고 컴파일 제거는 controller/agent/테스트 빌드에만 적용한다. 프로필·브랜드별 코드 포크는 두지 않는다. 패키지 신원은 M2-05/M2-06 단일 출처(`client/build-identity.json` + 개명 집행 결과)에서 읽고, 프로필 ID 자산명은 M2-09의 canonical `Rete_{version}_{profile}_{target}`·`Rete-update.json`·`rete-update-v1`만 사용한다.

### 12.1 프로필별 패키징 (현재 산출물 기준선)

아래 표의 "현재 산출물"은 2026-12-27 저장소 `.github/workflows/release.yml`·`docs/building.md`·`docs/ios.md`의 사실이다. **M2에서 게시·검증할 프로필별 대상 플랫폼·포맷·설치 범위의 최종 확정은 사용자 결정 대기**이며, 결정 전에는 이 기준선을 임시 기준으로 사용하고 값을 창작하지 않는다(`M2-decision-record.md` §7).

| 프로필 | 목적·포함 규칙 | 현재 산출물·포맷 | M2 담당 |
|---|---|---|---|
| `full` | 기본 배포. 단일 full 바이너리, 기능 60종 무료 | Windows x64 NSIS `Rete_<version>_<profile>_windows-x64-setup.exe`; macOS arm64/x64 DMG `..._macos-<arch>.dmg`; Linux x64/arm64 deb `..._linux-<arch>.deb`; Android APK `..._android.apk`; iOS IPA `..._ios-unsigned.ipa`; relay server tarball/zip; `rete-server`·`rete-web` Docker 이미지 | 기존 파이프라인 유지·M2-10 서명/공증 반영 |
| `controller` | 최소 권한·스토어 심사. 호스트 전용 코드 제외(PRD-1 7장 시드) | 데스크톱 3셀 빌드·산출물 검사 대상. 모바일은 `controller-android`·`controller-ios` 시드 계산 셀로 검증. 현재 release.yml은 `full` 프로필만 게시 | M2-08이 프로필 패키징 파이프라인을 확장; 게시 범위는 §12.4 대기 |
| `agent` | 최소 권한·스토어 심사. agent 시드 밖 모듈 제외 | 데스크톱 3셀 빌드·산출물 검사 대상. 현재 release.yml은 `full` 프로필만 게시 | M2-08; 게시 범위는 §12.4 대기 |
| `relay`·`web-console` | 서버·웹 콘솔 시드 | M0-17 19셀의 시드 계산 4셀(`controller-android`, `controller-ios`, `relay-server`, `web-console-web-server`); 서버 산출물·Docker 이미지 | M2 패키징 대상 확장 여부는 §12.4 대기; M2-11 증거 |

- 프로필 패키징은 M2-08 소유다. M2-08은 M0-17 19셀의 `full`·`controller`·`agent` 데스크톱과 controller 모바일 스토어 심사 근거 범위를 넘지 않는 범위에서 프로필별 산출물을 만들고, 각 산출물의 프로필·플랫폼·포함 시드·이름·설정 출처·서명/공증 상태를 패키징 매니페스트에 기록한다.
- 프로필 간 산출물 덮어쓰기 0건, 프로필별 자산명 충돌 0건이어야 한다(M2-09). 패키지 신원·이름은 M2-05/M2-06 단일 출처를 따르며 두 번째 기본 원본을 만들지 않는다.

### 12.2 설치·제거

- **Windows**: NSIS 설치 프로그램은 전체 사용자 설치(서비스 등록) 또는 현재 사용자 설치를 제공한다. 제거는 `rete.exe --uninstall`와 설치 프로그램 제거 경로가 서비스·시작 항목·가상 디스플레이·게임패드 드라이버 등 매니페스트 `assets`/`services` 항목을 함께 정리한다. `hooks.nsh`·`windows/vdd`·`usbip` 자산은 M2-03 자산/서비스 수명주기와 M2-08 패키징이 공동 검증한다.
- **macOS**: DMG의 `Rete.app`을 Applications로 복사한다. 로그인 항목·헬퍼(`app.rete.awdl`)·권한은 앱 제거/재설치 시 정리되며, M2-10 공증·서명 후 quarantine 우회 없이 실행된다. 미서명 빌드 안내는 M2-10이 갱신한다.
- **Linux**: deb 패키지는 `/usr/bin/rete`와 트레이·오디오·GStreamer 의존성을 설치하고 제거 스크립트(`linux/prerm`)가 서비스·자산을 정리한다. 설정·데이터 경로는 `rete` 이름을 사용하고 제거가 데이터를 임의 삭제하지 않는다.
- **Android**: 같은 signing key로 서명된 APK만 기존 설치를 덮어쓴다. 릴리스 워크플로는 키 시크릿이 없으면 일회용 디버그 키로 서명하고 경고를 남기므로, M2-10은 출하 산출물에서 조용한 대체를 허용하지 않는 정책을 적용한다.
- **iOS**: M2-10이 실제 Apple 서명 IPA를 만든다. App Group(`group.app.rete.ios`)·Broadcast 확장·URL scheme `rete`를 포함하며, 서명되지 않은 IPA의 재서명 안내를 갱신한다.
- **서버·웹**: relay server는 `data/` 옆 `rete.db`·인증서를 보존하고, Docker volume 업그레이드 전 `data/` 백업을 안내한다(PRD-3 11장, `docs/deploy.md`). 웹 콘솔은 `rete-web` 이미지로 배포한다.
- 공통: 모듈 비활성화는 데이터를 지우지 않는다(PRD-1 7장 `data_retention`). 삭제는 `data_retention` 정책과 사용자 명시 동작으로만 한다. 자산·서비스 설치는 매니페스트 선언을 따르고 프로필 교체 시 잔존 자산 제거 책임은 설치 프로그램에 있다.

### 12.3 프로필 교체·업데이트

- 프로필 교체(예: full ↔ controller/agent) 시 이전 프로필의 전용 자산·서비스·권한 선언이 남지 않아야 하며, 이는 M2-03 자산/서비스 구현과 M2-08 패키징·M2-07 데이터 검증의 공동 증거로 고정한다.
- 업데이트 자산은 프로필 ID를 포함하고 클라이언트는 컴파일된 프로필의 자산만 선택하며 다른 프로필 자산을 거부한다(M2-09). 매니페스트는 `Rete-update.json`·`rete-update-v1`만 사용하고 legacy 별칭·이중 수용은 없다(D6).
- 서명·공증은 M2-10이 소유한다: macOS Developer ID 서명·Hardened Runtime·notarytool 공증·stapling, iOS 실제 서명 IPA. 자격 증명 누락 시 조용히 ad-hoc/unsigned로 게시하지 않는다. 키 자료는 저장소·문서에 두지 않는다(부록 F).

### 12.4 사용자 결정 대기 (값 비움)

- 프로필별 패키징 대상 플랫폼·패키지 포맷·설치 범위(어느 프로필을 어느 플랫폼에 M2 게시·검증할지) — M2-E01·M2-08.
- 패키지 아이콘·설치 문구의 브랜드/제품 결정(부록 F·P8 범위 내) — M2-08.
- 화이트라벨 지원 플랫폼 범위는 2026-12-26 P3(데스크톱 Windows·macOS·Linux `full`·`controller` 우선, 모바일 후속)로 수락됐고 M4 우선 출하 범위를 뜻한다. 값과 상태는 `M2-decision-record.md` §4·§7이 원본이다.

## 13장. 빌드·CI (M2 범위)

- 원본: M0 CI 게이트 항목·게이트 denominator는 M0-19와 `docs/ci/CI_GATES.md`, `scripts/ci/gates.py`, `scripts/ci/run_gates.py`, `.github/workflows/ci.yml`이 원본이다. 프로필 시드 규칙·단계표는 PRD-1 7장, 릴리스 파이프라인은 `.github/workflows/release.yml`, 빌드·서명 설정은 `docs/building.md`·`docs/ios.md`가 원본이다. 이 장은 M2가 그 위에 얹는 변경과 순서만 규정한다.

### 13.1 프로필 빌드

- 프로필은 Rust Cargo feature(`profile-controller`, `profile-agent`), 프런트엔드 profile 환경, macOS `Info.<profile>.plist`에서 하나의 권위 값으로 해석한다. 입력이 충돌하면 혼합 빌드 대신 빌드를 실패시킨다. 화이트라벨 plan이 있으면 그 profile이 우선한다. 단일 full 바이너리(G2)를 유지하고 controller/agent에만 컴파일 제거를 적용한다.
- 19셀 프로필 매트릭스는 `scripts/ci/runner_split.json`과 `crates/rete-module/seeds/profile_matrix.json`에 동결된다(빌드 15셀 + 시드 계산 4셀, 게이트 강도 6셀 = `test-no-terminal-*`·`test-no-mic-*`, 유예 13셀). M2-08은 controller 데스크톱 3셀·agent 데스크톱 3셀·테스트 빌드 6셀의 산출물 검사 0건을 M2 게이트 차단 조건으로 강제하고, 매트릭스 셀 강도·카운트·오라클을 일관되게 갱신한다.

### 13.2 프로필 단계 M1→M2 동기화 규칙

- **선언 시점 규칙**: 프로필 단계표의 현재 단계는 PRD-1 7장의 "단계 전진은 릴리스 게이트에서 현재 단계를 갱신해 선언한다"를 따른다. 즉 M2 릴리스 게이트(PRD-3 16장 M2 게이트 5항목 + M2 진입 전제 + 범위 완료, M2-11 보고서)의 통과 선언과 함께 M2로 갱신한다. 구체적으로 어느 커밋/PR에서 선언할지의 사용자 결정은 `M2-decision-record.md` §7에 대기로 두며, 결정 전까지 저장소의 현재 단계는 M1이다. 게이트 통과 전에 M2로 앞당겨 표기하지 않는다.
- **갱신 산출물(같은 변경에서 동기화)**:
  1. `docs/prd/PRD-1-module-foundation.md` 7장 프로필 단계표 5개 프로필의 `현재 단계`를 M2로 갱신한다. `generate_profile_matrix.py`가 이 표를 파싱하므로 표가 단일 원본이다.
  2. `python3 crates/rete-module/scripts/generate_profile_matrix.py`를 실행해 `crates/rete-module/seeds/profile_matrix.json`의 root `stage`, `profile_stages`, 각 셀 `stage`를 재생성하고 `--check` 드리프트 0을 확인한다.
  3. `crates/rete-module/src/profile.rs`의 `CURRENT_STAGE`를 `Stage(2)`로 갱신하고, `crates/rete-module/tests/profile_matrix.rs`·`crates/rete-module/scripts/test_m0_17_harness.py` 등 M1 값을 고정한 테스트 기대를 같은 변경에서 갱신한다. 역사적 보고서(`crates/rete-module/reports/m0-17-provisional-matrix.json`)는 재생성 대상이 아니며 역사 스냅샷으로 유지한다.
  4. `python3 crates/rete-module/scripts/generate_seed_manifests.py --check`, `generate_registry_bindings.py --check`, `generate_profile_matrix.py --check`, `python3 crates/rete-module/scripts/test_m0_17_harness.py`, `python3 scripts/ci/run_profile_matrix.py --validate-contract --root .`, `cargo test -p rete-module`을 통과시키고 M2-11 게이트 보고서에 기록한다.
- **효과**: 단계 필터는 신규 모듈에만 적용되므로(PRD-1 7장) M2 전환은 신규 진입표 M3+ 모듈을 아직 시드에 넣지 않고 기존 모듈 시드도 바꾸지 않는다. M2-08·M2-11은 이 동기화를 중복 수행하지 않고 한 이슈에서 수행 결과를 공유한다.

### 13.3 릴리스 파이프라인·서명/공증 단계

현재 `release.yml`은 태그 `vX.Y.Z`/`vX.Y.Z-rc.N` 푸시로 동작하며 `prepare`(태그 파싱, `RETE_SERVER` 확인, 업데이트 공개키 검사·테스트, 버전 기록) → 플랫폼 빌드(Windows x64, Linux x64/arm64, macOS arm64/x64, Android, iOS, server Linux/Windows, Docker) → `release`(산출물 수집, `sign-update.mjs sign`로 `Rete-update.json` 서명, `SHA256SUMS.txt`, 릴리스 노트, GitHub Release 게시) 순서다. 기본 `RETE_PROFILE`/`RETE_BUILD_PROFILE`은 `full`이고 프로필별 릴리스 잡은 두 값을 함께 덮어쓴다.

M2 릴리스 파이프라인은 다음을 추가·갱신한다.

| 단계 | M2 요구 | 담당 |
|---|---|---|
| 프로필 빌드·패키징 | 프로필별 빌드(`RETE_PROFILE`=`RETE_BUILD_PROFILE` 일치)와 산출물 수집; 12장 기준선 형식 유지, 프로필별 대상 확정은 사용자 결정 대기 | M2-08, M2-09 |
| 산출물 검사 게이트 | controller/agent 데스크톱 3셀·테스트 빌드 6셀 산출물 검사 0건을 CI 차단으로 승격; 독립 오라클·diff·음성 테스트 | M2-08 |
| 식별자 단일 출처 검사 | `check_identity_single_source.py --check`를 CI 게이트로 유지·확장(현재 14게이트 denominator), 개명 후 재검증 | M2-05, M2-06 |
| 데이터 마이그레이션 검증 | `rete.db`·`rete` 감사 경로 명시적 이주·롤백 테스트를 CI에 연결 | M2-07 |
| capability 계약 테스트 | 호환 매트릭스·광고·거부·세션 모드 계약 테스트를 CI 테스트 작업에 연결 | M2-04 |
| 업데이트 자산·서명 | `Rete_<version>_<profile>_<target>` 자산명, `Rete-update.json`·`rete-update-v1`, 프로필별 선택·교차 프로필 거부, `SHA256SUMS.txt`·릴리스 노트 일치 | M2-09 |
| macOS 서명·공증 | Developer ID Application 서명, Hardened Runtime·entitlements 유지, `notarytool` 공증, 앱/dmg 티켓 stapling, `codesign`·`spctl`·`stapler` 검증 | M2-10 |
| iOS 서명 | Apple Developer 계정 서명 IPA(앱·Broadcast 확장·App Group 프로비저닝), `TEAM_ID`·`EXPORT_METHOD` 시크릿 주입, 업로드/제출 여부는 사용자 결정 대기 | M2-10 |
| 자격 증명 누락 정책 | 서명·공증·Android 키 자격 증명이 없을 때 조용히 ad-hoc/unsigned/debug 키로 게시하지 않고 실패 또는 명시 경고 정책 적용; 키 자료 비커밋 | M2-10 |
| 파이프라인 일관성 | 프로필별 릴리스 잡이 자산명·매니페스트·체크섬·노트를 같은 규칙으로 생성하고 서로 덮어쓰지 않음 | M2-08, M2-09, M2-10 |

- CI 게이트 계약: `scripts/ci/gates.py`·`run_gates.py`·`.github/workflows/ci.yml`·`docs/ci/CI_GATES.md`의 14게이트 denominator를 유지하고 M2가 추가·확장하는 검사는 같은 계약(의도적 위반 재현 테스트, 최종 커밋 증거)으로 등록한다. 기존 게이트 삭제·약화, 기준선(`scripts/string_guard_baseline.tsv`) 재생성, 미측정 CI 예산의 PASS 주장은 금지한다.
- 릴리스 서명·공증의 실제 CI 실행 링크와 산출물 번들·패키징 매니페스트는 M2-10·M2-11 증거로 남긴다. 이 장은 실행 완료를 주장하지 않는다.

## 14장. 초기 모듈 카탈로그 (원본 참조)

- 모듈 목록과 `kind`·`roles`·역할별 `platforms`, 매니페스트 잔여 필드, 스키마 전 필드 값·기본값, 감사 이벤트 대응, `role_code_paths`, 부록 H 의존·신규 모듈 진입표는 **PRD-1 7장과 PRD-1 부록 H가 원본**이다. 이 장은 목록을 복제하지 않는다.
- 총 61종 = 분해 후 기존 48종(Core 8, Shared 7, Optional 20, Platform 9, Server 4) + 신규 12종 + 유료 상품 모듈 `ui.branding` 1종이다(기능 60종 무료 + 유료 1종). 인벤토리 분모와 미매핑 0건 기준은 PRD-1 4장과 `docs/prd/INVENTORY.md`가 원본이다.
- M2 범위는 **기존 Optional 20종**의 전부 런타임·매니페스트 등록 완성(M2-02)이다. 신규 12종은 진입표 단계(M3+ 신규, `ui.branding` M4) 도달 전까지 시드에 넣지 않으며, `ui.branding` 상품 토큰·테마 경로는 M4다. 61종 표 자체는 M2에서 바꾸지 않고, 웹 콘솔 Controller Web 표기 미확인 5개 항목(`media.mic`·`media.camera`·`input.gamepad`·`app.remote`·`session.direct`)은 P9에 따라 M2-04 검증 완료 전까지 표를 유지한다.
- 화이트라벨 빌드는 모듈이 아니라 빌드 설정이므로 61종 수에 넣지 않는다(부록 F).

## 17장. 테스트 전략 (M2 범위)

- 원본·경계: M0 테스트 항목은 각 M0 이슈 수용 기준과 `M0-gate-report.md`, M1 테스트는 PRD-3 15장과 `docs/prd/M1-gate-report.md`가 원본이다. 이 장은 M2가 추가·강화하는 테스트 전략만 규정하고 기존 테스트를 복제하지 않는다. 기여자 테스트 명령은 `docs/development.md`, CI 게이트 재현은 `docs/ci/CI_GATES.md`를 따른다.
- 원칙: 수용 기준마다 추적 가능한 테스트를 둔다. 건너뜀·미실행 테스트를 통과로 세지 않는다. 게이트 검사는 독립 오라클·diff·양성 포함·음성 실패 테스트를 함께 두며, 테스트 자체가 자기참조가 되지 않게 한다. 최종 커밋 지문에서 명령을 다시 실행하고 결과·CI 링크·산출물 경로를 M2-11 보고서에 남긴다.

| 영역 | M2 테스트 전략 | 원본·근거 | 담당 |
|---|---|---|---|
| Capability 계약 | PRD-2 8장 호환 매트릭스 전 셀(구버전/신버전 명시 거부·협상), 광고·비활성 비트·`CapabilityUpdate`, 모듈 거부 사유·정보량 제한, SessionMode × 모듈 허용 매트릭스, ModuleStandalone coarse/상세, envelope 합성 3종, 기존 Optional 20종 세션 경로. 각 테스트를 PRD-2 절·모듈·프로필/역할/플랫폼·판정 입력에 매핑하는 추적표 작성; 건너뜀 0건 | PRD-3 16장 M2 게이트, PRD-2 8장, M0-13~16, M2-01 | M2-04 |
| 산출물 검사 | controller 데스크톱 3셀·agent 데스크톱 3셀·테스트 빌드 6셀 전용 의존성·chunk·권한·심볼·문자열·action 문자열 0건. `full` 대비 diff 독립 오라클, 양성 포함 검사, 공유 의존성 잔존 분류, 스토어 권한 대조, 누락 셀·제거 facet 음성 테스트로 실제 실패 확인 | PRD-1 2장·7장, M0-17, PRD-3 16장 M2 게이트 | M2-08 |
| 리브랜딩 데이터 마이그레이션 | 서버 DB `rete.db`·`RETE_DB` 명시적 이주(`--migrate-db`·`RETE_DB_MIGRATE_FROM`)의 멱등성·롤백·충돌 fail-closed·키/코드/WAL 보존; 감사 `rete` 경로·해시 체인·`grants.log`·권한 보존·부분 쓰기·잠금·롤백; Windows/macOS/Linux 설정·데이터·비활성 모듈 데이터; `RETE_*` env·`rete-*` 도메인 단일 이름; 내부·OS·persisted 식별자. 픽스처·음성 테스트 포함 | PRD-1 7장, PRD-3 11장·형식 동결표, `M2-migration-design.md`, 부록 E | M2-07 |
| 식별자 단일 출처·개명 | `scripts/ci/check_identity_single_source.py --check`·`test_identity_single_source.py` 확장(기본 신원·Tauri fallback·`white_label.rs` `BASE_*`·모바일/web 파생·iOS/Android·릴리스 이름·하드코딩 리터럴). 중복 리터럴 주입·생성물 불일치·검사기 누락 음성 테스트. `check_rename_readiness.py`는 preflight/informational이며 CI 게이트 승격 여부는 M2-05가 결정 | PRD-3 16장 M2 게이트, 부록 E·F, `M2-preconditions.md`, #33 | M2-05, M2-06 |
| 등록·소비자 필드 | 기존 Optional 20종 누락·중복 0건 및 facet 제거 음성 테스트; `settings_schema`/`settings_version`/`data_version`/`migration` 성공·실패 롤백·비활성 모듈 데이터·다운그레이드 선언; 서명 매니페스트 정상·변조/불일치 시 미적용·`temporarily_unavailable`·감사; `assets`/`services` 설치·제거·프로필 교체 잔존 제거; `data_retention`(기본 `KeepOnDisable`)과 `shared_data` M2 소비자(주소록·레이아웃); `lifecycle_hooks` seed 선언·프로덕션 invocation 통합 및 M4 `OnEntitlementExpire` 회귀 없음 | PRD-1 7장 소비자 없는 필드 표·매니페스트 규칙, PRD-3 16장 M2 내용, 결정 D7 | M2-02, M2-03 |
| 프로필 패키징·업데이트 | 프로필별 패키징 매니페스트·시드·산출물 이름, 설치/제거·프로필 교체 잔존 자산 제거 테스트; 업데이트 자산명 프로필 간 충돌 0건, 데스크톱·Android·iOS가 자기 프로필 자산만 선택·다른 프로필/타깃 거부, 매니페스트 변조 거부, `SHA256SUMS.txt`·릴리스 노트·`sign-update.mjs` 이름 일치, 화이트라벨 브랜드/프로필/채널/키 거부 회귀 없음 | PRD-1 0장 G2·7장, PRD-rest 12장, 부록 E·F, M4 #33 | M2-08, M2-09 |
| 서명·공증 | macOS: `codesign --verify --deep --strict --verbose=2`, `spctl --assess --type execute --verbose=4`, `xcrun stapler validate`, `notarytool log`, quarantine 우회 없는 클린 설치·실행. iOS: `codesign -dv`, `security cms -D`, App Group·entitlement 검증, 기기/시뮬레이터 설치·실행 증거. 자격 증명 누락 시 실패/명시 경고 테스트 | PRD-3 16장 M2 게이트, M2-10, `docs/ios.md` | M2-10 |
| CI 연결·증거 | 위 테스트를 `ci.yml` 작업·`scripts/ci/gates.py`·`docs/ci/CI_GATES.md`에 등록하고 음성 재현 테스트를 둔다. 최종 커밋에서 `run_gates.py`, 19셀 매트릭스, `cargo test --workspace`, client·Android·iOS 테스트와 PRD 검사(v5·appendices·unittest·inventory·m0 gate report)를 재실행해 결과를 기록한다. v5 FAIL 0은 닫힘 근거가 아니다 | `docs/ci/CI_GATES.md`, M0-19, M2-11 | M2-05, M2-08, M2-09, M2-11 |

- 현재 한계·이관: `scripts/mobile/white-label-config.test.mjs`는 resolver만 검증하며 현재 CI 연결이 없고, Android Gradle/Xcode 소비 배선은 실제 빌드로만 검증된다. `python3 docs/prd/gen_inventory.py --check`는 clean checkout에서 `client/src/lib/riv_web.wasm` 선행 생성이 필요하다. 이 한계는 해당 M2 이슈가 해소하거나 최종 증거에 명시한다.


## 부록 E. 개명 교체 표 (2026-12-23 재작성)

개명 게이트(0장 1항)에서 전면 교체한 식별자다. 2026-12-23에 저장소 코드를 검색해 작성했고, 2026-12-26 사용자 수락으로 기존 미결 행의 값을 확정했다. 선택·근거·영향·소유자는 `docs/prd/M2-decision-record.md`에 기록하고, M2 관련 행의 추적 상태는 같은 문서 §7 결정 추적표에 모은다. **2026-12-27 사용자 지시(`개명 rrgo`, `레거시 유지 필요없음 다바꿔`)로 rename gate를 전면 집행했다.** 상표·스토어 확인은 사용자가 아직 확인하지 않아 사용자 지시로 유예(deferral/waiver)했으며 법적 clearance를 뜻하지 않는다(집행 결과·증거는 `docs/prd/M2-06-rename-gate-report.md`). 이 표의 `현재 식별자` 열은 2026-12-27 최종 Rete 식별자이며, legacy 예외·이중 수용·병행 별칭은 없다.

| 대상 | 현재 식별자 (2026-12-23 확인 위치) | 개명 후 값 | 교체 방식 |
|---|---|---|---|
| 제품명 | `Rete` (client/src-tauri/tauri.conf.json productName), UI 문구 `Rete` (client/src/locales/en.ts, ko.ts) | `Rete` | 2026-12-27 전면 치환 완료: 표시 이름·UI en·ko 문구를 모두 Rete로 치환. zh 리소스는 #39에서 제거. 앱 표시 이름도 Rete |
| 앱 식별자 | Tauri `app.rete.client` (client/src-tauri/tauri.conf.json), Android `app.rete.android` (android/app/build.gradle.kts namespace·applicationId), iOS `app.rete.ios`·`app.rete.ios.broadcast`·`app.rete.ios.tests`, App Group `group.app.rete.ios`, URL scheme `rete`, `data_path` `rete` | `app.rete.*`, `group.app.rete.ios`, URL scheme `rete`, `data_path` `rete` | 2026-12-27 전면 치환 완료: 앱·번들·application ID·App Group·URL scheme·데이터 경로·iOS 공유 디렉터리를 모두 Rete 이름으로 변경. legacy 앱 ID·컨테이너 별칭은 유지하지 않는다 (결정 기록: M2-decision-record.md) |
| Rust 패키지·라이브러리 | `rete`·`rete_lib` (client/src-tauri), `rete-proto`, `rete-link`, `rete-server`, `rete-web`, `rete-mobile`, `rete-android`·`rete_android` (android/native), `rete-ios`·`rete_ios` (ios/native) | `rete`·`rete_lib`, `rete-proto`, `rete-link`, `rete-server`, `rete-web`, `rete-mobile`, `rete-android`·`rete_android`, `rete-ios`·`rete_ios`, `rete-module`, `rete-audit`, `rete-approval`, `rete-entitlement` | 2026-12-27 전면 치환 완료: Cargo.toml·경로·use·바이너리(`rete-server`, `rete-entitlement-tool`, `rete-audit-migrate` 등)를 모두 Rete 이름으로 치환 |
| 서버 DB 파일 | `rete.db` (server/src/codes.rs:480, server/src/main.rs:140) | `rete.db` | 2026-12-26 결정 A(`docs/prd/M2-decision-record.md` D2), 2026-12-27 전면 치환: 기본 `rete.db`와 `RETE_DB` override만 사용하며 legacy 파일명·환경 변수 fallback이나 이중 수용은 없다. D2 구현 반영(최종 CI 증거 M2-07/M2-11 대기) |
| 환경 변수 | `RETE_SERVER`, `RETE_SERVER_FP`, `RETE_UPDATE_REPO`, `RETE_MAX_FILE_SIZE`, `RETE_LISTEN`, `RETE_KEY`, `RETE_CERT`, `RETE_WEB_CERT`, `RETE_WEB_IDENTITY`, `RETE_REQUIRE_HW_TEST` 등 `RETE_*` | `RETE_*` (예: `RETE_SERVER`, `RETE_SERVER_FP`, `RETE_UPDATE_REPO`, `RETE_MAX_FILE_SIZE`, `RETE_LISTEN`, `RETE_KEY`, `RETE_CERT`, `RETE_DB`) | 2026-12-27 전면 치환: 서버·감사·빌드·업데이트·웹 변수를 모두 `RETE_*` 단일 이름으로 사용하며 legacy fallback·병행 수용은 없다 |
| 서명·파생 도메인 문자열 | `rete-approval-v1`, `rete-approval-poll-v1`, `rete-approval-register-v1`, `rete-admin-cert-v1`, `rete-revocation-v1`, `rete-policy-v1`, `rete-entitlement-v1`(상품 토큰, M4에서 확정), `rete-register-v1`, `rete-group`, `rete-update-v1`, `rete-fixture-*` | `rete-approval-v1`, `rete-approval-poll-v1`, `rete-approval-register-v1`, `rete-admin-cert-v1`, `rete-revocation-v1`, `rete-policy-v1`, `rete-entitlement-v1`, `rete-register-v1`, `rete-group`, `rete-update-v1`, `rete-fixture-*` 등 `rete-*-v1` | 2026-12-27 전면 치환: 모든 서명·파생 도메인은 `rete-*` 단일 이름이며 legacy 도메인 이중 수용은 없다(PRD-1 6장) |
| 프로토콜 ALPN | `rete/1` (crates/rete-proto/src/lib.rs:54), direct ALPN `rete-direct/1` | `rete/1`, `rete-direct/1` | 2026-12-27 전면 치환 완료: wire ALPN도 Rete 이름이며 동결 예외나 legacy ALPN은 없다 |
| Noise prologue·페어링 문자열 | `rete e2e 9`, `rete pairing 9`, PAKE `rete controller`/`rete host`, 세션 키 레이블, safety-code, persisted DPAPI entropy(PRD-1 0장 1항·M0-22 실측) | `rete e2e 9`, `rete pairing 9`, `rete controller`, `rete host`, `rete control datagram`, `rete control`, `rete video`, `rete bulk`, `rete files`, `rete audio`, `rete safety code`, DPAPI entropy `rete ... v1` | 2026-12-27 전면 치환 완료: Noise·페어링·PAKE·세션 키·safety-code·DPAPI entropy까지 모두 Rete 이름이며 동결 예외나 legacy 문자열은 없다 |
| 감사 로그 경로 (M1 설계) | `%ProgramData%\rete\audit.log`, `/Library/Application Support/rete/audit.log`, `/var/lib/rete/audit.log`, 사용자 프로필 `<user data>/rete/audit.log` (PRD-3 형식 동결표) | `%ProgramData%\rete\audit.log`, `/Library/Application Support/rete/audit.log`, `/var/lib/rete/audit.log`, 사용자 프로필 `<user data>/rete/audit.log` | 2026-12-26 결정 A(`docs/prd/M2-decision-record.md` D3), 2026-12-27 전면 치환: 감사·grant 경로는 `rete` 단일 이름이며 해시 체인·grants·권한을 보존한다. legacy 경로 fallback·이중 수용은 없다. D3 구현 반영(최종 CI 증거 M2-07/M2-11 대기) |
| 내부 식별자 | `rete.single-instance.{}`, `rete-clipfiles`, `rete-virtual-display`, `rete-privacy-input`, `rete-truecolor`, `rete-begin`, `rete-done`, `rete.exe`, `/usr/bin/rete`, `app.rete.awdl`, `ROOT\RETEVIRTUALDISPLAY\0000`, `rete-clip` 등 | `rete-*`/`rete.*` (예: `rete-clipfiles`, `rete-virtual-display`, `rete-privacy-input`, `rete-truecolor`, `rete-begin`, `rete-done`, `rete.exe`, `/usr/bin/rete`, `app.rete.awdl`, `ROOT\RETEVIRTUALDISPLAY\0000`, `rete-clip`) | 2026-12-27 전면 치환: thread 이름·test-only 마커·Windows service/registry/VDD·macOS helper/device·Linux FUSE/설치 경로·single-instance·DPAPI를 모두 `rete-*`/`Rete`로 통일. legacy 유지 항목은 없다 (결정 기록: M2-decision-record.md) |
| 업데이트 설정·자산명 | `RETE_UPDATE_REPO`, Gradle 속성 `rete.updateRepo`·`rete.updatePublicKey`·`rete.repo`, 자산명 규칙 `Rete_{version}_{profile}_{target}` | `RETE_UPDATE_REPO`/`rete.updateRepo`·`rete.updatePublicKey`·`rete.repo`, canonical `Rete_{version}_{profile}_{target}`, 매니페스트 `Rete-update.json`, 형식 `rete-update-v1` | 2026-12-26 결정 A(`docs/prd/M2-decision-record.md` D6), 2026-12-27 전면 치환: `Rete_*` 프로필 자산·`Rete-update.json`·`rete-update-v1`만 사용하며 legacy 자산 별칭·이중 수용은 없다 |
| 빌드 서명 설정 | Gradle 속성 `rete.keystore`·`rete.keyAlias`·`rete.keyPassword`·`rete.keystorePassword`·`rete.server`·`rete.serverFp`, 환경 변수 `RETE_*` | `rete.*`/`RETE_*` | 2026-12-26 결정 A(`docs/prd/M2-decision-record.md` D5), 2026-12-27 전면 치환: `rete.*`/`RETE_*` 단일 이름만 사용하며 legacy fallback은 없다. 서명 키·인증서 자료 값·소유 불변 |
| UI·로케일 문자열 | en·ko 리소스의 제품명 문구 | `Rete` | 2026-12-27 전면 치환: en·ko·zh 리소스와 사용자 문서를 Rete로 치환한 뒤 #39에서 zh 리소스·zh-CN 문서를 제거. 로케일 파일 분리는 중국어 제거 완료 후다(PRD-3 16장) |

## 부록 F. 화이트라벨 빌드 설정 (2026-12-23 재작성, M4 설계·코어 구현, 클라이언트 통합 미결)

이 부록의 M2 관련 항목(지원 플랫폼 범위 P3, 브랜드 유지 P2, 키·서명·계정 P4·P5·P7, M2 단일 출처 전제)의 추적 상태는 `docs/prd/M2-decision-record.md` §7 결정 추적표에 함께 기록한다. 수락된 결정 값은 이 부록과 §4가 원본이고, 미수락 값은 창작하지 않는다.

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
- 프로토콜: wire 문자열(ALPN `rete/1`, `rete-direct/1`, Noise prologue, 페어링 문자열, persisted DPAPI entropy 등 PRD-1 0장 1항의 식별자)은 브랜드별로 바꾸지 않는다. 다른 브랜드 빌드끼리도 프로토콜은 호환된다.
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

## 19장. 수용 기준 (M2 범위)

- 원본: M2의 내용·게이트는 **PRD-3 16장 M2 행**이 원문이고, 프로필 매니페스트·산출물 규칙은 PRD-1 2장·7장, capability 계약은 PRD-2 8장, 정책·감사·마이그레이션은 PRD-3 9·11장이 원문이다. 이 장은 PRD-1/2/3 원문을 복제하지 않고 M2 수용 기준을 게이트·전제·추적 이슈로 연결한다.

### 19.1 M2 게이트 (PRD-3 16장 M2 행 5항목)

| 게이트 항목 | 수용 기준 | 담당 이슈 |
|---|---|---|
| ① 산출물 검사 0건(controller/agent/테스트 빌드) | controller 데스크톱 3셀·agent 데스크톱 3셀·테스트 빌드 6셀에서 제외 모듈 전용 의존성·chunk·권한·심볼·문자열 0건, 독립 오라클·diff 일치, 음성 테스트 통과 | M2-08 |
| ② capability 계약 테스트 | PRD-2 8장 호환 매트릭스 전 셀·광고·거부 사유·SessionMode 매트릭스·ModuleStandalone·envelope 계약 테스트 통과(건너뜀 0건)와 추적표 | M2-04 |
| ③ 리브랜딩 데이터 마이그레이션 검증 | 서버 DB `rete.db`·감사 `rete` 경로 명시적 이주·롤백·권한/해시 체인/grant 보존, 데스크톱 설정·데이터·비활성 모듈 데이터, `RETE_*`·`rete-*` 도메인·OS 식별자 검증 | M2-07 |
| ④ macOS 공증·iOS 서명 완료 | macOS Developer ID 서명·Hardened Runtime·공증·stapling·검증 통과, 실제 Apple 서명 iOS IPA(앱·확장·App Group)·설치/배포 증거, 자격 증명 누락 시 비조용 실패 | M2-10 |
| ⑤ 식별자 단일 출처 검사(리브랜딩 전제) | `check_identity_single_source.py` CI 게이트 확장·통과, 단일 빌드 설정에서 모든 플랫폼 파생 산출물 동기화, 음성 테스트, 개명 후 재검증 | M2-05, M2-06 |

### 19.2 M2 내용·범위 완료

| M2 내용(PRD-3 16장) | 범위 완료 기준 | 담당 이슈 |
|---|---|---|
| 기존 Optional 전부 매니페스트 등록 | 기존 Optional 20종의 런타임·매니페스트·광고·세션 모드·정책/승인/감사 등록 누락·중복 0건, facet 제거 음성 테스트, 61종 표 변경 없음 | M2-02 |
| 리브랜딩(G1; 식별자는 빌드 설정 한 곳에서만 읽는다, 부록 F) | 부록 E·F 식별자 전면 Rete 집행·단일 출처 검사·데이터 마이그레이션 검증, 상표·스토어 확인은 사용자 유예·후속 | M2-05, M2-06, M2-07 |
| 프로필 패키징 | 프로필별 산출물·설치/제거·프로필 교체 잔존 제거, 산출물 검사 0건, 패키징 매니페스트, 프로필 단계 M2 동기화 | M2-08 |
| 공증 병행 | macOS 공증·iOS 서명 완료, 릴리스 파이프라인 서명/공증 단계 | M2-10 |
| M2 소비자 필드·업데이트·errata·게이트 보고 | 서명 매니페스트·마이그레이션·assets/services·data_retention·shared_data M2 소비자(M2-03), 업데이트 자산 프로필 ID(M2-09), PRD-rest 장·결정 기록(M2-E01), 게이트 보고서(M2-11) | M2-03, M2-09, M2-E01, M2-11 |

### 19.3 M2 진입 전제

- **M1 게이트**: `docs/prd/M1-gate-report.md` 2026-12-26 최종 판정 **M1 완료** — PRD-3 15장 terminal·mic 수용 기준 전부 + agent/controller 빌드 검사 0건, 2026-12-26 CI run `51929584049`(`165daa0`) green. 초기 보고서의 부분 충족 판정은 2026-12-26 사용자 수락(#35 A안·lifecycle 결정 A)과 CI run으로 M1 완료로 갱신됐고, M2 문서는 그 최종 판정을 인용한다. M1 게이트 통과는 M2 게이트 통과를 뜻하지 않는다.
- **#35**: `docs/prd/M1-approval-org-server-decision.md` A안 수락(2026-12-26, `M2-decision-record.md` D35; 설정된 외부 endpoint + `ApprovalTransport` + fixture, 프로덕션 승인 서버·HTTP binding은 별도 후속). M1 lifecycle hook seed 결정 A(D7) 수락.
- **파일럿·clipboard.files**: PRD-3 15장 두 파일럿(terminal·mic) 통과 + `clipboard.files` bulk형 1종을 같은 틀로 검증한 `docs/prd/M2-01-clipboard-files-report.md`(2026-12-26, M2-01 완료). 15장 미검증 목록(bulk형 clipboard, display topology, 카메라, 서버 모듈, `ui.branding` 상품 토큰 경로)은 보고서에 남고 각 담당 이슈에 매핑된다.
- **M2-E01 선행 errata**: PRD-rest 12·13·14·17·19장 작성, 결정 추적표(`M2-decision-record.md` §7), M2 게이트·전제·기존 이슈 경계 정합, 프로필 단계 동기화 규칙 완료. 미수락 결정 값은 창작하지 않고 §7에 빈 값으로 두며, 필요한 결정이 미해소이면 M2 완료 선언을 보류한다.
- **상표·스토어 확인**: 사용자 소유이며 2026-12-27 사용자 지시로 유예(deferral/waiver)됐다. 확인·법적 clearance를 주장하지 않고 `M2-06-rename-gate-report.md`·`M2-preconditions.md` 3장 체크리스트에 후속으로 남긴다.

### 19.4 M2 완료 판정

- **M2 완료 = 진입 전제(19.3) + M2 게이트 5항목(19.1) + M2 내용·범위 완료(19.2) 전부 충족 + 사용자 결정 대기 0건 + M2-11 게이트 보고서 통과.** 게이트 통과만으로 범위 완료가 아니면 "게이트 통과"와 "M2 완료"를 분리 표기한다. 결정 대기·미실행·자격 증명 대기가 남아 있으면 M2 완료를 선언하지 않고 차단 목록을 남긴다.
- 증거 규칙: 각 항목은 실제 커밋·CI 실행 링크·명령 출력·산출물 번들·패키징 매니페스트·마이그레이션 보고서·추적표·서명/공증 기록과 1:1 매핑한다. 증거 없음·미실행과 실패를 구분하고, 이전 증거는 변경 후 무효화해 최종 커밋에서 재실행한다. `check_prd_consistency_v5.py` FAIL 0은 닫힘 근거가 아니다.
- 운영 체크리스트 원문은 `docs/prd/M2-issues.md` 2장·4장, 이슈 매핑·결정 상태는 `docs/prd/M2-issue-map.md` 5장·`M2-decision-record.md` §7을 참조한다.

### 19.5 기존 이슈 경계

- #35(M1 원격 승인 채널): M1 scope A 수락, M2는 #35 GitHub 이슈를 닫지 않는다.
- #33(M4 상품 토큰·화이트라벨): 기본 신원·배선·스키마를 M2-05/M2-06/M2-07/M2-09/M2-10이 조정하고 #33은 M4 범위로 열린 상태 유지.
- #37(M0-R3 errata): M2 관련 R3-M5 항목의 소유자 M2-09(#50), M1 출하 0건 게이트는 M2-01·M2-08 증거 연결. R3-M8·R3-M9 등 잔여는 #37 소유이며 M2-E01이 닫지 않는다. 정확한 현재 상태는 `M2-issues.md` 6장과 `M0-issues.md` 7장에 기록한다.
- #39(중국어 제거): 별도 트랙·소유자 Main·M2 게이트 비차단(P13). zh 리소스는 Rete 이름으로 치환됐고 로케일 분리는 #39 완료 후다.

## 20장. 열린 결정 (2026-12-23 재작성, 2026-12-26 결정 반영, 2026-12-27 유예·M2 범위 갱신)

이 목록은 PRD-1·2·3 본문이 이미 미결로 적은 항목을 모은 것이다. 2026-12-26 사용자 수락 결정과 2026-12-27 리브랜딩 집행·유예는 `docs/prd/M2-decision-record.md`에 기록했고, 남은 항목은 사용자 결정 전까지 값을 정하지 않는다. M2-E01의 결정 추적표(`M2-decision-record.md` §7)는 이 목록과 부록 E·F의 M2 관련 항목을 같은 기준으로 나열한다.

- 가격과 판매 단위(조직·기기·개인). 화이트라벨 빌드의 판매 단위를 포함한다. **결정(2026-12-26, P1): 조직 단위 우선.**
- 상품 토큰 바이트 형식: 2026-12-25 M4에서 canonical CBOR 7원소 배열, 도메인 `rete-entitlement-v1`, Ed25519로 확정했다(PRD-3 10장, `docs/prd/M4-entitlement-design.md`). **결정(2026-12-26, P8): 호스팅 발급·결제·계정 서비스는 보류하고, M4 로컬 발급 도구 + 수동·오프라인 토큰 파일 배포를 사용한다.** 클라이언트 UI·빌드 연동은 M4 구현 항목이다.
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
- 상표·스토어 확인(개명 게이트 조건): **사용자 소유이며 아직 확인 증거가 없다. 미결.** 2026-12-27 사용자 지시(`개명 rrgo`)로 rename gate를 먼저 집행하고 상표·스토어 확인은 사용자 지시 유예(deferral/waiver)로 기록했다. 확인·법적 clearance를 뜻하지 않으며 `M2-06-rename-gate-report.md`·`M2-preconditions.md` 3장 체크리스트를 후속으로 완료해야 한다. 이 문서와 저장소 검사는 법적 결론을 내리지 않는다.
- M2 패키징 대상 플랫폼·포맷·설치 범위, 프로필 단계 M2 선언 시점, 매니페스트 서명 필드 형식·서명 키 운용, Apple Developer 자격 증명·iOS export method 등 M2-E01이 확인한 미결·대기 항목은 `M2-decision-record.md` §7에 값 없이 정리한다. PRD-rest 12·13·17·19장은 M2 범위 최소 내용을 기록하며, 미확정 값은 이 항목들과 같은 표를 따른다.
