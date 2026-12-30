# M2-07 리브랜딩 데이터 마이그레이션 검증 보고서

- 작성일: 2026-12-27
- 기준 스냅샷: `0be098d` (main; worktree 격리 브랜치, base `0be098d`)
- 범위: `docs/prd/M2-issues.md` M2-07, `docs/prd/M2-migration-design.md`,
  `docs/prd/M2-decision-record.md` D1-D6, `docs/prd/PRD-rest-categories.md`
  부록 E, `docs/prd/PRD-1-module-foundation.md` 7장, `docs/prd/PRD-3-policy-entitlement.md`
  11장·16장, 서버 DB/감사 이주 헬퍼, 데스크톱 설정·데이터 경로, env·서명
  도메인, 프로필/OS 식별자
- 성격: M2 게이트 항목 "리브랜딩 데이터 마이그레이션 검증"의 로컬 검증
  보고서. 전체 CI run·플랫폼 산출물·외부 자격 증명 증거는 별도로 남긴다.

## 1. 판정 요약

- **Rete-only 전제 확인.** 2026-12-27 사용자 지시(`개명 rrgo`, 같은 날
  `레거시 유지 필요없음 다바꿔`)로 모든 활성 식별자는 `rete-*`/`Rete` 단일
  이름이며 legacy 파일명·경로·환경 변수·도메인·자산·컨테이너 별칭/fallback/
  이중 수용은 없다. 이 보고서는 pre-rename 이름과의 자동 호환을 주장하지
  않는다. 이전 데이터는 **명시적 운영자 경로 이동 도구** 또는 **운영자
  백업/복원**으로만 Rete 경로에 들어온다.
- **서버 DB: 로컬 검증 통과.** 기본 `rete.db`, `RETE_DB` 단독 override, 명시적
  이동(`--migrate-db`, `RETE_DB_MIGRATE_FROM`, `RETE_DB_MIGRATE_ALLOW_EMPTY=1`)이
  서버 키·fixed/retired 코드·`prev_hash`·`user_version`·커밋된 WAL 행을
  보존한다. 충돌/손상/백업 충돌은 fail-closed, 이동 실패는 롤백, 운영자
  `.migrated-backup` 복원 절차는 테스트로 고정했다.
- **감사 로그·grant·fail-closed: 로컬 검증 통과.** 시스템/사용자 `rete`
  경로, 해시 체인·grant ledger·권한(0700/0600)·부분 tail 보존·충돌
  fail-closed·`Copy`/`Move` 롤백·CLI 실패 시 원본 보존을 확인했다. 위험 모듈은
  감사 저장소 사용 불가/이주 충돌 시 `audit_unavailable`로 fail-closed하고
  비위험 모듈은 통과한다.
- **데스크톱 설정·데이터 경로: 로컬 검증 통과(순수 경로 규칙 + config
  보존).** Windows/macOS/Linux `config.toml`·per-user 파일 경로 규칙과
  white-label `data_path`를 순수 함수로 테스트했고, 모듈 비활성화 토글이
  비공개/공유 데이터(제어 코드, 기기·레이아웃, 페어링, 호스트/컨트롤러 신원,
  서버 신뢰)를 삭제하지 않음을 확인했다. 다운그레이드 처리는 설계 문서
  2.3절에 선언하고 forward-compatible 읽기/편집 보존을 테스트했다.
- **환경 변수·서명 도메인: 로컬 검증 통과.** 대표 `RETE_*` 키가 사용되고
  unprefixed decoy/legacy 이름은 무시됨을 서버 테스트로 확인했다. 서명·파생
  도메인은 모두 `rete-*` 단일 이름이며 도메인 고정·프리픽스·교차 도메인
  거부 테스트가 통과했다. `RETE_UPDATE_REPO` 등 JS 서명 테스트 12건 통과.
- **프로필/OS 식별자: 계약 검사 통과.** `check_identity_single_source.py`가
  8개 검사 0 실패, hardcoded unexpected 0건을 보고했고 OS 식별자 단위
  테스트가 통과했다. 실제 패키지/설치·업그레이드·제거 산출물 검증은
  M2-06/M2-08/M2-11 대기다.
- **모듈 로더와 세션 판정**은 §3.3.1에서 별도 검증했다. 실설치에 적용한 Windows ACL, 운영 볼륨, 앱 교체 시 남는 서비스·자산, 정식 서명·공증과 최종 CI는 §6에서 계속 추적한다.

## 2. 부록 E 데이터·호환 행 매트릭스

| 행 | 이전→Rete/N/A | 결정 근거 | 이주 메커니즘 | 백업·롤백 | 테스트·픽스처 | 런타임 확인 |
|---|---|---|---|---|---|---|
| 서버 DB | 자동 legacy 파일명 탐색 N/A. 명시적 source → `rete.db`(cert 옆) 또는 `RETE_DB` | D2: `rete.db` 단일 이름, legacy fallback 없음 | `rete-server --migrate-db <SOURCE> <TARGET>`, `RETE_DB_MIGRATE_FROM`, `RETE_DB_MIGRATE_ALLOW_EMPTY=1`; SQLite online backup → 임시 파일 → integrity/schema/`user_version` 검증 → fsync → 원자적 rename | source를 `<SOURCE>.migrated-backup`(+ `-wal`/`-shm`)로 보존; 이동 실패 시 이전 rename/게시 target 롤백; 충돌 시 양쪽 무변경 | `server/src/db_migrate.rs` 단위 19종; `server/tests/db_migrate_cli.rs` 15종(신규 rollback/env decoy/`RETE_MAX_FILE_SIZE` 포함) | 로컬 `cargo test -p rete-server --locked` 통과(79 unit, 1 ignored; 15 integration); Docker 실행은 M2-11 대기 |
| 감사 로그·grant | 자동 legacy 경로 fallback N/A. 명시적 dir → `rete` 시스템/사용자 경로 | D3: `rete` 경로, 체인·grant·권한 보존, 충돌 fail-closed | `rete-audit-migrate --legacy <dir> --new <dir>` (기본 Copy; Move/Overwrite 명시); lock 직렬화, stage/fsync/rename, 바이트 readback 검증 | Copy는 legacy 유지(롤백 사본); Move/Overwrite 실패 시 destination·legacy 복원; 부분 tail 원문 보존 후 startup recovery | `crates/rete-audit/tests/migration.rs` 15종(신규 Copy 롤백·CLI 실패 포함), `paths_permissions.rs` 6종, `fail_closed.rs` 7종, `storage_io.rs`, `audit_corpus.rs`; client `host/audit.rs` 12 tests | 로컬 `cargo test -p rete-audit --locked` 통과; client audit 12 passed; Windows ACL/Docker는 M2-11 대기 |
| 데스크톱 설정·데이터 경로 | 자동 컨테이너/경로 별칭 N/A. 운영자가 이전 데이터 디렉터리를 Rete 경로로 복사 | D1: `app.rete.*`, `data_path` `rete`, white-label overlay | 런타임은 Rete 경로만 읽음; 이전 데이터는 운영자 정지 후 복사/이름변경; config 없으면 마지막으로 읽은 상태에서 재생성 | `config.toml`과 per-user 파일 백업/복원; 파일 삭제 시 state 재생성(제어 코드·기기·신원 유지) | `client/src-tauri/src/config.rs` 신규 경로 규칙 테스트, `file_lifecycle`, `build_info.rs` identity 테스트 | client config 24 passed(macOS 호스트; Windows/Linux는 순수 규칙 검증, 실제 런타임 대기) |
| 데스크톱 공유 데이터(주소록·레이아웃·창 상태) | 포맷 변경 없음 → rename 시 데이터 버전 이주 N/A; 이전 파일 복사는 명시적 운영자 동작 | D1/D2, PRD-1 7장 "모듈 비활성화는 데이터를 지우지 않는다" | `config.toml`의 `[[device]]`/`virtual_layout`·`[host]`/`[[paired]]`/`[controller]`/`[server_trust]` 유지; `window-size.json`/`wallpaper`/`rete-privacy.png`는 config 옆 | `config.toml` 백업/복원; 알 수 없는 미래 키는 읽기 무시·일반 편집 시 보존; 재생성은 백업 후 다운그레이드 선언 | 신규 `config::tests::module_disable_and_downgrade_keep_persisted_data`, `devices.rs` layout 왕복 테스트, `regenerate_keeps_state` | 로컬 client config 24 passed; GUI/OS 실제 파일 위치 산출물 검증 대기 |
| 모바일 앱 데이터·App Group | 자동 컨테이너/App Group 별칭 N/A; 새 Rete 컨테이너에서 시작, 이전 데이터는 운영자 복사 | D1: `app.rete.android`, `app.rete.ios`, `group.app.rete.ios`, URL scheme `rete`, 공유 디렉터리 `Rete` | 앱 코드는 Rete 컨테이너만 읽음; 컨테이너/키체인 데이터는 명시적 백업·복원으로 이동 | 컨테이너/App Group 데이터 운영자 백업·복원 | `check_identity_single_source.py`, `crates/rete-module/tests/build_identity.rs`, `crates/rete-entitlement/tests/build_identity_build.rs` | 정체성 계약 검사 로컬 통과; 서명된 Android/iOS 산출물·App Group 검사 M2-11 대기 |
| 환경 변수 | `RETE_*`만 읽음. unprefixed/legacy 이름은 N/A(무시) | D5: `RETE_*`/`rete.*` 단일 이름, legacy fallback 없음 | 빌드/CI 변수·시크릿·로컬 설정을 `RETE_*`로 전환; `option_env!` 키는 재빌드 필요 | N/A(설정값); 운영자 변수 재설정 | 신규 서버 `unprefixed_env_decoy_names_are_ignored`, `rete_max_file_size_is_read_and_invalid_value_fails_closed`; `env_compat` 테스트; `sign-update.test.mjs` 12 tests; white-label resolver tests | 서버 env 테스트·JS 서명 테스트 통과; Android/iOS/CI build-env 증거 M2-10/M2-11 대기 |
| 서명·파생 도메인 | 이중 수용 N/A. 모든 서명이 `rete-*` 도메인, 교차 도메인 거부 | D4: wire/persisted/파생 도메인 전면 Rete 이름 | 도메인 상수·프리픽스·서명 입력을 함께 갱신; 기존 서명/코퍼스 재서명 | N/A(파생 바이트); 저장된 grant/토큰은 새 서명으로 재발급 | `crates/rete-approval/tests/wire_formats.rs` 12 tests, module `identity_vectors`/`identity_trust`/`policy_bundle`, entitlement `update_key_separation` 1, server `broker::tokens` 2, `web/src/auth.rs` | 로컬 workspace 테스트 통과; 실제 서명/공증 산출물 M2-10 대기 |
| wire·persisted 식별자 | 이전 DPAPI 암호문 자동 복호화 N/A(새 entropy 이름) | D4: 동결 예외 없이 전면 치환 | ALPN/Noise/페어링/PAKE/세션 라벨/safety-code/DPAPI entropy를 Rete 이름으로 통일 | 운영자 백업/복원; 새 이름과 맞지 않는 암호문은 명시적 초기화 | `crates/rete-proto` 테스트, `crates/rete-link` secure/handshake 테스트, client secret/DPAPI 테스트; identity checker frozen-wire 보고 | 로컬 테스트 통과; 혼합 버전/업그레이드 산출물 M2-06/M2-11 대기 |
| 내부·OS·서비스 식별자 | legacy OS 개체 자동 승계 N/A; Rete 이름으로 설치/등록 | D4: service/registry/VDD/helper/FUSE/single-instance 전면 Rete | 설치 프로그램·서비스·helper가 Rete 이름으로 등록; 프로필 교체 잔존 제거는 설치 프로그램(M2-08) | 설치/제거 수명주기; 데이터 삭제는 모듈 비활성화와 무관 | `single_instance.rs`, `winsvc/mod.rs`, `awdl/helper.rs`, `clipfiles/linux.rs`, `host/virtual_display/device.rs` 단위 테스트; identity checker hardcoded scan 0 unexpected | 로컬 단위·검사 통과; 실제 install/upgrade/uninstall M2-06/M2-11 대기 |
| 업데이트 매니페스트·자산 | legacy 별칭/이중 수용 N/A. canonical Rete 자산만 | D6: `Rete_{version}_{profile}_{target}`, `Rete-update.json`, `rete-update-v1` | 릴리스가 프로필별 Rete 자산·단일 매니페스트 게시; 클라이언트는 컴파일 프로필 자산만 선택 | N/A(릴리스 산출물); 운영자 새 자산 게시, 이전 설치 트랙 유지 | `config/build_info.rs` 테스트, `update/mod.rs` 테스트, `sign-update.test.mjs` 12, `update_key_separation` | 로컬 테스트 통과; 릴리스 산출물 목록 M2-09/M2-11 대기 |
| 빌드 서명 설정 | legacy 속성 fallback N/A; `rete.*`/`RETE_*`만 | D5: 단일 이름, 키·인증서 자료·소유 불변 | CI 변수·시크릿·로컬 빌드를 `RETE_*`/`rete.*`로 전환 | N/A(빌드 설정); 키·인증서는 기존 보관 유지 | `sign-update.test.mjs` 12, identity checker, `docs/building.md` | JS 테스트 통과; 서명/공증 산출물 M2-10 대기 |
| 모듈 `settings_version`/`data_version`/`migration` | rename은 버전 상승 없음 → 모듈 이주 N/A. 61종 모두 0/0/None, `KeepOnDisable` | PRD-1 7장; rename은 모듈 레코드를 재작성하지 않음 | 비활성 모듈 포함 데이터는 명시적 경로 이동/복원 대상; 미래 버전 상승 시 migration 경로 필수 | 다운그레이드 선언: rename 시 모듈 핸들러 없음; 미래 버전은 읽기 전용/백업 초기화 선언 필요(M2-03); 실패 시 롤백+`temporarily_unavailable`+감사는 M2-03 러너 | 기존 `crates/rete-module` seed/manifest 테스트; 신규 `module_disable_and_downgrade_keep_persisted_data` | 선언·config 계층 보존 로컬 통과; M2-03 러너/다운그레이드 실행 대기 |

## 3. 묶음별 검증 상세

### 3.1 서버 DB

- 확인한 동작: `rete.db` 기본 경로(cert 옆), `RETE_DB`만 override(공백 무시,
  값 그대로 사용), unprefixed `DB` 등 decoy 무시, `RETE_DB_MIGRATE_FROM`
  명시 훅만 동작, 양쪽 존재 시 충돌 fail-closed(양쪽 무변경), legacy 누락+
  target 누락 시 `RETE_DB_MIGRATE_ALLOW_EMPTY=1` 없이는 startup 실패, WAL에만
  있는 커밋 행 보존 및 sidecar 이동, 손상 legacy 시 target 미게시, 백업/임시
  경로 충돌 fail-closed, legacy 이동 실패 시 게시 target·sidecar 롤백,
  운영자 `.migrated-backup` 복원 후 재이주 성공.
- 신규/보강 테스트:
  - `server/src/db_migrate.rs::tests::only_rete_db_env_name_is_read_without_unprefixed_fallback`
  - `server/src/db_migrate.rs::tests::operator_rollback_restores_source_backup_and_can_migrate_again`
  - `server/tests/db_migrate_cli.rs::unprefixed_env_decoy_names_are_ignored`
  - `server/tests/db_migrate_cli.rs::rete_max_file_size_is_read_and_invalid_value_fails_closed`
  - `server/tests/db_migrate_cli.rs::migration_rollback_procedure_restores_source_and_retry_works`
- 적용 범위 메모: 서버 DB 이주는 startup fail-closed/CLI 종료 코드로 보고하며
  모듈 런타임 `temporarily_unavailable`·감사 레코드는 발생하지 않는다(서버
  계층에는 해당 런타임이 없음, N/A). 격리된 Docker 볼륨 실행 결과는 §3.1.1에 정리했다.

### 3.1.1 Docker 볼륨에서 이주·복원 확인

2026-12-30 KST, PRD-739·740. `60371989`의 Linux ARM64 서버를 오프라인 빌드했다. 새 로컬 Docker 볼륨 한 개와 네트워크가 없는 비루트 컨테이너 다섯 개를 사용했다. 별도로 실행하지 않는 보관용 컨테이너가 임시 익명 볼륨을 유지했다. 각 단계는 해당 볼륨을 연결한 새 컨테이너에서 실행했다. 볼륨·컨테이너 소유권과 교체 실패를 다루는 독립 시험 18건도 통과했다. 기존 사용자 DB와 운영 설정에는 접근하지 않았다.

| 단계 | 확인 결과 |
|---|---|
| `seed` | SQLite `user_version=3`인 합성 데이터와 WAL에만 남은 커밋 행을 구분했다. |
| `migrate` | 실제 `rete-server --migrate-db`로 이주했다. 원본 백업과 대상 모두 무결성·스키마·인덱스·행·WAL 커밋·파일 권한을 확인했다. |
| `reopen` | 다시 연 DB의 내용을 검사했다. 재실행은 무변경이었으며 원본·대상이 함께 있으면 거부했다. 두 경우 모두 관련 파일 해시가 유지됐다. |
| `restore` | 별도로 보존한 백업에서 원본을 복원하고 재이주했다. |
| `verify` | 최종 대상과 백업을 다시 검사했다. 실행 종료 후 시험용 볼륨도 정리됐다. |

[재현 방법](../../server/tests/volume/README.md). 같은 Linux 환경의 서버 DB CLI 시험 15건도 통과했다. 실행 파일의 SHA-256은 `96165c90226c30638d1b55bd7c54ff129e6e31fa8ebcc57dfebfbf320793887f`다. 시험용 이미지에 이 실행 파일을 읽기 전용으로 연결했다. 실제 배포 이미지의 엔트리포인트, Windows ACL, 기존 설치본의 교체와 운영 데이터 복구는 따로 확인해야 한다.

### 3.2 감사 로그·grant·롤백·fail-closed

- 확인한 동작: `rete` 시스템/사용자 경로(Windows/macOS/Linux, 0700 dir /
  0600 file, Windows ACL 명세), 해시 체인 연속성, grant 소비/취소 상태 보존,
  Copy/Move 의미, stale/active lock 직렬화, 충돌 기본 Fail(무변경),
  OverwriteNew, 손상 체인/중복 grant fail-closed 및 `--allow-corrupt` 명시
  허용, 부분 tail 원문 보존·startup recovery, 디렉터리/파일 권한 보존,
  CLI 충돌 종료 코드 3/일반 실패 종료 코드 1·원본 보존.
- 신규/보강 테스트:
  - `crates/rete-audit/tests/migration.rs::copy_mode_keeps_legacy_storage_as_a_verifiable_rollback_copy`
  - `crates/rete-audit/tests/migration.rs::cli_failure_preserves_source_and_creates_no_destination`
  - `crates/rete-audit/tests/paths_permissions.rs::ensure_default_audit_storage_prepares_rete_path_for_every_platform_scope`
  - `crates/rete-audit/tests/fail_closed.rs::migration_conflict_fails_closed_for_risky_modules_only`
- 기존 fail-closed 연결: `client/src-tauri/src/host/audit.rs`의
  `default_host_migration_failure_fails_closed_for_risky_modules`가 이주 충돌
  시 위험 모듈 차단·비위험 모듈 허용·기록 실패를 확인한다. 감사 저장소
  사용 불가는 `audit_unavailable` 사유이며, 모듈 데이터 이주 실패 시
  `temporarily_unavailable` + 감사는 M2-03 러너 소관으로 남긴다(rename 시
  버전 상승 없음). Windows 실제 ACL 설치는 미확인이다.

### 3.3 데스크톱 설정·데이터 경로, 비활성 모듈, 다운그레이드

- `client/src-tauri/src/config.rs`에 순수 `resolve_config_path`를 추출해
  운영 동작을 유지하면서 플랫폼 규칙을 테스트했다.
  - Windows: `<exe dir>/config.toml`(설치 디렉터리).
  - macOS: `<config base>/<bundle ID>/config.toml` (`app.rete.client`, white-label
    은 해당 bundle ID).
  - Linux: `<config base>/<data_path>/config.toml` (`rete`, white-label overlay
    `data_path`).
  - per-user 파일(`window-size.json`, `wallpaper`, `rete-privacy.png`)은
    config 옆에 위치; Windows는 Tauri `app_local_data_dir()`
    (`%LOCALAPPDATA%\<identifier>`). 경로 누락 시 `None`(fallback 없음).
- 신규 테스트 `module_disable_and_downgrade_keep_persisted_data`:
  - 모듈 토글 비활성화(terminal/audio/privacy/update/cursor/lock/sleep/AirDrop)
    후에도 제어 코드, 기기+`virtual_layout`, 페어링, 호스트/컨트롤러 신원,
    `server_trust`가 파싱·재생성 후 보존됨을 확인.
  - 미래 빌드의 알 수 없는 키가 읽기에서 무시되고 일반 편집(`edit_at`)에서
    파일에 보존됨을 확인(다운그레이드 선언 픽스처).
- 다운그레이드 선언은 `docs/prd/M2-migration-design.md` 2.3절에 기록했다.
  rename은 `settings_version`/`data_version`을 올리지 않으므로 모듈 다운그레이드
  핸들러가 실행되지 않는다. pre-rename 빌드는 다른 ID/경로를 사용하므로
  운영자 백업/복원 절차를 사용한다. 미래 버전 상승 시 모듈별 읽기 전용/백업
  후 초기화 선언과 실패 롤백·`temporarily_unavailable`·감사는 M2-03이 소유한다.

### 3.3.1 호스트 시작과 모듈 상태 (PRD-766~768)

2026-12-30 로컬 후보에서 [호스트 로더](../../client/src-tauri/src/host/module_loader.rs)의 결과를 해당 [호스트의 세션 판정](../../client/src-tauri/src/host/gate/startup.rs)에 한 번만 결속한다. 호스트를 실행하기 전 마이크에 필요한 이주가 누락되거나 클립보드 파일·터미널의 상태 파일이 손상되면 해당 기능을 새로 요청할 때 `temporarily_unavailable`로 거부한다. 동작별 판정을 호출하는 세션 경로만 해당한다. 호스트가 전달하는 사유에는 로컬 경로나 원문 오류가 포함되지 않는다.

[격리 시험](../../client/src-tauri/src/host/gate/startup_tests.rs)에서 유효한 정책 허용과 마이크 껐다 켜기 뒤에도 거부가 유지됐다. 기존 파일을 보존하고 상태를 복구한 뒤 새로 생성한 호스트에서 정상 판정을 확인했다. 다른 호스트와 정상 모듈에는 거부가 전파되지 않았다. 기본 구성 14건과 `test-no-terminal` 13건을 통과했다. 두 구성에 공통 시험이 포함된다. 터미널 제외 구성은 빌드에서 기존처럼 전체 시드 테이블을 제외하며, 시험에서 만든 마이크·클립보드 파일 보고서로 판정 경로를 확인했다.

모듈 로더 시험에는 비활성 상태의 이주, 실패 시 이전 데이터 복원과 감사, 읽기 전용 및 백업 후 초기화 정책, 삭제와 보존, 모의 설치기의 자산·서비스 교체가 포함된다. 운영 빌드는 읽기 전용 다운그레이드 정책과 이주 실행기 미지정 시 거부를 유지한다. 실제 버전을 높이는 모듈별 이주 실행기, 사용자 데이터 삭제 UX 및 서명된 설치본의 교체는 별도 증거가 필요하다.

### 3.4 환경 변수·서명 도메인

- 대표 키 전수(코드·테스트·문서 대조): 서버 `RETE_DB`, `RETE_CERT`,
  `RETE_KEY`, `RETE_LISTEN`, `RETE_CERT_NAMES`, `RETE_MAX_FILE_SIZE`,
  `RETE_MAX_SESSIONS`, `RETE_MAX_CONNS_PER_IP`, `RETE_NEW_CODES_PER_IP`,
  `RETE_CONNECTS_PER_MINUTE`, `RETE_DB_MIGRATE_FROM`,
  `RETE_DB_MIGRATE_ALLOW_EMPTY`; 데스크톱 `RETE_SERVER`, `RETE_SERVER_FP`,
  `RETE_UPDATE_REPO`, `RETE_HW_ENCODER`, `RETE_PROFILE`,
  `RETE_REQUIRE_HW_TEST`, `RETE_BUILD_IDENTITY`, `RETE_WHITE_LABEL_*`; 서명/업데이트
  `RETE_UPDATE_PUBLIC_KEY`, `RETE_UPDATE_PRIVATE_KEY`, `RETE_UPDATE_PROFILE`,
  `RETE_ANDROID_*`; 웹 `RETE_SERVER`, `RETE_SERVER_FP`, `RETE_SERVER_TRUST`,
  `RETE_WEB_CERT`, `RETE_WEB_KEY`, `RETE_WEB_CERT_NAMES`, `RETE_WEB_IDENTITY`,
  `RETE_WEB_LISTEN`, `RETE_WEB_ROOT`, `RETE_WEB_PASSWORD`, `RETE_NAME`,
  `RETE_WHITE_LABEL_PLAN`. 모두 `RETE_*` 단일 이름만 읽고 unprefixed/legacy
  fallback은 없다. `option_env!` 키는 빌드 시점 값이며 런타임 fallback이 없다.
- 서명·파생 도메인: `rete-approval-v1`, `rete-approval-poll-v1`,
  `rete-approval-register-v1`, `rete-admin-cert-v1`, `rete-revocation-v1`,
  `rete-device-revocation-v1`, `rete-policy-v1`, `rete-entitlement-v1`,
  `rete-register-v1`, `rete-group`, `rete-update-v1`, `rete-fixture-*`,
  서버 `rete code binding v1`/`rete resume proof v1`/`rete resume token v2`/
  `rete code secret v1`, 웹 `rete-web-session\0`/cookie `rete_auth`.
  이중 수용 없음·교차 도메인 거부·M4 상품 토큰 도메인 고정을 기존·신규 테스트로
  확인했다. 상세 테스트 매핑은 `docs/prd/M2-migration-design.md` 2.4절.

### 3.5 프로필·OS 식별자

- `client/build-identity.json`: `Rete`, `app.rete.client`, `app.rete.android`,
  `rete`, `Rete`, `rete-virtual-display`, `Rete_{version}_{profile}_{target}`.
  `full`/`controller`/`agent`/test 프로필은 각 feature와 canonical 자산명을
  사용한다.
- OS 식별자: Windows `Rete` service/`rete.exe`/`Local\Rete.Quit`/pipes/
  `ROOT\RETEVIRTUALDISPLAY\0000`/`SOFTWARE\Rete\VirtualDisplay`/
  `%ProgramData%\rete\VirtualDisplay`; macOS `app.rete.awdl`/device 이름/
  `TERM_PROGRAM=Rete`; Linux `/usr/bin/rete`/`~/.config/rete`/FUSE `rete-clip`/
  FSName `rete`; single-instance `rete.single-instance.*`/
  `app.rete.single-instance.*`.
- `scripts/ci/check_identity_single_source.py --check --root .` 8 checks,
  0 failed, unexpected 0. 단위 테스트: `single_instance`, `awdl::helper`,
  `clipfiles::linux`, `winsvc`, `host::virtual_display::device`,
  `config::build_info`. 실제 install/upgrade/uninstall·산출물 검사와
  프로필 교체 잔존 자산/서비스 제거는 M2-06/M2-08/M2-11 및 M2-03 연계 대기.

## 4. 실행 명령과 결과

macOS 로컬 호스트(worktree `/tmp/rete-m2rw-w5`, base `0be098d`)에서 실행한
명령이다. 결과는 각 명령의 실제 출력 요약이다.

| 명령 | 결과 |
|---|---|
| `cargo test -p rete-server --locked` | 통과: unit 79 passed, 0 failed, 1 ignored; `tests/db_migrate_cli.rs` 15 passed, 0 failed |
| `cargo test -p rete-audit --locked` | 통과: 전체 test binary 0 failed (`lib` 30, `audit_corpus` 8, `fail_closed` 7, `grant_ledger` 10, `migration` 15, `paths_permissions` 6, `rate_limit` 5, `rate_limit_failure` 6, `storage_io` 14) |
| `cargo test --manifest-path client/src-tauri/Cargo.toml --lib config::tests --locked` | 통과: 24 passed, 0 failed (신규 path rule 1 + module disable/downgrade 1 포함; 335 filtered) |
| `cargo test --manifest-path client/src-tauri/Cargo.toml --lib audit::tests --locked` | 통과: 12 passed, 0 failed |
| `node --test .github/scripts/sign-update.test.mjs` | 통과: 12 tests, 12 passed, 0 failed |
| `python3 scripts/ci/check_identity_single_source.py --check --root .` | 통과: 8 checks, 0 failed, 0 unexpected occurrences (allowed 871, frozen wire 37) |
| `python3 scripts/ci/check_rename_readiness.py --check` | 통과: 1006 files scanned, rename-target remaining 0, unresolved appendix E decisions 0/5 |
| `python3 scripts/string_guard.py` | 통과: `OK: no new or increased Han strings (19634 occurrences in 576 files; baseline 20895)` |
| `python3 docs/prd/check_prd_consistency_v5.py docs/prd` | 통과: `FAIL 0 / WARN 0` |
| `python3 docs/prd/check_appendices.py docs/prd` | 통과: `PASS ... fails=0` |
| `python3 -m unittest discover -s docs/prd/tests -v` | 통과: 25 tests OK |
| `cargo test --workspace --locked` | 결과는 아래 절 참조 |

### 4.1 전체 workspace 테스트

`cargo test --workspace --locked` 결과는 이 절에 기록한다. 최초 실행은 병렬
워커와 공유된 Cargo target 디렉터리에서 다른 소스 기준의 `entitlement_hooks`
테스트 바이너리가 섞여 `ui_branding_seed_declares_entitlement_expire_hook_for_expired_verdicts`
실패(현재 worktree 소스의 테스트 이름과 불일치)가 보고됐다. 격리된
`CARGO_TARGET_DIR`로 재실행한 결과를 최종 증거로 기록한다.

- 격리 실행 결과: **통과** (`EXIT=0`, 76개 test result 그룹 합계 passed 1028, failed 0, ignored 4; doctest 포함).

## 5. 변경 파일

- 테스트/코드:
  - `client/src-tauri/src/config.rs` — 순수 `resolve_config_path`(플랫폼별
    경로 규칙) 추출 및 `path()` 동작 유지; 경로 규칙 테스트, 모듈 비활성/
    다운그레이드 데이터 보존 테스트 추가
  - `server/src/db_migrate.rs` — `RETE_DB`/`RETE_DB_MIGRATE_FROM` 단독 이름
    테스트, 운영자 `.migrated-backup` 롤백·재이주 단위 테스트 추가
  - `server/tests/db_migrate_cli.rs` — unprefixed env decoy 무시,
    `RETE_MAX_FILE_SIZE` 검증, CLI 롤백 절차 통합 테스트 추가
  - `crates/rete-audit/tests/migration.rs` — Copy 모드 롤백 사본 검증,
    CLI 실패 시 원본 보존·destination 미생성 테스트 추가
  - `crates/rete-audit/tests/paths_permissions.rs` — 모든 플랫폼 scope의
    기본 `rete` 감사 저장소 준비·권한 테스트 추가
  - `crates/rete-audit/tests/fail_closed.rs` — 이주 충돌의 위험 모듈
    fail-closed(`audit_unavailable`) 테스트 추가
- 문서:
  - `docs/prd/M2-migration-design.md` — 부록 E 데이터·호환 행 매트릭스,
    OS별 데스크톱 경로 표, 비활성 모듈/다운그레이드 선언, env·도메인·프로필/
    OS 식별자 검증 상태, 로컬 명령 결과와 대기 항목 추가
  - `docs/prd/M2-07-data-migration-report.md` (신규, 본 파일)
- 수정하지 않은 범위: `docs/icon/**`, `docs/task-id/**`,
  `docs/prd/M2-issue-map.md` 상태, string guard baseline, legacy 이름 없음.

## 6. 잔여 공백·미확인(external/pending)

1. **Windows ACL·런타임 경로**: 감사 저장소 ACL 명세와 경로 규칙은 코드/순수
   테스트로 검증했지만 Windows 호스트에서 실제 ACL 설치·파일 접근·서비스
   계정 런타임은 미실행(M2-11 CI/플랫폼 증거 필요).
2. **Docker 볼륨 이주**. §3.1.1의 임시 볼륨에서 이주·복원·재실행을 확인했다. 정식 배포 이미지와 운영 볼륨은 검증하지 않았다.
3. **실제 데스크톱/Android/iOS 산출물**: 앱/번들/application ID, App Group,
   URL scheme, iOS 공유 디렉터리, 설치·업그레이드·제거, 프로필 교체 잔존
   자산·서비스 제거는 산출물 검사(M2-06/M2-08/M2-11) 및 M2-03 연계 대기.
4. **모듈별 운영 이주**. 이주 판단·롤백·감사와 세션의 세부 거부는 §3.3.1에서 확인했다. 실제 모듈의 버전 상승 선언·실행기와 운영 데이터 복구, 모듈별 다운그레이드 정책 및 사용자 삭제 절차는 추가 검증 대상이다.
5. **릴리스·서명 산출물(M2-09/M2-10)**: `Rete_*` 자산·`Rete-update.json`·
   `rete-update-v1`는 템플릿/테스트 기준이며 실제 릴리스 목록·서명·macOS
   공증·iOS 서명은 대기.
6. **전체 CI run(M2-11)**: 로컬 격리 workspace 결과 외에 저장소 CI run 링크와
   전체 게이트/프로필 매트릭스 실행 증거는 최종 통합 후 기록한다.
7. **상표·스토어**: 사용자 유예 상태이며 본 검증 범위가 아니다.

## 7. 참고 증거

- `docs/prd/M2-decision-record.md` D1-D6, P1-P13
- `docs/prd/M2-migration-design.md` 1-2.6절
- `docs/prd/M2-06-rename-gate-report.md` (부록 E 전면 치환 결과)
- `docs/prd/PRD-rest-categories.md` 부록 E·F
- `docs/prd/PRD-1-module-foundation.md` 7장 (매니페스트·마이그레이션·비활성 데이터)
- `docs/prd/PRD-3-policy-entitlement.md` 11장·16장
- `server/DB_MIGRATION.md`, `docs/deploy.md`
- `crates/rete-audit/src/migrate.rs`, `crates/rete-audit/src/paths.rs`,
  `crates/rete-audit/src/fail_closed.rs`
- `server/src/db_migrate.rs`, `server/src/codes.rs`, `server/src/main.rs`
- `client/src-tauri/src/config.rs`, `client/src-tauri/src/host/audit.rs`,
  `client/src-tauri/src/config/build_info.rs`
