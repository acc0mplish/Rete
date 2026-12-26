# M2-01 clipboard.files bulk 검증 보고서

- 작성일: 2026-12-26
- 기준 스냅샷: `47bddbe` (main; worktree 격리 브랜치)
- 범위: `docs/prd/M2-issues.md` M2-01, `docs/prd/PRD-3-policy-entitlement.md` 15장 마지막 단락·16장 M1/M2 행, `docs/prd/M1-gate-report.md`, `PRD-1` 7장, `PRD-2` 8장·부록 C/G/I
- 성격: M2 확산 전제 검증 보고서. main 통합에서 `M1-gate-report.md`·`M2-decision-record.md`와 문구를 정합했다.

## 1. 최종 판정 요약

- **clipboard.files 프레임 검증: 통과(코드·테스트 증거 기준)**. 매니페스트/시드 등록, 세션 모드 게이트(Desktop/Application/Extension 허용, Terminal/ViewOnly/DeviceAction/ModuleStandalone 금지), capability 광고와 비활성 비트, blind 요청 거부 의미론(`ModuleRefusal` + `offer.ready()`), 정책·승인·감사 수직 절편, bulk 파일 전송 경로, 테스트 빌드/산출물 공유 의존성 분류, M0-25 chunk/module route 경계를 확인했고 누락된 집중 테스트와 호스트 경로 정책/승인/감사 연결을 추가했다.
- **M1 게이트 선행 조건: 충족**. main 통합 후 `docs/prd/M1-gate-report.md`는 2026-12-26 수락 결정(#35 A, lifecycle seed hooks A)과 CI run `51929584049`(`165daa0` green, 19/19 셀)을 근거로 **M1 완료(2026-12-26)**로 확정됐다. 결정 상세는 `docs/prd/M2-decision-record.md`에 있고, 본 보고서는 그 최종 판정과 증거를 인용한다. 프로덕션 승인 서버·HTTP binding은 M1 범위 밖 후속이다.
- **CI/전체 매트릭스: 일부 미실행**. worktree에서 `cargo test -p airhand-module`, `cargo test -p airhand-proto`, `cargo test -p airhand-link --lib`, client `cargo test --manifest-path client/src-tauri/Cargo.toml --lib`, M0-17 harness 테스트, profile matrix 계약 검증은 실제 실행해 통과했다. 전체 `cargo test --workspace`, 19셀 실제 빌드/아티팩트 번들, `scripts/ci/run_gates.py`, `cd client && npm test`(worktree에 `node_modules`/`riv_web.wasm` 없음)는 미실행이며 CI 증거가 필요하다(6장).

## 2. M1 게이트 선행 조건 대조

기준 문서 `docs/prd/M1-gate-report.md`(최종 판정 M1 완료, 스냅샷 `165daa0`)와 `docs/prd/M2-decision-record.md`를 대조한다.

| 항목 | 기준선 기록 | M2-01 처리 |
|---|---|---|
| PRD-3 15장 수용 기준(terminal·mic) | `M1-gate-report.md` 3.1·3.2: 충족. 정책·승인·감사 vertical slice, terminal/mic 수정, rate cap 선언·런타임 강제, 미드세션 토글·Extension parity 구현·테스트 | M1-gate-report 최종 판정에서 충족으로 확정. 본 PR은 terminal/mic 경로를 변경하지 않고 기존 테스트를 유지했다. |
| agent 빌드 검사 0건 | CI run [51929584049](https://github.com/acc0mplish/Rete/actions/runs/51929584049) `m0-17-final-matrix`: `agent-windows/macos/linux` criterion 1–4 pass, `excluded artifacts 0` | M1 보고서 4.1 인용. 19셀 재실행은 CI 증거 필요(6장). |
| controller 빌드 검사 0건 | 같은 run: `controller-windows/macos/linux` criterion 1–4 pass, `excluded artifacts 0` | 동일. |
| 테스트 빌드 6셀 | 같은 run: `test-no-terminal-*`·`test-no-mic-*` 6셀 criterion 1–4 pass, `excluded artifacts 0`; 요약 `cells=19, pass=19, fail=0, deferred_fail=0, gate_cells=6, gate_pass=6` | 동일. 본 PR의 M0-17 harness 테스트도 통과(4장). |
| #35 원격 승인 채널 | `M1-gate-report.md` 최종 판정에서 #35 A 수락으로 해소 | **결정(2026-12-26, D35 #35 A)**: 설정된 외부 endpoint + `ApprovalTransport` + fixture가 M1 조직 서버 실체이며 프로덕션 서버·HTTP binding은 M1 범위 밖 후속(`docs/prd/M1-approval-org-server-decision.md` ACCEPTED, PRD-rest 20장 정합). 프로덕션 서버 구현 완료를 주장하지 않는다. |
| lifecycle hooks seed 선언 부재 | 61종 seed `lifecycle_hooks`는 모두 빈 목록, pure dispatch(`crates/airhand-module/src/lifecycle.rs`)·host 연결(`client/src-tauri/src/host/lifecycle.rs`) 존재, 프로덕션 invocation 0건 | **결정(2026-12-26, D7 lifecycle A)**: M1은 dispatch·host 배선으로 충족 처리하고 61종 seed 선언·프로덕션 invocation 통합은 M2-03 입력으로 유지한다(본 PR은 seed를 수정하지 않음). M1-gate-report도 같은 결정으로 M1 완료 처리. |
| 운영 피드 경계·`airhand-core` | M1-R3·M1-R4 참고 공백 기록 | M2-01 clipboard.files 프레임 차단 사유 아님. M1 보고서와 동일하게 잔여로 유지. |

- CI run `51929584049`는 `165daa0` 기준 success(green, attempt 2)이며 `CI gates` 13개 상시 게이트, Rust workspace tests(992 passed), client tests(325 passed)가 통과했다고 M1 보고서 4.1·4.3에 기록되어 있다.
- main 통합 정합: `docs/prd/M1-gate-report.md` 최종 판정·`docs/prd/M2-decision-record.md`와 이 보고서 1·2장 문구를 일치시켰다. CI run `51929584049` 당시 상시 게이트는 13개였고, 이후 W4가 `identity-single-source`를 승격해 현재 denominator는 14개다(본 PR의 CI 게이트 실행은 후속 CI 증거).

## 3. clipboard.files 프레임 증거 대조

| 프레임 항목 | 기존 커버리지 | 이번에 추가/수정한 것 | 판정 |
|---|---|---|---|
| 매니페스트/시드 등록 | `crates/airhand-module/seeds/manifests.json` ext 11; `tests/seed_manifests.rs`, `tests/frozen_tables.rs`, `manifest_validation.rs`의 61종 검증 | `crates/airhand-module/tests/clipboard_files_bulk.rs::clipboard_files_seed_registration_matches_prd_1_section_7_and_prd_2_appendices`: Optional·Host/Controller·플랫폼·정책 태그 `file-transfer`·DownloadOnly·세션 모드·권한 FileAccess·`clipboard.backend` 의존·ext 11·광고 액션·프로토콜 변형·`crates/airhand-proto/src/files.rs` 공유 경로(소유자 core.proto+clipboard.files)를 독립 기대값으로 고정 | 통과 |
| feature/세션 모드 게이트 | `tests/assembly.rs::prd2_matrix_allowed_cells_match_session_mode_gate` 등 PRD-2 매트릭스 전수 | `clipboard_files_bulk.rs::clipboard_files_session_mode_gate_matches_prd_2_matrix`: Desktop/Application/Extension 허용, Terminal/ViewOnly/DeviceAction/ModuleStandalone `SessionModeForbidden`, view-only 강등·정책 narrowing 거부; `crates/airhand-link/src/enforcement.rs::clipboard_files_session_mode_matrix_and_refusal_extension_id`로 link 게이트·ext 11 확인 | 통과 |
| capability 광고·비활성 비트 | `tests/advertisement.rs` 전 시드/플랫폼·golden bytes·disabled 규칙 | `clipboard_files_bulk.rs::clipboard_files_capability_advertisement_and_disabled_bits`: Host(Windows/MacOS/Linux/iOS)·Controller(Windows/MacOS/Linux/Android/iOS/Web)에서 ext 11과 read+write 비트(0b11), 미지원 플랫폼 제외, 토글 꺼짐/정책 비활성 시 항목 유지·액션 비트 0, 컴파일 제외 시 항목 부재 | 통과 |
| blind 요청 거부 의미론 | terminal 단독 세션 coarse/detailed 거부, 세션 모드 거부 `ModuleRefusal` 테스트 | `crates/airhand-link/src/host/session.rs`의 `clipboard_files_session_mode_refusal_sends_refusal_and_releases_offer`: Terminal/ViewOnly/DeviceAction/ModuleStandalone에서 platform 미도달, ext 11 `ModuleRefusal(session_mode_forbidden)`, `FileMsg::Ready`로 컨트롤러 offer 해제, 코어 세션 유지. `clipboard_files_reaches_platform_in_declared_modes`: Desktop/Application/Extension 전달 | 통과 |
| 정책·승인·감사 수직 절편 | terminal/mic host 경로; `HostM1` 정책·승인 generic; `SnapshotSupervisor` generic | **실제 gap 수정**: host `drive`의 `Request::ClipboardFiles`가 세션 모드 게이트만 보고 `module_decision`/snapshot/audit를 거치지 않던 경로에 terminal/mic과 같은 M1 정책·승인·감사 경로를 추가(`crates/airhand-link/src/host/session.rs`). 테스트: `clipboard_files_policy_deny_and_active_snapshot_audit_host_path`(요청 거부 `policy_denied`+Ready, 활성 snapshot 즉시 deny 시 `ModuleRefusal`+`ModuleTerminated`+감사 레코드), `clipboard_files_read_only_blocks_controller_upload_and_keeps_download`(DownloadOnly), `clipboard_files_pending_approval_promotes_and_expiry_refuses`(ApprovalNotice state 0→1, 만료 state 3+`approval_denied`, 감사). 모듈: `clipboard_files_bulk.rs::clipboard_files_decision_input_assembly_policy_approval_and_audit`(무료·비위험 감사 unavailable 무시, read_only, Pending, 의존 폐쇄), `policy_bundle.rs::file_transfer_tag_expands_to_clipboard_files_and_files_manager`(태그 deny/read_only+DownloadOnly 강제/누락 거부). enforcement: `clipboard_files_snapshot_exceptions_audit_without_risky_fail_closed`(policy immediate deny·time_limited·approval expiry 감사, 비위험 감사 실패 시 refusal은 `disabled_local` 유지). HostM1: `client/src-tauri/src/host/m1.rs::clipboard_files_policy_approval_and_non_risky_stale_semantics`(Pending→grant Allow(read_only), stale이 비위험 allow를 막지 않음, 승인 만료 `approval_denied`) | 통과 |
| bulk 파일 전송 경로 | `airhand-proto/src/files.rs` 단위 테스트(청크 256KiB·WINDOW 2MiB·MAX_*·경로/링크·lane), `airhand-link/src/files/tests.rs` 실제 QUIC 폴더/다중 창/seek/중계 한도/취소/차단 읽기, `files/local.rs`·`serve.rs` 페이지 한도, client clipfiles 테스트 | 기존 경로 재검증(`cargo test -p airhand-proto`, `cargo test -p airhand-link --lib`); `file-transfer` 정책 태그 공유·read_only 강제 테스트 추가. 별도 전송 코드 변경 없음 | 통과 |
| 테스트 빌드/산출물 분류 | M0-17 하네스 `m0_17_harness.py`, `profile_matrix.json` 19셀(게이트 6셀: test-no-terminal/mic × Windows/macOS/Linux), M0-20 `pilot-targets.json` | `test_m0_17_harness.py::test_clipboard_files_artifacts_follow_existing_test_builds_and_shared_classification`: 전용 `test-no-clipboard-files` 셀 없음, 기존 test build 6셀은 clipboard.files를 포함(전용 chunk·shared proto 경로 모두 위반 0), agent 셀은 전용 `module-clipboard-files` chunk를 `excluded_artifact`로 검출하고 `crates/airhand-proto/src/files.rs`는 core.proto와 shared_retained_classified로 분류. `clipboard_files_bulk.rs::...test_build_classification`: full/controller/test-no-terminal/test-no-mic/web-console 포함·agent 제외 seed 계산, BuildFeature는 terminal/mic 2종만 유지 | 통과 |
| 프런트엔드 chunk·module route 경계(M0-25) | `client/tests/module-chunks.test.ts` route catalog 10분모·full/controller/agent/test build 경계 검증 | `client/tests/module-chunks.test.ts::clipboard.files keeps its lazy chunk boundary without a dedicated M0-17 test build`: route/chunk `module-clipboard-files` 유지, test-no-terminal/test-no-mic·controller·full 포함, agent는 terminal만, oracle에 clipboard 전용 셀 없음. 전체 Vite 빌드 테스트는 worktree 의존성 부재로 선택 실행만 했다(4장) | 통과(정적/단위) |

### 3.1 테스트 빌드/산출물 분류 결정

- **결정: M2-01에서는 전용 테스트 빌드(`test-no-clipboard-files`)와 새 M0-17 셀을 만들지 않는다.** M0-17이 테스트 빌드 이름·제외 단위와 19셀(게이트 6셀) 계약을 소유하며, M2-08이 M2 강도 산출물 검사(controller/agent/test 0건)를 소유한다. clipboard.files는 M0-17 테스트 빌드에서 제외 대상이 아니고 기존 하네스의 모듈 소유권 토큰·shared 분류로 충분히 검증된다.
  - 기존 `test-no-terminal`·`test-no-mic` 셀은 clipboard.files를 포함하며, `module-clipboard-files` chunk와 공유 proto 경로는 양성 포함으로 통과한다(하네스 테스트).
  - agent 셀에서 clipboard.files는 시드에서 빠지고, 전용 산출물(`clipfiles`, `client/src/lib/files.ts`, `module-clipboard-files` 등)은 `excluded_artifact`로 검출된다.
  - `crates/airhand-proto/src/files.rs`는 PRD-1 7장 공유 허용 목록의 core.proto·clipboard.files exact 공유 경로이며, 하네스는 core.proto가 포함된 빌드에서 이를 `shared_retained_classified`로 위반 없이 분류한다.
  - `clipboard.backend`는 Shared 모듈 의존으로 full closure에 남고, `file-transfer` 태그는 files.manager와 공유한다.
- 향후 M2-04/M2-08에서 clipboard.files 전용 부재 검증 셀이 필요해지면 M0-17과 같은 형식으로 `BuildFeature` variant, `TEST_BUILD_EXCLUSIONS`, `pilot-targets.json`, 3개 데스크톱 셀(`test-no-clipboard-files-{windows,macos,linux}`)을 추가한다. 현재 19셀/게이트 6셀 계약은 변경하지 않는다.

## 4. 실행 명령과 결과

| 명령 | 결과 |
|---|---|
| `cargo test -p airhand-module --quiet` | 전체 test binary 통과, **0 failed**. 신규 `clipboard_files_bulk` 5 passed, `policy_bundle` 18 passed 포함 |
| `cargo test -p airhand-module --test clipboard_files_bulk` | 5 passed, 0 failed |
| `cargo test -p airhand-module --test policy_bundle file_transfer_tag` | 1 passed, 0 failed |
| `cargo test -p airhand-proto --quiet` | lib 15 passed, tests 8/14 passed, doctest 1 ignored, 0 failed |
| `cargo test -p airhand-link --lib --locked` | 317 passed, 0 failed, 1 ignored (신규 host session 5 + enforcement 2 포함) |
| `cargo test -p airhand-link --no-default-features --locked` | 통과(모든 test binary/doc-test 0 failed, exit 0) |
| `cargo test -p airhand-link --lib --features test-no-terminal --no-run` / `--features test-no-mic --no-run` | 두 feature 모두 컴파일 성공 |
| `cargo test --manifest-path client/src-tauri/Cargo.toml --lib --locked` | 319 passed, 0 failed, 21 ignored (신규 HostM1 clipboard.files 1 포함) |
| `python3 crates/airhand-module/scripts/test_m0_17_harness.py` | 27 tests OK (신규 clipboard.files artifact 분류 1 포함) |
| `python3 scripts/ci/run_profile_matrix.py --validate-contract --root .` | `OK: profile matrix contract (19 cells, 19 runner assignments, 6 gate, 13 deferred, 3 runners, pilot targets ok)` |
| `cd client && node --test --test-name-pattern "clipboard.files keeps" tests/module-chunks.test.ts` | 1 passed, 0 failed (정적 route/chunk test) |
| `python3 docs/prd/check_prd_consistency_v5.py docs/prd` | `FAIL 0 / WARN 0` |
| `python3 docs/prd/check_appendices.py docs/prd` | `PASS: ... fails=0` |
| `python3 scripts/string_guard.py` | `OK: no new or increased Han strings (19647 occurrences in 578 files; baseline 19706)` |

## 5. 15장 미검증 목록 매핑

PRD-3 15장 마지막 단락: 두 파일럿(terminal·mic)으로 검증되지 않는 항목은 bulk형 모듈(clipboard), display topology, 카메라, 서버 모듈, 상품 토큰 경로(`ui.branding`)이며 상품 토큰 경로는 M4 게이트가 맡는다.

| 항목 | M2-01 현재 상태 | 담당 이슈 매핑 |
|---|---|---|
| bulk형 clipboard (`clipboard.files`) | **M2-01에서 같은 파일럿 틀로 검증 완료**(본 보고서·테스트). 무료 모듈이라 M4 상품 토큰 경로 비해당 | M2-01(검증 완료), M2-04(capability 계약·광고/거부 매트릭스 확장), M2-08(프로필 패키징·산출물 0건 강제); M4 비해당 |
| display topology (`display.topology`) | M1 파일럿 밖; Shared 모듈·호스트 전용 | M2-02(등록·런타임/매니페스트 정합), M2-04(capability·세션 계약), M2-08(산출물/패키징) |
| 카메라 (`media.camera`) | M1 파일럿 밖; Extension 금지·Desktop 권한/드라이버 경로 | M2-02(Optional 등록·권한·런타임), M2-04(capability·세션·거부 계약), M2-08(스토어 권한·산출물); M2-10 서명 대상 아님 |
| 서버 모듈 (`server.relay`·`server.codes`·`server.limits`·`server.web-console` 등) | M1 파일럿 밖; relay-server·web-console 시드 계산 셀·M2 마이그레이션 대상 | M2-02(등록·시드), M2-04(capability·시드 계약), M2-08(relay/web-console 셀·패키징 산출물), M2-07(서버 DB 이주 검증); M4 비해당 |
| 상품 토큰 경로 (`ui.branding`) | M1·M2-01 검증 밖. 무료 기능 모듈 60종 외 유료 상품 토큰 경로 | **M4 게이트(#33, `M4-entitlement-design.md`)**; M2-04는 광고 비트 제외(`ui.branding` 비광고) 계약만, M2-02는 기존 Optional 20종 분모 제외 기록만 담당 |
| mic 점유 충돌 변별력 낮음 | M1 보고서 15.2에서 인정 | M2-04 계약 테스트에서 재확인(본 PR 변경 없음) |

## 6. 변경 파일

- 코드(호스트 정책·승인·감사 연결): `crates/airhand-link/src/host/session.rs`
  - `Request::ClipboardFiles` 처리에 세션 모드 거부+`Ready`, blocked reason, `module_decision`/snapshot 캡처, Allow(제약 없음→platform, `read_only`→DownloadOnly 업로드 차단), Pending(`ApprovalNotice` state 0→Allow 시 state 1, 승인 대체·만료 시 state 3+`ModuleRefusal(approval_denied)`+`Ready`), snapshot 예외 종료 시 감사·`ModuleRefusal`·`files.set_paused(true)`를 추가.
  - 기존 terminal/mic 경로는 변경하지 않았다.
- 테스트:
  - `crates/airhand-module/tests/clipboard_files_bulk.rs` (신규, 5 tests)
  - `crates/airhand-module/tests/policy_bundle.rs` (`file_transfer_tag_expands_to_clipboard_files_and_files_manager`)
  - `crates/airhand-link/src/host/session.rs` (clipboard.files host session 테스트 5개)
  - `crates/airhand-link/src/enforcement.rs` (clipboard.files 게이트·snapshot 감사 테스트 2개)
  - `client/src-tauri/src/host/m1.rs` (`clipboard_files_policy_approval_and_non_risky_stale_semantics`)
  - `crates/airhand-module/scripts/test_m0_17_harness.py` (artifact 분류 테스트 1개)
  - `client/tests/module-chunks.test.ts` (M0-25 경계 정적 테스트 1개)
- 보고서: `docs/prd/M2-01-clipboard-files-report.md` (본 파일). 다른 `docs/prd/` 문서와 M2 이슈 본문은 수정하지 않았다.

## 7. 잔여 공백·차단·CI 증거 필요 항목

1. **M1 게이트 보고서 정합(해소)**: main 통합 후 `docs/prd/M1-gate-report.md` 최종 판정(M1 완료)과 `docs/prd/M2-decision-record.md`, PRD-rest 20장 조직 서버 실체 결정을 대조해 본 보고서 1·2장과 일치시켰다.
2. **lifecycle hooks seed 선언 부재(M2-03 입력)**: accepted decision 옵션 A로 선행 조건은 닫았지만, 본 PR은 61종 seed `lifecycle_hooks`를 채우지 않았다. 프로덕션 invocation 0건 상태는 M2-03이 seed 선언·통합 테스트로 해소한다.
3. **clipboard.files 승인 UI/컨트롤러 소비**: 호스트는 이제 `ApprovalNotice`(ext 11)와 `ModuleRefusal`을 보내지만, 컨트롤러 세션은 `ApprovalNotice`를 generic으로 무시하고 `ModuleRefusal`을 mic/camera 외 모듈에 대해 별도 UI 상태로 매핑하지 않는다. 클립보드 파일 승인 대기/거부의 사용자-facing UI·컨트롤러 동작은 M2-02/M2-04 범위로 남긴다.
4. **호스트→컨트롤러 다운로드 방향 정책 게이트**: 세션 감독 경로의 정책·승인·감사 게이트는 컨트롤러→호스트 offer(`Request::ClipboardFiles`)와 snapshot 종료를 다룬다. 데스크톱 플랫폼의 로컬 클립보드 폴링(`Files::offer`)은 기존대로 `Senders.files`를 통해 직접 offer하며, 정책/런타임 토글에 따른 host-side offer 차단을 포함한 전 모듈 런타임 등록은 M2-02 범위다.
5. **실행하지 못한 전체 검증(CI 증거 필요)**:
   - `cargo test --workspace`(전체 workspace) — 모듈·프로토·링크·client lib는 개별 실행했으나 workspace 전체 명령은 미실행.
   - 19셀 M0-17 실제 빌드·아티팩트 번들(`run_matrix_cell.py`/`run_profile_matrix.py --final`)과 `scripts/ci/run_gates.py` — worktree에서 미실행; harness 단위 테스트·계약 검증만 통과.
   - `cd client && npm test` 전체 — worktree에 `client/node_modules`와 `client/src/lib/riv_web.wasm`이 없어 전체 Vite 빌드 기반 client 테스트를 실행하지 못했다. `clipboard.files` M0-25 정적 테스트만 `node --test --test-name-pattern`으로 실행해 통과했다. CI client-tests 증거 필요.
   - `python3 docs/prd/check_prd_consistency_v5.py docs/prd`·`check_appendices.py`·`scripts/string_guard.py`는 본 보고서 작성 후 실행해 통과했다(4장).

## 8. 참고 증거 인용

- `docs/prd/M1-gate-report.md`: 최종 판정, M1-G1..G4, 15.1·15.2 대조, CI run 51929584049 4.1절(19셀 `cells=19, pass=19, fail=0, deferred_fail=0, gate_cells=6, gate_pass=6, gate_status=pass`), 4.3절 테스트 수, 5장 잔여 공백.
- CI run [51929584049](https://github.com/acc0mplish/Rete/actions/runs/51929584049): M1 green 기준선.
- `docs/prd/M1-approval-org-server-decision.md`: #35 옵션 A 결정 제안(설정된 외부 endpoint + `ApprovalTransport` + fixture; 프로덕션 서버·HTTP binding 보류) — accepted decision으로 수용됨.
- `docs/prd/M2-issues.md` M2-01: 본 검증의 요구 항목과 15장 미검증 목록·테스트 빌드 결정 위임.
- `docs/prd/PRD-1-module-foundation.md` 7장: clipboard.files 61종 표 행, session_modes·permissions·policy_tags·role_code_paths·DownloadOnly 원본.
- `docs/prd/PRD-2-protocol.md` 8장·부록 C/G/I: SessionMode × 모듈 매트릭스, 거부 사유 정보량·광고/비활성 비트, extension_id 11, 광고 액션 인덱스.
