# Building

[← Back to README](../README.md) · [简体中文](building.zh-CN.md)

The clients have the **relay server's address and certificate fingerprint** compiled in as defaults, so [deploy the relay server](deploy.md#relay-server) first and note its certificate fingerprint.

## Desktop client

### Requirements

| System | Needs |
|---|---|
| All | A recent stable Rust (edition 2024), Node.js 22.18+, CMake (to build libopus and, on Windows and Linux, libaom) |
| Windows | Windows 10/11. Building libaom requires Perl (included with Git for Windows). NASM is recommended for faster software encoding. WebView2 usually ships with the OS; if it's missing the installer downloads and installs it |
| macOS | macOS 13 or later and the Xcode Command Line Tools with a macOS 14.2+ SDK for microphone forwarding (`xcode-select --install`); CMake can come from `brew install cmake` |
| Linux | Tauri's dependencies, the PulseAudio, PipeWire, and GStreamer development files, and the GStreamer plugins used for hardware encoding and console decoding (see below) |

Debian / Ubuntu:

```bash
sudo apt install build-essential cmake perl nasm pkg-config libssl-dev libwebkit2gtk-4.1-dev \
  libayatana-appindicator3-dev librsvg2-dev libxdo-dev libxkbcommon-dev libpulse-dev libpipewire-0.3-dev \
  libgstreamer1.0-dev libgstreamer-plugins-base1.0-dev \
  gstreamer1.0-plugins-base gstreamer1.0-plugins-good gstreamer1.0-plugins-bad gstreamer1.0-libav
```

Wayland hosts using the desktop portal also need `sudo apt install pipewire gstreamer1.0-pipewire xdg-desktop-portal` at runtime, plus the portal backend for your desktop (e.g. `xdg-desktop-portal-gnome` or `xdg-desktop-portal-kde`). Check `gst-inspect-1.0 pipewiresrc` with `gstreamer1.0-tools` installed. X11 and native wlr capture do not need this plugin. Native keyboard input uses `libxkbcommon0` and `xkb-data`.

### Server address and certificate fingerprint

Set them at build time with the `RETE_SERVER` and `RETE_SERVER_FP` environment variables, or change the default server in `client/build-identity.json`. For one major release, legacy `AIRHAND_*` names remain accepted as fallbacks where a `RETE_*` name exists; the new name takes precedence:

- Without `RETE_SERVER` the client connects to the `default_server` in `client/build-identity.json` (`127.0.0.1:4433` by default)
- A malformed fingerprint (it must be 64 hex digits; `:` and spaces are allowed) fails the build
- These are only defaults: once installed, `server` and `server_fp` in `config.toml` override them (also editable in the console by clicking the server status, see [Configuration file](usage.md#configuration-file)). An invalid `server_fp` there refuses every connection rather than turning verification off

> [!NOTE]
> When `RETE_SERVER_FP` is empty the client remembers the server's certificate on its first connection (`[server_trust]` in `config.toml`) and refuses a different one later (trust on first use; the console's server panel shows "Trust on first use"). Only that first connection is unprotected against a man in the middle, so pin the fingerprint for releases. If the server's certificate changes on purpose, enter the new fingerprint in the console's server panel, or delete `[server_trust]` from `config.toml`.

### Desktop build identity

The base desktop product identity comes from one checked-in document, `client/build-identity.json`: product name, bundle identifier, app-info identifiers (`application_id`, `data_path`, `service_identifier`, `virtual_device_identifier`), default server, update channel prefix and the update asset name template. `client/src-tauri/build.rs` and `client/scripts/white-label-tauri.mjs` validate it strictly at build time and derive the Tauri product name/identifier override and Rust build constants from it. A white-label build setting (`RETE_WHITE_LABEL_CONFIG`) is layered on top and takes precedence for its brand fields. The Rust `BASE_*` constants in `crates/rete-module/src/entitlement/white_label.rs` still duplicate these base values and must stay synchronized until M2-05 derives or checks them. (`docs/building.zh-CN.md` is stale for this section; it was kept out for the #39/string-guard baseline process.)

`client/src-tauri/tauri.conf.json` keeps matching `productName`/`identifier` fallback values for direct Tauri CLI invocations that don't pass the generated override (for example `tauri info` or a bare `tauri build`; Tauri's config requires `identifier`). These fallbacks are duplicated for CLI compatibility and kept in sync with `client/build-identity.json` by the Node tests; `client/build-identity.json` remains the single build-time source.

Use `npm run tauri build` / `npm run tauri dev` (the wrapper script) rather than invoking the Tauri CLI directly, so the generated identity override is passed to the CLI. Other CLI subcommands read the static fallbacks.

Desktop profile builds (`full`, `controller`, `agent`) use one authoritative profile across Rust, the frontend bundle and the macOS plist. The Tauri wrapper loads the white-label plan first, so its profile wins; otherwise it reads Cargo profile features from `-f` / `--features` (including equals forms such as `--features=profile-agent`) and `RETE_PROFILE` / `RETE_BUILD_PROFILE`. Conflicts between these inputs fail the build instead of mixing a full Rust binary with an agent frontend or plist. The wrapper activates the matching Cargo feature when needed, sets the frontend profile environment, and writes any macOS `Info.<profile>.plist` override JSON under `client/src-tauri/gen/profile/` (used only for macOS `build`/`dev`; Windows and Linux builds receive no macOS plist override). `scripts/build-profile.mjs` uses the same profile resolution rules. If a direct Cargo invocation enables both `profile-controller` and `profile-agent`, the build script resolves `agent` (matching the `client/src-tauri/src/lib.rs` stubs) for `BASE_PROFILE` and the generated macOS plist selection.

### Updates

Which GitHub repository's Releases a client checks for [updates](usage.md#updates) is set at build time with the `RETE_UPDATE_REPO` environment variable (`owner/repo`), the same for desktop, Android and iOS. The release workflow (`.github/workflows/release.yml`) sets it to the repository itself, so released clients update from [sqlpxc/airhand](https://github.com/sqlpxc/airhand/releases) (a fork's own releases when run in a fork).

Without it the client doesn't check for updates and has no update options: released packages have the publisher's relay server compiled in, so a client you built for your own server would end up connected to someone else's server after updating from the official releases. To publish updates for your own builds, run the release workflow in your fork (push a tag); clients look for profile-qualified `Rete_<version>_<profile>_<platform>` files (see the top of release.yml). A malformed value fails desktop and Android builds (iOS treats it as unset). Android updates must always be signed with the same key, or the system refuses to install them.

Base update assets include the compiled build profile from `update_asset_name` (`Rete_{version}_{profile}_{target}`; profiles are `full`, `controller` and `agent`), so a controller or agent release cannot overwrite a full release. Desktop and mobile updaters select only assets for their compiled profile. Mobile builds resolve that profile from `RETE_PROFILE` / `RETE_BUILD_PROFILE` (default `full`; invalid or conflicting values fail the build), emit it as Android `BuildConfig.UPDATE_PROFILE` and iOS `ReteUpdateProfile`, and fail closed on values outside `full` / `controller` / `agent`. The `full` profile also accepts the legacy profile-less `Airhand_<version>_<target>` name for releases published before profile-qualified names. During the compatibility window the release workflow publishes byte-identical legacy aliases (`Airhand_<version>_<profile>_<target>` and, for `full`, `Airhand_<version>_<target>`) of the Rete profile assets, and the signed compatibility manifest (`Airhand-update.json`, legacy filename retained for one major) lists the profile-qualified key and the legacy alias keys. The manifest uses `rete-update-v1` as the primary format string with `airhand-update-v1` dual-accepted for one major, and keeps the legacy base shape without `profile`/`brand_id` fields; white-label manifests and their brand/profile/channel/signing-key bindings are unchanged. The workflow sets `RETE_PROFILE` and `RETE_BUILD_PROFILE` (`full` by default); profile-specific release jobs override both together so each publishes without colliding. A template without `{profile}` remains valid for custom builds.

#### Enabling update proxies on desktop and Android

Generate a **dedicated update signing key** once per publisher from the repository root. This writes the private key outside the repository without overwriting an existing file and prints only the public key:

```sh
node .github/scripts/sign-update.mjs keygen ../rete-update-private.pem
```

In the GitHub repository under **Settings → Secrets and variables → Actions**, set:

1. **Variable** `RETE_UPDATE_PUBLIC_KEY` to the single line of Base64 SPKI printed by the command. Desktop and Android embed it at build time. Local builds can use the environment variable of the same name.
2. **Secret** `RETE_UPDATE_PRIVATE_KEY` to the complete PEM file contents, including the delimiters and line breaks. Only the publishing step needs it. Keep a secure offline backup; never commit it or pass it to client builds. This key is separate from the APK signing key and relay certificate.

Before uploading, the workflow generates `Airhand-update.json` and signs the UTF-8 bytes of `payload` (repository, version, pre-release flag, installer names, sizes and SHA-256 hashes) using ECDSA P-256 / SHA-256. Clients use the API for discovery only and verify the manifest before offering an update. Even a direct connection never falls back to GitHub digests if the manifest is missing or invalid.

Leaving both unset keeps direct-only updates with no proxy setting. A missing half or mismatched keys block publication. Bootstrap by installing a build with the public key directly or through a trusted channel. Keep the same pair for every release: replacing or losing the private key prevents installed clients from verifying future updates. Older builds still work directly; iOS is unchanged.

### Build

Windows (PowerShell):

```powershell
cd client
npm install
$env:RETE_SERVER    = "relay.example.com:4433"
$env:RETE_SERVER_FP = "<server certificate fingerprint>"
npm run tauri build
```

macOS / Linux:

```bash
cd client
npm install
export RETE_SERVER=relay.example.com:4433
export RETE_SERVER_FP=<server certificate fingerprint>
npm run tauri build
```

The output is under `client/src-tauri/target/release/`:

| System | Files |
|---|---|
| Windows | `bundle/nsis/Rete_<version>_x64-setup.exe`: the installer |
| macOS | `bundle/macos/Rete.app` (~8 MB), `bundle/dmg/Rete_<version>_<arch>.dmg` |
| Linux | `rete` (single file, ~10 MB; installed path keeps the legacy `/usr/bin/airhand` during M2), `bundle/deb/Rete_<version>_amd64.deb` (pulls in the tray, audio and GStreamer dependencies) |

### RIV

Standard desktop builds include [RIV](https://github.com/sqlpxc/riv). Desktop controllers decode the lossless layer in native Rust. Windows and Linux hosts can encode RIV; Windows x64 also includes `riv-gpu` for NVIDIA D3D11/NVENC acceleration. No extra build flags or Wasm target are needed. Select **Quality & bandwidth → Codec → RIV** during a session. Automatic selection favors AV1, HEVC and H.264, then tries RIV if both endpoints support it. An empty RIV video capability set selects a lossless desktop.

For the web console, `npm run dev`, `npm run build`, `npm test` and the Docker build automatically prepare `riv_web.wasm`. The build checks the RIV revision in `src-tauri/Cargo.lock` and verifies the SHA-256 of both the GitHub release archive and the decoder. The browser loads it from the web console, not GitHub. Run `npm run riv:web` in `client/` to populate the local cache before working offline.

When upgrading RIV, update both Git tags in `client/src-tauri/Cargo.toml`, the Cargo lockfile and the release pins in `client/scripts/build-riv-web.mjs` together.

For local development, put both repositories side by side and override the Git dependencies in `client/.cargo/config.toml` (not committed). Run Cargo from `client/` or a subdirectory so it reads the override:

```toml
[patch."https://github.com/sqlpxc/riv"]
riv-hybrid = { path = "../../riv/hybrid" }
riv-gpu = { path = "../../riv/gpu" }
```

Run `cargo check --manifest-path src-tauri/Cargo.toml` to update the lockfile. With a local override, web builds and tests compile `riv-web` from that checkout instead of downloading it, so first run `rustup target add wasm32-unknown-unknown`. Remove the override and run the same Cargo command again to restore the Git revision before committing or building a Docker image.

Test native support with `cargo test --manifest-path src-tauri/Cargo.toml --lib ::riv` and browser decoding with `npm test`. On Windows x64 with AV1, HEVC and H.264 NVENC, run `cargo test --manifest-path src-tauri/Cargo.toml --lib host::encoder::riv::gpu::tests -- --ignored --test-threads=1`. The quality panel shows `D3D11 + NVENC` followed by the negotiated video codec for the accelerated path or `OpenH264` for software. On multi-GPU systems this depends on the adapter capturing the display.

### Windows notes

- The installer installs for all users and registers the system service, or installs just for the current user (see [Windows installation](usage.md#windows-installation)); its extra steps are in `client/src-tauri/windows/hooks.nsh`
- Remote terminals use Microsoft's redistributable [ConPTY](https://www.nuget.org/packages/Microsoft.Windows.Console.ConPTY/) (MIT). Before compilation, `tauri dev` and `tauri build` run `client/scripts/fetch-conpty.mjs`, which uses Windows' `tar.exe` to extract files into `client/src-tauri/windows/conpty/`. `windows/conpty.json` pins the version and SHA-256 of the package and each file. Bundling rechecks the files and fails if verification fails. Cached binaries work offline and aren't committed. For direct Cargo builds run `node scripts/fetch-conpty.mjs` in `client/` first; without those files the app falls back to the system ConPTY
- The virtual display driver (MttVDD, see [Virtual display](usage.md#virtual-display)) is in `client/src-tauri/windows/vdd/` and is packaged into `vdd\` in the install directory (`resources` in `tauri.windows.conf.json`). The files are taken unchanged from its release and carry its signature, so don't edit them; the `README.md` there explains how to update them
- The gamepad driver usbip-win2 (see [Gamepads](usage.md#gamepads)) goes into the installer as its own installer (about 25 MB), which isn't in the repository: before bundling, `tauri build` runs `client/scripts/fetch-usbip-win2.mjs` (`beforeBundleCommand` in `tauri.windows.conf.json`), which downloads the pinned release into `client/src-tauri/windows/usbip/` and checks its SHA-256 (only once; later builds reuse it). If the download fails, CI fails, while a local build only warns and produces an installer without usbip-win2 (which then doesn't offer it). The `README.md` there explains how to update it
- `npm run tauri build -- --no-bundle` only builds `airhand.exe`, but a release build refuses to run until installed
- The C runtime is statically linked, so the VC++ redistributable isn't needed
- Media Foundation is delay-loaded, so Windows N editions (without the Media Feature Pack) still run and use software encoding

### macOS notes

- For just the .app use `npm run tauri build -- --bundles app`; it is built for the machine's own architecture (arm64 on Apple silicon)
- The app is only ad-hoc signed, not notarized: a copy downloaded or AirDropped to another Mac won't open ("damaged" / "can't be verified"; right-click → Open doesn't help either), so run `xattr -dr com.apple.quarantine /Applications/Rete.app` once first
- macOS remembers granted permissions by code signature, and an ad-hoc signature changes with every build: after rebuilding, remove Rete in System Settings → Privacy & Security and grant the permissions again. For long-term use, put your own Developer ID in `signingIdentity` in `client/src-tauri/tauri.macos.conf.json`
- Bundles are signed with the Hardened Runtime, using the entitlements in `client/src-tauri/Entitlements.plist`. Without `com.apple.security.device.audio-input`, macOS denies the microphone silently, without asking
- macOS usage descriptions are split between `client/src-tauri/Info.base.plist` (common keys) and `client/src-tauri/Info.<profile>.plist` (`full` includes screen/system-audio capture, `controller` has only microphone/camera, `agent` has no usage descriptions). Release bundles merge the base file with the profile extension selected by `bundle.macOS.infoPlist`. Tauri's development codegen embeds only `src-tauri/Info.plist` and ignores `bundle.macOS.infoPlist`, so `build.rs` merges the base and active profile into that fixed path before compilation and the generated file is gitignored. Direct `cargo run` invocations therefore need the matching profile feature (for example `cargo run --features profile-controller`) to embed the right usage descriptions; `npm run tauri dev` resolves and forwards the profile for you

## Android (APK)

Requirements: JDK 17 or later (the one bundled with Android Studio works), the Android SDK (platform 35) and NDK 27, Rust's Android targets and [cargo-ndk](https://github.com/bbqsrc/cargo-ndk):

```bash
# sdkmanager from the Android SDK (or tick them in Android Studio's SDK Manager)
sdkmanager "platforms;android-35" "build-tools;36.0.0" "ndk;27.2.12479018"
rustup target add aarch64-linux-android armv7-linux-androideabi x86_64-linux-android
cargo install cargo-ndk
```

Build in `android/`. Gradle uses cargo-ndk to build the Rust core in `android/native`, including the native terminal emulator. No desktop client dependencies are needed. As on the desktop, the server address and fingerprint are compiled-in defaults that can be changed later in the app's Settings.

Windows (PowerShell):

```powershell
cd android
# tell Gradle where the Android SDK is (or set ANDROID_HOME)
"sdk.dir=C\:/Users/<you>/AppData/Local/Android/Sdk" | Out-File -Encoding ascii local.properties
$env:RETE_SERVER    = "relay.example.com:4433"
$env:RETE_SERVER_FP = "<server certificate fingerprint>"
./gradlew assembleRelease
```

macOS / Linux:

```bash
cd android
export ANDROID_HOME=~/Library/Android/sdk   # usually ~/Android/Sdk on Linux
export RETE_SERVER=relay.example.com:4433
export RETE_SERVER_FP=<server certificate fingerprint>
./gradlew assembleRelease
```

This produces `android/app/build/outputs/apk/release/Rete-<version>-release.apk` (~12 MB, arm64-v8a / armeabi-v7a / x86_64).

- One APK for phones and TVs (Android 7.0 or later); `-Prete.abis=arm64-v8a` builds just one CPU type, faster and smaller
- **Signing**: with `RETE_KEYSTORE` (plus `RETE_KEYSTORE_PASSWORD`, `RETE_KEY_ALIAS`, `RETE_KEY_PASSWORD`) set, the APK is signed with your key; otherwise with this machine's debug key, which still installs fine. For APKs you hand out and update over time, always use the same key of your own
- `./gradlew assembleDebug` builds a debug version (package `app.airhand.android.debug`, installable next to the release)
- A malformed fingerprint fails the build (same rule as the desktop)

## Build and signing setting aliases (M2 decision A)

For one major release, build/signing/update settings accept the new `rete.*`
Gradle properties and `RETE_*` environment variables first, with the legacy
`airhand.*` / `AIRHAND_*` names kept as fallback. Blank values are ignored
(treated as unset) at every step. For each setting the resolution order is:
`rete.<name>` Gradle property, `RETE_<ENV>` environment variable,
`airhand.<name>` Gradle property, `AIRHAND_<ENV>` environment variable.

| Setting | New Gradle property | New environment variable | Legacy fallback |
|---|---|---|---|
| Keystore path | `rete.keystore` | `RETE_KEYSTORE` | `airhand.keystore` / `AIRHAND_KEYSTORE` |
| Keystore password | `rete.keystorePassword` | `RETE_KEYSTORE_PASSWORD` | `airhand.keystorePassword` / `AIRHAND_KEYSTORE_PASSWORD` |
| Key alias | `rete.keyAlias` | `RETE_KEY_ALIAS` | `airhand.keyAlias` / `AIRHAND_KEY_ALIAS` |
| Key password | `rete.keyPassword` | `RETE_KEY_PASSWORD` | `airhand.keyPassword` / `AIRHAND_KEY_PASSWORD` |
| Default server | `rete.server` | `RETE_SERVER` | `airhand.server` / `AIRHAND_SERVER` |
| Server fingerprint | `rete.serverFp` | `RETE_SERVER_FP` | `airhand.serverFp` / `AIRHAND_SERVER_FP` |
| Update repository | `rete.updateRepo` | `RETE_UPDATE_REPO` | `airhand.updateRepo` / `AIRHAND_UPDATE_REPO` |
| Update public key | `rete.updatePublicKey` | `RETE_UPDATE_PUBLIC_KEY` | `airhand.updatePublicKey` / `AIRHAND_UPDATE_PUBLIC_KEY` |
| Rust ABI list | `rete.abis` | `RETE_ABIS` | `airhand.abis` / `AIRHAND_ABIS` |
| Update profile override | `rete.updateProfile` | `RETE_UPDATE_PROFILE` | `airhand.updateProfile` / `AIRHAND_UPDATE_PROFILE` |
| Base identity path | `rete.buildIdentity` | `RETE_BUILD_IDENTITY` | `airhand.buildIdentity` / `AIRHAND_BUILD_IDENTITY` |
| White-label plan path | `rete.whiteLabelPlan` | `RETE_WHITE_LABEL_PLAN` | `airhand.whiteLabelPlan` / `AIRHAND_WHITE_LABEL_PLAN` |

The update signing script (`.github/scripts/sign-update.mjs`) reads
`RETE_UPDATE_PUBLIC_KEY`, `RETE_UPDATE_PRIVATE_KEY`, `RETE_UPDATE_REPO`,
`RETE_WHITE_LABEL_CONFIG`, `RETE_PROFILE` and `RETE_BUILD_PROFILE` before the
legacy `AIRHAND_*` names; conflicting profiles still fail the build, and blank
new names fall back to the legacy names. `release.yml` resolves the same
`RETE_*` repository variables and secrets first with the existing `AIRHAND_*`
fallback, and accepts `RETE_ANDROID_KEYSTORE_BASE64`,
`RETE_ANDROID_KEYSTORE_PASSWORD`, `RETE_ANDROID_KEY_ALIAS` and
`RETE_ANDROID_KEY_PASSWORD` before the existing `ANDROID_KEYSTORE_*` /
`ANDROID_KEY_*` secrets. Existing legacy secret-only setups continue to work.

Key material, the Android keystore/certificate and Desktop/iOS signing
identities are unchanged by the aliases; do not move signing key material into
the repository or docs. The Gradle resolver contract is exercised against real
Gradle properties/environment variables by
`node --test scripts/mobile/white-label-config.test.mjs`; update signing and
release workflow aliases are covered by
`node .github/scripts/sign-update.test.mjs`.

## Internal identifier classification (M2 decision C)

The M2 internal-identifier decision keeps wire-frozen and persisted OS
identifiers legacy while renaming process-local and test-only names:

- **Wire-frozen (unchanged):** ALPN `airhand/1` and `airhand-direct/1`, Noise
  prologue, pairing/PAKE identities, session key labels and safety-code
  derivations, and persisted DPAPI entropy strings.
- **Process-local thread names (renamed):** thread names created by the
  desktop client, Android/Kotlin, iOS, the mobile Rust runtime and the server
  code worker now use `rete-*` (`rete-config`, `rete-clipboard`, `rete-wayland`,
  `rete-virtual-display`, `rete-privacy-input`, `rete-privacy-screens`,
  `rete-mic`, `rete-audio`, `rete-inject`, `rete-clipfiles`, `rete-receive`,
  `rete-session`, `rete-terminal`, `rete-rt`, `rete-codes`, and the rest of the
  `rete-*` thread names). They are process-local only; no wire or persisted
  state changes. Crash-log/tombstone test fixtures assert the new names.
- **Test/e2e-only markers (renamed):** `airhand-truecolor`, `airhand-begin`
  and `airhand-done` became `rete-truecolor`, `rete-begin` and `rete-done` in
  the terminal/e2e tests only; there are no production occurrences.
- **Persisted OS-visible identifiers (kept legacy during M2):**
  `virtual_device_identifier` / app-info value `airhand-virtual-display`,
  single-instance IPC names, service/pipe/event/registry names, Windows virtual
  display instance/record keys, installer/FUSE/helper paths, macOS AWDL helper
  labels, device product names and install paths retain their legacy `airhand`
  values until their upgrade/uninstall migration is approved. Their
  uninstall/upgrade handling must continue to recognize the legacy names.
