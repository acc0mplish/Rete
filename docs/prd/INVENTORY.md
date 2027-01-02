# INVENTORY: 모듈 인벤토리 전수 대조

`gen_inventory.py`가 만든 파일이다. 직접 고치지 말고 생성기의 소유 선언을 고친 뒤 다시 생성한다.
원본 `INVENTORY.md`(기준 코드 rete@b853424)는 유실됐다. 이 문서는 2026-12-23에 현 저장소 코드에서 새로 만든 것이며 원본의 복원본이 아니다.
식별자 집합은 코드에서 추출했고, 소유 모듈 배정은 PRD-1을 기준으로 새로 판단한 값이라 검토가 필요하다.
completeness 주장은 데스크톱+프로토콜 범위로 한정한다. Android·iOS 네이티브 코드와 `crates/rete-mobile`은 대조하지 않는다.

## 1. 분모 요약

| 원본군 | 수 | 최대 번호 | 다음 빈 번호 |
|---|---|---|---|
| HostMsg | 32 | 34 | 35 |
| ControllerMsg | 28 | 30 | 31 |
| FileMsg | 8 | 7 | 8 |
| ControllerDatagram | 5 | 4 | 5 |
| HostDatagram | 2 | 1 | 2 |
| DeviceAction | 4 | 3 | 4 |
| Refusal | 6 | 5 | 6 |
| Notice | 9 | 8 | 9 |
| ControllerIntro 필드 | 12 | — | — |
| HostVerdict 필드 | 4 | — | — |
| SessionMode | 7 | — | — |
| Tauri 커맨드 | 47 | — | — |
| config 키 | 25 | — | — |
| config 섹션 | 7 | — | — |
| Action | 24 | — | — |
| 주소록 필드 | 16 | — | — |
| 소스 파일 (테스트 제외) | 1248 | — | — |

세션 variant 합계는 60종, 데이터그램 합계는 7종이다. `SIGNAL_VERSION`=10, `SESSION_VERSION`=1.

## 2. 모듈과 현재 위치

기존 모듈 48종이다. 디렉터리 규칙은 더 긴 경로 규칙이 가져간 파일을 뺀 나머지를 뜻한다.

| 모듈 | kind | 현재 위치 |
|---|---|---|
| `core.proto` | Core | `crates/rete-proto/src/*.rs`, `crates/rete-proto/src/files.rs`, `crates/rete-proto/src/terminal.rs` |
| `core.link` | Core | `crates/rete-link/src/` |
| `core.host` | Core | `client/src-tauri/src/desktop_build.rs`, `client/src-tauri/src/feature_status.rs`, `client/src-tauri/src/feature_status/stream.rs`, `client/src-tauri/src/host/`, `client/src-tauri/src/host/gate.rs`, `client/src-tauri/src/lib.rs`, `client/src-tauri/src/main.rs`, `client/src-tauri/src/status.rs`, `client/src-tauri/src/status/lock_on_end.rs`, `client/src-tauri/src/windows_readiness.rs`, `client/src/modules/agent-entry.ts`, `client/src/modules/entries/terminal-agent.tsx`, `crates/rete-link/src/host/` |
| `core.controller` | Core | `client/src/lib/`, `crates/rete-link/src/controller/` |
| `core.identity` | Core | `client/src-tauri/src/config.rs`, `client/src-tauri/src/config/`, `client/src-tauri/src/host/gate.rs`, `crates/rete-link/src/host/pairing.rs` |
| `core.input` | Core | `client/src-tauri/src/host/input/` |
| `core.capture-encode` | Core | `client/src-tauri/src/host/capture/`, `client/src-tauri/src/host/encoder/`, `client/src-tauri/src/host/pace.rs`, `client/src-tauri/src/host/pipeline.rs` |
| `core.ui-shell` | Core | `client/src-tauri/src/`, `client/src-tauri/src/console.rs`, `client/src-tauri/src/desktop_build.rs`, `client/src-tauri/src/feature_status.rs`, `client/src-tauri/src/feature_status/stream.rs`, `client/src-tauri/src/lib.rs`, `client/src-tauri/src/main.rs`, `client/src-tauri/src/status.rs`, `client/src-tauri/src/status/lock_on_end.rs`, `client/src-tauri/src/windows_readiness.rs`, `client/src/` |
| `usb.dock` | Shared | `client/src-tauri/src/host/dock.rs` |
| `codec.riv` | Shared | `client/src-tauri/src/host/encoder/riv.rs`, `client/src-tauri/src/host/encoder/riv/`, `client/src/lib/riv-module.ts`, `client/src/lib/riv.ts`, `crates/rete-link/src/console.rs` |
| `media.opus` | Shared | `client/src/lib/opus.ts` |
| `display.topology` | Shared | `client/src-tauri/src/host/virtual_display/topology.rs`, `client/src-tauri/src/host/virtual_display/topology/dpi.rs` |
| `clipboard.backend` | Shared | `client/src-tauri/src/clipboard.rs` |
| `session.diagnostics` | Shared | 전용 파일 없음 (식별자만 소유) |
| `media.metal-decode` | Shared | `client/src-tauri/src/metal/` |
| `media.audio` | Optional | `client/src-tauri/src/host/audio/`, `client/src/lib/audio-decoder.ts`, `client/src/lib/audio-worklet.ts`, `client/src/lib/audio.ts`, `crates/rete-link/src/audio.rs` |
| `media.mic` | Optional | `client/src-tauri/src/host/mic/`, `client/src/lib/mic-encoder.ts`, `client/src/lib/mic-worklet.ts`, `client/src/lib/mic.ts` |
| `media.camera` | Optional | `client/src-tauri/src/host/camera.rs`, `client/src/lib/camera.ts`, `client/src/lib/usb-video.ts`, `crates/rete-link/src/camera.rs` |
| `input.gamepad` | Optional | `client/src-tauri/src/host/gamepad.rs`, `client/src/lib/gamepad.ts` |
| `display.virtual` | Optional | `client/src-tauri/src/host/virtual_display/controls.rs`, `client/src-tauri/src/host/virtual_display/device.rs`, `client/src-tauri/src/host/virtual_display/gpu.rs`, `client/src-tauri/src/host/virtual_display/layout.rs`, `client/src-tauri/src/host/virtual_display/mac.m`, `client/src-tauri/src/host/virtual_display/mac.rs`, `client/src-tauri/src/host/virtual_display/mac/lid.rs`, `client/src-tauri/src/host/virtual_display/manager.rs`, `client/src-tauri/src/host/virtual_display/mod.rs`, `client/src-tauri/src/host/virtual_display/plan.rs`, `client/src/components/VirtualDisplayPanel.tsx` |
| `display.privacy` | Optional | `client/src-tauri/src/host/virtual_display/block.rs`, `client/src-tauri/src/host/virtual_display/curtain.m`, `client/src-tauri/src/host/virtual_display/curtain.rs`, `client/src-tauri/src/host/virtual_display/saver.rs`, `client/src-tauri/src/host/virtual_display/saver/cover.rs`, `client/src-tauri/src/host/virtual_display/settings.rs` |
| `display.extension` | Optional | `client/src/components/ExtensionPositionPicker.tsx` |
| `app.remote` | Optional | `client/src-tauri/src/host/application.rs`, `client/src-tauri/src/host/capture/`, `client/src/components/ApplicationPanel.tsx`, `client/src/lib/application-window.ts` |
| `session.annotation` | Optional | `client/src-tauri/src/host/annotation/`, `client/src/components/Annotation.tsx`, `client/src/lib/annotation.ts` |
| `clipboard.text-image` | Optional | `client/src-tauri/src/clipboard/` |
| `clipboard.files` | Optional | `client/src-tauri/src/clipfiles/`, `client/src/lib/files.ts`, `crates/rete-link/src/files/`, `crates/rete-proto/src/files.rs` |
| `terminal` | Optional | `client/src-tauri/src/host/terminal/`, `client/src/components/LocalTerminals.tsx`, `client/src/components/TerminalView.tsx`, `client/src/lib/term-text.ts`, `client/src/lib/terminal.ts`, `crates/rete-link/src/host/terminal.rs`, `crates/rete-proto/src/terminal.rs` |
| `session.view-only` | Optional | 전용 파일 없음 (식별자만 소유) |
| `session.device-action` | Optional | `client/src-tauri/src/host/device_action.rs` |
| `session.host-mute` | Optional | `client/src-tauri/src/host/audio/mute.rs` |
| `session.direct` | Optional | `crates/rete-link/src/direct/` |
| `console.web` | Optional | `client/src-tauri/src/console.rs`, `client/src/components/WebUnsupported.tsx`, `client/src/lib/backend/web.ts`, `crates/rete-link/src/console.rs` |
| `console.tv` | Optional | `android/app/src/main/java/app/rete/android/ui/tv/` |
| `devices.address-book` | Optional | `client/src-tauri/src/devices.rs`, `client/src/components/DeviceList.tsx`, `client/src/lib/devices.ts` |
| `system.update` | Optional | `client/src-tauri/src/update/` |
| `system.tray` | Platform | `client/src-tauri/src/tray.rs` |
| `system.autostart` | Platform | `client/src-tauri/src/login_item.rs` |
| `system.wallpaper` | Platform | `client/src-tauri/src/wallpaper.rs`, `client/src/components/Wallpaper.tsx`, `client/src/lib/wallpaper.ts` |
| `system.popout` | Platform | `client/src-tauri/src/popout.rs`, `client/src/components/PopoutView.tsx`, `client/src/lib/popout.ts` |
| `system.awdl` | Platform | `client/src-tauri/src/awdl/` |
| `system.power` | Platform | `client/src-tauri/src/host/power.rs` |
| `host.winsvc` | Platform | `client/src-tauri/src/winsvc/` |
| `system.maintenance` | Platform | `client/src-tauri/src/ephemeral.rs`, `client/src-tauri/src/sysinfo.rs`, `client/src-tauri/src/uninstall.rs` |
| `platform.capture-backends` | Platform | `client/src-tauri/src/config/wayland.rs`, `client/src-tauri/src/host/capture/sck.rs`, `client/src-tauri/src/host/capture/wayland.rs`, `client/src-tauri/src/host/capture/wlr.rs`, `client/src-tauri/src/host/capture/x11.rs`, `client/src-tauri/src/host/macos.rs`, `client/src-tauri/src/host/sck.rs`, `client/src-tauri/src/host/wayland.rs`, `client/src-tauri/src/host/wayland/`, `client/src-tauri/src/host/x11.rs` |
| `server.relay` | Server | `server/src/`, `server/src/broker/` |
| `server.codes` | Server | `server/src/broker/tokens.rs`, `server/src/codes.rs` |
| `server.limits` | Server | `server/src/broker/`, `server/src/broker/limits.rs` |
| `server.web-console` | Server | `web/src/` |

여러 모듈이 함께 쓰는 경로는 15건이다: `crates/rete-proto/src/files.rs`, `crates/rete-proto/src/terminal.rs`, `crates/rete-link/src/console.rs`, `client/src-tauri/src/lib.rs`, `client/src-tauri/src/main.rs`, `client/src-tauri/src/status.rs`, `client/src-tauri/src/desktop_build.rs`, `client/src-tauri/src/feature_status.rs`, `client/src-tauri/src/feature_status/stream.rs`, `client/src-tauri/src/windows_readiness.rs`, `client/src-tauri/src/status/lock_on_end.rs`, `client/src-tauri/src/console.rs`, `client/src-tauri/src/host/capture/`, `client/src-tauri/src/host/gate.rs`, `server/src/broker/`.

## 3. 세션 메시지

### HostMsg — 32종

추출 원본: `crates/rete-proto/src/session.rs`

| 번호 | 식별자 | 소유 모듈 |
|---|---|---|
| 1 | `Hello` | `core.host` |
| 4 | `Displays` | `core.capture-encode` |
| 5 | `Notice` | `core.host` |
| 6 | `Encoder` | `core.capture-encode` |
| 7 | `Cursor` | `core.host` |
| 8 | `Clipboard` | `clipboard.text-image` |
| 9 | `Bye` | `core.host` |
| 10 | `CursorImage` | `core.host` |
| 11 | `Direct` | `session.direct` |
| 12 | `Mic` | `media.mic` |
| 13 | `Files` | `clipboard.files` |
| 14 | `Privacy` | `display.privacy` |
| 15 | `Gamepad` | `input.gamepad` |
| 16 | `Rumble` | `input.gamepad` |
| 17 | `Terminal` | `terminal` |
| 18 | `Extension` | `display.extension` |
| 19 | `Applications` | `app.remote` |
| 20 | `MediaPath` | `session.direct` |
| 21 | `DeviceAction` | `session.device-action` |
| 22 | `HostMute` | `session.host-mute` |
| 23 | `VirtualDisplay` | `display.virtual` |
| 24 | `PathReport` | `session.diagnostics` |
| 25 | `ViewOnly` | `session.view-only` |
| 26 | `Camera` | `media.camera` |
| 27 | `Annotation` | `session.annotation` |
| 28 | `VirtualLayout` | `display.virtual` |
| 29 | `ModuleControl` | `core.proto` |
| 30 | `ModuleBulk` | `core.proto` |
| 31 | `CapabilityUpdate` | `core.proto` |
| 32 | `ApprovalNotice` | `core.proto` |
| 33 | `ModuleRefusal` | `core.proto` |
| 34 | `ApprovalCancel` | `core.proto` |

### ControllerMsg — 28종

추출 원본: `crates/rete-proto/src/session.rs`

| 번호 | 식별자 | 소유 모듈 |
|---|---|---|
| 1 | `Input` | `core.input` |
| 3 | `Settings` | `core.controller` |
| 4 | `RequestKeyframe` | `core.controller` |
| 5 | `SelectDisplay` | `core.controller` |
| 7 | `Clipboard` | `clipboard.text-image` |
| 8 | `Audio` | `media.audio` |
| 9 | `Direct` | `session.direct` |
| 10 | `Mic` | `media.mic` |
| 11 | `View` | `core.controller` |
| 12 | `Files` | `clipboard.files` |
| 13 | `Privacy` | `display.privacy` |
| 14 | `Terminal` | `terminal` |
| 15 | `Extend` | `display.extension` |
| 16 | `Application` | `app.remote` |
| 17 | `HostMute` | `session.host-mute` |
| 18 | `OrientExtension` | `display.extension` |
| 19 | `VirtualDisplay` | `display.virtual` |
| 20 | `ViewOnly` | `session.view-only` |
| 21 | `Camera` | `media.camera` |
| 22 | `Annotate` | `session.annotation` |
| 23 | `PositionExtension` | `display.extension` |
| 24 | `VirtualLayout` | `display.virtual` |
| 25 | `ModuleControl` | `core.proto` |
| 26 | `ModuleBulk` | `core.proto` |
| 27 | `CapabilityUpdate` | `core.proto` |
| 28 | `ApprovalCancel` | `core.proto` |
| 29 | `ApprovalNotice` | `core.proto` |
| 30 | `ModuleRefusal` | `core.proto` |

## 4. 파일 메시지와 데이터그램

### FileMsg — 8종

추출 원본: `crates/rete-proto/src/files.rs`

| 번호 | 식별자 | 소유 모듈 |
|---|---|---|
| 0 | `Offer` | `clipboard.files` |
| 1 | `Ready` | `clipboard.files` |
| 2 | `List` | `clipboard.files` |
| 3 | `Listing` | `clipboard.files` |
| 4 | `Fetch` | `clipboard.files` |
| 5 | `Credit` | `clipboard.files` |
| 6 | `Cancel` | `clipboard.files` |
| 7 | `Failed` | `clipboard.files` |

### ControllerDatagram — 5종

추출 원본: `crates/rete-proto/src/session.rs`

| 번호 | 식별자 | 소유 모듈 |
|---|---|---|
| 0 | `Ping` | `core.link` |
| 1 | `Ack` | `core.link` |
| 2 | `Echo` | `core.link` |
| 3 | `Lost` | `core.link` |
| 4 | `Report` | `core.link` |

### HostDatagram — 2종

추출 원본: `crates/rete-proto/src/session.rs`

| 번호 | 식별자 | 소유 모듈 |
|---|---|---|
| 0 | `Pong` | `core.link` |
| 1 | `Probe` | `core.link` |

## 5. Tauri 커맨드와 Action

### Tauri 커맨드 — 47종

추출 원본: `client/src-tauri/src/lib.rs`

| 번호 | 식별자 | 소유 모듈 |
|---|---|---|
| — | `verify_app_owner` | `core.ui-shell` |
| — | `console_url` | `core.ui-shell` |
| — | `session_ocr_config` | `core.ui-shell` |
| — | `session_ocr_run` | `core.ui-shell` |
| — | `session_print_pdf` | `core.ui-shell` |
| — | `tailscale_peers` | `core.ui-shell` |
| — | `tailscale_login` | `core.ui-shell` |
| — | `tailscale_accounts` | `core.ui-shell` |
| — | `tailscale_switch_account` | `core.ui-shell` |
| — | `tailscale_add_account` | `core.ui-shell` |
| — | `set_language` | `core.ui-shell` |
| — | `set_theme` | `core.ui-shell` |
| — | `wallpaper_load` | `system.wallpaper` |
| — | `wallpaper_save` | `system.wallpaper` |
| — | `set_play_remote_sound` | `media.audio` |
| — | `host_state` | `core.ui-shell` |
| — | `host_m1_receive_policy_bundle` | `core.host` |
| — | `host_m1_apply_approval_outcome` | `core.host` |
| — | `host_m1_consume_grant` | `core.host` |
| — | `host_m1_release_grant` | `core.host` |
| — | `host_m1_expire_grants` | `core.host` |
| — | `read_terminal` | `terminal` |
| — | `session_chat` | `core.host` |
| — | `virtual_display_gpus` | `display.virtual` |
| — | `app_action` | `core.ui-shell` |
| — | `clipboard_text` | `clipboard.text-image` |
| — | `set_fullscreen` | `core.ui-shell` |
| — | `window_fullscreen` | `core.ui-shell` |
| — | `warp_pointer` | `core.ui-shell` |
| — | `popout_set_fullscreen` | `system.popout` |
| — | `popout_fullscreen` | `system.popout` |
| — | `popout_focus` | `system.popout` |
| — | `popout_close` | `system.popout` |
| — | `popout_app` | `system.popout` |
| — | `devices_load` | `devices.address-book` |
| — | `devices_save` | `devices.address-book` |
| — | `vault_settings` | `core.identity` |
| — | `server_config` | `core.ui-shell` |
| — | `set_server_config` | `core.ui-shell` |
| — | `set_relays` | `core.ui-shell` |
| — | `update_status` | `system.update` |
| — | `update_check` | `system.update` |
| — | `update_install` | `system.update` |
| — | `update_open_page` | `system.update` |
| — | `update_set_channel` | `system.update` |
| — | `update_set_proxy` | `system.update` |
| — | `update_set_auto_check` | `system.update` |

### Action — 24종

추출 원본: `client/src-tauri/src/lib.rs`

| 번호 | 식별자 | 소유 모듈 |
|---|---|---|
| — | `PrepareOtpAccess` | `core.ui-shell` |
| — | `DropOtpAccess` | `core.ui-shell` |
| — | `OpenOtpPanel` | `core.ui-shell` |
| — | `KickAll` | `core.host` |
| — | `NewCode` | `core.identity` |
| — | `NewPairing` | `core.identity` |
| — | `ForgetPaired` | `core.identity` |
| — | `SetLockOnEnd` | `core.host` |
| — | `SetViewOnly` | `session.view-only` |
| — | `SetRemoteTerminal` | `terminal` |
| — | `SetWaylandMode` | `platform.capture-backends` |
| — | `EndTerminal` | `terminal` |
| — | `SetUsbKeyboardMouse` | `usb.dock` |
| — | `SetVirtualDisplayGpu` | `display.virtual` |
| — | `SetPrivacySettings` | `display.privacy` |
| — | `SetPreventSleep` | `system.power` |
| — | `SetAutostart` | `system.autostart` |
| — | `RefreshAutostart` | `system.autostart` |
| — | `StartService` | `host.winsvc` |
| — | `SetPauseAwdl` | `system.awdl` |
| — | `RepairAwdl` | `system.awdl` |
| — | `OpenPermission` | `core.ui-shell` |
| — | `Uninstall` | `system.maintenance` |
| — | `Quit` | `core.ui-shell` |

## 6. 설정과 주소록

### config 키와 섹션 — 32종

추출 원본: `client/src-tauri/src/config.rs`

| 번호 | 식별자 | 소유 모듈 |
|---|---|---|
| — | `autostart` | `system.autostart` |
| — | `check_updates` | `system.update` |
| — | `host_view_only` | `session.view-only` |
| — | `hw_encoder` | `core.capture-encode` |
| — | `language` | `core.ui-shell` |
| — | `lock_on_end` | `core.host` |
| — | `pause_awdl` | `system.awdl` |
| — | `play_remote_sound` | `media.audio` |
| — | `prevent_sleep` | `system.power` |
| — | `privacy_mode` | `display.privacy` |
| — | `privacy_on_start` | `display.privacy` |
| — | `privacy_saver` | `display.privacy` |
| — | `privacy_saver_usb` | `display.privacy` |
| — | `remote_terminal` | `terminal` |
| — | `server` | `core.link` |
| — | `server_fp` | `core.link` |
| — | `software_cursor` | `core.controller` |
| — | `terminal_shell` | `terminal` |
| — | `theme` | `core.ui-shell` |
| — | `update_channel` | `system.update` |
| — | `update_proxy` | `system.update` |
| — | `usb_keyboard_mouse` | `usb.dock` |
| — | `vaapi_device` | `core.capture-encode` |
| — | `virtual_display_gpu` | `display.virtual` |
| — | `wayland_mode` | `platform.capture-backends` |
| — | `code` | `core.identity` |
| — | `controller` | `core.identity` |
| — | `device` | `devices.address-book` |
| — | `host` | `core.identity` |
| — | `paired` | `core.identity` |
| — | `relay` | `core.link` |
| — | `server_trust` | `core.link` |

섹션: `code`, `controller`, `device`, `host`, `paired`, `relay`, `server_trust`.

### 주소록 필드 — 16종

추출 원본: `client/src-tauri/src/devices.rs`

| 번호 | 식별자 | 소유 모듈 |
|---|---|---|
| — | `server` | `devices.address-book` |
| — | `code` | `devices.address-book` |
| — | `alias` | `devices.address-book` |
| — | `name` | `devices.address-book` |
| — | `os` | `devices.address-book` |
| — | `resume` | `devices.address-book` |
| — | `host_key` | `devices.address-book` |
| — | `last_used` | `devices.address-book` |
| — | `quality` | `core.controller` |
| — | `mouse` | `core.controller` |
| — | `swap_ctrl_command` | `core.controller` |
| — | `auto_privacy` | `display.privacy` |
| — | `auto_host_mute` | `session.host-mute` |
| — | `view_style` | `core.controller` |
| — | `virtual_display` | `display.virtual` |
| — | `virtual_layout` | `display.virtual` |

## 7. 핸드셰이크와 알림

### SessionMode — 7종

추출 원본: `crates/rete-proto/src/handshake.rs`

| 번호 | 식별자 | 소유 모듈 |
|---|---|---|
| — | `Desktop` | `core.proto` |
| — | `Terminal` | `terminal` |
| — | `Application` | `app.remote` |
| — | `ViewOnly` | `session.view-only` |
| — | `Extension` | `display.extension` |
| — | `DeviceAction` | `session.device-action` |
| — | `ModuleStandalone` | `files.manager`, `net.port-forward` |

### DeviceAction — 4종

추출 원본: `crates/rete-proto/src/handshake.rs`

| 번호 | 식별자 | 소유 모듈 |
|---|---|---|
| 0 | `LockScreen` | `session.device-action` |
| 1 | `Restart` | `session.device-action` |
| 2 | `Shutdown` | `session.device-action` |
| 3 | `PowerMenu` | `session.device-action` |

### Refusal — 6종

추출 원본: `crates/rete-proto/src/handshake.rs`

| 번호 | 식별자 | 소유 모듈 |
|---|---|---|
| 0 | `Incompatible` | `core.proto` |
| 1 | `PairingRequired` | `core.identity` |
| 2 | `TerminalUnavailable` | `terminal` |
| 3 | `ApplicationUnavailable` | `app.remote` |
| 4 | `ExtensionUnavailable` | `display.extension` |
| 5 | `ModuleStandaloneUnavailable` | `core.proto` |

### Notice — 9종

추출 원본: `crates/rete-proto/src/session.rs`

| 번호 | 식별자 | 소유 모듈 |
|---|---|---|
| 0 | `NoDisplays` | `core.capture-encode` |
| 1 | `Wayland` | `platform.capture-backends` |
| 2 | `CaptureFailed` | `core.capture-encode` |
| 3 | `CaptureRecovered` | `core.capture-encode` |
| 4 | `AudioFailed` | `media.audio` |
| 5 | `AudioRecovered` | `media.audio` |
| 6 | `MissingPermissions` | `core.host` |
| 7 | `Awdl` | `system.awdl` |
| 8 | `WindowsToGo` | `host.winsvc` |

## 8. 매니페스트 대조와 추출 원본 (M0-05)

코드에서 추출한 식별자 집합과 `crates/rete-module/seeds/manifests.json` 선언을 양방향 대조한다.

| 선언 필드 | 고유 식별자 | 선언 항목 | 중복 선언 |
|---|---|---|---|
| `protocol_variants` | 92 | 93 | 0 |
| `commands` | 47 | 47 | 0 |
| `config_keys` | 32 | 32 | 0 |
| `actions` | 24 | 24 | 0 |
| `notice_kinds` | 9 | 9 | 0 |
| `shared_fields` | 16 | 16 | 0 |
| `provisional_declarations` | 4 | 4 | 0 |

protocol_variants 공동 선언(ModuleStandalone)은 항목 수에 포함되고 고유 식별자 수에는 한 번만 센다.

추출 원본 (동결):

- `protocol_variants`: `crates/rete-proto/src/session.rs`의 `enum HostMsg`, `crates/rete-proto/src/session.rs`의 `enum ControllerMsg`, `crates/rete-proto/src/files.rs`의 `enum FileMsg`, `crates/rete-proto/src/session.rs`의 `enum ControllerDatagram`, `crates/rete-proto/src/session.rs`의 `enum HostDatagram`, `crates/rete-proto/src/handshake.rs`의 `enum SessionMode`, `crates/rete-proto/src/handshake.rs`의 `enum DeviceAction`, `crates/rete-proto/src/handshake.rs`의 `enum Refusal`
- `commands`: `client/src-tauri/src/lib.rs`의 `tauri::generate_handler![...]`
- `config_keys`: `client/src-tauri/src/config.rs`, `client/src-tauri/src/config/wayland.rs`, `client/src-tauri/src/config/relays.rs`
- `actions`: `client/src-tauri/src/lib.rs`의 `enum Action`
- `notice_kinds`: `crates/rete-proto/src/session.rs`의 `pub enum Notice`
- `shared_fields`: `client/src-tauri/src/devices.rs`의 `pub struct Device` 필드
- `ApprovalNotice`/`ApprovalCancel`/`ModuleRefusal` payload 타입: `crates/rete-proto/src/capability.rs` (M0-23 소유, `session.rs`가 재수출)
- deferred codec 소유: `ModuleControl`/`ModuleBulk` envelope header는 M0-15, `CapabilityUpdate`는 M0-13 소유다. M0-05는 opaque placeholder와 variant 번호·레인만 선언한다
- completeness 주장 범위: 데스크톱+프로토콜 범위 (Android/iOS 네이티브와 `crates/rete-mobile` 제외)

## 9. role_code_paths 실재 대조 (M0-06)

매니페스트 `role_code_paths` 합집합 130개와 INVENTORY 2절 정규화 경로 130개의 양방향 차집합은 0건이다.
exact 경로 129개는 git 추적 파일 기준으로 실재한다. glob·`...` 패턴 1개는 각각 1건 이상 매칭한다.
공유 허용 목록 항목은 15건이며 썩은 예외는 0건이다.
접두 겹침은 컨테이너 선언 12개에서 200쌍이고, 구체 선언을 뺀 잔여 파일 소유 실측은 1528개 파일이다(전체 피복 파일 1642개, 모두 git 추적 파일 기준).

| 잔여 소유 컨테이너 경로 | 소유 모듈 | 잔여 파일 수 | 예시 파일 |
|---|---|---|---|
| android/app/src/main/java/app/rete/android/ui/tv/ | console.tv | 2 | android/app/src/main/java/app/rete/android/ui/tv/TvActivity.kt |
| client/src-tauri/src/ | core.ui-shell | 100 | client/src-tauri/src/app_lock.m |
| client/src-tauri/src/awdl/ | system.awdl | 4 | client/src-tauri/src/awdl/helper.c |
| client/src-tauri/src/clipboard/ | clipboard.text-image | 5 | client/src-tauri/src/clipboard/image.rs |
| client/src-tauri/src/clipfiles/ | clipboard.files | 7 | client/src-tauri/src/clipfiles/linux.rs |
| client/src-tauri/src/config/ | core.identity | 8 | client/src-tauri/src/config/build_info.rs |
| client/src-tauri/src/host/ | core.host | 116 | client/src-tauri/src/host/application/delivery.rs |
| client/src-tauri/src/host/annotation/ | session.annotation | 5 | client/src-tauri/src/host/annotation/macos.m |
| client/src-tauri/src/host/audio/ | media.audio | 5 | client/src-tauri/src/host/audio/mod.rs |
| client/src-tauri/src/host/capture/ | app.remote, core.capture-encode | 11 | client/src-tauri/src/host/capture/dxgi.rs |
| client/src-tauri/src/host/encoder/ | core.capture-encode | 14 | client/src-tauri/src/host/encoder/av1.rs |
| client/src-tauri/src/host/encoder/riv/ | codec.riv | 1 | client/src-tauri/src/host/encoder/riv/gpu.rs |
| client/src-tauri/src/host/input/ | core.input | 25 | client/src-tauri/src/host/input/eis.rs |
| client/src-tauri/src/host/mic/ | media.mic | 10 | client/src-tauri/src/host/mic/mod.rs |
| client/src-tauri/src/host/terminal/ | terminal | 5 | client/src-tauri/src/host/terminal/conpty.rs |
| client/src-tauri/src/host/wayland/ | platform.capture-backends | 3 | client/src-tauri/src/host/wayland/portal_test.rs |
| client/src-tauri/src/metal/ | media.metal-decode | 5 | client/src-tauri/src/metal/mod.rs |
| client/src-tauri/src/update/ | system.update | 22 | client/src-tauri/src/update/brand.rs |
| client/src-tauri/src/winsvc/ | host.winsvc | 10 | client/src-tauri/src/winsvc/agent.rs |
| client/src/ | core.ui-shell | 738 | client/src/App.tsx |
| client/src/lib/ | core.controller | 254 | client/src/lib/ack.ts |
| crates/rete-link/src/ | core.link | 54 | crates/rete-link/src/clock.rs |
| crates/rete-link/src/controller/ | core.controller | 7 | crates/rete-link/src/controller/confirmation_tests.rs |
| crates/rete-link/src/direct/ | session.direct | 7 | crates/rete-link/src/direct/controller.rs |
| crates/rete-link/src/files/ | clipboard.files | 12 | crates/rete-link/src/files/fetch.rs |
| crates/rete-link/src/host/ | core.host | 19 | crates/rete-link/src/host/clock.rs |
| server/src/ | server.relay | 4 | server/src/db_migrate.rs |
| server/src/broker/ | server.limits, server.relay | 17 | server/src/broker/lock.rs |
| web/src/ | server.web-console | 58 | web/src/auth.rs |

seed freeze: passing this check enables the seed freeze declaration (role_code_paths tracked source file existence).
