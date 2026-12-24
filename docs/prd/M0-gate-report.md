# M0 게이트 검증 보고서 (M0-21)

- 작성일: 2026-12-24
- 소유 이슈: [#31](https://github.com/acc0mplish/Rete/issues/31) (M0-21)
- 기준 문서: `docs/prd/M0-issues.md` 0장 게이트 정의·4장 완료 판정 체크리스트, PRD-3 16장 M0 게이트, PRD-1 2장 성공 지표, `docs/ci/CI_GATES.md`
- 이 문서는 게이트 증거와 범위 완료 증거를 분리해 모은 감사 추적 문서다. M0 완료 선언이 아니며, 게이트 전체 통과 선언도 아니다.

## 1. 최종 판정

- 최종 판정: **M0 미완료 (M0 완료 선언 불가)**
- 판정 규칙: 게이트 6항목과 범위 완료 14항목이 모두 충족된 경우에만 완료 판정이 성립한다(`docs/prd/M0-issues.md` 4장).
- 현재 상태:
  - 완료 게이트 ④(프로필 빌드 매트릭스 19셀 최종 실행)는 차단 B2로 미확인이다.
  - 범위 완료의 M0-18 AC #3은 실제 Desktop 하드웨어·캡처 경로 재측정(3회×100표본, 총 600측정, 풀링 0.6899 RTT, 3/3 PASS)으로 기준을 만족해 차단 B1은 해소(PASS)됐다. 원격 릴레이/네트워크 재측정은 M1 잔여다. M0-19는 차단 B2로 부분 미완이다.
  - 따라서 이 보고서는 M0 미완료를 기록하며, 게이트 전체 통과나 M0 완료로 선언하지 않는다.
- 상태 표기 규칙:
  - `증거 확보`: 코드·테스트·로컬 재현 증거가 있고 CI 워크플로 게이트에 연결되어 있음을 뜻한다. 상시 CI 실제 실행 기록은 M0-19 차단 해소 후 확정한다.
  - `부분(차단)`: 일부 하위 항목은 증거가 있으나 차단 항목이 남아 있다.
  - `차단`: 미해소 차단 항목이 있어 게이트 또는 범위 완료 판정을 보류한다.
- 이 보고서 작성 시점에 `.github/workflows/ci.yml`의 실제 GitHub Actions 실행 기록은 확인되지 않았다. 따라서 CI 근거는 워크플로 파일·게이트 ID·로컬 명령 결과이며, 가상의 CI 실행 ID를 링크하지 않는다.

## 2. 차단 항목과 해소 기록

| ID | 이슈 | 상태 | 내용 | 증거 |
|---|---|---|---|---|
| B1 | [#13](https://github.com/acc0mplish/Rete/issues/13) M0-18 AC #3 | 해소(PASS) | 실제 하드웨어 Desktop·ScreenCaptureKit→VideoToolbox 캡처 경로로 기준선·이동 후를 3회×100표본(총 600측정) 재측정했다. 풀링 중앙값 차이 16.827ms, RTT 24.393ms로 0.6899 RTT이며 3/3 실행이 1 RTT 이내 기준을 만족했다. 모든 표본에서 첫 실제 영상 프레임을 확인했다. 릴레이는 10ms 단방향 지연의 루프백 UDP이며 실제 원격 릴레이/네트워크 재측정은 M1 잔여다. 합성 아티팩트는 `real_hardware_measurement.performed=false`, `issue_13_close_blocked=true`, `gate_decision_request.status=BLOCKED`, 합성 1.042 RTT FAIL(최악 1.1814)을 그대로 유지한다. | `client/src-tauri/bench-results/m0-18-desktop-session-start-latency.json`, `client/src-tauri/src/host/session/latency_bench.rs`, `client/src-tauri/scripts/measure_m0_18_desktop_latency.py`, `crates/airhand-link/bench-results/m0-18-session-start-latency.json`, 커밋 `dd8af02`, `1da20e5`, `b88ee42`, `fb2d471`, `37ae8b6` |
| B2 | [#30](https://github.com/acc0mplish/Rete/issues/30) M0-19 | 차단 | CI 예산 기준선이 첫 실제 CI 보정을 기다린다. `docs/ci/budget-baseline.json`은 로컬 macOS arm64 호스트에서 실행 가능한 9셀(맥 빌드 5셀+시드 계산 4셀)만 `status=measured`, `source=local_host_measurement`, `provenance.scope=local_host_not_ci`로 실측 기록했고, Windows/Linux 빌드 10셀은 아직 `pending_measurement`이고 `baseline_seconds=null`, `source=pending_first_live_ci_calibration`이다. `measurement_status`는 `pending_first_live_ci_calibration`이며 `docs/ci/budget-history.json`에는 로컬 실측 run 1건만 있다. `ci-budget` 게이트는 `BUDGET PENDING`(rc 3)이고 PASS가 아니다. 19셀 OS 매트릭스 최종 실행(실물 빌드 15셀+시드 계산 4셀, 게이트 강도 테스트 빌드 6셀)은 실제 GitHub Actions 실행 증거가 없다. 로컬 macOS 산출물을 M0-17 하네스에 투입한 결과는 `provisional_not_gate_evidence`이고 시드 계산 4셀만 `pass`, 맥 빌드 5셀은 게이트 강도 2셀 포함 criterion 4에서 `console.web` 경로 2건(`client/src/components/WebUnsupported.tsx`, `client/src/lib/backend/web.ts`) 때문에 실패, 나머지 10셀은 `not_run`이다. 체크인된 `crates/airhand-module/reports/m0-17-provisional-matrix.json`은 `provisional_not_gate_evidence`이고 게이트 강도 셀 6셀은 `not_evaluated`다. | `docs/ci/budget-baseline.json`, `docs/ci/budget-history.json`, `docs/ci/CI_GATES.md`, `scripts/ci/ci_budget.py`, `scripts/ci/run_matrix_cell.py`, `.github/workflows/ci.yml`, `crates/airhand-module/reports/m0-17-provisional-matrix.json` |

## 3. 게이트 대조표 (4장 게이트 6항목)

| ID | 4장 체크리스트 항목 | 판정 | 증거 |
|---|---|---|---|
| G1 | 완료 게이트 ① 판정 결정표 테스트 전 셀 통과 (M0-07) | 증거 확보 | [#16](https://github.com/acc0mplish/Rete/issues/16). 커밋 `4f7c5b0`, `882d7c4`, `9c831f5`. 테스트 `decision_table_denominator_43_cells_all_pass`·`reason_codes_match_prd2_appendix_g`(`crates/airhand-module/tests/decision_table.rs`). CI 작업 `rust-tests`의 `cargo test --workspace --locked`. 로컬 실행은 7절을 따른다. |
| G2 | 완료 게이트 ② 인벤토리 미매핑 0건, 분모 ①–④ 전수 (M0-05) — completeness 주장은 데스크톱+프로토콜 범위로 한정 표기 | 증거 확보 | [#18](https://github.com/acc0mplish/Rete/issues/18). 커밋 `8bb5746`, `13c401f`. 검사기 `docs/prd/gen_inventory.py --check`, CI 게이트 `inventory-generator`·`completeness`. 테스트 `test_denominators_are_frozen`·`test_declaration_removed_fails`·`test_duplicate_declaration_fails`·`test_overlapping_inventory_variant_fails`(`docs/prd/tests/test_gen_inventory.py`). completeness 범위는 데스크톱+프로토콜 한정이며 Android/iOS 네이티브와 `crates/airhand-mobile`을 제외한다. 깨끗한 체크아웃에서는 `client/src/lib/riv_web.wasm` 생성 산출물이 없으면 INVENTORY 잔여 파일 수가 1 차이 나므로 CI 선행 단계(`client/scripts/build-riv-web.mjs`)가 필요하다. |
| G3 | 완료 게이트 ③ 호환 매트릭스 계약 테스트 전 셀 통과 (M0-14) | 증거 확보 | [#26](https://github.com/acc0mplish/Rete/issues/26). 커밋 `db1c773`, `0e76505`. 세대 조합 13셀 테스트 `cell_01_legacy_controller_against_new_host_is_incompatible`에서 `cell_13_host_floor_above_intersection_is_incompatible`까지(`crates/airhand-proto/tests/negotiation.rs`, `crates/airhand-link/src/secure/m0_14.rs`). 확장 축 4셀 `axis_direct_connection_uses_the_same_session_matrix`·`axis_web_console_uses_server_side_controller_version`·`axis_mobile_uses_the_shared_session_matrix`(`crates/airhand-link/src/secure/m0_14.rs`), `signal_version_mismatch_is_rejected_explicitly`(`crates/airhand-link/src/net.rs`), `mobile_session_matrix_is_the_shared_core_matrix`(`crates/airhand-mobile/src/ctl.rs`). M0-22 계약 고정 `session_2_bytes_are_pinned`·`new_controller_displays_plaintext_malformed_as_incompatible`(`crates/airhand-link/src/secure/m0_22.rs`). CI 작업 `rust-tests`. |
| G4 | 완료 게이트 ④ 프로필 빌드 매트릭스 19셀(실물 빌드 15+시드 계산 4) 최종 실행 상시 CI 통과, 게이트 강도 셀(테스트 빌드 6셀) 0건 기준 적용, controller·agent 데스크톱 6셀은 기록만 하고 M1 게이트로 유예 (M0-17, M0-19, M0-20) | 차단 | [#21](https://github.com/acc0mplish/Rete/issues/21), [#28](https://github.com/acc0mplish/Rete/issues/28), [#30](https://github.com/acc0mplish/Rete/issues/30). 커밋 `eb26aa1`, `46da952`, `00e194f`, `3525b1d`, `70182b4`, `2299243`. 하네스 `crates/airhand-module/scripts/m0_17_harness.py`, 오라클 `crates/airhand-module/seeds/profile_matrix.json`, 테스트 `all_19_cells_match_independent_prd_oracle`·`only_the_six_test_build_cells_are_gate_strength`(`crates/airhand-module/tests/profile_matrix.rs`). CI 게이트 `profile-matrix`·`store-permissions`, 워크플로 작업 `matrix-plan`·`profile-matrix`·`matrix-gate`·`budget`. 잠정 보고서 `crates/airhand-module/reports/m0-17-provisional-matrix.json`은 `provisional_not_gate_evidence`이고 19셀 중 17셀 `not_run`, 게이트 셀 6셀 `not_evaluated`다. 로컬 macOS 호스트에서 실행한 9셀 산출물의 하네스 판정은 시드 계산 4셀 `pass`, 맥 빌드 5셀 criterion 4 실패(`console.web` 경로 2건), 나머지 10셀 `not_run`이며 `provisional_not_gate_evidence`다. 차단 B2. |
| G5 | 시드 동결 게이트: role_code_paths 파일시스템 실재 대조 CI 상시 실행 (M0-06, M0-19) | 증거 확보 | [#19](https://github.com/acc0mplish/Rete/issues/19), [#18](https://github.com/acc0mplish/Rete/issues/18). 커밋 `8bb5746`, `13c401f`. 검사기 `docs/prd/gen_inventory.py --check`, CI 게이트 `role-code-paths`. 테스트 `test_actual_role_code_paths_pass`·`test_exact_path_missing_fails`·`test_stale_shared_allowlist_fails`·`test_check_output_states_scope_and_seed_freeze`(`docs/prd/tests/test_gen_inventory.py`). 로컬 출력은 `M0-06 role_code_paths: exact 실재 102`와 `시드 동결 선언 가능: role_code_paths 파일시스템 실재 대조 PASS`다. 시드 동결 대조 자체의 로컬 증거는 확보했으나, 상시 CI 상시 실행 기록은 차단 B2(M0-19) 대기로 미확정이며, 이 항목의 CI 실행 확인도 B2 해소 후 확정한다. |
| G6 | 부록 D golden 게이트: 신규 variant 12행 golden 전수 대조표 완성 (M0-23 소유, M0-13·M0-15 등록분 포함), golden-bytes 판정 ① 성립 (M0-22) | 증거 확보 | [#22](https://github.com/acc0mplish/Rete/issues/22), [#24](https://github.com/acc0mplish/Rete/issues/24), [#27](https://github.com/acc0mplish/Rete/issues/27), [#1](https://github.com/acc0mplish/Rete/issues/1). 커밋 `780d22f`, `32ad61e`, `80e6342`, `c30146c`, `e00dff7`, `532e38e`. 대조표 `crates/airhand-proto/tests/golden/appendix_d.json` 12행 전수는 5절에 있다. 테스트 `appendix_d_golden_table_tracks_all_twelve_rows`·`approval_and_refusal_golden_bytes_match_appendix_d_table`(`crates/airhand-proto/tests/session2.rs`), `module_control_and_bulk_four_rows_match_appendix_d_golden_table`(`crates/airhand-proto/tests/envelope.rs`), `capability_update_two_rows_match_m0_23_golden_table`(`crates/airhand-proto/tests/m0_13.rs`), `session_2_bytes_are_pinned`(`crates/airhand-link/src/secure/m0_22.rs`). 판정 ① 성립 근거는 `docs/prd/M0-22-result.md`다. CI 작업 `rust-tests`. |

## 4. 범위 완료 대조표 (4장 범위 완료 14항목)

| ID | 4장 체크리스트 항목 | 판정 | 증거 |
|---|---|---|---|
| S1 | 코어 크레이트 골격과 어댑터 경계, IO·암호화 의존 0건 (M0-01) | 증거 확보 | [#2](https://github.com/acc0mplish/Rete/issues/2). 커밋 `69da9e5`. `crates/airhand-module/src/lib.rs`, `crates/airhand-module/src/adapter.rs`, 테스트 `adapter_ports_are_implementable_without_core_dependencies`(`crates/airhand-module/tests/boundary.rs`), 검사 스크립트 `crates/airhand-module/scripts/check-deps.py`(허용 목록 비어 있음, IO·암호화 의존 0). CI 작업 `rust-tests`. |
| S2 | 매니페스트 스키마·검증 규칙, 감사 이벤트 4종↔11종 대응표, 설계 결정 집행 검사 (M0-02) | 증거 확보 | [#12](https://github.com/acc0mplish/Rete/issues/12). 커밋 `2cf4259`, `c1bf753`, `8428751`. 테스트 `manifest_shape_covers_every_schema_field`(`crates/airhand-module/tests/manifest_schema.rs`), `validation_table_row_*` 계열·`entitlement_is_some_only_for_ui_branding`·`ops_wall_accepts_only_control_lane_and_never_drop_policy`·`module_standalone_session_modes_are_restricted_and_forced`(`crates/airhand-module/tests/manifest_validation.rs`), `e03_mapping_covers_all_eleven_values`·`approval_is_only_value_2_with_reason_5`·`entitlement_failure_is_ui_branding_only_with_reason_6_or_7`·`chain_anchor_belongs_to_no_kind_and_is_internal`(`crates/airhand-module/tests/audit_mapping.rs`). CI 작업 `rust-tests`. |
| S3 | 61종 시드 전 필드 검증 통과, 필드별 값 원본 표와 차집합 0건, extension_id 대조 (M0-04) | 증거 확보 | [#15](https://github.com/acc0mplish/Rete/issues/15). 커밋 `0ff348c`, `c3fe934`. 산출물 `crates/airhand-module/seeds/manifests.json`, `docs/prd/M0-04-seed-sources.md`. 테스트 `all_61_seed_manifests_pass_m0_02_validation`·`extension_ids_match_appendix_c_and_synthetic_entries`·`field_source_table_covers_all_39_fields_without_empty_rows`·`entitlement_is_ui_branding_only_and_product_catalog_matches_prd3`(`crates/airhand-module/tests/seed_manifests.rs`), `all_61_module_specs_match_independent_prd_digest`·`tombstones_match_independent_appendix_c`(`crates/airhand-module/tests/frozen_tables.rs`). CI 게이트 `manifest-drift`. |
| S4 | 레지스트리 코드 생성 4개 언어와 드리프트 검사 동작 (M0-03) | 증거 확보 | [#17](https://github.com/acc0mplish/Rete/issues/17). 커밋 `e912f66`, `4e92387`. 스크립트 `crates/airhand-module/scripts/generate_registry_bindings.py`, 테스트 `test_generate_then_check_passes`·`test_check_fails_when_source_edited_without_regeneration`(`crates/airhand-module/scripts/test_registry_bindings.py`). 생성물 `crates/airhand-module/src/registry/generated.rs`, `client/src/generated/moduleRegistry.ts`, `android/app/src/main/java/app/airhand/android/module/RegistryBindings.kt`, `ios/Shared/ModuleRegistryBindings.swift`. 테스트 `generated_registry_matches_all_61_seed_manifests`(`crates/airhand-module/tests/registry_bindings.rs`). CI 게이트 `manifest-drift`. |
| S5 | Pending 상태기계 전이 전수 테스트 (M0-08) | 증거 확보 | [#20](https://github.com/acc0mplish/Rete/issues/20). 커밋 `0fc7db5`. 구현 `crates/airhand-module/src/pending.rs`, 테스트 `pending_denominator_47_cells_all_pass`(`crates/airhand-module/tests/pending_lifecycle.rs`). CI 작업 `rust-tests`. |
| S6 | 승인·거부 variant 코덱과 append 인코딩 규칙 테스트 (M0-23) | 증거 확보 | [#22](https://github.com/acc0mplish/Rete/issues/22). 커밋 `780d22f`, `32ad61e`. 테스트 `approval_and_refusal_golden_bytes_match_appendix_d_table`·`controller_intro_is_always_twelve_elements_with_explicit_defaults`·`host_verdict_is_always_four_elements_and_refusals_ignore_append_fields`·`short_arrays_decode_with_tail_defaults`·`malformed_payload_shapes_discard_only_the_message`(`crates/airhand-proto/tests/session2.rs`). CI 작업 `rust-tests`. |
| S7 | capability 광고 생성·코덱 골든과 생성 측 테스트 (M0-13) | 증거 확보 | [#24](https://github.com/acc0mplish/Rete/issues/24). 커밋 `80e6342`. 구현 `crates/airhand-proto/src/advertisement.rs`, `crates/airhand-proto/src/capability.rs`. 테스트 `golden_vectors_are_written_independently_from_appendix_f`·`decoding_rejects_duplicates_and_order_violations`·`capability_update_two_rows_match_m0_23_golden_table`·`sender_generation_starts_at_zero_and_first_update_is_one`·`safety_code_gate_blocks_capability_advertisement_before_confirmation`(`crates/airhand-proto/tests/m0_13.rs`), `windows_seed_advertisements_match_independent_golden_bytes`·`role_filter_drops_host_only_modules_from_controller_and_vice_versa`·`advertise_priority_omission_orders_lowest_then_smallest_extension_id`(`crates/airhand-module/tests/advertisement.rs`). CI 작업 `rust-tests`. |
| S8 | envelope 합성 3종 전 경로와 drop_policy 3종, ModuleStandalone coarse/상세 경계 (M0-15, M0-16) | 증거 확보 | [#27](https://github.com/acc0mplish/Rete/issues/27), [#29](https://github.com/acc0mplish/Rete/issues/29). 커밋 `c30146c`, `e00dff7`, `1222ad1`, `2c19111`. 구현 `crates/airhand-link/src/envelope.rs`, `crates/airhand-link/src/standalone.rs`. 테스트 `open_accept_data_close_roundtrip_all_three_synthetic_modules`·`drop_policy_three_synthetic_modules`·`queue_isolation_priority_fairness_and_starvation`·`wire_security_floor_negotiation_and_advertised_min`(`crates/airhand-link/tests/envelope_flow.rs`), 처분표 41테스트(`crates/airhand-link/tests/envelope_disposition.rs`), `coarse_rejections_are_exactly_version_pairing_and_standalone_unavailable`·`detailed_stage_rejects_policy_entitlement_approval_and_toggle_only`·`one_side_compiled_out_accepts_coarse_then_open_is_refused_peer_unsupported`·`agent_profile_m1_coarse_rejects_module_standalone`(`crates/airhand-link/tests/standalone.rs`). CI 작업 `rust-tests`. |
| S9 | 판정 입력 조립 어댑터와 신원 검증 인터페이스 (M0-24, M0-09) | 증거 확보 | [#23](https://github.com/acc0mplish/Rete/issues/23), [#11](https://github.com/acc0mplish/Rete/issues/11). 커밋 `f0fcb4a`, `6710f2e`, `ec73c99`, `9f8c0ad`. 테스트 `decision_input_kinds_denominator_11_all_pass`·`session_mode_outside_declaration_is_rejected`·`view_only_downgrade_is_enforced`·`desktop_terminal_ban_n7_is_always_enforced`(`crates/airhand-module/tests/assembly.rs`), `device_id_fixture_vectors`·`group_id_and_device_id_spaces_are_separated`(`crates/airhand-module/tests/identity_vectors.rs`), `proof_cbor_golden_vector`·`tampered_signature_is_rejected`·`tofu_is_forbidden`(`crates/airhand-module/tests/identity_proof.rs`), `admin_channel_pins_org_key_and_refuses_tofu`·`clone_detection_verdicts`·`server_authentication_fails_closed_on_revocation_states`(`crates/airhand-module/tests/identity_trust.rs`). CI 작업 `rust-tests`. |
| S10 | test-no-terminal·test-no-mic 검사에서 전용 산출물 부재와 공유 의존성 잔존 구분 (M0-20) | 증거 확보 | [#28](https://github.com/acc0mplish/Rete/issues/28). 커밋 `00e194f`, `758e3aa`. 산출물 `client/src/modules/pilot-targets.json`, `crates/airhand-module/src/pilot.rs`, `crates/airhand-module/src/bin/airhand-pilot-targets.rs`. 테스트 `test_build_targets_consume_m0_17_features_and_keep_shared_dependencies`·`mic_permission_is_shared_with_media_audio_and_not_mic_exclusive`·`terminal_and_mic_enter_decision_input_assembly`(`crates/airhand-module/tests/pilot.rs`), `test_terminal_only_artifact_is_caught_and_shared_path_is_not`·`test_mic_only_artifact_is_caught`·`test_m0_20_targets_match_the_frozen_test_build_cells`(`crates/airhand-module/scripts/test_m0_17_harness.py`), `test-no-terminal build has no xterm chunk or terminal module code and M0-17 harness sees none`·`test-no-mic build drops mic-only chunks and encoder code but retains shared opus`(`client/tests/module-chunks.test.ts`). CI 작업 `client-tests`와 게이트 `profile-matrix`의 테스트 빌드 6셀(실제 셀 실행은 B2). |
| S11 | 프런트엔드 lazy chunk 분모 전수 분리와 사유 코드 UI 조회 전수 (M0-25) | 증거 확보 | [#25](https://github.com/acc0mplish/Rete/issues/25). 커밋 `c783fbe`, `6ce03f3`. 구현 `client/src/modules/route-catalog.ts`, `client/src/modules/ui-registry.ts`, `client/src/lib/reason-codes.ts`. 테스트 `route catalog covers the 10 denominator modules and matches the generated registry`(`client/tests/module-chunks.test.ts`), `all 14 reason codes match the core enum wire values and names`·`every reason code has en source and ko text with no Han characters`(`client/tests/reason-codes.test.ts`), `the generated registry is the single source for UI registration`·`paid product display boundary is only ui.branding and stays visible while disabled`(`client/tests/registry-ui.test.ts`). CI 작업 `client-tests`. |
| S12 | P7 화이트리스트 이동과 지연 기준선 판정 (M0-18), rate limit 신규 계수 정합 (M0-27) | 증거 확보 | M0-18 [#13](https://github.com/acc0mplish/Rete/issues/13)은 열림 상태이며 실제 Desktop 하드웨어·캡처 경로 재측정으로 AC #3 기준을 만족해 B1은 해소(PASS)됐다. 커밋 `964270e`, `a982458`, `d459168`, `eab477e`, `74ba5be`, `d955ff8`, `a137191`, `fb2d471`, `37ae8b6`, `b88ee42`, `dd8af02`, `1da20e5`. AC #1 테스트 `nothing_starts_before_the_confirmation`·`pure_prewarm_runs_before_confirmation_without_side_effects`(`crates/airhand-link/src/host/session.rs`), AC #2 테스트 `privacy_is_applied_only_after_confirmation`(`crates/airhand-link/src/host/session.rs`)와 `curtain_is_requested_only_by_confirmed_desktop`(`client/src-tauri/src/host/virtual_display/mod.rs`). AC #3는 실제 Desktop/ScreenCaptureKit/VideoToolbox 600측정 3/3 PASS, 풀링 0.6899 RTT로 기준을 만족했고 원격 릴레이/네트워크 재측정은 M1 잔여로 기록한다. 합성 아티팩트는 1.042 RTT FAIL 기록을 유지하며 실제 Desktop 아티팩트 `client/src-tauri/bench-results/m0-18-desktop-session-start-latency.json`가 최종 증거다. M0-27 [#14](https://github.com/acc0mplish/Rete/issues/14)은 닫힘이다. 커밋 `e6fda22`, `6629c60`, `bab031d`, `d805055`, `79efe6f`, `2516e8e`, `8d5871e`, `c01e213`. 테스트 `host_rate_limit_values_are_frozen`·`pairing_key_allows_ten_in_a_minute_then_rejects_five_minutes`·`unconfirmed_handshakes_cap_and_release_on_drop`(`crates/airhand-link/src/host/limits.rs`), `source_attempts_allow_twenty_per_minute_and_count_rejections`·`source_concurrent_connections_cap_at_128`(`crates/airhand-link/src/direct/host.rs`), `pairing_failure_budget_is_frozen_at_five`·`pairing_key_limit_is_separate_from_global_lock`(`crates/airhand-link/src/host/pairing.rs`), `relay_rate_limits_are_frozen_at_current_values`·`relay_connect_limit_defaults_to_six_per_minute`·`host_session_limit_defaults_to_four`·`source_connection_limit_defaults_to_128`(`server/src/broker/tests.rs`). CI 작업 `rust-tests`. |
| S13 | SBOM 생성·보관, CI 예산 기준선과 120% 초과 실패, 신규 문자열 가드 (M0-19, M0-26) | 부분(차단) | M0-26 [#8](https://github.com/acc0mplish/Rete/issues/8)은 닫힘이다. 커밋 `5aa7a07`, `c306c7a`, `94f4e61`. 구현 `scripts/string_guard.py`, `scripts/string_guard_baseline.tsv`, `docs/prd/M0-26-guard.md`. 테스트 `scripts/test_string_guard.py` 17개(`test_adding_chinese_string_fails`·`test_untouched_baseline_passes`·`test_baseline_unchanged_check` 등). CI 게이트 `string-guard`·`baseline-immutability`·`manifest-seed-strings`. M0-19 [#30](https://github.com/acc0mplish/Rete/issues/30)은 열림이며 차단 B2가 남는다. 커밋 `3525b1d`, `70182b4`, `cbb27a0`, `2299243`. 구현 `scripts/ci/gates.py`, `scripts/ci/run_gates.py`, `scripts/ci/generate_sbom.py`, `scripts/ci/ci_budget.py`, `scripts/ci/check_manifest_strings.py`, `scripts/ci/check_store_permissions.py`, `scripts/ci/run_profile_matrix.py`, `scripts/ci/run_matrix_cell.py`, `.github/workflows/ci.yml`, `docs/ci/CI_GATES.md`. 로컬 macOS arm64 호스트에서 맥 빌드 5셀과 시드 계산 4셀을 실측해 `docs/ci/budget-baseline.json`과 `docs/ci/budget-history.json`에 `scope=local_host_not_ci` provenance로 기록했고, Windows/Linux 빌드 10셀은 pending으로 남겼다. 테스트 `scripts/ci/test_ci_gates.py`(`test_gate_denominator_has_one_violation_fixture_per_gate`·`test_every_gate_fails_on_intentional_violation_commit`·`test_generator_writes_valid_cyclonedx`·`test_single_exceedance_warns_and_consecutive_fails`·`test_checked_in_baseline_is_partially_measured_and_still_pending`·`test_cell_runner_drops_global_cargo_target_dir`). CI 게이트 `sbom`·`ci-budget`·`store-permissions`·`profile-matrix`. |
| S14 | errata E-01–E-04·E-08 전부 닫힘, 정본 v5 FAIL 0 유지. M1 errata E-05·E-06 미해소와 감사 fail-closed M1 전 미성립은 게이트 보고서에 명시 (M0-21) | 증거 확보 | E-01 [#4](https://github.com/acc0mplish/Rete/issues/4), E-02 [#5](https://github.com/acc0mplish/Rete/issues/5), E-03 [#3](https://github.com/acc0mplish/Rete/issues/3), E-04 [#6](https://github.com/acc0mplish/Rete/issues/6), E-08 [#7](https://github.com/acc0mplish/Rete/issues/7) 모두 닫힘이다. 커밋 `bfbbd80`, `345bb9e`, `a47355d`, `a286ae9`, `043de60`, `57cf0b0`. 검사기 `docs/prd/check_prd_consistency_v5.py`(`python3 docs/prd/check_prd_consistency_v5.py docs/prd` -> `FAIL 0 / WARN 0`), 부록 검사기 `docs/prd/check_appendices.py`. CI 게이트 `v5-consistency`·`appendix-references`. M1 errata E-05·E-06 미해소와 감사 fail-closed 미성립은 6절에 명시한다. |

## 5. 부록 D golden 12행 전수 대조표 확인

`crates/airhand-proto/tests/golden/appendix_d.json`은 PRD-2 부록 D 신규 variant 12행을 전부 담는다. 등록 소유는 M0-23 6행, M0-15 4행, M0-13 2행이다.

| 행 | variant | 레인 | 등록 소유 | golden |
|---|---|---|---|---|
| HostMsg 29 | ModuleControl | control | M0-15 | `82181d818819ea6000010101f6f641a0` |
| HostMsg 30 | ModuleBulk | bulk | M0-15 | `82181e818819ea6003010101f6f6420102` |
| HostMsg 31 | CapabilityUpdate | control | M0-13 | `82181f818201488186010101020000` |
| HostMsg 32 | ApprovalNotice | control | M0-23 | `821820818650111111111111111111111111111111110c0701182a01` |
| HostMsg 33 | ModuleRefusal | control | M0-23 | `82182181841903eb07182a05` |
| HostMsg 34 | ApprovalCancel | control | M0-23 | `821822818250222222222222222222222222222222221903eb` |
| ControllerMsg 25 | ModuleControl | control | M0-15 | `821819818819ea60010101018401f4f604f6f6` |
| ControllerMsg 26 | ModuleBulk | bulk | M0-15 | `82181a818819ea6003010101f6f6420102` |
| ControllerMsg 27 | CapabilityUpdate | control | M0-13 | `82181b818201488186010101020000` |
| ControllerMsg 28 | ApprovalCancel | control | M0-23 | `82181c818250222222222222222222222222222222221903eb` |
| ControllerMsg 29 | ApprovalNotice | control | M0-23 | `82181d818650111111111111111111111111111111110c0701182a01` |
| ControllerMsg 30 | ModuleRefusal | control | M0-23 | `82181e81841903eb07182a05` |

- 완성도 확인: 12행 전부에 direction·number·variant·owner·golden이 있고 누락 행이 없다. M0-23 소유 테스트 `appendix_d_golden_table_tracks_all_twelve_rows`가 파일의 12행을 고정한다.
- golden-bytes 판정 ①은 `docs/prd/M0-22-result.md`에 따라 성립했다. M0-22 판정 ②(기대 동작 일치), ③(기대 동작 일치), 헤더 후행 원소(합성 디코더에서 건너뜀 확인)도 함께 기록되어 있다.
- 시드 동결 전 잠정 매트릭스 결과는 게이트 증거로 사용하지 않는다. 시드 동결(M0-06)은 로컬 검사에서 PASS하지만, 동결 후 19셀 최종 재실행 증거는 B2/M0-19 대기다.

## 6. M1 errata 미해소와 감사 fail-closed 미성립 명시

- M1 선행 errata [E-05 (#9)](https://github.com/acc0mplish/Rete/issues/9)와 [E-06 (#10)](https://github.com/acc0mplish/Rete/issues/10)는 열림 상태이며 미해소다. `docs/prd/M0-issues.md` 0장에 따라 이 두 errata 미해소는 M0 완료를 막지 않고 게이트 보고서에 명시만 한다. E-05는 정책 번들 검증·deny 적용([#32](https://github.com/acc0mplish/Rete/issues/32)) 전, E-06은 로컬 감사 저장([#34](https://github.com/acc0mplish/Rete/issues/34)) 전 확정이 필요하다.
- 로컬 감사 저장과 감사 fail-closed 집행은 M1 전까지 미성립이다(G8 공백 명시). M0는 감사 이벤트 타입·대응표와 판정 입력 타입·위험 모듈 `audit_unavailable` fail-closed 판정 인터페이스까지만 고정한다. 실제 감사 저장·fail-closed 연동은 M1 이관이며, M0-07 기준에 따라 M1 감사 저장 전까지 SESSION 2 실물 릴리스는 금지된다. 이 명시는 M1 이관 결정을 뒤집지 않는다.

## 7. CI 게이트 13개 매핑

`scripts/ci/gates.py`의 M0-19 게이트 분모 13개는 다음과 같이 이 보고서의 증거에 연결된다.

| CI 게이트 | 이 보고서 연결 |
|---|---|
| `v5-consistency` | G1·S14, 정본 v5 `FAIL 0 / WARN 0` |
| `inventory-generator` | G2, `docs/prd/gen_inventory.py --check` |
| `completeness` | G2, M0-05 분모·미매핑 0·중복 0 |
| `manifest-drift` | S3·S4, 시드·레지스트리·매트릭스 오라클 드리프트 검사 |
| `appendix-references` | S14, `docs/prd/check_appendices.py` |
| `role-code-paths` | G5, M0-06 시드 동결 |
| `profile-matrix` | G4·S10, 19셀 계약·최종 실행(실제 실행은 B2) |
| `store-permissions` | G4, 스토어 권한 대조 |
| `string-guard` | S13, M0-26 신규 문자열 가드 |
| `baseline-immutability` | S13, 문자열 기준선 불변 검사 |
| `manifest-seed-strings` | S13, 매니페스트 시드 en/ko 검사 |
| `sbom` | S13, CycloneDX JSON SBOM 생성·검증 |
| `ci-budget` | S13·B2, 로컬 9셀 실측 기록·10셀 pending(`BUDGET PENDING`, PASS 아님) |

## 8. 로컬 재현 명령과 결과

작성 시점(2026-12-24) 로컬 실행 결과다. CI 실행 ID가 아니며, 상시 CI 실행 증거는 B2 해소 후 확정한다.

| 명령 | 결과 | 비고 |
|---|---|---|
| `python3 docs/prd/check_prd_consistency_v5.py docs/prd` | `FAIL 0 / WARN 0`, rc 0 | CI 게이트 `v5-consistency` |
| `python3 docs/prd/check_appendices.py docs/prd` | `PASS: appendix H rows=87, appendix E refs=5, ... fails=0`, rc 0 | CI 게이트 `appendix-references` |
| `(cd client && npm ci --no-audit --no-fund && node scripts/build-riv-web.mjs)` | RIV 디코더 생성 단계, rc 0 | 깨끗한 체크아웃에서 gen_inventory 검사 전에 실행하는 CI 선행 단계 |
| `python3 docs/prd/gen_inventory.py --check` | RIV 디코더 산출물 생성 상태에서 rc 0: `OK 미매핑 0건, 중복 0건, 매니페스트 차집합 0건`, `시드 동결 선언 가능: role_code_paths 파일시스템 실재 대조 PASS` | 깨끗한 체크아웃에서는 INVENTORY 잔여 파일 수 차이로 rc 1이며 위 RIV 디코더 생성 단계가 필요하다 |
| `python3 -m unittest discover -s docs/prd/tests` | 21 tests OK, rc 0 (RIV 디코더 산출물 생성 상태) | `test_gen_inventory.py` 음성·계약 테스트 포함 |
| `python3 scripts/string_guard.py` | `OK: no new or increased Han strings`, rc 0 | CI 게이트 `string-guard` |
| `python3 scripts/test_string_guard.py` | 17 tests OK, rc 0 | M0-26 |
| `python3 crates/airhand-module/scripts/check-deps.py` | `IO/crypto dependencies: 0`, `PASS`, rc 0 | M0-01 |
| `python3 scripts/ci/run_profile_matrix.py --validate-contract --root .` | `OK: profile matrix contract (19 cells, 19 runner assignments, 6 gate, 13 deferred, 3 runners, pilot targets ok)`, rc 0 | G4 계약 검증, 최종 실행 증거 아님 |
| `python3 scripts/ci/run_matrix_cell.py --root . --cell <cell> --out-dir ci-artifacts/cells/<cell> --timeout 540` (맥 빌드 5셀) | 5셀 모두 `status=pass`; 실측 `full-macos` 76.719s, `controller-macos` 76.059s, `agent-macos` 76.936s, `test-no-terminal-macos` 79.723s, `test-no-mic-macos` 91.125s | 로컬 macOS 27.0.1 arm64, `local_host_measurement`; workspace target과 m0-17-seed target 셀마다 삭제, 로컬 cargo/npm 캐시 warm |
| `python3 scripts/ci/run_matrix_cell.py --root . --cell <cell> --out-dir ci-artifacts/cells/<cell> --timeout 540` (시드 계산 4셀) | 4셀 모두 `status=pass`; 실측 `controller-android` 8.436s, `controller-ios` 8.378s, `relay-server` 1.484s, `web-console-web-server` 1.491s; android/ios binding compile `pass` | 로컬 macOS 27.0.1 arm64, `local_host_measurement`; 전체 모바일 앱 빌드는 아닌 셀 정의의 시드 계산+호스트 Rust binding check만 실행 |
| `python3 scripts/ci/run_profile_matrix.py --final --artifacts-root ci-artifacts/cells --out ci-artifacts/local-m0-17-matrix.json` | `evidence=provisional_not_gate_evidence`, pass=4, gate_fail=2, gate_not_run=4, not_run=10; 맥 빌드 5셀 criterion 4 실패(`console.web` 경로 2건), 시드 계산 4셀 pass | 로컬 산출물 하네스 판정, 게이트 증거 아님; Windows/Linux 빌드 10셀은 미실행 |
| `gh run list --workflow ci.yml --limit 5` | `HTTP 404: workflow ci.yml not found on the default branch`, rc 1 | 실제 GitHub Actions 실행 기록 없음; 첫 live CI 보정 불가 |
| `cargo test -p airhand-module --tests --locked` | 136 passed, 0 failed, rc 0 | G1·S2·S3·S4·S5·S7·S9·S10 |
| `cargo test -p airhand-proto --tests --locked` | 109 passed, 0 failed, rc 0 | G3·G6·S6·S7 |
| `cargo test -p airhand-link --lib --locked` | 247 passed, 0 failed, 1 ignored, rc 0 | G3·S8·S12 |
| `cargo test -p airhand-link --tests --locked` | 328 passed, 0 failed, 1 ignored, rc 0 | G3·S8·S12 통합 테스트 |
| `python3 client/src-tauri/scripts/measure_m0_18_desktop_latency.py` | 3/3 PASS, pooled 0.6899 RTT (600측정), rc 0 | B1 해소, 실제 Desktop/ScreenCaptureKit/VideoToolbox; 원격 릴레이는 M1 잔여 |
| `python3 scripts/ci/m0_gate_report.py --check` | `OK: M0 gate report matches 4장 checklist (6 gates + 14 scope items), blockers recorded, artifacts consistent`, rc 0 | 이 보고서 검증, CI 작업 `python-tests` |
| `python3 scripts/ci/test_m0_gate_report.py` | 22 tests OK, rc 0 | 보고서 검증기 테스트, CI 작업 `python-tests` |
| `python3 scripts/ci/ci_budget.py check --baseline docs/ci/budget-baseline.json --history docs/ci/budget-history.json` | `BUDGET PENDING: cells=19 pass=9 warn=0 fail=0 pending=10`, rc 3 | B2, PASS 아님; 측정 9셀은 PASS, 미측정 10셀은 PENDING |
| `python3 scripts/ci/run_gates.py --list` | 13 gates, rc 0 | M0-19 게이트 분모 |

## 9. 결론

- 게이트 6항목 기준으로 5항목(G1, G2, G3, G5, G6)은 증거가 확보됐고 1항목(G4)은 차단 B2다. G5의 상시 CI 실행 확인은 B2 대기이며, G4 최종 19셀 실행도 미확인이다.
- 범위 완료 14항목 기준으로 13항목은 증거가 확보됐고, S13(M0-19)은 차단 B2로 부분 미완이다. M0-18 AC #3(B1)은 실제 Desktop 하드웨어 재측정 0.6899 RTT PASS(600측정, 3/3)로 해소됐고 원격 릴레이/네트워크 재측정은 M1 잔여다.
- 로컬 macOS arm64 호스트에서 실행 가능한 9셀(맥 빌드 5셀+시드 계산 4셀)은 실측 provenance와 함께 예산 기준선·히스토리에 기록했고, Windows/Linux 빌드 10셀은 `pending_measurement`로 남았다. `measurement_status`는 `pending_first_live_ci_calibration`이고 `ci-budget`은 `BUDGET PENDING`(rc 3)이다. 로컬 맥 빌드 5셀은 하네스 criterion 4의 `console.web` 경로 2건 때문에 게이트 강도 셀 2셀을 포함해 실패했고, 실제 GitHub Actions 실행 기록과 19셀 OS 매트릭스 최종 실행은 없다.
- 따라서 **M0 미완료 (M0 완료 선언 불가)** 상태다. 차단 B2가 해소되어 첫 실제 CI 보정 예산 기준선과 19셀 OS 매트릭스 최종 실행 증거가 확보되고 이 보고서가 갱신되기 전까지 M0 완료를 선언하지 않는다.
