# iOS / iPadOS (iPhone, iPad)

[← Back to README](../README.md) · [简体中文](ios.zh-CN.md)

One app (`ios/`) for iPhone and iPad, iOS / iPadOS 17 or later:

| Tab | What it does |
|---|---|
| **Remote** | **Control others**: view and operate computers or phones (same features as the Android phone app) |
| **Share** | **Be viewed**: share this iPhone / iPad's screen and the sound it plays through the system screen broadcast. iOS doesn't let apps inject touches, so it's **view only** |
| **Settings** | Server, device name, control code, default quality and input mode… |

The UI follows the system language (Chinese / English), dark theme.

## Remote

**Multiple servers**: configure the primary server under **Settings → Server**, then tap **Add server** and enter `host:port` and optionally a label and certificate fingerprint. Switch servers above the connection modes on **Remote**. Rete remembers your selection and keeps devices and certificates separate, even when two servers use the same control code. Open sessions and reconnects keep their original server. **Share** always uses the primary server.

Tap a server in Settings to edit it or remove an additional server. Close its sessions before changing the address or fingerprint or removing it. Stop sharing before editing the primary server. Removing a server clears its certificate record; saved devices reappear when you add the same address again.

- Choose a connection type, then enter or paste a **6-digit control code**. The sixth digit starts the connection. Tap **Cancel** to stop it. If the field already contains a complete code, changing the mode won't retry it; tap **Connect** to try again. The remote screen opens once connected. Errors appear below the field.
- **Pairing code**: the first connection to a device asks for the 6-digit pairing code it shows; afterwards it remembers this iPhone / iPad. If its identity changed (reinstalled, or impersonated) you pair again
- **My devices**: devices you connect to are saved automatically. Tap a name to open **Control** (view only for iPhones and iPads). The mode above applies to codes you type or paste. Tap the terminal icon next to a computer for a shell. Tap **… More** or long-press the name for View only, Open terminal or Extend display, depending on the host OS. You can also rename a device, copy its code or remove it (with undo). If a device is offline, you can wait or cancel.
- **Start privacy mode when connecting**: long-press a Windows PC or Mac to turn this on. New control sessions request [privacy mode](usage.md#privacy-mode); view-only, terminal and extended display sessions don't. The host chooses the method and can refuse the request. Check that privacy mode is on before working.
- **Mute host speakers when connecting**: long-press a computer to turn this on. New control sessions request [host mute](usage.md#mute-host-speakers) once the host reports support. Playback on your iPhone or iPad is unaffected.
- **Links**: `rete://connect/123456?pairing=654321` connects with one tap (`pairing` is optional)
- **View only**: choose this before connecting, or toggle it in the session menu. Watch and listen, adjust quality or switch displays without sending input or syncing the clipboard. You can't resume control if the host allows viewing only or is an iPhone or iPad.
- **Terminal**: select this before entering a code, or tap the terminal icon next to a saved device to open a command line without streaming the screen. The filled button shows what a completed code opens. See [Remote terminal](usage.md#remote-terminal) for the key bar, gestures and copying
- **[Extend display](usage.md#wireless-second-display)**: use native pixels, scaled landscape or portrait presets, or a custom width and height. Choose **Left**, **Right**, **Above** or **Below** under **Second display position** on the connection page or in the session menu. Under **Second display orientation** in the session menu, switch between landscape and portrait or select **Auto-rotate**.

### Remote screen

Tap the edge line or **swipe inward** from it to open a translucent panel on that side. Drag the line up or down to move it, or hold it to switch sides. Rete remembers the position. Swipe outward, tap **×** or tap outside to close. In landscape, tapping between the line and the screen edge also opens the menu rather than clicking the remote desktop.

Pick a category at the side and a page at the top. View-only sessions show only Quick and Media.

- **Quick**: check connection details and the safety code, open the keyboard, toggle sound, rotate (iPhone), switch between trackpad and touch, fit the screen after zooming, send files, and configure a virtual display or privacy mode. **Home** keeps the session connected; tap its card to return. **Disconnect** ends the session without another prompt.
- **Media**: choose a preset and codec under Quality. Audio includes playback, host speaker mute, A/V sync and microphone forwarding. Displays switches monitors when available.
- **Input**: Pointer has virtual mouse, mouse lock and local cursor settings. Keyboard lists shortcuts or phone system actions and lets you enable **Double-tap edge line for keyboard** (off by default). Clipboard sends or types copied text.
- **Game**: configure game controls and gamepads for computers. For phones, **Keys** replaces Game and lets you toggle the navigation keys.
- **Help**: see gestures for the current input mode.

Tap **Safety code** for an illustrated guide. This is not a password. Compare all six digits with the other device in person or by phone. Disconnect immediately if they differ.

In a regular session, iPhone follows the remote screen by default. Choose **Settings → Remote control → Screen orientation → Follow iPhone** to use the phone's orientation and system rotation lock instead. **Rotate** in the menu overrides this temporarily. Disconnecting or going home releases the session's orientation lock. iPad still rotates freely.

### Gestures

Two **input modes** (switch any time in the menu; the default is set in Settings — “Automatic” uses the trackpad for computers and touch for phones). The gesture help appears the first time you enter a remote screen:

| Gesture | Trackpad | Touch (computer) | Touch (phone) |
|---|---|---|---|
| One-finger slide | Move the pointer (slow = precise, fast = accelerated) | Drag with the left button | Every finger is passed through (if the remote takes multi-touch) |
| Tap | Left click, tap twice = double-click | Click there | 〃 |
| Long press | Right-click on release | Right-click there | 〃 |
| Hold, then slide | Drag with the left button (select text, move windows or files) | — | 〃 |
| Two-finger tap | Right click | Right click | 〃 |
| Two-finger drag | Scroll (natural, with inertia) | Scroll | 〃 |
| Pinch | Zoom, the picture follows the pointer | Zoom / move the picture | 〃 |
| Three-finger tap | Show / hide the keyboard | Same | 〃 (keyboard is in the menu) |

To drag multiple files in trackpad mode, move the pointer over any selected file **without tapping first**. Hold for about 0.35 seconds, then slide. Lift your finger to drop the files. Devices with haptic feedback give a light tap when you can start dragging.

After zooming in, Rete asks the remote for a sharper picture once your fingers stop (720p / 1080p / 1440p / 4K steps, up to the remote's native resolution), and goes back to the quality setting when you zoom out.

- **Keyboard**: the picture shrinks above it; an extra row has Esc, Tab, Ctrl, Alt, Shift, Win (⌘ for Macs), arrows, Home / End, PgUp / PgDn, Del, F1–F12. Modifiers are sticky: tap once for the next key, twice to lock. IME composition (pinyin…) shows above the row and is sent when committed
- **Hardware keyboard**: physical keys are sent as key down / up (hold W in a game). Shortcuts the system keeps (⌘Tab, ⌘Space, Globe) can't be passed — use the shortcuts page
- **Mouse / trackpad (iPad)**: move, left / right / middle / side buttons and the wheel map to the remote; the remote's cursor shape is drawn locally. When the remote hides its cursor (games) or “Lock mouse” is on, the pointer is **locked** and raw movement is sent; hold Esc to release (iPadOS only allows pointer lock in full screen)
- Phones show the supported **Back / Home / Recents** keys below the picture unless the keyboard is open. **Input → Keyboard** lists phone system actions or shortcuts for the remote computer's OS
- For a remote computer, the shortcuts page lets you add your own key combinations, change them with the pencil, reorder them after tapping Edit, and delete the ones you added. The list is saved on this iPhone or iPad separately for each remote OS (Mac uses ⌘C for Copy, Windows and Linux use Ctrl+C); built-in shortcuts added in later versions show up at the end
- With the keyboard open for a remote computer, **Shortcuts** at the right end of the extra keys row swaps the system keyboard for the same list as buttons (with Add and Edit), at the keyboard's height; it turns into **Keyboard**, which switches back. The extra keys stay above both
- **Clipboard**: text copied on the remote lands in this device's clipboard; the menu can send this device's text to the remote clipboard or type it (iOS asks once to allow pasting)
- **Files**: files copied on the remote show a prompt; “Save to Files” transfers them into Files › On My iPhone › Rete. “Send files” puts files from this device on the remote clipboard to paste there (only a list is sent until pasted)
- **Sound** with adaptive jitter buffer; **A/V sync** for videos; **microphone** forwarding to Windows, macOS 14.2+ and Linux hosts, with system echo cancellation
- **Privacy mode** (Windows and Mac hosts): for automatic activation, choose **Settings → This device → Privacy mode → Turn on when remote desktop starts** on the **host computer**. You can still switch it on or off from your phone. Wait until the page reports that privacy mode is on. A failure also pops up a message. See [Usage → Privacy mode](usage.md#privacy-mode)
- A quick trip to another app keeps the session; after a longer time in the background iOS suspends the app and the session reconnects when you return (with its resume token — no pairing code needed). On the home page the picture drops to 5 fps; the card at the top returns to it

**[Windows virtual display settings](usage.md#windows-virtual-display-settings)**: in the session menu, choose **Quick → Virtual display settings**. For isolation and headless desktops, follow the iPhone or iPad’s orientation, choose a preset or enter a size. Adjust Windows scale separately. Choose the size before enabling isolation when possible. The privacy screen does not switch monitors.

### Virtual mouse

When controlling a computer, turn on **Input → Pointer → Virtual mouse**. **Game → Game controls** has the same switch. You don't need to enable game controls or create a layout.

- Tap the left or right button to click at the pointer. To drag, hold the left button and move the pointer with another finger outside the panel. Release the button to drop.
- Swipe up or down on the center wheel to scroll in that direction. Drag the top bar to move just the panel.
- Adjust size and opacity in **Pointer**. The switch, position, size and opacity are saved per computer. The panel is hidden in view-only sessions and when controlling a phone.

### Game controls

For computers, Game → **Game controls** overlays buttons and sticks (same as Android): hold buttons (keys, mouse buttons, wheel, combos of up to 3 keys; tap-to-toggle; drag-to-look), WASD / arrow sticks with 8 directions, hysteresis and an edge key (Shift to sprint), floating start; dragging on empty space turns the view when the game hides the cursor. Buttons and sticks can also be those of an on-screen gamepad (an Xbox 360 controller): A B X Y, LB RB, LT RT, Back, Start, the Xbox button, LS RS, the D-pad, and the D-pad or the left / right stick as a stick (sending how far it's pushed). They make up one more gamepad of the device, plugged into the computer like a connected one (see [Gamepads](#gamepads) below), and the iPhone vibrates when the game makes it rumble; the computer must be able to take gamepads. Templates: shooter, skills (MOBA / ARPG), arrow keys, gamepad (Xbox); per-computer on/off and layout. The editor dims the picture with a dot grid; drag to place (snaps to other buttons and the center lines with guides and a tick), pinch to resize, tap to edit, undo, add, layout settings (name, opacity, look sensitivity, haptics).

### Gamepads

Gamepads connected to the iPhone / iPad (Xbox, PlayStation, Switch Pro, MFi) are plugged into Windows and Linux computers as Xbox 360 controllers, and games make them vibrate through the controller's haptics (see [Usage → Gamepads](usage.md#gamepads)). Game → **Gamepads** has the switch, the reason when the computer can't take them, and the gamepads in use. The Home, Menu and Options buttons go to the computer instead of the system. The [on-screen gamepad](#game-controls) of game controls counts as one of them and is listed there too.

## Share

Tap **Start sharing the screen** on the Share page and choose “Start Broadcast” in the system sheet. Then:

- The **control code** (fixed until you change it) and **pairing code** are shown large, with copy and share
- A **notification** appears when a device connects (who, from which IP, safety code); “Viewing this device” lists them, with **Disconnect all**
- Pairing code, forgetting paired devices and changing the control code work like on computers and Android
- Viewers can only **watch** (iOS doesn't allow injecting touches) and hear what this device plays (never the microphone); controllers show “view only”
- Landscape screens are rotated upright; a still screen isn't encoded, with a few refinement frames for sharp text
- Sharing runs in the system **broadcast upload extension**, so it keeps going in other apps (red recording indicator in the status bar). Stop it from the Share page or the red indicator

## Updates

Like computers and Android, Rete checks GitHub Releases ([sqlpxc/rete](https://github.com/sqlpxc/rete/releases)) for new versions. The options are under About in Settings: **Update channel** (**Stable** by default; **Pre-release** also announces the `-rc.N` versions being tested, and switching back to stable doesn't downgrade), **Check automatically** (on by default: when you return to Rete, at most every 6 hours, announcing a new version once) and Check for updates.

iOS doesn't let apps install updates themselves: when there's a new version, Download opens the release page, and you install the signed IPA through the configured distribution path over the old one like the first time (settings and saved devices are kept). Released IPAs are signed with the publisher's Apple Developer identity (no re-sign is needed when your distribution profile matches); local unsigned builds still need re-signing. Only released IPAs check for updates; your own builds have no update options by default, see [Building → Updates](building.md#updates).

## Data

Settings, saved devices, the end-to-end identity, control code, pairing state and game layouts live in the App Group (`group.app.rete.ios`) container, readable only by Rete and its broadcast extension, not backed up, deleted with the app. Received files are in the app's Documents/Rete (visible in Files). Logs go to the system log (subsystem `app.rete`).

## Building

On a Mac with Xcode 27+ (which needs Apple silicon and macOS 26.6 or later; the app still runs on iOS 17+), Rust with `rustup target add aarch64-apple-ios aarch64-apple-ios-sim`, and [XcodeGen](https://github.com/yonaskolb/XcodeGen):

```bash
cd ios
# Signed IPA exported with your Apple Developer team: build/Rete.ipa
TEAM_ID=<team id> RETE_IOS_SIGNING_IDENTITY="Apple Development: Example Corp (TEAMID)" \
  EXPORT_METHOD=development RETE_SERVER=relay.example.com:4433 RETE_SERVER_FP=<fingerprint> \
  scripts/build-ipa.sh
# Local unsigned IPA (ad-hoc signed, App Group entitlements included), re-sign before installing:
RETE_SERVER=relay.example.com:4433 RETE_SERVER_FP=<fingerprint> scripts/build-ipa.sh
```

`EXPORT_METHOD` can be `development` (default), `ad-hoc`, `app-store-connect` (TestFlight / App Store) or `enterprise`. A release build must be signed: the release workflow sets `RETE_IOS_REQUIRE_SIGNING=1`, so missing signing credentials fail the build instead of silently publishing an unsigned IPA. For development, run `xcodegen generate` and open `ios/Rete.xcodeproj`; a build phase compiles the Rust core (`ios/native`), including the native terminal emulator, for the current SDK with `scripts/build-rust.sh`.

### Signed release builds (CI secrets)

Release CI uses manual signing with per-target provisioning profiles and fails if any credential is missing (checked by `scripts/signing/check-release-credentials.mjs ios`). Secrets are never committed:

- `RETE_IOS_TEAM_ID` — Apple Developer team ID
- `RETE_IOS_SIGNING_IDENTITY` — `Apple Development: ...` for `development`, `Apple Distribution: ...` for `ad-hoc` / `app-store-connect` / `enterprise`
- `RETE_IOS_SIGNING_CERTIFICATE_BASE64` + `RETE_IOS_SIGNING_CERTIFICATE_PASSWORD` — signing certificate `.p12`
- `RETE_IOS_PROVISIONING_PROFILE_APP_BASE64` — profile for the app bundle (`app.rete.ios` in the base build)
- `RETE_IOS_PROVISIONING_PROFILE_BROADCAST_BASE64` — profile for the broadcast extension (`app.rete.ios.broadcast`)
- `RETE_IOS_EXPORT_METHOD` — optional, defaults to `development`; set the decided distribution method (`ad-hoc`, `app-store-connect`, or `enterprise`) here. The workflow does not upload to App Store Connect.

`ios/scripts/configure-signing.sh` creates an ephemeral keychain, imports the `.p12`, installs both profiles, and validates each profile's team, expiry, bundle id, and App Group entitlement. The App Group is derived from the resolved bundle id as `group.<bundle-id>` (`group.app.rete.ios` for the base build), matching `APP_GROUP` and the entitlements of both the app and `ReteBroadcast` in `ios/project.yml`; both target entitlements and `PROVISIONING_PROFILE_SPECIFIER` values are passed into the archive by `ios/scripts/build-ipa.sh`. Local manual signing accepts the same profile values as file paths via `RETE_IOS_PROVISIONING_PROFILE_APP` / `RETE_IOS_PROVISIONING_PROFILE_BROADCAST`; without any profile/certificate inputs, `TEAM_ID` uses Xcode automatic signing (requires a signed-in Xcode account).

The exported IPA is validated automatically by `ios/scripts/verify_signed_ipa.py`: `codesign --verify --strict` (deep for the app), `codesign -dv --verbose=4` TeamIdentifier and Apple authority for both the app and `ReteBroadcast.appex`, signed entitlements (`application-identifier`, team id, `com.apple.security.application-groups` containing the App Group), and `security cms -D -i embedded.mobileprovision` for both targets. The signed IPA is written to `build/Rete.ipa` (and `build/export/Rete.ipa`) and published as `Rete_<version>_<profile>_ios.ipa`.

iOS only runs signed apps: use your developer account, Xcode with a free Apple ID (re-install every 7 days; if the App Group capability isn't available, remote control still works but sharing doesn't), or re-sign the unsigned local IPA with tools like Sideloadly / AltStore (the app and its extension must share one App Group).

## How it works

- **One network stack**: `crates/rete-mobile` is the phone core shared by Android and iOS (controller service wrapper, the host's server connection and sessions, flow and bitrate control, clipboard files). Android wraps it with JNI in `android/native`; iOS with a C ABI in `ios/native` (`include/rete.h`, `import ReteCore` in Swift). Commands and events are JSON as on Android; media packets are handed over without copying; Rust never calls back into Swift — Swift threads `poll`
- **Controller** logic mirrors Android (`RemoteSession.swift` ↔ `RemoteSession.kt`): reconnects, waiting for offline hosts, revoked tokens, background frame rate, sharper picture when zoomed
- **Video**: Annex-B → length-prefixed, parameter sets → format description (av1C built from the AV1 sequence header), `VTDecompressionSession` in real-time mode, decoded frames marked display-immediately on an `AVSampleBufferDisplayLayer`. Acknowledged when submitted to the decoder (in the bounded wait queue with A/V sync). Codecs follow what this device decodes in hardware (AV1 > HEVC > H.264)
- **Audio**: Opus via AudioToolbox, the same jitter buffer / drift / A/V sync algorithm as Android and the web console; one `AVAudioEngine` for playback and microphone (needed for echo cancellation)
- **Input**: gestures (`Gestures.swift` = `Gestures.kt`), soft keyboard (hidden text field, waits for IME composition), hardware keys (HID usage → `KeyboardEvent.code`), mouse (`GCMouse` raw deltas, hover position, pointer lock), game controls — all become protocol input events, coalesced every 8 ms
- **Host** runs in the broadcast extension: `Shared/HostRunner.swift` rotates ReplayKit frames upright, scales to the requested short side, encodes with VideoToolbox (H.264 / HEVC, low latency, no B-frames, keyframes only on demand) and encodes app audio as 20 ms Opus packets; flow control, bitrate and keyframes are decided by Rust's `VideoHub` (same as the Android host). The extension memory limit (~50 MB) keeps buffers minimal
- **App ↔ extension**: shared settings / identity / code / pairing files in the App Group; live state in `host-live.json`, commands in `host-command.json`, each side nudged with Darwin notifications
- The host reports the new protocol platform `ios`; desktop, web and Android controllers hide mouse modes and show “view only”

## Testing

```bash
cargo test                       # repository root: protocol, link, mobile core, server
cd ios && xcodegen generate && xcodebuild -project Rete.xcodeproj -scheme Rete -sdk iphonesimulator \
  -destination 'platform=iOS Simulator,name=iPhone 17' test   # Swift unit tests incl. the shared protocol fixture
```

End to end without devices: run a server and the simulated host (`ios/native`: `cargo run --release --example fake_host`, a color test pattern encoded with OpenH264 through the same network code as an iPhone host), then `ios/scripts/sim-run.sh -ReteConnect <code> -RetePairing <pairing>`. Debug builds also accept `-ReteSelfTest 1` (scripted gestures and typing, check the inputs `fake_host` prints), `-ReteNoTips 1`, `-ReteOpenMenu 1`, `-ReteKeyboard 1`, `-ReteGame 1`, `-ReteEditGame 1`, `-ReteTab share|settings`.

The simulator has no screen broadcast: `-ReteHostSelfTest 1` runs the same `HostRunner` with a synthetic picture and a 440 Hz tone; connect with the protocol-level controller in `android/native` (`cargo run --release --example probe -- <code> 8 --audio --pairing <pairing> --server 127.0.0.1:4433`) or with a second simulator.

## Known limitations

- **iPhone / iPad can only be viewed**, not controlled: iOS has no API for injecting touches or keys
- Sharing must be started by the user (“Start Broadcast”, a system rule)
- After a while in the background iOS suspends the app; remote sessions reconnect on return (sharing is unaffected)
- The broadcast extension's ~50 MB memory limit; high-resolution iPads are scaled to the requested short side before encoding
- AV1 hardware decoding needs A17 Pro / M3 or later; the simulator only has H.264
- Pointer lock only on iPad in full screen
- ⌘Tab, ⌘Space, Globe and similar shortcuts are kept by the system
- Reading this device's clipboard (Input → Clipboard) shows iOS's paste prompt once
- Direct LAN connections need the “Local Network” permission; without it everything goes through the relay (or public IPv6)
- On IPv6-only networks (NAT64), use a host name for the server: iOS doesn't synthesize NAT64 addresses for IPv4 literals
