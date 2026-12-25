# M2 rename gate preconditions (draft inventory)

- Status: precondition inventory only. No decision below is final or applied.
  The repository still uses the pre-gate `airhand` identifiers. All
  `PROPOSED default` entries are proposals, not decisions.
- Normative sources: PRD-1 0장 1항 (G1 rename gate), PRD-rest appendix E/F and
  20장, PRD-3 16장 M2 row, M0-issues 7장 (R3-M5/M6/M7).
- Code/config snapshot: commit `c9fb07c` (worktree agent branch).
- Legal and store confirmations are **user-owned and not verified** by this
  inventory or by repository tests.

## 1. Gate contract and current state

PRD-1 0장 1항 freezes the rename gate as a single, one-shot Rename to Rete
before M2 packaging. Before the gate all code identifiers (including new
crates) keep `airhand`; `rete-*` is post-gate. Gate conditions are:

1. PRD-rest appendix E replacement rows complete, with unresolved rows fixed
   only after the user decides their values.
2. Trademark and store confirmation complete (user-owned; see section 3).
3. M2 rebranding prerequisite: identifiers are read from one build setting
   only (`PRD-3` 16장, appendix F). Documented exceptions: wire strings stay
   frozen, environment variables are dual-read for one major release, and
   signing/derived domain strings are dual-accepted for one major release.

M2 gate evidence named in PRD-3 16장 includes artifact inspection (0 findings
for controller/agent/test builds), capability contract tests, rebranding data
migration verification, macOS notarization and iOS signing completion, and the
identifier single-source check.

Current factual gaps against that contract:

- Base builds have no single-source build setting. The base values are
  duplicated across `client/src-tauri/tauri.conf.json`, Cargo manifests,
  `android/app/build.gradle.kts`, `ios/project.yml`,
  `crates/airhand-module/src/entitlement/white_label.rs`,
  `client/src-tauri/src/build_info.rs`, release workflows, and CI/test scripts.
- The implemented white-label loader
  (`crates/airhand-entitlement/src/white_label*.rs`) and build wiring are
  desktop-only and optional (`AIRHAND_WHITE_LABEL_CONFIG`). Android, iOS, web,
  server, installer, and signing configuration do not consume a build setting.
- No CI check currently enforces identifier single-source completeness.
- macOS release bundles are ad-hoc signed and declared not notarized
  (`client/src-tauri/tauri.macos.conf.json`, `docs/building.md`,
  `.github/workflows/release.yml`). iOS release builds are unsigned/ad-hoc
  (`ios/scripts/build-ipa.sh`; release workflow does not set `TEAM_ID`).
- Android release signing falls back to a throwaway debug key when
  `ANDROID_KEYSTORE_BASE64` is absent (`.github/workflows/release.yml`).
- Base update asset names do not include a profile ID
  (`Airhand_<version>_<suffix>`); the white-label template does. R3-M5 records
  that the M2 profile-ID asset naming rule has no dedicated transfer issue.
- The audit log is already implemented at legacy `airhand` paths
  (`crates/airhand-audit/src/paths.rs`), so the appendix E "implemented after
  the gate" branch does not apply; a migration rule is required instead.
- Appendix E is incomplete/stale in places (section 7 and section 2.4).

## 2. Appendix E unresolved items and product decisions

Each subsection gives options, a clearly marked **PROPOSED default (not
applied)**, migration/backward-compatibility impact, and who must confirm.

### 2.1 App bundle ID / applicationId scheme (appendix E: 미결)

Current values: desktop `app.airhand.client` (`tauri.conf.json`), Android
`app.airhand.android` (`android/app/build.gradle.kts` namespace and
`applicationId`), iOS `app.airhand.ios` with `app.airhand.ios.broadcast` and
`app.airhand.ios.tests`, App Group `group.app.airhand.ios`, URL scheme
`airhand` (`ios/project.yml`). Appendix E lists iOS as `airhand.ios`·
`airhand_ios`; the actual bundle IDs are `app.airhand.ios*` (the Rust crate/lib
is `airhand-ios`/`airhand_ios`).

- Options:
  - A. Keep `app.airhand.*`, `group.app.airhand.ios`, and URL scheme `airhand`
    through the rename gate; rename display strings and internal code names.
  - B. Adopt Rete-branded IDs at the gate (for example the analogous
    `app.rete.client`, `app.rete.android`, `app.rete.ios`, `.broadcast`,
    `group.app.rete.ios`, URL scheme `rete`).
  - C. Dual-track: keep legacy IDs for existing stores/update channels and
    use Rete IDs for new listings.
- **PROPOSED default (not applied): A**, keep existing package/bundle IDs
  through M2 unless the user confirms Rete-branded store listings and accepts
  a package-identity migration. If B is selected, treat it as a separate
  one-time ID migration with explicit install/update instructions.
- Migration/back-compat impact: package IDs control desktop update identity
  (`client/src-tauri/src/update/install.rs` checks `BUNDLE_ID`), macOS data
  path (`config::path()` uses `BUNDLE_ID`), Android `RELEASE_PACKAGE`,
  Android update-install receiver, iOS App Group/signing/URL scheme, and store
  listings. Changing IDs means existing installs do not auto-update across
  IDs and app data stays in the old container unless migrated. Changing base
  IDs also requires updating `BASE_*` constants and white-label validation in
  `crates/airhand-module/src/entitlement/white_label.rs`.
- Confirm: user/product owner; store account owner (user-owned); tech owner
  for the migration path.

### 2.2 Server DB filename and migration (appendix E: 미결)

Current: default `airhand.db` next to the certificate (`server/src/main.rs`
`default_data_dir`/`AIRHAND_DB` default), schema `user_version` 3
(`server/src/codes.rs`), storing fixed codes, retired codes, and the server
key in `meta`; `AIRHAND_DB` overrides the path; `docs/deploy.md` documents
backing up `data/` and the SQLite `-wal`/`-shm` files.

- Options:
  - A. Rename the default to `rete.db` and run a one-time startup migration
    from legacy `airhand.db` when the new file is absent; fail closed or
    require operator action when both exist.
  - B. Keep `airhand.db` through M2 and rename only environment variables or
    documentation.
  - C. Keep both paths writable indefinitely.
- **PROPOSED default (not applied): A** (one-time copy/rename preserving the
  server key, fixed-code and retired-code tables; startup falls back to the
  legacy file only when the new file is absent and refuses to guess on
  conflict). C risks split-brain state.
- Migration/back-compat impact: opening a fresh database regenerates the
  server key and loses fixed/retired code bindings; migration must preserve
  bytes/tables and handle WAL/SHM. `AIRHAND_DB` remains an override. Docker
  `/data` volume paths in compose/docs change only if the filename changes.
- Confirm: user/product owner; deployment/ops owner; tech owner.

### 2.3 Audit log path (appendix E: 미결)

Current: `crates/airhand-audit/src/paths.rs` hardcodes
`%ProgramData%\airhand\audit.log`, `/Library/Application Support/airhand/audit.log`,
`/var/lib/airhand/audit.log`, and user-profile `<user data>/airhand/audit.log`,
with `audit.lock` and `grants.log` sidecars. PRD-3 11장 format/storage text
also names these `airhand` paths. Because implementation exists, appendix E's
"implemented after the gate -> define migration" branch applies.

- Options:
  - A. Switch to `rete` directories at the gate with a one-time migration:
    when the new path is absent and the legacy path exists, move/copy
    `audit.log`, `grants.log`, and lock state preserving bytes and OS
    permissions; when both exist, fail or require operator resolution.
  - B. Retain legacy `airhand` paths through M2 and defer the path decision.
  - C. Start a fresh chain at the new path and ignore legacy logs.
- **PROPOSED default (not applied): A**, with fail-closed handling of path
  conflicts and a normative PRD-3 path update when the decision is recorded.
  C leaves old 30-day retention data and the grant ledger outside the active
  chain.
- Migration/back-compat impact: audit storage is fail-closed for risky modules
  (`crates/airhand-audit/src/fail_closed.rs`); a wrong path/permission causes
  audit unavailability. Moving the log must preserve the hash chain and
  `grants.log`; renames across filesystems need careful copy + fsync + mode.
- Confirm: user/security owner; implementation owner.

### 2.4 Internal identifier wire exposure (appendix E: 미결)

Appendix E requires item-by-item wire-exposure classification before rename.
Current findings (`crates/airhand-proto/src/lib.rs`, desktop and mobile code):

| Identifier / group | Current location and exposure | Classification |
|---|---|---|
| `airhand/1`, `airhand-direct/1` | `crates/airhand-proto/src/lib.rs` `ALPN` and `DIRECT_ALPN` | Wire-frozen (direct ALPN is not listed in appendix E) |
| Noise prologue / pairing strings | `crates/airhand-proto/src/handshake.rs`; PRD-1 freezes them | Wire-frozen |
| `airhand.single-instance.{uid}`, `app.airhand.single-instance.{uid}`, `Local\Airhand.SingleInstance`, `Local\Airhand.Activate` | `client/src-tauri/src/single_instance.rs` | OS-local IPC only; mixed old/new versions do not coordinate |
| `airhand-clipfiles`, `airhand-virtual-display`, `airhand-privacy-input` (thread names) | desktop/Android thread builders | Process-local; not wire |
| `airhand-truecolor`, `airhand-begin`, `airhand-done` | only tests/e2e assertions (`host/terminal/*`, `e2e.rs`) | Test-only strings, not production identifiers |
| `airhand-virtual-display` (identifier value) | `BASE_VIRTUAL_DEVICE_IDENTIFIER` in `white_label.rs`; listed in app-info payload and web test | App-info/OS-visible; not network wire |
| Linux clipboard FUSE `FSName("airhand")`, mount dir `airhand-clip` | `client/src-tauri/src/clipfiles/linux.rs` | Local mount/FS label; user-visible in local paths |
| Windows virtual display instance/registry/path | `ROOT\AIRHANDVIRTUALDISPLAY\0000`, `SOFTWARE\Airhand\VirtualDisplay`, `%ProgramData%\<DATA_PATH>\VirtualDisplay`, installer `AIRHAND_VDDKEY` | Persisted OS state; installer/upgrade coupling |
| Windows service/pipe/event/registry names | service name from `SERVICE_IDENTIFIER`; display text `Airhand`, `Local\Airhand.Quit`, `\\.\pipe\airhand-host-*`, `\\.\pipe\airhand-clip-*`, `Software\Airhand` | OS-visible/installer/upgrade state; some hardcoded |
| macOS helper and device names | `app.airhand.awdl`, `/Library/PrivilegedHelperTools/app.airhand.awdl`, launchd plist/socket; `Airhand Microphone`, `Airhand Camera`, `Airhand Screen`; `TERM_PROGRAM=Airhand` | Persisted helper/OS-visible device names; user apps may select device names |
| `airhand` binary/install paths | `/usr/bin/airhand` in `linux/prerm`; `airhand.exe` in `windows/hooks.nsh`, `winsvc/*` | Installer/package path |


- Options:
  - A. Freeze all existing internal/system-visible identifiers through M2;
    rename only non-visible strings.
  - B. Rename every non-wire identifier at the gate with explicit
    compatibility detection/cleanup for persisted OS state.
  - C. Hybrid: keep wire-frozen constants frozen; rename process-local/test
    names; rename persisted OS-visible identifiers only with a defined
    upgrade/uninstall migration, otherwise record a deferral.
- **PROPOSED default (not applied): C**, with item-level classification signed
  off before edits. Do not rename `ALPN`/`DIRECT_ALPN`/Noise/pairing strings.
- Migration/back-compat impact: renamed Windows service/registry/virtual
  display/helper/FUSE/device names can leave orphaned system state or break
  upgrades/uninstallers unless old names are detected and cleaned up; mixed
  old/new single-instance processes may both start. Test-only names have no
  runtime impact.
- Confirm: tech owner for classification/migration; user for visible device
  and service names; PRD owner for frozen wire list.

### 2.5 Build signing settings (appendix E: 미결)

Current: Android Gradle properties `airhand.keystore`, `airhand.keyAlias`,
`airhand.keyPassword`, `airhand.keystorePassword`, `airhand.server`,
`airhand.serverFp`, plus `airhand.updateRepo`, `airhand.updatePublicKey`,
`airhand.abis` (`android/app/build.gradle.kts`); matching `AIRHAND_*`
environment variables. Desktop update signing uses
`AIRHAND_UPDATE_PUBLIC_KEY`/`AIRHAND_UPDATE_PRIVATE_KEY`; release CI uses
secrets `ANDROID_KEYSTORE_*`. macOS uses `signingIdentity: "-"`; iOS leaves
`DEVELOPMENT_TEAM` empty and `CODE_SIGN_STYLE: Manual` (`ios/project.yml`).
Related unresolved chapter 20 decisions: code-signing certificate owner and
app-store registration account owner (customer or manufacturer).

- Options:
  - A. Introduce `rete.*`/`RETE_*` build property names with legacy
    `airhand.*`/`AIRHAND_*` fallback for one major; keep key material and
    certificate ownership unchanged until user decides.
  - B. Keep legacy property/env names; only update values and signing
    identities.
  - C. Hard cutover to `rete.*`/`RETE_*` in the same release as the gate.
- **PROPOSED default (not applied): A**, and keep keystore/key material
  unchanged to preserve Android update continuity and update-signature trust.
  Do not move signing key material into the repository or docs.
- Migration/back-compat impact: changing the Android keystore/key for an
  existing `applicationId` prevents installing updates; changing env/property
  names breaks CI variables, secrets wiring, and local builds unless fallback
  is kept. iOS signing identity/profiles and macOS Developer ID/notarization
  require user-owned credentials; macOS ad-hoc signature changes reset
  permission grants (`docs/building.md`).
- Confirm: user (certificate and store account owner); release/ops owner;
  tech owner.

### 2.6 Update settings and profile-qualified asset names (appendix E: 미결/G2 M2)

Current: base release assets `Airhand_<version>_<suffix>` and manifest
`Airhand-update.json`; format `airhand-update-v1`; desktop updater selects
`Airhand_<version>_<suffix>` and verifies the P-256 envelope
(`client/src-tauri/src/update/*`, `.github/scripts/sign-update.mjs`). White-label
desktop builds support brand/profile templates and brand keys; Android and iOS
still match fixed `Airhand_...` names (`android/.../Update.kt`,
`ios/Airhand/Core/Updater.swift`). Base desktop asset names have no profile ID.
Release CI renames artifacts to legacy names and does not run per-brand jobs.

- Options:
  - A. Publish profile-qualified Rete assets at the gate while also publishing
    legacy-compatible `Airhand_<version>_<suffix>` assets (or a bootstrap
    release) for already-installed clients.
  - B. Keep legacy base asset naming through M2; apply profile ID only to
    white-label/multi-profile channels.
  - C. Hard switch asset names; require users to install a new release
    manually.
- **PROPOSED default (not applied): A** with a documented compatibility
  window; C breaks auto-update for installed base clients because their
  updater code searches old names.
- Migration/back-compat impact: old desktop/Android/iOS clients only discover
  old asset names and repository paths; ranking/signature verification is
  tied to asset name, repo, and key. Android needs the same signing key across upgrades; iOS
  only opens a release page. Repo/key/channel values move from legacy config
  to build setting fields, but old clients still embed legacy values.
- Confirm: user/product owner (distribution/update policy); release/ops owner.

### 2.7 Other remaining single-source decisions (not yet values)

The following are implementation-level decisions needed to make "one build
setting" real; they are listed with proposed handling in section 4:
environment-variable alias window, signing/derived domain compatibility and
additional discovered domains, audit/server path wiring, app group/URL
scheme/device-name coverage, and installer/CI/artifact naming. Each needs
recorded owner sign-off before the gate; none is applied here.

## 3. Trademark and app-store confirmation checklist

**Owner/status: user-owned. Nothing in this section is legally verified or
confirmed by this repository.** Legal questions should be answered by the
user's qualified counsel; store policy questions by the user in the relevant
store consoles. No legal conclusion is stated here.

| Item | What the user must confirm before the rename gate | Evidence to record |
|---|---|---|
| Product name/trademark | Availability and ownership of the `Rete` word/logo in intended markets and classes; conflicts with existing marks/listings; rights to fork/rename from `Airhand`; attribution/notice handling for upstream MIT work | Counsel search/opinion or registration reference, owner, date, territories/classes, and decision record |
| Visual identity | Rights to the new app icon/logo and any customer-provided white-label assets; no unlicensed marks | Asset provenance/rights record; brand asset source paths |
| App store listings | Which stores/platforms are in scope (Apple App Store/macOS distribution, Google Play, others); whether existing Airhand listings are renamed/transferred or new listings created; whether target bundle/application IDs are available/reserved | Store console confirmation of app IDs/records, listing strategy, account owner, date |
| Store account ownership | App store registration account subject (customer or manufacturer); team/organization ownership and access; tax/agreements readiness where applicable | Account/team ID, owner, access record (not secrets) |
| Signing ownership | Code-signing certificate owner (customer or manufacturer); Apple Developer ID/team, iOS distribution method/profiles, Android release keystore custody, update signing key custody | Owner, custody procedure, key/certificate reference (no private material in repo/docs) |
| Store metadata/permissions | Store-facing permission/usage descriptions, capabilities (App Group, Broadcast Upload Extension), privacy/data disclosures, export/encryption declarations, regional filings; compare current declared permissions | Store submission checklist and links; note `scripts/ci/check_store_permissions.py` only compares manifests to seeds, not legal/store approval |
| White-label contract precheck (appendix F) | Customer identity and trademark-use permission completed before contract; per-brand signing key ownership/custody (chapter 20 open) | Contract/precheck record; per-brand key custody record |

Existing repository facts relevant to the checklist: no store credentials,
store metadata trees (e.g. Fastlane/Play metadata), or signing identities are
committed; release workflow currently produces GitHub Releases artifacts
(generic NSIS, ad-hoc DMG, deb, APK, unsigned IPA) and Docker images. Any
store-specific requirement must be confirmed by the user rather than inferred
from CI.

## 4. Identifier single-source completeness map

The requirement is that identifiers are read from one build setting, except
documented wire-frozen and env/signature-domain compatibility exceptions.
Current implementation covers only an optional desktop white-label path:

- Schema/validation: `crates/airhand-module/src/entitlement/white_label.rs`
  (`bundle_id`, `application_id`, `data_path`, `service_identifier`,
  `virtual_device_identifier`, display/theme/assets, update channel/template/
  key ID, default server).
- Desktop loader/emitter: `crates/airhand-entitlement/src/white_label.rs`,
  `white_label_build.rs`; `client/src-tauri/build.rs` writes Rust constants and
  a Tauri override; `client/scripts/white-label*.mjs` and
  `client/vite.config.ts` feed Tauri/Vite. Base builds fall back to hardcoded
  `BASE_*` values and checked-in config files.

| Surface | Current identifier locations (examples) | Status / gap | Completion evidence needed |
|---|---|---|---|
| Desktop Tauri | `client/src-tauri/tauri.conf.json` (`productName`, `identifier`, descriptions, icons), platform `tauri.*.conf.json`, `Cargo.toml` package/lib/bin `airhand`/`airhand_lib`, `Info.plist` strings, `build_info.rs`, `config.rs` (`BUNDLE_ID`, `DATA_PATH`) | Optional white-label override for `productName`/`identifier`; base values duplicated; long descriptions/Info.plist/icons/package names not covered | Build reads one setting (base and white-label); generated Tauri override/Cargo binary naming; artifact inspection of app name, bundle ID, Info.plist, app-info payload |
| Desktop runtime/system | `winsvc/*` service name uses `SERVICE_IDENTIFIER`, but pipes/events/display text/`Software\Airhand` hardcoded; `single_instance.rs`; `awdl/helper.rs`; `host/virtual_display/device.rs`; mic/camera/terminal env; `clipfiles` FUSE names | Partial constant use; many hardcoded identifiers; OS state requires migration/cleanup | Single source or explicit derived values for every identifier; upgrade/uninstall migration tests; artifact/runtime inspection |
| Android | `android/app/build.gradle.kts` namespace/applicationId/`airhand.*` props/archivesName; `AndroidManifest.xml`; `strings.xml` (`app_name`, UI strings); `app/airhand/android/**` package paths; `Update.kt`/`UpdateManifest.kt` constants | No build-setting consumer; IDs/package/asset names hardcoded; debug `.debug` suffix; Chinese resources still present | Gradle reads setting/emits BuildConfig/manifest; APK metadata/signing inspection; update-continuity test; data migration decision/evidence |
| iOS | `ios/project.yml` bundle IDs/App Group/URL scheme/display names/usage strings/TEAM settings; `SharedStore.swift` App Group fallback/data dir/notification/plist keys; `Updater.swift` asset/User-Agent; `Broadcast/SampleHandler.swift` error domain; `Native.swift` subsystem; `scripts/*` output names | No build-setting consumer; App Group/URL scheme not in schema; signing mostly ad-hoc/empty | XcodeGen/build consumes setting; signed IPA inspection (bundle IDs, App Group, display name, extension); data migration/App Group test; signing evidence |
| Web | `client/index.html`, `client/src/locales/*`, `web/src/main.rs` (`AIRHAND_NAME` default `Airhand Web`, env), `web/src/console.rs` (`AppInfo::base`), `web/src/auth.rs` cookie/session domain, `web/Dockerfile`, `web/docker-compose.yml`, `client/src/lib/app-info.ts` fallback | Frontend can consume white-label Vite plan when built via wrapper; web Rust/deploy do not read setting; default app-info is base | Build/deploy reads setting or documented generated output; served app-info HTML/JSON and image metadata inspection; cookie/domain migration decision |
| Server | `server/src/main.rs` (`airhand.db`, `AIRHAND_*`, default cert SAN `airhand,localhost`), `server/src/codes.rs`, `server/src/broker/tokens.rs` domain strings, `server/Cargo.toml`, `docker-compose.yml`, release archives/images | Independent workspace; no build-setting consumer; DB name/audit path/crypto domains/artifact names hardcoded | Server config source covers DB/domain/artifact identifiers; migration test preserving key/codes; compose/image/artifact inspection |
| Updater | Desktop `update/*`; Android `UpdateManifest.kt`; iOS `Updater.swift`; `.github/scripts/sign-update.mjs`; `.github/workflows/release.yml`; `airhand-update-v1`, `Airhand-update.json`, `Airhand_*` asset names, `AIRHAND_UPDATE_*` | Desktop white-label brand trust wired; base asset naming legacy/no profile ID; mobile updaters lack brand/profile support; release CI legacy names | All update endpoints read single setting; signed manifest/asset naming tests per platform; old->new compatibility test; release artifact listing |
| Installer/packaging | `client/src-tauri/windows/hooks.nsh` (uninstall/user/VDD keys, firewall/service/UI text), `linux/prerm` (`/usr/bin/airhand`), `tauri.*.conf.json` resources, `release.yml` artifact renames/release notes, Docker image/container names | Hardcoded legacy paths/keys/names; no generated installer identifiers | Installers generated from single source or explicit generated substitutions; install/upgrade/uninstall tests on clean and legacy installations; artifact/package metadata inspection |
| Signing config | `tauri.macos.conf.json` (`signingIdentity: "-"`), `Entitlements.plist`, `ios/project.yml` (`DEVELOPMENT_TEAM`, `CODE_SIGN_*`), `build-ipa.sh`, `android/app/build.gradle.kts` keystore props, release secrets/env, `AIRHAND_UPDATE_*` | Signing settings hardcoded/optional; macOS not notarized; iOS unsigned; Android debug fallback | Confirmed owner/values; signed/notarized macOS artifact and signed iOS/Android artifacts; CI logs; no key material in repo |
| Build/CI/tests | `.github/scripts/set-version.mjs` paths; `scripts/ci/run_matrix_cell.py` expects `airhand` binary/deps; tests/fixtures/golden values asserting `app.airhand.*`/`airhand`; `white_label.rs` validation tied to `BASE_*` | Rename touches CI and tests; no single-source guard exists | Single-source checker wired into CI with allowlist; updated tests/fixtures; clean diff and CI pass |

## 5. Remaining identifiers to cover in the single-source build setting

This table inventories identifiers beyond the currently wired desktop
white-label fields. "Must cover" means the value is either read from the
setting, derived deterministically from it, or explicitly recorded as a
compatibility exception with a frozen value. Proposed handling is **not
applied**.

| Category | Current identifiers / locations | Proposed handling (not applied) |
|---|---|---|
| Display/product/installer names | `Airhand` in Tauri productName/longDescription/icons; `client/index.html`; `en/ko/zh` locales; Android `app_name` and UI strings; iOS `CFBundleDisplayName`/usage strings; web default name; release notes | Base setting provides product display name; generated/localized strings follow it; keep fixed P8 manufacturer/MIT attribution outside brand override; en/ko are source (zh follows #39) |
| App IDs / app group / URL scheme | Desktop/Android/iOS bundle IDs, iOS App Group, URL scheme `airhand`, Android namespace/package paths; `app.airhand.ios` mismatch with appendix E | Resolve D1 first; add app group/URL scheme/namespace derivation or explicit fields; update `BASE_*` and white-label validators/tests |
| Data/config/audit/server paths | Desktop bundle/data paths, Windows install dir and virtual display `%ProgramData%\<DATA_PATH>`, Linux `~/.config/airhand`, macOS Application Support `<bundle_id>`; server `airhand.db`; audit `airhand/audit.log` paths; web `/usr/share/airhand/www` | Add/adjust fields or derivations for audit path/server DB/web data; implement migration rules (D2/D3); ensure all consumers use the field rather than literals |
| OS/system identifiers | Service display/description, `Local\Airhand.Quit`, pipes, `Software\Airhand`, Windows virtual display instance/registry, macOS `app.airhand.awdl` helper, FUSE/mount names, `Airhand Microphone/Camera/Screen`, `TERM_PROGRAM=Airhand`, single-instance names | Classify per D4; rename only with migration/cleanup or record deferral; derive device/service names where feasible |
| Environment variables / Gradle properties | `AIRHAND_*` across server/web/desktop/Android/iOS/CI; `airhand.*` Gradle props; `ANDROID_*`/`AIRHAND_UPDATE_*` secrets | Explicit documented alias table; new names primary, legacy names dual-read for one major; not a single runtime value but a single compatibility contract |
| Wire/signature/derivation domains | `airhand/1`, `airhand-direct/1`, Noise prologue/pairing (frozen); `airhand-*v1` PRD domains; discovered `airhand-device-revocation-v1`, `airhand-fixture-*`; server `airhand resume proof v1`, `airhand resume token v2`, `airhand code secret v1`, `airhand code binding v1`; desktop entropy `airhand ... v1`; web session `airhand-web-session\0` and cookie `airhand_auth` | Centralize constants; keep wire-frozen values unchanged; dual-accept signature domains per PRD; define migration/compat for persisted HMAC/entropy-derived values before renaming |
| Update config/assets/manifests | `AIRHAND_UPDATE_REPO`/key; Gradle `airhand.updateRepo/updatePublicKey`; base asset `Airhand_<version>_<suffix>`; manifest `Airhand-update.json`; format `airhand-update-v1`; temp/staging `.Airhand-update-`/`airhand-update-`; profile ID absent | Resolve D6; setting covers repo/channel/template/key ID; base + white-label assets obey profile naming; legacy aliases documented; format value decision (wire/signature compatibility) |
| Signing config | Gradle keystore/alias/password props; Apple team/signing identity/notarization/App Group capabilities; update key refs | Resolve D5; config keys from setting/CI alias contract, key material external; macOS notarization and iOS signing settings explicit |
| Web/server deployment | `airhand-server`/`airhand-web` crate/image/container names, compose service names, `/data` files, `Airhand Web` default, cookie, Docker paths | Rename list with aliases (image tags/volumes/cookies) or derive; document deployment migration; update compose/release workflow accordingly |
| Installer/release/CI artifact names | NSIS hook keys/UI text, `Airhand_*` exe/dmg/deb/apk/ipa, `airhand-server_*` archives, `Airhand-update.json`, release notes, `set-version.mjs` paths, CI harness `airhand` binary/deps/test fixtures | Apply rename at gate with single-source/generation; update release workflow and compatibility assets; update CI/tests and keep allowlist explicit |
| White-label base coupling | `BASE_*`, `RESERVED_BRAND_IDS` (`airhand`/`rete`), validation that white-label IDs differ from base, fixtures/tests (`white-label-acme.json`, `M4-entitlement-design.md`) | Recompute base defaults from the base build setting; update exclusion/reservation rules and fixtures; add regression tests for base + representative white-label builds |

## 6. Ordering, dependencies, and gate evidence

### 6.1 Order

1. **Tracking (before work):** assign dedicated M2 work for each precondition,
   including the currently unassigned profile-ID asset naming rule (R3-M5)
   and a single-source checker. Keep all decisions open until recorded.
2. **User-owned confirmations (gate-blocking):** complete trademark and store
   checks (section 3), resolve D1/D2/D3/D5/D6 and signing/store account owner
   (PRD-rest 20장). Record owner, date, selected value, and evidence in the
   task/issue record. Trade/legal/store work can run in parallel with
   technical design, but cannot be marked complete by repository checks.
3. **Design/schema (depends on step 2):** finalize one build-setting schema and
   generated-input contract covering section 5, including aliases/exceptions,
   migration rules for persisted state, and profile/brand update namespace.
   Update normative PRD text only where the decision changes it (for example
   audit paths or asset naming) in the owning task; this document does not
   edit PRDs.
4. **Implementation and migration (depends on schema):** wire all surfaces in
   section 4; add CI single-source check; implement data/config/DB/audit/OS
   identifier migrations; wire signing/notarization and release assets; update
   tests, fixtures, and docs.
5. **Verification evidence (depends on implementation):** produce the evidence
   below on the final changed fingerprint; re-run after any change.
6. **Execute the rename gate once, before M2 packaging;** then run M2
   packaging/gate checks. The rename gate is a precondition, not a substitute
   for the other M2 gate items.

### 6.2 Dependency summary

| Precondition | Depends on | Blocks | Required evidence |
|---|---|---|---|
| Trademark/store confirmation | User/counsel/store accounts | Rename gate, M2 packaging | Recorded user confirmation and references (user-owned, not verified here) |
| D1 app/bundle/application IDs | Store/account/signing owner | Setting schema, signing, migrations, updater continuity | Decision record + inspected artifacts for each platform |
| D2 server DB / D3 audit path | D1/scope decision | Rebranding data migration evidence | Migration and rollback tests preserving key/chain/permissions |
| D4 internal identifiers | Tech classification | OS/system/installer changes | Classification table + upgrade/uninstall migration tests |
| D5 signing settings/ownership | Certificate/store owner decision | Signing/notarization, Android update key continuity | Signed/notarized artifacts + CI logs (no secrets in repo) |
| D6 update asset/profile naming | D1/D5, distribution policy | Update continuity | Old->new update tests and signed release asset listing |
| Single-source build setting + checker | D1-D6 schema decisions | Identifier single-source gate evidence | CI check PASS + artifact inspection across all surfaces |
| macOS notarization / iOS signing | Signing owner/credentials | M2 gate | Notarized/stapled macOS build, signed iOS IPA, verification logs |
| M2 packaging | Rename gate + other M2 implementation | M2 gate | PRD-3 16장 M2 gate evidence |

### 6.3 Gate evidence package (minimum)

- **Decision record:** every appendix E row either has a named user-confirmed
  value or an explicit recorded decision/deferral; link owner/date/evidence.
- **Trademark/store record:** user-owned confirmation checklist completed with
  references; explicitly marked unverified by code until the user signs it.
- **Single-source proof:** base build plus at least one representative
  white-label build from one setting; CI check reports 0 unallowlisted legacy
  identifiers; inspect generated Tauri config, `appInfo` (desktop/web),
  package manifests/Info.plist, APK/IPA/deb/NSIS metadata, server/web images
  and configs, updater manifests/assets.
- **Migration proof:** server DB old->new and rollback; audit log chain/lock/
  grants preservation; desktop config/data/install path behavior; Android/iOS
  app data/App Group behavior; installer upgrade/uninstall of legacy
  identifiers; documented operator instructions.
- **Update proof:** installed old base versions can discover/verify the new
  release (or documented bootstrap path); profile-qualified assets cannot
  overwrite another profile; signed manifests and keys verified for desktop,
  Android, and iOS release-page path; white-label brand key tests remain green.
- **Signing/packaging proof:** macOS Developer ID signed + notarized/stapled
  artifact; signed iOS IPA with expected App Group/extension; Android release
  signed with persistent key (not debug fallback); artifact names match the
  recorded decision.
- **M2 gate remainder:** PRD-3 16장 M2 requirements (artifact inspection 0
  findings, capability contract tests, and the other M2 items) verified
  separately on the final fingerprint.

## 7. Known factual gaps / follow-ups in source docs and code

- Appendix E iOS row lists `airhand.ios`·`airhand_ios`; actual bundle IDs are
  `app.airhand.ios`, `.broadcast`, `.tests` with App Group
  `group.app.airhand.ios` and URL scheme `airhand`.
- Appendix E says UI locales are `en.ts, zh.ts`; current locales include
  `en.ts`, `ko.ts`, `zh.ts`, and PRD-3 16 says en/ko are the new string source
  while Chinese removal is tracked separately (#39).
- Appendix E omits `airhand-direct/1` (second ALPN), discovered signing/
  derivation domains (`airhand-device-revocation-v1`, server HMAC/entropy
  domains, web session/cookie), App Group/URL scheme, service/pipe/helper/
  registry/device names, and update manifest filename/format.
- Appendix E lists `airhand-truecolor`, `airhand-begin`, and `airhand-done` as
  internal identifiers, but current occurrences are test/e2e strings only;
  production terminal env sets `COLORTERM=truecolor` and
  `TERM_PROGRAM=Airhand`.
- The audit log is already implemented with `airhand` paths, contradicting the
  appendix E branch that assumes it may be unimplemented before the gate.
- R3-M5: profile-ID asset naming for M2 has no dedicated transfer issue yet;
  R3-M6 dependency edges are recorded as 0 remaining; R3-M7 sequential merge
  constraint remains recorded in M0-issues 3장.
- M4 white-label schema validation is tied to current base identifiers
  (`app.airhand.client`, `app.airhand.android`, `airhand`, `Airhand`,
  `airhand-virtual-display`); renaming the base product without updating
  those constants/validators would break white-label validation/tests.
- No existing CI check implements the identifier single-source requirement.
