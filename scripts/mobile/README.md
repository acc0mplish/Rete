# Mobile / web platform identity (M2/M4)

The checked-in `client/build-identity.json` is the base identity source
consumed for Android, iOS and the web console through
`scripts/mobile/white-label-config.mjs`. The white-label build plan emitted by
`rete-white-label-build` is the configurable overlay for branded builds.
Base builds leave the plan unset and derive the current `Rete` product/update
values plus the legacy D1 package identifiers from
`client/build-identity.json`; changing that file changes the resolved base
defaults for every platform. `crates/rete-module/src/entitlement/white_label.rs`
still duplicates these base values as `BASE_*` constants and must stay
synchronized until M2-05 derives or checks them.

The shared resolver `scripts/mobile/white-label-config.mjs` loads the base
identity when no plan is supplied and validates the strict W3 schema (empty
files, malformed JSON, missing/unknown fields, unsupported schema versions and
invalid field formats fail with an explicit error). A supplied plan overrides
the base fields. Use `--base-identity PATH` or `RETE_BUILD_IDENTITY` (legacy
`AIRHAND_BUILD_IDENTITY` fallback) to point at a different base identity
document. Resolver environment settings use `RETE_*` primary names with
one-major `AIRHAND_*` fallback; blank primary values fall back to legacy. CLI value options (`--plan`,
`--base-identity`, `--stage-root`, `--assets-dir`, `--root`, `--field`) are
parsed strictly: a missing or blank value (for example `--plan ""`) fails with
a usage error instead of silently falling back to base identity or staging
defaults.

## Produce a plan

The plan is the JSON written by the M4 loader (for example through
`node client/scripts/build-profile.mjs --white-label <config.json>`, or):

```bash
cargo run --quiet --manifest-path crates/rete-entitlement/Cargo.toml \
  --bin rete-white-label-build -- \
  --config path/to/white-label.json \
  --root path/to/config-dir \
  --plan-out path/to/plan.json \
  --assets-out path/to/assets \
  --tauri-out path/to/tauri.conf.json
```

Keep the emitted `assets/` directory next to `plan.json` (or set
`RETE_WHITE_LABEL_ASSETS_DIR`, legacy `AIRHAND_WHITE_LABEL_ASSETS_DIR`). `scripts/mobile/white-label-config.mjs`
resolves `assets/<assets.iconFile>` and the optional logo, or falls back to
`iconAsset` / `logoAsset` under `RETE_WHITE_LABEL_ROOT` (legacy
`AIRHAND_WHITE_LABEL_ROOT`). Mobile builds stage
both assets into `.png` slots, so the resolver validates PNG magic bytes and
fails explicitly for other formats. Plan values reject Xcode variable-expansion
syntax (`$(VAR)` / `${VAR}`), and `displayName` must not start with Android's
`@` / `?` resource-reference prefixes. Plan validation also mirrors the Rust
loader and updater contract: `brandId` and `profile` must be valid,
`updateChannel` must have the form `{stable|prerelease}-{brandId}-{profile}`,
`updateAssetName` must include `{brand}`, `{profile}`, `{version}` and
`{target}` once each with name-separated `{brand}` / `{profile}` placeholders,
and `updateSigningKeyId` must be 32 hex characters and not all zeros.

## Android

Point Gradle at the plan with either the property or the environment variable:

```bash
cd android
./gradlew assembleRelease -Prete.whiteLabelPlan=/abs/path/to/plan.json
# or
RETE_WHITE_LABEL_PLAN=/abs/path/to/plan.json ./gradlew assembleRelease
```

`android/app/build.gradle.kts` reads `applicationId`, `displayName` (emitted as
`app_name`), `defaultServer` (an explicit `-Prete.server` / `RETE_SERVER` still
wins; legacy `-Pairhand.server` / `AIRHAND_SERVER` accepted for one major),
`brandId`, `dataPath`, `serviceIdentifier`,
`virtualDeviceIdentifier`, the plan update metadata (`BuildConfig.UPDATE_CHANNEL`,
`UPDATE_PROFILE`, `UPDATE_ASSET_NAME`, `UPDATE_SIGNING_KEY_ID`) and the plan icon
(generated launcher/adaptive icon overlay). For base builds the same values
come from `client/build-identity.json` and the compiled update profile through
the resolver; `BuildConfig.UPDATE_PROFILE` comes from `RETE_PROFILE` /
`RETE_BUILD_PROFILE` (legacy `AIRHAND_PROFILE` / `AIRHAND_BUILD_PROFILE`
fallback; allowed: `full`, `controller`, `agent`; default `full`; invalid or
conflicting values fail the build). `-Prete.updateProfile` or
`RETE_UPDATE_PROFILE` (legacy `airhand.*` / `AIRHAND_*` accepted) can also set
the profile explicitly and must agree with the environment inputs.
`RETE_UPDATE_REPO`, `RETE_UPDATE_PUBLIC_KEY` (legacy `AIRHAND_*` fallback) and
the server fingerprint are not part of the identity document and remain
environment variables. Android builds (base and white-label) need Node.js on
`PATH` (or set `RETE_NODE`, legacy `AIRHAND_NODE`) to resolve the identity;
`-Prete.buildIdentity` / `RETE_BUILD_IDENTITY` (legacy fallback) can override
the base document path. All `rete.*` Gradle properties and `RETE_*` environment
variables are primary with one-major `airhand.*` / `AIRHAND_*` fallback.

## iOS

```bash
RETE_WHITE_LABEL_PLAN=/abs/path/to/plan.json ios/scripts/build-ipa.sh
# simulator helper
RETE_WHITE_LABEL_PLAN=/abs/path/to/plan.json ios/scripts/sim-run.sh
```

The scripts always ask `scripts/mobile/white-label-config.mjs` for `xcodebuild`
settings (base `client/build-identity.json` or a white-label plan) and stage the
branded `WhiteLabelIcon` / `WhiteLabelLogo` asset catalog entries before
`xcodegen generate`. Command-line overrides supply `RETE_BUNDLE_ID`, `RETE_DISPLAY_NAME`,
`RETE_DATA_PATH`, `RETE_BRAND_ID`, `RETE_LOGO_NAME`, the update metadata
(`RETE_UPDATE_CHANNEL`, `RETE_UPDATE_PROFILE`, `RETE_UPDATE_ASSET_NAME`,
`RETE_UPDATE_SIGNING_KEY_ID`) and the app icon name; the same values are also
emitted under legacy `AIRHAND_*` setting names for one major. Base builds
derive `RETE_UPDATE_PROFILE` from `RETE_PROFILE` / `RETE_BUILD_PROFILE`
(legacy `AIRHAND_*` fallback; allowed: `full`, `controller`, `agent`; default
`full`; invalid or conflicting values fail the build), which becomes
`ReteUpdateProfile` in Info.plist.
`ios/project.yml` keeps matching base values only as a fallback for opening the
project directly with `xcodegen generate`; the build scripts override them from
`client/build-identity.json` or the plan. An explicit `RETE_SERVER` (legacy `AIRHAND_SERVER` fallback) still
wins over the identity default server. App Group identifiers and code signing
are not derived from the identity document yet.

## Web console

Build the console UI from the same plan and point the server at it:

```bash
# Vite embeds branding from the plan emitted at client/src-tauri/gen/white-label/plan.json
node client/scripts/build-profile.mjs --white-label path/to/white-label.json
RETE_WHITE_LABEL_PLAN="$PWD/client/src-tauri/gen/white-label/plan.json" \
  RETE_WEB_ROOT=client/dist web/target/release/rete-web
```

`web/src/branding.rs` reads `RETE_WHITE_LABEL_PLAN` (legacy
`AIRHAND_WHITE_LABEL_PLAN` fallback) at startup for the
`appInfo` identity (`productName`, `bundleId`, `applicationId`, `dataPath`,
`serviceIdentifier`, `virtualDeviceIdentifier`, `brandId`, `defaultServer`),
the update metadata, the console hostname (`<displayName> Web`, unless
`RETE_NAME` legacy `AIRHAND_NAME` is set) and the default server (unless
`RETE_SERVER` legacy `AIRHAND_SERVER` is set).
With no plan it derives the same base values from the embedded
`client/build-identity.json`, so the web console does not duplicate base
identifiers or the default server. For Docker, mount the plan file into the
container and set `RETE_WHITE_LABEL_PLAN`; build the UI with the same plan or
bake the branded `client/dist` into the image.

## Verification

```bash
node --test scripts/mobile/white-label-config.test.mjs
python3 scripts/string_guard.py
bash -n ios/scripts/build-ipa.sh ios/scripts/sim-run.sh
```

Remaining hardcoded sites outside the base identity and plan: release artifact
names (base releases use profile-qualified `Rete_<version>_<profile>_<platform>...`
with byte-identical legacy `Airhand_<version>_<profile>_<platform>...` and,
for `full`, `Airhand_<version>_<platform>...` aliases, and Android
`archivesName`), `RETE_UPDATE_REPO` / `RETE_UPDATE_PUBLIC_KEY` environment
variables (legacy `AIRHAND_*` fallback), iOS App Group identifiers, URL scheme
`airhand` and `ios/project.yml` fallback defaults for direct Xcode use, Android
`namespace`, debug applicationId suffix, TV banner and in-app icon drawables,
web auth realm and log text, and Wire-protocol strings (frozen by design).
Base mobile builds resolve the update profile from `RETE_PROFILE` /
`RETE_BUILD_PROFILE` (legacy `AIRHAND_*` fallback; `full` by default; allowed
values are `full`, `controller` and `agent`); the resolver emits `profile` and
`RETE_UPDATE_PROFILE` (plus legacy `AIRHAND_UPDATE_PROFILE`), and Android/iOS
update identities validate the base profile allowlist fail-closed, render
`{profile}` and accept the legacy profile-less name only for the `full`
profile. White-label plans keep their brand/profile/channel binding and
profile-qualified asset template.

Coverage and known limitations:

- `scripts/mobile/white-label-config.test.mjs` tests the Node resolver output
  only and is not wired into CI; run it manually as above.
- Android Gradle and iOS/Xcode consumer wiring is not build-tested in CI. Only
  the release workflow exercises actual Gradle/Xcode builds, and no CI check
  asserts the generated BuildConfig or Info.plist identity values.
- `ios/project.yml` keeps matching base defaults only as a fallback for direct
  Xcode use; App Group `group.app.airhand.ios` and URL scheme `airhand` are not
  derived from the identity document.
- `docs/building.zh-CN.md` is stale after the base identity change (it lacks
  the build-identity section; kept out for the #39/string-guard baseline
  process). Do not add Chinese lines without checking the guard baseline.
