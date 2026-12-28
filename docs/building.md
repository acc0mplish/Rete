# Building

[← Back to README](../README.md)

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

Set them at build time with the `RETE_SERVER` and `RETE_SERVER_FP` environment variables, or change the default server in `client/build-identity.json`:

- Without `RETE_SERVER` the client connects to the `default_server` in `client/build-identity.json` (`127.0.0.1:7383` by default)
- A malformed fingerprint (it must be 64 hex digits; `:` and spaces are allowed) fails the build
- These are only defaults: once installed, `server` and `server_fp` in `config.toml` override them (also editable in the console by clicking the server status, see [Configuration file](usage.md#configuration-file)). An invalid `server_fp` there refuses every connection rather than turning verification off

> [!NOTE]
> When `RETE_SERVER_FP` is empty the client remembers the server's certificate on its first connection (`[server_trust]` in `config.toml`) and refuses a different one later (trust on first use; the console's server panel shows "Trust on first use"). Only that first connection is unprotected against a man in the middle, so pin the fingerprint for releases. If the server's certificate changes on purpose, enter the new fingerprint in the console's server panel, or delete `[server_trust]` from `config.toml`.

### Desktop build identity

The base desktop product identity comes from one checked-in document, `client/build-identity.json`: product name, bundle identifier, app-info identifiers (`application_id`, `data_path`, `service_identifier`, `virtual_device_identifier`), default server, update channel prefix and the update asset name template. `client/src-tauri/build.rs` and `client/scripts/white-label-tauri.mjs` validate it strictly at build time and derive the Tauri product name/identifier override and Rust build constants from it. A white-label build setting (`RETE_WHITE_LABEL_CONFIG`) is layered on top and takes precedence for its brand fields. The Rust `BASE_*` constants in `crates/rete-module/src/entitlement/white_label.rs` still duplicate these base values and must stay synchronized until M2-05 derives or checks them.

`client/src-tauri/tauri.conf.json` keeps matching `productName`/`identifier` fallback values for direct Tauri CLI invocations that don't pass the generated override (for example `tauri info` or a bare `tauri build`; Tauri's config requires `identifier`). These fallbacks are duplicated for CLI compatibility and kept in sync with `client/build-identity.json` by the Node tests; `client/build-identity.json` remains the single build-time source.

Use `npm run tauri build` / `npm run tauri dev` (the wrapper script) rather than invoking the Tauri CLI directly, so the generated identity override is passed to the CLI. Other CLI subcommands read the static fallbacks.

Desktop profile builds (`full`, `controller`, `agent`) use one authoritative profile across Rust, the frontend bundle and the macOS plist. The Tauri wrapper loads the white-label plan first, so its profile wins; otherwise it reads Cargo profile features from `-f` / `--features` (including equals forms such as `--features=profile-agent`) and `RETE_PROFILE` / `RETE_BUILD_PROFILE`. Conflicts between these inputs fail the build instead of mixing a full Rust binary with an agent frontend or plist. The wrapper activates the matching Cargo feature when needed, sets the frontend profile environment, and writes any macOS `Info.<profile>.plist` override JSON under `client/src-tauri/gen/profile/` (used only for macOS `build`/`dev`; Windows and Linux builds receive no macOS plist override). `scripts/build-profile.mjs` uses the same profile resolution rules. If a direct Cargo invocation enables both `profile-controller` and `profile-agent`, the build script resolves `agent` (matching the `client/src-tauri/src/lib.rs` stubs) for `BASE_PROFILE` and the generated macOS plist selection.

### 데스크톱 패키지 구성 및 오프라인 고지

데스크톱 릴리스에는 프로필별 모듈·역할·버전과 동봉 고지 원문을 담은
`rete-package-notices.html`이 앱 프런트엔드 자산으로 포함됩니다. 설치 전에 검토하려면
릴리스에서 해당 설치 파일과 이름이 같은 `<설치 파일명>.notices.html`을 받아
브라우저에서 엽니다. HTML과 고지 원문은 인터넷 연결 없이 열립니다.
Windows 드라이버 고지는 선택 설치 여부와 무관하게 유지됩니다.
전체 작업공간 의존성은 기존 CycloneDX SBOM에서 확인합니다.

일반 로컬 빌드는 고지를 생성하지 않습니다. 데스크톱 패키지에 고지를 넣으려면
빌드 명령에만 `RETE_PACKAGE_NOTICES=1`을 지정합니다. 빌드 스크립트가 Tauri 대상
플랫폼과 최종 프로필로 고지를 `dist`에 직접 생성하고 검증합니다.
고지 생성·검증에는 Python 3.11 이상과 체크아웃된 소스가 필요합니다.

릴리스에서 사용하는 `client/public/rete-package-notices.html`이 남아 있으면
웹 빌드는 중단됩니다. 데스크톱 빌드도 현재 프로필·플랫폼·버전·원문과 다르면
중단됩니다. 이전에 생성한 파일을 삭제한 뒤 다시 빌드하세요.

Linux controller 예시입니다. 마지막 명령으로 번들을 별도 재검증할 수 있습니다.

```sh
export RETE_PROFILE=controller RETE_BUILD_PROFILE=controller
(cd client && RETE_PACKAGE_NOTICES=1 npm run tauri build)
python3 scripts/ci/generate_sbom.py --profile "$RETE_PROFILE" --platform linux \
  --validate-notices client/dist/rete-package-notices.html --frontend-dist client/dist
```

기본 및 화이트라벨 릴리스는 데스크톱 산출물을 다운로드한 뒤, 업데이트 매니페스트에
서명하기 전에 설치 파일과 고지 파일을 검증합니다. 검증이 실패하면 해당 게시 작업이
중단됩니다. 기본 릴리스의 Downloads 표에는 데스크톱 설치 파일 5개의 고지 링크가 있습니다.

로컬에서는 릴리스 태그를 체크아웃한 저장소 루트에서, 검사할 릴리스의
설치 파일과 고지 파일을 `dist/`에 함께 둡니다. `RETE_PROFILE`에는 빌드 프로필을,
`VERSION`에는 `v`를 뺀 릴리스 버전을 지정합니다(예: `0.4.0-rc.1`).

```sh
python3 scripts/ci/check_release_notices.py --dist dist --profile "$RETE_PROFILE" --version "$VERSION"
```

화이트라벨 산출물을 검사할 때는 위 명령에
`--brand-config "$RETE_WHITE_LABEL_CONFIG"`를 추가하고, 빌드에 사용한 설정 파일을 지정합니다.

Windows 로컬 빌드에서 usbip-win2 다운로드가 생략되면 해당 고지는 그대로 포함됩니다.
릴리스의 기존 다운로드 게이트는 usbip-win2 다운로드 실패 시 빌드를 중단합니다.

데스크톱 앱의 **설정 → 앱 정보 → 패키지 구성 및 고지**를 펼치면 앱과 같은 출처에
동봉된 `./rete-package-notices.html`을 읽습니다. 요청과 본문 읽기는 합쳐서 최대
10초까지 기다립니다. 읽기에 실패하면 같은 화면의 **다시 시도**(**Retry**)를
누릅니다. 브라우저에서 사용하는 웹 앱에는 이 항목이 표시되지 않습니다.

실제 설치본을 확인하려면 고지를 포함해 빌드한 기본 및 화이트라벨 패키지를 각각
설치합니다. 인터넷 연결을 차단한 상태에서 앱 정보의 제품명이 각 빌드 설정과
일치하는지 확인하고, 창을 좁혀 긴 브랜드명과 라이선스 원문을 읽을 수 있는지
확인합니다. 고지를 펼쳐 설치본에 해당하는 프로필·플랫폼과 고지 원문이 표시되는지
확인합니다.

프런트엔드에서는 Chrome의 합성 데스크톱 앱 정보 화면을 320px 폭으로 열어 긴
브랜드명과 고지 목록을 확인합니다. 로컬 고지 응답만 한 번 실패시킨 뒤 **다시 시도**로
복구되는지, 고지에 포함된 외부 리소스 참조가 요청을 일으키지 않는지 확인합니다.
이 검사는 프런트엔드 동작을 다루며, 실제 OS 설치와 패키지 동봉 여부는 설치본에서
별도로 확인합니다.


#### macOS 앱 번들에서 오프라인 고지 열기

Finder에서 기본 빌드는 `Rete.app`, 화이트라벨 빌드는 해당 브랜드명의 `.app`을
Control-클릭하고 **패키지 내용 보기**를 선택합니다. `Contents`의 `Resources` 폴더에서
`rete-package-notices.html`을 브라우저로 엽니다. 앱 실행이나 인터넷 연결 없이 읽을 수
있습니다. 앱을 실행 중이면 **설정 → 앱 정보 → 패키지 구성 및 고지**에서도 같은
원문을 읽을 수 있습니다. 설치 전에 보려면 릴리스의 `<설치 파일명>.notices.html`을
미리 내려받아 오프라인에서 엽니다.

릴리스 전에는 기본과 화이트라벨 `.app`을 각각 별도의 임시 폴더로 복사합니다.
브라우저의 네트워크를 차단한 상태에서 Finder로 각 복사본의 고지를 열고, 로컬
`file://` 페이지에서 해당 설치본의 프로필, 플랫폼, 고지 원문을 읽을 수 있는지
확인합니다. 빌드에 사용한 소스 체크아웃의 루트에서 아래 명령으로 번들 안 파일과
생성 원문의 바이트 일치도 확인합니다.

```sh
python3 scripts/ci/check_macos_notices.py \
  --bundle-dir client/src-tauri/target/release/bundle/macos --profile full
```

`--bundle-dir`에는 `.app` 하나가 직접 들어 있는 상위 폴더를 지정합니다. 위 경로는
기본 로컬 빌드 예시입니다. 대상을 명시한 빌드는 `target/<target>/release/bundle/macos`를,
복사본을 검사할 때는 각 임시 폴더를 지정합니다. 화이트라벨은 브랜드 앱의 폴더에서
같은 명령을 실행합니다. `--profile`에는 각 앱의 실제 빌드 프로필(`full`,
`controller`, `agent`)을 넣습니다.

`RETE_PACKAGE_NOTICES=1` 지정과 고지 스테이징이 모두 없는 일반 개발 빌드에는 이
리소스가 빠질 수 있습니다. 위 검사는 고지의 포함 여부와 내용만 확인하며, 코드 서명,
공증, Gatekeeper에서의 실행 가능 여부는 별도 검증 대상입니다.

### Updates

Which GitHub repository's Releases a client checks for [updates](usage.md#updates) is set at build time with the `RETE_UPDATE_REPO` environment variable (`owner/repo`), the same for desktop, Android and iOS. The release workflow (`.github/workflows/release.yml`) sets it to the repository itself, so released clients update from [sqlpxc/rete](https://github.com/sqlpxc/rete/releases) (a fork's own releases when run in a fork).

Without it the client doesn't check for updates and has no update options: released packages have the publisher's relay server compiled in, so a client you built for your own server would end up connected to someone else's server after updating from the official releases. To publish updates for your own builds, run the release workflow in your fork (push a tag); clients look for profile-qualified `Rete_<version>_<profile>_<platform>` files (see the top of release.yml). A malformed value fails desktop and Android builds (iOS treats it as unset). Android updates must always be signed with the same key, or the system refuses to install them.

Base update assets include the compiled build profile from `update_asset_name` (`Rete_{version}_{profile}_{target}`; profiles are `full`, `controller` and `agent`), so a controller or agent release cannot overwrite a full release. Desktop and mobile updaters select only assets for their compiled profile; the `full` profile uses `Rete_{version}_full_{target}` and there is no profile-less legacy alias. Mobile builds resolve that profile from `RETE_PROFILE` / `RETE_BUILD_PROFILE` (default `full`; invalid or conflicting values fail the build), emit it as Android `BuildConfig.UPDATE_PROFILE` and iOS `ReteUpdateProfile`, and fail closed on values outside `full` / `controller` / `agent`. The signed manifest is `Rete-update.json` and uses `rete-update-v1` as its only format string. Base manifests keep that unbranded payload shape (`format`, `repo`, `version`, `prerelease`, `assets`); base clients reject payloads carrying `brand_id`, `profile`, `channel` or `signing_key_id`, and bind the profile only through the profile-qualified asset name. White-label manifests keep their brand/profile/channel/signing-key bindings unchanged, with channels in `{stable|prerelease}-{brand}-{profile}` form. The workflow sets `RETE_PROFILE` and `RETE_BUILD_PROFILE` (`full` by default); profile-specific release jobs override both together so each publishes without colliding. A template without `{profile}` remains valid for custom builds.

#### Enabling update proxies on desktop and Android

Generate a **dedicated update signing key** once per publisher from the repository root. This writes the private key outside the repository without overwriting an existing file and prints only the public key:

```sh
node .github/scripts/sign-update.mjs keygen ../rete-update-private.pem
```

In the GitHub repository under **Settings → Secrets and variables → Actions**, set:

1. **Variable** `RETE_UPDATE_PUBLIC_KEY` to the single line of Base64 SPKI printed by the command. Desktop and Android embed it at build time. Local builds can use the environment variable of the same name.
2. **Secret** `RETE_UPDATE_PRIVATE_KEY` to the complete PEM file contents, including the delimiters and line breaks. Only the publishing step needs it. Keep a secure offline backup; never commit it or pass it to client builds. This key is separate from the APK signing key and relay certificate.

Before uploading, the workflow generates `Rete-update.json` and signs the UTF-8 bytes of `payload` (repository, version, pre-release flag, installer names, sizes and SHA-256 hashes) using ECDSA P-256 / SHA-256. Clients use the API for discovery only and verify the manifest before offering an update. Even a direct connection never falls back to GitHub digests if the manifest is missing or invalid.

Leaving both unset keeps direct-only updates with no proxy setting. A missing half or mismatched keys block publication. Bootstrap by installing a build with the public key directly or through a trusted channel. Keep the same pair for every release: replacing or losing the private key prevents installed clients from verifying future updates. Older builds still work directly; iOS is unchanged.

### Build

Windows (PowerShell):

```powershell
cd client
npm install
$env:RETE_SERVER    = "relay.example.com:7383"
$env:RETE_SERVER_FP = "<server certificate fingerprint>"
npm run tauri build
```

macOS / Linux:

```bash
cd client
npm install
export RETE_SERVER=relay.example.com:7383
export RETE_SERVER_FP=<server certificate fingerprint>
npm run tauri build
```

The output is under `client/src-tauri/target/release/`:

| System | Files |
|---|---|
| Windows | `bundle/nsis/Rete_<version>_x64-setup.exe`: the installer |
| macOS | `bundle/macos/Rete.app` (~8 MB), `bundle/dmg/Rete_<version>_<arch>.dmg` |
| Linux | `rete` (single file, ~10 MB; installed at `/usr/bin/rete`), `bundle/deb/Rete_<version>_amd64.deb` (pulls in the tray, audio and GStreamer dependencies) |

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
- `npm run tauri build -- --no-bundle` only builds `rete.exe`, but a release build refuses to run until installed
- The C runtime is statically linked, so the VC++ redistributable isn't needed
- Media Foundation is delay-loaded, so Windows N editions (without the Media Feature Pack) still run and use software encoding

### macOS notes

- For just the .app use `npm run tauri build -- --bundles app`; it is built for the machine's own architecture (arm64 on Apple silicon)
- Release packages are signed with a **Developer ID Application** identity, use **Hardened Runtime** with `client/src-tauri/Entitlements.plist`, are notarized with Apple's `notarytool`, and have tickets stapled to both the `.app` and `.dmg`. Gatekeeper accepts them on a clean Mac without the `xattr -dr` quarantine workaround
- `client/src-tauri/tauri.macos.conf.json` no longer hardcodes the ad-hoc `signingIdentity: "-"`. Tauri reads the identity from `APPLE_SIGNING_IDENTITY` (the release workflow injects the `RETE_MACOS_SIGNING_IDENTITY` secret there). A local build with no identity uses Tauri's default ad-hoc/unsigned signing, so a copy downloaded to another Mac may need `xattr -dr com.apple.quarantine /Applications/Rete.app`; for a local Developer ID build set `APPLE_SIGNING_IDENTITY="Developer ID Application: Example Corp (TEAMID)" npm run tauri build` with the certificate in your keychain
- macOS remembers granted permissions by code signature, and an ad-hoc signature changes with every build: after rebuilding, remove Rete in System Settings → Privacy & Security and grant the permissions again. A stable Developer ID identity keeps those grants across updates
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
$env:RETE_SERVER    = "relay.example.com:7383"
$env:RETE_SERVER_FP = "<server certificate fingerprint>"
./gradlew assembleRelease
```

macOS / Linux:

```bash
cd android
export ANDROID_HOME=~/Library/Android/sdk   # usually ~/Android/Sdk on Linux
export RETE_SERVER=relay.example.com:7383
export RETE_SERVER_FP=<server certificate fingerprint>
./gradlew assembleRelease
```

This produces `android/app/build/outputs/apk/release/Rete-<version>-release.apk` (~12 MB, arm64-v8a / armeabi-v7a / x86_64).

- One APK for phones and TVs (Android 7.0 or later); `-Prete.abis=arm64-v8a` builds just one CPU type, faster and smaller
- **Signing**: with `RETE_KEYSTORE` (plus `RETE_KEYSTORE_PASSWORD`, `RETE_KEY_ALIAS`, `RETE_KEY_PASSWORD`) set, the APK is signed with your key; otherwise with this machine's debug key, which still installs fine. For APKs you hand out and update over time, always use the same key of your own
- `./gradlew assembleDebug` builds a debug version (package `app.rete.android.debug`, installable next to the release)
- A malformed fingerprint fails the build (same rule as the desktop)

## Apple signing and notarization (M2-10)

Release artifacts are signed and verified; credentials are supplied only through
CI secrets or environment variables and are never committed to the repository or
copied into docs. The release workflow runs a preflight check
(`node scripts/signing/check-release-credentials.mjs macos` / `ios`) before each
Apple build, and **fails the release** when credentials are missing or partial
instead of silently publishing an ad-hoc/unsigned artifact.

### macOS Developer ID signing and notarization

- **Identity injection:** `client/src-tauri/tauri.macos.conf.json` has no ad-hoc
  default (`signingIdentity` was removed) and enables `hardenedRuntime: true`;
  `client/src-tauri/Entitlements.plist` is preserved. Tauri receives the identity
  from `APPLE_SIGNING_IDENTITY`, set by the release workflow from the
  `RETE_MACOS_SIGNING_IDENTITY` secret.
- **Secrets/variables contract (macOS):**
  - `RETE_MACOS_SIGNING_IDENTITY` — full `Developer ID Application: ... (TEAMID)` identity
  - `RETE_MACOS_CERTIFICATE_BASE64` — base64 of the Developer ID Application `.p12`
  - `RETE_MACOS_CERTIFICATE_PASSWORD` — `.p12` password
  - Notary credentials, either App Store Connect API key
    `RETE_NOTARY_KEY_P8_BASE64` + `RETE_NOTARY_KEY_ID` + `RETE_NOTARY_ISSUER_ID`,
    or Apple ID `RETE_NOTARY_APPLE_ID` + `RETE_NOTARY_PASSWORD` +
    `RETE_NOTARY_TEAM_ID`
  - Local alternatives: `RETE_NOTARY_KEY_P8_PATH`, `RETE_NOTARY_KEYCHAIN_PROFILE`,
    `RETE_MACOS_KEYCHAIN_PATH`
- **Keychain:** `scripts/signing/macos-keychain.sh` creates an ephemeral keychain
  under `$RUNNER_TEMP` (or `RETE_MACOS_KEYCHAIN_PATH`), decodes/imports the `.p12`,
  sets the key partition list, unlocks it for the build, adds it to the user
  search list/default, verifies the identity with
  `security find-identity -v -p codesigning`, and logs the certificate subject and
  `enddate`. The workflow deletes the keychain in an `always()` cleanup step.
- **Certificate expiry:** `security find-identity -v` only lists non-expired
  identities, so an expired Developer ID certificate fails the keychain step
  (and the script also checks `openssl x509 -checkend 0`). Renew the Developer ID
  Application certificate with the release team before expiry; Apple Developer
  Program membership and notary API keys/Apple ID app-specific passwords expire
  independently and must be rotated in GitHub secrets. Never commit a `.p12`,
  `.p8`, provisioning profile or password.
- **Nested signing order:** Signing is deterministic and nested-first because
  signing an outer bundle seals its nested code; re-signing a nested helper after
  the app invalidates the app signature. `scripts/signing/macos-sign-notarize.sh`
  1. signs every loose Mach-O executable/dylib/framework binary deepest-first
     (`codesign --force --sign <identity> --options runtime --timestamp`),
  2. signs embedded bundles (`.framework`, `.xpc`, `.appex`, `.app`, `.bundle`,
     `.plugin`) deepest-first,
  3. signs the `.app` itself with `--options runtime --timestamp --entitlements client/src-tauri/Entitlements.plist`,
  4. verifies the app signature/entitlements, zips the app, submits it with
     `xcrun notarytool submit --wait`, and staples the app with
     `xcrun stapler staple`/`validate`,
  5. creates the `.dmg` from the stapled app with `hdiutil`, signs the dmg,
     notarizes it with `notarytool`, staples/validates it,
  6. runs `scripts/signing/verify_macos_bundle.py` for
     `codesign --verify --deep --strict --verbose=2`,
     `codesign -dv --verbose=4` (Developer ID authority + Hardened Runtime),
     entitlement preservation, `spctl --assess --type execute --verbose=4`, and
     `xcrun stapler validate` on the app and dmg.
- On a failed notarization the script prints `xcrun notarytool log <id>` and
  fails the job. The release workflow applies this to every shipped macOS
  profile package (`RETE_PROFILE`: `full`, `controller`, `agent` as packaged by
  the profile release jobs).
- Local smoke check (signing only, no notarization):
  `scripts/signing/macos-sign-notarize.sh --app path/Rete.app --dmg dist/Rete.dmg --identity "Developer ID Application: ..." --keychain "$KEYCHAIN" --skip-notarize`

### iOS signed IPA

Release CI builds and publishes a **signed** IPA; see [iOS / iPadOS](ios.md#building)
for the build steps and verification details. The release job sets
`RETE_IOS_REQUIRE_SIGNING=1` and requires:

- `RETE_IOS_TEAM_ID`
- `RETE_IOS_SIGNING_IDENTITY` (`Apple Development: ...` for `development`;
  `Apple Distribution: ...` for `ad-hoc`, `app-store-connect` and `enterprise`)
- `RETE_IOS_SIGNING_CERTIFICATE_BASE64` + `RETE_IOS_SIGNING_CERTIFICATE_PASSWORD`
- `RETE_IOS_PROVISIONING_PROFILE_APP_BASE64` (app bundle id) and
  `RETE_IOS_PROVISIONING_PROFILE_BROADCAST_BASE64` (broadcast extension)
- `RETE_IOS_EXPORT_METHOD` — optional, defaults to `development`; allowed values
  are `development`, `ad-hoc`, `app-store-connect`, `enterprise`. App Store
  Connect upload is not performed by the workflow.

`ios/scripts/configure-signing.sh` creates a temporary keychain, installs and
validates both provisioning profiles (team, expiry, bundle id, App Group
`group.<bundle-id>`), and `ios/scripts/build-ipa.sh` uses manual signing with the
per-target `PROVISIONING_PROFILE_SPECIFIER` values from `ios/project.yml`.
The exported IPA is verified by `ios/scripts/verify_signed_ipa.py` before it is
copied to `dist/` as `Rete_<version>_<profile>_ios.ipa`.

## Build and signing settings (2026-12-27 full rename)

Build, signing and update settings use `rete.*` Gradle properties and `RETE_*`
environment variables only. There are no legacy aliases or fallbacks:

| Setting | Gradle property | Environment variable |
|---|---|---|
| Keystore path | `rete.keystore` | `RETE_KEYSTORE` |
| Keystore password | `rete.keystorePassword` | `RETE_KEYSTORE_PASSWORD` |
| Key alias | `rete.keyAlias` | `RETE_KEY_ALIAS` |
| Key password | `rete.keyPassword` | `RETE_KEY_PASSWORD` |
| Default server | `rete.server` | `RETE_SERVER` |
| Server fingerprint | `rete.serverFp` | `RETE_SERVER_FP` |
| Update repository | `rete.updateRepo` | `RETE_UPDATE_REPO` |
| Update public key | `rete.updatePublicKey` | `RETE_UPDATE_PUBLIC_KEY` |
| Rust ABI list | `rete.abis` | `RETE_ABIS` |
| Update profile override | `rete.updateProfile` | `RETE_UPDATE_PROFILE` |
| Base identity path | `rete.buildIdentity` | `RETE_BUILD_IDENTITY` |
| White-label plan path | `rete.whiteLabelPlan` | `RETE_WHITE_LABEL_PLAN` |

The update signing script (`.github/scripts/sign-update.mjs`) reads
`RETE_UPDATE_PUBLIC_KEY`, `RETE_UPDATE_PRIVATE_KEY`, `RETE_UPDATE_REPO`,
`RETE_WHITE_LABEL_CONFIG`, `RETE_PROFILE` and `RETE_BUILD_PROFILE`.
`release.yml` uses `RETE_*` repository variables and secrets, including
`RETE_ANDROID_KEYSTORE_BASE64`, `RETE_ANDROID_KEYSTORE_PASSWORD`,
`RETE_ANDROID_KEY_ALIAS` and `RETE_ANDROID_KEY_PASSWORD`.

Key material, the Android keystore/certificate and Desktop/iOS signing
identities are unchanged; do not move signing key material into the repository
or docs. The Gradle resolver contract is exercised against real Gradle
properties/environment variables by
`node --test scripts/mobile/white-label-config.test.mjs`; update signing and
release workflow settings are covered by
`node .github/scripts/sign-update.test.mjs`. Apple release signing uses
`RETE_MACOS_*`, `RETE_NOTARY_*` and `RETE_IOS_*` secrets only; its preflight
and shell contract tests are
`node --test scripts/signing/check-release-credentials.test.mjs` and
`python3 scripts/signing/test_signing_contracts.py`.

## Internal identifier classification (2026-12-27 full rename)

The 2026-12-27 full rename replaced every internal identifier with Rete names,
with no wire-frozen, persisted-OS or legacy exceptions:

- **Wire identifiers:** ALPN `rete/1` and `rete-direct/1`, Noise prologue
  `rete e2e 9`, pairing prefix `rete pairing 9`, PAKE identities
  `rete controller`/`rete host`, session key labels (`rete control datagram`,
  `rete control`, `rete video`, `rete bulk`, `rete files`, `rete audio`),
  safety-code `rete safety code`, and persisted DPAPI entropy strings
  (`rete control code secret v1`, `rete saved device code v1`,
  `rete host identity v1`, `rete pairing code v1`,
  `rete console identity v1`).
- **Process-local thread names:** all `rete-*` (`rete-config`,
  `rete-clipboard`, `rete-wayland`, `rete-virtual-display`,
  `rete-privacy-input`, `rete-privacy-screens`, `rete-mic`, `rete-audio`,
  `rete-inject`, `rete-clipfiles`, `rete-receive`, `rete-session`,
  `rete-terminal`, `rete-rt`, `rete-codes`, and the rest of the `rete-*`
  thread names).
- **Test/e2e-only markers:** `rete-truecolor`, `rete-begin` and `rete-done`.
- **Persisted OS-visible identifiers:** `virtual_device_identifier` /
  app-info value `rete-virtual-display`, single-instance IPC names
  (`rete.single-instance.*`, `Local\Rete.*`/`Global\Rete.*`), service/
  pipe/event/registry names (`Rete`, `rete.exe`, `Software\Rete`,
  `ROOT\RETEVIRTUALDISPLAY\0000`), installer/FUSE/helper paths
  (`/usr/bin/rete`, `rete-clip`, `app.rete.awdl`), macOS AWDL helper labels,
  device product names (`Rete Microphone`, `Rete Camera`, `Rete Screen`) and
  install paths. Upgrade/uninstall handling uses the same Rete names.
