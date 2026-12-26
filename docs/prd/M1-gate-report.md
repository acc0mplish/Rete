# M1 게이트 검증 보고서

- 작성일: 2026-12-26
- 기준 스냅샷: `165daa0` (main; `5caab5e`의 M1 profile/enforcement, audit, approval, mic/terminal, lifecycle, HostM1·M2 precondition 수정 위에 `6280276` M2 문서 정합, `49bf3f1` 감사 마이그레이션 잠금·grant 검증·디렉터리 권한 수정, `c5e6893` 대기 승인 완료·감사 fail-closed 효과 수정, `f83c30c` 서버 DB 마이그레이션 시작·롤백 수정, `5c78fab` 마이그레이션 설계 문서 정합, `165daa0` 모바일 업데이트 프로필 선택 배선 반영)
- 기준 문서: `docs/prd/PRD-3-policy-entitlement.md` 15장(15.1·15.2)·16장 M1 행, `docs/prd/PRD-1-module-foundation.md` 7장 `lifecycle_hooks` 소비자 표, `docs/prd/M0-issues.md` 5장 M1 이관 목록·M0-17 매트릭스 셀·통과 기준, `docs/prd/M0-gate-report.md` 보고 형식
- 이 문서는 M1 게이트 조건(PRD-3 15장 수용 기준 전부 + agent 빌드 검사 0건 + controller 빌드 검사 0건)과 15장 밖 M1 잔여 항목을 분리해 증거와 공백을 기록한 감사 추적 문서다.

## 1. 최종 판정

- 최종 판정: **게이트 조건 충족, M1 완료 선언 보류(부분 충족)**. PRD-3 16장 M1 행의 게이트 조건 세 가지(15장 수용 기준 전부 + agent 빌드 검사 0건 + controller 빌드 검사 0건)는 충족됐다. 다만 M1 이관 이슈 [#35](https://github.com/acc0mplish/Rete/issues/35)의 조직 승인 서버 실체 결정 제안이 아직 수용되지 않았고, PRD-1 7장이 M1에 배정한 `lifecycle_hooks` seed 선언이 61종 모두 비어 있어 프로덕션 dispatch invocation이 0건이다. 따라서 M1 단계 완료·통과 선언은 보류한다.
- 최신 main CI 실행 [run 51929584049](https://github.com/acc0mplish/Rete/actions/runs/51929584049)은 `165daa0` 기준 **success(green)**다. 1차 시도에서 `profile-matrix macOS batch`가 runner 할당 전 취소되어 `gh run rerun 51929584049 --failed`로 2차 시도(attempt 2)를 수행했고, 2차 시도에서 macOS batch를 포함한 모든 작업이 success로 완료됐다.
- 같은 실행의 `m0-17-final-matrix` 산출물 요약: `cells=19, pass=19, fail=0, not_run=0, deferred_fail=0, gate_cells=6, gate_pass=6, gate_fail=0, gate_not_run=0, gate_status=pass, evidence_status=gate_evidence`.
  - `agent-windows/macos/linux` 3셀 모두 criterion 1–4 pass, `excluded artifacts 0`(이전 보고서의 `core.ui-shell` container 위반 2건 해소).
  - `controller-windows/macos/linux` 3셀 모두 criterion 4 pass, `excluded artifacts 0`.
  - `test-no-terminal-*`·`test-no-mic-*` 6개 게이트 강도 셀 모두 criterion 4 pass, `excluded artifacts 0`.
  - 나머지 `full-*` 3셀, 시드 계산 4셀도 pass.
- CI 지속시간 예산은 이번 실행에서 실패가 아니라 **WARN 1건**이다(별도 4.2절). 과거 실행 [run 51904197756](https://github.com/acc0mplish/Rete/actions/runs/51904197756)(`0d11599`)은 `CI duration budget` 작업의 `Evaluate 120 percent median budget rule` 단계 실패로 red였으며, 그 실행에서도 `Profile matrix gate`와 게이트 작업은 성공했다. 최신 green과 과거 budget red를 혼동하지 않는다.

## 2. 게이트 조건 대조

| ID | 조건 | 판정 | 증거·잔여 |
|---|---|---|---|
| M1-G1 | PRD-3 15장 수용 기준 전부(15.1 terminal·15.2 mic) | **충족** | 3장의 15.1·15.2 요구사항별 대조 참조. 정책·승인·감사 vertical slice, terminal/mic 수정, mic lease/occupancy, rate cap 선언·런타임 강제, 미드세션 토글·Extension parity를 구현·테스트했고 CI의 `test-no-terminal-*`·`test-no-mic-*` 6개 게이트 셀이 pass다. |
| M1-G2 | agent 빌드 검사 0건 | **충족** | CI run `51929584049` `m0-17-final-matrix`: `agent-windows`·`agent-macos`·`agent-linux` 모두 criterion 1–4 pass, `excluded artifacts 0`. `acbe5f0`이 agent가 실제 컴파일하는 shell 파일을 agent seed/module 소유로 옮기고 `client/src-tauri/src/lib.rs` 등의 공유 root 파일을 shared 경로로 선언했다. 로컬 작업자 보고(macOS agent 셀 0 violations)와 CI macOS 셀 결과가 일치하며, 최종 근거는 3개 OS CI 산출물이다. |
| M1-G3 | controller 빌드 검사 0건 | **충족** | CI run `51929584049`: `controller-windows`·`controller-macos`·`controller-linux` 모두 criterion 4 pass, `excluded artifacts 0`. host 엔진·terminal/mic 컴파일 제외와 프로필별 macOS Info.plist·headless frontend가 적용됐다. |
| M1-G4 | 픽스처 기반 검증 명시 | **충족** | PRD-3 16장 M1 행의 "등록·감사 수집이 없으므로 픽스처 기반 검증임을 게이트에 명시한다"를 이 보고서와 `docs/prd/M1-approval-org-server-decision.md`·`docs/prd/M1-host-intake-boundary.md`에 기록했다. 정책·감사·승인은 E-06 코퍼스와 pluggable approval transport·fixture ledger로 검증한다. 실제 조직 서버 등록·감사 수집은 M1 범위 밖이다. |
| M1-R1 | [#35](https://github.com/acc0mplish/Rete/issues/35) 원격 승인 조직 서버 실체 확정·결정 제안 수용(15장 밖 M1 이관 이슈) | **미해소** | `docs/prd/M1-approval-org-server-decision.md`의 결정 제안(설정된 외부 endpoint + `ApprovalTransport` + fixture, 프로덕션 서버/HTTP binding 보류)은 수용 전이다. 이슈 #35는 열림이고 PRD-rest 20장 조직 서버 실체 항목은 미결이다. |
| M1-R2 | PRD-1 7장 `lifecycle_hooks` M1 소비자(`OnEnable`·`OnDisable`·`OnPolicyDeny`) seed 선언·프로덕션 dispatch(15장 밖) | **잔여** | pure dispatch(`crates/airhand-module/src/lifecycle.rs`, `crates/airhand-module/tests/lifecycle_hooks.rs`)와 host 토글·정책 deny 연결(`client/src-tauri/src/host/lifecycle.rs`, `host/gate.rs`, `host/terminal/mod.rs`)은 구현됐다. 그러나 61종 seed manifest의 `lifecycle_hooks`가 모두 빈 목록이라(`frozen_seed_manifests_currently_declare_no_m1_lifecycle_hooks`, `production_seed_dispatcher_emits_no_invocation_today`) 현재 프로덕션 dispatch invocation은 0건이다. |
| M1-R3 | M1 내용 중 `airhand-core` 추출·controller 크레이트 분리(PRD-3 16장 M1 행 내용, 게이트 조건 열 외 참고) | **미완·미검증** | `airhand-core` 별도 크레이트와 controller 크레이트 분리는 아직 없다. 게이트 통과 조건 열에는 없으므로 참고 공백으로 기록한다. |
| M1-R4 | 운영 피드 경계(참고) | **경계 기록** | `HostM1`은 persistent ledger와 정책/승인/consume/expire API를 제공하고 Tauri intake는 fixture/debug 전용으로 게이트했다. 실제 조직 정책·승인 피드/폴링/배포는 M1 fixture 경계 밖이며 in-process host/service 호출자가 seam을 호출해야 한다. |

## 3. PRD-3 15장 요구사항별 대조

이 장은 15장 본문의 요구사항만 대조한다. agent 소유권(M1-G2), #35(M1-R1), PRD-1 lifecycle_hooks(M1-R2)는 15장 수용 기준이 아니므로 이 장의 G1 판정에 섞지 않는다.

### 3.1 terminal (15.1)

| 요구사항 | 판정 | 증거 |
|---|---|---|
| `SessionMode::Terminal` 단독 세션에서만 연다. 데스크톱 하위 세션은 N7로 제외, view-only/application/extension/device-action에서는 명시 금지(8장 매트릭스) | 충족 | `crates/airhand-module/tests/pilot.rs::terminal_is_standalone_only_and_desktop_subsession_is_banned_n7`, `crates/airhand-module/tests/assembly.rs::desktop_terminal_ban_n7_is_always_enforced`, `crates/airhand-link/src/enforcement.rs::desktop_terminal_ban_and_view_only_module_matrix_use_pure_gate`, `crates/airhand-link/src/host/session.rs::{desktop_and_view_only_sessions_refuse_terminal_n7_path,application_and_extension_sessions_refuse_terminal_requests,view_only_downgrade_refuses_terminal_requests}`, `crates/airhand-module/seeds/manifests.json` terminal `session_modes=["Terminal"]` |
| 매니페스트 등록, feature 게이트, capability 광고, blind 요청 거부 의미론, 정책·승인·감사 vertical slice 관통. terminal은 무료 모듈이라 상품 판정 경로를 관통하지 않는다 | 충족 | `crates/airhand-module/tests/pilot.rs::{terminal_and_mic_seed_registration_matches_prd_1_section_7,terminal_and_mic_enter_decision_input_assembly}`, `crates/airhand-module/tests/frozen_tables.rs::independent_terminal_fixture_passes_without_catalog_oracle`, `crates/airhand-link/tests/standalone.rs::{detailed_stage_rejects_policy_entitlement_approval_and_toggle_only,standalone_boundary_enumerates_all_coarse_and_detailed_causes}`, `crates/airhand-link/src/host/session.rs::{terminal_session_captures_snapshot_and_policy_deny_terminates_it,terminal_session_non_policy_detailed_deny_ends_it,approval_expiry_terminates_active_allow_terminal_session,new_risky_terminal_session_fails_closed_when_audit_unavailable}` |
| 기존 `remote_terminal` config를 런타임 enable + 호스트 로컬 정책으로 마이그레이션. true는 로컬 allow, false는 로컬 deny, 조직 allow가 false를 덮지 못하고 조직 deny는 true를 덮는다. 거부 사유는 `policy_denied`, 즉시 deny 시 기존 kill 규칙 유지. 트레이 토글은 로컬 정책 값을 바꾼다 | 충족 | `client/src-tauri/src/host/gate.rs::{module_decision,local_remote_terminal_policy_denies_terminal_with_policy_denied_reason,module_decision_uses_host_m1_verified_decisions}`(로컬 false가 먼저 `PolicyDenied`를 반환하고, true일 때 M1 검증 결정의 deny가 적용됨), `client/src-tauri/src/host/terminal/mod.rs::{allowed,set_allowed,set_allowed_with_lifecycle,save_allowed}`, `client/src-tauri/src/lib.rs`의 `set_remote_terminal`/`Action::SetRemoteTerminal` 배선, `client/src-tauri/src/config.rs::remote_terminal_is_saved`, `host/gate.rs::terminal_toggle_dispatches_enable_and_disable_hooks_once_per_transition` |
| 정책 즉시 deny: 하위 세션 종료 + 셸 프로세스 kill + resume 금지 | 충족 | `crates/airhand-link/src/host/session.rs::{policy_immediate_deny_kills_terminal_shell_and_forbids_resume,snapshot_path_local_disable_kills_terminal_shell_and_forbids_resume,local_disable_kill_all_before_signal_reports_each_open_terminal_id}` |
| 페어링 해제: 해당 컨트롤러 키의 terminal 전부 kill, 재페어링해도 예전 terminal resume 불가 | 충족 | `client/src-tauri/src/host/gate.rs::forgetting_paired_controllers_kills_terminals_and_forbids_resume`(kill 후 pairing forget, 재페어링 resume 시 `TermError::Expired`), `crates/airhand-link/src/host/terminal.rs::snapshot_terminate_all_kills_attached_and_detached_and_forbids_resume` |
| 호스트 재시작: terminal은 복원하지 않는다 | 충족(코드 경로) | `TermHost`는 프로세스 메모리 `OnceLock`이며 resume token 테이블도 프로세스 내부에만 존재하고 디스크 복원 경로가 없다(`client/src-tauri/src/host/terminal/mod.rs`, `crates/airhand-link/src/host/terminal.rs`). 전용 재시작 회귀 테스트는 별도로 없다. |
| 수용 기준: `test-no-terminal` 빌드에서 xterm chunk와 terminal 전용 코드 제거(검사 대상 목록 + full diff 오라클 기준), 출하 controller 프로필에서 호스트 측 terminal 코드 제거. 데스크톱 PTY는 전용 크레이트가 없으므로 "PTY 의존성 제거"를 기준으로 쓰지 않는다 | 충족 | CI `m0-17-final-matrix`: `test-no-terminal-windows/macos/linux` 게이트 3셀 criterion 1–4 pass·`excluded artifacts 0`(criterion 2 독립 오라클 일치, criterion 4 제외 산출물 0); `controller-windows/macos/linux` criterion 4 pass·`excluded artifacts 0`; `client/tests/module-chunks.test.ts::{test-no-terminal build has no xterm chunk or terminal module code and M0-17 harness sees none,test-no-mic build drops mic-only chunks and encoder code but retains shared opus}`; `crates/airhand-module/src/pilot.rs` terminal `exclusive_chunks=["module-terminal","xterm"]` |
| 수용 기준: 정책 deny 시 단독 세션이 사유 코드와 함께 거부되고, view-only 강등 상태에서 terminal 요청이 거부된다 | 충족 | `crates/airhand-link/src/host/session.rs::{policy_immediate_deny_kills_terminal_shell_and_forbids_resume,snapshot_path_local_disable_kills_terminal_shell_and_forbids_resume}`의 `ModuleRefusal` `PolicyDenied`, `crates/airhand-link/src/host/session.rs::{view_only_downgrade_refuses_terminal_requests,view_only_accepts_media_but_no_control_requests}`, `crates/airhand-link/src/enforcement.rs::terminal_local_runtime_disabled_refusal_reason_is_policy_denied` |

### 3.2 mic (15.2)

| 요구사항 | 판정 | 증거 |
|---|---|---|
| 데스크톱·Extension 세션 중간 토글, 공유 의존성(`media.opus`, `usb.dock`), 데이터그램 경로, 다중 컨트롤러 점유 충돌 관통. mic는 무료 모듈. Extension mic는 위험 모듈로서 정책·승인·감사·독점 점유 규칙을 Desktop과 똑같이 적용 | 충족 | `crates/airhand-module/seeds/manifests.json` media.mic `session_modes=["Desktop","Extension"]`, `sharing="Exclusive"`; `crates/airhand-module/tests/pilot.rs::terminal_and_mic_seed_registration_matches_prd_1_section_7`; `crates/airhand-link/src/host/session.rs::{extension_mic_policy_deny_matches_desktop,extension_mic_approval_pending_then_expiry_matches_desktop,extension_mic_audit_failure_fails_closed_without_ending_core_session,extension_mic_exclusive_conflict_refuses_module_busy_without_preemption,normal_mid_session_mic_toggle_keeps_core_session_and_rechecks_snapshot}`; `crates/airhand-link/src/host/streams.rs::mic_datagrams_reach_the_platform_once_each` |
| 수용 기준: `test-no-mic` 빌드에서 mic 전용 코드·권한 제거, `media.opus`·`usb.dock`은 공유 의존성으로 잔존 구분. 출하 controller 프로필에서 호스트 측 mic 주입 코드 제거 | 충족 | CI `m0-17-final-matrix`: `test-no-mic-windows/macos/linux` 게이트 3셀 criterion 1–4 pass·`excluded artifacts 0`·공유 의존성 잔존 분류; `controller-windows/macos/linux` criterion 4 pass·`excluded artifacts 0`; `client/tests/module-chunks.test.ts::test-no-mic build drops mic-only chunks and encoder code but retains shared opus`; `crates/airhand-module/tests/pilot.rs::test_build_targets_consume_m0_17_features_and_keep_shared_dependencies` |
| 수용 기준: 세션 중 토글이 코어 세션을 끊지 않는다 | 충족 | `crates/airhand-link/src/host/session.rs::normal_mid_session_mic_toggle_keeps_core_session_and_rechecks_snapshot` |
| 수용 기준: 두 컨트롤러가 동시에 mic를 요청하면 `sharing` 규칙대로 처리 | 충족 | `crates/airhand-link/src/host/session.rs::concurrent_mic_requests_grant_one_controller_and_refuse_the_other`, `crates/airhand-link/src/enforcement.rs::{exclusive_arbiter_sequences_arrivals_refuses_busy_without_preemption_and_maps_busy_reason,exclusive_arrival_registration_orders_later_task_scheduling}` |
| 수용 기준: Extension mic 요청이 Desktop과 같은 정책·승인·감사·독점 점유 판정을 거침을 테스트로 고정 | 충족 | `crates/airhand-link/src/host/session.rs::{extension_mic_policy_deny_matches_desktop,extension_mic_approval_pending_then_expiry_matches_desktop,extension_mic_audit_failure_fails_closed_without_ending_core_session,extension_mic_exclusive_conflict_refuses_module_busy_without_preemption}` |
| mic lease: 호스트 도착 순서(단조 seq) 먼저인 쪽이 이기고 동률 판정 지점은 호스트 수신 큐. lease는 세션 종료·토글 off·호스트 deny·감사 실패 중 먼저 오는 사건으로 해제되고 해제 시 큐 오디오 폐기. 재획득은 snapshot 판정 재통과 | 충족 | `crates/airhand-link/src/host/streams.rs::{note_mic_arrival,resolve_pending_mic_arrivals}`; `crates/airhand-link/src/enforcement.rs::{exclusive_arbiter_sequences_arrivals_refuses_busy_without_preemption_and_maps_busy_reason,exclusive_arrival_registration_orders_later_task_scheduling}`; `crates/airhand-link/src/host/session.rs::{snapshot_path_policy_immediate_deny_terminates_active_mic,snapshot_path_local_runtime_disable_terminates_active_mic,snapshot_path_approval_expiry_terminates_pending_mic,snapshot_path_policy_allow_promotes_pending_mic_snapshot,mic_exclusive_lease_releases_after_platform_on_all_paths,normal_mid_session_mic_toggle_keeps_core_session_and_rechecks_snapshot}`; `client/src-tauri/src/host/mic/mod.rs::{queued_audio_is_discarded_when_lease_releases,one_session_at_a_time}` |
| mic 보안 경계: 방향은 컨트롤러 마이크 캡처→호스트 가상 장치 주입. 동의 주체는 호스트 사용자. 호스트 정책 deny 시 lease 해제·큐 오디오 폐기. Exclusive 점유는 선점 없이 `module_busy` 거부. mic는 도청 위험 모듈로 정책 TTL 만료 시 거부 대상 | 충족 | `client/src-tauri/src/host/mic/mod.rs` 렌더/주입 경로와 `client/src-tauri/src/host/session.rs::{mic_refusal,activate_mic}`; `extension_mic_exclusive_conflict_refuses_module_busy_without_preemption`; `snapshot_path_policy_ttl_expiry_terminates_active_risky_mic`; `snapshot_path_policy_immediate_deny_terminates_active_mic`; `crates/airhand-link/src/enforcement.rs::snapshot_exception_policy_ttl_expiry_terminates_risky_allow_and_audits` |
| 데이터그램 rate 상한을 매니페스트에 선언. 필드 `max_datagram_rate_per_sec`(u32), `media.mic`은 M1 안전 기본값 100 선언(20ms Opus 프레임 명목 50 데이터그램/초의 2배 여유, `datagram::MAX=1000` 기준 최대 100 kB/s) | 충족 | `crates/airhand-module/seeds/manifests.json` media.mic `max_datagram_rate_per_sec=100`; `crates/airhand-module/tests/manifest_validation.rs::datagram_rate_cap_is_declared_only_by_media_mic`; `crates/airhand-module/tests/seed_manifests.rs::media_mic_declares_datagram_rate_cap_and_other_seeds_do_not`; `crates/airhand-link/src/controller/session.rs::{mic_rate_cap_comes_from_the_manifest_catalog,mic_rate_limiter_keeps_nominal_fifty_frames_per_second,mic_rate_limiter_drops_above_cap_and_recovers}` |
| 마지막 단락: 두 파일럿 통과 전 M2 확산 금지, 미검증 목록(bulk형 clipboard, display topology, camera, server module, 상품 토큰 경로 `ui.branding`)과 bulk형 1종 `clipboard.files`의 M2 확산 전 같은 틀 검증, mic 점유 충돌 변별력 낮음 인정 | 충족(경계 기록) | 이 보고서 6장과 `docs/prd/M2-issues.md`·`M2-issue-map.md`·`M2-preconditions.md`에 미검증 목록과 `clipboard.files` M2-01 검증을 기록했다. 구현 수용 기준이 아니라 M2 진입 전제·미검증 목록이다. |

## 4. CI 실행·산출물 증거와 검증 한계

### 4.1 최신 CI 실행과 19셀 매트릭스

- 실행: [run 51929584049](https://github.com/acc0mplish/Rete/actions/runs/51929584049), `headSha=165daa004c164c91df1259324d05cf4786975f0c`, `event=push`, `status=completed`, `conclusion=success`, `run_attempt=2`, 생성 `2026-12-26T09:40:46Z`, 완료 `2026-12-26T10:28:14Z`. 1차 시도에서 macOS batch가 취소되어 `--failed` 재실행했고, 2차 시도에서 `profile-matrix macOS batch`가 `2026-12-26T10:11:38Z`~`10:27:13Z` 실행돼 success로 완료됐다. 나머지 작업은 1차 시도에서 success였다.
- CI 작업 결론: `CI gates`, `CI Python tests`, `Rust workspace tests`, `Client tests`, `Client desktop and web workspace tests`, `Plan profile matrix`, 개별 `profile-matrix` 셀·`profile-matrix macOS batch`, `Profile matrix gate`, `CI duration budget` 모두 success.
- `CI gates` 13개 상시 게이트 `PASS`: `v5-consistency`, `inventory-generator`, `completeness`, `manifest-drift`, `appendix-references`, `role-code-paths`, `profile-matrix`, `store-permissions`, `string-guard`, `baseline-immutability`, `manifest-seed-strings`, `sbom`(CycloneDX 774 components: 688 cargo, 86 npm), `ci-budget`.
- `m0-17-final-matrix` 산출물(다운로드 검증): `evidence_status=gate_evidence`, `evidence_reason="all gate-strength cells passed in this run"`, `enforce_gate={enforced:true, failures:[], ok:true}`; 요약 `cells=19, pass=19, fail=0, not_run=0, deferred_fail=0, gate_cells=6, gate_pass=6, gate_fail=0, gate_not_run=0, gate_status=pass`.
- 셀별 결과(산출물 `cells[]` 및 `Profile matrix gate` 로그 `FINAL matrix` 확인):
  - `agent-windows/macos/linux`: deferred, criterion `1:pass,2:pass,3:pass,4:pass`, `excluded artifacts 0`, `shared_retained_classified_count=4`.
  - `controller-windows/macos/linux`: deferred, criterion `1-4:pass`, `excluded artifacts 0`, `shared_retained_classified_count=6`.
  - `test-no-terminal-windows/macos/linux`: gate, criterion `1-4:pass`, `excluded artifacts 0`, `shared_retained_classified_count=3/3/3`.
  - `test-no-mic-windows/macos/linux`: gate, criterion `1-4:pass`, `excluded artifacts 0`, `shared_retained_classified_count=2/3/2`.
  - `full-windows/macos/linux`: deferred, criterion `1-4:pass`; `controller-android`, `controller-ios`, `relay-server`, `web-console-web-server`(시드 계산 4셀): deferred, criterion `1-4:pass`.
- `profile-matrix macOS batch` 로그(2차 시도): `PASS cell full-macos`, `controller-macos`, `agent-macos`, `test-no-terminal-macos`, `test-no-mic-macos`, `controller-ios` 전부 success. 로컬 작업자 보고의 macOS agent 셀 0 위반과 일치하며, 최종 근거는 CI 산출물이다.

### 4.2 CI 지속시간 예산(별도 기록)

- 최신 run `51929584049`의 `CI duration budget` 작업은 success이며 `BUDGET WARN: cells=19 pass=18 warn=1 fail=0 pending=0 (window=5, ratio=1.2, consecutive_failures=2)`다. 경고 1건은 `agent-linux: baseline=671.6s recent_limit=657.6s latest=670.451s streak=1`이며, 연속 2회 기준에는 미달해 실패로 승격되지 않았다. 직전 run `51917712364`에서 WARN이던 `full-macos`는 이번 run에서 `baseline=573.8s recent_limit=688.5s latest=657.31s streak=0`로 pass다.
- 과거 run `51904197756`(`0d11599`)은 `CI duration budget` 작업의 `Evaluate 120 percent median budget rule` 단계가 실패해 run overall이 red였다. 해당 실행에서 `Profile matrix gate`를 포함한 다른 작업은 success였다. 이번 최신 run은 매트릭스·게이트·예산 작업 모두 success지만 agent-linux WARN 1건은 잔여 관찰 항목이다.

### 4.3 테스트 수: CI Linux와 로컬 macOS 차이

- CI Linux(`ubuntu-latest`) run `51929584049`:
  - `cargo test --workspace --locked`: 75개 테스트 바이너리 992 passed, 0 failed, 4 ignored. 별도 `cargo test -p airhand-link --no-default-features --locked`: 4개 바이너리 65 passed, 0 failed.
  - `cargo test --manifest-path client/src-tauri/Cargo.toml --lib --locked`: 293 passed, 0 failed, 24 ignored. `cargo test --manifest-path web/Cargo.toml --locked`: 13 passed, 0 failed(데스크톱·웹 합계 306 passed, 0 failed).
  - client `npm test`: 325 tests, 325 pass, 0 fail.
  - Python 테스트: PRD 문서 25, M0 gate report validator 24, string guard 17, CI gate violation reproduction 33, M0-17 harness 26, registry bindings 6 모두 OK.
- 로컬 macOS 보조 점검(과거 스냅샷 `5caab5e`, 참고 기록; 최신 스냅샷 판정은 CI run `51929584049` 기준):
  - `cargo test -p airhand-link --lib --locked`: 303 passed, 0 failed, 1 ignored.
  - `cargo test --manifest-path client/src-tauri/Cargo.toml --lib --locked`: 첫 병렬 실행 306 passed, 1 failed, 21 ignored(328 total). 실패는 `host::gate::tests::module_decision_uses_host_m1_verified_decisions`이며, 다른 테스트가 프로세스 전역 `terminal::set_allowed(false)`를 바꾸는 동안 해당 테스트가 `TERMINAL_STATE` 락을 잡지 않아 발생한 테스트 간 전역 상태 경합이다. 같은 바이너리 단독 재실행과 `--test-threads=1` 전체 재실행은 각각 `1 passed`·`307 passed, 0 failed, 21 ignored`로 통과했다. CI Linux의 client lib 테스트 수(306 total)와 로컬 macOS(328 total)의 차이는 플랫폼별 `cfg` 테스트 차이(22개)이며, 로컬 병렬 실행의 1건 실패는 CI에서 재현되지 않은 테스트 격리 문제로 별도 기록한다. 최신 스냅샷 `165daa0`에서는 로컬 전체 테스트 재실행 대신 CI 결과를 기준으로 한다.
  - 현재 스냅샷 `165daa0` 로컬 정적·문서 검사: `python3 docs/prd/check_prd_consistency_v5.py docs/prd` → `FAIL 0 / WARN 0`, `python3 docs/prd/check_appendices.py docs/prd` → `PASS ... fails=0`, `python3 scripts/string_guard.py` → `OK`(19647 occurrences in 578 files; baseline 19706), `python3 docs/prd/gen_inventory.py --check` → `OK 미매핑 0건, 중복 0건, 매니페스트 차집합 0건`.

### 4.4 rename readiness preflight

- `python3 scripts/ci/check_rename_readiness.py --check` 실제 출력(스냅샷 `165daa0`): `scanned files: 974 (binary skipped: 35)`, `rename-target categories with remaining airhand identifiers: 10/10`, `rename-target occurrences remaining: 8113 across 688 file(s)`, `frozen-wire occurrences (must NOT change): 177 across 14 file(s)`, `unresolved appendix E decisions: 5/5`, `OK: rename readiness preflight passed (--check appendix E parsed, scan completed, rename not started: 8113 rename-target occurrence(s) remain, 5 unresolved decision(s))`.
- 이전 보고서의 7434/6866·7829 등 과거 수치 대신 현재 스냅샷 `165daa0` 실제 출력 **8113건·미결 5개**를 기록한다. 이 검사기는 preflight/informational이며 개명 게이트 자체는 부록 E 미결 결정과 상표·스토어 확인 전까지 수행하지 않는다.

## 5. 반영된 M1 수정과 잔여 공백

### 반영된 수정

- **프로필·빌드**: `profile-controller`/`profile-agent` 컴파일 타임 제외, agent headless frontend entry, 프로필별 macOS `Info.base.plist` + `Info.<profile>.plist` dev/릴리스 병합, Tauri wrapper profile 단일 해석·Windows 안전 config 경로화, artifact collector longest-prefix 소유권 수정. `acbe5f0`에서 config-coupled shell 모듈(`i18n`/`theme`/`build_info`)과 Wayland stub을 `config/`(`core.identity`)로, host audit adapter와 agent 전용 stubs를 `host/`(`core.host`)로 이동하고, agent 전용 awdl/sysinfo stand-in 및 shared root 파일(`lib.rs`/`main.rs`/`status.rs`) 선언·headless agent route 등록으로 agent 3셀 criterion 4 위반을 해소했다.
- **terminal**: `remote_terminal=false`를 상세 `policy_denied`로 사유 매핑, `forget_paired` terminal kill, standalone terminal 상세 deny 강제 종료, kill_all 경합 시 terminal별 refusal ID 보존, Application/Extension/view-only 거부 테스트.
- **mic**: receive-order 기반 `ExclusiveModuleArbiter`, `module_busy` 거부, lease 해제 시 큐 오디오 폐기·platform mic 해제 후 lease 반납, Extension parity·두 컨트롤러·중간 토글 테스트, `max_datagram_rate_per_sec`(media.mic=100) 선언 및 controller GCRA 런타임 강제.
- **감사·정책·승인**: `HostAuditSink` 해시체인 저장과 감사 불가 신규 위험 모듈 fail-closed, peer hash prefix·16-byte 광고 session audit ID, `HostM1` 정책/승인/ledger seam, grant 만료·Approved→Pending→Allow·consume_grant Allow 전환·최신/deny 우선순위·정책 stale 미래 판정 반영, persistent grant ledger 경로와 fixture/debug 전용 Tauri intake IPC.
- **lifecycle**: `OnEnable`/`OnDisable`/`OnPolicyDeny` pure dispatch와 host 토글·정책 deny 연결, release `panic=unwind`로 sink panic 격리, privacy settings SAVE 락 해제 후 dispatch.
- **M2 선행**: `client/build-identity.json` 단일 출처, mobile/web resolver·updater plan 메타데이터·심링크/CLI/이미지 검증, identity single-source preflight checker, rename readiness scanner, 서버 DB·감사 경로 마이그레이션 헬퍼, M2 이슈/선행 결정 문서. 스냅샷 `165daa0`까지 `49bf3f1` 감사 마이그레이션 잠금·grant·디렉터리 권한 경화, `c5e6893` 대기 승인 완료·감사 fail-closed 효과 수정, `f83c30c` 서버 DB 마이그레이션 fail-closed 시작·롤백 경화, `165daa0` 모바일 업데이트 프로필 환경 선택 배선이 반영됐다.

### 잔여 공백(게이트 통과·M1 완료 선언 전 해소 필요)

1. **#35 결정 수락**: `docs/prd/M1-approval-org-server-decision.md`의 M1 조직 서버 실체 결정 제안(설정된 외부 endpoint + `ApprovalTransport` + fixture, 프로덕션 서버/HTTP binding 보류)에 대한 사용자·제품 수락이 없다. 이슈 #35는 열림이고 PRD-rest 20장은 미결이다. 15장 수용 기준 자체와는 별도 항목이다.
2. **lifecycle hook seed 선언 부재**: pure dispatch와 host 연결은 구현됐지만 61종 seed manifest의 `lifecycle_hooks`가 모두 비어 있어 현재 프로덕션 dispatch invocation은 0건이다. 실제 hook 소비가 필요하면 manifest seed 선언과 M1 소비자 계약을 함께 갱신해야 한다. 15장 수용 기준 자체와는 별도 항목이다.
3. **운영 피드 경계**: `HostM1`은 persistent ledger와 정책/승인/consume/expire API를 제공하고 Tauri intake는 fixture/debug 전용으로 게이트했다. 실제 조직 정책·승인 피드/폴링/배포는 M1 fixture 경계 밖이며, in-process host/service 호출자가 seam을 호출해야 한다.
4. **참고 항목**: `airhand-core` 추출·controller 크레이트 분리(게이트 열 외)는 후속 정리 대상이다.
5. **로컬 테스트 격리 관찰**: 로컬 macOS 병렬 실행에서 `host::gate::tests::module_decision_uses_host_m1_verified_decisions`가 전역 `terminal::set_allowed` 상태 경합으로 1회 실패했다(단독/직렬 재실행 통과, CI Linux 통과). M1 기능 결함은 아니지만 후속 테스트 안정화 항목으로 남긴다.

## 6. M2 진행에 대한 영향

- M2 확산 착수 전제는 두 파일럿 통과와 `clipboard.files` bulk 검증이다(PRD-3 15·16장). PRD-3 15장 수용 기준과 agent/controller 0건 게이트는 최신 CI run `51929584049`에서 충족됐다. 다만 M1 이관 이슈 #35 결정 제안 수용과 lifecycle seed hook 잔여가 남아 있어 M1 단계 완료 선언과 M2 확산 착수는 보류한다.
- M2 이슈 분해·부록 E 사전 점검은 `docs/prd/M2-issues.md`, `docs/prd/M2-issue-map.md`, `docs/prd/M2-preconditions.md`, `scripts/ci/check_rename_readiness.py`에 기록했다(현재 readiness preflight 8113건·미결 5개). 개명 게이트 자체는 부록 E 미결 결정과 상표·스토어 확인 전까지 수행하지 않는다.
