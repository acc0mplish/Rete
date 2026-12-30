# M2-04 capability 계약 테스트 추적표

- 작성일: 2026-12-27
- 기준 스냅샷: `0be098d` (worktree branch `m2rw/w4`)
- 범위: GitHub issue #45, `docs/prd/M2-issues.md` M2-04, PRD-2 8장, PRD-1 6장·7장, M0-13–M0-16 기존 계약 테스트, M2-01 clipboard.files 검증 보고서
- 산출물 성격: M2 게이트 "capability 계약 테스트" 추적표. 제품 코드는 변경하지 않고 계약 테스트(`crates/rete-module/tests/capability_contract.rs`, `crates/rete-link/tests/capability_contract.rs`)와 이 보고서만 추가했다.
- 기존 문서(`M2-issue-map.md`, `M2-issues.md`, `M2-01-clipboard-files-report.md`)와 `docs/icon/**`, `docs/task-id/**`, 문자열 가드 기준선은 수정하지 않았다.

## 1. 판정 요약

| 항목 | 결과 |
|---|---|
| 신규 모듈 계약 테스트 | `crates/rete-module/tests/capability_contract.rs` 12개 통과, 0 실패, 0 건너뜀 |
| 신규 링크/세션 계약 테스트 | `crates/rete-link/tests/capability_contract.rs` 8개 통과, 0 실패, 0 건너뜀 |
| 호환 매트릭스 전 셀 | 4사분면 + 13세대 조합 셀 전부 신규/기존(M0-14) 계약 테스트로 고정. 건너뜀 0건 |
| 기존 Optional 20종 | 등록면, 프로필/역할/플랫폼 광고 셀, 비활성 비트, SessionMode 매트릭스, 거부 사유·제약, 코어 세션 유지, 정보량 제한 거부를 신규 테스트가 전수 순회 |
| 단독 모듈 세션 | coarse 3사유 / detailed 13사유 경계, 정보량 제한 상대의 envelope 마스킹·legacy/standalone coarse 종료, 합성 60000–60002 envelope 경로 재확인 |
| PRD-2 8장 셀 전수 | 2장·3장 추적표로 8장 모든 절(호환, 광고, 단독 협상, 거부 정보량, envelope, SessionMode 매트릭스)을 테스트에 매핑. 미커버 셀 없음(4장 한계 명시) |
| `cargo test -p rete-link --no-fail-fast` | **통과**: lib 317 passed/1 ignored(측정 하네스), capability_contract 8, envelope_disposition 41, envelope_flow 17, protocol 4, standalone 19, doctest 0 passed/1 ignored. 실패 0 |
| `cargo test -p rete-module --no-fail-fast` | 신규 capability_contract 12 및 관련 계약 테스트 전부 통과. **기존 무관 실패 2건**(`entitlement_hooks`, `lifecycle_hooks`의 ui.branding `OnEntitlementExpire` seed 기대 불일치, 6장 참조) 때문에 전체 exit 101 |

## 2. 신규 계약 테스트 추적표

### 2.1 `crates/rete-module/tests/capability_contract.rs` (12 tests)

| 테스트 | PRD-2 8장 절 | 대상 모듈/프로필/역할/플랫폼 | 판정 입력·판정 결과 |
|---|---|---|---|
| `existing_optional_20_registration_surface_is_exact` | 광고, SessionMode 매트릭스 | 기존 Optional 20종 전체, 61종 출하 시드, `ui.branding`, tombstone 7종 | 컴파일 포함 20종 목록·광고 13종 ext ID·비광고 tombstone 7종·출하 `manifests.json`에 합성 60000–60002 부재 확인 |
| `advertisement_profile_role_platform_filters_match_seed_matrix_for_all_modules` | 광고, 호환 매트릭스(모듈 판정) | `Profile::ALL`×`Platform::ALL`(+relay `Server`, web-console `Web+Server`), host/controller 역할, 전 61종 | `compute_seed` 컴파일 포함 입력 → `generate_advertisement` 항목 집합과 독립 기대 집합 일치, 역할 비트·반대 역할 액션 0·64모듈/4KiB 상한 |
| `disabled_toggle_and_policy_bits_are_zero_and_compile_exclusion_omits_items` | 광고 | 기존 Optional 광고 13종 전부 × 광고되는 모든 역할/플랫폼 | `runtime_enabled=false`와 `policy_disabled=true` 모두 항목 유지·액션 비트 0·인코딩 동일, `included=false`는 항목 부재 |
| `ui_branding_tombstones_non_advertised_and_synthetic_ids_are_excluded_from_shipping_ads` | 광고 | `ui.branding`, tombstone 14종(기존 Optional 7종 포함), 61종 시드, 합성 60000–60002 | 전 역할/플랫폼 광고에서 `ui.branding`·tombstone ID·미광고 모듈·합성 ID 부재 확인 |
| `advertise_priority_omission_and_64_module_4kib_caps_are_enforced` | 광고(바이트 예산) | 65개 합성 매니페스트, `advertise_priority` 0/1/5 | 64모듈 상한, 낮은 우선순위 먼저·동률 시 작은 extension_id 먼저 생략, 4KiB 상수 및 64항목 인코딩 ≤4096 |
| `session_mode_matrix_matches_prd2_for_all_existing_optional_and_view_only_demotion` | SessionMode × 모듈 허용 매트릭스 | 기존 Optional 20종 × SessionMode 7종, host_view_only 강등 | 독립 기대 매트릭스와 `PureSessionModeGate`/`pilot_mode_allowed` 일치, Desktop→ViewOnly 강등 직후 모듈 요청 Allow/`session_mode_forbidden` 일치 |
| `existing_optional_rejection_reasons_and_constraints_are_contract_fixed` | 모듈 요청·거부, SessionMode 매트릭스, 5계층 판정 | 기존 Optional 20종 전부 × 각 모듈의 선언 모드/역할/플랫폼 | `peer_unsupported`, `policy_denied`, `approval_required`→Pending(승인자·모듈·peer·params_hash·만료), `read_only`(매핑 모듈 Allow/미매핑 입력 오류), `time_limited`, `dependency_unavailable`, `session_mode_forbidden`, `module_busy`, `temporarily_unavailable` |
| `desktop_core_session_remains_allowed_while_optional_modules_are_denied_or_pending` | 호환 정책(코어 세션), 5계층 판정 | 기존 Optional 20종 실패 입력 × 코어 세션 5모듈(core.proto/link/host/controller/identity) | 각 Optional 모듈이 peer/policy/Pending/not_included/toggle 실패해도 Desktop 코어 세션 모듈은 Allow 유지 |
| `standalone_information_limited_peers_receive_masked_or_coarse_refusal_routes` | 단독 모듈 세션 협상, 거부 사유 정보량 | `RefusalModuleKind::{Envelope, LegacyVariant, Standalone}` × `ReasonCode::ALL` | 페어링 상대: envelope=`EnvelopeRefuse{reason}`, legacy/standalone=`ModuleRefusal{reason}`; 정보량 제한 상대: envelope=`EnvelopeRefuse{temporarily_unavailable}`, legacy/standalone=`CoarseOnly`(reason 없음) |
| `test_build_exclusion_omits_module_advertisement_and_keeps_shared_dependencies` | 광고, 프로필/테스트 빌드 | full 대비 `test-no-terminal`·`test-no-mic` × Windows/Macos/Linux, 양 역할 | 제외 단위 정확히 terminal/media.mic 차이, Shared 의존(media.opus/usb.dock 등) 잔존, 테스트 빌드 광고에서 제외 모듈 항목만 부재, `TEST_BUILD_TARGETS` 공유 의존성 일치 |
| `synthetic_test_modules_60000_60002_are_test_only_and_advertised_only_in_test_builds` | 모듈 하위 세션·envelope, 광고 | 합성 60000 Never/60001 DropOldest/60002 CoalesceLatest, 61종 출하 시드 | `ValidationMode::Test` 통과·release 검증 실패, drop_policy 3종·coalesce_key, 테스트 빌드 광고 포함, 출하 광고 부재 |
| `clipboard_files_bulk_path_contract_is_reconfirmed` | 광고, SessionMode 매트릭스, 모듈 하위 세션(envelope 제외) | `clipboard.files` ext 11, Host/Controller, `clipboard.backend` 의존, full/controller/agent/web-console/test 빌드 | M2-01 legacy bulk 경로(lanes 없음·0 센티넬), `file-transfer` 태그, DownloadOnly, FileAccess, 세션 모드, 양 역할 광고 read+write 비트, 프로필·테스트 빌드 포함/제외 |

### 2.2 `crates/rete-link/tests/capability_contract.rs` (8 tests)

| 테스트 | PRD-2 8장 절 | 대상 | 판정 입력·결과 |
|---|---|---|---|
| `compatibility_matrix_all_four_quadrants_and_thirteen_cells_are_fixed` | 호환 정책과 매트릭스 | SESSION 1/2 구·신 컨트롤러/호스트, 13세대 조합, 웹/모바일/직접연결 축은 M0-14 기존 테스트와 병행 | old/old 성립, old/new·new/old 명시 거부, new/new 범위 교집합·missing selected 동일시·무효 범위·floor·로컬 감사, `Problem::PeerIncompatible` 표시와 en/ko locale 업그레이드 안내(양방향), 거부 verdict 광고 제거 |
| `new_new_negotiation_advertisement_drives_module_by_module_decisions` | 호환 매트릭스(new/new), 광고 | 61종 시드의 광고 모듈 18종 × 7플랫폼, 호스트 광고 해독 결과 | `[2,3]×[2,2]→selected 2`; 모듈별 광고 존재·wire 범위 교집합·floor 입력으로 Supported/Unsupported → `peer_unsupported` 또는 비거부 판정 |
| `module_advertisements_round_trip_and_respect_codec_budgets` | 광고 | 모듈 생성 광고 × 양 역할 × 7플랫폼, 64/65항목, 4KiB 경계, 합성 ID | 모듈 인코더 바이트 = proto 디코더 재인코딩 바이트, 65모듈 인코더/디코더 `TooManyModules`, 4097바이트 `TooLarge`, 60000–60002 디코드 허용 |
| `capability_update_after_advertisement_stays_consistent_for_both_roles` | 광고(세션 중 갱신, 인증 수준) | host/controller 양 역할, `media.mic` 토글, intro/verdict 슬롯, Pattern::Known/First | 초기 세대 0, 첫 갱신 1, control 레인 `CapabilityUpdate` 왕복, 토글 후 광고 일치(비트 0), stale 폐기, 잘못된 갱신 거부·이전 광고 유지, First safety-code 게이트, intro/verdict 광고 왕복·거부 verdict 광고 제거 |
| `session_mode_enforcer_matches_prd2_matrix_and_view_only_downgrade_for_all_modules` | SessionMode × 모듈 허용 매트릭스 | 61종 전부 × SessionMode 7종, 기존 Optional 20 게이트 16종, view-only 강등 | 링크 `SessionModeEnforcer`가 독립 매트릭스와 일치, Desktop+host_view_only→ViewOnly 강등, ViewOnly 모듈 거부 `session_mode_forbidden`, 정책 narrowing |
| `exclusive_modules_report_module_busy_and_never_preempt_the_holder` | 모듈 요청·거부(module_busy) | `media.mic`·`display.privacy`·`display.virtual`(Exclusive), `clipboard.files`(Shared) | 두 번째 세션 `module_busy`, 선점 없음, lease 해제 후 재획득, Shared 모듈 비점유 충돌 |
| `standalone_coarse_detailed_boundary_and_information_limited_refusal_are_fixed` | 단독 모듈 세션 협상, 거부 사유 정보량 | `files.manager`·`net.port-forward` ext 1003/1006, `StandaloneBoundary::ALL` 16, `DetailedJudgment`, `ReasonCode::ALL` | coarse 3사유·detailed 13사유·페어링 저장 규칙·fallback 금지, 상세 판정 순서와 Pending(Required), 정보량 제한 envelope 마스킹/legacy·standalone coarse 종료 |
| `synthetic_60000_60002_envelope_paths_are_reconfirmed` | 모듈 하위 세션·envelope(G6) | 합성 60000/60001/60002 프로토콜 | 세 모듈 전부 Open→Accept→Bulk Data→Close, lane/상한/세션 수, drop_policy 3종 고정 재확인 |

## 3. PRD-2 8장 셀·행 전수 매핑

### 3.1 호환 정책과 매트릭스 (13세대 조합 셀 + 4사분면)

| 셀 | 기대 | 계약 테스트 |
|---|---|---|
| 매트릭스 old/old | 기존 동작(SESSION 1 스칼라 1 성립) | `capability_contract::compatibility_matrix_all_four_quadrants_and_thirteen_cells_are_fixed`, `crates/rete-proto/tests/negotiation.rs::release_policy_follows_the_default_off_session2_build_flag`, `crates/rete-link/src/secure/m0_22.rs::old_host_reads_the_old_fields_of_an_extended_intro` |
| 매트릭스 old controller / new host | 명시 거부 + 업그레이드 안내 | `compatibility_matrix...`, `crates/rete-proto/tests/negotiation.rs::cell_01_...`, `crates/rete-link/src/secure/m0_14.rs::cell_01_legacy_controller_against_new_host`, locale 표시 확인 |
| 매트릭스 new controller / old host | 명시 거부 + 업그레이드 안내 | `compatibility_matrix...`, `negotiation.rs::cell_02_...`, `m0_14.rs::cell_02_new_controller_against_legacy_host`, `m0_22.rs::old_controller_reports_an_extended_verdict_as_incompatible` |
| 매트릭스 new/new | capability 협상 + 모듈별 판정 | `compatibility_matrix...`, `new_new_negotiation_advertisement_drives_module_by_module_decisions`, `m0_14.rs::cell_03_...`~`cell_13_...` |
| cell_03 [2,3]×[2,2]→2 | selected 2 | `negotiation.rs::cell_03_...`, `m0_14.rs::cell_03_...`, 신규 `compatibility_matrix...` |
| cell_04 범위 없는 SESSION 2 호스트 | missing selected=스칼라 | `negotiation.rs::cell_04_...`, `m0_14.rs::cell_04_...`, 신규 |
| cell_05 반대 방향 missing selected | 동일시 성립 | `negotiation.rs::cell_05_...`, `m0_14.rs::cell_05_...`, 신규 |
| cell_06 교집합 없음 | Incompatible, 광고 없음 | `negotiation.rs::cell_06_...`, `m0_14.rs::cell_06_...`, 신규 refused verdict 검증 |
| cell_07 무효 범위 min>max | Incompatible | `negotiation.rs::cell_07_...`, `m0_14.rs::cell_07_...`, 신규 |
| cell_08 스칼라 범위 밖 | Incompatible | `negotiation.rs::cell_08_...`, `m0_14.rs::cell_08_...`, 신규 |
| cell_09 스칼라 호스트 범위 밖·교집합 존재 | 교집합 최고 선택 | `negotiation.rs::cell_09_...`, `m0_14.rs::cell_09_...`, 신규 |
| cell_10 [3,4]×[2,3]→3 | selected=3, 스칼라 모순 아님 | `negotiation.rs::cell_10_...`, `m0_14.rs::cell_10_...`, 신규 |
| cell_11 부정한 selected | 컨트롤러 거부 | `negotiation.rs::cell_11_...`, `m0_14.rs::cell_11_...`, 신규 |
| cell_12 컨트롤러 floor 초과 | 로컬 감사·종료 | `negotiation.rs::cell_12_...`, `m0_14.rs::cell_12_...`, 신규 |
| cell_13 호스트 floor > 교집합 | Incompatible, 페어링 미저장 | `negotiation.rs::cell_13_...`, `m0_14.rs::cell_13_...`, 신규 |
| 확장 축 직접연결/웹/모바일 | 같은 SESSION 매트릭스 | `m0_14.rs::axis_direct_connection_uses_the_same_session_matrix`, `axis_web_console_uses_server_side_controller_version`, `axis_mobile_uses_the_shared_session_matrix`; `crates/rete-mobile/src/ctl.rs` 기존 테스트 |
| 거부 verdict append 무시 | selected/capability 무시 | `m0_14.rs::cell_06_...`, 신규 `compatibility_matrix...` |
| G3 예외 mode=6 Malformed | 신 컨트롤러 Incompatible 표시 | `m0_22.rs::old_host_answers_mode_6_with_malformed`, `new_controller_displays_plaintext_malformed_as_incompatible` |
| 업그레이드 안내 | 양방향 사용자 안내 | 신규 `compatibility_matrix...`(Problem Display + `client/src/locales/en.ts`/`ko.ts`) |

### 3.2 광고

| PRD-2 8장 광고 요구 | 계약 테스트 |
|---|---|
| 프로필/역할/플랫폼 필터 | 신규 `advertisement_profile_role_platform_filters_match_seed_matrix_for_all_modules`, `crates/rete-module/tests/advertisement.rs::role_filter_drops_host_only_modules_from_controller_and_vice_versa`, `platform_filter_applies_to_the_advertiser_role`, `crates/rete-module/tests/profile_matrix.rs::all_19_cells_match_independent_prd_oracle` |
| 광고 겹침 셀: 활성/플랫폼 지원 | 신규 `advertisement_profile...`, `disabled_toggle...`; `advertisement.rs::seed_advertisements_match_m0_04_seeds_for_every_role_and_platform` |
| disabled(토글·정책) 항목 유지·비트 0 | 신규 `disabled_toggle_and_policy_bits_are_zero_and_compile_exclusion_omits_items`; `advertisement.rs::toggled_off_and_policy_disabled_are_indistinguishable_zero_bits` |
| 컴파일 제외(not_included) 항목 부재 | 신규 `disabled_toggle...`, `test_build_exclusion...` |
| `ui.branding` 비광고·상품 판정 제외 | 신규 `ui_branding_tombstones_non_advertised...`, `existing_optional_20_registration_surface_is_exact` |
| tombstone·비광고 모듈 제외 | 신규 `ui_branding_tombstones_non_advertised...`, `existing_optional_20_registration_surface_is_exact` |
| 역할 필터(광고자 역할만, 반대 비트 0) | 신규 `advertisement_profile...`, `advertisement.rs::role_filter...` |
| canonicalization·정렬·중복 거부 | `crates/rete-proto/tests/m0_13.rs::golden_vectors_are_written_independently_from_appendix_f`, `decoding_rejects_duplicates_and_order_violations`, 신규 `module_advertisements_round_trip...` |
| 광고 바이트 4KiB·모듈 64개·액션 16개 상한 | 신규 module `advertise_priority...`, link `module_advertisements_round_trip...`; `m0_13.rs::decoding_enforces_module_byte_and_shape_budgets`; `advertisement.rs::more_than_sixteen_action_positions_is_rejected` |
| `advertise_priority` 예산 초과 누락 순서 | 신규 module `advertise_priority...`; `advertisement.rs::advertise_priority_omission_orders_lowest_then_smallest_extension_id` |
| E-04 wire_security_floor 광고 `wire_min` 반영·floor 초과 제외 | `advertisement.rs::e04_floor_moves_into_wire_min_and_over_floor_module_is_omitted`; link `new_new_negotiation...` |
| `CapabilityUpdate` 전체 목록·세대 단조 증가·stale 폐기·잘못된 갱신만 폐기 | 신규 link `capability_update_after_advertisement_stays_consistent_for_both_roles`; `crates/rete-proto/tests/m0_13.rs::sender_generation_starts_at_zero_and_first_update_is_one`, `tracker_discards_same_or_lower_generation_and_keeps_previous_on_invalid`, `capability_update_two_rows_match_m0_23_golden_table`, `malformed_capability_update_discards_only_that_message` |
| First safety-code 전 capability 판정·데이터 전송 금지 | 신규 link `capability_update...`; `m0_13.rs::safety_code_gate_blocks_capability_advertisement_before_confirmation` |
| intro/verdict 슬롯·핸드셰이크 16KiB 예산·거부 verdict 광고 없음 | 신규 link `capability_update...`; `m0_13.rs::handshake_append_fields_carry_advertisements_and_enforce_budgets`; `m0_14.rs::cell_06_...` |

### 3.3 단독 모듈 세션 협상

| PRD-2 8장 요구 | 계약 테스트 |
|---|---|
| coarse 판정: 컴파일·플랫폼 하나라도 가능 수락, 전부 불가 `ModuleStandaloneUnavailable` | 신규 link `standalone_coarse_detailed_boundary...`; `crates/rete-link/tests/standalone.rs::coarse_standalone_accepts_if_any_declared_module_is_available`, `coarse_rejections_are_exactly_version_pairing_and_standalone_unavailable` |
| coarse 거부 정확히 3사유(버전·페어링·단독 미지원) | 신규 link `standalone_coarse...`; `standalone.rs::coarse_rejections_...`, `standalone_boundary_enumerates_all_coarse_and_detailed_causes` |
| 정책·상품·승인·토글은 detailed 단계 | 신규 link `standalone_coarse...`; `standalone.rs::detailed_stage_rejects_policy_entitlement_approval_and_toggle_only` |
| blind 협상(Confirm 후 호스트 광고 gen 0, 10초 대기, 광고 전 Open 금지) | `standalone.rs::blind_negotiation_follows_order_diagram_and_generations`, `controller_waits_ten_seconds_for_host_advertisement_then_peer_unsupported`, `controller_rejects_invalid_advertisements_and_coarse_verdict_shapes`; `handshake_accepts_standalone_and_host_sends_generation_zero_after_confirm` |
| 중간 상태 상한 4/2·1건 Open·타임아웃 기산 | `standalone.rs::intermediate_state_limits_are_four_host_wide_and_two_per_peer`, `intermediate_state_allows_only_one_declared_open_and_discards_early_requests`, `intermediate_timeout_counts_from_confirm_not_pending_creation`, `host_session_enforces_intermediate_host_cap_four_and_peer_cap_two` |
| approval_required→Pending·approval_denied | 신규 link `standalone_coarse...`; `standalone.rs::approval_deny_and_timeout_use_approval_denied_reason`; `crates/rete-module/tests/pending_lifecycle.rs::pending_denominator_47_cells_all_pass` |
| 한쪽 컴파일 제거 coarse 수락 후 Open `peer_unsupported` | `standalone.rs::one_side_compiled_out_accepts_coarse_then_open_is_refused_peer_unsupported` |
| M1 agent 프로필 coarse 거부 | `standalone.rs::agent_profile_m1_coarse_rejects_module_standalone` |
| 페어링 저장 표 전 행·Confirm 미도착 | `standalone.rs::pairing_storage_table_enumerates_every_boundary_row`, `handshake_coarse_rejections_and_pairing_storage_rules` |
| First safety-code 게이트 | `standalone.rs::first_pattern_safety_gate_blocks_standalone_advertisement_and_module_data` |

### 3.4 거부 사유 정보량

| PRD-2 8장 요구 | 계약 테스트 |
|---|---|
| 페어링 상대는 상세 사유, 미페어링/정보량 제한 상대는 coarse만 | 신규 module `standalone_information_limited_peers_receive_masked_or_coarse_refusal_routes`, 신규 link `standalone_coarse_detailed_boundary_and_information_limited_refusal_are_fixed` |
| envelope 거부는 헤더 사유, 정보량 제한 시 `temporarily_unavailable`로 마스킹 | 위 신규 2개; `pending_lifecycle.rs::pending_denominator_47_cells_all_pass`(refusal_cells 포함) |
| legacy/standalone 거부는 `ModuleRefusal`, 정보량 제한 시 메시지 미전송(coarse) | 위 신규 2개; `pending_lifecycle.rs` refusal 셀 |
| `ModuleRefusal` payload subsession=0·terminal_id 규칙 | 신규 module `existing_optional_rejection_reasons...`(terminal_id 필드 포함 contract는 pending_lifecycle), `pending_lifecycle.rs`; `crates/rete-link/tests/standalone.rs::approval_deny...` |
| 거부 verdict 광고 없음 | 신규 link `compatibility_matrix...`; `m0_14.rs::cell_06_...` |

### 3.5 모듈 하위 세션과 envelope (G6)

| PRD-2 8장 요구 | 계약 테스트 |
|---|---|
| 합성 테스트 모듈 60000–60002 3종 경로 | 신규 link `synthetic_60000_60002_envelope_paths_are_reconfirmed`, 신규 module `synthetic_test_modules_60000_60002_are_test_only_and_advertised_only_in_test_builds`; `crates/rete-link/tests/envelope_flow.rs::open_accept_data_close_roundtrip_all_three_synthetic_modules`, `open_refuse_all_three_synthetic_modules` |
| drop_policy 3종(Never/DropOldest/CoalesceLatest) | 신규 link `synthetic_60000_60002...`(spec), module `synthetic_test_modules...`; `envelope_flow.rs::drop_policy_three_synthetic_modules`, `queue_isolation_priority_fairness_and_starvation` |
| malformed 처분표 M-01..M-38 | `crates/rete-link/tests/envelope_disposition.rs` 41테스트(M-01 계열 전수) |
| wire 보안 floor·advertised min | `envelope_flow.rs::wire_security_floor_negotiation_and_advertised_min`; `advertisement.rs::e04_floor...` |
| control 전용 모듈(ops.wall/ops.power) 및 큐 격리 | `envelope_flow.rs::control_only_module_queue_full_and_data_discard`, `queue_isolation_priority_fairness_and_starvation` |
| 합성 모듈 출하 61종 표·매니페스트 비포함 | 신규 module `existing_optional_20_registration_surface_is_exact`, `synthetic_test_modules...`; `crates/rete-module/tests/seed_manifests.rs::synthetic_test_build_modules_match_appendix_c_and_g_in_test_mode` |

### 3.6 SessionMode × 모듈 허용 매트릭스

| SessionMode | PRD-2 매트릭스 기대(terminal/mic/camera/gamepad/clipboard/media.audio/session.direct/신규 envelope) | 계약 테스트 |
|---|---|---|
| Desktop | 금지/허용/허용/허용/허용/허용/허용/허용 | 신규 module `session_mode_matrix_matches_prd2_for_all_existing_optional_and_view_only_demotion`, link `session_mode_enforcer_matches_prd2_matrix_and_view_only_downgrade_for_all_modules`; `assembly.rs::prd2_matrix_allowed_cells_match_session_mode_gate` |
| Terminal(단독) | 허용/금지/금지/금지/금지/금지/허용/금지 | 위 신규 2개; `assembly.rs::prd2_matrix...`, `desktop_terminal_ban_n7_is_always_enforced` |
| Application | 금지/금지/금지/금지/정책 따름/금지/허용/금지 | 위 신규 2개; `assembly.rs::prd2_matrix...` |
| Extension | 금지/허용/금지/허용/정책 따름/허용/허용/금지 | 위 신규 2개; `assembly.rs::prd2_matrix...`, `current_per_mode_allowed_features_are_not_reduced` |
| ViewOnly | 금지/금지/금지/금지/금지/허용/허용/금지 | 위 신규 2개; `assembly.rs::view_only_downgrade_is_enforced` |
| DeviceAction | 금지 전부 | 위 신규 2개; `assembly.rs::prd2_matrix...` |
| ModuleStandalone | 금지/금지/금지/금지/금지/금지/금지/`session_modes` 선언 모듈만 | 위 신규 2개; `assembly.rs::session_mode_outside_declaration_is_rejected`; `standalone.rs::coarse_standalone...` |
| view-only 강등 직후 모듈 요청 거부 | Desktop→ViewOnly 강등 후 비선언 모듈 거부 | 신규 module `session_mode_matrix...`, link `session_mode_enforcer...`; `assembly.rs::view_only_downgrade_is_enforced`; `crates/rete-link/src/host/session.rs::view_only_downgrade_refuses_terminal_requests` |
| 매트릭스 밖 모듈의 `session_modes` 선언(없으면 Desktop) | 20종 전수·61종 전수 | 신규 module `session_mode_matrix...`(기존 Optional 20), link `session_mode_enforcer...`(61종) |

### 3.7 기존 Optional 20종 모듈별 추적

공통 신규 테스트 약칭:
- **A** `advertisement_profile_role_platform_filters_match_seed_matrix_for_all_modules`
- **D** `disabled_toggle_and_policy_bits_are_zero_and_compile_exclusion_omits_items`
- **M** `session_mode_matrix_matches_prd2_for_all_existing_optional_and_view_only_demotion`
- **R** `existing_optional_rejection_reasons_and_constraints_are_contract_fixed`
- **C** `desktop_core_session_remains_allowed_while_optional_modules_are_denied_or_pending`
- **T** `test_build_exclusion_omits_module_advertisement_and_keeps_shared_dependencies`
- **L** link `session_mode_enforcer_matches_prd2_matrix_and_view_only_downgrade_for_all_modules`

| 모듈 | 역할/플랫폼 프로필 셀 | 광고/비활성 | SessionMode | 거부 사유·제약 | 비고 |
|---|---|---|---|---|---|
| `media.audio` | Host/Controller/Agent, ext 1; A·T·profile_matrix | A·D, `advertisement.rs` | M·L, Desktop/ViewOnly/Extension | R(모든 사유, read_only 매핑 없음 입력 오류) | C 코어 유지 |
| `media.mic` | Host/Controller, ext 2; A·T·test-no-mic 제외 | A·D, test-no-mic에서 제외 | M·L, Desktop/Extension, risky | R, `advertisement.rs::e04...`, `host/session.rs::extension_mic_*`·`mic_pending_*` | Exclusive `capability_contract` link module_busy; host 테스트 |
| `media.camera` | Host(Win/Linux)/Controller(Win/Mac/Linux), ext 3; A | A·D | M·L, Desktop만 | R(Camera 권한) | 61종 플랫폼 필터 A |
| `input.gamepad` | Host/Controller, ext 4; A | A·D | M·L, Desktop/Extension | R | C |
| `display.virtual` | Host/Controller, ext 5; A | A·D | M·L, Desktop | R(DriverInstall), Exclusive link test | C |
| `display.privacy` | Host/Controller, ext 6; A | A·D | M·L, Desktop | R, Exclusive link test | C |
| `display.extension` | Host/Controller, ext 7; A | A·D | M·L, Desktop/Extension | R | C |
| `app.remote` | Host(Win)/Controller, ext 8; A | A·D | M·L, Application | R(ViewOnly) | C |
| `session.annotation` | Host/Controller, ext 9; A | A·D | M·L, Desktop | R | C |
| `clipboard.text-image` | Host/Controller, ext 10; A | A·D | M·L, Desktop/Application/Extension | R(DownloadOnly) | C |
| `clipboard.files` | Host/Controller, ext 11; A·T·clipboard_files_bulk | A·D·`clipboard_files_capability_advertisement_and_disabled_bits` | M·L·`clipboard_files_session_mode_gate...` | R·`clipboard_files_decision_input...` | `clipboard_files_bulk_path_contract_is_reconfirmed`; host/session `clipboard_files_*`; M2-01 |
| `terminal` | Host/Controller/Agent, ext 12; A·T·test-no-terminal 제외 | A·D | M·L, Terminal(N7 Desktop 금지) | R(OutputOnly), `host/session.rs::desktop_and_view_only_sessions_refuse_terminal_n7_path` | risky, C; `host/session.rs::terminal_pending_*` |
| `session.view-only` | Host, tombstone 13; A | tombstone 제외(신규 `ui_branding_tombstones...`) | M·L, ViewOnly | R(ViewOnly) | C, 비광고 |
| `session.device-action` | Host, tombstone 14; A | tombstone 제외 | M·L, DeviceAction | R | C, 비광고 |
| `session.host-mute` | Host, tombstone 15; A | tombstone 제외 | M·L, Desktop/Extension | R | C, 비광고 |
| `session.direct` | Host/Controller, ext 16; A | A·D | M·L, Desktop/Terminal/Application/ViewOnly/Extension | R | C, DeviceAction 금지 |
| `console.web` | Local(Web), tombstone 17; A | tombstone 제외 | M·L, 비게이트 Local 전 모드 | R | C, 비광고 |
| `console.tv` | Local(Android), tombstone 18; A | tombstone 제외 | M·L, 비게이트 Local 전 모드 | R | C, 비광고 |
| `devices.address-book` | Local, tombstone 19; A | tombstone 제외 | M·L, 비게이트 Local 전 모드 | R | C, 비광고 |
| `system.update` | Local, tombstone 20; A | tombstone 제외 | M·L, 비게이트 Local 전 모드 | R | C, 비광고 |

### 3.8 프로필/역할/플랫폼 셀 추적

M0-17 19셀(독립 oracle)과 신규 테스트의 관계:

| 셀 군 | 셀 ID | 계약 테스트 |
|---|---|---|
| full | `full-windows`, `full-macos`, `full-linux` | `profile_matrix.rs::all_19_cells_match_independent_prd_oracle`; 신규 A·T·M·R·C |
| controller | `controller-windows`, `controller-macos`, `controller-linux` | 위와 동일 + `profile_matrix.rs::controller_seeds_exclude_host_core_and_match_mobile_platform_filter` |
| agent | `agent-windows`, `agent-macos`, `agent-linux` | 위와 동일 + `profile_matrix.rs::agent_seed_is_terminal_only_and_excludes_host_resources` |
| test-no-terminal | `test-no-terminal-{windows,macos,linux}` | 신규 T; `profile_matrix.rs::test_builds_exclude_only_the_two_roles_and_keep_shared_dependencies` |
| test-no-mic | `test-no-mic-{windows,macos,linux}` | 신규 T; `profile_matrix.rs::test_builds_exclude...` |
| controller-android/ios | `controller-android`, `controller-ios` | 신규 A(Platform::ALL 순회), `profile_matrix.rs::...` |
| relay-server | `relay-server` | 신규 A(Relay×Server), `profile_matrix.rs::relay_and_web_console_seeds_are_frozen` |
| web-console | `web-console-web-server` | 신규 A(Web+Server), `profile_matrix.rs::relay_and_web_console_seeds_are_frozen`, `clipboard_files_bulk::...test_build_classification` |

### 3.9 Controller Web 브라우저 검증

2026-12-30 KST, `04ec2e01` 제품 코드와 PRD-713·714 시험 파일을 사용했다. 외부 접속을 차단한 Chrome에서 실제 웹 워커·WebBackend·세션 화면과 오류 안내를 실행했다. 상대의 응답과 장치 제공 여부는 고정 입력이다. 워커가 메모리 소켓으로 보낸 JSON과 화면을 함께 확인했다.

- 호환 오류 4건에서 한국어·영어 각각 상대 버전이 높으면 현재 제어 측을, 상대 버전이 낮으면 상대 측을 업데이트하라고 안내했다. 오류 화면에서 자동 재접속하지 않았다. 일시 오류 2건은 재접속을 시도했다.
- 제어 경로 5개의 관찰 결과는 다음과 같다. 바이너리 미디어 전송과 실제 기기 수신은 이번 시험에서 확인하지 않았다. PRD-1 7장의 61종 표는 유지한다.

| 기능 | 화면 및 요청에서 확인한 동작 | 남은 검증 |
|---|---|---|
| `media.mic` | 미지원 시 숨김. 준비 상태에서 켜고 권한 거절 시 끄기 전송 | 물리 마이크, 인코딩 및 상대 재생 |
| `media.camera` | 미지원 시 숨김. 오래된 응답과 준비 상태에서는 카메라를 열지 않음. 스트리밍 상태에서만 요청하고 거절 시 끄기 전송 | 물리 카메라, 영상 인코딩과 수신 |
| `input.gamepad` | 미지원 시 입력 차단. 준비 후 가상 패드 A 입력 전송. 해제 시 제거하고 후속 입력 중지 | 실제 호스트 드라이버와 앱 수신 |
| `app.remote` | 첫 접속 거부 후 재시도. 창 17 선택과 목록 갱신 전송. 실패와 잠금에서 선택 차단 | 실제 창 캡처·입력·잠금 |
| `session.direct` | 직접 연결 선호 요청, 미지원·직접 연결·경로 소실 보고에 따라 경로 안내 변경 | 실제 경로 협상과 패킷 전달 |

저장소 루트에서 다음 명령을 실행한다. 첫 명령은 Chrome 실행 파일의 경로를 받는다. 두 번째는 설치된 Chrome을 선택한다.

```sh
python3 -B client/tests/browser/check_control_web_runtime.py --chrome "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
python3 -B client/tests/browser/check_web_capabilities.py --chrome
```

### 3.10 M2-02 등록 결과와 권한 판정

PRD-723의 `registered_optional_capabilities_follow_all_m2_cells`는 실제 등록부와 `compute_seed` 결과를 PRD-1 기준표와 대조한다. 19개 셀에서 기존 Optional 20종을 역할·플랫폼별로 펼친 2,400개 조합을 모두 분류했다. 미선언 역할 1,700개, 미지원 플랫폼 186개, 시드 제외 190개, 포함 324개다. 포함된 조합 중 Agent 3개와 Local 27개도 별도로 확인했다.

기본 설정, 키 설정 해제, 런타임 비활성, 정책 거부를 구분했다. 광고 항목 200개와 코어 연속성 159개를 각각 네 조건에서 검사하고, 세션 스냅샷 297개 및 대표 조합 11개를 확인했다. 비광고 대상은 항목이 없고, 광고하는 모듈을 비활성화하면 동작 비트가 0이며, 프로필에서 제외한 모듈은 광고에 없다. 세션 모드별 거부 사유를 대조했다. 이는 로컬 계약 시험이며 실제 네트워크 전송은 다루지 않는다.

```sh
cargo test --locked -p rete-module --test registered_capabilities --test optional_registration --test profile_matrix
cargo test --locked -p rete-module --test registered_capabilities --features test-no-terminal
python3 -B scripts/ci/run_profile_matrix.py --validate-contract --root .
```

2026-12-30 KST에 신규 1건·기존 등록 6건·기존 프로필 10건과 터미널 제외 구성의 신규 1건이 통과했다. 실패·건너뜀은 0건이다. 실행기 배정 19개와 게이트 12개·유예 7개의 구분도 일치했다.

## 4. 커버리지 한계·미확인 항목

1. **Controller Web 표기(P9, PRD-rest 20장)**. §3.9와 M2 결정 기록 §7.3에 로컬 실행 결과를 반영했다. 실제 배포 지원 판정은 보류한다.
2. **M2-02 런타임 등록 경계**. §3.10은 기존 스냅샷 이후 추가된 실제 등록 함수로 순수 계약을 검사한다. 두 기기에서 실제 세션을 열어 동작을 확인하는 시험은 별도다.
3. **초기 스냅샷의 훅 실패 2건**. 아래 §5는 당시 기록이다. 2026-12-30 `04ec2e01`에서 `entitlement_hooks` 4건과 `lifecycle_hooks` 6건을 다시 실행해 모두 통과했다. 모듈·링크 계약 12건과 8건도 실패 및 건너뜀 없이 통과했다.
4. **전체 workspace·client·CI 스크립트**: 이번 검증은 `cargo test -p rete-module --test capability_contract`, `cargo test -p rete-link --test capability_contract`, `cargo test -p rete-link --no-fail-fast`, `cargo test -p rete-module --no-fail-fast`만 실행했다. `cargo test --workspace`, `cd client && npm test`, `python3 scripts/ci/run_profile_matrix.py --validate-contract --root .`는 미실행이다.
5. **원격 승인 프로덕션 서버(#35 A안)**: Pending 계약은 기존 fixture 경계(`ApproverEnvironment`, `ApprovalTransport` fixture)를 따르며 프로덕션 승인 서버/HTTP binding은 검증하지 않는다.
6. **4KiB 송신 예산의 구조적 도달 불가**: 64모듈×6필드 고정 형식에서 최대 인코딩은 4 KiB 미만이어야 하므로 송신 측 바이트 예산에 의한 추가 생략은 실측 불가다. 신규 테스트는 64모듈 상한에 의한 `advertise_priority` 생략 순서와 수신 측 4097바이트 `TooLarge`·65모듈 `TooManyModules` 거부를 양쪽에서 고정했다.
7. **합성 envelope 모듈**: 60000–60002는 테스트 빌드 전용으로만 검증되며 출하 61종 `manifests.json`에 없음을 파일 내용으로 재확인했다.

## 5. 실행 명령과 결과

| 명령 | 결과 |
|---|---|
| `cargo test -p rete-module --test capability_contract` | `12 passed; 0 failed; 0 ignored` |
| `cargo test -p rete-link --test capability_contract` | `8 passed; 0 failed; 0 ignored` |
| `cargo test -p rete-link --no-fail-fast` | exit 0. lib `317 passed; 0 failed; 1 ignored`(latency bench harness), capability_contract `8 passed`, envelope_disposition `41 passed`, envelope_flow `17 passed`, protocol `4 passed`, standalone `19 passed`, doctest `0 passed; 1 ignored` |
| `cargo test -p rete-module --no-fail-fast` | exit 101. capability_contract `12 passed`; advertisement `9`, assembly `10`, clipboard_files_bulk `5`, decision_table `13`, profile_matrix `10`, seed_manifests `8`, frozen_tables `7`, pending_lifecycle `1` 등 통과; 기존 `entitlement_hooks` 1/4 실패, `lifecycle_hooks` 1/6 실패(위 4장 3항) |

## 6. 변경 파일

- `crates/rete-module/tests/capability_contract.rs` (신규, 12 tests)
- `crates/rete-link/tests/capability_contract.rs` (신규, 8 tests)
- `crates/rete-link/Cargo.toml` (신규 통합 테스트 `capability_contract`에 `required-features = ["client"]` 등록)
- `docs/prd/M2-04-capability-contract-traceability.md` (본 추적표)
