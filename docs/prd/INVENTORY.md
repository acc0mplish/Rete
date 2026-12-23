# INVENTORY: 모듈 인벤토리 전수 대조

`gen_inventory.py`가 만든 파일이다. 직접 고치지 말고 생성기의 소유 선언을 고친 뒤 다시 생성한다.
원본 `INVENTORY.md`(기준 코드 airhand@b853424)는 유실됐다. 이 문서는 2026-12-23에 현 저장소 코드에서 새로 만든 것이며 원본의 복원본이 아니다.
식별자 집합은 코드에서 추출했고, 소유 모듈 배정은 PRD-1을 기준으로 새로 판단한 값이라 검토가 필요하다.
범위는 데스크톱·프로토콜·서버·웹 서버다. Android·iOS 네이티브 코드와 `crates/airhand-mobile`은 대조하지 않는다.

## 1. 분모 요약

| 원본군 | 수 | 최대 번호 | 다음 빈 번호 |
|---|---|---|---|
| HostMsg | 26 | 28 | 29 |
| ControllerMsg | 22 | 24 | 25 |
| FileMsg | 8 | 7 | 8 |
| ControllerDatagram | 5 | 4 | 5 |
| HostDatagram | 2 | 1 | 2 |
| DeviceAction | 4 | 3 | 4 |
| Refusal | 5 | 4 | 5 |
| Notice | 9 | 8 | 9 |
| ControllerIntro 필드 | 10 | 9 | 10 |
| HostVerdict 필드 | 2 | 1 | 2 |
| SessionMode | 6 | — | — |
| Tauri 커맨드 | 31 | — | — |
| config 키 | 25 | — | — |
| config 섹션 | 7 | — | — |
| Action | 21 | — | — |
| 주소록 필드 | 16 | — | — |
| 소스 파일 (테스트 제외) | 303 | — | — |

세션 variant 합계는 48종, 데이터그램 합계는 7종이다. `SIGNAL_VERSION`=10, `SESSION_VERSION`=1.

## 2. 모듈과 현재 위치

기존 모듈 48종이다. 디렉터리 규칙은 더 긴 경로 규칙이 가져간 파일을 뺀 나머지를 뜻한다.

| 모듈 | kind | 현재 위치 |
|---|---|---|
| `core.proto` | Core | `crates/airhand-proto/src/`, `crates/airhand-proto/src/files.rs`, `crates/airhand-proto/src/terminal.rs` |
| `core.link` | Core | `crates/airhand-link/src/` |
| `core.host` | Core | `client/src-tauri/src/host/`, `client/src-tauri/src/host/gate.rs`, `crates/airhand-link/src/host/` |
| `core.controller` | Core | `client/src/lib/`, `crates/airhand-link/src/controller/` |
| `core.identity` | Core | `client/src-tauri/src/config.rs`, `client/src-tauri/src/config/`, `client/src-tauri/src/host/gate.rs`, `crates/airhand-link/src/host/pairing.rs` |
| `core.input` | Core | `client/src-tauri/src/host/input/` |
| `core.capture-encode` | Core | `client/src-tauri/src/host/capture/`, `client/src-tauri/src/host/encoder/`, `client/src-tauri/src/host/pace.rs`, `client/src-tauri/src/host/pipeline.rs` |
| `core.ui-shell` | Core | `client/src-tauri/src/`, `client/src-tauri/src/console.rs`, `client/src/` |
| `usb.dock` | Shared | `client/src-tauri/src/host/dock.rs` |
| `codec.riv` | Shared | `client/src-tauri/src/host/encoder/riv.rs`, `client/src-tauri/src/host/encoder/riv/`, `client/src/lib/riv-module.ts`, `client/src/lib/riv.ts`, `crates/airhand-link/src/console.rs` |
| `media.opus` | Shared | `client/src/lib/opus.ts` |
| `display.topology` | Shared | `client/src-tauri/src/host/virtual_display/` |
| `clipboard.backend` | Shared | `client/src-tauri/src/clipboard.rs` |
| `session.diagnostics` | Shared | 전용 파일 없음 (식별자만 소유) |
| `media.metal-decode` | Shared | `client/src-tauri/src/metal/` |
| `media.audio` | Optional | `client/src-tauri/src/host/audio/`, `client/src/lib/audio-decoder.ts`, `client/src/lib/audio-worklet.ts`, `client/src/lib/audio.ts`, `crates/airhand-link/src/audio.rs` |
| `media.mic` | Optional | `client/src-tauri/src/host/mic/`, `client/src/lib/mic-encoder.ts`, `client/src/lib/mic-worklet.ts`, `client/src/lib/mic.ts` |
| `media.camera` | Optional | `client/src-tauri/src/host/camera.rs`, `client/src/lib/camera.ts`, `client/src/lib/usb-video.ts`, `crates/airhand-link/src/camera.rs` |
| `input.gamepad` | Optional | `client/src-tauri/src/host/gamepad.rs`, `client/src/lib/gamepad.ts` |
| `display.virtual` | Optional | `client/src-tauri/src/host/virtual_display/`, `client/src/components/VirtualDisplayPanel.tsx` |
| `display.privacy` | Optional | `client/src-tauri/src/host/virtual_display/` |
| `display.extension` | Optional | `client/src/components/ExtensionPositionPicker.tsx` |
| `app.remote` | Optional | `client/src-tauri/src/host/application.rs`, `client/src-tauri/src/host/capture/`, `client/src/components/ApplicationPanel.tsx`, `client/src/lib/application-window.ts` |
| `session.annotation` | Optional | `client/src-tauri/src/host/annotation/`, `client/src/components/Annotation.tsx`, `client/src/lib/annotation.ts` |
| `clipboard.text-image` | Optional | `client/src-tauri/src/clipboard/` |
| `clipboard.files` | Optional | `client/src-tauri/src/clipfiles/`, `client/src/lib/files.ts`, `crates/airhand-link/src/files/`, `crates/airhand-proto/src/files.rs` |
| `terminal` | Optional | `client/src-tauri/src/host/terminal/`, `client/src/components/LocalTerminals.tsx`, `client/src/components/TerminalView.tsx`, `client/src/lib/term-text.ts`, `client/src/lib/terminal.ts`, `crates/airhand-link/src/host/terminal.rs`, `crates/airhand-proto/src/terminal.rs` |
| `session.view-only` | Optional | 전용 파일 없음 (식별자만 소유) |
| `session.device-action` | Optional | `client/src-tauri/src/host/device_action.rs` |
| `session.host-mute` | Optional | `client/src-tauri/src/host/audio/mute.rs` |
| `session.direct` | Optional | `crates/airhand-link/src/direct/` |
| `console.web` | Optional | `client/src-tauri/src/console.rs`, `client/src/components/WebUnsupported.tsx`, `client/src/lib/backend/web.ts`, `crates/airhand-link/src/console.rs` |
| `console.tv` | Optional | `android/app/src/main/java/app/airhand/android/ui/tv/` |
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

여러 모듈이 함께 쓰는 경로는 8건이다: `crates/airhand-proto/src/files.rs`, `crates/airhand-proto/src/terminal.rs`, `crates/airhand-link/src/console.rs`, `client/src-tauri/src/console.rs`, `client/src-tauri/src/host/capture/`, `client/src-tauri/src/host/gate.rs`, `client/src-tauri/src/host/virtual_display/`, `server/src/broker/`.

## 3. 세션 메시지

### HostMsg — 26종

추출 원본: `crates/airhand-proto/src/session.rs`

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

### ControllerMsg — 22종

추출 원본: `crates/airhand-proto/src/session.rs`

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

## 4. 파일 메시지와 데이터그램

### FileMsg — 8종

추출 원본: `crates/airhand-proto/src/files.rs`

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

추출 원본: `crates/airhand-proto/src/session.rs`

| 번호 | 식별자 | 소유 모듈 |
|---|---|---|
| 0 | `Ping` | `core.link` |
| 1 | `Ack` | `core.link` |
| 2 | `Echo` | `core.link` |
| 3 | `Lost` | `core.link` |
| 4 | `Report` | `core.link` |

### HostDatagram — 2종

추출 원본: `crates/airhand-proto/src/session.rs`

| 번호 | 식별자 | 소유 모듈 |
|---|---|---|
| 0 | `Pong` | `core.link` |
| 1 | `Probe` | `core.link` |

## 5. Tauri 커맨드와 Action

### Tauri 커맨드 — 31종

추출 원본: `client/src-tauri/src/lib.rs`

| 번호 | 식별자 | 소유 모듈 |
|---|---|---|
| — | `console_url` | `core.ui-shell` |
| — | `set_language` | `core.ui-shell` |
| — | `set_theme` | `core.ui-shell` |
| — | `wallpaper_load` | `system.wallpaper` |
| — | `wallpaper_save` | `system.wallpaper` |
| — | `set_play_remote_sound` | `media.audio` |
| — | `host_state` | `core.ui-shell` |
| — | `read_terminal` | `terminal` |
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

### Action — 21종

추출 원본: `client/src-tauri/src/lib.rs`

| 번호 | 식별자 | 소유 모듈 |
|---|---|---|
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

### SessionMode — 6종

추출 원본: `crates/airhand-proto/src/handshake.rs`

| 번호 | 식별자 | 소유 모듈 |
|---|---|---|
| — | `Desktop` | `core.proto` |
| — | `Terminal` | `terminal` |
| — | `Application` | `app.remote` |
| — | `ViewOnly` | `session.view-only` |
| — | `Extension` | `display.extension` |
| — | `DeviceAction` | `session.device-action` |

### DeviceAction — 4종

추출 원본: `crates/airhand-proto/src/handshake.rs`

| 번호 | 식별자 | 소유 모듈 |
|---|---|---|
| 0 | `LockScreen` | `session.device-action` |
| 1 | `Restart` | `session.device-action` |
| 2 | `Shutdown` | `session.device-action` |
| 3 | `PowerMenu` | `session.device-action` |

### Refusal — 5종

추출 원본: `crates/airhand-proto/src/handshake.rs`

| 번호 | 식별자 | 소유 모듈 |
|---|---|---|
| 0 | `Incompatible` | `core.proto` |
| 1 | `PairingRequired` | `core.identity` |
| 2 | `TerminalUnavailable` | `terminal` |
| 3 | `ApplicationUnavailable` | `app.remote` |
| 4 | `ExtensionUnavailable` | `display.extension` |

### Notice — 9종

추출 원본: `crates/airhand-proto/src/session.rs`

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
