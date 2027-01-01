# M0-04 매니페스트 시드 필드 값 원본 표

이 문서는 `crates/rete-module/scripts/generate_seed_manifests.py`가 생성한다. 손으로 고치지 말고 생성기를 실행한다.

- 범위: PRD-1 7장 61종 매니페스트 전 40필드 시드.
- 시드 산출물: `crates/rete-module/seeds/manifests.json`, `crates/rete-module/src/manifest/seeds.rs`.
- 원본: PRD-1 4·6·7장과 부록 H, PRD-2 부록 C·G·I, PRD-3 9·10장, `docs/prd/INVENTORY.md` 2~7절, E-03 기본값 표.
- 재현: `python3 crates/rete-module/scripts/generate_seed_manifests.py --check`.
- 시드 검증: `cargo test -p rete-module`의 seed_manifests 테스트가 61종 M0-02 검증과 extension_id·entitlement 대조를 수행한다.

## M0 gate decisions and assumptions

| ID | Decision | Evidence / consumer consequence |
|---|---|---|
| M0-04-1 | Existing monorepo workspace packages are not per-module packages; the E-03 fallback `version = "0.1.0"` applies to all 61 seeds. | `Cargo.toml` `[workspace.package] version = "0.5.7"` is a monorepo package version; no per-module Cargo.toml or package.json exists at M0-04. Consumers must treat `version = "0.1.0"` as an M0 gate assumption; per-module packaging in M2 revisits this under the E-03 rule. |
| M0-04-2 | `shared_fields.record = "device"` and `shared_fields.version = 1` are frozen by M0. | `[[device]]` is the address-book record in INVENTORY section 6 and PRD-1 section 4. No per-record manifest exists yet, so version 1 is the initial M0 record version assumption; the first consumer (M1 pairing, M2 address book) keeps it or declares an explicit migration. |
| M0-04-3 | Four provisional address-book fields (`quality`, `mouse`, `swap_ctrl_command`, `view_style`) are declared by `devices.address-book.shared_fields` (12 fields total) while ownership is marked by `core.controller.provisional_declarations`; `core.controller.shared_fields` is empty. | PRD-1 section 4 line 118 provisional declaration rule: `devices.address-book` declares them in `shared_fields[]`, owner module is `core.controller`, and `core.controller` lists them in `provisional_declarations[]`. |
| M0-04-4 | `max_datagram_rate_per_sec` is an M1 schema errata for PRD-3 section 15.2 and is frozen to `Some(100)` on `media.mic` only (None for the other 60 seeds). | PRD-3 section 15.2 requires the mic module to declare a datagram rate cap; the base 39-field schema had no such field. The manifest adds `max_datagram_rate_per_sec: Option<u32>` in datagrams/second. 100 is 2x the nominal 50 datagrams/s from 20 ms Opus frames (`AUDIO_FRAME_MS=20`), covering capture scheduling jitter and clock drift while bounding wire bytes at 100 x 1000 B (`datagram::MAX`) = 100 kB/s. Validation rejects Some(0) and any value differing from the catalog rule. |

## 필드별 값 원본 표 (40필드 전수)

`Basis`는 값 원본(`value source`), E-03 기본값(`E-03 default`), 둘 다(`value source + E-03 default`), 또는 값 원본에 M0 게이트 가정이 결합된 경우(`value source + assumption`)를 표시한다. `Seed coverage`는 생성된 61종 시드에서 집계한 값이다.

| 필드 | Basis | 값 원본 | 적용 규칙 | Seed coverage |
|---|---|---|---|---|
| `schema_version` | value source | PRD-1 section 7 schema block | M0 freezes 1 for all 61 seeds. | 61/61 1 |
| `id` | value source | PRD-1 section 7 61-module table | 61 catalog ids in PRD table order. | 61/61 values |
| `version` | value source + assumption | PRD-1 section 7 E-03 field table; M0-04 gate decision M0-04-1 | No per-module package manifest exists at M0-04; the existing monorepo workspace package version (0.5.7 in Cargo.toml) is not a per-module package version, so the E-03 fallback 0.1.0 is applied to all 61 as an explicit M0 assumption. | 61/61 0.1.0 |
| `kind` | value source | PRD-1 section 7 61-module table | Kind copied from the 61-module table. | 61/61 catalog kinds |
| `depends_on` | value source | PRD-1 appendix H | Existing modules take appendix H rows with build_when/runtime_when expanded; the 13 new modules (including ui.branding) keep the pre-entry empty list rule. | 38 identifiers in 23/61 modules |
| `conflicts_with` | E-03 default | PRD-1 section 7 E-03 field table | Empty list for all 61 seeds. | 0/61 non-empty (all []) |
| `platforms` | value source | PRD-1 section 7 61-module table | Role-keyed platform lists copied from the 61-module table; absent roles have empty lists. | 61/61 role-keyed maps |
| `roles` | value source | PRD-1 section 7 61-module table | Roles copied from the 61-module table. | 61/61 role lists |
| `entitlement` | value source | PRD-1 section 7 residual table; PRD-3 section 10 | Some(ui.branding) only on ui.branding; the other 60 seeds are None. Product catalog table below is generated from these seed values. | 1/61 Some, 60/61 None |
| `sharing` | value source | PRD-1 section 7 residual table | Exclusive only for media.mic, display.privacy and display.virtual; Shared otherwise. | 3 Exclusive, 58 Shared |
| `permissions` | value source | PRD-1 section 7 Permission table and residual table | Declared permission set crossed with declaration roles and non-dash platform cells in canonical Permission then Role order. | 20 identifiers in 11/61 modules |
| `protocol` | value source | PRD-2 appendix C and appendix G protocol number table | Some for the 18 advertised modules; None for the 14 tombstones and 29 unassigned modules. | 18/61 Some, 43/61 None |
| `tombstone_extension_id` | value source | PRD-2 appendix C | Some assigned id for the 14 tombstones only; None for the other 47 seeds. | 14/61 Some, 47/61 None |
| `protocol_variants` | value source | INVENTORY sections 3, 4 and 7 | Qualified identifiers (X::Y) owned by each existing module. New modules keep the pre-entry empty list, with one M0-05 exception: files.manager and net.port-forward jointly declare SessionMode::ModuleStandalone. | 93 declared entries (92 unique) in 26/61 modules |
| `commands` | value source | INVENTORY section 5 Tauri commands | 47 Tauri command names owned by existing modules; new modules keep the pre-entry empty list. | 47 identifiers in 11/61 modules |
| `config_keys` | value source | INVENTORY section 6 config keys and sections | 25 scalar keys plus 7 sections owned by existing modules; new modules keep the pre-entry empty list. | 32 identifiers in 18/61 modules |
| `actions` | value source | INVENTORY section 5 Action variants | 24 Action variant names owned by existing modules; new modules keep the pre-entry empty list. | 24 identifiers in 14/61 modules |
| `advertised_actions` | value source | PRD-2 appendix I | Host and controller arrays with global bit positions for the 18 advertised modules; empty lists for tombstones and non-advertised modules. | 18/61 non-empty |
| `notice_kinds` | value source | INVENTORY section 7 Notice kinds | 9 Notice variant names owned by existing modules; new modules keep the pre-entry empty list. | 9 identifiers in 6/61 modules |
| `shared_fields` | value source + assumption | PRD-1 section 4 provisional declaration rule; INVENTORY section 6 address-book fields; M0-04 gate decision M0-04-2 | 16 [[device]] fields: devices.address-book declares its 8 INVENTORY fields plus the 4 provisional boundary fields (12 total) per PRD-1 section 4; display.privacy, session.host-mute and display.virtual declare their fields; core.controller.shared_fields is empty. record=device and version=1 are frozen by M0 (M0-04-2). | 16 identifiers in 4/61 modules |
| `provisional_declarations` | value source | PRD-1 section 4 provisional table | core.controller (provisional owner only) declares quality, mouse, swap_ctrl_command and view_style; the four fields are declared in devices.address-book.shared_fields per PRD-1 section 4; all other modules empty. | 4 identifiers in 1/61 modules |
| `read_only_semantics` | value source | PRD-1 section 6 read_only semantics table | Table value for the 10 listed modules; None for the other 51 seeds. | 10/61 Some, 51/61 None |
| `advertise_priority` | value source | PRD-1 section 7 E-03 field table | 1 for the 18 advertised modules; 0 for tombstones and non-advertised modules. | 18 value 1, 43 value 0 |
| `session_modes` | value source | PRD-1 section 7 residual table | Listed modules use the frozen list; the remaining modules use the empty list. | 14/61 non-empty |
| `coalesce_key` | E-03 default | PRD-1 section 7 E-03 field table | None for all 61 seeds; only synthetic test module 60002 uses synthetic-coalesce. | 0/61 Some, 61/61 None |
| `role_code_paths` | value source | PRD-1 section 7 role_code_paths row; INVENTORY section 2 | Normalized INVENTORY tokens grouped by role assignment rules with the 2 agent exception tables; new modules keep the pre-entry empty lists. | 46/61 modules with declared paths |
| `policy_tags` | value source | PRD-3 section 9 reverse mapping | Reverse of the tag to module table; modules absent from the table use the empty list. | 12/61 non-empty |
| `default_enabled` | value source | PRD-1 section 7 residual table | Core/Shared/Platform true; existing Optional true and new Optional false; Server false. | 44 true, 17 false |
| `settings_schema` | value source + E-03 default | PRD-1 section 7 settings schema section; client/src-tauri/src/config.rs types | None when a module owns no scalar config key; otherwise Some with keys equal to the module scalar config keys and typed SettingKind values. | 16/61 Some, 45/61 None |
| `settings_version` | E-03 default | PRD-1 section 7 E-03 field table | 0 for all 61 seeds. | 61/61 0 |
| `data_version` | E-03 default | PRD-1 section 7 E-03 field table | 0 for all 61 seeds. | 61/61 0 |
| `migration` | E-03 default | PRD-1 section 7 E-03 field table | None for all 61 seeds. | 0/61 Some, 61/61 None |
| `data_retention` | E-03 default | PRD-1 section 7 E-03 field table | KeepOnDisable for all 61 seeds. | 61/61 KeepOnDisable |
| `shared_data` | value source + E-03 default | PRD-1 section 7 consumer table; M2-03 | M2 consumers declare address-book (devices.address-book) and layout (core.controller); all other seeds keep the empty E-03 default. | 2/61 non-empty (core.controller=layout, devices.address-book=address-book) |
| `assets` | E-03 default | PRD-1 section 7 E-03 field table | Empty list for all 61 seeds. | 0/61 non-empty (all []) |
| `services` | E-03 default | PRD-1 section 7 E-03 field table | Empty list for all 61 seeds. | 0/61 non-empty (all []) |
| `ui_surfaces` | E-03 default | PRD-1 section 7 E-03 field table | Empty list for all 61 seeds. | 0/61 non-empty (all []) |
| `audit_events` | E-03 default | PRD-1 section 7 E-03 field table | Empty list for all 61 seeds. | 0/61 non-empty (all []) |
| `lifecycle_hooks` | value source + E-03 default | PRD-1 section 7 consumer table; M2-03 decision D7; PRD-3 section 10 | Real M1 consumers declare OnEnable/OnDisable/OnPolicyDeny (terminal, session.view-only, display.privacy) or OnEnable/OnDisable (usb.dock, system.power); ui.branding declares [OnEntitlementExpire] for the M4 product checker; all other seeds keep the empty E-03 default. | 6/61 non-empty (usb.dock=OnEnable,OnDisable, display.privacy=OnEnable,OnDisable,OnPolicyDeny, terminal=OnEnable,OnDisable,OnPolicyDeny, session.view-only=OnEnable,OnDisable,OnPolicyDeny, system.power=OnEnable,OnDisable, ui.branding=OnEntitlementExpire) |
| `max_datagram_rate_per_sec` | value source | PRD-1 section 7 residual table; PRD-3 section 15.2 errata | Only media.mic declares Some(100); the other 60 seeds are None. Unit is datagrams per second; 100 is 2x the nominal 50 datagrams/s from 20 ms audio frames (AUDIO_FRAME_MS=20) and bounds wire traffic at 100 kB/s using datagram::MAX=1000 bytes. | 1/61 Some, 60/61 None |

표의 40필드와 시드 40필드는 양방향 차집합 0건이다(생성기 `--check`가 필드 집합·선언 합집합·빈 선언을 대조한다). 선언 합계: protocol_variants 93 declared entries (92 unique), commands 47, config_keys 32, actions 24, notice_kinds 9, shared_fields 16, provisional_declarations 4, depends_on 38, permissions 20.

## 선언 값별 원본 대조

비어 있지 않은 선언과 Some 값을 모듈별로 나열한다. 생성기는 이 표의 행과 시드 필드를 양방향으로 대조하고, 신규 모듈의 진입 전 빈 목록 규칙을 검사한다. 예외는 M0-05 동결에 따른 `SessionMode::ModuleStandalone`의 `files.manager`·`net.port-forward` 공동 선언 하나다.

| 모듈 | 필드 | 값 | 원본 |
|---|---|---|---|
| `core.proto` | `protocol_variants` | HostMsg::ModuleControl, HostMsg::ModuleBulk, HostMsg::CapabilityUpdate, HostMsg::ApprovalNotice, HostMsg::ModuleRefusal, HostMsg::ApprovalCancel, ControllerMsg::ModuleControl, ControllerMsg::ModuleBulk, ControllerMsg::CapabilityUpdate, ControllerMsg::ApprovalCancel, ControllerMsg::ApprovalNotice, ControllerMsg::ModuleRefusal, SessionMode::Desktop, Refusal::Incompatible, Refusal::ModuleStandaloneUnavailable | INVENTORY sections 3, 4, 7 |
| `core.proto` | `role_code_paths` | host=[crates/rete-proto/src/*.rs,crates/rete-proto/src/files.rs,crates/rete-proto/src/terminal.rs]; controller=[crates/rete-proto/src/*.rs,crates/rete-proto/src/files.rs,crates/rete-proto/src/terminal.rs]; relay=[crates/rete-proto/src/*.rs,crates/rete-proto/src/files.rs,crates/rete-proto/src/terminal.rs]; agent=[crates/rete-proto/src/*.rs,crates/rete-proto/src/files.rs,crates/rete-proto/src/terminal.rs]; local=[crates/rete-proto/src/*.rs,crates/rete-proto/src/files.rs,crates/rete-proto/src/terminal.rs]; server=[crates/rete-proto/src/*.rs,crates/rete-proto/src/files.rs,crates/rete-proto/src/terminal.rs] | PRD-1 section 7 + INVENTORY section 2 |
| `core.link` | `protocol_variants` | ControllerDatagram::Ping, ControllerDatagram::Ack, ControllerDatagram::Echo, ControllerDatagram::Lost, ControllerDatagram::Report, HostDatagram::Pong, HostDatagram::Probe | INVENTORY sections 3, 4, 7 |
| `core.link` | `config_keys` | server, server_fp, relay, server_trust | INVENTORY section 6 |
| `core.link` | `role_code_paths` | host=[crates/rete-link/src/]; controller=[crates/rete-link/src/]; relay=[crates/rete-link/src/]; agent=[crates/rete-link/src/]; local=[crates/rete-link/src/]; server=[crates/rete-link/src/] | PRD-1 section 7 + INVENTORY section 2 |
| `core.link` | `settings_schema` | server:String(max_bytes=256); server_fp:String(max_bytes=256) | PRD-1 settings schema + config.rs |
| `core.host` | `depends_on` | display.topology:Host build[Windows,Macos,Linux/Host/Host] | PRD-1 appendix H |
| `core.host` | `permissions` | NetworkListen@Host[Windows,Macos,Linux,Ios]; NetworkListen@Agent[Windows,Macos,Linux] | PRD-1 Permission table |
| `core.host` | `protocol_variants` | HostMsg::Hello, HostMsg::Notice, HostMsg::Cursor, HostMsg::Bye, HostMsg::CursorImage | INVENTORY sections 3, 4, 7 |
| `core.host` | `commands` | host_m1_receive_policy_bundle, host_m1_apply_approval_outcome, host_m1_consume_grant, host_m1_release_grant, host_m1_expire_grants, session_chat | INVENTORY section 5 |
| `core.host` | `config_keys` | lock_on_end | INVENTORY section 6 |
| `core.host` | `actions` | KickAll, SetLockOnEnd | INVENTORY section 5 |
| `core.host` | `notice_kinds` | MissingPermissions | INVENTORY section 7 |
| `core.host` | `role_code_paths` | host=[client/src-tauri/src/desktop_build.rs,client/src-tauri/src/feature_status.rs,client/src-tauri/src/feature_status/stream.rs,client/src-tauri/src/host/,client/src-tauri/src/host/gate.rs,client/src-tauri/src/lib.rs,client/src-tauri/src/main.rs,client/src-tauri/src/status.rs,client/src-tauri/src/status/lock_on_end.rs,client/src-tauri/src/windows_readiness.rs,crates/rete-link/src/host/]; agent=[client/src-tauri/src/desktop_build.rs,client/src-tauri/src/feature_status.rs,client/src-tauri/src/feature_status/stream.rs,client/src-tauri/src/lib.rs,client/src-tauri/src/main.rs,client/src-tauri/src/status.rs,client/src-tauri/src/status/lock_on_end.rs,client/src-tauri/src/windows_readiness.rs,client/src/modules/agent-entry.ts,client/src/modules/entries/terminal-agent.tsx] | PRD-1 section 7 + INVENTORY section 2 |
| `core.host` | `settings_schema` | lock_on_end:Bool | PRD-1 settings schema + config.rs |
| `core.controller` | `depends_on` | codec.riv:Controller; session.diagnostics:Controller; media.metal-decode:Controller build[Macos/Controller/Controller] | PRD-1 appendix H |
| `core.controller` | `protocol_variants` | ControllerMsg::Settings, ControllerMsg::RequestKeyframe, ControllerMsg::SelectDisplay, ControllerMsg::View | INVENTORY sections 3, 4, 7 |
| `core.controller` | `config_keys` | software_cursor | INVENTORY section 6 |
| `core.controller` | `provisional_declarations` | quality, mouse, swap_ctrl_command, view_style | PRD-1 section 4 |
| `core.controller` | `role_code_paths` | controller=[client/src/lib/,crates/rete-link/src/controller/] | PRD-1 section 7 + INVENTORY section 2 |
| `core.controller` | `settings_schema` | software_cursor:Bool | PRD-1 settings schema + config.rs |
| `core.controller` | `shared_data` | layout | PRD-1 section 7 consumer table + M2-03 |
| `core.identity` | `protocol_variants` | Refusal::PairingRequired | INVENTORY sections 3, 4, 7 |
| `core.identity` | `commands` | vault_settings | INVENTORY section 5 |
| `core.identity` | `config_keys` | code, controller, host, paired | INVENTORY section 6 |
| `core.identity` | `actions` | NewCode, NewPairing, ForgetPaired | INVENTORY section 5 |
| `core.identity` | `role_code_paths` | host=[client/src-tauri/src/config.rs,client/src-tauri/src/config/,client/src-tauri/src/host/gate.rs,crates/rete-link/src/host/pairing.rs]; controller=[client/src-tauri/src/config.rs,client/src-tauri/src/config/]; agent=[client/src-tauri/src/config.rs,client/src-tauri/src/config/,client/src-tauri/src/host/gate.rs] | PRD-1 section 7 + INVENTORY section 2 |
| `core.input` | `depends_on` | usb.dock:Host build[Windows/Host/Host] | PRD-1 appendix H |
| `core.input` | `permissions` | Accessibility@Host[Windows,Macos,Linux,Android]; InputInjection@Host[Windows,Macos,Linux,Android] | PRD-1 Permission table |
| `core.input` | `protocol_variants` | ControllerMsg::Input | INVENTORY sections 3, 4, 7 |
| `core.input` | `role_code_paths` | host=[client/src-tauri/src/host/input/] | PRD-1 section 7 + INVENTORY section 2 |
| `core.capture-encode` | `depends_on` | display.topology:Host build[Windows,Macos,Linux/Host/Host] | PRD-1 appendix H |
| `core.capture-encode` | `permissions` | ScreenCapture@Host[Windows,Macos,Linux,Android,Ios] | PRD-1 Permission table |
| `core.capture-encode` | `protocol_variants` | HostMsg::Displays, HostMsg::Encoder | INVENTORY sections 3, 4, 7 |
| `core.capture-encode` | `config_keys` | hw_encoder, vaapi_device | INVENTORY section 6 |
| `core.capture-encode` | `notice_kinds` | NoDisplays, CaptureFailed, CaptureRecovered | INVENTORY section 7 |
| `core.capture-encode` | `role_code_paths` | host=[client/src-tauri/src/host/capture/,client/src-tauri/src/host/encoder/,client/src-tauri/src/host/pace.rs,client/src-tauri/src/host/pipeline.rs] | PRD-1 section 7 + INVENTORY section 2 |
| `core.capture-encode` | `settings_schema` | hw_encoder:Enum([auto,vaapi,nvenc,software]); vaapi_device:String(max_bytes=256) | PRD-1 settings schema + config.rs |
| `core.ui-shell` | `depends_on` | core.controller:Controller | PRD-1 appendix H |
| `core.ui-shell` | `commands` | verify_app_owner, console_url, session_ocr_config, session_ocr_run, session_print_pdf, tailscale_peers, tailscale_login, tailscale_accounts, tailscale_switch_account, tailscale_add_account, set_language, set_theme, host_state, app_action, set_fullscreen, window_fullscreen, warp_pointer, server_config, set_server_config, set_relays | INVENTORY section 5 |
| `core.ui-shell` | `config_keys` | language, theme | INVENTORY section 6 |
| `core.ui-shell` | `actions` | PrepareOtpAccess, DropOtpAccess, OpenOtpPanel, OpenPermission, Quit | INVENTORY section 5 |
| `core.ui-shell` | `role_code_paths` | local=[client/src-tauri/src/,client/src-tauri/src/console.rs,client/src-tauri/src/desktop_build.rs,client/src-tauri/src/feature_status.rs,client/src-tauri/src/feature_status/stream.rs,client/src-tauri/src/lib.rs,client/src-tauri/src/main.rs,client/src-tauri/src/status.rs,client/src-tauri/src/status/lock_on_end.rs,client/src-tauri/src/windows_readiness.rs,client/src/] | PRD-1 section 7 + INVENTORY section 2 |
| `core.ui-shell` | `settings_schema` | language:Enum([en]); theme:Enum([system,light,dark]) | PRD-1 settings schema + config.rs |
| `usb.dock` | `config_keys` | usb_keyboard_mouse | INVENTORY section 6 |
| `usb.dock` | `actions` | SetUsbKeyboardMouse | INVENTORY section 5 |
| `usb.dock` | `role_code_paths` | host=[client/src-tauri/src/host/dock.rs] | PRD-1 section 7 + INVENTORY section 2 |
| `usb.dock` | `policy_tags` | input | PRD-3 section 9 reverse map |
| `usb.dock` | `settings_schema` | usb_keyboard_mouse:Bool | PRD-1 settings schema + config.rs |
| `usb.dock` | `lifecycle_hooks` | OnEnable, OnDisable | PRD-1 section 7 consumer table + M2-03/D7 |
| `codec.riv` | `role_code_paths` | host=[client/src-tauri/src/host/encoder/riv.rs,client/src-tauri/src/host/encoder/riv/,crates/rete-link/src/console.rs]; controller=[client/src/lib/riv-module.ts,client/src/lib/riv.ts,crates/rete-link/src/console.rs] | PRD-1 section 7 + INVENTORY section 2 |
| `media.opus` | `role_code_paths` | controller=[client/src/lib/opus.ts] | PRD-1 section 7 + INVENTORY section 2 |
| `display.topology` | `role_code_paths` | host=[client/src-tauri/src/host/virtual_display/topology.rs,client/src-tauri/src/host/virtual_display/topology/dpi.rs] | PRD-1 section 7 + INVENTORY section 2 |
| `clipboard.backend` | `depends_on` | core.proto:Host; core.proto:Controller | PRD-1 appendix H |
| `clipboard.backend` | `role_code_paths` | host=[client/src-tauri/src/clipboard.rs]; controller=[client/src-tauri/src/clipboard.rs] | PRD-1 section 7 + INVENTORY section 2 |
| `session.diagnostics` | `depends_on` | core.link:Host; core.link:Controller | PRD-1 appendix H |
| `session.diagnostics` | `protocol_variants` | HostMsg::PathReport | INVENTORY sections 3, 4, 7 |
| `media.metal-decode` | `role_code_paths` | controller=[client/src-tauri/src/metal/] | PRD-1 section 7 + INVENTORY section 2 |
| `media.audio` | `depends_on` | media.opus:Host; media.opus:Controller; media.opus:Agent | PRD-1 appendix H |
| `media.audio` | `permissions` | Microphone@Host[Windows,Macos,Linux,Android,Ios]; Microphone@Controller[Windows,Macos,Linux,Android,Ios]; Microphone@Agent[Windows,Macos,Linux] | PRD-1 Permission table |
| `media.audio` | `protocol` | ext=1 wire=1..1 floor=1 lanes=[] max_frame=0 queue=0 drop=Never subs=0 | PRD-2 appendix C/G |
| `media.audio` | `protocol_variants` | ControllerMsg::Audio | INVENTORY sections 3, 4, 7 |
| `media.audio` | `commands` | set_play_remote_sound | INVENTORY section 5 |
| `media.audio` | `config_keys` | play_remote_sound | INVENTORY section 6 |
| `media.audio` | `advertised_actions` | host=[,send] controller=[play,] | PRD-2 appendix I |
| `media.audio` | `notice_kinds` | AudioFailed, AudioRecovered | INVENTORY section 7 |
| `media.audio` | `session_modes` | Desktop, ViewOnly, Extension | PRD-1 residual table |
| `media.audio` | `role_code_paths` | host=[client/src-tauri/src/host/audio/,crates/rete-link/src/audio.rs]; controller=[client/src/lib/audio-decoder.ts,client/src/lib/audio-worklet.ts,client/src/lib/audio.ts,crates/rete-link/src/audio.rs]; agent=[crates/rete-link/src/audio.rs] | PRD-1 section 7 + INVENTORY section 2 |
| `media.audio` | `settings_schema` | play_remote_sound:Bool | PRD-1 settings schema + config.rs |
| `media.mic` | `depends_on` | media.opus:Host; usb.dock:Host build[Windows/Host/Host] runtime[UsbDevicePath]; media.opus:Controller | PRD-1 appendix H |
| `media.mic` | `permissions` | Microphone@Host[Windows,Macos,Linux,Android,Ios]; Microphone@Controller[Windows,Macos,Linux,Android,Ios] | PRD-1 Permission table |
| `media.mic` | `protocol` | ext=2 wire=1..1 floor=1 lanes=[] max_frame=0 queue=0 drop=Never subs=0 | PRD-2 appendix C/G |
| `media.mic` | `protocol_variants` | HostMsg::Mic, ControllerMsg::Mic | INVENTORY sections 3, 4, 7 |
| `media.mic` | `advertised_actions` | host=[receive,] controller=[,send] | PRD-2 appendix I |
| `media.mic` | `read_only_semantics` | InjectBlocked | PRD-1 section 6 |
| `media.mic` | `session_modes` | Desktop, Extension | PRD-1 residual table |
| `media.mic` | `role_code_paths` | host=[client/src-tauri/src/host/mic/]; controller=[client/src/lib/mic-encoder.ts,client/src/lib/mic-worklet.ts,client/src/lib/mic.ts] | PRD-1 section 7 + INVENTORY section 2 |
| `media.mic` | `policy_tags` | capture | PRD-3 section 9 reverse map |
| `media.mic` | `max_datagram_rate_per_sec` | 100 | PRD-1 residual + PRD-3 section 15.2 errata |
| `media.camera` | `depends_on` | usb.dock:Host build[Windows,Linux/Host/Host] | PRD-1 appendix H |
| `media.camera` | `permissions` | Camera@Host[Windows,Linux]; Camera@Controller[Windows,Macos,Linux] | PRD-1 Permission table |
| `media.camera` | `protocol` | ext=3 wire=1..1 floor=1 lanes=[] max_frame=0 queue=0 drop=Never subs=0 | PRD-2 appendix C/G |
| `media.camera` | `protocol_variants` | HostMsg::Camera, ControllerMsg::Camera | INVENTORY sections 3, 4, 7 |
| `media.camera` | `advertised_actions` | host=[send,] controller=[,receive] | PRD-2 appendix I |
| `media.camera` | `read_only_semantics` | ViewOnly | PRD-1 section 6 |
| `media.camera` | `role_code_paths` | host=[client/src-tauri/src/host/camera.rs,crates/rete-link/src/camera.rs]; controller=[client/src/lib/camera.ts,client/src/lib/usb-video.ts,crates/rete-link/src/camera.rs] | PRD-1 section 7 + INVENTORY section 2 |
| `media.camera` | `policy_tags` | capture | PRD-3 section 9 reverse map |
| `input.gamepad` | `depends_on` | usb.dock:Host build[Windows,Linux/Host/Host] | PRD-1 appendix H |
| `input.gamepad` | `protocol` | ext=4 wire=1..1 floor=1 lanes=[] max_frame=0 queue=0 drop=Never subs=0 | PRD-2 appendix C/G |
| `input.gamepad` | `protocol_variants` | HostMsg::Gamepad, HostMsg::Rumble | INVENTORY sections 3, 4, 7 |
| `input.gamepad` | `advertised_actions` | host=[input,] controller=[,rumble] | PRD-2 appendix I |
| `input.gamepad` | `session_modes` | Desktop, Extension | PRD-1 residual table |
| `input.gamepad` | `role_code_paths` | host=[client/src-tauri/src/host/gamepad.rs]; controller=[client/src/lib/gamepad.ts] | PRD-1 section 7 + INVENTORY section 2 |
| `input.gamepad` | `policy_tags` | input | PRD-3 section 9 reverse map |
| `display.virtual` | `depends_on` | display.topology:Host | PRD-1 appendix H |
| `display.virtual` | `permissions` | DriverInstall@Host[Windows,Macos] | PRD-1 Permission table |
| `display.virtual` | `protocol` | ext=5 wire=1..1 floor=1 lanes=[] max_frame=0 queue=0 drop=Never subs=0 | PRD-2 appendix C/G |
| `display.virtual` | `protocol_variants` | HostMsg::VirtualDisplay, HostMsg::VirtualLayout, ControllerMsg::VirtualDisplay, ControllerMsg::VirtualLayout | INVENTORY sections 3, 4, 7 |
| `display.virtual` | `commands` | virtual_display_gpus | INVENTORY section 5 |
| `display.virtual` | `config_keys` | virtual_display_gpu | INVENTORY section 6 |
| `display.virtual` | `actions` | SetVirtualDisplayGpu | INVENTORY section 5 |
| `display.virtual` | `advertised_actions` | host=[create,remove] controller=[,] | PRD-2 appendix I |
| `display.virtual` | `shared_fields` | device.virtual_display@1; device.virtual_layout@1 | PRD-1 section 4 + INVENTORY section 6 |
| `display.virtual` | `read_only_semantics` | ViewOnly | PRD-1 section 6 |
| `display.virtual` | `role_code_paths` | host=[client/src-tauri/src/host/virtual_display/controls.rs,client/src-tauri/src/host/virtual_display/device.rs,client/src-tauri/src/host/virtual_display/gpu.rs,client/src-tauri/src/host/virtual_display/layout.rs,client/src-tauri/src/host/virtual_display/mac.m,client/src-tauri/src/host/virtual_display/mac.rs,client/src-tauri/src/host/virtual_display/mac/lid.rs,client/src-tauri/src/host/virtual_display/manager.rs,client/src-tauri/src/host/virtual_display/mod.rs,client/src-tauri/src/host/virtual_display/plan.rs,client/src/components/VirtualDisplayPanel.tsx]; controller=[client/src/components/VirtualDisplayPanel.tsx] | PRD-1 section 7 + INVENTORY section 2 |
| `display.virtual` | `settings_schema` | virtual_display_gpu:String(max_bytes=256) | PRD-1 settings schema + config.rs |
| `display.privacy` | `depends_on` | display.topology:Host | PRD-1 appendix H |
| `display.privacy` | `protocol` | ext=6 wire=1..1 floor=1 lanes=[] max_frame=0 queue=0 drop=Never subs=0 | PRD-2 appendix C/G |
| `display.privacy` | `protocol_variants` | HostMsg::Privacy, ControllerMsg::Privacy | INVENTORY sections 3, 4, 7 |
| `display.privacy` | `config_keys` | privacy_mode, privacy_on_start, privacy_saver, privacy_saver_usb | INVENTORY section 6 |
| `display.privacy` | `actions` | SetPrivacySettings | INVENTORY section 5 |
| `display.privacy` | `advertised_actions` | host=[apply,release] controller=[,] | PRD-2 appendix I |
| `display.privacy` | `shared_fields` | device.auto_privacy@1 | PRD-1 section 4 + INVENTORY section 6 |
| `display.privacy` | `role_code_paths` | host=[client/src-tauri/src/host/virtual_display/block.rs,client/src-tauri/src/host/virtual_display/curtain.m,client/src-tauri/src/host/virtual_display/curtain.rs,client/src-tauri/src/host/virtual_display/saver.rs,client/src-tauri/src/host/virtual_display/saver/cover.rs,client/src-tauri/src/host/virtual_display/settings.rs] | PRD-1 section 7 + INVENTORY section 2 |
| `display.privacy` | `settings_schema` | privacy_mode:Bool; privacy_on_start:Bool; privacy_saver:Bool; privacy_saver_usb:Bool | PRD-1 settings schema + config.rs |
| `display.privacy` | `lifecycle_hooks` | OnEnable, OnDisable, OnPolicyDeny | PRD-1 section 7 consumer table + M2-03/D7 |
| `display.extension` | `depends_on` | display.topology:Host | PRD-1 appendix H |
| `display.extension` | `protocol` | ext=7 wire=1..1 floor=1 lanes=[] max_frame=0 queue=0 drop=Never subs=0 | PRD-2 appendix C/G |
| `display.extension` | `protocol_variants` | HostMsg::Extension, ControllerMsg::Extend, ControllerMsg::OrientExtension, ControllerMsg::PositionExtension, SessionMode::Extension, Refusal::ExtensionUnavailable | INVENTORY sections 3, 4, 7 |
| `display.extension` | `advertised_actions` | host=[connect,release] controller=[,] | PRD-2 appendix I |
| `display.extension` | `read_only_semantics` | ViewOnly | PRD-1 section 6 |
| `display.extension` | `session_modes` | Desktop, Extension | PRD-1 residual table |
| `display.extension` | `role_code_paths` | host=[client/src/components/ExtensionPositionPicker.tsx]; controller=[client/src/components/ExtensionPositionPicker.tsx] | PRD-1 section 7 + INVENTORY section 2 |
| `app.remote` | `depends_on` | core.capture-encode:Host | PRD-1 appendix H |
| `app.remote` | `protocol` | ext=8 wire=1..1 floor=1 lanes=[] max_frame=0 queue=0 drop=Never subs=0 | PRD-2 appendix C/G |
| `app.remote` | `protocol_variants` | HostMsg::Applications, ControllerMsg::Application, SessionMode::Application, Refusal::ApplicationUnavailable | INVENTORY sections 3, 4, 7 |
| `app.remote` | `advertised_actions` | host=[launch,terminate] controller=[,] | PRD-2 appendix I |
| `app.remote` | `read_only_semantics` | ViewOnly | PRD-1 section 6 |
| `app.remote` | `session_modes` | Application | PRD-1 residual table |
| `app.remote` | `role_code_paths` | host=[client/src-tauri/src/host/application.rs,client/src-tauri/src/host/capture/,client/src/components/ApplicationPanel.tsx]; controller=[client/src/components/ApplicationPanel.tsx,client/src/lib/application-window.ts] | PRD-1 section 7 + INVENTORY section 2 |
| `session.annotation` | `depends_on` | core.host:Host; platform.capture-backends:Host build[Windows,Macos,Linux/Host/Host]; core.controller:Controller | PRD-1 appendix H |
| `session.annotation` | `protocol` | ext=9 wire=1..1 floor=1 lanes=[] max_frame=0 queue=0 drop=Never subs=0 | PRD-2 appendix C/G |
| `session.annotation` | `protocol_variants` | HostMsg::Annotation, ControllerMsg::Annotate | INVENTORY sections 3, 4, 7 |
| `session.annotation` | `advertised_actions` | host=[draw,erase] controller=[draw,erase] | PRD-2 appendix I |
| `session.annotation` | `role_code_paths` | host=[client/src-tauri/src/host/annotation/,client/src/components/Annotation.tsx]; controller=[client/src/components/Annotation.tsx,client/src/lib/annotation.ts] | PRD-1 section 7 + INVENTORY section 2 |
| `clipboard.text-image` | `depends_on` | clipboard.backend:Host; clipboard.backend:Controller | PRD-1 appendix H |
| `clipboard.text-image` | `protocol` | ext=10 wire=1..1 floor=1 lanes=[] max_frame=0 queue=0 drop=Never subs=0 | PRD-2 appendix C/G |
| `clipboard.text-image` | `protocol_variants` | HostMsg::Clipboard, ControllerMsg::Clipboard | INVENTORY sections 3, 4, 7 |
| `clipboard.text-image` | `commands` | clipboard_text | INVENTORY section 5 |
| `clipboard.text-image` | `advertised_actions` | host=[read,write] controller=[read,write] | PRD-2 appendix I |
| `clipboard.text-image` | `read_only_semantics` | DownloadOnly | PRD-1 section 6 |
| `clipboard.text-image` | `session_modes` | Desktop, Application, Extension | PRD-1 residual table |
| `clipboard.text-image` | `role_code_paths` | host=[client/src-tauri/src/clipboard/]; controller=[client/src-tauri/src/clipboard/] | PRD-1 section 7 + INVENTORY section 2 |
| `clipboard.files` | `depends_on` | clipboard.backend:Host; clipboard.backend:Controller | PRD-1 appendix H |
| `clipboard.files` | `permissions` | FileAccess@Host[Windows,Macos,Linux,Ios]; FileAccess@Controller[Windows,Macos,Linux,Ios,Web] | PRD-1 Permission table |
| `clipboard.files` | `protocol` | ext=11 wire=1..1 floor=1 lanes=[] max_frame=0 queue=0 drop=Never subs=0 | PRD-2 appendix C/G |
| `clipboard.files` | `protocol_variants` | HostMsg::Files, ControllerMsg::Files, FileMsg::Offer, FileMsg::Ready, FileMsg::List, FileMsg::Listing, FileMsg::Fetch, FileMsg::Credit, FileMsg::Cancel, FileMsg::Failed | INVENTORY sections 3, 4, 7 |
| `clipboard.files` | `advertised_actions` | host=[read,write] controller=[read,write] | PRD-2 appendix I |
| `clipboard.files` | `read_only_semantics` | DownloadOnly | PRD-1 section 6 |
| `clipboard.files` | `session_modes` | Desktop, Application, Extension | PRD-1 residual table |
| `clipboard.files` | `role_code_paths` | host=[client/src-tauri/src/clipfiles/,crates/rete-link/src/files/,crates/rete-proto/src/files.rs]; controller=[client/src-tauri/src/clipfiles/,client/src/lib/files.ts,crates/rete-link/src/files/,crates/rete-proto/src/files.rs] | PRD-1 section 7 + INVENTORY section 2 |
| `clipboard.files` | `policy_tags` | file-transfer | PRD-3 section 9 reverse map |
| `terminal` | `depends_on` | core.identity:Host; core.identity:Controller; core.identity:Agent | PRD-1 appendix H |
| `terminal` | `protocol` | ext=12 wire=1..1 floor=1 lanes=[] max_frame=0 queue=0 drop=Never subs=0 | PRD-2 appendix C/G |
| `terminal` | `protocol_variants` | HostMsg::Terminal, ControllerMsg::Terminal, SessionMode::Terminal, Refusal::TerminalUnavailable | INVENTORY sections 3, 4, 7 |
| `terminal` | `commands` | read_terminal | INVENTORY section 5 |
| `terminal` | `config_keys` | remote_terminal, terminal_shell | INVENTORY section 6 |
| `terminal` | `actions` | SetRemoteTerminal, EndTerminal | INVENTORY section 5 |
| `terminal` | `advertised_actions` | host=[open-shell,send-input,resize] controller=[,,] | PRD-2 appendix I |
| `terminal` | `read_only_semantics` | OutputOnly | PRD-1 section 6 |
| `terminal` | `session_modes` | Terminal | PRD-1 residual table |
| `terminal` | `role_code_paths` | host=[client/src-tauri/src/host/terminal/,client/src/components/LocalTerminals.tsx,client/src/components/TerminalView.tsx,crates/rete-link/src/host/terminal.rs,crates/rete-proto/src/terminal.rs]; controller=[client/src/components/LocalTerminals.tsx,client/src/components/TerminalView.tsx,client/src/lib/term-text.ts,client/src/lib/terminal.ts,crates/rete-proto/src/terminal.rs]; agent=[client/src/components/LocalTerminals.tsx,client/src/components/TerminalView.tsx,crates/rete-proto/src/terminal.rs,crates/rete-link/src/host/terminal.rs,client/src-tauri/src/host/terminal/] | PRD-1 section 7 + INVENTORY section 2 |
| `terminal` | `policy_tags` | shell | PRD-3 section 9 reverse map |
| `terminal` | `settings_schema` | remote_terminal:Bool; terminal_shell:String(max_bytes=256) | PRD-1 settings schema + config.rs |
| `terminal` | `lifecycle_hooks` | OnEnable, OnDisable, OnPolicyDeny | PRD-1 section 7 consumer table + M2-03/D7 |
| `session.view-only` | `tombstone_extension_id` | 13 | PRD-2 appendix C |
| `session.view-only` | `protocol_variants` | HostMsg::ViewOnly, ControllerMsg::ViewOnly, SessionMode::ViewOnly | INVENTORY sections 3, 4, 7 |
| `session.view-only` | `config_keys` | host_view_only | INVENTORY section 6 |
| `session.view-only` | `actions` | SetViewOnly | INVENTORY section 5 |
| `session.view-only` | `read_only_semantics` | ViewOnly | PRD-1 section 6 |
| `session.view-only` | `session_modes` | ViewOnly | PRD-1 residual table |
| `session.view-only` | `settings_schema` | host_view_only:Bool | PRD-1 settings schema + config.rs |
| `session.view-only` | `lifecycle_hooks` | OnEnable, OnDisable, OnPolicyDeny | PRD-1 section 7 consumer table + M2-03/D7 |
| `session.device-action` | `tombstone_extension_id` | 14 | PRD-2 appendix C |
| `session.device-action` | `protocol_variants` | HostMsg::DeviceAction, SessionMode::DeviceAction, DeviceAction::LockScreen, DeviceAction::Restart, DeviceAction::Shutdown, DeviceAction::PowerMenu | INVENTORY sections 3, 4, 7 |
| `session.device-action` | `session_modes` | DeviceAction | PRD-1 residual table |
| `session.device-action` | `role_code_paths` | host=[client/src-tauri/src/host/device_action.rs] | PRD-1 section 7 + INVENTORY section 2 |
| `session.host-mute` | `tombstone_extension_id` | 15 | PRD-2 appendix C |
| `session.host-mute` | `protocol_variants` | HostMsg::HostMute, ControllerMsg::HostMute | INVENTORY sections 3, 4, 7 |
| `session.host-mute` | `shared_fields` | device.auto_host_mute@1 | PRD-1 section 4 + INVENTORY section 6 |
| `session.host-mute` | `session_modes` | Desktop, Extension | PRD-1 residual table |
| `session.host-mute` | `role_code_paths` | host=[client/src-tauri/src/host/audio/mute.rs] | PRD-1 section 7 + INVENTORY section 2 |
| `session.direct` | `depends_on` | core.link:Host; core.link:Controller | PRD-1 appendix H |
| `session.direct` | `protocol` | ext=16 wire=1..1 floor=1 lanes=[] max_frame=0 queue=0 drop=Never subs=0 | PRD-2 appendix C/G |
| `session.direct` | `protocol_variants` | HostMsg::Direct, HostMsg::MediaPath, ControllerMsg::Direct | INVENTORY sections 3, 4, 7 |
| `session.direct` | `advertised_actions` | host=[direct,relay] controller=[direct,relay] | PRD-2 appendix I |
| `session.direct` | `session_modes` | Desktop, Terminal, Application, ViewOnly, Extension | PRD-1 residual table |
| `session.direct` | `role_code_paths` | host=[crates/rete-link/src/direct/]; controller=[crates/rete-link/src/direct/] | PRD-1 section 7 + INVENTORY section 2 |
| `session.direct` | `policy_tags` | network | PRD-3 section 9 reverse map |
| `console.web` | `depends_on` | core.controller:Controller | PRD-1 appendix H |
| `console.web` | `tombstone_extension_id` | 17 | PRD-2 appendix C |
| `console.web` | `role_code_paths` | local=[client/src-tauri/src/console.rs,client/src/components/WebUnsupported.tsx,client/src/lib/backend/web.ts,crates/rete-link/src/console.rs] | PRD-1 section 7 + INVENTORY section 2 |
| `console.tv` | `depends_on` | core.controller:Controller | PRD-1 appendix H |
| `console.tv` | `tombstone_extension_id` | 18 | PRD-2 appendix C |
| `console.tv` | `role_code_paths` | local=[android/app/src/main/java/app/rete/android/ui/tv/] | PRD-1 section 7 + INVENTORY section 2 |
| `devices.address-book` | `tombstone_extension_id` | 19 | PRD-2 appendix C |
| `devices.address-book` | `commands` | devices_load, devices_save | INVENTORY section 5 |
| `devices.address-book` | `config_keys` | device | INVENTORY section 6 |
| `devices.address-book` | `shared_fields` | device.server@1; device.code@1; device.alias@1; device.name@1; device.os@1; device.resume@1; device.host_key@1; device.last_used@1; device.quality@1; device.mouse@1; device.swap_ctrl_command@1; device.view_style@1 | PRD-1 section 4 + INVENTORY section 6 |
| `devices.address-book` | `role_code_paths` | local=[client/src-tauri/src/devices.rs,client/src/components/DeviceList.tsx,client/src/lib/devices.ts] | PRD-1 section 7 + INVENTORY section 2 |
| `devices.address-book` | `shared_data` | address-book | PRD-1 section 7 consumer table + M2-03 |
| `system.update` | `tombstone_extension_id` | 20 | PRD-2 appendix C |
| `system.update` | `commands` | update_status, update_check, update_install, update_open_page, update_set_channel, update_set_proxy, update_set_auto_check | INVENTORY section 5 |
| `system.update` | `config_keys` | check_updates, update_channel, update_proxy | INVENTORY section 6 |
| `system.update` | `role_code_paths` | local=[client/src-tauri/src/update/] | PRD-1 section 7 + INVENTORY section 2 |
| `system.update` | `settings_schema` | check_updates:Bool; update_channel:Enum([stable,prerelease]); update_proxy:String(max_bytes=256) | PRD-1 settings schema + config.rs |
| `system.tray` | `role_code_paths` | local=[client/src-tauri/src/tray.rs] | PRD-1 section 7 + INVENTORY section 2 |
| `system.autostart` | `permissions` | Autostart@Local[Windows,Macos] | PRD-1 Permission table |
| `system.autostart` | `config_keys` | autostart | INVENTORY section 6 |
| `system.autostart` | `actions` | SetAutostart, RefreshAutostart | INVENTORY section 5 |
| `system.autostart` | `role_code_paths` | local=[client/src-tauri/src/login_item.rs] | PRD-1 section 7 + INVENTORY section 2 |
| `system.autostart` | `settings_schema` | autostart:Bool | PRD-1 settings schema + config.rs |
| `system.wallpaper` | `commands` | wallpaper_load, wallpaper_save | INVENTORY section 5 |
| `system.wallpaper` | `role_code_paths` | local=[client/src-tauri/src/wallpaper.rs,client/src/components/Wallpaper.tsx,client/src/lib/wallpaper.ts] | PRD-1 section 7 + INVENTORY section 2 |
| `system.popout` | `commands` | popout_set_fullscreen, popout_fullscreen, popout_focus, popout_close, popout_app | INVENTORY section 5 |
| `system.popout` | `role_code_paths` | local=[client/src-tauri/src/popout.rs,client/src/components/PopoutView.tsx,client/src/lib/popout.ts] | PRD-1 section 7 + INVENTORY section 2 |
| `system.awdl` | `config_keys` | pause_awdl | INVENTORY section 6 |
| `system.awdl` | `actions` | SetPauseAwdl, RepairAwdl | INVENTORY section 5 |
| `system.awdl` | `notice_kinds` | Awdl | INVENTORY section 7 |
| `system.awdl` | `role_code_paths` | host=[client/src-tauri/src/awdl/] | PRD-1 section 7 + INVENTORY section 2 |
| `system.awdl` | `settings_schema` | pause_awdl:Bool | PRD-1 settings schema + config.rs |
| `system.power` | `config_keys` | prevent_sleep | INVENTORY section 6 |
| `system.power` | `actions` | SetPreventSleep | INVENTORY section 5 |
| `system.power` | `role_code_paths` | host=[client/src-tauri/src/host/power.rs] | PRD-1 section 7 + INVENTORY section 2 |
| `system.power` | `settings_schema` | prevent_sleep:Bool | PRD-1 settings schema + config.rs |
| `system.power` | `lifecycle_hooks` | OnEnable, OnDisable | PRD-1 section 7 consumer table + M2-03/D7 |
| `host.winsvc` | `actions` | StartService | INVENTORY section 5 |
| `host.winsvc` | `notice_kinds` | WindowsToGo | INVENTORY section 7 |
| `host.winsvc` | `role_code_paths` | host=[client/src-tauri/src/winsvc/] | PRD-1 section 7 + INVENTORY section 2 |
| `system.maintenance` | `actions` | Uninstall | INVENTORY section 5 |
| `system.maintenance` | `role_code_paths` | local=[client/src-tauri/src/ephemeral.rs,client/src-tauri/src/sysinfo.rs,client/src-tauri/src/uninstall.rs] | PRD-1 section 7 + INVENTORY section 2 |
| `platform.capture-backends` | `config_keys` | wayland_mode | INVENTORY section 6 |
| `platform.capture-backends` | `actions` | SetWaylandMode | INVENTORY section 5 |
| `platform.capture-backends` | `notice_kinds` | Wayland | INVENTORY section 7 |
| `platform.capture-backends` | `role_code_paths` | host=[client/src-tauri/src/config/wayland.rs,client/src-tauri/src/host/capture/sck.rs,client/src-tauri/src/host/capture/wayland.rs,client/src-tauri/src/host/capture/wlr.rs,client/src-tauri/src/host/capture/x11.rs,client/src-tauri/src/host/macos.rs,client/src-tauri/src/host/sck.rs,client/src-tauri/src/host/wayland.rs,client/src-tauri/src/host/wayland/,client/src-tauri/src/host/x11.rs] | PRD-1 section 7 + INVENTORY section 2 |
| `platform.capture-backends` | `settings_schema` | wayland_mode:Enum([portal,remember,wlr]) | PRD-1 settings schema + config.rs |
| `server.relay` | `permissions` | NetworkListen@Relay[Server] | PRD-1 Permission table |
| `server.relay` | `role_code_paths` | relay=[server/src/,server/src/broker/] | PRD-1 section 7 + INVENTORY section 2 |
| `server.codes` | `role_code_paths` | relay=[server/src/broker/tokens.rs,server/src/codes.rs] | PRD-1 section 7 + INVENTORY section 2 |
| `server.limits` | `role_code_paths` | relay=[server/src/broker/,server/src/broker/limits.rs] | PRD-1 section 7 + INVENTORY section 2 |
| `server.web-console` | `depends_on` | console.web:Local | PRD-1 appendix H |
| `server.web-console` | `role_code_paths` | server=[web/src/] | PRD-1 section 7 + INVENTORY section 2 |
| `account.fleet` | `tombstone_extension_id` | 1000 | PRD-2 appendix C |
| `policy.org` | `tombstone_extension_id` | 1001 | PRD-2 appendix C |
| `audit.collect` | `tombstone_extension_id` | 1002 | PRD-2 appendix C |
| `files.manager` | `permissions` | FileAccess@Host[Windows,Macos,Linux,Ios]; FileAccess@Controller[Windows,Macos,Linux,Ios,Web]; FileAccess@Agent[Windows,Macos,Linux] | PRD-1 Permission table |
| `files.manager` | `protocol` | ext=1003 wire=1..1 floor=1 lanes=[Control,Bulk] max_frame=2097152 queue=8388608 drop=Never subs=4 | PRD-2 appendix C/G |
| `files.manager` | `protocol_variants` | SessionMode::ModuleStandalone | INVENTORY sections 3, 4, 7 |
| `files.manager` | `advertised_actions` | host=[list,transfer,delete] controller=[,,] | PRD-2 appendix I |
| `files.manager` | `read_only_semantics` | DownloadOnly | PRD-1 section 6 |
| `files.manager` | `session_modes` | Desktop, ModuleStandalone | PRD-1 residual table |
| `files.manager` | `policy_tags` | file-transfer | PRD-3 section 9 reverse map |
| `automation.cli` | `tombstone_extension_id` | 1004 | PRD-2 appendix C |
| `automation.cli` | `policy_tags` | shell | PRD-3 section 9 reverse map |
| `automation.mcp` | `tombstone_extension_id` | 1005 | PRD-2 appendix C |
| `automation.mcp` | `policy_tags` | shell | PRD-3 section 9 reverse map |
| `net.port-forward` | `protocol` | ext=1006 wire=1..1 floor=1 lanes=[Control,Bulk] max_frame=2097152 queue=4194304 drop=Never subs=16 | PRD-2 appendix C/G |
| `net.port-forward` | `protocol_variants` | SessionMode::ModuleStandalone | INVENTORY sections 3, 4, 7 |
| `net.port-forward` | `advertised_actions` | host=[open,close] controller=[,] | PRD-2 appendix I |
| `net.port-forward` | `session_modes` | Desktop, ModuleStandalone | PRD-1 residual table |
| `net.port-forward` | `policy_tags` | network | PRD-3 section 9 reverse map |
| `session.recording` | `protocol` | ext=1007 wire=1..1 floor=1 lanes=[Control,Bulk] max_frame=2097152 queue=8388608 drop=Never subs=2 | PRD-2 appendix C/G |
| `session.recording` | `advertised_actions` | host=[start,stop] controller=[start,stop] | PRD-2 appendix I |
| `session.recording` | `policy_tags` | capture | PRD-3 section 9 reverse map |
| `ops.wall` | `protocol` | ext=1008 wire=1..1 floor=1 lanes=[Control] max_frame=65536 queue=262144 drop=Never subs=1 | PRD-2 appendix C/G |
| `ops.wall` | `advertised_actions` | host=[,] controller=[view,control] | PRD-2 appendix I |
| `ops.power` | `protocol` | ext=1009 wire=1..1 floor=1 lanes=[Control] max_frame=65536 queue=65536 drop=Never subs=1 | PRD-2 appendix C/G |
| `ops.power` | `advertised_actions` | host=[restart,shutdown,sleep] controller=[,,] | PRD-2 appendix I |
| `relay.managed` | `tombstone_extension_id` | 1010 | PRD-2 appendix C |
| `agent.headless` | `tombstone_extension_id` | 1011 | PRD-2 appendix C |
| `ui.branding` | `entitlement` | ui.branding | PRD-1 residual + PRD-3 section 10 |
| `ui.branding` | `lifecycle_hooks` | OnEntitlementExpire | PRD-1 section 7 consumer table + M2-03/D7 |

## extension_id 부록 C 대조 (배정 32 + 합성 3 + 배정 없음 29)

`protocol.extension_id`는 광고 18종, `tombstone_extension_id`는 tombstone 14종에만 값이 있다. 합계 32종이 부록 C 배정 행과 일치한다. `ui.branding`을 포함한 29종은 둘 다 null이다. 합성 3종은 테스트 빌드 전용으로 카탈로그 시드 61종에 포함하지 않고, generator가 부록 C·G의 60000..60002 행과 `coalesce_key` 규칙을 대조한다.

| 구분 | 수 | 모듈 |
|---|---|---|
| 광고 대상 (`protocol.extension_id`) | 18 | `media.audio`=1, `media.mic`=2, `media.camera`=3, `input.gamepad`=4, `display.virtual`=5, `display.privacy`=6, `display.extension`=7, `app.remote`=8, `session.annotation`=9, `clipboard.text-image`=10, `clipboard.files`=11, `terminal`=12, `session.direct`=16, `files.manager`=1003, `net.port-forward`=1006, `session.recording`=1007, `ops.wall`=1008, `ops.power`=1009 |
| tombstone (`tombstone_extension_id`) | 14 | `session.view-only`=13, `session.device-action`=14, `session.host-mute`=15, `console.web`=17, `console.tv`=18, `devices.address-book`=19, `system.update`=20, `account.fleet`=1000, `policy.org`=1001, `audit.collect`=1002, `automation.cli`=1004, `automation.mcp`=1005, `relay.managed`=1010, `agent.headless`=1011 |
| 합성 테스트 전용 (시드 제외) | 3 | 60000 Never, 60001 DropOldest, 60002 CoalesceLatest (`synthetic-coalesce`) |
| 배정 없음 (둘 다 null) | 29 | `core.proto`, `core.link`, `core.host`, `core.controller`, `core.identity`, `core.input`, `core.capture-encode`, `core.ui-shell`, `usb.dock`, `codec.riv`, `media.opus`, `display.topology`, `clipboard.backend`, `session.diagnostics`, `media.metal-decode`, `system.tray`, `system.autostart`, `system.wallpaper`, `system.popout`, `system.awdl`, `system.power`, `host.winsvc`, `system.maintenance`, `platform.capture-backends`, `server.relay`, `server.codes`, `server.limits`, `server.web-console`, `ui.branding` |

## 카탈로그 상품 표 (시드 entitlement에서 생성, PRD-3 10장 대조)

| 상품 grant | 모듈 | 유료/무료 | 시드 수 |
|---|---|---|---|
| `ui.branding` | `ui.branding` | 유료 (4층 검사 대상) | 1 |
| 없음 (None) | 기능 모듈 60종 | 무료 (4층 항상 통과) | 60 |

PRD-3 10장은 기능 모듈 60종 전부 무료와 `ui.branding` 하나만 4층 검사 대상으로 동결한다. 시드의 `entitlement`는 `ui.branding`에만 `ui.branding` grant 값을 갖고 나머지 60종은 None이며, 생성기와 Rust 테스트가 이 1/60 분할을 대조한다.
